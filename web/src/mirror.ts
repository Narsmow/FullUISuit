// Watch party geometry: turns the leader's screen into a window-size-independent UiState, and resolves it back to pixel
// positions on a follower's screen. Scroll positions are anchors (a row id plus a fraction of that row, a card index plus a
// fraction of one card), never pixels, so different window sizes and font sizes still line up.
import { expandedCard } from './card';
import type { UiState } from './types';
import { parseRoute } from './util';

/** Native jellyfin-web pages a follower may be moved to (never the player, settings, dashboard or sign-in). */
export const NATIVE_FOLLOW = /^#!?\/(details|tv|movies|music|livetv|list|search|home)([/?]|$)/i;
const MAX_HASH = 512;
const MAX_ROWS = 60;

const round = (n: number, d = 4) => {
  const f = 10 ** d;
  return Math.round(n * f) / f;
};
const clamp = (n: number, lo: number, hi: number) => Math.max(lo, Math.min(hi, n));

export function followableHash(hash: string): boolean {
  return typeof hash === 'string' && hash.length <= MAX_HASH && NATIVE_FOLLOW.test(hash);
}

/** Rows that can anchor the page scroll, in page order (lazy row shells included: they keep their place). */
export function pageRows(root: HTMLElement): HTMLElement[] {
  return Array.from(root.querySelectorAll<HTMLElement>('.fui-row[data-row-id]'));
}

function rowById(root: HTMLElement, id: string): HTMLElement | null {
  for (const r of pageRows(root)) if (r.dataset.rowId === id) return r;
  return null;
}

/** Top of `el` in the scroll container's content coordinates. */
function topIn(root: HTMLElement, el: HTMLElement): number {
  return el.getBoundingClientRect().top - root.getBoundingClientRect().top + root.scrollTop;
}

function maxScroll(el: HTMLElement, axis: 'x' | 'y'): number {
  return axis === 'y' ? Math.max(0, el.scrollHeight - el.clientHeight) : Math.max(0, el.scrollWidth - el.clientWidth);
}

// ---- page scroll ----------------------------------------------------------------------------------
export function captureScroll(root: HTMLElement): NonNullable<UiState['scroll']> {
  const s = root.scrollTop;
  const max = maxScroll(root, 'y');
  const y = max > 0 ? round(clamp(s / max, 0, 1)) : 0;
  if (s <= 0) return { y: 0 };
  const rows = pageRows(root);
  if (!rows.length) return { y };
  // the last row whose top is at or above the viewport top (or the first row while still in the hero)
  let pick = 0;
  for (let i = 0; i < rows.length; i++) {
    if (topIn(root, rows[i]) <= s + 0.5) pick = i;
    else break;
  }
  const el = rows[pick];
  const hgt = el.offsetHeight || el.getBoundingClientRect().height || 1;
  return { rowId: el.dataset.rowId || '', index: pick, frac: round((s - topIn(root, el)) / hgt), y };
}

/** Pixel scrollTop for an anchor on this screen; null when there is nothing to resolve. */
export function resolveScroll(root: HTMLElement, sc: UiState['scroll'] | undefined): number | null {
  if (!sc || typeof sc !== 'object') return null;
  const max = maxScroll(root, 'y');
  if (typeof sc.rowId === 'string' && sc.rowId && typeof sc.frac === 'number' && isFinite(sc.frac)) {
    const el = rowById(root, sc.rowId);
    if (el) {
      const hgt = el.offsetHeight || el.getBoundingClientRect().height || 1;
      return clamp(topIn(root, el) + sc.frac * hgt, 0, max);
    }
  }
  if (typeof sc.y === 'number' && isFinite(sc.y)) return clamp(sc.y, 0, 1) * max;
  return null;
}

// ---- horizontal scroll of one row -----------------------------------------------------------------
function cardsOf(strip: HTMLElement): HTMLElement[] {
  return Array.from(strip.children).filter((c): c is HTMLElement => c instanceof HTMLElement && c.classList.contains('fui-card'));
}

/**
 * Layout x of each card from the first one, in the strip's scroll coordinates. offsetLeft ignores transforms, so a scaled
 * (expanded) card does not move the anchor.
 */
function cardLefts(strip: HTMLElement, cards: HTMLElement[]): { pad: number; lefts: number[] } {
  let pad = 0;
  try {
    pad = parseFloat(getComputedStyle(strip).paddingLeft) || 0;
  } catch {
    pad = 0;
  }
  const o0 = cards.length ? cards[0].offsetLeft : 0;
  return { pad, lefts: cards.map((c) => c.offsetLeft - o0) };
}

