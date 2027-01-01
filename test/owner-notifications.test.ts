import assert from 'node:assert/strict';
import { createECDH, randomBytes } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { describe, it } from 'node:test';
import { runInNewContext } from 'node:vm';
import { setLogLevel } from '../src/util/log.ts';
import { loadConfig } from '../src/config.ts';
import { all, get, now, openDatabase, run, runAppMigrations, tx, type DB } from '../src/db/db.ts';
import { clearEventHooks, recordEvent, type Actor } from '../src/domain/core.ts';
import { ensureOwnerMember } from '../src/domain/entities.ts';
import { saveTask as createTask, type SaveTaskInput } from '../src/domain/tasks.ts';
import { recordTrace } from '../src/domain/tracking.ts';
import { OwnerPush, parsePushSubscription, validatePushEndpoint } from '../src/notifications/push.ts';
import { registerOwner, startService } from './helpers/harness.ts';

setLogLevel('error');
const config = loadConfig({ PUBLIC_URL: 'https://workspace.example.test', SECRET_KEY: Buffer.alloc(32, 7).toString('base64') });
const endpoint = 'https://fcm.googleapis.com/fcm/send/synthetic-test';
const ece = createRequire(import.meta.url)('http_ece') as { decrypt: (body: Buffer, parameters: object) => Buffer };

function device(url = endpoint) {
  const privateKey = createECDH('prime256v1');
  const publicKey = privateKey.generateKeys();
  const authSecret = randomBytes(16);
  return { privateKey, authSecret, subscription: {
    endpoint: url, expirationTime: null,
    keys: { p256dh: publicKey.toString('base64url'), auth: authSecret.toString('base64url') },
  } };
}

function fixture(send?: ConstructorParameters<typeof OwnerPush>[2]) {
  clearEventHooks();
  const db = openDatabase(':memory:');
  runAppMigrations(db);
  const member = ensureOwnerMember(db);
  const owner: Actor = { kind: 'owner', memberId: member.id };
  const agent: Actor = { kind: 'agent', memberId: member.id, agent: 'worker' };
  const push = new OwnerPush(db, config, send);
  push.ensureKey(member.id);
  push.attach();
  return { db, member, owner, agent, push, close: () => { clearEventHooks(); db.close(); } };
}

function event(db: DB, actor: Actor, id: string, action: string, data: Record<string, unknown>) {
  return tx(db, () => recordEvent(db, actor, 'task', id, action, 'Confidential task text not for the lock screen', data));
}

function saveTask(db: DB, actor: Actor, input: SaveTaskInput): { id: string } {
  return createTask(db, actor, input) as { id: string };
}

function rows(db: DB) {
  return all<{ id: string; kind: string; status: string; attempts: number; next_attempt_at: string; payload_path: string }>(db, 'SELECT * FROM owner_push_delivery ORDER BY rowid');
}

