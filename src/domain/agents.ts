import { all, get, now, run, tx, type DB } from '../db/db.ts';
import { addWarning, assertCanManageAgents, assertMayChangeSoleAgent, roleByRef, soleAgent, syncPlatformRoles } from './access.ts';
import { checkLen, checkRev, currentBody, currentSlug, DomainError, idempotent, invalid, LIMITS, newId, notFound, recordEvent, slugify, type Actor } from './core.ts';
import { RESERVED_AGENT_SLUGS } from '../db/task-assignment-facts.ts';
import { documentView, findRules, type DocumentRow, type RoleRow } from './entities.ts';

/**
 * An agent is a named bot on one platform (an approved connection) with a description of its work. After a zip
 * import an agent has no platform until the owner attaches it to one; until then it can do nothing.
 * (decision 0006, amended in #206 and decision 0014). The owner, or the orchestrator over MCP,
 * can create, change, archive and restore agents. Permanent delete stays owner-only in the dashboard.
 * The server can verify only the platform, so this is a record the owner keeps, not an identity check.
 */
export interface AgentRow {
  id: string;
  member_id: string;
  /** null: imported and not yet attached to a platform. */
  client_id: string | null;
  slug: string;
  name: string;
  /** Concurrent in-progress tasks that count as 100% load (#295). */
  capacity: number;
  /** 1 on the one agent the owner ticked as the orchestrator (dashboard only). */
  orchestrator: number;
  /** What the agent does and its standing duties; shown to it with every task addressed to it. */
  description: string;
  /** When the agent last reached the server (any named call or MCP Events poll). */
  last_contact_at: string | null;
  rev: number;
  created_at: string;
  updated_at: string;
  archived_at: string | null;
}

/** Longest agent description: it travels with every task addressed to the agent. */
export const MAX_AGENT_DESCRIPTION = 1000;

export const MAX_AGENT_ROLES = 50;
/** Concurrent in-progress tasks that count as 100% load when capacity is unset (#295). */
export const DEFAULT_AGENT_CAPACITY = 3;
/** Upper bound for `capacity`. */
export const MAX_AGENT_CAPACITY = 1000;
/** How many in-progress tasks Platforms and Map show under each agent (#291). */
export const AGENT_LIST_CURRENT_TASKS = 3;

export type AgentCurrentTask = { id: string; title: string };
/** `current_tasks` lists at most AGENT_LIST_CURRENT_TASKS; `current_task_count` is the exact number of them. */
export type AgentListActivity = { last_activity_at: string | null; current_tasks: AgentCurrentTask[]; current_task_count: number };

/**
 * Last recorded activity and current in-progress tasks for agent list rows, derived from `event`
 * and `task` (no new table). Activity is max(`event.at`) where `event.agent` matches the slug;
 * current tasks are `in_progress` rows claimed by that agent (`claimed_agent`), newest first, with their
 * exact count (the list is capped, so "and N more" needs the count).
 */
export function agentListActivity(db: DB, memberId: string, slugs: string[]): Map<string, AgentListActivity> {
  const out = new Map<string, AgentListActivity>(slugs.map((slug) => [slug, { last_activity_at: null, current_tasks: [], current_task_count: 0 }]));
  if (!slugs.length) return out;
  const placeholders = slugs.map(() => '?').join(',');
  // The log keeps an agent's former short names (#457); fold them into the present one.
  const recorded = new Map<string, string>(slugs.map((slug) => [slug, slug]));
  for (const row of all<{ slug: string; current: string }>(
    db,
    `SELECT al.slug, x.slug AS current FROM agent_slug_alias al JOIN agent x ON x.id = al.agent_id WHERE al.member_id = ? AND x.slug IN (${placeholders})`,
    memberId,
    ...slugs,
  )) recorded.set(row.slug, row.current);
  const recordedList = [...recorded.keys()];
  for (const row of all<{ agent: string; at: string }>(
    db,
    `SELECT agent, max(at) AS at FROM event WHERE member_id = ? AND agent IN (${recordedList.map(() => '?').join(',')}) GROUP BY agent`,
    memberId,
    ...recordedList,
  )) {
    const cur = out.get(recorded.get(row.agent)!);
    if (cur && (!cur.last_activity_at || row.at > cur.last_activity_at)) cur.last_activity_at = row.at;
  }
  for (const row of all<{ claimed_agent: string; id: string; title: string }>(
    db,
    `SELECT claimed_agent, id, title FROM task
     WHERE member_id = ? AND archived_at IS NULL AND status = 'in_progress' AND claimed_agent IN (${placeholders})
     ORDER BY updated_at DESC, id DESC`,
    memberId,
    ...slugs,
  )) {
    const cur = out.get(row.claimed_agent);
    if (!cur) continue;
    cur.current_task_count += 1;
    if (cur.current_tasks.length >= AGENT_LIST_CURRENT_TASKS) continue;
    cur.current_tasks.push({ id: row.id, title: row.title });
  }
  return out;
}

export function findAgent(db: DB, memberId: string, ref: string): AgentRow | undefined {
  return get<AgentRow>(db, 'SELECT * FROM agent WHERE member_id = ? AND (id = ? OR slug = ?)', memberId, ref, ref)
    ?? get<AgentRow>(db, 'SELECT a.* FROM agent_slug_alias al JOIN agent a ON a.id = al.agent_id WHERE al.member_id = ? AND al.slug = ?', memberId, ref);
}

