import { expect, test, type Locator, type Page } from '@playwright/test';
import { mkdirSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { call, connectAgent, registerOwner, startService, type Browser, type TestEnv } from '../test/helpers/harness.ts';

type Client = Awaited<ReturnType<typeof connectAgent>>['client'];
const PLATFORM = 'Example platform';
const ADA = { claimed_role: 'lead', agent: 'ada' };
const HAL = { claimed_role: 'assistant', agent: 'hal' };

const noSideScroll = async (page: Page) =>
  expect(await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth)).toBeLessThanOrEqual(1);
const box = async (l: Locator) => (await l.boundingBox())!;
/** The select of a form field, by the field's visible label. */
const fieldSelect = (page: Page, label: string) =>
  page.locator('label.field-control').filter({ has: page.locator('.field-label', { hasText: new RegExp(`^${label.replace(/[?]/g, '\\?')}$`) }) }).locator('select');

/** Viewport captures at the current size in both themes; CI sets SCREENSHOT_DIR outside the repository. */
async function capture(page: Page, name: string, scrollTo?: Locator) {
  const shots = process.env.SCREENSHOT_DIR;
  if (!shots) return;
  mkdirSync(shots, { recursive: true });
  if (scrollTo) await scrollTo.scrollIntoViewIfNeeded();
  for (const theme of ['light', 'dark'] as const) {
    await page.evaluate((mode) => document.documentElement.setAttribute('data-theme', mode), theme);
    await page.screenshot({ path: join(shots, `442-${name}-${page.viewportSize()!.width}-${theme}.png`), fullPage: false });
  }
  await page.evaluate(() => document.documentElement.removeAttribute('data-theme'));
}

/** Lead and Assistant on one platform: Ada takes Lead, Hal takes Assistant. */
async function connect(env: TestEnv, owner: Browser): Promise<Client> {
  await owner.json('/api/owner/roles', { json: { name: 'Lead', slug: 'lead' } });
  await owner.json('/api/owner/roles', { json: { name: 'Assistant', slug: 'assistant' } });
  const { client } = await connectAgent(env, owner, PLATFORM);
  const { connections } = await owner.json<{ connections: { client_id: string; name: string }[] }>('/api/owner/connections');
  const platform = connections.find((c) => c.name === PLATFORM)!.client_id;
  await owner.json(`/api/owner/connections/${encodeURIComponent(platform)}/roles`, { json: { roles: ['lead', 'assistant'], confirm: true } });
  await owner.json('/api/owner/agents', { json: { name: 'Ada', platform, roles: ['lead'] } });
  await owner.json('/api/owner/agents', { json: { name: 'Hal', platform, roles: ['assistant'] } });
  return client;
}

/**
 * A synthetic workspace: one work project with a task and a routine, and a personal project "Home life" (owner
 * role Assistant) with five open tasks (overdue, due today, later, none, and one for the owner), a routine and a
 * document. `today` is the browser's local date, which the page groups by.
 */
async function seed(owner: Browser, client: Client, today: string) {
  const work = await call<{ id: string }>(client, 'save_project', { name: 'Atlas launch', slug: 'atlas', ...ADA });
  await call(client, 'save_task', { title: 'Ship the atlas page', project: 'atlas', role: 'lead', ...ADA });
  const home = await call<{ id: string; kind: string }>(client, 'save_project', { name: 'Home life', slug: 'home-life', owner_role: 'assistant', kind: 'personal', ...HAL });
  expect(home.kind).toBe('personal');
  const task = (title: string, extra: Record<string, unknown> = {}) =>
    call<{ id: string }>(client, 'save_task', { title, project: 'home-life', role: 'assistant', ...extra, ...HAL });
  await task('Pay the water bill', { due_date: '2020-01-15' });
  await task('Call the plumber', { due_date: today });
  await task('Renew the passport', { due_date: '2099-01-10' });
  const photos = await task('Sort the photos');
  await call(client, 'claim_task', { id: photos.id, ...HAL });
  await task('Choose a gift', { for_owner: true });
  const routine = (name: string, project: string) =>
    owner.json('/api/owner/routines', { json: { name, role: project === home.id ? 'assistant' : 'lead', schedule: 'Daily', timezone: 'UTC', status: 'enabled', project } });
  await routine('Water the plants', home.id);
  await routine('Nightly build', work.id);
  await owner.json('/api/owner/documents', { json: { title: 'Packing list', body: 'Socks and a charger.', attach_to: { type: 'project', id: home.id } } });
}

