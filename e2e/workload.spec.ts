import path from 'node:path';
import { expect, test } from '@playwright/test';
import { call, connectAgent, registerOwner, startService } from '../test/helpers/harness.ts';

test('roles and agents show real workload in their existing owner screens', async ({ context, page }, info) => {
  await page.setViewportSize(info.project.name === 'phone' ? { width: 375, height: 812 } : { width: 1280, height: 800 });
  const env = await startService({ adminChannel: false, env: { UI_DIR: path.resolve('dist/ui') } });
  try {
    const { browser } = await registerOwner(env);
    await context.addCookies([...browser.cookies].map(([name, value]) => ({ name, value, url: env.base })));
    const create = (route: string, json: unknown) => browser.json('/api/owner/' + route, { json });
    const role = await create('roles', { name: 'Development', slug: 'development', instruction: 'Build and verify changes.' });
    await create('roles', { name: 'Research', slug: 'research' });
    const { client } = await connectAgent(env, browser, 'Example platform');
    try {
      const { connections } = await browser.json('/api/owner/connections');
      const platform = connections[0].client_id;
      await create(`connections/${encodeURIComponent(platform)}/roles`, { roles: [role.id], confirm: true });
      const ada = await create('agents', { name: 'Ada', platform, roles: [role.id] });
      const bea = await create('agents', { name: 'Bea', platform, roles: [role.id] });
      await create('tasks', { title: 'Prepare the next build', role: role.id, for_agent: ada.slug });
      await create('tasks', { title: 'Review the release notes', role: role.id, for_agent: '*' });
      const taken = await create('tasks', { title: 'Check the build pipeline', role: role.id, for_agent: '*' });
      await call(client, 'claim_task', { id: taken.id, agent: bea.slug, claimed_role: role.slug });

      await page.goto(`${env.base}/roles`);
      const row = page.getByRole('link', { name: /Development/ }).filter({ has: page.locator('.workload-counts') });
      await expect(row).toContainText('2 open');
      await expect(row).toContainText('1 in progress');
      await expect(page.getByRole('link', { name: /Research/ })).toContainText('0 open');
      await page.screenshot({ path: info.outputPath('roles-workload.png') });
      await row.click();
      const detail = page.locator('.workload-detail');
      await expect(detail).toContainText('2 open');
      await expect(detail).toContainText('1 in progress');
      await expect(page.getByRole('link', { name: 'All tasks of this role' })).toBeVisible();
      await page.screenshot({ path: info.outputPath('role-workload.png') });

      await page.goto(`${env.base}/connections`);
      const platformRow = page.locator('.version-row').filter({ has: page.getByRole('link', { name: 'Ada', exact: true }) });
      await expect(platformRow).toContainText('1 open');
      await expect(platformRow.locator('.agent-activity')).toContainText('No activity yet');
      const beaRow = page.locator('.version-row').filter({ has: page.getByRole('link', { name: 'Bea', exact: true }) });
      await expect(beaRow.locator('.agent-activity time')).toHaveAttribute('datetime', /T/);
      await expect(beaRow.getByRole('link', { name: 'Check the build pipeline' })).toHaveAttribute('href', '/tasks/' + taken.id);
      await page.getByRole('link', { name: 'Bea', exact: true }).click();
      await expect(detail).toContainText('0 open');
      await expect(detail).toContainText('1 in progress');
      await expect(page.locator('.agent-view .list').getByRole('link', { name: /Check the build pipeline/ })).toBeVisible();
      expect(await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth)).toBeLessThanOrEqual(1);
      await page.screenshot({ path: info.outputPath('agent-workload.png') });
      await page.goto(`${env.base}/map`);
      const mapAgent = page.locator('.platform-agents > li').filter({ has: page.getByRole('link', { name: 'Bea', exact: true }) });
      await expect(mapAgent.locator('.agent-activity time')).toHaveAttribute('datetime', /T/);
      await expect(mapAgent.getByRole('link', { name: 'Check the build pipeline' })).toHaveAttribute('href', '/tasks/' + taken.id);
      expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
    } finally {
      await client.close();
    }
  } finally {
    await env.close();
  }
});
