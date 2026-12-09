import fs from 'node:fs';
import path from 'node:path';
import { expect, test, type Page } from '@playwright/test';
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

test('Platforms: unsaved role ticks are shown, archived roles do not block saves, and a removed agent comes back under its short name (#451, #452, #453)', async ({ context, page }, info) => {
  const phone = info.project.name === 'phone';
  await page.setViewportSize(phone ? { width: 375, height: 812 } : { width: 1280, height: 800 });
  page.on('dialog', (dialog) => void dialog.accept());
  const env = await startService({ adminChannel: false, env: { UI_DIR: path.resolve('dist/ui') } });
  try {
    const { browser } = await registerOwner(env);
    await context.addCookies([...browser.cookies].map(([name, value]) => ({ name, value, url: env.base })));
    const create = (route: string, json: unknown) => browser.json('/api/owner/' + route, { json });
    const developer = await create('roles', { name: 'Developer', slug: 'developer' });
    const retired = await create('roles', { name: 'Retired', slug: 'retired' });
    await create('roles', { name: 'Coordinator', slug: 'coordinator' });
    const { client } = await connectAgent(env, browser, 'Example platform');
    try {
      const { connections } = await browser.json('/api/owner/connections');
      const platformId = connections[0].client_id;
      await create(`connections/${encodeURIComponent(platformId)}/roles`, { roles: [developer.id, retired.id], confirm: true });
      const duet = await create('agents', { name: 'Duet', platform: platformId, roles: [developer.id, retired.id] });
      await create('agents', { name: 'Zed', platform: platformId, roles: [developer.id] });
      await call(client, 'save_task', { title: 'Written by Duet', claimed_role: 'developer', agent: 'duet' });
      await create(`agents/${encodeURIComponent(duet.id)}/archive`, {});
      await create('archive', { type: 'role', id: retired.id });
      await create(`agents/${encodeURIComponent(duet.id)}/restore`, {});

      await page.goto(`${env.base}/settings/platforms`);
      const platform = page.locator('.list li').filter({ hasText: 'Example platform' }).first();
      const platformRoles = platform.locator('.connection-roles:not(.agents)');
      const agents = platform.locator('.connection-roles.agents');

      await test.step('a tick in the platform list is marked as not saved, also in the agent form (#452)', async () => {
        await expect(platformRoles.getByText('archived: grants nothing')).toBeVisible();
        await expect(platformRoles.getByText('Everything ticked here is saved.')).toBeVisible();
        await expect(platformRoles.getByRole('button', { name: 'Save and confirm this list' })).toBeDisabled();
        await platformRoles.getByLabel(/Coordinator/).check();
        const unsaved = platformRoles.locator('.connection-roles-unsaved');
        await expect(unsaved).toContainText('Not saved yet: adds Coordinator');
        await agents.getByRole('button', { name: 'Add an agent' }).click();
        const form = agents.locator('.agent-form');
        await expect(form.getByRole('heading', { name: 'Add an agent on Example platform' })).toBeVisible();
        await expect(form.getByText('Ticked for this platform above but not saved yet: Coordinator')).toBeVisible();
        await expect(form.getByLabel(/Coordinator/)).toHaveCount(0);
        await unsaved.scrollIntoViewIfNeeded();
        await shot(page, 'platform-roles-unsaved');
        await form.getByRole('button', { name: 'Cancel' }).click();
        await platformRoles.getByRole('button', { name: 'Save and confirm this list' }).click();
        await expect(unsaved).toHaveCount(0);
        await expect(platformRoles.getByText('Everything ticked here is saved.')).toBeVisible();
        await expect(platform.getByRole('alert')).toHaveCount(0);
      });

      await test.step('the restored agent keeps its archived role, takes the new one and saves (#451)', async () => {
        const row = agents.locator('li').filter({ hasText: '@duet' }).first();
        await row.getByRole('button', { name: 'Edit' }).click();
        const form = agents.locator('.agent-form');
        await expect(form.getByRole('heading', { name: 'Edit agent: Duet' })).toBeVisible();
        await expect(form.getByLabel(/Retired/)).toBeChecked();
        await expect(form.getByText('archived: grants nothing')).toBeVisible();
        await form.getByLabel(/Coordinator/).check();
        await form.getByLabel('Capacity').fill('25');
        await form.getByRole('button', { name: 'Save changes' }).scrollIntoViewIfNeeded();
        await shot(page, 'agent-edit-archived-role');
        await form.getByRole('button', { name: 'Save changes' }).click();
        await expect(agents.locator('.agent-form')).toHaveCount(0);
        await expect(agents.locator('li').filter({ hasText: '@duet' }).first()).toContainText('Coordinator');
      });

      await test.step('a deleted agent is added again under its own short name (#453)', async () => {
        await agents.locator('li').filter({ hasText: '@duet' }).first().getByRole('button', { name: 'Remove' }).click();
        await expect(agents.locator('li').filter({ hasText: '@duet' })).toHaveCount(0);
        await agents.getByRole('button', { name: 'Add an agent' }).click();
        const form = agents.locator('.agent-form');
        await form.getByLabel('Agent name').fill('Duet');
        const reuse = form.getByLabel('Give it the short name duet again');
        await expect(reuse).toBeVisible();
        await expect(reuse).not.toBeChecked();
        await reuse.check();
        await form.getByLabel(/Developer/).check();
        await reuse.scrollIntoViewIfNeeded();
        await shot(page, 'agent-add-reuse-short-name');
        await form.getByRole('button', { name: 'Add agent' }).click();
        await expect(agents.locator('li').filter({ hasText: '@duet' }).first()).toBeVisible();
        await expect(agents.locator('li').filter({ hasText: '@duet-2' })).toHaveCount(0);
      });

      await test.step('adding an agent under an archived agent\'s short name offers to restore it (#453)', async () => {
        const zed = (await browser.json('/api/owner/agents')).agents.find((a: { slug: string }) => a.slug === 'zed');
        await create(`agents/${encodeURIComponent(zed.id)}/archive`, {});
        await page.reload();
        await agents.getByRole('button', { name: 'Add an agent' }).click();
        const form = agents.locator('.agent-form');
        await form.getByLabel('Agent name').fill('Zed');
        const restore = form.getByRole('button', { name: 'Restore Zed' });
        await expect(restore).toBeVisible();
        await restore.click();
        await expect(agents.locator('.agent-form')).toHaveCount(0);
        const row = agents.locator('li').filter({ hasText: '@zed' }).first();
        await expect(row).toBeVisible();
        await expect(row.getByText('Archived', { exact: true })).toHaveCount(0);
      });

      expect(await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth)).toBeLessThanOrEqual(1);
      if (phone) {
        const tab = (await page.locator('.tabbar').boundingBox())!;
        expect(Math.abs(tab.y + tab.height - 812)).toBeLessThanOrEqual(1);
      }
    } finally {
      await client.close();
    }
  } finally {
    await env.close();
  }
});
