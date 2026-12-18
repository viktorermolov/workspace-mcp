# Workspace MCP: product specification

Shipped state of this repository on `master`. Behaviour detail lives in [README.md](README.md), [docs/tools.md](docs/tools.md), [docs/architecture.md](docs/architecture.md) and the other pages under `docs/`.

## 1. Purpose

A self-hosted service that stores one person's portable workspace for AI agents and exposes it as a remote MCP server. Platforms connect over Streamable HTTP with OAuth. The service stores, shows and notifies. It does not run agents, assign work, set priorities or call an LLM.

Three distinct concepts ([decision 0006](docs/decisions/0006-platforms-agents-roles.md)):

- A **platform** is a connection that was approved (for example Claude, ChatGPT, Grok, or an agent host).
- An **agent** is a named bot on one platform. One platform can host many agents.
- A **role** is a function with an instruction. Several agents on different platforms can take the same role; one agent can take different roles for different tasks.

## 2. Product format

- Open source under AGPL-3.0-only. No paid features, no telemetry, no required external services or accounts.
- One instance serves one owner. Anyone who wants the same runs their own.
- The data model has a member from day one and every record belongs to one, so a second person can be added later without a rewrite. Invitations, permissions and data separation are not built.

## 3. What the service stores

- **Working rules.** How to work with the owner, shared by all roles and platforms. Additional rules sets can attach to projects.
- **Roles.** Name, area of responsibility, instruction, typed links, optional parent (reporting line), optional wake-up webhook (a webhook targets a role or one agent), setup notes, optional project association and exclusive agent binding, `edit_any` / `routes_tasks` flags set by the owner.
- **Agents.** Named bots on a platform, each with roles they may take and a capacity used for workload.
- **Routines.** Recurring jobs owned by a role (schedule, timezone, status, optional external id, last/next run, optional project/agent/timeout/retries, run history). The server stores this; it does not run the schedule.
- **Projects.** Description, current state (focus, where work stopped), links to repositories, stage (idea, in development, on staging, released, paused; on staging requires a next version), live and next version, when and by whom the stage was last set, and a kind: `work` (the default) or `personal`. A personal project holds the owner's personal matters; the web interface shows it, with its tasks, routines and documents, on Personal instead of Tasks, Projects and the Home counts. The kind does not limit what agents read over MCP.
- **Documents.** Markdown attached to the workspace, a project or a role, with versions and full-text search, and optional Google Drive file links. Each agent save, including one that confirms an unchanged body, records when and by whom the copy was last synced; the owner's own saves do not count as a sync.
- **Tasks.** Title, description, status (`open`, `in_progress`, `blocked`, `in_review`, `done`, `cancelled`), role, optional agent addressee, project, parent, dependencies, priority, due date, result, comments, blocking reason, optional GitHub issue link, optional reviewer role, optional Google Drive file links (on the task and on each comment), history. Cycles in the hierarchy and in dependencies are rejected. Claiming is atomic.
- **GitHub issues mirror.** Optional, off until connected. Read-only, one-way sync from configured repositories mapped to projects. Local addition is a role label. The owner connects a fine-grained read-only token in the web interface.
- **Checkpoints.** Per role, agent and project: what was done, where it stopped, what is next.
- **Review comments.** Owner comments on versioned text or setup notes, with replies from agents.
- **Log.** Who (connection, role, agent; the owner; or the service) changed what and when. Read by cursor. Compact before/after metadata for supported changes; version references for versioned text. Compensating a supported change writes a new record; history is not rewritten. Retention is opt-in via export then prune ([docs/audit-retention.md](docs/audit-retention.md)).

Storage mechanics:

- SQLite holds the live workspace (including Markdown versions). Search uses SQLite FTS5 locally (no LLM, no embeddings).
- Concurrent edits use a revision counter; conflicts return a clear error. Creates are idempotent by key.
- A change and its event are written in one transaction.
- MCP has no access to the host file system, a shell or code execution.

