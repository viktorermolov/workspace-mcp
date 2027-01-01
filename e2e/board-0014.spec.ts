import { mkdirSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { run } from '../src/db/db.ts';
import { expect, test, type Locator, type Page, pageLoaded } from './loaded.ts';
import { connectAgent, registerOwner, startService, type Browser, type TestEnv } from '../test/helpers/harness.ts';

/**
 * Home as the owner's board and the Settings pages behind it (decision 0014): open tasks grouped by the agent that
 * has them, the orchestrator first and marked, stuck flags in words, the thresholds that raise them, and the
 * orchestrator tick and agent descriptions on Settings › Agents.
 */

const PLATFORM = 'Example platform';
const PHONE = { width: 375, height: 812 };
const DESKTOP = { width: 1280, height: 800 };
const HOUR = 3_600_000;

type AgentRow = { id: string; slug: string; name: string; orchestrator: boolean; description: string };

/** Ada and Bea on one platform; the platform may take the Writer work type. */
async function team(env: TestEnv, owner: Browser) {
  await owner.json('/api/owner/roles', { json: { name: 'Writer', slug: 'writer', instruction: 'Write the guides.' } });
  const { client } = await connectAgent(env, owner, PLATFORM);
  const { connections } = await owner.json<{ connections: { client_id: string; name: string }[] }>('/api/owner/connections');
  const platform = connections.find((c) => c.name === PLATFORM)!.client_id;
  await owner.json(`/api/owner/connections/${encodeURIComponent(platform)}/roles`, { json: { roles: ['writer'], confirm: true } });
  const ada = await owner.json<{ id: string }>('/api/owner/agents', { json: { name: 'Ada', platform, roles: ['writer'] } });
  const bea = await owner.json<{ id: string }>('/api/owner/agents', { json: { name: 'Bea', platform, roles: ['writer'] } });
  return { client, ada: ada.id, bea: bea.id };
}

/** Moves a task's creation time into the past, as if that long had passed with no signal delivered. */
// Moves a task's creation, last change and current assignment back: stuck flags count from the assignment (#565).
function age(env: TestEnv, taskId: string, ms: number) {
  const at = new Date(Date.now() - ms).toISOString();
  run(env.svc.db, 'UPDATE task SET created_at = ?, updated_at = ?, assigned_at = CASE WHEN assigned_at IS NULL THEN NULL ELSE ? END WHERE id = ?', at, at, at, taskId);
}

const agents = (owner: Browser) => owner.json<{ agents: AgentRow[] }>('/api/owner/agents').then((r) => r.agents);

const noSideScroll = async (page: Page) => {
  await pageLoaded(page);
  expect(await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth)).toBeLessThanOrEqual(1);
};

/** The phone tab bar stays at the bottom of the viewport. */
async function tabBarAtBottom(page: Page) {
  const bar = (await page.locator('nav.tabbar').boundingBox())!;
  expect(Math.abs(bar.y + bar.height - PHONE.height)).toBeLessThanOrEqual(1);
}

/** Viewport captures at the current size in both themes; CI sets SCREENSHOT_DIR outside the repository. */
async function capture(page: Page, name: string, scrollTo?: Locator) {
  const shots = process.env.SCREENSHOT_DIR;
  if (!shots) return;
  const dir = join(shots, 'board-0014');
  mkdirSync(dir, { recursive: true });
  if (scrollTo) await scrollTo.scrollIntoViewIfNeeded();
  for (const theme of ['light', 'dark'] as const) {
    await page.evaluate((mode) => document.documentElement.setAttribute('data-theme', mode), theme);
    await page.screenshot({ path: join(dir, `${name}-${page.viewportSize()!.width}x${page.viewportSize()!.height}-${theme}.png`), fullPage: false });
  }
  await page.evaluate(() => document.documentElement.removeAttribute('data-theme'));
}

