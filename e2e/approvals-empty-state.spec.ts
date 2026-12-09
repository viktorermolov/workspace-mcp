import path from 'node:path';
import { expect, test, type Page } from '@playwright/test';
import { registerOwner, startService } from '../test/helpers/harness.ts';

const OVERVIEW_LEAD = 'Nothing needs a decision: no replies are waiting and no changes are unreviewed.';
const INBOX_EMPTY = "Nothing is waiting for you. Agents' questions, replies to your comments and changes to rules will appear here.";
const RESOLVED_EMPTY = 'No resolved threads yet. Threads you resolve in Inbox are kept here.';

async function setTheme(page: Page, theme: 'light' | 'dark') {
  await page.evaluate((value) => {
    localStorage.setItem('theme', value);
    document.documentElement.setAttribute('data-theme', value);
  }, theme);
}

/** Inbox empty states (spec 3.2): one sentence that says what will appear, with no action. */
async function expectInboxEmpty(page: Page, text: string) {
  const empty = page.locator('.empty').filter({ hasText: text });
  await expect(empty).toBeVisible();
  await expect(empty).toHaveText(text);
  await expect(empty.getByRole('link')).toHaveCount(0);
  expect(await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth)).toBeLessThanOrEqual(1);
}

async function expectEmptyCopy(page: Page, lead: string) {
  const empty = page.locator('.empty').filter({ hasText: lead });
  await expect(empty).toBeVisible();
  await expect(empty).toContainText(lead);
  await expect(empty.getByRole('link', { name: 'Documents', exact: true })).toHaveAttribute('href', '/documents');
  expect(await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth)).toBeLessThanOrEqual(1);
}

test('Inbox and Home empty states say what will appear there', async ({ context, page }, info) => {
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

      await page.goto(`${env.base}/inbox`);
      await setTheme(page, theme);
      await expectInboxEmpty(page, INBOX_EMPTY);
      await expect(page.getByRole('link', { name: 'Resolved threads', exact: true })).toHaveAttribute('href', '/inbox/resolved');
      if (process.env.EMPTY_STATE_CAPTURE === '1') {
        await page.screenshot({
          path: `docs/screenshots/361/reviews-waiting-${info.project.name}-${theme}.png`,
          fullPage: false,
        });
      }

      await page.goto(`${env.base}/inbox/resolved`);
      await setTheme(page, theme);
      await expectInboxEmpty(page, RESOLVED_EMPTY);
      if (process.env.EMPTY_STATE_CAPTURE === '1') {
        await page.screenshot({
          path: `docs/screenshots/361/reviews-resolved-${info.project.name}-${theme}.png`,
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
