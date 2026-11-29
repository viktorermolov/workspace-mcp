# Releases and the stable line

This page is the release policy for operators who want a supported line that receives only security and bug-fix patches. Version numbering itself is in [0008](decisions/0008-semver.md) and in [Versions and compatibility](../README.md#versions-and-compatibility). How a release is cut is described in [CONTRIBUTING.md](../CONTRIBUTING.md#releasing). Published image tags are listed in [deployment.md](deployment.md#published-images). The decision and the options considered are in [0012](decisions/0012-stable-release-line.md).

## The stable line

The stable line is **0.8.x**, starting at [`v0.8.0`](https://github.com/viktorermolov/workspace-mcp/releases/tag/v0.8.0).

## What "stable" means

- One designated stable line at a time.
- That line receives only security and bug-fix patches: versions 0.8.1, 0.8.2, and so on. No new functionality and no breaking changes are released on it.
- New functionality, and before 1.0 any breaking change, goes to a later minor (0.9.0 or higher), or to 1.0.0 only by the owner's explicit decision ([0008](decisions/0008-semver.md)). Those changes are not backported onto the stable line.
- 1.0.0 is not this designation.

## Support window

The 0.8.x line is supported (patches only) from the moment `v0.8.0` is released until the product owner designates a later stable line, together with that later line's release. There is no fixed calendar period and no parallel support of two lines.

There is no grace period on this designation: **0.7.x and earlier are unsupported** and receive no further patches. A grace period will be introduced with the first external operator.

## 0.7.x and earlier

Versions 0.7.x and earlier write the one-time setup code to the service log. That is the issue fixed in [#198](https://github.com/viktorermolov/workspace-mcp/issues/198); the fix is on `master` in [`e62e5d7`](https://github.com/viktorermolov/workspace-mcp/commit/e62e5d70ac98bc792b518cdce80de19640081689) ([PR #203](https://github.com/viktorermolov/workspace-mcp/pull/203)) and ships in 0.8.0. It is not backported to 0.7.x.

To move onto the 0.8.x line from 0.7.x or earlier:

1. Make a consistent local backup of the database, for example with `cli backup` or with the container stopped. See [backups.md](backups.md). Read the Upgrade notes of 0.8.0 and of any earlier release you have not yet applied.
2. Pin the image to 0.8.0, for example `WORKSPACE_IMAGE=ghcr.io/viktorermolov/workspace-mcp:0.8.0` in `.env`.
3. Pull and restart: `docker compose pull workspace` and `docker compose up -d --force-recreate workspace`.
4. Use `docker compose exec workspace cli setup-code` when you need a setup code. Do not read the code from the service log.

If you already run a build from `master` that includes `e62e5d7`, you already have the setup-code change; pin 0.8.0 and take later 0.8.x patches the same way (pin the new `0.8.Z`, pull, restart).

## How patches are released

A patch for the stable line is a normal release of version 0.8.Z (git tag `v0.8.Z`, image tags `0.8.Z` and `v0.8.Z`), following the process in [CONTRIBUTING.md](../CONTRIBUTING.md#releasing). Releases are cut only from `master` (`release.yml` and CONTRIBUTING.md).

While `master` does not contain work destined for a later minor, a 0.8.x patch is released from `master`.

Today there is no supported way to cut a 0.8.x patch after `master` has moved on to a later minor. That would need a maintenance branch such as `release/0.8` and a change to `release.yml`, in a separate pull request. This policy does not add that workflow and does not claim it works today. Until such a change exists, a fix that should also land on 0.8.x after `master` has moved on has to wait for that workflow change, or ship only in the later minor.

Features and breaking changes from a later minor are not backported onto 0.8.x.

## Changelog convention

Patches of the stable line are recorded under `## [0.8.Z] - YYYY-MM-DD` in [CHANGELOG.md](../CHANGELOG.md):

- Use `### Fixed` and/or `### Security` for the changes. Do not use `### Added` on a stable-line patch (that would be new functionality).
- Include `### Upgrade` as for any release (a backup, migrations if any, and anything the operator must do).
- The GitHub Release notes for that version are taken from this section, as today.

The 0.8.0 changelog section and its GitHub Release should state that 0.8.x is the stable line from that release, that 0.7.x and earlier are then unsupported, and the upgrade path above.

When a later stable line is designated, that later line's first changelog section (and its GitHub Release) states that it is the new stable line, that the previous line will receive no further patches, and the upgrade path off the previous line.

## Image tags

Operators pin a version tag (`X.Y.Z` or `vX.Y.Z`) and move the pin when they choose to update. There is no moving `stable` or `0.8` alias. That choice may be revisited if external operators appear.

| Tag | Points to |
| --- | --- |
| `0.8.Z`, `v0.8.Z` | That exact release; never moved or rebuilt. Use these for the stable line. |
| `latest` | The highest released version. A later minor (for example 0.9.0) moves `latest`. A patch for an older line does not. Do not follow `latest` if you want only stable-line patches. |

See [Published images](deployment.md#published-images) for how to set `WORKSPACE_IMAGE` and how to verify a signature.

## Upgrade path off the line

When the product owner designates a later stable line, together with that line's release:

1. Make a consistent local backup.
2. Read the new line's changelog section and Upgrade notes, and those of any intermediate releases you have not applied.
3. Pin the image to the first release of the new line (then to its patches), pull and restart.
4. After the new line is designated, do not expect further 0.8.x patches.

Going back to an older release after a migration means restoring the pre-migration backup ([Undoing an upgrade](backups.md#undoing-an-upgrade)).

## Release QA and hotfixes

The release PR review and permission to merge are separate from permission to publish. On
`master`, before build and again before the first version tag, the release workflow requires
a successful commit status with context `workspace-mcp/release-qa` from an authorized recorder,
on the **exact SHA that will be tagged**. A PASS on a PR head does not carry over to a
different merge or squash commit. There is no implicit approval from a green CI run.

### One-time setup

An administrator sets these repository Actions variables (comma-separated GitHub logins):

| Variable | Required for |
| --- | --- |
| `RELEASE_QA_RECORDERS` | Normal releases and hotfix follow-up; identifies the GitHub accounts or GitHub App bot accounts allowed to record the release QA status. |
| `RELEASE_QA_REVIEWERS` | Release PR notifications and hotfix tracking; identifies the GitHub users that receive the mention. |
| `RELEASE_HOTFIX_APPROVERS` | Hotfixes only; identifies owners or their explicitly authorized deputies who may manually dispatch one. |

Use a distinct QA recorder identity with the least privilege needed to read the repository and
write commit statuses. A reviewer who shares the release author's GitHub identity cannot be
distinguished by this mechanism. The workflow's own token does not have status-write permission.
If the recorder or reviewers change, update the variables as an administrative decision, not in a PR.

### Normal release

1. The notification workflow detects matching version changes in both manifests and a matching
   new changelog section in an opened, reopened, or ready-for-review release PR and mentions the configured QA reviewers on that PR. Open the
   release PR with those edits in place, or open it as a draft and mark it ready after the edits.
2. Follow the separate [merging rules](../CONTRIBUTING.md#releasing). After merge, QA verifies the
   resulting `master` commit. The coordinator supplies QA the full SHA from the completed PR's
   merge record (or from the blocked release run) and waits for the attestation. The notification
   opens that handoff; the workflow does not approve its own commit or impersonate QA. If QA
   passes, the authorized recorder uses its own credentials:
   ```sh
   SHA='<full QA-reviewed master commit SHA>'
   gh api --method POST "repos/viktorermolov/workspace-mcp/statuses/$SHA" \
     -f context='workspace-mcp/release-qa' -f state=success \
     -f description='QA PASS on this exact release commit'
   ```
   A newer non-green status in the same context from an authorized recorder supersedes that PASS.
3. Re-run the blocked release workflow on that exact commit. Do not merge other PRs until the
   release is published. A new commit requires its own PASS.

### Hotfix exception

An authorized approver may manually dispatch the **release** workflow on `master` with
`hotfix` enabled and a short public reason. All non-QA checks still apply. Before first
version-tag publication, the workflow opens a linked GitHub tracking issue, mentions QA, and
records the exact SHA, reason, approver and 24-hour deadline. The clock starts immediately before
publication, conservatively even if publication is delayed or fails. Re-runs reuse that
window; they do not reset the clock. If the tracker cannot be created, the tags are not published.

QA records the same exact-SHA status within 24 hours. The follow-up workflow runs hourly and
can also be run manually. It closes the tracking issue only on a timely PASS. If the deadline
is missed, the issue is marked operationally as an incident by a comment that notifies QA;
keep it open until the response is documented. A late PASS does not erase a missed deadline.

### Release incidents

If any artifact is published without a timely authorized PASS or a still-valid tracked hotfix
exception, treat it as an incident immediately. For release actions performed outside this
workflow, the operator who discovers the publication must open the incident themselves.
The normal release workflow does not provide an exception switch for unattended pushes.

1. Pause rollout and notify the owner and QA. Record version, exact commit, image digest,
   observed publication time, reason and impact in a tracked issue. Keep secrets out of it.
2. QA verifies that exact commit and records the result. Record the timeline and disposition in
   the issue. A late confirmation is remedial evidence, not retroactive authorization.
3. If the artifact is unsafe or QA fails, keep rollout halted and follow the documented
   upgrade/rollback procedure. Ship a new version if needed. Do not move immutable tags.
