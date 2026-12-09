import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { agentLabel, taskRowAgent } from '../ui/src/agent-label.ts';
import { agentsNow, routineRows, waitingForYou, workingOn, type NeedsYou, type NeedsYouTask, type TeamAgent } from '../ui/src/home.ts';

const task = (id: string, extra: Partial<NeedsYouTask> = {}): NeedsYouTask => ({
  id, title: `Task ${id}`, project_name: null, from: null, waiting_since: '2026-12-01T10:00:00.000Z', updated_at: '2026-12-01T10:00:00.000Z', ...extra,
});
const needs = (parts: Partial<{ [K in keyof NeedsYou]: NeedsYou[K]['items'] }> = {}): NeedsYou => ({
  tasks_for_you: { items: parts.tasks_for_you ?? [] },
  task_replies: { items: parts.task_replies ?? [] },
  review_replies: { items: parts.review_replies ?? [] },
  rule_changes: { items: parts.rule_changes ?? [] },
});

describe('Home: Waiting for you (#448, spec 3.1)', () => {
  it('names an agent as the Inbox does: display name, then platform (principle 5)', () => {
    assert.equal(agentLabel('Ada', 'ada', 'Grok'), 'Ada · Grok');
    assert.equal(agentLabel(null, 'ada', null), 'ada');
    // An unknown agent reads naturally mid-sentence, and capitalised only where the label starts one (#481).
    assert.equal(agentLabel(null, null, 'Grok'), 'an agent · Grok');
    assert.equal(agentLabel(null, null, null), 'an agent');
    assert.equal(agentLabel(null, null, 'Grok', { start: true }), 'An agent · Grok');
    assert.equal(agentLabel(null, 'ada', 'Grok', { start: true }), 'ada · Grok');
  });

  it('names the agent the Inbox row names: the creator for a task for you, the last commenter for a reply', () => {
    const t = {
      from: { agent: 'otto', name: 'Otto', platform: 'Claude' },
      latest_agent_comment: { agent: 'ada', agent_name: 'Ada', connection_name: 'Grok' },
    };
    assert.deepEqual(taskRowAgent(t, 'for_you'), { label: 'Otto · Claude', reply: false });
    assert.deepEqual(taskRowAgent(t, 'reply'), { label: 'Ada · Grok', reply: true });
    assert.deepEqual(taskRowAgent(t, 'other'), { label: 'Otto · Claude', reply: false });
    // A task the owner created for themselves names whoever answered it.
    assert.deepEqual(taskRowAgent({ ...t, from: null }, 'for_you'), { label: 'Ada · Grok', reply: true });
    assert.equal(taskRowAgent({ ...t, from: null }, 'other'), null);
    assert.equal(taskRowAgent({ from: null, latest_agent_comment: null }, 'reply'), null);
  });

  it('takes the first three Needs you items in the Inbox order: tasks for you, replies, threads, rule changes', () => {
    const rows = waitingForYou(needs({
      tasks_for_you: [task('a')],
      task_replies: [task('b')],
      review_replies: [{ id: 'rc_1', target_title: 'Writer', updated_at: '2026-12-01T09:00:00.000Z', waiting_since: '2026-12-01T09:00:00.000Z' }],
      rule_changes: [{ id: 7, at: '2026-12-01T08:00:00.000Z', action: 'rules.updated', entity_type: 'rules', entity_id: 'rules', summary: 'Working rules updated' }],
    }));
    assert.deepEqual(rows.map((r) => r.key), ['task-a', 'task-b', 'thread-rc_1']);
    // The order is the Inbox's, not one merged by time: the older thread still comes after the tasks.
    assert.equal(waitingForYou(needs({ tasks_for_you: [task('a'), task('b'), task('c'), task('d')] })).length, 3);
    assert.deepEqual(waitingForYou(needs()), []);
  });

  it('says why each item is there and links where the owner answers', () => {
    const commented = task('t1', {
      project_name: 'Atlas',
      from: { agent: 'otto', name: 'Otto', platform: 'Claude' },
      latest_agent_comment: { agent: 'ada', agent_name: 'Ada', connection_name: 'Grok' },
    });
    const created = task('t2', { from: { agent: 'otto', name: 'Otto', platform: 'Claude' }, waiting_since: '2026-12-02T00:00:00.000Z' });
    const ownTask = task('t3');
    const [byComment, byCreator, unnamed] = waitingForYou(needs({ tasks_for_you: [commented, created, ownTask] }));
    assert.deepEqual(byComment, {
      key: 'task-t1', href: '/tasks/t1#conversation', title: 'Task t1', why: 'Otto · Claude asked', project: 'Atlas', at: '2026-12-01T10:00:00.000Z',
    });
    assert.equal(byCreator!.why, 'Otto · Claude asked');
    assert.equal(byCreator!.at, '2026-12-02T00:00:00.000Z');
    assert.equal(unnamed!.why, 'An agent asked');
    const [ownWithReply] = waitingForYou(needs({ tasks_for_you: [{ ...commented, from: null }] }));
    assert.equal(ownWithReply!.why, 'Reply from Ada · Grok');

    const [reply] = waitingForYou(needs({ task_replies: [commented] }));
    assert.equal(reply!.why, 'Reply from Ada · Grok');
    assert.equal(reply!.href, '/tasks/t1#conversation');

    const [thread] = waitingForYou(needs({
      review_replies: [{
        id: 'rc_2', target_title: 'Writer', updated_at: '2026-12-01T09:00:00.000Z', waiting_since: '2026-12-01T09:30:00.000Z',
        replies: [
          { author: { kind: 'agent', agent: 'ada', connection: 'Grok' }, created_at: '2026-12-01T09:10:00.000Z' },
          { author: { kind: 'owner', connection: null, owner: true }, created_at: '2026-12-01T09:20:00.000Z' },
          { author: { kind: 'agent', agent: 'otto', agent_name: 'Otto', connection: 'Claude' }, created_at: '2026-12-01T09:30:00.000Z' },
        ],
      }],
    }));
    assert.deepEqual(thread, {
      key: 'thread-rc_2', href: '/inbox#rc_2', title: 'Your comment on Writer', why: 'Reply from Otto · Claude', project: null, at: '2026-12-01T09:30:00.000Z',
    });

    const [rules, instructions] = waitingForYou(needs({
      rule_changes: [
        { id: 7, at: '2026-12-01T08:00:00.000Z', action: 'rules.updated', entity_type: 'rules', entity_id: 'rules', summary: 'Working rules updated' },
        { id: 8, at: '2026-12-01T08:10:00.000Z', action: 'role.instruction_updated', entity_type: 'role', entity_id: 'role_1', summary: 'Writer instructions updated' },
      ],
    }));
    assert.deepEqual([rules!.why, rules!.href], ['Rules changed', '/history/rules/rules']);
    assert.deepEqual([instructions!.why, instructions!.href, instructions!.title], ['Instructions changed', '/history/role/role_1', 'Writer instructions updated']);
  });
});

