import { recordSignal, touchAgentContact } from '../domain/tracking.ts';
import { randomBytes } from 'node:crypto';
import type { Config } from '../config.ts';
import { all, get, now, run, tx, type DB } from '../db/db.ts';
import { ownAgentOf } from '../domain/access.ts';
import { newId, parseEvent, recordEvent, type Actor, type EventRecord } from '../domain/core.ts';
import { decryptSecret, encryptSecret, safeEqual, sha256 } from '../util/crypto.ts';
import { RateLimiter } from '../util/ratelimit.ts';
import { errMessage } from '../util/log.ts';
import { matchEventTypes, type WebhookDispatcher, type WebhookEvent, type WebhookRow } from './dispatcher.ts';
import { deliveryHeaders, errorKind, eventData, EVENTS_EXTENSION_ID, formatCursor, parseCursor, type ErrorKind, type SubscriptionRow } from './events-delivery.ts';
import { validateWebhookUrl, type PostResult } from './transport.ts';

/**
 * The MCP Events extension (SEP-3415, `io.modelcontextprotocol/events`) with all three delivery modes (#544).
 *
 * Every mode answers one question: which entries of the workspace log would wake this agent for this event name?
 * The answer is the one the wake-up webhooks give (`matchEventTypes`), so the rules for roles, addressees, platforms
 * and an agent's own changes are written once. Cursors are positions in that log (`ev_<id>`), so events can be replayed.
 *
 * - poll: `events/poll` scans the log after the cursor.
 * - push: `events/stream` holds the request open and sends what the same scan finds, with heartbeats.
 * - webhook: a subscription is a webhook row that targets the calling agent and one event name, plus an
 *   `event_subscription` row with what the extension adds. The dispatcher queues, signs, retries and logs its deliveries,
 *   and the dashboard lists it with the other webhooks.
 */

export { EVENTS_EXTENSION_ID };
export type { SubscriptionRow };

/** JSON-RPC error codes of the extension. */
export const EVENT_ERRORS = {
  InvalidParams: -32602,
  NotFound: -32023,
  Forbidden: -32024,
  ResourceExhausted: -32025,
  Unsupported: -32026,
  CallbackEndpointError: -32027,
} as const;

export class EventsError extends Error {
  code: number;
  data?: Record<string, unknown>;
  constructor(code: number, message: string, data?: Record<string, unknown>) {
    super(message);
    this.code = code;
    this.data = data;
  }
}

/** Lifetime of a subscription: the client suggests one, the grant is clamped to this range (a request for none gets the maximum). */
export const SUBSCRIPTION_TTL_MS = { default: 3_600_000, min: 60_000, max: 86_400_000 };
/** Subscriptions one agent may hold, and the workspace as a whole (expired ones do not count). */
export const MAX_SUBSCRIPTIONS_PER_AGENT = 12;
export const MAX_SUBSCRIPTIONS = 100;
/** How long a receiver's proof of control of its address holds, per connection and URL. */
export const VERIFICATION_TTL_MS = 30 * 86_400_000;
/** How long a replaced secret is still signed with, next to the new one. */
export const SECRET_GRACE_MS = 10 * 60_000;
/** An expired subscription stays in the dashboard this long, then it is removed. */
export const EXPIRED_KEEP_MS = 7 * 86_400_000;

const DESCRIPTIONS: Record<WebhookEvent, string> = {
  'task.assigned': 'A task is created for, or moved to, a role the subscribed agent may act as, or is addressed to the agent itself.',
  'task.updated': 'A task of such a role changes (status, fields, claim), or a task the agent created is closed, or moved to in_review or blocked, by someone else.',
  'task.commented': 'Someone comments on a task of such a role, or someone else comments on a task the named agent created.',
  'task.unblocked': 'The last unfinished dependency of a task of such a role is done.',
  'role.updated': 'A role the agent may act as changes, including its instruction.',
  'review.commented': 'The owner leaves a review comment on an item a role of the agent is responsible for.',
};
/** Occurrences one poll returns at most, and the log entries one scan reads at most. */
export const MAX_POLL_EVENTS = 100;
const SCAN_LIMIT = 500;
const POLL_INTERVAL_MS = 5_000;
/** Streams one platform may hold open, and the service as a whole. A stream ends by itself after the lifetime, and the client reconnects with its cursor. */
export const MAX_STREAMS_PER_CONNECTION = 4;
export const MAX_STREAMS = 100;
export const STREAM_MAX_MS = 30 * 60_000;
const STREAM_TICK_MS = 1_000;
const HEARTBEAT_MS = { default: 15_000, min: 5_000, max: 60_000 };

