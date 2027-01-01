import { all, get, type DB } from '../db/db.ts';
import { preview } from '../domain/core.ts';
import { taskShortId, type TaskRow } from '../domain/tasks.ts';
import { getThresholds, taskFacts, type StaleThresholds, type TaskFacts } from '../domain/tracking.ts';

/**
 * The owner's home screen: which work is with which agent and at what step. Everything here comes from what
 * the server records itself when agents use it (creation, delivery, reads, claims, comments, closing); no agent
 * fills anything in for it.
 */

export interface BoardTask {
  id: string;
  short_id: string | null;
  title: string;
  status: string;
  blocking_reason: string | null;
  priority: string;
  role: string | null;
  /** The work type's and project's names, for showing; role and project are their slugs. */
  role_name: string | null;
  project: string | null;
  project_name: string | null;
  from: string;
  for_agent: string | null;
  claimed_agent: string | null;
  for_owner: boolean;
  created_at: string;
  updated_at: string;
  facts: TaskFacts;
  latest_progress: { body: string; created_at: string; agent: string } | null;
}

export interface BoardAgent {
  id: string;
  slug: string;
  name: string;
  platform: string | null;
  orchestrator: boolean;
  description: string;
  last_contact_at: string | null;
  tasks: BoardTask[];
  stuck: number;
}

/** Recently closed tasks shown with their result: the last 7 days, at most this many. */
export const BOARD_CLOSED_MAX = 20;
/** Open tasks per agent on the board; the rest are a count and the agent's task list. */
export const BOARD_TASKS_PER_AGENT = 50;

const PRIORITY_ORDER = `CASE priority WHEN 'urgent' THEN 0 WHEN 'high' THEN 1 WHEN 'normal' THEN 2 ELSE 3 END`;

function slugMap(db: DB, table: 'role' | 'project' | 'agent', memberId: string): Map<string, string> {
  return new Map(all<{ id: string; slug: string }>(db, `SELECT id, slug FROM ${table} WHERE member_id = ?`, memberId).map((r) => [r.id, r.slug]));
}

function nameMap(db: DB, table: 'role' | 'project', memberId: string): Map<string, string> {
  return new Map(all<{ id: string; name: string }>(db, `SELECT id, name FROM ${table} WHERE member_id = ?`, memberId).map((r) => [r.id, r.name]));
}

