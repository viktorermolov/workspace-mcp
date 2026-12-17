import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, before, describe, it } from 'node:test';
import { archiveOldAuditEvents } from '../src/backup/audit-retention.ts';
import { all, get, openDatabase, run, type DB } from '../src/db/db.ts';
import { migrations } from '../src/db/schema.ts';
import { getRules } from '../src/domain/entities.ts';
import { assignmentStartId, recordSignal } from '../src/domain/tracking.ts';
import { call, connectAgent, registerOwner, startService, type Browser, type TestEnv } from './helpers/harness.ts';

/**
 * Three pre-release fixes on top of decision 0014 (#565):
 * 1. Delivery, reads, the claim and the "not taken in time" flag count from the current assignment only.
 * 2. Who closed a task and when are facts recorded at the status change; done needs a result.
 * 3. While no orchestrator is in place, only the owner changes the working rules, work types and existing projects;
 *    any agent may still create a plain project.
 * Example values only.
 */

type Client = Awaited<ReturnType<typeof connectAgent>>['client'];
type Facts = { flags: string[]; delivered: { channel: string } | null; seen_at: string | null; claimed_at: string | null };
type Board = {
  agents: { slug: string; tasks: { id: string; facts: Facts }[] }[];
  unaddressed: { id: string }[];
  for_owner: { id: string }[];
  closed: { id: string; result: string | null; by: string | null; closed_at: string }[];
};
const HOUR = 3_600_000;
const errorOf = async (p: Promise<unknown>) => {
  try {
    await p;
  } catch (e) {
    const m = (e as Error).message;
    const json = m.slice(m.indexOf('{'));
    return JSON.parse(json) as { error: string; message: string; no_orchestrator?: boolean };
  }
  throw new Error('expected an error');
};

async function setUp(opts: { orchestrator: boolean }) {
  const env = await startService();
  const owner = (await registerOwner(env)).browser;
  const alpha = (await connectAgent(env, owner, 'Alpha')).client;
  const beta = (await connectAgent(env, owner, 'Beta')).client;
  const { connections } = await owner.json<{ connections: { client_id: string; name: string }[] }>('/api/owner/connections');
  const ids = Object.fromEntries(connections.map((c) => [c.name, c.client_id]));
  for (const name of ['Code', 'Review']) await owner.json('/api/owner/roles', { json: { name, instruction: `${name} instruction.` } });
  await owner.json('/api/owner/projects', { json: { name: 'Atlas' } });
  const agentIds: Record<string, string> = {};
  for (const [name, platform] of [['Cora', 'Alpha'], ['Remy', 'Alpha'], ['Arina', 'Beta']] as const) {
    agentIds[name.toLowerCase()] = (await owner.json<{ id: string }>('/api/owner/agents', { json: { name, platform: ids[platform] } })).id;
  }
  if (opts.orchestrator) await owner.json(`/api/owner/agents/${agentIds.cora}/orchestrator`, { json: { orchestrator: true } });
  return { env, owner, alpha, beta, agentIds };
}

