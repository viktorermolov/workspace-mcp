import { expect, test, type Page, pageLoaded } from './loaded.ts';
import { resolve } from 'node:path';
import { run } from '../src/db/db.ts';
import { connectAgent, registerOwner, startService } from '../test/helpers/harness.ts';

/**
 * The Ctrl/Cmd+K shortcut is a window keydown listener that the shell adds in an effect, and Preact runs effects
 * after the next paint (a frame, then a task), not when the page shows. A visible page can therefore get the key
 * before the listener exists. Wait one frame and one task, so the effects of what is on screen have run.
 */
const afterEffects = (page: Page) =>
  page.evaluate(() => new Promise<void>((done) => requestAnimationFrame(() => setTimeout(done))));

test('workspace search: shell entry, keyboard, grouped results, filters, links and retry', async ({ page, context }, info) => {
  const phone = info.project.name === 'phone';
  await page.setViewportSize(phone ? { width: 375, height: 812 } : { width: 1280, height: 800 });
  const server = await startService({ adminChannel: false, env: { UI_DIR: resolve('dist/ui') } });
  try {
    const owner = (await registerOwner(server)).browser;
    const create = (kind: string, json: Record<string, unknown>) => owner.json<{ id: string }>('/api/owner/' + kind, { json });
    const role = await create('roles', { name: 'Atlas Editor' });
    const project = await create('projects', { name: 'Atlas Migration' });
    // Routines are hidden from the dashboard since 0014: Search leaves them out, active or archived.
    await create('routines', { name: 'Atlas Check', role: role.id, schedule: 'Daily' });
    const oldRoutine = await create('routines', { name: 'Atlas Retired Routine', role: role.id, schedule: 'Weekends' });
    await create('archive', { type: 'routine', id: oldRoutine.id });
    const retired = await create('roles', { name: 'Atlas Retired Role' });
    await create('archive', { type: 'role', id: retired.id });
    const task = await create('tasks', { title: 'Publish Atlas' });
    const doc = await create('documents', { title: 'Launch guide', body: 'The [Atlas] rollout is due [Friday]. <b>Literal</b>.' });
    await context.addCookies([...owner.cookies].map(([name, value]) => ({ name, value, url: server.base })));
    const { member_id: memberId } = await owner.json<{ member_id: string }>('/api/owner/me');
    run(server.svc.db, 'UPDATE member SET name = ? WHERE id = ?', 'Morgan Chen', memberId);
    // The badge counts what needs the owner (#370): a task an agent left for the owner (#503: not an instruction change).
    run(server.svc.db, "UPDATE task SET for_owner = 1, created_by_kind = 'agent' WHERE id = ?", task.id);
    await test.step('check both shell themes using the existing signed-in owner', () => verifyShell(page, server.base, phone));

    await connectAgent(server, owner, 'Synthetic platform');
    const { connections } = await owner.json<{ connections: { client_id: string }[] }>('/api/owner/connections');
    const agent = await create('agents', { name: 'Atlas Runner', platform: connections[0]!.client_id });
    await context.addCookies([...owner.cookies].map(([name, value]) => ({ name, value, url: server.base })));

    await page.goto(server.base + '/');
    await expect(page.getByRole('heading', { name: 'Home', exact: true })).toBeVisible();
    if (info.project.name === 'phone') await page.getByRole('link', { name: 'Search', exact: true }).click();
    else {
      await afterEffects(page);
      await page.keyboard.press('Control+k');
    }
    const search = page.getByRole('searchbox', { name: 'Search workspace' });
    await expect(search).toBeFocused();
    await expect(page.getByText('Type to search.')).toBeVisible();

    await search.fill('atlas');
    await search.press('Enter');
    // A document result opens the document page (#443: no separate reader).
    for (const [title, href] of [
      ['Publish Atlas', '/tasks/' + task.id], ['Launch guide', '/documents/' + doc.id],
      ['Atlas Editor', '/roles/' + role.id], ['Atlas Runner', '/agents/' + agent.id],
      ['Atlas Migration', '/projects/' + project.id],
    ]) {
      await expect(page.getByRole('link', { name: new RegExp(title) })).toHaveAttribute('href', href);
    }
    const docResult = page.getByRole('link', { name: /Launch guide/ });
    await expect(page.getByText('Atlas Check')).toHaveCount(0);
    await expect(docResult).toContainText('The [Atlas] rollout is due [Friday]. <b>Literal</b>.');
    await expect(docResult.locator('b')).toHaveCount(0);
    await expect(page.getByRole('link', { name: /Atlas Editor/ })).toContainText('atlas-editor');
    await expect(page.getByRole('link', { name: /Atlas Editor/ })).not.toContainText('[atlas]');
    for (const title of ['Publish Atlas', 'Launch guide', 'Atlas Editor', 'Atlas Runner']) {
      await expect(page.getByRole('link', { name: new RegExp(title) }).locator('mark').first()).toHaveText(/^atlas$/i);
    }
    await expect(docResult.locator('mark')).toHaveCount(1);
    await expect(page).toHaveURL(/\/search\?q=atlas$/);
    await pageLoaded(page);
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth)).toBe(true);
    for (const theme of ['light', 'dark']) {
      await page.evaluate((name) => document.documentElement.setAttribute('data-theme', name), theme);
      const ratio = await docResult.locator('mark').evaluate((mark) => {
        const styles = getComputedStyle(mark);
        const luminance = (color: string) => {
          const rgb = color.match(/\d+/g)!.slice(0, 3).map((x) => Number(x) / 255)
            .map((x) => x <= .04045 ? x / 12.92 : ((x + .055) / 1.055) ** 2.4);
          return rgb[0]! * .2126 + rgb[1]! * .7152 + rgb[2]! * .0722;
        };
        const values = [luminance(styles.color), luminance(styles.backgroundColor)];
        return (Math.max(...values) + .05) / (Math.min(...values) + .05);
      });
      expect(ratio).toBeGreaterThanOrEqual(4.5);
      if (process.env.WORKSPACE_SEARCH_SCREENSHOTS === '1') {
        await page.screenshot({ path: info.outputPath(`workspace-search-${theme}.png`) });
      }
    }
    const archive = page.getByRole('checkbox', { name: 'Show archived' });
    await expect(page.getByRole('link', { name: /Atlas Retired Role/ })).toHaveCount(0);
    await archive.check();
    await expect(page.getByText('Atlas Retired Routine')).toHaveCount(0);
    const categories = page.getByRole('navigation', { name: 'Search categories' });
    await expect(categories.getByRole('link', { name: 'Routines' })).toHaveCount(0);
    await categories.getByRole('link', { name: 'Roles' }).click();
    await expect(archive).toBeChecked();
    await expect(page).toHaveURL(/type=role&archived=1$/);
    const retiredLink = page.getByRole('link', { name: /Atlas Retired Role/ });
    await expect(retiredLink).toHaveAttribute('href', '/roles/' + retired.id);
    await expect(retiredLink.getByText('Archived', { exact: true })).toBeVisible();
    await retiredLink.click();
    await expect(page).toHaveURL(new RegExp('/roles/' + retired.id));
    await page.goBack();
    await expect(archive).toBeChecked();
    await archive.uncheck();
    await expect(retiredLink).toHaveCount(0);
    await pageLoaded(page);
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth)).toBe(true);
    await page.getByRole('navigation', { name: 'Search categories' }).getByRole('link', { name: 'Agents' }).click();
    await expect(page.getByRole('link', { name: /Atlas Runner/ })).toBeVisible();
    await expect(page.getByRole('link', { name: /Publish Atlas/ })).toHaveCount(0);
    await page.getByRole('link', { name: /Atlas Runner/ }).click();
    await expect(page.getByRole('heading', { name: 'Atlas Runner' })).toBeVisible();
    await page.goBack();
    await expect(page.getByRole('searchbox')).toHaveValue('atlas');

    const fail = (route: import('@playwright/test').Route) => route.fulfill({ status: 503, json: { message: 'Temporary search error' } });
    await page.route('**/api/owner/workspace-search?*', fail);
    await page.reload();
    await expect(page.getByRole('alert')).toContainText('Temporary search error');
    await page.unroute('**/api/owner/workspace-search?*', fail);
    await page.getByRole('button', { name: 'Try again' }).click();
    await expect(page.getByRole('link', { name: /Atlas Runner/ })).toBeVisible();
    await search.fill('no-match');
    await search.press('Enter');
    await expect(page.getByText('Nothing matches “no-match”.')).toBeVisible();
  } finally {
    await server.close();
  }
});

