import { all, get, type DB } from '../db/db.ts';
import { actorLabel, currentSlug, LIMITS, parseEvent } from '../domain/core.ts';
import { parseFileLinks } from '../domain/files.ts';
import { reviewCommentView, type ReviewCommentRow } from '../domain/reviews.ts';
import { agentRequestIds, taskSummary, type TaskRow } from '../domain/tasks.ts';
import { OWNER_ONLY_ACTIONS } from '../domain/views.ts';
import { CRITICAL_ACTIONS } from './owner-views.ts';

/**
 * The owner's Inbox (#446, #370, redesign spec 2.5 and 3.2). "Needs you" holds exactly what the badge
 * counts: tasks for the owner where an agent spoke last, agent replies on tasks the owner commented
 * on, answered review threads,. Changes to working rules and role instructions are not here (#503): they are read in each agent's card. Each
 * section lists at most LIMITS.listMax items, longest waiting first, with its exact total. Blocked
 * tasks, Waiting on agents and Other changes are listed too, without counting in the badge, so the
 * Inbox page needs one request.
 */

const EXCERPT = 280;
const FINISHED = ['done', 'cancelled'];
/** How many of the other (not rule) changes the Inbox shows: the newest ones (spec 3.2, Other changes). */
const OTHER_CHANGES_SHOWN = 10;

type InboxCandidate = TaskRow & {
  owner_last: number | null;
  agent_last: number | null;
  read_last: number | null;
  agent_last_id: string | null;
  agent_last_at: string | null;
  agent_last_body: string | null;
  agent_last_files: string | null;
  agent_last_agent: string | null;
  agent_last_role: string | null;
  agent_last_connection: string | null;
  agent_last_kind: string | null;
  agent_last_recipient: string | null;
  review_since: string | null;
};

export type NeedsYouReason = 'task_for_you' | 'reply';

const excerpt = (text: string) => (text.length > EXCERPT ? `${text.slice(0, EXCERPT - 1)}…` : text);
const time = (at: string | null) => (at ? Date.parse(at) : Number.NaN);

/**
 * Tasks with the latest unread explicit question/handoff for the owner, otherwise the latest
 * ordinary/owner-directed agent comment, and the owner's reply and read positions. An ordinary
 * comment from a legacy agent must not hide an outstanding owner decision. Comment order is insertion order (rowid); each figure is read per task through the
 * (task_id, actor_kind) index, so only the comments of the tasks asked for are read. `scope` narrows
 * the tasks (a SQL condition on `t`).
 */
function candidates(db: DB, memberId: string, scope: string, ...vals: unknown[]): InboxCandidate[] {
  return all<InboxCandidate>(db, `
    SELECT c.*, ac.id AS agent_last_id, ac.created_at AS agent_last_at, ac.body AS agent_last_body, ac.files AS agent_last_files, ac.agent AS agent_last_agent,
      ac.claimed_role AS agent_last_role, ac.connection_name AS agent_last_connection,
      ac.kind AS agent_last_kind, ac.recipient AS agent_last_recipient
    FROM (
      SELECT p.*, coalesce(
        (SELECT max(qc.rowid) FROM task_comment qc WHERE qc.task_id = p.id AND qc.actor_kind <> 'owner'
          AND qc.kind IN ('question','handoff') AND qc.recipient = 'owner'
          AND qc.rowid > max(coalesce(p.owner_last, 0), coalesce(p.read_last, 0))),
        (SELECT max(xc.rowid) FROM task_comment xc WHERE xc.task_id = p.id AND xc.actor_kind <> 'owner'
          AND (xc.kind = 'comment' OR (xc.kind IN ('question','handoff') AND xc.recipient = 'owner')))
      ) AS agent_last
      FROM (
        SELECT t.*,
          (SELECT max(oc.rowid) FROM task_comment oc WHERE oc.task_id = t.id AND oc.actor_kind = 'owner') AS owner_last,
          (SELECT rc.rowid FROM task_comment rc WHERE rc.id = t.owner_read_comment_id AND rc.task_id = t.id) AS read_last,
          CASE WHEN t.status = 'in_review' THEN (
            SELECT e.at FROM event e WHERE e.entity_type = 'task' AND e.entity_id = t.id AND e.action = 'task.updated'
              AND json_extract(e.data, '$.changes.status.to') = 'in_review' ORDER BY e.id DESC LIMIT 1
          ) END AS review_since
        FROM task t WHERE t.member_id = ? AND t.archived_at IS NULL AND (${scope})
      ) p
    ) c LEFT JOIN task_comment ac ON ac.rowid = c.agent_last`, memberId, ...vals);
}

