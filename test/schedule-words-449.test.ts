import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { scheduleInWords } from '../ui/src/schedule-words.ts';

const tz = 'America/Los_Angeles';

describe('schedule in words (#449)', () => {
  it('spells out common cron expressions with the timezone', () => {
    const cases: [string, string][] = [
      ['0 9 * * *', 'Every day at 09:00'],
      ['30 7 * * 1-5', 'Weekdays at 07:30'],
      ['0 18 * * 6,0', 'Weekends at 18:00'],
      ['0 18 * * 3,5', 'Every Wednesday and Friday at 18:00'],
      ['15 8 * * 1', 'Every Monday at 08:15'],
      ['0 8 * * 0,6', 'Weekends at 08:00'],
      ['0 6 1 * *', 'On day 1 of every month at 06:00'],
      ['0 6 1,15 * *', 'On day 1 and 15 of every month at 06:00'],
      ['0 12 * 3,9 *', 'Every day at 12:00 in March and September'],
      ['*/15 * * * *', 'Every 15 minutes'],
      ['* * * * *', 'Every minute'],
      ['0 * * * *', 'Every hour'],
      ['20 * * * *', 'Every hour at :20'],
      ['0 */6 * * *', 'Every 6 hours'],
      ['0 */2 * * 1-5', 'Every 2 hours on weekdays'],
    ];
    for (const [cron, words] of cases) assert.equal(scheduleInWords(cron, tz), `${words}, ${tz}`, cron);
  });

  it('shows any other text as written', () => {
    assert.equal(scheduleInWords('Weekdays at 8 am', tz), `Weekdays at 8 am, ${tz}`);
    assert.equal(scheduleInWords('0 9 1 * 1', 'UTC'), '0 9 1 * 1, UTC');
    assert.equal(scheduleInWords('0 9 * * 9', 'UTC'), '0 9 * * 9, UTC');
    assert.equal(scheduleInWords('61 9 * * *', 'UTC'), '61 9 * * *, UTC');
    assert.equal(scheduleInWords('@daily', ''), '@daily');
    // A step that does not divide the cycle restarts at the wrap, so the gaps are uneven: keep the raw text.
    for (const cron of ['*/45 * * * *', '*/7 * * * *', '0 */5 * * *', '0 */7 * * 1-5', '0 9 * * 7-1']) assert.equal(scheduleInWords(cron, 'UTC'), `${cron}, UTC`);
    assert.equal(scheduleInWords('0 9 * * 0-7', 'UTC'), '0 9 * * 0-7, UTC');
    assert.equal(scheduleInWords('0 */2 1 * *', 'UTC'), '0 */2 1 * *, UTC');
    assert.equal(scheduleInWords('0 */24 * * *', 'UTC'), '0 */24 * * *, UTC');
    assert.equal(scheduleInWords('*/90 * * * *', 'UTC'), '*/90 * * * *, UTC');
  });
});
