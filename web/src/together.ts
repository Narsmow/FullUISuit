// Watch party: screen mirroring for a Jellyfin SyncPlay group (docs/api-contract.md "Watch party").
//
// Everything here is optional and fails silently: an old server (404 on Together/Me), a network blip or a proxy that buffers
// the event stream must never break normal use. With no party the only traffic is one small GET Together/Me every 5 s while
// signed in and the tab is visible.
import { ApiError, api, authHeaders, client, fullUiUrl, sessionKey } from './api';
import { h, icon, ICONS, MIRROR_EVENT } from './dom';
import { t } from './i18n';
import { captureState, stateKey } from './mirror';
import { nativePlayerPresent } from './nativePlayer';
import { createReplay } from './replay';
import { setPassiveHover } from './card';
import { toast } from './store';
import { nativeDialogOpen, openSyncMenu } from './syncMenu';
import { SseParser } from './sse';
import type { RouteKind, TogetherMe, TogetherState, UiState } from './types';

export const ME_POLL_MS = 5000;
/** The leader sends at most ~10 updates a second (coalesced: the newest state wins). */
export const SEND_MIN_MS = 100;
/** Leader: how often to look for changes that fire no event (pushState navigations, the trailer clock). */
const LEADER_TICK_MS = 500;
/** Leader: resend the trailer clock when it is this far from what followers predict. */
const HERO_DRIFT_S = 1.5;
const SEND_RETRY_MS = 2000;
/** Follower: no byte at all (not even the 15 s keepalive) for this long means the stream is dead or buffered. */
export const STREAM_IDLE_MS = 35000;
/** Follower: the server sends the snapshot at once; without it by then, long-poll alongside the stream. */
const STREAM_FIRST_MS = 3000;
const STREAM_RETRY_MS = 60000;
const STREAM_RETRY_MAX_MS = 10 * 60000;
const POLL_WAIT_S = 25;
const POLL_BACKOFF_MAX_MS = 30000;
/** Follower: how often the hero trailer's clock is compared with the leader's. */
const DRIFT_CHECK_MS = 2000;
const ME_FAIL_MAX_MS = 60000;
const STORE_PREFIX = 'fullui-together:';

export type Role = 'none' | 'leader' | 'follower';

export interface TogetherHost {
  /** FullUI's scroll container (#fullui-root). */
  root: HTMLElement;
  /** FullUI is drawing the page (false on native jellyfin-web pages). */
  owning(): boolean;
  /** Following started or stopped (or the party changed): Home must come from a different source. */
  onFollowChange(): void;
  /** Show a FullUI page the way FullUI's own tabs do (follower replay). */
  follow(kind: RouteKind, q: string): void;
}

export interface Together {
  /** The nav chip ("Watch party · ..."); hidden when not in a party. */
  chip: HTMLElement;
  /** The nav button that opens jellyfin-web's own SyncPlay group menu (always there when signed in). */
  menuButton: HTMLElement;
  /** Call on every route sync: notices sign-in, sign-out and user switches. */
  check(): void;
  role(): Role;
  /** In a party as a follower and not opted out: Home comes from Together/Home. */
  following(): boolean;
  /** Cache key for the mirrored Home ('' when not following). */
  homeKey(): string;
  /** Together/Home failed: fall back to the viewer's own Home and re-check the party. */
  homeFailed(): void;
  leaderName(): string;
  /** The leader's newest screen state (followers), with performance.now() when it arrived. */
  latest(): { state: UiState; seq: number; at: number } | null;
  /** The route or the page changed (main.ts calls this on every sync and after a page is mounted). */
  changed(): void;
  /** A FullUI page was just mounted. */
  mounted(): void;
}

function currentUid(): string {
  try {
    const c = client();
    return (c && c.getCurrentUserId && c.getCurrentUserId()) || '';
  } catch {
    return '';
  }
}

/** "Stop following" is remembered per user per group. */
export function storeKey(uid: string, groupId: string): string {
  return STORE_PREFIX + uid + ':' + groupId;
}
export function readStopped(uid: string, groupId: string): boolean {
  try {
    return localStorage.getItem(storeKey(uid, groupId)) === 'stopped';
  } catch {
    return false;
  }
}
export function writeStopped(uid: string, groupId: string, stopped: boolean): void {
  try {
    if (stopped) localStorage.setItem(storeKey(uid, groupId), 'stopped');
    else localStorage.removeItem(storeKey(uid, groupId));
  } catch {
    /* storage unavailable: the choice lasts for this page view */
  }
}

