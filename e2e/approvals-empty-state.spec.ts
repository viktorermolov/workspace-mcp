import path from 'node:path';
import { expect, test, type Page, pageLoaded } from './loaded.ts';
import { registerOwner, startService } from '../test/helpers/harness.ts';

const HOME_EMPTY = 'No agents and no tasks yet. Connect a platform and add its agents; the tasks they hand each other appear here.';
const INBOX_EMPTY = "Nothing is waiting for you. Agents' questions and replies to your comments will appear here.";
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
  await pageLoaded(page);
  expect(await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth)).toBeLessThanOrEqual(1);
}

/**
 * Home on an empty workspace (decision 0014, Home is the board): one sentence that says what will appear, with no link
 * in it, and no Waiting for you card until the board has an agent or a task. The Inbox stays in the navigation.
 */
async function expectHomeEmpty(page: Page, text: string) {
  const empty = page.locator('main .home-empty .empty');
  await expect(empty).toBeVisible();
  await expect(empty).toHaveText(text);
  await expect(empty.getByRole('link')).toHaveCount(0);
  await expect(page.getByRole('region', { name: 'Your tasks' })).toHaveCount(0);
  await expect(page.getByRole('region', { name: 'Needs you' }).getByRole('link', { name: 'Open inbox', exact: true })).toHaveAttribute('href', '/inbox');
  await pageLoaded(page);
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
      await expectHomeEmpty(page, HOME_EMPTY);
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
