import { FilterBar, FilterChips } from '../components.tsx';
import { scheduleInWords } from '../schedule-words.ts';
import { useId, useState } from 'preact/hooks';
import { api, ApiError, enc, post } from '../api.ts';
import { navigate, useLocation } from '../router.ts';
import { Alert, BackLink, Button, Card, Empty, Field, Page, PhoneSearch, StatusPill, Time, useAction, useData } from '../ui.tsx';
import { RoutineItem } from './content.tsx';
import { agentChoiceLabel, groupRoutines, parseGroupBy, type RoutineGroup, type RoutineGroupBy } from '../routine-groups.ts';
import './routines.css';

type RoutineStatus = 'enabled' | 'paused';
type RunStatus = 'ok' | 'failed';
interface Routine {
  id: string;
  name: string;
  role: string;
  schedule: string;
  timezone: string;
  status: RoutineStatus;
  last_run_at: string | null;
  last_run_result: string;
  last_run_status: RunStatus | null;
  next_run_at: string | null;
  project: string | null;
  agent: string | null;
  timeout_seconds: number | null;
  retries: number | null;
  archived: boolean;
  /** True for a routine of a personal project; the list leaves those out (#514), so it is only set on a routine opened by its address. */
  personal?: boolean;
}
interface RoutineRun { id: string; ran_at: string; status: RunStatus; log: string }
interface RoutineDetail extends Routine {
  rev: number;
  external_id?: string | null;
  prompt?: string;
  prompt_version?: number;
  runs?: RoutineRun[];
}
interface RoutineList { routines: Routine[]; next_offset: number | null }
interface RoleChoice { slug: string; name: string }
interface ProjectChoice { slug: string; name: string }
interface AgentChoice { slug: string; name: string; platform?: string | null }
interface RoutineTotals {
  enabled: number;
  paused: number;
  errors: number;
}
const statusLabel = (status: RoutineStatus) => status === 'enabled' ? 'Active' : 'Paused';
const agentLine = (r: Routine, agents: AgentChoice[] | undefined) => agentChoiceLabel(agents?.find((a) => a.slug === r.agent), r.agent);
const routineHref = (id: string) => `/routines/${enc(id)}`;

type ListFilter = 'all' | 'failing' | 'paused' | 'archived';

/** The chip is in the address (`?errors=1`, `?status=paused`, `?archived=1`), so a link keeps it; so does the Agent select. */
function parseFilter(query: URLSearchParams): ListFilter {
  if (query.get('errors') === '1') return 'failing';
  if (query.get('archived') === '1') return 'archived';
  if (query.get('status') === 'paused') return 'paused';
  return 'all';
}

function filterSearch(filter: ListFilter, agent: string, group: RoutineGroupBy = 'project'): string {
  const query = new URLSearchParams();
  if (group === 'agent') query.set('group', 'agent');
  if (filter === 'failing') query.set('errors', '1');
  if (filter === 'paused') query.set('status', 'paused');
  if (filter === 'archived') query.set('archived', '1');
  if (agent) query.set('agent', agent);
  return query.size ? `?${query}` : '';
}

function Skeleton({ label }: { label: string }) {
  return <div class="routine-skeleton" role="status" aria-label={label}><span></span><span></span><span></span></div>;
}

function Retry({ error, onRetry }: { error: string; onRetry: () => unknown }) {
  return <><Alert>{error}</Alert><Button onClick={() => void onRetry()}>Try again</Button></>;
}

