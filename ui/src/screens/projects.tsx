import './projects.css';
import { useMemo, useRef, useState } from 'preact/hooks';
import { api, enc, post } from '../api.ts';
import { BrowsePage } from './browse.tsx';
import { FilterBar, ListRow, OverflowMenu, RequestRows, Section } from '../components.tsx';
import { CommentableText } from './text-page.tsx';
import type { RequestList } from '../request-line.ts';
import { Markdown } from '../markdown.ts';
import { activeFilterCount, stagePill, taskStatusWord } from '../pills.ts';
import {
  progressPercent, serverStageError, stageError, stageSetterLabel, STAGE_CHOICES, staleVersionDays, versionLine, type ProjectStage, type StageSetter,
} from '../project-stage.ts';
import { navigate, replaceUrl } from '../router.ts';
import {
  ago, Alert, ArchiveControls, Badge, Button, Empty, Field, Loading, Page, StagePill, StatusPill, TaskStatusPill, Time,
  useAction, useData, useUnsavedGuard,
} from '../ui.tsx';

type Named = { slug: string; name: string };

/** One row of `GET /api/owner/projects` (slice 7, #476). */
export interface ProjectListRow {
  id: string;
  slug: string;
  name: string;
  stage: ProjectStage | null;
  live_version: string | null;
  next_version: string | null;
  stage_updated_at: string | null;
  stage_updated_by: StageSetter | null;
  /** When the live or next version was last set, and by whom (#555); null when never recorded. */
  version_updated_at: string | null;
  version_updated_by: StageSetter | null;
  owner_role: string | null;
  owner_role_name: string | null;
  open: number;
  done: number;
  archived: boolean;
}

// ---------------------------------------------------------------- Projects (spec 3.3)

interface ListFilters {
  stage: string;
  archived: boolean;
}

function listFiltersFrom(search: string): ListFilters {
  const q = new URLSearchParams(search);
  const stage = q.get('stage') ?? '';
  return { stage: (STAGE_CHOICES as readonly string[]).includes(stage) ? stage : '', archived: q.get('archived') === '1' };
}

function listUrl(f: ListFilters): string {
  const q = new URLSearchParams();
  if (f.stage) q.set('stage', f.stage);
  if (f.archived) q.set('archived', '1');
  return q.size ? `/projects?${q}` : '/projects';
}

const EMPTY_PROJECTS = 'No projects yet. Agents add them as they work, or use New project.';

/** "Stage set 3 weeks ago by Ada (Grok)", or "Stage cleared …" when the stage was taken off. */
function StageSet({ p, short = false }: { p: Pick<ProjectListRow, 'stage' | 'stage_updated_at' | 'stage_updated_by'>; short?: boolean }) {
  if (!p.stage_updated_at) return null;
  const who = stageSetterLabel(p.stage_updated_by);
  const verb = p.stage ? 'set' : 'cleared';
  return (
    <>
      {short ? verb : `Stage ${verb}`} <Time at={p.stage_updated_at} />
      {!short && who ? ` by ${who}` : ''}
    </>
  );
}

/**
 * When the version was set and by whom, and a flag when a project in flight has not changed its version for
 * two weeks (#555): "set 3 days ago by Ada (Grok)", "not recorded when it was set", and "Not updated for 21 days".
 * Home and the list use the short form (no author).
 */
export function VersionSet({ p, short = false }: {
  p: Pick<ProjectListRow, 'stage' | 'live_version' | 'next_version' | 'version_updated_at' | 'version_updated_by'>; short?: boolean;
}) {
  if (!p.live_version && !p.next_version) return null;
  const who = stageSetterLabel(p.version_updated_by);
  const stale = staleVersionDays(p.stage, p.live_version, p.next_version, p.version_updated_at);
  return (
    <>
      {p.version_updated_at
        ? <>{short ? 'version set' : 'set'} <Time at={p.version_updated_at} />{!short && who ? ` by ${who}` : ''}</>
        : <span class="muted">date not recorded</span>}
      {stale !== null && <> · <span class="version-stale">Not updated for {stale} days</span></>}
    </>
  );
}

