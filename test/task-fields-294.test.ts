import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { after, before, describe, it } from 'node:test';
import { strToU8, unzipSync, zipSync } from 'fflate';
import { buildExport, importExport } from '../src/backup/export.ts';
import { all, get, openDatabase, run, runAppMigrations } from '../src/db/db.ts';
import { migrations } from '../src/db/schema.ts';
import { ensureOwnerMember } from '../src/domain/entities.ts';
import { call, connectAgent, registerOwner, startService, ToolError, type Browser, type TestEnv } from './helpers/harness.ts';

const err = (e: unknown) => JSON.parse((e as ToolError).message) as { error: string; message: string };

type Task = {
  id: string;
  rev: number;
  title: string;
  status: string;
  project: string | null;
  number: number | null;
  short_id: string | null;
  reviewer: string | null;
  for_owner: boolean;
  progress: number | null;
  subtasks: { id: string; title: string; status: string }[];
};

type Project = {
  id: string;
  slug: string;
  key: string;
  rev: number;
};

type Tree = {
  tasks: { id: string; short_id: string | null; for_owner: boolean; progress: number | null }[];
};

function stripShortNumberFields(zip: Uint8Array): Uint8Array {
  const files = unzipSync(zip);
  const ws = JSON.parse(Buffer.from(files['workspace.json']!).toString()) as {
    tables: {
      project: Record<string, unknown>[];
      task: Record<string, unknown>[];
    };
  };
  ws.tables.project = ws.tables.project.map((row) => {
    const { key: _k, task_seq: _s, ...rest } = row;
    return rest;
  });
  ws.tables.task = ws.tables.task.map((row) => {
    const { number: _n, reviewer_role_id: _r, for_owner: _f, ...rest } = row;
    return rest;
  });
  const wsBytes = strToU8(JSON.stringify(ws));
  const manifest = JSON.parse(Buffer.from(files['manifest.json']!).toString()) as { files: Record<string, string> };
  manifest.files['workspace.json'] = createHash('sha256').update(wsBytes).digest('hex');
  return zipSync({ ...files, 'workspace.json': wsBytes, 'manifest.json': strToU8(JSON.stringify(manifest, null, 2)) });
}

