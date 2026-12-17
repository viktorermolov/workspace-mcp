import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { after, before, describe, it } from 'node:test';
import { strToU8, unzipSync, zipSync } from 'fflate';
import { buildExport, importExport } from '../src/backup/export.ts';
import { all, get, openDatabase, run, runAppMigrations } from '../src/db/db.ts';
import { migrations } from '../src/db/schema.ts';
import { ensureOwnerMember } from '../src/domain/entities.ts';
import { ROUTINE_RUN_KEEP } from '../src/domain/routines.ts';
import { call, connectAgent, registerOwner, startService, ToolError, type Browser, type TestEnv } from './helpers/harness.ts';

const err = (e: unknown) => JSON.parse((e as ToolError).message) as { error: string; message: string };

/** Drop migration-28 fields so the archive looks like a pre-#293 export. */
function stripRoutineRunFields(zip: Uint8Array): Uint8Array {
  const files = unzipSync(zip);
  const ws = JSON.parse(Buffer.from(files['workspace.json']!).toString()) as {
    tables: {
      routine: Record<string, unknown>[];
      routine_run?: Record<string, unknown>[];
    };
  };
  ws.tables.routine = ws.tables.routine.map((row) => {
    const {
      last_run_status: _s,
      next_run_at: _n,
      project_id: _p,
      agent_id: _a,
      timeout_seconds: _t,
      retries: _r,
      ...rest
    } = row;
    return rest;
  });
  delete ws.tables.routine_run;
  const wsBytes = strToU8(JSON.stringify(ws));
  const manifest = JSON.parse(Buffer.from(files['manifest.json']!).toString()) as { files: Record<string, string> };
  manifest.files['workspace.json'] = createHash('sha256').update(wsBytes).digest('hex');
  return zipSync({ ...files, 'workspace.json': wsBytes, 'manifest.json': strToU8(JSON.stringify(manifest, null, 2)) });
}

type Routine = {
  id: string;
  rev: number;
  name: string;
  status: string;
  last_run_at: string | null;
  last_run_result: string;
  last_run_status: 'ok' | 'failed' | null;
  next_run_at: string | null;
  project: string | null;
  agent: string | null;
  timeout_seconds: number | null;
  retries: number | null;
  runs: { id: string; ran_at: string; status: string; log: string }[];
};

