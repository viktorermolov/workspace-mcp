import { all, get, type DB } from '../db/db.ts';
import { listAgents } from '../domain/agents.ts';
import { currentSlugSql } from '../domain/core.ts';
import { taskSummaries, type TaskRow } from '../domain/tasks.ts';
import { OWNER_ONLY_ACTIONS } from '../domain/views.ts';

/**
 * The owner's Personal page (redesign spec 3.12, #442) and the dashboard's Personal scope rule (spec 3
 * conventions). A project with `kind = personal` holds the owner's personal matters; its tasks, routines and
 * documents follow from their `project_id`. The rule is applied in the owner API only: MCP reads are not
 * filtered by it (owner decision 6).
 */

/** A SQL condition that is true when the row (a task or a routine, alias `a`) is not in a personal project. */
export function notInPersonalProjectSql(a: string): string {
  return `(${a}.project_id IS NULL OR NOT EXISTS (SELECT 1 FROM project kp WHERE kp.id = ${a}.project_id AND kp.kind = 'personal'))`;
}

/** A SQL condition that is true when the project (alias `p`) is a work project. */
export function notPersonalProjectSql(p: string): string {
  return `${p}.kind <> 'personal'`;
}

/** The ids of the workspace's personal projects, for tagging rows ("Personal", spec 3.2, 3.10, 3.14). */
export function personalProjectIds(db: DB, memberId: string): Set<string> {
  return new Set(all<{ id: string }>(db, "SELECT id FROM project WHERE member_id = ? AND kind = 'personal'", memberId).map((p) => p.id));
}

const OPEN = "t.status NOT IN ('done','cancelled')";
/** At most this many open personal tasks are listed; `total` is exact. */
const TASKS_SHOWN = 500;
const SIDE_ROWS = 20;
const ACTIVITY_ROWS = 10;

export interface PersonalWho {
  kind: 'owner' | 'agent' | 'system';
  agent: string | null;
  name: string | null;
  platform: string | null;
}

/**
 * Everything the Personal page shows, in one request: the personal projects (not archived) with their owner
 * role; the assistant, which is the active agents that take one of those owner roles; the open tasks of the
 * personal projects sorted by due date (no due date last); their routines and documents; and the latest
 * activity on any of them. `projects` is empty when Personal is not set up.
 */