/**
 * Progress as the spec shows it: open · done, a bar and the percent done. The counts are their own link to the
 * project's open tasks (the Tasks list filtered to the project, open by default), next to the row's link to
 * the project page and never inside it (#355).
 */
export function Progress({ name, slug, open, done }: { name: string; slug: string; open: number; done: number }) {
  const percent = progressPercent(open, done);
  if (percent === null) return <span class="project-progress muted">No tasks yet</span>;
  return (
    <span class="project-progress">
      <a class="project-progress-counts" href={`/tasks?project=${enc(slug)}`}
        aria-label={`${open} open · ${done} done, tasks in ${name}`}>
        {open} open · {done} done
      </a>
      <progress value={done} max={open + done} aria-label={`${name}: ${percent}% done`} />
      <span class="project-progress-percent">{percent}%</span>
    </span>
  );
}

/**
 * Projects (spec 3.3, #355, #441): every work project with its stage, version line, progress, owner role and
 * who set the stage, from one request. A table-like list on a computer, one card per project on a phone.
 */
export function ProjectsScreen() {
  const [f, setFilters] = useState<ListFilters>(() => listFiltersFrom(location.search));
  const list = useData(() => api<{ projects: ProjectListRow[] }>(`/projects${f.archived ? '?archived=1' : ''}`), [f.archived]);
  const update = (change: Partial<ListFilters>) => {
    const next = { ...f, ...change };
    setFilters(next);
    replaceUrl(listUrl(next));
  };
  const active = activeFilterCount({ stage: f.stage, archived: f.archived });
  const all = list.data?.projects ?? [];
  // The server sorts by stage (On staging, In development, Released, Idea, Paused, not set), then by name.
  const shown = f.stage ? all.filter((p) => p.stage === f.stage) : all;
  const newProject = () => navigate('/projects/new');
  return (
    <Page title="Projects" header="projects" actions={<Button kind="primary" onClick={newProject}>New project</Button>}>
      <FilterBar label="Project filters" active={active}>
        <select aria-label="Stage" value={f.stage} onChange={(e) => update({ stage: e.currentTarget.value })}>
          <option value="">All stages</option>
          {STAGE_CHOICES.map((s) => <option key={s} value={s}>{stagePill(s).word}</option>)}
        </select>
        <label class="check">
          <input type="checkbox" checked={f.archived} onChange={(e) => update({ archived: e.currentTarget.checked })} />
          Show archived
        </label>
        {active > 0 && <button type="button" class="linkish" onClick={() => update({ stage: '', archived: false })}>Clear filters</button>}
      </FilterBar>
      <Loading error={list.error} loading={list.loading && !list.data}>
        {list.data && (shown.length ? (
          <div class="project-table">
            <div class="project-table-head" aria-hidden="true">
              <span>Project</span><span>Stage</span><span>Version</span><span>Tasks</span><span>Owner role</span><span>Stage set</span>
            </div>
            <ul class="project-rows" aria-label="Projects">
              {shown.map((p) => <ProjectRow key={p.id} p={p} />)}
            </ul>
          </div>
        ) : all.length || active > 0 ? (
          <div class="project-empty">
            <Empty>No projects match these filters.</Empty>
            <Button onClick={() => update({ stage: '', archived: false })}>Clear filters</Button>
          </div>
        ) : (
          <div class="project-empty">
            <Empty>{EMPTY_PROJECTS}</Empty>
            <Button kind="primary" onClick={newProject}>New project</Button>
          </div>
        ))}
      </Loading>
    </Page>
  );
}

/**
 * One project: the name is the link to the project page and its hit area covers the whole row (spec 3.3), while
 * the task counts are a second link, to the project's open tasks, laid over it. Two sibling links, never one
 * inside the other, in the order they are seen.
 */
