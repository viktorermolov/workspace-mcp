import { ECDH } from 'node:crypto';
import { generateRequestDetails, generateVAPIDKeys, type PushSubscription } from 'web-push';
import type { Config } from '../config.ts';
import { all, get, now, run, tx, type DB } from '../db/db.ts';
import { DomainError, newId, onEvent, type EventRecord } from '../domain/core.ts';
import { assignmentStartId, getThresholds, taskFacts, type TaskFactsInput } from '../domain/tracking.ts';
import { decryptSecret, encryptSecret, sha256 } from '../util/crypto.ts';
import { log } from '../util/log.ts';
import { BlockedAddressError, postJson, validateWebhookUrl } from '../webhooks/transport.ts';

/** These are browser push services, not a general-purpose arbitrary outbound URL facility. */
const PUSH_HOSTS = [
  'fcm.googleapis.com',
  'updates.push.services.mozilla.com',
  'web.push.apple.com',
] as const;
const PUSH_SUFFIXES = ['.push.apple.com', '.notify.windows.com', '.notify.live.net'];
const MAX_DEVICES = 20;
const MAX_PENDING = 100;
const DELIVERY_TTL_MS = 12 * 60 * 60_000;
const RETENTION_MS = 7 * 24 * 60 * 60_000;
const BACKOFF = [30_000, 120_000, 600_000, 3_600_000];
export const PUSH_TIMEOUT_MS = 10_000;

function invalid(message: string): never {
  throw new DomainError('invalid', message);
}

/** Validate at registration AND before sending; the transport separately validates socket DNS, never follows redirects. */
export function validatePushEndpoint(endpoint: unknown): string {
  if (typeof endpoint !== 'string' || endpoint.length > 2048 || !endpoint || /[\s\\]/.test(endpoint)) invalid('Invalid push endpoint');
  let url: URL;
  try { url = validateWebhookUrl(endpoint, false); } catch { return invalid('Invalid public HTTPS push endpoint'); }
  const host = url.hostname.toLowerCase();
  if (url.port || url.hash || url.pathname === '/' || !(PUSH_HOSTS.some((h) => h === host) || PUSH_SUFFIXES.some((s) => host.endsWith(s)))) {
    invalid('Unsupported browser push service');
  }
  return url.href;
}

function validKey(value: unknown, bytes: number): value is string {
  if (typeof value !== 'string' || !/^[A-Za-z0-9_-]+$/.test(value)) return false;
  const decoded = Buffer.from(value, 'base64url');
  return decoded.length === bytes && decoded.toString('base64url') === value;
}

export function parsePushSubscription(value: unknown): PushSubscription {
  if (!value || typeof value !== 'object' || Array.isArray(value)) invalid('Invalid browser push subscription');
  const input = value as Partial<PushSubscription>;
  const endpoint = validatePushEndpoint(input.endpoint);
  const p256dh = input.keys?.p256dh, auth = input.keys?.auth;
  if (!validKey(p256dh, 65) || !validKey(auth, 16)) invalid('Invalid browser push keys');
  try {
    // Validate the public key as a real uncompressed P-256 point before accepting the subscription.
    if (Buffer.from(p256dh, 'base64url')[0] !== 4) throw new Error();
    ECDH.convertKey(Buffer.from(p256dh, 'base64url'), 'prime256v1');
  } catch { invalid('Invalid browser push public key'); }
  const expirationTime = input.expirationTime ?? null;
  if (expirationTime !== null && (!Number.isSafeInteger(expirationTime) || expirationTime <= Date.now())) invalid('Browser push subscription has expired');
  return { endpoint, expirationTime, keys: { p256dh, auth } };
}

type AttentionKind = 'owner_task' | 'question' | 'handoff' | 'blocked' | 'review' | 'delivery_issue' | 'review_reply';
interface Attention {
  kind: AttentionKind;
  path: string;
  taskId?: string;
  reviewId?: string;
}
interface Task extends TaskFactsInput {
  archived_at: string | null;
  created_by_kind: string;
  reviewer_role_id: string | null;
  owner_read_at: string | null;
  owner_read_comment_id: string | null;
}

function taskById(db: DB, memberId: string, id: string): Task | undefined {
  return get<Task>(db, 'SELECT * FROM task WHERE member_id = ? AND id = ? AND archived_at IS NULL', memberId, id);
}

const taskLink = (taskId: string, kind: AttentionKind): Attention => ({ kind, path: `/tasks/${encodeURIComponent(taskId)}#conversation`, taskId });
const inboxLink = (reviewId: string): Attention => ({ kind: 'review_reply', path: `/inbox#${encodeURIComponent(reviewId)}`, reviewId });

