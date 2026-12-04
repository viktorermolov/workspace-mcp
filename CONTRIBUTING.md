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

The minimum lives in [`.github/coverage.json`](.github/coverage.json): QA sets the three percentages, and CI fails below any configured minimum. Increases require QA's explicit acceptance recorded on the pull request. CI rejects a decrease against the pull request's base commit and rejects a missing or disabled minimum.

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

- Open an issue first, then a pull request from a branch off `master`, with `Closes #N` in its description. Describe what changes for a user and how you tested it.
- The rules for branches, merging and releases are in [AGENTS.md](AGENTS.md).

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

Releases are cut from `master` by the release workflow. The merge gate, the release steps and the rules for 1.0.0 and later are in [AGENTS.md](AGENTS.md#releases). QA posts only the one-line comment "QA review passed" on the PR; the merge gate is QA PASS at the head SHA plus green CI.

## Issue standard

An issue is a reproducible bug, a new feature, or an enhancement fixable in code or docs; it closes when its PR merges to master; anything else is not an issue.

Every issue gets exactly two labels: one type (`bug`, `enhancement`, `documentation`, `question`, or `security`) and one priority (`priority: critical`, `priority: normal`, or `priority: low`). The `priority: ` prefix is required. When an issue is waiting on a maintainer decision, also add `needs-decision` or `blocked`. Those status labels are in addition to the two main labels, not instead of them. Do not add other labels to new issues.

Use the issue forms when they apply. A documentation issue must include a `file:line` reference (for example `README.md:12`).

### When work is taken

- `priority: critical` — immediately, and it goes into a fast release
- `priority: normal` — Goes into the scope of an upcoming release
- `priority: low` — when possible

### Closing an issue

- Duplicate: close with a link to the original.
- Cannot reproduce, or won't do / not planned: close with one line stating the reason.

### Security issues

This repository is public. Do not disclose details of a security issue until a fix exists. A public issue, if any, should have only a general title and a note that the details were sent separately. Send the details privately to the maintainer, outside the public issue.

By contributing, you agree that your contributions are licensed under the project's license, the [GNU Affero General Public License v3.0 only](LICENSE).
