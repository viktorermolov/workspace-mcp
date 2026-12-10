import type { ComponentChildren } from 'preact';
import { groupAgentDocuments, type AgentDocumentItem } from '../agent-documents.ts';
import { agentRoleLabel } from '../agent-role-label.ts';
import { api, enc, post } from '../api.ts';
import { Markdown } from '../markdown.ts';
import { AgentOpenTasks } from './current-work.tsx';
import { OverflowMenu, RequestRows, Section, SyncLine } from '../components.tsx';
import type { RequestList } from '../request-line.ts';
import { Alert, Button, Empty, Loading, Page, StatusPill, TaskStatusPill, Time, useAction, useData } from '../ui.tsx';
import { useLocation } from '../router.ts';
import { BrowsePage } from './browse.tsx';
import { entityHref } from './content.tsx';
import { useWorkload, WorkloadCounts } from './workload.tsx';
import './agent.css';

interface AgentTask {
  id: string;
  title: string;
  status: string;
  role: string | null;
  project: string | null;
}
type AgentEvent = { id: number; at: string; claimed_role: string | null; entity_type: string; entity_id: string | null; action: string; summary: string };

interface InstructionRole {
  id: string;
  slug: string;
  name: string;
  instruction: string;
  instruction_version: number;
  updated_at: string;
}

interface WorkingRules {
  id: string;
  slug: string;
  text: string;
  version: number;
  updated_at: string;
}

interface AgentOverview {
  id: string;
  archived: boolean;
  slug: string;
  name: string;
  capacity: number;
  platform: { id: string; name: string; active: boolean } | null;
  roles: { id: string; slug: string; name: string; archived: boolean; usable: boolean }[];
  instructions: { working_rules: WorkingRules | null; roles: InstructionRole[] };
  documents: AgentDocumentItem[];
  tasks_for_agent: AgentTask[];
  tasks_for_agent_total: number;
  tasks_claimed_total: number;
  recent_total: number;
  tasks_claimed: AgentTask[];
  last_checkpoint: { id: string; done: string; stopped_at: string; next: string; created_at: string; role: string; project: string | null } | null;
  recent: AgentEvent[];
  /** Open requests between agents this agent asked, and those asked of it (#444). */
  requests: { asked_by: RequestList; asked_of: RequestList };
}

const ADDRESSED_EMPTY = (
  <>
    No open task is addressed to this agent. Create one with <a href="/tasks/new">New task</a> and assign this agent, or ask a connected agent to add one.
  </>
);

