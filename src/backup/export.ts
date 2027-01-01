import { createHash } from 'node:crypto';
import { strFromU8, strToU8, unzipSync, zipSync, type Zippable } from 'fflate';
import { all, get, run, tx, type DB } from '../db/db.ts';
import { backfillTaskAssignmentFacts } from '../db/task-assignment-facts.ts';
import { backfillTaskShortNumbers } from '../db/task-short-numbers.ts';
import { currentBody, DomainError, indexEntity, invalid, slugify } from '../domain/core.ts';
import { indexDocument, indexProject, indexRole, type DocumentRow, type ProjectRow, type RoleRow, type RulesRow } from '../domain/entities.ts';
import { parseFileLinks } from '../domain/files.ts';
import { indexRoutine, type RoutineRow } from '../domain/routines.ts';
import { attachedDocumentIds, indexTask, type TaskRow } from '../domain/tasks.ts';
import { VERSION } from '../version.ts';
import { applyImportedParentLinks, omitParentColumn, parentSpecFor } from './parent-import.ts';


/**
 * Export format, version 1: a zip with
 *   manifest.json   format id and version, app version, time, sha256 of every other file, row counts
 *   workspace.json  every workspace table (structure, links, full version history, log)
 *   *.md            readable views (rules, roles, routines, projects, documents, tasks) with YAML front matter
 * Secrets, tokens, webhooks, connections and github_config (the encrypted GitHub token) are never included.
 * Agents are included without their platform (a connection), which the owner sets again after an import.
 * The local GitHub mirror (repositories, default role, assigners, and issues including their role label) is included so a zip import can restore them; the owner reconnects the token after import.
 * Import reads workspace.json only; the Markdown files are views for people and other tools.
 */

export const EXPORT_FORMAT = 'workspace-mcp-export';
export const EXPORT_FORMAT_VERSION = 1;
const MAX_UNPACKED = 512 * 1024 * 1024;

/** Tables in insert order (referenced tables first). `member` marks tables with a member_id column.
 * Self-referential parent columns are applied in a second pass; see IMPORT_PARENT_SPECS.
 */
const TABLES: { name: string; member: boolean; order: string }[] = [
  // Import the optional facts first; older v1 exports backfill them via INSERT triggers.
  { name: 'agent_slug_history', member: true, order: 'slug' },
  { name: 'version', member: true, order: 'id' },
  { name: 'role', member: true, order: 'created_at, id' },
  { name: 'setup_notes_history', member: true, order: 'id' },
  { name: 'agent', member: true, order: 'created_at, id' },
  { name: 'agent_slug_alias', member: true, order: 'slug' },
  { name: 'agent_role', member: false, order: 'agent_id, role_id' },
  { name: 'role_link', member: true, order: 'created_at, id' },
  { name: 'project', member: true, order: 'created_at, id' },
  { name: 'routine', member: true, order: 'created_at, id' },
  { name: 'routine_run', member: true, order: 'created_at, id' },
  { name: 'role_binding', member: false, order: 'role_id' },
  { name: 'rules', member: true, order: 'created_at, id' },
  { name: 'document', member: true, order: 'created_at, id' },
  { name: 'task', member: true, order: 'created_at, id' },
  { name: 'task_dependency', member: false, order: 'task_id, depends_on_id' },
  { name: 'task_comment', member: true, order: 'created_at, id' },
  { name: 'review_comment', member: true, order: 'created_at, id' },
  { name: 'review_reply', member: true, order: 'created_at, id' },
  { name: 'checkpoint', member: true, order: 'created_at, id' },
  { name: 'event', member: true, order: 'id' },
  { name: 'github_repo', member: true, order: 'id' },
  { name: 'github_repo_assigner', member: false, order: 'repo_id, role_id' },
  { name: 'github_issue', member: true, order: 'repo_id, number' },
];

type Rows = Record<string, unknown>[];

export interface Manifest {
  format: string;
  format_version: number;
  app_version: string;
  exported_at: string;
  counts: Record<string, number>;
  files: Record<string, string>;
}

