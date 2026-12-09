import { expect, test, type Page } from '@playwright/test';
import { mkdirSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { call, connectAgent, registerOwner, startService } from '../test/helpers/harness.ts';

const noSideScroll = async (page: Page) =>
  expect(await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth)).toBeLessThanOrEqual(1);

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

test('Routines: one chip row and schedules in words; Activity: Who, What and Project filters (#449)', async ({ page, context }, info) => {
  const phone = info.project.name === 'phone';
  await page.setViewportSize(phone ? { width: 375, height: 812 } : { width: 1280, height: 800 });
  const env = await startService({ adminChannel: false, env: { UI_DIR: resolve('dist/ui') } });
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
      await call(client, 'save_task', { title: 'Bea task in Borealis', role: 'ops', for_agent: 'bea', project: 'borealis', ...as('bea') });
    } finally {
      await client.close();
    }
    await owner.json('/api/owner/tasks', { json: { title: 'Owner task in Atlas', project: 'atlas', role: 'ops', for_agent: 'ada' } });
    await context.addCookies([...owner.cookies].map(([name, value]) => ({ name, value, url: env.base })));

    // Routines: no KPI tiles and no status switch, one chip row with counts, and the schedule in words.
    await page.goto(env.base + '/routines');
    const chips = page.getByRole('group', { name: 'Routine filter' });
    await expect(chips.getByRole('button')).toHaveText(['All3', 'Failing1', 'Paused1', 'Archived']);
    await expect(page.getByRole('navigation', { name: 'Routine totals' })).toHaveCount(0);
    await expect(page.getByRole('group', { name: 'Status filter' })).toHaveCount(0);
    const visible = (text: string | RegExp) => page.getByText(text).filter({ visible: true });
    await expect(visible('Every day at 02:00, America/Los_Angeles').first()).toBeVisible();
    await expect(visible('Weekdays at 07:30, UTC').first()).toBeVisible();
    await expect(visible('Fridays after lunch, UTC').first()).toBeVisible();
    await expect(page.getByRole('link', { name: /Nightly health/ })).toContainText(phone ? 'Ada · Grok platform' : 'Nightly health');
    await noSideScroll(page);
    await capture(page, 'routines');

    await chips.getByRole('button', { name: 'Failing', exact: true }).click();
    await expect(page).toHaveURL(/\/routines\?errors=1$/);
    await expect(page.getByRole('link', { name: /Nightly health/ })).toBeVisible();
    await expect(page.getByRole('link', { name: /Weekday digest/ })).toHaveCount(0);
    await chips.getByRole('button', { name: 'All', exact: true }).click();
    const agentFilter = async () => {
      if (phone && !(await page.getByRole('group', { name: 'Routine filters' }).isVisible())) await page.getByRole('button', { name: /^Filters/ }).click();
      return page.getByRole('combobox', { name: 'Agent' });
    };
    await (await agentFilter()).selectOption('bea');
    await expect(page).toHaveURL(/agent=bea$/);
    await expect(page.getByRole('link', { name: /Weekday digest/ })).toBeVisible();
    await expect(page.getByRole('link', { name: /Nightly health/ })).toHaveCount(0);
    if (phone) await page.getByRole('button', { name: 'Done' }).click();
    await chips.getByRole('button', { name: 'Paused', exact: true }).click();
    await expect(page).toHaveURL(/status=paused&agent=bea$/);
    await expect(page.getByRole('link', { name: /Weekly cleanup/ })).toBeVisible();
    await expect(page.getByRole('link', { name: /Weekday digest/ })).toHaveCount(0);

    await page.goto(env.base + '/routines');
    await page.getByRole('link', { name: /Nightly health/ }).click();
    const facts = page.locator('.routine-fields');
    await expect(facts.getByText('Every day at 02:00, America/Los_Angeles', { exact: true })).toBeVisible();
    await expect(facts.getByText('Failing', { exact: true })).toBeVisible();
    await expect(page.getByRole('heading', { name: 'Last runs' })).toBeVisible();
    await page.locator('.routine-runs details summary').first().click();
    await expect(page.locator('.routine-runs')).toContainText('Probe timed out.');
    for (const name of ['Edit', 'Pause', 'Archive']) await expect(page.getByRole('button', { name, exact: true })).toBeVisible();
    await noSideScroll(page);
    await capture(page, 'routine-detail');

    // Activity: /log keeps working as a redirect, with the day group heading, and the filters narrow the list.
    await page.goto(env.base + '/log');
    await expect(page).toHaveURL(env.base + '/activity');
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
    await expect(page.getByLabel('What', { exact: true }).locator('option')).toHaveText(['All', 'Tasks', 'Projects', 'Documents', 'Roles', 'Routines', 'Settings']);
    await page.getByLabel('Who', { exact: true }).selectOption({ label: 'Bea' });
    await expect(rows.filter({ hasText: 'Owner task in Atlas' })).toHaveCount(0);
    await expect(rows.filter({ hasText: 'Bea task in Borealis' }).first()).toBeVisible();
    await expect(rows.first().locator('.log-meta')).toContainText('Bea');
    await page.getByLabel('What', { exact: true }).selectOption({ label: 'Routines' });
    await expect(rows.filter({ hasText: 'Bea task in Borealis' })).toHaveCount(0);
    await expect(rows.filter({ hasText: 'Weekday digest' }).first()).toBeVisible();
    await page.getByLabel('Project', { exact: true }).selectOption({ label: 'Borealis' });
    await expect(rows.filter({ hasText: 'Weekly cleanup' })).toHaveCount(0);
    await expect(rows.filter({ hasText: 'Weekday digest' }).first()).toBeVisible();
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
