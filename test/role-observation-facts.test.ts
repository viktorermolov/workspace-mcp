import assert from 'node:assert/strict';
import { it } from 'node:test';
import { strFromU8, unzipSync } from 'fflate';
import { buildExport } from '../src/backup/export.ts';
import { connectionAccessView } from '../src/domain/access.ts';
import { ensureOwnerMember, purge, saveRole, setArchived } from '../src/domain/entities.ts';
import { all, openDatabase, run, runAppMigrations } from '../src/db/db.ts';
import { migrations } from '../src/db/schema.ts';

it('backfills role observations from all four sources, scoped to the stable platform and known role', () => {
  const db = openDatabase(':memory:');
  try {
    const at = '2026-11-30T00:00:00.000Z';
    db.exec('CREATE TABLE app_migration (id INTEGER PRIMARY KEY, name TEXT NOT NULL, applied_at TEXT NOT NULL)');
    for (const migration of migrations.filter((m) => m.id < 23)) {
      // A fresh empty fixture has no connections for the historical repair callbacks.
      if (migration.sql) db.exec(migration.sql);
      run(db, 'INSERT INTO app_migration (id, name, applied_at) VALUES (?,?,?)', migration.id, migration.name, at);
    }
    const member = ensureOwnerMember(db).id;
    const actor = { kind: 'owner' as const, memberId: member };
    for (const name of ['Event', 'Version', 'Comment', 'Checkpoint', 'Later']) saveRole(db, actor, { name });
    const target = saveRole(db, actor, { name: 'Unclaimed' });
    for (const id of ['platform', 'other']) {
      run(db, 'INSERT INTO connection (client_id, member_id, name, created_at, approved_at) VALUES (?,?,?,?,?)', id, member, id, at, at);
    }

    const event = (slug: string, cid = 'platform') => run(db, `INSERT INTO event (member_id, at, actor_kind, connection_id, claimed_role, entity_type, action, summary)
      VALUES (?,?,'agent',?,?,'task','task.fixture','Role observation')`, member, at, cid, slug);
    event('event');
    event('not-a-role');
    event('later', 'other');
    run(db, `INSERT INTO version (member_id, entity_type, entity_id, number, body, actor_kind, connection_id, claimed_role, created_at)
      VALUES (?,'role',?,1,'Synthetic version','agent','platform','version',?)`, member, target.id, at);
    run(db, `INSERT INTO task (id, member_id, title, status, priority, created_by_kind, rev, created_at, updated_at)
      VALUES ('task_fixture',?,'Synthetic task','open','normal','owner',1,?,?)`, member, at, at);
    run(db, `INSERT INTO task_comment (id, member_id, task_id, body, actor_kind, connection_id, claimed_role, created_at)
      VALUES ('comment_fixture',?,'task_fixture','Synthetic comment','agent','platform','comment',?)`, member, at);
    run(db, `INSERT INTO checkpoint (id, member_id, role_id, done, stopped_at, next, actor_kind, connection_id, claimed_role, created_at)
      VALUES ('checkpoint_fixture',?,?,'Worked','Stopped','Next','agent','platform','checkpoint',?)`, member, target.id, at);
    assert.equal(runAppMigrations(db), migrations.filter((m) => m.id >= 23).length);

    const observed = (cid: string) => all<{ slug: string }>(db, `SELECT r.slug FROM connection_role_observation o
      JOIN role r ON r.id=o.role_id WHERE o.client_id=? ORDER BY r.slug`, cid).map((r) => r.slug);
    assert.deepEqual(observed('platform'), ['checkpoint', 'comment', 'event', 'version']);
    assert.deepEqual(observed('other'), ['later']);

    event('later');
    event('later');
    event('still-unknown');
    assert.deepEqual(observed('platform'), ['checkpoint', 'comment', 'event', 'later', 'version']);
    // A rename keeps the same role ID; future suggestions use the current name and do not grant access.
    const latest = all<{ id: string; rev: number }>(db, "SELECT id, rev FROM role WHERE slug = 'later'")[0]!;
    saveRole(db, actor, { id: latest.id, rev: latest.rev, slug: 'renamed' });
    const access = connectionAccessView(db, member, 'platform');
    assert.equal(access.roles_confirmed, false);
    assert.ok(access.roles.some((r) => r.slug === 'renamed' && r.source === 'suggested'));
    assert.ok(access.roles.every((r) => r.source === 'suggested'));
    const zipped = unzipSync(buildExport(db, member).zip);
    const portableTables = JSON.parse(strFromU8(zipped['workspace.json']!)).tables;
    assert.equal(Object.hasOwn(portableTables, 'connection_role_observation'), false);
    setArchived(db, actor, 'role', latest.id, true);
    assert.ok(!connectionAccessView(db, member, 'platform').roles.some((r) => r.slug === 'renamed'));
    purge(db, actor, 'role', latest.id);
    assert.ok(!observed('platform').includes('renamed') && !observed('other').includes('renamed'));
  } finally {
    db.close();
  }
});
