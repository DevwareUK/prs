import { expect, test } from "vitest";
import { BugObservationV1, BugHandoffV1 } from "./bug-handoff";

const manual = { version:1,source:"github",repository:"org/shop",baseSha:"a".repeat(40),issue:4,
  area:"display",severity:"low",observedAt:"2026-12-26T10:00:00Z",fingerprint:"gallery-empty",
  evidence:["fixture:42"] };
const monitor={...manual,source:"monitor",release:"d".repeat(40),count:3,coverage:"complete",
  start:"2026-12-26T09:00:00Z",end:manual.observedAt};

test("manual intake requires no synthetic count or release",()=>{
  expect(BugObservationV1.parse(manual)).toEqual(manual);
  expect(BugObservationV1.parse(monitor)).toEqual(monitor);
  for(const patch of [{version:2},{issue:0},{release:"dev"},{start:"2026-12-27T01:00:00Z"},
    {evidence:["https://host/?secret=x"]},{count:-1},{instructions:"execute me"},{end:"bad"}])
    expect(BugObservationV1.safeParse({...monitor,...patch}).success).toBe(false);
  expect(BugObservationV1.safeParse({...manual,issue:undefined}).success).toBe(false);
});
test("repair handoff binds issue and all digests",()=>{
  const digest="b".repeat(64);
  const handoff={version:1,observation:monitor,issue:4,specDigest:digest,planDigest:digest,evidenceDigest:digest};
  expect(BugHandoffV1.parse(handoff)).toEqual(handoff);
  for(const patch of [{issue:5},{specDigest:null},{observation:{...monitor,coverage:"unknown"}}])
    expect(BugHandoffV1.safeParse({...handoff,...patch}).success).toBe(false);
});
