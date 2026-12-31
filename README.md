# prs

`prs` is a small, deterministic toolkit that lets an active coding agent coordinate work through GitHub issues and pull requests.

The agent does the reasoning and implementation. `prs` provides the repeatable local operations around it: loading issue context, publishing approved artifacts, preparing a branch, validating a pull request, and publishing an audit trail.

The repository does not execute a model, require an AI-provider API key, or distribute GitHub Actions. Codex, Claude Code, and GitHub Copilot can all call the same local JSON tools. Issue tracking and repository collaboration use separate integrations. GitHub is currently supported for both: the issue tracker owns issues, hierarchy and issue artifacts; the forge owns pull requests, reviews and checks.

Sites with a trusted v1 verifier can [request checks for ready pull requests](docs/ordinary-pr-verification.md) independently of the update audit. The site workflow runs `node packages/cli/scripts/verify-pr/run.mjs` from a pinned PRS revision with a scoped job token and site verifier pins.

## Install

Prerequisites:

- Node.js 24 LTS (CI uses 24.24.0)
- pnpm 10.34.10
- Git
- GitHub CLI (`gh`), authenticated for GitHub-backed commands; local setup and workflows with both integrations disabled can run without it

From this repository:

```bash
pnpm install
pnpm build
cd packages/cli
pnpm link
```

In a target repository:

```bash
prs setup --skills all
```

Setup writes `.prs/config.json` and `.prs/.gitignore`, then installs the canonical skills for the selected host or all hosts. Run `prs setup` in a terminal without `--skills` to choose personal skills and a GitHub account. An empty skills answer skips installation. Setup lists saved GitHub accounts plus “Use the default account”, writes an explicit account choice to ignored `.prs/config.local.json`, and preserves an existing choice unless you change it. Supplying `--skills`, or running without interactive input, skips account selection and preserves local settings. If an older configuration contains `ai` or `githubActions`, setup preserves supported settings, removes those retired sections, and prints a migration notice.

## Agent skills

The canonical, host-neutral skill pack lives under `skills/` and is indexed by `skills/manifest.json`:

- `prs` routes requests to the appropriate workflow;
- `prs-create` drafts and creates approved issues or issue sets;
- `prs-issue` carries one issue from context through implementation and validation;
- `prs-finish` verifies completed work and prepares its pull request and audit trail;
- `prs-pr` prepares an existing PR in the main checkout and handles requested review, conflicts, comment fixes and failing-test repairs;
- `prs-orchestrate` coordinates a dependency-aware issue set as separate pull requests;
- `prs-update-audit` prepares a verified dependency, toolchain, CI and runtime update backlog.

These are the shared workflow bodies for Codex, Claude Code, and GitHub Copilot. Host installers place them in supported personal directories without rewriting their instructions.

For Codex, `prs skills install codex` installs the pack under `~/.agents/skills`. Re-running it safely updates unchanged PRS-managed copies, preserves customized or colliding files, and moves marked legacy copies under `~/.codex/skills` (including colon-named aliases such as `prs:pr`) to recoverable `.prs-retired` files. See [the Codex guide](docs/codex.md).

For Claude Code, `prs skills install claude-code` installs the same files under `~/.claude/skills`. See [the Claude Code guide](docs/claude-code.md).

For GitHub Copilot, `prs skills install copilot` shares the Codex installation under `~/.agents/skills` without duplicating managed files. See [the Copilot guide](docs/github-copilot.md).

`prs skills install all` installs for all three hosts, just like `prs setup --skills all`. On macOS, interactive `prs skills install copilot` / `all`, and interactive `prs setup` when you choose `copilot` / `all`, offer local usage tracking for the Copilot app once it is not already configured. Accepting adds user login settings for a private local export plus a private `preToolUse` hook that records only a short-lived repository/session binding; content capture remains disabled. Fully quit and reopen Copilot from the Dock normally. This also affects Copilot CLI and other subsequently launched processes that honor those environment variables and personal hooks. Skill installation alone does not enable telemetry. Scripted/JSON installs and setup with explicit `--skills` never prompt: opt in with `--copilot-telemetry enable`, leave settings alone with `skip`, or remove PRS's configuration with `disable`. See [setup details and limitations](docs/github-copilot.md#optional-macos-app-usage-tracking).

