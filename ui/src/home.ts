/**
 * Rules of Home (redesign spec 3.1, #448), pure so the unit tests and the page share them: which Inbox items
 * are "Waiting for you" and why, which agents are "Agents now", and which routines the Routines card lists.
 */

import { agentLabel, taskRowAgent } from './agent-label.ts';

interface Who { agent: string | null; name: string | null; platform: string | null }

export interface NeedsYouTask {
  id: string;
  title: string;
  project_name: string | null;
  from: Who | null;
  waiting_since: string | null;
  updated_at: string;
  latest_agent_comment?: { agent: string | null; agent_name: string | null; connection_name: string | null } | null;
}

export interface NeedsYouThread {
  id: string;
  target_title?: string | null;
  updated_at: string;
  waiting_since?: string;
  replies?: { author: { kind: string; agent?: string; agent_name?: string | null; connection: string | null; owner?: boolean }; created_at: string }[];
}

export interface NeedsYouChange {
  id: number;
  at: string;
  action: string;
  entity_type: string;
  entity_id: string | null;
  summary: string;
}

export interface NeedsYou {
  tasks_for_you: { items: NeedsYouTask[] };
  task_replies: { items: NeedsYouTask[] };
  review_replies: { items: NeedsYouThread[] };
  rule_changes: { items: NeedsYouChange[] };
}

export interface WaitingRow {
  key: string;
  href: string;
  title: string;
  /** Why it is here: "Ada · Grok asked", "Reply from Otto · Claude", "Rules changed", "Instructions changed". */
  why: string;
  project: string | null;
  /** Since when it waits for the owner. */
  at: string | null;
}

/** How many Needs you items Home shows (spec 3.1). */
export const WAITING_SHOWN = 3;

const enc = encodeURIComponent;

function taskRow(t: NeedsYouTask, kind: 'for_you' | 'reply'): WaitingRow {
  // The same agent, named the same way, as the Inbox row of this task ("From Ada · Grok", "Reply from Ada · Grok").
  // "X asked" starts the sentence with the agent's label, so an unnamed agent reads "An agent · Grok asked".
  const agent = taskRowAgent(t, kind);
  const asker = taskRowAgent(t, kind, { start: true });
  const why = agent?.reply ? `Reply from ${agent.label}` : asker ? `${asker.label} asked` : kind === 'reply' ? 'Reply from an agent' : 'An agent asked';
  return {
    key: `task-${t.id}`,
    // Rows that wait on the owner open the conversation (spec 3.2, 3.6), as in the Inbox.
    href: `/tasks/${enc(t.id)}#conversation`,
    title: t.title,
    why,
    project: t.project_name,
    at: t.waiting_since ?? t.updated_at,
  };
}

function threadRow(c: NeedsYouThread): WaitingRow {
  const reply = [...(c.replies ?? [])].reverse().find((r) => !r.author.owner && r.author.kind !== 'owner');
  return {
    key: `thread-${c.id}`,
    href: `/inbox#${enc(c.id)}`,
    title: c.target_title ? `Your comment on ${c.target_title}` : 'Your comment',
    why: `Reply from ${reply ? agentLabel(reply.author.agent_name, reply.author.agent, reply.author.connection) : 'an agent'}`,
    project: null,
    at: c.waiting_since ?? c.updated_at,
  };
}

function changeRow(c: NeedsYouChange): WaitingRow {
  const rules = c.entity_type === 'rules';
  // The history page shows what changed, line by line, as the Inbox's "See what changed" does.
  const href = rules
    ? (c.entity_id ? `/history/rules/${enc(c.entity_id)}` : '/history/rules')
    : c.entity_id ? `/history/role/${enc(c.entity_id)}` : '/inbox';
  return { key: `change-${c.id}`, href, title: c.summary, why: rules ? 'Rules changed' : 'Instructions changed', project: null, at: c.at };
}

/** The first `limit` Needs you items, in the Inbox's order. */
export function waitingForYou(needs: NeedsYou, limit = WAITING_SHOWN): WaitingRow[] {
  const rows = [
    ...needs.tasks_for_you.items.map((t) => taskRow(t, 'for_you')),
    ...needs.task_replies.items.map((t) => taskRow(t, 'reply')),
    ...needs.review_replies.items.map(threadRow),
    ...needs.rule_changes.items.map(changeRow),
  ];
  return rows.slice(0, limit);
}

// ---------------------------------------------------------------- Agents now

export interface TeamAgent {
  slug: string;
  name: string;
  archived: boolean;
  platform: { name: string } | null;
  last_activity_at: string | null;
  current_tasks: { id: string; title: string }[];
  /** Exact number of in-progress tasks; `current_tasks` lists at most three of them. */
  current_task_count: number;
}

/** An agent counts as "now" when it has activity within this window (spec 3.1: the last 24 h). */
export const AGENTS_NOW_WINDOW_MS = 24 * 60 * 60 * 1000;

/**
 * Agents with a current task or activity in the last 24 hours, archived ones left out: those working on a
 * task first, then the most recently active, then by name.
 */
export function agentsNow<T extends TeamAgent>(agents: T[], now = Date.now()): T[] {
  const since = now - AGENTS_NOW_WINDOW_MS;
  const at = (a: T) => (a.last_activity_at ? Date.parse(a.last_activity_at) : Number.NaN);
  return agents
    .filter((a) => !a.archived && (a.current_tasks.length > 0 || at(a) >= since))
    .sort((a, b) =>
      Number(b.current_tasks.length > 0) - Number(a.current_tasks.length > 0)
      || (at(b) || 0) - (at(a) || 0)
      || a.name.localeCompare(b.name)
      || a.slug.localeCompare(b.slug));
}

/** What an agent row says it is doing: its newest current task, and how many more it is working on. */
export function workingOn(a: TeamAgent): { title: string; more: number } | null {
  const [task] = a.current_tasks;
  return task ? { title: task.title, more: Math.max(a.current_task_count - 1, 0) } : null;
}

// ---------------------------------------------------------------- Routines

export interface RoutineRun { id: string; name: string }

/** How many upcoming runs the Routines card lists (spec 3.1: the next 3). */
export const NEXT_RUNS_SHOWN = 3;

/**
 * The Routines card: failing routines first (as the server lists them, newest failure first), then the next
 * runs. A failing routine is listed once, as failing, so the next runs are the next ones of other routines.
 */
export function routineRows<F extends RoutineRun, U extends RoutineRun>(failing: F[], upcoming: U[], shown = NEXT_RUNS_SHOWN) {
  const listed = new Set(failing.map((r) => r.id));
  return { failing, upcoming: upcoming.filter((r) => !listed.has(r.id)).slice(0, shown) };
}
