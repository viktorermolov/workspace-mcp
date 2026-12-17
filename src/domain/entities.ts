import { all, get, now, run, tx, type DB } from '../db/db.ts';
import {
  addVersion,
  checkLen,
  checkRev,
  currentBody,
  currentSlug,
  currentVersionNumber,
  DomainError,
  idempotent,
  indexEntity,
  invalid,
  LIMITS,
  newId,
  notFound,
  recordEvent,
  slugify,
  unindexEntity,
  type Actor,
} from './core.ts';
import { purgeReviewData, recordSetupNotesChange, ensureSetupNotesHistory } from './reviews.ts';
import { assertCanChangeDocument, assertCanEdit, assertCanEditEntity, assertOwnerOrOrchestrator, documentOwnerRoleId, hasOrchestrator, ownerSlug, withOwnerRole } from './access.ts';
import { fileLinksText, normalizeFileLinks, parseFileLinks, storeFileLinks, type FileLinkInput } from './files.ts';

// ---------- members ----------

export interface Member {
  id: string;
  user_id: string | null;
  name: string;
  is_owner: number;
  last_review_event_id: number;
  last_visit_at: string | null;
}

export function ownerMember(db: DB): Member | undefined {
  return get<Member>(db, 'SELECT * FROM member WHERE is_owner = 1 ORDER BY created_at LIMIT 1');
}

export function memberByUser(db: DB, userId: string): Member | undefined {
  return get<Member>(db, 'SELECT * FROM member WHERE user_id = ?', userId);
}

/** The owner member always exists so agents can fill the workspace before the passkey is registered. */
export function ensureOwnerMember(db: DB): Member {
  const m = ownerMember(db);
  if (m) return m;
  const id = newId('mem');
  const at = now();
  run(db, 'INSERT INTO member (id, user_id, name, is_owner, created_at) VALUES (?,?,?,1,?)', id, null, 'Owner', at);
  run(
    db,
    `INSERT INTO rules (id, member_id, slug, title, project_id, is_default, current_version, rev, created_at, updated_at)
     VALUES (?, ?, 'working-rules', 'Working rules', NULL, 1, NULL, 1, ?, ?)`,
    newId('rul'),
    id,
    at,
    at,
  );
  return ownerMember(db)!;
}

// ---------- working rules ----------

export interface RulesRow {
  id: string;
  member_id: string;
  slug: string;
  title: string;
  project_id: string | null;
  is_default: number;
  current_version: number | null;
  rev: number;
  archived_at: string | null;
  created_at: string;
  updated_at: string;
}

/** Looks up a rules set by id or slug, or the member's default set when ref is omitted. */
export function findRules(db: DB, memberId: string, ref?: string): RulesRow | undefined {
  if (!ref) return get<RulesRow>(db, 'SELECT * FROM rules WHERE member_id = ? AND is_default = 1', memberId);
  return get<RulesRow>(db, 'SELECT * FROM rules WHERE member_id = ? AND (id = ? OR slug = ?)', memberId, ref, ref);
}

export function requireRules(db: DB, memberId: string, ref?: string): RulesRow {
  const r = findRules(db, memberId, ref);
  if (!r) throw notFound('working rules', ref ?? memberId);
  return r;
}

export function rulesView(db: DB, r: RulesRow) {
  const v = r.current_version ? get<{ number: number }>(db, 'SELECT number FROM version WHERE id = ?', r.current_version) : undefined;
  const project = r.project_id ? (get<{ slug: string }>(db, 'SELECT slug FROM project WHERE id = ?', r.project_id)?.slug ?? null) : null;
  return {
    id: r.id,
    slug: r.slug,
    title: r.title,
    project,
    is_default: r.is_default === 1,
    text: currentBody(db, r.current_version),
    rev: r.rev,
    version: v?.number ?? 0,
    archived: !!r.archived_at,
    updated_at: r.updated_at,
  };
}

export function getRules(db: DB, memberId: string, ref?: string) {
  return rulesView(db, requireRules(db, memberId, ref));
}

/** Active rules sets; archived ones only with includeArchived. */
export function listRules(db: DB, memberId: string, opts: { projectId?: string; includeArchived?: boolean } = {}): RulesRow[] {
  const arch = opts.includeArchived ? '' : 'AND archived_at IS NULL';
  if (opts.projectId) {
    return all<RulesRow>(db, `SELECT * FROM rules WHERE member_id = ? AND project_id = ? ${arch} ORDER BY slug`, memberId, opts.projectId);
  }
  return all<RulesRow>(db, `SELECT * FROM rules WHERE member_id = ? ${arch} ORDER BY is_default DESC, slug`, memberId);
}

/**
 * The rules set with this slug is the short version of the working rules: task instructions carry it in place
 * of the full rules (decision 0014). It stays global, like the default set.
 */
export const SHORT_RULES_SLUG = 'short';
const SHORT_RULES_GLOBAL = `the short working rules (slug "${SHORT_RULES_SLUG}") stay global; they cannot be attached to a project`;

function checkRulesSlug(slug: string): void {
  if (!/^[a-z0-9][a-z0-9-]{0,59}$/.test(slug)) throw invalid('slug must be lowercase letters, digits and dashes (max 60)');
}

export function updateRules(
  db: DB,
  actor: Actor,
  input: { text?: string; rev?: number; note?: string; id?: string; slug?: string; title?: string; project?: string | null },
) {
  checkLen('text', input.text, LIMITS.instruction);
  checkLen('title', input.title, LIMITS.title);
  if (input.slug !== undefined) checkRulesSlug(input.slug);
  return tx(db, () => {
    // Rules have no owning role; only the owner or a role with edit_any may change a set.
    assertCanEdit(db, actor, null, { rules: true });
    const byId = input.id ? findRules(db, actor.memberId, input.id) : undefined;
    if (input.id && !byId) throw notFound('working rules', input.id);
    let existing: RulesRow | undefined;
    if (byId) existing = byId;
    else if (input.slug) existing = findRules(db, actor.memberId, input.slug);
    else existing = findRules(db, actor.memberId);

    if (existing?.archived_at) throw invalid(`rules set "${existing.slug}" is archived; restore it with archive (restore=true) before changing it`);

    if (!existing) {
      if (!input.slug) throw invalid('slug is required to create a rules set');
      if (input.text === undefined) throw invalid('text is required to create a rules set');
      const title = (input.title ?? '').trim() || input.slug;
      const projectId = input.project ? requireProject(db, actor.memberId, input.project).id : null;
      if (input.slug === SHORT_RULES_SLUG && projectId) throw invalid(SHORT_RULES_GLOBAL);
      const id = newId('rul');
      const at = now();
      run(
        db,
        `INSERT INTO rules (id, member_id, slug, title, project_id, is_default, current_version, rev, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, 0, NULL, 1, ?, ?)`,
        id,
        actor.memberId,
        input.slug,
        title,
        projectId,
        at,
        at,
      );
      const v = addVersion(db, actor, 'rules', id, input.text, input.note);
      recordEvent(db, actor, 'rules', id, 'rules.updated', `${title} created at version ${v.number}`, { version: v.number, note: input.note ?? null });
      return { ...getRules(db, actor.memberId, id), unchanged: false };
    }

    const current = rulesView(db, existing);
    const textChanging = input.text !== undefined && input.text !== current.text;
    const titleNext = input.title !== undefined ? input.title.trim() || existing.title : existing.title;
    const slugNext = input.slug !== undefined ? input.slug : existing.slug;
    let projectId = existing.project_id;
    if (input.project !== undefined) {
      if (existing.is_default && input.project) {
        throw invalid('the default working rules stay global; they cannot be attached to a project');
      }
      projectId = input.project ? requireProject(db, actor.memberId, input.project).id : null;
    }
    if (slugNext === SHORT_RULES_SLUG && projectId) throw invalid(SHORT_RULES_GLOBAL);
    const metaChanging = titleNext !== existing.title || slugNext !== existing.slug || projectId !== existing.project_id;

    if (current.version > 0 || input.rev !== undefined) {
      // The first text needs no rev (there is nothing to overwrite); every later change does.
      if (textChanging || metaChanging || input.text !== undefined) {
        checkRev('working rules', 'rules', current.rev, input.rev, {
          version: current.version,
          versionField: 'version (working_rules_version in start)',
          revField: 'rev (working_rules_rev in start)',
        });
      }
    }

    if (!textChanging && !metaChanging) return { ...current, unchanged: true };

    if (slugNext !== existing.slug) {
      const taken = findRules(db, actor.memberId, slugNext);
      if (taken && taken.id !== existing.id) {
        throw new DomainError('conflict', `a rules set with slug "${slugNext}" already exists`, { id: taken.id, slug: slugNext });
      }
    }

    if (textChanging) addVersion(db, actor, 'rules', existing.id, input.text!, input.note);
    run(
      db,
      'UPDATE rules SET slug = ?, title = ?, project_id = ?, rev = rev + 1, updated_at = ? WHERE id = ?',
      slugNext,
      titleNext,
      projectId,
      now(),
      existing.id,
    );
    const after = getRules(db, actor.memberId, existing.id);
    recordEvent(
      db,
      actor,
      'rules',
      existing.id,
      'rules.updated',
      textChanging ? `${after.title} updated to version ${after.version}` : `${after.title} updated`,
      {
        ...(textChanging ? { version: after.version } : {}),
        note: input.note ?? null,
        before: {
          ...(existing.title !== after.title ? { title: existing.title } : {}),
          ...(existing.slug !== after.slug ? { slug: existing.slug } : {}),
          ...(existing.project_id !== projectId ? { project_id: existing.project_id } : {}),
          ...(textChanging ? { version: current.version } : {}),
        },
        after: {
          ...(existing.title !== after.title ? { title: after.title } : {}),
          ...(existing.slug !== after.slug ? { slug: after.slug } : {}),
          ...(existing.project_id !== projectId ? { project_id: projectId } : {}),
          ...(textChanging ? { version: after.version } : {}),
        },
      },
    );
    return { ...after, unchanged: false };
  });
}

