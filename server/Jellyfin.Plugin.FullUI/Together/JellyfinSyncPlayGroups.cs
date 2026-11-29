using System;
using System.Collections.Generic;
using System.Linq;
using Jellyfin.Plugin.FullUI.Compat;
using MediaBrowser.Controller.Library;
using MediaBrowser.Controller.Session;
using MediaBrowser.Controller.SyncPlay;
using MediaBrowser.Controller.SyncPlay.Requests;
using MediaBrowser.Model.SyncPlay;
using Microsoft.Extensions.Logging;

namespace Jellyfin.Plugin.FullUI.Together;

/// <summary>
/// <see cref="ISyncPlayGroups"/> over Jellyfin's own services. APIs used, all present and unchanged in 10.11.6 to 10.11.11
/// (checked by tools/abi-matrix.sh): <c>ISessionManager.Sessions</c>, <c>SessionInfo.Id/UserId/UserName/DeviceId</c>,
/// <c>ISyncPlayManager.ListGroups(SessionInfo, ListGroupsRequest)</c>, <c>ISyncPlayManager.GetGroup(SessionInfo, Guid)</c>,
/// <c>GroupInfoDto.GroupId/GroupName/Participants</c> and <c>IUserManager.GetUserByName</c>.
/// <para>
/// The caller's session is the live session of the token's user on the token's device (claim <c>Jellyfin-DeviceId</c>); no
/// session is ever created here. Its group comes from the server's private session map when readable
/// (<see cref="SyncPlaySessionMapCompat"/>), else from the one group whose participant names include the caller's name.
/// </para>
/// </summary>
public sealed class JellyfinSyncPlayGroups : ISyncPlayGroups
{
    private readonly ISessionManager _sessions;
    private readonly ISyncPlayManager _syncPlay;
    private readonly IUserManager _users;
    private readonly ILogger<JellyfinSyncPlayGroups> _log;

    public JellyfinSyncPlayGroups(ISessionManager sessions, ISyncPlayManager syncPlay, IUserManager users, ILogger<JellyfinSyncPlayGroups> log)
    {
        _sessions = sessions;
        _syncPlay = syncPlay;
        _users = users;
        _log = log;
    }

    public PartyGroup? GroupOf(PartyCaller caller)
    {
        try
        {
            var session = SessionOf(caller);
            if (session is null)
            {
                return null;
            }

            var groups = _syncPlay.ListGroups(session, new ListGroupsRequest()) ?? new List<GroupInfoDto>();
            GroupInfoDto? group;
            var exact = SyncPlaySessionMapCompat.GroupOf(_syncPlay, session.Id);
            switch (exact.Kind)
            {
                case SyncPlaySessionMapCompat.Kind.NotInGroup:
                    return null;
                case SyncPlaySessionMapCompat.Kind.InGroup:
                    group = groups.FirstOrDefault(g => g is not null && g.GroupId == exact.GroupId) ?? _syncPlay.GetGroup(session, exact.GroupId);
                    break;
                default:
                    // Public fallback: the only group listing the caller's user name. Two groups with the same name in them
                    // (one account on two devices in two parties) is ambiguous: say "not in a party" rather than guess.
                    var name = session.UserName;
                    var matches = string.IsNullOrEmpty(name)
                        ? new List<GroupInfoDto>()
                        : groups.Where(g => g?.Participants is not null && g.Participants.Contains(name, StringComparer.OrdinalIgnoreCase)).ToList();
                    group = matches.Count == 1 ? matches[0] : null;
                    break;
            }

            return group is null ? null : ToParty(group);
        }
        catch (Exception ex)
        {
            _log.LogWarning(ex, "FullUI: could not read the SyncPlay group of a session");
            return null;
        }
    }

    public bool? StillExists(Guid groupId, Guid knownMemberUserId)
    {
        try
        {
            var sessions = (_sessions.Sessions ?? Enumerable.Empty<SessionInfo>()).Where(s => s is not null && s.UserId == knownMemberUserId).ToList();
            if (sessions.Count == 0)
            {
                return null;
            }

            return sessions.Any(s => _syncPlay.GetGroup(s, groupId) is not null);
        }
        catch (Exception ex)
        {
            _log.LogDebug(ex, "FullUI: could not check whether a SyncPlay group still exists");
            return null;
        }
    }

    private SessionInfo? SessionOf(PartyCaller caller)
    {
        if (string.IsNullOrEmpty(caller.DeviceId))
        {
            return null;
        }

        return (_sessions.Sessions ?? Enumerable.Empty<SessionInfo>())
            .FirstOrDefault(s => s is not null && s.UserId == caller.UserId && string.Equals(s.DeviceId, caller.DeviceId, StringComparison.OrdinalIgnoreCase));
    }

    private PartyGroup ToParty(GroupInfoDto group)
    {
        var members = new List<PartyMember>();
        foreach (var name in (group.Participants ?? Array.Empty<string>()).Where(n => !string.IsNullOrEmpty(n)).Distinct(StringComparer.OrdinalIgnoreCase))
        {
            Guid id = Guid.Empty;
            try
            {
                id = _users.GetUserByName(name)?.Id ?? Guid.Empty;
            }
            catch (Exception ex)
            {
                _log.LogDebug(ex, "FullUI: could not look up a SyncPlay member");
            }

            members.Add(new PartyMember(id, name));
        }

        return new PartyGroup(group.GroupId, group.GroupName ?? string.Empty, members);
    }
}
