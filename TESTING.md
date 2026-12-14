# Testing

How to run checks locally and what CI runs on pull requests and on `master`.

## Prerequisites

- Node.js 26 or newer (`engines.node` in `package.json`)
- npm (lockfile installs with `npm ci`)
- Docker, for the image build and container smoke/upgrade checks
- Chromium for Playwright (`npx playwright install chromium`, or `--with-deps` in CI)

```sh
npm ci
npm run build:ui
```

## Local scripts

| Command | What it does |
| --- | --- |
| `npm run typecheck` | TypeScript check for the server (`tsconfig.json`) and the UI (`ui/tsconfig.json`) |
| `npm test` | Node's built-in test runner on `test/**/*.test.ts` (concurrency 1) |
| `npm run test:coverage` | The whole unit suite in one run: the server tests with coverage, then the UI Markdown suite uninstrumented; enforces the floor in [`.github/coverage.json`](.github/coverage.json) |
| `npm run build:ui` | Production Vite build of the owner interface |
| `npm run test:e2e` | Playwright end-to-end tests under `e2e/` (set `CI=true` in CI) |
| `scripts/check-tree.sh` | Guard against secrets, databases, `.env` in tracked files, and unsafe UI string-to-code patterns |
| `docker build -t workspace-mcp:local .` then `scripts/container-smoke.sh workspace-mcp:local` | Build the image and smoke-test it |
| `scripts/container-upgrade.sh <from-image> workspace-mcp:local` | Upgrade path from a previous published image (CI runs this when a previous release exists) |
| `node scripts/changelog.ts check --base <sha>` | On a PR that touches `src/`, require a new `changelog.d/` fragment or `Changelog: skip` in the body |
| `node scripts/test-coverage.ts --check-base <sha>` | On a PR, refuse a lower coverage floor than the base commit |
| `bash .github/process-paths-allowlist.test.sh` | Self-test for the process-paths allowlist |
| `node scripts/tests-changed.ts dry-run files.json [base.lcov head.lcov]` | Dry-run of the informational tests-changed label logic |
| `node scripts/token-contrast.ts` | Prints the WCAG contrast of every dashboard colour token pair in the light and dark themes and fails below 4.5:1 for text or 3:1 for control borders and marks; `test/visual-tokens-447.test.ts` runs the same check |

Recommended before opening a pull request:

```sh
npm run typecheck
npm run test:coverage   # or `npm test` for a quicker run without coverage
npm run build:ui
scripts/check-tree.sh
npx playwright install chromium && npm run test:e2e
docker build -t workspace-mcp:local . && scripts/container-smoke.sh workspace-mcp:local
```

## What the suites cover

- **Unit and integration (`test/`).** Domain behaviour, MCP tools (including a real MCP client through OAuth), auth and rate limits, GitHub mirror helpers, backups/export pieces, changelog tooling, release-QA helpers, and UI-related Markdown checks that stay outside the coverage floor.
- **Coverage (`npm run test:coverage`).** Instruments `src/**/*.ts` and `scripts/tests-changed.ts` for the Node suite above. The UI Markdown suite runs uninstrumented right after, in the same command, so timing checks are not skewed. Playwright is not part of server coverage. CI uploads `coverage/lcov.info` as the `unit-coverage` artifact.
- **End-to-end (`e2e/`).** Playwright flows against the owner interface with a virtual passkey (setup, map, tasks, routines, approvals, documents hub, log, overview, and related screens). Every spec runs on the `desktop` project; only the specs listed in `PHONE_SPECS` in `e2e/playwright.config.ts` also run on the `phone` project, because the phone layout is part of what they check. Add a new spec's name there only when it asserts something phone-specific (tap targets, tab bar, Filters sheet, overflow, folded details).
- **Container.** Image architecture check, `scripts/container-smoke.sh`, and (when a prior release tag exists) an upgrade from that published image to the locally built one.

## CI workflows

### `ci` (required on pull requests and pushes to `master`)

Jobs:

1. **test** — changelog fragment check (PRs), coverage-floor check against the PR base (PRs), `npm ci`, process-paths allowlist self-test, `typecheck`, `test:coverage` (the one unit run; upload LCOV), `build:ui`, MCP Registry `server.json` schema validation, `scripts/check-tree.sh`
2. **e2e** — `build:ui`, Playwright Chromium with OS deps, `npm run test:e2e`; on failure uploads the Playwright report
3. **image** — native builds on `amd64` and `arm64`, architecture assertion, container smoke test, registry tag listing used by the release guard, and upgrade test from the previous published release when one exists

The release workflow can call the same CI workflow with `skip_image: true` when it builds its own images.

### `issue-link`

On open pull requests, the body must reference an existing issue in this repository with a form such as `Closes #N` (also `Fixes` / `Resolves`, and `owner/repo#N` for this repository). Dependabot pull requests with the `no-issue` label are exempt.

### `tests-changed`

After the `ci` workflow completes for a pull request, an informational job may add or remove the `tests-changed` label. It is not a required status check.

### Release-related workflows

Release QA comment handling and the release pipeline itself are separate from ordinary PR verification. See [AGENTS.md](AGENTS.md#merge-gate) and [docs/releases.md](docs/releases.md).

## Coverage floor

Configured in [`.github/coverage.json`](.github/coverage.json) as minimum percentages for lines, branches and functions. Pull requests must not lower those minima relative to the base commit. See [AGENTS.md](AGENTS.md#checks).
