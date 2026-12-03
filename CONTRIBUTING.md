# Contributing

Thanks for your interest. Bug reports, documentation fixes and pull requests are welcome. For a larger change, please open an issue first, so we can agree on the approach before you spend time on it.

## Scope

Workspace MCP stores, shows and notifies. It deliberately does not run agents, call LLMs, store files or secrets, support multiple users with permissions, or offer a public REST API. Proposals in those directions are likely to be declined; see "What it does not do" in the [README](README.md).

## Development setup

You need Node.js 26 or newer. Docker is only needed to build and test the image.

```sh
npm ci
npm run build:ui
cp .env.example .env    # for local runs, set PUBLIC_URL=http://localhost:8080 and a SECRET_KEY
set -a; . ./.env; set +a
npm start               # http://localhost:8080; in another terminal, `npm run cli -- setup-code` prints a one-time setup code
```

Passkeys work on `http://localhost`. For interface work, run `npm run dev:ui` next to the service: Vite serves the interface with hot reload and forwards the API to port 8080.

## Checks

Run these before you open a pull request. CI runs them too, with the end-to-end tests and the image build on amd64 and arm64.

```sh
npm run typecheck
npm test
npm run test:coverage
npm run build:ui
scripts/check-tree.sh                 # no secrets, databases or .env in tracked files; UI string-execution guard
npx playwright install chromium && npm run test:e2e   # interface flows with a virtual passkey
docker build -t workspace-mcp:local . && scripts/container-smoke.sh workspace-mcp:local
```

CI measures the server's `src/**/*.ts` with Node's unit/integration tests, including source files no test loads. The UI-only Markdown test suite still runs uninstrumented in the required regular test pass, so instrumentation cannot affect its wall-clock checks. That suite and Playwright browser tests are not counted in server coverage. The test job prints line, branch and function coverage, and saves an LCOV artifact for comparison with pull requests.

The minimum lives in [`.github/coverage.json`](.github/coverage.json): QA Engineer sets the three percentages, and CI fails below any configured minimum. Increases require QA Engineer's explicit acceptance recorded on the pull request. CI rejects a decrease against the pull request's base commit and rejects a missing or disabled minimum.

The **tests-changed** pull-request label is informational and is not a required check. After PR CI runs, it flags deletions or edits in existing tests, newly introduced skip/only/fixme markers, or a drop in line, branch or function coverage against the PR base. New test files alone are not flagged. The job posts no comments. It removes the label when a later run finds none of those conditions; if the matching coverage reports are unavailable (for example, before the first baseline run or after artifact expiry), it can flag test changes but does not clear a potentially valid coverage label.

For a no-write dry run, save a GitHub PR files response (an array) and the two LCOV reports, then run `node scripts/tests-changed.ts dry-run files.json base.lcov head.lcov`. Leave the reports off to check diff signals only.

Keep markup and code as data in the owner UI. The tree check flags common string-to-markup and dynamic-code APIs, and requires native timers to use the typed callback wrapper in `ui/src/timers.ts`. It is a review guard, not a substitute for the CSP or code review.

For dashboard UI changes, attach fresh screenshots from a synthetic workspace for every affected screen. Capture the viewport at **375 × 812** and **1280 × 800** (CSS pixels, one device pixel per CSS pixel), not the full page. In Playwright use `page.setViewportSize({ width, height })` and `page.screenshot({ fullPage: false })`. If an affected control starts below the fold, take an additional viewport capture after scrolling to it. The mobile tab bar should stay at the viewport bottom in every capture.

## Guidelines

- **Tests check real behaviour.** Add or update tests with every change. Never weaken or skip an existing test to make a change pass.
- **Migrations.** Never edit a migration in `src/db/schema.ts` that has been released; add a new one.
- **Every change is logged.** A write in `src/domain` must update data, versions, the search index and the log in one transaction.
- **Security boundaries.** Nothing that manages connections, webhooks, secrets or the owner account, and no permanent deletion, may be reachable through MCP. Read [docs/security.md](docs/security.md) before changing authentication, outbound requests or the owner API.
- **Dependencies.** Prefer the platform and the existing dependencies. Do not add hand-written cryptography or token handling.
- **Documentation.** Update the docs in the same pull request when behaviour, configuration or tools change.
- **No personal data.** This repository is public. Use example values (`workspace.example.com`, made-up names) in tests, fixtures and docs, never real data or real tokens.
- **Language.** Code, comments, commits, issues and documentation are in English.

## Pull requests

