import { ProjectId, WorkspaceId, type InboxItem, type Workspace } from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import { inboxActionsFor, workspaceForItem } from "./logic";

function workspace(overrides: Partial<Workspace>): Workspace {
  return {
    id: WorkspaceId.make("ws-oslo"),
    projectId: ProjectId.make("project-1"),
    name: "oslo",
    worktreePath: "/worktrees/repo/oslo",
    branch: "oslo",
    baseRef: "main",
    status: "ready",
    pendingOperation: null,
    error: null,
    lastScript: null,
    setupTerminal: null,
    runningScripts: [],
    setupPending: false,
    checkout: { type: "new", startFromOrigin: true },
    createdAt: "2026-10-19T00:00:00.000Z",
    archivedAt: null,
    lastTurnAt: null,
    behindBy: null,
    behindRemoteBy: null,
    mergeAgentThreadId: null,
    linkedIssueNumber: null,
    issueReturnedAt: null,
    linkedPullRequestNumber: null,
    addedClosingReference: null,
    linkedIssueBranch: null,
    pullRequest: null,
    closingIssueNumbers: [],
    stack: null,
    diverged: false,
    syncing: null,
    detachedHead: null,
    targetRef: null,
    ...overrides,
  };
}

const actor = (login: string) => ({ login, name: null, avatarUrl: null });

function item(overrides: Partial<InboxItem>): InboxItem {
  return {
    kind: "pullRequest",
    number: 12,
    title: "Fix login",
    url: "https://github.com/acme/app/pull/12",
    state: "open",
    isDraft: false,
    author: actor("me"),
    assignees: [],
    labels: [],
    commentCount: 0,
    createdAt: "2026-10-01T00:00:00.000Z",
    updatedAt: "2026-10-02T00:00:00.000Z",
    headBranch: "fix-login",
    baseBranch: "main",
    reviewDecision: null,
    checks: null,
    reviewRequested: false,
    closingPullRequests: [],
    issueState: null,
    latestExternalActivity: null,
    attention: [],
    ...overrides,
  };
}

describe("workspaceForItem", () => {
  it("finds an issue's workspace through the pull request that closes it", () => {
    const fixing = workspace({ id: WorkspaceId.make("ws-lima"), branch: "fix-login" });
    const issue = item({
      kind: "issue",
      number: 40,
      headBranch: null,
      baseBranch: null,
      closingPullRequests: [{ number: 12, headBranch: "fix-login", isDraft: false }],
    });
    expect(workspaceForItem(issue, [workspace({}), fixing])?.id).toBe(fixing.id);
  });

  it("prefers a live workspace over a newer archived one on the same branch", () => {
    const live = workspace({ id: WorkspaceId.make("ws-live"), branch: "fix-login" });
    const archived = workspace({
      id: WorkspaceId.make("ws-old"),
      branch: "fix-login",
      status: "archived",
      createdAt: "2026-11-01T00:00:00.000Z",
    });
    expect(workspaceForItem(item({}), [archived, live])?.id).toBe(live.id);
  });

  it("prefers the workspace a pull request was linked to over the one on its branch", () => {
    const linked = workspace({ id: WorkspaceId.make("ws-linked"), linkedPullRequestNumber: 12 });
    const onBranch = workspace({
      id: WorkspaceId.make("ws-branch"),
      branch: "fix-login",
      createdAt: "2026-11-01T00:00:00.000Z",
    });
    expect(workspaceForItem(item({}), [onBranch, linked])?.id).toBe(linked.id);
  });

  it("does not bind an issue to a workspace that only shares its number with a pull request", () => {
    const reviewing = workspace({ checkout: { type: "pullRequest", number: 40 } });
    const issue = item({ kind: "issue", number: 40, headBranch: null, baseBranch: null });
    expect(workspaceForItem(issue, [reviewing])).toBeNull();
  });
});

describe("inboxActionsFor", () => {
  it("leads with the action the attention asks for", () => {
    expect(inboxActionsFor(item({ attention: ["checks-failing"] }), "Me")[0]).toBe("fix-checks");
    expect(
      inboxActionsFor(item({ author: actor("someone"), reviewRequested: true }), "me")[0],
    ).toBe("review");
  });
});
