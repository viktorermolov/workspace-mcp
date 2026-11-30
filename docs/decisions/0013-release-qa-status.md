# 0013. Gate release publication on an exact-commit QA status

Use the GitHub commit status `workspace-mcp/release-qa` before the build and again before
tagging the image or creating the GitHub Release. Keep the PR review, owner decision and
CI separate. No repository settings or custom variables are needed. See
[#197](https://github.com/viktorermolov/workspace-mcp/issues/197) and the
[release QA instructions](../releases.md#release-qa).

A PR label does not identify the actual release commit and can persist through a rebase
or squash. A comment would require interpreting prose and mapping a PR to the published
commit. GitHub commit statuses are already attached to the exact SHA and can only be
written with GitHub commit-status permissions. The owner chose to rely on those permissions
without a recorder allow-list: the QA and release bots in this project share one login, so an
allow-list would add setup without separating their access. QA records the status on the release pull request head, or on the master commit when a
squash would change the tree. The gate accepts the head's PASS for the squash commit only
when the two trees are identical ([#323](https://github.com/viktorermolov/workspace-mcp/issues/323)).
A different tree still needs a PASS on that master SHA.

The trusted base workflow detects release metadata without executing PR-head code and
notifies the repository owner account. The [final product decision](https://github.com/viktorermolov/workspace-mcp/issues/197#issuecomment-7262344836)
and the [binding QA decision](https://github.com/viktorermolov/workspace-mcp/issues/197#issuecomment-7262347951) require QA PASS before
every release, including hotfixes. A release PR titled `Hotfix:`
requests expedited QA: verification of the fix plus a smoke test of the affected area in
place of the full manual QA run. The exact-commit gate and automated checks still apply;
there is no dispatch bypass.
