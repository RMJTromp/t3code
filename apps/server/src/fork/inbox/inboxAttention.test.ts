import { describe, expect, it } from "vite-plus/test";

import { inboxAttention } from "./inboxAttention.ts";

const actor = (login: string) => ({ login, name: null, avatarUrl: null });

const pullRequest = (activityAt: string | null) => ({
  kind: "pullRequest" as const,
  number: 7,
  title: "Add retries",
  url: "https://github.com/acme/app/pull/7",
  state: "open" as const,
  issueState: null,
  isDraft: false,
  author: actor("Me"),
  assignees: [],
  labels: [],
  commentCount: 1,
  createdAt: "2026-12-01T00:00:00.000Z",
  updatedAt: "2026-12-10T00:00:00.000Z",
  headBranch: "retries",
  baseBranch: "main",
  reviewDecision: null,
  checks: null,
  reviewRequested: false,
  closingPullRequests: [],
  latestExternalActivity: activityAt === null ? null : { at: activityAt, actor: actor("reviewer") },
});

describe("inboxAttention", () => {
  const baselineAt = "2026-12-05T00:00:00.000Z";

  it("ignores comments from before the repository's first scan", () => {
    expect(
      inboxAttention(pullRequest("2026-12-04T00:00:00.000Z"), {
        viewer: "me",
        seenAt: null,
        baselineAt,
      }),
    ).toEqual([]);
  });

  it("clears new activity once seen and raises it again for a later comment", () => {
    const seenAt = "2026-12-08T00:00:00.000Z";
    expect(
      inboxAttention(pullRequest("2026-12-07T00:00:00.000Z"), { viewer: "me", seenAt, baselineAt }),
    ).toEqual([]);
    expect(
      inboxAttention(pullRequest("2026-12-09T00:00:00.000Z"), { viewer: "me", seenAt, baselineAt }),
    ).toEqual(["new-activity"]);
  });
});
