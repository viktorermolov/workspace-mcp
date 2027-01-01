import { recordSignal } from '../domain/tracking.ts';
import type { Config } from '../config.ts';
import { all, get, now, run, tx, type DB } from '../db/db.ts';
import { agentMayTake } from '../domain/access.ts';
import { DomainError, newId, onEvent, parseEvent, recordEvent, type Actor, type EventRecord } from '../domain/core.ts';
import { requireRole } from '../domain/entities.ts';
import { decryptSecret, encryptSecret, hmacSha256Hex, randomToken } from '../util/crypto.ts';
import { errMessage, log } from '../util/log.ts';
import { postJson, validateWebhookUrl, type PostResult } from './transport.ts';
import { deliveryHeaders, errorKind, EVENT_BACKOFF_MS, EVENT_MAX_ATTEMPTS, eventData, formatCursor, NON_RETRYABLE_STATUSES, signingSecrets, subscriptionLive, subscriptionOf, type SubscriptionRow } from './events-delivery.ts';
import type { EventSubscriptions } from './events.ts';

/**
 * Wake-up webhooks per role or per agent (#464). A request carries only a signal (event ids and types,
 * the role or agent it targets, time); the agent fetches the content through MCP. Deliveries are queued
 * in the same transaction as the change, coalesced for a short window, signed, retried with backoff and logged.
 */
export const WEBHOOK_EVENTS = ['task.assigned', 'task.updated', 'task.commented', 'task.unblocked', 'role.updated', 'review.commented'] as const;
export type WebhookEvent = (typeof WEBHOOK_EVENTS)[number];

export const COALESCE_MS = 10_000;
export const TIMEOUT_MS = 10_000;
/** Delay before attempt n+1 (attempt 1 is the first try). */
export const BACKOFF_MS = [30_000, 120_000, 600_000, 1_800_000, 7_200_000];
export const MAX_ATTEMPTS = BACKOFF_MS.length + 1;
/** Webhooks a workspace may have before MCP refuses to create another (the owner's dashboard is not capped). */
export const MAX_MCP_WEBHOOKS = 50;
/** Webhooks targeting one agent that the agent itself may have before self-service creation is refused (#464). */
export const MAX_SELF_WEBHOOKS = 2;
/** The refusal when an agent reaches for a webhook that does not target itself. */
export const SELF_ONLY = 'an agent can manage only webhooks that target itself';

export interface WebhookRow {
  id: string;
  member_id: string;
  role_id: string | null;
  agent_id: string | null;
  url: string;
  auth_enc: string | null;
  signing_secret_enc: string;
  events: string;
  enabled: number;
  created_at: string;
  updated_at: string;
}

type Sender = (url: string, headers: Record<string, string>, body: string) => Promise<PostResult>;

/**
 * One reason to wake. `roleId` is the role it concerns (role webhooks match it, agent webhooks match an
 * agent holding it). `creatorAgent` is the slug of a task's creator, for a notice to that creator;
 * `creatorConnection` is the platform the creator wrote from, which bounds the role fallback of a notice.
 */
type Target = { roleId: string | null; type: WebhookEvent; notice?: boolean; creatorAgent?: string | null; creatorConnection?: string | null; alsoTask?: boolean };

/** Maps a log event to the roles it should wake, or an empty list. */
function classify(db: DB, e: EventRecord): Target[] {
  const d = e.data as { role_id?: string | null; target_type?: string; responsible_role_id?: string | null; creator?: { role_id?: string | null; agent?: string | null; connection?: string | null } };
  switch (e.action) {
    case 'review.commented': {
      if (d.target_type === 'rules') {
        const roles = all<{ id: string }>(db, "SELECT id FROM role WHERE member_id = ? AND archived_at IS NULL AND edit_any = 1", e.member_id);
        const out: Target[] = roles.map((r) => ({ roleId: r.id, type: 'review.commented' as const }));
        // The working rules are the orchestrator's to answer (decision 0014): its agent webhooks hear the comment.
        const orch = get<{ slug: string }>(db, 'SELECT slug FROM agent WHERE member_id = ? AND orchestrator = 1 AND archived_at IS NULL', e.member_id);
        // Not when the orchestrator wrote the comment itself: it already knows.
        if (orch && !(e.actor_kind === 'agent' && e.agent === orch.slug)) out.push({ roleId: null, type: 'review.commented', notice: true, creatorAgent: orch.slug });
        return out;
      }
      return d.responsible_role_id ? [{ roleId: d.responsible_role_id, type: 'review.commented' }] : [];
    }
    // A task without a work type (role) still wakes the agent it is addressed to: the target carries no
    // role, so role webhooks skip it and only the addressee's agent webhooks match.
    case 'task.assigned':
    case 'task.unblocked':
      return [{ roleId: d.role_id ?? null, type: e.action }];
    case 'task.commented': {
      const out: Target[] = [{ roleId: d.role_id ?? null, type: 'task.commented' }];
      // On an active task, wake only the named creator as well as the normal recipient, with no role broadcast.
      const creatorAgent = (e.data as { creator_agent?: unknown }).creator_agent;
      if (typeof creatorAgent === 'string' && creatorAgent) {
        out.push({ roleId: null, type: 'task.commented', notice: true, creatorAgent });
      }
      // A comment on a closed task also wakes the creator's role (#183). The creator is recorded only when
      // someone else wrote the comment, so it is woken even when the writer has the same role.
      const creatorRole = d.creator?.role_id;
      if (creatorRole) {
        const same = out.find((o) => o.roleId === creatorRole);
        if (same) {
          // One entry serves the role webhook; agent webhooks still owe the task's own wake (alsoTask).
          same.notice = true;
          same.creatorAgent = d.creator?.agent ?? null;
          same.creatorConnection = d.creator?.connection ?? null;
          same.alsoTask = true;
        } else out.push({ roleId: creatorRole, type: 'task.commented', notice: true, creatorAgent: d.creator?.agent ?? null, creatorConnection: d.creator?.connection ?? null });
      } else if (d.creator?.agent) {
        out.push({ roleId: null, type: 'task.commented', notice: true, creatorAgent: d.creator.agent });
      }
      return out;
    }
    case 'task.closed':
      // The creator's notice that its task was closed (#183), sent with the existing task.updated type so
      // subscriptions made before it keep working. It is written only when someone else closed the task.
      return d.creator?.role_id || d.creator?.agent
        ? [{ roleId: d.creator.role_id ?? null, type: 'task.updated', notice: true, creatorAgent: d.creator.agent ?? null, creatorConnection: d.creator.connection ?? null }]
        : [];
    case 'task.updated':
    case 'task.claimed': {
      const t = get<{ role_id: string | null }>(db, 'SELECT role_id FROM task WHERE id = ?', e.entity_id);
      if (!t) return [];
      const out: Target[] = [{ roleId: t.role_id, type: 'task.updated' }];
      // Somebody else handed back or reclosed the task: its named creator hears it (agent webhooks
      // only, no role broadcast). A hook that is also the task's own target gets the type once.
      const creatorAgent = (e.data as { creator_agent?: unknown }).creator_agent;
      if (e.action === 'task.updated' && typeof creatorAgent === 'string' && creatorAgent) {
        out.push({ roleId: null, type: 'task.updated', notice: true, creatorAgent });
      }
      return out;
    }
    case 'role.updated':
    case 'role.instruction_updated':
      return e.entity_id ? [{ roleId: e.entity_id, type: 'role.updated' }] : [];
    default:
      return [];
  }
}

