import { expect, test } from '@playwright/test';
import { resolve } from 'node:path';
import { registerOwner, startService } from '../test/helpers/harness.ts';

test('Overview shows loading, explains errors and retries to the real empty workspace', async ({ page, context }, info) => {
  const server = await startService({ adminChannel: false, env: { UI_DIR: resolve('dist/ui') } });
  try {
    const owner = (await registerOwner(server)).browser;
    await context.addCookies([...owner.cookies].map(([name, value]) => ({ name, value, url: server.base })));
    await page.addInitScript(() => localStorage.setItem('theme', 'light'));
    let release!: () => void;
    const delayed = new Promise<void>((done) => { release = done; });
    await page.route('**/api/owner/overview', async (route) => {
      await delayed;
      await route.fulfill({ status: 503, json: { message: 'Overview is temporarily unavailable.' } });
    }, { times: 1 });
    await page.goto(server.base);
    const loading = page.getByLabel('Loading overview');
    const totals = page.getByRole('navigation', { name: 'Workspace totals' });
    try {
      await expect(loading).toBeVisible();
      await expect(totals).toHaveCount(0);
    } finally {
      release();
    }
    await expect(page.getByRole('alert')).toHaveText('Overview is temporarily unavailable.');
    await expect(totals).toHaveCount(0);
    await page.getByRole('button', { name: 'Try again' }).click();
    await expect(totals.getByRole('link', { name: 'Open tasks 0' })).toBeVisible();
    await expect(page.getByText('No roles or tasks yet.')).toBeVisible();
    await expect(page.getByRole('link', { name: 'View roles' })).toHaveAttribute('href', '/roles');
    await expect(page.getByText('No routines yet.')).toBeVisible();
    await expect(loading).toHaveCount(0);
    await expect(page.getByRole('alert')).toHaveCount(0);

    if (info.project.name === 'phone') {
      const activeTab = page.locator('.tabbar').getByRole('link', { name: 'Overview', exact: true });
      await expect(activeTab).toHaveAttribute('aria-current', 'page');
      const ratio = await activeTab.evaluate((tab) => {
        const luminance = (color: string) => {
          return color.match(/\d+(?:\.\d+)?/g)!.slice(0, 3).map((channel) => Number(channel) / 255)
            .map((v) => v <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4)
            .reduce((sum, v, i) => sum + v * [0.2126, 0.7152, 0.0722][i]!, 0);
        };
        const style = getComputedStyle(tab);
        const text = luminance(style.color);
        const background = luminance(style.backgroundColor);
        return (Math.max(text, background) + 0.05) / (Math.min(text, background) + 0.05);
      });
      expect(ratio, 'light active tab contrast').toBeGreaterThanOrEqual(4.5);
    }
  } finally {
    await server.close();
  }
});