describe('Home: Agents now (#448, spec 3.1)', () => {
  const now = Date.parse('2026-12-09T12:00:00.000Z');
  const agent = (slug: string, extra: Partial<TeamAgent> = {}): TeamAgent => ({
    slug, name: slug.toUpperCase(), archived: false, platform: { name: 'Grok' }, last_activity_at: null, current_tasks: [], current_task_count: 0, ...extra,
  });

  it('lists agents with a current task or activity in the last 24 hours, working ones first, then most recent', () => {
    const list = agentsNow([
      agent('idle', { last_activity_at: '2026-12-08T11:59:00.000Z' }),
      agent('recent', { last_activity_at: '2026-12-09T11:00:00.000Z' }),
      agent('earlier', { last_activity_at: '2026-12-08T13:00:00.000Z' }),
      agent('busy', { last_activity_at: '2026-12-01T00:00:00.000Z', current_tasks: [{ id: 't1', title: 'Ship' }], current_task_count: 1 }),
      agent('gone', { archived: true, last_activity_at: '2026-12-09T11:30:00.000Z' }),
      agent('never'),
    ], now);
    assert.deepEqual(list.map((a) => a.slug), ['busy', 'recent', 'earlier']);
  });

  it('says what an agent is doing, with the exact number of other tasks, not the capped list', () => {
    const shown = [{ id: 't6', title: 'Newest' }, { id: 't5', title: 'Fifth' }, { id: 't4', title: 'Fourth' }];
    assert.deepEqual(workingOn(agent('busy', { current_tasks: shown, current_task_count: 6 })), { title: 'Newest', more: 5 });
    assert.deepEqual(workingOn(agent('one', { current_tasks: shown.slice(0, 1), current_task_count: 1 })), { title: 'Newest', more: 0 });
    assert.equal(workingOn(agent('idle')), null);
  });

  it('counts exactly 24 hours ago as now', () => {
    assert.deepEqual(agentsNow([agent('edge', { last_activity_at: '2026-12-08T12:00:00.000Z' })], now).map((a) => a.slug), ['edge']);
  });
});

describe('Home: Routines (#448, spec 3.1)', () => {
  it('lists failing routines, then the next three runs of other routines', () => {
    const failing = [{ id: 'r1', name: 'Export' }];
    const upcoming = [{ id: 'r1', name: 'Export' }, { id: 'r2', name: 'Sync' }, { id: 'r3', name: 'Backup' }, { id: 'r4', name: 'Report' }, { id: 'r5', name: 'Digest' }];
    const rows = routineRows(failing, upcoming);
    assert.deepEqual(rows.failing.map((r) => r.id), ['r1']);
    assert.deepEqual(rows.upcoming.map((r) => r.id), ['r2', 'r3', 'r4']);
    assert.deepEqual(routineRows([], []), { failing: [], upcoming: [] });
  });
});
