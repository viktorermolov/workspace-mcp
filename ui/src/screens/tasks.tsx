import type { ComponentChildren } from 'preact';
import { Segments } from '../segments.tsx';
import { TaskPriority } from '../task-priority.tsx';
import './task-detail.css';
import './task-list.css';
import { FileLinks, type FileLink } from '../file-links.tsx';
import { Markdown } from '../markdown.ts';
import { useEffect, useMemo, useRef, useState } from 'preact/hooks';
import { inboxChanged } from '../inbox-events.ts';
import { api, enc, post } from '../api.ts';
import { navigate, replaceUrl } from '../router.ts';
import { DependencyGraph, KanbanView } from './task-views.tsx';
import { Alert, ArchiveControls, Badge, Button, Card, Empty, Field, label, Loading, Page, TaskStatusPill, Time, useAction, useData } from '../ui.tsx';
import { taskStatusWord } from '../pills.ts';

export const STATUSES = ['open', 'in_progress', 'blocked', 'in_review', 'done', 'cancelled'];
export const PRIORITIES = ['low', 'normal', 'high', 'urgent'];
/** Default list filter and its count: open + in_progress only (#366). */
const OPEN_AND_IN_PROGRESS = ['open', 'in_progress'];
const EMPTY_UNFILTERED =
  'No tasks yet. Tasks you or a connected agent create appear here. Use New task, or ask a connected agent to add one.';
const EMPTY_FILTERED = 'No tasks match these filters. Change or clear the filters, or use New task.';

