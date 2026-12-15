import path from 'node:path';
import { expect, test, type Page, pageLoaded } from './loaded.ts';
import { registerOwner, startService } from '../test/helpers/harness.ts';

async function setTheme(page: Page, theme: 'light' | 'dark') {
  await page.evaluate((value) => {
    localStorage.setItem('theme', value);
    document.documentElement.setAttribute('data-theme', value);
  }, theme);
}

test('Activity timeline groups by day with rail, filters and screenshots (#358, #449)', async ({ context, page }, info) => {
  const phone = info.project.name === 'phone';
  await page.setViewportSize(phone ? { width: 375, height: 812 } : { width: 1280, height: 800 });
  const env = await startService({ adminChannel: false, env: { UI_DIR: path.resolve('dist/ui') } });
  try {
    const { browser: owner } = await registerOwner(env);
    await owner.json('/api/owner/tasks', { json: { title: 'Timeline fixture task', priority: 'normal' } });
    await owner.json('/api/owner/documents', { json: { title: 'Timeline fixture doc', body: 'For the log.', kind: 'guide' } });
    await context.addCookies([...owner.cookies].map(([name, value]) => ({ name, value, url: env.base })));

    await page.goto(`${env.base}/activity`);
    // On a phone the three filters sit behind "Filters (n)" (FilterBar); open it first.
    const openFilters = async () => {
      if (phone && !(await page.getByRole('group', { name: 'Activity filters' }).isVisible())) await page.getByRole('button', { name: /^Filters/ }).click();
    };
    await openFilters();
    const category = page.getByLabel('What', { exact: true });
    const actor = page.getByLabel('Who', { exact: true });
    await expect(category).toBeVisible();
    await expect(actor).toBeVisible();
    await expect(page.getByLabel('Project', { exact: true })).toBeVisible();
    // FilterBar controls: --control-h (40 px) on a computer, --tap (44 px) in the phone sheet.
    const minHeight = phone ? 44 : 40;
    expect((await category.boundingBox())?.height).toBeGreaterThanOrEqual(minHeight);
    expect((await actor.boundingBox())?.height).toBeGreaterThanOrEqual(minHeight);
    if (phone) await page.getByRole('button', { name: 'Done' }).click();

    const day = page.locator('.log-day').first();
    await expect(day.getByRole('heading', { level: 2 })).toBeVisible();
    const row = page.locator('.log > li.log-event').first();
    await expect(row.locator('time.log-time')).toBeVisible();
    await expect(row.locator('.log-node')).toHaveAttribute('aria-hidden', 'true');
    await expect(row.locator('.log-rail')).toHaveAttribute('aria-hidden', 'true');
    await expect(row.locator('.log-main')).toBeVisible();
    await expect(row.locator('.log-meta')).toBeVisible();

    const linked = page.locator('.log-main a').first();
    if (await linked.count()) {
      expect((await linked.boundingBox())?.height).toBeGreaterThanOrEqual(44);
    }

    await pageLoaded(page);
    expect(await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth)).toBeLessThanOrEqual(1);

    for (const theme of ['light', 'dark'] as const) {
      await page.goto(`${env.base}/activity`);
      await setTheme(page, theme);
      await page.reload();
      await expect(page.locator('.log-day').first()).toBeVisible();
      await expect(page.locator('.log > li.log-event').first()).toBeVisible();
      await pageLoaded(page);
      expect(await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth)).toBeLessThanOrEqual(1);
      await page.screenshot({
        path: `docs/screenshots/358/log-timeline-${info.project.name}-${theme}.png`,
        fullPage: false,
      });
    }

    await page.route('**/api/owner/log/latest*', async (route) => {
      await route.fulfill({ status: 503, json: { message: 'Temporary log fixture error' } });
    });
    await page.reload();
    await expect(page.getByRole('alert')).toContainText('Temporary log fixture error');
    await openFilters();
    await expect(category).toBeVisible();
    await expect(actor).toBeVisible();
    await page.unroute('**/api/owner/log/latest*');
    await page.getByRole('button', { name: 'Try again' }).click();
    await expect(page.locator('.log > li.log-event').first()).toBeVisible();
  } finally {
    await env.close();
  }
});
