import { all, get, now, run, tx, type DB } from '../db/db.ts';
import { addVersion, checkLen, checkRev, DomainError, idempotent, indexEntity, invalid, LIMITS, newId, notFound, recordEvent, type Actor } from './core.ts';
import { assertCanChangeTask, roleCandidateAgents, taskHandlerConflict, withOwnerRole } from './access.ts';
import { findRole, requireProject, requireRole } from './entities.ts';
import { fileLinksText, normalizeFileLinks, parseFileLinks, storeFileLinks, type FileLinkInput } from './files.ts';
import { taskCommentNoticeData, taskCreator, taskAssignee, handbackCreator, noticeTaskClosed } from './task-notices.ts';
import { closedByOf } from '../db/task-assignment-facts.ts';

export const TASK_STATUSES = ['open', 'in_progress', 'blocked', 'in_review', 'done', 'cancelled'] as const;
export type TaskStatus = (typeof TASK_STATUSES)[number];
export const TASK_COMMENT_KINDS = ['comment', 'progress', 'question', 'handoff'] as const;
export type TaskCommentKind = (typeof TASK_COMMENT_KINDS)[number];
export const TASK_COMMENT_RECIPIENTS = ['owner', 'requester', 'assignee'] as const;
export type TaskCommentRecipient = (typeof TASK_COMMENT_RECIPIENTS)[number];
export const PRIORITIES = ['low', 'normal', 'high', 'urgent'] as const;
export type Priority = (typeof PRIORITIES)[number];
const FINISHED: TaskStatus[] = ['done', 'cancelled'];

export interface TaskRow {
  id: string;
  member_id: string;
  title: string;
  description: string;
  status: TaskStatus;
  role_id: string | null;
  project_id: string | null;
  parent_id: string | null;
  /** Per-project sequential number; with the project key forms short_id (#CS-12). */
  number: number | null;
  priority: Priority;
  due_date: string | null;
  result: string;
  blocking_reason: string;
  github_issue_repo: string | null;
  github_issue_number: number | null;
  github_issue_url: string | null;
  /** JSON list of { title, url } Google Drive file links (#455). */
  files: string;
  /** JSON list of the ids of documents attached to the task (decision 0014). */
  documents: string;
  claimed_by: string | null;
  claimed_role: string | null;
  /** The one agent this task is addressed to, besides its role (null: any agent with the role). */
  agent_id: string | null;
  claimed_agent: string | null;
  reviewer_role_id: string | null;
  /** Task is for the workspace owner: listed in the owner's Inbox (#370). */
  for_owner: number;
  created_by_kind: string;
  created_by_connection: string | null;
  created_by_role: string | null;
  /** Slug of the agent named on the task's first creation event; null when created by the owner or an unnamed agent. */
  creator_agent: string | null;
  /** When the owner last marked the task's conversation as read (#446). Owner-only; not in MCP views. */
  owner_read_at: string | null;
  /** The last comment the owner saw when marking read (#446); null when it saw none. Owner-only. */
  owner_read_comment_id: string | null;
  /** When the task last became blocked; null while it is not blocked (#473). Owner-only; not in MCP views. */
  blocked_at: string | null;
  /** When the current assignment began: creation, or the last change of addressee or work type. Delivery, reads
   * and the stuck flags count from it. Null for a task never addressed to anyone. */
  assigned_at: string | null;
  /** When the task was last closed (done or cancelled), and by whom: 'owner', an agent's slug, 'agent' for an agent
   * that named none, or 'system'. Recorded at the change of status; cleared when the task is reopened. */
  closed_at: string | null;
  closed_by: string | null;
  rev: number;
  archived_at: string | null;
  created_at: string;
  updated_at: string;
}

export function requireTask(db: DB, memberId: string, id: string): TaskRow {
  const t = get<TaskRow>(db, 'SELECT * FROM task WHERE member_id = ? AND id = ?', memberId, id);
  if (!t) throw notFound('task', id);
  return t;
}

function slugOf(db: DB, table: 'role' | 'project' | 'agent', id: string | null): string | null {
  if (!id) return null;
  return get<{ slug: string }>(db, `SELECT slug FROM ${table} WHERE id = ?`, id)?.slug ?? null;
}

export function taskShortId(db: DB, t: TaskRow): string | null {
  if (t.number == null || !t.project_id) return null;
  const key = get<{ key: string | null }>(db, 'SELECT key FROM project WHERE id = ?', t.project_id)?.key;
  return key ? `#${key}-${t.number}` : null;
}

/** Progress from subtasks: done / total as a percentage, or null when there are none. */
export function taskProgress(db: DB, parentId: string): number | null {
  const row = get<{ total: number; done: number }>(
    db,
    `SELECT count(*) AS total, count(*) FILTER (WHERE status = 'done') AS done FROM task WHERE parent_id = ?`,
    parentId,
  );
  if (!row || row.total === 0) return null;
  return Math.round((row.done / row.total) * 100);
}

/**
 * The request-between-agents rule (spec 3.7, #446) as a SQL condition on task alias `t`: an agent
 * created the task, and it is addressed to another agent or, with no agent set, to a role the
 * creating agent does not take.
 */
export function agentRequestSql(t = 't'): string {
  return `(${t}.creator_agent IS NOT NULL AND (
    (${t}.agent_id IS NOT NULL AND NOT EXISTS (
      SELECT 1 FROM agent req_to WHERE req_to.id = ${t}.agent_id AND req_to.slug = ${t}.creator_agent))
    OR (${t}.agent_id IS NULL AND ${t}.role_id IS NOT NULL AND NOT EXISTS (
      SELECT 1 FROM agent req_from JOIN agent_role req_ar ON req_ar.agent_id = req_from.id
      WHERE req_from.member_id = ${t}.member_id AND req_from.slug = ${t}.creator_agent AND req_ar.role_id = ${t}.role_id))))`;
}

/** SQL condition on task alias `t`: an open request between agents (not archived, not done or cancelled). */
export function openAgentRequestSql(t = 't'): string {
  return `${t}.archived_at IS NULL AND ${t}.status NOT IN ('done','cancelled') AND ${agentRequestSql(t)}`;
}

/** Who a request between agents waits on, by kind: the addressee, the reviewer role, or the requester. */
export type RequestWaitingOn = 'addressee' | 'reviewer' | 'requester' | null;

/**
 * The waiting-on rule of spec 3.7 (#444): the addressee while the request is open, in progress or blocked;
 * while in review, the reviewer role, else the requester; nobody once it is done ("Answered") or cancelled.
 */
export function requestWaitingOn(status: TaskStatus, hasReviewer: boolean): RequestWaitingOn {
  if (status === 'done' || status === 'cancelled') return null;
  if (status === 'in_review') return hasReviewer ? 'reviewer' : 'requester';
  return 'addressee';
}

