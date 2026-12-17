import { resolve } from 'node:path';
import { expect, test } from './loaded.ts';
import { call, connectAgent, registerOwner, startService } from '../test/helpers/harness.ts';

const WHO = { claimed_role: 'writer', agent: 'ada' };

test('Inbox links other changes to History; Team shows one New role and leaves archived roles out (#473, 0014)', async ({ page, context }, info) => {
  const phone = info.project.name === 'phone';
  await page.setViewportSize(phone ? { width: 375, height: 812 } : { width: 1280, height: 800 });
  const env = await startService({ adminChannel: false, env: { UI_DIR: resolve('dist/ui') } });
  try {
    const owner = (await registerOwner(env)).browser;
    await context.addCookies([...owner.cookies].map(([name, value]) => ({ name, value, url: env.base })));

    await test.step('with no roles, Team offers one New role', async () => {
      await page.goto(`${env.base}/team`);
      const roles = page.getByRole('region', { name: 'Roles' });
      await expect(roles.getByText('No roles yet.')).toBeVisible();
      await expect(roles.getByRole('link', { name: 'New role', exact: true })).toHaveCount(1);
      await expect(roles.getByRole('checkbox', { name: 'Show archived' })).toHaveCount(0);
    });

    await owner.json('/api/owner/roles', { json: { name: 'Writer', slug: 'writer', instruction: 'Write launch copy.' } });
    const old = await owner.json<{ id: string }>('/api/owner/roles', { json: { name: 'Retired', slug: 'retired' } });
    await owner.json('/api/owner/archive', { json: { type: 'role', id: old.id } });
    const { client } = await connectAgent(env, owner, 'Example platform');
    const { connections } = await owner.json<{ connections: { client_id: string; name: string }[] }>('/api/owner/connections');
    const platform = connections.find((c) => c.name === 'Example platform')!.client_id;
    await owner.json(`/api/owner/connections/${encodeURIComponent(platform)}/roles`, { json: { roles: ['writer'], confirm: true } });
    const ada = await owner.json<{ id: string }>('/api/owner/agents', { json: { name: 'Ada', platform, roles: ['writer'] } });
    // Ada changes a project below: only the owner or the orchestrator may (#565).
    await owner.json(`/api/owner/agents/${ada.id}/orchestrator`, { json: { orchestrator: true } });

    await test.step('an archived role is not listed and there is no Show archived; it still opens by its address (0014)', async () => {
      await page.goto(`${env.base}/team`);
      const roles = page.getByRole('region', { name: 'Roles' });
      await expect(roles.getByRole('link', { name: /Writer/ })).toBeVisible();
      await expect(roles.getByRole('link', { name: /Retired/ })).toHaveCount(0);
      await expect(roles.getByRole('checkbox', { name: 'Show archived' })).toHaveCount(0);
      await page.goto(`${env.base}/roles/retired`);
      await expect(page.getByRole('heading', { name: 'Retired', exact: true, level: 1 })).toBeVisible();
    });

    await test.step('other changes to a document and a project link to their History', async () => {
      const doc = await call<{ id: string; rev: number }>(client, 'save_document', { title: 'Style guide', body: 'Short sentences.', ...WHO });
      await call(client, 'save_document', { id: doc.id, rev: doc.rev, body: 'Short sentences. Active voice.', ...WHO });
      const project = await call<{ id: string; rev: number }>(client, 'save_project', { name: 'Atlas', slug: 'atlas', description: 'Launch.', ...WHO });
      await call(client, 'save_project', { id: project.id, rev: project.rev, description: 'Launch in spring.', ...WHO });
      await page.goto(`${env.base}/inbox`);
      const other = page.locator('#changes');
      await other.getByRole('button', { name: /other changes? by agents/ }).click();
      await expect(other.getByRole('link', { name: 'See what changed' }).first()).toBeVisible();
      const hrefs = await other.getByRole('link', { name: 'See what changed' }).evaluateAll((els) => els.map((el) => el.getAttribute('href')));
      expect(hrefs).toContain(`/history/document/${doc.id}`);
      expect(hrefs).toContain(`/history/project/${project.id}`);
      await other.getByRole('link', { name: 'See what changed' }).first().click();
      await expect(page).toHaveURL(/\/history\/(document|project)\//);
    });
    await client.close();
  } finally {
    await env.close();
  }
});
