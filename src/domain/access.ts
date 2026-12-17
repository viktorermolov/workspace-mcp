import { touchAgentContact } from './tracking.ts';
import { AsyncLocalStorage } from 'node:async_hooks';
import { recordDiag } from '../auth/diagnostics.ts';
import { all, get, now, run, tx, type DB } from '../db/db.ts';
import { DomainError, currentSlug, invalid, recordEvent, type Actor } from './core.ts';

export type Enforcement = 'warn' | 'enforce';

export interface RoleWarning {
  code: string;
  message: string;
}

export interface AllowedRole {
  id: string;
  slug: string;
  name: string;
  source: 'owner' | 'suggested';
}

const warningStore = new AsyncLocalStorage<{ items: RoleWarning[] }>();

/** Collects additive warnings attached to an MCP write (or start) response. */
export function runWithWarnings<T>(fn: () => T): { value: T; warnings: RoleWarning[] } {
  const store = { items: [] as RoleWarning[] };
  const value = warningStore.run(store, fn);
  return { value, warnings: store.items };
}

export function addWarning(w: RoleWarning): void {
  warningStore.getStore()?.items.push(w);
}

export function attachWarnings<T>(value: T, warnings: RoleWarning[]): T | (T & { warnings: RoleWarning[] }) | { result: T; warnings: RoleWarning[] } {
  if (warnings.length === 0) return value;
  if (value && typeof value === 'object' && !Array.isArray(value)) {
    return { ...(value as Record<string, unknown>), warnings } as T & { warnings: RoleWarning[] };
  }
  return { result: value, warnings };
}

export function getEnforcement(db: DB, memberId: string): Enforcement {
  const v = get<{ role_enforcement: string }>(db, 'SELECT role_enforcement FROM member WHERE id = ?', memberId)?.role_enforcement;
  return v === 'enforce' ? 'enforce' : 'warn';
}

export function ownerSlug(db: DB, roleId: string | null | undefined): string | null {
  if (!roleId) return null;
  return get<{ slug: string }>(db, 'SELECT slug FROM role WHERE id = ?', roleId)?.slug ?? null;
}

/** Adds owner_role to event data when the item belongs to a role. */
export function withOwnerRole(db: DB, ownerRoleId: string | null | undefined, data: Record<string, unknown> = {}): Record<string, unknown> {
  const slug = ownerSlug(db, ownerRoleId);
  return slug ? { ...data, owner_role: slug } : data;
}

export function roleByRef(db: DB, memberId: string, ref: string, includeArchived = true) {
  return get<{ id: string; slug: string; name: string; archived_at: string | null; edit_any: number; routes_tasks: number; bound_agent_id: string | null }>(
    db,
    `SELECT r.id, r.slug, r.name, r.archived_at, r.edit_any, r.routes_tasks, b.agent_id AS bound_agent_id FROM role r
     LEFT JOIN role_binding b ON b.role_id = r.id
     WHERE r.member_id = ? AND (r.id = ? OR r.slug = ?) ${includeArchived ? '' : 'AND r.archived_at IS NULL'}`,
    memberId,
    ref,
    ref,
  );
}

function connectionHasConfirmedList(db: DB, clientId: string): boolean {
  const c = get<{ roles_confirmed_at: string | null }>(db, 'SELECT roles_confirmed_at FROM connection WHERE client_id = ?', clientId);
  return !!c?.roles_confirmed_at;
}

/**
 * A role is allowed on a connection only after the owner has confirmed the list.
 * A prefilled (suggested) list is a draft and has no effect in enforce, and does
 * not count as allowed in warn either — it is only a suggestion for the owner.
 */
export function isRoleAllowedForConnection(db: DB, clientId: string, roleId: string): boolean {
  if (!connectionHasConfirmedList(db, clientId)) return false;
  return !!get(db, 'SELECT 1 FROM connection_role WHERE client_id = ? AND role_id = ?', clientId, roleId);
}

export function listConnectionRoles(db: DB, clientId: string): AllowedRole[] {
  return all<AllowedRole>(
    db,
    `SELECT r.id, r.slug, r.name, cr.source
     FROM connection_role cr JOIN role r ON r.id = cr.role_id
     WHERE cr.client_id = ? ORDER BY r.name`,
    clientId,
  );
}

/**
 * A platform may claim the roles of its active agents (#456). `connection_role` stays the one place the
 * checks read; it is kept equal to the derived list plus any legacy grant, in the same transaction as the
 * change to an agent that moves it. A legacy grant is a role on a list confirmed before derivation, or one
 * added over the old `set_platform_roles`, that no active agent holds yet: it keeps working until an agent
 * takes it or the owner removes it.
 */
export function derivedPlatformRoleIds(db: DB, clientId: string): string[] {
  return all<{ role_id: string }>(
    db,
    `SELECT DISTINCT ar.role_id FROM agent_role ar JOIN agent a ON a.id = ar.agent_id
     WHERE a.client_id = ? AND a.archived_at IS NULL ORDER BY ar.role_id`,
    clientId,
  ).map((r) => r.role_id);
}

export function legacyPlatformRoleIds(db: DB, clientId: string): string[] {
  const derived = new Set(derivedPlatformRoleIds(db, clientId));
  return all<{ role_id: string }>(db, 'SELECT role_id FROM platform_role_legacy WHERE client_id = ? ORDER BY role_id', clientId)
    .map((r) => r.role_id).filter((id) => !derived.has(id));
}

export interface RolesDerivedCause { reason: string; agent?: string }

