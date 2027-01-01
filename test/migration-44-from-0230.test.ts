import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import { archiveOldAuditEvents } from '../src/backup/audit-retention.ts';
import { all, get, openDatabase, run, runAppMigrations, type DB } from '../src/db/db.ts';
import { migrations, type MigrationLog } from '../src/db/schema.ts';
import { recordSignal, taskFacts, type TaskFactsInput } from '../src/domain/tracking.ts';

/**
 * Migration 44 (agent-work-type-model) on a database as 0.23.0 leaves it (migration 43): the backfill of the
 * orchestrator mark, the agents' last contact and the task delivery traces, and nothing else changes.
 * The 0.23.0 schema is built by running the migrations up to 43; rows are inserted in 0.23.0's shape.
 * Example values only.
 */

const AT = '2026-12-10T00:00:00.000Z';
const t = (minutes: number) => new Date(Date.parse(AT) + minutes * 60_000).toISOString();
const m44 = migrations.find((m) => m.id === 44)!;

/** A database at migration 43, built the way 0.23.0's runner builds it. */
function at43(): DB {
  const db = openDatabase(':memory:');
  db.exec('CREATE TABLE app_migration (id INTEGER PRIMARY KEY, name TEXT NOT NULL, applied_at TEXT NOT NULL)');
  for (const m of migrations.filter((x) => x.id <= 43)) {
    if (m.relaxForeignKeys) db.exec('PRAGMA foreign_keys = OFF');
    if (m.sql) db.exec(m.sql);
    m.run?.(db);
    if (m.relaxForeignKeys) db.exec('PRAGMA foreign_keys = ON');
    run(db, 'INSERT INTO app_migration (id, name, applied_at) VALUES (?,?,?)', m.id, m.name, AT);
  }
  return db;
}

function member(db: DB, id: string) {
  run(db, 'INSERT INTO member (id, name, is_owner, created_at) VALUES (?, ?, ?, ?)', id, `Owner ${id}`, id === 'mem_1' ? 1 : 0, AT);
}
function connection(db: DB, memberId: string, clientId: string, opts: { revoked?: boolean; mergedInto?: string; unconfirmed?: boolean } = {}) {
  run(db, 'INSERT INTO connection (client_id, member_id, name, created_at, approved_at, revoked_at, merged_into_client_id, roles_confirmed_at) VALUES (?,?,?,?,?,?,?,?)',
    clientId, memberId, `Platform ${clientId}`, AT, AT, opts.revoked ? t(1) : null, opts.mergedInto ?? null, opts.unconfirmed ? null : AT);
}
function agent(db: DB, memberId: string, id: string, clientId: string | null, slug: string, opts: { archived?: boolean } = {}) {
  run(db, 'INSERT INTO agent (id, member_id, client_id, slug, name, created_at, updated_at, archived_at) VALUES (?,?,?,?,?,?,?,?)',
    id, memberId, clientId, slug, slug.toUpperCase(), AT, AT, opts.archived ? t(2) : null);
}
function role(db: DB, memberId: string, id: string, slug: string, opts: { editAny?: boolean; archived?: boolean } = {}) {
  run(db, 'INSERT INTO role (id, member_id, slug, name, edit_any, archived_at, created_at, updated_at) VALUES (?,?,?,?,?,?,?,?)',
    id, memberId, slug, slug, opts.editAny ? 1 : 0, opts.archived ? t(3) : null, AT, AT);
}
/** Gives an agent a role and, unless told otherwise, puts the role on its platform's confirmed list too, as 0.23.0 required. */
function give(db: DB, agentId: string, roleId: string, opts: { agentListOnly?: boolean } = {}) {
  run(db, 'INSERT INTO agent_role (agent_id, role_id) VALUES (?, ?)', agentId, roleId);
  if (!opts.agentListOnly) {
    run(db, 'INSERT OR IGNORE INTO connection_role (client_id, role_id) SELECT client_id, ? FROM agent WHERE id = ? AND client_id IS NOT NULL', roleId, agentId);
  }
}
function task(db: DB, memberId: string, id: string, opts: { role?: string; agent?: string; status?: string } = {}) {
  run(db, `INSERT INTO task (id, member_id, title, status, role_id, agent_id, created_by_kind, created_at, updated_at) VALUES (?,?,?,?,?,?,'owner',?,?)`,
    id, memberId, `Task ${id}`, opts.status ?? 'open', opts.role ?? null, opts.agent ?? null, AT, AT);
}
/** Inserts an event and returns its id. */
function event(db: DB, memberId: string, at: string, entityType: string, entityId: string, action: string, agentSlug: string | null = null): number {
  return Number(run(db, `INSERT INTO event (member_id, at, actor_kind, entity_type, entity_id, action, summary, agent) VALUES (?,?,?,?,?,?,?,?)`,
    memberId, at, agentSlug ? 'agent' : 'owner', entityType, entityId, action, action, agentSlug).lastInsertRowid);
}
function webhook(db: DB, memberId: string, id: string, target: { role?: string; agent?: string }) {
  run(db, `INSERT INTO webhook (id, member_id, role_id, agent_id, url, signing_secret_enc, events, created_at, updated_at) VALUES (?,?,?,?,?,'enc','["task.assigned"]',?,?)`,
    id, memberId, target.role ?? null, target.agent ?? null, `https://hooks.example.org/${id}`, AT, AT);
}
function delivery(db: DB, memberId: string, id: string, webhookId: string, status: string, eventIds: number[], created: string, delivered: string | null = null) {
  const events = JSON.stringify(eventIds.map((e) => ({ id: e, type: 'task.assigned', at: created })));
  run(db, 'INSERT INTO webhook_delivery (id, webhook_id, member_id, status, events, attempts, next_attempt_at, created_at, delivered_at) VALUES (?,?,?,?,?,1,?,?,?)',
    id, webhookId, memberId, status, events, created, created, delivered);
}