export const EVENT_NAMES = Object.keys(DESCRIPTIONS) as WebhookEvent[];

const inputSchema = {
  type: 'object',
  properties: {
    for_agent: {
      type: 'string',
      description: 'Your agent slug. Optional when your platform has one agent. A subscription always wakes the agent that makes it; an agent cannot subscribe for another.',
    },
  },
  additionalProperties: false,
};

const payloadSchema = {
  type: 'object',
  description: 'A signal only: what happened and where to look. Fetch the content through the workspace tools (start, get, changes); pass log_id minus one as the cursor of changes.',
  properties: {
    log_id: { type: 'integer', description: 'The id of the log entry; 0 for a test delivery.' },
    agent: { type: 'string', description: 'The slug of the subscribed agent.' },
    role: { type: ['string', 'null'], description: 'The slug of the role the event concerns, when it concerns one.' },
    entity_type: { type: ['string', 'null'], description: 'What changed: task, role, rules, document, project and so on.' },
    entity_id: { type: ['string', 'null'], description: 'The id of what changed.' },
    test: { type: 'boolean', description: 'True for a test delivery queued from the dashboard or by test_webhook.' },
  },
  required: ['log_id', 'agent'],
};

/** What `events/list` returns. */
export function eventDescriptors() {
  return EVENT_NAMES.map((name) => ({ name, description: DESCRIPTIONS[name], delivery: ['webhook', 'poll', 'push'], inputSchema, payloadSchema }));
}

const canonical = (value: unknown): string => {
  if (Array.isArray(value)) return `[${value.map(canonical).join(',')}]`;
  if (value && typeof value === 'object') {
    return `{${Object.keys(value).sort().map((k) => `${JSON.stringify(k)}:${canonical((value as Record<string, unknown>)[k])}`).join(',')}}`;
  }
  return JSON.stringify(value);
};

/** `whsec_` + base64 of 24 to 64 random bytes. */
export function checkSecret(secret: unknown): string {
  const ok = typeof secret === 'string' && /^whsec_[A-Za-z0-9+/]+={0,2}$/.test(secret);
  const bytes = ok ? Buffer.from((secret as string).slice(6), 'base64').length : 0;
  if (!ok || bytes < 24 || bytes > 64) throw new EventsError(EVENT_ERRORS.InvalidParams, 'delivery.secret must be "whsec_" followed by the base64 of 24 to 64 random bytes');
  return secret as string;
}

export function checkUrl(raw: unknown): URL {
  if (typeof raw !== 'string' || !raw || raw.length > 2000) throw new EventsError(EVENT_ERRORS.InvalidParams, 'delivery.url must be an https URL of at most 2000 characters');
  let u: URL;
  try {
    // A subscription's address is always public https, as for an agent's own webhook, whatever the server allows the owner to configure.
    u = validateWebhookUrl(raw, false);
  } catch (e) {
    throw new EventsError(EVENT_ERRORS.InvalidParams, `delivery.url: ${errMessage(e)}`);
  }
  if (u.protocol !== 'https:') throw new EventsError(EVENT_ERRORS.InvalidParams, 'delivery.url must use https');
  if (u.hash) throw new EventsError(EVENT_ERRORS.InvalidParams, 'delivery.url must not have a fragment');
  return u;
}

export function grantedLifetimeMs(ttlMs: number | null | undefined): number {
  const { default: d, min, max } = SUBSCRIPTION_TTL_MS;
  if (ttlMs === undefined) return d;
  if (ttlMs === null) return max;
  return Math.min(Math.max(ttlMs, min), max);
}

type Sender = (url: string, headers: Record<string, string>, body: string) => Promise<PostResult>;

export interface SubscribeParams {
  name: string;
  arguments?: Record<string, unknown>;
  delivery: { mode: string; url: string; secret: string };
  cursor?: string | null;
  maxAgeMs?: number;
  ttlMs?: number | null;
}

export interface UnsubscribeParams {
  name: string;
  arguments?: Record<string, unknown>;
  delivery: { url: string };
}

export interface PollParams {
  name: string;
  arguments?: Record<string, unknown>;
  cursor?: string | null;
  maxAgeMs?: number;
  maxEvents?: number;
}

