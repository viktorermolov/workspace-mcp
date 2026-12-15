import { expect, test, type Locator, type Page, pageLoaded } from './loaded.ts';
import { mkdirSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { connectAgent, registerOwner, startService } from '../test/helpers/harness.ts';

const noSideScroll = async (page: Page) => {
  await pageLoaded(page);
  expect(await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth)).toBeLessThanOrEqual(1);
};

/** Viewport captures at the current size in both themes; CI sets SCREENSHOT_DIR outside the repository. */
async function capture(page: Page, name: string, scrollTo?: Locator) {
  const shots = process.env.SCREENSHOT_DIR;
  if (!shots) return;
  mkdirSync(shots, { recursive: true });
  if (scrollTo) await scrollTo.scrollIntoViewIfNeeded();
  for (const theme of ['light', 'dark'] as const) {
    await page.evaluate((mode) => document.documentElement.setAttribute('data-theme', mode), theme);
    await page.screenshot({ path: join(shots, `290-${name}-${page.viewportSize()!.width}-${theme}.png`), fullPage: false });
  }
  await page.evaluate(() => document.documentElement.removeAttribute('data-theme'));
}

test('Search: six groups in order, Projects and Routines, "Show archived" with Archived and Personal tags (#290)', async ({ page, context }, info) => {
  const phone = info.project.name === 'phone';
  await page.setViewportSize(phone ? { width: 375, height: 812 } : { width: 1280, height: 800 });
  const env = await startService({ adminChannel: false, env: { UI_DIR: resolve('dist/ui') } });
  try {
    const owner = (await registerOwner(env)).browser;
    const create = (kind: string, json: Record<string, unknown>) => owner.json<{ id: string }>('/api/owner/' + kind, { json });
    const archive = (type: string, id: string) => owner.json('/api/owner/archive', { json: { type, id } });

    // A synthetic workspace: a work project and a personal one, with active and archived items of every kind.
    const role = await create('roles', { name: 'Orbit Keeper', slug: 'orbit-keeper' });
    const oldRole = await create('roles', { name: 'Orbit Retired Role', slug: 'orbit-retired' });
    const work = await create('projects', { name: 'Orbit Launch', slug: 'orbit-launch' });
    const oldProject = await create('projects', { name: 'Orbit Old Project', slug: 'orbit-old' });
    const home = await create('projects', { name: 'Orbit Home', slug: 'orbit-home', kind: 'personal' });
    const workTask = await create('tasks', { title: 'Fix the orbit page', project: work.id });
    const errand = await create('tasks', { title: 'Orbit errand', project: home.id });
    await create('documents', { title: 'Orbit notes', body: 'Orbit plan.', attach_to: { type: 'project', id: work.id } });
    const draft = await create('documents', { title: 'Orbit draft', body: 'Orbit first draft.', attach_to: { type: 'project', id: home.id } });
    const routine = await create('routines', { name: 'Orbit check', role: role.id, schedule: 'Daily' });
    const oldRoutine = await create('routines', { name: 'Orbit weekly sweep', role: role.id, schedule: 'Weekends' });
    for (const [type, id] of [['role', oldRole.id], ['project', oldProject.id], ['document', draft.id], ['routine', oldRoutine.id]]) {
      await archive(type!, id!);
    }
    await connectAgent(env, owner, 'Synthetic platform');
    const { connections } = await owner.json<{ connections: { client_id: string }[] }>('/api/owner/connections');
    const agent = await create('agents', { name: 'Orbit Runner', platform: connections[0]!.client_id });
    await context.addCookies([...owner.cookies].map(([name, value]) => ({ name, value, url: env.base })));

    const main = page.locator('main');
    const search = page.getByRole('searchbox', { name: 'Search workspace' });
    const showArchived = page.getByRole('checkbox', { name: 'Show archived', exact: true });
    const group = (name: string) => main.getByRole('region', { name, exact: true });
    const row = (name: string, title: string) => group(name).locator('.ui-list-row').filter({ hasText: title });

    await test.step('an empty query says what to do', async () => {
      await page.goto(env.base + '/search');
      await expect(page.getByRole('heading', { name: 'Search', level: 1 })).toBeVisible();
      await expect(search).toHaveAttribute('placeholder', 'Search tasks, projects, documents…');
      await expect(main.getByText('Type to search.', { exact: true })).toBeVisible();
      await expect(showArchived).not.toBeChecked();
      await expect(main.getByText('Include archived')).toHaveCount(0);
      // The category links follow the same order as the groups.
      await expect(main.getByRole('navigation', { name: 'Search categories' }).getByRole('link'))
        .toHaveText(['All', 'Tasks', 'Projects', 'Documents', 'Roles', 'Agents', 'Routines']);
      await noSideScroll(page);
      await capture(page, 'empty');
    });

    await test.step('results come in six groups in the spec order, personal items tagged', async () => {
      await search.fill('orbit');
      await search.press('Enter');
      await expect(page).toHaveURL(/\/search\?q=orbit$/);
      await expect(main.locator('.workspace-search-group h3')).toHaveText(['Tasks', 'Projects', 'Documents', 'Roles', 'Agents', 'Routines']);
      await expect(group('Tasks').locator('.ui-section-count')).toHaveText('2');
      await expect(group('Projects').locator('.ui-section-count')).toHaveText('2');
      await expect(group('Routines').locator('.ui-section-count')).toHaveText('1');

      // Each row opens its own page; Projects and Routines are groups of their own.
      await expect(row('Projects', 'Orbit Launch').getByRole('link')).toHaveAttribute('href', '/projects/' + work.id);
      await expect(row('Projects', 'Orbit Home').getByRole('link')).toHaveAttribute('href', '/projects/' + home.id);
      await expect(row('Routines', 'Orbit check').getByRole('link')).toHaveAttribute('href', '/routines/' + routine.id);
      await expect(row('Agents', 'Orbit Runner').getByRole('link')).toHaveAttribute('href', '/agents/' + agent.id);
      await expect(row('Tasks', 'Fix the orbit page').getByRole('link')).toHaveAttribute('href', '/tasks/' + workTask.id);

      // Personal scope rule: personal items appear in Search with a "Personal" tag; work items carry none.
      await expect(row('Projects', 'Orbit Home').locator('.badge')).toHaveText(['Personal']);
      await expect(row('Tasks', 'Orbit errand').locator('.badge')).toHaveText(['Personal']);
      await expect(row('Projects', 'Orbit Launch').locator('.badge')).toHaveCount(0);
      await expect(row('Tasks', 'Fix the orbit page').locator('.badge')).toHaveCount(0);

      // Archived items stay out until "Show archived" is ticked.
      await expect(main.locator('.badge', { hasText: 'Archived' })).toHaveCount(0);
      for (const title of ['Orbit Old Project', 'Orbit Retired Role', 'Orbit draft', 'Orbit weekly sweep']) {
        await expect(main.getByRole('link', { name: new RegExp(title) })).toHaveCount(0);
      }
      await noSideScroll(page);
      await capture(page, 'results');
      await capture(page, 'results-routines', group('Routines'));
    });

    await test.step('"Show archived" adds archived projects, documents, roles and routines, tagged', async () => {
      await showArchived.check();
      await expect(page).toHaveURL(/\/search\?q=orbit&archived=1$/);
      await expect(showArchived).toBeChecked();
      await expect(group('Projects').locator('.ui-section-count')).toHaveText('3');
      await expect(row('Projects', 'Orbit Old Project').locator('.badge')).toHaveText(['Archived']);
      await expect(row('Projects', 'Orbit Old Project').getByRole('link')).toHaveAttribute('href', '/projects/' + oldProject.id);
      await expect(row('Roles', 'Orbit Retired Role').locator('.badge')).toHaveText(['Archived']);
      await expect(row('Routines', 'Orbit weekly sweep').locator('.badge')).toHaveText(['Archived']);
      // An archived document of a personal project carries both tags, Personal first.
      await expect(row('Documents', 'Orbit draft').locator('.badge')).toHaveText(['Personal', 'Archived']);
      await expect(row('Projects', 'Orbit Launch').locator('.badge')).toHaveCount(0);
      await noSideScroll(page);
      await capture(page, 'archived', group('Documents'));

      // The box keeps its state in a single group and back again.
      await main.getByRole('navigation', { name: 'Search categories' }).getByRole('link', { name: 'Routines', exact: true }).click();
      await expect(page).toHaveURL(/type=routine&archived=1$/);
      await expect(showArchived).toBeChecked();
      await expect(main.locator('.workspace-search-group h3')).toHaveText(['Routines']);
      await expect(group('Routines').locator('.ui-list-row')).toHaveCount(2);
      await page.goBack();
      await expect(showArchived).toBeChecked();
      await showArchived.uncheck();
      await expect(page).toHaveURL(/\/search\?q=orbit$/);
      await expect(main.getByRole('link', { name: /Orbit Old Project/ })).toHaveCount(0);
    });

    await test.step('no results, and a failed search with Try again', async () => {
      await search.fill('zzzqx');
      await search.press('Enter');
      await expect(main.getByText('Nothing matches “zzzqx”.', { exact: true })).toBeVisible();
      await expect(main.locator('.workspace-search-group')).toHaveCount(0);
      await capture(page, 'none');

      const fail = (route: import('@playwright/test').Route) => route.fulfill({ status: 503, json: { message: 'Temporary search error' } });
      await page.route('**/api/owner/workspace-search?*', fail);
      await search.fill('orbit');
      await search.press('Enter');
      await expect(main.getByRole('alert')).toContainText("Couldn't load search results. Temporary search error");
      await page.unroute('**/api/owner/workspace-search?*', fail);
      await main.getByRole('button', { name: 'Try again' }).click();
      await expect(main.locator('.workspace-search-group h3')).toHaveText(['Tasks', 'Projects', 'Documents', 'Roles', 'Agents', 'Routines']);
      await expect(row('Tasks', 'Orbit errand').getByRole('link')).toHaveAttribute('href', '/tasks/' + errand.id);
    });
  } finally {
    await env.close();
  }
});
