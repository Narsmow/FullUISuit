// Mock Jellyfin (jellyfin-web-like page) + mock FullUI API implementing docs/api-contract.md.
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { ComingSoonCard, HomeRow, ItemCard, NotificationDto } from '../src/types';

const here = dirname(fileURLToPath(import.meta.url));
const dist = join(here, '..', 'dist');
const fixtures = join(here, '..', '..', 'docs', 'contract-fixtures');
/** Real server responses (docs/contract-fixtures) used as the templates for the watch-party routes. */
const fixture = <T>(name: string): T => JSON.parse(readFileSync(join(fixtures, name), 'utf8')) as T;
export const FIX_ME = fixture<Record<string, unknown>>('together-me.json');
export const FIX_STATE = fixture<{ seq: number; leaderName: string; state: Record<string, unknown> }>('together-state.json');
export const FIX_HOME = fixture<{ serverName: string; accentColor: string; rows: HomeRow[] }>('together-home.json');

/** Item ids on the wire are Jellyfin Guids (32 hex digits); tests refer to items by a short key. */
export const G = (key: string): string => {
  const hex = Array.from(key).map((c) => c.charCodeAt(0).toString(16)).join('');
  return ('0'.repeat(32) + hex).slice(-32);
};

const item = (id: string, name: string, o: Partial<ItemCard> = {}): ItemCard => ({
  id,
  name,
  type: 'Movie',
  year: 2021,
  rating: 7.8,
  rated: 'PG-13',
  overview: `Synopsis for ${name}. A long enough description to need clamping, with several sentences. It keeps going for a while so that two lines are definitely not enough room to show everything.`,
  genres: ['Drama', 'Sci-Fi'],
  runtimeMinutes: 112,
  badges: [],
  trailerKey: 'dQw4w9WgXcQ',
  tmdbId: 100,
  progress: null,
  hasBackdrop: true,
  hasLogo: false,
  myRating: 0,
  inMyList: false,
  rank: null,
  ...o,
});

export const ITEMS: ItemCard[] = [
  item(G('a1'), 'Hero <b>Movie</b>', { badges: ['New'], hasLogo: false }),
  item(G('a2'), 'Second Movie', { trailerKey: 'abcdefghijk' }),
  item(G('a3'), 'Third Movie', { trailerKey: null }),
  item(G('s1'), 'Show One', { type: 'Series', badges: ['New Season'], runtimeMinutes: null }),
  item(G('s2'), 'Show Two', { type: 'Series' }),
  item(G('s3'), 'Show Three', { type: 'Series', hasBackdrop: false }),
  item(G('c1'), 'Continue Me', { type: 'Series', progress: 0.4 }),
  item(G('d1'), 'Dune Part Two', { badges: ['Top Rated'] }),
];

const SOON: ComingSoonCard[] = [
  { tmdbId: 501, mediaType: 'movie', title: 'Future Movie', overview: 'Soon', posterPath: '/f.jpg', backdropPath: '/fb.jpg', releaseDate: '2027-03-05', trailerKey: null, myVote: 0 },
  { tmdbId: 502, mediaType: 'tv', title: 'Future Show', overview: 'Soon', posterPath: '/g.jpg', backdropPath: null, releaseDate: '2027-04-01', trailerKey: null, myVote: 0 },
];

export interface Call {
  method: string;
  path: string;
  body?: unknown;
  auth: string | undefined;
  user: string | undefined;
  /** Query string (Together/State long-polls). */
  query?: string;
}

export const GUID_RE = /^[0-9a-f]{8}-?[0-9a-f]{4}-?[0-9a-f]{4}-?[0-9a-f]{4}-?[0-9a-f]{12}$/i;

/** Two accounts so tests can switch users. Token -> user. */
export const USERS: Record<string, { id: string; name: string; admin: boolean }> = {
  tok: { id: G('u1'), name: 'Sam', admin: true },
  tok2: { id: G('u2'), name: 'Alex', admin: false },
};

