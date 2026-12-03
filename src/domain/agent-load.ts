import { all, type DB } from '../db/db.ts';

export type AgentBusyStatus = 'active' | 'partially_busy';
export type AgentWorkload = {
  open: number;
  in_progress: number;
  capacity: number;
  status: AgentBusyStatus;
  load_pct: number;
};

export function agentBusyStatus(inProgress: number): AgentBusyStatus {
  return inProgress > 0 ? 'partially_busy' : 'active';
}

export function agentLoadPct(inProgress: number, capacity: number): number {
  return Math.round((inProgress / capacity) * 100);
}

export function enrichAgentWorkload(open: number, inProgress: number, capacity: number): AgentWorkload {
  return {
    open,
    in_progress: inProgress,
    capacity,
    status: agentBusyStatus(inProgress),
    load_pct: agentLoadPct(inProgress, capacity),
  };
}

/**
 * Exact open / in-progress ownership for every agent of the member, plus capacity-derived
 * status and load % (#295). Open work follows the addressee; in-progress follows the
 * recorded claimant, or the addressee when none is recorded.
 */
export function agentWorkloadById(db: DB, memberId: string): Record<string, AgentWorkload> {
  const counts = Object.fromEntries(
    all<{ id: string; open: number; in_progress: number }>(db, `
      WITH assigned AS (
        SELECT CASE WHEN t.status = 'in_progress' AND t.claimed_agent IS NOT NULL
          THEN claimant.id ELSE t.agent_id END AS id, t.status
        FROM task t LEFT JOIN agent claimant
          ON claimant.member_id = t.member_id AND claimant.slug = t.claimed_agent
        WHERE t.member_id = ? AND t.archived_at IS NULL AND t.status IN ('open', 'in_progress')
      )
      SELECT id, count(*) FILTER (WHERE status = 'open') AS open,
        count(*) FILTER (WHERE status = 'in_progress') AS in_progress
      FROM assigned WHERE id IS NOT NULL GROUP BY id`, memberId).map(({ id, open, in_progress }) => [id, { open, in_progress }]),
  );
  return Object.fromEntries(
    all<{ id: string; capacity: number }>(db, 'SELECT id, capacity FROM agent WHERE member_id = ?', memberId).map(({ id, capacity }) => {
      const c = counts[id] ?? { open: 0, in_progress: 0 };
      return [id, enrichAgentWorkload(c.open, c.in_progress, capacity)];
    }),
  );
}