/** File links for front matter; an empty list is left out (#455). */
const fileLinksOrNothing = (stored: string | null | undefined) => {
  const files = parseFileLinks(stored);
  return files.length ? files : undefined;
};

const sha = (b: Uint8Array) => createHash('sha256').update(b).digest('hex');

function frontMatter(meta: Record<string, unknown>): string {
  const lines = Object.entries(meta)
    .filter(([, v]) => v !== null && v !== undefined && v !== '')
    .map(([k, v]) => `${k}: ${JSON.stringify(v)}`);
  return `---\n${lines.join('\n')}\n---\n\n`;
}

function safeName(s: string, fallback: string): string {
  const n = slugify(s).slice(0, 60);
  return n || fallback;
}

function tableRows(db: DB, memberId: string, t: (typeof TABLES)[number]): Rows {
  if (t.name === 'task_dependency') {
    return all(db, 'SELECT d.task_id, d.depends_on_id FROM task_dependency d JOIN task t ON t.id = d.task_id WHERE t.member_id = ? ORDER BY d.task_id, d.depends_on_id', memberId);
  }
  if (t.name === 'github_repo_assigner') {
    return all(db, 'SELECT a.repo_id, a.role_id FROM github_repo_assigner a JOIN github_repo r ON r.id = a.repo_id WHERE r.member_id = ? ORDER BY a.repo_id, a.role_id', memberId);
  }
  if (t.name === 'role_binding') {
    return all(db, 'SELECT b.* FROM role_binding b JOIN role r ON r.id = b.role_id WHERE r.member_id = ? ORDER BY b.role_id', memberId);
  }
  if (t.name === 'agent_role') {
    return all(db, 'SELECT ar.agent_id, ar.role_id FROM agent_role ar JOIN agent a ON a.id = ar.agent_id WHERE a.member_id = ? ORDER BY ar.agent_id, ar.role_id', memberId);
  }
  // A portable export does not transfer authentication history. Keep it on the source
  // instance (and inside private SQLite backups or separately archived audit prefixes).
  if (t.name === 'event') {
    return all(db, "SELECT * FROM event WHERE member_id = ? AND entity_type NOT IN ('session','passkey','oauth') ORDER BY id", memberId);
  }
  const rows = all<Record<string, unknown>>(db, `SELECT * FROM ${t.name} WHERE member_id = ? ORDER BY ${t.order}`, memberId);
  // Connections are never exported, so an agent leaves without its platform: the name is kept for the reader,
  // and after an import the owner attaches the agent to a platform again. Its roles and tasks stay with it.
  if (t.name === 'agent') {
    const names = new Map(all<{ client_id: string; name: string }>(db, 'SELECT client_id, name FROM connection WHERE member_id = ?', memberId).map((c) => [c.client_id, c.name]));
    return rows.map((r) => ({ ...r, client_id: null, platform_name: names.get(String(r.client_id)) ?? null }));
  }
  return rows;
}

