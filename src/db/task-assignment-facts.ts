import type { DatabaseSync } from 'node:sqlite';

/**
 * Fills the facts migration 46 added to tasks from the log, for tasks that do not have them yet:
 *
 * - assigned_at: when the task's current assignment began: its latest `task.assigned` event or change of addressee
 *   or work type (0.23.0 logged a new addressee alone only as a `task.updated` change of `agent_id`), else its creation.
 *   0.23.0 wrote each `task.assigned` right after the creation or change that made it, in the same save, a moment
 *   later; the assignment begins at that entry, as it does live, so a signal for the change itself counts
 *   (recordSignal starts there). Only the entry written just before counts: when the owner archived old log entries
 *   and took that one with them, an older entry of the task must not move the start back, so the `task.assigned`
 *   keeps its own time. When the owner archived the task's later changes altogether, the assignment is taken to begin
 *   at the latest moment it can have (see below), so an older delivery or read never counts for it.
 *   Delivery, reads and the "not taken in time" flag are counted from this moment, not from older events of the
 *   same agent.
 * - closed_at, closed_by: for a done or cancelled task, when it was closed and by whom ('owner', an agent's slug,
 *   'agent' for an agent that named none, 'system'), from the latest change that set its status. Left empty when
 *   the log no longer has that change.
 *
 * A log entry whose data is not valid JSON is passed over rather than stopping the upgrade.
 *
 * Also drops task telemetry recorded before the current assignment, so an older delivery or read does not show
 * as one for the present assignee. Used by migration 46 and by import of exports that omit these columns.
 * When `memberId` is set, only that workspace is filled; otherwise every member. Facts already set are kept.
 */