type AgentHook = WebhookRow & { agent_slug: string; agent_client: string | null };

/**
 * Enabled webhooks of active agents on a live platform (neither revoked nor merged into another): of one
 * agent, or of every agent that may act as an active role now (granted, confirmed for its platform and,
 * for an exclusive role, its bound agent: the rule writes use).
 */
function agentHooks(db: DB, memberId: string, by: { agentId: string } | { roleId: string }, virtual?: { agentId: string; events: string[] }): AgentHook[] {
  // A virtual hook stands for a reader that has no webhook (poll and push of MCP Events, #544): the same agent, platform and role rules, one pseudo row.
  const base = virtual
    ? `SELECT 'virtual' AS id, a.member_id AS member_id, NULL AS role_id, a.id AS agent_id, '' AS url, NULL AS auth_enc, '' AS signing_secret_enc, ? AS events, 1 AS enabled,
        a.created_at AS created_at, a.updated_at AS updated_at, a.slug AS agent_slug, a.client_id AS agent_client FROM agent a
        JOIN connection c ON c.client_id = a.client_id AND c.revoked_at IS NULL AND c.merged_into_client_id IS NULL
        WHERE a.member_id = ? AND a.archived_at IS NULL AND a.id = ?`
    : `SELECT w.*, a.slug AS agent_slug, a.client_id AS agent_client FROM webhook w JOIN agent a ON a.id = w.agent_id
        JOIN connection c ON c.client_id = a.client_id AND c.revoked_at IS NULL AND c.merged_into_client_id IS NULL
        WHERE w.member_id = ? AND w.enabled = 1 AND a.archived_at IS NULL`;
  const head: unknown[] = virtual ? [JSON.stringify(virtual.events), memberId, virtual.agentId] : [memberId];
  if ('agentId' in by) return all<AgentHook>(db, `${base} AND a.id = ?`, ...head, by.agentId);
  return all<AgentHook>(
    db,
    `${base} AND EXISTS (SELECT 1 FROM agent_role ar JOIN role r ON r.id = ar.role_id WHERE ar.agent_id = a.id AND ar.role_id = ? AND r.archived_at IS NULL)`,
    ...head,
    by.roleId,
  ).filter((h) => agentMayTake(db, h.agent_id!, by.roleId));
}

/**
 * The agent made this change itself: it named itself, or it named no agent and wrote from its own
 * platform under one of its roles (the role webhook's rule, narrowed to the agent's platform).
 */
function selfChange(db: DB, e: EventRecord, h: AgentHook): boolean {
  if (e.actor_kind !== 'agent') return false;
  if (e.agent) return e.agent === h.agent_slug;
  if (!e.claimed_role || !e.connection_id || e.connection_id !== h.agent_client) return false;
  return !!get(db, 'SELECT 1 FROM agent_role ar JOIN role r ON r.id = ar.role_id WHERE ar.agent_id = ? AND (r.slug = ? OR r.id = ?)', h.agent_id, e.claimed_role, e.claimed_role);
}