/** The short names an agent had before its present one, oldest first (#457). */
export function formerSlugs(db: DB, agentId: string): string[] {
  return all<{ slug: string }>(db, 'SELECT slug FROM agent_slug_alias WHERE agent_id = ? ORDER BY renamed_at, slug', agentId).map((r) => r.slug);
}

/**
 * The short names the log and the versions may record an agent under: its present one and its former ones.
 * The log is append-only, so a rename leaves earlier entries under the old short name (#457).
 */
export function recordedSlugs(db: DB, a: Pick<AgentRow, 'id' | 'slug'>): string[] {
  return [a.slug, ...formerSlugs(db, a.id)];
}

export function requireAgent(db: DB, memberId: string, ref: string): AgentRow {
  const a = findAgent(db, memberId, ref);
  if (!a) throw notFound('agent', ref);
  return a;
}

function agentRoles(db: DB, agentId: string) {
  return all<{ id: string; slug: string; name: string; archived_at: string | null }>(
    db,
    'SELECT r.id, r.slug, r.name, r.archived_at FROM agent_role ar JOIN role r ON r.id = ar.role_id WHERE ar.agent_id = ? ORDER BY r.name, r.slug',
    agentId,
  );
}

export function agentView(db: DB, a: AgentRow) {
  const c = a.client_id ? get<{ name: string; revoked_at: string | null }>(db, 'SELECT name, revoked_at FROM connection WHERE client_id = ?', a.client_id) : undefined;
  return {
    id: a.id,
    slug: a.slug,
    former_slugs: formerSlugs(db, a.id),
    name: a.name,
    capacity: a.capacity,
    platform: a.client_id ? { id: a.client_id, name: c?.name ?? a.client_id, active: !!c && !c.revoked_at } : null,
    orchestrator: a.orchestrator === 1,
    description: a.description ?? '',
    last_contact_at: a.last_contact_at ?? null,
    // Work types the agent usually does. Any agent may get a task of any work type, so they grant nothing;
    // usable stays for older clients and only says the work type is not archived.
    roles: agentRoles(db, a.id).map((r) => ({ id: r.id, slug: r.slug, name: r.name, archived: !!r.archived_at, usable: !r.archived_at })),
    rev: a.rev,
    archived: !!a.archived_at,
    created_at: a.created_at,
    updated_at: a.updated_at,
  };
}

/** Name, platform, roles, capacity and whether the agent is active or archived, for the event log. */
function agentSnapshot(db: DB, a: AgentRow) {
  const v = agentView(db, a);
  return {
    slug: v.slug,
    name: v.name,
    platform: v.platform?.name ?? null,
    platform_id: v.platform?.id ?? null,
    roles: v.roles.map((r) => r.slug),
    capacity: v.capacity,
    description: v.description,
    orchestrator: v.orchestrator,
    state: v.archived ? 'archived' : 'active',
  };
}

function parseCapacity(value: unknown): number {
  if (!Number.isSafeInteger(value) || (value as number) < 1 || (value as number) > MAX_AGENT_CAPACITY) {
    throw invalid(`capacity must be an integer from 1 to ${MAX_AGENT_CAPACITY}`);
  }
  return value as number;
}

export function listAgents(db: DB, memberId: string) {
  const rows = all<AgentRow>(db, 'SELECT * FROM agent WHERE member_id = ? ORDER BY name, slug', memberId);
  const activity = agentListActivity(db, memberId, rows.map((a) => a.slug));
  return rows.map((a) => {
    const extra = activity.get(a.slug)!;
    return { ...agentView(db, a), last_activity_at: extra.last_activity_at, current_tasks: extra.current_tasks, current_task_count: extra.current_task_count };
  });
}

/** The compact list `start` returns: who runs where and which roles they may take. Revoked platforms are left out. */
export function agentSummaries(db: DB, memberId: string, max: number) {
  const rows = all<AgentRow & { platform: string }>(
    db,
    `SELECT a.*, c.name AS platform FROM agent a JOIN connection c ON c.client_id = a.client_id
     WHERE a.member_id = ? AND c.revoked_at IS NULL AND a.archived_at IS NULL ORDER BY c.name, a.name, a.slug`,
    memberId,
  );
  return {
    agents: rows.slice(0, max).map((a) => ({
      slug: a.slug,
      name: a.name,
      platform: a.platform,
      ...(a.orchestrator === 1 ? { orchestrator: true } : {}),
      ...(a.description ? { description: a.description } : {}),
      roles: agentRoles(db, a.id)
        .filter((r) => !r.archived_at)
        .map((r) => r.slug),
    })),
    more: Math.max(0, rows.length - max),
  };
}

export interface SaveAgentInput {
  id?: string;
  rev?: number;
  name?: string;
  slug?: string;
  /** The connection (platform) the agent runs on: its client id. */
  platform?: string;
  /** Role slugs or ids. Replaces the list. */
  roles?: string[];
  /** Concurrent in-progress tasks that count as 100% load. Defaults to 3 on create. */
  capacity?: number;
  /** What the agent does and its standing duties (max MAX_AGENT_DESCRIPTION characters). */
  description?: string;
  /** Required on create over MCP; optional for the owner in the dashboard. */
  idempotency_key?: string;
  /**
   * Owner only, on create with `slug` (or when renaming to it, #457): give an agent the slug of a deleted agent whose history is
   * recorded under it. That history (log, checkpoints, claimed tasks) then reads as the new agent's (#453).
   */
  reuse_slug?: boolean;
}

