import { agentRoleLabel } from '../agent-role-label.ts';
import { api, enc, post } from '../api.ts';
import { Alert, Button, Empty, Loading, Page, StatusPill, TaskStatusPill, Time, useAction, useData } from '../ui.tsx';
import { useLocation } from '../router.ts';
import { BrowsePage } from './browse.tsx';
import { entityHref } from './content.tsx';
import { useWorkload, WorkloadCounts } from './workload.tsx';

interface AgentTask {
  id: string;
  title: string;
  status: string;
  role: string | null;
  project: string | null;
}
type AgentEvent = { id: number; at: string; claimed_role: string | null; entity_type: string; entity_id: string | null; action: string; summary: string };

interface AgentOverview {
  id: string;
  archived: boolean;
  slug: string;
  name: string;
  capacity: number;
  platform: { id: string; name: string; active: boolean } | null;
  roles: { id: string; slug: string; name: string; archived: boolean; usable: boolean }[];
  tasks_for_agent: AgentTask[];
  tasks_for_agent_total: number;
  tasks_claimed_total: number;
  recent_total: number;
  tasks_claimed: AgentTask[];
  last_checkpoint: { id: string; done: string; stopped_at: string; next: string; created_at: string; role: string; project: string | null } | null;
  recent: AgentEvent[];
}

function TaskList({ tasks, empty }: { tasks: AgentTask[]; empty: string }) {
  if (!tasks.length) return <Empty>{empty}</Empty>;
  return (
    <ul class="list">
      {tasks.map((t) => (
        <li key={t.id}>
          <a href={`/tasks/${enc(t.id)}`}>
            <strong>{t.title}</strong>
            <span class="muted small">
              <TaskStatusPill status={t.status} />
              {t.role ? ` · @${t.role}` : ''}
              {t.project ? ` · ${t.project}` : ''}
            </span>
          </a>
        </li>
      ))}
    </ul>
  );
}