/**
 * Why a task is in "Needs you", or null.
 * - task_for_you: for the owner, not done or cancelled, an agent spoke last (an agent comment after
 *   the owner's latest one; with no comments, the task was created by someone other than the owner),
 *   and not marked read since.
 * - reply: the owner commented, an agent commented after the owner's latest comment, and not marked
 *   read since. A task that is both counts once, as task_for_you.
 * "Read since" compares comment positions, not times: a read covers the comments up to the one the
 * owner last saw (none when it saw none), so a later comment is unread even within the same millisecond.
 */
/** The requester is the owner when no agent reviewer was designated; an explicit for_owner flag also routes review here. */
function ownerReview(t: Pick<TaskRow, 'status' | 'for_owner' | 'created_by_kind' | 'reviewer_role_id'>): boolean {
  return t.status === 'in_review' && (t.for_owner === 1 || (t.created_by_kind === 'owner' && !t.reviewer_role_id));
}

function needsYou(t: InboxCandidate): { reason: NeedsYouReason; since: string } | null {
  // Review is a task state, not an unread message. Looking at it never approves it.
  if (ownerReview(t)) return { reason: 'task_for_you', since: t.review_since ?? t.updated_at };
  const agentAfterOwner = t.agent_last != null && (t.owner_last == null || t.agent_last > t.owner_last);
  const read = t.owner_read_at != null;
  let since: string | null = null;
  if (t.agent_last != null) {
    if (!read || t.agent_last > (t.read_last ?? 0)) since = t.agent_last_at;
  } else if (t.owner_last == null && t.created_by_kind !== 'owner' && !read) {
    since = t.created_at;
  }
  if (since == null) return null;
  if (t.agent_last_recipient === 'owner' && agentAfterOwner) return { reason: 'task_for_you', since };
  if (t.for_owner === 1 && !FINISHED.includes(t.status) && (agentAfterOwner || (t.agent_last == null && t.owner_last == null))) {
    return { reason: 'task_for_you', since };
  }
  if (t.owner_last != null && agentAfterOwner) return { reason: 'reply', since };
  return null;
}

/** The display name of a named agent ("Ada"), or null when the slug names no agent of this workspace. */
function agentName(db: DB, memberId: string, slug: string | null): string | null {
  if (!slug) return null;
  return get<{ name: string }>(db, 'SELECT name FROM agent WHERE member_id = ? AND slug = ?', memberId, currentSlug(db, memberId, slug))?.name ?? null;
}

/** Who created the task, for "from Ada · Grok" on an Inbox row; null when the owner created it. */
function taskOrigin(db: DB, t: TaskRow) {
  if (t.created_by_kind === 'owner') return null;
  const platform = t.created_by_connection
    ? get<{ name: string }>(db, 'SELECT name FROM connection WHERE client_id = ?', t.created_by_connection)?.name ?? null
    : null;
  return { agent: t.creator_agent, name: agentName(db, t.member_id, t.creator_agent), platform, role: t.created_by_role };
}

/** The task's project name, and whether it is a personal project: its row carries a "Personal" tag (#442). */
function projectFacts(db: DB, t: TaskRow): { project_name: string | null; personal: boolean } {
  const p = t.project_id ? get<{ name: string; kind: string }>(db, 'SELECT name, kind FROM project WHERE id = ?', t.project_id) : undefined;
  return { project_name: p?.name ?? null, personal: p?.kind === 'personal' };
}

