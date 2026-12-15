import { all, get, type DB } from '../db/db.ts';
import { currentSlug } from '../domain/core.ts';
import {
  actorFromRef,
  documentSyncCutoff,
  documentSyncStale,
  documentView,
  findProject,
  requireRole,
  type DocumentRow,
  type StageSetter,
} from '../domain/entities.ts';

/**
 * Owner views of the texts agents work from (redesign spec 3.9 and 3.11, #443): the Documents list with its
 * Type and Project filters, who last changed each text, and a role's documentation (its instruction and
 * every document attached to it) in one request.
 */

/** Who wrote a version: the owner, the system or an agent, with the agent's display name and platform. */
export type VersionAuthor = StageSetter;

/** The author of the version a row points at, or null when the text has no version yet. */
export function versionAuthor(db: DB, memberId: string, versionRowId: number | null): VersionAuthor | null {
  if (!versionRowId) return null;
  const v = get<{ actor_kind: 'owner' | 'agent' | 'system'; agent: string | null; connection_name: string | null; created_at: string }>(
    db,
    'SELECT actor_kind, agent, connection_name, created_at FROM version WHERE id = ?',
    versionRowId,
  );
  if (!v) return null;
  if (v.actor_kind !== 'agent') return { kind: v.actor_kind, agent: null, name: null, platform: null };
  const a = v.agent
    ? get<{ name: string; platform: string | null }>(
        db,
        'SELECT a.name, c.name AS platform FROM agent a LEFT JOIN connection c ON c.client_id = a.client_id WHERE a.member_id = ? AND a.slug = ?',
        memberId,
        currentSlug(db, memberId, v.agent),
      )
    : undefined;
  return { kind: 'agent', agent: v.agent, name: a?.name ?? null, platform: a?.platform ?? v.connection_name };
}

function versionInfo(db: DB, versionRowId: number | null): { number: number; created_at: string } | null {
  if (!versionRowId) return null;
  return get<{ number: number; created_at: string }>(db, 'SELECT number, created_at FROM version WHERE id = ?', versionRowId) ?? null;
}

export type DocumentListType = 'all' | 'rules' | 'instructions' | 'documents';

/** What a text is attached to: the workspace, a project or a role ("Project: Acme", "Role: Builder"). */
export type Attachment = { type: 'workspace' } | { type: 'project' | 'role'; id: string; slug: string; name: string; archived: boolean };

export interface DocumentListRow {
  /** `rules`, `instruction` (a role's instruction) or `document`. */
  type: 'rules' | 'instruction' | 'document';
  /** The rules set, role or document id. */
  id: string;
  /** The role slug for an instruction, the rules slug for a set; null for a document. */
  slug: string | null;
  title: string;
  /** A document's kind (note, spec, …); null for rules and instructions. */
  kind: string | null;
  /** True for the workspace's default working rules. */
  is_default: boolean;
  attached_to: Attachment;
  version: number;
  updated_at: string;
  /** Who wrote the current version; null when there is none. */
  updated_by: VersionAuthor | null;
  /** Documents only (#443): when an agent last saved it, who, and whether that was too long ago. */
  synced_at: string | null;
  synced_by: VersionAuthor | null;
  sync_stale: boolean;
  archived: boolean;
}

function attachment(db: DB, type: 'workspace' | 'project' | 'role', id: string | null): Attachment {
  if (type === 'workspace' || !id) return { type: 'workspace' };
  const row = get<{ slug: string; name: string; archived_at: string | null }>(db, `SELECT slug, name, archived_at FROM ${type} WHERE id = ?`, id);
  return { type, id, slug: row?.slug ?? id, name: row?.name ?? id, archived: !!row?.archived_at };
}

/**
 * Every text agents work from, for the Documents page (spec 3.11): working rules sets, role instructions and
 * documents, newest change first. `type` narrows to one kind; `project` (a slug or id) to the project's
 * documents, its rules sets and the instructions of roles bound to it. Archived documents, archived roles and
 * the rules sets of archived projects are listed only with `includeArchived`. A role with no instruction yet
 * is not listed: there is nothing to read.
 */