function ownerOnly(actor: Actor): void {
  if (actor.kind !== 'owner') throw new DomainError('forbidden', 'only the owner can create, change or remove agents');
}

export { assertCanManageAgents };

/** Only the owner moves or archives the orchestrator agent: who orchestrates is the owner's decision. */
function assertNotOrchestratorForOthers(actor: Actor, a: AgentRow, what: string): void {
  if (actor.kind !== 'owner' && a.orchestrator === 1) throw new DomainError('forbidden', `only the owner can ${what} the orchestrator agent "${a.slug}", in the dashboard`);
}

/** Trimmed agent description, or an error when it is too long. */
function parseDescription(value: unknown): string {
  if (typeof value !== 'string') throw invalid('description must be text');
  const v = value.trim();
  if (v.length > MAX_AGENT_DESCRIPTION) throw invalid(`description is ${v.length} characters; the limit is ${MAX_AGENT_DESCRIPTION}, because it travels with every task addressed to the agent`);
  return v;
}

function requirePlatform(db: DB, memberId: string, clientId: string, mustBeActive = true): { client_id: string; name: string } {
  const c = get<{ client_id: string; name: string; revoked_at: string | null }>(db, 'SELECT client_id, name, revoked_at FROM connection WHERE member_id = ? AND client_id = ?', memberId, clientId);
  if (!c) throw invalid(`platform not found: ${clientId}`);
  if (c.revoked_at && mustBeActive) throw invalid(`platform "${c.name}" is revoked; approve it again before adding or updating an agent on it`);
  return c;
}

/**
 * Resolves role refs to active roles. An archived role is accepted only when it is in `keepArchived`:
 * a role the agent already holds and that was archived since may be sent back unchanged, so an
 * edit form that resends the agent's roles is not refused because of it (#451). It is never granted anew.
 */
function resolveRoles(db: DB, memberId: string, refs: string[], keepArchived: ReadonlySet<string> = new Set()): { id: string; slug: string }[] {
  if (refs.length > MAX_AGENT_ROLES) throw invalid(`at most ${MAX_AGENT_ROLES} roles per agent`);
  const out = new Map<string, { id: string; slug: string }>();
  for (const ref of refs) {
    const r = roleByRef(db, memberId, String(ref), true);
    if (!r || (r.archived_at && !keepArchived.has(r.id))) throw invalid(`role not found or archived: ${ref}`);
    out.set(r.id, { id: r.id, slug: r.slug });
  }
  return [...out.values()];
}

/**
 * A platform marked as running one agent stops being one whenever its set of agents changes: an agent
 * joins, leaves or is removed. From then on a call that names nobody is nobody's again, so nothing is
 * written under the wrong agent, and the owner marks the platform again if it is still true.
 */
function endSoleAgent(db: DB, actor: Actor, clientId: string | null) {
  if (!clientId) return [];
  const c = get<{ sole_agent: number }>(db, 'SELECT sole_agent FROM connection WHERE client_id = ? AND member_id = ?', clientId, actor.memberId);
  if (c?.sole_agent !== 1) return [];
  assertMayChangeSoleAgent(db, actor, clientId);
  const priorAgent = soleAgent(db, clientId)?.id;
  run(db, 'UPDATE connection SET sole_agent = 0 WHERE client_id = ?', clientId);
  return [{ platform_id: clientId, before: { sole_agent: true, ...(priorAgent ? { agent_id: priorAgent } : {}) }, after: { sole_agent: false } }];
}

function setRoles(db: DB, agentId: string, roles: { id: string }[]): void {
  run(db, 'DELETE FROM agent_role WHERE agent_id = ?', agentId);
  for (const r of roles) run(db, 'INSERT INTO agent_role (agent_id, role_id) VALUES (?,?)', agentId, r.id);
}

/**
 * The log, checkpoints and claims record an agent by its slug, so a slug belongs to one agent for good:
 * the slug of a removed agent that has history is not given to a new one (#141) unless the owner explicitly
 * gives it back with `reuse_slug` (#453). The slug can change while role checks are in warn mode (#457); the
 * old one then stays with the agent as a former short name (`agent_slug_alias`) and is never given to another.
 */
function slugHasHistory(db: DB, memberId: string, slug: string): boolean {
  return !!get(db, 'SELECT 1 FROM agent_slug_history WHERE member_id = ? AND slug = ? LIMIT 1', memberId, slug);
}

// RESERVED_AGENT_SLUGS: the short names the workspace uses for whoever is not a named agent (the owner, the server
// itself, an agent that named none) when it shows who created or closed a task. An agent may not take one (#565).
const reservedSlug = (slug: string) => invalid(`the slug "${slug}" is reserved: the workspace uses it for ${slug === 'owner' ? 'the owner' : slug === 'system' ? 'the server itself' : 'an agent that named none'}; choose another slug`);

const slugTaken = (db: DB, memberId: string, slug: string) => RESERVED_AGENT_SLUGS.has(slug) || !!findAgent(db, memberId, slug) || slugHasHistory(db, memberId, slug);