function inboxTaskRow(db: DB, t: InboxCandidate, since: string | null, agentRequest: boolean) {
  return {
    ...taskSummary(db, t, agentRequest),
    ...projectFacts(db, t),
    from: taskOrigin(db, t),
    waiting_since: since,
    owner_review: ownerReview(t),
    owner_read_at: t.owner_read_at,
    owner_read_up_to: t.owner_read_comment_id,
    description: excerpt(t.description),
    latest_agent_comment: t.agent_last == null ? null : {
      // The comment the row shows, which "Mark as read" sends as up_to (#370).
      id: t.agent_last_id,
      kind: t.agent_last_kind,
      recipient: t.agent_last_recipient,
      body: excerpt(t.agent_last_body ?? ''),
      // Google Drive links on that comment (#455), so a reply that is mostly a shared file is not lost.
      files: parseFileLinks(t.agent_last_files),
      agent: t.agent_last_agent,
      agent_name: agentName(db, t.member_id, t.agent_last_agent),
      claimed_role: t.agent_last_role,
      connection_name: t.agent_last_connection,
      created_at: t.agent_last_at,
    },
  };
}

/** Blocked tasks, longest blocked first (since the task became blocked, #473), with the blocking reason (spec 3.2). Not counted in the badge. */
function blockedTasks(db: DB, memberId: string) {
  const where = "member_id = ? AND archived_at IS NULL AND status = 'blocked'";
  const total = get<{ n: number }>(db, `SELECT count(*) AS n FROM task WHERE ${where}`, memberId)!.n;
  const rows = all<TaskRow>(db, `SELECT * FROM task WHERE ${where} ORDER BY julianday(coalesce(blocked_at, updated_at)), id LIMIT ?`, memberId, LIMITS.listMax);
  const requests = agentRequestIds(db, rows);
  return {
    total,
    items: rows.map((t) => ({
      ...taskSummary(db, t, requests.has(t.id)),
      ...projectFacts(db, t),
      from: taskOrigin(db, t),
      blocking_reason: t.blocking_reason,
      waiting_since: t.blocked_at ?? t.updated_at,
    })),
  };
}

type ChangeEvent = ReturnType<typeof parseEvent>;
const changeItem = (e: ChangeEvent) => ({
  id: e.id,
  at: e.at,
  by: actorLabel(e),
  agent: e.agent ?? null,
  claimed_role: e.claimed_role,
  action: e.action,
  entity_type: e.entity_type,
  entity_id: e.entity_id,
  summary: e.summary,
  version: (e.data as { version?: number }).version ?? null,
});

/** Inbox state of one task for its owner page: when it was read, up to which comment, and why it is in Needs you. */
export function taskInboxState(db: DB, memberId: string, taskId: string) {
  // An archived task is never in Needs you, but keeps its read mark.
  const t = candidates(db, memberId, 't.id = ?', taskId)[0];
  const mark = get<{ owner_read_at: string | null; owner_read_comment_id: string | null }>(db,
    'SELECT owner_read_at, owner_read_comment_id FROM task WHERE member_id = ? AND id = ?', memberId, taskId);
  return {
    owner_read_at: mark?.owner_read_at ?? null,
    owner_read_up_to: mark?.owner_read_comment_id ?? null,
    needs_you: t ? (needsYou(t)?.reason ?? null) : null,
    owner_review: !!t && ownerReview(t),
  };
}

/** Title of a review comment's target, for the Inbox rows and the reviews list. */
export function reviewTargetTitle(db: DB, memberId: string, type: string, id: string): string | null {
  const table = { rules: 'rules', role: 'role', project: 'project', document: 'document', routine: 'routine' } as const;
  if (!Object.hasOwn(table, type)) return null;
  const source = table[type as keyof typeof table];
  const col = source === 'rules' || source === 'document' ? 'title' : 'name';
  return get<{ title: string }>(db, `SELECT ${col} AS title FROM ${source} WHERE member_id = ? AND id = ?`, memberId, id)?.title ?? null;
}

