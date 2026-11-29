using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.IO;
using System.Linq;
using System.Text;
using System.Text.Json;
using System.Threading;
using System.Threading.Tasks;
using Jellyfin.Plugin.FullUI.Services;
using Jellyfin.Plugin.FullUI.Together;
using Microsoft.AspNetCore.Authorization;
using Microsoft.AspNetCore.Http;
using Microsoft.AspNetCore.Http.Features;
using Microsoft.AspNetCore.Mvc;
using Microsoft.Extensions.Logging;

namespace Jellyfin.Plugin.FullUI.Api;

/// <summary><c>GET Together/Me</c>.</summary>
public sealed record TogetherMe(bool InParty, string? GroupId, string? GroupName, string? LeaderName, bool IsLeader, IReadOnlyList<string> Members);

/// <summary>The leader's screen: <c>GET Together/State</c>, and the data of each <c>state</c> stream event.</summary>
public sealed record TogetherState(long Seq, string LeaderName, JsonElement? State);

/// <summary><c>POST Together/State</c>.</summary>
public sealed record TogetherPosted(long Seq);

/// <summary>
/// Watch party: screen mirroring for a Jellyfin SyncPlay group (see docs/api-contract.md). The caller's user and device come
/// from the token's claims only; the group is the one the caller's own session is in, so nobody can read or steer another group.
/// The leader is the group creator (<see cref="PartyRoster"/>). Every action is wrapped so nothing throws into Jellyfin; the
/// stream ends quietly on any error.
/// </summary>
[ApiController]
[Route("FullUI/Together")]
[Authorize]
public class TogetherController : ControllerBase
{
    internal const int MaxWaitSeconds = 25;
    private const int MaxBodyBytes = PartyStore.MaxStateBytes + 512;

    private readonly ISyncPlayGroups _groups;
    private readonly PartyStore _parties;
    private readonly MirroredHome _mirror;
    private readonly HomeService _home;
    private readonly ILogger<TogetherController> _log;

    public TogetherController(ISyncPlayGroups groups, PartyStore parties, MirroredHome mirror, HomeService home, ILogger<TogetherController> log)
    {
        _groups = groups;
        _parties = parties;
        _mirror = mirror;
        _home = home;
        _log = log;
    }

    /// <summary>How often the stream sends <c>: keepalive</c> (tests shorten it).</summary>
    internal TimeSpan KeepAlive { get; set; } = TimeSpan.FromSeconds(15);

    /// <summary>How often an open stream re-checks that the caller is still in the group (tests shorten it).</summary>
    internal TimeSpan MembershipRecheck { get; set; } = TimeSpan.FromSeconds(2);

    [HttpGet("Me")]
    public IActionResult Me() => SafeApi.Run(_log, "checking your watch party", () =>
    {
        if (!UserClaim.TryGet(User, out var uid))
        {
            return Unauthorized();
        }

        var party = Resolve(uid);
        return party is null
            ? SafeApi.Json(new TogetherMe(false, null, null, null, false, Array.Empty<string>()))
            : SafeApi.Json(new TogetherMe(
                true,
                party.GroupId.ToString("N"),
                party.GroupName,
                party.LeaderId == Guid.Empty ? null : party.LeaderName,
                party.LeaderId == uid,
                party.Members));
    });

    [HttpPost("State")]
    public Task<IActionResult> PostState(CancellationToken cancellationToken) => SafeApi.RunAsync(_log, "sharing your screen", async () =>
    {
        if (!UserClaim.TryGet(User, out var uid))
        {
            return Unauthorized();
        }

        var party = Resolve(uid);
        if (party is null)
        {
            return NotInParty();
        }

        if (party.LeaderId != uid)
        {
            return SafeApi.Error(StatusCodes.Status403Forbidden, $"Only {LeaderLabel(party)} can steer this watch party.");
        }

        var state = await ReadState(cancellationToken).ConfigureAwait(false);
        if (state is null)
        {
            return SafeApi.Error(StatusCodes.Status400BadRequest, "That screen update was not valid. Send { \"state\": { ... } } of at most 8 KB.");
        }

        var seq = _parties.Publish(party.GroupId, uid, state.Value);
        return seq is long s
            ? SafeApi.Json(new TogetherPosted(s))
            : SafeApi.Error(StatusCodes.Status409Conflict, "The watch party changed just now. Please try again.");
    });

