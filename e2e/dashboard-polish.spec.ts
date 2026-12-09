import { expect, test } from '@playwright/test';
import { resolve } from 'node:path';
import { createReviewComment } from '../src/domain/reviews.ts';
import { recordEvent } from '../src/domain/core.ts';
import { tx } from '../src/db/db.ts';
import { registerOwner, startService } from '../test/helpers/harness.ts';

test('dashboard polish: last runs, shortcuts, responsive routine details and single Inbox heading', async ({ page, context }, info) => {
  const phone = info.project.name === 'phone';
  await page.setViewportSize(phone ? { width: 375, height: 812 } : { width: 1280, height: 800 });
  const server = await startService({ adminChannel: false, env: { UI_DIR: resolve('dist/ui') } });
  try {
    const owner = (await registerOwner(server)).browser;
    await owner.json('/api/owner/roles', { json: { name: 'Operator', slug: 'operator', instruction: 'Check the release checklist.' } });
    const routine = await owner.json<{ id: string }>('/api/owner/routines', { json: { name: 'Daily build check', role: 'operator', schedule: 'Weekdays at 09:00', status: 'enabled' } });
    await owner.json('/api/owner/routines', { json: { name: 'Weekly documentation review', role: 'operator', schedule: 'Saturday at 12:00', status: 'paused' } });
    await context.addCookies([...owner.cookies].map(([name, value]) => ({ name, value, url: server.base })));
    await page.goto(server.base);
    await expect(page.getByText('No runs recorded yet.')).toBeVisible();

    const run = '2026-11-29T09:00:00.000Z';
    const { rev } = await owner.json<{ rev: number }>(`/api/owner/routines/${routine.id}`);
    await owner.json('/api/owner/routines', { json: { id: routine.id, rev, last_run_at: run } });
    await page.reload();
    const lastRun = page.getByRole('link', { name: /Daily build check/ });
    await expect(page.getByRole('heading', { name: 'Last run', exact: true })).toBeVisible();
    await expect(lastRun.locator('time')).toHaveAttribute('datetime', run);
    const shortcuts = page.getByRole('navigation', { name: 'Workspace shortcuts' });
    await expect(shortcuts.getByRole('link', { name: 'Tasks' })).toHaveAccessibleDescription('Tasks & dependencies');
    await expect(shortcuts.getByRole('link', { name: 'Tasks' })).toHaveAttribute('href', '/tasks');
    // The shortcut and the nav item have one label and open the same page (#365).
    const shortcutChanges = shortcuts.getByRole('link', { name: 'Inbox', exact: true });
    await expect(shortcutChanges).toHaveAttribute('href', '/inbox');
    await expect(shortcutChanges).toHaveAccessibleDescription('Reviews and changes');
    const navChanges = page.locator(phone ? '.tabbar' : '.sidebar').getByRole('link', { name: 'Inbox', exact: true });
    await expect(navChanges).toHaveAttribute('href', '/inbox');
    const navIcon = await navChanges.locator('path').getAttribute('d');
    expect(navIcon).toBeTruthy();
    expect(await shortcutChanges.locator('path').getAttribute('d')).toBe(navIcon);
    const toolsBox = await shortcuts.boundingBox();
    const workBox = await page.getByRole('heading', { name: 'Work status' }).boundingBox();
    if (phone) {
      expect(toolsBox!.y + toolsBox!.height).toBeLessThan(workBox!.y);
      const bar = await page.locator('.tabbar').boundingBox();
      expect(toolsBox!.y + toolsBox!.height).toBeLessThan(bar!.y);
    } else {
      const projectTitle = await page.getByRole('heading', { name: 'Project progress' }).boundingBox();
      const routinesTitle = await page.getByRole('heading', { name: 'Routines', exact: true }).boundingBox();
      const toolsTitle = await page.getByRole('heading', { name: 'Tools' }).boundingBox();
      expect(projectTitle!.x).toBeLessThan(routinesTitle!.x);
      expect(routinesTitle!.x).toBeLessThan(toolsTitle!.x);
      expect(Math.abs(projectTitle!.y - routinesTitle!.y)).toBeLessThan(2);
      expect(toolsBox!.y).toBeLessThan(workBox!.y);
      const mark = page.locator('.side-mark rect');
      await expect(mark).toBeVisible();
      // No theme is saved, so the page follows the system (light here): the blue accent of 4.4 (#447).
      expect(await mark.evaluate((el) => getComputedStyle(el).fill)).toBe('rgb(37, 86, 217)');
    }
    const checkWidth = async () => {
      expect(await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth)).toBeLessThanOrEqual(1);
    };
    await checkWidth();
    await shortcuts.getByRole('link', { name: 'Routines' }).click();
    const newRoutine = page.getByRole('link', { name: 'New routine' });
    await expect(newRoutine).toBeVisible();
    expect((await newRoutine.boundingBox())?.height).toBeGreaterThanOrEqual(44);
    await newRoutine.click();
    const createRoutine = page.getByRole('button', { name: 'Create routine' });
    await expect(createRoutine).toBeVisible();
    expect((await createRoutine.boundingBox())?.height).toBeGreaterThanOrEqual(44);
    await checkWidth();
    await page.goBack();
    const list = page.getByRole('region', { name: 'Routine list' });
    const entry = list.getByRole('link', { name: /Daily build check/ });
    await expect(entry).toBeVisible();
    const table = list.getByRole('table', { name: 'Routines' });
    const entryRow = phone ? entry : table.getByRole('row', { name: /Daily build check/ });
    await expect(entryRow.getByText('Active', { exact: true })).toHaveCSS('color', 'rgb(23, 115, 74)');
    const columns = table.getByRole('columnheader');
    if (phone) await expect(table).toHaveCount(0);
    else {
      await expect(table).toBeVisible();
      await expect(columns).toHaveText(['Name', 'Role', 'Schedule', 'Status', 'Last run']);
    }
    await checkWidth();
    await entry.click();
    const title = page.getByRole('heading', { name: 'Daily build check', level: phone ? 1 : 2 });
    await expect(title).toBeVisible();
    await expect(page.getByRole('region', { name: 'Daily build check' }).getByText('Active', { exact: true })).toHaveClass(/badge-ok/);
    const up = page.getByRole('link', { name: 'Back to routines' });
    if (phone) {
      await expect(up).toBeVisible();
      await expect(page.getByRole('heading', { name: 'Routines', exact: true })).toBeHidden();
      await expect(page.getByRole('link', { name: 'New routine' })).toBeHidden();
      await checkWidth();
      await up.click();
      await expect(entry).toBeVisible();
    } else {
      await expect(up).toBeHidden();
      await expect(list).toBeVisible();
      await expect(table).toBeVisible();
      await expect(entry).toHaveAttribute('aria-current', 'page');
      await expect(columns).toHaveText(['Name', 'Role', 'Status', 'Last run']);
      await expect(title).toHaveCSS('margin-top', '0px');
      await checkWidth();
    }
    await page.goto(server.base + '/inbox');
    await expect(page.getByRole('heading', { name: 'Inbox', exact: true })).toBeVisible();
    // One page heading; an empty Inbox says what will appear there (#370).
    await expect(page.getByRole('heading', { level: 1 })).toHaveCount(1);
    await expect(page.getByText("Nothing is waiting for you. Agents' questions, replies to your comments and changes to rules will appear here.")).toBeVisible();
    await checkWidth();

    const { member_id: memberId } = await owner.json<{ member_id: string }>('/api/owner/me');
    const { id: roleId } = await owner.json<{ id: string }>('/api/owner/entity/role/operator');
    await owner.json('/api/owner/projects', { json: { name: 'Atlas', focus: 'Prepare the next workspace release' } });
    for (const [name, status] of [['Draft the release note', 'open'], ['Compare device layouts', 'in_progress'],
      ['Check the sample export', 'blocked'], ['Review dashboard copy', 'in_review'], ['Publish build notes', 'done'],
      ['Remove duplicate draft', 'cancelled']] as const) {
      await owner.json('/api/owner/tasks', { json: { title: name, project: 'atlas', role: 'operator', status,
        ...(status === 'blocked' ? { blocking_reason: 'Waiting for the test export', priority: 'high' } : {}) } });
    }
    const actor = { kind: 'owner' as const, memberId };
    createReviewComment(server.svc.db, actor, { target_type: 'role', target_id: roleId, field: 'instruction', body: 'Confirm the release checklist.' });
    tx(server.svc.db, () => recordEvent(server.svc.db, { kind: 'agent', memberId, role: 'operator' }, 'role', roleId, 'role.updated', 'Updated the release checklist.'));
    // The badge counts only what needs the owner (#370): an agent's change to a role's instruction does.
    tx(server.svc.db, () => recordEvent(server.svc.db, { kind: 'agent', memberId, role: 'operator' }, 'role', roleId, 'role.instruction_updated', 'Changed the Operator instruction.'));

    const assertContrast = async (selector: string, under: string) => {
      const sample = page.locator(selector).first();
      await expect(sample).toBeVisible();
      const contrast = await sample.evaluate((el, fallback) => {
        const rgb = (s: string) => s.match(/\d+(?:\.\d+)?/g)!.slice(0, 3).map(Number);
        const lum = (s: string) => rgb(s).map((v) => v / 255).map((v) => v <= .04045 ? v / 12.92 : ((v + .055) / 1.055) ** 2.4)
          .reduce((n, v, i) => n + v * [0.2126, 0.7152, 0.0722][i]!, 0);
        const css = getComputedStyle(el);
        const bg = css.backgroundColor === 'rgba(0, 0, 0, 0)' ? getComputedStyle(document.querySelector(fallback)!).backgroundColor : css.backgroundColor;
        const a = lum(css.color), b = lum(bg);
        return (Math.max(a, b) + .05) / (Math.min(a, b) + .05);
      }, under);
      expect(contrast, selector).toBeGreaterThanOrEqual(4.5);
    };
    for (const theme of ['dark', 'light']) {
      await page.evaluate((theme) => localStorage.setItem('theme', theme), theme);
      if (!phone) {
        await page.goto(server.base + '/search');
        await expect(page.locator('html')).toHaveAttribute('data-theme', theme);
        const activeSearch = '.desktop-topbar .workspace-search-entry.on';
        await assertContrast(`${activeSearch} kbd`, activeSearch);
        await assertContrast('.desktop-topbar .count', '.desktop-topbar');
        await assertContrast('.sidebar .count', '.sidebar');
        expect(await page.locator('.sidebar').evaluate((node) => {
          const styles = getComputedStyle(node);
          const probe = document.createElement('span');
          probe.style.backgroundColor = 'var(--sidebar)';
          node.append(probe);
          const matches = styles.backgroundColor === getComputedStyle(probe).backgroundColor;
          probe.remove();
          return matches;
        })).toBe(true);
        if (process.env.PALETTE_CAPTURE === '1' && (!process.env.PALETTE_CAPTURE_THEME || process.env.PALETTE_CAPTURE_THEME === theme)) {
          await page.screenshot({ path: `docs/screenshots/269/search-desktop-${theme}.png` });
        }
      }
      for (const [path, screen, heading] of [['/', 'overview', 'Home'], ['/routines', 'routines', 'Routines'],
        ['/tasks', 'kanban', 'Tasks'], ['/inbox', 'inbox', 'Inbox']]) {
        await page.goto(server.base + path);
        await expect(page.locator('html')).toHaveAttribute('data-theme', theme);
        await expect(page.getByRole('heading', { name: heading, exact: true, level: 1 })).toBeVisible();
        if (screen === 'kanban') {
          await page.getByRole('button', { name: 'Kanban', exact: true }).click();
          const switcher = page.getByRole('group', { name: 'Kanban statuses' });
          if (await switcher.isVisible()) await switcher.getByRole('button', { name: /^blocked /i }).click();
          await expect(page.getByRole('region', { name: 'Blocked', exact: true }).locator('.status-pill')).toBeVisible();
          const blocked = '.task-board-lane[aria-label="Blocked"]';
          await assertContrast(`${blocked} .status-pill`, 'body');
          await assertContrast(`${blocked} .task-board-lane-count`, blocked);
          await assertContrast(`${blocked} .task-board-card-meta`, `${blocked} .task-board-card`);
          await assertContrast(`${blocked} .task-priority`, `${blocked} .task-board-card`);
          await assertContrast(`${blocked} .task-board-move`, `${blocked} .task-board-card`);
          if (phone) await expect(page.getByRole('combobox', { name: 'Status', exact: true })).toHaveCSS('font-size', '16px');
        }
        if (screen === 'routines') {
          await expect(page.locator('.routine-status .status-pill:visible svg[aria-hidden="true"]').first()).toBeVisible();
          await assertContrast('.routine-status .badge-ok:visible', 'body');
          await assertContrast('.routine-status .badge-warn:visible', 'body');
          await assertContrast('.routine-filters .segment[aria-pressed=true]', 'body');
          await assertContrast('.page-actions .btn-primary', 'body');
        }
        if (screen === 'inbox') {
          await expect(page.getByRole('heading', { name: 'Needs you', level: 2 })).toBeVisible();
          await assertContrast('.inbox-group-head .ui-section-count', 'body');
          await assertContrast('.inbox-summary', 'body');
        }
        const nav = phone ? '.tabbar' : '.sidebar';
        await assertContrast('body', 'body');
        await assertContrast(`${nav} a.on`, nav);
        const light = theme === 'light';
        await expect(page.locator('body')).toHaveCSS('background-color', light ? 'rgb(245, 247, 251)' : 'rgb(10, 16, 32)');
        await expect(page.locator(`${nav} a.on`)).toHaveCSS('background-color', light ? 'rgb(37, 86, 217)' : 'rgb(59, 108, 240)');
        await expect(page.locator(`${nav} a.on`)).toHaveCSS('color', 'rgb(255, 255, 255)');
        if (light && screen === 'routines') {
          await expect(page.locator('.routine-filters .segment[aria-pressed=true]').first()).toHaveCSS('background-color', 'rgb(37, 86, 217)');
          await expect(page.locator('.page-actions .btn-primary').first()).toHaveCSS('background-color', 'rgb(37, 86, 217)');
          await expect(page.locator('.routine-status .badge-ok:visible').first()).toHaveCSS('color', 'rgb(23, 115, 74)');
        }
        await checkWidth();
        if (phone) {
          const bar = (await page.locator('.tabbar').boundingBox())!;
          expect(Math.abs(bar.y + bar.height - 812)).toBeLessThanOrEqual(1);
        }
        if (process.env.PALETTE_CAPTURE === '1' && (!process.env.PALETTE_CAPTURE_THEME || process.env.PALETTE_CAPTURE_THEME === theme)) {
          await page.screenshot({ path: `docs/screenshots/269/${screen}-${info.project.name}-${theme}.png`, fullPage: false });
        }
      }
    }
    await test.step('Appearance theme choices have a 44px tap target', async () => {
      // Appearance lives on Settings (spec 3.15): a sidebar item on desktop, a row of More on the phone.
      if (phone) {
        await page.locator('.tabbar').getByRole('link', { name: 'More', exact: true }).click();
        await page.locator('main').getByRole('link', { name: /^Settings/ }).click();
      } else await page.locator('.sidebar').getByRole('link', { name: 'Settings', exact: true }).click();
      await expect(page).toHaveURL(/\/settings$/);
      const theme = page.getByRole('radiogroup', { name: 'Theme' });
      for (const name of ['System', 'Light', 'Dark']) {
        const option = theme.getByRole('radio', { name, exact: true });
        await expect(option).toBeVisible();
        expect((await option.boundingBox())!.height, name).toBeGreaterThanOrEqual(44);
        await option.click();
        await expect(option).toHaveAttribute('aria-checked', 'true');
        await assertContrast('.segmented [aria-checked=true]', 'body');
        await checkWidth();
      }
    });
  } finally {
    await server.close();
  }
});

