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

  it('labels older days like "Mon 23 Nov", with the year only when it is not this year (spec 3.13)', () => {
    assert.equal(dayHeading(localDayKey('2026-11-23T12:00:00', now), now), 'Mon 23 Nov');
    assert.equal(dayHeading('2026-11-20', now), 'Fri 20 Nov');
    assert.equal(dayHeading('2025-12-31', now), 'Wed 31 Dec 2025');
  });

  it('formats the clock time as HH:mm in local time', () => {
    assert.match(formatLogTime('2026-11-28T09:12:00'), /^\d{2}:\d{2}$/);
  });

  it('returns no groups for an empty log', () => {
    assert.deepEqual(groupLogByDay([], now), []);
  });
});
