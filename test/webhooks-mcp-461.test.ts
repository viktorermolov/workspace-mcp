import assert from 'node:assert/strict';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { after, before, describe, it } from 'node:test';
import { all, get } from '../src/db/db.ts';
import { hmacSha256Hex } from '../src/util/crypto.ts';
import { MAX_MCP_WEBHOOKS } from '../src/webhooks/dispatcher.ts';
import { call, connectAgent, registerOwner, startService, type Browser, type TestEnv } from './helpers/harness.ts';

/**
 * #461: the owner or the orchestrator (the agent the owner marked, decision 0014) manages wake-up webhooks over MCP,
 * with the dashboard's address, event and encryption rules. Stored secrets never come back over MCP.
 * Checked in warning mode (the default), where an ordinary agent or a spoofed orchestrator is still refused.
 */

type Client = Awaited<ReturnType<typeof connectAgent>>['client'];
type Hook = {
  id: string;
  role: string;
  url: string;
  events: string[];
  enabled: boolean;
  has_authorization: boolean;
  deliveries: { delivered: number; failed: number; pending: number };
  last_delivery: { status: string; http_status: number | null } | null;
  recent_deliveries?: { status: string; events: { type: string }[] }[];
};
const error = (e: unknown) => {
  const text = (e as Error).message;
  try {
    return JSON.parse(text) as { error: string; message: string };
  } catch {
    return { error: 'schema', message: text };
  }
};
const refused = (code: string, pattern?: RegExp) => (e: unknown) => error(e).error === code && (!pattern || pattern.test(error(e).message));
const later = (s: number) => new Date(Date.now() + s * 1000);
const KEY = 'Bearer receiver-key-for-461';

async function setup(env: TestEnv) {
  const owner = (await registerOwner(env)).browser;
  const hub = (await connectAgent(env, owner, 'Hub')).client;
  const field = (await connectAgent(env, owner, 'Field')).client;
  const draft = (await connectAgent(env, owner, 'Draft')).client;
  const { connections } = await owner.json<{ connections: { client_id: string; name: string }[] }>('/api/owner/connections');
  const hubId = connections.find((c) => c.name === 'Hub')!.client_id;
  const fieldId = connections.find((c) => c.name === 'Field')!.client_id;
  for (const name of ['Chief', 'Worker', 'Builder', 'Retired']) await owner.json('/api/owner/roles', { json: { name, instruction: `${name} work.` } });
  await owner.json(`/api/owner/connections/${encodeURIComponent(hubId)}/roles`, { json: { roles: ['chief', 'worker'], confirm: true } });
  await owner.json(`/api/owner/connections/${encodeURIComponent(fieldId)}/roles`, { json: { roles: ['worker'], confirm: true } });
  await owner.json('/api/owner/agents', { json: { name: 'Boss', platform: hubId, roles: ['chief', 'worker'] } });
  await owner.json('/api/owner/agents', { json: { name: 'Hana', platform: hubId, roles: ['worker'] } });
  await owner.json('/api/owner/agents', { json: { name: 'Wally', platform: fieldId, roles: ['worker'] } });
  const chief = await owner.json<{ id: string }>('/api/owner/entity/role/chief');
  await owner.json(`/api/owner/roles/${encodeURIComponent(chief.id)}/edit-any`, { json: { edit_any: true } });
  // Decision 0014: edit_any grants nothing now; the owner marks the orchestrator on the agent.
  await owner.json('/api/owner/agents/boss/orchestrator', { json: { orchestrator: true } });
  const retired = await owner.json<{ id: string }>('/api/owner/entity/role/retired');
  await owner.json('/api/owner/archive', { json: { type: 'role', id: retired.id } });
  const settings = await owner.json<{ role_enforcement: string }>('/api/owner/connections');
  assert.equal(settings.role_enforcement, 'warn');
  return { owner, hub, field, draft };
}

