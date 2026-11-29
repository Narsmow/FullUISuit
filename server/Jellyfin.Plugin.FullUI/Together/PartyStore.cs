using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.Linq;
using System.Text.Json;
using System.Threading;
using System.Threading.Tasks;
using Microsoft.Extensions.Logging;

namespace Jellyfin.Plugin.FullUI.Together;

/// <summary>What a follower receives: the sequence number, who leads now, and the leader's latest screen (null before the first update).</summary>
public sealed record PartySnapshot(long Seq, string LeaderName, JsonElement? State);

/// <summary>The caller's party as FullUI sees it. <see cref="LeaderId"/> is empty when nobody in the group can lead.</summary>
public sealed record PartyView(Guid GroupId, string GroupName, Guid LeaderId, string LeaderName, IReadOnlyList<string> Members);

/// <summary>
/// The watch party's shared screen, in memory only (nothing on disk). One entry per SyncPlay group id: the sequence number, the
/// leader's latest UI state, who leads (see <see cref="PartyRoster"/>) and when it was last used. Waiters (long-poll and stream)
/// are woken through a <see cref="TaskCompletionSource"/> that is swapped on every change; wake-ups are coalesced to at most
/// ~20 per second per group, while the stored state is always the newest. Memory is bounded: at most <see cref="MaxGroups"/>
/// parties (the least recently used one is dropped to make room) and <see cref="MaxSubscribersPerGroup"/> open waiters per party.
/// A housekeeping timer drops parties idle for <see cref="IdleLimit"/> and parties whose SyncPlay group has ended.
/// Never throws into Jellyfin.
/// </summary>
public sealed class PartyStore : IDisposable
{
    public const int MaxStateBytes = 8192;
    public const int MaxGroups = 256;
    public const int MaxSubscribersPerGroup = 32;
    public static readonly TimeSpan IdleLimit = TimeSpan.FromHours(6);
    internal static readonly TimeSpan MinSignalInterval = TimeSpan.FromMilliseconds(50);
    private static readonly TimeSpan SweepInterval = TimeSpan.FromMinutes(5);

    private readonly object _gate = new();
    private readonly Dictionary<Guid, Party> _parties = new();
    private readonly ISyncPlayGroups _groups;
    private readonly ILogger<PartyStore> _log;
    private readonly Timer _timer;
    private int _sweeping;

    public PartyStore(ISyncPlayGroups groups, ILogger<PartyStore> log)
    {
        _groups = groups;
        _log = log;
        _timer = new Timer(_ => SweepFromTimer(), null, SweepInterval, SweepInterval);
    }

    /// <summary>Number of parties held (for tests and the bound).</summary>
    public int Count
    {
        get
        {
            lock (_gate)
            {
                return _parties.Count;
            }
        }
    }

    /// <summary>
    /// Registers the caller's group (creating its party on first sight), merges its members into the leader order and marks it used.
    /// When the leader changes, the sequence number moves on so followers learn the new leader's name.
    /// </summary>
    public PartyView Observe(PartyGroup group)
    {
        lock (_gate)
        {
            if (!_parties.TryGetValue(group.GroupId, out var party))
            {
                if (_parties.Count >= MaxGroups)
                {
                    var oldest = _parties.Values.OrderBy(p => p.Touched).First();
                    DropLocked(oldest.GroupId);
                }

                party = new Party(group.GroupId);
                _parties[group.GroupId] = party;
            }

            var before = party.Roster.Leader;
            var leader = party.Roster.Observe(group.Members);
            party.GroupName = group.GroupName;
            party.Touched = Clock.UtcNow;
            if (before is not null && leader?.UserId != before.UserId)
            {
                party.Seq++;
                SignalLocked(party);
            }

            return new PartyView(
                group.GroupId,
                group.GroupName,
                leader?.UserId ?? Guid.Empty,
                leader?.UserName ?? string.Empty,
                party.Roster.Order.Select(m => m.UserName).ToList());
        }
    }

