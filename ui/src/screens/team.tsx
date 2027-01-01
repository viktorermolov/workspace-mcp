import { createContext } from 'preact';
import { useContext, useEffect, useState } from 'preact/hooks';
import { useLiveRefresh } from '../live.ts';
import { api, enc, post } from '../api.ts';
import { ListRow, RequestRows, Section } from '../components.tsx';
import type { RequestList } from '../request-line.ts';
import { Alert, Button, Empty, Page, StatusPill, Time, useAction, useData } from '../ui.tsx';
import { stageSummary, useCurrentWork } from './current-work.tsx';
import './team.css';

/** What each agent holds by stage ("1 blocked · 3 open"), from current work, keyed by the agent's slug (#507). */
const WorkSummary = createContext<Map<string, string>>(new Map());

interface TeamAgent {
  id: string;
  slug: string;
  name: string;
  archived: boolean;
  platform: { id: string; name: string; active: boolean } | null;
  roles: { id: string; slug: string; name: string; archived: boolean; usable: boolean }[];
  last_activity_at: string | null;
  current_tasks: { id: string; title: string }[];
  current_task_count?: number;
  workload: { in_progress: number; capacity?: number } | null;
}
interface TeamPlatform {
  id: string;
  name: string;
  active: boolean;
  last_activity_at: string | null;
}
interface TeamRole {
  id: string;
  slug: string;
  name: string;
  archived: boolean;
  parent_id: string | null;
  orchestrator: boolean;
  agents: { slug: string; name: string; platform: string | null }[];
  open: number;
  documents: number;
  /** How many of its documents no agent has synced for 14 days (#443). */
  documents_stale: number;
}
interface TeamData {
  platforms: TeamPlatform[];
  agents: TeamAgent[];
  roles: TeamRole[];
  /** Open requests between agents, longest waiting first: the exact total and the first rows (#444). */
  requests: RequestList;
}

function initials(name: string): string {
  return name.trim().split(/\s+/).slice(0, 2).map((word) => Array.from(word)[0]).join('').toLocaleUpperCase();
}

const count = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;

/**
 * One agent: what it is working on and when it was last active (spec 3.7). Since decision 0014 agents hold no roles
 * and no capacity: an agent may get a task of any work type, so neither is shown.
 */
function AgentRow({ agent }: { agent: TeamAgent; orchestrators: Set<string> }) {
  const [current] = agent.current_tasks;
  const held = useContext(WorkSummary).get(agent.slug);
  const additional = Math.max(0, (agent.current_task_count ?? agent.current_tasks.length) - 1);
  return (
    <ListRow
      class="team-agent"
      href={`/agents/${enc(agent.slug)}`}
      icon={initials(agent.name)}
      title={agent.name}
      meta={<>
        <span class="team-agent-now">{current ? <>In progress: {current.title}{additional ? ` and ${additional} more` : ''}</> : 'No in-progress tasks'}{held && <> · {held}</>}</span>
        <span>
          {agent.last_activity_at ? <>Last recorded activity <Time at={agent.last_activity_at} /></> : 'no activity yet'}
        </span>
      </>}
    />
  );
}

function AgentList({ label, agents, orchestrators }: { label: string; agents: TeamAgent[]; orchestrators: Set<string> }) {
  return (
    <ul class="ui-list team-agents" aria-label={label}>
      {agents.map((a) => <AgentRow key={a.id} agent={a} orchestrators={orchestrators} />)}
    </ul>
  );
}

