import { all, get, now, run, tx, type DB } from '../db/db.ts';
import { addVersion, checkLen, checkRev, currentBody, idempotent, indexEntity, invalid, LIMITS, newId, notFound, recordEvent, type Actor } from './core.ts';
import { assertCanEdit, withOwnerRole } from './access.ts';
import { requireProject, requireRole } from './entities.ts';

export const ROUTINE_STATUSES = ['enabled', 'paused'] as const;
export type RoutineStatus = (typeof ROUTINE_STATUSES)[number];

export const ROUTINE_RUN_STATUSES = ['ok', 'failed'] as const;
export type RoutineRunStatus = (typeof ROUTINE_RUN_STATUSES)[number];

/** Runs returned on get / owner detail. Older runs stay in the table until prune. */
export const ROUTINE_RUN_VIEW_LIMIT = 20;
/** Soft cap per routine; prune after each append. */
export const ROUTINE_RUN_KEEP = 100;
const MAX_TIMEOUT_SECONDS = 86_400;
const MAX_RETRIES = 100;

export interface RoutineRow {
  id: string;
  member_id: string;
  role_id: string;
  name: string;
  schedule: string;
  timezone: string;
  status: RoutineStatus;
  external_id: string | null;
  last_run_at: string | null;
  last_run_result: string;
  last_run_status: RoutineRunStatus | null;
  next_run_at: string | null;
  project_id: string | null;
  agent_id: string | null;
  timeout_seconds: number | null;
  retries: number | null;
  current_version: number | null;
  rev: number;
  archived_at: string | null;
  created_at: string;
  updated_at: string;
}

export interface RoutineRunRow {
  id: string;
  member_id: string;
  routine_id: string;
  ran_at: string;
  status: RoutineRunStatus;
  log: string;
  created_at: string;
}

export function requireRoutine(db: DB, memberId: string, id: string): RoutineRow {
  const r = get<RoutineRow>(db, 'SELECT * FROM routine WHERE member_id = ? AND id = ?', memberId, id);
  if (!r) throw notFound('routine', id);
  return r;
}

export function listRoutines(db: DB, memberId: string, opts: { roleId?: string; includeArchived?: boolean } = {}): RoutineRow[] {
  const conds = ['r.member_id = ?'];
  const vals: unknown[] = [memberId];
  if (opts.roleId) (conds.push('r.role_id = ?'), vals.push(opts.roleId));
  if (!opts.includeArchived) conds.push('r.archived_at IS NULL');
  return all<RoutineRow>(db, `SELECT r.* FROM routine r WHERE ${conds.join(' AND ')} ORDER BY r.name, r.id`, ...vals);
}

/** Owner dashboard listing. Switch archive scope and apply filters before paging. */
export const ROUTINE_PAGE_SIZE = 200;

