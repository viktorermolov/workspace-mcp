import { expect, test, type Page, pageLoaded } from './loaded.ts';
import { mkdirSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { all, run, tx } from '../src/db/db.ts';
import { call, connectAgent, registerOwner, startService } from '../test/helpers/harness.ts';

/** Picks a list filter: in the row on a computer, in the "Filters" sheet on a phone (spec 3.5, #368). */
async function choose(page: Page, desktop: boolean, name: string, option: string | { label: string }) {
  if (!desktop) {
    const toggle = page.locator('.ui-filter-toggle');
    if ((await toggle.getAttribute('aria-expanded')) !== 'true') await toggle.click();
  }
  await page.getByRole('combobox', { name, exact: true }).selectOption(option);
  if (!desktop) await page.locator('.ui-filter-done').click();
}

test('owner tasks: grouped list, inline status with validation and audit, and dependency edges on the task page', async ({ page, context }, info) => {
  test.setTimeout(150_000);
  const desktop = info.project.name === 'desktop';
  await page.setViewportSize(desktop ? { width: 1280, height: 800 } : { width: 375, height: 812 });
  const server = await startService({ adminChannel: false, env: { UI_DIR: resolve('dist/ui') } });
  try {
    const owner = (await registerOwner(server)).browser;
    await context.addCookies([...owner.cookies].map(([name, value]) => ({ name, value, url: server.base })));
    const emptyCopy = 'No tasks yet. Tasks you or a connected agent create appear here.';
    const filteredCopy = 'No tasks match these filters.';
    await page.goto(server.base + '/tasks');
    await expect(page.getByText(emptyCopy)).toBeVisible();
    await expect(page.getByText(filteredCopy)).toHaveCount(0);
    const listStatus = page.getByRole('combobox', { name: 'Status', exact: true, includeHidden: true });
    await expect(listStatus.locator('option[value="open"]')).toHaveText('Open (0)');
    if (!desktop) {
      await page.locator('.ui-filter-toggle').click();
      expect((await listStatus.boundingBox())!.width).toBeGreaterThanOrEqual(300);
      await page.locator('.ui-filter-done').click();
    }

    await owner.json('/api/owner/roles', { json: { name: 'Design', slug: 'design' } });
    const engineering = await owner.json<{ id: string; slug: string }>('/api/owner/roles', { json: { name: 'Engineering', slug: 'engineering' } });
    const create = (json: Record<string, unknown>) => owner.json<{ id: string; rev: number }>('/api/owner/tasks', { json });
    const dashboard = await owner.json<{ id: string }>('/api/owner/projects', { json: { name: 'Dashboard', slug: 'dashboard' } });
    const prerequisite = await create({ title: 'Sketch dashboard cards', status: 'done', result: 'Sketches attached.', role: 'design' });
    const selected = await create({ title: 'Build dashboard cards', role: 'engineering', project: dashboard.id, priority: 'high', depends_on: [prerequisite.id] });
    await create({ title: 'Review dashboard cards', status: 'in_review', role: 'engineering', depends_on: [selected.id] });
    await create({ title: 'Run acceptance checks', status: 'in_progress', role: 'engineering' });
    if (desktop) {
      for (let i = 0; i < 3; i++) await create({ title: `Card sizing sample ${i + 1}`, role: 'engineering', project: dashboard.id });
    } else {
      for (let i = 0; i < 55; i++) await create({ title: `Synthetic open task ${i + 1}`, role: 'engineering' });
      await create({ title: 'Blocked demo task', role: 'engineering', status: 'blocked', blocking_reason: 'Waiting for a sample.' });
    }

    await test.step('the default Open list is grouped by status and counts every open status', async () => {
      await page.goto(server.base + '/tasks');
      // "Open" is not done and not cancelled: open, in progress, blocked and in review (#368).
      await expect(listStatus.locator('option[value="open"]')).toHaveText(desktop ? 'Open (6)' : 'Open (59)');
      await expect(page.getByText(emptyCopy)).toHaveCount(0);
      await expect(page.locator('.task-group h2')).toHaveText(
        desktop ? ['In review', 'In progress', 'Open'] : ['Blocked', 'In review', 'In progress', 'Open'],
      );
      await expect(page.locator('.task-group.state-open .ui-section-count')).toHaveText(desktop ? '4' : '56');
      await expect(page.getByRole('link', { name: /Sketch dashboard cards/ })).toHaveCount(0);
      await choose(page, desktop, 'Status', 'cancelled');
      await expect(page.getByText(filteredCopy)).toBeVisible();
      await expect(page.locator('.task-empty').getByRole('button', { name: 'Clear filters' })).toBeVisible();
      await choose(page, desktop, 'Status', 'all');
      await expect(page.locator('.task-group.state-done')).toContainText('Sketch dashboard cards');
      await pageLoaded(page);
      expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
    });

    await test.step('status changes in place on the task page, asks why for Blocked and keeps a stale change out', async () => {
      await page.goto(server.base + '/tasks/' + selected.id);
      const facts = page.locator('#task-facts');
      const status = facts.getByRole('combobox', { name: 'Status', exact: true });
      await expect(status).toHaveValue('open');
      await expect(status).toHaveCSS('font-size', '16px');
      expect((await status.boundingBox())?.height).toBeGreaterThanOrEqual(44);
      await status.selectOption('blocked');
      const reason = facts.getByLabel('Why is it blocked?');
      await expect(reason).toBeFocused();
      await expect(reason).toHaveCSS('font-size', '16px');
      const saveReason = facts.getByRole('button', { name: 'Save', exact: true });
      await expect(saveReason).toBeDisabled();
      await facts.getByRole('button', { name: 'Cancel', exact: true }).click();
      await expect(status).toHaveValue('open');
      await expect(reason).toHaveCount(0);

      // A genuine concurrent owner change bumps the same task's revision.
      await status.selectOption('blocked');
      await reason.fill('Stale move is rejected.');
      const concurrent = await create({ id: selected.id, rev: selected.rev, result: 'Updated by another editor.' });
      // Wait for the real live stream to refresh the task, not for a convenient timing window.
      // The draft must keep its original revision and input even though other facts are current.
      await expect(page.getByText('Updated by another editor.', { exact: true })).toBeVisible();
      await expect(reason).toHaveValue('Stale move is rejected.');
      await expect(status).toHaveValue('blocked');
      await saveReason.click();
      await expect(facts.getByRole('alert')).toBeVisible();
      await expect(status).toHaveValue('open');
      await expect(page.locator('.task-detail-summary .status-pill')).toContainText('Open');
      await create({ id: selected.id, rev: concurrent.rev, result: 'Another live edit after the conflict.' });
      await expect(page.getByText('Another live edit after the conflict.', { exact: true })).toBeVisible();
      await expect(facts.getByRole('alert')).toBeVisible();
      const refresh = facts.getByRole('button', { name: 'Refresh task' });
      await expect(refresh).toBeVisible();
      if (process.env.SCREENSHOT_DIR) {
        mkdirSync(process.env.SCREENSHOT_DIR, { recursive: true });
        await refresh.scrollIntoViewIfNeeded();
        await page.screenshot({ path: join(process.env.SCREENSHOT_DIR, `task-conflict-${info.project.name}.png`), fullPage: false });
      }
      await refresh.click();
      await expect(facts.getByRole('alert')).toHaveCount(0);
      await expect(page.getByRole('heading', { name: 'Result' })).toBeVisible();

      await status.selectOption('blocked');
      await expect(saveReason).toBeDisabled();
      await reason.fill('Awaiting synthetic acceptance notes.');
      await saveReason.click();
      await expect(page.locator('.task-detail-summary .status-pill')).toContainText('Blocked');
      await expect(page.getByText('Blocked: Awaiting synthetic acceptance notes.')).toBeVisible();
      await expect(status).toHaveValue('blocked');
      const audit = all<{ summary: string }>(server.svc.db, "SELECT summary FROM event WHERE entity_id = ? AND action = 'task.updated'", selected.id);
      expect(audit).toHaveLength(3);
      expect(audit.filter(({ summary }) => summary.includes('status'))).toHaveLength(1);
      await pageLoaded(page);
      expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);

      await page.goto(server.base + '/tasks');
      await expect(page.locator('.task-group.state-blocked')).toContainText('Blocked: Awaiting synthetic acceptance notes.');
      await expect(listStatus.locator('option[value="blocked"]')).toHaveText(`Blocked (${desktop ? 1 : 2})`);
      // What a task waits for is on its row, even when the prerequisite is listed in another group.
      await expect(page.getByRole('link', { name: /Review dashboard cards/ })).toContainText('Waits for: Build dashboard cards');
    });

    await test.step('task page renders parent, both edge directions, ownership and bounded remainders', async () => {
      const root = await create({ title: 'Parent task example' });
      const project = dashboard;
      const focus = await create({ title: 'Detailed task sample', description: 'Confirm the layout matches the template.',
        parent_id: root.id, project: project.id, role: engineering.id, for_agent: '*' });
      const downstream = await create({ title: 'Dependent task example', depends_on: [focus.id] });
      const retired = await create({ title: 'Retired task example', depends_on: [focus.id] });
      await owner.json('/api/owner/archive', { json: { type: 'task', id: retired.id } });
      const { client } = await connectAgent(server, owner, 'Sample platform');
      try {
        const { connections } = await owner.json<{ connections: { client_id: string }[] }>('/api/owner/connections');
        const platform = connections[0]!.client_id;
        await owner.json(`/api/owner/connections/${encodeURIComponent(platform)}/roles`, { json: { roles: [engineering.id], confirm: true } });
        const agent = await owner.json<{ slug: string }>('/api/owner/agents', { json: { name: 'Bea', platform, roles: [engineering.id] } });
        await call(client, 'claim_task', { id: focus.id, agent: agent.slug, claimed_role: engineering.slug });
      } finally {
        await client.close();
      }
      // Simulate an imported workspace with more edges than the bounded preview.
      const examples: string[] = [];
      for (let i = 0; i < 102; i++) examples.push((await create({ title: `Synthetic prerequisite ${i}`, parent_id: focus.id })).id);
      tx(server.svc.db, () => {
        for (const item of examples) {
          run(server.svc.db, 'INSERT INTO task_dependency (task_id, depends_on_id) VALUES (?, ?)', focus.id, item);
        }
      });

      await page.goto(server.base + '/tasks/' + focus.id);
      await expect(page.getByRole('heading', { name: 'Detailed task sample', exact: true })).toBeVisible();
      const facts = page.locator('.task-detail-facts');
      const actions = page.locator('.task-detail-actions');
      await expect(facts.locator('dt')).toHaveText(['Status', 'Project', 'Role', 'Assigned to', 'Created by', 'Picked up by', 'Priority', 'Created', 'Updated']);
      const claimed = page.getByText('Bea · Sample platform as @engineering');
      const more = page.getByRole('button', { name: 'More details', exact: true });
      if (desktop) {
        // A computer shows every fact beside the content; the disclosure is for a phone.
        await expect(more).toBeHidden();
        await expect(claimed).toBeVisible();
      } else {
        // A phone shows Status, Project and Assigned to; the rest open under "More details" (spec 3.6).
        await expect(claimed).toBeHidden();
        await expect(more).toHaveAttribute('aria-expanded', 'false');
        await more.click();
        await expect(claimed).toBeVisible();
        await expect(page.getByRole('button', { name: 'Fewer details', exact: true })).toHaveAttribute('aria-expanded', 'true');
      }
      await expect(facts.getByRole('link', { name: '@engineering' })).toHaveAttribute('href', '/roles/engineering');
      await expect(facts.getByRole('link', { name: 'Dashboard' })).toHaveAttribute('href', '/projects/dashboard');
      // Nobody is assigned and an agent takes the role, so Assigned to is a picker that starts on "No agent" (#505).
      await expect(facts.getByRole('combobox', { name: 'Assigned to' })).toHaveValue('');
      await expect(facts.locator('div').filter({ hasText: /^Created by/ }).locator('dd')).toHaveText('You');
      await expect(page.locator('.task-detail-summary')).toContainText(focus.id);
      const bodyText = page.locator('.task-detail').getByText('Confirm the layout matches the template.');
      const contrastTargets = facts.locator('dt, dd a').or(page.locator('.task-detail-summary .status-pill')).or(bodyText);
      for (const theme of ['light', 'dark']) {
        await page.evaluate((mode) => document.documentElement.setAttribute('data-theme', mode), theme);
        expect(await contrastTargets.evaluateAll((elements) => {
          const luminance = (value: string) => value.match(/\d+/g)!.slice(0, 3).map((n) => Number(n) / 255)
            .map((n) => n <= .04045 ? n / 12.92 : ((n + .055) / 1.055) ** 2.4)
            .reduce((sum, n, k) => sum + n * [0.2126, 0.7152, 0.0722][k]!, 0);
          return Math.min(...elements.map((el) => {
            let surface: Element | null = el;
            while (surface && getComputedStyle(surface).backgroundColor === 'rgba(0, 0, 0, 0)') surface = surface.parentElement;
            const values = [luminance(getComputedStyle(el).color), luminance(getComputedStyle(surface ?? document.body).backgroundColor)];
            return (Math.max(...values) + .05) / (Math.min(...values) + .05);
          }));
        })).toBeGreaterThanOrEqual(4.5);
      }
      await page.evaluate(() => document.documentElement.removeAttribute('data-theme'));
      // One page: no tabs, every section in order, the conversation right after the description (#505).
      await expect(page.getByRole('navigation', { name: 'Task view' })).toHaveCount(0);
      await expect(page.locator('.task-main > .ui-section > .ui-section-head h2')).toHaveText(['Description', 'Conversation', 'Checklist', 'Dependencies']);
      for (const target of await actions.getByRole('button').all()) {
        expect((await target.boundingBox())?.height).toBeGreaterThanOrEqual(44);
      }
      const menuToggle = actions.getByRole('button', { name: 'More actions' });
      await expect(menuToggle).toHaveAttribute('aria-expanded', 'false');
      await menuToggle.click();
      await expect(actions.getByRole('button', { name: 'Archive task' })).toBeVisible();
      await actions.getByRole('link', { name: 'Version history', exact: true }).click();
      await expect(page).toHaveURL(new RegExp('/history/task/' + focus.id + '$'));
      await expect(page.getByRole('heading', { name: 'History: Detailed task sample' })).toBeVisible();
      // A task's versions are read-only: the server refuses to roll a task back.
      await expect(page.getByRole('button', { name: /^Restore/ })).toHaveCount(0);
      await page.getByRole('link', { name: 'Back to Detailed task sample', exact: true }).click();
      await expect(page).toHaveURL(new RegExp('/tasks/' + focus.id + '$'));
      // The task's own activity, which the History tab showed, is in the same menu.
      await page.getByRole('button', { name: 'More actions' }).click();
      await actions.getByRole('link', { name: 'Activity', exact: true }).click();
      await expect(page).toHaveURL(new RegExp('/activity\\?entity_type=task&entity_id=' + focus.id + '$'));
      await expect(page.getByRole('heading', { name: 'History of one item' })).toBeVisible();
      await page.getByRole('link', { name: 'Back to Detailed task sample', exact: true }).click();
      await expect(page).toHaveURL(new RegExp('/tasks/' + focus.id + '$'));
      const parent = page.locator('.task-parent');
      await expect(parent).toContainText('Subtask of');
      await expect(parent.getByRole('link', { name: 'Parent task example' })).toHaveAttribute('href', '/tasks/' + root.id);
      const relation = (name: string) => page.locator('.task-relations').filter({ has: page.getByRole('heading', { name, exact: true }) });
      const dependents = relation('Blocks');
      await expect(dependents.getByRole('link', { name: 'Dependent task example' })).toHaveAttribute('href', '/tasks/' + downstream.id);
      await expect(dependents).toContainText('Open');
      await expect(dependents.getByRole('link', { name: 'Retired task example' })).toHaveCount(0);
      await expect(relation('Depends on')).toContainText('2 more');
      // Dependencies stay editable: "Change dependencies" opens the form with its "Depends on" picker.
      await page.getByRole('button', { name: 'Change dependencies' }).click();
      await expect(page.getByRole('heading', { name: 'Edit task' })).toBeVisible();
      await expect(page.getByLabel('Depends on')).toBeVisible();
      await page.getByRole('button', { name: 'Cancel', exact: true }).click();
      await expect(page.getByRole('heading', { name: 'Edit task' })).toHaveCount(0);
      const checklist = page.locator('#checklist');
      await expect(checklist.getByText('2 more subtasks')).toBeVisible();
      await expect(checklist.getByRole('link', { name: 'Add subtask' })).toHaveAttribute('href', `/tasks/new?parent=${focus.id}&project=dashboard`);
      await page.goto(server.base + '/tasks/' + focus.id);
      // Measure the rendered task, not the loading screen that comes before it.
      await expect(page.getByRole('heading', { name: 'Detailed task sample', exact: true })).toBeVisible();
      await pageLoaded(page);
      expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);

      await owner.json('/api/owner/archive', { json: { type: 'task', id: focus.id } });
      await page.reload();
      await expect(page.locator('.task-detail-summary').getByText('Archived', { exact: true })).toBeVisible();
      await expect(dependents.getByRole('link', { name: 'Retired task example' })).toBeVisible();
      await page.getByRole('button', { name: 'More actions' }).click();
      await expect(page.getByRole('button', { name: 'Restore task' })).toBeVisible();
    });

    await test.step('agent and archived role filters apply before the cap and persist across reloads', async () => {
      const { client } = await connectAgent(server, owner, 'Synthetic platform');
      await client.close();
      const { connections } = await owner.json<{ connections: { client_id: string; name: string }[] }>('/api/owner/connections');
      const platform = connections.find((item) => item.name === 'Synthetic platform')!.client_id;
      await owner.json(`/api/owner/connections/${encodeURIComponent(platform)}/roles`, { json: { roles: [engineering.id], confirm: true } });
      for (const [name, priority] of [['Ava', 'urgent'], ['Ben', 'low']]) {
        const { slug } = await owner.json<{ slug: string }>('/api/owner/agents', { json: { name, platform, roles: [engineering.id] } });
        await create({ title: `Fixture for ${name}`, role: engineering.id, for_agent: slug, priority });
      }
      const old = await owner.json<{ id: string }>('/api/owner/roles', { json: { name: 'Old role', slug: 'old-role' } });
      await create({ title: 'Task of archived role', role: old.id });
      await owner.json('/api/owner/archive', { json: { type: 'role', id: old.id } });
      await page.goto(server.base + '/tasks');
      const ava = page.getByRole('link', { name: /Fixture for Ava/ });
      const ben = page.getByRole('link', { name: /Fixture for Ben/ });
      await expect(ava).toContainText('Assigned to Ava');
      await expect(ava.locator('.task-priority')).toContainText(/urgent/i);
      await expect(ben).toContainText('Assigned to Ben');
      // Only High and Urgent are tagged on a row (spec 3.5).
      await expect(ben.locator('.task-priority')).toHaveCount(0);
      const agents = page.getByRole('combobox', { name: 'Assigned to', exact: true, includeHidden: true });
      await choose(page, desktop, 'Assigned to', { label: 'Ava' });
      await expect(page).toHaveURL(/agent=ava/);
      await expect(ava).toBeVisible();
      await expect(ben).toHaveCount(0);
      await page.reload();
      await expect(agents).toHaveValue('ava');
      await expect(ava).toBeVisible();
      await expect(ben).toHaveCount(0);

      await choose(page, desktop, 'Assigned to', '-');
      const roleFilter = page.getByRole('combobox', { name: 'Role', exact: true, includeHidden: true });
      await choose(page, desktop, 'Role', 'old-role');
      await expect(roleFilter.locator('optgroup[label="Archived"] option')).toHaveText('Old role (archived)');
      await expect(page.getByRole('link', { name: /Task of archived role/ })).toContainText('No agent assigned');
      await expect(ava).toHaveCount(0);

      const { member_id: member } = await owner.json<{ member_id: string }>('/api/owner/me');
      const insert = (i: number) => run(server.svc.db,
        `INSERT INTO task (id, member_id, role_id, title, status, created_by_kind, created_at, updated_at) VALUES (?,?,?,?, 'open', 'owner',?,?)`,
        `task_cap_${i.toString().padStart(4, '0')}`, member, old.id, `Capped fixture ${i}`, '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z');
      tx(server.svc.db, () => { for (let i = 0; i < 1999; i++) insert(i); });
      const limit = await owner.json<{ tasks: unknown[]; truncated: boolean }>('/api/owner/tasks?role=old-role&agent=-');
      expect(limit.tasks).toHaveLength(2000);
      expect(limit.truncated).toBe(false);
      insert(1999);
      await page.reload();
      const capWarning = page.getByRole('status').filter({ hasText: 'Showing the first 2,000 matching tasks.' });
      await expect(capWarning).toBeVisible();
      await expect(page.getByRole('link', { name: /Task of archived role/ })).toHaveCount(0);
      await choose(page, desktop, 'Assigned to', { label: 'Ben' });
      await expect(capWarning).toHaveCount(0);
      await expect(page.getByText(filteredCopy)).toBeVisible();
    });

    await test.step('mobile list action clears the last row and priority is readable in both themes', async () => {
      const project = await owner.json<{ id: string }>('/api/owner/projects', { json: { name: 'Mobile list project', slug: 'mobile-list' } });
      for (let i = 0; i < 14; i++) await create({
        title: `List layout sample ${i} with a descriptive title that wraps clearly on a phone screen`,
        project: project.id, priority: (['urgent', 'high', 'low', 'normal'] as const)[i % 4],
      });
      await page.goto(server.base + '/tasks?project=mobile-list');
      const rows = page.locator('.task-row');
      await expect(rows).toHaveCount(14);
      await expect(rows.first().locator('.task-row-line').first()).toContainText(/Mobile list project\s*·\s*Open/);
      const fab = page.getByRole('button', { name: 'New task', exact: true });
      if (!desktop) {
        await expect(rows.first().locator('.task-title')).toHaveCSS('-webkit-line-clamp', '2');
        expect((await fab.boundingBox())!.width).toBeGreaterThanOrEqual(44);
        await page.evaluate(() => window.scrollTo(0, document.documentElement.scrollHeight));
        const last = (await rows.last().boundingBox())!;
        const floating = (await fab.boundingBox())!;
        expect(last.y + last.height).toBeLessThan(floating.y);
      } else {
        await expect(page.locator('nav.tabbar .tab-create')).toBeHidden();
        await expect(fab).toBeVisible();
      }
      for (const theme of ['light', 'dark']) {
        await page.evaluate((value) => document.documentElement.setAttribute('data-theme', value), theme);
        const ratios = await rows.locator('.task-priority').evaluateAll((badges) => badges.map((badge) => {
          const style = getComputedStyle(badge);
          const luminance = (color: string) => color.match(/\d+/g)!.slice(0, 3).map((part) => Number(part) / 255)
            .map((n) => n <= .04045 ? n / 12.92 : ((n + .055) / 1.055) ** 2.4)
            .reduce((sum, n, i) => sum + n * [.2126, .7152, .0722][i]!, 0);
          const a = luminance(style.color), b = luminance(style.backgroundColor);
          return (Math.max(a, b) + 0.05) / (Math.min(a, b) + 0.05);
        }));
        // Four urgent and four high; Normal and Low carry no tag on a row.
        expect(ratios).toHaveLength(8);
        for (const ratio of ratios) expect(ratio).toBeGreaterThanOrEqual(4.5);
        await pageLoaded(page);
        expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
      }
      await fab.click();
      await expect(page).toHaveURL(/\/tasks\/new\?project=mobile-list$/);
    });
  } finally {
    await server.close();
  }
});

