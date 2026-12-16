import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';
import { get } from '../src/db/db.ts';
import { call, connectAgent, registerOwner, startService, type Browser, type TestEnv } from './helpers/harness.ts';

type Agent = { id: string; slug: string; rev: number; archived: boolean; roles: { slug: string }[] };
type Platform = { client_id: string; name: string; sole_agent: number };
describe('owner compensation for coordinator receipts', () => {
  let env: TestEnv;
  let owner: Browser;
  let manager: Awaited<ReturnType<typeof connectAgent>>['client'];
  let content: typeof manager;
  let platform: string;
  let ada: Agent;
  const args = (value: Record<string, unknown>) => ({ ...value, claimed_role: 'coordinator', agent: 'manager' });
  const latest = (action: string) => get<{ id: number }>(env.svc.db, 'SELECT id FROM event WHERE action = ? ORDER BY id DESC', action)!.id;
  const current = () => get<{ name: string; sole_agent: number }>(env.svc.db, 'SELECT name, sole_agent FROM connection WHERE client_id = ?', platform)!;
  const agent = (id: string) => owner.json<Agent>(`/api/owner/agents/${id}`);
  const rollback = (id: number) => owner.fetch(`/api/owner/log/${id}/rollback`, { method: 'POST' });
  const ok = async (id: number) => {
    const r = await rollback(id);
    assert.equal(r.status, 200, await r.text());
    assert.ok(get(env.svc.db, "SELECT 1 FROM event WHERE actor_kind = 'owner' AND json_extract(data, '$.reverts_event_id') = ?", id));
  };

  before(async () => {
    env = await startService();
    owner = (await registerOwner(env)).browser;
    await owner.json('/api/owner/roles', { json: { name: 'Coordinator', edit_any: true } });
    await owner.json('/api/owner/roles', { json: { name: 'Editor' } });
    await owner.json('/api/owner/roles', { json: { name: 'Writer' } });
    manager = (await connectAgent(env, owner, 'Management')).client;
    content = (await connectAgent(env, owner, 'Editorial')).client;
    const { connections } = await owner.json<{ connections: Platform[] }>('/api/owner/connections');
    const controller = connections.find((p) => p.name === 'Management')!.client_id;
    platform = connections.find((p) => p.name === 'Editorial')!.client_id;
    for (const [id, roles] of [[controller, ['coordinator']], [platform, ['editor', 'writer']]] as const) {
      await owner.json(`/api/owner/connections/${encodeURIComponent(id)}/roles`, { json: { roles, confirm: true } });
    }
    const managerAgent = await owner.json<Agent>('/api/owner/agents', { json: { name: 'Manager', platform: controller, roles: ['coordinator'] } });
    // The coordinator is the orchestrator the owner marks (decision 0014); its edit_any role grants nothing by itself.
    await owner.json(`/api/owner/agents/${encodeURIComponent(managerAgent.id)}/orchestrator`, { json: { orchestrator: true } });
    ada = await owner.json<Agent>('/api/owner/agents', { json: { name: 'Ada', platform, roles: ['editor', 'writer'] } });
  });
  after(async () => {
    await manager?.close();
    await content?.close();
    await env?.close();
  });

  it('compensates names, routing and explicit sole switches only for the owner', async () => {
    await call(manager, 'save_platform', args({ id: platform, name: 'Renamed editorial' }));
    const renamed = latest('connection.renamed');
    await assert.rejects(call(manager, 'rollback_event', args({ event_id: renamed })), /only the owner/);
    assert.equal(current().name, 'Renamed editorial');
    await ok(renamed);
    assert.equal(current().name, 'Editorial');
    assert.equal((await rollback(renamed)).status, 409);

    await call(manager, 'set_role_routing', args({ id: 'editor', routes_tasks: true }));
    await ok(latest('role.privilege_updated'));
    assert.equal(get<{ routes_tasks: number }>(env.svc.db, "SELECT routes_tasks FROM role WHERE slug = 'editor'")!.routes_tasks, 0);

    await call(manager, 'save_platform', args({ id: platform, sole_agent: true }));
    await call(manager, 'save_platform', args({ id: platform, sole_agent: false }));
    await ok(latest('connection.sole_agent_updated'));
    assert.equal(current().sole_agent, 1);
  });

  it('restores changed platform membership and agent grants without undoing later edits', async () => {
    await call(manager, 'set_platform_roles', args({ platform, remove: ['writer'] }));
    const previous = latest('connection.roles_confirmed');
    assert.deepEqual((await agent(ada.id)).roles.map((r) => r.slug), ['editor']);
    await ok(previous);
    assert.deepEqual((await agent(ada.id)).roles.map((r) => r.slug), ['editor', 'writer']);

    await call(manager, 'set_platform_roles', args({ platform, remove: ['writer'] }));
    const stale = latest('connection.roles_confirmed');
    const currentAgent = await agent(ada.id);
    await call(manager, 'save_agent', args({ id: ada.id, rev: currentAgent.rev, name: 'Ada later' }));
    assert.equal((await rollback(stale)).status, 409);
    assert.deepEqual((await agent(ada.id)).roles.map((r) => r.slug), ['editor']);
    await ok(latest('agent.updated'));
    assert.equal(get<{ name: string }>(env.svc.db, 'SELECT name FROM agent WHERE id = ?', ada.id)!.name, 'Ada');
  });

  it('archives a newly created agent and restores the recorded implicit identity in the same transaction', async () => {
    assert.equal(current().sole_agent, 1);
    const second = await call<Agent>(manager, 'save_agent', args({
      name: 'Bert', platform, roles: ['editor'], idempotency_key: 'audit-coordinator-fixture-bert',
    }));
    assert.equal(current().sole_agent, 0);
    const receipt = latest('agent.created');
    const third = await owner.json<Agent>('/api/owner/agents', { json: { name: 'Cara', platform, roles: ['editor'] } });
    assert.equal((await rollback(receipt)).status, 409);
    assert.equal((await agent(second.id)).archived, false, 'the failed compensation cannot partly archive the agent');
    assert.equal(current().sole_agent, 0);
    assert.equal((await owner.fetch(`/api/owner/agents/${third.id}`, { method: 'DELETE' })).status, 200);
    await ok(receipt);
    assert.equal((await agent(second.id)).archived, true);
    assert.equal(current().sole_agent, 1);
    const resolved = await call<{ instructions: { agent: { slug: string } } }>(content, 'start', { role: 'editor' });
    assert.equal(resolved.instructions.agent.slug, ada.slug);

    await call(manager, 'archive_agent', args({ id: ada.id }));
    assert.equal(current().sole_agent, 0);
    await ok(latest('agent.archived'));
    assert.equal((await agent(ada.id)).archived, false);
    assert.equal(current().sole_agent, 1);
  });
});
