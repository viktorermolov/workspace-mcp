import { worksWith } from '../works-with.ts';
import { FileLinks, type FileLink } from '../file-links.tsx';
import { Markdown } from '../markdown.ts';
import { useEffect, useState } from 'preact/hooks';
import { api, enc, post, searchAll } from '../api.ts';
import { navigate } from '../router.ts';
import { Alert, ArchiveControls, Badge, Button, Card, Diff, Empty, Field, label, Loading, Page, STATUS_TONE, Time, useAction, useData, useUnsavedGuard, type BackTarget, type DiffLine } from '../ui.tsx';
import { OverflowMenu, Section, SyncLine } from '../components.tsx';
import { attachedLabel, type Actor, type Attachment, type SyncFacts } from '../sync-line.ts';
import { CommentableText, EditorBar, HistoryLink, VersionLine } from './text-page.tsx';
import { taskStatusWord } from '../pills.ts';

import { useWorkload, WorkloadCounts } from './workload.tsx';
import { reviewAuthorLabel, type ReviewAuthor } from '../agent-label.ts';

type VType = 'rules' | 'role' | 'project' | 'document' | 'task';
const histHref = (type: VType, id?: string) => `/history/${type}${id ? `/${enc(id)}` : ''}`;

// ---------------------------------------------------------------- rules

interface RulesPage {
  id: string;
  slug: string;
  title: string;
  project: string | null;
  is_default: boolean;
  text: string;
  rev: number;
  version: number;
  updated_at: string | null;
  updated_by?: Actor | null;
}

/**
 * Working rules (`/rules`) and any other rules set (`/rules/:id`), spec 3.11: the rendered text by default with
 * paragraph comments; "Edit" turns this page into the editor with a Save / Cancel bar. Rules sets have no
 * archive, so there is no overflow menu.
 */
export function RulesScreen({ id }: { id?: string }) {
  const rules = useData(() => api<RulesPage>(id ? `/entity/rules/${enc(id)}` : '/entity/rules'), [id]);
  const [editing, setEditing] = useState(false);
  const r = rules.data;
  const own = r && !r.is_default ? r.id : undefined;
  const title = r ? (r.is_default ? 'Working rules' : r.title) : id ? 'Rules set' : 'Working rules';
  return (
    <Page
      title={title}
      back="/documents"
      actions={r && !editing ? (
        <>
          <Button onClick={() => setEditing(true)}>Edit</Button>
          <HistoryLink href={histHref('rules', own)} version={r.version} />
        </>
      ) : undefined}
    >
      <Loading error={rules.error} loading={rules.loading}>
        {r && (
          <>
            <p class="muted small">
              {r.is_default
                ? <>Shared by every role on every platform. Agents receive them in the <code>instructions</code> of <code>start</code>.</>
                : <>Rules set · {r.slug} · {r.project ? `Project: ${r.project}` : 'Workspace'}</>}
            </p>
            <VersionLine version={r.version} by={r.updated_by} at={r.updated_at} />
            {/* The editor takes the place of the text only; nothing else on the page changes (spec 3.11). */}
            {editing ? (
              <RulesEditor rules={r} onDone={(saved) => {
                setEditing(false);
                if (saved) void rules.reload();
              }} />
            ) : (
              <CommentableText target="rules" targetId={r.id} field="text" text={r.text} version={r.version}
                versions={`/version/rules${own ? `/${enc(own)}` : ''}`} currentHref={own ? `/rules/${enc(own)}` : '/rules'}
                empty="No working rules yet. Use Edit to write them." />
            )}
          </>
        )}
      </Loading>
    </Page>
  );
}

