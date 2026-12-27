# Request hosted checks for ordinary pull requests

A site with a compatible v1 verifier can run `node packages/cli/scripts/verify-pr/run.mjs` using Node 20 or later. The script has no package dependencies. It reads GitHub metadata and sends at most one `prs-update-verification` repository dispatch per invocation. The site's existing trusted verifier must independently validate the request, isolate candidate execution, and publish its two App checks. PRS never signs evidence, approves, merges or deploys.

## Caller contract

Run from a site-owned `pull_request_target` workflow on default branch `main`. Limit base branches to main and types to opened, reopened, synchronize, ready_for_review and edited. Filter edits to base retargeting. Skip forks, drafts and the reserved audit branch prefix in the job condition before allocating a runner. Serialize requests with a per-PR concurrency group and cancel-in-progress disabled. Do not cancel an in-flight request on a new push.

Use an immutable, reviewed full PRS commit for a sparse checkout of only `packages/cli/scripts/verify-pr/`. Disable credential persistence. Never check out the candidate or accept commands, configuration or executable inputs from a PR. Set top-level permissions to none. The request job needs contents write for dispatch, and read access to checks, actions and pull requests. Do not grant checks write or pass a signing key. Use the following job configuration.

| Environment | Value from trusted configuration |
| --- | --- |
| PRS_TOKEN | The request step's GitHub job token |
| PRS_REPOSITORY | Exact site owner and repository |
| PRS_AUDIT_BRANCH | Reserved maintenance branch stem, excluding the separator before the revision suffix |
| PRS_APP and PRS_APP_ID | Slug and numeric ID of the required checks App |
| PRS_WORKER and PRS_POLICY | Approved digest-pinned worker and lowercase policy SHA-256 |

Use GitHub's native environment for the event, run and output files. Use this exact run name and receipt step. Give the Node step the ID `request`.

```yaml
run-name: prs-verify-${{ github.event.number }}-${{ github.event.pull_request.base.sha }}-${{ github.event.pull_request.head.sha }}
# After the Node step in jobs.<job>.steps
- name: Verification request accepted
  if: steps.request.outputs.result == 'dispatched'
  run: echo 'Request accepted by GitHub'
```

## Evidence and recovery

The job ignores ineligible PRs, rechecks main and the PR before submission, and requires the head to include main. An edited title does nothing. Update a behind branch with current main to trigger a new comparison. If an automation creates a PR using a token that suppresses workflow events, its producer must arrange verification explicitly. The audit retains exclusive ownership of branches beginning with the configured stem and a hyphen.

A `dispatched` response records only transport acceptance. A matching receipt suppresses repeated deliveries for 90 minutes while checks arrive (`requested`). The script recognises `verified` only for fresh successful security and remote-verification checks with the same pinned App, base, head, tree, worker, policy and attempt. Neither the trigger job nor optional stack review evidence is a merge check. Keep the actual App checks required on current main.

Inspect missing, failed, partial, mixed or ambiguous evidence before any retry. Incomplete API pages, stale events and reruns of the trigger are rejected. Check the verifier history for an accepted request whose response was lost. Never automatically replay an uncertain POST. If the same head needs a deliberate new attempt, use the site's authorised exact-revision dispatch procedure after reconciliation. GitHub does not provide an atomic dispatch-and-receipt transaction. Disable the site trigger to pause new ordinary requests. Keep independent audit and deployment workflows unchanged.
