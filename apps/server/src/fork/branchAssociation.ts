import {
  IssueOperationError,
  type IssueDetail,
  type IssueLinkedPullRequest,
  type IssueRef,
  type OrchestrationV2ThreadShell,
  type ThreadId,
  type ThreadPullRequestKey,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";

import type * as IssueService from "../issue/IssueService.ts";
import type * as Orchestrator from "../orchestration-v2/Orchestrator.ts";
import type * as PullRequestService from "../pullRequest/PullRequestService.ts";
import { sourceControlDefinitions } from "../sourceControl/sourceControlDefinitions.ts";
import {
  legacyThreadPullRequestKey,
  threadPullRequestKeysEqual,
  threadPullRequestsOf,
} from "../sourceControl/threadPullRequests.ts";

export const NOT_BRANCH_PULL_REQUEST =
  "Not linked: a thread shows only its checked-out branch's pull request. Use watch_pull_request to wait on another one.";

type BranchThread = Pick<
  OrchestrationV2ThreadShell,
  "projectId" | "branch" | "branchPullRequest" | "lineage" | "pullRequests" | "linkedPullRequest"
>;

type PullRequestTarget = ThreadPullRequestKey & { readonly url: string };

/** Workflows record a step's outputs from its links, and a thread off any branch has no rule. */
const unrestricted = (thread: Pick<BranchThread, "branch" | "lineage">) =>
  thread.lineage.workflowStep === true || thread.branch === null;

/** Status sync records the branch's PR later, so one this thread just opened counts too. */
function branchPullRequestKey(thread: BranchThread): ThreadPullRequestKey | null {
  if (thread.branchPullRequest != null) return legacyThreadPullRequestKey(thread.branchPullRequest);
  return (
    threadPullRequestsOf(thread).findLast(
      (link) =>
        link.source === "created" &&
        (link.snapshot === null || link.snapshot.headBranch === thread.branch),
    ) ?? null
  );
}

const isBranchPullRequest = (thread: BranchThread, target: ThreadPullRequestKey) => {
  const key = branchPullRequestKey(thread);
  return key !== null && threadPullRequestKeysEqual(key, target);
};

export const agentMayLinkPullRequest = Effect.fn("BranchAssociation.agentMayLinkPullRequest")(
  function* (
    pullRequests: PullRequestService.PullRequestService["Service"],
    thread: BranchThread,
    target: PullRequestTarget,
  ) {
    if (unrestricted(thread) || isBranchPullRequest(thread, target)) return true;
    const project = yield* pullRequests
      .addressedProject(thread.projectId)
      .pipe(Effect.orElseSucceed(() => undefined));
    if (project === undefined) return false;
    const repository =
      project.repositoryIdentity == null
        ? null
        : sourceControlDefinitions.repositorySelector(project.repositoryIdentity);
    if (repository != null && repository.toLowerCase() !== target.repository.toLowerCase()) {
      return false;
    }
    const summary = yield* pullRequests
      .summary({ projectId: project.id, ...target })
      .pipe(Effect.option);
    return summary._tag === "Some" && summary.value.headBranch === thread.branch;
  },
);

/** Takes out of `targets` every pull request the thread may not link, and returns those. */
export const dropForeignPullRequests = Effect.fn("BranchAssociation.dropForeignPullRequests")(
  function* (
    pullRequests: PullRequestService.PullRequestService["Service"],
    thread: BranchThread,
    targets: Array<PullRequestTarget>,
  ) {
    const foreign: Array<PullRequestTarget> = [];
    for (const target of targets) {
      if (!(yield* agentMayLinkPullRequest(pullRequests, thread, target))) foreign.push(target);
    }
    for (const target of foreign) targets.splice(targets.indexOf(target), 1);
    return foreign;
  },
);

export const notLinkedNext = (foreign: ReadonlyArray<PullRequestTarget>) =>
  foreign.length === 0 ? {} : { next: NOT_BRANCH_PULL_REQUEST };

export const createdOnThreadBranch = (
  thread: BranchThread,
  headBranch: string | undefined,
  target: ThreadPullRequestKey,
) =>
  unrestricted(thread) ||
  headBranch === undefined ||
  headBranch === thread.branch ||
  isBranchPullRequest(thread, target);

/** Shell commands and stack layers link on their own only where the branch rule does not apply. */
export const autoLinks = (engine: Orchestrator.OrchestratorV2["Service"], threadId: ThreadId) =>
  engine.getThreadShell(threadId).pipe(
    Effect.map((thread) => thread !== null && unrestricted(thread)),
    Effect.orElseSucceed(() => false),
  );

export const shellCreatedLinks = <A>(
  engine: Orchestrator.OrchestratorV2["Service"],
  threadId: ThreadId,
  created: ReadonlyArray<A>,
): Effect.Effect<ReadonlyArray<A>> =>
  created.length === 0
    ? Effect.succeed(created)
    : autoLinks(engine, threadId).pipe(Effect.map((links) => (links ? created : [])));

const closesIssue = (thread: BranchThread, pullRequest: IssueLinkedPullRequest) => {
  const key = branchPullRequestKey(thread);
  return (
    pullRequest.closesIssue &&
    key !== null &&
    key.number === pullRequest.number &&
    key.repository.toLowerCase() === pullRequest.repository.toLowerCase()
  );
};

export const requireClosingIssue = Effect.fn("BranchAssociation.requireClosingIssue")(function* (
  issues: IssueService.IssueService["Service"],
  thread: BranchThread,
  ref: IssueRef,
  known: IssueDetail | undefined,
) {
  if (unrestricted(thread)) return;
  const linked =
    known?.linkedPullRequests ??
    (yield* issues.detail(ref).pipe(
      Effect.map((issue) => issue.linkedPullRequests),
      Effect.orElseSucceed(() => []),
    ));
  if (linked.some((pullRequest) => closesIssue(thread, pullRequest))) return;
  return yield* new IssueOperationError({
    operation: "link",
    detail:
      "Not linked: a thread shows only the issues its checked-out branch's pull request closes.",
  });
});