export function wantedAgentTypes(db: DB, e: EventRecord, classified: Target[], hooksFor: (by: { agentId: string } | { roleId: string }) => AgentHook[]): Map<string, { hook: AgentHook; types: Set<WebhookEvent> }> {
  const wanted = new Map<string, { hook: AgentHook; types: Set<WebhookEvent> }>();
  const add = (hooks: AgentHook[], type: WebhookEvent, notice: boolean) => {
    for (const h of hooks) {
      if (!notice && selfChange(db, e, h)) continue;
      if (!(JSON.parse(h.events) as string[]).includes(type)) continue;
      const w = wanted.get(h.id) ?? { hook: h, types: new Set<WebhookEvent>() };
      w.types.add(type);
      wanted.set(h.id, w);
    }
  };
  const task = e.entity_type === 'task' && e.entity_id
    ? get<{ agent_id: string | null }>(db, 'SELECT agent_id FROM task WHERE id = ?', e.entity_id)
    : undefined;
  for (const c of classified) {
    if (c.notice) {
      const creator = c.creatorAgent ? get<{ id: string }>(db, 'SELECT id FROM agent WHERE member_id = ? AND slug = ?', e.member_id, c.creatorAgent) : undefined;
      if (creator) add(hooksFor({ agentId: creator.id }), c.type, true);
      // With no named creator, the notice goes to the creator role's holders on the platform the creator
      // wrote from (a holder on another platform was not the creator), but not to the agent that wrote
      // the change: that one already knows. A creator with no recorded platform reaches no one.
      else if (c.roleId) {
        add(hooksFor({ roleId: c.roleId }).filter((h) => !!h.agent_client && h.agent_client === c.creatorConnection), c.type, false);
      }
      // A creator notice that shares the task's role also stands for the task's own wake: the
      // addressee or the role's holders hear about it too, as they would without a creator.
      if (!c.alsoTask) continue;
    }
    const recordedAssignee = e.action === 'task.commented' || e.action === 'task.updated' ? (e.data as { assignee_agent?: unknown }).assignee_agent : undefined;
    if (typeof recordedAssignee === 'string' && recordedAssignee) {
      const assignee = get<{ id: string }>(db, 'SELECT id FROM agent WHERE member_id = ? AND slug = ?', e.member_id, recordedAssignee);
      if (assignee) add(hooksFor({ agentId: assignee.id }), c.type, false);
    } else if (task?.agent_id) add(hooksFor({ agentId: task.agent_id }), c.type, false);
    else if (c.roleId) add(hooksFor({ roleId: c.roleId }), c.type, false);
  }
  // Re-addressing a task writes its own task.assigned (decision 0014), which reaches the new addressee.
  // The agent it was taken from hears that the task changed.
  if (e.action === 'task.updated') {
    const changes = (e.data as { changes?: Record<string, { from?: unknown; to?: unknown }> }).changes ?? {};
    const moved = changes.agent_id;
    if (moved && typeof moved.to === 'string') {
      const hooks = hooksFor({ agentId: moved.to });
      // The new addressee hears that it has the task, not also that the task changed.
      // Only when it subscribed to task.assigned: otherwise task.updated is the only wake it has.
      for (const h of hooks) if ((JSON.parse(h.events) as string[]).includes('task.assigned')) wanted.get(h.id)?.types.delete('task.updated');
    }
    if (moved && typeof moved.from === 'string') add(hooksFor({ agentId: moved.from }), 'task.updated', false);
  }
  return wanted;
}

/**
 * The event types of this log entry that an agent would be woken with (poll and push of MCP Events, #544, ask the same
 * question for entries that are already in the log): the rules of its agent webhooks, with a virtual webhook subscribed to \`names\`.
 */
export function matchEventTypes(db: DB, e: EventRecord, agentId: string, names: WebhookEvent[]): WebhookEvent[] {
  const wanted = wantedAgentTypes(db, e, classify(db, e), (by) => agentHooks(db, e.member_id, by, { agentId, events: names }));
  return [...(wanted.get('virtual')?.types ?? [])];
}

export class WebhookDispatcher {
  private db: DB;
  private config: Config;
  private timer: NodeJS.Timeout | undefined;
  private inflight = new Set<Promise<void>>();
  private busy = false;
  /** Deliveries whose request is in flight; new events never join them. */
  private sending = new Set<string>();
  send: Sender;
  /** Sends to the address of an MCP Events subscription: always a public one, whatever the server allows the owner to configure (#544). */
  sendEvent: Sender;
  /** MCP Events (#544), set by the service. */
  events?: EventSubscriptions;
  private lastSweep = 0;

  constructor(db: DB, config: Config, opts: { fetchImpl?: typeof fetch; send?: Sender } = {}) {
    this.db = db;
    this.config = config;
    this.send = opts.send ?? ((url, headers, body) => postJson(url, headers, body, { timeoutMs: TIMEOUT_MS, allowPrivate: config.webhookAllowPrivate }));
    this.sendEvent = opts.send ?? ((url, headers, body) => postJson(url, headers, body, { timeoutMs: TIMEOUT_MS, allowPrivate: false }));
  }

  /** Registers the log hook that enqueues deliveries inside the change's transaction. */
  attach(): void {
    onEvent((db, e) => this.enqueue(db, e));
  }

  private enqueue(db: DB, e: EventRecord): void {
    const classified = classify(db, e);
    for (const c of classified) {
      if (!c.roleId) continue;
      const role = get<{ slug: string }>(db, 'SELECT slug FROM role WHERE id = ?', c.roleId);
      // Changes made by the same role do not wake it. A notice to a task's creator already leaves out the creator's own changes.
      if (!c.notice && role && e.claimed_role && (e.claimed_role === role.slug || e.claimed_role === c.roleId)) continue;
      for (const h of all<WebhookRow>(db, 'SELECT * FROM webhook WHERE role_id = ? AND enabled = 1', c.roleId)) {
        if ((JSON.parse(h.events) as string[]).includes(c.type)) this.queue(db, h, { id: e.id, type: c.type, at: e.at });
      }
    }
    this.enqueueAgents(db, e, classified);
  }

