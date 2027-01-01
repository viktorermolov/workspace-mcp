import { expect, test, type Locator, type Page, pageLoaded } from './loaded.ts';
import { mkdirSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { run, tx } from '../src/db/db.ts';
import { recordEvent } from '../src/domain/core.ts';
import { call, connectAgent, registerOwner, startService, type Browser, type TestEnv } from '../test/helpers/harness.ts';

type Client = Awaited<ReturnType<typeof connectAgent>>['client'];
const WHO = { claimed_role: 'writer', agent: 'ada' };
/** Writer has three agents, so a new Writer task names one or, as here, any of them (#181). */
const ANY = { for_agent: '*' };
const PLATFORM = 'Example platform';

/** Ada, Bea and Cleo on one platform, all taking the Writer role. */
async function connect(env: TestEnv, owner: Browser) {
  await owner.json('/api/owner/roles', { json: { name: 'Writer', slug: 'writer', instruction: 'Write launch copy.' } });
  const { client } = await connectAgent(env, owner, PLATFORM);
  const { connections } = await owner.json<{ connections: { client_id: string; name: string }[] }>('/api/owner/connections');
  const platform = connections.find((c) => c.name === PLATFORM)!.client_id;
  await owner.json(`/api/owner/connections/${encodeURIComponent(platform)}/roles`, { json: { roles: ['writer'], confirm: true } });
  for (const name of ['Ada', 'Bea', 'Cleo']) await owner.json('/api/owner/agents', { json: { name, platform, roles: ['writer'] } });
  return client;
}

const pause = () => new Promise((done) => setTimeout(done, 15));

/**
 * A synthetic workspace with data for every Home section (redesign spec 3.1): four Needs you items (two tasks
 * for the owner, a reply on a task, an answered review thread), tasks in every open status, two projects with
 * stages, agents working, recently active and long idle, and routines failing and scheduled.
 */
async function seed(env: TestEnv, owner: Browser, client: Client) {
  await owner.json('/api/owner/projects', { json: { name: 'Atlas launch', slug: 'atlas', stage: 'on_staging', live_version: '1.2.0', next_version: '1.3.0' } });
  await owner.json('/api/owner/projects', { json: { name: 'Beacon', slug: 'beacon', stage: 'idea' } });
  await call(client, 'save_task', { title: 'Choose the launch date', role: 'writer', project: 'atlas', for_owner: true, ...ANY, ...WHO });
  await pause();
  await call(client, 'save_task', { title: 'Pick the venue', role: 'writer', project: 'atlas', for_owner: true, ...ANY, ...WHO });
  await pause();
  const replied = await call<{ id: string }>(client, 'save_task', { title: 'Draft the announcement', role: 'writer', project: 'atlas', ...ANY, ...WHO });
  await owner.json(`/api/owner/tasks/${replied.id}/comment`, { json: { body: 'Keep it short.' } });
  await call(client, 'comment_task', { id: replied.id, body: 'Shortened to 120 words.', ...WHO });
  await pause();
  const role = await owner.json<{ id: string }>('/api/owner/entity/role/writer');
  const thread = await owner.json<{ id: string }>('/api/owner/reviews', { json: { target_type: 'role', target_id: role.id, field: 'instruction', body: 'Name the reviewer.' } });
  await call(client, 'reply_review_comment', { id: thread.id, body: 'Added a reviewer line.', status: 'answered', ...WHO });
  await call(client, 'save_task', { title: 'Publish the page', role: 'writer', project: 'atlas', status: 'blocked', blocking_reason: 'Needs the domain key', ...ANY, ...WHO });
  await owner.json('/api/owner/tasks', { json: { title: 'Review the copy', role: 'writer', project: 'atlas', status: 'in_review', ...ANY } });
  const teaser = await owner.json<{ id: string }>('/api/owner/tasks', { json: { title: 'Ship the teaser', role: 'writer', project: 'atlas', status: 'done', result: 'The teaser is live.', ...ANY } });
  // #565: done now needs a result, but a task closed before the upgrade can still have none; the board
  // must say so. Clear the result directly to stand in for such a task.
  run(env.svc.db, `UPDATE task SET result = '' WHERE id = ?`, teaser.id);
  const press = await owner.json<{ id: string }>('/api/owner/tasks', { json: { title: 'Write the press release', role: 'writer', project: 'atlas', for_agent: '*' } });
  await call(client, 'claim_task', { id: press.id, ...WHO });

  // Cleo was active an hour ago; Bea last did something two days ago, with no open task.
  const { member_id: memberId } = await owner.json<{ member_id: string }>('/api/owner/me');
  const atlas = await owner.json<{ id: string }>('/api/owner/entity/project/atlas');
  tx(env.svc.db, () => recordEvent(env.svc.db, { kind: 'agent', memberId, agent: 'cleo', role: 'writer' }, 'project', atlas.id, 'fixture.activity', 'Read the launch plan'));
  run(env.svc.db, `INSERT INTO event (member_id, at, actor_kind, entity_type, entity_id, action, summary, agent)
    VALUES (?, ?, 'agent', 'project', ?, 'fixture.activity', 'Read the old plan', 'bea')`, memberId, new Date(Date.now() - 2 * 86_400_000).toISOString(), atlas.id);

  const routine = (name: string, extra: Record<string, unknown>) =>
    owner.json<{ id: string }>('/api/owner/routines', { json: { name, role: 'writer', schedule: 'Daily', timezone: 'UTC', status: 'enabled', ...extra } });
  const failing = await routine('Nightly export', { next_run_at: '2099-01-01T02:00:00.000Z', last_run_at: '2026-12-01T02:00:00.000Z', last_run_status: 'failed', last_run_result: 'Disk full' });
  await routine('Weekly digest', { next_run_at: '2099-02-01T02:00:00.000Z' });
  await routine('Monthly report', { next_run_at: '2099-03-01T02:00:00.000Z' });
  await routine('Quarterly review', { next_run_at: '2099-04-01T02:00:00.000Z' });
  await routine('Yearly audit', { next_run_at: '2099-05-01T02:00:00.000Z' });
  return { failing: failing.id };
}

const noSideScroll = async (page: Page) => {
  await pageLoaded(page);
  expect(await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth)).toBeLessThanOrEqual(1);
};
const box = async (l: Locator) => (await l.boundingBox())!;