interface TaskSummary {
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
  number: number | null;
  short_id: string | null;
  progress: number | null;
  due_date: string | null;
  rev: number;
  updated_at: string;
  blocking_reason: string | null;
  archived: boolean;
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
interface Tree {
  tasks: TaskSummary[];
  dependencies: { task_id: string; depends_on_id: string; depends_on_title: string; depends_on_status: string }[];
  issues: Issue[];
  truncated: boolean;
  filter_options: { archived_roles: { slug: string; name: string }[]; agents: { slug: string; name: string }[] };
}

interface AgentChoice {
  slug: string;
  name: string;
  platform: string;
  roles: string[];
}

/** Role and project choices for selects. */
export function useChoices() {
  return useData(() => api<{ roles: { slug: string; name: string }[]; projects: { slug: string; name: string }[]; agents?: AgentChoice[] }>('/choices'));
}

type Dep = { title: string; status: string };

function TaskRow({ t, depth, deps, agentName, projectName }: { t: TaskSummary; depth: number; deps: Map<string, Dep[]>; agentName?: string; projectName?: string }) {
  // Dependencies come with their own title and status, so a filter never hides what a task waits for.
  const waiting = (deps.get(t.id) ?? []).filter((d) => !['done', 'cancelled'].includes(d.status));
  return (
    <li class={`task depth-${Math.min(depth, 4)}`}>
      <a href={`/tasks/${enc(t.id)}`} class="task-link task-list-entry">
        <span class="task-title">{t.title}</span>
        <TaskPriority level={t.priority} />
        <span class="task-meta task-list-details">
          <span class="task-list-line">
            {t.short_id && <><span class="muted">{t.short_id}</span> <span aria-hidden="true">·</span></>}
            {t.project && <>{projectName ?? t.project} <span aria-hidden="true">·</span></>}
            <span class={`task-state state-${t.status}`}><i aria-hidden="true" />{taskStatusWord(t.status)}</span>
            {t.progress != null && <span class="muted">{t.progress}%</span>}
          </span>
          {t.role && <span>@{t.role}</span>}
          <span>{t.for_agent ? `for ${agentName ?? t.for_agent}` : 'No agent assigned'}</span>
          {t.reviewer && <span>reviewer @{t.reviewer}</span>}
          {t.due_date && <span>due {t.due_date}</span>}
          {t.archived && <Badge>archived</Badge>}
        </span>
        {waiting.length > 0 && <span class="task-deps small">waits for: {waiting.map((d) => d.title).join(', ')}</span>}
        {t.status === 'blocked' && t.blocking_reason && <span class="task-deps small">blocked: {t.blocking_reason}</span>}
      </a>
    </li>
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

/** The task list as last shown (with its filters), so Back from a task returns to the same view. */
let lastListUrl = '/tasks';
const listUrl = () => `/tasks${location.search}`;

export function TasksScreen() {
  const q = new URLSearchParams(location.search);
  lastListUrl = listUrl();
  const [project, setProject] = useState(q.get('project') ?? '');
  const [role, setRole] = useState(q.get('role') ?? '');
  const [agent, setAgent] = useState(q.get('agent') ?? '');
  const requested = q.get('view');
  const [mode, setMode] = useState(requested === 'kanban' || requested === 'dependencies' ? requested : 'list');
  const [focus, setFocus] = useState(q.get('focus') ?? '');
  const [status, setStatus] = useState(q.get('status') ?? '');
  const selectedStatus = status || (mode === 'list' ? 'active' : 'all');
  const [archived, setArchived] = useState(q.get('archived') === '1');
  const [mine, setMine] = useState(q.get('mine') === '1');
  const choices = useChoices();
  const totals = useData(() => api<{ statuses: Record<string, number> }>('/overview'));
  const mineTotals = useData(() => api<Tree>('/tasks?mine=1'), []);
  const countSuffix = (statuses: string[]) => {
    const counts = totals.data?.statuses;
    if (!counts || archived || role || project || agent || mine) return '';
    return ` (${statuses.reduce((sum, item) => sum + (counts[item] ?? 0), 0)})`;
  };
  const tree = useData(() => {
    const p = new URLSearchParams();
    if (project) p.set('project', project);
    if (role) p.set('role', role);
    if (agent) p.set('agent', agent);
    const st = selectedStatus === 'active' ? OPEN_AND_IN_PROGRESS : selectedStatus === 'all' ? [] : [selectedStatus];
    for (const s of st) p.append('status', s);
    if (archived) p.set('archived', '1');
    if (mine) p.set('mine', '1');
    return api<Tree>(`/tasks?${p}`);
  }, [project, role, agent, selectedStatus, archived, mine]);

  const emptyListMessage = () => {
    if (project || role || agent || archived) return EMPTY_FILTERED;
    const counts = totals.data?.statuses;
    if (!counts) return EMPTY_UNFILTERED;
    const any = STATUSES.some((s) => (counts[s] ?? 0) > 0);
    return any ? EMPTY_FILTERED : EMPTY_UNFILTERED;
  };

  const setFilter = (k: string, v: string, set: (v: string) => void) => {
    set(v);
    const p = new URLSearchParams(location.search);
    if (v) p.set(k, v);
    else p.delete(k);
    replaceUrl(`/tasks${p.size ? `?${p}` : ''}`);
    lastListUrl = listUrl();
  };

  const view = useMemo(() => {
    const d = tree.data;
    if (!d) return null;
    const tasks = d.tasks;
    const byId = new Map(tasks.map((t) => [t.id, t]));
    const deps = new Map<string, Dep[]>();
    for (const x of d.dependencies) deps.set(x.task_id, [...(deps.get(x.task_id) ?? []), { title: x.depends_on_title, status: x.depends_on_status }]);
    const children = new Map<string, TaskSummary[]>();
    const roots: TaskSummary[] = [];
    for (const t of tasks) {
      if (t.parent_id && byId.has(t.parent_id)) children.set(t.parent_id, [...(children.get(t.parent_id) ?? []), t]);
      else roots.push(t);
    }
    const rows: { t: TaskSummary; depth: number }[] = [];
    const walk = (t: TaskSummary, depth: number, seen: Set<string>) => {
      if (seen.has(t.id)) return;
      seen.add(t.id);
      rows.push({ t, depth });
      for (const c of children.get(t.id) ?? []) walk(c, depth + 1, seen);
    };
    const seen = new Set<string>();
    for (const r of roots) walk(r, 0, seen);
    return { rows, tasks, edges: d.dependencies, deps, issues: d.issues };
  }, [tree.data]);
  const archivedRoles = tree.data?.filter_options?.archived_roles ?? [];
  const assignedAgents = tree.data?.filter_options?.agents ?? [];
  const agentNames = new Map(assignedAgents.map((a) => [a.slug, a.name]));
  const projectNames = new Map((choices.data?.projects ?? []).map((p) => [p.slug, p.name]));
  const createTask = () => navigate(`/tasks/new${project ? `?project=${enc(project)}` : ''}`);

  return (
    <Page
      title="Tasks" header="tasks"
      actions={
        <Button kind="primary" class={mode === 'list' ? 'task-new-desktop-only' : undefined} onClick={createTask}>
          New task
        </Button>
      }
    >
      <Segments className="task-view-switch" label="Task view" items={
        ([['list', 'List'], ['kanban', 'Kanban'], ['dependencies', 'Dependencies']] as const).map(([key, title]) => ({
          label: title, selected: mode === key, onSelect: () => setFilter('view', key === 'list' ? '' : key, () => setMode(key)),
        }))
      } />
      {mode === 'list' && <Segments className="task-scope-switch" label="Task scope" items={[
        {
          label: `All${totals.data && !archived && !role && !project && !agent ? ` ${Object.values(totals.data.statuses).reduce((a, b) => a + b, 0)}` : ''}`,
          selected: !mine,
          onSelect: () => setFilter('mine', '', (v) => setMine(v === '1')),
        },
        {
          label: `Mine${mineTotals.data ? ` ${mineTotals.data.tasks.length}` : ''}`,
          selected: mine,
          onSelect: () => setFilter('mine', '1', (v) => setMine(v === '1')),
        },
      ]} />}
      <div class="filters">
        <select aria-label="Status" value={selectedStatus} onChange={(e) => setFilter('status', (e.target as HTMLSelectElement).value, setStatus)}>
          <option value="active">Open and in progress{countSuffix(OPEN_AND_IN_PROGRESS)}</option>
          <option value="all">All statuses{countSuffix(STATUSES)}</option>
          {STATUSES.map((s) => (
            <option key={s} value={s}>
              {taskStatusWord(s)}{countSuffix([s])}
            </option>
          ))}
        </select>
        <select aria-label="Role" value={role} onChange={(e) => setFilter('role', (e.target as HTMLSelectElement).value, setRole)}>
          <option value="">All roles</option>
          <option value="-">No role</option>
          {choices.data?.roles.map((r) => (
            <option key={r.slug} value={r.slug}>
              {r.name}
            </option>
          ))}
          {archivedRoles.length > 0 && <optgroup label="Archived">
            {archivedRoles.map((r) => <option key={r.slug} value={r.slug}>{r.name} (archived)</option>)}
          </optgroup>}
        </select>
        <select aria-label="Agent" value={agent} onChange={(e) => setFilter('agent', e.currentTarget.value, setAgent)}>
          <option value="">All agents</option>
          <option value="-">No assigned agent</option>
          {assignedAgents.map((a) => <option key={a.slug} value={a.slug}>{a.name}</option>)}
        </select>
        <select aria-label="Project" value={project} onChange={(e) => setFilter('project', (e.target as HTMLSelectElement).value, setProject)}>
          <option value="">All projects</option>
          {choices.data?.projects.map((p) => (
            <option key={p.slug} value={p.slug}>
              {p.name}
            </option>
          ))}
        </select>
        <label class="check">
          <input
            type="checkbox"
            checked={archived}
            onChange={(e) => setFilter('archived', (e.target as HTMLInputElement).checked ? '1' : '', (v) => setArchived(v === '1'))}
          />{' '}
          archived
        </label>
      </div>
      <Loading error={tree.error} loading={tree.loading && !tree.data}>
        {view && (
          <>
            {tree.data?.truncated && <Alert kind="warn">Showing the first 2,000 matching tasks. Narrow the filters to see omitted tasks.</Alert>}
            {mode === 'kanban' && <KanbanView tasks={view.tasks} statuses={STATUSES} agentNames={agentNames} onSaved={() => { void tree.reload(); void totals.reload(); }} />}
            {mode === 'dependencies' && <DependencyGraph tasks={view.tasks} edges={view.edges} selectedId={focus} selectTask={(value) => setFilter('focus', value, setFocus)} />}
            {mode === 'list' && (view.rows.length ? (
              <ul class="tasks task-list-with-fab">
                {view.rows.map(({ t, depth }) => (
                  <TaskRow key={t.id} t={t} depth={depth} deps={view.deps} agentName={t.for_agent ? agentNames.get(t.for_agent) : undefined} projectName={t.project ? projectNames.get(t.project) : undefined} />
                ))}
              </ul>
            ) : (
              <Empty>{emptyListMessage()}</Empty>
            ))}
            {mode === 'list' && view.issues.length > 0 && (
              <>
                <h2>GitHub issues</h2>
                <p class="muted small">Read-only mirror. The role is the only thing you set here.</p>
                <ul class="tasks">
                  {view.issues.map((i) => (
                    <IssueRow key={i.id} i={i} roles={choices.data?.roles ?? []} onChange={tree.reload} />
                  ))}
                </ul>
              </>
            )}
          </>
        )}
      </Loading>
      {mode === 'list' && <Button class="task-list-fab" kind="primary" aria-label="New task" onClick={createTask}><span aria-hidden="true">+</span></Button>}
    </Page>
  );
}

type TaskRelation = { id: string; title: string; status: string };

interface TaskFull extends TaskSummary {
  description: string;
  result: string;
  blocking_reason: string;
  files?: FileLink[];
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
}

interface TaskComment {
  id: string;
  body: string;
  actor_kind: string;
  connection_name: string | null;
  claimed_role: string | null;
  agent?: string | null;
  files?: FileLink[];
  created_at: string;
}

export function TaskScreen({ id }: { id: string }) {
  const isNew = id === 'new';
  const q = new URLSearchParams(location.search);
  const tab = q.get('tab') === 'checklist' ? 'checklist' : 'details';
  const task = useData(() => (isNew ? Promise.resolve(null) : api<TaskFull>(`/entity/task/${enc(id)}`)), [id]);
  const choices = useChoices();
  const all = useData(() => api<Tree>('/tasks?archived=0'));
  const t = task.data;
  // A task that was just created stays in the form; otherwise the page reads first.
  const [editing, setEditing] = useState(isNew || q.has('edit'));
  return (
    <Page title={isNew ? 'New task' : (t?.title ?? 'Task')} back={lastListUrl}
      actions={t && !editing ? <div class="task-detail-actions">
        <Button onClick={() => setEditing(true)}>Edit</Button>
        <a class="btn btn-default" href={`/tasks/new?parent=${enc(t.id)}${t.project ? `&project=${enc(t.project)}` : ''}`}>Add subtask</a>
        <ArchiveControls type="task" id={t.id} archived={t.archived} onDone={task.reload} onDeleted={() => navigate(lastListUrl)} />
      </div> : undefined}>
      <Loading error={task.error} loading={task.loading}>
        {t && !editing && <TaskDetails task={t} agents={choices.data?.agents ?? []} tab={tab}
          projectName={choices.data?.projects.find((p) => p.slug === t.project)?.name} />}
        {(isNew || (t && editing)) && (
          <TaskForm
            key={t?.rev ?? 'new'}
            task={t ?? undefined}
            defaults={{ project: q.get('project') ?? '', parent_id: q.get('parent') ?? '' }}
            roles={choices.data?.roles ?? []}
            projects={choices.data?.projects ?? []}
            agents={choices.data?.agents ?? []}
            others={(all.data?.tasks ?? []).filter((x) => x.id !== id)}
            onSaved={(saved) => (isNew ? navigate(`/tasks/${enc(saved.id)}?edit=1`, true) : task.reload())}
          />
        )}
        {t && editing && (
          <div class="row">
            <Button kind="quiet" onClick={() => setEditing(false)}>
              Done editing
            </Button>
          </div>
        )}
        {t && tab === 'details' && <TaskComments key={`${t.id}-${t.comments_total}`} task={t} onChange={task.reload} />}
      </Loading>
    </Page>
  );
}


/** What an empty "For agent" means for the chosen role (#181): its only agent, none, or a choice still to make. */
function noAgentLabel(roleAgents: number): string {
  if (roleAgents >= 2) return 'choose an agent';
  if (roleAgents === 1) return "the role's only agent";
  return 'no agent';
}

function TaskForm({
  task,
  defaults,
  roles,
  projects,
  agents,
  others,
  onSaved,
}: {
  task?: TaskFull;
  defaults: { project: string; parent_id: string };
  roles: { slug: string; name: string }[];
  projects: { slug: string; name: string }[];
  agents: AgentChoice[];
  others: TaskSummary[];
  onSaved: (t: { id: string }) => void;
}) {
  const depIds = (task?.depends_on ?? []).map((d) => (typeof d === 'string' ? d : d.id));
  const [f, setF] = useState({
    title: task?.title ?? '',
    description: task?.description ?? '',
    status: task?.status ?? 'open',
    priority: task?.priority ?? 'normal',
    role: task?.role ?? '',
    for_agent: task?.for_agent ?? '',
    reviewer: task?.reviewer ?? '',
    for_owner: task?.for_owner ?? false,
    project: task?.project ?? defaults.project,
    parent_id: task?.parent_id ?? defaults.parent_id,
    due_date: task?.due_date ?? '',
    result: task?.result ?? '',
    blocking_reason: task?.blocking_reason ?? '',
    depends_on: depIds,
  });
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
      });
      onSaved(saved);
    });
  };
  return (
    <form class="stack" onSubmit={save}>
      <Field label="Title">
        <input value={f.title} onInput={set('title')} required maxLength={300} />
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
          <Field label="For agent" hint="Required when several agents may take the role. A role with one agent gets that agent.">
            <select value={f.for_agent} onChange={set('for_agent')}>
              <option value="">{noAgentLabel(agents.filter((a) => f.role && a.roles.includes(f.role)).length)}</option>
              {f.role && <option value="*">any agent with the role</option>}
              {agents
                .filter((a) => a.slug === f.for_agent || (f.role && a.roles.includes(f.role)))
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
        {' '}For me (Mine)
      </label>
      {f.status === 'blocked' && (
        <Field label="Why it is blocked">
          <input value={f.blocking_reason} onInput={set('blocking_reason')} />
        </Field>
      )}
      <Field label="Depends on" hint="Tasks that must be finished first.">
        <select
          multiple
          size={Math.min(6, Math.max(3, others.length))}
          value={f.depends_on as unknown as string}
          onChange={(e) => setF({ ...f, depends_on: [...(e.target as HTMLSelectElement).selectedOptions].map((o) => o.value) })}
        >
          {others.map((o) => (
            <option key={o.id} value={o.id} selected={f.depends_on.includes(o.id)}>
              {o.title}
            </option>
          ))}
        </select>
      </Field>
      {(task || f.status === 'done') && (
        <Field label="Result">
          <textarea value={f.result} onInput={set('result')} rows={3} />
        </Field>
      )}
      {act.error && <Alert>{act.error}</Alert>}
      <div class="row">
        <Button kind="primary" type="submit" busy={act.busy}>
          {task ? 'Save' : 'Create task'}
        </Button>
      </div>
    </form>
  );
}

