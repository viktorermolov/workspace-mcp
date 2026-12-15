import { all, get, tx, type DB } from '../db/db.ts';
import { compensateCoordinatorReceipt, coordinatorReceipt } from './audit-coordinator.ts';
import { agentView, requireAgent, saveAgent } from './agents.ts';
import { DomainError, notFound, parseEvent, type Actor, type EventRecord } from './core.ts';
import { setArchived, type ArchivableType } from './entities.ts';
import { PRIORITIES, requireTask, saveTask, type Priority } from './tasks.ts';

type Delta = { from: unknown; to: unknown };
const conflict = () => new DomainError('conflict', 'Recorded values no longer match the item. Review its current state before changing it.');
const unsupported = () => new DomainError('invalid', 'This audit entry cannot be rolled back automatically.');

const isDelta = (d: unknown): d is Delta => !!d && typeof d === 'object' && Object.hasOwn(d, 'from') && Object.hasOwn(d, 'to');
const roleList = (v: unknown): v is string[] => Array.isArray(v) && v.every((s) => typeof s === 'string' && /^[a-z0-9][a-z0-9-]{0,199}$/.test(s));
const priority = (v: unknown): v is Priority => typeof v === 'string' && (PRIORITIES as readonly string[]).includes(v);
const date = (v: unknown): v is string | null => v === null || (typeof v === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(v));
const taskId = (v: unknown): v is string => typeof v === 'string' && /^task_[a-z0-9]+$/.test(v);
const nullableTaskId = (v: unknown): v is string | null => v === null || taskId(v);
const taskIds = (v: unknown): v is string[] => Array.isArray(v) && v.length <= 50 && v.every(taskId);
const taskValidators: Partial<Record<string, (v: unknown) => boolean>> = {
  priority, due_date: date, parent_id: nullableTaskId, depends_on: taskIds,
};
const archivalTypes: ArchivableType[] = ['task', 'role', 'project', 'document', 'routine', 'rules'];
const auditArchival = (e: Pick<EventRecord, 'entity_type' | 'action' | 'data'>) => {
  const expected = e.action === `${e.entity_type}.archived` ? true : e.action === `${e.entity_type}.restored` ? false : undefined;
  const before = (e.data.before as { archived?: unknown } | undefined)?.archived;
  const after = (e.data.after as { archived?: unknown } | undefined)?.archived;
  return expected !== undefined && before === !expected && after === expected && archivalTypes.includes(e.entity_type as ArchivableType)
    ? { type: e.entity_type as ArchivableType, before, after }
    : undefined;
};
const listEq = (a: string[], b: string[]) => JSON.stringify([...a].sort()) === JSON.stringify([...b].sort());

/** A narrow whitelist: never restore grants, claim ownership, deleted entries, secrets or request bodies. */
export function auditEntryCanRollback(e: Pick<EventRecord, 'entity_type' | 'entity_id' | 'action' | 'data'>): boolean {
  if (!e.entity_id || e.data.irreversible === true) return false;
  if (auditArchival(e) || coordinatorReceipt(e)) return true;
  if (e.entity_type === 'task' && e.action === 'task.updated') {
    const data = e.data.changes;
    if (!data || typeof data !== 'object' || Array.isArray(data)) return false;
    const deltas = Object.entries(data);
    return !!deltas.length && deltas.every(([k, v]) => {
      const validate = Object.hasOwn(taskValidators, k) ? taskValidators[k] : undefined;
      return isDelta(v) && !!validate && validate(v.from) && validate(v.to);
    });
  }
  if (e.entity_type === 'agent' && e.action === 'agent.updated') {
    const { changed, before, after, platform_side_effects } = e.data;
    return platform_side_effects === undefined && Array.isArray(changed) && changed.length === 1 && changed[0] === 'roles' &&
      !!before && typeof before === 'object' && roleList((before as Record<string, unknown>).roles) &&
      !!after && typeof after === 'object' && roleList((after as Record<string, unknown>).roles);
  }
  return false;
}

/** Apply the narrowly supported change through the ordinary domain permissions and validation. */
export function rollbackAuditEntry(db: DB, actor: Actor, eventId: number) {
  return tx(db, () => {
    const raw = get<Record<string, unknown>>(db, 'SELECT * FROM event WHERE member_id = ? AND id = ?', actor.memberId, eventId);
    if (!raw) throw notFound('audit event', String(eventId));
    const e = parseEvent(raw);
    if (!auditEntryCanRollback(e)) throw unsupported();
    const receipt = coordinatorReceipt(e);
    if (receipt) return compensateCoordinatorReceipt(db, actor, e, receipt);
    const audit = { reverts_event_id: e.id };
    const archival = auditArchival(e);
    if (archival) {
      // Entity type comes from a fixed allowlist; setArchived rechecks normal permissions.
      const current = get<{ archived_at: string | null }>(db, `SELECT archived_at FROM ${archival.type} WHERE member_id = ? AND id = ?`, actor.memberId, e.entity_id);
      if (!current || !!current.archived_at !== archival.after) throw conflict();
      return setArchived(db, actor, archival.type, e.entity_id!, archival.before, audit);
    }
    if (e.entity_type === 'task') {
      const row = requireTask(db, actor.memberId, e.entity_id!);
      const deltas = e.data.changes as {
        priority?: { from: Priority; to: Priority };
        due_date?: { from: string | null; to: string | null };
        parent_id?: { from: string | null; to: string | null };
        depends_on?: { from: string[]; to: string[] };
      };
      if (row.archived_at ||
          (deltas.priority && row.priority !== deltas.priority.to) ||
          (deltas.due_date && row.due_date !== deltas.due_date.to) ||
          (deltas.parent_id && row.parent_id !== deltas.parent_id.to)) throw conflict();
      if (deltas.depends_on) {
        const current = all<{ depends_on_id: string }>(db, 'SELECT depends_on_id FROM task_dependency WHERE task_id = ?', row.id).map((r) => r.depends_on_id);
        if (!listEq(current, deltas.depends_on.to)) throw conflict();
      }
      return saveTask(db, actor, {
        id: row.id, rev: row.rev,
        priority: deltas.priority?.from, due_date: deltas.due_date?.from,
        parent_id: deltas.parent_id?.from, depends_on: deltas.depends_on?.from,
      }, audit);
    }
    if (actor.kind !== 'owner') throw new DomainError('forbidden', 'only the owner can restore earlier agent assignments');
    const row = requireAgent(db, actor.memberId, e.entity_id!);
    const before = (e.data.before as { roles: string[] }).roles;
    const after = (e.data.after as { roles: string[] }).roles;
    if (row.archived_at || !listEq(agentView(db, row).roles.map((r) => r.slug), after)) throw conflict();
    return saveAgent(db, actor, { id: row.id, rev: row.rev, roles: before }, audit);
  });
}