/** Recomputes a platform's role list after its agents changed. Writes one log entry when the list changes. */
export function syncPlatformRoles(db: DB, actor: Actor, clientId: string | null | undefined, cause: RolesDerivedCause): void {
  if (!clientId) return;
  const c = get<{ roles_confirmed_at: string | null }>(db, 'SELECT roles_confirmed_at FROM connection WHERE member_id = ? AND client_id = ?', actor.memberId, clientId);
  if (!c) return;
  const derived = derivedPlatformRoleIds(db, clientId);
  const confirmedBefore = !!c.roles_confirmed_at;
  // An unconfirmed platform with no agent roles keeps its draft (a suggestion with no effect).
  if (!confirmedBefore && derived.length === 0) return;
  run(db, 'DELETE FROM platform_role_legacy WHERE client_id = ? AND role_id IN (SELECT ar.role_id FROM agent_role ar JOIN agent a ON a.id = ar.agent_id WHERE a.client_id = ? AND a.archived_at IS NULL)', clientId, clientId);
  // A draft has no effect, so a legacy row written while the list was unconfirmed is not carried into the confirmed list.
  const legacy = confirmedBefore ? legacyPlatformRoleIds(db, clientId) : [];
  if (!confirmedBefore) run(db, 'DELETE FROM platform_role_legacy WHERE client_id = ?', clientId);
  const beforeIds = listConnectionRoles(db, clientId).map((r) => r.id).sort();
  let ids = [...new Set([...derived, ...legacy])].sort();
  if (actor.kind !== 'owner') {
    // Membership of edit_any roles on a platform list is the owner's (setPlatformRoles); an agent change by a
    // coordinator leaves it as it was, and a draft's edit_any roles are not confirmed by a coordinator.
    // The same goes for exclusively bound roles, wherever their agent runs (setPlatformRoles refuses a coordinator there too).
    const editAny = new Set([
      ...all<{ id: string }>(db, 'SELECT id FROM role WHERE member_id = ? AND edit_any = 1', actor.memberId).map((r) => r.id),
      ...all<{ role_id: string }>(db, 'SELECT b.role_id FROM role_binding b JOIN role r ON r.id = b.role_id WHERE b.agent_id IS NOT NULL AND r.member_id = ?', actor.memberId).map((r) => r.role_id),
    ]);
    ids = [...new Set([...ids.filter((id) => !editAny.has(id)), ...(confirmedBefore ? beforeIds.filter((id) => editAny.has(id)) : [])])].sort();
  }
  if (confirmedBefore && JSON.stringify(beforeIds) === JSON.stringify(ids)) return;
  run(db, 'DELETE FROM connection_role WHERE client_id = ?', clientId);
  for (const id of ids) run(db, "INSERT INTO connection_role (client_id, role_id, source) VALUES (?,?, 'owner')", clientId, id);
  if (!confirmedBefore) run(db, 'UPDATE connection SET roles_confirmed_at = ? WHERE client_id = ?', now(), clientId);
  const slugOf = (id: string) => ownerSlug(db, id) ?? id;
  recordEvent(db, actor, 'connection', clientId, 'connection.roles_derived', 'Platform roles now follow its agents', {
    role_ids: ids, confirmed: true,
    before: { role_ids: beforeIds, confirmed: confirmedBefore }, after: { role_ids: ids, confirmed: true },
    added: ids.filter((id) => !beforeIds.includes(id)).map(slugOf),
    removed: beforeIds.filter((id) => !ids.includes(id)).map(slugOf),
    cause,
  });
}

/**
 * Whether this call speaks for the orchestrator: the one agent the owner ticked on the dashboard. The agent is
 * the one the call names (or the caller's agent, or its platform's sole agent); it must be active and run on the
 * caller's live platform. The server verifies the platform and takes the agent's name on trust, as everywhere.
 */
export function isOrchestrator(db: DB, actor: Actor, agentRef?: string): boolean {
  if (actor.kind !== 'agent') return false;
  const a = ownAgentOf(db, actor, agentRef);
  if (!a) return false;
  return get<{ orchestrator: number }>(db, 'SELECT orchestrator FROM agent WHERE id = ?', a.id)?.orchestrator === 1;
}

/**
 * Whether the owner has ticked an active agent on a live platform as the orchestrator. An orchestrator whose
 * platform was revoked cannot act, so it counts as none: until the owner ticks another, only the owner changes the
 * rules, work types and existing projects, or gives a project an owning work type. Any agent may still create a
 * plain project, one with no owning work type (#565).
 */
export function hasOrchestrator(db: DB, memberId: string): boolean {
  return !!get(
    db,
    `SELECT 1 FROM agent a JOIN connection c ON c.client_id = a.client_id
     WHERE a.member_id = ? AND a.orchestrator = 1 AND a.archived_at IS NULL AND c.revoked_at IS NULL AND c.merged_into_client_id IS NULL`,
    memberId,
  );
}

/** Kept for callers of the old name: the right to edit any item is now the orchestrator's alone. */
export function actorHasEditAny(db: DB, actor: Actor): boolean {
  return isOrchestrator(db, actor);
}

const MANAGE_AGENTS_MESSAGE = 'only the owner or the orchestrator can create, change, archive or restore agents';

/** The owner, or the orchestrator (see isOrchestrator). `message` is the refusal for anyone else. */
export function assertOwnerOrOrchestrator(db: DB, actor: Actor, message: string, agentRef?: string): void {
  if (actor.kind !== 'agent') return;
  if (isOrchestrator(db, actor, agentRef)) return;
  auditRoleCheck(db, actor, 'rejected', { reason: 'not_orchestrator', agent: actor.agent ?? null });
  throw new DomainError('forbidden', message);
}

export function assertCanManageAgents(db: DB, actor: Actor, agentRef?: string): void {
  assertOwnerOrOrchestrator(db, actor, MANAGE_AGENTS_MESSAGE, agentRef);
}

/** The orchestrator may address any task to any agent (for_agent), as may the task's own handlers. */
export function actorRoutesTasks(db: DB, actor: Actor): boolean {
  return isOrchestrator(db, actor);
}

export function auditRoleCheck(
  db: DB,
  actor: Actor,
  outcome: 'warning' | 'rejected' | 'override',
  detail: Record<string, unknown>,
  status = outcome === 'rejected' ? 403 : 200,
): void {
  recordDiag(db, {
    step: 'role_check',
    client_id: actor.connectionId ?? null,
    method: actor.kind === 'owner' ? 'OWNER' : 'MCP',
    path: actor.kind === 'owner' ? '/api/owner' : '/mcp',
    status,
    outcome,
    detail,
  });
}

/**
 * Resolves who an agent write speaks for. A role (`claimed_role`, or the deprecated `role` synonym) names the
 * work type the call is about and grants nothing: any agent may do any type of work. Rights differ only for the
 * orchestrator. An unknown role is reported and kept as written; no role is fine.
 */
export function resolveAgentActor(db: DB, actor: Actor, claimedRole: string | undefined, opts?: { synonym?: string; agent?: string }): Actor {
  if (actor.kind !== 'agent') return actor;
  const named = resolveNamedAgent(db, actor, opts?.agent);
  actor = { ...actor, agent: named?.slug };
  const claimed = claimedRole?.trim() || opts?.synonym?.trim() || undefined;
  if (!claimed) return { ...actor, role: undefined };
  const role = roleByRef(db, actor.memberId, claimed, true);
  if (!role) {
    addWarning({ code: 'role_not_found', message: `role not found: ${claimed}` });
    auditRoleCheck(db, actor, 'warning', { reason: 'role_not_found', claimed_role: claimed });
    return { ...actor, role: claimed };
  }
  return { ...actor, role: role.slug };
}