export class Mock {
  server!: Server;
  port = 0;
  calls: Call[] = [];
  /** Requests for images (Items/.. and Users/..), by path. */
  images: string[] = [];
  failHome = false;
  homeStatus = 500;
  /** Return an empty `rows` array with HTTP 200 (what the server does when a Home build fails). */
  emptyHome = false;
  failSearch = false;
  failNotifications = false;
  /** Fields merged into the Status response (e.g. trailersEnabled:false). */
  statusExtra: Record<string, unknown> = {};
  ollamaEnabled = false;
  accent = '#e50914';
  /** Serve everything under this path prefix (e.g. '/jellyfin'), like a reverse proxy with a base URL. */
  base = '';
  /** Add the experimental-layout (MUI) chrome to the served page. */
  experimental = false;
  /** Initial token in the served page; null = signed out (login page). */
  token: string | null = 'tok';
  notes: NotificationDto[] = [];
  ratings = new Map<string, number>();
  list = new Set<string>();
  votes = new Map<number, number>();
  /** Artificial delay (ms) on Rate, to test rapid clicks. */
  rateDelay = 0;
  /** Per-item overrides merged into every ItemCard sent (matchPercent, reason, seriesLabel, minutesLeft...). */
  cardExtra: Record<string, Partial<ItemCard>> = {};
  /** Add this many generic genre rows to Home (to test lazy rows). */
  extraRows = 0;
  /** `<html lang>` of the served page (jellyfin-web sets it from the user's language). */
  lang = 'en';
  /** Optional `groups` in Search responses (people / genre grouping, server-driven). */
  searchGroups: unknown = undefined;
  /** What GET /MediaSegments/{id} does: ok | 404 | 500 | garbage (not JSON) | malformed (JSON, wrong shape). */
  segmentsMode: 'ok' | '404' | '500' | 'garbage' | 'malformed' = 'ok';
  /** Segments served by 'ok' mode, in ticks like the real API. */
  segments: Array<{ Type: string; StartTicks: number; EndTicks: number }> = [];
  /** Requests made to the core API (MediaSegments, Sessions) with their auth header. */
  coreCalls: Array<{ path: string; auth: string | undefined }> = [];
  /** The item the Sessions API reports as now playing. */
  nowPlayingId = G('s1');
  /** Audio streams GET /Users/{uid}/Items/{id} reports (null = 404, like an item the user cannot see). */
  audioStreams: Array<{ Index: number; DisplayTitle?: string; Language?: string; IsDefault?: boolean }> | null = [];
  /** AudioStreamIndex the Sessions API reports for this device. */
  audioIndex: number | null = null;
  /** jellyfin-web shows its own OSD audio button (it sees 2+ tracks). */
  nativeAudioButton = false;

  // ---- watch party (one server shared by every browser context) ----
  /** An older server without the Together routes: every one answers 404. */
  togetherMissing = false;
  /** The SyncPlay group: member tokens, leader (the creator) first. null = nobody is in a group. */
  party: { groupId: string; name: string; members: string[] } | null = null;
  partySeq = 0;
  partyState: Record<string, unknown> | null = null;
  /** ok = real SSE; fail = 500; close = 200 then ends at once; silent = 200 and never a byte (a buffering proxy). */
  streamMode: 'ok' | 'fail' | 'close' | 'silent' = 'ok';
  keepaliveMs = 15000;
  /** jellyfin-web's header SyncPlay button: ok, hidden (`.hide`: SyncPlay off for this user) or missing (other layout). */
  syncButton: 'ok' | 'hidden' | 'missing' = 'ok';
  /** Open event streams (for assertions). */
  streamsOpen = 0;
  private waiters = new Set<() => void>();

  reset(): void {
    this.calls = [];
    this.images = [];
    this.failHome = false;
    this.homeStatus = 500;
    this.emptyHome = false;
    this.failSearch = false;
    this.failNotifications = false;
    this.statusExtra = {};
    this.ollamaEnabled = false;
    this.accent = '#e50914';
    this.base = '';
    this.experimental = false;
    this.token = 'tok';
    this.rateDelay = 0;
    this.cardExtra = {};
    this.extraRows = 0;
    this.lang = 'en';
    this.searchGroups = undefined;
    this.segmentsMode = 'ok';
    this.segments = [];
    this.audioStreams = [];
    this.audioIndex = null;
    this.nativeAudioButton = false;
    this.coreCalls = [];
    this.togetherMissing = false;
    this.syncButton = 'ok';
    this.party = null;
    this.partySeq = 0;
    this.partyState = null;
    this.streamMode = 'ok';
    this.keepaliveMs = 15000;
    this.wake();
    this.ratings.clear();
    this.list.clear();
    this.votes.clear();
    this.notes = [
      { id: '11111111-1111-1111-1111-111111111111', text: 'Future Movie is now on MowFlix', at: new Date(Date.now() - 3600_000).toISOString(), read: false, itemId: G('a2') },
      { id: '22222222-2222-2222-2222-222222222222', text: 'New season of Show One', at: new Date(Date.now() - 86400_000).toISOString(), read: false, itemId: G('s1') },
      { id: '33333333-3333-3333-3333-333333333333', text: 'Welcome!', at: new Date(Date.now() - 5 * 86400_000).toISOString(), read: true, itemId: null },
    ];
  }

  private view(i: ItemCard, extra: Partial<ItemCard> = {}): ItemCard {
    return { ...i, myRating: this.ratings.get(i.id) ?? 0, inMyList: this.list.has(i.id), ...(this.cardExtra[i.id] || {}), ...extra };
  }
  private soon(): ComingSoonCard[] {
    return SOON.map((c) => ({ ...c, myVote: this.votes.get(c.tmdbId) ?? 0 }));
  }
  home(user = 'Sam') {
    const v = (id: string, extra: Partial<ItemCard> = {}) => this.view(ITEMS.find((i) => i.id === G(id))!, extra);
    if (this.emptyHome) return { serverName: 'MowFlix', accentColor: this.accent, rows: [] as HomeRow[] };
    const rows: HomeRow[] = [
      { id: 'continue', title: 'Continue Watching', type: 'continue', items: [v('c1')] },
      { id: 'toppicks', title: `Top Picks for ${user}`, type: 'toppicks', items: [v('a1'), v('a2'), v('s1'), v('a3'), v('s2'), v('d1')] },
      { id: 'top10-movies', title: 'Top 10 Movies Today', type: 'top10', items: [v('a1', { rank: 1 }), v('a2', { rank: 2 }), v('a3', { rank: 3 })] },
      { id: 'trending', title: 'Trending Now', type: 'trending', items: [v('s1'), v('s2'), v('s3'), v('a2')] },
      { id: 'comingsoon', title: 'Coming Soon', type: 'comingsoon', items: [], comingSoon: this.soon() },
      { id: 'empty', title: 'Empty', type: 'recent', items: [] },
    ];
    for (let n = 0; n < this.extraRows; n++) {
      rows.push({ id: 'extra' + n, title: `Extra row ${n}`, type: 'genre', items: [v('a1'), v('a2'), v('s1'), v('a3'), v('s2')] });
    }
    return { serverName: 'MowFlix', accentColor: this.accent, rows };
  }

