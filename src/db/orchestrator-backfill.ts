import type { DatabaseSync } from 'node:sqlite';
import type { MigrationLog } from './schema.ts';

/**
 * Frozen backfill for migration 44 (the agent-and-work-type model). Never change it once released.
 *
 * - The orchestrator: in each workspace where exactly one active agent on a live platform holds an active
 *   role marked "may edit any item" as 0.23.0 counted it (its own list within the platform's confirmed list,
 *   exclusive bindings respected), that agent becomes the orchestrator. With none or several, nobody is
 *   marked and the owner ticks the box on the dashboard; the log says which case it was.
 * - An agent's last contact: the latest log entry written under its name, or the latest poll or push it made.
 * - Delivery traces: every webhook delivery already marked delivered (or given up) becomes a trace on the
 *   tasks its events concern, so tasks created before the upgrade show whether their signal arrived.
 */
export function backfillAgentModel(db: DatabaseSync): MigrationLog[] {
  const logs: MigrationLog[] = [];
  const members = db.prepare('SELECT id FROM member').all() as { id: string }[];
  for (const { id: memberId } of members) {
    // An agent counts only when 0.23.0 would have let it act with that role: the role is on its own list and on its
    // platform's confirmed list, and a role bound to one agent counts only for that agent on a confirmed
    // single-agent platform. A role a coordinator added to the agent alone, never confirmed by the owner, does not.
    const candidates = db.prepare(`
      SELECT DISTINCT a.id, a.slug FROM agent a
      JOIN connection c ON c.client_id = a.client_id
      JOIN agent_role ar ON ar.agent_id = a.id
      JOIN role r ON r.id = ar.role_id
      JOIN connection_role cr ON cr.client_id = a.client_id AND cr.role_id = ar.role_id
      LEFT JOIN role_binding b ON b.role_id = r.id
      WHERE a.member_id = ? AND a.archived_at IS NULL AND c.revoked_at IS NULL AND c.merged_into_client_id IS NULL
        AND c.roles_confirmed_at IS NOT NULL AND r.archived_at IS NULL AND r.edit_any = 1
        AND (b.agent_id IS NULL OR (b.agent_id = a.id AND c.sole_agent = 1
          AND NOT EXISTS (SELECT 1 FROM agent other WHERE other.client_id = c.client_id AND other.id <> a.id AND other.archived_at IS NULL)))
      ORDER BY a.slug`).all(memberId) as { id: string; slug: string }[];
    if (candidates.length === 1) {
      db.prepare('UPDATE agent SET orchestrator = 1 WHERE id = ?').run(candidates[0]!.id);
      logs.push({ msg: 'orchestrator set from the agent holding the edit-any role', fields: { member: memberId, agent: candidates[0]!.slug } });
    } else if (candidates.length > 1) {
      logs.push({ msg: 'orchestrator not set: several agents hold an edit-any role; the owner ticks one on the dashboard', fields: { member: memberId, agents: candidates.map((c) => c.slug) } });
    } else {
      logs.push({ msg: 'orchestrator not set: no active agent on a live platform holds a confirmed edit-any role; the owner ticks one on the dashboard', fields: { member: memberId } });
    }
  }

  db.exec(`
UPDATE agent SET last_contact_at = (
  SELECT max(at) FROM (
    SELECT max(e.at) AS at FROM event e WHERE e.member_id = agent.member_id AND e.agent = agent.slug
    UNION ALL
    SELECT max(r.last_at) AS at FROM event_reader r WHERE r.agent_id = agent.id
  )
);

INSERT OR IGNORE INTO task_trace (task_id, agent_id, kind, channel, first_at, last_at, count)
WITH per_task AS (
  -- One row per delivery and task (count is how many deliveries, not events; nothing reads it). As the live
  -- dispatcher judges each event (recordSignal): only an event of the task's current assignment counts, from its
  -- creation or latest change of addressee or work type on, and a task addressed to an agent is reached only by that
  -- agent's or its claimer's webhook, never by a role webhook. Migration 46 then drops rows from before assigned_at.
  SELECT DISTINCT d.id, e.entity_id AS task_id, COALESCE(w.agent_id, '') AS agent_id, d.status, d.attempts,
    CASE WHEN s.webhook_id IS NULL THEN 'webhook' ELSE 'events_webhook' END AS channel,
    COALESCE(d.delivered_at, d.created_at) AS at
  FROM webhook_delivery d
  JOIN webhook w ON w.id = d.webhook_id
  LEFT JOIN event_subscription s ON s.webhook_id = w.id
  JOIN json_each(d.events) j
  JOIN event e ON e.id = json_extract(j.value, '$.id')
  JOIN task t ON t.id = e.entity_id
  WHERE d.status IN ('delivered', 'failed') AND e.entity_type = 'task'
    AND e.id >= COALESCE((SELECT max(b.id) FROM event b WHERE b.entity_type = 'task' AND b.entity_id = t.id
      AND (b.action = 'task.created' OR (b.action = 'task.updated' AND CASE WHEN json_valid(b.data)
        THEN json_type(b.data, '$.changes.agent_id') IS NOT NULL OR json_type(b.data, '$.changes.role_id') IS NOT NULL END))), 0)
    AND (t.agent_id IS NULL OR w.agent_id = t.agent_id
      OR w.agent_id = (SELECT a.id FROM agent a WHERE a.member_id = t.member_id AND a.slug = t.claimed_agent))
), traced AS (
  -- The live dispatcher records each failed attempt and the one successful attempt.
  SELECT task_id, agent_id, 'delivered' AS kind, channel, at, 1 AS n FROM per_task WHERE status = 'delivered'
  UNION ALL
  SELECT task_id, agent_id, 'failed', channel, at,
    CASE WHEN status = 'delivered' THEN attempts - 1 ELSE max(attempts, 1) END
  FROM per_task WHERE status = 'failed' OR attempts > 1
)
SELECT task_id, agent_id, kind, channel, min(at), max(at), sum(n)
FROM traced
GROUP BY task_id, agent_id, kind, channel;
`);
  return logs;
}
