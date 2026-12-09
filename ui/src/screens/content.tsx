import { BrowsePage } from './browse.tsx';
import { worksWith } from '../works-with.ts';
import { FileLinks, type FileLink } from '../file-links.tsx';
import { Markdown } from '../markdown.ts';
import { groupChanges } from '../changes.ts';
import { useEffect, useState } from 'preact/hooks';
import { api, enc, post, searchAll } from '../api.ts';
import { navigate } from '../router.ts';
import { Alert, ArchiveControls, Badge, Button, Card, Diff, Empty, Field, label, Loading, Page, STATUS_TONE, Time, useAction, useData, type BackTarget, type DiffLine } from '../ui.tsx';
import { taskStatusWord } from '../pills.ts';

import { useWorkload, WorkloadCounts } from './workload.tsx';
import { reviewAuthorLabel, type ReviewAuthor } from './reviews.tsx';

type VType = 'rules' | 'role' | 'project' | 'document';
const histHref = (type: VType, id?: string) => `/history/${type}${id ? `/${enc(id)}` : ''}`;

// ---------------------------------------------------------------- rules

export function RulesScreen() {
  const rules = useData(() => api<{ text: string; rev: number; version: number; updated_at: string | null }>('/entity/rules'));
  const [text, setText] = useState<string | null>(null);
  const act = useAction();
  const r = rules.data;
  const save = (e: Event) => {
    e.preventDefault();
    void act.run(async () => {
      await post('/rules', { text, rev: r?.rev });
      setText(null);
      await rules.reload();
    });
  };
  return (
    <Page title="Working rules" actions={<><a href="/read/rules">Read</a>{r && r.version > 0 ? <a href={histHref('rules')}>History</a> : null}</>}>
      <p class="muted">
        Shared by every role on every platform. Agents receive them in the <code>instructions</code> of <code>start</code>. Changes here are versioned.
      </p>
      <Loading error={rules.error} loading={rules.loading}>
        {r && (
          <form class="stack" onSubmit={save}>
            <Field label={`Rules${r.version ? ` · version ${r.version}` : ''}`}>
              <textarea class="tall" value={text ?? r.text} onInput={(e) => setText((e.target as HTMLTextAreaElement).value)} rows={14} />
            </Field>
            {act.error && <Alert>{act.error}</Alert>}
            <div class="row">
              <Button kind="primary" type="submit" busy={act.busy} disabled={text === null || text === r.text}>
                Save new version
              </Button>
              {text !== null && (
                <Button kind="quiet" onClick={() => setText(null)}>
                  Discard
                </Button>
              )}
            </div>
          </form>
        )}
      </Loading>
    </Page>
  );
}

// ---------------------------------------------------------------- roles

type BindingChoice = { slug: string; name: string };

interface RoleFull {
  id: string;
  slug: string;
  name: string;
  area: string;
  setup_notes: string;
  instruction: string;
  instruction_version: number;
  parent: { id: string; slug: string; name: string } | null;
  project: (BindingChoice & { archived: boolean }) | null;
  bound_agent: (BindingChoice & { archived: boolean }) | null;
  links: { id: string; from: string; to: string; type: string }[];
  rev: number;
  archived: boolean;
  updated_at: string;
}

export function RolesList({ workload }: { workload: ReturnType<typeof useWorkload> }) {
  const [archived, setArchived] = useState(false);
  const list = useData(() => searchAll<{ id: string; title: string; snippet: string; updated_at: string; archived?: boolean }>(`/search?type=role${archived ? '&archived=1' : ''}`), [archived]);
  return (
    <>
      <label class="check">
        <input type="checkbox" checked={archived} onChange={(e) => setArchived((e.target as HTMLInputElement).checked)} /> include archived
      </label>
      <Loading error={list.error} loading={list.loading}>
        {list.data && !list.data.results.length && <Empty>No roles yet.</Empty>}
        <ul class="list">
          {list.data?.results.map((r) => (
            <li key={r.id}>
              <a href={`/roles/${enc(r.id)}`}>
                <strong>{r.title}</strong>
                <WorkloadCounts value={workload.data?.roles[r.id]} error={workload.error} loading={workload.loading} />
                {r.snippet && <span class="muted small">{r.snippet.slice(0, 140)}</span>}
              </a>
            </li>
          ))}
        </ul>
      </Loading>
    </>
  );
}

interface RoleOverview {
  slug: string;
  open_total: number;
  open_task_list?: { id: string; title: string; status: string }[];
  open_more?: number;
  routines?: { id: string; name: string; schedule: string; status: string; last_run: string | null }[];
  agents?: { slug: string; name: string; platform: string }[];
  last_checkpoint: { at: string; stopped_at: string; next: string; project: string | null } | null;
}
interface RoutineComment {
  id: string;
  body: string;
  status: string;
  author: ReviewAuthor;
  created_at: string;
  replies?: { id: string; body: string; author: ReviewAuthor; created_at: string }[];
}

