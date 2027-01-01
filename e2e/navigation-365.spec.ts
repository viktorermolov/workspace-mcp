import { mkdirSync } from 'node:fs';
import path, { join } from 'node:path';
import { expect, test, type Page, pageLoaded } from './loaded.ts';
import { registerOwner, startService, type TestEnv } from '../test/helpers/harness.ts';

/**
 * Navigation shell and labels (#365, #369, decision 0014): phone tab bar and More, desktop sidebar and top bar,
 * the Settings index with its subpages, the old Agent access address, redirects from old addresses and back links.
 */

/** Optional screenshots for review: CI sets SCREENSHOT_DIR outside the repository and uploads it. */
const SHOTS = process.env.SCREENSHOT_DIR;

const PHONE = { width: 375, height: 812 };
const DESKTOP = { width: 1280, height: 800 };

// Command center: Home and Tasks, global create, Team, More on phone. Personal and Routines remain hidden.
const TABS = [['Home', '/'], ['Tasks', '/tasks'], ['Team', '/team'], ['More', '/more']] as const;
const MORE = [['Inbox', '/inbox'], ['Projects', '/projects'], ['Documents', '/documents'], ['Activity', '/activity'], ['Settings', '/settings']] as const;
const SIDEBAR = [
  ['Home', '/'], ['Inbox', '/inbox'], ['Tasks', '/tasks'], ['Team', '/team'], ['Projects', '/projects'], ['Documents', '/documents'], ['Activity', '/activity'], ['Settings', '/settings'],
] as const;
const SETTINGS = [
  ['Agents', '/settings/agents'], ['Stuck tasks', '/settings/stuck'], ['Projects', '/projects'], ['Platforms', '/settings/platforms'],
  ['GitHub', '/settings/github'], ['Webhooks', '/settings/webhooks'], ['Export and backups', '/settings/data'], ['Passkeys', '/settings/passkeys'],
] as const;

/** Viewport-only captures of the current screen in both themes, named by screen and viewport. */
async function capture(page: Page, name: string) {
  if (!SHOTS) return;
  const dir = join(SHOTS, 'navigation-365');
  mkdirSync(dir, { recursive: true });
  const { width, height } = page.viewportSize()!;
  for (const theme of ['light', 'dark'] as const) {
    await page.evaluate((value) => {
      localStorage.setItem('theme', value);
      document.documentElement.setAttribute('data-theme', value);
    }, theme);
    await page.evaluate(() => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r))));
    await page.screenshot({ path: join(dir, `${name}-${width}x${height}-${theme}.png`), fullPage: false });
  }
  await page.evaluate(() => {
    localStorage.removeItem('theme');
    document.documentElement.removeAttribute('data-theme');
  });
}

const overflow = async (page: Page) => {
  await pageLoaded(page);
  return page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
};

/** The page's own title: the one level-1 heading that is shown. */
const title = (page: Page, name: string) => page.getByRole('heading', { level: 1, name, exact: true });

/**
 * Phone header (spec 2.3): a row of at least 52 px with the page title on the left, or "‹ {parent}" on a
 * detail page (named by `parent`), and a search button on the right that opens Search.
 */
async function checkPhoneHeader(page: Page, parent?: string) {
  const main = page.locator('main');
  const search = main.getByRole('link', { name: 'Search', exact: true });
  await expect(search).toHaveCount(1);
  await expect(search).toHaveAttribute('href', '/search');
  const icon = (await search.boundingBox())!;
  expect(icon.width).toBeGreaterThanOrEqual(44);
  expect(icon.height).toBeGreaterThanOrEqual(44);
  // `has` is matched inside each candidate row, so it takes a locator that is not rooted at `main`.
  const row = main.locator(parent ? '.page-bar' : '.page-head').filter({ has: page.getByRole('link', { name: 'Search', exact: true }) });
  const bar = (await row.boundingBox())!;
  expect(bar.height).toBeGreaterThanOrEqual(52);
  expect(Math.abs(icon.x + icon.width - (bar.x + bar.width))).toBeLessThanOrEqual(8);
  const start = parent
    ? row.getByRole('link', { name: `Back to ${parent}`, exact: true })
    : row.getByRole('heading', { level: 1 });
  await expect(start).toBeVisible();
  if (parent) {
    await expect(start).toHaveText(`‹${parent}`);
    await expect(row.getByRole('heading')).toHaveCount(0);
  }
  const left = (await start.boundingBox())!;
  expect(left.x + left.width).toBeLessThanOrEqual(icon.x);
  // One row: the search button sits level with the title or the back link.
  expect(icon.y).toBeLessThan(left.y + left.height);
  expect(icon.y + icon.height).toBeGreaterThan(left.y);
}