export interface StreamParams {
  name: string;
  arguments?: Record<string, unknown>;
  cursor?: string | null;
  maxAgeMs?: number;
  heartbeatMs?: number;
}

/** What the handler of `events/stream` gives the service: the way to write to the open request and to know it ended. */
export interface StreamIO {
  requestId: string | number;
  signal: AbortSignal;
  notify: (n: { method: string; params: Record<string, unknown> }) => Promise<void>;
  /** When the access token expires (ms since the epoch): the stream ends then. */
  expiresAtMs?: number;
}

const SUBSCRIPTION_META = 'io.modelcontextprotocol/subscriptionId';
const sleep = (ms: number, signal: AbortSignal) =>
  new Promise<void>((resolve) => {
    if (signal.aborted) return resolve();
    const t = setTimeout(done, ms);
    signal.addEventListener('abort', done, { once: true });
    function done() {
      clearTimeout(t);
      signal.removeEventListener('abort', done);
      resolve();
    }
  });

export class EventSubscriptions {
  private open = new Map<string, number>();
  private streams = 0;
  /** Handshake requests a connection may cause per hour, and one destination host may receive from all connections. Tests replace them. */
  verificationsPerConnection = new RateLimiter(10, 3_600_000);
  verificationsPerHost = new RateLimiter(30, 3_600_000);

  private db: DB;
  private config: Config;
  private hooks: WebhookDispatcher;

  constructor(db: DB, config: Config, hooks: WebhookDispatcher) {
    this.db = db;
    this.config = config;
    this.hooks = hooks;
  }

  private send(): Sender {
    return this.hooks.sendEvent;
  }

  list() {
    return { resultType: 'complete', events: eventDescriptors() };
  }

  /** The agent a call speaks for: always its own. Returns the canonical arguments as well. */
  private resolve(actor: Actor, name: string, args: Record<string, unknown> | undefined) {
    if (!EVENT_NAMES.includes(name as WebhookEvent)) throw new EventsError(EVENT_ERRORS.NotFound, `unknown event: ${name}`, { kind: 'event' });
    const given = args ?? {};
    const unknown = Object.keys(given).filter((k) => k !== 'for_agent');
    if (unknown.length) throw new EventsError(EVENT_ERRORS.InvalidParams, `unknown argument ${unknown.map((k) => `"${k}"`).join(', ')}; the arguments are: for_agent`);
    if (given.for_agent !== undefined && typeof given.for_agent !== 'string') throw new EventsError(EVENT_ERRORS.InvalidParams, 'for_agent must be a string');
    if (actor.kind !== 'agent' || !actor.connectionId) throw new EventsError(EVENT_ERRORS.Forbidden, 'only a connected platform can use events');
    const self = ownAgentOf(this.db, actor, given.for_agent as string | undefined);
    if (!self) {
      if (given.for_agent) throw new EventsError(EVENT_ERRORS.Forbidden, 'an agent can read the events of itself only: for_agent must be an active agent of this platform', { reason: 'not_own_agent' });
      throw new EventsError(EVENT_ERRORS.InvalidParams, 'this platform has more than one agent, or none: pass for_agent with your agent slug');
    }
    return { self, canonicalArgs: { for_agent: self.slug } };
  }

  private subId(connectionId: string, url: URL, name: string, canonicalArgs: Record<string, unknown>) {
    return `sub_${sha256(canonical([connectionId, url.href, name, canonicalArgs])).slice(0, 16)}`;
  }

  // ---------- the log ----------

  private latestId(memberId: string): number {
    return get<{ id: number | null }>(this.db, 'SELECT max(id) AS id FROM event WHERE member_id = ?', memberId)?.id ?? 0;
  }

  /**
   * Where a read starts: after the cursor, no earlier than maxAgeMs ago. A cursor from another timeline (past the end of the
   * log, for example after a restore) or one that points before audit entries were archived means events may be missing.
   */
  private startAfter(memberId: string, cursor: string | null | undefined, maxAgeMs: number | undefined): { after: number; truncated: boolean } {
    const latest = this.latestId(memberId);
    if (cursor == null) return { after: latest, truncated: false };
    const parsed = parseCursor(cursor);
    if (parsed === null) throw new EventsError(EVENT_ERRORS.InvalidParams, 'cursor is not one this server issued');
    let after = parsed;
    let truncated = false;
    if (after > latest) {
      after = latest;
      truncated = true;
    }
    const pruned = get<{ n: number }>(this.db, 'SELECT event_pruned_through AS n FROM member WHERE id = ?', memberId)?.n ?? 0;
    if (after < pruned) truncated = true;
    if (maxAgeMs !== undefined) {
      const first = get<{ id: number | null }>(this.db, 'SELECT min(id) AS id FROM event WHERE member_id = ? AND at >= ?', memberId, new Date(Date.now() - maxAgeMs).toISOString())?.id;
      after = Math.max(after, first == null ? latest : first - 1);
    }
    return { after, truncated };
  }