/** Viewport captures at the current size in both themes; CI sets SCREENSHOT_DIR outside the repository. */
async function capture(page: Page, name: string, scrollTo?: Locator) {
  const shots = process.env.SCREENSHOT_DIR;
  if (!shots) return;
  mkdirSync(shots, { recursive: true });
  if (scrollTo) await scrollTo.scrollIntoViewIfNeeded();
  for (const theme of ['light', 'dark'] as const) {
    await page.evaluate((mode) => document.documentElement.setAttribute('data-theme', mode), theme);
    await page.screenshot({ path: join(shots, `448-${name}-${page.viewportSize()!.width}-${theme}.png`), fullPage: false });
  }
  await page.evaluate(() => document.documentElement.removeAttribute('data-theme'));
}

test('Home is the board: agents, then Not addressed, Waiting for you and Closed, with no tiles, projects or routines (#448, 0014)', async ({ page, context }, info) => {
  const phone = info.project.name === 'phone';
  await page.setViewportSize(phone ? { width: 375, height: 812 } : { width: 1280, height: 800 });
  const env = await startService({ adminChannel: false, env: { UI_DIR: resolve('dist/ui') } });
  try {
    const owner = (await registerOwner(env)).browser;
    const client = await connect(env, owner);
    try {
      await seed(env, owner, client);
      await context.addCookies([...owner.cookies].map(([name, value]) => ({ name, value, url: env.base })));
      await page.goto(env.base);
      const board = page.locator('main .board');
      const unaddressed = page.getByRole('region', { name: 'Not addressed', exact: true });
      const waiting = page.getByRole('region', { name: 'Your tasks', exact: true });
      const closed = page.getByRole('region', { name: 'Recent results', exact: true });

      await test.step('the header says what the page is for', async () => {
        await expect(page.getByRole('heading', { name: 'Home', exact: true, level: 1 })).toBeVisible();
        await expect(page.locator('main .page-subtitle')).toHaveText('Agent work and results');
      });

      await test.step('one section per agent, then the shared sections; the reporting sections are gone (0014)', async () => {
        const needs = page.getByRole('region', { name: 'Needs you', exact: true });
        await expect(needs.locator('.ui-section-count')).toHaveText('5');
        await expect(needs.locator('.home-attention-list li')).toHaveCount(3);
        await expect(needs).toContainText('Showing 3 of 5 items.');
        expect((await needs.boundingBox())!.y).toBeLessThan((await board.boundingBox())!.y);
        await expect(board.locator(':scope > section > header h2')).toHaveText(['Team', 'Not addressed', 'Your tasks', 'Recent results']);
        await expect(board.locator('.board-agent h3')).toHaveText(['Ada', 'Bea', 'Cleo']);
        for (const gone of ['Current work', 'Projects', 'Routines', 'Personal']) {
          await expect(page.getByRole('region', { name: gone, exact: true }), gone).toHaveCount(0);
        }
        await expect(page.getByRole('navigation', { name: 'At a glance' })).toHaveCount(0);
        await expect(page.getByText(/Failing routines|Nightly export|On staging|Live 1\.2\.0/)).toHaveCount(0);
        await expect(page.getByText(/% done|in progress of|capacity/i)).toHaveCount(0);
        await expect(page.getByText(/Rules changed|Instructions changed/)).toHaveCount(0);
      });

      await test.step('an agent lists the task it holds with what the server recorded; an idle agent says it has none', async () => {
        const ada = page.getByRole('region', { name: 'Ada', exact: true });
        await expect(ada.locator('.board-agent-meta')).toContainText(PLATFORM);
        await expect(ada.locator('.board-agent-meta')).toContainText('1 open');
        const row = ada.locator('.board-task');
        await expect(row).toHaveCount(1);
        await expect(row).toContainText('Write the press release');
        await expect(row.getByRole('list', { name: 'What happened' })).toContainText(/Claimed/);
        const tasks = await owner.json<{ tasks: { id: string; title: string }[] }>('/api/owner/tasks?status=in_progress');
        const press = tasks.tasks.find((t) => t.title === 'Write the press release')!;
        await expect(row.getByRole('link', { name: /Write the press release/ })).toHaveAttribute('href', `/tasks/${press.id}`);
        await expect(ada.getByRole('link', { name: 'Ada', exact: true })).toHaveAttribute('href', '/agents/ada');
        for (const idle of ['Bea', 'Cleo']) {
          const section = page.getByRole('region', { name: idle, exact: true });
          await expect(section.locator('.empty'), idle).toHaveText('No open tasks.');
          await expect(section.locator('.board-agent-meta'), idle).toContainText('0 open');
        }
      });

      await test.step('tasks no agent holds, in priority then age order, each saying who set it', async () => {
        await expect(unaddressed.locator('.ui-section-count')).toHaveText('3');
        await expect(unaddressed.locator('.board-task-title')).toHaveText([/Draft the announcement/, /Publish the page/, /Review the copy/]);
        await expect(unaddressed.locator('.board-task').nth(0)).toContainText(`From Ada · ${PLATFORM} · not addressed`);
        await expect(unaddressed.locator('.board-task').nth(2)).toContainText('From you · not addressed');
      });

      await test.step('Waiting for you: the tasks set for the owner, with a link to the Inbox', async () => {
        await expect(waiting.locator('.ui-section-count')).toHaveText('2');
        await expect(waiting.locator('.board-task-title')).toHaveText([/Choose the launch date/, /Pick the venue/]);
        await expect(waiting.locator('.board-task').nth(0)).toContainText(`From Ada · ${PLATFORM} · for you`);
        await expect(page.getByRole('region', { name: 'Needs you' }).getByRole('link', { name: 'Open inbox', exact: true })).toHaveAttribute('href', '/inbox');
      });

      await test.step('Closed in the last 7 days, with the result or a note that none was written', async () => {
        await expect(closed.locator('.board-task-title')).toHaveText([/Ship the teaser/]);
        await expect(closed.locator('.board-result')).toHaveText('No result written.');
      });

      await test.step(phone ? 'phone: one column, rows at least 44 px, tab bar at the bottom' : 'computer: one column, sections in board order', async () => {
        await pageLoaded(page);
        const sections = await board.locator(':scope > section').all();
        const boxes = await Promise.all(sections.map(box));
        for (let i = 1; i < boxes.length; i++) expect(boxes[i]!.y).toBeGreaterThanOrEqual(boxes[i - 1]!.y + boxes[i - 1]!.height - 1);
        for (const b of boxes) expect(Math.abs(b.x - boxes[0]!.x)).toBeLessThan(1);
        if (phone) {
          for (const b of boxes) expect(b.width).toBeGreaterThan(330);
          for (const link of await page.locator('main .board-task-title').all()) {
            expect((await link.boundingBox())!.height).toBeGreaterThanOrEqual(44);
          }
          const bar = await box(page.locator('.tabbar'));
          expect(Math.abs(bar.y + bar.height - 812)).toBeLessThanOrEqual(1);
        }
        await noSideScroll(page);
      });

      await capture(page, 'home');
      await capture(page, 'home-team', page.getByRole('region', { name: 'Team', exact: true }));
      await capture(page, 'home-closed', closed);
    } finally {
      await client.close();
    }
  } finally {
    await env.close();
  }
});

