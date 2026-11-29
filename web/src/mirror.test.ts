import { describe, expect, it } from 'vitest';
import { captureScroll, captureStrip, followableHash, resolveScroll, resolveStrip, stateKey } from './mirror';

// jsdom has no layout: give elements the geometry a browser would.
function def(el: HTMLElement, props: Record<string, number>): void {
  for (const [k, v] of Object.entries(props)) Object.defineProperty(el, k, { configurable: true, get: () => v });
}

/** A strip of `n` cards `w` px wide with `gap`, left padding `pad`, viewport `view`, scrolled to `x`. */
function strip(n: number, w: number, gap: number, pad: number, view: number, x: number): HTMLElement {
  const s = document.createElement('div');
  s.className = 'fui-strip';
  s.style.paddingLeft = pad + 'px';
  for (let i = 0; i < n; i++) {
    const c = document.createElement('div');
    c.className = 'fui-card';
    def(c, { offsetLeft: 37 + pad + i * (w + gap), offsetWidth: w }); // offsetParent origin is arbitrary: only differences count
    s.appendChild(c);
  }
  def(s, { scrollWidth: pad * 2 + n * (w + gap) - gap, clientWidth: view });
  s.scrollLeft = x;
  Object.defineProperty(s, 'scrollLeft', { configurable: true, writable: true, value: x });
  return s;
}

/** A page with rows of the given heights below a hero of `hero` px, viewport `view`, scrolled to `y`. */
function page(hero: number, heights: number[], view: number, y: number): HTMLElement {
  const root = document.createElement('div');
  let top = hero;
  const rows: Array<[HTMLElement, number]> = [];
  heights.forEach((hgt, i) => {
    const r = document.createElement('section');
    r.className = 'fui-row';
    r.dataset.rowId = 'r' + i;
    def(r, { offsetHeight: hgt });
    rows.push([r, top]);
    top += hgt;
    root.appendChild(r);
  });
  def(root, { scrollHeight: top, clientHeight: view });
  Object.defineProperty(root, 'scrollTop', { configurable: true, writable: true, value: y });
  root.getBoundingClientRect = () => ({ top: 0, left: 0, right: 0, bottom: view, width: 0, height: view, x: 0, y: 0, toJSON: () => ({}) });
  for (const [r, t] of rows) {
    r.getBoundingClientRect = () => {
      const tt = t - root.scrollTop;
      return { top: tt, left: 0, right: 0, bottom: tt + r.offsetHeight, width: 0, height: r.offsetHeight, x: 0, y: tt, toJSON: () => ({}) };
    };
  }
  return root;
}

describe('watch party geometry', () => {
  it('row scroll: first visible card + fraction, resolved on a screen with different card sizes', () => {
    const leader = strip(10, 200, 8, 50, 900, 50 + 2 * 208 + 52);
    const a = captureStrip(leader)!;
    expect(a).toEqual({ index: 2, frac: 0.25 });
    expect(resolveStrip(leader, a)).toBeCloseTo(50 + 2 * 208 + 52, 5);
    // a follower with bigger cards and a narrower window lands on the same card, same fraction
    const follower = strip(10, 300, 12, 20, 700, 0);
    expect(resolveStrip(follower, a)).toBeCloseTo(20 + 2 * 312 + 0.25 * 312, 5);
    // at the start: not listed; an unknown anchor resolves to the start
    expect(captureStrip(strip(10, 200, 8, 50, 900, 0))).toBe(null);
    expect(resolveStrip(follower, undefined)).toBe(0);
    // never past the end
    expect(resolveStrip(follower, { index: 99, frac: 5 })).toBe(follower.scrollWidth - follower.clientWidth);
  });

  it('page scroll: the row at the top + a fraction of it, and y as a fraction of the range', () => {
    const leader = page(600, [300, 300, 300, 300, 300], 800, 600 + 300 + 75);
    const sc = captureScroll(leader);
    expect(sc.rowId).toBe('r1');
    expect(sc.index).toBe(1);
    expect(sc.frac).toBe(0.25);
    expect(sc.y).toBeCloseTo(975 / (2100 - 800), 3);
    // the follower's hero and rows are taller: the same row, the same fraction
    const follower = page(700, [400, 400, 400, 400, 400], 600, 0);
    expect(resolveScroll(follower, sc)).toBe(700 + 400 + 100);
    // top of the page
    expect(captureScroll(page(600, [300], 800, 0))).toEqual({ y: 0 });
    expect(resolveScroll(follower, { y: 0 })).toBe(0);
    // an unknown row falls back to y
    expect(resolveScroll(follower, { rowId: 'nope', frac: 0.5, y: 0.5 })).toBe(0.5 * (2700 - 600));
    expect(resolveScroll(follower, null)).toBe(null);
  });

  it('only safe native pages are followed (never the player, settings or sign-in)', () => {
    expect(followableHash('#/details?id=0000')).toBe(true);
    expect(followableHash('#/tv?topParentId=1')).toBe(true);
    expect(followableHash('#/home?tab=1')).toBe(true);
    for (const h of ['#/video', '#/login', '#/dashboard', '#/mypreferencesmenu', '#/details' + 'x'.repeat(600), 'javascript:alert(1)']) {
      expect(followableHash(h), h).toBe(false);
    }
  });

  it('a change key ignores the timestamp and the trailer clock', () => {
    const a = { at: 1, route: { kind: 'home' as const }, hero: { state: 'playing' as const, muted: true, t: 3 } };
    const b = { at: 2, route: { kind: 'home' as const }, hero: { state: 'playing' as const, muted: true, t: 9 } };
    expect(stateKey(a)).toBe(stateKey(b));
    expect(stateKey(a)).not.toBe(stateKey({ ...b, hero: { ...b.hero, muted: false } }));
  });
});
