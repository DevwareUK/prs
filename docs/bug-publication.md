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
