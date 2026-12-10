import { all, type DB } from '../db/db.ts';
import { listAgents } from '../domain/agents.ts';
import { agentWorkloadById } from '../domain/agent-load.ts';
import { documentSyncCutoff } from '../domain/entities.ts';
import { openAgentRequests } from './agent-requests.ts';
import { notInPersonalProjectSql } from './personal.ts';

export interface TeamPlatform {
  /** The platform's client id, as `platform.id` on an agent. */
  id: string;
  name: string;
  /** Connected; false once the owner revoked it. */
  active: boolean;
  last_activity_at: string | null;
}

export interface TeamRole {
  id: string;
  slug: string;
  name: string;
  area: string;
  archived: boolean;
  /** The role it reports to (reporting line), or null for a top-level role. */
  parent_id: string | null;
  /** An orchestrator role (`edit_any`). */
  orchestrator: boolean;
  /** Active agents that take this role, with their platform's name (null when not attached). */
  agents: { slug: string; name: string; platform: string | null }[];
  /** Tasks for this role that are not done and not cancelled. */
  open: number;
  /** Documents attached to this role, not archived. */
  documents: number;
  /** Of those, how many no agent has synced for `DOCUMENT_SYNC_STALE_DAYS` days ("Documents not synced", #443). */
  documents_stale: number;
}

/**
 * Everything the Team page shows (redesign spec 3.7) in one request: platforms with whether they are
 * connected and when they were last used, every agent (archived ones included) with its workload, and
 * every role (archived ones included) with its reporting line, orchestrator flag, agents, open tasks and
 * documents, and the open requests between agents (#444). A revoked platform is listed only while an active
 * agent still runs on it.
 */
export function teamView(db: DB, memberId: string) {
  const agents = listAgents(db, memberId);
  const workload = agentWorkloadById(db, memberId);
  const inUse = new Set(agents.filter((a) => !a.archived && a.platform).map((a) => a.platform!.id));
  const platforms: TeamPlatform[] = all<{ client_id: string; name: string; last_activity_at: string | null; revoked_at: string | null }>(
    db,
    'SELECT client_id, name, last_activity_at, revoked_at FROM connection WHERE member_id = ? ORDER BY revoked_at IS NOT NULL, name COLLATE NOCASE, client_id',
    memberId,
  )
    .filter((c) => !c.revoked_at || inUse.has(c.client_id))
    .map((c) => ({ id: c.client_id, name: c.name, active: !c.revoked_at, last_activity_at: c.last_activity_at }));

  const agentsByRole = new Map<string, TeamRole['agents']>();
  for (const row of all<{ role_id: string; slug: string; name: string; platform: string | null }>(
    db,
    `SELECT ar.role_id, a.slug, a.name, c.name AS platform
     FROM agent_role ar JOIN agent a ON a.id = ar.agent_id LEFT JOIN connection c ON c.client_id = a.client_id
     WHERE a.member_id = ? AND a.archived_at IS NULL ORDER BY a.name COLLATE NOCASE, a.slug`,
    memberId,
  )) {
    agentsByRole.set(row.role_id, [...(agentsByRole.get(row.role_id) ?? []), { slug: row.slug, name: row.name, platform: row.platform }]);
  }
  const roles: TeamRole[] = all<{ id: string; slug: string; name: string; area: string; parent_id: string | null; edit_any: number; archived_at: string | null; open: number; documents: number; documents_stale: number }>(
    db,
    `SELECT r.id, r.slug, r.name, r.area, r.parent_id, r.edit_any, r.archived_at,
       (SELECT count(*) FROM task t WHERE t.member_id = r.member_id AND t.role_id = r.id AND t.archived_at IS NULL
          AND t.status NOT IN ('done', 'cancelled') AND ${notInPersonalProjectSql('t')}) AS open,
       (SELECT count(*) FROM document d WHERE d.member_id = r.member_id AND d.scope_type = 'role' AND d.scope_id = r.id
          AND d.archived_at IS NULL) AS documents,
       (SELECT count(*) FROM document d WHERE d.member_id = r.member_id AND d.scope_type = 'role' AND d.scope_id = r.id
          AND d.archived_at IS NULL AND d.synced_at IS NOT NULL AND d.synced_at < ?) AS documents_stale
     FROM role r WHERE r.member_id = ? ORDER BY r.name COLLATE NOCASE, r.slug`,
    documentSyncCutoff(),
    memberId,
  ).map((r) => ({
    id: r.id,
    slug: r.slug,
    name: r.name,
    area: r.area,
    archived: !!r.archived_at,
    parent_id: r.parent_id,
    orchestrator: r.edit_any === 1,
    agents: agentsByRole.get(r.id) ?? [],
    open: r.open,
    documents: r.documents,
    documents_stale: r.documents_stale,
  }));

  return {
    platforms,
    agents: agents.map((a) => ({ ...a, workload: workload[a.id] ?? null })),
    roles,
    requests: openAgentRequests(db, memberId),
  };
}
