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
  await owner.json('/api/owner/tasks', { json: { title: 'Ship the teaser', role: 'writer', project: 'atlas', status: 'done', ...ANY } });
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

test('Home: Waiting for you, Current work, tiles, Projects and Routines in the order and layout of spec 3.1 (#448)', async ({ page, context }, info) => {
  const phone = info.project.name === 'phone';
  await page.setViewportSize(phone ? { width: 375, height: 812 } : { width: 1280, height: 800 });
  const env = await startService({ adminChannel: false, env: { UI_DIR: resolve('dist/ui') } });
  try {
    const owner = (await registerOwner(env)).browser;
    const client = await connect(env, owner);
    try {
      const ids = await seed(env, owner, client);
      await context.addCookies([...owner.cookies].map(([name, value]) => ({ name, value, url: env.base })));
      const requests: string[] = [];
      page.on('request', (r) => {
        const path = new URL(r.url()).pathname;
        if (path.startsWith('/api/owner/')) requests.push(path);
      });
      await page.goto(env.base);
      const home = page.locator('main .home');
      const waiting = page.getByRole('region', { name: 'Waiting for you' });
      const tiles = page.getByRole('navigation', { name: 'At a glance' });
      const projects = page.getByRole('region', { name: 'Projects', exact: true });
      const work = page.getByRole('region', { name: 'Current work', exact: true });
      const routines = page.getByRole('region', { name: 'Routines', exact: true });
      const personal = page.getByRole('region', { name: 'Personal', exact: true });

      await test.step('the header shows today\'s date', async () => {
        await expect(page.getByRole('heading', { name: 'Home', exact: true, level: 1 })).toBeVisible();
        const today = await page.evaluate(() => new Date().toLocaleDateString(undefined, { weekday: 'long', day: 'numeric', month: 'long' }));
        await expect(page.locator('main .page-subtitle')).toHaveText(today);
      });

      await test.step('sections in priority order, Personal last', async () => {
        await expect(home.getByRole('heading', { level: 2 })).toHaveText(['Waiting for you', 'Current work', 'Projects', 'Routines', 'Personal']);
        // Personal is not set up in this workspace (#442): the card says so and links to its setup.
        await expect(personal.locator('.empty')).toHaveText("Personal isn't set up yet.");
        await expect(personal.getByRole('link', { name: 'Set up Personal', exact: true })).toHaveAttribute('href', '/personal?setup=1');
        // No request between agents is open here, so Current work has no requests line (#444).
        await expect(page.getByText(/requests? between agents/)).toHaveCount(0);
        await expect(page.getByRole('navigation', { name: 'Workspace totals' })).toHaveCount(0);
        await expect(page.getByRole('heading', { name: 'Tools' })).toHaveCount(0);
      });

      await test.step('Waiting for you: the first three Needs you items in the Inbox order, each saying why', async () => {
        const inbox = await owner.json<{ count: number; needs_you: Record<string, { items: { title?: string; target_title?: string }[] }> }>('/api/owner/inbox');
        expect(inbox.count).toBe(4);
        await expect(waiting.locator('.ui-section-count')).toHaveText('4');
        const rows = waiting.locator('.ui-list-row');
        await expect(rows).toHaveCount(3);
        // The Inbox's order: Tasks for you (longest waiting first), then Replies on tasks; the answered thread is fourth.
        const order = [...inbox.needs_you.tasks_for_you!.items, ...inbox.needs_you.task_replies!.items].map((t) => t.title!);
        expect(order).toEqual(['Choose the launch date', 'Pick the venue', 'Draft the announcement']);
        await expect(rows.locator('strong')).toHaveText(order);
        // Agents are named as the Inbox names them, and the same agent: the creator of a task for you (#448).
        await expect(rows.nth(0)).toContainText(`Ada · ${PLATFORM} asked · Atlas launch`);
        await expect(rows.nth(2)).toContainText(`Reply from Ada · ${PLATFORM}`);
        await expect(rows.nth(0).locator('time')).toHaveAttribute('datetime', /^\d{4}-/);
        const tasks = await owner.json<{ tasks: { id: string; title: string }[] }>('/api/owner/tasks?status=open');
        const asked = tasks.tasks.find((t) => t.title === 'Choose the launch date')!;
        await expect(rows.nth(0).getByRole('link')).toHaveAttribute('href', `/tasks/${asked.id}#conversation`);
        await expect(waiting.getByText('Your comment on Writer')).toHaveCount(0);
        await expect(waiting.getByRole('link', { name: 'Open inbox', exact: true })).toHaveAttribute('href', '/inbox');
        // The count says four and three rows are listed, so the fourth is named and linked (#518).
        await expect(waiting.getByRole('link', { name: 'and 1 more in the Inbox' })).toHaveAttribute('href', '/inbox');
      });

      await test.step('tiles count work only in the sets of the lists they open', async () => {
        await expect(tiles.getByRole('link')).toHaveText([/^Open tasks\s*6$/, /^Blocked\s*1$/, /^In review\s*1$/, /^Failing routines\s*1$/]);
        // Blocked and failing are loud only when not zero (principle 7).
        await expect(tiles.getByRole('link', { name: 'Blocked 1' })).toHaveClass(/home-tile-danger/);
        await expect(tiles.getByRole('link', { name: 'Open tasks 6' })).not.toHaveClass(/home-tile-danger/);
        await tiles.getByRole('link', { name: 'Open tasks 6' }).click();
        await expect(page).toHaveURL(`${env.base}/tasks`);
        await expect(page.locator('main .task-row')).toHaveCount(6);
        await page.goBack();
        await tiles.getByRole('link', { name: 'Failing routines 1' }).click();
        await expect(page).toHaveURL(`${env.base}/routines?errors=1`);
        await expect(page.getByRole('region', { name: 'Routine list' }).getByRole('link', { name: /Nightly export/ })).toBeVisible();
        await expect(page.getByRole('region', { name: 'Routine list' }).getByRole('link', { name: /Weekly digest/ })).toHaveCount(0);
        await page.goBack();
      });

      await test.step('Projects: every project with stage, version line and progress, sorted as on Projects', async () => {
        const rows = projects.locator('.home-project');
        await expect(rows).toHaveCount(2);
        await expect(rows.locator('.home-project-name')).toHaveText(['Atlas launch', 'Beacon']);
        await expect(rows.nth(0)).toContainText('On staging');
        await expect(rows.nth(0)).toContainText('Live 1.2.0 · Staging 1.3.0');
        await expect(rows.nth(0)).toContainText('6 open · 1 done');
        // Progress is done / (open + done) (spec principle 6): 1 of 7.
        await expect(rows.nth(0)).toContainText('14%');
        await expect(rows.nth(1)).toContainText('Idea');
        await expect(rows.nth(1)).toContainText('No tasks yet');
        await expect(projects.getByRole('link', { name: 'Atlas launch', exact: true })).toHaveAttribute('href', '/projects/atlas');
        // The project's Open count opens the Tasks list of that project, which lists the same number of tasks.
        await projects.getByRole('link', { name: '6 open · 1 done, tasks in Atlas launch' }).click();
        await expect(page).toHaveURL(`${env.base}/tasks?project=atlas`);
        await expect(page.locator('main .task-row')).toHaveCount(6);
        await page.goBack();
        await expect(projects.getByRole('link', { name: 'All projects', exact: true })).toHaveAttribute('href', '/projects');
      });

      await test.step('Current work: every open task per agent with its stage; unassigned last; no activity window', async () => {
        const groups = work.locator('.cw-group');
        await expect(groups.locator('h3')).toHaveText([`Ada · ${PLATFORM}`, 'For you', 'Unassigned']);
        await expect(work.locator('.ui-section-count')).toHaveText('6');
        const ada = groups.nth(0);
        await expect(ada.locator('.cw-counts')).toHaveText('1 in progress');
        await expect(ada.locator('.cw-task')).toHaveCount(1);
        await expect(ada.locator('.cw-task')).toContainText('Write the press release');
        await expect(ada.locator('.cw-task')).toContainText(/in progress/i);
        await expect(ada.getByRole('link', { name: 'Ada', exact: true })).toHaveAttribute('href', '/agents/ada');
        // Tasks that wait on the owner and that no agent holds are "For you", not "Unassigned" (#519).
        const forYou = groups.nth(1);
        await expect(forYou.locator('.cw-counts')).toHaveText('2 open');
        await expect(forYou.locator('.cw-task strong')).toHaveText(['Pick the venue', 'Choose the launch date']);
        await expect(forYou.getByRole('link', { name: 'For you' })).toHaveCount(0);
        const rest = groups.nth(2);
        await expect(rest.locator('.cw-counts')).toHaveText('1 blocked · 1 in review · 1 open');
        // Blocked first, with its reason; then in review.
        const rows = rest.locator('.cw-task');
        await expect(rows).toHaveCount(3);
        await expect(rows.nth(0)).toContainText('Publish the page');
        await expect(rows.nth(0)).toContainText('Blocked: Needs the domain key');
        await expect(rows.nth(1)).toContainText('Review the copy');
        await expect(rest.getByRole('link', { name: /^and \d+ more/ })).toHaveCount(0);
        await expect(work.getByText('Bea')).toHaveCount(0);
        await expect(work.getByRole('link', { name: 'All tasks', exact: true })).toHaveAttribute('href', '/tasks');
        // A row opens the task, where the owner comments, changes status and reassigns.
        const tasks = await owner.json<{ tasks: { id: string; title: string }[] }>('/api/owner/tasks?status=blocked');
        await expect(rows.nth(0).getByRole('link')).toHaveAttribute('href', `/tasks/${tasks.tasks[0]!.id}`);
      });

      await test.step('role and rule changes are not on Home', async () => {
        await expect(page.getByText(/Rules changed|Instructions changed/)).toHaveCount(0);
      });

      await test.step('Routines: failing routines first, then the next three runs of other routines', async () => {
        const rows = routines.locator('.ui-list-row');
        await expect(rows.locator('strong')).toHaveText(['Nightly export', 'Weekly digest', 'Monthly report', 'Quarterly review']);
        await expect(rows.nth(0)).toContainText('Failing');
        await expect(rows.nth(0)).toContainText('Last run failed');
        await expect(rows.nth(1)).toContainText('Next run');
        await expect(rows.nth(0).getByRole('link')).toHaveAttribute('href', `/routines/${ids.failing}`);
        await expect(routines.getByRole('link', { name: 'All routines', exact: true })).toHaveAttribute('href', '/routines');
      });

      await test.step('one request per section source, no per-item requests', async () => {
        requests.length = 0;
        await page.reload();
        await expect(routines.locator('.ui-list-row')).toHaveCount(4);
        await expect(work.locator('.cw-task')).toHaveCount(6);
        // The shell's own badge request (`/inbox`) and session check come on top of Home's five.
        const home = requests.filter((p) => ['/api/owner/current-work', '/api/owner/overview', '/api/owner/personal', '/api/owner/projects', '/api/owner/team'].includes(p));
        expect(home.sort()).toEqual(['/api/owner/current-work', '/api/owner/overview', '/api/owner/personal', '/api/owner/projects', '/api/owner/team']);
        expect(requests.filter((p) => /^\/api\/owner\/(projects|agents|tasks|routines)\//.test(p))).toEqual([]);
      });

      await test.step(phone ? 'phone: one column in priority order, tiles 2 × 2' : 'computer: tiles across, Waiting for you beside Current work, then Projects beside Routines and Personal', async () => {
        // The previous step waited for two sections only: measure once every section has loaded.
        await pageLoaded(page);
        const t = await Promise.all([0, 1, 2, 3].map((i) => box(tiles.getByRole('link').nth(i))));
        const [w, c, p, r, me] = await Promise.all([waiting, work, projects, routines, personal].map(box));
        const tileBox = await box(tiles);
        if (phone) {
          expect(Math.abs(t[0]!.y - t[1]!.y)).toBeLessThan(1);
          expect(t[2]!.y).toBeGreaterThan(t[0]!.y + t[0]!.height - 1);
          expect(Math.abs(t[2]!.y - t[3]!.y)).toBeLessThan(1);
          expect(w.y + w.height).toBeLessThanOrEqual(c.y);
          expect(c.y + c.height).toBeLessThanOrEqual(tileBox.y);
          expect(tileBox.y + tileBox.height).toBeLessThanOrEqual(p.y);
          expect(p.y + p.height).toBeLessThanOrEqual(r.y);
          expect(r.y + r.height).toBeLessThanOrEqual(me.y);
          for (const b of [w, c, p, r, me]) expect(b.width).toBeGreaterThan(330);
          for (const row of await page.locator('main .ui-list-row > a, main .home-tile').all()) {
            expect((await row.boundingBox())!.height).toBeGreaterThanOrEqual(44);
          }
          const bar = await box(page.locator('.tabbar'));
          expect(Math.abs(bar.y + bar.height - 812)).toBeLessThanOrEqual(1);
        } else {
          for (const b of t.slice(1)) expect(Math.abs(b.y - t[0]!.y)).toBeLessThan(1);
          expect(tileBox.y + tileBox.height).toBeLessThanOrEqual(Math.min(c.y, w.y));
          // Row 2: what waits for you beside the current work; row 3: Projects beside Routines over Personal (#520).
          expect(Math.abs(c.y - w.y)).toBeLessThan(1);
          expect(w.x + w.width).toBeLessThan(c.x);
          expect(c.width).toBeGreaterThan(w.width);
          expect(Math.abs(p.y - r.y)).toBeLessThan(1);
          expect(Math.abs(r.x - me.x)).toBeLessThan(1);
          expect(me.y).toBeGreaterThanOrEqual(r.y + r.height - 1);
          expect(p.x + p.width).toBeLessThan(r.x);
          // Routines and Personal are wide enough for a routine name on one or two lines.
          expect(r.width).toBeGreaterThan(400);
          expect(Math.abs(r.width - me.width)).toBeLessThan(2);
          expect(p.y).toBeGreaterThanOrEqual(Math.max(c.y + c.height, w.y + w.height) - 1);
        }
        await noSideScroll(page);
      });

      await capture(page, 'home');
      await capture(page, 'home-agents-routines', routines);
    } finally {
      await client.close();
    }
  } finally {
    await env.close();
  }
});

test('Home empty states: each section says what will appear there (#448)', async ({ page, context }, info) => {
  const phone = info.project.name === 'phone';
  await page.setViewportSize(phone ? { width: 375, height: 812 } : { width: 1280, height: 800 });
  const env = await startService({ adminChannel: false, env: { UI_DIR: resolve('dist/ui') } });
  try {
    const owner = (await registerOwner(env)).browser;
    await context.addCookies([...owner.cookies].map(([name, value]) => ({ name, value, url: env.base })));
    await page.goto(env.base);
    const empty = (section: string) => page.getByRole('region', { name: section, exact: true }).locator('.empty');
    await expect(empty('Waiting for you')).toHaveText('Nothing is waiting for you.');
    await expect(page.getByRole('navigation', { name: 'At a glance' }).getByRole('link'))
      .toHaveText([/^Open tasks\s*0$/, /^Blocked\s*0$/, /^In review\s*0$/, /^Failing routines\s*0$/]);
    await expect(page.locator('.home-tile-danger')).toHaveCount(0);
    await expect(empty('Projects')).toHaveText('No projects yet. Agents add them as they work, or use New project.');
    await expect(empty('Current work')).toHaveText('No task is open right now.');
    await expect(empty('Routines')).toHaveText('No routines yet.');
    await expect(empty('Personal')).toHaveText("Personal isn't set up yet.");
    await noSideScroll(page);
    await capture(page, 'home-empty');
    await page.getByRole('region', { name: 'Projects', exact: true }).getByRole('button', { name: 'New project', exact: true }).click();
    await expect(page).toHaveURL(`${env.base}/projects/new`);
    await expect(page.getByRole('heading', { name: 'New project', exact: true, level: 1 })).toBeVisible();
  } finally {
    await env.close();
  }
});

test('Home: an agent on more tasks than its group lists says exactly how many more (#503)', async ({ page, context }, info) => {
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
      // An agent with open work stays on Home however long ago it was active, and the owner's comment shows on the row.
      const bea = await call<{ id: string }>(client, 'save_task', { title: 'Proofread chapter 1', role: 'writer', for_agent: 'bea', ...WHO });
      await owner.json(`/api/owner/tasks/${bea.id}/comment`, { json: { body: 'Please start with chapter 1.' } });
      await context.addCookies([...owner.cookies].map(([name, value]) => ({ name, value, url: env.base })));
      await page.goto(env.base);
      const work = page.getByRole('region', { name: 'Current work', exact: true });
      const ada = work.locator('.cw-group').filter({ hasText: 'Ada' });
      await expect(ada.locator('.cw-counts')).toHaveText('6 in progress');
      await expect(ada.locator('.cw-task')).toHaveCount(4);
      await expect(ada.getByRole('link', { name: 'and 2 more' })).toHaveAttribute('href', '/tasks?agent=ada');
      const row = work.locator('.cw-group').filter({ hasText: 'Bea' }).locator('.cw-task');
      await expect(row).toContainText('Proofread chapter 1');
      await expect(row).toContainText('1 comment');
      await noSideScroll(page);
    } finally {
      await client.close();
    }
  } finally {
    await env.close();
  }
});
