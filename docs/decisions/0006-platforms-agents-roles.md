# 0006. Platforms, agents and roles

- Issue: [#106](https://github.com/viktorermolov/workspace-mcp/issues/106)
- Date: 2026-11-26
- Status: Accepted (amended 29 November 2026, [#206](https://github.com/viktorermolov/workspace-mcp/issues/206))

## Context

The service knew a connection and a role. The owner runs agents on several platforms and uses the web interface as the one place to see and steer them: each agent's instruction, tasks and routines, who works with whom, and comments on any of these. In that picture three things are distinct. One platform (Grok) hosts several named agents. A role such as "developer" is a function with an instruction that agents on different platforms can take, and a single agent on another platform can take "developer" for one task and "marketer" for the next. Without an agent record, the agent's name was written into the role name, a task could not be addressed to one of two agents with the same role, and the map could not show where an agent runs.

## Options

1. **Keep two records and a naming habit** ("Name — role"). No change, but it breaks as soon as one role is taken by two agents or one agent takes two roles.
2. **One current platform per role.** Simple, but it contradicts a role being a function several platforms can take.
3. **A third record, the agent:** a name, the platform it runs on, and the roles it may take.

## Decision

Option 3, decided on 26 November 2026.

- **Platform** is the existing connection. Only the wording in the interface changes.
- **Agent**: `id`, `slug` (unique per workspace), `name`, the connection it runs on, and a list of roles it may take. Only the owner creates, changes or removes agents; MCP can read them and cannot change them.
- **Role** stays a function: instruction, setup notes, routines, tasks, reporting line.
- The server can verify only the platform. The agent name and role in a call are checked against the owner's lists; this guards against mistakes, not against a hostile agent (unchanged from [0002](0002-role-checks-on-writes.md)). No per-agent keys.

Delivery, each step leaving a working release:

1. **Agents as a record** (#107): migration, owner screens, export and import, `start` lists agents. Existing connection role lists become one agent per connection and role, so nothing has to be re-entered. Checks on writes are unchanged.
2. **Agents name themselves**: an `agent` argument on `start` and on writes, checked against the platform and the agent's roles; the log, versions and checkpoints record the agent. Calls without it keep working with a warning. `start` is trimmed in the same step (no archived roles, no log of unrelated events).
3. **Addressing**: a task may name one agent besides its role; `start` shows the agent its own checkpoint first; owner comments also cover tasks and routines.
4. **Interface**: the map shows platforms, their agents and their roles; an agent page and a role page; the change feed is grouped by item; the menu has three groups.

## Why

The agent is the thing the owner names, watches and talks to, and the role is what is portable between platforms; keeping them in one record forced one of the two to be wrong. A single list (agents and their roles) replaces the flat role list per connection instead of adding a second mechanism. Starting with a record that changes no check lets the data move first and the rules follow.

## How this was reached

The design was revised on 26 November 2026 after a design review. The weak points were the interface (every role shown twice, a raw log as the change feed, 16 flat menu entries), the size of `start`, the `rev`/`version` confusion and documentation drift.

### Choices inside the decision

- **No per-agent keys.** Already considered and dropped in [0002](0002-role-checks-on-writes.md). The server can verify only the platform; the agent's name and role are checked against the owner's lists. This protects against mix-ups, which is the actual problem, and stays simple.
- **Agents are kept by the owner only.** They say who may act as what, so they sit with connections and enforcement, outside MCP.
- **Step 1 changes no check.** The data moves first (migration 8 creates agents from the roles the owner confirmed for each connection), so an upgrade cannot lock out a working bot. The checks follow in step 2, and calls that do not name an agent keep working with a warning.
- **Nothing to re-enter.** The maintainer asked for the change to be carried out without manual work, so the migration fills agents in, named after their role; renaming them is optional. After review (#138) it uses only owner-confirmed roles: a role a connection merely claimed in a call must not become a grant, so a connection with no confirmed list gets no agent and the owner adds it by hand.
- **Agents in a zip export (changed after review, #146).** First they were left out, because they point at a connection and connections are never exported; a task then lost its addressee. Now an agent is exported with its roles and without its platform, and after an import the owner attaches it to a platform again. An agent with no platform can do nothing.
- **The interface work comes last** (step 4), because what the map and the pages show depends on agents existing.

### What a reviewer should check

- Migration 8 on a copy of the live database: the agents it creates match what each platform really does, and `connection_role` is unchanged.
- Step 2: a call that names an agent from another platform, or a role the agent may not take, is refused once enforcement is on and only warned about before that; a call that names no agent still works.
- That no MCP tool can create, change or remove an agent.
- Existing test expectations that changed are only the counts and lists of migrations.

## What was delivered

All four steps shipped on `master`; see CHANGELOG.md for the release that contains each.

| Step | What | Issue | Pull request |
| --- | --- | --- | --- |
| 0 | This record and the change to the brief | #106, #111 | #108, #112 |
| 1 | Agents as a record: migration 8, owner screens, `start` lists agents | #107 | #109 |
| 2 | Agents name themselves: `agent` on `start` and on writes, checks, the agent in the log, versions, comments and checkpoints (migration 9) | #110 | #113 |
| 2 | Smaller responses: compact JSON, archived roles by slug, no empty event fields | #114 | #115 |
| 3 | A task can be addressed to one agent; own checkpoint first (migration 10) | #116 | #117 |
| 3 | Owner comments reach the agent: waiting task comments in `start`, comments on routines | #118 | #119 |
| 4 | Change feed grouped by item; sidebar in three groups | #120 | #121 |
| 4 | Map: platforms with their agents, agents on roles | #122 | #123 |
| 4 | Rules and role instructions listed with projects and documents | #126 | #127 |
| 4 | Role page reads first, with tasks, routines and routine comments | #128 | #129 |
| 4 | Agent page | #130 | #131 |
| 4 | Project and task pages read first | #132 | #133 |
| 4 | Map lists each role once; "Works with" on the role page | #134 | #135 |

A defect reported from the live instance during this work was fixed on the way: a document opened from Projects showed its Markdown source (#124, #125).

### Where the result differs from the plan

- **Owner comments on tasks did not become review comments.** A task already has a comment thread the owner can write in, so a second kind of comment on the same page would have been the duplication this work set out to remove. Instead `start` tells the role which of its tasks have an unanswered owner comment. Routines had no comments at all, so they did get review comments (whole item, no line range, nothing to re-anchor).
- **The reporting tree was kept.** It had just been redesigned (#103) and its browser tests hold. The duplication on the Map was removed from the other side: the second copy of every role (the card grid) is gone, and what only those cards showed moved to the role page.
- **`start` was trimmed less than first proposed.** Archived roles are still listed, by slug only, because an earlier decision relies on agents seeing that a slug is taken. Events are not filtered by relevance, only stripped of empty fields; filtering would change what "changes since your previous start" means and is left for a separate decision.
- **Two lists, one rule (changed after review, #140).** As first delivered, a named agent was checked only against its own roles on writes, while `start` accepted either list, so the owner's confirmation of a platform's list stopped mattering for named agents. The maintainer chose: the platform's confirmed list is the ceiling, and an agent's list only narrows it. An agent can be given only roles confirmed for its platform, a role taken off the platform is taken off its agents, and `start`, writes and task addressing use the same check. A call that names no agent is checked against the platform's list, as before. The alternative, keeping only the agent list, was rejected because every bot would then have to name itself once enforcement is on, including on platforms with one agent.

### Existing tests that changed

- The list of migrations and the count of pending migrations in four tests, three times (migrations 8, 9 and 10).
- `test/mcp.test.ts`: `start` lists archived roles in `archived_role_slugs` instead of `archived_roles`.
- `e2e/workspace.spec.ts`: two flows that opened a role or a task and used the form at once now press **Edit** first, and two assertions that looked at the removed Map cards now check the same facts on the tree card and on the role page.

No test was removed or skipped.

### After the first review

A review of the merged work (#138–#141) led to these fixes before a release.

| What | Issue | Pull request |
| --- | --- | --- |
| Migration 8 creates agents only from roles the owner confirmed; a role a connection merely claimed is no longer a grant | #138 | #142, #144 |
| Only the addressee can claim an addressed task; a call that names no agent is not the addressee | #139 | #143 |
| One role rule: the platform's confirmed list is the ceiling, an agent's list narrows it; `start`, writes and addressing use the same check | #140 | #144 |
| An agent's slug is permanent and is not handed on; a name without Latin letters needs a slug | #141 | #149 |
| A coordinating role, marked by the owner, may address any task to an agent (migration 11) | #148 | #150 |
| Bot-facing docs tell a bot to pass `agent`; a page for connecting any other platform | #145 | #151 |
| Agents travel in a zip export without their platform and are attached again after an import | #146 | #152 |
| The Connections screen is Platforms; the interface says "platform" | #147 | this change |

Existing tests that changed in these: the agents migration test (it expected the old grants); agent test setups now confirm a platform's roles first, and one refusal case in the enforcement test moved; the slug test for Cyrillic names (it expected `agent`, `agent-2`); the zip export test (it expected no agents); migration lists and counts for migration 11; three browser steps that use the renamed consent field, and the browser flow that adds an agent now confirms the platform's roles first. No test was removed or skipped.

### Not done

- Product-specific connection steps exist for Claude, ChatGPT and Grok; [other.md](../platforms/other.md) covers any other platform.
- `rev` is still a number that agents can mix up with `version`.
- The agent's own instruction stays with the role; an agent has no text of its own.

## Amendment (29 November 2026)

Issue [#206](https://github.com/viktorermolov/workspace-mcp/issues/206). A role with `edit_any` (the coordinator) may manage agents over MCP. The original delivery, in which only the owner could change agents and MCP could only read them, is unchanged for everyone else and for permanent delete.

- `save_agent` creates an agent (omit `id`; `idempotency_key` is required; a retry with the same key returns the same agent) or updates one (`id` + `rev`): `slug` (optional on create, immutable after), `name`, `platform` (only an approved, non-revoked platform of this workspace), and a full role list that replaces the agent's roles.
- The platform's confirmed role list remains the ceiling. Only the owner can assign, remove, or move an agent's `edit_any` roles. Coordinators may manage `routes_tasks` and existing non-coordinator platform roles.
- The coordinator check for these tools applies in any enforcement mode, including warning mode: the claimed role must be on the connection's confirmed allow-list, and a named acting agent must be allowed to take it. A spoofed coordinator claim is refused and nothing is written.
- `save_agent` updates (including role changes) are refused when the agent's platform is revoked. The owner dashboard may still edit an agent there. Archive and restore of an ordinary agent on a revoked platform remain allowed over MCP.
- `archive_agent` and `restore_agent` are soft state. An archived agent is hidden from `start` and from routing, and keeps its history and slug. The original #206 behavior refused changes to privileged agents; #240 supersedes that restriction with the warning and self-archive rule below. The owner interface has no archive or restore action for agents. There is no MCP delete tool; permanent delete stays owner-only in the dashboard.
- Every create, update, role change, archive and restore writes `recordEvent` in the same transaction, with the actor, connection, `claimed_role`, agent, and the before and after of name, platform, roles and state. No secrets are stored in the event payload.
- Owner dashboard paths, including permanent delete, are unchanged. The later audit-log work is out of scope for this change.


### Amendment #240: coordinator platform settings

MCP uses the same owner/confirmed coordinator gate for platform allow-lists, routing flags, rename and sole-agent mode. A coordinator cannot create or activate new `edit_any` authority through these settings or manipulate the implicit principal of a platform with such authority. Named coordinators may archive/restore other privileged agents with a warning; no self-archive or ambiguous same-platform archive is allowed. Owner-only authentication, destructive actions and audit controls remain separate.

The #240 receipts include role IDs, confirmation, dropped agent-role pairs, routing flags and platform settings; agent receipts include any sole-agent reset. When #217 and #240 are both present, the integration must extend owner-only compensation for platform role lists (including exact dropped pairs and newer-revision conflict checks), `routes_tasks`, name/sole-agent settings, and embedded sole-agent side effects. This change does not expose rollback over MCP or silently claim that those receipts are already reversible (superseded: `rollback_event` compensates supported events, see tools.md).

## Amendment (8 December 2026): the orchestrator does the owner's workspace work

Issue [#439](https://github.com/viktorermolov/workspace-mcp/issues/439). The owner wants to do almost no manual work in the workspace. The agent holding the orchestrator role (a role with `edit_any`) may now do most of what the owner does in the workspace. Only the owner chooses the orchestrator, because only the owner grants or removes `edit_any`. Enforcement stays off by default (`warn`); every check below applies in every enforcement mode, so a spoofed or unconfirmed orchestrator claim is refused in warning mode too.

- One check, `assertOwnerOrOrchestrator` in `src/domain/access.ts`. The owner passes. An agent passes only when its claimed role is active and has `edit_any`, the connection is active and has that role on its confirmed list, and a named agent exists, is active, runs on this platform and may take the role (or, with no agent named, the role is not bound to another agent). `assertCanManageAgents` now calls it, with the same behaviour as before.
- **Roles.** While the workspace has no active role with `edit_any`, any agent may create roles, so a new workspace can still be filled over MCP. From then on only the owner and the orchestrator create roles. `how_to_fill` and the `save_role` description say so. A role's `project` and `bound_agent` are set by the owner or the orchestrator; on a role with `edit_any` they stay owner-only.
- **Exclusively bound agents.** The orchestrator may move an agent bound to a role, change its exclusive role assignments, and archive or restore it, unless one of that agent's exclusive roles has `edit_any`; then only the owner may. Moving an agent that holds `edit_any` stays owner-only, and an agent still cannot archive itself. On a platform set to run one agent, creating, moving, archiving or restoring an agent there ends sole-agent mode, which changes implicit identity (`assertMayChangeSoleAgent`, also used by `save_platform`). That stays owner-only when the platform's role list has an `edit_any` role, or when the platform has an active exclusively bound agent and a role bound to an agent of that platform (archived agents and archived roles included) has `edit_any`. Otherwise a verified orchestrator may do it, so it can manage the bound agent of a sole-agent platform whose exclusive roles are ordinary.
- **Review comments.** The new MCP tool `create_review_comment` lets the orchestrator leave the same kind of comment the owner leaves; `reply_review_comment` lets it set `resolved` or `open`. A refused resolve or reopen is still recorded in the log. Migration 30 adds `review_comment.agent`, and the dashboard shows the agent author (`Platform: agent as @role`) instead of "You". The implicit reopen when someone replies to an answered comment stays an owner behaviour; the orchestrator reopens explicitly.
- **GitHub.** The new MCP tool `set_repo` lets the orchestrator add a repository to the read-only mirror and set its project, default role and assigners; the owner's settings endpoint uses the same check. The call makes no request; the next sync reads the repository with `GET` requests to the fixed `GITHUB_API_URL` and the owner's token, which `docs/security.md` allows. Repository names may not contain `.` or `..` segments. The GitHub token, webhooks, connecting or disconnecting, sync and removing a repository stay owner-only and are not on MCP. Trade-off: the orchestrator can now make a private repository's issues readable by every connection, as the owner could before. Each mirrored repository is read on every sync with the owner's token, so the orchestrator can add one only while the mirror has fewer than 50 (`MAX_ORCHESTRATOR_MIRRORED_REPOS`); the owner is not capped, so an existing larger mirror keeps working and can still grow from the dashboard.
- **Dashboard.** The owner can archive an agent on its page and restore it from a new archived list on the Agents screen. This supersedes "The owner interface has no archive or restore action for agents" in the 29 November amendment.
- **Still owner-only.** Granting and removing `edit_any`, archiving an `edit_any` role, the enforcement mode, platform and connection management, implicit identity on a platform with an `edit_any` role on its list or, while it has an active exclusively bound agent, with an agent bound to an `edit_any` role (archived agents and roles included), rollbacks of coordinator receipts, audit retention and permanent deletion.

### Existing tests that changed

- The migration lists and counts in `test/role-checks.test.ts`, `test/task-versions.test.ts`, `test/routine-fields-293.test.ts` and `test/task-fields-294.test.ts` include migration 30.
- `test/mcp.test.ts` counts 28 tools instead of 26.
- `test/role-bindings.test.ts`: the test that refused an orchestrator binding now binds the orchestrator's role (`edit_any`, still refused) instead of an ordinary one, which the orchestrator may now bind. The test that refused the orchestrator moving, regranting and archiving a bound agent now checks that it may, and that the same operations are refused once one of the agent's exclusive roles has `edit_any`.
- `test/role-bindings.test.ts`, exclusive-grant test: the orchestrator moving the sole bound agent off its platform and turning that platform's sole-agent mode off were refused; with an ordinary exclusive role and no `edit_any` role on the platform they now succeed (and the test puts the agent and the mode back). The refusals that remain are covered in `test/orchestrator-powers.test.ts`.
- New: `test/orchestrator-powers.test.ts` (unit) and `e2e/agent-archive.spec.ts` (Playwright).

## Amendment (8 December 2026): archived roles, unsaved platform lists and returning agents

Issues [#451](https://github.com/viktorermolov/workspace-mcp/issues/451), [#452](https://github.com/viktorermolov/workspace-mcp/issues/452) and [#453](https://github.com/viktorermolov/workspace-mcp/issues/453).

- Archiving a role leaves it on the platform lists and agents that had it; it grants nothing while archived. A full role list sent to `save_agent` or `set_platform_roles` may keep such a role, so an edit form that resends what is there is no longer refused. An archived role is still never given anew.
- On Platforms, a platform's role list says which ticks are not saved yet and shows a failed save next to its button; the agent form names roles ticked above but not saved. The add form and the edit form have their own headings.
- The #141 rule stands by default: a slug made from a name steps over the slug of a deleted agent with history, and asking for it is refused. The owner may now give it back explicitly (`reuse_slug`, dashboard only). The history recorded under the slug (log entries, checkpoints, claimed tasks) then reads as the new agent's, which is what the owner wants when an agent returns. Coordinators cannot do this over MCP, because it moves history and open claims to another agent. Adding an agent under an archived agent's slug is refused with a pointer to restoring it, and the add form offers **Restore**.

## Amendment (9 December 2026): the platform list follows its agents

Issue [#456](https://github.com/viktorermolov/workspace-mcp/issues/456), owner decision of 8 December 2026. This replaces "Two lists, one rule" (#140): the platform's confirmed list is no longer a separate ceiling that the owner keeps in step with the agents.

- A platform may claim the roles of its **active** agents. `connection_role` stays the one table every check reads, so `start`, writes, task addressing and the orchestrator check are unchanged; it is recomputed in the same transaction as each change that moves it (create, role change, move, archive, restore, delete of an agent) by `syncPlatformRoles`. A change that alters the list writes one `connection.roles_derived` event with the roles added and removed and the cause. Archiving a role leaves it on the list; it grants nothing while archived (#451).
- Giving an agent a role confirms the platform's list, so the separate confirmation is gone. The coordinator already had `set_platform_roles` for ordinary roles, so `save_agent` gives it no new power: assigning, removing or moving an `edit_any` role, and changing the exclusive role of a bound agent, stay owner-only.
- **Backwards compatible.** Migration 38 keeps every role on a confirmed list. A role that no active agent holds becomes a *legacy grant* (`platform_role_legacy`): it keeps working, the Platforms page marks it "no agent holds it", and it goes when an agent takes it (it is then derived) or the owner removes it. Nothing a connected platform can do stops at upgrade; later, a role leaves a platform only through a logged change to its agents. A suggested draft is not carried over (it had no effect).
- A change to an agent made by a coordinator never changes the platform list's `edit_any` roles or its exclusively bound roles, because `set_platform_roles` keeps those owner-only; the list then keeps such a role (for example after a coordinator archives its agent) until the owner changes the agent or the list.
- `set_platform_roles` stays callable and returns a `note`. A role added with it that no agent holds is a legacy grant; a role removed with it is taken off the platform's agents as before. Role checks stay `warn` by default; `enforce` uses the derived list.
- Existing tests that changed: the migration lists and counts (migration 38); the #452 test (a role leaves the list with its last agent); the ceiling test in `test/agents.test.ts` and the "unconfirmed role" case in `test/save-agent-mcp.test.ts`, which now assert the derived list; the two browser flows that ticked and saved a platform list. New: `test/platform-roles-derived-456.test.ts`. No test was removed or skipped.
