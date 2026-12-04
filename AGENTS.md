# Agent rules

Rules for cloud agents working in this repository. Development setup, local checks, code guidelines and the changelog how-to are in [CONTRIBUTING.md](CONTRIBUTING.md). Everything in this repository (commits, issues, pull requests, docs) is written in English.

## Pull requests and issues

- Every change goes through a pull request from a branch off `master`. Never push to `master` directly and never force-push.
- Open the issue first. Every pull request description must contain `Closes #N`, where `#N` is an existing issue in this repository (not a pull request). The `issue-link` check fails otherwise. Only Dependabot pull requests that carry the `no-issue` label skip it.
- Every new issue follows the issue standard in CONTRIBUTING.md (one type label, one priority label, a `file:line` reference for documentation issues).
- Describe what changes for a user and how you tested it. Use the pull request template.
- A pull request that changes `src/` adds a fragment under `changelog.d/` or states `Changelog: skip` in its description (see CONTRIBUTING.md). Do not edit the `## [Unreleased]` section of `CHANGELOG.md` in a feature pull request.
- Never weaken, skip or delete a test or a check to make a pull request pass.
- Never edit the title or body of a closed or merged pull request: the edit re-runs checks.
- Never commit secrets, tokens or personal data. Keep private notes, internal discussion and strategy out of the repository, issues and pull requests.

## Merge gate

- Every pull request, a release pull request included, merges only with QA PASS at the head SHA plus green CI. A new commit voids the PASS, and a green CI run alone is not a PASS.
- QA records the verdict as a pull request comment that starts with `## QA PASS @ <40-character SHA>` or `## QA FAIL @ <40-character SHA>`. A workflow turns that comment into the commit status. Never set the status by hand and never edit the comment. The format is in [docs/releases.md](docs/releases.md#release-qa).
- Documentation-only pull requests and hotfixes merge on this gate alone. The `Hotfix:` title prefix on a release pull request only tells QA which area to check; the same gate applies.
- `master` must stay green.

## Releases

- Releases are cut only from `master` by the release workflow. Never create or push tags by hand.
- A release pull request changes the version in `package.json` (and `package-lock.json`), updates the [registry metadata](docs/releases.md#directory-package-metadata) to the same version, and adds a `## [X.Y.Z] - YYYY-MM-DD` section to `CHANGELOG.md` with `npm run changelog:assemble -- X.Y.Z YYYY-MM-DD`. For the first release it also updates the pre-release wording in `README.md` (status), `SECURITY.md`, `docs/deployment.md` and `docs/runbook-raspberry-pi.md`. Merging it does not publish by itself.
- A merge to `master` starts the release workflow automatically only when `package.json` names a 0.x version. Version 1.0.0 and every later version, prereleases included, are never started automatically: dispatching `release.yml` for them requires release approval first.
- On every push to `master` the release workflow checks whether the version in `package.json` is already released. If not, that commit is the release. It needs a non-empty `CHANGELOG.md` section for the version, a matching lockfile, a version absent from the registry and from git tags, QA PASS at the head SHA plus green CI. It then builds, tests and signs the images, tags them, and creates the GitHub Release as a draft. Publishing the draft creates the git tag `vX.Y.Z`; a draft counts as built.
- While `master` holds an unreleased version (its `package.json` version has a changelog section and no GitHub Release exists yet), do not merge any other pull request into `master`, documentation included, until the draft Release exists. Otherwise the release is cut from an unrelated later commit.
- If a release fails before the images are tagged, fix the cause and merge again, or run the workflow manually on `master` (Actions, release, Run workflow). If it fails after that, re-run its failed jobs. `latest` moves only when the new version is the highest. A released version is never rebuilt or republished: to fix one, release a new version.
- After the first release only: GitHub creates the container package as private. Make it public in the package settings so `docker pull` works without signing in.
- Tags matching `v*` are protected by a repository ruleset: they can be created but not moved or deleted.