async function signedIn(env: TestEnv, page: Page) {
  const { browser } = await registerOwner(env);
  await page.context().addCookies([...browser.cookies].map(([name, value]) => ({ name, value, url: env.base })));
  return browser;
}

test('each destination opens a page whose title is its label, on the phone and the desktop', async ({ page }, info) => {
  const phone = info.project.name === 'phone';
  await page.setViewportSize(phone ? PHONE : DESKTOP);
  const env = await startService({ adminChannel: false, env: { UI_DIR: path.resolve('dist/ui') } });
  try {
    const owner = await signedIn(env, page);
    await owner.json('/api/owner/projects', { json: { name: 'Example project', slug: 'example-project' } });
    await page.goto(env.base + '/');
    await expect(title(page, 'Home')).toBeVisible();

    if (phone) {
      const tabbar = page.locator('nav.tabbar');
      await expect(page.locator('nav.sidebar')).toBeHidden();
      await expect(tabbar.locator('a > span:first-of-type')).toHaveText(TABS.map(([label]) => label));
      const create = tabbar.getByRole('button', { name: 'New task' });
      await expect(create).toBeVisible();
      const tabOrder = tabbar.locator(':scope > a, :scope > button');
      await expect(tabOrder).toHaveCount(5);
      await expect(tabOrder.nth(2)).toHaveAccessibleName('New task');
      await create.click();
      await expect(page).toHaveURL(env.base + '/tasks/new');
      await expect(title(page, 'New task')).toBeVisible();
      await capture(page, 'create-task');
      for (const tab of await tabbar.getByRole('link').all()) {
        const box = (await tab.boundingBox())!;
        expect(box.width).toBeGreaterThanOrEqual(44);
        expect(box.height).toBeGreaterThanOrEqual(56);
        // No tab label is cut off at 375: the text is not truncated and fits inside its tab.
        const label = tab.locator('span').first();
        const text = await label.innerText();
        expect(await label.evaluate((el) => el.scrollWidth <= el.clientWidth + 1), text).toBe(true);
        const fit = (await label.boundingBox())!;
        expect(fit.x, text).toBeGreaterThanOrEqual(box.x - 1);
        expect(fit.x + fit.width, text).toBeLessThanOrEqual(box.x + box.width + 1);
      }
      for (const [label, href] of TABS) {
        const tab = tabbar.getByRole('link', { name: label, exact: true });
        await tab.click();
        await expect(page).toHaveURL(env.base + href);
        await expect(title(page, label)).toBeVisible();
        await expect(tab).toHaveAttribute('aria-current', 'page');
        await checkPhoneHeader(page);
        expect(await overflow(page)).toBeLessThanOrEqual(1);
        await capture(page, `tab-${label.toLowerCase()}`);
        // The tab bar stays at the bottom of the viewport, also after scrolling to the end of the page.
        for (const y of ['top', 'end'] as const) {
          if (y === 'end') await page.evaluate(() => window.scrollTo(0, document.documentElement.scrollHeight));
          const bar = (await tabbar.boundingBox())!;
          expect(Math.abs(bar.y + bar.height - PHONE.height)).toBeLessThanOrEqual(1);
        }
      }

      // More lists the other work destinations, and each row keeps More selected.
      const more = page.getByRole('list', { name: 'More', exact: true });
      await expect(more.getByRole('link')).toHaveCount(MORE.length);
      await expect(more.locator('a strong')).toHaveText(MORE.map(([label]) => label));
      for (const [label, href] of MORE) {
        await page.goto(env.base + '/more');
        await more.getByRole('link', { name: new RegExp(`^${label}`) }).click();
        await expect(page).toHaveURL(env.base + href);
        await expect(title(page, label)).toBeVisible();
        await expect(tabbar.getByRole('link', { name: 'More', exact: true })).toHaveAttribute('aria-current', 'page');
        await checkPhoneHeader(page, href === '/projects' ? 'More' : undefined);
        expect(await overflow(page)).toBeLessThanOrEqual(1);
        await capture(page, `more-${label.toLowerCase()}`);
      }
    } else {
      const sidebar = page.locator('nav.sidebar');
      await expect(page.locator('nav.tabbar')).toBeHidden();
      await expect(sidebar.locator('.sidebar-links a > span:first-of-type')).toHaveText(SIDEBAR.map(([label]) => label));
      // #369: at 1280×800 every item is visible without scrolling the sidebar, and the owner card does not cover any.
      const links = sidebar.locator('.sidebar-links');
      expect(await links.evaluate((node) => node.scrollHeight - node.clientHeight)).toBeLessThanOrEqual(0);
      const card = (await sidebar.locator('.owner-card').boundingBox())!;
      for (const link of await links.getByRole('link').all()) {
        await expect(link).toBeInViewport({ ratio: 1 });
        const box = (await link.boundingBox())!;
        expect(box.y + box.height).toBeLessThanOrEqual(card.y);
      }
      const top = page.getByRole('banner');
      await expect(top.getByRole('link', { name: 'Search', exact: true })).toBeVisible();
      // The search button of the phone header is not shown next to the top bar's search field.
      await expect(page.locator('main .phone-search')).toBeHidden();
      await expect(top.getByRole('link', { name: 'Inbox', exact: true })).toHaveAttribute('href', '/inbox');
      for (const [label, href] of SIDEBAR) {
        const item = sidebar.getByRole('link', { name: label, exact: true });
        await item.click();
        await expect(page).toHaveURL(env.base + href);
        await expect(title(page, label)).toBeVisible();
        await expect(item).toHaveAttribute('aria-current', 'page');
        expect(await overflow(page)).toBeLessThanOrEqual(1);
        await capture(page, `sidebar-${label.toLowerCase()}`);
      }
      // More is a phone page; on the desktop its rows are in the sidebar, so the address opens Settings.
      await page.goto(env.base + '/more');
      await expect(page).toHaveURL(/\/settings$/);
      await expect(title(page, 'Settings')).toBeVisible();
    }

    // Personal and routines stay out of the primary navigation.
    const menu = page.locator(phone ? 'nav.tabbar' : 'nav.sidebar');
    await expect(menu.getByRole('link', { name: 'Personal', exact: true })).toHaveCount(0);
    // Routines are hidden from the dashboard (0014): their old address opens Home, and no menu names them.
    await expect(menu.getByRole('link', { name: 'Routines', exact: true })).toHaveCount(0);
    await page.goto(env.base + '/routines');
    await expect(page).toHaveURL(env.base + '/');
    await expect(title(page, 'Home')).toBeVisible();
    if (phone) {
      await page.goto(env.base + '/more');
      for (const label of ['Personal', 'Routines']) {
        await expect(page.getByRole('list', { name: 'More', exact: true }).getByRole('link', { name: new RegExp(`^${label}`) })).toHaveCount(0);
      }
    }
  } finally {
    await env.close();
  }
});

