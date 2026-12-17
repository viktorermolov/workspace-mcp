import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';
import { all, get } from '../src/db/db.ts';
import { saveAgent } from '../src/domain/agents.ts';
import { DomainError, slugify } from '../src/domain/core.ts';
import { agentSlugFromName, newAgentSlugClash, roleListChanges } from '../ui/src/agent-form.ts';
import { call, connectAgent, registerOwner, startService, ToolError, type Browser, type TestEnv } from './helpers/harness.ts';

const err = (e: unknown) => JSON.parse((e as ToolError).message) as { error: string; message: string };

interface AgentView {
  id: string;
  slug: string;
  name: string;
  rev: number;
  capacity: number;
  archived: boolean;
  roles: { id: string; slug: string; name: string; archived: boolean; usable: boolean }[];
}
interface Role {
  id: string;
  slug: string;
}

const roleList = (owner: Browser, clientId: string, json: Record<string, unknown>) =>
  owner.fetch(`/api/owner/connections/${encodeURIComponent(clientId)}/roles`, { json });

describe('an archived role does not block saving an agent or a platform list (#451, #452)', () => {
  let env: TestEnv;
  let owner: Browser;
  let platform: string;
  let developer: Role;
  let reviewer: Role;
  let coordinator: Role;
  let retired: Role;

  before(async () => {
    env = await startService();
    owner = (await registerOwner(env)).browser;
    const role = (name: string, slug: string) => owner.json<Role>('/api/owner/roles', { json: { name, slug } });
    developer = await role('Developer', 'developer');
    reviewer = await role('Reviewer', 'reviewer');
    coordinator = await role('Coordinator', 'coordinator');
    retired = await role('Retired', 'retired');
    await connectAgent(env, owner, 'Example platform');
    platform = (await owner.json<{ connections: { client_id: string }[] }>('/api/owner/connections')).connections[0]!.client_id;
    assert.equal((await roleList(owner, platform, { roles: [developer.id, reviewer.id, retired.id], confirm: true })).status, 200);
  });

  after(async () => {
    await env.close();
  });

  const agentNamed = async (slug: string) =>
    (await owner.json<{ agents: AgentView[] }>('/api/owner/agents')).agents.find((a) => a.slug === slug)!;

  it('a restored agent that held a role archived since can be saved with the form as sent (#451)', async () => {
    const duo = await owner.json<AgentView>('/api/owner/agents', { json: { name: 'Duo', platform, roles: [developer.id, retired.id] } });
    await owner.json(`/api/owner/agents/${duo.id}/archive`, { json: {} });
    await owner.json('/api/owner/archive', { json: { type: 'role', id: retired.id } });
    const restored = await owner.json<AgentView>(`/api/owner/agents/${duo.id}/restore`, { json: {} });
    assert.equal(restored.archived, false);
    assert.deepEqual(restored.roles.map((r) => [r.slug, r.archived, r.usable]), [['developer', false, true], ['retired', true, false]]);

    // The edit form sends back every role the agent holds, the archived one included, with a new capacity.
    const saved = await owner.json<AgentView>('/api/owner/agents', {
      json: { id: duo.id, rev: restored.rev, name: 'Duo', capacity: 25, roles: [developer.id, retired.id, reviewer.id] },
    });
    assert.equal(saved.capacity, 25);
    assert.deepEqual(saved.roles.map((r) => [r.slug, r.archived]), [['developer', false], ['retired', true], ['reviewer', false]]);
    // Leaving the archived role out takes it off.
    const dropped = await owner.json<AgentView>('/api/owner/agents', { json: { id: duo.id, rev: saved.rev, roles: [developer.id, reviewer.id] } });
    assert.deepEqual(dropped.roles.map((r) => r.slug), ['developer', 'reviewer']);
    // Once off, it cannot be given back while archived, and it is never given anew to another agent.
    const again = await owner.fetch('/api/owner/agents', { json: { id: duo.id, rev: dropped.rev, roles: [developer.id, retired.id] } });
    assert.equal(again.status, 400);
    assert.match(((await again.json()) as { message: string }).message, /role not found or archived/);
    const fresh = await owner.fetch('/api/owner/agents', { json: { name: 'Fresh', platform, roles: [retired.id] } });
    assert.equal(fresh.status, 400);
    assert.equal(get<{ n: number }>(env.svc.db, "SELECT count(*) AS n FROM agent WHERE slug = 'fresh'")!.n, 0);
  });

  it('a role archived while an agent holds it stays on the derived platform list, grants nothing, and leaves with the agent\'s last use of it (#452, #456)', async () => {
    const listed = async () => all<{ role_id: string }>(env.svc.db, 'SELECT role_id FROM connection_role WHERE client_id = ?', platform).map((r) => r.role_id);
    const keeper = await owner.json<AgentView>('/api/owner/agents', { json: { name: 'Keeper', platform, roles: [developer.id, coordinator.id] } });
    assert.ok((await listed()).includes(coordinator.id), 'a role given to an agent is on its platform list at once');
    await owner.json('/api/owner/archive', { json: { type: 'role', id: coordinator.id } });
    assert.ok((await listed()).includes(coordinator.id), 'archiving a role leaves it on the list');
    // The edit form resends what the agent holds, the archived role included.
    const saved = await owner.json<AgentView>('/api/owner/agents', { json: { id: keeper.id, rev: keeper.rev, capacity: 30, roles: [developer.id, coordinator.id] } });
    assert.equal(saved.capacity, 30);
    assert.deepEqual(saved.roles.map((r) => [r.slug, r.usable]), [['coordinator', false], ['developer', true]]);

    // An archived role is never added anew: not to an agent, and not to a platform list over the old call.
    const other = await owner.json<Role>('/api/owner/roles', { json: { name: 'Gone', slug: 'gone' } });
    await owner.json('/api/owner/archive', { json: { type: 'role', id: other.id } });
    assert.equal((await roleList(owner, platform, { roles: [developer.id, other.id], confirm: true })).status, 400);
    assert.equal((await owner.fetch('/api/owner/agents', { json: { id: keeper.id, rev: saved.rev, roles: [developer.id, other.id] } })).status, 400);

    // Taking the archived role off its last agent takes it off the platform list, with a log entry that says why.
    await owner.json('/api/owner/agents', { json: { id: keeper.id, rev: saved.rev, roles: [developer.id] } });
    assert.ok(!(await listed()).includes(coordinator.id));
    const event = get<{ data: string }>(env.svc.db, "SELECT data FROM event WHERE action = 'connection.roles_derived' ORDER BY id DESC LIMIT 1")!;
    const data = JSON.parse(event.data) as { removed: string[]; cause: { reason: string; agent: string } };
    assert.deepEqual(data.removed, ['coordinator']);
    assert.deepEqual(data.cause, { reason: 'agent_roles_changed', agent: 'keeper' });
  });
});

