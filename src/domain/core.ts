import { randomBytes } from 'node:crypto';
import { all, get, inTransaction, now, run, type DB } from '../db/db.ts';

/** Who is making a change. Agents are identified by their OAuth connection; the role is the one they passed as claimed_role and that the server accepted. */
export interface Actor {
  kind: 'owner' | 'agent' | 'system';
  memberId: string;
  connectionId?: string;
  connectionName?: string;
  role?: string;
  /** Slug of the agent the caller named, once the server accepted it. */
  agent?: string;
}

export type ErrorCode = 'not_found' | 'conflict' | 'invalid' | 'forbidden' | 'limit';

export class DomainError extends Error {
  code: ErrorCode;
  details?: Record<string, unknown>;
  constructor(code: ErrorCode, message: string, details?: Record<string, unknown>) {
    super(message);
    this.code = code;
    this.details = details;
  }
}

export const notFound = (what: string, id: string) => new DomainError('not_found', `${what} not found: ${id}`);
export const invalid = (msg: string) => new DomainError('invalid', msg);

const alphabet = '0123456789abcdefghjkmnpqrstvwxyz';
export function newId(prefix: string): string {
  const b = randomBytes(12);
  let s = '';
  for (const byte of b) s += alphabet[byte % 32];
  return `${prefix}_${s}`;
}

export function slugify(name: string): string {
  const s = name
    .normalize('NFKD')
    .replace(/[̀-ͯ]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 60);
  return s || 'item';
}

/** Maximum serialized size of one MCP tool response (compact JSON). */
export const MAX_RESPONSE_CHARS = 512 * 1024;

export const LIMITS = {
  title: 300,
  shortText: 2000,
  text: 50_000,
  /** Documents and project descriptions. Kept well under the response limit for ordinary text after JSON escaping. */
  document: 200_000,
  /** Working rules and role instructions: both are returned together by `start`. */
  instruction: 100_000,
  comment: 20_000,
  /** A routine's prompt (the instruction the routine's agent runs). Versioned. */
  prompt: 50_000,
  listMax: 100,
  listDefault: 25,
  /** Length of previews of long fields in `start`; the full text is one `get` away. */
  preview: 500,
  /** Comments per page in `get(task)`. */
  commentPage: 10,
};

/** Shortens a long field for an overview. */
export function preview(text: string | null | undefined, max: number = LIMITS.preview): string | null {
  if (text == null) return null;
  return text.length > max ? `${text.slice(0, max)}… (${text.length - max} more characters, use get for the full text)` : text;
}

/**
 * Checks a text field: its length, no NUL characters and well-formed Unicode (no lone surrogates).
 * Other control characters (ANSI colours in pasted terminal output, form feeds from PDFs) are kept;
 * responses that grow too large when escaped are handled where they are sent.
 */
export function checkLen(field: string, value: string | undefined | null, max: number): void {
  if (value == null) return;
  if (value.length > max) throw new DomainError('limit', `${field} is too long (${value.length} > ${max} characters)`);
  const nul = value.indexOf('\u0000');
  if (nul >= 0) throw new DomainError('invalid', `${field} contains a NUL character at position ${nul}`);
  if (!value.isWellFormed()) throw new DomainError('invalid', `${field} contains broken Unicode (an unpaired surrogate)`);
}

/** Hooks other modules attach to (webhooks enqueue deliveries inside the same transaction). */
export interface EventHook {
  (db: DB, event: EventRecord): void;
}
const hooks: EventHook[] = [];
export function onEvent(h: EventHook): void {
  hooks.push(h);
}
export function clearEventHooks(): void {
  hooks.length = 0;
}

/** Called after a version is written, still inside the writer's transaction. */
export interface VersionHook {
  (db: DB, actor: Actor, row: VersionRow, previousBody: string): void;
}
const versionHooks: VersionHook[] = [];
export function onVersionAdded(h: VersionHook): void {
  versionHooks.push(h);
}
export function clearVersionHooks(): void {
  versionHooks.length = 0;
}

export interface EventRecord {
  id: number;
  member_id: string;
  at: string;
  actor_kind: Actor['kind'];
  connection_id: string | null;
  connection_name: string | null;
  claimed_role: string | null;
  agent?: string | null;
  entity_type: string;
  entity_id: string | null;
  action: string;
  summary: string;
  data: Record<string, unknown>;
}

