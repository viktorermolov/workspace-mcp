import type { ComponentChildren } from 'preact';
import { TaskPriority } from '../task-priority.tsx';
import './task-detail.css';
import './task-list.css';
import { FileLinks, type FileLink } from '../file-links.tsx';
import { Markdown } from '../markdown.ts';
import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'preact/hooks';
import { useLiveRefresh } from '../live.ts';
import { inboxChanged } from '../inbox-events.ts';
import { api, enc, post } from '../api.ts';
import { cameFrom, navigate, replaceUrl } from '../router.ts';
import { FilterBar, ListRow, Section } from '../components.tsx';
import { Alert, ArchiveControls, Badge, Button, Card, Empty, Field, label, Loading, Page, TaskStatusPill, Time, useAction, useData } from '../ui.tsx';
import { activeFilterCount, taskStatusWord } from '../pills.ts';
import { requestBannerText, type AgentRequest } from '../request-line.ts';

export const STATUSES = ['open', 'in_progress', 'blocked', 'in_review', 'done', 'cancelled'];
export const PRIORITIES = ['low', 'normal', 'high', 'urgent'];
/** "Open" means not done and not cancelled, on every screen (redesign spec, section 3 conventions). */
const OPEN_STATUSES = ['open', 'in_progress', 'blocked', 'in_review'];
/** The list's status headings, in this order; a group shows only when it has tasks (spec 3.5). */
const GROUP_ORDER = ['blocked', 'in_review', 'in_progress', 'open', 'done', 'cancelled'];
/** The Status filter: "Open" (the default) is the four open statuses, then single statuses, then all. */
const STATUS_CHOICES = ['open', 'blocked', 'in_review', 'in_progress', 'done', 'cancelled', 'all'];
const EMPTY_UNFILTERED = 'No tasks yet. Tasks you or a connected agent create appear here.';
const EMPTY_FILTERED = 'No tasks match these filters.';

export interface TaskSummary {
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
  /** The agent that created the task, if an agent did (#446). */
  from_agent?: string | null;
  /** The agent that picked the task up, while it is in progress (#440). */
  claimed_agent?: string | null;
  number: number | null;
  short_id: string | null;
  progress: number | null;
  due_date: string | null;
  rev: number;
  updated_at: string;
  blocking_reason: string | null;
  archived: boolean;
  /** How many comments the task has (#505). */
  comment_count?: number;
}
interface Issue {
  id: string;
  number: number;
  title: string;
  state: 'open' | 'closed';
  url: string;
  labels: string[];
  updated_at: string;
  repo: string;
  project: string | null;
  role: string | null;
}
type Named = { slug: string; name: string };
/** A project choice; `kind` is `personal` for a project on the Personal page (#442). */
type ProjectChoice = Named & { kind?: 'work' | 'personal' };
interface Tree {
  tasks: TaskSummary[];
  dependencies: { task_id: string; depends_on_id: string; depends_on_title: string; depends_on_status: string }[];
  issues: Issue[];
  truncated: boolean;
  filter_options: { archived_roles: Named[]; agents: Named[]; creators?: Named[] };
}

interface AgentChoice {
  slug: string;
  name: string;
  platform: string;
  roles: string[];
}

/** Role and project choices for selects. */
export function useChoices() {
  return useData(() => api<{ roles: Named[]; projects: ProjectChoice[]; agents?: AgentChoice[] }>('/choices'));
}

export type Dep = { title: string; status: string };

/** A due date as "12 Dec", with the year when it is not this year. */
export function dueWords(date: string): string {
  const [y, m, d] = date.split('-').map(Number);
  if (!y || !m || !d) return date;
  const day = new Date(y, m - 1, d);
  return day.toLocaleDateString('en-GB', { day: 'numeric', month: 'short', ...(y === new Date().getFullYear() ? {} : { year: 'numeric' }) });
}

const Dot = () => <span aria-hidden="true"> · </span>;

/**
 * One task in the list (spec 3.5): the title with a High or Urgent tag; "ACM-12 · Acme · In progress · 40%";
 * "Assigned to Ada · created by Otto · due 12 Dec"; what it waits for and why it is blocked. Personal uses the
 * same row (spec 3.12) and leaves the project out when there is only one personal project (`hideProject`).
 */
export function TaskRow({ t, depth, deps, agentName, creatorName, claimedName, projectName, hideProject = false }: {
  t: TaskSummary; depth: number; deps: Map<string, Dep[]>; agentName?: string; creatorName?: string; claimedName?: string; projectName?: string; hideProject?: boolean;
}) {
  // Dependencies come with their own title and status, so a filter never hides what a task waits for.
  const waiting = (deps.get(t.id) ?? []).filter((d) => !['done', 'cancelled'].includes(d.status));
  const loud = t.priority === 'high' || t.priority === 'urgent';
  return (
    <ListRow
      href={`/tasks/${enc(t.id)}`}
      class={`task-row depth-${Math.min(depth, 4)} state-${t.status}`}
      title={<span class="task-title">{t.title}</span>}
      trailing={loud ? <TaskPriority level={t.priority} /> : undefined}
      meta={<>
        <span class="task-row-line">
          {t.short_id && <><span>{t.short_id}</span><Dot /></>}
          {t.project && !hideProject && <><span>{projectName ?? t.project}</span><Dot /></>}
          <span class={`task-state state-${t.status}`}><i aria-hidden="true" />{taskStatusWord(t.status)}</span>
          {t.progress != null && <><Dot /><span>{t.progress}%</span></>}
        </span>
        <span class="task-row-line">
          {/* A task nobody was assigned but an agent picked up is not "No agent assigned" (#440). */}
          <span>{t.for_agent ? `Assigned to ${agentName ?? t.for_agent}`
            : t.claimed_agent && t.status === 'in_progress' ? `Picked up by ${claimedName ?? t.claimed_agent}`
            : t.for_owner ? 'For you'
            : 'No agent assigned'}</span>
          {t.from_agent && <><Dot /><span>created by {creatorName ?? t.from_agent}</span></>}
          {t.due_date && <><Dot /><span>due <time dateTime={t.due_date}>{dueWords(t.due_date)}</time></span></>}
          {!!t.comment_count && <><Dot /><span>{t.comment_count} {t.comment_count === 1 ? 'comment' : 'comments'}</span></>}
          {t.archived && <> <Badge>Archived</Badge></>}
        </span>
        {waiting.length > 0 && <span class="task-row-line task-deps">Waits for: {waiting.map((d) => d.title).join(', ')}</span>}
        {t.status === 'blocked' && t.blocking_reason && <span class="task-row-line task-deps">Blocked: {t.blocking_reason}</span>}
      </>}
    />
  );
}