test('Personal: tasks by due date, the assistant, routines, documents and activity; personal work stays off Tasks, Projects and the Home counts (#442)', async ({ page, context }, info) => {
  const phone = info.project.name === 'phone';
  await page.setViewportSize(phone ? { width: 375, height: 812 } : { width: 1280, height: 800 });
  const env = await startService({ adminChannel: false, env: { UI_DIR: resolve('dist/ui') } });
  try {
    const owner = (await registerOwner(env)).browser;
    const client = await connect(env, owner);
    try {
      const today = await page.evaluate(() => {
        const d = new Date();
        return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
      });
      await seed(owner, client, today);
      await context.addCookies([...owner.cookies].map(([name, value]) => ({ name, value, url: env.base })));

      const requests: string[] = [];
      page.on('request', (r) => {
        const path = new URL(r.url()).pathname;
        if (path.startsWith('/api/owner/')) requests.push(path);
      });
      await page.goto(`${env.base}/personal`);
      const main = page.locator('main');
      const tasks = page.getByRole('region', { name: 'Tasks', exact: true });
      const assistant = page.getByRole('region', { name: 'Assistant', exact: true });
      const routines = page.getByRole('region', { name: 'Routines', exact: true });
      const documents = page.getByRole('region', { name: 'Documents', exact: true });
      const activity = page.getByRole('region', { name: 'Recent activity', exact: true });

      await test.step('the page loads in one request and shows its sections in the spec order', async () => {
        await expect(page.getByRole('heading', { name: 'Personal', exact: true, level: 1 })).toBeVisible();
        await expect(main.getByRole('heading', { level: 2 })).toHaveText(['Tasks', 'Assistant', 'Routines', 'Documents', 'Recent activity']);
        expect(requests.filter((p) => p === '/api/owner/personal')).toEqual(['/api/owner/personal']);
        // No per-item requests: everything comes from that one response.
        expect(requests.filter((p) => /^\/api\/owner\/(tasks|projects|agents|routines|documents|entity|team|choices)\b/.test(p))).toEqual([]);
      });

      await test.step('tasks are grouped Overdue, Due today, Later, No due date with the Tasks row', async () => {
        await expect(tasks.locator('.ui-section-count').first()).toHaveText('5');
        await expect(tasks.getByRole('heading', { level: 3 })).toHaveText([/^Overdue\s*1$/, /^Due today\s*1$/, /^Later\s*1$/, /^No due date\s*2$/]);
        await expect(tasks.getByRole('list', { name: 'Overdue' }).locator('.task-title')).toHaveText(['Pay the water bill']);
        await expect(tasks.getByRole('list', { name: 'Due today' }).locator('.task-title')).toHaveText(['Call the plumber']);
        await expect(tasks.getByRole('list', { name: 'Later' }).locator('.task-title')).toHaveText(['Renew the passport']);
        await expect(tasks.getByRole('list', { name: 'No due date' }).locator('.task-title')).toHaveText(['Sort the photos', 'Choose a gift']);
        // One personal project: rows do not repeat its name.
        await expect(tasks.locator('.task-row').first()).not.toContainText('Home life');
        await expect(tasks.locator('.task-row').first()).toContainText('Assigned to Hal');
        await expect(tasks.getByRole('link', { name: 'All tasks', exact: true })).toHaveAttribute('href', '/tasks?project=home-life&status=all');
      });

      await test.step('Assistant: the agent that takes the owner role, its platform, status and current work', async () => {
        const row = assistant.locator('.ui-list-row');
        await expect(row).toHaveCount(1);
        await expect(row).toContainText(`Hal · ${PLATFORM}`);
        await expect(row).toContainText('Active');
        await expect(row).toContainText('Working on: Sort the photos');
        await expect(row).toContainText('Last active');
        await expect(row.getByRole('link')).toHaveAttribute('href', '/agents/hal');
      });

      await test.step('Routines, Documents and Recent activity of the personal project only', async () => {
        await expect(routines.locator('.ui-list-row strong')).toHaveText(['Water the plants']);
        await expect(documents.locator('.ui-list-row strong')).toHaveText(['Packing list']);
        await expect(activity.locator('.ui-list-row').first()).toBeVisible();
        await expect(activity).not.toContainText('Atlas');
        await expect(activity).not.toContainText('Nightly build');
      });

      await test.step(phone ? 'phone: one column in the numbered order' : 'computer: Tasks on the left 8 columns, the cards on the right 4', async () => {
        const [t, a, r, d, act] = await Promise.all([tasks, assistant, routines, documents, activity].map(box));
        if (phone) {
          for (const [before, after] of [[t, a], [a, r], [r, d], [d, act]] as const) expect(before.y + before.height).toBeLessThanOrEqual(after.y + 1);
          for (const b of [t, a, r, d, act]) expect(b.width).toBeGreaterThan(330);
        } else {
          expect(Math.abs(t.y - a.y)).toBeLessThan(1);
          expect(t.x + t.width).toBeLessThan(a.x);
          expect(t.width).toBeGreaterThan(a.width * 1.5);
          for (const [above, below] of [[a, r], [r, d], [d, act]] as const) {
            expect(Math.abs(above.x - below.x)).toBeLessThan(1);
            expect(above.y + above.height).toBeLessThanOrEqual(below.y + 1);
          }
        }
        await noSideScroll(page);
      });
      await capture(page, 'personal');

      await test.step('Tasks, Projects and the Home tiles leave personal work out', async () => {
        await page.goto(`${env.base}/tasks`);
        await expect(page.locator('main .task-row .task-title')).toHaveText(['Ship the atlas page']);
        // The Project filter offers work projects only.
        await expect(page.locator('main select[aria-label="Project"] option')).toHaveText(['All projects', 'Atlas launch', 'No project']);
        await page.goto(`${env.base}/projects`);
        await expect(page.getByRole('heading', { name: 'Projects', level: 1 })).toBeVisible();
        await expect(page.getByRole('link', { name: 'Atlas launch' }).first()).toBeVisible();
        await expect(main.getByText('Home life')).toHaveCount(0);

        await page.goto(env.base);
        const tiles = page.getByRole('navigation', { name: 'At a glance' });
        await expect(tiles.getByRole('link')).toHaveText([/^Open tasks\s*1$/, /^Blocked\s*0$/, /^In review\s*0$/, /^Failing routines\s*0$/]);
        const homeProjects = page.getByRole('region', { name: 'Projects', exact: true });
        await expect(homeProjects.locator('.home-project-name')).toHaveText(['Atlas launch']);
      });

      await test.step('Home Personal card: the open count and the next three by due date', async () => {
        const card = page.getByRole('region', { name: 'Personal', exact: true });
        await expect(card.locator('.ui-section-count')).toHaveText('5');
        await expect(card.locator('.ui-list-row strong')).toHaveText(['Pay the water bill', 'Call the plumber', 'Renew the passport']);
        await expect(card.getByRole('link', { name: 'Open Personal', exact: true })).toHaveAttribute('href', '/personal');
        await capture(page, 'home', card);
      });

      await test.step('Inbox, Routines and Search tag personal rows', async () => {
        await page.goto(`${env.base}/inbox`);
        const row = page.locator('.inbox-row').filter({ hasText: 'Choose a gift' });
        await expect(row.locator('.badge')).toHaveText('Personal');
        await capture(page, 'inbox', row);

        await page.goto(`${env.base}/routines`);
        const list = page.getByRole('region', { name: 'Routine list' });
        await expect(list.locator('.badge:visible', { hasText: 'Personal' })).toHaveCount(1);
        await expect(list.locator(':is(tr, li):visible').filter({ hasText: 'Water the plants' }).locator('.badge', { hasText: 'Personal' })).toBeVisible();
        await expect(list.locator(':is(tr, li):visible').filter({ hasText: 'Nightly build' }).locator('.badge', { hasText: 'Personal' })).toHaveCount(0);
        await capture(page, 'routines', list);

        await page.goto(`${env.base}/search?q=passport`);
        const hit = main.locator('.workspace-search-list li').filter({ hasText: 'Renew the passport' });
        await expect(hit.locator('.badge')).toHaveText('Personal');
        await capture(page, 'search', hit);
        await page.goto(`${env.base}/search?q=atlas`);
        await expect(main.locator('.workspace-search-list li').first()).toBeVisible();
        await expect(main.locator('.workspace-search-list .badge', { hasText: 'Personal' })).toHaveCount(0);
      });

      await test.step('New personal task opens the form with Project and Assigned to filled in', async () => {
        await page.goto(`${env.base}/personal`);
        await page.getByRole('link', { name: 'New personal task', exact: true }).click();
        await expect(page).toHaveURL(`${env.base}/tasks/new?project=home-life&role=assistant&agent=hal`);
        await expect(page.getByRole('heading', { name: 'New task', level: 1 })).toBeVisible();
        await expect(fieldSelect(page, 'Project')).toHaveValue('home-life');
        await expect(fieldSelect(page, 'For agent')).toHaveValue('hal');
        await expect(fieldSelect(page, 'Role')).toHaveValue('assistant');
        await capture(page, 'new-task');
        await page.locator('label.field-control').filter({ has: page.locator('.field-label', { hasText: /^Title$/ }) }).locator('input').fill('Buy flowers');
        await page.getByRole('button', { name: 'Create task', exact: true }).click();
        await expect(page.getByRole('heading', { name: 'Buy flowers', level: 1 })).toBeVisible();
        await page.goto(`${env.base}/personal`);
        await expect(tasks.getByRole('list', { name: 'No due date' }).locator('.task-title')).toHaveText(['Sort the photos', 'Choose a gift', 'Buy flowers']);
        await expect(tasks.locator('.ui-section-count').first()).toHaveText('6');
      });
    } finally {
      await client.close();
    }
  } finally {
    await env.close();
  }
});

