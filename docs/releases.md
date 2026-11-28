# Releases and the stable line

This page is the release policy for operators who want a supported line that receives only security and bug-fix patches. Version numbering itself is in [0008](decisions/0008-semver.md) and in [Versions and compatibility](../README.md#versions-and-compatibility). How a release is cut is described in [CONTRIBUTING.md](../CONTRIBUTING.md#releasing). Published image tags are listed in [deployment.md](deployment.md#published-images).

## Proposed stable line

**To be accepted by PM Workspace with the release.**

The proposed stable line is **0.7.x**, starting at the existing release tag [`v0.7.0`](https://github.com/viktorermolov/workspace-mcp/releases/tag/v0.7.0). Until that proposal is accepted, treat the rest of this page as the policy that will apply once it is. The decision and the options considered are in [0012](decisions/0012-stable-release-line.md).

## What "stable" means

- One designated stable line at a time.
- That line receives only security and bug-fix patches: versions 0.7.1, 0.7.2, and so on. No new functionality and no breaking changes are released on it.
- New functionality, and before 1.0 any breaking change, goes to a later minor (0.8.0 or higher), or to 1.0.0 only by the owner's explicit decision ([0008](decisions/0008-semver.md)). Those changes are not backported onto the stable line.
- 1.0.0 is not this proposal.

## Support window

The designated line is supported (patches only) from the moment it is accepted until the product owner designates a later stable line, together with that later line's release. There is no fixed calendar period and no parallel support of two lines. When a new line is designated, the previous line receives no further patches.

## How patches are released

A patch for the stable line is a normal release of version 0.7.Z (git tag `v0.7.Z`, image tags `0.7.Z` and `v0.7.Z`), following the process in [CONTRIBUTING.md](../CONTRIBUTING.md#releasing).

- If `master` does not yet contain work destined for a later minor, the patch is released from `master`.
- If `master` already contains work for a later minor, the patch is released from a `release/0.7` branch cut from the latest 0.7.x tag, and the same fix is forwarded to `master` when it still applies. This documentation change does not create that branch; it is created when the first such patch needs it.

Features and breaking changes from a later minor are not backported onto 0.7.x. A fix that also belongs on a later, not-yet-released line is applied on the stable line (and forwarded when it still applies), rather than waiting for the later minor alone.

## Changelog convention

Patches of the stable line are recorded under `## [0.7.Z] - YYYY-MM-DD` in [CHANGELOG.md](../CHANGELOG.md):

- Use `### Fixed` and/or `### Security` for the changes. Do not use `### Added` on a stable-line patch (that would be new functionality).
- Include `### Upgrade` as for any release (a backup, migrations if any, and anything the operator must do).
- The GitHub Release notes for that version are taken from this section, as today.

When a later stable line is designated, that later line's first changelog section (and its GitHub Release) states:

- that it is the new stable line;
- that the previous line will receive no further patches;
- the upgrade path off the previous line (see below).

The already published `[0.7.0]` changelog section is left unchanged in this documentation change. After the proposal is accepted, the GitHub Release for `v0.7.0` should be marked as the start of the 0.7.x stable line, with a link to this page.

## Image tags

This policy adds no new image tag. Operators who want only stable-line patches should pin a version tag and move the pin when a 0.7.x patch is released:

| Tag | Points to |
| --- | --- |
| `0.7.Z`, `v0.7.Z` | That exact release; never moved or rebuilt. Use these for the stable line. |
| `latest` | The highest released version. A later minor (for example 0.8.0) moves `latest`. A patch for an older line does not. Do not follow `latest` if you want only stable-line patches. |

There is no moving `stable` or `0.7` alias in this change. See [Published images](deployment.md#published-images) for how to set `WORKSPACE_IMAGE` and how to verify a signature.

## Upgrade path onto the line

To move onto the 0.7.x stable line from 0.6.x or earlier:

1. Make a consistent local backup of the database, for example with `cli backup` or with the container stopped. See [backups.md](backups.md).
2. Upgrade to `v0.7.0`, or to the latest 0.7.x patch if one has been released, following the Upgrade notes of each intermediate release you jump through (0.6.0, 0.6.1, 0.6.2, 0.7.0, then any later 0.7.x). Migrations run automatically at start; an older version will not open a database a newer one has migrated.
3. Pin the image to that version, for example `WORKSPACE_IMAGE=ghcr.io/viktorermolov/workspace-mcp:0.7.0` (or `0.7.Z`), as described in [Published images](deployment.md#published-images).
4. When a 0.7.x patch is released, read its changelog section and Upgrade notes, then move the pin to that patch.

If you already run 0.7.0, you are on the line; take later 0.7.x patches the same way.

## Upgrade path off the line

When the product owner designates a later stable line, together with that line's release:

1. Make a consistent local backup.
2. Read the new line's changelog section and Upgrade notes, and those of any intermediate releases you have not applied.
3. Upgrade to the first release of the new line (then to its patches), and pin the image to that version tag.
4. After the new line is designated, do not expect further 0.7.x patches.

Going back to an older release after a migration means restoring the pre-migration backup ([Undoing an upgrade](backups.md#undoing-an-upgrade)).
