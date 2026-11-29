# 0013. Gate release publication on an exact-commit QA status

Use the GitHub commit status `workspace-mcp/release-qa`, restricted to configured QA recorder
identities, before the release build and again before version tagging. Keep the human PR
review, owner decision and CI separate. No repository settings are changed in this decision.
See [#197](https://github.com/viktorermolov/workspace-mcp/issues/197) and
[the operational instructions](../releases.md#release-qa-and-hotfixes).

A PR label does not identify the actual release commit and can silently survive a rebase or
squash. A comment is more auditable but would require interpreting informal prose and mapping
the PR to the published commit. A commit status is already attached to the exact SHA and its
GitHub creator is readable by the guard. The cost is that QA must attest the resulting commit
and rerun the blocked release after a merge that changes SHA.

Notifications use the changed-files API from the trusted base workflow. That workflow does not
check out or execute PR-head code. A manual emergency dispatcher must be explicitly authorized
and give a public reason, and the bot must create an issue before public version tags. A
scheduled audit records whether the exact SHA passed QA inside that exception's fixed window.
