import { mkdirSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { expect, test, type Locator, type Page, pageLoaded } from './loaded.ts';
import { call, connectAgent, registerOwner, startService } from '../test/helpers/harness.ts';

async function capture(page: Page, name: string, scrollTo?: Locator) {
  const dir = process.env.SCREENSHOT_DIR;
  if (!dir) return;
  mkdirSync(join(dir, 'command-center'), { recursive: true });
  if (scrollTo) await scrollTo.scrollIntoViewIfNeeded();
  for (const theme of ['light', 'dark'] as const) {
    await page.evaluate((t) => document.documentElement.setAttribute('data-theme', t), theme);
    const { width, height } = page.viewportSize()!;
    await page.screenshot({ path: join(dir, 'command-center', `${name}-${width}x${height}-${theme}.png`), fullPage: false });
  }
  await page.evaluate(() => document.documentElement.removeAttribute('data-theme'));
}

test('the phone and desktop command center show real progress and only actionable requests, and retain a draft through live events', async ({ page, context }, info) => {
  const phone = info.project.name === 'phone';
  await page.setViewportSize(phone ? { width: 375, height: 812 } : { width: 1280, height: 800 });
  const env = await startService({ adminChannel: false, env: { UI_DIR: resolve('dist/ui') } });
  try {
    const owner = (await registerOwner(env)).browser;
    const { client } = await connectAgent(env, owner, 'Example platform');
    try {
      const { connections } = await owner.json<{ connections: { client_id: string; name: string }[] }>('/api/owner/connections');
      const platform = connections.find((p) => p.name === 'Example platform')!.client_id;
      await owner.json('/api/owner/agents', { json: { name: 'Ada', platform } });
      await owner.json('/api/owner/agents', { json: { name: 'Bea', platform } });
      await context.addCookies([...owner.cookies].map(([name, value]) => ({ name, value, url: env.base })));
      await page.goto(env.base);
      if (phone) await page.locator('nav.tabbar').getByRole('button', { name: 'New task' }).click();
      else {
        await page.locator('nav.sidebar').getByRole('link', { name: 'Tasks', exact: true }).click();
        await page.locator('.page-actions').getByRole('button', { name: 'New task' }).click();
      }
      await page.getByRole('textbox', { name: 'Title', exact: true }).fill('Prepare launch notes');
      await expect(page.getByRole('combobox', { name: 'Role', exact: true })).toHaveValue('');
      await page.getByRole('combobox', { name: 'For agent', exact: true }).selectOption('ada');
      await page.getByRole('button', { name: 'Create task' }).click();
      await expect(page).toHaveURL(/\/tasks\/task_/);
      const task = { id: decodeURIComponent(new URL(page.url()).pathname.split('/').pop()!) };
      // Any active agent can receive a roleless task, including an inline re-assignment.
      const assigned = page.getByRole('combobox', { name: 'Assigned to' });
      await expect(assigned).toHaveValue('ada');
      await assigned.selectOption('bea');
      await expect(assigned).toHaveValue('bea');
      await expect.poll(async () => (await owner.json<{ for_agent: string }>(`/api/owner/entity/task/${task.id}`)).for_agent).toBe('bea');
      await assigned.selectOption('ada');
      await expect.poll(async () => (await owner.json<{ for_agent: string }>(`/api/owner/entity/task/${task.id}`)).for_agent).toBe('ada');
      await call(client, 'claim_task', { id: task.id, agent: 'ada' });
      await call(client, 'comment_task', { id: task.id, kind: 'progress', body: 'Drafted the introduction.', agent: 'ada' });
      await page.goto(env.base);
      const needs = page.getByRole('region', { name: 'Needs you', exact: true });
      const ada = page.getByRole('region', { name: 'Ada', exact: true });
      await expect(needs.locator('.ui-section-count')).toHaveText('0');
      await expect(ada).toContainText('Drafted the introduction.');
      await expect(ada).toContainText('Latest progress');
      await expect(ada).toContainText('Claimed');
      await expect(page.getByRole('region', { name: 'Bea', exact: true })).toContainText('No open tasks.');
      await capture(page, 'progress', ada);
      await page.evaluate(() => window.scrollTo(0, 0));

      // A comment to the owner becomes actionable even if no owner comment exists yet.
      await call(client, 'comment_task', { id: task.id, kind: 'question', recipient: 'owner', body: 'Which release date should we use?', agent: 'ada' });
      await expect(needs.locator('.ui-section-count')).toHaveText('1');
      await expect(needs).toContainText('Which release date should we use?');
      await call(client, 'comment_task', { id: task.id, kind: 'progress', body: 'Verified all documents.', agent: 'ada' });
      await expect(ada).toContainText('Verified all documents.');
      await expect(needs).toContainText('Which release date should we use?');
      await expect(needs.locator('.ui-section-count')).toHaveText('1');
      await capture(page, 'home');
      await needs.getByRole('link', { name: /Prepare launch notes/ }).click();
      const conversation = page.getByRole('region', { name: 'Conversation', exact: true });
      await expect(conversation).toContainText('Question');
      await expect(conversation).toContainText('Progress');
      const composer = conversation.getByRole('textbox', { name: 'Add a comment' });
      await composer.fill('Friday would be ideal.');
      await call(client, 'comment_task', { id: task.id, kind: 'progress', body: 'Prepared the release summary.', agent: 'ada' });
      await expect(conversation).toContainText('Prepared the release summary.');
      await expect(composer).toHaveValue('Friday would be ideal.');
      await capture(page, 'conversation', conversation);
      // Posting the answer clears the question, but does not finish the task.
      await conversation.getByRole('button', { name: 'Comment', exact: true }).click();
      await expect(conversation).toContainText('Friday would be ideal.');
      await page.goto(env.base);
      await expect(needs.locator('.ui-section-count')).toHaveText('0');

      const review = await owner.json<{ id: string }>('/api/owner/tasks', { json: { title: 'Review the release summary', for_agent: 'ada' } });
      await call(client, 'claim_task', { id: review.id, agent: 'ada' });
      const current = await call<{ rev: number }>(client, 'get', { type: 'task', id: review.id, agent: 'ada' });
      await call(client, 'save_task', { id: review.id, rev: current.rev, status: 'in_review', result: 'Release summary is complete.', agent: 'ada' });
      await expect(needs.locator('.ui-section-count')).toHaveText('1');
      await expect(needs).toContainText('Ready for review');
      await needs.getByRole('link', { name: 'Open inbox' }).click();
      await capture(page, 'inbox');
      const ready = page.locator('.inbox-row').filter({ hasText: 'Review the release summary' });
      await expect(ready).toContainText('Ready for review');
      await expect(ready.getByRole('button', { name: 'Mark as read' })).toHaveCount(0);
      await ready.getByRole('link').click();
      await expect(page.getByRole('region', { name: 'Result', exact: true })).toContainText('Release summary is complete.');
      await expect(page.getByRole('region', { name: 'Conversation', exact: true }).getByRole('button', { name: 'Mark as read' })).toHaveCount(0);
      await capture(page, 'review');
      await page.getByRole('combobox', { name: 'Status', exact: true }).selectOption('done');
      await expect(page.getByRole('combobox', { name: 'Status', exact: true })).toHaveValue('done');
      await page.goto(env.base);
      await expect(needs.locator('.ui-section-count')).toHaveText('0');
      await expect(page.getByRole('region', { name: 'Recent results', exact: true })).toContainText('Release summary is complete.');
      await capture(page, 'results', page.getByRole('region', { name: 'Recent results', exact: true }));
      await page.locator(phone ? 'nav.tabbar' : 'nav.sidebar').getByRole('link', { name: 'Team', exact: true }).click();
      await expect(page.getByRole('heading', { name: 'Team', level: 1 })).toBeVisible();
      await pageLoaded(page);
      await capture(page, 'team');
      expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(page.viewportSize()!.width + 1);
      if (phone) {
        const nav = (await page.locator('nav.tabbar').boundingBox())!;
        expect(nav.y + nav.height).toBeCloseTo(812, 0);
      }
    } finally {
      await client.close();
    }
  } finally {
    await env.close();
  }
});
