/** Day keys and headings for the activity log timeline (owner's local calendar). */

export type LogDayGroup<T extends { at: string }> = {
  key: string;
  heading: string;
  events: T[];
};

/** Local calendar day key `YYYY-MM-DD` for an ISO timestamp. */
export function localDayKey(iso: string, now = new Date()): string {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) {
    // Fall back to "today" so a bad timestamp still lands in a group.
    return localDayKeyFromDate(now);
  }
  return localDayKeyFromDate(d);
}

export function localDayKeyFromDate(d: Date): string {
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, '0');
  const day = String(d.getDate()).padStart(2, '0');
  return `${y}-${m}-${day}`;
}

/** "Today" / "Yesterday" / "Mon 7 Dec" (with the year when it is not this year), in the owner's local timezone. */
export function dayHeading(dayKey: string, now = new Date()): string {
  const today = localDayKeyFromDate(now);
  if (dayKey === today) return 'Today';
  const y = new Date(now);
  y.setDate(y.getDate() - 1);
  if (dayKey === localDayKeyFromDate(y)) return 'Yesterday';
  const [yy, mm, dd] = dayKey.split('-').map(Number);
  const d = new Date(yy!, (mm ?? 1) - 1, dd ?? 1);
  const weekday = d.toLocaleDateString('en-US', { weekday: 'short' });
  const month = d.toLocaleDateString('en-US', { month: 'short' });
  return `${weekday} ${d.getDate()} ${month}${d.getFullYear() === now.getFullYear() ? '' : ` ${d.getFullYear()}`}`;
}

/** Clock time `HH:mm` in the owner's local timezone. */
export function formatLogTime(iso: string): string {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return '—';
  return d.toLocaleTimeString(undefined, { hour: '2-digit', minute: '2-digit', hour12: false });
}

/**
 * Groups events by local calendar day. Input is newest-first; day groups and
 * events inside each group keep that order.
 */
export function groupLogByDay<T extends { at: string }>(events: T[], now = new Date()): LogDayGroup<T>[] {
  const groups: LogDayGroup<T>[] = [];
  const index = new Map<string, LogDayGroup<T>>();
  for (const event of events) {
    const key = localDayKey(event.at, now);
    let group = index.get(key);
    if (!group) {
      group = { key, heading: dayHeading(key, now), events: [] };
      index.set(key, group);
      groups.push(group);
    }
    group.events.push(event);
  }
  return groups;
}