function ProjectRow({ p }: { p: ProjectListRow }) {
  const version = versionLine(p.stage, p.live_version, p.next_version);
  return (
    <li class="project-row">
      <span class="project-cell-name">
        <a class="project-row-link" href={`/projects/${enc(p.slug)}`}><strong>{p.name}</strong></a>
        {p.archived && <Badge>Archived</Badge>}
      </span>
      <span class="project-cell-stage">{p.stage ? <StagePill stage={p.stage} /> : <span class="muted">No stage</span>}</span>
      <span class="project-cell-version">
        {version ? <span>{version}</span> : <span class="muted project-no-version">No version</span>}
        {version && <span class="project-version-set"> · <VersionSet p={p} short /></span>}
        {p.stage_updated_at && <span class="project-set-short">{version ? ' · ' : ''}<StageSet p={p} short /></span>}
      </span>
      <span class="project-cell-tasks"><Progress name={p.name} slug={p.slug} open={p.open} done={p.done} /></span>
      <span class="project-cell-owner">
        <span class="visually-hidden">Owner role: </span>
        {p.owner_role_name ?? p.owner_role ?? <span class="muted">No owner role</span>}
      </span>
      <span class="project-cell-set">{p.stage_updated_at ? <StageSet p={p} /> : <span class="muted">Stage not set yet</span>}</span>
      <span class="project-row-chevron" aria-hidden="true">›</span>
    </li>
  );
}

// ---------------------------------------------------------------- Project (spec 3.4)

interface ProjectFull {
  id: string;
  slug: string;
  name: string;
  focus: string;
  state: string;
  repos: string[];
  description: string;
  description_version: number;
  rev: number;
  archived: boolean;
  updated_at: string;
  owner_role: string | null;
  /** `personal` for a project on the Personal page (#442). */
  kind: 'work' | 'personal';
  stage: ProjectStage | null;
  live_version: string | null;
  next_version: string | null;
  stage_updated_at: string | null;
  stage_updated_by: StageSetter | null;
  version_updated_at: string | null;
  version_updated_by: StageSetter | null;
  open_tasks_total: number;
  documents_total: number;
  documents: { id: string; title: string; kind: string; version: number; updated_at: string }[];
  open_by_status: Record<string, number>;
  open_task_preview: { id: string; title: string; status: string; priority: string; short_id: string | null; for_agent: string | null; agent_name: string | null }[];
  routines: { id: string; name: string; schedule: string; status: string; last_run_status: string | null; last_run_at: string | null }[];
  routines_total: number;
  /** Open requests between agents in this project (#444). */
  requests: RequestList;
  github: { repos: number; open_issues_total: number; issues: { id: string; number: number; title: string; url: string; repo: string; updated_at: string }[] };
}

/** Open tasks are grouped in this order on the project page (spec 3.4). */
const OPEN_GROUPS = ['blocked', 'in_review', 'in_progress', 'open'];
const PAGE_ROWS = 10;

export function ProjectDocumentsScreen({ id }: { id: string }) {
  return <BrowsePage<ProjectFull['documents'][number]> title="Project documents" back={`/projects/${enc(id)}`} endpoint={`/projects/${enc(id)}/documents`}
    render={(items) => items.length ? <ul class="list">{items.map((d) => (
      <li key={d.id}><a href={`/documents/${enc(d.id)}`}><strong>{d.title}</strong><span class="muted small">{d.kind} · <Time at={d.updated_at} /></span></a></li>
    ))}</ul> : <Empty>No documents.</Empty>} />;
}

/**
 * A project (spec 3.4): header with the stage, then Facts, Status note, Current focus, Open tasks grouped by
 * status, open requests between agents, Routines, Documents, GitHub issues and the Description. Two columns on a computer, one on a phone.
 * "Edit project" opens the form on the same page.
 */
