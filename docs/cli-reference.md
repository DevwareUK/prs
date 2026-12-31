# CLI reference

`prs --help` is the source of truth for the top-level command surface. Every `prs tool` command writes JSON and requires `--json`; diagnostics go to stderr.

## Setup

```text
prs setup [--skills <none|codex|claude-code|copilot|all>] [--copilot-telemetry <enable|disable|skip>]
```

`prs setup` verifies the current directory is a Git repository, detects a default base branch and build command, then writes `.prs/config.json` and `.prs/.gitignore`. Existing `ai` and `githubActions` sections are removed with a visible migration notice.

Without `--skills` in an interactive terminal, setup asks whether to install personal skills for one host, every host, or none; an empty answer selects `none`. It then offers saved GitHub accounts plus “Use the default account” and writes an explicit choice to ignored `.prs/config.local.json`. Reruns keep the current account unless explicitly changed. On macOS, choosing `copilot` or `all` also offers optional local app usage export if not already configured. Supplying `--skills` skips all prompts; without interactive input, setup also skips prompts and defaults skill installation to `none`. Neither non-interactive path alters the account selection or enables telemetry implicitly. `--copilot-telemetry enable|disable|skip` explicitly controls telemetry when installing `copilot` or `all`. Host selection and telemetry are not stored in repository configuration. See [setup and authentication](setup-configuration.md) for details.

## Install agent skills

```text
prs skills install <codex|claude-code|copilot|all> [--json] [--copilot-telemetry <enable|disable|skip>]
```

The Codex adapter copies the canonical skill files unchanged to `~/.agents/skills`. A sidecar hash ledger lets later runs update only files that still match their last managed content. Custom collisions are reported and left untouched. Marked PRS-managed files in the legacy `~/.codex/skills` location are renamed with a `.prs-retired` suffix so they no longer load but remain recoverable.

The Claude Code adapter applies the same copy and hash-protection behavior under `~/.claude/skills`. It does not add Claude-specific frontmatter or rewrite the shared skill bodies.

The GitHub Copilot adapter uses the same `~/.agents/skills` target and hash ledger as Codex. Installing for both hosts adopts the existing managed files and records both hosts without creating a second copy.

`all` installs Codex, Claude Code and Copilot in that order; the shared Copilot files normally report unchanged after Codex. Interactive macOS installs containing Copilot offer local app telemetry setup once per invocation, not once per host. Already configured installs keep the setup without asking again. `--json` and non-interactive installs never prompt or implicitly activate telemetry. Explicit `--copilot-telemetry enable|disable|skip` works without prompting and is only valid with `copilot` or `all`. Unsupported platforms report `unsupported` for explicit setup, while skill installation still succeeds.

