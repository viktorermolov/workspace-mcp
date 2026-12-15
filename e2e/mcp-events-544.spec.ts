import { expect, test, type Page, pageLoaded } from './loaded.ts';
import { randomBytes } from 'node:crypto';
import { mkdirSync } from 'node:fs';
import { join, resolve } from 'node:path';
import * as z from 'zod';
import { call, connectAgent, registerOwner, startService } from '../test/helpers/harness.ts';

const noSideScroll = async (page: Page) => {
  await pageLoaded(page);
  expect(await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth)).toBeLessThanOrEqual(1);
};

/** Viewport captures at the current size in both themes; CI sets SCREENSHOT_DIR outside the repository. */
async function capture(page: Page, name: string) {
  const shots = process.env.SCREENSHOT_DIR;
  if (!shots) return;
  mkdirSync(shots, { recursive: true });
  for (const theme of ['light', 'dark'] as const) {
    await page.evaluate((mode) => document.documentElement.setAttribute('data-theme', mode), theme);
    await page.screenshot({ path: join(shots, `544-${name}-${page.viewportSize()!.width}-${theme}.png`), fullPage: false });
  }
  await page.evaluate(() => document.documentElement.removeAttribute('data-theme'));
}

test('Webhooks: MCP Events subscriptions and readers are listed, and the owner can switch one off (#544)', async ({ page, context }, info) => {
  const phone = info.project.name === 'phone';
  await page.setViewportSize(phone ? { width: 375, height: 812 } : { width: 1280, height: 800 });
  const env = await startService({ adminChannel: false, env: { UI_DIR: resolve('dist/ui') } });
  env.svc.webhooks.sendEvent = async (_url, _headers, body) => ({ status: 200, snippet: JSON.stringify({ challenge: (JSON.parse(body) as { challenge: string }).challenge }) });
  try {
    const owner = (await registerOwner(env)).browser;
    await context.addCookies([...owner.cookies].map(([name, value]) => ({ name, value, url: env.base })));
    await owner.json('/api/owner/roles', { json: { name: 'Builder', slug: 'builder', instruction: 'Build things.' } });
    const { client } = await connectAgent(env, owner, 'ChatGPT');
    try {
      const { connections } = await owner.json<{ connections: { client_id: string; name: string }[] }>('/api/owner/connections');
      const platform = connections.find((c) => c.name === 'ChatGPT')!.client_id;
      await owner.json(`/api/owner/connections/${encodeURIComponent(platform)}/roles`, { json: { roles: ['builder'], confirm: true } });
      await owner.json('/api/owner/agents', { json: { name: 'Ada', platform, roles: ['builder'] } });
      await owner.json('/api/owner/webhooks', { json: { role: 'builder', url: 'https://hooks.example.org/builder', events: ['task.assigned'] } });
      const req = (method: string, params: Record<string, unknown>) => client.request({ method, params } as never, z.looseObject({}) as never) as Promise<Record<string, any>>;
      for (const name of ['task.assigned', 'task.commented']) {
        await req('events/subscribe', { name, arguments: { for_agent: 'ada' }, delivery: { mode: 'webhook', url: 'https://chatgpt.example.com/hooks/mcp-events', secret: `whsec_${randomBytes(32).toString('base64')}` } });
      }
      await req('events/poll', { name: 'task.assigned', arguments: { for_agent: 'ada' }, cursor: null });
      await call(client, 'save_task', { title: 'Seen by poll', role: 'builder', for_agent: 'ada', claimed_role: 'builder', agent: 'ada' }).catch(() => undefined);
      await req('events/poll', { name: 'task.updated', arguments: { for_agent: 'ada' }, cursor: null });

      await page.goto(`${env.base}/webhooks`);
      await expect(page.getByText('The workspace speaks the MCP Events extension')).toBeVisible();
      const readers = page.locator('table.diag');
      await expect(readers.getByRole('row').filter({ hasText: 'task.assigned' })).toContainText('poll');
      await expect(readers.getByRole('row').filter({ hasText: 'task.updated' })).toContainText('Ada'.toLowerCase());
      const list = page.locator('ul.list');
      await expect(list.getByText('MCP Events', { exact: true })).toHaveCount(2);
      await expect(list.getByText('@builder', { exact: true })).toBeVisible();
      await noSideScroll(page);
      await capture(page, 'webhooks-events');

      const sub = list.locator('li').filter({ hasText: 'task.commented' });
      await expect(sub.getByRole('button', { name: 'Edit' })).toHaveCount(0);
      await sub.getByRole('button', { name: 'Details' }).click();
      await expect(sub.getByRole('button', { name: 'Show signing secret' })).toHaveCount(0);
      await noSideScroll(page);
      await capture(page, 'subscription-details');
      await sub.getByRole('button', { name: 'Switch off' }).click();
      await expect(sub.getByText('off', { exact: true })).toBeVisible();
      await sub.getByRole('button', { name: 'Switch on' }).waitFor();
    } finally {
      await client.close();
    }
  } finally {
    await env.close();
  }
});
