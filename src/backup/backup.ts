import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import type { Config } from '../config.ts';
import { backupTo, get, now, openOffline, run, tx, type DB } from '../db/db.ts';
import { recordEvent, type Actor } from '../domain/core.ts';
import { log } from '../util/log.ts';

/**
 * Backups are consistent SQLite snapshots made with SQLite's online backup API, written to
 * BACKUP_DIR as workspace-<timestamp>-<reason>.sqlite. Restore is offline (service stopped).
 */

export type BackupReason = 'scheduled' | 'manual' | 'pre-migration' | 'pre-restore' | 'pre-import';
const NAME = /^workspace-(\d{8}T\d{6}(?:\d{3})?Z)-([a-z-]+)\.sqlite$/;
/**
 * Safety copies made before a migration, a restore or an import are kept apart from the rotation,
 * the newest few of each kind, so an upgrade, a restore or an import can always be undone.
 */
export const SAFETY_BACKUPS_PER_KIND = 3;
const SAFETY_REASONS: readonly string[] = ['pre-migration', 'pre-restore', 'pre-import'];

export interface BackupInfo {
  name: string;
  reason: string;
  created_at: string;
  size: number;
}

function stamp(d = new Date()): string {
  return d.toISOString().replace(/[-:]/g, '').replace('.', '');
}

export async function createBackup(db: DB, config: Config, reason: BackupReason, actor?: Actor): Promise<string> {
  fs.mkdirSync(config.backupDir, { recursive: true });
  let file = path.join(config.backupDir, `workspace-${stamp()}-${reason}.sqlite`);
  for (let n = 1; fs.existsSync(file); n++) file = path.join(config.backupDir, `workspace-${stamp(new Date(Date.now() + n))}-${reason}.sqlite`);
  await backupTo(db, file);
  if (actor) tx(db, () => recordEvent(db, actor, 'backup', null, 'backup.created', 'Backup created', { after: { reason } }));
  log.info('backup written', { file: path.basename(file), reason });
  return file;
}

export function listBackups(config: Config): BackupInfo[] {
  if (!fs.existsSync(config.backupDir)) return [];
  return fs
    .readdirSync(config.backupDir)
    .map((name) => {
      const m = NAME.exec(name);
      if (!m) return null;
      const st = fs.statSync(path.join(config.backupDir, name));
      const s = m[1]!;
      const iso = `${s.slice(0, 4)}-${s.slice(4, 6)}-${s.slice(6, 8)}T${s.slice(9, 11)}:${s.slice(11, 13)}:${s.slice(13, 15)}${s.length > 16 ? `.${s.slice(15, 18)}` : ''}Z`;
      return { name, reason: m[2]!, created_at: iso, size: st.size };
    })
    .filter((b): b is BackupInfo => !!b)
    .sort((a, b) => b.name.localeCompare(a.name));
}

/** Keeps the newest BACKUP_KEEP rotating (scheduled and manual) backups and the newest few safety copies of each kind. */
export function pruneBackups(config: Config): string[] {
  const list = listBackups(config);
  const removed: string[] = [];
  const rotating = list.filter((b) => !SAFETY_REASONS.includes(b.reason));
  const safety = SAFETY_REASONS.flatMap((reason) => list.filter((b) => b.reason === reason).slice(SAFETY_BACKUPS_PER_KIND));
  for (const b of [...rotating.slice(config.backupKeep), ...safety]) {
    fs.rmSync(path.join(config.backupDir, b.name), { force: true });
    removed.push(b.name);
  }
  if (removed.length) log.info('old backups removed', { count: removed.length });
  return removed;
}

/** Resolves a backup name to a path inside BACKUP_DIR, rejecting anything else. */
export function backupPath(config: Config, name: string): string {
  if (!NAME.test(name)) throw new Error(`Not a backup name: ${name}`);
  const p = path.join(config.backupDir, name);
  if (!fs.existsSync(p)) throw new Error(`Backup not found: ${name}`);
  return p;
}

/** Opens a candidate file read-only and checks that it is an intact workspace database. */
export function verifyDatabaseFile(file: string): { ok: true } | { ok: false; reason: string } {
  let db: DatabaseSync | undefined;
  try {
    db = new DatabaseSync(file, { readOnly: true });
    const r = db.prepare('PRAGMA integrity_check').all() as { integrity_check: string }[];
    if (r.length !== 1 || r[0]!.integrity_check !== 'ok') return { ok: false, reason: `integrity check failed: ${r.map((x) => x.integrity_check).join('; ').slice(0, 300)}` };
    const t = db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name IN ('app_migration','member')").all();
    if (t.length !== 2) return { ok: false, reason: 'not a workspace database' };
    return { ok: true };
  } catch (e) {
    return { ok: false, reason: e instanceof Error ? e.message : String(e) };
  } finally {
    db?.close();
  }
}

/**
 * Replaces the live database with a backup. The service must be stopped. The current database is
 * first saved as a pre-restore backup so the restore itself can be undone.
 */
export async function restoreBackup(config: Config, source: string): Promise<{ saved: string | null }> {
  const check = verifyDatabaseFile(source);
  if (!check.ok) throw new Error(`Refusing to restore: ${check.reason}`);
  let saved: string | null = null;
  if (fs.existsSync(config.dbPath)) {
    // Fails with DatabaseInUseError while the service holds the database.
    const cur = openOffline(config.dbPath);
    try {
      saved = await createBackup(cur, config, 'pre-restore');
    } finally {
      cur.close();
    }
  }
  fs.mkdirSync(path.dirname(config.dbPath), { recursive: true });
  const tmp = `${config.dbPath}.restoring-${randomUUID()}`;
  fs.copyFileSync(source, tmp);
  // Add the restore receipt to the candidate, using columns supported by the oldest
  // workspace schema. A journaling failure leaves the original database in place.
  try {
    const next = new DatabaseSync(tmp);
    try {
      next.exec('PRAGMA journal_mode = DELETE');
      const owner = get<{ id: string }>(next, 'SELECT id FROM member WHERE is_owner = 1 LIMIT 1');
      if (owner) {
        run(next,
          `INSERT INTO event (member_id, at, actor_kind, entity_type, action, summary, data)
           VALUES (?, ?, 'owner', 'backup', 'backup.restored', 'Database restored from backup', ?)`,
          owner.id, now(), JSON.stringify({ before: { previous_database: !!saved }, after: { restored: true, pre_restore_backup: !!saved }, irreversible: true }),
        );
      }
    } finally {
      next.close();
    }
  } catch (e) {
    for (const ext of ['', '-wal', '-shm', '-journal']) fs.rmSync(tmp + ext, { force: true });
    throw e;
  }
  for (const ext of ['-wal', '-shm']) fs.rmSync(config.dbPath + ext, { force: true });
  fs.renameSync(tmp, config.dbPath);
  return { saved };
}
