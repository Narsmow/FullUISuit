using System.IO.Pipelines;
using System.Security.Claims;
using System.Text;
using System.Text.Json;
using System.Text.Json.Nodes;
using Jellyfin.Plugin.FullUI.Api;
using Jellyfin.Plugin.FullUI.Data;
using Jellyfin.Plugin.FullUI.DiscoveryTests;
using Jellyfin.Plugin.FullUI.Library;
using Jellyfin.Plugin.FullUI.Recs;
using Jellyfin.Plugin.FullUI.Services;
using Jellyfin.Plugin.FullUI.Together;
using Microsoft.AspNetCore.Http;
using Microsoft.AspNetCore.Mvc;
using Microsoft.AspNetCore.Mvc.Controllers;
using Microsoft.AspNetCore.Mvc.Infrastructure;
using Microsoft.AspNetCore.Routing;
using Microsoft.Extensions.Logging.Abstractions;

namespace Jellyfin.Plugin.FullUI.ApiTests;

/// <summary>A SyncPlay stand-in: which (user, device) session is in which group, and each group's members in Jellyfin's order.</summary>
internal sealed class FakeSyncPlayGroups : ISyncPlayGroups
{
    private readonly object _gate = new();
    private readonly Dictionary<(Guid User, string Device), Guid> _sessions = new();
    private readonly Dictionary<Guid, List<PartyMember>> _members = new();
    private readonly HashSet<Guid> _ended = new();

    public string GroupName { get; set; } = "Movie night";

    public void Join(Guid user, string name, string device, Guid group)
    {
        lock (_gate)
        {
            _sessions[(user, device)] = group;
            var list = _members.TryGetValue(group, out var l) ? l : _members[group] = new List<PartyMember>();
            if (!list.Any(m => m.UserId == user))
            {
                list.Add(new PartyMember(user, name));
            }

            _ended.Remove(group);
        }
    }

    public void Leave(Guid user, string device)
    {
        lock (_gate)
        {
            if (_sessions.Remove((user, device), out var group) && !_sessions.Any(s => s.Key.User == user && s.Value == group))
            {
                _members[group].RemoveAll(m => m.UserId == user);
            }
        }
    }

    /// <summary>Jellyfin lists members in another order (as its Dictionary does after someone left).</summary>
    public void Reorder(Guid group, params Guid[] order)
    {
        lock (_gate)
        {
            var list = _members[group];
            _members[group] = order.Select(u => list.First(m => m.UserId == u)).ToList();
        }
    }

    public void End(Guid group)
    {
        lock (_gate)
        {
            foreach (var k in _sessions.Where(s => s.Value == group).Select(s => s.Key).ToList())
            {
                _sessions.Remove(k);
            }

            _members.Remove(group);
            _ended.Add(group);
        }
    }

    public PartyGroup? GroupOf(PartyCaller caller)
    {
        lock (_gate)
        {
            return caller.DeviceId is not null && _sessions.TryGetValue((caller.UserId, caller.DeviceId), out var g) && _members.TryGetValue(g, out var m)
                ? new PartyGroup(g, GroupName, m.ToList())
                : null;
        }
    }

    public bool? StillExists(Guid groupId, Guid knownMemberUserId)
    {
        lock (_gate)
        {
            return _ended.Contains(groupId) ? false : _members.ContainsKey(groupId) ? true : null;
        }
    }
}

/// <summary>A catalog where each user can be denied some titles (library access / parental limits).</summary>
internal sealed class PerUserCatalog : ICatalog
{
    public PerUserCatalog(IReadOnlyList<CatalogItem> items) => All = items;

    public IReadOnlyList<CatalogItem> All { get; }

    public Dictionary<Guid, HashSet<Guid>> Hidden { get; } = new();

    public IReadOnlySet<Guid> VisibleTo(Guid userId)
        => All.Select(i => i.Id).Where(id => !Hidden.TryGetValue(userId, out var h) || !h.Contains(id)).ToHashSet();

    public void Invalidate()
    {
    }

    public event EventHandler? Changed
    {
        add { }
        remove { }
    }
}

/// <summary>The watch party API: membership, leader rule, long-poll, stream, mirrored Home, limits and expiry.</summary>
public sealed class TogetherTests : IDisposable
{
    internal static readonly Guid Leader = FixtureWorld.Viewer;          // "sam": the rich fixture household viewer
    internal static readonly Guid Follower = new("5a000000-0000-0000-0000-00000000000b"); // "kim"
    private static readonly Guid Stranger = new("5a000000-0000-0000-0000-00000000000c");  // "lee", in another group
    internal static readonly Guid Group1 = new("67000000-0000-0000-0000-000000000001");
    private static readonly Guid Group2 = new("67000000-0000-0000-0000-000000000002");