/**
 * Whether an agent holds a role on the old role lists (agent_role, platform list, binding). Roles no longer limit
 * what an agent may do; this is kept for the legacy wake of an unaddressed task to the role's holders.
 */
export function agentMayTake(db: DB, agentId: string, roleId: string): boolean {
  // Bindings, confirmed platform lists and enforcement no longer gate who gets a task: the agent's own list
  // of work types only says who hears about an unaddressed ("*") task of that type.
  return !!get(
    db,
    `SELECT 1 FROM agent_role ar
     JOIN agent a ON a.id = ar.agent_id
     JOIN role r ON r.id = ar.role_id
     JOIN connection c ON c.client_id = a.client_id
     WHERE ar.agent_id = ? AND ar.role_id = ? AND r.archived_at IS NULL AND a.archived_at IS NULL
       AND c.revoked_at IS NULL AND c.merged_into_client_id IS NULL`,
    agentId,
    roleId,
  );
}

/**
 * The agents an unaddressed task of this role would go to on its own (#181): every agent holding the role on
 * the old lists whose platform is not revoked. Sorted by slug.
 */
export function roleCandidateAgents(db: DB, roleId: string): { id: string; slug: string }[] {
  return all<{ id: string; slug: string }>(
    db,
    `SELECT a.id, a.slug FROM agent a JOIN connection c ON c.client_id = a.client_id
     WHERE c.revoked_at IS NULL AND a.archived_at IS NULL AND EXISTS (SELECT 1 FROM agent_role ar WHERE ar.agent_id = a.id AND ar.role_id = ?)
     ORDER BY a.slug`,
    roleId,
  ).filter((a) => agentMayTake(db, a.id, roleId));
}

/** The agent of a platform the owner marked as running exactly one. A second agent on the platform ends it. */
export function soleAgent(db: DB, clientId: string): { id: string; slug: string } | undefined {
  if (get<{ sole_agent: number }>(db, 'SELECT sole_agent FROM connection WHERE client_id = ?', clientId)?.sole_agent !== 1) return undefined;
  const agents = all<{ id: string; slug: string }>(db, 'SELECT id, slug FROM agent WHERE client_id = ? AND archived_at IS NULL LIMIT 2', clientId);
  return agents.length === 1 ? agents[0] : undefined;
}

/**
 * Changing implicit identity could make unnamed calls speak for the orchestrator, or stop them: on the
 * orchestrator's platform it stays the owner's. Elsewhere the owner or the orchestrator may change it.
 */
export function assertMayChangeSoleAgent(db: DB, actor: Actor, clientId: string): void {
  if (actor.kind === 'owner') return;
  if (get(db, 'SELECT 1 FROM agent WHERE client_id = ? AND orchestrator = 1', clientId)) {
    throw new DomainError('forbidden', "only the owner may change implicit identity on the orchestrator's platform");
  }
  assertOwnerOrOrchestrator(db, actor, 'only the owner or the orchestrator may change implicit identity on a platform');
}

/** Update only public management settings, atomically and with one receipt. */
export function savePlatform(db: DB, actor: Actor, clientId: string, input: { name?: string; sole_agent?: boolean }, audit?: { reverts_event_id: number }) {
  assertCanManageAgents(db, actor);
  return tx(db, () => {
    const c = get<{ name: string; sole_agent: number; revoked_at: string | null; merged_into_client_id: string | null }>(db,
      'SELECT name, sole_agent, revoked_at, merged_into_client_id FROM connection WHERE member_id = ? AND client_id = ?', actor.memberId, clientId);
    if (!c || (actor.kind !== 'owner' && (c.revoked_at || c.merged_into_client_id))) throw new DomainError('not_found', `connection not found: ${clientId}`);
    if (input.name !== undefined && !input.name.trim()) throw invalid('name is required');
    if (input.name === undefined && input.sole_agent === undefined) throw invalid('provide name or sole_agent');
    const before = { name: c.name, sole_agent: c.sole_agent === 1 };
    const after = { name: input.name?.trim().slice(0, 100) ?? c.name, sole_agent: input.sole_agent ?? before.sole_agent };
    const renamed = before.name !== after.name;
    const soleChanged = before.sole_agent !== after.sole_agent;
    if (soleChanged) assertMayChangeSoleAgent(db, actor, clientId);
    if (input.sole_agent === true) {
      const agents = all<{ id: string }>(db, 'SELECT id FROM agent WHERE member_id = ? AND client_id = ? AND archived_at IS NULL LIMIT 2', actor.memberId, clientId);
      if (agents.length !== 1) throw invalid(`"${c.name}" has ${agents.length === 0 ? 'no agents' : 'more than one agent'}: this works only for a platform with exactly one agent`);
    }
    if (renamed || soleChanged) {
      run(db, 'UPDATE connection SET name = ?, sole_agent = ? WHERE client_id = ?', after.name, Number(after.sole_agent), clientId);
      const action = renamed ? (soleChanged ? 'connection.settings_updated' : 'connection.renamed') : 'connection.sole_agent_updated';
      const implicit = soleChanged && (before.sole_agent || after.sole_agent)
        ? all<{ id: string }>(db, 'SELECT id FROM agent WHERE member_id = ? AND client_id = ? AND archived_at IS NULL LIMIT 2', actor.memberId, clientId)
        : [];
      recordEvent(db, actor, 'connection', clientId, action, 'Platform settings updated', {
        before, after, ...(implicit.length === 1 ? { sole_agent_id: implicit[0]!.id } : {}), ...audit,
      });
    }
    return { id: clientId, ...after };
  });
}

export function setSoleAgent(db: DB, actor: Actor, clientId: string, on: boolean): void {
  savePlatform(db, actor, clientId, { sole_agent: on });
}

/**
 * Checks the agent a caller named: it must exist and run on the caller's platform. The server can
 * verify only the platform, so this guards against mix-ups, not against a hostile caller.
 * Naming no agent is allowed; when the platform has agents, the response says so once. A wrong
 * name is reported and not recorded.
 */
