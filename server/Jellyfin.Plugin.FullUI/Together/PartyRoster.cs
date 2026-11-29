using System;
using System.Collections.Generic;
using System.Linq;

namespace Jellyfin.Plugin.FullUI.Together;

/// <summary>
/// Decides who leads a watch party: the group creator, which FullUI approximates as the member it has known longest.
/// <para>
/// Why FullUI keeps its own order: Jellyfin does not record a group creator, and the participant list it publishes is not a
/// reliable join order. In Jellyfin 10.11 (<c>Emby.Server.Implementations/SyncPlay/Group.cs</c>) participants live in
/// <c>private readonly Dictionary&lt;string, GroupMember&gt; _participants</c> keyed by session id; <c>AddSession</c> does
/// <c>_participants.TryAdd(session.Id, ...)</c>, <c>RemoveSession</c> does <c>_participants.Remove(session.Id)</c>, and
/// <c>GetInfo</c> builds <c>_participants.Values.Select(session =&gt; session.UserName).Distinct().ToList()</c>. A .NET
/// <c>Dictionary</c> enumerates in insertion order only until something is removed: the next add reuses the freed slot, so after
/// anyone leaves a later joiner can be listed ahead of earlier ones. The list is also user NAMES, one per account.
/// </para>
/// <para>
/// So: the first time FullUI sees a group it takes Jellyfin's order as is (that IS join order while nobody has left, which is
/// the normal case when the party is just starting), and from then on it keeps its own first-seen order, appending newcomers at
/// the end. Members who are no longer listed are dropped, so when the leader leaves the next earliest member still in the group
/// leads, and someone who leaves and comes back joins at the end. Members whose name could not be matched to an account cannot
/// lead. Not thread-safe: <see cref="PartyStore"/> locks around it.
/// </para>
/// </summary>
internal sealed class PartyRoster
{
    private readonly List<PartyMember> _order = new();

    /// <summary>Members in first-seen order (the leader first).</summary>
    public IReadOnlyList<PartyMember> Order => _order;

    /// <summary>Merges the group's current members into the first-seen order and returns the leader, or null when nobody can lead.</summary>
    public PartyMember? Observe(IReadOnlyList<PartyMember> current)
    {
        var byName = new Dictionary<string, PartyMember>(StringComparer.OrdinalIgnoreCase);
        foreach (var m in current)
        {
            byName.TryAdd(m.UserName, m);
        }

        _order.RemoveAll(m => !byName.ContainsKey(m.UserName));
        for (var i = 0; i < _order.Count; i++)
        {
            // Keep the slot, refresh the account id (a name that was unknown may resolve later).
            _order[i] = byName[_order[i].UserName];
        }

        var known = new HashSet<string>(_order.Select(o => o.UserName), StringComparer.OrdinalIgnoreCase);
        foreach (var m in current)
        {
            if (known.Add(m.UserName))
            {
                _order.Add(byName[m.UserName]);
            }
        }

        return Leader;
    }

    /// <summary>The earliest member with a known account, or null.</summary>
    public PartyMember? Leader => _order.FirstOrDefault(m => m.UserId != Guid.Empty);
}
