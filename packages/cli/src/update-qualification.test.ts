import { expect, it } from "vitest";
import { majorReviews, qualifyGroups, protectedGaps } from "./update-qualification";
import type { Edit } from "./update-lifecycle-plan";

const edit = (path:string) => ({path, issueKey:path, ecosystem:"npm",proof:{}} as Edit);
it("isolates a failing theme before recombining Composer and Saferpay in one tree", () => {
  const runs:string[][]=[];
  const result=qualifyGroups([edit("theme"),edit("composer"),edit("saferpay")], [], (items)=>{
    runs.push(items.map(i=>i.path));
    if(items.some(i=>i.path==="theme")) throw Error("private details");
    return "tree";
  });
  expect(runs).toEqual([["theme"],["composer"],["saferpay"],["composer","saferpay"]]);
  expect(result.tree).toBe("tree");
  expect(result.held.map(x=>x.issueKey)).toEqual(["theme"]);
  expect(JSON.stringify(result)).not.toContain("private details");
});
it("joins transitively linked locks including unselected intermediates", () => {
  const result=qualifyGroups([edit("a"),edit("c"),edit("d")],
    [{path:"a",target:"b"},{path:"c",target:"b"}],items=>{
      if(items.some(i=>i.path==="a")) throw Error();
      return "tree";
    });
  expect(result.updates.map(i=>i.path)).toEqual(["d"]);
});
it("rejects a failed combined tree even when groups pass individually",()=>{
  expect(()=>qualifyGroups([edit("a"),edit("b")],[],items=>{
    if(items.length>1)throw Error("combination failed");
    return "tree";
  })).toThrow("combination failed");
});
it("reports major upgrades separately even without any eligible patch", () => {
  const major = {package:"drupal/core",lockedVersion:"11.5.1",targetVersion:"12.0.1",status:"held",evidence:"registry"};
  const reviews=majorReviews([{path:"composer.lock",ecosystem:"composer",findings:[
    major, major, {...major,targetVersion:"11.6.0"}, {...major,status:"scheduled"}
  ]}]);
  expect(reviews).toHaveLength(1);
  expect(reviews[0]).toMatchObject({path:"composer.lock",package:"drupal/core",targetVersion:"12.0.1"});
});

it("protects unresolved advisory and release gaps only in the affected lock", () => {
  const report = {
    lockfiles: [{ path: "composer.lock", ecosystem: "composer", gaps: [{scope: "vendor/missing"}] }],
    advisories: [{ path: "composer.lock", ecosystem: "composer", gaps: [{scope: "vendor/unverified"}] }],
  };
  expect(protectedGaps(report)).toEqual([
    {path:"composer.lock", name:"vendor/missing"}, {path:"composer.lock", name:"vendor/unverified"},
  ]);
});

it("reproduces a security subset from scratch, retaining its linked routine edits", () => {
  const runs: string[][] = [];
  const result = qualifyGroups([edit("optional"), edit("linked"), { ...edit("fix"), risk: "security" }],
    [{ path: "fix", target: "linked" }], group => {
      runs.push(group.map(e => e.path));
      if (group.length === 3) throw Error("private");
      return "tree-" + group.length;
    });
  expect(runs).toEqual([["fix", "linked"], ["optional"], ["fix", "linked", "optional"], ["fix", "linked"]]);
  expect(result).toMatchObject({ tree: "tree-2", requiresFreshEvidence: true, held: [{ issueKey: "optional" }] });
});

it("keeps an ambiguous security component together and redacts private solver errors", () => {
  const result = qualifyGroups([{ ...edit("fix"), risk: "security" }, edit("workspace"), edit("other")],
    [{ path: "workspace", target: "fix" }], group => {
      if (group.some(e => e.path === "workspace")) throw Error("private solver output");
      return "other-tree";
    });
  expect(result.updates.map(u => u.path)).toEqual(["other"]);
  expect(result.held.map(h => h.issueKey)).toEqual(["fix", "workspace"]);
  expect(JSON.stringify(result)).not.toContain("private solver");
});
