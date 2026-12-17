import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  AGENT_DESCRIPTION_MAX,
  agentsByPlatform,
  descriptionError,
  orchestratorResult,
  thresholdError,
  UNCLAIMED_HOURS_MAX,
  UNTOUCHED_DAYS_MAX,
} from '../ui/src/agents-settings.ts';
import {
  boardIsEmpty,
  channelWords,
  deliveryFact,
  fromLine,
  stuckFlagWords,
  stuckSummary,
  whoWords,
  type BoardFacts,
} from '../ui/src/board.ts';

const facts = (extra: Partial<BoardFacts> = {}): BoardFacts => ({
  delivered: null, delivery_failed_at: null, seen_at: null, claimed_at: null, last_touched_at: null, flags: [], ...extra,
});
const agents = [
  { slug: 'ada', name: 'Ada', platform: 'Grok' },
  { slug: 'remy', name: 'Remy', platform: null },
];

describe('Home board words (decision 0014)', () => {
  it('words each stuck flag with the owner thresholds, singular and plural', () => {
    const t = { unclaimed_hours: 4, untouched_days: 1 };
    assert.equal(stuckFlagWords('undelivered', t), 'Signal not delivered');
    assert.equal(stuckFlagWords('not_claimed', t), 'Not claimed after 4 hours');
    assert.equal(stuckFlagWords('not_touched', t), 'Not touched for 1 day');
    assert.equal(stuckFlagWords('not_claimed', { unclaimed_hours: 1, untouched_days: 3 }), 'Not claimed after 1 hour');
    assert.equal(stuckFlagWords('not_touched', { unclaimed_hours: 1, untouched_days: 3 }), 'Not touched for 3 days');
  });

  it('sums up the stuck count at the top, against the open tasks', () => {
    assert.equal(stuckSummary(0, 0), 'No open tasks.');
    assert.equal(stuckSummary(0, 1), 'Nothing looks stuck. 1 open task.');
    assert.equal(stuckSummary(0, 5), 'Nothing looks stuck. 5 open tasks.');
    assert.equal(stuckSummary(1, 5), '1 task looks stuck, of 5 open tasks.');
    assert.equal(stuckSummary(3, 5), '3 tasks look stuck, of 5 open tasks.');
  });

  it('names how a signal reached the agent, and reads an unknown channel as written', () => {
    assert.equal(channelWords('webhook'), 'webhook');
    assert.equal(channelWords('events_poll'), 'MCP Events poll');
    assert.equal(channelWords('events_webhook'), 'MCP Events webhook');
    assert.equal(channelWords('events_push'), 'MCP Events push');
    assert.equal(channelWords('start'), 'start');
    assert.equal(channelWords('get'), 'reading the task');
    assert.equal(channelWords('some_new_way'), 'some new way');
  });

  it('shows delivered with its channel and time, a failed delivery, or not delivered yet', () => {
    assert.deepEqual(deliveryFact(facts({ delivered: { at: '2026-12-01T10:00:00.000Z', channel: 'webhook' } })),
      { words: 'Delivered by webhook', at: '2026-12-01T10:00:00.000Z', tone: 'ok' });
    assert.deepEqual(deliveryFact(facts({ delivery_failed_at: '2026-12-01T11:00:00.000Z' })),
      { words: 'Delivery failed', at: '2026-12-01T11:00:00.000Z', tone: 'danger' });
    assert.deepEqual(deliveryFact(facts()), { words: 'Not delivered yet', at: null, tone: 'muted' });
  });

  it('names who set a task and for whom, leaving out the agent whose section it is in', () => {
    assert.equal(whoWords('ada', agents), 'Ada · Grok');
    assert.equal(whoWords('remy', agents), 'Remy');
    assert.equal(whoWords('owner', agents), 'you');
    assert.equal(whoWords('agent', agents), 'an agent');
    assert.equal(whoWords('gone', agents), '@gone');
    assert.equal(whoWords(null, agents), 'nobody');
    assert.equal(fromLine({ from: 'owner', for_agent: 'ada', for_owner: false }, agents, 'ada'), 'From you');
    assert.equal(fromLine({ from: 'remy', for_agent: 'ada', for_owner: false }, agents, 'remy'), 'From Remy · for Ada · Grok');
    assert.equal(fromLine({ from: 'ada', for_agent: null, for_owner: true }, agents), 'From Ada · Grok · for you');
    assert.equal(fromLine({ from: 'ada', for_agent: null, for_owner: false }, agents), 'From Ada · Grok · not addressed');
  });

  it('calls the board empty only with no agents and no tasks at all', () => {
    const none = { agents: [], unaddressed: [], for_owner: [], closed: [] };
    assert.equal(boardIsEmpty(none), true);
    assert.equal(boardIsEmpty({ ...none, closed: [{ id: 't1' } as never] }), false);
    assert.equal(boardIsEmpty({ ...none, agents: [{ id: 'a1' } as never] }), false);
  });
});

describe('Settings: Agents and Stuck tasks (decision 0014)', () => {
  it('groups agents by platform name, agents by name, with no platform last', () => {
    const groups = agentsByPlatform([
      { slug: 'zed', name: 'Zed', platform: { name: 'Grok' } },
      { slug: 'solo', name: 'Solo', platform: null },
      { slug: 'ada', name: 'Ada', platform: { name: 'Grok' } },
      { slug: 'bo', name: 'Bo', platform: { name: 'Claude' } },
    ]);
    assert.deepEqual(groups.map((g) => [g.platform, g.agents.map((a) => a.slug)]), [
      ['Claude', ['bo']],
      ['Grok', ['ada', 'zed']],
      [null, ['solo']],
    ]);
  });

  it('takes a description up to 1000 characters, as the server does', () => {
    assert.equal(AGENT_DESCRIPTION_MAX, 1000);
    assert.equal(descriptionError(''), null);
    assert.equal(descriptionError('x'.repeat(1000)), null);
    assert.equal(descriptionError('x'.repeat(1001)), 'At most 1000 characters.');
  });

  it('says what ticking or clearing the orchestrator did', () => {
    assert.equal(orchestratorResult('Ada', true), 'Ada is now the orchestrator.');
    assert.equal(orchestratorResult('Ada', false), 'Ada is no longer the orchestrator. No agent is the orchestrator now.');
  });

  it('takes whole hours and days within the server limits and words every other value', () => {
    assert.equal(UNCLAIMED_HOURS_MAX, 720);
    assert.equal(UNTOUCHED_DAYS_MAX, 90);
    assert.equal(thresholdError('4', UNCLAIMED_HOURS_MAX), null);
    assert.equal(thresholdError(' 720 ', UNCLAIMED_HOURS_MAX), null);
    assert.equal(thresholdError('1', UNTOUCHED_DAYS_MAX), null);
    for (const bad of ['', '0', '721', '2.5', '-3', 'four', '1e2']) {
      assert.equal(thresholdError(bad, UNCLAIMED_HOURS_MAX), 'Enter a whole number from 1 to 720.', JSON.stringify(bad));
    }
    assert.equal(thresholdError('91', UNTOUCHED_DAYS_MAX), 'Enter a whole number from 1 to 90.');
  });
});
