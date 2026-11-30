import { expect, test } from '@playwright/test';
import { resolve } from 'node:path';
import { all } from '../src/db/db.ts';
import { registerOwner, startService } from '../test/helpers/harness.ts';

test('owner tasks: switch views, move with validation and audit, and follow dependency edges', async ({ page, context }, info) => {
  const desktop = info.project.name === 'desktop';
  await page.setViewportSize(desktop ? { width: 1280, height: 800 } : { width: 375, height: 812 });
  const server = await startService({ adminChannel: false, env: { UI_DIR: resolve('dist/ui') } });
  try {
    const owner = (await registerOwner(server)).browser;
    await owner.json('/api/owner/roles', { json: { name: 'Design', slug: 'design' } });
    await owner.json('/api/owner/roles', { json: { name: 'Engineering', slug: 'engineering' } });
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
    await context.addCookies([...owner.cookies].map(([name, value]) => ({ name, value, url: server.base })));

    await page.goto(server.base + '/tasks');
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
      const open = lanes.getByRole('region', { name: 'open', exact: true });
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
        await blocked.click();
        await expect(lanes.getByRole('region', { name: /^blocked$/i })).toContainText('Blocked demo task');
        await expect(lanes.getByRole('region')).toHaveCount(1);
        if (process.env.KANBAN_ACCESS_CAPTURE === '1') await page.screenshot({ path: `docs/screenshots/285/phone-${viewport.width}.png`, fullPage: false });
        await switcher.getByRole('button', { name: /^open 56$/i }).click();
      }
      const last = lanes.locator('.task-board-lane.is-active .task-board-card .task-view-title').last();
      await last.scrollIntoViewIfNeeded();
      await expect.poll(() => page.evaluate(() => scrollY)).toBeGreaterThan(1000);
      await blocked.click();
      await expect(lanes.getByRole('region', { name: /^blocked$/i }).getByText('Blocked demo task')).toBeInViewport();
      await switcher.getByRole('button', { name: /^done 1$/i }).click();
    }
    const card = lanes.locator('.task-board-card').filter({ has: page.getByRole('link', { name: 'Build dashboard cards', exact: true }) });
    const trigger = card.getByRole('button', { name: 'Move Build dashboard cards' });
    const mover = card.getByRole('combobox', { name: 'Move to' });
    const confirm = card.getByRole('button', { name: 'Confirm move' });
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
    await page.getByRole('link', { name: 'Back', exact: true }).click();
    await expect(page).toHaveURL(/view=dependencies/);
  } finally {
    await server.close();
  }
});
