# Audit retention and remaining coverage

`cli audit-prune <keep> <archive.jsonl>` (offline: stop the service first) bounds the eligible live audit rows, not the whole database or the sum of the private archives. It does not run automatically. Use an independent storage/expiry policy for those files (which can contain pre-redaction legacy data), and do not delete one until its retention obligations are satisfied. Pending webhook references can delay pruning; the live feeds report when some history has moved to an archive.

## Implemented first fact: agent slug ownership

A per-workspace table remembers agent slugs seen in audit events or checkpoints, including deleted agents. Existing records backfill on upgrade; inserts maintain the fact in the same transaction. A slug that was never used is still reusable after its agent is deleted. A used one is given to a new agent only when the owner asks for it explicitly in the dashboard (`reuse_slug`, #453); the history recorded under it then reads as the new agent's, and the fact row stays. Portable exports include the fact table as an additive v1 field, while older exports rebuild the facts from the history they carry. If a future release prunes source history, it must version the format before exporting a fact-only representation so older servers cannot silently lose those protections. This migration does not change any pruning eligibility.

## Implemented second fact: task notice routing

Surviving tasks retain the agent named on their first creation event and whether a closure notice has ever been recorded. The closure flag records a notice, not every move into a closed status: an agent closing its own task still generates no notice. Legacy exports rebuild the facts from their source events; current exports carry the task fields. These facts let new comments route to the original creator and prevent another first-closure notice after reopening. A migration for the session inbox is described below; the notice creation facts alone do not change retention eligibility.

## Implemented third fact: connection activity for duplicate protection

A per-workspace set records non-approval activity by platform ID, agent ID, or agent slug, without copying event payloads. Deduplication checks this set and resolves agent ownership against the current platform assignment, not a stale historical assignment. Existing rows backfill on upgrade and event inserts maintain the set in the same transaction. SQLite backups preserve it. Portable workspace imports deliberately omit the private connection-state table, replay the activity from portable journal rows, and do not create authenticated connections. Before pruning connection rows, decide whether portable exports should carry redacted attribution facts for later reauthorization or explicitly reset connection history while retaining it in private backups. Portable imports still rely on the journal rows they carry to replay this activity.

## Implemented fourth fact: role suggestions per stable platform

Role suggestions use distinct pairs of stable platform ID and known role ID. Upgrades backfill from the four prior attribution sources (events, versions, task comments, and checkpoints); new writes store the same fact in their transaction. The OAuth path already records the stable platform rather than the accepted client alias. Deleted roles drop their facts, archived roles are hidden while archived, and arbitrary or unknown claims do not become durable metadata. These remain suggestions until confirmed by the owner. Private platform observations are not part of portable ownership transfer, since portable import does not bring back authenticated platforms. SQLite backups preserve them. This migration does not change pruning eligibility.

## Implemented fifth fact: bounded closed-task inbox

The session inbox reads a private projection of at most 500 closed-task notices per workspace, the previous scan limit. The trigger writes notice metadata with the original event and does not copy the task or comment body; those still come from the current task and comment. Upgrade backfills the latest 500 and portable imports rebuild from the event rows they carry. Keep event-pruning eligibility unchanged until the portable format can carry a projection whose original events were removed, and until pending webhook references are handled independently.

## Path to a total live-log cap

1. Preserve the bounded inbox projection in a versioned portable format before pruning its source events, and finish separating pending delivery references from the journal. Durable identity and suggestion facts are already separated. State can grow with distinct identities; a log cap cannot also promise a fixed database size.
2. Backfill facts from current events and other canonical sources. Include the facts in the portable format and local backups; check equivalent decisions after migration/export/import, including restoring data with a previously advanced archive cursor. Continue dual-reading in the migration release and do not prune facts needed by installations with older readers.
3. Remove retention exemptions only after domain consumers use the fact tables. Retain pending delivery references until queue payloads are standalone or delivered. Provide a real cap with a disclosed buffer for in-flight work (or backpressure when the buffer fills), explicit cursor-gap responses, and private durable archives. Archived rollback targets may require manual recovery; do not replay a compensating change from an untrusted archive. Row limits do not reclaim SQLite disk pages automatically.

## Remaining coverage

- Existing connection repair/transfer maintenance and automatic role prefill rely on legacy event formats or internal reconciliation. They are not a complete per-field change history.
- The owner can compensate recorded coordinator platform settings, routing, allow-lists, and agent changes from the log. A complete receipt and matching current values are required. Creation is compensated by archiving, not deleting. Restoring an implicit single-agent setting requires the same recorded agent; dropped assignments require the recorded agent revision. Old receipts missing those facts are retained but are not automatically reversible.
- Selective rollback covers versioned content and supported task, role-list and archival mutations. Credential rotation, destructive mirror/webhook removal and restore are not reversible through the audit log.
- A manual GitHub sync emits one result receipt without logging upstream errors or content. Scheduled mirror refreshes retain their existing role-assignment events, not per-issue mirror diffs.
- Better Auth commits and filesystem replacements are external boundaries. Recording the audit receipt after success is not a distributed transaction across those changes and SQLite.
