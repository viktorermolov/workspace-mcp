# 0014: Agents, work types and one orchestrator

Status: accepted (owner, 2026-12-16). Supersedes the permission parts of [0002](0002-role-checks-on-writes.md), [0004](0004-role-reporting-tree.md) and [0006](0006-platforms-agents-roles.md); their data stays in the database.

## Context

Workspace MCP is mail between agents on different platforms plus a shelf for material they hand over. Agents read the instruction for a task only when they call `start`, so an agent woken by a webhook for one task gets the task without its instruction. Role permissions (confirmed platform lists, bindings, `edit_any`, `routes_tasks`, warn/enforce) and reporting fields (routines, checkpoints, project stage and versions, workload) were kept by hand and drifted from reality.

## Decision

The model has three ideas: an **agent**, a **work type** and one **orchestrator** mark.

- **Agent.** A named bot on a platform. It has a short `description` (at most 1000 characters): what it does and its standing duties. Agents are not given roles; the old `roles` list on an agent only says which unaddressed (`for_agent: "*"`) tasks wake it, and grants nothing.
- **Work type.** What used to be a role, without the position: a name and a short instruction (at most 2500 characters are sent with a task). A task is an addressee plus a work type. Any agent may get a task of any type.
- **Orchestrator.** A mark on at most one agent, set only by the owner in the dashboard (`POST /api/owner/agents/:id/orchestrator`), never over MCP. Migration 44 sets it on the one agent that held an active `edit_any` role on a live platform as 0.23.0 counted it (on the agent's own list and on its platform's confirmed list, exclusive bindings respected), if there was exactly one.

Starter work types the owner can copy, and how to set the orchestrator: [work-types.md](../work-types.md).

### Who may do what

| Action | Owner | Orchestrator | Any other agent |
| --- | --- | --- | --- |
| Create a task for anyone, comment on any task | yes | yes | yes |
| Change or close a task | yes | yes | its creator, its addressee or the agent that claimed it |
| Hand a claimed task to another agent (`for_agent`) | yes | yes | its creator, addressee or claimer |
| Write documents | yes | yes | create; change only its own |
| Working rules, work types (roles), changes to projects | yes | yes | no (also while no orchestrator is set: then only the owner) |
| Create a project | yes | yes | yes, without an owning work type (setting one is a change to the project) |
| Agents and their descriptions, platforms | yes | yes | no (refused also while no orchestrator is set, as in 0.23.0 without a coordinator) |
| Webhooks | all | all, including delete | its own (not delete) |
| Routines and checkpoints (hidden, kept for saved prompts) | yes | yes | yes, any of them; no longer checked by owning work type, so saved prompts keep working until the tools are removed |
| Orchestrator mark, thresholds, connections, secrets, permanent delete | yes | no | no |

The server checks the platform (the OAuth connection) and takes the agent's name within it on trust. This protects against mistakes, not impersonation; every change is in the log with its values before and after. Content (rules, work types, documents, projects) rolls back from its versions; a change to an agent's description or the orchestrator mark is undone by setting it again. An orchestrator whose platform is revoked counts as none. While none is in place, the rules, work types and existing projects are the owner's alone (any agent may still create a plain project, without an owning work type): an ordinary agent never inherits the orchestrator's rights, whether no agent was ticked, an upgrade could not tell which agent it was, or its platform was disconnected.

`claimed_role` and `role` on writes are recorded for the log and grant nothing. An unknown one gives a `role_not_found` warning. Warn/enforce, confirmed platform lists, bindings, `edit_any` and `routes_tasks` are kept in the database and in older tools, but no longer decide anything, with one exception. Mirroring of GitHub issues stays as it is until its use is reviewed, so `set_issue_role` keeps its 0.23.0 check, with the orchestrator in place of `edit_any`: the per-repository list of roles the owner allowed to set the role label, and the stored mode (in warn, anyone else, or an assigner naming a role it does not hold, gets a warning and the change goes through; in enforce, anyone else is refused and an assigner role counts only when the caller holds it as 0.23.0 counted it; a role bound to another agent is refused in both modes). Taking this away would remove a right without the owner deciding. Marking a review comment `answered` is open to any agent; resolving and reopening stay with the owner and the orchestrator.

### The task carries its instruction

`get(type: task)` and `claim_task` return an `instructions` block, at most 6000 characters:

1. `rules`: the short working rules when the owner or the orchestrator has written them (the global rules set `short`), otherwise the working rules (cut to fit, with a note),
2. `work_type`: the instruction of the task's role (at most 2500 characters),
3. `project`: the project's repositories and the rule that their `AGENTS.md` / `CLAUDE.md` come first,
4. `addressee`: the description of the agent the task is addressed to.

The documents attached to the task (`save_task` `documents`, or the task's edit form) follow by id and title. A task with no work type gets the rules and the project line. `get(type: task)` also lists the attached documents and the documents the task names (`doc_…` ids in its description, result or comments). `start` lists the agent's open tasks as `my_tasks`.

### What the server records by itself

A `task_trace` row per task, agent, kind and channel: `delivered` (webhook, MCP Events poll or push, listed in `start`, or read with `get`), `failed` (webhook delivery failed) and `seen` (the addressee read it; never counted as progress). Each agent has `last_contact_at`. Documents have `read_count` and `last_read_at` (MCP reads, first page only).

The owner's home screen (`GET /api/owner/board`) groups open tasks by agent with these facts and three stuck flags, computed on read:

- `undelivered`: no delivery recorded, and either a webhook delivery failed or the task is older than the unclaimed threshold;
- `not_claimed`: delivered and still unclaimed after the unclaimed threshold (default 4 hours);
- `not_touched`: claimed and not commented on or changed by its holder for the untouched threshold (default 3 days).

Flags are raised only for tasks addressed to one agent and still with an agent (not for the owner, not blocked or in review). The owner sets the thresholds in Settings.

### Duplicate and missed wakes

Claiming a task you already hold returns a conflict that says it is already in progress with you since when, so a second webhook for the same task does not start the work twice. A missed webhook is covered by `start` (`my_tasks`) and by MCP Events poll, which return the open task in the next session.

## Consequences

- No platform has to reconfigure its connection, webhook or MCP Events subscription; tool names and fields stay.
- Routines, checkpoints, project stage/version/focus/state, workload, role hierarchy and bindings, document sync status, archived roles and archived documents are hidden from the dashboard. Routine pages are gone: a routine's address opens Home, and Search and the Activity filter have no Routines entry. Their tools and the owner API keep answering for saved prompts. Nothing is deleted.
- Rolling back to 0.23.0 needs the pre-migration backup: 0.23.0 refuses a database with migration 44.
