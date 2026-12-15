import { agentRoleLabel } from '../agent-role-label.ts';
import { AgentListMeta } from '../agent-list-meta.tsx';
import { newAgentSlugClash } from '../agent-form.ts';
import { useEffect, useState } from 'preact/hooks';
import { api, del, enc, post, request } from '../api.ts';
import { formatLogTime, groupLogByDay } from '../log-days.ts';
import { registerPasskey, signOut } from '../passkey.ts';
import { NavigationIcon } from '../navigation-icons.tsx';
import { FilterBar, ListRow } from '../components.tsx';
import { navigate } from '../router.ts';
import { MORE_ROWS, SETTINGS_PAGES, type WorkspaceDestination } from '../workspace-nav.ts';
import { afterDelay } from '../timers.ts';
import { Alert, Badge, Button, Card, Empty, Field, Loading, Page, Time, useAction, useData } from '../ui.tsx';
import { entityHref } from './content.tsx';
import { useWorkload, WorkloadCounts } from './workload.tsx';
import './log.css';

function Copy({ text, label = 'Copy' }: { text: string; label?: string }) {
  const [done, setDone] = useState(false);
  return (
    <Button
      kind="quiet"
      onClick={() =>
        navigator.clipboard?.writeText(text).then(
          () => {
            setDone(true);
            afterDelay(() => setDone(false), 1500);
          },
          () => undefined,
        )
      }
    >
      {done ? 'Copied' : label}
    </Button>
  );
}

function Secret({ label, value }: { label: string; value: string }) {
  return (
    <div class="secret">
      <span class="field-label">{label}</span>
      <div class="row">
        <code class="wrap">{value}</code>
        <Copy text={value} />
      </div>
    </div>
  );
}

// ---------------------------------------------------------------- connections

interface Client {
  client_id: string;
  name: string | null;
  uri: string | null;
  redirect_uris: string[];
  registration: string;
  created_at: string | null;
}
interface AllowedRole {
  id: string;
  slug: string;
  name: string;
  source: 'owner' | 'suggested';
  /** Active agents on the platform that hold the role (#456). */
  agents?: { slug: string; name: string }[];
  /** On the list from before it was derived, or added over the old call, and held by no agent. */
  legacy?: boolean;
  archived?: boolean;
}
interface WorkspaceRole {
  id: string;
  slug: string;
  name: string;
  edit_any: boolean;
  routes_tasks: boolean;
}
interface PendingTransfer {
  id: number;
  from_client_id: string;
  to_client_id: string;
  kind: 'reauth' | 'migration';
  created_at: string;
}
interface Connection {
  client_id: string;
  name: string;
  client_name: string | null;
  created_at: string;
  approved_at: string | null;
  last_activity_at: string | null;
  revoked_at: string | null;
  merged_into_client_id?: string | null;
  client: Client | null;
  active: boolean;
  pending_transfer?: PendingTransfer | null;
  roles?: AllowedRole[];
  roles_confirmed_at?: string | null;
  roles_suggested_at?: string | null;
  roles_confirmed?: boolean;
  sole_agent?: number;
}
interface ConnectionsPayload {
  connections: Connection[];
  pending_clients: Client[];
  role_enforcement: 'warn' | 'enforce';
  unconfirmed_active: { client_id: string; name: string }[];
  roles: WorkspaceRole[];
}
interface Me {
  member_id: string;
  name: string;
  version: string;
  public_url: string;
  mcp_url: string;
  source_url: string;
}

export function useMe() {
  return useData(() => api<Me>('/me'));
}

const REG: Record<string, string> = {
  'client-id-metadata-document': 'identified by its own URL',
  registered: 'registered with this server',
};

export function ConnectionsScreen() {
  const welcome = new URLSearchParams(location.search).has('welcome');
  const me = useMe();
  const list = useData(() => api<ConnectionsPayload>('/connections'));
  const agents = useData(() => api<{ agents: Agent[]; removed_slugs?: string[] }>('/agents'));
  const workload = useWorkload();
  const [diagFor, setDiagFor] = useState<string | null>(null);
  const [showManual, setShowManual] = useState(false);
  const act = useAction();
  const conns = list.data?.connections ?? [];
  const active = conns.filter((c) => c.active);
  const revoked = conns.filter((c) => !c.active);
  const revoke = (c: Connection) => {
    if (!confirm(`Revoke "${c.name}"? Its tokens stop working at once. The platform has to connect again to get access back.`)) return;
    void act.run(async () => {
      await post(`/connections/${enc(c.client_id)}/revoke`);
      await list.reload();
    });
  };
  const rollbackTransfer = (c: Connection) => {
    const sameClientArchive =
      c.pending_transfer &&
      c.pending_transfer.from_client_id === c.pending_transfer.to_client_id &&
      c.pending_transfer.kind === 'migration';
    const question = sameClientArchive
      ? `Undo the last client transfer on "${c.name}"? The archived empty platform will be restored. This platform and its tokens stay as they are.`
      : `Undo the last client transfer on "${c.name}"? Access and refresh tokens issued before the undo stop working for both clients. They have to connect again.`;
    if (!confirm(question)) return;
    void act.run(async () => {
      await post(`/connections/${enc(c.client_id)}/rollback-transfer`);
      await list.reload();
    });
  };
  const rename = (c: Connection) => {
    const name = prompt('New name for this platform', c.name);
    if (!name?.trim()) return;
    void act.run(async () => {
      await post(`/connections/${enc(c.client_id)}/rename`, { name: name.trim() });
      await list.reload();
    });
  };
  const removeClient = (id: string) => {
    if (!confirm('Delete this client registration? A platform that still uses it will have to register again.')) return;
    void act.run(async () => {
      await del(`/clients/${enc(id)}`);
      await list.reload();
    });
  };
  return (
    <Page
      title="Platforms"
      back={SETTINGS_BACK}
      actions={
        <Button kind="default" onClick={() => setShowManual(!showManual)}>
          {showManual ? 'Close' : 'Create a client'}
        </Button>
      }
    >
      {me.data && (
        <Card class={welcome ? 'notice' : ''}>
          {welcome && (
            <p>
              Step 2 of setup: connect your first AI platform. Add it as a custom connector (remote MCP server) with this address. When you want the home
              dashboard, open <a href="/">Home</a>.
            </p>
          )}
          {!welcome && <p class="muted small">Address to give an AI platform (custom connector, remote MCP server):</p>}
          <div class="row">
            <code class="wrap big">{me.data.mcp_url}</code>
            <Copy text={me.data.mcp_url} />
          </div>
          <p class="muted small">
            The platform opens a sign-in page here; approve it with your passkey. Most platforms register themselves. If one asks for a client id and secret, use
            “Create a client”.
          </p>
        </Card>
      )}
      {showManual && <ManualClient onCreated={() => list.reload()} />}
      {act.error && <Alert>{act.error}</Alert>}
      <Loading error={list.error} loading={list.loading}>
        <UnattachedAgents workload={workload} agents={(agents.data?.agents ?? []).filter((a) => !a.platform)} platforms={active} onChanged={() => agents.reload()} />
        <h2>Active</h2>
        {!active.length && <Empty>No platform is connected yet.</Empty>}
        <ul class="list">
          {active.map((c) => (
            <li key={c.client_id}>
              <div class="version-row">
                <div>
                  <strong>{c.name}</strong>
                  <div class="small muted">
                    {c.client_name && c.client_name !== c.name ? `${c.client_name} · ` : ''}approved <Time at={c.approved_at} /> · last used <Time at={c.last_activity_at} />
                  </div>
                  {c.client && (
                    <div class="small muted">
                      {REG[c.client.registration] ?? c.client.registration}
                      {c.client.redirect_uris[0] ? ` · returns to ${hostOf(c.client.redirect_uris[0])}` : ''}
                    </div>
                  )}
                </div>
                <div class="row">
                  <Button kind="quiet" onClick={() => rename(c)}>
                    Rename
                  </Button>
                  <Button kind="quiet" onClick={() => setDiagFor(diagFor === c.client_id ? null : c.client_id)}>
                    Diagnostics
                  </Button>
                  {c.pending_transfer && (
                    <Button kind="quiet" onClick={() => rollbackTransfer(c)} busy={act.busy}>
                      Undo last client transfer
                    </Button>
                  )}
                  <Button kind="danger" onClick={() => revoke(c)} busy={act.busy}>
                    Revoke
                  </Button>
                </div>
              </div>
              {diagFor === c.client_id && <Diagnostics clientId={c.client_id} />}
              {list.data && (
                <ConnectionRoleList
                  key={`${c.client_id}:${c.roles_confirmed_at ?? ''}`}
                  connection={c}
                  onSaved={() => {
                    list.reload();
                    agents.reload();
                  }}
                />
              )}
              {list.data && c.active && (
                <AgentList workload={workload} connection={c} agents={(agents.data?.agents ?? []).filter((a) => a.platform?.id === c.client_id)} workspaceRoles={list.data.roles}
                  allAgents={agents.data?.agents ?? []}
                  removedSlugs={agents.data?.removed_slugs ?? []}
                  slugLocked={list.data.role_enforcement === 'enforce'}
                  onChanged={() => {
                    agents.reload();
                    list.reload();
                  }}
                />
              )}
            </li>
          ))}
        </ul>
        {(list.data?.pending_clients.length ?? 0) > 0 && (
          <>
            <h2>Registered, not approved</h2>
            <p class="muted small">Platforms that registered or started a sign-in but were never approved. Unused registrations are removed automatically.</p>
            <ul class="list">
              {list.data!.pending_clients.map((c) => (
                <li key={c.client_id}>
                  <div class="version-row">
                    <div>
                      <strong>{c.name || 'Unnamed client'}</strong>
                      <div class="small muted">
                        {REG[c.registration] ?? c.registration} · <Time at={c.created_at} />
                        {c.redirect_uris[0] ? ` · returns to ${hostOf(c.redirect_uris[0])}` : ''}
                      </div>
                      <div class="small muted">
                        Client id <code class="wrap">{c.client_id}</code>
                      </div>
                    </div>
                    <div class="row">
                      <Button kind="quiet" onClick={() => setDiagFor(diagFor === c.client_id ? null : c.client_id)}>
                        Diagnostics
                      </Button>
                      <Button kind="quiet" onClick={() => removeClient(c.client_id)}>
                        Delete
                      </Button>
                    </div>
                  </div>
                  {diagFor === c.client_id && <Diagnostics clientId={c.client_id} />}
                </li>
              ))}
            </ul>
          </>
        )}
        {revoked.length > 0 && (
          <>
            <h2>Revoked</h2>
            <ul class="list">
              {revoked.map((c) => (
                <li key={c.client_id}>
                  <div class="version-row">
                    <div>
                      <strong>{c.name}</strong>
                      <div class="small muted">
                        {c.merged_into_client_id ? (
                          <>merged into another platform{c.revoked_at ? <> · <Time at={c.revoked_at} /></> : null}</>
                        ) : (
                          <>revoked <Time at={c.revoked_at} /></>
                        )}
                      </div>
                    </div>
                    {!c.merged_into_client_id && (
                      <Button kind="quiet" onClick={() => removeClient(c.client_id)}>
                        Delete
                      </Button>
                    )}
                  </div>
                </li>
              ))}
            </ul>
          </>
        )}
        <h2>Connection attempts</h2>
        <p class="muted small">Every step of recent connection attempts, including failed ones. Useful when a platform cannot connect.</p>
        <Diagnostics />
      </Loading>
    </Page>
  );
}

