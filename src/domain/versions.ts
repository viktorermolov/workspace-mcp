import { diffLines } from 'diff';
import { get, now, run, tx, type DB } from '../db/db.ts';
import { assertCanEditEntity, entityOwnerRoleId, withOwnerRole } from './access.ts';
import { addVersion, checkRev, currentVersionNumber, getVersion, invalid, listVersions, notFound, recordEvent, type Actor, type VersionedType } from './core.ts';
import { requireRoutine, indexRoutine } from './routines.ts';
import { findRules, indexDocument, indexProject, indexRole, logLabel, requireDocument, requireProject, requireRole, type ProjectRow, type RoleRow } from './entities.ts';
import { requireTask } from './tasks.ts';

export interface DiffLine {
  op: '+' | '-' | ' ';
  text: string;
}

/** Line-by-line comparison. Unchanged runs longer than 2*context are collapsed into a marker. */
export function lineDiff(a: string, b: string, context = 3): { lines: DiffLine[]; added: number; removed: number } {
  // Compare whole lines: a missing final newline must not make the last line look changed.
  const nl = (t: string) => (t === '' || t.endsWith('\n') ? t : t + '\n');
  const parts = diffLines(nl(a), nl(b));
  const lines: DiffLine[] = [];
  let added = 0;
  let removed = 0;
  for (const p of parts) {
    const ls = p.value.replace(/\n$/, '').split('\n');
    const op: DiffLine['op'] = p.added ? '+' : p.removed ? '-' : ' ';
    if (op === '+') added += ls.length;
    if (op === '-') removed += ls.length;
    for (const text of ls) lines.push({ op, text });
  }
  if (context < 0) return { lines, added, removed };
  const keep = new Array(lines.length).fill(false);
  lines.forEach((l, i) => {
    if (l.op !== ' ') for (let j = Math.max(0, i - context); j <= Math.min(lines.length - 1, i + context); j++) keep[j] = true;
  });
  const out: DiffLine[] = [];
  let skipped = 0;
  lines.forEach((l, i) => {
    if (keep[i]) {
      if (skipped) out.push({ op: ' ', text: `… ${skipped} unchanged line${skipped === 1 ? '' : 's'} …` });
      skipped = 0;
      out.push(l);
    } else skipped++;
  });
  if (skipped && out.length) out.push({ op: ' ', text: `… ${skipped} unchanged line${skipped === 1 ? '' : 's'} …` });
  return { lines: out, added, removed };
}

export function diffText(d: { lines: DiffLine[] }): string {
  return d.lines.map((l) => `${l.op} ${l.text}`).join('\n');
}

/** Resolves a versioned entity reference to its internal id. */
export function versionedId(db: DB, memberId: string, type: VersionedType, ref?: string): string {
  if (type === 'rules') {
    const r = findRules(db, memberId, ref);
    if (!r) throw notFound('working rules', ref ?? memberId);
    return r.id;
  }
  if (!ref) throw notFound(type, '(missing id)');
  if (type === 'role') return requireRole(db, memberId, ref).id;
  if (type === 'project') return requireProject(db, memberId, ref).id;
  if (type === 'task') return requireTask(db, memberId, ref).id;
  if (type === 'document') return requireDocument(db, memberId, ref).id;
  if (type === 'routine') return requireRoutine(db, memberId, ref).id;
  const unreachable: never = type;
  throw notFound(unreachable, ref ?? '');
}

export function versionHistory(db: DB, memberId: string, type: VersionedType, ref: string | undefined, limit = 50, before?: number) {
  const id = versionedId(db, memberId, type, ref);
  return listVersions(db, type, id, limit, before).map((v) => ({
    number: v.number,
    author: v.actor_kind === 'owner' ? 'owner' : v.actor_kind === 'system' ? 'system' : { connection: v.connection_name, role: v.claimed_role, ...(v.agent ? { agent: v.agent } : {}) },
    note: v.note,
    rollback_of: v.rollback_of,
    created_at: v.created_at,
  }));
}

