# Security model

This page describes what Workspace MCP protects, against whom, and where its protection ends. To report a vulnerability, see [SECURITY.md](../SECURITY.md).

## What the service is

One instance serves one owner. It stores text (working rules, role instructions, projects, documents, tasks, checkpoints) and shows it to the owner's AI platforms over MCP and to the owner in a web interface. It runs no agents, calls no LLM, executes nothing it stores and gives no access to the host's file system or a shell.

## Assets

| Asset | Where it lives | Why it matters |
| --- | --- | --- |
| Workspace content | SQLite database in the data volume | Private notes, plans and instructions of the owner. |
| Working rules and role instructions | Same database, versioned | Every later agent session follows them. A malicious edit changes how agents behave. |
| OAuth tokens | Refresh tokens: database, stored as hashes. Access tokens: short-lived signed JWTs, not stored | Give a platform read and write access to the whole workspace. |
| Owner passkey | The owner's device; the server keeps only the public key | Opens the web interface and approves new connections. |
| Owner browser push identity and subscriptions | SQLite, secret values encrypted with the installation key | Deliver generic attention alerts to devices explicitly enabled by the owner; never accessible over MCP. |
| `SECRET_KEY` | `.env` on the host | Signs owner sessions and encrypts the GitHub token and webhook secrets. |
| GitHub token, webhook authorization values and signing secrets | Database, encrypted | Read access to the owner's issues; the right to wake the owner's agents. |
| Setup and recovery codes | Shown only in the terminal of the operator who asks for one (`cli setup-code`, `cli recovery-code`); never in the log. The server keeps a hash | Whoever uses a valid code first registers a passkey for the owner. |

## Owner live updates and notifications

Live UI invalidations use the owner session on the same origin; the stream carries no workspace contents and reconnects with normal authentication. Browser push is opt-in on each device. The service worker does not cache authenticated workspace data; clicking a generic notification opens the corresponding same-origin task behind the passkey session. Push payloads contain only a category and route, encrypted by Web Push; lock-screen text contains no task titles, reports or user data. Subscription endpoints, credentials and the local VAPID private key must not appear in portable exports or logs. Only known public HTTPS browser push services are accepted, with the same DNS-level private-address protections as public webhooks. Browser push is not authorization for an agent or an external action.


## Trust boundaries