export function boardView(db: DB, memberId: string, nowMs = Date.now()) {
  const thresholds: StaleThresholds = getThresholds(db, memberId);
  const roles = slugMap(db, 'role', memberId);
  const projects = slugMap(db, 'project', memberId);
  const roleNames = nameMap(db, 'role', memberId);
  const projectNames = nameMap(db, 'project', memberId);
  const agentSlugs = slugMap(db, 'agent', memberId);
  const latestProgress = (t: TaskRow) => {
    const handler = t.claimed_agent ?? (t.agent_id ? agentSlugs.get(t.agent_id) : undefined);
    if (t.claimed_by === 'owner' || !handler) return null;
    const row = get<{ body: string; created_at: string; agent: string }>(db,
      `SELECT body, created_at, agent FROM task_comment WHERE task_id = ? AND agent = ?
         AND actor_kind = 'agent' AND kind = 'progress' AND created_at >= ?
       ORDER BY rowid DESC LIMIT 1`,
      t.id, handler, t.assigned_at ?? t.created_at,
    );
    return row ? { ...row, body: preview(row.body, 300)! } : null;
  };
  const item = (t: TaskRow): BoardTask => ({
    id: t.id,
    short_id: taskShortId(db, t),
    title: t.title,
    status: t.status,
    blocking_reason: t.status === 'blocked' ? preview(t.blocking_reason, 300) : null,
    priority: t.priority,
    role: t.role_id ? (roles.get(t.role_id) ?? null) : null,
    role_name: t.role_id ? (roleNames.get(t.role_id) ?? null) : null,
    project: t.project_id ? (projects.get(t.project_id) ?? null) : null,
    project_name: t.project_id ? (projectNames.get(t.project_id) ?? null) : null,
    from: t.creator_agent ?? (t.created_by_kind === 'owner' ? 'owner' : 'agent'),
    for_agent: t.agent_id ? (agentSlugs.get(t.agent_id) ?? null) : null,
    claimed_agent: t.claimed_agent,
    for_owner: t.for_owner === 1,
    created_at: t.created_at,
    updated_at: t.updated_at,
    facts: taskFacts(db, memberId, t, thresholds, nowMs),
    latest_progress: latestProgress(t),
  });

  const open = all<TaskRow>(
    db,
    `SELECT * FROM task WHERE member_id = ? AND archived_at IS NULL AND status IN ('open','in_progress','blocked','in_review')
     ORDER BY ${PRIORITY_ORDER}, created_at`,
    memberId,
  );
  const agentRows = all<{ id: string; slug: string; name: string; platform: string | null; orchestrator: number; description: string; last_contact_at: string | null }>(
    db,
    `SELECT a.id, a.slug, a.name, c.name AS platform, a.orchestrator, a.description, a.last_contact_at
     FROM agent a LEFT JOIN connection c ON c.client_id = a.client_id
     WHERE a.member_id = ? AND a.archived_at IS NULL ORDER BY a.orchestrator DESC, a.slug`,
    memberId,
  );
  const bySlug = new Map(agentRows.map((a) => [a.slug, a]));
  const byId = new Map(agentRows.map((a) => [a.id, a]));
  const grouped = new Map<string, BoardTask[]>();
  const unaddressed: BoardTask[] = [];
  const forOwner: BoardTask[] = [];
  for (const t of open) {
    // A task the owner took is with the owner, whoever it was addressed to. Otherwise it is with the agent that
    // claimed it, else with the agent it is addressed to.
    const ownerTookIt = t.claimed_by === 'owner' && !t.claimed_agent;
    const holder = ownerTookIt ? undefined : (t.claimed_agent && bySlug.get(t.claimed_agent)) || (t.agent_id && byId.get(t.agent_id)) || undefined;
    if (ownerTookIt) {
      forOwner.push(item(t));
    } else if (holder) {
      const list = grouped.get(holder.id) ?? [];
      list.push(item(t));
      grouped.set(holder.id, list);
    } else if (t.for_owner === 1 || (t.claimed_by && !t.claimed_agent && t.created_by_kind === 'owner')) {
      forOwner.push(item(t));
    } else {
      unaddressed.push(item(t));
    }
  }
  const agents: BoardAgent[] = agentRows.map((a) => {
    const tasks = grouped.get(a.id) ?? [];
    return {
      id: a.id,
      slug: a.slug,
      name: a.name,
      platform: a.platform,
      orchestrator: a.orchestrator === 1,
      description: a.description,
      last_contact_at: a.last_contact_at,
      tasks: tasks.slice(0, BOARD_TASKS_PER_AGENT),
      ...(tasks.length > BOARD_TASKS_PER_AGENT ? { more_tasks: tasks.length - BOARD_TASKS_PER_AGENT } : {}),
      stuck: tasks.filter((x) => x.facts.flags.length).length,
    };
  });
  const since = new Date(nowMs - 7 * 24 * 3_600_000).toISOString();
  const closed = all<TaskRow>(
    db,
    `SELECT * FROM task WHERE member_id = ? AND archived_at IS NULL AND status IN ('done','cancelled') AND closed_at >= ?
     ORDER BY closed_at DESC, id LIMIT ?`,
    memberId,
    since,
    BOARD_CLOSED_MAX,
  ).map((t) => ({
    id: t.id,
    short_id: taskShortId(db, t),
    title: t.title,
    status: t.status,
    role: t.role_id ? (roles.get(t.role_id) ?? null) : null,
    role_name: t.role_id ? (roleNames.get(t.role_id) ?? null) : null,
    // Who closed it and when, as recorded at the change of status (not the last edit, not the addressee).
    by: t.closed_by,
    from: t.creator_agent ?? (t.created_by_kind === 'owner' ? 'owner' : 'agent'),
    result: preview(t.result, 300),
    closed_at: t.closed_at!,
  }));
  const orchestrator = agentRows.find((a) => a.orchestrator === 1);
  return {
    thresholds,
    orchestrator: orchestrator ? orchestrator.slug : null,
    agents,
    unaddressed,
    for_owner: forOwner,
    closed,
    stuck: agents.reduce((n, a) => n + a.stuck, 0),
    generated_at: new Date(nowMs).toISOString(),
    open_total: get<{ n: number }>(db, `SELECT count(*) AS n FROM task WHERE member_id = ? AND archived_at IS NULL AND status IN ('open','in_progress','blocked','in_review')`, memberId)?.n ?? 0,
  };
}
