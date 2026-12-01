import { all, get, type DB } from '../db/db.ts';
import { requireAgent } from '../domain/agents.ts';
import { requireProject } from '../domain/entities.ts';

const PAGE_SIZE = 50;
const OPEN = "t.archived_at IS NULL AND t.status NOT IN ('done','cancelled')";
const ASSIGNED = 't.agent_id = ?';
const TAKEN = 't.claimed_agent = ? AND (t.agent_id IS NULL OR t.agent_id <> ?)';
const PROJECT_DOC = "member_id = ? AND scope_type = 'project' AND scope_id = ? AND archived_at IS NULL";

export function agentPreviewCounts(db: DB, memberId: string, id: string, slug: string) {
  return {
    tasks_for_agent_total: get<{ n: number }>(db, `SELECT count(*) AS n FROM task t WHERE t.member_id = ? AND ${OPEN} AND ${ASSIGNED}`, memberId, id)!.n,
    tasks_claimed_total: get<{ n: number }>(db, `SELECT count(*) AS n FROM task t WHERE t.member_id = ? AND ${OPEN} AND ${TAKEN}`, memberId, slug, id)!.n,
    recent_total: get<{ n: number }>(db, 'SELECT count(*) AS n FROM event WHERE member_id = ? AND agent = ?', memberId, slug)!.n,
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
    'SELECT id, at, claimed_role, entity_type, entity_id, action, summary FROM event WHERE member_id = ? AND agent = ? ORDER BY id DESC LIMIT ? OFFSET ?', memberId, a.slug, PAGE_SIZE + 1, offset), offset) };
}
