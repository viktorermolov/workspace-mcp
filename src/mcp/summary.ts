import { all, type DB } from '../db/db.ts';
import { registryAgentHits } from '../domain/agent-registry.ts';
import { overviewCounts } from '../web/overview.ts';
import { ownerWorkload } from '../web/workload.ts';

export function workspaceSummary(db: DB, memberId: string, manageRegistry: boolean) {
  const overview = overviewCounts(db, memberId);
  const counts = ownerWorkload(db, memberId);
  const roles = all<{ id: string; slug: string }>(
    db, 'SELECT id, slug FROM role WHERE member_id = ? AND archived_at IS NULL ORDER BY slug', memberId,
  );
  const agents = registryAgentHits(db, memberId, undefined, false, manageRegistry);
  const bySlug = (visible: { id: string; slug: string }[], byId: typeof counts.roles) =>
    Object.fromEntries(visible.filter(({ id }) => Object.hasOwn(byId, id)).map(({ id, slug }) => [slug, byId[id]]));
  return {
    ...overview,
    totals: { ...overview.totals, agents: agents.length },
    workload: { roles: bySlug(roles, counts.roles), agents: bySlug(agents, counts.agents) },
  };
}