    /// <summary>Stores the leader's new screen and returns its sequence number, or null when the party is gone or the caller no longer leads.</summary>
    public long? Publish(Guid groupId, Guid leaderId, JsonElement state)
    {
        lock (_gate)
        {
            if (!_parties.TryGetValue(groupId, out var party) || party.Roster.Leader?.UserId != leaderId || leaderId == Guid.Empty)
            {
                return null;
            }

            party.State = state.Clone();
            party.Seq++;
            party.Touched = Clock.UtcNow;
            SignalLocked(party);
            return party.Seq;
        }
    }

    /// <summary>The current snapshot, or null when the party is not held.</summary>
    public PartySnapshot? Snapshot(Guid groupId)
    {
        lock (_gate)
        {
            return _parties.TryGetValue(groupId, out var party) ? SnapshotLocked(party) : null;
        }
    }

    /// <summary>
    /// Returns the snapshot as soon as its sequence number is above <paramref name="since"/> (at once when it already is), or null
    /// after <paramref name="timeout"/> or when the party is dropped. Throws <see cref="OperationCanceledException"/> when
    /// <paramref name="ct"/> is cancelled (the client went away).
    /// </summary>
    public async Task<PartySnapshot?> WaitAsync(Guid groupId, long since, TimeSpan timeout, CancellationToken ct)
    {
        var deadline = Stopwatch.GetTimestamp() + (long)(timeout.TotalSeconds * Stopwatch.Frequency);
        while (true)
        {
            ct.ThrowIfCancellationRequested();
            Task signal;
            CancellationToken closed;
            lock (_gate)
            {
                if (!_parties.TryGetValue(groupId, out var party))
                {
                    return null;
                }

                if (party.Seq > since && !party.SignalPending)
                {
                    return SnapshotLocked(party);
                }

                signal = party.Signal.Task;
                closed = party.Closed.Token;
            }

            var remaining = Stopwatch.GetElapsedTime(Stopwatch.GetTimestamp(), deadline);
            if (remaining <= TimeSpan.Zero)
            {
                return null;
            }

            using (var cts = CancellationTokenSource.CreateLinkedTokenSource(ct, closed))
            {
                var delay = Task.Delay(remaining, cts.Token);
                await Task.WhenAny(signal, delay).ConfigureAwait(false);
                cts.Cancel(); // release the timer when the signal won
            }

            ct.ThrowIfCancellationRequested();
            if (closed.IsCancellationRequested)
            {
                return null;
            }
        }
    }

    /// <summary>Takes one of the party's waiter slots; null when the party is gone or full. Dispose to give the slot back.</summary>
    public IDisposable? Subscribe(Guid groupId)
    {
        lock (_gate)
        {
            if (!_parties.TryGetValue(groupId, out var party) || party.Subscribers >= MaxSubscribersPerGroup)
            {
                return null;
            }

            party.Subscribers++;
            return new Slot(this, party);
        }
    }

    /// <summary>Open waiter slots of a party (for tests).</summary>
    public int Subscribers(Guid groupId)
    {
        lock (_gate)
        {
            return _parties.TryGetValue(groupId, out var party) ? party.Subscribers : 0;
        }
    }

    /// <summary>Forgets a party and ends its waiters and streams.</summary>
    public void Drop(Guid groupId)
    {
        lock (_gate)
        {
            DropLocked(groupId);
        }
    }

    /// <summary>Drops parties idle for <see cref="IdleLimit"/> and parties whose SyncPlay group has ended. Returns how many went.</summary>
    public int Sweep()
    {
        var now = Clock.UtcNow;
        List<(Guid Group, Guid[] Members)> check;
        var dropped = 0;
        lock (_gate)
        {
            foreach (var idle in _parties.Values.Where(p => now - p.Touched > IdleLimit).Select(p => p.GroupId).ToList())
            {
                DropLocked(idle);
                dropped++;
            }

            check = _parties.Values
                .Select(p => (p.GroupId, p.Roster.Order.Where(m => m.UserId != Guid.Empty).Select(m => m.UserId).ToArray()))
                .ToList();
        }

        // Ask Jellyfin outside the lock. A group is ended only when a member's live session says so; "cannot tell" keeps it.
        foreach (var (group, members) in check)
        {
            var answers = members.Select(m => _groups.StillExists(group, m)).ToList();
            if (answers.Any(a => a == false) && !answers.Any(a => a == true))
            {
                lock (_gate)
                {
                    if (_parties.ContainsKey(group))
                    {
                        DropLocked(group);
                        dropped++;
                    }
                }
            }
        }

        return dropped;
    }

