import { Segments } from '../segments.tsx';
import { useState } from 'preact/hooks';
import { api, ApiError, enc, post } from '../api.ts';
import { navigate, useLocation } from '../router.ts';
import { Alert, BackLink, Badge, Button, Card, Empty, Field, Page, PhoneSearch, StatusPill, Time, useAction, useData } from '../ui.tsx';
import { RoutineItem } from './content.tsx';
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
  /** A routine of a personal project carries a "Personal" tag, with no separate filter (spec 3.10, #442). */
  personal?: boolean;
}
interface RoutineRun { id: string; ran_at: string; status: RunStatus; log: string }
interface RoutineDetail extends Routine {
  rev: number;
  external_id?: string | null;
  runs?: RoutineRun[];
}
interface RoutineList { routines: Routine[]; next_offset: number | null }
interface RoleChoice { slug: string; name: string }
interface ProjectChoice { slug: string; name: string }
interface AgentChoice { slug: string; name: string }
interface RoutineTotals {
  enabled: number;
  paused: number;
  errors: number;
  upcoming: number;
}
const statusLabel = (status: RoutineStatus) => status === 'enabled' ? 'Active' : 'Paused';
const routineHref = (id: string) => `/routines/${enc(id)}`;

type ListFilter =
  | { kind: 'all' }
  | { kind: 'status'; status: RoutineStatus }
  | { kind: 'archived' }
  | { kind: 'errors' }
  | { kind: 'upcoming' };

function parseFilter(query: URLSearchParams): ListFilter {
  if (query.get('errors') === '1') return { kind: 'errors' };
  if (query.get('upcoming') === '1') return { kind: 'upcoming' };
  if (query.get('archived') === '1') return { kind: 'archived' };
  const status = query.get('status');
  if (status === 'enabled' || status === 'paused') return { kind: 'status', status };
  return { kind: 'all' };
}

