import assert from 'node:assert/strict';
import { after, before, describe, it, test } from 'node:test';
import { all, get, openDatabase, run, runAppMigrations } from '../src/db/db.ts';
import { migrations } from '../src/db/schema.ts';
import { ensureOwnerMember } from '../src/domain/entities.ts';
import { call, connectAgent, registerOwner, startService, ToolError, type Browser, type TestEnv } from './helpers/harness.ts';

const err = (e: unknown) => JSON.parse((e as ToolError).message) as { error: string; message: string };

test('migration 38 keeps a confirmed list working: roles no active agent holds become legacy grants (#456)', () => {
  const db = openDatabase(':memory:');
  try {
    const at = '2026-12-01T00:00:00.000Z';
    db.exec('CREATE TABLE app_migration (id INTEGER PRIMARY KEY, name TEXT NOT NULL, applied_at TEXT NOT NULL)');
    for (const m of migrations.filter((x) => x.id <= 37)) {
      if (m.sql) db.exec(m.sql);
      if (m.run) m.run(db);
      run(db, 'INSERT INTO app_migration (id, name, applied_at) VALUES (?,?,?)', m.id, m.name, at);
    }
    const member = ensureOwnerMember(db).id;
    for (const slug of ['developer', 'marketer', 'editor']) {
      run(db, 'INSERT INTO role (id, member_id, slug, name, created_at, updated_at) VALUES (?,?,?,?,?,?)', `role_${slug}`, member, slug, slug, at, at);
    }
    run(db, "INSERT INTO connection (client_id, member_id, name, created_at, approved_at, roles_confirmed_at) VALUES ('c1', ?, 'Confirmed', ?, ?, ?)", member, at, at, at);
    run(db, "INSERT INTO connection (client_id, member_id, name, created_at, approved_at) VALUES ('c2', ?, 'Draft', ?, ?)", member, at, at);
    for (const [c, r, source] of [['c1', 'developer', 'owner'], ['c1', 'marketer', 'owner'], ['c1', 'editor', 'owner'], ['c2', 'developer', 'suggested']]) {
      run(db, 'INSERT INTO connection_role (client_id, role_id, source) VALUES (?,?,?)', c, `role_${r}`, source);
    }
    run(db, `INSERT INTO agent (id, member_id, client_id, slug, name, rev, created_at, updated_at) VALUES ('agt_dev', ?, 'c1', 'dev', 'Dev', 1, ?, ?)`, member, at, at);
    run(db, `INSERT INTO agent (id, member_id, client_id, slug, name, rev, created_at, updated_at, archived_at) VALUES ('agt_old', ?, 'c1', 'old', 'Old', 1, ?, ?, ?)`, member, at, at, at);
    run(db, "INSERT INTO agent_role (agent_id, role_id) VALUES ('agt_dev', 'role_developer'), ('agt_old', 'role_marketer')");

    assert.equal(runAppMigrations(db), migrations.filter((m) => m.id > 37).length);
    assert.equal(get<{ name: string }>(db, 'SELECT name FROM app_migration WHERE id = 38')!.name, 'platform-roles-derived');
    // Nothing is taken away: the list is unchanged, and what no active agent holds is marked as legacy.
    assert.equal(all(db, "SELECT 1 FROM connection_role WHERE client_id = 'c1'").length, 3);
    assert.deepEqual(
      all<{ role_id: string }>(db, "SELECT role_id FROM platform_role_legacy WHERE client_id = 'c1' ORDER BY role_id").map((r) => r.role_id),
      ['role_editor', 'role_marketer'],
    );
    // A draft list has no effect and is not carried over.
    assert.equal(all(db, "SELECT 1 FROM platform_role_legacy WHERE client_id = 'c2'").length, 0);
  } finally {
    db.close();
  }
});