export function backfillTaskAssignmentFacts(db: DatabaseSync, memberId?: string): void {
  const scope = memberId ? 'AND task.member_id = ?' : '';
  const args = memberId ? [memberId] : [];
  const unfilled = JSON.stringify((db.prepare(
    `SELECT id FROM task WHERE assigned_at IS NULL AND (agent_id IS NOT NULL OR role_id IS NOT NULL) ${scope}`,
  ).all(...args) as { id: string }[]).map((r) => r.id));
  db.prepare(
    `UPDATE task SET assigned_at = coalesce(
       (SELECT CASE WHEN e.action = 'task.assigned' THEN coalesce(
           (SELECT p.at FROM event p
             WHERE p.id = e.id - 1 AND p.entity_type = 'task' AND p.entity_id = e.entity_id
               AND (p.action = 'task.created' OR (p.action = 'task.updated' AND CASE WHEN json_valid(p.data)
                 THEN json_type(p.data, '$.changes.agent_id') IS NOT NULL OR json_type(p.data, '$.changes.role_id') IS NOT NULL END))),
           e.at) ELSE e.at END
         FROM event e
         WHERE e.member_id = task.member_id AND e.entity_type = 'task' AND e.entity_id = task.id
           AND (e.action = 'task.assigned'
             OR (e.action = 'task.updated' AND CASE WHEN json_valid(e.data)
               THEN json_type(e.data, '$.changes.agent_id') IS NOT NULL OR json_type(e.data, '$.changes.role_id') IS NOT NULL END))
         ORDER BY e.id DESC LIMIT 1),
       created_at)
     WHERE assigned_at IS NULL AND (agent_id IS NOT NULL OR role_id IS NOT NULL) ${scope}`,
  ).run(...args);
  // The owner may have archived old log entries (audit-prune) before the upgrade, and with them a later change of
  // addressee or work type. When the task's latest kept start entry is inside the archived range and the task was
  // changed after it, the assignment may have begun at any moment up to the archiving, so it is taken to begin at
  // the latest moment it can have: the task's last change, or the first entry kept after the archived range (the
  // archive receipt), whichever is earlier. A delivery or read before then is not counted; one after it is.
  db.prepare(
    `UPDATE task SET assigned_at = max(assigned_at, min(updated_at, coalesce(
       (SELECT k.at FROM event k WHERE k.member_id = task.member_id
          AND k.id > (SELECT m.event_pruned_through FROM member m WHERE m.id = task.member_id) ORDER BY k.id LIMIT 1),
       updated_at)))
     WHERE id IN (SELECT value FROM json_each(?)) AND updated_at > assigned_at
       AND coalesce((SELECT e.id FROM event e
         WHERE e.member_id = task.member_id AND e.entity_type = 'task' AND e.entity_id = task.id
           AND (e.action IN ('task.created', 'task.assigned')
             OR (e.action = 'task.updated' AND CASE WHEN json_valid(e.data)
               THEN json_type(e.data, '$.changes.agent_id') IS NOT NULL OR json_type(e.data, '$.changes.role_id') IS NOT NULL END))
         ORDER BY e.id DESC LIMIT 1), 0)
         <= (SELECT m.event_pruned_through FROM member m WHERE m.id = task.member_id)
       AND (SELECT m.event_pruned_through FROM member m WHERE m.id = task.member_id) > 0`,
  ).run(unfilled);
  const closers = db.prepare(
    `SELECT task.id AS id,
       (SELECT e.id FROM event e
         WHERE e.member_id = task.member_id AND e.entity_type = 'task' AND e.entity_id = task.id
           AND CASE WHEN json_valid(e.data) THEN
             (e.action = 'task.updated' AND json_extract(e.data, '$.changes.status.to') IN ('done','cancelled'))
             OR (e.action = 'task.created' AND json_extract(e.data, '$.status') IN ('done','cancelled')) END
         ORDER BY e.id DESC LIMIT 1) AS event_id
     FROM task WHERE status IN ('done','cancelled') AND closed_at IS NULL ${scope}`,
  ).all(...args) as { id: string; event_id: number | null }[];
  // The log keeps the short name an agent had then; a renamed agent is recorded under its present one, as a
  // rename after the upgrade moves its closings too (renamed short names stay with their agent, #457).
  const eventOf = db.prepare(
    `SELECT e.at, e.actor_kind, coalesce(
       (SELECT x.slug FROM agent_slug_alias al JOIN agent x ON x.id = al.agent_id WHERE al.member_id = e.member_id AND al.slug = e.agent),
       e.agent) AS agent
     FROM event e WHERE e.id = ?`,
  );
  const setClosed = db.prepare('UPDATE task SET closed_at = ?, closed_by = ? WHERE id = ?');
  for (const c of closers) {
    if (c.event_id == null) continue;
    const e = eventOf.get(c.event_id) as { at: string; actor_kind: string; agent: string | null } | undefined;
    if (!e) continue;
    setClosed.run(e.at, closedByOf(e.actor_kind, e.agent), c.id);
  }
  db.prepare(
    `DELETE FROM task_trace WHERE rowid IN (
       SELECT tr.rowid FROM task_trace tr JOIN task ON task.id = tr.task_id
       WHERE task.assigned_at IS NOT NULL AND tr.last_at < task.assigned_at ${scope})`,
  ).run(...args);
  // A row that also saw use after the assignment keeps only its latest moment, which is known to be in it.
  db.prepare(
    `UPDATE task_trace SET first_at = last_at, count = 1 WHERE rowid IN (
       SELECT tr.rowid FROM task_trace tr JOIN task ON task.id = tr.task_id
       WHERE task.assigned_at IS NOT NULL AND tr.first_at < task.assigned_at ${scope})`,
  ).run(...args);
}

/** Words closed_by keeps for closers that are not a named agent; agents may not take them as slugs (#565). */
export const RESERVED_AGENT_SLUGS: ReadonlySet<string> = new Set(['owner', 'system', 'agent']);

/**
 * Who closed a task, as the board shows it: the owner, an agent's slug, an unnamed agent, or the server itself.
 * An agent from before those words were reserved that still has one as its slug is recorded as an unnamed agent,
 * so it is never shown as the owner or the server.
 */
export function closedByOf(kind: string, agent: string | null | undefined): string {
  if (kind === 'owner') return 'owner';
  if (kind === 'system') return 'system';
  return agent && !RESERVED_AGENT_SLUGS.has(agent) ? agent : 'agent';
}