function RoutineForm({ initial, roles, projects, agents, busy, onSave }: {
  initial?: RoutineDetail;
  roles: RoleChoice[];
  projects: ProjectChoice[];
  agents: AgentChoice[];
  busy: boolean;
  onSave: (form: {
    name: string;
    role: string;
    schedule: string;
    timezone: string;
    status: RoutineStatus;
    project: string | null;
    agent: string | null;
    timeout_seconds: number | null;
    retries: number | null;
    next_run_at: string | null;
  }) => void;
}) {
  const [name, setName] = useState(initial?.name ?? '');
  const [role, setRole] = useState(initial?.role ?? '');
  const [schedule, setSchedule] = useState(initial?.schedule ?? '');
  const [timezone, setTimezone] = useState(initial?.timezone ?? 'UTC');
  const [status, setStatus] = useState<RoutineStatus>(initial?.status ?? 'enabled');
  const [project, setProject] = useState(initial?.project ?? '');
  const [agent, setAgent] = useState(initial?.agent ?? '');
  const [timeoutSeconds, setTimeoutSeconds] = useState(initial?.timeout_seconds != null ? String(initial.timeout_seconds) : '');
  const [retries, setRetries] = useState(initial?.retries != null ? String(initial.retries) : '');
  const [nextRun, setNextRun] = useState(initial?.next_run_at ?? '');
  const field = (setter: (value: string) => void) => (e: Event) => setter((e.currentTarget as HTMLInputElement).value);
  const save = (e: Event) => {
    e.preventDefault();
    const timeoutValue = timeoutSeconds.trim() === '' ? null : Number(timeoutSeconds);
    const retriesValue = retries.trim() === '' ? null : Number(retries);
    onSave({
      name: name.trim(),
      role,
      schedule: schedule.trim(),
      timezone: timezone.trim(),
      status,
      project: project || null,
      agent: agent || null,
      timeout_seconds: timeoutValue,
      retries: retriesValue,
      next_run_at: nextRun.trim() || null,
    });
  };
  return (
    <form class="form" onSubmit={save}>
      <Field label="Name"><input required value={name} onInput={field(setName)} /></Field>
      <Field label="Role">
        <select required value={role} onChange={field(setRole)}>
          <option value="">Choose a role</option>
          {initial && !roles.some((r) => r.slug === initial.role) && <option value={initial.role}>{initial.role}</option>}
          {roles.map((r) => <option key={r.slug} value={r.slug}>{r.name}</option>)}
        </select>
      </Field>
      <Field label="Schedule"><input required value={schedule} onInput={field(setSchedule)} /></Field>
      <Field label="Timezone" hint="Use an IANA name such as America/Los_Angeles.">
        <input required value={timezone} onInput={field(setTimezone)} />
      </Field>
      <Field label="Status">
        <select value={status} onChange={(e) => setStatus(e.currentTarget.value as RoutineStatus)}>
          <option value="enabled">Active</option><option value="paused">Paused</option>
        </select>
      </Field>
      <Field label="Next run" hint="ISO 8601 timestamp, or leave blank.">
        <input value={nextRun} onInput={field(setNextRun)} placeholder="2026-12-03T09:00:00.000Z" />
      </Field>
      <Field label="Project">
        <select value={project} onChange={field(setProject)}>
          <option value="">No project</option>
          {initial?.project && !projects.some((p) => p.slug === initial.project) && <option value={initial.project}>{initial.project}</option>}
          {projects.map((p) => <option key={p.slug} value={p.slug}>{p.name}</option>)}
        </select>
      </Field>
      <Field label="Agent">
        <select value={agent} onChange={field(setAgent)}>
          <option value="">No agent</option>
          {initial?.agent && !agents.some((a) => a.slug === initial.agent) && <option value={initial.agent}>{initial.agent}</option>}
          {agents.map((a) => <option key={a.slug} value={a.slug}>{a.name}</option>)}
        </select>
      </Field>
      <Field label="Timeout (seconds)"><input inputMode="numeric" value={timeoutSeconds} onInput={field(setTimeoutSeconds)} placeholder="Optional" /></Field>
      <Field label="Retries"><input inputMode="numeric" value={retries} onInput={field(setRetries)} placeholder="Optional" /></Field>
      <div class="row"><Button type="submit" kind="primary" busy={busy}>{initial ? 'Save routine' : 'Create routine'}</Button></div>
    </form>
  );
}