describe('facts count from the current assignment, and closing is recorded (#565)', () => {
  let env: TestEnv;
  let owner: Browser;
  let alpha: Client;
  let beta: Client;
  const cora = { agent: 'cora' };
  const remy = { agent: 'remy' };
  const arina = { agent: 'arina' };
  const board = () => owner.json<Board>('/api/owner/board');
  const onBoard = (b: Board, slug: string, id: string) => b.agents.find((a) => a.slug === slug)?.tasks.find((t) => t.id === id);
  const row = (id: string) => ({ ...get<{ assigned_at: string | null; closed_at: string | null; closed_by: string | null; status: string }>(env.svc.db, 'SELECT assigned_at, closed_at, closed_by, status FROM task WHERE id = ?', id)! });
  const rev = (id: string) => get<{ rev: number }>(env.svc.db, 'SELECT rev FROM task WHERE id = ?', id)!.rev;
  /** Moves every recorded time of a task into the past. The log is append-only, so its trigger is lifted for the update only. */
  const age = (taskId: string, ms: number) => {
    const db = env.svc.db;
    const s = (col: string) => `strftime('%Y-%m-%dT%H:%M:%fZ', julianday(${col}) - ${ms / 86_400_000})`;
    db.exec('DROP TRIGGER event_immutable_update');
    try {
      run(db, `UPDATE event SET at = ${s('at')} WHERE entity_type = 'task' AND entity_id = ?`, taskId);
    } finally {
      db.exec("CREATE TRIGGER event_immutable_update BEFORE UPDATE ON event BEGIN SELECT RAISE(ABORT, 'the log is append-only'); END;");
    }
    run(db, `UPDATE task SET created_at = ${s('created_at')}, updated_at = ${s('updated_at')}, assigned_at = ${s('assigned_at')}, closed_at = ${s('closed_at')} WHERE id = ?`, taskId);
    run(db, `UPDATE task_comment SET created_at = ${s('created_at')} WHERE task_id = ?`, taskId);
    run(db, `UPDATE task_trace SET first_at = ${s('first_at')}, last_at = ${s('last_at')} WHERE task_id = ?`, taskId);
  };

  before(async () => {
    ({ env, owner, alpha, beta } = await setUp({ orchestrator: true }));
  });
  after(async () => {
    await alpha?.close();
    await beta?.close();
    await env?.close();
  });

  describe('1. delivery and reads after a reassignment', () => {
    it('an older read by the new assignee shows no delivery, read or "not taken in time" on the new assignment', async () => {
      const t = await call<{ id: string; rev: number }>(alpha, 'save_task', { title: 'Reassigned: read earlier', for_agent: 'remy', ...cora });
      await call(beta, 'get', { type: 'task', id: t.id, ...arina });
      age(t.id, 5 * HOUR);
      const before = row(t.id).assigned_at!;
      await call(alpha, 'save_task', { id: t.id, rev: rev(t.id), for_agent: 'arina', ...cora });
      assert.ok(row(t.id).assigned_at! > before, 'the new assignment has its own start');
      assert.equal(all(env.svc.db, 'SELECT 1 FROM task_trace WHERE task_id = ?', t.id).length, 0, 'telemetry of the old assignment is dropped');
      let facts = onBoard(await board(), 'arina', t.id)!.facts;
      assert.deepEqual(facts, { ...facts, flags: [], delivered: null, seen_at: null, claimed_at: null }, 'nothing has reached arina yet');

      age(t.id, 5 * HOUR);
      facts = onBoard(await board(), 'arina', t.id)!.facts;
      assert.deepEqual(facts.flags, ['undelivered'], 'no signal since the assignment: undelivered, not "not taken in time"');

      await call(beta, 'get', { type: 'task', id: t.id, ...arina });
      facts = onBoard(await board(), 'arina', t.id)!.facts;
      assert.equal(facts.delivered!.channel, 'get');
      assert.ok(facts.seen_at);
      assert.deepEqual(facts.flags, [], 'just delivered, so the claim timer starts now');
    });

    it('a claim and a read from before a reassignment do not count for the agent the task comes back to', async () => {
      const t = await call<{ id: string }>(alpha, 'save_task', { title: 'Reassigned: back and forth', for_agent: 'arina', ...cora });
      await call(beta, 'get', { type: 'task', id: t.id, ...arina });
      age(t.id, 2 * HOUR);
      await call(alpha, 'save_task', { id: t.id, rev: rev(t.id), for_agent: 'remy', ...cora });
      await call(alpha, 'save_task', { id: t.id, rev: rev(t.id), for_agent: 'arina', ...cora });
      const facts = onBoard(await board(), 'arina', t.id)!.facts;
      assert.equal(facts.delivered, null);
      assert.equal(facts.seen_at, null);
    });

    it('a change of work type is a new assignment too', async () => {
      const t = await call<{ id: string }>(alpha, 'save_task', { title: 'Reassigned: role', role: 'code', for_agent: 'remy', ...cora });
      await call(alpha, 'get', { type: 'task', id: t.id, ...remy });
      const before = row(t.id).assigned_at!;
      await new Promise((r) => setTimeout(r, 5));
      await call(alpha, 'save_task', { id: t.id, rev: rev(t.id), role: 'review', ...cora });
      assert.ok(row(t.id).assigned_at! > before);
      assert.equal(onBoard(await board(), 'remy', t.id)!.facts.seen_at, null);
    });

    it('a new work type for the agent that holds the task keeps its claim and when it was taken', async () => {
      const t = await call<{ id: string }>(alpha, 'save_task', { title: 'Claimed, then new role', role: 'code', for_agent: 'remy', ...cora });
      await call(alpha, 'claim_task', { id: t.id, ...remy });
      const taken = onBoard(await board(), 'remy', t.id)!.facts.claimed_at;
      assert.ok(taken);
      await new Promise((r) => setTimeout(r, 5));
      await call(alpha, 'save_task', { id: t.id, rev: rev(t.id), role: 'review', ...cora });
      assert.ok(row(t.id).assigned_at! > taken!, 'the work type change starts a new assignment');
      assert.equal(row(t.id).status, 'in_progress');
      assert.equal(onBoard(await board(), 'remy', t.id)!.facts.claimed_at, taken, 'the claim still held is shown with its time');
    });

    it('an edit that keeps the addressee keeps the facts', async () => {
      const t = await call<{ id: string }>(alpha, 'save_task', { title: 'Kept: edit', for_agent: 'remy', ...cora });
      await call(alpha, 'get', { type: 'task', id: t.id, ...remy });
      const before = row(t.id).assigned_at;
      await call(alpha, 'save_task', { id: t.id, rev: rev(t.id), title: 'Kept: edit, renamed', ...cora });
      assert.equal(row(t.id).assigned_at, before);
      assert.ok(onBoard(await board(), 'remy', t.id)!.facts.seen_at);
    });
  });

  describe('2. who closed a task and when', () => {
    it('the owner taking an agent\'s task moves it off the agent\'s column, and closing it is recorded as the owner\'s', async () => {
      const t = await call<{ id: string }>(alpha, 'save_task', { title: 'Owner takes it', for_agent: 'remy', ...cora });
      assert.ok(onBoard(await board(), 'remy', t.id));
      await owner.json(`/api/owner/tasks/${t.id}/claim`, { json: {} });
      let b = await board();
      assert.equal(onBoard(b, 'remy', t.id), undefined, 'not in the agent\'s column once the owner holds it');
      assert.ok(b.for_owner.some((x) => x.id === t.id));
      await owner.json('/api/owner/tasks', { json: { id: t.id, rev: rev(t.id), status: 'done', result: 'Did it myself.' } });
      const r = row(t.id);
      assert.equal(r.closed_by, 'owner');
      assert.ok(r.closed_at);
      b = await board();
      const c = b.closed.find((x) => x.id === t.id)!;
      assert.deepEqual([c.by, c.closed_at, c.result], ['owner', r.closed_at, 'Did it myself.']);
      const view = await call<{ closed?: { at: string; by: string } }>(alpha, 'get', { type: 'task', id: t.id, ...remy });
      assert.deepEqual(view.closed, { at: r.closed_at, by: 'owner' }, 'the task view shows it too');
    });

    it('the owner closing an agent\'s task without taking it is the owner\'s closing, not the agent\'s', async () => {
      const t = await call<{ id: string }>(alpha, 'save_task', { title: 'Owner closes directly', for_agent: 'remy', ...cora });
      await call(alpha, 'claim_task', { id: t.id, ...remy });
      await owner.json('/api/owner/tasks', { json: { id: t.id, rev: rev(t.id), status: 'cancelled' } });
      assert.equal(row(t.id).closed_by, 'owner');
      assert.equal((await board()).closed.find((x) => x.id === t.id)!.by, 'owner');
    });

    it('the closing time stays when the closed task is edited later, and a reopen clears it', async () => {
      const t = await call<{ id: string }>(alpha, 'save_task', { title: 'Close then edit', for_agent: 'remy', ...cora });
      await call(alpha, 'save_task', { id: t.id, rev: rev(t.id), status: 'done', result: 'Shipped.', ...remy });
      const closed = row(t.id);
      assert.deepEqual([closed.closed_by, closed.status], ['remy', 'done']);
      await new Promise((r) => setTimeout(r, 5));
      await call(alpha, 'save_task', { id: t.id, rev: rev(t.id), title: 'Close then edit (renamed)', ...cora });
      await call(alpha, 'comment_task', { id: t.id, body: 'Noted.', ...cora });
      assert.equal(row(t.id).closed_at, closed.closed_at, 'a later edit is not the closing');
      assert.equal(row(t.id).closed_by, 'remy', 'nor is its author the closer');
      await call(alpha, 'save_task', { id: t.id, rev: rev(t.id), status: 'open', ...cora });
      assert.deepEqual([row(t.id).closed_at, row(t.id).closed_by], [null, null]);
      assert.equal((await call<{ closed?: unknown }>(alpha, 'get', { type: 'task', id: t.id, ...cora })).closed, undefined);
      await call(alpha, 'save_task', { id: t.id, rev: rev(t.id), status: 'cancelled', ...cora });
      assert.equal(row(t.id).closed_by, 'cora');
    });

    it('a task created closed records its closing at creation', async () => {
      const t = await call<{ id: string }>(alpha, 'save_task', { title: 'Born done', status: 'done', result: 'Already handled.', ...cora });
      const r = row(t.id);
      assert.equal(r.closed_by, 'cora');
      assert.ok(r.closed_at);
    });

    it('renaming the agent that closed a task moves its closings to the new short name', async () => {
      const ag = await owner.json<{ id: string; slug: string; rev: number }>('/api/owner/agents', { json: { name: 'Nell', platform: (await owner.json<{ connections: { client_id: string; name: string }[] }>('/api/owner/connections')).connections.find((c) => c.name === 'Alpha')!.client_id } });
      const t = await call<{ id: string }>(alpha, 'save_task', { title: 'Closed by Nell', status: 'done', result: 'Done by Nell.', agent: 'nell' });
      assert.equal(row(t.id).closed_by, 'nell');
      const current = await owner.json<{ rev: number }>(`/api/owner/agents/${ag.id}`);
      await owner.json('/api/owner/agents', { json: { id: ag.id, rev: current.rev, slug: 'nell-2' } });
      assert.equal(row(t.id).closed_by, 'nell-2');
      assert.equal((await call<{ closed: { by: string } }>(alpha, 'get', { type: 'task', id: t.id, ...cora })).closed.by, 'nell-2');
    });

    it('done needs a result; cancelled does not', async () => {
      for (const result of [undefined, '', '   ']) {
        const e = await errorOf(call(alpha, 'save_task', { title: 'Done without result', status: 'done', ...(result === undefined ? {} : { result }), ...cora }));
        assert.equal(e.error, 'invalid', JSON.stringify(result));
        assert.match(e.message, /result is required when status is done/);
      }
      const t = await call<{ id: string }>(alpha, 'save_task', { title: 'Needs a result', for_agent: 'remy', ...cora });
      let e = await errorOf(call(alpha, 'save_task', { id: t.id, rev: rev(t.id), status: 'done', ...remy }));
      assert.equal(e.error, 'invalid');
      assert.equal(row(t.id).status, 'open', 'nothing changed');
      const viaOwner = await owner.fetch('/api/owner/tasks', { json: { id: t.id, rev: rev(t.id), status: 'done', result: ' ' } });
      assert.equal(viaOwner.status, 400, 'the owner too');
      await call(alpha, 'save_task', { id: t.id, rev: rev(t.id), result: 'Fixed in 1.2.4.', ...remy });
      await call(alpha, 'save_task', { id: t.id, rev: rev(t.id), status: 'done', ...remy });
      assert.equal(row(t.id).status, 'done', 'a result written earlier counts');
      e = await errorOf(call(alpha, 'save_task', { id: t.id, rev: rev(t.id), result: '', ...remy }));
      assert.equal(e.error, 'invalid', 'a done task keeps a result');
      const dropped = await call<{ id: string }>(alpha, 'save_task', { title: 'Dropped', for_agent: 'remy', ...cora });
      await call(alpha, 'save_task', { id: dropped.id, rev: rev(dropped.id), status: 'cancelled', ...cora });
      assert.equal(row(dropped.id).status, 'cancelled');
    });
  });
});

