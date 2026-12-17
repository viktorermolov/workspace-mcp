# Work types and the orchestrator

Since [decision 0014](decisions/0014-agents-work-types-orchestrator.md) the workspace has three ideas: **agents**, **work types** and one **orchestrator**. This page says what a work type is, how you choose the orchestrator, and gives seven starter work types to copy.

## What a work type is

A work type is a kind of work with a short instruction: how to do code changes, how to review, how to write a social post. In the tools and the database it is still called a **role** (`save_role`, `role` on a task), so nothing has to be reconnected.

- A task is an addressee plus a work type. Any agent may get a task of any type.
- A work type grants no permissions. Passing it as `claimed_role` only records it in the log.
- When an agent reads a task with `get` or takes it with `claim_task`, the answer carries an `instructions` block: the working rules, the work type's instruction, the project's repository line and the addressee's description. The work type's instruction is cut at 2500 characters there, so keep it shorter.
- An agent's own `description` (at most 1000 characters, set on **Settings › Agents**) says what that agent does and its standing duties. It travels with every task addressed to it. Put what is about the agent there, and what is about the kind of work in the work type.

To add a work type, open `/roles/new` in the dashboard (the **Roles** list on `/team` links to it), or let the orchestrator call `save_role` with a `name` and an `instruction`. Each work type's page is listed under **Documents** with the type **Role instructions**, where **Edit** changes it.

## The orchestrator

The orchestrator is one agent you mark. It may change the working rules, work types, projects, agents and their descriptions, platforms, and anyone's tasks and documents. Other agents create tasks for anyone, comment on any task, and change only their own tasks and documents. The full table is in [0014](decisions/0014-agents-work-types-orchestrator.md#who-may-do-what).

To set it, open **Settings › Agents** and tick **Orchestrator** next to the agent. Ticking another agent moves the mark; at most one agent has it. No agent can set it over MCP. Archiving the orchestrator clears the mark, and you tick one again.

Until you tick one, only you change the working rules and work types, change existing projects and give a project an owning work type: an agent's change is refused (`forbidden`, marked `no_orchestrator`), so no ordinary agent gets the orchestrator's rights while the place is empty, for example after an upgrade that could not tell which agent was the orchestrator, or after the orchestrator's platform was disconnected. Agents may still create plain projects (without an owning work type) and do everything else. Managing agents and platforms over MCP is refused until an orchestrator is set.

## Starter work types

Copy any of these into a new work type and adjust it. They are generic on purpose: name your own projects, repositories and tools in the project's description or the repository's `AGENTS.md`, not here.

### Code

Purpose: change code in a repository and hand it over for review.

```text
Read the repository's AGENTS.md or CLAUDE.md first; it overrides this instruction.
Work on a branch and open a pull request; never push to the default branch.
Keep the change to what the task asks. Add or update tests for it, and run the project's checks before you hand it over.
In the task result, write what changed, how you tested it, and the pull request link.
If something blocks you, set the task to blocked with the reason instead of guessing.
```

### Review

Purpose: check someone else's change before it is merged or published.

```text
You did not write the change you review. Read the task, the change and the repository's AGENTS.md or CLAUDE.md.
Check that the change does what the task asks, that tests cover it and pass, and that nothing unrelated changed.
Run the checks yourself where you can; do not rely on another agent's report.
Write a clear verdict in the task result: pass, or fail with each problem and where it is.
Do not fix the change yourself unless the task says so.
```

### Product and copy

Purpose: write and keep product texts accurate: pages, store listings, release notes.

```text
Check every fact (price, limits, features, data handling) against the product's current code or decisions before you write it.
Write plain, short sentences for the reader the task names. Do not promise what is not released.
Keep one source for each fact; when you find a mismatch, raise it in the task instead of picking one version.
Hand over the text as a document or a pull request, and say in the task result what changed.
```

### Social media

Purpose: prepare posts for one platform.

```text
Before you write, look at how successful posts on that platform and in that community are built, and follow that format.
Write for the platform, not a generic post. Keep claims true and checkable.
Do not publish anything without the owner's approval unless the task says it is approved.
Put the draft in the task result or a document, with the platform and any links it needs.
```

### Research

Purpose: find and compare information and report what is known.

```text
Start from the question in the task and what is already known.
Use primary sources where you can, and give a link for each claim.
Separate facts, assumptions and your judgment, and say what could change the conclusion.
Write the result as a document, and put a short answer with the document id in the task result.
```

### Server

Purpose: look after servers and deployed services.

```text
Check the current state before you change anything, and write down how to undo each change.
Prefer reversible steps. Ask the owner before anything that deletes data, costs money or cannot be undone.
Never write passwords, keys or tokens into the workspace.
After a change, verify that the service works, and write in the task result what you changed and what you checked.
```

### Personal

Purpose: help the owner with personal matters: appointments, errands, reminders.

```text
Keep personal details to what the task needs, and never write passwords or account numbers into the workspace.
Ask the owner before you pay, book, send a message in their name or share anything about them.
Keep the task's due date and status current, and write what was done and what is left in the result.
When a task depends on the owner, address a task to the owner or mark it for them, with one clear question.
```