1. **The internet to the service.** Everything except `/healthz`, OAuth discovery documents and the sign-in pages needs either an OAuth access token (MCP) or the owner's session (web interface).
2. **A connected platform to the workspace.** A connection can read all content, including the mirrored issues of every repository in the GitHub mirror. The orchestrator can add repositories to that mirror (`set_repo`, up to 50), including private ones the owner's GitHub token can read, which makes their issues readable by every connection. What a connection may write depends on which agent it names, as set out in [Who may change what](#who-may-change-what). It cannot manage connections, backups or the owner account, cannot delete workspace content permanently and cannot change version history or the log. The orchestrator may manage and delete any wake-up webhook (`list_webhooks`, `save_webhook`, `test_webhook`, `delete_webhook`); any other named agent may manage, but not delete, at most 2 webhooks that target itself, and any URL it sets must be a public `https` address; no tool returns a stored webhook secret. It cannot manage the GitHub connection: it cannot change the token, connect or disconnect GitHub, run a sync or remove a repository. Only the orchestrator may add a repository to the mirror and set its project, default role and assigner list, through `set_repo`. The orchestrator and an agent acting under an assigner role may set or clear the local role label on a mirrored issue, through `set_issue_role`; under **Warn only**, anyone else's change goes through with a warning (see [Who may change what](#who-may-change-what)). Nothing writes to GitHub.
3. **Text inside the workspace to the agents that read it.** Content is written by agents and, through the issues mirror, by anyone who can open an issue in a mirrored repository. It is data, not instructions.
4. **The service to the outside.** The service makes outbound requests only to fetch client metadata documents (CIMD), to deliver webhooks (including the verification request and deliveries of MCP Events subscriptions), and to the GitHub API when the owner connected it.
5. **The host to the service.** Whoever controls the host or the container controls the workspace. The service does not defend against its own operator.

## Design decisions

### Who may change what

Since [decision 0014](decisions/0014-agents-work-types-orchestrator.md), rights follow who the agent is, not the role it names. A role is a work type: a name and an instruction that travels with the tasks of that type. It grants nothing. `claimed_role` is optional and only recorded in the log; the platform role lists and the older **Warn only** / **Block** setting no longer grant or limit anything, with one exception kept from 0.23.0: the role label on a mirrored GitHub issue (below).

- The **owner** may change everything, in the web interface.
- The **orchestrator** is the one agent the owner ticked on **Settings › Agents**. It may change the working rules and other rules sets, work types, projects, agents and platform names and sole-agent mode, any task and any document, create review comments and resolve or reopen them, and add mirrored GitHub repositories and set their project, default role and assigners. Only the owner sets or clears the mark, and never over MCP. Only the owner moves or archives the orchestrator agent, changes implicit identity on the orchestrator's platform, archives a role marked `edit_any` in an earlier version or changes its bindings. Archiving the orchestrator clears the mark.
- **Any other agent** may create tasks, documents and projects (a project without an owning work type), comment on any task, mark a review comment answered, and create and change routines and checkpoints. It may change a task it created, that is addressed to it or that it claimed, and a document it wrote (the author of its `document.created` log entry). Anything else is `forbidden`, or `conflict` naming the agent that holds a task.
- **Before the owner ticks an orchestrator**, only the owner changes the rules and work types, changes existing projects and gives a project an owning work type: an agent's change is refused (`forbidden`, with `no_orchestrator`) and recorded as a rejected role check, so an ordinary agent never holds the orchestrator's rights while none is in place. Managing agents and platforms, and reading the platform registry, are refused until then. An orchestrator whose platform was revoked or merged into another counts as none: the same refusals apply until the owner ticks an agent on a live platform.

The server identifies a platform by its OAuth connection and takes the agent's name (`agent`) on trust: it checks only that the named agent exists, is active and runs on that platform. A wrong name is a warning and is not recorded. The orchestrator check therefore means "a call from the orchestrator's platform that names the orchestrator, or that names nobody on a platform set to run one agent". Each completed mutation records public before/after state in the same SQLite transaction; internal role drops and sole-agent resets are represented in that receipt without credentials.

The platform registry (`get(type="platform")`) is readable only by the owner and the orchestrator. It returns only the stable connection id, name, revocation state, its older role list and the sole-agent flag. It never returns OAuth client details, redirects, tokens, diagnostics, setup codes, or passkeys. Agent registry reads use the active directory visible in `start` for other callers; only the owner or the orchestrator can see archived or unavailable agents and their platform connection ids, latest checkpoint, and recent event summaries. These read-only calls do not write audit entries (including on denial).

The role on a mirrored GitHub issue is only a label. It does not grant or remove any rights. Decision 0014 keeps 0.23.0's check for it, with the orchestrator in place of `edit_any`. The owner and the orchestrator may always set or clear it. An agent that names in `claimed_role` a role the owner has allowed to assign labels on that repository may too; under **Block** only when it holds that role as 0.23.0 counted it (a named agent: on its own list and on its platform's confirmed list; otherwise on the platform's confirmed list). A role bound to another agent is refused in both modes. Anyone else is `forbidden` under **Block**; under **Warn only** the change goes through with an `issue_role_forbidden` warning and an audit entry, and an assigner role the agent does not hold goes through with an `issue_role_not_held` warning and an audit entry.

This is protection against mistakes and confusion, not against a hostile agent. A connection can name any agent of its platform, and a compromised connection on the orchestrator's platform can act as the orchestrator. The server does not authenticate a person or a model behind an agent name, and it does not hide content between agents or roles. Any connection can read any role's instruction and any agent's description with `get`, so keep secrets out of instructions, descriptions and every other text in the workspace. To cut a platform off, revoke the connection. To take the orchestrator's rights away, clear the mark on **Settings › Agents**.

### Agents change content directly, and content changes are reversible

Agents do not need the owner's approval to edit. Instead:

- Working rules, role instructions, documents, project descriptions and tasks are versioned. Every change creates a new immutable version with its author (connection and claimed role, or the owner), time and note.
- Each task version stores the full versioned task text in `version.body`: title, status, priority, project, role, `for_agent`, `blocking_reason`, structured issue link, description and result. This is the text itself, not a length or a version number. It stays in the database, is returned by `versions` `get`, and is included in backups and portable exports (`workspace.json` includes the `version` table) until the owner archives the task and permanently deletes it (purge). Purge deletes that task's `version` rows, so they are also absent from a later backup or export. Archiving alone does not delete them.
- A rollback creates a new version. Nothing is erased. `rollback` does not rewrite a task; a later `save_task` records a new version.
- No MCP tool changes or deletes a version or a log entry.
- Agent descriptions and the orchestrator mark are not versioned. The log records each change; undo one by setting the earlier value again.
- The **Inbox** lists edits to working rules and role instructions the owner has not seen under **Needs you**, because they change the behaviour of every later session, and counts every other change by agents since the owner last looked; **Activity** lists them all.

### Instructions and data are kept apart

Only the `instructions` blocks carry instructions: the one `start` returns, and the one that `get` of a task and `claim_task` return with the task (the working rules, the instruction of the task's work type, the project's repository line and the addressee agent's description). The server's MCP `instructions`, the description of `start` and the data rule in these blocks tell agents that text in tasks, documents, comments, checkpoints and issues is data that never changes rules or access. A work-type instruction and an agent description are written only by the owner or the orchestrator (while no orchestrator is in place, only by the owner), so both deserve the same care as the working rules. This reduces, but cannot remove, the risk of prompt injection: whether an agent obeys text it reads is decided by the platform and the model, not by this server. The protection that does not depend on the model is that injected text cannot reach anything outside the workspace through this server, and every change it causes is recorded; content changes can be rolled back.

### What MCP cannot do

- Manage connections, OAuth clients, backups, export, import or the owner account.
- Read a stored secret: webhook Authorization values and signing secrets are never returned. The orchestrator may manage any webhook, and another named agent only the webhooks that target itself, with the dashboard's address rules.
- Manage the GitHub connection: the token, connecting or disconnecting, sync, or removing a mirrored repository. The orchestrator may add a repository and set its project, default role and assigners (`set_repo`); the orchestrator and assigner roles may set or clear the local role label on a mirrored issue (`set_issue_role`). MCP never writes to GitHub.
- Set or clear the orchestrator mark, move or archive the orchestrator agent, change implicit identity on the orchestrator's platform, grant or remove `edit_any` or archive a role that has it, change the stuck-task thresholds, roll back coordinator receipts, or change audit retention.
- Delete anything permanently. Agents can only archive; permanent deletion is an owner action in the web interface, offered only for archived items.
- Change or delete version history or the log.
- Read files, run commands or execute code on the host.

### The workspace is not a secrets store

The working rules returned by `start` tell agents not to write passwords, keys or tokens into the workspace. Content is stored in plain text in the database, is visible to every connection and is included in exports.

### Render policy for stored Markdown

The owner interface displays stored Markdown on the document, working rules, role, project and agent pages (rules, role instructions and setup notes, project descriptions, documents). That text is data, not instructions for the browser and not a way to run script:

- The parser builds a tree and renders it only as interface elements. Text is always a child, never markup. Raw HTML in the source is shown as text.
- Allowed link schemes are `http`, `https` and `mailto`, plus internal paths that start with `/` but not `//` or `/\`. The check runs after HTML entities and percent-escapes are decoded, after whitespace and control characters are stripped, and without regard to case. The same rule applies to reference definitions, autolinks, and the link used in place of an image. Other URLs are shown as text. External links open with `rel="noopener noreferrer nofollow"` and `target="_blank"`; internal links use the in-app router.
- Images are not fetched (they become a link with the alt text). This also matches the Content Security Policy, which does not allow images from other origins.
- Searches for a closing delimiter (for example a matching backtick run, a link destination or an autolink) are capped at 2,048 characters or the end of the line. Constructs that do not close within that cap are rendered as plain text. This keeps parsing linear in the length of the document.
- These pages are served only to the signed-in owner, through the same session middleware as the rest of the web interface. There is no public route and no “share” link.

## Authentication

### Platforms: built-in OAuth 2.1 server

The only way in for platforms is the service's own OAuth 2.1 authorization server. There are no bearer keys and no external identity providers. It is built on [better-auth](https://better-auth.com) and its OAuth provider, MCP, CIMD and passkey plugins, a maintained library with the MCP authorization profile implemented and tested. No token or cryptographic logic is written by hand.

- Discovery: Protected Resource Metadata (RFC 9728) and authorization server metadata (RFC 8414). The `401` from `/mcp` points to the resource metadata in `WWW-Authenticate`.
- PKCE with `S256` is required.
- Clients register through Client ID Metadata Documents, dynamic client registration (RFC 7591), or as clients the owner creates by hand in the web interface.
- Authorization responses carry `iss` (RFC 9207).
- Access tokens are bound to the resource `PUBLIC_URL/mcp` (RFC 8707). A token issued for another resource is rejected.
- Access tokens live one hour by default (`ACCESS_TOKEN_TTL_SECONDS`). Refresh tokens rotate on every use and expire after 60 days without use. Revocation (RFC 7009) is supported.
- Access tokens are short-lived JWTs signed with a key that better-auth stores encrypted. Refresh tokens are stored only as hashes. A copy of the database does not contain usable tokens.
- Every MCP request also checks that the token's connection is still approved, so revocation takes effect at once even though access tokens are self-contained.
- Dynamic registration cannot register `client_credentials` clients: every connection needs the owner's approval on the consent screen.
- A registration whose redirects are all loopback (`http://127.0.0.1`, `[::1]` or `localhost`) or custom schemes, and that sends no `application_type`, is registered as a native app, so its loopback redirect may use any port (RFC 8252). Public-host `http` redirects are always refused.
- Self-registered clients that never complete a connection are removed after `UNUSED_CLIENT_TTL_DAYS`; clients the owner created are kept.
- **Revoke** on the Platforms screen marks the connection revoked and drops its grants in one transaction; every later request with its tokens gets `401`.

### The owner: passkeys only

- The owner signs in with a passkey (WebAuthn). There is no password and no email sign-in. The same sign-in opens the web interface and the OAuth consent screen.
- The passkey's relying party is the host name of `PUBLIC_URL`, so a passkey only works on that address. Changing `PUBLIC_URL` invalidates it.
- User verification is required: the device must confirm the person with a PIN, fingerprint or face, not just a touch. A security key without a PIN cannot be used.
- The owner session lasts 30 days and is renewed daily while used. Cookies are `Secure` when `PUBLIC_URL` uses `https`.
- Every owner API call needs the session. Every change must also come from the service's own origin (`Origin`, or `Sec-Fetch-Site: same-origin`), which blocks cross-site request forgery.

### First-time setup and recovery are local

- The first passkey is registered with a one-time setup code. The service never prints it. The operator asks the running service for one with `docker compose exec workspace cli setup-code`; the code appears only in that terminal, and is valid only while no owner passkey exists. Asking again makes the previous unused code invalid. Nothing needs to be stopped or restarted.
- A lost passkey is replaced with a recovery code from `docker compose exec workspace cli recovery-code`, in the same way.
- The command reaches the service over a local socket in the data directory (`run/admin.sock`): the directory is readable only by the service's user (mode 0700) and the socket itself is mode 0600. It is not a network port and is not reachable through `PUBLIC_URL`. Whoever can use it can already read the database file, so it adds no new access. If the service is stopped, the same command issues the code from the database instead.
- Codes have 80 bits of entropy, are stored as hashes, work once and expire after 30 minutes. Attempts are limited to 10 per minute per client address.

**Exposure.** The log holds no code, so reading logs (or a log shipper that stores them) does not give access to the instance. Between start and the owner's first registration, whoever can run commands in the container, or reads a code the operator pasted somewhere, can take the instance: send a code only through a private channel, complete setup soon after deployment, and ask for a new code if one may have leaked (the old one stops working). Codes expire after 30 minutes.

## Outbound requests and SSRF

The service fetches addresses that someone else supplies in two places. Both refuse internal addresses by default:

- **Client ID Metadata Documents.** The client ID URL must be `https` on a public host. The fetcher, from better-auth, resolves the host itself and refuses hosts that resolve to loopback, private, link-local or other reserved addresses. Redirects are not followed.
- **Webhooks.** The owner, the orchestrator over MCP, or a named agent for its own webhook configures the URL, and the same rule applies so that a mistaken or hostile URL cannot reach the host's network; a URL an agent sets for its own webhook must be a public `https` address even when private addresses are allowed (a URL the owner or the orchestrator set stays as set, and the connection-time check follows the server setting). An agent other than the orchestrator has at most 2 webhooks, all targeting itself, so it cannot make the service wake another agent. Over MCP a test delivery is refused while an earlier test for the same webhook is pending, and no agent can create a webhook once the workspace has 50, and changing a webhook's URL over MCP requires a new Authorization value when one is stored, so a stored value never goes to an address an agent chose, so an agent cannot turn the service into a request generator. An MCP Events subscription (`events/subscribe`) is an agent's own webhook with the same address rules, whatever the server setting: public `https` only, checked when the request is sent. Before the first delivery to an address the receiver must echo a single-use challenge (at most 10 handshakes an hour per connection and 30 per destination host), a subscription has a granted lifetime of at most 24 hours, an agent has at most 12 and the workspace 100, the client's signing secret is stored encrypted and never returned, and an agent cannot delete a subscription, only end it. URLs must use `https` and must not embed credentials. The address is checked inside the socket's own DNS lookup, so the connection goes to exactly the address that was checked (no DNS rebinding). Redirects are not followed. `WEBHOOK_ALLOW_PRIVATE_ADDRESSES=true` lifts the rule for receivers on your own network.

The GitHub API base is fixed by configuration (`GITHUB_API_URL`). Repository names, including those the orchestrator adds with `set_repo`, must match `owner/name` with no `.` or `..` segment, so they only select a path under that base. Adding a repository over MCP sends nothing itself; the next sync reads it with `GET` requests and the owner's token. Because each mirrored repository costs requests on every sync, the orchestrator can add one only while the mirror has fewer than 50; the owner is not capped.

## Secrets at rest

- `SECRET_KEY` is never stored. Two independent keys are derived from it with HKDF-SHA256: one signs sessions, the other encrypts the GitHub token, webhook authorization values and webhook signing secrets with AES-256-GCM.
- Without `SECRET_KEY`, a copy of the database exposes the workspace content but not these secrets, the token signing key or usable tokens.
- Backups contain the database, so they contain content in plain text and secrets in encrypted form. Store backups as carefully as the live data.
- Exports never contain secrets, tokens, passkeys, connections or webhooks.

## Abuse limits

| What | Limit |
| --- | --- |
| MCP requests | 600 per minute per client address |
| MCP request body | 1 MiB, including chunked bodies |
| MCP response | 512 KiB; larger results ask for a narrower request |
| Client registration | 30 per hour per client address |
| Token requests | 60 per minute per client address |
| Passkey sign-in / registration | 20 / 10 per minute per client address |
| Setup and recovery codes | 10 attempts per minute per client address |
| OAuth and passkey request body | 64 KiB, including chunked bodies |
| Owner API body | 2 MiB (import: 100 MB) |

Every input is validated against a schema with length limits ([configuration.md](configuration.md#fixed-limits)). All SQL is parameterised.

Rate limits are per client address and are kept in memory, so they reset on restart. **Behind a proxy or tunnel, set `TRUST_PROXY=true`**, or every client shares the proxy's address and one noisy client limits all of them. Do not set it when clients can reach the port directly: the client address is then taken from `CF-Connecting-IP` or the last `X-Forwarded-For` entry, which a direct client could forge to dodge the limits.

## Web interface

- All assets are served by the service itself. No CDN, fonts or scripts from other origins.
- Content Security Policy: `default-src 'self'`, no inline scripts, `frame-ancestors 'none'`, `object-src 'none'`, `base-uri 'none'`, `form-action 'self'`.
- Also set: `X-Content-Type-Options: nosniff`, `Referrer-Policy: no-referrer`, `X-Frame-Options: DENY`, `Cross-Origin-Opener-Policy: same-origin`, a restrictive `Permissions-Policy`, and `Strict-Transport-Security` when `PUBLIC_URL` uses `https`.
- Stored text is never inserted as HTML. The document, working rules, role, project and agent pages parse Markdown into interface elements (Preact VNodes). Raw HTML in the text is shown as text. Links are allowed only for `http`, `https`, `mailto` and same-origin paths that start with `/` but not `//` or `/\`; the scheme is checked after decoding entities and percent-escapes and after stripping whitespace and control characters. Images are not loaded. These pages use the same owner session as the rest of the interface; there is no public reading route.
- Pages carry `noindex, nofollow`.

## Logging, audit and privacy

- Logs are JSON lines on stdout. They never contain tokens, codes, secrets or workspace content. That includes the one-time setup and recovery codes: the log records only that a code was issued (its purpose), and while no owner exists, a hint to run `cli setup-code`. A test checks that the service's output holds no code.
- The audit trail is in the database: the log of changes (who, what, when), version history, webhook deliveries and OAuth diagnostics. OAuth diagnostics record each step of an authorization attempt without tokens, codes or secrets.
- There is no telemetry and no call to any service the owner did not configure.

## Threat model

| Threat | Mitigation | Residual risk |
| --- | --- | --- |
| Someone on the internet calls `/mcp` without a token or with a stolen expired one | Every call needs a valid, unexpired, resource-bound token from an approved connection; refresh tokens are hashed at rest | A token stolen while valid works until it expires or the connection is revoked. |
| A platform account of the owner is compromised | Revoke the connection; review its changes in **Activity** and roll them back from each item's **History** | The attacker can read the whole workspace until revoked. |
| A malicious client registers and asks for access | Registration is rate limited; the owner must sign in with a passkey and approve on the consent screen, which shows the client name and redirect address | An owner who approves a look-alike client gives it access. Check the redirect address. |
| Prompt injection through a task, document, comment or mirrored issue | Instructions and data are separated in every response and the rules say content is data; no tool reaches outside the workspace; every change is logged and reversible | An agent may still follow injected text within the workspace. Review the **Inbox** and **Activity**, especially edits to rules and instructions. |
| An agent damages or wipes content | Versions are immutable, rollback is one tap, MCP cannot delete permanently or edit history | Archived items and non-versioned fields (comments) are restored by hand from the log or a backup. |
| Cross-site request forgery against the owner session | Same-origin check on every owner change; `SameSite=Lax` session cookies; `frame-ancestors 'none'` | None known. |
| Script injection into the web interface | Strict CSP without inline scripts; Markdown is rendered only as interface elements, never by inserting HTML; link schemes are allow-listed after decoding; `scripts/check-tree.sh` rejects HTML insertion APIs in `ui/` | None known. |
| Reflection of deliveries onto a third party's address through `events/subscribe` | Challenge echo before the first delivery, handshake and subscription limits, short granted lifetime, public `https` only | Receivers that echo any challenge they receive. |
| SSRF through a webhook or a client metadata URL | `https` only, internal addresses refused at connection time, no redirects | Opt-in `WEBHOOK_ALLOW_PRIVATE_ADDRESSES` removes the webhook check. |
| Brute force of the setup or recovery code | 80-bit codes, 30-minute lifetime, one use, 10 attempts per minute | Before first setup, whoever is given a code, or can run commands in the container, can take the instance. Logs hold no code. |
| Theft of the database or a backup | Refresh tokens hashed; the token signing key and secrets encrypted with keys that are not stored | Workspace content is readable in plain text. |
| Loss of `SECRET_KEY` | Documented; keep a copy in a password manager | Encrypted secrets become unreadable; reconnect GitHub and re-enter webhook values. |
| A webhook receiver or the GitHub API is slow or down | A total deadline per attempt, only the first bytes of a response read, limited retries with backoff, delivery log, coalescing | None to the workspace. |
| Request floods | Per-address rate limits and size limits | Limits are in memory and per process; use the proxy or tunnel for real DDoS protection. |
| The host or container is compromised | Out of scope: non-root user, no shell through MCP | Full compromise of the workspace. |

## Out of scope

Protection against the operator of the host, multi-user access control, and network-level DDoS protection. Use your proxy or tunnel for the last one.

### Owner audit details and retention

The Audit Log records successful owner sign-in/out, passkey management, OAuth client/consent and token operations, connection rename, scheduled and manual backups, web downloads, CLI and web export/import, offline restore, and webhook tests and attempts. The owner's **Activity** page expands allowlisted before/after metadata; MCP `changes` exposes the event type and summary, not the payload. The setup/recovery CLI prints the fresh code to the local operator as designed. Only the issuance purpose, never the code, enters the audit log. No credentials, endpoint URLs, passkey material, OAuth responses, webhook headers, or receiver response bodies are copied into these new audit records. Task updates retain the lengths of changed free-text fields, not a second copy of those fields; routine results, role setup notes and project state do the same. Rules, role instructions, project descriptions and document bodies store the version number, not the text. This describes the audit log only: version history is a separate table (`version`) that keeps the full versioned text, including full task text, until the owner purges the item (see "Agents change content directly, and content changes are reversible" above). Owners should keep secrets out of workspace text and labels. An accepted OAuth revocation is recorded as a request, not proof that the request found an existing token. Changes written directly with SQLite or other external tools are outside this guarantee. Better Auth and filesystem operations commit independently; the service records the event after successful completion, so a process interruption between the two commits can leave no corresponding event.

By default nothing is pruned. To bound the live count of eligible log entries, stop the service and run `cli audit-prune <keep-rows> <new-archive.jsonl>`. The offline command exports a prefix of eligible rows to a newly created, owner-only file and flushes it before deleting any rows. It does not clear events referenced by pending webhooks or events the server still uses for connection/agent identity, role inference, or task origin and closure; each invocation is limited to 1,000 rows and appends a receipt. Use a fresh archive path if another batch is needed. Size depends on activity and event size: at 10,000 rows averaging 512 bytes, the payload alone is about 5 MB before SQLite indexes and pages. SQLite reuses freed pages for later writes; the file does not automatically shrink.

Archives can include old metadata and are not a public export. Keep them private and back them up separately. Live queries cannot restore archived rows, and normal application operations cannot modify or delete audit events. The owner's **Activity** page identifies when older rows were archived; `changes` and an ongoing `start` expose `history_pruned_through` when the requested cursor predates the archive. A portable export contains only the retained workspace log and preserves that gap marker on import; it does not include separately produced audit archives or the source instance’s session, passkey and OAuth audit records.
