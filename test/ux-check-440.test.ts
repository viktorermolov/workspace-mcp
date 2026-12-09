import assert from 'node:assert/strict';
import { test } from 'node:test';
import { buildExport, importExport } from '../src/backup/export.ts';
import { all, get } from '../src/db/db.ts';
import { call, connectAgent, registerOwner, startService } from './helpers/harness.ts';

interface Hit { id: string; snippet?: string }
type Groups = { groups: { type: string; results: Hit[] }[] };

/** The follow-ups of the agent short-name rename (#457) that the UX check of the dashboard picked up (#440). */
async function workspace() {
  const env = await startService({ adminChannel: false });
  const owner = (await registerOwner(env)).browser;
  await owner.json('/api/owner/roles', { json: { name: 'Developer', slug: 'developer' } });
  const { client } = await connectAgent(env, owner, 'Synthetic platform');
  const { connections } = await owner.json<{ connections: { client_id: string }[] }>('/api/owner/connections');
  const platform = connections[0]!.client_id;
  await owner.json(`/api/owner/connections/${encodeURIComponent(platform)}/roles`, { json: { roles: ['developer'], confirm: true } });
  const bob = await owner.json<{ id: string; rev: number }>('/api/owner/agents', { json: { name: 'Builder', slug: 'bob', platform, roles: ['developer'] } });
  return { env, owner, client, platform, bob };
}

test('Search finds an agent by a former short name and says which one matched', async (t) => {
  const { env, owner, bob } = await workspace();
  t.after(() => env.close());
  const agentHits = async (q: string) => (await owner.json<Groups>(`/api/owner/workspace-search?q=${q}`)).groups.find((g) => g.type === 'agent')?.results ?? [];
  assert.deepEqual((await agentHits('robert')).map((h) => h.id), []);
  const renamed = await owner.fetch('/api/owner/agents', { json: { id: bob.id, rev: bob.rev, slug: 'robert' } });
  assert.equal(renamed.status, 200);
  // The current name and short name still match as before, with the plain snippet.
  const current = await agentHits('robert');
  assert.deepEqual(current.map((h) => [h.id, h.snippet]), [[bob.id, '@robert']]);
  // The old short name finds the same agent, and the row names it.
  const former = await agentHits('bob');
  assert.deepEqual(former.map((h) => [h.id, h.snippet]), [[bob.id, '@robert (formerly @bob)']]);
  // A word that is in no name finds nothing.
  assert.deepEqual(await agentHits('zed'), []);
});

test('a task list row says which agent picked the task up', async (t) => {
  const { env, owner, client, bob } = await workspace();
  t.after(() => env.close());
  const who = { claimed_role: 'developer', agent: 'bob' };
  const task = await call<{ id: string }>(client, 'save_task', { title: 'Open for anyone', role: 'developer', for_agent: '*', ...who });
  const rows = async () => (await owner.json<{ tasks: { id: string; status: string; for_agent: string | null; claimed_agent: string | null }[] }>('/api/owner/tasks?status=open&status=in_progress')).tasks;
  assert.equal((await rows()).find((x) => x.id === task.id)!.claimed_agent, null);
  await call(client, 'claim_task', { id: task.id, ...who });
  const picked = (await rows()).find((x) => x.id === task.id)!;
  assert.deepEqual({ status: picked.status, claimed_agent: picked.claimed_agent }, { status: 'in_progress', claimed_agent: 'bob' });
  void bob;
});

test('a former short name survives a backup and restore', async (t) => {
  const { env, owner, bob } = await workspace();
  t.after(() => env.close());
  assert.equal((await owner.fetch('/api/owner/agents', { json: { id: bob.id, rev: bob.rev, slug: 'robert' } })).status, 200);
  const memberId = get<{ id: string }>(env.svc.db, 'SELECT id FROM member WHERE is_owner = 1')!.id;
  const { zip } = buildExport(env.svc.db, memberId);
  const fresh = await startService({ adminChannel: false });
  t.after(() => fresh.close());
  await registerOwner(fresh);
  const freshId = get<{ id: string }>(fresh.svc.db, 'SELECT id FROM member WHERE is_owner = 1')!.id;
  importExport(fresh.svc.db, freshId, zip);
  const restored = all<{ slug: string; current: string }>(fresh.svc.db,
    'SELECT al.slug, a.slug AS current FROM agent_slug_alias al JOIN agent a ON a.id = al.agent_id WHERE al.member_id = ?', freshId);
  assert.deepEqual(restored.map((r) => ({ ...r })), [{ slug: 'bob', current: 'robert' }]);
});