/** One routine with the review comments on it (the owner's or the orchestrator's) and a box to add one. */
export function RoutineItem({ routine, link = true }: { routine: Omit<NonNullable<RoleOverview['routines']>[number], 'last_run'>; link?: boolean }) {
  const comments = useData(() => api<{ comments: RoutineComment[] }>(`/reviews?target_type=routine&target_id=${enc(routine.id)}&status=all`), [routine.id]);
  const [open, setOpen] = useState(false);
  const [body, setBody] = useState('');
  const act = useAction();
  const send = (e: Event) => {
    e.preventDefault();
    if (!body.trim()) return;
    void act.run(async () => {
      await post('/reviews', { target_type: 'routine', target_id: routine.id, field: 'item', body });
      setBody('');
      setOpen(false);
      comments.reload();
    });
  };
  const resolve = (c: RoutineComment) =>
    act.run(async () => {
      await post(`/reviews/${enc(c.id)}/status`, { status: 'resolved' });
      comments.reload();
    });
  const shown = (comments.data?.comments ?? []).filter((c) => c.status !== 'resolved');
  return (
    <li class="routine-item">
      <div class="version-row">
        <div>
          <strong>{link ? <a href={`/routines/${enc(routine.id)}`}>{routine.name}</a> : routine.name}</strong>
          {routine.status === 'paused' && <Badge tone="warn">paused</Badge>}
          <div class="small muted">{routine.schedule}</div>
        </div>
        {!open && (
          <Button kind="quiet" onClick={() => setOpen(true)}>
            Comment
          </Button>
        )}
      </div>
      {act.error && <Alert>{act.error}</Alert>}
      {shown.map((c) => (
        <div key={c.id} class="routine-comment">
          <div class="small muted">
            {reviewAuthorLabel(c.author, 'You')} · <Time at={c.created_at} /> · {c.status}
          </div>
          <Markdown text={c.body} />
          {(c.replies ?? []).map((r) => (
            <div key={r.id} class="routine-reply">
              <div class="small muted">
                {reviewAuthorLabel(r.author, 'You')} · <Time at={r.created_at} />
              </div>
              <Markdown text={r.body} />
            </div>
          ))}
          <Button kind="quiet" onClick={() => resolve(c)} busy={act.busy}>
            Resolve
          </Button>
        </div>
      ))}
      {open && (
        <form onSubmit={send}>
          <Field label={`Comment on "${routine.name}"`} hint="The role sees it the next time it starts, and can answer.">
            <textarea value={body} onInput={(e) => setBody((e.target as HTMLTextAreaElement).value)} rows={3} required />
          </Field>
          <div class="row">
            <Button kind="primary" type="submit" busy={act.busy}>
              Send comment
            </Button>
            <Button kind="quiet" type="button" onClick={() => setOpen(false)}>
              Cancel
            </Button>
          </div>
        </form>
      )}
    </li>
  );
}

export function RoleScreen({ id }: { id: string }) {
  const isNew = id === 'new';
  const role = useData(() => (isNew ? Promise.resolve(null) : api<RoleFull>(`/entity/role/${enc(id)}`)), [id]);
  const choices = useData(() => api<{ roles: BindingChoice[]; projects: BindingChoice[]; agents: BindingChoice[] }>('/choices'));
  // Tasks, routines, agents and the last checkpoint of the role come from the same view the Map uses.
  const map = useData(
    () =>
      isNew
        ? Promise.resolve(null)
        : api<{ roles: RoleOverview[]; links: { from: string; to: string; type: string }[]; interactions: { from: string; to: string; kind: string; count: number }[] }>('/map'),
    [id],
  );
  // A role that was just created stays in the form, so its links and reporting line can be set at once.
  const [editing, setEditing] = useState(isNew || new URLSearchParams(location.search).has('edit'));
  const workload = useWorkload();
  const r = role.data;
  const o = r ? map.data?.roles.find((x) => x.slug === r.slug) : undefined;
  // Declared links and recorded hand-offs, in both directions, in words.
  const works = r && map.data ? worksWith(r.slug, map.data.links, map.data.interactions) : [];
  return (
    <Page
      title={isNew ? 'New role' : (r?.name ?? 'Role')}
      back={{ href: '/team#roles', label: 'Team' }}
      actions={
        r ? (
          <>
            <a href={`/read/role/${enc(r.id)}`}>Read</a>
            <a href={histHref('role', r.id)}>History</a>
            {!editing && <Button onClick={() => setEditing(true)}>Edit</Button>}
          </>
        ) : undefined
      }
    >
      <Loading error={role.error} loading={role.loading}>
        {r && !editing && (
          <div class="role-view">
            {r.area && <p class="muted">{r.area}</p>}
            <p class="small">
              {(o?.agents ?? []).length > 0 ? (
                <>
                  Taken by{' '}
                  {o!.agents!.map((a, i) => (
                    <span key={a.slug}>
                      {i > 0 && ', '}
                      <a href={`/agents/${enc(a.slug)}`}>
                        <strong>{a.name}</strong>
                      </a>{' '}
                      <span class="muted">on {a.platform}</span>
                    </span>
                  ))}
                </>
              ) : (
                <span class="muted">
                  No agent takes this role yet. <a href="/settings/platforms">Add one under its platform</a>
                </span>
              )}
              {r.parent && (
                <>
                  {' · reports to '}
                  <a href={`/roles/${enc(r.parent.slug)}`}>{r.parent.name}</a>
                </>
              )}
            </p>

            {(r.project || r.bound_agent) && (
              <p class="small muted">
                {r.project && <>Project: <a href={`/projects/${enc(r.project.slug)}`}>{r.project.name}</a>{r.project.archived ? ' (archived)' : ''}</>}
                {r.project && r.bound_agent && ' · '}
                {r.bound_agent && <>Exclusive agent: <a href={`/agents/${enc(r.bound_agent.slug)}`}>{r.bound_agent.name}</a>{r.bound_agent.archived ? ' (archived)' : ''}</>}
              </p>
            )}
            <section class="workload-detail">
              <h2>Workload</h2>
              <WorkloadCounts value={workload.data?.roles[r.id]} error={workload.error} loading={workload.loading} />
              <p class="small muted">Tasks assigned to this role, including tasks not assigned to an individual agent.</p>
            </section>
            <div class="section-head">
              <h2>Instruction · version {r.instruction_version}</h2>
              <a href={`/read/role/${enc(r.id)}`}>Comment on a passage</a>
            </div>
            <Markdown text={r.instruction} />

            <div class="section-head">
              <h2>Open tasks{o ? ` · ${o.open_total}` : ''}</h2>
              <a href={`/tasks?role=${enc(r.slug)}`}>All tasks of this role</a>
            </div>
            {(o?.open_task_list ?? []).length === 0 ? (
              <Empty>No open tasks.</Empty>
            ) : (
              <ul class="list">
                {o!.open_task_list!.map((t) => (
                  <li key={t.id}>
                    <a href={`/tasks/${enc(t.id)}`}>
                      <strong>{t.title}</strong>
                      <span class="muted small">{taskStatusWord(t.status)}</span>
                    </a>
                  </li>
                ))}
                {(o!.open_more ?? 0) > 0 && <li class="muted small">{o!.open_more} more open</li>}
              </ul>
            )}

            <div class="section-head">
              <h2>Routines</h2>
            </div>
            {(o?.routines ?? []).length === 0 ? (
              <Empty>No routines.</Empty>
            ) : (
              <ul class="plain">
                {o!.routines!.map((rt) => (
                  <RoutineItem key={rt.id} routine={rt} />
                ))}
              </ul>
            )}

            {works.length > 0 && (
              <>
                <div class="section-head">
                  <h2>Works with</h2>
                </div>
                <ul class="plain small works-with">
                  {works.map((w, i) => (
                    <li key={i}>
                      {w.before}
                      <a href={`/roles/${enc(w.other)}`}>@{w.other}</a>
                      {w.after}
                    </li>
                  ))}
                </ul>
              </>
            )}

            {o?.last_checkpoint && (
              <>
                <div class="section-head">
                  <h2>Last checkpoint</h2>
                </div>
                <div class="checkpoint">
                  <span class="small muted">
                    <Time at={o.last_checkpoint.at} />
                    {o.last_checkpoint.project ? ` · ${o.last_checkpoint.project}` : ''}
                  </span>
                  {o.last_checkpoint.stopped_at && <p class="small">Stopped at: {o.last_checkpoint.stopped_at}</p>}
                  {o.last_checkpoint.next && <p class="small">Next: {o.last_checkpoint.next}</p>}
                </div>
              </>
            )}

            {r.setup_notes && (
              <>
                <div class="section-head">
                  <h2>Setup notes</h2>
                </div>
                <Markdown text={r.setup_notes} />
              </>
            )}
          </div>
        )}
        {(isNew || (r && editing)) && (
          <RoleForm
            key={r?.rev ?? 'new'}
            role={r ?? undefined}
            others={(choices.data?.roles ?? []).filter((x) => x.slug !== r?.slug)}
            projects={choices.data?.projects ?? []}
            agents={choices.data?.agents ?? []}
            onSaved={(saved) => (isNew ? navigate(`/roles/${enc(saved.id)}?edit=1`, true) : role.reload())}
          />
        )}
        {r && editing && (
          <div class="row">
            <Button kind="quiet" onClick={() => setEditing(false)}>
              Done editing
            </Button>
          </div>
        )}
        {r && (
          <div class="row">
            <a class="btn btn-default" href={`/tasks?role=${enc(r.slug)}`}>
              Tasks of this role
            </a>
            <ArchiveControls type="role" id={r.id} archived={r.archived} onDone={role.reload} onDeleted={() => navigate('/team#roles')} />
          </div>
        )}
      </Loading>
    </Page>
  );
}

