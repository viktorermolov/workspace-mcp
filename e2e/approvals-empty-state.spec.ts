import path from 'node:path';
import { expect, test, type Page } from '@playwright/test';
import { registerOwner, startService } from '../test/helpers/harness.ts';

const OVERVIEW_LEAD = 'Nothing needs a decision: no replies are waiting and no changes are unreviewed.';
const WAITING_LEAD = 'Nothing is waiting for your decision.';
const FILTER_LEAD = 'No review comments in this filter.';

async function setTheme(page: Page, theme: 'light' | 'dark') {
  await page.evaluate((value) => {
    localStorage.setItem('theme', value);
    document.documentElement.setAttribute('data-theme', value);
  }, theme);
}

async function expectEmptyCopy(page: Page, lead: string) {
  const empty = page.locator('.empty').filter({ hasText: lead });
  await expect(empty).toBeVisible();
  await expect(empty).toContainText(lead);
  await expect(empty.getByRole('link', { name: 'Projects and documents' })).toHaveAttribute('href', '/projects');
  expect(await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth)).toBeLessThanOrEqual(1);
}

test('Approvals and Overview empty states explain how to start a review', async ({ context, page }, info) => {
  const phone = info.project.name === 'phone';
  await page.setViewportSize(phone ? { width: 375, height: 812 } : { width: 1280, height: 800 });
  const env = await startService({ adminChannel: false, env: { UI_DIR: path.resolve('dist/ui') } });
  try {
    const { browser } = await registerOwner(env);
    await context.addCookies([...browser.cookies].map(([name, value]) => ({ name, value, url: env.base })));

    for (const theme of ['light', 'dark'] as const) {
      await page.goto(env.base);
      await setTheme(page, theme);
      await page.reload();
      await expectEmptyCopy(page, OVERVIEW_LEAD);
      if (process.env.EMPTY_STATE_CAPTURE === '1') {
        await page.screenshot({
          path: `docs/screenshots/361/overview-empty-${info.project.name}-${theme}.png`,
          fullPage: false,
        });
      }

      await page.goto(`${env.base}/changes`);
      await setTheme(page, theme);
      await expectEmptyCopy(page, WAITING_LEAD);
      if (process.env.EMPTY_STATE_CAPTURE === '1') {
        await page.screenshot({
          path: `docs/screenshots/361/reviews-waiting-${info.project.name}-${theme}.png`,
          fullPage: false,
        });
      }

      await page.goto(`${env.base}/changes?status=open`);
      await setTheme(page, theme);
      await expectEmptyCopy(page, FILTER_LEAD);
      if (process.env.EMPTY_STATE_CAPTURE === '1') {
        await page.screenshot({
          path: `docs/screenshots/361/reviews-filter-${info.project.name}-${theme}.png`,
          fullPage: false,
        });
      }
    }

    if (phone) {
      const tab = (await page.locator('.tabbar').boundingBox())!;
      expect(Math.abs(tab.y + tab.height - 812)).toBeLessThanOrEqual(1);
    }
  } finally {
    await env.close();
  }
});