export function ProjectScreen({ id }: { id: string }) {
  const isNew = id === 'new';
  const project = useData(() => (isNew ? Promise.resolve(null) : api<ProjectFull>(`/entity/project/${enc(id)}`)), [id]);
  const roles = useData(() => api<{ roles: Named[] }>('/choices'));
  const p = project.data;
  const [editing, setEditing] = useState(isNew || new URLSearchParams(location.search).has('edit'));
  const stopEditing = () => {
    setEditing(false);
    if (new URLSearchParams(location.search).has('edit')) replaceUrl(`/projects/${enc(id)}${location.hash}`);
  };
  const roleName = (slug: string) => roles.data?.roles.find((r) => r.slug === slug)?.name ?? `@${slug}`;
  const form = (isNew || (p && editing)) && (
    <ProjectForm
      key={p?.rev ?? 'new'}
      project={p ?? undefined}
      roles={roles.data?.roles ?? []}
      onSaved={(saved) => {
        if (isNew) return navigate(`/projects/${enc(saved.id)}`, true);
        stopEditing();
        void project.reload();
      }}
      onCancel={isNew ? () => navigate('/projects') : stopEditing}
    />
  );
  return (
    <Page
      title={isNew ? 'New project' : (p?.name ?? 'Project')}
      // A personal project is not on Projects (#442): opened directly, it goes back to Personal.
      back={p?.kind === 'personal' ? '/personal' : '/projects'}
      actions={p && !editing ? (
        <div class="project-actions">
          <Button onClick={() => setEditing(true)}>Edit project</Button>
          <a class="btn btn-default" href={`/tasks/new?project=${enc(p.slug)}`}>New task</a>
          <OverflowMenu>
            {(close) => (
              <>
                <a class="btn btn-quiet" href={`/documents/new?project=${enc(p.slug)}`}>New document</a>
                <ArchiveControls type="project" id={p.id} archived={p.archived} named
                  onDone={() => { close(); void project.reload(); }} onDeleted={() => navigate('/projects')} />
              </>
            )}
          </OverflowMenu>
        </div>
      ) : undefined}
    >
      {isNew ? form : (
        <Loading error={project.error} loading={project.loading}>
          {p && (
            <>
              <div class="project-summary">
                {p.stage ? <StagePill stage={p.stage} /> : <span class="muted small">No stage set</span>}
                {p.kind === 'personal' && <Badge>Personal</Badge>}
                {p.archived && <Badge>Archived</Badge>}
              </div>
              {editing ? form : <ProjectPage p={p} roleName={roleName} />}
            </>
          )}
        </Loading>
      )}
    </Page>
  );
}

function Fact({ label, children }: { label: string; children: preact.ComponentChildren }) {
  return <div><dt>{label}</dt><dd>{children}</dd></div>;
}

/** Routine state words of spec 4.4: Active, Paused, Failing. */
function routinePill(r: ProjectFull['routines'][number]) {
  if (r.last_run_status === 'failed') return <StatusPill tone="danger" icon="alert">Failing</StatusPill>;
  if (r.status === 'paused') return <StatusPill tone="warn" icon="pause">Paused</StatusPill>;
  return <StatusPill tone="ok" icon="check">Active</StatusPill>;
}