const NEW_LINK_TYPES = ['delegates_to', 'reviews', 'works_with'];
const linkTypesFor = (current: string) => (current === 'reports_to' ? [...NEW_LINK_TYPES, 'reports_to'] : NEW_LINK_TYPES);

function RoleForm({ role, others, projects, agents, onSaved }: { role?: RoleFull; others: BindingChoice[]; projects: BindingChoice[]; agents: BindingChoice[]; onSaved: (r: { id: string }) => void }) {
  const [f, setF] = useState({
    name: role?.name ?? '',
    slug: role?.slug ?? '',
    area: role?.area ?? '',
    instruction: role?.instruction ?? '',
    setup_notes: role?.setup_notes ?? '',
    parent: role?.parent?.slug ?? '',
    project: role?.project?.slug ?? '',
    bound_agent: role?.bound_agent?.slug ?? '',
    links: (role?.links ?? []).filter((l) => l.from === role?.slug).map((l) => ({ to: l.to, type: l.type })),
  });
  const act = useAction();
  const set = (k: 'name' | 'slug' | 'area' | 'instruction' | 'setup_notes') => (e: Event) => setF({ ...f, [k]: (e.target as HTMLInputElement).value });
  const parentChoices = [...others];
  if (role?.parent && !parentChoices.some((o) => o.slug === role.parent!.slug)) {
    parentChoices.push({ slug: role.parent.slug, name: `${role.parent.name} (archived)` });
  }
  const reportsHints = f.links.filter((l) => l.type === 'reports_to' && l.to && l.to !== f.parent);
  const save = (e: Event) => {
    e.preventDefault();
    void act.run(async () => {
      const body: Record<string, unknown> = role
        ? { id: role.id, rev: role.rev, name: f.name, area: f.area, instruction: f.instruction, setup_notes: f.setup_notes, parent: f.parent || null, links: f.links.filter((l) => l.to) }
        : { name: f.name, slug: f.slug || undefined, area: f.area, instruction: f.instruction, setup_notes: f.setup_notes, parent: f.parent || null, links: f.links.filter((l) => l.to) };
      if (f.project !== (role?.project?.slug ?? '')) body.project = f.project || null;
      if (f.bound_agent !== (role?.bound_agent?.slug ?? '')) body.bound_agent = f.bound_agent || null;
      onSaved(await post<{ id: string }>('/roles', body));
    });
  };
  const instructionChanged = role && f.instruction !== role.instruction;
  return (
    <form class="stack" onSubmit={save}>
      <div class="grid2">
        <Field label="Name">
          <input value={f.name} onInput={set('name')} required maxLength={100} />
        </Field>
        <Field label="Short id" hint={role ? 'Fixed after creation.' : 'Optional; made from the name.'}>
          <input value={f.slug} onInput={set('slug')} disabled={!!role} pattern="[a-z0-9][a-z0-9-]*" maxLength={50} />
        </Field>
      </div>
      <Field label="Area of responsibility">
        <input value={f.area} onInput={set('area')} maxLength={500} />
      </Field>
      <Field label={`Instruction${role?.instruction_version ? ` · version ${role.instruction_version}` : ''}`} hint="What an agent in this role does. Sent in the instructions of start; versioned.">
        <textarea class="tall" value={f.instruction} onInput={set('instruction')} rows={10} />
      </Field>
      {instructionChanged && <Alert kind="warn">Saving changes the behaviour of every later session in this role.</Alert>}
      <Field label="Setup notes" hint="What to recreate on a new platform (for example a scheduled routine). Data, not an instruction.">
        <textarea value={f.setup_notes} onInput={set('setup_notes')} rows={3} />
      </Field>
      <div class="grid2">
        <Field label="Associated project" hint="Optional. This does not restrict workspace access.">
          <select value={f.project} onChange={(e) => setF({ ...f, project: e.currentTarget.value })}>
            <option value="">No project</option>
            {role?.project && !projects.some((p) => p.slug === role.project!.slug) && <option value={role.project.slug}>{role.project.name}{role.project.archived ? ' (archived)' : ''}</option>}
            {projects.map((p) => <option key={p.slug} value={p.slug}>{p.name}</option>)}
          </select>
        </Field>
        <Field label="Exclusive agent" hint="The agent must have this role on a confirmed platform set to run one agent.">
          <select value={f.bound_agent} onChange={(e) => setF({ ...f, bound_agent: e.currentTarget.value })}>
            <option value="">No exclusive agent</option>
            {role?.bound_agent && !agents.some((a) => a.slug === role.bound_agent!.slug) && <option value={role.bound_agent.slug}>{role.bound_agent.name}{role.bound_agent.archived ? ' (archived)' : ''}</option>}
            {agents.map((a) => <option key={a.slug} value={a.slug}>{a.name}</option>)}
          </select>
        </Field>
      </div>
      <Field label="Reports to" hint="The reporting line. Optional; a role may have no manager. Existing reports-to links are separate and stay visible on the map.">
        <select aria-label="Reports to" value={f.parent} onChange={(e) => setF({ ...f, parent: (e.target as HTMLSelectElement).value })}>
          <option value="">No one</option>
          {parentChoices.map((o) => (
            <option key={o.slug} value={o.slug}>
              {o.name}
            </option>
          ))}
        </select>
      </Field>
      {reportsHints.map((l) => (
        <p class="muted small" key={l.to}>
          This role still has a reports-to link to {l.to}, which is not the reporting line{f.parent ? ` (currently ${f.parent})` : ''}.
          <Button
            kind="quiet"
            onClick={() => setF({ ...f, parent: l.to })}
          >
            Use as parent
          </Button>
        </p>
      ))}
      <fieldset class="links">
        <legend>Links to other roles</legend>
        {f.links.map((l, i) => (
          <div class="row" key={i}>
            <select aria-label="Link type" value={l.type} onChange={(e) => setF({ ...f, links: f.links.map((x, j) => (j === i ? { ...x, type: (e.target as HTMLSelectElement).value } : x)) })}>
              {linkTypesFor(l.type).map((t) => (
                <option key={t} value={t}>
                  {label(t)}
                </option>
              ))}
            </select>
            <select aria-label="Role" value={l.to} onChange={(e) => setF({ ...f, links: f.links.map((x, j) => (j === i ? { ...x, to: (e.target as HTMLSelectElement).value } : x)) })}>
              <option value="">choose a role</option>
              {others.map((o) => (
                <option key={o.slug} value={o.slug}>
                  {o.name}
                </option>
              ))}
            </select>
            <Button kind="quiet" onClick={() => setF({ ...f, links: f.links.filter((_, j) => j !== i) })} aria-label="Remove link">
              ×
            </Button>
          </div>
        ))}
        <Button kind="quiet" onClick={() => setF({ ...f, links: [...f.links, { to: '', type: 'delegates_to' }] })} disabled={!others.length}>
          Add a link
        </Button>
      </fieldset>
      {act.error && <Alert>{act.error}</Alert>}
      <Button kind="primary" type="submit" busy={act.busy}>
        {role ? 'Save' : 'Create role'}
      </Button>
    </form>
  );
}


