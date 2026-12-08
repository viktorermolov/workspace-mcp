import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';
import { all, get } from '../src/db/db.ts';
import { markTaskRead } from '../src/domain/tasks.ts';
import { call, connectAgent, registerOwner, startService, type Browser, type TestEnv } from './helpers/harness.ts';

type Client = Awaited<ReturnType<typeof connectAgent>>['client'];
type Row = { id: string; title: string; from_agent: string | null; agent_request: boolean; waiting_since: string | null; latest_agent_comment: { body: string; agent: string | null } | null };
type Section<T = Row> = { total: number; items: T[] };
type Inbox = {
  count: number;
  needs_you: { tasks_for_you: Section; task_replies: Section; review_replies: Section<{ id: string; status: string; target_title: string | null }>; rule_changes: Section<{ id: number; action: string; agent: string | null }> };
  waiting_on_agents: { tasks: Section };
};

describe('task origin, read state and the Inbox count (#446)', () => {
  let env: TestEnv;
  let owner: Browser;
  let grok: Client;
  let home: Client;
  const ada = { claimed_role: 'lead', agent: 'ada' };
  const hal = { claimed_role: 'builder', agent: 'hal' };

  const inbox = () => owner.json<Inbox>('/api/owner/inbox');
  const ownerTask = (id: string) => owner.json<Record<string, unknown>>(`/api/owner/entity/task/${id}`);
  const ownerComment = (id: string, body: string) => owner.json(`/api/owner/tasks/${id}/comment`, { json: { body } });
  const agentComment = (c: Client, id: string, body: string, who: Record<string, string>) => call(c, 'comment_task', { id, body, ...who });
  const ids = (s: Section<{ id: string | number }>) => s.items.map((i) => i.id);
  const sumOf = (b: Inbox) => b.needs_you.tasks_for_you.total + b.needs_you.task_replies.total + b.needs_you.review_replies.total + b.needs_you.rule_changes.total;

  before(async () => {
    env = await startService();
    owner = (await registerOwner(env)).browser;
    await owner.json('/api/owner/roles', { json: { name: 'Lead', slug: 'lead', instruction: 'Plan the work.' } });
    await owner.json('/api/owner/roles', { json: { name: 'Builder', slug: 'builder' } });
    await owner.json('/api/owner/roles', { json: { name: 'Design', slug: 'design' } });
    grok = (await connectAgent(env, owner, 'Grok')).client;
    home = (await connectAgent(env, owner, 'Home server')).client;
    const list = await owner.json<{ connections: { client_id: string; name: string }[] }>('/api/owner/connections');
    const id = (n: string) => list.connections.find((c) => c.name === n)!.client_id;
    await owner.json(`/api/owner/connections/${encodeURIComponent(id('Grok'))}/roles`, { json: { roles: ['lead'], confirm: true } });
    await owner.json(`/api/owner/connections/${encodeURIComponent(id('Home server'))}/roles`, { json: { roles: ['builder'], confirm: true } });
    await owner.json('/api/owner/agents', { json: { name: 'Ada', platform: id('Grok'), roles: ['lead'] } });
    await owner.json('/api/owner/agents', { json: { name: 'Ben', platform: id('Grok'), roles: ['lead'] } });
    await owner.json('/api/owner/agents', { json: { name: 'Hal', platform: id('Home server'), roles: ['builder'] } });
  });
  after(() => env.close());

  it('returns the creating agent, the request flag, the from filter and the open request count', async () => {
    const toHal = await call(grok, 'save_task', { title: 'Build the parser', role: 'builder', ...ada });
    const toSelf = await call(grok, 'save_task', { title: 'Plan the sprint', role: 'lead', for_agent: 'ada', ...ada });
    const toBen = await call(grok, 'save_task', { title: 'Review the plan', role: 'lead', for_agent: 'ben', ...ada });
    const toOwnRole = await call(grok, 'save_task', { title: 'Any lead may take this', role: 'lead', for_agent: '*', ...ada });
    const toOtherRole = await call(grok, 'save_task', { title: 'Draw the icon', role: 'design', ...ada });
    const byHal = await call(home, 'save_task', { title: 'Check the plan', role: 'lead', for_agent: 'ben', ...hal });
    const byOwner = await owner.json<{ id: string; from_agent: string | null; agent_request: boolean }>('/api/owner/tasks', { json: { title: 'Owner chore', role: 'builder' } });

    // The creation response already carries the creating agent.
    assert.equal(toHal.from_agent, 'ada');
    assert.equal(toHal.agent_request, true, 'addressed to another agent');
    assert.equal(toSelf.agent_request, false, 'addressed to the creator itself');
    assert.equal(toBen.agent_request, true, 'another agent with the same role');
    assert.equal(toOwnRole.agent_request, false, 'no agent, a role the creator takes');
    assert.equal(toOtherRole.agent_request, true, 'no agent, a role the creator does not take');
    assert.equal(byOwner.from_agent, null);
    assert.equal(byOwner.agent_request, false);

    // Views and lists over MCP and the owner API carry the same facts.
    const viaMcp = await call(home, 'get', { type: 'task', id: toHal.id, ...hal });
    assert.equal(viaMcp.from_agent, 'ada');
    assert.equal(viaMcp.agent_request, true);
    assert.ok(!('owner_read_at' in viaMcp), 'read state is owner-only');
    const tree = await owner.json<{ tasks: { id: string; from_agent: string | null; agent_request: boolean }[]; filter_options: { creators: { slug: string; name: string }[] } }>('/api/owner/tasks');
    assert.equal(tree.tasks.find((t) => t.id === toBen.id)?.from_agent, 'ada');
    assert.deepEqual(tree.filter_options.creators, [{ slug: 'ada', name: 'Ada' }, { slug: 'hal', name: 'Hal' }]);

    const from = async (q: string) => (await owner.json<{ tasks: { id: string }[] }>(`/api/owner/tasks?from=${encodeURIComponent(q)}`)).tasks.map((t) => t.id).sort();
    const adas = [toHal.id, toSelf.id, toBen.id, toOwnRole.id, toOtherRole.id].sort();
    assert.deepEqual(await from('me'), [byOwner.id]);
    assert.deepEqual(await from('agents'), [...adas, byHal.id].sort());
    assert.deepEqual(await from('ada'), adas);
    const adaId = (await owner.json<{ agents: { id: string; slug: string }[] }>('/api/owner/agents')).agents.find((a) => a.slug === 'ada')!.id;
    assert.deepEqual(await from(adaId), adas, 'an agent id works like its slug');
    assert.deepEqual(await from('nobody'), []);

    // Open requests: to Hal, to Ben (twice) and to the design role.
    const overview = await owner.json<{ agent_requests: { open: number } }>('/api/owner/overview');
    assert.deepEqual(overview.agent_requests, { open: 4 });
    const summary = await call(grok, 'summary', {});
    assert.deepEqual(summary.agent_requests, { open: 4 });
    await call(home, 'claim_task', { id: toHal.id, ...hal });
    const claimed = await call(home, 'get', { type: 'task', id: toHal.id, ...hal });
    await call(home, 'save_task', { id: toHal.id, rev: claimed.rev, status: 'done', result: 'Built.', ...hal });
    assert.deepEqual((await owner.json<{ agent_requests: { open: number } }>('/api/owner/overview')).agent_requests, { open: 3 });
  });

  it('lists a task for the owner while an agent spoke last, until the owner answers or marks it read', async () => {
    const before = await inbox();
    const asked = await call(grok, 'save_task', { title: 'Need an API key', role: 'lead', for_agent: 'ada', for_owner: true, ...ada });
    let box = await inbox();
    assert.equal(box.count, before.count + 1);
    const row = box.needs_you.tasks_for_you.items.find((i) => i.id === asked.id)!;
    assert.equal(row.from_agent, 'ada');
    assert.equal(row.latest_agent_comment, null);
    assert.ok(row.waiting_since, 'waits since the task was created');
    assert.equal((await ownerTask(asked.id)).needs_you, 'task_for_you');

    await ownerComment(asked.id, 'Which service?');
    box = await inbox();
    assert.ok(!ids(box.needs_you.tasks_for_you).includes(asked.id), 'the owner answered');
    assert.ok(ids(box.waiting_on_agents.tasks).includes(asked.id));
    assert.equal(box.count, before.count);

    await agentComment(grok, asked.id, 'The billing service.', ada);
    box = await inbox();
    const back = box.needs_you.tasks_for_you.items.find((i) => i.id === asked.id)!;
    assert.equal(back.latest_agent_comment?.body, 'The billing service.');
    assert.equal(back.latest_agent_comment?.agent, 'ada');
    assert.ok(!ids(box.needs_you.task_replies).includes(asked.id), 'counted once, as a task for you');

    const stored = get<{ rev: number; updated_at: string }>(env.svc.db, 'SELECT rev, updated_at FROM task WHERE id = ?', asked.id)!;
    const read = await owner.json<{ task_id: string; owner_read_at: string }>(`/api/owner/tasks/${asked.id}/read`, { method: 'POST' });
    assert.equal(read.task_id, asked.id);
    assert.deepEqual(get(env.svc.db, 'SELECT rev, updated_at FROM task WHERE id = ?', asked.id), stored, 'marking read does not touch rev or updated_at');
    const logged = all<{ action: string; actor_kind: string }>(env.svc.db, "SELECT action, actor_kind FROM event WHERE entity_id = ? AND action = 'task.read'", asked.id);
    assert.deepEqual(logged.map((e) => ({ ...e })), [{ action: 'task.read', actor_kind: 'owner' }]);
    box = await inbox();
    assert.ok(!ids(box.needs_you.tasks_for_you).includes(asked.id));
    assert.ok(ids(box.waiting_on_agents.tasks).includes(asked.id));
    const page = await ownerTask(asked.id);
    assert.equal(page.owner_read_at, read.owner_read_at);
    assert.equal(page.needs_you, null);

    await new Promise((r) => setTimeout(r, 5));
    await agentComment(grok, asked.id, 'Also the region.', ada);
    assert.equal((await ownerTask(asked.id)).needs_you, 'task_for_you', 'a new agent comment after the read brings it back');
  });

  it('drops a task for the owner once it is done, and leaves out tasks the owner created for itself', async () => {
    const asked = await call(grok, 'save_task', { title: 'Approve the budget', role: 'lead', for_agent: 'ada', for_owner: true, ...ada });
    const own = await owner.json<{ id: string }>('/api/owner/tasks', { json: { title: 'Renew the domain', for_owner: true } });
    let box = await inbox();
    assert.ok(ids(box.needs_you.tasks_for_you).includes(asked.id));
    assert.ok(!ids(box.needs_you.tasks_for_you).includes(own.id), 'the owner spoke last: it created the task');
    assert.ok(ids(box.waiting_on_agents.tasks).includes(own.id));
    await call(grok, 'claim_task', { id: asked.id, ...ada });
    const t = await call(grok, 'get', { type: 'task', id: asked.id, ...ada });
    await call(grok, 'save_task', { id: asked.id, rev: t.rev, status: 'cancelled', ...ada });
    box = await inbox();
    assert.ok(!ids(box.needs_you.tasks_for_you).includes(asked.id));
    assert.ok(!ids(box.needs_you.task_replies).includes(asked.id));
    assert.ok(!ids(box.waiting_on_agents.tasks).includes(asked.id));
  });

  it('lists agent replies on tasks the owner commented on, longest waiting first', async () => {
    const first = await call(home, 'save_task', { title: 'Fix the build', role: 'builder', ...hal });
    const second = await call(home, 'save_task', { title: 'Fix the tests', role: 'builder', ...hal });
    await ownerComment(second.id, 'Use the new runner.');
    await ownerComment(first.id, 'Is this still failing?');
    await agentComment(home, first.id, 'Yes, on arm64.', hal);
    await new Promise((r) => setTimeout(r, 5));
    await agentComment(home, second.id, 'Done.', hal);
    const box = await inbox();
    const replies = ids(box.needs_you.task_replies);
    assert.deepEqual(replies.filter((id) => id === first.id || id === second.id), [first.id, second.id]);
    assert.equal(box.needs_you.task_replies.items.find((i) => i.id === first.id)?.latest_agent_comment?.body, 'Yes, on arm64.');
    assert.equal((await ownerTask(first.id)).needs_you, 'reply');

    // A task nobody but the agent commented on is not a reply to the owner.
    const quiet = await call(home, 'save_task', { title: 'Tidy logs', role: 'builder', ...hal });
    await agentComment(home, quiet.id, 'Started.', hal);
    assert.ok(!ids((await inbox()).needs_you.task_replies).includes(quiet.id));

    await owner.json(`/api/owner/tasks/${first.id}/read`, { method: 'POST' });
    await ownerComment(second.id, 'Thanks.');
    const after = await inbox();
    assert.ok(!ids(after.needs_you.task_replies).includes(first.id));
    assert.ok(!ids(after.needs_you.task_replies).includes(second.id));
  });

  it('counts answered review threads and unseen rule and instruction changes, on the server', async () => {
    const roles = await owner.json<{ roles: { id: string; slug: string }[] }>('/api/owner/choices');
    const lead = roles.roles.find((r) => r.slug === 'lead')!;
    const leadRole = await owner.json<{ id: string }>(`/api/owner/entity/role/lead`);
    assert.ok(lead);
    const review = await owner.json<{ id: string }>('/api/owner/reviews', { json: { target_type: 'role', target_id: leadRole.id, field: 'instruction', body: 'Say who reviews.' } });
    let box = await inbox();
    assert.ok(!ids(box.needs_you.review_replies).includes(review.id), 'an open thread waits on the agent');
    await call(grok, 'reply_review_comment', { id: review.id, body: 'Added.', status: 'answered', ...ada });
    box = await inbox();
    const answered = box.needs_you.review_replies.items.find((r) => r.id === review.id)!;
    assert.equal(answered.status, 'answered');
    assert.equal(answered.target_title, 'Lead');

    const changesBefore = box.needs_you.rule_changes.total;
    const role = await call(grok, 'get', { type: 'role', id: 'lead', ...ada });
    await call(grok, 'save_role', { id: role.id, rev: role.rev, instruction: 'Plan the work. Name the reviewer.', ...ada });
    await call(grok, 'save_task', { title: 'Unrelated change', role: 'lead', for_agent: 'ada', ...ada });
    box = await inbox();
    assert.equal(box.needs_you.rule_changes.total, changesBefore + 1, 'only the instruction change counts');
    assert.equal(box.needs_you.rule_changes.items.at(-1)?.action, 'role.instruction_updated');
    assert.equal(box.needs_you.rule_changes.items.at(-1)?.agent, 'ada');
    assert.equal(box.count, sumOf(box), 'the badge is exactly the Needs you sections');

    const feed = await owner.json<{ review_up_to: number }>('/api/owner/changes');
    await owner.json('/api/owner/changes/reviewed', { json: { up_to: feed.review_up_to } });
    box = await inbox();
    assert.equal(box.needs_you.rule_changes.total, 0);
    assert.equal(box.count, sumOf(box));
  });

  it('keeps marking as read owner-only', async () => {
    const t = await call(grok, 'save_task', { title: 'Owner-only read', role: 'lead', for_agent: 'ada', for_owner: true, ...ada });
    assert.equal((await fetch(`${env.base}/api/owner/tasks/${t.id}/read`, { method: 'POST', headers: { origin: new URL(env.base).origin } })).status, 401);
    const cookie = [...owner.cookies].map(([k, v]) => `${k}=${v}`).join('; ');
    const crossSite = await fetch(`${env.base}/api/owner/tasks/${t.id}/read`, { method: 'POST', headers: { cookie, origin: 'https://evil.example.com' } });
    assert.equal(crossSite.status, 403);
    assert.equal((await owner.fetch('/api/owner/tasks/task_missing/read', { method: 'POST' })).status, 404);
    const tools = (await grok.listTools()).tools.map((x) => x.name);
    assert.ok(!tools.some((name) => /read|inbox/.test(name)), `no MCP tool reaches read state: ${tools.join(', ')}`);
    const memberId = (await owner.json<{ member_id: string }>('/api/owner/me')).member_id;
    assert.throws(() => markTaskRead(env.svc.db, { kind: 'agent', memberId, role: 'lead', agent: 'ada' }, t.id), /Only the owner/);
    assert.equal(get<{ owner_read_at: string | null }>(env.svc.db, 'SELECT owner_read_at FROM task WHERE id = ?', t.id)!.owner_read_at, null);
  });

  it('adds owner_read_at in a new migration', () => {
    assert.equal(get<{ name: string }>(env.svc.db, 'SELECT name FROM app_migration WHERE id = 31')!.name, 'task-owner-read');
    const cols = all<{ name: string }>(env.svc.db, 'PRAGMA table_info(task)').map((c) => c.name);
    assert.ok(cols.includes('owner_read_at'));
  });
});
