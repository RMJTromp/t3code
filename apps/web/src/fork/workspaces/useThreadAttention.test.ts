import { EnvironmentId, ProviderInstanceId, RunId, ThreadId } from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import { hasBackgroundCommand, isChatWorking, resolveThreadAttention } from "./useThreadAttention";

const VISITED = "2026-11-01T00:00:00.000Z";
const COMPLETED = "2026-11-01T00:05:00.000Z";

type AttentionThread = Parameters<typeof resolveThreadAttention>[0];

function chat(
  overrides: {
    runtimeStatus?: "running" | "idle" | "preparing" | "completed" | "failed" | null;
    blockedOnThreadWait?: boolean;
    remoteWorking?: boolean;
    hasPendingApprovals?: boolean;
    hasPendingUserInput?: boolean;
    pendingSubagentRequest?: "approval" | "user_input" | null;
    latestRun?: AttentionThread["latestRun"];
    latestRunBackgroundWake?: boolean;
    relationshipToParent?: "fork" | "subagent" | null;
    sideChat?: boolean;
    workflowStep?: boolean;
    delegatedFrom?: AttentionThread["delegatedFrom"];
    pendingBackgroundTasks?: ReadonlyArray<{
      taskId?: string;
      kind: "subagent" | "command" | "monitor" | "background_task";
      awaited?: true;
    }>;
  } = {},
): AttentionThread {
  const pendingBackgroundTasks = (overrides.pendingBackgroundTasks ?? []).map((task, index) => ({
    taskId: task.taskId ?? `task-${index}`,
    kind: task.kind,
    ...(task.awaited === true ? { awaited: true as const } : {}),
  }));
  return {
    hasPendingApprovals: overrides.hasPendingApprovals ?? false,
    hasPendingUserInput: overrides.hasPendingUserInput ?? false,
    hasActionableProposedPlan: false,
    interactionMode: "default",
    pendingSubagentRequest: overrides.pendingSubagentRequest ?? null,
    pendingGuestMessageCount: 0,
    runtime:
      overrides.runtimeStatus == null
        ? null
        : {
            status: overrides.runtimeStatus,
            activeRunId: overrides.runtimeStatus === "running" ? RunId.make("run-1") : null,
            providerInstanceId: ProviderInstanceId.make("codex"),
            providerName: null,
            lastError: null,
            updatedAt: COMPLETED,
          },
    blockedOnThreadWait: overrides.blockedOnThreadWait ?? false,
    remoteWorking: overrides.remoteWorking ?? false,
    latestRun:
      overrides.latestRun !== undefined
        ? overrides.latestRun
        : {
            runId: RunId.make("run-1"),
            status: "completed",
            requestedAt: VISITED,
            startedAt: VISITED,
            completedAt: COMPLETED,
            assistantMessageId: null,
          },
    lineage: {
      parentThreadId: overrides.relationshipToParent ? ThreadId.make("parent-1") : null,
      relationshipToParent: overrides.relationshipToParent ?? null,
      ...(overrides.sideChat ? { sideChat: true } : {}),
      ...(overrides.workflowStep ? { workflowStep: true } : {}),
    },
    delegatedFrom: overrides.delegatedFrom ?? null,
    pendingBackgroundTasks,
    source: {
      latestRunBackgroundWake: overrides.latestRunBackgroundWake ?? false,
      pendingBackgroundTasks,
    },
  };
}

describe("chat activity", () => {
  it("counts setup and waiting on a subagent as working", () => {
    expect(isChatWorking(chat({ runtimeStatus: "preparing" }))).toBe(true);
    expect(isChatWorking(chat({ runtimeStatus: "running", blockedOnThreadWait: true }))).toBe(true);
    // The turn ended while a background subagent runs on.
    expect(
      isChatWorking(
        chat({ runtimeStatus: "idle", pendingBackgroundTasks: [{ kind: "subagent" }] }),
      ),
    ).toBe(true);
  });

  it("shows a background command or active monitor as running, excluding post-check PR watches", () => {
    const awaiting = chat({
      runtimeStatus: "idle",
      pendingBackgroundTasks: [{ kind: "command", awaited: true }],
    });
    expect(isChatWorking(awaiting)).toBe(false);
    expect(hasBackgroundCommand(awaiting)).toBe(true);
    expect(
      hasBackgroundCommand(
        chat({
          pendingBackgroundTasks: [
            { taskId: "pull-request-watch:github.com/org/repo#1", kind: "monitor" },
          ],
        }),
      ),
    ).toBe(false);
    expect(
      hasBackgroundCommand(
        chat({
          pendingBackgroundTasks: [
            { taskId: "pull-request-watch:github.com/org/repo#1", kind: "monitor", awaited: true },
          ],
        }),
      ),
    ).toBe(true);
    expect(hasBackgroundCommand(chat())).toBe(false);
  });
});

