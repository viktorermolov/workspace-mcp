import { expect, test, pageLoaded } from './loaded.ts';
import { resolve } from 'node:path';
import { createReviewComment } from '../src/domain/reviews.ts';
import { registerOwner, startService } from '../test/helpers/harness.ts';
import { redirectFor } from '../ui/src/workspace-nav.ts';

test('Home shows the board loading, explains an error and retries (#448, 0014)', async ({ page, context }, info) => {
  const server = await startService({ adminChannel: false, env: { UI_DIR: resolve('dist/ui') } });
  try {
    const owner = (await registerOwner(server)).browser;
    await context.addCookies([...owner.cookies].map(([name, value]) => ({ name, value, url: server.base })));
    await page.addInitScript(() => localStorage.setItem('theme', 'light'));
    let release!: () => void;
    const delayed = new Promise<void>((done) => { release = done; });
    await page.route('**/api/owner/board', async (route) => {
      await delayed;
      await route.fulfill({ status: 503, json: { message: 'The board is temporarily unavailable.' } });
    }, { times: 1 });
    await page.goto(server.base);
    const loading = page.getByLabel('Loading the board');
    try {
      await expect(loading).toBeVisible();
      await expect(page.locator('main .board')).toHaveCount(0);
    } finally {
      release();
    }
    const alerts = page.locator('main').getByRole('alert');
    await expect(alerts).toHaveText(["Couldn't load the board. The board is temporarily unavailable."]);
    await page.getByRole('button', { name: 'Try again' }).first().click();
    await expect(page.locator('main .home-empty .empty')).toContainText('No agents and no tasks yet.');
    await expect(loading).toHaveCount(0);
    await expect(alerts).toHaveCount(0);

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
test.describe('Home progress and link hrefs', () => {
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

  test('Home project progress and shared workspace page headers', async ({ page, context }, info) => {
    const phone = info.project.name === 'phone';
    await page.setViewportSize(phone ? { width: 375, height: 812 } : { width: 1280, height: 800 });
    await owner.json('/api/owner/roles', { json: { name: 'Operator', slug: 'operator', instruction: 'Check the release checklist.' } });
    const enabled = await owner.json<{ id: string }>('/api/owner/routines', { json: { name: 'Active routine example', role: 'operator', schedule: 'Weekdays', status: 'enabled' } });
    await owner.json('/api/owner/routines', { json: { name: 'Paused routine example', role: 'operator', schedule: 'Weekends', status: 'paused' } });
    const project = await owner.json<{ id: string }>('/api/owner/projects', { json: { name: 'Workspace dashboard', slug: 'workspace-dashboard' } });
    const empty = await owner.json<{ id: string }>('/api/owner/projects', { json: { name: 'Empty project', slug: 'empty-project' } });
    for (const [title, status] of [['Sketch dashboard', 'done'], ['Implement dashboard', 'open'], ['Not planned', 'cancelled']]) {
      await owner.json('/api/owner/tasks', { json: { title, status, project: project.id, role: 'operator' } });
    }
    await context.addCookies([...owner.cookies].map(([name, value]) => ({ name, value, url: server.base })));
    // Project progress left Home with the reporting sections (0014); the Projects page, opened from Settings, keeps it.
    await page.goto(server.base);
    await expect(page.getByRole('region', { name: 'Projects', exact: true })).toHaveCount(0);
    await expect(page.getByRole('progressbar')).toHaveCount(0);
    await page.goto(server.base + '/projects');
    const projects = page.getByRole('list', { name: 'Projects', exact: true });
    const bar = projects.getByRole('progressbar', { name: 'Workspace dashboard: 50% done' });
    await expect(bar).toHaveAttribute('value', '1');
    await expect(bar).toHaveAttribute('max', '2');
    const dashboardRow = projects.locator('.project-row').filter({ hasText: 'Workspace dashboard' });
    await expect(dashboardRow).toContainText('1 open · 1 done');
    await expect(dashboardRow).toContainText('50%');
    await expect(projects.locator('.project-row').filter({ hasText: 'Empty project' })).toContainText('No tasks yet');
    await expect(projects.getByRole('progressbar', { name: /^Empty project/ })).toHaveCount(0);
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
        // The bar's fill (`--accent-ink`, as on Projects) against its track (`--surface-2`).
        const colors = [luminance(style.getPropertyValue('--accent-ink')), luminance(style.getPropertyValue('--surface-2'))];
        return (Math.max(...colors) + .05) / (Math.min(...colors) + .05);
      });
      expect(contrast).toBeGreaterThanOrEqual(3);
      await pageLoaded(page);
      expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(phone ? 375 : 1280);
    }
    await page.evaluate(() => document.documentElement.setAttribute('data-theme', 'light'));
    if (!phone) await expect(bar).toBeInViewport();
    // The totals tiles and the Tools card are gone from Home (#448); their pages are in the navigation.
    await page.goto(server.base);
    await expect(page.getByRole('navigation', { name: 'Workspace totals' })).toHaveCount(0);
    await expect(page.getByRole('navigation', { name: 'Workspace shortcuts' })).toHaveCount(0);
    await expect(page.getByRole('heading', { name: 'Tools' })).toHaveCount(0);

    const { member_id: memberId } = await owner.json<{ member_id: string }>('/api/owner/me');
    const { id: roleId } = await owner.json<{ id: string }>('/api/owner/entity/role/operator');
    const atlas = await owner.json<{ id: string }>('/api/owner/projects', { json: { name: 'Atlas', focus: 'Prepare the next release' } });
    await owner.json('/api/owner/tasks', { json: { title: 'Check the synthetic preview', project: 'atlas', role: 'operator' } });
    createReviewComment(server.svc.db, { kind: 'owner', memberId }, { target_type: 'role', target_id: roleId, field: 'instruction', body: 'Confirm the checklist.' });
    fixture = { enabledId: enabled.id, projectId: project.id, emptyId: empty.id, atlasId: atlas.id };

    for (const theme of ['dark', 'light']) {
      await page.evaluate((theme) => localStorage.setItem('theme', theme), theme);
      // Projects, Routines and Team left the navigation (0014): their headers keep their own icon, with no sidebar item to match.
      for (const [path, title, action, navHref] of [
        ['/', 'Home', '', '/'], ['/tasks', 'Tasks', 'New task', '/tasks'],
        ['/projects', 'Projects', 'New project', ''],
        ['/routines', 'Routines', 'New routine', ''],
        ['/inbox', 'Inbox', '', '/inbox'], ['/team#roles', 'Team', '', ''],
        ['/team', 'Team', '', ''],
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
        if (!phone && navHref) {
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
        await pageLoaded(page);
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

  test('Home links assert their href against the workspace routes, and the open count matches the Tasks list (#448, 0014)', async ({ page, context }, info) => {
    test.setTimeout(180_000);
    const phone = info.project.name === 'phone';
    await page.setViewportSize(phone ? { width: 375, height: 812 } : { width: 1280, height: 800 });
    for (const [title, status] of [['Write notes', 'in_progress'], ['Unblock deploy', 'blocked'], ['Review copy', 'in_review']]) {
      await owner.json('/api/owner/tasks', { json: { title, status, project: fixture.projectId, role: 'operator', ...(status === 'blocked' ? { blocking_reason: 'Waiting for a sample.' } : {}) } });
    }
    await context.addCookies([...owner.cookies].map(([name, value]) => ({ name, value, url: server.base })));
    await page.goto(server.base);

    // One table: link -> route + heading. Destinations follow ui/src/screens/home.tsx; paths must exist in ROUTES in
    // ui/src/main.tsx. Task rows are checked after it: each opens its own task page.
    const region = (name: string) => page.getByRole('region', { name, exact: true });
    const board = page.locator('main .board');
    type HomeLink = { root: ReturnType<typeof region>; name: string | RegExp; href: string; heading: string };
    const links: HomeLink[] = [
      { root: board, name: 'Change', href: '/settings/stuck', heading: 'Stuck tasks' },
      { root: region('Waiting for you'), name: 'Open inbox', href: '/inbox', heading: 'Inbox' },
    ];
    const link = (l: HomeLink) => l.root.getByRole('link', { name: l.name, exact: typeof l.name === 'string' });

    // No agent is connected here, so every open task is under Not addressed, and closed ones under Closed.
    await expect(region('Not addressed').locator('.ui-section-count')).toHaveText('5');
    await expect(region('Closed in the last 7 days').locator('.board-task')).toHaveCount(2);
    await expect(page.locator('main .board a[href]:not(.board-task-title)')).toHaveCount(links.length);
    for (const l of links) await expect(link(l)).toHaveAttribute('href', l.href);
    const titles = page.locator('main .board-task-title');
    await expect(titles).toHaveCount(7);
    // A Home link names a current address, never an old one the shell redirects: otherwise the URL check below
    // races the redirect and the owner takes an extra hop.
    const hrefs = [...links.map((l) => l.href), ...(await titles.evaluateAll((els) => els.map((e) => e.getAttribute('href')!)))];
    for (const href of hrefs) {
      const u = new URL(href, server.base);
      expect(redirectFor(u.pathname, u.search, u.hash), href).toBeNull();
    }
    for (const href of hrefs.slice(links.length)) expect(href).toMatch(/^\/tasks\/[^/?#]+$/);

    for (const l of links) {
      await link(l).click();
      await expect(page).toHaveURL(server.base + l.href);
      // Label = page title (#365): a destination's h1 is its label.
      await expect(page.getByRole('heading', { name: l.heading, exact: true, level: 1 })).toBeVisible();
      await page.goto(server.base);
    }
    // A task row opens the task.
    await region('Not addressed').getByRole('link', { name: /Write notes/ }).click();
    await expect(page).toHaveURL(/\/tasks\/[^/?#]+$/);
    await expect(page.getByRole('heading', { name: 'Write notes', exact: true, level: 1 })).toBeVisible();

    // "Open" is one set everywhere (spec 3 conventions): the open count on Home is the number of rows on Tasks.
    await page.goto(server.base);
    await expect(page.locator('main .board-summary')).toContainText('Nothing looks stuck. 5 open tasks.');
    await page.goto(server.base + '/tasks');
    await expect(page.locator('main .task-row')).toHaveCount(5);
  });
});