describe('routine run status, next run, history, and optional fields (#293)', () => {
  let env: TestEnv;
  let owner: Browser;
  let agent: Awaited<ReturnType<typeof connectAgent>>['client'];

  before(async () => {
    env = await startService();
    owner = (await registerOwner(env)).browser;
    await owner.json('/api/owner/roles', { json: { name: 'Ops', slug: 'ops' } });
    await owner.json('/api/owner/projects', { json: { name: 'Atlas', slug: 'atlas' } });
    const connected = await connectAgent(env, owner, 'Grok');
    agent = connected.client;
    const list = await owner.json<{ connections: { client_id: string; name: string }[] }>('/api/owner/connections');
    const grokId = list.connections.find((c) => c.name === 'Grok')!.client_id;
    await owner.json(`/api/owner/connections/${encodeURIComponent(grokId)}/roles`, {
      json: { roles: ['ops'], confirm: true },
    });
    await owner.json('/api/owner/agents', { json: { name: 'Ada', platform: grokId, roles: ['ops'] } });
  });

  after(async () => {
    await agent.close();
    await env.close();
  });

  it('stores run status, next run, optional fields, and appends history via MCP and owner API', async () => {
    const created = await call<Routine>(agent, 'save_routine', {
      name: 'Nightly check',
      role: 'ops',
      schedule: '0 2 * * *',
      timezone: 'UTC',
      project: 'atlas',
      for_agent: 'ada',
      timeout_seconds: 120,
      retries: 2,
      next_run_at: '2099-01-02T02:00:00.000Z',
      claimed_role: 'ops',
      agent: 'ada',
    });
    assert.equal(created.project, 'atlas');
    assert.equal(created.agent, 'ada');
    assert.equal(created.timeout_seconds, 120);
    assert.equal(created.retries, 2);
    assert.equal(created.next_run_at, '2099-01-02T02:00:00.000Z');
    assert.deepEqual(created.runs, []);

    const failed = await call<Routine>(agent, 'save_routine', {
      id: created.id,
      rev: created.rev,
      last_run_at: '2026-12-01T02:00:00.000Z',
      last_run_status: 'failed',
      last_run_result: 'Timeout talking to the API.',
      next_run_at: '2099-01-03T02:00:00.000Z',
      claimed_role: 'ops',
      agent: 'ada',
    });
    assert.equal(failed.last_run_status, 'failed');
    assert.equal(failed.runs.length, 1);
    assert.equal(failed.runs[0]!.status, 'failed');
    assert.match(failed.runs[0]!.log, /Timeout/);

    const okRun = await call<Routine>(agent, 'save_routine', {
      id: failed.id,
      rev: failed.rev,
      last_run_at: '2026-12-02T02:00:00.000Z',
      last_run_status: 'ok',
      last_run_result: 'All clear.',
      claimed_role: 'ops',
      agent: 'ada',
    });
    assert.equal(okRun.last_run_status, 'ok');
    assert.equal(okRun.runs.length, 2);
    assert.equal(okRun.runs[0]!.status, 'ok');
    assert.equal(okRun.runs[1]!.status, 'failed');

    const got = await call<Routine>(agent, 'get', { type: 'routine', id: created.id });
    assert.equal(got.agent, 'ada');
    assert.equal(got.runs.length, 2);

    const listErrors = await owner.json<{ routines: { id: string }[] }>('/api/owner/routines?errors=1');
    assert.deepEqual(listErrors.routines.map((r) => r.id), []);
    await owner.json('/api/owner/routines', {
      json: { id: okRun.id, rev: okRun.rev, last_run_at: '2026-12-02T03:00:00.000Z', last_run_status: 'failed', last_run_result: 'Flaked.' },
    });
    const errorsAgain = await owner.json<{ routines: { id: string; last_run_status: string }[] }>('/api/owner/routines?errors=1');
    assert.equal(errorsAgain.routines.length, 1);
    assert.equal(errorsAgain.routines[0]!.id, created.id);
    assert.equal(errorsAgain.routines[0]!.last_run_status, 'failed');

    const upcoming = await owner.json<{ routines: { id: string; next_run_at: string }[] }>('/api/owner/routines?upcoming=1');
    assert.equal(upcoming.routines.length, 1);
    assert.equal(upcoming.routines[0]!.id, created.id);

    const overview = await owner.json<{
      routines: { errors: number; upcoming: number; upcoming_runs: { id: string }[] };
    }>('/api/owner/overview');
    assert.equal(overview.routines.errors, 1);
    assert.equal(overview.routines.upcoming, 1);
    assert.equal(overview.routines.upcoming_runs[0]!.id, created.id);
  });

  it('rejects invalid run status, timeout, retries, and filter combinations', async () => {
    const created = await call<Routine>(agent, 'save_routine', {
      name: 'Validation sample',
      role: 'ops',
      schedule: 'daily',
      claimed_role: 'ops',
      agent: 'ada',
    });
    await assert.rejects(
      call(agent, 'save_routine', { id: created.id, rev: created.rev, last_run_status: 'maybe', claimed_role: 'ops', agent: 'ada' }),
      (e) => /invalid_union|expected|failed/i.test(String(e)),
    );
    await assert.rejects(
      call(agent, 'save_routine', { id: created.id, rev: created.rev, timeout_seconds: 0, claimed_role: 'ops', agent: 'ada' }),
      (e) => /too_small|invalid/i.test(String(e)),
    );
    await assert.rejects(
      call(agent, 'save_routine', { id: created.id, rev: created.rev, retries: -1, claimed_role: 'ops', agent: 'ada' }),
      (e) => /too_small|invalid/i.test(String(e)),
    );
    assert.equal((await owner.fetch('/api/owner/routines?errors=1&upcoming=1')).status, 400);
    assert.equal((await owner.fetch('/api/owner/routines?errors=1&status=enabled')).status, 400);
  });

  it('applies migration 28 without rewriting existing last_run fields', () => {
    const db = openDatabase(':memory:');
    try {
      const at = '2026-12-01T00:00:00.000Z';
      db.exec('CREATE TABLE app_migration (id INTEGER PRIMARY KEY, name TEXT NOT NULL, applied_at TEXT NOT NULL)');
      for (const migration of migrations.filter((m) => m.id <= 26)) {
        if (migration.relaxForeignKeys) db.exec('PRAGMA foreign_keys = OFF');
        if (migration.sql) db.exec(migration.sql);
        if (migration.relaxForeignKeys) {
          assert.deepEqual(all(db, 'PRAGMA foreign_key_check'), []);
          db.exec('PRAGMA foreign_keys = ON');
        }
        run(db, 'INSERT INTO app_migration (id, name, applied_at) VALUES (?,?,?)', migration.id, migration.name, at);
      }
      const m27 = migrations.find((m) => m.id === 27)!;
      m27.run!(db);
      run(db, 'INSERT INTO app_migration (id, name, applied_at) VALUES (?,?,?)', m27.id, m27.name, at);
      const member = ensureOwnerMember(db).id;
      run(
        db,
        `INSERT INTO role (id, member_id, slug, name, area, setup_notes, rev, edit_any, created_at, updated_at)
         VALUES ('role_ops', ?, 'ops', 'Ops', '', '', 1, 0, ?, ?)`,
        member,
        at,
        at,
      );
      run(
        db,
        `INSERT INTO routine (id, member_id, role_id, name, schedule, timezone, status, last_run_at, last_run_result, rev, created_at, updated_at)
         VALUES ('rtn_old', ?, 'role_ops', 'Legacy', 'daily', 'UTC', 'enabled', ?, 'Legacy result', 1, ?, ?)`,
        member,
        at,
        at,
        at,
      );
      assert.equal(runAppMigrations(db), 19); // migrations 28 to 46 (46 is task assignment and closing facts, 45 is task attached documents, 44 is the agent/work-type model, #555 added 43, #544 added 42, #475 added 35, #443 added 36, #442 added 37, #456 added 38, #457 added 39, #473 added 40, #535 added 41)
      assert.equal(get<{ name: string }>(db, 'SELECT name FROM app_migration WHERE id = 28')!.name, 'routine-run-fields');
      assert.equal(get<{ name: string }>(db, 'SELECT name FROM app_migration WHERE id = 29')!.name, 'agent-capacity');
      assert.equal(get<{ name: string }>(db, 'SELECT name FROM app_migration WHERE id = 30')!.name, 'review-comment-agent');
      assert.equal(get<{ name: string }>(db, 'SELECT name FROM app_migration WHERE id = 31')!.name, 'file-links');
      assert.equal(get<{ name: string }>(db, 'SELECT name FROM app_migration WHERE id = 32')!.name, 'task-owner-read');
      assert.equal(get<{ name: string }>(db, 'SELECT name FROM app_migration WHERE id = 33')!.name, 'task-owner-read-comment');
      const row = get<{ last_run_result: string; last_run_status: string | null; next_run_at: string | null }>(
        db,
        'SELECT last_run_result, last_run_status, next_run_at FROM routine WHERE id = ?',
        'rtn_old',
      )!;
      assert.equal(row.last_run_result, 'Legacy result');
      assert.equal(row.last_run_status, null);
      assert.equal(row.next_run_at, null);
      assert.equal(get<{ n: number }>(db, 'SELECT count(*) AS n FROM routine_run')!.n, 0);
      assert.deepEqual(all(db, 'PRAGMA foreign_key_check'), []);
    } finally {
      db.close();
    }
  });

  it('defaults a new last_run_at without last_run_status to ok instead of reusing a prior failed status', async () => {
    const created = await call<Routine>(agent, 'save_routine', {
      name: 'Stale status check',
      role: 'ops',
      schedule: 'hourly',
      last_run_at: '2026-11-01T00:00:00.000Z',
      last_run_status: 'failed',
      last_run_result: 'First failure',
      claimed_role: 'ops',
      agent: 'ada',
    });
    assert.equal(created.last_run_status, 'failed');
    assert.equal(created.runs[0]!.status, 'failed');

    const next = await call<Routine>(agent, 'save_routine', {
      id: created.id,
      rev: created.rev,
      last_run_at: '2026-11-02T00:00:00.000Z',
      last_run_result: 'Recovered without status',
      claimed_role: 'ops',
      agent: 'ada',
    });
    assert.equal(next.last_run_status, 'ok');
    assert.equal(next.runs[0]!.status, 'ok');
    assert.equal(next.runs[0]!.log, 'Recovered without status');
    assert.equal(next.runs[1]!.status, 'failed');

    // Status alone updates the summary; it does not append or rewrite history.
    const statusOnly = await call<Routine>(agent, 'save_routine', {
      id: next.id,
      rev: next.rev,
      last_run_status: 'failed',
      claimed_role: 'ops',
      agent: 'ada',
    });
    assert.equal(statusOnly.last_run_status, 'failed');
    assert.equal(statusOnly.runs.length, next.runs.length);
    assert.equal(statusOnly.runs[0]!.status, 'ok');
  });

  it('clears routine project and agent references when the target is purged or deleted', async () => {
    const project = await owner.json<{ id: string }>('/api/owner/projects', {
      json: { name: 'Disposable', slug: 'disposable' },
    });
    const list = await owner.json<{ connections: { client_id: string; name: string }[] }>('/api/owner/connections');
    const grokId = list.connections.find((c) => c.name === 'Grok')!.client_id;
    const disposableAgent = await owner.json<{ id: string; slug: string }>('/api/owner/agents', {
      json: { name: 'Bea', platform: grokId, roles: ['ops'] },
    });
    const created = await call<Routine>(agent, 'save_routine', {
      name: 'Bound to disposable',
      role: 'ops',
      schedule: 'daily',
      project: 'disposable',
      for_agent: 'bea',
      claimed_role: 'ops',
      agent: 'ada',
    });
    assert.equal(created.project, 'disposable');
    assert.equal(created.agent, 'bea');

    await owner.json('/api/owner/archive', { json: { type: 'project', id: project.id } });
    const purged = await owner.json<{ deleted: boolean }>('/api/owner/purge', { json: { type: 'project', id: project.id } });
    assert.equal(purged.deleted, true);
    const afterProject = await call<Routine>(agent, 'get', { type: 'routine', id: created.id });
    assert.equal(afterProject.project, null);
    assert.equal(afterProject.agent, 'bea');
    assert.deepEqual(all(env.svc.db, 'PRAGMA foreign_key_check'), []);

    const deleted = await owner.json<{ deleted: boolean }>(`/api/owner/agents/${disposableAgent.id}`, { method: 'DELETE' });
    assert.equal(deleted.deleted, true);
    const afterAgent = await call<Routine>(agent, 'get', { type: 'routine', id: created.id });
    assert.equal(afterAgent.agent, null);
    assert.deepEqual(all(env.svc.db, 'PRAGMA foreign_key_check'), []);
  });

  it('keeps at most ROUTINE_RUN_KEEP history rows and removes them when the routine or role is purged', async () => {
    const created = await call<Routine>(agent, 'save_routine', {
      name: 'Retention check',
      role: 'ops',
      schedule: 'minutely',
      claimed_role: 'ops',
      agent: 'ada',
    });
    const memberId = ensureOwnerMember(env.svc.db).id;
    const at = '2026-10-01T00:00:00.000Z';
    for (let i = 0; i < ROUTINE_RUN_KEEP; i++) {
      const hour = String(Math.floor(i / 60)).padStart(2, '0');
      const minute = String(i % 60).padStart(2, '0');
      const stamp = `2026-10-01T${hour}:${minute}:00.000Z`;
      run(
        env.svc.db,
        `INSERT INTO routine_run (id, member_id, routine_id, ran_at, status, log, created_at) VALUES (?,?,?,?,?,?,?)`,
        `rrn_keep_${i}`,
        memberId,
        created.id,
        stamp,
        'ok',
        `seed-${i}`,
        at,
      );
    }
    assert.equal(get<{ n: number }>(env.svc.db, 'SELECT count(*) AS n FROM routine_run WHERE routine_id = ?', created.id)!.n, ROUTINE_RUN_KEEP);

    const after = await owner.json<Routine>('/api/owner/routines', {
      json: {
        id: created.id,
        rev: created.rev,
        last_run_at: '2026-10-02T00:00:00.000Z',
        last_run_status: 'ok',
        last_run_result: 'Newest',
      },
    });
    assert.equal(get<{ n: number }>(env.svc.db, 'SELECT count(*) AS n FROM routine_run WHERE routine_id = ?', created.id)!.n, ROUTINE_RUN_KEEP);
    assert.equal(after.runs[0]!.log, 'Newest');
    assert.equal(get(env.svc.db, "SELECT 1 FROM routine_run WHERE id = 'rrn_keep_0'"), undefined);

    await owner.json('/api/owner/archive', { json: { type: 'routine', id: created.id } });
    await owner.json('/api/owner/purge', { json: { type: 'routine', id: created.id } });
    assert.equal(get<{ n: number }>(env.svc.db, 'SELECT count(*) AS n FROM routine_run WHERE routine_id = ?', created.id)!.n, 0);

    await owner.json('/api/owner/roles', { json: { name: 'Temp Role', slug: 'temp-role' } });
    const roleRoutine = await owner.json<Routine>('/api/owner/routines', {
      json: {
        name: 'Role purge check',
        role: 'temp-role',
        schedule: 'daily',
        last_run_at: '2026-10-03T00:00:00.000Z',
        last_run_status: 'ok',
        last_run_result: 'once',
      },
    });
    assert.equal(get<{ n: number }>(env.svc.db, 'SELECT count(*) AS n FROM routine_run WHERE routine_id = ?', roleRoutine.id)!.n, 1);
    const roleId = get<{ id: string }>(env.svc.db, "SELECT id FROM role WHERE slug = 'temp-role'")!.id;
    await owner.json('/api/owner/archive', { json: { type: 'role', id: roleId } });
    await owner.json('/api/owner/purge', { json: { type: 'role', id: roleId } });
    assert.equal(get<{ n: number }>(env.svc.db, 'SELECT count(*) AS n FROM routine_run WHERE routine_id = ?', roleRoutine.id)!.n, 0);
    assert.equal(get(env.svc.db, 'SELECT 1 FROM routine WHERE id = ?', roleRoutine.id), undefined);
  });

  it('rejects archived or unknown project/agent, lets an agent claiming another role change a routine (decision 0014), and hides other members\' rows', async () => {
    const project = await owner.json<{ id: string }>('/api/owner/projects', {
      json: { name: 'Parked', slug: 'parked' },
    });
    await owner.json('/api/owner/archive', { json: { type: 'project', id: project.id } });
    await assert.rejects(
      () => call(agent, 'save_routine', {
        name: 'Needs parked',
        role: 'ops',
        schedule: 'daily',
        project: 'parked',
        claimed_role: 'ops',
        agent: 'ada',
      }),
      (e) => err(e).error === 'invalid' && /archived/.test(err(e).message),
    );
    await assert.rejects(
      () => call(agent, 'save_routine', {
        name: 'Needs ghost',
        role: 'ops',
        schedule: 'daily',
        project: 'no-such-project',
        claimed_role: 'ops',
        agent: 'ada',
      }),
      (e) => err(e).error === 'not_found' || /not found|invalid/i.test(err(e).message),
    );

    const list = await owner.json<{ connections: { client_id: string; name: string }[] }>('/api/owner/connections');
    const grokId = list.connections.find((c) => c.name === 'Grok')!.client_id;
    const parkedAgent = await owner.json<{ id: string }>('/api/owner/agents', {
      json: { name: 'Cora', platform: grokId, roles: ['ops'] },
    });
    run(env.svc.db, 'UPDATE agent SET archived_at = ? WHERE id = ?', '2026-10-04T00:00:00.000Z', parkedAgent.id);
    await assert.rejects(
      () => call(agent, 'save_routine', {
        name: 'Needs cora',
        role: 'ops',
        schedule: 'daily',
        for_agent: 'cora',
        claimed_role: 'ops',
        agent: 'ada',
      }),
      (e) => err(e).error === 'invalid' && /archived/.test(err(e).message),
    );
    await assert.rejects(
      () => call(agent, 'save_routine', {
        name: 'Needs nobody',
        role: 'ops',
        schedule: 'daily',
        for_agent: 'no-such-agent',
        claimed_role: 'ops',
        agent: 'ada',
      }),
      (e) => err(e).error === 'invalid' && /not found/.test(err(e).message),
    );

    await owner.json('/api/owner/roles', { json: { name: 'Helper', slug: 'helper' } });
    await owner.json(`/api/owner/connections/${encodeURIComponent(grokId)}/roles`, {
      json: { roles: ['ops', 'helper'], confirm: true },
    });
    await owner.json('/api/owner/settings/role-enforcement', { json: { mode: 'enforce', override: true } });
    const adaId = get<{ id: string }>(env.svc.db, "SELECT id FROM agent WHERE slug = 'ada'")!.id;
    const helperId = get<{ id: string }>(env.svc.db, "SELECT id FROM role WHERE slug = 'helper'")!.id;
    run(env.svc.db, 'INSERT OR IGNORE INTO agent_role (agent_id, role_id) VALUES (?, ?)', adaId, helperId);
    const owned = await call<Routine>(agent, 'save_routine', {
      name: 'Ops owned fields',
      role: 'ops',
      schedule: 'daily',
      claimed_role: 'ops',
      agent: 'ada',
    });
    // Decision 0014: a claimed role grants and refuses nothing, enforce mode decides nothing, and routines are open
    // to any agent, so a change claiming another role than the routine's goes through, even under enforce.
    const changed = await call<Routine & { warnings?: { code: string }[] }>(agent, 'save_routine', {
      id: owned.id,
      rev: owned.rev,
      project: 'atlas',
      timeout_seconds: 30,
      claimed_role: 'helper',
      agent: 'ada',
    });
    assert.deepEqual([changed.project, changed.timeout_seconds, changed.rev], ['atlas', 30, owned.rev + 1]);
    assert.ok(!changed.warnings?.some((w) => w.code === 'no_orchestrator'), 'routines are not orchestrator-only');
    await owner.json('/api/owner/settings/role-enforcement', { json: { mode: 'warn' } });

    const memberId = ensureOwnerMember(env.svc.db).id;
    const at = '2026-10-05T00:00:00.000Z';
    run(env.svc.db, `INSERT INTO member (id, name, is_owner, created_at) VALUES ('mem_other', 'Other', 0, ?)`, at);
    run(
      env.svc.db,
      `INSERT INTO role (id, member_id, slug, name, area, setup_notes, rev, edit_any, created_at, updated_at)
       VALUES ('role_other', 'mem_other', 'other', 'Other', '', '', 1, 0, ?, ?)`,
      at,
      at,
    );
    run(
      env.svc.db,
      `INSERT INTO project (id, member_id, slug, name, focus, state, repos, rev, created_at, updated_at)
       VALUES ('prj_other', 'mem_other', 'foreign', 'Foreign', '', '', '[]', 1, ?, ?)`,
      at,
      at,
    );
    run(
      env.svc.db,
      `INSERT INTO agent (id, member_id, slug, name, client_id, rev, created_at, updated_at)
       VALUES ('agt_other', 'mem_other', 'foreign-agent', 'Foreign Agent', NULL, 1, ?, ?)`,
      at,
      at,
    );
    run(
      env.svc.db,
      `INSERT INTO routine (id, member_id, role_id, name, schedule, timezone, status, rev, created_at, updated_at)
       VALUES ('rtn_other', 'mem_other', 'role_other', 'Foreign routine', 'daily', 'UTC', 'enabled', 1, ?, ?)`,
      at,
      at,
    );
    run(
      env.svc.db,
      `INSERT INTO routine_run (id, member_id, routine_id, ran_at, status, log, created_at)
       VALUES ('rrn_other', 'mem_other', 'rtn_other', ?, 'ok', 'secret', ?)`,
      at,
      at,
    );
    await assert.rejects(
      () => call(agent, 'save_routine', {
        name: 'Steal project',
        role: 'ops',
        schedule: 'daily',
        project: 'prj_other',
        claimed_role: 'ops',
        agent: 'ada',
      }),
      (e) => err(e).error === 'not_found' || /not found|invalid/i.test(err(e).message),
    );
    await assert.rejects(
      () => call(agent, 'save_routine', {
        name: 'Steal agent',
        role: 'ops',
        schedule: 'daily',
        for_agent: 'agt_other',
        claimed_role: 'ops',
        agent: 'ada',
      }),
      (e) => err(e).error === 'invalid' && /not found/.test(err(e).message),
    );
    await assert.rejects(() => call(agent, 'get', { type: 'routine', id: 'rtn_other' }), (e) => {
      const body = err(e);
      return body.error === 'not_found' || /not found/i.test(body.message);
    });
    const listed = await owner.json<{ routines: { id: string }[] }>('/api/owner/routines');
    assert.ok(!listed.routines.some((r) => r.id === 'rtn_other'));
    assert.equal(get(env.svc.db, 'SELECT 1 FROM routine_run WHERE id = ? AND member_id = ?', 'rrn_other', memberId), undefined);
  });
});

