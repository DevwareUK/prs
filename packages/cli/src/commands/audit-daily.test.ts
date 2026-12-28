import { describe, it, expect } from "vitest";
import { parseAuditCommandArgs as parse } from "./audit";

describe("daily audit commands", () => {
  const sha = "c".repeat(40);
  const evidence = [
    "audit",
    "evidence",
    "--file",
    "h",
    "--coverage",
    "c",
    "--base-sha",
    sha,
    "--issue",
    "7",
    "--json",
  ];
  it("never infers permission to write", () => {
    expect(parse(["inventory", "--base-sha", sha, "--json"])).toEqual({
      action: "inventory",
      baseSha: sha,
      write: false,
    });
    expect(parse(evidence)).toMatchObject({ action: "evidence", issue: 7, publish: false });
    expect(parse([...evidence, "--publish"])).toMatchObject({ publish: true });
    expect(() => parse([...evidence, "--merge"])).toThrow();
    expect(() => parse(["inventory", "--write", "--json"])).toThrow();
    expect(() => parse(["evidence", "--issue", "0", "--json"])).toThrow();
  });
});
