import { all, get, now, run, tx, type DB } from '../db/db.ts';
import { actorHasEditAny, agentMayTake, isRoleAllowedForConnection, roleByRef } from './access.ts';
import { checkLen, checkRev, DomainError, idempotent, invalid, LIMITS, newId, notFound, recordEvent, slugify, type Actor } from './core.ts';

/**
 * An agent is a named bot on one platform (an approved connection) with the roles it may take. After a zip
 * import an agent has no platform until the owner attaches it to one; until then it can do nothing.
 * (decision 0006, amended in #206). The owner, or a role with edit_any (the coordinator) over MCP,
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
  rev: number;
  created_at: string;
  updated_at: string;
  archived_at: string | null;
}

export const MAX_AGENT_ROLES = 50;

export function findAgent(db: DB, memberId: string, ref: string): AgentRow | undefined {
  return get<AgentRow>(db, 'SELECT * FROM agent WHERE member_id = ? AND (id = ? OR slug = ?)', memberId, ref, ref);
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
    name: a.name,
    platform: a.client_id ? { id: a.client_id, name: c?.name ?? a.client_id, active: !!c && !c.revoked_at } : null,
    // usable: the role is also on the platform's confirmed list, so the agent can really act as it.
    roles: agentRoles(db, a.id).map((r) => ({ id: r.id, slug: r.slug, name: r.name, archived: !!r.archived_at, usable: agentMayTake(db, a.id, r.id) })),
    rev: a.rev,
    archived: !!a.archived_at,
    created_at: a.created_at,
    updated_at: a.updated_at,
  };
}

/** Name, platform, roles and whether the agent is active or archived, for the event log. */
function agentSnapshot(db: DB, a: AgentRow) {
  const v = agentView(db, a);
  return {
    name: v.name,
    platform: v.platform?.name ?? null,
    roles: v.roles.map((r) => r.slug),
    state: v.archived ? 'archived' : 'active',
  };
}

export function listAgents(db: DB, memberId: string) {
  return all<AgentRow>(db, 'SELECT * FROM agent WHERE member_id = ? ORDER BY name, slug', memberId).map((a) => agentView(db, a));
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
      roles: agentRoles(db, a.id)
        .filter((r) => agentMayTake(db, a.id, r.id))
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
  /** Required on create over MCP; optional for the owner in the dashboard. */
  idempotency_key?: string;
}

function ownerOnly(actor: Actor): void {
  if (actor.kind !== 'owner') throw new DomainError('forbidden', 'only the owner can create, change or remove agents');
}

/**
 * The owner, or a connection whose claimed role has edit_any (the coordinator).
 * In any enforcement mode the claimed role must be on this connection's confirmed
 * list, and a named acting agent (when one is passed) must be allowed to take it.
 * Warn mode must not let a spoofed coordinator claim through.
 */
export function assertCanManageAgents(db: DB, actor: Actor, agentRef?: string): void {
  if (actor.kind === 'owner') return;
  if (!actorHasEditAny(db, actor)) {
    throw new DomainError('forbidden', 'only the owner or a role marked as allowed to edit any item can create, change, archive or restore agents');
  }
  const role = roleByRef(db, actor.memberId, actor.role!, true);
  if (!role || role.archived_at || role.edit_any !== 1) {
    throw new DomainError('forbidden', 'only the owner or a role marked as allowed to edit any item can create, change, archive or restore agents');
  }
  if (!actor.connectionId || !isRoleAllowedForConnection(db, actor.connectionId, role.id)) {
    const confirmed = actor.connectionId ? get(db, 'SELECT 1 FROM connection WHERE client_id = ? AND roles_confirmed_at IS NOT NULL', actor.connectionId) : undefined;
    const message = confirmed
      ? `role "${role.slug}" is not on this connection's confirmed allow-list`
      : `role "${role.slug}" is not on a confirmed allow-list for this connection (a suggested list, if any, has no effect until the owner confirms it)`;
    throw new DomainError('forbidden', message);
  }
  const ref = (agentRef ?? actor.agent)?.trim();
  if (!ref) return;
  const a = get<{ id: string; slug: string; client_id: string | null; archived_at: string | null }>(
    db,
    'SELECT id, slug, client_id, archived_at FROM agent WHERE member_id = ? AND (id = ? OR slug = ?)',
    actor.memberId,
    ref,
    ref,
  );
  if (!a) throw new DomainError('forbidden', `agent not found: ${ref}`);
  if (a.archived_at) throw new DomainError('forbidden', `agent "${a.slug}" is archived`);
  if (a.client_id !== actor.connectionId) throw new DomainError('forbidden', `agent "${a.slug}" does not run on this platform`);
  if (!agentMayTake(db, a.id, role.id)) {
    throw new DomainError(
      'forbidden',
      `agent "${a.slug}" may not take the role "${role.slug}"; the owner sets an agent's roles, within the roles confirmed for its platform, on the Platforms screen`,
    );
  }
}

