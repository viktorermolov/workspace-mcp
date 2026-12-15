import { expect, test, type Page, pageLoaded } from './loaded.ts';
import { resolve } from 'node:path';
import { run, get } from '../src/db/db.ts';
import { call, connectAgent, registerOwner, startService } from '../test/helpers/harness.ts';

/** The Routines page groups routines by project or agent and leaves personal routines to Personal (#514). */

const noSideScroll = async (page: Page) => {
  await pageLoaded(page);
  expect(await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth)).toBeLessThanOrEqual(1);
};

test('Routines: personal routines are left out, the rest is grouped by project or by agent with its context (#514)', async ({ page, context }, info) => {
  const phone = info.project.name === 'phone';
  await page.setViewportSize(phone ? { width: 375, height: 812 } : { width: 1280, height: 800 });
  const env = await startService({ adminChannel: false, env: { UI_DIR: resolve('dist/ui') } });
  try {
    const owner = (await registerOwner(env)).browser;
    await owner.json('/api/owner/roles', { json: { name: 'Lead', slug: 'lead' } });
    const { client } = await connectAgent(env, owner, 'Example platform');
    const { connections } = await owner.json<{ connections: { client_id: string; name: string }[] }>('/api/owner/connections');
    const platform = connections.find((c) => c.name === 'Example platform')!.client_id;
    await owner.json(`/api/owner/connections/${encodeURIComponent(platform)}/roles`, { json: { roles: ['lead'], confirm: true } });
    await owner.json('/api/owner/agents', { json: { name: 'Ada', platform, roles: ['lead'] } });
    await owner.json('/api/owner/agents', { json: { name: 'Hal', platform, roles: ['lead'] } });
    const ada = { claimed_role: 'lead', agent: 'ada' };
    const atlas = await call<{ id: string }>(client, 'save_project', { name: 'Atlas launch', slug: 'atlas', ...ada });
    const blog = await call<{ id: string }>(client, 'save_project', { name: 'Blog', slug: 'blog', ...ada });
    const home = await call<{ id: string }>(client, 'save_project', { name: 'Home life', slug: 'home-life', kind: 'personal', ...ada });
    const routine = (name: string, extra: Record<string, unknown>) =>
      owner.json('/api/owner/routines', { json: { name, role: 'lead', schedule: 'Daily', timezone: 'UTC', status: 'enabled', ...extra } });
    await routine('Nightly build', { project: atlas.id, agent: 'ada' });
    await routine('Check the release notes', { project: atlas.id, agent: 'hal' });
    await routine('Weekly digest', { project: blog.id, agent: 'hal' });
    await routine('Loose check', {});
    await routine('NYC fare watch', { project: home.id, agent: 'hal' });
    await routine('Daily Brief', { project: home.id, agent: 'hal' });
    await context.addCookies([...owner.cookies].map(([name, value]) => ({ name, value, url: env.base })));

    await test.step('By project (default): personal routines are not listed, groups are named and counted', async () => {
      await page.goto(`${env.base}/routines`);
      const list = page.getByRole('region', { name: 'Routine list' });
      await expect(list.getByRole('heading', { level: 2 })).toHaveText(['Atlas launch, 2', 'Blog, 1', 'No project, 1']);
      await expect(list.getByRole('link', { name: 'Atlas launch' })).toHaveAttribute('href', '/projects/atlas');
      await expect(list.getByText('NYC fare watch')).toHaveCount(0);
      await expect(list.getByText('Daily Brief')).toHaveCount(0);
      // The chip counts match what the list shows: four work routines.
      await expect(page.getByRole('group', { name: 'Routine filter' }).getByRole('button').first()).toHaveText('All4');
      // Each row names its agent, since the group names the project.
      const atlasGroup = list.getByRole('region', { name: 'Atlas launch' });
      await expect(atlasGroup.locator(':is(tr, li):visible').filter({ hasText: 'Nightly build' })).toContainText('Ada');
      await expect(atlasGroup.locator(':is(tr, li):visible').filter({ hasText: 'Check the release notes' })).toContainText('Hal');
      await noSideScroll(page);
    });

    await test.step('By agent: groups are agents, rows name their project', async () => {
      if (phone) await page.getByRole('button', { name: /^Filters/ }).click();
      await page.getByLabel('Group by').selectOption('agent');
      if (phone) await page.getByRole('button', { name: 'Done' }).click();
      await expect(page).toHaveURL(/group=agent/);
      const list = page.getByRole('region', { name: 'Routine list' });
      await expect(list.getByRole('heading', { level: 2 })).toHaveText(['Ada · Example platform, 1', 'Hal · Example platform, 2', 'No agent, 1']);
      await expect(list.getByRole('link', { name: /^Ada/ })).toHaveAttribute('href', '/agents/ada');
      const halGroup = list.getByRole('region', { name: /^Hal/ });
      await expect(halGroup.locator(':is(tr, li):visible').filter({ hasText: 'Weekly digest' })).toContainText('Project: Blog');
      await expect(list.locator(':is(tr, li):visible').filter({ hasText: 'Loose check' })).toContainText('No project');
      await noSideScroll(page);
    });

    await test.step('A personal routine still opens by its address, and Personal lists it', async () => {
      const { routines } = await owner.json<{ routines: { id: string; name: string }[] }>('/api/owner/routines');
      expect(routines.map((r) => r.name).sort()).toEqual(['Check the release notes', 'Loose check', 'Nightly build', 'Weekly digest']);
      await page.goto(`${env.base}/personal`);
      await expect(page.getByRole('region', { name: 'Routines', exact: true }).getByText('NYC fare watch')).toBeVisible();
      await page.getByRole('region', { name: 'Routines', exact: true }).getByText('NYC fare watch').click();
      await expect(page.getByRole('heading', { name: 'NYC fare watch' }).first()).toBeVisible();
    });
  } finally {
    await env.close();
  }
});