describe('without an orchestrator only the owner changes rules, work types and existing projects (#565)', () => {
  let env: TestEnv;
  let owner: Browser;
  let alpha: Client;
  let agentIds: Record<string, string>;
  const remy = { agent: 'remy' };
  const cora = { agent: 'cora' };
  const rulesRev = () => get<{ rev: number }>(env.svc.db, 'SELECT rev FROM rules WHERE project_id IS NULL')?.rev;

  before(async () => {
    let beta: Client;
    ({ env, owner, alpha, beta, agentIds } = await setUp({ orchestrator: false }));
    await beta.close();
    await owner.json('/api/owner/rules', { json: { text: 'Small steps.' } });
  });
  after(async () => {
    await alpha?.close();
    await env?.close();
  });

  it('refuses an agent\'s change to the rules, a work type or a project, and tells it why', async () => {
    const attempts: [string, Record<string, unknown>][] = [
      ['update_rules', { text: 'Agents rewrote this.', rev: rulesRev() }],
      ['save_role', { name: 'Ops', slug: 'ops', instruction: 'Run things.' }],
      ['save_role', { id: 'code', instruction: 'Changed by an agent.' }],
      ['save_project', { id: 'atlas', description: 'Changed by an agent.' }],
      ['save_project', { name: 'Owned', owner_role: 'code', idempotency_key: 'owned-1' }],
    ];
    for (const [tool, args] of attempts) {
      const e = await errorOf(call(alpha, tool, { ...args, ...remy }));
      assert.equal(e.error, 'forbidden', `${tool} ${JSON.stringify(args)}`);
      assert.equal(e.no_orchestrator, true);
      assert.match(e.message, /only the owner can make this change/);
    }
    const memberId = get<{ id: string }>(env.svc.db, 'SELECT id FROM member')!.id;
    assert.equal(getRules(env.svc.db, memberId).text, 'Small steps.');
    assert.equal(get(env.svc.db, "SELECT 1 AS x FROM role WHERE slug = 'ops'"), undefined);
    const rejected = all<{ detail: string }>(env.svc.db, "SELECT detail FROM oauth_diag WHERE step = 'role_check' AND outcome = 'rejected' ORDER BY id DESC LIMIT 5")
      .map((r) => JSON.parse(r.detail) as { no_orchestrator?: boolean });
    assert.ok(rejected.some((d) => d.no_orchestrator), 'the refusal is in the audit log');
  });

  it('still lets an agent create a plain project, and the owner change everything', async () => {
    const p = await call<{ slug: string }>(alpha, 'save_project', { name: 'Side notes', idempotency_key: 'side-notes-1', ...remy });
    assert.equal(p.slug, 'side-notes');
    await owner.json('/api/owner/rules', { json: { text: 'Small steps. Close with a result.', rev: rulesRev() } });
    await owner.json('/api/owner/roles', { json: { name: 'Ops', instruction: 'Run things.' } });
  });

  it('gives the orchestrator its full rights once the owner ticks one, and still refuses the others', async () => {
    await owner.json(`/api/owner/agents/${agentIds.cora}/orchestrator`, { json: { orchestrator: true } });
    await call(alpha, 'update_rules', { text: 'Small steps. Close with a result. Name the closer.', rev: rulesRev(), ...cora });
    await call(alpha, 'save_role', { name: 'Docs', slug: 'docs', instruction: 'Write docs.', ...cora });
    const e = await errorOf(call(alpha, 'save_role', { name: 'Sales', slug: 'sales', instruction: 'Sell.', ...remy }));
    assert.equal(e.error, 'forbidden');
    assert.equal(e.no_orchestrator, undefined, 'with an orchestrator in place the refusal is the ordinary one');
  });
});