    private readonly TempStore _ts = new();
    private readonly FixtureWorld _w;
    private readonly FakeSyncPlayGroups _groups = new();
    private readonly PartyStore _parties;
    private readonly PerUserCatalog _catalog;
    private readonly HomeService _home;

    public TogetherTests()
    {
        _w = new FixtureWorld(_ts.Store);
        _catalog = new PerUserCatalog(_w.Items);
        _home = new HomeService(_ts.Store, _catalog, NullLogger<HomeService>.Instance, _w.Config, _w.NextUp);
        _parties = new PartyStore(_groups, NullLogger<PartyStore>.Instance);
    }

    public void Dispose()
    {
        _parties.Dispose();
        _ts.Dispose();
    }

    private void StartParty()
    {
        _groups.Join(Leader, "sam", "dev-sam", Group1);
        _groups.Join(Follower, "kim", "dev-kim", Group1);
        _groups.Join(Stranger, "lee", "dev-lee", Group2);
    }

    private static string DeviceOf(Guid user) => user == Leader ? "dev-sam" : user == Follower ? "dev-kim" : "dev-lee";

    private TogetherController Ctl(Guid user, string? body = null, Stream? response = null, string? device = null)
        => Build(_groups, _parties, _home, _catalog, _ts.Store, user, device ?? DeviceOf(user), body, response);

    /// <summary>A controller signed in as <paramref name="user"/> on <paramref name="device"/> (the two claims Jellyfin puts in the token).</summary>
    internal static TogetherController Build(ISyncPlayGroups groups, PartyStore parties, HomeService home, ICatalog catalog, PluginStore store, Guid user, string device, string? body = null, Stream? response = null)
    {
        var c = new TogetherController(groups, parties, new MirroredHome(home, catalog, store), home, NullLogger<TogetherController>.Instance);
        var ctx = new DefaultHttpContext
        {
            User = new ClaimsPrincipal(new ClaimsIdentity(
                new[] { new Claim("Jellyfin-UserId", user.ToString("N")), new Claim("Jellyfin-DeviceId", device) }, "test")),
        };
        if (body is not null)
        {
            var bytes = Encoding.UTF8.GetBytes(body);
            ctx.Request.Body = new MemoryStream(bytes);
            ctx.Request.ContentLength = bytes.Length;
            ctx.Request.ContentType = "application/json";
        }

        if (response is not null)
        {
            ctx.Response.Body = response;
        }

        c.ControllerContext = new ControllerContext(new ActionContext(ctx, new RouteData(), new ControllerActionDescriptor()));
        return c;
    }

    private static int Status(IActionResult r) => ((IStatusCodeActionResult)r).StatusCode ?? 200;

    private static JsonNode Json(IActionResult r) => JsonNode.Parse(JsonSerializer.Serialize(((JsonResult)r).Value, SafeApi.CamelCase))!;

    internal static string UiState(string route = "home", int index = 3) =>
        "{\"state\":{\"at\":1767225600000,\"route\":{\"kind\":\"" + route + "\"},\"scroll\":{\"rowId\":\"toppicks\",\"index\":" + index
        + ",\"frac\":0.25,\"y\":0.42},\"hero\":{\"state\":\"playing\",\"muted\":true,\"t\":12.4}}}";

    private async Task<long> Post(Guid user, string? body = null)
    {
        var r = await Ctl(user, body ?? UiState()).PostState(default);
        Assert.Equal(200, Status(r));
        return Json(r)["seq"]!.GetValue<long>();
    }

    // ------------------------------------------------------------------ membership

    [Fact]
    public void Me_SaysNotInAParty_WhenTheCallersSessionIsInNoGroup()
    {
        var me = Json(Ctl(Follower).Me());
        Assert.False(me["inParty"]!.GetValue<bool>());
        Assert.False(me["isLeader"]!.GetValue<bool>());
        Assert.Empty(me["members"]!.AsArray());
        Assert.Null(me["groupId"]);
    }

    [Fact]
    public void Me_NamesTheLeader_AndTheMembersInLeaderOrder()
    {
        StartParty();
        var follower = Json(Ctl(Follower).Me());
        Assert.True(follower["inParty"]!.GetValue<bool>());
        Assert.Equal(Group1.ToString("N"), follower["groupId"]!.GetValue<string>());
        Assert.Equal("Movie night", follower["groupName"]!.GetValue<string>());
        Assert.Equal("sam", follower["leaderName"]!.GetValue<string>());
        Assert.False(follower["isLeader"]!.GetValue<bool>());
        Assert.Equal(new[] { "sam", "kim" }, follower["members"]!.AsArray().Select(n => n!.GetValue<string>()));
        Assert.True(Json(Ctl(Leader).Me())["isLeader"]!.GetValue<bool>());
    }

