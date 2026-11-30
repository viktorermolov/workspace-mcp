import { expect, test } from '@playwright/test';
import { resolve } from 'node:path';
import { call, connectAgent, registerOwner, startService } from '../test/helpers/harness.ts';

test('the workspace owner and the owner role have separate Map arrows', async ({ page, context }) => {
  const env = await startService({ adminChannel: false, env: { UI_DIR: resolve('dist/ui') } });
  try {
    const { browser } = await registerOwner(env);
    await browser.json('/api/owner/roles', { json: { name: 'Review', slug: 'review' } });
    await browser.json('/api/owner/roles', { json: { name: 'Project owner', slug: 'owner' } });
    const task = await browser.json<{ id: string }>('/api/owner/tasks', { json: { title: 'Review task', role: 'review' } });
    await browser.json(`/api/owner/tasks/${task.id}/comment`, { json: { body: 'Account owner comment' } });
    const { client } = await connectAgent(env, browser, 'Project workspace');
    try {
      await call(client, 'comment_task', { id: task.id, body: 'Project owner comment', claimed_role: 'owner' });
    } finally {
      await client.close();
    }

    await context.addCookies([...browser.cookies].map(([name, value]) => ({ name, value, url: env.base })));
    await page.goto(`${env.base}/map`);
    const owner = page.locator('.graph-card[data-slug="@owner"]');
    const role = page.locator('.graph-card[data-slug="owner"]');
    await expect(owner).toHaveText('Workspace owner');
    await expect(role).toHaveAttribute('href', '/roles/owner');
    const arcs = page.locator('path.recorded[data-to="review"]');
    const fromOwner = arcs.and(page.locator('[data-from="@owner"]'));
    const fromRole = arcs.and(page.locator('[data-from="owner"]'));
    await expect(fromOwner).toHaveCount(1);
    await expect(fromRole).toHaveCount(1);
    expect(await fromOwner.getAttribute('d')).not.toEqual(await fromRole.getAttribute('d'));
    expect(await page.evaluate(() => document.documentElement.scrollWidth - innerWidth)).toBeLessThanOrEqual(1);
  } finally {
    await env.close();
  }
});
