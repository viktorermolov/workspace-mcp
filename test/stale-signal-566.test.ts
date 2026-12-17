import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';
import * as z from 'zod';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { archiveOldAuditEvents } from '../src/backup/audit-retention.ts';
import { get } from '../src/db/db.ts';
import { call, connectAgent, registerOwner, startService, type Browser, type TestEnv } from './helpers/harness.ts';

/**
 * A delivery counts only for the task's current assignment and its addressee (#565, QA of 7ebf124):
 * - a page of MCP Events read after the task moved on and came back does not mark the current assignment
 *   delivered while it holds only an event of an earlier assignment;
 * - a webhook outcome that settles after a reassignment, for an event of the earlier assignment, is neither a
 *   delivery nor a failure of the current one;
 * - a role webhook's delivery is not a delivery to a task's named addressee;
 * - a new addressee that hears only `task.updated` (not `task.assigned`) is still reached by the change that
 *   addressed the task to it, by MCP Events or by its webhook (QA of 1261c37);
 * - after the owner archives old log entries, their re-addressing included, a kept event of an earlier
 *   assignment does not count again (QA of 84d1af7).
 * Example values only.
 */

type Client = Awaited<ReturnType<typeof connectAgent>>['client'];
type Facts = { flags: string[]; delivered: { at: string; channel: string } | null; delivery_failed_at: string | null };
type Board = { agents: { slug: string; tasks: { id: string; facts: Facts }[] }[] };
const loose = z.looseObject({});
const later = (s: number) => new Date(Date.now() + s * 1000);
const tick = () => new Promise((r) => setTimeout(r, 5));

