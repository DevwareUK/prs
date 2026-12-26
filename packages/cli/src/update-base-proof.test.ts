import { expect, it } from "vitest";
import { verifyScopedBase, allowHeldNeighbour } from "./update-base-proof";
import { hash } from "./update-lifecycle-plan";

function fixture() {
  const packages = { "": {}, "node_modules/a": { version: "1.1.0" },
    "node_modules/b": { link: true, resolved: "../local" }, "../local": { name: "b" } };
  const bytes = Buffer.from(JSON.stringify({ packages }));
  const proof = { baseSha256: hash(bytes), candidateSha256: "b".repeat(64), solverVersion: "11.0.0" };
  const edit = { path: "package-lock.json", ecosystem: "npm", package: "a", lockedVersion: "1.1.0", proof } as any;
  const gaps = ["node_modules/b", "../local"].map(scope => ({ scope, reason: "unsupported-source" }));
  const lock = { path: edit.path, ecosystem: edit.ecosystem, packageCount: 3, gaps };
  const report = { lockfiles: [lock], advisories: [{ ...lock }], inventoryGaps: [] } as any;
  return { report, lock, bytes, edit };
}
it("checks composer names and patch owners against the trusted inventory", () => {
  const { report, lock, edit } = fixture();
  const bytes = Buffer.from(JSON.stringify({ packages: [{ name: "vendor/a", version: "1.1.0" }, { name: "vendor/b" }] }));
  edit.proof.baseSha256 = hash(bytes);
  Object.assign(edit, { ecosystem: "composer", package: "vendor/a", path: "composer.lock" });
  Object.assign(lock, { ecosystem: "composer", path: edit.path, packageCount: 2, gaps: [{ scope: "vendor/b" }] });
  report.advisories = [{ ...lock }];
  report.inventoryGaps = [{ scope: edit.path, impact: "composer-patches", packages: ["vendor/b"] }];
  expect(verifyScopedBase(report, [edit], bytes, ["vendor/b"])).toBe(true);
  expect(verifyScopedBase(report, [edit], bytes, ["vendor/a"])).toBe(false);
  lock.gaps[0].scope = "vendor/missing";
  expect(verifyScopedBase(report, [edit], bytes, ["vendor/b"])).toBe(false);
});
it("allows only disjoint, proven same-lock holds without an existing preparation", () => {
  const { edit } = fixture();
  const held = { ...edit, package: "other", state: "pending" };
  expect(allowHeldNeighbour([edit], held, ["excluded"])).toBe(true);
  expect(allowHeldNeighbour([edit], held, ["existing-preparation"])).toBe(false);
  expect(allowHeldNeighbour([edit], { ...held, state: "open" }, [])).toBe(false);
  expect(allowHeldNeighbour([edit], edit, [])).toBe(false);
  expect(allowHeldNeighbour([{ ...edit, proof: undefined }], held, [])).toBe(false);
});
it("follows workspace identity and observations on the audited revision, including nested links", () => {
  const { report, lock, bytes, edit } = fixture();
  const workspace = { path: lock.path, location: "node_modules/b", target: "local/package-lock.json", name: "b", version: "1.0.0" };
  const local = { path: workspace.target, ecosystem: "npm", packageCount: 1, checkedCount: 1, gaps: [] };
  const leaf = Buffer.from(JSON.stringify({ packages: { "": { name: "b", version: "1.0.0" }, "node_modules/c": { version: "2.0.0" } } }));
  const source = JSON.parse(bytes.toString());
  source.packages["../local"].version = workspace.version;
  const raw = Buffer.from(JSON.stringify(source));
  edit.proof.baseSha256 = hash(raw);
  report.workspaces = [workspace, { ...workspace, location: "../local" }];
  report.lockfiles.push(local);
  report.advisories.push({ ...local });
  const valid = () => verifyScopedBase(report, [edit], raw, [], () => leaf);
  expect(valid()).toBe(false); // path would escape the repository root
  edit.path = lock.path = report.advisories[0].path = "app/package-lock.json";
  report.workspaces.forEach((w: any) => w.path = edit.path);
  expect(valid()).toBe(true);
  expect(verifyScopedBase(report, [edit], Buffer.concat([raw, Buffer.from(" ")]), [], () => leaf)).toBe(false);
  lock.packageCount++;
  expect(valid()).toBe(false);
  lock.packageCount--;
  lock.gaps[1].scope = "node_modules/a";
  expect(valid()).toBe(false);
  lock.gaps[1].scope = "../local";
  expect(valid()).toBe(true);
  report.workspaces[0].version = "1.0.1";
  expect(valid()).toBe(false);
  report.workspaces[0].version = "1.0.0";
  report.workspaces.pop();
  expect(valid()).toBe(false);
});
