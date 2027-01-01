# Workspace MCP: product specification

Shipped state of this repository on `master`. Behaviour detail lives in [README.md](README.md), [docs/tools.md](docs/tools.md), [docs/architecture.md](docs/architecture.md) and the other pages under `docs/`.

## 1. Purpose

A self-hosted service that stores one person's portable workspace for AI agents and exposes it as a remote MCP server. Platforms connect over Streamable HTTP with OAuth. The service stores, shows and notifies. It does not run agents, assign work, set priorities or call an LLM.

The model ([decision 0014](docs/decisions/0014-agents-work-types-orchestrator.md), which replaced the permission parts of [decision 0006](docs/decisions/0006-platforms-agents-roles.md)):

- A **platform** is a connection that was approved (for example Claude, ChatGPT, Grok, or an agent host).
- An **agent** is a named bot on one platform, with a short description of what it does. One platform can host many agents.
- A **work type** (called a role in tool names and fields) is a name and an instruction that travels with the tasks of that type. It grants nothing; any agent may get a task of any type.
- The **orchestrator** is at most one agent the owner marks in the dashboard. It may change the shared items (rules, work types, projects, agents) over MCP.

A task can name an agent (its addressee), a work type, both, or neither; both are optional. `start` lists a task with a work type and no agent to every agent that takes that type. `get` of a task and `claim_task` return the task with its own `instructions` block, so an agent woken for one task can work on it without calling `start` first. The built-in task reporting rule is included in task and session instructions; it is not an editable or truncated part of project context.

## 2. Product format

- Open source under AGPL-3.0-only. No paid features, no telemetry, no required external services or accounts. Optional device notifications use browser push services.
- One instance serves one owner. Anyone who wants the same runs their own.
- The data model has a member from day one and every record belongs to one, so a second person can be added later without a rewrite. Invitations, permissions and data separation are not built.

## 3. What the service stores

- **Working rules.** How to work with the owner, shared by all agents and platforms. Additional rules sets can attach to projects. The global set with slug `short`, when it has text, is what task instructions carry in place of the full rules.
- **Work types (roles).** Name, area, instruction (at most 2500 characters travel with a task), setup notes, typed links and an optional wake-up webhook (a webhook targets a role or one agent).
- **Agents.** Named bots on a platform, each with a `description` (at most 1000 characters, sent with every task addressed to the agent), the time of its last contact, and the orchestrator mark (set only by the owner). An agent's role list only decides which agents an unaddressed (`for_agent: "*"`) task of that type wakes, and which agent a task of a role that one agent holds is addressed to; it grants nothing.
- **Projects.** Description, links to repositories, an optional owning work type, and a kind: `work` (the default) or `personal`. A personal project holds the owner's personal matters; the web interface leaves it and its tasks out of the Tasks and Projects lists and shows them on the Personal page, which opens by its address. The kind does not limit what agents read over MCP. When the service setting `INSTALLATION_PROJECT` names a project, that project's page shows a **Running version**: the version of the running service, the same as `/healthz`, computed on each read and never stored. It is separate from the older manual stage, live and next version fields, which are kept but not shown (see [docs/configuration.md](docs/configuration.md)).
- **Documents.** Markdown attached to the workspace, a project or a role, with versions and full-text search, and optional Google Drive file links. The server counts agents' reads (`read_count`, `last_read_at`).
- **Tasks.** Title, description, status (`open`, `in_progress`, `blocked`, `in_review`, `done`, `cancelled`), work type, optional agent addressee, project, parent, dependencies, priority, due date, result, comments (ordinary comments, progress reports, questions and handoffs), blocking reason, attached documents, optional GitHub issue link, optional reviewer role, optional Google Drive file links (on the task and on each comment), history. Cycles in the hierarchy and in dependencies are rejected. Claiming is atomic; claiming a task you already hold returns a conflict that says so. The server records when a task was assigned and closed, and by whom it was closed. It distinguishes delivery, an actual claim, progress and handoff; a lack of recent executor activity is not proof that the agent has stopped.
- **Delivery traces.** Per task and agent, when the task's signal was delivered (webhook, MCP Events, `start` or `get`), failed or was seen. The owner's Home board computes stuck flags from them with thresholds the owner sets. This is telemetry, not workspace content.
- **GitHub issues mirror.** Optional, off until connected. Read-only, one-way sync from configured repositories mapped to projects. Local addition is a role label. The owner connects a fine-grained read-only token in the web interface.
- **Review comments.** Owner comments on versioned text or setup notes, with replies from agents.
- **Log.** Who (connection, role, agent; the owner; or the service) changed what and when. Read by cursor. Compact before/after metadata for supported changes; version references for versioned text. Compensating a supported change writes a new record; history is not rewritten. Retention is opt-in via export then prune ([docs/audit-retention.md](docs/audit-retention.md)).

Kept for compatibility (decision 0014): these are stored, returned by their MCP tools and the owner API, and not shown in the dashboard. They no longer decide who may do what.

- **Routines.** Recurring jobs owned by a role (schedule, timezone, status, optional external id, last/next run, optional project/agent/timeout/retries, run history). The server stores this; it does not run the schedule. Any agent may create and change them.
- **Checkpoints.** Per role, agent and project: what was done, where it stopped, what is next.
- **Older role and project fields.** A role's parent (reporting line), project association and exclusive agent binding; the `edit_any` and `routes_tasks` flags; platform role lists; the `warn` / `enforce` setting; an agent's capacity (workload); a project's stage, live and next version, focus and state; document sync lines.
Storage mechanics:

- SQLite holds the live workspace (including Markdown versions). Search uses SQLite FTS5 locally (no LLM, no embeddings).
- Concurrent edits use a revision counter; conflicts return a clear error. Creates are idempotent by key.
- A change and its event are written in one transaction.
- MCP has no access to the host file system, a shell or code execution.

## 4. Trust and versions

- Agents change content through MCP without a separate approval step for each write. Working rules, work-type instructions, documents, project descriptions and tasks are versioned where applicable; comparison and rollback create new versions and erase nothing.
- An agent cannot change or delete version history or the log through MCP. Permanent deletion is owner-only.
- The web interface highlights changes the owner has not reviewed yet; edits to working rules and work-type instructions are highlighted separately.
- MCP responses separate instructions from data: only the `instructions` blocks of `start`, of `get` for a task and of `claim_task` carry instructions. Text in tasks, documents, comments and issues cannot change rules or access.
- The server verifies the platform (connection) and takes the agent name on trust within it (mistake protection, not a defence against a hostile agent on an approved connection). Rights follow who the agent is: the orchestrator may change the shared items; any other agent may create tasks, documents and plain projects, and change its own tasks and documents. With no orchestrator in place, only the owner changes the rules, work types and existing projects. A role named on a write is recorded and grants nothing; the older `warn` / `enforce` setting decides only the role label on a mirrored GitHub issue. See [docs/security.md](docs/security.md#who-may-change-what).
- Not available through MCP: managing connections and secrets, the owner account, permanent deletion of workspace content (agents archive). Webhooks are managed over MCP by the orchestrator, which can create, change, disable, test and delete any of them, and by any named agent for the webhooks that target itself (at most 2, no delete); stored webhook secrets are never returned.
- The workspace is not a secrets store.

## 5. MCP interface

- Streamable HTTP at `PUBLIC_URL/mcp`, current stable MCP specification, official TypeScript SDK (`@modelcontextprotocol/server` 2.x).
- All functionality is exposed as tools (no MCP resources or prompts). Calls are stateless: identity comes from the OAuth access token.
- Entry tool: `start` (optional role, agent, project). New connections are instructed to call it first in a session; it returns the rules and the agent's open tasks (`my_tasks`). On an empty workspace it explains how to fill. An agent woken for one task can instead read it with `get` or take it with `claim_task`, which return that task's instructions.
- Tools carry annotations (read-only, destructive, idempotent). Pagination and size limits apply to lists and responses.

Shipped tools (32):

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
| `list_webhooks` | read |
| `save_webhook` | write |
| `test_webhook` | write |
| `delete_webhook` | write |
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

Same process and container. Owner only. Assets served locally (no CDN). Phone first; light and dark themes; installable PWA. Internal endpoints under the owner session; no public REST API. A single authenticated SSE stream invalidates current views on changes, with bounded reconnection and a periodic fallback for read/delivery telemetry. Inline task status drafts keep their original revision across live updates; a rejected inline edit remains visible until the owner refreshes or tries again.

Navigation: Home, Inbox, Tasks, Team, Projects and Documents, then Activity and Settings on a computer; Home, Tasks, create task, Team and More on a phone. Search opens from the header.

- **Home:** items requiring the owner, agents with their open tasks and recorded facts (delivered, read, claimed, last executor touch), stuck flags, and recent results.
- **Inbox:** actionable questions and handoffs for the owner, review threads, blocked/waiting tasks, and a count of other changes. Progress is not itself a request for the owner.
- **Tasks:** one list grouped by status, with filters; one page per task with its result and conversation.
- **Team:** agents grouped by platform with current work and recorded last contact; no invented agent presence, runtime status or usage.
- **Documents:** working rules, work-type instructions and documents, each on its own page with paragraph comments, editing in place and version history.
- **Activity** (the log) and **Search** (tasks, projects, documents, roles and agents).
- **Settings:** Agents (agents by platform, their descriptions, and the orchestrator mark), Stuck tasks (the thresholds), Projects, Platforms (connections with diagnostics), GitHub, Webhooks with delivery log, Export and backups, Passkeys and device notification opt-in.
- Pages that open by address only: a role's page, and Personal (personal projects' open tasks, the assistant, documents and recent activity). Routine pages are gone; their addresses open Home.
- Sign-in, consent and setup.

Owner device push is separate from agent wake-ups. The owner enables or removes devices in Settings; the installation keeps a local VAPID identity and encrypted registrations. Generic notifications send an encrypted route and category for owner questions and handoffs, blockers, owner review and permanently failed delivery, with bounded queue/retry/expiry and no private content in the lock-screen preview. A notification or its read mark is not a review decision.

## 8. Webhooks

Off by default. Configured per role or agent by the owner, by the orchestrator over MCP, or by an agent over MCP for its own webhooks: URL, Authorization header, selected events. Payload is a signal (ids and type); the agent fetches content through MCP. Signed requests, coalescing, limited retries with backoff, timeout, delivery log, disable. Private addresses blocked by default. Webhook secrets and the GitHub token are encrypted with a key from the environment. The server also implements the MCP Events extension (poll, push and webhook delivery) for an agent's own events; a client's subscription is a webhook of that agent with a lifetime, verified before the first delivery.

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