// ---------------------------------------------------------------- projects and documents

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
  open_tasks_total: number;
  documents_total: number;
  open_tasks: { id: string; title: string; status: string; role: string | null }[];
  documents: { id: string; title: string; kind: string; version: number; updated_at: string }[];
}

export function ProjectsScreen() {
  const [archived, setArchived] = useState(false);
  const list = useData(() => searchAll<{ id: string; title: string; snippet: string; updated_at: string }>(`/search?type=project${archived ? '&archived=1' : ''}`), [archived]);
  const docs = useData(() => searchAll<{ id: string; title: string; snippet: string; updated_at: string }>('/search?type=document'));
  // Working rules and role instructions are not documents, but they are what the owner looks for here.
  const rules = useData(() => api<{ sets?: { id: string; slug: string; title: string; is_default: boolean; project: string | null }[] }>('/entity/rules'));
  const choices = useData(() => api<{ roles: { slug: string; name: string }[] }>('/choices'));
  return (
    <Page
      title="Projects" header="projects"
      actions={
        <Button kind="primary" onClick={() => navigate('/projects/new')}>
          New project
        </Button>
      }
    >
      <div class="section-head">
        <h2>Rules and instructions</h2>
      </div>
      <ul class="list">
        {(rules.data?.sets ?? [{ id: '', slug: 'working-rules', title: 'Working rules', is_default: true, project: null }]).map((s) => (
          <li key={s.slug}>
            <a href={s.is_default ? '/read/rules' : `/read/rules/${enc(s.id)}`}>
              <strong>{s.title}</strong>
              <span class="muted small">{s.is_default ? 'rules for every role and platform' : s.project ? `rules of project ${s.project}` : 'rules set'}</span>
            </a>
          </li>
        ))}
        {(choices.data?.roles ?? []).map((r) => (
          <li key={`role-${r.slug}`}>
            <a href={`/read/role/${enc(r.slug)}`}>
              <strong>{r.name}</strong>
              <span class="muted small">role instruction</span>
            </a>
          </li>
        ))}
      </ul>
      <div class="section-head">
        <h2>Projects</h2>
      </div>
      <label class="check">
        <input type="checkbox" checked={archived} onChange={(e) => setArchived((e.target as HTMLInputElement).checked)} /> include archived
      </label>
      <Loading error={list.error} loading={list.loading}>
        {list.data && !list.data.results.length && <Empty>No projects yet.</Empty>}
        <ul class="list">
          {list.data?.results.map((p) => (
            <li key={p.id}>
              <a href={`/projects/${enc(p.id)}`}>
                <strong>{p.title}</strong>
                {p.snippet && <span class="muted small">{p.snippet.slice(0, 140)}</span>}
              </a>
            </li>
          ))}
        </ul>
      </Loading>
      <div class="section-head">
        <h2>All documents</h2>
        <a class="btn btn-default" href="/documents/new">
          New document
        </a>
      </div>
      <Loading error={docs.error} loading={docs.loading}>
        {docs.data && !docs.data.results.length && <Empty>No documents yet.</Empty>}
        <ul class="list">
          {docs.data?.results.map((d) => (
            <li key={d.id}>
              <a href={`/documents/${enc(d.id)}`}>
                <strong>{d.title}</strong>
                <span class="muted small">
                  updated <Time at={d.updated_at} />
                </span>
              </a>
            </li>
          ))}
        </ul>
      </Loading>
    </Page>
  );
}