/** Slugs with recorded history whose agent was deleted: the owner can give one back to a new agent (#453). */
export function removedAgentSlugs(db: DB, memberId: string): string[] {
  return all<{ slug: string }>(
    db,
    `SELECT h.slug FROM agent_slug_history h WHERE h.member_id = ? AND NOT EXISTS (SELECT 1 FROM agent a WHERE a.member_id = h.member_id AND a.slug = h.slug)
       AND NOT EXISTS (SELECT 1 FROM agent_slug_alias al WHERE al.member_id = h.member_id AND al.slug = h.slug) ORDER BY h.slug`,
    memberId,
  ).map((r) => r.slug);
}

/**
 * A slug made from the name; one that is taken gets the next free number. A name with no Latin letters
 * or digits (for example in Cyrillic) has nothing to build on, and a made-up slug would be a handle
 * nobody can remember, so the owner must pass one.
 */
function freeSlug(db: DB, memberId: string, name: string): string {
  const made = slugify(name);
  if (made === 'item' && !/item/i.test(name)) throw invalid(`the name "${name.trim()}" has no Latin letters or digits to make a slug from: pass slug (lowercase letters, digits and dashes), the short name the agent passes as agent`);
  const base = made.slice(0, 55);
  if (!slugTaken(db, memberId, base)) return base;
  for (let n = 2; n < 1000; n++) if (!slugTaken(db, memberId, `${base}-${n}`)) return `${base}-${n}`;
  throw new DomainError('conflict', `could not find a free slug for "${name}"; pass slug`);
}

/**
 * The short name may change in either role-check mode (#457; decision 0014 made the mode inert).
 * The new one follows the rules for a new agent's: format (checked by the caller), not taken, not an archived
 * agent's, and not a removed agent's unless the owner gives it back with `reuse_slug`. One of this agent's
 * own former short names may be taken again.
 */
function assertMayRename(db: DB, actor: Actor, a: AgentRow, slug: string, reuseSlug: boolean): void {
  if (RESERVED_AGENT_SLUGS.has(slug) && slug !== a.slug) throw reservedSlug(slug);
  const other = findAgent(db, actor.memberId, slug);
  if (other && other.id !== a.id) {
    if (other.archived_at) throw new DomainError('conflict', `the archived agent "${other.name}" has the slug "${slug}"; restore it, or choose another slug`, { agent_id: other.id, archived: true });
    throw new DomainError('conflict', `the slug "${slug}" is already used by the agent "${other.name}"`, { agent_id: other.id });
  }
  if (other || !slugHasHistory(db, actor.memberId, slug)) return;
  if (!reuseSlug) {
    throw new DomainError('conflict', `the slug "${slug}" belonged to a removed agent and its history is recorded under it; choose another slug, or the owner can give it back with reuse_slug`, { slug, removed: true });
  }
  if (actor.kind !== 'owner') throw new DomainError('forbidden', 'only the owner can give a deleted agent\'s short name to another agent, in the dashboard');
}

/**
 * Moves what the workspace records under an agent's short name to the new one, in the transaction of the
 * rename. The old short name stays with the agent as an alias, so the append-only log and the versions, which
 * keep the old short name, still show on it, and nobody else can take the old one (#457).
 */
function renameRecordedSlug(db: DB, a: AgentRow, from: string, to: string, at: string): void {
  run(db, 'DELETE FROM agent_slug_alias WHERE member_id = ? AND slug = ?', a.member_id, to);
  run(db, 'INSERT INTO agent_slug_alias (member_id, slug, agent_id, renamed_at) VALUES (?,?,?,?)', a.member_id, from, a.id, at);
  for (const [table, column] of [
    ['task', 'claimed_agent'],
    ['task', 'creator_agent'],
    ['task_comment', 'agent'],
    ['checkpoint', 'agent'],
    ['review_reply', 'agent'],
    ['review_comment', 'agent'],
  ] as const) {
    run(db, `UPDATE ${table} SET ${column} = ? WHERE member_id = ? AND ${column} = ?`, to, a.member_id, from);
  }
  // closed_by also holds 'owner', 'system' and 'agent' for closers that are not a named agent; an agent from before
  // those were reserved may still have one of them as its slug, and must not take over the owner's closings.
  if (!RESERVED_AGENT_SLUGS.has(from)) run(db, 'UPDATE task SET closed_by = ? WHERE member_id = ? AND closed_by = ?', to, a.member_id, from);
  run(db, 'UPDATE document SET synced_by = ? WHERE member_id = ? AND synced_by = ?', `agent:${to}`, a.member_id, `agent:${from}`);
  run(db, 'UPDATE project SET stage_updated_by = ? WHERE member_id = ? AND stage_updated_by = ?', `agent:${to}`, a.member_id, `agent:${from}`);
  run(db, 'UPDATE project SET version_updated_by = ? WHERE member_id = ? AND version_updated_by = ?', `agent:${to}`, a.member_id, `agent:${from}`);
}

