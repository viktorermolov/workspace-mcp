import { expect, test } from '@playwright/test';
import { resolve } from 'node:path';
import { connectAgent, registerOwner, startService } from '../test/helpers/harness.ts';

test('workspace search: shell entry, keyboard, grouped results, filters, links and retry', async ({ page, context }, info) => {
  const server = await startService({ adminChannel: false, env: { UI_DIR: resolve('dist/ui') } });
  try {
    const owner = (await registerOwner(server)).browser;
    const create = (kind: string, json: Record<string, unknown>) => owner.json<{ id: string }>('/api/owner/' + kind, { json });
    const role = await create('roles', { name: 'Atlas Editor' });
    const task = await create('tasks', { title: 'Publish Atlas' });
    const doc = await create('documents', { title: 'Launch guide', body: 'The Atlas rollout is due [Friday]. <b>Literal</b>.' });
    await connectAgent(server, owner, 'Synthetic platform');
    const { connections } = await owner.json<{ connections: { client_id: string }[] }>('/api/owner/connections');
    const agent = await create('agents', { name: 'Atlas Runner', platform: connections[0]!.client_id });
    await context.addCookies([...owner.cookies].map(([name, value]) => ({ name, value, url: server.base })));

    await page.goto(server.base + '/');
    await expect(page.getByRole('heading', { name: 'Overview', exact: true })).toBeVisible();
    if (info.project.name === 'phone') await page.getByRole('link', { name: 'Search', exact: true }).click();
    else await page.keyboard.press('Control+k');
    const search = page.getByRole('searchbox', { name: 'Search workspace' });
    await expect(search).toBeFocused();
    await expect(page.getByText('Enter a word or number to search.')).toBeVisible();

    await search.fill('atlas');
    await search.press('Enter');
    for (const [title, href] of [
      ['Publish Atlas', '/tasks/' + task.id], ['Launch guide', '/read/document/' + doc.id],
      ['Atlas Editor', '/roles/' + role.id], ['Atlas Runner', '/agents/' + agent.id],
    ]) {
      await expect(page.getByRole('link', { name: new RegExp(title) })).toHaveAttribute('href', href);
    }
    const docResult = page.getByRole('link', { name: /Launch guide/ });
    await expect(docResult).toContainText('The Atlas rollout is due [Friday]. <b>Literal</b>.');
    await expect(docResult.locator('b')).toHaveCount(0);
    await expect(page.getByRole('link', { name: /Atlas Editor/ })).toContainText('atlas-editor');
    await expect(page.getByRole('link', { name: /Atlas Editor/ })).not.toContainText('[atlas]');
    await expect(page).toHaveURL(/\/search\?q=atlas$/);
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth)).toBe(true);
    if (process.env.WORKSPACE_SEARCH_SCREENSHOTS === '1') await page.screenshot({ path: info.outputPath('workspace-search.png'), fullPage: false });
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
    await expect(page.getByText('No results found.')).toBeVisible();
  } finally {
    await server.close();
  }
});
