import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { it } from 'node:test';
import { listBackups, verifyDatabaseFile } from '../src/backup/backup.ts';
import { loadConfig } from '../src/config.ts';
import { all, get, openDatabase, run, runAppMigrations } from '../src/db/db.ts';
import { migrations } from '../src/db/schema.ts';
import { startService } from './helpers/harness.ts';

const AT = '2026-12-24T12:00:00.000Z';

it('upgrades the 0.25.2 workspace, keeps old work and delivery history, and makes a restore point', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wsmcp-upgrade-026-'));
  const config = loadConfig({ PUBLIC_URL: 'http://localhost:1', SECRET_KEY: Buffer.alloc(32, 3).toString('base64'), DATA_DIR: dir, LOG_LEVEL: 'error' });
  const old = openDatabase(config.dbPath);
  old.exec('CREATE TABLE app_migration (id INTEGER PRIMARY KEY, name TEXT NOT NULL, applied_at TEXT NOT NULL)');
  for (const m of migrations.filter((m) => m.id <= 46)) {
    if (m.relaxForeignKeys) old.exec('PRAGMA foreign_keys = OFF');
    if (m.sql) old.exec(m.sql);
    m.run?.(old);
    if (m.relaxForeignKeys) old.exec('PRAGMA foreign_keys = ON');
    run(old, 'INSERT INTO app_migration (id, name, applied_at) VALUES (?,?,?)', m.id, m.name, AT);
  }
  run(old, 'INSERT INTO member (id, name, is_owner, created_at) VALUES (?,?,1,?)', 'mem_example', 'Example owner', AT);
  run(old, 'INSERT INTO connection (client_id, member_id, name, created_at, approved_at) VALUES (?,?,?,?,?)', 'cli_example', 'mem_example', 'Example platform', AT, AT);
  run(old, 'INSERT INTO agent (id, member_id, client_id, slug, name, created_at, updated_at, orchestrator) VALUES (?,?,?,?,?,?,?,1)', 'agt_example', 'mem_example', 'cli_example', 'example', 'Example agent', AT, AT);
  run(old, "INSERT INTO task (id,member_id,title,status,agent_id,assigned_at,claimed_by,claimed_agent,created_by_kind,created_at,updated_at) VALUES (?,?,?,'in_progress',?,?,?,?,'owner',?,?)", 'tsk_example', 'mem_example', 'Keep existing work', 'agt_example', AT, 'cli_example', 'example', AT, AT);
  run(old, "INSERT INTO task_comment (id,member_id,task_id,body,actor_kind,connection_id,agent,created_at) VALUES (?,?,?,?,'agent',?,?,?)", 'cmt_example', 'mem_example', 'tsk_example', 'Work so far', 'cli_example', 'example', AT);
  run(old, "INSERT INTO task_trace (task_id, agent_id, kind, channel, first_at, last_at, count) VALUES (?,?,'delivered','webhook',?,?,1)", 'tsk_example', 'agt_example', AT, AT);
  const snapshot = (db: ReturnType<typeof openDatabase>, table: string, columns: string[]) =>
    all(db, `SELECT ${columns.join(', ')} FROM ${table} ORDER BY 1`).map((row) => ({ ...row }));
  const columns: Record<string, string[]> = {
    connection: ['client_id', 'member_id', 'name', 'approved_at'],
    agent: ['id', 'member_id', 'client_id', 'slug', 'orchestrator'],
    task: ['id', 'member_id', 'title', 'status', 'agent_id', 'claimed_by', 'claimed_agent', 'assigned_at'],
    task_comment: ['id', 'member_id', 'task_id', 'body', 'actor_kind', 'connection_id', 'agent'],
    task_trace: ['task_id', 'agent_id', 'kind', 'channel', 'first_at', 'last_at', 'count'],
  };
  const before = Object.fromEntries(Object.entries(columns).map(([table, cols]) => [table, snapshot(old, table, cols)]));
  old.close();

  let env: Awaited<ReturnType<typeof startService>> | undefined;
  try {
    env = await startService({ dataDir: dir });
    for (const [table, cols] of Object.entries(columns)) {
      assert.deepEqual(snapshot(env.svc.db, table, cols), before[table], `${table} survives the migration`);
    }
    assert.deepEqual(all(env.svc.db, 'PRAGMA foreign_key_check'), []);
    assert.equal(runAppMigrations(env.svc.db), 0, 'upgrade is already complete');
    assert.equal(get<{ id: number }>(env.svc.db, 'SELECT MAX(id) AS id FROM app_migration')!.id, 48);
    assert.deepEqual({ ...get(env.svc.db, 'SELECT kind, recipient FROM task_comment WHERE id = ?', 'cmt_example')! }, { kind: 'comment', recipient: null });
    assert.equal(get<{ n: number }>(env.svc.db, 'SELECT count(*) AS n FROM owner_push_subscription')!.n, 0, 'upgrade does not opt in any device');
    const backups = listBackups(env.config).filter((b) => b.reason === 'pre-migration');
    assert.equal(backups.length, 1);
    const backup = path.join(env.config.backupDir, backups[0]!.name);
    assert.ok(verifyDatabaseFile(backup).ok);
    const restored = openDatabase(backup);
    try {
      assert.equal(get<{ id: number }>(restored, 'SELECT MAX(id) AS id FROM app_migration')!.id, 46);
      assert.deepEqual(snapshot(restored, 'task_comment', columns.task_comment!), before.task_comment);
    } finally {
      restored.close();
    }
  } finally {
    await env?.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
