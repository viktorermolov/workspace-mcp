/**
 * How the dashboard names an agent (redesign spec 3 conventions, principle 5), shared by Inbox and Home so the
 * same item names the same agent the same way on both.
 */

/** "Ada · Grok": the agent's display name (its slug only when no name is known), then its platform. */
export function agentLabel(name: string | null | undefined, slug: string | null | undefined, platform: string | null | undefined): string {
  const who = name || slug || 'An agent';
  return platform ? `${who} · ${platform}` : who;
}

export interface TaskAgents {
  /** The agent that created the task, or null when the owner did. */
  from: { agent: string | null; name: string | null; platform: string | null } | null;
  latest_agent_comment?: { agent: string | null; agent_name: string | null; connection_name: string | null } | null;
}

/**
 * The agent an Inbox task row names, and whether it is named as the author of a reply. A reply names whoever
 * commented last; a task for you names the agent that created it ("From Ada · Grok"), or the last commenter
 * when the owner created it; other rows name the creator.
 */
export function taskRowAgent(t: TaskAgents, kind: 'for_you' | 'reply' | 'other'): { label: string; reply: boolean } | null {
  const c = t.latest_agent_comment ?? null;
  const commenter = c ? agentLabel(c.agent_name, c.agent, c.connection_name) : null;
  const creator = t.from ? agentLabel(t.from.name, t.from.agent, t.from.platform) : null;
  if (kind === 'reply') return commenter ? { label: commenter, reply: true } : null;
  if (creator) return { label: creator, reply: false };
  if (kind === 'for_you' && commenter) return { label: commenter, reply: true };
  return null;
}
