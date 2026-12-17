import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { before, after, describe, it } from 'node:test';
import { strFromU8, strToU8, unzipSync, zipSync } from 'fflate';
import { buildExport, importExport } from '../src/backup/export.ts';
import { get } from '../src/db/db.ts';
import { roleCandidateAgents } from '../src/domain/access.ts';
import { DomainError } from '../src/domain/core.ts';
import { setAgentArchived } from '../src/domain/agents.ts';
import { call, connectAgent, registerOwner, startService, type Browser, type TestEnv } from './helpers/harness.ts';

type Role = {
  id: string;
  rev: number;
  project: { slug: string; archived: boolean } | null;
  bound_agent: { slug: string; archived: boolean } | null;
  unchanged?: boolean;
};

describe('owner-defined role bindings', () => {
  let env: TestEnv;
  let owner: Browser;
  let primary: Awaited<ReturnType<typeof connectAgent>>['client'];
  let secondary: typeof primary;
  let desk: string;
  let team: string;
  let role: Role;
  const rolePath = '/api/owner/roles';
  const sole = (on: boolean) => owner.json(`/api/owner/connections/${encodeURIComponent(desk)}/sole-agent`, { json: { sole_agent: on } });
  const denied = (error: unknown) => error instanceof Error && JSON.parse(error.message).error === 'forbidden';

  before(async () => {
    env = await startService();
    owner = (await registerOwner(env)).browser;
    primary = (await connectAgent(env, owner, 'Dedicated')).client;
    secondary = (await connectAgent(env, owner, 'Shared')).client;
    const { connections } = await owner.json<{ connections: { client_id: string; name: string }[] }>('/api/owner/connections');
    desk = connections.find((c) => c.name === 'Dedicated')!.client_id;
    team = connections.find((c) => c.name === 'Shared')!.client_id;
    await owner.json('/api/owner/projects', { json: { name: 'Atlas' } });
    role = await owner.json<Role>(rolePath, { json: { name: 'Editor', instruction: 'Edit Atlas.', project: 'atlas' } });
    await owner.json(rolePath, { json: { name: 'Manager', edit_any: true } });
    for (const [id, roles] of [[desk, ['editor']], [team, ['editor', 'manager']]] as const) {
      await owner.json(`/api/owner/connections/${encodeURIComponent(id)}/roles`, { json: { roles, confirm: true } });
    }
    await owner.json('/api/owner/agents', { json: { name: 'Ada', platform: desk, roles: ['editor'] } });
    const ben = await owner.json<{ id: string }>('/api/owner/agents', { json: { name: 'Ben', platform: team, roles: ['manager', 'editor'] } });
    // Ben holds the old edit_any role Manager; the orchestrator is now the mark the owner sets on him (decision 0014).
    await owner.json(`/api/owner/agents/${encodeURIComponent(ben.id)}/orchestrator`, { json: { orchestrator: true } });
  });

  after(async () => {
    await primary?.close();
    await secondary?.close();
    await env?.close();
  });

  it('keeps project association separate from access and keeps bindings of an edit_any role with the owner', async () => {
    assert.equal(role.project?.slug, 'atlas');
    assert.equal(role.bound_agent, null);
    const before = await call(secondary, 'start', { role: 'editor', agent: 'ben' });
    assert.equal(before.data.role.project.slug, 'atlas');
    assert.equal(before.instructions.role, 'editor');
    // #439: the orchestrator may bind ordinary roles (see orchestrator-powers.test.ts), but binding the
    // orchestrator role itself decides who is orchestrator, so that stays with the owner.
    const managerRole = await owner.json<Role>('/api/owner/entity/role/manager');
    await assert.rejects(call(secondary, 'save_role', { id: managerRole.id, rev: managerRole.rev, claimed_role: 'manager', agent: 'ben', bound_agent: 'ben' }), denied);
    const missing = await owner.fetch(rolePath, { json: { id: role.id, rev: role.rev, bound_agent: 'missing' } });
    assert.equal(missing.status, 404);
    role = await owner.json<Role>(rolePath, { json: { id: role.id, rev: role.rev, bound_agent: 'ada' } });
    assert.equal(role.project?.slug, 'atlas');
    assert.equal(role.bound_agent?.slug, 'ada');
    const same = await owner.json<Role>(rolePath, { json: { id: role.id, rev: role.rev, bound_agent: 'ada' } });
    assert.equal(same.unchanged, true);
    assert.equal(same.rev, role.rev);
  });

  it('keeps the binding on record but no longer limits MCP start, writes or task routing, in warning or enforce mode', async () => {
    // Decision 0014: a binding grants and refuses nothing; the agents holding the role are its candidates.
    const named = await call(primary, 'start', { role: 'editor', agent: 'ada' });
    assert.equal(named.instructions.agent.slug, 'ada');
    assert.equal(named.data.role.bound_agent.slug, 'ada');
    assert.deepEqual(roleCandidateAgents(env.svc.db, role.id).map((a) => a.slug), ['ada', 'ben']);
    await sole(true);
    assert.deepEqual(roleCandidateAgents(env.svc.db, role.id).map((a) => a.slug), ['ada', 'ben']);
    for (const mode of ['warn', 'enforce']) {
      await owner.json('/api/owner/settings/role-enforcement', { json: { mode } });
      const start = await call(primary, 'start', { role: 'editor' });
      assert.equal(start.instructions.agent.slug, 'ada');
      assert.equal(start.data.role.bound_agent.slug, 'ada');
      await call(primary, 'save_task', { title: `Exclusive task (${mode})`, claimed_role: 'editor' });
      const other = await call(secondary, 'start', { role: 'editor', agent: 'ben' });
      assert.equal(other.instructions.agent.slug, 'ben');
      assert.equal(other.instructions.role, 'editor');
      const written = await call<{ title: string }>(secondary, 'save_task', { title: `Permitted (${mode})`, claimed_role: 'editor', agent: 'ben' });
      assert.equal(written.title, `Permitted (${mode})`);
      await owner.json('/api/owner/tasks', { json: { title: `Any recipient (${mode})`, role: 'editor', for_agent: 'ben' } });
      const recipient = get<{ slug: string }>(env.svc.db, 'SELECT a.slug FROM task t JOIN agent a ON a.id = t.agent_id WHERE t.title = ?', `Any recipient (${mode})`);
      assert.equal(recipient?.slug, 'ben');
    }
    // #439: the verified orchestrator may change Dedicated's implicit identity by moving Ada or by turning
    // sole-agent mode off; it ends sole mode.
    const soleOn = () => get<{ sole_agent: number }>(env.svc.db, 'SELECT sole_agent FROM connection WHERE client_id = ?', desk)!.sole_agent === 1;
    const ada = await owner.json<{ id: string; rev: number }>('/api/owner/agents/ada');
    const moved = await call<{ rev: number }>(secondary, 'save_agent', { id: ada.id, rev: ada.rev, platform: team, claimed_role: 'manager', agent: 'ben' });
    assert.equal(soleOn(), false);
    await call(secondary, 'save_agent', { id: ada.id, rev: moved.rev, platform: desk, claimed_role: 'manager', agent: 'ben' });
    await sole(true);
    await call(secondary, 'save_platform', { id: desk, sole_agent: false, claimed_role: 'manager', agent: 'ben' });
    assert.equal(soleOn(), false);
    await sole(true);
    await assert.rejects(call(secondary, 'set_platform_roles', { platform: desk, remove: ['editor'], claimed_role: 'manager', agent: 'ben' }), denied);
    const additional = await owner.json<{ slug: string }>('/api/owner/agents', { json: { name: 'Rae', platform: desk, roles: ['editor'] } });
    assert.deepEqual(roleCandidateAgents(env.svc.db, role.id).map((a) => a.slug), ['ada', 'ben', 'rae']);
    assert.equal((await owner.fetch(`/api/owner/agents/${additional.slug}`, { method: 'DELETE' })).status, 200);
    await sole(true);
    assert.deepEqual(roleCandidateAgents(env.svc.db, role.id).map((a) => a.slug), ['ada', 'ben']);
  });

  it('lets the orchestrator move, regrant and archive a bound agent, also when an exclusive role has edit_any (#439, decision 0014)', async () => {
    const manager = { claimed_role: 'manager', agent: 'ben' };
    const forbidden = (message: string) => (e: unknown) => e instanceof Error &&
      JSON.parse(e.message).error === 'forbidden' && JSON.parse(e.message).message === message;
    const readAda = () => owner.json<{ id: string; rev: number; archived: boolean; platform: { id: string } | null }>('/api/owner/agents/ada');
    // Both platforms confirm Editor. Turn off implicit identity so the separate
    // sole-platform protection cannot be what decides these operations.
    await sole(false);
    let ada = await readAda();
    // Editor, Ada's exclusive role, has no edit_any: a verified orchestrator may manage her.
    const withoutGrant = await call<{ rev: number }>(secondary, 'save_agent', { ...manager, id: ada.id, rev: ada.rev, roles: [] });
    await call(secondary, 'save_agent', { ...manager, id: ada.id, rev: withoutGrant.rev, roles: ['editor'] });
    assert.equal((await call<{ archived: boolean }>(secondary, 'archive_agent', { ...manager, id: ada.id })).archived, true);
    assert.equal((await call<{ archived: boolean }>(secondary, 'restore_agent', { ...manager, id: ada.id })).archived, false);
    ada = await readAda();
    const moved = await call<{ rev: number; platform: { id: string } }>(secondary, 'save_agent', { ...manager, id: ada.id, rev: ada.rev, platform: team });
    assert.equal(moved.platform.id, team);
    await call(secondary, 'save_agent', { ...manager, id: ada.id, rev: moved.rev, platform: desk });

    // A role with edit_any bound to Ada no longer makes these operations the owner's: edit_any and bindings grant nothing.
    await owner.json(rolePath, { json: { name: 'Chief', edit_any: true, bound_agent: 'ada' } });
    ada = await readAda();
    const away = await call<{ rev: number; platform: { id: string } }>(secondary, 'save_agent', { ...manager, id: ada.id, rev: ada.rev, platform: team });
    assert.equal(away.platform.id, team);
    const home = await call<{ rev: number; platform: { id: string } }>(secondary, 'save_agent', { ...manager, id: ada.id, rev: away.rev, platform: desk });
    assert.equal(home.platform.id, desk);
    const stripped = await call<{ rev: number; roles: { slug: string }[] }>(secondary, 'save_agent', { ...manager, id: ada.id, rev: home.rev, roles: [] });
    assert.deepEqual(stripped.roles, []);
    await call(secondary, 'save_agent', { ...manager, id: ada.id, rev: stripped.rev, roles: ['editor'] });
    assert.equal((await call<{ archived: boolean }>(secondary, 'archive_agent', { ...manager, id: ada.id })).archived, true);
    assert.equal((await call<{ archived: boolean }>(secondary, 'restore_agent', { ...manager, id: ada.id })).archived, false);
    const memberId = get<{ id: string }>(env.svc.db, 'SELECT id FROM member WHERE is_owner = 1')!.id;
    const ownerActor = { kind: 'owner' as const, memberId };
    setAgentArchived(env.svc.db, ownerActor, 'ada', true);
    assert.equal((await call<{ archived: boolean }>(secondary, 'restore_agent', { ...manager, id: ada.id })).archived, false);
    assert.equal((await readAda()).archived, false);
    // What stays with the owner is the orchestrator agent itself.
    const ben = await owner.json<{ id: string; rev: number }>('/api/owner/agents/ben');
    await assert.rejects(call(secondary, 'save_agent', { ...manager, id: ben.id, rev: ben.rev, platform: desk }),
      forbidden('only the owner can move the orchestrator agent "ben", in the dashboard'));
    const chief = await owner.json<Role>('/api/owner/entity/role/chief');
    await owner.json(rolePath, { json: { id: chief.id, rev: chief.rev, bound_agent: null } });
    await owner.json('/api/owner/archive', { json: { type: 'role', id: chief.id } });
    await sole(true);
  });

  it('rejects portable binding references absent from the import', async () => {
    const memberId = get<{ id: string }>(env.svc.db, 'SELECT id FROM member WHERE is_owner = 1')!.id;
    const zipped = buildExport(env.svc.db, memberId).zip;
    const fresh = await startService();
    try {
      await registerOwner(fresh);
      const dest = get<{ id: string }>(fresh.svc.db, 'SELECT id FROM member WHERE is_owner = 1')!.id;
      for (const table of ['project', 'agent'] as const) {
        const files = unzipSync(zipped);
        const data = JSON.parse(strFromU8(files['workspace.json']!));
        data.tables.role_binding[0][`${table}_id`] = 'missing-fixture-reference';
        const next = strToU8(JSON.stringify(data));
        const manifest = JSON.parse(strFromU8(files['manifest.json']!));
        manifest.files['workspace.json'] = createHash('sha256').update(next).digest('hex');
        files['workspace.json'] = next;
        files['manifest.json'] = strToU8(JSON.stringify(manifest));
        assert.throws(() => importExport(fresh.svc.db, dest, zipSync(files)),
          (e) => e instanceof DomainError && e.code === 'invalid' && e.message === `import role_binding refers to a ${table} that is not in the import`);
      }
      assert.equal(get(fresh.svc.db, 'SELECT 1 FROM role_binding'), undefined);
    } finally {
      await fresh.close();
    }
  });

  it('exports and restores both references without platform credentials', async () => {
    const memberId = get<{ id: string }>(env.svc.db, 'SELECT id FROM member WHERE is_owner = 1')!.id;
    const { zip } = buildExport(env.svc.db, memberId);
    const files = unzipSync(zip);
    assert.match(strFromU8(files['roles/editor.md']!), /project: "atlas"\nbound_agent: "ada"/);
    const json = JSON.parse(strFromU8(files['workspace.json']!));
    assert.equal(json.tables.role_binding.length, 1);
    assert.ok(json.tables.agent.every((a: { client_id: unknown }) => a.client_id === null));
    const fresh = await startService();
    try {
      const freshOwner = (await registerOwner(fresh)).browser;
      const freshId = get<{ id: string }>(fresh.svc.db, 'SELECT id FROM member WHERE is_owner = 1')!.id;
      importExport(fresh.svc.db, freshId, zip);
      const restored = await freshOwner.json<Role>('/api/owner/entity/role/editor');
      assert.equal(restored.project?.slug, 'atlas');
      assert.equal(restored.bound_agent?.slug, 'ada');
      assert.deepEqual(roleCandidateAgents(fresh.svc.db, restored.id), []);
    } finally {
      await fresh.close();
    }
  });

  it('keeps the binding when the owner archives an agent, refusing no start, and lifts it only when cleared', async () => {
    const memberId = get<{ id: string }>(env.svc.db, 'SELECT id FROM member WHERE is_owner = 1')!.id;
    setAgentArchived(env.svc.db, { kind: 'owner', memberId }, 'ada', true);
    // The binding refuses nothing (decision 0014): the platform may still start on the role, now with no agent.
    const started = await call(primary, 'start', { role: 'editor' });
    assert.equal(started.instructions.role, 'editor');
    assert.equal(started.instructions.agent, undefined);
    assert.equal(started.data.role.bound_agent.slug, 'ada');
    assert.equal(started.data.role.bound_agent.archived, true);
    const archived = await owner.json<Role>('/api/owner/entity/role/editor');
    assert.equal(archived.bound_agent?.archived, true);
    const deletion = await owner.fetch('/api/owner/agents/ada', { method: 'DELETE' });
    assert.equal(deletion.status, 400);
    const cleared = await owner.json<Role>(rolePath, { json: { id: role.id, rev: role.rev, bound_agent: null } });
    assert.equal(cleared.bound_agent, null);
    assert.equal(cleared.project?.slug, 'atlas');
    await owner.json('/api/owner/archive', { json: { type: 'project', id: 'atlas' } });
    const archivedProject = await owner.json<Role>('/api/owner/entity/role/editor');
    assert.equal(archivedProject.project?.archived, true);
    const purgeProject = await owner.fetch('/api/owner/purge', { json: { type: 'project', id: 'atlas' } });
    assert.equal(purgeProject.status, 400);
    assert.equal((await call(secondary, 'start', { role: 'editor', agent: 'ben' })).instructions.role, 'editor');
  });
});
