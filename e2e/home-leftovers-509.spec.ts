import { resolve } from 'node:path';
import { expect, test, type Page, pageLoaded } from './loaded.ts';
import { call, connectAgent, registerOwner, startService } from '../test/helpers/harness.ts';

/**
 * Small leftovers of the Home UX pass (#504, #506, #508), as Home and the agent page stand since decision 0014: a long
 * agent name fits on the board, no raw id on a phone, and the agent page has no Workload section.
 */

const noSideScroll = async (page: Page) => {
  await pageLoaded(page);
  expect(await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth)).toBeLessThanOrEqual(1);
};

test('Home rows fit with a long agent name; phone task header fits; the agent page has no Workload (#504, #506, #508, 0014)', async ({ page, context }, info) => {
  const phone = info.project.name === 'phone';
  await page.setViewportSize(phone ? { width: 375, height: 812 } : { width: 1280, height: 800 });
  const env = await startService({ adminChannel: false, env: { UI_DIR: resolve('dist/ui') } });
  try {
    const owner = (await registerOwner(env)).browser;
    await owner.json('/api/owner/roles', { json: { name: 'Builder', slug: 'builder', instruction: 'Build things.' } });
    const { client } = await connectAgent(env, owner, 'Example platform');
    const { connections } = await owner.json<{ connections: { client_id: string; name: string }[] }>('/api/owner/connections');
    const platform = connections.find((c) => c.name === 'Example platform')!.client_id;
    await owner.json(`/api/owner/connections/${encodeURIComponent(platform)}/roles`, { json: { roles: ['builder'], confirm: true } });
    const agent = await owner.json<{ id: string }>('/api/owner/agents', { json: { name: 'Coordinator of the very long agent name', platform, roles: ['builder'] } });
    await owner.json('/api/owner/projects', { json: { name: 'Clipstay', slug: 'clipstay' } });
    await call(client, 'save_task', { title: 'Choose the launch date', role: 'builder', project: 'clipstay', for_owner: true, for_agent: '*', claimed_role: 'builder', agent: 'coordinator-of-the-very-long-agent-name' });
    const task = await owner.json<{ id: string }>('/api/owner/tasks', { json: { title: 'Write the press release', role: 'builder', project: 'clipstay', for_agent: '*' } });
    await context.addCookies([...owner.cookies].map(([name, value]) => ({ name, value, url: env.base })));

    await test.step('Home: the Waiting for you row names the long agent and nothing runs off the screen', async () => {
      await page.goto(env.base);
      const waiting = page.getByRole('region', { name: 'Waiting for you', exact: true });
      await expect(waiting.getByText('Choose the launch date')).toBeVisible();
      await expect(waiting.locator('.board-task')).toContainText('From Coordinator of the very long agent name · Example platform · for you');
      const title = waiting.getByRole('link', { name: /Choose the launch date/ });
      if (phone) expect((await title.boundingBox())!.height).toBeGreaterThanOrEqual(43.5);
      // The old tiles and the Home "Mark as read" button are gone with the reporting sections (0014).
      await expect(page.locator('.home-tile')).toHaveCount(0);
      await expect(waiting.getByRole('button', { name: 'Mark as read' })).toHaveCount(0);
      await pageLoaded(page);
      if (phone) {
        await page.setViewportSize({ width: 320, height: 700 });
        await noSideScroll(page);
        await page.setViewportSize({ width: 375, height: 812 });
      }
      await noSideScroll(page);
    });

    await test.step('Task header: no raw id on a phone', async () => {
      await page.goto(`${env.base}/tasks/${task.id}`);
      // Wait for the task's own title, not the "Task" placeholder: before the task loads the id is absent,
      // so the phone's toBeHidden() would pass without checking anything.
      await expect(page.getByRole('heading', { level: 1, name: 'Write the press release', exact: true })).toBeVisible();
      const id = page.locator('.task-detail-summary code');
      if (phone) await expect(id).toBeHidden();
      else await expect(id).toBeVisible();
    });

    await test.step('Agent page: no Workload section, and the page does not scroll sideways', async () => {
      await page.goto(`${env.base}/agents/${agent.id}`);
      await expect(page.getByRole('heading', { level: 1, name: 'Coordinator of the very long agent name', exact: true })).toBeVisible();
      await expect(page.locator('.workload-detail')).toHaveCount(0);
      await expect(page.getByRole('heading', { name: 'Workload' })).toHaveCount(0);
      await expect(page.getByRole('region', { name: 'Description', exact: true })).toBeVisible();
      await noSideScroll(page);
    });
  } finally {
    await env.close();
  }
});