// ---------- roles ----------

export interface RoleRow {
  id: string;
  member_id: string;
  slug: string;
  name: string;
  area: string;
  setup_notes: string;
  current_version: number | null;
  rev: number;
  edit_any: number;
  parent_id: string | null;
  archived_at: string | null;
  created_at: string;
  updated_at: string;
}

export function findRole(db: DB, memberId: string, ref: string, includeArchived = true): RoleRow | undefined {
  return get<RoleRow>(
    db,
    `SELECT * FROM role WHERE member_id = ? AND (id = ? OR slug = ?) ${includeArchived ? '' : 'AND archived_at IS NULL'}`,
    memberId,
    ref,
    ref,
  );
}

export function requireRole(db: DB, memberId: string, ref: string): RoleRow {
  const r = findRole(db, memberId, ref);
  if (!r) throw notFound('role', ref);
  return r;
}

export function roleLinks(db: DB, roleId: string) {
  return all<{ id: string; from_role_id: string; to_role_id: string; type: string; from_slug: string; to_slug: string }>(
    db,
    `SELECT l.id, l.from_role_id, l.to_role_id, l.type, f.slug AS from_slug, t.slug AS to_slug
     FROM role_link l JOIN role f ON f.id = l.from_role_id JOIN role t ON t.id = l.to_role_id
     WHERE l.from_role_id = ? OR l.to_role_id = ? ORDER BY l.created_at`,
    roleId,
    roleId,
  );
}

function bindingTarget(db: DB, memberId: string, table: 'project' | 'agent', ref: string | null): string | null {
  if (ref === null) return null;
  const target = get<{ id: string }>(db, `SELECT id FROM ${table} WHERE member_id = ? AND (id = ? OR slug = ?) AND archived_at IS NULL`, memberId, ref, ref);
  if (!target) throw notFound(`active ${table}`, ref);
  return target.id;
}

function saveRoleBinding(db: DB, actor: Actor, roleId: string, input: SaveRoleInput): string[] {
  if (input.project === undefined && input.bound_agent === undefined) return [];
  const before = get<{ project_id: string | null; agent_id: string | null }>(db, 'SELECT project_id, agent_id FROM role_binding WHERE role_id = ?', roleId);
  const previousProject = before?.project_id ?? null;
  const previousAgent = before?.agent_id ?? null;
  const project = input.project === undefined ? previousProject : bindingTarget(db, actor.memberId, 'project', input.project);
  const agent = input.bound_agent === undefined ? previousAgent : bindingTarget(db, actor.memberId, 'agent', input.bound_agent);
  const changed = [...(project !== previousProject ? ['project'] : []), ...(agent !== previousAgent ? ['bound_agent'] : [])];
  if (!changed.length) return changed;
  if (project === null && agent === null) run(db, 'DELETE FROM role_binding WHERE role_id = ?', roleId);
  else run(db, `INSERT INTO role_binding (role_id, project_id, agent_id) VALUES (?,?,?)
                 ON CONFLICT(role_id) DO UPDATE SET project_id = excluded.project_id, agent_id = excluded.agent_id`, roleId, project, agent);
  return changed;
}

function roleBindings(db: DB, roleId: string) {
  function target(table: 'project' | 'agent') {
    const row = get<{ id: string; slug: string; name: string; archived: number }>(db,
      `SELECT t.id, t.slug, t.name, t.archived_at IS NOT NULL AS archived
       FROM role_binding b JOIN ${table} t ON t.id = b.${table}_id WHERE b.role_id = ?`, roleId);
    return row ? { ...row, archived: !!row.archived } : null;
  }
  return { project: target('project'), bound_agent: target('agent') };
}

export function roleView(db: DB, r: RoleRow, withInstruction = true) {
  const v = r.current_version ? get<{ number: number }>(db, 'SELECT number FROM version WHERE id = ?', r.current_version) : undefined;
  return {
    id: r.id,
    slug: r.slug,
    name: r.name,
    area: r.area,
    setup_notes: r.setup_notes,
    ...(withInstruction ? { instruction: currentBody(db, r.current_version) } : {}),
    instruction_version: v?.number ?? 0,
    links: roleLinks(db, r.id).map((l) => ({ id: l.id, from: l.from_slug, to: l.to_slug, type: l.type })),
    parent: r.parent_id ? parentRef(db, r.parent_id) : null,
    ...roleBindings(db, r.id),
    edit_any: r.edit_any === 1,
    rev: r.rev,
    archived: !!r.archived_at,
    created_at: r.created_at,
    updated_at: r.updated_at,
  };
}

export interface SaveRoleInput {
  id?: string;
  rev?: number;
  name?: string;
  slug?: string;
  area?: string;
  instruction?: string;
  setup_notes?: string;
  links?: { to: string; type: string }[];
  parent?: string | null;
  project?: string | null;
  bound_agent?: string | null;
  note?: string;
  edit_any?: boolean;
  idempotency_key?: string;
}

function setRoleLinks(db: DB, actor: Actor, role: RoleRow, links: { to: string; type: string }[]): void {
  if (links.length > 50) throw invalid('at most 50 links per role');
  run(db, 'DELETE FROM role_link WHERE from_role_id = ?', role.id);
  for (const l of links) {
    checkLen('link type', l.type, 100);
    if (!l.type.trim()) throw invalid('link type must not be empty');
    const target = requireRole(db, actor.memberId, l.to);
    if (target.id === role.id) throw invalid('a role cannot link to itself');
    run(
      db,
      'INSERT OR IGNORE INTO role_link (id, member_id, from_role_id, to_role_id, type, created_at) VALUES (?,?,?,?,?,?)',
      newId('link'),
      actor.memberId,
      role.id,
      target.id,
      l.type.trim(),
      now(),
    );
  }
}

export function indexRole(db: DB, r: RoleRow): void {
  indexEntity(db, r.member_id, 'role', r.id, r.name, `${r.slug}\n${r.area}\n${currentBody(db, r.current_version)}`);
}


function roleSlugTaken(existing: RoleRow, slug: string): DomainError {
  if (existing.archived_at) {
    return new DomainError(
      'conflict',
      `a role with slug "${slug}" already exists and is archived (id ${existing.id}). Restore it, change its slug, or delete it permanently before reusing this slug.`,
      { id: existing.id, slug, archived: true },
    );
  }
  return new DomainError('conflict', `a role with slug "${slug}" already exists`);
}


export const MAX_ROLE_PARENT_DEPTH = 16;

function parentRef(db: DB, id: string): { id: string; slug: string; name: string } | null {
  const p = get<{ id: string; slug: string; name: string }>(db, 'SELECT id, slug, name FROM role WHERE id = ?', id);
  return p ?? null;
}

function resolveParentId(db: DB, memberId: string, ref: string | null | undefined): string | null {
  if (ref == null || ref === '') return null;
  const p = findRole(db, memberId, ref, true);
  if (!p) throw invalid(`parent role not found: ${ref}`);
  return p.id;
}