test('Settings lists its pages; each subpage has a back link to Settings', async ({ page }, info) => {
  const phone = info.project.name === 'phone';
  await page.setViewportSize(phone ? PHONE : DESKTOP);
  const env = await startService({ adminChannel: false, env: { UI_DIR: path.resolve('dist/ui') } });
  try {
    await signedIn(env, page);
    await page.goto(env.base + '/');
    if (phone) {
      await page.locator('nav.tabbar').getByRole('link', { name: 'More', exact: true }).click();
      await page.getByRole('list', { name: 'More', exact: true }).getByRole('link', { name: /^Settings/ }).click();
    } else {
      await page.locator('nav.sidebar').getByRole('link', { name: 'Settings', exact: true }).click();
    }
    await expect(page).toHaveURL(/\/settings$/);
    await expect(title(page, 'Settings')).toBeVisible();
    const list = page.getByRole('list', { name: 'Settings', exact: true });
    await expect(list.locator('a strong')).toHaveText(SETTINGS.map(([label]) => label));
    for (const row of await list.getByRole('link').all()) expect((await row.boundingBox())!.height).toBeGreaterThanOrEqual(44);
    await expect(page.getByRole('heading', { name: 'Appearance', level: 2 })).toBeVisible();
    await expect(page.getByRole('heading', { name: 'This server', level: 2 })).toBeVisible();
    await expect(page.getByText('MCP address', { exact: true })).toBeVisible();
    await expect(page.getByRole('button', { name: 'Sign out' })).toBeVisible();
    expect(await overflow(page)).toBeLessThanOrEqual(1);
    await capture(page, 'settings');

    for (const [label, href] of SETTINGS) {
      await list.getByRole('link', { name: new RegExp(`^${label}`) }).click();
      await expect(page).toHaveURL(env.base + href);
      await expect(title(page, label)).toBeVisible();
      if (phone) await expect(page.locator('nav.tabbar').getByRole('link', { name: 'More', exact: true })).toHaveAttribute('aria-current', 'page');
      else await expect(page.locator('nav.sidebar').getByRole('link', { name: href === '/projects' ? 'Projects' : 'Settings', exact: true })).toHaveAttribute('aria-current', 'page');
      const back = page.getByRole('link', { name: 'Back to Settings', exact: true });
      await expect(back).toHaveAttribute('href', '/settings');
      if (phone) await checkPhoneHeader(page, 'Settings');
      expect(await overflow(page)).toBeLessThanOrEqual(1);
      await capture(page, `settings-${href.split('/').pop()}`);
      await back.click();
      await expect(page).toHaveURL(/\/settings$/);
      await expect(title(page, 'Settings')).toBeVisible();
    }

    // Opened directly, a subpage still leads back to Settings.
    await page.goto(env.base + '/settings/webhooks');
    await expect(page.getByRole('link', { name: 'Back to Settings', exact: true })).toHaveAttribute('href', '/settings');
  } finally {
    await env.close();
  }
});

