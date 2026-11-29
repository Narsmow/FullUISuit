using System.Collections.Concurrent;
using Jellyfin.Database.Implementations.Entities;
using Jellyfin.Plugin.FullUI.Compat;
using Jellyfin.Plugin.FullUI.Together;
using MediaBrowser.Controller.Library;
using MediaBrowser.Controller.Session;
using MediaBrowser.Controller.SyncPlay;
using MediaBrowser.Controller.SyncPlay.Requests;
using MediaBrowser.Model.SyncPlay;
using Microsoft.Extensions.Logging.Abstractions;

namespace Jellyfin.Plugin.FullUI.ApiTests;

/// <summary>Who is in which SyncPlay group, and who leads: <see cref="JellyfinSyncPlayGroups"/>, the session-map shim and <see cref="PartyRoster"/>.</summary>
public class SyncPlayGroupsTests
{
    private static readonly Guid Sam = new("5a000000-0000-0000-0000-000000000001");
    private static readonly Guid Kim = new("5a000000-0000-0000-0000-000000000002");
    private static readonly Guid Lee = new("5a000000-0000-0000-0000-000000000003");
    private static readonly Guid G1 = new("60000000-0000-0000-0000-000000000001");
    private static readonly Guid G2 = new("60000000-0000-0000-0000-000000000002");

    private static readonly Dictionary<string, Guid> Accounts = new(StringComparer.OrdinalIgnoreCase) { ["sam"] = Sam, ["kim"] = Kim, ["lee"] = Lee };

    internal static SessionInfo Session(string id, Guid user, string name, string device)
        => new(Stub.Make<ISessionManager>(), NullLogger.Instance) { Id = id, UserId = user, UserName = name, DeviceId = device };

    internal static GroupInfoDto Group(Guid id, string name, params string[] participants)
        => new(id, name, GroupStateType.Idle, participants, DateTime.UtcNow);

    private static IUserManager Users() => Stub.Make<IUserManager>(("GetUserByName", a =>
        Accounts.TryGetValue((string)a![0]!, out var id) ? new User((string)a[0]!, "p", "r") { Id = id } : null));

    private static JellyfinSyncPlayGroups Make(List<SessionInfo> sessions, ISyncPlayManager syncPlay)
        => new(Stub.Make<ISessionManager>(("get_Sessions", _ => sessions)), syncPlay, Users(), NullLogger<JellyfinSyncPlayGroups>.Instance);

    private static ISyncPlayManager Listing(params GroupInfoDto[] groups)
        => Stub.Make<ISyncPlayManager>(
            ("ListGroups", _ => groups.ToList()),
            ("GetGroup", a => groups.FirstOrDefault(g => g.GroupId == (Guid)a![1]!)));

    [Fact]
    public void CallerIsFoundByTheTokensDevice_AndTheirGroupByName_WhenTheSessionMapIsUnreadable()
    {
        var sessions = new List<SessionInfo> { Session("s1", Sam, "sam", "dev-sam"), Session("s2", Kim, "kim", "dev-kim") };
        var groups = Make(sessions, Listing(Group(G1, "Movie night", "sam", "kim"), Group(G2, "Other", "lee")));

        var g = groups.GroupOf(new PartyCaller(Kim, "dev-kim"));
        Assert.NotNull(g);
        Assert.Equal(G1, g!.GroupId);
        Assert.Equal("Movie night", g.GroupName);
        Assert.Equal(new[] { (Sam, "sam"), (Kim, "kim") }, g.Members.Select(m => (m.UserId, m.UserName)));
    }

    [Fact]
    public void NoDevice_UnknownDevice_OrAnotherUsersDevice_MeansNotInAParty()
    {
        var sessions = new List<SessionInfo> { Session("s1", Sam, "sam", "dev-sam") };
        var groups = Make(sessions, Listing(Group(G1, "Movie night", "sam")));

        Assert.Null(groups.GroupOf(new PartyCaller(Sam, null)));
        Assert.Null(groups.GroupOf(new PartyCaller(Sam, "dev-other")));
        Assert.Null(groups.GroupOf(new PartyCaller(Kim, "dev-sam"))); // the device belongs to Sam's session, not Kim's
    }

