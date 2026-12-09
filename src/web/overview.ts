import { all, get, type DB } from '../db/db.ts';
import { reviewCounts } from '../domain/reviews.ts';
import { agentRequestSql } from '../domain/tasks.ts';

const PREVIEW_LIMIT = 8;
type TaskStatus = 'open' | 'in_progress' | 'blocked' | 'in_review' | 'done' | 'cancelled';

/** Shared exact counts. Counts are not derived from the paginated preview lists. */
export function overviewCounts(db: DB, memberId: string) {
  const statuses: Record<TaskStatus, number> = { open: 0, in_progress: 0, blocked: 0, in_review: 0, done: 0, cancelled: 0 };
  for (const { status, total } of all<{ status: TaskStatus; total: number }>(
    db, 'SELECT status, count(*) AS total FROM task WHERE member_id = ? AND archived_at IS NULL GROUP BY status', memberId,
  )) statuses[status] = total;

  const projectTotal = get<{ total: number }>(db, 'SELECT count(*) AS total FROM project WHERE member_id = ? AND archived_at IS NULL', memberId)!.total;
  const roleTotal = get<{ total: number }>(db, 'SELECT count(*) AS total FROM role WHERE member_id = ? AND archived_at IS NULL', memberId)!.total;
  const agentTotal = get<{ total: number }>(db, 'SELECT count(*) AS total FROM agent WHERE member_id = ? AND archived_at IS NULL', memberId)!.total;
  const projects = all<{ id: string; name: string; open: number; done: number }>(db, `
    SELECT p.id, p.name,
           (SELECT count(*) FROM task t WHERE t.member_id = p.member_id AND t.project_id = p.id
            AND t.archived_at IS NULL AND t.status IN ('open','in_progress','blocked','in_review')) AS open,
           (SELECT count(*) FROM task t WHERE t.member_id = p.member_id AND t.project_id = p.id
            AND t.archived_at IS NULL AND t.status = 'done') AS done
    FROM project p WHERE p.member_id = ? AND p.archived_at IS NULL
    ORDER BY p.name COLLATE NOCASE, p.id LIMIT ?`, memberId, PREVIEW_LIMIT);

  const routines = { enabled: 0, paused: 0 };
  for (const { status, total } of all<{ status: keyof typeof routines; total: number }>(
    db, 'SELECT status, count(*) AS total FROM routine WHERE member_id = ? AND archived_at IS NULL GROUP BY status', memberId,
  )) routines[status] = total;
  const errors = get<{ total: number }>(
    db,
    `SELECT count(*) AS total FROM routine WHERE member_id = ? AND archived_at IS NULL AND last_run_status = 'failed'`,
    memberId,
  )!.total;
  const upcoming = get<{ total: number }>(
    db,
    `SELECT count(*) AS total FROM routine
      WHERE member_id = ? AND archived_at IS NULL AND status = 'enabled'
        AND next_run_at IS NOT NULL AND julianday(next_run_at) >= julianday('now')`,
    memberId,
  )!.total;
  const recentRuns = all<{ id: string; name: string; last_run_at: string; last_run_status: string | null }>(db, `
    SELECT id, name, last_run_at, last_run_status FROM routine WHERE member_id = ? AND archived_at IS NULL AND last_run_at IS NOT NULL
    ORDER BY julianday(last_run_at) DESC, id LIMIT ?`, memberId, PREVIEW_LIMIT);
  const upcomingRuns = all<{ id: string; name: string; next_run_at: string }>(db, `
    SELECT id, name, next_run_at FROM routine
     WHERE member_id = ? AND archived_at IS NULL AND status = 'enabled'
       AND next_run_at IS NOT NULL AND julianday(next_run_at) >= julianday('now')
     ORDER BY julianday(next_run_at) ASC, id LIMIT ?`, memberId, PREVIEW_LIMIT);
  // Failing routines (last run failed), most recent failure first, for Home's Routines card (redesign spec 3.1, #448);
  // `errors` is their exact count.
  const failingRuns = all<{ id: string; name: string; last_run_at: string | null }>(db, `
    SELECT id, name, last_run_at FROM routine
     WHERE member_id = ? AND archived_at IS NULL AND last_run_status = 'failed'
     ORDER BY julianday(last_run_at) DESC, id LIMIT ?`, memberId, PREVIEW_LIMIT);

  // Requests between agents (spec 3.7, #446) that are not done or cancelled.
  const agentRequests = get<{ total: number }>(db, `
    SELECT count(*) AS total FROM task t
    WHERE t.member_id = ? AND t.archived_at IS NULL AND t.status NOT IN ('done','cancelled') AND ${agentRequestSql('t')}`, memberId)!.total;

  const reviews = reviewCounts(db, memberId);
  return {
    totals: {
      projects: projectTotal, roles: roleTotal, agents: agentTotal,
      // "Open" means not done and not cancelled, as the Tasks list's default "Open" filter (redesign spec 3, #448).
      open_tasks: statuses.open + statuses.in_progress + statuses.blocked + statuses.in_review,
      routines: routines.enabled + routines.paused,
    },
    statuses,
    projects,
    routines: { ...routines, errors, upcoming, recent_runs: recentRuns, upcoming_runs: upcomingRuns, failing_runs: failingRuns },
    agent_requests: { open: agentRequests },
    reviews: { open: reviews.open, answered: reviews.answered },
  };
}

/** Owner attention remains separate from shared counts. */
export function workspaceOverview(db: DB, memberId: string) {
  const { reviews, ...overview } = overviewCounts(db, memberId);
  const changes = get<{ total: number }>(db, `
    SELECT count(*) AS total FROM event e JOIN member m ON m.id = e.member_id
    WHERE m.id = ? AND e.id > m.last_review_event_id AND e.actor_kind <> 'owner'`, memberId)!.total;

  return { ...overview, attention: { reviews: reviews.open + reviews.answered, changes } };
}
