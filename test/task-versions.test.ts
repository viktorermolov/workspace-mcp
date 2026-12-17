import assert from 'node:assert/strict';
import { test } from 'node:test';
import { all, get, openDatabase, run, runAppMigrations, tx } from '../src/db/db.ts';
import { migrations } from '../src/db/schema.ts';
import { DomainError } from '../src/domain/core.ts';
import { ensureOwnerMember, saveRole } from '../src/domain/entities.ts';
import { rollback } from '../src/domain/versions.ts';
import { call, connectAgent, registerOwner, startService } from './helpers/harness.ts';

test('task field edits create immutable versions that compare line by line', async () => {
  const env = await startService({ adminChannel: false });
  try {
    const owner = (await registerOwner(env)).browser;
    const client = (await connectAgent(env, owner, 'Task versions')).client;
    await owner.json('/api/owner/roles', { json: { name: 'Developer', slug: 'dev', instruction: 'Build.' } });
    const created = await call<{ id: string; rev: number }>(client, 'save_task', {
      title: 'Ship the board',
      role: 'dev',
      description: 'First line\nKeep this',
      status: 'open',
      priority: 'normal',
    });
    assert.equal(created.rev, 1);

    const listed = await call<{ versions: { number: number }[] }>(client, 'versions', { type: 'task', id: created.id });
    assert.deepEqual(listed.versions.map((v) => v.number), [1]);
    const first = await call<{ number: number; body: string }>(client, 'versions', { type: 'task', id: created.id, action: 'get', number: 1 });
    assert.match(first.body, /^title: Ship the board$/m);
    assert.match(first.body, /^description:\nFirst line\nKeep this$/m);

    const same = await call<{ rev: number; unchanged?: boolean }>(client, 'save_task', {
      id: created.id, rev: created.rev, description: 'First line\nKeep this',
    });
    assert.equal(same.unchanged, true);
    assert.equal(same.rev, 1);
    const still = await call<{ versions: { number: number }[] }>(client, 'versions', { type: 'task', id: created.id });
    assert.deepEqual(still.versions.map((v) => v.number), [1]);

    const edited = await call<{ rev: number }>(client, 'save_task', {
      id: created.id,
      rev: created.rev,
      description: 'First line\nReplaced',
      status: 'blocked',
      blocking_reason: 'Waiting on review',
      priority: 'high',
      github_issue: { repo: 'viktorermolov/workspace-mcp', number: 209 },
    });
    assert.equal(edited.rev, 2);
    const history = await call<{ versions: { number: number }[] }>(client, 'versions', { type: 'task', id: created.id });
    assert.deepEqual(history.versions.map((v) => v.number), [2, 1]);
    const diff = await call<{ added: number; removed: number; diff: { op: string; text: string }[] }>(client, 'versions', {
      type: 'task', id: created.id, action: 'compare', from: 1, to: 2,
    });
    const lines = diff.diff.map((line) => `${line.op} ${line.text}`);
    assert.ok(lines.includes('- Keep this'));
    assert.ok(lines.includes('+ Replaced'));
    assert.ok(lines.includes('- status: open'));
    assert.ok(lines.includes('+ status: blocked'));
    assert.ok(lines.includes('+ blocking_reason: Waiting on review'));
    assert.ok(lines.some((line) => line.startsWith('+ github_issue:') && line.includes('viktorermolov/workspace-mcp') && line.includes('209')));

    const events = all<{ action: string; data: string }>(
      env.svc.db,
      "SELECT action, data FROM event WHERE entity_id = ? AND action = 'task.updated'",
      created.id,
    );
    assert.equal(events.length, 1);
    assert.equal(JSON.parse(events[0]!.data).version, 2);

    const dated = await call<{ rev: number }>(client, 'save_task', { id: created.id, rev: edited.rev, due_date: '2026-12-31' });
    assert.equal(dated.rev, 3);
    const afterDate = await call<{ versions: { number: number }[] }>(client, 'versions', { type: 'task', id: created.id });
    assert.deepEqual(afterDate.versions.map((v) => v.number), [2, 1]);
    await client.close();
  } finally {
    await env.close();
  }
});

