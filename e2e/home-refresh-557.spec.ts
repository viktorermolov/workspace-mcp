import { expect, test } from './loaded.ts';
import { resolve } from 'node:path';
import { registerOwner, startService } from '../test/helpers/harness.ts';

/** Home refreshes on its own, on return to the tab, and says when its data was last updated (#557). */
test('Home refreshes while open, on tab return, and keeps old data with a notice when a refresh fails (#557)', async ({ page, context }) => {
  const env = await startService({ adminChannel: false, env: { UI_DIR: resolve('dist/ui') } });
  try {
    const owner = (await registerOwner(env)).browser;
    await owner.json('/api/owner/roles', { json: { name: 'Lead', slug: 'lead' } });
    await owner.json('/api/owner/projects', { json: { name: 'Atlas launch', slug: 'atlas' } });
    await context.addCookies([...owner.cookies].map(([name, value]) => ({ name, value, url: env.base })));
    await page.clock.install();
    await page.goto(`${env.base}/`);
    const projects = page.getByRole('region', { name: 'Projects', exact: true });
    await expect(projects).toContainText('Atlas launch');
    await expect(page.getByText(/^Updated \d/)).toBeVisible();
    expect(await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth)).toBeLessThanOrEqual(1);

    await test.step('a project added elsewhere appears after the minute is up, with no reload', async () => {
      await owner.json('/api/owner/projects', { json: { name: 'Beacon', slug: 'beacon' } });
      await expect(projects).not.toContainText('Beacon');
      await page.clock.runFor(61_000);
      await expect(projects).toContainText('Beacon');
    });

    await test.step('returning to the tab refreshes data older than 30 seconds', async () => {
      await owner.json('/api/owner/projects', { json: { name: 'Cobalt', slug: 'cobalt' } });
      await page.clock.fastForward(40_000);
      await page.evaluate(() => window.dispatchEvent(new Event('focus')));
      await expect(projects).toContainText('Cobalt');
    });

    await test.step('a failed refresh keeps the data and says it is out of date; Try again recovers', async () => {
      let down = true;
      await page.route('**/api/owner/projects', (route) => (down ? route.fulfill({ status: 500, body: '{"error":"down"}', contentType: 'application/json' }) : route.continue()));
      await owner.json('/api/owner/projects', { json: { name: 'Delta', slug: 'delta' } });
      await page.clock.runFor(61_000);
      await expect(page.getByText(/^Not updated since .*couldn't refresh/)).toBeVisible();
      await expect(projects).toContainText('Cobalt');
      await expect(projects).not.toContainText('Delta');
      down = false;
      await page.getByRole('button', { name: 'Try again' }).click();
      await expect(projects).toContainText('Delta');
      await expect(page.getByText(/^Updated \d/)).toBeVisible();
    });
  } finally {
    await env.close();
  }
});