    [Fact]
    public void TheSameUserOnAnotherDevice_IsNotInTheParty()
    {
        // Membership is per session (user + device from the token), not per account.
        StartParty();
        Assert.False(Json(Ctl(Follower, device: "dev-kim-phone").Me())["inParty"]!.GetValue<bool>());
    }

    [Fact]
    public async Task NonMembers_Get409_AndFollowers_Get403_OnPost()
    {
        StartParty();
        var outsider = new Guid("5a000000-0000-0000-0000-0000000000ff");
        Assert.Equal(409, Status(await Ctl(outsider).PostState(default)));
        Assert.Equal(409, Status(await Ctl(outsider).GetState(0, 0, default)));
        Assert.Equal(409, Status(Ctl(outsider).Home()));
        Assert.Equal(409, Status(await Ctl(outsider, response: new MemoryStream()).Stream(default)));

        var forbidden = await Ctl(Follower, UiState()).PostState(default);
        Assert.Equal(403, Status(forbidden));
        Assert.Contains("sam", Json(forbidden)["message"]!.GetValue<string>());
        Assert.Equal(1, await Post(Leader));
    }

    [Fact]
    public async Task AnotherGroup_NeverSeesThisGroupsScreen()
    {
        StartParty();
        _groups.Join(new Guid("5a000000-0000-0000-0000-0000000000dd"), "dee", "dev-dee", Group2);
        await Post(Leader, UiState("title"));
        await Post(Stranger, UiState("search")); // lee leads group 2

        var mine = Json(await Ctl(Follower).GetState(0, 0, default));
        Assert.Equal("title", mine["state"]!["route"]!["kind"]!.GetValue<string>());
        Assert.Equal("sam", mine["leaderName"]!.GetValue<string>());

        var theirs = Json(await Ctl(new Guid("5a000000-0000-0000-0000-0000000000dd"), device: "dev-dee").GetState(0, 0, default));
        Assert.Equal("search", theirs["state"]!["route"]!["kind"]!.GetValue<string>());
        Assert.Equal("lee", theirs["leaderName"]!.GetValue<string>());
    }

    [Fact]
    public void AGroupThatDoesNotListTheCallersAccount_IsRejected()
    {
        // Cross-check: even if the SyncPlay lookup pointed at a group, the caller must be one of its members.
        var lying = new LyingGroups();
        var c = new TogetherController(lying, _parties, new MirroredHome(_home, _catalog, _ts.Store), _home, NullLogger<TogetherController>.Instance);
        c.ControllerContext = Ctl(Follower).ControllerContext;
        Assert.False(Json(c.Me())["inParty"]!.GetValue<bool>());
    }

    // ------------------------------------------------------------------ leader = creator, handover

    [Fact]
    public async Task TheCreatorLeads_AndWhenTheyLeave_TheNextEarliestTakesOver()
    {
        StartParty();
        var third = new Guid("5a000000-0000-0000-0000-0000000000ee");
        _groups.Join(third, "eve", "dev-eve", Group1);
        Assert.Equal("sam", Json(Ctl(third, device: "dev-eve").Me())["leaderName"]!.GetValue<string>());
        Assert.Equal(1, await Post(Leader));

        // Jellyfin reorders its list (slot reuse after a leave): the leader does not change.
        _groups.Reorder(Group1, third, Follower, Leader);
        Assert.Equal("sam", Json(Ctl(Follower).Me())["leaderName"]!.GetValue<string>());

        _groups.Leave(Leader, "dev-sam");
        var me = Json(Ctl(Follower).Me());
        Assert.Equal("kim", me["leaderName"]!.GetValue<string>());
        Assert.True(me["isLeader"]!.GetValue<bool>());

        // The handover moves the sequence on so followers learn the new leader's name, with the last screen kept.
        var snap = Json(await Ctl(third, device: "dev-eve").GetState(1, 0, default));
        Assert.Equal(2, snap["seq"]!.GetValue<long>());
        Assert.Equal("kim", snap["leaderName"]!.GetValue<string>());
        Assert.Equal("home", snap["state"]!["route"]!["kind"]!.GetValue<string>());

        Assert.Equal(409, Status(await Ctl(Leader, UiState()).PostState(default))); // sam is no longer in the group
        Assert.Equal(3, await Post(Follower));

        // Sam comes back: at the end of the line, kim keeps leading.
        _groups.Join(Leader, "sam", "dev-sam", Group1);
        Assert.Equal(403, Status(await Ctl(Leader, UiState()).PostState(default)));
        Assert.Equal(new[] { "kim", "eve", "sam" }, Json(Ctl(Leader).Me())["members"]!.AsArray().Select(n => n!.GetValue<string>()));
    }