Copilot telemetry setup treats empty macOS launch-environment values as unset; conflicting nonempty settings are preserved and stop setup.

`prs skills validate --json` installs each host pack in an isolated temporary home and checks its inventory, hashes, retained operation references, and the named `artifact-locality` and `staged-only-finalization` instructions. It also requires the `prs-pr` skill, its router entry and non-empty sections for all four PR actions, even if every host installs the same incomplete pack. It independently checks create and refine artifact preparation, unified approval and completion instructions, including refinement on the original issue and its stopping boundary, and rejects contradictory staged approval gates or pre-approval remote writes. It also checks the JDI completion-audit authorization and the update-audit route, interactive approval and project-bound JDI handoff, plus the release coverage requirements for each installed pack. These are static checks: they do not launch a native host runtime. Native behavioral evidence is a separate manual smoke matrix with one independently attributed row for each host; see [the agent parity guide](docs/agent-parity.md).

All generated workflow artifacts use `.prs/runs/<task-specific-run>/` as their only repository-local root. Use a run directory returned by `prs` when available; otherwise create a task-specific directory beneath `.prs/runs`. This covers issue drafts, linked-set manifests, specifications, plans, working notes, and completion evidence. These raw files remain local: never stage or commit them, and never create an alternative scratch root such as `.prs-work`.

Completed agent workflows keep small run records and clean their confirmed disposable payloads under existing task- or project-scoped cleanup authorization. Temporary copied checkouts, dependencies and build outputs belong under the run's `scratch/`, with their exact ownership recorded. `prs-finish` defines the cleanup checks, and PR follow-up/orchestration workflows use the same contract. A clean, published, inactive worktree can be removed without retaining a duplicate recovery tree; source changes, unpublished commits, unknown ignored files, canonical runtimes and application data are protected. A user-authorized personal policy at `~/.agents/prs-cleanup-policy.md` can record standing cleanup permission; agents must not create or broaden it without user authorization. Missing authorization requires one explicit approval of the cleanup scope. This is an agent completion step, not a background sweeper or a new CLI pruning command.

## Project update audits

In a PRS-configured checkout, invoke the `prs-update-audit` skill in Codex, Claude Code or GitHub Copilot. The agent checks tracked pins and documented runtime inventory, runs fresh release comparisons for all tracked lockfiles, and verifies advisories independently. It validates release evidence with `prs audit validate-coverage --file <path> --json`, reports incomplete scopes alongside verified findings, and compares candidates against existing issues, PRs and scheduled work. It prioritizes confirmed security fixes and shows a single approval packet for any proposed GitHub changes.

Invoke the skill as `prs-update-audit --jdi` to authorize publication of the verified backlog for the selected project. A host schedule can run it daily when you explicitly authorize the same invocation for a named project and bind the schedule to that checkout. An identical rerun compares live issues, comments and labels and skips matching writes. The audit keeps evidence and retry receipts under `.prs/runs` and reports gaps alongside its results.