/** Longest downward path in edges from `rootId` (0 for a leaf or a role not yet inserted). */
function roleSubtreeHeight(db: DB, memberId: string, rootId: string): number {
  const rows = all<{ id: string; parent_id: string | null }>(db, 'SELECT id, parent_id FROM role WHERE member_id = ?', memberId);
  const byParent = new Map<string, string[]>();
  for (const r of rows) {
    if (!r.parent_id) continue;
    const list = byParent.get(r.parent_id) ?? [];
    list.push(r.id);
    byParent.set(r.parent_id, list);
  }
  let max = 0;
  const walk = (id: string, depth: number, seen: Set<string>) => {
    if (seen.has(id)) return;
    seen.add(id);
    if (depth > max) max = depth;
    for (const child of byParent.get(id) ?? []) walk(child, depth + 1, seen);
  };
  walk(rootId, 0, new Set());
  return max;
}

/** Walk ancestors of `startId` (inclusive) inside the current transaction, scoped to this workspace. */
function roleAncestorChain(db: DB, memberId: string, startId: string): { ids: string[]; hitCeiling: boolean } {
  const ids: string[] = [];
  const seen = new Set<string>();
  let cur: string | null = startId;
  while (cur) {
    if (seen.has(cur)) return { ids, hitCeiling: false };
    seen.add(cur);
    ids.push(cur);
    if (ids.length > MAX_ROLE_PARENT_DEPTH) return { ids, hitCeiling: true };
    const row: { parent_id: string | null } | undefined = get(db, 'SELECT parent_id FROM role WHERE id = ? AND member_id = ?', cur, memberId);
    if (!row) break;
    cur = row.parent_id;
  }
  return { ids, hitCeiling: false };
}

function assertRoleParent(db: DB, memberId: string, roleId: string, parentId: string): void {
  if (roleId === parentId) throw invalid('a role cannot be its own parent');
  const parent = get<{ member_id: string; archived_at: string | null; slug: string }>(
    db,
    'SELECT member_id, archived_at, slug FROM role WHERE id = ?',
    parentId,
  );
  if (!parent) throw invalid(`parent role not found: ${parentId}`);
  if (parent.member_id !== memberId) throw invalid('a role parent must belong to the same workspace');
  if (parent.archived_at) throw invalid(`parent role "${parent.slug}" is archived and cannot be set as a parent`);
  const { ids, hitCeiling } = roleAncestorChain(db, memberId, parentId);
  if (ids.includes(roleId)) throw invalid('this parent would create a cycle in the reporting tree');
  const height = roleSubtreeHeight(db, memberId, roleId);
  // ancestor depth of the new parent (ids.length, inclusive) + downward height of the moved subtree must be ≤ 16
  if (hitCeiling || ids.length + height > MAX_ROLE_PARENT_DEPTH) {
    throw invalid(`a role parent chain cannot be deeper than ${MAX_ROLE_PARENT_DEPTH} levels`);
  }
}

function parentEventData(db: DB, fromId: string | null, toId: string | null): { parent_from: string | null; parent_to: string | null } {
  return {
    parent_from: fromId ? (get<{ slug: string }>(db, 'SELECT slug FROM role WHERE id = ?', fromId)?.slug ?? fromId) : null,
    parent_to: toId ? (get<{ slug: string }>(db, 'SELECT slug FROM role WHERE id = ?', toId)?.slug ?? toId) : null,
  };
}

function parentSummary(name: string, fromSlug: string | null, toSlug: string | null): string {
  if (toSlug && fromSlug) return `Role "${name}" reports to ${toSlug} (was ${fromSlug})`;
  if (toSlug) return `Role "${name}" reports to ${toSlug}`;
  return `Role "${name}" no longer reports to ${fromSlug}`;
}

const ROLE_BINDINGS_MESSAGE = 'only the owner or the orchestrator can change role bindings';
const ROLE_CREATE_MESSAGE = 'only the owner or the orchestrator can create work types (roles) once the workspace has an orchestrator';

/** `agentRef` is the agent the caller named, as passed, so the orchestrator check sees a wrong name even in warning mode. */
export function saveRole(db: DB, actor: Actor, input: SaveRoleInput, agentRef?: string) {
  const bindingChange = input.project !== undefined || input.bound_agent !== undefined;
  if (bindingChange) assertOwnerOrOrchestrator(db, actor, ROLE_BINDINGS_MESSAGE, agentRef);
  checkLen('name', input.name, LIMITS.title);
  checkLen('area', input.area, LIMITS.shortText);
  checkLen('instruction', input.instruction, LIMITS.instruction);
  checkLen('setup_notes', input.setup_notes, LIMITS.text);
  if (input.slug !== undefined && !/^[a-z0-9][a-z0-9-]{0,59}$/.test(input.slug)) throw invalid('slug must be lowercase letters, digits and dashes (max 60)');
  if (input.edit_any !== undefined && actor.kind !== 'owner') {
    throw invalid('edit_any can only be set by the owner');
  }
  return tx(db, () => {
    if (!input.id) {
      if (actor.kind !== 'owner') {
        // Until the owner ticks an orchestrator, creating a work type goes through with a no_orchestrator warning,
        // as changing one does (decision 0014).
        if (hasOrchestrator(db, actor.memberId)) assertOwnerOrOrchestrator(db, actor, ROLE_CREATE_MESSAGE, agentRef);
        else assertCanEdit(db, actor, null, { what: 'role' });
      }
      return idempotent(db, actor.memberId, input.idempotency_key, 'save_role', () => {
        if (!input.name?.trim()) throw invalid('name is required to create a role');
        const slug = input.slug ?? slugify(input.name);
        const taken = findRole(db, actor.memberId, slug);
        if (taken) throw roleSlugTaken(taken, slug);
        const id = newId('role');
        const at = now();
        let parentId: string | null = null;
        if (input.parent) {
          assertCanEdit(db, actor, null, { parent: true });
          parentId = resolveParentId(db, actor.memberId, input.parent);
          if (parentId) assertRoleParent(db, actor.memberId, id, parentId);
        }
        run(
          db,
          'INSERT INTO role (id, member_id, slug, name, area, setup_notes, rev, edit_any, parent_id, created_at, updated_at) VALUES (?,?,?,?,?,?,1,?,?,?,?)',
          id,
          actor.memberId,
          slug,
          input.name.trim(),
          input.area ?? '',
          input.setup_notes ?? '',
          actor.kind === 'owner' && input.edit_any ? 1 : 0,
          parentId,
          at,
          at,
        );
        const bindings = saveRoleBinding(db, actor, id, input);
        if (input.setup_notes) ensureSetupNotesHistory(db, actor, id, input.setup_notes);
        let role = requireRole(db, actor.memberId, id);
        if (input.instruction) addVersion(db, actor, 'role', id, input.instruction, input.note);
        if (input.links) setRoleLinks(db, actor, role, input.links);
        role = requireRole(db, actor.memberId, id);
        indexRole(db, role);
        recordEvent(db, actor, 'role', id, 'role.created', `Role "${role.name}" created`, withOwnerRole(db, id, { slug, ...(bindings.length ? { changed: bindings } : {}) }));
        return roleView(db, role);
      });
    }
    const role = requireRole(db, actor.memberId, input.id);
    assertCanEdit(db, actor, role.id, { what: 'role' });
    // Binding the orchestrator role decides who is orchestrator: that stays with the owner.
    if (bindingChange && actor.kind !== 'owner' && role.edit_any === 1) {
      throw new DomainError('forbidden', 'only the owner can change the bindings of a role allowed to edit any item');
    }
    checkRev('role', role.slug, role.rev, input.rev, {
      version: currentVersionNumber(db, role.current_version),
      versionField: 'instruction_version',
    });
    const changed = saveRoleBinding(db, actor, role.id, input);
    const sets: string[] = [];
    const vals: unknown[] = [];
    let setupNotesPrevious: string | undefined;
    for (const f of ['name', 'area', 'setup_notes', 'slug'] as const) {
      const v = input[f];
      if (v !== undefined && v !== role[f]) {
        if (f === 'slug') {
          const other = findRole(db, actor.memberId, v);
          if (other && other.id !== role.id) throw roleSlugTaken(other, v);
        }
        if (f === 'name' && !v.trim()) throw invalid('name must not be empty');
        if (f === 'setup_notes') setupNotesPrevious = role.setup_notes;
        sets.push(`${f} = ?`);
        vals.push(v);
        changed.push(f);
      }
    }
    if (input.edit_any !== undefined && (input.edit_any ? 1 : 0) !== role.edit_any) {
      sets.push('edit_any = ?');
      vals.push(input.edit_any ? 1 : 0);
      changed.push('edit_any');
    }
    let instructionVersion: number | undefined;
    if (input.instruction !== undefined && input.instruction !== currentBody(db, role.current_version)) {
      instructionVersion = addVersion(db, actor, 'role', role.id, input.instruction, input.note).number;
      changed.push('instruction');
    }
    if (input.links) {
      const before = JSON.stringify(roleLinks(db, role.id).filter((l) => l.from_role_id === role.id).map((l) => [l.to_slug, l.type]));
      setRoleLinks(db, actor, role, input.links);
      const after = JSON.stringify(roleLinks(db, role.id).filter((l) => l.from_role_id === role.id).map((l) => [l.to_slug, l.type]));
      if (before !== after) changed.push('links');
    }
    let parentFromTo: { parent_from: string | null; parent_to: string | null } | undefined;
    if (input.parent !== undefined) {
      const nextParent = resolveParentId(db, actor.memberId, input.parent);
      if (nextParent !== (role.parent_id ?? null)) {
        assertCanEdit(db, actor, null, { parent: true });
        if (nextParent) assertRoleParent(db, actor.memberId, role.id, nextParent);
        sets.push('parent_id = ?');
        vals.push(nextParent);
        changed.push('parent');
        parentFromTo = parentEventData(db, role.parent_id, nextParent);
      }
    }
    if (changed.length === 0) return { ...roleView(db, role), unchanged: true };
    sets.push('rev = rev + 1', 'updated_at = ?');
    vals.push(now(), role.id);
    run(db, `UPDATE role SET ${sets.join(', ')} WHERE id = ?`, ...vals);
    if (setupNotesPrevious !== undefined) recordSetupNotesChange(db, actor, role.id, setupNotesPrevious, input.setup_notes ?? '');
    const updated = requireRole(db, actor.memberId, role.id);
    indexRole(db, updated);
    const before: Record<string, unknown> = {};
    const afterFields: Record<string, unknown> = {};
    const scalarBefore = { name: role.name, slug: role.slug, area: role.area, edit_any: role.edit_any === 1, setup_notes: { characters: role.setup_notes.length } };
    const scalarAfter = { name: updated.name, slug: updated.slug, area: updated.area, edit_any: updated.edit_any === 1, setup_notes: { characters: updated.setup_notes.length } };
    for (const key of ['name', 'slug', 'area', 'edit_any', 'setup_notes'] as const) {
      if (JSON.stringify(scalarBefore[key]) !== JSON.stringify(scalarAfter[key])) {
        before[key] = scalarBefore[key];
        afterFields[key] = scalarAfter[key];
      }
    }
    if (instructionVersion) {
      before.instruction_version = currentVersionNumber(db, role.current_version);
      afterFields.instruction_version = instructionVersion;
    }
    if (instructionVersion) {
      recordEvent(db, actor, 'role', role.id, 'role.instruction_updated', `Instruction of role "${updated.name}" updated to version ${instructionVersion}`, withOwnerRole(db, role.id, {
        version: instructionVersion,
        changed,
        before,
        after: afterFields,
        note: input.note ?? null,
        ...parentFromTo,
      }));
    } else if (parentFromTo && changed.length === 1 && changed[0] === 'parent') {
      recordEvent(db, actor, 'role', role.id, 'role.updated', parentSummary(updated.name, parentFromTo.parent_from, parentFromTo.parent_to), withOwnerRole(db, role.id, { changed, before, after: afterFields, ...parentFromTo }));
    } else {
      recordEvent(db, actor, 'role', role.id, 'role.updated', `Role "${updated.name}" updated: ${changed.join(', ')}`, withOwnerRole(db, role.id, { changed, before, after: afterFields, ...parentFromTo }));
    }
    return roleView(db, updated);
  });
}

