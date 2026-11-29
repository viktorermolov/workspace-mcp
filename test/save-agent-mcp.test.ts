import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';
import { all, get } from '../src/db/db.ts';
import { roleCandidateAgents } from '../src/domain/access.ts';
import { call, connectAgent, registerOwner, startService, ToolError, type Browser, type TestEnv } from './helpers/harness.ts';

const err = (e: unknown) => JSON.parse((e as ToolError).message) as { error: string; message: string };

const confirmRoles = (owner: Browser, clientId: string, roles: string[]) =>
  owner.json(`/api/owner/connections/${encodeURIComponent(clientId)}/roles`, { json: { roles, confirm: true } });

interface AgentView {
  id: string;
  slug: string;
  name: string;
  rev: number;
  archived?: boolean;
  platform: { id: string; name: string; active: boolean } | null;
  roles: { id: string; slug: string; name: string }[];
  unchanged?: boolean;
}

function rowOf(db: Parameters<typeof get>[0], slug: string) {
  return get<{ id: string; slug: string; name: string; rev: number; client_id: string | null; archived_at: string | null; updated_at: string }>(
    db,
    'SELECT id, slug, name, rev, client_id, archived_at, updated_at FROM agent WHERE slug = ?',
    slug,
  )!;
}

function roleSlugs(db: Parameters<typeof all>[0], agentId: string) {
  return all<{ slug: string }>(db, 'SELECT r.slug FROM agent_role ar JOIN role r ON r.id = ar.role_id WHERE ar.agent_id = ? ORDER BY r.slug', agentId).map((r) => r.slug);
}

function eventsFor(db: Parameters<typeof all>[0], entityId: string) {
  return all<{ action: string; summary: string; claimed_role: string | null; connection_id: string | null; agent: string | null; data: string }>(
    db,
    "SELECT action, summary, claimed_role, connection_id, agent, data FROM event WHERE entity_type = 'agent' AND entity_id = ? ORDER BY id",
    entityId,
  );
}

function parseData(raw: string) {
  return JSON.parse(raw) as { before?: Record<string, unknown>; after?: Record<string, unknown>; changed?: string[]; slug?: string; [k: string]: unknown };
}

function assertNoSecrets(data: unknown, path = 'data'): void {
  if (data && typeof data === 'object') {
    for (const [k, v] of Object.entries(data as Record<string, unknown>)) {
      assert.doesNotMatch(k, /secret|token|password|passkey|SECRET_KEY/i, `unexpected secret-like key at ${path}.${k}`);
      if (typeof v === 'string') assert.doesNotMatch(v, /sk-|ghp_|github_pat_|-----BEGIN/i, `unexpected secret-like value at ${path}.${k}`);
      else assertNoSecrets(v, `${path}.${k}`);
    }
  }
}

