import { expect, test } from '@playwright/test';
import { resolve } from 'node:path';
import { all, run, tx } from '../src/db/db.ts';
import { call, connectAgent, registerOwner, startService } from '../test/helpers/harness.ts';

test('owner tasks: switch views, move with validation and audit, and follow dependency edges', async ({ page, context }, info) => {
  const desktop = info.project.name === 'desktop';
  await page.setViewportSize(desktop ? { width: 1280, height: 800 } : { width: 375, height: 812 });
  const server = await startService({ adminChannel: false, env: { UI_DIR: resolve('dist/ui') } });
  try {
    const owner = (await registerOwner(server)).browser;
    await context.addCookies([...owner.cookies].map(([name, value]) => ({ name, value, url: server.base })));
    const emptyCopy = 'No tasks yet. Tasks you or a connected agent create appear here. Use New task, or ask a connected agent to add one.';
    await page.goto(server.base + '/tasks');
    await expect(page.getByText(emptyCopy)).toBeVisible();
    await expect(page.getByText('No tasks match these filters. Change or clear the filters, or use New task.')).toHaveCount(0);
    const listStatus = page.getByRole('combobox', { name: 'Status', exact: true });
    await expect(listStatus.locator('option[value="active"]')).toHaveText('Open and in progress (0)');
    if (!desktop) expect((await listStatus.boundingBox())!.width).toBeGreaterThanOrEqual(300);

    await owner.json('/api/owner/roles', { json: { name: 'Design', slug: 'design' } });
    const engineering = await owner.json<{ id: string; slug: string }>('/api/owner/roles', { json: { name: 'Engineering', slug: 'engineering' } });
    const create = (json: Record<string, unknown>) => owner.json<{ id: string; rev: number }>('/api/owner/tasks', { json });
    const dashboard = await owner.json<{ id: string }>('/api/owner/projects', { json: { name: 'Dashboard', slug: 'dashboard' } });
    const prerequisite = await create({ title: 'Sketch dashboard cards', status: 'done', role: 'design' });
    const selected = await create({ title: 'Build dashboard cards', role: 'engineering', project: dashboard.id, priority: 'high', depends_on: [prerequisite.id] });
    await create({ title: 'Review dashboard cards', status: 'in_review', role: 'engineering', depends_on: [selected.id] });
    await create({ title: 'Run acceptance checks', status: 'in_progress', role: 'engineering' });
    if (desktop) {
      for (let i = 0; i < 3; i++) await create({ title: `Card sizing sample ${i + 1}`, role: 'engineering', project: dashboard.id });
    } else {
      for (let i = 0; i < 55; i++) await create({ title: `Synthetic open task ${i + 1}`, role: 'engineering' });
      await create({ title: 'Blocked demo task', role: 'engineering', status: 'blocked', blocking_reason: 'Waiting for a sample.' });
    }

    await page.goto(server.base + '/tasks');
    // Default "Open and in progress" counts only open + in_progress (#366).
    await expect(listStatus.locator('option[value="active"]')).toHaveText(
      desktop ? 'Open and in progress (5)' : 'Open and in progress (57)',
    );
    await expect(page.getByText(emptyCopy)).toHaveCount(0);
    await listStatus.selectOption('cancelled');
    await expect(page.getByText('No tasks match these filters. Change or clear the filters, or use New task.')).toBeVisible();
    // Clear the status query so Kanban still defaults to all statuses.
    await page.goto(server.base + '/tasks');
    await expect(listStatus.locator('option[value="active"]')).toHaveText(
      desktop ? 'Open and in progress (5)' : 'Open and in progress (57)',
    );
    await page.getByRole('button', { name: 'Kanban', exact: true }).click();
    await expect(page).toHaveURL(/view=kanban/);
    const lanes = page.getByRole('region', { name: 'Kanban board' });
    await expect(lanes.getByRole('region')).toHaveCount(desktop ? 6 : 1);
    const switcher = page.getByRole('group', { name: 'Kanban statuses' });
    const layout = () => lanes.evaluate((board) => ({
      viewportOverflow: document.documentElement.scrollWidth > innerWidth,
      boardOverflow: board.scrollWidth > board.clientWidth,
      laneRows: new Set(Array.from(board.children).filter((lane) => lane.getClientRects().length).map((lane) => lane.getBoundingClientRect().top)).size,
    }));
    await expect.poll(layout).toEqual({
      viewportOverflow: false,
      boardOverflow: desktop,
      laneRows: 1,
    });
    if (desktop) {
      await lanes.focus();
      await page.keyboard.press('ArrowRight');
      await expect.poll(() => lanes.evaluate((board) => board.scrollLeft)).toBeGreaterThan(0);
      await lanes.evaluate((board) => { board.scrollLeft = 0; });
      await expect(switcher).toBeHidden();
      const open = lanes.getByRole('region', { name: 'Open', exact: true });
      const cards = open.locator('.task-board-card');
      await expect(cards).toHaveCount(4);
      const fourth = (await cards.nth(3).boundingBox())!;
      expect(fourth.y + fourth.height).toBeLessThanOrEqual(800);
      if (process.env.KANBAN_ACCESS_CAPTURE === '1') await page.screenshot({ path: 'docs/screenshots/285/desktop.png', fullPage: false });
    } else {
      const blocked = switcher.getByRole('button', { name: /^blocked 1$/i });
      for (const viewport of [{ width: 375, height: 812 }, { width: 390, height: 844 }]) {
        await page.setViewportSize(viewport);
        await expect(switcher.getByRole('button')).toHaveCount(6);
        await expect(switcher.getByRole('button', { name: /^open 56$/i })).toHaveAttribute('aria-pressed', 'true');
        for (const control of await switcher.getByRole('button').all()) {
          const b = (await control.boundingBox())!;
          expect(b.height).toBeGreaterThanOrEqual(44);
          expect(b.y + b.height).toBeLessThan(viewport.height - 56);
        }
        const last = lanes.locator('.task-board-lane.is-active .task-board-card .task-view-title').last();
        await last.scrollIntoViewIfNeeded();
        await expect.poll(() => page.evaluate(() => scrollY)).toBeGreaterThan(1000);
        // Viewport intersection only. A click would scroll a static switch back into view.
        await expect(switcher).toBeInViewport();
        await blocked.click();
        await expect(lanes.getByRole('region', { name: /^blocked$/i })).toContainText('Blocked demo task');
        await expect(lanes.getByRole('region')).toHaveCount(1);
        if (process.env.KANBAN_ACCESS_CAPTURE === '1') await page.screenshot({ path: `docs/screenshots/285/phone-${viewport.width}.png`, fullPage: false });
        await switcher.getByRole('button', { name: /^open 56$/i }).click();
      }
      await switcher.getByRole('button', { name: /^done 1$/i }).click();
    }
    const card = lanes.locator('.task-board-card').filter({ has: page.getByRole('link', { name: 'Build dashboard cards', exact: true }) });
    const trigger = card.getByRole('button', { name: 'Move Build dashboard cards' });
    const mover = card.getByRole('combobox', { name: 'Move to' });
    const confirm = card.getByRole('button', { name: 'Confirm move' });
    const statusPicker = page.getByRole('combobox', { name: 'Status', exact: true });
    const blockedBefore = desktop ? 0 : 1;
    await expect(statusPicker.locator('option[value="blocked"]')).toHaveText(`Blocked (${blockedBefore})`);
    await expect(page.getByRole('group', { name: 'Task view' }).getByRole('button', { name: 'Kanban', exact: true })).toHaveAttribute('aria-pressed', 'true');
    await expect(lanes.getByRole('region', { name: /^done$/i })).toContainText('Sketch dashboard cards');
    if (!desktop) await switcher.getByRole('button', { name: /^open 56$/i }).click();
    await expect(trigger).toHaveAttribute('aria-expanded', 'false');
    await expect(mover).toBeHidden();
    expect((await trigger.boundingBox())?.height).toBeGreaterThanOrEqual(44);
    await trigger.click();
    await expect(trigger).toHaveAttribute('aria-expanded', 'true');
    await expect(mover).toBeFocused();
    await expect(mover).toHaveCSS('font-size', '16px');
    await expect(confirm).toBeDisabled();
    await mover.selectOption('blocked');
    await expect(confirm).toBeDisabled();
    const reason = card.getByLabel('Why it is blocked');
    await expect(reason).toHaveCSS('font-size', '16px');
    await reason.press('Escape');
    await expect(trigger).toBeFocused();
    await expect(mover).toBeHidden();

    // A genuine concurrent owner change bumps the same task's revision.
    await trigger.click();
    await mover.selectOption('blocked');
    await reason.fill('Stale move is rejected.');
    await create({ id: selected.id, rev: selected.rev, result: 'Updated by another editor.' });
    await confirm.click();
    await expect(card.getByRole('alert')).toBeVisible();
    await expect(lanes.getByRole('region', { name: /^open$/i })).toContainText('Build dashboard cards');
    await card.getByRole('button', { name: 'Refresh tasks' }).click();
    await expect(trigger).toHaveAttribute('aria-expanded', 'false');

    await trigger.click();
    await mover.selectOption('blocked');
    await expect(confirm).toBeDisabled();
    await reason.fill('Awaiting synthetic acceptance notes.');
    await confirm.click();
    if (!desktop) await switcher.getByRole('button', { name: /^blocked 2$/i }).click();
    await expect(lanes.getByRole('region', { name: /^blocked$/i })).toContainText('Awaiting synthetic acceptance notes.');
    await expect(statusPicker.locator('option[value="blocked"]')).toHaveText(`Blocked (${blockedBefore + 1})`);
    const audit = all<{ summary: string }>(server.svc.db, "SELECT summary FROM event WHERE entity_id = ? AND action = 'task.updated'", selected.id);
    expect(audit).toHaveLength(2);
    expect(audit.filter(({ summary }) => summary.includes('status'))).toHaveLength(1);
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
    if (process.env.WORKSPACE_TASK_VIEW_SCREENSHOTS === '1') {
      await lanes.evaluate((board) => { board.scrollLeft = 0; });
      await page.screenshot({ path: info.outputPath('kanban.png'), fullPage: true, scale: 'css' });
      if (desktop) {
        await lanes.evaluate((board) => { board.scrollLeft = board.scrollWidth; });
        await page.screenshot({ path: info.outputPath('kanban-scrolled.png'), fullPage: true, scale: 'css' });
      }
    }

    await page.getByRole('button', { name: 'Dependencies', exact: true }).click();
    await page.getByRole('combobox', { name: 'Role', exact: true }).selectOption('engineering');
    await page.getByLabel('Focus task').selectOption(selected.id);
    const graph = page.getByRole('region', { name: 'Task dependency graph' });
    await expect(graph.getByRole('region', { name: 'Prerequisites' })).toContainText('Sketch dashboard cards');
    await expect(graph.getByRole('region', { name: 'Dependent tasks' })).toContainText('Review dashboard cards');
    await expect(graph.getByRole('link', { name: /Build dashboard cards/ })).toHaveAttribute('href', '/tasks/' + selected.id);
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
    if (process.env.WORKSPACE_TASK_VIEW_SCREENSHOTS === '1') await page.screenshot({ path: info.outputPath('dependencies.png'), fullPage: true, scale: 'css' });

    await graph.getByRole('button', { name: /Sketch dashboard cards/ }).click();
    await expect(page).toHaveURL(new RegExp('focus=' + prerequisite.id));
    await expect(graph.getByRole('region', { name: 'Selected task' })).toContainText('Sketch dashboard cards');
    await expect(graph.getByRole('region', { name: 'Dependent tasks' })).toContainText('Build dashboard cards');
    await graph.getByRole('link', { name: /Sketch dashboard cards/ }).click();
    await page.getByRole('link', { name: 'Back to Tasks', exact: true }).click();
    await expect(page).toHaveURL(/view=dependencies/);

    await test.step('task detail renders parent, both edge directions, ownership and bounded remainders', async () => {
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
      const tabs = page.getByRole('navigation', { name: 'Task view' });
      const actions = page.locator('.task-detail-actions');
      await expect(facts.locator('dt')).toHaveText(['Status', 'Role', 'Claimed by', 'Project', 'Priority', 'Progress', 'Created', 'Updated']);
      await expect(facts.getByRole('link', { name: '@engineering' })).toHaveAttribute('href', '/roles/engineering');
      await expect(facts.getByText('Assignee', { exact: true })).toHaveCount(0);
      await expect(facts.getByRole('link', { name: 'Dashboard' })).toHaveAttribute('href', '/projects/dashboard');
      await expect(page.locator('.task-detail-summary')).toContainText(focus.id);
      const bodyText = page.locator('.task-detail').getByText('Confirm the layout matches the template.');
      const contrastTargets = facts.locator('dt, dd .status-pill, dd a').or(tabs.getByRole('link')).or(bodyText);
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
      await expect(tabs.getByRole('link', { name: 'Details', exact: true })).toHaveAttribute('aria-current', 'page');
      await expect(tabs.getByRole('link', { name: /^Checklist/ })).toBeVisible();
      for (const target of await tabs.getByRole('link').or(actions.getByRole('button')).or(actions.getByRole('link')).all()) {
        expect((await target.boundingBox())?.height).toBeGreaterThanOrEqual(44);
      }
      await expect(page.getByRole('heading', { name: 'Description' })).toBeVisible();
      await expect(page.getByRole('heading', { name: 'Comments' })).toBeVisible();
      await tabs.getByRole('link', { name: 'History', exact: true }).click();
      await expect(page).toHaveURL(new RegExp('/log\\?entity_type=task&entity_id=' + focus.id + '$'));
      await expect(page.getByRole('heading', { name: 'History of one item' })).toBeVisible();
      await page.getByRole('link', { name: 'Back to Detailed task sample', exact: true }).click();
      await expect(page).toHaveURL(new RegExp('/tasks/' + focus.id + '$'));
      const parent = page.getByText(/^Parent:/);
      await expect(parent.getByRole('link', { name: 'Parent task example' })).toHaveAttribute('href', '/tasks/' + root.id);
      const dependents = page.getByText(/^Blocks:/);
      await expect(dependents.getByRole('link', { name: 'Dependent task example' })).toHaveAttribute('href', '/tasks/' + downstream.id);
      await expect(dependents).toContainText('(Open)');
      await expect(dependents.getByRole('link', { name: 'Retired task example' })).toHaveCount(0);
      await expect(page.getByText('Bea · Sample platform as @engineering')).toBeVisible();
      await expect(page.locator('dd').filter({ hasText: /by you/ })).toBeVisible();
      await expect(page.getByText(/^Waits for:/)).toContainText('2 more');
      await tabs.getByRole('link', { name: /^Checklist/ }).click();
      await expect(page.getByText('2 more subtasks')).toBeVisible();
      await page.goto(server.base + '/tasks/' + focus.id);
      expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);

      await owner.json('/api/owner/archive', { json: { type: 'task', id: focus.id } });
      await page.reload();
      await expect(page.getByText('Archived', { exact: true })).toBeVisible();
      await expect(dependents.getByRole('link', { name: 'Retired task example' })).toBeVisible();
    });

    await test.step('agent and archived role filters apply before the cap and persist in every task view', async () => {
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
      await expect(ava).toContainText('for Ava');
      await expect(ben).toContainText('low');
      const agents = page.getByRole('combobox', { name: 'Agent', exact: true });
      await agents.selectOption({ label: 'Ava' });
      await expect(page).toHaveURL(/agent=ava/);
      await expect(ava).toBeVisible();
      await expect(ben).toHaveCount(0);
      await page.getByRole('button', { name: 'Kanban', exact: true }).click();
      const avaCard = page.locator('.task-board-card').filter({ has: page.getByRole('link', { name: 'Fixture for Ava' }) });
      await expect(avaCard).toContainText('urgent');
      await expect(avaCard).toContainText('for Ava');
      await expect(ben).toHaveCount(0);
      await page.getByRole('button', { name: 'Dependencies', exact: true }).click();
      await page.reload();
      await expect(agents).toHaveValue('ava');
      await expect(page.getByLabel('Focus task').locator('option', { hasText: 'Fixture for Ava' })).toHaveCount(1);
      await expect(page.getByLabel('Focus task').locator('option', { hasText: 'Fixture for Ben' })).toHaveCount(0);

      await page.getByRole('button', { name: 'List', exact: true }).click();
      await agents.selectOption('-');
      const roleFilter = page.getByRole('combobox', { name: 'Role', exact: true });
      await roleFilter.selectOption('old-role');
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
      await agents.selectOption({ label: 'Ben' });
      await expect(capWarning).toHaveCount(0);
      await expect(page.getByText('No tasks match these filters. Change or clear the filters, or use New task.')).toBeVisible();
    });
    await test.step('mobile list action clears the last row and priority is readable in both themes', async () => {
      const project = await owner.json<{ id: string }>('/api/owner/projects', { json: { name: 'Mobile list project', slug: 'mobile-list' } });
      for (let i = 0; i < 14; i++) await create({
        title: `List layout sample ${i} with a descriptive title that wraps clearly on a phone screen`,
        project: project.id, priority: (['urgent', 'high', 'low', 'normal'] as const)[i % 4],
      });
      await page.goto(server.base + '/tasks?project=mobile-list');
      const rows = page.locator('.task-list-entry');
      await expect(rows).toHaveCount(14);
      await expect(rows.first().locator('.task-list-line')).toContainText(/Mobile list project\s*·\s*open/);
      const fab = page.getByRole('button', { name: 'New task', exact: true });
      if (!desktop) {
        await expect(rows.first().locator('.task-title')).toHaveCSS('-webkit-line-clamp', '2');
        expect((await fab.boundingBox())?.width).toBe(56);
        await page.evaluate(() => window.scrollTo(0, document.documentElement.scrollHeight));
        const last = (await rows.last().boundingBox())!;
        const floating = (await fab.boundingBox())!;
        expect(last.y + last.height).toBeLessThan(floating.y);
      } else {
        await expect(page.locator('.task-list-fab')).toBeHidden();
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
        expect(ratios).toHaveLength(11);
        for (const ratio of ratios) expect(ratio).toBeGreaterThanOrEqual(4.5);
        expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
      }
      await fab.click();
      await expect(page).toHaveURL(/\/tasks\/new\?project=mobile-list$/);
    });
  } finally {
    await server.close();
  }
});