    // ------------------------------------------------------------------ POST validation

    [Theory]
    [InlineData("not json")]
    [InlineData("[1,2]")]
    [InlineData("{\"route\":{\"kind\":\"home\"}}")]
    [InlineData("{\"state\":[1]}")]
    [InlineData("{\"state\":\"home\"}")]
    [InlineData("")]
    public async Task PostState_RejectsAnythingButAStateObject(string body)
    {
        StartParty();
        var r = await Ctl(Leader, body).PostState(default);
        Assert.Equal(400, Status(r));
        Assert.NotNull(Json(r)["message"]);
        Assert.Null(_parties.Snapshot(Group1)!.State);
    }

    [Fact]
    public async Task PostState_AcceptsUpTo8KB_AndRejectsMore()
    {
        StartParty();
        string Body(int stateBytes)
        {
            const string prefix = "{\"pad\":\"";
            const string suffix = "\"}";
            return "{\"state\":" + prefix + new string('x', stateBytes - prefix.Length - suffix.Length) + suffix + "}";
        }

        Assert.Equal(200, Status(await Ctl(Leader, Body(PartyStore.MaxStateBytes)).PostState(default)));
        Assert.Equal(400, Status(await Ctl(Leader, Body(PartyStore.MaxStateBytes + 1)).PostState(default)));
        Assert.Equal(400, Status(await Ctl(Leader, Body(64 * 1024)).PostState(default)));
        Assert.Equal(1, _parties.Snapshot(Group1)!.Seq);
    }

    [Fact]
    public async Task ABurstOfUpdates_IsAllAccepted_AndFollowersGetTheNewest()
    {
        StartParty();
        for (var i = 1; i <= 60; i++)
        {
            Assert.Equal(i, await Post(Leader, UiState(index: i)));
        }

        var r = Json(await Ctl(Follower).GetState(0, 5, default));
        Assert.Equal(60, r["seq"]!.GetValue<long>());
        Assert.Equal(60, r["state"]!["scroll"]!["index"]!.GetValue<int>());
    }

    // ------------------------------------------------------------------ long-poll

    [Fact]
    public async Task LongPoll_ReturnsTheSnapshotAtOnce_ForALateJoiner()
    {
        StartParty();
        await Post(Leader);
        await Post(Leader, UiState("movies"));
        var started = DateTime.UtcNow;
        var r = Json(await Ctl(Follower).GetState(0, 25, default));
        Assert.True(DateTime.UtcNow - started < TimeSpan.FromSeconds(2));
        Assert.Equal(2, r["seq"]!.GetValue<long>());
        Assert.Equal("movies", r["state"]!["route"]!["kind"]!.GetValue<string>());
    }

    [Fact]
    public async Task LongPoll_WaitsForTheNextUpdate()
    {
        StartParty();
        await Post(Leader);
        var pending = Ctl(Follower).GetState(1, 10, default);
        await Task.Delay(150);
        Assert.False(pending.IsCompleted);
        await Post(Leader, UiState("shows"));
        var r = await pending.WaitAsync(TimeSpan.FromSeconds(3));
        Assert.Equal(200, Status(r));
        Assert.Equal(2, Json(r)["seq"]!.GetValue<long>());
        Assert.Equal("shows", Json(r)["state"]!["route"]!["kind"]!.GetValue<string>());
        Assert.Equal(0, _parties.Subscribers(Group1));
    }

    [Fact]
    public async Task LongPoll_Answers204_WhenNothingChanges()
    {
        StartParty();
        Assert.IsType<NoContentResult>(await Ctl(Follower).GetState(0, 0, default));
        var started = DateTime.UtcNow;
        Assert.IsType<NoContentResult>(await Ctl(Follower).GetState(0, 1, default));
        Assert.True(DateTime.UtcNow - started >= TimeSpan.FromMilliseconds(900));
    }

    [Fact]
    public async Task LongPoll_StopsWhenTheClientGoesAway()
    {
        StartParty();
        using var cts = new CancellationTokenSource();
        var pending = Ctl(Follower).GetState(0, 25, cts.Token);
        await Task.Delay(100);
        Assert.Equal(1, _parties.Subscribers(Group1));
        cts.Cancel();
        var r = await pending.WaitAsync(TimeSpan.FromSeconds(3));
        Assert.Equal(499, Status(r));
        Assert.Equal(0, _parties.Subscribers(Group1));
    }