  /** Puts these tokens in one SyncPlay group (leader first). */
  joinParty(o: PartyOpts = {}): void {
    this.party = { groupId: o.groupId ?? '67000000000000000000000000000001', name: o.name ?? 'Movie night', members: o.members ?? ['tok', 'tok2'] };
    this.partySeq = 0;
    this.partyState = null;
    this.wake();
  }
  endParty(): void {
    this.party = null;
    this.wake();
  }
  /** Wakes every long-poll and stream so they re-check (a new state, a member left, the party ended). */
  wake(): void {
    const w = [...this.waiters];
    this.waiters.clear();
    w.forEach((f) => f());
  }
  private snapshot() {
    const leader = this.party ? USERS[this.party.members[0]] : undefined;
    return { seq: this.partySeq, leaderName: leader ? leader.name : FIX_STATE.leaderName, state: this.partyState };
  }
  private inParty(tok: string): boolean {
    return !!this.party && this.party.members.includes(tok);
  }
  private waitChange(ms: number): Promise<void> {
    return new Promise((resolve) => {
      const done = () => {
        clearTimeout(timer);
        this.waiters.delete(done);
        resolve();
      };
      const timer = setTimeout(done, ms);
      this.waiters.add(done);
    });
  }

  /** docs/api-contract.md "Watch party"; shapes from docs/contract-fixtures/together-*.json. */
  private async together(req: IncomingMessage, res: ServerResponse, route: string, url: URL, tok: string, body: unknown): Promise<void> {
    if (this.togetherMissing) return this.message(res, 404, 'Not found');
    const key = `${req.method} ${route}`;
    if (key === 'GET Together/Me') {
      if (!this.inParty(tok)) return this.json(res, 200, { ...FIX_ME, inParty: false, groupId: null, groupName: null, leaderName: null, isLeader: false, members: [] });
      const p = this.party!;
      return this.json(res, 200, {
        ...FIX_ME,
        inParty: true,
        groupId: p.groupId,
        groupName: p.name,
        leaderName: USERS[p.members[0]].name,
        isLeader: p.members[0] === tok,
        members: p.members.map((m) => USERS[m].name),
      });
    }
    if (!this.inParty(tok)) return this.message(res, 409, "You're not in a watch party right now. Join one with Jellyfin's SyncPlay first.");
    const isLeader = this.party!.members[0] === tok;
    switch (key) {
      case 'POST Together/State': {
        if (!isLeader) return this.message(res, 403, `Only ${USERS[this.party!.members[0]].name} can steer this watch party.`);
        const st = (body as { state?: unknown } | undefined)?.state;
        if (!st || typeof st !== 'object' || Array.isArray(st) || Buffer.byteLength(JSON.stringify(st)) > 8192) {
          return this.message(res, 400, 'That screen update was not valid. Send { "state": { ... } } of at most 8 KB.');
        }
        this.partyState = st as Record<string, unknown>;
        this.partySeq++;
        this.wake();
        return this.json(res, 200, { seq: this.partySeq });
      }
      case 'GET Together/State': {
        const since = Number(url.searchParams.get('since') || 0);
        const wait = Math.max(0, Math.min(25, Number(url.searchParams.get('wait') ?? 25)));
        const deadline = Date.now() + wait * 1000;
        let gone = false;
        req.on('close', () => (gone = true));
        for (;;) {
          if (!this.inParty(tok)) return this.noContent(res);
          if (this.partySeq > since) return this.json(res, 200, this.snapshot());
          const left = deadline - Date.now();
          if (left <= 0 || gone) return this.noContent(res);
          await this.waitChange(left);
        }
      }
      case 'GET Together/Stream':
        return this.stream(req, res, tok);
      case 'GET Together/Home':
        return this.json(res, 200, isLeader ? leaderHome() : FIX_HOME);
      default:
        return this.message(res, 404, 'Not found');
    }
  }