function IssueRow({ i, roles, onChange }: { i: Issue; roles: { slug: string; name: string }[]; onChange: () => void }) {
  const act = useAction();
  return (
    <li class="task issue">
      <div class="task-link">
        <span class="task-title">
          <a href={i.url} target="_blank" rel="noopener noreferrer">
            {i.repo}#{i.number}
          </a>{' '}
          {i.title}
        </span>
        <span class="task-meta">
          <Badge tone={i.state === 'open' ? 'neutral' : 'ok'}>{i.state}</Badge>
          {i.project && <span>{i.project}</span>}
          {i.labels.slice(0, 4).map((l) => (
            <span key={l} class="label">
              {l}
            </span>
          ))}
          <select
            aria-label={`Role for issue ${i.number}`}
            value={i.role ?? ''}
            disabled={act.busy}
            onChange={(e) => act.run(() => post(`/issues/${enc(i.id)}/role`, { role: (e.target as HTMLSelectElement).value || null })).then(onChange)}
          >
            <option value="">no role</option>
            {roles.map((r) => (
              <option key={r.slug} value={r.slug}>
                @{r.slug}
              </option>
            ))}
          </select>
        </span>
        {act.error && <span class="error small">{act.error}</span>}
      </div>
    </li>
  );
}


/** The list's filters, as in the address: `status` (default "open"), `project`, `agent`, `role`, `from`, `archived`. */
interface Filters {
  status: string;
  project: string;
  agent: string;
  role: string;
  from: string;
  archived: boolean;
}
const DEFAULT_FILTERS: Filters = { status: 'open', project: '', agent: '', role: '', from: '', archived: false };

function filtersFrom(search: string): Filters {
  const q = new URLSearchParams(search);
  const status = q.get('status') ?? '';
  return {
    status: STATUS_CHOICES.includes(status) ? status : 'open',
    project: q.get('project') ?? '',
    agent: q.get('agent') ?? '',
    role: q.get('role') ?? '',
    from: q.get('from') ?? '',
    archived: q.get('archived') === '1',
  };
}

/** The address of the list with these filters; defaults are left out, so the plain list is `/tasks`. */
function filtersUrl(f: Filters): string {
  const q = new URLSearchParams();
  for (const key of ['project', 'role', 'agent', 'from'] as const) if (f[key]) q.set(key, f[key]);
  if (f.status !== 'open') q.set('status', f.status);
  if (f.archived) q.set('archived', '1');
  return `/tasks${q.size ? `?${q}` : ''}`;
}

/** The task list as last shown (with its filters), so Back from a task returns to the same list. */
let lastListUrl = '/tasks';

/** Tasks in parent order: a subtask is indented under its parent when both are in the same group. */
function nest(tasks: TaskSummary[]): { t: TaskSummary; depth: number }[] {
  const byId = new Map(tasks.map((t) => [t.id, t]));
  const children = new Map<string, TaskSummary[]>();
  const roots: TaskSummary[] = [];
  for (const t of tasks) {
    if (t.parent_id && byId.has(t.parent_id)) children.set(t.parent_id, [...(children.get(t.parent_id) ?? []), t]);
    else roots.push(t);
  }
  const rows: { t: TaskSummary; depth: number }[] = [];
  const seen = new Set<string>();
  const walk = (t: TaskSummary, depth: number) => {
    if (seen.has(t.id)) return;
    seen.add(t.id);
    rows.push({ t, depth });
    for (const c of children.get(t.id) ?? []) walk(c, depth + 1);
  };
  for (const r of roots) walk(r, 0);
  // A cycle of parents has no root; its tasks are still listed.
  for (const t of tasks) walk(t, 0);
  return rows;
}

/**
 * Tasks (spec 3.5): one list grouped under status headings, with plain filters. There are no views to
 * switch: filters change what is listed, never the layout. "Open" (not done, not cancelled) is the default.
 */
