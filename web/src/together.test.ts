import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createRow } from './rows';
import { resetStore } from './store';
import { readStopped, storeKey, writeStopped } from './together';
import type { ItemCard } from './types';

const card = (o: Partial<ItemCard> = {}): ItemCard => ({
  id: '00000000000000000000000000000001',
  name: 'Real',
  type: 'Movie',
  genres: [],
  badges: [],
  hasBackdrop: true,
  hasLogo: false,
  myRating: 0,
  inMyList: false,
  placeholder: false,
  ...o,
});
const blank = (id: string, o: Partial<ItemCard> = {}): ItemCard =>
  card({ id, name: '', hasBackdrop: false, placeholder: true, trailerKey: null, ...o });

describe('watch party: follow choice storage', () => {
  beforeEach(() => localStorage.clear());
  afterEach(() => localStorage.clear());

  it('is remembered per user per group', () => {
    expect(readStopped('u1', 'g1')).toBe(false);
    writeStopped('u1', 'g1', true);
    expect(readStopped('u1', 'g1')).toBe(true);
    expect(readStopped('u2', 'g1')).toBe(false);
    expect(readStopped('u1', 'g2')).toBe(false);
    expect(localStorage.getItem(storeKey('u1', 'g1'))).toBe('stopped');
    writeStopped('u1', 'g1', false);
    expect(readStopped('u1', 'g1')).toBe(false);
    expect(localStorage.length).toBe(0);
  });
});

describe('watch party: placeholder cards', () => {
  beforeEach(() => {
    resetStore();
    window.ApiClient = {
      serverAddress: () => 'http://srv',
      getUrl: (p: string) => 'http://srv/' + p,
      accessToken: () => 'tok',
      getCurrentUserId: () => 'u1',
    };
  });

  it('renders a blank, non-interactive slot: no image, no text, not focusable, out of the roving tab order', () => {
    const row = createRow({ id: 'r', title: 'Row', type: 'toppicks', items: [card(), blank('placeholder-0-1'), card({ id: '00000000000000000000000000000002' })] })!;
    const cards = row.querySelectorAll('.fui-card');
    expect(cards.length).toBe(3);
    const ph = cards[1] as HTMLElement;
    expect(ph.classList.contains('fui-placeholder')).toBe(true);
    expect(ph.getAttribute('aria-hidden')).toBe('true');
    expect(ph.dataset.id).toBe('placeholder-0-1');
    expect(ph.querySelector('img, [tabindex], [role], button, a')).toBeNull();
    expect(ph.textContent).toBe('');
    // the focusable artworks are only the real cards (one tab stop for the row)
    const arts = Array.from(row.querySelectorAll('.fui-art[role="button"]'));
    expect(arts.length).toBe(2);
    expect(arts.map((a) => a.getAttribute('tabindex'))).toEqual(['0', '-1']);
  });

  it('a Top 10 placeholder keeps its rank numeral so the row lines up', () => {
    const row = createRow({ id: 't', title: 'Top', type: 'top10', items: [blank('placeholder-2-0', { rank: 1 }), card({ rank: 2 })] })!;
    const ph = row.querySelector('.fui-placeholder')!;
    expect(ph.classList.contains('top10')).toBe(true);
    expect(ph.querySelector('.fui-rank')?.textContent).toBe('1');
  });
});