export function createTogether(host: TogetherHost): Together {
  let me: TogetherMe | null = null;
  let stopped = false;
  /** The server has no Together routes (older FullUI): stay off until the session changes. */
  let off = false;
  let key = '';
  let gen = 0;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let inflight = -1;
  let failDelay = ME_POLL_MS;
  /** Together/Home failed for this group: show the viewer's own rows (mirroring still follows by row id). */
  let homeBroken = '';

  const text = h('span', { class: 'fui-party-text' });
  const btn = h('button', { type: 'button', class: 'fui-party-btn' });
  const chip = h('div', { class: 'fui-party fui-hidden', role: 'status' }, h('span', { class: 'fui-party-dot', 'aria-hidden': 'true' }), text, btn);
  btn.addEventListener('click', (e) => {
    e.stopPropagation();
    if (!me || me.isLeader || !me.groupId) return;
    stopped = !stopped;
    writeStopped(currentUid(), me.groupId, stopped);
    render();
    setReceiving(following(), false);
    updateMirroring();
    host.onFollowChange();
  });

  // jellyfin-web's SyncPlay button lives in the native header FullUI hides: offer our own way to it.
  const menuButton = h(
    'button',
    { type: 'button', class: 'fui-party-open', 'aria-label': t('together.open'), title: t('together.openTitle') },
    icon(ICONS.people),
    h('span', { class: 'fui-party-open-text', text: t('together.open') }),
  );
  menuButton.addEventListener('click', (e) => {
    e.stopPropagation();
    const r = openSyncMenu();
    if (r === 'missing') toast(t('together.menuMissing'));
    else if (r === 'off') toast(t('together.menuOff'));
  });

  const role = (): Role => (!me ? 'none' : me.isLeader ? 'leader' : 'follower');
  const following = () => role() === 'follower' && !stopped;
  const leaderName = () => (me && me.leaderName) || t('together.host');

  function render(): void {
    renderBanner();
    const r = role();
    chip.classList.toggle('fui-hidden', r === 'none');
    chip.classList.toggle('leading', r === 'leader');
    if (r === 'none') return;
    if (r === 'leader') {
      text.textContent = t('together.leading');
      btn.classList.add('fui-hidden');
      return;
    }
    text.textContent = stopped ? t('together.notFollowing', { name: leaderName() }) : t('together.following', { name: leaderName() });
    btn.textContent = stopped ? t('together.follow') : t('together.stop');
    btn.classList.remove('fui-hidden');
  }

  function setMe(next: TogetherMe | null): void {
    const was = following() ? 'f:' + (me && me.groupId) : role();
    const wasGroup = me && me.groupId;
    me = next;
    stopped = !!(me && !me.isLeader && me.groupId && readStopped(currentUid(), me.groupId));
    render();
    const now = following() ? 'f:' + (me && me.groupId) : role();
    const newGroup = wasGroup !== (me && me.groupId);
    setLeading(role() === 'leader', newGroup);
    setReceiving(following(), newGroup);
    updateMirroring();
    if (was !== now) host.onFollowChange();
  }

  function recheck(): void {
    clearTimeout(timer);
    timer = undefined;
    void poll();
  }

  // ---- follower: receive the leader's screen ------------------------------------------------------
  // Preferred: the event stream, read with fetch() and the normal auth header. Fallback: the long-poll, used while the stream
  // is failing, closed or silent (a proxy that buffers), with the stream retried now and then.
  let receiving = false;
  let recvGen = 0;
  let lastSeq = 0;
  let latest: { state: UiState; seq: number; at: number } | null = null;
  let streamCtl: AbortController | null = null;
  let streamRetryT: ReturnType<typeof setTimeout> | undefined;
  let streamRetryMs = STREAM_RETRY_MS;
  let polling = false;
  let pollCtl: AbortController | null = null;

  function setReceiving(on: boolean, newGroup: boolean): void {
    if (newGroup) {
      lastSeq = 0;
      latest = null;
    }
    if (on === receiving && !newGroup) return;
    receiving = on;
    recvGen++;
    streamCtl?.abort();
    streamCtl = null;
    pollCtl?.abort();
    pollCtl = null;
    polling = false;
    clearTimeout(streamRetryT);
    streamRetryT = undefined;
    streamRetryMs = STREAM_RETRY_MS;
    if (on) void runStream(recvGen);
  }

  function receive(d: TogetherState | undefined, fresh = false): void {
    if (!d || typeof d.seq !== 'number' || !isFinite(d.seq)) return;
    // a fresh stream starting lower than what we have means the server restarted: start over
    if (fresh && d.seq < lastSeq) lastSeq = 0;
    if (d.seq <= lastSeq) return;
    lastSeq = d.seq;
    if (me && typeof d.leaderName === 'string' && d.leaderName && d.leaderName !== me.leaderName) {
      me = { ...me, leaderName: d.leaderName };
      render();
    }
    if (d.state && typeof d.state === 'object') {
      latest = { state: d.state, seq: d.seq, at: performance.now() };
      onLeaderState();
    }
  }

  async function runStream(my: number): Promise<void> {
    const ctl = new AbortController();
    streamCtl = ctl;
    let idleT: ReturnType<typeof setTimeout> | undefined;
    const idle = () => {
      clearTimeout(idleT);
      idleT = setTimeout(() => ctl.abort(), STREAM_IDLE_MS);
    };
    // the snapshot comes first and at once; if it does not, follow through the long-poll meanwhile
    const firstT = setTimeout(() => {
      if (my === recvGen) startPoll(my);
    }, STREAM_FIRST_MS);
    let gotEvent = false;
    idle();
    try {
      const res = await fetch(fullUiUrl('Together/Stream'), {
        headers: { ...authHeaders(), Accept: 'text/event-stream' },
        signal: ctl.signal,
        cache: 'no-store',
      });
      if (my !== recvGen) return;
      if (res.status === 409 || res.status === 401) {
        recheck(); // not in the party (any more)
        return;
      }
      if (!res.ok || !res.body || !(res.headers.get('content-type') || '').includes('text/event-stream')) throw new Error('no stream');
      const reader = res.body.getReader();
      const dec = new TextDecoder();
      const parser = new SseParser();
      for (;;) {
        const { value, done } = await reader.read();
        if (done || my !== recvGen) break;
        idle(); // any byte counts, the keepalive comment included
        for (const ev of parser.push(dec.decode(value, { stream: true }))) {
          if (ev.event !== 'state') continue;
          let d: TogetherState | undefined;
          try {
            d = JSON.parse(ev.data) as TogetherState;
          } catch {
            continue;
          }
          const first = !gotEvent;
          if (first) {
            gotEvent = true;
            stopPoll(); // the stream works: no long-poll needed
            streamRetryMs = STREAM_RETRY_MS;
          }
          receive(d, first);
        }
      }
    } catch {
      /* failed, aborted or cut: fall back below */
    } finally {
      clearTimeout(idleT);
      clearTimeout(firstT);
      if (streamCtl === ctl) streamCtl = null;
      try {
        ctl.abort();
      } catch {
        /* ignore */
      }
    }
    if (my !== recvGen || !receiving) return;
    // the stream ended (the party may have ended: ask) or failed: long-poll now, and try the stream again later
    if (gotEvent) recheck();
    startPoll(my);
    clearTimeout(streamRetryT);
    streamRetryT = setTimeout(() => {
      if (my === recvGen && receiving) void runStream(my);
    }, streamRetryMs);
    if (!gotEvent) streamRetryMs = Math.min(STREAM_RETRY_MAX_MS, streamRetryMs * 2);
  }

  function stopPoll(): void {
    polling = false;
    pollCtl?.abort();
    pollCtl = null;
  }

  function startPoll(my: number): void {
    if (polling || my !== recvGen) return;
    polling = true;
    void pollLoop(my);
  }

  async function pollLoop(my: number): Promise<void> {
    let backoff = 1000;
    while (polling && my === recvGen) {
      const ctl = new AbortController();
      pollCtl = ctl;
      try {
        const d = await api.togetherPoll(lastSeq, POLL_WAIT_S, ctl.signal);
        if (!polling || my !== recvGen) return;
        backoff = 1000;
        receive(d); // undefined = 204: nothing new, ask again
      } catch (e) {
        if (!polling || my !== recvGen) return;
        const status = e instanceof ApiError ? e.status : 0;
        if (status === 409 || status === 401 || status === 404) {
          polling = false;
          recheck();
          return;
        }
        await new Promise((r) => setTimeout(r, backoff));
        backoff = Math.min(POLL_BACKOFF_MAX_MS, backoff * 2);
      }
    }
  }

  // ---- follower: replay ------------------------------------------------------------------------
  const replay = createReplay({ root: host.root, owning: host.owning, follow: host.follow });
  /** The newest state could not be shown yet (in the player, or a page change is under way). */
  let pending = false;
  let driftT: ReturnType<typeof setInterval> | undefined;
  /** The follower took over (scrolled, clicked, typed): mirroring waits until they choose to follow again. */
  let paused = false;
  const mirroring = () => following() && receiving && !paused;

  const bannerText = h('span', { text: t('together.paused') });
  const bannerBtn = h('button', { type: 'button', class: 'fui-banner-btn' });
  const banner = h('div', { class: 'fui-banner fui-party-banner fui-hidden', role: 'status' }, bannerText, bannerBtn);
  bannerBtn.addEventListener('click', () => setPaused(false));
  document.body.appendChild(banner);

  function setPaused(on: boolean): void {
    if (on === paused) return;
    paused = on;
    renderBanner();
    updateMirroring();
    if (!on) replayLatest(); // straight back to the leader's newest screen
  }

  function renderBanner(): void {
    const show = paused && following();
    banner.classList.toggle('fui-hidden', !show);
    if (show) bannerBtn.textContent = t('together.resume', { name: leaderName() });
  }

  // Real input from the follower (never our own scrolls, which fire only `scroll`): they are browsing on their own now.
  // Passive listeners: nothing is ever blocked, the click or key still does what it always does.
  const onInput = (e: Event) => {
    try {
      if (!e.isTrusted || !following() || !receiving || paused) return;
      const target = e.target as Node | null;
      if (target && (chip.contains(target) || banner.contains(target) || menuButton.contains(target))) return;
      // the native player or a native dialog (SyncPlay menu) on screen: that is not browsing away from the leader
      if (nativePlayerPresent() || nativeDialogOpen()) return;
      setPaused(true);
    } catch {
      /* never break the follower's own input */
    }
  };
  for (const ev of ['wheel', 'touchstart', 'pointerdown', 'keydown']) window.addEventListener(ev, onInput, { capture: true, passive: true });

  function updateMirroring(): void {
    if (!following()) paused = false; // leaving the party or Stop following ends the pause too
    renderBanner();
    const on = mirroring();
    setPassiveHover(on);
    if (on && driftT === undefined) driftT = setInterval(driftCheck, DRIFT_CHECK_MS);
    if (!on) {
      if (driftT !== undefined) clearInterval(driftT);
      driftT = undefined;
      replay.cancel();
      pending = false;
    }
  }

  function driftCheck(): void {
    try {
      if (!mirroring() || !latest || !host.owning() || nativePlayerPresent()) return;
      if (latest.state.hero && latest.state.hero.state === 'playing') replay.applyHero(latest.state, latest.at);
    } catch {
      /* never throw from a timer */
    }
  }

  function replayLatest(): void {
    if (!mirroring() || !latest) return;
    try {
      pending = !replay.apply(latest);
    } catch {
      pending = false; // a replay problem must never break the follower's own use
    }
  }

  /** A newer leader state arrived. */
  function onLeaderState(): void {
    replayLatest();
  }

  // ---- leader: share the screen ----------------------------------------------------------------
  let leading = false;
  let dirty = false;
  let sending = false;
  let flushT: ReturnType<typeof setTimeout> | undefined;
  let lastKey = '';
  let lastSentAt = 0;
  let lastHash = '';
  /** The trailer clock as last sent, to predict what followers think it is. */
  let heroSent: { t: number; at: number; playing: boolean } | null = null;
  let tickT: ReturnType<typeof setInterval> | undefined;
  let scrollRaf = 0;
  let tickT0 = -1;

  function setLeading(on: boolean, newGroup: boolean): void {
    if (on === leading && !newGroup) return;
    leading = on;
    clearTimeout(flushT);
    flushT = undefined;
    lastKey = '';
    heroSent = null;
    if (tickT !== undefined) clearInterval(tickT);
    tickT = undefined;
    if (!on) return;
    // one full snapshot as soon as we lead, then only changes
    tickT = setInterval(leaderTick, LEADER_TICK_MS);
    markDirty();
  }

  function leaderTick(): void {
    try {
      if (!leading) return;
      if (location.hash !== lastHash) return markDirty();
      if (heroSent && heroSent.playing) {
        const s = capture();
        const predicted = heroSent.t + (Date.now() - heroSent.at) / 1000;
        // only while the clock really runs (an off-screen hero pauses itself; so does the follower's, scrolled the same)
        const moving = !!s.hero && s.hero.t !== tickT0;
        tickT0 = s.hero ? s.hero.t : -1;
        if (moving && s.hero && s.hero.state === 'playing' && Math.abs(s.hero.t - predicted) > HERO_DRIFT_S) {
          heroSent = null; // force a resend with the real clock
          markDirty();
        }
      }
    } catch {
      /* never throw from a timer */
    }
  }

  function capture(): UiState {
    // While the leader is in the native player nothing about the page is shared (followers are in SyncPlay playback).
    return captureState(host.root, host.owning() && !nativePlayerPresent());
  }

  function markDirty(): void {
    if (!leading) return;
    dirty = true;
    if (flushT !== undefined || sending) return;
    flushT = setTimeout(() => void flush(), Math.max(0, lastSentAt + SEND_MIN_MS - Date.now()));
  }

  async function flush(): Promise<void> {
    flushT = undefined;
    if (!leading || !dirty) return;
    dirty = false;
    let state: UiState;
    try {
      state = capture();
    } catch {
      return;
    }
    lastHash = location.hash;
    const k = stateKey(state);
    if (k === lastKey && heroSent) return; // nothing changed (the trailer clock is checked by leaderTick)
    const my = gen;
    sending = true;
    try {
      await api.togetherPost({ ...state, at: Date.now() });
      if (my !== gen) return;
      lastKey = k;
      heroSent = { t: state.hero ? state.hero.t : 0, at: Date.now(), playing: !!state.hero && state.hero.state === 'playing' };
    } catch (e) {
      if (my !== gen) return;
      const status = e instanceof ApiError ? e.status : 0;
      if (status === 403 || status === 409 || status === 401) {
        // not the leader (any more) or not in the party: stop sending and ask the server what we are now
        setLeading(false, false);
        clearTimeout(timer);
        timer = undefined;
        void poll();
        return;
      }
      if (status === 400) return; // a state the server refuses would be refused again: wait for the next change
      dirty = true; // a blip: try again a little later with whatever is newest then
      lastSentAt = Date.now() + SEND_RETRY_MS;
    } finally {
      sending = false;
      lastSentAt = Math.max(lastSentAt, Date.now());
      if (dirty && leading) markDirty();
    }
  }

  // passive, rAF-throttled: the page and every row strip (scroll does not bubble, so listen in the capture phase)
  host.root.addEventListener(
    'scroll',
    () => {
      if (!leading || scrollRaf) return;
      scrollRaf = requestAnimationFrame(() => {
        scrollRaf = 0;
        markDirty();
      });
    },
    { capture: true, passive: true },
  );
  document.addEventListener(MIRROR_EVENT, () => markDirty());

  function schedule(ms: number): void {
    clearTimeout(timer);
    timer = setTimeout(() => void poll(), ms);
  }

  async function poll(): Promise<void> {
    timer = undefined;
    const k = sessionKey();
    if (!k || off || document.hidden || inflight === gen) return;
    const my = gen;
    inflight = my;
    try {
      const r = await api.togetherMe();
      if (my !== gen || k !== sessionKey()) return;
      failDelay = ME_POLL_MS;
      setMe(r && r.inParty && typeof r.groupId === 'string' && r.groupId ? r : null);
      schedule(ME_POLL_MS);
    } catch (e) {
      if (my !== gen) return;
      const status = e instanceof ApiError ? e.status : 0;
      if (status === 404) {
        off = true; // an older server: the feature is simply not there
        setMe(null);
        return;
      }
      if (status === 401) return setMe(null); // signed out; check() restarts on the next session
      // a blip: keep the current party (do not flap the screen), retry with backoff
      failDelay = Math.min(ME_FAIL_MAX_MS, failDelay * 2);
      schedule(failDelay);
    } finally {
      if (inflight === my) inflight = -1;
    }
  }

  function check(): void {
    const k = sessionKey();
    if (k !== key) {
      key = k;
      gen++;
      off = false;
      failDelay = ME_POLL_MS;
      clearTimeout(timer);
      timer = undefined;
      setMe(null);
      if (k) void poll();
      return;
    }
    if (k && !off && timer === undefined && inflight !== gen && !document.hidden) void poll();
  }

  document.addEventListener('visibilitychange', () => {
    if (!document.hidden) check();
  });

  return {
    chip,
    menuButton,
    check,
    role,
    following,
    homeKey: () => (following() && me && me.groupId !== homeBroken ? 'party:' + me.groupId : ''),
    homeFailed: () => {
      if (me && me.groupId) homeBroken = me.groupId;
    },
    leaderName,
    latest: () => latest,
    changed: () => {
      markDirty();
      // the follower left the player (or a page change finished): show the newest state now
      if (pending && !nativePlayerPresent()) replayLatest();
    },
    mounted: () => {
      markDirty();
      if (mirroring() && latest) requestAnimationFrame(() => replayLatest());
    },
  };
}