function roleIsPrivileged(db: DB, roleId: string): boolean {
  const r = get<{ edit_any: number; routes_tasks: number }>(db, 'SELECT edit_any, routes_tasks FROM role WHERE id = ?', roleId);
  return !!r && (r.edit_any === 1 || r.routes_tasks === 1);
}

/**
 * A coordinator may not add or remove a role that has edit_any or routes_tasks; those stay
 * owner-only in the dashboard. Keeping an already-held privileged role is allowed.
 */
function assertPrivilegedRolesUnchanged(db: DB, actor: Actor, heldIds: Set<string>, next: { id: string; slug: string }[]): void {
  if (actor.kind === 'owner') return;
  const nextIds = new Set(next.map((r) => r.id));
  const added = next.filter((r) => !heldIds.has(r.id) && roleIsPrivileged(db, r.id)).map((r) => r.slug);
  const removed = [...heldIds].filter((id) => !nextIds.has(id) && roleIsPrivileged(db, id));
  const removedSlugs = removed.map((id) => get<{ slug: string }>(db, 'SELECT slug FROM role WHERE id = ?', id)?.slug ?? id);
  const bad = [...added, ...removedSlugs];
  if (bad.length) {
    throw new DomainError('forbidden', `roles with edit_any or routes_tasks can only be assigned or removed by the owner in the dashboard: ${bad.join(', ')}`, { roles: bad });
  }
}

function requirePlatform(db: DB, memberId: string, clientId: string, mustBeActive = true): { client_id: string; name: string } {
  const c = get<{ client_id: string; name: string; revoked_at: string | null }>(db, 'SELECT client_id, name, revoked_at FROM connection WHERE member_id = ? AND client_id = ?', memberId, clientId);
  if (!c) throw invalid(`platform not found: ${clientId}`);
  if (c.revoked_at && mustBeActive) throw invalid(`platform "${c.name}" is revoked; approve it again before adding or updating an agent on it`);
  return c;
}

function resolveRoles(db: DB, memberId: string, refs: string[]): { id: string; slug: string }[] {
  if (refs.length > MAX_AGENT_ROLES) throw invalid(`at most ${MAX_AGENT_ROLES} roles per agent`);
  const out = new Map<string, { id: string; slug: string }>();
  for (const ref of refs) {
    const r = roleByRef(db, memberId, String(ref), false);
    if (!r) throw invalid(`role not found or archived: ${ref}`);
    out.set(r.id, { id: r.id, slug: r.slug });
  }
  return [...out.values()];
}

/** The platform's confirmed list is the ceiling: an agent can be given only roles the owner confirmed for its platform. */
function assertOnPlatform(db: DB, platform: { client_id: string; name: string }, roles: { id: string; slug: string }[]): void {
  const off = roles.filter((r) => !isRoleAllowedForConnection(db, platform.client_id, r.id)).map((r) => r.slug);
  if (off.length) {
    throw new DomainError('invalid', `not confirmed for the platform "${platform.name}": ${off.join(', ')}. Confirm the platform's role list first, then give the role to the agent`, { roles: off });
  }
}

/**
 * A platform marked as running one agent stops being one whenever its set of agents changes: an agent
 * joins, leaves or is removed. From then on a call that names nobody is nobody's again, so nothing is
 * written under the wrong agent, and the owner marks the platform again if it is still true.
 */
function endSoleAgent(db: DB, actor: Actor, clientId: string | null): void {
  if (!clientId) return;
  const c = get<{ name: string; sole_agent: number }>(db, 'SELECT name, sole_agent FROM connection WHERE client_id = ?', clientId);
  if (c?.sole_agent !== 1) return;
  run(db, 'UPDATE connection SET sole_agent = 0 WHERE client_id = ?', clientId);
  recordEvent(db, actor, 'connection', clientId, 'connection.sole_agent_updated', `The agents of "${c.name}" changed: calls that name no agent no longer count as its one agent`, { sole_agent: false });
}