function TaskRelations({ labelText, tasks, more }: { labelText: string; tasks: TaskRelation[]; more?: number }) {
  if (!tasks.length && !more) return null;
  return (
    <p class="small">
      {labelText}: {tasks.map((item, i) => (
        <span key={item.id}>
          {i > 0 && ', '}
          <a href={`/tasks/${enc(item.id)}`}>{item.title}</a> <span class="muted">({taskStatusWord(item.status)})</span>
        </span>
      ))}
      {!!more && <span class="muted">{tasks.length ? ' · ' : ''}{more} more</span>}
    </p>
  );
}

const DETAIL_ICONS = {
  status: 'M4 8l3 3 5-6',
  role: 'M8 8a2.5 2.5 0 1 0 0-5 2.5 2.5 0 0 0 0 5Zm-5 5a5 4 0 0 1 10 0',
  project: 'M2 4h5l2 2h5v7H2Z',
  priority: 'M3 14V3h8l-2 3 2 3H3',
  date: 'M3 4h10v9H3Zm0 3h10M5 2v4m6-4v4',
  progress: 'M2 8h12M2 8a6 6 0 1 0 12 0',
} as const;

function TaskFact({ label: title, icon, children }: { label: string; icon: keyof typeof DETAIL_ICONS; children: ComponentChildren }) {
  return <div>
    <dt><svg aria-hidden="true" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.4" stroke-linecap="round" stroke-linejoin="round">
      <path d={DETAIL_ICONS[icon]} />
    </svg>{title}</dt>
    <dd>{children}</dd>
  </div>;
}

