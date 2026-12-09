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
    await expect(page.getByRole('link', { name: 'View roles' })).toHaveAttribute('href', '/team#roles');
    await expect(page.getByText('No routines yet.')).toBeVisible();
    await expect(loading).toHaveCount(0);
    await expect(page.getByRole('alert')).toHaveCount(0);

    if (info.project.name === 'phone') {
      const activeTab = page.locator('.tabbar').getByRole('link', { name: 'Home', exact: true });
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
test.describe('Overview progress and tile hrefs', () => {
  // One shared owner: better-auth keeps a process-wide memory rate limit for
  // /passkey/verify-registration (max 10 / 60s, keyed by IP). Each startService
  // has its own server, but they all share that Map, so a third registerOwner
  // in this file pushes workspace-search over the limit on the same worker.
  test.describe.configure({ mode: 'serial' });

  let server: Awaited<ReturnType<typeof startService>>;
  let owner: Awaited<ReturnType<typeof registerOwner>>['browser'];
  let fixture: { enabledId: string; projectId: string; emptyId: string; atlasId: string };

  test.beforeAll(async () => {
    server = await startService({ adminChannel: false, env: { UI_DIR: resolve('dist/ui') } });
    owner = (await registerOwner(server)).browser;
  });

  test.afterAll(async () => {
    await server.close();
  });

  test('Overview progress, routine links and shared workspace page headers', async ({ page, context }, info) => {
    const phone = info.project.name === 'phone';
    await page.setViewportSize(phone ? { width: 375, height: 812 } : { width: 1280, height: 800 });
    await owner.json('/api/owner/roles', { json: { name: 'Operator', slug: 'operator', instruction: 'Check the release checklist.' } });
    const enabled = await owner.json<{ id: string }>('/api/owner/routines', { json: { name: 'Active routine example', role: 'operator', schedule: 'Weekdays', status: 'enabled' } });
    const paused = await owner.json<{ id: string }>('/api/owner/routines', { json: { name: 'Paused routine example', role: 'operator', schedule: 'Weekends', status: 'paused' } });
    const project = await owner.json<{ id: string }>('/api/owner/projects', { json: { name: 'Workspace dashboard', slug: 'workspace-dashboard' } });
    const empty = await owner.json<{ id: string }>('/api/owner/projects', { json: { name: 'Empty project', slug: 'empty-project' } });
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
    const agentsTile = metrics.getByRole('link', { name: /^Team/ });
    const agentGlyph = agentsTile.locator('svg');
    const routineTile = page.getByRole('link', { name: 'Active 1' });
    await expect(agentsTile).toHaveAttribute('href', '/team');
    await expect(metrics.getByRole('link', { name: /^Projects/ })).toHaveAttribute('href', '/projects');
    await expect(metrics.getByRole('link', { name: /^Open tasks/ })).toHaveAttribute('href', '/tasks');
    await expect(metrics.getByRole('link', { name: /^Routines/ })).toHaveAttribute('href', '/routines');
    await page.evaluate(() => document.documentElement.setAttribute('data-theme', 'light'));
    // The Team tile uses the accent tokens and the routines tile the success tokens (redesign spec 4.4, #447).
    await expect(agentGlyph).toHaveCSS('background-color', 'rgb(230, 237, 252)');
    await expect(routineTile).toHaveCSS('color', 'rgb(23, 115, 74)');
    await page.emulateMedia({ colorScheme: 'dark' });
    await page.evaluate(() => document.documentElement.removeAttribute('data-theme'));
    await expect(agentGlyph).toHaveCSS('background-color', 'rgb(27, 44, 85)');
    await expect(routineTile).toHaveCSS('color', 'rgb(95, 211, 154)');
    if (!phone) await expect(bar).toBeInViewport();
    await expect(page.getByRole('link', { name: /^Errors/ })).toHaveCount(0);

    await agentsTile.click();
    await expect(page).toHaveURL(/\/team$/);
    await expect(page.getByRole('heading', { name: 'Team', exact: true, level: 1 })).toBeVisible();
    await expect(page.getByRole('heading', { name: 'Agents', exact: true, level: 2 })).toBeVisible();
    await page.goBack();
    await expect(page.getByRole('navigation', { name: 'Workspace totals' })).toBeVisible();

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
    const atlas = await owner.json<{ id: string }>('/api/owner/projects', { json: { name: 'Atlas', focus: 'Prepare the next release' } });
    await owner.json('/api/owner/tasks', { json: { title: 'Check the synthetic preview', project: 'atlas', role: 'operator' } });
    createReviewComment(server.svc.db, { kind: 'owner', memberId }, { target_type: 'role', target_id: roleId, field: 'instruction', body: 'Confirm the checklist.' });
    fixture = { enabledId: enabled.id, projectId: project.id, emptyId: empty.id, atlasId: atlas.id };

    for (const theme of ['dark', 'light']) {
      await page.evaluate((theme) => localStorage.setItem('theme', theme), theme);
      for (const [path, title, action, navHref] of [
        ['/', 'Home', '', '/'], ['/tasks', 'Tasks', 'New task', '/tasks'],
        ['/projects', 'Projects', 'New project', '/projects'],
        ['/routines', 'Routines', 'New routine', '/routines'],
        ['/inbox', 'Inbox', '', '/inbox'], ['/team#roles', 'Team', '', '/team'],
        ['/team', 'Team', '', '/team'],
        ['/search', 'Search', '', '/search'],
      ]) {
        await page.goto(server.base + path);
        await expect(page.locator('html')).toHaveAttribute('data-theme', theme);
        const header = page.locator('main .page-head-featured');
        const heading = header.getByRole('heading', { name: title, exact: true, level: 1 });
        await expect(heading).toBeVisible();
        await expect(page.locator('main h1')).toHaveCount(1);
        // Page title of the type scale (redesign spec 4.2, #447): 22/28 on a phone, 28/34 on a computer.
        await expect(heading).toHaveCSS('font-size', phone ? '22px' : '28px');
        await expect(heading).toHaveCSS('line-height', phone ? '28px' : '34px');
        const icon = header.locator('.page-icon');
        const tile = (await icon.boundingBox())!;
        expect(tile.width).toBe(phone ? 40 : 44);
        expect(tile.height).toBe(tile.width);
        await expect(icon.locator('svg')).toHaveAttribute('aria-hidden', 'true');
        if (!phone) {
          const navIcon = navHref === '/search'
            ? page.locator('.desktop-topbar a[href="/search"] svg')
            : page.locator(`.sidebar a[href="${navHref}"] svg`).last();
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
          if (phone && path === '/tasks') {
            await expect(controls.getByText(action, { exact: true })).toBeHidden();
            const fab = page.getByRole('button', { name: 'New task', exact: true });
            await expect(fab).toBeVisible();
            expect((await fab.boundingBox())?.width).toBe(56);
          } else {
            await expect(controls.getByText(action, { exact: true })).toBeVisible();
            const bounds = (await controls.boundingBox())!;
            const parent = (await header.boundingBox())!;
            expect(bounds.height).toBeGreaterThanOrEqual(44);
            expect(Math.abs(bounds.x + bounds.width - parent.x - parent.width)).toBeLessThanOrEqual(1);
          }
        }
        // Team's "New role" is the Roles section's header action (redesign spec 3.7, #478), not a page action.
        if (path === '/team#roles') {
          await expect(page.locator('#roles .ui-section-head').getByRole('link', { name: 'New role', exact: true })).toHaveAttribute('href', '/roles/new');
        }
        if (phone && path === '/search') await expect(page.getByRole('searchbox')).toHaveCSS('font-size', '16px');
        expect(await page.evaluate(() => document.documentElement.scrollWidth - innerWidth)).toBeLessThanOrEqual(1);
        if (phone) {
          const tab = (await page.locator('.tabbar').boundingBox())!;
          expect(Math.abs(tab.y + tab.height - 812)).toBeLessThanOrEqual(1);
        }
        if (process.env.HEADER_CAPTURE === '1') {
          const screen = path === '/' ? 'home' : path.slice(1).replace('#', '-');
          await page.screenshot({ path: `docs/screenshots/271/${screen}-${info.project.name}-${theme}.png`, fullPage: false });
        }
      }
    }
  });

  test('Overview tiles assert their href against the workspace routes', async ({ page, context }, info) => {
    test.setTimeout(180_000);
    const phone = info.project.name === 'phone';
    await page.setViewportSize(phone ? { width: 375, height: 812 } : { width: 1280, height: 800 });
    const { rev } = await owner.json<{ rev: number }>(`/api/owner/routines/${fixture.enabledId}`);
    await owner.json('/api/owner/routines', { json: { id: fixture.enabledId, rev, last_run_at: '2026-11-29T09:00:00.000Z' } });
    for (const [title, status] of [['Write notes', 'in_progress'], ['Unblock deploy', 'blocked'], ['Review copy', 'in_review']]) {
      await owner.json('/api/owner/tasks', { json: { title, status, project: fixture.projectId, role: 'operator', ...(status === 'blocked' ? { blocking_reason: 'Waiting for a sample.' } : {}) } });
    }
    await context.addCookies([...owner.cookies].map(([name, value]) => ({ name, value, url: server.base })));
    await page.goto(server.base);

    // One table: tile -> route + heading. Destinations follow ui/src/screens/overview.tsx;
    // paths must exist in ROUTES in ui/src/main.tsx. A rendered tile missing from this table fails the count check.
    // Atlas remains from the shared progress setup, so it is part of the expected tile set.
    const tiles = [
      { scope: 'totals', name: /^Projects/, href: '/projects', heading: 'Projects', level: 1 },
      { scope: 'totals', name: /^Team/, href: '/team', heading: 'Team', level: 1 },
      { scope: 'totals', name: /^Open tasks/, href: '/tasks', heading: 'Tasks' },
      { scope: 'totals', name: /^Routines/, href: '/routines', heading: 'Routines' },
      { scope: 'shortcuts', name: 'Tasks', exact: true, href: '/tasks', heading: 'Tasks' },
      { scope: 'shortcuts', name: 'Routines', exact: true, href: '/routines', heading: 'Routines' },
      { scope: 'shortcuts', name: 'Inbox', exact: true, href: '/inbox', heading: 'Inbox', level: 1 },
      { scope: 'routineTiles', name: /^Active/, href: '/routines?status=enabled', heading: 'Routines' },
      { scope: 'routineTiles', name: /^Paused/, href: '/routines?status=paused', heading: 'Routines' },
      { scope: 'workStatus', name: /^Open \d/, href: '/tasks?status=open', heading: 'Tasks' },
      { scope: 'workStatus', name: /^In progress/, href: '/tasks?status=in_progress', heading: 'Tasks' },
      { scope: 'workStatus', name: /^Blocked/, href: '/tasks?status=blocked', heading: 'Tasks' },
      { scope: 'workStatus', name: /^In review/, href: '/tasks?status=in_review', heading: 'Tasks' },
      { scope: 'attention', name: /^Pending reviews/, href: '/inbox', heading: 'Inbox', level: 1 },
      { scope: 'projects', name: /Workspace dashboard/, href: `/projects/${fixture.projectId}`, heading: 'Workspace dashboard' },
      { scope: 'projects', name: /Empty project/, href: `/projects/${fixture.emptyId}`, heading: 'Empty project' },
      { scope: 'projects', name: /Atlas/, href: `/projects/${fixture.atlasId}`, heading: 'Atlas' },
      { scope: 'lastRuns', name: /Active routine example/, href: `/routines/${fixture.enabledId}`, heading: 'Active routine example' },
    ] as const;

    const scopeRoot = (scope: (typeof tiles)[number]['scope']) => {
      switch (scope) {
        case 'totals': return page.getByRole('navigation', { name: 'Workspace totals' });
        case 'shortcuts': return page.getByRole('navigation', { name: 'Workspace shortcuts' });
        case 'routineTiles': return page.locator('.overview-routine-tiles');
        case 'workStatus': return page.getByRole('heading', { name: 'Work status' }).locator('xpath=following-sibling::ul');
        case 'attention': return page.getByRole('heading', { name: 'Needs your attention' }).locator('xpath=following-sibling::ul');
        case 'projects': return page.getByRole('heading', { name: 'Project progress' }).locator('xpath=following-sibling::ul');
        case 'lastRuns': return page.getByRole('heading', { name: /^Last run/ }).locator('xpath=following-sibling::ul');
        default: {
          const _exhaustive: never = scope;
          return _exhaustive;
        }
      }
    };
    const tileLink = (tile: (typeof tiles)[number]) => scopeRoot(tile.scope).getByRole('link', { name: tile.name, exact: 'exact' in tile && tile.exact });

    await expect(page.locator('.overview a[href]')).toHaveCount(tiles.length);
    for (const tile of tiles) {
      await expect(tileLink(tile)).toHaveAttribute('href', tile.href);
    }

    for (const tile of tiles) {
      await expect(page.getByRole('navigation', { name: 'Workspace totals' })).toBeVisible();
      await tileLink(tile).click();
      await expect(page).toHaveURL(server.base + tile.href);
      // Label = page title (#365): a destination's h1 is its label. Projects also has an h2 "Projects" list.
      await expect(page.getByRole('heading', { name: tile.heading, exact: true, ...('level' in tile ? { level: tile.level } : {}) })).toBeVisible();
      await page.goto(server.base);
    }
  });
});
