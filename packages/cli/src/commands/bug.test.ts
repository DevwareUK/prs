import { test,expect } from "vitest";
import { decodeObservation } from "./bug";
test("foreign observations and raw diagnostics cannot leak into errors",()=>{
  const record={version:1,source:"github",repository:"org/shop",issue:9,baseSha:"a".repeat(40),
    observedAt:"2026-01-01T00:00:00Z",area:"display",severity:"low",fingerprint:"gallery-empty",evidence:["fixture:22"]};
  expect(()=>decodeObservation(record,"org/other")).toThrow("Repository mismatch");
  expect(()=>decodeObservation({...record,secret:"private"},"org/shop")).toThrow(/^Invalid bug observation$/);
});