  /**
   * Agent webhooks (#464). A task addressed to an agent (for_agent) wakes that agent only; any other
   * event wakes every agent holding the role it concerns, as the agent's roles stand now. A notice to a
   * task's creator wakes the creating agent when it is known, otherwise the creator role's holders on the
   * creator's platform. A change the agent made itself does not wake it. Agents of a revoked or merged platform
   * and archived agents are never woken.
   */
  private enqueueAgents(db: DB, e: EventRecord, classified: Target[]): void {
    const wanted = wantedAgentTypes(db, e, classified, (by) => agentHooks(db, e.member_id, by));
    for (const { hook, types } of wanted.values()) {
      for (const type of types) this.queue(db, hook, { id: e.id, type, at: e.at });
    }
  }

  /** Adds one signal to the webhook's next delivery, or starts a delivery. */
  queue(db: DB, h: WebhookRow, signal: { id: number; type: string; at: string }): void {
    // An MCP Events subscription (#544) gets one request per event, at once, and only while it is live.
    const sub = subscriptionOf(db, h.id);
    if (sub) {
      if (!subscriptionLive(db, sub)) return;
      run(
        db,
        "INSERT INTO webhook_delivery (id, webhook_id, member_id, status, events, attempts, next_attempt_at, created_at) VALUES (?,?,?,'pending',?,0,?,?)",
        newId('dlv'),
        h.id,
        h.member_id,
        // The id of the occurrence is made once and kept across retries: it is the eventId and the webhook-id.
        JSON.stringify([{ ...signal, eid: `evt_${signal.id}_${randomToken(9).replace(/[^A-Za-z0-9]/g, 'x')}` }]),
        now(),
        now(),
      );
      return;
    }
    // Coalesce only into a delivery that is not on the wire: appending to one being sent would
    // mark events as delivered that the receiver never got.
    const pending = get<{ id: string; events: string }>(
      db,
      "SELECT id, events FROM webhook_delivery WHERE webhook_id = ? AND status = 'pending' AND attempts = 0 ORDER BY created_at DESC LIMIT 1",
      h.id,
    );
    const evs = pending && !this.sending.has(pending.id) ? (JSON.parse(pending.events) as unknown[]) : null;
    if (pending && evs && evs.length < 100) {
      evs.push(signal);
      run(db, 'UPDATE webhook_delivery SET events = ? WHERE id = ?', JSON.stringify(evs), pending.id);
    } else {
      run(
        db,
        "INSERT INTO webhook_delivery (id, webhook_id, member_id, status, events, attempts, next_attempt_at, created_at) VALUES (?,?,?,'pending',?,0,?,?)",
        newId('dlv'),
        h.id,
        h.member_id,
        JSON.stringify([signal]),
        new Date(Date.now() + COALESCE_MS).toISOString(),
        now(),
      );
    }
  }

  start(intervalMs = 2000): void {
    if (this.timer) return;
    this.timer = setInterval(() => void this.tick(), intervalMs);
    this.timer.unref();
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = undefined;
  }

  async drain(): Promise<void> {
    await Promise.allSettled([...this.inflight]);
  }

  /** Sends every due delivery once. Exposed for tests. */
  async tick(at = new Date()): Promise<number> {
    if (this.busy) return 0;
    this.busy = true;
    try {
      if (this.events && Date.now() - this.lastSweep > 60 * 60_000) {
        this.lastSweep = Date.now();
        this.events.sweep();
      }
      const due = all<{ id: string }>(this.db, "SELECT id FROM webhook_delivery WHERE status = 'pending' AND next_attempt_at <= ? ORDER BY next_attempt_at LIMIT 20", at.toISOString());
      await Promise.all(due.map((d) => this.track(this.deliver(d.id))));
      return due.length;
    } finally {
      this.busy = false;
    }
  }

  private track(p: Promise<void>): Promise<void> {
    this.inflight.add(p);
    return p.finally(() => this.inflight.delete(p));
  }

