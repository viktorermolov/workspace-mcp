## [Unreleased]

### Added

- CI labels pull requests that change existing tests, add a skip or only, or lower coverage. (#196)
- Agents & roles brings agent status, platform, role and workload together in a dashboard list. (#279)
- The owner can compensate supported Log entries. MCP adds `rollback_event` and action, actor, and time filters for `changes`. (#264, #209)
- Owner audit Log records redacted auth, connection, backup, import/export and webhook receipts. The offline audit archive preserves rows before pruning and discloses retained-history gaps; portable exports omit auth receipts. (#265, #209)
- Owners can associate a role with a project and reserve it for one named agent on a confirmed single-agent platform. Bindings survive workspace export and import. (#48)
- Added MCP directory package metadata and an OCI ownership label for the container image. (#247)
- MCP `versions` can list a role’s setup-notes history by role ID or slug. (#239)
- MCP task reads include reverse dependencies, and search can opt in to prerequisite IDs for task results. (#238)
- MCP `summary` reads exact workspace counts, routine previews, review counts, and workload per visible role or agent without paging through tasks. (#237)

### Changed

- The desktop shell now has navigation icons, a pinned owner card, and a top bar for search and notifications. (#272)
- Task details show parent and dependent links, claimant identity, the owner author, and archive and truncation indicators. (#282)
- Project and agent previews show exact totals, identify hidden rows, and link to complete document, work, and activity lists. (#288)
- Tasks shows agent assignments and priority in List and Kanban, filters by agent or archived role, and warns when matching tasks exceed the view limit. (#283)
- Overview now shows contrasting project progress, routine filter tiles, and a three-column desktop dashboard at 1200 px and above. (#273)
- On screens below 900 px, Overview puts Tools near the top and uses the same destination icons as the main navigation. (#245)
- The dashboard uses navy dark surfaces, one contrast-safe violet accent across both themes, and filled, labelled status chips. (#269, #270)
- Search highlights follow the dashboard’s light and dark palettes. (#241)
- Primary workspace pages share a responsive header with its navigation icon, subtitle and actions. (#271)
- Publishing now requires a QA PASS status on the exact release commit. Hotfixes use an expedited QA check without bypassing the gate. See [release QA](docs/releases.md#release-qa). (#197)
- Routines shows filterable status counts and a stable desktop table beside the inspector, with more informative cards on phones. (#274)
- The UI tree check rejects additional string-to-markup and string-to-code APIs, and requires callback-only timers. (#78)

### Fixed

- Item history shows newest events first, loads older pages without losing recent changes, and lists the author’s role only once. (#286)
- Archived agents are clearly marked, excluded from active role and map counts, and can be restored by the owner. (#287)
- On phones, Kanban switches directly to a status lane and keeps all status counts in reach. (#285)
- Import checks task and role parent hierarchies in linear time, keeping role depth limits unchanged. (#96)
- Shared buttons and button-style links use a consistent 44 px minimum tap-target height. (#244)
- On More, the three Theme buttons have 44 px tap targets and use the shared selected-state colors. (#313)
- Map interactions from the workspace owner no longer merge with those from a role named `owner`. (#93)
- Rules summaries in Changes and Log now open the recorded rules set instead of the default rules. (#69)
- The Backups page describes the separate retention of pre-migration, pre-restore and pre-import copies. (#34)