describe("resolveThreadAttention", () => {
  it("marks a finished top-level chat unread when nothing is holding it", () => {
    expect(resolveThreadAttention(chat(), [], { lastVisitedAt: VISITED })).toEqual({
      working: false,
      unread: true,
      needsInput: false,
      commandRunning: false,
    });
  });

  it("suppresses unread while waiting on commands, subagents, monitor wakes, or active subagents needing approval", () => {
    const cases = [
      chat({ runtimeStatus: "idle", pendingBackgroundTasks: [{ kind: "subagent" }] }),
      chat({ runtimeStatus: "idle", pendingBackgroundTasks: [{ kind: "command", awaited: true }] }),
      chat({ runtimeStatus: "completed", pendingBackgroundTasks: [{ kind: "command" }] }),
      chat({ runtimeStatus: "running", blockedOnThreadWait: true }),
      chat({ remoteWorking: true }),
      chat({
        latestRunBackgroundWake: true,
        pendingBackgroundTasks: [{ kind: "monitor" }],
      }),
    ];
    for (const thread of cases) {
      expect(resolveThreadAttention(thread, [], { lastVisitedAt: VISITED }).unread).toBe(false);
    }

    // Live child subagent keeps the parent working and not unread.
    const liveChild = chat({
      relationshipToParent: "subagent",
      runtimeStatus: "running",
      latestRun: null,
    });
    expect(resolveThreadAttention(chat(), [liveChild], { lastVisitedAt: VISITED })).toEqual({
      working: true,
      unread: false,
      needsInput: false,
      commandRunning: false,
    });

    // Running child subagent blocked on approval still holds parent unread off.
    const childWaitingApproval = chat({
      relationshipToParent: "subagent",
      runtimeStatus: "running",
      hasPendingApprovals: true,
      latestRun: null,
    });
    expect(
      resolveThreadAttention(chat({ pendingSubagentRequest: "approval" }), [childWaitingApproval], {
        lastVisitedAt: VISITED,
      }).unread,
    ).toBe(false);

    // Subagent running a background command keeps the parent not unread and shows commandRunning.
    const childWithCommand = chat({
      relationshipToParent: "subagent",
      pendingBackgroundTasks: [{ kind: "command" }],
    });
    expect(resolveThreadAttention(chat(), [childWithCommand], { lastVisitedAt: VISITED })).toEqual({
      working: false,
      unread: false,
      needsInput: false,
      commandRunning: true,
    });
  });

  it("reports needsInput for pending questions on the chat or its subagents and suppresses unread", () => {
    expect(
      resolveThreadAttention(chat({ hasPendingUserInput: true }), [], { lastVisitedAt: VISITED }),
    ).toEqual({
      working: false,
      unread: false,
      needsInput: true,
      commandRunning: false,
    });

    expect(
      resolveThreadAttention(chat({ pendingSubagentRequest: "user_input" }), [], {
        lastVisitedAt: VISITED,
      }),
    ).toEqual({
      working: false,
      unread: false,
      needsInput: true,
      commandRunning: false,
    });

    const childAsking = chat({
      relationshipToParent: "subagent",
      runtimeStatus: "running",
      hasPendingUserInput: true,
      latestRun: null,
    });
    expect(resolveThreadAttention(chat(), [childAsking], { lastVisitedAt: VISITED })).toEqual({
      working: false,
      unread: false,
      needsInput: true,
      commandRunning: false,
    });
  });

  it("never marks subagents, side chats, workflow steps, or remote delegated tasks unread", () => {
    const nonTopLevel = [
      chat({ relationshipToParent: "subagent" }),
      chat({ sideChat: true }),
      chat({ workflowStep: true }),
      chat({
        delegatedFrom: {
          environmentId: EnvironmentId.make("env-a"),
          threadId: ThreadId.make("parent-1"),
          title: "Parent",
        },
      }),
    ];
    for (const thread of nonTopLevel) {
      expect(resolveThreadAttention(thread, [], { lastVisitedAt: VISITED }).unread).toBe(false);
    }
  });

  it("keeps a skipped waiting turn non-unread and marks a newer completed turn unread immediately", () => {
    expect(
      resolveThreadAttention(chat(), [], {
        lastVisitedAt: VISITED,
        skippedCompletedAt: COMPLETED,
      }).unread,
    ).toBe(false);

    expect(
      resolveThreadAttention(
        chat({
          latestRun: {
            runId: RunId.make("run-2"),
            status: "completed",
            requestedAt: VISITED,
            startedAt: VISITED,
            completedAt: "2026-11-01T00:06:00.000Z",
            assistantMessageId: null,
          },
        }),
        [],
        {
          lastVisitedAt: VISITED,
          skippedCompletedAt: COMPLETED,
        },
      ).unread,
    ).toBe(true);
  });
});
