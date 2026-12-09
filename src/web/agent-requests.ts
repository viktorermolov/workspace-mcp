import { all, get, type DB } from '../db/db.ts';
import { agentRequestSql, openAgentRequestSql, requestWaitingOn, type TaskStatus } from '../domain/tasks.ts';

/**
 * Requests between agents for the owner's pages (redesign spec 3.7, #444): who asked whom, and who the request
 * waits on. Which tasks are requests is the one rule of `agentRequestSql`; who a request waits on is the one
 * rule of `requestWaitingOn`. Owner API only.
 */

/** An agent in a request: its slug, display name (null when the agent is no longer in the workspace) and platform. */
export interface RequestAgent { kind: 'agent'; slug: string; name: string | null; platform: string | null }
/** A role in a request: the addressee of a request to a role, or the reviewer role a request in review waits on. */
export interface RequestRole { kind: 'role'; slug: string; name: string }
export type RequestParty = RequestAgent | RequestRole;

export interface AgentRequest {
  id: string;
  title: string;
  short_id: string | null;
  status: TaskStatus;
  project: { slug: string; name: string } | null;
  /** The agent that asked. */
  from: RequestAgent;
  /** The agent or role it asks; null only when neither exists any more. */
  to: RequestParty | null;
  /** Who it waits on now; null once it is done or cancelled. */
  waiting_on: RequestParty | null;
  /** Open, or how it ended: done is "Answered", cancelled is "Cancelled". */
  state: 'open' | 'answered' | 'cancelled';
  created_at: string;
  updated_at: string;
}

/** How many rows a page shows of each list of requests; totals are exact. */
export const REQUEST_ROWS = 10;

interface Row {
  id: string;
  title: string;
  status: TaskStatus;
  number: number | null;
  created_at: string;
  updated_at: string;
  creator_agent: string;
  from_name: string | null;
  from_platform: string | null;
  to_slug: string | null;
  to_name: string | null;
  to_platform: string | null;
  role_slug: string | null;
  role_name: string | null;
  reviewer_slug: string | null;
  reviewer_name: string | null;
  project_slug: string | null;
  project_name: string | null;
  project_key: string | null;
}

const SELECT = `
  SELECT t.id, t.title, t.status, t.number, t.created_at, t.updated_at, t.creator_agent,
         fa.name AS from_name, fc.name AS from_platform,
         ta.slug AS to_slug, ta.name AS to_name, tc.name AS to_platform,
         r.slug AS role_slug, r.name AS role_name,
         rv.slug AS reviewer_slug, rv.name AS reviewer_name,
         p.slug AS project_slug, p.name AS project_name, p.key AS project_key
    FROM task t
    LEFT JOIN agent fa ON fa.member_id = t.member_id AND fa.slug = t.creator_agent
    LEFT JOIN connection fc ON fc.client_id = fa.client_id
    LEFT JOIN agent ta ON ta.id = t.agent_id AND ta.member_id = t.member_id
    LEFT JOIN connection tc ON tc.client_id = ta.client_id
    LEFT JOIN role r ON r.id = t.role_id
    LEFT JOIN role rv ON rv.id = t.reviewer_role_id
    LEFT JOIN project p ON p.id = t.project_id`;

function toRequest(r: Row): AgentRequest {
  const from: RequestAgent = { kind: 'agent', slug: r.creator_agent, name: r.from_name, platform: r.from_platform };
  // The addressee is the agent the task is for; with no agent set, the role (spec 3.7).
  const to: RequestParty | null = r.to_slug
    ? { kind: 'agent', slug: r.to_slug, name: r.to_name, platform: r.to_platform }
    : r.role_slug ? { kind: 'role', slug: r.role_slug, name: r.role_name ?? r.role_slug } : null;
  const reviewer: RequestRole | null = r.reviewer_slug ? { kind: 'role', slug: r.reviewer_slug, name: r.reviewer_name ?? r.reviewer_slug } : null;
  const waiting = requestWaitingOn(r.status, !!reviewer);
  return {
    id: r.id,
    title: r.title,
    short_id: r.number != null && r.project_key ? `#${r.project_key}-${r.number}` : null,
    status: r.status,
    project: r.project_slug ? { slug: r.project_slug, name: r.project_name ?? r.project_slug } : null,
    from,
    to,
    waiting_on: waiting === 'addressee' ? to : waiting === 'reviewer' ? reviewer : waiting === 'requester' ? from : null,
    state: r.status === 'done' ? 'answered' : r.status === 'cancelled' ? 'cancelled' : 'open',
    created_at: r.created_at,
    updated_at: r.updated_at,
  };
}

/** Which open requests a list shows: all of them, one project's, or those one agent asked or was asked. */
export type RequestScope =
  | { project: string }
  | { asked_by: string }
  | { asked_of: string }
  | Record<string, never>;

function scopeSql(scope: RequestScope): { sql: string; vals: unknown[] } {
  if ('project' in scope) return { sql: ' AND t.project_id = ?', vals: [scope.project] };
  if ('asked_by' in scope) return { sql: ' AND t.creator_agent = ?', vals: [scope.asked_by] };
  if ('asked_of' in scope) {
    // Asked of an agent: addressed to it, or to a role it takes when the request names no agent. An archived
    // agent keeps its role rows but stops taking roles, so only requests addressed to it by name stay.
    return {
      sql:
        ' AND (t.agent_id = ? OR (t.agent_id IS NULL AND t.role_id IN (SELECT ar.role_id FROM agent_role ar' +
        ' JOIN agent a ON a.id = ar.agent_id WHERE ar.agent_id = ? AND a.archived_at IS NULL)))',
      vals: [scope.asked_of, scope.asked_of],
    };
  }
  return { sql: '', vals: [] };
}

/**
 * Open requests between agents (not done, not cancelled, not archived), longest waiting first: the exact
 * total and the first `limit` rows. The unscoped total is the count Home and `summary` show.
 */
export function openAgentRequests(db: DB, memberId: string, scope: RequestScope = {}, limit = REQUEST_ROWS): { total: number; items: AgentRequest[] } {
  const where = scopeSql(scope);
  const cond = `t.member_id = ? AND ${openAgentRequestSql('t')}${where.sql}`;
  const total = get<{ n: number }>(db, `SELECT count(*) AS n FROM task t WHERE ${cond}`, memberId, ...where.vals)!.n;
  const items = all<Row>(db, `${SELECT} WHERE ${cond} ORDER BY t.created_at, t.id LIMIT ?`, memberId, ...where.vals, limit).map(toRequest);
  return { total, items };
}

/** The request a task is, in any status (the Task page banner), or null when the task is not a request between agents. */
export function taskAgentRequest(db: DB, memberId: string, taskId: string): AgentRequest | null {
  const row = get<Row>(db, `${SELECT} WHERE t.member_id = ? AND t.id = ? AND ${agentRequestSql('t')}`, memberId, taskId);
  return row ? toRequest(row) : null;
}
