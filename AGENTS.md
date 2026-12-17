# Contributing and agent rules

Rules for working in this repository. Everything here (commits, issues, pull requests, documentation) is written in English.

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

Run these before you open a pull request. CI runs them too, with the end-to-end tests and the image build on amd64 and arm64. Details are in [TESTING.md](TESTING.md).

```sh
npm run typecheck
npm run test:coverage                 # the whole unit suite, with coverage (npm test runs it without)
npm run build:ui
scripts/check-tree.sh                 # no secrets, databases or .env in tracked files; UI string-execution guard
npx playwright install chromium && npm run test:e2e   # interface flows with a virtual passkey
docker build -t workspace-mcp:local . && scripts/container-smoke.sh workspace-mcp:local
```

CI measures the server's `src/**/*.ts` and `scripts/tests-changed.ts` with Node's unit/integration tests, including source files no test loads. The UI-only Markdown test suite runs uninstrumented right after the instrumented pass, in the same command, so instrumentation cannot affect its wall-clock checks. That suite and Playwright browser tests are not counted in server coverage. The test job prints line, branch and function coverage, and saves an LCOV artifact for comparison with pull requests.

The minimum lives in [`.github/coverage.json`](.github/coverage.json): QA sets the three percentages, and CI fails below any configured minimum. A pull request that raises a minimum follows the merge gate below; on the pull request, QA posts only the one-line comment "QA review passed". CI rejects a decrease against the pull request's base commit and rejects a missing or disabled minimum.

The **tests-changed** pull-request label is informational and is not a required check. After PR CI runs, it flags deletions or edits in existing tests, newly introduced skip/only/fixme markers, or a drop in line, branch or function coverage against the PR base. New test files alone are not flagged. The job posts no comments. It removes the label when a later run finds none of those conditions; if the matching coverage reports are unavailable (for example, before the first baseline run or after artifact expiry), it can flag test changes but does not clear a potentially valid coverage label.

For a no-write dry run, save a GitHub PR files response (an array) and the two LCOV reports, then run `node scripts/tests-changed.ts dry-run files.json base.lcov head.lcov`. Leave the reports off to check diff signals only.

Keep markup and code as data in the owner UI. The tree check flags common string-to-markup and dynamic-code APIs, and requires native timers to use the typed callback wrapper in `ui/src/timers.ts`. It is a review guard, not a substitute for the CSP or code review.

For dashboard UI changes, attach fresh screenshots from a synthetic workspace for every affected screen. Capture the viewport at **375 × 812** and **1280 × 800** (CSS pixels, one device pixel per CSS pixel), not the full page. In Playwright use `page.setViewportSize({ width, height })` and `page.screenshot({ fullPage: false })`. If an affected control starts below the fold, take an additional viewport capture after scrolling to it. The mobile tab bar should stay at the viewport bottom in every capture.

## Guidelines