    [Fact]
    public async Task LongPoll_GivesNothing_WhenTheCallerLeftWhileWaiting()
    {
        StartParty();
        var pending = Ctl(Follower).GetState(0, 10, default);
        await Task.Delay(100);
        _groups.Leave(Follower, "dev-kim");
        await Post(Leader);
        Assert.IsType<NoContentResult>(await pending.WaitAsync(TimeSpan.FromSeconds(3)));
    }

    [Fact]
    public async Task TooManyFollowers_Get429_NotAnUnboundedQueue()
    {
        StartParty();
        Ctl(Follower).Me(); // FullUI learns of the party on the first visit
        var slots = Enumerable.Range(0, PartyStore.MaxSubscribersPerGroup).Select(_ => _parties.Subscribe(Group1)).ToList();
        Assert.All(slots, Assert.NotNull);
        Assert.Null(_parties.Subscribe(Group1));
        Assert.Equal(429, Status(await Ctl(Follower).GetState(0, 5, default)));
        Assert.Equal(429, Status(await Ctl(Follower, response: new MemoryStream()).Stream(default)));
        slots.ForEach(s => s!.Dispose());
        Assert.Equal(0, _parties.Subscribers(Group1));
    }

    // ------------------------------------------------------------------ stream

    private sealed class Sse : IAsyncDisposable
    {
        private readonly Pipe _pipe = new();
        private readonly StreamReader _reader;

        public Sse() => _reader = new StreamReader(_pipe.Reader.AsStream(), Encoding.UTF8);

        public Stream Body => _pipe.Writer.AsStream();

        /// <summary>The next block (lines up to a blank line).</summary>
        public async Task<string> Next(int timeoutMs = 3000)
        {
            using var cts = new CancellationTokenSource(timeoutMs);
            var sb = new StringBuilder();
            while (true)
            {
                var line = await _reader.ReadLineAsync(cts.Token);
                if (line is null)
                {
                    return sb.Length == 0 ? "<eof>" : sb.ToString();
                }

                if (line.Length == 0)
                {
                    if (sb.Length > 0)
                    {
                        return sb.ToString();
                    }

                    continue;
                }

                sb.Append(line).Append('\n');
            }
        }

        public void Complete() => _pipe.Writer.Complete();

        public ValueTask DisposeAsync()
        {
            _reader.Dispose();
            return ValueTask.CompletedTask;
        }
    }

    private static JsonNode Data(string block)
    {
        var lines = block.Split('\n', StringSplitOptions.RemoveEmptyEntries);
        Assert.Equal("event: state", lines[0]);
        Assert.StartsWith("data: ", lines[1]);
        return JsonNode.Parse(lines[1]["data: ".Length..])!;
    }

    [Fact]
    public async Task Stream_StartsWithTheSnapshot_ThenSendsEachUpdate_AndKeepalives()
    {
        StartParty();
        await Post(Leader, UiState("title"));
        await using var sse = new Sse();
        using var cts = new CancellationTokenSource();
        var ctl = Ctl(Follower, response: sse.Body);
        ctl.KeepAlive = TimeSpan.FromMilliseconds(200);
        var running = ctl.Stream(cts.Token);

        var first = Data(await sse.Next());
        Assert.Equal(1, first["seq"]!.GetValue<long>());
        Assert.Equal("sam", first["leaderName"]!.GetValue<string>());
        Assert.Equal("title", first["state"]!["route"]!["kind"]!.GetValue<string>());
        Assert.Equal("text/event-stream", ctl.Response.ContentType);
        Assert.Equal("no", ctl.Response.Headers["X-Accel-Buffering"].ToString());

        await Post(Leader, UiState("search"));
        var second = Data(await sse.Next());
        Assert.Equal(2, second["seq"]!.GetValue<long>());
        Assert.Equal("search", second["state"]!["route"]!["kind"]!.GetValue<string>());

        Assert.Equal(": keepalive\n", await sse.Next());
        Assert.Equal(1, _parties.Subscribers(Group1));

        cts.Cancel();
        Assert.IsType<EmptyResult>(await running.WaitAsync(TimeSpan.FromSeconds(3)));
        Assert.Equal(0, _parties.Subscribers(Group1));
    }