    [Fact]
    public void NotListedInAnyGroup_IsNotInAParty_AndTwoMatchingGroupsAreAmbiguous()
    {
        var sessions = new List<SessionInfo> { Session("s1", Lee, "lee", "dev-lee"), Session("s2", Sam, "sam", "dev-sam") };
        var groups = Make(sessions, Listing(Group(G1, "A", "sam"), Group(G2, "B", "sam", "kim")));

        Assert.Null(groups.GroupOf(new PartyCaller(Lee, "dev-lee")));
        Assert.Null(groups.GroupOf(new PartyCaller(Sam, "dev-sam"))); // the same account in two groups: never guess
    }

    [Fact]
    public void TheServersPrivateSessionMap_PicksTheExactGroup_WhenItCanBeRead()
    {
        var sessions = new List<SessionInfo> { Session("s1", Sam, "sam", "dev-a"), Session("s2", Sam, "sam", "dev-b"), Session("s3", Kim, "kim", "dev-kim") };
        var manager = new MapSyncPlay(new[] { Group(G1, "A", "sam"), Group(G2, "B", "sam", "kim") });
        manager.Join("s1", G1);
        manager.Join("s2", G2);
        var groups = Make(sessions, manager);

        Assert.Equal(G1, groups.GroupOf(new PartyCaller(Sam, "dev-a"))!.GroupId);
        Assert.Equal(G2, groups.GroupOf(new PartyCaller(Sam, "dev-b"))!.GroupId);
        Assert.Null(groups.GroupOf(new PartyCaller(Kim, "dev-kim"))); // listed by name, but the map says this session is in no group
    }

    [Fact]
    public void SessionMapShim_ReadsTheField_AndSaysUnknownForAnythingElse()
    {
        var manager = new MapSyncPlay(Array.Empty<GroupInfoDto>());
        manager.Join("abc", G2);
        Assert.Equal(new SyncPlaySessionMapCompat.SessionGroup(SyncPlaySessionMapCompat.Kind.InGroup, G2), SyncPlaySessionMapCompat.GroupOf(manager, "ABC"));
        Assert.Equal(SyncPlaySessionMapCompat.Kind.NotInGroup, SyncPlaySessionMapCompat.GroupOf(manager, "zzz").Kind);
        Assert.Equal(SyncPlaySessionMapCompat.Kind.Unknown, SyncPlaySessionMapCompat.GroupOf(Stub.Make<ISyncPlayManager>(), "abc").Kind);
        Assert.Equal(SyncPlaySessionMapCompat.Kind.Unknown, SyncPlaySessionMapCompat.GroupOf(null, "abc").Kind);
        Assert.Equal(SyncPlaySessionMapCompat.Kind.Unknown, SyncPlaySessionMapCompat.GroupOf(manager, null).Kind);
    }

    [Fact]
    public void AFailingSyncPlayManager_NeverThrows()
    {
        var sessions = new List<SessionInfo> { Session("s1", Sam, "sam", "dev-sam") };
        var broken = Stub.Make<ISyncPlayManager>(("ListGroups", _ => throw new InvalidOperationException("boom")), ("GetGroup", _ => throw new InvalidOperationException("boom")));
        var groups = Make(sessions, broken);
        Assert.Null(groups.GroupOf(new PartyCaller(Sam, "dev-sam")));
        Assert.Null(groups.StillExists(G1, Sam));

        var noSessions = new JellyfinSyncPlayGroups(Stub.Make<ISessionManager>(("get_Sessions", _ => throw new InvalidOperationException())), broken, Users(), NullLogger<JellyfinSyncPlayGroups>.Instance);
        Assert.Null(noSessions.GroupOf(new PartyCaller(Sam, "dev-sam")));
    }

    [Fact]
    public void StillExists_AsksThroughAKnownMembersSession()
    {
        var sessions = new List<SessionInfo> { Session("s1", Sam, "sam", "dev-sam") };
        var groups = Make(sessions, Listing(Group(G1, "A", "sam")));
        Assert.True(groups.StillExists(G1, Sam));
        Assert.False(groups.StillExists(G2, Sam));
        Assert.Null(groups.StillExists(G1, Kim)); // Kim has no session: cannot tell
    }