export function isAgentRequest(db: DB, t: Pick<TaskRow, 'id' | 'creator_agent'>): boolean {
  if (!t.creator_agent) return false;
  return !!get(db, `SELECT 1 FROM task t WHERE t.id = ? AND ${agentRequestSql('t')}`, t.id);
}

/** The ids among `rows` that are requests between agents, in one query per 500 rows (for task lists). */
export function agentRequestIds(db: DB, rows: readonly Pick<TaskRow, 'id' | 'creator_agent'>[]): Set<string> {
  const ids = rows.filter((t) => t.creator_agent).map((t) => t.id);
  const out = new Set<string>();
  for (let i = 0; i < ids.length; i += 500) {
    const chunk = ids.slice(i, i + 500);
    const found = all<{ id: string }>(db, `SELECT t.id FROM task t WHERE t.id IN (${chunk.map(() => '?').join(',')}) AND ${agentRequestSql('t')}`, ...chunk);
    for (const r of found) out.add(r.id);
  }
  return out;
}

/** List rows: like taskSummary, with the request-between-agents flag read for all rows at once. */
export function taskSummaries(db: DB, rows: readonly TaskRow[]) {
  const requests = agentRequestIds(db, rows);
  return rows.map((t) => taskSummary(db, t, requests.has(t.id)));
}

/** `agentRequest` is the precomputed flag of a list (agentRequestIds); omitted, it is read for this task. */
export function taskSummary(db: DB, t: TaskRow, agentRequest?: boolean) {
  return {
    id: t.id,
    title: t.title,
    status: t.status,
    priority: t.priority,
    role: slugOf(db, 'role', t.role_id),
    project: slugOf(db, 'project', t.project_id),
    for_agent: slugOf(db, 'agent', t.agent_id),
    reviewer: slugOf(db, 'role', t.reviewer_role_id),
    for_owner: t.for_owner === 1,
    from_agent: t.creator_agent,
    claimed_agent: t.claimed_agent,
    agent_request: agentRequest ?? isAgentRequest(db, t),
    number: t.number,
    short_id: taskShortId(db, t),
    progress: taskProgress(db, t.id),
    parent_id: t.parent_id,
    due_date: t.due_date,
    rev: t.rev,
    updated_at: t.updated_at,
  };
}

export interface GithubIssueLink {
  repo: string | null;
  number: number | null;
  url: string | null;
}

/** The structured issue the agent recorded. Description text is never copied into it. */
export function taskIssueLink(t: Pick<TaskRow, 'github_issue_repo' | 'github_issue_number' | 'github_issue_url'>): GithubIssueLink | null {
  if (!t.github_issue_repo && t.github_issue_number == null && !t.github_issue_url) return null;
  return { repo: t.github_issue_repo, number: t.github_issue_number, url: t.github_issue_url };
}

/** Compact task row for start and search: the board facts plus blocker and issue link. */
export function taskListFacts(db: DB, t: TaskRow, agentRequest?: boolean) {
  return {
    ...taskSummary(db, t, agentRequest),
    blocking_reason: t.blocking_reason,
    github_issue: taskIssueLink(t),
  };
}

/** Canonical version text. `rev` is not included: it is only the conflict-check counter. */
export function taskVersionText(db: DB, t: TaskRow): string {
  const link = taskIssueLink(t);
  const issue = link ? [link.repo ?? '', link.number == null ? '' : String(link.number), link.url ?? ''].filter((part) => part !== '').join(' ') : '';
  const files = parseFileLinks(t.files);
  const docs = attachedDocumentIds(t);
  const line = (name: string, value: string) => `${name}: ${value}`;
  return [
    line('title', t.title),
    line('status', t.status),
    line('priority', t.priority),
    line('project', slugOf(db, 'project', t.project_id) ?? ''),
    line('role', slugOf(db, 'role', t.role_id) ?? ''),
    line('for_agent', slugOf(db, 'agent', t.agent_id) ?? ''),
    line('reviewer', slugOf(db, 'role', t.reviewer_role_id) ?? ''),
    line('for_owner', t.for_owner === 1 ? 'true' : 'false'),
    line('blocking_reason', t.blocking_reason),
    line('github_issue', issue),
    'description:',
    ...t.description.split('\n'),
    'result:',
    ...t.result.split('\n'),
    // Only tasks with file links get this section, so the text of every other task stays as before (#455).
    ...(files.length ? ['files:', ...fileLinksText(files).split('\n')] : []),
    // Likewise attached documents: by id, so renaming a document does not change the task's text.
    ...(docs.length ? ['documents:', ...docs.map((d) => `- ${d}`)] : []),
  ].join('\n');
}

/** Writes a new immutable version when the versioned text changed. An unchanged text keeps its number. */
function recordTaskVersion(db: DB, actor: Actor, before: TaskRow | null, after: TaskRow): number | null {
  const next = taskVersionText(db, after);
  const prior = before ? taskVersionText(db, before) : null;
  if (prior !== null && prior === next) {
    return get<{ n: number | null }>(db, 'SELECT max(number) AS n FROM version WHERE entity_type = ? AND entity_id = ?', 'task', after.id)?.n ?? null;
  }
  const existing = get<{ n: number | null }>(db, 'SELECT max(number) AS n FROM version WHERE entity_type = ? AND entity_id = ?', 'task', after.id)?.n ?? null;
  if (existing == null && prior !== null) addVersion(db, actor, 'task', after.id, prior, 'State before the first versioned edit');
  return addVersion(db, actor, 'task', after.id, next).number;
}

