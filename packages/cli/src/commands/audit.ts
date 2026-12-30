import { parseArgs } from "node:util";
import type { AuditTarget } from "../integration-types";

function parseTargetNumber(rawValue: string | undefined): number {
  if (!rawValue || !/^\d+$/.test(rawValue)) {
    throw new Error(`Invalid issue or pull request number: "${rawValue ?? ""}".`);
  }
  const value = Number.parseInt(rawValue, 10);
  if (!Number.isSafeInteger(value) || value <= 0) {
    throw new Error(`Invalid issue or pull request number: "${rawValue}".`);
  }
  return value;
}

export type AuditCommandOptions =
  | { action: "inventory"; baseSha: string; write: boolean }
  | {
      action: "evidence";
      issue?: number;
      draft?: string;
      publish: boolean;
      filePath: string;
      coverage: string;
      baseSha: string;
    }
  | { action: "update"; args: string[] }
  | { action: "validate-coverage"; filePath: string }
  | {
      action: "validate-handoff";
      filePath: string;
      coverage: string;
      repository: string;
      baseSha: string;
    }
  | {
      action: "publish";
      target: AuditTarget;
      filePath: string;
      sectionName: string;
      localRun?: string;
      mediaManifestFilePath?: string;
    };

const AUDIT_PUBLISH_USAGE =
  "Usage: prs audit publish (--issue <number>|--pr <number>) --file <path> --section <name> [--local-run <path>] [--media-manifest <path>]";

export const AUDIT_COVERAGE_USAGE = "prs audit validate-coverage --file <path> --json";

export const AUDIT_HANDOFF_USAGE =
  "prs audit validate-handoff --file <path> --coverage <path> --repository <owner/repo> --base-sha <sha> --json";

export const DAILY_USAGE = [
  "prs audit inventory --base-sha <sha> [--write] --json",
  "prs audit evidence (--issue <number>|--draft-file <path>) --file <handoff> --coverage <path> --base-sha <sha> [--publish] --json",
  "prs audit update --file <handoff> --coverage <path> [--qualify | --state-dir <private-directory> --prepare|--verify|--review|--merge] --json",
];

export function parseAuditCommandArgs(args: string[]): AuditCommandOptions {
  const auditArgs = args[0] === "audit" ? args.slice(1) : args;
  const subcommand = auditArgs[0];

  if (subcommand === "inventory") {
    const { values } = parseArgs({
      args: auditArgs.slice(1),
      options: {
        "base-sha": { type: "string" },
        write: { type: "boolean" },
        json: { type: "boolean" },
      },
    });
    if (!values["base-sha"] || !values.json) throw new Error(DAILY_USAGE[0]);
    return { action: "inventory", baseSha: values["base-sha"], write: values.write === true };
  }
  if (subcommand === "evidence") {
    const { values } = parseArgs({
      args: auditArgs.slice(1),
      options: {
        "base-sha": { type: "string" },
        file: { type: "string" },
        coverage: { type: "string" },
        issue: { type: "string" },
        "draft-file": { type: "string" },
        publish: { type: "boolean" },
        json: { type: "boolean" },
      },
    });
    const { file, coverage, issue, "base-sha": baseSha, "draft-file": draft } = values;
    if (
      !file ||
      !coverage ||
      !baseSha ||
      !values.json ||
      Boolean(draft) === Boolean(issue) ||
      (draft && values.publish)
    ) {
      throw new Error(DAILY_USAGE[1]);
    }
    return {
      action: "evidence",
      filePath: file,
      coverage,
      baseSha,
      issue: issue ? parseTargetNumber(issue) : undefined,
      draft,
      publish: values.publish === true,
    };
  }
  if (subcommand === "update") return { action: "update", args: auditArgs.slice(1) };
  if (subcommand === "validate-coverage") {
    const { values } = parseArgs({
      args: auditArgs.slice(1),
      options: { file: { type: "string" }, json: { type: "boolean" } },
    });
    if (!values.file || !values.json) throw new Error(`Usage: ${AUDIT_COVERAGE_USAGE}`);
    return { action: "validate-coverage", filePath: values.file };
  }
  if (subcommand === "validate-handoff") {
    const { values } = parseArgs({
      args: auditArgs.slice(1),
      options: {
        file: { type: "string" },
        coverage: { type: "string" },
        repository: { type: "string" },
        "base-sha": { type: "string" },
        json: { type: "boolean" },
      },
    });
    const { file, coverage, repository, "base-sha": baseSha, json } = values;
    if (!file || !coverage || !repository || !baseSha || !json) throw new Error(`Usage: ${AUDIT_HANDOFF_USAGE}`);
    return { action: "validate-handoff", filePath: file, coverage, repository, baseSha };
  }
  if (subcommand !== "publish") {
    throw new Error(`${AUDIT_PUBLISH_USAGE}\n       ${AUDIT_COVERAGE_USAGE}\n       ${AUDIT_HANDOFF_USAGE}`);
  }

  const optionArgs = auditArgs.slice(1);
  let target: AuditTarget | undefined;
  let filePath: string | undefined;
  let sectionName: string | undefined;
  let localRun: string | undefined;
  let mediaManifestFilePath: string | undefined;

  for (let index = 0; index < optionArgs.length; index += 1) {
    const rawArg = optionArgs[index];

    if (rawArg === "--issue" || rawArg === "--pr") {
      if (target) {
        throw new Error("`prs audit publish` requires exactly one of --issue or --pr.");
      }

      target = {
        type: rawArg === "--issue" ? "issue" : "pull-request",
        number: parseTargetNumber(optionArgs[index + 1]),
      };
      index += 1;
      continue;
    }

    if (rawArg === "--file") {
      filePath = optionArgs[index + 1];
      if (!filePath) {
        throw new Error(AUDIT_PUBLISH_USAGE);
      }
      index += 1;
      continue;
    }

    if (rawArg === "--section") {
      sectionName = optionArgs[index + 1];
      if (!sectionName) {
        throw new Error(AUDIT_PUBLISH_USAGE);
      }
      index += 1;
      continue;
    }

    if (rawArg === "--local-run") {
      localRun = optionArgs[index + 1];
      if (!localRun) {
        throw new Error(AUDIT_PUBLISH_USAGE);
      }
      index += 1;
      continue;
    }

    if (rawArg === "--media-manifest") {
      mediaManifestFilePath = optionArgs[index + 1];
      if (!mediaManifestFilePath) {
        throw new Error(AUDIT_PUBLISH_USAGE);
      }
      index += 1;
      continue;
    }

    if (rawArg.startsWith("--media-manifest=")) {
      mediaManifestFilePath = rawArg.slice("--media-manifest=".length);
      continue;
    }

    throw new Error(`Unknown audit option "${rawArg}".`);
  }

  if (!target) {
    throw new Error("`prs audit publish` requires exactly one of --issue or --pr.");
  }

  if (!filePath) {
    throw new Error(AUDIT_PUBLISH_USAGE);
  }

  if (!sectionName) {
    throw new Error(AUDIT_PUBLISH_USAGE);
  }

  return {
    action: "publish",
    target,
    filePath,
    sectionName,
    localRun,
    mediaManifestFilePath,
  };
}
