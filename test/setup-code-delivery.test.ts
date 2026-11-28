import assert from 'node:assert/strict';
import { type ChildProcess, spawn } from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import { adminSocketPath, handleAdminRequest } from '../src/auth/admin-channel.ts';
import { all } from '../src/db/db.ts';
import { freePort, registerOwner, startService } from './helpers/harness.ts';

/**
 * Issue #198: the one-time setup code is never written to the service log, and an operator can get a
 * fresh one from the running service (no stop, no restart).
 */

const ROOT = fileURLToPath(new URL('..', import.meta.url));
const SECRET = Buffer.alloc(32, 7).toString('base64');

interface Child {
  proc: ChildProcess;
  base: string;
  dataDir: string;
  /** Everything the service process wrote to stdout and stderr so far. */
  output(): string;
  stop(): Promise<void>;
}

/** Runs the real `node src/main.ts` so stdout and stderr are the real service log streams. */
async function startChild(dataDir: string): Promise<Child> {
  const port = await freePort();
  const base = `http://localhost:${port}`;
  const proc = spawn(process.execPath, ['src/main.ts'], {
    cwd: ROOT,
    env: { PATH: process.env.PATH, PUBLIC_URL: base, SECRET_KEY: SECRET, DATA_DIR: dataDir, HOST: '127.0.0.1', PORT: String(port), LOG_LEVEL: 'debug', BACKUP_INTERVAL_HOURS: '0', GITHUB_SYNC_INTERVAL_MINUTES: '0', UI_DIR: path.join(dataDir, 'no-ui') },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let out = '';
  proc.stdout!.on('data', (d) => (out += d));
  proc.stderr!.on('data', (d) => (out += d));
  let healthy = false;
  for (let i = 0; i < 200 && !healthy; i++) {
    if (proc.exitCode !== null) throw new Error(`service exited (${proc.exitCode}):\n${out}`);
    try {
      healthy = (await fetch(`${base}/healthz`)).ok;
    } catch {
      await new Promise((r) => setTimeout(r, 100));
    }
  }
  assert.ok(healthy, `service did not start:\n${out}`);
  return {
    proc,
    base,
    dataDir,
    output: () => out,
    async stop() {
      if (proc.exitCode === null) {
        proc.kill('SIGTERM');
        await new Promise((r) => proc.once('exit', r));
      }
    },
  };
}

/** Runs the CLI asynchronously: an in-process service must keep its event loop free to answer it. */
function cli(dataDir: string, base: string, ...args: string[]): Promise<{ status: number | null; out: string; err: string; code: string | undefined }> {
  return new Promise((resolve, reject) => {
    const p = spawn(process.execPath, ['src/cli.ts', ...args], {
      cwd: ROOT,
      env: { PATH: process.env.PATH, PUBLIC_URL: base, SECRET_KEY: SECRET, DATA_DIR: dataDir },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let out = '';
    let err = '';
    p.stdout.on('data', (d) => (out += d));
    p.stderr.on('data', (d) => (err += d));
    const t = setTimeout(() => p.kill(), 30_000);
    p.on('error', reject);
    p.on('close', (status) => {
      clearTimeout(t);
      resolve({ status, out, err, code: /\n {4}(\S+)/.exec(out)?.[1] });
    });
  });
}

async function verify(base: string, code: string): Promise<number> {
  const r = await fetch(`${base}/api/setup/verify`, { method: 'POST', headers: { 'content-type': 'application/json', origin: base }, body: JSON.stringify({ code }) });
  return r.status;
}

/** The code with and without its dashes, in lower case too: none of these may appear anywhere. */
function forms(code: string): string[] {
  const bare = code.replaceAll('-', '');
  return [code, code.toLowerCase(), bare, bare.toLowerCase()];
}

function assertAbsent(text: string, code: string, where: string): void {
  for (const f of forms(code)) assert.ok(!text.includes(f), `${where} contains the setup code`);
}

describe('setup code delivery (#198)', () => {
  it('never writes the code to the service output, and issues a fresh one while the service runs', async () => {
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'wsmcp-code-'));
    const svc = await startChild(dataDir);
    const issued: string[] = [];
    try {
      // First start, no owner: the log names the command, not a code.
      assert.match(svc.output(), /no owner yet: run `cli setup-code`/);
      assert.doesNotMatch(svc.output(), /one-time code/);

      // The service is running (it holds the database lock) and the CLI still gets a code.
      const first = await cli(dataDir, svc.base, 'setup-code');
      assert.equal(first.status, 0, first.err);
      assert.ok(first.code, first.out);
      assert.match(first.out, new RegExp(`${svc.base}/setup`));
      assert.doesNotMatch(first.out, /Start the service again|not running/);
      issued.push(first.code);

      // A fresh code works without a restart, and the previous one stops working.
      const second = await cli(dataDir, svc.base, 'setup-code');
      assert.equal(second.status, 0, second.err);
      assert.ok(second.code && second.code !== first.code);
      issued.push(second.code);
      assert.equal(await verify(svc.base, first.code), 400, 'the old code is invalid');
      assert.equal(await verify(svc.base, second.code), 200, 'the fresh code works on the running service');

      // The service answered "setup code accepted" and "one-time code issued" without any code in them.
      assert.match(svc.output(), /"msg":"one-time code issued","purpose":"setup"/);
      for (const c of issued) assertAbsent(svc.output(), c, 'service output');
    } finally {
      await svc.stop();
    }

    // A restart does not print a code either; a code issued before it stays valid.
    const third = await cli(dataDir, 'http://localhost:1', 'setup-code');
    assert.equal(third.status, 0, third.err);
    assert.match(third.out, /not running/, 'offline fallback when no service answers');
    issued.push(third.code!);
    const again = await startChild(dataDir);
    try {
      assert.doesNotMatch(again.output(), /one-time code/);
      for (const c of issued) assertAbsent(again.output(), c, 'output after restart');
      assert.equal(await verify(again.base, third.code!), 200, 'a code issued before the restart is still valid');
      const owner = await cli(dataDir, again.base, 'setup-code');
      assert.equal(owner.status, 0, 'still no owner');
    } finally {
      await again.stop();
    }
  });

  it('keeps the code out of captured stdout and stderr of an in-process service at the most verbose level', async () => {
    const chunks: string[] = [];
    const so = process.stdout.write.bind(process.stdout);
    const se = process.stderr.write.bind(process.stderr);
    const capture = (chunk: unknown): boolean => {
      chunks.push(typeof chunk === 'string' ? chunk : Buffer.from(chunk as Uint8Array).toString());
      return true;
    };
    const env = await startService({ env: { LOG_LEVEL: 'debug' } });
    let code: string;
    try {
      process.stdout.write = capture as typeof process.stdout.write;
      process.stderr.write = capture as typeof process.stderr.write;
      const r = await new Promise<{ ok: boolean; code: string; expiresAt: string }>((resolve, reject) => {
        const sock = net.createConnection(adminSocketPath(env.config));
        let buf = '';
        sock.on('connect', () => sock.write(JSON.stringify({ cmd: 'issue-code', purpose: 'setup' }) + '\n'));
        sock.on('data', (d) => (buf += d));
        sock.on('end', () => resolve(JSON.parse(buf)));
        sock.on('error', reject);
      });
      assert.equal(r.ok, true);
      code = r.code;
      assert.equal(await verify(env.base, code), 200);
    } finally {
      process.stdout.write = so;
      process.stderr.write = se;
      await env.close();
    }
    assertAbsent(chunks.join(''), code, 'captured stdout/stderr');
    assert.ok(chunks.join('').includes('one-time code issued'), 'the event is logged, without the code');
  });

  it('stores only a hash of the code', async () => {
    const env = await startService();
    try {
      const r = handleAdminRequest(env.svc.db, { cmd: 'issue-code', purpose: 'setup' });
      assert.ok(r.ok);
      const rows = JSON.stringify(all(env.svc.db, 'SELECT * FROM setup_code'));
      assertAbsent(rows, r.code, 'setup_code table');
    } finally {
      await env.close();
    }
  });

  it('answers only well-formed requests, and respects the owner state', async () => {
    const env = await startService();
    try {
      const db = env.svc.db;
      for (const bad of [null, 'x', {}, { cmd: 'nope' }, { cmd: 'issue-code' }, { cmd: 'issue-code', purpose: 'admin' }]) {
        assert.deepEqual(handleAdminRequest(db, bad), { ok: false, error: 'bad-request' });
      }
      assert.deepEqual(handleAdminRequest(db, { cmd: 'issue-code', purpose: 'recovery' }), { ok: false, error: 'no-owner' });
      assert.equal(handleAdminRequest(db, { cmd: 'issue-code', purpose: 'setup' }).ok, true);
      await registerOwner(env);
      assert.deepEqual(handleAdminRequest(db, { cmd: 'issue-code', purpose: 'setup' }), { ok: false, error: 'owner-exists' });
      const rec = handleAdminRequest(db, { cmd: 'issue-code', purpose: 'recovery' });
      assert.equal(rec.ok, true);
    } finally {
      await env.close();
    }
  });

  it('serves recovery codes through the CLI of a running service, and refuses a setup code once an owner exists', async () => {
    const env = await startService();
    try {
      const none = await cli(env.dataDir, env.base, 'recovery-code');
      assert.equal(none.status, 1);
      assert.match(none.out, /No owner passkey exists yet/);

      await registerOwner(env);
      const setup = await cli(env.dataDir, env.base, 'setup-code');
      assert.equal(setup.status, 1);
      assert.match(setup.out, /owner passkey already exists/);

      const rec = await cli(env.dataDir, env.base, 'recovery-code');
      assert.equal(rec.status, 0, rec.err);
      assert.ok(rec.code);
      assert.equal(await verify(env.base, rec.code), 200);
    } finally {
      await env.close();
    }
  });

  it('protects the socket with file permissions, removes it on stop, and replaces a stale one', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wsmcp-code-'));
    const stale = adminSocketPath({ dataDir: dir });
    fs.mkdirSync(path.dirname(stale), { recursive: true });
    fs.writeFileSync(stale, 'left over from a crash');
    const env = await startService({ dataDir: dir });
    try {
      assert.equal(fs.statSync(path.dirname(stale)).mode & 0o777, 0o700);
      assert.equal(fs.statSync(stale).mode & 0o777, 0o600);
      assert.ok(fs.statSync(stale).isSocket());
      const r = await cli(dir, env.base, 'setup-code');
      assert.equal(r.status, 0, r.err);
      assert.doesNotMatch(r.out, /not running/);
    } finally {
      await env.close();
    }
    assert.ok(!fs.existsSync(stale), 'the socket is removed on a clean stop');

    // A stale socket file with nobody listening: the CLI falls back to the database.
    fs.writeFileSync(stale, 'left over from a crash');
    const r = await cli(dir, 'http://localhost:1', 'setup-code');
    assert.equal(r.status, 0, r.err);
    assert.match(r.out, /not running/);
  });

  it('still starts when the socket cannot be created, and then asks for the service to be stopped', async () => {
    // A socket path longer than the operating system allows.
    const dir = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'wsmcp-code-')), 'd'.repeat(120));
    const env = await startService({ dataDir: dir });
    try {
      assert.ok((await fetch(`${env.base}/healthz`)).ok);
      const r = await cli(dir, env.base, 'setup-code');
      assert.equal(r.status, 1);
      assert.match(r.err, /in use\. Stop the service first/);
    } finally {
      await env.close();
    }
  });
});
