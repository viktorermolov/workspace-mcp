import { all, get, type DB } from '../db/db.ts';
import { listConnectionRoles, savePlatform, setPlatformRoles, setRoleRoutesTasks } from './access.ts';
import { agentView, requireAgent, saveAgent, setAgentArchived } from './agents.ts';
import { DomainError, type Actor, type EventRecord } from './core.ts';

type Event = Pick<EventRecord, 'entity_type' | 'entity_id' | 'action' | 'data'>;
type FieldObject = Record<string, unknown>;
const object = (v: unknown): FieldObject => v && typeof v === 'object' && !Array.isArray(v) ? v as FieldObject : {};
const ref = (v: unknown): v is string => typeof v === 'string' && v.length > 0 && v.length <= 256;
const refs = (v: unknown): v is string[] => Array.isArray(v) && v.length <= 1000 && v.every(ref) && new Set(v).size === v.length;
const sameRefs = (a: string[], b: string[]) => JSON.stringify([...a].sort()) === JSON.stringify([...b].sort());
const conflict = () => new DomainError('conflict', 'Recorded settings or agent state no longer match. Review the current state before restoring earlier values.');

type PlatformState = { name: string; sole_agent: boolean };
type AllowList = { role_ids: string[]; confirmed: boolean };
type Dropped = { agent_id: string; role_id: string; agent_rev: number };
type AgentState = { name: string; platform_id: string; roles: string[]; state: 'active' | 'archived' };
type SoleSideEffect = { platform_id: string; agent_id: string };
type CoordinatorReceipt =
  | { kind: 'platform'; before: PlatformState; after: PlatformState; soleId?: string }
  | { kind: 'allow-list'; before: AllowList; after: AllowList; dropped: Dropped[] }
  | { kind: 'routing'; before: boolean; after: boolean }
  | { kind: 'agent'; action: 'created' | 'updated' | 'archived' | 'restored'; before?: AgentState; after: AgentState; side: SoleSideEffect[] };

function platformState(v: unknown): PlatformState | undefined {
  const { name, sole_agent } = object(v);
  return ref(name) && typeof sole_agent === 'boolean' ? { name, sole_agent } : undefined;
}

function allowList(v: unknown): AllowList | undefined {
  const { role_ids, confirmed } = object(v);
  return refs(role_ids) && typeof confirmed === 'boolean' ? { role_ids, confirmed } : undefined;
}

function agentState(v: unknown): AgentState | undefined {
  const { name, platform_id, roles, state } = object(v);
  if (typeof name !== 'string' || !name.trim() || !ref(platform_id) || !refs(roles) || (state !== 'active' && state !== 'archived')) return undefined;
  return { name, platform_id, roles, state };
}

/** Only full, typed receipts are eligible. Older incomplete receipts remain in the log. */
export function coordinatorReceipt(e: Event): CoordinatorReceipt | undefined {
  if (!e.entity_id || e.data.irreversible === true) return;
  const { before, after, dropped, platform_side_effects, sole_agent_id } = e.data;
  if (e.entity_type === 'connection') {
    if (['connection.settings_updated', 'connection.sole_agent_updated', 'connection.renamed'].includes(e.action)) {
      const prior = platformState(before);
      const next = platformState(after);
      if (!prior || !next || (prior.name === next.name && prior.sole_agent === next.sole_agent)) return;
      if (prior.sole_agent && !next.sole_agent && !ref(sole_agent_id)) return;
      return { kind: 'platform', before: prior, after: next, soleId: ref(sole_agent_id) ? sole_agent_id : undefined };
    }
    if (e.action === 'connection.roles_updated' || e.action === 'connection.roles_confirmed') {
      const prior = allowList(before);
      const next = allowList(after);
      if (!prior || !next || !Array.isArray(dropped) || dropped.length > 1000) return;
      const assignments: Dropped[] = [];
      for (const v of dropped) {
        const { agent_id, role_id, agent_rev } = object(v);
        if (!ref(agent_id) || !ref(role_id) || typeof agent_rev !== 'number' || !Number.isSafeInteger(agent_rev) || agent_rev < 1 || !prior.role_ids.includes(role_id) || next.role_ids.includes(role_id)) return;
        assignments.push({ agent_id, role_id, agent_rev });
      }
      if (sameRefs(prior.role_ids, next.role_ids) && prior.confirmed === next.confirmed && !assignments.length) return;
      return { kind: 'allow-list', before: prior, after: next, dropped: assignments };
    }
  }
  if (e.entity_type === 'role' && e.action === 'role.privilege_updated') {
    const prior = object(before).routes_tasks;
    const next = object(after).routes_tasks;
    if (typeof prior === 'boolean' && typeof next === 'boolean' && prior !== next) return { kind: 'routing', before: prior, after: next };
  }
  if (e.entity_type === 'agent') {
    const action = e.action.slice('agent.'.length);
    if (!e.action.startsWith('agent.') || (action !== 'created' && action !== 'updated' && action !== 'archived' && action !== 'restored')) return;
    const prior = agentState(before);
    const next = agentState(after);
    if (!next || (action !== 'created' && !prior)) return;
    if (action === 'created' && (object(before).state !== 'none' || next.state !== 'active')) return;
    if (action === 'updated' && prior?.state !== next.state) return;
    if (action === 'archived' && (prior?.state !== 'active' || next.state !== 'archived')) return;
    if (action === 'restored' && (prior?.state !== 'archived' || next.state !== 'active')) return;
    const side: SoleSideEffect[] = [];
    if (platform_side_effects !== undefined) {
      if (!Array.isArray(platform_side_effects) || platform_side_effects.length > 2) return;
      for (const v of platform_side_effects) {
        const effect = object(v);
        const old = object(effect.before);
        if (!ref(effect.platform_id) || (effect.platform_id !== prior?.platform_id && effect.platform_id !== next.platform_id) || old.sole_agent !== true || !ref(old.agent_id) || object(effect.after).sole_agent !== false) return;
        side.push({ platform_id: effect.platform_id, agent_id: old.agent_id });
      }
    }
    return { kind: 'agent', action, before: prior, after: next, side };
  }
}

