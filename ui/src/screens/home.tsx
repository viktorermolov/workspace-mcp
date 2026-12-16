import './home.css';
import type { ComponentChildren } from 'preact';
import { useEffect, useId, useRef } from 'preact/hooks';
import { api, enc, post } from '../api.ts';
import { inboxChanged } from '../inbox-events.ts';
import type { WaitingRow } from '../home.ts';
import { ListRow, Section } from '../components.tsx';
import { routineRows, waitingForYou, type TeamAgent } from '../home.ts';
import { versionLine } from '../project-stage.ts';
import { requestsWaitingText } from '../request-line.ts';
import { navigate } from '../router.ts';
import { every } from '../timers.ts';
import { Alert, Button, Empty, Page, StagePill, StatusPill, Time, useAction, useData } from '../ui.tsx';
import type { InboxData } from './inbox.tsx';
import type { PersonalData } from '../personal.ts';
import { dueWords } from './tasks.tsx';
import { CurrentWork, useCurrentWork } from './current-work.tsx';
import { Progress, VersionSet, type ProjectListRow } from './projects.tsx';

/**
 * Home (redesign spec 3.1, #448): in ten seconds, what needs the owner and where each project and agent stands.
 * Read-only. Each section loads on its own from the endpoint of the page it summarises (Inbox, Tasks and Routines
 * counts, Projects, Team, Personal), five requests in parallel with no per-item requests, so one failing section
 * leaves the others on screen. Personal projects and their tasks are not in the tiles or the project list (#442).
 */

type ActiveStatus = 'open' | 'in_progress' | 'blocked' | 'in_review';
const OPEN_STATUSES: ActiveStatus[] = ['open', 'in_progress', 'blocked', 'in_review'];

interface Overview {
  statuses: Record<ActiveStatus | 'done' | 'cancelled', number>;
  routines: {
    enabled: number;
    paused: number;
    errors: number;
    /** Failing routines outside personal projects: the "Failing routines" tile (#442). */
    work_errors?: number;
    upcoming_runs: { id: string; name: string; next_run_at: string }[];
    /** Enabled routines whose next run is past (#556). */
    overdue?: number;
    overdue_runs?: { id: string; name: string; next_run_at: string }[];
    failing_runs: { id: string; name: string; last_run_at: string | null }[];
  };
}

interface Team {
  agents: (TeamAgent & { platform: { name: string } | null })[];
  /** Open requests between agents (#444); Home shows only the count. */
  requests: { total: number };
}

type Loaded<T> = ReturnType<typeof useData<T>>;

/** The section's loading and error states (spec 3 conventions): skeleton rows, or the error with "Try again". */
function SectionBody<T>({ data, thing, rows = 3, children }: {
  data: Loaded<T>;
  thing: string;
  rows?: number;
  children: (value: T) => ComponentChildren;
}) {
  // A failed refresh keeps the data on screen: the page says how old it is instead (#557).
  if (data.error && !data.data) {
    return (
      <div class="home-error">
        <div class="alert alert-error" role="alert">Couldn't load {thing}. {data.error}</div>
        <Button busy={data.loading} onClick={() => void data.reload()}>Try again</Button>
      </div>
    );
  }
  if (!data.data) {
    return (
      <div class="home-skeleton" role="status" aria-label={`Loading ${thing}`}>
        {Array.from({ length: rows }, (_, i) => <span key={i} />)}
      </div>
    );
  }
  return <>{children(data.data)}</>;
}

/** Home reloads its sections this often while the tab is visible, and on return to the tab once its data is older than REFRESH_STALE_MS (#557). */
export const REFRESH_EVERY_MS = 60_000;
export const REFRESH_STALE_MS = 30_000;

type Source = { reload: () => Promise<boolean>; updatedAt?: number; error: string | null; data: unknown };