function pitch(lefts: number[], cards: HTMLElement[], i: number): number {
  if (i + 1 < lefts.length && lefts[i + 1] > lefts[i]) return lefts[i + 1] - lefts[i];
  return cards[i].offsetWidth || 1;
}

export function captureStrip(strip: HTMLElement): { index: number; frac: number } | null {
  const x = strip.scrollLeft;
  if (x <= 1) return null;
  const cards = cardsOf(strip);
  if (!cards.length) return null;
  const { pad, lefts } = cardLefts(strip, cards);
  const p = x - pad;
  let i = 0;
  while (i + 1 < lefts.length && lefts[i + 1] <= p + 0.5) i++;
  return { index: i, frac: round((p - lefts[i]) / pitch(lefts, cards, i)) };
}

export function resolveStrip(strip: HTMLElement, a: { index: number; frac: number } | undefined): number {
  const max = maxScroll(strip, 'x');
  if (!a || typeof a.index !== 'number' || typeof a.frac !== 'number' || !isFinite(a.index) || !isFinite(a.frac)) return 0;
  const cards = cardsOf(strip);
  if (!cards.length) return 0;
  const { pad, lefts } = cardLefts(strip, cards);
  const i = clamp(Math.floor(a.index), 0, cards.length - 1);
  return clamp(pad + lefts[i] + a.frac * pitch(lefts, cards, i), 0, max);
}

export function stripOf(row: HTMLElement): HTMLElement | null {
  return row.querySelector<HTMLElement>('.fui-strip');
}

export function captureRows(root: HTMLElement): Record<string, { index: number; frac: number }> {
  const out: Record<string, { index: number; frac: number }> = {};
  let n = 0;
  for (const row of pageRows(root)) {
    const strip = stripOf(row);
    const id = row.dataset.rowId;
    if (!strip || !id) continue;
    const a = captureStrip(strip);
    if (a && n++ < MAX_ROWS) out[id] = a;
  }
  return out;
}

// ---- expanded card and hero -----------------------------------------------------------------------
export function captureExpanded(root: HTMLElement): UiState['expanded'] {
  const el = expandedCard();
  if (!el || !root.contains(el) || !el.dataset.id) return null;
  const row = el.closest<HTMLElement>('.fui-row[data-row-id]');
  return { rowId: (row && row.dataset.rowId) || '', itemId: el.dataset.id };
}

export interface HeroMirror {
  get(): NonNullable<UiState['hero']>;
  /** `t` is where the leader's trailer is now (already corrected for the time since it was reported). */
  apply(s: NonNullable<UiState['hero']>, t: number): void;
}

export function heroOf(root: HTMLElement): (HTMLElement & { _mirror?: HeroMirror }) | null {
  return root.querySelector<HTMLElement & { _mirror?: HeroMirror }>('.fui-hero');
}

/** A card element on this page for an expanded {rowId, itemId}; never a placeholder. */
export function findCard(root: HTMLElement, e: NonNullable<UiState['expanded']>): HTMLElement | null {
  const scope = e.rowId ? rowById(root, e.rowId) : root;
  if (!scope) return null;
  for (const c of Array.from(scope.querySelectorAll<HTMLElement>('.fui-card[data-id]'))) {
    if (c.dataset.id === e.itemId && !c.classList.contains('fui-placeholder')) return c;
  }
  return null;
}

// ---- the whole state ------------------------------------------------------------------------------
/** The leader's screen as a UiState. `owning` = FullUI is drawing the page (else only the native route is shared). */
export function captureState(root: HTMLElement, owning: boolean, hash = location.hash): UiState {
  const r = parseRoute(hash);
  if (!owning || r.kind === 'native') {
    return { route: followableHash(hash) ? { kind: 'native', hash } : { kind: 'native' }, scroll: null, rows: {}, expanded: null, hero: null };
  }
  const hero = heroOf(root);
  let h: UiState['hero'] = null;
  try {
    h = hero && hero._mirror ? hero._mirror.get() : null;
  } catch {
    h = null;
  }
  return {
    route: r.q ? { kind: r.kind, q: r.q.slice(0, 200) } : { kind: r.kind },
    scroll: captureScroll(root),
    rows: captureRows(root),
    expanded: captureExpanded(root),
    hero: h,
  };
}

/** What changed, ignoring the timestamp and the trailer clock (sent separately when it drifts). */
export function stateKey(s: UiState): string {
  const hero = s.hero ? { ...s.hero, t: 0 } : null;
  return JSON.stringify({ ...s, at: 0, hero });
}
