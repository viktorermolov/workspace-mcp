import assert from 'node:assert/strict';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { after, before, describe, it } from 'node:test';
import { all, get, run } from '../src/db/db.ts';
import { instructionsLength, ROLE_INSTRUCTION_MAX, TASK_INSTRUCTIONS_MAX, TASK_REPORTING_RULE } from '../src/domain/instructions.ts';
import { TASK_DOCUMENTS_MAX } from '../src/domain/tasks.ts';
import { call, connectAgent, registerOwner, startService, type Browser, type TestEnv } from './helpers/harness.ts';

/**
 * Decision 0014 (agents, work types, one orchestrator): the instructions a task carries, the documents it names,
 * `my_tasks` in start, what the server records by itself (traces, last contact, document reads), the owner's
 * board with its stuck flags and thresholds, the orchestrator mark, and the duplicate-claim conflict.
 * Example values only.
 */

type Client = Awaited<ReturnType<typeof connectAgent>>['client'];
type Board = {
  thresholds: { unclaimed_hours: number; untouched_days: number };
  orchestrator: string | null;
  agents: { slug: string; orchestrator: boolean; last_contact_at: string | null; stuck: number; tasks: { id: string; facts: { flags: string[]; delivered: { channel: string } | null; delivery_failed_at: string | null; seen_at: string | null; claimed_at: string | null } }[] }[];
  unaddressed: { id: string }[];
  for_owner: { id: string }[];
  closed: { id: string; result: string | null; by: string | null }[];
  stuck: number;
};
const HOUR = 3_600_000;
const later = (s: number) => new Date(Date.now() + s * 1000);
const errorOf = async (p: Promise<unknown>) => {
  try {
    await p;
  } catch (e) {
    return JSON.parse((e as Error).message) as { error: string; message: string; claimed_by_you?: boolean; claimed_at?: string; no_orchestrator?: boolean };
  }
  throw new Error('expected an error');
};