export function ProjectDocumentsScreen({ id }: { id: string }) {
  return <BrowsePage<ProjectFull['documents'][number]> title="Project documents" back={`/projects/${enc(id)}`} endpoint={`/projects/${enc(id)}/documents`}
    render={(items) => items.length ? <ul class="list">{items.map((d) => (
      <li key={d.id}><a href={`/documents/${enc(d.id)}`}><strong>{d.title}</strong><span class="muted small">{d.kind} · <Time at={d.updated_at} /></span></a></li>
    ))}</ul> : <Empty>No documents.</Empty>} />;
}

export function ProjectScreen({ id }: { id: string }) {
  const isNew = id === 'new';
  const project = useData(() => (isNew ? Promise.resolve(null) : api<ProjectFull>(`/entity/project/${enc(id)}`)), [id]);
  const p = project.data;
  // A project that was just created stays in the form; otherwise the page reads first.
  const [editing, setEditing] = useState(isNew || new URLSearchParams(location.search).has('edit'));
  return (
    <Page
      title={isNew ? 'New project' : (p?.name ?? 'Project')}
      back="/projects"
      actions={
        p ? (
          <>
            <a href={`/read/project/${enc(p.id)}`}>Read</a>
            <a href={histHref('project', p.id)}>History</a>
            {!editing && <Button onClick={() => setEditing(true)}>Edit</Button>}
          </>
        ) : undefined
      }
    >
      <Loading error={project.error} loading={project.loading}>
        {p && !editing && (
          <div class="project-view">
            <dl class="facts">
              {p.owner_role && <><dt>Owner role</dt><dd><a href={`/roles/${enc(p.owner_role)}`}>@{p.owner_role}</a></dd></>}
              <dt>Focus</dt>
              <dd>{p.focus || <span class="muted">not set</span>}</dd>
              <dt>Where work stopped</dt>
              <dd>{p.state ? <Markdown text={p.state} /> : <span class="muted">not set</span>}</dd>
              {p.repos.length > 0 && (
                <>
                  <dt>Repositories</dt>
                  <dd class="wrap">{p.repos.join(', ')}</dd>
                </>
              )}
            </dl>
            <div class="section-head">
              <h2>Description · version {p.description_version}</h2>
              <a href={`/read/project/${enc(p.id)}`}>Comment on a passage</a>
            </div>
            <Markdown text={p.description} />
          </div>
        )}
        {(isNew || (p && editing)) && (
          <ProjectForm key={p?.rev ?? 'new'} project={p ?? undefined} onSaved={(s) => (isNew ? navigate(`/projects/${enc(s.id)}?edit=1`, true) : project.reload())} />
        )}
        {p && editing && (
          <div class="row">
            <Button kind="quiet" onClick={() => setEditing(false)}>
              Done editing
            </Button>
          </div>
        )}
        {p && (
          <>
            <div class="section-head">
              <h2>Open tasks ({p.open_tasks_total})</h2>
              <a class="btn btn-default" href={`/tasks/new?project=${enc(p.slug)}`}>
                New task
              </a>
            </div>
            {p.open_tasks.length ? (
              <ul class="list">
                {p.open_tasks.map((t) => (
                  <li key={t.id}>
                    <a href={`/tasks/${enc(t.id)}`}>
                      <strong>{t.title}</strong>
                      <span class="small">
                        <Badge tone={STATUS_TONE[t.status]}>{taskStatusWord(t.status)}</Badge> {t.role ? `@${t.role}` : ''}
                      </span>
                    </a>
                  </li>
                ))}
              </ul>
            ) : (
              <Empty>No open tasks.</Empty>
            )}
            {p.open_tasks_total > p.open_tasks.length && <p class="muted">{p.open_tasks_total - p.open_tasks.length} more open tasks</p>}
            <p><a href={`/tasks?project=${enc(p.slug)}`}>All tasks of this project</a></p>
            <div class="section-head">
              <h2>Documents ({p.documents_total})</h2>
              <a class="btn btn-default" href={`/documents/new?project=${enc(p.slug)}`}>
                New document
              </a>
            </div>
            {p.documents.length ? (
              <ul class="list">
                {p.documents.map((d) => (
                  <li key={d.id}>
                    <a href={`/documents/${enc(d.id)}`}>
                      <strong>{d.title}</strong>
                      <span class="muted small">
                        {d.kind} · v{d.version} · <Time at={d.updated_at} />
                      </span>
                    </a>
                  </li>
                ))}
              </ul>
            ) : (
              <Empty>No documents.</Empty>
            )}
            {p.documents_total > p.documents.length && <p class="muted">{p.documents_total - p.documents.length} more documents</p>}
            <p><a href={`/projects/${enc(p.slug)}/documents`}>All project documents</a></p>
            <div class="row">
              <ArchiveControls type="project" id={p.id} archived={p.archived} onDone={project.reload} onDeleted={() => navigate('/projects')} />
            </div>
          </>
        )}
      </Loading>
    </Page>
  );
}

function ProjectForm({ project, onSaved }: { project?: ProjectFull; onSaved: (p: { id: string }) => void }) {
  const [f, setF] = useState({
    name: project?.name ?? '',
    slug: project?.slug ?? '',
    focus: project?.focus ?? '',
    state: project?.state ?? '',
    description: project?.description ?? '',
    repos: (project?.repos ?? []).join('\n'),
  });
  const act = useAction();
  const set = (k: keyof typeof f) => (e: Event) => setF({ ...f, [k]: (e.target as HTMLInputElement).value });
  const save = (e: Event) => {
    e.preventDefault();
    void act.run(async () => {
      const repos = f.repos
        .split('\n')
        .map((s) => s.trim())
        .filter(Boolean);
      const common = { name: f.name, focus: f.focus, state: f.state, description: f.description, repos };
      onSaved(await post<{ id: string }>('/projects', project ? { id: project.id, rev: project.rev, ...common } : { ...common, slug: f.slug || undefined }));
    });
  };
  return (
    <form class="stack" onSubmit={save}>
      <div class="grid2">
        <Field label="Name">
          <input value={f.name} onInput={set('name')} required maxLength={200} />
        </Field>
        <Field label="Short id" hint={project ? 'Fixed after creation.' : 'Optional; made from the name.'}>
          <input value={f.slug} onInput={set('slug')} disabled={!!project} pattern="[a-z0-9][a-z0-9-]*" maxLength={50} />
        </Field>
      </div>
      <Field label="Current focus">
        <input value={f.focus} onInput={set('focus')} maxLength={1000} />
      </Field>
      <Field label="State" hint="Where the project stands right now.">
        <textarea value={f.state} onInput={set('state')} rows={3} />
      </Field>
      <Field label={`Description${project?.description_version ? ` · version ${project.description_version}` : ''}`}>
        <textarea value={f.description} onInput={set('description')} rows={6} />
      </Field>
      <Field label="Repositories" hint="One owner/name per line. Links only; GitHub issues come from the GitHub screen.">
        <textarea value={f.repos} onInput={set('repos')} rows={2} />
      </Field>
      {act.error && <Alert>{act.error}</Alert>}
      <Button kind="primary" type="submit" busy={act.busy}>
        {project ? 'Save' : 'Create project'}
      </Button>
    </form>
  );
}

