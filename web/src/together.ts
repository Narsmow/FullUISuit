// Watch party: screen mirroring for a Jellyfin SyncPlay group (docs/api-contract.md "Watch party").
//
// Everything here is optional and fails silently: an old server (404 on Together/Me), a network blip or a proxy that buffers
// the event stream must never break normal use. With no party the only traffic is one small GET Together/Me every 5 s while
// signed in and the tab is visible.
import { ApiError, api, client, sessionKey } from './api';
import { h, icon, ICONS, MIRROR_EVENT } from './dom';
import { t } from './i18n';
import { captureState, stateKey } from './mirror';
import { nativePlayerPresent } from './nativePlayer';
import { toast } from './store';
import { openSyncMenu } from './syncMenu';
import type { TogetherMe, UiState } from './types';

export const ME_POLL_MS = 5000;
/** The leader sends at most ~10 updates a second (coalesced: the newest state wins). */
export const SEND_MIN_MS = 100;
/** Leader: how often to look for changes that fire no event (pushState navigations, the trailer clock). */
const LEADER_TICK_MS = 500;
/** Leader: resend the trailer clock when it is this far from what followers predict. */
const HERO_DRIFT_S = 1.5;
const SEND_RETRY_MS = 2000;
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
  /** The route or the page changed (main.ts calls this on every sync and after a page is mounted). */
  changed(): void;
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
    setLeading(role() === 'leader', wasGroup !== (me && me.groupId));
    if (was !== now) host.onFollowChange();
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
    changed: () => markDirty(),
  };
}
