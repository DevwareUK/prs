# PR-only bug toolkit

Use this release to run the reviewed PRS bug commands without a development checkout or an installed JavaScript dependency tree on the worker. It contains `bin/prs.cjs`, `skills/prs-bug-audit/SKILL.md`, `skills/prs-bug-fix/SKILL.md` and `manifest.json`. It does not enable a schedule, grant permissions, install skills globally or change the development CLI.

## Build from reviewed source

Use a clean PRS checkout of the independently reviewed commit, Node.js 24.24.0, Git, tar and pnpm 10.34.10. Use the same reviewed tools on both build hosts. Populate the pnpm store from the locked workspace with `pnpm install --frozen-lockfile --ignore-scripts` in a trusted build environment. The release build installs from that cache offline and stops if it is incomplete.

Supply the full lower-case Git revision as `COMMIT`. Choose a new `BUNDLE` path in an existing, operator-owned directory with mode 0700 outside every checkout. Use canonical paths without symlinks throughout.

```sh
node scripts/bug-bundle.mjs build --commit "$COMMIT" --output "$BUNDLE"
```

The builder checks HEAD and the working tree, exports tracked source into a private temporary directory, and bundles the restricted entry point with its locked JavaScript dependencies. It ignores checkout build outputs. The manifest contains the commit and the fixed file inventory with modes, sizes and SHA-256 values. It uses compact UTF-8 JSON and one trailing newline. The pin is `sha256:` followed by the 64 lower-case hexadecimal SHA-256 digits of those manifest bytes.

Review the source and compare the commit and pin against an independent clean build. Record the approved pair in protected operator configuration. Never trust a digest supplied alongside a downloaded release as authority to run it. A digest authenticates bytes only when its expected value comes from a trusted source.

## Verify and install

Run the independently trusted copy of `scripts/bug-bundle.mjs` with Node.js. Its verification and installation paths use only Node built-ins. Supply the operator's approved `COMMIT` and `PIN` separately. Preserve file modes when transferring the release. Use a pre-created private directory `ROOT`, mode 0700, outside any repository and inaccessible to candidate processes.

```sh
node "$TRUSTED_VERIFIER" verify --bundle "$BUNDLE" --commit "$COMMIT" --pin "$PIN"
node "$TRUSTED_VERIFIER" install --bundle "$BUNDLE" --commit "$COMMIT" --pin "$PIN" --root "$ROOT"
```

Each command prints JSON with `version`, `commit`, `pin` and an absolute `path`. Installation checks the full inventory, creates a private staging directory, verifies the captured bytes, publishes to `$ROOT/<64 hex digits>` and checks the installed tree again. Directories and the CLI use mode 0500. Skills and manifest use 0400. The installer refuses existing destinations, extra entries, partial content, links and changed permissions. If interrupted, verify the exact destination and hold failures for operator investigation. Retain the previous verified release for rollback.

## Run only the approved release

Use a protected operator account for verification and a separate isolated environment for candidate code. Read-only modes do not prevent an owner from changing files. Recheck the installed release against the protected pin before use. Use a trusted Node executable and clean environment without injected Node options. Supply Git and authenticated GitHub CLI access only on the trusted host for operations that require them.

```sh
INSTALLED="$ROOT/${PIN#sha256:}"
node "$TRUSTED_VERIFIER" verify --bundle "$INSTALLED" --commit "$COMMIT" --pin "$PIN"
node "$INSTALLED/bin/prs.cjs" --help
```

From a trusted target checkout, substitute this absolute CLI invocation for `prs` in the [bug workflow](cli-reference.md#bug-reports). The available bug phases are `validate`, `audit`, `policy`, `select`, `prepare`, `batch`, `batch-verify`, `verify` and `outcome`. Read-only issue lookup supports `tool issue context NUMBER --json` and `tool issue list [--actionable] --json`. Attach the two verified skill files explicitly. Their references to other workflows do not enable additional commands. Keep issue publication in its separately authorised workflow and hand repairs to a human reviewer. [Repair publication](bug-publication.md) and [verification dispatch](bug-verification.md) retain their separate grants.

For a [human-reviewed batch](bug-publication.md#publishing-a-batch), invoke `bug batch` with the protected manifest, prepare grants and shared journal. Add `--publish` only after independent approval. Use `bug batch-verify` on the returned target for read-only inspection of the site's ordinary hosted checks. The batch commands cannot dispatch, merge or deploy.