describe('task short number, reviewer, progress, checklist-as-subtasks, and Mine (#294)', () => {
  let env: TestEnv;
  let owner: Browser;
  let agent: Awaited<ReturnType<typeof connectAgent>>['client'];

  before(async () => {
    env = await startService();
    owner = (await registerOwner(env)).browser;
    await owner.json('/api/owner/roles', { json: { name: 'Builder', slug: 'builder' } });
    await owner.json('/api/owner/roles', { json: { name: 'QA Engineer', slug: 'qa' } });
    const connected = await connectAgent(env, owner, 'Grok');
    agent = connected.client;
    const list = await owner.json<{ connections: { client_id: string; name: string }[] }>('/api/owner/connections');
    const grokId = list.connections.find((c) => c.name === 'Grok')!.client_id;
    await owner.json(`/api/owner/connections/${encodeURIComponent(grokId)}/roles`, {
      json: { roles: ['builder', 'qa'], confirm: true },
    });
    await owner.json('/api/owner/agents', { json: { name: 'Ada', platform: grokId, roles: ['builder'] } });
  });

  after(async () => {
    await env.close();
  });

  it('assigns a project key and sequential short numbers, stores reviewer and for_owner, and computes progress from subtasks', async () => {
    const project = await owner.json<Project>('/api/owner/projects', {
      json: { name: 'ClipStay', slug: 'clipstay', key: 'CS' },
    });
    assert.equal(project.key, 'CS');

    const parent = await call<Task>(agent, 'save_task', {
      title: 'Export to PDF',
      role: 'builder',
      project: 'clipstay',
      for_agent: 'ada',
      reviewer: 'qa',
      for_owner: true,
      claimed_role: 'builder',
      agent: 'ada',
    });
    assert.equal(parent.number, 1);
    assert.equal(parent.short_id, '#CS-1');
    assert.equal(parent.reviewer, 'qa');
    assert.equal(parent.for_owner, true);
    assert.equal(parent.progress, null);

    const second = await call<Task>(agent, 'save_task', {
      title: 'Second task',
      project: 'clipstay',
      role: 'builder',
      claimed_role: 'builder',
      agent: 'ada',
    });
    assert.equal(second.number, 2);
    assert.equal(second.short_id, '#CS-2');
    assert.equal(second.for_owner, false);
    assert.equal(second.reviewer, null);

    const childDone = await call<Task>(agent, 'save_task', {
      title: 'Write stylesheet',
      parent_id: parent.id,
      status: 'done', result: 'Done.',
      role: 'builder',
      claimed_role: 'builder',
      agent: 'ada',
    });
    assert.ok(childDone.id);
    await call<Task>(agent, 'save_task', {
      title: 'Wire export button',
      parent_id: parent.id,
      status: 'open',
      role: 'builder',
      claimed_role: 'builder',
      agent: 'ada',
    });

    const got = await call<Task>(agent, 'get', { type: 'task', id: parent.id });
    assert.equal(got.progress, 50);
    assert.equal(got.subtasks.length, 2);
    assert.equal(got.short_id, '#CS-1');
    assert.equal(got.reviewer, 'qa');

    const mine = await owner.json<Tree>('/api/owner/tasks?mine=1');
    assert.ok(mine.tasks.some((t) => t.id === parent.id));
    assert.ok(mine.tasks.every((t) => t.for_owner));
    assert.equal(mine.tasks.find((t) => t.id === parent.id)?.short_id, '#CS-1');
    assert.equal(mine.tasks.find((t) => t.id === parent.id)?.progress, 50);

    const allTasks = await owner.json<Tree>('/api/owner/tasks');
    assert.ok(allTasks.tasks.length > mine.tasks.length);

    const entity = await owner.json<Task>(`/api/owner/entity/task/${encodeURIComponent(parent.id)}`);
    assert.equal(entity.short_id, '#CS-1');
    assert.equal(entity.reviewer, 'qa');
    assert.equal(entity.for_owner, true);
    assert.equal(entity.progress, 50);
  });

  it('derives a project key from the slug when key is omitted', async () => {
    const project = await owner.json<Project>('/api/owner/projects', {
      json: { name: 'Page Stay', slug: 'pagestay' },
    });
    assert.match(project.key, /^[A-Z0-9]{2,5}$/);
    const task = await owner.json<Task>('/api/owner/tasks', {
      json: { title: 'Owner-created', project: 'pagestay', for_owner: true },
    });
    assert.equal(task.number, 1);
    assert.equal(task.short_id, `#${project.key}-1`);
  });

  it('rejects invalid project keys and de-duplicates a colliding preferred key', async () => {
    for (const key of ['a', 'ABCDEF', 'a-b']) {
      const res = await owner.fetch('/api/owner/projects', { json: { name: `Bad ${key}`, key } });
      assert.equal(res.status, 400, key);
      const body = (await res.json()) as { error: string; message: string };
      assert.equal(body.error, 'invalid');
      assert.match(body.message, /project key must be 2–5 uppercase letters or digits/);
    }

    const first = await owner.json<Project>('/api/owner/projects', {
      json: { name: 'Key One', slug: 'key-one', key: 'KEY1' },
    });
    assert.equal(first.key, 'KEY1');
    const second = await owner.json<Project>('/api/owner/projects', {
      json: { name: 'Key Two', slug: 'key-two', key: 'KEY1' },
    });
    assert.equal(second.key, 'KEY12');
    assert.notEqual(second.key, first.key);
  });

  it('rejects an unknown reviewer role', async () => {
    await assert.rejects(
      () =>
        call(agent, 'save_task', {
          title: 'Needs review',
          role: 'builder',
          reviewer: 'no-such-role',
          claimed_role: 'builder',
          agent: 'ada',
        }),
      (e: unknown) => {
        assert.equal(err(e).error, 'not_found');
        assert.match(err(e).message, /role not found/);
        return true;
      },
    );
  });

  it('clears task.reviewer_role_id when a reviewer-only role is purged (#394)', async () => {
    const doomed = await owner.json<{ id: string }>('/api/owner/roles', {
      json: { name: 'Doomed Reviewer', slug: 'doomed-qa' },
    });
    const task = await call<Task>(agent, 'save_task', {
      title: 'Owned by builder, reviewed by doomed-qa',
      role: 'builder',
      reviewer: 'doomed-qa',
      claimed_role: 'builder',
      agent: 'ada',
    });
    assert.equal(task.reviewer, 'doomed-qa');
    assert.equal(
      get<{ reviewer_role_id: string | null }>(env.svc.db, 'SELECT reviewer_role_id FROM task WHERE id = ?', task.id)!
        .reviewer_role_id,
      doomed.id,
    );

    await owner.json('/api/owner/archive', { json: { type: 'role', id: doomed.id } });
    const purged = await owner.json<{ deleted: boolean }>('/api/owner/purge', {
      json: { type: 'role', id: doomed.id },
    });
    assert.equal(purged.deleted, true);
    assert.equal(
      get<{ reviewer_role_id: string | null }>(env.svc.db, 'SELECT reviewer_role_id FROM task WHERE id = ?', task.id)!
        .reviewer_role_id,
      null,
    );
    const after = await call<Task>(agent, 'get', { type: 'task', id: task.id });
    assert.equal(after.reviewer, null);
    assert.deepEqual(all(env.svc.db, 'PRAGMA foreign_key_check'), []);
  });

  it('denies reviewer and for_owner edits from a caller that is not the task\'s creator, addressee or claimer, whatever role it claims (decision 0014)', async () => {
    await owner.json('/api/owner/settings/role-enforcement', { json: { mode: 'enforce', override: true } });
    try {
      const created = await call<Task>(agent, 'save_task', {
        title: 'Builder owns this',
        role: 'builder',
        claimed_role: 'builder',
        agent: 'ada',
      });
      const row = () => get<{ rev: number; reviewer_role_id: string | null; for_owner: number }>(env.svc.db, 'SELECT rev, reviewer_role_id, for_owner FROM task WHERE id = ?', created.id)!;
      const before = row();
      // A call that names no agent is not the task's addressee (Ada), so it is refused and nothing changes.
      for (const patch of [{ reviewer: 'qa' }, { for_owner: true }]) {
        await assert.rejects(
          () => call(agent, 'save_task', { id: created.id, rev: created.rev, ...patch, claimed_role: 'qa' }),
          (e: unknown) => {
            assert.equal(err(e).error, 'conflict');
            assert.match(err(e).message, /addressed to agent "ada".*named no agent/);
            return true;
          },
        );
        assert.deepEqual(row(), before, `the task changed on ${JSON.stringify(patch)}`);
      }
      // The claimed role grants and refuses nothing: the addressee may set both while claiming another role.
      const byAda = await call<Task>(agent, 'save_task', { id: created.id, rev: created.rev, reviewer: 'qa', for_owner: true, claimed_role: 'qa', agent: 'ada' });
      assert.deepEqual([byAda.reviewer, byAda.for_owner], ['qa', true]);
    } finally {
      await owner.json('/api/owner/settings/role-enforcement', { json: { mode: 'warn' } });
    }
  });

  it('keeps project keys and task numbers isolated across members', async () => {
    const at = new Date().toISOString();
    const ownerMember = ensureOwnerMember(env.svc.db).id;
    run(
      env.svc.db,
      "INSERT INTO member (id, user_id, name, is_owner, created_at) VALUES ('mem_other_294', NULL, 'Other', 0, ?)",
      at,
    );
    run(
      env.svc.db,
      `INSERT INTO project (id, member_id, slug, name, key, task_seq, focus, state, repos, rev, created_at, updated_at)
       VALUES ('proj_other_294', 'mem_other_294', 'clipstay', 'Other ClipStay', 'CS', 1, '', '', '[]', 1, ?, ?)`,
      at,
      at,
    );
    run(
      env.svc.db,
      `INSERT INTO task (
         id, member_id, title, description, status, project_id, priority, result, blocking_reason,
         created_by_kind, number, for_owner, rev, created_at, updated_at
       ) VALUES (
         'task_other_294', 'mem_other_294', 'Other task', '', 'open', 'proj_other_294', 'normal', '', '',
         'owner', 1, 0, 1, ?, ?
       )`,
      at,
      at,
    );

    const ownerProject = get<{ id: string; key: string }>(
      env.svc.db,
      'SELECT id, key FROM project WHERE member_id = ? AND slug = ?',
      ownerMember,
      'clipstay',
    )!;
    assert.equal(ownerProject.key, 'CS');
    const other = get<{ key: string; task_seq: number }>(
      env.svc.db,
      'SELECT key, task_seq FROM project WHERE id = ?',
      'proj_other_294',
    )!;
    assert.equal(other.key, 'CS');
    assert.equal(other.task_seq, 1);

    const next = await call<Task>(agent, 'save_task', {
      title: 'Owner next number',
      project: 'clipstay',
      role: 'builder',
      claimed_role: 'builder',
      agent: 'ada',
    });
    assert.ok(next.number != null && next.number >= 3);
    assert.equal(next.short_id, `#CS-${next.number}`);
    assert.equal(
      get<{ n: number }>(env.svc.db, "SELECT count(*) AS n FROM task WHERE id = 'task_other_294' AND number = 1")!.n,
      1,
    );
    assert.equal(
      get<{ n: number }>(
        env.svc.db,
        'SELECT count(*) AS n FROM project WHERE member_id = ? AND id = ?',
        ownerMember,
        'proj_other_294',
      )!.n,
      0,
    );
  });
});

