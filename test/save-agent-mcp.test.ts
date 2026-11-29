import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';
import { all, get } from '../src/db/db.ts';
import { roleCandidateAgents } from '../src/domain/access.ts';
import { setAgentArchived } from '../src/domain/agents.ts';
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

async function addRoles(owner: Browser) {
  await owner.json('/api/owner/roles', { json: { name: 'Coordinator', slug: 'coordinator' } });
  await owner.json('/api/owner/roles', { json: { name: 'Developer', slug: 'developer' } });
  await owner.json('/api/owner/roles', { json: { name: 'Intern', slug: 'intern' } });
  await owner.json('/api/owner/roles', { json: { name: 'Dispatcher', slug: 'dispatcher' } });
  await owner.json('/api/owner/roles', { json: { name: 'Secret', slug: 'secret' } });
  await owner.json('/api/owner/roles/coordinator/edit-any', { json: { edit_any: true } });
  await owner.json('/api/owner/roles/dispatcher/routes-tasks', { json: { routes_tasks: true } });
}

describe('save_agent over MCP for the coordinator', () => {
  let env: TestEnv;
  let owner: Browser;
  let grok: Awaited<ReturnType<typeof connectAgent>>['client'];
  let grokId: string;
  let otherId: string;
  let ada: AgentView;

  before(async () => {
    env = await startService();
    owner = (await registerOwner(env)).browser;
    await addRoles(owner);
    grok = (await connectAgent(env, owner, 'Grok')).client;
    await connectAgent(env, owner, 'Home server');
    const list = await owner.json<{ connections: { client_id: string; name: string }[] }>('/api/owner/connections');
    grokId = list.connections.find((c) => c.name === 'Grok')!.client_id;
    otherId = list.connections.find((c) => c.name === 'Home server')!.client_id;
    await confirmRoles(owner, grokId, ['coordinator', 'developer', 'intern', 'dispatcher']);
    await confirmRoles(owner, otherId, ['developer', 'intern']);
    ada = await owner.json<AgentView>('/api/owner/agents', { json: { name: 'Ada', platform: grokId, roles: ['coordinator'] } });
    await owner.json('/api/owner/settings/role-enforcement', { json: { mode: 'enforce', override: true } });
  });

  after(async () => {
    await grok.close();
    await env.close();
  });

  const asCoord = (extra: Record<string, unknown> = {}) => ({ claimed_role: 'coordinator', agent: 'ada', ...extra });

  it('discovers platforms and completes the agent lifecycle using MCP reads and writes only', async () => {
    type RegistryAgent = AgentView & {
      tasks_for_agent: unknown[]; tasks_claimed: unknown[]; last_checkpoint: unknown;
      recent: { action: string }[];
    };
    type Platform = { id: string; name: string; revoked: boolean; roles: { id: string; slug: string; name: string }[]; sole_agent: boolean };
    const eventCount = () => get<{ n: number }>(env.svc.db, 'SELECT count(*) AS n FROM event')!.n;
    const before = eventCount();
    const { platforms } = await call<{ platforms: Platform[] }>(grok, 'get', asCoord({ type: 'platform' }));
    const target = platforms.find(p => p.name === 'Home server')!;
    assert.equal(target.id, otherId);
    assert.deepEqual(Object.keys(target).sort(), ['id', 'name', 'revoked', 'roles', 'sole_agent']);
    assert.ok(target.roles.every(role => Object.keys(role).sort().join(',') === 'id,name,slug'));
    assertNoSecrets(platforms);
    assert.equal(target.revoked, false);
    assert.deepEqual(target.roles.map(r => r.slug), ['developer', 'intern']);
    assert.deepEqual(await call(grok, 'get', asCoord({ type: 'platform', id: target.id })), target);
    await assert.rejects(call(grok, 'get', asCoord({ type: 'platform', id: 'unknown' })), e => err(e).error === 'not_found');
    await assert.rejects(call(grok, 'get', { type: 'platform' }), e => err(e).error === 'forbidden');
    await assert.rejects(call(grok, 'get', { type: 'platform', claimed_role: 'developer', id: target.id }), e => err(e).error === 'forbidden');
    assert.equal(eventCount(), before, 'allowed and forbidden platform reads add no events');

    const created = await call<AgentView>(grok, 'save_agent', asCoord({
      name: 'Registry Subject', platform: target.id, roles: [target.roles[0].slug], idempotency_key: 'registry-subject',
    }));
    const afterCreate = eventCount();
    const own = await call<RegistryAgent>(grok, 'get', asCoord({ type: 'agent', id: created.slug }));
    assert.equal(own.id, created.id);
    assert.equal(own.rev, created.rev);
    assert.deepEqual(own.platform, { id: target.id, name: target.name, active: true });
    assert.equal(own.roles.length, 1);
    assert.equal(own.archived, false);
    assert.deepEqual(own.tasks_claimed, []);
    assert.deepEqual(own.tasks_for_agent, []);
    assert.ok(own.recent.every(e => !Object.hasOwn(e, 'data')));
    const matching = await call<{ results: { id: string }[] }>(grok, 'search', { types: ['agent'], role: 'developer' });
    assert.ok(matching.results.some(r => r.id === created.id));
    const ordinary = await call<RegistryAgent>(grok, 'get', { type: 'agent', id: created.id });
    assert.deepEqual(ordinary.platform, { name: target.name, active: true });
    assert.equal(ordinary.last_checkpoint, null);
    assert.deepEqual(ordinary.recent, []);
    await assert.rejects(call(grok, 'get', { type: 'agent', id: 'unknown' }), e => err(e).error === 'not_found');
    assert.equal(eventCount(), afterCreate);
    await call(grok, 'save_agent', asCoord({ id: own.id, rev: own.rev, name: 'Проверка Renamed Registry Subject' }));
    await call(grok, 'archive_agent', asCoord({ id: own.id }));

    const archivedBefore = eventCount();
    const find = (args = {}) => call<{ results: { id: string; type: string; archived: boolean }[] }>(grok, 'search', asCoord({
      types: ['agent'], query: 'Renamed Registry', ...args,
    }));
    assert.deepEqual((await find()).results, []);
    assert.equal((await find({ include_archived: true })).results[0]?.id, own.id);
    assert.equal((await find({ include_archived: true, query: created.slug })).results[0]?.archived, true);
    assert.equal((await find({ include_archived: true, query: 'ПРОВЕРКА' })).results[0]?.archived, true);
    assert.deepEqual((await call<{ results: unknown[] }>(grok, 'search', { types: ['agent'], query: created.slug, include_archived: true })).results, []);
    assert.deepEqual((await call<{ results: unknown[] }>(grok, 'search', { query: created.slug })).results, []);
    await assert.rejects(call(grok, 'get', { type: 'agent', id: created.id }), e => err(e).error === 'not_found');
    assert.equal((await call<RegistryAgent>(grok, 'get', asCoord({ type: 'agent', id: own.id }))).archived, true);
    assert.equal(eventCount(), archivedBefore);
    await call(grok, 'restore_agent', asCoord({ id: own.id }));
    assert.equal((await find()).results[0]?.id, own.id);
  });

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
    const other = await call<AgentView>(grok, 'save_agent', asCoord({ name: 'Keytwo', platform: grokId, roles: ['intern'], idempotency_key: 'create-keytwo-1' }));
    assert.equal(other.slug, 'keytwo');
  });

  it('updates name and platform, assigns and removes roles with a full list, and refuses a stale rev or a slug change', async () => {
    const subject = await owner.json<AgentView>('/api/owner/agents', { json: { name: 'Mira', platform: grokId, roles: ['developer'] } });
    const stale = rowOf(env.svc.db, 'mira');
    await assert.rejects(
      call(grok, 'save_agent', asCoord({ id: subject.id, rev: subject.rev + 9, name: 'Nope' })),
      (e) => err(e).error === 'conflict',
    );
    assert.deepEqual(rowOf(env.svc.db, 'mira'), stale);
    await assert.rejects(
      call(grok, 'save_agent', asCoord({ id: subject.id, rev: subject.rev, slug: 'mira-2' })),
      (e) => err(e).error === 'invalid' && /slug cannot be changed/.test(err(e).message),
    );
    assert.deepEqual(rowOf(env.svc.db, 'mira'), stale);
    const named = await call<AgentView>(grok, 'save_agent', asCoord({ id: subject.id, rev: subject.rev, name: 'Mira L.', platform: otherId, roles: ['developer', 'intern'] }));
    assert.equal(named.name, 'Mira L.');
    assert.equal(named.platform?.id, otherId);
    assert.deepEqual(named.roles.map((r) => r.slug).sort(), ['developer', 'intern']);
    assert.equal(named.rev, subject.rev + 1);
    const trimmed = await call<AgentView>(grok, 'save_agent', asCoord({ id: named.id, rev: named.rev, roles: ['intern'] }));
    assert.deepEqual(trimmed.roles.map((r) => r.slug), ['intern']);
    assert.equal(trimmed.rev, named.rev + 1);
  });

  it('archives and restores: hidden from start and routing while archived, visible in the dashboard, slug kept', async () => {
    const subject = await owner.json<AgentView>('/api/owner/agents', { json: { name: 'Pia', platform: grokId, roles: ['intern'] } });
    const internId = get<{ id: string }>(env.svc.db, "SELECT id FROM role WHERE slug = 'intern'")!.id;
    assert.ok(roleCandidateAgents(env.svc.db, internId).some((a) => a.slug === 'pia'));
    const archived = await call<AgentView>(grok, 'archive_agent', asCoord({ id: subject.id }));
    assert.equal(archived.archived, true);
    assert.equal(archived.slug, 'pia');
    assert.ok(archived.rev > subject.rev);
    const start = await call<{ data: { agents: { slug: string }[] } }>(grok, 'start', { agent: 'ada', role: 'coordinator' });
    assert.ok(!start.data.agents.some((a) => a.slug === 'pia'));
    const dash = await owner.json<{ agents: AgentView[] }>('/api/owner/agents');
    assert.equal(dash.agents.find((a) => a.slug === 'pia')!.archived, true);
    assert.ok(!roleCandidateAgents(env.svc.db, internId).some((a) => a.slug === 'pia'));
    await assert.rejects(call(grok, 'save_task', asCoord({ title: 'For Pia', role: 'intern', for_agent: 'pia' })), (e) => err(e).error === 'invalid' && /archived/.test(err(e).message));
    const again = await call<AgentView & { unchanged?: boolean }>(grok, 'archive_agent', asCoord({ id: 'pia' }));
    assert.equal(again.unchanged, true);
    const restored = await call<AgentView>(grok, 'restore_agent', asCoord({ id: 'pia' }));
    assert.equal(restored.archived, false);
    const start2 = await call<{ data: { agents: { slug: string }[] } }>(grok, 'start', { agent: 'ada', role: 'coordinator' });
    assert.ok(start2.data.agents.some((a) => a.slug === 'pia'));
    assert.ok(roleCandidateAgents(env.svc.db, internId).some((a) => a.slug === 'pia'));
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

  it('assigning or removing a privileged role is forbidden; an unconfirmed role is invalid', async () => {
    const subject = await owner.json<AgentView>('/api/owner/agents', { json: { name: 'Reed', platform: grokId, roles: ['intern'] } });
    const before = rowOf(env.svc.db, 'reed');
    const beforeRoles = roleSlugs(env.svc.db, subject.id);
    await assert.rejects(
      call(grok, 'save_agent', asCoord({ id: subject.id, rev: subject.rev, roles: ['intern', 'coordinator'] })),
      (e) => err(e).error === 'forbidden' && /edit_any or routes_tasks/.test(err(e).message),
    );
    await assert.rejects(
      call(grok, 'save_agent', asCoord({ id: subject.id, rev: subject.rev, roles: ['intern', 'dispatcher'] })),
      (e) => err(e).error === 'forbidden' && /edit_any or routes_tasks/.test(err(e).message),
    );
    assert.deepEqual(rowOf(env.svc.db, 'reed'), before);
    assert.deepEqual(roleSlugs(env.svc.db, subject.id), beforeRoles);
    // Keeping a privileged role the agent already holds, and adding an ordinary one, is allowed.
    const holder = await owner.json<AgentView>('/api/owner/agents', { json: { name: 'Kira', platform: grokId, roles: ['coordinator'] } });
    const widened = await call<AgentView>(grok, 'save_agent', asCoord({ id: holder.id, rev: holder.rev, roles: ['coordinator', 'developer'] }));
    assert.deepEqual(widened.roles.map((r) => r.slug).sort(), ['coordinator', 'developer']);
    await assert.rejects(
      call(grok, 'save_agent', asCoord({ id: holder.id, rev: widened.rev, roles: ['developer'] })),
      (e) => err(e).error === 'forbidden' && /edit_any or routes_tasks/.test(err(e).message),
    );
    assert.deepEqual(roleSlugs(env.svc.db, holder.id).sort(), ['coordinator', 'developer']);
    const before2 = rowOf(env.svc.db, 'reed');
    await assert.rejects(
      call(grok, 'save_agent', asCoord({ id: subject.id, rev: subject.rev, roles: ['intern', 'secret'] })),
      (e) => err(e).error === 'invalid' && /not confirmed for the platform/.test(err(e).message),
    );
    assert.deepEqual(rowOf(env.svc.db, 'reed'), before2);
  });

  it('updates and role changes on a revoked platform are refused; archive of an ordinary agent there remains allowed', async () => {
    // Own platform so this test does not depend on earlier revoke of Temp.
    const platform = (await connectAgent(env, owner, 'Revoked house')).client;
    await platform.close();
    const list = await owner.json<{ connections: { client_id: string; name: string }[] }>('/api/owner/connections');
    const revokedId = list.connections.find((c) => c.name === 'Revoked house')!.client_id;
    await confirmRoles(owner, revokedId, ['developer', 'intern']);
    const subject = await owner.json<AgentView>('/api/owner/agents', { json: { name: 'Veda', platform: revokedId, roles: ['intern'] } });
    await owner.json(`/api/owner/connections/${encodeURIComponent(revokedId)}/revoke`, { json: {} });
    const before = rowOf(env.svc.db, 'veda');
    const beforeRoles = roleSlugs(env.svc.db, subject.id);
    const beforeCount = get<{ n: number }>(env.svc.db, 'SELECT count(*) AS n FROM agent')!.n;
    await assert.rejects(
      call(grok, 'save_agent', asCoord({ name: 'Late', platform: revokedId, idempotency_key: 'late-revoked-1' })),
      (e) => err(e).error === 'invalid' && /revoked/.test(err(e).message),
    );
    assert.equal(get<{ n: number }>(env.svc.db, 'SELECT count(*) AS n FROM agent')!.n, beforeCount);
    await assert.rejects(
      call(grok, 'save_agent', asCoord({ id: subject.id, rev: subject.rev, name: 'Veda renamed' })),
      (e) => err(e).error === 'invalid' && /revoked/.test(err(e).message),
    );
    await assert.rejects(
      call(grok, 'save_agent', asCoord({ id: subject.id, rev: subject.rev, roles: ['developer'] })),
      (e) => err(e).error === 'invalid' && /revoked/.test(err(e).message),
    );
    await assert.rejects(
      call(grok, 'save_agent', asCoord({ id: subject.id, rev: subject.rev, platform: grokId })),
      (e) => err(e).error === 'invalid' && /revoked/.test(err(e).message),
    );
    assert.deepEqual(rowOf(env.svc.db, 'veda'), before);
    assert.deepEqual(roleSlugs(env.svc.db, subject.id), beforeRoles);
    // Archive remains allowed for an ordinary agent on a revoked platform; the owner can still edit it in the dashboard.
    const archived = await call<AgentView>(grok, 'archive_agent', asCoord({ id: subject.id }));
    assert.equal(archived.archived, true);
    const ownerEdit = await owner.json<AgentView>('/api/owner/agents', { json: { id: subject.id, rev: archived.rev, name: 'Veda (owner)' } });
    assert.equal(ownerEdit.name, 'Veda (owner)');
  });

  it('archive and restore of an agent that holds a privileged role are refused, including self and other coordinators', async () => {
    const otherCoord = await owner.json<AgentView>('/api/owner/agents', { json: { name: 'Bea', platform: grokId, roles: ['coordinator'] } });
    const dispatcher = await owner.json<AgentView>('/api/owner/agents', { json: { name: 'Dex', platform: grokId, roles: ['dispatcher'] } });
    const adaBefore = rowOf(env.svc.db, 'ada');
    const beaBefore = rowOf(env.svc.db, 'bea');
    const dexBefore = rowOf(env.svc.db, 'dex');
    await assert.rejects(
      call(grok, 'archive_agent', asCoord({ id: otherCoord.id })),
      (e) => err(e).error === 'forbidden' && /edit_any or routes_tasks/.test(err(e).message),
    );
    await assert.rejects(
      call(grok, 'archive_agent', asCoord({ id: 'ada' })),
      (e) => err(e).error === 'forbidden' && /edit_any or routes_tasks/.test(err(e).message),
    );
    await assert.rejects(
      call(grok, 'archive_agent', asCoord({ id: dispatcher.id })),
      (e) => err(e).error === 'forbidden' && /edit_any or routes_tasks/.test(err(e).message),
    );
    assert.deepEqual(rowOf(env.svc.db, 'ada'), adaBefore);
    assert.deepEqual(rowOf(env.svc.db, 'bea'), beaBefore);
    assert.deepEqual(rowOf(env.svc.db, 'dex'), dexBefore);
    const memberId = get<{ id: string }>(env.svc.db, 'SELECT id FROM member WHERE is_owner = 1')!.id;
    setAgentArchived(env.svc.db, { kind: 'owner', memberId }, otherCoord.id, true);
    assert.ok(rowOf(env.svc.db, 'bea').archived_at);
    const afterOwner = rowOf(env.svc.db, 'bea');
    await assert.rejects(
      call(grok, 'restore_agent', asCoord({ id: otherCoord.id })),
      (e) => err(e).error === 'forbidden' && /edit_any or routes_tasks/.test(err(e).message),
    );
    assert.deepEqual(rowOf(env.svc.db, 'bea'), afterOwner);
  });

  it('there is no MCP delete tool, and the owner dashboard can still delete and can still assign a privileged role', async () => {
    const names = (await grok.listTools()).tools.map((t) => t.name);
    assert.ok(!names.includes('delete_agent') && !names.includes('purge_agent') && !names.some((t) => /^delete/.test(t) && /agent/.test(t)));
    const nia = await owner.json<AgentView>('/api/owner/agents', { json: { name: 'Nia', platform: grokId, roles: ['intern'] } });
    const privileged = await owner.json<AgentView>('/api/owner/agents', { json: { id: nia.id, rev: nia.rev, roles: ['coordinator'] } });
    assert.ok(privileged.roles.some((r) => r.slug === 'coordinator'));
    const gone = await owner.json<{ deleted: boolean }>(`/api/owner/agents/${nia.id}`, { method: 'DELETE' });
    assert.equal(gone.deleted, true);
    assert.equal(get<{ n: number }>(env.svc.db, "SELECT count(*) AS n FROM agent WHERE slug = 'nia'")!.n, 0);
  });

  it('every mutation writes an event with before/after and no secrets', async () => {
    const created = await call<AgentView>(grok, 'save_agent', asCoord({ name: 'Evie', platform: grokId, roles: ['developer'], idempotency_key: 'create-evie-1' }));
    const updated = await call<AgentView>(grok, 'save_agent', asCoord({ id: created.id, rev: created.rev, name: 'Evie L.' }));
    await call<AgentView>(grok, 'archive_agent', asCoord({ id: created.id }));
    await call<AgentView>(grok, 'restore_agent', asCoord({ id: created.id }));
    void updated;
    const evs = eventsFor(env.svc.db, created.id);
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

describe('save_agent coordinator checks in warn mode', () => {
  let env: TestEnv;
  let owner: Browser;
  let grok: Awaited<ReturnType<typeof connectAgent>>['client'];
  let devOnly: Awaited<ReturnType<typeof connectAgent>>['client'];
  let grokId: string;
  let devId: string;
  let target: AgentView;

  before(async () => {
    env = await startService();
    owner = (await registerOwner(env)).browser;
    await addRoles(owner);
    grok = (await connectAgent(env, owner, 'Grok')).client;
    devOnly = (await connectAgent(env, owner, 'Dev box')).client;
    const list = await owner.json<{ connections: { client_id: string; name: string }[] }>('/api/owner/connections');
    grokId = list.connections.find((c) => c.name === 'Grok')!.client_id;
    devId = list.connections.find((c) => c.name === 'Dev box')!.client_id;
    await confirmRoles(owner, grokId, ['coordinator', 'developer', 'intern', 'dispatcher']);
    await confirmRoles(owner, devId, ['developer']);
    await owner.json<AgentView>('/api/owner/agents', { json: { name: 'Ada', platform: grokId, roles: ['coordinator'] } });
    await owner.json<AgentView>('/api/owner/agents', { json: { name: 'Devbot', platform: grokId, roles: ['developer'] } });
    target = await owner.json<AgentView>('/api/owner/agents', { json: { name: 'Target', platform: grokId, roles: ['intern'] } });
    // Warning mode: a spoofed coordinator claim must still be refused.
    await owner.json('/api/owner/settings/role-enforcement', { json: { mode: 'warn', override: true } });
  });

  after(async () => {
    await grok.close();
    await devOnly.close();
    await env.close();
  });

  it('a developer-only connection that claims coordinator is refused for all three tools, and the row is unchanged', async () => {
    const beforeCount = get<{ n: number }>(env.svc.db, 'SELECT count(*) AS n FROM agent')!.n;
    const before = rowOf(env.svc.db, 'target');
    const beforeRoles = roleSlugs(env.svc.db, target.id);
    const spoof = { claimed_role: 'coordinator', agent: 'ada' };
    const eventCount = () => get<{ n: number }>(env.svc.db, 'SELECT count(*) AS n FROM event')!.n;
    const beforeRead = eventCount();
    await assert.rejects(call(devOnly, 'get', { ...spoof, type: 'platform' }), e => err(e).error === 'forbidden');
    await assert.rejects(call(grok, 'get', { claimed_role: 'coordinator', agent: 'devbot', type: 'platform' }), e => err(e).error === 'forbidden');
    assert.equal(eventCount(), beforeRead, 'denied registry reads do not write warn-mode audit events');
    await assert.rejects(
      call(devOnly, 'save_agent', { ...spoof, name: 'Spoofed', platform: grokId, idempotency_key: 'warn-spoof-1' }),
      (e) => err(e).error === 'forbidden',
    );
    await assert.rejects(call(devOnly, 'archive_agent', { ...spoof, id: target.id }), (e) => err(e).error === 'forbidden');
    await assert.rejects(call(devOnly, 'restore_agent', { ...spoof, id: target.id }), (e) => err(e).error === 'forbidden');
    assert.equal(get<{ n: number }>(env.svc.db, 'SELECT count(*) AS n FROM agent')!.n, beforeCount);
    assert.deepEqual(rowOf(env.svc.db, 'target'), before);
    assert.deepEqual(roleSlugs(env.svc.db, target.id), beforeRoles);
  });

  it('a spoofed agent slug is refused for all three tools in warn mode, and the row is unchanged', async () => {
    const beforeCount = get<{ n: number }>(env.svc.db, 'SELECT count(*) AS n FROM agent')!.n;
    const before = rowOf(env.svc.db, 'target');
    // Connection is allowed coordinator, but the named agent may not take that role (or does not exist).
    for (const spoofed of ['devbot', 'no-such-agent']) {
      const claim = { claimed_role: 'coordinator', agent: spoofed };
      await assert.rejects(
        call(grok, 'save_agent', { ...claim, name: 'From spoof', platform: grokId, idempotency_key: `warn-agent-${spoofed}` }),
        (e) => err(e).error === 'forbidden',
      );
      await assert.rejects(call(grok, 'archive_agent', { ...claim, id: target.id }), (e) => err(e).error === 'forbidden');
      await assert.rejects(call(grok, 'restore_agent', { ...claim, id: target.id }), (e) => err(e).error === 'forbidden');
    }
    assert.equal(get<{ n: number }>(env.svc.db, 'SELECT count(*) AS n FROM agent')!.n, beforeCount);
    assert.deepEqual(rowOf(env.svc.db, 'target'), before);
  });
});