export function listRoles(db: DB, memberId: string, includeArchived = false) {
  return all<RoleRow>(db, `SELECT * FROM role WHERE member_id = ? ${includeArchived ? '' : 'AND archived_at IS NULL'} ORDER BY name`, memberId);
}

// ---------- projects ----------

export interface ProjectRow {
  id: string;
  member_id: string;
  slug: string;
  name: string;
  focus: string;
  state: string;
  repos: string;
  /** Short uppercase key used in task numbers (#CS-12). */
  key: string;
  /** Last allocated task number for this project. */
  task_seq: number;
  current_version: number | null;
  rev: number;
  owner_role_id: string | null;
  /** Stage of the newest version in flight (#441); null when not set. */
  stage: ProjectStage | null;
  live_version: string | null;
  next_version: string | null;
  /** When the stage last changed, and who changed it (see `actorRef`). */
  stage_updated_at: string | null;
  stage_updated_by: string | null;
  /** When live_version or next_version last changed, and who changed it (#555); null for a version set before this was recorded. */
  version_updated_at: string | null;
  version_updated_by: string | null;
  /** Work (default) or the owner's personal matters (#442): the dashboard keeps personal projects apart. */
  kind: ProjectKind;
  archived_at: string | null;
  created_at: string;
  updated_at: string;
}

/**
 * Project kinds (redesign spec 3.12, #442). A personal project's tasks, routines and documents show on the
 * dashboard's Personal page instead of Tasks, Projects and the Home tiles. The marker only separates what the
 * dashboard shows: MCP reads are not filtered by it.
 */
export const PROJECT_KINDS = ['work', 'personal'] as const;
export type ProjectKind = (typeof PROJECT_KINDS)[number];

function normalizeKind(value: unknown): ProjectKind | undefined {
  if (value === undefined) return undefined;
  if (typeof value === 'string' && (PROJECT_KINDS as readonly string[]).includes(value)) return value as ProjectKind;
  throw invalid('kind must be work or personal');
}

/** Project stages (redesign spec 3.3, #441). */
export const PROJECT_STAGES = ['idea', 'in_development', 'on_staging', 'released', 'paused'] as const;
export type ProjectStage = (typeof PROJECT_STAGES)[number];
/** The order the Projects list sorts by; projects without a stage come last. */
export const PROJECT_STAGE_SORT: readonly ProjectStage[] = ['on_staging', 'in_development', 'released', 'idea', 'paused'];
export const PROJECT_STAGE_LABELS: Record<ProjectStage, string> = {
  idea: 'Idea',
  in_development: 'In development',
  on_staging: 'On staging',
  released: 'Released',
  paused: 'Paused',
};
const VERSION_MAX = 50;

function normalizeStage(value: unknown): ProjectStage | null | undefined {
  if (value === undefined) return undefined;
  if (value === null || value === '') return null;
  if (typeof value === 'string' && (PROJECT_STAGES as readonly string[]).includes(value)) return value as ProjectStage;
  throw invalid('stage must be one of idea, in_development, on_staging, released, paused, or null to clear it');
}

/** A version label such as "1.3.0": one line, at most 50 characters; empty or null clears it. */
function normalizeVersion(field: string, value: unknown): string | null | undefined {
  if (value === undefined) return undefined;
  if (value === null) return null;
  if (typeof value !== 'string') throw invalid(`${field} must be a string or null`);
  const v = value.trim();
  checkLen(field, v, VERSION_MAX);
  if (/[\u0000-\u001f\u007f]/.test(v)) throw invalid(`${field} must be one line without control characters`);
  return v || null;
}

function assertStagingVersion(stage: ProjectStage | null, nextVersion: string | null): void {
  if (stage === 'on_staging' && !nextVersion) {
    throw invalid('next_version is required when stage is on_staging: enter the version that is on staging');
  }
}

/**
 * Stored reference to who did something (set a project's stage, synced a document): the owner, the
 * system, a named agent, or an agent connection.
 */
export function actorRef(actor: Actor): string {
  if (actor.kind === 'owner' || actor.kind === 'system') return actor.kind;
  if (actor.agent) return `agent:${actor.agent}`;
  return actor.connectionId ? `connection:${actor.connectionId}` : 'agent';
}

export interface StageSetter {
  kind: 'owner' | 'agent' | 'system';
  /** Agent slug when a named agent set it. */
  agent: string | null;
  /** Agent display name ("Ada"), when the agent still exists. */
  name: string | null;
  /** Platform (connection) name ("Grok"), when known. */
  platform: string | null;
}

/** Turns the stored reference into who set the stage; the names are looked up by the caller. */
export function stageSetter(ref: string | null, agentName: string | null, platform: string | null): StageSetter | null {
  if (!ref) return null;
  if (ref === 'owner' || ref === 'system') return { kind: ref, agent: null, name: null, platform: null };
  const agent = ref.startsWith('agent:') ? ref.slice('agent:'.length) : null;
  return { kind: 'agent', agent, name: agent ? agentName : null, platform };
}