export function TasksScreen() {
  const [f, setFilters] = useState<Filters>(() => filtersFrom(location.search));
  lastListUrl = filtersUrl(f);
  const choices = useChoices();
  const totals = useData(() => api<{ statuses: Record<string, number> }>('/overview'));
  const tree = useData(() => {
    const p = new URLSearchParams();
    if (f.project) p.set('project', f.project);
    if (f.role) p.set('role', f.role);
    if (f.agent) p.set('agent', f.agent);
    if (f.from) p.set('from', f.from);
    for (const s of f.status === 'open' ? OPEN_STATUSES : f.status === 'all' ? [] : [f.status]) p.append('status', s);
    if (f.archived) p.set('archived', '1');
    return api<Tree>(`/tasks?${p}`);
  }, [f.project, f.role, f.agent, f.from, f.status, f.archived]);

  useLiveRefresh(() => { void tree.reload(); void totals.reload(); });

  const update = (change: Partial<Filters>) => {
    const next = { ...f, ...change };
    setFilters(next);
    lastListUrl = filtersUrl(next);
    replaceUrl(lastListUrl);
  };
  // A chip's ✕ and "Clear filters" remove the button that was pressed. Focus then moves to the chip that took
  // its place (or the one before it), else to the Filters button, or the first filter where that button is hidden.
  // A layout effect, so it runs in the commit of the render that removed the chip (#481). A plain effect waits
  // for the next frame, and Preact flushes a still-pending one before the component's next render: when a chip
  // was pressed while an earlier render's effect was pending (a list load had just finished), that effect ran
  // first against the old chips, focused the pressed chip and cleared `refocus`; the render then removed that
  // chip and focus fell to the page.
  const refocus = useRef<number | 'filters' | null>(null);
  const chipList = useRef<HTMLUListElement>(null);
  useLayoutEffect(() => {
    const want = refocus.current;
    if (want === null) return;
    refocus.current = null;
    const shown = (el: HTMLElement | null | undefined): el is HTMLElement => !!el && el.getClientRects().length > 0;
    const chipButtons = [...(chipList.current?.querySelectorAll<HTMLElement>('button') ?? [])];
    const chip = typeof want === 'number' ? chipButtons[Math.min(want, chipButtons.length - 1)] : undefined;
    const bar = document.querySelector('[aria-label="Task filters"]')?.closest('.ui-filter-bar');
    const toggle = bar?.querySelector<HTMLElement>('.ui-filter-toggle');
    const first = bar?.querySelector<HTMLElement>('.ui-filter-controls select, .ui-filter-controls input');
    // With the phone sheet open, "Clear filters" sits inside it: focus stays in the sheet, not on the button behind it (#473).
    const sheetOpen = bar?.classList.contains('open') ?? false;
    [chip, ...(sheetOpen ? [first, toggle] : [toggle, first])].find(shown)?.focus();
  });
  const clear = () => {
    refocus.current = 'filters';
    update(DEFAULT_FILTERS);
  };
  const active = activeFilterCount({ ...f }, { status: DEFAULT_FILTERS.status });
  // Counts beside the statuses are workspace totals, so they show only while no other filter narrows the list.
  const countSuffix = (statuses: string[]) => {
    const counts = totals.data?.statuses;
    if (!counts || f.archived || f.role || f.project || f.agent || f.from) return '';
    return ` (${statuses.reduce((sum, item) => sum + (counts[item] ?? 0), 0)})`;
  };
  const statusWords: Record<string, string> = { open: 'Open', all: 'All statuses' };
  const statusCount = (s: string) => countSuffix(s === 'open' ? OPEN_STATUSES : s === 'all' ? STATUSES : [s]);

  const groups = useMemo(() => {
    const d = tree.data;
    if (!d) return null;
    const deps = new Map<string, Dep[]>();
    for (const x of d.dependencies) deps.set(x.task_id, [...(deps.get(x.task_id) ?? []), { title: x.depends_on_title, status: x.depends_on_status }]);
    const byStatus = new Map<string, TaskSummary[]>();
    for (const t of d.tasks) byStatus.set(t.status, [...(byStatus.get(t.status) ?? []), t]);
    const order = [...GROUP_ORDER, ...[...byStatus.keys()].filter((s) => !GROUP_ORDER.includes(s))];
    return {
      deps,
      list: order.filter((s) => byStatus.has(s)).map((status) => ({ status, rows: nest(byStatus.get(status)!) })),
      issues: d.issues,
    };
  }, [tree.data]);

  const projects = choices.data?.projects ?? [];
  const roles = choices.data?.roles ?? [];
  const archivedRoles = tree.data?.filter_options?.archived_roles ?? [];
  const assignedAgents = tree.data?.filter_options?.agents ?? [];
  const creators = tree.data?.filter_options?.creators ?? [];
  const agentNames = new Map([...(choices.data?.agents ?? []), ...assignedAgents].map((a) => [a.slug, a.name]));
  const creatorNames = new Map([...agentNames, ...creators.map((c) => [c.slug, c.name] as const)]);
  const projectNames = new Map(projects.map((p) => [p.slug, p.name]));
  const nameOf = (list: Named[], slug: string) => list.find((x) => x.slug === slug)?.name ?? slug;
  const createTask = () => navigate(`/tasks/new${f.project && f.project !== '-' ? `?project=${enc(f.project)}` : ''}`);

  // What the phone shows under the header for each filter that is set, with a way to remove it (spec 3.5).
  const chips: { text: string; reset: Partial<Filters> }[] = [];
  if (f.status !== 'open') chips.push({ text: `Status: ${statusWords[f.status] ?? taskStatusWord(f.status)}`, reset: { status: 'open' } });
  if (f.project) chips.push({ text: `Project: ${f.project === '-' ? 'No project' : nameOf(projects, f.project)}`, reset: { project: '' } });
  if (f.agent) chips.push({ text: `Assigned to: ${f.agent === '-' ? 'No agent' : agentNames.get(f.agent) ?? f.agent}`, reset: { agent: '' } });
  if (f.role) chips.push({ text: `Role: ${f.role === '-' ? 'No role' : nameOf([...roles, ...archivedRoles], f.role)}`, reset: { role: '' } });
  if (f.from) {
    const who = f.from === 'me' ? 'You' : f.from === 'agents' ? 'Any agent' : creatorNames.get(f.from) ?? f.from;
    chips.push({ text: `Created by: ${who}`, reset: { from: '' } });
  }
  if (f.archived) chips.push({ text: 'Show archived', reset: { archived: false } });

  const unfiltered = active === 0 && !!totals.data && STATUSES.every((s) => !(totals.data!.statuses[s] ?? 0));
  const select = (key: keyof Omit<Filters, 'archived'>) => (e: Event) => update({ [key]: (e.currentTarget as HTMLSelectElement).value });

  return (
    <Page title="Tasks" header="tasks" actions={<Button kind="primary" class="task-new-desktop-only" onClick={createTask}>New task</Button>}>
      <FilterBar label="Task filters" active={active}>
        <select aria-label="Status" value={f.status} onChange={select('status')}>
          {STATUS_CHOICES.map((s) => (
            <option key={s} value={s}>{statusWords[s] ?? taskStatusWord(s)}{statusCount(s)}</option>
          ))}
        </select>
        <select aria-label="Project" value={f.project} onChange={select('project')}>
          <option value="">All projects</option>
          {/* Personal projects are not listed on Tasks (#442); one named in the address stays selectable. */}
          {projects.filter((p) => p.kind !== 'personal' || p.slug === f.project).map((p) => <option key={p.slug} value={p.slug}>{p.name}</option>)}
          <option value="-">No project</option>
        </select>
        <select aria-label="Assigned to" value={f.agent} onChange={select('agent')}>
          <option value="">Anyone</option>
          {assignedAgents.map((a) => <option key={a.slug} value={a.slug}>{a.name}</option>)}
          <option value="-">No agent</option>
        </select>
        <select aria-label="Role" value={f.role} onChange={select('role')}>
          <option value="">Any role</option>
          {roles.map((r) => <option key={r.slug} value={r.slug}>{r.name}</option>)}
          <option value="-">No role</option>
          {archivedRoles.length > 0 && <optgroup label="Archived">
            {archivedRoles.map((r) => <option key={r.slug} value={r.slug}>{r.name} (archived)</option>)}
          </optgroup>}
        </select>
        <select aria-label="Created by" value={f.from} onChange={select('from')}>
          <option value="">Anyone</option>
          <option value="me">You</option>
          <option value="agents">Any agent</option>
          {creators.map((c) => <option key={c.slug} value={c.slug}>{c.name}</option>)}
        </select>
        <label class="check">
          <input type="checkbox" checked={f.archived} onChange={(e) => update({ archived: e.currentTarget.checked })} />
          Show archived
        </label>
        {active > 0 && <button type="button" class="linkish task-clear-filters" onClick={clear}>Clear filters</button>}
      </FilterBar>
      {chips.length > 0 && (
        <ul ref={chipList} class="task-filter-chips" aria-label="Active filters">
          {chips.map((c, i) => (
            <li key={c.text}>
              <button type="button" aria-label={`Remove filter ${c.text}`} onClick={() => { refocus.current = i; update(c.reset); }}>
                {c.text} <span aria-hidden="true">✕</span>
              </button>
            </li>
          ))}
        </ul>
      )}
      <Loading error={tree.error} loading={tree.loading && !tree.data}>
        {groups && (
          <>
            {tree.data?.truncated && <Alert kind="warn">Showing the first 2,000 matching tasks. Narrow the filters to see omitted tasks.</Alert>}
            {groups.list.length ? (
              <div class="task-groups">
                {groups.list.map(({ status, rows }) => (
                  <Section key={status} id={`status-${status}`} title={taskStatusWord(status)} count={rows.length} class={`task-group state-${status}`}>
                    <ul class="ui-list">
                      {rows.map(({ t, depth }) => (
                        <TaskRow key={t.id} t={t} depth={depth} deps={groups.deps}
                          agentName={t.for_agent ? agentNames.get(t.for_agent) : undefined}
                          creatorName={t.from_agent ? creatorNames.get(t.from_agent) : undefined}
                          claimedName={t.claimed_agent ? creatorNames.get(t.claimed_agent) : undefined}
                          projectName={t.project ? projectNames.get(t.project) : undefined} />
                      ))}
                    </ul>
                  </Section>
                ))}
              </div>
            ) : (
              <div class="task-empty">
                <Empty>{unfiltered ? EMPTY_UNFILTERED : EMPTY_FILTERED}</Empty>
                {unfiltered
                  ? <Button kind="primary" onClick={createTask}>New task</Button>
                  : active > 0 && <Button onClick={clear}>Clear filters</Button>}
              </div>
            )}
            {groups.issues.length > 0 && (
              <>
                <h2>GitHub issues</h2>
                <p class="muted small">Read-only mirror. The role is the only thing you set here.</p>
                <ul class="tasks">
                  {groups.issues.map((i) => (
                    <IssueRow key={i.id} i={i} roles={roles} onChange={tree.reload} />
                  ))}
                </ul>
              </>
            )}
          </>
        )}
      </Loading>
    </Page>
  );
}