export function listOwnerRoutines(
  db: DB,
  memberId: string,
  options: { status?: string; role?: string; agent?: string; offset?: string; archived?: string; errors?: string; upcoming?: string; group?: string },
  { workOnly = false }: { workOnly?: boolean } = {},
) {
  const { status, role, agent, archived } = options;
  const errors = options.errors === '1';
  const upcoming = options.upcoming === '1';
  const offset = Number(options.offset ?? 0);
  if (!Number.isSafeInteger(offset) || offset < 0 || offset > Number.MAX_SAFE_INTEGER - ROUTINE_PAGE_SIZE) {
    throw invalid('offset must be a nonnegative integer');
  }
  if (status !== undefined && !(ROUTINE_STATUSES as readonly string[]).includes(status)) {
    throw invalid('status must be enabled or paused');
  }
  if (errors && upcoming) throw invalid('pass only one of errors=1 or upcoming=1');
  if ((errors || upcoming) && (status !== undefined || archived === '1')) {
    throw invalid('errors=1 and upcoming=1 cannot be combined with status or archived=1');
  }
  const conditions = ['r.member_id = ?', archived === '1' ? 'r.archived_at IS NOT NULL' : 'r.archived_at IS NULL'];
  const values: (string | number)[] = [memberId];
  // The owner's Routines page lists work routines only; those of a personal project live on Personal (#514).
  if (workOnly) conditions.push("(kp.id IS NULL OR kp.kind <> 'personal')");
  if (status !== undefined) {
    conditions.push('r.status = ?');
    values.push(status);
  }
  if (errors) conditions.push("r.last_run_status = 'failed'");
  if (upcoming) {
    conditions.push("r.status = 'enabled'");
    conditions.push('r.next_run_at IS NOT NULL');
    conditions.push("julianday(r.next_run_at) >= julianday('now')");
  }
  if (role !== undefined) {
    conditions.push('(role.slug = ? OR role.id = ?)');
    values.push(role, role);
  }
  if (agent) {
    conditions.push('r.agent_id = (SELECT id FROM agent WHERE member_id = r.member_id AND slug = ?)');
    values.push(agent);
  }
  // The owner's page groups by project or by agent (#526): ordering by the group first keeps each group in one
  // run across the 200-routine pages, the group with no project or no agent last.
  const grouped = options.group === 'project'
    ? 'kp.id IS NULL, lower(kp.name), kp.slug, '
    : options.group === 'agent' ? 'ga.id IS NULL, lower(ga.name), ga.slug, ' : '';
  const order = upcoming ? 'julianday(r.next_run_at) ASC, r.name, r.id' : `${grouped}r.name, r.id`;
  const rows = all<RoutineRow & { role_slug: string; project_kind: string | null }>(db,
    `SELECT r.*, role.slug AS role_slug, kp.kind AS project_kind
       FROM routine r JOIN role ON role.id = r.role_id AND role.member_id = r.member_id
       LEFT JOIN project kp ON kp.id = r.project_id
       LEFT JOIN agent ga ON ga.id = r.agent_id
      WHERE ${conditions.join(' AND ')} ORDER BY ${order} LIMIT ? OFFSET ?`,
    ...values, ROUTINE_PAGE_SIZE + 1, offset,
  );
  const hasMore = rows.length > ROUTINE_PAGE_SIZE;
  return {
    routines: rows.slice(0, ROUTINE_PAGE_SIZE).map((r) => routineListItem(db, r)),
    has_more: hasMore,
    next_offset: hasMore ? offset + ROUTINE_PAGE_SIZE : null,
  };
}

function roleSlug(db: DB, roleId: string): string {
  return get<{ slug: string }>(db, 'SELECT slug FROM role WHERE id = ?', roleId)?.slug ?? roleId;
}

function slugOf(db: DB, table: 'project' | 'agent', id: string | null): string | null {
  if (!id) return null;
  return get<{ slug: string }>(db, `SELECT slug FROM ${table} WHERE id = ?`, id)?.slug ?? null;
}

function routineListItem(db: DB, r: RoutineRow & { role_slug?: string; project_kind?: string | null }) {
  return {
    id: r.id,
    name: r.name,
    role: r.role_slug ?? roleSlug(db, r.role_id),
    schedule: r.schedule,
    timezone: r.timezone,
    status: r.status,
    last_run_at: r.last_run_at,
    last_run_result: r.last_run_result.slice(0, LIMITS.preview),
    last_run_status: r.last_run_status,
    next_run_at: r.next_run_at,
    project: slugOf(db, 'project', r.project_id),
    agent: slugOf(db, 'agent', r.agent_id),
    timeout_seconds: r.timeout_seconds,
    retries: r.retries,
    archived: r.archived_at !== null,
    // True for a routine of a personal project. The owner Routines list leaves those out (#514); this tags one opened by its address.
    personal: r.project_kind === 'personal',
  };
}

function listRoutineRuns(db: DB, routineId: string, limit = ROUTINE_RUN_VIEW_LIMIT) {
  return all<RoutineRunRow>(
    db,
    'SELECT * FROM routine_run WHERE routine_id = ? ORDER BY julianday(ran_at) DESC, id DESC LIMIT ?',
    routineId,
    limit,
  ).map((runRow) => ({
    id: runRow.id,
    ran_at: runRow.ran_at,
    status: runRow.status,
    log: runRow.log.length > LIMITS.preview
      ? `${runRow.log.slice(0, LIMITS.preview)}… (${runRow.log.length - LIMITS.preview} more characters)`
      : runRow.log,
  }));
}

function promptVersionNumber(db: DB, versionId: number | null): number {
  return versionId ? (get<{ number: number }>(db, 'SELECT number FROM version WHERE id = ?', versionId)?.number ?? 0) : 0;
}