test('Routines over 200: a group cut by the page edge says its count is for this page (#526)', async ({ page, context }, info) => {
  await page.setViewportSize(info.project.name === 'phone' ? { width: 375, height: 812 } : { width: 1280, height: 800 });
  const env = await startService({ adminChannel: false, env: { UI_DIR: resolve('dist/ui') } });
  try {
    const owner = (await registerOwner(env)).browser;
    const lead = await owner.json<{ id: string }>('/api/owner/roles', { json: { name: 'Lead', slug: 'lead' } });
    const alpha = await owner.json<{ id: string }>('/api/owner/projects', { json: { name: 'Alpha', slug: 'alpha' } });
    const beta = await owner.json<{ id: string }>('/api/owner/projects', { json: { name: 'Beta', slug: 'beta' } });
    const member = get<{ id: string }>(env.svc.db, 'SELECT id FROM member')!;
    const at = '2026-11-29T12:00:00.000Z';
    for (let i = 0; i < 205; i++) {
      run(env.svc.db, `INSERT INTO routine (id, member_id, role_id, project_id, name, schedule, timezone, status, rev, created_at, updated_at)
        VALUES(?, ?, ?, ?, ?, 'synthetic', 'UTC', 'enabled', 1, ?, ?)`, `rtn_${i}`, member.id, lead.id, i < 150 ? alpha.id : beta.id, `Check ${String(i).padStart(3, '0')}`, at, at);
    }
    await context.addCookies([...owner.cookies].map(([name, value]) => ({ name, value, url: env.base })));
    await page.goto(`${env.base}/routines`);
    const headings = page.getByRole('region', { name: 'Routine list' }).getByRole('heading', { level: 2 });
    // Alpha is whole on page one; Beta continues on page two.
    await expect(headings).toHaveText(['Alpha, 150', 'Beta, 50 on this page']);
    await page.getByRole('button', { name: 'Next page' }).click();
    await expect(headings).toHaveText(['Beta, 5 on this page']);
    await noSideScroll(page);

    // The routine's own panel does not repeat its name and schedule above the Comment button (#523).
    await page.locator('.routine-group a:visible', { hasText: 'Check 200' }).first().click();
    const panel = page.locator('.routine-comments');
    await expect(panel.getByRole('button', { name: 'Comment' })).toBeVisible();
    await expect(panel.locator('strong')).toHaveCount(0);
    await expect(panel).not.toContainText('Check 200');
  } finally {
    await env.close();
  }
});