describe('webhooks over MCP (#461)', () => {
  let env: TestEnv;
  let owner: Browser;
  let hub: Client;
  let field: Client;
  let draft: Client;
  let receiver: http.Server;
  let received: { headers: http.IncomingHttpHeaders; body: string }[] = [];
  let port = 0;
  const boss = { claimed_role: 'chief', agent: 'boss' };
  const worker = { claimed_role: 'worker', agent: 'wally' };
  // An ordinary agent, one claiming chief, a platform with no named agent, and an agent on the orchestrator's platform that is not the orchestrator.
  const outsiders = () => [
    { client: field, args: worker },
    { client: field, args: { claimed_role: 'chief', agent: 'wally' } },
    { client: draft, args: { claimed_role: 'chief' } },
    { client: hub, args: { claimed_role: 'chief', agent: 'hana' } },
  ];

  before(async () => {
    receiver = http.createServer((req, res) => {
      let body = '';
      req.on('data', (c) => (body += c));
      req.on('end', () => {
        received.push({ headers: req.headers, body });
        res.writeHead(200).end('ok');
      });
    });
    await new Promise<void>((r) => receiver.listen(0, '127.0.0.1', r));
    port = (receiver.address() as AddressInfo).port;
    env = await startService({ env: { WEBHOOK_ALLOW_PRIVATE_ADDRESSES: 'true' } });
    ({ owner, hub, field, draft } = await setup(env));
  });

  after(async () => {
    for (const c of [hub, field, draft]) await c?.close();
    await env?.close();
    receiver?.close();
  });

  it('keeps an agent that is not the orchestrator away from webhooks that are not its own, in warning mode', async () => {
    // #464 changed this test: a named agent may now list its own webhooks (none here), so list_webhooks answers it with an
    // empty list instead of refusing. Everything that reaches the owner's role webhook is still refused, as before.
    const owned = await owner.json<{ id: string }>('/api/owner/webhooks', { json: { role: 'builder', url: `http://127.0.0.1:${port}/owner`, events: ['task.assigned'] } });
    const count = () => get<{ n: number }>(env.svc.db, 'SELECT count(*) AS n FROM webhook')!.n;
    const deliveries = () => get<{ n: number }>(env.svc.db, 'SELECT count(*) AS n FROM webhook_delivery')!.n;
    const before = [count(), deliveries()];
    for (const o of outsiders()) {
      const named = 'agent' in o.args;
      if (named) assert.deepEqual((await call<{ webhooks: Hook[] }>(o.client, 'list_webhooks', o.args)).webhooks, [], 'an agent sees only its own webhooks');
      else await assert.rejects(call(o.client, 'list_webhooks', o.args), refused('forbidden'));
      await assert.rejects(call(o.client, 'list_webhooks', { id: owned.id, ...o.args }), refused('forbidden'));
      await assert.rejects(call(o.client, 'save_webhook', { role: 'builder', url: `http://127.0.0.1:${port}/x`, events: ['task.assigned'], ...o.args }), refused('forbidden'));
      await assert.rejects(call(o.client, 'save_webhook', { id: owned.id, enabled: false, ...o.args }), refused('forbidden'));
      await assert.rejects(call(o.client, 'test_webhook', { id: owned.id, ...o.args }), refused('forbidden'));
      await assert.rejects(call(o.client, 'delete_webhook', { id: owned.id, ...o.args }), refused('forbidden'));
    }
    // Without a claimed role or an agent on a platform with two agents, too.
    await assert.rejects(call(hub, 'list_webhooks', {}), refused('forbidden'));
    assert.deepEqual([count(), deliveries()], before, 'a refused call writes nothing');
    const hook = await owner.json<Hook>(`/api/owner/webhooks`);
    assert.ok(JSON.stringify(hook).includes(owned.id));
    await owner.json(`/api/owner/webhooks/${owned.id}`, { method: 'DELETE' });
  });

  it('lets the orchestrator create a webhook that delivers like one made in the dashboard, without returning secrets', async () => {
    const made = await call<Hook>(hub, 'save_webhook', { role: 'builder', url: `http://127.0.0.1:${port}/wake`, authorization: KEY, events: ['task.assigned'], ...boss });
    assert.equal(made.role, 'builder');
    assert.equal(made.enabled, true);
    assert.equal(made.has_authorization, true);
    assert.deepEqual(made.events, ['task.assigned']);
    assert.equal(made.last_delivery, null);
    const row = get<{ auth_enc: string; signing_secret_enc: string }>(env.svc.db, 'SELECT auth_enc, signing_secret_enc FROM webhook WHERE id = ?', made.id)!;
    assert.ok(!row.auth_enc.includes('receiver-key-for-461'), 'the Authorization value is stored encrypted');
    const ev = get<{ agent: string; claimed_role: string }>(env.svc.db, "SELECT agent, claimed_role FROM event WHERE action = 'webhook.created' ORDER BY id DESC LIMIT 1")!;
    assert.deepEqual({ ...ev }, { agent: 'boss', claimed_role: 'chief' });

    const { signing_secret: secret } = await owner.json<{ signing_secret: string }>(`/api/owner/webhooks/${made.id}/secret`);
    const listed = await call<{ webhooks: Hook[]; events: string[] }>(hub, 'list_webhooks', boss);
    const one = await call<Hook>(hub, 'list_webhooks', { id: made.id, ...boss });
    for (const text of [JSON.stringify(made), JSON.stringify(listed), JSON.stringify(one)]) {
      assert.ok(!text.includes('receiver-key-for-461'), 'the Authorization value is never returned');
      assert.ok(!text.includes(secret), 'the signing secret is never returned');
    }
    assert.deepEqual(listed.webhooks.map((h) => h.id), [made.id]);
    assert.ok(listed.events.includes('task.unblocked'));

    // A task assigned to the role wakes the receiver with the stored header and a valid signature.
    received = [];
    await call(field, 'save_task', { title: 'Build the shelf', role: 'builder', ...worker });
    await env.svc.webhooks.tick(later(11));
    assert.equal(received.length, 1);
    const r = received[0]!;
    assert.equal(r.headers.authorization, KEY);
    const ts = String(r.headers['x-workspace-timestamp']);
    assert.equal(r.headers['x-workspace-signature'], `sha256=${hmacSha256Hex(secret, `${ts}.${r.body}`)}`);
    const body = JSON.parse(r.body) as { type: string; role: string };
    assert.equal(body.type, 'task.assigned');
    assert.equal(body.role, 'builder');
    assert.ok(!r.body.includes('Build the shelf'), 'the signal carries no content');

    const after = await call<Hook>(hub, 'list_webhooks', { id: made.id, ...boss });
    assert.equal(after.last_delivery?.status, 'delivered');
    assert.equal(after.last_delivery?.http_status, 200);
    assert.equal(after.deliveries.delivered, 1);
  });

  it('sends one test at a time, updates, disables and deletes', async () => {
    const [hook] = (await call<{ webhooks: Hook[] }>(hub, 'list_webhooks', boss)).webhooks;
    // Hold the first test on the wire, so the second call finds it pending.
    const send = env.svc.webhooks.send;
    let release!: () => void;
    const held = new Promise<void>((r) => (release = r));
    env.svc.webhooks.send = async (...args) => {
      await held;
      return send(...args);
    };
    const queued = await call<{ delivery_id: string }>(hub, 'test_webhook', { id: hook!.id, ...boss });
    assert.match(queued.delivery_id, /^dlv_/);
    await assert.rejects(call(hub, 'test_webhook', { id: hook!.id, ...boss }), refused('invalid', /still pending/));
    release();
    await env.svc.webhooks.drain();
    env.svc.webhooks.send = send;
    const tested = await call<Hook>(hub, 'list_webhooks', { id: hook!.id, deliveries: 5, ...boss });
    assert.equal(tested.recent_deliveries![0]!.events[0]!.type, 'test');
    assert.equal(tested.recent_deliveries![0]!.status, 'delivered');
    const again = await call<{ delivery_id: string }>(hub, 'test_webhook', { id: hook!.id, ...boss });
    assert.notEqual(again.delivery_id, queued.delivery_id);
    await env.svc.webhooks.drain();

    // The stored Authorization value never follows the webhook to a new address without a new value.
    const owners = await owner.json<{ id: string }>('/api/owner/webhooks', { json: { role: 'builder', url: `http://127.0.0.1:${port}/owner`, events: ['task.assigned'], authorization: 'Bearer owner-only' } });
    await assert.rejects(call(hub, 'save_webhook', { id: owners.id, url: `http://127.0.0.1:${port}/agent`, ...boss }), refused('invalid', /authorization/));
    await assert.rejects(call(hub, 'save_webhook', { id: hook!.id, url: `http://127.0.0.1:${port}/moved`, ...boss }), refused('invalid', /authorization/));
    const same = await call<Hook>(hub, 'save_webhook', { id: owners.id, url: `http://127.0.0.1:${port}/owner`, events: ['task.assigned', 'task.unblocked'], ...boss });
    assert.equal(same.has_authorization, true, 'an unchanged url keeps the stored value');
    await owner.json(`/api/owner/webhooks/${owners.id}`, { method: 'DELETE' });

    const changed = await call<Hook>(hub, 'save_webhook', { id: hook!.id, events: ['task.assigned', 'task.unblocked'], authorization: null, url: `http://127.0.0.1:${port}/moved`, ...boss });
    assert.deepEqual(changed.events, ['task.assigned', 'task.unblocked']);
    assert.equal(changed.has_authorization, false);
    assert.equal(changed.url, `http://127.0.0.1:${port}/moved`);
    const off = await call<Hook>(hub, 'save_webhook', { id: hook!.id, enabled: false, ...boss });
    assert.equal(off.enabled, false);
    assert.equal(off.events.length, 2, 'omitted fields are kept');
    await assert.rejects(call(hub, 'test_webhook', { id: hook!.id, ...boss }), refused('invalid', /disabled/));
    received = [];
    await call(field, 'save_task', { title: 'Paint the shelf', role: 'builder', ...worker });
    await env.svc.webhooks.tick(later(11));
    assert.equal(received.length, 0, 'a disabled webhook sends nothing');
    const on = await call<Hook>(hub, 'save_webhook', { id: hook!.id, enabled: true, ...boss });
    assert.equal(on.enabled, true);

    // #464 changed this check: deleting over MCP is now the orchestrator's (delete_webhook, covered in
    // webhooks-agent-464.test.ts); an ordinary agent is still refused.
    await assert.rejects(call(field, 'delete_webhook', { id: hook!.id, ...worker }), refused('forbidden'));
    assert.equal((await call<{ webhooks: Hook[] }>(hub, 'list_webhooks', boss)).webhooks.length, 1);
    await assert.rejects(call(hub, 'list_webhooks', { id: 'wh_missing', ...boss }), refused('not_found'));
    const actions = all<{ action: string; agent: string | null }>(env.svc.db, "SELECT action, agent FROM event WHERE entity_type = 'webhook' AND agent = 'boss' ORDER BY id").map((e) => e.action);
    assert.deepEqual(actions, ['webhook.created', 'webhook.updated', 'webhook.updated', 'webhook.updated', 'webhook.updated']);
  });

  it('applies the dashboard rules to roles and events', async () => {
    const n = () => get<{ n: number }>(env.svc.db, 'SELECT count(*) AS n FROM webhook')!.n;
    const before = n();
    const url = `http://127.0.0.1:${port}/x`;
    await assert.rejects(call(hub, 'save_webhook', { role: 'nobody', url, events: ['task.assigned'], ...boss }), refused('not_found'));
    await assert.rejects(call(hub, 'save_webhook', { role: 'builder', url, events: ['task.deleted'], ...boss }), (e) => /task\.deleted|invalid/i.test(error(e).message));
    await assert.rejects(call(hub, 'save_webhook', { role: 'builder', url, events: [], ...boss }), (e) => /invalid|too_small|at least/i.test(error(e).message));
    await assert.rejects(call(hub, 'save_webhook', { role: 'builder', url, ...boss }), refused('invalid', /required/));
    await assert.rejects(call(hub, 'save_webhook', { role: 'builder', url, events: ['task.assigned'], authorization: 'Bearer a\r\nx-evil: 1', ...boss }), refused('invalid', /one line/));
    await assert.rejects(call(hub, 'save_webhook', { role: 'builder', url, events: ['task.assigned'], signing_secret: 'mine', ...boss }), refused('invalid', /no argument "signing_secret"/));
    assert.ok(get<{ archived_at: string | null }>(env.svc.db, "SELECT archived_at FROM role WHERE slug = 'retired'")!.archived_at);
    await assert.rejects(call(hub, 'save_webhook', { role: 'retired', url, events: ['task.assigned'], ...boss }), refused('invalid', /archived/));
    assert.equal(n(), before, 'a refused create writes nothing');
  });
});