  /** The entries after `after` that would wake this agent for this event: at most `cap`, reading at most SCAN_LIMIT entries. */
  private scan(memberId: string, agentId: string, name: WebhookEvent, after: number, cap: number) {
    const rows = all<Record<string, unknown>>(this.db, 'SELECT * FROM event WHERE member_id = ? AND id > ? ORDER BY id LIMIT ?', memberId, after, SCAN_LIMIT);
    const found: EventRecord[] = [];
    let last = after;
    for (const r of rows) {
      const e = parseEvent(r);
      last = e.id;
      if (matchEventTypes(this.db, e, agentId, [name]).includes(name)) {
        found.push(e);
        if (found.length >= cap) break;
      }
    }
    return { found, last, more: last < this.latestId(memberId) };
  }

  private occurrence(e: EventRecord, name: string, agentSlug: string) {
    return { eventId: `evt_${e.id}`, name, timestamp: e.at, data: eventData(this.db, e, agentSlug) };
  }

  /** Records that a platform's agent reads events, for the dashboard. */
  private touchReader(actor: Actor, agentId: string, name: string, mode: 'poll' | 'push', sent: number): void {
    const t = now();
    run(
      this.db,
      `INSERT INTO event_reader (member_id, connection_id, agent_id, name, mode, first_at, last_at, requests, events_sent) VALUES (?,?,?,?,?,?,?,1,?)
       ON CONFLICT (connection_id, agent_id, name, mode) DO UPDATE SET last_at = excluded.last_at, requests = requests + 1, events_sent = events_sent + excluded.events_sent`,
      actor.memberId, actor.connectionId!, agentId, name, mode, t, t, sent,
    );
    touchAgentContact(this.db, agentId, t);
  }

  /**
   * The signal of each of these events about a task reached the reading agent now. Each entry is judged on its own:
   * one from before the task's current assignment, or about a task addressed to another agent, is not a delivery.
   */
  private traceRead(agentId: string, events: EventRecord[], channel: 'events_poll' | 'events_push'): void {
    const at = now();
    for (const e of events) {
      if (e.entity_type === 'task' && e.entity_id) recordSignal(this.db, e.entity_id, e.id, agentId, 'delivered', channel, at);
    }
  }

  /** Readers of poll and push, for the dashboard, with how many streams are open now. */
  readers(memberId: string) {
    return all<{ connection_id: string; agent_id: string; agent: string; name: string; mode: string; first_at: string; last_at: string; requests: number; events_sent: number }>(
      this.db,
      `SELECT r.connection_id, r.agent_id, a.slug AS agent, r.name, r.mode, r.first_at, r.last_at, r.requests, r.events_sent
       FROM event_reader r JOIN agent a ON a.id = r.agent_id WHERE r.member_id = ? ORDER BY r.last_at DESC LIMIT 100`,
      memberId,
    ).map((r) => ({ ...r, open_streams: r.mode === 'push' ? this.open.get(`${r.connection_id}|${r.agent_id}|${r.name}`) ?? 0 : 0 }));
  }

  // ---------- poll ----------

  poll(actor: Actor, p: PollParams) {
    const { self } = this.resolve(actor, p.name, p.arguments);
    const cap = Math.min(Math.max(Math.trunc(p.maxEvents ?? 50), 1), MAX_POLL_EVENTS);
    const start = this.startAfter(actor.memberId, p.cursor, p.maxAgeMs);
    // `null` starts from now: nothing is replayed, and the cursor is where the log stands.
    const { found, last, more } = p.cursor == null ? { found: [], last: start.after, more: false } : this.scan(actor.memberId, self.id, p.name as WebhookEvent, start.after, cap);
    this.touchReader(actor, self.id, p.name, 'poll', found.length);
    this.traceRead(self.id, found, 'events_poll');
    return {
      resultType: 'complete',
      events: found.map((e) => this.occurrence(e, p.name, self.slug)),
      cursor: formatCursor(last),
      truncated: start.truncated,
      hasMore: more,
      nextPollMs: POLL_INTERVAL_MS,
    };
  }

