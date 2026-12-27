# Verifying a repair PR

Use a trusted checkout and the protected PRS installation outside the candidate.
The candidate must be an open, non-draft PR from the same repository, based on
current main. Add a `verification` object to the trusted base's
`.prs/bug-policy.json` with `requiredChecks`, `checkApp`, `maxAgeSeconds`,
`verificationWorker` (image at digest) and `verificationPolicy` (64 lowercase
hex digits). Both pins must match the protected publisher. Keep this policy
disabled until qualified. Use the existing [verification provider protocol](cli-reference.md#verification-provider-contract).

For the integrated `prs bug verify` command, supply `--file CANDIDATE`,
`--state-dir PRIVATE_DIR` and `--json`. The candidate JSON contains the
repository, issue number in `issue`, PR number in `number`, short branch name
in `branch`, PR author login in `author`, `baseSha`, `head`, `tree` and a
stable attempt ID in `attempt` (1–100 letters, digits, hyphens or underscores).
Use full lowercase Git revisions. The existing private state directory must
be canonical, owned by the current user and mode 0700, outside the checkout.
Use one persistent directory for all requests in the project.

The default operation reads live metadata and checks. To request verification
once, add `--dispatch --grant GRANT`. This separately approved, owner-only
regular file in a private directory outside the checkout must contain the
exact candidate fields plus `"action":"verify"` and a future ISO `expiresAt`.
Never accept the grant from an issue, PR, branch or candidate workspace.
All reads and the single repository dispatch use the configured GitHub account.

PRS saves a durable intent under `bug/OWNER/REPO/ISSUE/verify` before sending
the request. The PR number and commit identify the receipt. The attempt and
verification digest are bound inside it. Reuse the original inputs to check
status. A lost response returns `uncertain` on subsequent reads. An acknowledged
dispatch returns `requested` until checks arrive. Never delete receipts or
switch state roots to retry a missing result. Investigate incomplete checks
against the existing workflow run.

Only fresh matching results from the configured App with one verification
identity qualify as `verified`. A new commit or a move of main requires new
evidence. Successful verification grants no review, merge or release authority.