describe('owner Web Push: opt-in, durable outbox, encrypted sparse payload and retry', () => {
  it('rejects arbitrary destinations, private addresses, invalid browser keys, and expired subscriptions', () => {
    for (const url of [
      'http://fcm.googleapis.com/fcm/send/token', 'https://127.0.0.1/x', 'https://[::1]/x', 'https://fcm.googleapis.com.evil.test/x',
      'https://evil.test/x', 'https://fcm.googleapis.com:444/x', 'https://user@fcm.googleapis.com/x', 'https://fcm.googleapis.com/x#demo',
    ]) assert.throws(() => validatePushEndpoint(url));
    for (const url of [endpoint, 'https://web.push.apple.com/example', 'https://updates.push.services.mozilla.com/wpush/v2/fixture', 'https://db5.notify.windows.com/example'])
      assert.equal(validatePushEndpoint(url), url);
    const d = device().subscription;
    assert.deepEqual(parsePushSubscription(d), d);
    assert.throws(() => parsePushSubscription(null));
    assert.throws(() => parsePushSubscription({ ...d, keys: { ...d.keys, auth: 'short' } }));
    assert.throws(() => parsePushSubscription({ ...d, keys: { ...d.keys, p256dh: Buffer.alloc(65, 4).toString('base64url') } }));
    assert.throws(() => parsePushSubscription({ ...d, expirationTime: 1 }));
  });

  it('persists opt-in with a stable identity, does not backfill and never returns stored credentials', async () => {
    const f = fixture(async () => ({ status: 201 }));
    try {
      const task = saveTask(f.db, f.owner, { title: 'Confidential task', status: 'blocked', blocking_reason: 'waiting' });
      event(f.db, f.agent, task.id, 'task.updated', { changes: { status: { from: 'open', to: 'blocked' } } });
      assert.equal(rows(f.db).length, 0, 'opt-out must not queue deliveries');
      const d = device().subscription;
      const key = f.push.ensureKey(f.member.id);
      const first = f.push.subscribe(f.member.id, d);
      const second = f.push.subscribe(f.member.id, d);
      assert.equal(first.id, second.id);
      const fresh = new OwnerPush(f.db, config, async () => ({ status: 201 }));
      assert.equal(fresh.ensureKey(f.member.id), key);
      const metadata = fresh.view(f.member.id);
      assert.equal(metadata.devices.length, 1);
      const stored = get<{ sealed_subscription: string }>(f.db, 'SELECT sealed_subscription FROM owner_push_subscription')!;
      assert.notEqual(stored.sealed_subscription, JSON.stringify(d));
      assert.ok(!JSON.stringify(metadata).includes(d.endpoint));
      assert.ok(!JSON.stringify(metadata).includes(d.keys.auth));
      assert.ok(!JSON.stringify(metadata).includes(d.keys.p256dh));
      assert.equal(rows(f.db).length, 0, 'enabling does not deliver old events');
      fresh.remove('other-member', first.id);
      assert.equal(fresh.view(f.member.id).devices.length, 1);
      fresh.remove(f.member.id, first.id);
      assert.equal(fresh.view(f.member.id).devices.length, 0);
    } finally { f.close(); }
  });

  it('ignores routine progress and only routes owner-addressed questions/handoffs, retries with a stable dedupe topic after restart', async () => {
    const d = device();
    const payloads: Array<{ path: string; kind: string }> = [];
    const topics: string[] = [];
    let response = 503;
    const send = async (url: string, headers: Record<string, string>, body: Buffer) => {
      assert.equal(url, endpoint);
      assert.equal(headers['Content-Encoding'], 'aes128gcm');
      assert.ok(headers.Authorization ?? headers.authorization);
      const decoded = ece.decrypt(body, { privateKey: d.privateKey, authSecret: d.authSecret, version: 'aes128gcm' });
      payloads.push(JSON.parse(decoded.toString('utf8')));
      topics.push(headers.Topic ?? headers.topic);
      return { status: response };
    };
    const f = fixture(send);
    try {
      f.push.subscribe(f.member.id, d.subscription);
      const task = saveTask(f.db, f.owner, { title: 'Confidential title' });
      event(f.db, f.agent, task.id, 'task.commented', { comment_kind: 'progress', for_owner: true });
      event(f.db, f.agent, task.id, 'task.commented', { comment_kind: 'question' });
      assert.equal(rows(f.db).length, 0);
      const question = event(f.db, f.agent, task.id, 'task.commented', { comment_kind: 'question', for_owner: true });
      f.push.enqueue(question);
      assert.equal(rows(f.db).length, 1);
      await f.push.tick(new Date(Date.now() + 100));
      assert.equal(rows(f.db)[0].status, 'pending');
      assert.equal(rows(f.db)[0].attempts, 1);
      assert.equal(payloads.length, 1);
      assert.deepEqual(payloads[0], { path: `/tasks/${task.id}#conversation`, kind: 'question' });
      assert.equal(f.push.view(f.member.id).devices[0].last_status, 'retrying');
      response = 201;
      const restarted = new OwnerPush(f.db, config, send);
      await restarted.tick(new Date(Date.parse(rows(f.db)[0].next_attempt_at) + 10));
      assert.equal(rows(f.db)[0].status, 'delivered');
      assert.equal(rows(f.db)[0].attempts, 2);
      assert.equal(payloads.length, 2);
      assert.equal(topics[0], topics[1]);
      assert.ok(topics[0] && topics[0].length <= 32);
      assert.equal(restarted.view(f.member.id).devices[0].last_status, 'delivered');
      await restarted.tick(new Date(Date.now() + 360_000));
      assert.equal(payloads.length, 2);
      // The provider can report a retired device; deleting its row cascades pending deliveries.
      response = 410;
      event(f.db, f.agent, task.id, 'task.commented', { comment_kind: 'handoff', for_owner: true });
      await restarted.tick(new Date(Date.now() + 1_000));
      assert.equal(restarted.view(f.member.id).devices.length, 0);
      assert.equal(rows(f.db).length, 0);
    } finally { f.close(); }
  });

  it('queues only actionable owner reviews/blocks and discards resolved work before sending', async () => {
    let sent = 0;
    const f = fixture(async () => { sent++; return { status: 201 }; });
    try {
      f.push.subscribe(f.member.id, device().subscription);
      const task = saveTask(f.db, f.owner, { title: 'Needs review' });
      const unowned = saveTask(f.db, f.owner, { title: 'Agent review' });
      run(f.db, "UPDATE task SET status='in_review', created_by_kind='agent' WHERE id=?", unowned.id);
      event(f.db, f.agent, unowned.id, 'task.updated', { changes: { status: { from: 'in_progress', to: 'in_review' } } });
      assert.equal(rows(f.db).length, 0);
      run(f.db, "UPDATE task SET status='in_review' WHERE id=?", task.id);
      event(f.db, f.agent, task.id, 'task.updated', { changes: { status: { from: 'in_progress', to: 'in_review' } } });
      assert.equal(rows(f.db)[0].kind, 'review');
      run(f.db, "UPDATE task SET status='done' WHERE id=?", task.id);
      await f.push.tick(new Date(Date.now() + 1_000));
      assert.equal(sent, 0);
      assert.equal(rows(f.db)[0].status, 'discarded');
      run(f.db, "UPDATE task SET status='blocked' WHERE id=?", task.id);
      event(f.db, f.agent, task.id, 'task.updated', { changes: { status: { from: 'in_progress', to: 'blocked' } } });
      await f.push.tick(new Date(Date.now() + 1_000));
      assert.equal(sent, 1);
      assert.equal(rows(f.db)[1].kind, 'blocked');
      // Rollback includes notification outbox atomically with the work event.
      assert.throws(() => tx(f.db, () => {
        recordEvent(f.db, f.agent, 'task', task.id, 'task.commented', 'Question', { comment_kind: 'question', for_owner: true });
        throw new Error('rollback');
      }));
      assert.equal(rows(f.db).length, 2);
    } finally { f.close(); }
  });

  it('honors a later owner answer even before the owner marks a question read, and suppresses expired work', async () => {
    let sent = 0;
    const f = fixture(async () => { sent++; return { status: 201 }; });
    try {
      f.push.subscribe(f.member.id, device().subscription);
      const task = saveTask(f.db, f.owner, { title: 'Question with a reply' });
      const at = now();
      run(f.db, 'INSERT INTO task_comment (id, member_id, task_id, body, actor_kind, created_at) VALUES (?,?,?,?,?,?)', 'cmt_question', f.member.id, task.id, 'Question', 'agent', at);
      event(f.db, f.agent, task.id, 'task.commented', { comment_kind: 'question', for_owner: true, comment_id: 'cmt_question' });
      run(f.db, 'INSERT INTO task_comment (id, member_id, task_id, body, actor_kind, created_at) VALUES (?,?,?,?,?,?)', 'cmt_answer', f.member.id, task.id, 'Answer', 'owner', at);
      await f.push.tick(new Date(Date.now() + 1_000));
      assert.equal(sent, 0);
      assert.equal(rows(f.db)[0].status, 'discarded');
      // An owner answer before the question in the same millisecond must not suppress the newer one.
      run(f.db, 'INSERT INTO task_comment (id, member_id, task_id, body, actor_kind, created_at) VALUES (?,?,?,?,?,?)', 'cmt_new_question', f.member.id, task.id, 'New question', 'agent', at);
      event(f.db, f.agent, task.id, 'task.commented', { comment_kind: 'question', for_owner: true, comment_id: 'cmt_new_question' });
      await f.push.tick(new Date(Date.now() + 1_000));
      assert.equal(sent, 1);
      run(f.db, "UPDATE task SET status='blocked' WHERE id=?", task.id);
      event(f.db, f.agent, task.id, 'task.updated', { changes: { status: { from: 'open', to: 'blocked' } } });
      await f.push.tick(new Date(Date.now() + 13 * 60 * 60_000));
      assert.equal(sent, 1);
      assert.equal(rows(f.db)[2].status, 'discarded');
    } finally { f.close(); }
  });

  it('bounds concurrency, does not retry terminal provider errors, and stops its worker', async () => {
    let release!: (status: { status: number }) => void;
    let sends = 0;
    const f = fixture(() => {
      sends++;
      return new Promise((resolve) => { release = resolve; });
    });
    try {
      f.push.start();
      f.push.stop();
      f.push.subscribe(f.member.id, device().subscription);
      const task = saveTask(f.db, f.owner, { title: 'Task for owner' });
      run(f.db, 'UPDATE task SET for_owner=1 WHERE id=?', task.id);
      event(f.db, f.agent, task.id, 'task.updated', { changes: { for_owner: { from: 0, to: 1 } } });
      assert.equal(rows(f.db)[0].kind, 'owner_task');
      const first = f.push.tick(new Date(Date.now() + 1_000));
      assert.equal(await f.push.tick(), 0);
      const drained = f.push.drain();
      release({ status: 400 });
      await Promise.all([first, drained]);
      assert.equal(sends, 1);
      assert.equal(rows(f.db)[0].status, 'failed');
      assert.equal(f.push.view(f.member.id).devices[0].last_status, 'failed');
      assert.equal(await f.push.tick(new Date(Date.now() + 60 * 60_000)), 0);
      assert.equal(sends, 1);
    } finally { f.close(); }
  });

  it('notifies only permanently failed current assignment signals, and suppresses recovered delivery', async () => {
    let sent = 0;
    const f = fixture(async () => { sent++; return { status: 201 }; });
    try {
      f.push.subscribe(f.member.id, device().subscription);
      const task = saveTask(f.db, f.owner, { title: 'Signal problem' });
      const at = now();
      run(f.db, 'INSERT INTO agent (id, member_id, slug, name, created_at, updated_at) VALUES (?,?,?,?,?,?)', 'agt_worker', f.member.id, 'worker', 'Worker', at, at);
      run(f.db, 'UPDATE task SET agent_id=? WHERE id=?', 'agt_worker', task.id);
      const signal = event(f.db, f.owner, task.id, 'task.assigned', {});
      run(f.db, `INSERT INTO webhook (id, member_id, agent_id, url, signing_secret_enc, events, created_at, updated_at) VALUES (?,?,?,?,?,?,?,?)`,
        'wh_fixture', f.member.id, 'agt_worker', 'https://example.test/hook', 'unused', '[]', at, at);
      run(f.db, `INSERT INTO webhook_delivery (id, webhook_id, member_id, status, events, next_attempt_at, created_at) VALUES (?,?,?,?,?,?,?)`,
        'dlv_fixture', 'wh_fixture', f.member.id, 'failed', JSON.stringify([{id: signal.id}]), at, at);
      const failure = (status: string) => tx(f.db, () => recordEvent(f.db, { kind: 'system', memberId: f.member.id }, 'webhook_delivery', 'dlv_fixture', 'webhook.delivery_attempt', 'Delivery status', { after: { status } }));
      failure('pending');
      assert.equal(rows(f.db).length, 0);
      recordTrace(f.db, task.id, 'agt_worker', 'failed', 'webhook');
      failure('failed');
      assert.equal(rows(f.db)[0].kind, 'delivery_issue');
      // Another platform delivery/poll succeeds before Web Push goes out.
      recordTrace(f.db, task.id, 'agt_worker', 'delivered', 'poll');
      await f.push.tick(new Date(Date.now() + 1_000));
      assert.equal(sent, 0);
      assert.equal(rows(f.db)[0].status, 'discarded');
      run(f.db, "DELETE FROM task_trace WHERE task_id=? AND kind='delivered'", task.id);
      failure('failed');
      await f.push.tick(new Date(Date.now() + 1_000));
      assert.equal(sent, 1);
    } finally { f.close(); }
  });
});

