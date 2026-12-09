/**
 * Words for requests between agents (redesign spec 3.7, #444), pure so the unit tests and every page share them:
 * the request line "Otto → Ada · waiting on Ada" (Team, Project, Agent) and the Task page banner. The server
 * decides which tasks are requests and who each waits on; these functions only name it.
 */

import { agentLabel } from './agent-label.ts';

export type RequestParty =
  | { kind: 'agent'; slug: string; name: string | null; platform: string | null }
  | { kind: 'role'; slug: string; name: string };

export interface AgentRequest {
  id: string;
  title: string;
  short_id: string | null;
  status: string;
  project: { slug: string; name: string } | null;
  from: RequestParty;
  to: RequestParty | null;
  waiting_on: RequestParty | null;
  state: 'open' | 'answered' | 'cancelled';
  created_at: string;
  updated_at: string;
}

export interface RequestList {
  total: number;
  items: AgentRequest[];
}

/**
 * An agent by its display name (its slug when the name is unknown, as for a deleted agent); a role as
 * "{Role name} (role)". The platform is left out so the line reads "Otto → Ada".
 */
export function partyName(p: RequestParty | null): string {
  if (!p) return 'nobody';
  return p.kind === 'role' ? `${p.name || p.slug} (role)` : agentLabel(p.name, p.slug, null);
}

/** "waiting on Ada", "waiting on Checker (role) to check" in review, or "Answered" / "Cancelled" once it ended. */
export function requestWaiting(r: Pick<AgentRequest, 'state' | 'status' | 'waiting_on'>): string {
  if (r.state === 'answered') return 'Answered';
  if (r.state === 'cancelled') return 'Cancelled';
  const who = partyName(r.waiting_on);
  return r.status === 'in_review' ? `waiting on ${who} to check` : `waiting on ${who}`;
}

/** "Otto → Ada · waiting on Ada". */
export function requestLineText(r: Pick<AgentRequest, 'from' | 'to' | 'state' | 'status' | 'waiting_on'>): string {
  return `${partyName(r.from)} → ${partyName(r.to)} · ${requestWaiting(r)}`;
}

/** The Task page banner: "Request from Otto to Ada · waiting on Ada" (spec 3.6). */
export function requestBannerText(r: Pick<AgentRequest, 'from' | 'to' | 'state' | 'status' | 'waiting_on'>): string {
  return `Request from ${partyName(r.from)} to ${partyName(r.to)} · ${requestWaiting(r)}`;
}

/** Home's line under Agents now: "3 requests between agents are waiting" (spec 3.1). */
export function requestsWaitingText(n: number): string {
  return n === 1 ? '1 request between agents is waiting' : `${n} requests between agents are waiting`;
}