  private async deliver(deliveryId: string): Promise<void> {
    const d = get<{ id: string; webhook_id: string; member_id: string; events: string; attempts: number }>(this.db, "SELECT * FROM webhook_delivery WHERE id = ? AND status = 'pending'", deliveryId);
    if (!d) return;
    const h = get<WebhookRow>(this.db, 'SELECT * FROM webhook WHERE id = ?', d.webhook_id);
    if (!h || !h.enabled) {
      run(this.db, "UPDATE webhook_delivery SET status = 'failed', last_error = ? WHERE id = ?", 'subscription disabled', d.id);
      return;
    }
    const sub = subscriptionOf(this.db, h.id);
    if (sub) return this.deliverEvent(d, h, sub);
    const events = JSON.parse(d.events) as { id: number; type: string; at: string }[];
    const last = events[events.length - 1]!;
    const role = h.role_id ? get<{ slug: string }>(this.db, 'SELECT slug FROM role WHERE id = ?', h.role_id) : undefined;
    const agent = h.agent_id ? get<{ slug: string }>(this.db, 'SELECT slug FROM agent WHERE id = ?', h.agent_id) : undefined;
    const payload = {
      delivery_id: d.id,
      type: last.type,
      event_id: last.id,
      role_id: h.role_id,
      role: role?.slug ?? null,
      agent_id: h.agent_id,
      agent: agent?.slug ?? null,
      at: last.at,
      events: events.map((e) => ({ id: e.id, type: e.type, at: e.at })),
      sent_at: now(),
    };
    const bodyText = JSON.stringify(payload);
    const ts = Math.floor(Date.now() / 1000).toString();
    const secret = decryptSecret(this.config.encryptionKey, h.signing_secret_enc);
    const headers: Record<string, string> = {
      'x-workspace-delivery': d.id,
      'x-workspace-event': last.type,
      'x-workspace-timestamp': ts,
      'x-workspace-signature': `sha256=${hmacSha256Hex(secret, `${ts}.${bodyText}`)}`,
    };
    if (h.auth_enc) headers.authorization = decryptSecret(this.config.encryptionKey, h.auth_enc);
    const attempt = d.attempts + 1;
    let status: number | null = null;
    let error: string | null = null;
    this.sending.add(d.id);
    try {
      const r = await this.send(h.url, headers, bodyText);
      status = r.status;
      if (r.status < 200 || r.status >= 300) error = `HTTP ${r.status}${r.snippet ? `: ${r.snippet.replace(/\s+/g, ' ').slice(0, 120)}` : ''}`;
    } catch (e) {
      error = errMessage(e).slice(0, 300);
    } finally {
      this.sending.delete(d.id);
    }
    this.settle(d, h, attempt, status, error, { max: MAX_ATTEMPTS, backoff: BACKOFF_MS });
  }

  /** Records the outcome of an attempt: delivered, scheduled for another try, or given up. */
  private settle(
    d: { id: string; webhook_id: string; member_id: string; attempts: number; events: string },
    h: WebhookRow,
    attempt: number,
    status: number | null,
    error: string | null,
    schedule: { max: number; backoff: number[]; final?: boolean },
  ): void {
    if (!error) {
      tx(this.db, () => {
        const result = run(this.db, "UPDATE webhook_delivery SET status = 'delivered', attempts = ?, last_status = ?, last_error = NULL, delivered_at = ? WHERE id = ?", attempt, status, now(), d.id);
        if (result.changes) {
          this.auditDelivery(d, 'delivered', attempt, status);
          this.traceDelivery(d, h, 'delivered');
        }
      });
      log.info('webhook delivered', { delivery: d.id, webhook: h.id, attempt });
      return;
    }
    const permanent = schedule.final || attempt >= schedule.max;
    const next = permanent ? now() : new Date(Date.now() + schedule.backoff[attempt - 1]!).toISOString();
    tx(this.db, () => {
      const outcome = permanent ? 'failed' : 'pending';
      const result = run(
        this.db,
        'UPDATE webhook_delivery SET status = ?, attempts = ?, last_status = ?, last_error = ?, next_attempt_at = ? WHERE id = ?',
        outcome, attempt, status, error, next, d.id,
      );
      if (result.changes) {
        this.auditDelivery(d, outcome, attempt, status);
        this.traceDelivery(d, h, 'failed');
      }
    });
    log.warn('webhook delivery failed', { delivery: d.id, webhook: h.id, attempt, final: permanent, status });
  }

  /**
   * One delivery of an MCP Events subscription (#544): one occurrence, signed with the Standard Webhooks scheme
   * (every attempt gets a new timestamp and signature, the id stays), with the retry schedule of the extension.
   */
  private async deliverEvent(d: { id: string; webhook_id: string; member_id: string; events: string; attempts: number }, h: WebhookRow, sub: SubscriptionRow): Promise<void> {
    if (sub.expires_at <= now()) {
      run(this.db, "UPDATE webhook_delivery SET status = 'failed', last_error = ? WHERE id = ?", 'subscription expired', d.id);
      return;
    }
    if (!subscriptionLive(this.db, sub)) {
      run(this.db, "UPDATE webhook_delivery SET status = 'failed', last_error = ? WHERE id = ?", 'subscription not active', d.id);
      return;
    }
    const sig = (JSON.parse(d.events) as { id: number; type: string; at: string; eid?: string }[])[0]!;
    const agent = get<{ slug: string }>(this.db, 'SELECT slug FROM agent WHERE id = ?', h.agent_id);
    if (!agent) {
      run(this.db, "UPDATE webhook_delivery SET status = 'failed', last_error = ? WHERE id = ?", 'agent gone', d.id);
      return;
    }
    const logged = sig.id > 0 ? get<Record<string, unknown>>(this.db, 'SELECT * FROM event WHERE id = ?', sig.id) : undefined;
    const body = JSON.stringify({
      eventId: sig.eid ?? `evt_${sig.id}`,
      name: sub.name,
      timestamp: sig.at,
      data: eventData(this.db, logged ? parseEvent(logged) : null, agent.slug),
      cursor: sig.id > 0 ? formatCursor(sig.id) : null,
    });
    const headers = deliveryHeaders(sub.sub_id, sig.eid ?? `evt_${sig.id}`, signingSecrets(this.config.encryptionKey, h.signing_secret_enc, sub), body);
    const attempt = d.attempts + 1;
    let status: number | null = null;
    let error: string | null = null;
    this.sending.add(d.id);
    try {
      const r = await this.sendEvent(h.url, headers, body);
      status = r.status;
      if (r.status < 200 || r.status >= 300) error = `HTTP ${r.status}`;
    } catch (e) {
      error = errMessage(e).slice(0, 300);
    } finally {
      this.sending.delete(d.id);
    }
    this.settle(d, h, attempt, status, error, { max: EVENT_MAX_ATTEMPTS, backoff: EVENT_BACKOFF_MS, final: status !== null && NON_RETRYABLE_STATUSES.includes(status) });
  }