/** Archived agents, behind a disclosure; each can be restored here or from its own page (#439). */
function ArchivedAgents({ agents, onRestored }: { agents: TeamAgent[]; onRestored: () => void }) {
  const [shown, setShown] = useState(false);
  const act = useAction();
  if (!agents.length) return null;
  const restore = (agent: TeamAgent) => void act.run(() => post(`/agents/${enc(agent.id)}/restore`, {})).then((r) => r && onRestored());
  return (
    <div class="team-archived">
      <Button kind="quiet" aria-expanded={shown} aria-controls="team-archived-list" onClick={() => setShown(!shown)}>
        <span class="team-disclosure" aria-hidden="true">{shown ? '▾' : '▸'}</span> Archived agents ({agents.length})
      </Button>
      {act.error && <Alert>{act.error}</Alert>}
      {shown && (
        <ul id="team-archived-list" class="ui-list team-archived-list" aria-label="Archived agents">
          {agents.map((agent) => (
            <li key={agent.id} class="team-archived-row">
              <a href={`/agents/${enc(agent.slug)}`}>
                <span class="team-avatar team-avatar-archived" aria-hidden="true">{initials(agent.name)}</span>
                <span class="team-archived-copy"><strong>{agent.name}</strong><small>{agent.platform?.name ?? 'Not attached to a platform'}</small></span>
              </a>
              <Button busy={act.busy} onClick={() => restore(agent)} aria-label={`Restore ${agent.name}`}>Restore</Button>
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}

function AgentsSection({ data, orchestrators, onRestored }: { data: TeamData; orchestrators: Set<string>; onRestored: () => void }) {
  const active = data.agents.filter((a) => !a.archived);
  const archived = data.agents.filter((a) => a.archived);
  const listed = new Set(data.platforms.map((p) => p.id));
  const unattached = active.filter((a) => !a.platform || !listed.has(a.platform.id));
  const nothing = !data.platforms.length && !active.length;
  return (
    <Section id="agents" title="Agents" count={active.length} class="team-section">
      {nothing && (
        <Empty>
          {archived.length ? 'Every agent is archived. Restore one below, or connect a platform under ' : 'No agents yet. They appear once a platform is connected; connect one under '}
          <a href="/settings/platforms">Platforms</a>.
        </Empty>
      )}
      {data.platforms.map((p) => {
        const agents = active.filter((a) => a.platform?.id === p.id);
        return (
          <section key={p.id} class="team-platform" aria-labelledby={`platform-${p.id}`}>
            <header class="team-platform-head">
              <h3 id={`platform-${p.id}`}>{p.name}</h3>
              {p.active ? <StatusPill tone="ok" icon="check">Connected</StatusPill> : <StatusPill tone="warn" icon="alert">Revoked</StatusPill>}
              <span class="team-platform-used">{p.last_activity_at ? <>last used <Time at={p.last_activity_at} /></> : 'not used yet'}</span>
            </header>
            {agents.length ? <AgentList label={`Agents on ${p.name}`} agents={agents} orchestrators={orchestrators} /> : (
              <p class="team-platform-empty">No agents on this platform yet. <a href="/settings/platforms">Add one in Platforms</a></p>
            )}
          </section>
        );
      })}
      {unattached.length > 0 && (
        <section class="team-platform" aria-labelledby="platform-none">
          <header class="team-platform-head">
            <h3 id="platform-none">Not attached to a platform</h3>
            <a class="team-platform-link" href="/settings/platforms">Attach in Platforms</a>
          </header>
          <AgentList label="Agents not attached to a platform" agents={unattached} orchestrators={orchestrators} />
        </section>
      )}
      <ArchivedAgents agents={archived} onRestored={onRestored} />
    </Section>
  );
}

/**
 * Work types (decision 0014; called roles in the tools): a name and an instruction, with no reporting line and no
 * orchestrator. Archived ones stay in the database and open by their address, but are not listed.
 */
function RolesSection({ roles }: { roles: TeamRole[] }) {
  const list = roles.filter((r) => !r.archived).sort((a, b) => a.name.localeCompare(b.name));
  return (
    <Section id="roles" title="Roles" count={list.length} showAll={list.length ? { href: '/roles/new', label: 'New role' } : undefined} class="team-section">
      {!list.length ? (
        <div class="team-roles-empty">
          <Empty>No roles yet.</Empty>
          <a class="btn btn-primary" href="/roles/new">New role</a>
        </div>
      ) : (
        <ul class="ui-list team-roles" aria-label="Roles">
          {list.map((role) => (
            <ListRow
              key={role.id}
              class="team-role"
              href={`/roles/${enc(role.slug)}`}
              title={<span class="team-role-title">{role.name}</span>}
              meta={<span class="team-role-meta">
                <span>{count(role.open, 'open task')} · {count(role.documents, 'document')}</span>
              </span>}
            />
          ))}
        </ul>
      )}
    </Section>
  );
}

/**
 * Requests between agents (spec 3.7, #444): open requests, longest waiting first; "All requests" opens Tasks
 * created by any agent.
 */
function RequestsSection({ requests }: { requests: RequestList }) {
  return (
    <Section id="requests" title="Requests between agents" count={requests.total} showAll={{ href: '/tasks?from=agents', label: 'All requests' }} class="team-section">
      {requests.items.length ? (
        <>
          <RequestRows label="Requests between agents" requests={requests.items} />
          {requests.total > requests.items.length && (
            <p class="muted small team-more">Showing {requests.items.length} of {requests.total} open requests.</p>
          )}
        </>
      ) : <Empty>No open requests between agents.</Empty>}
    </Section>
  );
}

/**
 * Team (spec 3.7): agents grouped by platform with archived agents below; beside them (below on a phone) the
 * open requests between agents, then roles in their reporting line.
 */
export function TeamScreen() {
  const team = useData(() => api<TeamData>('/team'));
  const work = useCurrentWork();
  useLiveRefresh(() => { void team.reload(); void work.reload(); });
  const held = new Map((work.data?.groups ?? []).filter((g) => g.agent).map((g) => [g.agent!, stageSummary(g.counts)]));
  const data = team.data;
  const fragment = location.hash.slice(1);
  useEffect(() => {
    if (data && (fragment === 'agents' || fragment === 'requests' || fragment === 'roles')) document.getElementById(fragment)?.scrollIntoView({ block: 'start' });
  }, [Boolean(data), fragment]);
  const orchestrators = new Set((data?.roles ?? []).filter((r) => r.orchestrator).map((r) => r.id));
  return (
    <Page title="Team" header="team">
      {team.error && !data && (
        <div class="stack">
          <Alert>Couldn't load the team. {team.error}</Alert>
          <div><Button busy={team.loading} onClick={() => void team.reload()}>Try again</Button></div>
        </div>
      )}
      {!data && !team.error && <div class="team-skeleton" role="status" aria-label="Loading the team"><span /><span /><span /></div>}
      {data && (
        <WorkSummary.Provider value={held}><div class="team-layout">
          <AgentsSection data={data} orchestrators={orchestrators} onRestored={() => void team.reload()} />
          <div class="team-side">
            <RequestsSection requests={data.requests} />
            <RolesSection roles={data.roles} />
          </div>
        </div></WorkSummary.Provider>
      )}
    </Page>
  );
}
