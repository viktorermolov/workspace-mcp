import { mkdirSync } from 'node:fs';
import path, { join } from 'node:path';
import { expect, test, type Page } from '@playwright/test';
import { registerOwner, startService, type TestEnv } from '../test/helpers/harness.ts';

/**
 * Navigation shell and labels (#365, #369): phone tab bar and More, desktop sidebar and top bar,
 * the Settings index with its subpages, Agent access, redirects from old addresses and back links.
 */

/** Optional screenshots for review: CI sets SCREENSHOT_DIR outside the repository and uploads it. */
const SHOTS = process.env.SCREENSHOT_DIR;

const PHONE = { width: 375, height: 812 };
const DESKTOP = { width: 1280, height: 800 };

const TABS = [['Home', '/'], ['Inbox', '/inbox'], ['Projects', '/projects'], ['Team', '/team'], ['More', '/more']] as const;
const MORE = [['Tasks', '/tasks'], ['Routines', '/routines'], ['Documents', '/documents'], ['Activity', '/log'], ['Settings', '/settings']] as const;
const SIDEBAR = [
  ['Home', '/'], ['Inbox', '/inbox'], ['Projects', '/projects'], ['Tasks', '/tasks'], ['Team', '/team'], ['Routines', '/routines'],
  ['Documents', '/documents'], ['Activity', '/log'], ['Settings', '/settings'],
] as const;
const SETTINGS = [
  ['Platforms', '/settings/platforms'], ['Agent access', '/settings/access'], ['GitHub', '/settings/github'],
  ['Webhooks', '/settings/webhooks'], ['Export and backups', '/settings/data'], ['Passkeys', '/settings/passkeys'],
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

const overflow = (page: Page) => page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);

/** The page's own title: the one level-1 heading that is shown. */
const title = (page: Page, name: string) => page.getByRole('heading', { level: 1, name, exact: true });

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
      for (const tab of await tabbar.getByRole('link').all()) {
        const box = (await tab.boundingBox())!;
        expect(box.width).toBeGreaterThanOrEqual(44);
        expect(box.height).toBeGreaterThanOrEqual(56);
      }
      for (const [label, href] of TABS) {
        const tab = tabbar.getByRole('link', { name: label, exact: true });
        await tab.click();
        await expect(page).toHaveURL(env.base + href);
        await expect(title(page, label)).toBeVisible();
        await expect(tab).toHaveAttribute('aria-current', 'page');
        expect(await overflow(page)).toBeLessThanOrEqual(1);
        await capture(page, `tab-${label.toLowerCase()}`);
        // The tab bar stays at the bottom of the viewport, also after scrolling to the end of the page.
        for (const y of ['top', 'end'] as const) {
          if (y === 'end') await page.evaluate(() => window.scrollTo(0, document.documentElement.scrollHeight));
          const bar = (await tabbar.boundingBox())!;
          expect(Math.abs(bar.y + bar.height - PHONE.height)).toBeLessThanOrEqual(1);
        }
      }

      // More lists the rest; Tasks is its first row, and each row keeps More selected.
      const more = page.getByRole('list', { name: 'More', exact: true });
      await expect(more.getByRole('link')).toHaveCount(MORE.length);
      await expect(more.locator('a strong')).toHaveText(MORE.map(([label]) => label));
      for (const [label, href] of MORE) {
        await page.goto(env.base + '/more');
        await more.getByRole('link', { name: new RegExp(`^${label}`) }).click();
        await expect(page).toHaveURL(env.base + href);
        await expect(title(page, label)).toBeVisible();
        await expect(tabbar.getByRole('link', { name: 'More', exact: true })).toHaveAttribute('aria-current', 'page');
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
  } finally {
    await env.close();
  }
});

