import {
  ProjectId,
  ThreadId,
  WorkspaceId,
  workspaceForPath,
  type Workspace,
} from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import {
  accumulateWorkspaceLog,
  compactRelativeTime,
  draftsForWorkspace,
  formatIssueForPrompt,
  isUserChat,
  matchHashReferences,
  workspaceLastActivity,
  neighbourAfterClose,
  orderWorkspaceTabs,
  owningUserChatId,
  routeNewThread,
  subagentsByChat,
  threadsForWorkspace,
  unassignedProjectThreads,
  workspaceDraftSlot,
  workspaceIssueNumbers,
  workspaceListEntries,
} from "./logic";

const projectId = ProjectId.make("project-1");

function workspace(overrides: Partial<Workspace> = {}): Workspace {
  return {
    id: WorkspaceId.make("ws-oslo"),
    projectId,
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

const thread = (
  id: string,
  worktreePath: string | null,
  overrides: {
    archivedAt?: string | null;
    createdAt?: string;
    projectId?: ProjectId;
    subagentOf?: string;
  } = {},
) => ({
  id,
  projectId: overrides.projectId ?? projectId,
  worktreePath,
  archivedAt: overrides.archivedAt ?? null,
  createdAt: overrides.createdAt ?? "2026-10-19T00:00:00.000Z",
  lineage: {
    parentThreadId: overrides.subagentOf ?? null,
    relationshipToParent: overrides.subagentOf === undefined ? null : ("subagent" as const),
  },
});

describe("workspaceForPath", () => {
  it("finds the workspace in use when a removed project's workspace had the same folder", () => {
    const current = workspace({ createdAt: "2026-12-16T00:00:00.000Z" });
    for (const status of ["archived", "failed"] as const) {
      const leftover = workspace({
        id: WorkspaceId.make("ws-leftover"),
        projectId: ProjectId.make("project-removed"),
        status,
      });
      expect(workspaceForPath([leftover, current], "/worktrees/repo/oslo/")).toBe(current);
      expect(workspaceForPath([current, leftover], "/worktrees/repo/oslo/")).toBe(current);
    }
  });
});

describe("threadsForWorkspace", () => {
  it("matches live project threads in the workspace folder, oldest first", () => {
    const threads = [
      thread("later", "/worktrees/repo/oslo/", { createdAt: "2026-10-19T02:00:00.000Z" }),
      thread("earlier", "/worktrees/repo/oslo", { createdAt: "2026-10-19T01:00:00.000Z" }),
      thread("archived", "/worktrees/repo/oslo", { archivedAt: "2026-10-19T03:00:00.000Z" }),
      thread("other-project", "/worktrees/repo/oslo", { projectId: ProjectId.make("other") }),
      thread("helper", "/worktrees/repo/oslo", { subagentOf: "earlier" }),
      thread("root", "/repo"),
      thread("root-helper", "/repo", { subagentOf: "root" }),
      thread("merge", "/worktrees/repo/oslo"),
    ];
    const oslo = workspace({ mergeAgentThreadId: ThreadId.make("merge") });
    expect(threadsForWorkspace(threads, oslo).map((entry) => entry.id)).toEqual([
      "earlier",
      "later",
    ]);
    expect(unassignedProjectThreads(threads, projectId, [oslo]).map((t) => t.id)).toEqual(["root"]);
  });

  it("finds the user chat behind nested subagents", () => {
    const threads = [
      thread("lead", "/worktrees/repo/oslo"),
      thread("helper", "/worktrees/repo/oslo", { subagentOf: "lead" }),
      thread("helper-of-helper", "/worktrees/repo/oslo", { subagentOf: "helper" }),
      thread("orphan", "/worktrees/repo/oslo", { subagentOf: "missing" }),
    ];
    expect(owningUserChatId(threads, "helper-of-helper")).toBe("lead");
    expect(owningUserChatId(threads, "lead")).toBe("lead");
    expect(owningUserChatId(threads, "orphan")).toBeNull();
  });
});

describe("subagentsByChat", () => {
  it("files nested subagents under the user chat they descend from", () => {
    const threads = [
      thread("chat", "/worktrees/repo/oslo"),
      thread("child", "/worktrees/repo/oslo", { subagentOf: "chat" }),
      thread("grandchild", "/worktrees/repo/oslo", { subagentOf: "child" }),
      thread("done", "/worktrees/repo/oslo", {
        subagentOf: "chat",
        archivedAt: "2026-10-19T01:00:00.000Z",
      }),
    ];
    const byChat = subagentsByChat(threads);
    expect(byChat.get("chat")?.map((entry) => entry.id)).toEqual(["child", "grandchild"]);
    expect(byChat.has("child")).toBe(false);
  });

  it("excludes subagents, side chats, and workflow steps from user chats", () => {
    expect(isUserChat(thread("lead", "/worktrees/repo/oslo"))).toBe(true);
    expect(isUserChat(thread("sub", "/worktrees/repo/oslo", { subagentOf: "lead" }))).toBe(false);
    expect(
      isUserChat({
        lineage: { parentThreadId: "lead", relationshipToParent: null, sideChat: true },
      }),
    ).toBe(false);
    expect(
      isUserChat({
        lineage: { parentThreadId: null, relationshipToParent: null, workflowStep: true },
      }),
    ).toBe(false);
  });
});

describe("orderWorkspaceTabs", () => {
  const chat = (id: string, createdAt: string) => ({ id, createdAt });
  const draft = (draftId: string, createdAt: string) => ({
    draftId,
    threadId: `t-${draftId}`,
    createdAt,
    hasContent: true,
  });

  it("keeps tabs in the order they opened, a sent draft included", () => {
    // Opened as drafts at 1h and 2h; the 2h one was sent first, at 3h.
    const tabs = orderWorkspaceTabs(
      [chat("t-later", "2026-10-19T03:00:00.000Z"), chat("old", "2026-10-19T00:00:00.000Z")],
      [draft("first", "2026-10-19T01:00:00.000Z"), draft("newest", "2026-10-19T04:00:00.000Z")],
      { "t-later": "2026-10-19T02:00:00.000Z" },
    );
    expect(tabs.map((tab) => tab.key)).toEqual(["old", "first", "t-later", "newest"]);
  });
});

describe("draftsForWorkspace", () => {
  const draft = (
    threadId: string,
    createdAt: string,
    overrides: { worktreePath?: string; projectId?: ProjectId; promoted?: boolean } = {},
  ) => ({
    threadId,
    createdAt,
    projectId: overrides.projectId ?? projectId,
    worktreePath: overrides.worktreePath ?? "/worktrees/repo/oslo",
    promotedTo: overrides.promoted ? { threadId } : null,
  });
  const sessions = {
    second: draft("t-second", "2026-10-19T02:00:00.000Z"),
    first: draft("t-first", "2026-10-19T01:00:00.000Z"),
    blank: draft("t-blank", "2026-10-19T03:00:00.000Z"),
    sending: draft("t-sending", "2026-10-19T04:00:00.000Z", { promoted: true }),
    sent: draft("t-sent", "2026-10-19T05:00:00.000Z"),
    elsewhere: draft("t-elsewhere", "2026-10-19T06:00:00.000Z", { worktreePath: "/repo" }),
    otherProject: draft("t-other", "2026-10-19T07:00:00.000Z", {
      projectId: ProjectId.make("other"),
    }),
  };
  const options = (activeDraftId: string | null) => ({
    activeDraftId,
    sentThreadIds: new Set(["t-sent"]),
    hasContent: (draftId: string) => draftId !== "blank",
  });

  it("lists the workspace's unsent drafts that hold text, oldest first", () => {
    expect(draftsForWorkspace(sessions, workspace(), options(null))).toEqual([
      {
        draftId: "first",
        threadId: "t-first",
        createdAt: "2026-10-19T01:00:00.000Z",
        hasContent: true,
      },
      {
        draftId: "second",
        threadId: "t-second",
        createdAt: "2026-10-19T02:00:00.000Z",
        hasContent: true,
      },
    ]);
  });

  it("shows an empty draft only while it is open", () => {
    expect(
      draftsForWorkspace(sessions, workspace(), options("blank")).map((entry) => entry.draftId),
    ).toEqual(["first", "second", "blank"]);
  });
});

describe("routeNewThread", () => {
  const base = {
    isScratchProject: false,
    projectId,
    requestedWorktreePath: undefined,
    currentWorktreePath: null,
    workspaces: [workspace()],
  };

  it("keeps projectless chats and unrelated explicit worktrees upstream", () => {
    expect(routeNewThread({ ...base, isScratchProject: true })).toEqual({ kind: "upstream" });
    expect(routeNewThread({ ...base, requestedWorktreePath: "/elsewhere" })).toEqual({
      kind: "upstream",
    });
  });

  it("stays in the workspace being viewed, otherwise asks for one", () => {
    expect(routeNewThread({ ...base, currentWorktreePath: "/worktrees/repo/oslo/" })).toEqual({
      kind: "workspace",
      workspace: workspace(),
    });
    expect(routeNewThread(base)).toEqual({ kind: "choose-workspace" });
    expect(
      routeNewThread({
        ...base,
        currentWorktreePath: "/worktrees/repo/oslo",
        workspaces: [workspace({ status: "archived" })],
      }),
    ).toEqual({ kind: "choose-workspace" });
  });

  it("gives two workspaces in one project separate draft slots", () => {
    expect(workspaceDraftSlot(workspace())).not.toEqual(
      workspaceDraftSlot(workspace({ id: WorkspaceId.make("ws-lima") })),
    );
  });
});

describe("accumulateWorkspaceLog", () => {
  it("restarts on a snapshot and appends otherwise", () => {
    const appended = accumulateWorkspaceLog("$ setup\n", { type: "append", text: "ok\n" });
    expect(appended).toBe("$ setup\nok\n");
    expect(accumulateWorkspaceLog(appended, { type: "snapshot", text: "$ archive\n" })).toBe(
      "$ archive\n",
    );
  });
});

describe("neighbourAfterClose", () => {
  it("moves to the next tab, else the previous, else nowhere", () => {
    expect(neighbourAfterClose(["a", "b", "c"], "b")).toBe("c");
    expect(neighbourAfterClose(["a", "b", "c"], "c")).toBe("b");
    expect(neighbourAfterClose(["a"], "a")).toBeNull();
  });
});

describe("workspace activity", () => {
  it("uses the newest turn end, else the creation time", () => {
    const created = { createdAt: "2026-10-19T00:00:00.000Z", lastTurnAt: null };
    const run = (requestedAt: string, completedAt: string | null) => ({
      createdAt: created.createdAt,
      latestRun: { requestedAt, completedAt },
    });
    expect(workspaceLastActivity(created, [])).toBe(created.createdAt);
    expect(
      workspaceLastActivity(created, [
        run("2026-10-19T01:00:00.000Z", "2026-10-19T02:00:00.000Z"),
        run("2026-10-19T04:00:00.000Z", "2026-10-19T05:00:00.000Z"),
      ]),
    ).toBe("2026-10-19T05:00:00.000Z");
  });

  it("holds a working chat at the time its turn was asked for", () => {
    const created = { createdAt: "2026-10-19T00:00:00.000Z", lastTurnAt: null };
    expect(
      workspaceLastActivity(created, [
        {
          createdAt: created.createdAt,
          latestRun: { requestedAt: "2026-10-19T03:00:00.000Z", completedAt: null },
        },
        { createdAt: created.createdAt, latestRun: null },
      ]),
    ).toBe("2026-10-19T03:00:00.000Z");
  });

  it("keeps the remembered turn of an archived or deleted chat", () => {
    const remembered = {
      createdAt: "2026-10-19T00:00:00.000Z",
      lastTurnAt: "2026-10-19T06:00:00.000Z",
    };
    const live = (completedAt: string) => ({
      createdAt: remembered.createdAt,
      latestRun: { requestedAt: remembered.createdAt, completedAt },
    });
    expect(workspaceLastActivity(remembered, [])).toBe("2026-10-19T06:00:00.000Z");
    expect(workspaceLastActivity(remembered, [live("2026-10-19T02:00:00.000Z")])).toBe(
      "2026-10-19T06:00:00.000Z",
    );
    expect(workspaceLastActivity(remembered, [live("2026-10-19T07:00:00.000Z")])).toBe(
      "2026-10-19T07:00:00.000Z",
    );
  });

  it("drops the ago suffix", () => {
    expect(compactRelativeTime("3h ago")).toBe("3h");
    expect(compactRelativeTime("just now")).toBe("now");
  });
});

describe("formatIssueForPrompt", () => {
  const issue = { number: 12, title: "Crash on start", url: "https://example.com/12" };

  it("fences the issue and leaves a blank line to keep typing after", () => {
    expect(formatIssueForPrompt({ ...issue, body: "Steps\n" })).toBe(
      "```md\n## [#12: Crash on start](https://example.com/12)\n\nSteps\n```\n\nIf you open a pull request, put `Closes #12` in its description.\n\n",
    );
  });

  it("outgrows the body's own fences", () => {
    const formatted = formatIssueForPrompt({ ...issue, body: "```ts\nboom()\n```" });
    expect(formatted.startsWith("````md\n")).toBe(true);
    expect(formatted).toContain("\nboom()\n```\n````\n\n");
  });
});

describe("matchHashReferences", () => {
  const items = [
    { number: 12, title: "Crash on start" },
    { number: 120, title: "Docs" },
    { number: 3, title: "Login crash" },
  ];

  it("matches a number's start and puts the exact number first", () => {
    expect(matchHashReferences(items, "12", 10).map((item) => item.number)).toEqual([12, 120]);
  });

  it("matches titles otherwise, newest first", () => {
    expect(matchHashReferences(items, "crash", 10).map((item) => item.number)).toEqual([12, 3]);
  });
});

describe("workspaceIssueNumbers", () => {
  it("shows the issue it was started for only while that branch is checked out", () => {
    const started = workspace({
      branch: "fork/fix-login",
      linkedIssueNumber: 12,
      linkedIssueBranch: "fork/fix-login",
      closingIssueNumbers: [12, 14],
    });
    expect(workspaceIssueNumbers(started)).toEqual([12, 14]);
    expect(
      workspaceIssueNumbers({ ...started, branch: "someone-elses-pr", closingIssueNumbers: [3] }),
    ).toEqual([3]);
  });
});

describe("workspaceListEntries", () => {
  const stack = {
    tracked: "local" as const,
    number: null,
    trunk: "main",
    layers: [
      { branch: "schema", pullRequest: { number: 1, state: "merged" as const, isDraft: false } },
      { branch: "auth", pullRequest: { number: 2, state: "open" as const, isDraft: false } },
      { branch: "api", pullRequest: { number: 3, state: "open" as const, isDraft: false } },
      { branch: "ui", pullRequest: null },
    ],
  };
  const named = (name: string, branch: string, stacked = true) =>
    workspace({ id: WorkspaceId.make(`ws-${name}`), name, branch, stack: stacked ? stack : null });

  it("gathers a stack where its most recent layer sits, keeping an open parent without a workspace", () => {
    const api = named("lima", "api");
    const other = named("rome", "fix", false);
    const entries = workspaceListEntries([api, other, named("oslo", "ui")]);
    expect(entries.map((entry) => entry.type)).toEqual(["stack", "workspace"]);
    const rows = entries[0]?.type === "stack" ? entries[0].rows : [];
    expect(
      rows.map((row) => (row.type === "workspace" ? row.workspace.name : row.layer.branch)),
    ).toEqual(["auth", "lima", "oslo"]);
  });

  it("keeps a workspace that switched off its stack's branch until the stack is read again", () => {
    const entries = workspaceListEntries([named("rome", "elsewhere"), named("lima", "api")]);
    expect(entries.map((entry) => entry.type)).toEqual(["workspace", "stack"]);
  });
});