test('Home groups open tasks by agent, orchestrator first, flags a stuck task and follows a threshold change', async ({ page, context }, info) => {
  const phone = info.project.name === 'phone';
  await page.setViewportSize(phone ? PHONE : DESKTOP);
  const env = await startService({ adminChannel: false, env: { UI_DIR: resolve('dist/ui') } });
  try {
    const owner = (await registerOwner(env)).browser;
    const { client, bea } = await team(env, owner);
    try {
      await owner.json(`/api/owner/agents/${bea}/orchestrator`, { json: { orchestrator: true } });
      const guide = await owner.json<{ id: string }>('/api/owner/tasks', { json: { title: 'Write the guide', role: 'writer', for_agent: 'ada' } });
      const links = await owner.json<{ id: string }>('/api/owner/tasks', { json: { title: 'Check the links', role: 'writer', for_agent: 'bea' } });
      await owner.json('/api/owner/tasks', { json: { title: 'Sort the backlog' } });
      await owner.json('/api/owner/tasks', { json: { title: 'Approve the budget', for_owner: true } });
      await owner.json('/api/owner/tasks', { json: { title: 'Ship the teaser', status: 'done', result: 'Teaser published on the example site.' } });
      // Nothing delivered either signal: Bea's task is six hours old (past the default four), Ada's three.
      age(env, links.id, 6 * HOUR);
      age(env, guide.id, 3 * HOUR);
      await context.addCookies([...owner.cookies].map(([name, value]) => ({ name, value, url: env.base })));

      await page.goto(env.base + '/');
      await expect(page.getByRole('heading', { name: 'Home', level: 1, exact: true })).toBeVisible();
      const summary = page.locator('main .board-summary');
      await expect(summary).toContainText('1 task looks stuck, of 4 open tasks.');
      await expect(summary).toContainText('Flagged when not claimed after 4 h or not touched for 3 d.');
      await expect(summary).toHaveClass(/board-summary-stuck/);
      await expect(summary.getByRole('link', { name: 'Change', exact: true })).toHaveAttribute('href', '/settings/stuck');

      await test.step('one section per agent, the orchestrator first and marked', async () => {
        await expect(page.locator('main .board-agent h3')).toHaveText(['Bea', 'Ada']);
        const beaSection = page.getByRole('region', { name: 'Bea', exact: true });
        const adaSection = page.getByRole('region', { name: 'Ada', exact: true });
        await expect(beaSection.locator('.board-agent-head')).toContainText('Orchestrator');
        await expect(adaSection.locator('.board-agent-head')).not.toContainText('Orchestrator');
        await expect(beaSection.locator('.board-agent-meta')).toContainText(PLATFORM);
        await expect(beaSection.locator('.board-agent-meta')).toContainText('1 open · 1 stuck');
        await expect(adaSection.locator('.board-agent-meta')).toContainText('1 open');
        await expect(adaSection.locator('.board-agent-meta')).not.toContainText('stuck');
        await expect(beaSection.getByRole('link', { name: 'Bea', exact: true })).toHaveAttribute('href', '/agents/bea');
        // Each agent lists its own task, as a link to the task page, with what the server recorded about it.
        await expect(adaSection.locator('.board-task')).toHaveCount(1);
        await expect(adaSection.getByRole('link', { name: /Write the guide/ })).toHaveAttribute('href', `/tasks/${guide.id}`);
        await expect(adaSection.locator('.board-task-line')).toContainText('From you');
        const facts = adaSection.getByRole('list', { name: 'What happened' });
        await expect(facts).toContainText('Not delivered yet');
        await expect(facts).toContainText('Not claimed');
        await expect(facts).toContainText('Not touched yet');
      });

      await test.step('a stuck task is highlighted and says why, with the threshold', async () => {
        const stuck = page.getByRole('region', { name: 'Bea', exact: true }).locator('.board-task');
        await expect(stuck).toHaveClass(/board-task-stuck/);
        await expect(stuck).toContainText('Check the links');
        await expect(stuck).toContainText('Signal not delivered');
        await expect(page.locator('main .board-task-stuck')).toHaveCount(1);
      });

      await test.step('then Not addressed, Waiting for you and Closed in the last 7 days with the result', async () => {
        const heads = page.locator('main .board > section > header h2');
        await expect(heads).toHaveText(['Team', 'Not addressed', 'Your tasks', 'Recent results']);
        const unaddressed = page.getByRole('region', { name: 'Not addressed', exact: true });
        await expect(unaddressed).toContainText('Sort the backlog');
        await expect(unaddressed).toContainText('From you · not addressed');
        const waiting = page.getByRole('region', { name: 'Your tasks', exact: true });
        await expect(waiting).toContainText('Approve the budget');
        await expect(page.getByRole('region', { name: 'Needs you' }).getByRole('link', { name: 'Open inbox', exact: true })).toHaveAttribute('href', '/inbox');
        const closed = page.getByRole('region', { name: 'Recent results', exact: true });
        await expect(closed).toContainText('Ship the teaser');
        await expect(closed).toContainText('Teaser published on the example site.');
      });

      await test.step('only the board is requested for the page', async () => {
        const requests: string[] = [];
        page.on('request', (r) => {
          const path = new URL(r.url()).pathname;
          if (path.startsWith('/api/owner/')) requests.push(path);
        });
        await page.reload();
        await expect(page.locator('main .board-agent')).toHaveCount(2);
        expect(requests).toContain('/api/owner/board');
        expect(requests).toContain('/api/owner/inbox');
        for (const gone of ['/api/owner/current-work', '/api/owner/overview', '/api/owner/projects', '/api/owner/team', '/api/owner/personal']) {
          expect(requests, gone).not.toContain(gone);
        }
      });

      await noSideScroll(page);
      if (phone) await tabBarAtBottom(page);
      await capture(page, 'home');
      await capture(page, 'home-team', page.getByRole('region', { name: 'Team', exact: true }));
      await capture(page, 'home-closed', page.getByRole('region', { name: 'Recent results', exact: true }));

      await test.step('a lower threshold flags Ada\'s task too', async () => {
        await page.goto(env.base + '/settings/stuck');
        await expect(page.getByRole('heading', { name: 'Stuck tasks', level: 1, exact: true })).toBeVisible();
        const form = page.getByRole('form', { name: 'Stuck-task thresholds' });
        const hours = form.getByLabel('Not claimed after (hours)');
        const days = form.getByLabel('Not touched for (days)');
        await expect(hours).toHaveValue('4');
        await expect(days).toHaveValue('3');
        // Values the server would refuse are named next to the field, and nothing is saved.
        await hours.fill('0');
        await form.getByRole('button', { name: 'Save thresholds' }).click();
        await expect(form.locator('.field-error')).toHaveText('Enter a whole number from 1 to 720.');
        await expect(hours).toHaveAttribute('aria-invalid', 'true');
        await days.fill('91');
        await expect(form.locator('.field-error')).toHaveText(['Enter a whole number from 1 to 720.', 'Enter a whole number from 1 to 90.']);
        expect(await owner.json<{ unclaimed_hours: number }>('/api/owner/settings/stale')).toEqual({ unclaimed_hours: 4, untouched_days: 3 });
        await noSideScroll(page);
        if (phone) await tabBarAtBottom(page);
        await capture(page, 'stuck-tasks-errors');

        await hours.fill('2');
        await days.fill('3');
        await form.getByRole('button', { name: 'Save thresholds' }).click();
        await expect(form.getByRole('status')).toHaveText('Saved: not claimed after 2 h, not touched for 3 d.');
        await expect(form.locator('.field-error')).toHaveCount(0);
        expect(await owner.json('/api/owner/settings/stale')).toEqual({ unclaimed_hours: 2, untouched_days: 3 });
        await capture(page, 'stuck-tasks-saved');

        await page.goto(env.base + '/');
        await expect(summary).toContainText('2 tasks look stuck, of 4 open tasks.');
        await expect(summary).toContainText('Flagged when not claimed after 2 h or not touched for 3 d.');
        const ada = page.getByRole('region', { name: 'Ada', exact: true });
        await expect(ada.locator('.board-task')).toHaveClass(/board-task-stuck/);
        await expect(ada.locator('.board-task')).toContainText('Signal not delivered');
        await expect(ada.locator('.board-agent-meta')).toContainText('1 open · 1 stuck');
        await expect(page.locator('main .board-task-stuck')).toHaveCount(2);
      });
    } finally {
      await client.close();
    }
  } finally {
    await env.close();
  }
});