test('Personal not set up: the empty state, then Set up Personal with a role creates it (#442)', async ({ page, context }, info) => {
  const phone = info.project.name === 'phone';
  await page.setViewportSize(phone ? { width: 375, height: 812 } : { width: 1280, height: 800 });
  const env = await startService({ adminChannel: false, env: { UI_DIR: resolve('dist/ui') } });
  try {
    const owner = (await registerOwner(env)).browser;
    await owner.json('/api/owner/roles', { json: { name: 'Assistant', slug: 'assistant' } });
    await context.addCookies([...owner.cookies].map(([name, value]) => ({ name, value, url: env.base })));

    await page.goto(env.base);
    const card = page.getByRole('region', { name: 'Personal', exact: true });
    await expect(card.locator('.empty')).toHaveText("Personal isn't set up yet.");
    await card.getByRole('link', { name: 'Set up Personal', exact: true }).click();
    await expect(page).toHaveURL(`${env.base}/personal?setup=1`);
    // The Home link opens the form at once.
    await expect(fieldSelect(page, 'Which role handles personal matters?')).toBeVisible();
    await page.getByRole('button', { name: 'Cancel', exact: true }).click();
    await expect(page).toHaveURL(`${env.base}/personal`);

    const main = page.locator('main');
    await expect(main.locator('.empty')).toHaveText("Personal isn't set up yet. Ask your assistant to create it, or set it up here.");
    await expect(page.getByRole('link', { name: 'New personal task' })).toHaveCount(0);
    await noSideScroll(page);
    await capture(page, 'empty');
    await page.getByRole('button', { name: 'Set up Personal', exact: true }).click();
    const role = fieldSelect(page, 'Which role handles personal matters?');
    await expect(role.locator('option')).toHaveText(['Choose a role', 'Assistant']);
    await role.selectOption('assistant');
    await capture(page, 'setup');
    await page.getByRole('button', { name: 'Create', exact: true }).click();

    await expect(main.getByRole('heading', { level: 2 })).toHaveText(['Tasks', 'Assistant', 'Routines', 'Documents', 'Recent activity']);
    await expect(page.getByRole('region', { name: 'Tasks', exact: true }).locator('.empty')).toHaveText('No open personal tasks.');
    // No active agent takes the role yet: the card says so and points to Team.
    await expect(page.getByRole('region', { name: 'Assistant', exact: true })).toContainText('No active agent takes Assistant.');
    await expect(page.getByRole('link', { name: 'New personal task', exact: true })).toHaveAttribute('href', '/tasks/new?project=personal');
    const projects = await owner.json<{ projects: { slug: string }[] }>('/api/owner/projects');
    expect(projects.projects.map((p) => p.slug)).not.toContain('personal');
    const created = await owner.json<{ name: string; kind: string; owner_role: string }>('/api/owner/entity/project/personal');
    expect([created.name, created.kind, created.owner_role]).toEqual(['Personal', 'personal', 'assistant']);
    await capture(page, 'set-up');

    // A personal project without an owner role says so and links to its edit form.
    await owner.json('/api/owner/projects', { json: { name: 'Garden', kind: 'personal' } });
    await page.reload();
    const note = page.getByRole('region', { name: 'Assistant', exact: true }).locator('.personal-note').filter({ hasText: 'Garden' });
    await expect(note).toContainText('Garden: no assistant role set.');
    await expect(note.getByRole('link', { name: 'Edit project', exact: true })).toHaveAttribute('href', '/projects/garden?edit=1');
  } finally {
    await env.close();
  }
});