describe('a stale signal never marks the current assignment delivered (#565)', () => {
  let env: TestEnv;
  let owner: Browser;
  let alpha: Client;
  let beta: Client;
  const cora = { agent: 'cora' };
  const arina = { agent: 'arina' };
  const board = () => owner.json<Board>('/api/owner/board');
  const factsOf = async (slug: string, id: string) => (await board()).agents.find((a) => a.slug === slug)!.tasks.find((t) => t.id === id)!.facts;
  const rev = (id: string) => get<{ rev: number }>(env.svc.db, 'SELECT rev FROM task WHERE id = ?', id)!.rev;
  const req = (c: Client, method: string, params: Record<string, unknown>) => c.request({ method, params } as never, loose as never) as Promise<Record<string, any>>;
  const poll = (cursor: string | null, maxEvents?: number, name = 'task.assigned') =>
    req(beta, 'events/poll', { name, arguments: { for_agent: 'arina' }, cursor, ...(maxEvents ? { maxEvents } : {}) });
  /** Addresses the task to Arina, then to Remy, then back to Arina, with nothing read in between. */
  const backAndForth = async (title: string, extra: Record<string, unknown> = {}) => {
    const t = await call<{ id: string }>(alpha, 'save_task', { title, for_agent: 'arina', ...extra, ...cora });
    await tick();
    await call(alpha, 'save_task', { id: t.id, rev: rev(t.id), for_agent: 'remy', ...cora });
    await tick();
    await call(alpha, 'save_task', { id: t.id, rev: rev(t.id), for_agent: 'arina', ...cora });
    return t.id;
  };

  before(async () => {
    env = await startService({ env: { WEBHOOK_ALLOW_PRIVATE_ADDRESSES: 'true' } });
    owner = (await registerOwner(env)).browser;
    alpha = (await connectAgent(env, owner, 'Alpha')).client;
    beta = (await connectAgent(env, owner, 'Beta')).client;
    const { connections } = await owner.json<{ connections: { client_id: string; name: string }[] }>('/api/owner/connections');
    const ids = Object.fromEntries(connections.map((c) => [c.name, c.client_id]));
    await owner.json('/api/owner/roles', { json: { name: 'Code', instruction: 'Code instruction.' } });
    const agentIds: Record<string, string> = {};
    for (const [name, platform] of [['Cora', 'Alpha'], ['Remy', 'Alpha'], ['Tess', 'Alpha'], ['Arina', 'Beta']] as const) {
      agentIds[name.toLowerCase()] = (await owner.json<{ id: string }>('/api/owner/agents', { json: { name, platform: ids[platform] } })).id;
    }
    await owner.json(`/api/owner/agents/${agentIds.cora}/orchestrator`, { json: { orchestrator: true } });
  });
  after(async () => {
    await alpha?.close();
    await beta?.close();
    await env?.close();
  });

  it('a page of MCP Events holding only the first assignment does not deliver the current one', async () => {
    const from = (await poll(null)).cursor as string;
    const id = await backAndForth('Paged poll after a round trip');
    assert.equal((await factsOf('arina', id)).delivered, null, 'nothing read yet');

    const first = await poll(from, 1);
    assert.equal(first.events.length, 1);
    assert.equal(first.hasMore, true);
    const firstLogId = Number(String(first.events[0].eventId).slice('evt_'.length));
    const current = get<{ id: number }>(env.svc.db, "SELECT max(id) AS id FROM event WHERE entity_id = ? AND action = 'task.assigned'", id)!.id;
    assert.ok(firstLogId < current, 'the page holds the first assignment, not the current one');
    let facts = await factsOf('arina', id);
    assert.equal(facts.delivered, null, 'an event of an earlier assignment is not a delivery of this one');

    await tick();
    const readAt = new Date().toISOString();
    let cursor = first.cursor as string;
    let seen = false;
    for (let i = 0; i < 5 && !seen; i++) {
      const page = await poll(cursor, 1);
      seen = page.events.some((e: { eventId: string }) => e.eventId === `evt_${current}`);
      cursor = page.cursor;
    }
    assert.ok(seen, 'the current assignment is read on a later page');
    facts = await factsOf('arina', id);
    assert.equal(facts.delivered?.channel, 'events_poll');
    assert.ok(facts.delivered!.at >= readAt, 'the claim timer starts when the current assignment was read');
  });

  it('a new addressee that reads only task.updated is reached by the change that addressed the task to it', async () => {
    const from = (await poll(null, undefined, 'task.updated')).cursor as string;
    const t = await call<{ id: string }>(alpha, 'save_task', { title: 'Updates only, by poll', for_agent: 'remy', ...cora });
    await tick();
    await call(alpha, 'save_task', { id: t.id, rev: rev(t.id), for_agent: 'arina', ...cora });
    const change = get<{ id: number }>(env.svc.db, "SELECT max(id) AS id FROM event WHERE entity_id = ? AND action = 'task.updated'", t.id)!.id;
    const page = await poll(from, undefined, 'task.updated');
    assert.ok(page.events.some((e: { eventId: string }) => e.eventId === `evt_${change}`), 'the change reached arina');
    assert.ok(!page.events.some((e: { action?: string; type?: string }) => (e.action ?? e.type) === 'task.assigned'));
    assert.equal((await factsOf('arina', t.id)).delivered?.channel, 'events_poll');
  });

  it('an earlier assignment\'s kept event does not count again after the owner archived the re-addressing', async () => {
    const from = (await poll(null, undefined, 'task.commented')).cursor as string;
    const t = await owner.json<{ id: string }>('/api/owner/tasks', { json: { title: 'Pruned round trip', for_agent: 'arina' } });
    await call(alpha, 'comment_task', { id: t.id, body: 'A comment on the first assignment.', ...cora });
    const stale = get<{ id: number }>(env.svc.db, "SELECT max(id) AS id FROM event WHERE entity_id = ? AND action = 'task.commented'", t.id)!.id;
    await tick();
    await owner.json('/api/owner/tasks', { json: { id: t.id, rev: rev(t.id), for_agent: 'remy' } });
    await tick();
    await owner.json('/api/owner/tasks', { json: { id: t.id, rev: rev(t.id), for_agent: 'arina' } });
    const memberId = get<{ member_id: string }>(env.svc.db, 'SELECT member_id FROM task WHERE id = ?', t.id)!.member_id;
    const archive = path.join(os.tmpdir(), `stale-signal-prune-${process.pid}-${Date.now()}.jsonl`);
    try {
      archiveOldAuditEvents(env.svc.db, { kind: 'owner', memberId } as never, 1, archive);
    } finally {
      fs.rmSync(archive, { force: true });
    }
    assert.equal(get(env.svc.db, "SELECT 1 AS x FROM event WHERE entity_id = ? AND action = 'task.updated'", t.id), undefined, 'no change of addressee is left in the log');
    assert.ok(get(env.svc.db, 'SELECT 1 AS x FROM event WHERE id = ?', stale), 'the comment on the first assignment is kept');

    const page = await poll(from, undefined, 'task.commented');
    assert.ok(page.events.some((e: { eventId: string }) => e.eventId === `evt_${stale}`), 'Arina reads the old comment');
    assert.equal((await factsOf('arina', t.id)).delivered, null, 'a comment on the first assignment is not a delivery of this one');

    await call(alpha, 'comment_task', { id: t.id, body: 'A comment on the current assignment.', ...cora });
    const next = await poll(page.cursor as string, undefined, 'task.commented');
    assert.equal(next.events.length, 1);
    assert.equal((await factsOf('arina', t.id)).delivered?.channel, 'events_poll', 'a comment on the current assignment is a delivery');
  });

  describe('webhook outcomes', () => {
    let hold: Promise<void> | null = null;
    let release: () => void = () => {};
    let status = 200;
    let sent: string[] = [];

    before(async () => {
      await owner.json('/api/owner/webhooks', { json: { for_agent: 'arina', url: 'https://hooks.example.org/arina', events: ['task.assigned'] } });
      await owner.json('/api/owner/webhooks', { json: { role: 'code', url: 'https://hooks.example.org/code', events: ['task.assigned'] } });
      await owner.json('/api/owner/webhooks', { json: { for_agent: 'tess', url: 'https://hooks.example.org/tess', events: ['task.updated'] } });
      env.svc.webhooks.send = async (u) => {
        sent.push(u);
        if (hold) await hold;
        return { status, snippet: 'ok' } as never;
      };
    });
    const flush = async () => {
      await env.svc.webhooks.tick(later(60));
      await env.svc.webhooks.drain();
    };
    /** Starts sending what is due, holding each request on the wire until `release` is called (wrapped, so the caller does not wait for it). */
    const sendHeld = async () => {
      hold = new Promise((r) => (release = () => { hold = null; r(); }));
      const n = sent.length;
      const ticking = env.svc.webhooks.tick(later(60));
      for (let i = 0; sent.length === n; i++) {
        if (i === 400) throw new Error('nothing was sent');
        await tick();
      }
      return { ticking };
    };

    it('a webhook delivery that succeeds after the task moved on and came back is not a delivery of the current assignment', async () => {
      await flush();
      sent = [];
      status = 200;
      const t = await call<{ id: string }>(alpha, 'save_task', { title: 'Late webhook success', for_agent: 'arina', ...cora });
      const { ticking } = await sendHeld();
      await call(alpha, 'save_task', { id: t.id, rev: rev(t.id), for_agent: 'remy', ...cora });
      await call(alpha, 'save_task', { id: t.id, rev: rev(t.id), for_agent: 'arina', ...cora });
      release();
      await ticking;
      await env.svc.webhooks.drain();
      assert.equal((await factsOf('arina', t.id)).delivered, null, 'the outcome was about the first assignment');

      await flush();
      const facts = await factsOf('arina', t.id);
      assert.equal(facts.delivered?.channel, 'webhook', 'the current assignment\'s own delivery counts');
    });

    it('a webhook failure that settles after a reassignment does not mark the current assignment undelivered', async () => {
      await flush();
      sent = [];
      status = 500;
      const t = await call<{ id: string }>(alpha, 'save_task', { title: 'Late webhook failure', for_agent: 'arina', ...cora });
      const { ticking } = await sendHeld();
      await call(alpha, 'save_task', { id: t.id, rev: rev(t.id), for_agent: 'remy', ...cora });
      await call(alpha, 'save_task', { id: t.id, rev: rev(t.id), for_agent: 'arina', ...cora });
      release();
      await ticking;
      await env.svc.webhooks.drain();
      const facts = await factsOf('arina', t.id);
      assert.equal(facts.delivery_failed_at, null);
      assert.deepEqual(facts.flags, [], 'not flagged as not delivered on a stale failure');
      status = 200;
      await flush();
    });

    it('a role webhook\'s delivery does not count as reaching the task\'s named addressee', async () => {
      await flush();
      sent = [];
      status = 200;
      const t = await call<{ id: string }>(alpha, 'save_task', { title: 'Role hook only', role: 'code', for_agent: 'remy', ...cora });
      await flush();
      assert.ok(sent.includes('https://hooks.example.org/code'), 'the role webhook was sent');
      assert.equal((await factsOf('remy', t.id)).delivered, null, 'remy has no webhook of its own and read nothing');
      await call(alpha, 'get', { type: 'task', id: t.id, agent: 'remy' });
      assert.equal((await factsOf('remy', t.id)).delivered?.channel, 'get');
    });

    it('an agent webhook for task.updated only is a delivery of the assignment that change began', async () => {
      await flush();
      sent = [];
      status = 200;
      const t = await call<{ id: string }>(alpha, 'save_task', { title: 'Updates only, by webhook', for_agent: 'remy', ...cora });
      await flush();
      await call(alpha, 'save_task', { id: t.id, rev: rev(t.id), for_agent: 'tess', ...cora });
      await flush();
      assert.ok(sent.includes('https://hooks.example.org/tess'), 'tess was woken by the change');
      assert.equal((await factsOf('tess', t.id)).delivered?.channel, 'webhook');
    });
  });
});
