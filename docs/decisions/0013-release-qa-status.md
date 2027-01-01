# 0013. Gate release publication on an exact-commit QA status

Use the GitHub commit status `workspace-mcp/release-qa` before the build and again before
tagging the image or creating the GitHub Release. Keep the PR review, owner decision and
CI separate. No repository settings or custom variables are needed. See
[#197](https://github.com/viktorermolov/workspace-mcp/issues/197) and the
[release QA instructions](../releases.md#release-qa).

A PR label does not identify the actual release commit and can persist through a rebase
or squash. Free-form review prose is not a verdict. The reviewer posts a new, unedited
comment whose body is exactly `PASS` because its app cannot write the status API.
A default-branch workflow records `workspace-mcp/release-qa` (`statuses: write`)
only when GitHub proves that the current PR head had a pull_request workflow run before the
comment. The legacy `QA review passed` phrase (including its historical signature) remains
accepted, as do the SHA-bearing `## QA PASS @ ` / `## QA FAIL @ ` forms for the current
PR head or merge commit. A plain issue, unproved head or any other SHA writes nothing. A success on the commit that is the tip of `master` dispatches `release.yml` on `master`
only for a 0.x `package.json` version. 1.0.0 and every later version are never auto-started.
1.0.0 and later versions are dispatched only after release approval.
A failure or any other SHA does not dispatch. `authorize` reads that
status, not the comment. The gate accepts
the published commit when its latest status is success, or when that commit has no status
and the head of the single merged pull request that produced it has a success status and
the same git tree ([#323](https://github.com/viktorermolov/workspace-mcp/issues/323)).
A different tree still needs a PASS on the merge commit of that pull request. A later FAIL comment records
failure, and the latest status wins. The status has no creator allow-list.

The notify workflow runs on `pull_request` (not `pull_request_target`, which public
repositories block by default since 2026-12-02), checks out the base SHA so it never
executes PR-head code, detects release metadata, and posts one handoff comment per release pull request
(whichever event arrives first; opened as draft then marked ready does not post twice).
The comment mentions no account: QA is a fresh independent agent session, and the owner login is only
the login its verdict is posted from. The [decision](https://github.com/viktorermolov/workspace-mcp/issues/197#issuecomment-7262344836) require QA PASS before
every release, including hotfixes. A release PR titled `Hotfix:`
requests expedited QA: verification of the fix plus a smoke test of the affected area in
place of the full manual QA run. The exact-commit gate and automated checks still apply;
there is no dispatch bypass.
