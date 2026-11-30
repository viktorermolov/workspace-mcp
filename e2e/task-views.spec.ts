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
    const prerequisite = await create({ title: 'Sketch dashboard cards', status: 'done', role: 'design' });
    const selected = await create({ title: 'Build dashboard cards', role: 'engineering', priority: 'high', depends_on: [prerequisite.id] });
    await create({ title: 'Review dashboard cards', status: 'in_review', role: 'engineering', depends_on: [selected.id] });
    await create({ title: 'Run acceptance checks', status: 'in_progress', role: 'engineering' });
    await context.addCookies([...owner.cookies].map(([name, value]) => ({ name, value, url: server.base })));

    await page.goto(server.base + '/tasks');
    await page.getByRole('button', { name: 'Kanban', exact: true }).click();
    await expect(page).toHaveURL(/view=kanban/);
    const lanes = page.getByRole('region', { name: 'Kanban board' });
    await expect(lanes.getByRole('region')).toHaveCount(6);
    const layout = () => lanes.evaluate((board) => ({
      viewportOverflow: document.documentElement.scrollWidth > innerWidth,
      boardOverflow: board.scrollWidth > board.clientWidth,
      laneRows: new Set(Array.from(board.children, (lane) => lane.getBoundingClientRect().top)).size,
    }));
    await expect.poll(layout).toEqual({
      viewportOverflow: false,
      boardOverflow: desktop,
      laneRows: desktop ? 1 : 6,
    });
    if (desktop) {
      await lanes.focus();
      await page.keyboard.press('ArrowRight');
      await expect.poll(() => lanes.evaluate((board) => board.scrollLeft)).toBeGreaterThan(0);
      await lanes.evaluate((board) => { board.scrollLeft = 0; });
    }
    const card = lanes.locator('.task-board-card').filter({ has: page.getByRole('link', { name: 'Build dashboard cards', exact: true }) });
    const mover = card.getByRole('combobox');
    const statusPicker = page.getByRole('combobox', { name: 'Status', exact: true });
    await expect(statusPicker.locator('option[value="blocked"]')).toHaveText('blocked (0)');
    await expect(page.getByRole('group', { name: 'Task view' }).getByRole('button', { name: 'Kanban', exact: true })).toHaveAttribute('aria-pressed', 'true');
    await expect(lanes.getByRole('region', { name: /^done$/i })).toContainText('Sketch dashboard cards');
    await expect(card.getByRole('button', { name: 'Move' })).toBeDisabled();
    await mover.selectOption('blocked');
    await expect(card.getByRole('button', { name: 'Move' })).toBeDisabled();
    await card.getByLabel('Why it is blocked').fill('Awaiting synthetic acceptance notes.');
    await card.getByRole('button', { name: 'Move' }).click();
    await expect(lanes.getByRole('region', { name: /^blocked$/i })).toContainText('Awaiting synthetic acceptance notes.');
    await expect(statusPicker.locator('option[value="blocked"]')).toHaveText('blocked (1)');
    const audit = all<{ summary: string }>(server.svc.db, "SELECT summary FROM event WHERE entity_id = ? AND action = 'task.updated'", selected.id);
    expect(audit).toHaveLength(1);
    expect(audit[0]!.summary).toContain('status');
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
