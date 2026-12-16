import { expect, test, type Page, pageLoaded } from './loaded.ts';
import { resolve } from 'node:path';
import { run } from '../src/db/db.ts';
import { registerOwner, startService } from '../test/helpers/harness.ts';

/** Home, the Projects list and the project page say when a version was set and flag a stale one (#555). */
const noSideScroll = async (page: Page) => {
  await pageLoaded(page);
  expect(await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth)).toBeLessThanOrEqual(1);
};

test('a project version shows when it was set, flags one not updated for two weeks and says when no date is recorded (#555)', async ({ page, context }, info) => {
  const phone = info.project.name === 'phone';
  const env = await startService({ adminChannel: false, env: { UI_DIR: resolve('dist/ui') } });
  try {
    const owner = (await registerOwner(env)).browser;
    await owner.json('/api/owner/projects', { json: { name: 'Fresh', slug: 'fresh', stage: 'released', live_version: '2.0.0' } });
    await owner.json('/api/owner/projects', { json: { name: 'Stale', slug: 'stale', stage: 'in_development', live_version: '0.19.0', next_version: '0.20.0' } });
    await owner.json('/api/owner/projects', { json: { name: 'Legacy', slug: 'legacy', stage: 'released', live_version: '1.0.0' } });
    await owner.json('/api/owner/projects', { json: { name: 'Parked', slug: 'parked', stage: 'paused', live_version: '0.1.0' } });
    const old = new Date(Date.now() - 30 * 86_400_000).toISOString();
    run(env.svc.db, "UPDATE project SET version_updated_at = ? WHERE slug IN ('stale', 'parked')", old);
    run(env.svc.db, "UPDATE project SET version_updated_at = NULL, version_updated_by = NULL WHERE slug = 'legacy'");
    await context.addCookies([...owner.cookies].map(([name, value]) => ({ name, value, url: env.base })));
    const row = (name: string) => page.getByRole('main').locator(':is(li):visible').filter({ has: page.getByRole('link', { name, exact: true }) });

    await test.step('Home', async () => {
      await page.goto(`${env.base}/`);
      await expect(row('Fresh')).toContainText('Live 2.0.0 · version set');
      await expect(row('Fresh')).not.toContainText('Not updated');
      await expect(row('Stale')).toContainText('Live 0.19.0');
      await expect(row('Stale')).toContainText('Not updated for 30 days');
      await expect(row('Legacy')).toContainText('date not recorded');
      await expect(row('Legacy')).not.toContainText('Not updated');
      await expect(row('Parked')).not.toContainText('Not updated');
      await noSideScroll(page);
    });

    await test.step('Projects list', async () => {
      await page.goto(`${env.base}/projects`);
      await expect(row('Stale')).toContainText('Not updated for 30 days');
      await expect(row('Fresh')).toContainText('version set');
      await expect(row('Legacy')).toContainText('date not recorded');
      await noSideScroll(page);
    });

    await test.step('Project page', async () => {
      await page.goto(`${env.base}/projects/stale`);
      const fact = page.getByRole('main').locator('dt', { hasText: 'Version set' }).locator('xpath=following-sibling::dd[1]');
      await expect(fact).toContainText('by you');
      await expect(fact).toContainText('Not updated for 30 days');
      await page.goto(`${env.base}/projects/legacy`);
      await expect(page.getByRole('main').locator('dt', { hasText: 'Version set' }).locator('xpath=following-sibling::dd[1]')).toContainText('date not recorded');
      if (phone) await noSideScroll(page);
    });
  } finally {
    await env.close();
  }
});