/** Appends to the log. Must be called inside the same transaction as the change it records. */
export function recordEvent(
  db: DB,
  actor: Actor,
  entityType: string,
  entityId: string | null,
  action: string,
  summary: string,
  data: Record<string, unknown> = {},
): EventRecord {
  if (!inTransaction()) throw new Error(`Audit event ${action} must be written in the same transaction as the change`);
  const at = now();
  const res = run(
    db,
    `INSERT INTO event (member_id, at, actor_kind, connection_id, connection_name, claimed_role, agent, entity_type, entity_id, action, summary, data)
     VALUES (?,?,?,?,?,?,?,?,?,?,?,?)`,
    actor.memberId,
    at,
    actor.kind,
    actor.connectionId ?? null,
    actor.connectionName ?? null,
    actor.role ?? null,
    actor.agent ?? null,
    entityType,
    entityId,
    action,
    summary.slice(0, 500),
    JSON.stringify(data),
  );
  const ev: EventRecord = {
    id: Number(res.lastInsertRowid),
    member_id: actor.memberId,
    at,
    actor_kind: actor.kind,
    connection_id: actor.connectionId ?? null,
    connection_name: actor.connectionName ?? null,
    claimed_role: actor.role ?? null,
    agent: actor.agent ?? null,
    entity_type: entityType,
    entity_id: entityId,
    action,
    summary,
    data,
  };
  for (const h of hooks) h(db, ev);
  return ev;
}

export function parseEvent(r: Record<string, unknown>): EventRecord {
  return { ...(r as unknown as EventRecord), data: JSON.parse((r.data as string) || '{}') };
}

// ---------- versions ----------

export type VersionedType = 'rules' | 'role' | 'project' | 'document' | 'task' | 'routine';
const versionTable: Record<VersionedType, string> = { rules: 'rules', role: 'role', project: 'project', document: 'document', task: 'task', routine: 'routine' };

export interface VersionRow {
  id: number;
  entity_type: VersionedType;
  entity_id: string;
  number: number;
  body: string;
  actor_kind: string;
  connection_id: string | null;
  connection_name: string | null;
  claimed_role: string | null;
  agent?: string | null;
  note: string | null;
  rollback_of: number | null;
  created_at: string;
}

/** Writes a new immutable version and points the entity at it. Returns the version number. */
export function addVersion(
  db: DB,
  actor: Actor,
  type: VersionedType,
  entityId: string,
  body: string,
  note?: string | null,
  rollbackOf?: number | null,
): VersionRow {
  const current = get<{ current_version: number | null }>(db, `SELECT current_version FROM ${versionTable[type]} WHERE id = ?`, entityId);
  const previousBody = current?.current_version
    ? (get<{ body: string }>(db, 'SELECT body FROM version WHERE id = ?', current.current_version)?.body ?? '')
    : '';
  const last = get<{ n: number }>(db, 'SELECT max(number) AS n FROM version WHERE entity_type = ? AND entity_id = ?', type, entityId);
  const number = (last?.n ?? 0) + 1;
  const at = now();
  const res = run(
    db,
    `INSERT INTO version (member_id, entity_type, entity_id, number, body, actor_kind, connection_id, connection_name, claimed_role, agent, note, rollback_of, created_at)
     VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)`,
    actor.memberId,
    type,
    entityId,
    number,
    body,
    actor.kind,
    actor.connectionId ?? null,
    actor.connectionName ?? null,
    actor.role ?? null,
    actor.agent ?? null,
    note ?? null,
    rollbackOf ?? null,
    at,
  );
  const id = Number(res.lastInsertRowid);
  run(db, `UPDATE ${versionTable[type]} SET current_version = ? WHERE id = ?`, id, entityId);
  const row: VersionRow = {
    id,
    entity_type: type,
    entity_id: entityId,
    number,
    body,
    actor_kind: actor.kind,
    connection_id: actor.connectionId ?? null,
    connection_name: actor.connectionName ?? null,
    claimed_role: actor.role ?? null,
    agent: actor.agent ?? null,
    note: note ?? null,
    rollback_of: rollbackOf ?? null,
    created_at: at,
  };
  for (const h of versionHooks) h(db, actor, row, previousBody);
  return row;
}

export function currentBody(db: DB, versionId: number | null | undefined): string {
  if (!versionId) return '';
  return get<{ body: string }>(db, 'SELECT body FROM version WHERE id = ?', versionId)?.body ?? '';
}

export function listVersions(db: DB, type: VersionedType, entityId: string, limit = 50, before?: number): VersionRow[] {
  return all<VersionRow>(
    db,
    `SELECT id, entity_type, entity_id, number, '' AS body, actor_kind, connection_id, connection_name, claimed_role, agent, note,
       (SELECT t.number FROM version t WHERE t.id = version.rollback_of) AS rollback_of, created_at
     FROM version WHERE entity_type = ? AND entity_id = ? ${before ? 'AND number < ?' : ''} ORDER BY number DESC LIMIT ?`,
    ...(before ? [type, entityId, before, limit] : [type, entityId, limit]),
  );
}

export function getVersion(db: DB, type: VersionedType, entityId: string, number: number): VersionRow {
  const v = get<VersionRow>(db, 'SELECT * FROM version WHERE entity_type = ? AND entity_id = ? AND number = ?', type, entityId, number);
  if (!v) throw notFound('version', `${type}/${entityId}#${number}`);
  return v;
}

