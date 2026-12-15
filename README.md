# Workspace MCP

[![Workspace MCP on Glama](https://glama.ai/mcp/servers/viktorermolov/workspace-mcp/badges/score.svg)](https://glama.ai/mcp/servers/viktorermolov/workspace-mcp)

A self-hosted, portable workspace for your AI agents, served as a remote MCP server.

You keep one workspace (working rules, roles, agents, routines, projects, documents, tasks and checkpoints) and connect it to any AI platform that supports remote MCP with OAuth: Claude, ChatGPT, Grok or another client. When you move to a new platform, connect it and say *"This is my workspace, call `start` and continue from there."* Everything the platform changes stays in the workspace for the next one.

The service stores, shows and notifies. It does not run agents, assign work, set priorities or call an LLM: your agents and you decide, the platform executes.

- One instance serves one person. Anyone who wants the same runs their own.
- Open source under the [GNU Affero General Public License v3.0](LICENSE). No paid features today; self-hosting stays free. No telemetry, no external services or accounts.
- One Docker container with SQLite. Runs on a Raspberry Pi 4.

> **Status:** 0.21.0. Versions follow Semantic Versioning: a patch is a fix, a minor adds functionality, and before 1.0 a breaking change is also a minor; 1.0.0 is released only after release approval; see [Versions and compatibility](#versions-and-compatibility). Claude, ChatGPT, Hermes, Grok, Muse AI, Manus and Gemini were verified live end to end through Workspace (November 2026). See [CHANGELOG.md](CHANGELOG.md).

## Hosted early access

Hosted early access. Want Workspace MCP without running a server? We're considering a managed option: your own isolated instance, your own URL, connect Claude, ChatGPT or other MCP clients over OAuth. Nothing is for sale yet. If you'd use it, open a '[Hosted early access request](https://github.com/viktorermolov/workspace-mcp/issues/new?template=hosted-early-access.yml)' issue and tell us your use case. Self-hosting stays free and open source.

## Platforms, agents and roles

Three different things, kept apart:

- A **platform** is a connection you approved: Claude, ChatGPT, Grok, a bot on your own server. The server can verify which platform is calling, and nothing more.
- An **agent** is a named bot on one platform. One platform can host several agents (for example several bots behind one connector), and each call says which of them is acting.
- A **role** is a function with an instruction: coordinator, developer, assistant. Agents on different platforms can take the same role, and one agent can take several.

You confirm which roles a platform may act as, add its agents, and give each agent some of those roles. An agent calls `start` with its name and gets its roles, their instructions, its open tasks and its last checkpoint. A task belongs to a role and can be addressed to one agent. The log shows the platform, the agent and the role behind every change.

## What it stores

- **Working rules**: how to work with you, shared by every role and platform.
- **Agents**: the named bots on each platform and the roles each may take. Only you change this list.
- **Roles**: area of responsibility, instruction, typed links to other roles, an optional wake-up webhook, and setup notes for what a new platform must recreate by hand (connectors, triggers).
- **Routines**: a recurring job owned by a role, with a schedule, timezone, status, optional external platform id, last run (time, status, result), next run, optional project/agent/timeout/retries, and a run history. The server stores this; it does not run the schedule.
- **Projects**: description, current focus, where work stopped, repositories, stage (idea, in development, on staging, released, paused), live and next version.
- **Documents**: Markdown of any kind, attached to the workspace, a project or a role, with full-text search.
- **File links**: tasks, documents and task comments can carry named Google Drive links, so agents hand files to each other through Drive. The files stay in Drive; only https links on drive.google.com and docs.google.com are accepted.
- **Tasks**: status, role, the agent it is addressed to (optional), project, parent, dependencies, priority, due date, result, comments and history. Claiming is atomic; cycles are rejected.
- **Checkpoints**: per role, agent and project, what was done, where it stopped, what comes next.
- **GitHub issues mirror** (optional): a read-only copy of issues from selected repositories, shown next to tasks.
- **Activity**: which platform, agent and role changed what and when.

## How it works

- **MCP.** One endpoint, `https://<your address>/mcp`, over Streamable HTTP. The entry tool `start` returns your working rules and, for the agent that calls it, the instruction of each of its roles, its open tasks, last checkpoint, routines and what changed since its previous call. Everything else is fetched by id. Calls are stateless, so reconnects and restarts change nothing. See [docs/tools.md](docs/tools.md).
- **Agents edit directly, and nothing is lost.** Working rules, role instructions, documents and project descriptions keep every version with its author. Any two versions can be compared line by line, and a rollback is one tap. Agents cannot change history or delete anything permanently.
- **You see what changed.** The **Inbox** puts agents' questions and replies to your comments in one list, shows what each agent is working on, and counts everything else agents changed since your last visit. Edits to working rules and role instructions are read on each agent's page, with a link to what changed.
- **Sign-in without passwords.** Platforms connect through the service's own OAuth 2.1 server (CIMD, dynamic registration or a client you create, PKCE, resource-bound tokens, rotating refresh tokens). You approve each connection with a passkey and can revoke it at any time. Every step of a connection attempt is recorded for diagnosis.
- **Wake-ups.** A role can have a webhook that signals your agent platform when, for example, a task is assigned to the role. The request carries only ids; the agent reads the content through MCP. Clients that speak the MCP Events extension (for example ChatGPT) can also poll, stream or subscribe a webhook themselves (`events/subscribe`).
- **Portable.** Consistent backups, and export to a folder of `.md` files with a JSON file of structure, links and full history, which imports back.

## Web interface

Phone first, with light and dark themes that follow the system unless Settings › Appearance sets one, served by the same container with no CDN. On a phone the tab bar holds **Home**, **Inbox**, **Projects**, **Team** and **More**; on a computer the sidebar lists every destination:

- **Home**: the first things waiting for you, current work by agent (every open task with its stage, priority and comments), open work counts, projects with stage, version and progress, how many requests between agents are waiting, routines (failing and next runs), and your open personal tasks.
- **Inbox**: everything waiting for you (tasks for you, replies), what is in progress by agent, blocked tasks, what agents still have to answer and other changes since your last visit; resolved threads are kept on their own page.
- **Projects**: view and edit, version history, line-by-line comparison, rollback. A project's page lists its open requests between agents.
- **Tasks**: one list grouped by status, with plain filters (status, project, assigned to, role, created by, archived) and the mirrored issues. A task is one page: its facts with the status changed in place, checklist, dependencies, result and its conversation; a task that one agent asked of another opens with a banner naming who asked whom and who it waits on.
- **Team**: your agents grouped by the platform they run on, with what each is working on and its free slots, archived agents to restore, open requests between agents (longest waiting first, with who each waits on), and your roles in their reporting line. Every role and every agent has a page of its own; an agent's page lists the open requests it asked and those asked of it.
- **Documents**: working rules, role instructions and documents in one list, filtered by type and project, with what each is attached to, who changed it last, and a warning when no agent has synced a document's copy for 14 days. Each text is read on its own page, rendered, with paragraph comments; **Edit** turns that page into the editor, and **Version history** compares and restores versions. A role's page is its documentation: who takes it, its instruction, every attached document with its sync line, setup notes, open tasks and routines. Team marks a role whose documents went unsynced, and an agent's page shows the sync line of each document it works from.
- **Personal** (on a phone, under More and on Home): your personal matters, which your assistant handles. A project marked personal (`kind`, set by an agent with `save_project` or under **Edit project**) shows here with its open tasks grouped Overdue, Due today, Later and No due date, the assistant (the agents that take its owner role) with what it is working on, and its routines, documents and recent activity. Personal projects and their tasks, routines and documents are left out of Tasks, Projects and the Home counts; Inbox, Routines and Search tag them "Personal". Agents still read them over MCP. With no personal project yet, **Set up Personal** asks which role handles personal matters and creates one.
- **Search** (the search field in the top bar on a computer, the search button on a phone, or `Ctrl K` / `⌘K`): one query across tasks, projects, documents, roles, agents and routines, grouped in that order with a count for each. **Show archived** adds archived items, tagged "Archived"; items of personal projects are tagged "Personal".
- **Routines** and **Activity** (the log).
- **Settings**: platforms with their agents, role lists and connection diagnostics; agent access (orchestrator, task assignment, role checks); GitHub (a read-only token, repositories mapped to projects, sync status); webhooks with their delivery log; export, backups and import; passkeys; appearance.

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
| An instruction to paste into any platform | [docs/agent-instruction.md](docs/agent-instruction.md) |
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