    public void Dispose()
    {
        _timer.Dispose();
        lock (_gate)
        {
            foreach (var id in _parties.Keys.ToList())
            {
                DropLocked(id);
            }
        }
    }

    private void SweepFromTimer()
    {
        if (Interlocked.Exchange(ref _sweeping, 1) == 1)
        {
            return;
        }

        try
        {
            var n = Sweep();
            if (n > 0)
            {
                _log.LogDebug("FullUI: forgot {Count} ended or idle watch parties", n);
            }
        }
        catch (Exception ex)
        {
            _log.LogWarning(ex, "FullUI: watch party housekeeping failed; it will try again later");
        }
        finally
        {
            Volatile.Write(ref _sweeping, 0);
        }
    }

    private static PartySnapshot SnapshotLocked(Party party)
        => new(party.Seq, party.Roster.Leader?.UserName ?? string.Empty, party.State);

    /// <summary>Wakes waiters now, or once the coalescing window has passed (one pending wake-up at most).</summary>
    private void SignalLocked(Party party)
    {
        var since = Stopwatch.GetElapsedTime(party.LastSignal);
        if (since >= MinSignalInterval)
        {
            FireLocked(party);
            return;
        }

        if (party.SignalPending)
        {
            return;
        }

        party.SignalPending = true;
        _ = Task.Delay(MinSignalInterval - since).ContinueWith(
            _ =>
            {
                lock (_gate)
                {
                    if (party.SignalPending)
                    {
                        FireLocked(party);
                    }
                }
            },
            CancellationToken.None,
            TaskContinuationOptions.None,
            TaskScheduler.Default);
    }

    private static void FireLocked(Party party)
    {
        party.SignalPending = false;
        party.LastSignal = Stopwatch.GetTimestamp();
        var old = party.Signal;
        party.Signal = NewSignal();
        old.TrySetResult();
    }

    private void DropLocked(Guid groupId)
    {
        if (_parties.Remove(groupId, out var party))
        {
            party.SignalPending = false;
            party.Signal.TrySetResult(); // continuations run asynchronously (see NewSignal)

            // Cancelling runs the waiters' callbacks inline; do it off this thread so nothing re-enters the lock mid-change.
            _ = Task.Run(() =>
            {
                try
                {
                    party.Closed.Cancel();
                }
                catch (Exception ex)
                {
                    _log.LogDebug(ex, "FullUI: closing a watch party's waiters failed");
                }
            });
        }
    }

    private void Release(Party party)
    {
        lock (_gate)
        {
            if (party.Subscribers > 0)
            {
                party.Subscribers--;
            }
        }
    }

    private static TaskCompletionSource NewSignal() => new(TaskCreationOptions.RunContinuationsAsynchronously);

    private sealed class Party
    {
        public Party(Guid groupId) => GroupId = groupId;

        public Guid GroupId { get; }

        public PartyRoster Roster { get; } = new();

        public string GroupName { get; set; } = string.Empty;

        public long Seq { get; set; }

        public JsonElement? State { get; set; }

        public DateTime Touched { get; set; }

        public TaskCompletionSource Signal { get; set; } = NewSignal();

        public long LastSignal { get; set; }

        public bool SignalPending { get; set; }

        public int Subscribers { get; set; }

        public CancellationTokenSource Closed { get; } = new();
    }

    private sealed class Slot : IDisposable
    {
        private readonly PartyStore _owner;
        private readonly Party _party;
        private int _disposed;

        public Slot(PartyStore owner, Party party)
        {
            _owner = owner;
            _party = party;
        }

        public void Dispose()
        {
            if (Interlocked.Exchange(ref _disposed, 1) == 0)
            {
                _owner.Release(_party);
            }
        }
    }
}
