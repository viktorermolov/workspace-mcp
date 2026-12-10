/**
 * Groups of the Routines page (#514): a routine is a periodic action a bot performs, so the list says what each
 * one belongs to. Grouped by project (default) or by the agent that runs it; named groups by name, the group
 * of routines with no project or no agent last. Pure so the unit tests and the page share it.
 */

export type RoutineGroupBy = 'project' | 'agent';

export interface GroupableRoutine { project: string | null; agent: string | null }
export interface GroupChoice { slug: string; name: string; platform?: string | null }

export interface RoutineGroup<T> {
  /** The project or agent slug, or '' for the "No project" / "No agent" group. */
  key: string;
  label: string;
  /** What the heading opens: the project or the agent. Absent for the "No …" group. */
  href: string | null;
  routines: T[];
}

const enc = encodeURIComponent;

export function parseGroupBy(value: string | null): RoutineGroupBy {
  return value === 'agent' ? 'agent' : 'project';
}

/** "Ada · Grok", the same label a routine row uses for its agent. */
export function agentChoiceLabel(agent: GroupChoice | undefined, slug: string | null): string {
  return agent ? [agent.name, agent.platform].filter(Boolean).join(' · ') : slug ?? 'No agent';
}

/** Routines in their list order inside each group; a slug the choices do not know is named by the slug. */
export function groupRoutines<T extends GroupableRoutine>(
  routines: T[],
  by: RoutineGroupBy,
  projects: GroupChoice[] = [],
  agents: GroupChoice[] = [],
): RoutineGroup<T>[] {
  const groups = new Map<string, RoutineGroup<T>>();
  for (const r of routines) {
    const key = (by === 'project' ? r.project : r.agent) ?? '';
    let group = groups.get(key);
    if (!group) {
      const label = key === '' ? (by === 'project' ? 'No project' : 'No agent')
        : by === 'project' ? projects.find((p) => p.slug === key)?.name ?? key
        : agentChoiceLabel(agents.find((a) => a.slug === key), key);
      group = { key, label, href: key === '' ? null : `/${by === 'project' ? 'projects' : 'agents'}/${enc(key)}`, routines: [] };
      groups.set(key, group);
    }
    group.routines.push(r);
  }
  return [...groups.values()].sort((a, b) =>
    a.key === '' ? 1 : b.key === '' ? -1 : a.label.localeCompare(b.label, undefined, { sensitivity: 'base' }) || a.key.localeCompare(b.key));
}
