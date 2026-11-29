import { all, type DB } from '../db/db.ts';

type Workload = { open: number; in_progress: number };
type CountRow = Workload & { id: string };

/** Counts are exact and independent of the paged task previews shown on detail screens. */
export function ownerWorkload(db: DB, memberId: string) {
  const roles = all<CountRow>(db, `
    SELECT role_id AS id, count(*) FILTER (WHERE status = 'open') AS open,
      count(*) FILTER (WHERE status = 'in_progress') AS in_progress
    FROM task WHERE member_id = ? AND role_id IS NOT NULL AND archived_at IS NULL
      AND status IN ('open', 'in_progress') GROUP BY role_id`, memberId);
  // Open work belongs to its addressee, not to every agent that may take the role.
  // For work in progress use the recorded claimant when named, otherwise the addressee.
  const agents = all<CountRow>(db, `
    WITH assigned AS (
      SELECT CASE WHEN t.status = 'in_progress' AND t.claimed_agent IS NOT NULL
        THEN claimant.id ELSE t.agent_id END AS id, t.status
      FROM task t LEFT JOIN agent claimant
        ON claimant.member_id = t.member_id AND claimant.slug = t.claimed_agent
      WHERE t.member_id = ? AND t.archived_at IS NULL AND t.status IN ('open', 'in_progress')
    )
    SELECT id, count(*) FILTER (WHERE status = 'open') AS open,
      count(*) FILTER (WHERE status = 'in_progress') AS in_progress
    FROM assigned WHERE id IS NOT NULL GROUP BY id`, memberId);
  const byId = (rows: CountRow[]) => Object.fromEntries(rows.map(({ id, open, in_progress }) => [id, { open, in_progress }]));
  return { roles: byId(roles), agents: byId(agents) };
}