async function verifyShell(page: Page, base: string, phone: boolean) {
  const top = page.getByRole('banner');
  const sidebar = page.locator('nav.sidebar');
  for (const theme of ['light', 'dark']) {
    await page.goto(base);
    await page.evaluate((value) => localStorage.setItem('theme', value), theme);
    await page.reload();
    await expect(page.locator('html')).toHaveAttribute('data-theme', theme);
    await expect(page.locator('main h1')).toBeVisible();
    // Measure Home with its sections loaded, not their loading placeholders.
    await expect(page.locator('.home-skeleton')).toHaveCount(0);
    await pageLoaded(page);
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(phone ? 375 : 1280);
    if (phone) {
      await expect(top).toHaveCount(0);
      await expect(sidebar).toBeHidden();
      const mobileSearch = page.getByRole('link', { name: 'Search', exact: true });
      expect((await mobileSearch.boundingBox())?.height).toBeGreaterThanOrEqual(44);
      await expect(page.locator('nav.tabbar').getByRole('link', { name: 'Inbox', exact: true }).locator('.count')).toHaveText('1');
      await mobileSearch.click();
    } else {
      const groupLinks = sidebar.locator('.sidebar-links').getByRole('link');
      // Four destinations (Home, Inbox, Tasks, Documents; decision 0014), a rule, then Activity and Settings
      // (#365); all fit without scrolling (#369).
      await expect(groupLinks).toHaveCount(6);
      await expect(groupLinks).toHaveText(['Home', 'Inbox', 'Tasks', 'Documents', 'Activity', 'Settings'].map((label) => new RegExp(`^${label}`)));
      for (const link of await groupLinks.all()) {
        await expect(link).toHaveAccessibleName(/\S/);
        await expect(link.locator('svg')).toHaveAttribute('aria-hidden', 'true');
        await expect(link.locator('svg')).toHaveCSS('width', '20px');
      }
      const account = sidebar.getByRole('link', { name: 'Account security for Morgan Chen' });
      await expect(account).toHaveText('MCMorgan ChenOwner');
      await expect(account).toBeInViewport({ ratio: 1 });
      const before = await account.boundingBox();
      await sidebar.locator('.sidebar-links').evaluate((node) => { node.scrollTop = node.scrollHeight; });
      expect(await account.boundingBox()).toEqual(before);
      const bell = top.getByRole('link', { name: 'Inbox', exact: true });
      await expect(bell).toHaveAccessibleDescription('1 pending item');
      await expect(sidebar.getByRole('link', { name: 'Inbox', exact: true }).locator('.count')).toHaveText('1');
      await expect(bell.locator('.count')).toHaveText('1');
      await expect(top.getByRole('link', { name: 'Account security' })).toHaveText('MC');
      await bell.click();
      await expect(page).toHaveURL(/\/inbox$/);
      await top.getByRole('link', { name: 'Search', exact: true }).click();
    }
    await expect(page).toHaveURL(/\/search$/);
    const input = page.getByRole('searchbox', { name: 'Search workspace' });
    if (phone) await expect(input).toHaveCSS('font-size', '16px');
    else {
      await page.goto(base);
      await expect(top.getByRole('link', { name: 'Search', exact: true })).toBeVisible();
      await afterEffects(page);
      await page.keyboard.press('Control+k');
      await expect(page).toHaveURL(/\/search$/);
      await expect(input).toBeVisible();
      // Search focuses its box when it opens, so wait for that and then move focus away: otherwise this passes
      // even if Cmd+K does nothing.
      await expect(input).toBeFocused();
      await input.evaluate((el) => (el as HTMLElement).blur());
      await expect(input).not.toBeFocused();
      await page.keyboard.press('Meta+k');
      await expect(input).toBeFocused();
      await sidebar.getByRole('link', { name: 'Account security for Morgan Chen' }).click();
      await expect(page).toHaveURL(/\/settings\/passkeys$/);
    }
  }
}
