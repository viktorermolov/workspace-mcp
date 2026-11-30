import { all, type DB } from '../db/db.ts';

type CurrentTask = { id: string; title: string };
type AgentActivity = { last_activity_at: string | null; current_tasks: CurrentTask[] };
const PREVIEW_LIMIT = 3;

/** Two owner-scoped queries, independent of the number of displayed agents. */
export function ownerAgentActivity(db: DB, memberId: string) {
  const activity = new Map(all<{ agent: string; last_activity_at: string }>(db,
    "SELECT agent, MAX(at) AS last_activity_at FROM event WHERE member_id = ? AND actor_kind = 'agent' AND agent IS NOT NULL GROUP BY agent",
    memberId,
  ).map((row) => [row.agent, row.last_activity_at]));
  const tasks = new Map<string, CurrentTask[]>();
  const rows = all<CurrentTask & { claimed_agent: string }>(db, `
    SELECT id, title, claimed_agent FROM (
      SELECT id, title, claimed_agent,
        ROW_NUMBER() OVER (PARTITION BY claimed_agent ORDER BY updated_at DESC, id) AS position
      FROM task
      WHERE member_id = ? AND archived_at IS NULL AND status = 'in_progress' AND claimed_agent IS NOT NULL
    ) WHERE position <= ? ORDER BY claimed_agent, position`, memberId, PREVIEW_LIMIT);
  for (const { claimed_agent, id, title } of rows) {
    const group = tasks.get(claimed_agent);
    if (group) group.push({ id, title });
    else tasks.set(claimed_agent, [{ id, title }]);
  }
  return (slug: string): AgentActivity => ({
    last_activity_at: activity.get(slug) ?? null,
    current_tasks: tasks.get(slug) ?? [],
  });
}