/** Builds the export zip for one member. */
export function buildExport(db: DB, memberId: string): { zip: Uint8Array; manifest: Manifest } {
  const tables: Record<string, Rows> = {};
  for (const t of TABLES) tables[t.name] = tableRows(db, memberId, t).map((r) => (t.member ? { ...r, member_id: undefined } : r));
  const member = get<{ last_review_event_id: number; event_pruned_through: number }>(db, 'SELECT last_review_event_id, event_pruned_through FROM member WHERE id = ?', memberId);
  const files: Record<string, Uint8Array> = {};
  files['workspace.json'] = strToU8(JSON.stringify({ member: { last_review_event_id: member?.last_review_event_id ?? 0, ...(member?.event_pruned_through ? { event_pruned_through: member.event_pruned_through } : {}) }, tables }, null, 1));

  const slugOf = new Map<string, string>();
  for (const r of tables.role as unknown as RoleRow[]) slugOf.set(r.id, r.slug);
  for (const p of tables.project as unknown as ProjectRow[]) slugOf.set(p.id, p.slug);

  for (const a of tables.agent as { id: string; slug: string }[]) slugOf.set(a.id, a.slug);
  const bindings = new Map((tables.role_binding as { role_id: string; project_id: string | null; agent_id: string | null }[]).map((b) => [b.role_id, b]));

  const rulesSets = all<RulesRow>(db, 'SELECT * FROM rules WHERE member_id = ? ORDER BY is_default DESC, slug', memberId);
  const defaultRules = rulesSets.find((r) => r.is_default === 1) ?? rulesSets[0];
  if (defaultRules) {
    files['rules.md'] = strToU8(
      frontMatter({ type: 'rules', id: defaultRules.id, slug: defaultRules.slug, title: defaultRules.title, updated_at: defaultRules.updated_at }) +
        currentBody(db, defaultRules.current_version),
    );
  }

  const used = new Set<string>();
  const unique = (p: string) => {
    let out = p;
    for (let i = 2; used.has(out); i++) out = p.replace(/\.md$/, `-${i}.md`);
    used.add(out);
    return out;
  };
  for (const r of rulesSets) {
    if (defaultRules && r.id === defaultRules.id) continue;
    const projectSlug = r.project_id ? (slugOf.get(r.project_id) ?? r.project_id) : undefined;
    files[unique(`rules/${safeName(r.slug, r.id)}.md`)] = strToU8(
      frontMatter({
        type: 'rules',
        id: r.id,
        slug: r.slug,
        title: r.title,
        project: projectSlug,
        is_default: false,
        updated_at: r.updated_at,
      }) + currentBody(db, r.current_version),
    );
  }
  for (const r of tables.role as unknown as RoleRow[]) {
    const links = (tables.role_link as { from_role_id: string; to_role_id: string; type: string }[]).filter((l) => l.from_role_id === r.id).map((l) => `${l.type}: ${slugOf.get(l.to_role_id) ?? l.to_role_id}`);
    const binding = bindings.get(r.id);
    files[unique(`roles/${safeName(r.slug, r.id)}.md`)] = strToU8(
      frontMatter({ type: 'role', id: r.id, slug: r.slug, name: r.name, area: r.area, project: binding?.project_id ? slugOf.get(binding.project_id) : undefined, bound_agent: binding?.agent_id ? slugOf.get(binding.agent_id) : undefined, parent: r.parent_id ? slugOf.get(r.parent_id) : undefined, links: links.length ? links : undefined, edit_any: r.edit_any === 1 || undefined, archived_at: r.archived_at, updated_at: r.updated_at }) +
        currentBody(db, r.current_version) +
        (r.setup_notes ? `\n\n## Setup notes\n\n${r.setup_notes}\n` : ''),
    );
  }
  for (const r of (tables.routine ?? []) as unknown as RoutineRow[]) {
    files[unique(`routines/${safeName(r.name, r.id)}.md`)] = strToU8(
      frontMatter({
        type: 'routine',
        id: r.id,
        name: r.name,
        role: slugOf.get(r.role_id) ?? r.role_id,
        schedule: r.schedule,
        timezone: r.timezone,
        status: r.status,
        external_id: r.external_id,
        last_run_at: r.last_run_at,
        last_run_status: r.last_run_status,
        next_run_at: r.next_run_at,
        project: r.project_id ? slugOf.get(r.project_id) : undefined,
        agent: r.agent_id ? slugOf.get(r.agent_id) : undefined,
        timeout_seconds: r.timeout_seconds ?? undefined,
        retries: r.retries ?? undefined,
        archived_at: r.archived_at,
        updated_at: r.updated_at,
      }) + (r.last_run_result || ''),
    );
  }
  for (const p of tables.project as unknown as ProjectRow[]) {
    files[unique(`projects/${safeName(p.slug, p.id)}.md`)] = strToU8(
      frontMatter({ type: 'project', id: p.id, slug: p.slug, name: p.name, key: p.key, focus: p.focus, state: p.state, repos: JSON.parse(p.repos || '[]'), owner_role: p.owner_role_id ? (slugOf.get(p.owner_role_id) ?? p.owner_role_id) : null, stage: p.stage, live_version: p.live_version, next_version: p.next_version, stage_updated_at: p.stage_updated_at, stage_updated_by: p.stage_updated_by, version_updated_at: p.version_updated_at, version_updated_by: p.version_updated_by, kind: p.kind, archived_at: p.archived_at, updated_at: p.updated_at }) +
        currentBody(db, p.current_version),
    );
  }
  for (const d of tables.document as unknown as DocumentRow[]) {
    const scope = d.scope_type === 'workspace' ? 'workspace' : `${d.scope_type}-${safeName(slugOf.get(d.scope_id ?? '') ?? d.scope_id ?? '', 'unknown')}`;
    files[unique(`documents/${scope}/${safeName(d.title, d.id)}.md`)] = strToU8(
      frontMatter({ type: 'document', id: d.id, title: d.title, kind: d.kind, scope: d.scope_type, scope_ref: d.scope_id ? (slugOf.get(d.scope_id) ?? d.scope_id) : null, files: fileLinksOrNothing(d.files), archived_at: d.archived_at, updated_at: d.updated_at }) +
        currentBody(db, d.current_version),
    );
  }
  const deps = tables.task_dependency as { task_id: string; depends_on_id: string }[];
  const comments = tables.task_comment as { task_id: string; body: string; files?: string; kind?: string; recipient?: string | null; created_at: string; claimed_role: string | null; actor_kind: string }[];
  for (const t of tables.task as unknown as TaskRow[]) {
    const tc = comments.filter((c) => c.task_id === t.id);
    const body = [
      t.description,
      t.result ? `## Result\n\n${t.result}` : '',
      t.blocking_reason ? `## Blocked\n\n${t.blocking_reason}` : '',
      tc.length ? `## Comments\n\n${tc.map((c) => `- ${c.created_at} (${c.claimed_role ?? c.actor_kind}${c.kind && c.kind !== 'comment' ? `, ${c.kind}${c.recipient ? ` to ${c.recipient}` : ''}` : ''}): ${c.body.replace(/\n/g, '\n  ')}${parseFileLinks(c.files).map((f) => `\n  - File: [${f.title.replace(/[\\[\]]/g, '\\$&')}](${f.url})`).join('')}`).join('\n')}` : '',
    ]
      .filter(Boolean)
      .join('\n\n');
    files[unique(`tasks/${safeName(t.title, 'task')}-${t.id.slice(-6)}.md`)] = strToU8(
      frontMatter({
        type: 'task',
        id: t.id,
        title: t.title,
        status: t.status,
        priority: t.priority,
        role: t.role_id ? (slugOf.get(t.role_id) ?? t.role_id) : null,
        project: t.project_id ? (slugOf.get(t.project_id) ?? t.project_id) : null,
        number: t.number,
        reviewer: t.reviewer_role_id ? (slugOf.get(t.reviewer_role_id) ?? t.reviewer_role_id) : null,
        for_owner: t.for_owner === 1 || undefined,
        parent: t.parent_id,
        depends_on: deps.filter((d) => d.task_id === t.id).map((d) => d.depends_on_id),
        files: fileLinksOrNothing(t.files),
        documents: attachedDocumentIds(t).length ? attachedDocumentIds(t) : undefined,
        due_date: t.due_date,
        archived_at: t.archived_at,
        created_at: t.created_at,
        updated_at: t.updated_at,
      }) + body,
    );
  }
  files['README.md'] = strToU8(
    `# Workspace export\n\nExported ${new Date().toISOString()} by workspace-mcp ${VERSION} (format ${EXPORT_FORMAT} v${EXPORT_FORMAT_VERSION}).\n\n` +
      'The Markdown files are readable views with YAML front matter. `workspace.json` holds the complete data, including every version and the log, and is what import reads. `manifest.json` lists a SHA-256 for every file.\n',
  );

  const manifest: Manifest = {
    format: EXPORT_FORMAT,
    format_version: EXPORT_FORMAT_VERSION,
    app_version: VERSION,
    exported_at: new Date().toISOString(),
    counts: Object.fromEntries(Object.entries(tables).map(([k, v]) => [k, v.length])),
    files: Object.fromEntries(Object.entries(files).map(([k, v]) => [k, sha(v)])),
  };
  const zipFiles: Zippable = { 'manifest.json': strToU8(JSON.stringify(manifest, null, 2)) };
  for (const [k, v] of Object.entries(files)) zipFiles[k] = v;
  return { zip: zipSync(zipFiles, { level: 6, mtime: new Date() }), manifest };
}

