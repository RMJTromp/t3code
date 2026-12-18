import { expect, it } from "@effect/vitest";
import { GitRefName, ProjectId, SourceControlProviderKind, ThreadId } from "@t3tools/contracts";
import * as Effect from "effect/Effect";

import { pullRequestServiceTestLayer } from "../../testkit/PullRequestFixtures.ts";
import * as PullRequestService from "../pullRequest/PullRequestService.ts";
import { dropForeignPullRequests } from "./branchAssociation.ts";

const projectId = ProjectId.make("project-1");
const threadId = ThreadId.make("thread-1");

const target = (number: number) => ({
  host: "github.com",
  repository: "t3tools/t3code",
  number,
  url: `https://github.com/t3tools/t3code/pull/${number}`,
});

const pullRequestsWithHeads = pullRequestServiceTestLayer({
  addressedProject: () =>
    Effect.succeed({
      id: projectId,
      title: "Project",
      workspaceRoot: "/workspace/project",
      defaultModelSelection: null,
      scripts: [],
      repositoryIdentity: null,
      createdAt: "2026-08-01T00:00:00.000Z",
      updatedAt: "2026-08-01T00:00:00.000Z",
    }),
  summary: (ref) =>
    Effect.succeed({
      provider: SourceControlProviderKind.make("github"),
      projectId,
      repository: ref.repository,
      number: ref.number,
      title: `PR ${ref.number}`,
      state: "open",
      url: target(ref.number).url,
      headBranch: GitRefName.make(ref.number === 43 ? "tools" : "review/other"),
      baseBranch: GitRefName.make("main"),
      updatedAt: "2026-08-02T00:00:00.000Z",
    }),
});

it.effect("keeps only the pull requests whose head is the thread's checked-out branch", () =>
  Effect.gen(function* () {
    const pullRequests = yield* PullRequestService.PullRequestService;
    const targets = [target(45), target(43)];

    const foreign = yield* dropForeignPullRequests(
      pullRequests,
      {
        projectId,
        branch: "tools",
        branchPullRequest: null,
        linkedPullRequest: null,
        pullRequests: [],
        lineage: { rootThreadId: threadId, parentThreadId: null, relationshipToParent: null },
      },
      targets,
    );

    expect(foreign.map((pullRequest) => pullRequest.number)).toEqual([45]);
    expect(targets.map((pullRequest) => pullRequest.number)).toEqual([43]);
  }).pipe(Effect.provide(pullRequestsWithHeads)),
);