function filterSearch(filter: ListFilter): string {
  if (filter.kind === 'status') return `?status=${filter.status}`;
  if (filter.kind === 'archived') return '?archived=1';
  if (filter.kind === 'errors') return '?errors=1';
  if (filter.kind === 'upcoming') return '?upcoming=1';
  return '';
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
              <dt>Status</dt><dd><RoutineStatusBadge status={routine.status} archived={routine.archived} /></dd>
              <dt>Role</dt><dd><a href={`/roles/${enc(routine.role)}`}>{roles?.find((r) => r.slug === routine.role)?.name ?? routine.role}</a></dd>
              <dt>Schedule</dt><dd>{routine.schedule}</dd>
              <dt>Timezone</dt><dd>{routine.timezone}</dd>
              <dt>Last run</dt><dd><Time at={routine.last_run_at} /></dd>
              {routine.last_run_status && <><dt>Last result status</dt><dd><RunStatusBadge status={routine.last_run_status} /></dd></>}
              {routine.last_run_result && <><dt>Last result</dt><dd class="routine-result">{routine.last_run_result}</dd></>}
              <dt>Next run</dt><dd><Time at={routine.next_run_at} /></dd>
              {routine.project && <><dt>Project</dt><dd><a href={`/projects/${enc(routine.project)}`}>{projects?.find((p) => p.slug === routine.project)?.name ?? routine.project}</a></dd></>}
              {routine.agent && <><dt>Agent</dt><dd>{agents?.find((a) => a.slug === routine.agent)?.name ?? routine.agent}</dd></>}
              {routine.timeout_seconds != null && <><dt>Timeout</dt><dd>{routine.timeout_seconds}s</dd></>}
              {routine.retries != null && <><dt>Retries</dt><dd>{routine.retries}</dd></>}
              {routine.external_id && <><dt>External ID</dt><dd>{routine.external_id}</dd></>}
            </dl>
            {routine.archived ? (
              <div class="row"><Button kind="primary" onClick={restore} busy={act.busy}>Restore</Button></div>
            ) : (
              <div class="row"><Button kind="primary" onClick={() => setEditing(true)}>Edit routine</Button>
                <Button onClick={changeStatus} busy={act.busy}>{routine.status === 'enabled' ? 'Pause' : 'Resume'}</Button>
                <Button kind="quiet" onClick={archive} busy={act.busy}>Archive</Button></div>
            )}
            {(routine.runs?.length ?? 0) > 0 && <>
              <h3>Run history</h3>
              <ul class="routine-runs">
                {routine.runs!.map((run) => (
                  <li key={run.id}>
                    <div class="routine-run-head"><Time at={run.ran_at} /> <RunStatusBadge status={run.status} /></div>
                    {run.log && <pre class="routine-result">{run.log}</pre>}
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
  const listSearch = filterSearch(filter);
  const [role, setRole] = useState('');
  const [page, setPage] = useState({ filterKey: listSearch, offset: 0 });
  const offset = page.filterKey === listSearch ? page.offset : 0;
  const setOffset = (offset: number) => setPage({ filterKey: listSearch, offset });
  const args = new URLSearchParams();
  if (filter.kind === 'status') args.set('status', filter.status);
  if (filter.kind === 'archived') args.set('archived', '1');
  if (filter.kind === 'errors') args.set('errors', '1');
  if (filter.kind === 'upcoming') args.set('upcoming', '1');
  if (role) args.set('role', role);
  if (offset) args.set('offset', String(offset));
  const query = args.toString();
  const list = useData(() => api<RoutineList>(`/routines${query ? `?${query}` : ''}`), [query]);
  const choices = useData(() => api<{ roles: RoleChoice[]; projects: ProjectChoice[]; agents: AgentChoice[] }>('/choices'));
  const totals = useData(() => api<{ routines: RoutineTotals }>('/overview'));
  const roleName = (slug: string) => choices.data?.roles.find((choice) => choice.slug === slug)?.name ?? slug;
  const refresh = () => { void list.reload(); void totals.reload(); };
  const goFilter = (next: ListFilter) => {
    const search = filterSearch(next);
    setPage({ filterKey: search, offset: 0 });
    navigate(path + search);
  };
  const kpiSelected = (kind: ListFilter['kind'], status?: RoutineStatus) => {
    if (kind === 'status') return filter.kind === 'status' && filter.status === status;
    return filter.kind === kind;
  };

  return (
    <Page title="Routines" header="routines" actions={<a class="btn btn-primary" href={routineHref('new') + (filter.kind === 'archived' ? '' : listSearch)}>New routine</a>}>
      <div class={`routine-layout${id ? ' routine-selected' : ''}`}>
        <section class="routine-list" aria-label="Routine list">
          {totals.data && <nav class="routine-kpis" aria-label="Routine totals">
            {(['enabled', 'paused'] as const).map((value) => (
              <a key={value} class={`routine-kpi routine-kpi-${value}`} href={`/routines?status=${value}`} aria-current={kpiSelected('status', value) ? 'page' : undefined}>
                <RoutineGlyph status={value} /><span>{statusLabel(value)} <strong>{totals.data!.routines[value]}</strong></span>
              </a>
            ))}
            {totals.data.routines.errors > 0 && (
              <a class="routine-kpi routine-kpi-errors" href="/routines?errors=1" aria-current={kpiSelected('errors') ? 'page' : undefined}>
                <RoutineGlyph kind="errors" /><span>Errors <strong>{totals.data.routines.errors}</strong></span>
              </a>
            )}
            {totals.data.routines.upcoming > 0 && (
              <a class="routine-kpi routine-kpi-upcoming" href="/routines?upcoming=1" aria-current={kpiSelected('upcoming') ? 'page' : undefined}>
                <RoutineGlyph kind="upcoming" /><span>Upcoming <strong>{totals.data.routines.upcoming}</strong></span>
              </a>
            )}
          </nav>}
          <div class="routine-filters">
            <Segments label="Status filter" items={([
              { kind: 'all' as const, label: 'All' },
              { kind: 'status' as const, status: 'enabled' as const, label: 'Active' },
              { kind: 'status' as const, status: 'paused' as const, label: 'Paused' },
              { kind: 'archived' as const, label: 'Archived' },
            ]).map((item) => {
              const counts = totals.data?.routines;
              const count = !counts || item.kind === 'archived' ? undefined
                : item.kind === 'all' ? counts.enabled + counts.paused
                : counts[item.status];
              const selected = item.kind === 'all' ? filter.kind === 'all'
                : item.kind === 'archived' ? filter.kind === 'archived'
                : filter.kind === 'status' && filter.status === item.status;
              return {
                label: item.label,
                count,
                selected,
                onSelect: () => goFilter(
                  item.kind === 'all' ? { kind: 'all' }
                    : item.kind === 'archived' ? { kind: 'archived' }
                    : { kind: 'status', status: item.status },
                ),
              };
            })} />
            {choices.error ? <Retry error={choices.error} onRetry={choices.reload} /> :
              <label>Role <select value={role} onChange={(e) => { setRole(e.currentTarget.value); setOffset(0); }}>
                <option value="">All roles</option>
                {(choices.data?.roles ?? []).map((r) => <option key={r.slug} value={r.slug}>{r.name}</option>)}
              </select></label>}
          </div>
          {list.loading ? <Skeleton label="Loading routines" /> : list.error ? <Retry error={list.error} onRetry={list.reload} /> :
            !list.data?.routines.length ? <Empty>{filter.kind === 'archived' && !role ? 'No archived routines.' : filter.kind !== 'all' || role ? 'No routines match these filters.' : 'No routines yet.'}</Empty> :
              <>
                <div class="routine-table">
                  <table aria-label="Routines">
                    <thead><tr>
                      <th scope="col">Name</th><th scope="col">Role</th><th scope="col" class="routine-schedule-cell">Schedule</th>
                      <th scope="col">Status</th><th scope="col" class="routine-last-cell">Last run</th>
                    </tr></thead>
                    <tbody>
                      {list.data.routines.map((r) => (
                        <tr key={r.id}>
                          <th scope="row"><a class="routine-table-link" href={routineHref(r.id) + listSearch} aria-current={id === r.id ? 'page' : undefined}>{r.name}</a>{r.personal && <> <Badge>Personal</Badge></>}</th>
                          <td>{roleName(r.role)}</td><td class="muted routine-schedule-cell">{r.schedule}</td>
                          <td><RoutineStatusBadge status={r.status} archived={r.archived} failed={r.last_run_status === 'failed'} /></td>
                          <td class="muted routine-last-cell">
                            <Time at={r.last_run_at} />
                            {r.next_run_at && <div class="routine-next-inline">Next: <Time at={r.next_run_at} /></div>}
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
                <ul class="routine-list-rows">
                  {list.data.routines.map((r) => (
                    <li key={r.id}><a class="routine-row" href={routineHref(r.id) + listSearch} aria-current={id === r.id ? 'page' : undefined}>
                      <span class="routine-row-icon"><RoutineGlyph /></span>
                      <span class="routine-row-label"><strong>{r.name}{r.personal && <> <Badge>Personal</Badge></>}</strong><span class="muted">{roleName(r.role)} · {r.schedule}</span></span>
                      <RoutineStatusBadge status={r.status} archived={r.archived} failed={r.last_run_status === 'failed'} />
                      <span class="muted routine-last-run">
                        Last run: <Time at={r.last_run_at} />
                        {r.next_run_at && <> · Next: <Time at={r.next_run_at} /></>}
                      </span>
                    </a></li>
                  ))}
                </ul></>}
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

function RoutineGlyph({ status, kind }: { status?: RoutineStatus; kind?: 'errors' | 'upcoming' }) {
  return <svg width="20" height="20" viewBox="0 0 24 24" aria-hidden="true" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round">
    {kind === 'errors' ? <><circle cx="12" cy="12" r="9" /><path d="M15 9l-6 6m0-6l6 6" /></> :
      kind === 'upcoming' ? <><circle cx="12" cy="12" r="9" /><path d="M12 7v5l3 2" /></> :
      status === 'enabled' ? <path d="M8 5l12 7-12 7z" /> : status === 'paused' ? <path d="M9 5v14m6-14v14" /> :
      <><circle cx="12" cy="12" r="9" /><path d="M12 7v5l3 2" /></>}
  </svg>;
}

function RunStatusBadge({ status }: { status: RunStatus }) {
  return <StatusPill tone={status === 'failed' ? 'danger' : 'ok'}>{status === 'failed' ? 'Failed' : 'Ok'}</StatusPill>;
}

function RoutineStatusBadge({ status, archived, failed }: { status: RoutineStatus; archived?: boolean; failed?: boolean }) {
  return (
    <span class="routine-status">
      <StatusPill tone={archived ? 'neutral' : failed ? 'danger' : status === 'paused' ? 'warn' : 'ok'} icon={archived ? 'archived' : status === 'paused' ? 'pause' : 'play'}>
        {archived ? 'Archived' : failed ? 'Error' : statusLabel(status)}
      </StatusPill>
    </span>
  );
}