type TaskRelation = { id: string; title: string; status: string };
/** A document handed over with a task: attached to it, or named by id in its text (decision 0014). */
type TaskDocument = { id: string; title: string; archived: boolean; attached: boolean };

interface TaskFull extends TaskSummary {
  /** The request between agents this task is (#444), or null when it is not one. Owner API only. */
  request?: AgentRequest | null;
  description: string;
  result: string;
  blocking_reason: string;
  files?: FileLink[];
  documents?: TaskDocument[];
  claimed_by: { role?: string | null; connection?: string | null; agent?: string | null } | null;
  created_by: 'owner' | { role?: string | null } | null;
  parent_task?: { id: string; title: string } | null;
  depends_on: TaskRelation[] | string[];
  dependents?: TaskRelation[];
  subtasks: TaskRelation[];
  more_dependencies?: number;
  more_dependents?: number;
  more_subtasks?: number;
  created_at: string;
  comments: TaskComment[];
  comments_total: number;
  comments_cursor: string | null;
  /** Why the task is in Inbox "Needs you", or null (#446). */
  needs_you?: 'task_for_you' | 'reply' | null;
  owner_review?: boolean;
}

interface TaskComment {
  id: string;
  body: string;
  actor_kind: string;
  kind?: 'comment' | 'progress' | 'question' | 'handoff';
  recipient?: 'owner' | 'requester' | 'assignee' | null;
  connection_name: string | null;
  claimed_role: string | null;
  agent?: string | null;
  files?: FileLink[];
  created_at: string;
}

/**
 * A task (spec 3.6): one page, no tabs. The header names it; facts with an inline status; description,
 * checklist, dependencies and result; then the conversation with its composer at the end. Edit opens the
 * form as a section of the same page, above the conversation.
 */
export function TaskScreen({ id }: { id: string }) {
  const isNew = id === 'new';
  const q = new URLSearchParams(location.search);
  const task = useData(() => (isNew ? Promise.resolve(null) : api<TaskFull>(`/entity/task/${enc(id)}`)), [id]);
  const choices = useChoices();
  const t = task.data;
  const [editing, setEditing] = useState(isNew || q.has('edit'));
  // Inline facts keep their own draft revision across live updates; full forms remain paused.
  useLiveRefresh(() => void task.reload(), !isNew && !editing && !task.loading);
  // "Edit" and "Change dependencies" disappear when the form opens, so focus moves into the form (Title or Depends on).
  const focusOnOpen = useRef<FormFocus | null>(null);
  const edit = (field: FormFocus) => {
    focusOnOpen.current = field;
    setEditing(true);
  };
  const takeFocus = () => {
    const field = focusOnOpen.current;
    focusOnOpen.current = null;
    return field;
  };
  // The form's parent and dependency pickers need the task list; load it only while the form is open.
  const all = useData(() => (isNew || editing ? api<Tree>('/tasks?archived=0') : Promise.resolve(undefined)), [isNew, editing]);
  // The documents picker, likewise only while the form is open.
  const docs = useData(() => (isNew || editing ? api<{ items: { id: string; title: string }[] }>('/documents?type=documents') : Promise.resolve(undefined)), [isNew, editing]);
  const agents = choices.data?.agents ?? [];
  const stopEditing = () => {
    setEditing(false);
    if (new URLSearchParams(location.search).has('edit')) replaceUrl(`/tasks/${enc(id)}${location.hash}`);
  };
  const form = (isNew || (t && editing)) && (
    <TaskForm
      key={t?.rev ?? 'new'}
      task={t ?? undefined}
      defaults={{ project: q.get('project') ?? '', parent_id: q.get('parent') ?? '', role: q.get('role') ?? '', for_agent: q.get('agent') ?? '' }}
      roles={choices.data?.roles ?? []}
      projects={choices.data?.projects ?? []}
      agents={agents}
      others={(all.data?.tasks ?? []).filter((x) => x.id !== id)}
      documents={(docs.data?.items ?? []).map((d) => ({ id: d.id, title: d.title }))}
      onSaved={(saved) => {
        if (isNew) return navigate(`/tasks/${enc(saved.id)}`, true);
        stopEditing();
        void task.reload();
      }}
      // Cancel returns where New task was pressed (Tasks, a project, Personal), else to the list.
      onCancel={isNew ? () => navigate(cameFrom().from ?? lastListUrl) : stopEditing}
      takeFocus={takeFocus}
    />
  );
  return (
    <Page title={isNew ? 'New task' : (t?.title ?? 'Task')} back={lastListUrl}
      actions={t && !editing ? <div class="task-detail-actions">
        <Button onClick={() => edit('title')}>Edit</Button>
        <TaskMenu task={t} onChange={task.reload} />
      </div> : undefined}>
      {isNew ? form : (
        <Loading error={t ? null : task.error} loading={task.loading}>
          {t && task.error && <Alert kind="warn">Couldn't refresh the task. Showing the last loaded version.</Alert>}
          {t && <TaskPage task={t} agents={agents} form={editing ? form : null} onEdit={() => edit('depends_on')} onChange={task.reload}
            projectName={choices.data?.projects.find((p) => p.slug === t.project)?.name} />}
        </Loading>
      )}
    </Page>
  );
}

/** The "⋯" menu of a task: Archive task (or Restore and Delete permanently), Version history and Activity. */
function TaskMenu({ task, onChange }: { task: TaskFull; onChange: () => void }) {
  const [open, setOpen] = useState(false);
  const toggle = useRef<HTMLButtonElement>(null);
  const menu = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!open) return;
    menu.current?.querySelector<HTMLElement>('a, button')?.focus();
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== 'Escape') return;
      setOpen(false);
      toggle.current?.focus();
    };
    const onClick = (e: MouseEvent) => {
      const target = e.target as Node;
      if (!menu.current?.contains(target) && !toggle.current?.contains(target)) setOpen(false);
    };
    document.addEventListener('keydown', onKey);
    document.addEventListener('click', onClick);
    return () => {
      document.removeEventListener('keydown', onKey);
      document.removeEventListener('click', onClick);
    };
  }, [open]);
  return (
    <div class="task-menu">
      <button ref={toggle} type="button" class="btn btn-default task-menu-toggle" aria-label="More actions" aria-expanded={open}
        aria-controls="task-menu" onClick={() => setOpen(!open)}>
        <span aria-hidden="true">⋯</span>
      </button>
      <div ref={menu} id="task-menu" class="task-menu-items" hidden={!open}>
        <ArchiveControls type="task" id={task.id} archived={task.archived} named onDone={() => { setOpen(false); onChange(); }}
          onDeleted={() => navigate(lastListUrl)} />
        <a class="btn btn-quiet" href={`/history/task/${enc(task.id)}`}>Version history</a>
        {/* The task's own activity (comments, claims, status changes), as the old History tab showed. */}
        <a class="btn btn-quiet" href={`/activity?entity_type=task&entity_id=${enc(task.id)}`}>Activity</a>
      </div>
    </div>
  );
}