describe('save_agent over MCP for the coordinator', () => {
  let env: TestEnv;
  let owner: Browser;
  let grok: Awaited<ReturnType<typeof connectAgent>>['client'];
  let grokId: string;
  let otherId: string;
  let tempId: string;
  let ada: AgentView;

  before(async () => {
    env = await startService();
    owner = (await registerOwner(env)).browser;
    await owner.json('/api/owner/roles', { json: { name: 'Coordinator', slug: 'coordinator' } });
    await owner.json('/api/owner/roles', { json: { name: 'Developer', slug: 'developer' } });
    await owner.json('/api/owner/roles', { json: { name: 'Intern', slug: 'intern' } });
    await owner.json('/api/owner/roles', { json: { name: 'Dispatcher', slug: 'dispatcher' } });
    await owner.json('/api/owner/roles', { json: { name: 'Secret', slug: 'secret' } });
    await owner.json('/api/owner/roles/coordinator/edit-any', { json: { edit_any: true } });
    await owner.json('/api/owner/roles/dispatcher/routes-tasks', { json: { routes_tasks: true } });
    grok = (await connectAgent(env, owner, 'Grok')).client;
    await connectAgent(env, owner, 'Home server');
    await connectAgent(env, owner, 'Temp');
    const list = await owner.json<{ connections: { client_id: string; name: string }[] }>('/api/owner/connections');
    grokId = list.connections.find((c) => c.name === 'Grok')!.client_id;
    otherId = list.connections.find((c) => c.name === 'Home server')!.client_id;
    tempId = list.connections.find((c) => c.name === 'Temp')!.client_id;
    await confirmRoles(owner, grokId, ['coordinator', 'developer', 'intern', 'dispatcher']);
    await confirmRoles(owner, otherId, ['developer', 'intern']);
    await confirmRoles(owner, tempId, ['developer']);
    ada = await owner.json<AgentView>('/api/owner/agents', { json: { name: 'Ada', platform: grokId, roles: ['coordinator'] } });
    await owner.json('/api/owner/settings/role-enforcement', { json: { mode: 'enforce', override: true } });
  });

  after(async () => {
    await grok.close();
    await env.close();
  });

  const asCoord = (extra: Record<string, unknown> = {}) => ({ claimed_role: 'coordinator', agent: 'ada', ...extra });

  it('the coordinator creates an agent idempotently, and it is visible in start and the dashboard', async () => {
    const created = await call<AgentView>(grok, 'save_agent', asCoord({ name: 'Cora', platform: grokId, roles: ['developer'], idempotency_key: 'create-cora-1' }));
    assert.equal(created.slug, 'cora');
    assert.equal(created.name, 'Cora');
    assert.equal(created.platform?.id, grokId);
    assert.equal(created.archived, false);
    assert.deepEqual(created.roles.map((r) => r.slug), ['developer']);
    const again = await call<AgentView>(grok, 'save_agent', asCoord({ name: 'Cora renamed', platform: grokId, roles: ['intern'], idempotency_key: 'create-cora-1' }));
    assert.equal(again.id, created.id);
    assert.equal(again.name, 'Cora');
    assert.equal(get<{ n: number }>(env.svc.db, "SELECT count(*) AS n FROM agent WHERE slug = 'cora'")!.n, 1);
    const start = await call<{ data: { agents: { slug: string; name: string; platform: string; roles: string[] }[] } }>(grok, 'start', { agent: 'ada', role: 'coordinator' });
    const listed = start.data.agents.find((a) => a.slug === 'cora');
    assert.deepEqual(listed, { slug: 'cora', name: 'Cora', platform: 'Grok', roles: ['developer'] });
    const dash = await owner.json<{ agents: AgentView[] }>('/api/owner/agents');
    assert.ok(dash.agents.some((a) => a.slug === 'cora' && a.name === 'Cora'));
  });

  it('create without idempotency_key is invalid and writes no row; a new key creates another agent', async () => {
    const before = get<{ n: number }>(env.svc.db, 'SELECT count(*) AS n FROM agent')!.n;
    await assert.rejects(call(grok, 'save_agent', asCoord({ name: 'Lost', platform: grokId })), (e) => err(e).error === 'invalid' && /idempotency_key is required/.test(err(e).message));
    assert.equal(get<{ n: number }>(env.svc.db, 'SELECT count(*) AS n FROM agent')!.n, before);
    const other = await call<AgentView>(grok, 'save_agent', asCoord({ name: 'Nia', platform: grokId, roles: ['intern'], idempotency_key: 'create-nia-1' }));
    assert.equal(other.slug, 'nia');
  });

  it('updates name and platform, assigns and removes roles with a full list, and refuses a stale rev or a slug change', async () => {
    const cora = (await owner.json<{ agents: AgentView[] }>('/api/owner/agents')).agents.find((a) => a.slug === 'cora')!;
    const stale = rowOf(env.svc.db, 'cora');
    await assert.rejects(
      call(grok, 'save_agent', asCoord({ id: cora.id, rev: cora.rev + 9, name: 'Nope' })),
      (e) => err(e).error === 'conflict',
    );
    assert.deepEqual(rowOf(env.svc.db, 'cora'), stale);
    await assert.rejects(
      call(grok, 'save_agent', asCoord({ id: cora.id, rev: cora.rev, slug: 'cora-2' })),
      (e) => err(e).error === 'invalid' && /slug cannot be changed/.test(err(e).message),
    );
    assert.deepEqual(rowOf(env.svc.db, 'cora'), stale);
    const named = await call<AgentView>(grok, 'save_agent', asCoord({ id: cora.id, rev: cora.rev, name: 'Cora L.', platform: otherId, roles: ['developer', 'intern'] }));
    assert.equal(named.name, 'Cora L.');
    assert.equal(named.platform?.id, otherId);
    assert.deepEqual(named.roles.map((r) => r.slug).sort(), ['developer', 'intern']);
    assert.equal(named.rev, cora.rev + 1);
    const trimmed = await call<AgentView>(grok, 'save_agent', asCoord({ id: named.id, rev: named.rev, roles: ['intern'] }));
    assert.deepEqual(trimmed.roles.map((r) => r.slug), ['intern']);
    assert.equal(trimmed.rev, named.rev + 1);
  });

  it('archives and restores: hidden from start and routing while archived, visible in the dashboard, slug kept', async () => {
    const cora = (await owner.json<{ agents: AgentView[] }>('/api/owner/agents')).agents.find((a) => a.slug === 'cora')!;
    const internId = get<{ id: string }>(env.svc.db, "SELECT id FROM role WHERE slug = 'intern'")!.id;
    assert.ok(roleCandidateAgents(env.svc.db, internId).some((a) => a.slug === 'cora'));
    const archived = await call<AgentView>(grok, 'archive_agent', asCoord({ id: cora.id }));
    assert.equal(archived.archived, true);
    assert.equal(archived.slug, 'cora');
    assert.ok(archived.rev > cora.rev);
    const start = await call<{ data: { agents: { slug: string }[] } }>(grok, 'start', { agent: 'ada', role: 'coordinator' });
    assert.ok(!start.data.agents.some((a) => a.slug === 'cora'));
    const dash = await owner.json<{ agents: AgentView[] }>('/api/owner/agents');
    assert.equal(dash.agents.find((a) => a.slug === 'cora')!.archived, true);
    assert.ok(!roleCandidateAgents(env.svc.db, internId).some((a) => a.slug === 'cora'));
    await assert.rejects(call(grok, 'save_task', asCoord({ title: 'For Cora', role: 'intern', for_agent: 'cora' })), (e) => err(e).error === 'invalid' && /archived/.test(err(e).message));
    const again = await call<AgentView & { unchanged?: boolean }>(grok, 'archive_agent', asCoord({ id: 'cora' }));
    assert.equal(again.unchanged, true);
    const restored = await call<AgentView>(grok, 'restore_agent', asCoord({ id: 'cora' }));
    assert.equal(restored.archived, false);
    const start2 = await call<{ data: { agents: { slug: string }[] } }>(grok, 'start', { agent: 'ada', role: 'coordinator' });
    assert.ok(start2.data.agents.some((a) => a.slug === 'cora'));
    assert.ok(roleCandidateAgents(env.svc.db, internId).some((a) => a.slug === 'cora'));
  });

  it('a non-coordinator is forbidden, and the row is unchanged', async () => {
    const beforeCount = get<{ n: number }>(env.svc.db, 'SELECT count(*) AS n FROM agent')!.n;
    const adaBefore = rowOf(env.svc.db, 'ada');
    const adaRoles = roleSlugs(env.svc.db, adaBefore.id);
    await assert.rejects(
      call(grok, 'save_agent', { name: 'Sneaky', platform: grokId, claimed_role: 'developer', idempotency_key: 'sneaky-1' }),
      (e) => err(e).error === 'forbidden' && /edit any item/.test(err(e).message),
    );
    await assert.rejects(call(grok, 'archive_agent', { id: 'ada', claimed_role: 'developer' }), (e) => err(e).error === 'forbidden');
    await assert.rejects(call(grok, 'restore_agent', { id: 'ada', claimed_role: 'developer' }), (e) => err(e).error === 'forbidden');
    assert.equal(get<{ n: number }>(env.svc.db, 'SELECT count(*) AS n FROM agent')!.n, beforeCount);
    assert.deepEqual(rowOf(env.svc.db, 'ada'), adaBefore);
    assert.deepEqual(roleSlugs(env.svc.db, adaBefore.id), adaRoles);
  });

  it('assigning or removing a privileged role is forbidden; an unconfirmed role is invalid; a revoked platform is refused', async () => {
    const cora = (await owner.json<{ agents: AgentView[] }>('/api/owner/agents')).agents.find((a) => a.slug === 'cora')!;
    const before = rowOf(env.svc.db, 'cora');
    const beforeRoles = roleSlugs(env.svc.db, cora.id);
    await assert.rejects(
      call(grok, 'save_agent', asCoord({ id: cora.id, rev: cora.rev, roles: ['intern', 'coordinator'] })),
      (e) => err(e).error === 'forbidden' && /edit_any or routes_tasks/.test(err(e).message),
    );
    await assert.rejects(
      call(grok, 'save_agent', asCoord({ id: cora.id, rev: cora.rev, roles: ['intern', 'dispatcher'] })),
      (e) => err(e).error === 'forbidden' && /edit_any or routes_tasks/.test(err(e).message),
    );
    assert.deepEqual(rowOf(env.svc.db, 'cora'), before);
    assert.deepEqual(roleSlugs(env.svc.db, cora.id), beforeRoles);
    // Keeping a privileged role the agent already holds, and adding an ordinary one, is allowed.
    const widened = await call<AgentView>(grok, 'save_agent', asCoord({ id: ada.id, rev: ada.rev, roles: ['coordinator', 'developer'] }));
    assert.deepEqual(widened.roles.map((r) => r.slug).sort(), ['coordinator', 'developer']);
    ada = widened;
    await assert.rejects(
      call(grok, 'save_agent', asCoord({ id: ada.id, rev: ada.rev, roles: ['developer'] })),
      (e) => err(e).error === 'forbidden' && /edit_any or routes_tasks/.test(err(e).message),
    );
    assert.deepEqual(roleSlugs(env.svc.db, ada.id).sort(), ['coordinator', 'developer']);
    const cora2 = (await owner.json<{ agents: AgentView[] }>('/api/owner/agents')).agents.find((a) => a.slug === 'cora')!;
    const before2 = rowOf(env.svc.db, 'cora');
    await assert.rejects(
      call(grok, 'save_agent', asCoord({ id: cora2.id, rev: cora2.rev, roles: ['intern', 'secret'] })),
      (e) => err(e).error === 'invalid' && /not confirmed for the platform/.test(err(e).message),
    );
    assert.deepEqual(rowOf(env.svc.db, 'cora'), before2);
    await owner.json(`/api/owner/connections/${encodeURIComponent(tempId)}/revoke`, { json: {} });
    const beforeCount = get<{ n: number }>(env.svc.db, 'SELECT count(*) AS n FROM agent')!.n;
    await assert.rejects(
      call(grok, 'save_agent', asCoord({ name: 'Late', platform: tempId, idempotency_key: 'late-1' })),
      (e) => err(e).error === 'invalid' && /revoked/.test(err(e).message),
    );
    assert.equal(get<{ n: number }>(env.svc.db, 'SELECT count(*) AS n FROM agent')!.n, beforeCount);
  });

  it('there is no MCP delete tool, and the owner dashboard can still delete and can still assign a privileged role', async () => {
    const names = (await grok.listTools()).tools.map((t) => t.name);
    assert.ok(!names.includes('delete_agent') && !names.includes('purge_agent') && !names.some((t) => /^delete/.test(t) && /agent/.test(t)));
    const nia = (await owner.json<{ agents: AgentView[] }>('/api/owner/agents')).agents.find((a) => a.slug === 'nia')!;
    const privileged = await owner.json<AgentView>('/api/owner/agents', { json: { id: nia.id, rev: nia.rev, roles: ['coordinator'] } });
    assert.ok(privileged.roles.some((r) => r.slug === 'coordinator'));
    const gone = await owner.json<{ deleted: boolean }>(`/api/owner/agents/${nia.id}`, { method: 'DELETE' });
    assert.equal(gone.deleted, true);
    assert.equal(get<{ n: number }>(env.svc.db, "SELECT count(*) AS n FROM agent WHERE slug = 'nia'")!.n, 0);
  });

  it('every mutation writes an event with before/after and no secrets', async () => {
    const cora = (await owner.json<{ agents: AgentView[] }>('/api/owner/agents')).agents.find((a) => a.slug === 'cora')!;
    const evs = eventsFor(env.svc.db, cora.id);
    const actions = evs.map((e) => e.action);
    assert.ok(actions.includes('agent.created'));
    assert.ok(actions.includes('agent.updated'));
    assert.ok(actions.includes('agent.archived'));
    assert.ok(actions.includes('agent.restored'));
    for (const e of evs) {
      const data = parseData(e.data);
      assertNoSecrets(data);
      assert.ok(data.before && data.after, e.action);
      assert.ok('name' in data.before && 'platform' in data.before && 'roles' in data.before && 'state' in data.before, e.action);
      assert.ok('name' in data.after && 'platform' in data.after && 'roles' in data.after && 'state' in data.after, e.action);
      if (e.action === 'agent.created') {
        assert.equal(data.before.state, 'none');
        assert.equal(data.after.state, 'active');
        assert.equal(e.claimed_role, 'coordinator');
        assert.equal(e.agent, 'ada');
        assert.equal(e.connection_id, grokId);
      }
      if (e.action === 'agent.archived') {
        assert.equal(data.before.state, 'active');
        assert.equal(data.after.state, 'archived');
      }
      if (e.action === 'agent.restored') {
        assert.equal(data.before.state, 'archived');
        assert.equal(data.after.state, 'active');
      }
    }
  });
});