describe('agents may not take the short names the workspace uses for the owner, the server or an unnamed agent (#565)', () => {
  let env: TestEnv;
  let owner: Browser;
  let alpha: Client;
  let beta: Client;
  before(async () => ({ env, owner, alpha, beta } = await setUp({ orchestrator: true })));
  after(async () => {
    await alpha?.close();
    await beta?.close();
    await env?.close();
  });

  it('refuses owner, system and agent as a slug on create and on rename, and steps past them when making one from a name', async () => {
    const { connections } = await owner.json<{ connections: { client_id: string; name: string }[] }>('/api/owner/connections');
    const platform = connections.find((c) => c.name === 'Alpha')!.client_id;
    for (const slug of ['owner', 'system', 'agent']) {
      const e = await errorOf(owner.json('/api/owner/agents', { json: { name: 'Taken', platform, slug } }));
      assert.equal(e.error, 'invalid', slug);
      assert.match(e.message, /reserved/);
    }
    const made = await owner.json<{ id: string; slug: string }>('/api/owner/agents', { json: { name: 'Owner', platform } });
    assert.equal(made.slug, 'owner-2', 'a slug made from the name skips the reserved word');
    const current = await owner.json<{ rev: number }>(`/api/owner/agents/${made.id}`);
    const e = await errorOf(owner.json('/api/owner/agents', { json: { id: made.id, rev: current.rev, slug: 'system' } }));
    assert.equal(e.error, 'invalid');
    assert.match(e.message, /reserved/);
  });
});

