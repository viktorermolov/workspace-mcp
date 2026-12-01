import fs from 'node:fs';
import path from 'node:path';
import { backupPath, createBackup, listBackups, pruneBackups, restoreBackup, verifyDatabaseFile } from './backup/backup.ts';
import { archiveOldAuditEvents } from './backup/audit-retention.ts';
import { buildExport, importExport, isWorkspaceEmpty, readExport } from './backup/export.ts';
import { createAuth } from './auth/auth.ts';
import { askService } from './auth/admin-channel.ts';
import { hasOwner, issueCode, type CodePurpose } from './auth/setup.ts';
import { ConfigError, loadConfig, type Config } from './config.ts';
import { DatabaseInUseError, openOffline, tx, type DB } from './db/db.ts';
import { migrateWithBackup } from './service.ts';
import { recordEvent } from './domain/core.ts';
import { ensureOwnerMember } from './domain/entities.ts';
import { errMessage, setLogLevel } from './util/log.ts';
import { VERSION } from './version.ts';

/**
 * Administration. Every command that opens the database needs the service to be stopped: the running
 * service holds an exclusive lock, and the command says so instead of waiting. The exception is
 * `setup-code` and `recovery-code`: they ask the running service for the code over its admin channel
 * (a Unix socket in the data directory) and only open the database themselves when no service answers.
 */

const HELP = `workspace-mcp ${VERSION} administration

Usage: node src/cli.ts <command> [options]
In Docker:  docker compose run --rm workspace cli <command> [options]

setup-code and recovery-code work while the service runs (use \`docker compose exec workspace cli ...\`).
Every other command opens the database directly: stop the service first (docker compose stop workspace).

Commands
  setup-code              Print a new one-time setup code (only before the owner passkey exists).
                          A new code makes the previous unused one invalid.
  recovery-code           Print a one-time code that lets the owner register a new passkey.
  audit-prune <keep> <archive.jsonl>
                          Archive a prefix of eligible audit rows to a new private file, then prune.
  backup                  Write a consistent backup to the backup directory.
  backups                 List backups.
  restore <name|path>     Replace the database with a backup (the current one is saved first).
  verify <path>           Check that a file is an intact workspace database.
  export [file]           Write an export zip (default: ./workspace-export-<date>.zip).
  import <file>           Import an export zip into an empty workspace.
  check-export <file>     Verify an export zip without importing it.
  version                 Print the version.
`;

function out(s: string): void {
  process.stdout.write(s + '\n');
}

async function withDb<T>(config: Config, fn: (db: DB) => Promise<T> | T): Promise<T> {
  fs.mkdirSync(config.dataDir, { recursive: true });
  const db = openOffline(config.dbPath);
  try {
    await migrateWithBackup(db, config, createAuth({ config, db }));
    ensureOwnerMember(db);
    return await fn(db);
  } finally {
    db.close();
  }
}

