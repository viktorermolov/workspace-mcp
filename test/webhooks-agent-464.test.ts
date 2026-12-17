import assert from 'node:assert/strict';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { after, before, describe, it, test } from 'node:test';
import { all, get, openDatabase, run, runAppMigrations } from '../src/db/db.ts';
import { migrations } from '../src/db/schema.ts';
import { MAX_SELF_WEBHOOKS } from '../src/webhooks/dispatcher.ts';
import { call, connectAgent, registerOwner, startService, type Browser, type TestEnv } from './helpers/harness.ts';

/**
 * #464: a webhook targets a role or one agent. An agent webhook wakes the agent for tasks addressed to it and for
 * events of every role it holds when the event happens. A named agent may manage webhooks that target itself only;
 * the owner and the orchestrator manage all of them, and only they may delete one.
 */

type Client = Awaited<ReturnType<typeof connectAgent>>['client'];
type Hook = { id: string; target: 'role' | 'agent'; role: string | null; agent: string | null; agent_id: string | null; url: string; enabled: boolean; has_authorization: boolean; events: string[] };
type Signal = { type: string; role: string | null; agent: string | null; agent_id: string | null; events: { type: string }[] };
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
const ALL = ['task.assigned', 'task.unblocked', 'task.commented', 'task.updated', 'role.updated'];

test('migration 34 keeps role webhooks and their deliveries, and a webhook needs exactly one target', () => {
  const db = openDatabase(':memory:');
  try {
    const at = '2026-12-09T00:00:00.000Z';
    db.exec('CREATE TABLE app_migration (id INTEGER PRIMARY KEY, name TEXT NOT NULL, applied_at TEXT NOT NULL)');
    for (const m of migrations.filter((x) => x.id <= 33)) {
      if (m.sql) db.exec(m.sql);
      m.run?.(db);
      run(db, 'INSERT INTO app_migration (id, name, applied_at) VALUES (?,?,?)', m.id, m.name, at);
    }
    run(db, "INSERT INTO member (id, name, created_at) VALUES ('mem_1', 'Owner', ?)", at);
    run(db, "INSERT INTO role (id, member_id, name, slug, created_at, updated_at) VALUES ('rol_1', 'mem_1', 'Builder', 'builder', ?, ?)", at, at);
    run(
      db,
      "INSERT INTO webhook (id, member_id, role_id, url, auth_enc, signing_secret_enc, events, enabled, created_at, updated_at) VALUES ('whk_1', 'mem_1', 'rol_1', 'https://hooks.example.org/x', 'enc-a', 'enc-s', '[\"task.assigned\"]', 1, ?, ?)",
      at,
      at,
    );
    run(db, "INSERT INTO webhook_delivery (id, webhook_id, member_id, events, status, attempts, next_attempt_at, created_at) VALUES ('dlv_1', 'whk_1', 'mem_1', '[]', 'delivered', 1, ?, ?)", at, at);

    assert.equal(runAppMigrations(db), migrations.filter((m) => m.id > 33).length);
    const row = get<Record<string, unknown>>(db, 'SELECT * FROM webhook WHERE id = ?', 'whk_1')!;
    assert.deepEqual(
      { ...row },
      { id: 'whk_1', member_id: 'mem_1', role_id: 'rol_1', agent_id: null, url: 'https://hooks.example.org/x', auth_enc: 'enc-a', signing_secret_enc: 'enc-s', events: '["task.assigned"]', enabled: 1, created_at: at, updated_at: at },
    );
    assert.equal(get<{ n: number }>(db, 'SELECT count(*) AS n FROM webhook_delivery WHERE webhook_id = ?', 'whk_1')!.n, 1, 'the delivery log stays with its webhook');
    assert.deepEqual(all(db, 'PRAGMA foreign_key_check'), []);
    assert.equal(get<{ foreign_keys: number }>(db, 'PRAGMA foreign_keys')!.foreign_keys, 1);
    const insert = (role: string | null, agent: string | null) =>
      run(db, "INSERT INTO webhook (id, member_id, role_id, agent_id, url, signing_secret_enc, events, created_at, updated_at) VALUES (?, 'mem_1', ?, ?, 'https://x.example.org', 's', '[]', ?, ?)", `whk_${Math.random()}`, role, agent, at, at);
    assert.throws(() => insert(null, null), /CHECK/);
    run(db, "INSERT INTO connection (client_id, member_id, name, created_at, approved_at) VALUES ('c1', 'mem_1', 'P', ?, ?)", at, at);
    run(db, "INSERT INTO agent (id, member_id, client_id, name, slug, created_at, updated_at) VALUES ('agt_1', 'mem_1', 'c1', 'Ada', 'ada', ?, ?)", at, at);
    assert.throws(() => insert('rol_1', 'agt_1'), /CHECK/);
    insert(null, 'agt_1');
  } finally {
    db.close();
  }
});