A [scoped lock proof](docs/cli-reference.md#partial-coverage-for-lock-only-updates) lets verified npm and Composer updates proceed alongside unrelated audit gaps. Keep all exceptions visible. Preparation and independent review must use matching operator-installed tools and reproduce the audited lock bytes. Preview with `prs audit update` to see eligible and held packages before any write.

After upgrading PRS, run `pnpm build` in the PRS source checkout and refresh your host with `prs skills install codex` (or `claude-code` or `copilot`). Run `prs skills validate --json` before enabling a consumer. Local `prs audit validate-handoff` checks the [daily update handoff](docs/cli-reference.md#update-handoff) against its coverage file and independently supplied repository and base SHA. PRS handles the [daily update lifecycle](docs/cli-reference.md#daily-update-lifecycle) through verified merge. Separate authorisations control publication, coding, verification requests and merging. No PRS command in this workflow schedules or dispatches a deployment.

| Record | Maintainer | Purpose |
| --- | --- | --- |
| `.prs/inventory.lock.json` | PRS, reviewed in Git | Where dependency declarations and pins live |
| `.prs/update-policy.json` | Repository maintainers | Which changes, checks, verification pins and reviewers are permitted |
| `.prs/runs/<run>/` | Audit host | Raw, private evidence for the exact revision |
| Managed issue evidence | PRS | Human-readable findings and sanitised coverage and proposal extracts alongside the specification and plan |

`prs audit inventory` also looks under `scripts/` for literal SHA-256 image pins in shell assignments, embedded `image:` lines and top-level JavaScript variable declarations. In GitHub workflows and composite actions it checks literal shell assignments, including Bash array entries, inside step `run` blocks. Invalid Actions YAML containing a full digest is flagged for review. It reads the selected commit without running scripts. A file gets one entry per image repository, even when it retains multiple historical digests. Tag and digest changes alone leave the lock unchanged. Check the source for the active version. Computed references need separate review.

`prs audit update` reconciles the reviewed inventory with fresh discovery at the audited commit. It holds edits tied to changed files, manifests or workspace locks while unrelated verified updates can proceed. Review additions and removals in the inventory report. The updater never writes the tracked inventory or clears a previous hold. Missing inventory or unbounded evidence gaps still block automation.

Before enabling automatic merges, pin the trusted worker image and verification policy in the reviewed base commit. The [verification provider contract](docs/cli-reference.md#verification-provider-contract) requires one attempt ID across all required checks and both merge eligibility reads. Disabled policies and preparation-only projects can omit these pins.

Before freezing a daily PR, run `prs audit update --qualify --file <handoff> --coverage <path> --json`. This local check invokes the installed package solvers in disposable checkouts. It tests each lock and its linked workspaces together and then reproduces one combined tree from the passing groups. It reports private manual major-upgrade suggestions in `majorReviews`, even when the eligible set is empty. It makes no GitHub writes. The ordinary preview still runs without package solvers.

At the first audit with a [verified security fix](docs/cli-reference.md#verified-security-fixes), PRS prioritises its connected npm or Composer locks. Keep `risk: "security"` and the upstream severity. The reviewed base must already allow preparation, automatic merging, the patch or minor, two trusted checks and a dedicated review App. Pin the site's existing Ed25519 public key as `securityPublicKey` for signed candidate scans. Missing proof, manual exceptions and unresolved bundled copies stay held. Routine updates can continue independently.

Use one PR when the full batch reproduces. If routine work fails, `--qualify` can reproduce the security groups again from the base. When it returns `requiresFreshEvidence: true`, regenerate and sign the exact passing batch and rerun qualification before preparing it. The updater and App must reproduce the signed tree. Roll back both executable pins together and omit the security batch to restore manual security holds. A merge records `deployed: false`. DSM retains release timing, rehearsal and recovery.

Set `allowTransitiveLockChanges` to `true` in the reviewed base policy to allow proven additions and removals required by selected npm and Composer updates. The default is off. Proof-backed npm groups then use `npm update` with only the selected names against the original manifest. Both preparation and review require the exact candidate digest. Hold changed installation roles, new install scripts, untrusted sources, relocations and unrelated changes. Known exclusions and patched owners remain protected.

For the default top-level npm flow, PRS restores the original manifest and lockfile root after selecting versions, then runs a script-free lockfile-only install and a dry-run clean install. Preparation and independent review both reject changes to install flags, including a development dependency becoming a production dependency.

For independent GitHub App review, put the App login (for example, `example-reviewer[bot]`) in `reviewers` and connect its review workflow to the existing `prs-update-verification` dispatch. `prs audit update --verify` requests human reviewers directly. To require the App's approval, list only that App. The dispatch alone never authorises a merge.

A trusted runner can use [`prs audit update --review`](docs/cli-reference.md#independent-app-review) after both checks pass. It independently rebuilds Composer and npm lockfiles from the audited base and approves only the prepared commit. Supply the dedicated App installation token only to this phase through `PRS_REVIEW_TOKEN`. Both legacy and stateless `ghs_` tokens are accepted. Pass the token unchanged, without whitespace or a `Bearer` prefix. Merging remains a separate operation.

The example JSON files in `docs/examples/` are synthetic test data. Each audit collects fresh evidence. The same PRS workflow can use an independent verification provider without installing DSM.

## Workflow

For `prs-create`, the active agent uses Superpowers brainstorming to settle requirements and write and self-review each specification. It then uses Superpowers writing-plans to write and self-review each implementation plan and prepares the exact issue draft or linked set, without pausing for intermediate artifact approvals. Both files are required even for bounded work and stay under `.prs/runs`; the PRS locality rules override Superpowers document-path and commit defaults. Missing required skills block the workflow with a next action.

The agent presents the exact issue draft or linked set, every issue-specific specification and plan, dependency links, and intended native hierarchy together as one complete packet. One explicit approval accepts every artifact and authorizes creating or reusing those displayed issues, publishing both managed comments per issue, and applying the displayed hierarchy. Design approval alone does not authorize the GitHub write. A reply that asks a question, qualifies approval or changes scope, content or targets is not approval: the agent updates every affected artifact and relationship, presents the complete revised packet and asks for one fresh approval. Single-issue creation passes both files directly. Linked creation reads one `specFile` and `planFile` per issue from a version-2 manifest:

```bash
prs tool issue create --draft-file .prs/runs/<run>/issue.md --spec-file .prs/runs/<run>/spec.md --plan-file .prs/runs/<run>/plan.md --json
prs tool issue create --issue-set .prs/runs/<run>/issue-set.json --run-dir .prs/runs/<run> --json
```

For a linked set, every issue owns its approved specification and plan. Parent mode names a designated orchestrator and explicit `parentId` values; PRS creates native GitHub sub-issue relationships after resolving real database IDs. Dependency edges remain separate. Flat mode records why no parent is required and performs no hierarchy mutation. Creation is complete only when both managed comments per issue and every requested native relationship are verified. Partial runs retain `issue-set-receipt.json`; retry the same approved linked command to reconcile known issues, comments and links without force-reparenting. Version-1 linked manifests fail preflight with upgrade guidance. Single-issue comment recovery still uses `prs tool issue publish-artifacts`.

```json
{
  "version": 2,
  "mode": "multiple",
  "orchestration": { "mode": "parent", "orchestratorId": "delivery" },
  "issues": [
    {
      "id": "delivery",
      "issueNumber": 123,
      "draftFile": ".prs/runs/<run>/delivery.md",
      "specFile": ".prs/runs/<run>/delivery-spec.md",
      "planFile": ".prs/runs/<run>/delivery-plan.md",
      "dependsOn": [], "blocks": [], "related": []
    },
    {
      "id": "contract",
      "parentId": "delivery",
      "draftFile": ".prs/runs/<run>/contract.md",
      "specFile": ".prs/runs/<run>/contract-spec.md",
      "planFile": ".prs/runs/<run>/contract-plan.md",
      "dependsOn": [], "blocks": [], "related": []
    }
  ]
}
```

Omit `issueNumber` to create an issue. A flat manifest uses `"orchestration": { "mode": "flat", "reason": "Independent tasks" }` and omits `parentId`.

To refine an existing issue, use `prs-issue` with a refine request. It reads live issue context, prepares and self-reviews both artifacts without intermediate approval, then presents them with the original issue target for the same single approval before publishing or updating both comments. It preserves the issue number, URL and request body and creates no replacement issues. A refine-only request stops after verified publication.

When implementation is requested (including a `prs-issue` request with `--jdi`, `--auto` or `--unattended`), the agent reuses approved, unchanged artifacts, prepares context with `prs tool issue ready`, and works in an isolated branch or worktree. When both managed artifacts are present, readiness uses the issue tracker to add the PRS-selected GitHub account to the issue's assignees and set an existing organization issue field `Status` to its `In Progress` option. It preserves other assignees and fields, reports each outcome in JSON and local metadata, and keeps local readiness available if an update cannot be made. If either managed artifact is missing, it skips both GitHub updates. The organization must have that field and option for the status update; GitHub's Project Status and labels are not changed. Because readiness now writes to GitHub, call it only when starting implementation is authorized. Implementation authorization does not waive the unified artifact approval gate. It stages intended changes, inspects `git diff --cached --name-status`, and uses `prs issue finalize` to preview and create a deterministic commit after confirmation. It then opens or updates the PR. An explicit JDI issue-implementation request is upfront authorization to publish routine completion and token-usage audits to that issue and its resulting PR, carried through `prs-finish` and `prs-pr` without another prompt. The agent still writes and reviews the reports, verifies results and targets, and keeps raw evidence private. Interactive runs without that authorization show the reports and wait for publication approval.

For an existing pull request, use `prs-pr`. It locates the main checkout used by your local application and runs `prs tool pr ready` there to check out the actual head branch, synchronize the PR base, run configured local-readiness commands, and return GitHub checks and review-comment context. With no PR selected, it lists actionable PRs with links. With no follow-up action requested, it prepares local testing and offers relevant next steps.

The skill accepts `review`, `resolve-conflicts`, `address-comments` (including requests to resolve comments), and `fix-tests`. These are active-agent actions, not additional CLI subcommands. Review preparation and approved publication, deliberate commits, guarded pushes and fresh hosted checks remain part of the workflow; PRs need no linked issue. `fix-tests` repairs observed failures.

For example, ask: "Use prs-pr to prepare PR 88 for local testing", then "Use prs-pr to address comments on PR 88". See the host guides for native invocation syntax. Readiness flags such as `--jdi` apply only to preparation and configured runtime startup; they do not authorize review publication, fixes, pushes or merging.

## Commands

The implemented command surface is:

```text
prs setup [--skills <none|codex|claude-code|copilot|all>] [--copilot-telemetry <enable|disable|skip>]
prs skills install <codex|claude-code|copilot|all> [--json] [--copilot-telemetry <enable|disable|skip>]
prs skills validate [--json]

prs tool issue list [--actionable] --json
prs tool issue context <issue-number> --json
prs tool issue ready <issue-number> [--unattended|--auto|--jdi] --json
prs tool issue publish-artifacts <issue-number> --spec-file <path> --plan-file <path> --json
prs tool issue create --draft-file <path> [--spec-file <path>] [--plan-file <path>]
                      [--media-manifest <path>] [--label <name>] [--labels <a,b>] [--force-prs-managed] --json
prs tool issue create --issue-set <path> [--run-dir <path>]
                      [--label <name>] [--labels <a,b>] [--force-prs-managed] --json
prs issue finalize <issue-number>

prs tool pr list [--actionable] --json
prs tool pr ready <pr-number> [--unattended|--auto|--jdi] --json

prs audit validate-coverage --file <path> --json
prs audit validate-handoff --file <path> --coverage <path> --repository <owner/repo> --base-sha <sha> --json
prs audit inventory --base-sha <sha> [--write] --json
prs audit evidence (--issue <number>|--draft-file <path>) --file <handoff> --coverage <path> --base-sha <sha> [--publish] --json
prs audit update --file <handoff> --coverage <path> [--qualify | --state-dir <private-directory> --prepare|--verify|--review|--merge] --json
prs audit publish (--issue <number>|--pr <number>) --file <path> --section <name>
                  [--local-run <path>] [--media-manifest <path>]
prs tool token-usage render --file <path> --output <path> --json
prs tool token-usage capture --host <codex|claude-code|copilot> --output <path> [--session <id>] [--source <path>] [--since <ISO>] --json
```

`prs issue finalize` does not stage files for you. It previews the deterministic commit message and exact staged paths, refuses an empty index, and commits only changes already in the index, leaving unstaged and untracked files untouched.

Remote mutations—starting issue work, creating issues, and publishing managed comments or audits—need user authorization before the active agent invokes them. An issue-implementation request authorizes the assignment and issue Status update performed by `prs tool issue ready`; a readiness-tool flag alone does not. An explicit `--jdi`, `--auto` or `--unattended` issue-implementation request supplies approval for routine completion and token-usage audits only. Issue creation, spec/plan publication, discussion comments, PR reviews, merging and destructive cleanup retain their approval gates. Read-only context commands need no approval. `prs tool pr ready` changes the local checkout and may merge the latest base branch, but it does not push or merge a pull request.

## Local usage and cost evidence

`prs tool token-usage render` validates version-1 local evidence from Codex, Claude Code, or Copilot and writes publication-safe Markdown with one subtotal per host/model and one overall row. Request-level contributions, event IDs, exclusions, and full rate-card snapshots remain in the command's local JSON result. Both files must stay in the same `.prs/runs/<runId>/` directory. Rendering needs no GitHub authentication, provider connection, or model calls. Publish the reviewed report separately with `prs audit publish ... --section token-usage` under the JDI audit authorization described above, or after explicit report approval in an interactive run.

`prs tool token-usage capture` creates that evidence directly from a selected native session or local telemetry export. Capture embeds a price snapshot for each recognized model when an applicable rate is available. Start it when the task's run directory exists, then repeat with the same output before reporting; its original session/source/start boundary and previously selected snapshots are retained. The first call starts at now unless you provide a known task-start `--since` timestamp. Codex can use `CODEX_THREAD_ID`; Claude Code needs its session ID and transcript path. For opted-in local Copilot app/CLI sessions, the bare command consumes a fresh managed session binding for the same repository and the verified managed exporter. Explicit `--session` and `--source` values remain authoritative. Missing, stale, invalid, or ambiguous bindings are reported as unavailable, not zero; PRS never selects the newest session. Hosted Copilot coding-agent evidence remains unsupported. Codex and Copilot JSONL are read in fixed chunks, with per-record limits of 64 MiB and 8 MiB respectively and at most 100,000 retained relevant records; JSON arrays and Claude Code sources keep the 64 MiB whole-file cap. Capture makes no model calls and does not install or modify hooks—the separate telemetry opt-in owns that setup. These are selected-session checkpoints, not guaranteed full-task/subagent totals. See [native setup and supported formats](docs/usage-evidence.md#native-capture) before testing on real issues.

For new model usage, capture downloads the host’s public pricing table if the local cache is missing, lacks the model, or is at least 24 hours old. Prices live in `~/.cache/prs/token-prices/` outside the repository. Set `PRS_USAGE_OFFLINE=1` to skip downloads. If a refresh fails, capture keeps usable cached prices and records unmatched usage as unpriced. No session data is sent. Repeat captures preserve earlier pricing decisions, including unpriced observations. Rendering uses only the saved evidence. See [local pricing and offline capture](docs/usage-evidence.md#local-price-cache).

Cumulative snapshots are differenced, never added as independent phase totals. Missing baselines, uncertain parent/child overlap, and unavailable captures remain visibly incomplete. Codex goal counters are host counters—not raw model tokens. Credits, provider charges, and estimates remain separate. Manually supplied sourced rate cards remain supported. Unknown or ambiguous models, unresolved bounded context tiers, and observations outside a card's effective dates remain unpriced. See [usage evidence and examples](docs/usage-evidence.md) for the contract, rate sources, native mappings, legacy handling, and limitations. Synthetic tests and static skill parity do not claim live host validation.

## Repository configuration

`.prs/config.json` accepts only local workflow settings:

```json
{
  "baseBranch": "main",
  "buildCommand": ["pnpm", "build"],
  "forge": { "type": "github" },
  "issueTracker": { "type": "github" },
  "aiContext": {
    "excludePaths": ["fixtures/**"]
  },
  "localRuntime": {
    "type": "command",
    "statusCommand": ["make", "status"],
    "startCommand": ["make", "up"],
    "url": "https://project.local"
  },
  "prReadiness": {
    "commands": [
      { "name": "build", "command": ["pnpm", "build"] },
      { "name": "tests", "command": ["pnpm", "test"] }
    ]
  }
}
```

For a personal account choice, run `gh auth login --hostname github.com` for each account and then interactive `prs setup`. You can also edit the ignored `.prs/config.local.json` after running setup:

```json
{
  "forge": { "githubAccount": "your-work-username" }
}
```

The configured account applies to every GitHub operation performed by `prs` and takes precedence over inherited token variables. `.prs/config.local.json` selects that identity for PRS; it does not change the globally active GitHub CLI account, and PRS never uses `gh auth switch`. GitHub CLI owns the stored credential and its login or refresh process. Without a local account choice, `gh` uses its normal authentication, including `GH_TOKEN`/`GITHUB_TOKEN` for automation. GitHub CLI is required even when a token is supplied; `prs` no longer makes direct GitHub HTTP requests. A linked worktree has its own local account file.

For `prs tool issue list`, `prs tool pr list`, and `prs tool issue create`, a configured account that GitHub CLI still knows about but whose credential cannot be read by the host process returns `github-credential-store-inaccessible` with `retry-with-credential-store-access`. This includes status checks that become indeterminate because the restricted process cannot reach the credential store or GitHub. Retry the exact command through the host's normal permission mechanism, preserving approvals, artifact paths, targets, and any known issue number; PRS does not elevate itself or invoke a host-specific mechanism. Only after that unrestricted retry still reports missing or rejected credentials should the selected account be logged in or refreshed. A missing or rejected credential returns `github-auth-required` with `configure-github-auth`. Neither result authorizes exposing credentials, switching accounts, changing targets, or repeating an uncertain creation after a partial remote write. See [setup configuration](docs/setup-configuration.md) and [the CLI reference](docs/cli-reference.md#github-authentication-results).

Configure `forge.type` for pull request workflows and `issueTracker.type` for issue workflows; each accepts `github` or `none`. If the tracker type is omitted, it inherits the effective forge type, preserving existing configurations. Setup writes both effective types explicitly. Both GitHub integrations use the same origin repository and existing `forge.githubCliPath` / local `forge.githubAccount` settings.

| Forge | Issue tracker | Available workflows |
|---|---|---|
| `github` | `github` | Issues, PRs and native issue–PR links |
| `github` | `none` | PR listing, readiness, reviews, checks and PR audits |
| `none` | `github` | Issue creation, listing, context, readiness, hierarchy, managed artifacts and issue audits |
| `none` | `none` | Local setup, usage evidence and staged-only local finalization |

Issue context and ordinary issue listing report unavailable linked-PR evidence explicitly when the forge is disabled. `issue list --actionable` blocks without that evidence. Issue-to-PR completion needs both integrations enabled. GitHub issue arguments remain numeric; additional trackers and separate tracker accounts/repositories are not yet supported.

See [the CLI reference](docs/cli-reference.md), [setup configuration](docs/setup-configuration.md), [agent parity guide](docs/agent-parity.md), [migration guide](docs/migration.md), and [development guide](docs/development.md).

## Development

```bash
pnpm install --frozen-lockfile
pnpm lint
pnpm build
pnpm test:parity
pnpm test
```

The focused parity command validates the identical Codex, Claude Code, and GitHub Copilot skill installations plus the lifecycle evidence contract. The sole repository workflow, `.github/workflows/test.yml`, runs all of these checks for pull requests. It is repository CI, not a distributed `prs` action.

## Bug reports

For an isolated PR-only worker, [build and verify the standalone toolkit](docs/bug-bundle.md) with `node scripts/bug-bundle.mjs build --commit "$COMMIT" --output "$BUNDLE"`. Verification and installation require a separately approved commit and SHA-256 pin. The toolkit includes the two bug skills and excludes setup, global installation, review and merge.

Use `prs bug validate --file observation.json --json` in a GitHub checkout to validate a [manual report or monitor record](docs/cli-reference.md#bug-reports) offline. Validation confers no write permissions.

Preview an explicit policy fixture with `prs bug policy --file case.json --json`. See [bug policy](docs/setup-configuration.md#bug-policy).

Use `prs-bug-audit` and `prs bug audit --file observation.json --json` for read-only GitHub triage. Explicit authority is required for publication.

Select a qualifying repair with `prs bug select --file candidates.json --json`. Claiming work requires a separate grant and private journal.

Use [prs bug verify](docs/bug-verification.md) to request or inspect protected checks for a single repair PR independently from dependency updates.

Use `prs-bug-fix` and [prs bug prepare](docs/bug-publication.md) to check regression evidence and open a non-closing PR for human review.

For independent low-risk repairs, preview [one reviewed batch per repository and policy day](docs/bug-publication.md#publishing-a-batch) with `prs bug batch --file MANIFEST --grant FILE --state-dir DIR --json`. Only a separate approval for the exact preview permits `--publish`. Check the returned target with `prs bug batch-verify --file TARGET --state-dir DIR --json`. Batch inspection never requests another hosted run.

Use [prs bug review and prs bug merge](docs/bug-merge.md) for independently qualified changes. Automatic merging is disabled by default.

Validate project evidence with `prs bug outcome --file observation.json --json`. [Outcome recording](docs/cli-reference.md#repair-outcomes) is separate from merging and releasing.
