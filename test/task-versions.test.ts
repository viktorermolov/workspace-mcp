import assert from 'node:assert/strict';
import { test } from 'node:test';
import { all } from '../src/db/db.ts';
import { call, connectAgent, registerOwner, startService } from './helpers/harness.ts';

test('task field edits create immutable versions that compare line by line', async () => {
  const env = await startService({ adminChannel: false });
  try {
    const owner = (await registerOwner(env)).browser;
    const client = (await connectAgent(env, owner, 'Task versions')).client;
    await call(client, 'save_role', { name: 'Developer', slug: 'dev', instruction: 'Build.' });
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