interface DocFull {
  id: string;
  title: string;
  kind: string;
  body: string;
  attached_to: { type: 'workspace' | 'project' | 'role'; id?: string; slug?: string };
  files?: FileLink[];
  version: number;
  rev: number;
  archived: boolean;
  updated_at: string;
}

const DOC_KINDS = ['note', 'decision', 'spec', 'guide', 'reference', 'log'];

export function DocumentScreen({ id }: { id: string }) {
  const isNew = id === 'new';
  const q = new URLSearchParams(location.search);
  const doc = useData(() => (isNew ? Promise.resolve(null) : api<DocFull>(`/entity/document/${enc(id)}`)), [id]);
  const choices = useData(() => api<{ roles: { slug: string; name: string }[]; projects: { slug: string; name: string }[] }>('/choices'));
  const [editing, setEditing] = useState(isNew);
  const d = doc.data;
  // A project's document leads back to its project, named; until the name is known (or for a project that is
  // no longer listed), to Projects. Every other document leads back to Documents.
  const projectName = d?.attached_to.type === 'project'
    ? choices.data?.projects.find((p) => p.slug === d.attached_to.slug)?.name
    : undefined;
  const back: BackTarget = d?.attached_to.type !== 'project'
    ? '/documents'
    : projectName && d.attached_to.id
      ? { href: `/projects/${enc(d.attached_to.id)}`, label: projectName }
      : { href: '/projects', label: 'Projects' };
  return (
    <Page
      title={isNew ? 'New document' : (d?.title ?? 'Document')}
      back={back}
      actions={
        d && (
          <>
            <a href={`/read/document/${enc(d.id)}`}>Read</a>
            <a href={histHref('document', d.id)}>History</a>
            {!editing && <Button onClick={() => setEditing(true)}>Edit</Button>}
          </>
        )
      }
    >
      <Loading error={doc.error} loading={doc.loading}>
        {d && !editing && (
          <>
            <p class="muted small">
              {d.kind} · version {d.version} · updated <Time at={d.updated_at} />
              {d.attached_to.type !== 'workspace' ? ` · ${d.attached_to.type} ${d.attached_to.slug ?? ''}` : ' · workspace'}
              {d.archived ? ' · archived' : ''}
            </p>
            <Markdown text={d.body} />
            <FileLinks files={d.files} label="Google Drive links" />
            <div class="row">
              <ArchiveControls type="document" id={d.id} archived={d.archived} onDone={doc.reload} onDeleted={() => navigate('/documents')} />
            </div>
          </>
        )}
        {(isNew || (d && editing)) && (
          <DocForm
            key={d?.rev ?? 'new'}
            doc={d ?? undefined}
            defaultProject={q.get('project') ?? ''}
            choices={choices.data ?? { roles: [], projects: [] }}
            onCancel={d ? () => setEditing(false) : undefined}
            onSaved={(s) => {
              setEditing(false);
              if (isNew) navigate(`/documents/${enc(s.id)}`, true);
              else void doc.reload();
            }}
          />
        )}
      </Loading>
    </Page>
  );
}

function DocForm({
  doc,
  defaultProject,
  choices,
  onSaved,
  onCancel,
}: {
  doc?: DocFull;
  defaultProject: string;
  choices: { roles: { slug: string; name: string }[]; projects: { slug: string; name: string }[] };
  onSaved: (d: { id: string }) => void;
  onCancel?: () => void;
}) {
  const initialScope = doc ? (doc.attached_to.type === 'workspace' ? 'workspace' : `${doc.attached_to.type}:${doc.attached_to.slug ?? doc.attached_to.id}`) : defaultProject ? `project:${defaultProject}` : 'workspace';
  const [f, setF] = useState({ title: doc?.title ?? '', kind: doc?.kind ?? 'note', body: doc?.body ?? '', scope: initialScope, note: '' });
  const act = useAction();
  const set = (k: keyof typeof f) => (e: Event) => setF({ ...f, [k]: (e.target as HTMLInputElement).value });
  const save = (e: Event) => {
    e.preventDefault();
    void act.run(async () => {
      const [type, sid] = f.scope.split(':');
      const attach_to = type === 'workspace' ? { type: 'workspace' } : { type, id: sid };
      onSaved(await post<{ id: string }>('/documents', { ...(doc ? { id: doc.id, rev: doc.rev } : {}), title: f.title, kind: f.kind, body: f.body, attach_to, note: f.note || undefined }));
    });
  };
  return (
    <form class="stack" onSubmit={save}>
      <Field label="Title">
        <input value={f.title} onInput={set('title')} required maxLength={300} />
      </Field>
      <div class="grid2">
        <Field label="Kind">
          <select value={f.kind} onChange={set('kind')}>
            {[...new Set([...DOC_KINDS, f.kind])].map((k) => (
              <option key={k} value={k}>
                {k}
              </option>
            ))}
          </select>
        </Field>
        <Field label="Belongs to">
          <select value={f.scope} onChange={set('scope')}>
            <option value="workspace">the whole workspace</option>
            {choices.projects.map((p) => (
              <option key={p.slug} value={`project:${p.slug}`}>
                project {p.name}
              </option>
            ))}
            {choices.roles.map((r) => (
              <option key={r.slug} value={`role:${r.slug}`}>
                role {r.name}
              </option>
            ))}
          </select>
        </Field>
      </div>
      <Field label="Text" hint="Plain text or Markdown. Shown as text, never as HTML.">
        <textarea class="tall mono" value={f.body} onInput={set('body')} rows={16} />
      </Field>
      {doc && (
        <Field label="Note for this version" hint="Optional: why you changed it.">
          <input value={f.note} onInput={set('note')} maxLength={500} />
        </Field>
      )}
      {act.error && <Alert>{act.error}</Alert>}
      <div class="row">
        <Button kind="primary" type="submit" busy={act.busy}>
          {doc ? 'Save new version' : 'Create document'}
        </Button>
        {onCancel && (
          <Button kind="quiet" onClick={onCancel}>
            Cancel
          </Button>
        )}
      </div>
    </form>
  );
}

