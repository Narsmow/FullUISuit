import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { chromium, type Browser, type BrowserContext, type Page } from 'playwright-core';
import { existsSync, mkdirSync, readdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { G, Mock, YT_STUB, type PartyOpts } from './mock-server';
import type { UiState } from '../src/types';

const here = dirname(fileURLToPath(import.meta.url));
const shots = join(here, '..', 'e2e-artifacts');

function findChromium(): string {
  const root = process.env.PLAYWRIGHT_BROWSERS_PATH || '/opt/pw-browsers';
  const direct = join(root, 'chromium');
  if (existsSync(direct)) return direct;
  const dir = readdirSync(root).find((d) => d.startsWith('chromium-'));
  if (!dir) throw new Error('no chromium under ' + root);
  return join(root, dir, 'chrome-linux', 'chrome');
}

const mock = new Mock();
let browser: Browser;
let ctx: BrowserContext | null = null;
let errors: string[] = [];

beforeAll(async () => {
  mkdirSync(shots, { recursive: true });
  await mock.start();
  browser = await chromium.launch({ executablePath: findChromium(), args: ['--no-sandbox'] });
});
afterAll(async () => {
  await browser?.close();
  await mock.stop();
});
/** Extra browser contexts (other users in a watch party), closed after each test. */
const extraCtx: BrowserContext[] = [];
afterEach(async () => {
  await ctx?.close();
  ctx = null;
  await Promise.all(extraCtx.splice(0).map((c) => c.close()));
});

interface Opts {
  mobile?: boolean;
  width?: number;
  height?: number;
  hash?: string;
  allowErrors?: RegExp;
  reducedMotion?: boolean;
  /** Serve the whole site under this path prefix, e.g. '/jellyfin'. */
  base?: string;
  /** Experimental layout (MUI app bar / drawer) in the page chrome. */
  experimental?: boolean;
  /** Start signed out (login page). */
  signedOut?: boolean;
  /** devicePixelRatio of the browser context. */
  dpr?: number;
  /** `<html lang>` the served page declares (jellyfin-web sets it from the user's language). */
  lang?: string;
  /** Mock settings applied before the page loads. */
  setup?: (m: Mock) => void;
}

async function open(o: Opts = {}): Promise<Page> {
  // a test that opens twice must not leave the first browser polling the mock in the background
  await ctx?.close();
  ctx = null;
  mock.reset();
  mock.base = o.base ?? '';
  mock.experimental = !!o.experimental;
  mock.token = o.signedOut ? null : 'tok';
  mock.lang = o.lang ?? 'en';
  o.setup?.(mock);
  errors = [];
  const made = await newPage(o);
  ctx = made.context;
  return made.page;
}

/** Another signed-in browser (a second person) on the same mock server; does not reset the mock. */
async function openAs(token: string, o: Opts = {}): Promise<Page> {
  mock.token = token;
  const made = await newPage(o);
  extraCtx.push(made.context);
  return made.page;
}

async function newPage(o: Opts): Promise<{ context: BrowserContext; page: Page }> {
  const ctx = await browser.newContext({
    viewport: { width: o.width ?? (o.mobile ? 390 : 1280), height: o.height ?? (o.mobile ? 844 : 800) },
    hasTouch: !!o.mobile,
    isMobile: !!o.mobile,
    reducedMotion: o.reducedMotion ? 'reduce' : 'no-preference',
    deviceScaleFactor: o.dpr ?? 1,
  });
  await ctx.route('https://www.youtube.com/iframe_api', (r) => r.fulfill({ contentType: 'text/javascript', body: YT_STUB }));
  await ctx.route('https://image.tmdb.org/**', (r) =>
    r.fulfill({ contentType: 'image/svg+xml', body: '<svg xmlns="http://www.w3.org/2000/svg" width="342" height="513"><rect width="342" height="513" fill="#335"/></svg>' }),
  );
  const page = await ctx.newPage();
  page.on('console', (m) => {
    if (m.type() === 'error') errors.push(m.text());
  });
  page.on('pageerror', (e) => errors.push('pageerror: ' + e.message));
  await page.goto(mock.origin + mock.base + '/' + (o.hash ? '#' + o.hash.replace(/^#/, '') : ''));
  return { context: ctx, page };
}

function noConsoleErrors(allow?: RegExp): void {
  const bad = errors.filter((e) => !(allow && allow.test(e)));
  expect(bad).toEqual([]);
}

const root = '#fullui-root';
const card = (page: Page, id: string, row = 'toppicks') => page.locator(`[data-row-id="${row}"] .fui-card[data-id="${id}"]`);

async function homeReady(page: Page): Promise<void> {
  await page.waitForSelector(`${root} .fui-hero`);
  await page.waitForSelector(`${root} .fui-row`);
  // rows below the first few are built lazily when they get near the viewport
  await page.waitForFunction(() => Array.from(document.querySelectorAll('.fui-row-sk')).every((e) => e.getBoundingClientRect().top > innerHeight * 2.5));
}

describe('shell + nav', () => {
  it('renders the top nav, hides native chrome only while owning, no console errors', async () => {
    const page = await open();
    await homeReady(page);
    expect(await page.locator('.fui-wordmark').textContent()).toBe('MowFlix');
    expect(await page.locator('.fui-tab').allTextContents()).toEqual(['Home', 'Shows', 'Movies', 'My MowFlix']);
    expect(await page.locator('.fui-tab.active').textContent()).toBe('Home');
    await page.waitForSelector('.fui-bell-count:not(.fui-hidden)');
    expect(await page.locator('.fui-bell-count').textContent()).toBe('2');
    expect(await page.locator('.fui-avatar').count()).toBe(1);
    expect(await page.locator('.fui-classic').textContent()).toBe('Use classic view');
    expect(await page.locator('#nativeHeader').isVisible()).toBe(false);
    expect(await page.locator('#nativeDrawer').isVisible()).toBe(false);
    expect(await page.evaluate(() => getComputedStyle(document.documentElement).getPropertyValue('--fullui-accent').trim())).toBe('#e50914');
    // no sidebar-like drawer inside our UI
    expect(await page.locator(`${root} .mainDrawer, ${root} aside`).count()).toBe(0);
    // every API call carried the Jellyfin auth header
    expect(mock.calls.length).toBeGreaterThan(0);
    expect(mock.calls.every((c) => c.auth === 'MediaBrowser Token="tok"')).toBe(true);
    await page.screenshot({ path: join(shots, 'desktop-home.png') });
    noConsoleErrors();
  });

  it('leaves native pages (details, dashboard) usable and visible', async () => {
    const page = await open();
    await homeReady(page);
    await page.evaluate(() => (location.hash = '#/dashboard'));
    await page.waitForSelector(`${root}.fui-hidden`, { state: 'attached' });
    expect(await page.locator('#nativeHeader').isVisible()).toBe(true);
    expect(await page.locator('#nativeDash').isVisible()).toBe(true);
    expect(await page.locator(root).isVisible()).toBe(false);
    await page.evaluate(() => (location.hash = '#/home'));
    await page.waitForSelector(`${root}:not(.fui-hidden) .fui-hero`);
    expect(await page.locator('#nativeHeader').isVisible()).toBe(false);
    noConsoleErrors();
  });

  it('mounts once even when viewshow fires repeatedly', async () => {
    const page = await open();
    await homeReady(page);
    await page.evaluate(() => {
      for (let i = 0; i < 5; i++) document.dispatchEvent(new CustomEvent('viewshow', { bubbles: true }));
    });
    await page.waitForTimeout(200);
    expect(await page.locator('#fullui-root').count()).toBe(1);
    expect(await page.locator('.fui-hero').count()).toBe(1);
    expect(mock.callsTo('GET', 'Home').length).toBe(1);
  });
});

describe('home', () => {
  it('renders hero, rows, top 10 numerals and the coming soon row', async () => {
    const page = await open();
    await homeReady(page);
    // untrusted title rendered as text, not markup
    expect(await page.locator('.fui-hero h1').textContent()).toBe('Hero <b>Movie</b>');
    expect(await page.locator('.fui-hero b').count()).toBe(0);
    expect(await page.locator('.fui-hero-synopsis').textContent()).toContain('Synopsis for');
    expect(await page.locator('.fui-hero-play').isVisible()).toBe(true);
    expect(await page.locator('.fui-hero-more').isVisible()).toBe(true);
    const titles = await page.locator('.fui-row-title').allTextContents();
    expect(titles).toEqual(['Continue Watching', 'Top Picks for Sam', 'Top 10 Movies Today', 'Trending Now', 'Coming Soon']); // empty row skipped
    expect(await page.locator('.fui-row-top10 .fui-rank').allTextContents()).toEqual(['1', '2', '3']);
    expect(await page.locator('.fui-row-comingsoon .fui-card').count()).toBe(2);
    expect(await page.locator('.fui-progress').count()).toBe(1);
    expect(await page.locator('b').count()).toBe(0);
    noConsoleErrors();
  });

  it('autoplays a muted hero trailer after a short delay and toggles mute', async () => {
    const page = await open();
    await homeReady(page);
    await page.waitForSelector('.fui-hero.trailer-on', { timeout: 5000 });
    expect(await page.locator('.fui-hero .yt-stub').count()).toBe(1);
    expect(await page.evaluate(() => (window as any).__yt.muted.at(-1))).toBe(true);
    await page.click('.fui-hero-mute');
    expect(await page.evaluate(() => (window as any).__yt.muted.at(-1))).toBe(false);
    expect(await page.locator('.fui-hero-mute').getAttribute('aria-label')).toBe('Mute trailer');
    await page.click('.fui-hero-mute');
    expect(await page.evaluate(() => (window as any).__yt.muted.at(-1))).toBe(true);
    noConsoleErrors();
  });

  it('falls back to the backdrop when the trailer fails', async () => {
    const page = await open();
    await page.evaluate(() => ((window as any).__yt = { failNext: true }));
    await homeReady(page);
    await page.waitForTimeout(1800);
    expect(await page.locator('.fui-hero.trailer-on').count()).toBe(0);
    expect(await page.locator('.fui-hero-img').isVisible()).toBe(true);
    expect(await page.locator('.fui-hero-mute').isVisible()).toBe(false);
    noConsoleErrors();
  });

  it('does not autoplay trailers with prefers-reduced-motion', async () => {
    const page = await open({ reducedMotion: true });
    await homeReady(page);
    await page.waitForTimeout(1500);
    expect(await page.locator('.yt-stub').count()).toBe(0);
    expect(await page.locator('.fui-hero-img').isVisible()).toBe(true);
  });
});

describe('cards', () => {
  it('expands on hover with details, runs one trailer at a time, collapses on leave', async () => {
    const page = await open();
    await homeReady(page);
    await page.waitForSelector('.fui-hero.trailer-on');
    const c1 = card(page, G('a2'));
    await c1.scrollIntoViewIfNeeded();
    await c1.hover();
    await page.waitForSelector(`[data-row-id="toppicks"] .fui-card[data-id="${G('a2')}"].expanded`);
    const info = c1.locator('.fui-info');
    expect(await info.isVisible()).toBe(true);
    expect(await info.locator('.fui-meta').textContent()).toBe('2021PG-131h 52m');
    expect(await info.locator('.fui-synopsis').isVisible()).toBe(true);
    expect(await info.locator('.fui-play').isVisible()).toBe(true);
    expect(await info.locator('.fui-rate').count()).toBe(3);
    // trailer in the expanded card; hero trailer destroyed => exactly one player alive
    await page.waitForSelector(`[data-id="${G('a2')}"] .yt-stub`, { timeout: 5000 });
    expect(await page.evaluate(() => (window as any).__yt.alive)).toBe(1);
    // hover another card: previous collapses, still exactly one player
    const c2 = card(page, G('s1'));
    await c2.hover();
    await page.waitForSelector(`[data-row-id="toppicks"] .fui-card[data-id="${G('s1')}"].expanded`);
    expect(await page.locator('.fui-card.expanded').count()).toBe(1);
    await page.waitForSelector(`[data-id="${G('s1')}"] .yt-stub`, { timeout: 5000 });
    expect(await page.locator('.yt-stub').count()).toBe(1);
    expect(await page.evaluate(() => (window as any).__yt.alive)).toBe(1);
    await page.screenshot({ path: join(shots, 'desktop-card-expanded.png') });
    // leave: collapses and destroys the player
    await page.mouse.move(5, 5);
    await page.waitForSelector('.fui-card.expanded', { state: 'detached', timeout: 3000 });
    expect(await page.evaluate(() => (window as any).__yt.alive)).toBe(0);
    noConsoleErrors();
  });

  it('thumbs: one POST per click, one active at a time, active click clears', async () => {
    const page = await open();
    await homeReady(page);
    const c = card(page, G('a2'));
    await c.scrollIntoViewIfNeeded();
    await c.hover();
    await page.waitForSelector(`.fui-card[data-id="${G('a2')}"].expanded`);
    const up = c.locator('.fui-rate-up');
    const love = c.locator('.fui-rate-love');
    await up.click();
    await expect.poll(() => mock.callsTo('POST', 'Rate').length).toBe(1);
    expect(mock.callsTo('POST', 'Rate')[0].body).toEqual({ itemId: G('a2'), rating: 1 });
    expect(await up.getAttribute('aria-pressed')).toBe('true');
    await love.click();
    await expect.poll(() => mock.callsTo('POST', 'Rate').length).toBe(2);
    expect(mock.callsTo('POST', 'Rate')[1].body).toEqual({ itemId: G('a2'), rating: 2 });
    expect(await up.getAttribute('aria-pressed')).toBe('false');
    expect(await love.getAttribute('aria-pressed')).toBe('true');
    await love.click();
    await expect.poll(() => mock.callsTo('POST', 'Rate').length).toBe(3);
    expect(mock.callsTo('POST', 'Rate')[2].body).toEqual({ itemId: G('a2'), rating: 0 });
    expect(await love.getAttribute('aria-pressed')).toBe('false');
    await page.waitForTimeout(300);
    expect(mock.callsTo('POST', 'Rate').length).toBe(3);
    noConsoleErrors();
  });

  it('My List toggles add then remove', async () => {
    const page = await open();
    await homeReady(page);
    const c = card(page, G('a3'));
    await c.scrollIntoViewIfNeeded();
    await c.hover();
    await page.waitForSelector(`.fui-card[data-id="${G('a3')}"].expanded`);
    const btn = c.locator('.fui-list');
    await btn.click();
    await expect.poll(() => mock.callsTo('POST', 'MyList').length).toBe(1);
    expect(mock.callsTo('POST', 'MyList')[0].body).toEqual({ itemId: G('a3'), add: true });
    expect(await btn.getAttribute('aria-pressed')).toBe('true');
    await btn.click();
    await expect.poll(() => mock.callsTo('POST', 'MyList').length).toBe(2);
    expect(mock.callsTo('POST', 'MyList')[1].body).toEqual({ itemId: G('a3'), add: false });
    expect(await btn.getAttribute('aria-pressed')).toBe('false');
    noConsoleErrors();
  });

  it('opens the native details page from a card click and More Info', async () => {
    const page = await open();
    await homeReady(page);
    await card(page, G('a3')).click();
    await page.waitForFunction((id) => location.hash.startsWith('#/details?id=' + id), G('a3'));
    // location.hash updates synchronously but hashchange is delivered in a later task: wait for the page swap itself.
    await page.locator('#nativeDetails').waitFor({ state: 'visible', timeout: 2000 });
    await page.locator('#nativeHeader').waitFor({ state: 'visible', timeout: 2000 });
    await page.goBack();
    await homeReady(page);
    await page.locator('.fui-hero-more').click();
    await page.waitForFunction((id) => location.hash.startsWith('#/details?id=' + id), G('a1'));
  });

  it('shows a rating failure message and rolls back (friendly, no raw error)', async () => {
    const page = await open();
    await homeReady(page);
    await page.route('**/FullUI/Rate', (r) => r.fulfill({ status: 500, body: '{}' }));
    const c = card(page, G('a2'));
    await c.scrollIntoViewIfNeeded();
    await c.hover();
    await page.waitForSelector(`.fui-card[data-id="${G('a2')}"].expanded`);
    await c.locator('.fui-rate-up').click();
    await page.waitForSelector('.fui-toast:not(.fui-hidden)');
    expect(await page.locator('.fui-toast').textContent()).toBe("Couldn't save your rating. Try again.");
    expect(await c.locator('.fui-rate-up').getAttribute('aria-pressed')).toBe('false');
    noConsoleErrors(/500/);
  });
});

describe('coming soon', () => {
  it('votes I want this / not for me and clears with vote 0', async () => {
    const page = await open();
    await homeReady(page);
    const soon = page.locator('.fui-row-comingsoon .fui-card').first();
    await soon.scrollIntoViewIfNeeded();
    expect(await soon.locator('.fui-ribbon').textContent()).toBe('Mar 5, 2027');
    const want = soon.locator('.fui-want');
    const nope = soon.locator('.fui-nope');
    await want.click();
    expect(await want.getAttribute('aria-pressed')).toBe('true'); // optimistic
    await expect.poll(() => mock.callsTo('POST', 'Vote').length).toBe(1);
    expect(mock.callsTo('POST', 'Vote')[0].body).toMatchObject({ tmdbId: 501, mediaType: 'movie', vote: 1, title: 'Future Movie', posterPath: '/f.jpg' });
    await want.click();
    await expect.poll(() => mock.callsTo('POST', 'Vote').length).toBe(2);
    expect(mock.callsTo('POST', 'Vote')[1].body).toMatchObject({ tmdbId: 501, vote: 0 });
    expect(await want.getAttribute('aria-pressed')).toBe('false');
    await nope.click();
    await expect.poll(() => mock.callsTo('POST', 'Vote').length).toBe(3);
    expect(mock.callsTo('POST', 'Vote')[2].body).toMatchObject({ vote: -1 });
    expect(await nope.getAttribute('aria-pressed')).toBe('true');
    noConsoleErrors();
  });
});

describe('pages', () => {
  it('Shows and Movies filter by type', async () => {
    const page = await open();
    await homeReady(page);
    await page.click('.fui-tab[data-kind="shows"]');
    await page.waitForSelector('.fui-page-shows .fui-row');
    const showIds = await page.locator('.fui-page-shows .fui-row:not(.fui-row-comingsoon) .fui-card').evaluateAll((els) => els.map((e) => (e as HTMLElement).dataset.id));
    expect(showIds.length).toBeGreaterThan(0);
    const showSet = ['s1', 's2', 's3', 'c1'].map(G);
    expect(showIds.every((i) => showSet.includes(i!))).toBe(true);
    expect(await page.locator('.fui-tab.active').textContent()).toBe('Shows');
    expect(await page.locator('.fui-page-shows .fui-row-comingsoon .fui-soon-title').allTextContents()).toEqual(['Future Show']);
    await page.click('.fui-tab[data-kind="movies"]');
    await page.waitForSelector('.fui-page-movies .fui-row');
    const movieIds = await page.locator('.fui-page-movies .fui-row:not(.fui-row-comingsoon) .fui-card').evaluateAll((els) => els.map((e) => (e as HTMLElement).dataset.id));
    const movieSet = ['a1', 'a2', 'a3', 'd1'].map(G);
    expect(movieIds.every((i) => movieSet.includes(i!))).toBe(true);
    expect(mock.callsTo('GET', 'Home').length).toBe(1); // reuses the cached home payload
    noConsoleErrors();
  });

  it('My MowFlix shows continue watching, my list and wanted', async () => {
    const page = await open();
    await homeReady(page);
    const c = card(page, G('a3'));
    await c.scrollIntoViewIfNeeded();
    await c.hover();
    await c.locator('.fui-list').click();
    const soon = page.locator('.fui-row-comingsoon .fui-card').first();
    await soon.locator('.fui-want').click();
    await expect.poll(() => mock.callsTo('POST', 'Vote').length).toBe(1);
    await page.click('.fui-tab[data-kind="myserver"]');
    await page.waitForSelector('.fui-page-myserver .fui-row');
    expect(await page.locator('.fui-page-title').textContent()).toBe('My MowFlix');
    expect(await page.locator('.fui-row-title').allTextContents()).toEqual(['Continue Watching', 'My List', 'I Want This']);
    expect(await page.locator('.fui-row-mylist .fui-card').getAttribute('data-id')).toBe(G('a3'));
    await page.screenshot({ path: join(shots, 'desktop-myserver.png') });
    noConsoleErrors();
  });

  it('Search debounces, shows mode and results, handles failure with a retry', async () => {
    const page = await open({ setup: (m) => (m.ollamaEnabled = true) });
    await homeReady(page);
    await page.click('.fui-nav-search');
    await page.waitForSelector('.fui-search-input');
    expect(await page.evaluate(() => document.activeElement?.className)).toBe('fui-search-input');
    await page.keyboard.type('dune', { delay: 40 });
    await page.waitForSelector('.fui-grid .fui-card');
    expect(await page.locator('.fui-grid .fui-card').count()).toBe(1);
    expect(await page.locator('.fui-search-mode').textContent()).toContain('Smart search');
    const searches = mock.calls.filter((c) => c.path.startsWith('Search'));
    expect(searches.map((s) => s.path)).toEqual(['Search?q=dune']); // 4 keystrokes, one request
    expect(page.url()).toContain('fui=search');
    await page.screenshot({ path: join(shots, 'desktop-search.png') });
    // no results
    await page.fill('.fui-search-input', 'zzzz');
    await page.waitForSelector('.fui-search-status:has-text("No results")');
    // failure
    mock.failSearch = true;
    await page.fill('.fui-search-input', 'dune2');
    await page.waitForSelector('.fui-search-status .fui-retry');
    expect(await page.locator('.fui-search-status').textContent()).toContain("Search isn't working right now");
    mock.failSearch = false;
    await page.fill('.fui-search-input', 'dune');
    await page.waitForSelector('.fui-grid .fui-card');
    noConsoleErrors(/500/);
  });

  it('notification bell lists items and marks them read', async () => {
    const page = await open();
    await homeReady(page);
    await page.waitForSelector('.fui-bell-count:not(.fui-hidden)');
    await page.click('.fui-bell');
    await page.waitForSelector('.fui-notes:not(.fui-hidden) .fui-note');
    expect(await page.locator('.fui-note').count()).toBe(3);
    expect(await page.locator('.fui-note.unread').count()).toBe(2);
    await page.click('.fui-notes .fui-link');
    await expect.poll(() => mock.callsTo('POST', 'Notifications/Read').length).toBe(1);
    expect(await page.locator('.fui-bell-count').isVisible()).toBe(false);
    expect(await page.locator('.fui-note.unread').count()).toBe(0);
    // Escape closes the dropdown
    await page.keyboard.press('Escape');
    expect(await page.locator('.fui-notes').isVisible()).toBe(false);
    noConsoleErrors();
  });

  it('notification failures are friendly and recoverable', async () => {
    const page = await open();
    mock.failNotifications = true;
    await page.reload();
    await homeReady(page);
    await page.click('.fui-bell');
    await page.waitForSelector('.fui-notes-retry');
    expect(await page.locator('.fui-notes').textContent()).toContain("We couldn't load your notifications.");
    mock.failNotifications = false;
    await page.click('.fui-notes-retry');
    await page.waitForSelector('.fui-note');
    noConsoleErrors(/500/);
  });
});

describe('failure states are friendly and recoverable', () => {
  it('Home 500 falls back to the native home with a visible Try again; recovers', async () => {
    const page = await open();
    await homeReady(page);
    mock.failHome = true;
    await page.reload(); // fresh load, no cached home payload
    await page.waitForSelector('#fullui-banner:not(.fui-hidden)');
    expect(await page.locator('#nativeHome').isVisible()).toBe(true);
    expect(await page.locator('#nativeHeader').isVisible()).toBe(true);
    expect(await page.locator(root).isVisible()).toBe(false);
    const text = (await page.locator('#fullui-banner').textContent()) || '';
    expect(text).toContain("couldn't load right now");
    expect(text).not.toMatch(/500|error|exception|undefined|\[object/i);
    expect(await page.locator('#fullui-banner button').textContent()).toBe('Try again');
    await page.screenshot({ path: join(shots, 'desktop-fallback.png') });
    mock.failHome = false;
    await page.click('#fullui-banner button');
    await page.waitForSelector(`${root}:not(.fui-hidden) .fui-hero`);
    expect(await page.locator('#fullui-banner').isVisible()).toBe(false);
    expect(await page.locator('#nativeHeader').isVisible()).toBe(false);
    noConsoleErrors(/500/);
  });

  it('Home 500 on first load shows the native home, never a blank screen', async () => {
    mock.reset();
    mock.failHome = true;
    errors = [];
    ctx = await browser.newContext({ viewport: { width: 1280, height: 800 } });
    const page = await ctx.newPage();
    page.on('pageerror', (e) => errors.push('pageerror: ' + e.message));
    // reset() inside open() would clear the flag, so build the page by hand
    await page.goto(mock.origin + '/#/home');
    await page.waitForSelector('#fullui-banner:not(.fui-hidden)');
    expect(await page.locator('#nativeHome').isVisible()).toBe(true);
    expect(await page.locator(root).isVisible()).toBe(false);
    expect(errors).toEqual([]);
  });

  it('a failing My MowFlix page shows a plain-English message with Try again and classic view', async () => {
    const page = await open();
    await homeReady(page);
    // make the cached payload expire by failing a fresh load
    mock.failHome = true;
    await page.evaluate(() => {
      location.hash = '#/home?fui=myserver';
    });
    await page.waitForSelector('.fui-page-myserver');
    await page.route('**/FullUI/MyServer', (r) => r.fulfill({ status: 500, body: '{"error":"stack trace at Foo.Bar"}' }));
    await page.evaluate(() => (location.hash = '#/home'));
    await page.waitForSelector(`${root}:not(.fui-hidden)`);
    // go to myserver again, which now fails
    await page.evaluate(() => (location.hash = '#/home?fui=myserver'));
    await page.waitForSelector('.fui-error');
    const msg = (await page.locator('.fui-error').textContent()) || '';
    expect(msg).toContain("We couldn't load this page");
    expect(msg).not.toMatch(/500|stack|Foo\.Bar|undefined|\[object|Error:/i);
    expect(await page.locator('.fui-error button').allTextContents()).toEqual(['Try again', 'Use classic view']);
    // retry after the server recovers
    await page.unroute('**/FullUI/MyServer');
    await page.click('.fui-error .fui-btn-primary');
    await page.waitForSelector('.fui-page-myserver .fui-row');
    noConsoleErrors(/500/);
  });

  it('"Use classic view" in the nav reaches the native home, and the banner switches back', async () => {
    const page = await open();
    await homeReady(page);
    await page.click('.fui-classic');
    await page.waitForSelector('#fullui-banner:not(.fui-hidden)');
    expect(await page.locator('#nativeHome').isVisible()).toBe(true);
    expect(await page.locator('#nativeHeader').isVisible()).toBe(true);
    expect(await page.locator(root).isVisible()).toBe(false);
    expect(await page.locator('#fullui-banner').textContent()).toContain("You're using the classic view.");
    // stays classic across a reload
    await page.reload();
    await page.waitForSelector('#fullui-banner:not(.fui-hidden)');
    expect(await page.locator('#nativeHome').isVisible()).toBe(true);
    await page.click('#fullui-banner button');
    await page.waitForSelector(`${root}:not(.fui-hidden) .fui-hero`);
    expect(await page.locator('#fullui-banner').isVisible()).toBe(false);
    // also reachable from the profile menu
    await page.click('.fui-avatar');
    expect(await page.locator('.fui-menu .fui-menu-item').allTextContents()).toEqual(['Settings', 'Use classic view', 'Dashboard', 'Sign out']);
    noConsoleErrors();
  });

  it('admin dashboard link stays reachable from the profile menu', async () => {
    const page = await open();
    await homeReady(page);
    await page.click('.fui-avatar');
    await page.click('.fui-menu a:has-text("Dashboard")');
    await page.waitForSelector(`${root}.fui-hidden`, { state: 'attached' });
    expect(await page.locator('#nativeDash').isVisible()).toBe(true);
    expect(await page.locator('#nativeHeader').isVisible()).toBe(true);
  });

  it('a 401 hands control back to the native UI quietly (Jellyfin handles sign-in)', async () => {
    const page = await open();
    await homeReady(page);
    mock.failHome = true;
    mock.homeStatus = 401;
    await page.reload();
    await page.waitForSelector(`${root}.fui-hidden`, { state: 'attached' });
    expect(await page.locator('#nativeHome').isVisible()).toBe(true);
    expect(await page.locator(root).isVisible()).toBe(false);
    expect(await page.locator('#fullui-banner').isVisible()).toBe(false);
    noConsoleErrors(/401/);
  });
});

describe('keyboard / D-pad navigation', () => {
  it('moves focus with arrows, shows a focus ring, expands on focus and Back collapses', async () => {
    const page = await open();
    await homeReady(page);
    await page.keyboard.press('ArrowDown'); // first focus lands in the page
    const first = await page.evaluate(() => document.activeElement?.className || '');
    expect(first).not.toBe('');
    const c = card(page, G('a1')).locator('.fui-art');
    await c.focus();
    await page.keyboard.press('ArrowRight');
    expect(await page.evaluate(() => (document.activeElement as HTMLElement).dataset.id)).toBe(G('a2'));
    await page.keyboard.press('ArrowRight');
    expect(await page.evaluate(() => (document.activeElement as HTMLElement).dataset.id)).toBe(G('s1'));
    await page.waitForSelector(`.fui-card[data-id="${G('s1')}"].expanded`);
    await page.keyboard.press('ArrowLeft');
    expect(await page.evaluate(() => (document.activeElement as HTMLElement).dataset.id)).toBe(G('a2'));
    // focus ring is visible on the art
    const outline = await page.evaluate((sel) => getComputedStyle(document.querySelector(sel)!).outlineStyle, `.fui-card[data-id="${G("a2")}"] .fui-art`);
    expect(outline).toBe('solid');
    // down goes to an action button of the expanded card, then Back collapses
    await page.waitForSelector(`.fui-card[data-id="${G('a2')}"].expanded`);
    await page.keyboard.press('ArrowDown');
    expect(await page.evaluate(() => !!document.activeElement?.closest('.fui-info'))).toBe(true);
    await page.keyboard.press('Escape');
    await page.waitForSelector('.fui-card.expanded', { state: 'detached' });
    expect(await page.evaluate(() => (document.activeElement as HTMLElement).dataset.id)).toBe(G('a2'));
    // Enter opens the details page
    await page.keyboard.press('Enter');
    await page.waitForFunction((id) => location.hash.startsWith('#/details?id=' + id), G('a2'));
    noConsoleErrors();
  });

  it('uses 10-foot sizing on large viewports', async () => {
    const page = await open({ width: 1920, height: 1080 });
    await homeReady(page);
    expect(await page.evaluate(() => getComputedStyle(document.getElementById('fullui-root')!).fontSize)).toBe('22px');
    const c = card(page, G('a2'));
    await c.scrollIntoViewIfNeeded();
    await c.hover();
    await page.waitForSelector(`.fui-card[data-id="${G('a2')}"].expanded`);
    await page.screenshot({ path: join(shots, 'tv-1080p-card-expanded.png') });
  });
});

describe('mobile', () => {
  it('lays out below 700px without horizontal overflow; tap expands; long press opens info', async () => {
    const page = await open({ mobile: true });
    await homeReady(page);
    const overflow = await page.evaluate(() => ({
      doc: document.documentElement.scrollWidth - window.innerWidth,
      root: document.getElementById('fullui-root')!.scrollWidth - document.getElementById('fullui-root')!.clientWidth,
    }));
    expect(overflow.doc).toBeLessThanOrEqual(0);
    expect(overflow.root).toBeLessThanOrEqual(0);
    expect(await page.locator('.fui-tabs').isVisible()).toBe(true);
    await page.screenshot({ path: join(shots, 'mobile-home.png') });

    const c = card(page, G('a2'));
    await c.scrollIntoViewIfNeeded();
    await c.tap();
    await page.waitForSelector(`.fui-card[data-id="${G('a2')}"].expanded`);
    expect(await c.locator('.fui-info').isVisible()).toBe(true);
    expect(await page.evaluate(() => location.hash)).not.toContain('details');
    await page.screenshot({ path: join(shots, 'mobile-card-expanded.png') });

    // long press on another card opens its info (details) page
    const target = card(page, G('s2'));
    await target.scrollIntoViewIfNeeded();
    await target.evaluate((el) => {
      el.dispatchEvent(new PointerEvent('pointerdown', { pointerType: 'touch', bubbles: true }));
    });
    await page.waitForFunction((id) => location.hash.startsWith('#/details?id=' + id), G('s2'), { timeout: 3000 });
    noConsoleErrors();
  });

  it('mobile screenshots of the other pages', async () => {
    const page = await open({ mobile: true });
    await homeReady(page);
    await page.evaluate(() => (location.hash = '#/home?fui=search&q=dune'));
    await page.waitForSelector('.fui-grid .fui-card');
    await page.screenshot({ path: join(shots, 'mobile-search.png') });
    await page.evaluate(() => (location.hash = '#/home?fui=myserver'));
    await page.waitForSelector('.fui-page-myserver .fui-row');
    await page.screenshot({ path: join(shots, 'mobile-myserver.png') });
    await page.click('.fui-bell');
    await page.waitForSelector('.fui-note');
    const box = await page.locator('.fui-notes').boundingBox();
    expect(box!.x).toBeGreaterThanOrEqual(0);
    expect(box!.x + box!.width).toBeLessThanOrEqual(390);
    await page.screenshot({ path: join(shots, 'mobile-notifications.png') });
    for (const w of [390]) {
      const o = await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
      expect(o).toBeLessThanOrEqual(0);
      void w;
    }
    noConsoleErrors();
  });

  it('Home 500 fallback screenshot on mobile', async () => {
    const page = await open({ mobile: true });
    await homeReady(page);
    mock.failHome = true;
    await page.reload();
    await page.waitForSelector('#fullui-banner:not(.fui-hidden)');
    const box = await page.locator('#fullui-banner').boundingBox();
    expect(box!.x + box!.width).toBeLessThanOrEqual(390);
    await page.screenshot({ path: join(shots, 'mobile-fallback.png') });
  });
});

// ---------------------------------------------------------------------------------------------
// Regression tests for the review findings (docs/BUGS.md)
// ---------------------------------------------------------------------------------------------
const win = (page: Page) => ({
  get: <T>(fn: () => T) => page.evaluate(fn),
});
void win;

describe('session: sign out, user switch, pre-login (B-08, B-09, B-33)', () => {
  it('Sign out uses Dashboard.logout(), releases the overlay and lands on the login page', async () => {
    const page = await open();
    await homeReady(page);
    await page.click('.fui-avatar');
    await page.click('.fui-menu-item:has-text("Sign out")');
    await page.waitForFunction(() => location.hash === '#/login');
    expect(await page.evaluate(() => (window as any).__logout)).toBe(1);
    // hashchange (which swaps the native page) is delivered a task after location.hash changes
    await page.locator('#nativeLogin').waitFor({ state: 'visible', timeout: 2000 });
    await page.locator('#nativeHeader').waitFor({ state: 'visible', timeout: 2000 });
    expect(await page.locator(root).isVisible()).toBe(false);
    // our polling stopped: no more FullUI requests with a dead token
    const n = mock.calls.length;
    await page.waitForTimeout(600);
    expect(mock.calls.length).toBe(n);
    noConsoleErrors();
  });

  it('a different user signing in never sees the previous user\'s rows, bell or Dashboard link', async () => {
    const page = await open();
    await homeReady(page);
    await page.waitForSelector('.fui-bell-count:not(.fui-hidden)');
    expect(await page.locator('.fui-row-title').allTextContents()).toContain('Top Picks for Sam');
    await page.click('.fui-avatar');
    await page.click('.fui-menu-item:has-text("Sign out")');
    await page.waitForFunction(() => location.hash === '#/login');
    // log in as the second account within the 60 s cache window
    await page.evaluate(() => {
      (window as any).__token = 'tok2';
      location.hash = '#/home';
    });
    await page.waitForSelector('.fui-row-title:has-text("Top Picks for Alex")');
    expect(await page.locator('body').textContent()).not.toContain('Top Picks for Sam');
    expect(await page.locator('.fui-bell-count').isVisible()).toBe(false);
    await page.click('.fui-avatar');
    await expect.poll(() => page.locator('.fui-menu .fui-menu-item').allTextContents()).toEqual(['Settings', 'Use classic view', 'Sign out']);
    const homeUsers = mock.callsTo('GET', 'Home').map((c) => c.user);
    expect(homeUsers).toEqual([G('u1'), G('u2')]); // refetched for the new user, never reused
    noConsoleErrors();
  });

  it('switching the token in place (no navigation) also drops all cached data', async () => {
    const page = await open();
    await homeReady(page);
    await page.evaluate(() => {
      (window as any).__token = 'tok2';
      document.dispatchEvent(new CustomEvent('viewshow', { bubbles: true }));
    });
    await page.waitForSelector('.fui-row-title:has-text("Top Picks for Alex")');
    expect(await page.locator('.fui-row-title').allTextContents()).not.toContain('Top Picks for Sam');
    expect(await page.locator('.fui-bell-count').isVisible()).toBe(false);
  });

  it('makes no FullUI request before sign-in, and calls Status only after it', async () => {
    const page = await open({ signedOut: true });
    await page.waitForSelector('#nativeLogin', { state: 'visible' });
    await page.waitForTimeout(800);
    expect(mock.calls).toEqual([]); // no Status/Home with Token="null" on the login page
    expect(await page.locator(root).isVisible()).toBe(false);
    await page.evaluate(() => {
      (window as any).__token = 'tok';
      location.hash = '#/home';
    });
    await homeReady(page);
    expect(mock.callsTo('GET', 'Status').length).toBe(1);
    expect(mock.calls.every((c) => c.auth === 'MediaBrowser Token="tok"')).toBe(true);
    noConsoleErrors();
  });
});

describe('server base path and the real ApiClient contract (B-01)', () => {
  it('works when jellyfin is served under /jellyfin and the client rejects getUrl("")', async () => {
    const page = await open({ base: '/jellyfin' });
    await homeReady(page);
    expect(mock.callsTo('GET', 'Home').length).toBe(1);
    // hero + card images came from under the base path (the mock 404s anything else)
    await page.waitForFunction(() => Array.from(document.images).every((i) => i.complete && i.naturalWidth > 0));
    expect(mock.images.length).toBeGreaterThan(0);
    expect(mock.images.every((i) => i.startsWith('/Items/') || i.startsWith('/Users/'))).toBe(true);
    noConsoleErrors();
  });

  it('the mock ApiClient throws like jellyfin-apiclient for an empty url name', async () => {
    const page = await open();
    await homeReady(page);
    const msg = await page.evaluate(() => {
      try {
        (window as any).ApiClient.getUrl('');
        return 'no error';
      } catch (e) {
        return (e as Error).message;
      }
    });
    expect(msg).toBe('Url name cannot be empty');
  });
});

describe('experimental layout (B-26)', () => {
  it('hides the MUI app bar and drawer only while FullUI owns the route', async () => {
    const page = await open({ experimental: true });
    await homeReady(page);
    expect(await page.locator('#muiAppBar').isVisible()).toBe(false);
    expect(await page.locator('#muiDrawer').isVisible()).toBe(false);
    await page.evaluate(() => (location.hash = '#/dashboard'));
    await page.waitForSelector(`${root}.fui-hidden`, { state: 'attached' });
    expect(await page.locator('#muiAppBar').isVisible()).toBe(true);
    expect(await page.locator('#muiDrawer').isVisible()).toBe(true);
  });

  it('does not restyle native pages (no forced dark background on the page chrome)', async () => {
    const page = await open();
    await homeReady(page);
    await page.evaluate(() => (location.hash = '#/dashboard'));
    await page.waitForSelector(`${root}.fui-hidden`, { state: 'attached' });
    // the mock page's own inline styles must win: FullUI adds no global body/header rules
    expect(await page.evaluate(() => getComputedStyle(document.getElementById('nativeHeader')!).backgroundColor)).toBe('rgb(32, 32, 32)');
  });
});

describe('navigation inside FullUI (B-27, B-28, B-29, B-53)', () => {
  it('switching tabs does not touch the native router (no hashchange / viewshow), and Back returns to Home', async () => {
    const page = await open();
    await homeReady(page);
    await page.evaluate(() => {
      (window as any).__nav = 0;
      window.addEventListener('hashchange', () => (window as any).__nav++);
      document.addEventListener('viewshow', () => (window as any).__nav++);
      history.replaceState({ usr: { keep: 1 }, key: 'abc', idx: 0 }, '', location.href);
    });
    await page.click('.fui-tab[data-kind="shows"]');
    await page.waitForSelector('.fui-page-shows .fui-row');
    expect(await page.evaluate(() => location.hash)).toContain('fui=shows');
    await page.click('.fui-tab[data-kind="movies"]');
    await page.waitForSelector('.fui-page-movies .fui-row');
    await page.click('.fui-nav-search');
    await page.waitForSelector('.fui-search-input');
    await page.keyboard.type('dune');
    await page.waitForSelector('.fui-grid .fui-card');
    // Back (Escape on an empty search box) goes to the Home tab, not out of the app
    await page.fill('.fui-search-input', '');
    await page.keyboard.press('Escape');
    await page.waitForSelector('.fui-page-home');
    expect(await page.evaluate(() => (window as any).__nav)).toBe(0);
    expect(await page.evaluate(() => history.state)).toEqual({ usr: { keep: 1 }, key: 'abc', idx: 0 }); // router state kept
    expect(mock.callsTo('GET', 'Home').length).toBe(1);
  });

  it('Escape in a non-empty search box clears it instead of leaving the page', async () => {
    const page = await open();
    await homeReady(page);
    await page.click('.fui-nav-search');
    await page.waitForSelector('.fui-search-input');
    await page.keyboard.type('dune');
    await page.waitForSelector('.fui-grid .fui-card');
    await page.keyboard.press('Escape');
    expect(await page.inputValue('.fui-search-input')).toBe('');
    expect(await page.locator('.fui-page-search').count()).toBe(1);
  });

  it('keeps the overlay until the native page has appeared (no flash of the classic home)', async () => {
    const page = await open();
    await homeReady(page);
    // Make the native route slow: the hash changes first, the view appears later.
    await page.evaluate(() => {
      (window as any).__vsHold = true;
    });
    const seen = await page.evaluate(async () => {
      const rootEl = document.getElementById('fullui-root')!;
      const samples: boolean[] = [];
      location.hash = '#/dashboard';
      for (let i = 0; i < 5; i++) {
        await new Promise((r) => setTimeout(r, 20));
        samples.push(getComputedStyle(document.getElementById('nativeHome')!).display !== 'none' && rootEl.classList.contains('fui-hidden'));
      }
      return samples;
    });
    // the native *home* page is never the thing on screen while we hand over to the dashboard
    expect(seen.every((x) => x === false)).toBe(true);
    await page.waitForSelector(`${root}.fui-hidden`, { state: 'attached' });
    expect(await page.locator('#nativeDash').isVisible()).toBe(true);
  });

  it('a Libraries menu links to the native library pages', async () => {
    const page = await open();
    await homeReady(page);
    await page.click('.fui-libs-btn');
    expect(await page.locator('.fui-libs-menu a').allTextContents()).toEqual(['Movies library', 'TV Shows library', 'Music', 'Live TV', 'Favorites']);
    expect(await page.locator('.fui-libs-menu a').evaluateAll((els) => els.map((e) => e.getAttribute('href')))).toEqual([
      '#/movies',
      '#/tv',
      '#/music',
      '#/livetv',
      '#/home?tab=1',
    ]);
    await page.click('.fui-libs-menu a:has-text("Music")');
    await page.waitForFunction(() => location.hash === '#/music');
    await page.waitForSelector(`${root}.fui-hidden`, { state: 'attached' });
    expect(await page.locator('#nativeHeader').isVisible()).toBe(true);
  });

  it('Favorites (home tab 1) is a native view, not ours', async () => {
    const page = await open();
    await homeReady(page);
    await page.click('.fui-libs-btn');
    await page.click('.fui-libs-menu a:has-text("Favorites")');
    await page.waitForSelector(`${root}.fui-hidden`, { state: 'attached' });
    expect(await page.locator('#nativeHome').isVisible()).toBe(true);
  });
});

describe('Play (B-25)', () => {
  it('Play opens the native details page and presses its own Play button; More Info only opens it', async () => {
    const page = await open();
    await homeReady(page);
    await page.locator('.fui-hero-play').click();
    await page.waitForFunction((id) => location.hash.startsWith('#/details?id=' + id), G('a1'));
    await page.waitForFunction(() => (window as any).__played === 1);
    await page.goBack();
    await homeReady(page);
    await page.locator('.fui-hero-more').click();
    await page.waitForFunction((id) => location.hash.startsWith('#/details?id=' + id), G('a1'));
    await page.waitForTimeout(500);
    expect(await page.evaluate(() => (window as any).__played)).toBe(1); // still just the one press
  });
});

describe('trailers (B-10, B-57, B-31)', () => {
  it('creates the iframe itself with a referrer policy and enablejsapi, and loads the API script once', async () => {
    const page = await open();
    await homeReady(page);
    await page.waitForSelector('.fui-hero.trailer-on', { timeout: 5000 });
    const f = await page.evaluate(() => (window as any).__yt.frames[0]);
    expect(f.referrerpolicy).toBe('strict-origin-when-cross-origin');
    expect(f.src).toMatch(/^https:\/\/www\.youtube-nocookie\.com\/embed\/dQw4w9WgXcQ\?/);
    expect(f.src).toContain('enablejsapi=1');
    expect(f.src).toContain('mute=1');
    expect(f.src).toContain('origin=' + encodeURIComponent(mock.origin));
    expect(f.allow).toContain('autoplay');
    // hover a card trailer: still only one api <script>
    const c = card(page, G('a2'));
    await c.scrollIntoViewIfNeeded();
    await c.hover();
    await page.waitForSelector(`[data-id="${G('a2')}"] .yt-stub`, { timeout: 5000 });
    expect(await page.locator('script[src="https://www.youtube.com/iframe_api"]').count()).toBe(1);
    noConsoleErrors();
  });

  it('honours trailersEnabled:false from Status (no player, no YouTube script)', async () => {
    const page = await open({ setup: (m) => (m.statusExtra = { trailersEnabled: false }) });
    await homeReady(page);
    await page.waitForTimeout(1500);
    expect(await page.locator('.yt-stub').count()).toBe(0);
    expect(await page.locator('script[src="https://www.youtube.com/iframe_api"]').count()).toBe(0);
    expect(await page.locator('.fui-hero-img').isVisible()).toBe(true);
  });

  it('a card trailer takes over from the hero cleanly, and the hero resumes afterwards', async () => {
    const page = await open();
    await homeReady(page);
    await page.waitForSelector('.fui-hero.trailer-on');
    const c = card(page, G('a2'));
    await c.scrollIntoViewIfNeeded();
    await c.hover();
    await page.waitForSelector(`[data-id="${G('a2')}"] .yt-stub`, { timeout: 5000 });
    expect(await page.locator('.fui-hero.trailer-on').count()).toBe(0); // no dead "playing" state
    expect(await page.locator('.fui-hero-mute').isVisible()).toBe(false);
    // the hero only plays while it is on screen: scroll back up, then let the card trailer go
    await page.evaluate(() => (document.getElementById('fullui-root')!.scrollTop = 0));
    await page.mouse.move(5, 5);
    await page.waitForSelector('.fui-hero.trailer-on', { timeout: 5000 }); // hero resumed
    expect(await page.evaluate(() => (window as any).__yt.alive)).toBe(1);
  });
});

describe('home failures (B-16)', () => {
  it('an empty Home (HTTP 200, no rows) falls back to the native home with the friendly banner', async () => {
    const page = await open({ setup: (m) => (m.emptyHome = true) });
    await page.waitForSelector('#fullui-banner:not(.fui-hidden)');
    expect(await page.locator('#nativeHome').isVisible()).toBe(true);
    expect(await page.locator(root).isVisible()).toBe(false);
    expect(await page.locator('#fullui-banner').textContent()).toContain("couldn't load right now");
  });

  it('a failing Shows page shows a plain-English message with Try again and classic view', async () => {
    const page = await open({ hash: '/home?fui=shows', setup: (m) => (m.failHome = true) });
    await page.waitForSelector('.fui-error');
    const msg = (await page.locator('.fui-error').textContent()) || '';
    expect(msg).toContain("We couldn't load this page");
    expect(msg).not.toMatch(/500|stack|undefined|\[object|Error:|Problem/i);
    expect(await page.locator('.fui-error button').allTextContents()).toEqual(['Try again', 'Use classic view']);
    mock.failHome = false;
    await page.click('.fui-error .fui-btn-primary');
    await page.waitForSelector('.fui-page-shows .fui-row');
    noConsoleErrors(/500/);
  });
});

describe('caching and polling (B-30, B-62)', () => {
  it('does not refetch notifications on every navigation', async () => {
    const page = await open();
    await homeReady(page);
    await page.waitForSelector('.fui-bell-count:not(.fui-hidden)');
    await page.click('.fui-tab[data-kind="shows"]');
    await page.click('.fui-tab[data-kind="movies"]');
    await page.click('.fui-tab[data-kind="myserver"]');
    await page.click('.fui-tab[data-kind="home"]');
    await page.evaluate(() => (location.hash = '#/dashboard'));
    await page.waitForSelector(`${root}.fui-hidden`, { state: 'attached' });
    await page.evaluate(() => (location.hash = '#/home'));
    await homeReady(page);
    expect(mock.callsTo('GET', 'Notifications').length).toBe(1);
  });

  it('My List changes and returning from a native page refresh the cached Home', async () => {
    const page = await open();
    await homeReady(page);
    const c = card(page, G('a3'));
    await c.scrollIntoViewIfNeeded();
    await c.hover();
    await c.locator('.fui-list').click();
    await expect.poll(() => mock.callsTo('POST', 'MyList').length).toBe(1);
    await page.click('.fui-tab[data-kind="shows"]');
    await page.waitForSelector('.fui-page-shows .fui-row');
    expect(mock.callsTo('GET', 'Home').length).toBe(2); // cache dropped after the change
    await page.evaluate(() => (location.hash = '#/details?id=' + 'x'));
    await page.waitForSelector(`${root}.fui-hidden`, { state: 'attached' });
    await page.evaluate(() => (location.hash = '#/home'));
    await homeReady(page);
    expect(mock.callsTo('GET', 'Home').length).toBe(3); // fresh progress after playback / details
  });

  it('rapid clicks are queued, not dropped', async () => {
    const page = await open({ setup: (m) => (m.rateDelay = 250) });
    await homeReady(page);
    const c = card(page, G('a2'));
    await c.scrollIntoViewIfNeeded();
    await c.hover();
    await page.waitForSelector(`.fui-card[data-id="${G('a2')}"].expanded`);
    await c.locator('.fui-rate-up').click();
    await c.locator('.fui-rate-love').click(); // while "like" is still being saved
    await expect.poll(() => mock.callsTo('POST', 'Rate').length, { timeout: 5000 }).toBe(2);
    expect(mock.callsTo('POST', 'Rate').map((r) => (r.body as { rating: number }).rating)).toEqual([1, 2]);
    expect(await c.locator('.fui-rate-love').getAttribute('aria-pressed')).toBe('true');
    await expect.poll(() => mock.ratings.get(G('a2'))).toBe(2);
  });
});

describe('look and robustness (B-55, B-59, B-60, B-32, B-54, B-50)', () => {
  it('ignores an invalid accent colour from the server', async () => {
    const page = await open({ setup: (m) => (m.accent = 'e50914;}</style>') });
    await homeReady(page);
    expect(await page.evaluate(() => getComputedStyle(document.documentElement).getPropertyValue('--fullui-accent').trim())).toBe('#e50914');
    const page2 = await open({ setup: (m) => (m.accent = '#0a84ff') });
    await homeReady(page2);
    expect(await page2.evaluate(() => getComputedStyle(document.documentElement).getPropertyValue('--fullui-accent').trim())).toBe('#0a84ff');
  });

  it('only one overlay even if the bundle is injected twice', async () => {
    const page = await open();
    await homeReady(page);
    await page.evaluate(() => {
      const s = document.createElement('script');
      s.src = '/fullui.js';
      document.body.appendChild(s);
    });
    await page.waitForTimeout(400);
    expect(await page.locator('#fullui-root').count()).toBe(1);
    expect(await page.locator('.fui-nav').count()).toBe(1);
  });

  it('search placeholder only promises AI search when Ollama is on', async () => {
    const page = await open();
    await homeReady(page);
    await page.click('.fui-nav-search');
    await page.waitForSelector('.fui-search-input');
    expect(await page.getAttribute('.fui-search-input', 'placeholder')).not.toContain('describe');
    const page2 = await open({ setup: (m) => (m.ollamaEnabled = true) });
    await homeReady(page2);
    await page2.click('.fui-nav-search');
    await page2.waitForSelector('.fui-search-input');
    expect(await page2.getAttribute('.fui-search-input', 'placeholder')).toContain('describe');
  });

  it('cards: artwork is the single button, one tab stop per row, no nested interactive roles', async () => {
    const page = await open();
    await homeReady(page);
    expect(await page.locator('.fui-card[role="button"]').count()).toBe(0);
    expect(await page.locator('.fui-row-toppicks .fui-art[tabindex="0"]').count()).toBe(1);
    expect(await page.locator('.fui-art[role="button"]').count()).toBeGreaterThan(5);
    const tabStops = await page.locator(`${root} .fui-art[tabindex="0"]`).count();
    expect(tabStops).toBeLessThanOrEqual(5); // one per row, not one per card
    // roving: focusing another card moves the tab stop
    await card(page, G('s1')).locator('.fui-art').focus();
    expect(await page.locator('.fui-row-toppicks .fui-art[tabindex="0"]').evaluate((e) => (e.closest('.fui-card') as HTMLElement).dataset.id)).toBe(G('s1'));
  });

  it('menus: arrow keys move between items and Escape returns focus to the button that opened them', async () => {
    const page = await open();
    await homeReady(page);
    await page.focus('.fui-avatar');
    await page.keyboard.press('Enter');
    await page.waitForSelector('.fui-menu:not(.fui-hidden)');
    expect(await page.evaluate(() => document.activeElement?.textContent)).toBe('Settings');
    await page.keyboard.press('ArrowDown');
    expect(await page.evaluate(() => document.activeElement?.textContent)).toBe('Use classic view');
    await page.keyboard.press('Escape');
    expect(await page.evaluate(() => document.activeElement?.className)).toContain('fui-avatar');
    // the bell: Escape goes back to the bell, not the avatar
    await page.focus('.fui-bell');
    await page.keyboard.press('Enter');
    await page.waitForSelector('.fui-notes:not(.fui-hidden) .fui-note');
    await page.keyboard.press('Escape');
    expect(await page.evaluate(() => document.activeElement?.className)).toContain('fui-bell');
    // "Mark all read" is not inside the role=menu list
    await page.keyboard.press('Enter');
    await page.waitForSelector('.fui-notes:not(.fui-hidden) .fui-note');
    expect(await page.locator('.fui-notes [role="menu"] .fui-link').count()).toBe(0);
  });
});


// ===================================================================================================
// Netflix-feel wave 1: hero lifecycle, card/row polish, player assist, i18n, TMDB attribution, search
// ===================================================================================================

const setHidden = (page: Page, hidden: boolean) =>
  page.evaluate((v) => {
    Object.defineProperty(document, 'hidden', { configurable: true, get: () => v });
    document.dispatchEvent(new Event('visibilitychange'));
  }, hidden);
const yt = (page: Page) =>
  page.evaluate(() => {
    const y = (window as any).__yt;
    return { paused: y.paused as number, resumed: y.resumed as number, seeks: y.seeks as number[], alive: y.alive as number };
  });
const scrollRoot = (page: Page, top: number | 'end') =>
  page.evaluate((t) => {
    const r = document.getElementById('fullui-root')!;
    r.scrollTop = t === 'end' ? r.scrollHeight : t;
  }, top);

describe('hero lifecycle (WCAG 2.2.2, pause off-screen, replay)', () => {
  it('pauses when the tab is hidden and resumes when it is visible again', async () => {
    const page = await open();
    await homeReady(page);
    await page.waitForSelector('.fui-hero.trailer-on');
    const base = await yt(page);
    await setHidden(page, true);
    await page.waitForFunction((n) => (window as any).__yt.paused > n, base.paused);
    await setHidden(page, false);
    await page.waitForFunction((n) => (window as any).__yt.resumed > n, base.resumed);
    expect(await page.locator('.fui-hero.trailer-on').count()).toBe(1);
    noConsoleErrors();
  });

  it('pauses when the hero scrolls out of view and resumes when it is back', async () => {
    const page = await open({ setup: (m) => (m.extraRows = 6) });
    await homeReady(page);
    await page.waitForSelector('.fui-hero.trailer-on');
    const base = await yt(page);
    await scrollRoot(page, 'end');
    await page.waitForFunction((n) => (window as any).__yt.paused > n, base.paused);
    await scrollRoot(page, 0);
    await page.waitForFunction((n) => (window as any).__yt.resumed > n, base.resumed);
    noConsoleErrors();
  });

  it('the trailer does not loop: when it ends the hero fades back to the poster and offers Replay', async () => {
    const page = await open();
    await homeReady(page);
    await page.waitForSelector('.fui-hero.trailer-on');
    expect(await page.evaluate(() => (window as any).__yt.frames[0].src)).not.toContain('loop=1');
    await page.evaluate(() => (window as any).__yt.players.at(-1).emit(0)); // YouTube ENDED
    await page.waitForSelector('.fui-hero:not(.trailer-on)');
    expect(await page.locator('.fui-hero-img').isVisible()).toBe(true);
    expect(await page.locator('.fui-hero-replay').isVisible()).toBe(true);
    expect(await page.locator('.fui-hero-pause').isVisible()).toBe(false);
    expect(await page.locator('.fui-hero-mute').isVisible()).toBe(false);
    expect(await page.locator('.fui-hero-replay').getAttribute('aria-label')).toBe('Replay trailer');
    await page.click('.fui-hero-replay');
    await page.waitForSelector('.fui-hero.trailer-on');
    expect((await yt(page)).seeks).toEqual([0]);
    expect(await page.locator('.fui-hero-replay').isVisible()).toBe(false);
    expect(await page.locator('.fui-hero-pause').isVisible()).toBe(true);
    noConsoleErrors();
  });

  it('has an accessible pause/play control with aria-pressed that the viewer always wins with', async () => {
    const page = await open();
    await homeReady(page);
    await page.waitForSelector('.fui-hero.trailer-on');
    const btn = page.locator('.fui-hero-pause');
    expect(await btn.getAttribute('aria-pressed')).toBe('false');
    expect(await btn.getAttribute('aria-label')).toBe('Pause trailer');
    const base = await yt(page);
    await btn.click();
    expect(await btn.getAttribute('aria-pressed')).toBe('true');
    expect(await btn.getAttribute('aria-label')).toBe('Pause trailer'); // constant label: state lives in aria-pressed
    await page.waitForFunction((n) => (window as any).__yt.paused > n, base.paused);
    // hiding and showing the tab must NOT restart a trailer the viewer paused
    await setHidden(page, true);
    await setHidden(page, false);
    await page.waitForTimeout(300);
    expect((await yt(page)).resumed).toBe(base.resumed);
    await btn.click();
    expect(await btn.getAttribute('aria-pressed')).toBe('false');
    await page.waitForFunction((n) => (window as any).__yt.resumed > n, base.resumed);
    // keyboard operable
    await btn.focus();
    await page.keyboard.press('Enter');
    expect(await btn.getAttribute('aria-pressed')).toBe('true');
    noConsoleErrors();
  });

  it('a viewer-paused trailer stays paused after a card trailer takes over and leaves', async () => {
    const page = await open();
    await homeReady(page);
    await page.waitForSelector('.fui-hero.trailer-on');
    await page.click('.fui-hero-pause');
    const c = card(page, G('a2'));
    await c.scrollIntoViewIfNeeded();
    await c.hover();
    await page.waitForSelector(`[data-id="${G('a2')}"] .yt-stub`, { timeout: 5000 });
    await scrollRoot(page, 0);
    await page.mouse.move(5, 5);
    await page.waitForTimeout(1500);
    expect(await page.locator('.fui-hero.trailer-on').count()).toBe(0); // not restarted behind the viewer's back
  });

  it('shows no trailer controls with prefers-reduced-motion', async () => {
    const page = await open({ reducedMotion: true });
    await homeReady(page);
    await page.waitForTimeout(1200);
    expect(await page.locator('.fui-hero-pause, .fui-hero-replay, .fui-hero-mute').evaluateAll((els) => els.filter((e) => (e as HTMLElement).offsetParent !== null).length)).toBe(0);
  });

  it('boxed maturity badge, green match % and the reason on the hero; graceful when absent', async () => {
    const page = await open({ setup: (m) => (m.cardExtra[G('a1')] = { matchPercent: 97, reason: 'Because you watched Dark' }) });
    await homeReady(page);
    expect(await page.locator('.fui-hero .fui-rated').textContent()).toBe('PG-13');
    expect(await page.locator('.fui-hero .fui-rated').evaluate((e) => getComputedStyle(e).borderTopStyle)).toBe('solid');
    expect(await page.locator('.fui-hero .fui-match').textContent()).toBe('97% Match');
    expect(await page.locator('.fui-hero .fui-match').evaluate((e) => getComputedStyle(e).color)).toBe('rgb(70, 211, 105)');
    expect(await page.locator('.fui-hero .fui-reason').textContent()).toBe('Because you watched Dark');
    const page2 = await open();
    await homeReady(page2);
    expect(await page2.locator('.fui-hero .fui-why').count()).toBe(0);
    expect(await page2.locator('.fui-hero .fui-rated').count()).toBe(1);
  });

  it('expanded cards show match % and reason; Continue Watching shows episode label and time left', async () => {
    const page = await open({
      setup: (m) => {
        m.cardExtra[G('a2')] = { matchPercent: 88, reason: 'Because you liked Dune' };
        m.cardExtra[G('c1')] = { seriesLabel: 'S2:E5', minutesLeft: 42 };
      },
    });
    await homeReady(page);
    const c = card(page, G('a2'));
    await c.scrollIntoViewIfNeeded();
    await c.hover();
    await page.waitForSelector(`[data-row-id="toppicks"] .fui-card[data-id="${G('a2')}"].expanded`);
    expect(await c.locator('.fui-match').textContent()).toBe('88% Match');
    expect(await c.locator('.fui-reason').textContent()).toBe('Because you liked Dune');
    expect(await c.locator('.fui-info .fui-rated').textContent()).toBe('PG-13');
    const cw = card(page, G('c1'), 'continue');
    expect(await cw.locator('.fui-cwlabel').textContent()).toBe('S2:E5 · 42m left');
    // a title without the optional fields renders exactly as before
    const c3 = card(page, G('a3'));
    await c3.scrollIntoViewIfNeeded();
    await c3.hover();
    await page.waitForSelector(`[data-row-id="toppicks"] .fui-card[data-id="${G('a3')}"].expanded`);
    expect(await c3.locator('.fui-why').count()).toBe(0);
    noConsoleErrors();
  });
});

describe('card and row polish', () => {
  for (const width of [1280, 800]) {
    it(`expanded cards are never clipped, first/middle/last, at ${width}px; neighbours do not move`, async () => {
      const page = await open({ width });
      await homeReady(page);
      for (const rowId of ['toppicks', 'top10-movies', 'trending']) {
        const sel = `[data-row-id="${rowId}"] .fui-card`;
        const n = await page.locator(sel).count();
        for (const which of ['start', 'end']) {
          await page.evaluate(
            ([s, w]) => {
              const strip = document.querySelector(`[data-row-id="${s}"] .fui-strip`) as HTMLElement;
              strip.scrollLeft = w === 'end' ? strip.scrollWidth : 0;
            },
            [rowId, which],
          );
          const idx = which === 'end' ? n - 1 : 0;
          const c = page.locator(sel).nth(idx);
          await c.scrollIntoViewIfNeeded();
          const nextBefore = n > idx + 1 ? await page.locator(sel).nth(idx + 1).evaluate((e) => (e as HTMLElement).offsetLeft) : null;
          await c.hover();
          await page.waitForSelector(`[data-row-id="${rowId}"] .fui-card.expanded`);
          await page.waitForTimeout(350); // transform transition
          const box = await c.evaluate((el) => {
            const r = (el.querySelector('.fui-info') as HTMLElement).getBoundingClientRect();
            const a = (el.querySelector('.fui-art') as HTMLElement).getBoundingClientRect();
            return { left: Math.min(r.left, a.left), right: Math.max(r.right, a.right), origin: (el as HTMLElement).dataset.origin };
          });
          expect(['left', 'center', 'right']).toContain(box.origin);
          expect(box.left, `${rowId} ${which} left`).toBeGreaterThanOrEqual(-1);
          expect(box.right, `${rowId} ${which} right`).toBeLessThanOrEqual(width + 1);
          if (nextBefore !== null) expect(await page.locator(sel).nth(idx + 1).evaluate((e) => (e as HTMLElement).offsetLeft)).toBe(nextBefore);
          await page.mouse.move(2, 2);
          await page.waitForSelector(`[data-row-id="${rowId}"] .fui-card.expanded`, { state: 'detached', timeout: 3000 });
        }
      }
      noConsoleErrors();
    });
  }

  it('Top 10 cards: a TOP 10 glyph on the poster and "#N today" in the expanded panel', async () => {
    const page = await open();
    await homeReady(page);
    expect(await page.locator('.fui-row-top10 .fui-top10-glyph').allTextContents()).toEqual(['TOP 10', 'TOP 10', 'TOP 10']);
    const c = page.locator('.fui-row-top10 .fui-card').nth(1);
    await c.scrollIntoViewIfNeeded();
    await c.hover();
    await page.waitForSelector('.fui-row-top10 .fui-card.expanded');
    expect(await c.locator('.fui-rankcap').textContent()).toBe('#2 today');
    expect(await c.locator('.fui-art').getAttribute('aria-label')).toContain('number 2 today');
  });

  it('"Explore all" opens a full grid of the row from the cached Home, and Back returns', async () => {
    const page = await open();
    await homeReady(page);
    const link = page.locator('[data-row-id="toppicks"] .fui-row-explore');
    expect(await link.getAttribute('aria-label')).toBe('Explore all: Top Picks for Sam');
    expect(await page.locator('[data-row-id="comingsoon"] .fui-row-explore').count()).toBe(0); // only 2 cards
    await link.evaluate((e) => (e as HTMLElement).focus());
    await page.waitForFunction(() => getComputedStyle(document.querySelector('[data-row-id="toppicks"] .fui-row-explore')!).opacity === '1'); // keyboard focus reveals it
    await link.click();
    await page.waitForSelector('.fui-page-row .fui-grid');
    expect(await page.locator('.fui-page-row .fui-card').count()).toBe(6);
    expect(await page.locator('.fui-page-row h1').textContent()).toBe('Top Picks for Sam');
    expect(await page.evaluate(() => location.hash)).toContain('fui=row');
    expect(mock.callsTo('GET', 'Home').length).toBe(1); // client-side only
    await page.click('.fui-row-back');
    await page.waitForSelector('.fui-hero');
    expect(await page.locator('.fui-tab.active').textContent()).toBe('Home');
    noConsoleErrors();
  });

  it('an unknown row gives a friendly page with Try again and classic view', async () => {
    const page = await open({ hash: '/home?fui=row&q=nope' });
    await page.waitForSelector('.fui-error');
    expect(await page.locator('.fui-error h2').textContent()).toContain('find that row');
    expect(await page.locator('.fui-error button').allTextContents()).toEqual(['Try again', 'Use classic view']);
    await page.click('.fui-error .fui-btn-primary');
    await page.waitForSelector('.fui-hero');
  });

  it('40 rows stay cheap: below-the-fold rows are placeholders until they approach the viewport, without layout shift', async () => {
    const page = await open({ setup: (m) => (m.extraRows = 40) });
    await page.waitForSelector(`${root} .fui-hero`);
    await page.waitForSelector(`${root} .fui-row`);
    await page.waitForTimeout(300);
    const initial = await page.evaluate(() => ({ sk: document.querySelectorAll('.fui-row-sk').length, cards: document.querySelectorAll('.fui-card').length, rows: document.querySelectorAll('.fui-row').length }));
    expect(initial.rows).toBe(45);
    expect(initial.sk).toBeGreaterThan(25);
    expect(initial.cards).toBeLessThan(60);
    expect(await page.locator('.fui-row-title').count()).toBe(45); // titles exist even for placeholders
    expect(await page.locator('.fui-row-sk').first().getAttribute('aria-busy')).toBe('true');
    await page.evaluate(() => {
      (window as any).__cls = 0;
      new PerformanceObserver((l) => {
        for (const e of l.getEntries() as any[]) if (!e.hadRecentInput) (window as any).__cls += e.value;
      }).observe({ type: 'layout-shift', buffered: true });
    });
    for (let i = 1; i <= 14; i++) {
      await page.evaluate((k) => {
        const r = document.getElementById('fullui-root')!;
        r.scrollTop = (r.scrollHeight / 14) * k;
      }, i);
      await page.waitForTimeout(120);
    }
    await scrollRoot(page, 'end');
    await page.waitForFunction(() => document.querySelectorAll('.fui-row-sk').length === 0, undefined, { timeout: 8000 });
    expect(await page.locator('.fui-card').count()).toBeGreaterThan(200);
    expect(await page.evaluate(() => (window as any).__cls as number)).toBeLessThan(0.1);
    noConsoleErrors();
  });

  for (const dpr of [1, 2]) {
    it(`image URLs are size-aware at devicePixelRatio ${dpr}; hero has fetchpriority and a preconnect`, async () => {
      const ctxOpts = { dpr };
      const page = await open(ctxOpts);
      await homeReady(page);
      await page.waitForTimeout(500);
      const widths = (kind: string) =>
        [...new Set(mock.images.filter((u) => u.startsWith('/Items/') && u.includes(`/Images/${kind}?`)).map((u) => Number(/maxWidth=(\d+)/.exec(u)![1])))].sort((a, b) => a - b);
      const allowed = [240, 320, 480, 720, 960, 1280, 1920];
      for (const w of [...widths('Backdrop'), ...widths('Primary')]) expect(allowed).toContain(w);
      // 16em cards (256px) x 1.35 expansion x dpr
      expect(widths('Backdrop')).toContain(dpr === 1 ? 480 : 720);
      expect(widths('Backdrop')).toContain(dpr === 1 ? 1280 : 1920); // hero
      expect(widths('Primary')).toContain(dpr === 1 ? 240 : 480); // Top 10 posters (9em)
      expect(await page.locator('.fui-hero-img').getAttribute('fetchpriority')).toBe('high');
      expect(await page.locator(`link[rel="preconnect"][href="${mock.origin}"]`).count()).toBe(1);
    });
  }

  it('images fade in when loaded', async () => {
    const page = await open();
    await homeReady(page);
    await page.waitForSelector('.fui-hero-img.loaded');
    await page.waitForSelector('.fui-art img.loaded');
    await page.waitForFunction(() => getComputedStyle(document.querySelector('.fui-art img.loaded')!).opacity === '1');
  });
});

describe('player assist on the native video page', () => {
  const ticks = (s: number) => s * 10_000_000;
  const INTRO = { Type: 'Intro', StartTicks: ticks(10), EndTicks: ticks(70) };
  const OUTRO = { Type: 'Outro', StartTicks: ticks(1300), EndTicks: ticks(1400) };
  /** Rows of text for everything native on the page (our overlay and the FullUI root excluded). */
  const nativeSnap = (page: Page) =>
    page.evaluate(() => {
      const out: string[] = [];
      document.body.childNodes.forEach((n) => {
        const e = n as HTMLElement;
        if (e.id === 'fullui-assist' || e.id === 'fullui-root' || e.id === 'fullui-banner' || e.id === 'fullui-audio-menu') return;
        if (e.nodeType !== 1) return void out.push(e.textContent || '');
        // our own, clearly marked additions (the audio button in the native bar) are not native content
        const c = e.cloneNode(true) as HTMLElement;
        c.querySelectorAll('[data-fullui]').forEach((x) => x.remove());
        out.push(c.outerHTML);
      });
      return out.join('\n');
    });
  const tickAt = async (page: Page, t: number) => {
    await page.waitForTimeout(300); // the assist throttles timeupdate to 4 per second
    await page.evaluate((x) => (window as any).__player.tick(x), t);
  };
  const overlay = (page: Page) => page.locator('#fullui-assist');
  const skip = (page: Page) => page.locator('#fullui-assist .fui-assist-skip');
  const next = (page: Page) => page.locator('#fullui-assist .fui-assist-next');
  const player = (page: Page) =>
    page.evaluate(() => {
      const P = (window as any).__player;
      const v = document.querySelector('video') as HTMLVideoElement | null;
      return { writes: P.writes as number[], nextClicks: P.nextClicks as number, t: P.t as number, paused: v ? v.paused : null };
    });
  const withSegments = (...s: Array<{ Type: string; StartTicks: number; EndTicks: number }>) => (m: Mock) => (m.segments = s);
  const NET = /Failed to load resource/;

  async function ready(page: Page) {
    await page.waitForSelector('#fullui-assist', { state: 'attached' });
    await page.waitForTimeout(150);
  }

  it('shows Skip Intro only inside the segment and a click sets currentTime to the segment end (the only native write)', async () => {
    const page = await open({ hash: '/video', setup: withSegments(INTRO) });
    await ready(page);
    const before = await nativeSnap(page);
    await tickAt(page, 1);
    expect(await skip(page).isVisible()).toBe(false);
    await tickAt(page, 20);
    await skip(page).waitFor({ state: 'visible' });
    expect(await skip(page).textContent()).toBe('Skip Intro');
    expect(await nativeSnap(page)).toBe(before); // no native node touched
    expect((await player(page)).writes).toEqual([]); // showing a button writes nothing
    await skip(page).click();
    const after = await player(page);
    expect(after.writes).toEqual([70]);
    expect(after.paused).toBe(false);
    await tickAt(page, 80);
    expect(await skip(page).isVisible()).toBe(false);
    // the request used the real Jellyfin route and the ApiClient token
    const call = mock.coreCalls.find((c) => c.path.startsWith('/MediaSegments/'))!;
    expect(call.path).toBe(`/MediaSegments/${G('s1')}`);
    expect(call.auth).toBe('MediaBrowser Token="tok"');
    expect(await nativeSnap(page)).toBe(before);
    noConsoleErrors();
  });

  it('labels Recap and Credits segments', async () => {
    const page = await open({ hash: '/video', setup: withSegments({ Type: 'Recap', StartTicks: 0, EndTicks: ticks(30) }, OUTRO) });
    await ready(page);
    await tickAt(page, 5);
    await skip(page).waitFor({ state: 'visible' });
    expect(await skip(page).textContent()).toBe('Skip Recap');
    await tickAt(page, 1320);
    await page.waitForFunction(() => document.querySelector('#fullui-assist .fui-assist-skip')!.textContent === 'Skip Credits');
  });

  it('next episode: countdown card, Play now clicks the native next control, Cancel keeps it away', async () => {
    const page = await open({ hash: '/video', setup: withSegments(OUTRO) });
    await ready(page);
    await tickAt(page, 1000);
    expect(await next(page).isVisible()).toBe(false);
    await tickAt(page, 1310);
    await next(page).waitFor({ state: 'visible' });
    expect(await page.locator('.fui-assist-next-text').textContent()).toBe('Next episode in 10 seconds');
    await tickAt(page, 1315);
    await page.waitForFunction(() => document.querySelector('.fui-assist-next-text')!.textContent === 'Next episode in 5 seconds');
    expect(await page.locator('.fui-assist-playnow').textContent()).toBe('Play now');
    expect(await page.locator('.fui-assist-cancel').textContent()).toBe('Cancel');
    await page.click('.fui-assist-playnow');
    expect((await player(page)).nextClicks).toBe(1);
    expect((await player(page)).writes).toEqual([]);
    // Cancel
    const page2 = await open({ hash: '/video', setup: withSegments(OUTRO) });
    await ready(page2);
    await tickAt(page2, 1310);
    await next(page2).waitFor({ state: 'visible' });
    await page2.click('.fui-assist-cancel');
    await tickAt(page2, 1330);
    await tickAt(page2, 1340);
    expect(await next(page2).isVisible()).toBe(false);
    expect((await player(page2)).nextClicks).toBe(0);
  });

  it('the countdown presses the native next control exactly once when it reaches zero', async () => {
    const page = await open({ hash: '/video', setup: withSegments(OUTRO) });
    await ready(page);
    await tickAt(page, 1380); // 20 s left => 10 s countdown... starts here
    await next(page).waitFor({ state: 'visible' });
    await tickAt(page, 1391);
    await tickAt(page, 1392);
    await tickAt(page, 1393);
    expect((await player(page)).nextClicks).toBe(1);
  });

  it('no native next control (last episode) means no countdown card at all', async () => {
    const page = await open({ hash: '/video', setup: withSegments(OUTRO) });
    await ready(page);
    await page.evaluate(() => (document.getElementById('nativeNext')!.className = 'btnNextTrack hide'));
    await tickAt(page, 1390);
    expect(await next(page).isVisible()).toBe(false);
    expect(await skip(page).isVisible()).toBe(true); // credits can still be skipped
    // and the native up-next dialog being on screen also keeps ours away
    await page.evaluate(() => {
      document.getElementById('nativeNext')!.className = 'btnNextTrack';
      const c = document.querySelector('.upNextContainer')!;
      c.className = 'upNextContainer';
      c.appendChild(document.createElement('div'));
    });
    await tickAt(page, 1392);
    expect(await next(page).isVisible()).toBe(false);
  });

  it('stays out of the way when the native player shows its own skip button', async () => {
    const page = await open({ hash: '/video', setup: withSegments(INTRO, { Type: 'Recap', StartTicks: ticks(100), EndTicks: ticks(160) }) });
    await ready(page);
    await page.evaluate(() => (window as any).__player.nativeSkip(true));
    await tickAt(page, 20);
    expect(await skip(page).isVisible()).toBe(false);
    // the native button times out (8 s) but ours must not pop up for that same segment
    await page.evaluate(() => (window as any).__player.nativeSkip(false));
    await tickAt(page, 30);
    expect(await skip(page).isVisible()).toBe(false);
    // a later segment the native player did not offer: ours may show
    await tickAt(page, 110);
    await skip(page).waitFor({ state: 'visible' });
    expect(await skip(page).textContent()).toBe('Skip Recap');
  });

  it('is invisible to the page: fixed, click-through except its own buttons, below the native controls', async () => {
    const page = await open({ hash: '/video', setup: withSegments(INTRO, OUTRO) });
    await ready(page);
    await tickAt(page, 20);
    await skip(page).waitFor({ state: 'visible' });
    await tickAt(page, 1310);
    await next(page).waitFor({ state: 'visible' });
    const css = await page.evaluate(() => {
      const o = document.getElementById('fullui-assist')!;
      const cs = getComputedStyle(o);
      const b = getComputedStyle(o.querySelector('.fui-assist-skip')!);
      // the countdown card's padding is not a button: events must reach whatever is underneath
      const r = o.querySelector('.fui-assist-next')!.getBoundingClientRect();
      const hit = document.elementFromPoint(r.left + 2, r.top + 2);
      return { position: cs.position, pe: cs.pointerEvents, btnPe: b.pointerEvents, z: Number(cs.zIndex), hitInside: !!hit && !!hit.closest('#fullui-assist'), role: o.getAttribute('role') };
    });
    expect(css.position).toBe('fixed');
    expect(css.pe).toBe('none');
    expect(css.btnPe).toBe('auto');
    expect(css.z).toBeLessThanOrEqual(1);
    expect(css.hitInside).toBe(false);
    expect(css.role).toBe('region');
  });

  it('with prefers-reduced-motion the overlay has no transitions or animations', async () => {
    const page = await open({ hash: '/video', setup: withSegments(INTRO), reducedMotion: true });
    await ready(page);
    await tickAt(page, 20);
    await skip(page).waitFor({ state: 'visible' });
    expect(await skip(page).evaluate((e) => getComputedStyle(e).transitionDuration)).toMatch(/^0s$/);
    await skip(page).click();
    expect((await player(page)).writes).toEqual([70]);
  });

  describe('fault injection: playback is never affected', () => {
    it('no <video> element: nothing is created, nothing throws', async () => {
      const page = await open({ hash: '/video?novideo=1' });
      await page.waitForTimeout(1500);
      expect(await overlay(page).count()).toBe(0);
      noConsoleErrors();
    });

    for (const mode of ['404', '500', 'garbage', 'malformed'] as const) {
      it(`segments ${mode}: no button, native untouched, no uncaught errors`, async () => {
        const page = await open({ hash: '/video', setup: (m) => (m.segmentsMode = mode), allowErrors: NET });
        await ready(page);
        const before = await nativeSnap(page);
        await tickAt(page, 20);
        await tickAt(page, 40);
        expect(await skip(page).isVisible()).toBe(false);
        expect(await next(page).isVisible()).toBe(false);
        expect(await nativeSnap(page)).toBe(before);
        expect((await player(page)).writes).toEqual([]);
        expect(mock.coreCalls.length).toBeGreaterThan(0); // it did ask
        noConsoleErrors(NET);
      });
    }

    it('a throwing handler switches the assist off after 3 errors with one warning; the native player is untouched', async () => {
      const warns: string[] = [];
      const page = await open({ hash: '/video', setup: withSegments(INTRO), allowErrors: /native getter exploded/ });
      page.on('console', (m) => {
        if (m.type() === 'warning') warns.push(m.text());
      });
      await ready(page);
      const before = await nativeSnap(page);
      await page.evaluate(() => ((window as any).__player.throwOnRead = true)); // only OUR reads explode
      for (let i = 0; i < 5; i++) await tickAt(page, 20);
      await page.waitForFunction(() => sessionStorage.getItem('fullui-assist-off') === '1');
      expect(await overlay(page).count()).toBe(0);
      expect(warns.filter((w) => w.includes('Player assist turned itself off'))).toHaveLength(1);
      await page.evaluate(() => ((window as any).__player.throwOnRead = false));
      const p = await player(page);
      expect(p.writes).toEqual([]);
      expect(p.paused).toBe(false);
      expect(await nativeSnap(page)).toBe(before);
      // stays off for the whole session, also after leaving and re-entering the player
      await page.evaluate(() => (location.hash = '#/home'));
      await page.waitForSelector('.fui-hero');
      await page.evaluate(() => (location.hash = '#/video'));
      await page.waitForTimeout(1200);
      expect(await overlay(page).count()).toBe(0);
      expect(errors.filter((e) => !/native getter exploded/.test(e))).toEqual([]);
    });

    it('leaving the player mid-playback removes the overlay; coming back re-attaches', async () => {
      const page = await open({ hash: '/video', setup: withSegments(INTRO) });
      await ready(page);
      await tickAt(page, 20);
      await skip(page).waitFor({ state: 'visible' });
      await page.evaluate(() => (location.hash = '#/home'));
      await page.waitForSelector('.fui-hero');
      expect(await overlay(page).count()).toBe(0);
      await page.evaluate(() => (location.hash = '#/video'));
      await ready(page);
      await tickAt(page, 25);
      await skip(page).waitFor({ state: 'visible' });
      noConsoleErrors();
    });

    it('is removed when the video ends and does not run on other native pages', async () => {
      const page = await open({ hash: '/video', setup: withSegments(INTRO) });
      await ready(page);
      await page.evaluate(() => (window as any).__player.end());
      expect(await overlay(page).count()).toBe(0);
      await page.evaluate(() => (location.hash = '#/dashboard'));
      await page.waitForTimeout(1800);
      expect(await overlay(page).count()).toBe(0);
      await page.evaluate(() => (location.hash = `#/details?id=${'0'.repeat(32)}`));
      await page.waitForTimeout(700);
      expect(await overlay(page).count()).toBe(0);
      noConsoleErrors();
    });

    it('the admin kill switch (Status.playerAssistEnabled:false) means no overlay and no segment requests', async () => {
      const page = await open({ hash: '/video', setup: (m) => ((m.statusExtra = { playerAssistEnabled: false }), withSegments(INTRO)(m)) });
      await page.waitForTimeout(1500);
      expect(await overlay(page).count()).toBe(0);
      expect(mock.coreCalls).toEqual([]);
    });

    it('signed out: no overlay and no requests', async () => {
      const page = await open({ hash: '/video', signedOut: true });
      await page.waitForTimeout(1200);
      expect(await overlay(page).count()).toBe(0);
      expect(mock.coreCalls).toEqual([]);
      expect(mock.calls).toEqual([]);
    });

    it('HLS (blob: URL): finds the playing item through the Sessions API for this device', async () => {
      const page = await open({ hash: '/home', setup: withSegments(INTRO) });
      await homeReady(page);
      await page.evaluate(() => {
        (window as any).__player.src = 'blob:http://example/1234';
        location.hash = '#/video';
      });
      await ready(page);
      await tickAt(page, 20);
      await skip(page).waitFor({ state: 'visible' });
      const paths = mock.coreCalls.map((c) => c.path);
      expect(paths.filter((x) => x.startsWith('/Sessions'))).toEqual(['/Sessions?DeviceId=dev-1']); // asked once, reused for the audio button
      expect(paths).toContain(`/MediaSegments/${G('s1')}`);
      expect(paths.some((x) => new RegExp(`^/Users/[^/]+/Items/${G('s1')}$`).test(x))).toBe(true); // audio tracks
      expect(paths).toHaveLength(3);
    });

    it('a different episode in the same <video>: segments are fetched again, old ones are dropped', async () => {
      const page = await open({ hash: '/video', setup: withSegments(INTRO) });
      await ready(page);
      await tickAt(page, 20);
      await skip(page).waitFor({ state: 'visible' });
      mock.segments = [];
      await page.evaluate((id) => {
        const P = (window as any).__player;
        P.src = location.origin + '/Videos/' + id + '/stream.mp4';
        P.duration = 1500;
      }, G('s2'));
      await tickAt(page, 20); // new key: reset
      expect(await skip(page).isVisible()).toBe(false);
      await page.waitForTimeout(300);
      await tickAt(page, 21);
      expect(await skip(page).isVisible()).toBe(false); // the new episode has no segments
      expect(mock.coreCalls.filter((c) => c.path.startsWith('/MediaSegments/')).map((c) => c.path)).toEqual([`/MediaSegments/${G('s1')}`, `/MediaSegments/${G('s2')}`]);
    });
  });
});

describe('i18n in the browser', () => {
  it('follows the language jellyfin-web set on <html> (es)', async () => {
    const page = await open({ lang: 'es-MX' });
    await homeReady(page);
    expect(await page.locator('.fui-tab').allTextContents()).toEqual(['Inicio', 'Series', 'Películas', 'Mi MowFlix']);
    expect(await page.locator('.fui-hero-play').textContent()).toBe('Reproducir');
    expect(await page.locator('.fui-classic').textContent()).toBe('Usar la vista clásica');
    expect(await page.locator('.fui-hero-more').textContent()).toBe('Más información');
    expect(await page.locator('[data-row-id="comingsoon"] .fui-ribbon').first().textContent()).toMatch(/mar/i); // Intl month name, not "Mar 5, 2027"
    expect(await page.locator('[data-row-id="comingsoon"] .fui-ribbon').first().textContent()).not.toBe('Mar 5, 2027');
    await page.click('.fui-bell');
    await page.waitForSelector('.fui-note');
    expect(await page.locator('.fui-note-time').first().textContent()).not.toMatch(/ago/);
    expect(await page.getAttribute('.fui-hero-pause', 'aria-label')).toBe('Pausar el tráiler');
    noConsoleErrors();
  });

  it('failure states are translated too, with Try again', async () => {
    const page = await open({ lang: 'fr', hash: '/home?fui=search&q=zz', setup: (m) => (m.failSearch = true) });
    await page.waitForSelector('.fui-search-status .fui-retry');
    expect(await page.locator('.fui-search-status').textContent()).toContain('La recherche ne fonctionne pas pour le moment');
    expect(await page.locator('.fui-retry').textContent()).toBe('Réessayer');
    const page2 = await open({ lang: 'de', setup: (m) => (m.failHome = true) });
    await page2.waitForSelector('#fullui-banner:not(.fui-hidden) button');
    expect(await page2.locator('#fullui-banner').textContent()).toContain('Die neue Startseite konnte gerade nicht geladen werden');
    expect(await page2.locator('#fullui-banner button').textContent()).toBe('Erneut versuchen');
  });

  it('an unsupported language falls back to English', async () => {
    const page = await open({ lang: 'zz' });
    await homeReady(page);
    expect(await page.locator('.fui-tab').allTextContents()).toEqual(['Home', 'Shows', 'Movies', 'My MowFlix']);
  });
});

describe('TMDB attribution', () => {
  it('shows the sentence under Coming Soon cards; adds an inline (not hotlinked) logo when Status asks for it', async () => {
    const hosts = new Set<string>();
    const page = await open({ setup: (m) => (m.statusExtra = { tmdbAttribution: true }) });
    page.on('request', (r) => hosts.add(new URL(r.url()).host));
    await page.reload();
    await homeReady(page);
    const f = page.locator('[data-row-id="comingsoon"] .fui-tmdb');
    expect(await f.textContent()).toContain('This product uses the TMDB API but is not endorsed or certified by TMDB.');
    expect(await f.locator('svg.fui-tmdb-logo').count()).toBe(1);
    expect(await f.locator('img').count()).toBe(0);
    await page.waitForTimeout(300);
    expect([...hosts].filter((h) => /themoviedb|tmdb/.test(h) && h !== 'image.tmdb.org')).toEqual([]);
    const page2 = await open();
    await homeReady(page2);
    const f2 = page2.locator('[data-row-id="comingsoon"] .fui-tmdb');
    expect(await f2.textContent()).toContain('This product uses the TMDB API');
    expect(await f2.locator('svg').count()).toBe(0);
    expect(await page2.locator('.fui-tmdb').count()).toBe(1); // only under Coming Soon
  });

  it('is also shown on the Explore all grid of a Coming Soon row and on I Want This', async () => {
    const page = await open({ hash: '/home?fui=row&q=comingsoon' });
    await page.waitForSelector('.fui-page-row .fui-tmdb');
    expect(await page.locator('.fui-page-row .fui-card').count()).toBe(2);
    const page2 = await open({ hash: '/home?fui=myserver', setup: (m) => m.votes.set(501, 1) });
    await page2.waitForSelector('.fui-page-myserver .fui-tmdb');
  });
});

describe('search upgrades (client-only)', () => {
  const gotoSearch = async (page: Page) => {
    await homeReady(page);
    await page.click('.fui-nav-search');
    await page.waitForSelector('.fui-search-input');
  };

  it('remembers recent searches per user (max 8), lets you remove and clear them, never shows another user\'s', async () => {
    const page = await open();
    await gotoSearch(page);
    expect(await page.locator('.fui-qchip-q').count()).toBe(0);
    await page.fill('.fui-search-input', 'dune');
    await page.keyboard.press('Enter');
    await page.waitForSelector('.fui-search-results .fui-card');
    await page.fill('.fui-search-input', 'second');
    await page.keyboard.press('Enter');
    await page.waitForSelector('.fui-search-results .fui-card');
    await page.waitForTimeout(150);
    // back to the empty search: the terms are offered again, newest first
    await page.fill('.fui-search-input', '');
    await page.keyboard.press('Enter');
    await page.waitForSelector('.fui-qchip-q');
    expect(await page.locator('.fui-qchip-q').allTextContents()).toEqual(['second', 'dune']);
    expect(await page.evaluate(() => Object.keys(localStorage).filter((k) => k.startsWith('fullui-recent')))).toEqual([`fullui-recent:${G('u1')}`]);
    expect(await page.evaluate(() => JSON.stringify(localStorage).includes('tok'))).toBe(false); // no token in storage
    await page.click('.fui-qchip-q');
    await page.waitForSelector('.fui-search-results .fui-card');
    // a different user on the same browser sees nothing
    await page.evaluate(() => ((window as any).__token = 'tok2'));
    await page.evaluate(() => document.dispatchEvent(new CustomEvent('viewshow', { bubbles: true })));
    await page.waitForTimeout(300);
    // the page was rebuilt for the new user (and re-ran the URL's query as that user); u1's list must not leak
    await page.fill('.fui-search-input', '');
    await page.keyboard.press('Enter');
    await page.waitForTimeout(300);
    expect(await page.locator('.fui-qchip-q').allTextContents()).toEqual(['second']); // only u2's own search
    expect(await page.evaluate(() => JSON.parse(localStorage.getItem('fullui-recent:' + (window as any).__users.tok2.id) || '[]'))).toEqual(['second']);
    // back to the first user: remove, then clear
    await page.evaluate(() => ((window as any).__token = 'tok'));
    await page.evaluate(() => document.dispatchEvent(new CustomEvent('viewshow', { bubbles: true })));
    await page.waitForTimeout(300);
    for (const q of ['hero', 'third', 'show one', 'show two', 'show three', 'continue', 'dune', 'movie']) {
      await page.fill('.fui-search-input', q);
      await page.keyboard.press('Enter');
      await page.waitForSelector('.fui-search-results .fui-card');
      await page.waitForTimeout(150);
    }
    await page.fill('.fui-search-input', '');
    await page.keyboard.press('Enter');
    await page.waitForSelector('.fui-qchip-q');
    expect(await page.locator('.fui-qchip-q').count()).toBe(8); // 9 searches in total, the oldest dropped
    await page.click('.fui-recent-clear');
    expect(await page.locator('.fui-qchip-q').count()).toBe(0);
    expect(await page.evaluate((k) => localStorage.getItem(k), `fullui-recent:${G('u1')}`)).toBeNull();
  });

  it('"Try:" genre chips come from the cached Home rows and filter locally (no Search request)', async () => {
    const page = await open();
    await gotoSearch(page);
    const chips = await page.locator('.fui-qchip-try').allTextContents();
    expect(chips).toEqual(['Drama', 'Sci-Fi']);
    await page.locator('.fui-qchip-try', { hasText: 'Sci-Fi' }).click();
    await page.waitForSelector('.fui-search-results .fui-card');
    expect(await page.locator('.fui-group-title').textContent()).toBe('Sci-Fi');
    expect(await page.locator('.fui-search-results .fui-card').count()).toBeGreaterThan(3);
    expect(mock.calls.filter((c) => c.path.startsWith('Search'))).toEqual([]);
    noConsoleErrors();
  });

  it('no results: friendly text and a "You might like" row from cached Home rows', async () => {
    const page = await open();
    await gotoSearch(page);
    await page.fill('.fui-search-input', 'zzzzz');
    await page.waitForSelector('.fui-search-results .fui-row');
    expect(await page.locator('.fui-search-status').textContent()).toContain('No results for "zzzzz".');
    expect(await page.locator('.fui-search-results .fui-row-title').textContent()).toBe('You might like');
    expect(await page.locator('.fui-search-results .fui-card').count()).toBeGreaterThan(2);
    // nothing was remembered for a search without results
    expect(await page.evaluate(() => Object.keys(localStorage).filter((k) => k.startsWith('fullui-recent')))).toEqual([]);
    noConsoleErrors();
  });

  it('renders server-driven groups when the response has them, and then mentions people in the placeholder', async () => {
    const page = await open({
      setup: (m) =>
        (m.searchGroups = [
          { type: 'people', label: 'Cast & crew', items: [{ ...(m.home().rows[1].items[0] as object) }] },
          { type: 'genres', items: [] },
          { type: 'titles', items: [{ ...(m.home().rows[1].items[1] as object) }] },
        ]),
    });
    await gotoSearch(page);
    expect(await page.getAttribute('.fui-search-input', 'placeholder')).not.toMatch(/person|actor|people/i);
    await page.fill('.fui-search-input', 'second');
    await page.waitForSelector('.fui-group-title');
    expect(await page.locator('.fui-group-title').allTextContents()).toEqual(['Cast & crew', 'Titles']);
    expect(await page.getAttribute('.fui-search-input', 'placeholder')).toMatch(/person/);
    noConsoleErrors();
  });

  it('without groups the response is rendered flat and the placeholder never promises people or genres', async () => {
    const page = await open();
    await gotoSearch(page);
    await page.fill('.fui-search-input', 'second');
    await page.waitForSelector('.fui-search-results .fui-card');
    expect(await page.locator('.fui-group-title').count()).toBe(0);
    expect(await page.getAttribute('.fui-search-input', 'placeholder')).toBe('Search by title or keyword');
  });
});

describe('only known endpoints are called (new server endpoints are feature-detected, not assumed)', () => {
  it('visits every page without calling anything outside the current server contract', async () => {
    const page = await open({ setup: (m) => (m.extraRows = 2) });
    await homeReady(page);
    await page.click('.fui-nav-search');
    await page.fill('.fui-search-input', 'second');
    await page.waitForSelector('.fui-search-results .fui-card');
    await page.click('.fui-tab[data-kind="myserver"]');
    await page.waitForSelector('.fui-page-myserver');
    await page.waitForTimeout(500);
    const known = /^(Status|Home|MyServer|Notifications|Search\?q=.*|Rate|MyList|Vote|Notifications\/Read|Item\/.*|Together\/Me)$/;
    expect(mock.calls.map((c) => c.path).filter((p) => !known.test(p))).toEqual([]);
  });
});

describe('watch together: SyncPlay followers are never stuck behind FullUI', () => {
  const owning = (page: Page) =>
    page.evaluate(() => document.documentElement.classList.contains('fui-owns') && !document.getElementById('fullui-root')!.classList.contains('fui-hidden'));
  const released = (page: Page) =>
    page.waitForFunction(
      () => !document.documentElement.classList.contains('fui-owns') && document.getElementById('fullui-root')!.classList.contains('fui-hidden'),
      undefined,
      { timeout: 1000 },
    );
  type SP = { __syncPlay: { start(o?: object): void; stop(o?: object): void } };

  it('steps aside when the leader starts a movie (pushState to #/video, with viewshow)', async () => {
    const page = await open();
    await homeReady(page);
    await page.evaluate(() => (window as unknown as SP).__syncPlay.start());
    await released(page);
    await page.waitForFunction(() => location.hash === '#/video' && !document.getElementById('nativeVideo')!.hidden);
    noConsoleErrors();
  });

  it('steps aside even when no hashchange and no viewshow ever fire', async () => {
    const page = await open();
    await homeReady(page);
    await page.evaluate(() => (window as unknown as SP).__syncPlay.start({ viewshow: false }));
    await released(page);
    noConsoleErrors();
  });

  it('steps aside when the player appears but the URL stays on #/home (autoplay blocked)', async () => {
    const page = await open();
    await homeReady(page);
    await page.evaluate(() => (window as unknown as SP).__syncPlay.start({ navigate: false }));
    await released(page);
    expect(await page.evaluate(() => location.hash)).toBe('#/home');
    // the native player is visible, not covered by us
    const top = await page.evaluate(() => {
      const el = document.elementFromPoint(innerWidth / 2, innerHeight / 2);
      return el?.closest('.videoPlayerContainer') ? 'player' : el?.closest('#fullui-root') ? 'fullui' : 'other';
    });
    expect(top).toBe('player');
    noConsoleErrors();
  });

  it('does not take the screen back on a home viewshow while the player is up', async () => {
    const page = await open();
    await homeReady(page);
    await page.evaluate(() => (window as unknown as SP).__syncPlay.start({ navigate: false }));
    await released(page);
    await page.evaluate(() => document.dispatchEvent(new CustomEvent('viewshow', { bubbles: true })));
    await page.waitForTimeout(700);
    expect(await owning(page)).toBe(false);
  });

  it('listens to SyncPlay websocket messages through jellyfin-web\'s Events bus', async () => {
    const page = await open();
    await homeReady(page);
    const subscribed = await page.evaluate(
      () => ((window.ApiClient as unknown as { __cb?: Record<string, unknown[]> }).__cb?.message ?? []).length,
    );
    expect(subscribed).toBeGreaterThan(0);
  });

  it('leaves arrow keys and Back to the native player', async () => {
    const page = await open();
    await homeReady(page);
    await page.evaluate(() => (window as unknown as SP).__syncPlay.start({ navigate: false }));
    await released(page);
    await page.evaluate(() => {
      (window as unknown as { __keys: string[] }).__keys = [];
      document.addEventListener('keydown', (e) => (window as unknown as { __keys: string[] }).__keys.push(e.key + (e.defaultPrevented ? ':blocked' : '')));
    });
    await page.keyboard.press('ArrowRight');
    await page.keyboard.press('Escape');
    expect(await page.evaluate(() => (window as unknown as { __keys: string[] }).__keys)).toEqual(['ArrowRight', 'Escape']);
    expect(await page.evaluate(() => location.hash)).toBe('#/home');
  });

  it('takes the screen back once playback ends and jellyfin returns home', async () => {
    const page = await open();
    await homeReady(page);
    await page.evaluate(() => (window as unknown as SP).__syncPlay.start());
    await released(page);
    await page.waitForFunction(() => location.hash === '#/video'); // the player route has opened
    await page.evaluate(() => (window as unknown as SP).__syncPlay.stop({ viewshow: false }));
    await page.waitForFunction(() => document.documentElement.classList.contains('fui-owns'), undefined, { timeout: 1500 });
    await homeReady(page);
    noConsoleErrors();
  });

  it('CSS backstop: the overlay is hidden whenever a player container exists, even if the script missed it', async () => {
    const page = await open();
    await homeReady(page);
    const display = await page.evaluate(() => {
      const c = document.createElement('div');
      c.className = 'videoPlayerContainer';
      document.body.insertBefore(c, document.body.firstChild);
      // read synchronously, before any MutationObserver / timer of ours can run
      const d = getComputedStyle(document.getElementById('fullui-root')!).display;
      const pages = getComputedStyle(document.querySelector('.mainAnimatedPages')!).display;
      return { d, pages };
    });
    expect(display.d).toBe('none');
    expect(display.pages).not.toBe('none');
  });
});

describe('audio track button in the native player bar', () => {
  const TWO = [
    { Index: 1, DisplayTitle: 'English - AAC - Stereo', IsDefault: true },
    { Index: 2, DisplayTitle: 'Japanese - AAC - 5.1' },
  ];
  const ourBtn = (page: Page) => page.locator('.videoOsdBottom .buttons .fui-osd-audio');
  const menu = (page: Page) => page.locator('#fullui-audio-menu');
  const NET = /Failed to load resource/;

  it('adds an audio button to the bar when jellyfin hides its own, and switching restarts via the details page with that track', async () => {
    const page = await open({ hash: '/video', setup: (m) => { m.audioStreams = TWO; m.audioIndex = 1; } });
    await ourBtn(page).waitFor({ state: 'visible', timeout: 3000 });
    await ourBtn(page).click();
    await menu(page).waitFor({ state: 'visible' });
    const items = await menu(page).locator('.fui-audio-item').evaluateAll((els) => els.map((e) => [e.textContent, e.getAttribute('aria-checked')]));
    expect(items).toEqual([
      ['English - AAC - Stereo', 'true'],
      ['Japanese - AAC - 5.1', 'false'],
    ]);
    await menu(page).locator('.fui-audio-item', { hasText: 'Japanese' }).click();
    await page.waitForFunction(() => location.hash.startsWith('#/details?id='));
    await page.waitForFunction(() => (window as unknown as { __played?: number }).__played === 1, undefined, { timeout: 7000 });
    expect(await page.evaluate(() => (window as unknown as { __playedAudio?: string }).__playedAudio)).toBe('2');
    noConsoleErrors(NET);
  });

  it('stays out of the way when jellyfin shows its own audio button', async () => {
    const page = await open({ hash: '/video', setup: (m) => { m.audioStreams = TWO; m.nativeAudioButton = true; } });
    await page.waitForSelector('#fullui-assist', { state: 'attached' });
    await page.waitForTimeout(1200);
    expect(await ourBtn(page).count()).toBe(0);
  });

  it('with a single track the menu just says so, and picking it does nothing', async () => {
    const page = await open({ hash: '/video', setup: (m) => { m.audioStreams = [TWO[0]]; } });
    await ourBtn(page).waitFor({ state: 'visible', timeout: 3000 });
    await ourBtn(page).click();
    await expect(menu(page).locator('.fui-audio-note').textContent()).resolves.toBe('This video has one audio track.');
    await menu(page).locator('.fui-audio-item').click();
    await page.waitForTimeout(400);
    expect(await page.evaluate(() => location.hash)).toBe('#/video');
    expect(await menu(page).count()).toBe(0);
  });

  it('no button when the item lookup fails, and Escape closes the menu', async () => {
    const page = await open({ hash: '/video', setup: (m) => { m.audioStreams = null; } }); // item lookup -> 404
    await page.waitForSelector('#fullui-assist', { state: 'attached' });
    await page.waitForTimeout(1200);
    expect(await ourBtn(page).count()).toBe(0);
    noConsoleErrors(NET);
  });

  it('Escape closes the open menu and returns focus to the button', async () => {
    const page = await open({ hash: '/video', setup: (m) => { m.audioStreams = TWO; } });
    await ourBtn(page).waitFor({ state: 'visible', timeout: 3000 });
    await ourBtn(page).click();
    await menu(page).waitFor({ state: 'visible' });
    await page.keyboard.press('Escape');
    expect(await menu(page).count()).toBe(0);
    expect(await page.evaluate(() => document.activeElement?.classList.contains('fui-osd-audio'))).toBe(true);
  });
});

/** A fresh mock with these tokens in one SyncPlay group (leader first); pages are then opened with openAs(). */
async function party(o: PartyOpts = {}): Promise<void> {
  await ctx?.close();
  ctx = null;
  mock.reset();
  errors = [];
  mock.joinParty(o);
}

describe('watch party: party detection, chip and placeholders', () => {
  const together = () => mock.calls.filter((c) => c.path.startsWith('Together/'));

  it('no party: one cheap Me check, no chip, no other watch-party call', async () => {
    const page = await open();
    await homeReady(page);
    await expect.poll(() => mock.callsTo('GET', 'Together/Me').length).toBeGreaterThan(0);
    expect(await page.locator('.fui-party').isVisible()).toBe(false);
    expect(together().every((c) => c.path === 'Together/Me')).toBe(true);
    noConsoleErrors();
  });

  it('an older server (404 on Me) shows no chip and makes no further watch-party calls', async () => {
    const page = await open({ setup: (m) => (m.togetherMissing = true) });
    await homeReady(page);
    await expect.poll(() => mock.callsTo('GET', 'Together/Me').length).toBe(1);
    await page.waitForTimeout(5600); // longer than the 5 s party check
    expect(together().length).toBe(1);
    expect(await page.locator('.fui-party').isVisible()).toBe(false);
    noConsoleErrors(/404/);
  });

  it('the leader sees "you\'re leading"; a follower sees who they follow, and Stop following is remembered', async () => {
    await party({ members: ['tok', 'tok2'] });
    const leader = await openAs('tok');
    await homeReady(leader);
    await leader.waitForSelector('.fui-party:not(.fui-hidden)');
    expect(await leader.locator('.fui-party-text').textContent()).toBe("Watch party · you're leading");
    expect(await leader.locator('.fui-party-btn').isVisible()).toBe(false);

    const follower = await openAs('tok2');
    await follower.waitForSelector('.fui-party:not(.fui-hidden)');
    expect(await follower.locator('.fui-party-text').textContent()).toBe('Watch party · following Sam');
    // a follower's Home is the leader's rows (Together/Home), not their own
    await follower.waitForSelector('.fui-row-title:has-text("Top Picks for You")');
    expect(await follower.locator('.fui-row-title:has-text("Top Picks for Alex")').count()).toBe(0);

    await follower.click('.fui-party-btn:has-text("Stop following")');
    await follower.waitForSelector('.fui-row-title:has-text("Top Picks for Alex")');
    expect(await follower.locator('.fui-party-text').textContent()).toBe('Watch party · Sam is leading');
    // remembered per user per group: a reload keeps it
    await follower.reload();
    await follower.waitForSelector('.fui-party:not(.fui-hidden)');
    expect(await follower.locator('.fui-party-btn').textContent()).toBe('Follow again');
    await follower.waitForSelector('.fui-row-title:has-text("Top Picks for Alex")');
    await follower.click('.fui-party-btn:has-text("Follow again")');
    await follower.waitForSelector('.fui-row-title:has-text("Top Picks for You")');
    noConsoleErrors();
  });

  it('a placeholder card is a blank, same-size slot that is never focusable', async () => {
    await party({ members: ['tok', 'tok2'] });
    const follower = await openAs('tok2');
    await follower.waitForSelector('[data-row-id="toppicks"] .fui-card.fui-placeholder');
    const ph = follower.locator('[data-row-id="toppicks"] .fui-placeholder').first();
    expect(await ph.getAttribute('aria-hidden')).toBe('true');
    expect(await ph.locator('img, [tabindex], button, a').count()).toBe(0);
    expect((await ph.textContent())?.trim()).toBe('');
    const [a, b] = await follower.evaluate(() => {
      const row = document.querySelector('[data-row-id="toppicks"]')!;
      const real = row.querySelector('.fui-card:not(.fui-placeholder) .fui-art')!.getBoundingClientRect();
      const blank = row.querySelector('.fui-placeholder .fui-art')!.getBoundingClientRect();
      return [
        [Math.round(real.width), Math.round(real.height)],
        [Math.round(blank.width), Math.round(blank.height)],
      ];
    });
    expect(b).toEqual(a);
    // keyboard: arrows and Tab walk over it
    await follower.locator('[data-row-id="toppicks"] .fui-art[role="button"]').first().focus();
    for (let i = 0; i < 3; i++) {
      await follower.keyboard.press('ArrowRight');
      expect(await follower.evaluate(() => !!document.activeElement?.closest('.fui-placeholder'))).toBe(false);
    }
    for (let i = 0; i < 6; i++) {
      await follower.keyboard.press('Tab');
      expect(await follower.evaluate(() => !!document.activeElement?.closest('.fui-placeholder'))).toBe(false);
    }
    noConsoleErrors();
  });
});

describe('watch party: the leader shares the screen', () => {
  const DUNE = '00000006000000000000000000000001'; // the fixture's hero (first title with a backdrop and a trailer)
  const posts = (user = G('u1')) =>
    mock
      .callsTo('POST', 'Together/State')
      .filter((c) => c.user === user)
      .map((c) => (c.body as { state: UiState }).state);
  const last = () => posts().slice(-1)[0];

  it('shares route, scroll anchor, row scroll, expanded card and hero state, only when something changed', async () => {
    await party({ members: ['tok', 'tok2'] });
    const leader = await openAs('tok');
    await homeReady(leader);
    // one full snapshot as soon as we lead
    await expect.poll(() => posts().length).toBeGreaterThan(0);
    expect(posts()[0].route).toEqual({ kind: 'home' });
    expect(posts()[0].scroll).toEqual({ y: 0 });
    expect(typeof posts()[0].at).toBe('number');
    await expect.poll(() => last().hero?.state, { timeout: 4000 }).toBe('playing');
    expect(last().hero?.muted).toBe(true);
    expect(last().hero?.id).toBe(DUNE);

    // expanded card (hover, the normal way)
    await card(leader, DUNE).hover();
    await expect.poll(() => last().expanded).toEqual({ rowId: 'toppicks', itemId: DUNE });
    await leader.mouse.move(5, 300);
    await expect.poll(() => last().expanded).toBe(null);

    // page scroll as a row anchor + fraction, and a fraction of the scroll range
    await leader.evaluate(() => (document.getElementById('fullui-root')!.scrollTop = 900));
    await expect.poll(() => last().scroll?.rowId).toBeTruthy();
    const sc = last().scroll!;
    expect(typeof sc.frac).toBe('number');
    expect(sc.y).toBeGreaterThan(0);
    expect(sc.y).toBeLessThan(1);

    // a row's horizontal scroll as the first visible card + fraction
    await leader.evaluate(() => {
      const s = document.querySelector<HTMLElement>('[data-row-id="toppicks"] .fui-strip')!;
      s.scrollLeft = 700;
    });
    await expect.poll(() => last().rows?.toppicks?.index).toBeGreaterThan(0);
    expect(last().rows!.toppicks.frac).toBeGreaterThanOrEqual(0);
    expect(last().rows!.toppicks.frac).toBeLessThan(1);
    expect(last().rows!['top10-movies']).toBeUndefined(); // rows at their start are not listed

    // coalesced: a continuous 1 s scroll sends at most ~10 updates a second
    await leader.waitForTimeout(400);
    const before = posts().length;
    await leader.evaluate(
      () =>
        new Promise<void>((done) => {
          const r = document.getElementById('fullui-root')!;
          const t0 = performance.now();
          const step = () => {
            r.scrollTop += 6;
            if (performance.now() - t0 < 1000) requestAnimationFrame(step);
            else done();
          };
          requestAnimationFrame(step);
        }),
    );
    await leader.waitForTimeout(250);
    const during = posts().length - before;
    expect(during).toBeGreaterThan(2);
    expect(during).toBeLessThanOrEqual(13);

    // idle: nothing changes, nothing is sent
    await leader.waitForTimeout(1500);
    const idle = posts().length;
    await leader.waitForTimeout(1500);
    expect(posts().length).toBe(idle);
    noConsoleErrors();
  });

  it('on a native page only the route is shared, and never the player route', async () => {
    await party({ members: ['tok', 'tok2'] });
    const leader = await openAs('tok');
    await homeReady(leader);
    await expect.poll(() => posts().length).toBeGreaterThan(0);
    await leader.evaluate((id) => (location.hash = '#/details?id=' + id), DUNE);
    await expect.poll(() => last().route).toEqual({ kind: 'native', hash: '#/details?id=' + DUNE });
    expect(last().scroll).toBe(null);
    expect(last().expanded).toBe(null);
    await leader.evaluate(() => (window as unknown as { __syncPlay: { start(): void } }).__syncPlay.start());
    await leader.waitForFunction(() => location.hash === '#/video');
    await expect.poll(() => last().route).toEqual({ kind: 'native' });
    expect(posts().every((s) => !JSON.stringify(s).includes('#/video'))).toBe(true);
    noConsoleErrors();
  });

  it('a follower never sends; a leader who is no longer the leader (403) stops and re-checks', async () => {
    await party({ members: ['tok', 'tok2'] });
    const leader = await openAs('tok');
    await homeReady(leader);
    const follower = await openAs('tok2');
    await follower.waitForSelector('.fui-party:not(.fui-hidden)');
    await expect.poll(() => posts().length).toBeGreaterThan(0);
    // the creator left and came back: Alex leads now
    mock.party!.members = ['tok2', 'tok'];
    await leader.evaluate(() => (document.getElementById('fullui-root')!.scrollTop = 500));
    await leader.waitForSelector('.fui-party-text:has-text("following Alex")', { timeout: 7000 });
    const n = posts().length;
    expect(mock.callsTo('POST', 'Together/State').some((c) => c.user === G('u1'))).toBe(true);
    await leader.evaluate(() => (document.getElementById('fullui-root')!.scrollTop = 900));
    await leader.waitForTimeout(800);
    expect(posts().length).toBe(n);
    noConsoleErrors(/403/);
  });
});

describe('watch party: opening jellyfin-web\'s own SyncPlay menu from FullUI', () => {
  type SM = { __syncMenu: { opened: number; action: string | null; pos: { left: number; top: number } | null } };
  const menu = (page: Page) => page.evaluate(() => (window as unknown as SM).__syncMenu);

  it('the Watch party button opens the native group menu above FullUI, next to the top right, and its keys work', async () => {
    const page = await open();
    await homeReady(page);
    const btn = page.locator('.fui-party-open');
    expect(await btn.isVisible()).toBe(true); // always there when signed in, also outside a party
    expect(await btn.textContent()).toBe('Watch party');
    await btn.click();
    await page.waitForSelector('.dialogContainer .actionSheet');
    const m = await menu(page);
    expect(m.opened).toBe(1);
    // positioned from the native header button (laid out invisibly for the moment), not stuck in the corner
    expect(m.pos!.left).toBeGreaterThan(1280 / 2);
    // above our overlay: the topmost element at the sheet's centre is the sheet
    const top = await page.evaluate(() => {
      const r = document.querySelector('.actionSheet')!.getBoundingClientRect();
      return !!document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2)?.closest('.actionSheet');
    });
    expect(top).toBe(true);
    // FullUI still owns the page, and the native header is not shown once the sheet is placed
    expect(await page.evaluate(() => document.documentElement.classList.contains('fui-owns'))).toBe(true);
    await page.waitForFunction(() => !document.documentElement.classList.contains('fui-syncmenu'));
    expect(await page.locator('#nativeHeader').isVisible()).toBe(false);
    // arrows reach the sheet (FullUI's D-pad handler stands aside while a native dialog is open)
    await page.keyboard.press('ArrowDown');
    expect(await page.evaluate(() => document.activeElement?.textContent)).toBe('Join Movie night');
    await page.keyboard.press('Enter');
    await expect.poll(async () => (await menu(page)).action).toBe('Join Movie night');
    await page.waitForSelector('.dialogContainer', { state: 'detached' });
    await homeReady(page);
    expect(await page.locator('.fui-tab.active').textContent()).toBe('Home');
    noConsoleErrors();
  });

  it('Escape closes the native menu, not the FullUI page', async () => {
    const page = await open({ hash: '/home?fui=movies' });
    await page.waitForSelector('.fui-page-movies');
    await page.click('.fui-party-open');
    await page.waitForSelector('.dialogContainer .actionSheet');
    await page.keyboard.press('Escape');
    await page.waitForSelector('.dialogContainer', { state: 'detached' });
    await page.waitForTimeout(300);
    expect(await page.locator('.fui-tab.active').textContent()).toBe('Movies');
    noConsoleErrors();
  });

  it('without the native button, a short message says how to get there', async () => {
    const page = await open({ setup: (m) => (m.syncButton = 'missing') });
    await homeReady(page);
    await page.click('.fui-party-open');
    await page.waitForSelector('.fui-toast:not(.fui-hidden)');
    expect(await page.locator('.fui-toast').textContent()).toBe(
      'The watch party menu is not available here. Choose "Use classic view", then the group icon at the top.',
    );
    expect(await page.locator('.dialogContainer').count()).toBe(0);
    noConsoleErrors();
  });

  it('when SyncPlay is off for the account, it says so instead of opening anything', async () => {
    const page = await open({ setup: (m) => (m.syncButton = 'hidden') });
    await homeReady(page);
    await page.click('.fui-party-open');
    await page.waitForSelector('.fui-toast:not(.fui-hidden)');
    expect(await page.locator('.fui-toast').textContent()).toContain("aren't turned on for your account");
    await page.waitForTimeout(300);
    expect((await menu(page)).opened).toBe(0);
    noConsoleErrors();
  });
});

describe('watch party: a follower receives the leader\'s screen', () => {
  const statePolls = (user = G('u2')) => mock.callsTo('GET', 'Together/State').filter((c) => c.user === user);
  const sinceOf = (c: { query?: string }) => Number(new URLSearchParams(c.query || '').get('since'));
  const scrollLeader = (p: Page, y: number) => p.evaluate((v) => (document.getElementById('fullui-root')!.scrollTop = v), y);

  it('reads the event stream with fetch() and the auth header; when it is cut, long-polls from the last seq it got', async () => {
    await party({ members: ['tok', 'tok2'] });
    const leader = await openAs('tok');
    await homeReady(leader);
    const follower = await openAs('tok2');
    await follower.waitForSelector('.fui-party:not(.fui-hidden)');
    await expect.poll(() => mock.streamsOpen).toBe(1);
    const call = mock.callsTo('GET', 'Together/Stream').find((c) => c.user === G('u2'))!;
    expect(call.auth).toBe('MediaBrowser Token="tok2"'); // a header, never a token in the URL
    expect(call.query).toBe('');
    await scrollLeader(leader, 400);
    await expect.poll(() => mock.partySeq).toBeGreaterThan(1);
    await leader.waitForTimeout(400);
    expect(statePolls()).toEqual([]); // the stream works: no long-poll at all
    const seq = mock.partySeq;
    mock.streamMode = 'close';
    mock.wake(); // the server ends the stream
    await expect.poll(() => statePolls().length).toBeGreaterThan(0);
    expect(sinceOf(statePolls()[0])).toBe(seq); // everything the stream carried was taken in
    noConsoleErrors();
  });

  it('a stream that fails (500) falls back to the long-poll, which follows every new state', async () => {
    await party({ members: ['tok', 'tok2'] });
    mock.streamMode = 'fail';
    const leader = await openAs('tok');
    await homeReady(leader);
    await expect.poll(() => mock.partySeq).toBeGreaterThan(0);
    const follower = await openAs('tok2');
    await follower.waitForSelector('.fui-party:not(.fui-hidden)');
    await expect.poll(() => statePolls().length).toBeGreaterThan(1);
    // the late joiner's first poll (since=0) is answered at once with the snapshot; the next one waits from there
    expect(sinceOf(statePolls()[0])).toBe(0);
    await expect.poll(() => sinceOf(statePolls().slice(-1)[0])).toBe(mock.partySeq);
    await scrollLeader(leader, 600);
    await expect.poll(() => mock.partySeq).toBeGreaterThan(sinceOf(statePolls().slice(-1)[0]));
    await expect.poll(() => sinceOf(statePolls().slice(-1)[0])).toBe(mock.partySeq);
    // and the screen follows through it
    await leader.click('.fui-tab[data-kind="movies"]');
    await follower.waitForSelector('.fui-tab.active[data-kind="movies"]', { timeout: 2000 });
    noConsoleErrors(/500/);
  });

  it('a stream that never sends a byte (a buffering proxy) is backed up by the long-poll within seconds', async () => {
    await party({ members: ['tok', 'tok2'] });
    mock.streamMode = 'silent';
    const leader = await openAs('tok');
    await homeReady(leader);
    const follower = await openAs('tok2');
    await follower.waitForSelector('.fui-party:not(.fui-hidden)');
    await expect.poll(() => mock.streamsOpen).toBe(1);
    await expect.poll(() => statePolls().length, { timeout: 5000 }).toBeGreaterThan(0);
    noConsoleErrors();
  });

  it('Stop following closes the channel; the leader\'s own browser never listens', async () => {
    await party({ members: ['tok', 'tok2'] });
    const leader = await openAs('tok');
    await homeReady(leader);
    const follower = await openAs('tok2');
    await expect.poll(() => mock.streamsOpen).toBe(1);
    await follower.click('.fui-party-btn:has-text("Stop following")');
    await expect.poll(() => mock.streamsOpen).toBe(0);
    const recv = () =>
      mock.calls.filter((c) => c.user === G('u2') && c.method === 'GET' && (c.path === 'Together/State' || c.path === 'Together/Stream')).length;
    const n = recv();
    await scrollLeader(leader, 500);
    await follower.waitForTimeout(800);
    expect(recv()).toBe(n);
    expect(mock.callsTo('GET', 'Together/Stream').filter((c) => c.user === G('u1'))).toEqual([]);
    expect(statePolls(G('u1'))).toEqual([]);
    noConsoleErrors();
  });
});

describe('watch party: two browsers, the follower\'s screen matches the leader\'s', () => {
  const DUNE = '00000006000000000000000000000001';
  type Anchor = { rowId: string; frac: number } | null;
  /** The page anchor as each screen sees it: the row at the top and how far into it (window-size independent). */
  const anchorOf = (p: Page, rowId: string) =>
    p.evaluate((id) => {
      const root = document.getElementById('fullui-root')!;
      const row = document.querySelector<HTMLElement>(`.fui-row[data-row-id="${id}"]`);
      if (!row) return null;
      const top = row.getBoundingClientRect().top - root.getBoundingClientRect().top + root.scrollTop;
      return { rowId: id, frac: (root.scrollTop - top) / row.offsetHeight };
    }, rowId) as Promise<Anchor>;
  /** First visible card + fraction of a row strip. */
  const stripOf = (p: Page, rowId: string) =>
    p.evaluate((id) => {
      const s = document.querySelector<HTMLElement>(`[data-row-id="${id}"] .fui-strip`)!;
      const cards = Array.from(s.children) as HTMLElement[];
      const pad = parseFloat(getComputedStyle(s).paddingLeft) || 0;
      const x = s.scrollLeft - pad;
      const lefts = cards.map((c) => c.offsetLeft - cards[0].offsetLeft);
      let i = 0;
      while (i + 1 < lefts.length && lefts[i + 1] <= x + 0.5) i++;
      return { index: i, frac: (x - lefts[i]) / (lefts[1] - lefts[0]) };
    }, rowId);
  const leaderSeq = () => mock.partySeq;
  const ms = async (since: number) => Date.now() - since;

  async function pair(o: { followerWidth?: number; followerHeight?: number } = {}) {
    await party({ members: ['tok', 'tok2'] });
    const leader = await openAs('tok');
    await homeReady(leader);
    const follower = await openAs('tok2', { width: o.followerWidth ?? 1100, height: o.followerHeight ?? 700 });
    await homeReady(follower);
    await expect.poll(() => mock.streamsOpen).toBe(1);
    return { leader, follower };
  }

  it('follows route, scroll anchor, row scroll, card expansion and the hero trailer within 500 ms', async () => {
    const { leader, follower } = await pair();

    // route: a tab change goes through FullUI's own navigation on the follower (no hashchange there)
    await follower.evaluate(() => {
      (window as unknown as { __hc: number }).__hc = 0;
      window.addEventListener('hashchange', () => (window as unknown as { __hc: number }).__hc++);
    });
    let t0 = Date.now();
    await leader.click('.fui-tab[data-kind="movies"]');
    await follower.waitForSelector('.fui-tab.active[data-kind="movies"]', { timeout: 2000 });
    await follower.waitForSelector('.fui-page-movies');
    expect(await ms(t0)).toBeLessThan(800); // includes the Movies page render on the follower
    expect(await follower.evaluate(() => (window as unknown as { __hc: number }).__hc)).toBe(0);
    await leader.click('.fui-tab[data-kind="home"]');
    await follower.waitForSelector('.fui-page-home .fui-hero');
    await homeReady(follower);

    // page scroll: the same row at the top, the same fraction of it, on a smaller window; it glides there (rAF easing)
    await follower.evaluate(() => {
      const r = document.getElementById('fullui-root')!;
      const seen: number[] = [];
      (window as unknown as { __ys: number[] }).__ys = seen;
      const t0 = performance.now();
      const tick = () => {
        seen.push(r.scrollTop);
        if (performance.now() - t0 < 1500) requestAnimationFrame(tick);
      };
      requestAnimationFrame(tick);
    });
    await leader.evaluate(() => (document.getElementById('fullui-root')!.scrollTop = 1100));
    const seq = leaderSeq();
    t0 = Date.now();
    await expect.poll(leaderSeq).toBeGreaterThan(seq);
    const want = await leader.evaluate(() => {
      const root = document.getElementById('fullui-root')!;
      const rows = Array.from(document.querySelectorAll<HTMLElement>('.fui-row[data-row-id]'));
      let pick = rows[0];
      for (const r of rows) if (r.getBoundingClientRect().top - root.getBoundingClientRect().top + root.scrollTop <= root.scrollTop + 0.5) pick = r;
      return pick.dataset.rowId!;
    });
    const lead = (await anchorOf(leader, want))!;
    await expect
      .poll(async () => Math.abs((await anchorOf(follower, want))!.frac - lead.frac), { timeout: 2000, interval: 20 })
      .toBeLessThan(0.03);
    expect(await ms(t0)).toBeLessThan(500);
    const ys = await follower.evaluate(() => (window as unknown as { __ys: number[] }).__ys);
    const end = ys[ys.length - 1];
    expect(new Set(ys.filter((y) => y > 1 && Math.abs(y - end) > 1)).size).toBeGreaterThan(2); // in-between frames: a glide, not a jump

    // a row's horizontal scroll: the same first visible card and fraction
    await leader.evaluate(() => (document.querySelector<HTMLElement>('[data-row-id="top10-movies"] .fui-strip')!.scrollLeft = 333));
    t0 = Date.now();
    const ls = await stripOf(leader, 'top10-movies');
    await expect
      .poll(async () => {
        const f = await stripOf(follower, 'top10-movies');
        return f.index === ls.index && Math.abs(f.frac - ls.frac) < 0.03;
      }, { timeout: 2000, interval: 20 })
      .toBe(true);
    expect(await ms(t0)).toBeLessThan(500);

    // back to the top; the expanded card (same id, same row) opens on the follower with its own animation
    await leader.evaluate(() => (document.getElementById('fullui-root')!.scrollTop = 0));
    await follower.waitForFunction(() => document.getElementById('fullui-root')!.scrollTop < 2);
    await card(leader, DUNE).hover();
    await leader.waitForSelector(`[data-row-id="toppicks"] .fui-card.expanded[data-id="${DUNE}"]`);
    t0 = Date.now();
    await follower.waitForSelector(`[data-row-id="toppicks"] .fui-card.expanded[data-id="${DUNE}"]`, { timeout: 2000 });
    expect(await ms(t0)).toBeLessThan(500);
    expect(await follower.locator('.fui-card.expanded').count()).toBe(1);
    await leader.mouse.move(5, 300);
    await leader.waitForSelector('.fui-card.expanded', { state: 'detached' });
    t0 = Date.now();
    await follower.waitForSelector('.fui-card.expanded', { state: 'detached', timeout: 2000 });
    expect(await ms(t0)).toBeLessThan(500);

    // hero trailer: pause, play, and the end follow the leader
    await leader.waitForSelector('.fui-hero.trailer-on');
    await follower.waitForSelector('.fui-hero.trailer-on');
    await leader.click('.fui-hero-pause');
    t0 = Date.now();
    await follower.waitForSelector('.fui-hero-pause[aria-pressed="true"]', { timeout: 2000 });
    expect(await ms(t0)).toBeLessThan(500);
    await leader.click('.fui-hero-pause');
    t0 = Date.now();
    await follower.waitForSelector('.fui-hero-pause[aria-pressed="false"]', { timeout: 2000 });
    expect(await ms(t0)).toBeLessThan(500);
    await leader.evaluate(() => {
      const yt = (window as unknown as { __yt: { players: Array<{ el: Element; dead?: boolean; emit(s: number): void }> } }).__yt;
      yt.players.filter((p) => !p.dead && p.el.closest('.fui-hero')).forEach((p) => p.emit(0));
    });
    await leader.waitForSelector('.fui-hero.trailer-ended');
    t0 = Date.now();
    await follower.waitForSelector('.fui-hero.trailer-ended', { timeout: 2000 });
    expect(await ms(t0)).toBeLessThan(500);
    noConsoleErrors();
  });

  it('the follower\'s trailer is moved to the leader\'s point when it drifts more than 2 s', async () => {
    const { leader, follower } = await pair();
    await leader.waitForSelector('.fui-hero.trailer-on');
    await follower.waitForSelector('.fui-hero.trailer-on');
    // the leader's trailer jumps ahead (e.g. it buffered less): the follower seeks to match
    await leader.evaluate(() => {
      const yt = (window as unknown as { __yt: { players: Array<{ el: Element; dead?: boolean; acc: number; since: number }> } }).__yt;
      yt.players.filter((p) => !p.dead && p.el.closest('.fui-hero')).forEach((p) => ((p.acc = 30), (p.since = Date.now())));
    });
    await expect
      .poll(() => follower.evaluate(() => (window as unknown as { __yt: { seeks: number[] } }).__yt.seeks.slice(-1)[0] ?? 0), { timeout: 5000 })
      .toBeGreaterThan(28);
    noConsoleErrors();
  });

  it('a late joiner gets the snapshot: same page, same place', async () => {
    await party({ members: ['tok', 'tok2'] });
    const leader = await openAs('tok');
    await homeReady(leader);
    await leader.click('.fui-tab[data-kind="movies"]');
    await leader.waitForSelector('.fui-page-movies .fui-row');
    await leader.evaluate(() => (document.getElementById('fullui-root')!.scrollTop = 300));
    await expect.poll(() => (mock.partyState as UiState | null)?.route?.kind).toBe('movies');
    await expect.poll(() => (mock.partyState as UiState | null)?.scroll?.rowId).toBeTruthy();
    const rowId = (mock.partyState as UiState).scroll!.rowId!;
    const follower = await openAs('tok2');
    await follower.waitForSelector('.fui-tab.active[data-kind="movies"]');
    const lead = (await anchorOf(leader, rowId))!;
    await expect.poll(async () => Math.abs(((await anchorOf(follower, rowId)) ?? { frac: 9 }).frac - lead.frac)).toBeLessThan(0.03);
    noConsoleErrors();
  });

  it('follows the leader to a native title page, and back home', async () => {
    const { leader, follower } = await pair();
    await leader.evaluate((id) => (location.hash = '#/details?id=' + id), DUNE);
    await follower.waitForFunction((id) => location.hash === '#/details?id=' + id, DUNE, { timeout: 2000 });
    await follower.locator('#nativeDetails').waitFor({ state: 'visible' });
    await leader.evaluate(() => (location.hash = '#/home'));
    await follower.waitForFunction(() => location.hash === '#/home', undefined, { timeout: 2000 });
    await homeReady(follower);
    noConsoleErrors();
  });

  it('a follower in the native player is never moved; they catch up when playback ends', async () => {
    const { leader, follower } = await pair();
    type SP = { __syncPlay: { start(o?: object): void; stop(o?: object): void } };
    await follower.evaluate(() => (window as unknown as SP).__syncPlay.start({ navigate: false }));
    await follower.waitForFunction(() => document.getElementById('fullui-root')!.classList.contains('fui-hidden'));
    await leader.click('.fui-tab[data-kind="movies"]');
    await leader.evaluate((id) => (location.hash = '#/details?id=' + id), DUNE);
    await expect.poll(() => (mock.partyState as UiState | null)?.route?.kind).toBe('native');
    await follower.waitForTimeout(800);
    expect(await follower.evaluate(() => location.hash)).toBe('#/home');
    expect(await follower.locator('.videoPlayerContainer').count()).toBe(1);
    await follower.evaluate(() => (window as unknown as SP).__syncPlay.stop());
    await follower.waitForFunction((id) => location.hash === '#/details?id=' + id, DUNE, { timeout: 3000 });
    noConsoleErrors();
  });
});

describe('watch party: replay respects the follower\'s own settings', () => {
  it('with prefers-reduced-motion the follower jumps (no glide) and plays no trailer', async () => {
    await party({ members: ['tok', 'tok2'] });
    const leader = await openAs('tok');
    await homeReady(leader);
    const follower = await openAs('tok2', { reducedMotion: true });
    await homeReady(follower);
    await expect.poll(() => mock.streamsOpen).toBe(1);
    await follower.evaluate(() => {
      const r = document.getElementById('fullui-root')!;
      const seen: number[] = [];
      (window as unknown as { __ys: number[] }).__ys = seen;
      const t0 = performance.now();
      const tick = () => {
        seen.push(r.scrollTop);
        if (performance.now() - t0 < 1200) requestAnimationFrame(tick);
      };
      requestAnimationFrame(tick);
    });
    await leader.evaluate(() => (document.getElementById('fullui-root')!.scrollTop = 1000));
    await follower.waitForFunction(() => document.getElementById('fullui-root')!.scrollTop > 100);
    await follower.waitForTimeout(1300);
    const ys = await follower.evaluate(() => (window as unknown as { __ys: number[] }).__ys);
    expect(new Set(ys).size).toBeLessThanOrEqual(2); // 0, then the target
    await leader.waitForSelector('.fui-hero.trailer-on');
    await follower.waitForTimeout(500);
    expect(await follower.locator('.fui-yt-frame').count()).toBe(0);
    noConsoleErrors();
  });
});

describe('watch party: the follower stays in control', () => {
  const DUNE = '00000006000000000000000000000001';
  async function pair() {
    await party({ members: ['tok', 'tok2'] });
    const leader = await openAs('tok');
    await homeReady(leader);
    const follower = await openAs('tok2');
    await homeReady(follower);
    await expect.poll(() => mock.streamsOpen).toBe(1);
    return { leader, follower };
  }
  const banner = (p: Page) => p.locator('.fui-party-banner');

  it('scrolling on their own pauses mirroring with a banner; Follow again jumps back to the leader\'s screen', async () => {
    const { leader, follower } = await pair();
    expect(await banner(follower).isVisible()).toBe(false);
    await follower.mouse.move(600, 500);
    await follower.mouse.wheel(0, 400);
    await banner(follower).waitFor({ state: 'visible' });
    expect(await banner(follower).textContent()).toBe("You're browsing on your ownFollow Sam again");
    // the leader moves on; the follower stays where they are
    await leader.click('.fui-tab[data-kind="shows"]');
    await expect.poll(() => (mock.partyState as UiState | null)?.route?.kind).toBe('shows');
    await follower.waitForTimeout(600);
    expect(await follower.locator('.fui-tab.active').getAttribute('data-kind')).toBe('home');
    // our own programmatic scrolls never count as input: Follow again re-applies the newest snapshot
    await follower.click('.fui-party-banner .fui-banner-btn');
    await follower.waitForSelector('.fui-tab.active[data-kind="shows"]', { timeout: 2000 });
    expect(await banner(follower).isVisible()).toBe(false);
    await leader.click('.fui-tab[data-kind="movies"]');
    await follower.waitForSelector('.fui-tab.active[data-kind="movies"]', { timeout: 2000 });
    expect(await banner(follower).isVisible()).toBe(false);
    noConsoleErrors();
  });

  it('a key press pauses too, and the follower\'s own clicks are never blocked', async () => {
    const { follower } = await pair();
    await follower.keyboard.press('ArrowDown');
    await banner(follower).waitFor({ state: 'visible' });
    await follower.click('.fui-party-banner .fui-banner-btn');
    await banner(follower).waitFor({ state: 'hidden' });
    // a click on a card does what it always does (opens the title), and pauses mirroring
    await card(follower, DUNE).click();
    await follower.waitForFunction((id) => location.hash === '#/details?id=' + id, DUNE);
    await banner(follower).waitFor({ state: 'visible' });
    noConsoleErrors();
  });

  it('leaving the party restores the follower\'s own Home and normal behaviour', async () => {
    const { follower } = await pair();
    await follower.mouse.move(600, 500);
    await follower.mouse.wheel(0, 300);
    await banner(follower).waitFor({ state: 'visible' });
    mock.endParty();
    await follower.waitForSelector('.fui-party', { state: 'hidden', timeout: 8000 });
    await banner(follower).waitFor({ state: 'hidden' });
    await follower.waitForSelector('.fui-row-title:has-text("Top Picks for Alex")');
    await follower.waitForTimeout(500);
    expect(mock.streamsOpen).toBe(0);
    // cards expand on hover again
    await card(follower, G('a1')).hover();
    await follower.waitForSelector(`.fui-card.expanded[data-id="${G('a1')}"]`);
    noConsoleErrors(/409/); // the stream/long-poll answer 409 once the group is gone (the browser logs that)
  });
});