  /**
   * Records, per event about a task in the delivery, that its signal reached (or failed to reach) the webhook's agent
   * or role, at the moment the outcome is known. Each event is judged on its own: an outcome that settles after the
   * task was reassigned, for an event of the earlier assignment, says nothing about the current one (see recordSignal).
   */
  private traceDelivery(d: { events: string }, h: WebhookRow, kind: 'delivered' | 'failed'): void {
    const ids = [...new Set((JSON.parse(d.events) as { id: number }[]).map((e) => e.id).filter((id) => id > 0))];
    if (!ids.length) return;
    const rows = all<{ id: number; entity_id: string }>(
      this.db,
      `SELECT e.id, e.entity_id FROM event e JOIN task t ON t.id = e.entity_id WHERE e.entity_type = 'task' AND e.id IN (${ids.map(() => '?').join(',')})`,
      ...ids,
    );
    const channel = subscriptionOf(this.db, h.id) ? 'events_webhook' : 'webhook';
    const at = now();
    for (const r of rows) recordSignal(this.db, r.entity_id, r.id, h.agent_id ?? '', kind, channel, at);
  }

  private auditDelivery(d: { id: string; webhook_id: string; member_id: string; attempts: number }, status: 'pending' | 'failed' | 'delivered', attempt: number, httpStatus: number | null) {
    // The delivery id points to the durable delivery row. Do not retain endpoint URLs,
    // response bodies, error snippets, headers or payloads in the workspace audit log.
    recordEvent(this.db, { kind: 'system', memberId: d.member_id }, 'webhook_delivery', d.id, 'webhook.delivery_attempt', 'Webhook delivery status recorded', {
      webhook_id: d.webhook_id,
      before: { status: 'pending', attempts: d.attempts },
      after: { status, attempts: attempt, http_status: httpStatus },
    });
  }

  // ---------- management: the owner's web interface, and over MCP the owner or the orchestrator, or an agent for its own webhooks ----------

  /** Every webhook, or only those targeting one agent. */
  list(memberId: string, onlyAgentId?: string) {
    return (onlyAgentId
      ? all<WebhookRow>(this.db, 'SELECT * FROM webhook WHERE member_id = ? AND agent_id = ? ORDER BY created_at', memberId, onlyAgentId)
      : all<WebhookRow>(this.db, 'SELECT * FROM webhook WHERE member_id = ? ORDER BY created_at', memberId)
    ).map((h) => this.view(h));
  }

  private view(h: WebhookRow) {
    const role = h.role_id ? get<{ slug: string; name: string }>(this.db, 'SELECT slug, name FROM role WHERE id = ?', h.role_id) : undefined;
    const agent = h.agent_id ? get<{ slug: string; name: string; archived_at: string | null }>(this.db, 'SELECT slug, name, archived_at FROM agent WHERE id = ?', h.agent_id) : undefined;
    const stats = get<{ delivered: number; failed: number; pending: number; last_at: string | null }>(
      this.db,
      "SELECT sum(status='delivered') AS delivered, sum(status='failed') AS failed, sum(status='pending') AS pending, max(created_at) AS last_at FROM webhook_delivery WHERE webhook_id = ?",
      h.id,
    )!;
    const last = get<{ status: string; attempts: number; last_status: number | null; last_error: string | null; created_at: string; delivered_at: string | null }>(
      this.db,
      'SELECT status, attempts, last_status, last_error, created_at, delivered_at FROM webhook_delivery WHERE webhook_id = ? ORDER BY created_at DESC, rowid DESC LIMIT 1',
      h.id,
    );
    const sub = subscriptionOf(this.db, h.id);
    return {
      id: h.id,
      ...(sub
        ? { subscription: { name: sub.name, id: sub.sub_id, expires_at: sub.expires_at, expired: sub.expires_at <= now(), verified: !!sub.verified_at, refreshed_at: sub.refreshed_at } }
        : {}),
      target: h.agent_id ? ('agent' as const) : ('role' as const),
      role_id: h.role_id,
      role: role?.slug ?? null,
      role_name: role?.name ?? null,
      agent_id: h.agent_id,
      agent: agent?.slug ?? null,
      agent_name: agent?.name ?? null,
      ...(agent?.archived_at ? { agent_archived: true } : {}),
      url: h.url,
      has_authorization: !!h.auth_enc,
      events: JSON.parse(h.events) as string[],
      enabled: !!h.enabled,
      created_at: h.created_at,
      updated_at: h.updated_at,
      deliveries: { delivered: stats.delivered ?? 0, failed: stats.failed ?? 0, pending: stats.pending ?? 0, last_at: stats.last_at },
      last_delivery: last
        ? { status: last.status, attempts: last.attempts, http_status: last.last_status, error: last.last_error, created_at: last.created_at, delivered_at: last.delivered_at }
        : null,
    };
  }

  /** One webhook without its secrets, with its newest deliveries. With onlyAgentId, one targeting that agent. */
  getOne(memberId: string, id: string, deliveryLimit = 10, onlyAgentId?: string) {
    const h = get<WebhookRow>(this.db, 'SELECT * FROM webhook WHERE id = ? AND member_id = ?', id, memberId);
    if (!h) throw new DomainError('not_found', `webhook not found: ${id}`);
    if (onlyAgentId && h.agent_id !== onlyAgentId) throw new DomainError('forbidden', SELF_ONLY);
    return { ...this.view(h), recent_deliveries: this.deliveries(memberId, h.id, deliveryLimit) };
  }

