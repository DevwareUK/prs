import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, expect, it } from "vitest";
import { discoverInventory, inventoryReport } from "./update-inventory";

let dir: string;
function git(...args: string[]) {
  return execFileSync("git", args, { cwd: dir, encoding: "utf8" }).trim();
}
function add(path: string, content = "{}") {
  mkdirSync(dirname(join(dir, path)), { recursive: true });
  writeFileSync(join(dir, path), content);
}
function commit() {
  git("add", ".");
  git("-c", "user.email=test@example.com", "-c", "user.name=Test", "commit", "-qm", "test");
  return git("rev-parse", "HEAD");
}
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "prs-discovery-"));
  git("init", "-q");
  add("composer.json");
  add("composer.lock");
  add("theme/package.json");
  add("theme/package-lock.json");
  add(".nvmrc", "24");
  add(".github/workflows/test.yml", " - uses: actions/checkout@v4");
  add("docker/Dockerfile", "FROM node:24 AS assets\nFROM assets AS build\nARG APP_VERSION=3");
  add("compose.yaml", "  image: prom/node-exporter:v1.0.0@sha256:000\n  image: ${REGISTRY}/app:main");
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

it("uses only the given Git tree, ignores version churn and never expands variables", () => {
  const first = commit();
  add("new/package.json");
  const lock = discoverInventory(dir, first);
  expect(lock.components).toEqual(
    expect.arrayContaining([
      { type: "composer", owner: "web", path: "composer.lock", manifest: "composer.json" },
      { type: "npm", owner: "web", path: "theme/package-lock.json", manifest: "theme/package.json" },
      { type: "docker", owner: "web", path: "compose.yaml", source: "prom/node-exporter" },
      { type: "action", owner: "web", path: ".github/workflows/test.yml", source: "actions/checkout" },
      { type: "docker", owner: "web", path: "docker/Dockerfile", source: "node" },
    ]),
  );
  expect(JSON.stringify(lock)).not.toMatch(/new\/package|:24|@v4|sha256|:main|"assets"/);
  expect(inventoryReport(dir, first).review).toContainEqual(expect.objectContaining({ source: "REGISTRY" }));
  rmSync(join(dir, "new"), { recursive: true });
  add("composer.lock", '{"version":"2"}');
  add(".github/workflows/test.yml", " - uses: actions/checkout@v6");
  expect(discoverInventory(dir, commit())).toEqual(lock);
});
it("tracks additions and removals independently of reported release results", () => {
  const sha = commit();
  expect(inventoryReport(dir, sha).status).toBe("untracked");
  add(".prs/inventory.lock.json", JSON.stringify(discoverInventory(dir, sha)));
  expect(inventoryReport(dir, commit()).status).toBe("current");
  git("mv", "theme", "new");
  add("extra/composer.json");
  const diff = inventoryReport(dir, commit());
  expect(diff.status).toBe("changed");
  expect(diff.added).toContainEqual(expect.objectContaining({ path: "new/package-lock.json" }));
  expect(diff.removed).toContainEqual(expect.objectContaining({ path: "theme/package-lock.json" }));
  expect(diff.review).toContainEqual(expect.objectContaining({ path: "extra/composer.json" }));
  expect(() => discoverInventory(dir, "HEAD")).toThrow();
});
it("maps workspace manifests to an ancestor lock, identifies conflicting lock types and respects the base owner", () => {
  add(".prs/update-policy.json", '{"owner":"dsm"}');
  add("pnpm-workspace.yaml", "packages:\n - packages/*");
  add("package.json");
  add("pnpm-lock.yaml");
  add("packages/ui/package.json");
  add("theme/yarn.lock");
  const report = inventoryReport(dir, commit());
  expect(report.inventory.components).toContainEqual({
    type: "workspace",
    owner: "dsm",
    path: "packages/ui/package.json",
    source: "pnpm-lock.yaml",
  });
  expect(report.review).toContainEqual(expect.objectContaining({ path: "theme/package.json" }));
});

it("writes only the reviewed lock path, refuses local edits and ignores untracked manifests", () => {
  const sha = commit();
  add("untracked/package.json");
  inventoryReport(dir, sha, true);
  expect(git("status", "--porcelain")).toContain(".prs/");
  add(".prs/inventory.lock.json", "local work");
  expect(() => inventoryReport(dir, sha, true)).toThrow(/overwrite/);
});

it("finds installer pins, extension pins, image files and dynamic defaults without recording versions or private URLs", () => {
  add(
    "docker/php/Dockerfile",
    [
      "ADD --checksum=sha256:a https://getcomposer.org/download/2.11.4/composer.phar /usr/local/bin/composer",
      "RUN pie install --no-cache phpredis/phpredis:6.4.0 apcu/apcu:5.2.0",
      "FROM ${PHP_BASE:-php:8.5}",
    ].join("\n"),
  );
  add(".dsm/backup-image.txt", "registry.example/backup@sha256:abc");
  add(".github/workflows/ci.yml", "  node-version: 24.0.0\n  uses: actions/setup-node@v5");
  const report = inventoryReport(dir, commit());
  expect(report.inventory.components.map((row) => row.source)).toEqual(
    expect.arrayContaining([
      "composer",
      "phpredis/phpredis",
      "apcu/apcu",
      "registry.example/backup",
      "php",
      "node-version",
    ]),
  );
  expect(JSON.stringify(report.inventory)).not.toMatch(/sha256|https:|6\.4\.0|2\.11\.4|24\.0\.0/);
});

it("tracks local patch ownership and the patch lock without publishing remote URLs or checksums", () => {
  const patch = "patches/gin.patch";
  add(patch, "patch contents");
  add(
    "composer.json",
    JSON.stringify({
      extra: {
        patches: {
          "drupal/gin": { fix: patch },
          "vendor/library": [{ description: "External", url: "https://private.invalid/path?token=private" }],
        },
      },
    }),
  );
  add("patches.lock.json", '{"_hash":"secret-hash"}');
  const first = discoverInventory(dir, commit());
  expect(first.components).toEqual(
    expect.arrayContaining([
      { type: "composer-patch", owner: "web", source: "drupal/gin", path: patch, manifest: "composer.json" },
      {
        type: "composer-patch",
        owner: "web",
        source: "vendor/library",
        path: "composer.json",
        manifest: "composer.json",
      },
      { type: "patch-lock", owner: "web", path: "patches.lock.json", manifest: "composer.json" },
    ]),
  );
  expect(JSON.stringify(first)).not.toMatch(/private|secret-hash/);
  add(patch, "updated contents");
  expect(discoverInventory(dir, commit())).toEqual(first);
  git("rm", patch);
  expect(inventoryReport(dir, commit()).review).toContainEqual(expect.objectContaining({ source: "drupal/gin" }));
});
