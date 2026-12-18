import { expect, test, type Page, pageLoaded } from './loaded.ts';
import { mkdir } from 'node:fs/promises';
import { resolve } from 'node:path';
import { run } from '../src/db/db.ts';
import { registerOwner, startService } from '../test/helpers/harness.ts';

/**
 * Project versions were shown with when they were set and a stale flag (#555). Decision 0014 hides stage and
 * versions: Home, the Projects list and the project page no longer show them, stale or not; the data stays.
 */
const noSideScroll = async (page: Page) => {
  await pageLoaded(page);
  expect(await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth)).toBeLessThanOrEqual(1);
};

test('project versions and their stale flag are hidden on Home, Projects and the project page (#555, 0014)', async ({ page, context }, info) => {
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

    const versionWords = /Live \d|Next \d|version set|Version set|Not updated for|date not recorded/;

    await test.step('Home', async () => {
      await page.goto(`${env.base}/`);
      await expect(page.getByRole('heading', { name: 'Home', exact: true, level: 1 })).toBeVisible();
      await expect(page.getByRole('main')).not.toContainText(versionWords);
      await noSideScroll(page);
    });

    await test.step('Projects list', async () => {
      await page.goto(`${env.base}/projects`);
      for (const name of ['Fresh', 'Stale', 'Legacy', 'Parked']) await expect(row(name)).toBeVisible();
      await expect(page.getByRole('main')).not.toContainText(versionWords);
      await noSideScroll(page);
    });

    await test.step('Project page', async () => {
      for (const slug of ['stale', 'legacy']) {
        await page.goto(`${env.base}/projects/${slug}`);
        await expect(page.getByRole('heading', { level: 1 })).toBeVisible();
        await expect(page.getByRole('main').locator('dt', { hasText: 'Version set' })).toHaveCount(0);
        await expect(page.getByRole('main').locator('dt', { hasText: /^Stage/ })).toHaveCount(0);
        await expect(page.getByRole('main')).not.toContainText(versionWords);
      }
      if (phone) await noSideScroll(page);
    });
  } finally {
    await env.close();
  }
});

test('only the configured project displays the running version, not stored labels', async ({ page, context }, info) => {
  const env = await startService({
    adminChannel: false,
    env: { UI_DIR: resolve('dist/ui'), INSTALLATION_PROJECT: 'local-installation' },
  });
  try {
    const owner = (await registerOwner(env)).browser;
    for (const [name, slug] of [['Local Installation', 'local-installation'], ['Other Project', 'other']]) {
      await owner.json('/api/owner/projects', { json: { name, slug, live_version: '9.99.0' } });
    }
    const { version } = await (await fetch(`${env.base}/healthz`)).json();
    await context.addCookies([...owner.cookies].map(([name, value]) => ({ name, value, url: env.base })));
    const phone = info.project.name === 'phone';
    await page.setViewportSize(phone ? { width: 375, height: 812 } : { width: 1280, height: 800 });
    await page.goto(`${env.base}/projects/local-installation`);
    const running = page.getByText('Running version', { exact: true });
    await expect(running.locator('..').locator('dd')).toHaveText(version);
    await expect(page.getByRole('main')).not.toContainText('9.99.0');
    await noSideScroll(page);
    const shots = process.env.SCREENSHOT_DIR;
    if (shots) {
      await mkdir(shots, { recursive: true });
      await page.screenshot({ path: resolve(shots, `running-version-${info.project.name}.png`), scale: 'css' });
    }
    await page.goto(`${env.base}/projects/other`);
    await expect(page.getByRole('heading', { name: 'Other Project', exact: true })).toBeVisible();
    await expect(running).toHaveCount(0);
  } finally {
    await env.close();
  }
});
