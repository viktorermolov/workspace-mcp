import { all, get, type DB } from '../db/db.ts';
import { recordedSlugs, requireAgent } from '../domain/agents.ts';
import { requireProject } from '../domain/entities.ts';
import { openAgentRequests } from './agent-requests.ts';

const PAGE_SIZE = 50;
const OPEN = "t.archived_at IS NULL AND t.status NOT IN ('done','cancelled')";
const ASSIGNED = 't.agent_id = ?';
const TAKEN = 't.claimed_agent = ? AND (t.agent_id IS NULL OR t.agent_id <> ?)';
const PROJECT_DOC = "member_id = ? AND scope_type = 'project' AND scope_id = ? AND archived_at IS NULL";

export function agentPreviewCounts(db: DB, memberId: string, id: string, slug: string) {
  const slugs = recordedSlugs(db, { id, slug });
  return {
    // Open requests between agents this agent asked, and those asked of it (spec 3.8, #444).
    requests: { asked_by: openAgentRequests(db, memberId, { asked_by: slug }), asked_of: openAgentRequests(db, memberId, { asked_of: id }) },
    tasks_for_agent_total: get<{ n: number }>(db, `SELECT count(*) AS n FROM task t WHERE t.member_id = ? AND ${OPEN} AND ${ASSIGNED}`, memberId, id)!.n,
    tasks_claimed_total: get<{ n: number }>(db, `SELECT count(*) AS n FROM task t WHERE t.member_id = ? AND ${OPEN} AND ${TAKEN}`, memberId, slug, id)!.n,
    // The log keeps an agent's former short names (#457).
    recent_total: get<{ n: number }>(db, `SELECT count(*) AS n FROM event WHERE member_id = ? AND agent IN (${slugs.map(() => '?').join(',')})`, memberId, ...slugs)!.n,
  };
}

export function projectPreviewCounts(db: DB, memberId: string, id: string) {
  return {
    open_tasks_total: get<{ n: number }>(db, `SELECT count(*) AS n FROM task t WHERE t.member_id = ? AND t.project_id = ? AND ${OPEN}`, memberId, id)!.n,
    documents_total: get<{ n: number }>(db, `SELECT count(*) AS n FROM document WHERE ${PROJECT_DOC}`, memberId, id)!.n,
  };
}

function chunk<T>(rows: T[], offset: number) {
  return { items: rows.slice(0, PAGE_SIZE), previous_offset: offset > 0 ? Math.max(0, offset - PAGE_SIZE) : null, next_offset: rows.length > PAGE_SIZE ? offset + PAGE_SIZE : null };
}

export function projectDocumentPage(db: DB, memberId: string, ref: string, offset: number) {
  const p = requireProject(db, memberId, ref);
  return { name: p.name, ...chunk(all<{ id: string; title: string; kind: string; updated_at: string }>(db,
    `SELECT id, title, kind, updated_at FROM document WHERE ${PROJECT_DOC} ORDER BY updated_at DESC, id DESC LIMIT ? OFFSET ?`, memberId, p.id, PAGE_SIZE + 1, offset), offset) };
}

export function agentTaskPage(db: DB, memberId: string, ref: string, taken: boolean, offset: number) {
  const a = requireAgent(db, memberId, ref);
  return { name: a.name, ...chunk(all<{ id: string; title: string; status: string; role: string | null; project: string | null }>(db,
    `SELECT t.id, t.title, t.status, r.slug AS role, p.slug AS project FROM task t
     LEFT JOIN role r ON r.id = t.role_id LEFT JOIN project p ON p.id = t.project_id
     WHERE t.member_id = ? AND ${OPEN} AND ${taken ? TAKEN : ASSIGNED}
     ORDER BY t.updated_at DESC, t.id DESC LIMIT ? OFFSET ?`, memberId, ...(taken ? [a.slug, a.id] : [a.id]), PAGE_SIZE + 1, offset), offset) };
}

