import { readFileSync, appendFileSync } from "node:fs";
import { requestVerification } from "./index.mjs";

const env = process.env;
const input = (key) => env["PRS_" + key];
const cfg = {
  repository: input("REPOSITORY"),
  auditBranch: input("AUDIT_BRANCH"),
  app: input("APP"),
  appId: Number(input("APP_ID")),
  worker: input("WORKER"),
  policy: input("POLICY"),
};
const ctx = {
  repository: env.GITHUB_REPOSITORY,
  event: env.GITHUB_EVENT_NAME,
  ref: env.GITHUB_REF,
  sha: env.GITHUB_SHA,
  workflow: env.GITHUB_WORKFLOW_REF,
  runId: Number(env.GITHUB_RUN_ID),
  attempt: Number(env.GITHUB_RUN_ATTEMPT),
};
async function api(path, body) {
  const response = await fetch("https://api.github.com/repos/" + cfg.repository + "/" + path, {
    method: body ? "POST" : "GET",
    redirect: "error",
    signal: AbortSignal.timeout(30000),
    headers: {
      Authorization: "Bearer " + input("TOKEN"),
      Accept: "application/vnd.github+json",
      "Content-Type": "application/json",
    },
    body: body ? JSON.stringify(body) : undefined,
  });
  if (response.status !== (body ? 204 : 200))
    throw Error("GitHub verification request failed (" + response.status + ")");
  return body ? null : response.json();
}
if (!input("TOKEN")) throw Error("Missing job token");
const result = await requestVerification(
  cfg,
  ctx,
  JSON.parse(readFileSync(env.GITHUB_EVENT_PATH, "utf8")),
  api,
);
appendFileSync(env.GITHUB_OUTPUT, "result=" + result + "\n");
console.log("Verification request: " + result);