describe('owner API and live stream', () => {
  it('requires the owner session and same origin, omits secrets, and sends sparse post-commit invalidations', async () => {
    const env = await startService({ adminChannel: false });
    try {
      assert.equal((await fetch(env.base + '/api/owner/notifications')).status, 401);
      assert.equal((await fetch(env.base + '/api/owner/live')).status, 401);
      const { browser } = await registerOwner(env);
      const cookie = [...browser.cookies].map(([k, v]) => `${k}=${v}`).join('; ');
      const status = await browser.json<{ public_key: string; devices: unknown[] }>('/api/owner/notifications');
      assert.ok(status.public_key);
      assert.deepEqual(status.devices, []);
      const malicious = await fetch(env.base + '/api/owner/notifications', { method: 'POST', headers: { cookie, origin: 'https://elsewhere.test', 'content-type': 'application/json' }, body: JSON.stringify(device().subscription) });
      assert.equal(malicious.status, 403);
      const invalid = await browser.fetch('/api/owner/notifications', { json: device('https://private.example.test/test').subscription });
      assert.equal(invalid.status, 400);
      const opted = await browser.json<{ id: string }>('/api/owner/notifications', { json: device().subscription });
      assert.ok(opted.id);
      assert.equal((await browser.fetch(`/api/owner/notifications/${opted.id}`, { method: 'DELETE' })).status, 200);
      const cross = await fetch(env.base + '/api/owner/live', { headers: { cookie, origin: 'https://elsewhere.test' } });
      assert.equal(cross.status, 403);
      const stream = await browser.fetch('/api/owner/live');
      assert.match(stream.headers.get('content-type')!, /text\/event-stream/);
      assert.match(stream.headers.get('cache-control')!, /no-store/);
      const reader = stream.body!.getReader();
      const nextEvent = async () => {
        let text = '';
        for (let i = 0; i < 5; i++) {
          const chunk = await reader.read();
          if (chunk.done) break;
          text += Buffer.from(chunk.value).toString();
          if (text.includes('event: invalidate') && text.includes('data: {}')) break;
        }
        return text;
      };
      try {
        assert.match(await nextEvent(), /event: invalidate/);
        await browser.json('/api/owner/tasks', { json: { title: 'Sensitive title' } });
        const update = await nextEvent();
        assert.match(update, /event: invalidate/);
        assert.match(update, /data: \{\}/);
        assert.ok(!update.includes('Sensitive title'));
      } finally { await reader.cancel(); }
    } finally { await env.close(); }
  });
});

