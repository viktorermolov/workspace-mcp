/**
 * How the dashboard names an agent (redesign spec 3 conventions, principle 5), shared by Inbox and Home so the
 * same item names the same agent the same way on both.
 */

/**
 * "Ada · Grok": the agent's display name (its slug when no name is known, as for a deleted agent), then its
 * platform. With neither name nor slug it is "an agent", written to sit mid-sentence ("Reply from an agent ·
 * Grok"); pass `start` where the label begins a sentence ("An agent · Grok asked"). Only that fallback changes
 * case: a name or slug is shown as it is.
 */
export function agentLabel(
  name: string | null | undefined,
  slug: string | null | undefined,
  platform: string | null | undefined,
  { start = false }: { start?: boolean } = {},
): string {
  const who = name || slug || (start ? 'An agent' : 'an agent');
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
export function taskRowAgent(
  t: TaskAgents,
  kind: 'for_you' | 'reply' | 'other',
  opts: { start?: boolean } = {},
): { label: string; reply: boolean } | null {
  const c = t.latest_agent_comment ?? null;
  const commenter = c ? agentLabel(c.agent_name, c.agent, c.connection_name, opts) : null;
  const creator = t.from ? agentLabel(t.from.name, t.from.agent, t.from.platform, opts) : null;
  if (kind === 'reply') return commenter ? { label: commenter, reply: true } : null;
  if (creator) return { label: creator, reply: false };
  if (kind === 'for_you' && commenter) return { label: commenter, reply: true };
  return null;
}

export interface ReviewAuthor {
  kind: string;
  connection: string | null;
  role: string | null;
  agent?: string;
  /** The agent's display name, sent by the owner API; null when the agent is no longer in the workspace. */
  agent_name?: string | null;
  owner?: boolean;
}

/**
 * Who wrote a review comment or reply: the owner ("you"), or an agent named as everywhere else ("Ada · Grok"),
 * with the role it wrote as ("Ada · Grok as @writer"). An author with neither agent nor platform is named by
 * its role. Pass `start` where the label begins a sentence ("You", "An agent · Grok").
 */
export function reviewAuthorLabel(a: ReviewAuthor, { start = false }: { start?: boolean } = {}): string {
  if (a.owner || a.kind === 'owner') return start ? 'You' : 'you';
  const role = a.role ? `@${a.role}` : '';
  if (!a.agent && !a.connection) return role || a.kind;
  const who = agentLabel(a.agent_name, a.agent, a.connection, { start });
  return role ? `${who} as ${role}` : who;
}