/** Back link of every Settings subpage when it was opened directly (spec 3.15). */
const SETTINGS_BACK = { href: '/settings', label: 'Settings' };

/**
 * Agent access (spec 3.15): who is the orchestrator, which roles may assign tasks to any agent, and the
 * role checks. Owner only: none of this is reachable over MCP.
 */
export function AgentAccessScreen() {
  const list = useData(() => api<ConnectionsPayload>('/connections'));
  const act = useAction();
  return (
    <Page title="Agent access" back={SETTINGS_BACK}>
      {act.error && <Alert>{act.error}</Alert>}
      <Loading error={list.error} loading={list.loading}>
        {list.data && <RoleAccessSettings data={list.data} busy={act.busy} onChange={() => list.reload()} run={act.run} />}
      </Loading>
    </Page>
  );
}

function RoleAccessSettings({
  data,
  busy,
  onChange,
  run,
}: {
  data: ConnectionsPayload;
  busy: boolean;
  onChange: () => void;
  run: (fn: () => Promise<void>) => void;
}) {
  const [mode, setMode] = useState(data.role_enforcement);
  const [override, setOverride] = useState(false);
  const pending = data.unconfirmed_active;
  const blocked = mode === 'enforce' && data.role_enforcement !== 'enforce' && pending.length > 0 && !override;
  const saveMode = () =>
    run(async () => {
      await post('/settings/role-enforcement', { mode, override });
      setOverride(false);
      onChange();
    });
  const toggleEditAny = (r: WorkspaceRole, edit_any: boolean) =>
    run(async () => {
      await post(`/roles/${enc(r.id)}/edit-any`, { edit_any });
      onChange();
    });
  const toggleRoutes = (r: WorkspaceRole, routes_tasks: boolean) =>
    run(async () => {
      await post(`/roles/${enc(r.id)}/routes-tasks`, { routes_tasks });
      onChange();
    });
  const current = (m: 'warn' | 'enforce') => (data.role_enforcement === m ? ' (current)' : '');
  return (
    <>
      {data.role_enforcement === 'warn' && (
        <Card class="notice">
          <p>
            Role checks are set to <strong>Warn only</strong>: writes still go through, but the server records a warning when a role is missing,
            unknown, archived, not on a confirmed list, or used to edit someone else’s item. Review each platform’s list on{' '}
            <a href="/settings/platforms">Platforms</a>, choose the orchestrator, then switch role checks to Block. A week is a reasonable window.
          </p>
        </Card>
      )}
      <Card>
        <h2>Orchestrator</h2>
        <p class="muted small">
          The orchestrator can do everything you can in the workspace, including managing and deleting wake-up webhooks and adding GitHub repositories to the
          mirror. It cannot choose the orchestrator, change role checks, delete workspace content permanently, approve or revoke platform connections, manage
          the GitHub connection or backups, read stored secrets, or change your account. Only you can change this.
        </p>
        {!data.roles.length && <p class="muted small">No roles yet.</p>}
        <ul class="list" aria-label="Orchestrator roles">
          {data.roles.map((r) => (
            <li key={r.id}>
              <label class="row">
                <input type="checkbox" checked={r.edit_any} disabled={busy} onChange={(e) => toggleEditAny(r, (e.target as HTMLInputElement).checked)} />{' '}
                <strong>{r.name}</strong>
                <span class="muted small">@{r.slug}</span>
              </label>
            </li>
          ))}
        </ul>
      </Card>
      <Card>
        <h2>Can assign tasks to any agent</h2>
        <p class="muted small">
          A coordinator hands work out. Tick a role here if it may choose which agent any task is for, also on tasks of other roles. It
          cannot change anything else on those tasks, and the agent must be able to take the task’s role. Only you can change this.
        </p>
        {!data.roles.length && <p class="muted small">No roles yet.</p>}
        <ul class="list" aria-label="Roles that can assign tasks to any agent">
          {data.roles.map((r) => (
            <li key={r.id}>
              <label class="row">
                <input type="checkbox" checked={r.routes_tasks} disabled={busy} onChange={(e) => toggleRoutes(r, (e.target as HTMLInputElement).checked)} />{' '}
                <strong>{r.name}</strong>
                <span class="muted small">@{r.slug}</span>
              </label>
            </li>
          ))}
        </ul>
      </Card>
      <Card>
        <h2>Role checks</h2>
        <p class="muted small">
          Each agent write must name a role that exists, is not archived, and is a role of one of that platform’s active agents. A suggested list from history
          is a draft and has no effect until an agent on <a href="/settings/platforms">Platforms</a> takes the role. Only you can switch role checks to Block; they do not switch
          automatically.
        </p>
        <fieldset class="choices">
          <legend class="visually-hidden">Role checks</legend>
          <label class="choice">
            <input type="radio" name="role_enforcement" checked={mode === 'warn'} onChange={() => setMode('warn')} />
            <span>
              <strong>Warn only{current('warn')}</strong>
              <span class="muted small">Agent writes go through; problems are logged.</span>
            </span>
          </label>
          <label class="choice">
            <input type="radio" name="role_enforcement" checked={mode === 'enforce'} onChange={() => setMode('enforce')} />
            <span>
              <strong>Block{current('enforce')}</strong>
              <span class="muted small">Writes with a missing or wrong role are refused.</span>
            </span>
          </label>
        </fieldset>
        {mode === 'enforce' && pending.length > 0 && data.role_enforcement !== 'enforce' && (
          <>
            <p class="muted small">These active platforms do not yet have a confirmed list:</p>
            <ul class="small">
              {pending.map((c) => (
                <li key={c.client_id}>{c.name}</li>
              ))}
            </ul>
            <label class="row">
              <input type="checkbox" checked={override} onChange={(e) => setOverride((e.target as HTMLInputElement).checked)} />{' '}
              Block anyway (recorded in the log). Writes from a platform with no agent roles will be refused until an agent on it takes a role.
            </label>
          </>
        )}
        {mode !== data.role_enforcement && (
          <Button kind="primary" class="touch-target" onClick={saveMode} busy={busy} disabled={blocked}>
            Save role checks
          </Button>
        )}
      </Card>
    </>
  );
}

interface Agent {
  id: string;
  archived: boolean;
  slug: string;
  /** Short names the agent had before; the log still shows its history under them (#457). */
  former_slugs?: string[];
  name: string;
  capacity: number;
  rev: number;
  platform: { id: string; name: string; active: boolean } | null;
  roles: { id: string; slug: string; name: string; archived: boolean; usable: boolean }[];
  last_activity_at: string | null;
  current_tasks: { id: string; title: string }[];
}

/**
 * Agents that came in with a zip import: connections are never exported, so each waits here until the
 * owner says which platform it runs on. It keeps its roles.
 */
function UnattachedAgents({ agents, platforms, onChanged, workload }: { agents: Agent[]; platforms: Connection[]; onChanged: () => void; workload: ReturnType<typeof useWorkload> }) {
  const [target, setTarget] = useState<Record<string, string>>({});
  const act = useAction();
  if (!agents.length) return null;
  const attach = (a: Agent) => {
    const p = platforms.find((c) => c.client_id === target[a.id]);
    if (!p) return;
    act.run(async () => {
      await post('/agents', { id: a.id, rev: a.rev, platform: p.client_id, roles: a.roles.map((r) => r.id) });
      onChanged();
    });
  };
  const remove = (a: Agent) => {
    if (!confirm(removeAgentQuestion(a))) return;
    act.run(async () => {
      await del(`/agents/${enc(a.id)}`);
      onChanged();
    });
  };
  return (
    <Card class="notice">
      <h2>Agents without a platform</h2>
      <p class="small">
        These agents came from an import. Connect their platform, then attach each agent. An agent keeps its roles, and the platform may then claim them.
      </p>
      {act.error && <Alert>{act.error}</Alert>}
      <ul class="plain">
        {agents.map((a) => (
          <li key={a.id} class="version-row">
            <div>
              <a href={`/agents/${enc(a.slug)}`}>
                <strong>{a.name}</strong>
              </a>{' '}
              <span class="muted small">@{a.slug}</span> {a.archived && <Badge>Archived</Badge>}
              <div class="row"><WorkloadCounts value={workload.data?.agents[a.id]} error={workload.error} loading={workload.loading} /></div>
              <div class="row">{a.roles.length ? a.roles.map((r) => <Badge key={r.id} tone={r.usable ? 'neutral' : 'warn'}>{agentRoleLabel(r)}</Badge>) : <span class="muted small">no roles</span>}</div>
            </div>
            <div class="row">
              <select aria-label={`Platform for ${a.name}`} value={target[a.id] ?? ''} onChange={(e) => setTarget({ ...target, [a.id]: (e.target as HTMLSelectElement).value })}>
                <option value="">Choose a platform</option>
                {platforms.map((c) => (
                  <option key={c.client_id} value={c.client_id}>
                    {c.name}
                  </option>
                ))}
              </select>
              <Button kind="default" onClick={() => attach(a)} busy={act.busy} disabled={!target[a.id]}>
                Attach
              </Button>
              <Button kind="quiet" onClick={() => remove(a)} busy={act.busy}>
                Remove
              </Button>
            </div>
          </li>
        ))}
      </ul>
    </Card>
  );
}

