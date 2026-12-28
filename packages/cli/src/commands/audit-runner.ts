import { existsSync, readFileSync } from "node:fs";
import { isAbsolute, resolve } from "node:path";
import { publishAuditArtifact } from "../audit-artifacts";
import { getCliArgs, getDefaultRepoRoot, getRepositoryForge, getIssueTracker } from "../cli-context";
import { loadMediaEvidenceForPublication } from "../cli-git";
import { appendMediaEvidenceSection } from "../media-evidence";
import { validateReleaseCoverage } from "../release-coverage";
import { validateUpdateHandoff } from "../update-handoff";
import { inventoryReport } from "../update-inventory";
import { takeReviewCredentials } from "../update-review";
import { runUpdateLifecycle } from "../update-lifecycle";
import { buildEvidence, publishEvidence } from "../update-evidence";
import { requestGitHub } from "../github-client";
import { parseAuditCommandArgs } from "./audit";

export async function runAuditCommand(): Promise<void> {
  const credentials = takeReviewCredentials();
  const repoRoot = getDefaultRepoRoot();
  const command = parseAuditCommandArgs(getCliArgs());
  if (command.action === "inventory") {
    console.log(JSON.stringify(inventoryReport(repoRoot, command.baseSha, command.write), null, 2));
    return;
  }
  if (command.action === "update") {
    console.log(JSON.stringify(await runUpdateLifecycle(command.args, repoRoot, credentials), null, 2));
    return;
  }
  const artifactPath = isAbsolute(command.filePath) ? command.filePath : resolve(repoRoot, command.filePath);

  if (!existsSync(artifactPath)) {
    throw new Error(`Audit artifact file does not exist: ${command.filePath}`);
  }

  if (command.action === "validate-coverage") {
    const evidence: unknown = JSON.parse(readFileSync(artifactPath, "utf8"));
    console.log(JSON.stringify(validateReleaseCoverage(evidence), null, 2));
    return;
  }

  if (command.action === "validate-handoff") {
    const input: unknown = JSON.parse(readFileSync(artifactPath, "utf8"));
    const receipt = readFileSync(resolve(repoRoot, command.coverage));
    console.log(JSON.stringify(validateUpdateHandoff(input, receipt, command), null, 2));
    return;
  }

  if (command.action === "evidence") {
    const tracker = getIssueTracker(repoRoot);
    const { owner, name } = tracker.getRepositoryIdentity();
    const repository = owner + "/" + name;
    const args = [
      readFileSync(artifactPath),
      readFileSync(resolve(repoRoot, command.coverage)),
      repository,
      command.baseSha,
    ] as const;
    const get = async <T>(path: string): Promise<T> => {
      const response = await requestGitHub(repoRoot, "repos/" + repository + path);
      if (!response.ok) throw new Error("Cannot verify evidence publication prerequisites");
      return (await response.json()) as T;
    };
    const result = command.draft
      ? { status: "preview", ...buildEvidence(readFileSync(resolve(repoRoot, command.draft), "utf8"), ...args) }
      : await publishEvidence(
          tracker,
          {
            issue: command.issue!,
            publish: command.publish,
            checkBase: async () => {
              if ((await get<{ object?: { sha: string } }>("/git/ref/heads/main")).object?.sha !== command.baseSha)
                throw new Error("Upstream main changed");
            },
            checkArchive: async (filename) => {
              if ((await get<{ private: boolean }>("")).private !== true)
                throw new Error("Evidence archive requires a private repository");
              const release = await get<{
                draft: boolean;
                assets: { name: string; state: string; digest: string }[];
              }>("/releases/tags/prs-audit-evidence");
              const matches = release.assets.filter((a: { name: string }) => a.name === filename);
              if (
                release.draft !== false ||
                matches.length !== 1 ||
                matches[0].state !== "uploaded" ||
                matches[0].digest !== "sha256:" + filename.slice(0, 64)
              )
                throw new Error("Unverified private evidence asset");
            },
          },
          ...args,
        );
    console.log(JSON.stringify(result, null, 2));
    return;
  }

  const store = command.target.type === "issue" ? issueAuditStore(repoRoot) : forgeAuditStore(repoRoot);
  const content = readFileSync(artifactPath, "utf8").trim();
  if (!content) {
    throw new Error(`Audit artifact file is empty: ${command.filePath}`);
  }

  const mediaEvidence = loadMediaEvidenceForPublication(repoRoot, command.mediaManifestFilePath);
  const contentWithMedia = appendMediaEvidenceSection(content, mediaEvidence, {
    heading: "Visual Evidence",
  });

  const result = await publishAuditArtifact(store, {
    target: command.target,
    sectionName: command.sectionName,
    content: contentWithMedia,
    localRun: command.localRun,
  });

  console.log(`Audit artifact ${result.status}: ${result.comment.url}`);
}

function issueAuditStore(repoRoot: string) {
  const tracker = getIssueTracker(repoRoot);
  if (tracker.type === "none") throw new Error("Configure issueTracker.type before publishing issue audits.");
  return {
    isAuthenticated: () => tracker.isAuthenticated(),
    fetchAuditComment: tracker.fetchAuditComment.bind(tracker),
    createAuditComment: tracker.createAuditComment.bind(tracker),
    updateComment: tracker.updateIssueComment.bind(tracker),
  };
}
function forgeAuditStore(repoRoot: string) {
  const forge = getRepositoryForge(repoRoot);
  if (forge.type === "none") throw new Error("Configure forge.type before publishing PR audits.");
  return forge;
}