function TaskDetails({ task: t, agents, projectName, tab }: { task: TaskFull; agents: AgentChoice[]; projectName?: string; tab: 'details' | 'checklist' }) {
  const deps = t.depends_on.filter((d): d is TaskRelation => typeof d !== 'string');
  const claimant = t.claimed_by;
  const agentName = claimant?.agent ? agents.find((a) => a.slug === claimant.agent)?.name ?? claimant.agent : null;
  const claimantName = [agentName, claimant?.connection].filter(Boolean).join(' · ');
  const authorRole = t.created_by && t.created_by !== 'owner' ? t.created_by.role : null;
  const project = t.project && <a href={`/projects/${enc(t.project)}`}>{projectName ?? t.project}</a>;
  const priority = label(t.priority);
  const checklistCount = t.subtasks.length + (t.more_subtasks ?? 0);
  return <div class="task-view task-detail">
    <div class="task-detail-summary">
      <p class="small muted">
        {project && <>{project} · </>}
        {t.short_id ? <strong>{t.short_id}</strong> : null}
        {t.short_id ? ' · ' : null}
        <code>{t.id}</code>
      </p>
      <Badge tone={t.priority === 'urgent' || t.priority === 'high' ? 'warn' : 'neutral'}>{priority}</Badge>
      {t.for_owner && <Badge>Mine</Badge>}
      {t.archived && <Badge>Archived</Badge>}
    </div>
    <nav class="task-detail-tabs" aria-label="Task view">
      <a aria-current={tab === 'details' ? 'page' : undefined} href={`/tasks/${enc(t.id)}`}>Details</a>
      <a aria-current={tab === 'checklist' ? 'page' : undefined} href={`/tasks/${enc(t.id)}?tab=checklist`}>Checklist{checklistCount ? ` ${checklistCount}` : ''}</a>
      <a href={`/log?entity_type=task&entity_id=${enc(t.id)}`}>History</a>
    </nav>
    {tab === 'checklist' ? <Card>
      <h2>Checklist</h2>
      <p class="muted small">Checklist items are the task's subtasks.</p>
      {(t.subtasks.length > 0 || !!t.more_subtasks) ? <>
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
      </> : <Empty>No checklist items yet. Add a subtask.</Empty>}
    </Card> : <>
      <Card>
        <dl class="task-detail-facts">
          <TaskFact label="Status" icon="status"><TaskStatusPill status={t.status} /></TaskFact>
          {t.role && <TaskFact label="Role" icon="role"><a href={`/roles/${enc(t.role)}`}>@{t.role}</a></TaskFact>}
          {t.for_agent && <TaskFact label="Assignee" icon="role">
            <a href={`/agents/${enc(t.for_agent)}`}>{agents.find((a) => a.slug === t.for_agent)?.name ?? t.for_agent}</a>
          </TaskFact>}
          {t.reviewer && <TaskFact label="Reviewer" icon="role"><a href={`/roles/${enc(t.reviewer)}`}>@{t.reviewer}</a></TaskFact>}
          {claimant && (claimantName || claimant.role) && <TaskFact label="Claimed by" icon="role">
            {claimantName}{claimant.role ? `${claimantName ? ' as ' : ''}@${claimant.role}` : ''}
          </TaskFact>}
          {project && <TaskFact label="Project" icon="project">{project}</TaskFact>}
          <TaskFact label="Priority" icon="priority">{priority}</TaskFact>
          {t.progress != null && <TaskFact label="Progress" icon="progress">
            <span class="task-progress">
              <progress aria-label="Subtask progress" value={t.progress} max={100} />
              <span>{t.progress}%</span>
            </span>
          </TaskFact>}
          <TaskFact label="Created" icon="date">
            <Time at={t.created_at} />{t.created_by === 'owner' ? ' by you' : authorRole ? ` by @${authorRole}` : ''}
          </TaskFact>
          <TaskFact label="Updated" icon="date"><Time at={t.updated_at} /></TaskFact>
          {t.due_date && <TaskFact label="Due" icon="date"><time dateTime={t.due_date}>{t.due_date}</time></TaskFact>}
        </dl>
      </Card>
      {t.status === 'blocked' && t.blocking_reason && <Alert kind="warn">Blocked: {t.blocking_reason}</Alert>}
      <Card>
        <h2>Description</h2>
        {t.description ? <Markdown text={t.description} /> : <Empty>No description.</Empty>}
      </Card>
      {t.result && <Card><h2>Result</h2><Markdown text={t.result} /></Card>}
      {!!t.files?.length && <Card><h2>Files</h2><FileLinks files={t.files} label={null} /></Card>}
      {(t.parent_task || deps.length || t.dependents?.length || t.more_dependencies || t.more_dependents) ? <Card>
        <h2>Related tasks</h2>
        {t.parent_task && <p class="small">Parent: <a href={`/tasks/${enc(t.parent_task.id)}`}>{t.parent_task.title}</a></p>}
        <TaskRelations labelText="Waits for" tasks={deps} more={t.more_dependencies} />
        <TaskRelations labelText="Blocks" tasks={t.dependents ?? []} more={t.more_dependents} />
      </Card> : null}
    </>}
  </div>;
}

