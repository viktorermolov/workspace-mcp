import { expect, test, pageLoaded } from './loaded.ts';
import { mkdirSync } from 'node:fs';
import { resolve } from 'node:path';
import { call, connectAgent, registerOwner, startService } from '../test/helpers/harness.ts';

test('routine Failing filter, last runs and optional fields', async ({ page, context }, info) => {
  const desktop = info.project.name === 'desktop';
  const viewport = desktop ? { width: 1280, height: 800 } : { width: 375, height: 812 };
  await page.setViewportSize(viewport);
  const server = await startService({ adminChannel: false, env: { UI_DIR: resolve('dist/ui') } });
  try {
    const owner = (await registerOwner(server)).browser;
    await owner.json('/api/owner/roles', { json: { name: 'Ops', slug: 'ops' } });
    await owner.json('/api/owner/projects', { json: { name: 'Atlas', slug: 'atlas' } });
    const { client } = await connectAgent(server, owner, 'Grok platform');
    try {
      const { connections } = await owner.json<{ connections: { client_id: string; name: string }[] }>('/api/owner/connections');
      const platform = connections.find((c) => c.name === 'Grok platform')!.client_id;
      await owner.json(`/api/owner/connections/${encodeURIComponent(platform)}/roles`, { json: { roles: ['ops'], confirm: true } });
      await owner.json('/api/owner/agents', { json: { name: 'Ada', platform, roles: ['ops'] } });
      const created = await call<{ id: string; rev: number }>(client, 'save_routine', {
        name: 'Nightly health',
        role: 'ops',
        schedule: '0 2 * * *',
        timezone: 'UTC',
        project: 'atlas',
        for_agent: 'ada',
        timeout_seconds: 90,
        retries: 1,
        next_run_at: '2099-06-01T02:00:00.000Z',
        claimed_role: 'ops',
        agent: 'ada',
      });
      await call(client, 'save_routine', {
        id: created.id,
        rev: created.rev,
        last_run_at: '2026-12-01T02:05:00.000Z',
        last_run_status: 'failed',
        last_run_result: 'Probe timed out.',
        claimed_role: 'ops',
        agent: 'ada',
      });
      await owner.json('/api/owner/routines', {
        json: { name: 'Quiet success', role: 'ops', schedule: 'Hourly', status: 'enabled', last_run_at: '2026-12-01T01:00:00.000Z', last_run_status: 'ok', last_run_result: 'ok' },
      });
    } finally {
      await client.close();
    }
    await context.addCookies([...owner.cookies].map(([name, value]) => ({ name, value, url: server.base })));

    await page.goto(server.base);
    // Home (spec 3.1, #448): the Failing routines tile opens the Routines list's failing filter, and the Routines
    // card lists the failing routine first, once (its next run is not listed again).
    const failingTile = page.getByRole('navigation', { name: 'At a glance' }).getByRole('link', { name: /^Failing routines/ });
    await expect(failingTile).toHaveAccessibleName('Failing routines 1');
    const homeRoutines = page.getByRole('region', { name: 'Routines', exact: true });
    await expect(homeRoutines.getByRole('link', { name: /Nightly health/ })).toHaveCount(1);
    await expect(homeRoutines.getByRole('link', { name: /Nightly health/ })).toContainText('Failing');
    await expect(homeRoutines.getByRole('link', { name: /Quiet success/ })).toHaveCount(0);
    await failingTile.click();
    await expect(page).toHaveURL(/errors=1/);
    await expect(page.getByRole('link', { name: /Nightly health/ })).toBeVisible();
    await expect(page.getByRole('link', { name: /Quiet success/ })).toHaveCount(0);

    await expect(page.getByRole('group', { name: 'Routine filter' }).getByRole('button', { name: 'Failing', exact: true })).toHaveAttribute('aria-pressed', 'true');
    await page.goto(`${server.base}/routines`);
    await expect(page.getByRole('link', { name: /Nightly health/ })).toBeVisible();
    await expect(page.getByRole('link', { name: /Quiet success/ })).toBeVisible();

    await page.getByRole('link', { name: /Nightly health/ }).click();
    const facts = page.locator('.routine-fields');
    await expect(facts.getByText('Last result status', { exact: true })).toBeVisible();
    await expect(facts.getByText('Failed', { exact: true })).toBeVisible();
    await expect(facts.getByText('Next run', { exact: true })).toBeVisible();
    await expect(facts.getByText('Project', { exact: true })).toBeVisible();
    await expect(facts.getByRole('link', { name: 'Atlas' })).toBeVisible();
    await expect(facts.getByText('Agent', { exact: true })).toBeVisible();
    await expect(facts.getByText(/^Ada/)).toBeVisible();
    await expect(facts.getByText('Timeout', { exact: true })).toBeVisible();
    await expect(facts.getByText('90s', { exact: true })).toBeVisible();
    await expect(facts.getByText('Retries', { exact: true })).toBeVisible();
    await expect(page.getByRole('heading', { name: 'Last runs' })).toBeVisible();
    await expect(page.locator('.routine-runs')).toContainText('Probe timed out.');
    await pageLoaded(page);
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);

    const shotDir = resolve('docs/screenshots/293');
    mkdirSync(shotDir, { recursive: true });
    const capture = async (path: string, theme: 'dark' | 'light', url: string) => {
      await page.goto(url);
      await page.evaluate((mode) => document.documentElement.setAttribute('data-theme', mode), theme);
      await page.screenshot({ path, fullPage: false });
    };
    const routineId = (await owner.json<{ routines: { id: string; name: string }[] }>('/api/owner/routines')).routines
      .find((r) => r.name === 'Nightly health')!.id;
    for (const theme of ['dark', 'light'] as const) {
      const prefix = `${shotDir}/${desktop ? 'desktop' : 'phone'}`;
      await capture(`${prefix}-errors-${theme}.png`, theme, `${server.base}/routines?errors=1`);
      await capture(`${prefix}-all-${theme}.png`, theme, `${server.base}/routines`);
      await capture(`${prefix}-detail-${theme}.png`, theme, `${server.base}/routines/${routineId}`);
    }
    expect(info.project.name === 'desktop' || info.project.name === 'phone').toBeTruthy();
  } finally {
    await server.close();
  }
});