  private async stream(req: IncomingMessage, res: ServerResponse, tok: string): Promise<void> {
    if (this.streamMode === 'fail') return this.problem(res, 500);
    res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache, no-transform', 'x-accel-buffering': 'no' });
    if (this.streamMode === 'close') return void res.end();
    let gone = false;
    this.streamsOpen++;
    req.on('close', () => {
      if (!gone) this.streamsOpen--;
      gone = true;
      this.wake();
    });
    if (this.streamMode === 'silent') return; // headers only, like a proxy that buffers the body: never a byte
    // Like the real server: one `state` event per change, the first one being the current snapshot, `: keepalive` every 15 s.
    // Each event is written in two chunks so the client's parser must handle a block split across reads.
    const send = async (text: string) => {
      const cut = Math.floor(text.length / 2);
      res.write(text.slice(0, cut));
      await new Promise((r) => setTimeout(r, 5));
      if (!gone) res.write(text.slice(cut));
    };
    let seq = this.partySeq;
    await send('event: state\ndata: ' + JSON.stringify(this.snapshot()) + '\n\n');
    let lastWrite = Date.now();
    while (!gone) {
      await this.waitChange(Math.max(1, this.keepaliveMs - (Date.now() - lastWrite)));
      if (gone) break;
      if (!this.inParty(tok) || this.streamMode !== 'ok') {
        gone = true;
        this.streamsOpen--;
        res.end();
        return;
      }
      if (this.partySeq !== seq) {
        seq = this.partySeq;
        await send('event: state\ndata: ' + JSON.stringify(this.snapshot()) + '\n\n');
        lastWrite = Date.now();
      } else if (Date.now() - lastWrite >= this.keepaliveMs) {
        res.write(': keepalive\n\n');
        lastWrite = Date.now();
      }
    }
  }

  async start(): Promise<void> {
    this.reset();
    this.server = createServer((req, res) => void this.handle(req, res));
    await new Promise<void>((r) => this.server.listen(0, '127.0.0.1', r));
    this.port = (this.server.address() as { port: number }).port;
  }
  stop(): Promise<void> {
    return new Promise((r) => this.server.close(() => r()));
  }
  get origin(): string {
    return `http://127.0.0.1:${this.port}`;
  }
  callsTo(method: string, path: string): Call[] {
    return this.calls.filter((c) => c.method === method && c.path === path);
  }

  private json(res: ServerResponse, code: number, body: unknown): void {
    res.writeHead(code, { 'content-type': code >= 400 ? 'application/problem+json' : 'application/json' });
    res.end(JSON.stringify(body));
  }
  /** Jellyfin returns 204 No Content for actions without a body. */
  private noContent(res: ServerResponse): void {
    res.writeHead(204);
    res.end();
  }
  /** ASP.NET ProblemDetails (framework-generated errors, e.g. 500). */
  private problem(res: ServerResponse, status: number): void {
    this.json(res, status, { type: 'https://tools.ietf.org/html/rfc9110', title: status === 401 ? 'Unauthorized' : 'An error occurred', status });
  }
  /** The plugin's own `{ message }` error shape (400/404). */
  private message(res: ServerResponse, status: number, message: string): void {
    this.json(res, status, { message });
  }

