import { useEffect, useState } from 'preact/hooks';
import { NavigationIcon, WORKSPACE_NAV_ICONS } from '../navigation-icons.tsx';
import { api, enc } from '../api.ts';
import { Alert, Button, Card, Empty, Page, Time, useData } from '../ui.tsx';
import './overview.css';

type ActiveStatus = 'open' | 'in_progress' | 'blocked' | 'in_review';
interface Overview {
  totals: { projects: number; roles: number; agents: number; open_tasks: number; routines: number };
  statuses: Record<ActiveStatus | 'done' | 'cancelled', number>;
  projects: { id: string; name: string; open: number; done: number }[];
  routines: { enabled: number; paused: number; recent_runs: { id: string; name: string; last_run_at: string }[] };
  attention: { reviews: number; changes: number };
}
const ICONS = {
  projects: 'M12 2 2 7l10 5 10-5-10-5ZM2 12l10 5 10-5M2 17l10 5 10-5',
  agents: 'M17 21v-2a4 4 0 0 0-4-4H7a4 4 0 0 0-4 4v2M17 4a4 4 0 0 1 0 8m4 9v-2a4 4 0 0 0-3-4M14 8a4 4 0 1 1-8 0 4 4 0 0 1 8 0Z',
  tasks: 'M6 5H4v16h16V5h-2M8 3h8v4H8zM8 14l3 3 5-6',
  routines: 'M12 7v5l3 2M22 12a10 10 0 1 1-20 0 10 10 0 0 1 20 0Z',
} as const;
const WORK: { key: ActiveStatus; label: string }[] = [
  { key: 'open', label: 'Open' }, { key: 'in_progress', label: 'In progress' },
  { key: 'blocked', label: 'Blocked' }, { key: 'in_review', label: 'In review' },
];

