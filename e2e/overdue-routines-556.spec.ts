import { expect, test } from './loaded.ts';
import { resolve } from 'node:path';
import { registerOwner, startService } from '../test/helpers/harness.ts';

/** An enabled routine whose next run is long past is flagged on Routines (#556). Home shows no routine card since 0014. */
test('Routines flags an enabled routine whose next run is in the past; Home shows no routine card (#556, 0014)', async ({ page, context }) => {
  const env = await startService({ adminChannel: false, env: { UI_DIR: resolve('dist/ui') } });
  try {
    const owner = (await registerOwner(env)).browser;
    await owner.json('/api/owner/roles', { json: { name: 'Lead', slug: 'lead' } });
    const ago = (ms: number) => new Date(Date.now() - ms).toISOString();
    const routine = (name: string, extra: Record<string, unknown>) =>
      owner.json('/api/owner/routines', { json: { name, role: 'lead', schedule: 'Daily', timezone: 'UTC', status: 'enabled', ...extra } });
    await routine('Weekly digest', { next_run_at: ago(5 * 86_400_000) });
    await routine('Nightly build', { next_run_at: new Date(Date.now() + 3_600_000).toISOString() });
    await routine('On demand', {});
    await context.addCookies([...owner.cookies].map(([name, value]) => ({ name, value, url: env.base })));

    await page.goto(`${env.base}/routines`);
    const list = page.getByRole('region', { name: 'Routine list' });
    const row = (name: string) => list.locator(':is(tr, li):visible').filter({ hasText: name });
    await expect(row('Weekly digest')).toContainText('Overdue');
    await expect(row('Weekly digest')).toContainText('Was due');
    await expect(row('Weekly digest')).not.toContainText('Next:');
    await expect(row('Nightly build')).not.toContainText('Overdue');
    await expect(row('Nightly build')).toContainText('Next:');
    await expect(row('On demand')).not.toContainText('Overdue');

    await page.goto(`${env.base}/`);
    // Home is the board of tasks since decision 0014: routine cards are hidden there, the overdue one included.
    await expect(page.getByRole('heading', { name: 'Home', exact: true, level: 1 })).toBeVisible();
    await expect(page.getByRole('region', { name: 'Routines', exact: true })).toHaveCount(0);
    await expect(page.locator('main')).not.toContainText('Weekly digest');
  } finally {
    await env.close();
  }
});
