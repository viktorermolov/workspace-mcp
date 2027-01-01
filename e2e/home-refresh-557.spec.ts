import { expect, test } from './loaded.ts';
import { resolve } from 'node:path';
import { registerOwner, startService } from '../test/helpers/harness.ts';

/** Home refreshes on its own, on return to the tab, and says when its data was last updated (#557). */
test('Home refreshes while open, on tab return, and keeps old data with a notice when a refresh fails (#557)', async ({ page, context }) => {
  const env = await startService({ adminChannel: false, env: { UI_DIR: resolve('dist/ui') } });
  try {
    const owner = (await registerOwner(env)).browser;
    // Tasks the owner sets with no addressee are listed under Not addressed on the board (0014).
    await owner.json('/api/owner/tasks', { json: { title: 'Atlas launch' } });
    await context.addCookies([...owner.cookies].map(([name, value]) => ({ name, value, url: env.base })));
    // Exercise the fallback if the event stream is unavailable, independently of live refresh tests.
    await page.route('**/api/owner/live', (route) => route.abort());
    await page.clock.install();
    await page.goto(`${env.base}/`);
    const open = page.getByRole('region', { name: 'Not addressed', exact: true });
    await expect(open).toContainText('Atlas launch');
    await expect(page.getByText(/^Updated \d/)).toBeVisible();
    expect(await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth)).toBeLessThanOrEqual(1);

    await test.step('a task added elsewhere appears after the minute is up, with no reload', async () => {
      await owner.json('/api/owner/tasks', { json: { title: 'Beacon' } });
      await expect(open).not.toContainText('Beacon');
      await page.clock.runFor(61_000);
      await expect(open).toContainText('Beacon');
    });

    await test.step('returning to the tab refreshes data through the shared stream fallback', async () => {
      await owner.json('/api/owner/tasks', { json: { title: 'Cobalt' } });
      await page.clock.fastForward(40_000);
      await page.evaluate(() => window.dispatchEvent(new Event('focus')));
      await page.clock.runFor(400);
      await expect(open).toContainText('Cobalt');
    });

    await test.step('a failed refresh keeps the data and says it is out of date; Try again recovers', async () => {
      let down = true;
      await page.route('**/api/owner/board', (route) => (down ? route.fulfill({ status: 500, body: '{"error":"down"}', contentType: 'application/json' }) : route.continue()));
      await owner.json('/api/owner/tasks', { json: { title: 'Delta' } });
      await page.clock.runFor(61_000);
      await expect(page.getByText(/^Not updated since .*couldn't refresh/)).toBeVisible();
      await expect(open).toContainText('Cobalt');
      await expect(open).not.toContainText('Delta');
      down = false;
      await page.getByRole('button', { name: 'Try again' }).click();
      await expect(open).toContainText('Delta');
      await expect(page.getByText(/^Updated \d/)).toBeVisible();
    });
  } finally {
    await env.close();
  }
});
