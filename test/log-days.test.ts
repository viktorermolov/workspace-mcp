import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { dayHeading, formatLogTime, groupLogByDay, localDayKey } from '../ui/src/log-days.ts';

describe('log day grouping', () => {
  const now = new Date('2026-11-28T15:00:00');

  it('groups by the owner local calendar day and keeps newest-first order', () => {
    const events = [
      { id: 3, at: '2026-11-28T09:12:00' },
      { id: 2, at: '2026-11-28T08:30:00' },
      { id: 1, at: '2026-11-27T18:26:00' },
    ];
    const groups = groupLogByDay(events, now);
    assert.deepEqual(
      groups.map((g) => ({ heading: g.heading, ids: g.events.map((e) => e.id) })),
      [
        { heading: 'Today', ids: [3, 2] },
        { heading: 'Yesterday', ids: [1] },
      ],
    );
  });

  it('labels older days with a short local date', () => {
    assert.equal(dayHeading(localDayKey('2026-11-20T12:00:00', now), now), dayHeading('2026-11-20', now));
    assert.match(dayHeading('2026-11-20', now), /20/);
    assert.match(dayHeading('2026-11-20', now), /2026/);
  });

  it('formats the clock time as HH:mm in local time', () => {
    assert.match(formatLogTime('2026-11-28T09:12:00'), /^\d{2}:\d{2}$/);
  });

  it('returns no groups for an empty log', () => {
    assert.deepEqual(groupLogByDay([], now), []);
  });
});