/** Who a stored `actorRef` names, with the agent's display name and platform looked up. */
export function actorFromRef(db: DB, memberId: string, ref: string | null): StageSetter | null {
  if (!ref) return null;
  if (ref.startsWith('agent:')) {
    const a = get<{ name: string; platform: string | null }>(
      db,
      'SELECT a.name, c.name AS platform FROM agent a LEFT JOIN connection c ON c.client_id = a.client_id WHERE a.member_id = ? AND a.slug = ?',
      memberId,
      currentSlug(db, memberId, ref.slice('agent:'.length)),
    );
    return stageSetter(ref, a?.name ?? null, a?.platform ?? null);
  }
  if (ref.startsWith('connection:')) {
    const c = get<{ name: string }>(db, 'SELECT name FROM connection WHERE client_id = ?', ref.slice('connection:'.length));
    return stageSetter(ref, null, c?.name ?? null);
  }
  return stageSetter(ref, null, null);
}

/** Derives a 2–4 character uppercase project key from a slug. */
export function deriveProjectKey(slug: string): string {
  const raw = slug.replace(/[^a-z0-9]/gi, '').toUpperCase();
  return (raw.slice(0, 4) || 'PRJ').padEnd(2, 'X').slice(0, 4);
}

export function normalizeProjectKey(input: string): string {
  const key = input.trim().toUpperCase();
  if (!/^[A-Z0-9]{2,5}$/.test(key)) throw invalid('project key must be 2–5 uppercase letters or digits');
  return key;
}

function allocateProjectKey(db: DB, memberId: string, preferred: string, exceptId?: string): string {
  const base = preferred;
  let key = base;
  let n = 2;
  for (;;) {
    const clash = get<{ id: string }>(
      db,
      'SELECT id FROM project WHERE member_id = ? AND key = ? AND (? IS NULL OR id != ?)',
      memberId,
      key,
      exceptId ?? null,
      exceptId ?? null,
    );
    if (!clash) return key;
    const suffix = String(n++);
    key = `${base.slice(0, Math.max(1, 5 - suffix.length))}${suffix}`;
  }
}

export function findProject(db: DB, memberId: string, ref: string): ProjectRow | undefined {
  return get<ProjectRow>(db, 'SELECT * FROM project WHERE member_id = ? AND (id = ? OR slug = ?)', memberId, ref, ref);
}
export function requireProject(db: DB, memberId: string, ref: string): ProjectRow {
  const p = findProject(db, memberId, ref);
  if (!p) throw notFound('project', ref);
  return p;
}

export function projectView(db: DB, p: ProjectRow, withDescription = true) {
  const v = p.current_version ? get<{ number: number }>(db, 'SELECT number FROM version WHERE id = ?', p.current_version) : undefined;
  return {
    id: p.id,
    slug: p.slug,
    name: p.name,
    key: p.key,
    focus: p.focus,
    state: p.state,
    repos: JSON.parse(p.repos) as string[],
    ...(withDescription ? { description: currentBody(db, p.current_version) } : {}),
    description_version: v?.number ?? 0,
    owner_role: ownerSlug(db, p.owner_role_id),
    owner_role_id: p.owner_role_id,
    stage: p.stage,
    live_version: p.live_version,
    next_version: p.next_version,
    stage_updated_at: p.stage_updated_at,
    stage_updated_by: actorFromRef(db, p.member_id, p.stage_updated_by),
    version_updated_at: p.version_updated_at,
    version_updated_by: actorFromRef(db, p.member_id, p.version_updated_by),
    kind: p.kind,
    rev: p.rev,
    archived: !!p.archived_at,
    created_at: p.created_at,
    updated_at: p.updated_at,
  };
}

export interface SaveProjectInput {
  id?: string;
  rev?: number;
  name?: string;
  slug?: string;
  /** Short key for task numbers (#CS-12). 2–5 uppercase letters or digits. */
  key?: string;
  description?: string;
  focus?: string;
  state?: string;
  repos?: string[];
  note?: string;
  owner_role?: string | null;
  /** Stage of the newest version in flight; null clears it (#441). */
  stage?: ProjectStage | '' | null;
  /** Version that is live, such as "1.2.0"; null or "" clears it. */
  live_version?: string | null;
  /** Version in flight; required while the stage is on_staging. */
  next_version?: string | null;
  /** work (default) or personal (#442); omitted leaves it unchanged. */
  kind?: ProjectKind;
  idempotency_key?: string;
}

export function indexProject(db: DB, p: ProjectRow): void {
  const stage = [
    p.stage ? PROJECT_STAGE_LABELS[p.stage] : '',
    p.live_version ? `Live ${p.live_version}` : '',
    p.next_version ? `${p.stage === 'on_staging' ? 'Staging' : 'Next'} ${p.next_version}` : '',
  ].filter(Boolean).join(' · ');
  // A personal project is found by the word "Personal" too (#442).
  const kind = p.kind === 'personal' ? 'Personal\n' : '';
  indexEntity(db, p.member_id, 'project', p.id, p.name, `${p.slug}\n${kind}${stage ? `${stage}\n` : ''}${p.focus}\n${p.state}\n${currentBody(db, p.current_version)}`);
}

function validateRepos(repos: string[] | undefined): void {
  if (!repos) return;
  if (repos.length > 50) throw invalid('at most 50 repository links');
  for (const r of repos) {
    checkLen('repo', r, 500);
    if (!/^(https?:\/\/\S+|[\w.-]+\/[\w.-]+)$/.test(r)) throw invalid(`repository link must be a URL or owner/name: ${r}`);
  }
}