test('migration 26 keeps version rows and review references, restores triggers and indexes, and leaves foreign keys on', () => {
  const db = openDatabase(':memory:');
  try {
    const at = '2026-11-30T00:00:00.000Z';
    db.exec('CREATE TABLE app_migration (id INTEGER PRIMARY KEY, name TEXT NOT NULL, applied_at TEXT NOT NULL)');
    for (const migration of migrations.filter((m) => m.id <= 25)) {
      if (migration.sql) db.exec(migration.sql);
      run(db, 'INSERT INTO app_migration (id, name, applied_at) VALUES (?,?,?)', migration.id, migration.name, at);
    }
    const member = ensureOwnerMember(db).id;
    const actor = { kind: 'owner' as const, memberId: member };
    const role = saveRole(db, actor, { name: 'Historian', slug: 'historian', instruction: 'Keep history.' });
    run(db, `INSERT INTO connection (client_id, member_id, name, created_at, approved_at) VALUES (?,?,?,?,?)`, 'platform', member, 'Platform', at, at);
    run(
      db,
      `INSERT INTO version (member_id, entity_type, entity_id, number, body, actor_kind, connection_id, connection_name, claimed_role, note, created_at, agent)
       VALUES (?,'role',?,2,'Keep history carefully.','agent','platform','Platform','historian',NULL,?,NULL)`,
      member,
      role.id,
      at,
    );
    run(
      db,
      `INSERT INTO version (member_id, entity_type, entity_id, number, body, actor_kind, connection_id, connection_name, claimed_role, note, created_at, agent)
       VALUES (?,'document','doc_fixture',1,'Body before migrate','owner',NULL,NULL,NULL,NULL,?,NULL)`,
      member,
      at,
    );
    const before = all<{ id: number; entity_type: string; entity_id: string; number: number; body: string }>(
      db,
      'SELECT id, entity_type, entity_id, number, body FROM version ORDER BY id',
    );
    assert.equal(before.length, 3);
    run(
      db,
      `INSERT INTO review_comment (
         id, member_id, target_type, target_id, field, body, version_id, line_start, line_end,
         quote, quote_hash, ctx_before, ctx_after, text_hash, setup_notes_id,
         anchor_version_id, anchor_line_start, anchor_line_end, anchor_state, status, rev,
         actor_kind, connection_id, connection_name, claimed_role, created_at, updated_at
       ) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
      'rc_version',
      member,
      'role',
      role.id,
      'instruction',
      'Comment on version',
      before[0]!.id,
      1,
      1,
      'Keep',
      'qh1',
      '',
      '',
      null,
      null,
      before[1]!.id,
      1,
      1,
      'exact',
      'open',
      1,
      'owner',
      null,
      null,
      null,
      at,
      at,
    );
    run(
      db,
      `INSERT INTO review_comment (
         id, member_id, target_type, target_id, field, body, version_id, line_start, line_end,
         quote, quote_hash, ctx_before, ctx_after, text_hash, setup_notes_id,
         anchor_version_id, anchor_line_start, anchor_line_end, anchor_state, status, rev,
         actor_kind, connection_id, connection_name, claimed_role, created_at, updated_at
       ) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
      'rc_anchor',
      member,
      'document',
      'doc_fixture',
      'body',
      'Comment with only an anchor',
      null,
      null,
      null,
      '',
      '',
      '',
      '',
      null,
      null,
      before[2]!.id,
      1,
      1,
      'exact',
      'open',
      1,
      'owner',
      null,
      null,
      null,
      at,
      at,
    );

    assert.equal(runAppMigrations(db), 21); // task assignment and closing facts added migration 46, task attached documents added migration 45, the agent/work-type model added migration 44, #555 added migration 43, #544 added migration 42, #475 added migration 35, #443 added 36, #442 added 37, #456 added 38, #457 added 39, #473 added 40, #535 added 41
    assert.equal(get<{ name: string }>(db, 'SELECT name FROM app_migration WHERE id = 26')!.name, 'task-versions');
    assert.equal(get<{ name: string }>(db, 'SELECT name FROM app_migration WHERE id = 27')!.name, 'task-short-number-reviewer-owner');
    assert.equal(get<{ name: string }>(db, 'SELECT name FROM app_migration WHERE id = 28')!.name, 'routine-run-fields');
    assert.equal(get<{ name: string }>(db, 'SELECT name FROM app_migration WHERE id = 29')!.name, 'agent-capacity');
    assert.equal(get<{ name: string }>(db, 'SELECT name FROM app_migration WHERE id = 30')!.name, 'review-comment-agent');
    assert.equal(get<{ name: string }>(db, 'SELECT name FROM app_migration WHERE id = 31')!.name, 'file-links');
    assert.equal(get<{ name: string }>(db, 'SELECT name FROM app_migration WHERE id = 32')!.name, 'task-owner-read');
    assert.equal(get<{ name: string }>(db, 'SELECT name FROM app_migration WHERE id = 33')!.name, 'task-owner-read-comment');
    assert.equal(get<{ name: string }>(db, 'SELECT name FROM app_migration WHERE id = 34')!.name, 'webhook-agent-target');
    assert.equal(get<{ name: string }>(db, 'SELECT name FROM app_migration WHERE id = 35')!.name, 'project-stage');

    const after = all<{ id: number; entity_type: string; entity_id: string; number: number; body: string }>(
      db,
      'SELECT id, entity_type, entity_id, number, body FROM version ORDER BY id',
    );
    assert.deepEqual(after, before);
    assert.deepEqual(all(db, 'PRAGMA foreign_key_check'), []);
    assert.equal(get<{ foreign_keys: number }>(db, 'PRAGMA foreign_keys')!.foreign_keys, 1);
    assert.equal(get<{ n: number }>(db, 'SELECT count(*) AS n FROM review_comment WHERE id = ? AND version_id = ? AND anchor_version_id = ?', 'rc_version', before[0]!.id, before[1]!.id)!.n, 1);
    assert.equal(get<{ n: number }>(db, 'SELECT count(*) AS n FROM review_comment WHERE id = ? AND version_id IS NULL AND anchor_version_id = ?', 'rc_anchor', before[2]!.id)!.n, 1);

    const triggers = all<{ name: string }>(db, "SELECT name FROM sqlite_master WHERE type = 'trigger' AND tbl_name = 'version' ORDER BY name").map((t) => t.name);
    assert.deepEqual(triggers, [
      'connection_role_observation_from_version',
      'version_immutable_delete',
      'version_immutable_update',
    ]);
    const indexes = all<{ name: string }>(db, "SELECT name FROM sqlite_master WHERE type = 'index' AND tbl_name = 'version' ORDER BY name").map((i) => i.name);
    assert.deepEqual(indexes, ['sqlite_autoindex_version_1']);

    run(
      db,
      `INSERT INTO version (member_id, entity_type, entity_id, number, body, actor_kind, connection_id, connection_name, claimed_role, created_at)
       VALUES (?,'role',?,3,'Keep history carefully and observe.','agent','platform','Platform','historian',?)`,
      member,
      role.id,
      at,
    );
    assert.ok(get(db, 'SELECT 1 FROM connection_role_observation WHERE client_id = ? AND role_id = ?', 'platform', role.id));
    assert.throws(() => run(db, 'DELETE FROM version WHERE id = ?', before[0]!.id), /immutable/);
  } finally {
    db.close();
  }
});

