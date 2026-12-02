import { Segments } from '../segments.tsx';
import { useState } from 'preact/hooks';
import { api, ApiError, enc, post } from '../api.ts';
import { navigate, useLocation } from '../router.ts';
import { Alert, Button, Card, Empty, Field, Page, StatusPill, Time, useAction, useData } from '../ui.tsx';
import { RoutineItem } from './content.tsx';
import './routines.css';

type RoutineStatus = 'enabled' | 'paused';
interface Routine {
  id: string;
  name: string;
  role: string;
  schedule: string;
  timezone: string;
  status: RoutineStatus;
  last_run_at: string | null;
  last_run_result: string;
  archived: boolean;
}
interface RoutineDetail extends Routine { rev: number; external_id: string | null }
interface RoutineList { routines: Routine[]; next_offset: number | null }
interface RoleChoice { slug: string; name: string }
const statusLabel = (status: RoutineStatus) => status === 'enabled' ? 'Active' : 'Paused';
const LIST_FILTERS = ['', 'enabled', 'paused', 'archived'] as const;
type ListFilter = typeof LIST_FILTERS[number];
const filterSearch = (value: ListFilter) => value === 'archived' ? '?archived=1' : value ? `?status=${value}` : '';
const routineHref = (id: string) => `/routines/${enc(id)}`;

function Skeleton({ label }: { label: string }) {
  return <div class="routine-skeleton" role="status" aria-label={label}><span></span><span></span><span></span></div>;
}

function Retry({ error, onRetry }: { error: string; onRetry: () => unknown }) {
  return <><Alert>{error}</Alert><Button onClick={() => void onRetry()}>Try again</Button></>;
}

function RoutineForm({ initial, roles, busy, onSave }: {
  initial?: RoutineDetail;
  roles: RoleChoice[];
  busy: boolean;
  onSave: (form: { name: string; role: string; schedule: string; timezone: string; status: RoutineStatus }) => void;
}) {
  const [name, setName] = useState(initial?.name ?? '');
  const [role, setRole] = useState(initial?.role ?? '');
  const [schedule, setSchedule] = useState(initial?.schedule ?? '');
  const [timezone, setTimezone] = useState(initial?.timezone ?? 'UTC');
  const [status, setStatus] = useState<RoutineStatus>(initial?.status ?? 'enabled');
  const field = (setter: (value: string) => void) => (e: Event) => setter((e.currentTarget as HTMLInputElement).value);
  const save = (e: Event) => {
    e.preventDefault();
    onSave({ name: name.trim(), role, schedule: schedule.trim(), timezone: timezone.trim(), status });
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
      <div class="row"><Button type="submit" kind="primary" busy={busy}>{initial ? 'Save routine' : 'Create routine'}</Button></div>
    </form>
  );
}