    [HttpGet("State")]
    public Task<IActionResult> GetState([FromQuery] long since = 0, [FromQuery] int wait = MaxWaitSeconds, CancellationToken cancellationToken = default)
        => SafeApi.RunAsync(_log, "following the watch party", async () =>
        {
            if (!UserClaim.TryGet(User, out var uid))
            {
                return Unauthorized();
            }

            var party = Resolve(uid);
            if (party is null)
            {
                return NotInParty();
            }

            var timeout = TimeSpan.FromSeconds(Math.Clamp(wait, 0, MaxWaitSeconds));
            var now = _parties.Snapshot(party.GroupId);
            if (now is not null && now.Seq > since)
            {
                return SafeApi.Json(ToDto(now));
            }

            if (timeout <= TimeSpan.Zero)
            {
                return NoContent();
            }

            using var slot = _parties.Subscribe(party.GroupId);
            if (slot is null)
            {
                return TooMany();
            }

            var next = await _parties.WaitAsync(party.GroupId, since, timeout, cancellationToken).ConfigureAwait(false);
            return next is null ? NoContent() : SafeApi.Json(ToDto(next));
        });

    /// <summary>
    /// Server-Sent Events: the first event is the current snapshot, then one <c>state</c> event per change and a keepalive comment
    /// every 15 s. Ends when the client disconnects, the caller leaves the group or the party ends.
    /// </summary>
    [HttpGet("Stream")]
    public async Task<IActionResult> Stream(CancellationToken cancellationToken)
    {
        PartyView? party;
        IDisposable? slot;
        try
        {
            if (!UserClaim.TryGet(User, out var uid))
            {
                return Unauthorized();
            }

            party = Resolve(uid);
            if (party is null)
            {
                return NotInParty();
            }

            slot = _parties.Subscribe(party.GroupId);
            if (slot is null)
            {
                return TooMany();
            }

            using (slot)
            {
                await RunStream(uid, party.GroupId, cancellationToken).ConfigureAwait(false);
            }
        }
        catch (OperationCanceledException)
        {
            // The client went away: nothing to say.
        }
        catch (Exception ex)
        {
            // Whatever happened, end the stream quietly; the client falls back to the long-poll.
            _log.LogDebug(ex, "FullUI: a watch party stream ended early");
            if (!Response.HasStarted)
            {
                return SafeApi.Fail(_log, ex, "following the watch party");
            }
        }

        return new EmptyResult();
    }

    [HttpGet("Home")]
    public IActionResult Home() => SafeApi.Run(_log, "loading the watch party's home page", () =>
    {
        if (!UserClaim.TryGet(User, out var uid))
        {
            return Unauthorized();
        }

        var party = Resolve(uid);
        if (party is null)
        {
            return NotInParty();
        }

        var home = party.LeaderId == uid || party.LeaderId == Guid.Empty
            ? _home.GetHomeStrict(uid)
            : _mirror.For(party.LeaderId, uid);
        return SafeApi.Json(home);
    });

