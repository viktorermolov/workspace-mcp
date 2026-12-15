import path from 'node:path';
import { expect, test, type Page, pageLoaded } from './loaded.ts';
import { registerOwner, startService } from '../test/helpers/harness.ts';

/** Exact Team (/team) empty state copy (#386). */
const AGENTS_EMPTY =
  'No agents yet. They appear once a platform is connected; connect one under Platforms.';

async function setTheme(page: Page, theme: 'light' | 'dark') {
  await page.evaluate((value) => {
    localStorage.setItem('theme', value);
    document.documentElement.setAttribute('data-theme', value);
  }, theme);
}

test('Team empty state explains platforms and links to Settings › Platforms', async ({ context, page }, info) => {
  const phone = info.project.name === 'phone';
  await page.setViewportSize(phone ? { width: 375, height: 812 } : { width: 1280, height: 800 });
  const env = await startService({ adminChannel: false, env: { UI_DIR: path.resolve('dist/ui') } });
  try {
    const { browser } = await registerOwner(env);
    await context.addCookies([...browser.cookies].map(([name, value]) => ({ name, value, url: env.base })));

    for (const theme of ['light', 'dark'] as const) {
      await page.goto(`${env.base}/team`);
      await setTheme(page, theme);
      await page.reload();

      const empty = page.locator('.empty').filter({ hasText: AGENTS_EMPTY });
      await expect(empty).toBeVisible();
      await expect(empty).toHaveText(AGENTS_EMPTY);
      await expect(empty.getByRole('link', { name: 'Platforms' })).toHaveAttribute('href', '/settings/platforms');
      await pageLoaded(page);
      expect(await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth)).toBeLessThanOrEqual(1);

      if (process.env.EMPTY_STATE_CAPTURE === '1') {
        await page.screenshot({
          path: `docs/screenshots/367/agents-empty-${info.project.name}-${theme}.png`,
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