export function saveProject(db: DB, actor: Actor, input: SaveProjectInput) {
  checkLen('name', input.name, LIMITS.title);
  checkLen('focus', input.focus, LIMITS.shortText);
  checkLen('state', input.state, LIMITS.text);
  checkLen('description', input.description, LIMITS.document);
  validateRepos(input.repos);
  if (input.slug !== undefined && !/^[a-z0-9][a-z0-9-]{0,59}$/.test(input.slug)) throw invalid('slug must be lowercase letters, digits and dashes (max 60)');
  const stageIn = normalizeStage(input.stage);
  const liveIn = normalizeVersion('live_version', input.live_version);
  const nextIn = normalizeVersion('next_version', input.next_version);
  const kindIn = normalizeKind(input.kind);
  return tx(db, () => {
    const resolveOwner = (ref: string | null | undefined): string | null | undefined => {
      if (ref === undefined) return undefined;
      if (ref === null || ref === '') return null;
      const r = requireRole(db, actor.memberId, ref);
      if (r.archived_at) throw invalid(`role "${ref}" is archived; restore it before making it the project owner`);
      return r.id;
    };
    const requestedOwner = resolveOwner(input.owner_role);
    if (!input.id) {
      // Any agent may create a project; giving one an owning work type is the orchestrator's, as for any
      // change to a project (decision 0014: the role an agent names grants nothing). A change to an existing
      // project is checked once, below.
      if (requestedOwner && actor.kind === 'agent') assertCanEdit(db, actor, requestedOwner, { what: 'project' });
      return idempotent(db, actor.memberId, input.idempotency_key, 'save_project', () => {
        if (!input.name?.trim()) throw invalid('name is required to create a project');
        const slug = input.slug ?? slugify(input.name);
        if (findProject(db, actor.memberId, slug)) throw new DomainError('conflict', `a project with slug "${slug}" already exists`);
        const preferred = input.key !== undefined ? normalizeProjectKey(input.key) : deriveProjectKey(slug);
        const key = allocateProjectKey(db, actor.memberId, preferred);
        const stage = stageIn ?? null;
        assertStagingVersion(stage, nextIn ?? null);
        const id = newId('proj');
        const at = now();
        run(
          db,
          `INSERT INTO project (id, member_id, slug, name, key, task_seq, focus, state, repos, rev, owner_role_id,
             stage, live_version, next_version, stage_updated_at, stage_updated_by, version_updated_at, version_updated_by,
             kind, created_at, updated_at)
           VALUES (?,?,?,?,?,0,?,?,?,1,?,?,?,?,?,?,?,?,?,?,?)`,
          id,
          actor.memberId,
          slug,
          input.name.trim(),
          key,
          input.focus ?? '',
          input.state ?? '',
          JSON.stringify(input.repos ?? []),
          requestedOwner ?? null,
          stage,
          liveIn ?? null,
          nextIn ?? null,
          stage ? at : null,
          stage ? actorRef(actor) : null,
          liveIn || nextIn ? at : null,
          liveIn || nextIn ? actorRef(actor) : null,
          kindIn ?? 'work',
          at,
          at,
        );
        if (input.description) addVersion(db, actor, 'project', id, input.description, input.note);
        const p = requireProject(db, actor.memberId, id);
        indexProject(db, p);
        const stageFacts = {
          ...(p.stage ? { stage: p.stage } : {}),
          ...(p.live_version ? { live_version: p.live_version } : {}),
          ...(p.next_version ? { next_version: p.next_version } : {}),
          // Only a personal project records its kind; work is the default.
          ...(p.kind === 'personal' ? { kind: p.kind } : {}),
        };
        recordEvent(db, actor, 'project', id, 'project.created', `Project "${p.name}" created`, withOwnerRole(db, p.owner_role_id, { slug, ...stageFacts }));
        return projectView(db, p);
      });
    }
    const p = requireProject(db, actor.memberId, input.id);
    assertCanEdit(db, actor, p.owner_role_id, { what: 'project' });
    checkRev('project', p.slug, p.rev, input.rev, {
      version: currentVersionNumber(db, p.current_version),
      versionField: 'description_version',
    });
    const changed: string[] = [];
    const sets: string[] = [];
    const vals: unknown[] = [];
    for (const f of ['name', 'slug', 'focus', 'state'] as const) {
      const v = input[f];
      if (v !== undefined && v !== p[f]) {
        if (f === 'slug') {
          const other = findProject(db, actor.memberId, v);
          if (other && other.id !== p.id) throw new DomainError('conflict', `a project with slug "${v}" already exists`);
        }
        if (f === 'name' && !v.trim()) throw invalid('name must not be empty');
        sets.push(`${f} = ?`);
        vals.push(v);
        changed.push(f);
      }
    }
    if (input.key !== undefined) {
      const nextKey = allocateProjectKey(db, actor.memberId, normalizeProjectKey(input.key), p.id);
      if (nextKey !== p.key) {
        sets.push('key = ?');
        vals.push(nextKey);
        changed.push('key');
      }
    }
    if (input.repos !== undefined && JSON.stringify(input.repos) !== p.repos) {
      sets.push('repos = ?');
      vals.push(JSON.stringify(input.repos));
      changed.push('repos');
    }
    if (requestedOwner !== undefined && requestedOwner !== p.owner_role_id) {
      sets.push('owner_role_id = ?');
      vals.push(requestedOwner);
      changed.push('owner_role');
    }
    const stageNext = stageIn === undefined ? p.stage : stageIn;
    const liveNext = liveIn === undefined ? p.live_version : liveIn;
    const nextNext = nextIn === undefined ? p.next_version : nextIn;
    assertStagingVersion(stageNext, nextNext);
    if (stageNext !== p.stage) {
      // Who and when are set only when the stage itself changes, not on a version-only edit.
      sets.push('stage = ?', 'stage_updated_at = ?', 'stage_updated_by = ?');
      vals.push(stageNext, now(), actorRef(actor));
      changed.push('stage');
    }
    if (liveNext !== p.live_version || nextNext !== p.next_version) {
      // Who and when a version was set (#555); a stage-only edit leaves them alone.
      sets.push('version_updated_at = ?', 'version_updated_by = ?');
      vals.push(now(), actorRef(actor));
    }
    if (liveNext !== p.live_version) {
      sets.push('live_version = ?');
      vals.push(liveNext);
      changed.push('live_version');
    }
    if (nextNext !== p.next_version) {
      sets.push('next_version = ?');
      vals.push(nextNext);
      changed.push('next_version');
    }
    if (kindIn !== undefined && kindIn !== p.kind) {
      sets.push('kind = ?');
      vals.push(kindIn);
      changed.push('kind');
    }
    let ver: number | undefined;
    if (input.description !== undefined && input.description !== currentBody(db, p.current_version)) {
      ver = addVersion(db, actor, 'project', p.id, input.description, input.note).number;
      changed.push('description');
    }
    if (changed.length === 0) return { ...projectView(db, p), unchanged: true };
    sets.push('rev = rev + 1', 'updated_at = ?');
    vals.push(now(), p.id);
    run(db, `UPDATE project SET ${sets.join(', ')} WHERE id = ?`, ...vals);
    const updated = requireProject(db, actor.memberId, p.id);
    indexProject(db, updated);
    const before: Record<string, unknown> = {};
    const afterFields: Record<string, unknown> = {};
    if (updated.name !== p.name) { before.name = p.name; afterFields.name = updated.name; }
    if (updated.slug !== p.slug) { before.slug = p.slug; afterFields.slug = updated.slug; }
    if (updated.repos !== p.repos) { before.repos = p.repos; afterFields.repos = updated.repos; }
    if (updated.owner_role_id !== p.owner_role_id) { before.owner_role_id = p.owner_role_id; afterFields.owner_role_id = updated.owner_role_id; }
    if (updated.focus !== p.focus) { before.focus = p.focus; afterFields.focus = updated.focus; }
    if (updated.state !== p.state) { before.state = { characters: p.state.length }; afterFields.state = { characters: updated.state.length }; }
    for (const f of ['stage', 'live_version', 'next_version', 'kind'] as const) {
      if (updated[f] !== p[f]) { before[f] = p[f]; afterFields[f] = updated[f]; }
    }
    if (ver) { before.description_version = currentVersionNumber(db, p.current_version); afterFields.description_version = ver; }
    recordEvent(db, actor, 'project', p.id, 'project.updated', `Project "${updated.name}" updated: ${changed.join(', ')}`, withOwnerRole(db, updated.owner_role_id, {
      changed,
      before,
      after: afterFields,
      ...(ver ? { version: ver } : {}),
      ...(input.focus !== undefined ? { focus: updated.focus } : {}),
    }));
    return projectView(db, updated);
  });
}

export function listProjects(db: DB, memberId: string, includeArchived = false) {
  return all<ProjectRow>(db, `SELECT * FROM project WHERE member_id = ? ${includeArchived ? '' : 'AND archived_at IS NULL'} ORDER BY name`, memberId);
}

// ---------- documents ----------

export interface DocumentRow {
  id: string;
  member_id: string;
  title: string;
  kind: string;
  scope_type: 'workspace' | 'project' | 'role';
  scope_id: string | null;
  current_version: number | null;
  /** JSON list of { title, url } Google Drive file links (#455). */
  files: string;
  rev: number;
  archived_at: string | null;
  created_at: string;
  updated_at: string;
  /** When an agent last saved this document, changed or not (#443); null when no agent has. */
  synced_at: string | null;
  /** Which agent did (see `actorRef`). */
  synced_by: string | null;
}

/**
 * A document an agent keeps in the workspace is stale when no agent has saved (confirmed) it for this many
 * days (redesign spec 3.9, #443). One constant, so it can be changed later in one place.
 */
export const DOCUMENT_SYNC_STALE_DAYS = 14;
const DAY_MS = 86_400_000;

/**
 * True when an agent synced the document once but not in the last `DOCUMENT_SYNC_STALE_DAYS` days. A document
 * no agent ever saved (only the owner wrote it) is not an agent's copy, so it is never stale; neither is an
 * archived one.
 */
export function documentSyncStale(d: Pick<DocumentRow, 'synced_at' | 'archived_at'>, at = Date.now()): boolean {
  if (!d.synced_at || d.archived_at) return false;
  return at - Date.parse(d.synced_at) > DOCUMENT_SYNC_STALE_DAYS * DAY_MS;
}

/** The cutoff time for `documentSyncStale` in SQL: a `synced_at` before it is stale. */
export function documentSyncCutoff(at = Date.now()): string {
  return new Date(at - DOCUMENT_SYNC_STALE_DAYS * DAY_MS).toISOString();
}

/** Search text of a document: its title, current body and file links (#455). */
export function indexDocument(db: DB, d: DocumentRow): void {
  const links = fileLinksText(parseFileLinks(d.files));
  const body = currentBody(db, d.current_version);
  indexEntity(db, d.member_id, 'document', d.id, d.title, links ? `${body}\n${links}` : body);
}

export function requireDocument(db: DB, memberId: string, id: string): DocumentRow {
  const d = get<DocumentRow>(db, 'SELECT * FROM document WHERE member_id = ? AND id = ?', memberId, id);
  if (!d) throw notFound('document', id);
  return d;
}