test('archive and purge of a task remove its versions and leave other entities alone', async () => {
  const env = await startService({ adminChannel: false });
  try {
    const owner = (await registerOwner(env)).browser;
    const client = (await connectAgent(env, owner, 'Task purge versions')).client;
    await owner.json('/api/owner/roles', { json: { name: 'Developer', slug: 'dev', instruction: 'Build.' } });
    const keptRole = await owner.json<{ id: string; rev: number }>('/api/owner/roles', {
      json: { id: (await call<{ id: string }>(client, 'get', { type: 'role', id: 'dev' })).id, rev: 1, instruction: 'Build with care.' },
    });
    const task = await call<{ id: string; rev: number }>(client, 'save_task', {
      title: 'Purge me',
      role: 'dev',
      description: 'Will be deleted',
    });
    await call(client, 'save_task', { id: task.id, rev: task.rev, description: 'Edited before purge' });
    const other = await call<{ id: string }>(client, 'save_task', { title: 'Keep me', role: 'dev', description: 'Stay' });
    const beforeRole = get<{ n: number }>(env.svc.db, "SELECT count(*) AS n FROM version WHERE entity_type = 'role' AND entity_id = ?", keptRole.id)!.n;
    const beforeOther = get<{ n: number }>(env.svc.db, "SELECT count(*) AS n FROM version WHERE entity_type = 'task' AND entity_id = ?", other.id)!.n;
    assert.ok(beforeRole >= 2);
    assert.ok(beforeOther >= 1);
    assert.ok(get<{ n: number }>(env.svc.db, "SELECT count(*) AS n FROM version WHERE entity_type = 'task' AND entity_id = ?", task.id)!.n >= 2);

    await owner.json('/api/owner/archive', { json: { type: 'task', id: task.id } });
    await owner.json('/api/owner/purge', { json: { type: 'task', id: task.id } });

    assert.equal(get<{ n: number }>(env.svc.db, "SELECT count(*) AS n FROM version WHERE entity_type = 'task' AND entity_id = ?", task.id)!.n, 0);
    assert.equal(get<{ n: number }>(env.svc.db, "SELECT count(*) AS n FROM version WHERE entity_type = 'task' AND entity_id = ?", other.id)!.n, beforeOther);
    assert.equal(get<{ n: number }>(env.svc.db, "SELECT count(*) AS n FROM version WHERE entity_type = 'role' AND entity_id = ?", keptRole.id)!.n, beforeRole);
    await client.close();
  } finally {
    await env.close();
  }
});

