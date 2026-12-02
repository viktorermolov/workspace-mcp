import { api, enc } from '../api.ts';
import { useLocation } from '../router.ts';
import { Badge, Empty, Loading, Page, useData } from '../ui.tsx';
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

export function AgentsAndRolesScreen() {
  const { path, query } = useLocation();
  const rolesTab = path === '/roles' || query.get('tab') === 'roles';
  const agents = useData(() => api<{ agents: AgentItem[] }>('/agents'));
  const roles = useData(() => api<{ roles: unknown[] }>('/choices'));
  const workload = useWorkload();
  return <Page title="Agents & roles" header="roles" actions={rolesTab ? <a class="btn btn-primary" href="/roles/new">New role</a> : undefined}>
    <nav class="segmented agent-roster-tabs" aria-label="Roster view">
      <a href="/agents" class={rolesTab ? undefined : 'on'} aria-current={rolesTab ? undefined : 'page'}>
        Agents{agents.data && <span class="agent-roster-count">{agents.data.agents.length}</span>}
      </a>
      <a href="/agents?tab=roles" class={rolesTab ? 'on' : undefined} aria-current={rolesTab ? 'page' : undefined}>
        Roles{roles.data && <span class="agent-roster-count">{roles.data.roles.length}</span>}
      </a>
    </nav>
    {rolesTab ? <RolesList workload={workload} /> : <Loading loading={agents.loading} error={agents.error}>
      {agents.data && (!agents.data.agents.length ? <Empty>
        No agents yet. Agents appear once a platform is connected. Connect one under <a href="/connections">Platforms</a>.
      </Empty> :
        <div class="agent-roster">
          <div class="agent-roster-columns" aria-hidden="true"><span>Agent</span><span>Roles</span><span>Workload</span><span>Platform</span></div>
          <ul class="plain agent-roster-list" aria-label="Agents">
            {agents.data.agents.map((agent) => (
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
        </div>
      )}
    </Loading>}
  </Page>;
}
