// Watch party replay: puts the leader's screen on a follower's screen with the follower's own page, CSS animations and
// trailer player. Navigation goes through FullUI's own router (main.ts), scrolls glide with requestAnimationFrame easing,
// expansions use the card's own expand code, and the hero trailer follows the leader's play/pause/mute/end and clock.
// None of this produces wheel/touch/pointer/key events, so it is never mistaken for the follower's own input.
import { collapseExpanded, expandCardEl, expandedCard } from './card';
import { findCard, followableHash, heroOf, pageRows, resolveScroll, resolveStrip, stripOf } from './mirror';
import { nativePlayerPresent } from './nativePlayer';
import { reducedMotion } from './trailer';
import type { RouteKind, UiState } from './types';
import { parseRoute } from './util';

export const GLIDE_MS = 250;
const SETTLE_MS = 150;
const FOLLOW_KINDS: RouteKind[] = ['home', 'shows', 'movies', 'myserver', 'search', 'row'];

export interface ReplayHost {
  root: HTMLElement;
  owning(): boolean;
  /** Show this FullUI page the way FullUI's own tabs do. */
  follow(kind: RouteKind, q: string): void;
}

export interface Latest {
  state: UiState;
  at: number;
}

const easeInOut = (x: number) => (x < 0.5 ? 4 * x * x * x : 1 - Math.pow(-2 * x + 2, 3) / 2);

export function createReplay(host: ReplayHost) {
  const anims = new Map<HTMLElement, { prop: 'scrollTop' | 'scrollLeft'; raf: number }[]>();
  let settleT: ReturnType<typeof setTimeout> | undefined;
  let gen = 0;

  function cancelAll(): void {
    anims.forEach((list) => list.forEach((a) => cancelAnimationFrame(a.raf)));
    anims.clear();
    clearTimeout(settleT);
    gen++;
  }

  /** Glide `el[prop]` to `target`; calls `done` when there (at once when already there or with reduced motion). */
  function glide(el: HTMLElement, prop: 'scrollTop' | 'scrollLeft', target: number, done?: () => void): void {
    const list = anims.get(el) || [];
    const prev = list.find((a) => a.prop === prop);
    if (prev) {
      cancelAnimationFrame(prev.raf);
      list.splice(list.indexOf(prev), 1);
    }
    const from = el[prop];
    if (Math.abs(from - target) < 2 || reducedMotion()) {
      if (Math.abs(from - target) >= 1) el[prop] = target;
      done?.();
      return;
    }
    const entry = { prop, raf: 0 };
    list.push(entry);
    anims.set(el, list);
    const t0 = performance.now();
    const step = (now: number) => {
      const k = Math.min(1, (now - t0) / GLIDE_MS);
      el[prop] = from + (target - from) * easeInOut(k);
      if (k < 1) entry.raf = requestAnimationFrame(step);
      else {
        const l = anims.get(el);
        if (l) l.splice(l.indexOf(entry), 1);
        done?.();
      }
    };
    entry.raf = requestAnimationFrame(step);
  }

  function applyRows(s: UiState): void {
    for (const row of pageRows(host.root)) {
      const strip = stripOf(row);
      const id = row.dataset.rowId;
      if (!strip || !id) continue;
      glide(strip, 'scrollLeft', resolveStrip(strip, s.rows && s.rows[id]));
    }
  }

  function applyExpanded(s: UiState): void {
    const want = s.expanded && typeof s.expanded.itemId === 'string' ? findCard(host.root, s.expanded) : null;
    const now = expandedCard();
    if (want && want !== now) expandCardEl(want);
    else if (!want && now) collapseExpanded();
  }

  function applyHero(s: UiState, at: number): void {
    const hero = heroOf(host.root);
    const hs = s.hero;
    if (!hero || !hero._mirror || !hs || typeof hs.state !== 'string') return;
    if (hs.id && hero.dataset.id !== hs.id) return; // a different hero here: do not drive it
    const t = (Number(hs.t) || 0) + (hs.state === 'playing' ? Math.max(0, performance.now() - at) / 1000 : 0);
    try {
      hero._mirror.apply(hs, t);
    } catch {
      /* the hero must never break */
    }
  }

  /** Scroll, row scrolls, expansion and hero on the page that is on screen now. */
  function applyView(l: Latest): void {
    if (!host.root.querySelector('.fui-page')) return; // still loading: replayed again once mounted
    const my = ++gen;
    const s = l.state;
    const after = () => {
      if (my !== gen) return;
      applyExpanded(s);
      // rows further down are built lazily when they come near the viewport: line them up once they exist
      clearTimeout(settleT);
      settleT = setTimeout(() => {
        if (my !== gen) return;
        applyRows(s);
        applyExpanded(s);
      }, SETTLE_MS);
    };
    applyRows(s);
    applyHero(s, l.at);
    const y = resolveScroll(host.root, s.scroll);
    if (y === null) after();
    else glide(host.root, 'scrollTop', y, after);
  }

  /**
   * Replays `l`. Returns false when it must wait: the follower is in the native player (never interrupted) or the page is
   * being changed (the caller replays again when the new page is mounted).
   */
  function apply(l: Latest): boolean {
    if (nativePlayerPresent()) return false;
    const r = l.state.route || { kind: 'home' as RouteKind };
    if (r.kind === 'native') {
      // best effort: only safe native pages, only the route
      if (r.hash && followableHash(r.hash) && location.hash !== r.hash) {
        cancelAll();
        location.hash = r.hash;
      }
      return true;
    }
    if (!FOLLOW_KINDS.includes(r.kind)) return true;
    const q = typeof r.q === 'string' ? r.q : '';
    const cur = parseRoute(location.hash);
    if (!host.owning() || cur.kind !== r.kind || (cur.q || '') !== q) {
      cancelAll();
      host.follow(r.kind, q);
      return false;
    }
    applyView(l);
    return true;
  }

  return { apply, applyView, applyHero, cancel: cancelAll };
}
