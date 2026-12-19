# Workspace MCP development

[README.md](README.md) describes product scope, [SPEC.md](SPEC.md) the shipped product and its [versioning rules](SPEC.md#versioning), and [TESTING.md](TESTING.md) the build and checks. Use English in repository communications and files.

## Development setup

Use Node.js 26+ and install/build per [TESTING.md](TESTING.md). To start locally, copy `.env.example` to `.env`, set `PUBLIC_URL=http://localhost:8080` and a local `SECRET_KEY`, load `.env`, run `npm start`, and get the passkey setup code with `npm run cli -- setup-code` in another terminal. For local UI work, use `npm run dev:ui` alongside the service. Use synthetic data and keep local credentials and setup codes out of the repository.

## Checks

- Use [TESTING.md](TESTING.md) for the checks. Run focused local checks where useful; hosted CI still applies to docs-only work. Do not weaken tests to pass.
- Do not lower the coverage floor. QA reviews increases; `tests-changed` is informational.
- For dashboard UI changes, attach synthetic-workspace screenshots for every affected screen at **375 × 812** and **1280 × 800** CSS pixels. Capture the viewport, not the full page; take another viewport capture for changed controls below the fold. Keep the mobile tab bar at the viewport bottom.
- Verify the current code and evidence rather than relying on a report or handoff. Test behavior that changes. Update affected product or tool docs in the same PR.
- Keep [README.md](README.md) current when a change affects public capabilities, deployment or initial setup.

## Code boundaries

- Never edit a migration in `src/db/schema.ts` that has been released; add a new one. Domain writes update data, versions, search and the change log in one transaction. Server delivery/reader telemetry is not workspace content and is logged separately.
- Keep owner-account, connection, secrets and permanent-delete operations out of MCP; the scoped webhook management exception is specified in [docs/security.md](docs/security.md), and stored webhook secrets are not returned. Read that document before changing authentication, outbound requests or the owner API.
- Prefer platform APIs and existing dependencies. Do not hand-write cryptography or token handling. Treat UI markup and code as data; use typed timer callbacks in `ui/src/timers.ts`, and keep CSP and tree checks intact. Use synthetic domains, names and tokens in fixtures, tests and docs.

## Issues and pull requests

- An issue is optional. Discuss larger changes before implementation; an issue can track that discussion. Use `Closes #N` only when resolving an existing local issue. Use issue forms, include `file:line` for documentation issues and assign one type label plus one `priority: critical`, `priority: normal`, or `priority: low` label. For decisions or blockers use `needs-decision` or `blocked` as appropriate. Link duplicates or state why an issue is closed without a fix. Report vulnerabilities privately using [SECURITY.md](SECURITY.md); never publish unpatched details, secrets, personal data or private strategy.
- Every change uses a topic branch and a PR; never push directly to `master` or force-push. Use the PR template, explain user impact and record evidence. Do not edit closed or merged PR metadata. Let GitHub's configured automatic head-branch deletion run on merge; do not clean up unrelated branches without verifying unique work is preserved.
- A documentation-only or test-only PR that does not touch `src/` needs no fragment. A PR that touches `src/` must add a `changelog.d/` fragment or explicitly state `Changelog: skip` in its body. See below.

## Changelog fragments

Use the format in the [PR template](.github/PULL_REQUEST_TEMPLATE.md). At release, assemble the fragments with `npm run changelog:assemble -- X.Y.Z YYYY-MM-DD`. Do not edit `Unreleased` in a feature PR. Follow the [stable-line changelog convention](docs/releases.md#changelog-convention) for stable patches.

## Merge gate

- Merge only finished work with independent QA PASS on the exact PR head and green CI on that same SHA. A new SHA needs new evidence. The required GitHub Actions check is `test` from `.github/workflows/ci.yml`; master also has PR-only, deletion and non-fast-forward protection. Do not change or bypass the checks.
- QA must run in a fresh session that did not implement the change. The same agent may run that session. Follow [Release QA](docs/releases.md#release-qa) for the single `QA review passed` comment and the workflow-recorded verdict. Never set the commit status by hand. Docs-only and hotfix changes still use the same gate; `Hotfix:` selects focused manual QA, not a release bypass.
- Any merge to `master` requires owner approval; a merge that can publish artifacts also needs approval for the release. A reviewed release-branch PR does not waive the master gate. Verify the actual merged result, not just the PR status.

## Releases

- A `master` push runs the [release guard](.github/workflows/release.yml). It exits for an already-published version, including the usual docs-only merge. If the master version is unreleased, the next commit can become the release; do not merge unrelated work (including docs) while an unreleased version or legacy draft is pending. Check publication before assuming a merge cannot release.
- Cut releases only from `master` through the workflow. Match the version in `package.json`, `package-lock.json`, [registry metadata](docs/releases.md#directory-package-metadata) and the README status; assemble a non-empty changelog section. The workflow checks notes, lockfile and registry/tag availability, then verifies commit QA before the build and again before publication. Releases require `workspace-mcp/release-qa` PASS on the release commit, or the merged PR head's PASS where the verified trees are identical and no newer release-commit verdict disallows it; see [Release QA](docs/releases.md#release-qa).
- The QA-comment workflow auto-dispatches for a passing `master` tip only for 0.x. Version 1.0.0 and later (including prereleases) require prior release approval and manual dispatch under the release policy. The general `master` push guard still starts; do not rely on the dispatch rule to make a version-changing merge safe.
- Publish only through the release workflow, which verifies signed amd64/arm64 artifacts before tagging. Do not rebuild an already-published version or change its tags. See [release policy](docs/releases.md) and [release workflow](.github/workflows/release.yml).

## Production deployment

Publishing a release and signed image does not deploy the Raspberry Pi instance. Deploy a pinned, published release only after separate owner approval, following the [Raspberry Pi runbook](docs/runbook-raspberry-pi.md), including backup and post-upgrade verification.

## License

Contributions are licensed under the [GNU Affero General Public License v3.0 only](LICENSE).
