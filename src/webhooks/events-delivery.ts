import { createHmac } from 'node:crypto';
import { get, now, type DB } from '../db/db.ts';
import { decryptSecret } from '../util/crypto.ts';

/**
 * Pure helpers for MCP Events webhook deliveries (#544): the Standard Webhooks signature, the error
 * categories the extension allows a server to report, and the retry schedule.
 */

export const EVENTS_EXTENSION_ID = 'io.modelcontextprotocol/events';

/** Delay before attempt n+1 for an event delivery: 5 attempts within about 13 minutes (the extension asks for 3 to 5 within 10 to 15). */
export const EVENT_BACKOFF_MS = [10_000, 60_000, 240_000, 480_000];
export const EVENT_MAX_ATTEMPTS = EVENT_BACKOFF_MS.length + 1;
/** A receiver that answers these has said that retrying this event is pointless. */
export const NON_RETRYABLE_STATUSES = [410, 413];

/** The fixed categories of `deliveryStatus.lastError`. Nothing else about an endpoint's answer is ever reported. */
export type ErrorKind = 'connection_refused' | 'timeout' | 'tls_error' | 'http_4xx' | 'http_5xx' | 'challenge_failed';

/** The whsec_ prefix of a signing secret and the key it stands for (the base64 bytes after it). */
export function secretKey(secret: string): Buffer {
  return Buffer.from(secret.replace(/^whsec_/, ''), 'base64');
}

/** `v1,<base64 HMAC-SHA256(key, id.timestamp.body)>` for each secret, space-delimited (more than one while a rotated secret is still honoured). */
export function signatureHeader(secrets: string[], id: string, timestamp: string, body: string): string {
  return secrets.map((s) => `v1,${createHmac('sha256', secretKey(s)).update(`${id}.${timestamp}.${body}`).digest('base64')}`).join(' ');
}

/** Headers of one delivery. The id stays the same across retries of the message; the timestamp and signature are made for each attempt. */
export function deliveryHeaders(subscriptionId: string, id: string, secrets: string[], body: string, at = Date.now()): Record<string, string> {
  const timestamp = Math.floor(at / 1000).toString();
  return {
    'webhook-id': id,
    'webhook-timestamp': timestamp,
    'webhook-signature': signatureHeader(secrets, id, timestamp, body),
    'x-mcp-subscription-id': subscriptionId,
  };
}

/** Maps a failed attempt to a category. Only the category leaves the service. */
export function errorKind(status: number | null, message: string): ErrorKind {
  if (status !== null && status >= 500) return 'http_5xx';
  if (status !== null && status >= 400) return 'http_4xx';
  if (/^HTTP 5/.test(message)) return 'http_5xx';
  if (/^HTTP \d/.test(message)) return 'http_4xx';
  if (/timed out|ETIMEDOUT|timeout/i.test(message)) return 'timeout';
  if (/certificate|\bTLS\b|\bSSL\b|ERR_TLS|CERT_|self[- ]signed|altnames|handshake/i.test(message)) return 'tls_error';
  return 'connection_refused';
}

/** The `event_subscription` row that makes a webhook an MCP Events subscription. */
export interface SubscriptionRow {
  webhook_id: string;
  member_id: string;
  connection_id: string;
  sub_id: string;
  name: string;
  arguments: string;
  expires_at: string;
  verified_at: string | null;
  prev_secret_enc: string | null;
  prev_secret_until: string | null;
  created_at: string;
  refreshed_at: string;
}

export function subscriptionOf(db: DB, webhookId: string): SubscriptionRow | undefined {
  return get<SubscriptionRow>(db, 'SELECT * FROM event_subscription WHERE webhook_id = ?', webhookId);
}

/** Is the subscription still entitled to deliveries: lifetime not over, receiver verified, platform neither revoked nor merged. */
export function subscriptionLive(db: DB, s: SubscriptionRow, at = now()): boolean {
  if (s.expires_at <= at || !s.verified_at) return false;
  return !!get(db, 'SELECT 1 FROM connection WHERE client_id = ? AND member_id = ? AND revoked_at IS NULL AND merged_into_client_id IS NULL', s.connection_id, s.member_id);
}

/** Secrets that sign a delivery now: the current one, and the previous one for a short while after a rotation. */
export function signingSecrets(key: Buffer, currentSealed: string, s: SubscriptionRow, at = now()): string[] {
  const secrets = [decryptSecret(key, currentSealed)];
  if (s.prev_secret_enc && s.prev_secret_until && s.prev_secret_until > at) secrets.push(decryptSecret(key, s.prev_secret_enc));
  return secrets;
}

/** A cursor names a position in the workspace log: everything up to and including that entry has been seen. */
export const formatCursor = (logId: number) => `ev_${logId}`;
export function parseCursor(cursor: string): number | null {
  const m = /^ev_(\d{1,15})$/.exec(cursor);
  return m ? Number(m[1]) : null;
}

/** The `data` of an occurrence: a signal only. The content stays in the workspace and is fetched through its tools. */
export function eventData(db: DB, e: { id: number; entity_type: string; entity_id: string | null; data: Record<string, unknown> } | null, agentSlug: string) {
  if (!e) return { log_id: 0, agent: agentSlug, role: null, entity_type: null, entity_id: null, test: true };
  const roleId = typeof e.data.role_id === 'string' ? e.data.role_id : e.entity_type === 'role' ? e.entity_id : null;
  const role = roleId ? get<{ slug: string }>(db, 'SELECT slug FROM role WHERE id = ?', roleId)?.slug ?? null : null;
  return { log_id: e.id, agent: agentSlug, role, entity_type: e.entity_type, entity_id: e.entity_id };
}