/** What an empty "For agent" means for the chosen role (#181): its only agent, none, or a choice still to make. */
function noAgentLabel(roleAgents: number): string {
  if (roleAgents >= 2) return 'choose an agent';
  if (roleAgents === 1) return "the role's only agent";
  return 'no agent';
}

type FormFocus = 'title' | 'depends_on';

function TaskForm({
  task,
  defaults,
  roles,
  projects,
  agents,
  others,
  documents,
  onSaved,
  onCancel,
  takeFocus,
}: {
  task?: TaskFull;
  /** A new task's prefilled fields, from the address (`?project=`, `?parent=`, `?role=`, `?agent=`). */
  defaults: { project: string; parent_id: string; role?: string; for_agent?: string };
  roles: { slug: string; name: string }[];
  projects: { slug: string; name: string }[];
  agents: AgentChoice[];
  others: TaskSummary[];
  /** Live documents the owner can attach. */
  documents: { id: string; title: string }[];
  onSaved: (t: { id: string }) => void;
  onCancel: () => void;
  /** The field to focus when the form opens from a button that the form replaces; asked once. */
  takeFocus?: () => FormFocus | null;
}) {
  const titleField = useRef<HTMLInputElement>(null);
  const dependsField = useRef<HTMLSelectElement>(null);
  useEffect(() => {
    const want = takeFocus?.();
    (want === 'depends_on' ? dependsField : want === 'title' ? titleField : null)?.current?.focus();
  }, []);
  const depIds = (task?.depends_on ?? []).map((d) => (typeof d === 'string' ? d : d.id));
  const [f, setF] = useState({
    title: task?.title ?? '',
    description: task?.description ?? '',
    status: task?.status ?? 'open',
    priority: task?.priority ?? 'normal',
    role: task?.role ?? defaults.role ?? '',
    for_agent: task?.for_agent ?? defaults.for_agent ?? '',
    reviewer: task?.reviewer ?? '',
    for_owner: task?.for_owner ?? false,
    project: task?.project ?? defaults.project,
    parent_id: task?.parent_id ?? defaults.parent_id,
    due_date: task?.due_date ?? '',
    result: task?.result ?? '',
    blocking_reason: task?.blocking_reason ?? '',
    depends_on: depIds,
    documents: (task?.documents ?? []).filter((d) => d.attached).map((d) => d.id),
  });
  // Attached documents stay choosable while the list loads and when archived since, so saving the form does not drop them.
  // The selects below take their selection from each option's `selected`: a `value` on a multiple select would clear it.
  const docChoices = [
    ...documents,
    ...(task?.documents ?? []).filter((d) => d.attached && !documents.some((o) => o.id === d.id)).map((d) => ({ id: d.id, title: d.archived ? `${d.title} (archived)` : d.title })),
  ];
  const act = useAction();
  const set = (k: keyof typeof f) => (e: Event) => setF({ ...f, [k]: (e.target as HTMLInputElement).value });
  const save = (e: Event) => {
    e.preventDefault();
    void act.run(async () => {
      const saved = await post<{ id: string }>('/tasks', {
        ...(task ? { id: task.id, rev: task.rev } : {}),
        title: f.title,
        description: f.description,
        status: f.status,
        priority: f.priority,
        role: f.role || null,
        for_agent: f.for_agent || null,
        reviewer: f.reviewer || null,
        for_owner: f.for_owner,
        project: f.project || null,
        parent_id: f.parent_id || null,
        due_date: f.due_date || null,
        result: f.result,
        blocking_reason: f.blocking_reason,
        depends_on: f.depends_on,
        documents: f.documents,
      });
      onSaved(saved);
    });
  };
  return (
    <form class="stack" onSubmit={save}>
      <Field label="Title">
        <input ref={titleField} value={f.title} onInput={set('title')} required maxLength={300} />
      </Field>
      <Field label="Description">
        <textarea value={f.description} onInput={set('description')} rows={5} />
      </Field>
      <div class="grid2">
        <Field label="Status">
          <select value={f.status} onChange={set('status')}>
            {STATUSES.map((s) => (
              <option key={s} value={s}>
                {taskStatusWord(s)}
              </option>
            ))}
          </select>
        </Field>
        <Field label="Priority">
          <select value={f.priority} onChange={set('priority')}>
            {PRIORITIES.map((s) => (
              <option key={s} value={s}>
                {s}
              </option>
            ))}
          </select>
        </Field>
        <Field label="Role">
          <select value={f.role} onChange={set('role')}>
            <option value="">no role</option>
            {roles.map((r) => (
              <option key={r.slug} value={r.slug}>
                {r.name}
              </option>
            ))}
          </select>
        </Field>
        {(agents.length > 0 || f.for_agent) && (
          <Field label="For agent" hint="Choose any agent. If you leave this empty, work-type defaults apply when available.">
            <select value={f.for_agent} onChange={set('for_agent')}>
              <option value="">{noAgentLabel(agents.filter((a) => f.role && a.roles.includes(f.role)).length)}</option>
              {f.role && <option value="*">any agent with the role</option>}
              {agents
                .map((a) => (
                  <option key={a.slug} value={a.slug}>
                    {a.name} · {a.platform}
                  </option>
                ))}
            </select>
          </Field>
        )}
        <Field label="Project">
          <select value={f.project} onChange={set('project')}>
            <option value="">no project</option>
            {projects.map((p) => (
              <option key={p.slug} value={p.slug}>
                {p.name}
              </option>
            ))}
          </select>
        </Field>
        <Field label="Reviewer">
          <select value={f.reviewer} onChange={set('reviewer')}>
            <option value="">no reviewer</option>
            {roles.map((r) => (
              <option key={r.slug} value={r.slug}>
                {r.name}
              </option>
            ))}
          </select>
        </Field>
        <Field label="Due date">
          <input type="date" value={f.due_date} onInput={set('due_date')} />
        </Field>
        <Field label="Parent task">
          <select value={f.parent_id} onChange={set('parent_id')}>
            <option value="">none</option>
            {others.map((o) => (
              <option key={o.id} value={o.id}>
                {o.title}
              </option>
            ))}
          </select>
        </Field>
      </div>
      <label class="check">
        <input type="checkbox" checked={f.for_owner} onChange={(e) => setF({ ...f, for_owner: (e.target as HTMLInputElement).checked })} />
        {' '}For me (shows in your Inbox)
      </label>
      {f.status === 'blocked' && (
        <Field label="Why it is blocked">
          <input value={f.blocking_reason} onInput={set('blocking_reason')} />
        </Field>
      )}
      <Field label="Depends on" hint="Tasks that must be finished first.">
        <select
          ref={dependsField}
          multiple
          size={Math.min(6, Math.max(3, others.length))}
          onChange={(e) => setF({ ...f, depends_on: [...(e.target as HTMLSelectElement).selectedOptions].map((o) => o.value) })}
        >
          {others.map((o) => (
            <option key={o.id} value={o.id} selected={f.depends_on.includes(o.id)}>
              {o.title}
            </option>
          ))}
        </select>
      </Field>
      {(docChoices.length > 0 || f.documents.length > 0) && (
        <Field label="Documents" hint="The agent gets these with the task and in its instructions.">
          <select
            multiple
            size={Math.min(6, Math.max(3, docChoices.length))}
            onChange={(e) => setF({ ...f, documents: [...(e.target as HTMLSelectElement).selectedOptions].map((o) => o.value) })}
          >
            {docChoices.map((o) => (
              <option key={o.id} value={o.id} selected={f.documents.includes(o.id)}>
                {o.title}
              </option>
            ))}
          </select>
        </Field>
      )}
      {(task || f.status === 'done') && (
        <Field label="Result" hint={f.status === 'done' ? 'Required for Done: what came of the task.' : undefined}>
          <textarea value={f.result} onInput={set('result')} rows={3} required={f.status === 'done'} />
        </Field>
      )}
      {act.error && <Alert>{act.error}</Alert>}
      <div class="row">
        <Button kind="primary" type="submit" busy={act.busy}>
          {task ? 'Save' : 'Create task'}
        </Button>
        <Button kind="quiet" onClick={onCancel} disabled={act.busy}>
          Cancel
        </Button>
      </div>
    </form>
  );
}