function RulesEditor({ rules, onDone }: { rules: RulesPage; onDone: (saved: boolean) => void }) {
  const [text, setText] = useState(rules.text);
  const [note, setNote] = useState('');
  const act = useAction();
  const release = useUnsavedGuard(text !== rules.text);
  const save = (e: Event) => {
    e.preventDefault();
    void act.run(async () => {
      await post('/rules', { id: rules.id, text, rev: rules.rev, note: note || undefined });
      release();
      onDone(true);
    });
  };
  return (
    <form class="stack" onSubmit={save}>
      <Field label="Rules" hint="Plain text or Markdown. Saving makes a new version that every later session receives.">
        <textarea class="tall mono" value={text} onInput={(e) => setText(e.currentTarget.value)} rows={16} />
      </Field>
      <Field label="Note for this version" hint="Optional: why you changed it.">
        <input value={note} onInput={(e) => setNote(e.currentTarget.value)} maxLength={500} />
      </Field>
      {act.error && <Alert>{act.error}</Alert>}
      {/* Cancel discards the input on purpose, so it does not ask. */}
      <EditorBar busy={act.busy} disabled={text === rules.text} onCancel={() => { release(); onDone(false); }} />
    </form>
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
  /** The role's documentation in the same response (spec 3.9, #443). */
  orchestrator?: boolean;
  instruction_updated_at?: string | null;
  instruction_updated_by?: Actor | null;
  documents?: RoleDocument[];
}

interface RoleDocument extends SyncFacts {
  id: string;
  title: string;
  kind: string;
  body: string;
  version: number;
  updated_at: string;
  updated_by?: Actor | null;
}

interface SetupNotesHistory {
  history: { id: number; body: string; actor_kind: string; connection_name: string | null; claimed_role: string | null; created_at: string }[];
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
            {reviewAuthorLabel(c.author, { start: true })} · <Time at={c.created_at} /> · {c.status}
          </div>
          <Markdown text={c.body} />
          {(c.replies ?? []).map((r) => (
            <div key={r.id} class="routine-reply">
              <div class="small muted">
                {reviewAuthorLabel(r.author, { start: true })} · <Time at={r.created_at} />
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

/** One attached document on the role page: title, kind, version and sync line; the rendered text when open. */
function RoleDocumentBlock({ doc }: { doc: RoleDocument }) {
  return (
    <details class="ui-doc-block">
      <summary>
        <strong>{doc.title}</strong>
        <span class="ui-doc-block-meta">{doc.kind} · version {doc.version}</span>
        <SyncLine doc={doc} />
      </summary>
      <Markdown text={doc.body} />
      <p class="small"><a href={`/documents/${enc(doc.id)}`}>Open</a></p>
    </details>
  );
}

/**
 * A role's documentation (spec 3.9, #443): who takes it, the instruction rendered with comments, every
 * attached document with its sync line, setup notes with their history, then open tasks, routines, the roles
 * it works with and its last checkpoint. "Edit" opens the role form on this page.
 */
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
  // The history is read by the role's id, not by the short name the address may carry: a short name was a 404 (#440).
  const roleId = role.data?.id;
  const notesHistory = useData(
    () => (isNew || !roleId ? Promise.resolve(null) : api<SetupNotesHistory>(`/roles/${enc(roleId)}/setup-notes-history`)),
    [id, roleId],
  );
  // A role that was just created stays in the form, so its links and reporting line can be set at once.
  const [editing, setEditing] = useState(isNew || new URLSearchParams(location.search).has('edit'));
  const r = role.data;
  const o = r ? map.data?.roles.find((x) => x.slug === r.slug) : undefined;
  // Declared links and recorded hand-offs, in both directions, in words.
  const works = r && map.data ? worksWith(r.slug, map.data.links, map.data.interactions) : [];
  const docs = r?.documents ?? [];
  const history = notesHistory.data?.history ?? [];
  const workload = useWorkload();
  return (
    <Page
      title={isNew ? 'New role' : (r?.name ?? 'Role')}
      back={{ href: '/team#roles', label: 'Team' }}
      actions={
        r && !editing ? (
          <>
            <Button onClick={() => setEditing(true)}>Edit</Button>
            <HistoryLink href={histHref('role', r.id)} version={r.instruction_version} />
            <OverflowMenu>
              {(close) => (
                <>
                  <a class="btn btn-quiet" href={`/tasks?role=${enc(r.slug)}`}>Tasks of this role</a>
                  <ArchiveControls type="role" id={r.id} archived={r.archived} named
                    onDone={() => { close(); void role.reload(); }} onDeleted={() => navigate('/team#roles')} />
                </>
              )}
            </OverflowMenu>
          </>
        ) : undefined
      }
    >
      <Loading error={role.error} loading={role.loading}>
        {r && !editing && (
          <div class="role-view">
            <p class="role-facts">
              <span class="role-slug">@{r.slug}</span>
              {r.orchestrator && <span class="team-chip team-chip-orchestrator">Orchestrator</span>}
              {r.archived && <span class="team-chip">Archived</span>}
              {r.area && <span class="muted">{r.area}</span>}
            </p>
            {(r.parent || r.project || r.bound_agent) && (
              <p class="small muted">
                {r.parent && <>Reports to <a href={`/roles/${enc(r.parent.slug)}`}>{r.parent.name}</a></>}
                {r.parent && (r.project || r.bound_agent) && ' · '}
                {r.project && <>Project: <a href={`/projects/${enc(r.project.slug)}`}>{r.project.name}</a>{r.project.archived ? ' (archived)' : ''}</>}
                {r.project && r.bound_agent && ' · '}
                {r.bound_agent && <>Exclusive agent: <a href={`/agents/${enc(r.bound_agent.slug)}`}>{r.bound_agent.name}</a>{r.bound_agent.archived ? ' (archived)' : ''}</>}
              </p>
            )}

            {/* Agents (spec 3.9; was "Taken by", UX review should-fix 9): the agents with their platform, in one line. */}
            <p class="role-taken small">
              {(o?.agents ?? []).length > 0 ? (
                <>
                  Agents:{' '}
                  {o!.agents!.map((a, i) => (
                    <span key={a.slug}>
                      {i > 0 && ', '}
                      <a href={`/agents/${enc(a.slug)}`}><strong>{a.name}</strong></a>
                      <span class="muted"> · {a.platform}</span>
                    </span>
                  ))}
                </>
              ) : (
                <span class="muted">
                  No agent takes this role yet. <a href="/settings/platforms">Add one under its platform</a>
                </span>
              )}
            </p>

            <Section title="Instruction" class="role-instruction">
              <VersionLine version={r.instruction_version} by={r.instruction_updated_by} at={r.instruction_updated_at} />
              <CommentableText target="role" targetId={r.id} field="instruction" text={r.instruction} version={r.instruction_version}
                versions={`/version/role/${enc(r.id)}`} currentHref={`/roles/${enc(r.slug)}`} empty="No instruction yet." />
            </Section>

            <Section title="Documents" count={docs.length} class="role-documents"
              showAll={{ href: `/documents/new?role=${enc(r.slug)}`, label: 'New document' }}>
              {docs.length ? docs.map((d) => <RoleDocumentBlock key={d.id} doc={d} />) : <Empty>No documents attached to this role.</Empty>}
            </Section>

            <Section title="Setup notes" class="role-setup-notes">
              <CommentableText target="role" targetId={r.id} field="setup_notes" text={r.setup_notes ?? ''} empty="No setup notes." />
              {history.length > 0 && (
                <details class="role-notes-history">
                  <summary>Setup notes history ({history.length})</summary>
                  <p class="muted small">This history starts at the upgrade that added it; earlier text was not recorded.</p>
                  <ul class="list">
                    {history.map((h) => (
                      <li key={h.id}>
                        <span class="muted small">
                          {h.actor_kind === 'owner' ? 'You' : h.connection_name || h.claimed_role || h.actor_kind} · <Time at={h.created_at} />
                        </span>
                        <pre class="setup-notes-hist">{h.body}</pre>
                      </li>
                    ))}
                  </ul>
                </details>
              )}
            </Section>

            <Section title="Open tasks" count={o?.open_total} showAll={{ href: `/tasks?role=${enc(r.slug)}`, label: 'All tasks of this role' }}>
              <div class="workload-detail">
                <WorkloadCounts value={workload.data?.roles[r.id]} error={workload.error} loading={workload.loading} />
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
            </Section>

            <Section title="Routines">
              {(o?.routines ?? []).length === 0 ? (
                <Empty>No routines.</Empty>
              ) : (
                <ul class="plain">
                  {o!.routines!.map((rt) => (
                    <RoutineItem key={rt.id} routine={rt} />
                  ))}
                </ul>
              )}
            </Section>

            {works.length > 0 && (
              <Section title="Works with">
                <ul class="plain small works-with">
                  {works.map((w, i) => (
                    <li key={i}>
                      {w.before}
                      <a href={`/roles/${enc(w.other)}`}>@{w.other}</a>
                      {w.after}
                    </li>
                  ))}
                </ul>
              </Section>
            )}

            {o?.last_checkpoint && (
              <Section title="Last checkpoint">
                <div class="checkpoint">
                  <span class="small muted">
                    <Time at={o.last_checkpoint.at} />
                    {o.last_checkpoint.project ? ` · ${o.last_checkpoint.project}` : ''}
                  </span>
                  {o.last_checkpoint.stopped_at && <p class="small">Stopped at: {o.last_checkpoint.stopped_at}</p>}
                  {o.last_checkpoint.next && <p class="small">Next: {o.last_checkpoint.next}</p>}
                </div>
              </Section>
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


interface DocFull extends SyncFacts {
  id: string;
  title: string;
  kind: string;
  body: string;
  attached_to: { type: 'workspace' | 'project' | 'role'; id?: string; slug?: string };
  /** The same attachment with its name, for the page (#443). */
  attached?: Attachment;
  files?: FileLink[];
  version: number;
  rev: number;
  archived: boolean;
  updated_at: string;
  updated_by?: Actor | null;
}

const DOC_KINDS = ['note', 'decision', 'spec', 'guide', 'reference', 'log'];

/**
 * A document (spec 3.11, #443): rendered by default with its version and sync lines and paragraph comments;
 * "Edit" turns the same page into the editor with a Save / Cancel bar, and leaving with unsaved input asks.
 * `/documents/new` opens the editor; `?project=` or `?role=` preselects what the new document belongs to.
 */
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
  const defaultScope = q.get('project') ? `project:${q.get('project')}` : q.get('role') ? `role:${q.get('role')}` : 'workspace';
  return (
    <Page
      title={isNew ? 'New document' : (d?.title ?? 'Document')}
      back={back}
      actions={
        d && !editing ? (
          <>
            <Button onClick={() => setEditing(true)}>Edit</Button>
            <HistoryLink href={histHref('document', d.id)} version={d.version} />
            <OverflowMenu>
              {(close) => (
                <ArchiveControls type="document" id={d.id} archived={d.archived} named
                  onDone={() => { close(); void doc.reload(); }} onDeleted={() => navigate('/documents')} />
              )}
            </OverflowMenu>
          </>
        ) : undefined
      }
    >
      <Loading error={doc.error} loading={doc.loading}>
        {/* Editing replaces only the text with the form; the kind, version and sync lines and the file links stay
            (spec 3.11: nothing else on the page changes). */}
        {d && (
          <>
            <p class="muted small">
              {d.kind} · {attachedLabel(d.attached ?? (d.attached_to.type === 'workspace' ? { type: 'workspace' } : { type: d.attached_to.type, slug: d.attached_to.slug }))}
              {d.archived ? ' · Archived' : ''}
            </p>
            <VersionLine version={d.version} by={d.updated_by} at={d.updated_at} />
            <p class="ui-doc-sync"><SyncLine doc={d} /></p>
          </>
        )}
        {d && !editing && (
          <CommentableText target="document" targetId={d.id} field="body" text={d.body} version={d.version}
            versions={`/version/document/${enc(d.id)}`} currentHref={`/documents/${enc(d.id)}`} empty="This document is empty." />
        )}
        {(isNew || (d && editing)) && (
          <DocForm
            key={d?.rev ?? 'new'}
            doc={d ?? undefined}
            defaultScope={defaultScope}
            choices={choices.data ?? { roles: [], projects: [] }}
            onCancel={d ? () => setEditing(false) : () => navigate('/documents')}
            onSaved={(s) => {
              setEditing(false);
              if (isNew) navigate(`/documents/${enc(s.id)}`, true);
              else void doc.reload();
            }}
          />
        )}
        {d && <FileLinks files={d.files} label="Google Drive links" />}
      </Loading>
    </Page>
  );
}

function DocForm({
  doc,
  defaultScope,
  choices,
  onSaved,
  onCancel,
}: {
  doc?: DocFull;
  defaultScope: string;
  choices: { roles: { slug: string; name: string }[]; projects: { slug: string; name: string }[] };
  onSaved: (d: { id: string }) => void;
  onCancel: () => void;
}) {
  const initialScope = doc ? (doc.attached_to.type === 'workspace' ? 'workspace' : `${doc.attached_to.type}:${doc.attached_to.slug ?? doc.attached_to.id}`) : defaultScope;
  const initial = { title: doc?.title ?? '', kind: doc?.kind ?? 'note', body: doc?.body ?? '', scope: initialScope, note: '' };
  const [f, setF] = useState(initial);
  const act = useAction();
  const dirty = (Object.keys(initial) as (keyof typeof initial)[]).some((k) => f[k] !== initial[k]);
  const release = useUnsavedGuard(dirty);
  const set = (k: keyof typeof f) => (e: Event) => setF({ ...f, [k]: (e.target as HTMLInputElement).value });
  const save = (e: Event) => {
    e.preventDefault();
    void act.run(async () => {
      const [type, sid] = f.scope.split(':');
      const attach_to = type === 'workspace' ? { type: 'workspace' } : { type, id: sid };
      const saved = await post<{ id: string }>('/documents', { ...(doc ? { id: doc.id, rev: doc.rev } : {}), title: f.title, kind: f.kind, body: f.body, attach_to, note: f.note || undefined });
      release();
      onSaved(saved);
    });
  };
  // A scope from the address that is not offered (an archived project or role) stays chosen, by its short id.
  const [scopeType, scopeSlug] = f.scope.split(':');
  const missing = scopeSlug && !(scopeType === 'project' ? choices.projects : choices.roles).some((c) => c.slug === scopeSlug);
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
            {missing && <option value={f.scope}>{scopeType} {scopeSlug}</option>}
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
      {/* Cancel discards the input on purpose, so it does not ask. */}
      <EditorBar busy={act.busy} saveLabel={doc ? 'Save' : 'Create document'} onCancel={() => { release(); onCancel(); }} />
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
  const back = type === 'rules' ? (id ? `/rules/${enc(id)}` : '/rules') : type === 'role' ? `/roles/${enc(id!)}`
    : type === 'project' ? `/projects/${enc(id!)}` : type === 'task' ? `/tasks/${enc(id!)}` : `/documents/${enc(id!)}`;
  // A task's versions are read-only: the server refuses to roll a task back (its status and fields move on).
  const restorable = type !== 'task';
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
                      {restorable && v.number !== latest && (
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

/** The page of a workspace item, for links in the Inbox and the log. */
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
      return `/rules/${enc(id)}`;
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

export function Notice({ children }: { children: preact.ComponentChildren }) {
  return <Card class="notice">{children}</Card>;
}
