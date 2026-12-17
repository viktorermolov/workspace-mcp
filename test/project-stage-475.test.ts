import assert from 'node:assert/strict';
import { after, before, describe, it, test } from 'node:test';
import { all, get, openDatabase, run, runAppMigrations } from '../src/db/db.ts';
import { migrations } from '../src/db/schema.ts';
import { ensureOwnerMember } from '../src/domain/entities.ts';
import { call, connectAgent, registerOwner, startService, ToolError, type Browser, type TestEnv } from './helpers/harness.ts';

type Client = Awaited<ReturnType<typeof connectAgent>>['client'];
type Setter = { kind: string; agent: string | null; name: string | null; platform: string | null } | null;
type Project = {
  id: string; slug: string; rev: number; stage: string | null; live_version: string | null; next_version: string | null;
  stage_updated_at: string | null; stage_updated_by: Setter; version_updated_at: string | null; version_updated_by: Setter; unchanged?: boolean; warnings?: { code: string }[];
};
type ListRow = Omit<Project, 'rev' | 'unchanged' | 'warnings'> & {
  name: string; owner_role: string | null; owner_role_name: string | null; open: number; done: number; archived: boolean;
};

test('migration 35 adds empty stage and version columns to existing projects', () => {
  const db = openDatabase(':memory:');
  try {
    const at = '2026-12-01T00:00:00.000Z';
    db.exec('CREATE TABLE app_migration (id INTEGER PRIMARY KEY, name TEXT NOT NULL, applied_at TEXT NOT NULL)');
    for (const m of migrations.filter((x) => x.id <= 34)) {
      if (m.sql) db.exec(m.sql);
      if (m.run) m.run(db);
      run(db, 'INSERT INTO app_migration (id, name, applied_at) VALUES (?,?,?)', m.id, m.name, at);
    }
    const member = ensureOwnerMember(db).id;
    run(db, `INSERT INTO project (id, member_id, slug, name, focus, state, repos, rev, created_at, updated_at)
             VALUES ('proj_old', ?, 'old', 'Old project', 'Focus', '', '[]', 3, ?, ?)`, member, at, at);

    assert.equal(runAppMigrations(db), migrations.filter((m) => m.id > 34).length);
    assert.equal(get<{ name: string }>(db, 'SELECT name FROM app_migration WHERE id = 35')!.name, 'project-stage');
    const row = get<Record<string, unknown>>(db, 'SELECT * FROM project WHERE id = ?', 'proj_old')!;
    assert.deepEqual(
      [row.stage, row.live_version, row.next_version, row.stage_updated_at, row.stage_updated_by, row.rev, row.name],
      [null, null, null, null, null, 3, 'Old project'],
    );
    // The database refuses a stage outside the model even if a write skipped the domain checks.
    assert.throws(() => run(db, "UPDATE project SET stage = 'shipped' WHERE id = 'proj_old'"), /CHECK constraint/);
  } finally {
    db.close();
  }
});