function RoutineInspector({ id, listSearch, roles, projects, agents, choicesError, retryChoices, onMutation }: {
  id: string;
  listSearch: string;
  roles: RoleChoice[] | undefined;
  projects: ProjectChoice[] | undefined;
  agents: AgentChoice[] | undefined;
  choicesError: string | null;
  retryChoices: () => unknown;
  onMutation: () => unknown;
}) {
  const creating = id === 'new';
  const [editing, setEditing] = useState(creating);
  const read = useData(async () => {
    if (creating) return null;
    try {
      return await api<RoutineDetail>(routineHref(id));
    } catch (err) {
      if (err instanceof ApiError && err.status === 404) return null;
      throw err;
    }
  }, [id]);
  const act = useAction();
  const routine = read.data;
  const title = creating ? 'New routine' : routine?.name ?? 'Routine details';

  const changeStatus = () => {
    if (!routine || act.busy) return;
    void act.run(async () => {
      await post('/routines', { id, rev: routine.rev, status: routine.status === 'enabled' ? 'paused' : 'enabled' });
      await read.reload();
      await onMutation();
    });
  };
  const archive = () => {
    if (!routine || act.busy || !window.confirm('Archive this routine?')) return;
    void act.run(async () => {
      await post('/archive', { type: 'routine', id });
      navigate(`/routines${listSearch}`);
      await onMutation();
    });
  };
  const restore = () => {
    if (!routine || act.busy) return;
    void act.run(async () => {
      await post('/archive', { type: 'routine', id, restore: true });
      navigate(routineHref(id), true);
      await read.reload();
      await onMutation();
    });
  };

  return (
    <section class="routine-inspector" aria-label={title}>
      <header class="routine-mobile-head">
        <div class="page-bar">
          <BackLink fallback={{ href: `/routines${listSearch}`, label: 'Routines' }} />
          <PhoneSearch />
        </div>
        <h1>{title}</h1>
      </header>
      <h2 class="routine-desktop-heading">{title}</h2>
      {read.loading && routine === undefined ? <Skeleton label="Loading routine" /> :
        read.error ? <Retry error={read.error} onRetry={read.reload} /> :
        !creating && !routine ? <Empty>Routine not found.</Empty> : <>
        {act.error && <Alert>{act.error} <Button onClick={() => void read.reload()}>Reload routine</Button></Alert>}
        {editing ? (
          choicesError ? <Retry error={choicesError} onRetry={retryChoices} /> : !roles || !projects || !agents ? <Skeleton label="Loading choices" /> :
          <RoutineForm
            key={routine?.rev ?? 'new'}
            initial={routine ?? undefined}
            roles={roles}
            projects={projects}
            agents={agents}
            busy={act.busy}
            onSave={(form) => {
              if (act.busy) return;
              void act.run(async () => {
                const { role, agent, project, ...fields } = form;
                const body = routine
                  ? {
                      ...fields,
                      ...(role !== routine.role ? { role } : {}),
                      project,
                      agent,
                      id,
                      rev: routine.rev,
                    }
                  : { ...form };
                const saved = await post<{ id: string }>('/routines', body);
                if (creating) navigate(routineHref(saved.id) + listSearch, true);
                else {
                  setEditing(false);
                  await read.reload();
                }
                await onMutation();
              });
            }}
          />
        ) : routine && (
          <>
            <dl class="routine-fields">
              <dt>Status</dt><dd><RoutineStatusBadge status={routine.status} archived={routine.archived} failed={routine.last_run_status === 'failed'} overdue={isOverdue(routine)} /></dd>
              <dt>Schedule</dt><dd>{scheduleInWords(routine.schedule, routine.timezone)}</dd>
              <dt>{isOverdue(routine) ? 'Was due' : 'Next run'}</dt><dd><Time at={routine.next_run_at} /></dd>
              <dt>Agent</dt><dd>{routine.agent ? agentLine(routine, agents) : 'No agent'}</dd>
              <dt>Role</dt><dd><a href={`/roles/${enc(routine.role)}`}>{roles?.find((r) => r.slug === routine.role)?.name ?? routine.role}</a></dd>
              <dt>Project</dt><dd>{routine.project ? <a href={`/projects/${enc(routine.project)}`}>{projects?.find((p) => p.slug === routine.project)?.name ?? routine.project}</a> : 'No project'}</dd>
              {routine.timeout_seconds != null && <><dt>Timeout</dt><dd>{routine.timeout_seconds}s</dd></>}
              {routine.retries != null && <><dt>Retries</dt><dd>{routine.retries}</dd></>}
              <dt>Last run</dt><dd><Time at={routine.last_run_at} /></dd>
              {routine.last_run_status && <><dt>Last result status</dt><dd><RunStatusBadge status={routine.last_run_status} /></dd></>}
              {routine.last_run_result && <><dt>Last result</dt><dd class="routine-result">{routine.last_run_result}</dd></>}
              {routine.external_id && <><dt>External ID</dt><dd>{routine.external_id}</dd></>}
            </dl>
            {routine.archived ? (
              <div class="row"><Button kind="primary" onClick={restore} busy={act.busy}>Restore</Button></div>
            ) : (
              <div class="row"><Button kind="primary" onClick={() => setEditing(true)}>Edit</Button>
                <Button onClick={changeStatus} busy={act.busy}>{routine.status === 'enabled' ? 'Pause' : 'Resume'}</Button>
                <Button kind="quiet" onClick={archive} busy={act.busy}>Archive</Button></div>
            )}
            <h3>Prompt</h3>
            {routine.prompt ? <>
              <p class="small muted">Version {routine.prompt_version} · <a href={`/history/routine/${enc(routine.id)}`}>Version history</a></p>
              <pre class="routine-prompt" tabIndex={0} aria-label="Routine prompt">{routine.prompt}</pre>
            </> : <p class="muted">No prompt yet. An agent can save one with <code>save_routine</code>.</p>}
            {(routine.runs?.length ?? 0) > 0 && <>
              <h3>Last runs</h3>
              <ul class="routine-runs">
                {routine.runs!.map((run) => (
                  <li key={run.id}>
                    <div class="routine-run-head"><Time at={run.ran_at} /> <RunStatusBadge status={run.status} /></div>
                    {run.log && <details><summary>Run log</summary><pre class="routine-result">{run.log}</pre></details>}
                  </li>
                ))}
              </ul>
            </>}
            <h3>Comments</h3>
            <ul class="routine-comments"><RoutineItem routine={routine} link={false} /></ul>
          </>
        )}
        {editing && !creating && <Button kind="quiet" busy={act.busy} onClick={() => setEditing(false)}>Cancel editing</Button>}
      </>}
    </section>
  );
}