describe('a deleted or archived agent comes back under its short name (#453)', () => {
  let env: TestEnv;
  let owner: Browser;
  let client: Awaited<ReturnType<typeof connectAgent>>['client'];
  let platform: string;

  before(async () => {
    env = await startService();
    owner = (await registerOwner(env)).browser;
    await owner.json('/api/owner/roles', { json: { name: 'Coordinator', slug: 'coordinator' } });
    await owner.json('/api/owner/roles', { json: { name: 'Developer', slug: 'developer' } });
    await owner.json('/api/owner/roles/coordinator/edit-any', { json: { edit_any: true } });
    client = (await connectAgent(env, owner, 'Example platform')).client;
    platform = (await owner.json<{ connections: { client_id: string }[] }>('/api/owner/connections')).connections[0]!.client_id;
    await owner.json(`/api/owner/connections/${encodeURIComponent(platform)}/roles`, { json: { roles: ['coordinator', 'developer'], confirm: true } });
    const lead = await owner.json<AgentView>('/api/owner/agents', { json: { name: 'Lead', platform, roles: ['coordinator'] } });
    // Decision 0014: the orchestrator is the agent the owner marks.
    await owner.json(`/api/owner/agents/${encodeURIComponent(lead.id)}/orchestrator`, { json: { orchestrator: true } });
  });

  after(async () => {
    await client.close();
    await env.close();
  });

  const listed = () => owner.json<{ agents: AgentView[]; removed_slugs: string[] }>('/api/owner/agents');

  it('the owner gives a deleted agent\'s short name back explicitly; the default still steps over it', async () => {
    const duet = await owner.json<AgentView>('/api/owner/agents', { json: { name: 'Duet', platform, roles: ['developer'] } });
    await call(client, 'save_task', { title: 'Written by Duet', claimed_role: 'developer', agent: 'duet' });
    await owner.json(`/api/owner/agents/${duet.id}`, { method: 'DELETE' });
    assert.deepEqual((await listed()).removed_slugs, ['duet']);

    // Unchanged default: a slug made from the name does not take over the old history.
    const numbered = await owner.json<AgentView>('/api/owner/agents', { json: { name: 'Duet', platform } });
    assert.equal(numbered.slug, 'duet-2');
    await owner.json(`/api/owner/agents/${numbered.id}`, { method: 'DELETE' });
    // Asking for the slug without reuse_slug is still refused, and names the way back.
    const plain = await owner.fetch('/api/owner/agents', { json: { name: 'Duet', slug: 'duet', platform } });
    assert.equal(plain.status, 409);
    assert.match(((await plain.json()) as { message: string }).message, /belonged to a removed agent.*reuse_slug/);
    const noSlug = await owner.fetch('/api/owner/agents', { json: { name: 'Duet', reuse_slug: true, platform } });
    assert.equal(noSlug.status, 400);

    const back = await owner.json<AgentView>('/api/owner/agents', { json: { name: 'Duet', slug: 'duet', reuse_slug: true, platform, roles: ['developer'] } });
    assert.equal(back.slug, 'duet');
    // duet-2 never acted, so it left no history and is not reserved.
    assert.deepEqual((await listed()).removed_slugs, []);
    const created = get<{ data: string }>(env.svc.db, "SELECT data FROM event WHERE action = 'agent.created' AND entity_id = ?", back.id)!;
    assert.equal(JSON.parse(created.data).slug_reused, true);
    // The earlier history under the slug now reads as this agent's, as the form warned.
    const activity = await owner.json<{ items: { summary: string }[] }>('/api/owner/agents/duet/activity');
    assert.ok(activity.items.some((e) => /Written by Duet/.test(e.summary)), JSON.stringify(activity.items));
    const start = await call<{ instructions: { agent?: { slug: string } } }>(client, 'start', { agent: 'duet', role: 'developer' });
    assert.equal(start.instructions.agent!.slug, 'duet');
  });

  it('only the owner can give a deleted agent\'s short name back', async () => {
    const temp = await owner.json<AgentView>('/api/owner/agents', { json: { name: 'Temp', platform, roles: ['developer'] } });
    await call(client, 'save_task', { title: 'Written by Temp', claimed_role: 'developer', agent: 'temp' });
    await owner.json(`/api/owner/agents/${temp.id}`, { method: 'DELETE' });
    const asLead = { claimed_role: 'coordinator', agent: 'lead' };
    // MCP has no reuse_slug argument, and the orchestrator asking for the slug is refused.
    await assert.rejects(
      call(client, 'save_agent', { name: 'Temp', slug: 'temp', reuse_slug: true, platform, idempotency_key: 'temp-back', ...asLead }),
      (e) => err(e).error === 'invalid' && /reuse_slug/.test(err(e).message),
    );
    await assert.rejects(
      call(client, 'save_agent', { name: 'Temp', slug: 'temp', platform, idempotency_key: 'temp-back-2', ...asLead }),
      (e) => err(e).error === 'conflict' && /belonged to a removed agent/.test(err(e).message),
    );
    // The domain refuses it too, for the orchestrator calling saveAgent directly.
    const memberId = get<{ id: string }>(env.svc.db, 'SELECT id FROM member WHERE is_owner = 1')!.id;
    const coordinatorActor = { kind: 'agent' as const, memberId, connectionId: platform, role: 'coordinator', agent: 'lead' };
    assert.throws(
      () => saveAgent(env.svc.db, coordinatorActor, { name: 'Temp', slug: 'temp', reuse_slug: true, platform, idempotency_key: 'temp-back-3' }),
      (e) => e instanceof DomainError && e.code === 'forbidden' && /only the owner can give a deleted agent's short name/.test(e.message),
    );
    assert.equal(get(env.svc.db, "SELECT 1 FROM agent WHERE slug = 'temp'"), undefined);
  });

  it('adding an agent under an archived agent\'s short name points to restoring it', async () => {
    const zed = await owner.json<AgentView>('/api/owner/agents', { json: { name: 'Zed', platform, roles: ['developer'] } });
    await owner.json(`/api/owner/agents/${zed.id}/archive`, { json: {} });
    const clash = await owner.fetch('/api/owner/agents', { json: { name: 'Zed', slug: 'zed', platform } });
    assert.equal(clash.status, 409);
    assert.match(((await clash.json()) as { message: string }).message, /archived agent "Zed".*restore it/);
    const restored = await owner.json<AgentView>(`/api/owner/agents/${zed.id}/restore`, { json: {} });
    assert.equal(restored.slug, 'zed');
    assert.equal(restored.archived, false);
  });
});