async function setup(env: TestEnv) {
  const owner = (await registerOwner(env)).browser;
  const hub = (await connectAgent(env, owner, 'Hub')).client;
  const field = (await connectAgent(env, owner, 'Field')).client;
  const { connections } = await owner.json<{ connections: { client_id: string; name: string }[] }>('/api/owner/connections');
  const hubId = connections.find((c) => c.name === 'Hub')!.client_id;
  const fieldId = connections.find((c) => c.name === 'Field')!.client_id;
  for (const name of ['Chief', 'Worker', 'Builder']) await owner.json('/api/owner/roles', { json: { name, instruction: `${name} work.` } });
  await owner.json(`/api/owner/connections/${encodeURIComponent(hubId)}/roles`, { json: { roles: ['chief', 'worker', 'builder'], confirm: true } });
  await owner.json(`/api/owner/connections/${encodeURIComponent(fieldId)}/roles`, { json: { roles: ['worker', 'builder'], confirm: true } });
  const chief = await owner.json<{ id: string }>('/api/owner/entity/role/chief');
  await owner.json(`/api/owner/roles/${encodeURIComponent(chief.id)}/edit-any`, { json: { edit_any: true } });
  await owner.json(`/api/owner/roles/${encodeURIComponent(chief.id)}/routes-tasks`, { json: { routes_tasks: true } });
  const agents: Record<string, string> = {};
  for (const [name, platform, roles] of [
    ['Boss', hubId, ['chief']],
    ['Hana', hubId, ['worker']],
    ['Ada', fieldId, ['builder']],
    ['Bob', fieldId, ['builder']],
  ] as const) {
    agents[name.toLowerCase()] = (await owner.json<{ id: string }>('/api/owner/agents', { json: { name, platform, roles } })).id;
  }
  // Decision 0014: edit_any and routes_tasks grant nothing now; the owner marks the orchestrator on the agent.
  await owner.json(`/api/owner/agents/${agents.boss}/orchestrator`, { json: { orchestrator: true } });
  return { owner, hub, field, agents };
}

