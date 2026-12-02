import type { DatabaseSync } from 'node:sqlite';

/**
 * Fills missing project keys and per-project task numbers.
 * Used by migration 27 and by import of older exports that omit these columns.
 * When `memberId` is set, only that workspace is repaired; otherwise every member.
 * Existing keys and numbers are left unchanged. `task_seq` becomes at least the max number.
 */
export function backfillTaskShortNumbers(db: DatabaseSync, memberId?: string): void {
  const projects = (
    memberId
      ? db.prepare('SELECT id, member_id, slug, key, task_seq FROM project WHERE member_id = ?').all(memberId)
      : db.prepare('SELECT id, member_id, slug, key, task_seq FROM project').all()
  ) as { id: string; member_id: string; slug: string; key: string | null; task_seq: number }[];

  const used = new Map<string, Set<string>>();
  for (const row of (
    memberId
      ? db.prepare('SELECT member_id, key FROM project WHERE member_id = ? AND key IS NOT NULL').all(memberId)
      : db.prepare('SELECT member_id, key FROM project WHERE key IS NOT NULL').all()
  ) as { member_id: string; key: string }[]) {
    const set = used.get(row.member_id) ?? new Set<string>();
    set.add(row.key);
    used.set(row.member_id, set);
  }

  const takeKey = (owner: string, slug: string): string => {
    const base = (slug.replace(/[^a-z0-9]/gi, '').toUpperCase().slice(0, 4) || 'PRJ').padEnd(2, 'X').slice(0, 4);
    const set = used.get(owner) ?? new Set<string>();
    used.set(owner, set);
    let key = base;
    let n = 2;
    while (set.has(key)) {
      const suffix = String(n++);
      key = `${base.slice(0, Math.max(1, 4 - suffix.length))}${suffix}`;
    }
    set.add(key);
    return key;
  };

  const setKey = db.prepare('UPDATE project SET key = ? WHERE id = ?');
  const setSeq = db.prepare('UPDATE project SET task_seq = ? WHERE id = ?');
  const setNumber = db.prepare('UPDATE task SET number = ? WHERE id = ?');

  for (const p of projects) {
    if (!p.key) setKey.run(takeKey(p.member_id, p.slug), p.id);

    const maxRow = db.prepare(
      'SELECT coalesce(max(number), 0) AS n FROM task WHERE project_id = ? AND number IS NOT NULL',
    ).get(p.id) as { n: number };
    let seq = Math.max(p.task_seq ?? 0, maxRow.n);
    const missing = db.prepare(
      'SELECT id FROM task WHERE project_id = ? AND number IS NULL ORDER BY created_at, id',
    ).all(p.id) as { id: string }[];
    for (const t of missing) {
      seq += 1;
      setNumber.run(seq, t.id);
    }
    if (seq !== p.task_seq) setSeq.run(seq, p.id);
  }
}