function TaskRelations({ labelText, tasks, more }: { labelText: string; tasks: TaskRelation[]; more?: number }) {
  return (
    <div class="task-relations">
      <h3>{labelText}</h3>
      {tasks.length || more ? (
        <ul>
          {tasks.map((item) => (
            <li key={item.id}>
              <a href={`/tasks/${enc(item.id)}`}>{item.title}</a> <TaskStatusPill status={item.status} />
            </li>
          ))}
          {!!more && <li class="muted small">{more} more</li>}
        </ul>
      ) : <p class="muted small">None</p>}
    </div>
  );
}

/** One fact; `more` facts fold behind "More details" on a phone (spec 3.6). */
function TaskFact({ label: title, more = false, children }: { label: string; more?: boolean; children: ComponentChildren }) {
  return <div class={more ? 'task-fact-more' : undefined}>
    <dt>{title}</dt>
    <dd>{children}</dd>
  </div>;
}

/** Done needs a result (the server refuses Done without one), so the status control asks for it first. */
export function doneNeedsResult(next: string, task: { status: string; result?: string | null }): boolean {
  return next === 'done' && task.status !== 'done' && !(task.result ?? '').trim();
}

/**
 * The status, changed in place: it saves on change with the same revision-checked owner write as the form,
 * and asks why first when Blocked is picked, and what came of the task when Done is picked without a result.
 */
function StatusFact({ task, onSaved }: { task: TaskFull; onSaved: () => Promise<boolean> }) {
  // The revision belongs to the user's choice, not to a later live refresh. Keep the component
  // mounted so the pending input and any rejected-write message survive incoming task updates.
  const [draft, setDraft] = useState<{ status: string; rev: number; why: boolean; outcome: boolean } | null>(null);
  const status = draft?.status ?? task.status;
  const [why, setWhy] = useState('');
  const [outcome, setOutcome] = useState('');
  const act = useAction();
  const asking = draft?.why ?? false;
  const askingResult = draft?.outcome ?? false;
  const reason = useRef<HTMLInputElement>(null);
  const resultField = useRef<HTMLTextAreaElement>(null);
  useEffect(() => {
    if (asking) reason.current?.focus();
    if (askingResult) resultField.current?.focus();
  }, [asking, askingResult]);
  const save = (next: string, rev: number, blockingReason?: string, result?: string) =>
    void act.run(async () => {
      await post('/tasks', { id: task.id, rev, status: next, ...(blockingReason ? { blocking_reason: blockingReason } : {}), ...(result ? { result } : {}) });
      inboxChanged();
      await onSaved();
      return true;
    }).then(() => {
      setDraft(null);
      setWhy('');
      setOutcome('');
    });
  return (
    <div class="task-status-edit">
      <select aria-label="Status" value={status} disabled={act.busy || task.archived} onChange={(e) => {
        const next = e.currentTarget.value;
        act.setError(null);
        setWhy('');
        setOutcome('');
        if (next === task.status) { setDraft(null); return; }
        const choice = { status: next, rev: task.rev, why: next === 'blocked', outcome: doneNeedsResult(next, task) };
        setDraft(choice);
        if (!choice.why && !choice.outcome) save(next, choice.rev);
      }}>
        {STATUSES.map((s) => <option key={s} value={s}>{taskStatusWord(s)}</option>)}
      </select>
      {asking && (
        <form class="task-status-why" onSubmit={(e) => { e.preventDefault(); if (draft && why.trim()) save('blocked', draft.rev, why.trim()); }}>
          <Field label="Why is it blocked?">
            <input ref={reason} value={why} onInput={(e) => setWhy(e.currentTarget.value)} maxLength={1000} required />
          </Field>
          <div class="row wrap">
            <Button kind="primary" type="submit" busy={act.busy} disabled={!why.trim()}>Save</Button>
            <Button kind="quiet" disabled={act.busy} onClick={() => { setDraft(null); setWhy(''); }}>Cancel</Button>
          </div>
        </form>
      )}
      {askingResult && (
        <form class="task-status-why" onSubmit={(e) => { e.preventDefault(); if (draft && outcome.trim()) save('done', draft.rev, undefined, outcome.trim()); }}>
          <Field label="What came of it?" hint="A done task says its result.">
            <textarea ref={resultField} value={outcome} onInput={(e) => setOutcome(e.currentTarget.value)} rows={3} required />
          </Field>
          <div class="row wrap">
            <Button kind="primary" type="submit" busy={act.busy} disabled={!outcome.trim()}>Save</Button>
            <Button kind="quiet" disabled={act.busy} onClick={() => { setDraft(null); setOutcome(''); }}>Cancel</Button>
          </div>
        </form>
      )}
      {act.error && <><Alert>{act.error}</Alert><Button onClick={() => void onSaved().then((ok) => { if (ok) act.setError(null); })}>Refresh task</Button></>}
    </div>
  );
}

/**
 * A fact the owner changes on the spot (#505): Priority and Assigned to save as soon as the owner picks a value,
 * as Status does, so reassigning or reprioritising takes one tap and no Edit form.
 */