export function resolveNamedAgent(db: DB, actor: Actor, agentRef: string | undefined): { id: string; slug: string } | undefined {
  if (actor.kind !== 'agent') return undefined;
  const ref = agentRef?.trim();
  if (!ref) {
    // The owner marked this platform as running one agent: a call that names nobody is that agent's.
    const sole = actor.connectionId ? soleAgent(db, actor.connectionId) : undefined;
    if (sole) {
      touchAgentContact(db, sole.id);
      return sole;
    }
    if (actor.connectionId && get(db, 'SELECT 1 FROM agent WHERE client_id = ? AND archived_at IS NULL LIMIT 1', actor.connectionId)) {
      addWarning({ code: 'agent_missing', message: 'This platform has named agents: pass agent (your agent slug from start, data.agents) so the log shows who made the change. If your tools have no agent argument, your client holds the tool list from before agents existed: ask the owner to disconnect and reconnect this connector so it loads the current tools.' });
    }
    return undefined;
  }
  // A former short name (#457) names the agent it belongs to; the records then use the present one.
  const a = get<{ id: string; slug: string; client_id: string; archived_at: string | null }>(db, 'SELECT id, slug, client_id, archived_at FROM agent WHERE member_id = ? AND (id = ? OR slug = ?)', actor.memberId, ref, ref)
    ?? get<{ id: string; slug: string; client_id: string; archived_at: string | null }>(db, 'SELECT a.id, a.slug, a.client_id, a.archived_at FROM agent_slug_alias al JOIN agent a ON a.id = al.agent_id WHERE al.member_id = ? AND al.slug = ?', actor.memberId, ref);
  const problem = !a
    ? { code: 'agent_not_found', message: `agent not found: ${ref}` }
    : a.archived_at
      ? { code: 'agent_archived', message: `agent "${a.slug}" is archived` }
      : a.client_id !== actor.connectionId
        ? { code: 'agent_wrong_platform', message: `agent "${a.slug}" does not run on this platform` }
        : undefined;
  if (!problem) {
    touchAgentContact(db, a!.id);
    return { id: a!.id, slug: a!.slug };
  }
  addWarning(problem);
  auditRoleCheck(db, actor, 'warning', { reason: problem.code, agent: ref });
  return undefined;
}


/** What only the orchestrator (or the owner) may change. Everything else is open to any agent, or checked per item. */
const ORCHESTRATOR_ITEMS: Record<string, string> = {
  rules: 'working rules can only be changed by the orchestrator or the owner',
  parent: 'the reporting line can only be changed by the orchestrator or the owner',
  role: 'work type (role) instructions can only be changed by the orchestrator or the owner',
  project: 'projects can only be changed by the orchestrator or the owner',
};

/**
 * Rights by item kind. The owner and the orchestrator may change everything. Rules, work types (roles) and
 * projects are the orchestrator's; tasks and documents are checked per item (assertCanChangeTask,
 * assertCanChangeDocument); routines, checkpoints and other items are open. `_ownerRoleId` is kept for callers.
 */
export function assertCanEdit(
  db: DB,
  actor: Actor,
  _ownerRoleId: string | null | undefined,
  opts?: { rules?: boolean; parent?: boolean; what?: string },
): void {
  if (actor.kind !== 'agent') return;
  const what = opts?.rules ? 'rules' : opts?.parent ? 'parent' : (opts?.what ?? 'item');
  const message = ORCHESTRATOR_ITEMS[what];
  if (!message) return;
  if (isOrchestrator(db, actor)) return;
  // With no orchestrator in place (none ticked, an ambiguous upgrade left none, or the ticked agent's platform was
  // revoked) the shared items are the owner's alone: no ordinary agent gains the orchestrator's rights meanwhile.
  if (!hasOrchestrator(db, actor.memberId)) {
    auditRoleCheck(db, actor, 'rejected', { reason: `edit_${what}`, agent: actor.agent ?? null, no_orchestrator: true });
    throw new DomainError('forbidden', `${message}; no orchestrator is in place (none is ticked, or the ticked agent's platform was revoked), so only the owner can make this change until the owner ticks an active agent on a live platform as the orchestrator on the dashboard (Settings, Agents). Ask the owner, or put the proposed change in a task for the owner (for_owner).`, { no_orchestrator: true });
  }
  auditRoleCheck(db, actor, 'rejected', { reason: `edit_${what}`, agent: actor.agent ?? null, claimed_role: actor.role ?? null });
  throw new DomainError('forbidden', message);
}

export interface TaskRights {
  id: string;
  agent_id: string | null;
  claimed_by: string | null;
  claimed_agent: string | null;
  creator_agent: string | null;
  created_by_kind: string;
  created_by_connection: string | null;
}

/**
 * Whether the task is the caller's: it created it, it is addressed to it, or it claimed it. A caller that names
 * no agent is matched by its platform only where the task names no agent for that part.
 */
export function isOwnTask(db: DB, actor: Actor, t: TaskRights): boolean {
  if (actor.kind !== 'agent') return true;
  const addressed = t.agent_id ? (get<{ slug: string }>(db, 'SELECT slug FROM agent WHERE id = ?', t.agent_id)?.slug ?? null) : null;
  if (actor.agent) {
    if (addressed === actor.agent || t.claimed_agent === actor.agent || t.creator_agent === actor.agent) return true;
  }
  if (!actor.connectionId) return false;
  if (!t.claimed_agent && t.claimed_by === actor.connectionId) return true;
  if (!t.creator_agent && t.created_by_kind === 'agent' && t.created_by_connection === actor.connectionId && !addressed) return true;
  return false;
}

/**
 * Its creator, the agent it is addressed to or that claimed it, the orchestrator and the owner may change a task,
 * which includes handing it to another agent. Anyone may comment (comment_task).
 */
export function assertCanChangeTask(db: DB, actor: Actor, t: TaskRights): void {
  if (actor.kind !== 'agent') return;
  if (isOwnTask(db, actor, t) || isOrchestrator(db, actor)) return;
  const addressed = t.agent_id ? (get<{ slug: string }>(db, 'SELECT slug FROM agent WHERE id = ?', t.agent_id)?.slug ?? null) : null;
  const handler = addressed ?? t.claimed_agent;
  if (handler) {
    const kind: 'addressed' | 'claimed' = addressed ? 'addressed' : 'claimed';
    auditRoleCheck(db, actor, 'rejected', { reason: kind === 'addressed' ? 'task_addressed' : 'task_claimed', agent: actor.agent ?? null, [kind === 'addressed' ? 'for_agent' : 'claimed_agent']: handler }, 409);
    throw taskHandlerConflict(t.id, kind, handler, actor);
  }
  auditRoleCheck(db, actor, 'rejected', { reason: 'task_not_yours', agent: actor.agent ?? null });
  throw new DomainError(
    'forbidden',
    `task ${t.id} is not yours: its creator, the agent it is addressed to or that claimed it, the orchestrator and the owner may change it; anyone may comment (comment_task).`,
  );
}

