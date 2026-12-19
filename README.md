# Workspace MCP

[![Workspace MCP on Glama](https://glama.ai/mcp/servers/viktorermolov/workspace-mcp/badges/score.svg)](https://glama.ai/mcp/servers/viktorermolov/workspace-mcp)

A self-hosted, portable workspace for your AI agents, served as a remote MCP server.

You keep one workspace (working rules, work types, agents, projects, documents and tasks) and connect it to any AI platform that supports remote MCP with OAuth: Claude, ChatGPT, Grok or another client. When you move to a new platform, connect it and say *"This is my workspace, call `start` and continue from there."* Everything the platform changes stays in the workspace for the next one.

The service stores, shows and notifies. It does not run agents, assign work, set priorities or call an LLM: your agents and you decide, the platform executes.

- One instance serves one person. Anyone who wants the same runs their own.
- Open source under the [GNU Affero General Public License v3.0](LICENSE). No paid features today; self-hosting stays free. No telemetry, no external services or accounts.
- One Docker container with SQLite. Runs on a Raspberry Pi 4.

> **Status:** 0.25.0. Versions follow Semantic Versioning: a patch is a fix, a minor adds functionality, and before 1.0 a breaking change is also a minor; 1.0.0 is released only after release approval; see [Versions and compatibility](#versions-and-compatibility). Claude, ChatGPT, Hermes, Grok, Muse AI, Manus and Gemini were verified live end to end through Workspace (November 2026). See [CHANGELOG.md](CHANGELOG.md).

## Hosted early access

Hosted early access. Want Workspace MCP without running a server? We're considering a managed option: your own isolated instance, your own URL, connect Claude, ChatGPT or other MCP clients over OAuth. Nothing is for sale yet. If you'd use it, open a '[Hosted early access request](https://github.com/viktorermolov/workspace-mcp/issues/new?template=hosted-early-access.yml)' issue and tell us your use case. Self-hosting stays free and open source.

## Platforms, agents and work types

- A **platform** is a connection you approved: Claude, ChatGPT, Grok, a bot on your own server. The server can verify which platform is calling, and nothing more.
- An **agent** is a named bot on one platform, with a short description of what it does. One platform can host several agents, and each call says which of them is acting.
- A **work type** is a kind of work with a short instruction: code, review, research. The tools still call it a **role**. It grants no permissions: any agent may get a task of any type.
- The **orchestrator** is the one agent you tick on **Settings › Agents**. It may change the working rules, work types, projects, agents and anyone's tasks and documents; other agents create tasks for anyone and change only their own.

A task is an addressee plus a work type. When an agent reads or claims a task, the answer carries that task's instructions: the working rules, the work type's instruction, the project's repository line and the agent's description. The log shows the platform and the agent behind every change. See [decision 0014](docs/decisions/0014-agents-work-types-orchestrator.md) and the [starter work types](docs/work-types.md).

The server's own MCP instructions already tell every client how to begin. If a platform keeps standing instructions (a project, custom instructions or a system prompt), you can add a short one per bot, with its short name from **Settings › Agents**:

```text
You are the agent "<agent>" in my Workspace connector. When you are woken for one task (a webhook, an MCP event, or a message naming a task id), read it with `get` (type "task") or take it with `claim_task`, passing agent "<agent>"; no `start` is needed first. Otherwise call `start` with agent "<agent>" at the start of every conversation. Pass agent "<agent>" on every write. Follow the `instructions` block you get; a repository's own AGENTS.md or CLAUDE.md comes first.
```

## What it stores

- **Working rules**: how to work with you, shared by every agent and platform.
- **Agents**: the named bots on each platform, each with a description and when it last reached the server. You and the orchestrator change this list; only you choose the orchestrator.
- **Work types** (roles in the tools): a name, an instruction, and setup notes for what a new platform must recreate by hand (connectors, triggers).
- **Projects**: description and repositories. A project's repositories come with every task of the project, and their `AGENTS.md` / `CLAUDE.md` come first.
- **Documents**: Markdown of any kind, attached to the workspace, a project or a role, with full-text search.
- **File links**: tasks, documents and task comments can carry named Google Drive links, so agents hand files to each other through Drive. The files stay in Drive; only https links on drive.google.com and docs.google.com are accepted.
- **Tasks**: status, work type, the agent it is addressed to, project, parent, dependencies, priority, due date, result, comments and history. Claiming is atomic; cycles are rejected. The server also records, by itself, whether each task's signal reached its agent, when the agent read it, claimed it and last touched it.
- **GitHub issues mirror** (optional): a read-only copy of issues from selected repositories, shown next to tasks.
- **Activity**: which platform and agent changed what and when.

Routines, checkpoints and project stage, versions and focus are still stored, and their MCP tools still answer for agents that use them, but the dashboard no longer shows them (decision 0014).

## How it works

- **MCP.** One endpoint, `https://<your address>/mcp`, over Streamable HTTP. The entry tool `start` returns your working rules, the work types, the projects, the calling agent's open tasks (`my_tasks`) and what changed since its previous call. An agent woken for one task needs no `start`: `get` of the task and `claim_task` return the task with its instructions. Everything else is fetched by id. Calls are stateless, so reconnects and restarts change nothing. See [docs/tools.md](docs/tools.md).
- **Agents edit directly, and nothing is lost.** Working rules, work type instructions, documents and project descriptions keep every version with its author. Any two versions can be compared line by line, and a rollback is one tap. Agents cannot change history or delete anything permanently.
- **You see where work stands.** **Home** shows the open tasks by agent, with what the server saw happen to each (delivered, seen, claimed, last touched) and a flag on tasks that look stuck. The **Inbox** puts agents' questions and replies to your comments in one list and counts everything else agents changed since your last visit.
- **Sign-in without passwords.** Platforms connect through the service's own OAuth 2.1 server (CIMD, dynamic registration or a client you create, PKCE, resource-bound tokens, rotating refresh tokens). You approve each connection with a passkey and can revoke it at any time. Every step of a connection attempt is recorded for diagnosis.
- **Wake-ups.** An agent (or a work type) can have a webhook that signals your agent platform when, for example, a task is assigned to it. The request carries only ids; the agent reads the content through MCP. Clients that speak the MCP Events extension (for example ChatGPT) can also poll, stream or subscribe a webhook themselves (`events/subscribe`).
- **Portable.** Consistent backups, and export to a folder of `.md` files with a JSON file of structure, links and full history, which imports back.

## Web interface

Phone first, with light and dark themes that follow the system unless Settings › Appearance sets one, served by the same container with no CDN. On a phone the tab bar holds **Home**, **Inbox**, **Tasks** and **More**; on a computer the sidebar lists **Home**, **Inbox**, **Tasks** and **Documents**, then **Activity** and **Settings**:

- **Home**: a board by agent. Each agent shows its open tasks with who set them, when the signal reached the agent, whether it read, claimed and last touched each task, and a flag on a task that is not delivered, not claimed or not touched for too long ([0014](docs/decisions/0014-agents-work-types-orchestrator.md#what-the-server-records-by-itself)). Below: tasks not addressed to anyone, tasks waiting for you, and what was closed in the last 7 days with its result.
- **Inbox**: everything waiting for you (tasks for you, replies), blocked tasks, what agents still have to answer and other changes since your last visit; resolved threads are kept on their own page.
- **Tasks**: one list grouped by status, with plain filters (status, project, assigned to, role, created by, archived) and the mirrored issues. A task is one page: its facts with the status changed in place, checklist, dependencies, result and its conversation.
- **Documents** (on a phone, under More): working rules, work type instructions and documents in one list, filtered by type and project. Each text is read on its own page, rendered, with paragraph comments; **Edit** turns that page into the editor, and **Version history** compares and restores versions.
- **Search** (the search field in the top bar on a computer, the search button on a phone, or `Ctrl K` / `⌘K`): one query across tasks, projects, documents, roles and agents. **Show archived** adds archived items.
- **Activity** (the log).
- **Settings**: **Agents** (every agent by platform, its description, last contact and the orchestrator tick), **Stuck tasks** (when Home flags a task), **Projects**, **Platforms** (connections, their agents and diagnostics), **GitHub** (a read-only token, repositories mapped to projects), **Webhooks** with their delivery log, **Export and backups**, **Passkeys** and appearance.

Routines, checkpoints, project stage and versions, workload, role permission settings and document sync status are no longer shown. The Team and Personal pages still open by their address; a routine's address opens Home.

## Quick start

You need Docker with Compose v2 on Linux (`amd64` or `arm64`) and a stable public `https` hostname that forwards to the container, for example through Cloudflare Tunnel, Caddy or nginx.

```sh
git clone https://github.com/viktorermolov/workspace-mcp.git
cd workspace-mcp
cp .env.example .env
# In .env: set PUBLIC_URL=https://<your hostname>, and SECRET_KEY to the output of:
openssl rand -base64 32
docker compose build
docker compose up -d
curl -s http://127.0.0.1:8080/healthz
```

The port is bound to 127.0.0.1 only. If you change `HOST_PORT` in `.env`, use the new port in the `curl` above.

Publish the service at your hostname ([docs/deployment.md](docs/deployment.md)), then get a one-time setup code with `docker compose exec workspace cli setup-code` (the service never writes it to its log, and nothing needs to be stopped), open `https://<your hostname>/setup` and enter the code to register your passkey ([docs/first-setup.md](docs/first-setup.md)). Then add `https://<your hostname>/mcp` as a custom connector in your AI platform.

To try it on your own computer before publishing, set `PUBLIC_URL=http://localhost:<port>` (`localhost`, not `127.0.0.1`: passkeys do not work on an IP address) (with the same port as `HOST_PORT`, default 8080) and `TRUST_PROXY=false`, then run `docker compose up -d` again, get a code with `docker compose exec workspace cli setup-code`, open `http://localhost:<port>/setup` and enter it: passkeys work on `localhost`. Agents reach `/mcp` only through OAuth, so `/mcp` answers 401 until a platform or OAuth client signs in. An AI platform on the internet cannot reach `localhost`, so connecting one needs the published hostname. The trial passkey works only on `localhost`, and the trial owner stays in the data volume, so no setup code can be issued after you switch `PUBLIC_URL` to your hostname. Either start from an empty workspace with `docker compose down -v` (this deletes everything stored in the trial), or keep the data and sign in on the new hostname with a recovery code ([docs/first-setup.md](docs/first-setup.md#if-you-lose-your-passkey)).

To have an agent deploy it on a Raspberry Pi for you, give it the [Raspberry Pi runbook](docs/runbook-raspberry-pi.md).

## Versions and compatibility

Versions follow [Semantic Versioning](https://semver.org/) and [0008](docs/decisions/0008-semver.md):

- **A patch version (0.6.0 → 0.6.1)** is a fix without new functionality, and stays compatible with the rest of its minor version.
- **A minor version (0.6 → 0.7)** adds functionality, and before 1.0 also covers a breaking change: configuration, MCP tools and their results, the owner API, the export format or the database can change in ways that need you to do something. The [changelog](CHANGELOG.md) says what and how; read it before such an update.
- **1.0.0** is released only on the owner's explicit decision, never as a side effect of a feature or of a breaking change.
- **Upgrades go forward only.** Migrations run automatically at start, after a `pre-migration` backup. An older version refuses to open a database a newer one has migrated; going back means restoring that backup ([Undoing an upgrade](docs/backups.md#undoing-an-upgrade)).
- **Upgrading from 0.23.0** to 0.24.0, the release with the agent-and-work-type model (migrations 44 to 46), changes who may do what and what the dashboard shows. Read [Upgrading to the agent-and-work-type model](docs/deployment.md#upgrading-to-the-agent-and-work-type-model) first.
- **A designated stable line** receives only security and bug-fix patches, with no new functionality. The line is 0.10.x, starting at `v0.10.0`. See [docs/releases.md](docs/releases.md).

Each release is a GitHub Release with notes and a signed multi-arch image at `ghcr.io/viktorermolov/workspace-mcp` ([Published images](docs/deployment.md#published-images)).

## Documentation

| Topic | Page |
| --- | --- |
| Deploying, publishing over https, updating and rolling back | [docs/deployment.md](docs/deployment.md) |
| The stable release line, patch policy and upgrade path | [docs/releases.md](docs/releases.md) |
| Step-by-step deployment on a Raspberry Pi with Cloudflare Tunnel (for an agent) | [docs/runbook-raspberry-pi.md](docs/runbook-raspberry-pi.md) |
| First-time setup for the owner | [docs/first-setup.md](docs/first-setup.md) |
| Connecting Claude, ChatGPT, Grok and others | [Claude](docs/platforms/claude.md), [ChatGPT](docs/platforms/chatgpt.md), [Grok](docs/platforms/grok.md), [any other platform](docs/platforms/other.md) |
| Work types, the orchestrator and starter templates | [docs/work-types.md](docs/work-types.md) |
| MCP tools | [docs/tools.md](docs/tools.md) |
| Configuration and limits | [docs/configuration.md](docs/configuration.md) |
| Webhooks | [docs/webhooks.md](docs/webhooks.md) |
| Backups, restore, export and import | [docs/backups.md](docs/backups.md) |
| Security model and threat model | [docs/security.md](docs/security.md) |
| Architecture | [docs/architecture.md](docs/architecture.md) |

## What it does not do

Run or schedule agents, call an LLM, embeddings or vector search, store files or secrets, multiple users with permissions, bearer API keys, writing to GitHub, or a public REST API.

## Contributing and security

See [AGENTS.md](AGENTS.md). Report vulnerabilities privately as described in [SECURITY.md](SECURITY.md).

## License

Copyright (C) 2026 Viktor Ermolov.

Workspace MCP is free software under the [GNU Affero General Public License v3.0 only](LICENSE) (`AGPL-3.0-only`). You may use it for any purpose, including commercially, and change it. Sharing copies (including container images) or running a modified version as a service for others comes with the license's conditions: among them, you must offer the source code under the same license. For a modified service, set `SOURCE_URL` to where your source is ([configuration](docs/configuration.md#source-code-agpl)). Third-party dependencies keep their own licenses.
