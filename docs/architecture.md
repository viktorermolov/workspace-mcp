# Architecture

Workspace MCP is a modular monolith: one Node.js process, one SQLite file, one container. There are no required auxiliary services, external queue or cache. Durable delivery queues live in SQLite. This page explains how the parts fit together, for contributors and for anyone who wants to check what the service does.

## Overview

```text
            AI platforms                          Owner (browser, phone first)
     (Claude, ChatGPT, Grok, …)                              │
                 │ MCP over Streamable HTTP + OAuth 2.1       │ passkey session
                 ▼                                            ▼
 ┌──────────────────────────────── Hono HTTP app (src/web) ───────────────────────────────┐
 │ /mcp ─ token check ─ MCP server (src/mcp)    /api/auth/* (better-auth)    /api/owner/* │
 │                         │                    /.well-known/*                     │      │
 │                         ▼                    /login /consent /setup             ▼      │
 │                 Domain (src/domain): entities, tasks, versions, views ◄── owner API     │
 │                         │      events in the same transaction                           │
 │                         ▼                                                               │
 │            SQLite (node:sqlite, FTS5)  ◄── backups, export, import (src/backup)         │
 │                         │                                                               │
 │     event hooks ──► webhook dispatcher (src/webhooks) ──► receivers (https only)        │
 │     event hooks ──► owner SSE invalidation + optional Web Push ──► owner devices       │
 │     scheduler   ──► GitHub mirror (src/github)       ──► GitHub REST API (GET only)     │
 └─────────────────────────────────────────────────────────────────────────────────────────┘
```

## Stack and why