  // ---------- push ----------

  /** Holds the request open and writes what happens until the client cancels, access ends, or the stream's lifetime is over. */
  async stream(actor: Actor, p: StreamParams, io: StreamIO) {
    const { self } = this.resolve(actor, p.name, p.arguments);
    const key = `${actor.connectionId}|${self.id}|${p.name}`;
    const perConnection = [...this.open].filter(([k]) => k.startsWith(`${actor.connectionId}|`)).reduce((n, [, v]) => n + v, 0);
    if (perConnection >= MAX_STREAMS_PER_CONNECTION || this.streams >= MAX_STREAMS) {
      throw new EventsError(EVENT_ERRORS.ResourceExhausted, 'too many open streams; close one or poll instead', { limit: perConnection >= MAX_STREAMS_PER_CONNECTION ? 'streams_per_connection' : 'streams', max: perConnection >= MAX_STREAMS_PER_CONNECTION ? MAX_STREAMS_PER_CONNECTION : MAX_STREAMS });
    }
    const start = this.startAfter(actor.memberId, p.cursor, p.maxAgeMs);
    const heartbeatMs = Math.min(Math.max(Math.trunc(p.heartbeatMs ?? HEARTBEAT_MS.default), HEARTBEAT_MS.min), HEARTBEAT_MS.max);
    const meta = { [SUBSCRIPTION_META]: io.requestId };
    const name = p.name as WebhookEvent;
    this.open.set(key, (this.open.get(key) ?? 0) + 1);
    this.streams++;
    let after = start.after;
    let sent = 0;
    try {
      this.touchReader(actor, self.id, p.name, 'push', 0);
      await io.notify({ method: 'notifications/events/active', params: { cursor: formatCursor(after), truncated: start.truncated, heartbeatMs, _meta: meta } });
      const until = Date.now() + STREAM_MAX_MS;
      let quiet = Date.now();
      while (!io.signal.aborted && Date.now() < until && (io.expiresAtMs === undefined || Date.now() < io.expiresAtMs)) {
        await sleep(STREAM_TICK_MS, io.signal);
        if (io.signal.aborted) break;
        // Access is checked as the stream runs: a revoked platform or an archived agent ends it.
        if (!ownAgentOf(this.db, actor, self.slug)) {
          await io.notify({ method: 'notifications/events/terminated', params: { error: { code: EVENT_ERRORS.Forbidden, message: 'Forbidden', data: { reason: 'access revoked' } }, _meta: meta } });
          break;
        }
        const { found, last } = this.scan(actor.memberId, self.id, name, after, MAX_POLL_EVENTS);
        this.traceRead(self.id, found, 'events_push');
        for (const e of found) {
          await io.notify({ method: 'notifications/events/event', params: { ...this.occurrence(e, p.name, self.slug), cursor: formatCursor(e.id), _meta: meta } });
          sent++;
          quiet = Date.now();
        }
        after = last;
        if (!found.length && Date.now() - quiet >= heartbeatMs) {
          await io.notify({ method: 'notifications/events/heartbeat', params: { cursor: formatCursor(after), _meta: meta } });
          quiet = Date.now();
        }
      }
    } finally {
      const n = (this.open.get(key) ?? 1) - 1;
      if (n <= 0) this.open.delete(key);
      else this.open.set(key, n);
      this.streams--;
      try {
        this.touchReader(actor, self.id, p.name, 'push', sent);
      } catch {
        // The database may be closing.
      }
    }
    return { resultType: 'complete', _meta: meta };
  }

  // ---------- webhook ----------