function ProjectPage({ p, roleName }: { p: ProjectFull; roleName: (slug: string) => string }) {
  const version = (v: string | null) => v ?? <span class="muted">Not set</span>;
  const who = stageSetterLabel(p.stage_updated_by);
  const groups = OPEN_GROUPS
    .map((status) => ({ status, rows: p.open_task_preview.filter((t) => t.status === status) }))
    .filter((g) => g.rows.length > 0);
  const docs = p.documents.slice(0, PAGE_ROWS);
  return (
    <div class="project-page">
      <section class="card project-facts" aria-labelledby="project-facts-title">
        <h2 id="project-facts-title" class="visually-hidden">Facts</h2>
        <dl class="project-fact-list">
          <Fact label="Stage">{p.stage ? <StagePill stage={p.stage} /> : <span class="muted">Not set</span>}</Fact>
          <Fact label="Live version">{version(p.live_version)}</Fact>
          <Fact label="Next version">{version(p.next_version)}</Fact>
          {(p.live_version || p.next_version) && <Fact label="Version set"><VersionSet p={p} /></Fact>}
          <Fact label="Stage set">
            {p.stage_updated_at ? <><Time at={p.stage_updated_at} />{who ? ` by ${who}` : ''}</> : <span class="muted">Never</span>}
          </Fact>
          <Fact label="Owner role">
            {p.owner_role ? <a href={`/roles/${enc(p.owner_role)}`}>{roleName(p.owner_role)}</a> : <span class="muted">No owner role</span>}
          </Fact>
          <Fact label="Repositories">
            {p.repos.length ? <span class="wrap">{p.repos.join(', ')}</span> : <span class="muted">None</span>}
          </Fact>
        </dl>
      </section>
      {/* Sections in the phone order of spec 3.4; on a computer, grid areas place them in two columns. */}
      <div class="project-lead">
        <Section title="Status note" class="project-status">
          {p.state ? <Markdown text={p.state} /> : <Empty>No status note yet. Agents keep it current as they work.</Empty>}
        </Section>
        <Section title="Current focus" class="project-focus">
          {p.focus ? <p class="project-focus-text">{p.focus}</p> : <Empty>No current focus yet.</Empty>}
        </Section>
        <Section title="Open tasks" count={p.open_tasks_total} class="project-tasks"
          showAll={{ href: `/tasks?project=${enc(p.slug)}`, label: `All tasks in ${p.name}` }}>
          {groups.length ? groups.map((g) => (
            <div key={g.status} class="project-task-group">
              <h3>{taskStatusWord(g.status)} <span class="ui-section-count">{p.open_by_status[g.status] ?? g.rows.length}</span></h3>
              <ul class="ui-list">
                {g.rows.map((t) => (
                  <ListRow key={t.id} href={`/tasks/${enc(t.id)}`} title={t.title}
                    meta={[t.short_id, t.agent_name ? `Assigned to ${t.agent_name}` : null].filter(Boolean).join(' · ') || undefined}
                    trailing={<TaskStatusPill status={t.status} />} />
                ))}
              </ul>
            </div>
          )) : <Empty>No open tasks. Use New task to add one.</Empty>}
          {p.open_tasks_total > p.open_task_preview.length && (
            <p class="muted small project-more">Showing {p.open_task_preview.length} of {p.open_tasks_total} open tasks.</p>
          )}
        </Section>
        <Section title="Requests between agents" count={p.requests.total} class="project-requests">
          {p.requests.items.length
            ? <RequestRows label={`Requests between agents in ${p.name}`} requests={p.requests.items} showProject={false} />
            : <Empty>No open requests between agents in this project.</Empty>}
          {p.requests.total > p.requests.items.length && (
            <p class="muted small project-more">Showing {p.requests.items.length} of {p.requests.total} open requests.</p>
          )}
        </Section>
      </div>
      <div class="project-side">
        <Section title="Routines" count={p.routines_total} class="project-routines">
          {p.routines.length ? (
            <ul class="ui-list">
              {p.routines.map((r) => (
                <ListRow key={r.id} href={`/routines/${enc(r.id)}`} title={r.name} meta={r.schedule} trailing={routinePill(r)} />
              ))}
            </ul>
          ) : <Empty>No routines for this project.</Empty>}
          {p.routines_total > p.routines.length && <p class="muted small project-more">Showing {p.routines.length} of {p.routines_total} routines.</p>}
        </Section>
        <Section title="Documents" count={p.documents_total} class="project-documents"
          showAll={p.documents_total > docs.length ? { href: `/projects/${enc(p.slug)}/documents`, label: 'All documents' } : undefined}>
          {docs.length ? (
            <ul class="ui-list">
              {docs.map((d) => (
                <ListRow key={d.id} href={`/documents/${enc(d.id)}`} title={d.title}
                  meta={<>{d.kind} · version {d.version} · updated <Time at={d.updated_at} /></>} />
              ))}
            </ul>
          ) : <Empty>No documents. Use New document in the ⋯ menu to add one.</Empty>}
        </Section>
        {p.github.repos > 0 && (
          <Section title="GitHub issues" count={p.github.open_issues_total} class="project-issues"
            showAll={p.github.open_issues_total > p.github.issues.length ? { href: `/tasks?project=${enc(p.slug)}`, label: 'All issues' } : undefined}>
            {p.github.issues.length ? (
              <ul class="ui-list">
                {p.github.issues.map((i) => (
                  <li key={i.id} class="ui-list-row">
                    <a href={i.url} target="_blank" rel="noopener noreferrer">
                      <span class="ui-list-row-copy">
                        <strong>{i.title}</strong>
                        <span class="ui-list-row-meta">{i.repo}#{i.number} · updated {ago(i.updated_at)}</span>
                      </span>
                      <span class="ui-list-row-chevron" aria-hidden="true">↗</span>
                    </a>
                  </li>
                ))}
              </ul>
            ) : <Empty>No open issues in the mapped repositories.</Empty>}
          </Section>
        )}
      </div>
      <Section title={p.description_version ? `Description · version ${p.description_version}` : 'Description'} class="project-description"
        showAll={p.description_version ? { href: `/history/project/${enc(p.id)}`, label: 'Version history' } : undefined}>
        {/* Tap a paragraph to comment on it here (#443: the project page replaces its Reading page). */}
        {p.description
          ? <CommentableText target="project" targetId={p.id} field="description" text={p.description} version={p.description_version}
              versions={`/version/project/${enc(p.id)}`} currentHref={`/projects/${enc(p.id)}`} />
          : <Empty>No description yet.</Empty>}
      </Section>
    </div>
  );
}

