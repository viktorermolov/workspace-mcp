# 0012. A designated stable release line

- Issue: [#199](https://github.com/viktorermolov/workspace-mcp/issues/199)
- Date: 2026-11-28
- Status: Accepted (PM Workspace, 28 November 2026; amended 29 November 2026, with the 0.9.0 release: the stable line is 0.9.x; amended 29 November 2026, with the 0.10.0 release: the stable line is 0.10.x).
- Target: documentation of the stable line (originally 0.8.x; then 0.9.x; now 0.10.x, starting at `v0.10.0`)

## Context

The project has Semantic Versioning ([0008](0008-semver.md)) and immutable per-version image tags plus `latest`. That is enough to pin a version. Operators who want a line that receives only security and bug-fix patches had no documented tag, policy, changelog convention, or upgrade path. Issue #199 asks for one designated stable line, a policy under `docs/`, and for the chosen tag to be marked as that line.

1.0.0 is released only on the owner's explicit decision, so it is not the first stable line.

On 28 November 2026, PM Workspace accepted the designation below, to take effect together with the 0.8.0 release (QA still reviews that release pull request). This record does not cut 0.8.0 or bump the package version.

## Options

1. **No designated line; keep only semver and pin-by-version.** Rejected: this is the status quo the issue calls out.

2. **Designate 0.7.x, starting at the existing tag `v0.7.0`.** Rejected. 0.7.x and earlier write the one-time setup code to the service log ([#198](https://github.com/viktorermolov/workspace-mcp/issues/198)). The fix is on `master` in [`e62e5d7`](https://github.com/viktorermolov/workspace-mcp/commit/e62e5d70ac98bc792b518cdce80de19640081689) ([PR #203](https://github.com/viktorermolov/workspace-mcp/pull/203)) and is not backported to 0.7.x.

3. **Designate 0.8.x, starting when `v0.8.0` is released.** Chosen by PM Workspace on 28 November 2026. The line starts with the 0.8.0 release (a separate pull request). #198 is not backported to 0.7.x: the fix is already on `master` in [`e62e5d7`](https://github.com/viktorermolov/workspace-mcp/commit/e62e5d70ac98bc792b518cdce80de19640081689) ([PR #203](https://github.com/viktorermolov/workspace-mcp/pull/203)) and is recorded in CHANGELOG `[Unreleased]`. One line at a time, patches only (0.8.1, …), no new functionality or breaking changes on the line, and no backports of later-minor features. No grace period on this designation: once 0.8.0 is released, 0.7.x is unsupported. A grace period will be introduced with the first external operator. Operators pin `X.Y.Z` / `vX.Y.Z` and do not follow `latest`.

4. **Add a moving image tag (`stable`, or `0.8`) in the release workflow.** Rejected for now: operators pin a version tag. This may be revisited if external operators appear.

5. **Wait and designate 1.0.0.** Rejected: 1.0.0 is not this decision.

## Decision

The stable line is **0.8.x**. It is designated together with the 0.8.0 release, and **the line starts when `v0.8.0` is released**. The operator-facing policy is [docs/releases.md](../releases.md). In short:

- The line receives only security and bug-fix patches. New functionality and breaking changes go to a later minor (or to 1.0.0 only by the owner's decision) and are not backported to 0.8.x.
- One line is supported at a time. There is no grace period on this designation: once 0.8.0 is released, 0.7.x and earlier are unsupported and receive no further patches. A grace period will be introduced with the first external operator.
- 0.7.x and earlier are affected by the issue fixed in #198 (the setup code is written to the service log). That fix is on `master` in `e62e5d7` / PR #203, ships in 0.8.0, and is not backported to 0.7.x. The upgrade path is: pin 0.8.0, pull, restart, and use `docker compose exec workspace cli setup-code` instead of reading the log.
- 0.8.x patches ship from `master` while `master` has no work for a later minor. Releases are cut only from `master` today (`release.yml` and [AGENTS.md](../../AGENTS.md#releases)). A `release/0.8` maintenance branch would need a future change to `release.yml`, in a separate pull request; this record does not add that workflow and does not claim it works today.
- Changelog: stable-line patches use `### Fixed` and/or `### Security` (not `### Added`) and the usual `### Upgrade`. The 0.8.0 changelog section and GitHub Release state that 0.8.x is the stable line from that release, that 0.7.x is then unsupported, and the upgrade path. The first release of a later stable line states the next switch.
- Image tags are unchanged: operators pin `X.Y.Z` or `vX.Y.Z`. There is no moving `stable` or `0.8` alias; that may be revisited if external operators appear. `latest` is not the stable line.
- This record does not bump the package version, create tags, edit `release.yml`, or rewrite published changelog sections. The 0.8.0 release is a separate pull request.

## Why

The setup-code fix (#198) is already on `master` (CHANGELOG `[Unreleased]`, PR #203 / `e62e5d7`) and is not going to 0.7.x, so designating 0.7.x as the stable line would leave that line without the fix. Starting the line at 0.8.0 puts operators who stay on the supported line onto a release that includes it. A documented patch-only line, a changelog convention, and an upgrade path on and off the line are what #199 asks for. Not adding a moving `stable` or `0.8` image tag means no workflow change is needed for image tags. Skipping a grace period for now matches the current, pre-external-operator stage of the project; the product owner will introduce one when the first external operator appears.

## What a reviewer should check

- The designated line is 0.8.x, starting when `v0.8.0` is released, not 0.7.x and not 1.0.0.
- `docs/releases.md` and this record state the patch-only rule, the support window with no grace period, that 0.7.x is unsupported once 0.8.0 is out, the #198 / `e62e5d7` / #203 note (fix already on `master`, CHANGELOG `[Unreleased]`), the upgrade path (pin 0.8.0, pull, restart, `cli setup-code`), changelog convention, and pin-by-version image guidance.
- Patches are described as shipping from `master` only, with a `release/0.8` branch called out as needing a future `release.yml` change, not as something that works today.
- No version bump, no new git tag or GitHub Release, no change to `release.yml`, and no backport of #198 to 0.7.x.
- The 0.8.0 release pull request (separate) marks the GitHub Release and changelog section as the start of the 0.8.x line.


## Amendment (29 November 2026)

Together with the 0.9.0 release, the product owner designates **0.9.x** as the stable line, starting when `v0.9.0` is released. The operator-facing policy is updated in [docs/releases.md](../releases.md). The original decision above is unchanged as a record of how 0.8.x was designated.

- The 0.9.x line receives only security and bug-fix patches. New functionality and breaking changes go to a later minor (or to 1.0.0 only by the owner's decision) and are not backported to 0.9.x.
- One line is supported at a time. There is no grace period: once 0.9.0 is released, 0.8.x and earlier are unsupported and receive no further patches. 0.7.x was already unsupported from 0.8.0.
- 0.9.x patches ship from `master` while `master` has no work for a later minor. Releases are still cut only from `master` (`release.yml` and [AGENTS.md](../../AGENTS.md#releases)). A `release/0.9` (or `release/0.8`) maintenance branch would still need a future change to `release.yml`; this amendment does not add that workflow and does not claim it works today.
- The 0.9.0 changelog section and GitHub Release state that 0.9.x is the stable line from that release, that 0.8.x receives no further patches, and the upgrade path (pin 0.9.0, pull, restart).
- Image tags are unchanged: operators pin `X.Y.Z` or `vX.Y.Z`. There is no moving `stable` or `0.9` alias. `latest` is not the stable line.

## Amendment (29 November 2026, 0.10.0)

Together with the 0.10.0 release, the product owner designates **0.10.x** as the stable line, starting when `v0.10.0` is released. The operator-facing policy is updated in [docs/releases.md](../releases.md). The original decision and the 0.9.0 amendment above are unchanged as a record of how 0.8.x and 0.9.x were designated.

- The 0.10.x line receives only security and bug-fix patches. New functionality and breaking changes go to a later minor (or to 1.0.0 only by the owner's decision) and are not backported to 0.10.x.
- One line is supported at a time. There is no grace period: once 0.10.0 is released, 0.9.x and earlier are unsupported and receive no further patches. 0.8.x was already unsupported from 0.9.0.
- 0.10.x patches ship from `master` while `master` has no work for a later minor. Releases are still cut only from `master` (`release.yml` and [AGENTS.md](../../AGENTS.md#releases)). A `release/0.10` (or `release/0.9`) maintenance branch would still need a future change to `release.yml`; this amendment does not add that workflow and does not claim it works today.
- The 0.10.0 changelog section and GitHub Release state that 0.10.x is the stable line from that release, that 0.9.x receives no further patches, and the upgrade path (pin 0.10.0, pull, restart).
- Image tags are unchanged: operators pin `X.Y.Z` or `vX.Y.Z`. There is no moving `stable` or `0.10` alias. `latest` is not the stable line.