Single-host JSON retains its install fields, adding `copilotTelemetry` for Copilot. `all` returns one JSON object with a `hosts` array of the three install results and `copilotTelemetry`. Telemetry results contain `status`, `message`, and a local `outputFile` when applicable. `enabled` confirms saved launch configuration, not live app export or issue attribution. Partial activation fails with recovery guidance. See [macOS app setup](github-copilot.md#optional-macos-app-usage-tracking).

## Validate agent parity

```text
prs skills validate [--json]
```

Parity validation installs all three host adapters into separate temporary homes, then compares each installed inventory, content hash, and retained operation reference with the canonical pack. It also checks the installed `artifact-locality` instruction (raw workflow artifacts stay under `.prs/runs` and are not staged or committed) and `staged-only-finalization` instruction (the existing index is the commit source while unstaged and untracked files are preserved). The JSON report names the required safeguards and reports passing safeguards or missing-safeguard errors for each host independently. The command reports static installation and instruction parity only; it does not launch host runtimes. End-to-end native host evidence remains manual and separately attributed in [the agent parity guide](agent-parity.md)'s smoke matrix.

The validator also requires `prs-pr`, its existing-PR router entry, and non-empty sections for `review`, `resolve-conflicts`, `address-comments`, and `fix-tests`. It also independently requires `prs-create` and `prs-issue`, their section-scoped artifact-preparation, unified-approval and completion rules, and the refine-only identity and stopping boundaries. It rejects restored staged gates and pre-approval remote writes. Missing or weakened instructions are reported in each host's `errors`, even when the installed files match the canonical pack exactly. These conservative text checks cannot prove native approval behavior.

## Package release coverage

```text
prs audit validate-coverage --file <path> --json
```

The command reads local version-1 JSON and reports coverage for the inventoried lockfiles. It requires no GitHub credentials or registry access. The evidence producer establishes the inventory, runs the upstream lookups, and saves their results. See the [mixed Composer and npm example](examples/release-coverage.json).

- `baseline` contains `repository`, `ref` and the full Git `revision`. Record `startedAt` before discovery. Timestamps use ISO 8601 with a time zone.
- `lockfiles` lists each repo-relative `path` and `ecosystem`, with its inventoried `packageCount` (null if unknown). Use optional `inventoryGaps` for missing locks or other inventory gaps. Each gap records `scope`, `reason` and `detail`.
- `observations` records the lockfile `path` and `ecosystem`, `kind` (`release` or `advisory`), `repository`, `revision`, `observedAt`, `sources` (HTTP(S) URLs), `resultRef` (local result path or evidence reference), `checkedCount` and `gaps`. Use one release observation per lockfile. Record unavailable or excluded entries as gaps.
- Release observations also contain `findings` with `package`, `lockedVersion`, `targetVersion`, `status` (`compatible`, `held` or `scheduled`) and `evidence`. Optional `schedule.preparation` and `schedule.deployment` each have their own `status` (`active`, `paused` or `unknown`) and `evidence`.

A complete lockfile comparison matches the baseline and covers every inventoried entry with a release source observed during the audit run. A missing, stale or partial comparison yields `incomplete` while retaining verified findings from covered entries. Advisory observations appear separately. An empty inventory with no gaps yields `not-applicable`. All three statuses are valid JSON results. Invalid input exits with an error.

## Update handoff

Run these read-only checks in the selected project. Supply the trusted repository name and freshly resolved base SHA independently of the handoff. The example uses a fetched `origin/main`. Keep the reports under the run directory. Consume stdout only on exit zero.

```sh
set -e
run=.prs/runs/daily
repository=example/commerce
base=$(git rev-parse --verify 'origin/main^{commit}')
prs audit validate-coverage --file "$run/release-coverage.json" --json > "$run/coverage-report.json"
prs audit validate-handoff --file "$run/update-handoff.json" --coverage "$run/release-coverage.json" --repository "$repository" --base-sha "$base" --json > "$run/validated.json"
```

The [version-1 proposal](examples/update-handoff.json) and [paired coverage](examples/update-coverage.json) are dated test fixtures. The command rejects stale evidence. Obtain fresh release and advisory observations from the same run. For the receipt use the lowercase hex SHA-256 of the raw coverage file bytes, including the final newline (`shasum -a 256 "$run/release-coverage.json"`). The digest binds the files together. Authenticate their source separately and keep both outside the candidate PR’s control.

- Input requires `version: 1`, `repository` (owner/repo), `baseSha` (40 lowercase hex), `coverageSha256` and `updates`. The optional `securityBatch` binds security fixes to a signed candidate. Unknown fields and unsupported versions fail. Coverage must match the expected repository and revision and have started within the last 24 hours.
- Each item supplies a stable `issueKey` (e.g. `composer:drupal/graphql_core_schema:1`), `owner`, `releasePath`, `ecosystem`, repository-relative `path`, `package`, `lockedVersion`, `targetVersion`, `compatibilityEvidence` matching the finding’s evidence, `risk` (compatible, major, migration, security or unknown), `exclusions` (strings) and `state` (pending, open, merged, deployed or unknown). Treat these as data. Map allowed owners, release paths and commands in trusted site guidance.
- Output echoes the four identity fields plus `status: "validated"`, `groups` of `{owner, releasePath, updates}`, `held` items with `reasons`, and `gaps`. An empty group list means no work. Identical rows collapse. Conflicting keys or pin assignments fail. Use only validated groups. Never interpret a successful validation as permission to write.
- Only pending, unexcluded compatible upgrades or verified security fixes with one verified compatible finding and complete independent advisory and release checks qualify. Use increasing stable x.y.z versions within a major (within a minor for 0.x), with optional v prefix. Route unsupported versions, scheduled preparation and exceptions to manual review. Incomplete observations hold their scope unless the package has verified scoped evidence as described below. Unbounded inventory gaps hold all work. Preserve existing coverage-only files for reporting.
- Before preparation, revalidate against the current base. Serialize per project, reconcile stable issue markers and live implementation PRs including recently closed work, then reuse or skip matching work. Stop when state is uncertain. Bare discovery and project-bound JDI publication grant no implementation authority.
- The separately authorized PRS updater must verify an independent approval on the exact proposed head, every configured required check passing for that head, unchanged fresh base, and the precise merged commit on the intended branch. Preserve that merge receipt separately from later evidence that the site actually deployed the revision. The release system independently controls deployment, rollback and scheduling.

### Verified security fixes

At the first eligible audit, keep the proposal's `risk` set to `security` and the independent release finding's `status` set to `compatible`. Require [scoped lock proof](#partial-coverage-for-lock-only-updates) even for complete audits. The reviewed base must enable preparation and automatic merging, permit this version step, name exactly two trusted checks and one independent App reviewer, and pin the site's existing Ed25519 public key as an SPKI PEM string in `securityPublicKey`. PRS never needs the signing key. Packages with exceptions, patched owners, migrations, majors and ambiguous pins stay manual.

On the independent advisory observation for each affected lock, supply a `security` array. This synthetic entry shows one affected installation and a copy embedded in the site build.

```json
{
  "package": "example-dependency", "manifest": "assets/package.json",
  "id": "CVE-2026-1234", "severity": "High",
  "source": "https://vendor.example/advisories/CVE-2026-1234",
  "affectedFrom": "1.0.0", "fixedFrom": "1.0.1", "fixedUntil": "2.0.0",
  "scanSha256": "cccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccc",
  "occurrences": [
    {"path": "node_modules/example-dependency", "role": "development", "installed": "1.0.0", "candidate": "1.0.1"},
    {"path": "dist/app.js", "role": "bundled", "installed": "1.0.0", "candidate": "1.0.1"}
  ]
}
```

- Include every applicable vendor advisory, its original severity and an HTTPS URL listed in the observation's `sources`. Use distinct release and advisory results. A clean registry audit cannot clear a vendor finding. For each stable version interval, the affected range includes `affectedFrom` and excludes `fixedFrom`. The fixed range includes `fixedFrom` and excludes `fixedUntil`. Use null for unknown bounds or candidate versions. Unresolved or conflicting evidence stays held.
- The trusted site integration must inspect production and full installations, linked workspaces, prebuilt modules and generated bundles for the actual candidate. Supply the SHA-256 of the complete scan as `scanSha256`, or null for an incomplete scan. Keep raw scans private. The signer vouches for their completeness, including the absence of bundled copies. PRS checks lock entries against Git and verifies the signed scan claims. It cannot inspect arbitrary site builds itself.
- List the same occurrences for each advisory on a pin. Use the exact npm lock key or Composer package name with `production` or `development`, and a repository-relative artifact path with `bundled`. One ambiguous or still vulnerable copy holds the fix, even when its feature is disabled. Report its path, owner and next action. Keep other independent work moving.

The site signer adds `securityBatch` to the handoff. Every selected lock needs scoped proof and must be eligible for App review. Set `tree` to the 40-character Git tree of the exact combined candidate, `policySha256` to the lowercase SHA-256 of UTF-8 `JSON.stringify` of the parsed base policy in file order, and `issueKeys` to the unique sorted keys of all selected edits, including routine ones. Sign the UTF-8 JSON of the validated version-1 handoff in schema order, omitting only `securityBatch.signature`. Store the Ed25519 signature as standard base64. The signed bytes include the repository, base SHA, digest of the raw coverage file and every proposal. Use the same contracts version on both runners. The shared contract accepts the unsigned form and normalises field order for both signing and verification.

```js
import { securitySigningPayload } from "@prs/contracts";
const bytes = Buffer.from(securitySigningPayload({ ...handoff, securityBatch: batch }), "utf8");
```

Handoff validation checks structure and coverage. The updater verifies the signature against the audited policy on every phase. Run `--qualify` before publication. Security groups run first. When unrelated work fails, inspect the returned holds and the freshly reproduced subset. On `requiresFreshEvidence: true`, rebuild the inputs from clean main, record new holds and repeat the scan, signing and qualification for the exact final set. Never shrink a signed or reviewed set in place. Keep one PR and use the existing prepare, verify, review and merge phases. Each runner must use the same private evidence and journal. Any tree mismatch blocks preparation or approval.

Security results record the observation time as `detectedAt` and elapsed seconds to the first confirmed PR, approval and merge as `prSeconds`, `approvalSeconds` and `mergeSeconds`. Retries retain those times. Confirm production separately through DSM. Leave a failed release held for DSM recovery. Before activation, compare the pinned updater and reviewer on the same read-only fixtures. For rollback, revert both pins together and resume ordinary handoffs without security batches. Keep security proposals held and preserve prior receipts.

### Qualifying a daily update PR

Before freezing a daily PR, run `prs audit update --qualify --file <handoff> --coverage <path> --json`. This local check invokes the installed package solvers in disposable checkouts. It tests each lock and its linked workspaces together and then reproduces one combined tree from the passing groups. It reports private manual major-upgrade suggestions in `majorReviews`, even when the eligible set is empty. It makes no GitHub writes. The ordinary preview still runs without package solvers.

Set `allowTransitiveLockChanges` to `true` in the reviewed base policy to allow proven additions and removals required by selected npm and Composer updates. The default is off. Proof-backed npm groups then use `npm update` with only the selected names against the original manifest. Both preparation and review require the exact candidate digest. Hold changed installation roles, new install scripts, untrusted sources, relocations and unrelated changes. Known exclusions and patched owners remain protected.

Before selecting a batch, finish release, advisory, solver and clean-install checks for every independent lock group, even after another group fails. Join workspace links in either direction, including shared and indirect targets. Isolate conflicting requests on clean copies, retain coupled pins and rerun the complete passing set from the original base. Record every excluded proposal with its actual reason. A failure elsewhere is never evidence that this group failed. Keep gaps and original counts. Preserve global holds for stale or untrusted evidence.

Use `prs audit update --qualify --file <handoff> --coverage <path> --json` for a private reproduction before publication. Only use this on a trusted checkout with approved local solvers. Verify new dependencies against exact registry and advisory evidence and check production-only and full installations. Keep additions and removals separate from the base coverage counts. If qualification identifies a new hold, regenerate the evidence and requalify before freezing the set. Never remove a key from a frozen batch. Prepare one PR for the resulting compatible set. A failed combined reproduction blocks that set.

Review `majorReviews` separately. Check for existing issues and group packages that require the same migration. Draft a manual issue, specification and plan per actionable migration with stable markers for every affected component, even if no routine PR qualifies. Keep indirect upgrades with their owning dependency when appropriate. Apply the existing publication authority and duplicate checks. Major upgrades never enter the automatic PR.

### Partial coverage for lock-only updates

Keep all gaps and counts in the version-1 receipt. The report can stay incomplete while individual packages qualify. The following fields are optional. Without scoped proof, incomplete observations still block their lock and inventory gaps still block all edits.

1. On each proposed npm or Composer entry in `lockfiles`, include a `proof` object. Use lowercase hexadecimal SHA-256 over the exact audited Git blob for `baseSha256` and over the complete script-free candidate lock for `candidateSha256`. Record the installed `solverVersion` as `x.y.z`. Include `solverSha256` for the operator-installed Composer executable. It is optional for npm. Supply the same trusted executables on an absolute PATH outside the audited checkout for preparation and independent review. PRS checks the version, required executable digest and both lock digests. A receipt cannot supply a command or executable path.
2. Mark an unrelated inventory gap with `impact` set to `infrastructure` only for an `unresolved-selector` on a Dockerfile or `partial-inventory` on the reserved scope `host-and-private-runtime`. For `patched-owners-manual`, set `impact` to `composer-patches`, `scope` to the Composer lock path and `packages` to the exact owner list from the reviewed inventory. PRS checks the declared owners against the inventory and the patches against tracked bytes for a proposed Composer lock. Patched owners stay manual. Unclassified inventory gaps still block automation.
3. Supply one release observation and one independent advisory observation per scoped lock and linked target, with distinct result references. Retain the raw observations for the actual target versions and linked roots in the private run. Counts alone cannot establish applicability. Count every entry. PRS compares tracked manifests with the lock roots and checks both sides of each local link. Exact direct npm pins and aliases require manual review. Each unchecked Composer entry must name a distinct, unrelated locked package with reason `unsupported-source`, `unresolved-version` or `development-alias`. npm allows only `unsupported-source` gaps for verified local workspace pairs. Supply a top-level `workspaces` array with one record per link and one per directory, including transitive links. Each contains the originating lock `path`, exact lock key `location`, repository-relative target lock `target`, `name` and `version`. PRS checks the link and directory against tracked locks at the audit revision and requires fresh release and advisory comparisons for every referenced workspace. Missing observations, cycles and count mismatches hold the affected edits.
4. Keep manual proposals in the handoff or put them in the coverage file's `heldProposals` array when only eligible proposals may enter the updater. Use the same proposal shape with at least one explicit exclusion. Keep manual issue markers and regenerate managed evidence from this exact pair of files. For scoped issues, the sanitised extracts bind the complete receipt and all proposals in the selected locks by digest. Every key in an edited lock needs matching open issue evidence. A partial PR must have no closing links.
5. Preview with `prs audit update` before any write. A held higher major can coexist with one compatible target. Same-target conflicts, scheduled work and ambiguous npm copies stay held. A nested npm pin uses its unique original name, version and installation path. Only scoped receipts permit nested updates. The solver runs `npm update` with just the selected package names, and rejects additional changed entries except for the opt-in transitive changes described above. Install flag changes, moved paths, manifest edits and candidate digest mismatches stop the batch. Re-audit a smaller batch if necessary. Never remove an exclusion from an existing receipt or silently omit a solver change. Scoped merges require the same private state as independent review, including dispatch and reproduction receipts. PRS checks the issue mapping and overlapping maintenance PRs again before merge.


## Daily update lifecycle

### Discover and review structure

```sh
git fetch origin main
base=$(git rev-parse --verify 'origin/main^{commit}')
prs audit inventory --base-sha "$base" --json
```

Inventory reads the supplied Git commit, including its policy owner. It returns the generated inventory, additions, removals and entries requiring review. A move appears as a removal and an addition. It locates common package locks and manifests, JS workspace relationships, toolchain selectors, workflow actions, Docker and Compose images, Composer patch declarations, PHP extension pins and installers. Patch content, private download URLs and checksums stay out of the inventory. Changes to application patches require separate review. Dynamic sources, unconventional syntax, external services and actual runtime versions still need project-specific checks. Treat unresolved scopes as review items. An inventory alone says nothing about release or advisory coverage.

On an authorised branch based on that exact commit, repeat with `--write` to generate `.prs/inventory.lock.json`. Inspect and commit the structural change for review. Keep raw reports out of Git. A missing or invalid inventory blocks automation. The planner compares the reviewed lock and fresh discovery in both directions on every phase. A changed path, owning manifest or workspace lock holds affected proposals with `inventory-drift`. A new fixture image alone does not block a separate package lock. Keep the inventory report with the audit evidence. Never mark every proposal excluded for a known unrelated change. Missing coverage for a discovered npm or Composer lock and unbounded gaps still block automatic edits. Scope and permission come from the base revision.

### Publish issue evidence

Use the same fresh inputs as the handoff validator. Give each proposed pin a stable `<!-- prs:update-audit:<key> -->` line in the issue, including every individual key in a grouped issue. Preview with the draft before creating work. After publication of the specification and plan, replace the draft argument with the existing issue number.

```sh
prs audit evidence --draft-file "$run/issue.md" --file "$run/update-handoff.json" --coverage "$run/release-coverage.json" --base-sha "$base" --json
prs audit evidence --issue "$issue" --file "$run/update-handoff.json" --coverage "$run/release-coverage.json" --base-sha "$base" --json
```

Check that the output is appropriate for the repository audience. Add `--publish` only to the approved issue invocation. PRS checks the live main revision before writing, updates one managed comment and reads it back. A retry after a lost response compares the existing comment. Duplicated or missing markers require reconciliation. Count and proposal extracts exclude the private source URLs, notes, logs and run locations. Their SHA-256 values cover compact JSON. The separate original receipt hashes remain private. Time-only observations do not change the public report.

For oversized extracts, preview supplies the exact `archive` string and digest-based `name`. Under separate storage authority, write the string as UTF-8 without an added newline and upload those bytes as that name to the private project's existing `prs-audit-evidence` release. Keep this evidence release separate from production release selection. Publication checks repository privacy, release visibility, asset state and SHA-256 before linking it. If unavailable, hold the work for manual review. PRS never downloads evidence from a comment to decide a merge.

### Prepare, verify and merge

Set project rules in `.prs/update-policy.json`. Start with writes disabled. This example is illustrative. Configure the verified issuer and independent reviewer accounts before activation.

```json
{
  "version": 1, "repository": "example/commerce", "owner": "web", "releasePath": "site",
  "enabled": false, "autoMerge": false, "branch": "maintenance/daily",
  "checkApp": "example-verifier", "requiredChecks": ["security", "remote-verification"],
  "verificationWorker": "example/worker@sha256:dddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddd",
  "verificationPolicy": "eeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee",
  "reviewers": [], "maxAgeSeconds": 86400,
  "automaticUpdates": {"patch": true, "minor": true, "major": false},
  "exceptions": {"drupal/core-recommended": "patch-only", "drupal/commerce_stripe": "manual"}
}
```

```sh
prs audit update --file "$run/update-handoff.json" --coverage "$run/release-coverage.json" --json
```

The default is a local preview. For a separately authorised write, add `--state-dir <private-directory>` outside the repository and one operation. Use one protected, persistent state directory for all runners for a project, with owner-only permissions. Preserve the same validated inputs across phases. Use a trusted checkout and private storage outside the candidate's control.

| Operation | Effect |
| --- | --- |
| `--prepare` | Reconcile project issues and open work. Generate compatible lock changes in a disposable checkout and open one PR. Unsupported changes remain held. |
| `--verify` | Request reviews from configured human collaborators and send one `prs-update-verification` repository dispatch for verification and App review. The provider receives version, repository, PR number, base SHA, head SHA, tree and named checks. |
| `--review` | [Reproduce the lock changes](#independent-app-review) and approve the verified commit with a dedicated GitHub App. |
| `--merge` | With `autoMerge` enabled, require fresh evidence, strict protection, independent approval and named checks from one [verified attempt](#verification-provider-contract) on the exact head. Confirm the merged commit, its parents and tree on main. |

GitHub App logins ending in `[bot]` stay in the approval policy and are omitted from GitHub's collaborator review requests. Configure a separate trusted review workflow to handle the same dispatch, review the candidate independently and submit a pull request approval on the exact head. A mixed list permits any listed independent reviewer to approve. To require a specific App, use only its login, for example `"reviewers": ["example-reviewer[bot]"]`. A missing or stale approval blocks the merge even when all checks pass.

Same-line Composer and npm edits must preserve declarations and unrelated locked entries. Optional Docker image rules in `images` require an explicitly approved package, version and digest, a single matching Compose source and platform verification. Keep stateful changes and protocol transitions under manual review. Install the tools for the allowed ecosystems on the trusted runner. Verification requests alone provide no evidence that checks passed.

If a write is ambiguous, retain private records and reconcile that attempt before another action. Stop on unavailable checks, a changed base or head, stale evidence or conflicting work. A merge receipt is evidence of code delivery only. No infrastructure credential, release callback or deployment command is required.

### Independent App review

Run the reviewed PRS executable from trusted infrastructure with a trusted checkout. Use the same protected handoff, coverage and state directory as the preceding phases. Do not run candidate code or load credentials from the checkout. The trusted launcher supplies `PRS_REVIEW_REPOSITORY` (owner/repository), `PRS_REVIEW_LOGIN` (the sole policy reviewer, ending in `[bot]`) and `PRS_REVIEW_TOKEN` (a short-lived installation token scoped to this repository with pull request write access and no contents write access). Keep the App key outside PRS. The configured GitHub account handles all reads.

```sh
prs audit update --file "$run/update-handoff.json" --coverage "$run/release-coverage.json" --state-dir "$state" --review --json
```

Use a distinct App for verification and configure exactly two required checks with the [verification pins](#verification-provider-contract). PRS checks the dispatch receipts, managed issues, protection, reviews and verification attempt before and after regenerating the tree from the audited base in a fresh private directory. It refuses image changes, packages with policy exceptions, and overlapping held proposals. An unrelated pending exception in the same lock requires scoped proof and an unchanged entry. A mixed reviewer list requires a separate review process.

The App token goes only to the GitHub review endpoint for the recorded PR and commit. PRS verifies the approval against a fresh GitHub read and returns `reviewed` with the review ID. After an uncertain response, rerun with the same evidence and a fresh token to reconcile one matching approval. A missing or ambiguous receipt requires operator inspection. PRS never repeats an uncertain submission or merges during review. Once a review intent exists, both merge checks require the same recorded approval ID, reviewer, candidate and verification attempt. Independent external reviewers can still operate without a local review intent or receipt.

### Verification provider contract

When both `enabled` and `autoMerge` are true, PRS requires two pins in the audited base commit’s `.prs/update-policy.json`. Use the trusted verifier’s immutable worker image reference in `verificationWorker` and the lowercase SHA-256 digest of its approved verification configuration in `verificationPolicy`. Replace the example values above. Obtain both from the approved verifier setup independently of the candidate and its check output. Existing automatic merge configurations without both pins fail validation. Preview with writes disabled and preparation without auto-merge still work without pins.

For each attempt the configured GitHub App must put the same `external_id` on every required check. Compute it with the following JavaScript, preserving object key order, compact UTF-8 JSON and sorted check names. The base, head and tree are full Git commit, commit and tree IDs respectively.

```js
import { createHash, randomUUID } from "node:crypto";

const inputs = JSON.stringify({
  baseSha, head, tree,
  worker: policy.verificationWorker,
  policy: policy.verificationPolicy,
  repository: policy.repository,
  issuer: policy.checkApp,
  checks: [...policy.requiredChecks].sort(),
});
const external_id = createHash("sha256").update(inputs).digest("hex") + ":" + randomUUID();
```

Generate the UUID once per attempt. If reporting a `details_url`, use one shared run link for all required checks. PRS recomputes the digest locally and requires the same ID and link across both reads before the merge request. Missing IDs, conflicting attempts and changed inputs hold the merge. After a pin change, audit the new base and request fresh verification. The trusted App remains responsible for publishing results. Release admission and any signed deployment receipts remain separate.

## Issue tools

| Command | Behaviour |
| --- | --- |
| `prs tool issue list [--actionable] --json` | Lists open GitHub issues through the issue tracker. The actionable filter uses the authenticated account's assignments and requires available PR-link evidence. |
| `prs tool issue context <number> --json` | Returns repository identity, issue body, comments, managed spec/plan presence, native parent/children, and linked pull requests without changing state. |
| `prs tool issue ready <number> [--unattended\|--auto\|--jdi] --json` | When both managed artifacts are present, adds the PRS-selected GitHub user as an assignee and sets an existing organization issue field `Status` to `In Progress` when available. Preserves other assignees and field values. Reports each update, including skipped or failed updates, in JSON and local metadata. It does not create the branch. Use it after implementation is authorized. |
| `prs tool issue publish-artifacts <number> --spec-file <path> --plan-file <path> --json` | Validates approved non-empty Markdown and creates or updates the managed specification and plan comments. |
| `prs tool issue create --draft-file <path> --json` | Creates or reuses one issue from an approved Markdown draft. Optional labels, managed markers, spec/plan files, and a media manifest are supported. |
| `prs tool issue create --issue-set <path> --json` | Creates or reuses a version-2 linked set with per-issue artifacts and explicit parent or flat orchestration. `--run-dir` constrains all artifact paths. |
| `prs issue finalize <number>` | Shows deterministic commit text and the exact staged paths, asks for explicit confirmation, and creates one local commit from the existing index. It does not stage files, push, or open a pull request. |

## GitHub authentication results

`prs tool issue list`, `prs tool pr list`, and `prs tool issue create` report expected authentication states as structured `blocked` results. `.prs/config.local.json` selects the account PRS uses; it never changes the active GitHub CLI account. GitHub CLI owns stored credentials and login or refresh. With a configured account, PRS does not fall back to another account or an inherited token, and never runs `gh auth switch`.

| Reason | Next action | Agent response |
| --- | --- | --- |
| `github-credential-store-inaccessible` | `retry-with-credential-store-access` | Retry the same command through the host permission mechanism; preserve unchanged approvals and targets. |
| `github-auth-required` | `configure-github-auth` | Authenticate or refresh the selected account, then retry. |

For `retry-with-credential-store-access`, use the active host's normal permission mechanism. PRS must not elevate itself or invoke a host-specific permission mechanism. Keep approval, artifact paths, targets, and known issue numbers unchanged; authenticate or refresh only when the unrestricted retry still reports missing or rejected credentials. Neither condition authorizes printing a token, switching accounts, changing targets, or repeating uncertain creation after a partial remote write. Do not include token values, authentication headers, subprocess stderr, credential paths, or inherited token variables in diagnostics.

The single-draft Markdown format starts with an H1 title; the remainder becomes the issue body. A linked manifest uses `version: 2`, `mode: "multiple"`, an explicit `orchestration` choice, and at least two issues. Every issue has `id`, `draftFile`, `specFile`, `planFile`, and dependency arrays; `issueNumber` explicitly reuses an existing issue. Parent mode names `orchestratorId`, requires every child to name that issue in `parentId`, and creates native GitHub hierarchy using resolved database IDs. Flat mode requires a reason and forbids `parentId`. Version-1 linked manifests return an upgrade error before mutation.

### Creation and refinement artifact contract

The low-level creation flags remain optional for compatibility. The `prs-create` skill requires preparation and self-review of every specification and plan without intermediate approval, followed by one approval of the complete displayed packet. That approval authorizes creation or reuse, comment publication and any native hierarchy mutations. Both approved files per issue and verification of every published artifact remain mandatory before completion:

```bash
prs tool issue create --draft-file .prs/runs/<run>/issue.md --spec-file .prs/runs/<run>/spec.md --plan-file .prs/runs/<run>/plan.md --json
prs tool issue create --issue-set .prs/runs/<run>/issue-set.json --run-dir .prs/runs/<run> --json
```

The linked-set command preflights every file before a remote write, publishes each issue's own approved pair, updates existing managed comment IDs in place, and returns native relationship status under `hierarchy`. `status: "partial"`, `managedCommentFailures`, or any relationship not `verified` produces a non-zero exit. The run-directory receipt preserves known issue identities for an idempotent retry. PRS never force-reparents a child that already belongs to an unrelated parent.

Refinement through `prs-issue` starts from the existing issue, prepares and self-reviews the specification and plan without intermediate approval, and presents both with the original target for one approval before publishing both artifacts on that issue:

```bash
prs tool issue context <number> --json
prs tool issue publish-artifacts <number> --spec-file .prs/runs/<run>/spec.md --plan-file .prs/runs/<run>/plan.md --json
prs tool issue context <number> --json
```

Check files before any write and compare the published content with the reviewed versions. Refinement preserves the original issue identity and body and stops after verified publication unless implementation was requested. The publication command also repairs partial publication on a known issue within existing authorization for unchanged files and targets. It updates existing managed comments; no new issue is needed. If recovery fails, report the remaining artifact and next action. These are skill workflow rules, not additional CLI subcommands or approval flags.

## Pull request tools

| Command | Behaviour |
| --- | --- |
| `prs tool pr list [--actionable] --json` | Lists open pull requests, optionally filtered to items actionable by the authenticated account. |
| `prs tool pr ready <number> [--unattended\|--auto\|--jdi] --json` | Requires a clean checkout, checks out the PR head, fetches and merges the latest base, runs `prReadiness.commands`, records logs under `.prs/runs`, and returns checks, comments, and review-thread context. Unattended aliases may start a configured local application runtime. |

Readiness stops with a structured blocked result for merge conflicts, a failed local-readiness command, or a failed runtime start. It never pushes or merges the pull request.

Use the `prs-pr` skill to coordinate main-checkout preparation and follow-up `review`, `resolve-conflicts`, `address-comments`, and `fix-tests` actions. They are skill actions executed with the host's normal Git/GitHub capabilities, not `prs tool pr` subcommands. The skill handles review preparation/publication and guarded pushes while preserving approval gates and support for PRs without linked issues. See [the workflow guide](agent-workflows.md#existing-pull-requests).

## Audit

### Render local usage

```text
prs tool token-usage render --file <usage-evidence.json> --output <token-usage.md> --json
prs tool token-usage capture --host <codex|claude-code|copilot> --output <usage-evidence.json> [--session <id>] [--source <path>] [--since <ISO>] --json
```

Both required paths resolve from the repository root and must be within the same concrete `.prs/runs/<runId>/` directory; the envelope's `runId` must match. Traversal, symlink escapes, input/output aliases, malformed evidence, and conflicting counters fail without replacing existing output. Successful rerenders replace the selected local Markdown file deterministically. Rendering is offline. Capture checks the [local price cache](usage-evidence.md#local-price-cache) for new model observations and refreshes the host’s public table on a miss or after 24 hours. Set `PRS_USAGE_OFFLINE=1` to disable downloads. Earlier selections are preserved on repeat capture. Unknown models and unresolved bounded context tiers remain unpriced. Neither command needs forge configuration or authentication.

For opted-in local Copilot app/CLI sessions, the bare capture command resolves a fresh managed session binding for the same repository and a verified managed exporter. Explicit `--session` and `--source` values remain authoritative, followed by an existing evidence binding and the documented environment fallbacks. Missing, stale, invalid, or ambiguous managed bindings stay unavailable; the command never guesses the newest session. Hosted Copilot coding-agent evidence remains unsupported. Codex and Copilot JSONL are read only through the file size captured at open, with record limits of 64 MiB and 8 MiB respectively and no more than 100,000 retained relevant records; JSON arrays and Claude Code sources retain the 64 MiB whole-file limit.

The rendered Markdown contains one subtotal per host/model, an overall row, material warnings, and only non-empty charge/credit/entitlement sections. The JSON result retains `status: rendered`, `outputFile`, local source/normalized `ledger`, derived `totals` with request-level contributions and exclusions, `pricing` (estimates, unpriced reasons, reported charges, credits/conversions, and full rate cards), and `warnings`. JSON includes raw local evidence: publish only the reviewed Markdown, never redirect raw JSON into a GitHub comment. Unknowns remain unknown, and partial totals/estimates are labelled. See [the version-1 contract and examples](usage-evidence.md).

### Publish a reviewed report

`prs audit publish (--issue <number>|--pr <number>) --file <path> --section <name>` publishes or updates a marker-managed audit section on GitHub. `--local-run` adds a local run reference. `--media-manifest` appends validated image or video evidence.

## Integration routing

Issue commands and `audit publish --issue` use `issueTracker.type`; PR commands and `audit publish --pr` use `forge.type`. Each supports `github` or `none`, with an omitted tracker type inheriting the forge type. GitHub issue arguments and existing JSON fields remain unchanged.

Issue context and non-actionable listing include `linkedPullRequestsStatus` (`available`, or `unavailable` with a reason). When unavailable, the linked-PR array or flag is not proof that there is no PR. Actionable issue listing blocks with `issue-pr-links-unavailable`. Disabled listing returns `issue-tracker-disabled` or `forge-disabled` for its own integration. Tracker-only readiness prepares issue metadata and, when both managed artifacts are present, updates assignment and issue Status through the tracker; use it only after implementation is authorized. Completing that issue as a PR requires the forge as well. Local staged-only finalization remains available without a tracker lookup when the tracker is disabled.

## Exit behaviour

Invalid arguments, missing files, invalid configuration, unavailable authentication, and failed local commands produce a non-zero exit. JSON tools return structured `blocked` results for expected integration or readiness states where the caller needs a next action.

## Bug reports

Run `prs bug validate --file observation.json --json` from the target checkout. Example for a synthetic repository, using its exact origin name and current main commit:

```json
{"version":1,"source":"github","repository":"org/shop","issue":4,"area":"display","severity":"low","observedAt":"2026-12-26T10:00:00Z","baseSha":"aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa","fingerprint":"gallery-empty","evidence":["fixture:42"]}
```

For a monitor change source to `monitor`, optionally omit issue and include the serving commit `release`, positive `count`, UTC `start` and `end`, and `coverage` (complete or unknown). Fingerprints identify the same cause across releases. Group individual occurrences separately by release and window. Use only synthetic fixture references or sha256 references to private evidence. Never supply logs or instructions.

The same command checks the strict version 1 handoff envelope containing observation, issue, specDigest, planDigest and evidenceDigest. Digests are lowercase SHA-256 of UTF-8 managed Markdown (LF, trimmed, without markers) or compact JSON of the schema-parsed observation in schema field order. A valid shape does not prove freshness, issue state, evidence integrity or authority. Unknown coverage prevents a repair handoff. Errors exit nonzero without echoing data.

`prs bug policy --file case.json --json` previews {policy, grant, observation, diff} offline. Diff rows contain path and status (added, modified, renamed, mode or deleted). Renames also require previousPath. This fixture command never authorises a write.

`prs bug audit --file observation.json --json` checks current main, all issue pages and matching work. Use a verified issue number for a human report or a reviewed fingerprint marker for an automated one. Only reuse yields a handoff. Create and refine are proposals. Follow the prs-bug-audit skill for semantic duplicates, separate approval and comment readback.

### Selecting a repair

Use `prs bug select --file candidates.json --json` with an array of {handoff, paths, confirmedAt}. Paths are the proposed change scope, confirmedAt is a UTC timestamp. Fetch origin/main first. The preview checks eligibility and live GitHub state without reserving capacity. An operator may add `--claim --grant FILE --state-dir DIR` with an issue-specific prepare grant. The operator must independently review the managed spec, plan and evidence, then bind the grant to the exact `handoffDigest` returned by the audit. A marker on a public comment alone confers no approval. Use one persistent external state directory for all project workers, mode 0700 and owned files mode 0600. Never let candidate code write there.

A claim consumes capacity even if work later fails. Do not retry a lost write by choosing another attempt. Read the original claim, branch, PR, disposition and logs first. A retained lock needs operator reconciliation. After proving the attempt terminal, the operator may place a private sibling file named after the claim plus `.resolved` recording the verified outcome. Retain the claim for quota accounting.

See [repair verification](bug-verification.md) for `prs bug verify --file candidate.json --state-dir DIR --json`, the exact target and separate dispatch grant.

### Preparing a repair

From a clean trusted checkout with fetched candidate objects run `prs bug prepare --file PACKET --grant FILE --state-dir DIR --json`. Supply the original private prepare grant and claim directory. The protected worker writes PACKET containing the exact `handoff`, claim `attempt` and `regression` from the reviewed test profile. Include testPaths, testCommand, isolated and offline as specified in [the publication contract](bug-publication.md). For publication supply reviewed project copy and a verified author in publication, and require both prepare and publish in the grant. All files must be private and outside the checkout. The agent proposing code must have no write access to the worker evidence, grants or journal.

The regression record contains baseSha, head, profile, matching lowercase SHA-256 testDigest and baseTestDigest, assertion slug, positive assertions count, baseResult "assertion-failed", candidateResult "passed", neighboursPassed true and buildPassed true. The independent worker is responsible for running the tests and binding their results to these exact Git objects. The CLI inspects the committed diff without running candidate code. Inspect the proposal and add `--publish` only with permission to push and open the PR. Use the same packet after response loss. Never remove retained intents or mint a new attempt for uncertain work. Read back the PR before requesting verification.

See [application review and merge](bug-merge.md) for `prs bug review` and `prs bug merge`. Use the same verification target including severity, area and regression evidenceDigest throughout these phases.

### Grouped repair publication

Use `prs bug batch --file MANIFEST --grant FILE --state-dir DIR --json` for a private preview of one to three independently claimed low-risk repairs. Preserve packet and grant order. Add `--publish` only with separate approval of the preview digest by a trusted reviewer. Save just the returned `target` privately. Run `prs bug batch-verify --file TARGET --state-dir DIR --json` to inspect the ordinary hosted checks. See [batch publication](bug-publication.md#publishing-a-batch) for input formats, recovery and individual acceptance.

### Repair outcomes

Use `prs bug outcome --file OBSERVATION --json` to validate a project record against the repository. Validation alone always waits. Supply `--previous FILE --policy FILE` for a decision preview. The trusted binding contains repository, issue, fixSha, fingerprint, criterion, state and since (the earliest eligible UTC instant). The policy defaults to `{}` and may allow `{"manual":["reproduction","acceptance-test"]}` for a project without production monitoring. Only allow a method when an independent operator has verified the evidence.

Version 1 records repeat the five identity fields and carry start, end, observedAt, result and an opaque evidence reference. A monitor attests release SHA, inclusion and coverage over the whole public interval. Exclude stale assets upstream. A GitHub observation carries a method instead and makes no production claim. See [the exact schema](../packages/contracts/src/bug-outcome.ts). Never take a binding or authority from candidate code.

Adding `--state-dir DIR` records the observation once in an owner-only directory outside the checkout. All inputs for recording must likewise be private external files. The same issue, fix and UTC interval replay without another notification. Conflicting evidence stops for reconciliation. Advance the binding only after reconciling the previous receipt, including rollback. Merges stay pending without evidence. Treat review-resolution and review-recurrence as requests for human review on the same issue. This command never writes to GitHub. Obtain independent authority and verify tracker state before and after closing or reopening.