    [Fact]
    public async Task Stream_FirstEventIsASnapshot_EvenBeforeTheLeaderSentAnything()
    {
        StartParty();
        await using var sse = new Sse();
        using var cts = new CancellationTokenSource();
        var running = Ctl(Follower, response: sse.Body).Stream(cts.Token);
        var first = Data(await sse.Next());
        Assert.Equal(0, first["seq"]!.GetValue<long>());
        Assert.Null(first["state"]);
        cts.Cancel();
        await running.WaitAsync(TimeSpan.FromSeconds(3));
    }

    [Fact]
    public async Task Stream_Ends_WhenTheCallerLeavesTheGroup()
    {
        StartParty();
        await using var sse = new Sse();
        var ctl = Ctl(Follower, response: sse.Body);
        ctl.KeepAlive = TimeSpan.FromMilliseconds(100);
        var running = ctl.Stream(default);
        Data(await sse.Next());
        _groups.Leave(Follower, "dev-kim");
        await Post(Leader, UiState("secret"));
        Assert.IsType<EmptyResult>(await running.WaitAsync(TimeSpan.FromSeconds(3)));
        sse.Complete();
        var rest = await sse.Next();
        Assert.DoesNotContain("secret", rest); // nothing after leaving
        Assert.Equal(0, _parties.Subscribers(Group1));
    }

    [Fact]
    public async Task Stream_Ends_WhenThePartyEnds()
    {
        StartParty();
        await using var sse = new Sse();
        var running = Ctl(Follower, response: sse.Body).Stream(default);
        Data(await sse.Next());
        _groups.End(Group1);
        Assert.Equal(1, _parties.Sweep());
        Assert.IsType<EmptyResult>(await running.WaitAsync(TimeSpan.FromSeconds(3)));
    }

    [Fact]
    public async Task Stream_EndsQuietly_WhenWritingFails()
    {
        StartParty();
        var r = await Ctl(Follower, response: new BrokenStream()).Stream(default);
        Assert.IsType<JsonResult>(r); // nothing was sent yet in a test context, so a friendly 500 body
        Assert.Equal(500, Status(r));
        Assert.Equal(0, _parties.Subscribers(Group1));
    }

    private sealed class BrokenStream : MemoryStream
    {
        public override ValueTask WriteAsync(ReadOnlyMemory<byte> buffer, CancellationToken cancellationToken = default) => throw new IOException("client gone");
    }

    // ------------------------------------------------------------------ mirrored Home

    private static readonly Guid Hidden1 = FixtureWorld.Id(8);   // Interstellar: in the leader's Continue Watching
    private static readonly Guid Hidden2 = FixtureWorld.Id(10);  // Parasite: in the leader's My List and Top 10

    private void SeedFollower()
    {
        _catalog.Hidden[Follower] = new HashSet<Guid> { Hidden1, Hidden2 };
        _ts.Store.Write(d =>
        {
            d.Ratings[StoreData.UserItemKey(Follower, FixtureWorld.Id(1))] = -1;     // leader loves Arrival; kim does not
            d.MyList.Add(StoreData.UserItemKey(Follower, FixtureWorld.Id(31)));      // kim's own list
            d.Signals.Add(new PlaySignal { UserId = Follower, ItemId = FixtureWorld.Id(31), IsEpisode = true, Season = 1, Episode = 2, At = FixtureWorld.Now.AddDays(-1), Completion = 0.5 });
            d.Votes.Add(new VoteEntry { UserId = Follower, TmdbId = 1004, MediaType = "movie", Vote = 1, Title = "Spider-Man: Brand New Day", At = FixtureWorld.Now.AddDays(-1) });
        });
    }