export function OverviewScreen() {
  const { loading, error, data, reload } = useData(() => api<Overview>('/overview'));
  const [compact, setCompact] = useState(() => !window.matchMedia('(min-width: 900px)').matches);
  useEffect(() => {
    const desktop = window.matchMedia('(min-width: 900px)');
    const update = () => setCompact(!desktop.matches);
    update();
    desktop.addEventListener('change', update);
    return () => desktop.removeEventListener('change', update);
  }, []);
  const tools = <section aria-labelledby="overview-tools">
    <h2 id="overview-tools">Tools</h2>
    <nav class="overview-tools" aria-label="Workspace shortcuts">
      <Shortcut href="/tasks" label="Tasks" icon="tasks" description="Tasks &amp; dependencies" />
      <Shortcut href="/routines" label="Routines" icon="routines" description="Recent runs" />
      <Shortcut href="/changes?tab=changes" label="Changes" icon="changes" description="Review log" />
    </nav>
  </section>;
  return (
    <Page title="Overview">
      {loading ? (
        <div class="overview overview-loading" aria-busy="true" aria-label="Loading overview">
          <div class="overview-counts" aria-hidden="true">
            {[1, 2, 3, 4].map((n) => <div key={n} class="overview-skeleton" />)}
          </div>
          <div class="overview-skeleton overview-skeleton-block" aria-hidden="true" />
          <div class="overview-skeleton overview-skeleton-block" aria-hidden="true" />
        </div>
      ) : error ? (
        <div class="overview"><Alert>{error}</Alert><Button onClick={() => void reload()}>Try again</Button></div>
      ) : data ? (
        <div class="overview">
          <nav class="overview-counts" aria-label="Workspace totals">
            <Count href="/projects" label="Projects" icon="projects" value={data.totals.projects} />
            <Count href="/connections" label="Agents" icon="agents" value={data.totals.agents} />
            <Count href="/tasks" label="Open tasks" icon="tasks" value={data.totals.open_tasks} />
            <Count href="/routines" label="Routines" icon="routines" value={data.totals.routines} />
          </nav>
          {compact && tools}
          {data.totals.roles === 0 && data.totals.open_tasks === 0 && data.statuses.done === 0 && data.statuses.cancelled === 0 && (
            <Card>
              <Empty>No roles or tasks yet.</Empty>
              <div class="overview-links"><a href="/roles">View roles</a><a href="/tasks">View tasks</a></div>
            </Card>
          )}
          <div class="overview-panels">
            <Card>
              <h2>Work status</h2>
              <ul class="overview-rows">
                {WORK.map(({ key, label }) => (
                  <li key={key}><a href={`/tasks?status=${key}`}><span class="overview-status"><i class={`overview-dot overview-${key}`} aria-hidden="true" />{label}</span><strong>{data.statuses[key]}</strong></a></li>
                ))}
              </ul>
              {data.totals.open_tasks > 0 && (
                <div class="overview-breakdown" aria-hidden="true">
                  {WORK.filter(({ key }) => data.statuses[key] > 0).map(({ key }) => (
                    <span key={key} class={`overview-${key}`} style={{ flexGrow: data.statuses[key] }} />
                  ))}
                </div>
              )}
            </Card>
            <Card>
              <h2>Needs your attention</h2>
              {data.attention.reviews + data.attention.changes === 0 ? <Empty>Nothing needs a decision.</Empty> : (
                <ul class="overview-rows">
                  {data.attention.reviews > 0 && <li><a href="/changes"><span>Pending reviews</span><strong>{data.attention.reviews}</strong></a></li>}
                  {data.attention.changes > 0 && <li><a href="/changes?tab=changes"><span>Unreviewed changes</span><strong>{data.attention.changes}</strong></a></li>}
                </ul>
              )}
            </Card>
            <Card>
              <h2>Project progress</h2>
              {data.projects.length === 0 ? <Empty>No projects yet.</Empty> : (
                <ul class="overview-rows overview-projects">
                  {data.projects.map((p) => (
                    <li key={p.id}><a href={`/projects/${enc(p.id)}`}>
                      <span>{p.name}</span><span class="muted">{p.open} open · {p.done} done</span>
                      {p.open + p.done > 0 && <progress aria-label={`${p.name} completion`} value={p.done} max={p.open + p.done} />}
                    </a></li>
                  ))}
                </ul>
              )}
              {data.totals.projects > data.projects.length && <div class="overview-links"><a href="/projects">View all projects</a></div>}
            </Card>
            <Card>
              <h2>Routines</h2>
              {data.totals.routines === 0 ? <Empty>No routines yet.</Empty> : (
                <>
                  <ul class="overview-rows">
                    <li><a href="/routines?status=enabled"><span>Active</span><strong>{data.routines.enabled}</strong></a></li>
                    <li><a href="/routines?status=paused"><span>Paused</span><strong>{data.routines.paused}</strong></a></li>
                  </ul>
                  {data.routines.recent_runs.length === 0 ? <p class="muted">No runs recorded yet.</p> : (
                    <>
                      <h3>Last run{data.routines.recent_runs.length > 1 ? "s" : ""}</h3>
                      <ul class="overview-rows">
                        {data.routines.recent_runs.map((r) => (
                          <li key={r.id}><a href={`/routines/${enc(r.id)}`}><span>{r.name}</span><Time at={r.last_run_at} /></a></li>
                        ))}
                      </ul>
                    </>
                  )}
                </>
              )}
            </Card>
          </div>
          {!compact && tools}
        </div>
      ) : null}
    </Page>
  );
}

function Count({ href, label, value, icon }: { href: string; label: string; value: number; icon: keyof typeof ICONS }) {
  return (
    <a class="overview-count" href={href}>
      <svg aria-hidden="true" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round"><path d={ICONS[icon]} /></svg>
      <span class="overview-count-copy"><span>{label}</span><strong>{value}</strong></span>
    </a>
  );
}

function Shortcut({ href, label, icon, description }: { href: string; label: string; icon: keyof typeof WORKSPACE_NAV_ICONS; description: string }) {
  const labelId = `overview-shortcut-${icon}`;
  return (
    <a class="overview-count overview-tool" href={href} aria-labelledby={labelId} aria-describedby={`${labelId}-description`}>
      <NavigationIcon d={WORKSPACE_NAV_ICONS[icon]} />
      <span class="overview-tool-copy">
        <strong id={labelId}>{label}</strong>
        <span id={`${labelId}-description`}>{description}</span>
      </span>
    </a>
  );
}