// ---------------------------------------------------------------- versions

interface VersionInfo {
  number: number;
  author: { connection: string | null; role: string | null; owner?: boolean } | null;
  note: string | null;
  rollback_of: number | null;
  created_at: string;
}

export function HistoryScreen({ type, id }: { type: VType; id?: string }) {
  const versions = useData(() => api<{ versions: VersionInfo[] }>(`/versions/${type}${id ? `/${enc(id)}` : ''}`), [type, id]);
  const list = versions.data?.versions ?? [];
  const latest = list[0]?.number ?? 0;
  const [from, setFrom] = useState(0);
  const [to, setTo] = useState(0);
  const [view, setView] = useState<number | null>(null);
  useEffect(() => {
    if (latest) {
      setTo(latest);
      setFrom(Math.max(0, latest - 1));
    }
  }, [latest]);
  const cmp = useData(
    () => (to ? api<{ added: number; removed: number; diff: DiffLine[] }>(`/compare/${type}${id ? `/${enc(id)}` : ''}?from=${from}&to=${to}`) : Promise.resolve(null)),
    [type, id, from, to],
  );
  const body = useData(() => (view ? api<{ body: string; number: number }>(`/version/${type}${id ? `/${enc(id)}` : ''}?number=${view}`) : Promise.resolve(null)), [type, id, view]);
  const act = useAction();
  const entity = useData(() => api<{ rev: number; name?: string; title?: string }>(`/entity/${type}${id ? `/${enc(id)}` : ''}`), [type, id, latest]);
  const rollbackTo = (n: number) => {
    if (!confirm(`Restore the text of version ${n}? This adds a new version; nothing is deleted.`)) return;
    void act.run(async () => {
      await post('/rollback', { type, id, to_version: n, rev: entity.data?.rev });
      await versions.reload();
    });
  };
  const back = type === 'rules' ? (id ? `/read/rules/${enc(id)}` : '/rules') : type === 'role' ? `/roles/${enc(id!)}` : type === 'project' ? `/projects/${enc(id!)}` : `/documents/${enc(id!)}`;
  const name = type === 'rules' ? (entity.data?.title ?? 'Working rules') : (entity.data?.name ?? entity.data?.title ?? type);
  const who = (v: VersionInfo) => (v.author?.connection ? `${v.author.connection}${v.author.role ? ` as @${v.author.role}` : ''}` : 'you');
  return (
    <Page title={`History: ${name}`} back={{ href: back, label: entity.data ? name : undefined }}>
      <Loading error={versions.error} loading={versions.loading}>
        {!list.length && <Empty>No versions yet.</Empty>}
        {list.length > 0 && (
          <>
            <div class="filters">
              <label>
                Compare{' '}
                <select value={from} onChange={(e) => setFrom(Number((e.target as HTMLSelectElement).value))} aria-label="From version">
                  <option value={0}>empty</option>
                  {list.map((v) => (
                    <option key={v.number} value={v.number}>
                      v{v.number}
                    </option>
                  ))}
                </select>
              </label>
              <label>
                with{' '}
                <select value={to} onChange={(e) => setTo(Number((e.target as HTMLSelectElement).value))} aria-label="To version">
                  {list.map((v) => (
                    <option key={v.number} value={v.number}>
                      v{v.number}
                    </option>
                  ))}
                </select>
              </label>
            </div>
            <Loading error={cmp.error} loading={cmp.loading && !cmp.data}>
              {cmp.data && (
                <>
                  <p class="small muted">
                    +{cmp.data.added} −{cmp.data.removed} lines
                  </p>
                  <Diff lines={cmp.data.diff} />
                </>
              )}
            </Loading>
            {act.error && <Alert>{act.error}</Alert>}
            <h2>Versions</h2>
            <ul class="list versions">
              {list.map((v) => (
                <li key={v.number}>
                  <div class="version-row">
                    <div>
                      <strong>v{v.number}</strong> {v.number === latest && <Badge tone="accent">current</Badge>} {v.rollback_of ? <Badge>restored v{v.rollback_of}</Badge> : null}
                      <div class="small muted">
                        {who(v)} · <Time at={v.created_at} />
                        {v.note ? ` · ${v.note}` : ''}
                      </div>
                    </div>
                    <div class="row">
                      <Button kind="quiet" onClick={() => setView(view === v.number ? null : v.number)}>
                        {view === v.number ? 'Hide' : 'View'}
                      </Button>
                      {v.number !== latest && (
                        <Button kind="default" onClick={() => rollbackTo(v.number)} busy={act.busy}>
                          Restore
                        </Button>
                      )}
                    </div>
                  </div>
                  {view === v.number && body.data && <Markdown text={body.data.body} />}
                </li>
              ))}
            </ul>
          </>
        )}
      </Loading>
    </Page>
  );
}

// ---------------------------------------------------------------- changes since the last visit

interface ChangeItem {
  id: number;
  at: string;
  by: string;
  claimed_role?: string | null;
  owner_role?: string | null;
  whose?: string | null;
  action: string;
  entity_type: string;
  entity_id: string | null;
  summary: string;
  critical: boolean;
  versioned: { type: VType; id: string | null; version: number } | null;
  diff: { from: number; to: number; added: number; removed: number; lines: DiffLine[]; truncated: boolean } | null;
}
interface Feed {
  history_pruned_through?: number;
  last_review_event_id: number;
  latest_event_id: number;
  review_up_to: number;
  has_more: boolean;
  items: ChangeItem[];
}

