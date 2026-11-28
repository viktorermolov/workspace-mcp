# 0012. A designated stable release line

- Issue: [#199](https://github.com/viktorermolov/workspace-mcp/issues/199)
- Date: 2026-11-28
- Status: Proposed — to be accepted by PM Workspace with the release
- Target: documentation of the 0.7.x line; no version bump in this change

## Context

The project has Semantic Versioning ([0008](0008-semver.md)) and immutable per-version image tags plus `latest`. That is enough to pin a version. Operators who want a line that receives only security and bug-fix patches have no documented tag, policy, changelog convention, or upgrade path. Issue #199 asks for one designated stable line, a policy under `docs/`, and for the chosen tag to be marked as that line.

1.0.0 is released only on the owner's explicit decision, so it is not proposed as the first stable line.

## Options

1. **No designated line; keep only semver and pin-by-version.** Rejected: this is the status quo the issue calls out.

2. **Designate 0.7.x, starting at the existing tag `v0.7.0`, as the stable line.** One line at a time, patches only (0.7.1, …), no new functionality or breaking changes on the line, and no backports of later-minor features. Support lasts until a later line is designated with its release; then the previous line is no longer patched. Operators pin `0.7.Z` / `v0.7.Z` and do not follow `latest`. Chosen, subject to acceptance.

3. **Wait and designate a later, not-yet-released tag (for example 0.8.0 or 1.0.0).** Rejected for this proposal: 0.7.0 is already out and is the current release; 1.0.0 is not this decision.

4. **Add a moving image tag (`stable`, or `0.7`) in the release workflow.** Deferred: it would help operators who do not want to bump a pin on every patch, but #199 is met by a documented line and the existing version tags, and a workflow change is not required. A moving tag can be added later, with a changelog entry, if the product owner wants it.

## Decision

**Proposed, to be accepted by PM Workspace with the release:**

The stable line is **0.7.x**, starting at git and GitHub Release tag **`v0.7.0`**. The operator-facing policy is [docs/releases.md](../releases.md). In short:

- The line receives only security and bug-fix patches. New functionality and breaking changes go to a later minor (or to 1.0.0 only by the owner's decision) and are not backported to 0.7.x.
- One line is supported at a time. When a later line is designated, 0.7.x receives no further patches.
- If `master` already contains later-minor work, a 0.7.x patch is released from a `release/0.7` branch cut from the latest 0.7.x tag; that branch is created when first needed. Otherwise the patch is released from `master`.
- Changelog: stable-line patches use `### Fixed` and/or `### Security` (not `### Added`) and the usual `### Upgrade`. The first release of a later stable line states the switch and the upgrade path off the previous line.
- Image tags are unchanged: pin `0.7.Z` or `v0.7.Z`. `latest` is not the stable line.
- After acceptance, mark the GitHub Release for `v0.7.0` as the start of the 0.7.x stable line, with a link to `docs/releases.md`. This record does not edit the published `[0.7.0]` changelog section, create tags, or bump the package version.

## Why

0.7.0 is the current release, so operators can move onto the line today without waiting for a future version. A documented patch-only line, a changelog convention, and an upgrade path on and off the line are what #199 asks for. Keeping the existing immutable version tags avoids a release-workflow change and a user-visible image-tag change in a documentation pull request. A maintenance branch only when `master` has moved on keeps the usual release-from-master process for as long as it still works.

## What a reviewer or product owner should check

- The proposed tag is `v0.7.0` as the start of 0.7.x, not 1.0.0, and is marked as pending acceptance.
- `docs/releases.md` states the patch-only rule, the support window, changelog convention, image-tag guidance, and upgrade paths on and off the line.
- No version bump, no new git tag or GitHub Release, no change to `release.yml`, and no rewrite of the published `[0.7.0]` changelog section.
- After acceptance: update the `v0.7.0` GitHub Release notes, and drop the "proposed" wording in this record and in `docs/releases.md`.
