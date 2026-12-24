import assert from 'node:assert/strict';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { after, before, beforeEach, describe, it } from 'node:test';
import type { Client } from '@modelcontextprotocol/client';
import * as z from 'zod';
import { all, get, run } from '../src/db/db.ts';
import { instructionsLength, TASK_INSTRUCTIONS_MAX } from '../src/domain/instructions.ts';
import { call, connectAgent, registerOwner, startService, type Browser, type TestEnv } from './helpers/harness.ts';

/**
 * The acceptance scenarios of the agent-model plan (decision 0014), end to end over real MCP connections and local
 * webhook receivers: three platforms, four named agents with descriptions, four work types. Each agent has an agent
 * webhook for task events; what the receiver gets is resolved to the task through the `changes` tool, as an agent would.
 *
 * 1. Development through independent review to a release on the owner's yes.
 * 2. Content handed over across platforms with a document.
 * 3. An unfinished task finished by another agent.
 * Delivery A: a missed webhook is covered by MCP Events poll and by `start` in a new session.
 * Delivery B: a repeated webhook does not start the work twice.
 * Example values only.
 */

type Provider = Awaited<ReturnType<typeof connectAgent>>['provider'];
type Received = { path: string; body: { delivery_id: string; agent: string | null; events: { id: number; type: string }[] } };
type Facts = { flags: string[]; delivered: { channel: string } | null; delivery_failed_at: string | null; seen_at: string | null; claimed_at: string | null; last_touched_at: string | null };
type Board = {
  agents: { slug: string; stuck: number; tasks: { id: string; status: string; role: string | null; for_agent: string | null; claimed_agent: string | null; facts: Facts }[] }[];
  unaddressed: { id: string }[];
  for_owner: { id: string }[];
  closed: { id: string; result: string | null; by: string | null; from: string }[];
};
type Instructions = { rules: string; work_type?: { role: string; instruction: string }; project?: { repos: string[]; rule: string }; addressee?: { agent: string; description: string } };
type TaskRead = { id: string; rev: number; status: string; result: string; comments: { body: string; agent: string | null }[]; documents?: { id: string; title: string }[]; instructions: Instructions };
const HOUR = 3_600_000;
const later = (s: number) => new Date(Date.now() + s * 1000);
const loose = z.looseObject({});
const errorOf = async (p: Promise<unknown>) => {
  try {
    await p;
  } catch (e) {
    return JSON.parse((e as Error).message) as { error: string; message: string; claimed_by_you?: boolean };
  }
  throw new Error('expected an error');
};
const DESCRIPTIONS: Record<string, string> = {
  cora: 'Coordinates the work of all agents and hands tasks on.',
  remy: 'Writes code for the example products and prepares releases.',
  arina: 'Writes posts and reviews changes in a fresh session.',
  hermes: 'Installs releases on the example server and checks health.',
};