test('live changes retain the Done draft and inline priority conflict until explicit refresh', async ({ page, context }) => {
  const server = await startService({ adminChannel: false, env: { UI_DIR: resolve('dist/ui') } });
  try {
    const owner = (await registerOwner(server)).browser;
    await context.addCookies([...owner.cookies].map(([name, value]) => ({ name, value, url: server.base })));
    const save = (json: Record<string, unknown>) => owner.json<{ id: string; rev: number }>('/api/owner/tasks', { json });
    const task = await save({ title: 'Concurrent inline edits' });
    await page.goto(server.base + '/tasks/' + task.id);
    const facts = page.locator('#task-facts');
    const status = facts.getByRole('combobox', { name: 'Status', exact: true });
    await expect(status).toHaveValue('open');
    await status.selectOption('done');
    const result = facts.getByLabel('What came of it?');
    await result.fill('My draft result.');
    const concurrent = await save({ id: task.id, rev: task.rev, result: 'Another editor supplied a result.' });
    await expect(page.getByText('Another editor supplied a result.', { exact: true })).toBeVisible();
    await expect(result).toHaveValue('My draft result.');
    await facts.getByRole('button', { name: 'Save', exact: true }).click();
    await expect(facts.getByRole('alert')).toBeVisible();
    await expect(status).toHaveValue('open');
    await facts.getByRole('button', { name: 'Refresh task' }).click();
    await expect(facts.getByRole('alert')).toHaveCount(0);

    // Hold the browser write until a genuine concurrent owner edit has advanced the revision.
    const priority = facts.getByRole('combobox', { name: 'Priority', exact: true });
    await page.route('**/api/owner/tasks', async (route) => {
      if (route.request().method() !== 'POST') return route.continue();
      await save({ id: task.id, rev: concurrent.rev, priority: 'low' });
      await route.continue();
    }, { times: 1 });
    await priority.selectOption('urgent');
    await expect(facts.getByRole('alert')).toBeVisible();
    await expect(priority).toHaveValue('low');
    await expect(facts.getByRole('button', { name: 'Refresh task' })).toBeVisible();
    await facts.getByRole('button', { name: 'Refresh task' }).click();
    await expect(facts.getByRole('alert')).toHaveCount(0);
    await priority.selectOption('high');
    await expect.poll(async () => (await owner.json<{ priority: string; result: string; status: string }>(`/api/owner/entity/task/${task.id}`)).priority).toBe('high');
    const final = await owner.json<{ result: string; status: string }>(`/api/owner/entity/task/${task.id}`);
    expect([final.result, final.status]).toEqual(['Another editor supplied a result.', 'open']);
  } finally {
    await server.close();
  }
});