  /** Webhooks in the workspace, or targeting one agent. */
  count(memberId: string, agentId?: string): number {
    // Subscriptions of MCP Events have limits of their own (#544) and do not use up the wake-up webhooks.
    const own = 'NOT EXISTS (SELECT 1 FROM event_subscription s WHERE s.webhook_id = webhook.id)';
    return agentId
      ? get<{ n: number }>(this.db, `SELECT count(*) AS n FROM webhook WHERE member_id = ? AND agent_id = ? AND ${own}`, memberId, agentId)!.n
      : get<{ n: number }>(this.db, `SELECT count(*) AS n FROM webhook WHERE member_id = ? AND ${own}`, memberId)!.n;
  }

  /** The target of a stored webhook, or undefined. */
  targetOf(memberId: string, id: string): { role_id: string | null; agent_id: string | null } | undefined {
    return get<{ role_id: string | null; agent_id: string | null }>(this.db, 'SELECT role_id, agent_id FROM webhook WHERE id = ? AND member_id = ?', id, memberId);
  }

  private auditConfig(h: WebhookRow) {
    return { exists: true, enabled: h.enabled === 1, role_id: h.role_id, ...(h.agent_id ? { agent_id: h.agent_id } : {}), authorization_configured: h.auth_enc !== null };
  }

  /** The agent a webhook is to target. An archived agent is refused, unless it is already the webhook's target (`current`). */
  private requireTargetAgent(memberId: string, ref: string, current?: string | null): string {
    const a = get<{ id: string; slug: string; archived_at: string | null }>(this.db, 'SELECT id, slug, archived_at FROM agent WHERE member_id = ? AND (id = ? OR slug = ?)', memberId, ref, ref);
    if (!a) throw new DomainError('not_found', `agent not found: ${ref}`);
    if (a.archived_at && a.id !== current) throw new DomainError('invalid', `agent "${a.slug}" is archived`);
    return a.id;
  }

  /**
   * Create or update. The target is a role (`role`) or one agent (`for_agent`), never both; giving
   * one on update replaces the other.
   */
  save(actor: Actor, input: { id?: string; role?: string; for_agent?: string; url?: string; authorization?: string | null; events?: string[]; enabled?: boolean }) {
    const memberId = actor.memberId;
    const events = input.events?.filter((e): e is WebhookEvent => (WEBHOOK_EVENTS as readonly string[]).includes(e));
    if (input.events && (!events || !events.length)) throw new DomainError('invalid', `Choose at least one event: ${WEBHOOK_EVENTS.join(', ')}`);
    if (input.url !== undefined) {
      if (input.url.length > 2000) throw new DomainError('invalid', 'URL too long');
      try {
        validateWebhookUrl(input.url, this.config.webhookAllowPrivate);
      } catch (e) {
        throw new DomainError('invalid', errMessage(e));
      }
    }
    if (input.authorization && input.authorization.length > 4000) throw new DomainError('invalid', 'Authorization value too long');
    if (input.authorization && /[\r\n]/.test(input.authorization)) throw new DomainError('invalid', 'Authorization value must be one line');
    const role = input.role?.trim() || undefined;
    const forAgent = input.for_agent?.trim() || undefined;
    if (role && forAgent) throw new DomainError('invalid', 'a webhook targets a role or an agent: pass role or for_agent, not both');
    return tx(this.db, () => {
      const t = now();
      if (!input.id) {
        if ((!role && !forAgent) || !input.url || !events) throw new DomainError('invalid', 'a target (role or for_agent), url and events are required');
        const roleId = role ? requireRole(this.db, memberId, role).id : null;
        const agentId = forAgent ? this.requireTargetAgent(memberId, forAgent) : null;
        const id = newId('whk');
        run(
          this.db,
          'INSERT INTO webhook (id, member_id, role_id, agent_id, url, auth_enc, signing_secret_enc, events, enabled, created_at, updated_at) VALUES (?,?,?,?,?,?,?,?,?,?,?)',
          id,
          memberId,
          roleId,
          agentId,
          input.url,
          input.authorization ? encryptSecret(this.config.encryptionKey, input.authorization) : null,
          encryptSecret(this.config.encryptionKey, randomToken(32)),
          JSON.stringify(events),
          input.enabled === false ? 0 : 1,
          t,
          t,
        );
        const saved = get<WebhookRow>(this.db, 'SELECT * FROM webhook WHERE id = ?', id)!;
        recordEvent(this.db, actor, 'webhook', id, 'webhook.created', 'Webhook created', {
          before: { exists: false }, after: this.auditConfig(saved),
        });
        return this.view(saved);
      }
      const h = get<WebhookRow>(this.db, 'SELECT * FROM webhook WHERE id = ? AND member_id = ?', input.id, memberId);
      if (!h) throw new DomainError('not_found', `webhook not found: ${input.id}`);
      // The client owns what an MCP Events subscription delivers and where: the owner can switch it off or delete it, not redirect it.
      if (subscriptionOf(this.db, h.id) && (role || forAgent || input.url !== undefined || input.events || input.authorization !== undefined)) {
        throw new DomainError('invalid', 'this is an MCP Events subscription, made by the client: you can enable or disable it, or delete it, but not change its target, address or events');
      }
      const roleId = role ? requireRole(this.db, memberId, role).id : forAgent ? null : h.role_id;
      const agentId = forAgent ? this.requireTargetAgent(memberId, forAgent, h.agent_id) : role ? null : h.agent_id;
      const auth = input.authorization === undefined ? h.auth_enc : input.authorization ? encryptSecret(this.config.encryptionKey, input.authorization) : null;
      run(
        this.db,
        'UPDATE webhook SET role_id = ?, agent_id = ?, url = ?, auth_enc = ?, events = ?, enabled = ?, updated_at = ? WHERE id = ?',
        roleId,
        agentId,
        input.url ?? h.url,
        auth,
        events ? JSON.stringify(events) : h.events,
        input.enabled === undefined ? h.enabled : input.enabled ? 1 : 0,
        t,
        h.id,
      );
      const cancelled = input.enabled === false
        ? Number(run(this.db, "UPDATE webhook_delivery SET status = 'failed', last_error = 'subscription disabled' WHERE webhook_id = ? AND status = 'pending'", h.id).changes)
        : 0;
      const saved = get<WebhookRow>(this.db, 'SELECT * FROM webhook WHERE id = ?', h.id)!;
      recordEvent(this.db, actor, 'webhook', h.id, 'webhook.updated', 'Webhook updated', {
        before: this.auditConfig(h), after: this.auditConfig(saved),
        destination_changed: h.url !== saved.url,
        authorization_written: input.authorization !== undefined,
        subscription_changed: h.events !== saved.events,
        target_changed: h.role_id !== saved.role_id || h.agent_id !== saved.agent_id,
        cancelled_deliveries: cancelled,
        irreversible: cancelled > 0 || input.authorization !== undefined,
      });
      return this.view(saved);
    });
  }