describe('agent webhooks (#464)', () => {
  let env: TestEnv;
  let owner: Browser;
  let hub: Client;
  let field: Client;
  let agents: Record<string, string>;
  let receiver: http.Server;
  let received: { path: string; body: Signal }[] = [];
  let port = 0;
  const boss = { claimed_role: 'chief', agent: 'boss' };
  const hana = { claimed_role: 'worker', agent: 'hana' };
  const ada = { claimed_role: 'builder', agent: 'ada' };
  const bob = { claimed_role: 'builder', agent: 'bob' };
  /** Deliveries of the coalescing window that ends now, by receiver path. */
  const wake = async () => {
    received = [];
    await env.svc.webhooks.tick(later(11));
    await env.svc.webhooks.drain();
    const by: Record<string, string[]> = {};
    for (const r of received) (by[r.path] ??= []).push(...r.body.events.map((e) => e.type));
    for (const k of Object.keys(by)) by[k]!.sort();
    return by;
  };

  before(async () => {
    receiver = http.createServer((req, res) => {
      let body = '';
      req.on('data', (c) => (body += c));
      req.on('end', () => {
        received.push({ path: req.url!, body: JSON.parse(body) as Signal });
        res.writeHead(200).end('ok');
      });
    });
    await new Promise<void>((r) => receiver.listen(0, '127.0.0.1', r));
    port = (receiver.address() as AddressInfo).port;
    env = await startService({ env: { WEBHOOK_ALLOW_PRIVATE_ADDRESSES: 'true' } });
    ({ owner, hub, field, agents } = await setup(env));
  });

  after(async () => {
    for (const c of [hub, field]) await c?.close();
    await env?.close();
    receiver?.close();
  });

  it('lets the owner point a webhook at an agent in the dashboard, and shows the target', async () => {
    const made = await owner.json<Hook>('/api/owner/webhooks', { json: { for_agent: 'ada', url: `http://127.0.0.1:${port}/ada`, events: ALL } });
    assert.equal(made.target, 'agent');
    assert.equal(made.agent, 'ada');
    assert.equal(made.agent_id, agents.ada);
    assert.equal(made.role, null);
    await owner.json<Hook>('/api/owner/webhooks', { json: { for_agent: agents.bob, url: `http://127.0.0.1:${port}/bob`, events: ALL } });
    await owner.json<Hook>('/api/owner/webhooks', { json: { role: 'builder', url: `http://127.0.0.1:${port}/builder`, events: ['task.assigned'] } });
    const listed = await owner.json<{ webhooks: Hook[] }>('/api/owner/webhooks');
    assert.deepEqual(listed.webhooks.map((h) => [h.target, h.agent ?? h.role]).sort(), [['agent', 'ada'], ['agent', 'bob'], ['role', 'builder']]);
    await assert.rejects(owner.json('/api/owner/webhooks', { json: { role: 'builder', for_agent: 'ada', url: `http://127.0.0.1:${port}/x`, events: ALL } }), /role or an agent/);
    await assert.rejects(owner.json('/api/owner/webhooks', { json: { for_agent: 'nobody', url: `http://127.0.0.1:${port}/x`, events: ALL } }), /not found/);
    const ev = get<{ data: string }>(env.svc.db, "SELECT data FROM event WHERE action = 'webhook.created' AND entity_id = ?", made.id)!;
    assert.equal(JSON.parse(ev.data).after.agent_id, agents.ada, 'the audit trail records the target');
  });

  it('wakes every agent holding the role, and only the addressee of an addressed task', async () => {
    await call(hub, 'save_task', { title: 'Open shelf', role: 'builder', for_agent: '*', ...boss });
    let by = await wake();
    assert.deepEqual(by['/ada'], ['task.assigned']);
    assert.deepEqual(by['/bob'], ['task.assigned']);
    assert.deepEqual(by['/builder'], ['task.assigned'], 'role webhooks keep working');
    const signal = received.find((r) => r.path === '/ada')!.body;
    assert.equal(signal.agent, 'ada');
    assert.equal(signal.agent_id, agents.ada);
    assert.equal(signal.role, null);

    await call(hub, 'save_task', { title: 'For Ada only', role: 'builder', for_agent: 'ada', ...boss });
    by = await wake();
    assert.deepEqual(by['/ada'], ['task.assigned']);
    assert.equal(by['/bob'], undefined, 'a task addressed to another agent does not wake Bob');
  });

  it('follows a change of the agent\'s roles without a change to the webhook', async () => {
    const setRoles = async (roles: string[]) => {
      const { rev } = await owner.json<{ rev: number }>(`/api/owner/agents/${agents.ada}`);
      await owner.json('/api/owner/agents', { json: { id: agents.ada, rev, roles } });
    };
    await setRoles(['worker']);
    await call(hub, 'save_task', { title: 'Sweep', role: 'worker', for_agent: '*', ...boss });
    let by = await wake();
    assert.deepEqual(by['/ada'], ['task.assigned'], 'Ada now holds worker');
    await call(hub, 'save_task', { title: 'Build again', role: 'builder', for_agent: '*', ...boss });
    by = await wake();
    assert.equal(by['/ada'], undefined, 'Ada no longer holds builder');
    assert.deepEqual(by['/bob'], ['task.assigned']);
    await setRoles(['builder']);
  });

  it('tells the new addressee of a moved task, and the old one', async () => {
    const t = await call<{ id: string; rev: number }>(hub, 'save_task', { title: 'Moving', role: 'builder', for_agent: 'bob', ...boss });
    await wake();
    await call(hub, 'save_task', { id: t.id, rev: t.rev, for_agent: 'ada', ...boss });
    const by = await wake();
    assert.deepEqual(by['/ada'], ['task.assigned']);
    assert.deepEqual(by['/bob'], ['task.updated']);
  });

  it('does not wake an agent for its own changes, but tells a creator about a comment from someone else', async () => {
    const own = await call<{ id: string }>(field, 'save_task', { title: 'Mine', role: 'builder', for_agent: 'ada', ...ada });
    let by = await wake();
    assert.equal(by['/ada'], undefined, 'Ada made it herself');
    await call(field, 'comment_task', { id: own.id, body: 'Note to self', ...ada });
    by = await wake();
    assert.equal(by['/ada'], undefined);

    const forHana = await call<{ id: string; rev: number }>(field, 'save_task', { title: 'Ask Hana', role: 'worker', for_agent: 'hana', ...ada });
    await wake();
    await call(hub, 'save_task', { id: forHana.id, rev: forHana.rev, status: 'done', result: 'Done.', ...hana });
    by = await wake();
    assert.deepEqual(by['/ada'], ['task.updated'], 'the creator hears that its task was closed');
    await call(hub, 'comment_task', { id: forHana.id, body: 'Done, see the shelf', ...hana });
    by = await wake();
    assert.deepEqual(by['/ada'], ['task.commented'], 'and about a comment on its closed task');
  });

  it('tells both the addressee and a creator with the same role about a comment on a closed task', async () => {
    const t = await call<{ id: string; rev: number }>(field, 'save_task', { title: 'Shelf for Ada', role: 'builder', for_agent: 'ada', ...bob });
    await wake();
    await call(field, 'save_task', { id: t.id, rev: t.rev, status: 'done', result: 'Done.', ...ada });
    let by = await wake();
    assert.deepEqual(by['/bob'], ['task.updated'], 'Bob hears that his task was closed');
    await call(hub, 'comment_task', { id: t.id, body: 'One more shelf, please', ...boss });
    by = await wake();
    assert.deepEqual(by['/ada'], ['task.commented'], 'the addressee hears about the comment');
    assert.deepEqual(by['/bob'], ['task.commented'], 'and so does the creator');
  });

  it('does not wake an agent for its own close or comment when the creator named no agent', async () => {
    const t = await call<{ id: string; rev: number }>(field, 'save_task', { title: 'Unnamed shelf', role: 'builder', for_agent: 'ada', claimed_role: 'builder' });
    await wake();
    await call(field, 'save_task', { id: t.id, rev: t.rev, status: 'done', result: 'Done.', ...ada });
    let by = await wake();
    assert.equal(by['/ada'], undefined, 'Ada closed it herself');
    assert.deepEqual(by['/bob'], ['task.updated'], 'the other holder of the creator role hears it');
    await call(field, 'comment_task', { id: t.id, body: 'Closed, see the shelf', ...ada });
    by = await wake();
    assert.equal(by['/ada'], undefined, 'Ada wrote the comment herself');
    assert.deepEqual(by['/bob'], ['task.commented']);
  });

  it('never wakes an archived agent, and deleting an agent deletes its webhooks', async () => {
    await owner.json(`/api/owner/agents/${agents.bob}/archive`, { method: 'POST' });
    await call(hub, 'save_task', { title: 'While Bob is away', role: 'builder', for_agent: '*', ...boss });
    const by = await wake();
    assert.equal(by['/bob'], undefined);
    assert.deepEqual(by['/ada'], ['task.assigned']);
    const bobs = get<{ id: string }>(env.svc.db, 'SELECT id FROM webhook WHERE agent_id = ?', agents.bob)!;
    const listed = await owner.json<{ webhooks: (Hook & { agent_archived: boolean })[] }>('/api/owner/webhooks');
    assert.equal(listed.webhooks.find((h) => h.id === bobs.id)!.agent_archived, true);
    // The dashboard form sends the target with every save: the owner can still disable an archived agent's webhook,
    // but cannot point another webhook at that agent.
    const off = await owner.json<Hook & { enabled: boolean }>('/api/owner/webhooks', { json: { id: bobs.id, for_agent: 'bob', enabled: false } });
    assert.equal(off.enabled, false);
    const adas = get<{ id: string }>(env.svc.db, 'SELECT id FROM webhook WHERE agent_id = ?', agents.ada)!;
    await assert.rejects(owner.json('/api/owner/webhooks', { json: { id: adas.id, for_agent: 'bob' } }), /archived/);
    await assert.rejects(owner.json('/api/owner/webhooks', { json: { for_agent: 'bob', url: `http://127.0.0.1:${port}/bob2`, events: ALL } }), /archived/);
    await owner.json(`/api/owner/agents/${agents.bob}`, { method: 'DELETE' });
    assert.equal(get(env.svc.db, 'SELECT 1 FROM webhook WHERE id = ?', bobs.id), undefined);
    const ev = get<{ data: string }>(env.svc.db, "SELECT data FROM event WHERE action = 'agent.deleted' ORDER BY id DESC LIMIT 1")!;
    assert.deepEqual(JSON.parse(ev.data).deleted_webhooks, [bobs.id]);
  });
});