describe('service worker has no private cache and allows only local notification links', () => {
  it('uses generic fixed messages and a stable task tag; rejects non-workspace URL clicks', async () => {
    const listeners = new Map<string, (event: any) => void>();
    let shown: any;
    let opened = '';
    const self = {
      addEventListener: (event: string, fn: (e: any) => void) => listeners.set(event, fn),
      location: { origin: 'https://workspace.example.test' },
      registration: { showNotification: async (title: string, options: object) => { shown = { title, ...options }; } },
      clients: { matchAll: async () => [], openWindow: async (url: string) => { opened = url; } },
    };
    runInNewContext(readFileSync(new URL('../ui/public/sw.js', import.meta.url), 'utf8'), { self, URL });
    assert.equal(listeners.has('fetch'), false);
    let done: Promise<unknown> = Promise.resolve();
    const waitUntil = (p: Promise<unknown>) => { done = p; };
    listeners.get('push')!({ data: { json: () => ({ path: '/tasks/tsk_demo#conversation', kind: 'question', title: 'TOP SECRET' }) }, waitUntil });
    await done;
    assert.deepEqual(JSON.parse(JSON.stringify(shown)), { title: 'Workspace', body: 'An agent needs your answer.', icon: '/icon-192.png', tag: 'workspace:/tasks/tsk_demo#conversation', data: { path: '/tasks/tsk_demo#conversation' } });
    listeners.get('notificationclick')!({ notification: { close: () => {}, data: { path: 'https://evil.test/' } }, waitUntil });
    await done;
    assert.equal(opened, 'https://workspace.example.test/inbox');
    listeners.get('notificationclick')!({ notification: { close: () => {}, data: { path: '/tasks/tsk_demo#conversation' } }, waitUntil });
    await done;
    assert.equal(opened, 'https://workspace.example.test/tasks/tsk_demo#conversation');
  });
});