    [Fact]
    public void Home_ForAFollower_IsTheLeadersRows_WithBlanksAndTheirOwnFields()
    {
        using var _ = Clock.Fix(FixtureWorld.Now);
        StartParty();
        SeedFollower();
        var leaderHome = _home.GetHomeStrict(Leader);
        var followerOwn = _home.GetHomeStrict(Follower).Rows.SelectMany(r => r.Items).GroupBy(c => c.Id).ToDictionary(g => g.Key, g => g.First());
        var mirrored = (HomeResponse)((JsonResult)Ctl(Follower).Home()).Value!;

        Assert.Equal(leaderHome.Rows.Select(r => (r.Id, r.Title, r.Items.Count)), mirrored.Rows.Select(r => (r.Id, r.Title, r.Items.Count)));
        var hiddenIds = new[] { Hidden1, Hidden2 }.Select(i => i.ToString("N")).ToHashSet();
        Assert.Contains(leaderHome.Rows.SelectMany(r => r.Items), c => hiddenIds.Contains(c.Id));
        var placeholders = 0;
        for (var ri = 0; ri < leaderHome.Rows.Count; ri++)
        {
            for (var ci = 0; ci < leaderHome.Rows[ri].Items.Count; ci++)
            {
                var lc = leaderHome.Rows[ri].Items[ci];
                var mc = mirrored.Rows[ri].Items[ci];
                if (hiddenIds.Contains(lc.Id))
                {
                    placeholders++;
                    Assert.True(mc.Placeholder);
                    Assert.Equal($"placeholder-{ri}-{ci}", mc.Id);
                    Assert.Equal(string.Empty, mc.Name);
                    Assert.Null(mc.Overview);
                    Assert.Null(mc.TmdbId);
                    Assert.Null(mc.TrailerKey);
                    Assert.Null(mc.ImageTag);
                    Assert.False(mc.HasBackdrop || mc.HasLogo);
                    Assert.Empty(mc.Badges);
                    Assert.Empty(mc.Genres);
                    Assert.Equal(lc.Rank, mc.Rank);
                    continue;
                }

                Assert.False(mc.Placeholder);
                Assert.Equal(lc.Id, mc.Id);
                Assert.Equal(lc.Name, mc.Name);
                var id = Guid.Parse(lc.Id);
                var key = StoreData.UserItemKey(Follower, id);
                Assert.Equal(_ts.Store.Read(d => d.Ratings.GetValueOrDefault(key)), mc.MyRating);
                Assert.Equal(_ts.Store.Read(d => d.MyList.Contains(key)), mc.InMyList);
                followerOwn.TryGetValue(lc.Id, out var own);
                Assert.Equal(own?.Reason, mc.Reason);
                Assert.Equal(own?.MatchPercent, mc.MatchPercent);
                Assert.Equal(own?.SeriesLabel, mc.SeriesLabel);
            }
        }

        Assert.True(placeholders >= 2);
        var all = mirrored.Rows.SelectMany(r => r.Items).Where(c => !c.Placeholder).ToList();
        Assert.Equal(-1, all.First(c => c.Id == FixtureWorld.Id(1).ToString("N")).MyRating);
        Assert.DoesNotContain(all, c => c.MyRating == 2); // the leader's loves never show
        Assert.All(all.Where(c => c.InMyList), c => Assert.Equal(FixtureWorld.Id(31).ToString("N"), c.Id));
        var severance = all.Where(c => c.Id == FixtureWorld.Id(31).ToString("N")).ToList();
        Assert.NotEmpty(severance);
        Assert.All(severance, c => Assert.Equal(0.5, c.Progress)); // kim's own progress, not the leader's S2:E5 at 35 %

        // Nothing identifying a hidden title anywhere in the response.
        var json = JsonSerializer.Serialize(mirrored, SafeApi.CamelCase);
        Assert.DoesNotContain("Interstellar", json);
        Assert.DoesNotContain("Parasite", json);
        Assert.DoesNotContain(Hidden1.ToString("N"), json);
        Assert.DoesNotContain(Hidden2.ToString("N"), json);
    }

    [Fact]
    public void Home_ComingSoon_CarriesTheFollowersVotesAndReminders()
    {
        using var _ = Clock.Fix(FixtureWorld.Now);
        StartParty();
        SeedFollower();
        var leaderRow = _home.GetHomeStrict(Leader).Rows.Single(r => r.Id == "comingsoon");
        Assert.Contains(leaderRow.ComingSoon!, c => c.MyVote == 1);   // the leader wants Supergirl
        Assert.Contains(leaderRow.ComingSoon!, c => c.Reminded);      // and asked about The Odyssey
        var mirrored = ((HomeResponse)((JsonResult)Ctl(Follower).Home()).Value!).Rows.Single(r => r.Id == "comingsoon");
        Assert.Equal(leaderRow.ComingSoon!.Select(c => c.TmdbId), mirrored.ComingSoon!.Select(c => c.TmdbId));
        Assert.All(mirrored.ComingSoon!, c => Assert.Equal(c.TmdbId == 1004 ? 1 : 0, c.MyVote));
        Assert.All(mirrored.ComingSoon!, c => Assert.False(c.Reminded));
    }

    [Fact]
    public async Task Home_ForTheLeader_IsTheirNormalHome()
    {
        using var _ = Clock.Fix(FixtureWorld.Now);
        StartParty();
        SeedFollower();
        var (_, mine, _) = await Http.Render(Ctl(Leader).Home());
        var (_, normal, _) = await Http.Render(SafeApi.Json(_home.GetHomeStrict(Leader)));
        Assert.Equal(normal, mine);
        Assert.DoesNotContain("\"placeholder\":true", mine);
    }

