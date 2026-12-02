import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';
import { all, get, openDatabase, run, runAppMigrations } from '../src/db/db.ts';
import { migrations } from '../src/db/schema.ts';
import { ensureOwnerMember } from '../src/domain/entities.ts';
import { call, connectAgent, registerOwner, startService, type Browser, type TestEnv } from './helpers/harness.ts';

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
      assert.equal(runAppMigrations(db), 1); // migration 28
      assert.equal(get<{ name: string }>(db, 'SELECT name FROM app_migration WHERE id = 28')!.name, 'routine-run-fields');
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
});