export function documentView(db: DB, d: DocumentRow, withBody = true) {
  const v = d.current_version ? get<{ number: number }>(db, 'SELECT number FROM version WHERE id = ?', d.current_version) : undefined;
  let scope: string | null = null;
  if (d.scope_type === 'project' && d.scope_id) scope = get<{ slug: string }>(db, 'SELECT slug FROM project WHERE id = ?', d.scope_id)?.slug ?? d.scope_id;
  if (d.scope_type === 'role' && d.scope_id) scope = get<{ slug: string }>(db, 'SELECT slug FROM role WHERE id = ?', d.scope_id)?.slug ?? d.scope_id;
  return {
    id: d.id,
    title: d.title,
    kind: d.kind,
    attached_to: d.scope_type === 'workspace' ? { type: 'workspace' } : { type: d.scope_type, id: d.scope_id, slug: scope },
    ...(withBody ? { body: currentBody(db, d.current_version) } : {}),
    ...(withBody ? { files: parseFileLinks(d.files) } : {}),
    version: v?.number ?? 0,
    rev: d.rev,
    archived: !!d.archived_at,
    created_at: d.created_at,
    updated_at: d.updated_at,
    // #443: when an agent last saved it (changed or confirmed unchanged), who, and whether that is too long ago.
    synced_at: d.synced_at,
    synced_by: actorFromRef(db, d.member_id, d.synced_by),
    sync_stale: documentSyncStale(d),
  };
}

export interface SaveDocumentInput {
  id?: string;
  rev?: number;
  title?: string;
  kind?: string;
  body?: string;
  attach_to?: { type: 'workspace' | 'project' | 'role'; id?: string };
  /** Replaces the Google Drive file links (#455). Null or [] clears them. Omitted leaves them unchanged. */
  files?: FileLinkInput[] | null;
  note?: string;
  idempotency_key?: string;
}

function resolveScope(db: DB, memberId: string, a?: SaveDocumentInput['attach_to']): { type: DocumentRow['scope_type']; id: string | null } {
  if (!a || a.type === 'workspace') return { type: 'workspace', id: null };
  if (!a.id) throw invalid(`attach_to.id is required for type ${a.type}`);
  if (a.type === 'project') return { type: 'project', id: requireProject(db, memberId, a.id).id };
  return { type: 'role', id: requireRole(db, memberId, a.id).id };
}

export function saveDocument(db: DB, actor: Actor, input: SaveDocumentInput) {
  checkLen('title', input.title, LIMITS.title);
  checkLen('kind', input.kind, 50);
  checkLen('body', input.body, LIMITS.document);
  const files = normalizeFileLinks(input.files);
  return tx(db, () => {
    if (!input.id) {
      return idempotent(db, actor.memberId, input.idempotency_key, 'save_document', () => {
        if (!input.title?.trim()) throw invalid('title is required to create a document');
        const scope = resolveScope(db, actor.memberId, input.attach_to);
        const id = newId('doc');
        const at = now();
        const agentSave = actor.kind === 'agent';
        run(
          db,
          'INSERT INTO document (id, member_id, title, kind, scope_type, scope_id, files, rev, created_at, updated_at, synced_at, synced_by) VALUES (?,?,?,?,?,?,?,1,?,?,?,?)',
          id,
          actor.memberId,
          input.title.trim(),
          (input.kind || 'note').trim(),
          scope.type,
          scope.id,
          storeFileLinks(files ?? []),
          at,
          at,
          agentSave ? at : null,
          agentSave ? actorRef(actor) : null,
        );
        addVersion(db, actor, 'document', id, input.body ?? '', input.note);
        const d = requireDocument(db, actor.memberId, id);
        indexDocument(db, d);
        recordEvent(db, actor, 'document', id, 'document.created', `Document "${d.title}" created`, withOwnerRole(db, documentOwnerRoleId(db, d), { kind: d.kind, scope_type: d.scope_type, scope_id: d.scope_id }));
        return documentView(db, d);
      });
    }
    const d = requireDocument(db, actor.memberId, input.id);
    assertCanChangeDocument(db, actor, d.id);
    checkRev('document', d.id, d.rev, input.rev, {
      version: currentVersionNumber(db, d.current_version),
      versionField: 'version',
    });
    const changed: string[] = [];
    const sets: string[] = [];
    const vals: unknown[] = [];
    if (input.title !== undefined && input.title !== d.title) {
      if (!input.title.trim()) throw invalid('title must not be empty');
      sets.push('title = ?');
      vals.push(input.title.trim());
      changed.push('title');
    }
    if (input.kind !== undefined && input.kind !== d.kind) {
      sets.push('kind = ?');
      vals.push(input.kind);
      changed.push('kind');
    }
    if (input.attach_to) {
      const s = resolveScope(db, actor.memberId, input.attach_to);
      if (s.type !== d.scope_type || s.id !== d.scope_id) {
        sets.push('scope_type = ?', 'scope_id = ?');
        vals.push(s.type, s.id);
        changed.push('attached_to');
      }
    }
    const filesBefore = parseFileLinks(d.files);
    if (files && storeFileLinks(files) !== storeFileLinks(filesBefore)) {
      sets.push('files = ?');
      vals.push(storeFileLinks(files));
      changed.push('files');
    }
    let ver: number | undefined;
    if (input.body !== undefined && input.body !== currentBody(db, d.current_version)) {
      ver = addVersion(db, actor, 'document', d.id, input.body, input.note).number;
      changed.push('body');
    }
    // Every agent save syncs the document (#443), even one that changes nothing: that confirms the agent's copy
    // is current. An unchanged save keeps rev, updated_at and the version (nothing changed), but records the
    // sync time and agent and logs it, in this same transaction. The owner's saves never count as a sync.
    const agentSave = actor.kind === 'agent';
    if (changed.length === 0) {
      if (!agentSave) return { ...documentView(db, d), unchanged: true };
      run(db, 'UPDATE document SET synced_at = ?, synced_by = ? WHERE id = ?', now(), actorRef(actor), d.id);
      const synced = requireDocument(db, actor.memberId, d.id);
      recordEvent(db, actor, 'document', d.id, 'document.synced', `Document "${d.title}" confirmed unchanged`, withOwnerRole(db, documentOwnerRoleId(db, d), {
        version: currentVersionNumber(db, d.current_version),
        scope_type: d.scope_type,
        scope_id: d.scope_id,
      }));
      return { ...documentView(db, synced), unchanged: true };
    }
    const at = now();
    sets.push('rev = rev + 1', 'updated_at = ?');
    vals.push(at);
    if (agentSave) {
      sets.push('synced_at = ?', 'synced_by = ?');
      vals.push(at, actorRef(actor));
    }
    vals.push(d.id);
    run(db, `UPDATE document SET ${sets.join(', ')} WHERE id = ?`, ...vals);
    const updated = requireDocument(db, actor.memberId, d.id);
    indexDocument(db, updated);
    const before: Record<string, unknown> = {};
    const afterFields: Record<string, unknown> = {};
    if (updated.title !== d.title) { before.title = d.title; afterFields.title = updated.title; }
    if (updated.kind !== d.kind) { before.kind = d.kind; afterFields.kind = updated.kind; }
    if (updated.scope_type !== d.scope_type || updated.scope_id !== d.scope_id) {
      before.scope = { type: d.scope_type, id: d.scope_id };
      afterFields.scope = { type: updated.scope_type, id: updated.scope_id };
    }
    if (ver) { before.body_version = currentVersionNumber(db, d.current_version); afterFields.body_version = ver; }
    if (changed.includes('files')) { before.files = filesBefore; afterFields.files = parseFileLinks(updated.files); }
    recordEvent(db, actor, 'document', d.id, 'document.updated', `Document "${updated.title}" updated: ${changed.join(', ')}`, withOwnerRole(db, documentOwnerRoleId(db, updated), {
      changed,
      before,
      after: afterFields,
      ...(ver ? { version: ver } : {}),
      scope_type: updated.scope_type,
      scope_id: updated.scope_id,
    }));
    return documentView(db, updated);
  });
}

// ---------- archive / restore / purge ----------

export type ArchivableType = 'role' | 'project' | 'document' | 'task' | 'routine' | 'rules';
const archTable: Record<ArchivableType, string> = { role: 'role', project: 'project', document: 'document', task: 'task', routine: 'routine', rules: 'rules' };
const nameColumn: Record<ArchivableType, string> = { role: 'name', project: 'name', document: 'title', task: 'title', routine: 'name', rules: 'title' };

/** How the change log names an item, for example `Task "Fix login"`. */
export function logLabel(db: DB, type: ArchivableType, id: string): string {
  const row = get<{ label: string | null }>(db, `SELECT ${nameColumn[type]} AS label FROM ${archTable[type]} WHERE id = ?`, id);
  const kind = type.charAt(0).toUpperCase() + type.slice(1);
  return row?.label ? `${kind} "${row.label}"` : `${kind} ${id}`;
}

