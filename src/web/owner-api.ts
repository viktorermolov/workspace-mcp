import { Hono, type Context } from 'hono';
import { bodyLimit } from 'hono/body-limit';
import { CLIENT_IP_HEADER, type Auth } from '../auth/auth.ts';
import { approveConnection, clientInfo, getConnection, liveConnectionForClient, listConnections, listUnapprovedClients, pendingTransfer, reauthContinueOptions, renameConnection, revokeConnection, rollbackClientTransfer } from '../auth/connections.ts';
import { listDiag, recordDiag } from '../auth/diagnostics.ts';
import { issueCode } from '../auth/setup.ts';
import type { Config } from '../config.ts';
import { all, get, now, run, tx, type DB } from '../db/db.ts';
import { rollbackAuditEntry } from '../domain/audit-rollback.ts';
import { setConnectionRoles, setEnforcement, setRoleEditAny, setRoleRoutesTasks, setSoleAgent, workspaceAccessSettings } from '../domain/access.ts';
import { DomainError, getVersion, LIMITS, recordEvent, type Actor, type VersionedType } from '../domain/core.ts';
import { findRules, listRules, memberByUser, SHORT_RULES_SLUG, purge, saveDocument, saveProject, saveRole, setArchived, updateRules, type ArchivableType } from '../domain/entities.ts';
import { listOwnerRoutines, requireRoutine, routineView, saveRoutine } from '../domain/routines.ts';
import { agentOverview, agentSummaries, deleteAgent, listAgents, removedAgentSlugs, saveAgent, setAgentArchived, setAgentOrchestrator } from '../domain/agents.ts';
import { getThresholds, setThresholds } from '../domain/tracking.ts';
import { boardView } from './board.ts';
import { claimTask, commentTask, markTaskRead, saveTask } from '../domain/tasks.ts';
import { compareVersions, rollback, versionedId, versionHistory } from '../domain/versions.ts';
import { createReviewComment, getReviewComment, listReviewComments, listSetupNotesHistory, replyReviewComment, reviewCounts, setReviewCommentStatus, type ReviewStatus } from '../domain/reviews.ts';
import { changes, ENTITY_TYPES, getEntity, search, type EntityType } from '../domain/views.ts';
import { log } from '../util/log.ts';
import { changeFeed, mapView, ownerAuditPage, taskTree } from './owner-views.ts';
import { ownerInbox, ownerInboxCount, reviewTargetTitle, taskInboxState, withAgentNames } from './inbox.ts';
import { workspaceOverview } from './overview.ts';
import { currentWork } from './current-work.ts';
import { ownerWorkspaceSearch } from './workspace-search.ts';
import { projectList } from './project-list.ts';
import { personalView } from './personal.ts';
import { agentActivityPage, agentPreviewCounts, agentTaskPage, projectDocumentPage, projectPagePreview } from './owner-previews.ts';
import { ownerWorkload } from './workload.ts';
import { teamView } from './team.ts';
import { ownerDocumentExtras, ownerDocumentList, ownerRulesExtras, roleDocumentation } from './document-list.ts';
import { taskAgentRequest } from './agent-requests.ts';
import { createBackup, listBackups, backupPath, pruneBackups, SAFETY_BACKUPS_PER_KIND } from '../backup/backup.ts';
import { buildExport, importExport, isWorkspaceEmpty } from '../backup/export.ts';
import type { GithubSync } from '../github/sync.ts';
import type { WebhookDispatcher } from '../webhooks/dispatcher.ts';
import { EVENT_NAMES } from '../webhooks/events.ts';
import fs from 'node:fs';
import type { OwnerPush } from '../notifications/push.ts';
import type { OwnerLive } from '../notifications/live.ts';

export interface OwnerApiDeps {
  config: Config;
  db: DB;
  auth: Auth;
  version: string;
  webhooks: WebhookDispatcher;
  github: GithubSync;
  push: OwnerPush;
  live: OwnerLive;
  clientIp: (c: Context) => string;
}

const MAX_IMPORT_BYTES = 100 * 1024 * 1024;

type Env = { Variables: { actor: Actor; userId: string } };

const VERSIONED: VersionedType[] = ['rules', 'role', 'project', 'document', 'task', 'routine'];
const ARCHIVABLE: ArchivableType[] = ['role', 'project', 'document', 'task', 'routine'];

