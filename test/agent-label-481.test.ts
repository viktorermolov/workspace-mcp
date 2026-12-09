import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { reviewAuthorLabel, taskRowAgent } from '../ui/src/agent-label.ts';
import { waitingForYou, type NeedsYou, type NeedsYouTask } from '../ui/src/home.ts';

// Example data only: made-up agents on example platforms.
const task = (id: string, extra: Partial<NeedsYouTask> = {}): NeedsYouTask => ({
  id, title: `Task ${id}`, project_name: null, from: null, waiting_since: '2026-12-01T10:00:00.000Z', updated_at: '2026-12-01T10:00:00.000Z', ...extra,
});
const needs = (parts: Partial<{ [K in keyof NeedsYou]: NeedsYou[K]['items'] }> = {}): NeedsYou => ({
  tasks_for_you: { items: parts.tasks_for_you ?? [] },
  task_replies: { items: parts.task_replies ?? [] },
  review_replies: { items: parts.review_replies ?? [] },
  rule_changes: { items: parts.rule_changes ?? [] },
});

describe('agent labels on Inbox review cards and for unknown agents (#481)', () => {
  it('names a review author as the rest of the Inbox does: display name, platform, then the role it wrote as', () => {
    assert.equal(reviewAuthorLabel({ kind: 'agent', agent: 'ada', agent_name: 'Ada', connection: 'Grok', role: 'writer' }), 'Ada · Grok as @writer');
    assert.equal(reviewAuthorLabel({ kind: 'agent', agent: 'ada', agent_name: 'Ada', connection: 'Grok', role: null }), 'Ada · Grok');
    assert.equal(reviewAuthorLabel({ kind: 'owner', connection: null, role: null, owner: true }), 'you');
    assert.equal(reviewAuthorLabel({ kind: 'owner', connection: null, role: null, owner: true }, { start: true }), 'You');
  });

  it('falls back to the slug for a deleted agent, and to "an agent" when no agent is known', () => {
    // Deleted: the server sends agent_name null and the slug stays on what it wrote.
    assert.equal(reviewAuthorLabel({ kind: 'agent', agent: 'zed', agent_name: null, connection: 'Grok', role: 'lead' }), 'zed · Grok as @lead');
    // A view without agent_name (for example an older server) names the slug too.
    assert.equal(reviewAuthorLabel({ kind: 'agent', agent: 'zed', connection: 'Grok', role: null }), 'zed · Grok');
    // Unknown agent: lower case mid-sentence, capitalised only at the start of one; a slug never changes case.
    assert.equal(reviewAuthorLabel({ kind: 'agent', connection: 'Grok', role: 'lead' }), 'an agent · Grok as @lead');
    assert.equal(reviewAuthorLabel({ kind: 'agent', connection: 'Grok', role: null }, { start: true }), 'An agent · Grok');
    assert.equal(reviewAuthorLabel({ kind: 'agent', agent: 'zed', agent_name: null, connection: 'Grok', role: null }, { start: true }), 'zed · Grok');
    // No agent and no platform: the role it wrote as, else its kind, as before.
    assert.equal(reviewAuthorLabel({ kind: 'agent', connection: null, role: 'lead' }), '@lead');
  });

  it('an Inbox task row reads "From an agent · Grok" and "Reply from an agent · Grok" for an unknown agent', () => {
    const t = { from: { agent: null, name: null, platform: 'Grok' }, latest_agent_comment: { agent: null, agent_name: null, connection_name: 'Claude' } };
    assert.deepEqual(taskRowAgent(t, 'other'), { label: 'an agent · Grok', reply: false });
    assert.deepEqual(taskRowAgent(t, 'reply'), { label: 'an agent · Claude', reply: true });
    assert.deepEqual(taskRowAgent(t, 'other', { start: true }), { label: 'An agent · Grok', reply: false });
  });

  it('Home capitalises an unknown agent only where its label starts the sentence', () => {
    const unknownCreator = task('t1', { from: { agent: null, name: null, platform: 'Grok' } });
    const unknownCommenter = task('t2', { latest_agent_comment: { agent: null, agent_name: null, connection_name: 'Grok' } });
    const deletedCreator = task('t3', { from: { agent: 'zed', name: null, platform: 'Grok' } });
    const [asked, replied, deleted] = waitingForYou(needs({ tasks_for_you: [unknownCreator, unknownCommenter, deletedCreator] }));
    assert.equal(asked!.why, 'An agent · Grok asked');
    assert.equal(replied!.why, 'Reply from an agent · Grok');
    assert.equal(deleted!.why, 'zed · Grok asked');
    const [reply] = waitingForYou(needs({ task_replies: [unknownCommenter] }));
    assert.equal(reply!.why, 'Reply from an agent · Grok');

    // A review thread whose replying agent was deleted names its slug; one with no agent known says "an agent".
    const [deletedThread, unknownThread] = waitingForYou(needs({
      review_replies: [
        { id: 'rc_1', target_title: 'Writer', updated_at: '2026-12-01T09:00:00.000Z', replies: [{ author: { kind: 'agent', agent: 'zed', agent_name: null, connection: 'Grok' }, created_at: '2026-12-01T09:00:00.000Z' }] },
        { id: 'rc_2', target_title: 'Writer', updated_at: '2026-12-01T09:00:00.000Z', replies: [{ author: { kind: 'agent', connection: 'Grok' }, created_at: '2026-12-01T09:00:00.000Z' }] },
      ],
    }));
    assert.equal(deletedThread!.why, 'Reply from zed · Grok');
    assert.equal(unknownThread!.why, 'Reply from an agent · Grok');
  });
});