function InlineSelect({ task, field, label: text, value, options, onSaved, readOnly }: {
  task: TaskFull;
  field: 'priority' | 'for_agent';
  label: string;
  value: string;
  options: { value: string; label: string }[];
  onSaved: () => Promise<boolean>;
  /** Keep the editor state mounted if a live update leaves no legal alternative. */
  readOnly?: ComponentChildren;
}) {
  const [pending, setPending] = useState<string | null>(null);
  const picked = pending ?? value;
  const act = useAction();
  return (
    <div class="task-status-edit">
      {readOnly ?? <select aria-label={text} value={picked} disabled={act.busy || task.archived} onChange={(e) => {
        const next = e.currentTarget.value;
        setPending(next);
        act.setError(null);
        void act.run(async () => {
          await post('/tasks', { id: task.id, rev: task.rev, [field]: next || null });
          inboxChanged();
          await onSaved();
          return true;
        }).then(() => setPending(null));
      }}>
        {options.map((o) => <option key={o.value} value={o.value}>{o.label}</option>)}
      </select>}
      {act.error && <><Alert>{act.error}</Alert><Button onClick={() => void onSaved().then((ok) => { if (ok) act.setError(null); })}>Refresh task</Button></>}
    </div>
  );
}

function TaskPage({ task: t, agents, projectName, form, onEdit, onChange }: {
  task: TaskFull; agents: AgentChoice[]; projectName?: string; form: ComponentChildren; onEdit: () => void; onChange: () => Promise<boolean>;
}) {
  const [moreFacts, setMoreFacts] = useState(false);
  const deps = t.depends_on.filter((d): d is TaskRelation => typeof d !== 'string');
  const agentName = (slug: string) => agents.find((a) => a.slug === slug)?.name ?? slug;
  // Any directly addressed task may go to any active agent, even without a work type (decision 0014).
  // Work-type membership controls only the automatic routing of unaddressed tasks.
  const agentOptions = agents.map((a) => ({ value: a.slug, label: `${a.name} · ${a.platform}` }));
  const currentOption = t.for_agent && !agentOptions.some((a) => a.value === t.for_agent) ? [{ value: t.for_agent, label: `${agentName(t.for_agent)} (unavailable)` }] : [];
  const assignees = [...(!t.role || !t.for_agent ? [{ value: '', label: 'No agent' }] : []), ...currentOption, ...agentOptions];
  const canReassign = agentOptions.length > 0 && assignees.length > 1;
  const claimant = t.claimed_by;
  const claimantName = [claimant?.agent ? agentName(claimant.agent) : null, claimant?.connection].filter(Boolean).join(' · ');
  const authorRole = t.created_by && t.created_by !== 'owner' ? t.created_by.role : null;
  const project = t.project && <a href={`/projects/${enc(t.project)}`}>{projectName ?? t.project}</a>;
  const checklistCount = t.subtasks.length + (t.more_subtasks ?? 0);
  const loud = t.priority === 'high' || t.priority === 'urgent';
  const addSubtask = `/tasks/new?parent=${enc(t.id)}${t.project ? `&project=${enc(t.project)}` : ''}`;
  // The old Checklist tab opens this page at #checklist.
  useEffect(() => {
    const open = () => {
      if (location.hash === '#checklist') document.getElementById('checklist')?.scrollIntoView({ block: 'start' });
    };
    open();
    addEventListener('hashchange', open);
    return () => removeEventListener('hashchange', open);
  }, []);
  return <div class="task-detail">
    <div class="task-detail-summary">
      {t.short_id && <strong>{t.short_id}</strong>}
      <TaskStatusPill status={t.status} />
      {loud && <TaskPriority level={t.priority} />}
      {t.for_owner && <Badge tone="accent">For you</Badge>}
      {t.archived && <Badge>Archived</Badge>}
      <code class="muted small">{t.id}</code>
    </div>
    {t.owner_review && !form && <Alert kind="info">Ready for your review. Read the result and conversation, then use Status to complete the task or return it to work.</Alert>}
    {t.parent_task && <p class="small task-parent">Subtask of <a href={`/tasks/${enc(t.parent_task.id)}`}>{t.parent_task.title}</a></p>}
    <div class={`task-page${form ? ' is-editing' : ''}${t.request && !form ? ' has-request' : ''}`}>
      {/* Spec 3.6: the request banner comes first, above the facts on a phone and over the left column on a computer. */}
      {t.request && !form && (
        <p class={`task-request task-request-${t.request.state}`} role="note">{requestBannerText(t.request)}</p>
      )}
      {!form && (
        <aside class="card task-facts" aria-label="Facts">
          <dl class={`task-detail-facts${moreFacts ? ' show-more' : ''}`} id="task-facts">
            <TaskFact key="status" label="Status"><StatusFact key={t.id} task={t} onSaved={onChange} /></TaskFact>
            <TaskFact label="Project">{project || <span class="muted">No project</span>}</TaskFact>
            {t.role && <TaskFact label="Role" more><a href={`/roles/${enc(t.role)}`}>@{t.role}</a></TaskFact>}
            <TaskFact key="assignee" label="Assigned to">
              <InlineSelect key={`${t.id}:agent`} task={t} field="for_agent" label="Assigned to" value={t.for_agent ?? ''}
                options={assignees} onSaved={onChange} readOnly={canReassign ? undefined : t.for_agent
                  ? <a href={`/agents/${enc(t.for_agent)}`}>{agentName(t.for_agent)}</a> : <span class="muted">No agent</span>} />
              {t.for_agent && canReassign && <a class="small task-agent-link" href={`/agents/${enc(t.for_agent)}`}>Open {agentName(t.for_agent)}</a>}
            </TaskFact>
            {t.reviewer && <TaskFact label="Reviewer" more><a href={`/roles/${enc(t.reviewer)}`}>@{t.reviewer}</a></TaskFact>}
            <TaskFact label="Created by" more>
              {t.created_by === 'owner' ? 'You'
                : t.from_agent ? <><a href={`/agents/${enc(t.from_agent)}`}>{agentName(t.from_agent)}</a>{authorRole ? ` as @${authorRole}` : ''}</>
                : authorRole ? `@${authorRole}` : 'An agent'}
            </TaskFact>
            {claimant && (claimantName || claimant.role) && <TaskFact label="Picked up by" more>
              {claimantName}{claimant.role ? `${claimantName ? ' as ' : ''}@${claimant.role}` : ''}
            </TaskFact>}
            <TaskFact key="priority" label="Priority">
              <InlineSelect key={`${t.id}:priority`} task={t} field="priority" label="Priority" value={t.priority}
                options={PRIORITIES.map((p) => ({ value: p, label: label(p).replace(/^./, (c) => c.toUpperCase()) }))} onSaved={onChange} />
            </TaskFact>
            {t.due_date && <TaskFact label="Due" more><time dateTime={t.due_date}>{dueWords(t.due_date)}</time></TaskFact>}
            <TaskFact label="Created" more><Time at={t.created_at} /></TaskFact>
            <TaskFact label="Updated" more><Time at={t.updated_at} /></TaskFact>
          </dl>
          <button type="button" class="linkish task-more-facts" aria-expanded={moreFacts} aria-controls="task-facts"
            onClick={() => setMoreFacts(!moreFacts)}>
            {moreFacts ? 'Fewer details' : 'More details'}
          </button>
        </aside>
      )}
      <div class="task-main">
        {form ? <Section title="Edit task">{form}</Section> : <>
          {t.status === 'blocked' && t.blocking_reason && <Alert kind="warn">Blocked: {t.blocking_reason}</Alert>}
          <Section title="Description">
            {t.description ? <Markdown text={t.description} /> : <Empty>No description.</Empty>}
          </Section>
          {t.owner_review && t.result && <Section title="Result"><Markdown text={t.result} /></Section>}
          {/* The conversation comes right after the description, so the owner reads and answers before the checklist (#505). */}
          <TaskComments key={t.id} task={t} agents={agents} onChange={onChange} />
          <Section id="checklist" title="Checklist" count={checklistCount || undefined}>
            {t.progress != null && (
              <p class="task-progress">
                <progress aria-label="Subtask progress" value={t.progress} max={100} />
                <span>{t.progress}%</span>
              </p>
            )}
            {checklistCount > 0 ? <>
              <ul class="task-checklist">
                {t.subtasks.map((s) => (
                  <li key={s.id} class={s.status === 'done' ? 'is-done' : undefined}>
                    <span aria-hidden="true" class="task-checklist-mark">{s.status === 'done' ? '✓' : '○'}</span>
                    <a href={`/tasks/${enc(s.id)}`}>{s.title}</a>
                    <TaskStatusPill status={s.status} />
                  </li>
                ))}
              </ul>
              {!!t.more_subtasks && <p class="muted small">{t.more_subtasks} more subtasks</p>}
            </> : <p class="muted small">No checklist items yet. A subtask is a checklist item.</p>}
            <a class="btn btn-default task-add-subtask" href={addSubtask}>Add subtask</a>
          </Section>
          <Section title="Dependencies">
            <div class="task-dependencies">
              <TaskRelations labelText="Depends on" tasks={deps} more={t.more_dependencies} />
              <TaskRelations labelText="Blocks" tasks={t.dependents ?? []} more={t.more_dependents} />
            </div>
            <Button kind="quiet" class="task-edit-dependencies" onClick={onEdit}>Change dependencies</Button>
          </Section>
          {!t.owner_review && t.result && <Section title="Result"><Markdown text={t.result} /></Section>}
          {!!t.files?.length && <Section title="Files"><FileLinks files={t.files} label={null} /></Section>}
          {!!t.documents?.length && <Section title="Documents" count={t.documents.length}>
            <ul class="task-documents">
              {t.documents.map((d) => (
                <li key={d.id}>
                  <a href={`/documents/${enc(d.id)}`}>{d.title}</a>
                  {d.archived && <span class="muted small"> · archived</span>}
                  {!d.attached && <span class="muted small"> · named in the text</span>}
                </li>
              ))}
            </ul>
          </Section>}
        </>}
        {form && <TaskComments key={t.id} task={t} agents={agents} onChange={onChange} />}
      </div>
    </div>
  </div>;
}

