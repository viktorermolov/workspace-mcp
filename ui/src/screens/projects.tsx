import './projects.css';
import { useMemo, useState } from 'preact/hooks';
import { api, enc, post } from '../api.ts';
import { BrowsePage } from './browse.tsx';
import { ListRow, OverflowMenu, RequestRows, Section } from '../components.tsx';
import { CommentableText } from './text-page.tsx';
import type { RequestList } from '../request-line.ts';
import { taskStatusWord } from '../pills.ts';
import { progressPercent, type ProjectStage, type StageSetter } from '../project-stage.ts';
import { navigate, replaceUrl } from '../router.ts';
import {
  ago, Alert, ArchiveControls, Badge, Button, Empty, Field, Loading, Page, TaskStatusPill, Time,
  useAction, useData, useUnsavedGuard,
} from '../ui.tsx';

type Named = { slug: string; name: string };

/**
 * One row of `GET /api/owner/projects` (slice 7, #476). The stage and version fields are still returned but no
 * longer shown (decision 0014).
 */
export interface ProjectListRow {
  id: string;
  slug: string;
  name: string;
  owner_role: string | null;
  owner_role_name: string | null;
  open: number;
  done: number;
  archived: boolean;
}

// ---------------------------------------------------------------- Projects (spec 3.3)

const EMPTY_PROJECTS = 'No projects yet. Agents add them as they work, or use New project.';