function TaskList({ tasks, empty }: { tasks: AgentTask[]; empty: ComponentChildren }) {
  if (!tasks.length) return empty ? <Empty>{empty}</Empty> : null;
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

function instructionEmpty(text: string | null | undefined): boolean {
  return !(text ?? '').trim();
}

function InstructionsSection({ instructions }: { instructions: AgentOverview['instructions'] }) {
  const rules = instructions.working_rules;
  const roles = instructions.roles;
  const rulesEmpty = !rules || instructionEmpty(rules.text);
  const roleEmpties = roles.map((r) => instructionEmpty(r.instruction));
  const allEmpty = rulesEmpty && (roles.length === 0 || roleEmpties.every(Boolean));

  if (allEmpty) {
    return (
      <>
        <div class="section-head">
          <h2>Instructions</h2>
        </div>
        <Empty>
          No instructions yet. Add working rules under <a href="/rules">Working rules</a>, or a role instruction under <a href="/team#roles">Team</a>.
        </Empty>
      </>
    );
  }

  let sourceIndex = 0;
  return (
    <>
      <div class="section-head">
        <h2>Instructions</h2>
      </div>
      <div class="agent-accordions">
        <details class="agent-accordion" open={sourceIndex++ === 0}>
          <summary>
            {rulesEmpty ? (
              <span class="muted">No working rules yet. Add them under <a href="/rules" onClick={(e) => e.stopPropagation()}>Working rules</a>.</span>
            ) : (
              <>
                <a class="agent-accordion-title" href="/rules" onClick={(e) => e.stopPropagation()}>Working rules</a>
                <span class="small muted">Version {rules!.version} · <Time at={rules!.updated_at} /> · <a href="/history/rules" onClick={(e) => e.stopPropagation()}>What changed</a></span>
              </>
            )}
          </summary>
          {!rulesEmpty && (
            <div class="agent-accordion-body read-main">
              <Markdown text={rules!.text} />
            </div>
          )}
        </details>
        {roles.map((r, i) => {
          const empty = roleEmpties[i]!;
          const open = sourceIndex++ === 0;
          return (
            <details key={r.id} class="agent-accordion" open={open}>
              <summary>
                {empty ? (
                  <span class="muted">
                    No instruction for this role yet. Add it on the <a href={`/roles/${enc(r.slug)}`} onClick={(e) => e.stopPropagation()}>role</a>.
                  </span>
                ) : (
                  <>
                    <a class="agent-accordion-title" href={`/roles/${enc(r.slug)}`} onClick={(e) => e.stopPropagation()}>{r.name} instruction</a>
                    <span class="small muted">Version {r.instruction_version} · <Time at={r.updated_at} /> · <a href={`/history/role/${enc(r.id)}`} onClick={(e) => e.stopPropagation()}>What changed</a></span>
                  </>
                )}
              </summary>
              {!empty && (
                <div class="agent-accordion-body read-main">
                  <Markdown text={r.instruction} />
                </div>
              )}
            </details>
          );
        })}
      </div>
    </>
  );
}

function attachedLabel(d: AgentDocumentItem) {
  const scope = d.attached_to;
  switch (scope.type) {
    case 'workspace':
      return <>Attached to Workspace</>;
    case 'role':
      return <>Attached to Role <a href={`/roles/${enc(scope.slug)}`} onClick={(e) => e.stopPropagation()}>{scope.name}</a></>;
    case 'project':
      return <>Attached to Project <a href={`/projects/${enc(scope.slug)}`} onClick={(e) => e.stopPropagation()}>{scope.name}</a></>;
    default: {
      const _exhaustive: never = scope;
      return _exhaustive;
    }
  }
}

function DocumentsSection({ documents }: { documents: AgentDocumentItem[] }) {
  const n = documents.length;
  return (
    <>
      <div class="section-head">
        <h2>Documents{n > 0 ? ` (${n})` : ''}</h2>
      </div>
      {n === 0 ? (
        <Empty>
          No documents apply to this agent yet. Attach one to the workspace, to a project it works in, or to one of its roles, from <a href="/documents">Documents</a>.
        </Empty>
      ) : (
        <div class="agent-doc-groups">
          {groupAgentDocuments(documents).map((group) => (
            <div key={group.key} class="agent-doc-group">
              <h3 class="agent-doc-group-heading">
                {group.kind === 'workspace' ? (
                  'Workspace'
                ) : group.kind === 'role' ? (
                  <>Role · <a href={`/roles/${enc(group.slug)}`}>{group.name}</a></>
                ) : (
                  <>Project · <a href={`/projects/${enc(group.slug)}`}>{group.name}</a></>
                )}
              </h3>
              <ul class="list agent-doc-list">
                {group.docs.map((d) => (
                  <li key={d.id}>
                    <details class="agent-accordion agent-doc-accordion">
                      <summary>
                        <span class={`agent-doc-title${d.archived ? ' muted' : ''}`}>{d.title}{d.archived ? ' · Archived' : ''}</span>
                        <span class="small muted agent-doc-meta">
                          {d.kind} · v{d.version} · <Time at={d.updated_at} />
                          {' · '}
                          {attachedLabel(d)}
                        </span>
                        <SyncLine doc={{ synced_at: d.synced_at ?? null, synced_by: d.synced_by ?? null, sync_stale: !!d.sync_stale }} />
                      </summary>
                      <div class="agent-accordion-body">
                        <div class="read-main">
                          <h3 class="agent-doc-open-title">{d.title}</h3>
                          <p class="small muted">Version {d.version} · Updated <Time at={d.updated_at} /></p>
                          <Markdown text={d.body} />
                          <p class="small"><a href={`/documents/${enc(d.id)}`}>Open</a></p>
                        </div>
                      </div>
                    </details>
                  </li>
                ))}
              </ul>
            </div>
          ))}
        </div>
      )}
    </>
  );
}

/** The question before archiving an agent (spec 3.8: "Archive agent" asks first). */
/**
 * Requests (spec 3.8, #444): the open requests between agents this agent asked, and those asked of it (addressed
 * to it, or to a role it takes when no agent is named).
 */
function RequestsSection({ requests }: { requests: AgentOverview['requests'] }) {
  const part = (title: string, list: RequestList, none: string) => (
    <div class="agent-requests-part">
      <h3>{title} <span class="ui-section-count">{list.total}</span></h3>
      {list.items.length ? <RequestRows label={title} requests={list.items} /> : <p class="muted small">{none}</p>}
      {list.total > list.items.length && <p class="muted small">Showing {list.items.length} of {list.total} open requests.</p>}
    </div>
  );
  return (
    <Section id="requests" title="Requests" class="agent-requests">
      {part('Asked by this agent', requests.asked_by, 'This agent has no open request to other agents.')}
      {part('Asked of this agent', requests.asked_of, 'No open request from another agent is waiting for this agent.')}
    </Section>
  );
}

export function archiveAgentQuestion(name: string): string {
  return `Archive ${name}? It stops taking roles and tasks until you restore it. Its tasks and history stay.`;
}

/** One agent: where it runs, the roles it may take, its instructions and documents, its tasks, its last checkpoint and what it did last. */
export function AgentScreen({ id }: { id: string }) {
  const agent = useData(() => api<AgentOverview>(`/agents/${enc(id)}`), [id]);
  const workload = useWorkload();
  const restore = useAction();
  const archive = useAction();
  const a = agent.data;
  const missing = !agent.loading && !!agent.error && /agent not found/i.test(agent.error);
  const changed = () => {
    void agent.reload();
    void workload.reload();
  };
  // Spec 3.8: "Restore agent" on an archived agent; "Archive agent" behind the "⋯" menu, after a confirmation.
  const actions = a && (
    <div class="agent-actions">
      <a class="btn btn-default" href="/settings/platforms">Edit under its platform</a>
      {a.archived ? (
        <Button kind="primary" busy={restore.busy} onClick={() => void restore.run(() => post(`/agents/${enc(a.id)}/restore`, {})).then((r) => r && changed())}>
          Restore agent
        </Button>
      ) : (
        <OverflowMenu label="More agent actions">
          {(close) => (
            <>
              <Button kind="quiet" busy={archive.busy} onClick={() => {
                if (!confirm(archiveAgentQuestion(a.name))) return;
                void archive.run(() => post(`/agents/${enc(a.id)}/archive`, {})).then((r) => {
                  if (!r) return;
                  close();
                  changed();
                });
              }}>Archive agent</Button>
              {archive.error && <Alert>{archive.error}</Alert>}
            </>
          )}
        </OverflowMenu>
      )}
    </div>
  );
  return (
    <Page
      title={missing ? 'Agent not found' : (a?.name ?? 'Agent')}
      back="/team"
      actions={actions || undefined}
    >
      {missing ? (
        <Empty>
          This agent was not found. It may have been deleted; pick another under <a href="/team">Team</a>.
        </Empty>
      ) : (
        <Loading error={agent.error} loading={agent.loading}>
          {a && (
            <div class="agent-view">
              {a.archived && <p class="muted small">This agent is archived, so it cannot take roles. Restore it with "Restore agent" above, or manage it under <a href="/settings/platforms">Platforms</a>.</p>}
              {restore.error && <Alert>{restore.error}</Alert>}
              <p class="small">
                {a.platform ? (
                  a.platform.active ? (
                    <>
                      Runs on <strong>{a.platform.name}</strong>
                      {' '}<StatusPill tone={a.archived ? 'neutral' : 'ok'} icon={a.archived ? 'archived' : 'play'}>
                        {a.archived ? 'Archived' : 'Active'}
                      </StatusPill>
                    </>
                  ) : (
                    <>
                      <StatusPill tone={a.archived ? 'neutral' : 'danger'} icon={a.archived ? 'archived' : 'alert'}>
                        {a.archived ? 'Archived' : 'Platform revoked'}
                      </StatusPill>
                      {' '}
                      <span class="muted">This platform is disconnected, so the agent cannot work. Reconnect or replace it under <a href="/settings/platforms">Platforms</a>.</span>
                    </>
                  )
                ) : (
                  <>
                    <StatusPill tone="neutral">No platform</StatusPill>
                    {' '}
                    <span class="muted">No platform is attached. Attach one under <a href="/settings/platforms">Platforms</a> so this agent can work.</span>
                  </>
                )}{' '}
                <span class="muted">· @{a.slug}</span>
              </p>
              <RequestsSection requests={a.requests} />
              <AgentOpenTasks slug={a.slug} />
              <div class="section-head">
                <h2>Assigned roles</h2>
              </div>
              {a.roles.length === 0 ? (
                <Empty>
                  No roles yet. Assign roles under <a href="/settings/platforms">Platforms</a>, or add a role first under <a href="/team#roles">Team</a>.
                </Empty>
              ) : (
                <p class="platform-roles">
                  {a.roles.map((r) => (
                    <a key={r.id} class="chip" href={`/roles/${enc(r.slug)}`}>
                      {agentRoleLabel(r)}
                    </a>
                  ))}
                </p>
              )}
              <InstructionsSection instructions={a.instructions} />
              <DocumentsSection documents={a.documents} />
              <section class="workload-detail">
                <h2>Workload</h2>
                <WorkloadCounts value={workload.data?.agents[a.id]} error={workload.error} loading={workload.loading} />
                <details class="workload-how">
                  <summary>How load is counted</summary>
                  <p class="small muted workload-explain">
                  Status is Active with no in-progress work, or Partially busy when any task is in progress.
                  Load is in-progress tasks divided by capacity ({workload.data?.agents[a.id]?.capacity ?? a.capacity ?? '—'}).
                  Open tasks are addressed to this agent. In-progress tasks count here if this agent took them, or they are addressed to it and no agent has taken them.
                  </p>
                </details>
              </section>
              <div class="section-head">
                <h2>Recent tasks addressed to it ({a.tasks_for_agent_total})</h2>
              </div>
              <TaskList tasks={a.tasks_for_agent} empty={ADDRESSED_EMPTY} />
              {a.tasks_for_agent_total > a.tasks_for_agent.length && (
                <p class="muted">{a.tasks_for_agent_total - a.tasks_for_agent.length} more addressed tasks</p>
              )}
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
      )}
    </Page>
  );
}

function AgentActivity({ events }: { events: AgentEvent[] }) {
  if (!events.length) {
    return <Empty>Nothing recorded under this agent's name yet. Activity appears when the agent calls tools and passes its name.</Empty>;
  }
  return <ul class="agent-activity">{events.map((e) => {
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
    render={(items) => (
      <TaskList
        tasks={items}
        empty={taken ? 'No other taken tasks for this agent.' : ADDRESSED_EMPTY}
      />
    )} />;
}

export function AgentActivityScreen({ id }: { id: string }) {
  return <BrowsePage<AgentEvent> title="Agent activity" back={`/agents/${enc(id)}`} endpoint={`/agents/${enc(id)}/activity`}
    render={(events) => <AgentActivity events={events} />} />;
}