export function saveAgent(db: DB, actor: Actor, input: SaveAgentInput, audit?: { reverts_event_id: number }) {
  assertCanManageAgents(db, actor);
  checkLen('name', input.name, LIMITS.title);
  if (input.slug !== undefined && !/^[a-z0-9][a-z0-9-]{0,59}$/.test(input.slug)) throw invalid('slug must be lowercase letters, digits and dashes (max 60)');
  if (input.roles !== undefined && !Array.isArray(input.roles)) throw invalid('roles must be a list of role slugs or ids');
  const capacityOnCreate = input.capacity !== undefined ? parseCapacity(input.capacity) : DEFAULT_AGENT_CAPACITY;
  return tx(db, () => {
    if (!input.id) {
      if (actor.kind !== 'owner' && !input.idempotency_key?.trim()) throw invalid('idempotency_key is required to create an agent');
      return idempotent(db, actor.memberId, input.idempotency_key, 'save_agent', () => {
        if (!input.name?.trim()) throw invalid('name is required to create an agent');
        if (!input.platform) throw invalid('platform is required to create an agent');
        const platform = requirePlatform(db, actor.memberId, input.platform);
        if (input.reuse_slug && !input.slug) throw invalid('reuse_slug needs slug: the short name of the deleted agent to give back');
        if (input.reuse_slug && actor.kind !== 'owner') throw new DomainError('forbidden', 'only the owner can give a deleted agent\'s short name to a new agent, in the dashboard');
        if (input.slug !== undefined && RESERVED_AGENT_SLUGS.has(input.slug)) throw reservedSlug(input.slug);
        const slug = input.slug ?? freeSlug(db, actor.memberId, input.name);
        const existing = findAgent(db, actor.memberId, slug);
        if (existing?.archived_at) {
          throw new DomainError('conflict', `the archived agent "${existing.name}" has the slug "${slug}"; restore it instead of adding a new one`, { agent_id: existing.id, archived: true });
        }
        if (existing) throw new DomainError('conflict', `an agent with slug "${slug}" already exists`);
        const reused = slugHasHistory(db, actor.memberId, slug);
        if (reused && !input.reuse_slug) {
          throw new DomainError('conflict', `the slug "${slug}" belonged to a removed agent and its history is recorded under it; choose another slug, or the owner can give it back with reuse_slug`, { slug, removed: true });
        }
        const roles = resolveRoles(db, actor.memberId, input.roles ?? []);
        const description = input.description !== undefined ? parseDescription(input.description) : '';
        const sideEffects = endSoleAgent(db, actor, platform.client_id);
        const id = newId('agt');
        const at = now();
        run(db, 'INSERT INTO agent (id, member_id, client_id, slug, name, capacity, description, rev, created_at, updated_at) VALUES (?,?,?,?,?,?,?,1,?,?)', id, actor.memberId, platform.client_id, slug, input.name.trim(), capacityOnCreate, description, at, at);
        setRoles(db, id, roles);
        syncPlatformRoles(db, actor, platform.client_id, { reason: 'agent_created', agent: slug });
        const created = requireAgent(db, actor.memberId, id);
        const after = agentSnapshot(db, created);
        recordEvent(db, actor, 'agent', id, 'agent.created', `Agent "${input.name.trim()}" added on ${platform.name}`, {
          slug,
          platform: platform.name,
          roles: roles.map((r) => r.slug),
          capacity: capacityOnCreate,
          ...(reused ? { slug_reused: true } : {}),
          before: { name: null, platform: null, roles: [], capacity: null, state: 'none' },
          after, ...(sideEffects.length ? { platform_side_effects: sideEffects } : {}),
        });
        return agentView(db, created);
      });
    }
    const a = requireAgent(db, actor.memberId, input.id);
    checkRev('agent', a.slug, a.rev, input.rev);
    const before = agentSnapshot(db, a);
    const changed: string[] = [];
    const sets: string[] = [];
    const vals: unknown[] = [];
    if (input.name !== undefined && input.name.trim() !== a.name) {
      if (!input.name.trim()) throw invalid('name must not be empty');
      sets.push('name = ?');
      vals.push(input.name.trim());
      changed.push('name');
    }
    if (input.capacity !== undefined) {
      const capacity = parseCapacity(input.capacity);
      if (capacity !== a.capacity) {
        sets.push('capacity = ?');
        vals.push(capacity);
        changed.push('capacity');
      }
    }
    const renamedFrom = input.slug !== undefined && input.slug !== a.slug ? a.slug : undefined;
    if (renamedFrom) {
      assertMayRename(db, actor, a, input.slug!, input.reuse_slug === true);
      sets.push('slug = ?');
      vals.push(input.slug!);
      changed.push('slug');
    }
    const moved = input.platform !== undefined && input.platform !== a.client_id;
    if (moved) assertNotOrchestratorForOthers(actor, a, 'move');
    // Non-owner updates (including role changes and moving to another platform) are
    // refused when the agent's current platform is revoked. The owner dashboard may
    // still edit an agent there. Archive/restore stay allowed for ordinary agents on
    // a revoked platform (see setAgentArchived).
    if (actor.kind !== 'owner' && a.client_id) requirePlatform(db, actor.memberId, a.client_id, true);
    const platform = moved
      ? requirePlatform(db, actor.memberId, input.platform!)
      : a.client_id
        ? requirePlatform(db, actor.memberId, a.client_id, actor.kind !== 'owner' ? true : false)
        : undefined;
    const held = agentRoles(db, a.id);
    const sideEffects: ReturnType<typeof endSoleAgent> = [];
    if (moved) {
      sets.push('client_id = ?');
      vals.push(platform!.client_id);
      changed.push('platform');
      sideEffects.push(...endSoleAgent(db, actor, platform!.client_id), ...endSoleAgent(db, actor, a.client_id));
    }
    if (input.roles !== undefined) {
      const heldArchived = new Set(held.filter((r) => r.archived_at).map((r) => r.id));
      const next = resolveRoles(db, actor.memberId, input.roles, heldArchived);
      const heldIds = new Set(held.map((r) => r.id));
      const added = next.filter((r) => !heldIds.has(r.id));
      if (!platform && added.length) throw invalid(`agent "${a.slug}" has no platform yet: attach it to a platform before giving it roles`);
      const heldSorted = held
        .map((r) => r.id)
        .sort();
      if (JSON.stringify(heldSorted) !== JSON.stringify(next.map((r) => r.id).sort())) {
        setRoles(db, a.id, next);
        changed.push('roles');
      }
    }
    if (input.description !== undefined) {
      const description = parseDescription(input.description);
      if (description !== (a.description ?? '')) {
        sets.push('description = ?');
        vals.push(description);
        changed.push('description');
      }
    }
    if (changed.length === 0) return { ...agentView(db, a), unchanged: true };
    const at = now();
    sets.push('rev = rev + 1', 'updated_at = ?');
    vals.push(at, a.id);
    if (renamedFrom) renameRecordedSlug(db, a, renamedFrom, input.slug!, at);
    run(db, `UPDATE agent SET ${sets.join(', ')} WHERE id = ?`, ...vals);
    if (changed.includes('roles') || moved) {
      syncPlatformRoles(db, actor, a.client_id, { reason: moved ? 'agent_moved' : 'agent_roles_changed', agent: a.slug });
      if (moved) syncPlatformRoles(db, actor, platform!.client_id, { reason: 'agent_moved', agent: a.slug });
    }
    const updated = requireAgent(db, actor.memberId, a.id);
    const view = agentView(db, updated);
    const after = agentSnapshot(db, updated);
    recordEvent(db, actor, 'agent', a.id, 'agent.updated', `Agent "${view.name}" updated: ${changed.join(', ')}`, {
      changed,
      slug: view.slug,
      ...(renamedFrom ? { previous_slug: renamedFrom, irreversible: true } : {}),
      platform: view.platform?.name ?? null,
      roles: view.roles.map((r) => r.slug),
      before,
      after, ...(sideEffects.length ? { platform_side_effects: sideEffects } : {}),
      ...audit,
    });
    return view;
  });
}