describe('agents managing their own webhooks (#464)', () => {
  let env: TestEnv;
  let owner: Browser;
  let hub: Client;
  let field: Client;
  let agents: Record<string, string>;
  let sent: string[] = [];
  const boss = { claimed_role: 'chief', agent: 'boss' };
  const ada = { claimed_role: 'builder', agent: 'ada' };
  const url = (p: string) => `https://hooks.example.org/${p}`;
  const count = () => get<{ n: number }>(env.svc.db, 'SELECT count(*) AS n FROM webhook')!.n;

  before(async () => {
    // The server allows private addresses here, so the rule for an agent's own webhook is shown to hold anyway.
    env = await startService({ env: { WEBHOOK_ALLOW_PRIVATE_ADDRESSES: 'true' } });
    ({ owner, hub, field, agents } = await setup(env));
    env.svc.webhooks.send = async (u) => {
      sent.push(u);
      return { status: 200 } as never;
    };
  });

  after(async () => {
    for (const c of [hub, field]) await c?.close();
    await env?.close();
  });

  it('lets an agent create, list, test, change and disable webhooks that target itself, up to the limit', async () => {
    const first = await call<Hook>(field, 'save_webhook', { url: url('ada-1'), events: ['task.assigned'], authorization: 'Bearer ada-key', ...ada });
    assert.equal(first.target, 'agent');
    assert.equal(first.agent, 'ada', 'the target defaults to the agent itself');
    const second = await call<Hook>(field, 'save_webhook', { for_agent: 'ada', url: url('ada-2'), events: ['task.unblocked'], ...ada });
    assert.equal(second.agent, 'ada');
    assert.equal(MAX_SELF_WEBHOOKS, 2);
    await assert.rejects(call(field, 'save_webhook', { url: url('ada-3'), events: ['task.assigned'], ...ada }), refused('invalid', /already has 2 webhooks/));

    const mine = await call<{ webhooks: Hook[]; scope: string; limit: number }>(field, 'list_webhooks', ada);
    assert.deepEqual(mine.webhooks.map((h) => h.id).sort(), [first.id, second.id].sort());
    assert.equal(mine.limit, 2);

    sent = [];
    await call(field, 'test_webhook', { id: first.id, ...ada });
    await env.svc.webhooks.drain();
    assert.deepEqual(sent, [url('ada-1')]);

    // Moving it to a new address needs a new Authorization value, as for any webhook.
    await assert.rejects(call(field, 'save_webhook', { id: first.id, url: url('ada-moved'), ...ada }), refused('invalid', /authorization/));
    const moved = await call<Hook>(field, 'save_webhook', { id: first.id, url: url('ada-moved'), authorization: 'Bearer new-key', ...ada });
    assert.equal(moved.url, url('ada-moved'));
    const off = await call<Hook>(field, 'save_webhook', { id: second.id, enabled: false, ...ada });
    assert.equal(off.enabled, false);
    // A disabled webhook still counts toward the limit.
    await assert.rejects(call(field, 'save_webhook', { url: url('ada-3'), events: ['task.assigned'], ...ada }), refused('invalid', /already has 2/));

    const log = all<{ action: string; agent: string; data: string }>(env.svc.db, "SELECT action, agent, data FROM event WHERE entity_type = 'webhook' ORDER BY id");
    assert.deepEqual(log.map((e) => [e.action, e.agent]), [
      ['webhook.created', 'ada'],
      ['webhook.created', 'ada'],
      ['webhook.updated', 'ada'],
      ['webhook.updated', 'ada'],
    ]);
    assert.ok(!log.some((e) => /ada-key|new-key|hooks\.example\.org/.test(e.data)), 'the log keeps no address or key');
  });

  it('keeps an agent away from roles, other agents and other webhooks, and from deleting', async () => {
    const before = count();
    const owners = await owner.json<Hook>('/api/owner/webhooks', { json: { role: 'builder', url: url('owner'), events: ['task.assigned'] } });
    const bobs = await owner.json<Hook>('/api/owner/webhooks', { json: { for_agent: 'bob', url: url('bob'), events: ['task.assigned'] } });
    const bob = { claimed_role: 'builder', agent: 'bob' };
    await assert.rejects(call(field, 'save_webhook', { role: 'builder', url: url('x'), events: ['task.assigned'], ...bob }), refused('forbidden'));
    await assert.rejects(call(field, 'save_webhook', { for_agent: 'ada', url: url('x'), events: ['task.assigned'], ...bob }), refused('forbidden'));
    await assert.rejects(call(field, 'save_webhook', { for_agent: 'boss', url: url('x'), events: ['task.assigned'], ...bob }), refused('forbidden'));
    for (const id of [owners.id, ...(await call<{ webhooks: Hook[] }>(field, 'list_webhooks', ada)).webhooks.map((h) => h.id)]) {
      await assert.rejects(call(field, 'list_webhooks', { id, ...bob }), refused('forbidden'));
      await assert.rejects(call(field, 'save_webhook', { id, enabled: false, ...bob }), refused('forbidden'));
      await assert.rejects(call(field, 'save_webhook', { id, for_agent: 'bob', ...bob }), refused('forbidden'));
      await assert.rejects(call(field, 'test_webhook', { id, ...bob }), refused('forbidden'));
    }
    await assert.rejects(call(field, 'save_webhook', { id: bobs.id, role: 'builder', ...bob }), refused('forbidden'), 'cannot turn its own webhook into a role webhook');
    await assert.rejects(call(field, 'delete_webhook', { id: bobs.id, ...bob }), refused('forbidden', /cannot delete/));
    assert.deepEqual((await call<{ webhooks: Hook[] }>(field, 'list_webhooks', bob)).webhooks.map((h) => h.id), [bobs.id], 'Bob sees only his own');
    // Even here, where the server allows private addresses, an agent's own webhook needs a public https address.
    for (const u of ['http://hooks.example.org/x', 'https://127.0.0.1/x', 'https://10.0.0.5/x', 'https://localhost/x', 'https://169.254.169.254/x']) {
      await assert.rejects(call(field, 'save_webhook', { id: bobs.id, url: u, authorization: null, ...bob }), refused('invalid', /public https/), u);
    }
    // A platform with two agents and none named is not an agent.
    await assert.rejects(call(field, 'list_webhooks', { claimed_role: 'builder' }), refused('forbidden'));
    assert.equal(count(), before + 2, 'refused calls write nothing');
  });

  it('lets the orchestrator manage and delete any webhook, with its delivery log, and records the deletion', async () => {
    const all0 = await call<{ webhooks: Hook[] }>(hub, 'list_webhooks', boss);
    assert.equal(all0.webhooks.length, count(), 'the orchestrator sees every webhook');
    const ada1 = all0.webhooks.find((h) => h.agent === 'ada' && h.url === url('ada-moved'))!;
    const changed = await call<Hook>(hub, 'save_webhook', { id: ada1.id, for_agent: 'bob', ...boss });
    assert.equal(changed.agent, 'bob');
    const asRole = await call<Hook>(hub, 'save_webhook', { id: ada1.id, role: 'worker', ...boss });
    assert.equal(asRole.target, 'role');
    assert.equal(asRole.agent, null);
    const forHana = await call<Hook>(hub, 'save_webhook', { for_agent: 'hana', url: url('hana'), events: ['task.assigned'], ...boss });
    assert.equal(forHana.agent, 'hana');
    await call(hub, 'test_webhook', { id: forHana.id, ...boss });
    await env.svc.webhooks.drain();
    const deliveries = get<{ n: number }>(env.svc.db, 'SELECT count(*) AS n FROM webhook_delivery WHERE webhook_id = ?', forHana.id)!.n;
    assert.equal(deliveries, 1);

    const gone = await call<{ id: string; deleted: boolean }>(hub, 'delete_webhook', { id: forHana.id, ...boss });
    assert.deepEqual(gone, { id: forHana.id, deleted: true });
    assert.equal(get(env.svc.db, 'SELECT 1 FROM webhook WHERE id = ?', forHana.id), undefined);
    assert.equal(get<{ n: number }>(env.svc.db, 'SELECT count(*) AS n FROM webhook_delivery WHERE webhook_id = ?', forHana.id)!.n, 0);
    const ev = get<{ agent: string; claimed_role: string; data: string }>(env.svc.db, "SELECT agent, claimed_role, data FROM event WHERE action = 'webhook.deleted' AND entity_id = ?", forHana.id)!;
    assert.deepEqual([ev.agent, ev.claimed_role], ['boss', 'chief']);
    assert.equal(JSON.parse(ev.data).deleted_deliveries, 1);
    assert.ok(!ev.data.includes('hooks.example.org'));
    await assert.rejects(call(hub, 'delete_webhook', { id: forHana.id, ...boss }), refused('not_found'));
  });
});

