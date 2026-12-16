import { all, get, type DB } from '../db/db.ts';
import { reviewCounts } from '../domain/reviews.ts';
import { openAgentRequestSql } from '../domain/tasks.ts';
import { notPersonalProjectSql, notInPersonalProjectSql } from './personal.ts';

const PREVIEW_LIMIT = 8;
/** An enabled routine is overdue when its next run is this many minutes past (#556). */
export const OVERDUE_GRACE_MINUTES = 10;
type TaskStatus = 'open' | 'in_progress' | 'blocked' | 'in_review' | 'done' | 'cancelled';

/**
 * Shared exact counts. Counts are not derived from the paginated preview lists. `workOnly` applies the
 * dashboard's Personal scope rule (redesign spec 3, #442): task statuses, the open-task total, open agent
 * requests and projects leave out personal projects and their tasks. MCP `summary` reads them unfiltered.
 */
export function overviewCounts(db: DB, memberId: string, { workOnly = false }: { workOnly?: boolean } = {}) {
  const workTask = workOnly ? ` AND ${notInPersonalProjectSql('t')}` : '';
  const workProject = workOnly ? ` AND ${notPersonalProjectSql('p')}` : '';
  const workRoutine = workOnly ? ` AND ${notInPersonalProjectSql('r')}` : '';
  const statuses: Record<TaskStatus, number> = { open: 0, in_progress: 0, blocked: 0, in_review: 0, done: 0, cancelled: 0 };
  for (const { status, total } of all<{ status: TaskStatus; total: number }>(
    db, `SELECT t.status, count(*) AS total FROM task t WHERE t.member_id = ? AND t.archived_at IS NULL${workTask} GROUP BY t.status`, memberId,
  )) statuses[status] = total;

  const projectTotal = get<{ total: number }>(db, `SELECT count(*) AS total FROM project p WHERE p.member_id = ? AND p.archived_at IS NULL${workProject}`, memberId)!.total;
  const roleTotal = get<{ total: number }>(db, 'SELECT count(*) AS total FROM role WHERE member_id = ? AND archived_at IS NULL', memberId)!.total;
  const agentTotal = get<{ total: number }>(db, 'SELECT count(*) AS total FROM agent WHERE member_id = ? AND archived_at IS NULL', memberId)!.total;
  const projects = all<{ id: string; name: string; open: number; done: number }>(db, `
    SELECT p.id, p.name,
           (SELECT count(*) FROM task t WHERE t.member_id = p.member_id AND t.project_id = p.id
            AND t.archived_at IS NULL AND t.status IN ('open','in_progress','blocked','in_review')) AS open,
           (SELECT count(*) FROM task t WHERE t.member_id = p.member_id AND t.project_id = p.id
            AND t.archived_at IS NULL AND t.status = 'done') AS done
    FROM project p WHERE p.member_id = ? AND p.archived_at IS NULL${workProject}
    ORDER BY p.name COLLATE NOCASE, p.id LIMIT ?`, memberId, PREVIEW_LIMIT);

  const routines = { enabled: 0, paused: 0 };
  for (const { status, total } of all<{ status: keyof typeof routines; total: number }>(
    db, `SELECT r.status, count(*) AS total FROM routine r WHERE r.member_id = ? AND r.archived_at IS NULL${workRoutine} GROUP BY r.status`, memberId,
  )) routines[status] = total;
  const errors = get<{ total: number }>(
    db,
    `SELECT count(*) AS total FROM routine r WHERE r.member_id = ? AND r.archived_at IS NULL AND r.last_run_status = 'failed'${workRoutine}`,
    memberId,
  )!.total;
  const upcoming = get<{ total: number }>(
    db,
    `SELECT count(*) AS total FROM routine r
      WHERE r.member_id = ? AND r.archived_at IS NULL AND r.status = 'enabled'
        AND r.next_run_at IS NOT NULL AND julianday(r.next_run_at) >= julianday('now')${workRoutine}`,
    memberId,
  )!.total;
  // Enabled routines whose next run is more than OVERDUE_GRACE_MINUTES in the past: they stopped reporting (#556).
  const overdueSql = `r.member_id = ? AND r.archived_at IS NULL AND r.status = 'enabled'
        AND r.next_run_at IS NOT NULL AND julianday(r.next_run_at) < julianday('now', '-${OVERDUE_GRACE_MINUTES} minutes')${workRoutine}`;
  const overdue = get<{ total: number }>(db, `SELECT count(*) AS total FROM routine r WHERE ${overdueSql}`, memberId)!.total;
  const overdueRuns = all<{ id: string; name: string; next_run_at: string }>(db,
    `SELECT r.id, r.name, r.next_run_at FROM routine r WHERE ${overdueSql} ORDER BY julianday(r.next_run_at) ASC, r.id LIMIT ?`,
    memberId, PREVIEW_LIMIT);
  const recentRuns = all<{ id: string; name: string; last_run_at: string; last_run_status: string | null }>(db, `
    SELECT r.id, r.name, r.last_run_at, r.last_run_status FROM routine r WHERE r.member_id = ? AND r.archived_at IS NULL AND r.last_run_at IS NOT NULL${workRoutine}
    ORDER BY julianday(r.last_run_at) DESC, r.id LIMIT ?`, memberId, PREVIEW_LIMIT);
  const upcomingRuns = all<{ id: string; name: string; next_run_at: string }>(db, `
    SELECT r.id, r.name, r.next_run_at FROM routine r
     WHERE r.member_id = ? AND r.archived_at IS NULL AND r.status = 'enabled'
       AND r.next_run_at IS NOT NULL AND julianday(r.next_run_at) >= julianday('now')${workRoutine}
     ORDER BY julianday(r.next_run_at) ASC, r.id LIMIT ?`, memberId, PREVIEW_LIMIT);
  // Failing routines (last run failed), most recent failure first, for Home's Routines card (redesign spec 3.1, #448);
  // `errors` is their exact count.
  const failingRuns = all<{ id: string; name: string; last_run_at: string | null }>(db, `
    SELECT r.id, r.name, r.last_run_at FROM routine r
     WHERE r.member_id = ? AND r.archived_at IS NULL AND r.last_run_status = 'failed'${workRoutine}
     ORDER BY julianday(r.last_run_at) DESC, r.id LIMIT ?`, memberId, PREVIEW_LIMIT);

  // Requests between agents (spec 3.7, #446) that are not done or cancelled.
  const agentRequests = get<{ total: number }>(db, `
    SELECT count(*) AS total FROM task t WHERE t.member_id = ? AND ${openAgentRequestSql('t')}${workTask}`, memberId)!.total;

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
    routines: { ...routines, errors, upcoming, overdue, overdue_runs: overdueRuns, recent_runs: recentRuns, upcoming_runs: upcomingRuns, failing_runs: failingRuns },
    agent_requests: { open: agentRequests },
    reviews: { open: reviews.open, answered: reviews.answered },
  };
}

/**
 * Owner attention remains separate from shared counts. Tasks, projects and routines follow the Personal scope
 * rule (#442, #514): the Routines page lists work routines only, so its counts and Home's routine rows match it.
 * `routines.work_errors` (the Home "Failing routines" tile) equals `routines.errors` and stays for older clients.
 */
export function workspaceOverview(db: DB, memberId: string) {
  const { reviews, ...overview } = overviewCounts(db, memberId, { workOnly: true });
  const workErrors = get<{ total: number }>(db, `
    SELECT count(*) AS total FROM routine r WHERE r.member_id = ? AND r.archived_at IS NULL AND r.last_run_status = 'failed'
      AND ${notInPersonalProjectSql('r')}`, memberId)!.total;
  const changes = get<{ total: number }>(db, `
    SELECT count(*) AS total FROM event e JOIN member m ON m.id = e.member_id
    WHERE m.id = ? AND e.id > m.last_review_event_id AND e.actor_kind <> 'owner'`, memberId)!.total;

  return { ...overview, routines: { ...overview.routines, work_errors: workErrors }, attention: { reviews: reviews.open + reviews.answered, changes } };
}