function activePlatform(db: DB, memberId: string, id: string) {
  const row = get<{ name: string; sole_agent: number; roles_confirmed_at: string | null }>(db,
    'SELECT name, sole_agent, roles_confirmed_at FROM connection WHERE member_id = ? AND client_id = ? AND revoked_at IS NULL AND merged_into_client_id IS NULL', memberId, id);
  if (!row) throw conflict();
  return row;
}

function assertOnlyAgent(db: DB, memberId: string, platform: string, expected: string) {
  const agents = all<{ id: string }>(db, 'SELECT id FROM agent WHERE member_id = ? AND client_id = ? AND archived_at IS NULL LIMIT 2', memberId, platform);
  if (agents.length !== 1 || agents[0]!.id !== expected) throw conflict();
}

/** Called in rollbackAuditEntry's transaction; ordinary domain rules still validate every change. */
export function compensateCoordinatorReceipt(db: DB, actor: Actor, event: EventRecord, receipt: CoordinatorReceipt) {
  if (actor.kind !== 'owner') throw new DomainError('forbidden', 'only the owner can restore earlier coordinator settings');
  const id = event.entity_id!;
  const member = actor.memberId;
  const audit = { reverts_event_id: event.id };
  if (receipt.kind === 'platform') {
    const current = activePlatform(db, member, id);
    if (current.name !== receipt.after.name || Boolean(current.sole_agent) !== receipt.after.sole_agent) throw conflict();
    if (receipt.soleId) assertOnlyAgent(db, member, id, receipt.soleId);
    return savePlatform(db, actor, id, {
      ...(receipt.before.name !== receipt.after.name ? { name: receipt.before.name } : {}),
      ...(receipt.before.sole_agent !== receipt.after.sole_agent ? { sole_agent: receipt.before.sole_agent } : {}),
    }, audit);
  }
  if (receipt.kind === 'routing') {
    const current = get<{ routes_tasks: number }>(db, 'SELECT routes_tasks FROM role WHERE member_id = ? AND id = ? AND archived_at IS NULL', member, id);
    if (!current || Boolean(current.routes_tasks) !== receipt.after) throw conflict();
    return setRoleRoutesTasks(db, actor, id, receipt.before, audit);
  }
  if (receipt.kind === 'allow-list') {
    const current = activePlatform(db, member, id);
    if (Boolean(current.roles_confirmed_at) !== receipt.after.confirmed || !sameRefs(listConnectionRoles(db, id).map((r) => r.id), receipt.after.role_ids)) throw conflict();
    const restore = new Map<string, string[]>();
    for (const { agent_id, role_id, agent_rev } of receipt.dropped) {
      const row = requireAgent(db, member, agent_id);
      if (row.archived_at || row.client_id !== id || row.rev !== agent_rev) throw conflict();
      const wanted = restore.get(agent_id) ?? agentView(db, row).roles.map((r) => r.id);
      if (wanted.includes(role_id)) throw conflict();
      wanted.push(role_id);
      restore.set(agent_id, wanted);
    }
    const result = setPlatformRoles(db, actor, id, { roles: receipt.before.role_ids, confirm: receipt.before.confirmed }, audit);
    for (const [agent_id, wanted] of restore) {
      const row = requireAgent(db, member, agent_id);
      saveAgent(db, actor, { id: agent_id, rev: row.rev, roles: wanted }, audit);
    }
    return result;
  }

  const row = requireAgent(db, member, id);
  if (row.client_id !== receipt.after.platform_id || row.name !== receipt.after.name ||
      Boolean(row.archived_at) !== (receipt.after.state === 'archived') ||
      !sameRefs(agentView(db, row).roles.map((r) => r.slug), receipt.after.roles)) throw conflict();
  const moves = receipt.before && receipt.before.platform_id !== receipt.after.platform_id;
  if (receipt.action !== 'updated' || moves) {
    for (const platform of new Set([receipt.after.platform_id, ...(moves ? [receipt.before!.platform_id] : [])])) {
      if (activePlatform(db, member, platform).sole_agent) throw conflict();
    }
  }
  if (receipt.action === 'created' && get(db, `SELECT 1 FROM task WHERE member_id = ? AND archived_at IS NULL
    AND status NOT IN ('done','cancelled') AND (agent_id = ? OR claimed_agent = ?) LIMIT 1`, member, row.id, row.slug)) throw conflict();

  const result = receipt.action === 'updated'
    ? saveAgent(db, actor, {
      id, rev: row.rev, name: receipt.before!.name, roles: receipt.before!.roles,
      ...(moves ? { platform: receipt.before!.platform_id } : {}),
    }, audit)
    : setAgentArchived(db, actor, id, receipt.action !== 'archived', audit);
  for (const side of receipt.side) {
    assertOnlyAgent(db, member, side.platform_id, side.agent_id);
    savePlatform(db, actor, side.platform_id, { sole_agent: true }, audit);
  }
  return result;
}
