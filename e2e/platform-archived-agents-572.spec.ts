import { mkdirSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { expect, test, type Page, pageLoaded } from './loaded.ts';
import { run } from '../src/db/db.ts';
import { connectAgent, registerOwner, startService } from '../test/helpers/harness.ts';

/** Optional screenshots for review: set SCREENSHOT_DIR to a folder outside the repository. */
const SHOTS = process.env.SCREENSHOT_DIR;

async function shot(page: Page, name: string) {
  if (!SHOTS) return;
  mkdirSync(SHOTS, { recursive: true });
  const { width, height } = page.viewportSize()!;
  for (const theme of ['light', 'dark'] as const) {
    await page.evaluate((mode) => document.documentElement.setAttribute('data-theme', mode), theme);
    await page.screenshot({ path: join(SHOTS, `572-${name}-${width}x${height}-${theme}.png`), fullPage: false });
  }
}

test('Platforms keeps archived agents out of the main lists, in a collapsed block with their actions (#572)', async ({ context, page }, info) => {
  const phone = info.project.name === 'phone';
  await page.setViewportSize(phone ? { width: 375, height: 812 } : { width: 1280, height: 800 });
  page.on('dialog', (dialog) => void dialog.accept());
  const env = await startService({ adminChannel: false, env: { UI_DIR: resolve('dist/ui') } });
  try {
    const { browser } = await registerOwner(env);
    await context.addCookies([...browser.cookies].map(([name, value]) => ({ name, value, url: env.base })));
    const create = <T = any>(route: string, json: unknown) => browser.json<T>('/api/owner/' + route, { json });
    await (await connectAgent(env, browser, 'Example platform')).client.close();
    const { connections } = await browser.json<{ connections: { client_id: string }[] }>('/api/owner/connections');
    const platform = connections[0]!.client_id;
    const agent = (name: string) => create<{ id: string }>('agents', { name, platform, roles: [] });
    await agent('Ada');
    const bea = await agent('Bea');
    const zed = await agent('Zed');
    const dee = await agent('Dee');
    const eve = await agent('Eve');
    for (const a of [bea, zed, eve]) await create(`agents/${encodeURIComponent(a.id)}/archive`, {});
    // Two agents imported without a platform: Dee active, Eve archived.
    for (const a of [dee, eve]) run(env.svc.db, 'UPDATE agent SET client_id = NULL WHERE id = ?', a.id);

    await page.goto(`${env.base}/settings/platforms`);
    const card = page.locator('.list li').filter({ hasText: 'Example platform' }).first().locator('.connection-roles.agents');
    const active = page.getByRole('list', { name: 'Agents on Example platform', exact: true });
    const toggle = card.getByRole('button', { name: /Archived agents/ });
    const archived = page.getByRole('list', { name: 'Archived agents on Example platform', exact: true });

    await test.step('the platform lists only its active agents, with the archived ones collapsed under them', async () => {
      await expect(active.getByRole('link')).toHaveCount(1);
      await expect(active.getByRole('link', { name: 'Ada', exact: true })).toBeVisible();
      await expect(active.getByText('Archived', { exact: true })).toHaveCount(0);
      await expect(active.getByRole('button', { name: /^Restore/ })).toHaveCount(0);
      await expect(toggle).toHaveText(/Archived agents \(2\)/);
      await expect(toggle).toHaveAttribute('aria-expanded', 'false');
      await expect(archived).toHaveCount(0);
      // The block comes after the active list and after "Add an agent".
      const add = (await card.getByRole('button', { name: 'Add an agent' }).boundingBox())!;
      const block = (await toggle.boundingBox())!;
      expect(block.y).toBeGreaterThanOrEqual(add.y + add.height - 1);
      expect(block.height).toBeGreaterThanOrEqual(44);
    });

    await test.step('opening the block shows each archived agent with Restore, Edit and Remove', async () => {
      await toggle.click();
      await expect(toggle).toHaveAttribute('aria-expanded', 'true');
      await expect(archived.getByRole('link')).toHaveCount(2);
      for (const name of ['Bea', 'Zed']) {
        const row = archived.locator('li').filter({ has: page.getByRole('link', { name, exact: true }) });
        await expect(row.getByText('Archived', { exact: true })).toBeVisible();
        await expect(row.getByRole('button', { name: `Restore ${name}` })).toBeVisible();
        await expect(row.getByRole('button', { name: 'Edit' })).toBeVisible();
        await expect(row.getByRole('button', { name: 'Remove' })).toBeVisible();
      }
      await archived.scrollIntoViewIfNeeded();
      await pageLoaded(page);
      expect(await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth)).toBeLessThanOrEqual(1);
      await shot(page, 'platform-archived-open');
    });

    await test.step('an archived agent can be edited inside the block', async () => {
      const row = archived.locator('li').filter({ hasText: '@bea' });
      await row.getByRole('button', { name: 'Edit' }).click();
      const form = card.locator('.agent-form');
      await expect(form.getByRole('heading', { name: 'Edit agent: Bea' })).toBeVisible();
      await form.getByRole('button', { name: 'Cancel' }).click();
      await expect(card.locator('.agent-form')).toHaveCount(0);
    });

    await test.step('restoring moves the agent to the main list', async () => {
      await archived.getByRole('button', { name: 'Restore Zed' }).click();
      await expect(active.getByRole('link', { name: 'Zed', exact: true })).toBeVisible();
      await expect(active.getByRole('link')).toHaveCount(2);
      await expect(toggle).toHaveText(/Archived agents \(1\)/);
      await expect(archived.getByRole('link', { name: 'Zed', exact: true })).toHaveCount(0);
    });

    await test.step('the card of agents without a platform keeps its archived agent apart the same way', async () => {
      const unattached = page.locator('.card').filter({ has: page.getByRole('heading', { name: 'Agents without a platform' }) });
      const list = unattached.getByRole('list', { name: 'Agents without a platform', exact: true });
      await expect(list.getByRole('link')).toHaveCount(1);
      await expect(list.getByRole('link', { name: 'Dee', exact: true })).toBeVisible();
      const more = unattached.getByRole('button', { name: /Archived agents \(1\)/ });
      await expect(more).toHaveAttribute('aria-expanded', 'false');
      await expect(unattached.getByRole('link', { name: 'Eve', exact: true })).toHaveCount(0);
      await more.click();
      const hidden = unattached.getByRole('list', { name: 'Archived agents without a platform', exact: true });
      await expect(hidden.getByRole('link', { name: 'Eve', exact: true })).toBeVisible();
      await expect(hidden.getByLabel('Platform for Eve')).toBeVisible();
      await unattached.scrollIntoViewIfNeeded();
      await shot(page, 'unattached-archived-open');
    });

    await pageLoaded(page);
    expect(await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth)).toBeLessThanOrEqual(1);
    if (phone) {
      const tab = (await page.locator('.tabbar').boundingBox())!;
      expect(Math.abs(tab.y + tab.height - 812)).toBeLessThanOrEqual(1);
    }
  } finally {
    await env.close();
  }
});