export function entityHref(type: string, id: string | null): string | null {
  if (!id) return type === 'rules' ? '/rules' : null;
  switch (type) {
    case 'role':
      return `/roles/${enc(id)}`;
    case 'project':
      return `/projects/${enc(id)}`;
    case 'document':
      return `/documents/${enc(id)}`;
    case 'task':
      return `/tasks/${enc(id)}`;
    case 'routine':
      return `/routines/${enc(id)}`;
    case 'rules':
      return `/read/rules/${enc(id)}`;
    case 'connection':
      return '/settings/platforms';
    case 'webhook':
      return '/settings/webhooks';
    case 'github':
      return '/settings/github';
    default:
      return null;
  }
}

export function useChangesFeed() {
  return useData(() => api<Feed>('/changes'));
}

export function ChangesFeedPanel({
  feed, onReviewed,
}: {
  feed: ReturnType<typeof useChangesFeed>;
  onReviewed?: () => void;
}) {
  const act = useAction();
  const f = feed.data;
  const markReviewed = () =>
    act.run(async () => {
      await post('/changes/reviewed', { up_to: f!.review_up_to });
      await feed.reload();
      onReviewed?.();
    });
  const undo = (c: ChangeItem) => {
    if (!c.versioned || !c.diff) return;
    const target = c.diff.from;
    if (!confirm(target === 0 ? 'This was the first version; restoring is not possible. Archive the item instead.' : `Restore version ${target}? A new version is added; history stays.`)) return;
    if (target === 0) return;
    void act.run(async () => {
      const ent = await api<{ rev: number }>(`/entity/${c.versioned!.type}${c.versioned!.id ? `/${enc(c.versioned!.id)}` : ''}`);
      await post('/rollback', { type: c.versioned!.type, id: c.versioned!.id ?? undefined, to_version: target, rev: ent.rev });
      await feed.reload();
      onReviewed?.();
    });
  };
  const critical = f?.items.filter((i) => i.critical) ?? [];
  const other = f?.items.filter((i) => !i.critical) ?? [];
  const Item = ({ c }: { c: ChangeItem }) => {
    const href = entityHref(c.entity_type, c.entity_id);
    return (
      <li id={`change-${c.id}`} class={`change ${c.critical ? 'critical' : ''}`}>
        <div class="change-head">
          <span>{href ? <a href={href}>{c.summary}</a> : c.summary}</span>
          <span class="small muted">
            {c.by}
            {c.whose ? ` · ${c.whose}` : ''} · <Time at={c.at} />
          </span>
        </div>
        {c.diff && (
          <>
            <Diff lines={c.diff.lines} truncated={c.diff.truncated} />
            <div class="row">
              {c.diff.from > 0 && (
                <Button kind="default" onClick={() => undo(c)} busy={act.busy}>
                  Roll back to v{c.diff.from}
                </Button>
              )}
              {c.versioned && (
                <a class="btn btn-quiet" href={histHref(c.versioned.type, c.versioned.id ?? undefined)}>
                  History
                </a>
              )}
            </div>
          </>
        )}
      </li>
    );
  };
  return (
    <div class="changes-panel">
      <div class="row wrap">
        <p class="muted">What agents changed since you last marked changes as reviewed. Edits to working rules and role instructions come first.</p>
        {f && f.items.length > 0 && (
          <Button kind="primary" onClick={markReviewed} busy={act.busy}>
            {f.has_more ? 'Mark these reviewed' : 'Mark all reviewed'}
          </Button>
        )}
      </div>
      {act.error && <Alert>{act.error}</Alert>}
      {feed.error && (
        <div class="stack">
          <Alert kind="error">{feed.error}</Alert>
          <div><Button busy={feed.loading} onClick={feed.reload}>Try again</Button></div>
        </div>
      )}
      {!feed.error && feed.loading && !f && <p class="muted" role="status">Loading changes…</p>}
      {!feed.error && <>
        {f?.history_pruned_through && <Alert kind="info">Some earlier log entries were archived by the server operator. This page lists the retained changes.</Alert>}
        {f && !f.items.length && <Empty>Nothing new since your last review.</Empty>}
        {critical.length > 0 && (
          <>
            <h2>Rules and role instructions</h2>
            <ul class="changes">
              {critical.map((c) => (
                <Item key={c.id} c={c} />
              ))}
            </ul>
          </>
        )}
        {other.length > 0 && (
          <>
            <h2>Everything else</h2>
            <ul class="changes">
              {groupChanges(other).map((g) =>
                g.length === 1 ? (
                  <Item key={g[0]!.id} c={g[0]!} />
                ) : (
                  <li key={g[0]!.id} class="change">
                    <div class="change-head">
                      <span class="small muted">{g.length} changes to one item</span>
                    </div>
                    <ul class="change-events">
                      {g.map((c) => {
                        const href = entityHref(c.entity_type, c.entity_id);
                        return (
                          <li key={c.id} id={`change-${c.id}`}>
                            <div class="change-head">
                              <span>{href ? <a href={href}>{c.summary}</a> : c.summary}</span>
                              <span class="small muted">
                                {c.by}
                                {c.whose ? ` · ${c.whose}` : ''} · <Time at={c.at} />
                              </span>
                            </div>
                            {c.diff && (
                              <>
                                <Diff lines={c.diff.lines} truncated={c.diff.truncated} />
                                <div class="row">
                                  {c.diff.from > 0 && (
                                    <Button kind="default" onClick={() => undo(c)} busy={act.busy}>
                                      Roll back to v{c.diff.from}
                                    </Button>
                                  )}
                                  {c.versioned && (
                                    <a class="btn btn-quiet" href={histHref(c.versioned.type, c.versioned.id ?? undefined)}>
                                      History
                                    </a>
                                  )}
                                </div>
                              </>
                            )}
                          </li>
                        );
                      })}
                    </ul>
                  </li>
                ),
              )}
            </ul>
          </>
        )}
        {f?.has_more && <p class="muted small">These are the oldest unreviewed changes. Mark them reviewed to see the next ones, or open the log.</p>}
      </>}
    </div>
  );
}

export function Notice({ children }: { children: preact.ComponentChildren }) {
  return <Card class="notice">{children}</Card>;
}