describe('Platforms form helpers (#452, #453)', () => {
  it('makes the same short name from a name as the server', () => {
    for (const name of ['Duet', 'Duet 2', 'Ada Lovelace', 'Café Ünïcode', '  --Spaced--  ', 'Арина', 'x'.repeat(80), 'QA Reviewer!']) {
      const server = slugify(name);
      assert.equal(agentSlugFromName(name), server === 'item' && !/item/i.test(name) ? '' : server.slice(0, 55), name);
    }
  });

  it('finds an archived or deleted agent behind the short name a new agent would get', () => {
    const agents = [
      { slug: 'zed', archived: true },
      { slug: 'ada', archived: false },
    ];
    assert.deepEqual(newAgentSlugClash('Zed', '', agents, []), { kind: 'archived', slug: 'zed', agent: agents[0] });
    assert.deepEqual(newAgentSlugClash('Duet', '', agents, ['duet']), { kind: 'removed', slug: 'duet' });
    assert.deepEqual(newAgentSlugClash('Anything', 'duet', agents, ['duet']), { kind: 'removed', slug: 'duet' });
    assert.equal(newAgentSlugClash('Ada', '', agents, ['ada']), null);
    assert.equal(newAgentSlugClash('Арина', '', agents, ['duet']), null);
    assert.equal(newAgentSlugClash('New', '', agents, ['duet']), null);
  });

  it('lists what a platform role list would change if saved', () => {
    assert.deepEqual(roleListChanges(['a', 'b'], new Set(['b', 'c'])), { added: ['c'], removed: ['a'] });
    assert.deepEqual(roleListChanges(['a'], ['a']), { added: [], removed: [] });
  });
});
