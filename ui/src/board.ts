/**
 * Rules of the owner's board (Home, decision 0014), pure so the unit tests and the page share them: how a task's
 * facts and stuck flags are worded, and how agents are named. Every fact comes from `GET /api/owner/board`, which the
 * server records itself as agents use it; nothing here is filled in by an agent.
 */

export type StuckFlag = 'undelivered' | 'not_claimed' | 'not_touched';

export interface BoardFacts {
  delivered: { at: string; channel: string } | null;
  delivery_failed_at: string | null;
  /** When the addressee last read the task. Reading is not progress. */
  seen_at: string | null;
  claimed_at: string | null;
  last_touched_at: string | null;
  flags: StuckFlag[];
}

export interface BoardTask {
  id: string;
  short_id: string | null;
  title: string;
  status: string;
  priority: string;
  role: string | null;
  role_name: string | null;
  project: string | null;
  project_name: string | null;
  from: string;
  for_agent: string | null;
  claimed_agent: string | null;
  for_owner: boolean;
  created_at: string;
  updated_at: string;
  facts: BoardFacts;
  /** Latest explicit progress reported by the current executor, if available. */
  blocking_reason?: string | null;
  latest_progress?: { body: string; created_at: string; agent: string | null } | null;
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
  more_tasks?: number;
  stuck: number;
}

export interface BoardClosed {
  id: string;
  short_id: string | null;
  title: string;
  status: string;
  role: string | null;
  role_name: string | null;
  by: string | null;
  from: string;
  result: string | null;
  closed_at: string;
}

export interface Thresholds {
  unclaimed_hours: number;
  untouched_days: number;
}

export interface Board {
  thresholds: Thresholds;
  orchestrator: string | null;
  agents: BoardAgent[];
  unaddressed: BoardTask[];
  for_owner: BoardTask[];
  closed: BoardClosed[];
  stuck: number;
  generated_at: string;
  open_total: number;
}

const plural = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;

/** What each stuck flag means, with the owner's threshold in it ("Not claimed after 4 hours"). */
export function stuckFlagWords(flag: StuckFlag, t: Thresholds): string {
  if (flag === 'undelivered') return 'Signal not delivered';
  if (flag === 'not_claimed') return `Not claimed after ${plural(t.unclaimed_hours, 'hour')}`;
  return `Not touched for ${plural(t.untouched_days, 'day')}`;
}

/** The line at the top of Home: how many tasks look stuck, out of how many open. */
export function stuckSummary(stuck: number, open: number): string {
  if (open === 0) return 'No open tasks.';
  if (stuck === 0) return `Nothing looks stuck. ${plural(open, 'open task')}.`;
  return `${plural(stuck, 'task')} ${stuck === 1 ? 'looks' : 'look'} stuck, of ${plural(open, 'open task')}.`;
}

/** How a signal reached the agent, in words ("webhook", "MCP Events poll", "start"). Unknown channels read as given. */
export function channelWords(channel: string): string {
  const words: Record<string, string> = {
    webhook: 'webhook',
    events_webhook: 'MCP Events webhook',
    events_poll: 'MCP Events poll',
    events_push: 'MCP Events push',
    start: 'start',
    get: 'reading the task',
  };
  return words[channel] ?? channel.replace(/_/g, ' ');
}

/**
 * The delivery fact of a task: delivered (with how), a failed webhook, or nothing yet. `at` is shown as a relative
 * time next to the words.
 */
export function deliveryFact(f: BoardFacts): { words: string; at: string | null; tone: 'ok' | 'danger' | 'muted' } {
  if (f.delivered) return { words: `Delivered by ${channelWords(f.delivered.channel)}`, at: f.delivered.at, tone: 'ok' };
  if (f.delivery_failed_at) return { words: 'Delivery failed', at: f.delivery_failed_at, tone: 'danger' };
  return { words: 'Not delivered yet', at: null, tone: 'muted' };
}

export interface AgentName {
  slug: string;
  name: string;
  platform: string | null;
}

/** "Ada · Grok" for a known agent, "you" for the owner, "the server" for the server itself, the slug for an agent the board does not list (archived or removed). */
export function whoWords(slug: string | null, agents: AgentName[]): string {
  if (!slug) return 'nobody';
  if (slug === 'owner') return 'you';
  if (slug === 'agent') return 'an agent';
  if (slug === 'system') return 'the server';
  const a = agents.find((x) => x.slug === slug);
  if (!a) return `@${slug}`;
  return a.platform ? `${a.name} · ${a.platform}` : a.name;
}

/**
 * Who set the task and for whom. Under an agent's own section the addressee is that agent, so only a different
 * addressee is named ("From Cora · for Remy" when Ada claimed a task set for Remy).
 */
export function fromLine(t: Pick<BoardTask, 'from' | 'for_agent' | 'for_owner'>, agents: AgentName[], holder?: string): string {
  const from = `From ${whoWords(t.from, agents)}`;
  if (t.for_owner) return `${from} · for you`;
  if (t.for_agent && t.for_agent !== holder) return `${from} · for ${whoWords(t.for_agent, agents)}`;
  if (!t.for_agent && !holder) return `${from} · not addressed`;
  return from;
}

/** The board is empty: no agents and no tasks, open or recently closed. */
export function boardIsEmpty(b: Pick<Board, 'agents' | 'unaddressed' | 'for_owner' | 'closed'>): boolean {
  return !b.agents.length && !b.unaddressed.length && !b.for_owner.length && !b.closed.length;
}