function setRoles(db: DB, agentId: string, roles: { id: string }[]): void {
  run(db, 'DELETE FROM agent_role WHERE agent_id = ?', agentId);
  for (const r of roles) run(db, 'INSERT INTO agent_role (agent_id, role_id) VALUES (?,?)', agentId, r.id);
}

/**
 * The log, checkpoints and claims record an agent by its slug, so a slug belongs to one agent for good:
 * it cannot be changed, and the slug of a removed agent that has history is not given to a new one (#141).
 */
function slugHasHistory(db: DB, memberId: string, slug: string): boolean {
  return (
    !!get(db, 'SELECT 1 FROM event WHERE member_id = ? AND agent = ? LIMIT 1', memberId, slug) ||
    !!get(db, 'SELECT 1 FROM checkpoint WHERE member_id = ? AND agent = ? LIMIT 1', memberId, slug)
  );
}

const slugTaken = (db: DB, memberId: string, slug: string) => !!findAgent(db, memberId, slug) || slugHasHistory(db, memberId, slug);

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

export function saveAgent(db: DB, actor: Actor, input: SaveAgentInput) {
  assertCanManageAgents(db, actor);
  checkLen('name', input.name, LIMITS.title);
  if (input.slug !== undefined && !/^[a-z0-9][a-z0-9-]{0,59}$/.test(input.slug)) throw invalid('slug must be lowercase letters, digits and dashes (max 60)');
  if (input.roles !== undefined && !Array.isArray(input.roles)) throw invalid('roles must be a list of role slugs or ids');
  return tx(db, () => {
    if (!input.id) {
      if (actor.kind !== 'owner' && !input.idempotency_key?.trim()) throw invalid('idempotency_key is required to create an agent');
      return idempotent(db, actor.memberId, input.idempotency_key, 'save_agent', () => {
        if (!input.name?.trim()) throw invalid('name is required to create an agent');
        if (!input.platform) throw invalid('platform is required to create an agent');
        const platform = requirePlatform(db, actor.memberId, input.platform);
        const slug = input.slug ?? freeSlug(db, actor.memberId, input.name);
        if (findAgent(db, actor.memberId, slug)) throw new DomainError('conflict', `an agent with slug "${slug}" already exists`);
        if (slugHasHistory(db, actor.memberId, slug)) throw new DomainError('conflict', `the slug "${slug}" belonged to a removed agent and its history is recorded under it; choose another slug`);
        const roles = resolveRoles(db, actor.memberId, input.roles ?? []);
        assertOnPlatform(db, platform, roles);
        assertPrivilegedRolesUnchanged(db, actor, new Set(), roles);
        endSoleAgent(db, actor, platform.client_id);
        const id = newId('agt');
        const at = now();
        run(db, 'INSERT INTO agent (id, member_id, client_id, slug, name, rev, created_at, updated_at) VALUES (?,?,?,?,?,1,?,?)', id, actor.memberId, platform.client_id, slug, input.name.trim(), at, at);
        setRoles(db, id, roles);
        const created = requireAgent(db, actor.memberId, id);
        const after = agentSnapshot(db, created);
        recordEvent(db, actor, 'agent', id, 'agent.created', `Agent "${input.name.trim()}" added on ${platform.name}`, {
          slug,
          platform: platform.name,
          roles: roles.map((r) => r.slug),
          before: { name: null, platform: null, roles: [], state: 'none' },
          after,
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
    if (input.slug !== undefined && input.slug !== a.slug) {
      throw invalid(`an agent's slug cannot be changed: its history, checkpoints and claims are recorded under "${a.slug}". Change the name, or remove the agent and add a new one`);
    }
    const moved = input.platform !== undefined && input.platform !== a.client_id;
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
    if (moved) {
      sets.push('client_id = ?');
      vals.push(platform!.client_id);
      changed.push('platform');
      endSoleAgent(db, actor, platform!.client_id);
      endSoleAgent(db, actor, a.client_id);
      // On a new platform every role must be confirmed there, also the ones the agent keeps.
      if (input.roles === undefined) assertOnPlatform(db, platform!, held.filter((r) => !r.archived_at));
    }
    if (input.roles !== undefined) {
      const next = resolveRoles(db, actor.memberId, input.roles);
      const heldIds = new Set(held.map((r) => r.id));
      assertPrivilegedRolesUnchanged(db, actor, heldIds, next);
      // A role the agent already holds may stay while its platform list is unconfirmed; only what is added is checked.
      const added = moved ? next : next.filter((r) => !heldIds.has(r.id));
      if (!platform && added.length) throw invalid(`agent "${a.slug}" has no platform yet: attach it to a platform before giving it roles`);
      if (platform) assertOnPlatform(db, platform, added);
      const heldSorted = held
        .map((r) => r.id)
        .sort();
      if (JSON.stringify(heldSorted) !== JSON.stringify(next.map((r) => r.id).sort())) {
        setRoles(db, a.id, next);
        changed.push('roles');
      }
    }
    if (changed.length === 0) return { ...agentView(db, a), unchanged: true };
    sets.push('rev = rev + 1', 'updated_at = ?');
    vals.push(now(), a.id);
    run(db, `UPDATE agent SET ${sets.join(', ')} WHERE id = ?`, ...vals);
    const updated = requireAgent(db, actor.memberId, a.id);
    const view = agentView(db, updated);
    const after = agentSnapshot(db, updated);
    recordEvent(db, actor, 'agent', a.id, 'agent.updated', `Agent "${view.name}" updated: ${changed.join(', ')}`, {
      changed,
      slug: view.slug,
      platform: view.platform?.name ?? null,
      roles: view.roles.map((r) => r.slug),
      before,
      after,
    });
    return view;
  });
}

/** Soft-archive or restore an agent. Hidden from start and routing while archived; slug and history are kept. */
export function setAgentArchived(db: DB, actor: Actor, ref: string, archived: boolean) {
  assertCanManageAgents(db, actor);
  return tx(db, () => {
    const a = requireAgent(db, actor.memberId, ref);
    // Archiving or restoring an agent that holds a privileged role would remove or
    // return that privilege; over MCP that stays owner-only, like the role freeze.
    if (actor.kind !== 'owner') {
      const privileged = agentRoles(db, a.id).filter((r) => roleIsPrivileged(db, r.id));
      if (privileged.length) {
        throw new DomainError(
          'forbidden',
          `an agent that holds a role with edit_any or routes_tasks can only be archived or restored by the owner in the dashboard: ${privileged.map((r) => r.slug).join(', ')}`,
          { roles: privileged.map((r) => r.slug) },
        );
      }
    }
    if (!!a.archived_at === archived) return { ...agentView(db, a), unchanged: true };
    const before = agentSnapshot(db, a);
    if (archived) endSoleAgent(db, actor, a.client_id);
    run(db, 'UPDATE agent SET archived_at = ?, rev = rev + 1, updated_at = ? WHERE id = ?', archived ? now() : null, now(), a.id);
    const updated = requireAgent(db, actor.memberId, a.id);
    const view = agentView(db, updated);
    const after = agentSnapshot(db, updated);
    recordEvent(db, actor, 'agent', a.id, archived ? 'agent.archived' : 'agent.restored', `Agent "${view.name}" ${archived ? 'archived' : 'restored'}`, {
      slug: view.slug,
      platform: view.platform?.name ?? null,
      roles: view.roles.map((r) => r.slug),
      before,
      after,
    });
    return view;
  });
}

/** Removes the record. The log keeps what the agent did; nothing else refers to an agent yet. */
export function deleteAgent(db: DB, actor: Actor, ref: string) {
  ownerOnly(actor);
  return tx(db, () => {
    const a = requireAgent(db, actor.memberId, ref);
    endSoleAgent(db, actor, a.client_id);
    run(db, 'DELETE FROM agent WHERE id = ?', a.id);
    recordEvent(db, actor, 'agent', a.id, 'agent.deleted', `Agent "${a.name}" removed`, { slug: a.slug });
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
    'SELECT id, at, claimed_role, entity_type, entity_id, action, summary FROM event WHERE member_id = ? AND agent = ? ORDER BY id DESC LIMIT 20',
    memberId,
    a.slug,
  ) : [];
  return { ...agentView(db, a), tasks_for_agent: addressed, tasks_claimed: claimed, last_checkpoint: checkpoint ?? null, recent };
}
