import { all, get, now, run, tx, type DB } from '../db/db.ts';
import { DomainError, invalid, recordEvent, type Actor } from './core.ts';

/**
 * What the server sees happen to a task's signal, recorded by the server itself as agents use it, so the
 * owner can see where each piece of work stands without asking any agent (and without spending their limits).
 *
 * - delivered: the signal reached an agent (a webhook or MCP Events delivery, the task listed in its `start`,
 *   or the agent reading the task).
 * - failed: a webhook delivery about the task failed.
 * - seen: the addressee read the task. Reading is shown separately and never counts as progress.
 *
 * This is telemetry beside the audit log, not part of it: one counted row per (task, agent, kind, channel).
 */
export type TraceKind = 'delivered' | 'failed' | 'seen';

/** agent_id '' records a delivery to a role webhook, which no single agent owns. */
export function recordTrace(db: DB, taskId: string, agentId: string | null, kind: TraceKind, channel: string, at = now()): void {
  run(
    db,
    `INSERT INTO task_trace (task_id, agent_id, kind, channel, first_at, last_at, count) VALUES (?,?,?,?,?,?,1)
     ON CONFLICT (task_id, agent_id, kind, channel) DO UPDATE SET last_at = excluded.last_at, count = count + 1`,
    taskId,
    agentId ?? '',
    kind,
    channel,
    at,
    at,
  );
}

/** Agents' last contact is written at most once a minute, so busy agents do not write on every call. */
const CONTACT_RESOLUTION_MS = 60_000;

/** Records that an agent reached the server. Changes no content, revision or update time. */
export function touchAgentContact(db: DB, agentId: string, at = now()): void {
  const floor = new Date(Date.parse(at) - CONTACT_RESOLUTION_MS).toISOString();
  run(db, 'UPDATE agent SET last_contact_at = ? WHERE id = ? AND (last_contact_at IS NULL OR last_contact_at < ?)', at, agentId, floor);
}

/** The id of the agent a named call came from, if it is an agent of this workspace. */
export function agentIdOf(db: DB, memberId: string, slug: string | undefined): string | undefined {
  if (!slug) return undefined;
  return get<{ id: string }>(db, 'SELECT id FROM agent WHERE member_id = ? AND slug = ?', memberId, slug)?.id;
}

/** A named agent read a task: it saw it, and the signal evidently reached it. */
export function recordTaskRead(db: DB, actor: Actor, taskId: string): void {
  if (actor.kind !== 'agent') return;
  const agentId = agentIdOf(db, actor.memberId, actor.agent);
  if (!agentId) return;
  const at = now();
  recordTrace(db, taskId, agentId, 'seen', 'get', at);
  recordTrace(db, taskId, agentId, 'delivered', 'get', at);
}

/** An agent read a document over MCP. The count shows, after a while, which documents are still used. */
export function recordDocumentRead(db: DB, memberId: string, documentId: string, at = now()): void {
  run(db, 'UPDATE document SET read_count = read_count + 1, last_read_at = ? WHERE member_id = ? AND id = ?', at, memberId, documentId);
}

// ---------- facts and stuck flags ----------

export interface StaleThresholds {
  /** A delivered task not claimed for this long is flagged. */
  unclaimed_hours: number;
  /** A claimed task its handler has not touched for this long is flagged. */
  untouched_days: number;
}

export const DEFAULT_THRESHOLDS: StaleThresholds = { unclaimed_hours: 4, untouched_days: 3 };

export function getThresholds(db: DB, memberId: string): StaleThresholds {
  const m = get<{ stale_unclaimed_hours: number; stale_untouched_days: number }>(db, 'SELECT stale_unclaimed_hours, stale_untouched_days FROM member WHERE id = ?', memberId);
  return m ? { unclaimed_hours: m.stale_unclaimed_hours, untouched_days: m.stale_untouched_days } : DEFAULT_THRESHOLDS;
}

export function setThresholds(db: DB, actor: Actor, input: Partial<StaleThresholds>): StaleThresholds {
  if (actor.kind !== 'owner') throw new DomainError('forbidden', 'only the owner can change the stuck-task thresholds');
  const check = (v: unknown, name: string, max: number) => {
    if (!Number.isSafeInteger(v) || (v as number) < 1 || (v as number) > max) throw invalid(`${name} must be an integer from 1 to ${max}`);
    return v as number;
  };
  const cur = getThresholds(db, actor.memberId);
  const next = {
    unclaimed_hours: input.unclaimed_hours === undefined ? cur.unclaimed_hours : check(input.unclaimed_hours, 'unclaimed_hours', 720),
    untouched_days: input.untouched_days === undefined ? cur.untouched_days : check(input.untouched_days, 'untouched_days', 90),
  };
  if (next.unclaimed_hours === cur.unclaimed_hours && next.untouched_days === cur.untouched_days) return next;
  tx(db, () => {
    run(db, 'UPDATE member SET stale_unclaimed_hours = ?, stale_untouched_days = ? WHERE id = ?', next.unclaimed_hours, next.untouched_days, actor.memberId);
    recordEvent(db, actor, 'settings', actor.memberId, 'settings.stale_thresholds', `Stuck-task thresholds set to ${next.unclaimed_hours} h unclaimed, ${next.untouched_days} d untouched`, {
      before: cur,
      after: next,
    });
  });
  return next;
}