describe('acceptance scenarios of the agent model (decision 0014)', () => {
  let env: TestEnv;
  let owner: Browser;
  /** One MCP client per platform: Alpha runs cora and remy, Beta runs arina, Gamma runs hermes. */
  const platform: Record<string, Client> = {};
  const providers: Record<string, Provider> = {};
  const ids: Record<string, string> = {};
  const agentIds: Record<string, string> = {};
  const clientOf: Record<string, string> = { cora: 'Alpha', remy: 'Alpha', arina: 'Beta', hermes: 'Gamma' };
  const as = (slug: string) => ({ client: platform[clientOf[slug]!]!, args: { agent: slug } });
  const mcp = <T = any>(slug: string, tool: string, args: Record<string, unknown> = {}) => call<T>(as(slug).client, tool, { ...args, agent: slug });
  let receiver: http.Server;
  let received: Received[] = [];
  /** Receiver paths that answer 500, and how many times (Infinity: until removed). */
  const failing = new Map<string, number>();
  const board = () => owner.json<Board>('/api/owner/board');
  const onBoard = (b: Board, slug: string, taskId: string) => b.agents.find((a) => a.slug === slug)!.tasks.find((t) => t.id === taskId);
  const traces = (taskId: string, agent: string) =>
    all<{ kind: string; channel: string; count: number }>(env.svc.db, 'SELECT kind, channel, count FROM task_trace WHERE task_id = ? AND agent_id = ? ORDER BY kind, channel', taskId, agentIds[agent]!).map((r) => ({ ...r }));
  const log = (taskId: string) => all<{ action: string; agent: string | null; actor_kind: string }>(env.svc.db, "SELECT action, agent, actor_kind FROM event WHERE entity_type = 'task' AND entity_id = ? ORDER BY id", taskId).map((r) => ({ ...r }));
  const count = (taskId: string, action: string) => get<{ n: number }>(env.svc.db, "SELECT count(*) AS n FROM event WHERE entity_type = 'task' AND entity_id = ? AND action = ?", taskId, action)!.n;

  /** Sends what is due, as the dispatcher would within `seconds`, and returns the event types each agent's receiver got. */
  const wake = async (seconds = 11) => {
    received = [];
    await env.svc.webhooks.tick(later(seconds));
    await env.svc.webhooks.drain();
    const by: Record<string, string[]> = {};
    for (const r of received) (by[r.path.slice(1)] ??= []).push(...r.body.events.map((e) => e.type));
    for (const k of Object.keys(by)) by[k]!.sort();
    return by;
  };
  /** What a woken agent does with a signal: the request carries event ids only, so it asks the log which tasks they are about. */
  const tasksIn = async (slug: string, deliveries = received.filter((r) => r.path === `/${slug}`)) => {
    const out = new Set<string>();
    for (const e of deliveries.flatMap((r) => r.body.events)) {
      const page = await call<{ events: { id: number; entity_type: string; entity_id: string }[] }>(as(slug).client, 'changes', { cursor: e.id - 1, limit: 1 });
      const entry = page.events.find((x) => x.id === e.id)!;
      if (entry.entity_type === 'task') out.add(entry.entity_id);
    }
    return [...out];
  };
  /** Shifts a task's recorded times into the past, as if that long had passed. The log is append-only, so its trigger is lifted for the update. */
  const age = (taskId: string, ms: number) => {
    const db = env.svc.db;
    const s = (col: string) => `strftime('%Y-%m-%dT%H:%M:%fZ', julianday(${col}) - ${ms / 86_400_000})`;
    db.exec('DROP TRIGGER event_immutable_update');
    try {
      run(db, `UPDATE event SET at = ${s('at')} WHERE entity_type = 'task' AND entity_id = ?`, taskId);
    } finally {
      db.exec("CREATE TRIGGER event_immutable_update BEFORE UPDATE ON event BEGIN SELECT RAISE(ABORT, 'the log is append-only'); END;");
    }
    run(db, `UPDATE task SET created_at = ${s('created_at')}, updated_at = ${s('updated_at')} WHERE id = ?`, taskId);
    run(db, `UPDATE task_comment SET created_at = ${s('created_at')} WHERE task_id = ?`, taskId);
    run(db, `UPDATE task_trace SET first_at = ${s('first_at')}, last_at = ${s('last_at')} WHERE task_id = ?`, taskId);
  };

  before(async () => {
    receiver = http.createServer((req, res) => {
      let body = '';
      req.on('data', (c) => (body += c));
      req.on('end', () => {
        received.push({ path: req.url!, body: JSON.parse(body) });
        const left = failing.get(req.url!) ?? 0;
        if (left > 0) failing.set(req.url!, left - 1);
        res.writeHead(left > 0 ? 500 : 200).end(left > 0 ? 'busy' : 'ok');
      });
    });
    await new Promise<void>((r) => receiver.listen(0, '127.0.0.1', r));
    const port = (receiver.address() as AddressInfo).port;
    env = await startService({ env: { WEBHOOK_ALLOW_PRIVATE_ADDRESSES: 'true' } });
    owner = (await registerOwner(env)).browser;
    for (const name of ['Alpha', 'Beta', 'Gamma']) ({ client: platform[name]!, provider: providers[name]! } = await connectAgent(env, owner, name));
    const { connections } = await owner.json<{ connections: { client_id: string; name: string }[] }>('/api/owner/connections');
    for (const c of connections) ids[c.name] = c.client_id;
    await owner.json('/api/owner/rules', { json: { text: 'Keep tasks small. Close a task with its result; the owner reads results, not reports.' } });
    for (const [name, instruction] of [
      ['Code', 'Make the change on a release branch, run the tests and open a pull request.'],
      ['Review', 'Review the named change in a fresh session. Result: PASS or FAIL with reasons.'],
      ['Content', 'Write for the named platform in plain English. Result: the final text or its document.'],
      ['Server', 'Install the named release with a backup first. Result: version installed and health check.'],
    ] as const) {
      await owner.json('/api/owner/roles', { json: { name, instruction } });
    }
    await owner.json('/api/owner/projects', { json: { name: 'Atlas', repos: ['example/atlas'] } });
    for (const slug of ['cora', 'remy', 'arina', 'hermes']) {
      const name = slug[0]!.toUpperCase() + slug.slice(1);
      agentIds[slug] = (await owner.json<{ id: string }>('/api/owner/agents', { json: { name, platform: ids[clientOf[slug]!]!, description: DESCRIPTIONS[slug] } })).id;
      await owner.json('/api/owner/webhooks', { json: { for_agent: slug, url: `http://127.0.0.1:${port}/${slug}`, events: ['task.assigned', 'task.updated', 'task.commented', 'task.unblocked'] } });
    }
    await owner.json(`/api/owner/agents/${agentIds.cora}/orchestrator`, { json: { orchestrator: true } });
  });

  beforeEach(async () => {
    // Each scenario starts with nothing queued from the one before.
    failing.clear();
    await wake(3 * HOUR / 1000);
  });

  after(async () => {
    for (const c of Object.values(platform)) await c?.close();
    await env?.close();
    receiver?.close();
  });

  it('scenario 1: development through independent review to a release on the owner\'s yes', async () => {
    // Cora (orchestrator, Alpha) gives Remy (Alpha) a code task.
    const code = await mcp<{ id: string }>('cora', 'save_task', { title: 'Add CSV export to Atlas', role: 'code', project: 'atlas', for_agent: 'remy', description: 'Export the list as CSV. Release as 1.3.0.' });
    let by = await wake();
    assert.deepEqual(by, { remy: ['task.assigned'] }, 'only the addressee is woken');
    assert.deepEqual(await tasksIn('remy'), [code.id], 'the wake is about the new task');
    assert.deepEqual(traces(code.id, 'remy'), [{ kind: 'delivered', channel: 'webhook', count: 1 }]);

    // Remy gets the task and its instructions in the same response, without start.
    const read = await mcp<TaskRead>('remy', 'get', { type: 'task', id: code.id });
    assert.equal(read.instructions.work_type!.role, 'code');
    assert.match(read.instructions.work_type!.instruction, /release branch/);
    assert.match(read.instructions.rules, /Keep tasks small/);
    assert.deepEqual(read.instructions.project!.repos, ['example/atlas']);
    assert.match(read.instructions.project!.rule, /AGENTS\.md \/ CLAUDE\.md/);
    assert.deepEqual(read.instructions.addressee, { agent: 'remy', description: DESCRIPTIONS.remy });
    assert.ok(instructionsLength(read.instructions as never) <= TASK_INSTRUCTIONS_MAX);
    const claimed = await mcp<{ status: string; rev: number; instructions: Instructions }>('remy', 'claim_task', { id: code.id });
    assert.equal(claimed.status, 'in_progress');
    assert.deepEqual(claimed.instructions, read.instructions);
    let b = await board();
    let facts = onBoard(b, 'remy', code.id)!.facts;
    assert.equal(facts.delivered!.channel, 'webhook');
    assert.ok(facts.seen_at && facts.claimed_at);
    assert.deepEqual(facts.flags, []);

    await mcp('remy', 'comment_task', { id: code.id, body: 'Pull request example/atlas#12 is open; tests are green.' });
    const inReview = await mcp<{ rev: number; status: string }>('remy', 'save_task', { id: code.id, rev: claimed.rev, status: 'in_review', result: 'Pull request example/atlas#12 adds CSV export.' });
    assert.equal(inReview.status, 'in_review');
    by = await wake();
    assert.equal(by.arina, undefined);
    assert.equal(by.hermes, undefined);
    assert.equal(by.remy, undefined, 'its own changes do not wake it');

    // Remy asks Arina (Beta) for an independent review.
    const review = await mcp<{ id: string }>('remy', 'save_task', { title: 'Review CSV export', role: 'review', project: 'atlas', for_agent: 'arina', parent_id: code.id, description: `Review the change of ${code.id}: example/atlas#12.` });
    by = await wake();
    assert.deepEqual(by, { arina: ['task.assigned'] });
    assert.deepEqual(await tasksIn('arina'), [review.id]);
    const rRead = await mcp<TaskRead>('arina', 'get', { type: 'task', id: review.id });
    assert.equal(rRead.instructions.work_type!.role, 'review');
    assert.match(rRead.instructions.work_type!.instruction, /fresh session/);
    assert.deepEqual(rRead.instructions.addressee, { agent: 'arina', description: DESCRIPTIONS.arina });
    const rClaim = await mcp<{ rev: number }>('arina', 'claim_task', { id: review.id });
    assert.equal(onBoard(await board(), 'arina', review.id)!.status, 'in_progress');
    await mcp('arina', 'save_task', { id: review.id, rev: rClaim.rev, status: 'done', result: 'PASS: export matches the spec, tests cover empty and large lists.' });
    by = await wake();
    assert.deepEqual(by, { remy: ['task.updated'] }, 'the creator hears that its review is closed');
    assert.deepEqual(await tasksIn('remy'), [review.id]);
    assert.match((await mcp<TaskRead>('remy', 'get', { type: 'task', id: review.id })).result, /^PASS/);

    // Remy finishes the code task and asks the owner for the release.
    await mcp('remy', 'save_task', { id: code.id, rev: inReview.rev, status: 'done', result: 'example/atlas#12 merged to release/1.3.0 after review PASS.' });
    by = await wake();
    assert.deepEqual(by, { cora: ['task.updated'] }, 'the orchestrator that created it hears it is closed');
    const ask = await mcp<{ id: string; rev: number }>('remy', 'save_task', { title: 'Approve release 1.3.0 of Atlas', for_owner: true, project: 'atlas', description: `Code ${code.id} passed review ${review.id}. Release 1.3.0?` });
    const inbox = await owner.json<{ needs_you: { tasks_for_you: { items: { id: string }[] } } }>('/api/owner/inbox');
    assert.ok(inbox.needs_you.tasks_for_you.items.some((t) => t.id === ask.id), 'the owner sees the question in Inbox');
    b = await board();
    assert.ok(b.for_owner.some((t) => t.id === ask.id));
    by = await wake();
    assert.deepEqual(by, {}, 'a task for the owner wakes no agent');

    // The owner says yes and closes it.
    await owner.json(`/api/owner/tasks/${ask.id}/comment`, { json: { body: 'Approved: release 1.3.0.' } });
    const askNow = await owner.json<{ rev: number }>(`/api/owner/entity/task/${ask.id}`);
    await owner.json('/api/owner/tasks', { json: { id: ask.id, rev: askNow.rev, status: 'done', result: 'Approved by the owner.' } });
    by = await wake();
    assert.ok(by.remy?.includes('task.updated'), `the asking agent hears the answer: ${JSON.stringify(by)}`);
    assert.equal(by.arina, undefined);
    assert.equal(by.hermes, undefined);
    const answer = await mcp<TaskRead>('remy', 'get', { type: 'task', id: ask.id });
    assert.equal(answer.status, 'done');
    assert.ok(answer.comments.some((c) => /Approved: release 1\.3\.0/.test(c.body)));
    assert.ok(!(await owner.json<{ needs_you: { tasks_for_you: { items: { id: string }[] } } }>('/api/owner/inbox')).needs_you.tasks_for_you.items.some((t) => t.id === ask.id));

    // Remy hands the install to Hermes (Gamma).
    const install = await mcp<{ id: string }>('remy', 'save_task', { title: 'Install Atlas 1.3.0', role: 'server', project: 'atlas', for_agent: 'hermes', description: `Approved in ${ask.id}.` });
    by = await wake();
    assert.deepEqual(by, { hermes: ['task.assigned'] });
    assert.deepEqual(await tasksIn('hermes'), [install.id]);
    const iRead = await mcp<TaskRead>('hermes', 'get', { type: 'task', id: install.id });
    assert.equal(iRead.instructions.work_type!.role, 'server');
    assert.match(iRead.instructions.work_type!.instruction, /backup first/);
    assert.deepEqual(iRead.instructions.addressee, { agent: 'hermes', description: DESCRIPTIONS.hermes });
    const iClaim = await mcp<{ rev: number }>('hermes', 'claim_task', { id: install.id });
    await mcp('hermes', 'save_task', { id: install.id, rev: iClaim.rev, status: 'done', result: 'Installed 1.3.0 after a backup; health check OK.' });
    by = await wake();
    assert.deepEqual(by, { remy: ['task.updated'] });

    // The owner reads every result on the board and in the tasks, without a separate report.
    b = await board();
    const closed = new Map(b.closed.map((c) => [c.id, c]));
    assert.match(closed.get(code.id)!.result!, /merged to release\/1\.3\.0/);
    assert.equal(closed.get(code.id)!.by, 'remy');
    assert.match(closed.get(review.id)!.result!, /^PASS/);
    assert.equal(closed.get(review.id)!.by, 'arina');
    assert.equal(closed.get(ask.id)!.result, 'Approved by the owner.');
    assert.match(closed.get(install.id)!.result!, /Installed 1\.3\.0/);
    assert.equal(closed.get(install.id)!.by, 'hermes');
    for (const id of [code.id, review.id, ask.id, install.id]) assert.ok(!b.agents.some((a) => a.tasks.some((t) => t.id === id)));
    assert.match((await owner.json<{ result: string }>(`/api/owner/entity/task/${install.id}`)).result, /health check OK/);

    // The log records each step and who took it.
    const steps = (id: string) => log(id).map((e) => `${e.action}:${e.agent ?? e.actor_kind}`);
    assert.deepEqual(steps(code.id).filter((s) => !s.startsWith('task.updated') && !s.startsWith('task.closed')), ['task.created:cora', 'task.assigned:cora', 'task.claimed:remy', 'task.commented:remy']);
    assert.ok(steps(code.id).includes('task.updated:remy'));
    assert.deepEqual(steps(review.id).filter((s) => /created|assigned|claimed/.test(s)), ['task.created:remy', 'task.assigned:remy', 'task.claimed:arina']);
    assert.ok(steps(review.id).includes('task.updated:arina'));
    assert.ok(steps(ask.id).includes('task.commented:owner'));
    assert.ok(steps(ask.id).includes('task.updated:owner'));
    assert.deepEqual(steps(install.id).filter((s) => /created|assigned|claimed/.test(s)), ['task.created:remy', 'task.assigned:remy', 'task.claimed:hermes']);
    const ownerLog = await owner.json<{ events: { action: string; entity_id: string }[] }>(`/api/owner/log?entity_type=task&entity_id=${install.id}`);
    assert.ok(ownerLog.events.some((e) => e.action === 'task.claimed'), 'the owner\'s log shows the steps too');
  });

  it('scenario 2: content handed over across platforms with a document', async () => {
    const doc = await mcp<{ id: string }>('arina', 'save_document', { title: 'Launch post draft', body: 'Atlas 1.3.0 exports your lists as CSV. '.repeat(10), idempotency_key: 'launch-post-draft' });
    const reads = () => ({ ...get<{ read_count: number; last_read_at: string | null }>(env.svc.db, 'SELECT read_count, last_read_at FROM document WHERE id = ?', doc.id)! });
    assert.deepEqual(reads(), { read_count: 0, last_read_at: null });
    // Arina (Beta) hands the post to Remy (Alpha) to put on the product page.
    const content = await mcp<{ id: string }>('arina', 'save_task', { title: 'Put the launch post on the Atlas page', role: 'content', project: 'atlas', for_agent: 'remy', description: `The text is in ${doc.id}.` });
    let by = await wake();
    assert.deepEqual(by, { remy: ['task.assigned'] }, 'the addressee on another platform is woken, the creator is not');
    assert.deepEqual(await tasksIn('remy'), [content.id]);
    const read = await mcp<TaskRead>('remy', 'get', { type: 'task', id: content.id });
    assert.deepEqual(read.documents, [{ id: doc.id, title: 'Launch post draft', archived: false, attached: false }]);
    assert.equal(read.instructions.work_type!.role, 'content');
    assert.deepEqual(read.instructions.addressee, { agent: 'remy', description: DESCRIPTIONS.remy });
    const body = await mcp<{ body: string }>('remy', 'get', { type: 'document', id: doc.id });
    assert.match(body.body, /exports your lists as CSV/);
    const after1 = reads();
    assert.equal(after1.read_count, 1, 'the handover shows the document was read');
    assert.ok(after1.last_read_at);
    const claim = await mcp<{ rev: number }>('remy', 'claim_task', { id: content.id });
    await mcp('remy', 'comment_task', { id: content.id, body: 'Shortened the first paragraph for the page.' });
    assert.deepEqual(await wake(), { arina: ['task.commented'] }, 'the creator hears the progress comment before the task closes');
    await mcp('remy', 'save_task', { id: content.id, rev: claim.rev, status: 'done', result: 'The post is on the Atlas page (example/atlas#14).' });
    by = await wake();
    assert.deepEqual(by.arina, ['task.updated'], 'the creator on Beta hears the task is closed');
    assert.equal(by.hermes, undefined);
    assert.equal(by.cora, undefined);
    assert.deepEqual(await tasksIn('arina'), [content.id]);
    const seen = await mcp<TaskRead>('arina', 'get', { type: 'task', id: content.id });
    assert.equal(seen.status, 'done');
    assert.match(seen.result, /example\/atlas#14/);
    const closed = (await board()).closed.find((c) => c.id === content.id)!;
    assert.equal(closed.by, 'remy');
    assert.equal(closed.from, 'arina');
  });

  it('scenario 3: an unfinished task is finished by another agent', async () => {
    const t = await mcp<{ id: string }>('cora', 'save_task', { title: 'Add JSON export to Atlas', role: 'code', project: 'atlas', for_agent: 'remy' });
    assert.deepEqual(await wake(), { remy: ['task.assigned'] });
    const claim = await mcp<{ rev: number }>('remy', 'claim_task', { id: t.id });
    await mcp('remy', 'comment_task', { id: t.id, body: 'Stopped at: the parser is done on branch json-export; the writer is not started.' });
    const partial = await mcp<{ rev: number }>('remy', 'save_task', { id: t.id, rev: claim.rev, result: 'Partial: parser on branch json-export.' });
    await wake();
    assert.deepEqual(onBoard(await board(), 'remy', t.id)!.facts.flags, []);

    // Remy goes quiet for four days.
    age(t.id, 4 * 24 * HOUR);
    const stale = onBoard(await board(), 'remy', t.id)!;
    assert.deepEqual(stale.facts.flags, ['not_touched']);
    assert.equal(stale.claimed_agent, 'remy');

    // An agent that neither holds the task nor is the orchestrator cannot hand it on.
    for (const slug of ['hermes', 'arina']) {
      const e = await errorOf(mcp(slug, 'save_task', { id: t.id, rev: partial.rev, for_agent: slug }));
      assert.equal(e.error, 'conflict', `${slug} is refused`);
      assert.match(e.message, /remy/);
    }
    const unchanged = { ...get<{ rev: number; claimed_agent: string; status: string }>(env.svc.db, 'SELECT rev, claimed_agent, status FROM task WHERE id = ?', t.id)! };
    assert.deepEqual(unchanged, { rev: partial.rev, claimed_agent: 'remy', status: 'in_progress' });
    assert.deepEqual(await wake(), {});

    // Cora, the orchestrator, hands it to Arina.
    const moved = await mcp<{ status: string; for_agent: string; claimed_by: unknown; rev: number }>('cora', 'save_task', { id: t.id, rev: partial.rev, for_agent: 'arina' });
    assert.equal(moved.status, 'open', 'the claim is reset');
    assert.equal(moved.for_agent, 'arina');
    assert.equal(moved.claimed_by, null);
    assert.deepEqual(log(t.id).slice(-3).map((e) => `${e.action}:${e.agent}`), ['task.updated:cora', 'task.assigned:cora', 'task.claim_reset:cora']);
    const by = await wake();
    assert.deepEqual(by, { arina: ['task.assigned'], remy: ['task.updated'] }, 'the new holder hears it has the task, the old one that it changed');
    assert.equal(received.filter((r) => r.path === '/arina').length, 1, 'arina is woken exactly once');
    assert.deepEqual(await tasksIn('arina'), [t.id]);
    let b = await board();
    assert.equal(onBoard(b, 'remy', t.id), undefined);
    const withArina = onBoard(b, 'arina', t.id)!;
    assert.deepEqual(withArina.facts.flags, []);
    assert.equal(withArina.facts.delivered!.channel, 'webhook');

    // Arina sees where Remy stopped and finishes it.
    const read = await mcp<TaskRead>('arina', 'get', { type: 'task', id: t.id });
    assert.ok(read.comments.some((c) => c.agent === 'remy' && /Stopped at: the parser is done/.test(c.body)));
    assert.match(read.result, /Partial: parser on branch json-export/);
    assert.equal(read.instructions.work_type!.role, 'code');
    assert.deepEqual(read.instructions.addressee, { agent: 'arina', description: DESCRIPTIONS.arina }, 'the instructions follow the new addressee');
    const claim2 = await mcp<{ rev: number; status: string }>('arina', 'claim_task', { id: t.id });
    assert.equal(claim2.status, 'in_progress');
    await mcp('arina', 'save_task', { id: t.id, rev: claim2.rev, status: 'done', result: 'JSON export done: Remy\'s parser plus a new writer, example/atlas#15.' });
    const closedBy = await wake();
    assert.deepEqual(closedBy.cora, ['task.updated'], 'the creator hears it is finished');
    b = await board();
    const closed = b.closed.find((c) => c.id === t.id)!;
    assert.equal(closed.by, 'arina');
    assert.match(closed.result!, /example\/atlas#15/);
    assert.equal(count(t.id, 'task.claimed'), 2);
  });

  it('delivery A: a missed webhook reaches the agent through MCP Events poll and through start in a new session', async () => {
    const gamma = platform.Gamma!;
    const req = (method: string, params: Record<string, unknown>) => gamma.request({ method, params } as never, loose as never) as Promise<Record<string, any>>;
    const from = await req('events/poll', { name: 'task.assigned', arguments: { for_agent: 'hermes' }, cursor: null });
    failing.set('/hermes', Infinity);
    const t = await mcp<{ id: string }>('cora', 'save_task', { title: 'Rotate the example server logs', role: 'server', project: 'atlas', for_agent: 'hermes' });
    const by = await wake();
    assert.deepEqual(by, { hermes: ['task.assigned'] }, 'the webhook was sent, and the receiver failed it');
    assert.deepEqual(traces(t.id, 'hermes'), [{ kind: 'failed', channel: 'webhook', count: 1 }]);
    const delivery = get<{ status: string; last_status: number }>(env.svc.db, "SELECT d.status, d.last_status FROM webhook_delivery d JOIN webhook w ON w.id = d.webhook_id WHERE w.agent_id = ? ORDER BY d.created_at DESC LIMIT 1", agentIds.hermes)!;
    assert.deepEqual({ ...delivery }, { status: 'pending', last_status: 500 }, 'it waits for a retry');
    let facts = onBoard(await board(), 'hermes', t.id)!.facts;
    assert.deepEqual(facts.flags, ['undelivered']);
    assert.equal(facts.delivered, null);
    assert.ok(facts.delivery_failed_at);

    // The next poll returns it.
    const polled = await req('events/poll', { name: 'task.assigned', arguments: { for_agent: 'hermes' }, cursor: from.cursor });
    assert.deepEqual(polled.events.map((e: { data: { entity_id: string } }) => e.data.entity_id), [t.id]);
    assert.ok(traces(t.id, 'hermes').some((r) => r.kind === 'delivered' && r.channel === 'events_poll'));
    facts = onBoard(await board(), 'hermes', t.id)!.facts;
    assert.deepEqual(facts.flags, []);
    assert.equal(facts.delivered!.channel, 'events_poll');

    // A new session on the same platform lists it in start.
    const { client: fresh } = await connectAgent(env, owner, 'Gamma', providers.Gamma);
    try {
      const s = (await call<{ data: { my_tasks: { id: string }[] } }>(fresh, 'start', { agent: 'hermes' })).data;
      assert.ok(s.my_tasks.some((x) => x.id === t.id));
      assert.deepEqual(traces(t.id, 'hermes').map((r) => `${r.kind}:${r.channel}`), ['delivered:events_poll', 'delivered:start', 'failed:webhook']);
      const read = await call<TaskRead>(fresh, 'get', { type: 'task', id: t.id, agent: 'hermes' });
      assert.equal(read.instructions.work_type!.role, 'server');
      const claim = await call<{ rev: number }>(fresh, 'claim_task', { id: t.id, agent: 'hermes' });
      await call(fresh, 'save_task', { id: t.id, rev: claim.rev, status: 'done', result: 'Logs rotated; 2 GB freed.', agent: 'hermes' });
    } finally {
      await fresh.close();
    }
    assert.match((await board()).closed.find((c) => c.id === t.id)!.result!, /Logs rotated/);
    failing.delete('/hermes');
  });

  it('delivery B: a repeated webhook does not start the work twice', async () => {
    const t = await mcp<{ id: string; rev: number }>('cora', 'save_task', { title: 'Write release notes for 1.3.0', role: 'content', project: 'atlas', for_agent: 'arina' });
    assert.equal(t.rev, 1);
    const outcomes: string[] = [];
    /** What Arina does on each wake: read the task, claim it, and start work only when the claim is hers. */
    const handle = async (deliveries: Received[]) => {
      for (const id of await tasksIn('arina', deliveries)) {
        await mcp('arina', 'get', { type: 'task', id });
        try {
          await mcp('arina', 'claim_task', { id });
          await mcp('arina', 'comment_task', { id, body: 'Started the release notes.' });
          outcomes.push('started');
        } catch (e) {
          const err = JSON.parse((e as Error).message) as { error: string; message: string; claimed_by_you?: boolean };
          assert.equal(err.error, 'conflict');
          assert.equal(err.claimed_by_you, true);
          assert.match(err.message, /already claimed by you \(agent "arina"\).*do not start it again/);
          outcomes.push('already mine');
        }
      }
    };
    // The receiver takes the request and starts the work, but answers 500 (as after a timeout), so the same delivery comes again.
    failing.set('/arina', 1);
    assert.deepEqual(await wake(), { arina: ['task.assigned'] });
    const first = received.filter((r) => r.path === '/arina');
    await handle(first);
    const again = await wake(45);
    assert.deepEqual(again, { arina: ['task.assigned'], cora: ['task.commented'] }, 'the retry repeats the assignment; the creator gets the separate progress comment');
    const second = received.filter((r) => r.path === '/arina');
    assert.equal(second[0]!.body.delivery_id, first[0]!.body.delivery_id, 'the very same delivery');
    await handle(second);
    // A receiver that replays the request a third time changes nothing either.
    await handle(second);

    assert.deepEqual(outcomes, ['started', 'already mine', 'already mine']);
    assert.equal(count(t.id, 'task.claimed'), 1, 'one claim in the log');
    const row = { ...get<{ rev: number; status: string; claimed_agent: string }>(env.svc.db, 'SELECT rev, status, claimed_agent FROM task WHERE id = ?', t.id)! };
    assert.deepEqual(row, { rev: 2, status: 'in_progress', claimed_agent: 'arina' }, 'the revision moved once, for the claim');
    assert.equal(get<{ n: number }>(env.svc.db, 'SELECT count(*) AS n FROM task_comment WHERE task_id = ?', t.id)!.n, 1, 'the work started once');
    assert.deepEqual(traces(t.id, 'arina').filter((r) => r.channel === 'webhook'), [
      { kind: 'delivered', channel: 'webhook', count: 1 },
      { kind: 'failed', channel: 'webhook', count: 1 },
    ]);
    const facts = onBoard(await board(), 'arina', t.id)!.facts;
    assert.deepEqual(facts.flags, []);
    assert.ok(facts.claimed_at);
  });
});
