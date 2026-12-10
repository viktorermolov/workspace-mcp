import { expect, test, type Page } from '@playwright/test';
import { mkdirSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { call, connectAgent, registerOwner, startService, type Browser, type TestEnv } from '../test/helpers/harness.ts';

type Client = Awaited<ReturnType<typeof connectAgent>>['client'];
const WHO = { claimed_role: 'writer', agent: 'ada' };

/**
 * A synthetic workspace with one item in every Inbox section (redesign spec 3.2): a task for the owner, an
 * agent reply on a task the owner commented on, an answered review thread, an instruction change, a blocked
 * task, two items waiting on the agent and ordinary changes.
 */
async function seed(env: TestEnv, owner: Browser, client: Client) {
  await owner.json('/api/owner/projects', { json: { name: 'Atlas launch', slug: 'atlas' } });
  const asked = await call<{ id: string }>(client, 'save_task', {
    title: 'Choose the launch date', description: 'Pick Monday or Tuesday.', role: 'writer', project: 'atlas', for_owner: true, ...WHO,
  });
  await call(client, 'comment_task', { id: asked.id, body: 'Monday works for the press list.', ...WHO });
  const replied = await call<{ id: string }>(client, 'save_task', { title: 'Draft the announcement', role: 'writer', project: 'atlas', ...WHO });
  await owner.json(`/api/owner/tasks/${replied.id}/comment`, { json: { body: 'Keep it short.' } });
  await call(client, 'comment_task', { id: replied.id, body: 'Shortened to 120 words.', ...WHO });
  const role = await owner.json<{ id: string }>('/api/owner/entity/role/writer');
  const answered = await owner.json<{ id: string }>('/api/owner/reviews', { json: { target_type: 'role', target_id: role.id, field: 'instruction', body: 'Name the reviewer.' } });
  await call(client, 'reply_review_comment', { id: answered.id, body: 'Added a reviewer line.', status: 'answered', ...WHO });
  const current = await call<{ id: string; rev: number }>(client, 'get', { type: 'role', id: 'writer', ...WHO });
  await call(client, 'save_role', { id: current.id, rev: current.rev, instruction: 'Write launch copy. Name the reviewer.', ...WHO });
  await call(client, 'save_task', { title: 'Publish the page', role: 'writer', status: 'blocked', blocking_reason: 'Needs the domain key', ...WHO });
  const budget = await call<{ id: string }>(client, 'save_task', { title: 'Confirm the budget', role: 'writer', for_owner: true, ...WHO });
  await owner.json(`/api/owner/tasks/${budget.id}/comment`, { json: { body: 'Approved up to the old amount.' } });
  const open = await owner.json<{ id: string }>('/api/owner/reviews', { json: { target_type: 'role', target_id: role.id, field: 'instruction', body: 'Shorten the intro.' } });
  return { asked: asked.id, replied: replied.id, answered: answered.id, open: open.id };
}

async function connect(env: TestEnv, owner: Browser) {
  await owner.json('/api/owner/roles', { json: { name: 'Writer', slug: 'writer', instruction: 'Write launch copy.' } });
  const { client } = await connectAgent(env, owner, 'Example platform');
  const { connections } = await owner.json<{ connections: { client_id: string; name: string }[] }>('/api/owner/connections');
  const platform = connections.find((c) => c.name === 'Example platform')!.client_id;
  await owner.json(`/api/owner/connections/${encodeURIComponent(platform)}/roles`, { json: { roles: ['writer'], confirm: true } });
  await owner.json('/api/owner/agents', { json: { name: 'Ada', platform, roles: ['writer'] } });
  return client;
}

const badge = (page: Page, phone: boolean) =>
  page.locator(phone ? 'nav.tabbar' : 'nav.sidebar').getByRole('link', { name: 'Inbox', exact: true }).locator('.count');
const needsYouCount = (page: Page) => page.locator('.inbox-group-head .ui-section-count');
const row = (page: Page, title: string) => page.locator('.inbox-row').filter({ hasText: title });
const noSideScroll = async (page: Page) =>
  expect(await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth)).toBeLessThanOrEqual(1);