/** Who wrote a document first, from the log. */
export function documentAuthor(db: DB, docId: string): { kind: string; agent: string | null; connection: string | null } | undefined {
  return get<{ kind: string; agent: string | null; connection: string | null }>(
    db,
    "SELECT actor_kind AS kind, agent, connection_id AS connection FROM event WHERE entity_type = 'document' AND entity_id = ? AND action = 'document.created' ORDER BY id LIMIT 1",
    docId,
  );
}

/** An agent may change the documents it wrote; the orchestrator and the owner may change any. */
export function assertCanChangeDocument(db: DB, actor: Actor, docId: string): void {
  if (actor.kind !== 'agent') return;
  const author = documentAuthor(db, docId);
  if (author && author.kind === 'agent') {
    // The log keeps the short name the author had then; a renamed author keeps its documents (#457).
    if (actor.agent && author.agent && currentSlug(db, actor.memberId, author.agent) === actor.agent) return;
    if (!author.agent && actor.connectionId && author.connection === actor.connectionId) return;
  }
  if (isOrchestrator(db, actor)) return;
  auditRoleCheck(db, actor, 'rejected', { reason: 'document_not_yours', agent: actor.agent ?? null });
  throw new DomainError('forbidden', `document ${docId} was written by someone else: only its author, the orchestrator and the owner may change it`);
}

/** Owner role of a project (null = shared). */
export function projectOwnerRoleId(db: DB, projectId: string | null | undefined): string | null {
  if (!projectId) return null;
  return get<{ owner_role_id: string | null }>(db, 'SELECT owner_role_id FROM project WHERE id = ?', projectId)?.owner_role_id ?? null;
}

export function documentOwnerRoleId(db: DB, doc: { scope_type: string; scope_id: string | null }): string | null {
  if (doc.scope_type === 'role') return doc.scope_id;
  if (doc.scope_type === 'project') return projectOwnerRoleId(db, doc.scope_id);
  return null;
}

export function entityOwnerRoleId(db: DB, memberId: string, type: string, id: string): string | null | 'rules' {
  if (type === 'rules') return 'rules';
  if (type === 'role') return id;
  if (type === 'project') return projectOwnerRoleId(db, id);
  if (type === 'task') return get<{ role_id: string | null }>(db, 'SELECT role_id FROM task WHERE id = ?', id)?.role_id ?? null;
  if (type === 'routine') return get<{ role_id: string | null }>(db, 'SELECT role_id FROM routine WHERE id = ?', id)?.role_id ?? null;
  if (type === 'checkpoint') return get<{ role_id: string | null }>(db, 'SELECT role_id FROM checkpoint WHERE id = ?', id)?.role_id ?? null;
  if (type === 'document') {
    const d = get<{ scope_type: string; scope_id: string | null }>(db, 'SELECT scope_type, scope_id FROM document WHERE id = ?', id);
    return d ? documentOwnerRoleId(db, d) : null;
  }
  return null;
}


/** The rights check for a change to one item (versions, rollback, archive). */
export function assertCanEditEntity(db: DB, actor: Actor, type: string, id: string): void {
  if (actor.kind !== 'agent') return;
  if (type === 'rules' || type === 'role' || type === 'project') {
    assertCanEdit(db, actor, null, type === 'rules' ? { rules: true } : { what: type });
    return;
  }
  if (type === 'task') {
    const t = get<TaskRights>(db, 'SELECT id, agent_id, claimed_by, claimed_agent, creator_agent, created_by_kind, created_by_connection FROM task WHERE id = ?', id);
    if (t) assertCanChangeTask(db, actor, t);
    return;
  }
  if (type === 'document') assertCanChangeDocument(db, actor, id);
}

/**
 * Whether this actor may change the role label on issues of a mirrored repository.
 * The label itself grants no rights; this check does not look at github_issue.role_id.
 * An archived role in the assigner list does not grant the right.
 */
export function isRepoRoleAssigner(db: DB, actor: Actor, repoId: number): boolean {
  if (actor.kind !== 'agent' || !actor.role) return false;
  const r = roleByRef(db, actor.memberId, actor.role, false);
  if (!r) return false;
  return !!get(db, 'SELECT 1 FROM github_repo_assigner WHERE repo_id = ? AND role_id = ?', repoId, r.id);
}

/**
 * 0.23.0's test of whether an agent held a role: on its own role list, on its platform's confirmed list, and not
 * bound to another agent. Roles grant nothing since decision 0014; only GitHub issue labels, kept as they were
 * until reviewed, still ask it.
 */
export const LEGACY_HOLDS_ROLE_SQL = `
  SELECT 1 FROM agent_role ar
  JOIN agent a ON a.id = ar.agent_id
  JOIN role r ON r.id = ar.role_id
  JOIN connection c ON c.client_id = a.client_id
  JOIN connection_role cr ON cr.client_id = a.client_id AND cr.role_id = ar.role_id
  LEFT JOIN role_binding b ON b.role_id = r.id
  WHERE ar.agent_id = ? AND ar.role_id = ? AND r.archived_at IS NULL AND a.archived_at IS NULL AND c.roles_confirmed_at IS NOT NULL
    AND (b.agent_id IS NULL OR (
      b.agent_id = a.id AND c.sole_agent = 1 AND c.revoked_at IS NULL AND c.merged_into_client_id IS NULL
      AND NOT EXISTS (SELECT 1 FROM agent other WHERE other.client_id = c.client_id AND other.id <> a.id AND other.archived_at IS NULL)
    ))`;

/**
 * Owner always may, and so may the orchestrator (it takes the place of 0.23.0's edit_any roles). Decision 0014
 * keeps GitHub issue mirroring as it was until it is reviewed, so this keeps 0.23.0's check, and with it the one
 * place where the stored warn/enforce mode still decides:
 * - a role bound to another agent is refused in both modes;
 * - an assigner role of this repository passes when the caller holds it as 0.23.0 counted it (a named agent: its
 *   own list within the confirmed platform list; otherwise the platform's confirmed list); one it does not hold
 *   passes with an `issue_role_not_held` warning in warn mode and is refused in enforce;
 * - anything else is a warning in warn mode (the change goes through) and refused in enforce.
 */