/**
 * Ticks or clears the orchestrator on one agent. Owner only, in the dashboard: the orchestrator may change
 * the rules, work type instructions, agent descriptions, projects and anyone's tasks and documents, so who
 * holds it is never handed over through MCP. Ticking an agent clears the tick from any other agent.
 */
export function setAgentOrchestrator(db: DB, actor: Actor, ref: string, on: boolean) {
  ownerOnly(actor);
  return tx(db, () => {
    const a = requireAgent(db, actor.memberId, ref);
    if (on && a.archived_at) throw invalid(`agent "${a.slug}" is archived; restore it before making it the orchestrator`);
    if ((a.orchestrator === 1) === on) return { ...agentView(db, a), unchanged: true };
    const previous = on ? get<AgentRow>(db, 'SELECT * FROM agent WHERE member_id = ? AND orchestrator = 1 AND id <> ?', actor.memberId, a.id) : undefined;
    const at = now();
    if (previous) {
      run(db, 'UPDATE agent SET orchestrator = 0, rev = rev + 1, updated_at = ? WHERE id = ?', at, previous.id);
      recordEvent(db, actor, 'agent', previous.id, 'agent.updated', `Agent "${previous.name}" is no longer the orchestrator`, {
        changed: ['orchestrator'], slug: previous.slug, before: { orchestrator: true }, after: { orchestrator: false },
      });
    }
    run(db, 'UPDATE agent SET orchestrator = ?, rev = rev + 1, updated_at = ? WHERE id = ?', on ? 1 : 0, at, a.id);
    recordEvent(db, actor, 'agent', a.id, 'agent.updated', on ? `Agent "${a.name}" is now the orchestrator` : `Agent "${a.name}" is no longer the orchestrator`, {
      changed: ['orchestrator'], slug: a.slug, before: { orchestrator: !on }, after: { orchestrator: on },
      ...(previous ? { replaced: previous.slug } : {}),
    });
    return agentView(db, requireAgent(db, actor.memberId, a.id));
  });
}