export function taskView(db: DB, t: TaskRow, opts: { comments?: boolean; commentsBefore?: string } = {}) {
  const deps = all<{ depends_on_id: string; title: string; status: string }>(
    db,
    'SELECT d.depends_on_id, t.title, t.status FROM task_dependency d JOIN task t ON t.id = d.depends_on_id WHERE d.task_id = ?',
    t.id,
  );
  const children = all<{ id: string; title: string; status: string }>(db, 'SELECT id, title, status FROM task WHERE parent_id = ? ORDER BY created_at LIMIT 100', t.id);
  const childCount = children.length < 100 ? children.length : get<{ n: number }>(db, 'SELECT count(*) AS n FROM task WHERE parent_id = ?', t.id)!.n;
  const conn = t.claimed_by ? get<{ name: string }>(db, 'SELECT name FROM connection WHERE client_id = ?', t.claimed_by)?.name : null;
  const out: Record<string, unknown> = {
    ...taskSummary(db, t),
    description: t.description,
    result: t.result,
    blocking_reason: t.blocking_reason,
    github_issue: taskIssueLink(t),
    files: parseFileLinks(t.files),
    claimed_by: t.claimed_by ? { connection: conn ?? t.claimed_by, role: t.claimed_role, ...(t.claimed_agent ? { agent: t.claimed_agent } : {}) } : null,
    created_by: t.created_by_kind === 'owner' ? 'owner' : { role: t.created_by_role },
    depends_on: deps.slice(0, 100).map((d) => ({ id: d.depends_on_id, title: d.title, status: d.status })),
    ...(deps.length > 100 ? { more_dependencies: deps.length - 100 } : {}),
    subtasks: children,
    ...(childCount > 100 ? { more_subtasks: childCount - 100 } : {}),
    archived: !!t.archived_at,
    created_at: t.created_at,
    // When and by whom a done or cancelled task was closed, as recorded at the change of status.
    ...(t.closed_at && FINISHED.includes(t.status) ? { closed: { at: t.closed_at, by: t.closed_by } } : {}),
  };
  if (opts.comments) {
    // The newest page of comments, oldest first within the page; `comments_cursor` pages back.
    const before = opts.commentsBefore ? decodeCommentCursor(opts.commentsBefore) : null;
    const page = all<{ id: string; rowid: number; body: string; files: string; kind: TaskCommentKind; recipient: TaskCommentRecipient | null; actor_kind: string; connection_name: string | null; claimed_role: string | null; agent: string | null; created_at: string }>(
      db,
      `SELECT rowid, id, body, files, kind, recipient, actor_kind, connection_name, claimed_role, agent, created_at FROM task_comment WHERE task_id = ? ${before ? 'AND rowid < ?' : ''} ORDER BY rowid DESC LIMIT ?`,
      ...(before ? [t.id, before, LIMITS.commentPage + 1] : [t.id, LIMITS.commentPage + 1]),
    );
    const more = page.length > LIMITS.commentPage;
    const shown = page.slice(0, LIMITS.commentPage).reverse();
    out.comments = shown.map(({ rowid: _r, files, ...c }) => ({ ...c, files: parseFileLinks(files) }));
    out.comments_total = get<{ n: number }>(db, 'SELECT count(*) AS n FROM task_comment WHERE task_id = ?', t.id)!.n;
    out.comments_cursor = more ? `c${shown[0]!.rowid}` : null;
  }
  // Attached documents always; with the comments also those the task's text names by id.
  const docs = taskDocuments(db, t, { mentions: !!opts.comments });
  if (docs.length) out.documents = docs;
  return out;
}

const DOC_ID = /\bdoc_[0-9a-z]{12}\b/g;
/** At most this many documents are attached to a task, and at most this many are listed with it. */
export const TASK_DOCUMENTS_MAX = 20;

/** The ids of the documents attached to a task, in the order they were attached. */
export function attachedDocumentIds(t: Pick<TaskRow, 'documents'>): string[] {
  try {
    const v = JSON.parse(t.documents ?? '[]') as unknown;
    return Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string') : [];
  } catch {
    return [];
  }
}

export interface TaskDocument { id: string; title: string; archived: boolean; attached: boolean }

/**
 * Documents handed over with a task: first those attached to it (`documents` of save_task), then, with
 * `mentions`, those its description, result or comments name by id. The addressee sees them in the task
 * itself (title and id; the body is one get away, which also counts the read). A document deleted for good
 * drops out of the list; one archived later stays, marked archived.
 */
export function taskDocuments(db: DB, t: TaskRow, opts: { mentions?: boolean } = { mentions: true }): TaskDocument[] {
  const attached = attachedDocumentIds(t);
  const byId = (ids: string[]) => ids.length
    ? new Map(all<{ id: string; title: string; archived_at: string | null }>(
        db,
        `SELECT id, title, archived_at FROM document WHERE member_id = ? AND id IN (${ids.map(() => '?').join(',')})`,
        t.member_id,
        ...ids,
      ).map((d) => [d.id, d]))
    : new Map<string, { id: string; title: string; archived_at: string | null }>();
  const found = byId(attached);
  const out: TaskDocument[] = attached.flatMap((id) => {
    const d = found.get(id);
    return d ? [{ id: d.id, title: d.title, archived: !!d.archived_at, attached: true }] : [];
  });
  if (opts.mentions && out.length < TASK_DOCUMENTS_MAX) {
    const texts = [t.description, t.result, ...all<{ body: string }>(db, 'SELECT body FROM task_comment WHERE task_id = ? ORDER BY rowid DESC LIMIT 200', t.id).map((c) => c.body)];
    const ids = [...new Set(texts.flatMap((x) => (x ?? '').match(DOC_ID) ?? []))].filter((id) => !found.has(id)).slice(0, 100);
    const named = [...byId(ids).values()]
      .sort((a, b) => a.title.localeCompare(b.title) || a.id.localeCompare(b.id))
      .slice(0, TASK_DOCUMENTS_MAX - out.length);
    out.push(...named.map((d) => ({ id: d.id, title: d.title, archived: !!d.archived_at, attached: false })));
  }
  return out;
}

/**
 * Checks the documents to attach: ids of this member's documents, at most TASK_DOCUMENTS_MAX, no duplicates.
 * A document that is newly attached must not be archived; one already attached may stay after it was archived.
 */
function normalizeTaskDocuments(db: DB, memberId: string, input: string[] | null | undefined, current: string[]): string[] | undefined {
  if (input === undefined) return undefined;
  if (input === null) return [];
  if (!Array.isArray(input)) throw invalid('documents must be a list of document ids');
  const ids = [...new Set(input.map((x) => String(x).trim()).filter(Boolean))];
  if (ids.length > TASK_DOCUMENTS_MAX) throw invalid(`at most ${TASK_DOCUMENTS_MAX} documents can be attached to a task`);
  for (const id of ids) {
    const d = get<{ archived_at: string | null }>(db, 'SELECT archived_at FROM document WHERE member_id = ? AND id = ?', memberId, id);
    if (!d) throw notFound('document', id);
    if (d.archived_at && !current.includes(id)) throw invalid(`document ${id} is archived; restore it before attaching it`);
  }
  return ids;
}

/** Reverse edges use the requested task's archive context and the same member scope. */
export function taskDependents(db: DB, task: TaskRow) {
  const rows = all<{ id: string; title: string; status: TaskStatus; total: number }>(db, `
    SELECT t.id, t.title, t.status, count(*) OVER () AS total
    FROM task_dependency d JOIN task t ON t.id = d.task_id
    WHERE d.depends_on_id = ? AND t.member_id = ? AND (? OR t.archived_at IS NULL)
    ORDER BY t.created_at, t.id LIMIT ?`, task.id, task.member_id, task.archived_at ? 1 : 0, LIMITS.listMax);
  const total = rows[0]?.total ?? 0;
  return {
    dependents: rows.map(({ id, title, status }) => ({ id, title, status })),
    ...(total > rows.length ? { more_dependents: total - rows.length } : {}),
  };
}