function TaskComments({ task, onChange }: { task: TaskFull; onChange: () => void }) {
  const [comment, setComment] = useState('');
  const act = useAction();
  const read = useAction();
  const older = useAction();
  const [earlier, setEarlier] = useState<TaskComment[]>([]);
  const [cursor, setCursor] = useState<string | null>(task.comments_cursor);
  const composer = useRef<HTMLTextAreaElement>(null);
  // Inbox rows open `#conversation`: the page scrolls to the comments and focuses the composer (spec 3.2, 3.6).
  useEffect(() => {
    if (location.hash !== '#conversation') return;
    document.getElementById('conversation')?.scrollIntoView({ block: 'start' });
    composer.current?.focus({ preventScroll: true });
  }, []);
  // Read up to the newest comment shown: one that arrives while the page is open stays unread (#446).
  const markRead = () =>
    read.run(async () => {
      await post(`/tasks/${enc(task.id)}/read`, { up_to: task.comments.at(-1)?.id ?? null });
      inboxChanged();
      onChange();
    });
  return (
    <section id="conversation" class="task-conversation" aria-labelledby="task-conversation-title">
      <h2 id="task-conversation-title">Comments</h2>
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
          Show older comments ({task.comments_total - task.comments.length - earlier.length})
        </Button>
      )}
      {older.error && <Alert>{older.error}</Alert>}
      <ul class="comments">
        {[...earlier, ...task.comments].map((c) => (
          <li key={c.id}>
            <div class="small muted">
              {c.actor_kind === 'owner' ? 'You' : (c.connection_name ?? 'agent')}
              {c.agent ? `: ${c.agent}` : ''}
              {c.claimed_role ? ` as @${c.claimed_role}` : ''} · <Time at={c.created_at} />
            </div>
            <Markdown text={c.body} />
            <FileLinks files={c.files} />
          </li>
        ))}
      </ul>
      <form
        class="stack"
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
          {task.needs_you && (
            <Button busy={read.busy} onClick={() => void markRead()}>
              Mark as read
            </Button>
          )}
        </div>
      </form>
    </section>
  );
}
