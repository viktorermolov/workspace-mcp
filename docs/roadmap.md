# Roadmap

Planned work after 0.14.0, in order. Each step is one pull request (steps 12, 13, 16 and 17 may each be a server PR and then a UI PR; the UI PR closes the issue). A step closes the issues named in its row, except where the row says "part of": the issue then closes with a later step. The dashboard steps follow the [redesign spec](design/redesign-spec.md) (section 5) and its [UX review](design/ux-review.md).

This file says what comes next. What has shipped is in [CHANGELOG.md](../CHANGELOG.md).

[Decision 0014](decisions/0014-agents-work-types-orchestrator.md) replaced the role-based rights of section 1: the orchestrator is now one agent the owner ticks on **Settings › Agents**, roles are work types that grant nothing, and there is no enforce mode to switch on. It also changed the dashboard planned in section 2 (Home is a board of tasks by agent; Team, Routines and Personal leave the navigation). The rows below are kept as the record of what was planned.

## 1. Orchestrator rights

| Step | What changes | Issue |
|---|---|---|
| 1 | Server: the orchestrator role (`edit_any`) can do what the owner can, except granting or removing the orchestrator role, enforcement mode, and what [AGENTS.md](../AGENTS.md) keeps out of MCP. Only the owner and the orchestrator create roles. Archived agents can be restored from the dashboard. Fixes to editing agents and platform role lists. | #439, #451, #452, #453 |

Strict role checks (enforce mode) were to be switched on by the owner after this roadmap; decision 0014 removed them instead.

## 2. Dashboard redesign

| Step | What changes | Issue |
|---|---|---|
| 2 | Server: who created a task, read state of task conversations, one count of what needs the owner. | #446 |
| 3 | Navigation: new destinations, labels equal page titles, sidebar and phone tab bar, Settings index. | #365, #369 |
| 4 | Visual tokens and shared components; blue accent. | #447 |
| 5 | Inbox: one page for what needs the owner, with a badge that matches it. | #370 |
| 6 | Tasks: one list with plain filters, no Kanban or Dependencies views, one task page with its conversation. | #368 |
| 7 | Server: project stage, live and next version. | part of #441 (closed by step 8) |
| 8 | Projects: portfolio list with stage, version and progress; project page. | #355, #441 |
| 9 | Team: agents by platform, archived agents with Restore, roles; Team map removed. | #478, part of #440 |
| 10 | Home. | #448 |
| 11 | Requests between agents. | #444 |
| 12 | Documents and role documentation, with sync status. | #443 |
| 13 | Personal. | #442 |
| 14 | Search: projects, routines, archived items. | #290 |
| 15 | Routines and Activity. | #449 |
| 16 | Platform roles derived from the roles of the platform's agents (server and UI). | #456 |
| 17 | Change an agent's short name while role checks are warn, locked under enforce (server and UI). | #457 |
| 18 | UX check of the built dashboard at phone and desktop sizes, both themes. | #440 |

Every step leaves a working dashboard: a destination is shown only once its page exists, and an old path redirects only once its new page exists.

## Out of scope for now

- Finance and KPI figures from the mockups.
- Limiting what connected agents can read over MCP for personal items (Personal separates the dashboard view only).
- Asking an agent "what is waiting for me" by voice with the same list as Inbox (MCP `summary` leaves owner attention out on purpose); needs an owner decision first.
