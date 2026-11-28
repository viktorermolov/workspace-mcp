import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import type { Config } from '../config.ts';
import type { DB } from '../db/db.ts';
import { log, errMessage } from '../util/log.ts';
import { hasOwner, issueCode, type CodePurpose } from './setup.ts';

/**
 * Admin channel: lets the administration CLI ask the *running* service for a one-time code.
 *
 * The service holds an exclusive lock on the database, so the CLI cannot open it while the service
 * runs. Instead the service listens on a Unix socket inside its data directory; the CLI connects,
 * the service issues the code with its own database handle and sends it back on that connection.
 * The code goes only to the CLI's output: it is never written to the service log.
 *
 * Access control is the file system: the socket lives in a directory that only the service user
 * can enter (0700) and is itself 0600. Anyone who can reach it can already read the database file.
 * No TCP port is opened and nothing is reachable through the public URL.
 */
export const ADMIN_DIR = 'run';
export const ADMIN_SOCKET = 'admin.sock';

const MAX_REQUEST_BYTES = 1024;
const IDLE_MS = 5_000;

export function adminSocketPath(config: Pick<Config, 'dataDir'>): string {
  return path.join(config.dataDir, ADMIN_DIR, ADMIN_SOCKET);
}

export type AdminRequest = { cmd: 'issue-code'; purpose: CodePurpose };
export type AdminResponse =
  | { ok: true; code: string; expiresAt: string }
  | { ok: false; error: 'owner-exists' | 'no-owner' | 'bad-request' | 'failed' };

/** Handles one request. Pure with respect to the socket, so tests can call it directly. */
export function handleAdminRequest(db: DB, req: unknown): AdminResponse {
  const r = req as Partial<AdminRequest> | null;
  if (!r || r.cmd !== 'issue-code' || (r.purpose !== 'setup' && r.purpose !== 'recovery')) return { ok: false, error: 'bad-request' };
  const owner = hasOwner(db);
  if (r.purpose === 'setup' && owner) return { ok: false, error: 'owner-exists' };
  if (r.purpose === 'recovery' && !owner) return { ok: false, error: 'no-owner' };
  try {
    const { code, expiresAt } = issueCode(db, r.purpose);
    // Only the purpose is logged, never the code.
    log.info('one-time code issued', { purpose: r.purpose, via: 'admin-channel' });
    return { ok: true, code, expiresAt };
  } catch (e) {
    log.error('could not issue a one-time code', { purpose: r.purpose, error: errMessage(e) });
    return { ok: false, error: 'failed' };
  }
}

export interface AdminChannel {
  close(): Promise<void>;
}

/**
 * Starts the channel. Never throws: when the socket cannot be created (for example a data
 * directory path too long for a Unix socket) the service still starts, and the CLI falls back to
 * its offline mode with the service stopped.
 */
export async function startAdminChannel(db: DB, config: Config): Promise<AdminChannel> {
  const file = adminSocketPath(config);
  const dir = path.dirname(file);
  const none: AdminChannel = { close: async () => undefined };
  const open = new Set<net.Socket>();
  let server: net.Server;
  try {
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    fs.chmodSync(dir, 0o700);
    // The service holds the exclusive database lock, so no other instance owns this socket.
    fs.rmSync(file, { force: true });
    server = net.createServer((sock) => {
      open.add(sock);
      sock.on('close', () => open.delete(sock));
      let buf = '';
      sock.setEncoding('utf8');
      sock.setTimeout(IDLE_MS, () => sock.destroy());
      sock.on('error', () => sock.destroy());
      sock.on('data', (chunk: string) => {
        buf += chunk;
        if (buf.length > MAX_REQUEST_BYTES) return void sock.destroy();
        const nl = buf.indexOf('\n');
        if (nl < 0) return;
        let res: AdminResponse;
        try {
          res = handleAdminRequest(db, JSON.parse(buf.slice(0, nl)));
        } catch {
          res = { ok: false, error: 'bad-request' };
        }
        sock.end(JSON.stringify(res) + '\n');
      });
    });
    await new Promise<void>((resolve, reject) => {
      server.once('error', reject);
      server.listen(file, () => {
        server.off('error', reject);
        resolve();
      });
    });
    fs.chmodSync(file, 0o600);
  } catch (e) {
    log.warn('admin channel unavailable; `cli setup-code` needs the service stopped', { error: errMessage(e) });
    return none;
  }
  server.on('error', (e) => log.warn('admin channel error', { error: errMessage(e) }));
  return {
    async close() {
      await new Promise<void>((resolve) => {
        server.close(() => resolve());
        for (const s of open) s.destroy();
      });
      fs.rmSync(file, { force: true });
    },
  };
}

export type AskResult = { kind: 'answer'; res: AdminResponse } | { kind: 'unreachable' };

/** CLI side. `unreachable` means no service is listening (stopped, or too old): use the offline path. */
export function askService(config: Pick<Config, 'dataDir'>, req: AdminRequest, timeoutMs = 10_000): Promise<AskResult> {
  return new Promise((resolve) => {
    const file = adminSocketPath(config);
    if (!fs.existsSync(file)) return resolve({ kind: 'unreachable' });
    let buf = '';
    let done = false;
    const finish = (r: AskResult) => {
      if (done) return;
      done = true;
      sock.destroy();
      resolve(r);
    };
    const sock = net.createConnection(file);
    sock.setEncoding('utf8');
    sock.setTimeout(timeoutMs, () => finish({ kind: 'unreachable' }));
    sock.on('connect', () => sock.write(JSON.stringify(req) + '\n'));
    sock.on('data', (c: string) => (buf += c));
    sock.on('error', () => finish({ kind: 'unreachable' }));
    sock.on('end', () => {
      try {
        finish({ kind: 'answer', res: JSON.parse(buf) as AdminResponse });
      } catch {
        finish({ kind: 'unreachable' });
      }
    });
  });
}
