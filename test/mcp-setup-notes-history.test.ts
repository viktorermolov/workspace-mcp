import assert from 'node:assert/strict';
import { test } from 'node:test';
import { get } from '../src/db/db.ts';
import { call, connectAgent, registerOwner, startService } from './helpers/harness.ts';

test('MCP versions lists role setup notes with owner parity, scoped fields and the same cap', async (t) => {
  const env = await startService({ adminChannel: false });
  t.after(() => env.close());
  const { browser } = await registerOwner(env);
  let role = await browser.json('/api/owner/roles', {
    json: { name: 'Writer', slug: 'writer', instruction: 'Write clearly.', setup_notes: 'Initial setup.' },
  });
  const { client } = await connectAgent(env, browser, 'Writing platform');
  t.after(() => client.close());
  const { connections } = await browser.json('/api/owner/connections');
  await browser.json(`/api/owner/connections/${encodeURIComponent(connections[0].client_id)}/roles`, {
    json: { roles: [role.id], confirm: true },
  });
  // Only the owner or the orchestrator changes a work type (#565), so the writing agent is the orchestrator here.
  const writer = await browser.json('/api/owner/agents', { json: { name: 'Wren', platform: connections[0].client_id, roles: ['writer'] } });
  await browser.json(`/api/owner/agents/${writer.id}/orchestrator`, { json: { orchestrator: true } });
  const edit = async (setup_notes: string) => {
    role = await call(client, 'save_role', { id: role.id, rev: role.rev, claimed_role: 'writer', agent: 'wren', setup_notes });
  };
  await edit('Second setup.');
  await edit('Current setup.');

  const ownerHistory = () => browser.json(`/api/owner/roles/${role.id}/setup-notes-history`);
  const eventCount = () => get<{ n: number }>(env.svc.db, 'SELECT count(*) AS n FROM event')!.n;
  const before = eventCount();
  const output = await call(client, 'versions', { type: 'role_setup_notes', id: 'writer' });
  assert.deepEqual(output, { type: 'role_setup_notes', ...await ownerHistory() });
  assert.deepEqual(output.history.map((entry: { body: string }) => entry.body), ['Current setup.', 'Second setup.', 'Initial setup.']);
  assert.deepEqual(Object.keys(output.history[0]).sort(), ['actor_kind', 'body', 'claimed_role', 'connection_name', 'created_at', 'id']);
  assert.equal(output.history[0].connection_name, 'Writing platform');
  assert.equal(output.history[0].claimed_role, 'writer');
  assert.equal(eventCount(), before);
  const current = await call(client, 'get', { type: 'role', id: 'writer' });
  assert.equal(current.setup_notes, 'Current setup.');
  const instruction = await call(client, 'versions', { type: 'role', id: 'writer' });
  assert.equal(instruction.versions.length, 1);
  await assert.rejects(call(client, 'versions', { type: 'role_setup_notes', id: 'missing' }), /not_found/);
  await assert.rejects(call(client, 'versions', { type: 'role_setup_notes', id: 'writer', action: 'get', number: 1 }), /only action/);
  await assert.rejects(call(client, 'versions', { type: 'role_setup_notes', id: 'writer', before: 1 }), /only action/);

  for (let i = 0; i < 49; i++) await edit(`Updated setup ${i}.`);
  const capped = await call(client, 'versions', { type: 'role_setup_notes', id: role.id, limit: 100 });
  assert.equal(capped.history.length, 50);
  assert.deepEqual(capped, { type: 'role_setup_notes', ...await ownerHistory() });
  assert.equal((await call(client, 'versions', { type: 'role_setup_notes', id: role.id, limit: 2 })).history.length, 2);
});