/** Soft-archive or restore an agent. Hidden from start and routing while archived; slug and history are kept. */
export function setAgentArchived(db: DB, actor: Actor, ref: string, archived: boolean, audit?: { reverts_event_id: number }) {
  assertCanManageAgents(db, actor);
  return tx(db, () => {
    const a = requireAgent(db, actor.memberId, ref);
    if (archived && actor.kind !== 'owner' && (actor.agent === a.slug || (!actor.agent && a.client_id && a.client_id === actor.connectionId))) {
      throw new DomainError('forbidden', 'an agent cannot archive itself; name the acting agent to archive another agent on the same platform');
    }
    if (actor.kind !== 'owner') {
      if (a.orchestrator === 1) addWarning({ code: 'privileged_agent', message: 'This agent is the orchestrator' });
    }
    if (!!a.archived_at === archived) return { ...agentView(db, a), unchanged: true };
    assertNotOrchestratorForOthers(actor, a, archived ? 'archive' : 'restore');
    const before = agentSnapshot(db, a);
    // An active sole agent is affected only by archiving it or by restoring another.
    const sideEffects = endSoleAgent(db, actor, a.client_id);
    // An archived agent stops being the orchestrator; the owner ticks one again on the dashboard.
    run(db, `UPDATE agent SET archived_at = ?, ${archived ? 'orchestrator = 0, ' : ''}rev = rev + 1, updated_at = ? WHERE id = ?`, archived ? now() : null, now(), a.id);
    syncPlatformRoles(db, actor, a.client_id, { reason: archived ? 'agent_archived' : 'agent_restored', agent: a.slug });
    const updated = requireAgent(db, actor.memberId, a.id);
    const view = agentView(db, updated);
    const after = agentSnapshot(db, updated);
    recordEvent(db, actor, 'agent', a.id, archived ? 'agent.archived' : 'agent.restored', `Agent "${view.name}" ${archived ? 'archived' : 'restored'}`, {
      slug: view.slug,
      platform: view.platform?.name ?? null,
      roles: view.roles.map((r) => r.slug),
      before,
      after, ...(sideEffects.length ? { platform_side_effects: sideEffects } : {}),
      ...audit,
    });
    return view;
  });
}

/** Removes the record only after any exclusive role bindings have been cleared. */
export function deleteAgent(db: DB, actor: Actor, ref: string) {
  ownerOnly(actor);
  return tx(db, () => {
    const a = requireAgent(db, actor.memberId, ref);
    if (get(db, 'SELECT 1 FROM role_binding WHERE agent_id = ?', a.id)) throw invalid('the agent is still bound to roles; change or clear the bindings first');
    const sideEffects = endSoleAgent(db, actor, a.client_id);
    // Routines may optionally reference an agent; clear the binding so delete is not blocked by FK.
    run(db, 'UPDATE routine SET agent_id = NULL WHERE agent_id = ?', a.id);
    // Webhooks that target this agent go with it (#464), as a role's webhooks go with the role; deliveries cascade.
    const webhooks = all<{ id: string }>(db, 'SELECT id FROM webhook WHERE agent_id = ?', a.id).map((w) => w.id);
    run(db, 'DELETE FROM webhook WHERE agent_id = ?', a.id);
    run(db, 'DELETE FROM agent_slug_alias WHERE agent_id = ?', a.id);
    run(db, 'DELETE FROM agent WHERE id = ?', a.id);
    syncPlatformRoles(db, actor, a.client_id, { reason: 'agent_deleted', agent: a.slug });
    recordEvent(db, actor, 'agent', a.id, 'agent.deleted', `Agent "${a.name}" removed`, {
      slug: a.slug,
      before: { exists: true, name: a.name, platform_id: a.client_id },
      after: { exists: false },
      irreversible: true,
      ...(webhooks.length ? { deleted_webhooks: webhooks } : {}),
      ...(sideEffects.length ? { platform_side_effects: sideEffects } : {}),
    });
    return { id: a.id, deleted: true };
  });
}

/** What `start` tells an agent about itself: its name, platform and the roles it may take. */
export function agentSelf(db: DB, memberId: string, ref: string) {
  const a = findAgent(db, memberId, ref);
  if (!a || a.archived_at) return undefined;
  const v = agentView(db, a);
  return { slug: v.slug, name: v.name, platform: v.platform?.name ?? null, roles: v.roles.filter((r) => r.usable).map((r) => r.slug) };
}

/**
 * Working rules plus each assigned role's instruction — what `start` sends this agent, as separate
 * sources for the owner detail page (#385).
 */
export function agentInstructionSources(db: DB, memberId: string, agentId: string) {
  const rules = findRules(db, memberId);
  const working_rules = rules
    ? {
        id: rules.id,
        slug: rules.slug,
        text: currentBody(db, rules.current_version),
        version: rules.current_version
          ? (get<{ number: number }>(db, 'SELECT number FROM version WHERE id = ?', rules.current_version)?.number ?? 0)
          : 0,
        updated_at: rules.updated_at,
      }
    : null;
  const roles = all<RoleRow>(
    db,
    `SELECT r.* FROM agent_role ar JOIN role r ON r.id = ar.role_id WHERE ar.agent_id = ? ORDER BY r.name, r.slug`,
    agentId,
  ).map((r) => ({
    id: r.id,
    slug: r.slug,
    name: r.name,
    instruction: currentBody(db, r.current_version),
    instruction_version: r.current_version
      ? (get<{ number: number }>(db, 'SELECT number FROM version WHERE id = ?', r.current_version)?.number ?? 0)
      : 0,
    updated_at: r.updated_at,
  }));
  return { working_rules, roles };
}

/**
 * Documents that apply to an agent: workspace-wide, attached to one of its roles, or attached to a
 * project it works in (role binding or an open/closed non-archived task it is addressed to or claimed).
 */
