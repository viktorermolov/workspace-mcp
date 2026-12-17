import type { DatabaseSync } from 'node:sqlite';

/**
 * Frozen backfill for migration 46: delivery traces for tasks created before the upgrade. Never change it once released.
 *
 * Every webhook delivery already marked delivered (or given up) becomes a trace on the tasks its events concern, so
 * those tasks show whether their signal arrived. It runs once `assigned_at` is filled, and judges each event as the
 * live dispatcher does (recordSignal):
 *
 * - only an event of the task's current assignment counts. The assignment starts at the task's latest kept creation
 *   or change of addressee or work type, when that entry is not older than `assigned_at`; otherwise (the owner
 *   archived the entry that began it) at the first kept entry about the task written at or after `assigned_at`, or,
 *   with none, past every entry in the log. This is `assignmentStartId` in src/domain/tracking.ts, copied here so a
 *   later change there does not change what this migration did. An event from before it says nothing about the
 *   present assignment, however late its delivery settled;
 * - a task addressed to an agent is reached only by that agent's or its claimer's webhook, never by a role webhook.
 *
 * One row per (task, agent, kind, channel): count is how many deliveries, not events (nothing reads it); a delivery
 * that took several attempts adds one failure per failed attempt, as the live dispatcher records them. A delivery
 * cancelled without being tried (unsubscribed, subscription disabled or expired, agent gone) adds nothing, as live; its
 * attempts before the cancellation still count as failures. A delivery is
 * stamped when it settled (or, given up, when it was made), but never before the latest of its events about the task:
 * pending deliveries took in later events, and their attempts were made after those events, so a delivery made
 * before the current assignment began and carrying its first event still shows on the board, which counts from then.
 */
export function backfillDeliveryTraces(db: DatabaseSync): void {
  db.exec(`
INSERT OR IGNORE INTO task_trace (task_id, agent_id, kind, channel, first_at, last_at, count)
WITH latest AS (
  SELECT t.id AS task_id, t.member_id, t.agent_id, t.claimed_agent, t.assigned_at,
    (SELECT b.id FROM event b WHERE b.entity_type = 'task' AND b.entity_id = t.id
       AND (b.action = 'task.created' OR (b.action = 'task.updated' AND CASE WHEN json_valid(b.data)
         THEN json_type(b.data, '$.changes.agent_id') IS NOT NULL OR json_type(b.data, '$.changes.role_id') IS NOT NULL END))
     ORDER BY b.id DESC LIMIT 1) AS start_entry
  FROM task t
  WHERE t.id IN (SELECT e.entity_id FROM webhook_delivery d JOIN json_each(d.events) j
    JOIN event e ON e.id = json_extract(j.value, '$.id') WHERE d.status IN ('delivered', 'failed') AND e.entity_type = 'task')
), bound AS (
  SELECT l.task_id, l.member_id, l.agent_id, l.claimed_agent, CASE
    WHEN l.start_entry IS NOT NULL AND (l.assigned_at IS NULL OR (SELECT s.at FROM event s WHERE s.id = l.start_entry) >= l.assigned_at)
      THEN l.start_entry
    WHEN l.assigned_at IS NULL THEN 0
    ELSE coalesce(
      (SELECT min(n.id) FROM event n WHERE n.entity_type = 'task' AND n.entity_id = l.task_id AND n.at >= l.assigned_at),
      coalesce((SELECT max(x.id) FROM event x), 0) + 1)
  END AS start_id
  FROM latest l
), per_task AS (
  SELECT d.id, b.task_id, COALESCE(w.agent_id, '') AS agent_id, d.status, d.attempts,
    CASE WHEN s.webhook_id IS NULL THEN 'webhook' ELSE 'events_webhook' END AS channel,
    max(COALESCE(d.delivered_at, d.created_at), max(e.at)) AS at
  FROM webhook_delivery d
  JOIN webhook w ON w.id = d.webhook_id
  LEFT JOIN event_subscription s ON s.webhook_id = w.id
  JOIN json_each(d.events) j
  JOIN event e ON e.id = json_extract(j.value, '$.id')
  JOIN bound b ON b.task_id = e.entity_id
  WHERE d.status IN ('delivered', 'failed') AND e.entity_type = 'task' AND e.id >= b.start_id
    AND (b.agent_id IS NULL OR w.agent_id = b.agent_id
      OR w.agent_id = (SELECT a.id FROM agent a WHERE a.member_id = b.member_id AND a.slug = b.claimed_agent))
  GROUP BY d.id, b.task_id
), traced AS (
  SELECT task_id, agent_id, 'delivered' AS kind, channel, at, 1 AS n FROM per_task WHERE status = 'delivered'
  UNION ALL
  SELECT task_id, agent_id, 'failed', channel, at,
    CASE WHEN status = 'delivered' THEN attempts - 1 ELSE attempts END
  FROM per_task WHERE (status = 'failed' AND attempts > 0) OR attempts > 1
)
SELECT task_id, agent_id, kind, channel, min(at), max(at), sum(n)
FROM traced
GROUP BY task_id, agent_id, kind, channel;
`);
}