## 4. Trust and versions

- Agents change content through MCP without a separate approval step for each write. Working rules, role instructions, documents, project descriptions and tasks are versioned where applicable; comparison and rollback create new versions and erase nothing.
- An agent cannot change or delete version history or the log through MCP. Permanent deletion is owner-only.
- The web interface highlights changes the owner has not reviewed yet; edits to working rules and role instructions are highlighted separately.
- MCP responses separate instructions (`start`'s `instructions` block) from data. Text in tasks, documents, comments and issues cannot change rules or access.
- The server verifies the platform (connection). Agent name and role are checked against owner-maintained lists (mistake protection, not a defence against a hostile agent on an approved connection). Role enforcement can be `warn` or `enforce`.
- Not available through MCP: managing connections and secrets, the owner account, permanent deletion of workspace content (agents archive). Webhooks are managed over MCP by the orchestrator, which can create, change, disable, test and delete any of them, and by any named agent for the webhooks that target itself (at most 2, no delete); stored webhook secrets are never returned.
- The workspace is not a secrets store.

## 5. MCP interface

- Streamable HTTP at `PUBLIC_URL/mcp`, current stable MCP specification, official TypeScript SDK (`@modelcontextprotocol/server` 2.x).
- All functionality is exposed as tools (no MCP resources or prompts). Calls are stateless: identity comes from the OAuth access token.
- Entry tool: `start` (optional role, agent, project). New connections are instructed to call it first. On an empty workspace it explains how to fill.
- Tools carry annotations (read-only, destructive, idempotent). Pagination and size limits apply to lists and responses.

Shipped tools (28):

| Tool | Kind |
| --- | --- |
| `start` | read |
| `get` | read |
| `search` | read |
| `summary` | read |
| `save_role` | write |
| `save_agent` | write |
| `archive_agent` / `restore_agent` | write, idempotent |
| `set_platform_roles` | write |
| `set_role_routing` | write |
| `save_platform` | write |
| `save_routine` | write |
| `save_project` | write |
| `save_document` | write |
| `update_rules` | write, idempotent |
| `save_task` | write |
| `claim_task` | write |
| `comment_task` | write |
| `create_review_comment` | write |
| `reply_review_comment` | write |
| `archive` | write, idempotent |
| `versions` | read |
| `rollback` | write |
| `rollback_event` | write |
| `checkpoint` | write |
| `set_issue_role` | write |
| `set_repo` | write, idempotent |
| `changes` | read |

Full schemas and behaviour: [docs/tools.md](docs/tools.md).

## 6. Authentication

- Platforms use the service's built-in OAuth 2.1 authorization server (better-auth with OAuth provider, MCP, CIMD, passkey and related plugins). No bearer API keys and no external IdP.
- Protected Resource Metadata (RFC 9728), authorization server metadata (RFC 8414), PKCE S256, Client ID Metadata Documents and Dynamic Client Registration, `iss` (RFC 9207), resource-bound tokens, rotating refresh tokens, revocation.
- The owner signs in with a passkey (WebAuthn). The same sign-in opens the web interface and the OAuth consent screen.
- First-time setup and access recovery use a one-time code from a command inside the container (`cli setup-code` / recovery), never written to the service log.
- Tokens are stored as hashes. Client registration is rate limited; unused clients expire.
- `PUBLIC_URL` is required; the OAuth issuer and passkeys are bound to it. Changing it invalidates existing connections and passkeys.
- OAuth diagnostics record each authorization step without secrets and show them in the web interface.

## 7. Web interface

Same process and container. Owner only. Assets served locally (no CDN). Phone first; light and dark themes. Internal endpoints under the owner session; no public REST API.

Screens include: Home (with the count of waiting requests between agents and the next personal tasks), Personal (personal projects' open tasks by due date, the assistant, routines, documents and recent activity, and a short setup when there is none; Inbox, Routines and Search tag personal rows), Inbox (reviews and changes), Projects (a project's page lists its open requests between agents), Tasks (one list grouped by status, with filters; one page per task with its conversation, and a banner on a request between agents), Team (agents by platform, archived agents, open requests between agents, roles in their reporting line with a warning when a role's documents are not synced; an agent's page lists the requests it asked and those asked of it, and its documents with their sync lines), a role's documentation page (instruction, attached documents with sync lines, setup notes, tasks, routines), Routines, Search (tasks, projects, documents, roles, agents and routines in that order, with "Show archived"; archived results are tagged "Archived" and personal ones "Personal"), Documents (working rules, role instructions and documents with Type and Project filters; each text rendered on its own page with paragraph comments, edited in place, with version history; the old Reading addresses redirect there), Activity (log), More (phone), and Settings with Platforms (connections with diagnostics, each with its active agents and its archived agents in a collapsed block), Agent access, GitHub, webhooks with delivery log, export and backups, and passkeys; sign-in, consent and setup.

## 8. Webhooks

Off by default. Configured per role by the owner, or by the orchestrator over MCP: URL, Authorization header, selected events. Payload is a signal (ids and type); the agent fetches content through MCP. Signed requests, coalescing, limited retries with backoff, timeout, delivery log, disable. Private addresses blocked by default. Webhook secrets and the GitHub token are encrypted with a key from the environment. The server also implements the MCP Events extension (poll, push and webhook delivery) for an agent's own events; a client's subscription is a webhook of that agent with a lifetime, verified before the first delivery.

## 9. Portability and backups

- Consistent SQLite backup and restore (not a copy of the live file while hot).
- Export: folder of `.md` files plus JSON for structure, links and history; versioned format with integrity check and import. Secrets and live tokens are never included in an export.
- Automatic migrations at start, with a `pre-migration` backup when data exists. Older builds refuse a database migrated by a newer release.

## 10. Deployment

- Stack: TypeScript, Node.js 26+, SQLite. One Docker container, modular monolith (Hono, better-auth, Preact UI).
- Non-root user, persistent volume, health check, environment configuration, graceful shutdown.
- Images for ARM64 and AMD64; Raspberry Pi 4 is a supported target. Published images: `ghcr.io/viktorermolov/workspace-mcp`.
- Listens on the local address only by default; HTTPS via reverse proxy or tunnel is documented.
- Deployment from this repository alone works (build on the host from source). Runbooks: [docs/deployment.md](docs/deployment.md), [docs/runbook-raspberry-pi.md](docs/runbook-raspberry-pi.md), [docs/first-setup.md](docs/first-setup.md).

## 11. Baseline security

Input validation, parameterized SQL, request size and rate limits, logging without tokens or content, audit of significant operations. Threat model: [docs/security.md](docs/security.md).

## 12. Repository and quality

- Public repository `viktorermolov/workspace-mcp`, default branch `master`.
- Contribution, merge and release rules: [AGENTS.md](AGENTS.md). How to run checks: [TESTING.md](TESTING.md).
- Support for a platform may be claimed only after checking its documentation or a real connection.

### Versioning

Workspace MCP is in beta (`0.x.y`). The current version is in [package.json](package.json).

- **Patch (third number):** fixes and other backward-compatible changes that add no user-facing capability.
- **Minor (second number):** a new user-facing capability or a breaking change during beta.
- **1.0.0:** ends beta only by explicit owner decision. After 1.0, breaking changes bump the major (first) number.

Choose the bump by what changes for users, not by how the fix is implemented. See [decision 0008](docs/decisions/0008-semver.md) and [release policy](docs/releases.md).

## 13. Out of scope

Orchestration and running of agents, schedules executed by this server, LLM calls, embeddings and vector search, binary files and attachments (links only), secrets storage, multiple users with permissions and invitations, bearer keys, writing to GitHub, a public REST API, PostgreSQL, Redis, message brokers, microservices.