describe('migration 27 and export/import for task short numbers (#294)', () => {
  it('backfills keys, collisions, numbers and task_seq without touching rev or updated_at', () => {
    const db = openDatabase(':memory:');
    try {
      const at = '2026-11-30T00:00:00.000Z';
      db.exec('CREATE TABLE app_migration (id INTEGER PRIMARY KEY, name TEXT NOT NULL, applied_at TEXT NOT NULL)');
      for (const migration of migrations.filter((m) => m.id <= 26)) {
        if (migration.sql) db.exec(migration.sql);
        run(db, 'INSERT INTO app_migration (id, name, applied_at) VALUES (?,?,?)', migration.id, migration.name, at);
      }

      run(db, "INSERT INTO member (id, name, is_owner, created_at) VALUES ('mem_1', 'Owner', 1, ?)", at);
      const projectRows: [string, string][] = [
        ['proj_clipstay', 'clipstay'],
        ['proj_clipstay2', 'clipstay-2'],
        ['proj_clip_stay', 'clip-stay'],
        ['proj_dashes', '--'],
        ['proj_a', 'a'],
        ['proj_cyrillic', 'проект'],
        ['proj_clipstay3', 'clipstay-extra'],
      ];
      for (const [id, slug] of projectRows) {
        run(
          db,
          `INSERT INTO project (id, member_id, slug, name, focus, state, repos, rev, created_at, updated_at)
           VALUES (?, 'mem_1', ?, ?, '', '', '[]', 3, ?, ?)`,
          id,
          slug,
          slug,
          at,
          '2026-11-30T01:00:00.000Z',
        );
      }

      const taskSpecs: [string, string | null, string][] = [
        ['task_1', 'proj_clipstay', '2026-11-30T00:01:00.000Z'],
        ['task_2', 'proj_clipstay', '2026-11-30T00:02:00.000Z'],
        ['task_3', 'proj_clipstay', '2026-11-30T00:03:00.000Z'],
        ['task_4', 'proj_clipstay', '2026-11-30T00:04:00.000Z'],
        ['task_5', 'proj_clipstay', '2026-11-30T00:05:00.000Z'],
        ['task_free', null, '2026-11-30T00:06:00.000Z'],
      ];
      for (const [id, projectId, created] of taskSpecs) {
        run(
          db,
          `INSERT INTO task (
             id, member_id, title, description, status, project_id, priority, result, blocking_reason,
             created_by_kind, rev, created_at, updated_at
           ) VALUES (?, 'mem_1', ?, '', 'open', ?, 'normal', '', '', 'owner', 7, ?, ?)`,
          id,
          id,
          projectId,
          created,
          '2026-11-30T02:00:00.000Z',
        );
      }

      const beforeProjects = all<{ id: string; rev: number; updated_at: string }>(
        db,
        'SELECT id, rev, updated_at FROM project ORDER BY id',
      );
      const beforeTasks = all<{ id: string; rev: number; updated_at: string }>(
        db,
        'SELECT id, rev, updated_at FROM task ORDER BY id',
      );

      assert.equal(runAppMigrations(db), 20); // task assignment and closing facts added migration 46, task attached documents added migration 45, the agent/work-type model added migration 44, #555 added migration 43, #544 added migration 42, #475 added migration 35, #443 added 36, #442 added 37, #456 added 38, #457 added 39, #473 added 40, #535 added 41
      assert.equal(get<{ name: string }>(db, 'SELECT name FROM app_migration WHERE id = 27')!.name, 'task-short-number-reviewer-owner');
      assert.equal(get<{ name: string }>(db, 'SELECT name FROM app_migration WHERE id = 28')!.name, 'routine-run-fields');
      assert.equal(get<{ name: string }>(db, 'SELECT name FROM app_migration WHERE id = 29')!.name, 'agent-capacity');
      assert.equal(get<{ name: string }>(db, 'SELECT name FROM app_migration WHERE id = 30')!.name, 'review-comment-agent');
      assert.equal(get<{ name: string }>(db, 'SELECT name FROM app_migration WHERE id = 31')!.name, 'file-links');
      assert.equal(get<{ name: string }>(db, 'SELECT name FROM app_migration WHERE id = 32')!.name, 'task-owner-read');
      assert.equal(get<{ name: string }>(db, 'SELECT name FROM app_migration WHERE id = 33')!.name, 'task-owner-read-comment');

      const keys = all<{ id: string; key: string; task_seq: number }>(
        db,
        'SELECT id, key, task_seq FROM project ORDER BY id',
      );
      assert.deepEqual(
        keys.map((p) => [p.id, p.key]),
        [
          ['proj_a', 'AX'],
          ['proj_clip_stay', 'CLI3'],
          ['proj_clipstay', 'CLIP'],
          ['proj_clipstay2', 'CLI2'],
          ['proj_clipstay3', 'CLI4'],
          ['proj_cyrillic', 'PRJ2'],
          ['proj_dashes', 'PRJ'],
        ],
      );
      assert.equal(keys.find((p) => p.id === 'proj_clipstay')!.task_seq, 5);
      assert.ok(new Set(keys.map((p) => p.key)).size === keys.length);

      const numbered = all<{ id: string; number: number | null }>(
        db,
        "SELECT id, number FROM task WHERE project_id = 'proj_clipstay' ORDER BY created_at, id",
      );
      assert.deepEqual(
        numbered.map((t) => [t.id, t.number]),
        [
          ['task_1', 1],
          ['task_2', 2],
          ['task_3', 3],
          ['task_4', 4],
          ['task_5', 5],
        ],
      );
      assert.equal(get<{ number: number | null }>(db, "SELECT number FROM task WHERE id = 'task_free'")!.number, null);

      assert.deepEqual(
        all(db, 'SELECT id, rev, updated_at FROM project ORDER BY id'),
        beforeProjects,
      );
      assert.deepEqual(
        all(db, 'SELECT id, rev, updated_at FROM task ORDER BY id'),
        beforeTasks,
      );
      assert.deepEqual(all(db, 'PRAGMA foreign_key_check'), []);
      assert.equal(runAppMigrations(db), 0);
    } finally {
      db.close();
    }
  });

  it('round-trips key, number, reviewer and for_owner through export/import, and backfills older exports', async () => {
    const src = await startService();
    const dstNew = await startService();
    const dstOld = await startService();
    try {
      const srcOwner = (await registerOwner(src)).browser;
      await srcOwner.json('/api/owner/roles', { json: { name: 'Builder', slug: 'builder' } });
      await srcOwner.json('/api/owner/roles', { json: { name: 'QA Engineer', slug: 'qa' } });
      const project = await srcOwner.json<Project>('/api/owner/projects', {
        json: { name: 'Round Trip', slug: 'round-trip', key: 'RT' },
      });
      assert.equal(project.key, 'RT');
      const task = await srcOwner.json<Task>('/api/owner/tasks', {
        json: {
          title: 'Portable task',
          project: 'round-trip',
          role: 'builder',
          reviewer: 'qa',
          for_owner: true,
        },
      });
      assert.equal(task.short_id, '#RT-1');
      assert.equal(task.reviewer, 'qa');
      assert.equal(task.for_owner, true);

      const memberId = ensureOwnerMember(src.svc.db).id;
      const { zip } = buildExport(src.svc.db, memberId);

      const newOwner = ensureOwnerMember(dstNew.svc.db).id;
      importExport(dstNew.svc.db, newOwner, zip);
      const importedProject = get<{ key: string; task_seq: number; slug: string }>(
        dstNew.svc.db,
        'SELECT key, task_seq, slug FROM project WHERE member_id = ? AND slug = ?',
        newOwner,
        'round-trip',
      )!;
      assert.equal(importedProject.key, 'RT');
      assert.equal(importedProject.task_seq, 1);
      const importedTask = get<{ number: number; for_owner: number; reviewer_role_id: string | null }>(
        dstNew.svc.db,
        'SELECT number, for_owner, reviewer_role_id FROM task WHERE member_id = ? AND title = ?',
        newOwner,
        'Portable task',
      )!;
      assert.equal(importedTask.number, 1);
      assert.equal(importedTask.for_owner, 1);
      assert.ok(importedTask.reviewer_role_id);
      const reviewerSlug = get<{ slug: string }>(
        dstNew.svc.db,
        'SELECT slug FROM role WHERE id = ?',
        importedTask.reviewer_role_id,
      )!.slug;
      assert.equal(reviewerSlug, 'qa');

      const oldOwner = ensureOwnerMember(dstOld.svc.db).id;
      importExport(dstOld.svc.db, oldOwner, stripShortNumberFields(zip));
      const backfilledProject = get<{ key: string | null; task_seq: number }>(
        dstOld.svc.db,
        'SELECT key, task_seq FROM project WHERE member_id = ? AND slug = ?',
        oldOwner,
        'round-trip',
      )!;
      assert.equal(backfilledProject.key, 'ROUN');
      assert.equal(backfilledProject.task_seq, 1);
      const backfilledTask = get<{ number: number | null; for_owner: number; reviewer_role_id: string | null }>(
        dstOld.svc.db,
        'SELECT number, for_owner, reviewer_role_id FROM task WHERE member_id = ? AND title = ?',
        oldOwner,
        'Portable task',
      )!;
      assert.equal(backfilledTask.number, 1);
      assert.equal(backfilledTask.for_owner, 0);
      assert.equal(backfilledTask.reviewer_role_id, null);

      const now = new Date().toISOString();
      run(
        dstOld.svc.db,
        `INSERT INTO task (
           id, member_id, title, description, status, project_id, priority, result, blocking_reason,
           created_by_kind, number, for_owner, rev, created_at, updated_at
         )
         SELECT 'task_follow_294', ?, 'Follow-up', '', 'open', id, 'normal', '', '', 'owner', task_seq + 1, 0, 1, ?, ?
         FROM project WHERE member_id = ? AND slug = 'round-trip'`,
        oldOwner,
        now,
        now,
        oldOwner,
      );
      run(dstOld.svc.db, "UPDATE project SET task_seq = task_seq + 1 WHERE member_id = ? AND slug = 'round-trip'", oldOwner);
      assert.equal(
        get<{ number: number }>(dstOld.svc.db, "SELECT number FROM task WHERE id = 'task_follow_294'")!.number,
        2,
      );
    } finally {
      await src.close();
      await dstNew.close();
      await dstOld.close();
    }
  });
});