/** The oldest successful load across the sources, and whether a refresh failed while older data is still shown. */
function freshness(sources: Source[]) {
  const times = sources.map((s) => s.updatedAt);
  return {
    updatedAt: times.every((t) => t !== undefined) ? Math.min(...(times as number[])) : undefined,
    failed: sources.some((s) => s.error && s.data),
  };
}

function useAutoRefresh(sources: Source[]) {
  const latest = useRef(sources);
  latest.current = sources;
  const busy = useRef(false);
  const refresh = async () => {
    if (busy.current) return;
    busy.current = true;
    try { await Promise.all(latest.current.map((s) => s.reload())); } finally { busy.current = false; }
  };
  const refreshRef = useRef(refresh);
  refreshRef.current = refresh;
  useEffect(() => {
    const visible = () => document.visibilityState === 'visible';
    const stale = () => {
      const { updatedAt } = freshness(latest.current);
      return updatedAt === undefined || Date.now() - updatedAt > REFRESH_STALE_MS;
    };
    const stop = every(() => { if (visible()) void refreshRef.current(); }, REFRESH_EVERY_MS);
    const back = () => { if (visible() && stale()) void refreshRef.current(); };
    document.addEventListener('visibilitychange', back);
    window.addEventListener('focus', back);
    window.addEventListener('online', back);
    return () => {
      stop();
      document.removeEventListener('visibilitychange', back);
      window.removeEventListener('focus', back);
      window.removeEventListener('online', back);
    };
  }, []);
  return refresh;
}

function UpdatedLine({ updatedAt, failed, onRefresh }: { updatedAt: number | undefined; failed: boolean; onRefresh: () => void }) {
  if (updatedAt === undefined) return null;
  const at = new Date(updatedAt).toLocaleTimeString(undefined, { hour: '2-digit', minute: '2-digit' });
  return (
    <div class={`home-updated small ${failed ? 'home-updated-failed' : 'muted'}`}>
      <span role="status">{failed ? `Not updated since ${at}: couldn't refresh.` : `Updated ${at}`}</span>
      <Button kind="quiet" onClick={onRefresh}>{failed ? 'Try again' : 'Refresh'}</Button>
    </div>
  );
}