/** One bounded batch for the search page; no edge lookup for unreturned tasks. */
export function taskDependencyIds(db: DB, memberId: string, taskIds: string[]) {
  const result = new Map<string, string[]>();
  if (!taskIds.length) return result;
  const rows = all<{ task_id: string; depends_on_id: string }>(db, `
    SELECT d.task_id, d.depends_on_id FROM task_dependency d
    JOIN task prerequisite ON prerequisite.id = d.depends_on_id
    WHERE d.task_id IN (${taskIds.map(() => '?').join(',')}) AND prerequisite.member_id = ?
    ORDER BY d.task_id, d.depends_on_id`, ...taskIds, memberId);
  for (const { task_id, depends_on_id } of rows) {
    const edges = result.get(task_id) ?? [];
    edges.push(depends_on_id);
    result.set(task_id, edges);
  }
  return result;
}

function decodeCommentCursor(c: string): number {
  const n = /^c(\d+)$/.exec(c);
  if (!n) throw invalid('cursor is not a comments cursor from get(task)');
  return Number(n[1]);
}

function assertNoParentCycle(db: DB, taskId: string, parentId: string): void {
  if (taskId === parentId) throw invalid('a task cannot be its own parent');
  const hit = get(
    db,
    `WITH RECURSIVE up(id) AS (SELECT ? UNION SELECT t.parent_id FROM task t JOIN up ON t.id = up.id WHERE t.parent_id IS NOT NULL)
     SELECT 1 FROM up WHERE id = ?`,
    parentId,
    taskId,
  );
  if (hit) throw invalid('this parent would create a cycle in the task hierarchy');
}

function assertNoDependencyCycle(db: DB, taskId: string, dependsOn: string): void {
  if (taskId === dependsOn) throw invalid('a task cannot depend on itself');
  const hit = get(
    db,
    `WITH RECURSIVE reach(id) AS (SELECT ? UNION SELECT d.depends_on_id FROM task_dependency d JOIN reach ON d.task_id = reach.id)
     SELECT 1 FROM reach WHERE id = ?`,
    dependsOn,
    taskId,
  );
  if (hit) throw invalid(`depending on ${dependsOn} would create a dependency cycle`);
}

export function indexTask(db: DB, t: TaskRow): void {
  indexEntity(db, t.member_id, 'task', t.id, t.title, `${t.description}\n${t.result}\n${t.blocking_reason}\n${t.github_issue_url ?? ''}\n${fileLinksText(parseFileLinks(t.files))}`);
}

function validDate(d: string | null | undefined): void {
  if (d == null) return;
  if (!/^\d{4}-\d{2}-\d{2}(T[\d:.]+(Z|[+-]\d{2}:\d{2})?)?$/.test(d) || Number.isNaN(Date.parse(d))) throw invalid('due_date must be an ISO date, e.g. 2026-12-31');
}

export interface SaveTaskInput {
  id?: string;
  rev?: number;
  title?: string;
  description?: string;
  status?: TaskStatus;
  role?: string | null;
  project?: string | null;
  /**
   * Agent slug or id the task is addressed to, or "*" for any agent with the role. Omitted, empty or
   * null: the server picks the role's only agent, refuses a role with several, and leaves a role with
   * none unaddressed (#181).
   */
  for_agent?: string | null;
  /** Role slug that reviews the task (shown when status is in_review). Null clears it. */
  reviewer?: string | null;
  /** When true, the task appears in the owner's Inbox. */
  for_owner?: boolean;
  parent_id?: string | null;
  depends_on?: string[];
  priority?: Priority;
  due_date?: string | null;
  result?: string;
  blocking_reason?: string;
  /** Replaces the structured issue link. Null clears it. Omitted leaves it unchanged. */
  github_issue?: { repo?: string | null; number?: number | null; url?: string | null } | null;
  /** Replaces the Google Drive file links (#455). Null or [] clears them. Omitted leaves them unchanged. */
  files?: FileLinkInput[] | null;
  /** Replaces the attached documents (ids). Null or [] clears them. Omitted leaves them unchanged. */
  documents?: string[] | null;
  idempotency_key?: string;
}

/** Allocates the next per-project task number and bumps project.task_seq. */
function allocateTaskNumber(db: DB, projectId: string): number {
  run(db, 'UPDATE project SET task_seq = task_seq + 1 WHERE id = ?', projectId);
  const seq = get<{ task_seq: number }>(db, 'SELECT task_seq FROM project WHERE id = ?', projectId)?.task_seq;
  if (seq == null) throw notFound('project', projectId);
  return seq;
}

const GITHUB_ISSUE_PATH = /^\/([^/]+)\/([^/]+)\/issues\/(\d+)\/?$/;

/** Accepts the link the agent set. Does not read GitHub or the task description. */
export function normalizeGithubIssue(input: SaveTaskInput['github_issue']): GithubIssueLink | undefined {
  if (input === undefined) return undefined;
  if (input === null) return { repo: null, number: null, url: null };
  let repo = input.repo?.trim() ? input.repo.trim() : null;
  let number = input.number ?? null;
  let url = input.url?.trim() ? input.url.trim() : null;
  if (repo && !/^[\w.-]+\/[\w.-]+$/.test(repo)) throw invalid('github_issue.repo must be owner/name');
  if (number != null && (!Number.isSafeInteger(number) || number < 1)) throw invalid('github_issue.number must be a positive integer');
  if (url) {
    checkLen('github_issue.url', url, LIMITS.shortText);
    let parsed: URL;
    try {
      parsed = new URL(url);
    } catch {
      throw invalid('github_issue.url must be an http(s) URL');
    }
    if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') throw invalid('github_issue.url must be an http(s) URL');
    const host = parsed.hostname === 'www.github.com' ? 'github.com' : parsed.hostname;
    const match = host === 'github.com' ? GITHUB_ISSUE_PATH.exec(parsed.pathname) : null;
    if (match) {
      const fromUrl = { repo: `${match[1]}/${match[2]}`, number: Number(match[3]) };
      if (repo && repo !== fromUrl.repo) throw invalid('github_issue.repo does not match the issue URL');
      if (number != null && number !== fromUrl.number) throw invalid('github_issue.number does not match the issue URL');
      repo ??= fromUrl.repo;
      number ??= fromUrl.number;
      url = `https://github.com/${fromUrl.repo}/issues/${fromUrl.number}`;
    }
  }
  if (!url && repo && number != null) url = `https://github.com/${repo}/issues/${number}`;
  if (!repo && number == null && !url) return { repo: null, number: null, url: null };
  return { repo, number, url };
}

