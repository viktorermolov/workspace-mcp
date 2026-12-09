import { all, get, type DB } from '../db/db.ts';
import { actorLabel, LIMITS, parseEvent } from '../domain/core.ts';
import { parseFileLinks } from '../domain/files.ts';
import { reviewCommentView, type ReviewCommentRow } from '../domain/reviews.ts';
import { agentRequestIds, taskSummary, type TaskRow } from '../domain/tasks.ts';
import { CRITICAL_ACTIONS } from './owner-views.ts';

/**
 * The owner's Inbox (#446, redesign spec 2.5 and 3.2). "Needs you" holds exactly what the badge
 * counts: tasks for the owner where an agent spoke last, agent replies on tasks the owner commented
 * on, answered review threads, and unseen changes to working rules and role instructions. Each
 * section lists at most LIMITS.listMax items, longest waiting first, with its exact total.
 */

const EXCERPT = 280;
const FINISHED = ['done', 'cancelled'];

type InboxCandidate = TaskRow & {
  owner_last: number | null;
  agent_last: number | null;
  read_last: number | null;
  agent_last_at: string | null;
  agent_last_body: string | null;
  agent_last_files: string | null;
  agent_last_agent: string | null;
  agent_last_role: string | null;
  agent_last_connection: string | null;
};

export type NeedsYouReason = 'task_for_you' | 'reply';

const excerpt = (text: string) => (text.length > EXCERPT ? `${text.slice(0, EXCERPT - 1)}…` : text);
const time = (at: string | null) => (at ? Date.parse(at) : Number.NaN);

/**
 * Tasks with their latest owner and agent comments and the position of the owner's read mark.
 * Comment order is insertion order (rowid); each figure is read per task through the
 * (task_id, actor_kind) index, so only the comments of the tasks asked for are read. `scope` narrows
 * the tasks (a SQL condition on `t`).
 */
function candidates(db: DB, memberId: string, scope: string, ...vals: unknown[]): InboxCandidate[] {
  return all<InboxCandidate>(db, `
    SELECT c.*, ac.created_at AS agent_last_at, ac.body AS agent_last_body, ac.files AS agent_last_files, ac.agent AS agent_last_agent,
      ac.claimed_role AS agent_last_role, ac.connection_name AS agent_last_connection
    FROM (
      SELECT t.*,
        (SELECT max(oc.rowid) FROM task_comment oc WHERE oc.task_id = t.id AND oc.actor_kind = 'owner') AS owner_last,
        (SELECT max(xc.rowid) FROM task_comment xc WHERE xc.task_id = t.id AND xc.actor_kind <> 'owner') AS agent_last,
        (SELECT rc.rowid FROM task_comment rc WHERE rc.id = t.owner_read_comment_id AND rc.task_id = t.id) AS read_last
      FROM task t WHERE t.member_id = ? AND t.archived_at IS NULL AND (${scope})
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
function needsYou(t: InboxCandidate): { reason: NeedsYouReason; since: string } | null {
  const agentAfterOwner = t.agent_last != null && (t.owner_last == null || t.agent_last > t.owner_last);
  const read = t.owner_read_at != null;
  let since: string | null = null;
  if (t.agent_last != null) {
    if (!read || t.agent_last > (t.read_last ?? 0)) since = t.agent_last_at;
  } else if (t.owner_last == null && t.created_by_kind !== 'owner' && !read) {
    since = t.created_at;
  }
  if (since == null) return null;
  if (t.for_owner === 1 && !FINISHED.includes(t.status) && (agentAfterOwner || (t.agent_last == null && t.owner_last == null))) {
    return { reason: 'task_for_you', since };
  }
  if (t.owner_last != null && agentAfterOwner) return { reason: 'reply', since };
  return null;
}

function inboxTaskRow(db: DB, t: InboxCandidate, since: string | null, agentRequest: boolean) {
  return {
    ...taskSummary(db, t, agentRequest),
    waiting_since: since,
    owner_read_at: t.owner_read_at,
    owner_read_up_to: t.owner_read_comment_id,
    description: excerpt(t.description),
    latest_agent_comment: t.agent_last == null ? null : {
      body: excerpt(t.agent_last_body ?? ''),
      // Google Drive links on that comment (#455), so a reply that is mostly a shared file is not lost.
      files: parseFileLinks(t.agent_last_files),
      agent: t.agent_last_agent,
      claimed_role: t.agent_last_role,
      connection_name: t.agent_last_connection,
      created_at: t.agent_last_at,
    },
  };
}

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
      ...reviewCommentView(db, c as ReviewCommentRow, { replies: true }),
      target_title: reviewTargetTitle(db, memberId, c.target_type, c.target_id),
      waiting_since,
    })),
  };
}

export function ownerInbox(db: DB, memberId: string) {
  // Only tasks that can be in Needs you or Waiting on agents: open tasks for the owner, and tasks with
  // an owner comment (an agent reply on those counts even when the task is done, spec 3.2 item 2).
  const tasks = candidates(db, memberId, `(t.for_owner = 1 AND t.status NOT IN ('done','cancelled'))
    OR EXISTS (SELECT 1 FROM task_comment oc WHERE oc.task_id = t.id AND oc.actor_kind = 'owner')`);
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

  const placeholders = CRITICAL_ACTIONS.map(() => '?').join(',');
  const unseen = `FROM event e JOIN member m ON m.id = e.member_id
    WHERE m.id = ? AND e.id > m.last_review_event_id AND e.actor_kind <> 'owner' AND e.action IN (${placeholders})`;
  const ruleTotal = get<{ n: number }>(db, `SELECT count(*) AS n ${unseen}`, memberId, ...CRITICAL_ACTIONS)!.n;
  const ruleItems = all<Record<string, unknown>>(db, `SELECT e.* ${unseen} ORDER BY e.id LIMIT ?`, memberId, ...CRITICAL_ACTIONS, LIMITS.listMax)
    .map(parseEvent)
    .map((e) => ({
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
    }));

  const tasksForYou = { total: forYou.length, items: shownForYou.map(({ t, since }) => row(t, since)) };
  const taskReplies = { total: replies.length, items: shownReplies.map(({ t, since }) => row(t, since)) };
  const reviewReplies = reviewThreads(db, memberId, 'answered');
  return {
    count: tasksForYou.total + taskReplies.total + reviewReplies.total + ruleTotal,
    needs_you: {
      tasks_for_you: tasksForYou,
      task_replies: taskReplies,
      review_replies: reviewReplies,
      rule_changes: { total: ruleTotal, items: ruleItems },
    },
    waiting_on_agents: {
      tasks: { total: waiting.length, items: shownWaiting.map((t) => row(t, null)) },
      review_threads: reviewThreads(db, memberId, 'open'),
    },
  };
}
