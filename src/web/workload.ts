import { all, type DB } from '../db/db.ts';
import {
  agentBusyStatus,
  agentLoadPct,
  agentWorkloadById,
  enrichAgentWorkload,
  type AgentWorkload,
} from '../domain/agent-load.ts';
import { DEFAULT_AGENT_CAPACITY } from '../domain/agents.ts';

export type Workload = { open: number; in_progress: number };
export type { AgentWorkload };
export { agentBusyStatus, agentLoadPct, enrichAgentWorkload, DEFAULT_AGENT_CAPACITY };

type CountRow = Workload & { id: string };

/** Counts are exact and independent of the paged task previews shown on detail screens. */
export function ownerWorkload(db: DB, memberId: string) {
  const roles = all<CountRow>(db, `
    SELECT role_id AS id, count(*) FILTER (WHERE status = 'open') AS open,
      count(*) FILTER (WHERE status = 'in_progress') AS in_progress
    FROM task WHERE member_id = ? AND role_id IS NOT NULL AND archived_at IS NULL
      AND status IN ('open', 'in_progress') GROUP BY role_id`, memberId);
  const byId = (rows: CountRow[]) => Object.fromEntries(rows.map(({ id, open, in_progress }) => [id, { open, in_progress }]));
  return { roles: byId(roles), agents: agentWorkloadById(db, memberId) };
}
