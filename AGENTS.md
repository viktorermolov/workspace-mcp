# Workspace MCP development

[README.md](README.md) describes product scope, [SPEC.md](SPEC.md) the shipped product, and [TESTING.md](TESTING.md) the build and checks. Workspace MCP stores, shows, and notifies; it does not run agents or LLMs or serve as a file or secrets store. This guide covers repository work, not the working rules stored in an instance. Use English in repository communications and files.

## Development setup

Use Node.js 26 or newer, `npm ci`, and `npm run build:ui`. For a local run, copy `.env.example` to `.env`, set a local `PUBLIC_URL=http://localhost:8080` and a local `SECRET_KEY`, load the environment, and run `npm start`. Passkeys work on localhost; retrieve a one-time setup code with `npm run cli -- setup-code`, not from the service log. Use `npm run dev:ui` alongside the service for Vite hot reload. Docker is needed for container checks, not for the local Node server. Keep local and synthetic test records out of version control.

## Checks

- Follow [TESTING.md](TESTING.md). CI runs typecheck, the coverage suite, UI build, tree and registry checks, Playwright end-to-end tests, and native amd64/arm64 image smoke and upgrade checks. Run focused local checks where meaningful; hosted checks still apply to documentation-only pull requests. Do not weaken or skip a test to clear a failure.
- Server coverage must not lower any floor in [`.github/coverage.json`](.github/coverage.json) relative to the PR base. QA sets the floor; proposed increases use the ordinary review gate. UI Markdown timing tests run uninstrumented and browser tests are outside server coverage. CI uploads LCOV. The `tests-changed` label is informational, not a merge requirement.
- For dashboard UI changes, attach synthetic-workspace screenshots for every affected screen at **375 × 812** and **1280 × 800** CSS pixels. Capture the viewport, not the full page; take another viewport capture for changed controls below the fold. Keep the mobile tab bar at the viewport bottom.
- Verify the current code and evidence rather than relying on a report or handoff. Test behavior that changes. Update affected product or tool docs in the same PR.

## Code boundaries

- Never edit a migration in `src/db/schema.ts` that has been released; add a new one. Domain writes update data, versions, search and the change log in one transaction. Server delivery/reader telemetry is not workspace content and is logged separately.
- Keep owner-account, connection, secrets and permanent-delete operations out of MCP; the scoped webhook management exception is specified in [docs/security.md](docs/security.md), and stored webhook secrets are not returned. Read that document before changing authentication, outbound requests or the owner API.
- Prefer platform APIs and existing dependencies. Do not hand-write cryptography or token handling. Treat UI markup and code as data; use typed timer callbacks in `ui/src/timers.ts`, and keep CSP and tree checks intact. Use synthetic domains, names and tokens in fixtures, tests and docs.

## Issues and pull requests

- An issue is optional. Discuss larger changes before implementation; an issue can track that discussion. Use `Closes #N` only when resolving an existing local issue. Use issue forms, include `file:line` for documentation issues and assign one type label plus one `priority: critical`, `priority: normal`, or `priority: low` label. For decisions or blockers use `needs-decision` or `blocked` as appropriate. Link duplicates or state why an issue is closed without a fix. Report vulnerabilities privately using [SECURITY.md](SECURITY.md); never publish unpatched details, secrets, personal data or private strategy.
- Every change uses a topic branch and a PR; never push directly to `master` or force-push. Use the PR template, explain user impact and record evidence. Do not edit closed or merged PR metadata. Let GitHub's configured automatic head-branch deletion run on merge; do not clean up unrelated branches without verifying unique work is preserved.
- A documentation-only or test-only PR that does not touch `src/` needs no fragment. A PR that touches `src/` must add a fragment or explicitly state `Changelog: skip` in its body. See below.

## Changelog fragments

Do not edit the `## [Unreleased]` section of `CHANGELOG.md` in a feature pull request. A pull request that changes `src/` adds its own file under `changelog.d/`:

```text
changelog.d/<issue-or-pr-number>.<type>.md
```