| Part | Choice | Reason |
| --- | --- | --- |
| Runtime | Node.js 26 (current LTS line), TypeScript run directly by Node's type stripping | No build step for the server, one toolchain. |
| HTTP | [Hono](https://hono.dev) on `@hono/node-server` | Small, standard `Request`/`Response`, works with better-auth and the MCP SDK's web transport. |
| Database | SQLite through the built-in `node:sqlite`, FTS5 for search | One file, no service, no native add-on to compile on ARM. |
| MCP | Official TypeScript SDK `@modelcontextprotocol/server` 2.x | Current stable specification, Streamable HTTP. SDK v2 has no authorization server, so OAuth comes from better-auth (as the SDK examples do). |
| OAuth and passkeys | [better-auth](https://better-auth.com) with its OAuth provider, MCP, CIMD, JWT and passkey plugins | Maintained, covers every RFC the MCP authorization profile needs (PKCE S256, RFC 8414, 9728, 8707, 9207, 7591, 7009, CIMD, rotating refresh tokens) and WebAuthn through SimpleWebAuthn. No hand-written token or crypto code. |
| Validation | Zod 4 | Shared by MCP tool schemas and the owner API. |
| Diff | `diff` | Line-by-line comparison of versions. |
| Export | `fflate` | Zip without native code. |
| Address checks | `ipaddr.js` | Classifying webhook target addresses. |
| Web interface | Preact and Vite, owner-only SSE and a push-only service worker | Small installable app for phones, no CDN or private offline cache. |
| Owner push | Web Push library and SQLite outbox | Standard encrypted delivery and VAPID, no additional hosting or account. |

## Source layout

| Path | What it does |
| --- | --- |
| `src/main.ts` | Entry point: reads configuration, starts the service, handles `SIGTERM` and `SIGINT` with a graceful shutdown. Exit codes: `2` configuration, `3` database locked, `4` database from a newer release. |
| `src/service.ts` | Opens the database, runs migrations (with a backup first when data exists), wires auth, the HTTP app and background jobs. |
| `src/config.ts` | Environment variables, validation, keys derived from `SECRET_KEY` with HKDF. |
| `src/cli.ts`, `bin/` | Administration: version, backups, restore, verify, export, import, check-export, audit-prune (offline, service stopped; check-export needs no stop), and setup and recovery codes (also while the service runs). |
| `src/db/` | Opening the database (WAL, foreign keys, exclusive lock) and the numbered migrations. |
| `src/domain/` | All workspace logic, shared by MCP and the owner API: `entities.ts` (rules, roles, projects, documents, archive, purge), `routines.ts` (scheduled routines), `tasks.ts` (tasks, claims, comments, dependencies, checkpoints), `reviews.ts` (owner review comments, replies, re-anchoring, setup-notes history), `versions.ts` (history, comparison, rollback), `views.ts` (`start`, `get`, `search`, `changes`), `instructions.ts` (the instructions block a task carries), `tracking.ts` (delivery and read traces, last contact, stuck-task thresholds and flags), `agents.ts` (agents on a platform, their descriptions and the orchestrator mark), `access.ts` (who may change what: the orchestrator, task and document rights, agent-name checks), `core.ts` (ids, limits, events, versions, search index). |
| `src/mcp/` | The MCP server and its 32 tools (`server.ts`), and the `/mcp` endpoint that checks tokens and serves each request statelessly (`endpoint.ts`). |
| `src/auth/` | better-auth setup (`auth.ts`), connections and revocation (`connections.ts`), OAuth diagnostics (`diagnostics.ts`), setup and recovery codes (`setup.ts`), and the local socket through which the CLI asks the running service for a code (`admin-channel.ts`). |
| `src/web/` | The HTTP app with security headers and rate limits (`app.ts`), the owner API (`owner-api.ts`) and its read models (`owner-views.ts`; `board.ts` for the Home board; `inbox.ts` for the Inbox "Needs you" items and badge count; `project-list.ts` for the Projects list; `personal.ts` for the Personal page and the Personal scope rule). |
| `src/webhooks/` | Wake-up webhooks per role or agent: queueing, coalescing, signing, retries (`dispatcher.ts`) and the SSRF-safe sender (`transport.ts`); the MCP Events extension: the service (`events.ts`: poll, stream, subscriptions, handshake) and the pure helpers for signing and cursors (`events-delivery.ts`). `src/mcp/events.ts` maps its methods onto MCP. |
| `src/notifications/` | Owner-only live invalidations and opt-in encrypted browser push, backed by a durable SQLite outbox. No task content sent to a push provider. |
| `src/github/` | The read-only issues mirror. |
| `src/backup/` | Consistent backups and restore (`backup.ts`), the export format and import (`export.ts`). |
| `src/util/` | Crypto wrappers over `node:crypto`, the JSON logger, the rate limiter. |
| `ui/` | The web interface (Preact). `ui/src/screens/` holds the screens: Home (the board), Inbox (with review threads), tasks and task views, documents, activity (the log), search, settings (agents, stuck-task thresholds, projects, platforms, GitHub, webhooks, export and backups, passkeys), agent pages, Team and the legacy Personal page (a routine's address opens Home), plus sign-in, consent and setup. |
| `test/` | Unit and integration tests (`node:test`), including a real MCP client through OAuth. |
| `e2e/` | Playwright tests of the main interface flows with a virtual passkey. |
| `scripts/` | Container smoke test, a check that the tree has no secrets or personal data. |

## Data model

Every workspace table has a `member_id`. Today there is exactly one member, the owner, created at first start. A second person can be added later without a rewrite; invitations, permissions and data separation are not built.

| Table | Holds |
| --- | --- |
| `member` | The owner (and, later, others). Linked to the better-auth user that holds the passkeys. Holds the stuck-task thresholds (`stale_unclaimed_hours`, default 4; `stale_untouched_days`, default 3) and the older `role_enforcement` setting, which no longer changes anything. |
| `rules` | The working rules of a member: one versioned text. |
| `role`, `role_link` | Work types (roles): area, instruction (versioned), setup notes, and typed links between roles. A role grants nothing; its instruction travels with the tasks of that type ([decision 0014](decisions/0014-agents-work-types-orchestrator.md)). The older `parent_id`, `edit_any` and `routes_tasks` columns and the `role_binding` table are kept: they grant and route nothing, except that only the owner archives an `edit_any` role or changes its bindings, a binding blocks the permanent delete of its project or agent, and review comments on rules go to active `edit_any` roles. |
| `project` (optional `owner_role_id`) | Projects with a versioned description, repository links and a kind (`work` or `personal`). The older current state (focus, where work stopped), stage and live and next version are kept and returned, and no longer shown in the dashboard (decision 0014). |
| `document` | Markdown documents attached to the workspace, a project or a role; versioned. `read_count` and `last_read_at` count agents' reads over MCP (the first page of each read). |
| `version` | Immutable versions of rules, role instructions, project descriptions and documents: number, body, author (connection, claimed role or owner), time, note. |
| `setup_notes_history` | Append-only history of a role's setup notes, written with `saveRole`. Immutable; deleted only under `purge_guard`. History starts at the upgrade that added the table. |
| `review_comment`, `review_reply` | Owner review comments on a versioned field or on setup notes, with original and current anchors (`exact`, `moved`, `outdated`, or `none`), status (`open`, `answered`, `resolved`), and replies. |
| `task`, `task_dependency`, `task_comment` | Tasks with status, role, project, parent, dependencies, priority, due date, result, blocking reason, and the documents attached to them (`documents`, a JSON list of document ids, at most 20); comments. The server also records three facts at the moment they happen: `assigned_at` (when the current addressee or work type was set; a new assignment resets it and drops the task's `task_trace` rows), and `closed_at` and `closed_by` (when the task became done or cancelled and who did it: `owner`, an agent's slug, `agent` for an agent that named none, or `system`; cleared when the task is reopened). |
| `checkpoint` | What an agent did, where it stopped and what is next, per role and project. Optional; the dashboard no longer shows them. |
| `owner_push_key`, `owner_push_subscription`, `owner_push_delivery` | Local VAPID identity, encrypted device registrations, and bounded event delivery outbox; private to the installation, never in portable exports. |
| `task_trace` | What the server saw happen to a task's signal: one row per task, agent (`''` for a role webhook), kind (`delivered`, `failed`, `seen`) and channel (`webhook`, `events_webhook`, `events_poll`, `events_push`, `start`, `get`), with first and last time and a count. Telemetry for the Home board, not the log; not exported. |
| `routine`, `routine_run` | A recurring job owned by a role: name, schedule, timezone, status (`enabled` / `paused`), optional external platform id, last run time/status/result, next run time, optional project/agent/timeout/retries, and an append-only run history. The server stores this; it does not run the schedule. Kept for saved prompts: the MCP tools and the owner API still answer, and the dashboard no longer shows routines (decision 0014). |
| `event` | The log: who changed what and when. Read by cursor. |
| `idempotency` | Keys that make creates safe to retry. |
| `start_cursor` | Per connection and role, the event id of the previous `start`, for "changes since your last call". |
| `connection`, `connection_role` | OAuth clients the owner approved and named, with last activity and revocation. `connection_role` is the platform's older role list, derived from the roles of its active agents; it no longer grants or limits anything. |
| `agent`, `agent_role` | Named bots on a platform (a connection), each with a `description` (what it does and its standing duties, sent with every task addressed to it), `last_contact_at`, and `orchestrator` (at most one active agent per member, set only by the owner). `agent_role` is the older list of work types an agent usually does: it only decides which agents are woken for an unaddressed (`"*"`) task of that type and which agent a task of a one-agent role is addressed to. The owner, or the orchestrator over MCP, keeps agents. A zip export carries them with their description, orchestrator mark and roles and without the platform (connections are never exported), so an imported agent has `client_id` NULL and can do nothing until the owner attaches it to a platform. `event`, `version`, `task_comment`, `review_reply` and `checkpoint` have an `agent` column with the slug the caller named. `connection.sole_agent` marks a platform that runs exactly one agent: a call naming no agent is that agent's (reset when the platform's agents change; on the orchestrator's platform only the owner changes it). |
| `oauth_diag` | Steps of authorization attempts, without secrets. |
| `setup_code` | Hashes of setup and recovery codes. |
| `search_fts` | FTS5 index of titles and bodies. |
| `github_config`, `github_repo`, `github_issue`, `github_repo_assigner` | The encrypted token, selected repositories (optional project, optional default role for newly synced issues, and roles allowed to set the local issue label), and mirrored issues with their role label. A zip export includes `github_repo` (with `default_role_id`), `github_repo_assigner`, and `github_issue` (with the role label), and never includes `github_config` (the encrypted token); reconnect GitHub after a zip import. A SQLite backup copies the whole database, including the token. |
| `webhook`, `webhook_delivery` | Subscriptions with encrypted secrets, and the delivery log. |
| `event_subscription`, `event_reader` | MCP Events: what makes a webhook a subscription of the extension (derived id, connection, lifetime, verification, previous secret), and who reads events by poll or stream, for the dashboard. |
| `purge_guard` | A marker row set only inside the owner's permanent deletion, the one place where the version triggers allow deletes. |

better-auth keeps its own tables (users, sessions, passkeys, OAuth clients, tokens, signing keys) in the same database, created by its migrator.

## Key mechanisms

### One transaction per change

Every write in `src/domain` runs in one SQLite transaction that updates the row, adds a version when the item is versioned, remaps open review comments onto the new text, updates the search index, appends to `event`, and queues webhook deliveries through event hooks. Either all of it happens or none does, so the log and history never disagree with the data.

### Versions and conflicts

Versioned bodies live only in `version` rows. Triggers make versions and the `event` log immutable: no statement can update them, and versions can be deleted only inside the owner's permanent deletion of a whole archived item. A rollback appends a new version with the old body. Every mutable row has a `rev`; an update must pass the `rev` it last read, and a mismatch returns `conflict` with the current revision instead of overwriting. Creates accept an idempotency key. `claim_task` is a single conditional update, so two agents cannot both claim one task.

### Hierarchy and dependency cycles

Setting a task's parent or adding a dependency walks the graph inside the same transaction and rejects a change that would close a cycle.

### Stateless MCP

`/mcp` verifies the access token with better-auth (signature, issuer, audience equal to `PUBLIC_URL/mcp`, expiry), checks that the token's connection is still approved, and then serves the request with a fresh MCP server instance and no session. Identity comes from the token on every call, so reconnects and restarts change nothing.

### Instructions and data

`start` returns an `instructions` block (working rules, the rule to keep tasks current before finishing, the role's instruction) and a separate `data` block. `get` of a task and `claim_task` return the task with its own `instructions` block (`src/domain/instructions.ts`): the working rules (the short version, the global rules set with slug `short`, when it has text; otherwise the full rules), the data rule, the instruction of the task's work type (at most 2500 characters), the project's repository line (name cut to 120 characters, repositories within 700), the addressee's description, and the attached documents by id and title (at most 1000 characters, the rest counted). Together these stay within 6000 characters of text; the rules are cut first but keep at least 400. Tool descriptions and the server's MCP `instructions` say that only these blocks carry instructions.

### Changes for the owner

The **Inbox** (`GET /api/owner/inbox`, one request) reads `event` after the owner's last "seen" mark (`member.last_review_event_id`): edits to working rules and role instructions are listed under **Needs you** and counted in the badge; the other changes are counted exactly, with the ten newest shown. The item's **History** page joins version pairs for the line diffs. The navigation badge asks only `GET /api/owner/inbox/count`, which computes the "Needs you" count without the lists, the blocked tasks and the other-changes feed. Blocked tasks are ordered by `task.blocked_at`, set when a task enters Blocked, so an edit to a blocked task does not move it.

The **Home** board (`GET /api/owner/board`, `src/web/board.ts`, one request) groups the open tasks by the agent that has them (the claimant, else the addressee), with unaddressed tasks and tasks for the owner apart. Each task carries facts the server recorded itself, never filled in by agents: when its signal first reached the agent and how (`task_trace`), a failed delivery, when the agent last read it, when it was claimed and when the agent last changed or commented on it. All of them count from the current assignment (`task.assigned_at`), so a delivery or read from before a task was re-addressed does not show for the new addressee. A task the owner claimed is listed with the tasks for the owner, not under an agent. The closed list shows `closed_at` and `closed_by` as recorded, never guessed from the column or the last edit. A task addressed to one agent that is neither for the owner, taken by the owner, blocked nor in review is flagged `undelivered` (no delivery after the unclaimed threshold, or a failed one), `not_claimed` (delivered but still open after that threshold) or `not_touched` (in progress with no change by its agent for the untouched threshold). The owner sets both thresholds on **Settings › Stuck tasks** (`GET/POST /api/owner/settings/stale`, logged as `settings.stale_thresholds`).

The **Team** page (`GET /api/owner/team`, `src/web/team.ts`) reads the roles, the agents and the platforms in one request. It is no longer in the navigation and opens by address.

### Projects list

`GET /api/owner/projects` (`src/web/project-list.ts`, one query; `?archived=1` adds archived projects) returns every work project with its stage, live and next version, who set the stage and when, owner role and open and done task counts, sorted by stage (On staging, In development, Released, Idea, Paused, not set) and then by name. It is the data for the Projects page (redesign spec 3.3), opened from Settings, which lists projects by name; the stage and version fields are still returned but no longer shown (decision 0014). The stage setter is stored on the project as `owner`, `system`, `agent:<slug>` or `connection:<client id>` and returned as `{ kind, agent, name, platform }`.

The project page (redesign spec 3.4) reads `GET /api/owner/entity/project/:id`, which adds to the project view (`src/web/owner-previews.ts`, `projectPagePreview`) the open task count per status, up to ten open tasks ordered Blocked, In review, In progress, Open, the project's routines (returned, no longer shown), the open issues of GitHub repositories mapped to the project, and `running_version`, so the page needs one request besides the pickers. `running_version` is the running service version (as on `/healthz`) when the project's slug equals `INSTALLATION_PROJECT` and the project is not archived, otherwise `null`; it is computed per request, writes no project data, and is what the page shows as Running version. It is unrelated to the stored manual stage, live and next version fields, which the page does not show.

### Personal and the scope rule

A project's `kind` is `work` or `personal` (migration 37, #442). `GET /api/owner/personal` (`src/web/personal.ts`, one request) returns the non-archived personal projects with their owner role, the assistant (active agents that take one of those owner roles, with their current tasks), the open tasks of those projects sorted by due date with no due date last, their routines (no longer shown, decision 0014) and documents, and the ten newest events on any of them (owner-only marks left out). The dashboard applies one scope rule in the owner API only: `GET /api/owner/projects`, `GET /api/owner/tasks` (unless its project filter names a personal project) and the task, project and routine counts of `GET /api/owner/overview` leave personal projects and their tasks out (the Tasks list reads its status totals there; Home reads the board instead, and the routine fields, including `routines.work_errors`, stay for older clients), while Inbox and workspace search rows carry `personal: true` (the owner's workspace search has no routine group since decision 0014). MCP reads (`get`, `search`, `summary`, `start`) are not filtered by kind.

### Webhooks

An event hook queues a delivery for each role or agent subscription that matches, inside the change's transaction. A background loop coalesces events of a subscription for a short window into one request, signs it with HMAC-SHA256 over the timestamp and body, sends it with a total deadline per attempt, retries with backoff a limited number of times and records every attempt, and, per task the delivery was about, a `delivered` or `failed` row in `task_trace`. See [webhooks.md](webhooks.md).

### GitHub mirror

A scheduler (and the manual refresh) lists issues of the selected repositories with `GET` requests and upserts them into `github_issue`. Nothing is written to GitHub. The role label is the only local field on an issue. A repository may have a default role, applied only when an issue is first inserted, and a list of roles the owner has allowed to change that label (besides the owner and the orchestrator). Changing the default later does not backfill existing issues.

### Backups, export and import

Backups use SQLite's online backup API, never a file copy of the live database. Restore is offline: the running service holds an exclusive lock on the file, so the CLI refuses to restore or import under it. Before applying migrations to a database with data, the service makes a `pre-migration` backup; a database migrated by a newer release refuses to start on an older one with a clear message. The export is a versioned zip with readable `.md` files, a JSON file with structure, links and full history, and a manifest with checksums. Import inserts rows in table order, then applies self-referential parent links (`task.parent_id` and `role.parent_id`) in a second pass so a child created before its parent still imports; a missing parent, a cycle, or a role reporting line whose ancestor depth plus subtree height would exceed 16 is rejected and the import is rolled back. See [backups.md](backups.md).

### Background jobs

Scheduled backups, the GitHub sync, webhook deliveries and the expiry of unused OAuth clients run on timers inside the process and stop cleanly on shutdown.

## Versions and releases

- The service version comes from `package.json` and is reported by `/healthz`, the MCP server info and `cli version`.
- Migrations are numbered and never edited after release.
- The export format has its own version, checked on import.
- CI (`.github/workflows/ci.yml`) runs typecheck, unit and integration tests, the UI build, the tree check, Playwright e2e, and builds and smoke-tests the image natively on amd64 and arm64 without publishing it.
- The CI image job also upgrades the newest published release to the new image with data in place (`scripts/container-upgrade.sh`): data and sign-ins survive, a schema change runs once after exactly one verified `pre-migration` backup.
- The release workflow (`.github/workflows/release.yml`) runs on every push to `master` and releases that commit when `CHANGELOG.md` has a section for the `package.json` version that is not released yet; otherwise it stops after its guard. It runs the full CI on that commit, builds each architecture with SBOM and provenance, pushes it by digest without a tag, smoke-tests and upgrade-tests exactly that digest, then joins them into one multi-arch image, checks its SBOM and provenance, signs it with cosign (keyless) and only then tags it (`latest` last, only for the highest version), and creates the GitHub Release from the changelog, which creates the git tag `vX.Y.Z` on that commit. A version that an older run left as a draft Release is published by the same workflow after it re-checks QA authorization and the signature. A version already released or in the registry is never rebuilt.