function emitDependentsUnblocked(db: DB, actor: Actor, finishedId: string): void {
  const dependents = all<{ task_id: string }>(db, 'SELECT task_id FROM task_dependency WHERE depends_on_id = ?', finishedId);
  for (const d of dependents) {
    const open = get<{ n: number }>(
      db,
      `SELECT count(*) AS n FROM task_dependency dd JOIN task t ON t.id = dd.depends_on_id WHERE dd.task_id = ? AND t.status NOT IN ('done','cancelled')`,
      d.task_id,
    )!;
    if (open.n === 0) {
      const t = get<TaskRow>(db, 'SELECT * FROM task WHERE id = ?', d.task_id);
      if (t && !FINISHED.includes(t.status)) {
        recordEvent(db, actor, 'task', t.id, 'task.unblocked', `All dependencies of task "${t.title}" are finished`, withOwnerRole(db, t.role_id, { role_id: t.role_id }));
      }
    }
  }
}

export function saveTask(db: DB, actor: Actor, input: SaveTaskInput, audit?: { reverts_event_id: number }) {
  checkLen('title', input.title, LIMITS.title);
  checkLen('description', input.description, LIMITS.text);
  checkLen('result', input.result, LIMITS.text);
  checkLen('blocking_reason', input.blocking_reason, LIMITS.shortText);
  const issue = normalizeGithubIssue(input.github_issue);
  const files = normalizeFileLinks(input.files);
  validDate(input.due_date);
  if (input.status && !TASK_STATUSES.includes(input.status)) throw invalid(`status must be one of ${TASK_STATUSES.join(', ')}`);
  if (input.priority && !PRIORITIES.includes(input.priority)) throw invalid(`priority must be one of ${PRIORITIES.join(', ')}`);
  if (input.depends_on && input.depends_on.length > 50) throw invalid('at most 50 dependencies');
  return tx(db, () => {
    const roleId = input.role === undefined ? undefined : input.role === null ? null : requireRole(db, actor.memberId, input.role).id;
    const projectId = input.project === undefined ? undefined : input.project === null ? null : requireProject(db, actor.memberId, input.project).id;
    const reviewerRoleId = input.reviewer === undefined ? undefined : input.reviewer === null ? null : requireRole(db, actor.memberId, input.reviewer).id;
    const forOwner = input.for_owner === undefined ? undefined : input.for_owner ? 1 : 0;
    if (input.parent_id) requireTask(db, actor.memberId, input.parent_id);
    for (const dep of input.depends_on ?? []) requireTask(db, actor.memberId, dep);
    const anyAgent = input.for_agent?.trim() === ANY_AGENT;
    const noAgentNamed = input.for_agent === null || input.for_agent?.trim() === '';
    let agentId = input.for_agent === undefined ? undefined : noAgentNamed || anyAgent ? null : requireTaskAgent(db, actor.memberId, input.for_agent!.trim());

    if (!input.id) {
      return idempotent(db, actor.memberId, input.idempotency_key, 'save_task', () => {
        if (!input.title?.trim()) throw invalid('title is required to create a task');
        if (anyAgent) assertAnyAgentHasRole(roleId ?? null);
        // Any agent may get a task of any work type (role); the role only picks the instruction it carries.
        if (!agentId && !anyAgent) agentId = soleCandidate(db, roleId ?? null, 'created');
        const status = input.status ?? 'open';
        if (status === 'blocked' && !input.blocking_reason) throw invalid('blocking_reason is required when status is blocked');
        if (status === 'done' && !input.result?.trim()) throw invalid(RESULT_REQUIRED);
        const newDocs = normalizeTaskDocuments(db, actor.memberId, input.documents, []);
        const id = newId('task');
        const at = now();
        const number = projectId ? allocateTaskNumber(db, projectId) : null;
        run(
          db,
          `INSERT INTO task (id, member_id, title, description, status, role_id, project_id, number, agent_id, parent_id, priority, due_date, result, blocking_reason,
             github_issue_repo, github_issue_number, github_issue_url, files, documents, reviewer_role_id, for_owner,
             created_by_kind, created_by_connection, created_by_role, blocked_at, assigned_at, closed_at, closed_by, rev, created_at, updated_at)
           VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,1,?,?)`,
          id,
          actor.memberId,
          input.title.trim(),
          input.description ?? '',
          status,
          roleId ?? null,
          projectId ?? null,
          number,
          agentId ?? null,
          input.parent_id ?? null,
          input.priority ?? 'normal',
          input.due_date ?? null,
          input.result ?? '',
          input.blocking_reason ?? '',
          issue?.repo ?? null,
          issue?.number ?? null,
          issue?.url ?? null,
          storeFileLinks(files ?? []),
          JSON.stringify(newDocs ?? []),
          reviewerRoleId ?? null,
          forOwner ?? 0,
          actor.kind,
          actor.connectionId ?? null,
          actor.role ?? null,
          status === 'blocked' ? at : null,
          agentId || roleId ? at : null,
          FINISHED.includes(status) ? at : null,
          FINISHED.includes(status) ? closedByOf(actor.kind, actor.agent) : null,
          at,
          at,
        );
        for (const dep of input.depends_on ?? []) {
          assertNoDependencyCycle(db, id, dep);
          run(db, 'INSERT OR IGNORE INTO task_dependency (task_id, depends_on_id) VALUES (?,?)', id, dep);
        }
        const t = requireTask(db, actor.memberId, id);
        indexTask(db, t);
        const version = recordTaskVersion(db, actor, null, t);
        recordEvent(db, actor, 'task', id, 'task.created', `Task "${t.title}" created${roleId ? ` for ${slugOf(db, 'role', roleId)}` : ''}`, withOwnerRole(db, t.role_id, {
          role_id: t.role_id,
          project_id: t.project_id,
          status: t.status,
          version,
          from_role: actor.role ?? null,
          before: { exists: false },
          after: { exists: true, status: t.status, priority: t.priority },
        }));
        if (t.role_id || t.agent_id) recordEvent(db, actor, 'task', id, 'task.assigned', assignedText(db, t), withOwnerRole(db, t.role_id, { role_id: t.role_id, for_agent: slugOf(db, 'agent', t.agent_id), from_role: actor.role ?? null }));
        // Re-read: the creation event records the creating agent on the row (from_agent).
        return taskView(db, requireTask(db, actor.memberId, id));
      });
    }

    const t = requireTask(db, actor.memberId, input.id);
    // Its creator, the agent it is addressed to or that claimed it, the orchestrator and the owner may change a
    // task, including handing it to another agent; anyone may comment. A stalled claimed task can be handed on.
    assertCanChangeTask(db, actor, t);
    checkRev('task', t.id, t.rev, input.rev);
    const roleChanging = roleId !== undefined && roleId !== t.role_id;
    // After the permission checks (#180): a change of role or address must leave the task addressed
    // when its role has several agents (#181). Other edits of an existing unaddressed task are not re-checked.
    {
      const nextRole = roleId === undefined ? t.role_id : roleId;
      if (anyAgent) assertAnyAgentHasRole(nextRole);
      else if (agentId === null && (roleChanging || t.agent_id !== null)) agentId = soleCandidate(db, nextRole, 'changed');
      else if (agentId === undefined && roleChanging && t.agent_id === null) agentId = soleCandidate(db, nextRole, 'changed');
    }
    const changes: Record<string, { from: unknown; to: unknown }> = {};
    const sets: string[] = [];
    const vals: unknown[] = [];
    const setField = (col: keyof TaskRow, value: unknown) => {
      if (value === undefined || value === t[col]) return;
      // Retain structured fields for compensation but don't duplicate task free text.
      if (col === 'title' || col === 'description' || col === 'result' || col === 'blocking_reason') {
        changes[col] = { from: { characters: String(t[col] ?? '').length }, to: { characters: String(value ?? '').length } };
      } else {
        changes[col] = { from: t[col], to: value };
      }
      sets.push(`${col} = ?`);
      vals.push(value);
    };
    if (input.title !== undefined && !input.title.trim()) throw invalid('title must not be empty');
    setField('title', input.title?.trim());
    setField('description', input.description);
    setField('status', input.status);
    setField('role_id', roleId);
    if (projectId !== undefined && projectId !== t.project_id) {
      setField('project_id', projectId);
      if (projectId) setField('number', allocateTaskNumber(db, projectId));
      else setField('number', null);
    }
    setField('agent_id', agentId);
    setField('reviewer_role_id', reviewerRoleId);
    setField('for_owner', forOwner);
    if (input.parent_id !== undefined && input.parent_id !== t.parent_id) {
      if (input.parent_id) assertNoParentCycle(db, t.id, input.parent_id);
      setField('parent_id', input.parent_id);
    }
    setField('priority', input.priority);
    setField('due_date', input.due_date);
    setField('result', input.result);
    setField('blocking_reason', input.blocking_reason);
    if (issue) {
      setField('github_issue_repo', issue.repo);
      setField('github_issue_number', issue.number);
      setField('github_issue_url', issue.url);
    }
    const docsBefore = attachedDocumentIds(t);
    const docsNext = normalizeTaskDocuments(db, actor.memberId, input.documents, docsBefore);
    if (docsNext && JSON.stringify(docsNext) !== JSON.stringify(docsBefore)) {
      changes.documents = { from: docsBefore, to: docsNext };
      sets.push('documents = ?');
      vals.push(JSON.stringify(docsNext));
    }
    if (files) {
      const next = storeFileLinks(files);
      // The log keeps counts; the links themselves are in the task's versions.
      if (next !== storeFileLinks(parseFileLinks(t.files))) {
        changes.files = { from: { files: parseFileLinks(t.files).length }, to: { files: files.length } };
        sets.push('files = ?');
        vals.push(next);
      }
    }
    const newStatus = input.status ?? t.status;
    if (newStatus === 'blocked' && !(input.blocking_reason ?? t.blocking_reason)) throw invalid('blocking_reason is required when status is blocked');
    // A task is done when it says what came of it: closing as done, or clearing the result of a done task, needs one.
    if (newStatus === 'done' && (newStatus !== t.status || input.result !== undefined) && !(input.result ?? t.result).trim()) {
      throw invalid(RESULT_REQUIRED);
    }
    const at = now();
    // Blocked-since moves only when the task enters or leaves Blocked, not on an edit of a blocked task (#473).
    if (newStatus !== t.status) sets.push('blocked_at = ?'), vals.push(newStatus === 'blocked' ? at : null);
    // Who closed the task and when are recorded as they happen, not inferred later from the last edit.
    if (newStatus !== t.status && (FINISHED.includes(newStatus) || FINISHED.includes(t.status))) {
      const closing = FINISHED.includes(newStatus);
      sets.push('closed_at = ?', 'closed_by = ?');
      vals.push(closing ? at : null, closing ? closedByOf(actor.kind, actor.agent) : null);
    }
    const addressChanged = agentId !== undefined && agentId !== t.agent_id;
    // A new addressee or work type is a new assignment: what the server saw happen to the task before it (an
    // earlier delivery, read or claim by the same agent) says nothing about this one.
    if (addressChanged || roleChanging) {
      const nextAgent = agentId === undefined ? t.agent_id : agentId;
      const nextRole = roleId === undefined ? t.role_id : roleId;
      sets.push('assigned_at = ?');
      vals.push(nextAgent || nextRole ? at : null);
      run(db, 'DELETE FROM task_trace WHERE task_id = ?', t.id);
    }
    const resetClaimOnReaddress = addressChanged && !!(t.claimed_by || t.claimed_agent);
    if (resetClaimOnReaddress && t.status === 'in_progress' && input.status === undefined) {
      setField('status', 'open');
    }
    if ((input.status === 'open' && t.status !== 'open') || resetClaimOnReaddress) {
      sets.push('claimed_by = NULL', 'claimed_role = NULL', 'claimed_agent = NULL');
    }
    let depsChanged = false;
    if (input.depends_on) {
      const before = all<{ depends_on_id: string }>(db, 'SELECT depends_on_id FROM task_dependency WHERE task_id = ?', t.id).map((r) => r.depends_on_id).sort();
      const after = [...new Set(input.depends_on)].sort();
      if (JSON.stringify(before) !== JSON.stringify(after)) {
        run(db, 'DELETE FROM task_dependency WHERE task_id = ?', t.id);
        for (const dep of after) {
          assertNoDependencyCycle(db, t.id, dep);
          run(db, 'INSERT INTO task_dependency (task_id, depends_on_id) VALUES (?,?)', t.id, dep);
        }
        changes.depends_on = { from: before, to: after };
        depsChanged = true;
      }
    }
    if (sets.length === 0 && !depsChanged) return { ...taskView(db, t), unchanged: true };
    sets.push('rev = rev + 1', 'updated_at = ?');
    vals.push(at, t.id);
    run(db, `UPDATE task SET ${sets.join(', ')} WHERE id = ?`, ...vals);
    const u = requireTask(db, actor.memberId, t.id);
    indexTask(db, u);
    const version = recordTaskVersion(db, actor, t, u);
    // A handback or subsequent closing wakes the named creator through this task.updated.
    const creatorAgent = handbackCreator(db, actor, t, u);
    // A repeated closing goes to its participant(s), not unrelated holders of an unaddressed work type.
    const repeatCloseAssignee = creatorAgent && !FINISHED.includes(t.status) && FINISHED.includes(u.status)
      ? taskAssignee(db, u)?.agent : null;
    recordEvent(db, actor, 'task', t.id, 'task.updated', `Task "${u.title}" updated: ${Object.keys(changes).join(', ')}${version ? ` (version ${version})` : ''}`, withOwnerRole(db, u.role_id, {
      role_id: u.role_id,
      project_id: u.project_id,
      changes,
      ...(version ? { version } : {}),
      ...(creatorAgent ? { creator_agent: creatorAgent } : {}),
      ...(repeatCloseAssignee ? { assignee_agent: repeatCloseAssignee } : {}),
      ...audit,
    }));
    // A new work type or a new addressee is a new assignment: the addressee is woken as on creation.
    if ((changes.role_id && u.role_id) || (changes.agent_id && u.agent_id)) {
      recordEvent(db, actor, 'task', t.id, 'task.assigned', assignedText(db, u), withOwnerRole(db, u.role_id, { role_id: u.role_id, for_agent: slugOf(db, 'agent', u.agent_id), from_role: actor.role ?? null }));
    }
    if (resetClaimOnReaddress) {
      recordEvent(db, actor, 'task', t.id, 'task.claim_reset', `Claim on task "${u.title}" was cleared after it was re-addressed`, withOwnerRole(db, u.role_id, {
        role_id: u.role_id,
        claimed_agent: t.claimed_agent,
        claimed_by: t.claimed_by,
        for_agent: slugOf(db, 'agent', u.agent_id),
      }));
    }
    if (changes.status && FINISHED.includes(u.status) && !FINISHED.includes(t.status)) {
      emitDependentsUnblocked(db, actor, u.id);
      noticeTaskClosed(db, actor, u);
    }
    return taskView(db, u);
  });
}