test('Home with no agents and no tasks says what will appear and where to start', async ({ page, context }, info) => {
  const phone = info.project.name === 'phone';
  await page.setViewportSize(phone ? PHONE : DESKTOP);
  const env = await startService({ adminChannel: false, env: { UI_DIR: resolve('dist/ui') } });
  try {
    const owner = (await registerOwner(env)).browser;
    await context.addCookies([...owner.cookies].map(([name, value]) => ({ name, value, url: env.base })));
    await page.goto(env.base + '/');
    await expect(page.locator('main .empty')).toHaveText('No agents and no tasks yet. Connect a platform and add its agents; the tasks they hand each other appear here.');
    await expect(page.getByRole('link', { name: 'Open Agents settings', exact: true })).toHaveAttribute('href', '/settings/agents');
    await expect(page.locator('main .board-summary')).toHaveCount(0);
    await noSideScroll(page);
    if (phone) await tabBarAtBottom(page);
    await capture(page, 'home-empty');
  } finally {
    await env.close();
  }
});

test('Settings › Agents: one orchestrator ticked by the owner, and each agent\'s description', async ({ page, context }, info) => {
  const phone = info.project.name === 'phone';
  await page.setViewportSize(phone ? PHONE : DESKTOP);
  const env = await startService({ adminChannel: false, env: { UI_DIR: resolve('dist/ui') } });
  try {
    const owner = (await registerOwner(env)).browser;
    const { client } = await team(env, owner);
    try {
      await context.addCookies([...owner.cookies].map(([name, value]) => ({ name, value, url: env.base })));
      await page.goto(env.base + '/settings');
      await page.getByRole('list', { name: 'Settings', exact: true }).getByRole('link', { name: /^Agents/ }).click();
      await expect(page).toHaveURL(env.base + '/settings/agents');
      await expect(page.getByRole('heading', { name: 'Agents', level: 1, exact: true })).toBeVisible();
      await expect(page.getByRole('link', { name: 'Back to Settings', exact: true })).toHaveAttribute('href', '/settings');

      const group = page.getByRole('region', { name: PLATFORM, exact: true });
      await expect(group.getByRole('heading', { level: 2 })).toHaveText(PLATFORM);
      await expect(group.locator('.settings-agent strong')).toHaveText(['Ada', 'Bea']);
      const adaBox = group.getByRole('checkbox', { name: 'Orchestrator: Ada', exact: true });
      const beaBox = group.getByRole('checkbox', { name: 'Orchestrator: Bea', exact: true });
      await expect(adaBox).not.toBeChecked();
      await expect(beaBox).not.toBeChecked();
      await noSideScroll(page);
      if (phone) await tabBarAtBottom(page);
      await capture(page, 'settings-agents');

      await test.step('ticking one agent makes it the orchestrator and says so', async () => {
        await adaBox.check();
        await expect(page.locator('main .alert-ok')).toHaveText('Ada is now the orchestrator.');
        await expect(adaBox).toBeChecked();
        await expect(beaBox).not.toBeChecked();
        expect((await agents(owner)).filter((a) => a.orchestrator).map((a) => a.slug)).toEqual(['ada']);
      });

      await test.step('ticking another moves the mark: at most one agent is the orchestrator', async () => {
        await beaBox.check();
        await expect(page.locator('main .alert-ok')).toHaveText('Bea is now the orchestrator.');
        await expect(beaBox).toBeChecked();
        await expect(adaBox).not.toBeChecked();
        expect((await agents(owner)).filter((a) => a.orchestrator).map((a) => a.slug)).toEqual(['bea']);
        await capture(page, 'settings-agents-orchestrator');
        // Home shows the same agent first, marked.
        await page.goto(env.base + '/');
        await expect(page.locator('main .board-agent h3')).toHaveText(['Bea', 'Ada']);
        await expect(page.getByRole('region', { name: 'Bea', exact: true }).locator('.board-agent-head')).toContainText('Orchestrator');
        await page.goto(env.base + '/settings/agents');
      });

      await test.step('clearing the tick leaves no orchestrator, and says that too', async () => {
        await beaBox.uncheck();
        await expect(page.locator('main .alert-ok')).toHaveText('Bea is no longer the orchestrator. No agent is the orchestrator now.');
        await expect(beaBox).not.toBeChecked();
        await expect(adaBox).not.toBeChecked();
        expect((await agents(owner)).some((a) => a.orchestrator)).toBe(false);
      });

      await test.step('a description is saved for the agent, and one over 1000 characters is refused before saving', async () => {
        const form = page.getByRole('form', { name: 'Description of Ada', exact: true });
        const text = form.locator('textarea');
        const save = form.getByRole('button', { name: 'Save description' });
        await expect(save).toBeDisabled();
        await text.fill('x'.repeat(1001));
        await expect(form.locator('.field-error')).toHaveText('At most 1000 characters.');
        await expect(save).toBeDisabled();
        await text.fill('Writes the launch guides and keeps them current.');
        await expect(form.locator('.field-error')).toHaveCount(0);
        await save.click();
        await expect(form.getByRole('status')).toHaveText('Saved.');
        expect((await agents(owner)).find((a) => a.slug === 'ada')!.description).toBe('Writes the launch guides and keeps them current.');
        await page.reload();
        await expect(page.getByRole('form', { name: 'Description of Ada', exact: true }).locator('textarea')).toHaveValue('Writes the launch guides and keeps them current.');
        // The agent's own page shows it.
        await page.goto(env.base + '/agents/ada');
        await expect(page.getByRole('region', { name: 'Description', exact: true })).toContainText('Writes the launch guides and keeps them current.');
        await expect(page.getByRole('link', { name: 'Back to Agents', exact: true })).toHaveAttribute('href', '/settings/agents');
      });
    } finally {
      await client.close();
    }
  } finally {
    await env.close();
  }
});