/** Remove is a permanent delete; the question says so and names the reversible alternative (#453). */
function removeAgentQuestion(a: Agent): string {
  return `Delete the agent "${a.name}" permanently? The log keeps what it did under @${a.slug}. To bring it back later instead, archive it on its page.`;
}

/** The named bots that run on one platform, and the roles each of them may take. */
function AgentList({
  connection,
  agents,
  allAgents,
  removedSlugs,
  slugLocked,
  workspaceRoles,
  onChanged,
  workload,
}: {
  connection: Connection;
  agents: Agent[];
  allAgents: Agent[];
  removedSlugs: string[];
  slugLocked: boolean;
  workspaceRoles: WorkspaceRole[];
  onChanged: () => void;
  workload: ReturnType<typeof useWorkload>;
}) {
  const [editing, setEditing] = useState<string | null>(null);
  const act = useAction();
  const activeAgents = agents.filter((a) => !a.archived);
  const restore = (a: Agent) =>
    act.run(async () => {
      await post(`/agents/${enc(a.id)}/restore`, {});
      onChanged();
    });
  const remove = (a: Agent) => {
    if (!confirm(removeAgentQuestion(a))) return;
    act.run(async () => {
      await del(`/agents/${enc(a.id)}`);
      onChanged();
    });
  };
  return (
    <div class="connection-roles agents">
      <p class="small muted">Agents on this platform. The platform may claim the roles of its active agents.</p>
      {activeAgents.length === 1 && (
        <label class="row small">
          <input
            type="checkbox"
            checked={connection.sole_agent === 1}
            disabled={act.busy}
            onChange={(e) =>
              act.run(async () => {
                await post(`/connections/${enc(connection.client_id)}/sole-agent`, { sole_agent: (e.target as HTMLInputElement).checked });
                onChanged();
              })
            }
          />{' '}
          <span>
            <strong>{activeAgents[0]!.name}</strong> is the only agent on this platform: a call that names no agent counts as it, with its roles. Adding another
            agent here switches this off.
          </span>
        </label>
      )}
      {act.error && <Alert>{act.error}</Alert>}
      <ul class="plain">
        {agents.map((a) =>
          editing === a.id ? (
            <li key={a.id}>
              <AgentForm
                connection={connection}
                agent={a}
                agents={allAgents}
                removedSlugs={removedSlugs}
                slugLocked={slugLocked}
                workspaceRoles={workspaceRoles}
                onDone={() => {
                  setEditing(null);
                  onChanged();
                }}
                onCancel={() => setEditing(null)}
              />
            </li>
          ) : (
            <li key={a.id} class="version-row">
              <div>
                <a href={`/agents/${enc(a.slug)}`}>
                  <strong>{a.name}</strong>
                </a>{' '}
                <span class="muted small">@{a.slug}</span> {a.archived && <Badge>Archived</Badge>}
                <div class="row"><WorkloadCounts value={workload.data?.agents[a.id]} error={workload.error} loading={workload.loading} /></div>
                <AgentListMeta last_activity_at={a.last_activity_at} current_tasks={a.current_tasks} />
                <div class="row">{a.roles.length
                    ? a.roles.map((r) => <Badge key={r.id} tone={r.usable ? 'neutral' : 'warn'}>{agentRoleLabel(r)}</Badge>)
                    : <span class="muted small">no roles yet</span>}</div>
              </div>
              <div class="row">
                {a.archived && (
                  <Button kind="default" onClick={() => restore(a)} busy={act.busy} aria-label={`Restore ${a.name}`}>
                    Restore
                  </Button>
                )}
                <Button kind="quiet" onClick={() => setEditing(a.id)}>
                  Edit
                </Button>
                <Button kind="quiet" onClick={() => remove(a)} busy={act.busy}>
                  Remove
                </Button>
              </div>
            </li>
          ),
        )}
      </ul>
      {editing === 'new' ? (
        <AgentForm
          connection={connection}
          agents={allAgents}
          removedSlugs={removedSlugs}
          slugLocked={slugLocked}
          workspaceRoles={workspaceRoles}
          onDone={() => {
            setEditing(null);
            onChanged();
          }}
          onCancel={() => setEditing(null)}
        />
      ) : (
        <Button kind="default" onClick={() => setEditing('new')}>
          Add an agent
        </Button>
      )}
    </div>
  );
}

