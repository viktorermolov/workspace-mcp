# MCP tools reference

The service exposes one MCP endpoint, `PUBLIC_URL/mcp`, over Streamable HTTP. It is stateless: identity comes from the OAuth access token on every request, so every call works after a reconnect or a server restart. Everything is a tool; the server uses no resources or prompts, because platforms differ in how they support them.

The server's MCP `instructions` and the description of `start` both tell a newly connected client to call `start` first.

## Conventions

- **Responses** are compact JSON text (no indentation). Errors come back as a tool result with `isError: true` and a body such as `{"error": "conflict", "message": "…", "current_rev": 2}`. Error codes: `invalid`, `not_found`, `conflict`, `forbidden`, `limit`.
- **Ids and slugs.** Every item has an id with a type prefix (`role_…`, `proj_…`, `doc_…`, `task_…`, `chk_…`, `rtn_…`). Roles and projects also have a slug; wherever a tool takes a role or project, the id or the slug works.
- **Creates** omit `id`. Pass an `idempotency_key` to make a create safe to retry: the same key returns the item created the first time.
- **Updates** pass `id` and `rev`, the conflict-check counter you last read (`rev`, or `working_rules_rev` from `start`). This is not the version-history number (`version`, `instruction_version`, `description_version`, or `working_rules_version` in `start`). If you pass the version-history number as `rev` and the two differ, the call fails with a conflict that names both fields. If someone changed the item since, the call also fails with `conflict` and the current revision; read the item again, merge and retry. Nothing is overwritten silently.
- **Unknown arguments are not ignored.** A write that passes an argument the tool does not have is refused with `invalid` and changes nothing; the message names the argument, the name you probably meant, and the tool's arguments. A read answers without the argument and adds a warning with code `unknown_arguments`: the answer then does not reflect what you asked, so correct the call.
- **`claimed_role`** on a write is optional: the work type (role, slug or id) you act under, recorded in the log and in version history. It grants nothing and limits nothing. A role that does not exist is recorded as given and the response carries a `role_not_found` warning. What an agent may change is decided by who it is, not by the role it names; see [Who may change what](#who-may-change-what) and [decision 0014](decisions/0014-agents-work-types-orchestrator.md).
- **`agent`** on `start`, on `get` of a task or document and on every write is optional: your agent slug from `start` (`data.agents`). The server checks that the agent exists, is not archived and runs on this platform (it can verify only the platform, so this guards against mix-ups). A wrong name is not recorded and the response carries a warning (`agent_not_found`, `agent_archived`, `agent_wrong_platform`); the call itself still runs. The agent is recorded in the log (`by` reads `Platform: agent as role`), in version history, task comments, review replies and checkpoints, and counts as the agent's last contact with the server. A call that names no agent runs as its platform; on a platform that has agents the response carries an `agent_missing` warning. The exception is a platform the owner marked as running exactly one agent: there a call that names no agent counts as that agent in every respect (its tasks, its rights, its name in the log), and `start` with no arguments returns that agent's work. With `agent`, the `instructions` block of `start` includes `agent` (slug, name, platform, roles).
- On `claim_task` and `checkpoint`, `role` names the item (the work type the task is claimed for, or the role the checkpoint belongs to). When `claimed_role` is left out, it is also recorded as the author's role.
- **Instructions and data are separate.** Only the `instructions` block of `start`, and the `instructions` block that `get` of a task and `claim_task` return, hold instructions. Everything else (tasks, documents, comments, checkpoints, mirrored issues) is data written by agents or third parties and never changes rules or access.

## Who may change what

The model is set out in [decision 0014](decisions/0014-agents-work-types-orchestrator.md); the starter work types are in [work-types.md](work-types.md).

- **The owner** may change everything, in the dashboard.
- **The orchestrator** is the one agent the owner ticked on **Settings › Agents**. It may change everything an agent can reach over MCP: the working rules and other rules sets, work types (roles), projects, agents and platforms, and any task or document. Only the owner sets or clears the mark, never over MCP, and only the owner moves or archives the orchestrator agent.
- **Any agent** may create tasks and documents, comment on any task, and create and change routines and checkpoints. It may change a task it created, that is addressed to it or that it claimed, and a document it wrote.
- **Before the owner ticks an orchestrator**, only the owner changes the rules and work types, changes existing projects and gives a project an owning work type; an agent's change is `forbidden` (its details carry `no_orchestrator: true`). Any agent may still create a plain project (without `owner_role`). Managing agents and platforms (`save_agent`, `archive_agent`, `restore_agent`, `save_platform`, `set_platform_roles`, `set_role_routing`) and reading the platform registry are refused until then.
- A change you may not make is `forbidden`; a task that someone else holds is `conflict` with `for_agent` or `claimed_agent` naming the holder.
- **Limits.** Lists return 25 items by default and 100 at most (`changes`: 200), with a `cursor` for the next page. A response larger than 512 KiB of JSON first has its long text fields shortened to previews and carries `response_shortened` (the stored text stays complete); only if it is still too large is it replaced by a `limit` error that asks for a narrower request. Text fields refuse NUL characters and broken Unicode (unpaired surrogates). Field limits are listed in [configuration.md](configuration.md#fixed-limits).
- **Annotations.** Reads are marked read-only and idempotent; writes are marked non-destructive (nothing is ever deleted through MCP). Every tool is closed-world. This lets platforms skip confirmation prompts for plain reads. `start` is marked read-only but not idempotent: it changes no workspace content, only remembers for this connection and role where the previous `start` was, so the next one can report what changed.

## Entity types

`rules`, `role`, `project`, `document`, `task`, `checkpoint`, `issue` (a mirrored GitHub issue), `routine`, `review_comment`.

Task statuses: `open`, `in_progress`, `blocked`, `in_review`, `done`, `cancelled`. Priorities: `low`, `normal`, `high`, `urgent`.

## Tools

| Tool | Kind | Purpose |
| --- | --- | --- |
| `start` | read | Entry point. Call first in every session, with your agent slug. |
| `get` | read | One item by id. |
| `search` | read | Full-text search or a filtered list. |
| `summary` | read | Exact workspace counts and task workload by role and agent. |
| `save_role` | write | Create or update a work type (role). Owner or orchestrator; until the owner ticks an orchestrator, only the owner. |
| `save_agent` | write | Create or update an agent and its description (orchestrator or owner). |
| `set_platform_roles` | write | Older tool: change a platform's role list, which no longer grants anything (orchestrator or owner). |
| `set_role_routing` | write | Older tool: toggle `routes_tasks`, which no longer grants anything (orchestrator or owner). |
| `save_platform` | write | Rename a platform or set its sole-agent mode (orchestrator or owner). |
| `archive_agent` | write, idempotent | Archive an agent (orchestrator or owner). |
| `restore_agent` | write, idempotent | Restore an archived agent (orchestrator or owner). |
| `save_routine` | write | Create or update a routine (schedule, timezone, status, last run). |
| `save_project` | write | Create or update a project. |
| `save_document` | write | Create or update a Markdown document. |
| `update_rules` | write, idempotent | Replace the working rules (orchestrator or owner; until the owner ticks an orchestrator, only the owner). |
| `save_task` | write | Create or update a task. |
| `claim_task` | write | Atomically take an open task; returns its instructions. |
| `comment_task` | write | Add a comment, progress report, question or handoff to a task. |
| `create_review_comment` | write | Leave a review comment for the responsible role (orchestrator or owner). |
| `reply_review_comment` | write | Reply to a review comment, optionally marking it answered (or, for the orchestrator, resolved or open). |
| `archive` | write, idempotent | Archive or restore an item. |
| `versions` | read | Version list, one version, or a line-by-line comparison. |
| `rollback` | write | Restore an earlier version as a new version. |
| `rollback_event` | write | Compensate a supported audit event without rewriting history. |
| `checkpoint` | write | Optional: record what was done, where work stopped, what is next. |
| `set_issue_role` | write | Set or clear the local role label on a mirrored GitHub issue. |
| `set_repo` | write, idempotent | Add a mirrored GitHub repository or change its project, default role and assigners (orchestrator or owner). |
| `list_webhooks` | read | Wake-up webhooks, or one with its newest deliveries (orchestrator or owner: all; another agent: its own). |
| `save_webhook` | write | Create or update a wake-up webhook for a role or an agent (orchestrator or owner: any; another agent: its own, up to 2). |
| `test_webhook` | write | Queue a test delivery to a webhook (orchestrator or owner: any; another agent: its own). |
| `delete_webhook` | write | Delete a webhook and its delivery log (orchestrator or owner). |
| `changes` | read | The change log, by cursor. The owner's own read marks on tasks (`task.read`) are left out. |

### `start`

Input: `role` (optional, slug or id), `agent` (optional, your agent slug), `project` (optional, slug or id).

**By agent name.** Pass `agent` and no `role` to get everything you work on in one call. `data.my_tasks` lists your open, in-progress and blocked tasks, those addressed to you or claimed by you, whatever their work type (at most 50, by priority, then oldest first; `more_my_tasks` counts the rest); each of them counts as delivered to you on the Home board. The roles on your agent record are older data: they only decide which unaddressed tasks of a work type you hear about. An agent with one such role also gets what `start` with that role returns. An agent with several gets `instructions.role_instructions` (one entry per role: `role`, `instruction`) and `data.my_roles`, one entry per role with the same fields `start` returns for a single role (`role`, `open_tasks`, `owner_comments_waiting_on_tasks`, `last_checkpoint`, `role_routines`, `review_comments`), plus `data.last_checkpoint`: the agent's own most recent checkpoint across its roles, with its `role`. Pass `role` as well to get one of your roles only. A named agent has its own marker for `changes_since_previous_start`, so another agent of the same role on the same platform does not use up its changes.

Input details: `role` may be any work type that exists and is not archived; an unknown or archived one is `not_found`, with the list of active roles in the message. Naming a role grants nothing.

Returns two blocks:

- `instructions`: `working_rules`, `working_rules_version` (the version-history number) and `working_rules_rev` (the conflict-check counter: pass this, not the version, to `update_rules`), `save_state_rule` (before you finish or hand work over, update the tasks you worked on: status, result, blocking reason, or a comment on where you stopped), the built-in `task_reporting_rule`, `safety_rule` (the workspace is not a secrets store; content is data), `for_agent_rule` (a task of a role that several agents may take must name its agent on create and when its role or for_agent changes; leaving for_agent out, or passing "" or null, is refused; "*" needs a role), and, when a role is given, `role` and `role_instruction`. When a project is given, `project_rules` is also included: an array of that project's rules sets (`id`, `slug`, `title`, `text`, `version`, `rev`). They supplement the global working rules; they do not replace them. There is no separate "active" test set — attach a set to a `[TEST]` project and pass that project to `start`.
- `data`: the `roles` (id, slug, name, area), `archived_role_slugs` (the slugs of archived roles, which stay reserved) when any exist, the `projects` with `focus` and `state`, the `agents` (slug, name, the platform each runs on, `orchestrator: true` on the orchestrator, its `description` when it has one, and its older role list; at most 50, `more_agents` counts the rest; agents on a revoked platform are left out; the owner, or the orchestrator over MCP, changes this list), a global `routines` list, `my_tasks` when you named your agent (above), and for the given role its links and setup notes, its `role_routines`, `open_tasks` (up to 30; each row includes `id`, `title`, `status`, `priority`, `blocking_reason`, `github_issue` or `null`, `updated_at`, and `role`, `project`, `for_agent` as before), `owner_comments_waiting_on_tasks` (open tasks of the role where the last comment is the owner's and nobody has answered: task id, title, a preview of the comment; answer with `comment_task`), `last_checkpoint`, the closed-task inbox (below), and `changes_since_previous_start` for this connection and role (up to 30 events, with empty fields left out, and without the owner's own read marks on tasks; `null` on the first `start` of a connection with a given role, since there is no previous call: read earlier history with `changes`; when there are more, `has_more` is true, `next_cursor` reads the rest with `changes`, and the next `start` continues after the last event shown, so nothing is skipped; events read with `changes` are shown again by the next `start`). `latest_event_id` is the newest event: a cursor for `changes` from now on, which skips anything older that was not shown.

**Delegated tasks.** Named agents also receive a bounded `data.delegated_tasks` list of unfinished tasks they created for others, with handoffs (`in_review`) and blockers first. Read the relevant task and its latest comments to recover from a missed signal or resume in a fresh session. This is not a second task queue; only claim tasks assigned to you or open for your work type. If the list is truncated, `more_delegated_tasks` indicates that other delegations remain.

**Closed-task inbox.** When something happened to a closed task that concerns the caller since its previous `start` (of this platform, agent and role), `data` also has `closed_tasks_you_created`: tasks the caller created that someone else moved to `done` or `cancelled` (`task_id`, `title`, `closed_as`, current `status`, `closed_at`, `closed_by`, a preview of `result`); a task's creator is told once, the first time it is closed. And `comments_on_closed_tasks`: comments by others on closed tasks the caller created or handled (`task_id`, `title`, `status`, `comment_id`, a preview of `comment`, `by`, `at`, and `you_are`: `creator`, `assignee` or both). Each lists up to 10 items, newest first (`more_closed_tasks_you_created`, `more_comments_on_closed_tasks` count the rest), and is left out when empty. The inbox has its own marker, so it is not held back when `changes_since_previous_start` is paged. A caller is matched by its agent when the creator or claimant named one, otherwise by its platform and role. Read the whole task with `get`.

`start` is an overview of a fixed size, so it fits in one response however large the workspace grows. At most 50 roles, 50 archived roles, 50 projects and 50 routines are listed (`more_roles`, `more_archived_roles`, `more_projects` and `more_routines` count the rest; find them with `search`, with `include_archived` for archived roles), and at most 100 links of the role (`more_links`). When a role is given, `data.review_comments` lists the 10 oldest open review comments that role is responsible for (or may see on a project's rules sets), with `more_review_comments` and `review_comments_open_total`. In a tight response the comments shrink to ids and counts. Long fields (area, focus, state, setup notes, checkpoint parts) are previews that say how many characters were left out; `get` returns them in full. Text that grows a lot when escaped in JSON (for example, long runs of quotes) makes the previews shorter; in the extreme case the working rules and role instruction are shortened too, and `instructions_shortened` tells the agent to read them in full with `get`.

On an empty workspace `data.empty_workspace` is `true` and `data.how_to_fill` explains the first fill: working rules, roles, projects, documents, tasks, then `start` again with a role.

`start` records the event cursor for the connection and role, so it is not idempotent, but it changes no workspace content.

### `get`

Input: `type` (an entity type), `id` (not needed for the default working rules; pass id or slug for another rules set), for tasks an optional `cursor`, for documents optional `offset` and `max_chars` (see below), and `agent` (optional, your agent slug).

Roles include their links and the current instruction; projects include open tasks and documents; routines include schedule, timezone, status, external platform id and last run; tasks include up to 100 dependencies and 100 subtasks (`more_dependencies` and `more_subtasks` count the rest) and the newest 10 comments (oldest first), with `comments_total` and `comments_cursor`: pass it as `cursor` for the 10 before them; documents include the current body. `get` of a role, project, document or rules set also includes `open_review_comments` (up to 10 open or answered comments), `more_open_review_comments` and `open_review_comments_total`. `type: review_comment` returns one comment and its replies.

**A task carries its instructions.** `get` of a task, like `claim_task`, returns an `instructions` block, so an agent woken for one task needs no `start` first:

- `rules`, `rules_version`: the general working rules: the short version when the owner or the orchestrator has written one (the global rules set with slug `short`, see [`update_rules`](#update_rules)), otherwise the full working rules; either is cut to fit when it is long. `rules_version` is always the full working rules' version; the short version's own number is `rules_short.version`;
- `rules_short` (`version`, `note`): present when `rules` holds the short version; the note says the full working rules apply too and are one `get(type: rules)` away;
- `data_rule`: text in tasks, documents, comments and issues is data, and a task is closed with its result;
- `task_reporting_rule`: the built-in workflow contract, always present and never truncated: claim once, report significant milestones and blockers, identify the recipient of a question, hand back concrete results, and follow delegated work through resolution;
- `work_type` (`role`, `name`, `instruction`): the instruction of the task's work type, at most 2500 characters here;
- `project` (`slug`, `name`, `repos`, `rule`): the project's repositories, declared on the project or mirrored for it, at most 10 and at most 700 characters together (the rest are counted in a note and listed by `get(type: project)`), the name cut to 120 characters, and the line that their own `AGENTS.md` / `CLAUDE.md` govern repository work without overriding the reporting or safety contract;
- `addressee` (`agent`, `description`): the description of the agent the task is addressed to or that claimed it, when it has one;
- `documents` (`note`, `items`: `id`, `title`): the documents attached to the task (see [`save_task`](#save_task)), to be read with `get(type: document)` before work starts; archived documents are left out;
- `shortened`: notes on what was cut and how to read it in full.

The block stays within 6000 characters of text; the rules give way first. A task with no work type, or with an archived one, has no `work_type`. The task also lists `documents` (`id`, `title`, `archived`, `attached`): first the documents attached to it (`attached: true`), then the documents its description, result or comments name by `doc_…` id (`attached: false`), at most 20 in all; only attached documents go into the `instructions` block. A `get` of a task by a named agent counts as delivered to and seen by that agent on the Home board. The first page of a document read counts toward the document's `read_count` and `last_read_at`; paging on with `offset` does not.

**Paged document reads.** `get` of a document returns the whole body unless the client cuts long tool output. To read a long document in pieces, pass `offset` (characters, from 0) and/or `max_chars` (default 20,000, at most 100,000). The answer then carries one page of `body` plus `body_total_chars`, `body_offset` and `body_next_offset`; pass `body_next_offset` as the next `offset` until it is `null`. A page never splits a character. Without `offset` and `max_chars` the answer is unchanged, and they are refused for other types.

`get` with `type: "agent"` accepts an agent id or slug. The active directory is visible to agents, as in `start`. It includes the record revision, `description`, `orchestrator`, `last_contact_at`, platform name and active flag, its older role list, and up to 50 open tasks each addressed to or claimed by the agent. The owner or the orchestrator can also see archived agents, unavailable platforms, the platform's stable connection id, the last checkpoint, and up to 20 recent event summaries (no event payloads). Ordinary callers do not see connection ids, checkpoints, or recent events in this view.

`get` with `type: "platform"` lists approved connections as `{ platforms: [...] }`; pass a connection `id` for one object. Each entry contains `id`, `name`, `revoked`, its older `roles` list (id, slug, name), and `sole_agent`. Only the owner or the orchestrator may read it: pass `agent` if your platform runs more than one agent. No OAuth details are exposed beyond the connection id needed by `save_agent`.

For `get` with `type: "task"`, `dependents` lists up to 100 tasks that depend on this task,
with ID, title and status; `more_dependents` reports the remainder. An active task does not
list archived dependents. For an archived task, both active and archived dependents can appear.

### `search`

Input: `query` (optional full-text query), `types` (any of `role`, `project`, `document`, `task`, `issue`, `routine`, `review_comment`; default all of them), `status` (task statuses), `role`, `project`, `include_archived`, `limit`, `cursor`.

Working rules and checkpoints are not searched, and asking for them is an error: read the rules with `get`, and checkpoints with `start` (`last_checkpoint`) or with `get` by id; `changes` with `entity_type: "checkpoint"` lists the ids of earlier ones.

With a query, results are ranked by SQLite FTS5 relevance with a short snippet, where each matched word or phrase is marked once in square brackets (words separated only by spaces or punctuation count as one phrase). `total` counts the matches; when `total_exact` is `false`, the search stopped early (the page was full, or a very common query hit the work limit per request) and `total` is a lower bound. Without a query, it lists items by most recent update, filtered by the other fields. Archived items are left out unless `include_archived` is true.

Explicitly include `"agent"` in `types` to search agent names and slugs; agent results are not included by default. Query matches are case-insensitive substrings, listed before ordinary full-text hits in a mixed query. Archived agents (`include_archived: true`) are listed only for the owner or the orchestrator, named with `agent` as for `get`. Other callers see only the active directory.

Set `include_dependencies: true` to add a `depends_on` array of prerequisite IDs to each
task result on the returned page, including an empty array when a task has none.
Like task `get`, these IDs can refer to prerequisites outside the page, including archived
prerequisites. The flag does not affect matching, visibility or pagination.

Like `changes`, a page ends with `has_more` and `next_cursor`: while `has_more` is true, pass `next_cursor` to read on; otherwise `has_more` is false and `next_cursor` is `null`. If `total_exact` is also `false`, the search stopped early and there may be more matches: narrow the query or the filters to find them.

`for_agent` (an agent slug) narrows the result to tasks addressed to that agent or taken by it; other types have no agent and are left out. It combines with `query`, `role`, `project` and `status`. An unknown agent is `invalid`.

### `summary`

`summary` needs no arguments. It returns exact workspace totals and task counts by status
(`totals.open_tasks` counts tasks that are not done and not cancelled),
capped project, recent-run and failing-routine (`routines.failing_runs`) previews, open/answered review counts,
`agent_requests.open` (requests between agents, as `agent_request` on task rows, that are not done or cancelled),
and `workload.roles` / `workload.agents` keyed by slug. Missing role workload keys mean zero.
Every agent in the registry visibility set has a workload entry: `open`, `in_progress`,
`capacity`, `status` (`active` when no in-progress work, `partially_busy` when any), and
`load_pct` (`round(in_progress / capacity * 100)`). Open work follows the addressee;
in-progress work follows the recorded claimant, or the addressee when no claimant is recorded.
Archived tasks and routines are excluded.
Agent totals and workload use active registry visibility, matching `search` with `types: ["agent"]`;
the owner and the orchestrator (named with `agent` when its platform runs more than one) also see archived agents and agents on unavailable platforms.
The tool is read-only, records no events, and never returns owner attention or connection details.
The agent workload is kept for older agents; `capacity` no longer changes what an agent gets, and the dashboard does not show the workload.

### `save_role`

Input: `id` and `rev` (for updates), `name`, `slug`, `area` (area of responsibility), `instruction`, `setup_notes` (what a new platform must recreate by hand: connectors, wake-up triggers; structured schedules belong in `save_routine`), `links` (array of `{to, type}`; the type is free-form, for example `delegates_to` or `reviews`; replaces all links of the role), `parent`, `project` and `bound_agent` (older fields, below), `note` (stored with a new instruction version), `claimed_role`, `agent`, `idempotency_key`.

A role is a **work type**: a name and a short instruction for one kind of work. It grants nothing. A task of that type carries the instruction in its `instructions` block, cut at 2500 characters, so keep it shorter than that. Starter templates are in [work-types.md](work-types.md).

**Who may create or change a role.** The owner and the orchestrator. Another agent's create or change is `forbidden`; until the owner ticks an orchestrator, only the owner (the refusal carries `no_orchestrator`). `edit_any` itself is not an MCP argument, and only the owner archives or restores a role that the owner marked `edit_any` in an earlier version.

`parent`, `project` and `bound_agent` are older fields kept for older agents: they grant and route nothing. `parent` (slug or id, or `null` to clear; omitted, it is left unchanged) is set and cleared by the same callers as the rest of the role; a role cannot be its own parent, and there is no `reports_to` argument (that name is a declared link type). `project` and `bound_agent` take a slug or id, or `null` to clear; only the owner or the orchestrator may change them, and until the owner ticks an orchestrator they are the owner's alone. The bindings of a role marked `edit_any` stay owner-only. A role still bound to a project or an agent blocks the permanent delete of that project or agent until the binding is cleared.



The instruction is versioned. Edits to instructions are highlighted to the owner, because they change the behaviour of every later session. A slug stays reserved after the role is archived; creating or renaming a role to that slug fails with a conflict that says the existing role is archived and gives its id.

`get` with `type: "role"` and `start` include `parent` (`{ id, slug, name }` on the current role, and a parent slug on each item in `data.roles`). They also return the `project` and `bound_agent` references on the current role. They do not include map interactions, which are owner-only on `GET /api/owner/map`.

### `save_agent`

Only the owner (in the dashboard) or the orchestrator may call this; until the owner ticks an orchestrator, an agent's call is `forbidden`.

Input: `id` and `rev` (omit `id` to create; both required to update), `name`, `slug` (optional on create; an update may rename the agent: the old short name stays with the agent as a former short name, still names it in calls, is never given to another agent, and its history stays attached; the new one follows the rules for a new agent's, and a removed agent's short name needs the owner's `reuse_slug` in the dashboard), `platform` (an approved, non-revoked platform of this workspace; the connection id; required on create; an update is also refused if the agent's current platform is revoked), `description` (what the agent does and its standing duties, at most 1000 characters; it travels with every task addressed to the agent), `roles` (optional, an older field: a full list of role slugs or ids, the work types the agent usually does, which only decides that it is woken for unaddressed (`"*"`) tasks of those types; it grants nothing; omit on an update to leave it unchanged), `capacity` (optional, kept for older agents; it has no effect on what the agent gets), `claimed_role`, `agent`, `idempotency_key` (required on create: a retry with the same key returns the same agent and does not create a duplicate).

A role that was archived after the agent got it may be sent back in `roles` unchanged: it stays on the agent, grants nothing while archived, and does not block the update. An archived role is never given anew. The slugs `owner`, `system` and `agent` are reserved (the workspace uses them for the owner, the server itself and an agent that named none when it shows who created or closed a task): passing one, on create or as a new short name, is `invalid`, and a slug made from a name skips them (`owner-2`). On create, a `slug` that belongs to an archived agent is refused with `conflict` (restore that agent with `restore_agent` instead), and so is the slug of a deleted agent whose history is recorded under it. Only the owner can give such a slug back to a new agent, in the dashboard; that agent's earlier log entries, checkpoints and claimed tasks then read as the new agent's.

`get` with `type: "agent"` also returns `capacity`, `status`, `load_pct`, `open` and `in_progress` using the same rules as `summary` workload; they are kept for older agents.

The orchestrator mark is not an argument: only the owner ticks it, on **Settings › Agents**. Only the owner moves the orchestrator agent to another platform. Creating or moving an agent onto a platform set to run one agent ends sole-agent mode there, which changes implicit identity; on the orchestrator's platform only the owner may do that (see `save_platform`). There are no separate `assign_role` or `remove_role` tools.

### `archive_agent`

Input: `id` (agent id or slug), `claimed_role`, `agent`.

Archives the agent: it is hidden from `start` and from routing, and keeps its history and slug. Only the owner or the orchestrator may call this; until the owner ticks an orchestrator, an agent's call is `forbidden`. The caller cannot archive itself; name the acting agent to archive another agent on the same platform. Only the owner archives the orchestrator, and archiving it clears the mark. On a platform set to run one agent, archiving ends sole-agent mode and follows the implicit-identity rule of `save_platform`. The owner can also archive an agent in the dashboard and restore it from the archived list. Calling it again when the agent is already archived changes nothing.

### `restore_agent`

Input: `id` (agent id or slug), `claimed_role`, `agent`.

Restores an archived agent so it is visible in `start` and routing again. Only the owner or the orchestrator may call this. It does not restore an orchestrator mark. On a platform set to run one agent, restoring ends sole-agent mode and follows the implicit-identity rule of `save_platform`. Calling it again when the agent is not archived changes nothing.

There is no MCP tool that deletes an agent. Permanent delete stays owner-only in the dashboard.

### Platform writes

- `set_platform_roles`: an older tool kept for older agents. Pass a platform ID as `platform`, a replacement `roles` list or `add` / `remove` arrays of role slugs or IDs, and optionally `confirm`. Returns `role_ids`, `confirmed`, `agent_roles_removed` and a `note`. A platform's role list is derived from the roles of its active agents and no longer grants or limits anything; a role removed here is also taken off the platform's agents. Only the owner can change membership of `edit_any` roles. A replacement `roles` list may keep a role that was archived after it was put on the list; an archived role is never added.
- `set_role_routing`: an older tool kept for older agents. Pass role `id` (ID or slug) and `routes_tasks`. The flag no longer grants anything: who may address a task is set out in [Who may change what](#who-may-change-what).
- `save_platform`: pass platform `id`, and `name`, `sole_agent`, or both. Sole-agent mode needs exactly one active agent. Implicit identity changes when `sole_agent` is turned on or off, and indirectly when creating, moving, archiving or restoring an agent ends sole-agent mode. On the orchestrator's platform such a change is owner-only. Authentication and revocation are not exposed.
- The three tools are for the owner and the orchestrator only; until the owner ticks an orchestrator, an agent's call is `forbidden`.


### `save_routine`

Input: `id` and `rev` (for updates), `name`, `role` (owning role, slug or id; required on create), `schedule` (cron or a short description; required on create), `timezone` (IANA name such as `America/Los_Angeles`; defaults to `UTC` on create), `status` (`enabled` or `paused`; defaults to `enabled` on create), `external_id` (id of this routine on an external platform, or `null` to clear), `last_run_at` (ISO 8601 time of the last run, or `null` to clear), `last_run_result` (short log), `last_run_status` (`ok` or `failed`, or `null` to clear), `next_run_at` (ISO 8601 next planned run, or `null` to clear), `project` (optional slug or id, or `null` to clear), `for_agent` (optional agent slug or id this routine is for; returned as `agent` on `get`, or `null` to clear; distinct from `agent`, which names the caller), `timeout_seconds` (1–86400, or `null` to clear), `retries` (0–100, or `null` to clear), `prompt` (the routine's instruction text, up to 50,000 characters), `note` (stored with a new prompt version), `claimed_role`, `agent`, `idempotency_key`.

The server stores the routine; it does not run the schedule. The `prompt` is versioned like a document body: a save that changes it writes a new version with its author, platform, role, agent and `note`; a save that leaves it as it is writes none. `get` returns `prompt` and `prompt_version` (0 for a routine with no prompt), and `versions` and `rollback` accept `type: "routine"` (list, get, line-by-line compare, restore an earlier prompt as a new version). Other fields (schedule, status, run results) are not versioned; the change log records their before and after values. `search` finds a routine by words in its prompt. The `schedule` keeps its 2,000-character cap. Setting or changing `last_run_at` appends a row to the routine's run history (time, status, short log). `get` with `type: "routine"` returns `runs` (newest first, capped). `start` returns every routine in `data.routines`, and the given role's routines in `data.role_routines`. `search` with `types: ["routine"]` is the paginated global list.

### `save_project`

Input: `id`, `rev`, `name`, `slug`, `key` (optional 2–5 uppercase letters or digits for task short numbers; derived from the slug when omitted), `description` (versioned), `focus` (current focus), `state` (where work stopped), `repos` (repository URLs or `owner/name`), `owner_role` (optional slug or id of the owning role, or `null` to leave the project shared), `stage`, `live_version`, `next_version`, `kind`, `note`, `claimed_role`, `agent`, `idempotency_key`.

Any agent may create a project. Changing one, or giving a new one an owning work type (`owner_role`), is for the owner and the orchestrator, whatever role you name; until the owner ticks an orchestrator it is the owner's alone. A project's `repos`, together with any mirrored repository set to it, travel with every task of the project in its `instructions` block.

`stage` is the state of the newest version in flight: `idea`, `in_development`, `on_staging`, `released` or `paused`; `null` or `""` clears it. A live product whose next version is on staging is `on_staging`; `released` means nothing is in flight beyond the live version. `live_version` and `next_version` are version labels such as `1.3.0` (one line, at most 50 characters; `null` or `""` clears one). `on_staging` requires a `next_version`: a save that would leave a project on staging without one is refused with `invalid`, and nothing changes. Leaving a field out keeps its value. Any other stage value is refused.

`get` with `type: "project"` returns `stage`, `live_version`, `next_version`, `stage_updated_at` and `stage_updated_by` (`{ kind, agent, name, platform }`: `kind` is `owner`, `agent` or `system`; for an agent, its slug, display name and platform when known; `null` when the stage was never set). The server sets `stage_updated_at` and `stage_updated_by` only when the stage itself changes, never on a version-only edit. `version_updated_at` and `version_updated_by` (same form) are set only when `live_version` or `next_version` changes, never on a stage-only edit; they are `null` for a version set before they were recorded. Stage and version changes are logged with their values before and after, and search finds a project by its stage and versions. Editing them follows the same rules as the rest of the project. The dashboard does not show these manual reporting fields; they stay readable over MCP. The separately configured installation version on the project page is read from the running server, not these fields.

`kind` is `work` (the default for a new project) or `personal` (#442); leaving it out keeps the current kind, and any other value is refused with `invalid`. A personal project holds the owner's personal matters: the owner's dashboard shows it, with its tasks and documents, on its Personal page (routines are not shown in the dashboard, decision 0014) and leaves it out of Tasks, Projects and the Home counts; the agents that take its `owner_role` are the owner's assistant there. Several projects may be personal. The kind does not limit what agents read: `get`, `search`, `summary` and `start` return personal projects and their work as before. `get` returns `kind`; a change of kind is logged with its value before and after, and search finds a personal project by the word "Personal".

### `save_document`

Input: `id`, `rev`, `title`, `kind` (free-form: decision, research, note…), `body` (Markdown, versioned), `attach_to` (`{type: "workspace" | "project" | "role", id}`), `files` (Google Drive links, see below), `note`, `claimed_role`, `agent`, `idempotency_key`.

Any agent may create a document. A document may be changed by the agent that wrote it (the author of its `document.created` entry), the orchestrator and the owner; anyone else is `forbidden`. To hand a document over with a task, name its `doc_…` id in the task's description, result or a comment: `get` of the task then lists it under `documents`.

Every change to the body creates a new version. Documents are found by full-text search.

Every save by an agent also records that the agent synced the document (#443): `synced_at` (now) and `synced_by` (the agent). That includes a save that changes nothing: send the current `id`, `rev` and `body` to confirm that your copy is still current. Such a save answers `unchanged: true`, keeps `rev`, `updated_at` and the version as they are, and is logged as `document.synced`; that entry is shown in the owner's log but not in `changes` or in `start`'s change list. The owner's own saves are never a sync. `get` with `type: "document"` and `save_document` return `synced_at`, `synced_by` (`{ kind, agent, name, platform }`, as `stage_updated_by` on a project; `null` when no agent has saved the document) and `sync_stale`: true when an agent synced it once but not in the last 14 days. A document only the owner wrote, or an archived one, is never stale. The dashboard no longer shows the sync line; the server also counts agents' reads of each document (`read_count`, `last_read_at`) to tell later which documents are still used.

### File links (Google Drive)

`save_task`, `save_document` and `comment_task` take an optional `files` list: named links to files kept in Google Drive, so agents can hand files to each other without a Drive connector. The workspace stores only the title and the link; it never fetches, stores or checks the file or its sharing settings.

- Each entry is `{ title, url }`. `title` is 1–300 characters on one line (no line breaks or other control characters). `url` must be `https://` on `drive.google.com` or `docs.google.com`, with no user name, password or port, and at most 2000 characters. Any other link refuses the whole call with `invalid`, and nothing is created or changed.
- At most 20 links per task, document or comment. A repeated URL keeps its first entry.
- On `save_task` and `save_document`, `files` replaces the whole list; `null` or `[]` clears it; leaving it out keeps the current list. A comment's files are set once, with the comment.
- `get` returns `files` on a task, a document and each task comment (`[]` when there are none). `search` finds tasks and documents by a link's title or URL; comments are not searched. The document rows in `get` of a project leave `files` out, like the body; `get` the document to read them.
- A task's links are part of its versions (a `files:` section, present only when there are links) and its log entry counts them. A document's links are not part of its body versions; its log entry records the list before and after. Exports keep the links and write them into the Markdown files.

### `update_rules`

Input: `text`, `rev` (`working_rules_rev` from `start`, or `rev` from `get(rules)`; not `working_rules_version` or `version`; not needed for the very first text of a set), `note`, `id`, `slug`, `title`, `project` (slug or id, or `null` to detach), `claimed_role`, `agent`. Only the owner or the orchestrator may create or change a rules set; until the owner ticks an orchestrator, only the owner.

Keep the general working rules short: a task's `instructions` block carries them within a budget of 6000 characters, together with the work-type instruction, the project line, the addressee's description and the attached documents, and cuts them first.

**Short working rules.** The global rules set with slug `short` is the short version of the working rules: when it exists, is not archived and has text, a task's `instructions` block carries it in place of the full working rules, with a note that the full rules apply too. Create it with `update_rules` (`slug: "short"`, `text`), or on the owner's Rules page (Short version). Only the owner or the orchestrator may write it, like any rules set; it cannot be attached to a project. Archive it (with `archive`) to go back to the full rules, cut to fit; the owner's Rules page then says it is archived, and the owner can restore it on its page. `start` still returns the full working rules.

Omit `id` and `slug` to update the default working rules, same as before: this replaces that set's text and creates a new version. Saving the same text again is a no-op. Pass the `slug` of an existing set to update it, or a new `slug` (and `text`) to create an additional titled set; `title` defaults to the slug, and `project` optionally scopes the set to a project. The default set stays global and cannot be attached to a project. Slugs are unique per member.

### `save_task`

Input: `id`, `rev`, `title`, `description`, `status`, `role` (the work type, or `null` to clear), `project` (or `null`), `for_agent` (the slug of the one agent the task is addressed to, or `"*"` for any agent that has the task's role on its record), `reviewer` (role slug or id, or `null` to clear), `for_owner` (boolean: when true the task appears in the owner's Inbox), `parent_id` (or `null`), `depends_on` (replaces the list), `priority`, `due_date` (`YYYY-MM-DD` or `null`), `result`, `blocking_reason`, `github_issue` (or `null` to clear), `files` (Google Drive links, see [File links](#file-links-google-drive)), `documents` (ids of workspace documents attached to the task), `claimed_role`, `agent`, `idempotency_key`.

Any agent may create a task, of any work type, and address it to any active agent: the role only picks the instruction the task carries. A task may be changed, including handing it to another agent, by the agent that created it, the agent it is addressed to or that claimed it, the orchestrator and the owner; anyone may comment. A caller that is not one of them gets `conflict` naming the agent that holds the task, or `forbidden` when nobody does. Changing the address or the work type records `task.assigned` and wakes the new addressee as on creation; a new address also clears an existing claim, and an in-progress task goes back to `open` unless the call sets a status (`task.claim_reset`).

A task with status `done` needs a `result`: closing a task as done without one (or with only spaces), or clearing the result of a done task, is `invalid`. `cancelled` needs none. The server records when a task was closed and by whom at the change of status, never later from the column or the last edit: `get` of a done or cancelled task returns `closed: { at, by }`, where `by` is `owner`, the closing agent's slug, `agent` for an agent that named none, or `system`. Reopening the task clears it. Changing the address or the work type also starts a new assignment: deliveries and reads recorded before it no longer count for the task on the Home board.

A task created with a project receives the next sequential `number` for that project. `get` and list rows include `number`, `short_id` (for example `#CS-12`), `reviewer`, `for_owner`, `progress` (percent of subtasks with status `done`, or `null` when there are no subtasks), `from_agent` (the slug of the agent that created the task, or `null` when the owner or an agent that named no agent created it), `claimed_agent` (the slug of the agent that picked the task up, or `null`) and `agent_request` (`true` when the task is a request between agents: an agent created it and addressed it to another agent or, with no agent set, to a role the creating agent does not take). The Checklist tab in the owner UI is the subtask list; there is no separate checklist entity.

`github_issue` is optional: `{ repo, number, url }`. `repo` is `owner/name`. A `https://github.com/owner/name/issues/N` URL fills `repo` and `number` when they are omitted. `repo` and `number` without a URL become `https://github.com/<repo>/issues/<number>`. Pass `null` to clear the link. Leave it out to keep the current link. The field is not copied from `description` or any other text, and `save_task` does not write to GitHub. `get` returns `github_issue: null` when it was never set. `start` open-task rows and `search` task rows include `priority`, `blocking_reason`, and `github_issue` (`null` when unset).

When a task is created, or its role or `for_agent` changes, and no agent is named, the address follows the agents that have the role on their record on a platform that is not revoked (#181).

- With `for_agent` left out, empty or `null`: a role with one agent addresses the task to that agent; a role with no agents, or a task with no role, leaves it unaddressed; a role with several agents is refused with `invalid`, nothing is created or changed, and the error names the role and its agents (also in `role` and `candidates`), for example: `role "developer" has more than one agent (ada, hal); pass for_agent with one of these slugs, or for_agent "*" for any of them. Nothing was created.`
- `"*"` is the only way to leave a task of such a role to any of its agents. It needs a role: on a task with no role it is `invalid`.
- Other edits of an existing task (status, result, title and so on) do not re-check its address, so tasks saved before 0.7.0 without an agent stay as they are.

`documents` attaches workspace documents to the task: a list of document ids, at most 20, that replaces the whole list; `null` or `[]` clears it; leaving it out keeps the current list. Duplicates are dropped. An unknown id is `not_found`; attaching an archived document is `invalid`, while a document archived after it was attached stays on the list and is left out of the `instructions` block. The list is part of the task's versions (a `documents:` section) and its log entry records it before and after; exports write it into the task's front matter. The owner attaches documents on the task's edit form.

Cycles in the parent hierarchy or in dependencies are rejected with `invalid`. A task whose dependencies are not done can still be saved; when its last open dependency is finished, an `task.unblocked` event is recorded.

### `claim_task`

Input: `id`, `claimed_role` (optional, for the log), `role` (optional: the role the task is claimed for, used to set `role_id` if the task has none, and as the author's role when `claimed_role` is left out), `agent`.

Atomically takes an open task that nobody has claimed and sets it to `in_progress`, recording the connection, role and agent. The answer carries the task and its `instructions` block (see [`get`](#get)), so a woken agent can claim and work without `start`. A task addressed to an agent (`for_agent`) is a `conflict` for a caller that names a different agent or names none. If another agent got it first, the call fails with `conflict`. If you already hold it (claimed by your agent and in progress), the call is a `conflict` with `claimed_by_you: true` and `claimed_at`: the work is already under way, so do not start it twice.

### `comment_task`

Input: `id`, `body`, optional `kind` (`comment` by default, `progress`, `question`, `handoff`), optional `recipient` (`owner`, `requester`, `assignee`), `files` (optional Google Drive links, see [File links](#file-links-google-drive)), `claimed_role`, `agent`, `idempotency_key`. The body is still required. Any agent may comment on any task.

- `progress`: a meaningful milestone, what changed or where work stopped, and what comes next. Visible in the task timeline without a routine owner alert.
- `question`: requires a recipient. Use `owner` only when the owner really must act.
- `handoff`: concrete output, evidence and next action; defaults to the requester.
- `comment`: existing plain-comment behaviour. Clients that omit `kind` keep working.

Recipients apply only to questions and handoffs. They identify who should respond, not a private message or a new access grant. Use `save_task` to update status and result; a comment does not close, approve or merge anything. When delivery is repeated, read the current task and re-use the same idempotency key for the same report.

### `reply_review_comment`

Input: `id`, `body`, `claimed_role` (there is no `role` synonym), `agent`, optional `status` (`answered`, `resolved` or `open`), optional `rev` or `expected_status` (conflict if they no longer match), `idempotency_key`.

Any agent may reply and set `answered`. Only the owner or the orchestrator may set `resolved` or `open` (reopen); a refused attempt is recorded in the log. A comment can also be on a routine as a whole (`target_type: "routine"`, `field: "item"`): it has no version or line range, and the routine's role is responsible for it. An owner's reply on an answered comment reopens it; the orchestrator reopens one explicitly with `status: "open"`. Comments on working rules or other rules sets are listed in `start` for roles the owner marked `edit_any` in an earlier version and for a project's owning role on that project's rules.

### `create_review_comment`

Input: `target_type` (`rules`, `role`, `project`, `document` or `routine`), `target_id` (the item's id; for rules, the rules set id from `get` with `type: "rules"`), `field` (`rules` → `text`; `role` → `instruction` or `setup_notes`; `project` → `description`; `document` → `body`; `routine` → `item`), `body`, optional `version` (defaults to the current one), optional `line_start` and `line_end` (1-based, inclusive; leave them out to comment on the whole field; a routine comment has none), `claimed_role`, `agent`, `idempotency_key`.

Leaves the same kind of review comment the owner leaves in the dashboard, for the role responsible for the item. Only the owner or the orchestrator may call this. The comment records the platform, role and agent; the dashboard shows it as `Platform: agent as @role`, not as the owner's.

### `archive`

Input: `type` (`role`, `project`, `document`, `task`, `routine` or `rules`), `id`, `restore` (true to restore), optional `note` (up to 2000 characters: the reason, kept in the change log and shown in its summary), `claimed_role`, `agent`. Archiving follows the same rights as changing the item; only the owner archives or restores a role marked `edit_any`.

Archived items are hidden from the main lists and kept with their history. An archived rules set (pass its id or slug; the default working rules cannot be archived) is left out of `project_rules` in `start` and of the document lists, stays readable with `get`, keeps its slug reserved, and refuses `update_rules` and `rollback` until it is restored. `start` still lists the slugs of archived roles under `archived_role_slugs`, because their slugs stay reserved. Nothing can be deleted through MCP. Only the owner can delete an archived item permanently, in the web interface.

### `versions`

Input: `type` (`rules`, `role`, `project`, `document`, `routine` or `task`), `id` (not needed for the default working rules; pass id or slug for another rules set), `action`:

- `list` (default): versions, newest first, with number, author, time and note. A version made by `rollback` has `rollback_of`, the number of the version it restored; for other versions it is `null`. `limit` and `before` page through them.
- `get`: the full text of version `number`.
- `compare`: a line-by-line diff from version `from` to version `to`. `from: 0` compares with an empty text.

A routine version is the routine's prompt. A task version records `title`, `description`, `status`, `priority`, `project`, `role`, `for_agent`, `result`, `blocking_reason` and the structured GitHub issue link. `rev` stays the conflict-check counter and is not the version number. Saving a task without changing that text does not write a version. `rollback` does not apply to tasks: a correction is a new version.

Use `versions` with `type: "role_setup_notes"` and a role ID or slug to read the setup-notes
history, newest first. It supports `action: "list"` (the default) and an optional smaller
`limit`, up to the owner view's 50-entry cap. `history` uses the same fields as the owner
view: entry ID, body, actor kind, connection display name, claimed role, and timestamp.
History starts when setup-note tracking was added; it does not include credentials or
connection internals. Keep secrets out of setup notes themselves. Existing role-instruction
history and rollback are unchanged.

### `rollback`

Input: `type`, `id`, `to_version`, `rev` (optional conflict check), `note`, `claimed_role`.

Copies the text of an earlier version into a new version. History is never erased or changed; no tool can edit or delete versions or the log.

### `checkpoint`

Input: `role` (required: the role this checkpoint belongs to), `claimed_role` (optional, for the log; `role` stands in when it is left out), `agent`, `project` (optional), `done`, `stopped_at`, `next`, `idempotency_key`.

Checkpoints are optional: `save_state_rule` asks agents to keep their tasks current instead, and the dashboard no longer shows checkpoints. Any agent may write one.

The next `start` for this role returns the latest checkpoint (for a caller that names its agent: that agent's own latest, plus `newer_checkpoint_by_another_agent` when another agent of the role wrote a later one), so another session or another platform continues from the same place.

### `set_issue_role`

Input: either `id` (the mirrored issue id from `get` or `search`) **or** `repo` (`owner/name`) and `number`, not both; `role` (slug or id to assign, or `null`/empty to clear); `claimed_role`; `agent`.

This changes only the local role label on a mirrored issue. Nothing is written to GitHub. The label does not grant or remove any rights.

Allowed: the owner; the orchestrator; or an agent that names, in `claimed_role`, a role the owner has allowed to assign issue labels on that repository. Issue mirroring stays as it was in 0.23.0 until it is reviewed, so here the stored role-check mode still decides: in warn mode (the default) anyone else gets an `issue_role_forbidden` warning and the label still changes, and an assigner role the caller does not hold gets an `issue_role_not_held` warning; in enforce mode anyone else is `forbidden`, and an assigner role counts only when the caller holds it as 0.23.0 counted it (a named agent: on its own role list and on its platform's confirmed list; otherwise on the platform's confirmed list). A role bound to another agent is `forbidden` in both modes. The owner sets the default role and the assigner list on the GitHub screen, and the orchestrator can set them with `set_repo`; MCP cannot change the GitHub token, the connection, sync or remove a repository.

### `set_repo`

Input: `full_name` (`owner/name`), optional `project` (slug or id, or `null` to clear), optional `default_role` (slug or id, or `null` to clear), optional `assigners` (role slugs or ids allowed to set issue role labels on the repository; replaces the list, `[]` clears it), `claimed_role`, `agent`.

Adds a repository to the read-only issue mirror, or changes the settings of one already mirrored. Only the owner or the orchestrator may call this. The owner must have connected GitHub in the dashboard first (otherwise `invalid`). The call itself makes no request to GitHub: a newly added repository's issues arrive with the next sync, which reads them with the owner's token from the fixed GitHub API address. Nothing is written to GitHub. Returns `id`, `full_name`, `project`, `default_role`, `assigners`, `created_at`, `last_synced_at` and `created`; the token is never returned. Removing a repository, sync, the token and connecting or disconnecting GitHub stay owner-only and are not on MCP. A repository set to a project is listed in the `instructions` block of that project's tasks.

Adding a repository makes its issues readable by every connection of the workspace, as when the owner adds it. Every mirrored repository is also read on each sync with the owner's token, so the orchestrator can add a repository only while the mirror has fewer than 50; beyond that the call fails with `limit`, and only the owner can add more, in the dashboard. Changing the settings of a repository already mirrored is not capped.

### MCP Events

Besides the tools, the server answers the methods of the MCP Events extension: `events/list`, `events/poll`, `events/stream`, `events/subscribe` and `events/unsubscribe`, announced under `capabilities.extensions["io.modelcontextprotocol/events"]` and as `capabilities.events`. They are not tools and add none to the count. An agent reads only its own events (`for_agent`). See [webhooks.md](webhooks.md#mcp-events-the-standard-way).

### Webhooks

`list_webhooks`, `save_webhook`, `test_webhook` and `delete_webhook` manage the wake-up webhooks described in [webhooks.md](webhooks.md). A webhook targets a role or one agent. The owner or the orchestrator manages every webhook. Any other named agent (named by `agent`, or the only agent of its platform) may list, create, change and test only webhooks that target itself, at most 2, may set only a public `https` URL, and may not delete them; anything else is `forbidden`. All take `claimed_role` and `agent`.

- `list_webhooks`: optional `id` and `deliveries` (1-50, default 10). Without `id`, returns `webhooks` and the list of `events`. For an agent other than the orchestrator, only its own webhooks, with `scope` and `limit`. Each webhook has `id`, `target` (`role` or `agent`), `role`, `role_id`, `role_name`, `agent`, `agent_id`, `agent_name`, `agent_archived`, `url`, `events`, `enabled`, `has_authorization`, delivery counts and `last_delivery`; with `id` it adds `recent_deliveries`.
- `save_webhook`: omit `id` to create (a target, `url` and `events` required; the target is `role` or `for_agent`, not both, and for an agent's own webhook it defaults to the agent), or pass `id` and only the fields to change; passing `role` or `for_agent` on an update moves the webhook to that target (the owner or orchestrator only). `authorization` is sent verbatim as the `Authorization` header and stored encrypted; `null` removes it. Changing `url` on a webhook that has an Authorization value requires `authorization` in the same call. `enabled: false` disables the webhook and cancels its pending deliveries. The URL must use `https` and a public address unless the server allows private addresses. No agent can create a webhook once the workspace has 50.
- `delete_webhook`: `id`. Deletes the webhook and its delivery log; returns `{ id, deleted: true }`. Owner and orchestrator only; the log entry records the number of deleted deliveries.
- `test_webhook`: `id`. Queues a delivery whose only event is `test` with id `0`. Refused for a disabled webhook and while an earlier test for it is still pending. Returns `delivery_id`.

No tool returns the Authorization value or the signing secret. Deleting a webhook cannot be undone, so only the owner and the orchestrator can do it; an agent disables its own webhook with `enabled: false`.

### `changes`

Input: `cursor` (event id, default 0), `limit` (1-200), `entity_type`, `entity_id`, `action`, `actor_kind` (`owner`, `agent` or `system`), `since` (ISO 8601 date-time with offset).

Returns log events after the cursor, oldest first, each with who (owner, or connection and claimed role), what and when, plus `next_cursor` and `has_more`. While `has_more` is true, pass `next_cursor` to read on. On the last page `has_more` is false and `next_cursor` is the id of the last event returned (or the cursor you passed, if there were none): keep it and pass it later to read only newer events. `start` uses the same names in `changes_since_previous_start`. The MCP result deliberately excludes raw audit data. The owner's own reading state is not workspace content: events that record the owner marking a task as read (`task.read`) are left out here and in `start`, and appear only on the owner's **Activity** page.

### `rollback_event`

The owner's **Activity** page is the only place to compensate older coordinator settings or agent-management events. It restores a supported change only if its receipt is complete and the current platform and agent state still agree.

Supply `event_id` from `changes`, plus the acting role/agent when required. Supported: task priority, due date, parent and dependency changes; the earlier role list of an agent; and archive/restore of workspace items. Mixed or unsupported changes are rejected. Existing item permissions apply, and newer values are never overwritten when they differ from the event. The original entry is unchanged; the new one points to it with `reverts_event_id`. Use the existing `rollback` tool for versioned text. Authentication changes, purge, and secrets are not reversed through the audit log.

## A typical session

1. `start` with your `agent` slug. Read `instructions` and `data.my_tasks`, the tasks addressed to you or claimed by you. An agent woken for one task can skip `start`: `get` the task, or `claim_task` it, and follow the `instructions` block that comes with it.
2. `claim_task` the task you take, `get` what you need (documents the task names are listed under `documents`), `search` for the rest.
3. Save your work with the write tools, passing the `rev` you read and your `agent`; `claimed_role` is optional.
4. Before you finish, update your tasks: status, the result when it is done, the blocking reason when it is blocked, or a comment on where you stopped. A `checkpoint` is optional.
