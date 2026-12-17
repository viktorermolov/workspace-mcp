import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';
import { call, connectAgent, registerOwner, startService, type Browser, type TestEnv } from './helpers/harness.ts';

type Client = Awaited<ReturnType<typeof connectAgent>>['client'];
type Origin = { agent: string | null; name: string | null; platform: string | null; role: string | null } | null;
type Row = {
  id: string;
  project_name: string | null;
  from: Origin;
  blocking_reason?: string;
  latest_agent_comment: { id: string; body: string; agent_name: string | null; connection_name: string | null } | null;
};
type Change = { id: number; action: string; summary: string };
type Inbox = {
  count: number;
  needs_you: { tasks_for_you: { total: number; items: Row[] }; task_replies: { total: number; items: Row[] } };
  blocked_tasks: { total: number; items: Row[] };
  other_changes: { total: number; items: Change[]; seen_up_to: number };
};

describe('the Inbox page in one request (#370)', () => {
  let env: TestEnv;
  let owner: Browser;
  let grok: Client;
  const ada = { claimed_role: 'lead', agent: 'ada' };
  const inbox = () => owner.json<Inbox>('/api/owner/inbox');

  before(async () => {
    env = await startService();
    owner = (await registerOwner(env)).browser;
    await owner.json('/api/owner/roles', { json: { name: 'Lead', slug: 'lead', instruction: 'Plan the work.' } });
    await owner.json('/api/owner/projects', { json: { name: 'Atlas launch', slug: 'atlas' } });
    grok = (await connectAgent(env, owner, 'Grok')).client;
    const list = await owner.json<{ connections: { client_id: string; name: string }[] }>('/api/owner/connections');
    const id = list.connections.find((c) => c.name === 'Grok')!.client_id;
    await owner.json(`/api/owner/connections/${encodeURIComponent(id)}/roles`, { json: { roles: ['lead'], confirm: true } });
    const adaAgent = await owner.json<{ id: string }>('/api/owner/agents', { json: { name: 'Ada', platform: id, roles: ['lead'] } });
    // Agents change work types and rules only as the orchestrator (or before one is set, not at all: #565).
    await owner.json(`/api/owner/agents/${adaAgent.id}/orchestrator`, { json: { orchestrator: true } });
  });
  after(async () => {
    await grok.close();
    await env.close();
  });

  it('names the agent, its platform, the project and the comment a row shows', async () => {
    const asked = await call(grok, 'save_task', { title: 'Choose a launch date', role: 'lead', project: 'atlas', for_owner: true, ...ada });
    let row = (await inbox()).needs_you.tasks_for_you.items.find((i) => i.id === asked.id)!;
    assert.equal(row.project_name, 'Atlas launch');
    assert.deepEqual(row.from, { agent: 'ada', name: 'Ada', platform: 'Grok', role: 'lead' });
    assert.equal(row.latest_agent_comment, null, 'no comment yet: the row shows the description');

    await call(grok, 'comment_task', { id: asked.id, body: 'Monday or Tuesday?', ...ada });
    const shown = (await owner.json<{ comments: { id: string; body: string }[] }>(`/api/owner/entity/task/${asked.id}`)).comments.at(-1)!;
    assert.equal(shown.body, 'Monday or Tuesday?');
    row = (await inbox()).needs_you.tasks_for_you.items.find((i) => i.id === asked.id)!;
    assert.equal(row.latest_agent_comment?.id, shown.id, 'the id "Mark as read" sends as up_to');
    assert.equal(row.latest_agent_comment?.agent_name, 'Ada');
    assert.equal(row.latest_agent_comment?.connection_name, 'Grok');

    // A task the owner created has no origin.
    const own = await owner.json<{ id: string }>('/api/owner/tasks', { json: { title: 'Owner task', for_owner: true } });
    await call(grok, 'comment_task', { id: own.id, body: 'Started.', ...ada });
    const ownRow = (await inbox()).needs_you.tasks_for_you.items.find((i) => i.id === own.id)!;
    assert.equal(ownRow.from, null);
  });

  it('lists blocked tasks with their reason, not counted in the badge', async () => {
    const before = await inbox();
    const blocked = await call(grok, 'save_task', { title: 'Publish the page', role: 'lead', status: 'blocked', blocking_reason: 'Needs the domain key', ...ada });
    const box = await inbox();
    assert.equal(box.blocked_tasks.total, before.blocked_tasks.total + 1);
    const row = box.blocked_tasks.items.find((i) => i.id === blocked.id)!;
    assert.equal(row.blocking_reason, 'Needs the domain key');
    assert.equal(row.from?.name, 'Ada');
    assert.equal(box.count, before.count, 'a blocked task does not raise the badge');

    await owner.json('/api/owner/archive', { json: { type: 'task', id: blocked.id } });
    assert.ok(!(await inbox()).blocked_tasks.items.some((i) => i.id === blocked.id), 'archived tasks are never listed');
  });

  it('counts other changes exactly, shows the newest ten, and marks all as seen up to the read', async () => {
    let box = await inbox();
    await owner.json('/api/owner/changes/reviewed', { json: { up_to: box.other_changes.seen_up_to } });
    box = await inbox();
    assert.equal(box.other_changes.total, 0);

    const titles = Array.from({ length: 12 }, (_, n) => `Step ${n + 1}`);
    for (const title of titles) await call(grok, 'save_task', { title, role: 'lead', for_agent: 'ada', ...ada });
    box = await inbox();
    const others = box.other_changes.total;
    assert.ok(others >= 12, 'every agent change since the last look counts, beyond the ten shown');
    const role = await call(grok, 'get', { type: 'role', id: 'lead', ...ada });
    await call(grok, 'save_role', { id: role.id, rev: role.rev, instruction: 'Plan the work. Name the reviewer.', ...ada });
    box = await inbox();
    assert.equal(box.other_changes.total, others, 'the instruction change is not an other change');
    assert.equal(box.other_changes.items.length, 10);
    assert.match(box.other_changes.items[0]!.summary, /Step 12/, 'newest first');
    assert.ok(box.other_changes.items.every((c) => c.action !== 'role.instruction_updated'));

    // A change that arrives after the read stays unseen.
    const seen = box.other_changes.seen_up_to;
    await call(grok, 'save_task', { title: 'Late step', role: 'lead', for_agent: 'ada', ...ada });
    await owner.json('/api/owner/changes/reviewed', { json: { up_to: seen } });
    box = await inbox();
    assert.ok(box.other_changes.total >= 1);
    assert.ok(box.other_changes.items.every((c) => c.id > seen), 'only what arrived after the read');
    assert.match(box.other_changes.items.at(-1)!.summary, /Late step/);
  });
});