    [Fact]
    public void Home_Answers500Friendly_WhenTheLibraryCannotBeRead()
    {
        StartParty();
        var broken = new FakeCatalog { Items = _w.Items, VisibleThrowsFor = Follower };
        var home = new HomeService(_ts.Store, broken, NullLogger<HomeService>.Instance, _w.Config);
        var c = new TogetherController(_groups, _parties, new MirroredHome(home, broken, _ts.Store), home, NullLogger<TogetherController>.Instance);
        c.ControllerContext = Ctl(Follower).ControllerContext;
        var r = c.Home();
        Assert.Equal(500, Status(r));
        Assert.DoesNotContain("boom", Json(r)["message"]!.GetValue<string>());
    }

    // ------------------------------------------------------------------ expiry and bounds

    [Fact]
    public async Task APartyIdleFor6Hours_IsForgotten()
    {
        StartParty();
        using (Clock.Fix(FixtureWorld.Now))
        {
            await Post(Leader);
        }

        using (Clock.Fix(FixtureWorld.Now.AddHours(5)))
        {
            Assert.Equal(0, _parties.Sweep());
        }

        using (Clock.Fix(FixtureWorld.Now.AddHours(6).AddMinutes(1)))
        {
            Assert.Equal(1, _parties.Sweep());
            Assert.Null(_parties.Snapshot(Group1));
            Assert.Equal(0, _parties.Count);
        }

        // The group itself still exists in SyncPlay: the next visit starts a fresh party.
        Assert.True(Json(Ctl(Follower).Me())["inParty"]!.GetValue<bool>());
        Assert.Equal(0, _parties.Snapshot(Group1)!.Seq);
        Assert.Null(_parties.Snapshot(Group1)!.State);
    }

    [Fact]
    public void AnEndedGroup_IsForgotten_ButCannotTellKeepsIt()
    {
        StartParty();
        Ctl(Follower).Me();
        Ctl(Stranger).Me();
        Assert.Equal(2, _parties.Count);
        _groups.End(Group2);
        Assert.Equal(1, _parties.Sweep());
        Assert.NotNull(_parties.Snapshot(Group1));
        Assert.Null(_parties.Snapshot(Group2));
    }

    [Fact]
    public void ThePartyCountIsBounded_TheLeastRecentlyUsedGoesFirst()
    {
        using var parties = new PartyStore(_groups, NullLogger<PartyStore>.Instance);
        var start = FixtureWorld.Now;
        for (var i = 0; i < PartyStore.MaxGroups + 5; i++)
        {
            using (Clock.Fix(start.AddSeconds(i)))
            {
                parties.Observe(new PartyGroup(new Guid(i + 1, 0, 0, new byte[8]), "g", new[] { new PartyMember(Leader, "sam") }));
            }
        }

        Assert.Equal(PartyStore.MaxGroups, parties.Count);
        Assert.Null(parties.Snapshot(new Guid(1, 0, 0, new byte[8])));
        Assert.NotNull(parties.Snapshot(new Guid(PartyStore.MaxGroups + 5, 0, 0, new byte[8])));
    }

    [Fact]
    public void Publish_RefusesAnyoneButTheCurrentLeader()
    {
        var g = new PartyGroup(Group1, "g", new[] { new PartyMember(Leader, "sam"), new PartyMember(Follower, "kim") });
        _parties.Observe(g);
        using var doc = JsonDocument.Parse("{\"a\":1}");
        Assert.Null(_parties.Publish(Group1, Follower, doc.RootElement));
        Assert.Null(_parties.Publish(Group1, Guid.Empty, doc.RootElement));
        Assert.Null(_parties.Publish(Group2, Leader, doc.RootElement));
        Assert.Equal(1, _parties.Publish(Group1, Leader, doc.RootElement));
    }

    [Fact]
    public async Task Responses_AreCamelCase()
    {
        StartParty();
        await Post(Leader);
        foreach (var r in new[] { Ctl(Follower).Me(), await Ctl(Follower).GetState(0, 0, default), Ctl(Follower).Home(), await Ctl(Follower, UiState()).PostState(default) })
        {
            var (_, body, _) = await Http.Render(r);
            Http.AssertCamelCase(body);
        }
    }

    private sealed class LyingGroups : ISyncPlayGroups
    {
        public PartyGroup? GroupOf(PartyCaller caller) => new(Group1, "g", new[] { new PartyMember(Leader, "sam") });

        public bool? StillExists(Guid groupId, Guid knownMemberUserId) => true;
    }
}
