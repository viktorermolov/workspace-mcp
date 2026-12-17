import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';
import { call, connectAgent, registerOwner, startService, type Browser, type TestEnv } from './helpers/harness.ts';

type Client = Awaited<ReturnType<typeof connectAgent>>['client'];
type Task = { id: string; title: string; status: string; priority: string; comments: number; last_comment_by: string | null; blocking_reason: string; project_name: string | null };
type Group = { agent: string | null; owner: boolean; name: string; platform: string | null; counts: Record<string, number>; tasks: Task[] };
type Work = { total: number; groups: Group[] };

describe('current work per agent (#503)', () => {
  let env: TestEnv;
  let owner: Browser;
  let grok: Client;
  const ada = { claimed_role: 'lead', agent: 'ada' };
  const work = () => owner.json<Work>('/api/owner/current-work');

  before(async () => {
    env = await startService();
    owner = (await registerOwner(env)).browser;
    await owner.json('/api/owner/roles', { json: { name: 'Lead', slug: 'lead', instruction: 'Plan the work.' } });
    await owner.json('/api/owner/projects', { json: { name: 'Atlas launch', slug: 'atlas' } });
    await owner.json('/api/owner/projects', { json: { name: 'Diary', slug: 'diary', kind: 'personal' } });
    grok = (await connectAgent(env, owner, 'Grok')).client;
    const list = await owner.json<{ connections: { client_id: string; name: string }[] }>('/api/owner/connections');
    const id = list.connections.find((c) => c.name === 'Grok')!.client_id;
    await owner.json(`/api/owner/connections/${encodeURIComponent(id)}/roles`, { json: { roles: ['lead'], confirm: true } });
    for (const name of ['Ada', 'Bea']) await owner.json('/api/owner/agents', { json: { name, platform: id, roles: ['lead'] } });
  });
  after(async () => {
    await grok.close();
    await env.close();
  });

  it('is empty with no open task', async () => {
    assert.deepEqual(await work(), { total: 0, groups: [] });
  });

  it('groups every open task by the agent that holds it, with stage, comments and the blocking reason', async () => {
    const press = await call<{ id: string }>(grok, 'save_task', { title: 'Write the release note', role: 'lead', project: 'atlas', for_agent: 'ada', ...ada });
    await call(grok, 'claim_task', { id: press.id, ...ada });
    await call(grok, 'save_task', { title: 'Publish the page', role: 'lead', project: 'atlas', for_agent: 'ada', status: 'blocked', blocking_reason: 'Needs the domain key', priority: 'high', ...ada });
    const bea = await call<{ id: string }>(grok, 'save_task', { title: 'Proofread', role: 'lead', for_agent: 'bea', ...ada });
    await owner.json(`/api/owner/tasks/${bea.id}/comment`, { json: { body: 'Start with chapter 1.' } });
    await owner.json('/api/owner/tasks', { json: { title: 'Pick a venue', role: 'lead', for_agent: '*', status: 'open' } });
    await owner.json('/api/owner/tasks', { json: { title: 'Already shipped', role: 'lead', for_agent: '*', status: 'done', result: 'Done.' } });
    await owner.json('/api/owner/tasks', { json: { title: 'Dropped', role: 'lead', for_agent: '*', status: 'cancelled' } });

    const w = await work();
    assert.equal(w.total, 4, 'done and cancelled tasks are not current work');
    // Blocked work first; the group nobody holds comes last.
    assert.deepEqual(w.groups.map((g) => g.name), ['Ada', 'Bea', 'Unassigned']);
    const [a, b, u] = w.groups as [Group, Group, Group];
    assert.equal(a.platform, 'Grok');
    assert.deepEqual(a.counts, { open: 0, in_progress: 1, blocked: 1, in_review: 0 });
    assert.deepEqual(a.tasks.map((t) => [t.title, t.status]), [['Publish the page', 'blocked'], ['Write the release note', 'in_progress']]);
    assert.equal(a.tasks[0]!.blocking_reason, 'Needs the domain key');
    assert.equal(a.tasks[0]!.project_name, 'Atlas launch');
    assert.equal(b.tasks[0]!.comments, 1);
    assert.equal(b.tasks[0]!.last_comment_by, 'owner');
    assert.equal(u.agent, null);
    assert.deepEqual(u.tasks.map((t) => t.title), ['Pick a venue']);
  });

  it('leaves out personal projects and archived tasks', async () => {
    const before = (await work()).total;
    await owner.json('/api/owner/tasks', { json: { title: 'Call the dentist', role: 'lead', for_agent: '*', project: 'diary' } });
    assert.equal((await work()).total, before);
  });

  it('lists a task nobody holds that waits on the owner under "For you", before "Unassigned" (#519)', async () => {
    await call(grok, 'save_task', { title: 'Choose a date', role: 'lead', project: 'atlas', for_owner: true, for_agent: '*', ...ada });
    const w = await work();
    assert.deepEqual(w.groups.map((g) => g.name), ['Ada', 'Bea', 'For you', 'Unassigned']);
    const [, , forYou, rest] = w.groups as [Group, Group, Group, Group];
    assert.equal(forYou.agent, null);
    assert.equal(forYou.owner, true);
    assert.deepEqual(forYou.tasks.map((t) => t.title), ['Choose a date']);
    assert.equal(rest.owner, false);
    assert.deepEqual(rest.tasks.map((t) => t.title), ['Pick a venue']);
  });
});