  private async handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const url = new URL(req.url || '/', this.origin);
    let p = url.pathname;
    if (this.base) {
      if (p !== this.base && !p.startsWith(this.base + '/')) {
        res.writeHead(404); // a root-absolute URL that ignores the base path is a bug: make it visible
        res.end();
        return;
      }
      p = p.slice(this.base.length) || '/';
    }
    if (p === '/' || p === '/index.html') {
      res.writeHead(200, { 'content-type': 'text/html' });
      res.end(page({ base: this.base, token: this.token, experimental: this.experimental, lang: this.lang, audio: this.audioStreams, nativeAudio: this.nativeAudioButton, syncButton: this.syncButton }));
      return;
    }
    if (p === '/fullui.js' || p === '/fullui.css') {
      res.writeHead(200, { 'content-type': p.endsWith('js') ? 'text/javascript' : 'text/css' });
      res.end(readFileSync(join(dist, p)));
      return;
    }
    if ((p.startsWith('/Items/') || p.startsWith('/Users/')) && p.includes('/Images/')) {
      this.images.push(p + url.search);
      const hue = [...p].reduce((a, c) => a + c.charCodeAt(0), 0) % 360;
      res.writeHead(200, { 'content-type': 'image/svg+xml' });
      res.end(`<svg xmlns="http://www.w3.org/2000/svg" width="320" height="180"><rect width="320" height="180" fill="hsl(${hue},45%,35%)"/></svg>`);
      return;
    }
    const userItem = /^\/Users\/([^/]+)\/Items\/([^/]+)$/.exec(p);
    if (p.startsWith('/MediaSegments/') || p === '/Sessions' || userItem) {
      const auth = req.headers['authorization'] as string | undefined;
      this.coreCalls.push({ path: p + url.search, auth });
      const m = /^MediaBrowser Token="([^"]*)"$/.exec(auth || '');
      if (!m || !USERS[m[1]]) return this.problem(res, 401);
      if (p === '/Sessions') {
        const dev = url.searchParams.get('DeviceId');
        return this.json(
          res,
          200,
          dev ? [{ DeviceId: dev, NowPlayingItem: { Id: this.nowPlayingId }, PlayState: { AudioStreamIndex: this.audioIndex } }] : [],
        );
      }
      if (userItem) {
        if (!GUID_RE.test(userItem[2])) return this.message(res, 400, 'The value is not a valid Guid.');
        if (!this.audioStreams) return this.message(res, 404, 'Not found');
        const streams = [{ Type: 'Video', Index: 0, DisplayTitle: '1080p H264' }, ...this.audioStreams.map((a) => ({ Type: 'Audio', ...a }))];
        return this.json(res, 200, { Id: userItem[2], Name: 'Movie', MediaSources: [{ Id: userItem[2], MediaStreams: streams }] });
      }
      const id = p.slice('/MediaSegments/'.length);
      if (!GUID_RE.test(id)) return this.message(res, 400, 'The value is not a valid Guid.');
      switch (this.segmentsMode) {
        case '404':
          return this.message(res, 404, 'Not found');
        case '500':
          return this.problem(res, 500);
        case 'garbage':
          res.writeHead(200, { 'content-type': 'application/json' });
          return void res.end('<<not json>>');
        case 'malformed':
          return this.json(res, 200, { Items: 'nope', TotalRecordCount: 'x' });
        default:
          return this.json(res, 200, { Items: this.segments.map((x) => ({ Id: G('seg'), ItemId: id, ...x })), TotalRecordCount: this.segments.length });
      }
    }
    if (!p.startsWith('/FullUI/')) {
      res.writeHead(404);
      res.end();
      return;
    }
    let body: unknown;
    if (req.method === 'POST') {
      const chunks: Buffer[] = [];
      for await (const c of req) chunks.push(c as Buffer);
      const txt = Buffer.concat(chunks).toString();
      body = txt ? JSON.parse(txt) : undefined;
    }
    const route = p.slice('/FullUI/'.length);
    const auth = req.headers['authorization'] as string | undefined;
    const tokMatch = /^MediaBrowser Token="([^"]*)"$/.exec(auth || '');
    const user = tokMatch ? USERS[tokMatch[1]] : undefined;
    this.calls.push({
      method: req.method || 'GET',
      path: route + (route === 'Search' ? '?q=' + (url.searchParams.get('q') || '') : ''),
      body,
      auth,
      user: user?.id,
      query: url.search,
    });
    if (!user) return this.problem(res, 401);
    if (route.startsWith('Together/')) return this.together(req, res, route, url, tokMatch![1], body);

    const b = (body || {}) as Record<string, unknown>;
    const needGuid = (v: unknown): boolean => {
      if (typeof v === 'string' && GUID_RE.test(v)) return true;
      this.message(res, 400, 'The value is not a valid Guid.');
      return false;
    };
    switch (`${req.method} ${route}`) {
      case 'GET Status':
        return this.json(res, 200, { serverName: 'MowFlix', accentColor: this.accent, tmdbConfigured: true, ollamaEnabled: this.ollamaEnabled, ...this.statusExtra });
      case 'GET Home':
        if (this.failHome) return this.problem(res, this.homeStatus);
        // in a watch party the leader's own Home is the contract fixture's (followers mirror it through Together/Home)
        if (this.party && this.party.members[0] === tokMatch![1]) return this.json(res, 200, leaderHome());
        return this.json(res, 200, this.home(user.name));
      case 'POST Rate':
        if (!needGuid(b.itemId)) return;
        if (this.rateDelay) await new Promise((r) => setTimeout(r, this.rateDelay));
        this.ratings.set(String(b.itemId), Number(b.rating));
        return this.noContent(res);
      case 'POST MyList':
        if (!needGuid(b.itemId)) return;
        if (b.add) this.list.add(String(b.itemId));
        else this.list.delete(String(b.itemId));
        return this.noContent(res);
      case 'POST Vote':
        this.votes.set(Number(b.tmdbId), Number(b.vote));
        return this.noContent(res);
      case 'GET MyServer':
        return this.json(res, 200, {
          continueWatching: [this.view(ITEMS.find((i) => i.id === G('c1'))!)],
          myList: ITEMS.filter((i) => this.list.has(i.id)).map((i) => this.view(i)),
          wanted: this.soon().filter((c) => c.myVote === 1),
        });
      case 'GET Search': {
        if (this.failSearch) return this.problem(res, 500);
        const q = (url.searchParams.get('q') || '').toLowerCase();
        const found = ITEMS.filter((i) => i.name.toLowerCase().includes(q)).map((i) => this.view(i));
        const body: Record<string, unknown> = { mode: this.ollamaEnabled ? 'semantic' : 'keyword', items: found };
        if (this.searchGroups !== undefined && found.length) body.groups = this.searchGroups;
        return this.json(res, 200, body);
      }
      case 'GET Notifications':
        if (this.failNotifications) return this.problem(res, 500);
        // the second account has no notifications
        return this.json(res, 200, { items: user.id === USERS.tok.id ? this.notes : [] });
      case 'POST Notifications/Read': {
        const ids = b.ids as string[] | null | undefined;
        if (Array.isArray(ids) && ids.some((i) => !GUID_RE.test(i))) return this.message(res, 400, 'The value is not a valid Guid.');
        // null or an empty list both mean "all" (docs/api-contract.md)
        this.notes = this.notes.map((n) => (!ids || ids.length === 0 || ids.includes(n.id) ? { ...n, read: true } : n));
        return this.noContent(res);
      }
      default:
        return this.message(res, 404, 'Not found');
    }
  }
}

export interface PartyOpts {
  /** Member tokens, leader first. */
  members?: string[];
  groupId?: string;
  name?: string;
}

