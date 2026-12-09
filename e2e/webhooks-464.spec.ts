import fs from 'node:fs';
import path from 'node:path';
import { expect, test, type Page } from '@playwright/test';
import { connectAgent, registerOwner, startService } from '../test/helpers/harness.ts';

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

test('the owner points a webhook at an agent and sees each webhook\'s target (#464)', async ({ context, page }, info) => {
  const phone = info.project.name === 'phone';
  await page.setViewportSize(phone ? { width: 375, height: 812 } : { width: 1280, height: 800 });
  const env = await startService({ adminChannel: false, env: { UI_DIR: path.resolve('dist/ui') } });
  try {
    const { browser } = await registerOwner(env);
    await context.addCookies([...browser.cookies].map(([name, value]) => ({ name, value, url: env.base })));
    const create = (route: string, json: unknown) => browser.json('/api/owner/' + route, { json });
    const builder = await create('roles', { name: 'Builder', slug: 'builder', instruction: 'Build things.' });
    const { client } = await connectAgent(env, browser, 'Example platform');
    try {
      const { connections } = await browser.json('/api/owner/connections');
      const platform = connections[0].client_id;
      await create(`connections/${encodeURIComponent(platform)}/roles`, { roles: [builder.id], confirm: true });
      await create('agents', { name: 'Ada', platform, roles: [builder.id] });
      await create('webhooks', { role: 'builder', url: 'https://hooks.example.org/builder', events: ['task.assigned'] });

      await page.goto(`${env.base}/webhooks`);
      await page.getByRole('button', { name: 'New webhook' }).click();
      await page.getByLabel('Target').selectOption('agent');
      await expect(page.getByLabel('Role')).toHaveCount(0);
      await page.getByLabel('Agent').selectOption('ada');
      await page.getByLabel('URL').fill('https://hooks.example.org/ada');
      await expect(page.getByText('Tasks addressed to the agent, and every role it holds at the time.')).toBeVisible();
      expect(await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth)).toBeLessThanOrEqual(1);
      await shot(page, 'webhook-form-agent');
      await page.getByRole('button', { name: 'Create webhook' }).click();

      const list = page.locator('ul.list');
      await expect(list.getByText('agent Ada', { exact: true })).toBeVisible();
      await expect(list.getByText('@builder', { exact: true })).toBeVisible();
      expect(await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth)).toBeLessThanOrEqual(1);
      await shot(page, 'webhooks-targets');

      // Editing keeps the agent target.
      await list.locator('li').filter({ hasText: 'agent Ada' }).getByRole('button', { name: 'Edit' }).click();
      await expect(page.getByLabel('Target')).toHaveValue('agent');
      await expect(page.getByLabel('Agent')).toHaveValue('ada');
      await page.getByRole('button', { name: 'Cancel' }).click();

      const { webhooks } = await browser.json('/api/owner/webhooks');
      expect(webhooks.map((h: { target: string; agent: string | null; role: string | null }) => [h.target, h.agent ?? h.role]).sort()).toEqual([
        ['agent', 'ada'],
        ['role', 'builder'],
      ]);
    } finally {
      await client.close();
    }
  } finally {
    await env.close();
  }
});