describe('project stage and version (#475, part of #441)', () => {
  let env: TestEnv;
  let owner: Browser;
  let grok: Client;
  let home: Client;
  const ada = { claimed_role: 'lead', agent: 'ada' };
  const hal = { claimed_role: 'builder', agent: 'hal' };

  const ownerProject = (id: string) => owner.json<Project & { open_tasks: unknown[] }>(`/api/owner/entity/project/${id}`);
  const ownerSave = (json: Record<string, unknown>) => owner.json<Project>('/api/owner/projects', { json });
  const list = (archived = false) => owner.json<{ projects: ListRow[] }>(`/api/owner/projects${archived ? '?archived=1' : ''}`);
  const events = (id: string) => all<{ action: string; actor_kind: string; agent: string | null; data: string }>(
    env.svc.db, "SELECT action, actor_kind, agent, data FROM event WHERE entity_type = 'project' AND entity_id = ? ORDER BY id", id,
  );
  const indexed = (id: string) => get<{ body: string }>(env.svc.db, "SELECT body FROM search_fts WHERE entity_type = 'project' AND entity_id = ?", id)!.body;
  const rejects = async (fn: () => Promise<unknown>, pattern: RegExp) => {
    await assert.rejects(fn, (e: Error) => {
      assert.ok(e instanceof ToolError, `expected a tool error, got ${e}`);
      assert.match(e.message, pattern);
      return true;
    });
  };

  const orchestrate = (agent: string | null) => agent
    ? owner.json(`/api/owner/agents/${agent}/orchestrator`, { json: { orchestrator: true } })
    : owner.json('/api/owner/agents/ada/orchestrator', { json: { orchestrator: false } });

  before(async () => {
    env = await startService();
    owner = (await registerOwner(env)).browser;
    await owner.json('/api/owner/roles', { json: { name: 'Lead', slug: 'lead' } });
    await owner.json('/api/owner/roles', { json: { name: 'Builder', slug: 'builder' } });
    grok = (await connectAgent(env, owner, 'Grok')).client;
    home = (await connectAgent(env, owner, 'Home server')).client;
    const conns = await owner.json<{ connections: { client_id: string; name: string }[] }>('/api/owner/connections');
    const id = (n: string) => conns.connections.find((c) => c.name === n)!.client_id;
    await owner.json(`/api/owner/connections/${encodeURIComponent(id('Grok'))}/roles`, { json: { roles: ['lead'], confirm: true } });
    await owner.json(`/api/owner/connections/${encodeURIComponent(id('Home server'))}/roles`, { json: { roles: ['builder'], confirm: true } });
    await owner.json('/api/owner/agents', { json: { name: 'Ada', platform: id('Grok'), roles: ['lead'] } });
    await owner.json('/api/owner/agents', { json: { name: 'Hal', platform: id('Home server'), roles: ['builder'] } });
    // Only the owner or the orchestrator changes an existing project (#565): Ada orchestrates unless a test moves it.
    await orchestrate('ada');
  });
  after(() => env.close());

  it('keeps working for clients that send no stage fields', async () => {
    const p = await call<Project>(grok, 'save_project', { name: 'Plain', ...ada });
    assert.deepEqual([p.stage, p.live_version, p.next_version, p.stage_updated_at, p.stage_updated_by], [null, null, null, null, null]);
    const edited = await call<Project>(grok, 'save_project', { id: p.id, rev: p.rev, focus: 'Next step', ...ada });
    assert.equal(edited.stage, null);
    assert.equal(edited.stage_updated_at, null);
    const created = JSON.parse(events(p.id)[0]!.data) as Record<string, unknown>;
    assert.ok(!('stage' in created), 'no stage facts on a project created without them');
  });

  it('sets stage and versions over MCP, records who set the stage and returns them from get', async () => {
    const p = await call<Project>(grok, 'save_project', { name: 'Clip', stage: 'in_development', live_version: '1.2.0', next_version: '1.3.0', ...ada });
    assert.equal(p.stage, 'in_development');
    assert.equal(p.live_version, '1.2.0');
    assert.equal(p.next_version, '1.3.0');
    assert.ok(p.stage_updated_at);
    assert.deepEqual(p.stage_updated_by, { kind: 'agent', agent: 'ada', name: 'Ada', platform: 'Grok' });
    const created = JSON.parse(events(p.id)[0]!.data) as Record<string, unknown>;
    assert.equal(created.stage, 'in_development');
    assert.equal(created.next_version, '1.3.0');

    const viaGet = await call<Project>(home, 'get', { type: 'project', id: p.id, ...hal });
    assert.equal(viaGet.stage, 'in_development');
    assert.deepEqual(viaGet.stage_updated_by, { kind: 'agent', agent: 'ada', name: 'Ada', platform: 'Grok' });
    const viaOwner = await ownerProject(p.id);
    assert.equal(viaOwner.live_version, '1.2.0');
    assert.equal(viaOwner.stage_updated_at, p.stage_updated_at);
    assert.ok(Array.isArray(viaOwner.open_tasks), 'the owner view keeps its other fields');
  });

  it('refuses an unknown stage, On staging without a next version and malformed versions, and changes nothing', async () => {
    const p = await call<Project>(grok, 'save_project', { name: 'Strict', stage: 'idea', ...ada });
    const before = events(p.id).length;
    await rejects(() => call(grok, 'save_project', { id: p.id, rev: p.rev, stage: 'shipped', ...ada }), /stage/);
    await rejects(() => call(grok, 'save_project', { id: p.id, rev: p.rev, stage: 'on_staging', ...ada }), /next_version is required/);
    await rejects(() => call(grok, 'save_project', { id: p.id, rev: p.rev, stage: 'on_staging', next_version: '   ', ...ada }), /next_version is required/);
    await rejects(() => call(grok, 'save_project', { name: 'Never', stage: 'on_staging', ...ada }), /next_version is required/);
    await rejects(() => call(grok, 'save_project', { id: p.id, rev: p.rev, live_version: '1.0\n2.0', ...ada }), /one line/);
    await rejects(() => call(grok, 'save_project', { id: p.id, rev: p.rev, live_version: 'x'.repeat(51), ...ada }), /too long|50/);

    // The owner API applies the same rules (it has no MCP schema in front of it).
    for (const json of [
      { id: p.id, rev: p.rev, stage: 'shipped' },
      { id: p.id, rev: p.rev, stage: 'on_staging' },
      { id: p.id, rev: p.rev, live_version: 12 },
      { name: 'Never either', stage: 'on_staging', next_version: '' },
    ]) {
      const r = await owner.fetch('/api/owner/projects', { json });
      assert.equal(r.status, 400, JSON.stringify(json));
    }

    const after = await ownerProject(p.id);
    assert.equal(after.rev, p.rev);
    assert.equal(after.stage, 'idea');
    assert.equal(events(p.id).length, before, 'no log entry for a refused save');
    assert.equal(all(env.svc.db, "SELECT id FROM project WHERE name IN ('Never', 'Never either')").length, 0);
  });

  it('keeps On staging only while a next version is set', async () => {
    const p = await call<Project>(grok, 'save_project', { name: 'Stage', stage: 'on_staging', next_version: '2.0.0', ...ada });
    await rejects(() => call(grok, 'save_project', { id: p.id, rev: p.rev, next_version: null, ...ada }), /next_version is required/);
    await rejects(() => call(grok, 'save_project', { id: p.id, rev: p.rev, next_version: '', ...ada }), /next_version is required/);
    const released = await call<Project>(grok, 'save_project', { id: p.id, rev: p.rev, stage: 'released', live_version: '2.0.0', next_version: null, ...ada });
    assert.deepEqual([released.stage, released.live_version, released.next_version], ['released', '2.0.0', null]);
  });

  it('sets stage_updated_at and stage_updated_by only when the stage changes', async () => {
    const p = await call<Project>(grok, 'save_project', { name: 'Timing', stage: 'in_development', next_version: '0.1.0', ...ada });
    await orchestrate('hal');
    after(() => orchestrate('ada'));
    run(env.svc.db, "UPDATE project SET stage_updated_at = '2026-01-01T00:00:00.000Z' WHERE id = ?", p.id);

    const versionOnly = await call<Project>(home, 'save_project', { id: p.id, rev: p.rev, live_version: '0.0.9', next_version: '0.2.0', ...hal });
    assert.equal(versionOnly.stage_updated_at, '2026-01-01T00:00:00.000Z', 'a version edit keeps when the stage was set');
    assert.deepEqual(versionOnly.stage_updated_by, { kind: 'agent', agent: 'ada', name: 'Ada', platform: 'Grok' });

    const same = await call<Project>(home, 'save_project', { id: p.id, rev: versionOnly.rev, stage: 'in_development', live_version: '0.0.9', ...hal });
    assert.equal(same.unchanged, true, 'sending the same values is not a change');
    assert.equal(same.stage_updated_at, '2026-01-01T00:00:00.000Z');

    const byOwner = await ownerSave({ id: p.id, rev: versionOnly.rev, stage: 'on_staging' });
    assert.equal(byOwner.stage, 'on_staging');
    assert.notEqual(byOwner.stage_updated_at, '2026-01-01T00:00:00.000Z');
    assert.deepEqual(byOwner.stage_updated_by, { kind: 'owner', agent: null, name: null, platform: null });

    const byHal = await call<Project>(home, 'save_project', { id: p.id, rev: byOwner.rev, stage: 'paused', ...hal });
    assert.deepEqual(byHal.stage_updated_by, { kind: 'agent', agent: 'hal', name: 'Hal', platform: 'Home server' });

    const cleared = await call<Project>(home, 'save_project', { id: p.id, rev: byHal.rev, stage: null, ...hal });
    assert.equal(cleared.stage, null);
    assert.ok(cleared.stage_updated_at, 'clearing the stage is a stage change too');
  });

  it('records an agent without a named agent by its platform', async () => {
    const p = await call<Project>(home, 'save_project', { name: 'Anonymous', stage: 'idea', claimed_role: 'builder' });
    assert.deepEqual(p.stage_updated_by, { kind: 'agent', agent: null, name: null, platform: 'Home server' });
  });

  it('logs, versions and indexes a stage change in the same write', async () => {
    const p = await ownerSave({ name: 'Atomic', stage: 'idea' });
    const saved = await call<Project & { description_version: number }>(grok, 'save_project', {
      id: p.id, rev: p.rev, stage: 'on_staging', live_version: '3.1.0', next_version: '3.2.0-rc1', description: 'Ships the beta.', ...ada,
    });
    assert.equal(saved.rev, p.rev + 1);
    assert.equal(saved.description_version, 1);
    const versions = all<{ number: number; body: string }>(env.svc.db, "SELECT number, body FROM version WHERE entity_type = 'project' AND entity_id = ?", p.id);
    assert.deepEqual(versions.map((v) => ({ ...v })), [{ number: 1, body: 'Ships the beta.' }]);

    const last = events(p.id).at(-1)!;
    assert.equal(last.action, 'project.updated');
    assert.equal(last.agent, 'ada');
    const data = JSON.parse(last.data) as { changed: string[]; before: Record<string, unknown>; after: Record<string, unknown> };
    assert.deepEqual(data.changed, ['stage', 'live_version', 'next_version', 'description']);
    assert.deepEqual(data.before, { stage: 'idea', live_version: null, next_version: null, description_version: 0 });
    assert.deepEqual(data.after, { stage: 'on_staging', live_version: '3.1.0', next_version: '3.2.0-rc1', description_version: 1 });

    assert.match(indexed(p.id), /On staging · Live 3\.1\.0 · Staging 3\.2\.0-rc1/);
    const found = await call<{ results: { type: string; id: string }[] }>(home, 'search', { query: 'staging', types: ['project'], ...hal });
    assert.ok(found.results.some((r) => r.id === p.id), 'search finds a project by its stage');
  });

  it('lists every project with stage, versions, setter and counts in one request, sorted by stage then name', async () => {
    const make = (name: string, extra: Record<string, unknown>) => ownerSave({ name, ...extra });
    const zeta = await make('Zeta staging', { stage: 'on_staging', next_version: '1.1.0', live_version: '1.0.0', owner_role: 'lead' });
    await make('Alpha staging', { stage: 'on_staging', next_version: '0.9.0' });
    await make('Dev', { stage: 'in_development' });
    await make('Gone', { stage: 'released' });
    const gone = (await list()).projects.find((r) => r.name === 'Gone')!;
    await owner.json('/api/owner/archive', { json: { type: 'project', id: gone.id, archived: true } });
    await call(grok, 'save_task', { title: 'Open one', project: zeta.id, role: 'lead', ...ada });
    const doneTask = await call<{ id: string; rev: number }>(grok, 'save_task', { title: 'Done one', project: zeta.id, role: 'lead', ...ada });
    await call(grok, 'save_task', { id: doneTask.id, rev: doneTask.rev, status: 'done', result: 'ok', ...ada });

    const rows = (await list()).projects;
    const stages = rows.map((r) => r.stage);
    const order = ['on_staging', 'in_development', 'released', 'idea', 'paused', null];
    assert.deepEqual([...stages].sort((a, b) => order.indexOf(a) - order.indexOf(b)), stages, 'sorted by stage');
    const staging = rows.filter((r) => r.stage === 'on_staging').map((r) => r.name);
    assert.deepEqual(staging.slice(0, 2), ['Alpha staging', 'Atomic'], 'then by name');
    assert.equal(rows.at(-1)!.stage, null, 'projects without a stage come last');
    assert.ok(!rows.some((r) => r.name === 'Gone'), 'archived projects are left out by default');
    assert.ok((await list(true)).projects.find((r) => r.name === 'Gone')?.archived, 'and listed with archived=1');

    const z = rows.find((r) => r.id === zeta.id)!;
    assert.deepEqual(
      { stage: z.stage, live: z.live_version, next: z.next_version, owner: z.owner_role, ownerName: z.owner_role_name, open: z.open, done: z.done, by: z.stage_updated_by },
      { stage: 'on_staging', live: '1.0.0', next: '1.1.0', owner: 'lead', ownerName: 'Lead', open: 1, done: 1, by: { kind: 'owner', agent: null, name: null, platform: null } },
    );
    assert.equal(z.stage_updated_at, zeta.stage_updated_at);
    const clip = rows.find((r) => r.name === 'Clip')!;
    assert.deepEqual(clip.stage_updated_by, { kind: 'agent', agent: 'ada', name: 'Ada', platform: 'Grok' });
    const anon = rows.find((r) => r.name === 'Anonymous')!;
    assert.deepEqual(anon.stage_updated_by, { kind: 'agent', agent: null, name: null, platform: 'Home server' });

    // The existing overview still answers as before.
    const overview = await owner.json<{ projects: { id: string; open: number; done: number }[] }>('/api/owner/overview');
    assert.ok(overview.projects.length > 0);
  });

  it('follows the orchestrator rule for projects: without one only the owner changes a project, under enforce too; then the owner and the orchestrator (decision 0014, #565)', async () => {
    await orchestrate(null);
    try {
      const p = await ownerSave({ name: 'Lead owned', owner_role: 'lead', stage: 'idea' });
      const refusedNoOrchestrator = /forbidden.*projects can only be changed by the orchestrator or the owner; no orchestrator is in place/;
      await rejects(() => call(home, 'save_project', { id: p.id, rev: p.rev, stage: 'in_development', ...hal }), refusedNoOrchestrator);
      // The owning role makes no difference: it is refused the same way.
      await rejects(() => call(grok, 'save_project', { id: p.id, rev: p.rev, stage: 'released', live_version: '1.0.0', ...ada }), refusedNoOrchestrator);
      // Enforce mode is stored but decides nothing: still refused.
      await owner.json('/api/owner/settings/role-enforcement', { json: { mode: 'enforce', override: true } });
      await rejects(() => call(home, 'save_project', { id: p.id, rev: p.rev, owner_role: 'builder', ...hal }), refusedNoOrchestrator);
      const unchanged = await ownerProject(p.id);
      assert.deepEqual([unchanged.stage, unchanged.rev], ['idea', p.rev], 'nothing changed');
      const audit = all<{ outcome: string; detail: string }>(env.svc.db, "SELECT outcome, detail FROM oauth_diag WHERE step = 'role_check' AND detail LIKE '%edit_project%' ORDER BY id DESC LIMIT 3");
      assert.ok(audit.length === 3 && audit.every((r) => r.outcome === 'rejected' && JSON.parse(r.detail).no_orchestrator === true), 'each refusal is audited');
      // The owner still changes it.
      const reowned = await ownerSave({ id: p.id, rev: p.rev, stage: 'paused', owner_role: 'builder' });
      assert.deepEqual([reowned.stage, (reowned as Project & { owner_role?: string | null }).owner_role], ['paused', 'builder']);

      // Once the owner marks an orchestrator, it (and the owner) may change a project; other agents may not.
      await orchestrate('ada');
      await rejects(() => call(home, 'save_project', { id: p.id, rev: reowned.rev, stage: 'released', ...hal }), /forbidden.*projects can only be changed by the orchestrator or the owner/);
      const after = await ownerProject(p.id);
      assert.equal(after.stage, 'paused');
      assert.equal(after.rev, reowned.rev);
      const allowed = await call<Project>(grok, 'save_project', { id: p.id, rev: reowned.rev, stage: 'released', ...ada });
      assert.equal(allowed.stage, 'released');
      assert.ok(!allowed.warnings?.length, 'the orchestrator edits without a warning');
    } finally {
      await orchestrate('ada');
    }
  });

  it('records who set the live or next version and when, apart from the stage (#555)', async () => {
    await orchestrate('hal');
    const none = await call<Project>(grok, 'save_project', { name: 'No versions', stage: 'idea', ...ada });
    assert.deepEqual([none.version_updated_at, none.version_updated_by], [null, null]);

    const p = await call<Project>(grok, 'save_project', { name: 'Versioned', stage: 'released', live_version: '1.0.0', ...ada });
    assert.ok(p.version_updated_at);
    assert.deepEqual(p.version_updated_by, { kind: 'agent', agent: 'ada', name: 'Ada', platform: 'Grok' });

    await new Promise((done) => setTimeout(done, 15));
    const stageOnly = await call<Project>(home, 'save_project', { id: p.id, rev: p.rev, stage: 'paused', ...hal });
    assert.equal(stageOnly.stage_updated_by?.agent, 'hal');
    assert.equal(stageOnly.version_updated_at, p.version_updated_at, 'a stage-only edit leaves the version time alone');
    assert.equal(stageOnly.version_updated_by?.agent, 'ada');

    const same = await call<Project>(home, 'save_project', { id: p.id, rev: stageOnly.rev, live_version: '1.0.0', ...hal });
    assert.equal(same.version_updated_at, p.version_updated_at, 'saving the same version changes nothing');

    const bumped = await call<Project>(home, 'save_project', { id: p.id, rev: same.rev, live_version: '1.1.0', ...hal });
    assert.ok(bumped.version_updated_at! > p.version_updated_at!);
    assert.equal(bumped.version_updated_by?.agent, 'hal');
    assert.equal(bumped.stage_updated_at, stageOnly.stage_updated_at, 'a version-only edit leaves the stage time alone');

    const row = (await list()).projects.find((x) => x.id === p.id)!;
    assert.equal(row.version_updated_at, bumped.version_updated_at);
    assert.deepEqual(row.version_updated_by, { kind: 'agent', agent: 'hal', name: 'Hal', platform: 'Home server' });
    const viaOwner = await ownerProject(p.id);
    assert.equal(viaOwner.version_updated_at, bumped.version_updated_at);
    const viaGet = await call<Project>(grok, 'get', { type: 'project', id: p.id, ...ada });
    assert.equal(viaGet.version_updated_by?.agent, 'hal');
  });
});