function TaskComments({ task, agents, onChange }: { task: TaskFull; agents: AgentChoice[]; onChange: () => void }) {
  const [comment, setComment] = useState('');
  const act = useAction();
  const read = useAction();
  const older = useAction();
  const [earlier, setEarlier] = useState<TaskComment[]>([]);
  const [cursor, setCursor] = useState<string | null>(task.comments_cursor);
  // On a fresh latest page invalidate a shifted pagination cursor, not the draft in the composer.
  useEffect(() => {
    setEarlier([]);
    setCursor(task.comments_cursor);
  }, [task.comments_cursor]);
  const composer = useRef<HTMLTextAreaElement>(null);
  const composerForm = useRef<HTMLFormElement>(null);
  // Inbox rows open `#conversation`: the page scrolls to the composer, with the newest comment just above it,
  // and focuses it (spec 3.2, 3.6), also when the anchor changes on a task page that is already open.
  useEffect(() => {
    const open = () => {
      if (location.hash !== '#conversation') return;
      const still = window.matchMedia('(prefers-reduced-motion: reduce)').matches;
      composerForm.current?.scrollIntoView({ block: 'end', behavior: still ? 'auto' : 'smooth' });
      composer.current?.focus({ preventScroll: true });
    };
    open();
    addEventListener('hashchange', open);
    return () => removeEventListener('hashchange', open);
  }, []);
  // Read up to the newest comment shown: one that arrives while the page is open stays unread (#446).
  const markRead = () =>
    read.run(async () => {
      await post(`/tasks/${enc(task.id)}/read`, { up_to: task.comments.at(-1)?.id ?? null });
      inboxChanged();
      onChange();
    });
  const author = (c: TaskComment) => {
    if (c.actor_kind === 'owner') return 'You';
    const name = c.agent ? agents.find((a) => a.slug === c.agent)?.name ?? c.agent : null;
    return [name, c.connection_name].filter(Boolean).join(' · ') || 'An agent';
  };
  return (
    <Section id="conversation" title="Conversation" count={task.comments_total || undefined} class="task-conversation">
      {task.comments.length === 0 && <Empty>No comments yet.</Empty>}
      {cursor && (
        <Button
          kind="quiet"
          busy={older.busy}
          onClick={() =>
            void older.run(async () => {
              const page = await api<TaskFull>(`/entity/task/${enc(task.id)}?cursor=${enc(cursor)}`);
              setEarlier([...page.comments, ...earlier]);
              setCursor(page.comments_cursor);
            })
          }
        >
          Show earlier comments ({task.comments_total - task.comments.length - earlier.length})
        </Button>
      )}
      {older.error && <Alert>{older.error}</Alert>}
      <ul class="comments">
        {[...earlier, ...task.comments].map((c) => (
          <li key={c.id}>
            <div class="small muted">
              {author(c)}
              {c.claimed_role ? ` as @${c.claimed_role}` : ''} · <Time at={c.created_at} />
              {c.kind && c.kind !== 'comment' && <> · <strong class="task-comment-kind">{c.kind === 'progress' ? 'Progress' : c.kind === 'question' ? 'Question' : 'Handoff'}</strong>
                {c.recipient && <> for {c.recipient === 'owner' ? 'you' : c.recipient === 'requester' ? 'requester' : 'assignee'}</>}</>}
            </div>
            <Markdown text={c.body} />
            <FileLinks files={c.files} />
          </li>
        ))}
      </ul>
      <form
        ref={composerForm}
        class="stack task-composer"
        onSubmit={(e) => {
          e.preventDefault();
          void act.run(() => post(`/tasks/${enc(task.id)}/comment`, { body: comment })).then((r) => {
            if (r) {
              setComment('');
              inboxChanged();
              onChange();
            }
          });
        }}
      >
        <Field label="Add a comment">
          <textarea ref={composer} value={comment} rows={3} onInput={(e) => setComment((e.target as HTMLTextAreaElement).value)} />
        </Field>
        {act.error && <Alert>{act.error}</Alert>}
        {read.error && <Alert>{read.error}</Alert>}
        <div class="row wrap task-composer-actions">
          <Button type="submit" busy={act.busy} disabled={!comment.trim()}>
            Comment
          </Button>
          {task.needs_you && !task.owner_review && (
            <Button busy={read.busy} onClick={() => void markRead()}>
              Mark as read
            </Button>
          )}
        </div>
      </form>
    </Section>
  );
}