export function agentApplicableDocuments(db: DB, memberId: string, agent: AgentRow) {
  const roleIds = all<{ role_id: string }>(db, 'SELECT role_id FROM agent_role WHERE agent_id = ?', agent.id).map((r) => r.role_id);
  const projectIds = new Set<string>();
  if (roleIds.length) {
    const placeholders = roleIds.map(() => '?').join(',');
    for (const row of all<{ project_id: string }>(
      db,
      `SELECT project_id FROM role_binding WHERE role_id IN (${placeholders}) AND project_id IS NOT NULL`,
      ...roleIds,
    )) {
      projectIds.add(row.project_id);
    }
  }
  for (const row of all<{ project_id: string }>(
    db,
    `SELECT DISTINCT project_id FROM task
     WHERE member_id = ? AND archived_at IS NULL AND project_id IS NOT NULL
       AND (agent_id = ? OR claimed_agent = ?)`,
    memberId,
    agent.id,
    agent.slug,
  )) {
    projectIds.add(row.project_id);
  }

  const clauses = ["(d.scope_type = 'workspace')"];
  const args: string[] = [memberId];
  if (roleIds.length) {
    clauses.push(`(d.scope_type = 'role' AND d.scope_id IN (${roleIds.map(() => '?').join(',')}))`);
    args.push(...roleIds);
  }
  if (projectIds.size) {
    const ids = [...projectIds];
    clauses.push(`(d.scope_type = 'project' AND d.scope_id IN (${ids.map(() => '?').join(',')}))`);
    args.push(...ids);
  }

  const rows = all<DocumentRow>(
    db,
    `SELECT d.* FROM document d WHERE d.member_id = ? AND (${clauses.join(' OR ')})
     ORDER BY d.updated_at DESC, d.id DESC`,
    ...args,
  );
  return rows.map((d) => {
    const view = documentView(db, d, true);
    const scope = view.attached_to;
    let attached_to: { type: 'workspace' } | { type: 'role' | 'project'; id: string; slug: string; name: string };
    if (scope.type === 'workspace') {
      attached_to = { type: 'workspace' };
    } else {
      const id = scope.id!;
      const slug = scope.slug ?? id;
      const scopeType: 'role' | 'project' = scope.type === 'role' ? 'role' : 'project';
      const name =
        scopeType === 'role'
          ? (get<{ name: string }>(db, 'SELECT name FROM role WHERE id = ?', id)?.name ?? slug)
          : (get<{ name: string }>(db, 'SELECT name FROM project WHERE id = ?', id)?.name ?? slug);
      attached_to = { type: scopeType, id, slug, name };
    }
    return {
      id: view.id,
      title: view.title,
      kind: view.kind,
      body: (view.body as string | undefined) ?? '',
      version: view.version,
      archived: view.archived,
      updated_at: view.updated_at,
      attached_to,
      // #443: the sync line on the agent page.
      synced_at: view.synced_at,
      synced_by: view.synced_by,
      sync_stale: view.sync_stale,
    };
  });
}

/**
 * Everything the owner wants to see about one agent on its page: the record, the open tasks addressed
 * to it or claimed by it, its last checkpoint and what it changed most recently. Read-only.
 */
export function agentOverview(db: DB, memberId: string, ref: string, includeHistory = true) {
  const a = requireAgent(db, memberId, ref);
  const task = (t: { id: string; title: string; status: string; role: string | null; project: string | null }) => t;
  const cols = `t.id, t.title, t.status, r.slug AS role, p.slug AS project FROM task t LEFT JOIN role r ON r.id = t.role_id LEFT JOIN project p ON p.id = t.project_id`;
  const open = "t.archived_at IS NULL AND t.status NOT IN ('done','cancelled')";
  const addressed = all<Parameters<typeof task>[0]>(db, `SELECT ${cols} WHERE t.member_id = ? AND t.agent_id = ? AND ${open} ORDER BY t.updated_at DESC LIMIT 50`, memberId, a.id).map(task);
  const claimed = all<Parameters<typeof task>[0]>(
    db,
    `SELECT ${cols} WHERE t.member_id = ? AND t.claimed_agent = ? AND (t.agent_id IS NULL OR t.agent_id <> ?) AND ${open} ORDER BY t.updated_at DESC LIMIT 50`,
    memberId,
    a.slug,
    a.id,
  ).map(task);
  const checkpoint = includeHistory ? get<{ id: string; done: string; stopped_at: string; next: string; created_at: string; role: string; project: string | null }>(
    db,
    `SELECT c.id, c.done, c.stopped_at, c.next, c.created_at, r.slug AS role, p.slug AS project FROM checkpoint c
     JOIN role r ON r.id = c.role_id LEFT JOIN project p ON p.id = c.project_id
     WHERE c.member_id = ? AND c.agent = ? ORDER BY c.created_at DESC, c.rowid DESC LIMIT 1`,
    memberId,
    a.slug,
  ) : undefined;
  const recent = includeHistory ? all<{ id: number; at: string; claimed_role: string | null; entity_type: string; entity_id: string | null; action: string; summary: string }>(
    db,
    `SELECT id, at, claimed_role, entity_type, entity_id, action, summary FROM event WHERE member_id = ? AND agent IN (${recordedSlugs(db, a).map(() => '?').join(',')}) ORDER BY id DESC LIMIT 20`,
    memberId,
    ...recordedSlugs(db, a),
  ) : [];
  return {
    ...agentView(db, a),
    instructions: agentInstructionSources(db, memberId, a.id),
    documents: agentApplicableDocuments(db, memberId, a),
    tasks_for_agent: addressed,
    tasks_claimed: claimed,
    last_checkpoint: checkpoint ?? null,
    recent,
  };
}