/**
 * Edit project (spec 3.4): Name, Stage, Live version, Next version, Current focus, Status note, Owner role,
 * Repositories, Description. "On staging" without a next version is refused next to the field and again above
 * Save (principle 4), and leaving with unsaved input asks first.
 */
function ProjectForm({ project, roles, onSaved, onCancel }: {
  project?: ProjectFull; roles: Named[]; onSaved: (p: { id: string }) => void; onCancel: () => void;
}) {
  const initial = useMemo(() => ({
    name: project?.name ?? '',
    slug: project?.slug ?? '',
    stage: project?.stage ?? '',
    live_version: project?.live_version ?? '',
    next_version: project?.next_version ?? '',
    focus: project?.focus ?? '',
    state: project?.state ?? '',
    owner_role: project?.owner_role ?? '',
    kind: project?.kind ?? 'work',
    repos: (project?.repos ?? []).join('\n'),
    description: project?.description ?? '',
  }), [project]);
  const [f, setF] = useState(initial);
  const act = useAction();
  const nextField = useRef<HTMLInputElement>(null);
  const dirty = (Object.keys(initial) as (keyof typeof initial)[]).some((k) => f[k] !== initial[k]);
  const release = useUnsavedGuard(dirty);
  const set = (k: keyof typeof f) => (e: Event) => setF({ ...f, [k]: (e.currentTarget as HTMLInputElement).value });
  const stageProblem = stageError(f.stage, f.next_version);
  // The server's own refusal of a missing staging version belongs to the same field; other errors show as they are.
  const serverStage = serverStageError(act.error);
  const nextError = stageProblem ?? serverStage;
  const save = (e: Event) => {
    e.preventDefault();
    if (stageProblem) {
      nextField.current?.focus();
      return;
    }
    void act.run(async () => {
      const repos = f.repos.split('\n').map((s) => s.trim()).filter(Boolean);
      const common = {
        name: f.name, focus: f.focus, state: f.state, description: f.description, repos,
        stage: f.stage || null, live_version: f.live_version.trim() || null, next_version: f.next_version.trim() || null,
      };
      const body: Record<string, unknown> = project ? { id: project.id, rev: project.rev, ...common } : { ...common, slug: f.slug || undefined };
      if (f.owner_role !== initial.owner_role) body.owner_role = f.owner_role || null;
      if (!project || f.kind !== initial.kind) body.kind = f.kind;
      const saved = await post<{ id: string }>('/projects', body);
      release();
      onSaved(saved);
    });
  };
  const ownerChoices = [...roles];
  if (project?.owner_role && !roles.some((r) => r.slug === project.owner_role)) {
    ownerChoices.push({ slug: project.owner_role, name: `@${project.owner_role} (archived)` });
  }
  return (
    <form class="stack project-form" onSubmit={save}>
      <div class="grid2">
        <Field label="Name">
          <input value={f.name} onInput={set('name')} required maxLength={200} />
        </Field>
        <Field label="Short id" hint={project ? 'Fixed after creation.' : 'Optional; made from the name.'}>
          <input value={f.slug} onInput={set('slug')} disabled={!!project} pattern="[a-z0-9][a-z0-9-]*" maxLength={50} />
        </Field>
      </div>
      <div class="grid3 project-form-stage">
        <Field label="Stage" hint="The state of the newest version in flight.">
          <select value={f.stage} onChange={set('stage')}>
            <option value="">Not set</option>
            {STAGE_CHOICES.map((s) => <option key={s} value={s}>{stagePill(s).word}</option>)}
          </select>
        </Field>
        <Field label="Live version" hint="For example 1.2.0.">
          <input value={f.live_version} onInput={set('live_version')} maxLength={50} />
        </Field>
        <Field label="Next version" hint={f.stage === 'on_staging' ? 'The version on staging.' : 'The version in flight.'}
          error={nextError} errorId="project-next-version-error">
          <input ref={nextField} value={f.next_version} onInput={set('next_version')} maxLength={50}
            aria-invalid={nextError ? 'true' : undefined} aria-describedby={nextError ? 'project-next-version-error' : undefined} />
        </Field>
      </div>
      <Field label="Current focus">
        <input value={f.focus} onInput={set('focus')} maxLength={1000} />
      </Field>
      <Field label="Status note" hint="Where the project stands right now.">
        <textarea value={f.state} onInput={set('state')} rows={3} />
      </Field>
      <Field label="Owner role">
        <select value={f.owner_role} onChange={set('owner_role')}>
          <option value="">No owner role</option>
          {ownerChoices.map((r) => <option key={r.slug} value={r.slug}>{r.name}</option>)}
        </select>
      </Field>
      <Field label="Kind" hint="A personal project and its tasks, routines and documents appear on Personal, not on Projects or Tasks.">
        <select value={f.kind} onChange={set('kind')}>
          <option value="work">Work</option>
          <option value="personal">Personal</option>
        </select>
      </Field>
      <Field label="Repositories" hint="One owner/name per line. Links only; GitHub issues come from Settings › GitHub.">
        <textarea value={f.repos} onInput={set('repos')} rows={2} />
      </Field>
      <Field label={`Description${project?.description_version ? ` · version ${project.description_version}` : ''}`}>
        <textarea value={f.description} onInput={set('description')} rows={6} />
      </Field>
      {/* Every error again just above Save, where the owner taps (principle 4). */}
      {nextError && <Alert>{nextError}</Alert>}
      {act.error && !serverStage && <Alert>{act.error}</Alert>}
      <div class="row">
        <Button kind="primary" type="submit" busy={act.busy}>{project ? 'Save' : 'Create project'}</Button>
        {/* Cancel discards the input on purpose, so it does not ask. */}
        <Button kind="quiet" onClick={() => { release(); onCancel(); }}>Cancel</Button>
      </div>
    </form>
  );
}
