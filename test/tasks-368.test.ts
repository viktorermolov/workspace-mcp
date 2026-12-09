import assert from 'node:assert/strict';
import { test } from 'node:test';
import { get, run } from '../src/db/db.ts';
import { registerOwner, startService } from './helpers/harness.ts';

type Tree = { tasks: { id: string; project: string | null }[]; issues: { id: string }[] };

test('the owner task list filters on "No project" (#368)', async () => {
  const env = await startService({ adminChannel: false });
  try {
    const owner = (await registerOwner(env)).browser;
    const project = await owner.json<{ id: string }>('/api/owner/projects', { json: { name: 'Atlas', slug: 'atlas' } });
    const inProject = await owner.json<{ id: string }>('/api/owner/tasks', { json: { title: 'Plan the launch', project: project.id } });
    const loose = await owner.json<{ id: string }>('/api/owner/tasks', { json: { title: 'Water the plants' } });

    // Mirrored issues follow the same rule: an issue of a repository with no project is "No project".
    const memberId = (await owner.json<{ member_id: string }>('/api/owner/me')).member_id;
    const at = new Date().toISOString();
    run(env.svc.db, 'INSERT INTO github_repo (member_id, full_name, created_at) VALUES (?, ?, ?)', memberId, 'example/loose', at);
    run(env.svc.db, 'INSERT INTO github_repo (member_id, full_name, project_id, created_at) VALUES (?, ?, ?, ?)', memberId, 'example/atlas', project.id, at);
    for (const [id, repo] of [['gh_loose_1', 'example/loose'], ['gh_atlas_1', 'example/atlas']] as const) {
      const repoId = get<{ id: number }>(env.svc.db, 'SELECT id FROM github_repo WHERE full_name = ?', repo)!.id;
      run(env.svc.db, `INSERT INTO github_issue (id, member_id, repo_id, number, title, state, url, created_at, updated_at, synced_at)
        VALUES (?, ?, ?, 1, 'Example issue', 'open', 'https://github.com/example/issues/1', ?, ?, ?)`, id, memberId, repoId, at, at, at);
    }

    const none = await owner.json<Tree>('/api/owner/tasks?project=-');
    assert.deepEqual(none.tasks.map((t) => t.id), [loose.id]);
    assert.deepEqual(none.issues.map((i) => i.id), ['gh_loose_1']);

    const atlas = await owner.json<Tree>('/api/owner/tasks?project=atlas');
    assert.deepEqual(atlas.tasks.map((t) => t.id), [inProject.id]);
    assert.deepEqual(atlas.issues.map((i) => i.id), ['gh_atlas_1']);

    const everything = await owner.json<Tree>('/api/owner/tasks');
    assert.deepEqual(everything.tasks.map((t) => t.id).sort(), [inProject.id, loose.id].sort());
    assert.equal(everything.issues.length, 2);
  } finally {
    await env.close();
  }
});
