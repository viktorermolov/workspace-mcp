import { useState } from 'preact/hooks';
import { api, enc, post } from '../api.ts';
import { useLocation } from '../router.ts';
import { Alert, Badge, Button, Empty, Loading, Page, useAction, useData } from '../ui.tsx';
import { RolesList } from './content.tsx';
import { useWorkload, WorkloadCounts } from './workload.tsx';
import './agents.css';

interface AgentItem {
  id: string;
  slug: string;
  name: string;
  capacity: number;
  archived: boolean;
  platform: { name: string; active: boolean } | null;
  roles: { id: string; name: string; archived: boolean; usable: boolean }[];
}

function initials(name: string): string {
  return name.trim().split(/\s+/).slice(0, 2).map((word) => Array.from(word)[0]).join('').toLocaleUpperCase();
}

/** Archived agents, hidden until asked for. Each can be restored here or from its own page. */
function ArchivedAgents({ agents, onRestored }: { agents: AgentItem[]; onRestored: () => void }) {
  const [shown, setShown] = useState(false);
  const act = useAction();
  if (!agents.length) return null;
  const restore = (agent: AgentItem) => void act.run(() => post(`/agents/${enc(agent.id)}/restore`, {})).then((r) => r && onRestored());
  return <section class="agent-archived" aria-label="Archived agents">
    <Button kind="quiet" aria-expanded={shown} onClick={() => setShown(!shown)}>
      {shown ? 'Hide archived' : 'Show archived'} ({agents.length})
    </Button>
    {act.error && <Alert>{act.error}</Alert>}
    {shown && <ul class="plain agent-archived-list" aria-label="Archived agents list">
      {agents.map((agent) => <li key={agent.id} class="agent-archived-row">
        <a href={`/agents/${enc(agent.slug)}`} class="agent-roster-identity">
          <span class="agent-roster-avatar agent-archived-avatar" aria-hidden="true">{initials(agent.name)}</span>
          <span><strong>{agent.name}</strong><small class="muted">@{agent.slug} · {agent.platform?.name ?? 'No platform'}</small></span>
        </a>
        <Button busy={act.busy} onClick={() => restore(agent)} aria-label={`Restore ${agent.name}`}>Restore</Button>
      </li>)}
    </ul>}
  </section>;
}

export function AgentsAndRolesScreen() {
  const { query } = useLocation();
  // The Roles list opens at `/team#roles`; `?tab=roles` is the address it had before (#365).
  const rolesTab = location.hash === '#roles' || query.get('tab') === 'roles';
  const agents = useData(() => api<{ agents: AgentItem[] }>('/agents'));
  const roles = useData(() => api<{ roles: unknown[] }>('/choices'));
  const workload = useWorkload();
  const active = agents.data?.agents.filter((a) => !a.archived) ?? [];
  const archived = agents.data?.agents.filter((a) => a.archived) ?? [];
  const restored = () => {
    void agents.reload();
    void workload.reload();
  };
  return <Page title="Team" header="team" actions={<>
    {/* The Team map stays reachable until the Team slice replaces it with this page's sections (spec 2.4). */}
    <a class="btn btn-default" href="/map">Team map</a>
    {rolesTab && <a class="btn btn-primary" href="/roles/new">New role</a>}
  </>}>
    <nav class="segmented agent-roster-tabs" aria-label="Roster view">
      <a href="/team" class={rolesTab ? undefined : 'on'} aria-current={rolesTab ? undefined : 'page'}>
        Agents{agents.data && <span class="agent-roster-count">{active.length}</span>}
      </a>
      <a href="/team#roles" class={rolesTab ? 'on' : undefined} aria-current={rolesTab ? 'page' : undefined}>
        Roles{roles.data && <span class="agent-roster-count">{roles.data.roles.length}</span>}
      </a>
    </nav>
    {rolesTab ? <RolesList workload={workload} /> : <Loading loading={agents.loading} error={agents.error}>
      {agents.data && (!agents.data.agents.length ? <Empty>
        No agents yet. They appear once a platform is connected; connect one under <a href="/settings/platforms">Platforms</a>.
      </Empty> : <>
        {!active.length ? <Empty>All agents are archived. Restore one below.</Empty> : <div class="agent-roster">
          <div class="agent-roster-columns" aria-hidden="true"><span>Agent</span><span>Roles</span><span>Workload</span><span>Platform</span></div>
          <ul class="plain agent-roster-list" aria-label="Agents">
            {active.map((agent) => (
              <li key={agent.id}>
                <a class="agent-roster-row" href={`/agents/${enc(agent.slug)}`}>
                  <span class="agent-roster-identity">
                    <span class="agent-roster-avatar" aria-hidden="true">{initials(agent.name)}</span>
                    <span><strong>{agent.name}</strong><small class="muted">@{agent.slug}</small></span>
                  </span>
                  <span class="agent-roster-roles">
                    {agent.roles.length ? agent.roles.map((role) => <Badge key={role.id} tone={role.usable ? 'accent' : 'neutral'}>
                      {role.name}{role.archived ? ' (archived)' : !role.usable ? ' (not in effect)' : ''}
                    </Badge>) : <small class="muted">No roles</small>}
                  </span>
                  <WorkloadCounts value={workload.data?.agents[agent.id]} loading={workload.loading} error={workload.error} />
                  <span class="agent-roster-platform">
                    {agent.platform?.name ?? 'No platform'}
                    <Badge tone={agent.archived ? 'neutral' : agent.platform?.active ? 'ok' : 'warn'}>
                      {agent.archived ? 'Archived' : !agent.platform ? 'Unattached' : agent.platform.active ? 'Active' : 'Platform revoked'}
                    </Badge>
                  </span>
                  <span class="agent-roster-chevron" aria-hidden="true">›</span>
                </a>
              </li>
            ))}
          </ul>
        </div>}
        <ArchivedAgents agents={archived} onRestored={restored} />
      </>)}
    </Loading>}
  </Page>;
}