export function routineView(db: DB, r: RoutineRow) {
  return {
    id: r.id,
    name: r.name,
    role: roleSlug(db, r.role_id),
    role_id: r.role_id,
    schedule: r.schedule,
    timezone: r.timezone,
    status: r.status,
    external_id: r.external_id,
    last_run_at: r.last_run_at,
    last_run_result: r.last_run_result,
    last_run_status: r.last_run_status,
    next_run_at: r.next_run_at,
    project: slugOf(db, 'project', r.project_id),
    project_id: r.project_id,
    agent: slugOf(db, 'agent', r.agent_id),
    agent_id: r.agent_id,
    timeout_seconds: r.timeout_seconds,
    retries: r.retries,
    prompt: currentBody(db, r.current_version),
    prompt_version: promptVersionNumber(db, r.current_version),
    runs: listRoutineRuns(db, r.id),
    rev: r.rev,
    archived: !!r.archived_at,
    created_at: r.created_at,
    updated_at: r.updated_at,
  };
}

export function routineSummary(db: DB, r: RoutineRow, resultMax = LIMITS.preview) {
  const result = r.last_run_result;
  return {
    id: r.id,
    name: r.name,
    role: roleSlug(db, r.role_id),
    schedule: r.schedule,
    timezone: r.timezone,
    status: r.status,
    last_run_at: r.last_run_at,
    last_run_result: result.length > resultMax ? `${result.slice(0, resultMax)}… (${result.length - resultMax} more characters, use get for the full text)` : result,
    last_run_status: r.last_run_status,
    next_run_at: r.next_run_at,
    project: slugOf(db, 'project', r.project_id),
    agent: slugOf(db, 'agent', r.agent_id),
    timeout_seconds: r.timeout_seconds,
    retries: r.retries,
    archived: !!r.archived_at,
  };
}

export function indexRoutine(db: DB, r: RoutineRow): void {
  indexEntity(
    db,
    r.member_id,
    'routine',
    r.id,
    r.name,
    [r.schedule, r.timezone, r.status, r.external_id ?? '', r.last_run_result, r.last_run_status ?? '', currentBody(db, r.current_version)].filter(Boolean).join('\n'),
  );
}

export interface SaveRoutineInput {
  id?: string;
  rev?: number;
  name?: string;
  role?: string;
  schedule?: string;
  timezone?: string;
  status?: RoutineStatus;
  external_id?: string | null;
  last_run_at?: string | null;
  last_run_result?: string;
  last_run_status?: RoutineRunStatus | null;
  next_run_at?: string | null;
  project?: string | null;
  agent?: string | null;
  timeout_seconds?: number | null;
  retries?: number | null;
  /** The routine's instruction text, up to LIMITS.prompt characters. Every change is a new version. */
  prompt?: string;
  /** Stored with the new prompt version. */
  note?: string;
  idempotency_key?: string;
}

function assertTimeZone(tz: string): void {
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: tz }).format();
  } catch {
    throw invalid(`unknown timezone "${tz}"; use an IANA name such as America/Los_Angeles`);
  }
}

function assertTime(field: string, value: string): void {
  if (!Number.isFinite(Date.parse(value))) throw invalid(`${field} must be an ISO 8601 timestamp`);
}

function requireActiveRole(db: DB, memberId: string, ref: string) {
  const role = requireRole(db, memberId, ref);
  if (role.archived_at) throw invalid(`role "${ref}" is archived; restore it before attaching a routine`);
  return role;
}

function requireActiveProject(db: DB, memberId: string, ref: string) {
  const project = requireProject(db, memberId, ref);
  if (project.archived_at) throw invalid(`project "${ref}" is archived; restore it before attaching a routine`);
  return project;
}

function requireActiveAgent(db: DB, memberId: string, ref: string) {
  const a = get<{ id: string; slug: string; archived_at: string | null }>(
    db,
    'SELECT id, slug, archived_at FROM agent WHERE member_id = ? AND (id = ? OR slug = ?)',
    memberId,
    ref,
    ref,
  );
  if (!a) throw invalid(`agent not found: ${ref}`);
  if (a.archived_at) throw invalid(`agent "${a.slug}" is archived`);
  return a;
}