const tables = (db: DB) => all<{ name: string }>(db, "SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%' ORDER BY name").map((r) => r.name);
const columns = (db: DB, table: string) => all<{ name: string }>(db, `PRAGMA table_info("${table}")`).map((r) => r.name);
/** Every row of every table, in the columns the table had before migration 44. */
function snapshot(db: DB): { cols: Record<string, string[]>; rows: Record<string, unknown[]> } {
  const cols: Record<string, string[]> = {};
  const rows: Record<string, unknown[]> = {};
  for (const name of tables(db)) {
    cols[name] = columns(db, name);
    rows[name] = rowsOf(db, name, cols[name]!);
  }
  return { cols, rows };
}
const rowsOf = (db: DB, table: string, cols: string[]) =>
  all(db, `SELECT ${cols.map((c) => `"${c}"`).join(',')} FROM "${table}" ORDER BY ${cols.map((_, i) => i + 1).join(',')}`).map((r) => ({ ...r }));
const orchestrators = (db: DB) => all<{ slug: string }>(db, 'SELECT slug FROM agent WHERE orchestrator = 1 ORDER BY member_id, slug').map((r) => r.slug);

/** Runs only migration 44's SQL and backfill, to read the log lines the runner writes after commit. */
function migrate44Direct(db: DB): MigrationLog[] {
  db.exec(m44.sql!);
  return m44.run!(db);
}

/** Runs migrations 44 to 46 directly: delivery traces are filled by migration 46, once each assignment's start is known. */
function migrateTo46Direct(db: DB): void {
  migrate44Direct(db);
  for (const m of migrations.filter((x) => x.id === 45 || x.id === 46)) {
    db.exec(m.sql!);
    m.run?.(db);
  }
}

