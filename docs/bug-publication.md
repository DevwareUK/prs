# Publishing a tested repair

Use a trusted, clean checkout with the current `origin/main` and the proposed Git objects. Keep the worker packet, grant and persistent project state outside both the trusted and candidate checkouts. Use owner-only directories and files. The agent producing code must have no access to write these records.

## Review the packet

Run the approved test profile in two independent, credential-free workers with networking disabled. Replay only the new tests against the base, then run the identical tests against the candidate. Check that the expected assertion fails on the base, that every assertion passes on the candidate, and that neighbouring tests and builds pass. Keep the assertion inventory, results and worker provenance privately. PRS checks the worker's attestation and the committed test bytes. It never executes a command from the packet.

Include these fields in the private packet.

- `handoff` is the exact approved audit handoff. `attempt` is the existing claim ID.
- `regression` contains `baseSha`, `head`, `profile`, the assertion key `assertion`, positive `assertions` count, `baseResult: "assertion-failed"`, `candidateResult: "passed"`, `neighboursPassed: true`, `buildPassed: true`, and matching `baseTestDigest` and `testDigest`.
- `testPaths` lists the ordered repository-relative files used in both runs. Include at least one changed test. The diff must also include an implementation change outside that list.
- `testCommand` records the test command as an array of arguments. Set `isolated` and `offline` to true only if the worker enforced those guarantees.
- For publication, `publication.author` is the expected GitHub account and `publication.body` is reviewed Markdown following the project's PR template. Include release copy and recovery considerations. PRS appends the non-closing issue reference and regression evidence digest. Avoid closing keywords in both the body and commit message.

Compute each test digest with SHA-256 over all files in `testPaths` order. For each file append the UTF-8 path, a NUL byte, the decimal byte length, another NUL byte, then the unmodified file bytes. Use lower-case hexadecimal output. The base digest measures the replayed test files, including the test changes. PRS recomputes the candidate digest from Git blobs.

## Preview and publish

The issue-specific grant requires `handoffDigest`, the lower-case SHA-256 of the compact JSON serialization of the schema-parsed handoff. Confirm the exact issue, evidence, spec and plan before granting it. A preview requires the `prepare` action.

```sh
prs bug prepare --file "$PACKET" --grant "$GRANT" --state-dir "$STATE" --json
```

Check the preview against the authorised claim, full diff and project approval. Publication additionally requires the `publish` action in the same grant.

```sh
prs bug prepare --file "$PACKET" --grant "$GRANT" --state-dir "$STATE" --publish --json
```

The branch must be new. PRS records each intent before the corresponding write. If a response is lost, use the identical packet, state and grant to reconcile. A missing or conflicting object requires operator investigation. Preserve all receipts. Never retry by deleting an intent or changing the attempt ID.

After a published or reconciled result, verify the issue timeline link and save only the returned `target` object as the candidate for [trusted verification](bug-verification.md). Verification dispatch and merge each require separate authority.

## Publishing a batch

This is an opt-in, PR-only workflow. Installing the CLI or toolkit leaves site pilots disabled. Before any authorised activation, configure the protected main-branch bug policy with an independent human reviewer, an appropriate daily limit and trusted verification pins for at least two distinct checks. The workflow requires `enabled: true` and `autoMerge: false`. It changes no site settings.

Use the same protected checkout, private files and persistent claim directory as single publication. Keep the checkout on a trusted revision with the current `origin/main`. Fetch the proposed Git objects without checking out candidate files. Each repository has one integration PR per policy day, including when workers hold disjoint grants. A batch may contain one to three independent low-severity repairs in low-risk areas, within the daily limit. Each must have its own reviewed handoff, claim and tested single-commit packet for the same repository, base and policy day. Reject dependencies, overlapping changes and changes to a sibling's regression tests.

Prepare two owner-only JSON files outside the checkout.

- `MANIFEST` contains `version: 1`, an ordered `packets` array of the single-repair packets described above and one `publication` object with the expected GitHub `author` and reviewed Markdown `body`. Only the batch copy is published. Omit individual publication copy.
- `GRANT` contains `version: 1` and a `grants` array in the same order. Each entry binds `repository`, `issue`, `baseSha`, `day` and `handoffDigest` with exactly `actions: ["prepare"]` and `caseReviewed: false`. No member grants publication authority.

