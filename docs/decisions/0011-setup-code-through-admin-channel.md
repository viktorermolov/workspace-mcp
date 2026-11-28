# 0011. The setup code is handed out by the running service, never logged

- Issue: [#198](https://github.com/viktorermolov/workspace-mcp/issues/198)
- Date: 2026-11-28
- Status: Accepted
- Target: next release (the release PR sets the version; see 0008)

## Context

Until now the service printed the one-time setup code to its log at every start while no owner passkey existed, and the docs told the operator to read it with `docker compose logs`. A code in the log leaks to whoever or whatever reads logs (log shippers, support bundles, a shared terminal), and contradicts the policy in `docs/security.md`: "Logs … never contain tokens, codes, secrets or workspace content".

The alternative, `cli setup-code`, opens the database directly. The service holds an exclusive lock on the database file, so the command only worked with the service stopped, and an expired code could only be replaced by a restart.

Requirements from the issue: the code is never in the log; the operator can get a fresh code without reading logs and without stopping the service; the docs follow; a test asserts that the code is not in the logs.

## Options

1. **Keep printing, but only to a TTY, or to a file in the container.** Rejected: a service under Docker has no TTY, and a file in the data volume is a second copy of a secret that outlives the code.
2. **An HTTP endpoint for the operator** (on loopback, or behind a token). Rejected: it adds an authenticated network surface to a service whose whole security model is "the first code is local", and it needs a token that has to be handed out somehow.
3. **Let the CLI write to the database while the service runs** (drop the exclusive lock, or use a shared lock). Rejected: the lock is what makes backups, restores, imports and migrations safe from a second writer. Weakening it for all commands to serve one is the wrong trade.
4. **A request file the service polls.** Rejected: it needs a polling loop, and the answer (the code) would have to come back through a file, which is option 1 again.
5. **A local admin channel: a Unix socket in the data directory.** The CLI connects, the service issues the code with its own database handle and answers on that connection. Chosen.

## Decision

The service listens on `<DATA_DIR>/run/admin.sock`, a Unix socket. The directory `run/` is created with mode 0700 and the socket is chmod 0600, so only the service's own user can connect. It opens no TCP port and is not reachable through `PUBLIC_URL`. Anyone who can use the socket can already read and replace the database file, so it grants nothing new.

- Protocol: one line of JSON in (`{"cmd":"issue-code","purpose":"setup"|"recovery"}`), one line out (the code and its expiry, or an error). Requests are limited to 1 KiB and an idle connection is cut after 5 seconds. Nothing else is served.
- `cli setup-code` and `cli recovery-code` first ask the running service this way. When nothing answers (no socket, a stale socket file, a refused connection), they fall back to the old offline path through the database, so they still work with the service stopped. `docker compose exec workspace cli setup-code` is the documented command; `docker compose run --rm workspace cli setup-code` reaches the same socket through the shared volume.
- The other commands (`backup`, `restore`, `verify`, `export`, `import`) are unchanged and still need the service stopped.
- The code is printed only on the CLI's own standard output. The service logs that a code was issued and its purpose (`one-time code issued`), never the code. While no owner exists it logs one line at start naming the command to run. It no longer prints a code at start, so a restart neither creates nor needs a new one; a code lives in the database (hashed, 30 minutes) across restarts.
- A new code makes the previous unused code of the same purpose invalid, as the CLI always did. `setup-code` is refused once an owner exists and `recovery-code` before one exists, with the same messages as before.
- `recovery-code` uses the same channel: the reason is identical (the offline path forced a stop) and the code path is the same. Nothing else about recovery changes.
- The socket is created after the database lock is taken, so a stale file from a crash is replaced safely. If it cannot be created (for example a data directory path longer than the operating system's socket limit), the service still starts, logs a warning, and the CLI keeps working with the service stopped.

## Compatibility

No schema or data migration. The operator-facing change is that the log no longer contains a code: anything that reads the code from `docker compose logs`, including deployment scripts, must call `cli setup-code` instead. The container smoke and upgrade tests do; the upgrade test accepts either way for the previous release, which still prints the code. The internal `announceSetupCode` service option is removed.

## What a reviewer should check

- A real `node src/main.ts` with no owner: stdout and stderr hold no code (any case, with or without dashes) at `LOG_LEVEL=debug`, also after a restart.
- `cli setup-code` against a running service succeeds without stopping it; a second call gives a different code, the first is rejected by `/api/setup/verify`, the second is accepted.
- The `setup_code` table holds only hashes.
- `run/` is 0700 and `admin.sock` is 0600; the socket is removed on a clean stop, and a stale file is replaced at the next start.
- With no service listening, `cli setup-code` still works from the database; with a service running but no socket, it says the service must be stopped.
- `setup-code` after an owner exists and `recovery-code` before one: refused, exit 1.