async function capture(page: Page, name: string) {
  const shots = process.env.SCREENSHOT_DIR;
  if (!shots) return;
  mkdirSync(shots, { recursive: true });
  for (const theme of ['light', 'dark'] as const) {
    await page.evaluate((mode) => document.documentElement.setAttribute('data-theme', mode), theme);
    await page.screenshot({ path: join(shots, `370-${name}-${page.viewportSize()!.width}-${theme}.png`), fullPage: false });
  }
  await page.evaluate(() => document.documentElement.removeAttribute('data-theme'));
}

test('Inbox: sections in order, a badge equal to Needs you, mark as read, and resolved threads (#370)', async ({ page, context }, info) => {
  const phone = info.project.name === 'phone';
  await page.setViewportSize(phone ? { width: 375, height: 812 } : { width: 1280, height: 800 });
  const env = await startService({ adminChannel: false, env: { UI_DIR: resolve('dist/ui') } });
  try {
    const owner = (await registerOwner(env)).browser;
    const client = await connect(env, owner);
    try {
      const ids = await seed(env, owner, client);
      await context.addCookies([...owner.cookies].map(([name, value]) => ({ name, value, url: env.base })));

      await test.step('one page with the groups and sections of spec 3.2, and no tabs or chips', async () => {
        await page.goto(`${env.base}/inbox`);
        await expect(page.getByRole('heading', { name: 'Inbox', exact: true, level: 1 })).toBeVisible();
        await expect(page.getByText('Everything waiting for you.', { exact: true })).toBeVisible();
        const headings = page.locator('main .inbox').getByRole('heading', { level: 2 });
        await expect(headings).toHaveText(['Needs you', 'In progress', 'Blocked tasks', 'Waiting on agents', 'Other changes']);
        await expect(page.locator('.inbox-group').getByRole('heading', { level: 3 }))
          .toHaveText(['Tasks for you', 'Replies on tasks', 'Replies to your comments']);
        // Changes to rules and instructions are read on the agent's page, not here (#503).
        await expect(page.getByRole('heading', { name: 'Changes to rules and instructions' })).toHaveCount(0);
        await expect(page.getByRole('heading', { name: 'Needs you', level: 2 })).toBeVisible();
        await expect(page.getByRole('heading', { name: 'Tasks for you', level: 3 })).toBeVisible();
        await expect(page.getByRole('navigation', { name: 'Inbox views' })).toHaveCount(0);
        await expect(page.getByRole('navigation', { name: 'Review status' })).toHaveCount(0);
        await expect(page.getByText('reviewed', { exact: false })).toHaveCount(0);

        // The badge is the Needs you count: one task for you, one reply, one answered thread (no instruction change).
        await expect(needsYouCount(page)).toHaveText('3');
        await expect(badge(page, phone)).toHaveText('3');

        const asked = row(page, 'Choose the launch date');
        await expect(asked.getByRole('link')).toHaveAttribute('href', `/tasks/${ids.asked}#conversation`);
        await expect(asked).toContainText('Atlas launch');
        await expect(asked).toContainText('From Ada · Example platform');
        await expect(asked).toContainText('Monday works for the press list.');
        const replied = row(page, 'Draft the announcement');
        await expect(replied).toContainText('Reply from Ada · Example platform');
        await expect(replied).toContainText('Shortened to 120 words.');
        await expect(page.locator(`#${ids.answered}`)).toContainText('Added a reviewer line.');
        // In progress lists the open tasks by agent, with their stage.
        await expect(page.getByRole('region', { name: 'In progress' }).locator('.cw-task').first()).toBeVisible();
        await expect(row(page, 'Publish the page')).toContainText('Blocked: Needs the domain key');
        await expect(row(page, 'Publish the page').getByRole('button', { name: 'Mark as read' })).toHaveCount(0);

        // Waiting on agents is collapsed and does not count.
        const waiting = page.getByRole('region', { name: 'Waiting on agents' });
        await expect(waiting.locator('.ui-section-count')).toHaveText('2');
        await expect(waiting.getByText('Confirm the budget')).toHaveCount(0);
        await waiting.getByRole('button', { name: /what agents still have to answer/ }).click();
        await expect(row(page, 'Confirm the budget')).toBeVisible();
        await expect(page.locator(`#${ids.open}`)).toContainText('Shorten the intro.');
        await waiting.getByRole('button', { name: /what agents still have to answer/ }).click();

        const other = page.locator('#changes');
        await expect(other.getByRole('button', { name: /^\d+ other changes? by agents since you last looked/ })).toHaveAttribute('aria-expanded', 'false');
        await expect(page.getByRole('link', { name: 'Resolved threads', exact: true })).toHaveAttribute('href', '/inbox/resolved');
        await noSideScroll(page);
        if (phone) {
          const bar = (await page.locator('.tabbar').boundingBox())!;
          expect(Math.abs(bar.y + bar.height - 812)).toBeLessThanOrEqual(1);
          const read = row(page, 'Choose the launch date').getByRole('button', { name: 'Mark as read' });
          expect((await read.boundingBox())!.height).toBeGreaterThanOrEqual(44);
        }
        await capture(page, 'inbox');
        await other.getByRole('button', { name: /other changes? by agents/ }).click();
        await other.scrollIntoViewIfNeeded();
        await expect(other.locator('.inbox-change').first()).toBeVisible();
        await capture(page, 'inbox-changes');
      });

      await test.step('Mark as read reads only up to the comment shown: a comment that arrives meanwhile stays unread', async () => {
        await page.goto(`${env.base}/inbox`);
        const replied = row(page, 'Draft the announcement');
        await expect(replied).toContainText('Shortened to 120 words.');
        // The agent answers again while the page is open.
        await call(client, 'comment_task', { id: ids.replied, body: 'Also added a quote from the lead.', ...WHO });
        await replied.getByRole('button', { name: 'Mark as read' }).click();
        await expect(replied).toContainText('Also added a quote from the lead.');
        await expect(needsYouCount(page)).toHaveText('3');
        await expect(badge(page, phone)).toHaveText('3');
        await replied.getByRole('button', { name: 'Mark as read' }).click();
        await expect(replied).toHaveCount(0);
        await expect(page.getByRole('heading', { name: 'Replies on tasks' })).toHaveCount(0);
        await expect(needsYouCount(page)).toHaveText('2');
        await expect(badge(page, phone)).toHaveText('2');
      });

      await test.step('a row opens the conversation with the composer focused, and Mark as read sits beside it', async () => {
        await row(page, 'Choose the launch date').getByRole('link').click();
        await expect(page).toHaveURL(`${env.base}/tasks/${ids.asked}#conversation`);
        const composer = page.getByRole('textbox', { name: 'Add a comment' });
        await expect(composer).toBeFocused();
        await expect(page.getByRole('link', { name: 'Back to Inbox' })).toBeVisible();
        const read = page.getByRole('region', { name: 'Conversation' }).getByRole('button', { name: 'Mark as read' });
        await expect(read).toBeVisible();
        await noSideScroll(page);
        await capture(page, 'task-conversation');
        await read.click();
        await expect(read).toHaveCount(0);
        await expect(badge(page, phone)).toHaveText('1');
        await page.getByRole('link', { name: 'Back to Inbox' }).click();
        await expect(page.getByRole('heading', { name: 'Tasks for you' })).toHaveCount(0);
        await expect(needsYouCount(page)).toHaveText('1');
      });

      await test.step('Mark all changes as seen confirms with the count; the Needs you count stays', async () => {
        const other = page.locator('#changes');
        let question = '';
        page.once('dialog', (dialog) => {
          question = dialog.message();
          void dialog.accept();
        });
        await other.getByRole('button', { name: 'Mark all changes as seen' }).click();
        await expect(page.locator('#changes')).toHaveCount(0);
        expect(question).toMatch(/^Mark all \d+ changes as seen\?$/);
        await expect(needsYouCount(page)).toHaveText('1');
        await expect(badge(page, phone)).toHaveText('1');
      });

      await test.step('the agent page links each instruction to what changed (#503)', async () => {
        await page.goto(`${env.base}/agents/ada`);
        await expect(page.getByRole('link', { name: 'What changed' }).first()).toHaveAttribute('href', /^\/history\/(role\/|rules)/);
        await page.goto(`${env.base}/inbox`);
      });

      await test.step('a resolved thread leaves the Inbox and is kept on Resolved threads', async () => {
        const thread = page.locator(`#${ids.answered}`);
        await thread.getByRole('button', { name: 'Resolve', exact: true }).click();
        await expect(thread).toHaveCount(0);
        await expect(needsYouCount(page)).toHaveText('0');
        await expect(page.getByText('Nothing is waiting for you.', { exact: true })).toBeVisible();
        await expect(badge(page, phone)).toHaveCount(0);

        await page.getByRole('link', { name: 'Resolved threads', exact: true }).click();
        await expect(page).toHaveURL(`${env.base}/inbox/resolved`);
        await expect(page.getByRole('heading', { name: 'Resolved threads', exact: true, level: 1 })).toBeVisible();
        await expect(page.getByRole('link', { name: 'Back to Inbox' })).toBeVisible();
        const resolved = page.locator(`#${ids.answered}`);
        await expect(resolved).toContainText('Name the reviewer.');
        await expect(resolved.getByText('resolved', { exact: true })).toBeVisible();
        await noSideScroll(page);
        await capture(page, 'resolved');
        await resolved.getByRole('button', { name: 'Reopen' }).click();
        await expect(resolved).toHaveCount(0);
        await expect(page.getByText('No resolved threads yet. Threads you resolve in Inbox are kept here.')).toBeVisible();
      });
    } finally {
      await client.close();
    }
  } finally {
    await env.close();
  }
});

