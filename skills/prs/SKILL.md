---
name: prs
description: Use when choosing or coordinating a prs issue, pull-request, creation, completion, or multi-issue workflow in a prs-configured GitHub repository.
---

# prs

Use `prs` as the router for the local GitHub workflow. The active coding agent owns reasoning and implementation; deterministic `prs tool ... --json` commands provide state and perform approved writes.

## Route

- For one authorised repair, use `prs-bug-fix`.
- For production findings or manual bug triage, use `prs-bug-audit`.
- Project update audit: use `prs-update-audit`.
- New issue or linked set: use `prs-create`.
- One existing issue: use `prs-issue`.
- Several linked issues with separate outcomes: use `prs-orchestrate`.
- Verify, commit, open or update a pull request, and publish final evidence: use `prs-finish`.
- Existing pull request: use `prs-pr` for main-checkout readiness, review, conflict resolution, comment fixes, or failing-test repairs; preserve the PR number and requested action.
- No selected issue or pull request: run `prs tool issue list --actionable --json` or `prs tool pr list --actionable --json` and show number, title, and URL.

## Integration boundaries

Issue workflows and issue audits use `issueTracker.type`; PR workflows and PR audits use `forge.type`. GitHub is currently the only enabled provider for either. An omitted tracker type inherits the forge type for compatibility. Both GitHub integrations share the existing `forge.githubCliPath` and local `forge.githubAccount` settings.

Check `linkedPullRequestsStatus` in issue context/list results. `unavailable` means the link evidence is unknown; never treat an empty array or false linked-PR flag as proof of no PR in that state. Actionable issue listing blocks without link evidence. Before starting an issue-to-PR implementation lifecycle, verify both integrations are enabled; tracker-only creation/refinement and forge-only PR work remain independent.

## Local artifacts

`.prs/runs/<task-specific-run>/` is the only repository-local root for generated workflow artifacts. Use a run directory returned by `prs` when available; otherwise create a task-specific directory beneath `.prs/runs`.

This covers issue drafts, linked-set manifests, specifications, plans, working notes, and completion evidence. They are raw workflow artifacts and stay local. Never stage or commit them, and never create another repository-local scratch root such as `.prs-work`.

Keep lightweight records separate from disposable payloads. Put temporary source copies, dependency installations and build outputs under `.prs/runs/<run>/scratch/`, and record their exact ownership when creating them. Local-only storage is not permanent retention: use the Completion cleanup contract in `prs-finish`. Do not copy whole databases, media trees or backup generations into run records by default; follow the project backup policy when recovery data is actually required.

## GitHub credential-store recovery

- When `forge.githubAccount` is configured, honor that account without switching the global GitHub account or falling back to another account or an inherited token. Never run `gh auth switch`.
- If a structured result says `retry-with-credential-store-access`, retry the exact PRS command through the active host's normal permission mechanism. PRS must not elevate itself or invoke a host-specific permission mechanism.
- Preserve unchanged approval, artifact paths, targets and known issue numbers across the permission-only retry.
- Ask the user to log in or refresh credentials only after an unrestricted retry still reports missing or rejected credentials.
- Never print or capture token values, authentication headers, subprocess stderr, credential paths or inherited token variables in diagnostic output.

## Shared safeguards

- Get explicit user approval immediately before creating issues or publishing GitHub comments. For routine completion and token-usage audits from an explicitly requested JDI issue implementation, apply the audit publication authorization in `prs-finish`; carry its originating request, mode and issue/PR targets through handoffs instead of asking again. For a project update audit, apply the project-bound JDI publication authorization in `prs-update-audit`.
- Get explicit user approval before destructive cleanup. Reuse unchanged task- or project-scoped cleanup authorization without asking again; audit/JDI authorization alone does not authorize deletion. Never discard uncommitted or unpushed work. Apply the Completion cleanup contract in `prs-finish` before reporting authorized work finished.
- For issue implementation, prefer an isolated branch or worktree. If isolation is unavailable, continue in the active workspace and report that fallback. Existing-PR local testing follows `prs-pr` in the main checkout used by the local runtime.
- Delegate independent work only when the host supports delegation and the user has authorized it. Otherwise execute sequentially.
- Run fresh verification before completion. Report failures and preserve evidence under `.prs/runs`.
- Use the host's normal Git and GitHub capabilities for pushing and pull-request creation; do not invent a missing `prs tool` command.

## Common mistakes

- Treating a readiness response as implementation completion.
- Publishing locally drafted content before approval.
- Claiming parity based on command spelling instead of matching outcomes and safeguards.
