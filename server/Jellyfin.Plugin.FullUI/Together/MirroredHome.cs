using System;
using System.Collections.Generic;
using System.Linq;
using Jellyfin.Plugin.FullUI.Api;
using Jellyfin.Plugin.FullUI.Data;
using Jellyfin.Plugin.FullUI.Discovery;
using Jellyfin.Plugin.FullUI.Library;
using Jellyfin.Plugin.FullUI.Recs;
using Jellyfin.Plugin.FullUI.Services;

namespace Jellyfin.Plugin.FullUI.Together;

/// <summary>
/// The leader's Home rebuilt for one follower: the same rows in the same order with the same number of cards, so scroll anchors
/// line up. A title the follower may not see (library access, parental limit) becomes a blank placeholder card that carries no
/// id, name, image or text of the title. Every per-person field is the FOLLOWER's: thumbs, My List, resume progress, minutes left,
/// "S2:E5" label, match score and reason (taken from the follower's own Home when the title is in it, else cleared), and Coming
/// Soon votes and reminders. Nothing of the leader's own ratings, list, votes, scores or reasons leaves this class.
/// </summary>
public sealed class MirroredHome
{
    private readonly HomeService _home;
    private readonly ICatalog _catalog;
    private readonly PluginStore _store;

    public MirroredHome(HomeService home, ICatalog catalog, PluginStore store)
    {
        _home = home;
        _catalog = catalog;
        _store = store;
    }

    /// <summary>Throws when the library cannot be read (the API answers 5xx).</summary>
    public HomeResponse For(Guid leaderId, Guid followerId)
    {
        var leader = _home.GetHomeStrict(leaderId);
        var visible = _catalog.VisibleTo(followerId);
        var byId = CatalogIndex.For(_catalog.All).ById;
        var own = new Dictionary<string, ItemCard>(StringComparer.OrdinalIgnoreCase);
        foreach (var c in _home.GetHome(followerId).Rows.SelectMany(r => r.Items))
        {
            own.TryAdd(c.Id, c);
        }

        var now = Clock.UtcNow;
        var leaderKey = leaderId.ToString("N");
        return _store.Read(d =>
        {
            var latest = new Dictionary<Guid, PlaySignal>();
            foreach (var s in d.Signals)
            {
                if (s.UserId == followerId && (!latest.TryGetValue(s.ItemId, out var l) || s.At > l.At))
                {
                    latest[s.ItemId] = s;
                }
            }

            var votes = d.Votes.Where(v => v.UserId == followerId)
                .GroupBy(v => VoteService.StatusKey(v.MediaType, v.TmdbId))
                .ToDictionary(g => g.Key, g => g.OrderByDescending(v => v.At).First().Vote);
            var reminded = ComingSoonView.RemindedKeys(d, followerId);
            var seasons = new Dictionary<string, int?>();
            if (d.ComingSoon.TryGetValue(leaderKey, out var leaderEntries))
            {
                foreach (var e in leaderEntries)
                {
                    seasons.TryAdd(VoteService.StatusKey(e.MediaType, e.TmdbId), e.SeasonNumber);
                }
            }

            var rows = new List<HomeRow>(leader.Rows.Count);
            for (var ri = 0; ri < leader.Rows.Count; ri++)
            {
                var row = leader.Rows[ri];
                var items = new List<ItemCard>(row.Items.Count);
                for (var ci = 0; ci < row.Items.Count; ci++)
                {
                    items.Add(Card(row.Items[ci], ri, ci));
                }

                var comingSoon = row.ComingSoon?.Select(c =>
                {
                    var key = VoteService.StatusKey(c.MediaType, c.TmdbId);
                    return c with
                    {
                        MyVote = votes.GetValueOrDefault(key),
                        Reminded = reminded.Contains(ComingSoonView.ReminderKey(c.MediaType, c.TmdbId, seasons.GetValueOrDefault(key))),
                    };
                }).ToList();
                rows.Add(row with { Items = items, ComingSoon = comingSoon });
            }

            return new HomeResponse(leader.ServerName, leader.AccentColor, rows);

            ItemCard Card(ItemCard c, int ri, int ci)
            {
                if (!Guid.TryParse(c.Id, out var id) || !visible.Contains(id))
                {
                    return Placeholder(c, ri, ci);
                }

                var key = StoreData.UserItemKey(followerId, id);
                own.TryGetValue(c.Id, out var mine);
                var progress = mine?.Progress
                    ?? (latest.TryGetValue(id, out var sig) ? RecEngine.ResumeProgress(sig, now) : null);
                var minutesLeft = mine?.MinutesLeft
                    ?? (progress is double p && byId.TryGetValue(id, out var item) ? RecEngine.MinutesLeft(item, p) : null);
                return c with
                {
                    MyRating = d.Ratings.GetValueOrDefault(key),
                    InMyList = d.MyList.Contains(key),
                    Progress = progress,
                    MinutesLeft = progress is null ? null : minutesLeft,
                    SeriesLabel = mine?.SeriesLabel,
                    MatchPercent = mine?.MatchPercent,
                    Reason = mine?.Reason,
                    Placeholder = false,
                };
            }
        });
    }

    /// <summary>A blank slot: keeps the row position (and Top 10 rank number) but nothing that identifies the title.</summary>
    internal static ItemCard Placeholder(ItemCard c, int row, int index) => new(
        Id: $"placeholder-{row}-{index}",
        Name: string.Empty,
        Type: c.Type,
        Year: null,
        Rating: null,
        Rated: null,
        Overview: null,
        Genres: Array.Empty<string>(),
        RuntimeMinutes: null,
        Badges: Array.Empty<string>(),
        TrailerKey: null,
        TmdbId: null,
        Progress: null,
        HasBackdrop: false,
        HasLogo: false,
        MyRating: 0,
        InMyList: false,
        Rank: c.Rank,
        Placeholder: true);
}
