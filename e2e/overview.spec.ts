import { expect, test } from '@playwright/test';
import { resolve } from 'node:path';
import { createReviewComment } from '../src/domain/reviews.ts';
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

test('Overview links and shared workspace page headers', async ({ page, context }, info) => {
  const phone = info.project.name === 'phone';
  await page.setViewportSize(phone ? { width: 375, height: 812 } : { width: 1280, height: 800 });
  const server = await startService({ adminChannel: false, env: { UI_DIR: resolve('dist/ui') } });
  try {
    const owner = (await registerOwner(server)).browser;
    await owner.json('/api/owner/roles', { json: { name: 'Operator', slug: 'operator', instruction: 'Check the release checklist.' } });
    await owner.json('/api/owner/routines', { json: { name: 'Active routine example', role: 'operator', schedule: 'Weekdays', status: 'enabled' } });
    const paused = await owner.json<{ id: string }>('/api/owner/routines', { json: { name: 'Paused routine example', role: 'operator', schedule: 'Weekends', status: 'paused' } });
    await context.addCookies([...owner.cookies].map(([name, value]) => ({ name, value, url: server.base })));
    await page.goto(server.base);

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

    const { member_id: memberId } = await owner.json<{ member_id: string }>('/api/owner/me');
    const { id: roleId } = await owner.json<{ id: string }>('/api/owner/entity/role/operator');
    await owner.json('/api/owner/projects', { json: { name: 'Atlas', focus: 'Prepare the next release' } });
    await owner.json('/api/owner/tasks', { json: { title: 'Check the synthetic preview', project: 'atlas', role: 'operator' } });
    createReviewComment(server.svc.db, { kind: 'owner', memberId }, { target_type: 'role', target_id: roleId, field: 'instruction', body: 'Confirm the checklist.' });

    for (const theme of ['dark', 'light']) {
      await page.evaluate((theme) => localStorage.setItem('theme', theme), theme);
      for (const [path, title, action, navHref] of [
        ['/', 'Overview', '', '/'], ['/tasks', 'Tasks', 'New task', '/tasks'],
        ['/projects', 'Projects and documents', 'New project', '/projects'],
        ['/routines', 'Routines', 'New routine', '/routines'],
        ['/changes', 'Approvals', '', '/changes'], ['/roles', 'Roles', 'New role', '/roles'],
        ['/search', 'Search', '', '/search'],
      ]) {
        await page.goto(server.base + path);
        await expect(page.locator('html')).toHaveAttribute('data-theme', theme);
        const header = page.locator('main .page-head-featured');
        const heading = header.getByRole('heading', { name: title, exact: true, level: 1 });
        await expect(heading).toBeVisible();
        await expect(page.locator('main h1')).toHaveCount(1);
        await expect(heading).toHaveCSS('font-size', phone ? '24px' : '28px');
        const icon = header.locator('.page-icon');
        const tile = (await icon.boundingBox())!;
        expect(tile.width).toBe(phone ? 40 : 44);
        expect(tile.height).toBe(tile.width);
        await expect(icon.locator('svg')).toHaveAttribute('aria-hidden', 'true');
        if (!phone) {
          const navIcon = page.locator(`.sidebar a[href="${navHref}"] svg`).last();
          expect(await icon.locator('svg').innerHTML()).toBe(await navIcon.innerHTML());
        }
        const copy = header.locator('.page-subtitle');
        await expect(copy).toBeVisible();
        const { lines, contrast } = await copy.evaluate((el) => {
          const lum = (color: string) => color.match(/\d+(?:\.\d+)?/g)!.slice(0, 3).map((n) => Number(n) / 255)
            .map((v) => v <= .04045 ? v / 12.92 : ((v + .055) / 1.055) ** 2.4)
            .reduce((out, v, i) => out + v * [0.2126, 0.7152, 0.0722][i]!, 0);
          const style = getComputedStyle(el);
          const low = lum(style.color), bg = lum(getComputedStyle(document.body).backgroundColor);
          return { lines: el.getBoundingClientRect().height / parseFloat(style.lineHeight), contrast: (Math.max(low, bg) + .05) / (Math.min(low, bg) + .05) };
        });
        expect(lines).toBeLessThanOrEqual(2.01);
        expect(contrast).toBeGreaterThanOrEqual(4.5);
        if (action) {
          const controls = header.locator('.page-actions');
          await expect(controls.getByText(action, { exact: true })).toBeVisible();
          const bounds = (await controls.boundingBox())!;
          const parent = (await header.boundingBox())!;
          expect(bounds.height).toBeGreaterThanOrEqual(44);
          expect(Math.abs(bounds.x + bounds.width - parent.x - parent.width)).toBeLessThanOrEqual(1);
        }
        if (phone && path === '/search') await expect(page.getByRole('searchbox')).toHaveCSS('font-size', '16px');
        expect(await page.evaluate(() => document.documentElement.scrollWidth - innerWidth)).toBeLessThanOrEqual(1);
        if (phone) {
          const tab = (await page.locator('.tabbar').boundingBox())!;
          expect(Math.abs(tab.y + tab.height - 812)).toBeLessThanOrEqual(1);
        }
        if (process.env.HEADER_CAPTURE === '1') {
          const screen = path === '/' ? 'overview' : path.slice(1);
          await page.screenshot({ path: `docs/screenshots/271/${screen}-${info.project.name}-${theme}.png`, fullPage: false });
        }
      }
    }
  } finally {
    await server.close();
  }
});