/** Only actionable changes. Regular progress, comments between agents, reads and delivery retries stay silent. */
export function attentionForEvent(db: DB, event: EventRecord): Attention[] {
  if (event.actor_kind === 'owner' || !event.entity_id) return [];
  const d = event.data as { status?: string; changes?: Record<string, { from: unknown; to: unknown }>; after?: { status?: string }; comment_kind?: string; for_owner?: boolean };
  if (event.action === 'review.answered') return [inboxLink(event.entity_id)];
  if (event.action === 'webhook.delivery_attempt' && d.after?.status === 'failed') {
    const delivery = get<{ events: string }>(db, 'SELECT events FROM webhook_delivery WHERE member_id = ? AND id = ?', event.member_id, event.entity_id);
    if (!delivery) return [];
    const ids = [...new Set((JSON.parse(delivery.events) as { id: number }[]).map((e) => e.id).filter((id) => Number.isSafeInteger(id) && id > 0))].slice(0, 100);
    if (!ids.length) return [];
    const tasks = new Set<string>();
    for (const row of all<{ id: number; entity_id: string }>(db, `SELECT id, entity_id FROM event WHERE member_id = ? AND entity_type = 'task' AND id IN (${ids.map(() => '?').join(',')})`, event.member_id, ...ids)) {
      const task = taskById(db, event.member_id, row.entity_id);
      // Only a failed signal for the current assignment of an unclaimed task. At send-time recheck
      // that another channel hasn't delivered it while this delivery was failing.
      if (task?.status === 'open' && !task.claimed_by && task.agent_id && row.id >= assignmentStartId(db, task.id)) tasks.add(task.id);
    }
    return [...tasks].map((id) => taskLink(id, 'delivery_issue'));
  }
  if (event.entity_type !== 'task') return [];
  const task = taskById(db, event.member_id, event.entity_id);
  if (!task) return [];
  if (event.action === 'task.commented') {
    if (d.for_owner === true && (d.comment_kind === 'question' || d.comment_kind === 'handoff')) return [taskLink(task.id, d.comment_kind)];
    return [];
  }
  if (event.action !== 'task.created' && event.action !== 'task.updated') return [];
  const transitioned = event.action === 'task.created' ? task.status : d.changes?.status?.to;
  if (transitioned === 'blocked') return [taskLink(task.id, 'blocked')];
  if (transitioned === 'in_review' && (task.for_owner || (task.created_by_kind === 'owner' && !task.reviewer_role_id))) return [taskLink(task.id, 'review')];
  if (task.for_owner && !['done', 'cancelled'].includes(task.status) && (event.action === 'task.created' || (d.changes?.for_owner?.to === 1 || d.changes?.for_owner?.to === true))) return [taskLink(task.id, 'owner_task')];
  return [];
}

interface Delivery {
  kind: AttentionKind;
  id: string;
  subscription_id: string;
  member_id: string;
  payload_path: string;
  task_id: string | null;
  review_id: string | null;
  event_id: number;
  created_at: string;
  attempts: number;
  sealed_subscription: string;
}

type Send = (url: string, headers: Record<string, string>, body: Buffer) => Promise<{ status: number }>;

export class OwnerPush {
  private readonly db: DB;
  private readonly config: Config;
  private readonly send: Send;
  private timer?: NodeJS.Timeout;
  private pending?: Promise<number>;
  private lastSweep = 0;

  constructor(db: DB, config: Config, send?: Send) {
    this.db = db;
    this.config = config;
    this.send = send ?? ((url, headers, body) => postJson(url, headers, body, { allowPrivate: false, timeoutMs: PUSH_TIMEOUT_MS }));
  }

  attach(): void {
    onEvent((db, event) => { if (db === this.db) this.enqueue(event); });
  }

  /** Generate locally once; no browser registration or outbound call is involved. */
  ensureKey(memberId: string): string {
    const existing = get<{ public_key: string }>(this.db, 'SELECT public_key FROM owner_push_key WHERE member_id = ?', memberId);
    if (existing) return existing.public_key;
    const keys = generateVAPIDKeys();
    run(this.db, 'INSERT INTO owner_push_key (member_id, public_key, sealed_private_key) VALUES (?,?,?)', memberId, keys.publicKey, encryptSecret(this.config.encryptionKey, keys.privateKey));
    return keys.publicKey;
  }