describe('webhooks over MCP with the default address rules (#461)', () => {
  let env: TestEnv;
  let owner: Browser;
  let hub: Client;
  let field: Client;
  let draft: Client;
  const boss = { claimed_role: 'chief', agent: 'boss' };

  before(async () => {
    env = await startService();
    ({ owner, hub, field, draft } = await setup(env));
  });

  after(async () => {
    for (const c of [hub, field, draft]) await c?.close();
    await env?.close();
  });

  it('refuses plain http, internal addresses and credentials in the URL', async () => {
    for (const url of ['http://hooks.example.org/x', 'https://127.0.0.1/x', 'https://10.0.0.5/x', 'https://[::1]/x', 'https://localhost/x', 'https://router.local/x', 'https://169.254.169.254/latest']) {
      await assert.rejects(call(hub, 'save_webhook', { role: 'builder', url, events: ['task.assigned'], ...boss }), refused('invalid'), url);
    }
    await assert.rejects(call(hub, 'save_webhook', { role: 'builder', url: 'https://user:pass@hooks.example.org/x', events: ['task.assigned'], ...boss }), refused('invalid', /credentials/));
    const ok = await call<Hook>(hub, 'save_webhook', { role: 'builder', url: 'https://hooks.example.org/wake', events: ['task.assigned'], ...boss });
    await assert.rejects(call(hub, 'save_webhook', { id: ok.id, url: 'https://192.168.1.10/x', ...boss }), refused('invalid'));
    assert.equal((await call<Hook>(hub, 'list_webhooks', { id: ok.id, ...boss })).url, 'https://hooks.example.org/wake', 'a refused update changes nothing');
  });

  it(`caps webhooks created over MCP at ${MAX_MCP_WEBHOOKS}, while the owner is not capped`, async () => {
    const existing = get<{ n: number }>(env.svc.db, 'SELECT count(*) AS n FROM webhook')!.n;
    for (let i = existing; i < MAX_MCP_WEBHOOKS; i++) {
      await owner.json('/api/owner/webhooks', { json: { role: 'builder', url: `https://hooks.example.org/${i}`, events: ['task.assigned'] } });
    }
    await assert.rejects(call(hub, 'save_webhook', { role: 'builder', url: 'https://hooks.example.org/over', events: ['task.assigned'], ...boss }), refused('invalid', new RegExp(`${MAX_MCP_WEBHOOKS} webhooks`)));
    const [first] = (await call<{ webhooks: Hook[] }>(hub, 'list_webhooks', boss)).webhooks;
    const updated = await call<Hook>(hub, 'save_webhook', { id: first!.id, enabled: false, ...boss });
    assert.equal(updated.enabled, false, 'updates are not capped');
    await owner.json('/api/owner/webhooks', { json: { role: 'builder', url: 'https://hooks.example.org/owner-over', events: ['task.assigned'] } });
    assert.equal(get<{ n: number }>(env.svc.db, 'SELECT count(*) AS n FROM webhook')!.n, MAX_MCP_WEBHOOKS + 1);
  });
});
