import assert from 'node:assert/strict';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { after, before, describe, it } from 'node:test';
import type { Client } from '@modelcontextprotocol/client';
import * as z from 'zod';
import { get } from '../src/db/db.ts';
import { parseEvent, MAX_RESPONSE_CHARS } from '../src/domain/core.ts';
import { startView } from '../src/domain/views.ts';
import { matchEventTypes } from '../src/webhooks/dispatcher.ts';
import { call, connectAgent, registerOwner, startService, type Browser, type TestEnv } from './helpers/harness.ts';

/**
 * A task handed back to the agent that created it: when someone else moves it into in_review or blocked,
 * the named creator agent is woken with the existing task.updated type, through its agent webhook and
 * MCP Events alike. Comments by others also wake the named creator using task.commented. Generic edits,
 * role broadcasts and the creator's own changes do not wake it.
 */

type Signal = { events: { id: number; type: string }[] };
const later = (s: number) => new Date(Date.now() + s * 1000);
const loose = z.looseObject({});

describe('creator notice when a task is handed back for review or blocked', () => {
  let env: TestEnv;
  let owner: Browser;
  let hub: Client;
  let field: Client;
  let agents: Record<string, string>;
  let receiver: http.Server;
  let received: { path: string; body: Signal }[] = [];
  const cody = { agent: 'cody' };
  const ada = { claimed_role: 'builder', agent: 'ada' };
  const bob = { claimed_role: 'builder', agent: 'bob' };

  /** Signals of the coalescing window that ends now, by receiver path. */
  const wake = async () => {
    received = [];
    await env.svc.webhooks.tick(later(11));
    await env.svc.webhooks.drain();
    const by: Record<string, string[]> = {};
    for (const r of received) (by[r.path] ??= []).push(...r.body.events.map((e) => e.type));
    for (const k of Object.keys(by)) by[k]!.sort();
    return by;
  };
  const lastUpdate = (taskId: string) =>
    parseEvent(get<Record<string, unknown>>(env.svc.db, "SELECT * FROM event WHERE entity_id = ? AND action = 'task.updated' ORDER BY id DESC LIMIT 1", taskId)!);
  /** What MCP Events (poll and push) would send this agent for that log entry. */
  const eventsFor = (taskId: string, agent: string) => matchEventTypes(env.svc.db, lastUpdate(taskId), agents[agent]!, ['task.updated']);
  const req = (c: Client, method: string, params: Record<string, unknown> = {}) => c.request({ method, params } as never, loose as never) as Promise<Record<string, any>>;

  before(async () => {
    receiver = http.createServer((r, res) => {
      let body = '';
      r.on('data', (c) => (body += c));
      r.on('end', () => {
        received.push({ path: r.url!, body: JSON.parse(body) as Signal });
        res.writeHead(200).end('ok');
      });
    });
    await new Promise<void>((r) => receiver.listen(0, '127.0.0.1', r));
    const port = (receiver.address() as AddressInfo).port;
    env = await startService({ env: { WEBHOOK_ALLOW_PRIVATE_ADDRESSES: 'true' } });
    owner = (await registerOwner(env)).browser;
    hub = (await connectAgent(env, owner, 'Hub')).client;
    field = (await connectAgent(env, owner, 'Field')).client;
    const { connections } = await owner.json<{ connections: { client_id: string; name: string }[] }>('/api/owner/connections');
    const hubId = connections.find((c) => c.name === 'Hub')!.client_id;
    const fieldId = connections.find((c) => c.name === 'Field')!.client_id;
    await owner.json('/api/owner/roles', { json: { name: 'Builder', instruction: 'Builder work.' } });
    await owner.json(`/api/owner/connections/${encodeURIComponent(fieldId)}/roles`, { json: { roles: ['builder'], confirm: true } });
    agents = {};
    for (const [name, platform, roles] of [['Cody', hubId, []], ['Ada', fieldId, ['builder']], ['Bob', fieldId, ['builder']]] as const) {
      agents[name.toLowerCase()] = (await owner.json<{ id: string }>('/api/owner/agents', { json: { name, platform, roles } })).id;
    }
    const events = ['task.assigned', 'task.updated', 'task.commented'];
    for (const a of ['cody', 'ada', 'bob']) await owner.json('/api/owner/webhooks', { json: { for_agent: a, url: `http://127.0.0.1:${port}/${a}`, events } });
    await owner.json('/api/owner/webhooks', { json: { role: 'builder', url: `http://127.0.0.1:${port}/builder`, events } });
  });

  after(async () => {
    for (const c of [hub, field]) await c?.close();
    await env?.close();
    receiver?.close();
  });

  it('wakes the named creator of a roleless task when the addressee moves it to in_review, and no one else', async () => {
    const t = await call<{ id: string; rev: number }>(hub, 'save_task', { title: 'Review me', for_agent: 'ada', ...cody });
    let by = await wake();
    assert.deepEqual(by, { '/ada': ['task.assigned'] }, 'the roleless task wakes only its addressee');
    const claimed = await call<{ rev: number }>(field, 'claim_task', { id: t.id, ...ada });
    by = await wake();
    assert.equal(by['/cody'], undefined, 'a claim is not a hand-back');
    await call(field, 'save_task', { id: t.id, rev: claimed.rev, status: 'in_review', result: 'Ready for review', ...ada });
    by = await wake();
    assert.deepEqual(by, { '/cody': ['task.updated'] }, 'only the creator is woken; the addressee made the change; no role broadcast');
    assert.equal(lastUpdate(t.id).data.creator_agent, 'cody');
    assert.deepEqual(eventsFor(t.id, 'cody'), ['task.updated'], 'MCP Events route the same entry to the creator');
    assert.deepEqual(eventsFor(t.id, 'bob'), [], 'and to no unrelated agent');
    assert.deepEqual(eventsFor(t.id, 'ada'), [], 'nor to the agent that made the change');
  });

  it('wakes the creator on blocked, but not for generic edits or a repeat of the same status', async () => {
    const t = await call<{ id: string; rev: number }>(hub, 'save_task', { title: 'Might block', for_agent: 'ada', ...cody });
    const claimed = await call<{ rev: number }>(field, 'claim_task', { id: t.id, ...ada });
    await wake();
    const edited = await call<{ rev: number }>(field, 'save_task', { id: t.id, rev: claimed.rev, title: 'Might block soon', ...ada });
    let by = await wake();
    assert.equal(by['/cody'], undefined, 'a title edit does not wake the creator');
    assert.equal(lastUpdate(t.id).data.creator_agent, undefined);

    const blocked = await call<{ rev: number }>(field, 'save_task', { id: t.id, rev: edited.rev, status: 'blocked', blocking_reason: 'Waiting for access', ...ada });
    by = await wake();
    assert.deepEqual(by, { '/cody': ['task.updated'] });
    await call(field, 'save_task', { id: t.id, rev: blocked.rev, blocking_reason: 'Still waiting for access', ...ada });
    by = await wake();
    assert.equal(by['/cody'], undefined, 'staying blocked is not a new transition');
  });

  it('delivers comments on active tasks to the named creator through webhooks and MCP Events', async () => {
    const poll = (cursor: unknown) => req(hub, 'events/poll', { name: 'task.commented', arguments: { for_agent: 'cody' }, cursor });
    const start = await poll(null);
    const t = await call<{ id: string; rev: number }>(hub, 'save_task', { title: 'Cross-platform progress', role: 'builder', for_agent: 'ada', ...cody });
    await wake();
    await call(field, 'claim_task', { id: t.id, ...ada });
    await wake();
    await call(field, 'comment_task', { id: t.id, body: 'Progress report', ...ada });
    assert.deepEqual(await wake(), { '/cody': ['task.commented'] }, 'only the creator hears the assignee’s comment');
    const got = await poll(start.cursor);
    assert.equal(got.events.length, 1);
    assert.equal(got.events[0].data.entity_id, t.id);
    assert.deepEqual(Object.keys(got.events[0].data).sort(), ['agent', 'entity_id', 'entity_type', 'log_id', 'role']);
    const lastComment = parseEvent(get<Record<string, unknown>>(env.svc.db, "SELECT * FROM event WHERE entity_id = ? AND action = 'task.commented' ORDER BY id DESC LIMIT 1", t.id)!);
    assert.equal(lastComment.data.creator_agent, 'cody');
    assert.equal(lastComment.data.on_closed_task, undefined, 'do not populate the closed-task inbox');
    assert.deepEqual(matchEventTypes(env.svc.db, lastComment, agents.bob!, ['task.commented']), []);
    await call(hub, 'comment_task', { id: t.id, body: 'Thanks', ...cody });
    const own = await wake();
    assert.deepEqual(own['/ada'], ['task.commented'], 'the assignee still hears the creator');
    assert.equal(own['/cody'], undefined);
    assert.deepEqual((await poll(got.cursor)).events, [], 'no self notification through MCP Events');
    await owner.json(`/api/owner/tasks/${t.id}/comment`, { json: { body: 'Owner question' } });
    const fromOwner = await wake();
    assert.deepEqual(fromOwner['/cody'], ['task.commented']);
    assert.deepEqual(fromOwner['/ada'], ['task.commented']);
    assert.equal(fromOwner['/bob'], undefined);
  });

  it('does not wake the creator for its own change, and the owner moving it counts as someone else', async () => {
    const t = await call<{ id: string; rev: number }>(hub, 'save_task', { title: 'Self review', for_agent: 'ada', ...cody });
    await wake();
    const own = await call<{ rev: number }>(hub, 'save_task', { id: t.id, rev: t.rev, status: 'in_review', result: 'Draft', ...cody });
    let by = await wake();
    assert.equal(by['/cody'], undefined, 'the creator moved it itself');
    const back = await call<{ rev: number }>(hub, 'save_task', { id: t.id, rev: own.rev, status: 'open', ...cody });
    await wake();
    await owner.json('/api/owner/tasks', { json: { id: t.id, rev: back.rev, status: 'blocked', blocking_reason: 'Owner hold' } });
    by = await wake();
    assert.deepEqual(by['/cody'], ['task.updated']);
  });

  it('sends one signal when the creator is also a target of the task, and leaves role webhooks as they were', async () => {
    // Ada creates a builder task for everyone; Bob hands it back. Ada is both the creator and a role holder.
    const t = await call<{ id: string; rev: number }>(field, 'save_task', { title: 'Shared shelf', role: 'builder', for_agent: '*', ...ada });
    const claimed = await call<{ rev: number }>(field, 'claim_task', { id: t.id, ...bob });
    await wake();
    await call(field, 'save_task', { id: t.id, rev: claimed.rev, status: 'in_review', result: 'Done, please check', ...bob });
    const by = await wake();
    assert.deepEqual(by['/ada'], ['task.updated'], 'one task.updated, not two');
    assert.equal(by['/bob'], undefined, 'Bob made the change');
    assert.equal(by['/cody'], undefined, 'Cody has nothing to do with this task');
    assert.equal(by['/builder'], undefined, 'a change under the same role still does not wake the role webhook');
    assert.deepEqual(eventsFor(t.id, 'ada'), ['task.updated']);
    await call(field, 'comment_task', { id: t.id, body: 'Additional review context', ...bob });
    assert.deepEqual(await wake(), { '/ada': ['task.commented'] }, 'a role recipient and named creator receive the comment only once');
  });

  it('routes a typed report to the requester, and replies to the actual claimant of an unaddressed task', async () => {
    const t = await call<{ id: string; rev: number }>(hub, 'save_task', { title: 'Any builder', role: 'builder', for_agent: '*', ...cody });
    await wake();
    const claimed = await call<{ rev: number }>(field, 'claim_task', { id: t.id, ...ada });
    await wake();
    const args = { id: t.id, kind: 'progress', body: 'Stage one complete; testing next.', idempotency_key: 'stage-one', ...ada };
    const first = await call<{ comment_id: string }>(field, 'comment_task', args);
    const repeat = await call<{ comment_id: string }>(field, 'comment_task', args);
    assert.equal(repeat.comment_id, first.comment_id);
    const progress = await wake();
    assert.deepEqual(progress, { '/cody': ['task.commented'] });
    await call(hub, 'comment_task', { id: t.id, kind: 'question', recipient: 'assignee', body: 'Please clarify the evidence.', ...cody });
    const reply = await wake();
    assert.deepEqual(reply['/ada'], ['task.commented']);
    assert.equal(reply['/bob'], undefined, 'the other builder is not the claimant');
    assert.equal(reply['/cody'], undefined, 'no self wake');
    const row = parseEvent(get<Record<string, unknown>>(env.svc.db, "SELECT * FROM event WHERE entity_id = ? AND action = 'task.commented' ORDER BY id DESC LIMIT 1", t.id)!);
    assert.equal(row.data.assignee_agent, 'ada');
    assert.deepEqual(matchEventTypes(env.svc.db, row, agents.ada!, ['task.commented']), ['task.commented']);
    assert.deepEqual(matchEventTypes(env.svc.db, row, agents.bob!, ['task.commented']), []);
    await call(field, 'save_task', { id: t.id, rev: claimed.rev, status: 'in_review', result: 'Ready', ...ada });
    const s = async () => (await call<{ data: { delegated_tasks: { id: string; status: string }[] } }>(hub, 'start', cody)).data.delegated_tasks;
    assert.ok((await s()).some((d) => d.id === t.id && d.status === 'in_review'));
    assert.ok((await s()).some((d) => d.id === t.id && d.status === 'in_review'), 'a session cursor advance does not hide a pending handback');
    await wake();
  });

  it('delivers the hand-back through MCP Events poll for the creator', async () => {
    const start = await req(hub, 'events/poll', { name: 'task.updated', arguments: { for_agent: 'cody' }, cursor: null });
    const t = await call<{ id: string; rev: number }>(hub, 'save_task', { title: 'Poll hand-back', for_agent: 'ada', ...cody });
    const claimed = await call<{ rev: number }>(field, 'claim_task', { id: t.id, ...ada });
    await call(field, 'save_task', { id: t.id, rev: claimed.rev, title: 'Poll hand-back, renamed', ...ada });
    const quiet = await req(hub, 'events/poll', { name: 'task.updated', arguments: { for_agent: 'cody' }, cursor: start.cursor });
    assert.deepEqual(quiet.events, [], 'a claim and an edit are not for the creator');
    const renamed = get<{ rev: number }>(env.svc.db, 'SELECT rev FROM task WHERE id = ?', t.id)!;
    await call(field, 'save_task', { id: t.id, rev: renamed.rev, status: 'in_review', result: 'Ready', ...ada });
    const got = await req(hub, 'events/poll', { name: 'task.updated', arguments: { for_agent: 'cody' }, cursor: quiet.cursor });
    assert.equal(got.events.length, 1);
    assert.equal(got.events[0].data.entity_id, t.id);
    assert.deepEqual(Object.keys(got.events[0].data).sort(), ['agent', 'entity_id', 'entity_type', 'log_id', 'role'], 'the payload stays a signal');
    await wake();
  });
  it('wakes a named creator once on each real closing after a reopen, with no duplicate inbox notice', async () => {
    const poll = (cursor: unknown) => req(hub, 'events/poll', { name: 'task.updated', arguments: { for_agent: 'cody' }, cursor });
    const before = await poll(null);
    const t = await call<{ id: string; rev: number }>(hub, 'save_task', { title: 'Reopen the work', role: 'builder', for_agent: '*', ...cody });
    await wake();
    const claimed = await call<{ rev: number }>(field, 'claim_task', { id: t.id, ...ada });
    await wake();
    let ready = await call<{ rev: number }>(field, 'save_task', { id: t.id, rev: claimed.rev, status: 'done', result: 'First result', ...ada });
    const firstWake = await wake();
    assert.deepEqual(firstWake['/cody'], ['task.updated'], 'the initial task.closed is the only creator signal');
    const first = await poll(before.cursor);
    assert.equal(first.events.length, 1);
    assert.equal(first.events[0].data.entity_id, t.id);
    const inbox = () => call<{ data: { closed_tasks_you_created?: { task_id: string }[] } }>(hub, 'start', cody);
    assert.ok((await inbox()).data.closed_tasks_you_created?.some((c) => c.task_id === t.id));

    ready = await call<{ rev: number }>(hub, 'save_task', { id: t.id, rev: ready.rev, status: 'open', ...cody });
    ready = await call<{ rev: number }>(field, 'claim_task', { id: t.id, ...ada });
    await wake();
    const reopenedPoll = await poll(first.cursor);
    assert.deepEqual(reopenedPoll.events, [], 'reopen and claim are not a closing notice to the creator');
    ready = await call<{ rev: number }>(field, 'save_task', { id: t.id, rev: ready.rev, status: 'done', result: 'Second result', ...ada });
    assert.deepEqual(await wake(), { '/cody': ['task.updated'] }, 'no unrelated role holder and no self wake on the repeated close');
    const second = await poll(reopenedPoll.cursor);
    assert.equal(second.events.length, 1);
    assert.equal(second.events[0].data.entity_id, t.id);
    assert.equal(lastUpdate(t.id).data.creator_agent, 'cody');
    assert.deepEqual(eventsFor(t.id, 'ada'), []);
    assert.deepEqual(eventsFor(t.id, 'bob'), []);
    assert.equal(get<{ n: number }>(env.svc.db, "SELECT count(*) AS n FROM event WHERE entity_id = ? AND action = 'task.closed'", t.id)!.n, 1);
    assert.ok(!(await inbox()).data.closed_tasks_you_created?.some((c) => c.task_id === t.id), 'legacy first-closure inbox remains deduplicated');

    await call(field, 'save_task', { id: t.id, rev: ready.rev, status: 'done', result: 'Second result', ...ada });
    assert.deepEqual(await wake(), {});
    assert.deepEqual((await poll(second.cursor)).events, [], 'same-status retry generates no second wake');
    ready = await call<{ rev: number }>(hub, 'save_task', { id: t.id, rev: ready.rev, status: 'open', ...cody });
    await wake();
    await call(hub, 'save_task', { id: t.id, rev: ready.rev, status: 'done', result: 'Creator closed it', ...cody });
    const byCreator = await wake();
    assert.equal(byCreator['/cody'], undefined, 'a creator never gets its own closing notice');
  });

  it('bounds recovery in start even for many delegated tasks with escaped titles', async () => {
    for (let i = 0; i < 52; i++) {
      await call(hub, 'save_task', { title: `${i}: ${'"\\'.repeat(145)}`, for_agent: 'ada', ...cody });
    }
    const full = await call<{ data: { delegated_tasks: unknown[]; more_delegated_tasks: boolean } }>(hub, 'start', cody);
    assert.equal(full.data.delegated_tasks.length, 50);
    assert.equal(full.data.more_delegated_tasks, true);
    assert.ok(JSON.stringify(full).length <= MAX_RESPONSE_CHARS);
    const row = get<{ member_id: string; client_id: string }>(env.svc.db, 'SELECT member_id, client_id FROM agent WHERE id = ?', agents.cody!)!;
    const tight = startView(env.svc.db, { kind: 'agent', memberId: row.member_id, connectionId: row.client_id, agent: 'cody' }, undefined, { budget: 150_000 });
    assert.ok(JSON.stringify(tight).length <= 150_000);
    assert.equal(tight.data.more_delegated_tasks, true);
    assert.equal(tight.data.delegated_tasks?.length, 50);
  });

});
