import assert from 'node:assert/strict';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { after, before, describe, it } from 'node:test';
import { run } from '../src/db/db.ts';
import { call, connectAgent, registerOwner, startService, type Browser, type TestEnv } from './helpers/harness.ts';

/**
 * #468: fewer wakes that cost a receiver a paid run for nothing. A creator notice with no named creator stays on the
 * creator's platform, agents of a revoked or merged platform are not woken, and a task moved to another agent and role
 * in one update tells the new addressee once.
 */

type Client = Awaited<ReturnType<typeof connectAgent>>['client'];
type Signal = { events: { type: string }[] };
const ALL = ['task.assigned', 'task.unblocked', 'task.commented', 'task.updated', 'role.updated'];
const later = (s: number) => new Date(Date.now() + s * 1000);

describe('fewer unneeded wakes (#468)', () => {
  let env: TestEnv;
  let owner: Browser;
  let clients: Record<string, Client> = {};
  let ids: Record<string, string> = {};
  let agents: Record<string, string> = {};
  let receiver: http.Server;
  let received: { path: string; body: Signal }[] = [];
  const boss = { claimed_role: 'chief', agent: 'boss' };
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
    const port = (receiver.address() as AddressInfo).port;
    env = await startService({ env: { WEBHOOK_ALLOW_PRIVATE_ADDRESSES: 'true' } });
    owner = (await registerOwner(env)).browser;
    for (const name of ['Hub', 'Field', 'Spare']) clients[name] = (await connectAgent(env, owner, name)).client;
    const { connections } = await owner.json<{ connections: { client_id: string; name: string }[] }>('/api/owner/connections');
    for (const c of connections) ids[c.name] = c.client_id;
    for (const name of ['Chief', 'Worker', 'Builder']) await owner.json('/api/owner/roles', { json: { name, instruction: `${name} work.` } });
    const grants: Record<string, string[]> = { Hub: ['chief', 'worker', 'builder'], Field: ['worker', 'builder'], Spare: ['worker', 'builder'] };
    for (const [name, roles] of Object.entries(grants)) {
      await owner.json(`/api/owner/connections/${encodeURIComponent(ids[name]!)}/roles`, { json: { roles, confirm: true } });
    }
    for (const [name, platform, roles] of [
      ['Boss', 'Hub', ['chief']],
      ['Hana', 'Hub', ['worker']],
      ['Ada', 'Field', ['builder']],
      ['Wren', 'Field', ['worker']],
      ['Sam', 'Spare', ['builder', 'worker']],
      ['Kit', 'Hub', ['worker']],
    ] as const) {
      agents[name.toLowerCase()] = (await owner.json<{ id: string }>('/api/owner/agents', { json: { name, platform: ids[platform]!, roles } })).id;
      if (name !== 'Boss') await owner.json('/api/owner/webhooks', { json: { for_agent: name.toLowerCase(), url: `http://127.0.0.1:${port}/${name.toLowerCase()}`, events: name === 'Kit' ? ['task.updated'] : ALL } });
    }
  });

  after(async () => {
    for (const c of Object.values(clients)) await c?.close();
    await env?.close();
    receiver?.close();
  });

  it('sends a creator notice with no named creator only to the creator role\'s holders on the creator\'s platform', async () => {
    // Hub created it as worker without naming an agent. Hana (Hub) and Wren (Field) both hold worker; Ada (Field) closes it.
    const t = await call<{ id: string; rev: number }>(clients.Hub!, 'save_task', { title: 'Sort parcels', role: 'builder', for_agent: 'ada', claimed_role: 'worker' });
    await wake();
    await call(clients.Field!, 'save_task', { id: t.id, rev: t.rev, status: 'done', result: 'Done.', claimed_role: 'builder', agent: 'ada' });
    let by = await wake();
    assert.deepEqual(by['/hana'], ['task.updated'], 'the creator role\'s holder on the creator\'s platform hears it');
    assert.equal(by['/wren'], undefined, 'a holder on another platform was not the creator');
    assert.equal(by['/sam'], undefined);
    await call(clients.Field!, 'comment_task', { id: t.id, body: 'All sorted', claimed_role: 'builder', agent: 'ada' });
    by = await wake();
    assert.deepEqual(by['/hana'], ['task.commented']);
    assert.equal(by['/wren'], undefined);
    assert.equal(by['/sam'], undefined);
  });

  it('does not wake agents of a revoked platform, or one merged into another', async () => {
    run(env.svc.db, 'UPDATE connection SET revoked_at = ? WHERE client_id = ?', new Date().toISOString(), ids.Spare!);
    await call(clients.Hub!, 'save_task', { title: 'Shared sweep', role: 'worker', for_agent: '*', ...boss });
    let by = await wake();
    assert.deepEqual(by['/hana'], ['task.assigned']);
    assert.deepEqual(by['/wren'], ['task.assigned']);
    assert.equal(by['/sam'], undefined, 'a role task skips the agent of a revoked platform');
    await call(clients.Hub!, 'save_task', { title: 'For Sam', role: 'worker', for_agent: 'sam', ...boss });
    by = await wake();
    assert.equal(by['/sam'], undefined, 'and so does a task addressed to it');

    run(env.svc.db, 'UPDATE connection SET revoked_at = NULL, merged_into_client_id = ? WHERE client_id = ?', ids.Field!, ids.Spare!);
    await call(clients.Hub!, 'save_task', { title: 'Another sweep', role: 'worker', for_agent: '*', ...boss });
    by = await wake();
    assert.equal(by['/sam'], undefined, 'a merged platform is not woken either');
    await call(clients.Hub!, 'save_task', { title: 'For Sam again', role: 'worker', for_agent: 'sam', ...boss });
    by = await wake();
    assert.equal(by['/sam'], undefined);
    run(env.svc.db, 'UPDATE connection SET merged_into_client_id = NULL WHERE client_id = ?', ids.Spare!);
  });

  it('tells the new addressee of a task moved to another agent and role once', async () => {
    const t = await call<{ id: string; rev: number }>(clients.Hub!, 'save_task', { title: 'Hand over', role: 'builder', for_agent: 'ada', ...boss });
    await wake();
    await call(clients.Field!, 'save_task', { id: t.id, rev: t.rev, role: 'worker', for_agent: 'hana', claimed_role: 'builder', agent: 'ada' });
    const by = await wake();
    assert.deepEqual(by['/hana'], ['task.assigned'], 'the new addressee hears that it has the task, not also that it changed');
    assert.equal(by['/ada'], undefined, 'the agent that moved it knows');
  });

  it('still wakes a new addressee that subscribed to task.updated only', async () => {
    const t = await call<{ id: string; rev: number }>(clients.Hub!, 'save_task', { title: 'Pass on', role: 'worker', for_agent: 'hana', ...boss });
    await wake();
    await call(clients.Hub!, 'save_task', { id: t.id, rev: t.rev, for_agent: 'kit', claimed_role: 'worker', agent: 'hana' });
    const by = await wake();
    assert.deepEqual(by['/kit'], ['task.updated'], 'without a task.assigned subscription the change is its only wake');
    assert.deepEqual(by['/hana'], undefined);
  });
});