/** The refusal for a task closed as done without saying what came of it. */
export const RESULT_REQUIRED = 'result is required when status is done: say what came of the task (what was done, where it is, what is left); use cancelled for a task that was dropped';

/** The one explicit value for "any agent with the task's role" (#181). */
export const ANY_AGENT = '*';

function assertAnyAgentHasRole(roleId: string | null): void {
  if (!roleId) throw invalid('for_agent "*" means any agent with the task\'s role, and this task has no role: pass role as well, or name an agent');
}

/**
 * The address for a task whose caller named no agent: the role's only agent, or none when the role
 * has no agents. A role with several agents is refused, so such a task is never left unaddressed in silence.
 */
function soleCandidate(db: DB, roleId: string | null, verb: 'created' | 'changed'): string | null {
  if (!roleId) return null;
  const candidates = roleCandidateAgents(db, roleId);
  if (candidates.length === 0) return null;
  if (candidates.length === 1) return candidates[0]!.id;
  const role = slugOf(db, 'role', roleId);
  const slugs = candidates.map((c) => c.slug);
  throw new DomainError(
    'invalid',
    `role "${role}" has more than one agent (${slugs.join(', ')}); pass for_agent with one of these slugs, or for_agent "*" for any of them. Nothing was ${verb}.`,
    { role, candidates: slugs },
  );
}