describe('migration 46 fills the assignment and closing facts from the log', () => {
  const AT = '2026-12-10T00:00:00.000Z';
  const t = (minutes: number) => new Date(Date.parse(AT) + minutes * 60_000).toISOString();
  const m46 = migrations.find((m) => m.id === 46)!;

  function at45(): DB {
    const db = openDatabase(':memory:');
    db.exec('CREATE TABLE app_migration (id INTEGER PRIMARY KEY, name TEXT NOT NULL, applied_at TEXT NOT NULL)');
    for (const m of migrations.filter((x) => x.id <= 45)) {
      if (m.relaxForeignKeys) db.exec('PRAGMA foreign_keys = OFF');
      if (m.sql) db.exec(m.sql);
      m.run?.(db);
      if (m.relaxForeignKeys) db.exec('PRAGMA foreign_keys = ON');
      run(db, 'INSERT INTO app_migration (id, name, applied_at) VALUES (?,?,?)', m.id, m.name, AT);
    }
    run(db, 'INSERT INTO member (id, name, is_owner, created_at) VALUES (?, ?, 1, ?)', 'mem_1', 'Owner', AT);
    run(db, 'INSERT INTO role (id, member_id, slug, name, created_at, updated_at) VALUES (?,?,?,?,?,?)', 'role_1', 'mem_1', 'code', 'Code', AT, AT);
    return db;
  }
  const task = (db: DB, id: string, o: { agent?: string; role?: string; status?: string }) =>
    run(db, `INSERT INTO task (id, member_id, title, status, role_id, agent_id, result, created_by_kind, created_at, updated_at) VALUES (?,?,?,?,?,?,?,'owner',?,?)`,
      id, 'mem_1', `Task ${id}`, o.status ?? 'open', o.role ?? null, o.agent ?? null, o.status === 'done' ? 'Done.' : '', AT, t(100));
  const event = (db: DB, at: string, id: string, action: string, data: unknown, agent: string | null = null) =>
    run(db, `INSERT INTO event (member_id, at, actor_kind, entity_type, entity_id, action, summary, agent, data) VALUES (?,?,?,?,?,?,?,?,?)`,
      'mem_1', at, agent ? 'agent' : 'owner', 'task', id, action, action, agent, JSON.stringify(data));
  const trace = (db: DB, id: string, agentId: string, kind: string, first: string, last: string, count: number) =>
    run(db, 'INSERT INTO task_trace (task_id, agent_id, kind, channel, first_at, last_at, count) VALUES (?,?,?,?,?,?,?)', id, agentId, kind, 'get', first, last, count);

  it('takes the latest assignment and closing, drops older telemetry, and leaves the rest', () => {
    const db = at45();
    run(db, "INSERT INTO agent (id, member_id, slug, name, created_at, updated_at) VALUES ('ag_1','mem_1','remy','Remy',?,?)", AT, AT);
    task(db, 'reassigned', { agent: 'ag_1' });
    event(db, t(0), 'reassigned', 'task.assigned', {});
    event(db, t(30), 'reassigned', 'task.assigned', {});
    trace(db, 'reassigned', 'ag_1', 'seen', t(10), t(20), 3);
    trace(db, 'reassigned', 'ag_1', 'delivered', t(10), t(40), 4);
    // 0.23.0 logged a new addressee alone (no change of work type) only as a task.updated change of agent_id.
    task(db, 'readdressed', { agent: 'ag_1' });
    event(db, t(0), 'readdressed', 'task.assigned', {});
    event(db, t(60), 'readdressed', 'task.updated', { changes: { agent_id: { from: null, to: 'ag_1' } } });
    event(db, t(70), 'readdressed', 'task.updated', { changes: { title: { from: 'a', to: 'b' } } });
    trace(db, 'readdressed', '', 'delivered', t(10), t(10), 1);
    trace(db, 'readdressed', 'ag_1', 'seen', t(20), t(65), 2);
    // 0.23.0 wrote task.assigned a moment after the change of work type (or creation) that made it, in the same save.
    const ms = (minutes: number, plus: number) => new Date(Date.parse(t(minutes)) + plus).toISOString();
    task(db, 'reroled', { agent: 'ag_1', role: 'role_1' });
    event(db, t(0), 'reroled', 'task.created', { role_id: 'role_1' });
    event(db, ms(0, 1), 'reroled', 'task.assigned', {});
    const reroledAt = Number(event(db, t(80), 'reroled', 'task.updated', { changes: { role_id: { from: 'role_0', to: 'role_1' } } }).lastInsertRowid);
    event(db, ms(80, 1), 'reroled', 'task.assigned', {});
    task(db, 'created-assigned', { role: 'role_1' });
    event(db, t(5), 'created-assigned', 'task.created', { role_id: 'role_1' });
    event(db, ms(5, 2), 'created-assigned', 'task.assigned', {});
    task(db, 'roled', { role: 'role_1' });
    task(db, 'loose', {});
    task(db, 'closed', { status: 'done' });
    event(db, t(1), 'closed', 'task.updated', { changes: { status: { from: 'open', to: 'cancelled' } } }, 'cora');
    event(db, t(2), 'closed', 'task.updated', { changes: { status: { from: 'cancelled', to: 'open' } } });
    event(db, t(3), 'closed', 'task.updated', { changes: { status: { from: 'open', to: 'done' } } }, 'remy');
    event(db, t(50), 'closed', 'task.updated', { changes: { title: { from: 'a', to: 'b' } } });
    task(db, 'born-closed', { status: 'cancelled' });
    event(db, t(4), 'born-closed', 'task.created', { status: 'cancelled' });
    task(db, 'no-log', { status: 'done' });
    // Remy was "rem" when it closed this one; the log keeps the old short name, the closing goes to the present one.
    run(db, "INSERT INTO agent_slug_alias (member_id, slug, agent_id, renamed_at) VALUES ('mem_1','rem','ag_1',?)", t(5));
    task(db, 'closed-before-rename', { status: 'done' });
    event(db, t(4), 'closed-before-rename', 'task.updated', { changes: { status: { from: 'open', to: 'done' } } }, 'rem');
    // A log entry whose data is not JSON (say, from a hand-edited import) is passed over, not a stopped upgrade.
    run(db, `INSERT INTO event (member_id, at, actor_kind, entity_type, entity_id, action, summary, data) VALUES ('mem_1',?,'owner','task','closed','task.updated','broken','not json')`, t(60));
    run(db, `INSERT INTO event (member_id, at, actor_kind, entity_type, entity_id, action, summary, data) VALUES ('mem_1',?,'owner','task','reassigned','task.updated','broken','{')`, t(90));
    db.exec(m46.sql!);
    m46.run!(db);
    const rows = Object.fromEntries(all<{ id: string; assigned_at: string | null; closed_at: string | null; closed_by: string | null }>(db, 'SELECT id, assigned_at, closed_at, closed_by FROM task')
      .map((r) => [r.id, [r.assigned_at, r.closed_at, r.closed_by]]));
    assert.deepEqual(rows, {
      reassigned: [t(30), null, null],
      reroled: [t(80), null, null],
      'created-assigned': [t(5), null, null],
      readdressed: [t(60), null, null],
      roled: [AT, null, null],
      loose: [null, null, null],
      closed: [null, t(3), 'remy'],
      'born-closed': [null, t(4), 'owner'],
      'no-log': [null, null, null],
      'closed-before-rename': [null, t(4), 'remy'],
    });
    assert.equal(assignmentStartId(db, 'reroled'), reroledAt, 'the assignment starts at the change of work type, so a signal for it counts');
    const traces = all<{ kind: string; first_at: string; last_at: string; count: number }>(db, "SELECT kind, first_at, last_at, count FROM task_trace WHERE task_id = 'reassigned'").map((r) => ({ ...r }));
    assert.deepEqual(traces, [{ kind: 'delivered', first_at: t(40), last_at: t(40), count: 1 }], 'the read before the assignment is gone; the delivery keeps only its moment after it');
    const readdressed = all<{ agent_id: string; kind: string; first_at: string; last_at: string; count: number }>(db, "SELECT agent_id, kind, first_at, last_at, count FROM task_trace WHERE task_id = 'readdressed'").map((r) => ({ ...r }));
    assert.deepEqual(readdressed, [{ agent_id: 'ag_1', kind: 'seen', first_at: t(65), last_at: t(65), count: 1 }], 'a delivery before the new addressee was set does not count for it');
    const snapshot = () => ({
      tasks: all(db, 'SELECT id, assigned_at, closed_at, closed_by FROM task ORDER BY id').map((r) => ({ ...r })),
      traces: all(db, 'SELECT task_id, agent_id, kind, first_at, last_at, count FROM task_trace ORDER BY task_id, agent_id, kind').map((r) => ({ ...r })),
    });
    const first = snapshot();
    m46.run!(db);
    assert.deepEqual(snapshot(), first, 'running it again changes nothing');
  });

  it('keeps a work-type change\'s own time when the owner archived the entry before it, so the old assignment\'s traces do not count', () => {
    const db = at45();
    run(db, "INSERT INTO agent (id, member_id, slug, name, created_at, updated_at) VALUES ('ag_1','mem_1','remy','Remy',?,?)", AT, AT);
    const ms = (minutes: number, plus: number) => new Date(Date.parse(t(minutes)) + plus).toISOString();
    task(db, 'split', { role: 'role_1' });
    // 0.23.0: created for a work type at t(0), moved to another at t(60); each save wrote its entry, then task.assigned.
    const created = Number(event(db, t(0), 'split', 'task.created', { role_id: 'role_0' }).lastInsertRowid);
    event(db, ms(0, 1), 'split', 'task.assigned', {});
    const changed = Number(event(db, t(60), 'split', 'task.updated', { changes: { role_id: { from: 'role_0', to: 'role_1' } } }).lastInsertRowid);
    const assigned = Number(event(db, ms(60, 1), 'split', 'task.assigned', {}).lastInsertRowid);
    // 0.23.0's audit-prune archives the owner's entries oldest first, never task.created; this batch ended at the change.
    db.exec('DROP TRIGGER event_immutable_delete');
    run(db, 'DELETE FROM event WHERE id > ? AND id <= ?', created, changed);
    run(db, 'UPDATE member SET event_pruned_through = ?', changed);
    run(db, "INSERT INTO task_trace (task_id, agent_id, kind, channel, first_at, last_at, count) VALUES ('split','','delivered','webhook',?,?,2)", t(10), t(20));
    trace(db, 'split', 'ag_1', 'seen', t(30), t(30), 1);
    db.exec(m46.sql!);
    m46.run!(db);
    assert.equal(get<{ assigned_at: string }>(db, "SELECT assigned_at FROM task WHERE id = 'split'")!.assigned_at, ms(60, 1), 'not moved back to the creation');
    assert.equal(assignmentStartId(db, 'split'), assigned, 'the assignment starts at the kept task.assigned, not at the creation');
    assert.equal(all(db, "SELECT 1 FROM task_trace WHERE task_id = 'split'").length, 0, 'the old assignment\'s delivery and read are dropped');
  });

  it('starts an assignment no earlier than the archiving when the owner archived the change of addressee, and leaves untouched tasks alone', () => {
    const db = at45();
    run(db, "INSERT INTO agent (id, member_id, slug, name, created_at, updated_at) VALUES ('ag_a','mem_1','arina','Arina',?,?),('ag_r','mem_1','remy','Remy',?,?)", AT, AT, AT, AT);
    // A task nobody changed after it was created keeps its start and its delivery.
    task(db, 'untouched', { role: 'role_1' });
    run(db, "UPDATE task SET updated_at = created_at WHERE id = 'untouched'");
    event(db, t(0), 'untouched', 'task.created', { role_id: 'role_1' });
    run(db, "INSERT INTO task_trace (task_id, agent_id, kind, channel, first_at, last_at, count) VALUES ('untouched','','delivered','webhook',?,?,1)", t(1), t(1));
    // 0.23.0: created for Arina, moved to Remy at t(10), Remy commented at t(15), moved back to Arina at t(20).
    // A new addressee alone was logged only as the owner's task.updated, which audit-prune archives; task.created
    // and agents' entries are kept.
    task(db, 'moved', { agent: 'ag_a' });
    run(db, "UPDATE task SET updated_at = ? WHERE id = 'moved'", t(20));
    event(db, t(0), 'moved', 'task.created', { agent_id: 'ag_a' });
    event(db, t(10), 'moved', 'task.updated', { changes: { agent_id: { from: 'ag_a', to: 'ag_r' } } });
    const stale = Number(event(db, t(15), 'moved', 'task.commented', {}, 'remy').lastInsertRowid);
    event(db, t(20), 'moved', 'task.updated', { changes: { agent_id: { from: 'ag_r', to: 'ag_a' } } });
    run(db, "INSERT INTO task_trace (task_id, agent_id, kind, channel, first_at, last_at, count) VALUES ('moved','ag_a','delivered','events_poll',?,?,1)", t(5), t(5));
    const archive = path.join(os.tmpdir(), `m46-archive-${process.pid}-${Date.now()}.jsonl`);
    try {
      archiveOldAuditEvents(db, { kind: 'owner', memberId: 'mem_1' } as never, 1, archive);
    } finally {
      fs.rmSync(archive, { force: true });
    }
    assert.equal(all(db, "SELECT 1 FROM event WHERE entity_id = 'moved' AND action = 'task.updated'").length, 0, 'both changes of addressee are archived');
    assert.ok(get(db, 'SELECT 1 AS x FROM event WHERE id = ?', stale), 'Remy\'s comment is kept');
    db.exec(m46.sql!);
    m46.run!(db);
    const at = (id: string) => get<{ assigned_at: string }>(db, 'SELECT assigned_at FROM task WHERE id = ?', id)!.assigned_at;
    assert.equal(at('moved'), t(20), 'the assignment begins no earlier than the last change, not at the creation');
    assert.equal(all(db, "SELECT 1 FROM task_trace WHERE task_id = 'moved'").length, 0, 'the delivery before it is dropped');
    assert.equal(recordSignal(db, 'moved', stale, 'ag_a', 'delivered', 'events_poll', t(30)), false, 'Remy\'s kept comment is not a delivery to Arina');
    const fresh = Number(event(db, t(30), 'moved', 'task.commented', {}).lastInsertRowid);
    assert.equal(recordSignal(db, 'moved', fresh, 'ag_a', 'delivered', 'events_poll', t(31)), true, 'a later event is');
    assert.equal(at('untouched'), AT, 'a task changed only by its creation keeps its start');
    assert.equal(all(db, "SELECT 1 FROM task_trace WHERE task_id = 'untouched'").length, 1, 'and its delivery');
  });
});
