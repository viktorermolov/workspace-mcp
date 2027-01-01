import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';
import { all, get, openDatabase, run, runAppMigrations } from '../src/db/db.ts';
import { buildExport, importExport } from '../src/backup/export.ts';
import { ensureOwnerMember } from '../src/domain/entities.ts';
import { agentRequestIds, isAgentRequest, markTaskRead, type TaskRow } from '../src/domain/tasks.ts';
import { call, connectAgent, registerOwner, startService, type Browser, type TestEnv } from './helpers/harness.ts';

type Client = Awaited<ReturnType<typeof connectAgent>>['client'];
type Row = { id: string; title: string; from_agent: string | null; agent_request: boolean; waiting_since: string | null; latest_agent_comment: { body: string; agent: string | null; files: { title: string; url: string }[] } | null };
type Section<T = Row> = { total: number; items: T[] };
type Inbox = {
  count: number;
  needs_you: { tasks_for_you: Section; task_replies: Section; review_replies: Section<{ id: string; status: string; target_title: string | null; replies?: { author: { agent?: string; agent_name?: string | null; connection: string | null } }[] }> };
  waiting_on_agents: { tasks: Section; review_threads: Section<{ id: string; status: string; waiting_since: string }> };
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
  /** The id of the newest comment the owner's task page shows, or null: what the page sends as up_to. */
  const lastShown = async (id: string) => ((await ownerTask(id)).comments as { id: string }[]).at(-1)?.id ?? null;
  const markRead = (id: string, upTo: string | null) =>
    owner.json<{ task_id: string; owner_read_at: string; up_to: string | null; unchanged?: boolean }>(`/api/owner/tasks/${id}/read`, { json: { up_to: upTo } });
  const agentComment = (c: Client, id: string, body: string, who: Record<string, string>) => call(c, 'comment_task', { id, body, ...who });
  const ids = (s: Section<{ id: string | number }>) => s.items.map((i) => i.id);
  const sumOf = (b: Inbox) => b.needs_you.tasks_for_you.total + b.needs_you.task_replies.total + b.needs_you.review_replies.total;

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
    const adaAgent = await owner.json<{ id: string }>('/api/owner/agents', { json: { name: 'Ada', platform: id('Grok'), roles: ['lead'] } });
    // Agents change work types and rules only as the orchestrator (or before one is set, not at all: #565).
    await owner.json(`/api/owner/agents/${adaAgent.id}/orchestrator`, { json: { orchestrator: true } });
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
    assert.deepEqual(back.latest_agent_comment?.files, []);
    assert.ok(!ids(box.needs_you.task_replies).includes(asked.id), 'counted once, as a task for you');

    const stored = get<{ rev: number; updated_at: string }>(env.svc.db, 'SELECT rev, updated_at FROM task WHERE id = ?', asked.id)!;
    const shown = await lastShown(asked.id);
    const read = await markRead(asked.id, shown);
    assert.equal(read.task_id, asked.id);
    assert.equal(read.up_to, shown);
    assert.deepEqual(get(env.svc.db, 'SELECT rev, updated_at FROM task WHERE id = ?', asked.id), stored, 'marking read does not touch rev or updated_at');
    const logged = all<{ action: string; actor_kind: string }>(env.svc.db, "SELECT action, actor_kind FROM event WHERE entity_id = ? AND action = 'task.read'", asked.id);
    assert.deepEqual(logged.map((e) => ({ ...e })), [{ action: 'task.read', actor_kind: 'owner' }]);
    box = await inbox();
    assert.ok(!ids(box.needs_you.tasks_for_you).includes(asked.id));
    assert.ok(ids(box.waiting_on_agents.tasks).includes(asked.id));
    const page = await ownerTask(asked.id);
    assert.equal(page.owner_read_at, read.owner_read_at);
    assert.equal(page.owner_read_up_to, shown);
    assert.equal(page.needs_you, null);

    // No pause: the read mark is the comment the owner saw, not a time.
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
    // Replies in the same millisecond keep the order in which they arrived.
    await agentComment(home, first.id, 'Yes, on arm64.', hal);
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

    await markRead(first.id, await lastShown(first.id));
    await ownerComment(second.id, 'Thanks.');
    const after = await inbox();
    assert.ok(!ids(after.needs_you.task_replies).includes(first.id));
    assert.ok(!ids(after.needs_you.task_replies).includes(second.id));
  });

  it('keeps progress quiet and agent questions distinct from explicit owner decisions', async () => {
    const t = await call<{ id: string }>(grok, 'save_task', { title: 'Build the new screen', role: 'builder', ...ada });
    await call(home, 'claim_task', { id: t.id, ...hal });
    const initial = (await inbox()).count;
    await call(home, 'comment_task', { id: t.id, kind: 'progress', body: 'Prototype ready; next testing.', ...hal });
    await call(home, 'comment_task', { id: t.id, kind: 'question', recipient: 'requester', body: 'Which runner should I use?', ...hal });
    assert.equal((await inbox()).count, initial, 'ordinary progress and agent-to-agent requests do not need the owner');
    const args = { id: t.id, kind: 'question', recipient: 'owner', body: 'Approve the next action?', idempotency_key: 'question-owner-once', ...hal };
    const asked = await call<{ comment_id: string; recipient: string }>(home, 'comment_task', args);
    const retry = await call<{ comment_id: string }>(home, 'comment_task', args);
    assert.equal(retry.comment_id, asked.comment_id, 'a retry does not duplicate the question');
    assert.equal(asked.recipient, 'owner');
    await call(home, 'comment_task', { id: t.id, kind: 'progress', body: 'Finished another safe check.', ...hal });
    await agentComment(grok, t.id, 'Ordinary agent-to-agent comment after the owner question.', ada);
    await call(home, 'comment_task', { id: t.id, kind: 'question', recipient: 'requester', body: 'Another agent question.', ...hal });
    const box = await inbox();
    const row = box.needs_you.tasks_for_you.items.find((x) => x.id === t.id)!;
    assert.equal(box.count, initial + 1);
    assert.equal(row.latest_agent_comment?.body, args.body, 'progress, ordinary and agent-targeted comments cannot displace the owner question');
    assert.equal((row.latest_agent_comment as unknown as { kind: string }).kind, 'question');
    const read = await ownerTask(t.id);
    const reports = read.comments as { kind: string; recipient: string | null; body: string }[];
    assert.deepEqual(reports.map((r) => [r.kind, r.recipient]), [
      ['progress', null], ['question', 'requester'], ['question', 'owner'], ['progress', null], ['comment', null], ['question', 'requester'],
    ]);
    await ownerComment(t.id, 'Proceed only as approved.');
    assert.equal((await inbox()).count, initial);
    await call(home, 'comment_task', { id: t.id, kind: 'progress', body: 'Continuing.', ...hal });
    assert.equal((await inbox()).count, initial, 'progress after the owner reply stays quiet');
    await assert.rejects(call(home, 'comment_task', { id: t.id, kind: 'question', body: 'No recipient', ...hal }), /recipient/);
  });

  it('prioritizes unread owner questions and handoffs at the same timestamp, then restores legacy replies', async () => {
    const t = await call<{ id: string }>(grok, 'save_task', { title: 'Mixed updates', role: 'builder', ...ada });
    await ownerComment(t.id, 'Keep me posted.');
    const initial = (await inbox()).count;
    const q = await call<{ comment_id: string }>(home, 'comment_task', { id: t.id, kind: 'question', recipient: 'owner', body: 'Choose the option?', ...hal });
    const h = await call<{ comment_id: string }>(home, 'comment_task', { id: t.id, kind: 'handoff', recipient: 'owner', body: 'Newer owner handoff.', ...hal });
    const legacy = await call<{ comment_id: string }>(home, 'comment_task', { id: t.id, body: 'Latest ordinary reply.', ...hal });
    // Equal timestamps must not matter; read/answer and priority depend on rowid, not the clock.
    run(env.svc.db, 'UPDATE task_comment SET created_at = ? WHERE task_id = ?', '2026-01-01T00:00:00.000Z', t.id);
    let box = await inbox();
    assert.equal(box.count, initial + 1);
    assert.equal(box.needs_you.tasks_for_you.items.find((r) => r.id === t.id)?.latest_agent_comment?.body, 'Newer owner handoff.');
    await markRead(t.id, q.comment_id);
    assert.equal((await inbox()).needs_you.tasks_for_you.items.find((r) => r.id === t.id)?.latest_agent_comment?.body, 'Newer owner handoff.', 'reading an earlier question does not dismiss a later handoff');
    await markRead(t.id, h.comment_id);
    box = await inbox();
    assert.equal(box.count, initial + 1, 'the subsequent unread ordinary reply is still actionable because the owner previously commented');
    assert.equal(box.needs_you.task_replies.items.find((r) => r.id === t.id)?.latest_agent_comment?.body, 'Latest ordinary reply.');
    assert.ok(!ids(box.needs_you.tasks_for_you).includes(t.id));
    await markRead(t.id, legacy.comment_id);
    assert.equal((await inbox()).count, initial);
    await call(home, 'comment_task', { id: t.id, kind: 'question', recipient: 'owner', body: 'Another decision?', ...hal });
    await agentComment(home, t.id, 'A later ordinary update.', hal);
    await ownerComment(t.id, 'Answered.');
    assert.equal((await inbox()).count, initial, 'the owner answer clears all earlier questions and replies');
  });

  it('maps a question for the owner who requested the task to the owner Inbox', async () => {
    const t = await owner.json<{ id: string }>('/api/owner/tasks', { json: { title: 'Owner delegated work', role: 'builder' } });
    await call(home, 'claim_task', { id: t.id, ...hal });
    const initial = (await inbox()).count;
    const comment = await call<{ recipient: string }>(home, 'comment_task', { id: t.id, kind: 'question', recipient: 'requester', body: 'Need the owner choice.', ...hal });
    assert.equal(comment.recipient, 'owner');
    assert.equal((await inbox()).count, initial + 1);
    await markRead(t.id, await lastShown(t.id));
    assert.equal((await inbox()).count, initial, 'an explicit read dismisses the Inbox item, not the task');
    assert.equal((await ownerTask(t.id)).status, 'in_progress');
  });

  it('preserves typed report and ordinary comment metadata in a portable backup', async () => {
    const t = await call<{ id: string }>(grok, 'save_task', { title: 'Export conversation', role: 'builder', ...ada });
    await call(home, 'comment_task', { id: t.id, body: 'Ordinary comment.', ...hal });
    await call(home, 'comment_task', { id: t.id, kind: 'question', recipient: 'owner', body: 'Which choice?', ...hal });
    const memberId = get<{ id: string }>(env.svc.db, 'SELECT id FROM member')!.id;
    const dest = openDatabase(':memory:');
    try {
      runAppMigrations(dest);
      const ownerId = ensureOwnerMember(dest).id;
      importExport(dest, ownerId, buildExport(env.svc.db, memberId).zip);
      const rows = all<{ kind: string; recipient: string | null }>(dest, 'SELECT kind, recipient FROM task_comment WHERE task_id = ? ORDER BY rowid', t.id);
      assert.deepEqual(rows.map((r) => [r.kind, r.recipient]), [['comment', null], ['question', 'owner']]);
    } finally {
      dest.close();
    }
  });

  it('keeps reviews that belong to the owner actionable until the actual status changes', async () => {
    const t = await owner.json<{ id: string }>('/api/owner/tasks', { json: { title: 'Owner review', role: 'builder' } });
    const reviewByAgent = await owner.json<{ id: string }>('/api/owner/tasks', { json: { title: 'Review by a role', role: 'builder', reviewer: 'lead' } });
    const initial = (await inbox()).count;
    const claim = await call<{ rev: number }>(home, 'claim_task', { id: t.id, ...hal });
    const claimOther = await call<{ rev: number }>(home, 'claim_task', { id: reviewByAgent.id, ...hal });
    const ready = await call<{ rev: number }>(home, 'save_task', { id: t.id, rev: claim.rev, status: 'in_review', result: 'Evidence checked.', ...hal });
    await call(home, 'save_task', { id: reviewByAgent.id, rev: claimOther.rev, status: 'in_review', result: 'Needs lead review.', ...hal });
    let box = await inbox();
    assert.equal(box.count, initial + 1);
    assert.ok(ids(box.needs_you.tasks_for_you).includes(t.id));
    assert.ok(!ids(box.needs_you.tasks_for_you).includes(reviewByAgent.id));
    assert.equal((await ownerTask(t.id)).owner_review, true);
    await markRead(t.id, null);
    box = await inbox();
    assert.equal(box.count, initial + 1, 'reading is not review approval');
    await owner.json('/api/owner/tasks', { json: { id: t.id, rev: ready.rev, status: 'done', result: 'Approved evidence.' } });
    assert.equal((await inbox()).count, initial);
    assert.equal((await ownerTask(t.id)).owner_review, false);
  });

  it('counts answered review threads on the server, and leaves rule and instruction changes out', async () => {
    const roles = await owner.json<{ roles: { id: string; slug: string }[] }>('/api/owner/choices');
    const lead = roles.roles.find((r) => r.slug === 'lead')!;
    const leadRole = await owner.json<{ id: string }>(`/api/owner/entity/role/lead`);
    assert.ok(lead);
    const review = await owner.json<{ id: string }>('/api/owner/reviews', { json: { target_type: 'role', target_id: leadRole.id, field: 'instruction', body: 'Say who reviews.' } });
    let box = await inbox();
    assert.ok(!ids(box.needs_you.review_replies).includes(review.id), 'an open thread waits on the agent');
    assert.ok(ids(box.waiting_on_agents.review_threads).includes(review.id), 'listed under Waiting on agents');
    await call(grok, 'reply_review_comment', { id: review.id, body: 'Added.', status: 'answered', ...ada });
    box = await inbox();
    assert.ok(!ids(box.waiting_on_agents.review_threads).includes(review.id));
    const answered = box.needs_you.review_replies.items.find((r) => r.id === review.id)!;
    assert.equal(answered.status, 'answered');
    assert.equal(answered.target_title, 'Lead');
    // The reply's author carries the agent's display name, so Home says "Reply from Ada · Grok" (#448).
    assert.deepEqual(answered.replies?.at(-1)?.author && {
      agent: answered.replies.at(-1)!.author.agent, agent_name: answered.replies.at(-1)!.author.agent_name, connection: answered.replies.at(-1)!.author.connection,
    }, { agent: 'ada', agent_name: 'Ada', connection: 'Grok' });

    // Changes to rules and instructions are read in the agent's card, not in the Inbox or its badge (#503).
    const countBefore = box.count;
    const role = await call(grok, 'get', { type: 'role', id: 'lead', ...ada });
    await call(grok, 'save_role', { id: role.id, rev: role.rev, instruction: 'Plan the work. Name the reviewer.', ...ada });
    const rules = await call(grok, 'get', { type: 'rules', ...ada });
    await call(grok, 'update_rules', { text: `${rules.text}\nName the reviewer.`, rev: rules.rev, ...ada });
    box = await inbox();
    assert.equal(box.count, countBefore, 'instruction and rule changes do not count');
    assert.equal(box.count, sumOf(box), 'the badge is exactly the Needs you sections');
    assert.ok(!('rule_changes' in box.needs_you));
  });

  it('keeps marking as read owner-only', async () => {
    const t = await call(grok, 'save_task', { title: 'Owner-only read', role: 'lead', for_agent: 'ada', for_owner: true, ...ada });
    assert.equal((await fetch(`${env.base}/api/owner/tasks/${t.id}/read`, { method: 'POST', headers: { origin: new URL(env.base).origin } })).status, 401);
    const cookie = [...owner.cookies].map(([k, v]) => `${k}=${v}`).join('; ');
    const crossSite = await fetch(`${env.base}/api/owner/tasks/${t.id}/read`, { method: 'POST', headers: { cookie, origin: 'https://evil.example.com' } });
    assert.equal(crossSite.status, 403);
    assert.equal((await owner.fetch('/api/owner/tasks/task_missing/read', { method: 'POST', json: { up_to: null } })).status, 404);
    const tools = (await grok.listTools()).tools.map((x) => x.name);
    assert.ok(!tools.some((name) => /read|inbox/.test(name)), `no MCP tool reaches read state: ${tools.join(', ')}`);
    const memberId = (await owner.json<{ member_id: string }>('/api/owner/me')).member_id;
    assert.throws(() => markTaskRead(env.svc.db, { kind: 'agent', memberId, role: 'lead', agent: 'ada' }, t.id, null), /Only the owner/);
    assert.equal(get<{ owner_read_at: string | null }>(env.svc.db, 'SELECT owner_read_at FROM task WHERE id = ?', t.id)!.owner_read_at, null);
  });

  it('marks read only up to the last comment the owner saw', async () => {
    const asked = await call(grok, 'save_task', { title: 'Pick a region', role: 'lead', for_agent: 'ada', for_owner: true, ...ada });
    await agentComment(grok, asked.id, 'EU or US?', ada);
    const seen = await lastShown(asked.id);
    // A comment arrives while the owner's page is open; the page still sends the comment it showed.
    await agentComment(grok, asked.id, 'EU is cheaper.', ada);
    const late = await lastShown(asked.id);
    assert.notEqual(late, seen);
    await markRead(asked.id, seen);
    let box = await inbox();
    const row = box.needs_you.tasks_for_you.items.find((i) => i.id === asked.id);
    assert.ok(row, 'the comment the owner did not see keeps the task in Needs you');
    assert.equal(row.latest_agent_comment?.body, 'EU is cheaper.');
    assert.equal((await ownerTask(asked.id)).owner_read_up_to, seen);

    await markRead(asked.id, late);
    box = await inbox();
    assert.ok(!ids(box.needs_you.tasks_for_you).includes(asked.id));
    // An older mark (another tab) does not move the read state back and logs nothing.
    const again = await markRead(asked.id, seen);
    assert.equal(again.unchanged, true);
    assert.equal(again.up_to, late);
    assert.ok(!ids((await inbox()).needs_you.tasks_for_you).includes(asked.id));
    assert.equal(all(env.svc.db, "SELECT 1 FROM event WHERE entity_id = ? AND action = 'task.read'", asked.id).length, 2);

    // up_to is required, and must be a comment on this task.
    const other = await call(grok, 'save_task', { title: 'Other task', role: 'lead', for_agent: 'ada', ...ada });
    await agentComment(grok, other.id, 'Elsewhere.', ada);
    const otherComment = await lastShown(other.id);
    for (const json of [{}, { up_to: 7 }, { up_to: otherComment }]) {
      const res = await owner.fetch(`/api/owner/tasks/${asked.id}/read`, { method: 'POST', json });
      assert.equal(res.status, 400, JSON.stringify(json));
    }

    // A task with no comments: null reads the task itself; the next agent comment is unread at once.
    const quiet = await call(grok, 'save_task', { title: 'Confirm the date', role: 'lead', for_agent: 'ada', for_owner: true, ...ada });
    await markRead(quiet.id, null);
    assert.equal((await ownerTask(quiet.id)).needs_you, null);
    await agentComment(grok, quiet.id, 'Friday?', ada);
    assert.equal((await ownerTask(quiet.id)).needs_you, 'task_for_you');
  });

  it('lists an agent reply on a done task the owner commented on', async () => {
    const t = await call(home, 'save_task', { title: 'Ship the fix', role: 'builder', ...hal });
    await ownerComment(t.id, 'Did it reach staging?');
    await call(home, 'claim_task', { id: t.id, ...hal });
    const cur = await call(home, 'get', { type: 'task', id: t.id, ...hal });
    await call(home, 'save_task', { id: t.id, rev: cur.rev, status: 'done', result: 'Shipped.', ...hal });
    await agentComment(home, t.id, 'Yes, and to production.', hal);
    const box = await inbox();
    assert.ok(ids(box.needs_you.task_replies).includes(t.id), 'a reply counts whatever the status');
    assert.ok(!ids(box.needs_you.tasks_for_you).includes(t.id));
    assert.equal((await ownerTask(t.id)).needs_you, 'reply');
  });

  it('leaves archived tasks out of the Inbox and keeps their read mark', async () => {
    const asked = await call(grok, 'save_task', { title: 'Archived question', role: 'lead', for_agent: 'ada', for_owner: true, ...ada });
    const replied = await call(home, 'save_task', { title: 'Archived reply', role: 'builder', ...hal });
    await ownerComment(replied.id, 'Any news?');
    await agentComment(home, replied.id, 'Not yet.', hal);
    const quiet = await call(grok, 'save_task', { title: 'Archived and waiting', role: 'lead', for_agent: 'ada', for_owner: true, ...ada });
    const read = await markRead(quiet.id, null);
    let box = await inbox();
    assert.ok(ids(box.needs_you.tasks_for_you).includes(asked.id));
    assert.ok(ids(box.needs_you.task_replies).includes(replied.id));
    assert.ok(ids(box.waiting_on_agents.tasks).includes(quiet.id));
    const before = box.count;
    for (const id of [asked.id, replied.id, quiet.id]) await owner.json('/api/owner/archive', { json: { type: 'task', id } });
    box = await inbox();
    assert.equal(box.count, before - 2);
    for (const id of [asked.id, replied.id, quiet.id]) {
      assert.ok(![...box.needs_you.tasks_for_you.items, ...box.needs_you.task_replies.items, ...box.waiting_on_agents.tasks.items].some((i) => i.id === id), id);
      assert.equal((await ownerTask(id)).needs_you, null);
    }
    assert.equal((await ownerTask(quiet.id)).owner_read_at, read.owner_read_at, 'the read mark stays on an archived task');
  });

  it('keeps repository issues out of the Created by filter', async () => {
    const memberId = (await owner.json<{ member_id: string }>('/api/owner/me')).member_id;
    const at = new Date().toISOString();
    run(env.svc.db, 'INSERT INTO github_repo (member_id, full_name, created_at) VALUES (?, ?, ?)', memberId, 'example/app', at);
    const repoId = get<{ id: number }>(env.svc.db, "SELECT id FROM github_repo WHERE full_name = 'example/app'")!.id;
    run(env.svc.db, `INSERT INTO github_issue (id, member_id, repo_id, number, title, state, url, created_at, updated_at, synced_at)
      VALUES ('gh_example_1', ?, ?, 1, 'Crash on start', 'open', 'https://github.com/example/app/issues/1', ?, ?, ?)`, memberId, repoId, at, at, at);
    type Tree = { tasks: { id: string; from_agent: string | null }[]; issues: { id: string }[] };
    assert.deepEqual((await owner.json<Tree>('/api/owner/tasks')).issues.map((i) => i.id), ['gh_example_1']);
    for (const from of ['agents', 'me', 'ada']) {
      const tree = await owner.json<Tree>(`/api/owner/tasks?from=${from}`);
      assert.deepEqual(tree.issues, [], `from=${from}`);
    }
    assert.ok((await owner.json<Tree>('/api/owner/tasks?from=agents')).tasks.length > 0, 'tasks are still listed');
  });

  it('keeps the owner read state out of agents\' change feeds', async () => {
    const t = await call(grok, 'save_task', { title: 'Read me', role: 'lead', for_agent: 'ada', for_owner: true, ...ada });
    await call(grok, 'start', { role: 'lead', ...ada });
    await markRead(t.id, null);
    const event = get<{ id: number }>(env.svc.db, "SELECT id FROM event WHERE entity_id = ? AND action = 'task.read'", t.id)!;
    const viaMcp = await call<{ events: { id: number; action: string }[] }>(grok, 'changes', { cursor: event.id - 1, limit: 200 });
    assert.ok(!viaMcp.events.some((e) => e.action === 'task.read'), 'not in MCP changes');
    assert.deepEqual((await call<{ events: unknown[] }>(grok, 'changes', { action: 'task.read' })).events, []);
    assert.deepEqual((await call<{ events: unknown[] }>(grok, 'changes', { entity_id: t.id, cursor: event.id - 1 })).events, []);
    const started = await call<{ data: { changes_since_previous_start: { events: { action: string }[] } | null } }>(grok, 'start', { role: 'lead', ...ada });
    assert.ok(started.data.changes_since_previous_start, 'start reports changes since the previous start');
    assert.ok(!started.data.changes_since_previous_start.events.some((e) => e.action === 'task.read'), 'not in start');
    const log = await owner.json<{ events: { id: number; action: string }[] }>(`/api/owner/log?entity_id=${t.id}`);
    assert.ok(log.events.some((e) => e.id === event.id && e.action === 'task.read'), 'the owner still sees it in the log');
  });

  it('reads the request flag of a whole list at once, with the same answer as one task', () => {
    const rows = all<TaskRow>(env.svc.db, 'SELECT * FROM task');
    const batch = agentRequestIds(env.svc.db, rows);
    assert.ok(batch.size > 0);
    for (const t of rows) assert.equal(batch.has(t.id), isAgentRequest(env.svc.db, t), t.title);
  });

  it('shows the Google Drive links of the latest agent comment (#455)', async () => {
    const report = { title: 'Q3 report', url: 'https://drive.google.com/file/d/1AbCdEfGhIjKlMnOp/view?usp=sharing' };
    const asked = await call(grok, 'save_task', { title: 'Share the report', role: 'lead', for_agent: 'ada', for_owner: true, ...ada });
    await ownerComment(asked.id, 'Where is it?');
    await call(grok, 'comment_task', { id: asked.id, body: 'Here it is.', files: [report], ...ada });
    const row = (await inbox()).needs_you.tasks_for_you.items.find((i) => i.id === asked.id)!;
    assert.equal(row.latest_agent_comment?.body, 'Here it is.');
    assert.deepEqual(row.latest_agent_comment?.files, [report]);
  });

  it('adds owner_read_at in a new migration', () => {
    assert.equal(get<{ name: string }>(env.svc.db, 'SELECT name FROM app_migration WHERE id = 32')!.name, 'task-owner-read');
    const cols = all<{ name: string }>(env.svc.db, 'PRAGMA table_info(task)').map((c) => c.name);
    assert.ok(cols.includes('owner_read_at'));
    assert.equal(get<{ name: string }>(env.svc.db, 'SELECT name FROM app_migration WHERE id = 33')!.name, 'task-owner-read-comment');
    assert.ok(cols.includes('owner_read_comment_id'));
    assert.ok(get(env.svc.db, "SELECT 1 FROM sqlite_master WHERE type = 'index' AND name = 'task_comment_task_actor'"));
  });
});