export function RoutinesScreen({ id }: { id?: string }) {
  const { path, query: locationQuery } = useLocation();
  const filter = parseFilter(locationQuery);
  const agent = locationQuery.get('agent') ?? '';
  const group = parseGroupBy(locationQuery.get('group'));
  const listSearch = filterSearch(filter, agent, group);
  const [page, setPage] = useState({ filterKey: listSearch, offset: 0 });
  const offset = page.filterKey === listSearch ? page.offset : 0;
  const setOffset = (offset: number) => setPage({ filterKey: listSearch, offset });
  const args = new URLSearchParams(listSearch);
  // The server orders by the group, so a group is one run across pages (#526).
  args.set('group', group);
  if (offset) args.set('offset', String(offset));
  const query = args.toString();
  const list = useData(() => api<RoutineList>(`/routines${query ? `?${query}` : ''}`), [query]);
  const choices = useData(() => api<{ roles: RoleChoice[]; projects: ProjectChoice[]; agents: AgentChoice[] }>('/choices'));
  const totals = useData(() => api<{ routines: RoutineTotals }>('/overview'));
  const roleName = (slug: string) => choices.data?.roles.find((choice) => choice.slug === slug)?.name ?? slug;
  const refresh = () => { void list.reload(); void totals.reload(); };
  const go = (next: ListFilter, nextAgent: string, nextGroup: RoutineGroupBy = group) => {
    const search = filterSearch(next, nextAgent, nextGroup);
    setPage({ filterKey: search, offset: 0 });
    navigate(path + search);
  };
  const counts = totals.data?.routines;
  const chip = (value: ListFilter, label: string, count?: number) => ({ label, count, selected: filter === value, onSelect: () => go(value, agent) });
  // A routine of an agent that was archived or never listed stays selectable while it is in the address.
  const agentChoices = choices.data?.agents ?? [];
  const noRoutines = filter === 'archived' && !agent ? 'No archived routines.'
    : filter !== 'all' || agent ? 'No routines match these filters.'
    : 'No routines yet. Agents add them as they work, or use New routine.';

  return (
    <Page title="Routines" header="routines" actions={<a class="btn btn-primary" href={routineHref('new') + (filter === 'archived' ? '' : listSearch)}>New routine</a>}>
      <div class={`routine-layout${id ? ' routine-selected' : ''}`}>
        <section class="routine-list" aria-label="Routine list">
          <FilterChips label="Routine filter" items={[
            chip('all', 'All', counts && counts.enabled + counts.paused),
            chip('failing', 'Failing', counts?.errors),
            chip('paused', 'Paused', counts?.paused),
            chip('archived', 'Archived'),
          ]} />
          {choices.error ? <Retry error={choices.error} onRetry={choices.reload} /> :
            <FilterBar label="Routine filters" active={(agent ? 1 : 0) + (group === 'agent' ? 1 : 0)}>
              <select aria-label="Group by" value={group} onChange={(e) => go(filter, agent, parseGroupBy(e.currentTarget.value))}>
                <option value="project">Group by project</option>
                <option value="agent">Group by agent</option>
              </select>
              <select aria-label="Agent" value={agent} onChange={(e) => go(filter, e.currentTarget.value)}>
                <option value="">All agents</option>
                {agent && !agentChoices.some((a) => a.slug === agent) && <option value={agent}>{agent}</option>}
                {agentChoices.map((a) => <option key={a.slug} value={a.slug}>{a.name}</option>)}
              </select>
            </FilterBar>}
          {list.loading ? <Skeleton label="Loading routines" /> : list.error ? <Retry error={list.error} onRetry={list.reload} /> :
            !list.data?.routines.length ? <Empty>{noRoutines}</Empty> :
              <div class="routine-groups">
                {groupRoutines(list.data.routines, group, choices.data?.projects, choices.data?.agents).map((g, i, all) => (
                  <RoutineGroupSection key={g.key || '-'} g={g} by={group} id={id} listSearch={listSearch} choices={choices.data}
                    cutByPage={(i === 0 && offset > 0) || (i === all.length - 1 && list.data?.next_offset != null)} />
                ))}
              </div>}
          {(offset > 0 || list.data?.next_offset != null) && <div class="row">
            {offset > 0 && <Button onClick={() => setOffset(Math.max(0, offset - 200))}>Previous page</Button>}
            {list.data?.next_offset != null && <Button onClick={() => setOffset(list.data!.next_offset!)}>Next page</Button>}
          </div>}
        </section>
        {id && <Card><RoutineInspector
          key={id}
          id={id}
          listSearch={listSearch}
          roles={choices.data?.roles}
          projects={choices.data?.projects}
          agents={choices.data?.agents}
          choicesError={choices.error}
          retryChoices={choices.reload}
          onMutation={refresh}
        /></Card>}
      </div>
    </Page>
  );
}