function RoutineInspector({ id, statusSearch, roles, rolesError, retryRoles, onMutation }: {
  id: string;
  statusSearch: string;
  roles: RoleChoice[] | undefined;
  rolesError: string | null;
  retryRoles: () => unknown;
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
  const toggleArchive = () => {
    if (!routine || act.busy || (!routine.archived && !window.confirm('Archive this routine?'))) return;
    void act.run(async () => {
      await post('/archive', { type: 'routine', id, restore: routine.archived });
      if (routine.archived) {
        navigate(routineHref(id), true);
        await read.reload();
      } else {
        navigate(`/routines${statusSearch}`);
      }
      await onMutation();
    });
  };

  return (
    <section class="routine-inspector" aria-label={title}>
      <header class="routine-mobile-head">
        <a class="back" href={`/routines${statusSearch}`} aria-label="Back to routines">‹</a>
        <h1>{title}</h1>
      </header>
      <h2 class="routine-desktop-heading">{title}</h2>
      {read.loading && routine === undefined ? <Skeleton label="Loading routine" /> :
        read.error ? <Retry error={read.error} onRetry={read.reload} /> :
        !creating && !routine ? <Empty>Routine not found.</Empty> : <>
        {act.error && <Alert>{act.error} <Button onClick={() => void read.reload()}>Reload routine</Button></Alert>}
        {editing ? (
          rolesError ? <Retry error={rolesError} onRetry={retryRoles} /> : !roles ? <Skeleton label="Loading roles" /> :
          <RoutineForm key={routine?.rev ?? 'new'} initial={routine ?? undefined} roles={roles} busy={act.busy} onSave={(form) => {
            if (act.busy) return;
            void act.run(async () => {
              const { role, ...fields } = form;
              const saved = await post<{ id: string }>('/routines', routine
                ? { ...fields, ...(role !== routine.role ? { role } : {}), id, rev: routine.rev }
                : form);
              if (creating) navigate(routineHref(saved.id) + statusSearch, true);
              else {
                setEditing(false);
                await read.reload();
              }
              await onMutation();
            });
          }} />
        ) : routine && (
          <>
            <dl class="routine-fields">
              <dt>Status</dt><dd><RoutineStatusBadge status={routine.status} archived={routine.archived} /></dd>
              <dt>Role</dt><dd><a href={`/roles/${enc(routine.role)}`}>{roles?.find((r) => r.slug === routine.role)?.name ?? routine.role}</a></dd>
              <dt>Schedule</dt><dd>{routine.schedule}</dd>
              <dt>Timezone</dt><dd>{routine.timezone}</dd>
              {routine.external_id && <><dt>External ID</dt><dd><code>{routine.external_id}</code></dd></>}
              <dt>Last run</dt><dd><Time at={routine.last_run_at} /></dd>
              {routine.last_run_result && <><dt>Last result</dt><dd class="routine-result">{routine.last_run_result}</dd></>}
            </dl>
            {routine.archived ? <Button kind="primary" onClick={toggleArchive} busy={act.busy}>Restore</Button> : (
              <div class="row"><Button kind="primary" onClick={() => setEditing(true)}>Edit routine</Button>
                <Button onClick={changeStatus} busy={act.busy}>{routine.status === 'enabled' ? 'Pause' : 'Resume'}</Button>
                <Button kind="quiet" onClick={toggleArchive} busy={act.busy}>Archive</Button></div>
            )}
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
  const requestedStatus = locationQuery.get('status');
  const filter: ListFilter = locationQuery.get('archived') === '1' ? 'archived'
    : requestedStatus === 'enabled' || requestedStatus === 'paused' ? requestedStatus : '';
  const statusSearch = filterSearch(filter);
  const [role, setRole] = useState('');
  const [page, setPage] = useState({ filter, offset: 0 });
  const offset = page.filter === filter ? page.offset : 0;
  const setOffset = (offset: number) => setPage({ filter, offset });
  const args = new URLSearchParams(statusSearch);
  if (role) args.set('role', role);
  if (offset) args.set('offset', String(offset));
  const query = args.toString();
  const list = useData(() => api<RoutineList>(`/routines${query ? `?${query}` : ''}`), [query]);
  const roles = useData(() => api<{ roles: RoleChoice[] }>('/choices'));
  const totals = useData(() => api<{ routines: Record<RoutineStatus, number> }>('/overview'));
  const roleName = (slug: string) => roles.data?.roles.find((choice) => choice.slug === slug)?.name ?? slug;
  const refresh = () => { void list.reload(); void totals.reload(); };

  return (
    <Page title="Routines" header="routines" actions={<a class="btn btn-primary" href={routineHref('new') + (filter === 'archived' ? '' : statusSearch)}>New routine</a>}>
      <div class={`routine-layout${id ? ' routine-selected' : ''}`}>
        <section class="routine-list" aria-label="Routine list">
          {totals.data && <nav class="routine-kpis" aria-label="Routine totals">
            {(['enabled', 'paused'] as const).map((value) => (
              <a key={value} class={`routine-kpi routine-kpi-${value}`} href={`/routines?status=${value}`} aria-current={filter === value ? 'page' : undefined}>
                <RoutineGlyph status={value} /><span>{statusLabel(value)} <strong>{totals.data!.routines[value]}</strong></span>
              </a>
            ))}
          </nav>}
          <div class="routine-filters">
            <Segments label="Status filter" items={LIST_FILTERS.map((value) => {
              const counts = totals.data?.routines;
              return {
                label: value === 'archived' ? 'Archived' : value ? statusLabel(value) : 'All',
                count: counts && value !== 'archived' ? value ? counts[value] : counts.enabled + counts.paused : undefined,
                selected: filter === value,
                onSelect: () => { setPage({ filter: value, offset: 0 }); navigate(path + filterSearch(value)); },
              };
            })} />
            {roles.error ? <Retry error={roles.error} onRetry={roles.reload} /> :
              <label>Role <select value={role} onChange={(e) => { setRole(e.currentTarget.value); setOffset(0); }}>
                <option value="">All roles</option>
                {(roles.data?.roles ?? []).map((r) => <option key={r.slug} value={r.slug}>{r.name}</option>)}
              </select></label>}
          </div>
          {list.loading ? <Skeleton label="Loading routines" /> : list.error ? <Retry error={list.error} onRetry={list.reload} /> :
            !list.data?.routines.length ? <Empty>{filter === 'archived' && !role ? 'No archived routines.' : filter || role ? 'No routines match these filters.' : 'No routines yet.'}</Empty> :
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
                          <th scope="row"><a class="routine-table-link" href={routineHref(r.id) + statusSearch} aria-current={id === r.id ? 'page' : undefined}>{r.name}</a></th>
                          <td>{roleName(r.role)}</td><td class="muted routine-schedule-cell">{r.schedule}</td>
                          <td><RoutineStatusBadge status={r.status} archived={r.archived} /></td>
                          <td class="muted routine-last-cell"><Time at={r.last_run_at} /></td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
                <ul class="routine-list-rows">
                  {list.data.routines.map((r) => (
                    <li key={r.id}><a class="routine-row" href={routineHref(r.id) + statusSearch} aria-current={id === r.id ? 'page' : undefined}>
                      <span class="routine-row-icon"><RoutineGlyph /></span>
                      <span class="routine-row-label"><strong>{r.name}</strong><span class="muted">{roleName(r.role)} · {r.schedule}</span></span>
                      <RoutineStatusBadge status={r.status} archived={r.archived} />
                      <span class="muted routine-last-run">Last run: <Time at={r.last_run_at} /></span>
                    </a></li>
                  ))}
                </ul></>}
          {(offset > 0 || list.data?.next_offset != null) && <div class="row">
            {offset > 0 && <Button onClick={() => setOffset(Math.max(0, offset - 200))}>Previous page</Button>}
            {list.data?.next_offset != null && <Button onClick={() => setOffset(list.data!.next_offset!)}>Next page</Button>}
          </div>}
        </section>
        {id && <Card><RoutineInspector key={id} id={id} statusSearch={statusSearch} roles={roles.data?.roles} rolesError={roles.error} retryRoles={roles.reload} onMutation={refresh} /></Card>}
      </div>
    </Page>
  );
}

function RoutineGlyph({ status }: { status?: RoutineStatus }) {
  return <svg width="20" height="20" viewBox="0 0 24 24" aria-hidden="true" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round">
    {status === 'enabled' ? <path d="M8 5l12 7-12 7z" /> : status === 'paused' ? <path d="M9 5v14m6-14v14" /> :
      <><circle cx="12" cy="12" r="9" /><path d="M12 7v5l3 2" /></>}
  </svg>;
}

function RoutineStatusBadge({ status, archived }: { status: RoutineStatus; archived?: boolean }) {
  return (
    <span class="routine-status">
      <StatusPill tone={archived ? 'neutral' : status === 'paused' ? 'warn' : 'ok'} icon={archived ? 'archived' : status === 'paused' ? 'pause' : 'play'}>
        {archived ? 'Archived' : statusLabel(status)}
      </StatusPill>
    </span>
  );
}
