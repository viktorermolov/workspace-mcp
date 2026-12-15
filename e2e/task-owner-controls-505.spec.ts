import { expect, test, type Page, pageLoaded } from './loaded.ts';
import { resolve } from 'node:path';
import { call, connectAgent, registerOwner, startService } from '../test/helpers/harness.ts';

const PLATFORM = 'Example platform';
const WHO = { claimed_role: 'writer', agent: 'ada' };

const noSideScroll = async (page: Page) => {
  await pageLoaded(page);
  expect(await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth)).toBeLessThanOrEqual(1);
};

test('the owner comments, reprioritises and reassigns a task on its page, and the list shows its comments (#505)', async ({ page, context }, info) => {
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
      const task = await call<{ id: string }>(client, 'save_task', { title: 'Draft the announcement', role: 'writer', for_agent: 'ada', ...WHO });
      await call(client, 'comment_task', { id: task.id, body: 'Started the draft.', ...WHO });
      await context.addCookies([...owner.cookies].map(([name, value]) => ({ name, value, url: env.base })));

      await test.step('the conversation comes right after the description', async () => {
        await page.goto(`${env.base}/tasks/${task.id}`);
        const headings = page.locator('.task-main h2');
        await expect(headings).toHaveText(['Description', 'Conversation', 'Checklist', 'Dependencies']);
        await expect(page.getByRole('textbox', { name: 'Add a comment' })).toBeVisible();
      });

      await test.step('a comment is added from the page', async () => {
        await page.getByRole('textbox', { name: 'Add a comment' }).fill('Please keep it under 100 words.');
        await page.getByRole('button', { name: 'Comment', exact: true }).click();
        await expect(page.getByText('Please keep it under 100 words.')).toBeVisible();
      });

      await test.step('priority and assignee change in place', async () => {
        await page.getByRole('combobox', { name: 'Priority' }).selectOption('urgent');
        await expect(page.locator('.task-detail-summary')).toContainText('urgent');
        await page.getByRole('combobox', { name: 'Assigned to' }).selectOption('bea');
        await expect(page.getByRole('combobox', { name: 'Assigned to' })).toHaveValue('bea');
        const saved = await owner.json<{ for_agent: string; priority: string }>(`/api/owner/entity/task/${task.id}`);
        expect([saved.for_agent, saved.priority]).toEqual(['bea', 'urgent']);
        await noSideScroll(page);
      });

      await test.step('the Tasks list says how many comments a task has', async () => {
        await page.goto(`${env.base}/tasks`);
        await expect(page.locator('.task-row').filter({ hasText: 'Draft the announcement' })).toContainText('2 comments');
      });
    } finally {
      await client.close();
    }
  } finally {
    await env.close();
  }
});
