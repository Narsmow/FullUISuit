using System;
using System.Collections;
using System.Reflection;

namespace Jellyfin.Plugin.FullUI.Compat;

/// <summary>
/// Jellyfin's public SyncPlay API (<c>ISyncPlayManager</c>, unchanged from 10.11.6 to 10.11.11) has no "which group is this
/// session in" call: <c>ListGroups</c> returns every group the user may join, and <c>GroupInfoDto.Participants</c> holds user
/// NAMES only. The server keeps the exact mapping in a private field of its <c>SyncPlayManager</c>
/// (<c>ConcurrentDictionary&lt;string, Group&gt; _sessionToGroupMap</c>, keyed by session id; <c>Group.GroupId</c> is a public
/// property). This shim reads it by reflection when it is there, so a user signed in on two devices in two different groups is
/// matched to the right one. When Jellyfin renames or removes the field the shim answers <see cref="SessionGroup.Unknown"/> and
/// FullUI falls back to matching the user name against the public participant lists. It never throws.
/// </summary>
public static class SyncPlaySessionMapCompat
{
    private static readonly object Gate = new();
    private static Type? _cachedFor;
    private static FieldInfo? _field;

    /// <summary>The outcome of one lookup.</summary>
    public enum Kind
    {
        /// <summary>The private mapping could not be read (other Jellyfin build, or a fake in tests).</summary>
        Unknown,

        /// <summary>The session is in no group.</summary>
        NotInGroup,

        /// <summary>The session is in <see cref="SessionGroup.GroupId"/>.</summary>
        InGroup,
    }

    /// <summary>Result of <see cref="GroupOf"/>.</summary>
    public readonly record struct SessionGroup(Kind Kind, Guid GroupId)
    {
        public static SessionGroup Unknown => new(Kind.Unknown, Guid.Empty);
    }

    /// <summary>The group the given session is in, read from the SyncPlay manager's private session map.</summary>
    public static SessionGroup GroupOf(object? syncPlayManager, string? sessionId)
    {
        if (syncPlayManager is null || string.IsNullOrEmpty(sessionId))
        {
            return SessionGroup.Unknown;
        }

        try
        {
            if (Field(syncPlayManager.GetType())?.GetValue(syncPlayManager) is not IDictionary map)
            {
                return SessionGroup.Unknown;
            }

            if (!map.Contains(sessionId))
            {
                return new SessionGroup(Kind.NotInGroup, Guid.Empty);
            }

            var group = map[sessionId];
            return group?.GetType().GetProperty("GroupId", BindingFlags.Public | BindingFlags.Instance)?.GetValue(group) is Guid id && id != Guid.Empty
                ? new SessionGroup(Kind.InGroup, id)
                : SessionGroup.Unknown;
        }
        catch (Exception)
        {
            // A concurrent change of the dictionary or a different Jellyfin build: use the public fallback instead.
            return SessionGroup.Unknown;
        }
    }

    private static FieldInfo? Field(Type runtimeType)
    {
        lock (Gate)
        {
            if (_cachedFor == runtimeType)
            {
                return _field;
            }

            FieldInfo? found = null;
            for (var t = runtimeType; t is not null && found is null; t = t.BaseType)
            {
                found = t.GetField("_sessionToGroupMap", BindingFlags.NonPublic | BindingFlags.Instance);
            }

            _field = found is not null && typeof(IDictionary).IsAssignableFrom(found.FieldType) ? found : null;
            _cachedFor = runtimeType;
            return _field;
        }
    }
}