test('Inbox old addresses: Approvals, tabs and status chips open the one page (#370)', async ({ page, context }, info) => {
  await page.setViewportSize(info.project.name === 'phone' ? { width: 375, height: 812 } : { width: 1280, height: 800 });
  const env = await startService({ adminChannel: false, env: { UI_DIR: resolve('dist/ui') } });
  try {
    const owner = (await registerOwner(env)).browser;
    const client = await connect(env, owner);
    try {
      const ids = await seed(env, owner, client);
      await context.addCookies([...owner.cookies].map(([name, value]) => ({ name, value, url: env.base })));
      for (const [from, to, heading] of [
        ['/changes', '/inbox#changes', 'Inbox'],
        ['/changes?tab=feed#change-1', '/inbox#changes', 'Inbox'],
        ['/inbox?tab=changes', '/inbox#changes', 'Inbox'],
        [`/reviews?status=open#${ids.open}`, `/inbox#${ids.open}`, 'Inbox'],
        ['/inbox?status=answered', '/inbox', 'Inbox'],
        ['/reviews?status=resolved', '/inbox/resolved', 'Resolved threads'],
        ['/inbox?status=resolved', '/inbox/resolved', 'Resolved threads'],
      ] as const) {
        await page.goto(env.base + from);
        await expect(page).toHaveURL(env.base + to);
        await expect(page.getByRole('heading', { name: heading, exact: true, level: 1 })).toBeVisible();
      }
      // A permalink to a thread waiting on agents opens that section.
      await page.goto(`${env.base}/inbox#${ids.open}`);
      await expect(page.locator(`#${ids.open}`)).toContainText('Shorten the intro.');
      await page.goto(`${env.base}/inbox#changes`);
      await expect(page.locator('#changes')).toBeInViewport();
    } finally {
      await client.close();
    }
  } finally {
    await env.close();
  }
});