export function HomeScreen() {
  const inbox = useData(() => api<InboxData>('/inbox'));
  const overview = useData(() => api<Overview>('/overview'));
  const projects = useData(() => api<{ projects: ProjectListRow[] }>('/projects'));
  const team = useData(() => api<Team>('/team'));
  const personal = useData(() => api<PersonalData>('/personal'));
  const work = useCurrentWork();
  const today = new Date().toLocaleDateString(undefined, { weekday: 'long', day: 'numeric', month: 'long' });
  const sources: Source[] = [inbox, overview, projects, team, personal, work];
  const refresh = useAutoRefresh(sources);
  const { updatedAt, failed } = freshness(sources);

  return (
    <Page title="Home" header="home" subtitle={today} actions={<UpdatedLine updatedAt={updatedAt} failed={failed} onRefresh={() => void refresh()} />}>
      <div class="home">
        <Section title="Waiting for you" count={inbox.data?.count} class="home-waiting" showAll={{ href: '/inbox', label: 'Open inbox' }}>
          <SectionBody data={inbox} thing="the inbox">
            {(d) => {
              const rows = waitingForYou(d.needs_you);
              const hidden = d.count - rows.length;
              return rows.length === 0 ? <Empty>Nothing is waiting for you.</Empty> : (
                <>
                  <ul class="ui-list">
                    {rows.map((r) => <WaitingItem key={r.key} r={r} onRead={() => { void inbox.reload(); void work.reload(); }} />)}
                  </ul>
                  {hidden > 0 && <a class="cw-more small" href="/inbox">and {hidden} more in the Inbox</a>}
                </>
              );
            }}
          </SectionBody>
        </Section>

        <CurrentWork data={work} footer={<RequestsLine team={team} />} />

        <nav class="home-tiles" aria-label="At a glance">
          <SectionBody data={overview} thing="task and routine counts" rows={4}>
            {(d) => {
              const open = OPEN_STATUSES.reduce((sum, s) => sum + d.statuses[s], 0);
              return (
                <>
                  {/* "Open" is the Tasks list's default filter: not done and not cancelled (spec 3 conventions). */}
                  {/* Open is the Tasks list's default, so its address is plain `/tasks`; `?status=open` is an old address that redirects there. */}
                  <Tile href="/tasks" label="Open tasks" value={open} />
                  <Tile href="/tasks?status=blocked" label="Blocked" value={d.statuses.blocked} tone="danger" />
                  <Tile href="/tasks?status=in_review" label="In review" value={d.statuses.in_review} />
                  {/* The Routines list's failing filter is `errors=1` until slice 15 adds `status=failing`. */}
                  <Tile href="/routines?errors=1" label="Failing routines" value={d.routines.work_errors ?? d.routines.errors} tone="danger" />
                </>
              );
            }}
          </SectionBody>
        </nav>

        <Section title="Projects" count={projects.data?.projects.length} class="home-projects" showAll={{ href: '/projects', label: 'All projects' }}>
          <SectionBody data={projects} thing="projects">
            {(d) => d.projects.length === 0 ? (
              <div class="home-empty">
                <Empty>No projects yet. Agents add them as they work, or use New project.</Empty>
                <Button kind="primary" onClick={() => navigate('/projects/new')}>New project</Button>
              </div>
            ) : (
              <ul class="home-project-list" aria-label="Projects">
                {d.projects.map((p) => <ProjectRow key={p.id} p={p} />)}
              </ul>
            )}
          </SectionBody>
        </Section>

        <Section title="Routines" class="home-routines" showAll={{ href: '/routines', label: 'All routines' }}>
          <SectionBody data={overview} thing="routines">
            {(d) => {
              if (d.routines.enabled + d.routines.paused === 0) return <Empty>No routines yet.</Empty>;
              const { failing, overdue, upcoming } = routineRows(d.routines.failing_runs, d.routines.upcoming_runs, d.routines.overdue_runs ?? []);
              if (!failing.length && !overdue.length && !upcoming.length) return <Empty>No routine is failing and none is scheduled to run.</Empty>;
              return (
                <ul class="ui-list">
                  {failing.map((r) => (
                    <ListRow key={`failing-${r.id}`} href={`/routines/${enc(r.id)}`} title={r.name} class="home-routine-failing"
                      meta={<>Last run failed <Time at={r.last_run_at} /></>}
                      trailing={<StatusPill tone="danger" icon="alert">Failing</StatusPill>} />
                  ))}
                  {overdue.map((r) => (
                    <ListRow key={`overdue-${r.id}`} href={`/routines/${enc(r.id)}`} title={r.name} class="home-routine-overdue"
                      meta={<>Was due <Time at={r.next_run_at} /></>}
                      trailing={<StatusPill tone="warn" icon="alert">Overdue</StatusPill>} />
                  ))}
                  {upcoming.map((r) => (
                    <ListRow key={`next-${r.id}`} href={`/routines/${enc(r.id)}`} title={r.name} meta={<>Next run <Time at={r.next_run_at} /></>} />
                  ))}
                </ul>
              );
            }}
          </SectionBody>
        </Section>

        <PersonalCard personal={personal} />
      </div>
    </Page>
  );
}

/** A "Waiting for you" row. A task row has "Mark as read" under it, as in the Inbox; the link stays the whole row above it. */
function WaitingItem({ r, onRead }: { r: WaitingRow; onRead: () => void }) {
  const act = useAction();
  const titleId = useId();
  const meta = <><span class="home-why">{r.why}</span>{r.project && <> · {r.project}</>}{r.at && <> · <Time at={r.at} /></>}</>;
  if (!r.read) return <ListRow href={r.href} title={r.title} meta={meta} />;
  const { task, upTo } = r.read;
  return (
    <li class="ui-list-row home-waiting-row">
      <a href={r.href}>
        <span class="ui-list-row-copy">
          <strong id={titleId}>{r.title}</strong>
          <span class="ui-list-row-meta">{meta}</span>
        </span>
        <span class="ui-list-row-chevron" aria-hidden="true">›</span>
      </a>
      <div class="home-row-foot">
        <Button busy={act.busy} aria-describedby={titleId}
          onClick={() => void act.run(async () => { await post(`/tasks/${enc(task)}/read`, { up_to: upTo }); inboxChanged(); onRead(); })}>
          Mark as read
        </Button>
      </div>
      {act.error && <Alert>{act.error}</Alert>}
    </li>
  );
}

