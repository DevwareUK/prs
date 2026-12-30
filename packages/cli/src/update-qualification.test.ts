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