export function ownerDocumentList(
  db: DB,
  memberId: string,
  opts: { type?: string; project?: string; includeArchived?: boolean } = {},
): { items: DocumentListRow[]; project: { id: string; slug: string; name: string } | null } {
  const type: DocumentListType = opts.type === 'rules' || opts.type === 'instructions' || opts.type === 'documents' ? opts.type : 'all';
  const project = opts.project ? findProject(db, memberId, opts.project) : undefined;
  // An unknown project matches nothing rather than everything.
  const projectId = opts.project ? (project?.id ?? '\u0000') : null;
  const archived = !!opts.includeArchived;
  const items: DocumentListRow[] = [];
  const cutoff = documentSyncCutoff();

  if (type === 'all' || type === 'rules') {
    const sets = all<{ id: string; slug: string; title: string; project_id: string | null; is_default: number; current_version: number | null; updated_at: string; archived_at: string | null; project_archived: number | null }>(
      db,
      `SELECT r.id, r.slug, r.title, r.project_id, r.is_default, r.current_version, r.updated_at, r.archived_at,
              (SELECT p.archived_at IS NOT NULL FROM project p WHERE p.id = r.project_id) AS project_archived
         FROM rules r WHERE r.member_id = ? ${projectId ? 'AND r.project_id = ?' : ''}`,
      ...(projectId ? [memberId, projectId] : [memberId]),
    );
    for (const r of sets) {
      if (!archived && (r.project_archived || r.archived_at)) continue;
      const v = versionInfo(db, r.current_version);
      items.push({
        type: 'rules',
        id: r.id,
        slug: r.slug,
        title: r.title,
        kind: null,
        is_default: r.is_default === 1,
        attached_to: attachment(db, r.project_id ? 'project' : 'workspace', r.project_id),
        version: v?.number ?? 0,
        updated_at: v?.created_at ?? r.updated_at,
        updated_by: versionAuthor(db, memberId, r.current_version),
        synced_at: null,
        synced_by: null,
        sync_stale: false,
        archived: !!r.project_archived || !!r.archived_at,
      });
    }
  }

  if (type === 'all' || type === 'instructions') {
    const roles = all<{ id: string; slug: string; name: string; current_version: number | null; updated_at: string; archived_at: string | null }>(
      db,
      `SELECT r.id, r.slug, r.name, r.current_version, r.updated_at, r.archived_at FROM role r
        WHERE r.member_id = ? AND r.current_version IS NOT NULL ${archived ? '' : 'AND r.archived_at IS NULL'}
          ${projectId ? 'AND EXISTS (SELECT 1 FROM role_binding b WHERE b.role_id = r.id AND b.project_id = ?)' : ''}`,
      ...(projectId ? [memberId, projectId] : [memberId]),
    );
    for (const r of roles) {
      const v = versionInfo(db, r.current_version);
      items.push({
        type: 'instruction',
        id: r.id,
        slug: r.slug,
        title: r.name,
        kind: null,
        is_default: false,
        attached_to: { type: 'role', id: r.id, slug: r.slug, name: r.name, archived: !!r.archived_at },
        version: v?.number ?? 0,
        updated_at: v?.created_at ?? r.updated_at,
        updated_by: versionAuthor(db, memberId, r.current_version),
        synced_at: null,
        synced_by: null,
        sync_stale: false,
        archived: !!r.archived_at,
      });
    }
  }

  if (type === 'all' || type === 'documents') {
    const docs = all<DocumentRow>(
      db,
      `SELECT d.* FROM document d WHERE d.member_id = ? ${archived ? '' : 'AND d.archived_at IS NULL'}
        ${projectId ? "AND d.scope_type = 'project' AND d.scope_id = ?" : ''}`,
      ...(projectId ? [memberId, projectId] : [memberId]),
    );
    for (const d of docs) {
      const v = versionInfo(db, d.current_version);
      items.push({
        type: 'document',
        id: d.id,
        slug: null,
        title: d.title,
        kind: d.kind,
        is_default: false,
        attached_to: attachment(db, d.scope_type, d.scope_id),
        version: v?.number ?? 0,
        updated_at: d.updated_at,
        updated_by: versionAuthor(db, memberId, d.current_version),
        synced_at: d.synced_at,
        synced_by: actorFromRef(db, memberId, d.synced_by),
        sync_stale: !!d.synced_at && !d.archived_at && d.synced_at < cutoff,
        archived: !!d.archived_at,
      });
    }
  }

  items.sort((a, b) => b.updated_at.localeCompare(a.updated_at) || a.title.localeCompare(b.title) || a.id.localeCompare(b.id));
  return { items, project: project ? { id: project.id, slug: project.slug, name: project.name } : null };
}

/** The owner's extras on a document view: who wrote the current version, and the name of what it is attached to. */
export function ownerDocumentExtras(db: DB, memberId: string, id: string) {
  const d = get<DocumentRow>(db, 'SELECT * FROM document WHERE member_id = ? AND id = ?', memberId, id);
  if (!d) return {};
  return { updated_by: versionAuthor(db, memberId, d.current_version), attached: attachment(db, d.scope_type, d.scope_id) };
}

/** The owner's extras on a rules set view: who wrote the current version. */
export function ownerRulesExtras(db: DB, memberId: string, id: string) {
  const r = get<{ current_version: number | null }>(db, 'SELECT current_version FROM rules WHERE member_id = ? AND id = ?', memberId, id);
  return { updated_by: versionAuthor(db, memberId, r?.current_version ?? null) };
}

/**
 * A role's documentation in one request (spec 3.9): who wrote its current instruction and when, whether it is
 * an orchestrator, and every document attached to it, rendered by the page, each with its sync line.
 * Archived documents are left out.
 */
export function roleDocumentation(db: DB, memberId: string, ref: string) {
  const r = requireRole(db, memberId, ref);
  const v = versionInfo(db, r.current_version);
  const docs = all<DocumentRow>(
    db,
    "SELECT * FROM document WHERE member_id = ? AND scope_type = 'role' AND scope_id = ? AND archived_at IS NULL ORDER BY title COLLATE NOCASE, id",
    memberId,
    r.id,
  );
  return {
    orchestrator: r.edit_any === 1,
    instruction_updated_at: v?.created_at ?? null,
    instruction_updated_by: versionAuthor(db, memberId, r.current_version),
    documents: docs.map((d) => ({ ...documentView(db, d), updated_by: versionAuthor(db, memberId, d.current_version) })),
    documents_stale: docs.filter((d) => documentSyncStale(d)).length,
  };
}