// ---------- search index ----------

export function indexEntity(db: DB, memberId: string, type: string, id: string, title: string, body: string): void {
  run(db, 'DELETE FROM search_fts WHERE entity_type = ? AND entity_id = ?', type, id);
  // U+0001 and U+0002 mark matches in search snippets, so they are kept out of the index.
  const clean = (t: string) => t.replace(/[\u0001\u0002]/g, ' ');
  run(db, 'INSERT INTO search_fts (entity_type, entity_id, member_id, title, body) VALUES (?,?,?,?,?)', type, id, memberId, clean(title), clean(body));
}

export function unindexEntity(db: DB, type: string, id: string): void {
  run(db, 'DELETE FROM search_fts WHERE entity_type = ? AND entity_id = ?', type, id);
}

/** Turns free text into a safe FTS5 query: every token becomes a quoted prefix term (implicit AND). */
export function ftsQuery(text: string): string | null {
  const tokens = text.match(/[\p{L}\p{N}_]+/gu);
  if (!tokens || tokens.length === 0) return null;
  return tokens
    .slice(0, 12)
    .map((t) => `"${t.replace(/"/g, '')}"*`)
    .join(' ');
}

// ---------- idempotency ----------

export function idempotent<T>(db: DB, memberId: string, key: string | undefined, operation: string, fn: () => T): T {
  if (!key) return fn();
  const prev = get<{ operation: string; response: string }>(db, 'SELECT operation, response FROM idempotency WHERE member_id = ? AND key = ?', memberId, key);
  if (prev) {
    if (prev.operation !== operation) throw new DomainError('conflict', `idempotency key "${key}" was already used for a different operation (${prev.operation})`);
    return JSON.parse(prev.response) as T;
  }
  const out = fn();
  run(db, 'INSERT INTO idempotency (member_id, key, operation, response, created_at) VALUES (?,?,?,?,?)', memberId, key, operation, JSON.stringify(out), now());
  return out;
}

export function currentVersionNumber(db: DB, versionRowId: number | null | undefined): number {
  if (!versionRowId) return 0;
  return get<{ number: number }>(db, 'SELECT number FROM version WHERE id = ?', versionRowId)?.number ?? 0;
}

export function checkRev(
  entity: string,
  id: string,
  current: number,
  expected: number | undefined,
  opts?: { version?: number; versionField?: string; revField?: string },
): void {
  const versionField = opts?.versionField ?? 'version';
  const revField = opts?.revField ?? 'rev';
  const version = opts?.version;
  if (expected === undefined) {
    const hint =
      version !== undefined && version > 0
        ? `read it first and pass its current ${revField} (now ${current}), not ${versionField} (now ${version})`
        : `read it first and pass its current ${revField} (now ${current})`;
    throw new DomainError('invalid', `${revField} is required when updating ${entity} ${id}: ${hint}`, { current_rev: current, ...(version !== undefined ? { current_version: version } : {}) });
  }
  if (expected !== current) {
    if (version !== undefined && version > 0 && expected === version) {
      throw new DomainError(
        'conflict',
        `${entity} ${id}: you passed ${versionField} ${expected} as ${revField}, but updates require the conflict-check field ${revField} (currently ${current}), not ${versionField} (currently ${version}). Read the item again and pass ${revField}.`,
        { current_rev: current, current_version: version, version_field: versionField },
      );
    }
    throw new DomainError('conflict', `${entity} ${id} was changed by someone else: your ${revField} ${expected}, current ${revField} ${current}. Read it again, merge your change and retry.`, {
      current_rev: current,
    });
  }
}

export function actorLabel(r: { actor_kind?: string | null; connection_name?: string | null; claimed_role?: string | null; agent?: string | null }): string {
  if (r.actor_kind === 'owner') return 'owner';
  if (r.actor_kind === 'system') return 'system';
  // "Grok: ada as developer" when the caller named its agent, "Grok as developer" when it did not.
  const conn = r.agent ? `${r.connection_name || 'agent'}: ${r.agent}` : r.connection_name || 'agent';
  return r.claimed_role ? `${conn} as ${r.claimed_role}` : conn;
}
/** SQL for the present short name behind a recorded one: a former short name gives its agent's current one (#457). */
export const currentSlugSql = (member: string, slug: string) =>
  `COALESCE((SELECT x.slug FROM agent_slug_alias al JOIN agent x ON x.id = al.agent_id WHERE al.member_id = ${member} AND al.slug = ${slug}), ${slug})`;

/** The present short name behind a recorded one (#457). */
export function currentSlug(db: DB, memberId: string, slug: string): string {
  return get<{ slug: string }>(db, 'SELECT x.slug FROM agent_slug_alias al JOIN agent x ON x.id = al.agent_id WHERE al.member_id = ? AND al.slug = ?', memberId, slug)?.slug ?? slug;
}