/** Unpacks and verifies an export: format, version and every file's hash. */
export function readExport(zip: Uint8Array): { manifest: Manifest; data: { member?: { last_review_event_id?: number; event_pruned_through?: number }; tables: Record<string, Rows> } } {
  let total = 0;
  let files: Record<string, Uint8Array>;
  try {
    files = unzipSync(zip, {
      filter: (f) => {
        total += f.originalSize;
        if (total > MAX_UNPACKED) throw new DomainError('invalid', 'Export is too large');
        return f.name === 'manifest.json' || f.name === 'workspace.json';
      },
    });
  } catch (e) {
    if (e instanceof DomainError) throw e;
    throw new DomainError('invalid', 'Not a valid zip file');
  }
  const m = files['manifest.json'];
  const w = files['workspace.json'];
  if (!m || !w) throw new DomainError('invalid', 'Not a workspace export: manifest.json or workspace.json is missing');
  let manifest: Manifest;
  try {
    manifest = JSON.parse(strFromU8(m)) as Manifest;
  } catch {
    throw new DomainError('invalid', 'manifest.json is not valid JSON');
  }
  if (manifest.format !== EXPORT_FORMAT) throw new DomainError('invalid', 'Not a workspace export');
  if (typeof manifest.format_version !== 'number' || manifest.format_version > EXPORT_FORMAT_VERSION) {
    throw new DomainError('invalid', `Export format version ${manifest.format_version} is newer than this server supports (${EXPORT_FORMAT_VERSION}); upgrade first`);
  }
  if (manifest.files?.['workspace.json'] !== sha(w)) throw new DomainError('invalid', 'Integrity check failed: workspace.json does not match its hash');
  const data = JSON.parse(strFromU8(w)) as { tables: Record<string, Rows> };
  if (!data || typeof data.tables !== 'object') throw new DomainError('invalid', 'workspace.json has no tables');
  return { manifest, data };
}

