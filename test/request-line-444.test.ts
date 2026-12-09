import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { partyName, requestBannerText, requestLineText, requestsWaitingText, requestWaiting, type AgentRequest } from '../ui/src/request-line.ts';

// Example data only: made-up agents on example platforms.
const otto = { kind: 'agent' as const, slug: 'otto', name: 'Otto', platform: 'Claude' };
const ada = { kind: 'agent' as const, slug: 'ada', name: 'Ada', platform: 'Grok' };
const checker = { kind: 'role' as const, slug: 'checker', name: 'Checker' };
const request = (extra: Partial<AgentRequest> = {}): AgentRequest => ({
  id: 't1', title: 'Build the parser', short_id: null, status: 'open', project: null,
  from: otto, to: ada, waiting_on: ada, state: 'open',
  created_at: '2026-12-01T10:00:00.000Z', updated_at: '2026-12-01T10:00:00.000Z', ...extra,
});

describe('the words of a request between agents (#444)', () => {
  it('names agents by display name without the platform, a role as "(role)", and a deleted agent by its slug', () => {
    assert.equal(partyName(ada), 'Ada');
    assert.equal(partyName(checker), 'Checker (role)');
    assert.equal(partyName({ kind: 'agent', slug: 'gone', name: null, platform: null }), 'gone');
  });

  it('reads "Otto → Ada · waiting on Ada" in a list and as the Task banner', () => {
    assert.equal(requestLineText(request()), 'Otto → Ada · waiting on Ada');
    assert.equal(requestBannerText(request()), 'Request from Otto to Ada · waiting on Ada');
    assert.equal(requestLineText(request({ to: { kind: 'role', slug: 'design', name: 'Design' }, waiting_on: { kind: 'role', slug: 'design', name: 'Design' } })),
      'Otto → Design (role) · waiting on Design (role)');
  });

  it('waits on the reviewer role, else the requester, "to check" while in review', () => {
    assert.equal(requestWaiting(request({ status: 'in_review', waiting_on: checker })), 'waiting on Checker (role) to check');
    assert.equal(requestBannerText(request({ status: 'in_review', waiting_on: otto })), 'Request from Otto to Ada · waiting on Otto to check');
  });

  it('says Answered or Cancelled once the request ended', () => {
    assert.equal(requestBannerText(request({ status: 'done', state: 'answered', waiting_on: null })), 'Request from Otto to Ada · Answered');
    assert.equal(requestLineText(request({ status: 'cancelled', state: 'cancelled', waiting_on: null })), 'Otto → Ada · Cancelled');
  });

  it('counts waiting requests for Home in words', () => {
    assert.equal(requestsWaitingText(1), '1 request between agents is waiting');
    assert.equal(requestsWaitingText(3), '3 requests between agents are waiting');
  });
});
