import { expect, test, type Page, pageLoaded } from './loaded.ts';
import { mkdirSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { call, connectAgent, registerOwner, startService } from '../test/helpers/harness.ts';

const noSideScroll = async (page: Page) => {
  await pageLoaded(page);
  expect(await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth)).toBeLessThanOrEqual(1);
};

/** Viewport captures at the current size in both themes; CI sets SCREENSHOT_DIR outside the repository. */
async function capture(page: Page, name: string) {
  const shots = process.env.SCREENSHOT_DIR;
  if (!shots) return;
  mkdirSync(shots, { recursive: true });
  for (const theme of ['light', 'dark'] as const) {
    await page.evaluate((mode) => document.documentElement.setAttribute('data-theme', mode), theme);
    await page.screenshot({ path: join(shots, `449-${name}-${page.viewportSize()!.width}-${theme}.png`), fullPage: false });
  }
  await page.evaluate(() => document.documentElement.removeAttribute('data-theme'));
}

test('Routines are not shown in the dashboard while the MCP tools keep answering (0014); Activity: Who, What and Project filters (#449)', async ({ page, context }, info) => {
  const phone = info.project.name === 'phone';
  await page.setViewportSize(phone ? { width: 375, height: 812 } : { width: 1280, height: 800 });
  const env = await startService({ adminChannel: false, env: { UI_DIR: resolve('dist/ui') } });
  let routineId = '';
  try {
    const owner = (await registerOwner(env)).browser;
    await owner.json('/api/owner/roles', { json: { name: 'Ops', slug: 'ops' } });
    await owner.json('/api/owner/projects', { json: { name: 'Atlas', slug: 'atlas' } });
    await owner.json('/api/owner/projects', { json: { name: 'Borealis', slug: 'borealis' } });
    const { client } = await connectAgent(env, owner, 'Grok platform');
    try {
      const { connections } = await owner.json<{ connections: { client_id: string; name: string }[] }>('/api/owner/connections');
      const platform = connections.find((c) => c.name === 'Grok platform')!.client_id;
      await owner.json(`/api/owner/connections/${encodeURIComponent(platform)}/roles`, { json: { roles: ['ops'], confirm: true } });
      await owner.json('/api/owner/agents', { json: { name: 'Ada', platform, roles: ['ops'] } });
      await owner.json('/api/owner/agents', { json: { name: 'Bea', platform, roles: ['ops'] } });
      const as = (agent: string) => ({ claimed_role: 'ops', agent });
      const failing = await call<{ id: string; rev: number }>(client, 'save_routine', {
        name: 'Nightly health', role: 'ops', schedule: '0 2 * * *', timezone: 'America/Los_Angeles', project: 'atlas', for_agent: 'ada',
        next_run_at: '2099-06-01T02:00:00.000Z', ...as('ada'),
      });
      await call(client, 'save_routine', {
        id: failing.id, rev: failing.rev, last_run_at: '2026-12-01T02:05:00.000Z', last_run_status: 'failed', last_run_result: 'Probe timed out.', ...as('ada'),
      });
      await call(client, 'save_routine', {
        name: 'Weekday digest', role: 'ops', schedule: '30 7 * * 1-5', timezone: 'UTC', project: 'borealis', for_agent: 'bea',
        last_run_at: '2026-12-02T07:30:00.000Z', last_run_status: 'ok', last_run_result: 'Sent 12 items.', ...as('bea'),
      });
      await call(client, 'save_routine', {
        name: 'Weekly cleanup', role: 'ops', schedule: 'Fridays after lunch', timezone: 'UTC', status: 'paused', for_agent: 'bea', ...as('bea'),
      });
      // The MCP routine tools keep answering for saved prompts: get and search still return the routine.
      const got = await call<{ name: string; last_run_status: string }>(client, 'get', { type: 'routine', id: failing.id, ...as('ada') });
      expect(got.name).toBe('Nightly health');
      expect(got.last_run_status).toBe('failed');
      const found = await call<{ results: { type: string; id: string }[] }>(client, 'search', { query: 'Nightly health', types: ['routine'], ...as('ada') });
      expect(found.results.map((hit) => hit.id)).toContain(failing.id);
      routineId = failing.id;
      // An owner comment on a routine (made before 0014) that an agent answered still reaches the Inbox, named without a link.
      const comment = await owner.json<{ id: string }>('/api/owner/reviews', { json: { target_type: 'routine', target_id: routineId, field: 'item', body: 'Run this an hour later.' } });
      await call(client, 'reply_review_comment', { id: comment.id, body: 'Moved to 03:00.', status: 'answered', ...as('ada') });
      await call(client, 'save_task', { title: 'Bea task in Borealis', role: 'ops', for_agent: 'bea', project: 'borealis', ...as('bea') });
    } finally {
      await client.close();
    }
    await owner.json('/api/owner/tasks', { json: { title: 'Owner task in Atlas', project: 'atlas', role: 'ops', for_agent: 'ada' } });
    await context.addCookies([...owner.cookies].map(([name, value]) => ({ name, value, url: env.base })));

    // A routine's old addresses open Home: the list, a routine and its history.
    for (const path of ['/routines', `/routines/${routineId}`, '/routines?errors=1', `/history/routine/${routineId}`]) {
      await page.goto(env.base + path);
      await expect(page).toHaveURL(env.base + '/');
      await expect(page.getByRole('heading', { name: 'Home', exact: true, level: 1 })).toBeVisible();
    }
    // Home is the board of tasks: no routine card, the failing routine included.
    await expect(page.getByRole('region', { name: 'Routines', exact: true })).toHaveCount(0);
    await expect(page.locator('main')).not.toContainText('Nightly health');
    const needsYou = page.getByRole('region', { name: 'Needs you', exact: true });
    await expect(needsYou.locator('.ui-section-count')).toHaveText('1');
    await expect(needsYou).toContainText('Open Inbox to see your pending replies.');
    await expect(needsYou.getByRole('link', { name: 'Open inbox' })).toHaveAttribute('href', '/inbox');
    await capture(page, 'home-legacy-reply');
    // No navigation item, row or link leads to a routine page.
    if (phone) await page.goto(env.base + '/more');
    await expect(page.getByRole('link', { name: 'Routines', exact: true })).toHaveCount(0);
    await expect(page.locator('a[href^="/routines"]')).toHaveCount(0);
    await noSideScroll(page);

    // Search has no Routines group: a routine's name finds nothing on the page.
    await page.goto(env.base + '/search?q=Nightly');
    await expect(page.getByRole('navigation', { name: 'Search categories' }).getByRole('link')).toHaveText(['All', 'Tasks', 'Projects', 'Documents', 'Roles', 'Agents']);
    await expect(page.getByText('Nothing matches “Nightly”.')).toBeVisible();

    // The Inbox lists the routine comment by the routine's name, with no link to a routine page.
    await page.goto(env.base + '/inbox');
    const comment = page.locator('.review-card').filter({ hasText: 'Run this an hour later.' });
    await expect(comment).toBeVisible();
    await expect(comment).toContainText('Nightly health');
    await expect(comment.locator('a[href^="/routines"]')).toHaveCount(0);

    // Activity: the day group heading, and the filters narrow the list.
    await page.goto(env.base + '/activity');
    await expect(page.getByRole('heading', { name: 'Today', level: 2 })).toBeVisible();
    const openFilters = async () => {
      if (phone && !(await page.getByRole('group', { name: 'Activity filters' }).isVisible())) await page.getByRole('button', { name: /^Filters/ }).click();
    };
    const closeFilters = async () => { if (phone) await page.getByRole('button', { name: 'Done' }).click(); };
    const rows = page.locator('.log > li.log-event');
    await expect(rows.filter({ hasText: 'Owner task in Atlas' }).first()).toBeVisible();
    await noSideScroll(page);
    await capture(page, 'activity');

    await openFilters();
    await expect(page.getByLabel('Who', { exact: true }).locator('option')).toHaveText(['Everyone', 'You', 'Ada', 'Bea', 'System']);
    // Routines are not a filter of their own (0014); their changes stay in the log under All, without a link.
    await expect(page.getByLabel('What', { exact: true }).locator('option')).toHaveText(['All', 'Tasks', 'Projects', 'Documents', 'Roles', 'Settings']);
    await page.getByLabel('Who', { exact: true }).selectOption({ label: 'Bea' });
    await expect(rows.filter({ hasText: 'Owner task in Atlas' })).toHaveCount(0);
    await expect(rows.filter({ hasText: 'Bea task in Borealis' }).first()).toBeVisible();
    await expect(rows.first().locator('.log-meta')).toContainText('Bea');
    const digest = rows.filter({ hasText: 'Weekday digest' }).first();
    await expect(digest).toBeVisible();
    await expect(digest.locator('a[href^="/routines"]')).toHaveCount(0);
    await page.getByLabel('What', { exact: true }).selectOption({ label: 'Tasks' });
    await expect(rows.filter({ hasText: 'Weekday digest' })).toHaveCount(0);
    await expect(rows.filter({ hasText: 'Bea task in Borealis' }).first()).toBeVisible();
    await page.getByLabel('Project', { exact: true }).selectOption({ label: 'Atlas' });
    await expect(rows.filter({ hasText: 'Bea task in Borealis' })).toHaveCount(0);
    await page.getByLabel('Project', { exact: true }).selectOption({ label: 'Borealis' });
    await expect(rows.filter({ hasText: 'Bea task in Borealis' }).first()).toBeVisible();
    await page.getByLabel('Who', { exact: true }).selectOption({ label: 'You' });
    await expect(page.getByText('No activity matches these filters.')).toBeVisible();
    await closeFilters();
    await capture(page, 'activity-filtered');
    await openFilters();
    await page.getByRole('button', { name: 'Clear filters' }).click();
    await expect(rows.filter({ hasText: 'Owner task in Atlas' }).first()).toBeVisible();
    await closeFilters();
  } finally {
    await env.close();
  }
});
