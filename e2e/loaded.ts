import { expect, test as base, type Page, type Request } from '@playwright/test';

/**
 * Specs import Playwright from here: the same API, with every page's dashboard requests counted, so a check can wait
 * until the page has loaded its data (#552).
 */
export * from '@playwright/test';

/** Dashboard API requests each watched page has sent and not yet seen answered. */
const pending = new WeakMap<Page, Set<Request>>();

/**
 * Count a page's dashboard API requests from now on. The `page` fixture is watched by `test`; a page a spec opens
 * itself (in `beforeAll`) is watched with this before its first navigation.
 */
export function watchApi(page: Page) {
  if (pending.has(page)) return;
  const open = new Set<Request>();
  pending.set(page, open);
  page.on('request', (request) => {
    const pathname = new URL(request.url()).pathname;
    // The owner SSE stream intentionally stays open; it isn't a loading placeholder.
    if (pathname.startsWith('/api/') && pathname !== '/api/owner/live') open.add(request);
  });
  const done = (request: Request) => void open.delete(request);
  page.on('requestfinished', done);
  page.on('requestfailed', done);
}

export const test = base.extend({
  page: async ({ page }, use) => {
    watchApi(page);
    await use(page);
  },
});

/** The boot screen and the loading placeholders screens show until their data arrives. */
const PLACEHOLDERS = '.boot-loading, main .loading, main [role="status"][aria-label^="Loading"]';

/** One frame and one task: effects Preact queued for the last render (such as a follow-up request) have run. */
const afterEffects = (page: Page) =>
  page.evaluate(() => new Promise<void>((done) => requestAnimationFrame(() => setTimeout(done))));

/**
 * Wait until the page shows loaded data: no request of the dashboard is waiting for its answer, the answers are
 * rendered (and any request a rendered screen starts in its effects has been answered too), and no loading
 * placeholder is left. Checks that measure the page (such as its width) call this first, so they never measure
 * a loading screen.
 */
export async function pageLoaded(page: Page) {
  const open = pending.get(page);
  if (!open) throw new Error('pageLoaded() needs a watched page: use `test` from e2e/loaded.ts, or watchApi(page) for a page you open');
  await expect(page.locator('#app > *').first()).toBeVisible();
  for (let settled = 0; settled < 2;) {
    await expect.poll(() => open.size, { message: 'dashboard requests still waiting for their answers' }).toBe(0);
    await afterEffects(page);
    settled = open.size === 0 ? settled + 1 : 0;
  }
  await expect(page.locator(PLACEHOLDERS)).toHaveCount(0);
}
