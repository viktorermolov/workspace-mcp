# Releases and the stable line

This page is the release policy for operators who want a supported line that receives only security and bug-fix patches. Version numbering itself is in [0008](decisions/0008-semver.md) and in [Versions and compatibility](../README.md#versions-and-compatibility). How a release is cut is described in [CONTRIBUTING.md](../CONTRIBUTING.md#releasing). Published image tags are listed in [deployment.md](deployment.md#published-images). The decision and the options considered are in [0012](decisions/0012-stable-release-line.md).

## The stable line

The stable line is **0.10.x**, starting at [`v0.10.0`](https://github.com/viktorermolov/workspace-mcp/releases/tag/v0.10.0).

## What "stable" means

- One designated stable line at a time.
- That line receives only security and bug-fix patches: versions 0.10.1, 0.10.2, and so on. No new functionality and no breaking changes are released on it.
- New functionality, and before 1.0 any breaking change, goes to a later minor (0.11.0 or higher), or to 1.0.0 only by the owner's explicit decision ([0008](decisions/0008-semver.md)). Those changes are not backported onto the stable line.
- 1.0.0 is not this designation.

## Support window

The 0.10.x line is supported (patches only) from the moment `v0.10.0` is released until the product owner designates a later stable line, together with that later line's release. There is no fixed calendar period and no parallel support of two lines.

There is no grace period on this designation: **0.9.x and earlier are unsupported** and receive no further patches. A grace period will be introduced with the first external operator.

## 0.9.x and earlier

From the 0.10.0 release, the previous stable line (0.9.x, which started at `v0.9.0`) is unsupported and receives no further patches. There was never a maintenance branch for 0.9.x: releases are cut only from `master`. 0.8.x and earlier were already unsupported from 0.9.0.

To move onto the 0.10.x line from 0.9.x:

1. Make a consistent local backup of the database, for example with `cli backup` or with the container stopped. See [backups.md](backups.md). Read the Upgrade notes of 0.10.0.
2. Pin the image to 0.10.0, for example `WORKSPACE_IMAGE=ghcr.io/viktorermolov/workspace-mcp:0.10.0` in `.env`.
3. Pull and restart: `docker compose pull workspace` and `docker compose up -d --force-recreate workspace`.

If you are on 0.8.x or earlier, read the 0.9.0 Upgrade notes first (and the 0.8.0 Upgrade notes if you are on 0.7.x or earlier), then follow the steps above.

If you already run a build from `master` that includes the 0.10.0 changes, pin 0.10.0 and take later 0.10.x patches the same way (pin the new `0.10.Z`, pull, restart).

## How patches are released

A patch for the stable line is a normal release of version 0.10.Z (git tag `v0.10.Z`, image tags `0.10.Z` and `v0.10.Z`), following the process in [CONTRIBUTING.md](../CONTRIBUTING.md#releasing). Releases are cut only from `master` (`release.yml` and CONTRIBUTING.md).

While `master` does not contain work destined for a later minor, a 0.10.x patch is released from `master`.

Today there is no supported way to cut a 0.10.x patch after `master` has moved on to a later minor, or to cut a further 0.9.x (or 0.8.x) patch. That would need a maintenance branch such as `release/0.10` and a change to `release.yml`, in a separate pull request. This policy does not add that workflow and does not claim it works today. Until such a change exists, a fix that should also land on 0.10.x after `master` has moved on has to wait for that workflow change, or ship only in the later minor.

Features and breaking changes from a later minor are not backported onto 0.10.x.

## Changelog convention

Patches of the stable line are recorded under `## [0.10.Z] - YYYY-MM-DD` in [CHANGELOG.md](../CHANGELOG.md):

- Use `### Fixed` and/or `### Security` for the changes. Do not use `### Added` on a stable-line patch (that would be new functionality).
- Include `### Upgrade` as for any release (a backup, migrations if any, and anything the operator must do).
- The GitHub Release notes for that version are taken from this section, as today.

The 0.10.0 changelog section and its GitHub Release state that 0.10.x is the stable line from that release, that 0.9.x and earlier are then unsupported, and the upgrade path above.

When a later stable line is designated, that later line's first changelog section (and its GitHub Release) states that it is the new stable line, that the previous line will receive no further patches, and the upgrade path off the previous line.

## Image tags

Operators pin a version tag (`X.Y.Z` or `vX.Y.Z`) and move the pin when they choose to update. There is no moving `stable` or `0.10` alias. That choice may be revisited if external operators appear.

| Tag | Points to |
| --- | --- |
| `0.10.Z`, `v0.10.Z` | That exact release; never moved or rebuilt. Use these for the stable line. |
| `latest` | The highest released version. A later minor (for example 0.11.0) moves `latest`. A patch for an older line does not. Do not follow `latest` if you want only stable-line patches. |

See [Published images](deployment.md#published-images) for how to set `WORKSPACE_IMAGE` and how to verify a signature.

## Upgrade path off the line

When the product owner designates a later stable line, together with that line's release:

1. Make a consistent local backup.
2. Read the new line's changelog section and Upgrade notes, and those of any intermediate releases you have not applied.
3. Pin the image to the first release of the new line (then to its patches), pull and restart.
4. After the new line is designated, do not expect further 0.10.x patches.

Going back to an older release after a migration means restoring the pre-migration backup ([Undoing an upgrade](backups.md#undoing-an-upgrade)).

## Directory package metadata

When preparing a release, update the root [`server.json`](../server.json) alongside
`package.json` and `package-lock.json`: set its server version, OCI package version,
and OCI image tag to the same `X.Y.Z`. CI validates the manifest against the official
[MCP Registry schema](https://static.modelcontextprotocol.io/schemas/2025-12-11/server.schema.json)
and checks version parity. The manifest describes the local container endpoint only;
it does not list a public remote or submit the package to any directory.

## Release QA

The release PR review and permission to merge are separate from permission to publish. The
workflow requires a successful commit status with context `workspace-mcp/release-qa` before
building, before tagging the image, and again before creating the git tag and GitHub Release.
QA records that status. A green CI run is not a PASS.

`authorize` accepts the commit being published when either:

- that commit's latest `workspace-mcp/release-qa` status is success, or
- that commit has no status in that context, and the head of the single merged pull request
  whose merge commit is that SHA has a success status and the same git tree.

A squash merge gets a new SHA. The PASS QA recorded on the pull request head therefore
authorizes the master commit only when the trees are identical. A different tree, a missing
status, or a latest verdict that is not success (pending, failure, or error) blocks
publication. A non-success status on the master commit itself is final: it is not replaced
by the pull request head.

No repository settings, credentials beyond the normal GitHub workflow token, or Actions
variables are needed for the gate. Anyone already allowed to write commit statuses in this
repository can record the QA result. The gate does not distinguish bots using the same
GitHub account, and an ordinary PR comment is not a release status. Only QA should record
the result as part of the workflow handoff.

1. The notification workflow detects matching version changes in both manifests and a matching
   new changelog section in an opened, reopened, or ready-for-review release PR. It mentions the
   repository owner, the account shared by the QA bots on this project. Open the release PR
   with those edits in place, or open it as a draft and mark it ready after the edits.
2. Follow the separate [merging rules](../CONTRIBUTING.md#releasing). QA reviews the release
   pull request and records PASS on its head with commit-status write access. Use the master
   SHA instead when the squash commit's tree will differ from that head:
   ```sh
   SHA='<full pull request head, or the master commit when the trees differ>'
   gh api --method POST "repos/viktorermolov/workspace-mcp/statuses/$SHA" \
     -f context='workspace-mcp/release-qa' -f state=success \
     -f description='QA PASS on this release commit'
   ```
   The latest verdict in the dedicated context is authoritative: a later pending or failed
   status blocks publication.
3. Re-run the blocked release workflow on the master commit. Do not merge other PRs until the
   release is published. A later commit with a different tree requires its own PASS.

### Expedited hotfix QA

Prefix the release PR title with `Hotfix:` and identify the fix and affected area in its
description. In the QA handoff, include the exact release SHA and the steps to verify the
fix and smoke-test the affected area. QA runs those focused checks instead of the full
manual QA run, then records PASS using the same commit status before publication. The
release workflow's automated checks still run normally. The title is a routing signal,
not a way to skip the gate; a manual workflow run does not bypass it.

### Release incidents

If an artifact is published outside the workflow without a QA PASS for its exact commit:

1. Pause rollout and notify the owner and QA. Record version, commit, image digest, observed
   publication time, reason and impact in a tracked issue without secrets.
2. QA verifies the commit and records the result and disposition in the incident. A late
   approval is remedial evidence, not retroactive authorization.
3. If the artifact is unsafe or QA fails, keep rollout halted and follow the documented
   upgrade/rollback procedure. Ship a new version if needed. Do not move immutable tags.