/** How many personal tasks the Home card lists (spec 3.1: the next 3 by due date). */
const PERSONAL_SHOWN = 3;

/** Personal (spec 3.1): the open personal tasks count and the next three by due date, or how to set it up. */
function PersonalCard({ personal }: { personal: Loaded<PersonalData> }) {
  const d = personal.data;
  const setUp = !!d && d.projects.length > 0;
  return (
    <Section title="Personal" count={setUp ? d.tasks.total : undefined} class="home-personal"
      showAll={setUp ? { href: '/personal', label: 'Open Personal' } : undefined}>
      <SectionBody data={personal} thing="personal tasks">
        {(v) => {
          if (v.projects.length === 0) {
            return (
              <div class="home-empty">
                <Empty>Personal isn't set up yet.</Empty>
                <a href="/personal?setup=1">Set up Personal</a>
              </div>
            );
          }
          const next = v.tasks.items.slice(0, PERSONAL_SHOWN);
          if (next.length === 0) return <Empty>No open personal tasks.</Empty>;
          const several = v.projects.length > 1;
          return (
            <ul class="ui-list">
              {next.map((t) => (
                <ListRow key={t.id} href={`/tasks/${enc(t.id)}`} title={t.title}
                  meta={<>{t.due_date ? <>Due <time dateTime={t.due_date}>{dueWords(t.due_date)}</time></> : 'No due date'}
                    {several && t.project_name && <> · {t.project_name}</>}</>} />
              ))}
            </ul>
          );
        }}
      </SectionBody>
    </Section>
  );
}

/** A tile of "At a glance": its label and number, opening the filtered list. Blocked and failing turn red only when not zero (principle 7). */
function Tile({ href, label, value, tone }: { href: string; label: string; value: number; tone?: 'danger' }) {
  return (
    <a class={`home-tile${tone && value > 0 ? ` home-tile-${tone}` : ''}`} href={href}>
      <span class="home-tile-label">{label}</span>{' '}
      <strong class="home-tile-value">{value}</strong>
    </a>
  );
}

/**
 * A project row (spec 3.1): name and stage, the version line, then progress. The name's link covers the row and
 * opens the project; the "open · done" counts are their own link to the project's open tasks, so the number
 * matches the list it opens.
 */
function ProjectRow({ p }: { p: ProjectListRow }) {
  const version = versionLine(p.stage, p.live_version, p.next_version);
  return (
    <li class="home-project">
      <span class="home-project-name">
        <a class="home-project-link" href={`/projects/${enc(p.slug)}`}><strong>{p.name}</strong></a>
      </span>
      <span class="home-project-stage">{p.stage ? <StagePill stage={p.stage} /> : <span class="muted">No stage</span>}</span>
      {version && <span class="home-project-version">{version} · <VersionSet p={p} short /></span>}
      <span class="home-project-tasks"><Progress name={p.name} slug={p.slug} open={p.open} done={p.done} /></span>
      <span class="home-project-chevron" aria-hidden="true">›</span>
    </li>
  );
}

/** Requests between agents that are waiting (spec 3.1, #444): shown only when there are some. */
function RequestsLine({ team }: { team: Loaded<Team> }) {
  const n = team.data?.requests.total ?? 0;
  return n > 0 ? <p class="home-requests"><a href="/team#requests">{requestsWaitingText(n)}</a></p> : null;
}