function assertRunStatus(value: string): asserts value is RoutineRunStatus {
  if (!(ROUTINE_RUN_STATUSES as readonly string[]).includes(value)) {
    throw invalid(`last_run_status must be ${ROUTINE_RUN_STATUSES.join(' or ')}`);
  }
}

function assertTimeout(value: number | null): void {
  if (value === null) return;
  if (!Number.isSafeInteger(value) || value <= 0 || value > MAX_TIMEOUT_SECONDS) {
    throw invalid(`timeout_seconds must be an integer from 1 to ${MAX_TIMEOUT_SECONDS}`);
  }
}

function assertRetries(value: number | null): void {
  if (value === null) return;
  if (!Number.isSafeInteger(value) || value < 0 || value > MAX_RETRIES) {
    throw invalid(`retries must be an integer from 0 to ${MAX_RETRIES}`);
  }
}

function appendRoutineRun(
  db: DB,
  memberId: string,
  routineId: string,
  ranAt: string,
  status: RoutineRunStatus,
  log: string,
): void {
  const at = now();
  run(
    db,
    `INSERT INTO routine_run (id, member_id, routine_id, ran_at, status, log, created_at) VALUES (?,?,?,?,?,?,?)`,
    newId('rrn'),
    memberId,
    routineId,
    ranAt,
    status,
    log,
    at,
  );
  const excess = all<{ id: string }>(
    db,
    `SELECT id FROM routine_run WHERE routine_id = ? ORDER BY julianday(ran_at) DESC, id DESC LIMIT -1 OFFSET ?`,
    routineId,
    ROUTINE_RUN_KEEP,
  );
  for (const row of excess) run(db, 'DELETE FROM routine_run WHERE id = ?', row.id);
}