export function compareVersions(db: DB, memberId: string, type: VersionedType, ref: string | undefined, from: number, to: number, context = 3) {
  const id = versionedId(db, memberId, type, ref);
  const a = from === 0 ? '' : getVersion(db, type, id, from).body;
  const b = getVersion(db, type, id, to).body;
  const d = lineDiff(a, b, context);
  return { type, id, from, to, added: d.added, removed: d.removed, diff: d.lines };
}

const entityTable: Record<Exclude<VersionedType, 'rules' | 'task'>, string> = { role: 'role', project: 'project', document: 'document', routine: 'routine' };

/** Rollback = a new version with the text of an old one. Nothing is erased. */
export function rollback(db: DB, actor: Actor, type: VersionedType, ref: string | undefined, toNumber: number, rev: number | undefined, note?: string) {
  if (type === 'task') throw invalid('Task versions stay immutable. Save the task to record a new version; rollback does not rewrite a task.');
  return tx(db, () => {
    const id = versionedId(db, actor.memberId, type, ref);
    assertCanEditEntity(db, actor, type, id);
    if (type === 'rules' && get<{ archived_at: string | null }>(db, 'SELECT archived_at FROM rules WHERE id = ?', id)?.archived_at) {
      throw invalid('this rules set is archived; restore it with archive (restore=true) before rolling it back');
    }
    const target = getVersion(db, type, id, toNumber);
    const current =
      type === 'rules'
        ? get<{ rev: number; current_version: number | null }>(db, 'SELECT rev, current_version FROM rules WHERE id = ?', id)!
        : get<{ rev: number; current_version: number | null }>(db, `SELECT rev, current_version FROM ${entityTable[type]} WHERE id = ?`, id)!;
    const versionField = type === 'role' ? 'instruction_version' : type === 'project' ? 'description_version' : type === 'routine' ? 'prompt_version' : 'version';
    if (rev !== undefined) {
      checkRev(type, type === 'rules' ? 'rules' : id, current.rev, rev, {
        version: currentVersionNumber(db, current.current_version),
        versionField: type === 'rules' ? 'version (working_rules_version in start)' : versionField,
        revField: type === 'rules' ? 'rev (working_rules_rev in start)' : 'rev',
      });
    }
    const v = addVersion(db, actor, type, id, target.body, note ?? `Rollback to version ${toNumber}`, target.id);
    if (type === 'rules') run(db, 'UPDATE rules SET rev = rev + 1, updated_at = ? WHERE id = ?', now(), id);
    else run(db, `UPDATE ${entityTable[type]} SET rev = rev + 1, updated_at = ? WHERE id = ?`, now(), id);
    if (type === 'document') {
      indexDocument(db, requireDocument(db, actor.memberId, id));
    } else if (type === 'role') {
      indexRole(db, get<RoleRow>(db, 'SELECT * FROM role WHERE id = ?', id)!);
    } else if (type === 'routine') {
      indexRoutine(db, requireRoutine(db, actor.memberId, id));
    } else if (type === 'project') {
      indexProject(db, get<ProjectRow>(db, 'SELECT * FROM project WHERE id = ?', id)!);
    }
    const action = type === 'rules' ? 'rules.updated' : type === 'role' ? 'role.instruction_updated' : `${type}.updated`;
    const label = type === 'rules' ? (findRules(db, actor.memberId, id)?.title ?? 'Working rules') : logLabel(db, type, id);
    const owner = entityOwnerRoleId(db, actor.memberId, type, id);
    recordEvent(db, actor, type, id, action, `${label} rolled back to version ${toNumber} (new version ${v.number})`, withOwnerRole(db, owner === 'rules' ? null : owner, {
      version: v.number,
      rollback_to: toNumber,
      changed: [type === 'role' ? 'instruction' : type === 'document' ? 'body' : type === 'project' ? 'description' : type === 'routine' ? 'prompt' : 'text'],
    }));
    return { type, id, new_version: v.number, restored_from: toNumber };
  });
}