function requireTaskAgent(db: DB, memberId: string, ref: string): string {
  const a = get<{ id: string; slug: string; archived_at: string | null }>(db, 'SELECT id, slug, archived_at FROM agent WHERE member_id = ? AND (id = ? OR slug = ?)', memberId, ref, ref);
  if (!a) throw invalid(`agent not found: ${ref}`);
  if (a.archived_at) throw invalid(`agent "${a.slug}" is archived`);
  return a.id;
}

function assignedText(db: DB, t: TaskRow): string {
  const to = [slugOf(db, 'agent', t.agent_id), slugOf(db, 'role', t.role_id)].filter(Boolean).join(' as ');
  return `Task "${t.title}" assigned to ${to}`;
}

/** When the task was last claimed, from the log. */
export function claimedAt(db: DB, taskId: string): string | null {
  return get<{ at: string }>(db, "SELECT at FROM event WHERE entity_type = 'task' AND entity_id = ? AND action = 'task.claimed' ORDER BY id DESC LIMIT 1", taskId)?.at ?? null;
}

/** Atomic claim: only one caller can move an open, unclaimed task to in_progress. */
export function claimTask(db: DB, actor: Actor, input: { id: string; role?: string }) {
  return tx(db, () => {
    const t = requireTask(db, actor.memberId, input.id);
    // A repeated wake (the same webhook twice, a retry, a new session) must not start the work again.
    if (t.claimed_by && actor.kind === 'agent' && actor.agent && t.claimed_agent === actor.agent && t.status === 'in_progress') {
      throw new DomainError('conflict', `task ${t.id} is already claimed by you (agent "${actor.agent}") since ${claimedAt(db, t.id) ?? t.updated_at}; it is in progress, do not start it again`, {
        status: t.status,
        claimed_by_you: true,
        claimed_at: claimedAt(db, t.id) ?? t.updated_at,
      });
    }
    const addressed = slugOf(db, 'agent', t.agent_id);
    // A call that names no agent is not the addressee either: a bot that forgot to pass agent must not take another agent's task.
    if (addressed && actor.kind === 'agent' && actor.agent !== addressed) {
      throw taskHandlerConflict(t.id, 'addressed', addressed, actor);
    }
    const assign = input.role
      ? requireRole(db, actor.memberId, input.role)
      : actor.role
        ? findRole(db, actor.memberId, actor.role)
        : undefined;
    const res = run(
      db,
      `UPDATE task SET status = 'in_progress', claimed_by = ?, claimed_role = ?, claimed_agent = ?, role_id = COALESCE(role_id, ?), rev = rev + 1, updated_at = ?
       WHERE id = ? AND status = 'open' AND claimed_by IS NULL AND archived_at IS NULL`,
      actor.connectionId ?? 'owner',
      actor.role ?? input.role ?? null,
      actor.agent ?? null,
      assign?.id ?? null,
      now(),
      t.id,
    );
    if (Number(res.changes) !== 1) {
      const cur = requireTask(db, actor.memberId, t.id);
      throw new DomainError('conflict', `task ${t.id} cannot be claimed: status is ${cur.status}${cur.claimed_by ? ', already claimed' : ''}${cur.archived_at ? ', archived' : ''}`, {
        status: cur.status,
      });
    }
    const u = requireTask(db, actor.memberId, t.id);
    const version = recordTaskVersion(db, actor, t, u);
    recordEvent(db, actor, 'task', t.id, 'task.claimed', `Task "${u.title}" claimed${version ? ` (version ${version})` : ''}`, withOwnerRole(db, u.role_id, {
      role_id: u.role_id, version, before: { status: t.status, claimed: false }, after: { status: u.status, claimed: true },
    }));
    return taskView(db, u);
  });
}