describe('routine export/import for run history and new fields (#293)', () => {
  it('round-trips routine_run and the new routine columns, and accepts an old-format export', async () => {
    const src = await startService();
    const dstNew = await startService();
    const dstOld = await startService();
    try {
      const srcOwner = (await registerOwner(src)).browser;
      await srcOwner.json('/api/owner/roles', { json: { name: 'Ops', slug: 'ops' } });
      await srcOwner.json('/api/owner/projects', { json: { name: 'Atlas', slug: 'atlas' } });
      const connected = await connectAgent(src, srcOwner, 'Grok');
      const list = await srcOwner.json<{ connections: { client_id: string; name: string }[] }>('/api/owner/connections');
      const grokId = list.connections.find((c) => c.name === 'Grok')!.client_id;
      await srcOwner.json(`/api/owner/connections/${encodeURIComponent(grokId)}/roles`, {
        json: { roles: ['ops'], confirm: true },
      });
      await srcOwner.json('/api/owner/agents', { json: { name: 'Ada', platform: grokId, roles: ['ops'] } });
      const routine = await call<Routine>(connected.client, 'save_routine', {
        name: 'Export sample',
        role: 'ops',
        schedule: '0 3 * * *',
        timezone: 'UTC',
        project: 'atlas',
        for_agent: 'ada',
        timeout_seconds: 90,
        retries: 1,
        next_run_at: '2099-06-01T03:00:00.000Z',
        last_run_at: '2026-12-01T03:00:00.000Z',
        last_run_status: 'failed',
        last_run_result: 'Export probe failed once',
        claimed_role: 'ops',
        agent: 'ada',
      });
      await call(connected.client, 'save_routine', {
        id: routine.id,
        rev: routine.rev,
        last_run_at: '2026-12-02T03:00:00.000Z',
        last_run_status: 'ok',
        last_run_result: 'Export probe recovered',
        claimed_role: 'ops',
        agent: 'ada',
      });
      await connected.client.close();

      const memberId = ensureOwnerMember(src.svc.db).id;
      const { zip } = buildExport(src.svc.db, memberId);

      const newOwner = ensureOwnerMember(dstNew.svc.db).id;
      importExport(dstNew.svc.db, newOwner, zip);
      const imported = get<{
        last_run_status: string;
        next_run_at: string;
        timeout_seconds: number;
        retries: number;
        project_id: string | null;
        agent_id: string | null;
      }>(dstNew.svc.db, 'SELECT last_run_status, next_run_at, timeout_seconds, retries, project_id, agent_id FROM routine WHERE member_id = ? AND name = ?', newOwner, 'Export sample')!;
      assert.equal(imported.last_run_status, 'ok');
      assert.equal(imported.next_run_at, '2099-06-01T03:00:00.000Z');
      assert.equal(imported.timeout_seconds, 90);
      assert.equal(imported.retries, 1);
      assert.ok(imported.project_id);
      assert.ok(imported.agent_id);
      const runs = all<{ status: string; log: string }>(
        dstNew.svc.db,
        'SELECT status, log FROM routine_run WHERE member_id = ? ORDER BY julianday(ran_at) DESC, id DESC',
        newOwner,
      );
      assert.equal(runs.length, 2);
      assert.equal(runs[0]!.status, 'ok');
      assert.equal(runs[0]!.log, 'Export probe recovered');
      assert.equal(runs[1]!.status, 'failed');
      assert.deepEqual(all(dstNew.svc.db, 'PRAGMA foreign_key_check'), []);

      const oldOwner = ensureOwnerMember(dstOld.svc.db).id;
      importExport(dstOld.svc.db, oldOwner, stripRoutineRunFields(zip));
      const legacy = get<{
        last_run_status: string | null;
        next_run_at: string | null;
        project_id: string | null;
        agent_id: string | null;
        timeout_seconds: number | null;
        retries: number | null;
      }>(dstOld.svc.db, 'SELECT last_run_status, next_run_at, project_id, agent_id, timeout_seconds, retries FROM routine WHERE member_id = ? AND name = ?', oldOwner, 'Export sample')!;
      assert.equal(legacy.last_run_status, null);
      assert.equal(legacy.next_run_at, null);
      assert.equal(legacy.project_id, null);
      assert.equal(legacy.agent_id, null);
      assert.equal(legacy.timeout_seconds, null);
      assert.equal(legacy.retries, null);
      assert.equal(get<{ n: number }>(dstOld.svc.db, 'SELECT count(*) AS n FROM routine_run WHERE member_id = ?', oldOwner)!.n, 0);
      assert.deepEqual(all(dstOld.svc.db, 'PRAGMA foreign_key_check'), []);
    } finally {
      await src.close();
      await dstNew.close();
      await dstOld.close();
    }
  });
});
