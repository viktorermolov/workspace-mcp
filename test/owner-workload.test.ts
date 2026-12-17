import assert from 'node:assert/strict';
import { test } from 'node:test';
import { call, connectAgent, registerOwner, startService } from './helpers/harness.ts';

test('owner workload counts exact status and actual task ownership, independently of previews', async (t) => {
  const env = await startService({ adminChannel: false });
  t.after(() => env.close());
  const endpoint = '/api/owner/workload';
  assert.equal((await fetch(env.base + endpoint)).status, 401);
  const { browser } = await registerOwner(env);
  const create = (route: string, json: unknown) => browser.json('/api/owner/' + route, { json });
  assert.deepEqual(await browser.json(endpoint), { agents: {}, roles: {} });

  const dev = await create('roles', { name: 'Development', slug: 'development' });
  const ops = await create('roles', { name: 'Operations', slug: 'operations' });
  const { client } = await connectAgent(env, browser, 'Example platform');
  t.after(() => client.close());
  const { connections } = await browser.json('/api/owner/connections');
  const platform = connections[0].client_id;
  await create(`connections/${encodeURIComponent(platform)}/roles`, { roles: [dev.id, ops.id], confirm: true });
  const ada = await create('agents', { name: 'Ada', platform, roles: [dev.id, ops.id] });
  const bea = await create('agents', { name: 'Bea', platform, roles: [dev.id] });
  const task = (title: string, role: string, for_agent: string, status = 'open') => create('tasks', { title, role, for_agent, status });

  // The detail preview limits the results to 50, but the count cannot truncate.
  for (let i = 0; i < 51; i++) await task(`Open for Ada ${i + 1}`, dev.id, ada.slug);
  const taken = await task('Anyone before claim', dev.id, '*');
  await call(client, 'claim_task', { id: taken.id, agent: bea.slug, claimed_role: dev.slug });
  const assignedAndClaimed = await task('Claimed by its addressee', dev.id, ada.slug);
  await call(client, 'claim_task', { id: assignedAndClaimed.id, agent: ada.slug, claimed_role: dev.slug });
  await task('Assigned to Ada without a claimant', ops.id, ada.slug, 'in_progress');
  await task('Still available to anyone', dev.id, '*');
  for (const status of ['blocked', 'in_review', 'done', 'cancelled']) {
    await create('tasks', { title: status, role: dev.id, for_agent: ada.slug, status, ...(status === 'blocked' ? { blocking_reason: 'Waiting' } : {}), ...(status === 'done' ? { result: 'Done.' } : {}) });
  }
  const archived = await task('Archived open work', dev.id, ada.slug);
  await create('archive', { type: 'task', id: archived.id });

  assert.equal((await browser.json(`/api/owner/agents/${ada.slug}`)).tasks_for_agent.length, 50);
  assert.deepEqual(await browser.json(endpoint), {
    roles: { [dev.id]: { open: 52, in_progress: 2 }, [ops.id]: { open: 0, in_progress: 1 } },
    agents: {
      [ada.id]: { open: 51, in_progress: 2, capacity: 3, status: 'partially_busy', load_pct: 67 },
      [bea.id]: { open: 0, in_progress: 1, capacity: 3, status: 'partially_busy', load_pct: 33 },
    },
  });
});