export function personalView(db: DB, memberId: string) {
  const projects = all<{ id: string; slug: string; name: string; owner_role_id: string | null; role_slug: string | null; role_name: string | null; open: number }>(db, `
    SELECT p.id, p.slug, p.name, p.owner_role_id, r.slug AS role_slug, r.name AS role_name,
      (SELECT count(*) FROM task t WHERE t.member_id = p.member_id AND t.project_id = p.id AND t.archived_at IS NULL AND ${OPEN}) AS open
    FROM project p LEFT JOIN role r ON r.id = p.owner_role_id
    WHERE p.member_id = ? AND p.kind = 'personal' AND p.archived_at IS NULL
    ORDER BY p.name COLLATE NOCASE, p.id`, memberId);
  const ids = projects.map((p) => p.id);
  const inProjects = ids.length ? `IN (${ids.map(() => '?').join(',')})` : 'IN (NULL)';
  const projectName = new Map(projects.map((p) => [p.id, p.name]));
  const roleIds = new Set(projects.map((p) => p.owner_role_id).filter((id): id is string => !!id));

  // The assistant: active agents that take an owner role of a personal project (spec 3.12, 1).
  const assistants = listAgents(db, memberId)
    .filter((a) => !a.archived && a.roles.some((r) => roleIds.has(r.id) && !r.archived))
    .map((a) => ({
      slug: a.slug,
      name: a.name,
      platform: a.platform ? { name: a.platform.name, active: a.platform.active } : null,
      roles: a.roles.filter((r) => roleIds.has(r.id)).map((r) => r.slug),
      current_tasks: a.current_tasks,
      current_task_count: a.current_task_count,
      last_activity_at: a.last_activity_at,
    }));

  const taskWhere = `t.member_id = ? AND t.archived_at IS NULL AND ${OPEN} AND t.project_id ${inProjects}`;
  const taskTotal = get<{ n: number }>(db, `SELECT count(*) AS n FROM task t WHERE ${taskWhere}`, memberId, ...ids)!.n;
  const taskRows = all<TaskRow>(db, `SELECT t.* FROM task t WHERE ${taskWhere}
    ORDER BY t.due_date IS NULL, t.due_date, t.created_at, t.id LIMIT ?`, memberId, ...ids, TASKS_SHOWN);
  const agentNames = new Map(all<{ slug: string; name: string }>(db, 'SELECT slug, name FROM agent WHERE member_id = ?', memberId).map((a) => [a.slug, a.name]));
  const shownIds = new Set(taskRows.map((t) => t.id));
  // What each task waits for, with the title and status of the task it depends on (as on Tasks).
  const dependencies = all<{ task_id: string; depends_on_id: string; depends_on_title: string; depends_on_status: string }>(db, `
    SELECT d.task_id, d.depends_on_id, o.title AS depends_on_title, o.status AS depends_on_status
    FROM task_dependency d JOIN task t ON t.id = d.task_id JOIN task o ON o.id = d.depends_on_id
    WHERE t.member_id = ? AND t.project_id ${inProjects}`, memberId, ...ids).filter((d) => shownIds.has(d.task_id));
  const tasks = taskSummaries(db, taskRows).map((s, i) => ({
    ...s,
    project_name: projectName.get(taskRows[i]!.project_id ?? '') ?? null,
    agent_name: s.for_agent ? agentNames.get(s.for_agent) ?? null : null,
    creator_name: s.from_agent ? agentNames.get(s.from_agent) ?? null : null,
    claimed_name: s.claimed_agent ? agentNames.get(s.claimed_agent) ?? null : null,
    blocking_reason: taskRows[i]!.blocking_reason || null,
    archived: false,
  }));

  const routineWhere = `r.member_id = ? AND r.archived_at IS NULL AND r.project_id ${inProjects}`;
  const routines = {
    total: get<{ n: number }>(db, `SELECT count(*) AS n FROM routine r WHERE ${routineWhere}`, memberId, ...ids)!.n,
    items: all<{ id: string; name: string; schedule: string; timezone: string; status: string; last_run_status: string | null; last_run_at: string | null; next_run_at: string | null; project_id: string }>(db, `
      SELECT r.id, r.name, r.schedule, r.timezone, r.status, r.last_run_status, r.last_run_at, r.next_run_at, r.project_id
      FROM routine r WHERE ${routineWhere} ORDER BY r.name COLLATE NOCASE, r.id LIMIT ?`, memberId, ...ids, SIDE_ROWS)
      .map(({ project_id, ...r }) => ({ ...r, project_name: projectName.get(project_id) ?? null })),
  };

  const docWhere = `d.member_id = ? AND d.archived_at IS NULL AND d.scope_type = 'project' AND d.scope_id ${inProjects}`;
  const documents = {
    total: get<{ n: number }>(db, `SELECT count(*) AS n FROM document d WHERE ${docWhere}`, memberId, ...ids)!.n,
    items: all<{ id: string; title: string; kind: string; version: number | null; updated_at: string; scope_id: string }>(db, `
      SELECT d.id, d.title, d.kind, v.number AS version, d.updated_at, d.scope_id
      FROM document d LEFT JOIN version v ON v.id = d.current_version
      WHERE ${docWhere} ORDER BY d.updated_at DESC, d.id LIMIT ?`, memberId, ...ids, SIDE_ROWS)
      .map(({ scope_id, version, ...d }) => ({ ...d, version: version ?? 0, project_name: projectName.get(scope_id) ?? null })),
  };

  // The latest changes to the personal projects and to their tasks, routines and documents. Owner-only marks
  // (a task marked read, a document confirmed unchanged) change nothing and are left out.
  const activity = ids.length ? all<{ id: number; at: string; actor_kind: PersonalWho['kind']; agent: string | null; agent_name: string | null; connection_name: string | null; entity_type: string; entity_id: string | null; action: string; summary: string }>(db, `
    SELECT e.id, e.at, e.actor_kind, e.agent, a.name AS agent_name, e.connection_name, e.entity_type, e.entity_id, e.action, e.summary
    FROM event e LEFT JOIN agent a ON a.member_id = e.member_id AND a.slug = ${currentSlugSql('e.member_id', 'e.agent')}
    WHERE e.member_id = ? AND e.action NOT IN (${OWNER_ONLY_ACTIONS.map(() => '?').join(',')}) AND (
      (e.entity_type = 'project' AND e.entity_id ${inProjects})
      OR (e.entity_type = 'task' AND e.entity_id IN (SELECT t.id FROM task t WHERE t.member_id = e.member_id AND t.project_id ${inProjects}))
      OR (e.entity_type = 'routine' AND e.entity_id IN (SELECT r.id FROM routine r WHERE r.member_id = e.member_id AND r.project_id ${inProjects}))
      OR (e.entity_type = 'document' AND e.entity_id IN (SELECT d.id FROM document d WHERE d.member_id = e.member_id AND d.scope_type = 'project' AND d.scope_id ${inProjects})))
    ORDER BY e.id DESC LIMIT ?`, memberId, ...OWNER_ONLY_ACTIONS, ...ids, ...ids, ...ids, ...ids, ACTIVITY_ROWS)
    .map(({ actor_kind, agent, agent_name, connection_name, ...e }) => ({
      ...e,
      by: {
        kind: actor_kind,
        agent: actor_kind === 'agent' ? agent : null,
        name: actor_kind === 'agent' ? agent_name : null,
        platform: actor_kind === 'agent' ? connection_name : null,
      } satisfies PersonalWho,
    })) : [];

  return {
    projects: projects.map((p) => ({
      id: p.id,
      slug: p.slug,
      name: p.name,
      owner_role: p.role_slug ? { slug: p.role_slug, name: p.role_name! } : null,
      open: p.open,
    })),
    assistants,
    tasks: { total: taskTotal, items: tasks, dependencies },
    routines,
    documents,
    activity,
  };
}