test('Agent access is gone: its address opens Agents, and no page offers role checks or role permissions (0014)', async ({ page }, info) => {
  const phone = info.project.name === 'phone';
  await page.setViewportSize(phone ? PHONE : DESKTOP);
  const env = await startService({ adminChannel: false, env: { UI_DIR: path.resolve('dist/ui') } });
  try {
    const owner = await signedIn(env, page);
    await owner.json('/api/owner/roles', { json: { name: 'Lead', slug: 'lead', instruction: 'Coordinate the work.' } });

    await page.goto(env.base + '/settings/access');
    await expect(page).toHaveURL(env.base + '/settings/agents');
    await expect(title(page, 'Agents')).toBeVisible();
    await expect(page.getByRole('link', { name: 'Back to Settings', exact: true })).toHaveAttribute('href', '/settings');

    for (const href of ['/settings/agents', '/settings/platforms']) {
      await page.goto(env.base + href);
      for (const heading of ['Orchestrator roles', 'Can assign tasks to any agent', 'Role checks']) {
        await expect(page.getByRole('heading', { name: heading }), `${href}: ${heading}`).toHaveCount(0);
      }
      await expect(page.getByRole('group', { name: 'Role checks' }), href).toHaveCount(0);
      await expect(page.getByRole('radio', { name: /^Block/ }), href).toHaveCount(0);
      await expect(page.getByText('Roles it may take'), href).toHaveCount(0);
      expect(await overflow(page)).toBeLessThanOrEqual(1);
    }
    await capture(page, 'agent-access-gone');
  } finally {
    await env.close();
  }
});