export function assertCanSetIssueRole(db: DB, actor: Actor, repoId: number): void {
  if (actor.kind !== 'agent') return;
  if (isOrchestrator(db, actor)) return;
  const enforce = getEnforcement(db, actor.memberId) === 'enforce';
  const role = actor.role ? roleByRef(db, actor.memberId, actor.role, false) : undefined;
  const named = actor.agent ? get<{ id: string }>(db, 'SELECT id FROM agent WHERE member_id = ? AND slug = ?', actor.memberId, actor.agent) : undefined;
  const holds = () => !!role && (named
    ? !!get(db, LEGACY_HOLDS_ROLE_SQL, named.id, role.id)
    : !!actor.connectionId && isRoleAllowedForConnection(db, actor.connectionId, role.id));
  if (role?.bound_agent_id && !(named?.id === role.bound_agent_id && holds())) {
    auditRoleCheck(db, actor, 'rejected', { reason: 'role_bound_to_agent', claimed_role: role.slug, repo_id: repoId });
    throw new DomainError('forbidden', `role "${role.slug}" is exclusive to its configured agent on a confirmed single-agent platform`);
  }
  if (isRepoRoleAssigner(db, actor, repoId)) {
    if (holds()) return;
    // 0.23.0 let a caller that named an assigner role it did not hold through in warn mode, with a warning and an
    // audit row; it is refused below in enforce.
    if (!enforce) {
      const notHeld = `role "${actor.role}" is not one this agent holds on its confirmed platform list; in enforce mode this change would be refused`;
      addWarning({ code: 'issue_role_not_held', message: notHeld });
      auditRoleCheck(db, actor, 'warning', { reason: 'issue_role_not_held', claimed_role: actor.role ?? null, repo_id: repoId });
      return;
    }
  }
  const message =
    "only the owner, the orchestrator, or a role the owner has allowed to assign issue roles on this repository may change the issue's role";
  if (enforce) {
    auditRoleCheck(db, actor, 'rejected', { reason: 'issue_role_forbidden', claimed_role: actor.role ?? null, repo_id: repoId });
    throw new DomainError('forbidden', message);
  }
  addWarning({ code: 'issue_role_forbidden', message });
  auditRoleCheck(db, actor, 'warning', { reason: 'issue_role_forbidden', claimed_role: actor.role ?? null, repo_id: repoId });
}

export function unconfirmedActiveConnections(db: DB, memberId: string): { client_id: string; name: string }[] {
  return all<{ client_id: string; name: string }>(
    db,
    `SELECT client_id, name FROM connection
     WHERE member_id = ? AND revoked_at IS NULL AND roles_confirmed_at IS NULL
     ORDER BY name`,
    memberId,
  );
}

/** Stable platform ids already normalize current OAuth aliases. Suggestions do not grant access. */
function suggestedRolesFromHistory(db: DB, memberId: string, clientId: string): AllowedRole[] {
  return all<AllowedRole>(db, `
    SELECT r.id, r.slug, r.name, 'suggested' AS source
    FROM connection_role_observation o
    JOIN role r ON r.id = o.role_id AND r.member_id = ? AND r.archived_at IS NULL
    WHERE o.client_id = ? ORDER BY r.name, r.id
  `, memberId, clientId);
}

/**
 * Fills a draft allow-list from this connection's own history, once.
 * Only existing, non-archived roles are included. The draft is not confirmed
 * and has no effect in enforce until the owner confirms it.
 * Called from explicit actions (turning on enforcement), not from GET.
 */
export function prefillConnectionRoles(db: DB, clientId: string): void {
  const c = get<{ member_id: string; roles_confirmed_at: string | null; roles_suggested_at: string | null }>(
    db,
    'SELECT member_id, roles_confirmed_at, roles_suggested_at FROM connection WHERE client_id = ?',
    clientId,
  );
  if (!c || c.roles_confirmed_at || c.roles_suggested_at) return;

  let inserted = 0;
  for (const role of suggestedRolesFromHistory(db, c.member_id, clientId)) {
    const res = run(
      db,
      `INSERT OR IGNORE INTO connection_role (client_id, role_id, source) VALUES (?,?, 'suggested')`,
      clientId,
      role.id,
    );
    if (Number(res.changes) > 0) inserted++;
  }
  // An empty scan must not lock the draft: later history should still be offered.
  // Once any suggestion is written, do not resurrect roles the owner removed from the draft.
  if (inserted > 0 || get(db, 'SELECT 1 FROM connection_role WHERE client_id = ?', clientId)) {
    run(db, 'UPDATE connection SET roles_suggested_at = ? WHERE client_id = ?', now(), clientId);
  }
}

export function prefillAllConnectionRoles(db: DB, memberId: string): void {
  const rows = all<{ client_id: string }>(db, 'SELECT client_id FROM connection WHERE member_id = ?', memberId);
  for (const r of rows) prefillConnectionRoles(db, r.client_id);
}

export const PLATFORM_ROLES_DERIVED_NOTE =
  'A platform\'s role list is now derived from its active agents: give a role to an agent (save_agent) and the platform may claim it. '
  + 'A role added here that no agent holds stays as a legacy grant until an agent takes it or it is removed; a role removed here is also taken off the platform\'s agents.';

