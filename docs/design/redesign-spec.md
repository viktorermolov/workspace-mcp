# Workspace MCP owner dashboard: redesign spec

> **Superseded in part (decision 0014).** [Decision 0014](../decisions/0014-agents-work-types-orchestrator.md) changed the dashboard after this spec was written: Home is now a board of open tasks grouped by agent, with stuck-task flags; the navigation is Home, Inbox, Tasks, Documents, Activity and Settings (Documents, Activity and Settings under **More** on a phone); Team, Routines and Personal open by address only; agents, the orchestrator and stuck-task thresholds are set under **Settings**; project stages, versions, workload, checkpoints and document sync status are no longer shown. The current pages are described in the [README](../../README.md#web-interface). This spec is kept as the record of the redesign.

Status: designer draft for #440, UX-reviewed 2026-12-08 (must-fix changes applied, listed at the end; review in `ux-review.md`). The owner decided the open points on 2026-12-08 (section 6); the spec below follows those decisions. Next steps: implementation slice by slice (section 5), then a UX check of the built result. Order and progress: [`docs/roadmap.md`](../roadmap.md).

Basis: the current code at `master` 75eee25 (`ui/src`, `src/web`, `src/domain`, `src/db/schema.ts`), issues #439–#444, #355, #365, #368–#370, #290, and the owner's mockups in the owner's design folder (8 images, not in the repository). The mockups show intent. Their revenue, KPI, ROI, trend and percentage figures are illustrative and are not used. Finance and KPI are out of scope.

Marking used below:
- **[exists]**: the server already returns this.
- **[new API]**: the data is in the database, but no owner endpoint returns it in this shape.
- **[new data]**: needs a migration and an MCP or owner write path.

---

## 1. Principles

1. **One place for each job.** "What needs me" is Inbox. "How is each project doing" is Projects. "What are agents doing" is Team. "My personal matters" is Personal. Home summarises all four and links into them.
2. **No view modes.** No Kanban, no dependency graph, no List/Board switch, no tab switch between two halves of a page. A page is one scrolling column of sections in a fixed order. Where a list is long, it has **filters with plain names** ("Status", "Project", "Agent", "Show archived"). Filters never change the layout, only what is shown.
3. **Label = page title.** Every nav item, tile and link opens a page whose `h1` is exactly that label (#365).
4. **Phone first, for reading and for editing.** The owner works mostly from the phone, editing included. Every status, count, comment box and form works at 375: a form's errors show next to the field and again just above its Save button, so they are visible where the owner taps; a form with unsaved input asks before the owner leaves it. Desktop gets more columns, not more functions.
5. **Say who and when.** Every item that an agent changed says which agent (name and platform) and how long ago. Agents are "Ada (Grok)", not a connection id.
6. **Only real numbers.** Counts come from the server. No trends, deltas or percentages that the server does not compute. Progress is `done / (open + done)` as today.
7. **Calm by default, loud only when needed.** Colour carries state (blocked, failing, waiting for you). Everything else is neutral.

---

## 2. Information architecture

### 2.1 Destinations

| Destination | Path | Page title (h1) | Replaces |
|---|---|---|---|
| Home | `/` | Home | Overview |
| Inbox | `/inbox` | Inbox | Approvals (`/changes`, `/reviews`), Overview "Needs your attention", task "Mine" scope |
| Projects | `/projects` | Projects | "Projects and documents" (projects part), Company portfolio (#355) |
| Project | `/projects/:id` | project name | Project page |
| Tasks | `/tasks` | Tasks | Tasks list (List, Kanban and Dependencies views) |
| Task | `/tasks/:id` | task title | Task page (Details, Checklist, History tabs) |
| Team | `/team` | Team | Agents & roles (`/agents`, `/roles`), Team map (`/map`) |
| Agent | `/agents/:slug` | agent name | Agent page |
| Role | `/roles/:slug` | role name | Role page and `/read/role/:id` |
| Routines | `/routines` | Routines | Routines |
| Documents | `/documents` | Documents | Documents & rules hub, Reading (`/read`), "All documents" part of Projects and documents |
| Document | `/documents/:id`, `/rules`, `/rules/:id` | document title | Document page and `/read/*` |
| Personal | `/personal` | Personal | new (#442) |
| Activity | `/activity` | Activity | Log (`/log`) |
| Search | `/search` | Search | Search |
| Settings | `/settings` | Settings | More (settings part), Appearance, This server |
| Platforms | `/settings/platforms` | Platforms | `/connections` (platform list and per-platform roles) |
| Agent access | `/settings/access` | Agent access | Role enforcement, edit-any and routes-tasks cards on `/connections` |
| GitHub | `/settings/github` | GitHub | `/github` |
| Webhooks | `/settings/webhooks` | Webhooks | `/webhooks` |
| Export and backups | `/settings/data` | Export and backups | `/data` |
| Passkeys | `/settings/passkeys` | Passkeys | `/passkeys` |
| More (phone only) | `/more` | More | More |

Old paths redirect with `history.replaceState` so bookmarks keep working: `/changes`, `/reviews` → `/inbox` (`?tab=changes` → `/inbox#changes`, `#<comment id>` kept); `/agents`, `/map` → `/team`; `/roles` → `/team#roles`; `/log` → `/activity` (query kept); `/read` → `/documents`; `/read/rules[/:id]` → `/rules[/:id]`; `/read/role/:id` → `/roles/:id`; `/read/project/:id` → `/projects/:id`; `/read/document/:id` → `/documents/:id`; `/connections`, `/github`, `/webhooks`, `/data`, `/passkeys` → their `/settings/...` path; `/history/...` stays (opened from a page's "Version history" link). The server generates no dashboard links today (checked `src/`), so redirects cover only bookmarks and e2e. Each redirect ships in the slice that builds its destination: until then the old path keeps working. In particular `/read/*` redirects ship with the Documents slice, because before it `/documents/:id` opens the editor, not the rendered text.

### 2.2 Desktop navigation (1280 × 800)

Left sidebar, 232 px, fixed. Items are 40 px tall, so the full list plus brand and owner card fits in 800 px with no inner scroll (fixes #369).

```
[mark] Workspace
─────────────
Home
Inbox            (badge)
Projects
Tasks
Team
Routines
Documents
Personal
─────────────
Activity
Settings
─────────────   (pinned bottom)
[SO] Sam Owner · Owner   → /settings/passkeys
```

Until its slice ships, a destination is either absent from the nav (Personal) or opens the existing page retitled to the nav label (section 5, slice 3).

Top bar (inside the content area, 56 px): search field "Search tasks, projects, documents…" with `⌘K / Ctrl K`, Inbox bell with the same badge, owner avatar. No breadcrumbs except the back link on detail pages (section 3 conventions).

### 2.3 Phone navigation (375 × 812)

Bottom tab bar, 5 items, 64 px plus safe area, always visible at the viewport bottom:

```
Home | Inbox (badge) | Projects | Team | More
```

Top header per page, 52 px: page title on the left, search icon on the right (opens `/search`). Detail pages show "‹ {parent}" instead of the title row and keep the search icon.

More (`/more`) is a plain list, each row with icon, label and one-line description:

| Label | Description |
|---|---|
| Tasks | Every task, with plain filters |
| Personal | Personal matters your assistant handles |
| Routines | Scheduled work and its last runs |
| Documents | Working rules, role instructions and documents |
| Activity | Everything that changed, and who did it |
| Settings | Platforms, agent access, backups, sign-in |

Why these four tabs: on the phone the owner checks what is waiting (Inbox), where projects stand (Projects) and edits agents and roles (Team), which is the editing done most often. Tasks is the first row of More, and every task is also one tap away from Inbox, Home and its project. Personal is reached from Home and More. (Owner decision, 2026-12-08.)

### 2.4 What was removed or merged, and why

| Removed or merged | Why |
|---|---|
| Kanban view (Tasks) | Owner does not use it; drag-free "Move" duplicated the status field. Status is changed on the task page or with the row's status menu. |
| Dependencies view (graph) | A third mode with an unclear name. Dependencies are shown where they matter: "Waits for …" on the task row and "Depends on" / "Blocks" on the task page. |
| All / Mine switch (Tasks) | "Mine" meant tasks marked for the owner; they now live in Inbox under "Tasks for you". |
| Reviews / Changes tabs (Approvals) and the Waiting/Open/Answered/Resolved/All chip bar | One Inbox page with fixed sections; resolved threads move to a link at the bottom. Fixes #370 and the double meaning of "Changes" in #365. |
| Agents / Roles tabs | One Team page with both sections. |
| Team map (graph page) | Its platform list moves to Team. The reporting line is shown as indentation in the Roles list. Recorded interactions (dashed arrows) are replaced by "Requests between agents" (#444), which says who asked whom and what is waiting. |
| Reading (`/read`) and Working rules as separate nav items | A document or role page renders its text by default; "Edit" switches that one page to the editor. One place to read, one place to edit. |
| "Projects and documents" page | Split: Projects (portfolio) and Documents. |
| More as a desktop nav item | Desktop shows every destination; More exists only on the phone. |
| Overview "Tools" card | It repeated nav items. |
| Workspace totals tiles (Projects 6, Agents 22, Routines 18) | Totals do not ask for action. Home tiles show actionable counts instead (Open tasks, Blocked, Waiting for you, Failing routines). |
| Mockup items not built: Finance & KPI, Infrastructure, Mail & calendar, Company "Resources" | Out of scope now (finance, KPI) or not data this service keeps (server health, mail). A server-admin agent's work shows up as its tasks, routines and documents, like any agent. |

### 2.5 Inbox badge

Badge count = the number of items in the Inbox **Needs you** group (3.2), exactly, so the number the owner sees equals what is listed first:
- tasks for you where an agent spoke last (3.2, 1);
- tasks with an agent reply after the owner's last comment (3.2, 2);
- review threads with an agent reply waiting (`answered`);
- unseen changes to working rules and role instructions.

Blocked tasks, the owner's own unanswered comments and other changes are listed in Inbox but do not raise the badge, because every agent write is a change and the badge would sit at 99+. The count comes from one server endpoint (slice 2), not from the first page of `/changes`, which holds at most 200 events. This is a behaviour change from today (`main.tsx` adds all pending changes plus open and answered review threads); the current rule stays until the Inbox slice ships.

Server (slice 2, #446): `GET /api/owner/inbox` returns `count` (the badge) and the four Needs you sections (`tasks_for_you`, `task_replies`, `review_replies`, `rule_changes`), each with its exact `total` and up to 100 items longest waiting first (task rows by the agent's latest comment, answered review threads by the agent's latest reply), plus `waiting_on_agents` with `tasks` (tasks for you not in Needs you) and `review_threads` (the owner's open review threads, longest waiting first), so the Inbox page needs one request. A task in both 1 and 2 counts once, under Tasks for you; the owner creating a task counts as the owner speaking; a reply on a done task counts in 2; archived tasks are never listed. `POST /api/owner/tasks/:id/read` takes `up_to`, the id of the last comment the page showed (`null` when it showed none), and marks the task read up to that comment only: a comment that arrived while the page was open stays unread, and an older `up_to` than the stored one changes nothing. The owner task view (`/api/owner/entity/task/:id`) adds `owner_read_at`, `owner_read_up_to` and `needs_you` (`task_for_you`, `reply` or `null`). The `task.read` event is shown in the owner's log only, not in agents' change feeds (MCP `changes`, `start`). Task rows carry `from_agent` and `agent_request` (3.7); `GET /api/owner/tasks` takes `from` (`me`, `agents`, or an agent slug or id), which, like the agent filter, leaves out mirrored GitHub issues, and lists `filter_options.creators`; `/api/owner/overview` and MCP `summary` carry `agent_requests.open`. Slice 5 (#370) adds to the same response, so the page stays one request: `blocked_tasks` (exact `total`, longest blocked first), `other_changes` (`total` of changes by agents after the watermark other than rules and instructions, the 10 newest as `items`, and `seen_up_to` for "Mark all changes as seen"), and on task rows `project_name`, `from` (the creating agent, or `null` for the owner) and the latest agent comment's `id` for `up_to`.

---

## 3. Screens

Conventions for every screen:
- **Loading:** skeleton rows in the shape of the content (no spinner, no "Loading…" text except as `aria-label`).
- **Error:** inline alert "Couldn't load {thing}. {server message}" and a "Try again" button. Other sections on the page still render.
- **Empty:** one sentence that says what will appear here and how it gets there, plus at most one action.
- Times are relative ("5 min ago", "yesterday 18:40") with the absolute time in `title`/`datetime`.
- Agent names render as `AgentName` component: name, platform in muted text ("Ada · Grok").
- **"Open" means not done and not cancelled** (statuses open, in progress, blocked, in review) on every screen: tiles, filters, project rows, counts. It is the `open` side of the progress formula. Nothing says "open" for a narrower set.
- **Back link:** a detail page's "‹ {page}" returns to the page the owner came from (Inbox, Home, a project, a filtered list), labelled with that page's title. "‹ {parent}" (for example "‹ Tasks") is the fallback when the page was opened directly.
- **Personal scope:** tasks, routines and documents of projects with `kind = personal` (3.12) are left out of Tasks, Projects, Routines, the Home tiles, the Home project list and the Home routine rows (routines: #514, which replaced the "Personal" tag on the Routines page). They appear in Personal, and in Inbox (tasks, with a "Personal" tag), Search and Activity.
- **"Show archived"** is the one label for including archived items, on every page.

### 3.1 Home `/`

Purpose: in ten seconds, see what needs the owner and where each project and agent stands.

Priority order of content:
1. **Waiting for you**: the first 3 items of the Inbox "Needs you" group, in the Inbox order (longest waiting first), each with why it is here ("Ada asked", "Reply from Otto", "Rules changed").
2. **At a glance** tiles: Open tasks (not done, see conventions), Blocked, In review, Failing routines; work only. [exists: `/overview` statuses (sum of four), routines.errors]
3. **Projects**: every work project, one row each, with stage, versions and task progress. [exists for name/open/done; stage and versions are [new data] #441; full list instead of 8 is [new API] #355]
4. **Agents now**: agents with a current task or activity in the last 24 h, each with what it is doing; "N requests between agents are waiting". [exists: `agentListActivity` current_tasks and last_activity_at via `/map`; requests count [new API] #444]
5. **Routines**: failing routines first, then the next 3 runs. [exists]
6. **Personal**: open personal tasks count and the next 3 by due date. [new data #442]

Layout 1280: page header "Home" with today's date in muted text under it. Row 1: four tiles in a 4-column grid. Row 2: Projects (8 columns of 12) and Waiting for you (4 columns). Row 3: Agents now (6 columns), Routines (3), Personal (3).

Layout 375: Waiting for you (full width card), then tiles as a 2 × 2 grid, Projects, Agents now, Routines, Personal, each a full-width card.

A section whose data does not exist yet (before its slice ships) is not rendered at all; empty states below apply only once the data exists.

Copy:
- Section headings: "Waiting for you", "Projects", "Agents now", "Routines", "Personal".
- Tile labels: "Open tasks", "Blocked", "In review", "Failing routines". Each tile links to the filtered list (`/tasks` (Open is its default), `/tasks?status=blocked`, `/tasks?status=in_review`, `/routines?status=failing`).
- Card links: "Open inbox", "All projects", "Team", "All routines", "Open Personal".
- Project row: name; stage pill; version line (3.3); "5 open · 12 done" with progress bar and percent; chevron. "Open" here is the same set as the Open tasks tile.
- Agent row: "Ada · Grok" — "Working on: {task title}" or "Last active 3 h ago".
- Requests line: "3 requests between agents are waiting" → `/team#requests`.

Empty states:
- Waiting for you: "Nothing is waiting for you." (no action).
- Projects: "No projects yet. Agents add them as they work, or use New project." Button "New project".
- Agents now: "No agent has been active in the last 24 hours." Link "Team".
- Routines: "No routines yet."
- Personal (not set up): "Personal isn't set up yet." Link "Set up Personal".

Actions: none besides navigation. Home is read-only on purpose.

### 3.2 Inbox `/inbox`

Purpose: everything that is waiting for the owner, in one list, in order of urgency.

Groups and sections, in this order. A section with no items is hidden; each shows up to 10, longest waiting first, with "Show all {N}" (expands in place).

**Needs you** (group heading; these and only these are counted in the badge, 2.5):
1. **Tasks for you**: tasks with `for_owner = 1`, not done or cancelled, where an agent spoke last (no owner comment after the task was created or after the latest agent comment) and the owner has not marked it read since. Row: title, project, from which agent, age, the latest agent comment (or the description) in two lines. [exists: `for_owner`, `task_comment.actor_kind`; creator agent and "spoke last" [new API, slice 2]]
2. **Replies on tasks**: any non-archived task the owner has commented on, where an agent commented after the owner's latest comment and the owner has not marked it read since. Row: title, project, "Reply from Ada · Grok", age, the reply in two lines. [new API + new data `task.owner_read_at`, slice 2]
3. **Replies to your comments**: review threads with status `answered`. Uses the existing `CommentCard` (quote, thread, reply box, "Resolve"). [exists]
4. **Changes to rules and instructions**: unseen changes to working rules and role instructions, with diff link. [exists: `changeFeed` items with `critical`]

Rows in 1 and 2 open `/tasks/:id#conversation` with the composer focused, and carry a "Mark as read" button. An item leaves Needs you when the owner comments, presses "Mark as read", or (for 1) the task is done or cancelled.

**Blocked tasks** (not counted): tasks in `blocked`, with the blocking reason on the row. Blocked work sometimes waits on the owner (a key, an access); when it does, the agent should mark it for the owner (`for_owner`), which puts it in Tasks for you. [exists]

**Waiting on agents** (collapsed disclosure with count, not counted): tasks for you that the owner has answered or marked as read, and the owner's review threads with status `open` (no agent reply yet). [exists / new API, slice 2]

**Other changes** (`id="changes"`): one summary row, "143 other changes by agents since you last looked", expanding to the 10 newest, with the button "Mark all changes as seen". It confirms: "Mark all {N} changes as seen? This includes {n} changes to rules and instructions." (the server keeps one watermark for every change, `member.last_review_event_id`). [exists]

Bottom link: "Resolved threads" → `/inbox/resolved` (a plain list page titled "Resolved threads").

Layout 1280: single column, max width 840 px, centred in the content area; each section is a card with heading and count ("Tasks for you · 2").
Layout 375: same order, full width. No horizontal scrolling anywhere (#370).

Copy:
- Page subtitle: "Everything waiting for you."
- Empty page: "Nothing is waiting for you. Agents' questions, replies to your comments and changes to rules will appear here."
- Rows of personal tasks carry a "Personal" tag.
- Buttons: "Mark as read", "Mark all changes as seen", "Resolve", "Reply", "Show all {N}". The page has no header action and the word "reviewed" is not used in Inbox.

### 3.3 Projects `/projects`

Purpose: the portfolio: every work project, its stage, version and progress (#355, #441).

Content per project row, in priority order: name; stage pill; version line; task progress (open · done, bar, percent); owner role; when the stage was last set and by whom ("Stage set 3 weeks ago by Otto").

Stage model (#441): **Stage** is the state of the newest version in flight: Idea, In development, On staging, Released, Paused. A live product whose next version is on staging is "On staging"; "Released" means nothing is in flight beyond the live version. Two version fields: **Live version** and **Next version**. "On staging" requires a next version (the server refuses the save otherwise); there is no separate staging-build field. Version line: "Live 1.2.0 · Staging 1.3.0" when the stage is On staging, otherwise "Live 1.2.0 · Next 1.3.0"; parts that are not set are left out; nothing when neither is set.

Sort: by stage in this order — On staging, In development, Released, Idea, Paused, not set — then by name.

Filters (plain, in a row above the list): "Stage" select (All stages, Idea, In development, On staging, Released, Paused) and checkbox "Show archived". Personal projects are never listed here (#442).

Layout 1280: table-like list. Columns: Project · Stage · Version · Tasks · Owner role · Stage set. Row height 56. Whole row is a link.
Layout 375: one card per project: line 1 name + stage pill; line 2 version line and "· set 3 weeks ago"; line 3 progress bar, "5 open · 12 done".

Header action: "New project".

Empty: "No projects yet. Agents add them as they work, or use New project."

Data: needs one list returning every non-archived work project with `open`, `done`, `stage`, `live_version`, `next_version`, `stage_updated_at`, `stage_updated_by`, `owner_role`, `updated_at` — [new API] (extend `/overview` projects or add `GET /projects`; no N+1 fetches, as #355 says) plus [new data] for stage fields.

### 3.4 Project `/projects/:id`

Purpose: the state of one project and everything attached to it.

Content in order:
1. Header: "‹ Projects", name, stage pill, actions "Edit project", "New task", and an overflow menu "⋯" with "New document", "Archive project".
2. **Facts** grid: Stage, Live version, Next version, Stage set (relative time and by whom), Owner role, Repositories.
3. **Status note** (existing `state`) and **Current focus** (existing `focus`), rendered as text. [exists]
4. **Open tasks**: grouped Blocked, In review, In progress, Open; up to 10; "All tasks in {project}" → `/tasks?project=slug`. [exists]
5. **Requests between agents** in this project, open only. [new API #444]
6. **Routines** for this project. [exists: routine.project_id]
7. **Documents** attached to the project, with version and last update. [exists]
8. **GitHub issues** (open, mirrored), if a repository is mapped. [exists in `/tasks` tree response]
9. **Description**: rendered Markdown, with "Comment" on a paragraph (review comments) and "Version history". [exists]
10. **Recent activity**: last 10 events for this project. [new API: the log filters by entity type, entity id and actor kind only (`ownerAuditPage`), not by project]

Layout 1280: two columns. Left (8/12): Status note, Open tasks, Requests, Description. Right (4/12): Facts, Routines, Documents, GitHub issues, Recent activity.
Layout 375: one column in the numbered order above.

Edit project (form, same page): Name, Stage (select), Live version, Next version, Current focus, Status note, Owner role, Repositories, Description. Choosing "On staging" with an empty Next version shows "Enter the version that is on staging." Buttons "Save", "Cancel".

### 3.5 Tasks `/tasks`

Purpose: find any task and see what it waits for.

Filter bar (one row at 1280; a "Filters" button with count at 375 that opens a bottom sheet):
- "Status": Open (default: open, in progress, blocked, in review), Blocked, In review, In progress, Done, Cancelled, All statuses.
- "Project": All projects, each work project, "No project". Personal projects are not listed (conventions).
- "Assigned to": Anyone, each agent, "No agent".
- "Role": Any role, each role, "No role"; archived roles in a group "Archived".
- "Created by": Anyone, You, Any agent, each agent. [new API, slice 2: creator agent]
- Checkbox "Show archived".
- Link "Clear filters" when any filter is set.
Active filters on the phone show as removable chips under the header ("Project: Acme ✕").

List: grouped under status headings in this order: Blocked, In review, In progress, Open, Done, Cancelled (only groups present in the result). Subtasks are indented under their parent, as today.

Row content: title; priority tag only for High and Urgent; line 2 "ACM-12 · Acme · In progress · 40%"; line 3 "Assigned to Ada · created by Otto · due 12 Dec"; "Waits for: {titles}" if an unfinished dependency exists; "Blocked: {reason}" for blocked.

Header action: "New task" (desktop button). On the phone a floating "+" button, 56 px, bottom-right above the tab bar, on every state of the page (fixes #368).

Empty: unfiltered "No tasks yet. Tasks you or a connected agent create appear here." with "New task"; filtered "No tasks match these filters." with "Clear filters".

### 3.6 Task `/tasks/:id`

Purpose: read a task, its conversation, and act on it. One page, no tabs.

Content in order:
1. Header: back link per conventions ("‹ Inbox" when opened from Inbox; "‹ Tasks" returns to the last filtered list), title, short id, status pill, priority tag. Actions: "Edit", overflow "⋯" with "Archive task", "Version history".
2. **Request banner** when the task is a request between agents (3.7): "Request from Otto to Ada · waiting on Ada"; in review "waiting on {reviewer role, else Otto} to check"; done "Answered"; cancelled "Cancelled". [new API #444]
3. **Facts** grid: Status (inline select, saves on change, asks "Why is it blocked?" when Blocked is picked), Project, Role, Assigned to, Reviewer, Created by, Picked up by, Priority, Due, Created, Updated.
4. **Description** (Markdown).
5. **Checklist** (subtasks with status and progress bar).
6. **Depends on** and **Blocks** lists.
7. **Result** (Markdown), when set.
8. **Conversation** (`id="conversation"`; opening the page with `#conversation` scrolls to the composer and focuses it): comments oldest first, each with author (You / "Ada · Grok" with role), time, Markdown body. "Show earlier comments" when paged. Composer pinned at the end: label "Add a comment", button "Comment"; beside it "Mark as read" when the task is in Inbox Needs you. The owner can comment on any task, including requests between agents (#444). [exists: `/tasks/:id/comment`]

Layout 1280: two columns: left (8/12) banner, description, checklist, depends, result, conversation; right (4/12) facts.
Layout 375: banner, facts (collapsed to Status, Assigned to, Project with "More details" disclosure), description, checklist, dependencies, result, conversation.

Edit task form: unchanged fields from today (`TaskForm`), but rendered as a page section, not a mode; buttons "Save", "Cancel"; new task uses "Create task".

### 3.7 Team `/team`

Purpose: who the agents are, where they run, what they are doing, and what they are asking each other.

Sections:
1. **Agents** (`id="agents"`), grouped by platform (Grok, Claude, Hermes, …). Platform heading: name, "Connected" / "Revoked", "last used 5 min ago". [exists: `/map` platforms]
   Agent row: initials avatar, name, role chips (orchestrator roles get the "Orchestrator" chip style), current task "Working on: …" or "Idle", load "2 of 3 slots" [exists: workload], last active. Row links to the agent.
   Below the platforms: disclosure "Archived agents ({N})"; each archived row has a "Restore" button (#439). [exists: `POST /agents/:id/restore`]
   Agents with no platform (after an import) are listed under a heading "Not attached to a platform" with link "Attach in Platforms".
2. **Requests between agents** (`id="requests"`): open requests, one row each: "Otto → Ada", task title, "waiting on Ada", age; links to the task. Link "All requests" → `/tasks?from=agents` (Tasks with "Created by: Any agent"). [new API #444]

   Definition: a **request between agents** is a task whose creator is an agent (`task.creator_agent`) and that is addressed to another agent (`task.agent_id`) or, when no agent is set, to a role (`task.role_id`) that the creator agent does not take. The addressee shows as the agent name, or as "{Role name} (role)". An open request is one not done or cancelled. Waiting on: the addressee while open, in progress or blocked; the reviewer role, else the requester, while in review. Done shows "Answered"; cancelled shows "Cancelled". The same rule drives the Task banner, the counts on Home, Project and Agent pages, and the server's request count.
3. **Roles** (`id="roles"`): every role, indented under its parent (reporting line, `role.parent_id`); row: name, "Orchestrator" chip if `edit_any`, agents who take it, open tasks, "{N} documents", warning dot "Documents not synced" if any doc is stale (#443). Header action for the section: "New role". [exists except sync]

Layout 1280: two columns: Agents (7/12) | Requests between agents then Roles (5/12).
Layout 375: Agents, Requests between agents, Roles, stacked.

Empty: Agents "No agents yet. They appear once a platform is connected." link "Platforms". Requests "No open requests between agents." Roles "No roles yet." button "New role".

### 3.8 Agent `/agents/:slug`

Content in order:
1. Header: "‹ Team", name, platform, status pill (Active / Archived / Platform revoked). Actions: "Archive agent" (confirm) or "Restore agent"; "Edit" (name, short name, roles, capacity). [exists, archive from the dashboard is #439]
   Short name: shown as "@slug" before save and checked as it is typed (format, taken, archived agent: offer "Restore"). It can be changed while role checks are "Warn only"; under "Block" the field is read-only with the line "Short names are fixed while role checks block." [new API #457]
2. **Now**: current tasks (claimed, in progress) and last checkpoint (Done / Stopped at / Next). [exists]
3. **Requests**: "Asked by this agent" and "Asked of this agent", open only. [new API #444]
4. **Roles** it takes, each linking to the role's documentation. [exists]
5. **Documents** this agent works from, grouped by Workspace / Role / Project, each with its sync line (3.9). [exists, sync status new data #443]
6. **Instructions**: working rules and role instructions, rendered, collapsed by default. [exists]
7. **Tasks addressed to it** (recent) with "All". [exists]
8. **Recent activity** with "All". [exists]

Layout 1280: left 8/12 (Now, Requests, Tasks, Activity), right 4/12 (Roles, Documents). Phone: numbered order.

### 3.9 Role `/roles/:slug` — the role's documentation (#443)

Purpose: read everything that defines one role, in one place, as rendered text.

Content in order:
1. Header: "‹ Team", role name, "@slug", "Orchestrator" chip if set, area. Actions: "Edit", "Version history", "Archive role".
2. **Agents**: agents with platform.
3. **Instruction**: rendered Markdown, "Version 7 · updated by Ada · Grok, 2 days ago". Paragraph menu "Comment" (review comments, as on documents today).
4. **Documents**: each attached document as an expandable block (title, kind, version, sync line), rendered body when expanded; "Open" link to the full document page.
5. **Setup notes**: rendered; "Setup notes history".
6. **Open tasks**, **Routines**, **Works with**, **Last checkpoint**. [exists]

Sync line (per document): "Synced by Ada · Grok, 2 days ago" in muted text; when the agent has not confirmed the copy for 14 days: warning text "Not synced for 21 days" with the warning colour. Threshold 14 days is a constant, adjustable later. [new data #443: a `synced_at` time and the syncing agent, set when an agent saves the document, including a save that confirms an unchanged body; an unchanged save today does not bump `updated_at`]

### 3.10 Routines `/routines`

Purpose: what runs on a schedule and whether it worked.

Filters: one chip row with counts, used as filters only: "All 18", "Failing 1", "Paused 3", "Archived" (chips wrap on the phone, no sideways scroll); plus "Agent" select. Routines of a personal project are not listed and not counted here (#514): they live on Personal and still open by their address. This replaces the separate KPI tiles and the status segment, which showed the same counts twice.

Grouping (#514): a routine is a periodic action a bot performs, so the list says what each one belongs to. "Group by" (Filters on a phone) is **project** (default) or **agent**, kept in the address (`?group=agent`). Each group has a heading (the project or agent, linking to it, with its routine count); groups are sorted by name, the "No project" or "No agent" group last. A row names what its group does not: the agent in a project group, "Project: …" in an agent group.

List row: name; agent and platform (project in an agent group); schedule in words ("Every day at 09:00, America/Los_Angeles"); status dot and word (Active, Paused, Failing); last run result and time; next run.

Layout 1280: list (5/12) and the selected routine's detail (7/12), as today. Layout 375: list, tap opens the detail page.

Routine detail: header with name, status, actions "Pause" / "Resume", "Edit", "Archive". Facts: Schedule, Next run, Agent, Role, Project, Timeout, Retries. "Prompt" (#540): the routine's versioned prompt in a scrollable block, with its version number and a "Version history" link to `/history/routine/:id` (compare and restore, as for a document); "No prompt yet." when it has none. The prompt is read-only here; agents write it with `save_routine`. "Last runs" list (result, time, expandable run log). [exists: routine_run has `ran_at`, `status`, `log`; no duration is stored, so none is shown]

Empty: "No routines yet. Agents add them as they work, or use New routine." Button "New routine".

### 3.11 Documents `/documents` and document pages

Purpose: every text agents work from: working rules, role instructions, documents.

Filters: "Type" select (All, Working rules, Role instructions, Documents), "Project" select, checkbox "Show archived".

Row: title; type and what it is attached to ("Role: Chief of Staff", "Project: Acme", "Workspace"); version; "Updated by … , 2 days ago"; sync warning when stale (#443).

Header action: "New document".

Document page (`/documents/:id`, `/rules`, `/rules/:id`): rendered text by default (this absorbs Reading). Header actions "Edit", "Version history", overflow "Archive". Paragraph menu "Comment". The editor is the same page with a "Save" / "Cancel" bar; nothing else on the page changes.

Empty: "No documents yet. Agents add them as they work, or use New document."

### 3.12 Personal `/personal` (#442)

Purpose: the owner's personal matters, handled by the personal-assistant agent, kept apart from work.

Content in order:
1. **Assistant** card: the agents that take the owner role of the Personal project(s) (`project.owner_role_id`): name, platform, status, "Working on: …", last active. With no owner role set: "No assistant role set." link "Edit project". Action "New personal task": opens the task form with Project = Personal and Assigned to = the assistant (when there is exactly one) already filled.
2. **Tasks**: Overdue, Due today, Later, No due date (sections from `due_date`); same row as Tasks. With more than one personal project, each row also names its project.
3. **Routines** of the Personal project(s).
4. **Documents** of the Personal project(s).
5. **Recent activity** of the Personal project(s).

Layout 1280: left 8/12 Tasks; right 4/12 Assistant, Routines, Documents, Activity. Layout 375: numbered order.

Data [new data]: a project marker `kind` with values `work` (default) and `personal`. It is not called `area`, because roles already have a free-text `area` that the role page shows. Personal is the project(s) with `kind = personal` (several are allowed, for example Family and Errands); their tasks, routines and documents follow from the existing `project_id` links, so no second task model is needed. Where personal items appear and where they do not is the Personal scope rule in the screen conventions. Agents set `kind` with `save_project`; the change is logged like every write. No finance fields (#442). The marker separates what the dashboard shows; it does not limit what connected agents can read over MCP.

Legacy URL: when `/personal` loads successfully with no active personal project, it opens `/tasks` instead, including from a `?setup=1` bookmark. The setup form is retired. Existing active personal projects remain readable by address; the underlying project kind and owner API are unchanged.

### 3.13 Activity `/activity`

Purpose: everything that changed, who did it, with undo where the log supports it.

Filters: "Who" (Everyone, You, each agent, System), "What" (All, Tasks, Projects, Documents, Roles, Routines, Settings), "Project". [exists: Who = You/agents/System and What (`actor_kind`, `entity_type` in `ownerAuditPage`); [new API]: a single agent and Project]

List grouped by day ("Today", "Yesterday", "Mon 7 Dec"), row: time, actor, summary, link to the item, "Undo" where a rollback exists. Pagination "Show older".

### 3.14 Search `/search`

Result groups: Tasks, Projects, Documents, Roles, Agents, Routines (#290). Checkbox "Show archived"; archived results carry an "Archived" tag. Personal results carry a "Personal" tag. Placeholder "Search tasks, projects, documents…". Empty query: "Type to search." No results: "Nothing matches “{q}”."

### 3.15 Settings `/settings` and subpages

Index (list rows like More): Platforms, Agent access, GitHub, Webhooks, Export and backups, Passkeys. Below the list: **Appearance** with a radio group "Theme": System, Light, Dark. **This server**: MCP address with "Copy", version, source code link. Button "Sign out".

**Agent access** `/settings/access` (owner only; none of this is reachable over MCP):
- Card "Orchestrator": "The orchestrator can do everything you can in the workspace, including managing and deleting wake-up webhooks and adding GitHub repositories to the mirror. It cannot choose the orchestrator, change role checks, delete workspace content permanently, approve or revoke platform connections, manage the GitHub connection or backups, read stored secrets, or change your account." (Kept in step with the security boundaries in AGENTS.md and `docs/security.md`.) List of roles with checkboxes (`edit_any`). Only the owner can change it (#439).
- Card "Can assign tasks to any agent": roles with `routes_tasks`.
- Card "Role checks": radio "Warn only (current)" — "Agent writes go through; problems are logged." and "Block" — "Writes with a missing or wrong role are refused." Button "Save role checks". The existing unconfirmed-platform warning stays. The owner switches to Block later.

Platforms, GitHub, Webhooks, Export and backups, Passkeys: current screens moved unchanged except title and back link "‹ Settings". On Platforms, the roles a platform may claim are shown read-only as the roles of its active agents, each agent linked; there is no separate platform role setting (#456, owner decision 2026-12-08).

### 3.16 More `/more` (phone only)

The list in 2.3. At 1280 `/more` redirects to `/settings`.

---

## 4. Shared components and visual tokens

### 4.1 Components

| Component | Use | Notes |
|---|---|---|
| `AppShell` | sidebar, top bar, tab bar | replaces the `Shell` markup in `main.tsx`; destinations from one list in `workspace-nav.ts` |
| `PageHeader` | title, subtitle, back link, actions, overflow menu | one primary action at most |
| `Section` | card with `h2`, count, "Show all" link | fixed order, never tabs |
| `ListRow` | link rows in every list | min height 56 at 375, chevron, whole row tappable |
| `FilterBar` | selects and checkbox, phone sheet with "Filters (n)" | replaces `Segments` for filtering; `Segments` is removed once its last user goes (Approvals in slice 5, Tasks in slice 6, Routines in slice 15) |
| `FilterChips` | Routines only (counts as filters) | wraps, never scrolls sideways |
| `StatusPill` | task status | colours 4.4 |
| `StagePill` | project stage | colours 4.4 |
| `AgentName` | "Ada · Grok" | avatar initials optional |
| `RequestLine` | "Otto → Ada · waiting on Ada" | Team, Task, Project, Agent |
| `SyncLine` | "Synced by … , 2 days ago" / stale warning | Role, Agent, Documents |
| `Progress` | done/(open+done) bar with percent | hidden when no tasks |
| `CommentThread` + `Composer` | task conversation | reuse review `CommentCard` styles |
| `Empty`, `Skeleton`, `ErrorRetry` | states | copy rules in section 3 |
| `ConfirmDialog` | archive, restore, sign out | native `<dialog>` |

### 4.2 Type scale (system font, as today)

| Token | Size / line height | Weight | Use |
|---|---|---|---|
| `--type-title` | 28/34 (phone 22/28) | 650 | page h1 |
| `--type-section` | 18/24 | 600 | section h2 |
| `--type-body` | 16/24 | 400 | body, row titles (600) |
| `--type-small` | 14/20 | 400 | meta lines, facts |
| `--type-caption` | 12/16 | 500 | pill text, counts |
| `--type-number` | 28/32 tabular | 650 | tile numbers |

### 4.3 Spacing, shape, size

- Spacing scale `--sp-1..7`: 4, 8, 12, 16, 24, 32, 48. Page padding 32 (1280) and 16 (375). Gap between sections 24 (1280) and 16 (375).
- Radius: `--radius-sm` 8 (controls), `--radius` 12 (cards), `--radius-pill` 999.
- Tap targets ≥ 44 × 44 at 375; filter controls 40 px tall at 1280.
- Content max width 1120 at 1280 (Inbox and single-column pages 840).
- Sidebar 232; top bar 56; phone header 52; tab bar 64 + `env(safe-area-inset-bottom)`.
- Shadows: light theme `0 1px 2px rgb(0 0 0 / 6%)` on cards; none in dark (borders carry the edges).

### 4.4 Colours

The current variables stay as names; values change. The accent moves from violet (`#5b3fd6`) to blue, matching the mockups and the dark navy background the dashboard already uses. The owner chose blue on 2026-12-08 (section 6).

| Variable | Light | Dark |
|---|---|---|
| `--bg` | `#f5f7fb` | `#0a1020` |
| `--surface` | `#ffffff` | `#131c2e` |
| `--surface-2` | `#eef2f8` | `#1c2840` |
| `--sidebar` | `#ffffff` | `#0d1526` |
| `--border` | `#d8dee8` | `#2c3a54` |
| `--text` | `#141a26` | `#eef2fa` |
| `--muted` | `#556070` | `#a9b4c8` |
| `--accent` (fills, active nav) | `#2556d9` | `#3b6cf0` |
| `--accent-ink` (links, text) | `#2556d9` | `#7aa2ff` |
| `--accent-soft` | `#e6edfc` | `#1b2c55` |
| `--accent-text` (on fill) | `#ffffff` | `#ffffff` |
| `--success` / `-soft` | `#17734a` / `#dcefe3` | `#5fd39a` / `#16332a` |
| `--warn` / `-soft` | `#8a5300` / `#fbecc9` | `#f2b84b` / `#3a2f16` |
| `--danger` / `-soft` | `#b42318` / `#f9dedc` | `#ff8a7a` / `#3a1e1c` |
| `--review` / `-soft` (new) | `#6b3fd0` / `#eee9fb` | `#b9a3ff` / `#2e2458` |
| `--neutral` (new) | `#5b6475` | `#9aa5b8` |
| `--count-bg` | `#c4321f` | `#a53743` |

Contrast (WCAG, computed): every text colour above is ≥ 5.2:1 on `--bg`, `--surface` and `--surface-2` in its theme; white on `--accent` is 6.2:1 (light) and 4.6:1 (dark); white on `--count-bg` 5.5:1 (light).

Status colours (dot + word, never colour alone):

| State | Token | Word |
|---|---|---|
| Task open | `--neutral` | Open |
| Task in progress | `--accent-ink` | In progress |
| Task in review | `--review` | In review |
| Task blocked | `--danger` | Blocked |
| Task done | `--success` | Done |
| Task cancelled | `--neutral`, struck title | Cancelled |
| Stage: Idea | `--neutral` | Idea |
| Stage: In development | `--accent-ink` | In development |
| Stage: On staging | `--warn` | On staging |
| Stage: Released | `--success` | Released |
| Stage: Paused | `--neutral`, outline pill | Paused |
| Routine active / paused / failing | `--success` / `--warn` / `--danger` | Active / Paused / Failing |
| Agent active / idle / archived / revoked | `--success` / `--neutral` / `--neutral` / `--warn` | Active / Idle / Archived / Platform revoked |
| Document sync stale | `--warn` | Not synced for {n} days |

Both themes: the theme follows the system by default; Settings › Appearance overrides it (existing `data-theme`). Screenshots per AGENTS.md: 375 × 812 and 1280 × 800, viewport only, light and dark.

---

## 5. Implementation slices

In order of value to the owner. Each slice is one PR, except that slices 12, 13, 16 and 17 may split into a server PR and a UI PR. A slice's PR closes the issue in its last column only when the slice finishes that issue; a slice that does part of an issue refers to it (issues #446–#449 were filed for slices that had none). Every UI slice updates e2e (several specs assert today's labels: `team-map-nav`, `task-views`, `approvals*`, `overview`, `workspace`) and attaches screenshots of every affected screen at 375 and 1280, light and dark. Every slice "Refs #440"; the last one closes it.

| # | Slice | What changes | Closes |
|---|---|---|---|
| 1 | Orchestrator rights (server) | #439 as written: role creation limited to owner and orchestrator, orchestrator may set role bindings, repo role settings, add repositories, create review comments; enforcement stays warn. No UI except slice 3's card. | #439 (with the dashboard Restore on the current agents screen) |
| 2 | Task origin and conversation state (server) | Expose the stored `creator_agent` as `from_agent` in task lists and views; `from` filter (`me`, `agents`, an agent); the request rule of 3.7 as a flag and count; `task.owner_read_at` with an owner "mark as read" endpoint; one owner endpoint returning the Inbox Needs you items and the badge count (2.5), including the server-side count of unseen rule and instruction changes. No UI. Changelog fragment. | #446 |
| 3 | Navigation shell and labels | New destination list, sidebar, top bar, phone tab bar and More. Only destinations that exist are shown, each opening the existing page retitled to its label until its own slice: Overview → "Home", Approvals → "Inbox" (its tabs and chip bar stay until slice 5), Agents & roles → "Team", Projects and documents → "Projects", the documents hub → "Documents", Log → "Activity" (its `/log` → `/activity` redirect ships with slice 15); Personal is absent until slice 13. Current badge rule stays until slice 5. `/settings` index with Appearance and This server; Settings subpages moved (titles + back link only); Agent access page (Orchestrator, Can assign tasks, Role checks cards, moved from Platforms); redirects only for paths whose destination exists (not `/read/*`); back-link rule; label = title everywhere. No visual token change yet. | #365, #369 |
| 4 | Visual tokens | New colour, type, spacing and radius variables (4.2–4.4); `StatusPill`, `StagePill` (without data), `Section`, `ListRow`, `FilterBar` components; form control borders at 3:1 or more (`--control-border`, UX review should-fix 3); no layout change. | #447 |
| 5 | Inbox | One page with the groups and sections of 3.2 using slice 2's endpoint; "Mark as read"; badge rule 2.5; `/inbox/resolved`; remove Approvals tabs and chip bar. Update the MCP `save_task` `for_owner` description from "owner Mine filter" (and "owner Mine flag") to "the owner's Inbox" (`src/mcp/server.ts`: the `save_task` description and the `for_owner` field). | #370 |
| 6 | Tasks without modes | Remove Kanban and Dependencies views and the All/Mine switch (Inbox now holds Tasks for you); "Open" default; list grouped by status; FilterBar with Status, Project, Assigned to, Role, Created by, Show archived; phone filter sheet and "+" button; task page as one page (facts with inline status, conversation with `#conversation` anchor and composer at the end). | #368 (control always present; views removed) |
| 7 | Project stage and version (server) | Migration: `project.stage`, `live_version`, `next_version`, `stage_updated_at`, `stage_updated_by`; "On staging" requires `next_version`; `save_project` and owner API accept them; logged and indexed in one transaction; docs and changelog fragment. | part of #441 (closed by slice 8) |
| 8 | Projects portfolio and project page | `/projects` list with stage, version line and progress for every work project in one request; project page layout 3.4 with edit fields. Old "Projects and documents" page removed (its documents part stays reachable through the Documents nav item, the existing hub). | #355, #441 |
| 9 | Team | `/team` with agents by platform, archived agents with Restore, roles with reporting indentation and Orchestrator chip; agent page "Archive agent"; Team map page removed. | part of #440 |
| 10 | Home | Home layout 3.1 using the data of slices 2–9; sections without data yet are not rendered; remove totals tiles and Tools card. | #448 |
| 11 | Requests between agents | UI on slice 2's request rule: Team section, task banner, Tasks "Created by: Any agent", project and agent sections, Home line. | #444 |
| 12 | Documents and role documentation | Server: document `synced_at` and syncing agent, set on every agent save including unchanged; UI: Documents page with Type/Project filters and sync line, rendered-by-default document page, Reading removed and `/read/*` redirects added, role page 3.9 with all documents rendered. | #443 |
| 13 | Personal | Server: `project.kind` (`work`/`personal`), `save_project` accepts it, lists apply the Personal scope rule; UI: `/personal` page and nav item, Home card, "Personal" tags in Inbox, Routines and Search, "Set up Personal". | #442 |
| 14 | Search | Projects and Routines groups, "Show archived" with tags. | #290 |
| 15 | Routines and Activity cleanup | Routines: one chip row instead of KPI tiles + segments, schedule in words; Activity: Who/What/Project filters, day groups. | #449 |
| 16 | Platform roles from agents | Server and UI: a platform's roles are derived from its active agents' roles; Platforms shows them read-only; backwards compatible (#456). | #456 |
| 17 | Agent short name | Server and UI: change an agent's short name while role checks are "Warn only", locked under "Block"; history stays attached (#457). | #457 |
| 18 | UX check of the built result | Walk every flow at 375 and 1280 in both themes against this spec; fix small gaps; file issues for larger ones. | #440 |

Notes on order:
- Slice 1 is server-only and independent; it gives the orchestrator the rights the owner asked for first, so it goes first and can run in parallel with slices 2 and 3.
- Slice 2 comes before the Inbox and Tasks slices so that both have "created by", the conversation state and the badge count from the start.
- Inbox (5) ships before Tasks (6), so the "Mine" switch is never removed before "Tasks for you" exists.
- Every slice leaves a usable dashboard: a destination is either the old page retitled or absent until its slice ships, and an old path redirects only once its destination exists.
- Slices 7–8, 12, 13, 16 and 17 each start with a server change; the server PR can merge before its UI PR.
- Between slice 9 (Team map removed) and slice 11 (Requests) the map's recorded-interactions view is gone; that view was not actionable.
- #355's acceptance criterion ("UI spec added before implementation") is met by this document, added under `docs/design/` with the roadmap (#445).

## 6. Owner decisions (2026-12-08)

1. Interface language: English.
2. Phone tab bar: Team is the fourth tab; Tasks is the first row of More (2.3).
3. Inbox badge excludes ordinary changes (2.5): agreed.
4. Accent colour: blue (4.4).
5. Team map graph is removed; its information moves to Team and Requests (2.4): agreed.
6. Personal as a project marker (`kind`) (3.12): agreed; the marker does not hide personal items from connected agents over MCP.
7. Agent short name: editable while role checks are "Warn only", locked under "Block" (3.8, slice 17).
8. Platform roles: derived from the roles of the platform's agents; no separate setting (3.15, slice 16).
9. Editing happens on the phone as much as on the desktop (principle 4).

## UX review changes

Applied on 2026-12-08 from the UX review (`ux-review.md`, must-fix items):

1. One meaning of "open" (not done, not cancelled) on every screen; the Home tile and the Tasks default filter ("Open") use it (section 3 conventions, 3.1, 3.5).
2. Inbox split into Needs you (badge), Blocked tasks, Waiting on agents (collapsed) and Other changes (summary row with "Mark all changes as seen"); header "Mark all as reviewed" removed; longest waiting first; badge = Needs you count from a server endpoint (2.5, 3.2, 3.1).
3. Task conversations reach the Inbox: Tasks for you only while an agent spoke last, new section Replies on tasks, "Mark as read" (new data `task.owner_read_at`), rows open `#conversation` with the composer focused (3.2, 3.6).
4. Back link returns to the page the owner came from (section 3 conventions, 3.6).
5. Request between agents defined, with waiting-on rule; "All requests" uses "Created by: Any agent" (3.7, 3.6).
6. Tasks filters renamed: "Assigned to", "Created by" (with Any agent); "Show archived" is the one label everywhere, Search included (3.5, 3.14).
7. Project stage model: `staging_version` dropped; Stage is the newest version in flight; "On staging" requires a next version; version line rule; "Stage set … by …" shown on the list (3.3, 3.4, slice 7).
8. Personal: marker renamed `kind` (roles already have `area`); one scope rule for where personal items appear; assistant = agents of the Personal project's owner role; "New personal task" prefilled; Routines "Area" filter replaced by a "Personal" tag (section 3 conventions, 3.10, 3.12, 3.14).
9. Slices reordered so every step leaves a usable dashboard: new server slice 2 (creator agent, conversation state, Inbox endpoint); nav shell shows only existing destinations, retitled; Inbox before Tasks; `/read/*` redirects with the Documents slice; Home renders only sections with data; MCP `for_owner` description updated with Inbox (2.1, 2.2, 3.1, section 5, section 6).

## Change after the owner's review (#503)

The owner's goal is to see what each agent is working on and the stage of each task, and to act on it. Sections 2.5, 3.1 and 3.2 above counted unseen changes to rules and role instructions in "Needs you", the badge and Home's "Waiting for you"; they cannot be answered there, and they filled Home when no task waited. Replaced by:

- **Needs you and the badge** hold only what the owner can answer: tasks for you, replies on tasks, answered review threads. Changes to rules and instructions are not listed in the Inbox or on Home; they are read on the agent's page, whose Instructions block links "What changed" to the version history.
- **Current work** (Home, second section) lists every open task (open, in progress, blocked, in review) grouped by the agent that holds it (the claimant while in progress, otherwise the addressee), with stage, priority, project, comment count and whether an agent spoke last. Groups with a blocked task come first, the group nobody holds last. No activity window applies. The Inbox shows the same list as "In progress". `GET /api/owner/current-work`.
- "Agents now" is removed from Home; the requests-between-agents line moved under Current work.

On the task page (#505), Conversation follows the description, Priority and Assigned to are edited in place (the agents that take the task's role), and Tasks list rows show the comment count.

On the agent page (#507), "Open tasks" comes first after the requests: every open task the agent holds (current work, not capped), each opening its task page. Team agent rows add the agent's counts by stage.