// ---- watch party helpers ---------------------------------------------------------------------
/** The leader's own Home: the fixture with every placeholder slot filled by a title only the leader can see. */
export function leaderHome(): { serverName: string; accentColor: string; rows: HomeRow[] } {
  return {
    ...FIX_HOME,
    rows: FIX_HOME.rows.map((r, ri) => ({
      ...r,
      items: r.items.map((i, ii) =>
        i.placeholder
          ? { ...i, id: G('hid' + ri + '-' + ii), name: `Leader-only ${ri}-${ii}`, placeholder: false, hasBackdrop: true, genres: ['Drama'], badges: [] }
          : i,
      ),
    })),
  };
}

interface PageOpts {
  syncButton: 'ok' | 'hidden' | 'missing';
  lang: string;
  base: string;
  token: string | null;
  experimental: boolean;
  audio?: Array<{ Index: number; DisplayTitle?: string }> | null;
  nativeAudio?: boolean;
}

/** Minimal stand-in for jellyfin-web: native chrome, hash routing, viewshow events, ApiClient. */
function page(o: PageOpts): string {
  const user = o.token ? USERS[o.token] : undefined;
  return `<!doctype html><html lang="${o.lang}"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>Jellyfin (mock)</title><link rel="stylesheet" href="${o.base}/fullui.css"></head>
<body style="margin:0;background:#101010;color:#ddd;font-family:sans-serif">
<div class="skinHeader" id="nativeHeader" style="padding:10px;background:#202020;position:relative">Native header <a href="#/home">home</a> <a href="#/dashboard">dashboard</a>${
    o.syncButton === 'missing'
      ? ''
      : `<button is="paper-icon-button-light" class="headerSyncButton syncButton headerButton headerButtonRight${o.syncButton === 'hidden' ? ' hide' : ''}" title="SyncPlay" style="position:absolute;right:120px;top:4px;width:40px;height:32px">G</button>`
  }</div>
<div class="mainDrawer" id="nativeDrawer">Native drawer</div>
${o.experimental ? '<header class="MuiAppBar-root" id="muiAppBar" style="padding:10px;background:#303030">Experimental app bar</header><div class="MuiDrawer-root" id="muiDrawer">Experimental drawer</div>' : ''}
<div class="mainAnimatedPages" style="padding:20px">
  <div id="nativeHome" class="page">Native home page</div>
  <div id="nativeDetails" class="page" hidden>Native details page <select is="emby-select" class="selectAudio detailTrackSelect">${(o.audio || []).map((a) => `<option value="${a.Index}">${a.DisplayTitle || a.Index}</option>`).join('')}</select> <button class="btnPlay" id="nativePlay" onclick="window.__played=(window.__played||0)+1;var s=document.querySelector('.selectAudio');window.__playedAudio=s?s.value:null">Play</button></div>
  <div id="nativeDash" class="page" hidden>Native dashboard</div>
  <div id="nativeLogin" class="page" hidden>Native login</div>
  <div id="nativeVideo" class="page" hidden>Native video page
    <div class="videoOsdBottom"><div class="buttons focuscontainer-x"><button class="btnPlayPause" id="nativePlayPause">Pause</button><button class="btnNextTrack hide" id="nativeNext">Next</button><button class="btnAudio${o.nativeAudio ? '' : ' hide'} autoSize" id="nativeAudio">Audio</button><button class="btnVideoOsdSettings autoSize">Settings</button></div></div>
    <div class="upNextContainer hide"></div>
  </div>
</div>
<script>
window.__logout = 0;
window.__token = ${JSON.stringify(o.token)};
window.__users = ${JSON.stringify(USERS)};
var BASE = ${JSON.stringify(o.base)};
// Same contract as jellyfin-apiclient 1.11: an empty name throws.
window.ApiClient = {
  serverAddress: function () { return location.origin + BASE; },
  getUrl: function (name) {
    if (!name) throw new Error('Url name cannot be empty');
    return this.serverAddress() + (name.charAt(0) === '/' ? '' : '/') + name;
  },
  accessToken: function () { return window.__token; },
  getCurrentUserId: function () { var u = window.__users[window.__token]; return u ? u.id : null; },
  getCurrentUser: function () { var u = window.__users[window.__token]; return Promise.resolve({ Name: u ? u.name : '', Policy: { IsAdministrator: !!(u && u.admin) } }); },
  logout: function () { window.__logout++; window.__token = null; return Promise.resolve(); },
  deviceId: function () { return 'dev-1'; }
};
// Stand-in for jellyfin-web's video player: a real <video> whose playback state is scripted so tests can prove we never touch it.
// currentTime behaves like the real setter: it clamps to the duration and throws on non-finite values.
window.__player = {
  t: 0, duration: 1400, paused: false, writes: [], nextClicks: 0, throwOnRead: false, hasNext: true,
  src: location.origin + BASE + '/Videos/${G('s1')}/stream.mp4?static=true',
  tick: function (t) { if (t != null) window.__player.t = t; var v = document.querySelector('video'); if (v) v.dispatchEvent(new Event('timeupdate')); },
  end: function () { var v = document.querySelector('video'); if (v) v.dispatchEvent(new Event('ended')); },
  nativeSkip: function (visible) {
    var c = document.querySelector('.skip-button-container');
    if (!c) { c = document.createElement('div'); c.className = 'skip-button-container'; var b = document.createElement('button'); b.className = 'skip-button'; b.textContent = 'Skip'; c.appendChild(b); document.body.appendChild(c); }
    var btn = c.firstChild; btn.className = visible ? 'skip-button' : 'skip-button hide skip-button-hidden';
  }
};
function setupVideo() {
  var host = document.getElementById('nativeVideo');
  var old = host.querySelector('video'); if (old) old.remove();
  if (/novideo/.test(location.hash)) return;
  var P = window.__player;
  var v = document.createElement('video'); v.className = 'htmlvideoplayer';
  Object.defineProperty(v, 'currentTime', {
    get: function () { if (P.throwOnRead) throw new Error('native getter exploded'); return P.t; },
    set: function (x) { if (!isFinite(x)) throw new TypeError('The provided double value is non-finite.'); P.writes.push(x); P.t = Math.max(0, Math.min(P.duration, Number(x))); }
  });
  Object.defineProperty(v, 'duration', { get: function () { return P.duration; } });
  Object.defineProperty(v, 'paused', { get: function () { return P.paused; } });
  Object.defineProperty(v, 'currentSrc', { get: function () { return P.src; } });
  host.appendChild(v);
  var next = document.getElementById('nativeNext');
  next.className = P.hasNext ? 'btnNextTrack' : 'btnNextTrack hide';
}
document.getElementById('nativeNext').addEventListener('click', function () { window.__player.nextClicks++; });
// Dashboard.logout() is what jellyfin-web uses: clears the session and navigates to the login page.
window.Dashboard = { logout: function () { window.__logout++; window.__token = null; location.hash = '#/login'; return Promise.resolve(); } };
function route(noViewshow) {
  var h = location.hash;
  document.getElementById('nativeHome').hidden = !/^#\\/(home|$)/.test(h) && h !== '';
  document.getElementById('nativeDetails').hidden = h.indexOf('#/details') !== 0;
  document.getElementById('nativeDash').hidden = h.indexOf('#/dashboard') !== 0;
  document.getElementById('nativeLogin').hidden = h.indexOf('#/login') !== 0;
  var wasVideo = !document.getElementById('nativeVideo').hidden;
  document.getElementById('nativeVideo').hidden = h.indexOf('#/video') !== 0;
  if (h.indexOf('#/video') === 0 && !wasVideo) setupVideo();
  if (h.indexOf('#/video') !== 0) { var ov = document.querySelector('#nativeVideo video'); if (ov) ov.remove(); }
  if (!noViewshow) document.dispatchEvent(new CustomEvent('viewshow', { bubbles: true }));
}
window.addEventListener('hashchange', function () { route(); });
// jellyfin-web's own event bus (window.Events): ApiClient websocket messages are relayed as Events.trigger(ApiClient, 'message', [msg]).
window.Events = {
  on: function (o, n, f) { o.__cb = o.__cb || {}; (o.__cb[n] = o.__cb[n] || []).push(f); },
  off: function (o, n, f) { if (o.__cb && o.__cb[n]) o.__cb[n] = o.__cb[n].filter(function (x) { return x !== f; }); },
  trigger: function (o, n, args) { ((o.__cb || {})[n] || []).slice().forEach(function (f) { f.apply(null, [{ type: n }].concat(args || [])); }); }
};
// What a SyncPlay follower really sees in jellyfin-web 10.11: the video plugin inserts a body-first
// .videoPlayerContainer (z-index 1000), then react-router does history.push('/video') = pushState, which fires NO hashchange.
// With autoplay blocked the 'playing' event never comes, so the route never changes at all.
window.__syncPlay = {
  start: function (o) {
    o = o || {};
    window.Events.trigger(window.ApiClient, 'message', [{ MessageType: 'SyncPlayGroupUpdate', Data: { Type: 'PlayQueue' } }]);
    var c = document.createElement('div');
    c.className = 'videoPlayerContainer videoPlayerContainer-onTop';
    c.style.cssText = 'position:fixed;top:0;left:0;right:0;bottom:0;z-index:1000;background:#000';
    var v = document.createElement('video'); v.className = 'htmlvideoplayer'; v.preload = 'none';
    v.setAttribute('src', location.origin + BASE + '/Videos/${G('m1')}/stream.mp4?static=true');
    c.appendChild(v);
    document.body.insertBefore(c, document.body.firstChild);
    if (o.navigate === false) return;
    setTimeout(function () {
      history.pushState(null, '', '#/video');
      c.classList.remove('videoPlayerContainer-onTop');
      route(o.viewshow === false);
    }, o.delay || 50);
  },
  stop: function (o) {
    o = o || {};
    var c = document.querySelector('.videoPlayerContainer'); if (c) c.remove();
    history.pushState(null, '', '#/home');
    route(o.viewshow === false);
  }
};
// jellyfin-web 10.11 groupSelectionMenu.show(button): after the group list arrives, an action sheet in a body-level
// .dialogContainer (z-index 999999 !important in dialoghelper.scss), positioned from the button's bounding box exactly like
// actionSheet.ts getPosition() (a zero box ends up at 10,10), with a same-URL history entry carrying { dialogs: [hash] }.
window.__syncMenu = { opened: 0, action: null, pos: null };
(function () {
  var btn = document.querySelector('.headerSyncButton');
  if (!btn) return;
  btn.addEventListener('click', function () {
    setTimeout(function () {
      var box = btn.getBoundingClientRect();
      var c = document.createElement('div'); c.className = 'dialogContainer';
      c.style.cssText = 'position:fixed;top:0;left:0;right:0;bottom:0;z-index:999999';
      var dlg = document.createElement('div'); dlg.className = 'actionSheet dialog opened';
      dlg.style.cssText = 'background:#222;color:#fff;width:160px;padding:8px';
      ['New group', 'Join Movie night'].forEach(function (label) {
        var b = document.createElement('button'); b.className = 'actionSheetMenuItem'; b.textContent = label;
        b.style.cssText = 'display:block;width:100%';
        b.addEventListener('click', function () { window.__syncMenu.action = label; close(); });
        dlg.appendChild(b);
      });
      c.appendChild(dlg); document.body.appendChild(c);
      var w = dlg.offsetWidth || 160, hgt = dlg.offsetHeight || 300;
      var top = box.top + box.height / 2 - hgt / 2, left = box.left + box.width / 2 - w / 2;
      if (left + w - innerWidth > 0) left -= left + w - innerWidth + 20;
      if (top + hgt - innerHeight > 0) top -= top + hgt - innerHeight + 20;
      top = Math.max(top, 10); left = Math.max(left, 10);
      dlg.style.position = 'fixed'; dlg.style.margin = '0'; dlg.style.left = left + 'px'; dlg.style.top = top + 'px';
      window.__syncMenu.opened++; window.__syncMenu.pos = { left: left, top: top };
      history.pushState({ dialogs: ['dlg' + Date.now()] }, '', location.href);
      dlg.firstChild.focus();
      function onKey(e) {
        if (e.key === 'Escape') close();
        if (e.key === 'ArrowDown') { (document.activeElement.nextSibling || dlg.firstChild).focus(); e.preventDefault(); }
      }
      document.addEventListener('keydown', onKey);
      function close() { document.removeEventListener('keydown', onKey); c.remove(); history.back(); }
    }, 80);
  });
})();
if (!location.hash) location.hash = ${JSON.stringify(user ? '#/home' : '#/login')};
</script>
<script src="${o.base}/fullui.js"></script>
<script>route();</script>
</body></html>`;
}