/** A full replacement or a delta. Existing privileged roles and their activation stay owner-controlled. */
export function setPlatformRoles(db: DB, actor: Actor, clientId: string, input: { roles?: string[]; add?: string[]; remove?: string[]; confirm?: boolean }, audit?: { reverts_event_id: number }) {
  assertCanManageAgents(db, actor);
  return tx(db, () => {
    const c = get<{ roles_confirmed_at: string | null; roles_suggested_at: string | null; revoked_at: string | null; merged_into_client_id: string | null }>(
      db, 'SELECT roles_confirmed_at, roles_suggested_at, revoked_at, merged_into_client_id FROM connection WHERE member_id = ? AND client_id = ?', actor.memberId, clientId,
    );
    if (!c || (actor.kind !== 'owner' && (c.revoked_at || c.merged_into_client_id))) throw new DomainError('not_found', `connection not found: ${clientId}`);
    if (input.roles && (input.add || input.remove)) throw invalid('use roles or add/remove, not both');
    if (!input.roles && !input.add && !input.remove && input.confirm === undefined) throw invalid('provide roles, add/remove, or confirm');
    const beforeIds = listConnectionRoles(db, clientId).map((r) => r.id).sort();
    // An archived role already on the list may be sent back unchanged with a full list: it stays, grants
    // nothing while archived, and does not block saving the rest of the list (#452). It is never added anew.
    const resolve = (refs: string[], includeArchived = false, keepArchived: ReadonlySet<string> = new Set()) => refs.map((ref) => {
      const role = roleByRef(db, actor.memberId, ref, true);
      if (!role || (role.archived_at && !includeArchived && !keepArchived.has(role.id))) throw invalid(`role not found or archived: ${ref}`);
      return role.id;
    });
    const adds = resolve(input.add ?? []);
    const removes = new Set(resolve(input.remove ?? [], true));
    if (adds.some((id) => removes.has(id))) throw invalid('a role cannot be added and removed together');
    const ids = [...new Set(input.roles ? resolve(input.roles, false, new Set(beforeIds)) : [...beforeIds.filter((id) => !removes.has(id)), ...adds])].sort();
    const nextIds = new Set(ids);
    const previousIds = new Set(beforeIds);
    const beforeConfirmed = !!c.roles_confirmed_at;
    const confirmed = input.confirm ?? beforeConfirmed;
    const drops = all<{ agent_id: string; role_id: string; edit_any: number }>(db, `
      SELECT ar.agent_id, ar.role_id, r.edit_any FROM agent_role ar JOIN agent a ON a.id = ar.agent_id
      JOIN role r ON r.id = ar.role_id WHERE a.member_id = ? AND a.client_id = ? ORDER BY ar.agent_id, ar.role_id
    `, actor.memberId, clientId).filter((r) => !nextIds.has(r.role_id));
    if (actor.kind !== 'owner') {
      const editAnyIds = new Set(all<{ id: string }>(db, 'SELECT id FROM role WHERE member_id = ? AND edit_any = 1', actor.memberId).map((r) => r.id));
      const privileged = [...new Set([...ids, ...beforeIds])].some((id) => editAnyIds.has(id)
        && (previousIds.has(id) !== nextIds.has(id) || confirmed !== beforeConfirmed));
      if (privileged || drops.some((r) => r.edit_any === 1)) {
        throw new DomainError('forbidden', 'only the owner may change membership or confirmation of platform edit_any roles');
      }
      const exclusive = all<{ role_id: string }>(db, 'SELECT b.role_id FROM role_binding b JOIN agent a ON a.id = b.agent_id WHERE a.client_id = ?', clientId);
      if (exclusive.some(({ role_id: id }) => previousIds.has(id) !== nextIds.has(id)
        || (previousIds.has(id) && confirmed !== beforeConfirmed))) {
        throw new DomainError('forbidden', 'only the owner may change platform permissions for an exclusively bound role');
      }
    }
    const listChanged = JSON.stringify(beforeIds) !== JSON.stringify(ids);
    if (listChanged || confirmed !== beforeConfirmed || drops.length || (!confirmed && !c.roles_suggested_at)) {
      run(db, 'DELETE FROM connection_role WHERE client_id = ?', clientId);
      for (const id of ids) run(db, "INSERT INTO connection_role (client_id, role_id, source) VALUES (?,?, 'owner')", clientId, id);
      for (const { agent_id, role_id } of drops) run(db, 'DELETE FROM agent_role WHERE agent_id = ? AND role_id = ?', agent_id, role_id);
      for (const id of new Set(drops.map((drop) => drop.agent_id))) run(db, 'UPDATE agent SET rev = rev + 1, updated_at = ? WHERE id = ?', now(), id);
      if (confirmed !== beforeConfirmed) run(db, 'UPDATE connection SET roles_confirmed_at = ? WHERE client_id = ?', confirmed ? now() : null, clientId);
      if (!confirmed && !c.roles_suggested_at) run(db, 'UPDATE connection SET roles_suggested_at = ? WHERE client_id = ?', now(), clientId);
      // A role that no active agent holds is a legacy grant: it stays until an agent takes it or it is removed.
      const held = new Set(derivedPlatformRoleIds(db, clientId));
      run(db, 'DELETE FROM platform_role_legacy WHERE client_id = ?', clientId);
      if (confirmed) for (const id of ids) if (!held.has(id)) run(db, 'INSERT INTO platform_role_legacy (client_id, role_id) VALUES (?,?)', clientId, id);
      recordEvent(db, actor, 'connection', clientId, confirmed ? 'connection.roles_confirmed' : 'connection.roles_updated', 'Platform role allow-list updated', {
        role_ids: ids, confirmed, before: { role_ids: beforeIds, confirmed: beforeConfirmed },
        after: { role_ids: ids, confirmed }, agent_roles_removed: drops.length,
        dropped: drops.map(({ agent_id, role_id }) => ({
          agent_id, role_id, agent_rev: get<{ rev: number }>(db, 'SELECT rev FROM agent WHERE id = ?', agent_id)!.rev,
        })),
        ...audit,
      });
    }
    return {
      id: clientId, confirmed, role_ids: ids, agent_roles_removed: drops.length,
      note: PLATFORM_ROLES_DERIVED_NOTE,
    };
  });
}

export function setConnectionRoles(db: DB, actor: Actor, clientId: string, roles: string[], confirm: boolean): void {
  setPlatformRoles(db, actor, clientId, { roles, confirm });
}

export function setRoleEditAny(db: DB, actor: Actor, roleRef: string, editAny: boolean): void {
  if (actor.kind !== 'owner') throw new DomainError('forbidden', 'only the owner can mark a role as allowed to edit any item');
  const role = roleByRef(db, actor.memberId, roleRef, true);
  if (!role) throw new DomainError('not_found', `role not found: ${roleRef}`);
  tx(db, () => {
    run(db, 'UPDATE role SET edit_any = ?, updated_at = ? WHERE id = ?', editAny ? 1 : 0, now(), role.id);
    recordEvent(db, actor, 'role', role.id, 'role.privilege_updated', `Role "${role.name}" ${editAny ? 'may' : 'may no longer'} edit any item`, {
      edit_any: editAny, owner_role: role.slug, before: { edit_any: role.edit_any === 1 }, after: { edit_any: editAny },
    });
  });
}

export function setRoleRoutesTasks(db: DB, actor: Actor, roleRef: string, routes: boolean, audit?: { reverts_event_id: number }) {
  assertCanManageAgents(db, actor);
  return tx(db, () => {
    const role = get<{ id: string; slug: string; name: string; routes_tasks: number; archived_at: string | null }>(db,
      'SELECT id, slug, name, routes_tasks, archived_at FROM role WHERE member_id = ? AND (id = ? OR slug = ?)', actor.memberId, roleRef, roleRef);
    if (!role || (actor.kind !== 'owner' && role.archived_at)) throw new DomainError('not_found', `role not found: ${roleRef}`);
    const previous = role.routes_tasks === 1;
    if (previous !== routes) {
      run(db, 'UPDATE role SET routes_tasks = ?, updated_at = ? WHERE id = ?', Number(routes), now(), role.id);
      recordEvent(db, actor, 'role', role.id, 'role.privilege_updated', `Role "${role.name}" ${routes ? 'may' : 'may no longer'} address any task to an agent`, {
        routes_tasks: routes, owner_role: role.slug, before: { routes_tasks: previous }, after: { routes_tasks: routes }, ...audit,
      });
    }
    return { id: role.id, routes_tasks: routes };
  });
}