test('Home empty state: says what will appear there and where to start (#448, 0014)', async ({ page, context }, info) => {
  const phone = info.project.name === 'phone';
  await page.setViewportSize(phone ? { width: 375, height: 812 } : { width: 1280, height: 800 });
  const env = await startService({ adminChannel: false, env: { UI_DIR: resolve('dist/ui') } });
  try {
    const owner = (await registerOwner(env)).browser;
    await context.addCookies([...owner.cookies].map(([name, value]) => ({ name, value, url: env.base })));
    await page.goto(env.base);
    await expect(page.locator('main .home-empty .empty')).toHaveText(
      'No agents and no tasks yet. Connect a platform and add its agents; the tasks they hand each other appear here.',
    );
    await expect(page.locator('.home-tile-danger')).toHaveCount(0);
    await noSideScroll(page);
    await capture(page, 'home-empty');
    await page.getByRole('link', { name: 'Open Agents settings', exact: true }).click();
    await expect(page).toHaveURL(`${env.base}/settings/agents`);
    await expect(page.getByRole('heading', { name: 'Agents', exact: true, level: 1 })).toBeVisible();
  } finally {
    await env.close();
  }
});

test('Home: an agent on several tasks lists each of them, and an owner comment does not move a task off its agent (#503)', async ({ page, context }, info) => {
  const phone = info.project.name === 'phone';
  await page.setViewportSize(phone ? { width: 375, height: 812 } : { width: 1280, height: 800 });
  const env = await startService({ adminChannel: false, env: { UI_DIR: resolve('dist/ui') } });
  try {
    const owner = (await registerOwner(env)).browser;
    const client = await connect(env, owner);
    try {
      for (let i = 1; i <= 6; i++) {
        const t = await call<{ id: string }>(client, 'save_task', { title: `Chapter ${i}`, role: 'writer', for_agent: 'ada', ...WHO });
        await call(client, 'claim_task', { id: t.id, ...WHO });
        await pause();
      }
      // An agent with open work is on Home however long ago it was active, and the owner's comment does not move the task.
      const bea = await call<{ id: string }>(client, 'save_task', { title: 'Proofread chapter 1', role: 'writer', for_agent: 'bea', ...WHO });
      await owner.json(`/api/owner/tasks/${bea.id}/comment`, { json: { body: 'Please start with chapter 1.' } });
      await context.addCookies([...owner.cookies].map(([name, value]) => ({ name, value, url: env.base })));
      await page.goto(env.base);
      const ada = page.getByRole('region', { name: 'Ada', exact: true });
      await expect(ada.locator('.board-agent-meta')).toContainText('6 open');
      await expect(ada.locator('.board-task')).toHaveCount(3);
      await ada.getByRole('button', { name: 'Show 3 more tasks' }).click();
      await expect(ada.locator('.board-task')).toHaveCount(6);
      await expect(ada.locator('.board-task-title')).toHaveText([1, 2, 3, 4, 5, 6].map((n) => new RegExp(`Chapter ${n}$`)));
      await expect(ada.getByRole('link', { name: /more open tasks/ })).toHaveCount(0);
      const row = page.getByRole('region', { name: 'Bea', exact: true }).locator('.board-task');
      await expect(row).toContainText('Proofread chapter 1');
      await expect(row).toContainText(`From Ada · ${PLATFORM}`);
      await expect(row).toContainText('Not claimed');
      await noSideScroll(page);
    } finally {
      await client.close();
    }
  } finally {
    await env.close();
  }
});