    // ------------------------------------------------------------------ leader = creator

    private static PartyMember M(Guid id, string name) => new(id, name);

    [Fact]
    public void Leader_IsTheFirstListedMember_WhenFullUIFirstSeesTheGroup()
    {
        var r = new PartyRoster();
        Assert.Equal(Sam, r.Observe(new[] { M(Sam, "sam"), M(Kim, "kim") })!.UserId);
    }

    [Fact]
    public void Leader_StaysTheEarliest_EvenWhenJellyfinReordersItsList()
    {
        // Jellyfin's Dictionary reuses a freed slot after someone leaves, so a later joiner can be listed first.
        var r = new PartyRoster();
        r.Observe(new[] { M(Sam, "sam"), M(Kim, "kim") });
        Assert.Equal(Sam, r.Observe(new[] { M(Lee, "lee"), M(Kim, "kim"), M(Sam, "sam") })!.UserId);
        Assert.Equal(new[] { "sam", "kim", "lee" }, r.Order.Select(m => m.UserName));
    }

    [Fact]
    public void WhenTheLeaderLeaves_TheNextEarliestLeads_AndARejoinerGoesToTheBack()
    {
        var r = new PartyRoster();
        r.Observe(new[] { M(Sam, "sam"), M(Kim, "kim"), M(Lee, "lee") });
        Assert.Equal(Kim, r.Observe(new[] { M(Kim, "kim"), M(Lee, "lee") })!.UserId);
        Assert.Equal(Kim, r.Observe(new[] { M(Sam, "sam"), M(Kim, "kim"), M(Lee, "lee") })!.UserId);
        Assert.Equal(new[] { "kim", "lee", "sam" }, r.Order.Select(m => m.UserName));
    }

    [Fact]
    public void AMemberWithoutAKnownAccount_CannotLead()
    {
        var r = new PartyRoster();
        Assert.Equal(Kim, r.Observe(new[] { M(Guid.Empty, "ghost"), M(Kim, "kim") })!.UserId);
        Assert.Null(new PartyRoster().Observe(new[] { M(Guid.Empty, "ghost") }));
        Assert.Null(new PartyRoster().Observe(Array.Empty<PartyMember>()));
    }

    /// <summary>Shaped like Jellyfin's SyncPlayManager: the private session map the shim reads, keyed by session id.</summary>
    private sealed class MapSyncPlay : ISyncPlayManager
    {
#pragma warning disable IDE0044, IDE0052 // read by reflection, like the real field
        private readonly ConcurrentDictionary<string, FakeGroup> _sessionToGroupMap = new(StringComparer.OrdinalIgnoreCase);
#pragma warning restore IDE0044, IDE0052
        private readonly GroupInfoDto[] _groups;

        public MapSyncPlay(GroupInfoDto[] groups) => _groups = groups;

        public void Join(string sessionId, Guid groupId) => _sessionToGroupMap[sessionId] = new FakeGroup(groupId);

        public GroupInfoDto NewGroup(SessionInfo session, NewGroupRequest request, CancellationToken cancellationToken) => throw new NotSupportedException();

        public void JoinGroup(SessionInfo session, JoinGroupRequest request, CancellationToken cancellationToken) => throw new NotSupportedException();

        public void LeaveGroup(SessionInfo session, LeaveGroupRequest request, CancellationToken cancellationToken) => throw new NotSupportedException();

        public List<GroupInfoDto> ListGroups(SessionInfo session, ListGroupsRequest request) => _groups.ToList();

        public GroupInfoDto GetGroup(SessionInfo session, Guid groupId) => _groups.FirstOrDefault(g => g.GroupId == groupId)!;

        public void HandleRequest(SessionInfo session, IGroupPlaybackRequest request, CancellationToken cancellationToken) => throw new NotSupportedException();

        public bool IsUserActive(Guid userId) => false;
    }

    private sealed class FakeGroup
    {
        public FakeGroup(Guid id) => GroupId = id;

        public Guid GroupId { get; }
    }
}