async function main(argv: string[]): Promise<number> {
  const [cmd, ...args] = argv;
  if (!cmd || cmd === 'help' || cmd === '--help' || cmd === '-h') {
    out(HELP);
    return cmd ? 0 : 1;
  }
  if (cmd === 'version') {
    out(VERSION);
    return 0;
  }
  if (cmd === 'verify') {
    if (!args[0]) throw new ConfigError('verify needs a file path');
    const r = verifyDatabaseFile(args[0]);
    out(r.ok ? 'ok: intact workspace database' : `failed: ${r.reason}`);
    return r.ok ? 0 : 1;
  }
  if (cmd === 'check-export') {
    if (!args[0]) throw new ConfigError('check-export needs a file path');
    const { manifest } = readExport(new Uint8Array(fs.readFileSync(args[0])));
    out(`ok: format v${manifest.format_version}, exported ${manifest.exported_at} by ${manifest.app_version}`);
    for (const [k, v] of Object.entries(manifest.counts)) out(`  ${k}: ${v}`);
    return 0;
  }

  const config = loadConfig();
  setLogLevel('warn');

  switch (cmd) {
    case 'setup-code':
    case 'recovery-code': {
      const purpose: CodePurpose = cmd === 'setup-code' ? 'setup' : 'recovery';
      const printCode = (code: string, expiresAt: string) => out(`Open ${config.publicUrl}/setup and enter this code (expires ${expiresAt}):\n\n    ${code}\n`);
      const ownerExists = () => {
        out('The owner passkey already exists. Use `recovery-code` to add a new passkey.');
        return 1;
      };
      const noOwner = () => {
        out('No owner passkey exists yet. Use `setup-code` instead.');
        return 1;
      };
      // A running service answers over its admin channel and the code never touches its log.
      const asked = await askService(config, { cmd: 'issue-code', purpose });
      if (asked.kind === 'answer') {
        const r = asked.res;
        if (r.ok) {
          printCode(r.code, r.expiresAt);
          return 0;
        }
        if (r.error === 'owner-exists') return ownerExists();
        if (r.error === 'no-owner') return noOwner();
        throw new Error('The service could not issue a code. Check its log.');
      }
      return withDb(config, (db) => {
        if (purpose === 'setup' && hasOwner(db)) return ownerExists();
        if (purpose === 'recovery' && !hasOwner(db)) return noOwner();
        const { code, expiresAt } = issueCode(db, purpose);
        printCode(code, expiresAt);
        out('The service is not running: start it before using the code.');
        return 0;
      });
    }
    case 'audit-prune': {
      const keep = Number(args[0]);
      if (!Number.isSafeInteger(keep) || keep < 1 || !args[1]) throw new ConfigError('audit-prune needs a positive retained row count and a new archive file path');
      return withDb(config, (db) => {
        const actor = { kind: 'owner' as const, memberId: ensureOwnerMember(db).id };
        const result = archiveOldAuditEvents(db, actor, keep, path.resolve(args[1]!));
        out(`${result.archived} exported and pruned; ${result.remaining} eligible rows retained.`);
        if (result.more) out('Retention target not reached. Retry with a fresh archive path after pending webhooks finish.');
        return 0;
      });
    }
    case 'backup':
      return withDb(config, async (db) => {
        const file = await createBackup(db, config, 'manual', { kind: 'owner', memberId: ensureOwnerMember(db).id });
        pruneBackups(config);
        out(file);
        return 0;
      });
    case 'backups': {
      const list = listBackups(config);
      if (!list.length) out('No backups yet.');
      for (const b of list) out(`${b.name}  ${(b.size / 1024).toFixed(0)} KiB  ${b.reason}`);
      return 0;
    }
    case 'restore': {
      const ref = args[0];
      if (!ref) throw new ConfigError('restore needs a backup name (see `backups`) or a file path');
      const src = fs.existsSync(ref) ? path.resolve(ref) : backupPath(config, ref);
      const { saved } = await restoreBackup(config, src);
      out(`Restored ${path.basename(src)}.${saved ? ` The previous database was saved as ${path.basename(saved)}.` : ''}`);
      out('Start the service; it applies any newer migrations on start.');
      return 0;
    }
    case 'export':
      return withDb(config, (db) => {
        const owner = ensureOwnerMember(db);
        const file = path.resolve(args[0] ?? `workspace-export-${new Date().toISOString().slice(0, 10)}.zip`);
        const { zip, manifest } = buildExport(db, owner.id);
        fs.writeFileSync(file, zip);
        tx(db, () => recordEvent(db, { kind: 'owner', memberId: owner.id }, 'backup', null, 'workspace.exported', 'Workspace exported', { after: { bytes: zip.byteLength } }));
        out(`${file}  (${Object.entries(manifest.counts).map(([k, v]) => `${k} ${v}`).join(', ')})`);
        return 0;
      });
    case 'import':
      return withDb(config, async (db) => {
        if (!args[0]) throw new ConfigError('import needs an export zip');
        const owner = ensureOwnerMember(db);
        if (!isWorkspaceEmpty(db, owner.id)) {
          out('The workspace is not empty. Import only goes into an empty workspace.');
          return 1;
        }
        const actor = { kind: 'owner' as const, memberId: owner.id };
        await createBackup(db, config, 'pre-import', actor);
        const zip = new Uint8Array(fs.readFileSync(args[0]));
        const r = tx(db, () => {
          const imported = importExport(db, owner.id, zip);
          recordEvent(db, actor, 'backup', null, 'workspace.imported', 'Workspace imported', { before: { empty: true }, after: { counts: imported.counts } });
          return imported;
        });
        out(`Imported (format v${r.format_version}, exported ${r.exported_at}): ${Object.entries(r.counts).map(([k, v]) => `${k} ${v}`).join(', ')}`);
        return 0;
      });
    default:
      out(`Unknown command: ${cmd}\n`);
      out(HELP);
      return 1;
  }
}

main(process.argv.slice(2))
  .then((code) => process.exit(code))
  .catch((e) => {
    if (e instanceof DatabaseInUseError) process.stderr.write(`${e.message}\n`);
    else if (e instanceof ConfigError) process.stderr.write(`Error: ${e.message}\n`);
    else process.stderr.write(`Error: ${errMessage(e)}\n`);
    process.exit(1);
  });
