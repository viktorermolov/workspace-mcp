import { expect, test, type Page, pageLoaded } from './loaded.ts';
import { resolve } from 'node:path';
import { call, connectAgent, registerOwner, startService } from '../test/helpers/harness.ts';

const PLATFORM = 'Example platform';
const WHO = { claimed_role: 'writer', agent: 'ada' };

const noSideScroll = async (page: Page) => {
  await pageLoaded(page);
  expect(await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth)).toBeLessThanOrEqual(1);
};

test('an agent page lists every open task it holds, and Team says how many by stage (#507)', async ({ page, context }, info) => {
  const phone = info.project.name === 'phone';
  await page.setViewportSize(phone ? { width: 375, height: 812 } : { width: 1280, height: 800 });
  const env = await startService({ adminChannel: false, env: { UI_DIR: resolve('dist/ui') } });
  try {
    const owner = (await registerOwner(env)).browser;
    await owner.json('/api/owner/roles', { json: { name: 'Writer', slug: 'writer', instruction: 'Write launch copy.' } });
    const { client } = await connectAgent(env, owner, PLATFORM);
    try {
      const { connections } = await owner.json<{ connections: { client_id: string; name: string }[] }>('/api/owner/connections');
      const platform = connections.find((c) => c.name === PLATFORM)!.client_id;
      await owner.json(`/api/owner/connections/${encodeURIComponent(platform)}/roles`, { json: { roles: ['writer'], confirm: true } });
      for (const name of ['Ada', 'Bea']) await owner.json('/api/owner/agents', { json: { name, platform, roles: ['writer'] } });
      for (let i = 1; i <= 5; i++) await call(client, 'save_task', { title: `Chapter ${i}`, role: 'writer', for_agent: 'ada', ...WHO });
      await call(client, 'save_task', { title: 'Publish the page', role: 'writer', for_agent: 'ada', status: 'blocked', blocking_reason: 'Needs the domain key', ...WHO });
      await context.addCookies([...owner.cookies].map(([name, value]) => ({ name, value, url: env.base })));

      await test.step('Team: each agent row says what it holds by stage', async () => {
        await page.goto(`${env.base}/team`);
        const ada = page.getByRole('list', { name: `Agents on ${PLATFORM}` }).locator('.team-agent').filter({ hasText: 'Ada' });
        await expect(ada).toContainText('1 blocked · 5 open');
        await expect(page.getByRole('list', { name: `Agents on ${PLATFORM}` }).locator('.team-agent').filter({ hasText: 'Bea' })).not.toContainText('open');
      });

      await test.step('the agent page starts with every open task, beyond the three recent ones', async () => {
        await page.goto(`${env.base}/agents/ada`);
        const open = page.getByRole('region', { name: 'Open tasks' });
        await expect(open.locator('.ui-section-count')).toHaveText('6');
        await expect(open.locator('.cw-task')).toHaveCount(6);
        await expect(open.locator('.cw-task').first()).toContainText('Publish the page');
        await expect(open.getByRole('link', { name: 'In the task list' })).toHaveAttribute('href', '/tasks?agent=ada');
        // It comes before the instructions.
        const a = (await open.boundingBox())!;
        const b = (await page.getByRole('heading', { name: 'Instructions' }).boundingBox())!;
        expect(a.y).toBeLessThan(b.y);
        await noSideScroll(page);
        await open.locator('.cw-task').first().getByRole('link').click();
        await expect(page.getByRole('heading', { name: 'Publish the page', level: 1 })).toBeVisible();
      });

      await test.step('an agent with nothing open says so', async () => {
        await page.goto(`${env.base}/agents/bea`);
        await expect(page.getByRole('region', { name: 'Open tasks' }).locator('.empty')).toContainText('No open tasks');
      });
    } finally {
      await client.close();
    }
  } finally {
    await env.close();
  }
});
