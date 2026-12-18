import { ProjectId, type ThreadPullRequestLink } from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import { branchPullRequestLinks, listedPullRequestLinks } from "./branchAssociation.ts";

function link(
  number: number,
  overrides: Partial<ThreadPullRequestLink> & { readonly headBranch?: string } = {},
): ThreadPullRequestLink {
  const { headBranch = `change-${number}`, ...rest } = overrides;
  return {
    host: "github.com",
    repository: "t3tools/t3code",
    number,
    url: `https://github.com/t3tools/t3code/pull/${number}`,
    source: "manual",
    linkedAt: "2026-09-08T00:00:00.000Z",
    stack: null,
    snapshot: {
      state: "open",
      title: `Change ${number}`,
      headBranch,
      baseBranch: "main",
      isDraft: false,
      updatedAt: null,
      syncedAt: "2026-09-08T00:00:00.000Z",
    },
    ...rest,
  };
}

const branchPullRequest = {
  projectId: ProjectId.make("project"),
  repository: "t3tools/t3code",
  number: 2,
  url: "https://github.com/t3tools/t3code/pull/2",
};

const numbers = (links: ReadonlyArray<ThreadPullRequestLink>) => links.map((entry) => entry.number);

describe("branchPullRequestLinks", () => {
  it("shows only the checked-out branch's pull request, never one an agent touched", () => {
    const links = [
      link(3, { source: "agent" }),
      link(2, { source: "agent" }),
      link(4, { source: "manual" }),
      link(5, {
        source: "agent",
        watch: {
          startedAt: "2026-09-08T00:00:00.000Z",
          headSha: null,
          failedChecks: [],
          passed: false,
          passedChecks: [],
          remarksThrough: "2026-09-08T00:00:00.000Z",
          remarkIds: [],
          conflicting: false,
          wakes: 0,
        },
      }),
    ];
    const thread = { branch: "change-2", branchPullRequest, pullRequests: links };

    expect(numbers(branchPullRequestLinks(thread))).toEqual([2]);
    expect(numbers(listedPullRequestLinks(thread))).toEqual([2, 4, 5]);
    expect(
      branchPullRequestLinks({ branch: "change-2", branchPullRequest, pullRequests: [links[0]!] }),
    ).toEqual([]);
    expect(branchPullRequestLinks({ branch: null, pullRequests: links })).toBe(links);
  });

  it("keeps a pull request just created on the branch before status sync records it", () => {
    const pullRequests = [
      link(7, { source: "created", headBranch: "elsewhere" }),
      link(8, { source: "created", snapshot: null }),
    ];

    expect(numbers(branchPullRequestLinks({ branch: "change-8", pullRequests }))).toEqual([8]);
    expect(
      numbers(
        branchPullRequestLinks({
          branch: "change-9",
          pullRequests: [...pullRequests, link(9, { source: "created" })],
        }),
      ),
    ).toEqual([9]);
  });
});