- **Tests check real behaviour.** Add or update tests with every change. Never weaken or skip an existing test to make a change pass.
- **Check before you build.** Before proposing a change or starting a task, check the current code and data yourself. Another agent's explanation, a handoff or an issue is a claim to verify, not a fact to build on.
- **Migrations.** Never edit a migration in `src/db/schema.ts` that has been released; add a new one.
- **Every change is logged.** A write in `src/domain` must update data, versions, the search index and the log in one transaction. Telemetry the server records by itself (event reader cursors, task delivery traces, an agent's last contact, document read counts) is not workspace content and is written outside the log.
- **Security boundaries.** Nothing that manages connections, secrets or the owner account, and no permanent deletion of workspace content, may be reachable through MCP. The one exception is wake-up webhooks: the orchestrator may create, change, disable, test and delete any webhook (#461, #464), and any other named agent may manage, but not delete, the webhooks that target itself; stored webhook secrets are still never returned. Read [docs/security.md](docs/security.md) before changing authentication, outbound requests or the owner API.
- **Dependencies.** Prefer the platform and the existing dependencies. Do not add hand-written cryptography or token handling.
- **Documentation.** Update the docs in the same pull request when behaviour, configuration or tools change.
- **No personal data.** This repository is public. Use example values (`workspace.example.com`, made-up names) in tests, fixtures and docs, never real data or real tokens.
- **Language.** Code, comments, commits, issues and documentation are in English.

## Issues

An issue is a reproducible bug, a new feature, or an enhancement fixable in code or docs; it closes when its PR merges to master; anything else is not an issue.

Every issue gets exactly two labels: one type (`bug`, `enhancement`, `documentation`, `question`, or `security`) and one priority (`priority: critical`, `priority: normal`, or `priority: low`). The `priority: ` prefix is required. When an issue is waiting on a decision, also add `needs-decision` or `blocked`. Those status labels are in addition to the two main labels, not instead of them. Do not add other labels to new issues.

Use the issue forms when they apply. A documentation issue must include a `file:line` reference (for example `README.md:12`).

### Priority

- `priority: critical` — take immediately; it goes into a fast release
- `priority: normal` — include in an upcoming release
- `priority: low` — when possible

### Closing an issue

- Duplicate: close with a link to the original.
- Cannot reproduce, or won't do / not planned: close with one line stating the reason.

### Security issues

This repository is public. Do not disclose details of a security issue until a fix exists. A public issue, if any, should have only a general title and a note that the details were sent separately. Report vulnerabilities privately as described in [SECURITY.md](SECURITY.md).

## Pull requests and branches

- Every change goes through a pull request from a branch off `master`. Never push to `master` directly and never force-push.
- Open the issue first. Every pull request description must contain `Closes #N` (or `Fixes #N` / `Resolves #N`), where `#N` is an existing issue in this repository (not a pull request). The `issue-link` check fails otherwise. Only Dependabot pull requests that carry the `no-issue` label skip it.
- For a larger change, open an issue first so the approach can be agreed before work starts.
- Describe what changes for a user and how you tested it. Use the pull request template.
- A pull request that changes `src/` adds a fragment under `changelog.d/` or states `Changelog: skip` in its description (see [Changelog fragments](#changelog-fragments)). Do not edit the `## [Unreleased]` section of `CHANGELOG.md` in a feature pull request.
- Never weaken, skip or delete a test or a check to make a pull request pass.
- Never edit the title or body of a closed or merged pull request: the edit re-runs checks.
- Never commit secrets, tokens or personal data. Keep private notes, internal discussion and strategy out of the repository, issues and pull requests.
- Branches must not pile up. After a pull request lands in `master`, delete its head branch. The repository setting **Automatically delete head branches** (`delete_branch_on_merge`) is on, so GitHub deletes the head branch on merge; delete any leftover remote or local branch that was not cleaned up.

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

- Every pull request, a release pull request included, merges only with QA PASS at the head SHA plus green CI. A new commit voids the PASS, and a green CI run alone is not a PASS.
- QA posts only the one-line comment "QA review passed" on the PR; the merge gate is QA PASS at the head SHA plus green CI. Never set the commit status by hand.
- Documentation-only pull requests and hotfixes merge on this gate alone. The `Hotfix:` title prefix on a release pull request only tells QA which area to check; the same gate applies.
- `master` must stay green.
- Merge a branch only when all work on it is finished and has passed this gate. Never merge it, or propose merging it, while work or fixes on it are still in progress.
- Report work as done only after checking the merged result itself on the target branch, not on CI status or another agent's report.

## Releases

- Releases are cut only from `master` by the release workflow. Never create or push tags by hand.
- A release pull request changes the version in `package.json` (and `package-lock.json`), updates the [registry metadata](docs/releases.md#directory-package-metadata) to the same version, and adds a `## [X.Y.Z] - YYYY-MM-DD` section to `CHANGELOG.md` with `npm run changelog:assemble -- X.Y.Z YYYY-MM-DD`. It also sets the version in the `README.md` status line. Merging it does not publish by itself.
- A merge to `master` starts the release workflow automatically only when `package.json` names a 0.x version. Version 1.0.0 and every later version, prereleases included, are never started automatically: dispatching `release.yml` for them requires release approval first.
- On every push to `master` the release workflow checks whether the version in `package.json` is already released. If not, that commit is the release. It needs a non-empty `CHANGELOG.md` section for the version, a matching lockfile, a version absent from the registry and from git tags, QA PASS at the head SHA plus green CI. It then builds, tests and signs the images, tags them, and creates the GitHub Release, which creates the git tag `vX.Y.Z`. Nothing is published by hand. A version left as a draft Release by an older run is published by the workflow on its next run, after it re-checks QA authorization and the image signature.
- While `master` holds an unreleased version (its `package.json` version has a changelog section and no published GitHub Release yet), do not merge any other pull request into `master`, documentation included, until that Release is published. Otherwise the release is cut from an unrelated later commit.
- If a release fails before the images are tagged, fix the cause and merge again, or run the workflow manually on `master` (Actions, release, Run workflow). If it fails after that, re-run its failed jobs. `latest` moves only when the new version is the highest. A released version is never rebuilt or republished: to fix one, release a new version.
- Tags matching `v*` are protected by a repository ruleset; they can be created but not moved or deleted.

## License

By contributing, you agree that your contributions are licensed under the project's license, the [GNU Affero General Public License v3.0 only](LICENSE).
