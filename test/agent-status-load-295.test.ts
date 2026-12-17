import assert from 'node:assert/strict';
import { test } from 'node:test';
import { get } from '../src/db/db.ts';
import { call, connectAgent, registerOwner, startService } from './helpers/harness.ts';

test('agent capacity, busy status and load % on owner API and MCP (#295)', async (t) => {
  const env = await startService({ adminChannel: false });
  t.after(() => env.close());
  const { browser } = await registerOwner(env);
  const create = (route: string, json: unknown) => browser.json('/api/owner/' + route, { json });
  const role = await create('roles', { name: 'Development', slug: 'development' });
  await create(`roles/${encodeURIComponent(role.id)}/edit-any`, { edit_any: true });
  const { client } = await connectAgent(env, browser, 'Example platform');
  t.after(() => client.close());
  const { connections } = await browser.json('/api/owner/connections');
  const platform = connections[0].client_id;
  await create(`connections/${encodeURIComponent(platform)}/roles`, { roles: [role.id], confirm: true });

  const ada = await create('agents', { name: 'Ada', platform, roles: [role.id], capacity: 2 });
  assert.equal(ada.capacity, 2);
  // Decision 0014: managing agents over MCP is the orchestrator's, the agent the owner marks.
  const marked = await create(`agents/${encodeURIComponent(ada.id)}/orchestrator`, { orchestrator: true });
  assert.equal(marked.orchestrator, true);
  const bea = await create('agents', { name: 'Bea', platform, roles: [role.id] });
  assert.equal(bea.capacity, 3);

  assert.equal(get<{ name: string }>(env.svc.db, 'SELECT name FROM app_migration WHERE id = 29')!.name, 'agent-capacity');

  let workload = await browser.json('/api/owner/workload');
  assert.deepEqual(workload.agents[ada.id], {
    open: 0, in_progress: 0, capacity: 2, status: 'active', load_pct: 0,
  });
  assert.deepEqual(workload.agents[bea.id], {
    open: 0, in_progress: 0, capacity: 3, status: 'active', load_pct: 0,
  });

  await create('tasks', { title: 'Open for Ada', role: role.id, for_agent: ada.slug });
  const taken = await create('tasks', { title: 'Taken by Bea', role: role.id, for_agent: '*' });
  await call(client, 'claim_task', { id: taken.id, agent: bea.slug, claimed_role: role.slug });
  await create('tasks', { title: 'Also taken by Bea', role: role.id, for_agent: bea.slug, status: 'in_progress' });

  workload = await browser.json('/api/owner/workload');
  assert.deepEqual(workload.agents[ada.id], {
    open: 1, in_progress: 0, capacity: 2, status: 'active', load_pct: 0,
  });
  assert.deepEqual(workload.agents[bea.id], {
    open: 0, in_progress: 2, capacity: 3, status: 'partially_busy', load_pct: 67,
  });

  const detail = await browser.json(`/api/owner/agents/${bea.slug}`);
  assert.equal(detail.capacity, 3);

  const updated = await create('agents', { id: bea.id, rev: bea.rev, capacity: 4 });
  assert.equal(updated.capacity, 4);
  assert.equal(updated.rev, bea.rev + 1);
  workload = await browser.json('/api/owner/workload');
  assert.deepEqual(workload.agents[bea.id], {
    open: 0, in_progress: 2, capacity: 4, status: 'partially_busy', load_pct: 50,
  });

  await assert.rejects(() => create('agents', { id: updated.id, rev: updated.rev, capacity: 0 }), /capacity must be an integer/);

  const mcpGet = await call(client, 'get', { type: 'agent', id: bea.slug });
  assert.equal(mcpGet.capacity, 4);
  assert.equal(mcpGet.status, 'partially_busy');
  assert.equal(mcpGet.load_pct, 50);
  assert.equal(mcpGet.open, 0);
  assert.equal(mcpGet.in_progress, 2);

  const summary = await call(client, 'summary', {});
  assert.deepEqual(summary.workload.agents[bea.slug], {
    open: 0, in_progress: 2, capacity: 4, status: 'partially_busy', load_pct: 50,
  });
  assert.deepEqual(summary.workload.agents[ada.slug], {
    open: 1, in_progress: 0, capacity: 2, status: 'active', load_pct: 0,
  });

  const saved = await call(client, 'save_agent', {
    id: ada.id,
    rev: marked.rev,
    capacity: 5,
    agent: ada.slug,
    claimed_role: role.slug,
  });
  assert.equal(saved.capacity, 5);
  workload = await browser.json('/api/owner/workload');
  assert.equal(workload.agents[ada.id].capacity, 5);
});