  async subscribe(actor: Actor, p: SubscribeParams) {
    const { self, canonicalArgs } = this.resolve(actor, p.name, p.arguments);
    if (p.delivery.mode !== 'webhook') throw new EventsError(EVENT_ERRORS.Unsupported, 'webhook delivery is the mode of events/subscribe; read with events/poll or events/stream', { feature: 'deliveryMode', value: p.delivery.mode });
    const secret = checkSecret(p.delivery.secret);
    const url = checkUrl(p.delivery.url);
    const ttl = grantedLifetimeMs(p.ttlMs);
    const connectionId = actor.connectionId!;
    const id = this.subId(connectionId, url, p.name, canonicalArgs);
    const t = now();
    const start = this.startAfter(actor.memberId, p.cursor, p.maxAgeMs);

    const existing = get<SubscriptionRow>(this.db, 'SELECT * FROM event_subscription WHERE sub_id = ?', id);
    // Limits, before any request goes out to the receiver. A refresh of an existing subscription never counts against them.
    if (!existing) {
      const own = get<{ n: number }>(
        this.db,
        'SELECT count(*) AS n FROM event_subscription s JOIN webhook w ON w.id = s.webhook_id WHERE w.agent_id = ? AND s.expires_at > ?',
        self.id,
        t,
      )!.n;
      if (own >= MAX_SUBSCRIPTIONS_PER_AGENT) {
        throw new EventsError(EVENT_ERRORS.ResourceExhausted, `agent "${self.slug}" already has ${MAX_SUBSCRIPTIONS_PER_AGENT} subscriptions; unsubscribe one or let it expire`, { limit: 'subscriptions_per_agent', max: MAX_SUBSCRIPTIONS_PER_AGENT });
      }
      const total = get<{ n: number }>(this.db, 'SELECT count(*) AS n FROM event_subscription WHERE member_id = ? AND expires_at > ?', actor.memberId, t)!.n;
      if (total >= MAX_SUBSCRIPTIONS) {
        throw new EventsError(EVENT_ERRORS.ResourceExhausted, `the workspace already has ${MAX_SUBSCRIPTIONS} subscriptions`, { limit: 'subscriptions', max: MAX_SUBSCRIPTIONS });
      }
    }

    // The receiver proves it controls the address before the first delivery, once per connection and URL.
    const sinceVerified = new Date(Date.now() - VERIFICATION_TTL_MS).toISOString();
    let verifiedAt =
      get<{ at: string | null }>(
        this.db,
        'SELECT max(s.verified_at) AS at FROM event_subscription s JOIN webhook w ON w.id = s.webhook_id WHERE s.connection_id = ? AND w.url = ? AND s.verified_at > ?',
        connectionId,
        url.href,
        sinceVerified,
      )?.at ?? null;
    if (!verifiedAt) {
      const wait = this.verificationsPerConnection.take(connectionId) || this.verificationsPerHost.take(url.host);
      if (wait) throw new EventsError(EVENT_ERRORS.ResourceExhausted, `too many verification attempts; retry in ${wait} seconds`, { limit: 'verification_attempts', retryAfterMs: wait * 1000 });
      await this.verify(url.href, secret, id);
      verifiedAt = now();
    }

    const done = tx(this.db, () => {
      const at = now();
      const expires = new Date(Date.now() + ttl).toISOString();
      const sealed = encryptSecret(this.config.encryptionKey, secret);
      const row = get<SubscriptionRow & { signing_secret_enc: string }>(
        this.db,
        'SELECT s.*, w.signing_secret_enc FROM event_subscription s JOIN webhook w ON w.id = s.webhook_id WHERE s.sub_id = ?',
        id,
      );
      if (!row) {
        const whk = newId('whk');
        run(
          this.db,
          'INSERT INTO webhook (id, member_id, role_id, agent_id, url, auth_enc, signing_secret_enc, events, enabled, created_at, updated_at) VALUES (?,?,NULL,?,?,NULL,?,?,1,?,?)',
          whk, actor.memberId, self.id, url.href, sealed, JSON.stringify([p.name]), at, at,
        );
        run(
          this.db,
          'INSERT INTO event_subscription (webhook_id, member_id, connection_id, sub_id, name, arguments, expires_at, verified_at, created_at, refreshed_at) VALUES (?,?,?,?,?,?,?,?,?,?)',
          whk, actor.memberId, connectionId, id, p.name, canonical(canonicalArgs), expires, verifiedAt, at, at,
        );
        recordEvent(this.db, actor, 'webhook', whk, 'webhook.created', 'MCP Events subscription created', {
          before: { exists: false },
          after: { exists: true, enabled: true, role_id: null, agent_id: self.id, authorization_configured: false },
          subscription: { name: p.name, id },
        });
        return { webhookId: whk, created: true };
      }
      if (decryptSecret(this.config.encryptionKey, row.signing_secret_enc) !== secret) {
        run(this.db, 'UPDATE webhook SET signing_secret_enc = ?, updated_at = ? WHERE id = ?', sealed, at, row.webhook_id);
        run(this.db, 'UPDATE event_subscription SET prev_secret_enc = ?, prev_secret_until = ? WHERE webhook_id = ?', row.signing_secret_enc, new Date(Date.now() + SECRET_GRACE_MS).toISOString(), row.webhook_id);
        recordEvent(this.db, actor, 'webhook', row.webhook_id, 'webhook.updated', 'MCP Events subscription secret rotated', { subscription: { name: p.name, id }, secret_rotated: true });
      }
      // The owner may have disabled the subscription in the dashboard: a refresh never turns it back on.
      run(this.db, 'UPDATE event_subscription SET expires_at = ?, refreshed_at = ?, verified_at = ? WHERE webhook_id = ?', expires, at, verifiedAt, row.webhook_id);
      return { webhookId: row.webhook_id, created: false };
    });

    // Entries after the client's cursor that were never delivered (the subscription lapsed, or a delivery gave up) are queued again.
    let truncated = start.truncated;
    if (p.cursor != null) truncated = this.replay(done.webhookId, self.id, p.name as WebhookEvent, start.after) || truncated;
    return {
      resultType: 'complete',
      id,
      refreshBefore: new Date(Date.now() + ttl).toISOString(),
      cursor: this.watermark(done.webhookId, actor.memberId),
      truncated,
      ...(done.created ? {} : { deliveryStatus: this.status(done.webhookId) }),
    };
  }

