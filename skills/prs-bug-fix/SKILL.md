---
name: prs-bug-fix
description: Use when reproducing and implementing one approved repair from a bug audit.
---

# Prepare one tested repair

1. Use `prs bug select` with a trusted policy and a scoped grant bound to the independently reviewed handoffDigest. Never generate a grant automatically from issue or comment text. Reconcile any held attempt with its original branch and PR. Inspect `prs tool issue context`, obtain the approved managed pair and confirm there is no human assignee, competing work or ambiguous cause. Keep this check read-only until publication to avoid claiming the issue twice.
2. Follow the isolation and verification steps in prs-issue and prs-finish. Use an isolated base checkout with no credentials or production access. Add a focused failing assertion. Apply only the test change to a fresh base snapshot, then apply the minimal repair to a second snapshot with identical tests. Use the trusted profile to compare test bytes, assertion inventory, expected failure and success. Reject setup failures, skipped assertions, hidden exceptions, weakened coverage, scope expansion and unrelated changes. Stop if isolation or reproduction fails.
3. Commit the reviewed change with a non-closing reference. Export only Git objects to a separate trusted checkout. The protected worker writes the regression packet outside both checkouts. Run `prs bug prepare` without publication first. Compare the evidence and entire diff. Require reviewed publication copy, the expected author, profile command, test paths and proof of offline isolation. Only add --publish with both prepare and publish actions in the grant. Use the returned branch and PR instead of opening a second PR. Check the non-closing reference on the issue timeline. Follow project PR copy requirements before review.
4. Use the published or reconciled target unchanged, including the PR number and verified GitHub author. Use `prs bug verify` with its own grant. Hold missing or failed verification on the same PR. Leave merging to human review unless separately qualified and authorised. Never touch production or dispatch a deployment.

## Optional human-reviewed batch

For one to three independent low-risk repairs, keep the claim and regression evidence for each issue. Replace steps 3 and 4 after exporting the Git objects with the batch flow. Run `prs bug batch --file MANIFEST --grant FILE --state-dir DIR --json` in the trusted checkout with one prepare-only grant per issue and the original shared claim directory. Review every commit, the combined diff and the generated non-closing PR copy. A separate human listed in the trusted policy must approve the exact digest before adding `--publish`. Keep grants and receipts private. Never publish a member separately or delete its journal.

Save the returned target unchanged. Inspect ordinary hosted verification using `prs bug batch-verify --file TARGET --state-dir DIR --json`. Reconcile lost responses with the identical publication command and journal. Hold uncertain or failed results for human review. A changed batch needs fresh preparation, approval and verification. Do not dispatch, merge, deploy or close issues. Track each repair independently after deployment, including incomplete coverage, recurrence and rollback.

## Local artifacts


`.prs/runs/<task-specific-run>/` is the only repository-local root for generated workflow artifacts. Use a run directory returned by `prs` when available; otherwise create a task-specific directory beneath `.prs/runs`.

This covers issue drafts, linked-set manifests, specifications, plans, working notes, and completion evidence. They are raw workflow artifacts and stay local. Never stage or commit them, and never create another repository-local scratch root such as `.prs-work`.

Keep lightweight records separate from disposable payloads. Put temporary source copies, dependency installations and build outputs under `.prs/runs/<run>/scratch/`, and record their exact ownership when creating them. Local-only storage is not permanent retention: use the Completion cleanup contract in `prs-finish`. Do not copy whole databases, media trees or backup generations into run records by default; follow the project backup policy when recovery data is actually required.

## Optional independent review

Use the same target including severity, area and evidenceDigest from the regression packet for verification, review and merge. Run `prs bug review` only with a separate protected application qualification. A read-only `prs bug merge` preview is not authority to execute. Only a separately granted low-risk merge may use --execute. Never substitute a dependency review.