/** One workspace with a sole live edit_any holder, decoys that must be skipped, webhooks, deliveries and reads. */
function workspace(db: DB) {
  member(db, 'mem_1');
  connection(db, 'mem_1', 'cli_hub');
  connection(db, 'mem_1', 'cli_field');
  connection(db, 'mem_1', 'cli_gone', { revoked: true });
  connection(db, 'mem_1', 'cli_old', { mergedInto: 'cli_field' });
  role(db, 'mem_1', 'rol_chief', 'chief', { editAny: true });
  role(db, 'mem_1', 'rol_retired', 'retired', { editAny: true, archived: true });
  role(db, 'mem_1', 'rol_builder', 'builder');
  agent(db, 'mem_1', 'agt_boss', 'cli_hub', 'boss');
  agent(db, 'mem_1', 'agt_ada', 'cli_field', 'ada');
  agent(db, 'mem_1', 'agt_bob', 'cli_field', 'bob');
  agent(db, 'mem_1', 'agt_ghost', 'cli_gone', 'ghost'); // edit_any on a revoked platform
  agent(db, 'mem_1', 'agt_twin', 'cli_old', 'twin'); // edit_any on a platform merged into another
  agent(db, 'mem_1', 'agt_past', 'cli_hub', 'past', { archived: true }); // archived agent with edit_any
  agent(db, 'mem_1', 'agt_loose', null, 'loose'); // no platform
  give(db, 'agt_boss', 'rol_chief');
  give(db, 'agt_boss', 'rol_builder');
  give(db, 'agt_ghost', 'rol_chief');
  give(db, 'agt_twin', 'rol_chief');
  give(db, 'agt_past', 'rol_chief');
  give(db, 'agt_ada', 'rol_retired'); // an archived edit_any role grants nothing
  give(db, 'agt_ada', 'rol_builder');
  give(db, 'agt_bob', 'rol_builder');
  task(db, 'mem_1', 'task_a', { role: 'rol_builder', agent: 'agt_ada' });
  task(db, 'mem_1', 'task_b', { role: 'rol_builder' });
  task(db, 'mem_1', 'task_c', { role: 'rol_builder', agent: 'agt_bob', status: 'done' });

  const e = {
    aAssigned: event(db, 'mem_1', t(10), 'task', 'task_a', 'task.created', 'boss'),
    aCommented: event(db, 'mem_1', t(11), 'task', 'task_a', 'task.commented', 'bob'),
    bAssigned: event(db, 'mem_1', t(12), 'task', 'task_b', 'task.created', 'boss'),
    cAssigned: event(db, 'mem_1', t(13), 'task', 'task_c', 'task.created'),
    role: event(db, 'mem_1', t(14), 'role', 'rol_builder', 'role.updated', 'boss'),
    goneTask: event(db, 'mem_1', t(15), 'task', 'task_deleted', 'task.created', 'boss'),
    adaLatest: event(db, 'mem_1', t(40), 'task', 'task_a', 'task.updated', 'ada'),
  };
  // Reads by poll or push (0.23.0 MCP Events): Bob's latest contact is a poll, later than any event he wrote.
  run(db, "INSERT INTO event_reader (member_id, connection_id, agent_id, name, mode, first_at, last_at) VALUES ('mem_1', 'cli_field', 'agt_bob', 'task.assigned', 'poll', ?, ?)", t(20), t(50));
  run(db, "INSERT INTO event_reader (member_id, connection_id, agent_id, name, mode, first_at, last_at) VALUES ('mem_1', 'cli_field', 'agt_ada', 'task.assigned', 'push', ?, ?)", t(20), t(30));

  webhook(db, 'mem_1', 'whk_ada', { agent: 'agt_ada' });
  webhook(db, 'mem_1', 'whk_role', { role: 'rol_builder' });
  webhook(db, 'mem_1', 'whk_bob', { agent: 'agt_bob' });
  webhook(db, 'mem_1', 'whk_sub', { agent: 'agt_ada' });
  run(db, `INSERT INTO event_subscription (webhook_id, member_id, connection_id, sub_id, name, arguments, expires_at, created_at, refreshed_at)
           VALUES ('whk_sub', 'mem_1', 'cli_field', 'sub_example', 'task.assigned', '{"for_agent":"ada"}', ?, ?, ?)`, t(9999), AT, AT);
  // Two deliveries of task_a to Ada's agent webhook; the second carries two events about the same task.
  delivery(db, 'mem_1', 'dlv_1', 'whk_ada', 'delivered', [e.aAssigned], t(10), t(10.5));
  delivery(db, 'mem_1', 'dlv_2', 'whk_ada', 'delivered', [e.aCommented, e.adaLatest], t(41), t(42));
  // Role webhook: delivered with no delivered_at (created_at is used), events about a task, a role and a deleted task.
  delivery(db, 'mem_1', 'dlv_3', 'whk_role', 'delivered', [e.bAssigned, e.role, e.goneTask], t(12));
  // Bob's webhook gave up; a pending one is not traced yet.
  delivery(db, 'mem_1', 'dlv_4', 'whk_bob', 'failed', [e.cAssigned], t(13));
  delivery(db, 'mem_1', 'dlv_5', 'whk_bob', 'pending', [e.cAssigned], t(14));
  // An MCP Events webhook subscription.
  delivery(db, 'mem_1', 'dlv_6', 'whk_sub', 'delivered', [e.bAssigned], t(12), t(12.2));
  // A delivery whose events were pruned from the log leaves no trace.
  delivery(db, 'mem_1', 'dlv_7', 'whk_ada', 'delivered', [987654], t(60), t(61));
  return e;
}