describe('a platform may claim the roles of its active agents (#456)', () => {
  let env: TestEnv;
  let owner: Browser;
  let grok: Awaited<ReturnType<typeof connectAgent>>['client'];
  let home: Awaited<ReturnType<typeof connectAgent>>['client'];
  let grokId: string;
  let homeId: string;
  const create = (json: Record<string, unknown>) => owner.json<{ id: string; rev: number; slug: string }>('/api/owner/agents', { json });
  const save = (json: Record<string, unknown>) => owner.json<{ id: string; rev: number; slug: string }>('/api/owner/agents', { json });
  const listed = (id: string) =>
    all<{ slug: string }>(env.svc.db, 'SELECT r.slug FROM connection_role cr JOIN role r ON r.id = cr.role_id WHERE cr.client_id = ? ORDER BY r.slug', id).map((r) => r.slug);
  const derivedEvents = (id: string) =>
    all<{ data: string }>(env.svc.db, "SELECT data FROM event WHERE action = 'connection.roles_derived' AND entity_id = ? ORDER BY id", id).map(
      (e) => JSON.parse(e.data) as { added: string[]; removed: string[]; cause: { reason: string; agent?: string }; after: { confirmed: boolean } },
    );

  before(async () => {
    env = await startService();
    owner = (await registerOwner(env)).browser;
    for (const [name, slug] of [['Developer', 'developer'], ['Marketer', 'marketer'], ['Editor', 'editor']]) {
      await owner.json('/api/owner/roles', { json: { name, slug } });
    }
    grok = (await connectAgent(env, owner, 'Grok')).client;
    home = (await connectAgent(env, owner, 'Home server')).client;
    const list = await owner.json<{ connections: { client_id: string; name: string }[] }>('/api/owner/connections');
    grokId = list.connections.find((c) => c.name === 'Grok')!.client_id;
    homeId = list.connections.find((c) => c.name === 'Home server')!.client_id;
  });

  after(async () => {
    await env.close();
  });

  it('a first agent with a role confirms the platform list, with a log entry that names the agent', async () => {
    assert.deepEqual(listed(grokId), []);
    await create({ name: 'Ada', platform: grokId, roles: ['developer'] });
    assert.deepEqual(listed(grokId), ['developer']);
    assert.equal(get<{ c: string | null }>(env.svc.db, 'SELECT roles_confirmed_at AS c FROM connection WHERE client_id = ?', grokId)!.c !== null, true);
    assert.deepEqual(derivedEvents(grokId).at(-1)!.cause, { reason: 'agent_created', agent: 'ada' });
    assert.deepEqual(derivedEvents(grokId).at(-1)!.added, ['developer']);
    // The platform may now claim the role, with no separate confirmation.
    await call(grok, 'save_task', { title: 'Derived', claimed_role: 'developer', agent: 'ada' });
  });

  it('a role off the derived list is neither warned about nor refused, in warn or in enforce', async () => {
    // Decision 0014: the derived list is kept, but a role grants and refuses nothing.
    const warned = await call<{ title: string; warnings?: { code: string }[] }>(grok, 'save_task', { title: 'Not held', claimed_role: 'marketer', agent: 'ada' });
    assert.equal(warned.warnings, undefined);
    const on = await owner.json<{ role_enforcement: string }>('/api/owner/settings/role-enforcement', { json: { mode: 'enforce', override: true } });
    assert.equal(on.role_enforcement, 'enforce');
    try {
      const notHeld = await call<{ id: string; title: string; warnings?: { code: string }[] }>(grok, 'save_task', { title: 'Not held in enforce', claimed_role: 'marketer', agent: 'ada' });
      assert.equal(notHeld.warnings, undefined);
      assert.equal(get<{ claimed_role: string }>(env.svc.db, "SELECT claimed_role FROM event WHERE action = 'task.created' AND entity_id = ?", notHeld.id)!.claimed_role, 'marketer');
      assert.deepEqual(listed(grokId), ['developer'], 'the derived list is unchanged by the write');
      await call(grok, 'save_task', { title: 'Held', claimed_role: 'developer', agent: 'ada' });
    } finally {
      await owner.json('/api/owner/settings/role-enforcement', { json: { mode: 'warn' } });
    }
  });

  it('giving an agent another role, and taking it away, moves the list in step, and a role two agents hold stays until both let go', async () => {
    const ada = (await owner.json<{ agents: { id: string; rev: number; slug: string }[] }>('/api/owner/agents')).agents.find((a) => a.slug === 'ada')!;
    const adaRoles = (rev: number, roles: string[]) => save({ id: ada.id, rev, roles });
    const widened = await adaRoles(ada.rev, ['developer', 'marketer']);
    assert.deepEqual(listed(grokId), ['developer', 'marketer']);
    const bo = await create({ name: 'Bo', platform: grokId, roles: ['marketer'] });
    const narrowed = await adaRoles(widened.rev, ['developer']);
    assert.deepEqual(listed(grokId), ['developer', 'marketer'], 'Bo still holds marketer');
    await save({ id: bo.id, rev: bo.rev, roles: [] });
    assert.deepEqual(listed(grokId), ['developer']);
    assert.deepEqual(derivedEvents(grokId).at(-1)!.removed, ['marketer']);
    assert.deepEqual(derivedEvents(grokId).at(-1)!.cause, { reason: 'agent_roles_changed', agent: 'bo' });
    assert.ok(narrowed.rev > widened.rev);
  });

  it('archiving an agent takes its roles off the list, logged; restoring puts them back', async () => {
    const cy = await create({ name: 'Cy', platform: grokId, roles: ['editor'] });
    assert.deepEqual(listed(grokId), ['developer', 'editor']);
    await owner.json(`/api/owner/agents/${cy.id}/archive`, { json: {} });
    assert.deepEqual(listed(grokId), ['developer']);
    assert.deepEqual(derivedEvents(grokId).at(-1)!.cause, { reason: 'agent_archived', agent: 'cy' });
    await owner.json(`/api/owner/agents/${cy.id}/restore`, { json: {} });
    assert.deepEqual(listed(grokId), ['developer', 'editor']);
    assert.deepEqual(derivedEvents(grokId).at(-1)!.cause, { reason: 'agent_restored', agent: 'cy' });
  });

  it('moving an agent updates both platforms; removing an agent updates its platform', async () => {
    const cy = (await owner.json<{ agents: { id: string; rev: number; slug: string }[] }>('/api/owner/agents')).agents.find((a) => a.slug === 'cy')!;
    await save({ id: cy.id, rev: cy.rev, platform: homeId });
    assert.deepEqual(listed(grokId), ['developer']);
    assert.deepEqual(listed(homeId), ['editor']);
    assert.deepEqual(derivedEvents(homeId).at(-1)!.cause, { reason: 'agent_moved', agent: 'cy' });
    const res = await owner.fetch(`/api/owner/agents/${cy.id}`, { method: 'DELETE' });
    assert.equal(res.status, 200, await res.clone().text());
    assert.deepEqual(listed(homeId), []);
    assert.deepEqual(derivedEvents(homeId).at(-1)!.cause, { reason: 'agent_deleted', agent: 'cy' });
  });

  it('before an orchestrator is set, an agent may not manage agents: the call is refused and nothing changes (decision 0014)', async () => {
    assert.equal(get(env.svc.db, 'SELECT 1 FROM agent WHERE orchestrator = 1'), undefined);
    const before = get<{ n: number }>(env.svc.db, 'SELECT count(*) AS n FROM agent')!.n;
    await assert.rejects(call(home, 'save_agent', { name: 'Early', platform: homeId, idempotency_key: 'k0' }),
      (e) => err(e).error === 'forbidden' && /only the owner or the orchestrator/.test(err(e).message));
    assert.equal(get<{ n: number }>(env.svc.db, 'SELECT count(*) AS n FROM agent')!.n, before);
    assert.deepEqual(listed(homeId), []);
  });

  it('a role the orchestrator gives over MCP follows the same rule, and another agent cannot manage agents', async () => {
    await owner.json('/api/owner/roles', { json: { name: 'Lead', slug: 'lead' } });
    await owner.json('/api/owner/roles/lead/edit-any', { json: { edit_any: true } });
    const asLead = { claimed_role: 'lead' };
    const lea = await create({ name: 'Lea', platform: homeId, roles: ['lead'] });
    assert.deepEqual(listed(homeId), ['lead']);
    // Lea holds the old edit_any role; the owner also marks her as the orchestrator (decision 0014).
    await owner.json(`/api/owner/agents/${encodeURIComponent(lea.id)}/orchestrator`, { json: { orchestrator: true } });
    // A call that does not speak for the orchestrator is refused and changes nothing.
    await assert.rejects(call(home, 'save_agent', { ...asLead, name: 'Dee', platform: homeId, roles: ['editor'], idempotency_key: 'k1' }),
      (e) => err(e).error === 'forbidden' && /only the owner or the orchestrator/.test(err(e).message));
    assert.deepEqual(listed(homeId), ['lead']);
    const dee = await call<{ id: string; rev: number }>(home, 'save_agent', { ...asLead, agent: 'lea', name: 'Dee', platform: homeId, roles: ['editor'], idempotency_key: 'k2' });
    assert.deepEqual(listed(homeId), ['editor', 'lead']);
    // Dee is an agent, not the orchestrator: it may not manage agents, its own included.
    await assert.rejects(call(home, 'save_agent', { claimed_role: 'editor', agent: 'dee', id: dee.id, rev: dee.rev, name: 'Dee renamed' }),
      (e) => err(e).error === 'forbidden' && /only the owner or the orchestrator/.test(err(e).message));
    // edit_any grants nothing, so the orchestrator may give an agent the edit_any role; it changes no rights.
    const widened = await call<{ rev: number; roles: { slug: string }[] }>(home, 'save_agent', { ...asLead, agent: 'lea', id: dee.id, rev: dee.rev, roles: ['editor', 'lead'] });
    assert.deepEqual(widened.roles.map((r) => r.slug).sort(), ['editor', 'lead']);
    assert.deepEqual(listed(homeId), ['editor', 'lead']);
    await assert.rejects(call(home, 'save_agent', { claimed_role: 'lead', agent: 'dee', name: 'Fen', platform: homeId, idempotency_key: 'k3' }),
      (e) => err(e).error === 'forbidden' && /only the owner or the orchestrator/.test(err(e).message));
    const narrowed = await call<{ roles: { slug: string }[] }>(home, 'save_agent', { ...asLead, agent: 'lea', id: dee.id, rev: widened.rev, roles: ['editor'] });
    assert.deepEqual(narrowed.roles.map((r) => r.slug), ['editor']);
    assert.deepEqual(listed(homeId), ['editor', 'lead']);
  });

  it('set_platform_roles still works for older agents and says the list is derived; a role no agent holds is a legacy grant', async () => {
    const res = await call<{ note: string; role_ids: string[] }>(home, 'set_platform_roles', { claimed_role: 'lead', agent: 'lea', platform: homeId, add: ['marketer'] });
    assert.match(res.note, /derived from its active agents/);
    assert.deepEqual(listed(homeId), ['editor', 'lead', 'marketer']);
    const view = (await owner.json<{ connections: { client_id: string; roles: { slug: string; legacy: boolean; agents: { slug: string }[] }[] }[] }>('/api/owner/connections'))
      .connections.find((c) => c.client_id === homeId)!;
    assert.deepEqual(view.roles.map((r) => [r.slug, r.legacy, r.agents.map((a) => a.slug)]), [['editor', false, ['dee']], ['lead', false, ['lea']], ['marketer', true, []]]);
    // An agent that takes the legacy role makes it derived: it is no longer legacy, and it leaves with that agent.
    const dee = (await owner.json<{ agents: { id: string; rev: number; slug: string }[] }>('/api/owner/agents')).agents.find((a) => a.slug === 'dee')!;
    const taken = await save({ id: dee.id, rev: dee.rev, roles: ['editor', 'marketer'] });
    assert.equal(get(env.svc.db, 'SELECT 1 FROM platform_role_legacy WHERE client_id = ?', homeId), undefined);
    await save({ id: taken.id, rev: taken.rev, roles: ['editor'] });
    assert.deepEqual(listed(homeId), ['editor', 'lead']);
  });

  it('removing a legacy role takes it off the list and is logged; removing a derived role also takes it off its agents', async () => {
    await call(home, 'set_platform_roles', { claimed_role: 'lead', agent: 'lea', platform: homeId, add: ['marketer'] });
    await call(home, 'set_platform_roles', { claimed_role: 'lead', agent: 'lea', platform: homeId, remove: ['marketer'] });
    assert.deepEqual(listed(homeId), ['editor', 'lead']);
    assert.equal(get(env.svc.db, 'SELECT 1 FROM platform_role_legacy WHERE client_id = ?', homeId), undefined);
    const res = await call<{ agent_roles_removed: number }>(home, 'set_platform_roles', { claimed_role: 'lead', agent: 'lea', platform: homeId, remove: ['editor'] });
    assert.equal(res.agent_roles_removed, 1);
    assert.deepEqual(listed(homeId), ['lead']);
  });

  it('a coordinator archiving or restoring an agent never changes edit_any membership of a platform list (review of #456)', async () => {
    await owner.json('/api/owner/roles', { json: { name: 'Boss', slug: 'boss' } });
    await owner.json('/api/owner/roles/boss/edit-any', { json: { edit_any: true } });
    const bo = await create({ name: 'Boss agent', platform: homeId, roles: ['boss'] });
    assert.ok(listed(homeId).includes('boss'));
    // Lea (lead, edit_any) archives and restores the other edit_any agent over MCP: the list keeps `boss`.
    await call(home, 'archive_agent', { claimed_role: 'lead', agent: 'lea', id: bo.id });
    assert.ok(listed(homeId).includes('boss'), 'a coordinator\'s archive leaves edit_any membership to the owner');
    await owner.json(`/api/owner/agents/${bo.id}/restore`, { json: {} });
    // The owner's own archive does derive it.
    await owner.json(`/api/owner/agents/${bo.id}/archive`, { json: {} });
    assert.ok(!listed(homeId).includes('boss'));
  });

  it('a suggested draft is not carried into the list when the first agent confirms it', async () => {
    const { client: draft } = await connectAgent(env, owner, 'Draft platform');
    void draft;
    const id = (await owner.json<{ connections: { client_id: string; name: string }[] }>('/api/owner/connections')).connections.find((c) => c.name === 'Draft platform')!.client_id;
    // The old call, left unconfirmed, writes a draft: it has no effect.
    await owner.json(`/api/owner/connections/${encodeURIComponent(id)}/roles`, { json: { roles: ['marketer'], confirm: false } });
    assert.equal(get(env.svc.db, 'SELECT 1 FROM platform_role_legacy WHERE client_id = ?', id), undefined);
    await owner.json('/api/owner/agents', { json: { name: 'Eli', platform: id, roles: ['editor'] } });
    assert.deepEqual(listed(id), ['editor']);
  });

  it('a coordinator cannot change an exclusively bound role on a platform list through agent writes (review of #456)', async () => {
    await owner.json('/api/owner/roles', { json: { name: 'Solo', slug: 'solo' } });
    const ivy = await create({ name: 'Ivy', platform: homeId, roles: ['solo'] });
    run(env.svc.db, "INSERT INTO role_binding (role_id, agent_id) SELECT r.id, ? FROM role r WHERE r.slug = 'solo'", ivy.id);
    assert.ok(listed(homeId).includes('solo'));
    await call(home, 'save_agent', { claimed_role: 'lead', agent: 'lea', id: ivy.id, rev: ivy.rev, roles: [] }).catch(() => undefined);
    await call(home, 'archive_agent', { claimed_role: 'lead', agent: 'lea', id: ivy.id }).catch(() => undefined);
    assert.ok(listed(homeId).includes('solo'), 'the list keeps a bound role until the owner changes it');
  });
});