test('old addresses open their new pages, and back links return to where the owner came from', async ({ page }, info) => {
  const phone = info.project.name === 'phone';
  await page.setViewportSize(phone ? PHONE : DESKTOP);
  const env = await startService({ adminChannel: false, env: { UI_DIR: path.resolve('dist/ui') } });
  try {
    const owner = await signedIn(env, page);
    const project = await owner.json<{ id: string }>('/api/owner/projects', { json: { name: 'Example project', slug: 'example-project' } });
    const role = await owner.json<{ id: string }>('/api/owner/roles', { json: { name: 'Writer', slug: 'writer', instruction: 'Write the guides.' } });
    const projectDoc = await owner.json<{ id: string }>('/api/owner/documents', {
      json: { title: 'Release notes', body: 'Synthetic notes.', attach_to: { type: 'project', id: project.id } },
    });
    const workspaceDoc = await owner.json<{ id: string }>('/api/owner/documents', { json: { title: 'Style guide', body: 'Synthetic guide.' } });
    const task = await owner.json<{ id: string }>('/api/owner/tasks', { json: { title: 'Check the example', project: 'example-project' } });

    for (const [from, to, heading] of [
      // The Inbox tabs and status chips are gone (#370): each old address opens the section that replaced it.
      ['/changes', '/inbox#changes', 'Inbox'],
      ['/changes?tab=changes', '/inbox#changes', 'Inbox'],
      ['/reviews?status=open', '/inbox', 'Inbox'],
      ['/reviews?status=resolved', '/inbox/resolved', 'Resolved threads'],
      ['/agents', '/team', 'Team'],
      ['/agents?tab=roles', '/team#roles', 'Team'],
      // Agent access was folded into Agents (0014).
      ['/settings/access', '/settings/agents', 'Agents'],
      ['/roles', '/team#roles', 'Team'],
      ['/team?tab=roles', '/team#roles', 'Team'],
      // The Team map was folded into Team (#478).
      ['/map', '/team', 'Team'],
      ['/connections?welcome=1', '/settings/platforms?welcome=1', 'Platforms'],
      ['/github', '/settings/github', 'GitHub'],
      ['/webhooks', '/settings/webhooks', 'Webhooks'],
      ['/data', '/settings/data', 'Export and backups'],
      ['/passkeys', '/settings/passkeys', 'Passkeys'],
    ] as const) {
      await page.goto(env.base + from);
      await expect(page).toHaveURL(env.base + to);
      await expect(title(page, heading)).toBeVisible();
    }
    // /log opens Activity and keeps its query (#449).
    await page.goto(env.base + '/log?entity_type=task&entity_id=t1');
    await expect(page).toHaveURL(env.base + '/activity?entity_type=task&entity_id=t1');
    // No redirect is made for a page that does not exist.
    await page.goto(env.base + '/no-such-page');
    await expect(title(page, 'Not found')).toBeVisible();
    await expect(page.getByRole('link', { name: 'Go to Home' })).toHaveAttribute('href', '/');

    // Came from a list: the back link names it and returns to it. Projects is opened from Settings (0014).
    await page.goto(env.base + '/projects');
    await page.locator('main').getByRole('link', { name: /Example project/ }).first().click();
    await expect(title(page, 'Example project')).toBeVisible();
    const back = page.getByRole('link', { name: 'Back to Projects', exact: true });
    await expect(back).toHaveAttribute('href', '/projects');
    expect(await overflow(page)).toBeLessThanOrEqual(1);
    await capture(page, 'detail-back-link');
    await back.click();
    await expect(page).toHaveURL(/\/projects$/);
    await expect(title(page, 'Projects')).toBeVisible();

    // Came from Team's Roles section: back returns to that section.
    await page.goto(env.base + '/team#roles');
    await page.getByRole('list', { name: 'Roles', exact: true }).getByRole('link', { name: /Writer/ }).click();
    await expect(page).toHaveURL(/\/roles\/[^/?#]+$/);
    await expect(title(page, 'Writer')).toBeVisible();
    await page.getByRole('link', { name: 'Back to Team', exact: true }).click();
    await expect(page).toHaveURL(/\/team#roles$/);

    // Opened directly: the back link leads to the page that owns it. Work types (roles) are texts under Documents (0014).
    await page.goto(env.base + '/roles/writer');
    await expect(page.getByRole('link', { name: 'Back to Documents', exact: true })).toHaveAttribute('href', '/documents?type=instructions');
    await page.goto(env.base + '/projects/example-project');
    await expect(page.getByRole('link', { name: 'Back to Projects', exact: true })).toHaveAttribute('href', '/projects');

    // Opened directly, every detail page names its parent: no back link is a bare "‹".
    for (const [path, parent, href] of [
      [`/documents/${projectDoc.id}`, 'Example project', `/projects/${project.id}`],
      [`/documents/${workspaceDoc.id}`, 'Documents', '/documents'],
      [`/activity?entity_type=task&entity_id=${task.id}`, 'Activity', '/activity'],
      [`/history/role/${role.id}`, 'Writer', `/roles/${role.id}`],
      [`/history/document/${projectDoc.id}`, 'Release notes', `/documents/${projectDoc.id}`],
      [`/projects/${project.id}/documents`, 'Example project', `/projects/${project.id}`],
      [`/tasks/${task.id}`, 'Tasks', '/tasks'],
      ['/settings/agents', 'Settings', '/settings'],
      ['/settings/stuck', 'Settings', '/settings'],
    ] as const) {
      await page.goto(env.base + path);
      const back = page.getByRole('link', { name: `Back to ${parent}`, exact: true });
      await expect(back, path).toHaveAttribute('href', href);
      await expect(back, path).toHaveText(`‹${parent}`);
      if (phone) await checkPhoneHeader(page, parent);
    }
    // Version history is highlighted under its item's destination: Documents for work types, documents and rules,
    // Settings for a project (0014). On a phone each of them is under More.
    const nav = page.locator(phone ? 'nav.tabbar' : 'nav.sidebar');
    for (const [path, item, tab] of [
      [`/history/role/${role.id}`, 'Documents', 'More'],
      [`/history/document/${workspaceDoc.id}`, 'Documents', 'More'],
      ['/history/rules', 'Documents', 'More'],
      [`/history/project/${project.id}`, 'Projects', 'More'],
    ] as const) {
      await page.goto(env.base + path);
      await expect(nav.getByRole('link', { name: phone ? tab : item, exact: true }), path).toHaveAttribute('aria-current', 'page');
      await expect(nav.locator('a[aria-current="page"]'), path).toHaveCount(1);
    }

    // History of one item in Activity, opened directly: titled as such, and back leads to Activity.
    await page.goto(env.base + `/activity?entity_type=task&entity_id=${task.id}`);
    await expect(title(page, 'History of one item')).toBeVisible();
    await page.getByRole('link', { name: 'Back to Activity', exact: true }).click();
    await expect(page).toHaveURL(env.base + '/activity');
    await expect(title(page, 'Activity')).toBeVisible();

    // A detail page's search button opens Search, which has no search button of its own.
    if (phone) {
      await page.goto(env.base + `/tasks/${task.id}`);
      await page.locator('main .page-bar').getByRole('link', { name: 'Search', exact: true }).click();
      await expect(page).toHaveURL(/\/search$/);
      await expect(title(page, 'Search')).toBeVisible();
      await expect(page.locator('main .phone-search')).toHaveCount(0);
      await expect(page.getByRole('searchbox', { name: 'Search workspace' })).toBeVisible();
    }
  } finally {
    await env.close();
  }
});