  view(memberId: string) {
    const publicKey = get<{ public_key: string }>(this.db, 'SELECT public_key FROM owner_push_key WHERE member_id = ?', memberId)?.public_key;
    return {
      public_key: publicKey ?? null,
      devices: all<{ id: string; endpoint_hash: string; created_at: string; last_status: string | null }>(this.db,
        'SELECT id, endpoint_hash, created_at, last_status FROM owner_push_subscription WHERE member_id = ? ORDER BY created_at', memberId),
    };
  }

  subscribe(memberId: string, input: unknown) {
    const subscription = parsePushSubscription(input);
    const hash = sha256(subscription.endpoint);
    const sealed = encryptSecret(this.config.encryptionKey, JSON.stringify(subscription));
    const id = tx(this.db, () => {
      const existing = get<{ id: string }>(this.db, 'SELECT id FROM owner_push_subscription WHERE member_id = ? AND endpoint_hash = ?', memberId, hash);
      if (existing) {
        run(this.db, 'UPDATE owner_push_subscription SET sealed_subscription = ?, last_status = NULL WHERE id = ?', sealed, existing.id);
        return existing.id;
      }
      const count = get<{ n: number }>(this.db, 'SELECT count(*) AS n FROM owner_push_subscription WHERE member_id = ?', memberId)!.n;
      if (count >= MAX_DEVICES) invalid('Remove an old notification device first');
      const id = newId('ps');
      run(this.db, 'INSERT INTO owner_push_subscription (id, member_id, endpoint_hash, sealed_subscription, created_at) VALUES (?,?,?,?,?)', id, memberId, hash, sealed, now());
      return id;
    });
    return { id, endpoint_hash: hash };
  }

  remove(memberId: string, id: string): void {
    run(this.db, 'DELETE FROM owner_push_subscription WHERE member_id = ? AND id = ?', memberId, id);
  }

  /** The outbox row is in the same transaction as its source event. A replay does not create a second delivery. */
  enqueue(event: EventRecord): void {
    const subscriptions = all<{ id: string }>(this.db, 'SELECT id FROM owner_push_subscription WHERE member_id = ?', event.member_id);
    if (!subscriptions.length) return;
    const attention = attentionForEvent(this.db, event);
    if (!attention.length) return;
    for (const subscription of subscriptions) {
      for (const item of attention) {
        run(this.db, `INSERT OR IGNORE INTO owner_push_delivery
           (id, subscription_id, event_id, kind, payload_path, task_id, review_id, created_at, next_attempt_at)
           VALUES (?,?,?,?,?,?,?,?,?)`,
          newId('pd'), subscription.id, event.id, item.kind, item.path, item.taskId ?? null, item.reviewId ?? null, event.at, now());
      }
      // One noisy or misbehaving agent cannot leave an unbounded backlog on each registered device.
      run(this.db, `DELETE FROM owner_push_delivery WHERE subscription_id = ? AND status = 'pending' AND rowid IN
        (SELECT rowid FROM owner_push_delivery WHERE subscription_id = ? AND status = 'pending' ORDER BY rowid DESC LIMIT -1 OFFSET ?)`,
        subscription.id, subscription.id, MAX_PENDING);
    }
  }

  start(): void {
    if (this.timer) return;
    this.timer = setInterval(() => { void this.tick().catch(() => log.error('owner notification delivery worker failed', {})); }, 2_000);
    this.timer.unref();
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = undefined;
  }

  async drain(): Promise<void> { await this.pending?.catch(() => undefined); }

  async tick(at = new Date()): Promise<number> {
    if (this.pending) return 0;
    this.pending = this.deliverDue(at);
    try { return await this.pending; } finally { this.pending = undefined; }
  }

  private async deliverDue(at: Date): Promise<number> {
    const timestamp = at.toISOString();
    if (at.getTime() - this.lastSweep >= 60 * 60_000) {
      run(this.db, 'DELETE FROM owner_push_delivery WHERE created_at < ?', new Date(at.getTime() - RETENTION_MS).toISOString());
      this.lastSweep = at.getTime();
    }
    const rows = all<Delivery>(this.db, `SELECT d.*, s.member_id, s.sealed_subscription FROM owner_push_delivery d
      JOIN owner_push_subscription s ON s.id = d.subscription_id
      WHERE d.status = 'pending' AND d.next_attempt_at <= ? ORDER BY d.next_attempt_at, d.rowid LIMIT 8`, timestamp);
    await Promise.all(rows.map((row) => this.deliver(row, at)));
    return rows.length;
  }

