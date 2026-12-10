import { all, type DB } from '../db/db.ts';

/**
 * Current work (#503): every task that is not done and not cancelled, grouped by who holds it, so the owner sees
 * what each agent is working on and the stage of each task. A task belongs to the agent that claimed it while it
 * is in progress, otherwise to its addressee; a task with neither that is waiting on the owner is listed under
 * "For you", and any other under "Unassigned". Tasks of
 * personal projects are left out (they live on Personal). Groups with a blocked task come first, then the ones
 * with work in progress, then by name.
 */

const ACTIVE = ['open', 'in_progress', 'blocked', 'in_review'] as const;
const STAGE_ORDER: Record<string, number> = { blocked: 0, in_review: 1, in_progress: 2, open: 3 };
const PRIORITY_ORDER: Record<string, number> = { urgent: 0, high: 1, normal: 2, low: 3 };

export interface CurrentWorkTask {
  id: string;
  title: string;
  status: (typeof ACTIVE)[number];
  priority: string;
  due_date: string | null;
  project_name: string | null;
  role_name: string | null;
  blocking_reason: string;
  updated_at: string;
  comments: number;
  last_comment_at: string | null;
  last_comment_by: 'owner' | 'agent' | null;
}

export interface CurrentWorkGroup {
  /** The agent's slug, or null for tasks nobody holds. */
  agent: string | null;
  /** True for the "For you" group: tasks no agent holds that wait on the owner (#519). */
  owner: boolean;
  name: string;
  platform: string | null;
  counts: Record<(typeof ACTIVE)[number], number>;
  tasks: CurrentWorkTask[];
}

interface Row extends Omit<CurrentWorkTask, 'last_comment_by'> {
  for_owner: number;
  holder_slug: string | null;
  holder_name: string | null;
  platform: string | null;
  last_kind: string | null;
}

const groupRank = (g: CurrentWorkGroup) => (g.agent ? 0 : g.owner ? 1 : 2);

export function currentWork(db: DB, memberId: string): { total: number; groups: CurrentWorkGroup[] } {
  const rows = all<Row>(db, `
    SELECT t.id, t.title, t.status, t.priority, t.due_date, t.blocking_reason, t.updated_at, t.for_owner,
      p.name AS project_name, r.name AS role_name,
      h.slug AS holder_slug, h.name AS holder_name, c.name AS platform,
      (SELECT count(*) FROM task_comment tc WHERE tc.task_id = t.id) AS comments,
      (SELECT lc.created_at FROM task_comment lc WHERE lc.task_id = t.id ORDER BY lc.rowid DESC LIMIT 1) AS last_comment_at,
      (SELECT lc.actor_kind FROM task_comment lc WHERE lc.task_id = t.id ORDER BY lc.rowid DESC LIMIT 1) AS last_kind
    FROM task t
    LEFT JOIN project p ON p.id = t.project_id
    LEFT JOIN role r ON r.id = t.role_id
    LEFT JOIN agent claimant ON claimant.member_id = t.member_id AND claimant.slug = t.claimed_agent
    LEFT JOIN agent h ON h.id = CASE WHEN t.status = 'in_progress' AND claimant.id IS NOT NULL THEN claimant.id ELSE t.agent_id END
    LEFT JOIN connection c ON c.client_id = h.client_id
    WHERE t.member_id = ? AND t.archived_at IS NULL AND t.status IN (${ACTIVE.map(() => '?').join(',')})
      AND (p.id IS NULL OR p.kind <> 'personal')`, memberId, ...ACTIVE);

  const groups = new Map<string, CurrentWorkGroup>();
  for (const { holder_slug, holder_name, platform, last_kind, for_owner, ...t } of rows) {
    const owner = !holder_slug && for_owner === 1;
    const key = holder_slug ?? (owner ? '\0owner' : '');
    let g = groups.get(key);
    if (!g) {
      g = {
        agent: holder_slug,
        owner,
        name: holder_name ?? (owner ? 'For you' : 'Unassigned'),
        platform,
        counts: { open: 0, in_progress: 0, blocked: 0, in_review: 0 },
        tasks: [],
      };
      groups.set(key, g);
    }
    g.counts[t.status]++;
    g.tasks.push({ ...t, last_comment_by: last_kind ? (last_kind === 'owner' ? 'owner' : 'agent') : null });
  }
  const list = [...groups.values()];
  for (const g of list) {
    g.tasks.sort((a, b) =>
      STAGE_ORDER[a.status]! - STAGE_ORDER[b.status]! || PRIORITY_ORDER[a.priority]! - PRIORITY_ORDER[b.priority]!
      || a.updated_at.localeCompare(b.updated_at) * -1 || a.id.localeCompare(b.id));
  }
  list.sort((a, b) =>
    groupRank(a) - groupRank(b) // agents, then "For you", then "Unassigned"
    || Number(b.counts.blocked > 0) - Number(a.counts.blocked > 0)
    || b.counts.in_progress - a.counts.in_progress
    || a.name.localeCompare(b.name));
  return { total: rows.length, groups: list };
}