  remove(actor: Actor, id: string): { id: string; deleted: true } {
    return tx(this.db, () => {
      const h = get<WebhookRow>(this.db, 'SELECT * FROM webhook WHERE id = ? AND member_id = ?', id, actor.memberId);
      if (!h) throw new DomainError('not_found', `webhook not found: ${id}`);
      const deliveries = get<{ n: number }>(this.db, 'SELECT count(*) AS n FROM webhook_delivery WHERE webhook_id = ?', id)!.n;
      run(this.db, 'DELETE FROM webhook WHERE id = ?', id);
      recordEvent(this.db, actor, 'webhook', id, 'webhook.deleted', 'Webhook deleted', {
        before: this.auditConfig(h), after: { exists: false }, deleted_deliveries: deliveries, irreversible: true,
      });
      return { id, deleted: true as const };
    });
  }

  /** The signing secret is shown to the owner so the receiver can verify signatures. */
  signingSecret(memberId: string, id: string): string {
    const h = get<WebhookRow>(this.db, 'SELECT * FROM webhook WHERE id = ? AND member_id = ?', id, memberId);
    if (!h) throw new DomainError('not_found', `webhook not found: ${id}`);
    if (subscriptionOf(this.db, h.id)) throw new DomainError('invalid', 'the client chose the signing secret of an MCP Events subscription; it is not stored for display');
    return decryptSecret(this.config.encryptionKey, h.signing_secret_enc);
  }

  /** Queues an immediate test delivery. */
  test(actor: Actor, id: string, opts: { onePending?: boolean; onlyAgentId?: string } = {}): string {
    const did = tx(this.db, () => {
      const h = get<WebhookRow>(this.db, 'SELECT * FROM webhook WHERE id = ? AND member_id = ?', id, actor.memberId);
      if (!h) throw new DomainError('not_found', `webhook not found: ${id}`);
      if (opts.onlyAgentId && h.agent_id !== opts.onlyAgentId) throw new DomainError('forbidden', SELF_ONLY);
      // Over MCP: no test for a disabled webhook, and one pending test at a time, so an agent cannot
      // turn the service into a request generator. The owner's dashboard keeps its behaviour.
      if (opts.onePending && !h.enabled) throw new DomainError('invalid', 'the webhook is disabled; enable it before sending a test');
      if (opts.onePending && get(this.db, "SELECT 1 FROM webhook_delivery WHERE webhook_id = ? AND status = 'pending' AND events LIKE '%\"type\":\"test\"%'", h.id)) {
        throw new DomainError('invalid', 'a test delivery for this webhook is still pending; read its result with list_webhooks before sending another');
      }
      const deliveryId = newId('dlv');
      const at = now();
      run(
        this.db,
        "INSERT INTO webhook_delivery (id, webhook_id, member_id, status, events, attempts, next_attempt_at, created_at) VALUES (?,?,?,'pending',?,0,?,?)",
        deliveryId, h.id, actor.memberId, JSON.stringify([{ id: 0, type: 'test', at }]), at, at,
      );
      recordEvent(this.db, actor, 'webhook_delivery', deliveryId, 'webhook.test_queued', 'Webhook test queued', {
        webhook_id: h.id, after: { status: 'pending', attempts: 0 },
      });
      return deliveryId;
    });
    void this.tick();
    return did;
  }

  deliveries(memberId: string, webhookId: string, limit = 50) {
    return all(
      this.db,
      'SELECT id, status, events, attempts, last_status, last_error, next_attempt_at, created_at, delivered_at FROM webhook_delivery WHERE webhook_id = ? AND member_id = ? ORDER BY created_at DESC LIMIT ?',
      webhookId,
      memberId,
      Math.min(limit, 200),
    ).map((r) => ({ ...r, events: JSON.parse(String(r.events)) }));
  }
}