    private async Task RunStream(Guid uid, Guid groupId, CancellationToken ct)
    {
        Response.StatusCode = StatusCodes.Status200OK;
        Response.ContentType = "text/event-stream";
        Response.Headers["Cache-Control"] = "no-cache, no-transform";
        Response.Headers["X-Accel-Buffering"] = "no"; // nginx: do not buffer
        HttpContext.Features.Get<IHttpResponseBodyFeature>()?.DisableBuffering();

        var first = _parties.Snapshot(groupId);
        if (first is null)
        {
            return;
        }

        await WriteEvent(first, ct).ConfigureAwait(false);
        var seq = first.Seq;
        var checkedAt = Stopwatch.GetTimestamp();
        while (!ct.IsCancellationRequested)
        {
            var next = await _parties.WaitAsync(groupId, seq, KeepAlive, ct).ConfigureAwait(false);
            if (next is null)
            {
                if (_parties.Snapshot(groupId) is null)
                {
                    return; // the party ended
                }

                await Write(": keepalive\n\n", ct).ConfigureAwait(false);
            }

            if (next is null || Stopwatch.GetElapsedTime(checkedAt) >= MembershipRecheck)
            {
                checkedAt = Stopwatch.GetTimestamp();
                if (Resolve(uid)?.GroupId != groupId)
                {
                    return; // the caller left (or moved to another group): never send them this group's screen again
                }
            }

            if (next is not null)
            {
                seq = next.Seq;
                await WriteEvent(next, ct).ConfigureAwait(false);
            }
        }
    }

    private Task WriteEvent(PartySnapshot snapshot, CancellationToken ct)
        => Write("event: state\ndata: " + JsonSerializer.Serialize(ToDto(snapshot), SafeApi.CamelCase) + "\n\n", ct);

    private async Task Write(string text, CancellationToken ct)
    {
        var bytes = Encoding.UTF8.GetBytes(text);
        await Response.Body.WriteAsync(bytes, ct).ConfigureAwait(false);
        await Response.Body.FlushAsync(ct).ConfigureAwait(false);
    }

    /// <summary>The caller's party, or null when their own session is in no SyncPlay group (or the group does not list them).</summary>
    private PartyView? Resolve(Guid uid)
    {
        var device = User.FindFirst("Jellyfin-DeviceId")?.Value;
        var group = _groups.GroupOf(new PartyCaller(uid, device));

        // Cross-check: the group must list the caller's own account.
        if (group is null || !group.Members.Any(m => m.UserId == uid))
        {
            return null;
        }

        return _parties.Observe(group);
    }

    /// <summary>Reads <c>{ "state": { ... } }</c> of bounded size; null when it is too large, not JSON, or not that shape.</summary>
    private async Task<JsonElement?> ReadState(CancellationToken ct)
    {
        if (Request.ContentLength is long declared && declared > MaxBodyBytes)
        {
            return null;
        }

        using var buffer = new MemoryStream();
        var chunk = new byte[4096];
        int read;
        while ((read = await Request.Body.ReadAsync(chunk, ct).ConfigureAwait(false)) > 0)
        {
            buffer.Write(chunk, 0, read);
            if (buffer.Length > MaxBodyBytes)
            {
                return null;
            }
        }

        try
        {
            using var doc = JsonDocument.Parse(buffer.ToArray(), new JsonDocumentOptions { MaxDepth = 32 });
            if (doc.RootElement.ValueKind != JsonValueKind.Object
                || !doc.RootElement.TryGetProperty("state", out var state)
                || state.ValueKind != JsonValueKind.Object
                || Encoding.UTF8.GetByteCount(state.GetRawText()) > PartyStore.MaxStateBytes)
            {
                return null;
            }

            return state.Clone();
        }
        catch (JsonException)
        {
            return null;
        }
    }

    private static TogetherState ToDto(PartySnapshot s) => new(s.Seq, s.LeaderName, s.State);

    private static string LeaderLabel(PartyView party) => string.IsNullOrEmpty(party.LeaderName) ? "the person who started it" : party.LeaderName;

    private static IActionResult NotInParty()
        => SafeApi.Error(StatusCodes.Status409Conflict, "You're not in a watch party right now. Join one with Jellyfin's SyncPlay first.");

    private static IActionResult TooMany()
        => SafeApi.Error(StatusCodes.Status429TooManyRequests, "Too many screens are following this watch party right now. Please try again in a moment.");
}