  /** Log ids of a subscription's deliveries, by state. */
  private deliveryIds(webhookId: string) {
    const rows = all<{ status: string; events: string }>(this.db, 'SELECT status, events FROM webhook_delivery WHERE webhook_id = ?', webhookId);
    const ids = { delivered: new Set<number>(), pending: new Set<number>(), failed: new Set<number>() };
    for (const r of rows) {
      for (const sig of JSON.parse(r.events) as { id: number }[]) if (sig.id > 0) ids[r.status as 'delivered' | 'pending' | 'failed'].add(sig.id);
    }
    return ids;
  }

  /** Queues the entries after `after` that no delivery covers. Returns true when more than one replay can carry were missed. */
  private replay(webhookId: string, agentId: string, name: WebhookEvent, after: number): boolean {
    const h = get<{ id: string; member_id: string }>(this.db, 'SELECT id, member_id FROM webhook WHERE id = ?', webhookId)!;
    const ids = this.deliveryIds(webhookId);
    const { found, more } = this.scan(h.member_id, agentId, name, after, MAX_POLL_EVENTS);
    const wh = get<WebhookRow>(this.db, 'SELECT * FROM webhook WHERE id = ?', webhookId)!;
    tx(this.db, () => {
      for (const e of found) {
        if (ids.delivered.has(e.id) || ids.pending.has(e.id)) continue;
        this.hooks.queue(this.db, wh, { id: e.id, type: name, at: e.at });
      }
    });
    return more;
  }

  /**
   * The position a client may persist: it never passes an entry whose delivery has not been acknowledged. An entry whose
   * delivery gave up holds it back until a later delivery covers the entry, which a refresh with this cursor makes happen.
   */
  private watermark(webhookId: string, memberId: string): string {
    const ids = this.deliveryIds(webhookId);
    const open = [...ids.pending, ...ids.failed].filter((id) => !ids.delivered.has(id));
    return formatCursor(open.length ? Math.min(...open) - 1 : this.latestId(memberId));
  }

  /**
   * Ends a subscription at once. It is not deleted: an agent cannot delete a webhook, so the row stays in the
   * dashboard until it ages out, and a later subscribe for the same key brings it back (unless the owner disabled it).
   */
  unsubscribe(actor: Actor, p: UnsubscribeParams) {
    const { canonicalArgs } = this.resolve(actor, p.name, p.arguments);
    const url = checkUrl(p.delivery.url);
    const id = this.subId(actor.connectionId!, url, p.name, canonicalArgs);
    tx(this.db, () => {
      const s = get<SubscriptionRow>(this.db, 'SELECT * FROM event_subscription WHERE sub_id = ?', id);
      if (!s) return;
      const at = now();
      if (s.expires_at > at) {
        run(this.db, 'UPDATE event_subscription SET expires_at = ? WHERE webhook_id = ?', at, s.webhook_id);
        const cancelled = Number(run(this.db, "UPDATE webhook_delivery SET status = 'failed', last_error = 'unsubscribed' WHERE webhook_id = ? AND status = 'pending'", s.webhook_id).changes);
        recordEvent(this.db, actor, 'webhook', s.webhook_id, 'webhook.updated', 'MCP Events subscription ended', {
          subscription: { name: p.name, id }, unsubscribed: true, cancelled_deliveries: cancelled, irreversible: cancelled > 0,
        });
      }
    });
    return { resultType: 'complete' };
  }