export function commentTask(db: DB, actor: Actor, input: { id: string; body: string; files?: FileLinkInput[]; kind?: TaskCommentKind; recipient?: TaskCommentRecipient; idempotency_key?: string }) {
  checkLen('body', input.body, LIMITS.comment);
  if (!input.body?.trim()) throw invalid('comment body must not be empty');
  const kind = input.kind ?? 'comment';
  if (!TASK_COMMENT_KINDS.includes(kind)) throw invalid('unknown task comment kind');
  if (input.recipient && !TASK_COMMENT_RECIPIENTS.includes(input.recipient)) throw invalid('unknown task comment recipient');
  if (kind === 'question' && !input.recipient) throw invalid('a question needs a recipient (owner, requester or assignee)');
  if (input.recipient && kind !== 'question' && kind !== 'handoff') throw invalid('recipient applies to questions and handoffs');
  const files = normalizeFileLinks(input.files) ?? [];
  return tx(db, () =>
    idempotent(db, actor.memberId, input.idempotency_key, 'comment_task', () => {
      const t = requireTask(db, actor.memberId, input.id);
      const requested = input.recipient ?? (kind === 'handoff' ? 'requester' : null);
      // Store the effective owner destination explicitly so an owner question is still distinguished
      // from a question for an agent after a new session or an export/import.
      const recipient = (requested === 'requester' && taskCreator(db, t)?.kind === 'owner')
        || (requested === 'assignee' && (taskAssignee(db, t)?.kind === 'owner' || (t.for_owner === 1 && !taskAssignee(db, t)))) ? 'owner' : requested;
      const id = newId('cmt');
      run(
        db,
        'INSERT INTO task_comment (id, member_id, task_id, body, files, kind, recipient, actor_kind, connection_id, connection_name, claimed_role, agent, created_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)',
        id,
        actor.memberId,
        t.id,
        input.body,
        storeFileLinks(files),
        kind,
        recipient,
        actor.kind,
        actor.connectionId ?? null,
        actor.connectionName ?? null,
        actor.role ?? null,
        actor.agent ?? null,
        now(),
      );
      recordEvent(db, actor, 'task', t.id, 'task.commented', `Comment on task "${t.title}"`, withOwnerRole(db, t.role_id, { role_id: t.role_id, comment_id: id, from_role: actor.role ?? null, comment_kind: kind, ...(recipient ? { recipient } : {}), ...(recipient === 'owner' && actor.kind !== 'owner' ? { for_owner: true } : {}), ...(files.length ? { files: files.length } : {}), ...taskCommentNoticeData(db, actor, t) }));
      return { comment_id: id, task_id: t.id, kind, recipient, ...(files.length ? { files } : {}) };
    }),
  );
}

/**
 * The owner marks a task's conversation as read (#446), up to `upTo`: the id of the last comment the
 * owner saw, or null when the task showed no comments. A comment after that one stays unread, so one
 * that arrives while the page is open keeps the task in the Inbox "Needs you" group. The mark only
 * moves forward: an older `upTo` than the stored one changes nothing. Owner-only: not an MCP tool.
 * Not versioned and not indexed (neither the version text nor the search text changes), and `rev`
 * and `updated_at` stay, so an agent's next save does not conflict; the event is logged in the same
 * transaction.
 */
export function markTaskRead(db: DB, actor: Actor, id: string, upTo: string | null) {
  if (actor.kind !== 'owner') throw new DomainError('forbidden', 'Only the owner can mark a task as read');
  if (upTo !== null && typeof upTo !== 'string') throw invalid('up_to must be the id of the last comment shown, or null when the task has no comments');
  return tx(db, () => {
    const t = requireTask(db, actor.memberId, id);
    const position = (commentId: string | null) =>
      commentId == null ? 0 : get<{ n: number }>(db, 'SELECT rowid AS n FROM task_comment WHERE id = ? AND task_id = ?', commentId, t.id)?.n ?? null;
    const wanted = position(upTo);
    if (wanted == null) throw invalid(`up_to is not a comment on task ${t.id}`);
    const current = t.owner_read_at == null ? -1 : (position(t.owner_read_comment_id) ?? 0);
    if (wanted <= current) return { task_id: t.id, owner_read_at: t.owner_read_at, up_to: t.owner_read_comment_id, unchanged: true };
    const at = now();
    run(db, 'UPDATE task SET owner_read_at = ?, owner_read_comment_id = ? WHERE id = ?', at, upTo, t.id);
    recordEvent(db, actor, 'task', t.id, 'task.read', `Owner marked task "${t.title}" as read`, {
      before: { owner_read_at: t.owner_read_at, up_to: t.owner_read_comment_id }, after: { owner_read_at: at, up_to: upTo },
    });
    return { task_id: t.id, owner_read_at: at, up_to: upTo };
  });
}

// ---------- checkpoints ----------

export function writeCheckpoint(db: DB, actor: Actor, input: { role: string; project?: string; done: string; stopped_at: string; next: string; idempotency_key?: string }) {
  for (const f of ['done', 'stopped_at', 'next'] as const) {
    checkLen(f, input[f], LIMITS.text);
    if (!input[f]?.trim()) throw invalid(`${f} must not be empty`);
  }
  return tx(db, () =>
    idempotent(db, actor.memberId, input.idempotency_key, 'checkpoint', () => {
      const role = requireRole(db, actor.memberId, input.role);
      const project = input.project ? requireProject(db, actor.memberId, input.project) : undefined;
      const id = newId('chk');
      const at = now();
      run(
        db,
        `INSERT INTO checkpoint (id, member_id, role_id, project_id, done, stopped_at, next, actor_kind, connection_id, connection_name, claimed_role, agent, created_at)
         VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)`,
        id,
        actor.memberId,
        role.id,
        project?.id ?? null,
        input.done,
        input.stopped_at,
        input.next,
        actor.kind,
        actor.connectionId ?? null,
        actor.connectionName ?? null,
        actor.role ?? role.slug,
        actor.agent ?? null,
        at,
      );
      recordEvent(db, actor, 'checkpoint', id, 'checkpoint.created', `Checkpoint for ${role.slug}${project ? ` / ${project.slug}` : ''}`, withOwnerRole(db, role.id, {
        role_id: role.id,
        project_id: project?.id ?? null,
      }));
      return { id, role: role.slug, project: project?.slug ?? null, created_at: at };
    }),
  );
}

export function lastCheckpoint(db: DB, memberId: string, roleId: string, projectId?: string, agent?: string) {
  return get<Record<string, unknown>>(
    db,
    `SELECT c.id, c.done, c.stopped_at, c.next, c.created_at, c.connection_name, c.agent, p.slug AS project
     FROM checkpoint c LEFT JOIN project p ON p.id = c.project_id
     WHERE c.member_id = ? AND c.role_id = ? ${projectId ? 'AND c.project_id = ?' : ''} ${agent ? 'AND c.agent = ?' : ''} ORDER BY c.created_at DESC, c.rowid DESC LIMIT 1`,
    ...[memberId, roleId, ...(projectId ? [projectId] : []), ...(agent ? [agent] : [])],
  );
}
