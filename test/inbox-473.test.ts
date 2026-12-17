import assert from 'node:assert/strict';
import { after, before, describe, it, test } from 'node:test';
import { unzipSync } from 'fflate';
import { get, openDatabase, run, runAppMigrations } from '../src/db/db.ts';
import { migrations } from '../src/db/schema.ts';
import { ensureOwnerMember } from '../src/domain/entities.ts';
import { call, connectAgent, registerOwner, startService, type Browser, type TestEnv } from './helpers/harness.ts';

type Client = Awaited<ReturnType<typeof connectAgent>>['client'];
type Blocked = { total: number; items: { id: string; waiting_since: string }[] };

describe('Inbox badge, blocked order and project export (#473)', () => {
  let env: TestEnv;
  let owner: Browser;
  let agent: Client;
  const who = { claimed_role: 'lead', agent: 'ada' };
  const pause = () => new Promise((r) => setTimeout(r, 5));

  before(async () => {
    env = await startService();
    owner = (await registerOwner(env)).browser;
    await owner.json('/api/owner/roles', { json: { name: 'Lead', slug: 'lead', instruction: 'Plan the work.' } });
    agent = (await connectAgent(env, owner, 'Grok')).client;
    const list = await owner.json<{ connections: { client_id: string; name: string }[] }>('/api/owner/connections');
    const id = list.connections.find((c) => c.name === 'Grok')!.client_id;
    await owner.json(`/api/owner/connections/${encodeURIComponent(id)}/roles`, { json: { roles: ['lead'], confirm: true } });
    const adaAgent = await owner.json<{ id: string }>('/api/owner/agents', { json: { name: 'Ada', platform: id, roles: ['lead'] } });
    // Agents change work types and rules only as the orchestrator (or before one is set, not at all: #565).
    await owner.json(`/api/owner/agents/${adaAgent.id}/orchestrator`, { json: { orchestrator: true } });
  });
  after(() => env.close());

  it('serves the badge count alone, equal to the Inbox count', async () => {
    const task = await call<{ id: string }>(agent, 'save_task', { title: 'Choose a date', role: 'lead', for_owner: true, ...who });
    await call(agent, 'comment_task', { id: task.id, body: 'Monday?', ...who });
    const role = await call(agent, 'get', { type: 'role', id: 'lead', ...who });
    await call(agent, 'save_role', { id: role.id, rev: role.rev, instruction: 'Plan the work. Name the reviewer.', ...who });
    const full = await owner.json<{ count: number }>('/api/owner/inbox');
    const badge = await owner.json<Record<string, unknown>>('/api/owner/inbox/count');
    assert.ok(full.count >= 1);
    assert.deepEqual(badge, { count: full.count });
  });

  it('orders blocked tasks by when they became blocked, not by their last edit', async () => {
    const block = (title: string) => call<{ id: string; rev: number }>(agent, 'save_task', { title, role: 'lead', status: 'blocked', blocking_reason: 'Waiting', ...who });
    const blocked = () => owner.json<{ blocked_tasks: Blocked }>('/api/owner/inbox').then((b) => b.blocked_tasks.items);
    const first = await block('First blocked');
    await pause();
    const second = await block('Second blocked');
    const order = async () => (await blocked()).map((i) => i.id).filter((id) => [first.id, second.id].includes(id));
    assert.deepEqual(await order(), [first.id, second.id]);
    const since = (await blocked()).find((i) => i.id === first.id)!.waiting_since;

    await pause();
    await call(agent, 'save_task', { id: first.id, rev: first.rev, description: 'More detail.', blocking_reason: 'Still waiting', ...who });
    assert.deepEqual(await order(), [first.id, second.id], 'an edit does not move a blocked task');
    assert.equal((await blocked()).find((i) => i.id === first.id)!.waiting_since, since);

    // Unblocked and blocked again, it has waited the shortest time.
    const current = await call<{ rev: number }>(agent, 'get', { type: 'task', id: first.id, ...who });
    await call(agent, 'save_task', { id: first.id, rev: current.rev, status: 'open', ...who });
    assert.ok(!(await order()).includes(first.id));
    await pause();
    const again = await call<{ rev: number }>(agent, 'get', { type: 'task', id: first.id, ...who });
    await call(agent, 'save_task', { id: first.id, rev: again.rev, status: 'blocked', blocking_reason: 'Waiting again', ...who });
    assert.deepEqual(await order(), [second.id, first.id]);
  });

  it('lists the stage setter in the readable export, and clears a stage with an empty string over MCP', async () => {
    const p = await call<{ id: string; rev: number }>(agent, 'save_project', { name: 'Exported', slug: 'exported', stage: 'idea', ...who });
    const files = unzipSync(new Uint8Array(await (await owner.fetch('/api/owner/export')).arrayBuffer()));
    const text = Buffer.from(files['projects/exported.md']!).toString('utf8');
    assert.match(text, /stage_updated_at: /);
    assert.match(text, /stage_updated_by: /);
    const cleared = await call<{ stage: string | null }>(agent, 'save_project', { id: p.id, rev: p.rev, stage: '', ...who });
    assert.equal(cleared.stage, null);
  });
});

test('migration 40 dates existing blocked tasks from the log, else their last change', () => {
  const db = openDatabase(':memory:');
  try {
    db.exec('CREATE TABLE app_migration (id INTEGER PRIMARY KEY, name TEXT NOT NULL, applied_at TEXT NOT NULL)');
    for (const m of migrations.filter((x) => x.id <= 39)) {
      if (m.sql) db.exec(m.sql);
      if (m.run) m.run(db);
      run(db, 'INSERT INTO app_migration (id, name, applied_at) VALUES (?,?,?)', m.id, m.name, '2026-12-01T00:00:00.000Z');
    }
    const member = ensureOwnerMember(db).id;
    const task = (id: string, status: string, updated: string) => run(db,
      `INSERT INTO task (id, member_id, title, description, status, created_by_kind, rev, created_at, updated_at) VALUES (?,?,?,?,?,'owner',1,'2026-01-01T00:00:00.000Z',?)`,
      id, member, id, '', status, updated);
    task('task_logged', 'blocked', '2026-03-01T00:00:00.000Z');
    task('task_unlogged', 'blocked', '2026-04-01T00:00:00.000Z');
    task('task_open', 'open', '2026-05-01T00:00:00.000Z');
    const event = (at: string, action: string, data: unknown) => run(db,
      `INSERT INTO event (member_id, at, actor_kind, entity_type, entity_id, action, summary, data) VALUES (?, ?, 'agent', 'task', 'task_logged', ?, 's', ?)`,
      member, at, action, JSON.stringify(data));
    event('2026-02-01T00:00:00.000Z', 'task.updated', { changes: { status: { from: 'open', to: 'blocked' } } });
    event('2026-03-01T00:00:00.000Z', 'task.updated', { changes: { description: { from: 'a', to: 'b' } } });
    assert.equal(runAppMigrations(db), 7); // 40, then 41 (#535), 42 (#544), 43 (#555), 44 (agent/work-type model), 45 (task attached documents) and 46 (task assignment and closing facts)
    const at = (id: string) => get<{ blocked_at: string | null }>(db, 'SELECT blocked_at FROM task WHERE id = ?', id)!.blocked_at;
    assert.equal(at('task_logged'), '2026-02-01T00:00:00.000Z');
    assert.equal(at('task_unlogged'), '2026-04-01T00:00:00.000Z');
    assert.equal(at('task_open'), null);
  } finally {
    db.close();
  }
});