describe('agents, work types and one orchestrator (decision 0014)', () => {
  let env: TestEnv;
  let owner: Browser;
  let alpha: Client;
  let beta: Client;
  let gamma: Client;
  let memberId: string;
  const ids: Record<string, string> = {};
  const agentIds: Record<string, string> = {};
  let receiver: http.Server;
  let received: { path: string; body: { events: { id: number; type: string }[] } }[] = [];
  const failing = new Set<string>();
  const cora = { agent: 'cora' };
  const remy = { agent: 'remy' };
  const arina = { agent: 'arina' };
  const hermes = { agent: 'hermes' };
  const board = () => owner.json<Board>('/api/owner/board');
  const agentOf = (b: Board, slug: string) => b.agents.find((a) => a.slug === slug)!;
  const onBoard = (b: Board, slug: string, taskId: string) => agentOf(b, slug).tasks.find((t) => t.id === taskId);
  const traces = (taskId: string) => all<{ agent_id: string; kind: string; channel: string; count: number }>(env.svc.db, 'SELECT agent_id, kind, channel, count FROM task_trace WHERE task_id = ? ORDER BY kind, channel', taskId).map((r) => ({ ...r }));
  /** Moves a task's recorded times into the past, as if that much time had passed since. The log is append-only, so its trigger is lifted for the update only. */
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
  const wake = async (seconds = 11) => {
    received = [];
    await env.svc.webhooks.tick(later(seconds));
    await env.svc.webhooks.drain();
  };

  before(async () => {
    receiver = http.createServer((req, res) => {
      let body = '';
      req.on('data', (c) => (body += c));
      req.on('end', () => {
        received.push({ path: req.url!, body: JSON.parse(body) });
        res.writeHead(failing.has(req.url!) ? 500 : 200).end('ok');
      });
    });
    await new Promise<void>((r) => receiver.listen(0, '127.0.0.1', r));
    const port = (receiver.address() as AddressInfo).port;
    env = await startService({ env: { WEBHOOK_ALLOW_PRIVATE_ADDRESSES: 'true' } });
    owner = (await registerOwner(env)).browser;
    alpha = (await connectAgent(env, owner, 'Alpha')).client;
    beta = (await connectAgent(env, owner, 'Beta')).client;
    gamma = (await connectAgent(env, owner, 'Gamma')).client;
    memberId = get<{ id: string }>(env.svc.db, 'SELECT id FROM member')!.id;
    const { connections } = await owner.json<{ connections: { client_id: string; name: string }[] }>('/api/owner/connections');
    for (const c of connections) ids[c.name] = c.client_id;
    await owner.json('/api/owner/rules', { json: { text: 'Work in small steps. Close each task with its result.' } });
    for (const [name, instruction] of [['Code', 'Write the change on a branch and open a pull request.'], ['Review', 'Review the change in a fresh session; answer PASS or FAIL with reasons.']]) {
      await owner.json('/api/owner/roles', { json: { name, instruction } });
    }
    await owner.json('/api/owner/projects', { json: { name: 'Atlas', repos: ['example/atlas'] } });
    for (const [name, platform, description] of [
      ['Cora', 'Alpha', 'Coordinates the work across platforms.'],
      ['Remy', 'Alpha', 'Writes code for the example products.'],
      ['Arina', 'Beta', 'Writes posts and reviews changes.'],
      ['Hermes', 'Gamma', 'Installs releases on the example server.'],
    ] as const) {
      agentIds[name.toLowerCase()] = (await owner.json<{ id: string }>('/api/owner/agents', { json: { name, platform: ids[platform]!, description } })).id;
    }
    await owner.json(`/api/owner/agents/${agentIds.cora}/orchestrator`, { json: { orchestrator: true } });
    await owner.json('/api/owner/webhooks', { json: { for_agent: 'hermes', url: `http://127.0.0.1:${port}/hermes`, events: ['task.assigned', 'task.updated', 'task.commented'] } });
  });

  after(async () => {
    for (const c of [alpha, beta, gamma]) await c?.close();
    await env?.close();
    receiver?.close();
  });

  describe('the instructions block', () => {
    it('comes with get(task) and claim_task: rules, work type, project line and addressee, the same for every reader', async () => {
      const t = await call<{ id: string }>(alpha, 'save_task', { title: 'Add export', role: 'code', project: 'atlas', for_agent: 'remy', ...cora });
      const read = await call<{ id: string; instructions: any }>(alpha, 'get', { type: 'task', id: t.id, ...remy });
      const ins = read.instructions;
      assert.match(ins.rules, /Work in small steps/);
      assert.match(ins.data_rule, /is data/);
      assert.equal(ins.task_reporting_rule, TASK_REPORTING_RULE);
      const started = await call<{ instructions: { task_reporting_rule: string } }>(alpha, 'start', remy);
      assert.equal(started.instructions.task_reporting_rule, TASK_REPORTING_RULE);
      assert.deepEqual(ins.work_type, { role: 'code', name: 'Code', instruction: 'Write the change on a branch and open a pull request.' });
      assert.deepEqual(ins.project.repos, ['example/atlas']);
      assert.equal(ins.project.slug, 'atlas');
      assert.match(ins.project.rule, /AGENTS\.md \/ CLAUDE\.md govern repository work/);
      assert.deepEqual(ins.addressee, { agent: 'remy', description: 'Writes code for the example products.' });
      assert.equal(ins.shortened, undefined, 'nothing had to be cut');
      assert.ok(instructionsLength(ins) <= TASK_INSTRUCTIONS_MAX);

      const other = await call<{ instructions: unknown }>(beta, 'get', { type: 'task', id: t.id, ...arina });
      assert.deepEqual(other.instructions, ins, 'another agent reading the task gets the same block');
      const viaOwner = await call<{ instructions: unknown }>(alpha, 'get', { type: 'task', id: t.id, ...cora });
      assert.deepEqual(viaOwner.instructions, ins);

      const claimed = await call<{ status: string; instructions: unknown }>(alpha, 'claim_task', { id: t.id, ...remy });
      assert.equal(claimed.status, 'in_progress');
      assert.deepEqual(claimed.instructions, ins, 'claim_task answers with the same instructions');
    });

    it('a task with no work type still gets the rules and the project line', async () => {
      const t = await call<{ id: string }>(alpha, 'save_task', { title: 'Look around', project: 'atlas', for_agent: 'hermes', ...cora });
      const { instructions: ins } = await call<{ instructions: any }>(gamma, 'get', { type: 'task', id: t.id, ...hermes });
      assert.match(ins.rules, /Work in small steps/);
      assert.equal(ins.work_type, undefined);
      assert.deepEqual(ins.project.repos, ['example/atlas']);
      assert.deepEqual(ins.addressee, { agent: 'hermes', description: 'Installs releases on the example server.' });
      const bare = await call<{ id: string }>(alpha, 'save_task', { title: 'No type, no project', for_agent: 'hermes', ...cora });
      const plain = (await call<{ instructions: any }>(gamma, 'get', { type: 'task', id: bare.id, ...hermes })).instructions;
      assert.match(plain.rules, /Work in small steps/);
      assert.equal(plain.work_type, undefined);
      assert.equal(plain.project, undefined);
    });

    it('cuts a long work-type instruction to 2500 characters with a note, and keeps the whole block within 6000', async () => {
      const long = `Long procedure. ${'Step and check. '.repeat(400)}`;
      assert.ok(long.length > ROLE_INSTRUCTION_MAX);
      await owner.json('/api/owner/roles', { json: { name: 'Longtype', instruction: long } });
      const t = await call<{ id: string }>(alpha, 'save_task', { title: 'Follow the long procedure', role: 'longtype', project: 'atlas', for_agent: 'remy', ...cora });
      const { instructions: ins } = await call<{ instructions: any }>(alpha, 'get', { type: 'task', id: t.id, ...remy });
      assert.ok(ins.work_type.instruction.length <= ROLE_INSTRUCTION_MAX, `cut to ${ROLE_INSTRUCTION_MAX}: ${ins.work_type.instruction.length}`);
      assert.ok(ins.work_type.instruction.startsWith('Long procedure.'));
      assert.ok(ins.shortened.some((n: string) => /longtype/.test(n) && /2500/.test(n)), 'a note says it was cut and where to read it in full');
      assert.ok(instructionsLength(ins) <= TASK_INSTRUCTIONS_MAX);

      // Long working rules are cut to what is left of the 6000-character budget, with a note.
      const rules = await owner.json<{ rev: number }>('/api/owner/entity/rules');
      await owner.json('/api/owner/rules', { json: { text: `Rule. ${'Keep it short. '.repeat(600)}`, rev: rules.rev } });
      const cut = (await call<{ instructions: any }>(alpha, 'get', { type: 'task', id: t.id, ...remy })).instructions;
      assert.ok(instructionsLength(cut) <= TASK_INSTRUCTIONS_MAX, `whole block ${instructionsLength(cut)} > ${TASK_INSTRUCTIONS_MAX}`);
      assert.ok(cut.shortened.some((n: string) => /working rules are cut/.test(n)));
      assert.ok(cut.rules.startsWith('Rule.'));
      const now = await owner.json<{ rev: number }>('/api/owner/entity/rules');
      await owner.json('/api/owner/rules', { json: { text: 'Work in small steps. Close each task with its result.', rev: now.rev } });
    });
  });

  it('get(task) lists the documents the task names, at most TASK_DOCUMENTS_MAX', async () => {
    const docs: string[] = [];
    for (let i = 0; i < TASK_DOCUMENTS_MAX + 3; i++) {
      docs.push((await owner.json<{ id: string }>('/api/owner/documents', { json: { title: `Brief ${String(i).padStart(2, '0')}`, body: `Brief number ${i}.` } })).id);
    }
    const one = await call<{ id: string }>(alpha, 'save_task', { title: 'Read one brief', for_agent: 'remy', description: `See ${docs[0]} first.`, ...cora });
    const got = await call<{ documents: { id: string; title: string; archived: boolean }[] }>(alpha, 'get', { type: 'task', id: one.id, ...remy });
    assert.deepEqual(got.documents, [{ id: docs[0], title: 'Brief 00', archived: false, attached: false }]);
    const many = await call<{ id: string }>(alpha, 'save_task', { title: 'Read all briefs', for_agent: 'remy', description: docs.join(' '), ...cora });
    const all20 = await call<{ documents: { id: string }[] }>(alpha, 'get', { type: 'task', id: many.id, ...remy });
    assert.equal(all20.documents.length, TASK_DOCUMENTS_MAX);
    // A document named only in a comment is listed too.
    const none = await call<{ id: string }>(alpha, 'save_task', { title: 'No brief yet', for_agent: 'remy', ...cora });
    assert.equal((await call<{ documents?: unknown }>(alpha, 'get', { type: 'task', id: none.id, ...remy })).documents, undefined);
    await call(alpha, 'comment_task', { id: none.id, body: `Use ${docs[1]}.`, ...cora });
    assert.deepEqual((await call<{ documents: { id: string }[] }>(alpha, 'get', { type: 'task', id: none.id, ...remy })).documents.map((d) => d.id), [docs[1]]);
  });

  it('start returns my_tasks for the named agent and records a delivery through start', async () => {
    const addressed = await call<{ id: string }>(alpha, 'save_task', { title: 'Arina open', for_agent: 'arina', ...cora });
    const blocked = await call<{ id: string }>(alpha, 'save_task', { title: 'Arina blocked', for_agent: 'arina', status: 'blocked', blocking_reason: 'Waiting for access', ...cora });
    const free = await call<{ id: string; rev: number }>(alpha, 'save_task', { title: 'Anyone', ...cora });
    await call(beta, 'claim_task', { id: free.id, ...arina });
    const done = await call<{ id: string; rev: number }>(alpha, 'save_task', { title: 'Arina done', for_agent: 'arina', ...cora });
    await call(alpha, 'save_task', { id: done.id, rev: done.rev, status: 'done', result: 'Finished', ...cora });
    const elsewhere = await call<{ id: string }>(alpha, 'save_task', { title: 'For Hermes', for_agent: 'hermes', ...cora });

    const s = (await call<{ data: { my_tasks: { id: string; status: string }[] } }>(beta, 'start', arina)).data;
    const mine = s.my_tasks.map((t) => t.id);
    for (const id of [addressed.id, blocked.id, free.id]) assert.ok(mine.includes(id), `my_tasks lists ${id}`);
    assert.ok(!mine.includes(done.id), 'a closed task is not listed');
    assert.ok(!mine.includes(elsewhere.id), 'another agent\'s task is not listed');
    assert.equal(s.my_tasks.find((t) => t.id === free.id)!.status, 'in_progress', 'a claimed task is listed too');
    assert.deepEqual(traces(addressed.id).filter((r) => r.agent_id === agentIds.arina), [{ agent_id: agentIds.arina, kind: 'delivered', channel: 'start', count: 1 }]);
    const noAgent = (await call<{ data: { my_tasks?: unknown } }>(beta, 'start', {})).data;
    assert.equal(noAgent.my_tasks, undefined, 'without a named agent there is no my_tasks');
  });

  describe('what the server records by itself', () => {
    it('a read of a task records seen and delivered for the reader, and its last contact', async () => {
      const t = await call<{ id: string }>(alpha, 'save_task', { title: 'Read me', for_agent: 'remy', ...cora });
      assert.deepEqual(traces(t.id), [], 'creating records nothing');
      run(env.svc.db, 'UPDATE agent SET last_contact_at = NULL WHERE id = ?', agentIds.remy);
      await call(alpha, 'get', { type: 'task', id: t.id, ...remy });
      assert.deepEqual(traces(t.id), [
        { agent_id: agentIds.remy, kind: 'delivered', channel: 'get', count: 1 },
        { agent_id: agentIds.remy, kind: 'seen', channel: 'get', count: 1 },
      ]);
      const contact = get<{ last_contact_at: string | null }>(env.svc.db, 'SELECT last_contact_at FROM agent WHERE id = ?', agentIds.remy)!.last_contact_at;
      assert.ok(contact && Date.now() - Date.parse(contact) < 60_000, 'last contact was updated');
      await call(alpha, 'get', { type: 'task', id: t.id, ...remy });
      assert.equal(traces(t.id).find((r) => r.kind === 'seen')!.count, 2, 'one counted row per kind and channel');
      const b = await board();
      assert.ok(onBoard(b, 'remy', t.id)!.facts.seen_at, 'the board shows the read');
      assert.equal(onBoard(b, 'remy', t.id)!.facts.delivered!.channel, 'get');
    });

    it('get(document) counts a read and its time, but not a read from an offset', async () => {
      const d = await call<{ id: string }>(beta, 'save_document', { title: 'Style notes', body: 'Short sentences. '.repeat(20), idempotency_key: 'doc-style-notes', ...arina });
      const row = () => ({ ...get<{ read_count: number; last_read_at: string | null }>(env.svc.db, 'SELECT read_count, last_read_at FROM document WHERE id = ?', d.id)! });
      assert.deepEqual(row(), { read_count: 0, last_read_at: null });
      await call(alpha, 'get', { type: 'document', id: d.id, ...remy });
      const first = row();
      assert.equal(first.read_count, 1);
      assert.ok(first.last_read_at);
      await call(alpha, 'get', { type: 'document', id: d.id, offset: 40, max_chars: 40, ...remy });
      assert.deepEqual(row(), first, 'paging on through the body does not count');
      await call(gamma, 'get', { type: 'document', id: d.id, max_chars: 40, ...hermes });
      assert.equal(row().read_count, 2, 'a first page counts');
    });

    it('webhook deliveries record delivered or failed for the webhook\'s agent', async () => {
      failing.add('/hermes');
      const bad = await call<{ id: string }>(alpha, 'save_task', { title: 'Install 1.2.3', for_agent: 'hermes', ...cora });
      await wake();
      assert.ok(received.some((r) => r.path === '/hermes'));
      assert.deepEqual(traces(bad.id), [{ agent_id: agentIds.hermes, kind: 'failed', channel: 'webhook', count: 1 }]);
      let facts = onBoard(await board(), 'hermes', bad.id)!.facts;
      assert.deepEqual(facts.flags, ['undelivered'], 'a failed webhook with no delivery is flagged at once');
      assert.ok(facts.delivery_failed_at);
      failing.delete('/hermes');
      await wake(45);
      assert.deepEqual(traces(bad.id).map((r) => [r.kind, r.channel]), [['delivered', 'webhook'], ['failed', 'webhook']], 'the retry delivered it');
      facts = onBoard(await board(), 'hermes', bad.id)!.facts;
      assert.deepEqual(facts.flags, []);
      assert.equal(facts.delivered!.channel, 'webhook');
      assert.equal(facts.delivery_failed_at, null);
    });
  });

  describe('the owner\'s board', () => {
    it('groups open tasks by holder and lists unaddressed, for-owner and recently closed tasks', async () => {
      const forRemy = await call<{ id: string }>(alpha, 'save_task', { title: 'Board: for remy', for_agent: 'remy', role: 'code', project: 'atlas', ...cora });
      const takenByArina = await call<{ id: string }>(alpha, 'save_task', { title: 'Board: unaddressed then taken', ...cora });
      await call(beta, 'claim_task', { id: takenByArina.id, ...arina });
      const loose = await call<{ id: string }>(alpha, 'save_task', { title: 'Board: unaddressed', ...cora });
      const ask = await call<{ id: string }>(alpha, 'save_task', { title: 'Board: owner decides', for_owner: true, ...remy });
      const closed = await call<{ id: string; rev: number }>(alpha, 'save_task', { title: 'Board: closed', for_agent: 'remy', ...cora });
      await call(alpha, 'save_task', { id: closed.id, rev: closed.rev, status: 'done', result: 'Shipped in 1.2.3', ...remy });
      const old = await call<{ id: string; rev: number }>(alpha, 'save_task', { title: 'Board: closed long ago', for_agent: 'remy', ...cora });
      await call(alpha, 'save_task', { id: old.id, rev: old.rev, status: 'done', result: 'Old', ...remy });
      age(old.id, 8 * 24 * HOUR);

      const b = await board();
      assert.equal(b.orchestrator, 'cora');
      assert.equal(b.agents[0]!.slug, 'cora', 'the orchestrator comes first');
      const remyTask = onBoard(b, 'remy', forRemy.id) as unknown as { role: string; role_name: string; project: string; project_name: string } | undefined;
      assert.ok(remyTask, 'an addressed task is with its addressee');
      assert.deepEqual([remyTask.role, remyTask.role_name, remyTask.project, remyTask.project_name], ['code', 'Code', 'atlas', 'Atlas'], 'slugs to link, names to show');
      assert.ok(onBoard(b, 'arina', takenByArina.id), 'a claimed task is with its claimer');
      assert.ok(b.unaddressed.some((t) => t.id === loose.id));
      assert.ok(b.for_owner.some((t) => t.id === ask.id));
      assert.ok(!b.agents.some((a) => a.tasks.some((t) => t.id === loose.id || t.id === ask.id)));
      const c = b.closed.find((t) => t.id === closed.id)!;
      assert.equal(c.result, 'Shipped in 1.2.3');
      assert.equal(c.by, 'remy');
      assert.ok(!b.closed.some((t) => t.id === old.id), 'closed more than 7 days ago is not shown');
      assert.ok(!b.agents.some((a) => a.tasks.some((t) => t.id === closed.id)), 'closed tasks are not open work');
    });

    it('tracks a claimed roleless task by the actual executor, not notes or reads by its requester', async () => {
      const t = await call<{ id: string }>(alpha, 'save_task', { title: 'Actual executor', ...cora });
      await call(beta, 'claim_task', { id: t.id, ...arina });
      await call(beta, 'comment_task', { id: t.id, body: 'Ran tests; check results next.', kind: 'progress', ...arina });
      age(t.id, 4 * 24 * HOUR);
      await call(alpha, 'comment_task', { id: t.id, body: 'Waiting for your update.', kind: 'progress', ...cora });
      await call(beta, 'get', { type: 'task', id: t.id, ...arina });
      const task = onBoard(await board(), 'arina', t.id)! as unknown as {
        facts: { flags: string[] }; latest_progress: { body: string; agent: string };
      };
      assert.deepEqual(task.facts.flags, ['not_touched'], 'a requester comment or executor read is not execution progress');
      assert.equal(task.latest_progress.body, 'Ran tests; check results next.');
      assert.equal(task.latest_progress.agent, 'arina');
      await call(beta, 'comment_task', { id: t.id, body: 'Verified and preparing result.', kind: 'progress', ...arina });
      assert.deepEqual(onBoard(await board(), 'arina', t.id)!.facts.flags, [], 'an actual executor report clears the stale warning');
    });

    it('raises undelivered, not_claimed and not_touched by the thresholds the owner sets, and logs a change', async () => {
      const undelivered = await call<{ id: string }>(alpha, 'save_task', { title: 'Flags: never delivered', for_agent: 'remy', ...cora });
      const unclaimed = await call<{ id: string }>(alpha, 'save_task', { title: 'Flags: delivered, not claimed', for_agent: 'arina', ...cora });
      await call(beta, 'get', { type: 'task', id: unclaimed.id, ...arina });
      const untouched = await call<{ id: string }>(alpha, 'save_task', { title: 'Flags: claimed, untouched', for_agent: 'hermes', ...cora });
      await call(gamma, 'claim_task', { id: untouched.id, ...hermes });
      await call(gamma, 'comment_task', { id: untouched.id, body: 'Started the upgrade.', ...hermes });
      const review = await call<{ id: string; rev: number }>(alpha, 'save_task', { title: 'Flags: in review is not stuck', for_agent: 'remy', ...cora });
      await call(alpha, 'claim_task', { id: review.id, ...remy });
      await call(alpha, 'save_task', { id: review.id, rev: review.rev + 1, status: 'in_review', ...remy });
      const fresh = await board();
      for (const [slug, id] of [['remy', undelivered.id], ['arina', unclaimed.id], ['hermes', untouched.id], ['remy', review.id]] as const) {
        assert.deepEqual(onBoard(fresh, slug, id)!.facts.flags, [], `${id} is not stuck yet`);
      }
      age(undelivered.id, 5 * HOUR);
      age(unclaimed.id, 5 * HOUR);
      age(untouched.id, 4 * 24 * HOUR);
      age(review.id, 10 * 24 * HOUR);
      const stale = await board();
      assert.deepEqual(onBoard(stale, 'remy', undelivered.id)!.facts.flags, ['undelivered']);
      assert.deepEqual(onBoard(stale, 'arina', unclaimed.id)!.facts.flags, ['not_claimed']);
      assert.deepEqual(onBoard(stale, 'hermes', untouched.id)!.facts.flags, ['not_touched']);
      assert.deepEqual(onBoard(stale, 'remy', review.id)!.facts.flags, [], 'a task in review waits on someone else');
      for (const slug of ['remy', 'arina', 'hermes']) {
        const a = agentOf(stale, slug);
        assert.equal(a.stuck, a.tasks.filter((t) => t.facts.flags.length).length);
      }
      assert.equal(stale.stuck, stale.agents.reduce((n, a) => n + a.stuck, 0));
      assert.ok(stale.stuck >= 3);

      const events = () => get<{ n: number }>(env.svc.db, "SELECT count(*) AS n FROM event WHERE action = 'settings.stale_thresholds'")!.n;
      const before = events();
      assert.deepEqual(await owner.json('/api/owner/settings/stale'), { unclaimed_hours: 4, untouched_days: 3 });
      assert.deepEqual(await owner.json('/api/owner/settings/stale', { json: { unclaimed_hours: 10 } }), { unclaimed_hours: 10, untouched_days: 3 });
      assert.equal(events(), before + 1);
      let b = await board();
      assert.deepEqual(b.thresholds, { unclaimed_hours: 10, untouched_days: 3 });
      assert.deepEqual(onBoard(b, 'remy', undelivered.id)!.facts.flags, []);
      assert.deepEqual(onBoard(b, 'arina', unclaimed.id)!.facts.flags, []);
      assert.deepEqual(onBoard(b, 'hermes', untouched.id)!.facts.flags, ['not_touched']);
      await owner.json('/api/owner/settings/stale', { json: { untouched_days: 7 } });
      assert.equal(events(), before + 2);
      b = await board();
      assert.deepEqual(onBoard(b, 'hermes', untouched.id)!.facts.flags, []);
      const last = get<{ data: string; actor_kind: string }>(env.svc.db, "SELECT data, actor_kind FROM event WHERE action = 'settings.stale_thresholds' ORDER BY id DESC LIMIT 1")!;
      assert.equal(last.actor_kind, 'owner');
      assert.deepEqual(JSON.parse(last.data).after, { unclaimed_hours: 10, untouched_days: 7 });

      await owner.json('/api/owner/settings/stale', { json: { unclaimed_hours: 10, untouched_days: 7 } });
      assert.equal(events(), before + 2, 'unchanged values write no event');
      for (const bad of [{ unclaimed_hours: 0 }, { unclaimed_hours: 721 }, { untouched_days: 91 }, { untouched_days: 1.5 }, { unclaimed_hours: '4' }, { untouched_days: -1 }]) {
        const r = await owner.fetch('/api/owner/settings/stale', { json: bad });
        assert.equal(r.status, 400, JSON.stringify(bad));
      }
      assert.equal(events(), before + 2);
      assert.deepEqual(await owner.json('/api/owner/settings/stale'), { unclaimed_hours: 10, untouched_days: 7 });
      await owner.json('/api/owner/settings/stale', { json: { unclaimed_hours: 4, untouched_days: 3 } });
      assert.deepEqual(onBoard(await board(), 'hermes', untouched.id)!.facts.flags, ['not_touched'], 'back to the defaults');
      // Agents cannot reach the thresholds: there is no MCP tool for them.
      const tools = (await alpha.listTools()).tools.map((t) => t.name);
      assert.ok(!tools.some((n) => /stale|threshold|setting/.test(n)), tools.join(', '));
    });
  });

  it('the orchestrator mark: the owner sets and clears it, at most one agent holds it, MCP cannot set it', async () => {
    const holders = () => all<{ slug: string }>(env.svc.db, 'SELECT slug FROM agent WHERE orchestrator = 1').map((r) => r.slug);
    assert.deepEqual(holders(), ['cora']);
    const moved = await owner.json<{ slug: string; orchestrator: boolean }>(`/api/owner/agents/${agentIds.arina}/orchestrator`, { json: { orchestrator: true } });
    assert.equal(moved.orchestrator, true);
    assert.deepEqual(holders(), ['arina'], 'marking another agent clears the first');
    const log = all<{ entity_id: string; data: string }>(env.svc.db, "SELECT entity_id, data FROM event WHERE action = 'agent.updated' ORDER BY id DESC LIMIT 2");
    assert.ok(log.some((e) => e.entity_id === agentIds.arina && JSON.parse(e.data).replaced === 'cora'));
    assert.ok(log.some((e) => e.entity_id === agentIds.cora && JSON.parse(e.data).after.orchestrator === false));
    const again = await owner.json<{ unchanged?: boolean }>(`/api/owner/agents/${agentIds.arina}/orchestrator`, { json: { orchestrator: true } });
    assert.equal(again.unchanged, true);
    assert.equal((await owner.fetch(`/api/owner/agents/${agentIds.arina}/orchestrator`, { json: { orchestrator: 'yes' } })).status, 400);
    await owner.json(`/api/owner/agents/${agentIds.arina}/orchestrator`, { json: { orchestrator: false } });
    assert.deepEqual(holders(), []);
    assert.equal((await board()).orchestrator, null);
    await owner.json(`/api/owner/agents/${agentIds.cora}/orchestrator`, { json: { orchestrator: true } });
    assert.deepEqual(holders(), ['cora']);

    // Over MCP: no tool names it, and save_agent ignores the field even from the orchestrator itself.
    const tools = (await alpha.listTools()).tools.map((t) => t.name);
    assert.ok(!tools.some((n) => /orchestrator/.test(n)));
    const remyAgent = get<{ rev: number }>(env.svc.db, 'SELECT rev FROM agent WHERE id = ?', agentIds.remy)!;
    await call(alpha, 'save_agent', { id: agentIds.remy, rev: remyAgent.rev, orchestrator: true, description: 'Writes code for the example products.', ...cora }).catch(() => undefined);
    assert.deepEqual(holders(), ['cora'], 'the orchestrator cannot hand on its mark over MCP');
    const arinaAgent = get<{ rev: number }>(env.svc.db, 'SELECT rev FROM agent WHERE id = ?', agentIds.arina)!;
    await call(beta, 'save_agent', { id: agentIds.arina, rev: arinaAgent.rev, orchestrator: true, ...arina }).catch(() => undefined);
    assert.deepEqual(holders(), ['cora'], 'nor can another agent take it');
  });

  it('comments on the working rules reach the orchestrator in start and by its webhook, whatever role it names', async () => {
    const port = (receiver.address() as AddressInfo).port;
    await owner.json('/api/owner/webhooks', { json: { for_agent: 'cora', url: `http://127.0.0.1:${port}/cora`, events: ['review.commented'] } });
    const rules = get<{ id: string }>(env.svc.db, 'SELECT id FROM rules WHERE member_id = ? AND project_id IS NULL', memberId)!;
    await wake();
    const comment = await owner.json<{ id: string }>('/api/owner/reviews', { json: { target_type: 'rules', target_id: rules.id, field: 'text', body: 'Say who closes a task.' } });
    type Start = { data: { review_comments?: { id: string }[] } };
    const seen = (r: Start) => (r.data.review_comments ?? []).map((c) => c.id);
    assert.ok(seen(await call<Start>(alpha, 'start', cora)).includes(comment.id), 'the orchestrator sees it without naming a role');
    assert.ok(!seen(await call<Start>(alpha, 'start', remy)).includes(comment.id), 'another agent does not');
    await wake();
    const toCora = received.filter((r) => r.path === '/cora').flatMap((r) => r.body.events.map((e) => e.type));
    assert.deepEqual(toCora, ['review.commented']);
  });

  it('an author renamed after writing a document still changes it; another agent may not', async () => {
    const ada = await owner.json<{ id: string; rev: number }>('/api/owner/agents', { json: { name: 'Ada', slug: 'ada', platform: ids.Beta! } });
    const d = await call<{ id: string; rev: number }>(beta, 'save_document', { title: 'Ada notes', body: 'First draft.', idempotency_key: 'doc-ada-notes', agent: 'ada' });
    await owner.json('/api/owner/agents', { json: { id: ada.id, rev: ada.rev, slug: 'ada-two' } });
    const saved = await call<{ rev: number; body: string }>(beta, 'save_document', { id: d.id, rev: d.rev, body: 'Second draft.', agent: 'ada-two' });
    assert.equal(saved.body, 'Second draft.');
    const e = await errorOf(call(beta, 'save_document', { id: d.id, rev: saved.rev, body: 'Not mine.', ...arina }));
    assert.equal(e.error, 'forbidden');
  });

  it('any agent creates a project, but only the orchestrator gives it an owning work type, whatever role the caller names', async () => {
    const plain = await call<{ slug: string }>(alpha, 'save_project', { name: 'Side notes', idempotency_key: 'proj-side-notes', ...remy });
    assert.equal(plain.slug, 'side-notes');
    const e = await errorOf(call(alpha, 'save_project', { name: 'Owned', owner_role: 'code', claimed_role: 'code', idempotency_key: 'proj-owned', ...remy }));
    assert.equal(e.error, 'forbidden');
    const owned = await call<{ slug: string }>(alpha, 'save_project', { name: 'Owned', owner_role: 'code', idempotency_key: 'proj-owned-2', ...cora });
    assert.equal(owned.slug, 'owned');
  });

  it('an orchestrator on a revoked platform counts as none: then only the owner changes the rules, not another agent', async () => {
    const delta = (await connectAgent(env, owner, 'Delta')).client;
    const { connections } = await owner.json<{ connections: { client_id: string; name: string }[] }>('/api/owner/connections');
    const deltaId = connections.find((c) => c.name === 'Delta')!.client_id;
    const dora = await owner.json<{ id: string }>('/api/owner/agents', { json: { name: 'Dora', slug: 'dora', platform: deltaId } });
    await owner.json(`/api/owner/agents/${dora.id}/orchestrator`, { json: { orchestrator: true } });
    await call(delta, 'start', { agent: 'dora' });
    const rulesRev = () => get<{ rev: number }>(env.svc.db, 'SELECT rev FROM rules WHERE member_id = ? AND project_id IS NULL', memberId)!.rev;
    const refused = await errorOf(call(alpha, 'update_rules', { text: 'Work in small steps. Close each task with its result.', rev: rulesRev(), ...remy }));
    assert.equal(refused.error, 'forbidden');
    await owner.json(`/api/owner/connections/${encodeURIComponent(deltaId)}/revoke`, { json: {} });
    const none = await errorOf(call(alpha, 'update_rules', { text: 'Work in small steps. Close each task with its result. Name the agent who closes it.', rev: rulesRev(), ...remy }));
    assert.equal(none.error, 'forbidden', 'with no orchestrator in place an ordinary agent does not get its rights');
    assert.equal(none.no_orchestrator, true);
    assert.match(none.message, /only the owner can make this change/);
    await owner.json('/api/owner/rules', { json: { text: 'Work in small steps. Close each task with its result. Name the agent who closes it.', rev: rulesRev() } });
    await owner.json(`/api/owner/agents/${agentIds.cora}/orchestrator`, { json: { orchestrator: true } });
  });

  describe('claiming twice', () => {
    it('claiming a task you already hold is a conflict saying it is in progress with you', async () => {
      const t = await call<{ id: string }>(alpha, 'save_task', { title: 'Claim once', for_agent: 'remy', ...cora });
      const first = await call<{ rev: number }>(alpha, 'claim_task', { id: t.id, ...remy });
      const e = await errorOf(call(alpha, 'claim_task', { id: t.id, ...remy }));
      assert.equal(e.error, 'conflict');
      assert.match(e.message, /already claimed by you \(agent "remy"\) since .+; it is in progress, do not start it again/);
      assert.equal(e.claimed_by_you, true);
      assert.ok(e.claimed_at);
      const row = { ...get<{ rev: number; status: string; claimed_agent: string }>(env.svc.db, 'SELECT rev, status, claimed_agent FROM task WHERE id = ?', t.id)! };
      assert.deepEqual(row, { rev: first.rev, status: 'in_progress', claimed_agent: 'remy' });
      assert.equal(get<{ n: number }>(env.svc.db, "SELECT count(*) AS n FROM event WHERE entity_id = ? AND action = 'task.claimed'", t.id)!.n, 1);
    });

    it('another agent claiming a claimed task is refused', async () => {
      const t = await call<{ id: string }>(alpha, 'save_task', { title: 'Open to anyone', ...cora });
      await call(beta, 'claim_task', { id: t.id, ...arina });
      const e = await errorOf(call(gamma, 'claim_task', { id: t.id, ...hermes }));
      assert.equal(e.error, 'conflict');
      assert.match(e.message, /cannot be claimed: status is in_progress, already claimed/);
      assert.equal(e.claimed_by_you, undefined);
      const addressed = await call<{ id: string }>(alpha, 'save_task', { title: 'Only for remy', for_agent: 'remy', ...cora });
      const not = await errorOf(call(gamma, 'claim_task', { id: addressed.id, ...hermes }));
      assert.equal(not.error, 'conflict', 'a task addressed to another agent is refused too');
      assert.equal(get<{ claimed_agent: string | null }>(env.svc.db, 'SELECT claimed_agent FROM task WHERE id = ?', addressed.id)!.claimed_agent, null);
    });
  });
});