test('a versioned edit of a task with no versions yet writes the starting-state version, then the edit', async () => {
  const env = await startService({ adminChannel: false });
  try {
    const owner = (await registerOwner(env)).browser;
    const client = (await connectAgent(env, owner, 'Task baseline version')).client;
    await owner.json('/api/owner/roles', { json: { name: 'Developer', slug: 'dev', instruction: 'Build.' } });
    const created = await call<{ id: string; rev: number }>(client, 'save_task', {
      title: 'Pre-existing',
      role: 'dev',
      description: 'Original body',
      status: 'open',
      priority: 'normal',
    });
    tx(env.svc.db, () => {
      run(env.svc.db, 'INSERT OR IGNORE INTO purge_guard (id) VALUES (1)');
      run(env.svc.db, "DELETE FROM version WHERE entity_type = 'task' AND entity_id = ?", created.id);
      run(env.svc.db, 'DELETE FROM purge_guard');
      run(env.svc.db, 'UPDATE task SET current_version = NULL WHERE id = ?', created.id);
    });
    assert.equal(get<{ n: number }>(env.svc.db, "SELECT count(*) AS n FROM version WHERE entity_type = 'task' AND entity_id = ?", created.id)!.n, 0);

    const edited = await call<{ rev: number }>(client, 'save_task', {
      id: created.id,
      rev: created.rev,
      description: 'Edited body',
    });
    assert.equal(edited.rev, 2);
    const history = await call<{ versions: { number: number }[] }>(client, 'versions', { type: 'task', id: created.id });
    assert.deepEqual(history.versions.map((v) => v.number), [2, 1]);
    const first = await call<{ number: number; body: string; note: string | null }>(client, 'versions', {
      type: 'task', id: created.id, action: 'get', number: 1,
    });
    const second = await call<{ number: number; body: string; note: string | null }>(client, 'versions', {
      type: 'task', id: created.id, action: 'get', number: 2,
    });
    assert.equal(first.note, 'State before the first versioned edit');
    assert.match(first.body, /^description:\nOriginal body$/m);
    assert.equal(second.note, null);
    assert.match(second.body, /^description:\nEdited body$/m);
    await client.close();
  } finally {
    await env.close();
  }
});

test('versions rollback with type=task is rejected', async () => {
  const env = await startService({ adminChannel: false });
  try {
    const owner = (await registerOwner(env)).browser;
    const client = (await connectAgent(env, owner, 'Task rollback reject')).client;
    await owner.json('/api/owner/roles', { json: { name: 'Developer', slug: 'dev', instruction: 'Build.' } });
    const task = await call<{ id: string; rev: number }>(client, 'save_task', {
      title: 'No rollback',
      role: 'dev',
      description: 'Stay as written',
    });
    await call(client, 'save_task', { id: task.id, rev: task.rev, description: 'Changed' });
    const db = env.svc.db;
    const actor = { kind: 'owner' as const, memberId: get<{ id: string }>(db, 'SELECT id FROM member WHERE is_owner = 1')!.id };
    assert.throws(
      () => rollback(db, actor, 'task', task.id, 1, undefined),
      (e: unknown) => e instanceof DomainError && e.code === 'invalid' && /Task versions stay immutable/.test(e.message),
    );
    await assert.rejects(
      owner.json('/api/owner/rollback', { json: { type: 'task', id: task.id, to_version: 1 } }),
      (e: unknown) => e instanceof Error && /Task versions stay immutable/.test(e.message),
    );
    const still = await call<{ versions: { number: number }[] }>(client, 'versions', { type: 'task', id: task.id });
    assert.deepEqual(still.versions.map((v) => v.number), [2, 1]);
    await client.close();
  } finally {
    await env.close();
  }
});