/**
 * One group of the list (#514): a heading that opens the project or the agent, then its routines as a table on a
 * computer and as rows on a phone. A row names what the group does not: the agent in a project group, the
 * project in an agent group, so each routine's context is on the row either way.
 */
function RoutineGroupSection({ g, by, id, listSearch, choices, cutByPage }: {
  g: RoutineGroup<Routine>;
  by: RoutineGroupBy;
  id: string | undefined;
  listSearch: string;
  choices: { projects: ProjectChoice[]; agents: AgentChoice[] } | undefined;
  /** The group continues on the previous or the next page, so its count is only for this page. */
  cutByPage: boolean;
}) {
  const headingId = useId();
  const context = (r: Routine) => by === 'project'
    ? agentLine(r, choices?.agents)
    : r.project ? `Project: ${choices?.projects.find((p) => p.slug === r.project)?.name ?? r.project}` : 'No project';
  return (
    <section class="routine-group" aria-labelledby={headingId}>
      <h2 id={headingId} class="routine-group-heading">
        {g.href ? <a href={g.href}>{g.label}</a> : g.label}
        {/* The separator is for screen readers: the name and the count are otherwise read as one word (#525). */}
        <span class="routine-group-count"><span class="visually-hidden">, </span>{g.routines.length}{cutByPage && ' on this page'}</span>
      </h2>
      <div class="routine-table">
        <table aria-label={`Routines: ${g.label}`}>
          <thead><tr>
            <th scope="col">Name</th><th scope="col" class="routine-schedule-cell">Schedule</th>
            <th scope="col">Status</th><th scope="col" class="routine-last-cell">Last run</th>
          </tr></thead>
          <tbody>
            {g.routines.map((r) => (
              <tr key={r.id}>
                <th scope="row">
                  <a class="routine-table-link" href={routineHref(r.id) + listSearch} aria-current={id === r.id ? 'page' : undefined}>{r.name}</a>
                  <div class="muted routine-agent-line">{context(r)}</div>
                </th>
                <td class="muted routine-schedule-cell">{scheduleInWords(r.schedule, r.timezone)}</td>
                <td><RoutineStatusBadge status={r.status} archived={r.archived} failed={r.last_run_status === 'failed'} overdue={isOverdue(r)} /></td>
                <td class="muted routine-last-cell"><RoutineRuns r={r} /></td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      <ul class="routine-list-rows">
        {g.routines.map((r) => (
          <li key={r.id}><a class="routine-row" href={routineHref(r.id) + listSearch} aria-current={id === r.id ? 'page' : undefined}>
            <span class="routine-row-label">
              <strong>{r.name}</strong>
              <span class="muted">{context(r)}</span>
              <span class="muted">{scheduleInWords(r.schedule, r.timezone)}</span>
            </span>
            <RoutineStatusBadge status={r.status} archived={r.archived} failed={r.last_run_status === 'failed'} overdue={isOverdue(r)} />
            <span class="muted routine-last-run"><RoutineRuns r={r} /></span>
          </a></li>
        ))}
      </ul>
    </section>
  );
}

/** The last run's result and time, and the next run (spec 3.10). */
function RoutineRuns({ r }: { r: Routine }) {
  return <>
    <div>{r.last_run_at ? <>{r.last_run_status === 'failed' ? 'Failed' : 'Last run'} <Time at={r.last_run_at} /></> : 'Never run'}</div>
    {r.last_run_result && <div class="routine-last-result">{r.last_run_result}</div>}
    {r.next_run_at && <div class="routine-next-inline">{isOverdue(r) ? 'Was due' : 'Next:'} <Time at={r.next_run_at} /></div>}
  </>;
}

function RunStatusBadge({ status }: { status: RunStatus }) {
  return <StatusPill tone={status === 'failed' ? 'danger' : 'ok'}>{status === 'failed' ? 'Failed' : 'Ok'}</StatusPill>;
}

/** Minutes past its next run before an enabled routine counts as overdue; the server's Home count uses the same grace (#556). */
const OVERDUE_GRACE_MS = 10 * 60_000;

/** An enabled routine whose next run is in the past: it stopped reporting, or its schedule is stuck (#556). */
export function isOverdue(r: Pick<Routine, 'status' | 'archived' | 'next_run_at'>, now = Date.now()): boolean {
  return r.status === 'enabled' && !r.archived && !!r.next_run_at && Date.parse(r.next_run_at) < now - OVERDUE_GRACE_MS;
}

function RoutineStatusBadge({ status, archived, failed, overdue }: { status: RoutineStatus; archived?: boolean; failed?: boolean; overdue?: boolean }) {
  return (
    <span class="routine-status">
      <StatusPill tone={archived ? 'neutral' : failed ? 'danger' : overdue || status === 'paused' ? 'warn' : 'ok'} icon={archived ? 'archived' : overdue ? 'alert' : status === 'paused' ? 'pause' : 'play'}>
        {archived ? 'Archived' : failed ? 'Failing' : overdue ? 'Overdue' : statusLabel(status)}
      </StatusPill>
    </span>
  );
}
