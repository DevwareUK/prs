# Reviewing and conditionally merging repair PRs

Keep `autoMerge` false for the pilot. Run the review and merge phases on a
trusted installation with a clean, protected checkout. Fetch the candidate's
Git objects without checking out its branch. No agent that ran candidate code
should have access to reviewer or merge credentials, grants or receipts.

## Inputs

Extend the [verification target](bug-verification.md) with `area`, `severity`
and `evidenceDigest`, the lowercase SHA-256 digest of the approved regression
evidence. Only a low-severity report in a low-risk policy area qualifies. The
gate accepts regular non-executable additions and edits wholly inside the
area. Renames, deletions, mode changes, forbidden paths and unknown areas hold.
Use the exact same target across all phases.

The independent reviewer inspects the full diff and reproduces the failing
assertion on the clean base and the passing assertion on the PR. Compare the
resulting evidence digest, user-visible behaviour and actual side effects with
the issue. Require an approval on GitHub against that exact head. The operator
records the decision in a protected file containing the target fields plus

- `action` equal to `review`, the reviewer login in `reviewer`, and numeric GitHub `reviewId`
- `behaviourApproved`, `reproductionApproved` and `diffApproved` all true
- a future ISO timestamp in `expiresAt`
- `botQualified` true only for a separately qualified application review bot

The base policy's `reviewers` must include the login. The author, verification
App and any account on the maintenance reviewer list cannot qualify. Never
source an approval or grant from candidate files or comments.

## Read and execute

Pass `--file TARGET --state-dir PRIVATE_DIR --review QUALIFICATION --json` to
`prs bug review`. This reads the live GitHub state and records the decision
privately. It never posts an approval. Use those same arguments with
`prs bug merge` for a read-only eligibility check. Hold on incomplete evidence,
including a review list at the 100-entry limit, additional thread pages,
unresolved threads or checks without explicit App protection. A held result
includes the phase to investigate. No automatic retries run in the background.

Only the merge operator can add `--execute --grant GRANT` to the merge phase.
This separate grant contains the exact target fields, `action` equal to
`merge`, and a future ISO `expiresAt`. Use existing private canonical
directories outside the checkout (0700), with owner-only regular files (0600).
Require strict up-to-date checks, no administrator bypass, conversation
resolution, stale review dismissal and at least one required approval on main.

Immediately before submitting the conditional merge the gate repeats its
policy, exact diff, verification, review, permission and protection checks.
It first persists a one-shot intent in the protected state directory. A lost
response leaves the intent intact. Re-run with the original target and state
to read back the resulting merge, parents, tree and inclusion on main. If
uncertain, reconcile the original operation manually. Never discard receipts
or send a replacement merge. A confirmed merge carries `deployed: false`.
Release admission and post-release observations belong to the consuming project.