export function agentActivityPage(db: DB, memberId: string, ref: string, offset: number) {
  const a = requireAgent(db, memberId, ref);
  return { name: a.name, ...chunk(all<{ id: number; at: string; claimed_role: string | null; entity_type: string; entity_id: string | null; action: string; summary: string }>(db,
    `SELECT id, at, claimed_role, entity_type, entity_id, action, summary FROM event WHERE member_id = ? AND agent IN (${recordedSlugs(db, a).map(() => '?').join(',')}) ORDER BY id DESC LIMIT ? OFFSET ?`,
    memberId, ...recordedSlugs(db, a), PAGE_SIZE + 1, offset), offset) };
}

/** Open statuses in the order the project page groups them: Blocked, In review, In progress, Open (spec 3.4). */
const OPEN_GROUP_ORDER = "CASE t.status WHEN 'blocked' THEN 0 WHEN 'in_review' THEN 1 WHEN 'in_progress' THEN 2 ELSE 3 END";
const PROJECT_PAGE_ROWS = 10;

/**
 * What the owner's project page shows beside the project itself (redesign spec 3.4, #355): the open tasks
 * grouped Blocked, In review, In progress, Open (up to 10, with the count per status), the open requests
 * between agents in it, the project's routines, and the open GitHub issues of the repositories mapped to it. One request for the page.
 */
export function projectPagePreview(db: DB, memberId: string, id: string) {
  const byStatus = all<{ status: string; n: number }>(db,
    `SELECT t.status, count(*) AS n FROM task t WHERE t.member_id = ? AND t.project_id = ? AND ${OPEN} GROUP BY t.status`, memberId, id);
  const open_task_preview = all<{ id: string; title: string; status: string; priority: string; short_id: string | null; for_agent: string | null; agent_name: string | null }>(db,
    `SELECT t.id, t.title, t.status, t.priority,
            CASE WHEN t.number IS NOT NULL AND p.key IS NOT NULL THEN p.key || '-' || t.number END AS short_id,
            a.slug AS for_agent, a.name AS agent_name
       FROM task t JOIN project p ON p.id = t.project_id
       LEFT JOIN agent a ON a.id = t.agent_id AND a.member_id = t.member_id
      WHERE t.member_id = ? AND t.project_id = ? AND ${OPEN}
      ORDER BY ${OPEN_GROUP_ORDER}, t.updated_at DESC, t.id LIMIT ?`, memberId, id, PROJECT_PAGE_ROWS);
  const routines = all<{ id: string; name: string; schedule: string; status: string; last_run_status: string | null; last_run_at: string | null }>(db,
    `SELECT id, name, schedule, status, last_run_status, last_run_at FROM routine
      WHERE member_id = ? AND project_id = ? AND archived_at IS NULL ORDER BY name COLLATE NOCASE, id LIMIT ?`, memberId, id, PROJECT_PAGE_ROWS);
  const repos = get<{ n: number }>(db, 'SELECT count(*) AS n FROM github_repo WHERE member_id = ? AND project_id = ?', memberId, id)!.n;
  const issueWhere = "i.member_id = ? AND r.project_id = ? AND i.state = 'open'";
  const issues = repos ? all<{ id: string; number: number; title: string; url: string; repo: string; updated_at: string }>(db,
    `SELECT i.id, i.number, i.title, i.url, r.full_name AS repo, i.updated_at
       FROM github_issue i JOIN github_repo r ON r.id = i.repo_id
      WHERE ${issueWhere} ORDER BY i.updated_at DESC, i.id LIMIT ?`, memberId, id, PROJECT_PAGE_ROWS) : [];
  return {
    ...projectPreviewCounts(db, memberId, id),
    open_by_status: Object.fromEntries(byStatus.map((r) => [r.status, r.n])),
    open_task_preview,
    routines,
    routines_total: get<{ n: number }>(db, 'SELECT count(*) AS n FROM routine WHERE member_id = ? AND project_id = ? AND archived_at IS NULL', memberId, id)!.n,
    // Open requests between agents in this project (spec 3.4, #444).
    requests: openAgentRequests(db, memberId, { project: id }),
    github: {
      repos,
      open_issues_total: repos
        ? get<{ n: number }>(db, `SELECT count(*) AS n FROM github_issue i JOIN github_repo r ON r.id = i.repo_id WHERE ${issueWhere}`, memberId, id)!.n
        : 0,
      issues,
    },
  };
}