export function createOwnerApi(deps: OwnerApiDeps) {
  const { config, db, auth } = deps;
  const api = new Hono<Env>();
  const origin = new URL(config.publicUrl).origin;

  const smallBody = bodyLimit({ maxSize: 2 * 1024 * 1024, onError: (c) => c.json({ error: 'limit', message: 'Request too large' }, 413, { connection: 'close' }) });
  const importBody = bodyLimit({ maxSize: MAX_IMPORT_BYTES, onError: (c) => c.json({ error: 'limit', message: 'Export file is larger than 100 MB' }, 413, { connection: 'close' }) });
  api.use('*', (c, next) => (c.req.path.endsWith('/import') ? importBody(c, next) : smallBody(c, next)));

  // Session + CSRF: every call needs the owner's session cookie; mutations must come from our own origin.
  api.use('*', async (c, next) => {
    if (c.req.method !== 'GET' && c.req.method !== 'HEAD') {
      const o = c.req.header('origin');
      if (o ? o !== origin : c.req.header('sec-fetch-site') !== 'same-origin') return c.json({ error: 'forbidden', message: 'Cross-origin request' }, 403);
    }
    const session = await auth.api.getSession({ headers: c.req.raw.headers }).catch(() => null);
    const member = session?.user?.id ? memberByUser(db, session.user.id) : undefined;
    if (!session || !member) return c.json({ error: 'unauthorized', message: 'Sign in with your passkey' }, 401);
    c.set('actor', { kind: 'owner', memberId: member.id });
    c.set('userId', session.user.id);
    await next();
    c.header('cache-control', 'no-store');
  });

  api.onError((err, c) => {
    if (err instanceof DomainError) {
      const status = err.code === 'not_found' ? 404 : err.code === 'conflict' ? 409 : err.code === 'forbidden' ? 403 : 400;
      return c.json({ error: err.code, message: err.message, ...(err.details ?? {}) }, status);
    }
    if (err instanceof SyntaxError) return c.json({ error: 'invalid', message: 'Malformed JSON' }, 400);
    log.error('owner api error', { path: c.req.path, error: err.message });
    return c.json({ error: 'internal', message: 'Internal error' }, 500);
  });

  const body = async <T = Record<string, unknown>>(c: Context): Promise<T> => (await c.req.json()) as T;
  const actor = (c: Context<Env>) => c.get('actor');
  const pageOffset = (c: Context) => {
    const offset = Number(c.req.query('offset') ?? 0);
    if (!Number.isSafeInteger(offset) || offset < 0) throw new DomainError('invalid', 'offset must be a non-negative integer');
    return offset;
  };

  // ---------- owner-only device notifications and live updates ----------
  api.get('/notifications', (c) => c.json(deps.push.view(actor(c).memberId)));
  api.post('/notifications', async (c) => c.json(deps.push.subscribe(actor(c).memberId, await body(c))));
  api.delete('/notifications/:id', (c) => {
    deps.push.remove(actor(c).memberId, c.req.param('id'));
    return c.json({ ok: true });
  });
  api.get('/live', (c) => {
    const requestOrigin = c.req.header('origin');
    if ((requestOrigin && requestOrigin !== origin) || c.req.header('sec-fetch-site') === 'cross-site') {
      return c.json({ error: 'forbidden', message: 'Cross-origin request' }, 403);
    }
    return deps.live.open(c, actor(c).memberId);
  });

  // ---------- session ----------
  api.get('/me', (c) => {
    const m = get<{ last_review_event_id: number; last_visit_at: string | null; name: string }>(db, 'SELECT * FROM member WHERE id = ?', actor(c).memberId)!;
    return c.json({ member_id: actor(c).memberId, name: m.name, last_review_event_id: m.last_review_event_id, last_visit_at: m.last_visit_at, version: deps.version, public_url: config.publicUrl, mcp_url: config.mcpUrl, source_url: config.sourceUrl });
  });
  api.post('/visit', (c) => {
    run(db, 'UPDATE member SET last_visit_at = ? WHERE id = ?', now(), actor(c).memberId);
    return c.json({ ok: true });
  });

  // ---------- consent ----------
  api.get('/consent/client', (c) => {
    const id = c.req.query('client_id') ?? '';
    const info = clientInfo(db, id);
    if (!info) return c.json({ error: 'not_found', message: 'Unknown client' }, 404);
    const live = liveConnectionForClient(db, id);
    const byPk = getConnection(db, id);
    const connection = live ?? (byPk && !byPk.merged_into_client_id ? byPk : null);
    return c.json({ client: info, connection, continue_with: reauthContinueOptions(db, actor(c).memberId, id) });
  });
  api.post('/consent', async (c) => {
    const b = await body<{ oauth_query?: string; accept?: boolean; name?: string; continue_client_id?: string | null }>(c);
    if (typeof b.oauth_query !== 'string' || b.oauth_query.length > 8000) throw new DomainError('invalid', 'oauth_query is required');
    const clientId = new URLSearchParams(b.oauth_query).get('client_id');
    if (!clientId) throw new DomainError('invalid', 'oauth_query has no client_id');
    if (b.accept && !(typeof b.name === 'string' && b.name.trim())) throw new DomainError('invalid', 'Name the connection');
    const options = reauthContinueOptions(db, actor(c).memberId, clientId);
    let continueClientId: string | null | undefined;
    let autoContinue = false;
    if (b.accept) {
      if (options.mode === 'auto') {
        autoContinue = true;
        continueClientId = options.target.client_id;
        if (b.continue_client_id === null || b.continue_client_id === '') {
          throw new DomainError('invalid', 'This client continues an existing platform; start the connection again from the platform.');
        }
        if (typeof b.continue_client_id === 'string' && b.continue_client_id !== options.target.client_id) {
          throw new DomainError('invalid', 'The platform shown is no longer the one this client would continue; start the connection again from the platform.');
        }
      } else if (options.mode === 'choice') {
        if (b.continue_client_id === null || b.continue_client_id === '') {
          continueClientId = null;
        } else if (typeof b.continue_client_id === 'string') {
          if (!options.candidates.some((x) => x.client_id === b.continue_client_id)) {
            throw new DomainError('invalid', 'That platform is not a candidate for this client');
          }
          continueClientId = b.continue_client_id;
        } else {
          throw new DomainError('invalid', 'Choose to continue an existing platform or create a new one');
        }
      }
    }
    const res = await auth.handler(
      new Request(`${config.publicUrl}/api/auth/oauth2/consent`, {
        method: 'POST',
        headers: { cookie: c.req.header('cookie') ?? '', 'content-type': 'application/json', origin, [CLIENT_IP_HEADER]: deps.clientIp(c) },
        body: JSON.stringify({ accept: !!b.accept, oauth_query: b.oauth_query }),
      }),
    );
    const out = (await res.json().catch(() => ({}))) as { url?: string; redirect?: boolean; error?: string; error_description?: string; message?: string };
    recordDiag(db, { step: 'consent', client_id: clientId, method: 'POST', path: '/oauth2/consent', status: res.status, outcome: res.ok && out.url ? 'ok' : 'error', detail: res.ok ? { accepted: !!b.accept, continue_client_id: continueClientId ?? null, auto: autoContinue } : { error: out.error ?? null } });
    if (!res.ok || !out.url) {
      return c.json({ error: out.error ?? 'consent_failed', message: out.error_description ?? out.message ?? 'The authorization request is invalid or expired. Start the connection again from the platform.' }, 400);
    }
    tx(db, () => {
      if (b.accept) approveConnection(db, actor(c), clientId, b.name!, { continueClientId, autoContinue, offeredChoice: options.mode === 'choice' && !continueClientId });
      recordEvent(db, actor(c), 'oauth', null, 'oauth.consent', 'OAuth consent decision recorded', { after: { decision: b.accept ? 'accepted' : 'denied' } });
    });
    return c.json({ url: out.url });
  });

  // ---------- connections ----------
  api.get('/connections', (c) =>
    c.json({
      connections: listConnections(db),
      pending_clients: listUnapprovedClients(db),
      ...workspaceAccessSettings(db, actor(c).memberId),
    }),
  );
  api.post('/connections/:id/roles', async (c) => {
    const b = await body<{ roles?: unknown; confirm?: boolean }>(c);
    const roles = Array.isArray(b.roles) ? b.roles.map((r) => String(r)) : null;
    if (!roles) throw new DomainError('invalid', 'roles must be an array of role slugs or ids');
    setConnectionRoles(db, actor(c), c.req.param('id'), roles, b.confirm !== false);
    return c.json({ ok: true, ...workspaceAccessSettings(db, actor(c).memberId), connection: { client_id: c.req.param('id'), ...listConnections(db).find((x) => x.client_id === c.req.param('id')) } });
  });
  api.post('/settings/role-enforcement', async (c) => {
    const b = await body<{ mode?: string; override?: boolean }>(c);
    const mode = b.mode === 'enforce' ? 'enforce' : b.mode === 'warn' ? 'warn' : null;
    if (!mode) throw new DomainError('invalid', 'mode must be warn or enforce');
    const out = setEnforcement(db, actor(c), mode, { override: !!b.override });
    return c.json({ ok: true, ...out, ...workspaceAccessSettings(db, actor(c).memberId) });
  });
  api.post('/roles/:id/edit-any', async (c) => {
    const b = await body<{ edit_any?: boolean }>(c);
    if (typeof b.edit_any !== 'boolean') throw new DomainError('invalid', 'edit_any must be a boolean');
    setRoleEditAny(db, actor(c), c.req.param('id'), b.edit_any);
    return c.json({ ok: true, ...workspaceAccessSettings(db, actor(c).memberId) });
  });
  api.post('/roles/:id/routes-tasks', async (c) => {
    const b = await body<{ routes_tasks?: boolean }>(c);
    if (typeof b.routes_tasks !== 'boolean') throw new DomainError('invalid', 'routes_tasks must be a boolean');
    setRoleRoutesTasks(db, actor(c), c.req.param('id'), b.routes_tasks);
    return c.json({ ok: true, ...workspaceAccessSettings(db, actor(c).memberId) });
  });
  api.post('/connections/:id/sole-agent', async (c) => {
    const b = await body<{ sole_agent?: boolean }>(c);
    if (typeof b.sole_agent !== 'boolean') throw new DomainError('invalid', 'sole_agent must be a boolean');
    setSoleAgent(db, actor(c), c.req.param('id'), b.sole_agent);
    return c.json({ ok: true });
  });
  api.post('/connections/:id/revoke', (c) => c.json({ revoked: revokeConnection(db, actor(c), c.req.param('id')) }));
  api.post('/connections/:id/rollback-transfer', (c) => {
    const id = c.req.param('id');
    if (!getConnection(db, id)) throw new DomainError('not_found', 'connection not found');
    if (!pendingTransfer(db, id)) throw new DomainError('conflict', 'There is no client transfer to roll back on this platform');
    return c.json(rollbackClientTransfer(db, actor(c), id));
  });

  api.post('/connections/:id/rename', async (c) => {
    const b = await body<{ name?: string }>(c);
    if (typeof b.name !== 'string' || !b.name.trim()) throw new DomainError('invalid', 'name is required');
    renameConnection(db, actor(c), c.req.param('id'), b.name);
    return c.json({ ok: true });
  });
  api.get('/diagnostics', (c) => c.json({ entries: listDiag(db, { client_id: c.req.query('client_id') || undefined, limit: Number(c.req.query('limit') ?? 200) }) }));
  /** Manual OAuth client (for platforms that need a predefined client id/secret). The secret is shown once. */
  api.post('/clients', async (c) => {
    const b = await body<{ name?: string; redirect_uris?: string[]; confidential?: boolean }>(c);
    if (typeof b.name !== 'string' || !b.name.trim() || b.name.length > 200) throw new DomainError('invalid', 'name is required');
    const uris = Array.isArray(b.redirect_uris) ? b.redirect_uris.map((u) => String(u).trim()).filter(Boolean) : [];
    if (!uris.length || uris.length > 10) throw new DomainError('invalid', 'Give 1 to 10 redirect URLs');
    for (const u of uris) {
      let p: URL;
      try {
        p = new URL(u);
      } catch {
        throw new DomainError('invalid', `Not a URL: ${u}`);
      }
      const loopback = ['localhost', '127.0.0.1', '[::1]'].includes(p.hostname);
      if (p.protocol !== 'https:' && !(p.protocol === 'http:' && loopback)) throw new DomainError('invalid', `Redirect URLs must use https: ${u}`);
    }
    const created = (await auth.api.createOAuthClient({
      headers: c.req.raw.headers,
      body: {
        client_name: b.name.trim(),
        redirect_uris: uris,
        token_endpoint_auth_method: b.confidential === false ? 'none' : 'client_secret_post',
        grant_types: ['authorization_code', 'refresh_token'],
        response_types: ['code'],
      },
    })) as { client_id: string; client_secret?: string };
    tx(db, () => recordEvent(db, actor(c), 'oauth', null, 'oauth.client_created', 'Manual OAuth client created', { after: { registration: 'manual' } }));
    return c.json({ client_id: created.client_id, client_secret: created.client_secret ?? null, token_endpoint_auth_method: b.confidential === false ? 'none' : 'client_secret_post' });
  });
  api.delete('/clients/:id', async (c) => {
    const id = c.req.param('id');
    const conn = getConnection(db, id);
    if (conn && !conn.revoked_at && !conn.merged_into_client_id) throw new DomainError('invalid', 'Revoke the connection first');
    if (liveConnectionForClient(db, id) || get(db, 'SELECT 1 FROM connection WHERE current_client_id = ?', id)) {
      throw new DomainError('invalid', 'This client is bound to a platform; revoke the platform first');
    }
    await auth.api.deleteOAuthClient({ headers: c.req.raw.headers, body: { client_id: id } });
    tx(db, () => recordEvent(db, actor(c), 'oauth', null, 'oauth.client_deleted', 'OAuth client deleted', { before: { exists: true }, after: { exists: false }, irreversible: true }));
    return c.json({ ok: true });
  });

  // ---------- passkeys ----------
  api.get('/passkeys', (c) =>
    c.json({ passkeys: all(db, 'SELECT id, name, deviceType, backedUp, createdAt FROM passkey WHERE userId = ? ORDER BY createdAt', c.get('userId')) }),
  );
  api.delete('/passkeys/:id', (c) => {
    tx(db, () => {
      const id = c.req.param('id');
      if (!get(db, 'SELECT 1 FROM passkey WHERE id = ? AND userId = ?', id, c.get('userId'))) throw new DomainError('not_found', 'passkey not found');
      const n = get<{ n: number }>(db, 'SELECT count(*) AS n FROM passkey WHERE userId = ?', c.get('userId'))!.n;
      if (n <= 1) throw new DomainError('invalid', 'You cannot delete your only passkey. Add another one first.');
      run(db, 'DELETE FROM passkey WHERE id = ? AND userId = ?', id, c.get('userId'));
      recordEvent(db, actor(c), 'passkey', null, 'passkey.deleted', 'Owner passkey deleted', {
        before: { passkeys: n }, after: { passkeys: n - 1 }, irreversible: true,
      });
    });
    return c.json({ ok: true });
  });
  /** A one-time code for adding a passkey on another device (the same flow as recovery). */
  api.post('/passkeys/code', (c) => {
    const { code, expiresAt } = issueCode(db, 'recovery', actor(c));
    return c.json({ code, expires_at: expiresAt, setup_url: `${config.publicUrl}/setup` });
  });
  api.post('/passkeys/:id/rename', async (c) => {
    const b = await body<{ name?: string }>(c);
    tx(db, () => {
      const id = c.req.param('id');
      const old = get<{ name: string | null }>(db, 'SELECT name FROM passkey WHERE id = ? AND userId = ?', id, c.get('userId'));
      if (!old) throw new DomainError('not_found', 'passkey not found');
      const name = String(b.name ?? '').slice(0, 100);
      if (name === old.name) return;
      run(db, 'UPDATE passkey SET name = ? WHERE id = ? AND userId = ?', name, id, c.get('userId'));
      // Do not retain device labels or credential identifiers.
      recordEvent(db, actor(c), 'passkey', null, 'passkey.renamed', 'Owner passkey renamed', {
        before: { named: !!old.name }, after: { named: !!name },
      });
    });
    return c.json({ ok: true });
  });

  // ---------- workspace: read ----------
  /** Names for pickers in the interface: active roles and projects. */
  api.get('/choices', (c) =>
    c.json({
      roles: all(db, 'SELECT slug, name FROM role WHERE member_id = ? AND archived_at IS NULL ORDER BY name', actor(c).memberId),
      // `kind` lets the Tasks filter leave personal projects out while the task form still offers them (#442).
      projects: all(db, 'SELECT slug, name, kind FROM project WHERE member_id = ? AND archived_at IS NULL ORDER BY name', actor(c).memberId),
      agents: agentSummaries(db, actor(c).memberId, 200).agents,
    }),
  );
  api.get('/overview', (c) => c.json(workspaceOverview(db, actor(c).memberId)));
  api.get('/current-work', (c) => c.json(currentWork(db, actor(c).memberId)));
  // The Personal page in one request (spec 3.12, #442).
  api.get('/personal', (c) => c.json(personalView(db, actor(c).memberId)));
  api.get('/map', (c) => c.json(mapView(db, actor(c).memberId)));
  api.get('/tasks', (c) =>
    c.json(taskTree(db, actor(c).memberId, {
      project: c.req.query('project') || undefined,
      role: c.req.query('role') || undefined,
      agent: c.req.query('agent') || undefined,
      from: c.req.query('from') || undefined,
      status: c.req.queries('status') ?? undefined,
      include_archived: c.req.query('archived') === '1',
      mine: c.req.query('mine') === '1',
    })),
  );
  api.get('/entity/:type/:id?', (c) => {
    const type = c.req.param('type') as EntityType;
    if (!ENTITY_TYPES.includes(type)) throw new DomainError('invalid', 'unknown type');
    const id = c.req.param('id');
    const data = getEntity(db, actor(c).memberId, type, id, { cursor: c.req.query('cursor') || undefined });
    if (type === 'task' && typeof data.id === 'string') {
      // Owner-only facts (#446): when the owner marked it read, and why it is in Inbox "Needs you".
      // The request between agents this task is, for the banner (spec 3.6, #444); null when it is not one.
      const inbox = { ...taskInboxState(db, actor(c).memberId, data.id), request: taskAgentRequest(db, actor(c).memberId, data.id) };
      if ('parent_id' in data && typeof data.parent_id === 'string') {
        const parent = get<{ id: string; title: string }>(db,
          'SELECT id, title FROM task WHERE member_id = ? AND id = ?', actor(c).memberId, data.parent_id);
        return c.json({ ...data, ...inbox, parent_task: parent ?? null });
      }
      return c.json({ ...data, ...inbox });
    }
    if (type === 'project' && 'open_tasks' in data && typeof data.id === 'string') {
      const runningVersion = data.slug === config.installationProject && !data.archived ? deps.version : null;
      return c.json({ ...data, ...projectPagePreview(db, actor(c).memberId, data.id), running_version: runningVersion });
    }
    // A document page names who wrote the current version and what it is attached to (spec 3.11, #443).
    if (type === 'document' && typeof data.id === 'string') {
      return c.json({ ...data, ...ownerDocumentExtras(db, actor(c).memberId, data.id) });
    }
    // A role page shows its documentation in one request: the instruction's author and every attached
    // document, rendered by the page with its sync line (spec 3.9, #443).
    if (type === 'role' && typeof data.id === 'string') {
      return c.json({ ...data, ...roleDocumentation(db, actor(c).memberId, data.id) });
    }
    if (type === 'rules' && id && typeof data.id === 'string') {
      return c.json({ ...data, ...ownerRulesExtras(db, actor(c).memberId, data.id) });
    }
    // The default-rules response also lists every set, so the reading index needs no new route.
    // MCP get(type: "rules") is unchanged: it uses getEntity directly.
    if (type === 'rules' && !id) {
      const memberId = actor(c).memberId;
      const sets = listRules(db, memberId).map((r) => {
        const project = r.project_id
          ? get<{ slug: string; archived_at: string | null }>(db, 'SELECT slug, archived_at FROM project WHERE id = ?', r.project_id)
          : undefined;
        const v = r.current_version ? get<{ number: number }>(db, 'SELECT number FROM version WHERE id = ?', r.current_version) : undefined;
        return {
          id: r.id,
          slug: r.slug,
          title: r.title,
          project: project?.slug ?? null,
          project_id: r.project_id,
          project_archived: project ? !!project.archived_at : false,
          is_default: r.is_default === 1,
          version: v?.number ?? 0,
          updated_at: r.updated_at,
        };
      });
      // The short version, archived or not: the page says it is archived rather than offering to write a new one.
      const shortRow = findRules(db, memberId, SHORT_RULES_SLUG);
      const short = shortRow && shortRow.is_default !== 1 && !shortRow.project_id
        ? { id: shortRow.id, archived: !!shortRow.archived_at }
        : null;
      return c.json({ ...data, ...(typeof data.id === 'string' ? ownerRulesExtras(db, memberId, data.id) : {}), sets, short });
    }
    return c.json(data);
  });
  api.get('/workspace-search', (c) => c.json(ownerWorkspaceSearch(db, actor(c).memberId, {
    query: c.req.query('q'), type: c.req.query('type'), cursor: c.req.query('cursor'), includeArchived: c.req.query('archived') === '1',
  })));
  api.get('/search', (c) =>
    c.json(
      search(db, actor(c).memberId, {
        query: c.req.query('q') || undefined,
        types: c.req.queries('type')?.filter(Boolean),
        status: c.req.queries('status') ?? undefined,
        role: c.req.query('role') || undefined,
        project: c.req.query('project') || undefined,
        include_archived: c.req.query('archived') === '1',
        limit: Math.min(Number(c.req.query('limit') ?? 50) || 50, LIMITS.listMax),
        cursor: c.req.query('cursor') || undefined,
      }),
    ),
  );
  api.get('/log', (c) =>
    c.json(changes(db, actor(c).memberId, { cursor: Number(c.req.query('cursor') ?? 0) || 0, limit: Number(c.req.query('limit') ?? 100) || 100, entity_type: c.req.query('entity_type') || undefined, entity_id: c.req.query('entity_id') || undefined }, { audience: 'owner' })),
  );
  api.get('/log/latest', (c) => {
    const limit = Math.min(Math.max(Math.trunc(Number(c.req.query('limit') ?? 100)) || 100, 1), 200);
    const parsed = Number(c.req.query('before'));
    const before = Number.isSafeInteger(parsed) && parsed > 0 ? parsed : Number.MAX_SAFE_INTEGER;
    const kind = c.req.query('actor_kind');
    if (kind && kind !== 'owner' && kind !== 'agent' && kind !== 'system') throw new DomainError('invalid', 'Unknown audit actor kind');
    return c.json(ownerAuditPage(db, actor(c).memberId, before, limit, {
      entity_type: c.req.query('entity_type') || undefined, entity_id: c.req.query('entity_id') || undefined, actor_kind: kind === 'owner' || kind === 'agent' || kind === 'system' ? kind : undefined,
      who: c.req.query('who') || undefined, what: c.req.query('what') || undefined, project: c.req.query('project') || undefined,
    }));
  });
  api.post('/log/:id/rollback', (c) => {
    const id = Number(c.req.param('id'));
    if (!Number.isSafeInteger(id) || id < 1) throw new DomainError('invalid', 'Expected a valid audit event id');
    return c.json(rollbackAuditEntry(db, actor(c), id));
  });
  api.get('/changes', (c) => c.json(changeFeed(db, actor(c).memberId)));
  api.get('/inbox', (c) => c.json(ownerInbox(db, actor(c).memberId)));
  // The badge's count alone: one cheap request per navigation instead of the whole Inbox (#473).
  api.get('/inbox/count', (c) => c.json({ count: ownerInboxCount(db, actor(c).memberId) }));
  api.post('/changes/reviewed', async (c) => {
    const b = await body<{ up_to?: number }>(c);
    const upTo = Number(b.up_to);
    if (!Number.isInteger(upTo) || upTo < 0) throw new DomainError('invalid', 'up_to must be an event id');
    const owner = actor(c);
    tx(db, () => {
      const previous = get<{ last_review_event_id: number }>(db, 'SELECT last_review_event_id FROM member WHERE id = ?', owner.memberId)!.last_review_event_id;
      if (upTo <= previous) return;
      run(db, 'UPDATE member SET last_review_event_id = ? WHERE id = ?', upTo, owner.memberId);
      recordEvent(db, owner, 'settings', owner.memberId, 'settings.changes_reviewed', 'Owner marked changes reviewed', {
        before: { cursor: previous }, after: { cursor: upTo },
      });
    });
    return c.json({ ok: true });
  });

  // ---------- versions ----------
  const versionedType = (t: string): VersionedType => {
    if (!VERSIONED.includes(t as VersionedType)) throw new DomainError('invalid', 'unknown versioned type');
    return t as VersionedType;
  };
  api.get('/versions/:type/:id?', (c) => c.json({ versions: versionHistory(db, actor(c).memberId, versionedType(c.req.param('type')), c.req.param('id'), 200) }));
  api.get('/compare/:type/:id?', (c) =>
    c.json(compareVersions(db, actor(c).memberId, versionedType(c.req.param('type')), c.req.param('id'), Number(c.req.query('from') ?? 0), Number(c.req.query('to')), Number(c.req.query('context') ?? 3))),
  );
  api.get('/version/:type/:id?', (c) => {
    const type = versionedType(c.req.param('type'));
    const v = getVersion(db, type, versionedId(db, actor(c).memberId, type, c.req.param('id')), Number(c.req.query('number')));
    return c.json({ type, number: v.number, body: v.body, note: v.note, created_at: v.created_at });
  });
  api.post('/rollback', async (c) => {
    const b = await body<{ type: string; id?: string; to_version: number; rev?: number }>(c);
    return c.json(rollback(db, actor(c), versionedType(b.type), b.id, Number(b.to_version), b.rev, undefined));
  });

  // ---------- workspace: write (owner edits) ----------
  api.post('/rules', async (c) => c.json(updateRules(db, actor(c), await body(c))));
  api.post('/roles', async (c) => c.json(saveRole(db, actor(c), await body(c))));
  api.get('/projects', (c) => c.json(projectList(db, actor(c).memberId, { includeArchived: c.req.query('archived') === '1' })));
  api.get('/projects/:id/documents', (c) => c.json(projectDocumentPage(db, actor(c).memberId, c.req.param('id'), pageOffset(c))));
  api.post('/projects', async (c) => c.json(saveProject(db, actor(c), await body(c))));
  api.get('/documents', (c) => c.json(ownerDocumentList(db, actor(c).memberId, {
    type: c.req.query('type') || undefined,
    project: c.req.query('project') || undefined,
    includeArchived: c.req.query('archived') === '1',
  })));
  api.post('/documents', async (c) => c.json(saveDocument(db, actor(c), await body(c))));
  api.post('/tasks', async (c) => c.json(saveTask(db, actor(c), await body(c))));
  api.get('/routines', (c) => c.json(listOwnerRoutines(db, actor(c).memberId, c.req.query(), { workOnly: true })));
  api.get('/routines/:id', (c) => c.json(routineView(db, requireRoutine(db, actor(c).memberId, c.req.param('id')))));
  api.post('/routines', async (c) => c.json(saveRoutine(db, actor(c), await body(c))));
  // Agents: named bots on a platform with the roles they may take (these routes use the owner session).
  api.get('/workload', (c) => c.json(ownerWorkload(db, actor(c).memberId)));
  // The Team page in one request: platforms, agents with workload, roles with their reporting line (spec 3.7).
  api.get('/team', (c) => c.json(teamView(db, actor(c).memberId)));
  api.get('/agents', (c) => c.json({ agents: listAgents(db, actor(c).memberId), removed_slugs: removedAgentSlugs(db, actor(c).memberId) }));
  api.get('/agents/:id', (c) => {
    const memberId = actor(c).memberId;
    const data = agentOverview(db, memberId, c.req.param('id'));
    return c.json({ ...data, ...agentPreviewCounts(db, memberId, data.id, data.slug) });
  });
  api.get('/agents/:id/tasks', (c) => c.json(agentTaskPage(db, actor(c).memberId, c.req.param('id'), c.req.query('kind') === 'taken', pageOffset(c))));
  api.get('/agents/:id/activity', (c) => c.json(agentActivityPage(db, actor(c).memberId, c.req.param('id'), pageOffset(c))));
  api.post('/agents', async (c) => c.json(saveAgent(db, actor(c), await body(c))));
  api.get('/board', (c) => c.json(boardView(db, actor(c).memberId)));
  api.post('/agents/:id/orchestrator', async (c) => {
    const b = await body<{ orchestrator?: boolean }>(c);
    if (typeof b.orchestrator !== 'boolean') throw new DomainError('invalid', 'orchestrator must be a boolean');
    return c.json(setAgentOrchestrator(db, actor(c), c.req.param('id'), b.orchestrator));
  });
  api.get('/settings/stale', (c) => c.json(getThresholds(db, actor(c).memberId)));
  api.post('/settings/stale', async (c) => {
    const b = await body<{ unclaimed_hours?: number; untouched_days?: number }>(c);
    return c.json(setThresholds(db, actor(c), b));
  });
  api.post('/agents/:id/archive', (c) => c.json(setAgentArchived(db, actor(c), c.req.param('id'), true)));
  api.post('/agents/:id/restore', (c) => c.json(setAgentArchived(db, actor(c), c.req.param('id'), false)));
  api.delete('/agents/:id', (c) => c.json(deleteAgent(db, actor(c), c.req.param('id'))));
  api.post('/tasks/:id/claim', async (c) => c.json(claimTask(db, actor(c), { id: c.req.param('id'), role: (await body<{ role?: string }>(c).catch(() => ({}) as { role?: string })).role })));
  // Marks read only up to the last comment the owner saw (`up_to`, null when none was shown), so a
  // comment that arrived while the page was open stays unread (#446).
  api.post('/tasks/:id/read', async (c) => {
    const b = await body<{ up_to?: unknown }>(c).catch(() => ({}) as { up_to?: unknown });
    if (!b || typeof b !== 'object' || !('up_to' in b)) throw new DomainError('invalid', 'up_to is required: the id of the last comment shown, or null when the task has no comments');
    return c.json(markTaskRead(db, actor(c), c.req.param('id'), b.up_to as string | null));
  });
  api.post('/tasks/:id/comment', async (c) => c.json(commentTask(db, actor(c), { id: c.req.param('id'), body: String((await body<{ body?: string }>(c)).body ?? '') })));
  const reviewTitle = (memberId: string, type: string, id: string) => reviewTargetTitle(db, memberId, type, id);
  api.get('/reviews/counts', (c) => c.json(reviewCounts(db, actor(c).memberId)));
  api.get('/reviews/:id', (c) => {
    const memberId = actor(c).memberId;
    const review = withAgentNames(db, memberId, getReviewComment(db, memberId, c.req.param('id')));
    return c.json({ ...review, target_title: reviewTitle(memberId, review.target_type, review.target_id) });
  });
  api.get('/reviews', (c) => {
    const q = c.req.query();
    const status = q.status === 'all' ? 'all' : q.status ? (q.status.split(',') as ReviewStatus[]) : undefined;
    const limit = q.limit ? Number(q.limit) : undefined;
    const offset = q.offset ? Number(q.offset) : undefined;
    const version_id = q.version_id ? Number(q.version_id) : undefined;
    const version = q.version ? Number(q.version) : undefined;
    const memberId = actor(c).memberId;
    const page = listReviewComments(db, memberId, {
      status,
      target_type: q.target_type,
      target_id: q.target_id,
      field: q.field,
      version_id: Number.isFinite(version_id) ? version_id : undefined,
      version: Number.isFinite(version) ? version : undefined,
      include_resolved: q.include_resolved === '1',
      limit: Number.isFinite(limit) ? limit : undefined,
      offset: Number.isFinite(offset) ? offset : undefined,
    });
    const comments = page.comments.map((review) => withAgentNames(db, memberId, review));
    if (q.target_id) return c.json({ ...page, comments });
    const titles = new Map<string, string | null>();
    return c.json({ ...page, comments: comments.map((review) => {
      const key = review.target_type + ':' + review.target_id;
      if (!titles.has(key)) titles.set(key, reviewTitle(memberId, review.target_type, review.target_id));
      return { ...review, target_title: titles.get(key) ?? null };
    }) });
  });
  api.post('/reviews', async (c) => c.json(createReviewComment(db, actor(c), await body(c))));
  api.post('/reviews/:id/reply', async (c) => {
    const b = await body<{ body?: string; status?: ReviewStatus; rev?: number; expected_status?: ReviewStatus }>(c);
    return c.json(replyReviewComment(db, actor(c), { id: c.req.param('id'), body: String(b.body ?? ''), status: b.status, rev: b.rev, expected_status: b.expected_status }));
  });
  api.post('/reviews/:id/status', async (c) => {
    const b = await body<{ status?: ReviewStatus; rev?: number; expected_status?: ReviewStatus }>(c);
    return c.json(setReviewCommentStatus(db, actor(c), { id: c.req.param('id'), status: b.status as ReviewStatus, rev: b.rev, expected_status: b.expected_status }));
  });
  api.get('/roles/:id/setup-notes-history', (c) => c.json({ history: listSetupNotesHistory(db, actor(c).memberId, c.req.param('id')), starts_at_upgrade: true }));
  api.post('/archive', async (c) => {
    const b = await body<{ type: ArchivableType; id: string; restore?: boolean }>(c);
    // A rules set is archived only through MCP; the dashboard can bring any archived rules set back (the Rules page
    // offers it for the short version, #565). Archiving one from the dashboard stays refused.
    const restoresRules = b.type === 'rules' && b.restore === true;
    if (!ARCHIVABLE.includes(b.type) && !restoresRules) throw new DomainError('invalid', 'unknown type');
    return c.json(setArchived(db, actor(c), b.type, String(b.id), !b.restore));
  });
  api.post('/purge', async (c) => {
    const b = await body<{ type: ArchivableType; id: string }>(c);
    if (!ARCHIVABLE.includes(b.type)) throw new DomainError('invalid', 'unknown type');
    return c.json(purge(db, actor(c), b.type, String(b.id)));
  });

  // ---------- GitHub issues mirror ----------
  const { github, webhooks } = deps;
  api.get('/github', (c) => c.json(github.status(actor(c).memberId)));
  api.post('/github/token', async (c) => c.json(await github.connect(actor(c), String((await body<{ token?: string }>(c)).token ?? ''))));
  api.delete('/github', (c) => {
    github.disconnect(actor(c));
    return c.json({ ok: true });
  });
  api.get('/github/available', async (c) => c.json({ repos: await github.availableRepos(actor(c).memberId) }));
  api.post('/github/repos', async (c) => {
    const b = await body<{ full_name?: string; project?: string | null; default_role?: string | null; assigners?: string[] }>(c);
    const opts: { project?: string | null; default_role?: string | null; assigners?: string[] } = { default_role: b.default_role, assigners: b.assigners };
    if (Object.prototype.hasOwnProperty.call(b, 'project')) opts.project = b.project || null;
    const id = github.addRepo(actor(c), String(b.full_name ?? ''), opts);
    return c.json({ id, status: github.status(actor(c).memberId) });
  });
  api.post('/github/repos/:id', async (c) => {
    const b = await body<{ project?: string | null; default_role?: string | null; assigners?: string[] }>(c);
    github.updateRepo(actor(c), Number(c.req.param('id')), b);
    return c.json({ ok: true, status: github.status(actor(c).memberId) });
  });
  api.delete('/github/repos/:id', (c) => {
    github.removeRepo(actor(c), Number(c.req.param('id')));
    return c.json({ ok: true });
  });
  api.post('/github/sync', async (c) => {
    const owner = actor(c);
    const result = await github.sync(owner.memberId);
    tx(db, () => recordEvent(db, owner, 'github', null, 'github.sync_requested', 'Owner requested GitHub sync', {
      after: { ok: result.ok, issues: result.issues },
    }));
    return c.json(result);
  });
  api.post('/issues/:id/role', async (c) => {
    github.setIssueRole(actor(c), c.req.param('id'), (await body<{ role?: string | null }>(c)).role || null);
    return c.json({ ok: true });
  });

  // ---------- webhooks ----------
  api.get('/webhooks', (c) => c.json({ webhooks: webhooks.list(actor(c).memberId) }));
  api.get('/events', (c) => c.json({ events: EVENT_NAMES, delivery: ['webhook', 'poll', 'push'], readers: webhooks.events?.readers(actor(c).memberId) ?? [] }));
  api.post('/webhooks', async (c) => c.json(webhooks.save(actor(c), await body(c))));
  api.delete('/webhooks/:id', (c) => {
    webhooks.remove(actor(c), c.req.param('id'));
    return c.json({ ok: true });
  });
  api.get('/webhooks/:id/secret', (c) => c.json({ signing_secret: webhooks.signingSecret(actor(c).memberId, c.req.param('id')) }));
  api.post('/webhooks/:id/test', (c) => c.json({ delivery_id: webhooks.test(actor(c), c.req.param('id')) }));
  api.get('/webhooks/:id/deliveries', (c) => c.json({ deliveries: webhooks.deliveries(actor(c).memberId, c.req.param('id'), Number(c.req.query('limit') ?? 50)) }));

  // ---------- backups, export, import ----------
  api.get('/backups', (c) => c.json({ backups: listBackups(config), interval_hours: config.backupIntervalHours, keep: config.backupKeep, safety_keep_per_kind: SAFETY_BACKUPS_PER_KIND }));
  api.post('/backups', async (c) => {
    const file = await createBackup(db, config, 'manual', actor(c));
    pruneBackups(config);
    return c.json({ name: file.split('/').pop() });
  });
  api.get('/backups/:name/download', (c) => {
    let p: string;
    try {
      p = backupPath(config, c.req.param('name'));
    } catch (e) {
      throw new DomainError('not_found', (e as Error).message);
    }
    c.header('content-type', 'application/vnd.sqlite3');
    c.header('content-disposition', `attachment; filename="${c.req.param('name')}"`);
    const data = fs.readFileSync(p);
    tx(db, () => recordEvent(db, actor(c), 'backup', null, 'backup.downloaded', 'Backup downloaded', { after: { bytes: data.byteLength } }));
    return c.body(data);
  });
  api.get('/export', (c) => {
    const { zip } = buildExport(db, actor(c).memberId);
    tx(db, () => recordEvent(db, actor(c), 'backup', null, 'workspace.exported', 'Workspace exported', { after: { bytes: zip.byteLength } }));
    const name = `workspace-export-${new Date().toISOString().slice(0, 10)}.zip`;
    c.header('content-type', 'application/zip');
    c.header('content-disposition', `attachment; filename="${name}"`);
    return c.body(zip as Uint8Array<ArrayBuffer>);
  });
  api.get('/import', (c) => c.json({ empty: isWorkspaceEmpty(db, actor(c).memberId) }));
  api.post('/import', async (c) => {
    const buf = new Uint8Array(await c.req.arrayBuffer());
    if (!isWorkspaceEmpty(db, actor(c).memberId)) throw new DomainError('conflict', 'Import only goes into an empty workspace.');
    await createBackup(db, config, 'pre-import', actor(c));
    const result = tx(db, () => {
      const imported = importExport(db, actor(c).memberId, buf);
      recordEvent(db, actor(c), 'backup', null, 'workspace.imported', 'Workspace imported', { before: { empty: true }, after: { counts: imported.counts } });
      return imported;
    });
    return c.json(result);
  });

  return api;
}
