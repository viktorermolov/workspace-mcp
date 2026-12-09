import { agentLabel } from './agent-label.ts';

/**
 * The sync line of a document (redesign spec 3.9, #443): "Synced by Ada · Grok, 2 days ago" while an agent keeps
 * its copy current, and the warning "Not synced for 21 days" once no agent has saved it for
 * `SYNC_STALE_DAYS` days. The server decides staleness (`sync_stale`, with the same 14-day constant); this
 * module only words it.
 */
export const SYNC_STALE_DAYS = 14;
const DAY_MS = 86_400_000;

/** Who did something, as the server sends it (`synced_by`, `updated_by`, `stage_updated_by`). */
export interface Actor {
  kind: string;
  agent: string | null;
  name: string | null;
  platform: string | null;
}

/** "you", "the system", or the agent as everywhere else ("Ada · Grok"). `start` capitalises a fallback. */
export function actorName(a: Actor | null | undefined, { start = false }: { start?: boolean } = {}): string | null {
  if (!a) return null;
  if (a.kind === 'owner') return start ? 'You' : 'you';
  if (a.kind === 'system') return start ? 'The system' : 'the system';
  return agentLabel(a.name, a.agent, a.platform, { start });
}

export interface SyncFacts {
  synced_at: string | null;
  synced_by: Actor | null;
  sync_stale: boolean;
}

export type SyncState =
  | { kind: 'never' }
  | { kind: 'synced'; who: string; at: string }
  | { kind: 'stale'; days: number; who: string; at: string };

/** Whole days since `at`, never less than the threshold when the server says the copy is stale. */
export function daysSince(at: string, now = Date.now()): number {
  return Math.max(0, Math.floor((now - Date.parse(at)) / DAY_MS));
}

export function syncState(d: SyncFacts, now = Date.now()): SyncState {
  if (!d.synced_at) return { kind: 'never' };
  const who = actorName(d.synced_by) ?? 'an agent';
  if (d.sync_stale) return { kind: 'stale', days: Math.max(SYNC_STALE_DAYS, daysSince(d.synced_at, now)), who, at: d.synced_at };
  return { kind: 'synced', who, at: d.synced_at };
}

export function staleWarning(days: number): string {
  return `Not synced for ${days} ${days === 1 ? 'day' : 'days'}`;
}

/** What a text is attached to, as the Documents list and pages name it. */
export type Attachment = { type: 'workspace' } | { type: 'project' | 'role'; id?: string; slug?: string; name?: string; archived?: boolean };

export function attachedLabel(a: Attachment): string {
  if (a.type === 'workspace') return 'Workspace';
  const name = a.name ?? a.slug ?? '';
  return `${a.type === 'project' ? 'Project' : 'Role'}: ${name}`;
}

/** The Type filter of the Documents page (spec 3.11). */
export type DocumentsType = 'all' | 'rules' | 'instructions' | 'documents';
export const DOCUMENT_TYPES: { id: DocumentsType; label: string }[] = [
  { id: 'all', label: 'All' },
  { id: 'rules', label: 'Working rules' },
  { id: 'instructions', label: 'Role instructions' },
  { id: 'documents', label: 'Documents' },
];

export interface DocumentsFilter {
  type: DocumentsType;
  /** A project slug, or '' for every project. */
  project: string;
  archived: boolean;
}

export function parseDocumentsFilter(query: URLSearchParams): DocumentsFilter {
  const raw = query.get('type');
  const type = DOCUMENT_TYPES.some((t) => t.id === raw) ? (raw as DocumentsType) : 'all';
  return { type, project: query.get('project') ?? '', archived: query.get('archived') === '1' };
}

export function documentsHref(f: DocumentsFilter): string {
  const q = new URLSearchParams();
  if (f.type !== 'all') q.set('type', f.type);
  if (f.project) q.set('project', f.project);
  if (f.archived) q.set('archived', '1');
  const s = q.toString();
  return s ? `/documents?${s}` : '/documents';
}

/** How many filters differ from the defaults, for the phone's "Filters (n)" button. */
export function documentsFilterCount(f: DocumentsFilter): number {
  return (f.type !== 'all' ? 1 : 0) + (f.project ? 1 : 0) + (f.archived ? 1 : 0);
}

/** A row of the Documents list, as `GET /api/owner/documents` sends it. */
export interface DocumentsRow extends SyncFacts {
  type: 'rules' | 'instruction' | 'document';
  id: string;
  slug: string | null;
  title: string;
  kind: string | null;
  is_default: boolean;
  attached_to: Attachment;
  version: number;
  updated_at: string;
  updated_by: Actor | null;
  archived: boolean;
}

/** The page each row opens: the rules page, the role's documentation, or the document. */
export function documentsRowHref(r: Pick<DocumentsRow, 'type' | 'id' | 'slug' | 'is_default'>): string {
  if (r.type === 'rules') return r.is_default ? '/rules' : `/rules/${encodeURIComponent(r.id)}`;
  if (r.type === 'instruction') return `/roles/${encodeURIComponent(r.slug ?? r.id)}`;
  return `/documents/${encodeURIComponent(r.id)}`;
}

/** The kind of text a row is, in words. */
export function documentsRowType(r: Pick<DocumentsRow, 'type' | 'kind' | 'is_default'>): string {
  if (r.type === 'rules') return r.is_default ? 'Working rules' : 'Rules set';
  if (r.type === 'instruction') return 'Role instruction';
  return r.kind ? `Document · ${r.kind}` : 'Document';
}

export const DOCUMENTS_EMPTY = 'No documents yet. Agents add them with save_document, or use New document.';
export const DOCUMENTS_NO_MATCH = 'Nothing matches these filters.';

/**
 * The empty-state sentence of the Documents page (spec 3.11), or null when there is none to show. The
 * workspace's working rules always have a row (its default set exists from the start, even before anything is
 * written), so "no documents yet" is about documents: under All or Documents, with no project chosen and
 * archived texts hidden, a list without a single document says it, below any rules and instruction rows.
 * Any other list that comes back empty says the filters hide everything.
 */
export function documentsEmpty(f: DocumentsFilter, rows: Pick<DocumentsRow, 'type'>[]): string | null {
  if (rows.some((r) => r.type === 'document')) return null;
  if ((f.type === 'all' || f.type === 'documents') && !f.project && !f.archived) return DOCUMENTS_EMPTY;
  return rows.length ? null : DOCUMENTS_NO_MATCH;
}