/** True when the member has no content (only the empty rules row created at first start). */
export function isWorkspaceEmpty(db: DB, memberId: string): boolean {
  for (const t of ['version', 'role', 'agent', 'project', 'document', 'task', 'checkpoint', 'routine', 'github_repo', 'github_issue']) {
    if (get(db, `SELECT 1 FROM ${t} WHERE member_id = ? LIMIT 1`, memberId)) return false;
  }
  if (get(db, 'SELECT 1 FROM github_repo_assigner a JOIN github_repo r ON r.id = a.repo_id WHERE r.member_id = ? LIMIT 1', memberId)) return false;
  if (get(db, 'SELECT 1 FROM rules WHERE member_id = ? AND is_default = 0 LIMIT 1', memberId)) return false;
  return true;
}

/** Rejects a GitHub role foreign key that is not a role in this import. */
function importedRoleOrThrow(db: DB, memberId: string, roleId: unknown, field: string): void {
  if (roleId == null || roleId === '') return;
  if (typeof roleId !== 'string') throw invalid(`import ${field} must be a role id`);
  if (!get(db, 'SELECT 1 FROM role WHERE id = ? AND member_id = ?', roleId, memberId)) {
    throw invalid(`import ${field} refers to a role that is not in the import: ${roleId}`);
  }
}

