# UX review: Workspace MCP owner dashboard redesign spec

> **Superseded in part (decision 0014).** [Decision 0014](../decisions/0014-agents-work-types-orchestrator.md) changed the dashboard after this review was written: Home is now a board of open tasks grouped by agent, with stuck-task flags; the navigation is Home, Inbox, Tasks, Documents, Activity and Settings (Documents, Activity and Settings under **More** on a phone); Team, Routines and Personal open by address only; agents, the orchestrator and stuck-task thresholds are set under **Settings**; project stages, versions, workload, checkpoints and document sync status are no longer shown. The current pages are described in the [README](../../README.md#web-interface). This review is kept as the record of the redesign.

Reviewer: UX reviewer, 2026-12-08. Reviewed: `redesign-spec.md` (designer draft for #440) against `workspace-mcp` `master` 75eee25 (`ui/src`, `src/web`, `src/domain`, `src/db/schema.ts`) and issues #439–#445, #355, #365, #368–#370, #290.

## Verdict

**Approve with changes.** The structure is right for this owner: one place per job, no view modes, no Kanban, label = title, real numbers only, phone-first reading. Four of the owner's wants are covered well as written: project stage and versions, commenting on any task, role documentation in one place, and restoring archived agents with the orchestrator choice kept owner-only.

Two journeys break as written, and five other gaps must be fixed before implementation:

1. **Answering an agent.** An agent's comment on a task never reaches the owner. Inbox only surfaces review threads on documents, and task comments have no read or answered state. A reply to the owner's own task comment is invisible.
2. **The Inbox does not match its badge.** It mixes "needs you" items with things that wait on agents (the owner's open comments, blocked tasks, every agent write). The badge counts only part of it, so the owner cannot trust either.
3. "Open" has two meanings on Home.
4. The project stage fields can contradict each other.
5. "Request between agents" is not defined.
6. Personal has no scope rule.
7. Several slices leave the dashboard worse than before until a later slice lands.

All seven are fixed in the spec, together with two smaller must-fix items (back links and filter names); see its "UX review changes" section.

Journeys after the fixes, at 375 px:

| Journey | Taps | Notes |
|---|---|---|
| Morning check: what needs me | 0 (Home) / 1 (Inbox tab) | Home "Waiting for you" = the Inbox "Needs you" group, same order. The badge number is exactly that group's count. |
| One project's stage | 1 (Projects tab, the row shows stage and versions) / 2 (project page) | Good. |
| Answer an agent | 2 (Inbox → row lands on the task's composer) | Review threads: reply inline in Inbox, 1 tap. |
| Read a role's docs | 3 (More → Team → Roles jump → role) | Acceptable. Search finds roles too. |
| Personal task | 2 (Personal tab → New personal task, prefilled) | After decision 1. |

## Must-fix (applied to the spec)

1. **One meaning of "open".** Today `/overview` `open_tasks` is open + in progress (`src/web/overview.ts:56`). Project progress counts open, in progress, blocked and in review (#355). Home would show both side by side ("Open tasks" tile vs "5 open" on a project row). Fix: "Open" everywhere means not done and not cancelled (four statuses). The tile, the Tasks default filter ("Open") and the project rows all use that one set.
2. **Inbox = what needs the owner, and the badge = what the owner sees first.** Restructure the page into groups:
   - **Needs you** (counted in the badge): Tasks for you, Replies on tasks (new, see 3), Replies to your comments (review threads `answered`), Changes to rules and instructions.
   - **Blocked tasks** (not counted).
   - **Waiting on agents**, collapsed: tasks for you that the owner already answered, and the owner's review threads that are still `open`.
   - **Other changes**: a single summary row ("143 other changes by agents") with "Mark all changes as seen". Its confirmation says it also clears rule changes, because the server keeps one watermark for all changes (`changeFeed`, `member.last_review_event_id`).

   The header button "Mark all as reviewed" is removed. "Reviewed" already means three things (task status "In review", review comments, the changes watermark). Every section is sorted longest-waiting first, and Home "Waiting for you" uses the same order.
3. **Task conversations reach the Inbox.** `task_comment` already records whether the owner or an agent wrote each comment (`actor_kind`). Use that:
   - **Tasks for you** shows `for_owner` tasks only while an agent spoke last.
   - **Replies on tasks** shows any task the owner commented on, when an agent commented after the owner's last comment.
   - An item leaves Needs you when the owner comments, presses "Mark as read" ([new data] `task.owner_read_at`), or, for a task for you, when it is done or cancelled.
   - The row shows the latest agent comment (two lines) and opens `/tasks/:id#conversation` with the composer focused.

   Without this fix, #444's "the owner can comment on any task" is write-only.
4. **The back link returns to where the owner came from.** The spec sends the task page back to "‹ Tasks" always. From Inbox, Home or a project, back must return there, labelled with that page's title. "‹ Tasks" is the fallback only for a page opened directly.
5. **Define a request between agents.** A request is a task whose `creator_agent` is an agent and that is addressed to another agent (`task.agent_id`) or, with no agent set, to a role the creator does not take.
   - Waiting on: the addressee while open, in progress or blocked; the reviewer role (else the requester) while in review.
   - Done → "Answered"; cancelled → "Cancelled".
   - "All requests" links to `/tasks?from=agents` ("Created by: Any agent").
6. **Plain filter names on Tasks.**
   - "Agent" (with the option "For agent") → **"Assigned to"**: Anyone, each agent, No agent.
   - "From" → **"Created by"**: Anyone, You, Any agent, each agent.
   - Status default **"Open"** (see 1).
   - "Show archived" is the one name for that checkbox everywhere. Search's new archived option (#290) uses the same label.
7. **Project stage fields cannot contradict.** Drop `staging_version`.
   - Stage is the state of the newest version in flight. A live product whose next version is on staging is "On staging". "Released" means nothing is in flight beyond the live version.
   - "On staging" requires a next version (server rule).
   - Display: "Live 1.2.0 · Staging 1.3.0" or "Live 1.2.0 · Next 1.3.0".
   - The word "waiting" goes.
   - The list shows when the stage was last set, and by whom (agents keep this field, so the owner must see if it is old).

   This still answers #441 ("whether a staging build exists" = stage On staging).
8. **Personal scope rule and name.** The marker is `project.kind` (`work` | `personal`), not `area`: `role.area` already exists as free text and the role page shows it.
   - Personal tasks are left out of: Tasks, Home tiles and the Home project list, Projects.
   - They show in: Inbox (tagged "Personal"), Personal, Search, Activity, Routines (tagged "Personal", no "Area" filter).
   - The Assistant card shows the agents that take the Personal project's owner role. "Set up Personal" asks for that role.
   - "New personal task" opens the task form prefilled with the Personal project and the assistant.
9. **Every slice leaves a usable dashboard.**
   - **Slice order:**
     - `from_agent`, the `from` filter, `owner_read_at` and a server-side Inbox count move into an early server slice (2), so Inbox and Tasks have them.
     - Inbox lands before Tasks, so "Mine" is never removed before "Tasks for you" exists.
   - **The nav shell slice:**
     - Shows only destinations that exist, each retitled to its label: Overview → Home, Approvals → Inbox, Agents & roles → Team, Projects and documents → Projects, the documents hub → Documents.
     - Personal joins the nav with its slice.
     - The current badge rule stays until Inbox lands.
   - **Later slices:**
     - `/read/*` redirects move to the Documents slice; otherwise reading a document would open the editor until then.
     - Home renders only sections whose data exists.
     - The Inbox slice updates the MCP `for_owner` description, which still says "owner Mine flag" and "owner Mine filter" (`src/mcp/server.ts:519` and `:530`).

## Should-fix (not applied; for the implementation PRs)

1. **Badge count from the server.** The rule-change count should come from the server, not from the `/changes` page. `changeFeed` returns at most the 200 oldest unseen events and sorts critical ones only within them (`owner-views.ts:363–408`). With more than 200 unseen changes, a rule change can be missed. Slice 2's Inbox count endpoint covers this; keep it there.
2. **Status change on the task page.** The inline `<select>` that saves on change can save on arrow keys in some browsers. Use a "Change status" menu of buttons, with the blocked-reason prompt.
3. **Control borders.** Form control borders need ≥ 3:1 (WCAG 1.4.11). `--border` is 1.35:1 (light) and 1.49:1 (dark), which is fine for cards but not for inputs. Add `--control-border` `#7d8799` (light, 3.4–3.6:1) and `#66779a` (dark, 3.3–4.2:1).
4. **Team page on the phone.** Add in-page jump links "Agents · Requests · Roles" under the title. These are anchors, not tabs.
5. **One filter pattern.** Routines uses the same FilterBar ("Status" select with counts: All 18, Failing 1, Paused 3, Archived) instead of a chip row, and `FilterChips` is dropped. A chip row reads as the kind of switch the owner asked to remove.
6. **Restore on archived pages.** Every archived detail page shows "Restore" where it shows "Archive" today. The generic `ArchiveControls` in `ui/src/ui.tsx:243` already toggles for roles, projects, documents and tasks, and Routines has its own (`ui/src/screens/routines.tsx:202–218`); keep one control on every kind of item, agents included.
7. **Floating "+" button.** The Tasks list gets bottom padding ≥ 72 px so the 56 px "+" never covers the last row or "Show all".
8. **Empty states.** Drop MCP tool names from empty states ("Agents add projects as they work, or use New project.").
9. **Naming on the task page and role page.** On the task page, "Claimed by" → "Picked up by". On the role page, "Taken by" → "Agents". One verb per concept.
10. **Agent access.** Drop "(current)" from the "Warn only" radio label; the selected radio already shows the current mode.
11. **Accessibility details.**
    - Tab bar: `nav aria-label="Main"`, with the badge in the accessible name ("Inbox, 3 waiting").
    - Filter sheet: a native `<dialog>` that traps focus and closes on Escape, with focus returning to "Filters".
    - Loading regions: `aria-busy`.
    - Times: `<time datetime>`.
    - Tab labels stay ≤ 8 characters so they fit 75 px at 200 % text.
12. **"In progress" colour.** "In progress" uses `--accent-ink`, the link colour, so the pill can read as a link. Use the dot plus neutral text, or a filled `--accent-soft` pill.
13. **Voice parity.** MCP `summary` deliberately omits owner attention. An owner who asks agents by voice cannot get the same "what's waiting for me" list as Inbox. This needs a separate issue and an owner decision, because the omission was deliberate.
14. **Project rows on Home at 375.** Show at most 6 project rows with "All projects", so Agents now and Personal stay within two screens.

## The five open points: recommendations

1. **Fourth phone tab:** **Tasks until the Personal slice ships, then Personal.**
   - After the fixes, Inbox carries every task that needs the owner, and Projects plus the Home tiles open filtered task lists in one tap.
   - The full Tasks list is a search-and-filter job, which belongs on the desktop.
   - Personal is a distinct life area the owner opens on the go.
   - Tasks becomes the first row of More.
2. **Inbox badge scope:** **Agree to exclude ordinary changes.** The badge is exactly the "Needs you" group:
   - tasks for you where an agent spoke last;
   - agent replies on tasks the owner commented on;
   - agent replies to the owner's document comments;
   - unseen changes to working rules and role instructions.

   Blocked tasks and the owner's own unanswered comments do not count. A badge that equals what is listed first is the only kind the owner will trust. One that sits at 99+ teaches the owner to ignore it.
3. **Accent colour:** **Blue.**
   - It matches the mockups.
   - It frees violet for the "In review" state.
   - Contrast checked: white on accent 6.2:1 (light) / 4.6:1 (dark); all text tokens ≥ 5.2:1; status pills 4.9–7.3:1.
   - Reverting is four values.
4. **Removing the Team map graph:** **Agree.** It is a separate mode with no action on it. Its content is kept elsewhere:
   - Platforms → Team.
   - Reporting line → indented Roles.
   - Open tasks per role → Roles rows.
   - Routines per role → role page.
   - Recorded interactions → Requests between agents.

   Between the Team slice and the Requests slice the interaction view is missing. That is acceptable because it was not actionable.
5. **Personal as a project marker:** **Agree, as `project.kind`, not a separate model.**
   - It reuses tasks, routines, documents, comments and history.
   - Several personal projects are allowed (Family, Errands); with more than one, each Personal task row names its project.
   - **The owner must know:** the marker separates the dashboard view only. Every connected agent, on any platform, can still read personal tasks over MCP. If work agents must not see personal matters, that is a separate access feature, outside this redesign. It should be decided before family or health items go there.