test('saved light palette is painted before the application bundle starts', async ({ page, context }) => {
  const server = await startService({ adminChannel: false, env: { UI_DIR: resolve('dist/ui') } });
  try {
    const owner = (await registerOwner(server)).browser;
    await context.addCookies([...owner.cookies].map(([name, value]) => ({ name, value, url: server.base })));
    await page.addInitScript(() => localStorage.setItem('theme', 'light'));
    const cspViolations: string[] = [];
    page.on('console', (msg) => {
      if (/Content Security Policy|Refused to/i.test(msg.text())) cspViolations.push(msg.text());
    });
    let release!: () => void;
    let mainRequested!: () => void;
    const delayed = new Promise<void>((done) => { release = done; });
    const requested = new Promise<void>((done) => { mainRequested = done; });
    await page.route(/\/assets\/index-.*\.js$/, async (route) => {
      mainRequested();
      await delayed;
      await route.continue();
    });
    try {
      await page.goto(server.base, { waitUntil: 'commit' });
      await requested;
      await expect(page.locator('html')).toHaveAttribute('data-theme', 'light');
      await expect(page.locator('body')).toHaveCSS('background-color', 'rgb(245, 247, 251)');
      await expect(page.locator('#app')).toBeEmpty();
    } finally {
      release();
    }
    await expect(page.getByRole('heading', { name: 'Home' })).toBeVisible();
    await expect(page.locator('html')).toHaveAttribute('data-theme', 'light');
    expect(cspViolations).toEqual([]);
  } finally {
    await server.close();
  }
});