/**
 * Review threads in one status, longest waiting first, with the exact total. An answered thread waits
 * on the owner since the agent's latest reply (when it was marked answered without a reply, since
 * that change); an open thread of the owner waits on agents since the owner's latest word.
 */
function reviewThreads(db: DB, memberId: string, which: 'answered' | 'open') {
  const waitingSince = which === 'answered'
    ? `coalesce((SELECT max(r.created_at) FROM review_reply r WHERE r.comment_id = c.id AND r.actor_kind <> 'owner'), c.updated_at)`
    : `max(c.created_at, coalesce((SELECT max(r.created_at) FROM review_reply r WHERE r.comment_id = c.id AND r.actor_kind = 'owner'), c.created_at))`;
  const where = `c.member_id = ? AND c.status = ?${which === 'open' ? " AND c.actor_kind = 'owner'" : ''}`;
  const total = get<{ n: number }>(db, `SELECT count(*) AS n FROM review_comment c WHERE ${where}`, memberId, which)!.n;
  const rows = all<ReviewCommentRow & { waiting_since: string }>(db,
    `SELECT c.*, ${waitingSince} AS waiting_since FROM review_comment c WHERE ${where}
     ORDER BY julianday(waiting_since), c.id LIMIT ?`, memberId, which, LIMITS.listMax);
  return {
    total,
    items: rows.map(({ waiting_since, ...c }) => ({
      ...withAgentNames(db, memberId, reviewCommentView(db, c as ReviewCommentRow, { replies: true })),
      target_title: reviewTargetTitle(db, memberId, c.target_type, c.target_id),
      waiting_since,
    })),
  };
}

/**
 * A review thread for the owner API, with each agent author's display name (`agent_name`, null when the agent
 * is no longer in the workspace), so a card reads "Ada · Grok", not the slug. MCP views stay as they are.
 */
export function withAgentNames<A extends { agent?: string }, V extends { author: A; replies?: { author: A }[] }>(db: DB, memberId: string, view: V): V {
  const named = (a: A) => (a.agent ? { ...a, agent_name: agentName(db, memberId, a.agent) } : a);
  return { ...view, author: named(view.author), ...(view.replies ? { replies: view.replies.map((r) => ({ ...r, author: named(r.author) })) } : {}) };
}


/**
 * The Inbox badge: the "Needs you" count and nothing else (#473). The dashboard asks for it on every
 * navigation, so it skips the lists, the blocked tasks and the other-changes feed that the Inbox page reads.
 */
export function ownerInboxCount(db: DB, memberId: string): number {
  const tasks = candidates(db, memberId, `(t.for_owner = 1 AND t.status NOT IN ('done','cancelled'))
    OR (t.status = 'in_review' AND t.created_by_kind = 'owner' AND t.reviewer_role_id IS NULL)
    OR EXISTS (SELECT 1 FROM task_comment oc WHERE oc.task_id = t.id
      AND (oc.actor_kind = 'owner' OR (oc.kind IN ('question','handoff') AND oc.recipient = 'owner')))`);
  const taskCount = tasks.filter((t) => needsYou(t) !== null).length;
  const answered = get<{ n: number }>(db, "SELECT count(*) AS n FROM review_comment WHERE member_id = ? AND status = 'answered'", memberId)!.n;
  return taskCount + answered;
}

