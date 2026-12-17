import fs from 'node:fs';
import path from 'node:path';
import { expect, test, type Page } from './loaded.ts';
import { call, connectAgent, registerOwner, startService } from '../test/helpers/harness.ts';

/** Optional screenshots for review: set SCREENSHOT_DIR to a folder outside the repository. */
const SHOTS = process.env.SCREENSHOT_DIR;

async function shot(page: Page, name: string) {
  if (!SHOTS) return;
  fs.mkdirSync(SHOTS, { recursive: true });
  for (const theme of ['light', 'dark'] as const) {
    await page.evaluate((value) => {
      localStorage.setItem('theme', value);
      document.documentElement.setAttribute('data-theme', value);
    }, theme);
    await page.screenshot({ path: path.join(SHOTS, `${name}-${page.viewportSize()!.width}-${theme}.png`), fullPage: false });
  }
}

test("Platforms: an agent's short name changes and the rename keeps the history, in either role-check mode (#457, decision 0014)", async ({ context, page }, info) => {
  const phone = info.project.name === 'phone';
  await page.setViewportSize(phone ? { width: 375, height: 812 } : { width: 1280, height: 800 });
  const env = await startService({ adminChannel: false, env: { UI_DIR: path.resolve('dist/ui') } });
  try {
    const { browser } = await registerOwner(env);
    await context.addCookies([...browser.cookies].map(([name, value]) => ({ name, value, url: env.base })));
    const create = (route: string, json: unknown) => browser.json('/api/owner/' + route, { json });
    const developer = await create('roles', { name: 'Developer', slug: 'developer' });
    const { client } = await connectAgent(env, browser, 'Example platform');
    try {
      const { connections } = await browser.json('/api/owner/connections');
      const platformId = connections[0].client_id;
      await create(`connections/${encodeURIComponent(platformId)}/roles`, { roles: [developer.id], confirm: true });
      await create('agents', { name: 'Duet', platform: platformId, roles: [developer.id] });
      await call(client, 'save_task', { title: 'Written by Duet', claimed_role: 'developer', agent: 'duet' });

      await page.goto(`${env.base}/settings/platforms`);
      const platform = page.locator('.list li').filter({ hasText: 'Example platform' }).first();
      const agents = platform.locator('.connection-roles.agents');

      await test.step('the short name is a field in warning mode and the rename keeps the history', async () => {
        await agents.locator('li').filter({ hasText: '@duet' }).first().getByRole('button', { name: 'Edit' }).click();
        const form = agents.locator('.agent-form');
        const field = form.getByLabel('Short name');
        await expect(field).toHaveValue('duet');
        await field.fill('duette');
        await form.scrollIntoViewIfNeeded();
        await shot(page, '457-agent-short-name-field');
        await form.getByRole('button', { name: 'Save changes' }).click();
        const row = agents.locator('li').filter({ hasText: '@duette' }).first();
        await expect(row).toBeVisible();
        await row.getByRole('button', { name: 'Edit' }).click();
        await expect(agents.locator('.agent-form').getByText('Former short names: @duet.')).toBeVisible();
        await agents.locator('.agent-form').scrollIntoViewIfNeeded();
        await shot(page, '457-agent-former-short-name');
        await agents.locator('.agent-form').getByRole('button', { name: 'Cancel' }).click();
        const view = await browser.json('/api/owner/agents/duet');
        expect(view.slug).toBe('duette');
        const activity = await browser.json('/api/owner/agents/duette/activity');
        expect(activity.items.length).toBeGreaterThan(0);
      });

      await test.step('a stored enforce mode no longer locks the short name (decision 0014)', async () => {
        await browser.json('/api/owner/settings/role-enforcement', { json: { mode: 'enforce', override: true } });
        await page.goto(`${env.base}/settings/platforms`);
        const row = agents.locator('li').filter({ hasText: '@duette' }).first();
        await row.getByRole('button', { name: 'Edit' }).click();
        const form = agents.locator('.agent-form');
        await expect(form.getByLabel('Short name')).toHaveValue('duette');
        await expect(form.getByText('It is locked while role checks are enforced')).toHaveCount(0);
        await form.getByLabel('Short name').fill('duo');
        await form.getByRole('button', { name: 'Save changes' }).click();
        await expect(agents.locator('li').filter({ hasText: '@duo' }).first()).toBeVisible();
        expect((await browser.json('/api/owner/agents/duo')).slug).toBe('duo');
      });
    } finally {
      await client.close();
    }
  } finally {
    await env.close();
  }
});
