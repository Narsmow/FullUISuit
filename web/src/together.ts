// Watch party: screen mirroring for a Jellyfin SyncPlay group (docs/api-contract.md "Watch party").
//
// Everything here is optional and fails silently: an old server (404 on Together/Me), a network blip or a proxy that buffers
// the event stream must never break normal use. With no party the only traffic is one small GET Together/Me every 5 s while
// signed in and the tab is visible.
import { ApiError, api, client, sessionKey } from './api';
import { h, setChildren } from './dom';
import { t } from './i18n';
import type { TogetherMe } from './types';

export const ME_POLL_MS = 5000;
const ME_FAIL_MAX_MS = 60000;
const STORE_PREFIX = 'fullui-together:';

export type Role = 'none' | 'leader' | 'follower';

export interface TogetherHost {
  /** Following started or stopped (or the party changed): Home must come from a different source. */
  onFollowChange(): void;
}

export interface Together {
  /** The nav chip ("Watch party · ..."); hidden when not in a party. */
  chip: HTMLElement;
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
    me = next;
    stopped = !!(me && !me.isLeader && me.groupId && readStopped(currentUid(), me.groupId));
    render();
    const now = following() ? 'f:' + (me && me.groupId) : role();
    if (was !== now) host.onFollowChange();
  }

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
    check,
    role,
    following,
    homeKey: () => (following() && me && me.groupId !== homeBroken ? 'party:' + me.groupId : ''),
    homeFailed: () => {
      if (me && me.groupId) homeBroken = me.groupId;
    },
    leaderName,
  };
}
