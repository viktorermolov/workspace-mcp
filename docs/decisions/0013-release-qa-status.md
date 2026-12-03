# 0013. Gate release publication on an exact-commit QA status

Use the GitHub commit status `workspace-mcp/release-qa` before the build and again before
tagging the image or creating the GitHub Release. Keep the PR review, owner decision and
CI separate. No repository settings or custom variables are needed. See
[#197](https://github.com/viktorermolov/workspace-mcp/issues/197) and the
[release QA instructions](../releases.md#release-qa).

A PR label does not identify the actual release commit and can persist through a rebase
or squash. Free-form review prose is not a verdict. QA's GitHub app can read commit
statuses and cannot write them, so QA posts a new comment instead of calling the status
API. The comment is from login `viktorermolov`, it is unedited, and its body starts with
`## QA PASS @ ` or `## QA FAIL @ ` plus the full 40-character SHA. The comment has to be
on the pull request, and the SHA has to be that pull request's current head or its merge
commit. A workflow on the default branch checks that shape, fetches the pull request with
the workflow token, and writes `workspace-mcp/release-qa` (`statuses: write`) only for
those two commits. A plain issue or any other SHA writes nothing. A success on the commit that is the tip of `master` dispatches `release.yml` on `master`
only for a 0.x `package.json` version. 1.0.0 and every later version are never auto-started.
A bot may dispatch `release.yml` for those versions only after the owner's explicit yes, relayed
by the coordinator.
A failure or any other SHA does not dispatch. `authorize` reads that
status, not the comment. The gate accepts
the published commit when its latest status is success, or when that commit has no status
and the head of the single merged pull request that produced it has a success status and
the same git tree ([#323](https://github.com/viktorermolov/workspace-mcp/issues/323)).
A different tree still needs a PASS on the merge commit of that pull request. A later FAIL comment records
failure, and the latest status wins. The status has no creator allow-list: the QA and
release bots in this project share one login, so an allow-list would add setup without
separating their access.

The notify workflow runs on `pull_request` (not `pull_request_target`, which public
repositories block by default since 2026-12-02), checks out the base SHA so it never
executes PR-head code, detects release metadata, and notifies the repository owner
account. The [final product decision](https://github.com/viktorermolov/workspace-mcp/issues/197#issuecomment-7262344836)
and the [binding QA decision](https://github.com/viktorermolov/workspace-mcp/issues/197#issuecomment-7262347951) require QA PASS before
every release, including hotfixes. A release PR titled `Hotfix:`
requests expedited QA: verification of the fix plus a smoke test of the affected area in
place of the full manual QA run. The exact-commit gate and automated checks still apply;
there is no dispatch bypass.
