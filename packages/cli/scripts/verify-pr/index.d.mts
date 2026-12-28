type VerificationConfig = {
  repository: string;
  auditBranch: string;
  app: string;
  appId: number;
  worker: string;
  policy: string;
};

type WorkflowContext = {
  repository: string;
  event: string;
  ref: string;
  sha: string;
  workflow: string;
  runId: number;
  attempt: number;
};

type PullRequestRef = { ref: string; sha: string; repo: { full_name: string } };

export type VerificationEvent = {
  repository: { full_name: string; default_branch: string };
  action: string;
  number: number;
  pull_request: {
    number: number;
    state: string;
    draft: boolean;
    head: PullRequestRef;
    base: PullRequestRef;
  };
  changes?: { base?: { ref?: { from?: string } } };
};

export function requestVerification(
  config: VerificationConfig,
  context: WorkflowContext,
  event: VerificationEvent,
  api: (path: string, body?: object) => Promise<unknown>,
  now?: number,
): Promise<"ignored" | "verified" | "requested" | "dispatched">;
