import { parse } from "acorn";
import { isMap, isSeq, parseDocument } from "yaml";
import { execFileSync } from "node:child_process";
import { existsSync, lstatSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join, posix } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { randomUUID } from "node:crypto";

export type Component = { type: string; owner: string; path: string; manifest?: string; source?: string };
const lockPath = ".prs/inventory.lock.json";
const policyPath = ".prs/update-policy.json";
const locks = new Map<string, [string, string]>([
  ["composer.lock", ["composer", "composer.json"]],
  ["package-lock.json", ["npm", "package.json"]],
  ["npm-shrinkwrap.json", ["npm", "package.json"]],
  ["pnpm-lock.yaml", ["pnpm", "package.json"]],
  ["yarn.lock", ["yarn", "package.json"]],
  ["bun.lock", ["bun", "package.json"]],
  ["bun.lockb", ["bun", "package.json"]],
  ["Cargo.lock", ["cargo", "Cargo.toml"]],
  ["Gemfile.lock", ["bundler", "Gemfile"]],
  ["go.sum", ["go", "go.mod"]],
  ["uv.lock", ["uv", "pyproject.toml"]],
  ["poetry.lock", ["poetry", "pyproject.toml"]],
  ["Pipfile.lock", ["pipenv", "Pipfile"]],
]);
const manifests = new Set([...locks.values()].map(([, name]) => name));
const git = (cwd: string, ...args: string[]) =>
  execFileSync("git", args, {
    cwd,
    encoding: "utf8",
    maxBuffer: 32 * 1024 * 1024,
    stdio: ["ignore", "pipe", "pipe"],
  });
function tree(cwd: string, sha: string) {
  if (!/^[a-f0-9]{40}$/.test(sha) || git(cwd, "cat-file", "-t", sha).trim() !== "commit") {
    throw new Error("Inventory requires a full commit SHA");
  }
  const rows = git(cwd, "ls-tree", "-rz", "--full-tree", sha).split("\0").filter(Boolean);
  const files = new Map(
    rows.map((row) => {
      const tab = row.indexOf("\t");
      return [row.slice(tab + 1), row.startsWith("100")] as const;
    }),
  );
  function read(path: string) {
    if (!files.get(path)) throw new Error("Expected a regular tracked file: " + path);
    return git(cwd, "show", sha + ":" + path);
  }
  return { files, read };
}

const actionsPath = /^\.github\/(?:workflows\/.*|actions\/.*\/action)\.ya?ml$/;

// Walk the YAML nodes directly, without expanding aliases or treating descriptions as scripts.
function* actionRuns(text: string) {
  const document = parseDocument(text, { schema: "failsafe" });
  if (document.errors.length) throw new SyntaxError("Invalid Actions YAML");
  const jobs = document.get("jobs");
  const runs = document.get("runs");
  const groups = isMap(jobs) ? jobs.items.map((item) => item.value) : [];
  if (isMap(runs) && runs.get("using") === "composite") groups.push(runs);
  for (const group of groups) {
    if (!isMap(group)) continue;
    const steps = group.get("steps");
    if (!isSeq(steps)) continue;
    for (const step of steps.items) {
      if (!isMap(step)) continue;
      const run = step.get("run");
      if (typeof run === "string") yield run;
    }
  }
}