test('a concurrent work-type change cannot hide a rejected assignee edit', async ({ page, context }, info) => {
  await page.setViewportSize(info.project.name === 'desktop' ? { width: 1280, height: 800 } : { width: 375, height: 812 });
  const server = await startService({ adminChannel: false, env: { UI_DIR: resolve('dist/ui') } });
  try {
    const owner = (await registerOwner(server)).browser;
    await context.addCookies([...owner.cookies].map(([name, value]) => ({ name, value, url: server.base })));
    const role = await owner.json<{ id: string }>('/api/owner/roles', { json: { name: 'Engineering', slug: 'engineering' } });
    const { client } = await connectAgent(server, owner, 'Synthetic platform');
    await client.close();
    const { connections } = await owner.json<{ connections: { client_id: string }[] }>('/api/owner/connections');
    const platform = connections[0]!.client_id;
    await owner.json(`/api/owner/connections/${encodeURIComponent(platform)}/roles`, { json: { roles: [role.id], confirm: true } });
    const agent = await owner.json<{ slug: string }>('/api/owner/agents', { json: { name: 'Ava', platform, roles: [role.id] } });
    const task = await owner.json<{ id: string; rev: number }>('/api/owner/tasks', { json: { title: 'Synthetic reassignment', for_agent: agent.slug } });
    await page.goto(server.base + '/tasks/' + task.id);
    const facts = page.locator('#task-facts');
    const assigned = facts.getByRole('combobox', { name: 'Assigned to', exact: true });
    await expect(assigned).toHaveValue(agent.slug);
    await page.route('**/api/owner/tasks', async (route) => {
      if (route.request().method() !== 'POST') return route.continue();
      await owner.json('/api/owner/tasks', { json: { id: task.id, rev: task.rev, role: role.id, result: 'New work type by another editor.' } });
      await expect(page.getByText('New work type by another editor.', { exact: true })).toBeVisible();
      await expect(assigned).toHaveCount(0); // the sole eligible choice is now mandatory
      await route.continue();
    }, { times: 1 });
    const rejected = page.waitForResponse((r) => r.url().endsWith('/api/owner/tasks') && r.request().method() === 'POST');
    await assigned.selectOption('');
    expect((await rejected).status()).toBe(409);
    await expect(facts.getByRole('alert')).toBeVisible();
    await expect(facts.getByRole('link', { name: 'Ava', exact: true })).toBeVisible();
    const refresh = facts.getByRole('button', { name: 'Refresh task' });
    if (process.env.SCREENSHOT_DIR) {
      mkdirSync(process.env.SCREENSHOT_DIR, { recursive: true });
      await refresh.scrollIntoViewIfNeeded();
      await page.screenshot({ path: join(process.env.SCREENSHOT_DIR, `assignee-conflict-${info.project.name}.png`), fullPage: false });
    }
    await refresh.click();
    await expect(facts.getByRole('alert')).toHaveCount(0);
    const saved = await owner.json<{ role: string; for_agent: string }>(`/api/owner/entity/task/${task.id}`);
    expect([saved.role, saved.for_agent]).toEqual(['engineering', agent.slug]);
  } finally {
    await server.close();
  }
});