/** One agent: where it runs, the roles it may take, its tasks, its last checkpoint and what it did last. */
export function AgentScreen({ id }: { id: string }) {
  const agent = useData(() => api<AgentOverview>(`/agents/${enc(id)}`), [id]);
  const workload = useWorkload();
  const restore = useAction();
  const a = agent.data;
  return (
    <Page title={a?.name ?? 'Agent'} back="/connections" actions={a ? <a href="/connections">Edit under its platform</a> : undefined}>
      <Loading error={agent.error} loading={agent.loading}>
        {a && (
          <div class="agent-view">
            {a.archived && <div class="stack">
              <div class="row">
                <Button onClick={() => void restore.run(async () => {
                  await post(`/agents/${enc(a.id)}/restore`, {});
                  void agent.reload();
                  void workload.reload();
                })} busy={restore.busy}>Restore agent</Button>
              </div>
              <p class="muted small">This agent cannot take roles while archived. Restoring another agent on a platform can turn off sole-agent mode.</p>
            </div>}
            {restore.error && <Alert>{restore.error}</Alert>}
            <p class="small">
              {a.platform ? (
                <>
                  Runs on <strong>{a.platform.name}</strong>
                  {' '}<StatusPill tone={a.archived ? 'neutral' : a.platform.active ? 'ok' : 'danger'} icon={a.archived ? 'archived' : a.platform.active ? 'play' : 'alert'}>
                    {a.archived ? 'Archived' : a.platform.active ? 'Active' : 'Revoked'}
                  </StatusPill>
                </>
              ) : (
                <>
                  <StatusPill tone="neutral">No platform yet.</StatusPill> <a href="/connections">Attach it to a platform</a> so it can work.
                </>
              )}{' '}
              <span class="muted">· @{a.slug}</span>
            </p>
            <section class="workload-detail">
              <h2>Workload</h2>
              <WorkloadCounts value={workload.data?.agents[a.id]} error={workload.error} loading={workload.loading} />
              <p class="small muted">
                Status is Active with no in-progress work, or Partially busy when any task is in progress.
                Load is in-progress tasks divided by capacity ({workload.data?.agents[a.id]?.capacity ?? a.capacity ?? '—'}).
                Open tasks are addressed to this agent. In-progress tasks count here if this agent took them, or they are addressed to it and no agent has taken them.
              </p>
            </section>
            <div class="section-head">
              <h2>Assigned roles</h2>
            </div>
            {a.roles.length === 0 ? (
              <Empty>No roles yet.</Empty>
            ) : (
              <p class="platform-roles">
                {a.roles.map((r) => (
                  <a key={r.id} class="chip" href={`/roles/${enc(r.slug)}`}>
                    {agentRoleLabel(r)}
                  </a>
                ))}
              </p>
            )}
            <div class="section-head">
              <h2>Recent tasks addressed to it ({a.tasks_for_agent_total})</h2>
            </div>
            <TaskList tasks={a.tasks_for_agent} empty="No open task is addressed to this agent." />
            {a.tasks_for_agent_total > a.tasks_for_agent.length && <p class="muted">{a.tasks_for_agent_total - a.tasks_for_agent.length} more addressed tasks</p>}
            <p><a href={`/agents/${enc(id)}/tasks`}>All addressed tasks</a></p>
            {a.tasks_claimed.length > 0 && (
              <>
                <div class="section-head">
                  <h2>Other recent tasks it has taken ({a.tasks_claimed_total})</h2>
                </div>
                <TaskList tasks={a.tasks_claimed} empty="" />
                {a.tasks_claimed_total > a.tasks_claimed.length && <p class="muted">{a.tasks_claimed_total - a.tasks_claimed.length} more taken tasks</p>}
                <p><a href={`/agents/${enc(id)}/tasks?kind=taken`}>All other taken tasks</a></p>
              </>
            )}
            <div class="section-head">
              <h2>Last checkpoint</h2>
            </div>
            {a.last_checkpoint ? (
              <div class="checkpoint">
                <span class="small muted">
                  <Time at={a.last_checkpoint.created_at} /> · as @{a.last_checkpoint.role}
                  {a.last_checkpoint.project ? ` · ${a.last_checkpoint.project}` : ''}
                </span>
                <p class="small">Done: {a.last_checkpoint.done}</p>
                <p class="small">Stopped at: {a.last_checkpoint.stopped_at}</p>
                <p class="small">Next: {a.last_checkpoint.next}</p>
              </div>
            ) : (
              <Empty>No checkpoint under this agent's name yet. It is recorded when the agent passes its name in calls.</Empty>
            )}
            <div class="section-head">
              <h2>Recent changes ({a.recent_total})</h2>
            </div>
            <AgentActivity events={a.recent} />
            {a.recent_total > a.recent.length && <p class="muted">{a.recent_total - a.recent.length} more changes</p>}
            <p><a href={`/agents/${enc(id)}/activity`}>All agent activity</a></p>
          </div>
        )}
      </Loading>
    </Page>
  );
}

function AgentActivity({ events }: { events: AgentEvent[] }) {
  if (!events.length) return <Empty>Nothing recorded under this agent's name yet.</Empty>;
  return <ul class="log">{events.map((e) => {
    const href = entityHref(e.entity_type, e.entity_id);
    return <li key={e.id}>
      <div class="log-main">{href ? <a href={href}>{e.summary}</a> : e.summary}</div>
      <div class="small muted"><Time at={e.at} />{e.claimed_role ? ` · as @${e.claimed_role}` : ''}</div>
    </li>;
  })}</ul>;
}

export function AgentTasksScreen({ id }: { id: string }) {
  const { query } = useLocation();
  const taken = query.get('kind') === 'taken';
  return <BrowsePage<AgentTask> title={taken ? 'Other taken tasks' : 'Addressed tasks'} back={`/agents/${enc(id)}`}
    endpoint={`/agents/${enc(id)}/tasks${taken ? '?kind=taken' : ''}`}
    render={(items) => <TaskList tasks={items} empty="No matching open tasks." />} />;
}

export function AgentActivityScreen({ id }: { id: string }) {
  return <BrowsePage<AgentEvent> title="Agent activity" back={`/agents/${enc(id)}`} endpoint={`/agents/${enc(id)}/activity`}
    render={(events) => <AgentActivity events={events} />} />;
}
