import { expect, test } from '@playwright/test';
import { resolve } from 'node:path';
import { connectAgent, registerOwner, startService } from '../test/helpers/harness.ts';

test('the owner sets, sees and clears role bindings', async ({ page, context }) => {
  const server = await startService({ adminChannel: false, env: { UI_DIR: resolve('dist/ui') } });
  try {
    const owner = (await registerOwner(server)).browser;
    await owner.json('/api/owner/projects', { json: { name: 'Atlas' } });
    await owner.json('/api/owner/roles', { json: { name: 'Editor' } });
    const { client } = await connectAgent(server, owner, 'Dedicated');
    await client.close();
    const { connections } = await owner.json<{ connections: { client_id: string; name: string }[] }>('/api/owner/connections');
    const platform = connections.find((c) => c.name === 'Dedicated')!.client_id;
    await owner.json(`/api/owner/connections/${encodeURIComponent(platform)}/roles`, { json: { roles: ['editor'], confirm: true } });
    await owner.json('/api/owner/agents', { json: { name: 'Ada', platform, roles: ['editor'] } });
    await owner.json(`/api/owner/connections/${encodeURIComponent(platform)}/sole-agent`, { json: { sole_agent: true } });

    await context.addCookies([...owner.cookies].map(([name, value]) => ({ name, value, url: server.base })));
    await page.goto(`${server.base}/roles/editor?edit=1`);
    const project = page.getByLabel('Associated project');
    const agent = page.getByLabel('Exclusive agent');
    const save = page.getByRole('button', { name: 'Save', exact: true });
    await project.selectOption('atlas');
    await agent.selectOption('ada');
    await save.click();
    await expect(save).toBeEnabled();
    await page.getByRole('button', { name: 'Done editing' }).click();
    await expect(page.getByRole('link', { name: 'Atlas' })).toHaveAttribute('href', '/projects/atlas');
    await expect(page.getByText(/Exclusive agent:/)).toContainText('Ada');
    await page.goto(`${server.base}/roles/editor?edit=1`);
    await expect(project).toHaveValue('atlas');
    await expect(agent).toHaveValue('ada');
    await agent.selectOption('');
    await save.click();
    await expect(save).toBeEnabled();
    await page.getByRole('button', { name: 'Done editing' }).click();
    await expect(page.getByText(/Exclusive agent:/)).toHaveCount(0);
    await page.goto(`${server.base}/roles/editor?edit=1`);
    await expect(agent).toHaveValue('');
    await expect(project).toHaveValue('atlas');
    expect(await page.evaluate(() => document.documentElement.scrollWidth - innerWidth)).toBeLessThanOrEqual(1);
  } finally {
    await server.close();
  }
});
