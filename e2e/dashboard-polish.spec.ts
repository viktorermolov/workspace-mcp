import { expect, test } from '@playwright/test';
import { resolve } from 'node:path';
import { registerOwner, startService } from '../test/helpers/harness.ts';

test('dashboard polish: last runs, shortcuts, responsive routine details and single Approvals heading', async ({ page, context }, info) => {
  const phone = info.project.name === 'phone';
  await page.setViewportSize(phone ? { width: 375, height: 812 } : { width: 1280, height: 800 });
  const server = await startService({ adminChannel: false, env: { UI_DIR: resolve('dist/ui') } });
  try {
    const owner = (await registerOwner(server)).browser;
    await owner.json('/api/owner/roles', { json: { name: 'Operator', slug: 'operator' } });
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
    const shortcutChanges = shortcuts.getByRole('link', { name: 'Changes', exact: true });
    await expect(shortcutChanges).toHaveAttribute('href', '/changes?tab=changes');
    await expect(shortcutChanges).toHaveAccessibleDescription('Review log');
    const navChanges = page.locator(phone ? '.tabbar' : '.sidebar').getByRole('link', { name: 'Changes', exact: true });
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
      expect(await mark.evaluate((el) => getComputedStyle(el).fill)).toBe('rgb(193, 175, 255)');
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
    const active = entry.getByText('Active', { exact: true });
    expect(await active.evaluate((el) => getComputedStyle(el).color)).toBe('rgb(121, 215, 169)');
    const columns = page.locator('.routine-columns');
    if (phone) await expect(columns).toBeHidden();
    else {
      await expect(columns).toBeVisible();
      await expect(columns.locator('span')).toHaveText(['Name', 'Role', 'Schedule', 'Status', 'Last run']);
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
      await expect(title).toHaveCSS('margin-top', '0px');
      await checkWidth();
    }
    await page.goto(server.base + '/changes');
    await expect(page.getByRole('heading', { name: 'Approvals', exact: true })).toBeVisible();
    await expect(page.getByRole('heading', { name: 'Reviews', exact: true })).toHaveCount(0);
    await expect(page.getByRole('region', { name: 'Reviews' })).toBeVisible();
    await checkWidth();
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
      await expect(page.locator('body')).toHaveCSS('background-color', 'rgb(246, 247, 245)');
      await expect(page.locator('#app')).toBeEmpty();
    } finally {
      release();
    }
    await expect(page.getByRole('heading', { name: 'Overview' })).toBeVisible();
    await expect(page.locator('html')).toHaveAttribute('data-theme', 'light');
    expect(cspViolations).toEqual([]);
  } finally {
    await server.close();
  }
});
