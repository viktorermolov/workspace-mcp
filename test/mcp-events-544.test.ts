import assert from 'node:assert/strict';
import { createHmac, randomBytes } from 'node:crypto';
import { after, before, describe, it } from 'node:test';
import type { Client } from '@modelcontextprotocol/client';
import * as z from 'zod';
import { all, get, run } from '../src/db/db.ts';
import { RateLimiter } from '../src/util/ratelimit.ts';
import { EVENT_ERRORS, MAX_SUBSCRIPTIONS_PER_AGENT } from '../src/webhooks/events.ts';
import { call, connectAgent, registerOwner, startService, type Browser, type TestEnv } from './helpers/harness.ts';

/**
 * #544: the MCP Events extension (SEP-3415): events/list, events/poll, events/stream, events/subscribe and
 * events/unsubscribe, for the events the wake-up webhooks already know, with the same rules for who is woken.
 */

type Sent = { url: string; headers: Record<string, string>; body: string };
type Provider = Awaited<ReturnType<typeof connectAgent>>['provider'];
const loose = z.looseObject({});
const secret = () => `whsec_${randomBytes(32).toString('base64')}`;
const later = (s: number) => new Date(Date.now() + s * 1000);
const errorOf = async (p: Promise<unknown>) => {
  try {
    await p;
  } catch (e) {
    return e as { code: number; message: string; data?: Record<string, unknown> };
  }
  throw new Error('expected an error');
};
/** The signature a receiver computes from the secret it chose: v1,base64(HMAC-SHA256(key, id.timestamp.body)). */
const sign = (sec: string, h: Record<string, string>, body: string) =>
  `v1,${createHmac('sha256', Buffer.from(sec.slice(6), 'base64')).update(`${h['webhook-id']}.${h['webhook-timestamp']}.${body}`).digest('base64')}`;