`<type>` is `added`, `changed`, `fixed`, `security`, or `removed`. The file contains the changelog bullets, lines starting with `- `, and no headings. Two pull requests then use different files, so one can merge without a `CHANGELOG.md` conflict in the other.

A docs-only or test-only pull request that does not change `src/` needs no fragment. When a pull request does change `src/` and should not appear in the changelog, including a docs-only or test-only change that still touches `src/`, put this line alone in the pull request description:

```text
Changelog: skip
```

CI rejects a `src/` change that has neither a new fragment nor that line. At release, from the repository root:

```sh
npm run changelog:assemble -- X.Y.Z YYYY-MM-DD
```

That writes `## [X.Y.Z] - YYYY-MM-DD` from the fragments, in the order Added, Changed, Fixed, Security, Removed, and deletes the fragment files. Bullets in a section are ordered by issue or pull request number. Add `### Upgrade` and `### Docs` to that section afterwards when the release needs them; those are not fragment types. `npm run changelog:assemble -- X.Y.Z YYYY-MM-DD --dry-run` prints the section and leaves the files in place.

A stable-line patch still follows the [changelog convention](docs/releases.md#changelog-convention): `fixed` or `security`, not `added`.

## Merge gate

- Merge only finished work with independent QA PASS on the exact PR head and green CI on that same SHA. A new SHA needs new evidence. The required GitHub Actions check is `test` from `.github/workflows/ci.yml`; master also has PR-only, deletion and non-fast-forward protection. Do not change or bypass the checks.
- The QA reviewer uses a fresh session, not the author. Follow [Release QA](docs/releases.md#release-qa) for the single `QA review passed` comment and the workflow-recorded verdict. Never set the commit status by hand. Docs-only and hotfix changes still use the same gate; `Hotfix:` selects focused manual QA, not a release bypass.
- Any merge to `master` requires owner approval; a merge that can publish artifacts also needs approval for the release. A reviewed release-branch PR does not waive the master gate. Verify the actual merged result, not just the PR status.

## Releases

- A `master` push runs the [release guard](.github/workflows/release.yml). It exits for an already-published version, including the usual docs-only merge. If the master version is unreleased, the next commit can become the release; do not merge unrelated work (including docs) while an unreleased version or legacy draft is pending. Check publication before assuming a merge cannot release.
- Cut releases only from `master` through the workflow. Match the version in `package.json`, `package-lock.json`, [registry metadata](docs/releases.md#directory-package-metadata) and the README status; assemble a non-empty changelog section. The workflow checks notes, lockfile and registry/tag availability, then verifies commit QA before the build and again before publication. Releases require `workspace-mcp/release-qa` PASS on the release commit, or the merged PR head's PASS where the verified trees are identical and no newer release-commit verdict disallows it; see [Release QA](docs/releases.md#release-qa).
- The QA-comment workflow auto-dispatches for a passing `master` tip only for 0.x. Version 1.0.0 and later (including prereleases) require prior release approval and manual dispatch under the release policy. The general `master` push guard still starts; do not rely on the dispatch rule to make a version-changing merge safe.
- The same-commit CI and the amd64/arm64 image builds, digest-specific smoke and upgrade checks, and signature verification precede version tagging in GHCR. The multi-arch image carries SBOM and provenance. The workflow creates the GitHub Release and `vX.Y.Z` git tag; image version tags are immutable and `latest` changes only for the highest release. A legacy draft is published only after re-verifying its original commit and signature. Never create tags or rebuild/republish a released version by hand. If a release fails before tags are set, resolve the cause before retrying on the approved commit; after tagging, rerun failed jobs rather than rebuilding the released image.

## Production deployment

Publishing a GitHub Release and GHCR image does not deploy any Workspace instance. On the Raspberry Pi, the authorized operator upgrades separately after explicit owner approval: use the [Raspberry Pi runbook](docs/runbook-raspberry-pi.md), verify the signed published release, pin that version, preserve the pre-upgrade backup, and verify health and the version after rollout. Never deploy the current `master` checkout in place of a published release. Deployment, rollback, and any publication outside GitHub/GHCR are separate decisions.

## License

Contributions are licensed under the [GNU Affero General Public License v3.0 only](LICENSE).
