import './home.css';
import type { ComponentChildren } from 'preact';
import { api, enc } from '../api.ts';
import { ListRow, Section } from '../components.tsx';
import { agentsNow, routineRows, waitingForYou, workingOn, type TeamAgent } from '../home.ts';
import { versionLine } from '../project-stage.ts';
import { requestsWaitingText } from '../request-line.ts';
import { navigate } from '../router.ts';
import { Button, Empty, Page, StagePill, StatusPill, Time, useData } from '../ui.tsx';
import type { InboxData } from './inbox.tsx';
import type { PersonalData } from '../personal.ts';
import { dueWords } from './tasks.tsx';
import { Progress, type ProjectListRow } from './projects.tsx';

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
  if (data.error) {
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

export function HomeScreen() {
  const inbox = useData(() => api<InboxData>('/inbox'));
  const overview = useData(() => api<Overview>('/overview'));
  const projects = useData(() => api<{ projects: ProjectListRow[] }>('/projects'));
  const team = useData(() => api<Team>('/team'));
  const personal = useData(() => api<PersonalData>('/personal'));
  const today = new Date().toLocaleDateString(undefined, { weekday: 'long', day: 'numeric', month: 'long' });

  return (
    <Page title="Home" header="home" subtitle={today}>
      <div class="home">
        <Section title="Waiting for you" count={inbox.data?.count} class="home-waiting" showAll={{ href: '/inbox', label: 'Open inbox' }}>
          <SectionBody data={inbox} thing="the inbox">
            {(d) => {
              const rows = waitingForYou(d.needs_you);
              return rows.length === 0 ? <Empty>Nothing is waiting for you.</Empty> : (
                <ul class="ui-list">
                  {rows.map((r) => (
                    <ListRow key={r.key} href={r.href} title={r.title}
                      meta={<><span class="home-why">{r.why}</span>{r.project && <> · {r.project}</>}{r.at && <> · <Time at={r.at} /></>}</>} />
                  ))}
                </ul>
              );
            }}
          </SectionBody>
        </Section>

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
                <Empty>No projects yet. Agents add them with save_project, or use New project.</Empty>
                <Button kind="primary" onClick={() => navigate('/projects/new')}>New project</Button>
              </div>
            ) : (
              <ul class="home-project-list" aria-label="Projects">
                {d.projects.map((p) => <ProjectRow key={p.id} p={p} />)}
              </ul>
            )}
          </SectionBody>
        </Section>

        <AgentsNow team={team} />

        <Section title="Routines" class="home-routines" showAll={{ href: '/routines', label: 'All routines' }}>
          <SectionBody data={overview} thing="routines">
            {(d) => {
              if (d.routines.enabled + d.routines.paused === 0) return <Empty>No routines yet.</Empty>;
              const { failing, upcoming } = routineRows(d.routines.failing_runs, d.routines.upcoming_runs);
              if (!failing.length && !upcoming.length) return <Empty>No routine is failing and none is scheduled to run.</Empty>;
              return (
                <ul class="ui-list">
                  {failing.map((r) => (
                    <ListRow key={`failing-${r.id}`} href={`/routines/${enc(r.id)}`} title={r.name} class="home-routine-failing"
                      meta={<>Last run failed <Time at={r.last_run_at} /></>}
                      trailing={<StatusPill tone="danger" icon="alert">Failing</StatusPill>} />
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
      {version && <span class="home-project-version">{version}</span>}
      <span class="home-project-tasks"><Progress name={p.name} slug={p.slug} open={p.open} done={p.done} /></span>
      <span class="home-project-chevron" aria-hidden="true">›</span>
    </li>
  );
}

function AgentsNow({ team }: { team: Loaded<Team> }) {
  const now = team.data ? agentsNow(team.data.agents) : [];
  return (
    <Section title="Agents now" count={team.data ? now.length : undefined} class="home-agents" showAll={{ href: '/team', label: 'Team' }}>
      <SectionBody data={team} thing="agents">
        {(d) => <>{now.length === 0 ? (
          <div class="home-empty">
            <Empty>No agent has been active in the last 24 hours.</Empty>
            <a href="/team">Team</a>
          </div>
        ) : (
          <ul class="ui-list">
            {now.map((a) => {
              // The server lists at most three current tasks; "and N more" uses its exact count.
              const doing = workingOn(a);
              return (
                <ListRow key={a.slug} href={`/agents/${enc(a.slug)}`}
                  title={<>{a.name}{a.platform && <span class="home-platform"> · {a.platform.name}</span>}</>}
                  meta={doing
                    ? <>Working on: {doing.title}{doing.more > 0 && ` and ${doing.more} more`}</>
                    : <>Last active <Time at={a.last_activity_at} /></>} />
              );
            })}
          </ul>
        )}
        {/* Requests between agents that are waiting (spec 3.1, #444): shown only when there are some. */}
        {d.requests.total > 0 && (
          <p class="home-requests"><a href="/team#requests">{requestsWaitingText(d.requests.total)}</a></p>
        )}
        </>}
      </SectionBody>
    </Section>
  );
}
