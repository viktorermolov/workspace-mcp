import { localDayKeyFromDate } from './log-days.ts';

/**
 * Personal (redesign spec 3.12, #442): what `/api/owner/personal` returns and the page's pure rules, kept
 * apart from the screen so they can be tested without a browser.
 */

export interface PersonalTask {
  id: string;
  title: string;
  status: string;
  priority: string;
  role: string | null;
  project: string | null;
  parent_id: string | null;
  for_agent: string | null;
  reviewer: string | null;
  for_owner: boolean;
  from_agent?: string | null;
  number: number | null;
  short_id: string | null;
  progress: number | null;
  due_date: string | null;
  rev: number;
  updated_at: string;
  blocking_reason: string | null;
  archived: boolean;
  project_name: string | null;
  agent_name: string | null;
  creator_name: string | null;
  claimed_name: string | null;
}

export interface PersonalAssistant {
  slug: string;
  name: string;
  platform: { name: string; active: boolean } | null;
  roles: string[];
  current_tasks: { id: string; title: string }[];
  current_task_count: number;
  last_activity_at: string | null;
}

export interface PersonalWho { kind: 'owner' | 'agent' | 'system'; agent: string | null; name: string | null; platform: string | null }

export interface PersonalData {
  projects: { id: string; slug: string; name: string; owner_role: { slug: string; name: string } | null; open: number }[];
  assistants: PersonalAssistant[];
  tasks: {
    total: number;
    items: PersonalTask[];
    dependencies: { task_id: string; depends_on_id: string; depends_on_title: string; depends_on_status: string }[];
  };
  routines: {
    total: number;
    items: { id: string; name: string; schedule: string; status: string; last_run_status: string | null; last_run_at: string | null; next_run_at: string | null; project_name: string | null }[];
  };
  documents: { total: number; items: { id: string; title: string; kind: string; version: number; updated_at: string; project_name: string | null }[] };
  activity: { id: number; at: string; entity_type: string; entity_id: string; action: string; summary: string; by: PersonalWho }[];
}

export type DueGroupKey = 'overdue' | 'today' | 'later' | 'none';
export const DUE_GROUPS: { key: DueGroupKey; title: string }[] = [
  { key: 'overdue', title: 'Overdue' },
  { key: 'today', title: 'Due today' },
  { key: 'later', title: 'Later' },
  { key: 'none', title: 'No due date' },
];

/** Which group a task's due date (`YYYY-MM-DD`) falls in, against the owner's local calendar day. */
export function dueGroupOf(dueDate: string | null, today: string): DueGroupKey {
  if (!dueDate) return 'none';
  if (dueDate < today) return 'overdue';
  if (dueDate === today) return 'today';
  return 'later';
}

/**
 * The tasks under Overdue, Due today, Later and No due date (spec 3.12), keeping the server's order (by due
 * date, then created) inside each group. Only groups with tasks are returned.
 */
export function dueGroups<T extends { due_date: string | null }>(tasks: T[], now = new Date()) {
  const today = localDayKeyFromDate(now);
  const by = new Map<DueGroupKey, T[]>();
  for (const t of tasks) {
    const key = dueGroupOf(t.due_date, today);
    by.set(key, [...(by.get(key) ?? []), t]);
  }
  return DUE_GROUPS.filter((g) => by.has(g.key)).map((g) => ({ ...g, tasks: by.get(g.key)! }));
}

/**
 * Where "New personal task" leads: the task form with Project = the (first) personal project and, when there
 * is exactly one assistant, Assigned to = that agent with the project's owner role, so the role select holds
 * the agent. Null when Personal is not set up.
 */
export function newPersonalTaskHref(d: Pick<PersonalData, 'projects' | 'assistants'>): string | null {
  const project = d.projects[0];
  if (!project) return null;
  const q = new URLSearchParams({ project: project.slug });
  const [only, ...others] = d.assistants;
  if (only && others.length === 0) {
    const role = project.owner_role && only.roles.includes(project.owner_role.slug) ? project.owner_role.slug : only.roles[0];
    if (role) q.set('role', role);
    q.set('agent', only.slug);
  }
  return `/tasks/new?${q}`;
}

/** The projects that have no owner role: their assistant is unknown (spec 3.12: "No assistant role set."). */
export function withoutOwnerRole(d: Pick<PersonalData, 'projects'>) {
  return d.projects.filter((p) => !p.owner_role);
}