describe('migrations 44 to 48 on a 0.23.0 database (migration 43)', () => {
  it('backfills the orchestrator, last contact and delivery traces, and leaves every existing row as it was', () => {
    const db = at43();
    try {
      workspace(db);
      const before = snapshot(db);
      assert.equal(runAppMigrations(db), 5, 'migrations 44 through 48 are pending on a 0.23.0 database');
      assert.equal(get<{ name: string }>(db, 'SELECT name FROM app_migration WHERE id = 44')!.name, 'agent-work-type-model');
      assert.equal(get<{ name: string }>(db, 'SELECT name FROM app_migration WHERE id = 45')!.name, 'task-attached-documents');
      assert.equal(get<{ name: string }>(db, 'SELECT name FROM app_migration WHERE id = 46')!.name, 'task-assignment-and-closing');

      // Nothing that existed changes: every pre-existing table, row and column is identical.
      for (const [name, cols] of Object.entries(before.cols)) {
        const rows = rowsOf(db, name, cols);
        const expected = name === 'app_migration' ? before.rows[name]!.concat() : before.rows[name];
        assert.deepEqual(name === 'app_migration' ? rows.filter((r) => (r as { id: number }).id < 44) : rows, expected, `table ${name}`);
      }
      assert.deepEqual(tables(db).filter((n) => !(n in before.cols)), ['owner_push_delivery', 'owner_push_key', 'owner_push_subscription', 'task_trace'], 'only the additive delivery and notification tables');
      assert.deepEqual(all(db, 'PRAGMA foreign_key_check'), []);

      // The orchestrator: the one active agent on a live platform holding an active edit_any role.
      assert.deepEqual(orchestrators(db), ['boss']);

      // Last contact: the latest event the agent wrote, or its latest poll or push, whichever is later.
      const contact = Object.fromEntries(all<{ slug: string; last_contact_at: string | null }>(db, 'SELECT slug, last_contact_at FROM agent').map((r) => [r.slug, r.last_contact_at]));
      assert.deepEqual(contact, { boss: t(15), ada: t(40), bob: t(50), ghost: null, twin: null, past: null, loose: null });

      // Traces from delivered and failed deliveries, per task, agent ('' = role webhook), kind and channel.
      const traces = all(db, 'SELECT task_id, agent_id, kind, channel, first_at, last_at, count FROM task_trace ORDER BY task_id, agent_id, kind, channel').map((r) => ({ ...r }));
      assert.deepEqual(traces, [
        // dlv_1 + dlv_2: dlv_2 names task_a twice, but a delivery counts once per task, as the live dispatcher counts it.
        { task_id: 'task_a', agent_id: 'agt_ada', kind: 'delivered', channel: 'webhook', first_at: t(10.5), last_at: t(42), count: 2 },
        { task_id: 'task_b', agent_id: '', kind: 'delivered', channel: 'webhook', first_at: t(12), last_at: t(12), count: 1 },
        { task_id: 'task_b', agent_id: 'agt_ada', kind: 'delivered', channel: 'events_webhook', first_at: t(12.2), last_at: t(12.2), count: 1 },
        { task_id: 'task_c', agent_id: 'agt_bob', kind: 'failed', channel: 'webhook', first_at: t(13), last_at: t(13), count: 1 },
      ]);

      // New columns start at their defaults.
      assert.deepEqual(all(db, 'SELECT DISTINCT description FROM agent').map((r) => ({ ...r })), [{ description: '' }]);
      assert.deepEqual({ ...get(db, 'SELECT stale_unclaimed_hours AS h, stale_untouched_days AS d FROM member')! }, { h: 4, d: 3 });
      assert.deepEqual(all(db, 'SELECT DISTINCT documents FROM task').map((r) => ({ ...r })), [{ documents: '[]' }], 'existing tasks have no attached documents');

      // Run again: nothing is pending and nothing changes.
      const after = snapshot(db);
      assert.equal(runAppMigrations(db), 0);
      assert.deepEqual(snapshot(db), after);
    } finally {
      db.close();
    }
  });

  it('marks nobody and logs the agents when several agents hold an edit_any role, and changes nothing else', () => {
    const db = at43();
    try {
      workspace(db);
      give(db, 'agt_bob', 'rol_chief');
      const before = snapshot(db);
      const logs = migrate44Direct(db);
      assert.deepEqual(orchestrators(db), []);
      assert.deepEqual(logs, [{ msg: 'orchestrator not set: several agents hold an edit-any role; the owner ticks one on the dashboard', fields: { member: 'mem_1', agents: ['bob', 'boss'] } }]);
      for (const [name, cols] of Object.entries(before.cols)) assert.deepEqual(rowsOf(db, name, cols), before.rows[name], `table ${name}`);
    } finally {
      db.close();
    }
  });

  it('marks nobody when no agent holds an active edit_any role on a live platform, and changes nothing else', () => {
    const db = at43();
    try {
      workspace(db);
      run(db, "UPDATE role SET edit_any = 0 WHERE id = 'rol_chief'");
      const before = snapshot(db);
      const logs = migrate44Direct(db);
      assert.deepEqual(orchestrators(db), []);
      assert.ok(!logs.some((l) => l.msg.startsWith('orchestrator set')), 'no orchestrator is reported');
      assert.deepEqual(logs, [{ msg: 'orchestrator not set: no active agent on a live platform holds a confirmed edit-any role; the owner ticks one on the dashboard', fields: { member: 'mem_1' } }]);
      for (const [name, cols] of Object.entries(before.cols)) assert.deepEqual(rowsOf(db, name, cols), before.rows[name], `table ${name}`);
    } finally {
      db.close();
    }
  });

  it('counts an edit_any role only as 0.23.0 did: on the platform\'s confirmed list, with exclusive bindings respected', () => {
    const noLog = { msg: 'orchestrator not set: no active agent on a live platform holds a confirmed edit-any role; the owner ticks one on the dashboard', fields: { member: 'mem_1' } };
    const cases: { name: string; setup: (db: DB) => void; expect: string[] }[] = [
      {
        name: 'on the agent\'s own list only (a coordinator added it, the owner never confirmed it)',
        setup: (db) => { run(db, "DELETE FROM connection_role WHERE role_id = 'rol_chief'"); },
        expect: [],
      },
      {
        name: 'platform roles never confirmed',
        setup: (db) => { run(db, "UPDATE connection SET roles_confirmed_at = NULL WHERE client_id = 'cli_hub'"); },
        expect: [],
      },
      {
        name: 'role bound to another agent',
        setup: (db) => { run(db, "INSERT INTO role_binding (role_id, agent_id) VALUES ('rol_chief', 'agt_ada')"); },
        expect: [],
      },
      {
        name: 'role bound to it on a platform that is not single-agent',
        setup: (db) => { run(db, "INSERT INTO role_binding (role_id, agent_id) VALUES ('rol_chief', 'agt_boss')"); },
        expect: [],
      },
      {
        name: 'role bound to it on a confirmed single-agent platform',
        setup: (db) => {
          run(db, "INSERT INTO role_binding (role_id, agent_id) VALUES ('rol_chief', 'agt_boss')");
          run(db, "UPDATE connection SET sole_agent = 1 WHERE client_id = 'cli_hub'");
        },
        expect: ['boss'],
      },
    ];
    for (const c of cases) {
      const db = at43();
      try {
        workspace(db);
        c.setup(db);
        const logs = migrate44Direct(db);
        assert.deepEqual(orchestrators(db), c.expect, c.name);
        if (c.expect.length === 0) assert.deepEqual(logs, [noLog], c.name);
      } finally {
        db.close();
      }
    }
  });

  it('counts every failed attempt and the one successful attempt, as the live dispatcher does', () => {
    const db = at43();
    try {
      workspace(db);
      run(db, "UPDATE webhook_delivery SET attempts = 3 WHERE status = 'delivered'");
      run(db, "UPDATE webhook_delivery SET attempts = 6 WHERE status = 'failed'");
      migrateTo46Direct(db);
      const counts = all<{ task_id: string; agent_id: string; kind: string; channel: string; count: number }>(db,
        'SELECT task_id, agent_id, kind, channel, count FROM task_trace ORDER BY task_id, agent_id, kind, channel').map((r) => ({ ...r }));
      assert.deepEqual(counts, [
        { task_id: 'task_a', agent_id: 'agt_ada', kind: 'delivered', channel: 'webhook', count: 2 },
        { task_id: 'task_a', agent_id: 'agt_ada', kind: 'failed', channel: 'webhook', count: 4 },
        { task_id: 'task_b', agent_id: '', kind: 'delivered', channel: 'webhook', count: 1 },
        { task_id: 'task_b', agent_id: '', kind: 'failed', channel: 'webhook', count: 2 },
        { task_id: 'task_b', agent_id: 'agt_ada', kind: 'delivered', channel: 'events_webhook', count: 1 },
        { task_id: 'task_b', agent_id: 'agt_ada', kind: 'failed', channel: 'events_webhook', count: 2 },
        { task_id: 'task_c', agent_id: 'agt_bob', kind: 'failed', channel: 'webhook', count: 6 },
      ]);
    } finally {
      db.close();
    }
  });

  it('traces a delivery only for the task\'s current assignment and its addressee, as the live dispatcher does', () => {
    const db = at43();
    try {
      workspace(db);
      task(db, 'mem_1', 'task_d', { role: 'rol_builder', agent: 'agt_bob' });
      const created = event(db, 'mem_1', t(70), 'task', 'task_d', 'task.created', 'boss');
      // Ada was the first addressee; the owner then addressed the task to Bob.
      const readdressed = Number(run(db, `INSERT INTO event (member_id, at, actor_kind, entity_type, entity_id, action, summary, data) VALUES ('mem_1', ?, 'owner', 'task', 'task_d', 'task.updated', 'task.updated', ?)`,
        t(71), JSON.stringify({ changes: { agent_id: { from: 'agt_ada', to: 'agt_bob' } } })).lastInsertRowid);
      // Ada's webhook settled late for the first assignment, the role webhook heard the change, and Bob's webhook did too.
      delivery(db, 'mem_1', 'dlv_d1', 'whk_ada', 'delivered', [created], t(70), t(72));
      delivery(db, 'mem_1', 'dlv_d2', 'whk_role', 'delivered', [readdressed], t(71), t(71.5));
      delivery(db, 'mem_1', 'dlv_d3', 'whk_bob', 'delivered', [readdressed], t(71), t(71.6));
      migrateTo46Direct(db);
      const traces = all(db, "SELECT agent_id, kind, channel, first_at FROM task_trace WHERE task_id = 'task_d' ORDER BY agent_id, kind").map((r) => ({ ...r }));
      assert.deepEqual(traces, [{ agent_id: 'agt_bob', kind: 'delivered', channel: 'webhook', first_at: t(71.6) }]);
    } finally {
      db.close();
    }
  });

  it('does not count a late webhook outcome for an earlier assignment when the owner archived the changes of addressee', () => {
    const db = at43();
    try {
      member(db, 'mem_1');
      connection(db, 'mem_1', 'cli_field');
      role(db, 'mem_1', 'rol_builder', 'builder');
      for (const slug of ['ada', 'bob', 'cleo']) agent(db, 'mem_1', `agt_${slug}`, 'cli_field', slug);
      webhook(db, 'mem_1', 'whk_ada', { agent: 'agt_ada' });
      task(db, 'mem_1', 'task_e', { role: 'rol_builder', agent: 'agt_ada' });
      run(db, "UPDATE task SET updated_at = ? WHERE id = 'task_e'", t(20));
      // 0.23.0: created for Ada; Cleo commented; the owner moved the task to Bob and back to Ada. A new addressee alone
      // was logged only as the owner's task.updated, which audit-prune archives; task.created and agents' entries stay.
      event(db, 'mem_1', t(0), 'task', 'task_e', 'task.created');
      const stale = event(db, 'mem_1', t(5), 'task', 'task_e', 'task.commented', 'cleo');
      for (const [at, from, to] of [[t(10), 'agt_ada', 'agt_bob'], [t(20), 'agt_bob', 'agt_ada']] as const) {
        run(db, `INSERT INTO event (member_id, at, actor_kind, entity_type, entity_id, action, summary, data) VALUES ('mem_1', ?, 'owner', 'task', 'task_e', 'task.updated', 'task.updated', ?)`,
          at, JSON.stringify({ changes: { agent_id: { from, to } } }));
      }
      // Ada's webhook failed for Cleo's comment and its retry succeeded only after the task came back to her.
      delivery(db, 'mem_1', 'dlv_late', 'whk_ada', 'delivered', [stale], t(5), t(25));
      run(db, "UPDATE webhook_delivery SET attempts = 2 WHERE id = 'dlv_late'");
      // A comment of the present assignment, delivered: it still counts.
      const fresh = event(db, 'mem_1', t(30), 'task', 'task_e', 'task.commented', 'ada');
      delivery(db, 'mem_1', 'dlv_fresh', 'whk_ada', 'delivered', [fresh], t(30), t(31));
      const archive = path.join(os.tmpdir(), `m44-archive-${process.pid}-${Date.now()}.jsonl`);
      try {
        archiveOldAuditEvents(db, { kind: 'owner', memberId: 'mem_1' } as never, 1, archive);
      } finally {
        fs.rmSync(archive, { force: true });
      }
      assert.equal(all(db, "SELECT 1 FROM event WHERE entity_id = 'task_e' AND action = 'task.updated'").length, 0, 'both changes of addressee are archived');
      assert.ok(get(db, 'SELECT 1 AS x FROM event WHERE id = ?', stale), 'Cleo\'s comment is kept');
      migrateTo46Direct(db);
      const traces = all(db, "SELECT agent_id, kind, channel, first_at, last_at, count FROM task_trace WHERE task_id = 'task_e' ORDER BY kind").map((r) => ({ ...r }));
      assert.deepEqual(traces, [{ agent_id: 'agt_ada', kind: 'delivered', channel: 'webhook', first_at: t(31), last_at: t(31), count: 1 }],
        'only the delivery of the present assignment\'s comment counts; the late outcome for Cleo\'s comment is neither a delivery nor a failure');
      assert.equal(recordSignal(db, 'task_e', stale, 'agt_ada', 'delivered', 'webhook', t(40)), false, 'as live, Cleo\'s comment is not a delivery to Ada');
    } finally {
      db.close();
    }
  });

  it('stamps a batched delivery no earlier than the task\'s events in it, so a failure of the present assignment shows', () => {
    const db = at43();
    try {
      member(db, 'mem_1');
      connection(db, 'mem_1', 'cli_field');
      role(db, 'mem_1', 'rol_builder', 'builder');
      agent(db, 'mem_1', 'agt_ada', 'cli_field', 'ada');
      webhook(db, 'mem_1', 'whk_ada', { agent: 'agt_ada' });
      task(db, 'mem_1', 'task_f', { role: 'rol_builder', agent: 'agt_ada' });
      run(db, "UPDATE task SET created_at = ?, updated_at = ? WHERE id = 'task_f'", t(50), t(50));
      // 0.23.0 batched events into a pending delivery: Ada's webhook delivery was made for an earlier event, took in
      // the new task's creation and assignment while it waited, and was given up.
      const earlier = event(db, 'mem_1', t(40), 'role', 'rol_builder', 'role.updated');
      const created = event(db, 'mem_1', t(50), 'task', 'task_f', 'task.created');
      const assigned = event(db, 'mem_1', t(50), 'task', 'task_f', 'task.assigned');
      delivery(db, 'mem_1', 'dlv_batch', 'whk_ada', 'failed', [earlier, created, assigned], t(40));
      run(db, "UPDATE webhook_delivery SET attempts = 3 WHERE id = 'dlv_batch'");
      migrateTo46Direct(db);
      const row = get<TaskFactsInput>(db, "SELECT id, status, agent_id, claimed_by, claimed_agent, for_owner, assigned_at, created_at, updated_at FROM task WHERE id = 'task_f'")!;
      assert.equal(row.assigned_at, t(50));
      const traces = all(db, "SELECT agent_id, kind, channel, first_at, last_at, count FROM task_trace WHERE task_id = 'task_f'").map((r) => ({ ...r }));
      assert.deepEqual(traces, [{ agent_id: 'agt_ada', kind: 'failed', channel: 'webhook', first_at: t(50), last_at: t(50), count: 3 }],
        'the given-up delivery is stamped at its latest event about the task, not when it was made');
      const facts = taskFacts(db, 'mem_1', row, { unclaimed_hours: 24, untouched_days: 7 } as never, Date.parse(t(60)));
      assert.equal(facts.delivered, null);
      assert.equal(facts.delivery_failed_at, t(50), 'the board shows the failed signal of the present assignment');
      assert.deepEqual(facts.flags, ['undelivered']);
    } finally {
      db.close();
    }
  });

  it('counts no failure for a delivery cancelled before it was tried, and each attempt made before a cancellation, as live', () => {
    const db = at43();
    try {
      member(db, 'mem_1');
      connection(db, 'mem_1', 'cli_field');
      role(db, 'mem_1', 'rol_builder', 'builder');
      agent(db, 'mem_1', 'agt_ada', 'cli_field', 'ada');
      agent(db, 'mem_1', 'agt_bob', 'cli_field', 'bob');
      webhook(db, 'mem_1', 'whk_ada', { agent: 'agt_ada' });
      webhook(db, 'mem_1', 'whk_bob', { agent: 'agt_bob' });
      for (const [id, who] of [['task_g', 'agt_ada'], ['task_h', 'agt_bob']] as const) {
        task(db, 'mem_1', id, { role: 'rol_builder', agent: who });
        run(db, 'UPDATE task SET created_at = ?, updated_at = ? WHERE id = ?', t(50), t(50), id);
      }
      // 0.23.0 marked a pending delivery failed when the subscription was disabled or the agent was gone: Ada's was
      // cancelled before any attempt, Bob's after two failed attempts.
      const g = event(db, 'mem_1', t(50), 'task', 'task_g', 'task.assigned');
      const h = event(db, 'mem_1', t(50), 'task', 'task_h', 'task.assigned');
      delivery(db, 'mem_1', 'dlv_g', 'whk_ada', 'failed', [g], t(50));
      run(db, "UPDATE webhook_delivery SET attempts = 0, last_error = 'subscription disabled' WHERE id = 'dlv_g'");
      delivery(db, 'mem_1', 'dlv_h', 'whk_bob', 'failed', [h], t(50));
      run(db, "UPDATE webhook_delivery SET attempts = 2, last_error = 'agent gone' WHERE id = 'dlv_h'");
      migrateTo46Direct(db);
      const traces = all(db, "SELECT task_id, agent_id, kind, count FROM task_trace WHERE task_id IN ('task_g', 'task_h') ORDER BY task_id").map((r) => ({ ...r }));
      assert.deepEqual(traces, [{ task_id: 'task_h', agent_id: 'agt_bob', kind: 'failed', count: 2 }]);
    } finally {
      db.close();
    }
  });

  it('decides per workspace: each member with one holder gets its own orchestrator', () => {
    const db = at43();
    try {
      workspace(db);
      member(db, 'mem_2');
      connection(db, 'mem_2', 'cli_other');
      role(db, 'mem_2', 'rol_lead', 'lead', { editAny: true });
      agent(db, 'mem_2', 'agt_lead', 'cli_other', 'lead');
      give(db, 'agt_lead', 'rol_lead');
      // An event under the same slug in another workspace is not this agent's contact.
      event(db, 'mem_2', t(500), 'role', 'rol_lead', 'role.updated', 'boss');
      const logs = migrate44Direct(db);
      assert.deepEqual(orchestrators(db), ['boss', 'lead']);
      assert.equal(logs.filter((l) => l.msg.startsWith('orchestrator set')).length, 2);
      assert.equal(get<{ at: string }>(db, "SELECT last_contact_at AS at FROM agent WHERE id = 'agt_boss'")!.at, t(15));
      assert.equal(get<{ at: string | null }>(db, "SELECT last_contact_at AS at FROM agent WHERE id = 'agt_lead'")!.at, null);
    } finally {
      db.close();
    }
  });
});
