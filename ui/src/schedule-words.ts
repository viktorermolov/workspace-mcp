/**
 * A routine's schedule in words (redesign spec 3.10, #449): "Every day at 09:00, America/Los_Angeles".
 * Agents store the schedule as free text, often a five-field cron expression. A cron expression the helper
 * understands is spelled out; any other text is shown as written, so nothing is ever hidden or guessed.
 */

const DAYS = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];
const MONTHS = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December'];
const pad = (n: number) => String(n).padStart(2, '0');

/** Integers of a comma list of numbers and `a-b` ranges inside `[min, max]`, or null when it is anything else. */
function values(field: string, min: number, max: number): number[] | null {
  const out: number[] = [];
  for (const part of field.split(',')) {
    const m = /^(\d{1,2})(?:-(\d{1,2}))?$/.exec(part);
    if (!m) return null;
    const from = Number(m[1]);
    const to = m[2] === undefined ? from : Number(m[2]);
    if (from < min || to > max || from > to) return null;
    for (let n = from; n <= to; n++) out.push(n);
  }
  return out;
}

function list(items: string[]): string {
  return items.length < 2 ? items.join('') : `${items.slice(0, -1).join(', ')} and ${items.at(-1)}`;
}

function weekdays(field: string): string | null {
  if (field === '*') return '';
  if (/-7\b/.test(field) || /(?:^|,)7-/.test(field)) return null; // a range ending in 7 (0-7) is not worth spelling out
  const days = values(field.replace(/\b7\b/g, '0'), 0, 6);
  if (!days) return null;
  const set = [...new Set(days)].sort((a, b) => a - b);
  if (set.join() === '1,2,3,4,5') return 'weekday';
  if (set.join() === '0,6') return 'weekend day';
  return set.map((d) => DAYS[d]!).join(',');
}

function cronWords(expression: string): string | null {
  const parts = expression.trim().split(/\s+/);
  if (parts.length !== 5) return null;
  const [minute, hour, dom, month, dow] = parts as [string, string, string, string, string];
  const days = weekdays(dow);
  if (days === null) return null;
  const monthNumbers = month === '*' ? [] : values(month, 1, 12);
  if (monthNumbers === null) return null;
  const inMonths = monthNumbers.length ? ` in ${list([...new Set(monthNumbers)].map((m) => MONTHS[m - 1]!))}` : '';
  const domNumbers = dom === '*' ? [] : values(dom, 1, 31);
  if (domNumbers === null) return null;

  // Every N minutes / every hour.
  const step = /^\*\/(\d{1,2})$/.exec(minute);
  if (hour === '*' && dom === '*' && month === '*' && dow === '*') {
    if (minute === '*') return 'Every minute';
    if (step && Number(step[1]) > 0 && Number(step[1]) < 60 && 60 % Number(step[1]) === 0) return Number(step[1]) === 1 ? 'Every minute' : `Every ${step[1]} minutes`;
    if (/^\d{1,2}$/.test(minute) && Number(minute) < 60) return Number(minute) === 0 ? 'Every hour' : `Every hour at :${pad(Number(minute))}`;
    return null;
  }
  if (!/^\d{1,2}$/.test(minute) || Number(minute) > 59) return null;
  const when = (h: number) => `${pad(h)}:${pad(Number(minute))}`;
  const hours = /^\d{1,2}$/.test(hour) && Number(hour) < 24 ? [Number(hour)] : null;
  const everyHours = /^\*\/(\d{1,2})$/.exec(hour);
  if (everyHours && Number(everyHours[1]) > 0 && Number(everyHours[1]) < 24 && 24 % Number(everyHours[1]) === 0 && minute === '0') {
    if (domNumbers.length) return null; // the helper does not spell out hour steps on given days of the month
    const n = Number(everyHours[1]);
    return `${n === 1 ? 'Every hour' : `Every ${n} hours`}${scope(days, domNumbers)}${inMonths}`;
  }
  if (!hours) return null;
  const time = `at ${when(hours[0]!)}`;
  if (domNumbers.length && days) return null; // cron treats "day of month or weekday"; not worth spelling out
  if (domNumbers.length) {
    const ordinal = list(domNumbers.map((d) => String(d)));
    return `On day ${ordinal} of ${monthNumbers.length ? list([...new Set(monthNumbers)].map((m) => MONTHS[m - 1]!)) : 'every month'} ${time}`;
  }
  if (days === '') return `Every day ${time}${inMonths}`;
  if (days === 'weekday') return `Weekdays ${time}${inMonths}`;
  if (days === 'weekend day') return `Weekends ${time}${inMonths}`;
  return `Every ${list(days.split(','))} ${time}${inMonths}`;
}

function scope(days: string, domNumbers: number[]): string {
  if (domNumbers.length) return '';
  if (days === 'weekday') return ' on weekdays';
  if (days === 'weekend day') return ' on weekends';
  return days ? ` on ${list(days.split(','))}` : '';
}

/** The schedule in words with its timezone, or the stored text as written when it is not a cron expression. */
export function scheduleInWords(schedule: string, timezone: string): string {
  const text = cronWords(schedule) ?? schedule.trim();
  return timezone ? `${text}, ${timezone}` : text;
}