export function setEnforcement(
  db: DB,
  actor: Actor,
  mode: Enforcement,
  opts?: { override?: boolean },
): { role_enforcement: Enforcement; override: boolean } {
  if (actor.kind !== 'owner') throw new DomainError('forbidden', 'only the owner can change role enforcement');
  if (mode !== 'warn' && mode !== 'enforce') throw invalid('role_enforcement must be warn or enforce');

  let override = false;
  if (mode === 'enforce') {
    prefillAllConnectionRoles(db, actor.memberId);
    const pending = unconfirmedActiveConnections(db, actor.memberId);
    if (pending.length && !opts?.override) {
      throw new DomainError(
        'invalid',
        'Every active connection must have a confirmed allow-list before enforcement can be turned on, or pass override to turn it on anyway.',
        { unconfirmed: pending },
      );
    }
    override = pending.length > 0 && !!opts?.override;
  }

  tx(db, () => {
    const previous = getEnforcement(db, actor.memberId);
    run(db, 'UPDATE member SET role_enforcement = ? WHERE id = ?', mode, actor.memberId);
    recordEvent(db, actor, 'settings', actor.memberId, 'settings.role_enforcement', `Role enforcement set to ${mode}${override ? ' (override)' : ''}`, {
      mode, override, before: { mode: previous }, after: { mode },
      unconfirmed: override ? unconfirmedActiveConnections(db, actor.memberId).map((c) => c.client_id) : [],
    });
  });
  if (override) {
    auditRoleCheck(db, actor, 'override', {
      reason: 'enforce_override',
      unconfirmed: unconfirmedActiveConnections(db, actor.memberId).map((c) => ({ client_id: c.client_id, name: c.name })),
    });
  }
  return { role_enforcement: mode, override };
}

export function connectionAccessView(db: DB, memberId: string, clientId: string) {
  const c = get<{ roles_confirmed_at: string | null; roles_suggested_at: string | null }>(
    db,
    'SELECT roles_confirmed_at, roles_suggested_at FROM connection WHERE client_id = ?',
    clientId,
  );
  const stored = listConnectionRoles(db, clientId);
  // A locked empty draft (roles_suggested_at set, no rows) must not be replaced with a fresh scan.
  const roles = stored.length > 0 || c?.roles_suggested_at ? stored : suggestedRolesFromHistory(db, memberId, clientId);
  const legacy = new Set(legacyPlatformRoleIds(db, clientId));
  const holders = all<{ role_id: string; slug: string; name: string }>(
    db,
    `SELECT ar.role_id, a.slug, a.name FROM agent_role ar JOIN agent a ON a.id = ar.agent_id
     WHERE a.client_id = ? AND a.archived_at IS NULL ORDER BY a.name, a.slug`,
    clientId,
  );
  const archived = new Set(all<{ id: string }>(db, 'SELECT id FROM role WHERE member_id = ? AND archived_at IS NOT NULL', memberId).map((r) => r.id));
  const withAgents = roles.map((r) => ({
    ...r,
    archived: archived.has(r.id),
    agents: holders.filter((h) => h.role_id === r.id).map(({ slug, name }) => ({ slug, name })),
    legacy: !!c?.roles_confirmed_at && legacy.has(r.id),
  }));
  return {
    roles: withAgents,
    roles_confirmed_at: c?.roles_confirmed_at ?? null,
    roles_suggested_at: c?.roles_suggested_at ?? null,
    roles_confirmed: !!c?.roles_confirmed_at,
  };
}

export function workspaceAccessSettings(db: DB, memberId: string) {
  const roles = all<{ id: string; slug: string; name: string; edit_any: number; routes_tasks: number }>(
    db,
    'SELECT id, slug, name, edit_any, routes_tasks FROM role WHERE member_id = ? AND archived_at IS NULL ORDER BY name',
    memberId,
  );
  return {
    role_enforcement: getEnforcement(db, memberId),
    unconfirmed_active: unconfirmedActiveConnections(db, memberId),
    roles: roles.map((r) => ({ id: r.id, slug: r.slug, name: r.name, edit_any: r.edit_any === 1, routes_tasks: r.routes_tasks === 1 })),
  };
}

/** Label for the log: who edited whose item, when the owner role differs from the author. */

/** Label for the log: who edited whose item, when the owner role differs from the author. */
export function editedWhoseLabel(ownerRole: string | null | undefined, claimedRole: string | null | undefined): string | null {
  if (!ownerRole) return null;
  if (claimedRole && ownerRole === claimedRole) return null;
  return `item of @${ownerRole}`;
}

/** Same wording claim_task uses when the caller is not the addressee or the claimed agent. */
export function taskHandlerConflict(taskId: string, kind: 'addressed' | 'claimed', slug: string, actor: Actor): DomainError {
  const who = actor.agent ? '' : ' This call named no agent: pass agent if the task is yours.';
  if (kind === 'addressed') {
    return new DomainError(
      'conflict',
      `task ${taskId} is addressed to agent "${slug}"; it can be claimed by that agent, or re-addressed with save_task (for_agent).${who}`,
      { for_agent: slug },
    );
  }
  return new DomainError(
    'conflict',
    `task ${taskId} is claimed by agent "${slug}"; it can be claimed by that agent, or re-addressed with save_task (for_agent).${who}`,
    { claimed_agent: slug },
  );
}

/**
 * The agent an MCP call speaks for when it manages something that targets itself (its own webhooks, its own
 * event subscriptions): the named agent, the caller's `agent`, or the platform's sole agent. It must be active
 * and run on the caller's live connection. As everywhere, the server verifies the platform, not which agent on it is speaking.
 */
export function ownAgentOf(db: DB, actor: Actor, agentRef: string | undefined): { id: string; slug: string } | undefined {
  if (actor.kind !== 'agent' || !actor.connectionId) return undefined;
  const live = get(db, 'SELECT 1 FROM connection WHERE client_id = ? AND member_id = ? AND revoked_at IS NULL AND merged_into_client_id IS NULL', actor.connectionId, actor.memberId);
  if (!live) return undefined;
  const ref = agentRef?.trim() || actor.agent;
  if (!ref) return soleAgent(db, actor.connectionId);
  const a = get<{ id: string; slug: string; client_id: string | null; archived_at: string | null }>(
    db, 'SELECT id, slug, client_id, archived_at FROM agent WHERE member_id = ? AND (id = ? OR slug = ?)', actor.memberId, ref, ref,
  );
  return a && !a.archived_at && a.client_id === actor.connectionId ? { id: a.id, slug: a.slug } : undefined;
}