```sh
prs bug batch --file "$MANIFEST" --grant "$GRANT" --state-dir "$STATE" --json
```

A `prepared` preview creates local Git objects without moving refs, pushing or reserving publication. Review the ordered `members`, each original `head` and composed `commit`, combined `head`, `tree`, `baseSha`, repository, day and generated `publication`. Check the actual diff, combined test coverage, expected publishing account and every non-closing issue reference. The preview `digest` binds the complete composition and visible copy. Keep it private with the evidence.

An independent human listed in the trusted bug policy's `reviewers` must approve that exact preview. The operator records the decision by adding a top-level `approval` object containing `digest` and the reviewer's GitHub login in `reviewer` to the protected grant file. The author cannot approve their own publication. Verify the reviewer's identity and control who can write the grant. The CLI relies on that protected record. Approval of publication grants no merge or deployment authority.

```sh
prs bug batch --file "$MANIFEST" --grant "$GRANT" --state-dir "$STATE" --publish --json
```

PRS checks live handoffs and policy before pushing and again before opening one ready PR against main. Before any push, PRS exclusively reserves the repository and policy day in the protected state directory. Every worker must use the same persistent journal. A competing batch cannot occupy the day while a reservation is incomplete, a PR remains open or a PR has merged. An interrupted reservation without a push intent requires operator investigation. Preserve the daily journal along with the individual receipts. Each claim shares its exclusive push intent with the individual publisher. The branch `repair/batch-<digest>` must be absent before the first push. Only an exact match for the journal, branch and open PR can be reconciled. If a response is lost, repeat the identical publication command with the original manifest, approved grant and state while they remain valid. Keep the same reviewer, digest, author and attempts. Do not request a fresh preview for an already opened PR. Its issue links can block a new audit. A missing, partial or conflicting record, stale approval or uncertain write requires operator reconciliation. Preserve all receipts. Never delete an intent, reuse a consumed claim in another publication or retry with a different branch.

Save only the `target` from a `published` or `reconciled` response in a private file. Confirm each issue timeline link and let the site's ordinary ready-PR verifier run.

```sh
prs bug batch-verify --file "$TARGET" --state-dir "$STATE" --json
```

Inspection is read-only. A `verified` result identifies the checked target and one attempt by `id` and `url`. The current PR, author, copy, main, ancestry, head and tree must still match. All required checks must be fresh, successful and issued by the trusted App in the same attempt. Missing or inconsistent evidence prevents success. Neither batch command dispatches a workflow, approves the PR, merges, deploys or closes issues.

### Replacing a rejected batch

1. Hold a failed hosted result for human review. Record the failure against the affected issue and preserve each sibling's history. If replacing the batch, a human closes the failed PR without merging. Confirm the closed PR, branch and absence of competing work before proceeding.
2. Reconcile each consumed claim in the protected journal under the [claim procedure](cli-reference.md#bug-reports). Retain all claims, push intents, receipts and the previous grant as evidence. Spent attempts stay blocked for individual and batch publication. Never transfer the old approval to a replacement.
3. The same-day replacement must prove the previous PR closed without merge. PRS checks its number, repository, author, branch, base, head and copy against the exact recorded publication. Every previous claim must match its original digest and have a protected `.resolved` file identifying the original `attempt`. Missing or ambiguous records block replacement. The new reservation is appended without overwriting the earlier evidence.
4. Re-audit the surviving issues on current main and obtain fresh issue grants and claims within the remaining daily quota. Wait for the next policy day if needed. Prepare and test each survivor against that base. A change of membership, order, base or head needs a fresh combined preview, independent approval and hosted verification. Old checks cannot qualify a changed group.

### Individual acceptance

After human merge, keep one [outcome record](cli-reference.md#repair-outcomes) per issue and acceptance criterion. A merge alone leaves every repair pending. Check that the deployed release includes the fix and that observation coverage is complete. Hold incomplete evidence and mark a rollback unverified. Review a recurrence on its original issue. A sibling's successful evidence cannot resolve another repair.