test('Overview shows real project progress and routine links set the actual list filter', async ({ page, context }, info) => {
  const phone = info.project.name === 'phone';
  await page.setViewportSize(phone ? { width: 375, height: 812 } : { width: 1280, height: 800 });
  const server = await startService({ adminChannel: false, env: { UI_DIR: resolve('dist/ui') } });
  try {
    const owner = (await registerOwner(server)).browser;
    await owner.json('/api/owner/roles', { json: { name: 'Operator', slug: 'operator' } });
    await owner.json('/api/owner/routines', { json: { name: 'Active routine example', role: 'operator', schedule: 'Weekdays', status: 'enabled' } });
    const paused = await owner.json<{ id: string }>('/api/owner/routines', { json: { name: 'Paused routine example', role: 'operator', schedule: 'Weekends', status: 'paused' } });
    const project = await owner.json<{ id: string }>('/api/owner/projects', { json: { name: 'Workspace dashboard', slug: 'workspace-dashboard' } });
    await owner.json('/api/owner/projects', { json: { name: 'Empty project', slug: 'empty-project' } });
    for (const [title, status] of [['Sketch dashboard', 'done'], ['Implement dashboard', 'open'], ['Not planned', 'cancelled']]) {
      await owner.json('/api/owner/tasks', { json: { title, status, project: project.id, role: 'operator' } });
    }
    await context.addCookies([...owner.cookies].map(([name, value]) => ({ name, value, url: server.base })));
    await page.goto(server.base);
    const bar = page.getByRole('progressbar', { name: 'Workspace dashboard completion' });
    await expect(bar).toHaveAttribute('value', '1');
    await expect(bar).toHaveAttribute('max', '2');
    await expect(page.getByRole('link', { name: /Workspace dashboard.*50%/ })).toBeVisible();
    await expect(page.getByRole('link', { name: /Empty project.*No tasks/ })).toBeVisible();
    await expect(page.getByRole('progressbar', { name: 'Empty project completion' })).toHaveCount(0);
    expect((await bar.boundingBox())?.height).toBeGreaterThanOrEqual(6);
    for (const theme of ['light', 'dark']) {
      await page.evaluate((value) => document.documentElement.setAttribute('data-theme', value), theme);
      const contrast = await bar.evaluate((element) => {
        const style = getComputedStyle(element);
        const luminance = (hex: string) => {
          const [r, g, b] = hex.trim().slice(1).match(/.{2}/g)!.map((pair) => {
            const x = Number.parseInt(pair, 16) / 255;
            return x <= .04045 ? x / 12.92 : ((x + .055) / 1.055) ** 2.4;
          });
          return r! * .2126 + g! * .7152 + b! * .0722;
        };
        const colors = [luminance(style.getPropertyValue('--overview-progress-fill')), luminance(style.getPropertyValue('--surface-2'))];
        return (Math.max(...colors) + .05) / (Math.min(...colors) + .05);
      });
      expect(contrast).toBeGreaterThanOrEqual(3);
      expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(phone ? 375 : 1280);
    }
    const metrics = page.getByRole('navigation', { name: 'Workspace totals' });
    const agentGlyph = metrics.getByRole('link', { name: /^Agents/ }).locator('svg');
    const routineTile = page.getByRole('link', { name: 'Active 1' });
    await page.evaluate(() => document.documentElement.setAttribute('data-theme', 'light'));
    await expect(agentGlyph).toHaveCSS('background-color', 'rgb(233, 239, 255)');
    await expect(routineTile).toHaveCSS('color', 'rgb(22, 100, 59)');
    await page.emulateMedia({ colorScheme: 'dark' });
    await page.evaluate(() => document.documentElement.removeAttribute('data-theme'));
    await expect(agentGlyph).toHaveCSS('background-color', 'rgb(37, 54, 87)');
    await expect(routineTile).toHaveCSS('color', 'rgb(121, 215, 169)');
    if (!phone) await expect(bar).toBeInViewport();
    await expect(page.getByRole('link', { name: /^Errors/ })).toHaveCount(0);

    const routineList = page.getByRole('region', { name: 'Routine list' });
    const activeRow = routineList.getByRole('link', { name: /Active routine example/ });
    const pausedRow = routineList.getByRole('link', { name: /Paused routine example/ });
    await page.getByRole('link', { name: 'Active 1' }).click();
    await expect(page).toHaveURL(/\/routines\?status=enabled$/);
    await expect(routineList.getByRole('button', { name: 'Active', exact: true })).toHaveAttribute('aria-pressed', 'true');
    await expect(activeRow).toBeVisible();
    await expect(pausedRow).toHaveCount(0);

    await page.goBack();
    await page.getByRole('link', { name: 'Paused 1' }).click();
    await expect(page).toHaveURL(/\/routines\?status=paused$/);
    await expect(pausedRow).toBeVisible();
    await expect(activeRow).toHaveCount(0);
    await pausedRow.click();
    await expect(page).toHaveURL(`${server.base}/routines/${paused.id}?status=paused`);
    await expect(page.getByRole('heading', { name: 'Paused routine example' })).toBeVisible();
    await page.goBack();
    await expect(routineList.getByRole('button', { name: 'Paused', exact: true })).toHaveAttribute('aria-pressed', 'true');
    await expect(pausedRow).toBeVisible();
    await page.reload();
    await expect(pausedRow).toBeVisible();
    await expect(activeRow).toHaveCount(0);

    await routineList.getByRole('button', { name: 'All', exact: true }).click();
    await expect(page).toHaveURL(`${server.base}/routines`);
    await expect(activeRow).toBeVisible();
    await expect(pausedRow).toBeVisible();
  } finally {
    await server.close();
  }
});