function* shellLiterals(text: string, includeCompose = false) {
  for (const line of text.split(/\r?\n/)) {
    const match = line.trim().match(
      /^(?:(?:export|readonly|local)\s+)?(?:\w+|\[[\w.-]+\])=(['"]?)([^\s'"]+)\1;?(?:\s+#.*)?$/,
    );
    if (match) yield match[2];
    else if (includeCompose) {
      const image = line.trim().match(/^image:\s+(['"]?)([^\s'"]+)\1;?(?:\s+#.*)?$/);
      if (image) yield image[2];
    }
  }
}

// Inspect declarations in the selected Git tree without executing scripts or expanding variables.
function* scriptLiterals(path: string, text: string) {
  if (!/@sha256:[a-f0-9]{64}/.test(text)) return;
  if (/\.(?:ba)?sh$/.test(path)) {
    yield* shellLiterals(text, true);
    return;
  }
  const program = parse(text, {
    ecmaVersion: "latest",
    sourceType: path.endsWith(".cjs") ? "commonjs" : "module",
  });
  for (const statement of program.body) {
    const node = statement.type === "ExportNamedDeclaration" ? statement.declaration : statement;
    if (node?.type !== "VariableDeclaration") continue;
    for (const { init } of node.declarations) {
      if (init?.type === "Literal" && typeof init.value === "string") yield init.value;
      if (init?.type === "TemplateLiteral" && !init.expressions.length) yield init.quasis[0].value.raw;
    }
  }
}

// Retain registry ports, dropping tags and digests just as for Compose and Dockerfile entries.
const scriptImagePin =
  /^([a-z0-9][a-z0-9._-]*(?::\d+(?=\/))?(?:\/[a-z0-9][a-z0-9._-]*)*)(?::\w[\w.-]{0,127})?@sha256:[a-f0-9]{64}$/;

function scan({ files, read }: ReturnType<typeof tree>) {
  const owner = files.has(policyPath) ? JSON.parse(read(policyPath)).owner : "web";
  if (typeof owner !== "string" || !/^[\w.-]+$/.test(owner)) throw new Error("Invalid inventory owner");
  const entries = new Map<string, Component>();
  const workspaceRoots = new Map<string, string[]>();
  function workspace(path: string) {
    for (let dir = posix.dirname(path); dir !== "."; dir = posix.dirname(dir)) {
      const parent = posix.dirname(dir);
      const root = posix.join(parent, "package.json");
      const yaml = posix.join(parent, "pnpm-workspace.yaml");
      if (!workspaceRoots.has(parent)) {
        const value = files.get(root) ? JSON.parse(read(root)).workspaces : [];
        const patterns = Array.isArray(value) ? value : (value?.packages ?? []);
        if (files.get(yaml)) {
          const block = read(yaml).match(/^packages:\s*\n((?:[ \t]+-.*(?:\n|$))+)/m)?.[1] ?? "";
          for (const match of block.matchAll(/^\s*-\s*["']?([^\s'"]+)/gm)) patterns.push(match[1]);
        }
        workspaceRoots.set(parent, patterns);
      }
      const patterns = workspaceRoots.get(parent)!;
      const relative = posix.relative(parent, posix.dirname(path));
      const matches = (glob: string) => posix.matchesGlob(relative, glob.replace(/^!/, ""));
      if (
        !patterns.some((p) => !p.startsWith("!") && matches(p)) ||
        patterns.some((p) => p.startsWith("!") && matches(p))
      )
        continue;
      const candidates = [...locks]
        .filter(([, [, name]]) => name === "package.json")
        .map(([name]) => posix.join(parent, name))
        .filter((p) => files.get(p));
      if (candidates.length === 1) return candidates[0];
    }
  }
  for (const [path, regular] of files) {
    const name = posix.basename(path);
    const sibling = (file: string) => posix.join(posix.dirname(path), file);
    const add = (type: string, source?: string, manifest?: string) => {
      const row: Component = { type, owner, path, ...(source && { source }), ...(manifest && { manifest }) };
      entries.set(JSON.stringify(row), row);
    };
    if (name === "patches.lock.json") {
      add(
        regular && files.get(sibling("composer.json")) ? "patch-lock" : "unresolved",
        undefined,
        sibling("composer.json"),
      );
    }
    if (name === "composer.json" && regular) {
      const declarations = JSON.parse(read(path)).extra?.patches ?? {};
      for (const [pkg, group] of Object.entries(declarations)) {
        if (!/^[a-z0-9_.-]+\/[a-z0-9_.-]+$/i.test(pkg) || !group || typeof group !== "object") {
          add("unresolved", "patch-declaration");
          continue;
        }
        for (const item of Object.values(group)) {
          const ref = typeof item === "string" ? item : item?.url;
          if (typeof ref === "string" && /^https?:\/\//.test(ref)) {
            add("composer-patch", pkg, path);
          } else if (typeof ref === "string" && !posix.isAbsolute(ref) && files.get(sibling(ref))) {
            const patch = { type: "composer-patch", owner, path: sibling(ref), source: pkg, manifest: path };
            entries.set(JSON.stringify(patch), patch);
          } else add("unresolved", pkg, path);
        }
      }
    }
    const lock = locks.get(name);
    if (lock) {
      const manifest = sibling(lock[1]);
      if (regular && files.get(manifest)) add(lock[0], undefined, manifest);
      else add("unresolved", "missing-manifest-or-nonregular-lock");
    } else if (manifests.has(name)) {
      const matching = [...locks].filter(([file, [, m]]) => m === name && files.get(sibling(file)));
      if (matching.length === 1 && regular) continue;
      const root = !matching.length && regular && name === "package.json" && workspace(path);
      if (root) add("workspace", root);
      else add("unresolved", matching.length ? "ambiguous-lock" : "missing-lock");
    } else if (
      /^(?:\.nvmrc|\.node-version|\.tool-versions|\.python-version|\.ruby-version|rust-toolchain(?:\.toml)?|pnpm-workspace\.yaml)$/.test(
        name,
      )
    ) {
      add(regular ? "selector" : "unresolved");
    } else if (/^requirements[\w.-]*\.txt$/.test(name)) {
      add(regular ? "pip" : "unresolved");
    } else if (
      /(?:^|\/)[\w.-]*image\.txt$/.test(path) ||
      (/^(?:Dockerfile(?:\..+)?|.+\.Dockerfile|(?:docker-)?compose(?:[.-].+)?\.ya?ml)$/i.test(name) &&
        !name.endsWith(".dockerignore")) ||
      actionsPath.test(path)
    ) {
      if (!regular) {
        add("unresolved", "nonregular");
        continue;
      }
      const stages = new Set<string>();
      const imageFile = name.endsWith("image.txt");
      const text = read(path);
      if (actionsPath.test(path) && /@sha256:[a-f0-9]{64}/.test(text)) {
        try {
          for (const run of actionRuns(text)) {
            for (const literal of shellLiterals(run)) {
              const source = scriptImagePin.exec(literal)?.[1];
              if (source) add("docker", source);
            }
          }
        } catch (error) {
          if (!(error instanceof SyntaxError)) throw error;
          add("unresolved", "actions-syntax");
        }
      }
      const lines = text.split(/\r?\n/);
      for (const line of lines) {
        const selector = line.match(/^\s*((?:node|python|go|ruby|php|java|dotnet|pnpm)-version(?:-file)?):/);
        if (selector) add("selector", selector[1]);
        if (/\bpie\s+install\b/.test(line)) {
          for (const pin of line.matchAll(/\s([a-z0-9_.-]+\/[a-z0-9_.-]+):v?\d/gi)) add("php-extension", pin[1]);
        }
        if (/^\s*ADD\s+/i.test(line) && line.includes("https://")) {
          const destination = posix.basename(line.trim().split(/\s+/).at(-1)!);
          if (/^[a-zA-Z][a-zA-Z0-9._-]*$/.test(destination)) add("download", destination);
          else add("unresolved", "download");
        }
        const arg = line.match(/^\s*ARG\s+(\w*(?:VERSION|IMAGE|TAG|DIGEST))\b/i);
        if (arg) add("selector", arg[1]);
        const action = line.match(/^\s*(?:-\s*)?uses:\s*["']?([^\s'"]+)/);
        if (action && !action[1].startsWith("./")) {
          const source = action[1].split("@")[0];
          if (/^[\w.-]+\/[\w./-]+$/.test(source)) add("action", source);
          else add("unresolved", "action");
        }
        const from = line.match(/^\s*FROM\s+(?:--platform=\S+\s+)?(\S+)(?:\s+AS\s+(\S+))?/i);
        const image = imageFile
          ? line.trim()
          : (from?.[1] ?? line.match(/^\s*(?:-\s*)?image:\s*["']?([^\s'"]+)/)?.[1]);
        if (!image) continue;
        const internal = stages.has(image.toLowerCase()) || image === "scratch";
        if (from?.[2]) stages.add(from[2].toLowerCase());
        if (internal) continue;
        const fallback = image.match(/^\$\{\w+:-([^$}]+)\}$/)?.[1];
        if (fallback) add("selector", image.match(/\w+/)?.[0]);
        const source = (fallback ?? image).replace(/@sha256:[0-9a-f]+$/, "").replace(/:[^/]*$/, "");
        if (/^[a-z0-9._-]+(?::\d+)?(?:\/[a-z0-9._-]+)*$/i.test(source)) add("docker", source);
        else add("unresolved", image.match(/\$\{?(\w+)/)?.[1] ?? "image");
      }
    } else if (
      regular &&
      /^scripts\/.*\.(?:(?:ba)?sh|[cm]?js)$/.test(path) &&
      !/\/(?:__tests__|tests?|fixtures?|vendor|node_modules|dist|build|generated)\/|\.(?:test|spec)\./.test(path)
    ) {
      const text = read(path);
      try {
        for (const literal of scriptLiterals(path, text)) {
          const source = scriptImagePin.exec(literal)?.[1];
          if (source) add("docker", source);
        }
      } catch (error) {
        if (!(error instanceof SyntaxError)) throw error;
        add("unresolved", "script-syntax");
      }
    }
  }
  return { version: 1 as const, components: [...entries.keys()].sort().map((key) => entries.get(key)!) };
}

export function discoverInventory(cwd: string, sha: string) {
  return scan(tree(cwd, sha));
}

export function inventoryReport(cwd: string, sha: string, write = false) {
  const snapshot = tree(cwd, sha);
  const inventory = scan(snapshot);
  const raw = snapshot.files.has(lockPath) ? snapshot.read(lockPath) : undefined;
  const previous = raw === undefined ? undefined : JSON.parse(raw);
  if (previous !== undefined && (previous?.version !== 1 || !Array.isArray(previous.components))) {
    throw new Error("Unsupported inventory lock");
  }
  const prior: Component[] = previous?.components ?? [];
  const diff = (a: Component[], b: Component[]) =>
    a.filter((row) => !b.some((other) => isDeepStrictEqual(row, other)));
  const status = !previous ? "untracked" : isDeepStrictEqual(previous, inventory) ? "current" : "changed";
  if (write && status !== "current") {
    const path = join(cwd, lockPath);
    const parent = join(cwd, ".prs");
    if (
      git(cwd, "rev-parse", "HEAD").trim() !== sha ||
      git(cwd, "diff", "--cached", "--name-only", "--", lockPath) ||
      (existsSync(parent) && !lstatSync(parent).isDirectory()) ||
      (existsSync(path) ? !lstatSync(path).isFile() || readFileSync(path, "utf8") !== raw : raw !== undefined)
    ) {
      throw new Error("Refusing to overwrite an inventory outside the selected clean baseline");
    }
    mkdirSync(parent, { recursive: true });
    const tmp = path + "." + randomUUID();
    writeFileSync(tmp, JSON.stringify(inventory, null, 2) + "\n", { flag: "wx" });
    renameSync(tmp, path);
  }
  return {
    status,
    inventory,
    added: diff(inventory.components, prior),
    removed: diff(prior, inventory.components),
    review: inventory.components.filter((row) => row.type === "unresolved"),
  };
}