test('Settings lists its pages; each subpage has a back link to Settings, and Appearance switches the theme', async ({ page }, info) => {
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

    const themes = page.getByRole('radiogroup', { name: 'Theme' });
    await themes.getByRole('radio', { name: 'Dark' }).click();
    await expect(page.locator('html')).toHaveAttribute('data-theme', 'dark');
    await expect(themes.getByRole('radio', { name: 'Dark' })).toHaveAttribute('aria-checked', 'true');
    await themes.getByRole('radio', { name: 'Light' }).click();
    await expect(page.locator('html')).toHaveAttribute('data-theme', 'light');
    await themes.getByRole('radio', { name: 'System' }).click();
    await expect(page.locator('html')).not.toHaveAttribute('data-theme', /.+/);

    for (const [label, href] of SETTINGS) {
      await list.getByRole('link', { name: new RegExp(`^${label}`) }).click();
      await expect(page).toHaveURL(env.base + href);
      await expect(title(page, label)).toBeVisible();
      if (phone) await expect(page.locator('nav.tabbar').getByRole('link', { name: 'More', exact: true })).toHaveAttribute('aria-current', 'page');
      else await expect(page.locator('nav.sidebar').getByRole('link', { name: 'Settings', exact: true })).toHaveAttribute('aria-current', 'page');
      const back = page.getByRole('link', { name: 'Back to Settings', exact: true });
      await expect(back).toHaveAttribute('href', '/settings');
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

test('Agent access holds the orchestrator, task assignment and role checks, moved from Platforms', async ({ page }, info) => {
  const phone = info.project.name === 'phone';
  await page.setViewportSize(phone ? PHONE : DESKTOP);
  const env = await startService({ adminChannel: false, env: { UI_DIR: path.resolve('dist/ui') } });
  try {
    const owner = await signedIn(env, page);
    await owner.json('/api/owner/roles', { json: { name: 'Lead', slug: 'lead', instruction: 'Coordinate the work.' } });
    await owner.json('/api/owner/roles', { json: { name: 'Writer', slug: 'writer', instruction: 'Write the guides.' } });
    type Payload = { role_enforcement: string; roles: { slug: string; edit_any: boolean; routes_tasks: boolean }[] };
    const state = () => owner.json<Payload>('/api/owner/connections');

    await page.goto(env.base + '/settings/platforms');
    await expect(title(page, 'Platforms')).toBeVisible();
    await expect(page.getByRole('heading', { name: 'Orchestrator' })).toHaveCount(0);
    await expect(page.getByRole('heading', { name: 'Role checks' })).toHaveCount(0);

    await page.goto(env.base + '/settings/access');
    await expect(title(page, 'Agent access')).toBeVisible();
    for (const heading of ['Orchestrator', 'Can assign tasks to any agent', 'Role checks']) {
      await expect(page.getByRole('heading', { name: heading, level: 2 })).toBeVisible();
    }

    const orchestrator = page.getByRole('list', { name: 'Orchestrator roles' }).getByRole('checkbox', { name: /Lead/ });
    await orchestrator.click();
    await expect(orchestrator).toBeChecked();
    await expect.poll(async () => (await state()).roles.find((r) => r.slug === 'lead')?.edit_any).toBe(true);
    const assigner = page.getByRole('list', { name: 'Roles that can assign tasks to any agent' }).getByRole('checkbox', { name: /Writer/ });
    await assigner.click();
    await expect(assigner).toBeChecked();
    await expect.poll(async () => (await state()).roles.find((r) => r.slug === 'writer')?.routes_tasks).toBe(true);
    await page.reload();
    await expect(orchestrator).toBeChecked();
    await expect(assigner).toBeChecked();

    const checks = page.getByRole('group', { name: 'Role checks' });
    await expect(checks.getByRole('radio', { name: /^Warn only \(current\)/ })).toBeChecked();
    await expect(page.getByRole('button', { name: 'Save role checks' })).toHaveCount(0);
    await checks.getByRole('radio', { name: /^Block/ }).check();
    const save = page.getByRole('button', { name: 'Save role checks' });
    expect((await save.boundingBox())!.height).toBeGreaterThanOrEqual(44);
    expect(await overflow(page)).toBeLessThanOrEqual(1);
    await capture(page, 'agent-access');
    await save.click();
    await expect(checks.getByRole('radio', { name: /^Block \(current\)/ })).toBeChecked();
    expect((await state()).role_enforcement).toBe('enforce');
    await checks.getByRole('radio', { name: /^Warn only/ }).check();
    await page.getByRole('button', { name: 'Save role checks' }).click();
    await expect(checks.getByRole('radio', { name: /^Warn only \(current\)/ })).toBeChecked();
    expect((await state()).role_enforcement).toBe('warn');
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
    await owner.json('/api/owner/projects', { json: { name: 'Example project', slug: 'example-project' } });
    await owner.json('/api/owner/roles', { json: { name: 'Writer', slug: 'writer', instruction: 'Write the guides.' } });

    for (const [from, to, heading] of [
      ['/changes', '/inbox', 'Inbox'],
      ['/changes?tab=changes', '/inbox?tab=changes', 'Inbox'],
      ['/reviews?status=open', '/inbox?status=open', 'Inbox'],
      ['/agents', '/team', 'Team'],
      ['/agents?tab=roles', '/team#roles', 'Team'],
      ['/roles', '/team#roles', 'Team'],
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
    // No redirect is made for a page that does not exist yet.
    await page.goto(env.base + '/activity');
    await expect(title(page, 'Not found')).toBeVisible();
    await expect(page.getByRole('link', { name: 'Go to Home' })).toHaveAttribute('href', '/');

    // Came from a list: the back link names it and returns to it.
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

    // Came from Team's Roles tab: back returns to that tab.
    await page.goto(env.base + '/team#roles');
    await page.locator('main').getByRole('link', { name: /Writer/ }).first().click();
    await expect(page).toHaveURL(/\/roles\/[^/?#]+$/);
    await expect(title(page, 'Writer')).toBeVisible();
    await page.getByRole('link', { name: 'Back to Team', exact: true }).click();
    await expect(page).toHaveURL(/\/team#roles$/);

    // Opened directly: the back link leads to the page that owns it.
    await page.goto(env.base + '/roles/writer');
    await expect(page.getByRole('link', { name: 'Back to Team', exact: true })).toHaveAttribute('href', '/team#roles');
    await page.goto(env.base + '/projects/example-project');
    await expect(page.getByRole('link', { name: 'Back to Projects', exact: true })).toHaveAttribute('href', '/projects');
  } finally {
    await env.close();
  }
});