/** Imports into an empty workspace, keeping ids, versions and the log; rebuilds the search index. */
export function importExport(db: DB, memberId: string, zip: Uint8Array): { counts: Record<string, number>; format_version: number; exported_at: string } {
  const { manifest, data } = readExport(zip);
  return tx(db, () => {
    if (!isWorkspaceEmpty(db, memberId)) throw new DomainError('conflict', 'Import only goes into an empty workspace. Restore a backup or use a fresh data directory instead.');
    const counts: Record<string, number> = {};
    // Events already recorded here (for example connection approvals) keep their ids; imported log
    // entries are shifted after them so the append-only log stays ordered and ids never collide.
    const offset = get<{ m: number | null }>(db, 'SELECT max(id) AS m FROM event')!.m ?? 0;
    for (const t of TABLES) {
      const payload = data.tables[t.name] ?? [];
      if (!Array.isArray(payload)) throw new DomainError('invalid', `workspace.json: ${t.name} is not a list`);
      // Chronological replay also rebuilds creation facts from the earliest recorded event in legacy exports.
      const rows = t.name === 'event' ? [...payload].sort((a, b) => Number(a.id) - Number(b.id)) : payload;
      const cols = (all<{ name: string }>(db, `PRAGMA table_info(${t.name})`)).map((c) => c.name);
      if (t.name === 'rules') {
        const importedHaveIds = rows.some((row) => row && typeof row === 'object' && (row as { id?: unknown }).id);
        if (!importedHaveIds) {
          // Pre-titled-rules export: a single row keyed by member, no id. Update the
          // auto-created default set; versions and events are remapped to its id below.
          const r = rows[0] as Record<string, unknown> | undefined;
          if (r) {
            run(
              db,
              'UPDATE rules SET current_version = ?, rev = ?, updated_at = ? WHERE member_id = ? AND is_default = 1',
              r.current_version ?? null,
              r.rev ?? 1,
              r.updated_at ?? new Date().toISOString(),
              memberId,
            );
          }
          counts[t.name] = r ? 1 : 0;
          continue;
        }
        // New export: replace the placeholder default and keep the exported ids.
        run(db, 'DELETE FROM rules WHERE member_id = ?', memberId);
        for (const row of rows) {
          const vals: Record<string, unknown> = { ...(row as Record<string, unknown>), member_id: memberId };
          const use = cols.filter((c) => c in vals);
          run(db, `INSERT INTO ${t.name} (${use.join(',')}) VALUES (${use.map(() => '?').join(',')})`, ...use.map((c) => (vals[c] === undefined ? null : vals[c])));
        }
        counts[t.name] = rows.length;
        continue;
      }
      const defaultRulesId = get<{ id: string }>(db, 'SELECT id FROM rules WHERE member_id = ? AND is_default = 1', memberId)?.id;
      const importedRulesHaveIds = (data.tables.rules ?? []).some((row: unknown) => row && typeof row === 'object' && (row as { id?: unknown }).id);
      const parentSpec = parentSpecFor(t.name);
      for (const row of rows) {
        let vals: Record<string, unknown> = { ...row };
        if (t.member) vals.member_id = memberId;
        // Old exports keyed rules versions and events by the source member id. Point them at
        // this workspace's default rules id. New exports already use the rules row id.
        if ((t.name === 'version' || t.name === 'event') && vals.entity_type === 'rules' && !importedRulesHaveIds && defaultRulesId) {
          vals.entity_id = defaultRulesId;
        }
        if (t.name === 'event') {
          vals.id = Number(vals.id) + offset;
          if (typeof vals.data === 'string') {
            const eventData = JSON.parse(vals.data) as Record<string, unknown>;
            const original = Number(eventData.reverts_event_id);
            if (Number.isSafeInteger(original) && original > 0 && Number.isSafeInteger(original + offset)) {
              vals.data = JSON.stringify({ ...eventData, reverts_event_id: original + offset });
            }
          }
        }
        if (t.name === 'agent') vals.client_id = null;
        if (t.name === 'agent_slug_history') {
          if (typeof vals.slug !== 'string') throw invalid('import agent_slug_history.slug must be a string');
          run(db, 'INSERT INTO agent_slug_history (member_id, slug) VALUES (?, ?) ON CONFLICT (member_id, slug) DO NOTHING', memberId, vals.slug);
          continue;
        }
        if (parentSpec) vals = omitParentColumn(vals, parentSpec);
        if (t.name === 'role_binding') {
          if (typeof vals.role_id !== 'string' || !vals.role_id) throw invalid('import role_binding requires a role id');
          importedRoleOrThrow(db, memberId, vals.role_id, 'role_binding.role_id');
          for (const table of ['project', 'agent'] as const) {
            const id = vals[`${table}_id`];
            if (id != null && (typeof id !== 'string' || !get(db, `SELECT 1 FROM ${table} WHERE id = ? AND member_id = ?`, id, memberId))) {
              throw invalid(`import role_binding refers to a ${table} that is not in the import`);
            }
          }
        }
        if (t.name === 'github_repo') importedRoleOrThrow(db, memberId, vals.default_role_id, 'github_repo.default_role_id');
        if (t.name === 'github_repo_assigner') importedRoleOrThrow(db, memberId, vals.role_id, 'github_repo_assigner.role_id');
        if (t.name === 'github_issue') importedRoleOrThrow(db, memberId, vals.role_id, 'github_issue.role_id');
        const use = cols.filter((c) => c in vals);
        run(db, `INSERT INTO ${t.name} (${use.join(',')}) VALUES (${use.map(() => '?').join(',')})`, ...use.map((c) => (vals[c] === undefined ? null : vals[c])));
      }
      if (parentSpec) applyImportedParentLinks(db, memberId, rows as Record<string, unknown>[], parentSpec);
      counts[t.name] = rows.length;
    }
    const lr = Number(data.member?.last_review_event_id ?? 0);
    if (lr > 0) run(db, 'UPDATE member SET last_review_event_id = ? WHERE id = ?', lr + offset, memberId);
    const pruned = data.member?.event_pruned_through;
    if (pruned !== undefined) {
      if (!Number.isSafeInteger(pruned) || pruned < 0 || !Number.isSafeInteger(pruned + offset)) throw invalid('Invalid archived audit cursor');
      // Some retained operational facts may precede the boundary, but an archive receipt
      // and the retained suffix follow it.
      const last = (data.tables.event ?? []).reduce((max, row) => Math.max(max, Number(row.id)), 0);
      if (pruned > 0 && (!Number.isSafeInteger(last) || pruned >= Number(last))) throw invalid('Archived audit cursor must precede the latest retained event');
      if (pruned > 0) run(db, 'UPDATE member SET event_pruned_through = ? WHERE id = ?', pruned + offset, memberId);
    }
    // Older exports omit project key / task numbers; fill them the same way as migration 27.
    backfillTaskShortNumbers(db, memberId);
    // Older exports omit when a task's assignment began and who closed it; fill them as migration 46 does.
    backfillTaskAssignmentFacts(db, memberId);
    // Rebuild the search index from the imported current state.
    for (const r of all<RoleRow>(db, 'SELECT * FROM role WHERE member_id = ?', memberId)) indexRole(db, r);
    for (const p of all<ProjectRow>(db, 'SELECT * FROM project WHERE member_id = ?', memberId)) indexProject(db, p);
    for (const d of all<DocumentRow>(db, 'SELECT * FROM document WHERE member_id = ?', memberId)) indexDocument(db, d);
    for (const t of all<TaskRow>(db, 'SELECT * FROM task WHERE member_id = ?', memberId)) indexTask(db, t);
    for (const r of all<RoutineRow>(db, 'SELECT * FROM routine WHERE member_id = ?', memberId)) indexRoutine(db, r);
    // Issues must be indexed here: a later incremental sync skips unchanged rows (imported since / sync_cursor).
    for (const i of all<{ id: string; number: number; title: string; body: string; full_name: string }>(
      db,
      `SELECT i.id, i.number, i.title, i.body, r.full_name FROM github_issue i JOIN github_repo r ON r.id = i.repo_id WHERE i.member_id = ?`,
      memberId,
    )) {
      indexEntity(db, memberId, 'issue', i.id, `${i.full_name}#${i.number} ${i.title}`, i.body);
    }
    return { counts, format_version: manifest.format_version, exported_at: manifest.exported_at };
  });
}
