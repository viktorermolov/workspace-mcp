import { createContext } from 'preact';
import { useContext, useEffect, useState } from 'preact/hooks';
import { api, enc, post } from '../api.ts';
import { ListRow, RequestRows, Section, StaleDot } from '../components.tsx';
import type { RequestList } from '../request-line.ts';
import { layoutTree } from '../role-layout.ts';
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

/** "Lead · Orchestrator" for an orchestrator role, so the chip says it in words as well as in its colour. */
function RoleChip({ name, orchestrator, note }: { name: string; orchestrator: boolean; note?: string }) {
  return (
    <span class={`team-chip${orchestrator ? ' team-chip-orchestrator' : ''}`}>
      {name}{orchestrator ? ' · Orchestrator' : ''}{note ? ` (${note})` : ''}
    </span>
  );
}

/** One agent: roles, what it is working on, its slots and when it was last active (spec 3.7). */
function AgentRow({ agent, orchestrators }: { agent: TeamAgent; orchestrators: Set<string> }) {
  const roles = agent.roles.filter((r) => !r.archived);
  const [current, ...more] = agent.current_tasks;
  const held = useContext(WorkSummary).get(agent.slug);
  const slots = agent.workload?.capacity != null ? `${agent.workload.in_progress} of ${agent.workload.capacity} ${agent.workload.capacity === 1 ? 'slot' : 'slots'}` : null;
  return (
    <ListRow
      class="team-agent"
      href={`/agents/${enc(agent.slug)}`}
      icon={initials(agent.name)}
      title={agent.name}
      meta={<>
        {roles.length > 0 && (
          <span class="team-chips">
            {roles.map((r) => <RoleChip key={r.id} name={r.name} orchestrator={orchestrators.has(r.id)} note={r.usable ? undefined : 'not in effect'} />)}
          </span>
        )}
        {!roles.length && <span>No roles</span>}
        <span class="team-agent-now">{current ? <>Working on: {current.title}{more.length ? ` and ${more.length} more` : ''}</> : 'Idle'}{held && <> · {held}</>}</span>
        <span>
          {slots && <>{slots} · </>}
          {agent.last_activity_at ? <>last active <Time at={agent.last_activity_at} /></> : 'no activity yet'}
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
 * Roles to list. Without "Show archived": active roles, plus the archived roles above them in the reporting
 * line, so a role still sits under its parent. With it: every role.
 */
function shownRoles(roles: TeamRole[], archived: boolean): TeamRole[] {
  if (archived) return roles;
  const byId = new Map(roles.map((r) => [r.id, r]));
  const show = new Set<string>();
  for (const r of roles) {
    if (r.archived) continue;
    show.add(r.id);
    const seen = new Set<string>();
    for (let up = r.parent_id; up && !seen.has(up); up = byId.get(up)?.parent_id ?? null) {
      seen.add(up);
      show.add(up);
    }
  }
  return roles.filter((r) => show.has(r.id));
}

function RolesSection({ roles }: { roles: TeamRole[] }) {
  const [archived, setArchived] = useState(false);
  const byId = new Map(roles.map((r) => [r.id, r]));
  const list = shownRoles(roles, archived);
  const { rows } = layoutTree(list.map((r) => ({ ...r, parent: r.parent_id ? { slug: byId.get(r.parent_id)?.slug ?? r.parent_id } : null })));
  const hasArchived = roles.some((r) => r.archived);
  return (
    <Section id="roles" title="Roles" count={roles.filter((r) => !r.archived).length} showAll={roles.length ? { href: '/roles/new', label: 'New role' } : undefined} class="team-section">
      {hasArchived && (
        <label class="check team-roles-archived">
          <input type="checkbox" checked={archived} onChange={(e) => setArchived((e.target as HTMLInputElement).checked)} /> Show archived
        </label>
      )}
      {!list.length ? (
        <div class="team-roles-empty">
          <Empty>No roles yet.</Empty>
          <a class="btn btn-primary" href="/roles/new">New role</a>
        </div>
      ) : (
        <ul class="ui-list team-roles" aria-label="Roles">
          {rows.map(({ role, depth }) => {
            const parent = role.parent_id ? byId.get(role.parent_id) : undefined;
            return (
              <ListRow
                key={role.id}
                class={`team-role${role.archived ? ' team-role-archived' : ''}`}
                indent={depth}
                href={`/roles/${enc(role.slug)}`}
                title={<span class="team-role-title" data-depth={depth}>
                  {role.name}
                  {role.orchestrator && <span class="team-chip team-chip-orchestrator">Orchestrator</span>}
                  {role.archived && <span class="team-chip">Archived</span>}
                </span>}
                meta={<span class="team-role-meta">
                  {parent && depth > 0 && <span>Reports to {parent.name}</span>}
                  <span>{role.agents.length ? role.agents.map((a) => (a.platform ? `${a.name} · ${a.platform}` : a.name)).join(', ') : 'No agents take it'}</span>
                  <span>{count(role.open, 'open task')} · {count(role.documents, 'document')}</span>
                  {role.documents_stale > 0 && <StaleDot />}
                </span>}
              />
            );
          })}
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