export function resolveEntityId(db: DB, memberId: string, type: ArchivableType, ref: string): string {
  if (type === 'role') return requireRole(db, memberId, ref).id;
  if (type === 'project') return requireProject(db, memberId, ref).id;
  if (type === 'rules') return requireRules(db, memberId, ref).id;
  const row = get<{ id: string }>(db, `SELECT id FROM ${archTable[type]} WHERE member_id = ? AND id = ?`, memberId, ref);
  if (!row) throw notFound(type, ref);
  return row.id;
}

export function setArchived(db: DB, actor: Actor, type: ArchivableType, ref: string, archived: boolean, audit?: { reverts_event_id: number }, note?: string) {
  checkLen('note', note, LIMITS.shortText);
  return tx(db, () => {
    const id = resolveEntityId(db, actor.memberId, type, ref);
    if (type === 'role' && actor.kind !== 'owner' && get<{ edit_any: number }>(db, 'SELECT edit_any FROM role WHERE id = ?', id)?.edit_any === 1) {
      throw new DomainError('forbidden', 'only the owner can archive or restore an edit_any role');
    }
    assertCanEditEntity(db, actor, type, id);
    if (type === 'rules' && archived && get<{ is_default: number }>(db, 'SELECT is_default FROM rules WHERE id = ?', id)?.is_default === 1) {
      throw invalid('the default working rules cannot be archived');
    }
    const row = get<{ archived_at: string | null }>(db, `SELECT archived_at FROM ${archTable[type]} WHERE id = ?`, id)!;
    if (!!row.archived_at === archived) return { type, id, archived, unchanged: true };
    run(db, `UPDATE ${archTable[type]} SET archived_at = ?, rev = rev + 1, updated_at = ? WHERE id = ?`, archived ? now() : null, now(), id);
    const owner = type === 'role' ? id : type === 'project' ? (get<{ owner_role_id: string | null }>(db, 'SELECT owner_role_id FROM project WHERE id = ?', id)?.owner_role_id ?? null) : type === 'document' ? documentOwnerRoleId(db, get<{ scope_type: string; scope_id: string | null }>(db, 'SELECT scope_type, scope_id FROM document WHERE id = ?', id)!) : type === 'task' || type === 'routine' ? (get<{ role_id: string | null }>(db, `SELECT role_id FROM ${type} WHERE id = ?`, id)?.role_id ?? null) : null;
    recordEvent(db, actor, type, id, archived ? `${type}.archived` : `${type}.restored`, `${logLabel(db, type, id)} ${archived ? 'archived' : 'restored'}${note?.trim() ? `: ${note.trim()}` : ''}`, withOwnerRole(db, owner, {
      before: { archived: !!row.archived_at }, after: { archived }, ...audit, ...(note?.trim() ? { note: note.trim() } : {}),
    }));
    return { type, id, archived, unchanged: false };
  });
}

/** Permanent deletion. Owner only (never exposed through MCP). Only archived items can be purged. */
export function purge(db: DB, actor: Actor, type: ArchivableType, ref: string) {
  if (actor.kind !== 'owner') throw new DomainError('forbidden', 'only the owner can delete permanently');
  if (type === 'rules') throw invalid('a rules set cannot be deleted; archive it instead');
  return tx(db, () => {
    const id = resolveEntityId(db, actor.memberId, type, ref);
    const row = get<{ archived_at: string | null }>(db, `SELECT archived_at FROM ${archTable[type]} WHERE id = ?`, id)!;
    if (!row.archived_at) throw invalid('archive the item first; only archived items can be deleted permanently');
    const label = logLabel(db, type, id);
    run(db, 'INSERT OR IGNORE INTO purge_guard (id) VALUES (1)');
    try {
      if (type === 'task') {
        const children = get<{ n: number }>(db, 'SELECT count(*) AS n FROM task WHERE parent_id = ?', id)!;
        if (children.n > 0) throw invalid('the task has subtasks; delete or move them first');
        run(db, 'DELETE FROM task_dependency WHERE task_id = ? OR depends_on_id = ?', id, id);
        run(db, 'DELETE FROM task_comment WHERE task_id = ?', id);
        run(db, "DELETE FROM version WHERE entity_type = 'task' AND entity_id = ?", id);
        run(db, 'DELETE FROM task WHERE id = ?', id);
      } else if (type === 'routine') {
        purgeReviewData(db, 'routine', id);
        run(db, 'DELETE FROM routine_run WHERE routine_id = ?', id);
        run(db, "DELETE FROM version WHERE entity_type = 'routine' AND entity_id = ?", id);
        run(db, 'DELETE FROM routine WHERE id = ?', id);
      } else if (type === 'document') {
        purgeReviewData(db, 'document', id);
        run(db, "DELETE FROM version WHERE entity_type = 'document' AND entity_id = ?", id);
        run(db, 'DELETE FROM document WHERE id = ?', id);
      } else if (type === 'project') {
        if (get(db, 'SELECT 1 FROM role_binding WHERE project_id = ?', id)) throw invalid('the project is still bound to roles; change or clear the bindings first');
        const rulesN = get<{ n: number }>(db, 'SELECT count(*) AS n FROM rules WHERE project_id = ?', id)!.n;
        if (rulesN > 0) throw invalid('the project still has rules sets; move or delete them first');
        const used = get<{ n: number }>(
          db,
          "SELECT (SELECT count(*) FROM task WHERE project_id = ?) + (SELECT count(*) FROM document WHERE scope_type='project' AND scope_id = ?) AS n",
          id,
          id,
        )!;
        if (used.n > 0) throw invalid('the project still has tasks or documents; delete or move them first');
        run(db, 'UPDATE github_repo SET project_id = NULL WHERE project_id = ?', id);
        // Routines may optionally reference a project; clear the binding so purge is not blocked by FK.
        run(db, 'UPDATE routine SET project_id = NULL WHERE project_id = ?', id);
        run(db, 'DELETE FROM checkpoint WHERE project_id = ?', id);
        purgeReviewData(db, 'project', id);
        run(db, "DELETE FROM version WHERE entity_type = 'project' AND entity_id = ?", id);
        run(db, 'DELETE FROM project WHERE id = ?', id);
      } else {
        const used = get<{ n: number }>(
          db,
          "SELECT (SELECT count(*) FROM task WHERE role_id = ?) + (SELECT count(*) FROM document WHERE scope_type='role' AND scope_id = ?) AS n",
          id,
          id,
        )!;
        if (used.n > 0) throw invalid('the role still has tasks or documents; delete or move them first');
        const childSlugs = all<{ slug: string }>(db, 'SELECT slug FROM role WHERE parent_id = ? ORDER BY slug', id).map((c) => c.slug);
        if (childSlugs.length > 0) {
          throw invalid(`the role still has reporting children (${childSlugs.join(', ')}); clear or reassign their parent first`);
        }
        run(db, 'DELETE FROM role_link WHERE from_role_id = ? OR to_role_id = ?', id, id);
        run(db, 'DELETE FROM checkpoint WHERE role_id = ?', id);
        run(db, 'DELETE FROM webhook WHERE role_id = ?', id);
        for (const rtn of all<{ id: string }>(db, 'SELECT id FROM routine WHERE role_id = ?', id)) {
          purgeReviewData(db, 'routine', rtn.id);
          unindexEntity(db, 'routine', rtn.id);
          run(db, 'DELETE FROM routine_run WHERE routine_id = ?', rtn.id);
          run(db, "DELETE FROM version WHERE entity_type = 'routine' AND entity_id = ?", rtn.id);
        }
        run(db, 'DELETE FROM routine WHERE role_id = ?', id);
        run(db, 'UPDATE github_issue SET role_id = NULL WHERE role_id = ?', id);
        run(db, 'UPDATE github_repo SET default_role_id = NULL WHERE default_role_id = ?', id);
        run(db, 'DELETE FROM github_repo_assigner WHERE role_id = ?', id);
        run(db, 'UPDATE project SET owner_role_id = NULL WHERE owner_role_id = ?', id);
        // Tasks may name this role as reviewer; clear the binding so purge is not blocked by FK.
        run(db, 'UPDATE task SET reviewer_role_id = NULL WHERE reviewer_role_id = ?', id);
        purgeReviewData(db, 'role', id);
        run(db, "DELETE FROM version WHERE entity_type = 'role' AND entity_id = ?", id);
        run(db, 'DELETE FROM role WHERE id = ?', id);
      }
    } finally {
      run(db, 'DELETE FROM purge_guard');
    }
    unindexEntity(db, type, id);
    recordEvent(db, actor, type, id, `${type}.deleted`, `${label} deleted permanently`, { before: { exists: true }, after: { exists: false }, irreversible: true });
    return { type, id, deleted: true };
  });
}