test('a role bound to one agent still wakes every agent holding it: a binding no longer narrows who hears (#464, decision 0014)', async () => {
  const env = await startService({ env: { WEBHOOK_ALLOW_PRIVATE_ADDRESSES: 'true' } });
  try {
    const owner = (await registerOwner(env)).browser;
    const desk = await connectAgent(env, owner, 'Desk');
    const team = await connectAgent(env, owner, 'Team');
    try {
      const { connections } = await owner.json<{ connections: { client_id: string; name: string }[] }>('/api/owner/connections');
      const deskId = connections.find((c) => c.name === 'Desk')!.client_id;
      const teamId = connections.find((c) => c.name === 'Team')!.client_id;
      const editor = await owner.json<{ id: string; rev: number }>('/api/owner/roles', { json: { name: 'Editor', instruction: 'Edit.' } });
      for (const id of [deskId, teamId]) await owner.json(`/api/owner/connections/${encodeURIComponent(id)}/roles`, { json: { roles: ['editor'], confirm: true } });
      await owner.json('/api/owner/agents', { json: { name: 'Ada', platform: deskId, roles: ['editor'] } });
      await owner.json('/api/owner/agents', { json: { name: 'Ben', platform: teamId, roles: ['editor'] } });
      await owner.json(`/api/owner/connections/${encodeURIComponent(deskId)}/sole-agent`, { json: { sole_agent: true } });
      const bound = await owner.json<{ rev: number }>('/api/owner/roles', { json: { id: editor.id, rev: editor.rev, bound_agent: 'ada' } });
      const hooks: Record<string, string> = {};
      for (const name of ['ada', 'ben']) {
        hooks[name] = (await owner.json<Hook>('/api/owner/webhooks', { json: { for_agent: name, url: `http://127.0.0.1:9/${name}`, events: ALL } })).id;
      }
      // A change of the role reaches the role's holders. Decision 0014: bindings are kept but decide nothing, so an
      // agent that holds the role is woken whether or not the role is bound to another agent.
      const adaId = get<{ id: string }>(env.svc.db, "SELECT id FROM agent WHERE slug = 'ada'")!.id;
      assert.equal(get<{ agent_id: string }>(env.svc.db, 'SELECT agent_id FROM role_binding WHERE role_id = ?', editor.id)?.agent_id, adaId, 'the binding is still stored');
      await owner.json('/api/owner/roles', { json: { id: editor.id, rev: bound.rev, instruction: 'Edit with care.' } });
      const queued = (id: string) => all<{ id: string }>(env.svc.db, 'SELECT id FROM webhook_delivery WHERE webhook_id = ?', id).length;
      assert.equal(queued(hooks.ada!), 1, 'the bound agent is woken');
      assert.equal(queued(hooks.ben!), 1, 'another holder of the role is woken too: the binding grants and refuses nothing');
    } finally {
      await desk.client.close();
      await team.client.close();
    }
  } finally {
    await env.close();
  }
});
