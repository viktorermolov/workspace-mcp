import { all, get, type DB } from '../db/db.ts';
import { agentWorkloadById, enrichAgentWorkload } from './agent-load.ts';
import { isOrchestrator, listConnectionRoles, soleAgent } from './access.ts';
import { agentOverview, requireAgent } from './agents.ts';
import { DomainError, notFound, type Actor } from './core.ts';

type Platform = {
  client_id: string; name: string; revoked_at: string | null;
  merged_into_client_id: string | null; roles_confirmed_at: string | null; sole_agent: number;
};

/** The owner and the orchestrator read the platform registry. A read records nothing in the audit log. */
export function assertCanReadPlatform(db: DB, caller: Actor, _claimedRole?: string, agent?: string): void {
  if (caller.kind !== 'agent') return;
  const ref = agent?.trim() || caller.agent || (caller.connectionId ? soleAgent(db, caller.connectionId)?.slug : undefined);
  if (!isOrchestrator(db, caller, ref)) throw new DomainError('forbidden', 'only the owner or the orchestrator can read the platform registry');
}

export function canReadPlatform(db: DB, caller: Actor, claimedRole?: string, agent?: string): boolean {
  try {
    assertCanReadPlatform(db, caller, claimedRole, agent);
    return true;
  } catch (err) {
    if (err instanceof DomainError && err.code === 'forbidden') return false;
    throw err;
  }
}

export function registryPlatform(db: DB, memberId: string, ref?: string) {
  const cols = 'client_id, name, revoked_at, merged_into_client_id, roles_confirmed_at, sole_agent';
  const view = (p: Platform) => ({
    id: p.client_id,
    name: p.name,
    revoked: !!(p.revoked_at || p.merged_into_client_id),
    roles: p.roles_confirmed_at
      ? listConnectionRoles(db, p.client_id).map(({ id, slug, name }) => ({ id, slug, name }))
      : [],
    sole_agent: p.sole_agent === 1,
  });
  if (ref) {
    const p = get<Platform>(db, `SELECT ${cols} FROM connection WHERE member_id = ? AND client_id = ?`, memberId, ref);
    if (!p) throw notFound('platform', ref);
    return view(p);
  }
  return {
    platforms: all<Platform>(db, `SELECT ${cols} FROM connection WHERE member_id = ? ORDER BY name, client_id`, memberId).map(view),
  };
}

const activePlatform = 'c.client_id IS NOT NULL AND c.revoked_at IS NULL AND c.merged_into_client_id IS NULL';

export function registryAgent(db: DB, memberId: string, ref: string, manage: boolean) {
  const a = requireAgent(db, memberId, ref);
  const p = a.client_id ? get<Platform>(
    db,
    'SELECT client_id, name, revoked_at, merged_into_client_id FROM connection WHERE member_id = ? AND client_id = ?',
    memberId,
    a.client_id,
  ) : undefined;
  const active = !!p && !p.revoked_at && !p.merged_into_client_id;
  if (!manage && (a.archived_at || !active)) throw notFound('agent', ref);
  const view = agentOverview(db, memberId, a.id, manage);
  const workload = agentWorkloadById(db, memberId)[a.id] ?? enrichAgentWorkload(0, 0, view.capacity);
  return {
    id: view.id,
    slug: view.slug,
    name: view.name,
    rev: view.rev,
    archived: view.archived,
    description: a.description,
    orchestrator: a.orchestrator === 1,
    last_contact_at: a.last_contact_at,
    capacity: view.capacity,
    status: workload.status,
    load_pct: workload.load_pct,
    open: workload.open,
    in_progress: workload.in_progress,
    platform: p ? { ...(manage ? { id: p.client_id } : {}), name: p.name, active } : null,
    roles: view.roles.filter(r => manage || r.usable).map(({ id, slug, name, usable }) => ({ id, slug, name, usable })),
    tasks_for_agent: view.tasks_for_agent,
    tasks_claimed: view.tasks_claimed,
    last_checkpoint: view.last_checkpoint,
    recent: view.recent.map(({ id, at, claimed_role, entity_type, entity_id, action, summary }) => ({
      id, at, claimed_role, entity_type, entity_id, action, summary,
    })),
  };
}

export function registryAgentHits(db: DB, memberId: string, query: string | undefined, includeArchived: boolean, manage: boolean, roleId?: string) {
  const args: string[] = [memberId];
  const where = ['a.member_id = ?'];
  if (!manage) where.push(activePlatform);
  if (!manage || !includeArchived) where.push('a.archived_at IS NULL');
  const fold = (text: string) => text.normalize('NFKC').toLowerCase();
  const needle = query?.trim() ? fold(query.trim()) : undefined;
  if (roleId) {
    where.push(`EXISTS (SELECT 1 FROM agent_role ar
      WHERE ar.agent_id = a.id AND ar.role_id = ?${manage ? '' : ' AND c.roles_confirmed_at IS NOT NULL AND EXISTS (SELECT 1 FROM connection_role cr WHERE cr.client_id = c.client_id AND cr.role_id = ar.role_id) AND EXISTS (SELECT 1 FROM role r WHERE r.id = ar.role_id AND r.archived_at IS NULL)'})`);
    args.push(roleId);
  }
  return all<{ id: string; name: string; slug: string; updated_at: string; archived_at: string | null }>(
    db,
    `SELECT a.id, a.name, a.slug, a.updated_at, a.archived_at FROM agent a
     LEFT JOIN connection c ON c.client_id = a.client_id AND c.member_id = a.member_id
     WHERE ${where.join(' AND ')} ORDER BY a.updated_at DESC, a.id`,
    ...args,
  ).filter(a => !needle || fold(a.name).includes(needle) || fold(a.slug).includes(needle))
    .map(a => ({ type: 'agent' as const, id: a.id, title: a.name, slug: a.slug, archived: !!a.archived_at, updated_at: a.updated_at }));
}
