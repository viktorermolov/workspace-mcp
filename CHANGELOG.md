# Changelog

All notable changes to this project are documented here. The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and versions follow [Semantic Versioning](https://semver.org/).

## [Unreleased]

Unreleased changes are recorded as fragments in `changelog.d/` and assembled into a version section at release.

## [0.26.1] - 2027-01-01

### Fixed

- Record independent release QA from an exact `PASS` comment without requiring the legacy wording; retain the existing commit and tree checks (#589).
- Keep inline task status drafts and rejected edits visible during live refreshes; preserve the original revision for conflict detection so another editor's changes cannot be overwritten silently.

### Upgrade

- No new migrations or configuration changes from 0.26.0. Make a consistent local backup, pin the signed 0.26.1 image, pull and restart. If upgrading from an earlier version, read the 0.26.0 Upgrade notes.

## [0.26.0] - 2027-01-01

### Added

- Include a built-in task reporting contract in session and task instructions. Persist typed progress, questions and handoffs, distinguish questions for the owner, retain unfinished delegations across new sessions, and keep owner reviews actionable until their status changes.
- Installable Workspace PWA with owner-only device Web Push, encrypted subscriptions, generic attention notifications, bounded durable retries and same-origin links.
- Live owner UI invalidation over SSE with a single fallback refresh path; agents continue using the existing MCP Events and webhooks.

### Changed

- Home is a mobile-first command center: owner attention, agent cards with reported progress, delivery and claim facts, and recent results. Team and Projects are directly accessible, and the phone tab bar has a central create-task button.
- A task's conversation distinguishes progress, questions and handoffs. Repository instructions govern repository work without overriding the built-in reporting protocol.

### Fixed

- Route comments to the actual named claimant and creator, count only executor activity toward stale work, and wake the creator on genuine closure after a task was reopened without duplicating the legacy first-closure inbox.
- Allow direct selection of any active agent when creating or reassigning tasks in the web interface, including tasks without a work type. Use a fresh DNS-validated connection for each outbound webhook or Web Push request, preventing a strict public-only request from reusing an earlier permissive socket.

### Upgrade

- Migrations 47 and 48 are additive: existing tasks, comments, connections, agent webhooks and event subscriptions remain. Existing comments are ordinary comments by default. Make a consistent local backup before upgrading; the service also creates a pre-migration backup. Pin the signed image to 0.26.0 after release, pull and restart. To roll back, restore the pre-migration backup before switching to 0.25.2.
- No new configuration or external account is required. Browser notifications are off until an owner enables them on each device in Settings. On iPhone/iPad, install the web app on the Home Screen first. Existing clients may omit the new comment fields.

## [0.25.2] - 2026-12-24

### Fixed

- Deliver `task.commented` to the named creator of an active delegated task when someone else comments, through agent webhooks and MCP Events, without waiting for closure or broadcasting to unrelated agents (#586).

### Upgrade

- No migrations or configuration changes. Make a consistent local backup, pin the image to 0.25.2, pull and restart. Existing `task.commented` subscriptions continue to work. When upgrading from 0.24.x or earlier, read the 0.25.0 Upgrade notes too.

## [0.25.1] - 2026-12-19

### Fixed

- A task's creator agent is woken with `task.updated` when someone else moves the task into `in_review` or `blocked`, including a task with no work type; through its agent webhook and MCP Events, once, with no role broadcast (#582).

### Upgrade

- No migrations and no configuration changes. Make a consistent local backup, pin the image to 0.25.1, pull and restart. When upgrading from 0.24.x or earlier, read the 0.25.0 Upgrade notes too.

## [0.25.0] - 2026-12-18

### Added

- Show the running Workspace MCP server version on its configured project page without manual version updates.

### Upgrade

- To show the running version on this installation’s project page, set `INSTALLATION_PROJECT` once to the project slug in the service environment. Leaving it unset preserves the existing dashboard.

## [0.24.2] - 2026-12-18

### Fixed

- Settings, Platforms lists only active agents under each platform and in "Agents without a platform"; archived agents are in a collapsed "Archived agents (N)" block below, with Restore, Edit and Remove, as on Team (#572).

## [0.24.1] - 2026-12-17

### Changed

- Open Tasks from legacy Personal bookmarks when no personal project is active.

## [0.24.0] - 2026-12-17

### Added

- A task carries an `instructions` block in `get` and `claim_task` (working rules, its work type's instruction, its project and addressee; at most 6,000 characters) and lists the documents it names (`documents`, at most 20). `start` returns `my_tasks`: the open tasks addressed to or claimed by the named agent (#565).
- The server records task traces (delivered, failed and seen, by webhook, MCP Events, `start` or `get`), each agent's last contact, and how often and when a document was read (migration 44, `task_trace` table) (#565).
- Stuck-task flags on Home: not delivered, delivered and not claimed after 4 hours, claimed and not touched for 3 days. The owner changes both thresholds in Settings, Stuck tasks. Owner API: `GET /api/owner/board`, `POST /api/owner/agents/:id/orchestrator`, `GET` and `POST /api/owner/settings/stale` (#565).
- `docs/work-types.md` with seven starter work types (#565).
- Documents can be attached to a task: `save_task` takes `documents` (document ids, at most 20; migration 45), the owner attaches them on the task's edit form, the task page lists them, and the task's `instructions` block carries them by id and title (#565).
- Short working rules: the global rules set `short`, written by the owner (Rules page, Short version) or the orchestrator (`update_rules`), goes into a task's `instructions` block in place of the full working rules, with a note that the full rules apply too; without it the full rules are cut to fit as before (#565).
- Tasks record when their current assignment began and when and by whom they were closed (migration 46, filled from the log on upgrade). Delivery, reads and the stuck-task flags count from the current assignment, so re-addressing a task does not carry an older delivery or read over to the new addressee. A delivery or failure counts only for an event of the current assignment, so an MCP Events page or a webhook outcome that settles late for an earlier assignment changes nothing, even after the owner archives old log entries, and a task addressed to an agent counts as delivered only to that agent or its claimer, not by a role webhook. The upgrade fills delivery traces from past webhook deliveries by the same rule, once each task's current assignment is known. Where the owner archived a task's later changes before upgrading, its current assignment is taken to begin at the latest moment it can have, so an older delivery or read does not count for it; a delivery or read of the current assignment before that moment is not counted either, so such a task, even one that was only edited, can show as not delivered after the upgrade until its next signal. Home lists a task the owner claimed with the owner's tasks and shows who closed each task in the last 7 days as recorded (#565).

### Changed

- Agents, work types and one orchestrator ([decision 0014](docs/decisions/0014-agents-work-types-orchestrator.md)): the owner ticks one agent as the orchestrator on the dashboard (Settings, Agents); roles are now work types that describe work and grant nothing. Anyone creates tasks, comments and projects (without an owning work type); a task is changed or closed by its creator, addressee, claimer, the orchestrator or the owner; rules, work types and projects by the owner or the orchestrator (until the owner ticks one, only the owner, though any agent may still create a plain project: an agent's change is refused with `no_orchestrator`, so a fresh workspace is filled over MCP only after the owner ticks an orchestrator); agents and platforms by the owner or the orchestrator. `claimed_role` is optional and grants nothing. The warn/enforce switch, role bindings, edit-any and role routing stay in the data and no longer decide access, except for issue labels below. On upgrade, the one active agent that holds an edit-any role as 0.23.0 counted it becomes the orchestrator; with none or several, nobody is marked and the log says why (#565).
- Re-addressing a task writes its own `task.assigned`, which wakes the new addressee once (#565).
- Comments on the working rules go to the orchestrator in `start` and by its webhooks (#565).
- The owner dashboard: Home is a board of open work by agent (orchestrator first) with who set each task, whether it was delivered, seen and claimed, the last touch, tasks not addressed, tasks waiting for the owner and tasks closed in the last 7 days. Navigation is Home, Inbox, Tasks, Documents, Activity and Settings; Projects opens from Settings; Team and Personal open by their address, and a routine's address opens Home. Routines, checkpoints, project stage, versions and focus, workload and capacity, role permission settings, document sync status and archived roles and documents are no longer shown (#565).
- An agent's short name can be changed in either role-check mode (#565).
- Setting a role label on a mirrored GitHub issue keeps its 0.23.0 rules, with the orchestrator in place of edit-any roles: the per-repository assigner list, held as 0.23.0 counted it (the role on the platform's confirmed list, exclusive bindings respected); a role bound to another agent is refused in both modes, and in warn mode any other change by another agent goes through with a warning (`issue_role_not_held` when the caller names an assigner role it does not hold) (#565).
- An agent's own documents stay its own after it is renamed (#565).
- An orchestrator whose platform is revoked counts as none: until the owner ticks another, only the owner changes the rules, work types and existing projects; any agent may still create a plain project (#565).
- A task can no longer be marked done without a `result` (#565).
- The agent slugs `owner`, `system` and `agent` are reserved, so an agent is never shown as the owner, the server or an unnamed agent; a slug made from a name skips them (#565).

### Upgrade

- Read [Upgrading to the agent-and-work-type model](docs/deployment.md#upgrading-to-the-agent-and-work-type-model) first: this release changes who may do what and what the dashboard shows.
- Make a consistent local backup of the database before upgrading, for example with `cli backup` or with the container stopped.
- Three migrations (44, 45, 46). The service makes a `pre-migration` backup before applying them. Migration 44 sets the orchestrator only when exactly one active agent held a confirmed edit-any role; otherwise tick one agent on **Settings › Agents**, and until then only the owner changes the rules, work types and existing projects. Migration 46 fills each task's current assignment and closing from the log and turns past webhook deliveries into delivery records.
- Going back to 0.23.0 afterwards needs a restore of that `pre-migration` backup, because 0.23.0 refuses a database migrated by a newer release.
- The MCP tool list is unchanged (32 tools) and there are no new environment variables. After the upgrade, give each agent a description on **Settings › Agents** and check the stuck-task thresholds on **Settings › Stuck tasks**.

## [0.23.0] - 2026-12-16

### Added

- A project's live and next version now record who set them and when (`version_updated_at` and `version_updated_by` in `get`, the Projects list and the owner API; migration 43, separate from the stage's own time and author). Home, the Projects list and the project page show "set 3 days ago", say "date not recorded" for a version set before this release, and flag "Not updated for N days" when a project that is in development, on staging or released has not changed its version for 14 days (#555).

### Fixed

- A routine that is enabled but whose next run is more than 10 minutes in the past is now flagged **Overdue** on the Routines page and stays on Home's Routines card, instead of showing "Next: 5 days ago" under Enabled and dropping off Home (#556).
- Home no longer shows data frozen at page load: it reloads its sections every minute while the tab is visible and straight away when you return to the tab (if the data is more than 30 seconds old). The header shows when Home was last updated, and if a refresh fails the old data stays with a "Not updated since ..." notice and a Try again button (#557).

### Upgrade

- Make a consistent local backup of the database before upgrading, for example with `cli backup` or with the container stopped.
- One migration (43). It adds two nullable columns to `project` (`version_updated_at`, `version_updated_by`) and changes no existing data. The service makes a `pre-migration` backup before applying it. Projects whose version was set earlier keep an empty date and show "date not recorded" until the version next changes. Going back to 0.22.0 afterwards needs a restore of that backup, because an older release refuses a database migrated by a newer one.
- The MCP tool list is unchanged (32 tools) and there are no new environment variables or inputs. `get` of a project and the project backup export gain `version_updated_at` and `version_updated_by`.

## [0.22.0] - 2026-12-15

### Added

- The MCP Events extension (`io.modelcontextprotocol/events`, SEP-3415): `events/list`, `events/poll`, `events/stream`, `events/subscribe` and `events/unsubscribe` for the events wake-up webhooks already send, so clients such as ChatGPT can follow their agent's events. A webhook subscription is verified with a challenge before its first delivery and signed with the Standard Webhooks scheme; the dashboard lists subscriptions under **Settings → Webhooks** and shows who polls or streams. Wake-up webhooks are unchanged.

## [0.21.0] - 2026-12-15

### Added

- A routine's page shows its prompt with its version number and a link to its version history, where versions can be compared and restored (#540).

### Upgrade

- Make a consistent local backup of the database before upgrading, for example with `cli backup` or with the container stopped.
- No migrations: the database stays at version 41, so going back to 0.20.0 needs no restore. The MCP tool list is unchanged (32 tools), the API and the environment variables are unchanged.

## [0.20.0] - 2026-12-15

### Added

- `get` of a document accepts `offset` and `max_chars` and returns one page of the body with `body_total_chars` and `body_next_offset`, so documents of any size can be read in full by clients that cut long tool output. `archive` accepts an optional `note` that is kept in the change log. (#534)
- A routine has a `prompt` (up to 50,000 characters) that `save_routine` writes and `get` reads. Every change to it is a new version with author and note; `versions` (list, get, compare) and `rollback` accept `type: "routine"`, and search finds a routine by its prompt. (#535)
- A rules set can be archived and restored with `archive`; an archived set is hidden from `start` and the lists and refuses edits and rollback until restored. (#535)

### Upgrade

- Make a consistent local backup of the database before upgrading, for example with `cli backup` or with the container stopped.
- One migration (41). It rebuilds the `version` table, which holds the history of every versioned item, so that it accepts routines (the same rebuild as migration 26), and adds `routine.current_version` and `rules.archived_at`. The service makes a `pre-migration` backup itself. Going back to 0.19.0 afterwards needs a restore of that backup, because an older release refuses a database migrated by a newer one.
- The MCP tool list is unchanged (32 tools) and there are no new environment variables. New optional inputs: `get` (`offset`, `max_chars`, documents only), `archive` (`note`, and `type: "rules"`), `save_routine` (`prompt`, `note`), and `versions` and `rollback` accept `type: "routine"`. Existing calls behave as before.
- The dashboard does not show a routine's prompt yet.

## [0.19.0] - 2026-12-10

### Fixed

- Home: "Waiting for you" now says "and N more in the Inbox" when the count is larger than the rows listed (#518).
- Tasks that wait on the owner and that no agent holds are labelled "For you" in Current work, the Inbox and the Tasks list, instead of "Unassigned" / "No agent assigned" (#519).
- Home at 1280 px: Routines and Personal sit in a wider column beside Projects instead of three cramped cards in one row (#520).
- The agent workload badge says "Busy" at 100% load or more instead of "Partially busy" (#521).
- The agent page lists each open task once, under Open tasks; the duplicate "Recent tasks addressed to it" and "Other recent tasks it has taken" lists are now links with their counts (#522).
- A routine's own panel no longer repeats its name and schedule above the Comment button (#523).
- A role page and Team no longer list or count personal routines and personal tasks; they stay on Personal (#524).
- Routines: a group heading is read as "Atlas launch, 2" by screen readers instead of "Atlas launch2" (#525).
- Routines: the server orders each page by project or agent first, so a group stays in one run across the 200-routine pages, and a group cut by a page edge says "on this page" next to its count (#526).

### Upgrade

- Make a consistent local backup of the database before upgrading, for example with `cli backup` or with the container stopped.
- No migrations: the database stays at version 40, so going back to 0.18.0 needs no restore. The MCP tool list is unchanged (32 tools) and there are no new environment variables.
- `GET /api/owner/routines` accepts an optional `group=project|agent` that orders each page by that group first; without it the order is unchanged. `GET /api/owner/current-work` groups have a new boolean `owner`, true for the "For you" group. MCP reads are unchanged.

## [0.18.0] - 2026-12-10

### Changed

- Routines leaves out the routines of personal projects (they are on Personal, and still open by their address), so its chip counts and Home's routine rows match the list. The list is grouped by project, or by agent with **Group by**, each group named with its project or agent and each row naming the other one, so it is clear what each periodic check belongs to (#514).

### Fixed

- Phone: the archived filter, an agent's role chips and the links in a task's facts are 44 px tall tap targets, and the filter's checkbox is 20 px. Role and document pages have one h1: headings inside rendered Markdown start at h2. The Activity timeline rail runs from one event to the next within a day (#320, #322, #376, #396).

### Upgrade

- Make a consistent local backup of the database before upgrading, for example with `cli backup` or with the container stopped.
- No migrations: the database stays at version 40, so going back to 0.17.0 needs no restore. The MCP tool list is unchanged (32 tools) and there are no new environment variables.
- The owner Routines page and `GET /api/owner/routines` no longer list routines of personal projects, and the routine counts and rows in `GET /api/owner/overview` leave them out too; they are on the Personal page and open by their address. MCP reads are unchanged.

## [0.17.0] - 2026-12-10

### Changed

- Home shows current work: every open task per agent with its stage, priority and comment count, and Inbox has an "In progress" section with the same list. Changes to working rules and role instructions no longer appear in "Waiting for you", the Inbox or the badge; each agent's page links to what changed (#503).
- The task page shows the conversation right after the description, and Priority and Assigned to change in place without the Edit form (any agent that takes the task's role). Rows in the Tasks list show how many comments a task has (#505).
- An agent's page starts with an "Open tasks" section listing every open task it holds with stage, priority and comments, and Team rows say how many tasks each agent holds by stage (#507).

### Fixed

- Agent webhooks wake fewer agents that cannot act on the signal. A notice to a task's creator that named no agent now reaches only the creator role's holders on the platform the creator wrote from. Agents of a revoked or merged platform are no longer woken. An update that moves a task to another agent and role sends the new addressee `task.assigned` only. The docs say which roles wake an agent: the roles it may act as, not every role it holds (#468).
- Home: a task in "Waiting for you" has "Mark as read" on its row. On a phone the task page header no longer shows the raw task id, and an agent page folds the long Workload explanation behind "How load is counted" (#509).

### Upgrade

- Make a consistent local backup of the database before upgrading, for example with `cli backup` or with the container stopped.
- No migrations: the database stays at version 40, so going back to 0.16.0 needs no restore. The MCP tool list is unchanged (32 tools) and there are no new environment variables.
- Webhooks: an agent is now woken only when its roles allow it to act on the signal (#468). An agent that relied on being woken by every notice for a role it holds but may not act as will no longer be woken.

## [0.16.0] - 2026-12-09

### Added

- Personal: a project can be marked personal (`kind`: `work` by default, or `personal`), by an agent with `save_project` or by the owner under Edit project; the change is logged and searchable. The new Personal page (after Documents on a computer, under More on a phone) lists the open tasks of personal projects grouped Overdue, Due today, Later and No due date, the assistant (the agents that take the project's owner role) with what it is working on, and the projects' routines, documents and recent activity, in one request (`/api/owner/personal`). "New personal task" opens the task form with the project and, when there is one assistant, the agent filled in. With no personal project, "Set up Personal" asks which role handles personal matters and creates a project "Personal". (#442)
- Home has a Personal card with the open personal task count and the next three by due date, or a link to set Personal up; Agents now, Routines and Personal share its third row on a computer. (#442)
- The dashboard keeps personal work apart: personal projects and their tasks, routines and documents are left out of Tasks, Projects and the Home counts, and Inbox, Routines and Search rows tag them "Personal". Agents still read them over MCP as before. (#442)
- Documents record when an agent last synced them: `synced_at` and the syncing agent are set on every agent save of a document, including a save that only confirms an unchanged body. That confirming save keeps the version, `rev` and `updated_at` as they were and is logged as `document.synced`, which shows in the Activity log but not in agents' `changes` or `start`, nor in the Inbox or the owner API's change feed (`GET /api/owner/changes`). The owner's own saves never count as a sync. MCP `get` and `save_document` return `synced_at`, `synced_by` and `sync_stale` (no agent sync for 14 days); a migration fills them from each document's last agent save. (#443)
- The Documents page lists working rules, role instructions and documents together, with **Type** and **Project** filters and **Show archived**; each row says what it is attached to, its version, who changed it last, and warns "Not synced for N days". With no documents yet, the page says so below the working rules. Old `/documents?filter=` addresses open the matching **Type**. Owner API `GET /api/owner/documents?type=&project=&archived=1` serves it in one request. (#443)
- Documents, working rules and rules sets (`/rules`, `/rules/:id`) are read on their own page, rendered, with paragraph comments (tap a paragraph, then **Comment**) and `?v=N` for a past version; **Edit** replaces only the text with the editor and a **Save** / **Cancel** bar (the kind, version and sync lines and file links stay) and asks before leaving unsaved input. A document's page shows its version and sync lines and keeps **Archive** in its overflow menu. (#443)
- A role's page is its documentation: who takes it, the instruction with its version line and comments, every attached document as an expandable block with its sync line, setup notes with their history, open tasks, routines, the roles it works with and its last checkpoint. The owner API's role view includes these documents, so the page needs one request. Team marks a role with "Documents not synced", and an agent's page shows each document's sync line. (#443)
- Requests between agents in the dashboard: Team has a **Requests between agents** section with every open request ("Otto → Ada · waiting on Ada", the task, how long ago it was asked) and **All requests**, which opens Tasks created by any agent. A task that is a request shows a banner first ("Request from Otto to Ada · waiting on Ada"; while in review, "waiting on Checker (role) to check" or the requester; **Answered** once done, **Cancelled** once cancelled). A project's page lists its open requests, an agent's page those it asked and those asked of it (addressed to it, or, while it is not archived, to a role it takes when no agent is named), and Home's **Agents now** says how many requests are waiting. (#444, part of #440)
- Owner API: `GET /api/owner/team` adds `requests` (open requests between agents, with the exact total), the project and agent pages add their open requests, and a task view adds `request` (who asked whom and who it waits on). The rule for what counts as a request is unchanged; MCP is unchanged. (#444)
- Projects have a stage (Idea, In development, On staging, Released, Paused), a live version and a next version. MCP `save_project` and the owner API accept `stage`, `live_version` and `next_version`; On staging requires a next version. `get` of a project returns them with when and by whom the stage was last changed, which the server records only when the stage itself changes. Changes are logged and searchable. (#475, part of #441)
- Owner API `GET /api/owner/projects`: every project with its stage, versions, who set the stage, owner role and task counts in one request, sorted by stage, for the coming Projects page. (#475)

### Changed

- Search shows its result groups in the order Tasks, Projects, Documents, Roles, Agents, Routines, each as a card with its count and rows like the rest of the dashboard. The archived checkbox is called "Show archived", as on every other page; archived results are tagged "Archived" and results from personal projects "Personal" (both tags on an archived personal item). An empty query says "Type to search.", a search with no results "Nothing matches “…”.", and a failed search "Couldn't load search results." with "Try again". (#290)
- Projects page: every project with its stage, version line ("Live 1.2.0 · Staging 1.3.0"), open and done tasks with a progress bar, owner role, and when and by whom the stage was set, in one request; filters "Stage" and "Show archived"; one card per project on a phone. The old "Projects and documents" page is gone: working rules, role instructions and documents are under Documents. (#355, #441)
- Project page: Facts (stage, live and next version, who set the stage, owner role, repositories), Status note, Current focus, open tasks grouped Blocked, In review, In progress, Open, the project's routines, documents and open GitHub issues, and the description; two columns on a computer. "Edit project" edits stage, versions and owner role too; On staging without a next version is refused next to the field and above Save, and leaving the form with unsaved input asks first. The owner's project view (`/api/owner/entity/project/:id`) adds `open_by_status`, `open_task_preview`, `routines`, `routines_total` and `github`. (#355, #441)
- Tasks is one list grouped by status (Blocked, In review, In progress, Open, Done, Cancelled) with plain filters: **Status** (default **Open**: not done and not cancelled), **Project** (with **No project**), **Assigned to**, **Role**, **Created by** and **Show archived**. On a phone the filters open from a **Filters** button, set filters show as removable chips, and the **+** button is always there. The Kanban and Dependencies views and the All/Mine switch are gone: tasks marked for you are in the Inbox. Old links open the list with the same filters, and `?mine=1` opens the Inbox. (#368)
- A task is one page instead of Details and Checklist tabs: facts with the status changed in place (Blocked asks why), description, checklist with progress, **Depends on** and **Blocks**, result, then the conversation with its composer at the end. **Edit** opens the form on the same page with **Save** and **Cancel**; **⋯** holds **Archive task**, **Version history** (a task's versions, read-only) and **Activity** (what the History tab showed). (#368)
- Inbox is one page instead of tabs and status chips: **Needs you** (tasks for you, replies on tasks, replies to your comments, changes to rules and instructions), then **Blocked tasks**, **Waiting on agents** (collapsed) and a count of **other changes** by agents with the ten newest one tap away. Resolved threads moved to `/inbox/resolved`; old Inbox, Changes and Reviews links open the matching section. (#370)
- The Inbox badge is the **Needs you** count from the server, so it always matches the page. **Mark as read** on a task row or in a task's conversation marks only the comments that were shown, so a comment that arrives meanwhile still counts. (#370)
- MCP `save_task`: `for_owner` now says the task appears in the owner's Inbox. (#370)
- UX check of the built dashboard at phone and desktop sizes in both themes (the last step of the redesign): empty states and the project status note no longer name MCP tools ("Agents add them as they work, or use New project."); the role page says **Agents:** where it said "Taken by", and a task's facts say **Picked up by** where they said "Claimed by"; Activity has the same icon header as the other pages. (#440)
- Search finds an agent by a former short name and shows "@robert (formerly @bob)". (#440, #457)
- MCP and owner API task rows add `claimed_agent`, the slug of the agent that picked the task up. (#440)
- The web interface has one set of visual tokens for both themes: a blue accent instead of violet, new colours, a type scale, spacing and corner radii. Each task status has one colour and word on every screen (Open, In progress, In review, Blocked, Done, Cancelled), form fields have borders with at least 3:1 contrast, and every text colour meets WCAG AA (4.5:1) in light and dark. (#447)
- Without a saved choice the theme now follows the system's light or dark setting; Settings › Appearance still sets Light or Dark. (#447)
- Home answers what needs you and where things stand: **Waiting for you** (the first three Inbox "Needs you" items, longest waiting first, each saying why it is there), tiles for **Open tasks**, **Blocked**, **In review** and **Failing routines** that open the matching list, **Projects** with stage, version line and progress, **Agents now** (agents working on a task or active in the last 24 hours) and **Routines** (failing routines first, then the next runs). The totals tiles and the Tools card are gone; their pages are in the navigation. (#448)
- "Open tasks" counts tasks that are not done and not cancelled everywhere, so the Home tile, `/api/owner/overview` and MCP `summary` (`totals.open_tasks`) match the Tasks list's default **Open** filter; before, blocked and in-review tasks were left out. The owner overview and MCP `summary` add `routines.failing_runs`, a capped preview of routines whose last run failed, most recent first. (#448)
- Owner API: agents in `/api/owner/agents` and `/api/owner/team` add `current_task_count`, the exact number of in-progress tasks (`current_tasks` still lists at most three), and agent authors of Inbox review threads add `agent_name`, so Home and the Inbox name agents by display name and platform. (#448)
- Routines opens with one row of filter chips with counts (All, Failing, Paused, Archived) and an Agent select instead of the totals tiles and the status switch. Schedules read in words ("Every day at 09:00, America/Los_Angeles") when they are cron expressions, and as written otherwise. Activity (now at `/activity`; `/log` redirects) filters by Who (You, one agent, System), What (Tasks, Projects, Documents, Roles, Routines, Settings) and Project, groups events by day ("Today", "Yesterday", "Mon 7 Dec") and offers "Undo" where a change can be reverted. The owner API's `/log/latest` accepts `who`, `what` and `project`, and `/routines` accepts `agent`. (#449)
- A platform's role list is now derived from its active agents. Giving an agent a role (or taking it away, archiving, restoring, moving or removing the agent) changes what its platform may claim in the same transaction, logged as `connection.roles_derived`. The Platforms page shows the list read-only with a link to each agent, and the agent form offers every role. Roles on a list confirmed earlier that no agent holds keep working as legacy grants (migration 38) until an agent takes them or the owner removes them. `set_platform_roles` stays for older agents and returns a note that the list is derived. Role checks stay `warn` by default; `enforce` uses the derived list (#456).
- An agent's short name can be changed on its edit form (and over MCP by the orchestrator) while role checks are in `warn` mode; under `enforce` it is locked, with the reason shown. The rename is logged and made in one transaction: what the agent recorded (claims, comments, checkpoints, document and stage marks) moves to the new short name, the append-only log and versions keep the old one, and the old short name stays with the agent as a former short name (migration 39). It still names the agent in calls, is never given to another agent, and its history stays attached (#457).
- Team is one page instead of Agents and Roles tabs: **Agents** grouped by platform (with Connected or Revoked and when the platform was last used), each agent with its roles, what it is working on or Idle, its slots in use ("2 of 3 slots") and when it was last active; agents without a platform under **Not attached to a platform**; and **Archived agents (n)** with **Restore**. **Roles** are listed in their reporting line, each indented under the role it reports to, with an **Orchestrator** chip, the agents that take it, open tasks and documents, **Show archived** and **New role**. Two columns on a computer, one on a phone. (#478, part of #440)
- An agent's page has **Restore agent** in its header when archived; otherwise **Archive agent** is in the **⋯** menu and asks before it archives. (#478)
- Owner API `GET /api/owner/team`: the Team page's platforms, agents with workload and roles in one request. (#478)

### Fixed

- Task rows keep the spaces around their "·" separators ("#ATLA-4 · Atlas launch · Blocked"), and say "Picked up by Ada" for an in-progress task nobody was assigned instead of "No agent assigned". (#440)
- A card heading on Home (for example **Personal** in the narrow column) wraps its link to the next line instead of breaking the word. (#440)
- On a computer the Inbox list lines up with its page title instead of sitting centred. (#440)
- Settings shows the MCP address on its own line on a phone, not cut in the middle. (#440)
- An agent's activity page is a spaced list, not a run of linked lines, and the agent page no longer starts a line of instructions with "·". (#440)
- The role page no longer sends one request that always failed (HTTP 404) when it was opened by the role's short name. (#440)
- The Inbox badge asks the server only for its count, not for the whole Inbox, on every page you open. (#473)
- Blocked tasks in the Inbox are ordered by when they became blocked, so editing a blocked task no longer moves it. (#473)
- "Other changes" in the Inbox offers "See what changed" for documents and projects, as it does for rules and roles. (#473)
- On a phone, "Clear filters" inside the open Tasks filter sheet keeps focus in the sheet. (#473)
- Team shows one "New role" button when there are no roles. (#473)
- The readable export of a project lists `stage_updated_by` beside `stage_updated_at`; over MCP, `stage: ""` clears the stage like `null`, as the owner API does. (#473)
- Inbox review cards name agents as the rest of the Inbox and Home do: "Ada · Grok as @writer" instead of "Grok: ada as @writer", and a deleted agent by its short name. The owner API's review threads (`/api/owner/reviews` and `/api/owner/reviews/:id`) add `agent_name` to agent authors, as the Inbox's threads already did; MCP is unchanged. An agent that is not known reads "an agent · Grok" mid-sentence ("Reply from an agent · Grok") and is capitalised only where it starts one. (#481)
- On a phone, removing the last task filter chip with the keyboard right after the list loaded sometimes left focus on the page instead of moving it to the **Filters** button. (#481)

### Removed

- The Reading pages. Each text is read on its own page now: `/read` opens Documents, `/read/rules[/:id]` opens `/rules[/:id]`, and `/read/role/:id`, `/read/project/:id` and `/read/document/:id` open the role, project and document pages, keeping `?v=` for a version. A project's description is commented on the project page. (#443)
- The Team map page: its platforms and agents are on Team, and its reporting tree is Team's Roles list. `/map` opens Team. (#478)

### Upgrade

- Make a consistent local backup of the database before upgrading, for example with `cli backup` or with the container stopped.
- Upgrading from 0.15.0 runs six migrations at start, after a `pre-migration` backup: the database goes from 34 to 40 (`project-stage`, `document-sync`, `project-kind`, `platform-roles-derived`, `agent-slug-alias`, `task-blocked-at`). Existing data is kept: every project becomes a work project, documents take the time and author of their last agent save, and roles already confirmed for a platform keep working as legacy grants until an agent takes them or the owner removes them. Going back to 0.15.0 means restoring that backup ([Undoing an upgrade](docs/backups.md#undoing-an-upgrade)).
- The MCP tool list is unchanged (32 tools); new optional fields (`stage`, `live_version`, `next_version`, `kind`, `synced_at`, `synced_by`, `sync_stale`) appear on existing tools. A client with a cached tool list does not need to reconnect.
- No new environment variables. The web interface is redesigned: old addresses such as `/read`, `/map` and `/log` open their new pages, and bookmarks to Kanban or Dependencies task views open the Tasks list.

## [0.15.0] - 2026-12-09

### Added

- MCP tools `create_review_comment` (leave a review comment for the responsible role) and `set_repo` (add a mirrored GitHub repository or set its project, default role and assigners), both for the owner or the orchestrator only. The orchestrator can add repositories only while the mirror has fewer than 50. (#439)
- The owner can archive an agent on its page and restore it from a new archived list on the Agents screen. (#439)
- Task rows and views show who created a task (`from_agent`) and whether it is a request between agents (`agent_request`: an agent created it for another agent, or for a role it does not take). MCP `summary` and the dashboard overview count open requests between agents (`agent_requests.open`). (#446)
- Owner API for the coming Inbox: `GET /api/owner/inbox` returns the items that need the owner and one badge count computed on the server (tasks for the owner where an agent spoke last, agent replies on tasks the owner commented on, answered review threads, unseen changes to working rules and role instructions); the owner's open review threads under Waiting on agents; `POST /api/owner/tasks/:id/read` marks a task's conversation as read up to the last comment the owner saw (`up_to`), so a comment that arrives meanwhile stays unread; the task list takes a `from` filter (`me`, `agents`, or one agent) that leaves out mirrored GitHub issues. Marking as read is owner-only, not available over MCP, and its log entry is not shown in agents' `changes` or `start`. (#446)
- Tasks, documents and task comments can carry Google Drive file links: `save_task`, `save_document` and `comment_task` take a `files` list of `{ title, url }` (https on drive.google.com or docs.google.com, at most 20). `get` returns them, `search` finds tasks and documents by them, and the dashboard shows them on the task, each comment and the document. The workspace stores only the links, never the files. (#455)
- MCP tools `list_webhooks`, `save_webhook` and `test_webhook` let the orchestrator (a confirmed role with `edit_any`) or the owner manage wake-up webhooks with the dashboard's address, event and encryption rules. Stored webhook secrets are never returned over MCP (#461).
- A wake-up webhook can target one agent instead of a role. It wakes the agent for tasks addressed to it and for events of every role it holds at the time, so a change of the agent's roles needs no change to the webhook; the dashboard shows each webhook's target (#464).
- Any named agent can manage up to two webhooks that target itself over MCP (`list_webhooks`, `save_webhook`, `test_webhook`), with a public `https` address; it cannot target a role or another agent, or delete a webhook. The orchestrator can now also delete any webhook with `delete_webhook`, which removes its delivery log and records the deletion in the log (#464).

### Changed

- Workspace Search covers projects and routines and can include labeled archived results. (#290)
- The web interface has a new navigation shell. On a phone the tab bar holds Home, Inbox, Projects, Team and More, with Tasks first on More; on a computer the sidebar lists Home, Inbox, Projects, Tasks, Team, Routines and Documents, then Activity and Settings, and fits a 1280×800 window without scrolling. Each label is the title of the page it opens: Overview is now Home, Approvals is Inbox, Agents & roles is Team and Log is Activity. (#365, #369)
- A new Settings page has Appearance and This server, and leads to Platforms, Agent access, GitHub, Webhooks, Export and backups and Passkeys, now under `/settings/`. Agent access holds the orchestrator, task-assignment and role-check settings that were on Platforms. Old addresses such as `/changes`, `/agents`, `/connections` and `/passkeys` open their new pages. (#365)
- Back links name the page you came from and return to it, filters included; a page opened directly names the page it belongs to. On a phone each page has a header with its title, or the back link on a detail page, and a search button. (#365)
- The orchestrator (a role the owner marked as allowed to edit any item, confirmed on its platform) can do more of the owner's workspace work over MCP:
  - create roles;
  - set a role's project and exclusive agent;
  - move, regrant, archive and restore exclusively bound agents, including the one agent of a platform set to run one agent (which ends that mode);
  - resolve and reopen review comments;
  - configure mirrored GitHub repositories.
- These checks apply in warning mode too, so a spoofed or unconfirmed orchestrator claim is refused. (#439)
- Once any active role is allowed to edit any item, other agents can no longer create roles. Before that, any agent can, so a new workspace can still be filled. (#439)
- These stay owner-only (#439):
  - granting or removing edit-any;
  - the bindings of an edit-any role, and agents exclusively bound to one;
  - enforcement;
  - connections and the GitHub token;
  - implicit identity on a platform with an edit-any role on its list or, while it has an active exclusively bound agent, with an agent bound to an edit-any role (archived ones included);
  - rollbacks, audit retention and permanent deletion.
- Review comments left by an agent show the platform, agent and role as the author instead of "You". (#439)

### Fixed

- Saving an agent no longer fails with "role not found or archived" when it holds a role that was archived after it got the role, for example after the agent is restored. The role stays on the agent, marked archived, grants nothing, and can be taken off in the edit form. (#451)
- On Platforms, a platform's role list no longer fails to save because it still holds a role that was archived since; the archived role is shown so it can be taken off. The list says which ticks are not saved yet and shows a failed save next to its button, and the agent form names roles ticked for the platform but not saved, so a role allowed for the platform can be given to its agent as soon as the list is saved. (#452)
- A removed agent can come back under its original short name: adding an agent under an archived agent's short name offers to restore it, and the owner can give a deleted agent's short name back to a new agent (its earlier history then shows as the new agent's). Without that choice a new agent still gets a numbered short name. Remove on Platforms now says it deletes permanently, archived agents there have a Restore button, and the add and edit forms have their own headings. (#453)

### Upgrade

- Make a consistent local backup of the database before upgrading, for example with `cli backup` or with the container stopped.
- Upgrading from 0.14.0 runs five migrations at start, after a `pre-migration` backup: the database goes from 29 to 34 (`review-comment-agent`, `file-links`, `task-owner-read`, `task-owner-read-comment`, `webhook-agent-target`). The last one rebuilds the webhook table; existing webhooks keep their role and their delivery log. Going back to 0.14.0 means restoring that backup ([Undoing an upgrade](docs/backups.md#undoing-an-upgrade)).
- Connected platforms will see 32 MCP tools instead of 26 (`create_review_comment`, `set_repo`, `list_webhooks`, `save_webhook`, `test_webhook` and `delete_webhook` are new). If a client has cached an older tool list, disconnect and reconnect the connector so it loads the current tools.
- No new environment variables. Old dashboard addresses such as `/changes`, `/agents`, `/connections` and `/passkeys` open their new pages.

### Docs

- The Raspberry Pi runbook's Updating section installs a published release; `master` goes into production only through a release, and an install that builds from source checks out a release tag.

## [0.14.0] - 2026-12-03

### Added

- The agent detail page shows working rules and each assigned role's instruction, plus every workspace, role and project document that applies to the agent, rendered as Markdown in accordions. (#385)

## [0.13.0] - 2026-12-03

### Added

- Routines store last-run status (ok/failed), next run time, optional project/agent/timeout/retries, and a run history; Overview and Routines show Errors and Upcoming when those counts are non-zero. (#293)
- Tasks get a short project number (`#CS-12`), an optional reviewer role, owner Mine flag, and progress from subtasks (checklist = subtasks). (#294)
- Agents have a capacity (default 3), a derived status (`active` / `partially_busy`), and load % (`in_progress / capacity`) on the owner API, MCP, agent list and agent page. (#295)
- Documents & rules hub at `/documents` lists working rules, role instructions and documents with All / Documents / Rules / Instructions filters and an include-archived option. (#357)

### Changed

- The activity log at `/log` is a day-grouped vertical timeline with category and actor filters; Approvals at `/changes` is unchanged. (#358)
- Primary navigation restores Team map: desktop sidebar order Overview / Tasks / Projects / Team map / Routines / Changes, and mobile tabs Overview / Tasks / Team map / Changes / More (with Routines first under More). (#377)

### Fixed

- Owners can find and restore archived routines and see their external IDs in the routine details.
- Platforms and Map show each agent's last activity and up to three current in-progress tasks. Agents with no recorded activity show "no activity yet".
- Approvals Reviews empty states (Waiting and other filters) and Overview “Needs your attention” at zero counts explain how the owner starts a review from a document in Projects and documents (`/projects`), and that agents can only reply.
- Passkey registration rate limits are kept per auth instance, so in-process tests no longer share one process-wide budget and trip `429 Too many requests` after about ten owner registrations.
- `/tasks` shows a true empty-state message when there are no tasks, counts only open and in-progress under "Open and in progress (N)", and keeps that label readable at 375 px. (#366)
- `/agents` empty state explains that agents appear once a platform is connected, and links to Platforms (`/connections`). (#367)
- `/tasks` filtered empty and `/agents` empty states give a next step; Overview “Open tasks” counts only open and in-progress tasks, matching the `/tasks` default view. (#386)
- Permanently deleting a role clears `task.reviewer_role_id` references, so purge no longer fails with a foreign-key error when the role was only a task reviewer. (#394)
- Dark theme Upcoming routine tiles use `--accent-ink` so text contrast meets WCAG AA (was 2.14:1 on `--accent-soft`). (#397)

## [0.12.1] - 2026-12-02

### Fixed

- The Overview Agents totals tile opens the Agents roster (`/agents`) instead of Platforms. (#350)

## [0.12.0] - 2026-12-01

### Added

- Tasks can store an optional structured GitHub issue link. `start` and `search` task rows include that link and `blocking_reason`. (#332)
- Task field changes record an immutable version. `versions` can list, read and compare a task line by line, while `rev` stays the conflict check. (#333)

### Changed

- Routine, role, project, document and rules updates record compact before/after values, and a portable export after audit pruning keeps only the retained log plus its gap marker. (#209)
- Routines, Approvals, and Tasks use one accessible one-row segment style and existing status totals. (#275)
- Task rows show project and status under the title, with a separate priority pill. On phones, New task floats above the tab bar. (#276)
- Task details group facts and actions separately and expose History in one tap. (#277)
- Approvals review cards show their target and a short preview, and open the reply editor only when requested. (#278)
- Kanban uses compact cards, colored lane headers, and a disclosure for revision-checked moves. (#280)
- The README records that Claude, ChatGPT, Hermes, Grok, Muse AI, Manus, and Gemini were verified live through Workspace on 30 Nov 2026. (#325)

## [0.11.0] - 2026-11-30

### Added

- Owners can associate a role with a project and reserve it for one named agent on a confirmed single-agent platform. Bindings survive workspace export and import. (#48)
- CI labels pull requests that change existing tests, add a skip or only, or lower coverage. (#196)
- MCP `summary` reads exact workspace counts, routine previews, review counts, and workload per visible role or agent without paging through tasks. (#237)
- MCP task reads include reverse dependencies, and search can opt in to prerequisite IDs for task results. (#238)
- MCP `versions` can list a role’s setup-notes history by role ID or slug. (#239)
- Added MCP directory package metadata and an OCI ownership label for the container image. (#247)
- The owner can compensate supported Log entries. MCP adds `rollback_event` and action, actor, and time filters for `changes`. (#264, #209)
- Owner audit Log records redacted auth, connection, backup, import/export and webhook receipts. The offline audit archive preserves rows before pruning and discloses retained-history gaps; portable exports omit auth receipts. (#265, #209)
- Agents & roles brings agent status, platform, role and workload together in a dashboard list. (#279)

### Changed

- The UI tree check rejects additional string-to-markup and string-to-code APIs, and requires callback-only timers. (#78)
- Publishing now requires a QA PASS status on the exact release commit. Hotfixes use an expedited QA check without bypassing the gate. See [release QA](docs/releases.md#release-qa). (#197)
- Search highlights follow the dashboard’s light and dark palettes. (#241)
- On screens below 900 px, Overview puts Tools near the top and uses the same destination icons as the main navigation. (#245)
- The dashboard uses navy dark surfaces, one contrast-safe violet accent across both themes, and filled, labelled status chips. (#269, #270)
- Primary workspace pages share a responsive header with its navigation icon, subtitle and actions. (#271)
- The desktop shell now has navigation icons, a pinned owner card, and a top bar for search and notifications. (#272)
- Overview now shows contrasting project progress, routine filter tiles, and a three-column desktop dashboard at 1200 px and above. (#273)
- Routines shows filterable status counts and a stable desktop table beside the inspector, with more informative cards on phones. (#274)
- Task details show parent and dependent links, claimant identity, the owner author, and archive and truncation indicators. (#282)
- Tasks shows agent assignments and priority in List and Kanban, filters by agent or archived role, and warns when matching tasks exceed the view limit. (#283)
- Project and agent previews show exact totals, identify hidden rows, and link to complete document, work, and activity lists. (#288)

### Fixed

- The Backups page describes the separate retention of pre-migration, pre-restore and pre-import copies. (#34)
- Rules summaries in Changes and Log now open the recorded rules set instead of the default rules. (#69)
- Map interactions from the workspace owner no longer merge with those from a role named `owner`. (#93)
- Import checks task and role parent hierarchies in linear time, keeping role depth limits unchanged. (#96)
- Shared buttons and button-style links use a consistent 44 px minimum tap-target height. (#244)
- On phones, Kanban switches directly to a status lane and keeps all status counts in reach. (#285)
- Item history shows newest events first, loads older pages without losing recent changes, and lists the author’s role only once. (#286)
- Archived agents are clearly marked, excluded from active role and map counts, and can be restored by the owner. (#287)
- On More, the three Theme buttons have 44 px tap targets and use the shared selected-state colors. (#313)
- A QA PASS comment records the release status for the named commit, and that PASS authorizes the squash commit when both commits have the same tree. (#323)

## [0.10.0] - 2026-11-29

### Added

- Tasks includes Kanban and Dependencies views alongside the list. Desktop Kanban keeps all status lanes in one horizontally scrollable row without widening the page. (#222, #231)
- Confirmed coordinators can use MCP `set_platform_roles`, `set_role_routing`, and `save_platform` to manage platform role permissions, task routing, and display names. (#240)
- MCP `get` can read agents and platforms, and MCP `search` can opt in to agent results with `types: ["agent"]`. Platform reads are restricted to the owner or a confirmed coordinator. (#236)
- The owner dashboard now includes Overview and Routines screens, plus authenticated `GET /api/owner/overview`, `GET /api/owner/routines`, and `GET /api/owner/routines/:id` endpoints.
- Roles and agents now show open and in-progress workload counts. Open work is counted for the addressee and in-progress work for the claimant. The owner-only aggregate is available at `GET /api/owner/workload`. (#223)
- Search the workspace from the owner dashboard across tasks, documents, roles, and agents. Matches are highlighted in both themes without changing shared MCP search results. (#224, #232)

### Changed

- Polished the owner dashboard: clearer Overview shortcuts and recent routine runs, more responsive routine lists and details, and simpler Approvals headings and review controls. (#233)
- MCP `save_agent`, `archive_agent`, and `restore_agent` apply the updated coordinator and routing-role rules, warn about privileged agents where applicable, and reject self-archive. Platform renames now record a workspace event. (#240)
- Overview is the new home page at `/`; the Map is at `/map`. The dashboard defaults to dark mode, with a theme setting under More.
- Approvals at `/changes` separates Reviews from unreviewed Changes. Existing `/reviews` links redirect to Approvals and retain their review filters and permalinks.

### Fixed

- The dashboard applies the saved theme before the first paint, preventing a dark-theme flash for users who selected light mode. (#233)
- Review reply drafts in Approvals stay in place when a filter refreshes the same thread.
- Muted archived and test Map cards meet WCAG AA contrast for the open-task count in dark mode. (#104)
- In light mode, open-task counts on archived and test roles in the Map remain legible against their badge backgrounds. (#104)
- A review comment remapped to a unique quote outside the usual window is accepted only when a neighbouring line has meaningful context (letters or numbers). A blank or punctuation-only neighbour is not enough. (#210)

### Upgrade

- Make a consistent local backup of the database before upgrading, for example with `cli backup` or with the container stopped.
- Upgrading from 0.9.0 adds no schema migration. Existing data is kept.
- Connected platforms will see 24 MCP tools instead of 21 (`set_platform_roles`, `set_role_routing`, and `save_platform` are new). If a client has cached an older tool list, disconnect and reconnect the connector so it loads the current tools.
- This release starts the 0.10.x stable line. From this release, 0.9.x and earlier are unsupported and receive no further patches. There is no grace period. To upgrade from 0.9.x: pin `WORKSPACE_IMAGE=ghcr.io/viktorermolov/workspace-mcp:0.10.0`, run `docker compose pull workspace` and `docker compose up -d --force-recreate workspace`. If you are on 0.8.x or earlier, read the 0.9.0 Upgrade notes first (and the 0.8.0 notes if you are on 0.7.x or earlier), then this section.

### Docs

- The stable line is 0.10.x from this release: that line receives only security and bug-fix patches, and 0.9.x receives no further patches. See `docs/releases.md`.
- The Grok connector guide no longer treats a live Grok connection as a remaining verification step. If Grok asks for client credentials, use the manual setup with the callback it shows. (#211)

## [0.9.0] - 2026-11-29

### Added

- A role marked as allowed to edit any item (the coordinator) can create and update agents over MCP with `save_agent`, and can archive and restore them with `archive_agent` and `restore_agent`. `save_agent` takes a full role list (there are no separate assign/remove tools). Create requires `idempotency_key`. There are 21 MCP tools (was 18). Decision 0006 is amended. (#206)

### Security

- The coordinator check for `save_agent`, `archive_agent` and `restore_agent` applies in every enforcement mode, including warning mode: the claimed role must be on the connection's confirmed allow-list, and a named agent must be allowed to take it; otherwise the call is refused and nothing is written. (#206)
- Roles with `edit_any` or `routes_tasks` cannot be assigned or removed over MCP; those stay owner-only in the dashboard. An agent that holds such a role cannot be archived or restored over MCP (the owner interface has no archive or restore action for agents). Permanent delete stays owner-only in the dashboard. Updates on a revoked platform are refused over MCP. (#206)

### Upgrade

- Make a consistent local backup of the database before upgrading, for example with `cli backup` or with the container stopped.
- Upgrading from 0.8.0 applies one additive migration (17, `agent-archived-at`) automatically, after a pre-migration backup. Existing data is kept. Agents have no archived state until one is archived.
- Connected platforms will see 21 MCP tools instead of 18. If a client has cached an older tool list, disconnect and reconnect the connector so it loads the current tools.
- This release starts the 0.9.x stable line. From this release, 0.8.x and earlier are unsupported and receive no further patches. There is no grace period. To upgrade from 0.8.x: pin `WORKSPACE_IMAGE=ghcr.io/viktorermolov/workspace-mcp:0.9.0`, run `docker compose pull workspace` and `docker compose up -d --force-recreate workspace`. If you are on 0.7.x or earlier, read the 0.8.0 Upgrade notes first, then this section.

### Docs

- The stable line is 0.9.x from this release: that line receives only security and bug-fix patches, and 0.8.x receives no further patches. See `docs/releases.md`.

## [0.8.0] - 2026-11-28

### Security

- The one-time setup code is no longer written to the service log, at first start or on restart. The log only says that no owner exists yet and that a code can be requested, and records (without the code) when one is issued. This brings the log in line with the documented policy that logs never contain codes. (#198)

### Changed

- `cli setup-code` and `cli recovery-code` now work while the service is running, with no stop and no restart: `docker compose exec workspace cli setup-code`. The command asks the running service over a local socket in the data directory (`run/admin.sock`, readable only by the service's user; no network port) and the code appears only in the operator's terminal. Asking again makes the previous unused code invalid. When the service is stopped, the commands issue the code from the database as before. Other administration commands (`backup`, `restore`, `verify`, `export`, `import`) still need the service stopped. See `docs/decisions/0011-setup-code-through-admin-channel.md`. (#198)
- The documentation (README, first-time setup, deployment, Raspberry Pi runbook, backups, security, CONTRIBUTING) and the setup page no longer tell the operator to read the code from the log or to restart the service for a new one. The Logging section of the security page covers the setup code. (#198)

### Upgrade

- Make a consistent local backup of the database before upgrading, for example with `cli backup` or with the container stopped. This release adds no schema migration. Existing data is kept.
- If you or a script read the setup code from `docker compose logs workspace`, use `docker compose exec workspace cli setup-code` instead. A code issued before the upgrade stays valid until it expires or a new one is requested.
- This release starts the 0.8.x stable line. From this release, 0.7.x and earlier are unsupported. Those versions write the one-time setup code to the service log (the issue fixed in #198, which ships in this release and is not backported to 0.7.x). To upgrade: pin `WORKSPACE_IMAGE=ghcr.io/viktorermolov/workspace-mcp:0.8.0`, run `docker compose pull workspace` and `docker compose up -d --force-recreate workspace`, and use `docker compose exec workspace cli setup-code` instead of reading the log.

### Docs

- The README has a Hosted early access section and an issue form for operators who would use a managed instance. Nothing is for sale yet; self-hosting stays free. (#200)
- This release starts the 0.8.x stable line: that line receives only security and bug-fix patches, and 0.7.x is unsupported from this release. See `docs/releases.md`. (#199)

## [0.7.0] - 2026-11-27

### Added

- A task's creator now hears when the task is closed. The first time a task moves to `done` or `cancelled`, a `task.closed` entry is written to the log for its creator, unless the creator closed it. A later close (done to cancelled, or reopened and closed again) writes no second entry. The creator sees it in `start` under `closed_tasks_you_created` (task, how it was closed, its current status, who closed it, a preview of the result), and the creator's role is woken with the existing `task.updated` webhook event. The creating agent is read from the log, so tasks created before this release are covered too. (#183)
- Comments on a closed task reach its assignee and its creator: `start` lists them under `comments_on_closed_tasks` (with `you_are`: `creator`, `assignee` or both), and the creator's role is woken with `task.commented`, as the task's role already was. The writer does not see its own comment there. Comments on open tasks are unchanged. (#183)
- Both lists in `start` are a session inbox: each item is shown once, by the next `start` of that platform, agent and role, even when `changes_since_previous_start` is paged. No new tools, arguments, rights or migrations; older connectors keep working without a reconnect. (#183)

### Changed

- A task of a role that several agents may take must name its agent. `save_task` that creates a task, or changes its role or `for_agent`, without an agent (`for_agent` left out, empty or `null`) for such a role is refused with `invalid`; the error names the role and its agents, and nothing is created or changed. A role with one agent gets that agent, and a role with no agents behaves as before. `for_agent: "*"` is the explicit "any agent of the role" and needs a role. The owner's task form follows the same rule and offers "any agent with the role". Other edits of an existing task are not re-checked. See `docs/decisions/0010-require-for-agent-on-multi-agent-roles.md`. (#181)

### Upgrade

- Make a consistent local backup of the database before upgrading, for example with `cli backup` or with the container stopped. This release adds no schema migration. Existing data is kept.
- Creating or re-addressing a task of a role that several agents may take, with no agent (`for_agent` left out, empty or `null`), is now invalid and refused. Pass the agent's slug in `for_agent`, or `"*"` for any agent of the role. `"*"` on a task with no role is invalid. `null` no longer means "any agent" for a multi-agent role.
- Existing tasks with no agent are unchanged by the upgrade and can still be edited. To address one, call `save_task` with its `id`, `rev` and `for_agent` (the owner, its role, or a coordinator role).
- Roles with one agent are still addressed to that agent automatically if you leave `for_agent` out. Older connectors whose tools have no `for_agent` keep working with no reconnect: those clients can still create and re-address tasks of a one-agent role, but a create or re-address for a role with several agents is now refused until they pass `for_agent`. `start` always returns `instructions.for_agent_rule`, so a client that already has the tools still hears the rule.

## [0.6.2] - 2026-11-27

### Fixed

- Re-authorizing a platform no longer drops the previous client's tokens at the consent screen. The rebind (switching the accepted client, revoking previous grants, and recording the transfer) waits until the new client completes the authorization-code exchange. Until then the previous access and refresh tokens keep working. A second consent for the same platform, or several new clients from repeated attempts, replaces the pending bind instead of stacking rebinds. After Approve, the consent page shows a continue link and hides the Approve button, so a page that stays open (for example on iPhone, when the platform's app is installed) is not left in an approvable state. (#189)

### Upgrade

- Upgrading from 0.6.1 applies one additive migration (16, `pending-client-bind`) automatically, after a pre-migration backup. Existing data is kept.
- Make a consistent local backup of the database before upgrading, for example with `cli backup` or with the container stopped.
- After the upgrade, reconnect a platform as usual from the product and approve the consent screen. The previous connection stays in use until the product finishes the authorization-code exchange. If you reconnect from Safari on iPhone and the product's app is installed, the phone may open the app and leave the consent page on screen: do not press Approve again. If access does not complete, long-press the continue link and open it in Safari. These iPhone steps follow Apple's documentation for choosing the browser instead of the app, and have not been tested on a real iPhone. See [Connecting Grok](docs/platforms/grok.md#reconnecting).
- Upgrading from 0.6.0 applies migrations 15 and 16.
- Upgrading from 0.5.0 applies migrations 14, 15 and 16.
- Rollback to 0.6.1, 0.6.0 or 0.5.0 is possible only by restoring the pre-migration backup.

## [0.6.1] - 2026-11-27

### Fixed

- Re-authorizing a product while the original platform is still in use no longer treats an empty same-type duplicate as a matching candidate, so the consent screen does not push the owner toward a third platform. Only platforms with agents or owner-confirmed roles count as matches. When exactly one such platform matches, it is continued automatically, and any empty same-type duplicate (no agents, no roles, no journal besides its own approval) is archived in the same step. The consent screen says that empty platform will be archived. A duplicate that is configured in any way is never touched automatically. The owner can undo the transfer, including the archive, from Platforms. (#178)
- An empty same-type duplicate that was already created while the original was still in use is archived by migration 15 when the pair is unique and the duplicate has no agents, no roles, and no journal besides its own approval. The original platform and its tokens are not changed. The duplicate's unused consent and grants are revoked so that client cannot obtain a token. An empty consent row is not treated as configuration. A lone platform, with or without an agent, is left as it is. The owner can undo the archive from Platforms; that undo restores the empty platform and does not drop the original's tokens or change its approval time. (#178)
- A task addressed to an agent, or claimed by a named agent, can no longer have its status, result, blocking reason or role changed, be reopened, archived, or re-addressed (including clearing the addressee or addressing someone else), except by the addressee, the owner, or a coordinator re-addressing it. This holds in both warn and enforce mode. The refusal uses the same wording as claiming the task. Re-addressing a claimed in-progress task clears the claim so the new addressee must claim it before continuing. (#180)

### Changed

- Before 1.0, a breaking change is a minor version, a fix without new functionality is a patch, and 1.0.0 is released only on the owner's explicit decision. The README and [0008](docs/decisions/0008-semver.md) follow this rule. (#181)

### Upgrade

- Upgrading from 0.6.0 applies one migration (15, `repair-empty-active-duplicates`) automatically, after a pre-migration backup. Existing data is kept.
- Make a consistent local backup of the database before upgrading, for example with `cli backup` or with the container stopped.
- After the upgrade, an empty same-type duplicate that was left in place because the original was still in use is archived when the pair is unique and the duplicate has no agents, no roles, and no journal besides its own approval. The original platform and its tokens are not changed. The owner can undo the archive from Platforms → “Undo last client transfer” without dropping the original platform's tokens or changing its approval time. Anything that is not a unique empty duplicate is left as it is and recorded in the log.
- Upgrading from 0.5.0 applies migrations 14 and 15. Migration 14 still binds a unique later empty duplicate when the original was unused after that duplicate was approved; migration 15 then archives a leftover empty duplicate of a still-used original, as above.
- Rollback to 0.6.0 or 0.5.0 is possible only by restoring the pre-migration backup.

## [0.6.0] - 2026-11-27

### Fixed

- Approving the same product again no longer creates a second, empty platform. The original platform keeps its agents and confirmed roles, and the new OAuth client is bound to it when it is clearly the same client; otherwise the consent screen asks whether to continue a platform or start a new one. A revoked platform is not offered. The owner can undo the last client transfer (a re-auth bind or a merge performed by migration 14) from Platforms; tokens issued before the undo stop working for both clients. Migration 14 repairs an existing one-to-one duplicate (the later empty platform is archived, the live token is kept, `approved_at` is not bumped) after the usual pre-migration backup. (#174, #176)

### Upgrade

- Upgrading from 0.5.0 applies one migration (14, `repair-reauth-duplicate-connections`) automatically, after a pre-migration backup. Existing data is kept.
- Make a local backup of the database before upgrading.
- After the upgrade, a later empty platform that was created by reconnecting the same product is merged into the earlier configured one when the pair is unique and the original was unused after the duplicate was approved. Anything ambiguous is left as it is and recorded in the log.
- Reconnecting a platform from the product still opens the consent screen. When the client is the same type as exactly one active platform, the screen says it continues that platform. Otherwise you choose to continue a platform or start a new one (the default).
- Undo a client transfer (a re-auth bind or a merge performed by migration 14) from Platforms → “Undo last client transfer”. Access and refresh tokens issued before the undo stop working for both clients; each client gets new tokens only through a fresh consent.
- Rollback to 0.5.0 is possible only by restoring the pre-migration backup.

## [0.5.0] - 2026-11-27

### Added

- `search` takes `for_agent`: only tasks addressed to that agent or taken by it. Task results show `for_agent` when the task is addressed. The `agent_missing` warning now also says what to do when the client's tools have no `agent` argument: the connector holds the tool list from before agents existed and has to be reconnected. (#165)
- A platform that runs one agent can say so. On the Platforms screen, under a platform with exactly one agent, the owner ticks "is the only agent on this platform"; a call that names no agent then counts as that agent: `start` returns its work, writes are recorded under it, and its roles apply instead of the platform's whole list. It is off by default and switches itself off when an agent is added to, moved to or from, or removed from the platform, so nothing is recorded under the wrong agent. Migration 13 adds the mark. (#164)
- `start` by agent name alone: with `agent` and no `role`, an agent gets the instruction, open tasks, waiting owner comments, review comments, routines and last checkpoint of every role it may take, in one call (`instructions.role_instructions`, `data.my_roles`, `data.last_checkpoint`). An agent with one role gets what `start` with that role returns. Passing `role` still narrows to one role. (#162)

### Changed

- README explains platforms, agents and roles. The instruction to paste into a platform now has two texts: for a platform with agents the bot starts with its agent name alone, and for a platform without agents with its role. The typical session in the tools reference starts by agent. (#166)

### Fixed

- The first `start` by agent name alone continued from the platform's role-less marker instead of the marker of the role the bot had been starting with, so changes were shown again or `changes_since_previous_start` was `null` and they were never shown. It now continues from the marker of the agent's role; for an agent with several roles from the oldest of their markers, so nothing is skipped and a change already seen under one role may be shown once more. (#172)
- Two agents of one role on one platform shared the marker for "changes since your previous start", so the first to call `start` used up the changes for the other. A named agent now has its own marker; its first `start` by name continues from the platform's marker for the role. (#162)

### Upgrade

- Upgrading from 0.4.1 applies one additive migration (13) automatically, after a pre-migration backup. Existing data is kept.
- Nothing changes for a bot until you act: `start` with a role works as before, and the one-agent mark is off for every platform.
- To let a bot start by name alone, give it the new text from `docs/agent-instruction.md`. A client that connected before 0.4.0 has to be reconnected to see the `agent` argument.
- If you tick "is the only agent on this platform", calls from that platform that name no agent are checked against that agent's roles instead of the platform's whole list. With enforcement on, a write under a role the platform has and the agent does not is then refused.
- A named agent's first `start` after the upgrade continues from the platform's marker for its role, so no change is skipped. An agent with several roles that starts by name alone continues from the oldest of their markers and may see once more a change it already saw under one of them.
- Rollback to 0.4.1 is possible only by restoring the pre-migration backup.

## [0.4.1] - 2026-11-27

### Fixed

- Upgrading from 0.3.1 or earlier could skip an agent without a message: migration 8 gives a second connection with the role `builder` the agent slug `builder-2`, and when that was also the slug of another role's agent, one of the two was dropped. Migration 12 adds the skipped agents under a free slug (`builder-2-1a2b3c`). It leaves a workspace alone once the owner has added, changed or removed any agent, and a connection whose role list was confirmed after the upgrade, because a missing agent there may be intended. Role checks were never affected. (#154)
- A misspelled tool argument is no longer dropped in silence. Every tool used to accept arguments it does not have and answer as if they were not there, so `search` with `statuses` instead of `status` returned tasks in every status. A write with an unknown argument is now refused before anything changes (`invalid`, with the argument, the likely intended name and the tool's arguments). A read is answered without it and carries an `unknown_arguments` warning. **A bot that passes a stray argument on a write will now get an error** instead of a quiet success. (#157)

### Upgrade

- Upgrading from 0.4.0 applies one additive migration (12) automatically, after a pre-migration backup. It adds agents only where migration 8 skipped one; on a workspace where the owner has already changed agents it does nothing.
- **Check your bots before upgrading:** a write that passes an argument the tool does not have is now refused. A bot that sends a stray or misspelled argument (for example `role` instead of `claimed_role` on `reply_review_comment`) got a quiet success in 0.4.0 and gets an `invalid` error in 0.4.1; the error names the right argument.
- Rollback to 0.4.0 is possible only by restoring the pre-migration backup.

## [0.4.0] - 2026-11-26

### Added

- A coordinating role can hand tasks to agents. On the Platforms the owner marks roles that may address tasks to agents; such a role may set or change `for_agent` on a task of any role, in a call that changes nothing else, and the agent must be able to take the task's role. It is narrower than "may edit any item" and, like it, cannot be granted through MCP. Migration 11 adds the mark. (#148)
- An agent has a page of its own (`/agents/<slug>`): the platform it runs on, the roles it may take, the open tasks addressed to it, other tasks it has taken, its own last checkpoint and its 20 most recent changes. The agent's name links to it from the Map, a role page and the Platforms. Owner only (`GET /api/owner/agents/:id`). (#130)
- Agents: a named bot on a platform (a connection) with the roles it may take. One platform can host several agents, and one role can be taken by agents on different platforms. The owner adds, edits and removes agents under each platform on the Platforms; `start` lists them (`data.agents`), and MCP cannot change them. On upgrade, migration 8 creates one agent for each active connection and each active role the owner has confirmed for it; a role a connection only claimed in a call, or that is only suggested, is not granted, and a connection with no confirmed roles gets no agent until the owner adds one (#138). Checks on writes are unchanged. A zip export carries agents with their roles and without their platform, because connections are never exported; after an import they wait under "Agents without a platform" on the Platforms until the owner attaches each to a platform (#146). (#107)

- Agents name themselves: `start` and every write tool take an optional `agent` (the agent's slug). The server checks that the agent runs on the calling platform and may take the named role, and records the agent in the log, version history, task comments, review replies and checkpoints, so two agents with the same role on one platform are told apart (`Grok: ada as developer`). A named agent answers with its own role list, which is always inside the list confirmed for its platform: the owner can give an agent only roles confirmed for the platform, and a role taken off the platform is taken off its agents (#140). A wrong agent or role is a warning in warning mode and `forbidden` with enforcement on. Calls that name no agent keep working. Migration 9 adds the `agent` column to those records. (#110)
- A task can be addressed to one agent besides its role: `save_task` takes `for_agent` (an agent that may take the task's role, or `null` for any agent with the role), and the task form in the web interface has a "For agent" field. An agent that names itself in `start` sees the role's tasks addressed to it first, then those addressed to nobody, and not those addressed to another agent; `claim_task` by a different named agent is a `conflict`, and a claim records the agent. `start` also returns the agent's own last checkpoint, with `newer_checkpoint_by_another_agent` when another agent of the role wrote a later one. Callers that name no agent see everything, as before. Removing an agent leaves its tasks with the role. A zip export keeps a task's addressee (#146). Migration 10. (#116)
- Owner comments reach the responsible agent in two more places. `start` with a role lists `owner_comments_waiting_on_tasks`: open tasks of the role where the last comment is the owner's (up to 10; an agent's `comment_task` clears it). And the owner can comment on a routine (`target_type: "routine"`, field `item`, no line range): the routine's role sees it in `start` and in `get`, answers with `reply_review_comment`, and the owner resolves it, as with comments on an instruction. The web interface has no form for routine comments yet. (#118)

### Fixed

- An agent's short name (slug) stays with it for good, because the log, checkpoints and claims are recorded under it: it can no longer be changed, and the slug of a removed agent that has history is not given to a new one. A name with no Latin letters or digits (for example in Cyrillic) no longer becomes `agent`, `agent-2`: the owner types a short name, and the form on the Platforms has a field for it. `start` with `agent` lists only the roles that agent can really use. (#141)
- A task addressed to an agent could be claimed by a call that named no agent, from any platform. Only the addressee can claim it now; the owner still can. (#139)
- A document opened from Projects, an older version on the History screen and comments on a task page are rendered as Markdown instead of showing the Markdown source. They use the same built-in renderer as the reading pages. (#124)

### Changed

- The web interface calls a connected AI platform a platform everywhere: the Connections screen is now Platforms (same address, `/connections`), and its texts and the consent screen say "platform". (#147)
- The instruction to paste into a platform and the Grok page tell a bot to pass `agent`, and say how to add agents under a platform. A new page covers connecting any other MCP client. (#145)
- The **Map** lists each role once. The grid of role cards under the tree is gone; a tap on a role in the tree opens its page, which now also has a **Works with** section (declared links and recorded hand-offs in both directions, and who reports to the role). With seven roles the Map on a phone is under three screens instead of seven. "1 open task has no role" is now grammatical. (#134)
- Project and task pages read first, like documents and roles. A project shows its focus, where work stopped, repositories and the description rendered as Markdown; a task shows its status, role, addressee, project, due date, what it waits for, and the description and result rendered as Markdown. The form is behind **Edit**; an item that was just created stays in the form. (#132)
- A role page reads first. It shows the role's area, the agents that take it and their platforms, the instruction rendered as Markdown, its open tasks, its routines and its last checkpoint; the form is behind **Edit**. Each routine has a **Comment** button, so the owner can now comment on a routine in the interface, see the role's answer and resolve it. A role that was just created stays in the form. (#128)
- **Projects and documents** starts with a "Rules and instructions" section: the working rules, other rules sets and every role's instruction, each opening on its reading page. They are still under More as well. (#126)
- The **Map** shows who runs where: at the top, each active platform with its agents and the roles each may take; on every role card, the agents that may take it and their platform. The role cards now follow the order of the tree instead of the alphabet. The tree itself is unchanged. (#122)
- The **Changes** screen groups what happened to one item into one card (a task that was created, assigned and claimed is one card with three lines, oldest first), so the feed is about half as long. Edits to working rules and role instructions still come first, each on its own. On desktop the sidebar is split into the main screens, **Content** and **Settings**. (#120)
- Tool responses are smaller. Every MCP response is compact JSON without indentation. **Breaking for a bot that reads the field:** `start` lists archived roles by slug only (`data.archived_role_slugs` replaces `data.archived_roles`; the slug is what stays reserved, and the conflict error still gives the id), and events in `changes_since_previous_start` leave out fields that are empty. Clients that read `data.archived_roles` must switch to the new field. (#114)
- The brief and decision record 0006 define platforms, agents and roles as three separate things, and the order in which agents are delivered. (#106)
- Decision record 0006 also records how the decision was reached: what the review found, which proposals were withdrawn and why, and what a reviewer should check. (#111)
- Decision record 0006 ends with what was delivered, by issue and pull request, where the result differs from the plan, which existing tests changed and what is not done. README and the architecture page say 18 tools, not 16. (#136)

### Upgrade

- Upgrading from 0.3.1 applies four additive migrations (8–11) automatically, after a pre-migration backup. Existing 0.3.1 data is kept.
- **Breaking:** `start` returns `data.archived_role_slugs` instead of `data.archived_roles`. In `changes_since_previous_start`, empty event fields are omitted. MCP responses are compact JSON (no indentation).
- A bot that passes `agent` acts only in that agent's roles. Migration 8 creates one agent for each confirmed platform+role pair; a platform without a confirmed list gets no agents until the owner adds one.
- Rollback to 0.3.1 is possible only by restoring the pre-migration backup: 0.3.1 will not open a database that 0.4.0 has migrated.

## [0.3.1] - 2026-11-26

### Fixed

- The Map graph is redesigned as a vertical tree of rectangular role cards (full role name and open-task count), so the reporting hierarchy reads top to bottom and fits the screen width on phones (~375–430px) and desktop with no horizontal scrolling of the page or the graph. Cards stretch to the available width; deep trees indent less. Reporting lines run down the left side; declared links (solid) and recorded interactions (dashed) are arrows in a narrow gutter on the right. The biggest real tree comes first, and roles named `[TEST] …` are dashed and placed after every real role, so they no longer become the visible roots that push the team off-screen. The old circle nodes, 14-character labels and fixed 160px column forest are removed. (#102)

## [0.3.0] - 2026-11-26

### Added

- Agents can set or clear the local role label on a mirrored GitHub issue with `set_issue_role` (by id, or by repository and number). Nothing is written to GitHub. The owner can set a default role for newly synced issues of a repository, and a list of roles allowed to assign labels on that repository, on the GitHub screen. Existing issues are left unchanged until someone sets them explicitly.
- A role can have an optional "reports to" parent (`parent_id`). The Map page lays roles out as a reporting tree instead of a circle: solid lines are reporting and declared links, dashed lines are recorded interactions. Node cards list open tasks and routines. Import restores the parent in a second pass, including when the parent was created later; a missing parent, a cycle, a parent from another workspace, or a reporting line whose ancestor depth plus subtree height would exceed 16 is rejected and the import is rolled back. An archived parent is rejected only when the parent actually changes. `save_role` does not run the reporting-line permission check when `parent` is omitted or is `null` and unchanged. Reparenting is rejected when the new parent's ancestor depth plus the height of the moved subtree would exceed 16 levels.
- Review comments on reading pages (`/reviews`, and a pane on `/read/…`): the owner comments on a block, a bot replies with `reply_review_comment`, and the comment can be marked answered or resolved. Comments re-anchor when a new version is saved (exact quote, line map, then a fuzzy window), or become `outdated`. Re-anchoring compares context the way it is stored (including the separating newline), a fuzzy tie picks the hit nearest the old line, and a unique occurrence outside the window is accepted when at least one adjacent line matches; `ctx_after` is stored after a truncated quote, and quotes no longer keep a trailing `\r` on CRLF text. `setup_notes` has an append-only history starting at this upgrade; comments on that field point at a history row. `start` lists the 10 oldest open comments a role is responsible for; `get` and `search` cover `review_comment`. A `review.commented` webhook is sent to every active role with `edit_any` (and to the responsible role for other targets); if there is no such role, nothing is sent. The comments migration is id 6. Re-anchoring stays within the 500 ms write-lock budget even when a short quote repeats through a 200k document. Forbidden status changes write a `role_check` audit row (a `rejected` row is recorded after the transaction so it survives the rollback).
- A Reading section in the owner interface renders working rules, other rules sets, role instructions and setup notes, project descriptions and documents as Markdown (`/read`, `/read/rules`, `/read/rules/:id`, `/read/role/:id`, `/read/project/:id`, `/read/document/:id`, and `?v=N` for an older version). History and compare reuse the existing version APIs. Each edit screen has a Read link, and each reading page has an Edit link. The pages are owner-only; there is no public share route. The default `GET /entity/rules` response now also lists every rules set (`sets`) so the index can group them; there is no new owner route.
- A built-in Markdown parser (`ui/src/markdown.ts`) turns text into Preact elements only. Raw HTML is shown as text, images become links, and only `http`, `https`, `mailto` and same-origin `/` paths are clickable. `scripts/check-tree.sh` fails if the interface uses `innerHTML` or similar insertion APIs.

### Changed

- The Map page no longer uses a circular layout or hides the graph when there are more than 16 roles; the tree scrolls inside its own container.
- Zip export and import include the local GitHub mirror (`github_repo` with `default_role_id`, `github_repo_assigner`, and `github_issue` with its role label) so those settings and labels survive a move. The encrypted GitHub token in `github_config` is still excluded; reconnect GitHub after import. Import rebuilds the search index for those issues (title, body, and `full_name#number`). A workspace that already has a GitHub mirror is not treated as empty, so a second import is refused with the usual conflict message instead of a unique-constraint error. A default role, assigner role, or issue role that is not in the import is rejected with a clear error and rolled back.

### Fixed

- A rejected role check is still recorded in the owner diagnostics after the write transaction is rolled back.
- The Map no longer draws an agent that claimed the role "owner" as the owner; only a real owner session or owner connection is shown as owner.
- In warning mode, `claim_task` with an unknown `claimed_role` and no `role` now proceeds with a warning instead of failing with `not_found`.
- `GET /api/owner/connections` no longer writes a suggested role list. Suggestions are still shown from that connection's history until the owner saves or confirms the list, or turns on enforcement.
- Saving a connection's role list without confirming it now records a log event, including when the list was already empty.
- Import now inserts rows without a parent first and sets parent links in a second pass, so a task whose parent was created later imports successfully. A parent missing from the import or a cycle is rejected as invalid and the import is rolled back.
- The owner change feed now sets `versioned.id` to the rule set's id, so a History link for a named or project rules set opens that set instead of the default working rules.
- Documentation now states that the deprecated `role` synonym on `claim_task` and `checkpoint` is accepted in both warning and enforce modes, and that a connection added after enforcement is on cannot write until the owner confirms its role list.

## [0.2.0] - 2026-11-26

### Added

- Each OAuth connection has an allow-list of roles, set by the owner on the Connections screen. An agent write must name `claimed_role`; the server checks that the role exists, is not archived, and is on that connection's confirmed list. Several bots can share one connection and still sign their edits with their own role names.
- A role may edit items that belong to it. The owner can mark selected roles as allowed to edit any item. The log and the Changes screen show who made a change and whose item it was.
- Role checks start in warning mode after an upgrade: writes still succeed, and the response includes a warning. The owner turns on enforcement from Connections, after confirming each active connection's list (or with an explicit, recorded override). A list suggested from a connection's own history is a draft and has no effect until it is confirmed.
- Projects can have an optional owning role (`owner_role`).
- Multiple titled rules sets per member (`id`, unique `slug`, `title`, optional `project`). Existing `get` / `update_rules` / `start` calls without the new arguments still return or update the default working-rules set. `start` takes an optional `project` and, when given, includes `project_rules` that supplement the global working rules. There is no separate "active" test set: attach a set to a `[TEST]` project instead.
- Routines are a first-class entity: name, owning role, schedule, timezone, status (`enabled` / `paused`), optional external platform id, and last run time and result. `save_routine` creates and updates them; `start` lists all routines and, for a given role, that role's routines; `get` and `search` cover them too. The server stores this information; it does not run the schedule.

### Changed

- `claimed_role` is required on every agent write once enforcement is on, including `save_routine`. On `claim_task` and `checkpoint`, `role` still names the item; using `role` as the author when `claimed_role` is omitted is deprecated and will be removed later. Until then, the old calls are accepted in both warning and enforce modes, checked against the confirmed list, and return a deprecation warning.

### Fixed

- A slug conflict with an archived role now says the existing role is archived and gives its id. `start` lists archived roles separately under `archived_roles`, so the reserved slug is visible without waiting for the error.
- Passing the version-history number (`version`, `working_rules_version`, `instruction_version` or `description_version`) as `rev` now fails with a conflict that names both counters, instead of a generic "changed by someone else" message.

## [0.1.0] - 2026-11-26

The first release.

### Added

- Licensed under AGPL-3.0-only. The web interface (**More**), `/healthz` and the MCP server information link to the source code (`SOURCE_URL`).
- Storage in one SQLite database: working rules, roles with typed links and setup notes, projects, Markdown documents, tasks with hierarchy, dependencies and comments, checkpoints, and the log. Full-text search with FTS5.
- Immutable versions of working rules, role instructions, documents and project descriptions, with line-by-line comparison and rollback.
- A remote MCP server over Streamable HTTP with 15 tools and the `start` entry point. It is stateless, with annotated tools, optimistic concurrency, idempotent creates and atomic task claims.
- A built-in OAuth 2.1 authorization server (better-auth). It supports Client ID Metadata Documents, dynamic client registration and manually created clients, with PKCE S256, resource-bound tokens, rotating refresh tokens, revocation and RFC 9207 `iss`. It also records diagnostics for every authorization step.
- Owner sign-in with passkeys. One-time setup and recovery codes are available only on the host.
- A web interface: map, tasks, projects and documents, changes since the last review, GitHub, log, working rules, connections, webhooks, backups and export, passkeys. It is phone first, with light and dark themes.
- A read-only GitHub issues mirror with role labels.
- Per-role wake-up webhooks, signed and coalesced, with retries, a delivery log and blocking of internal addresses.
- Consistent backups, offline restore, and a backup before every migration. The service refuses to start on a database from a newer release.
- Versioned export to Markdown and JSON with checksums, and import.
- A Docker image for amd64 and arm64 and Docker Compose with an optional Cloudflare Tunnel service.
- A release pipeline: the first `master` push that the release workflow processes while `package.json` names an unreleased version with a changelog section releases that commit. It runs the full CI on it, publishes the tested multi-arch image to GHCR signed with cosign and with SBOM and provenance, moves `latest` only for the highest version, and creates the `vX.Y.Z` tag and a GitHub Release from this changelog. CI and every release also upgrade the previous release's image to the new one with data in place.
- Versions and compatibility rules for 0.x in the README.
- Documentation: deployment, a Raspberry Pi runbook, first-time setup, guides for Claude, ChatGPT and Grok, tools, configuration, webhooks, backups, the security model and architecture.