/** A repository named `owner/name` links to it on GitHub; anything else is shown as written. */
const GITHUB_REPO = /^[A-Za-z0-9][A-Za-z0-9-]*\/[A-Za-z0-9._-]+$/;
export function repoHref(repo: string): string | null {
  return GITHUB_REPO.test(repo) ? `https://github.com/${repo}` : null;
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
 * Projects (spec 3.3, #355, #441; decision 0014): every active work project by name, with its tasks and owner
 * role. It is managed from Settings; stages, versions and archived projects are not shown. A table-like list on
 * a computer, one card per project on a phone.
 */
export function ProjectsScreen() {
  const list = useData(() => api<{ projects: ProjectListRow[] }>('/projects'), []);
  // The server still sorts by stage, which is no longer shown, so the list goes by name.
  const shown = [...(list.data?.projects ?? [])]
    .filter((p) => !p.archived)
    .sort((a, b) => a.name.localeCompare(b.name, undefined, { sensitivity: 'base' }));
  const newProject = () => navigate('/projects/new');
  return (
    <Page title="Projects" header="projects" back={{ href: '/settings', label: 'Settings' }}
      actions={<Button kind="primary" onClick={newProject}>New project</Button>}>
      <Loading error={list.error} loading={list.loading && !list.data}>
        {list.data && (shown.length ? (
          <div class="project-table">
            <div class="project-table-head" aria-hidden="true">
              <span>Project</span><span>Tasks</span><span>Owner role</span>
            </div>
            <ul class="project-rows" aria-label="Projects">
              {shown.map((p) => <ProjectRow key={p.id} p={p} />)}
            </ul>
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
  return (
    <li class="project-row">
      <span class="project-cell-name">
        <a class="project-row-link" href={`/projects/${enc(p.slug)}`}><strong>{p.name}</strong></a>
      </span>
      <span class="project-cell-tasks"><Progress name={p.name} slug={p.slug} open={p.open} done={p.done} /></span>
      <span class="project-cell-owner">
        <span class="visually-hidden">Owner role: </span>
        {p.owner_role_name ?? p.owner_role ?? <span class="muted">No owner role</span>}
      </span>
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
  running_version: string | null;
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
 * A project (spec 3.4; decision 0014): Facts (owner role and repository links), Open tasks grouped by status,
 * open requests between agents, Documents, GitHub issues and the Description. The stage, versions, focus, status
 * note and routines are no longer shown. The configured installation project shows the running server version.
 * Two columns on a computer, one on a phone. "Edit project" opens the form
 * on the same page.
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
      back={p?.kind === 'personal' ? '/personal' : { href: '/projects', label: 'Projects' }}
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
              {(p.kind === 'personal' || p.archived) && (
                <div class="project-summary">
                  {p.kind === 'personal' && <Badge>Personal</Badge>}
                  {p.archived && <Badge>Archived</Badge>}
                </div>
              )}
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

/** Each repository as a link to it on GitHub when it is written `owner/name`. */
function RepoLinks({ repos }: { repos: string[] }) {
  if (!repos.length) return <span class="muted">None</span>;
  return (
    <ul class="project-repos">
      {repos.map((r) => {
        const href = repoHref(r);
        return <li key={r}>{href ? <a href={href} target="_blank" rel="noopener noreferrer">{r}</a> : <span class="wrap">{r}</span>}</li>;
      })}
    </ul>
  );
}

function ProjectPage({ p, roleName }: { p: ProjectFull; roleName: (slug: string) => string }) {
  const groups = OPEN_GROUPS
    .map((status) => ({ status, rows: p.open_task_preview.filter((t) => t.status === status) }))
    .filter((g) => g.rows.length > 0);
  const docs = p.documents.slice(0, PAGE_ROWS);
  return (
    <div class="project-page">
      <section class="card project-facts" aria-labelledby="project-facts-title">
        <h2 id="project-facts-title" class="visually-hidden">Facts</h2>
        <dl class="project-fact-list">
          <Fact label="Owner role">
            {p.owner_role ? <a href={`/roles/${enc(p.owner_role)}`}>{roleName(p.owner_role)}</a> : <span class="muted">No owner role</span>}
          </Fact>
          <Fact label="Repositories"><RepoLinks repos={p.repos} /></Fact>
          {p.running_version && <Fact label="Running version">{p.running_version}</Fact>}
        </dl>
      </section>
      {/* Sections in the phone order of spec 3.4; on a computer, grid areas place them in two columns. */}
      <div class="project-lead">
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
 * Edit project (spec 3.4; decision 0014): Name, Owner role, Kind, Repositories, Description. The stage, versions,
 * focus and status note are not edited here and a save leaves them as they are. Leaving with unsaved input asks
 * first.
 */
function ProjectForm({ project, roles, onSaved, onCancel }: {
  project?: ProjectFull; roles: Named[]; onSaved: (p: { id: string }) => void; onCancel: () => void;
}) {
  const initial = useMemo(() => ({
    name: project?.name ?? '',
    slug: project?.slug ?? '',
    owner_role: project?.owner_role ?? '',
    kind: project?.kind ?? 'work',
    repos: (project?.repos ?? []).join('\n'),
    description: project?.description ?? '',
  }), [project]);
  const [f, setF] = useState(initial);
  const act = useAction();
  const dirty = (Object.keys(initial) as (keyof typeof initial)[]).some((k) => f[k] !== initial[k]);
  const release = useUnsavedGuard(dirty);
  const set = (k: keyof typeof f) => (e: Event) => setF({ ...f, [k]: (e.currentTarget as HTMLInputElement).value });
  const save = (e: Event) => {
    e.preventDefault();
    void act.run(async () => {
      const repos = f.repos.split('\n').map((s) => s.trim()).filter(Boolean);
      const common = { name: f.name, description: f.description, repos };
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
      <Field label="Owner role">
        <select value={f.owner_role} onChange={set('owner_role')}>
          <option value="">No owner role</option>
          {ownerChoices.map((r) => <option key={r.slug} value={r.slug}>{r.name}</option>)}
        </select>
      </Field>
      <Field label="Kind" hint="A personal project and its tasks and documents appear on Personal, not on Projects or Tasks.">
        <select value={f.kind} onChange={set('kind')}>
          <option value="work">Work</option>
          <option value="personal">Personal</option>
        </select>
      </Field>
      <Field label="Repositories" hint="One owner/name per line; each links to it on GitHub. GitHub issues come from Settings › GitHub.">
        <textarea value={f.repos} onInput={set('repos')} rows={2} />
      </Field>
      <Field label={`Description${project?.description_version ? ` · version ${project.description_version}` : ''}`}>
        <textarea value={f.description} onInput={set('description')} rows={6} />
      </Field>
      {/* Every error again just above Save, where the owner taps (principle 4). */}
      {act.error && <Alert>{act.error}</Alert>}
      <div class="row">
        <Button kind="primary" type="submit" busy={act.busy}>{project ? 'Save' : 'Create project'}</Button>
        {/* Cancel discards the input on purpose, so it does not ask. */}
        <Button kind="quiet" onClick={() => { release(); onCancel(); }}>Cancel</Button>
      </div>
    </form>
  );
}
