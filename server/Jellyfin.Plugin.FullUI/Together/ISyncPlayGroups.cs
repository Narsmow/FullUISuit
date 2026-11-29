using System;
using System.Collections.Generic;

namespace Jellyfin.Plugin.FullUI.Together;

/// <summary>Who is calling: the user and device from the Jellyfin token's claims, never from the request body or query.</summary>
public sealed record PartyCaller(Guid UserId, string? DeviceId);

/// <summary>One person in a SyncPlay group. <see cref="UserId"/> is empty when the name could not be matched to an account.</summary>
public sealed record PartyMember(Guid UserId, string UserName);

/// <summary>A SyncPlay group as FullUI needs it. <see cref="Members"/> are in Jellyfin's order, which is NOT a reliable join order.</summary>
public sealed record PartyGroup(Guid GroupId, string GroupName, IReadOnlyList<PartyMember> Members);

/// <summary>
/// FullUI's narrow view of Jellyfin SyncPlay. The Jellyfin implementation is <see cref="JellyfinSyncPlayGroups"/>; tests use a fake.
/// Implementations never throw: anything unexpected reads as "not in a group".
/// </summary>
public interface ISyncPlayGroups
{
    /// <summary>The SyncPlay group the caller's own session is in, or null.</summary>
    PartyGroup? GroupOf(PartyCaller caller);

    /// <summary>
    /// Whether the group still exists, checked through any live session of a known member. Null when it cannot be told
    /// (for example that member has no session right now).
    /// </summary>
    bool? StillExists(Guid groupId, Guid knownMemberUserId);
}