export function ownerInbox(db: DB, memberId: string) {
  // Only tasks that can be in Needs you or Waiting on agents: open tasks for the owner, and tasks with
  // an owner comment (an agent reply on those counts even when the task is done, spec 3.2 item 2).
  const tasks = candidates(db, memberId, `(t.for_owner = 1 AND t.status NOT IN ('done','cancelled'))
    OR (t.status = 'in_review' AND t.created_by_kind = 'owner' AND t.reviewer_role_id IS NULL)
    OR EXISTS (SELECT 1 FROM task_comment oc WHERE oc.task_id = t.id
      AND (oc.actor_kind = 'owner' OR (oc.kind IN ('question','handoff') AND oc.recipient = 'owner')))`);
  type Waiting = { t: InboxCandidate; since: string };
  const forYou: Waiting[] = [];
  const replies: Waiting[] = [];
  const waiting: InboxCandidate[] = [];
  for (const t of tasks) {
    const state = needsYou(t);
    if (state?.reason === 'task_for_you') forYou.push({ t, since: state.since });
    else if (state?.reason === 'reply') replies.push({ t, since: state.since });
    else if (t.for_owner === 1 && !FINISHED.includes(t.status)) waiting.push(t);
  }
  // Same-millisecond ties fall back to comment order, then the task id.
  const longestWaiting = (a: Waiting, b: Waiting) =>
    time(a.since) - time(b.since) || (a.t.agent_last ?? 0) - (b.t.agent_last ?? 0) || a.t.id.localeCompare(b.t.id);
  forYou.sort(longestWaiting);
  replies.sort(longestWaiting);
  waiting.sort((a, b) => time(a.updated_at) - time(b.updated_at) || a.id.localeCompare(b.id));
  const shownForYou = forYou.slice(0, LIMITS.listMax);
  const shownReplies = replies.slice(0, LIMITS.listMax);
  const shownWaiting = waiting.slice(0, LIMITS.listMax);
  const requests = agentRequestIds(db, [...shownForYou.map((w) => w.t), ...shownReplies.map((w) => w.t), ...shownWaiting]);
  const row = (t: InboxCandidate, since: string | null) => inboxTaskRow(db, t, since, requests.has(t.id));

  // Every other change by agents since the owner's watermark: the exact count and the newest few. "Mark all
  // changes as seen" moves the one watermark (`member.last_review_event_id`) to `seen_up_to`, the newest event
  // when the Inbox was read, so a change that arrives later stays unseen.
  // A document sync confirmation (#443) changes nothing, so it is not an "other change" either.
  const quiet = [...CRITICAL_ACTIONS, ...OWNER_ONLY_ACTIONS];
  const other = `FROM event e JOIN member m ON m.id = e.member_id
    WHERE m.id = ? AND e.id > m.last_review_event_id AND e.actor_kind <> 'owner' AND e.action NOT IN (${quiet.map(() => '?').join(',')})`;
  const otherTotal = get<{ n: number }>(db, `SELECT count(*) AS n ${other}`, memberId, ...quiet)!.n;
  const otherItems = all<Record<string, unknown>>(db, `SELECT e.* ${other} ORDER BY e.id DESC LIMIT ?`, memberId, ...quiet, OTHER_CHANGES_SHOWN)
    .map(parseEvent)
    .map(changeItem);
  const seenUpTo = get<{ id: number | null }>(db, 'SELECT max(id) AS id FROM event WHERE member_id = ?', memberId)!.id ?? 0;

  const tasksForYou = { total: forYou.length, items: shownForYou.map(({ t, since }) => row(t, since)) };
  const taskReplies = { total: replies.length, items: shownReplies.map(({ t, since }) => row(t, since)) };
  const reviewReplies = reviewThreads(db, memberId, 'answered');
  return {
    count: tasksForYou.total + taskReplies.total + reviewReplies.total,
    needs_you: {
      tasks_for_you: tasksForYou,
      task_replies: taskReplies,
      review_replies: reviewReplies,
    },
    blocked_tasks: blockedTasks(db, memberId),
    waiting_on_agents: {
      tasks: { total: waiting.length, items: shownWaiting.map((t) => row(t, null)) },
      review_threads: reviewThreads(db, memberId, 'open'),
    },
    other_changes: { total: otherTotal, items: otherItems, seen_up_to: seenUpTo },
  };
}