export function saveRoutine(db: DB, actor: Actor, input: SaveRoutineInput) {
  checkLen('name', input.name, LIMITS.title);
  checkLen('schedule', input.schedule, LIMITS.shortText);
  checkLen('timezone', input.timezone, 100);
  checkLen('external_id', input.external_id, 200);
  checkLen('last_run_result', input.last_run_result, LIMITS.shortText);
  checkLen('prompt', input.prompt, LIMITS.prompt);
  checkLen('note', input.note, LIMITS.shortText);
  if (input.timezone !== undefined) {
    if (!input.timezone.trim()) throw invalid('timezone must not be empty');
    assertTimeZone(input.timezone);
  }
  if (input.status !== undefined && !(ROUTINE_STATUSES as readonly string[]).includes(input.status)) {
    throw invalid(`status must be ${ROUTINE_STATUSES.join(' or ')}`);
  }
  if (input.last_run_status !== undefined && input.last_run_status !== null) assertRunStatus(input.last_run_status);
  if (input.last_run_at) assertTime('last_run_at', input.last_run_at);
  if (input.next_run_at) assertTime('next_run_at', input.next_run_at);
  if (input.timeout_seconds !== undefined) assertTimeout(input.timeout_seconds);
  if (input.retries !== undefined) assertRetries(input.retries);
  return tx(db, () => {
    if (!input.id) {
      return idempotent(db, actor.memberId, input.idempotency_key, 'save_routine', () => {
        if (!input.name?.trim()) throw invalid('name is required to create a routine');
        if (!input.role?.trim()) throw invalid('role is required to create a routine');
        if (!input.schedule?.trim()) throw invalid('schedule is required to create a routine');
        const role = requireActiveRole(db, actor.memberId, input.role);
        assertCanEdit(db, actor, role.id, { what: 'routine' });
        const tz = input.timezone?.trim() || 'UTC';
        assertTimeZone(tz);
        const projectId = input.project === undefined || input.project === null
          ? null
          : requireActiveProject(db, actor.memberId, input.project).id;
        const agentId = input.agent === undefined || input.agent === null
          ? null
          : requireActiveAgent(db, actor.memberId, input.agent).id;
        const id = newId('rtn');
        const at = now();
        const lastRunAt = input.last_run_at ?? null;
        // A new last_run_at without an explicit status records the run as ok (not a previous status).
        const lastRunStatus = lastRunAt
          ? (input.last_run_status ?? 'ok')
          : (input.last_run_status === undefined ? null : input.last_run_status);
        const lastRunResult = input.last_run_result ?? '';
        run(
          db,
          `INSERT INTO routine (
             id, member_id, role_id, name, schedule, timezone, status, external_id,
             last_run_at, last_run_result, last_run_status, next_run_at,
             project_id, agent_id, timeout_seconds, retries,
             rev, created_at, updated_at
           ) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,1,?,?)`,
          id,
          actor.memberId,
          role.id,
          input.name.trim(),
          input.schedule.trim(),
          tz,
          input.status ?? 'enabled',
          input.external_id === undefined ? null : input.external_id,
          lastRunAt,
          lastRunResult,
          lastRunStatus,
          input.next_run_at ?? null,
          projectId,
          agentId,
          input.timeout_seconds ?? null,
          input.retries ?? null,
          at,
          at,
        );
        if (input.prompt) addVersion(db, actor, 'routine', id, input.prompt, input.note);
        if (lastRunAt) {
          appendRoutineRun(db, actor.memberId, id, lastRunAt, lastRunStatus as RoutineRunStatus, lastRunResult);
        }
        const row = requireRoutine(db, actor.memberId, id);
        indexRoutine(db, row);
        recordEvent(db, actor, 'routine', id, 'routine.created', `Routine "${row.name}" created`, withOwnerRole(db, role.id, { role: role.slug, status: row.status }));
        return routineView(db, row);
      });
    }
    const row = requireRoutine(db, actor.memberId, input.id);
    assertCanEdit(db, actor, row.role_id, { what: 'routine' });
    checkRev('routine', row.id, row.rev, input.rev);
    const changed: string[] = [];
    const before: Record<string, unknown> = {};
    const after: Record<string, unknown> = {};
    const sets: string[] = [];
    const vals: unknown[] = [];
    const setText = (field: string, from: string, to: string) => {
      before[field] = { characters: from.length };
      after[field] = { characters: to.length };
    };
    if (input.name !== undefined && input.name.trim() !== row.name) {
      if (!input.name.trim()) throw invalid('name must not be empty');
      const next = input.name.trim();
      sets.push('name = ?');
      vals.push(next);
      changed.push('name');
      before.name = row.name;
      after.name = next;
    }
    if (input.role !== undefined) {
      const role = requireActiveRole(db, actor.memberId, input.role);
      assertCanEdit(db, actor, role.id, { what: 'routine' });
      if (role.id !== row.role_id) {
        sets.push('role_id = ?');
        vals.push(role.id);
        changed.push('role');
        before.role_id = row.role_id;
        after.role_id = role.id;
      }
    }
    if (input.schedule !== undefined && input.schedule.trim() !== row.schedule) {
      if (!input.schedule.trim()) throw invalid('schedule must not be empty');
      const next = input.schedule.trim();
      sets.push('schedule = ?');
      vals.push(next);
      changed.push('schedule');
      before.schedule = row.schedule;
      after.schedule = next;
    }
    if (input.timezone !== undefined && input.timezone !== row.timezone) {
      sets.push('timezone = ?');
      vals.push(input.timezone);
      changed.push('timezone');
      before.timezone = row.timezone;
      after.timezone = input.timezone;
    }
    if (input.status !== undefined && input.status !== row.status) {
      sets.push('status = ?');
      vals.push(input.status);
      changed.push('status');
      before.status = row.status;
      after.status = input.status;
    }
    if (input.external_id !== undefined && input.external_id !== row.external_id) {
      sets.push('external_id = ?');
      vals.push(input.external_id);
      changed.push('external_id');
      before.external_id = row.external_id;
      after.external_id = input.external_id;
    }
    let nextLastRunAt = row.last_run_at;
    let nextLastRunStatus = row.last_run_status;
    let nextLastRunResult = row.last_run_result;
    let lastRunAtChanged = false;
    if (input.last_run_at !== undefined && input.last_run_at !== row.last_run_at) {
      sets.push('last_run_at = ?');
      vals.push(input.last_run_at);
      changed.push('last_run_at');
      before.last_run_at = row.last_run_at;
      after.last_run_at = input.last_run_at;
      nextLastRunAt = input.last_run_at;
      lastRunAtChanged = true;
    }
    if (input.last_run_result !== undefined && input.last_run_result !== row.last_run_result) {
      sets.push('last_run_result = ?');
      vals.push(input.last_run_result);
      changed.push('last_run_result');
      setText('last_run_result', row.last_run_result, input.last_run_result);
      nextLastRunResult = input.last_run_result;
    }
    // last_run_status alone updates the summary field; history rows are written only when last_run_at changes.
    const statusProvided = input.last_run_status !== undefined;
    const statusForNewRunMissing = lastRunAtChanged && (!statusProvided || input.last_run_status === null);
    if (statusProvided && !statusForNewRunMissing && input.last_run_status !== row.last_run_status) {
      const statusValue = input.last_run_status ?? null;
      sets.push('last_run_status = ?');
      vals.push(statusValue);
      changed.push('last_run_status');
      before.last_run_status = row.last_run_status;
      after.last_run_status = statusValue;
      nextLastRunStatus = statusValue;
    }
    // A new last_run_at without an explicit status must not reuse a previous failed/ok value.
    if (statusForNewRunMissing && nextLastRunStatus !== 'ok') {
      sets.push('last_run_status = ?');
      vals.push('ok');
      changed.push('last_run_status');
      before.last_run_status = row.last_run_status;
      after.last_run_status = 'ok';
      nextLastRunStatus = 'ok';
    }
    if (input.next_run_at !== undefined && input.next_run_at !== row.next_run_at) {
      sets.push('next_run_at = ?');
      vals.push(input.next_run_at);
      changed.push('next_run_at');
      before.next_run_at = row.next_run_at;
      after.next_run_at = input.next_run_at;
    }
    if (input.project !== undefined) {
      const projectId = input.project === null ? null : requireActiveProject(db, actor.memberId, input.project).id;
      if (projectId !== row.project_id) {
        sets.push('project_id = ?');
        vals.push(projectId);
        changed.push('project');
        before.project_id = row.project_id;
        after.project_id = projectId;
      }
    }
    if (input.agent !== undefined) {
      const agentId = input.agent === null ? null : requireActiveAgent(db, actor.memberId, input.agent).id;
      if (agentId !== row.agent_id) {
        sets.push('agent_id = ?');
        vals.push(agentId);
        changed.push('agent');
        before.agent_id = row.agent_id;
        after.agent_id = agentId;
      }
    }
    if (input.timeout_seconds !== undefined && input.timeout_seconds !== row.timeout_seconds) {
      sets.push('timeout_seconds = ?');
      vals.push(input.timeout_seconds);
      changed.push('timeout_seconds');
      before.timeout_seconds = row.timeout_seconds;
      after.timeout_seconds = input.timeout_seconds;
    }
    if (input.retries !== undefined && input.retries !== row.retries) {
      sets.push('retries = ?');
      vals.push(input.retries);
      changed.push('retries');
      before.retries = row.retries;
      after.retries = input.retries;
    }
    let newPrompt = false;
    if (input.prompt !== undefined) {
      const currentPrompt = currentBody(db, row.current_version);
      if (input.prompt !== currentPrompt) {
        newPrompt = true;
        changed.push('prompt');
        setText('prompt', currentPrompt, input.prompt);
      }
    }
    if (changed.length === 0) return { ...routineView(db, row), unchanged: true };
    sets.push('rev = rev + 1', 'updated_at = ?');
    vals.push(now(), row.id);
    run(db, `UPDATE routine SET ${sets.join(', ')} WHERE id = ?`, ...vals);
    const promptVersion = newPrompt ? addVersion(db, actor, 'routine', row.id, input.prompt!, input.note) : undefined;
    if (lastRunAtChanged && nextLastRunAt) {
      appendRoutineRun(db, actor.memberId, row.id, nextLastRunAt, nextLastRunStatus ?? 'ok', nextLastRunResult);
    }
    const updated = requireRoutine(db, actor.memberId, row.id);
    indexRoutine(db, updated);
    recordEvent(db, actor, 'routine', updated.id, 'routine.updated', `Routine "${updated.name}" updated: ${changed.join(', ')}`, withOwnerRole(db, updated.role_id, { changed, before, after, ...(promptVersion ? { version: promptVersion.number } : {}), ...(input.note?.trim() ? { note: input.note.trim() } : {}) }));
    return routineView(db, updated);
  });
}