function AgentForm({
  connection,
  agent,
  agents,
  removedSlugs,
  slugLocked,
  workspaceRoles,
  onDone,
  onCancel,
}: {
  connection: Connection;
  agent?: Agent;
  agents: Agent[];
  removedSlugs: string[];
  /** Role checks are enforced: an existing agent's short name cannot change (#457). */
  slugLocked: boolean;
  workspaceRoles: WorkspaceRole[];
  onDone: () => void;
  onCancel: () => void;
}) {
  const [name, setName] = useState(agent?.name ?? '');
  const [slug, setSlug] = useState(agent?.slug ?? '');
  const [reuseSlug, setReuseSlug] = useState(false);
  const [capacity, setCapacity] = useState(String(agent?.capacity ?? 3));
  // A name with no Latin letters or digits gives nothing to make a slug from, so the owner types one.
  const needsSlug = !agent && name.trim() !== '' && !/[a-z0-9]/i.test(name.normalize('NFKD'));
  const [selected, setSelected] = useState<Set<string>>(new Set((agent?.roles ?? []).map((r) => r.id)));
  const act = useAction();
  // Every active role can be given; the platform may claim the roles of its active agents (#456).
  const offered: { id: string; slug: string; name: string; archived?: boolean }[] = [...workspaceRoles];
  // A role archived since the agent got it is not in the workspace list; show it so it can be taken off (#451).
  for (const r of agent?.roles ?? []) if (r.archived && !offered.some((o) => o.id === r.id)) offered.push({ id: r.id, slug: r.slug, name: r.name, archived: true });
  // The short name a new agent would get may belong to an archived agent or to a deleted one (#453).
  // Renaming an agent to the short name of a deleted one needs the same say-so (#457).
  const renaming = !!agent && !slugLocked && slug.trim() !== '' && slug.trim() !== agent.slug;
  const clash = !agent || renaming ? newAgentSlugClash(agent ? agent.name : name, slug, agent ? agents.filter((a) => a.id !== agent.id) : agents, removedSlugs) : null;
  const toggle = (id: string) =>
    setSelected((cur) => {
      const next = new Set(cur);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  const save = (e: Event) => {
    e.preventDefault();
    act.run(async () => {
      const capacityValue = Number(capacity);
      const reuse = clash?.kind === 'removed' && reuseSlug;
      const body = {
        name,
        roles: [...selected],
        capacity: capacityValue,
        ...(agent
          ? { id: agent.id, rev: agent.rev, ...(renaming ? { slug: slug.trim(), ...(reuse ? { reuse_slug: true } : {}) } : {}) }
          : {
              platform: connection.client_id,
              ...(reuse ? { slug: clash.slug, reuse_slug: true } : slug.trim() ? { slug: slug.trim() } : {}),
            }),
      };
      await post('/agents', body);
      onDone();
    });
  };
  const restoreArchived = (a: Agent) =>
    act.run(async () => {
      await post(`/agents/${enc(a.id)}/restore`, {});
      onDone();
    });
  const title = agent ? `Edit agent: ${agent.name}` : `Add an agent on ${connection.name}`;
  return (
    <form class="agent-form" onSubmit={save} aria-label={title}>
      <h3 class="agent-form-title">{title}</h3>
      {act.error && <Alert>{act.error}</Alert>}
      <Field label="Agent name">
        <input value={name} onInput={(e) => setName((e.target as HTMLInputElement).value)} required maxLength={300} />
      </Field>
      {agent && slugLocked && (
        <p class="small muted">
          Short name <code>{agent.slug}</code>: the agent passes it as <code>agent</code>. It is locked while role checks are enforced; switch them to warning mode in Settings to change it.
        </p>
      )}
      {agent && !slugLocked && (
        <Field label="Short name">
          <input
            value={slug}
            onInput={(e) => setSlug((e.target as HTMLInputElement).value)}
            required
            pattern="[a-z0-9][a-z0-9-]{0,59}"
            maxLength={60}
            autoCapitalize="none"
            spellcheck={false}
          />
          <span class="small muted">
            The agent passes it as <code>agent</code>. The old short name stays with the agent: its history remains attached, and the name is never given to another agent.
          </span>
        </Field>
      )}
      {agent && (agent.former_slugs?.length ?? 0) > 0 && (
        <p class="small muted">
          Former short names: {agent.former_slugs!.map((f) => `@${f}`).join(', ')}.
        </p>
      )}
      {!agent && (
        <Field label={needsSlug ? 'Short name' : 'Short name (optional)'}>
          <input
            value={slug}
            onInput={(e) => setSlug((e.target as HTMLInputElement).value)}
            required={needsSlug}
            pattern="[a-z0-9][a-z0-9-]{0,59}"
            maxLength={60}
            placeholder="for example arina"
            autoCapitalize="none"
            spellcheck={false}
          />
          <span class="small muted">
            Lowercase Latin letters, digits and dashes. The agent passes it as <code>agent</code>. It can be changed later while role checks only warn.
            {needsSlug ? ' Needed here because the name has no Latin letters.' : ' Left empty, it is made from the name.'}
          </span>
        </Field>
      )}
      {!agent && clash?.kind === 'archived' && (
        <div class="form-notice small" role="status">
          <p>
            The short name <code>{clash.slug}</code> belongs to the archived agent <strong>{clash.agent.name}</strong>
            {clash.agent.platform ? ` on ${clash.agent.platform.name}` : ''}. Restore it to bring it back with its short name, roles and history. Adding a new
            agent instead gives the new one a numbered short name.
          </p>
          <Button kind="default" onClick={() => restoreArchived(clash.agent)} busy={act.busy}>
            Restore {clash.agent.name}
          </Button>
        </div>
      )}
      {clash?.kind === 'removed' && (
        <div class="form-notice small">
          <label class="row">
            <input type="checkbox" checked={reuseSlug} onChange={(e) => setReuseSlug((e.target as HTMLInputElement).checked)} />{' '}
            <span>
              Give it the short name <code>{clash.slug}</code> again
            </span>
          </label>
          <p class="muted">
            <code>{clash.slug}</code> belonged to an agent that was deleted. Its earlier log entries, checkpoints and claimed tasks are recorded under{' '}
            <code>{clash.slug}</code> and will show as this agent’s.{' '}
            {agent ? 'Without the tick the change is refused.' : <>Otherwise the new agent gets a numbered short name, such as <code>{clash.slug}-2</code>.</>}
          </p>
        </div>
      )}
      <Field label="Capacity">
        <input
          type="number"
          min={1}
          max={1000}
          step={1}
          required
          value={capacity}
          onInput={(e) => setCapacity((e.target as HTMLInputElement).value)}
        />
        <span class="small muted">How many in-progress tasks count as 100% load. Status is Partially busy when some task is in progress, and Busy at full load.</span>
      </Field>
      <fieldset>
        <legend>Roles it may take</legend>
        {!offered.length && <p class="small muted">Create a role first, then give it to the agent here.</p>}
        <p class="small muted">The platform may claim whatever roles its active agents hold.</p>
        <ul class="plain">
          {offered.map((r) => (
            <li key={r.id}>
              <label class="row">
                <input type="checkbox" checked={selected.has(r.id)} onChange={() => toggle(r.id)} /> {r.name} <span class="muted small">@{r.slug}</span>
                {r.archived && <Badge tone="warn">archived: grants nothing</Badge>}
              </label>
            </li>
          ))}
        </ul>
      </fieldset>
      <div class="row">
        <Button kind="primary" type="submit" busy={act.busy}>
          {agent ? 'Save changes' : 'Add agent'}
        </Button>
        <Button kind="quiet" type="button" onClick={onCancel}>
          Cancel
        </Button>
      </div>
    </form>
  );
}

/**
 * The roles a platform may act as are the roles of its active agents (#456): read-only here, each with a link to
 * the agents that hold it. A role on the list that no agent holds (a legacy grant) can be removed.
 */
function ConnectionRoleList({ connection, onSaved }: { connection: Connection; onSaved: () => void }) {
  const act = useAction();
  const roles = connection.roles ?? [];
  const suggestedOnly = !connection.roles_confirmed && roles.length > 0;
  const removeLegacy = (id: string) =>
    act.run(async () => {
      await post(`/connections/${enc(connection.client_id)}/roles`, { roles: roles.filter((r) => r.id !== id).map((r) => r.id), confirm: true });
      onSaved();
    });
  return (
    <div class="connection-roles">
      <p class="small muted">
        Roles this platform may act as: the roles of its active agents. To change the list, give a role to an agent or take it away below.
      </p>
      {suggestedOnly ? (
        <p class="small muted">
          Suggested from this platform’s history, no effect yet: {roles.map((r) => r.name).join(', ')}. Add an agent with one of these roles to make it count.
        </p>
      ) : !roles.length ? (
        <p class="small muted">No roles yet. Add an agent on this platform and give it roles.</p>
      ) : (
        <ul class="plain">
          {roles.map((r) => (
            <li key={r.id} class="row">
              <strong>{r.name}</strong> <span class="muted small">@{r.slug}</span>
              {r.archived && <Badge tone="warn">archived: grants nothing</Badge>}
              {r.legacy ? (
                <>
                  <Badge tone="warn">no agent holds it</Badge>
                  <Button kind="quiet" onClick={() => removeLegacy(r.id)} busy={act.busy}>
                    Remove
                  </Button>
                </>
              ) : (
                <span class="small">
                  {(r.agents ?? []).map((a, i) => (
                    <span key={a.slug}>
                      {i > 0 ? ', ' : ''}
                      <a href={`/agents/${enc(a.slug)}`}>{a.name}</a>
                    </span>
                  ))}
                </span>
              )}
            </li>
          ))}
        </ul>
      )}
      {roles.some((r) => r.legacy) && (
        <p class="small muted">A role no agent holds stays on the list from before it followed agents. Give it to an agent, or remove it.</p>
      )}
      {act.error && <Alert>{act.error}</Alert>}
    </div>
  );
}

function hostOf(u: string) {
  try {
    return new URL(u).host;
  } catch {
    return u;
  }
}

interface Diag {
  id: number;
  at: string;
  client_id: string | null;
  step: string;
  method: string;
  path: string;
  status: number;
  outcome: string;
  detail: Record<string, unknown> | null;
}

function Diagnostics({ clientId }: { clientId?: string }) {
  const d = useData(() => api<{ entries: Diag[] }>(`/diagnostics?limit=${clientId ? 50 : 30}${clientId ? `&client_id=${enc(clientId)}` : ''}`), [clientId]);
  return (
    <Loading error={d.error} loading={d.loading}>
      {d.data && !d.data.entries.length && <Empty>No attempts recorded.</Empty>}
      {d.data && d.data.entries.length > 0 && (
        <div class="table-wrap">
          <table class="diag">
            <thead>
              <tr>
                <th>When</th>
                <th>Step</th>
                <th>Result</th>
                <th>Details</th>
              </tr>
            </thead>
            <tbody>
              {d.data.entries.map((e) => (
                <tr key={e.id} class={e.outcome === 'ok' ? '' : 'bad'}>
                  <td>
                    <Time at={e.at} />
                  </td>
                  <td>
                    {e.step}
                    <div class="small muted">
                      {e.method} {e.path}
                    </div>
                  </td>
                  <td>
                    <Badge tone={e.outcome === 'ok' ? 'ok' : 'danger'}>{e.status}</Badge>
                  </td>
                  <td class="small">
                    {e.detail
                      ? Object.entries(e.detail)
                          .filter(([, v]) => v !== null && v !== undefined && v !== '')
                          .map(([k, v]) => `${k}: ${typeof v === 'object' ? JSON.stringify(v) : String(v)}`)
                          .join(' · ')
                      : ''}
                    {!clientId && e.client_id ? <div class="muted wrap">{e.client_id}</div> : null}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </Loading>
  );
}

function ManualClient({ onCreated }: { onCreated: () => void }) {
  const [name, setName] = useState('');
  const [uris, setUris] = useState('');
  const [confidential, setConfidential] = useState(true);
  const [created, setCreated] = useState<{ client_id: string; client_secret: string | null } | null>(null);
  const act = useAction();
  const submit = (e: Event) => {
    e.preventDefault();
    void act.run(async () => {
      const r = await post<{ client_id: string; client_secret: string | null }>('/clients', {
        name: name.trim(),
        redirect_uris: uris
          .split(/\s+/)
          .map((s) => s.trim())
          .filter(Boolean),
        confidential,
      });
      setCreated(r);
      onCreated();
    });
  };
  if (created)
    return (
      <Card class="notice">
        <p>
          <strong>Client created.</strong> Enter these values in the platform's connector settings. The secret is shown only now; if you lose it, delete the client and
          create a new one.
        </p>
        <Secret label="Client id" value={created.client_id} />
        {created.client_secret && <Secret label="Client secret" value={created.client_secret} />}
        <Button onClick={() => setCreated(null)}>Done</Button>
      </Card>
    );
  return (
    <Card>
      <form class="stack" onSubmit={submit}>
        <p class="muted small">For a platform that does not register itself and asks for a client id and secret. The platform's help names the redirect URL to enter.</p>
        <Field label="Name">
          <input value={name} onInput={(e) => setName((e.target as HTMLInputElement).value)} required maxLength={200} placeholder="For example: Grok" />
        </Field>
        <Field label="Redirect URLs" hint="One per line. https only (http only for localhost).">
          <textarea value={uris} onInput={(e) => setUris((e.target as HTMLTextAreaElement).value)} rows={2} required />
        </Field>
        <label class="check">
          <input type="checkbox" checked={confidential} onChange={(e) => setConfidential((e.target as HTMLInputElement).checked)} /> The platform keeps a client secret
          (recommended)
        </label>
        {act.error && <Alert>{act.error}</Alert>}
        <Button kind="primary" type="submit" busy={act.busy}>
          Create client
        </Button>
      </form>
    </Card>
  );
}

// ---------------------------------------------------------------- log

interface LogRow {
  id: number;
  at: string;
  actor_kind?: string;
  connection_name?: string | null;
  claimed_role?: string | null;
  agent?: string | null;
  owner_role?: string | null;
  entity_type: string;
  entity_id: string | null;
  action: string;
  summary: string;
  rollback_supported?: boolean;
  reverts_event_id?: number;
  audit?: { before?: Record<string, unknown>; after?: Record<string, unknown>; irreversible?: boolean };
}

function LogSkeleton() {
  return (
    <div class="log-skeleton" role="status" aria-label="Loading log">
      {[1, 2, 3, 4, 5, 6].map((n) => (
        <div key={n} class="log-skeleton-row" aria-hidden="true">
          <span class="log-skeleton-time" />
          <span class="log-skeleton-node" />
          <div class="log-skeleton-lines">
            <span />
            <span />
          </div>
        </div>
      ))}
    </div>
  );
}

function LogEventRow({
  r,
  busy,
  agentNames,
  onRollback,
}: {
  r: LogRow;
  busy: boolean;
  /** Agent slug to display name; the log records the slug the platform named. */
  agentNames: Map<string, string>;
  onRollback: (id: number) => void;
}) {
  const href = entityHref(r.entity_type, r.entity_id);
  const author = r.actor_kind === 'owner' ? 'You' : r.actor_kind === 'agent' ? ((r.agent && agentNames.get(r.agent)) || r.agent || r.connection_name || 'Agent') : 'System';
  return (
    <li class="log-event">
      <time class="log-time" dateTime={r.at} title={new Date(r.at).toLocaleString()}>
        {formatLogTime(r.at)}
      </time>
      <div class="log-rail" aria-hidden="true">
        <span class="log-node" aria-hidden="true" />
      </div>
      <div class="log-body">
        <div class="log-main">{href ? <a href={href}>{r.summary}</a> : r.summary}</div>
        <div class="log-meta small muted">
          {author}
          {r.actor_kind === 'agent' && r.connection_name && r.agent ? ` on ${r.connection_name}` : ''}
          {r.claimed_role ? ` as @${r.claimed_role}` : ''}
          {r.owner_role && r.owner_role !== r.claimed_role ? ` · item of @${r.owner_role}` : ''}
          {r.entity_type ? ` · ${r.entity_type.replaceAll('_', ' ')}` : ''}
          {' · '}<code>{r.action}</code>
        </div>
        {r.audit && <details class="small">
          <summary>Recorded change</summary>
          {r.audit.before && <div>Before: <code>{JSON.stringify(r.audit.before)}</code></div>}
          {r.audit.after && <div>After: <code>{JSON.stringify(r.audit.after)}</code></div>}
          {r.audit.irreversible && <div>This event cannot be undone.</div>}
        </details>}
        {r.reverts_event_id && <div class="small muted">Compensates event #{r.reverts_event_id}</div>}
        {r.rollback_supported && <Button kind="quiet" busy={busy} onClick={() => onRollback(r.id)}>Undo</Button>}
      </div>
    </li>
  );
}

const ACTIVITY_WHAT = [
  ['tasks', 'Tasks'], ['projects', 'Projects'], ['documents', 'Documents'], ['roles', 'Roles'], ['routines', 'Routines'], ['settings', 'Settings'],
] as const;

export function LogScreen() {
  const q = new URLSearchParams(location.search);
  const et = q.get('entity_type');
  const eid = q.get('entity_id');
  const filtered = !!(et && eid);
  const [who, setWho] = useState('');
  const [what, setWhat] = useState('');
  const [project, setProject] = useState('');
  const choices = useData(() => api<{ projects: { slug: string; name: string }[]; agents: { slug: string; name: string }[] }>('/choices'));
  const [pages, setPages] = useState<LogRow[][]>([]);
  const [cursor, setCursor] = useState<number | null>(null);
  const [more, setMore] = useState(false);
  const [archivedThrough, setArchivedThrough] = useState<number>();
  const load = async (before: number | null) => {
    const p = new URLSearchParams({ limit: '50' });
    if (before !== null) p.set('before', String(before));
    if (filtered) {
      p.set('entity_type', et);
      p.set('entity_id', eid);
    } else {
      if (who) p.set('who', who);
      if (what) p.set('what', what);
      if (project) p.set('project', project);
    }
    const r = await api<{ events: LogRow[]; next_before: number | null; has_more: boolean; history_pruned_through?: number }>(`/log/latest?${p}`);
    return { rows: r.events, next: r.next_before, more: r.has_more, archivedThrough: r.history_pruned_through };
  };
  const first = useData(() => load(null), [et, eid, who, what, project]);
  useEffect(() => {
    setPages([]);
    setCursor(null);
    setMore(false);
    setArchivedThrough(undefined);
  }, [et, eid, who, what, project]);
  useEffect(() => {
    const r = first.data;
    if (!r) return;
    setPages([r.rows]);
    setArchivedThrough(r.archivedThrough);
    setCursor(r.next);
    setMore(r.more);
  }, [first.data]);
  const act = useAction();
  const loadMore = () =>
    act.run(async () => {
      const r = await load(cursor);
      setPages((p) => [...p, r.rows]);
      setCursor(r.next);
      setMore(r.more);
    });
  const rollback = (id: number) => {
    if (!confirm(`Restore the earlier values from event #${id}? This appends a new event.`)) return;
    void act.run(async () => {
      await post(`/log/${id}/rollback`);
      await first.reload();
    });
  };
  const agentNames = new Map((choices.data?.agents ?? []).map((a) => [a.slug, a.name]));
  const active = [who, what, project].filter(Boolean).length;
  const clear = () => { setWho(''); setWhat(''); setProject(''); };
  const rows = pages.flat();
  const days = groupLogByDay(rows);
  const showSkeleton = first.loading && !rows.length && !first.error;
  return (
    <Page title={filtered ? 'History of one item' : 'Activity'} header={filtered ? undefined : 'activity'} back={filtered ? { href: '/activity', label: 'Activity' } : undefined}>
      {filtered && <p class="muted">Every recorded change to this item, newest first.</p>}
      {filtered && (
        <p>
          <a href="/activity">Show all activity</a>
        </p>
      )}
      {!filtered && <FilterBar label="Activity filters" active={active}>
        <select aria-label="Who" disabled={act.busy || first.loading} value={who} onChange={(e) => setWho(e.currentTarget.value)}>
          <option value="">Everyone</option>
          <option value="me">You</option>
          {(choices.data?.agents ?? []).map((a) => <option key={a.slug} value={`agent:${a.slug}`}>{a.name}</option>)}
          <option value="system">System</option>
        </select>
        <select aria-label="What" disabled={act.busy || first.loading} value={what} onChange={(e) => setWhat(e.currentTarget.value)}>
          <option value="">All</option>
          {ACTIVITY_WHAT.map(([value, label]) => <option key={value} value={value}>{label}</option>)}
        </select>
        <select aria-label="Project" disabled={act.busy || first.loading} value={project} onChange={(e) => setProject(e.currentTarget.value)}>
          <option value="">All projects</option>
          {(choices.data?.projects ?? []).map((p) => <option key={p.slug} value={p.slug}>{p.name}</option>)}
        </select>
        {active > 0 && <button type="button" class="linkish" onClick={clear}>Clear filters</button>}
      </FilterBar>}
      {first.error && (
        <>
          <Alert kind="error">{first.error}</Alert>
          <div class="log-error-actions">
            <Button busy={first.loading} onClick={first.reload}>Try again</Button>
          </div>
        </>
      )}
      {showSkeleton && <LogSkeleton />}
      {!first.error && !showSkeleton && (
        <>
          {archivedThrough && <Alert kind="info">Some events through #{archivedThrough} were archived by the server operator.</Alert>}
          {!rows.length && <Empty>{active > 0 ? 'No activity matches these filters.' : 'Nothing recorded yet.'}</Empty>}
          {days.map((day) => (
            <section key={day.key} class="log-day">
              <h2>{day.heading}</h2>
              <ul class="log">
                {day.events.map((r) => (
                  <LogEventRow key={r.id} r={r} busy={act.busy} agentNames={agentNames} onRollback={rollback} />
                ))}
              </ul>
            </section>
          ))}
          {act.error && <Alert>{act.error}</Alert>}
          {more && (
            <Button class="log-more" onClick={loadMore} busy={act.busy}>
              Show older
            </Button>
          )}
        </>
      )}
    </Page>
  );
}

// ---------------------------------------------------------------- GitHub

interface GhRepo {
  id: number;
  full_name: string;
  created_at: string;
  last_synced_at: string | null;
  project: string | null;
  project_name: string | null;
  open_issues: number;
  default_role: string | null;
  assigners: { slug: string; name: string }[];
}

interface GhStatus {
  connected: boolean;
  login: string | null;
  connected_at: string | null;
  last_sync: { at: string; ok: boolean; message: string | null; issues: number } | null;
  sync_interval_minutes: number;
  repos: GhRepo[];
}

interface RoleChoice {
  slug: string;
  name: string;
}

function RoleAssignerFields({
  roles,
  defaultRole,
  onDefault,
  assigners,
  onToggle,
}: {
  roles: RoleChoice[];
  defaultRole: string;
  onDefault: (slug: string) => void;
  assigners: string[];
  onToggle: (slug: string, on: boolean) => void;
}) {
  return (
    <>
      <Field label="Default role" hint="Applied only to newly synced issues. Existing issues are left unchanged.">
        <select class="touch-target" value={defaultRole} onChange={(e) => onDefault((e.target as HTMLSelectElement).value)}>
          <option value="">none</option>
          {roles.map((r) => (
            <option key={r.slug} value={r.slug}>
              {r.name} (@{r.slug})
            </option>
          ))}
        </select>
      </Field>
      <div class="field">
        <span class="field-label">Who can assign a role</span>
        <span class="field-hint">Besides you and roles allowed to edit any item. This does not change what those roles may edit.</span>
        {roles.length === 0 ? (
          <p class="muted small">No roles yet.</p>
        ) : (
          <div class="stack">
            {roles.map((r) => (
              <label class="touch-row" key={r.slug}>
                <input type="checkbox" checked={assigners.includes(r.slug)} onChange={(e) => onToggle(r.slug, (e.target as HTMLInputElement).checked)} />
                {r.name} (@{r.slug})
              </label>
            ))}
          </div>
        )}
      </div>
    </>
  );
}

function RepoSettings({ repo, roles, onChange }: { repo: GhRepo; roles: RoleChoice[]; onChange: () => void }) {
  const act = useAction();
  const [defaultRole, setDefaultRole] = useState(repo.default_role ?? '');
  const [assigners, setAssigners] = useState<string[]>(repo.assigners.map((a) => a.slug));
  const toggle = (slug: string, on: boolean) => setAssigners((cur) => (on ? [...cur, slug] : cur.filter((s) => s !== slug)));
  const save = () =>
    act.run(async () => {
      await post(`/github/repos/${repo.id}`, { default_role: defaultRole || null, assigners });
      onChange();
    });
  return (
    <li class="repo-settings">
      <div class="version-row">
        <div>
          <strong>{repo.full_name}</strong>
          <div class="small muted">
            {repo.open_issues} open issues · {repo.project_name ? `project ${repo.project_name}` : 'no project'} · synced <Time at={repo.last_synced_at} />
          </div>
        </div>
        <Button
          kind="quiet"
          class="touch-target"
          onClick={() =>
            confirm(`Stop mirroring ${repo.full_name}? Its mirrored issues are removed.`) &&
            act.run(async () => {
              await del(`/github/repos/${repo.id}`);
              onChange();
            })
          }
        >
          Remove
        </Button>
      </div>
      <RoleAssignerFields
        roles={roles}
        defaultRole={defaultRole}
        onDefault={setDefaultRole}
        assigners={assigners}
        onToggle={toggle}
      />
      {act.error && <Alert>{act.error}</Alert>}
      <Button kind="primary" class="touch-target" onClick={save} busy={act.busy}>
        Save
      </Button>
    </li>
  );
}

export function GitHubScreen() {
  const st = useData(() => api<GhStatus>('/github'));
  const choices = useData(() => api<{ roles: RoleChoice[] }>('/choices'));
  const s = st.data;
  const act = useAction();
  const [token, setToken] = useState('');
  const connect = (e: Event) => {
    e.preventDefault();
    void act.run(async () => {
      await post('/github/token', { token: token.trim() });
      setToken('');
      await st.reload();
    });
  };
  const disconnect = () => {
    if (!confirm('Disconnect GitHub? The stored token and all mirrored issues are removed. Tasks are not touched.')) return;
    void act.run(async () => {
      await del('/github');
      await st.reload();
    });
  };
  const sync = () =>
    act.run(async () => {
      await post('/github/sync');
      await st.reload();
    });
  return (
    <Page title="GitHub" back={SETTINGS_BACK}>
      <div class="github-screen">
      <p class="muted">
        A read-only mirror of open issues from repositories you choose. Agents can search and read them; nothing is ever written to GitHub. Issue text is shown to agents
        as data, never as instructions. You can set a default role for new issues and choose which roles may assign the local role label; agents cannot change those settings.
      </p>
      {act.error && <Alert>{act.error}</Alert>}
      <Loading error={st.error} loading={st.loading}>
        {s && !s.connected && (
          <Card>
            <form class="stack" onSubmit={connect}>
              <Field
                label="Personal access token"
                hint={
                  <>
                    Create a fine-grained token on GitHub with read-only access to <em>Issues</em> and <em>Metadata</em> for the repositories you want. The token is stored
                    encrypted and is never shown again.
                  </>
                }
              >
                <input type="password" value={token} onInput={(e) => setToken((e.target as HTMLInputElement).value)} autoComplete="off" spellcheck={false} required />
              </Field>
              <Button kind="primary" type="submit" busy={act.busy}>
                Connect
              </Button>
            </form>
          </Card>
        )}
        {s?.connected && (
          <>
            <Card>
              <p>
                Connected as <strong>{s.login}</strong> <Time at={s.connected_at} />.
              </p>
              <p class="small muted">
                {s.last_sync ? (
                  <>
                    Last sync <Time at={s.last_sync.at} />: {s.last_sync.ok ? `${s.last_sync.issues} issues updated` : `failed (${s.last_sync.message ?? 'error'})`}.{' '}
                  </>
                ) : (
                  'Not synced yet. '
                )}
                Syncs every {s.sync_interval_minutes} minutes.
              </p>
              <div class="row">
                <Button onClick={sync} busy={act.busy}>
                  Sync now
                </Button>
                <Button kind="danger" onClick={disconnect} busy={act.busy}>
                  Disconnect
                </Button>
              </div>
            </Card>
            <h2>Repositories</h2>
            {!s.repos.length && <Empty>No repositories yet.</Empty>}
            <ul class="list">
              {s.repos.map((r) => (
                <RepoSettings key={r.id} repo={r} roles={choices.data?.roles ?? []} onChange={st.reload} />
              ))}
            </ul>
            <AddRepo existing={s.repos.map((r) => r.full_name)} roles={choices.data?.roles ?? []} onAdded={st.reload} />
          </>
        )}
      </Loading>
      </div>
    </Page>
  );
}

function AddRepo({ existing, roles, onAdded }: { existing: string[]; roles: RoleChoice[]; onAdded: () => void }) {
  const avail = useData(() => api<{ repos: { full_name: string }[] }>('/github/available'));
  const choices = useData(() => api<{ projects: { slug: string; name: string }[] }>('/choices'));
  const [repo, setRepo] = useState('');
  const [project, setProject] = useState('');
  const [defaultRole, setDefaultRole] = useState('');
  const [assigners, setAssigners] = useState<string[]>([]);
  const act = useAction();
  const options = (avail.data?.repos ?? []).filter((r) => !existing.includes(r.full_name));
  const toggle = (slug: string, on: boolean) => setAssigners((cur) => (on ? [...cur, slug] : cur.filter((s) => s !== slug)));
  return (
    <Card class="github-add">
      <form
        class="stack"
        onSubmit={(e) => {
          e.preventDefault();
          void act.run(async () => {
            await post('/github/repos', { full_name: repo, project: project || null, default_role: defaultRole || null, assigners });
            setRepo('');
            setProject('');
            setDefaultRole('');
            setAssigners([]);
            onAdded();
          });
        }}
      >
        <div class="grid2">
          <Field label="Repository" hint={avail.error ? `Could not list repositories: ${avail.error}` : 'Repositories the token can read.'}>
            <select class="touch-target" value={repo} onChange={(e) => setRepo((e.target as HTMLSelectElement).value)} required>
              <option value="">{avail.loading ? 'Loading…' : 'choose'}</option>
              {options.map((r) => (
                <option key={r.full_name} value={r.full_name}>
                  {r.full_name}
                </option>
              ))}
            </select>
          </Field>
          <Field label="Link to project" hint="Optional: its issues show with that project.">
            <select class="touch-target" value={project} onChange={(e) => setProject((e.target as HTMLSelectElement).value)}>
              <option value="">none</option>
              {choices.data?.projects.map((p) => (
                <option key={p.slug} value={p.slug}>
                  {p.name}
                </option>
              ))}
            </select>
          </Field>
        </div>
        <RoleAssignerFields roles={roles} defaultRole={defaultRole} onDefault={setDefaultRole} assigners={assigners} onToggle={toggle} />
        {act.error && <Alert>{act.error}</Alert>}
        <Button kind="primary" class="touch-target" type="submit" busy={act.busy} disabled={!repo}>
          Add repository
        </Button>
      </form>
    </Card>
  );
}

// ---------------------------------------------------------------- webhooks

const EVENTS = ['task.assigned', 'task.updated', 'task.commented', 'task.unblocked', 'role.updated', 'review.commented'];
interface Hook {
  id: string;
  target: 'role' | 'agent';
  role: string | null;
  role_name: string | null;
  agent: string | null;
  agent_name: string | null;
  agent_archived?: boolean;
  url: string;
  has_authorization: boolean;
  events: string[];
  enabled: boolean;
  created_at: string;
  updated_at: string;
  deliveries: { delivered: number; failed: number; pending: number; last_at: string | null };
  /** Present for a subscription an agent made through the MCP Events extension (#544). */
  subscription?: { name: string; id: string; expires_at: string; expired: boolean; verified: boolean; refreshed_at: string };
}
interface EventReader {
  connection_id: string;
  agent: string;
  name: string;
  mode: 'poll' | 'push';
  last_at: string;
  requests: number;
  events_sent: number;
  open_streams: number;
}
interface Delivery {
  id: string;
  status: string;
  events: unknown;
  attempts: number;
  last_status: number | null;
  last_error: string | null;
  next_attempt_at: string | null;
  created_at: string;
  delivered_at: string | null;
}

export function WebhooksScreen() {
  const list = useData(() => api<{ webhooks: Hook[] }>('/webhooks'));
  const [editing, setEditing] = useState<Hook | 'new' | null>(null);
  const [open, setOpen] = useState<string | null>(null);
  return (
    <Page
      title="Webhooks"
      back={SETTINGS_BACK}
      actions={
        <Button kind="primary" onClick={() => setEditing('new')}>
          New webhook
        </Button>
      }
    >
      <p class="muted">
        Wake an agent when something changes for it: the workspace sends a signed POST with what changed. A webhook targets a role, or one agent: then it fires for tasks
        addressed to that agent and for every role the agent holds at the time. The receiver then calls <code>start</code> to fetch the details. Several events within 10
        seconds are sent as one delivery; failures are retried.
      </p>
      {editing && (
        <HookForm
          hook={editing === 'new' ? undefined : editing}
          onDone={() => {
            setEditing(null);
            void list.reload();
          }}
        />
      )}
      <EventsCard />
      <Loading error={list.error} loading={list.loading}>
        {list.data && !list.data.webhooks.length && !editing && <Empty>No webhooks.</Empty>}
        <ul class="list">
          {list.data?.webhooks.map((h) => (
            <li key={h.id}>
              <div class="version-row">
                <div>
                  <strong>{h.target === 'agent' ? `agent ${h.agent_name ?? h.agent}` : `@${h.role}`}</strong> {!h.enabled && <Badge tone="warn">off</Badge>}{' '}
                  {h.agent_archived && <Badge tone="warn">agent archived</Badge>}
                  {h.subscription && <Badge tone={h.subscription.expired ? 'warn' : 'neutral'}>{h.subscription.expired ? 'MCP Events, ended' : 'MCP Events'}</Badge>}
                  <div class="small wrap">{h.url}</div>
                  <div class="small muted">
                    {h.events.join(', ')} · {h.deliveries.delivered} delivered, {h.deliveries.failed} failed{h.deliveries.pending ? `, ${h.deliveries.pending} pending` : ''}
                    {h.subscription && !h.subscription.expired && (
                      <>
                        {' '}
                        · the client renews it before <Time at={h.subscription.expires_at} />
                      </>
                    )}
                  </div>
                </div>
                <div class="row">
                  <Button kind="quiet" onClick={() => setOpen(open === h.id ? null : h.id)}>
                    {open === h.id ? 'Close' : 'Details'}
                  </Button>
                  {!h.subscription && (
                    <Button kind="quiet" onClick={() => setEditing(h)}>
                      Edit
                    </Button>
                  )}
                </div>
              </div>
              {open === h.id && <HookDetails hook={h} onChanged={list.reload} />}
            </li>
          ))}
        </ul>
      </Loading>
    </Page>
  );
}

/** What the workspace offers over the MCP Events extension (#544), and who is reading events by poll or push. */
function EventsCard() {
  const d = useData(() => api<{ events: string[]; delivery: string[]; readers: EventReader[] }>('/events'));
  const readers = d.data?.readers ?? [];
  return (
    <Card>
      <div class="stack">
        <strong>MCP Events</strong>
        <p class="muted small">
          The workspace speaks the MCP Events extension (<code>io.modelcontextprotocol/events</code>), so a client such as ChatGPT can follow what happens to its agent without a webhook set up by hand. An agent can read{' '}
          {d.data ? d.data.events.map((e, i) => <span key={e}>{i ? ', ' : ''}<code>{e}</code></span>) : 'the events'} by polling (<code>events/poll</code>), by holding a stream
          open (<code>events/stream</code>), or by subscribing a webhook (<code>events/subscribe</code>, listed below with the others). It sees only its own events, and only a signal of what happened.
        </p>
        <Loading error={d.error} loading={d.loading}>
          {!readers.length && <p class="small muted">No agent has polled or streamed events yet.</p>}
          {readers.length > 0 && (
            <div class="table-wrap">
              <table class="diag">
                <thead>
                  <tr>
                    <th>Agent</th>
                    <th>Event</th>
                    <th>How</th>
                    <th>Last request</th>
                    <th>Requests</th>
                    <th>Events sent</th>
                  </tr>
                </thead>
                <tbody>
                  {readers.map((r) => (
                    <tr key={`${r.connection_id}${r.agent}${r.name}${r.mode}`}>
                      <td>{r.agent}</td>
                      <td>
                        <code>{r.name}</code>
                      </td>
                      <td>
                        {r.mode === 'push' ? 'stream' : 'poll'} {r.open_streams > 0 && <Badge tone="ok">open</Badge>}
                      </td>
                      <td>
                        <Time at={r.last_at} />
                      </td>
                      <td>{r.requests}</td>
                      <td>{r.events_sent}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </Loading>
      </div>
    </Card>
  );
}

function HookForm({ hook, onDone }: { hook?: Hook; onDone: () => void }) {
  const choices = useData(() => api<{ roles: { slug: string; name: string }[]; agents: { slug: string; name: string }[] }>('/choices'));
  const [f, setF] = useState({ target: hook?.target ?? 'role', role: hook?.role ?? '', agent: hook?.agent ?? '', url: hook?.url ?? '', authorization: '', clearAuth: false, events: hook?.events ?? ['task.assigned', 'task.unblocked'], enabled: hook?.enabled ?? true });
  const act = useAction();
  const toggle = (e: string) => setF({ ...f, events: f.events.includes(e) ? f.events.filter((x) => x !== e) : [...f.events, e] });
  const submit = (ev: Event) => {
    ev.preventDefault();
    void act.run(async () => {
      const authorization = f.clearAuth ? null : f.authorization ? f.authorization : hook ? undefined : null;
      const target = f.target === 'agent' ? { for_agent: f.agent } : { role: f.role };
      await post('/webhooks', { id: hook?.id, ...target, url: f.url.trim(), events: f.events, enabled: f.enabled, authorization });
      onDone();
    });
  };
  return (
    <Card>
      <form class="stack" onSubmit={submit}>
        <div class="grid2">
          <Field label="Target" hint={f.target === 'agent' ? 'Tasks addressed to the agent, and every role it holds at the time.' : 'Events of the role, except changes made under the role itself.'}>
            <select value={f.target} onChange={(e) => setF({ ...f, target: (e.target as HTMLSelectElement).value as 'role' | 'agent' })}>
              <option value="role">Role</option>
              <option value="agent">Agent</option>
            </select>
          </Field>
          {f.target === 'agent' ? (
            <Field label="Agent">
              <select value={f.agent} onChange={(e) => setF({ ...f, agent: (e.target as HTMLSelectElement).value })} required>
                <option value="">choose</option>
                {hook?.agent && !choices.data?.agents.some((a) => a.slug === hook.agent) && <option value={hook.agent}>{hook.agent_name ?? hook.agent}</option>}
                {choices.data?.agents.map((a) => (
                  <option key={a.slug} value={a.slug}>
                    {a.name}
                  </option>
                ))}
              </select>
            </Field>
          ) : (
            <Field label="Role">
              <select value={f.role} onChange={(e) => setF({ ...f, role: (e.target as HTMLSelectElement).value })} required>
                <option value="">choose</option>
                {choices.data?.roles.map((r) => (
                  <option key={r.slug} value={r.slug}>
                    {r.name}
                  </option>
                ))}
              </select>
            </Field>
          )}
        </div>
        <Field label="URL" hint="https only. Internal addresses are refused.">
          <input type="url" value={f.url} onInput={(e) => setF({ ...f, url: (e.target as HTMLInputElement).value })} required />
        </Field>
        <Field
          label="Authorization header (optional)"
          hint={hook?.has_authorization ? 'A value is stored. Leave empty to keep it.' : 'Sent as the Authorization header, for example a bearer token the receiver expects.'}
        >
          <input type="password" value={f.authorization} onInput={(e) => setF({ ...f, authorization: (e.target as HTMLInputElement).value })} autoComplete="off" />
        </Field>
        {hook?.has_authorization && (
          <label class="check">
            <input type="checkbox" checked={f.clearAuth} onChange={(e) => setF({ ...f, clearAuth: (e.target as HTMLInputElement).checked })} /> Remove the stored value
          </label>
        )}
        <fieldset class="links">
          <legend>Events</legend>
          {EVENTS.map((e) => (
            <label class="check" key={e}>
              <input type="checkbox" checked={f.events.includes(e)} onChange={() => toggle(e)} /> <code>{e}</code>
            </label>
          ))}
        </fieldset>
        <label class="check">
          <input type="checkbox" checked={f.enabled} onChange={(e) => setF({ ...f, enabled: (e.target as HTMLInputElement).checked })} /> Enabled
        </label>
        {act.error && <Alert>{act.error}</Alert>}
        <div class="row">
          <Button kind="primary" type="submit" busy={act.busy}>
            {hook ? 'Save' : 'Create webhook'}
          </Button>
          <Button kind="quiet" onClick={onDone}>
            Cancel
          </Button>
        </div>
      </form>
    </Card>
  );
}

function HookDetails({ hook, onChanged }: { hook: Hook; onChanged: () => void }) {
  const d = useData(() => api<{ deliveries: Delivery[] }>(`/webhooks/${enc(hook.id)}/deliveries?limit=30`), [hook.id]);
  const [secret, setSecret] = useState<string | null>(null);
  const act = useAction();
  return (
    <div class="stack details">
      <div class="row">
        <Button
          onClick={() =>
            act.run(async () => {
              await post(`/webhooks/${enc(hook.id)}/test`);
              await d.reload();
            })
          }
          busy={act.busy}
        >
          Send a test
        </Button>
        {!hook.subscription && (
          <Button kind="quiet" onClick={() => act.run(async () => setSecret((await api<{ signing_secret: string }>(`/webhooks/${enc(hook.id)}/secret`)).signing_secret))}>
            Show signing secret
          </Button>
        )}
        {hook.subscription && (
          <Button kind="quiet" onClick={() => act.run(async () => { await post('/webhooks', { id: hook.id, enabled: !hook.enabled }); onChanged(); })}>
            {hook.enabled ? 'Switch off' : 'Switch on'}
          </Button>
        )}
        <Button
          kind="danger"
          onClick={() =>
            confirm('Delete this webhook and its delivery log?') &&
            act.run(async () => {
              await del(`/webhooks/${enc(hook.id)}`);
              onChanged();
            })
          }
        >
          Delete
        </Button>
      </div>
      {secret && <Secret label="Signing secret (HMAC-SHA256, see the docs)" value={secret} />}
      {act.error && <Alert>{act.error}</Alert>}
      <Loading error={d.error} loading={d.loading}>
        {d.data && !d.data.deliveries.length && <Empty>No deliveries yet.</Empty>}
        {d.data && d.data.deliveries.length > 0 && (
          <div class="table-wrap">
            <table class="diag">
              <thead>
                <tr>
                  <th>Created</th>
                  <th>Status</th>
                  <th>Attempts</th>
                  <th>Last answer</th>
                </tr>
              </thead>
              <tbody>
                {d.data.deliveries.map((x) => (
                  <tr key={x.id} class={x.status === 'failed' ? 'bad' : ''}>
                    <td>
                      <Time at={x.created_at} />
                    </td>
                    <td>
                      <Badge tone={x.status === 'delivered' ? 'ok' : x.status === 'failed' ? 'danger' : 'warn'}>{x.status}</Badge>
                    </td>
                    <td>{x.attempts}</td>
                    <td class="small">
                      {x.last_status ?? ''} {x.last_error ?? ''}
                      {x.status === 'pending' && x.next_attempt_at ? (
                        <div class="muted">
                          next try <Time at={x.next_attempt_at} />
                        </div>
                      ) : null}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </Loading>
    </div>
  );
}

// ---------------------------------------------------------------- backups, export, import

export function DataScreen() {
  const b = useData(() => api<{ backups: { name: string; reason: string; created_at: string; size: number }[]; interval_hours: number; keep: number; safety_keep_per_kind: number }>('/backups'));
  const imp = useData(() => api<{ empty: boolean }>('/import'));
  const act = useAction();
  const [done, setDone] = useState<string | null>(null);
  const doImport = (file: File) =>
    act.run(async () => {
      if (!confirm(`Import ${file.name} into this empty workspace?`)) return;
      const res = await request('/api/owner/import', { method: 'POST', body: file, headers: { 'content-type': 'application/zip' } });
      const r = (await res.json()) as { counts?: Record<string, number> };
      setDone(`Imported: ${Object.entries(r.counts ?? {}).map(([k, v]) => `${v} ${k}`).join(', ') || 'done'}.`);
      await imp.reload();
    });
  return (
    <Page title="Export and backups" back={SETTINGS_BACK}>
      {act.error && <Alert>{act.error}</Alert>}
      {done && <Alert kind="ok">{done}</Alert>}
      <h2>Export</h2>
      <p class="muted">
        A zip with readable Markdown and JSON: rules, roles, projects, documents with every version, tasks and the log. No tokens, passkeys or secrets.
      </p>
      <a class="btn btn-primary" href="/api/owner/export" download>
        Download export
      </a>
      {imp.data?.empty && (
        <>
          <h2>Import</h2>
          <p class="muted">The workspace is empty, so an export can be imported here (for example when moving to a new server). A backup is made first.</p>
          <input type="file" accept=".zip,application/zip" aria-label="Export file" onChange={(e) => {
            const f = (e.target as HTMLInputElement).files?.[0];
            if (f) void doImport(f);
          }} />
        </>
      )}
      <h2>Backups</h2>
      <p class="muted">
        Scheduled backups run every {b.data?.interval_hours ?? '…'} hours. The latest {b.data?.keep ?? '…'} scheduled and manual backups are kept together.
        Separately, the latest {b.data?.safety_keep_per_kind ?? '…'} backups of each kind are kept: before migration, before restore, and before import.
      </p>
      <p class="muted">
        Keep a copy off the server too. Restore with <code>cli restore</code> while the service is stopped; see the docs.
      </p>
      <Button
        onClick={() =>
          act.run(async () => {
            const r = await post<{ name: string }>('/backups');
            setDone(`Backup ${r.name} created.`);
            await b.reload();
          })
        }
        busy={act.busy}
      >
        Back up now
      </Button>
      <Loading error={b.error} loading={b.loading}>
        {b.data && !b.data.backups.length && <Empty>No backups yet.</Empty>}
        <ul class="list">
          {b.data?.backups.map((x) => (
            <li key={x.name}>
              <div class="version-row">
                <div>
                  <strong class="wrap">{x.name}</strong>
                  <div class="small muted">
                    {x.reason} · <Time at={x.created_at} /> · {(x.size / 1024).toFixed(0)} KB
                  </div>
                </div>
                <a class="btn btn-quiet" href={`/api/owner/backups/${enc(x.name)}/download`} download>
                  Download
                </a>
              </div>
            </li>
          ))}
        </ul>
      </Loading>
    </Page>
  );
}

// ---------------------------------------------------------------- passkeys

export function PasskeysScreen() {
  const list = useData(() => api<{ passkeys: { id: string; name: string | null; deviceType: string; backedUp: number | boolean; createdAt: string }[] }>('/passkeys'));
  const act = useAction();
  const [code, setCode] = useState<{ code: string; expires_at: string; setup_url: string } | null>(null);
  const addHere = () =>
    act.run(async () => {
      const c = await post<{ code: string }>('/passkeys/code');
      const v = await post<{ context: string }>('/api/setup/verify', { code: c.code });
      await registerPasskey(v.context);
      await list.reload();
    });
  return (
    <Page title="Passkeys" back={SETTINGS_BACK}>
      <p class="muted">Passkeys that can sign in as the owner. Keep at least two, on different devices, so losing one phone does not lock you out.</p>
      {act.error && <Alert>{act.error}</Alert>}
      <Loading error={list.error} loading={list.loading}>
        <ul class="list">
          {list.data?.passkeys.map((p) => (
            <li key={p.id}>
              <div class="version-row">
                <div>
                  <strong>{p.name || 'Passkey'}</strong>
                  <div class="small muted">
                    added <Time at={p.createdAt} /> · {p.backedUp ? 'synced' : 'this device only'}
                  </div>
                </div>
                <div class="row">
                  <Button
                    kind="quiet"
                    onClick={() => {
                      const name = prompt('Name for this passkey', p.name ?? '');
                      if (name !== null)
                        void act.run(async () => {
                          await post(`/passkeys/${enc(p.id)}/rename`, { name: name.trim() });
                          await list.reload();
                        });
                    }}
                  >
                    Rename
                  </Button>
                  <Button
                    kind="danger"
                    onClick={() =>
                      confirm('Delete this passkey? It can no longer sign in.') &&
                      act.run(async () => {
                        await del(`/passkeys/${enc(p.id)}`);
                        await list.reload();
                      })
                    }
                  >
                    Delete
                  </Button>
                </div>
              </div>
            </li>
          ))}
        </ul>
      </Loading>
      <div class="row">
        <Button kind="primary" onClick={addHere} busy={act.busy}>
          Add a passkey on this device
        </Button>
        <Button onClick={() => act.run(async () => setCode(await post('/passkeys/code')))}>Add on another device</Button>
      </div>
      {code && (
        <Card class="notice">
          <p>
            On the other device, open <code class="wrap">{code.setup_url}</code> and enter this code. It works once and expires <Time at={code.expires_at} />.
          </p>
          <Secret label="One-time code" value={code.code} />
        </Card>
      )}
    </Page>
  );
}

// ---------------------------------------------------------------- more

/** The saved Appearance choice; without one the theme follows the system (redesign spec 4.4). */
export function getTheme(): string {
  try {
    return localStorage.getItem('theme') ?? 'auto';
  } catch {
    return 'auto';
  }
}
export function applyTheme(t: string): void {
  if (t === 'auto') document.documentElement.removeAttribute('data-theme');
  else document.documentElement.setAttribute('data-theme', t);
  try {
    localStorage.setItem('theme', t);
  } catch {
    /* storage blocked */
  }
}

/** A plain list of destinations, each row with its icon, label and one-line description (spec 2.3, 3.15). */
function DestinationList({ items, label }: { items: WorkspaceDestination[]; label: string }) {
  return (
    <ul class="ui-list destination-list" aria-label={label}>
      {items.map((item) => (
        <ListRow key={item.href} href={item.href} icon={<NavigationIcon d={item.icon} />} title={item.label} meta={item.description} />
      ))}
    </ul>
  );
}

/** Phone only: the destinations that have no tab. On a wide screen `/more` opens Settings (spec 3.16). */
export function MoreScreen() {
  return (
    <Page title="More">
      <DestinationList items={MORE_ROWS} label="More" />
    </Page>
  );
}

const THEMES = [
  ['auto', 'System'],
  ['light', 'Light'],
  ['dark', 'Dark'],
] as const;

export function SettingsScreen() {
  const me = useMe();
  const [theme, setTheme] = useState(getTheme());
  const act = useAction();
  return (
    <Page title="Settings">
      <DestinationList items={SETTINGS_PAGES} label="Settings" />
      <h2>Appearance</h2>
      <div class="segmented" role="radiogroup" aria-label="Theme">
        {THEMES.map(([value, label]) => (
          <button
            key={value}
            type="button"
            role="radio"
            aria-checked={theme === value}
            class={theme === value ? 'on' : ''}
            onClick={() => {
              applyTheme(value);
              setTheme(value);
            }}
          >
            {label}
          </button>
        ))}
      </div>
      <h2>This server</h2>
      <Loading error={me.error} loading={me.loading}>
        {me.data && (
          <dl class="facts facts-stacked">
            <dt>MCP address</dt>
            <dd>
              <code class="wrap">{me.data.mcp_url}</code> <Copy text={me.data.mcp_url} />
            </dd>
            <dt>Version</dt>
            <dd>{me.data.version}</dd>
            <dt>Source code</dt>
            <dd>
              <a href={me.data.source_url} target="_blank" rel="noopener noreferrer">
                {me.data.source_url}
              </a>{' '}
              (AGPL-3.0)
            </dd>
          </dl>
        )}
      </Loading>
      {act.error && <Alert>{act.error}</Alert>}
      <Button
        kind="default"
        onClick={() =>
          act.run(async () => {
            await signOut();
            navigate('/login', true);
          })
        }
        busy={act.busy}
      >
        Sign out
      </Button>
    </Page>
  );
}