describe('MCP Events (#544)', () => {
  let env: TestEnv;
  let owner: Browser;
  let hub: Client;
  let field: Client;
  let fieldProvider: Provider;
  const boss = { claimed_role: 'chief', agent: 'boss' };
  const ada = { claimed_role: 'builder', agent: 'ada' };
  let sent: Sent[] = [];
  /** What the receiver answers: echoes the challenge of a verification, and by default says ok to everything else. */
  let answer: (s: Sent) => { status: number; snippet: string } = (s) => {
    const j = JSON.parse(s.body) as { type?: string; challenge?: string };
    return { status: 200, snippet: j.type === 'verification' ? JSON.stringify({ challenge: j.challenge }) : 'ok' };
  };
  const req = (c: Client, method: string, params: Record<string, unknown> = {}) => c.request({ method, params } as never, loose as never) as Promise<Record<string, any>>;
  const task = (title: string, extra: Record<string, unknown> = {}) => call(hub, 'save_task', { title, role: 'builder', for_agent: 'ada', ...boss, ...extra });
  const subscribe = (url: string, sec: string, extra: Record<string, unknown> = {}, name = 'task.assigned') =>
    req(field, 'events/subscribe', { name, arguments: { for_agent: 'ada' }, delivery: { mode: 'webhook', url, secret: sec }, ...extra });
  const deliveries = (urlPart: string) => sent.filter((s) => s.url.includes(urlPart) && !JSON.parse(s.body).type);
  const flush = async (seconds = 1) => {
    await env.svc.webhooks.tick(later(seconds));
    await env.svc.webhooks.drain();
  };

  before(async () => {
    env = await startService();
    owner = (await registerOwner(env)).browser;
    hub = (await connectAgent(env, owner, 'Hub')).client;
    ({ client: field, provider: fieldProvider } = await connectAgent(env, owner, 'Field'));
    const { connections } = await owner.json<{ connections: { client_id: string; name: string }[] }>('/api/owner/connections');
    const hubId = connections.find((c) => c.name === 'Hub')!.client_id;
    const fieldId = connections.find((c) => c.name === 'Field')!.client_id;
    for (const name of ['Chief', 'Builder']) await owner.json('/api/owner/roles', { json: { name, instruction: `${name} work.` } });
    await owner.json(`/api/owner/connections/${encodeURIComponent(hubId)}/roles`, { json: { roles: ['chief', 'builder'], confirm: true } });
    await owner.json(`/api/owner/connections/${encodeURIComponent(fieldId)}/roles`, { json: { roles: ['builder'], confirm: true } });
    for (const [name, platform, roles] of [['Boss', hubId, ['chief']], ['Ada', fieldId, ['builder']], ['Bob', fieldId, ['builder']]] as const) {
      await owner.json('/api/owner/agents', { json: { name, platform, roles } });
    }
    env.svc.webhooks.sendEvent = async (url, headers, body) => {
      const s = { url, headers, body };
      sent.push(s);
      return answer(s);
    };
    env.svc.webhooks.events!.verificationsPerConnection = new RateLimiter(1000, 3_600_000);
  });

  after(async () => {
    for (const c of [hub, field]) await c?.close();
    await env?.close();
  });

  it('announces the extension in both capability forms, over both protocol eras', async () => {
    assert.deepEqual(field.getServerCapabilities()?.extensions?.['io.modelcontextprotocol/events'], { listChanged: false });
    const token = (await fieldProvider.tokens())!.access_token;
    const post = async (body: unknown, headers: Record<string, string> = {}) =>
      (await fetch(env.config.mcpUrl, { method: 'POST', headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json', accept: 'application/json, text/event-stream', ...headers }, body: JSON.stringify(body) })).text();
    const legacy = await post({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-11-25', capabilities: {}, clientInfo: { name: 'x', version: '1' } } });
    const initCaps = JSON.parse(legacy.split('data: ')[1]!).result.capabilities;
    assert.deepEqual(initCaps.events, {}, 'the top-level key ChatGPT reads');
    assert.deepEqual(initCaps.extensions['io.modelcontextprotocol/events'], { listChanged: false }, 'the SEP form');
    const meta = { 'io.modelcontextprotocol/protocolVersion': '2026-07-28', 'io.modelcontextprotocol/clientInfo': { name: 'x', version: '1' }, 'io.modelcontextprotocol/clientCapabilities': {} };
    const modern = JSON.parse(await post({ jsonrpc: '2.0', id: 2, method: 'server/discover', params: { _meta: meta } }, { 'mcp-protocol-version': '2026-07-28', 'mcp-method': 'server/discover' }));
    assert.deepEqual(modern.result.capabilities.events, {});
    assert.deepEqual(modern.result.capabilities.extensions['io.modelcontextprotocol/events'], { listChanged: false });
  });

  it('lists the six events with all three delivery modes and their schemas', async () => {
    const r = await req(field, 'events/list');
    assert.deepEqual(r.events.map((e: { name: string }) => e.name), ['task.assigned', 'task.updated', 'task.commented', 'task.unblocked', 'role.updated', 'review.commented']);
    for (const e of r.events) {
      assert.deepEqual(e.delivery, ['webhook', 'poll', 'push']);
      assert.equal(e.inputSchema.type, 'object');
      assert.deepEqual(e.payloadSchema.required, ['log_id', 'agent']);
    }
  });

  describe('poll', () => {
    it('starts from now with a null cursor, then returns what woke the agent, and nothing it did itself', async () => {
      const start = await req(field, 'events/poll', { name: 'task.assigned', arguments: { for_agent: 'ada' }, cursor: null });
      assert.deepEqual([start.events, start.truncated, start.hasMore], [[], false, false]);
      assert.match(start.cursor, /^ev_\d+$/);
      await task('Poll me');
      const a = await req(field, 'events/poll', { name: 'task.assigned', arguments: { for_agent: 'ada' }, cursor: start.cursor });
      assert.equal(a.events.length, 1);
      const [e] = a.events;
      assert.equal(e.name, 'task.assigned');
      assert.match(e.eventId, /^evt_\d+$/);
      assert.deepEqual(e.data, { log_id: Number(e.eventId.slice(4)), agent: 'ada', role: 'builder', entity_type: 'task', entity_id: e.data.entity_id });
      assert.match(e.data.entity_id, /^task_/);
      assert.ok(Number(a.cursor.slice(3)) >= e.data.log_id);
      assert.equal(a.nextPollMs, 5000);
      const again = await req(field, 'events/poll', { name: 'task.assigned', arguments: { for_agent: 'ada' }, cursor: a.cursor });
      assert.deepEqual(again.events, [], 'the same entry is not returned twice');
      // The same call, with the same sole-agent rules as everywhere: the platform has two agents, so the agent must be named.
      assert.equal((await errorOf(req(field, 'events/poll', { name: 'task.assigned', cursor: null }))).code, EVENT_ERRORS.InvalidParams);
    });

    it('pages with maxEvents and hasMore, and never skips an entry between pages', async () => {
      const from = (await req(field, 'events/poll', { name: 'task.assigned', arguments: { for_agent: 'ada' }, cursor: null })).cursor;
      for (const n of [1, 2, 3]) await task(`Page ${n}`);
      const first = await req(field, 'events/poll', { name: 'task.assigned', arguments: { for_agent: 'ada' }, cursor: from, maxEvents: 2 });
      assert.equal(first.events.length, 2);
      assert.equal(first.hasMore, true);
      const second = await req(field, 'events/poll', { name: 'task.assigned', arguments: { for_agent: 'ada' }, cursor: first.cursor, maxEvents: 2 });
      assert.equal(second.events.length, 1);
      assert.equal(second.hasMore, false);
      assert.deepEqual([...first.events, ...second.events].map((e: { data: { log_id: number } }) => e.data.log_id), [...new Set([...first.events, ...second.events].map((e: { data: { log_id: number } }) => e.data.log_id))].sort((x, y) => x - y));
    });

    it('does not return an entry made before maxAgeMs, and reports a cursor from another timeline as truncated', async () => {
      const from = (await req(field, 'events/poll', { name: 'task.assigned', arguments: { for_agent: 'ada' }, cursor: null })).cursor;
      await task('Old news');
      await new Promise((r) => setTimeout(r, 40));
      const aged = await req(field, 'events/poll', { name: 'task.assigned', arguments: { for_agent: 'ada' }, cursor: from, maxAgeMs: 5 });
      assert.deepEqual(aged.events, [], 'older than maxAgeMs');
      const recent = await req(field, 'events/poll', { name: 'task.assigned', arguments: { for_agent: 'ada' }, cursor: from, maxAgeMs: 60_000 });
      assert.equal(recent.events.length, 1);
      const future = await req(field, 'events/poll', { name: 'task.assigned', arguments: { for_agent: 'ada' }, cursor: 'ev_999999999' });
      assert.equal(future.truncated, true);
      assert.deepEqual(future.events, []);
    });

    it('refuses what the extension says to refuse', async () => {
      assert.deepEqual((await errorOf(req(field, 'events/poll', { name: 'nope', cursor: null }))).data, { kind: 'event' });
      assert.equal((await errorOf(req(field, 'events/poll', { name: 'task.assigned', arguments: { for_agent: 'ada' }, cursor: 'garbage' }))).code, EVENT_ERRORS.InvalidParams);
      assert.equal((await errorOf(req(field, 'events/poll', { name: 'task.assigned', arguments: { for_agent: 'ada', other: 1 }, cursor: null }))).code, EVENT_ERRORS.InvalidParams);
      // Boss's platform is not Ada's: an agent reads the events of its own platform's agents only.
      assert.equal((await errorOf(req(hub, 'events/poll', { name: 'task.assigned', arguments: { for_agent: 'ada' }, cursor: null }))).code, EVENT_ERRORS.Forbidden);
    });

    it('shows readers in the dashboard data', async () => {
      const readers = env.svc.webhooks.events!.readers(get<{ id: string }>(env.svc.db, 'SELECT id FROM member')!.id);
      const r = readers.find((x) => x.agent === 'ada' && x.name === 'task.assigned' && x.mode === 'poll')!;
      assert.ok(r.requests >= 3 && r.events_sent >= 1);
    });
  });

  describe('push', () => {
    /** Opens events/stream over HTTP and gives back the messages as they arrive. */
    async function open(params: Record<string, unknown>) {
      const token = (await fieldProvider.tokens())!.access_token;
      const meta = { 'io.modelcontextprotocol/protocolVersion': '2026-07-28', 'io.modelcontextprotocol/clientInfo': { name: 'x', version: '1' }, 'io.modelcontextprotocol/clientCapabilities': {} };
      const ac = new AbortController();
      const res = await fetch(env.config.mcpUrl, {
        method: 'POST',
        signal: ac.signal,
        headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json', accept: 'application/json, text/event-stream', 'mcp-protocol-version': '2026-07-28', 'mcp-method': 'events/stream', 'mcp-name': String(params.name) },
        body: JSON.stringify({ jsonrpc: '2.0', id: 77, method: 'events/stream', params: { ...params, _meta: meta } }),
      });
      if (!String(res.headers.get('content-type')).includes('text/event-stream')) {
        const json = JSON.parse(await res.text());
        return { res, messages: [json], until: async (pred: (m: any) => boolean) => [json].find(pred), close: async () => undefined };
      }
      const reader = res.body!.getReader();
      const decoder = new TextDecoder();
      let buffer = '';
      const messages: any[] = [];
      const pump = (async () => {
        try {
          for (;;) {
            const { done, value } = await reader.read();
            if (done) return;
            buffer += decoder.decode(value, { stream: true });
            for (let i = buffer.indexOf('\n\n'); i >= 0; i = buffer.indexOf('\n\n')) {
              const block = buffer.slice(0, i);
              buffer = buffer.slice(i + 2);
              const data = block.split('\n').find((l) => l.startsWith('data: '));
              if (data) messages.push(JSON.parse(data.slice(6)));
            }
          }
        } catch {
          // aborted
        }
      })();
      const until = async (pred: (m: any) => boolean, ms = 8000) => {
        const end = Date.now() + ms;
        while (Date.now() < end) {
          const m = messages.find(pred);
          if (m) return m;
          await new Promise((r) => setTimeout(r, 50));
        }
        throw new Error(`no matching message in ${ms} ms: ${JSON.stringify(messages)}`);
      };
      return { res, messages, until, close: async () => { ac.abort(); await pump; } };
    }

    it('confirms, then pushes what happens with its cursor, and lets go when the client cancels', async () => {
      const s = await open({ name: 'task.assigned', arguments: { for_agent: 'ada' }, cursor: null, heartbeatMs: 5000 });
      try {
        assert.equal(s.res.status, 200);
        const active = await s.until((m) => m.method === 'notifications/events/active');
        assert.equal(active.params.heartbeatMs, 5000);
        assert.equal(active.params.truncated, false);
        assert.equal(active.params._meta['io.modelcontextprotocol/subscriptionId'], 77);
        const open1 = env.svc.webhooks.events!.readers(get<{ id: string }>(env.svc.db, 'SELECT id FROM member')!.id).find((r) => r.mode === 'push')!;
        assert.equal(open1.open_streams, 1);
        await task('Pushed');
        const ev = await s.until((m) => m.method === 'notifications/events/event');
        assert.equal(ev.params.name, 'task.assigned');
        assert.equal(ev.params.data.agent, 'ada');
        assert.match(ev.params.cursor, /^ev_\d+$/);
        assert.equal(ev.params._meta['io.modelcontextprotocol/subscriptionId'], 77);
      } finally {
        await s.close();
      }
      for (let i = 0; i < 40; i++) {
        if (!env.svc.webhooks.events!.readers(get<{ id: string }>(env.svc.db, 'SELECT id FROM member')!.id).some((r) => r.open_streams)) break;
        await new Promise((r) => setTimeout(r, 100));
      }
      assert.equal(env.svc.webhooks.events!.readers(get<{ id: string }>(env.svc.db, 'SELECT id FROM member')!.id).find((r) => r.mode === 'push')!.open_streams, 0, 'the stream is released');
    });

    it('replays from a cursor, and sends a heartbeat when nothing happens', async () => {
      const from = (await req(field, 'events/poll', { name: 'task.assigned', arguments: { for_agent: 'ada' }, cursor: null })).cursor;
      await task('Missed while away');
      const s = await open({ name: 'task.assigned', arguments: { for_agent: 'ada' }, cursor: from, heartbeatMs: 5000 });
      try {
        const ev = await s.until((m) => m.method === 'notifications/events/event');
        assert.equal(ev.params.data.entity_type, 'task');
        const hb = await s.until((m) => m.method === 'notifications/events/heartbeat', 9000);
        assert.match(hb.params.cursor, /^ev_\d+$/);
      } finally {
        await s.close();
      }
    });

    it('refuses what the extension says to refuse, before any stream starts', async () => {
      const s = await open({ name: 'nope', cursor: null });
      try {
        const m = await s.until((x) => x.error);
        assert.equal(m.error.code, EVENT_ERRORS.NotFound);
      } finally {
        await s.close();
      }
    });
  });

  describe('webhook', () => {
    const urlA = 'https://receiver.example.org/hooks/a';

    it('refuses a bad secret, an unsafe address and a mode this call does not offer', async () => {
      assert.equal((await errorOf(subscribe(urlA, 'whsec_short'))).code, EVENT_ERRORS.InvalidParams);
      assert.equal((await errorOf(subscribe(urlA, 'nope'))).code, EVENT_ERRORS.InvalidParams);
      for (const bad of ['http://receiver.example.org/x', 'https://127.0.0.1/x', 'https://localhost/x', 'https://user:pw@receiver.example.org/x', 'https://receiver.example.org/x#frag', 'not a url']) {
        assert.equal((await errorOf(subscribe(bad, secret()))).code, EVENT_ERRORS.InvalidParams, bad);
      }
      const mode = await errorOf(req(field, 'events/subscribe', { name: 'task.assigned', arguments: { for_agent: 'ada' }, delivery: { mode: 'push', url: urlA, secret: secret() } }));
      assert.deepEqual([mode.code, mode.data], [EVENT_ERRORS.Unsupported, { feature: 'deliveryMode', value: 'push' }]);
      assert.equal((await errorOf(req(hub, 'events/subscribe', { name: 'task.assigned', arguments: { for_agent: 'ada' }, delivery: { mode: 'webhook', url: urlA, secret: secret() } }))).code, EVENT_ERRORS.Forbidden);
      assert.equal(sent.length, 0, 'nothing was sent to an address that was refused');
    });

    it('verifies the receiver once, signs the handshake and creates an idempotent subscription', async () => {
      sent = [];
      const sec = secret();
      const r = await subscribe(urlA, sec, { ttlMs: 600_000 });
      assert.match(r.id, /^sub_[0-9a-f]{16}$/);
      assert.equal(r.truncated, false);
      assert.match(r.cursor, /^ev_\d+$/);
      assert.ok(Math.abs(Date.parse(r.refreshBefore) - (Date.now() + 600_000)) < 5000);
      assert.equal(r.deliveryStatus, undefined);
      assert.equal(sent.length, 1);
      const v = sent[0]!;
      assert.equal(v.url, urlA);
      const body = JSON.parse(v.body);
      assert.equal(body.type, 'verification');
      assert.ok(body.challenge.length >= 24);
      assert.match(v.headers['webhook-id']!, /^msg_verification_[A-Za-z0-9_-]+$/);
      assert.equal(v.headers['x-mcp-subscription-id'], r.id);
      assert.equal(v.headers['webhook-signature'], sign(sec, v.headers, v.body), 'signed with the secret the client chose');

      const again = await subscribe(urlA, sec, { ttlMs: 600_000 });
      assert.equal(again.id, r.id);
      assert.equal(sent.length, 1, 'a verified address is not asked again');
      assert.deepEqual(Object.keys(again.deliveryStatus).sort(), ['active', 'lastDeliveryAt', 'lastError']);
      assert.equal(again.deliveryStatus.active, true);
      assert.equal(get<{ n: number }>(env.svc.db, 'SELECT count(*) AS n FROM event_subscription WHERE sub_id = ?', r.id)!.n, 1);
      // Written to the log without the address or the secret.
      const logged = all<{ data: string }>(env.svc.db, "SELECT data FROM event WHERE action = 'webhook.created' AND summary LIKE 'MCP Events%'");
      assert.equal(logged.length, 1);
      assert.ok(!logged[0]!.data.includes('receiver.example.org') && !logged[0]!.data.includes('whsec_'));
    });

    it('reports why verification failed with a fixed category', async () => {
      sent = [];
      answer = () => ({ status: 200, snippet: JSON.stringify({ challenge: 'wrong' }) });
      let e = await errorOf(subscribe('https://receiver.example.org/hooks/b', secret()));
      assert.deepEqual([e.code, e.data], [EVENT_ERRORS.CallbackEndpointError, { reason: 'challenge_failed' }]);
      answer = () => ({ status: 503, snippet: 'secret internals' });
      e = await errorOf(subscribe('https://receiver.example.org/hooks/b', secret()));
      assert.deepEqual(e.data, { reason: 'http_5xx' });
      assert.ok(!e.message.includes('secret internals'));
      answer = () => ({ status: 404, snippet: '' });
      assert.deepEqual((await errorOf(subscribe('https://receiver.example.org/hooks/b', secret()))).data, { reason: 'http_4xx' });
      env.svc.webhooks.sendEvent = async () => { throw new Error('connect ECONNREFUSED 203.0.113.9:443'); };
      assert.deepEqual((await errorOf(subscribe('https://receiver.example.org/hooks/b', secret()))).data, { reason: 'connection_refused' });
      env.svc.webhooks.sendEvent = async (url, headers, body) => { const s = { url, headers, body }; sent.push(s); return answer(s); };
      answer = (s) => ({ status: 200, snippet: JSON.parse(s.body).challenge });
      const plain = await subscribe('https://receiver.example.org/hooks/b', secret());
      assert.match(plain.id, /^sub_/, 'a plain-text echo is accepted too');
      answer = (s) => {
        const j = JSON.parse(s.body) as { type?: string; challenge?: string };
        return { status: 200, snippet: j.type === 'verification' ? JSON.stringify({ challenge: j.challenge }) : 'ok' };
      };
    });

    it('delivers one signed event per request with the id of the webhook-id header, and keeps the wake-up webhooks working', async () => {
      sent = [];
      const wakeCalls: string[] = [];
      env.svc.webhooks.send = async (u) => { wakeCalls.push(u); return { status: 200, snippet: 'ok' }; };
      const sec = secret();
      await subscribe('https://receiver.example.org/hooks/c', sec);
      const wake = await call(field, 'save_webhook', { for_agent: 'ada', url: 'https://receiver.example.org/wake', events: ['task.assigned'], ...ada });
      sent = [];
      await task('Deliver me');
      await flush(11);
      const got = deliveries('/hooks/c');
      assert.equal(got.length, 1);
      const d = got[0]!;
      const body = JSON.parse(d.body);
      assert.deepEqual(Object.keys(body).sort(), ['cursor', 'data', 'eventId', 'name', 'timestamp']);
      assert.equal(body.name, 'task.assigned');
      assert.equal(d.headers['webhook-id'], body.eventId, 'ChatGPT reads the id of the message as the event id');
      assert.match(body.eventId, /^evt_\d+_[A-Za-z0-9]+$/);
      assert.match(d.headers['webhook-id']!, /^[A-Za-z0-9_-]+$/);
      assert.equal(d.headers['webhook-signature'], sign(sec, d.headers, d.body));
      assert.match(d.headers['x-mcp-subscription-id']!, /^sub_/);
      assert.equal(body.data.agent, 'ada');
      assert.equal(body.data.log_id, Number(body.eventId.split('_')[1]));
      assert.equal(body.cursor, `ev_${body.data.log_id}`);
      assert.ok(!d.body.includes('Deliver me'), 'a signal only: no content leaves the workspace');
      assert.deepEqual(wakeCalls, ['https://receiver.example.org/wake'], 'the wake-up webhook fired as before');
      assert.equal(wake.events[0], 'task.assigned');
    });

    it('retries with the same id and a fresh timestamp and signature, and gives up at once on 410', async () => {
      sent = [];
      const sec = secret();
      const dSub = await subscribe('https://receiver.example.org/hooks/d', sec);
      let fail = 1;
      answer = (s) => (JSON.parse(s.body).type === 'verification' ? { status: 200, snippet: JSON.stringify({ challenge: JSON.parse(s.body).challenge }) } : s.url.includes('/hooks/d') && fail-- > 0 ? { status: 500, snippet: '' } : { status: 200, snippet: '' });
      sent = [];
      await task('Retry me');
      await flush();
      assert.equal(deliveries('/hooks/d').length, 1);
      await flush(11);
      const tries = deliveries('/hooks/d');
      assert.equal(tries.length, 2, 'retried after 10 seconds');
      assert.equal(tries[0]!.headers['webhook-id'], tries[1]!.headers['webhook-id']);
      assert.equal(tries[1]!.headers['webhook-signature'], sign(sec, tries[1]!.headers, tries[1]!.body));
      assert.equal(tries[0]!.body, tries[1]!.body);

      answer = (s) => ({ status: s.url.includes('/hooks/d') ? 410 : 200, snippet: '' });
      sent = [];
      await task('Gone');
      await flush();
      await flush(2000);
      assert.equal(deliveries('/hooks/d').length, 1, '410 is not retried');
      const last = get<{ status: string; attempts: number }>(env.svc.db, "SELECT d.status, d.attempts FROM webhook_delivery d JOIN event_subscription s ON s.webhook_id = d.webhook_id WHERE s.sub_id = ? ORDER BY d.created_at DESC, d.rowid DESC LIMIT 1", dSub.id)!;
      assert.deepEqual([last.status, last.attempts], ['failed', 1]);
      answer = (s) => ({ status: 200, snippet: JSON.parse(s.body).type === 'verification' ? JSON.stringify({ challenge: JSON.parse(s.body).challenge }) : '' });
    });

    it('signs with both secrets for a while after a rotation, and reports delivery status on refresh', async () => {
      const oldSecret = secret();
      const url = 'https://receiver.example.org/hooks/e';
      await subscribe(url, oldSecret);
      const fresh = secret();
      await subscribe(url, fresh);
      sent = [];
      await task('Rotated');
      await flush();
      const d = deliveries('/hooks/e')[0]!;
      assert.equal(d.headers['webhook-signature'], `${sign(fresh, d.headers, d.body)} ${sign(oldSecret, d.headers, d.body)}`);
      const refreshed = await subscribe(url, fresh);
      assert.equal(refreshed.deliveryStatus.active, true);
      assert.ok(refreshed.deliveryStatus.lastDeliveryAt);
      assert.equal(refreshed.deliveryStatus.lastError, null);
    });

    it('queues again what a lapsed subscription missed when the client brings its cursor', async () => {
      const url = 'https://receiver.example.org/hooks/f';
      const sec = secret();
      const first = await subscribe(url, sec);
      await req(field, 'events/unsubscribe', { name: 'task.assigned', arguments: { for_agent: 'ada' }, delivery: { url } });
      sent = [];
      await task('While away');
      await flush();
      assert.equal(deliveries('/hooks/f').length, 0, 'an ended subscription gets nothing');
      const back = await subscribe(url, sec, { cursor: first.cursor });
      assert.equal(back.truncated, false);
      await flush();
      assert.equal(deliveries('/hooks/f').length, 1, 'the entry after the cursor is delivered');
      await subscribe(url, sec, { cursor: first.cursor });
      await flush();
      assert.equal(deliveries('/hooks/f').length, 1, 'and not again once it is delivered');
    });

    it('ends a subscription on unsubscribe, idempotently, and leaves it visible to the owner', async () => {
      const url = 'https://receiver.example.org/hooks/g';
      const r = await subscribe(url, secret());
      const gone = await req(field, 'events/unsubscribe', { name: 'task.assigned', arguments: { for_agent: 'ada' }, delivery: { url } });
      assert.ok(gone);
      await req(field, 'events/unsubscribe', { name: 'task.assigned', arguments: { for_agent: 'ada' }, delivery: { url } });
      await req(field, 'events/unsubscribe', { name: 'task.assigned', arguments: { for_agent: 'ada' }, delivery: { url: 'https://receiver.example.org/never' } });
      sent = [];
      await task('After the end');
      await flush();
      assert.equal(deliveries('/hooks/g').length, 0);
      const row = get<{ expires_at: string; webhook_id: string }>(env.svc.db, 'SELECT * FROM event_subscription WHERE sub_id = ?', r.id)!;
      assert.ok(row.expires_at <= new Date().toISOString());
      assert.ok(get(env.svc.db, 'SELECT 1 FROM webhook WHERE id = ?', row.webhook_id), 'an agent cannot delete a webhook: the row stays for the owner');
    });

    it('shows subscriptions to the owner, who can switch one off but not change it, and a refresh does not switch it back on', async () => {
      const url = 'https://receiver.example.org/hooks/h';
      const r = await subscribe(url, secret());
      const { webhooks } = await owner.json<{ webhooks: { id: string; url: string; enabled: boolean; subscription?: { name: string; id: string; expired: boolean; verified: boolean } }[] }>('/api/owner/webhooks');
      const mine = webhooks.find((w) => w.subscription?.id === r.id)!;
      assert.deepEqual([mine.subscription!.name, mine.subscription!.expired, mine.subscription!.verified, mine.enabled], ['task.assigned', false, true, true]);
      await assert.rejects(owner.json('/api/owner/webhooks', { json: { id: mine.id, url: 'https://evil.example.org/x' } }), /MCP Events subscription/);
      await assert.rejects(owner.json(`/api/owner/webhooks/${mine.id}/secret`), /not stored for display/);
      await owner.json('/api/owner/webhooks', { json: { id: mine.id, enabled: false } });
      const refreshed = await subscribe(url, secret());
      assert.equal(refreshed.deliveryStatus.active, false, 'the client is told it is not active');
      sent = [];
      await task('Owner said no');
      await flush();
      assert.equal(deliveries('/hooks/h').length, 0);
      assert.equal(get<{ enabled: number }>(env.svc.db, 'SELECT enabled FROM webhook WHERE id = ?', mine.id)!.enabled, 0);
    });

    it('removes subscriptions that expired long ago, and logs it', async () => {
      const url = 'https://receiver.example.org/hooks/old';
      const r = await subscribe(url, secret());
      run(env.svc.db, "UPDATE event_subscription SET expires_at = '2020-01-01T00:00:00.000Z' WHERE sub_id = ?", r.id);
      assert.ok(env.svc.webhooks.events!.sweep() >= 1);
      assert.equal(get(env.svc.db, 'SELECT 1 FROM event_subscription WHERE sub_id = ?', r.id), undefined);
      assert.ok(get(env.svc.db, "SELECT 1 FROM event WHERE action = 'webhook.deleted' AND summary LIKE 'Expired MCP Events%'"));
    });

    it('does not deliver after the granted lifetime is over', async () => {
      const url = 'https://receiver.example.org/hooks/short';
      const r = await subscribe(url, secret(), { ttlMs: 1 });
      assert.ok(Date.parse(r.refreshBefore) - Date.now() >= 50_000, 'a lifetime shorter than the minimum is raised to it');
      run(env.svc.db, "UPDATE event_subscription SET expires_at = '2020-01-01T00:00:00.000Z' WHERE sub_id = ?", r.id);
      sent = [];
      await task('Too late');
      await flush();
      assert.equal(deliveries('/hooks/short').length, 0);
    });

    it('limits what one agent may hold, without using up the wake-up webhooks', async () => {
      for (let i = 0; i < 40; i++) {
        const n = get<{ n: number }>(env.svc.db, "SELECT count(*) AS n FROM event_subscription s JOIN webhook w ON w.id = s.webhook_id WHERE s.expires_at > ? AND w.agent_id = (SELECT id FROM agent WHERE slug = 'ada')", new Date().toISOString())!.n;
        if (n >= MAX_SUBSCRIPTIONS_PER_AGENT) break;
        await subscribe(`https://receiver.example.org/many/${i}`, secret(), {}, 'task.updated');
      }
      const e = await errorOf(subscribe('https://receiver.example.org/many/over', secret(), {}, 'task.updated'));
      assert.deepEqual([e.code, e.data], [EVENT_ERRORS.ResourceExhausted, { limit: 'subscriptions_per_agent', max: MAX_SUBSCRIPTIONS_PER_AGENT }]);
      const listed = await call<{ webhooks: unknown[] }>(field, 'list_webhooks', ada);
      assert.ok(listed.webhooks.length > MAX_SUBSCRIPTIONS_PER_AGENT / 2);
      // The two webhooks an agent may make for itself are still free: ada has one wake-up webhook so far.
      await call(field, 'save_webhook', { for_agent: 'ada', url: 'https://receiver.example.org/wake2', events: ['task.updated'], ...ada });
    });
  });
});