- Branch from `master` and open a pull request. Every change goes through a pull request; `master` is never pushed to directly.
- Every pull request must include `Fixes #N` in its description. A pull request without an issue is not accepted. Open the issue first, then the pull request.
- Describe what changes for a user, and how you tested it.
- A pull request is merged when CI is green and it has been reviewed. See [Releasing](#releasing) for the extra requirement on a release pull request, and for when nothing else may merge.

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

## Releasing

Releases are made only from `master`, with no tag to push by hand. After merge,
publish requires a `workspace-mcp/release-qa` success status on the exact master commit, or on the head of the merged release pull request when that head's git tree is identical to the master commit. QA records that status by posting a new comment on the pull request that starts with `## QA PASS @ ` and that pull request's head SHA, or its merge commit SHA after it is merged. The release QA workflow writes the status; QA does not write it by hand. A PASS on the master tip starts the release workflow only when `package.json` names a 0.x version. 1.0.0 and any later version, including a prerelease, are never auto-started. For those versions a bot may dispatch `release.yml` manually only after the owner's explicit yes, relayed by the coordinator; the owner does not have to start that dispatch. A PASS on a different tree does not publish.
See [release QA](docs/releases.md#release-qa) for the comment and for releases
published outside the workflow. For an expedited hotfix check, prefix the release PR title with
`Hotfix:` and name the affected area; the same comment and pre-publication PASS still apply.

A release pull request is one that changes the version in `package.json` or `package-lock.json`, or that adds a `## [X.Y.Z]` section to `CHANGELOG.md`. It is merged after Dev Guardian's PASS, QA PASS, green CI, Designer's review when the release changes the UI, and the product manager's conclusion, all on the exact head SHA. Every other pull request is merged after Dev Guardian's PASS and green CI.

1. In a release pull request, set `version` in `package.json` (and `package-lock.json`) to `X.Y.Z`, [update the matching registry metadata](docs/releases.md#directory-package-metadata), and run `npm run changelog:assemble -- X.Y.Z YYYY-MM-DD` so `CHANGELOG.md` gains a `## [X.Y.Z] - YYYY-MM-DD` section from `changelog.d/`. For the first release, also update the pre-release wording in `README.md` (status), `SECURITY.md`, `docs/deployment.md` (published images) and `docs/runbook-raspberry-pi.md`. Merge it only under the rule above. That merge does not itself publish the release: the release is cut from the first `master` push that the release workflow processes while `package.json` names that unreleased version and `CHANGELOG.md` has a section for it.
2. After the first release only: GitHub creates the container package as private. Make it public in the package settings (Package settings → Change visibility), so `docker pull` works without signing in.

While `master` holds an unreleased version (the version in `package.json` has a `## [X.Y.Z]` changelog section and no GitHub Release yet (a draft counts as built)), do not merge any other pull request into `master`, documentation included, until the draft Release exists. Otherwise the release is cut from a later, unrelated commit.

On every push to `master`, the release workflow checks whether the version in `package.json` is released yet; if it is, it does nothing. If not, that commit is the release: it requires a non-empty `CHANGELOG.md` section for that version (a missing one fails the run rather than skipping the release), `package-lock.json` to match and the version to be absent from the registry and from git tags elsewhere, checks the exact-commit QA authorization, runs the full CI on that commit, builds and tests the images, signs them, then tags them, and creates the GitHub Release from the changelog section as a draft; publishing the draft by hand creates the git tag `vX.Y.Z` on that commit. A draft Release counts as built: later pushes to `master` skip that version. If a release fails before its images are tagged, fix the cause and merge again, or run the workflow manually on `master` (Actions → release → Run workflow); if it fails after that, re-run its failed jobs, which finishes the same signed image. `latest` moves only when the new version is the highest. A released version is never rebuilt or republished: to fix one, release a new version.

Tags matching `v*` are protected by a [repository ruleset](https://github.com/viktorermolov/workspace-mcp/rules/28173546): they can be created, but they cannot be moved or deleted.

## Issue standard

Every issue gets exactly two labels: one type (`bug`, `enhancement`, `documentation`, `question`, or `security`) and one priority (`priority: critical`, `priority: normal`, or `priority: low`). The `priority: ` prefix is required. When an issue is waiting on a decision from Арина or Viktor, also add `needs-decision` or `blocked`. Those status labels are in addition to the two main labels, not instead of them. Do not add other labels to new issues.

Use the issue forms when they apply. A documentation issue must include a `file:line` reference (for example `README.md:12`).

### When work is taken

- `priority: critical` — immediately, and it goes into a fast release
- `priority: normal` — Goes into the scope of an upcoming release
- `priority: low` — when possible

### Closing an issue

- Duplicate: close with a link to the original.
- Cannot reproduce, or won't do / not planned: close with one line stating the reason.

### Security issues

This repository is public. Do not disclose details of a security issue until a fix exists. A public issue, if any, should have only a general title and a note that the details were sent separately. Send the details privately to Арина or Viktor, outside the public issue.

By contributing, you agree that your contributions are licensed under the project's license, the [GNU Affero General Public License v3.0 only](LICENSE).

