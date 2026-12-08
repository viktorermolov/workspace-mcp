import { all, get, type DB } from '../db/db.ts';
import { actorLabel, LIMITS, parseEvent } from '../domain/core.ts';
import { listReviewComments } from '../domain/reviews.ts';
import { taskSummary, type TaskRow } from '../domain/tasks.ts';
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
  agent_last_at: string | null;
  agent_last_body: string | null;
  agent_last_agent: string | null;
  agent_last_role: string | null;
  agent_last_connection: string | null;
};

export type NeedsYouReason = 'task_for_you' | 'reply';

const excerpt = (text: string) => (text.length > EXCERPT ? `${text.slice(0, EXCERPT - 1)}…` : text);
const time = (at: string | null) => (at ? Date.parse(at) : Number.NaN);

/** Latest owner and agent comments per task. Comment order is insertion order (rowid). */
const CANDIDATE_SQL = `
  WITH last AS (
    SELECT task_id,
      max(CASE WHEN actor_kind = 'owner' THEN rowid END) AS owner_last,
      max(CASE WHEN actor_kind <> 'owner' THEN rowid END) AS agent_last
    FROM task_comment WHERE member_id = ? GROUP BY task_id
  )
  SELECT t.*, last.owner_last, last.agent_last,
    ac.created_at AS agent_last_at, ac.body AS agent_last_body, ac.agent AS agent_last_agent,
    ac.claimed_role AS agent_last_role, ac.connection_name AS agent_last_connection
  FROM task t LEFT JOIN last ON last.task_id = t.id
  LEFT JOIN task_comment ac ON ac.rowid = last.agent_last
  WHERE t.member_id = ? AND t.archived_at IS NULL`;

/**
 * Why a task is in "Needs you", or null.
 * - task_for_you: for the owner, not done or cancelled, an agent spoke last (an agent comment after
 *   the owner's latest one; with no comments, the task was created by someone other than the owner),
 *   and not marked read since.
 * - reply: the owner commented, an agent commented after the owner's latest comment, and not marked
 *   read since. A task that is both counts once, as task_for_you.
 */
function needsYou(t: InboxCandidate): { reason: NeedsYouReason; since: string } | null {
  const agentAfterOwner = t.agent_last != null && (t.owner_last == null || t.agent_last > t.owner_last);
  const since = t.agent_last != null ? t.agent_last_at : t.owner_last == null && t.created_by_kind !== 'owner' ? t.created_at : null;
  const unread = since != null && (t.owner_read_at == null || time(t.owner_read_at) < time(since));
  if (!unread) return null;
  if (t.for_owner === 1 && !FINISHED.includes(t.status) && (agentAfterOwner || (t.agent_last == null && t.owner_last == null))) {
    return { reason: 'task_for_you', since: since! };
  }
  if (t.owner_last != null && agentAfterOwner) return { reason: 'reply', since: since! };
  return null;
}

function inboxTaskRow(db: DB, t: InboxCandidate, since: string | null) {
  return {
    ...taskSummary(db, t),
    waiting_since: since,
    owner_read_at: t.owner_read_at,
    description: excerpt(t.description),
    latest_agent_comment: t.agent_last == null ? null : {
      body: excerpt(t.agent_last_body ?? ''),
      agent: t.agent_last_agent,
      claimed_role: t.agent_last_role,
      connection_name: t.agent_last_connection,
      created_at: t.agent_last_at,
    },
  };
}

/** Inbox state of one task for its owner page: when it was read and why it is in Needs you. */
export function taskInboxState(db: DB, memberId: string, taskId: string) {
  // An archived task is never in Needs you, but keeps its read time.
  const t = get<InboxCandidate>(db, `${CANDIDATE_SQL} AND t.id = ?`, memberId, memberId, taskId);
  const readAt = get<{ owner_read_at: string | null }>(db, 'SELECT owner_read_at FROM task WHERE member_id = ? AND id = ?', memberId, taskId);
  return { owner_read_at: readAt?.owner_read_at ?? null, needs_you: t ? (needsYou(t)?.reason ?? null) : null };
}

/** Title of a review comment's target, for the Inbox rows and the reviews list. */
export function reviewTargetTitle(db: DB, memberId: string, type: string, id: string): string | null {
  const table = { rules: 'rules', role: 'role', project: 'project', document: 'document', routine: 'routine' } as const;
  if (!Object.hasOwn(table, type)) return null;
  const source = table[type as keyof typeof table];
  const col = source === 'rules' || source === 'document' ? 'title' : 'name';
  return get<{ title: string }>(db, `SELECT ${col} AS title FROM ${source} WHERE member_id = ? AND id = ?`, memberId, id)?.title ?? null;
}

const section = <T>(items: T[]) => ({ total: items.length, items: items.slice(0, LIMITS.listMax) });

export function ownerInbox(db: DB, memberId: string) {
  // Only tasks that can be in Needs you or Waiting on agents: for the owner, or with an owner comment.
  const candidates = all<InboxCandidate>(
    db,
    `${CANDIDATE_SQL} AND (t.for_owner = 1 OR last.owner_last IS NOT NULL)`,
    memberId,
    memberId,
  );
  const forYou: { t: InboxCandidate; since: string }[] = [];
  const replies: { t: InboxCandidate; since: string }[] = [];
  const waiting: InboxCandidate[] = [];
  for (const t of candidates) {
    const state = needsYou(t);
    if (state?.reason === 'task_for_you') forYou.push({ t, since: state.since });
    else if (state?.reason === 'reply') replies.push({ t, since: state.since });
    else if (t.for_owner === 1 && !FINISHED.includes(t.status)) waiting.push(t);
  }
  const longestWaiting = (a: { t: InboxCandidate; since: string }, b: { t: InboxCandidate; since: string }) =>
    time(a.since) - time(b.since) || a.t.id.localeCompare(b.t.id);
  forYou.sort(longestWaiting);
  replies.sort(longestWaiting);
  waiting.sort((a, b) => time(a.updated_at) - time(b.updated_at) || a.id.localeCompare(b.id));

  const answered = listReviewComments(db, memberId, { status: ['answered'], limit: LIMITS.listMax });
  const reviewReplies = {
    total: answered.total,
    items: answered.comments.map((review) => ({ ...review, target_title: reviewTargetTitle(db, memberId, review.target_type, review.target_id) })),
  };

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

  const tasksForYou = { total: forYou.length, items: forYou.slice(0, LIMITS.listMax).map(({ t, since }) => inboxTaskRow(db, t, since)) };
  const taskReplies = { total: replies.length, items: replies.slice(0, LIMITS.listMax).map(({ t, since }) => inboxTaskRow(db, t, since)) };
  const waitingTasks = section(waiting);
  return {
    count: tasksForYou.total + taskReplies.total + reviewReplies.total + ruleTotal,
    needs_you: {
      tasks_for_you: tasksForYou,
      task_replies: taskReplies,
      review_replies: reviewReplies,
      rule_changes: { total: ruleTotal, items: ruleItems },
    },
    waiting_on_agents: {
      tasks: { total: waitingTasks.total, items: waitingTasks.items.map((t) => inboxTaskRow(db, t, null)) },
    },
  };
}