  private stillActionable(row: Delivery): boolean {
    if (row.review_id) {
      return !!get(this.db, "SELECT id FROM review_comment WHERE member_id = ? AND id = ? AND status = 'answered'", row.member_id, row.review_id);
    }
    if (!row.task_id) return false;
    const task = taskById(this.db, row.member_id, row.task_id);
    if (!task) return false;
    if (row.kind === 'question' || row.kind === 'handoff') {
      // Compare the exact comment position if the event is still present. A same-millisecond
      // acknowledgement of an earlier comment must not silence a later question.
      const event = get<{ data: string }>(this.db, 'SELECT data FROM event WHERE id = ? AND member_id = ?', row.event_id, row.member_id);
      const comment = event ? (JSON.parse(event.data) as { comment_id?: string }).comment_id : undefined;
      const position = (id: string) => get<{ n: number }>(this.db, 'SELECT rowid AS n FROM task_comment WHERE task_id = ? AND id = ?', task.id, id)?.n;
      const target = comment && position(comment);
      const read = task.owner_read_comment_id && position(task.owner_read_comment_id);
      const replied = get<{ n: number | null }>(this.db, "SELECT max(rowid) AS n FROM task_comment WHERE task_id = ? AND actor_kind = 'owner'", task.id)?.n;
      if (typeof target === 'number') return target > Math.max(typeof read === 'number' ? read : 0, replied ?? 0);
      return !task.owner_read_at || task.owner_read_at < row.created_at;
    }
    if (row.kind === 'blocked') return task.status === 'blocked';
    if (row.kind === 'review') return task.status === 'in_review' && (!!task.for_owner || (task.created_by_kind === 'owner' && !task.reviewer_role_id));
    if (row.kind === 'owner_task') return !!task.for_owner && !['done', 'cancelled'].includes(task.status);
    return row.kind === 'delivery_issue' && task.status === 'open' && !task.claimed_by
      && (() => {
        const facts = taskFacts(this.db, row.member_id, task, getThresholds(this.db, row.member_id));
        return !!facts.delivery_failed_at && facts.flags.includes('undelivered');
      })();
  }

  private async deliver(row: Delivery, at: Date): Promise<void> {
    // Never deliver an old notification for a removed device, resolved blocker, or a task already received.
    if (at.getTime() - Date.parse(row.created_at) > DELIVERY_TTL_MS || !this.stillActionable(row)) {
      run(this.db, "UPDATE owner_push_delivery SET status = 'discarded' WHERE id = ?", row.id);
      return;
    }
    const key = get<{ public_key: string; sealed_private_key: string }>(this.db, 'SELECT * FROM owner_push_key WHERE member_id = ?', row.member_id);
    let status: number | null = null;
    let permanent = false;
    try {
      if (!key) throw new Error('missing push key');
      const sub = parsePushSubscription(JSON.parse(decryptSecret(this.config.encryptionKey, row.sealed_subscription)));
      // The message contains no titles, reports, project names, summaries or endpoints. The service worker
      // chooses a fixed generic label. Task identifier and category are encrypted by the Web Push library.
      const payload = JSON.stringify({ path: row.payload_path, kind: row.kind });
      const request = generateRequestDetails(sub, payload, {
        vapidDetails: { subject: new URL(this.config.publicUrl).origin, publicKey: key.public_key, privateKey: decryptSecret(this.config.encryptionKey, key.sealed_private_key) },
        contentEncoding: 'aes128gcm',
        TTL: Math.max(0, Math.floor((DELIVERY_TTL_MS - (at.getTime() - Date.parse(row.created_at))) / 1000)),
        urgency: 'normal',
        topic: sha256(row.payload_path).slice(0, 32),
      });
      validatePushEndpoint(request.endpoint);
      status = (await this.send(request.endpoint, request.headers, request.body)).status;
    } catch (e) {
      permanent = e instanceof DomainError || e instanceof BlockedAddressError;
    }
    const attempt = row.attempts + 1;
    if (status === 404 || status === 410) {
      this.remove(row.member_id, row.subscription_id);
      return;
    }
    const delivered = status !== null && status >= 200 && status < 300;
    const retry = !delivered && !permanent && (status === null || status === 429 || status >= 500) && attempt <= BACKOFF.length;
    tx(this.db, () => {
      run(this.db, 'UPDATE owner_push_delivery SET status = ?, attempts = ?, next_attempt_at = ? WHERE id = ?',
        delivered ? 'delivered' : retry ? 'pending' : 'failed', attempt,
        retry ? new Date(at.getTime() + BACKOFF[attempt - 1]!).toISOString() : at.toISOString(), row.id);
      // Only the outcome category. No response body, endpoint, auth headers or exception message is retained.
      run(this.db, 'UPDATE owner_push_subscription SET last_status = ? WHERE id = ?', delivered ? 'delivered' : retry ? 'retrying' : 'failed', row.subscription_id);
    });
  }
}