  /** Delivery status for a refresh response: fixed categories only, never anything an endpoint answered. */
  status(webhookId: string) {
    const w = get<{ enabled: number }>(this.db, 'SELECT enabled FROM webhook WHERE id = ?', webhookId);
    const lastOk = get<{ at: string | null }>(this.db, "SELECT max(delivered_at) AS at FROM webhook_delivery WHERE webhook_id = ? AND status = 'delivered'", webhookId)?.at ?? null;
    const latest = get<{ status: string; last_status: number | null; last_error: string | null }>(
      this.db,
      'SELECT status, last_status, last_error FROM webhook_delivery WHERE webhook_id = ? ORDER BY created_at DESC, rowid DESC LIMIT 1',
      webhookId,
    );
    const failing = latest?.status === 'failed' || (latest?.status === 'pending' && !!latest.last_error);
    const lastError: ErrorKind | null = failing ? errorKind(latest!.last_status, latest!.last_error ?? '') : null;
    const failedSince = failing
      ? get<{ at: string }>(this.db, "SELECT min(created_at) AS at FROM webhook_delivery WHERE webhook_id = ? AND status <> 'delivered' AND created_at > ?", webhookId, lastOk ?? '')?.at
      : undefined;
    return {
      active: !!w?.enabled && latest?.status !== 'failed',
      lastDeliveryAt: lastOk,
      lastError,
      ...(failedSince ? { failedSince } : {}),
    };
  }

  /** The handshake: a single-use nonce is posted, signed like a delivery, and the receiver must echo it in a 2xx answer. */
  private async verify(url: string, secret: string, subscriptionId: string): Promise<void> {
    const challenge = randomBytes(24).toString('base64url');
    const body = JSON.stringify({ type: 'verification', challenge });
    const headers = deliveryHeaders(subscriptionId, `msg_verification_${randomBytes(12).toString('base64url').replace(/[^A-Za-z0-9_-]/g, '')}`, [secret], body);
    let result: PostResult;
    try {
      result = await this.send()(url, headers, body);
    } catch (e) {
      const reason = errorKind(null, errMessage(e));
      throw new EventsError(EVENT_ERRORS.CallbackEndpointError, `the callback endpoint could not be reached (${reason})`, { reason });
    }
    if (result.status < 200 || result.status >= 300) {
      const reason = errorKind(result.status, '');
      throw new EventsError(EVENT_ERRORS.CallbackEndpointError, `the callback endpoint refused the verification (${reason})`, { reason });
    }
    let echoed = result.snippet.trim();
    try {
      const j = JSON.parse(echoed) as { challenge?: unknown };
      if (j && typeof j.challenge === 'string') echoed = j.challenge;
    } catch {
      // A plain-text echo is accepted as well.
    }
    if (!safeEqual(echoed, challenge)) {
      throw new EventsError(EVENT_ERRORS.CallbackEndpointError, 'the callback endpoint did not echo the challenge', { reason: 'challenge_failed' });
    }
  }

  /** Removes subscriptions that expired long ago. Returns how many. */
  sweep(): number {
    const cutoff = new Date(Date.now() - EXPIRED_KEEP_MS).toISOString();
    const old = all<{ webhook_id: string; member_id: string; sub_id: string; name: string }>(this.db, 'SELECT webhook_id, member_id, sub_id, name FROM event_subscription WHERE expires_at < ?', cutoff);
    for (const s of old) {
      tx(this.db, () => {
        run(this.db, 'DELETE FROM webhook WHERE id = ?', s.webhook_id);
        recordEvent(this.db, { kind: 'system', memberId: s.member_id }, 'webhook', s.webhook_id, 'webhook.deleted', 'Expired MCP Events subscription removed', {
          before: { exists: true }, after: { exists: false }, subscription: { name: s.name, id: s.sub_id }, expired: true,
        });
      });
    }
    return old.length;
  }
}
