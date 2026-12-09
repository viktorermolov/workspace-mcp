import { expect, test } from '@playwright/test';
import { resolve } from 'node:path';
import { createReviewComment } from '../src/domain/reviews.ts';
import { registerOwner, startService } from '../test/helpers/harness.ts';
import { redirectFor } from '../ui/src/workspace-nav.ts';

test('Home shows loading per section, explains errors and retries, while the other sections still render (#448)', async ({ page, context }, info) => {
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
    const loading = page.getByLabel('Loading task and routine counts');
    const tiles = page.getByRole('navigation', { name: 'At a glance' });
    try {
      await expect(loading).toBeVisible();
      await expect(page.getByLabel('Loading routines')).toBeVisible();
      await expect(tiles.getByRole('link')).toHaveCount(0);
      // Sections with their own data do not wait for the counts (spec 3 conventions).
      await expect(page.getByRole('region', { name: 'Waiting for you' })).toContainText('Nothing is waiting for you.');
    } finally {
      release();
    }
    const alerts = page.getByRole('alert');
    await expect(alerts).toHaveText([
      "Couldn't load task and routine counts. Overview is temporarily unavailable.",
      "Couldn't load routines. Overview is temporarily unavailable.",
    ]);
    await expect(tiles.getByRole('link')).toHaveCount(0);
    await expect(page.getByRole('region', { name: 'Projects', exact: true })).toContainText('No projects yet.');
    await page.getByRole('button', { name: 'Try again' }).first().click();
    await expect(tiles.getByRole('link', { name: 'Open tasks 0' })).toBeVisible();
    await expect(page.getByText('No routines yet.')).toBeVisible();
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
    await page.goto(server.base);
    const projects = page.getByRole('region', { name: 'Projects', exact: true });
    const bar = projects.getByRole('progressbar', { name: 'Workspace dashboard: 50% done' });
    await expect(bar).toHaveAttribute('value', '1');
    await expect(bar).toHaveAttribute('max', '2');
    const dashboardRow = projects.locator('.home-project').filter({ hasText: 'Workspace dashboard' });
    await expect(dashboardRow).toContainText('1 open · 1 done');
    await expect(dashboardRow).toContainText('50%');
    await expect(projects.locator('.home-project').filter({ hasText: 'Empty project' })).toContainText('No tasks yet');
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
      expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(phone ? 375 : 1280);
    }
    await page.evaluate(() => document.documentElement.setAttribute('data-theme', 'light'));
    if (!phone) await expect(bar).toBeInViewport();
    // The totals tiles and the Tools card are gone (#448); their pages are in the navigation.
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

  test('Home links assert their href against the workspace routes, and Open counts match the lists they open (#448)', async ({ page, context }, info) => {
    test.setTimeout(180_000);
    const phone = info.project.name === 'phone';
    await page.setViewportSize(phone ? { width: 375, height: 812 } : { width: 1280, height: 800 });
    const { rev } = await owner.json<{ rev: number }>(`/api/owner/routines/${fixture.enabledId}`);
    await owner.json('/api/owner/routines', { json: { id: fixture.enabledId, rev, next_run_at: '2099-06-01T09:00:00.000Z' } });
    for (const [title, status] of [['Write notes', 'in_progress'], ['Unblock deploy', 'blocked'], ['Review copy', 'in_review']]) {
      await owner.json('/api/owner/tasks', { json: { title, status, project: fixture.projectId, role: 'operator', ...(status === 'blocked' ? { blocking_reason: 'Waiting for a sample.' } : {}) } });
    }
    await context.addCookies([...owner.cookies].map(([name, value]) => ({ name, value, url: server.base })));
    await page.goto(server.base);

    // One table: link -> route + heading. Destinations follow ui/src/screens/home.tsx; paths must exist in ROUTES in
    // ui/src/main.tsx. A rendered link missing from this table fails the count check. Atlas remains from the shared
    // progress setup. `rows` is how many tasks the linked Tasks list shows, which must equal the number on the link.
    const tiles = page.getByRole('navigation', { name: 'At a glance' });
    const region = (name: string) => page.getByRole('region', { name, exact: true });
    type HomeLink = { root: typeof tiles; name: string | RegExp; href: string; heading: string; rows?: number; level?: number };
    const links: HomeLink[] = [
      { root: tiles, name: 'Open tasks 5', href: '/tasks', heading: 'Tasks', rows: 5 },
      { root: tiles, name: 'Blocked 1', href: '/tasks?status=blocked', heading: 'Tasks', rows: 1 },
      { root: tiles, name: 'In review 1', href: '/tasks?status=in_review', heading: 'Tasks', rows: 1 },
      { root: tiles, name: 'Failing routines 0', href: '/routines?errors=1', heading: 'Routines' },
      { root: region('Waiting for you'), name: 'Open inbox', href: '/inbox', heading: 'Inbox' },
      { root: region('Projects'), name: 'All projects', href: '/projects', heading: 'Projects' },
      { root: region('Projects'), name: 'Workspace dashboard', href: '/projects/workspace-dashboard', heading: 'Workspace dashboard' },
      { root: region('Projects'), name: '4 open · 1 done, tasks in Workspace dashboard', href: '/tasks?project=workspace-dashboard', heading: 'Tasks', rows: 4 },
      { root: region('Projects'), name: 'Empty project', href: '/projects/empty-project', heading: 'Empty project' },
      { root: region('Projects'), name: 'Atlas', href: '/projects/atlas', heading: 'Atlas' },
      { root: region('Projects'), name: '1 open · 0 done, tasks in Atlas', href: '/tasks?project=atlas', heading: 'Tasks', rows: 1 },
      // No agent is active here, so Agents now shows its empty state, which links to Team too (spec 3.1).
      { root: region('Agents now').locator('.ui-section-head'), name: 'Team', href: '/team', heading: 'Team' },
      { root: region('Agents now').locator('.home-empty'), name: 'Team', href: '/team', heading: 'Team' },
      { root: region('Routines'), name: 'All routines', href: '/routines', heading: 'Routines' },
      // A routine opens beside the list on a computer (h2 under Routines) and as its own page on a phone (h1).
      { root: region('Routines'), name: /^Active routine example/, href: `/routines/${fixture.enabledId}`, heading: 'Active routine example', level: phone ? 1 : 2 },
      // Personal is not set up here, so its card offers setup, which opens the Personal page with its form open (#442).
      { root: region('Personal'), name: 'Set up Personal', href: '/personal?setup=1', heading: 'Personal' },
    ];
    const link = (l: HomeLink) => l.root.getByRole('link', { name: l.name, exact: typeof l.name === 'string' });

    await expect(page.locator('main .home a[href]')).toHaveCount(links.length);
    for (const l of links) await expect(link(l)).toHaveAttribute('href', l.href);
    // A Home link names a current address, never an old one the shell redirects: otherwise the URL check below
    // races the redirect and the owner takes an extra hop.
    for (const l of links) {
      const u = new URL(l.href, server.base);
      expect(redirectFor(u.pathname, u.search, u.hash), l.href).toBeNull();
    }

    for (const l of links) {
      await expect(tiles.getByRole('link')).toHaveCount(4);
      await link(l).click();
      await expect(page).toHaveURL(server.base + l.href);
      // Label = page title (#365): a destination's h1 is its label.
      await expect(page.getByRole('heading', { name: l.heading, exact: true, level: l.level ?? 1 })).toBeVisible();
      if (l.rows !== undefined) {
        // "Open" is one set everywhere (spec 3 conventions): the number on Home is the number of rows listed.
        await expect(page.locator('main .task-row')).toHaveCount(l.rows);
      }
      await page.goto(server.base);
    }
  });
});