/** Stand-in for https://www.youtube.com/iframe_api (the sandbox cannot reach YouTube). */
export const YT_STUB = `
window.__yt = Object.assign({ created: 0, alive: 0, muted: [], failNext: false, frames: [], paused: 0, resumed: 0, seeks: [], players: [] }, window.__yt || {});
window.YT = { Player: function (el, opts) {
  // The plugin creates the <iframe> itself and attaches the API to it (like the real YT.Player).
  if (el.tagName !== 'IFRAME') throw new Error('expected the plugin-created iframe');
  var m = /\\/embed\\/([^?]+)/.exec(el.getAttribute('src') || '');
  window.__yt.frames.push({
    src: el.getAttribute('src'), referrerpolicy: el.getAttribute('referrerpolicy'), allow: el.getAttribute('allow')
  });
  el.classList.add('yt-stub');
  el.setAttribute('data-video', m ? m[1] : '');
  window.__yt.created++; window.__yt.alive++;
  var self = this;
  this.state = -1;
  this.key = m ? m[1] : '';
  this.el = el;
  // the playback clock (getCurrentTime): runs only while the state is 1 (playing)
  this.acc = 0; this.since = 0;
  this.destroy = function () { el.remove(); window.__yt.alive--; self.dead = true; };
  // test hook: simulate YouTube reporting a state (0 ended, 1 playing, 2 paused)
  this.emit = function (s) {
    if (self.state === 1) self.acc += (Date.now() - self.since) / 1000;
    if (s === 1) self.since = Date.now();
    self.state = s; opts.events.onStateChange({ data: s });
  };
  window.__yt.players.push(this);
  setTimeout(function () {
    if (self.dead) return;
    if (window.__yt.failNext) { window.__yt.failNext = false; opts.events.onError({ data: 150 }); return; }
    // Like the real API, control methods only exist once the player is ready: calling them earlier is a TypeError.
    self.mute = function () { window.__yt.muted.push(true); };
    self.unMute = function () { window.__yt.muted.push(false); };
    // Like YouTube, a state event fires only when the state really changes (playing a playing video is silent).
    self.playVideo = function () { window.__yt.resumed++; setTimeout(function () { if (!self.dead && self.state !== 1) self.emit(1); }, 5); };
    self.pauseVideo = function () { window.__yt.paused++; setTimeout(function () { if (!self.dead && self.state !== 2) self.emit(2); }, 5); };
    self.seekTo = function (sec) { window.__yt.seeks.push(sec); self.acc = sec; self.since = Date.now(); };
    self.getCurrentTime = function () { return self.state === 1 ? self.acc + (Date.now() - self.since) / 1000 : self.acc; };
    opts.events.onReady({ target: self });
    self.emit(1);
  }, 30);
} };
setTimeout(function () { window.onYouTubeIframeAPIReady && window.onYouTubeIframeAPIReady(); }, 0);
`;