export type StuckFlag = 'undelivered' | 'not_claimed' | 'not_touched';

export interface TaskFactsInput {
  id: string;
  status: string;
  agent_id: string | null;
  claimed_by: string | null;
  claimed_agent: string | null;
  for_owner: number;
  /** When the current assignment began; facts before it belong to an earlier assignment and are not shown. */
  assigned_at: string | null;
  created_at: string;
  updated_at: string;
}

export interface TaskFacts {
  /** The first time the signal reached the addressee (or a role webhook), and how. */
  delivered: { at: string; channel: string } | null;
  /** The last failed webhook delivery, when none has succeeded. */
  delivery_failed_at: string | null;
  /** When the addressee last read the task. Not progress. */
  seen_at: string | null;
  claimed_at: string | null;
  /** The last comment or change by the agent that has the task (its handler, or the addressee before a claim). */
  last_touched_at: string | null;
  flags: StuckFlag[];
}

const HOUR = 3_600_000;

/**
 * The facts the owner's board shows for one task, and its stuck flags. Flags are only raised for a task
 * addressed to one agent and still with an agent: a task for the owner, one the owner took, a blocked task
 * or one in review is waiting on someone else, not stuck with the agent.
 */
export function taskFacts(db: DB, memberId: string, t: TaskFactsInput, thresholds: StaleThresholds, nowMs = Date.now()): TaskFacts {
  const handlerSlug = t.claimed_agent ?? (t.agent_id ? get<{ slug: string }>(db, 'SELECT slug FROM agent WHERE id = ?', t.agent_id)?.slug ?? null : null);
  const handlerId = t.claimed_agent ? (get<{ id: string }>(db, 'SELECT id FROM agent WHERE member_id = ? AND slug = ?', memberId, t.claimed_agent)?.id ?? t.agent_id) : t.agent_id;
  // Everything is counted from the current assignment: an earlier delivery to, or read by, the same agent is not
  // a signal about this one (the rows are cleared on reassignment; this also guards rows written meanwhile).
  const since = t.assigned_at ?? t.created_at;
  const traces = all<{ agent_id: string; kind: TraceKind; channel: string; first_at: string; last_at: string }>(
    db,
    'SELECT agent_id, kind, channel, max(first_at, ?) AS first_at, last_at FROM task_trace WHERE task_id = ? AND last_at >= ?',
    since,
    t.id,
    since,
  );
  // A delivery counts when it reached the addressee, a role webhook, or (for a task with no addressee) anyone.
  const reached = (a: string) => !t.agent_id || a === t.agent_id || a === '' || a === handlerId;
  const delivered = traces
    .filter((r) => r.kind === 'delivered' && reached(r.agent_id))
    .sort((a, b) => a.first_at.localeCompare(b.first_at))[0];
  const failed = traces.filter((r) => r.kind === 'failed' && reached(r.agent_id)).map((r) => r.last_at).sort().at(-1) ?? null;
  const seen = traces.filter((r) => r.kind === 'seen' && (r.agent_id === t.agent_id || r.agent_id === handlerId)).map((r) => r.last_at).sort().at(-1) ?? null;
  const claimedAt = t.claimed_by
    // A claim still held is the latest one: a new addressee clears the claim, and a new work type for the same
    // agent keeps it, so its moment may come before the assignment point.
    ? (get<{ at: string }>(db, `SELECT at FROM event WHERE entity_type = 'task' AND entity_id = ? AND action = 'task.claimed' ORDER BY id DESC LIMIT 1`, t.id)?.at ?? null)
    : null;
  const touched = handlerSlug
    ? (get<{ at: string | null }>(
        db,
        `SELECT max(at) AS at FROM (
           SELECT at FROM event WHERE entity_type = 'task' AND entity_id = ? AND agent = ? AND action NOT IN ('task.claimed') AND at >= ?
           UNION ALL SELECT created_at AS at FROM task_comment WHERE task_id = ? AND agent = ? AND created_at >= ?
         )`,
        t.id, handlerSlug, since, t.id, handlerSlug, since,
      )?.at ?? null)
    : null;
  const flags: StuckFlag[] = [];
  const ownerHasIt = t.claimed_by === 'owner';
  if (t.agent_id && !ownerHasIt && !t.for_owner) {
    if (t.status === 'open' && !t.claimed_by) {
      if (!delivered) {
        if (failed || nowMs - Date.parse(since) > thresholds.unclaimed_hours * HOUR) flags.push('undelivered');
      } else if (nowMs - Date.parse(delivered.first_at) > thresholds.unclaimed_hours * HOUR) {
        flags.push('not_claimed');
      }
    }
    if (t.status === 'in_progress' && t.claimed_by) {
      const last = [claimedAt, touched].filter((v): v is string => !!v).sort().at(-1) ?? t.updated_at;
      if (nowMs - Date.parse(last) > thresholds.untouched_days * 24 * HOUR) flags.push('not_touched');
    }
  }
  return {
    delivered: delivered ? { at: delivered.first_at, channel: delivered.channel } : null,
    delivery_failed_at: delivered ? null : failed,
    seen_at: seen,
    claimed_at: claimedAt,
    last_touched_at: touched,
    flags,
  };
}
