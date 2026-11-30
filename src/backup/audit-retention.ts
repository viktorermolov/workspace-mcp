import fs from 'node:fs';
import path from 'node:path';
import { all, get, run, tx, type DB } from '../db/db.ts';
import { DomainError, recordEvent, type Actor } from '../domain/core.ts';

const BATCH = 1000;
const DELETE_TRIGGER = 'event_immutable_delete';
// Current domain behavior still consumes selected historical events: connection reuse and role
// inference, agent slug ownership, and task creator/closure. Retain those durable facts until
// they have their own independently migrated representation.
const PRUNABLE = `connection_id IS NULL AND agent IS NULL
  AND entity_type NOT IN ('agent','connection')
  AND NOT (entity_type = 'task' AND action IN ('task.created','task.closed'))`;

/** Archive a prefix of eligible audit rows while the service is stopped. Ordinary SQL remains append-only. */
export function archiveOldAuditEvents(db: DB, actor: Actor, keepRows: number, archivePath: string) {
  if (actor.kind !== 'owner' || !Number.isSafeInteger(keepRows) || keepRows < 1 || !archivePath) {
    throw new DomainError('invalid', 'Audit retention requires an owner, at least one retained row, and a new archive path');
  }
  return tx(db, () => {
    const count = get<{ n: number }>(db, `SELECT count(*) AS n FROM event WHERE member_id = ? AND (${PRUNABLE})`, actor.memberId)!.n;
    const excess = count - keepRows;
    if (excess <= 0) return { archived: 0, remaining: count, more: false };

    // Pending webhook payloads refer to audit IDs. Never prune a prefix that crosses those references.
    const oldestPending = get<{ id: number | null }>(db, `
      SELECT min(json_extract(sig.value, '$.id')) AS id
      FROM webhook_delivery d, json_each(d.events) sig
      WHERE d.member_id = ? AND d.status = 'pending' AND json_extract(sig.value, '$.id') > 0
    `, actor.memberId)?.id;
    const rows = all<{ id: number; [key: string]: unknown }>(
      db, `SELECT * FROM event WHERE member_id = ? AND id < ? AND (${PRUNABLE}) ORDER BY id LIMIT ?`,
      actor.memberId, oldestPending ?? Number.MAX_SAFE_INTEGER, Math.min(excess + 1, BATCH),
    );
    if (rows.length < 2) {
      // Archiving one and adding a receipt cannot reduce the live count; wait for delivery.
      return { archived: 0, remaining: count, more: true };
    }
    const archivedThrough = rows.at(-1)!.id;
    const trigger = get<{ sql: string }>(db, "SELECT sql FROM sqlite_master WHERE type = 'trigger' AND name = ?", DELETE_TRIGGER);
    if (!trigger?.sql) throw new Error('Audit delete guard missing; refusing to archive');

    // Preserve every deleted row, including legacy payloads. Exclusive create refuses accidental
    // overwrite; file and directory are durable before DELETE. A failed transaction may leave an
    // extra archive safely; its rows are still in the live DB.
    const fd = fs.openSync(archivePath, 'wx', 0o600);
    try {
      fs.writeFileSync(fd, JSON.stringify({ format: 'workspace-audit-jsonl-v1', member_id: actor.memberId, archived_through: archivedThrough }) + '\n');
      for (const row of rows) fs.writeFileSync(fd, JSON.stringify(row) + '\n');
      fs.fsyncSync(fd);
    } finally {
      fs.closeSync(fd);
    }
    const dir = fs.openSync(path.dirname(archivePath), 'r');
    try { fs.fsyncSync(dir); } finally { fs.closeSync(dir); }

    db.exec('DROP TRIGGER event_immutable_delete');
    const result = run(db, `DELETE FROM event WHERE member_id = ? AND id <= ? AND (${PRUNABLE})`, actor.memberId, archivedThrough);
    db.exec(trigger.sql);
    if (Number(result.changes) !== rows.length) throw new Error('Archived event count changed; refusing to prune');
    run(db, 'UPDATE member SET event_pruned_through = max(event_pruned_through, ?) WHERE id = ?', archivedThrough, actor.memberId);
    recordEvent(db, actor, 'audit', null, 'audit.archived', 'Audit prefix exported and pruned', {
      before: { rows: count }, after: { rows: count - rows.length + 1, archived_rows: rows.length, archived_through: archivedThrough }, irreversible: true,
    });
    const remaining = count - rows.length + 1;
    return { archived: rows.length, remaining, more: remaining > keepRows };
  });
}
