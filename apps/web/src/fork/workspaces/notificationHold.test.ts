import { EnvironmentId, RunId, ThreadId } from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import { describe, expect, it } from "vite-plus/test";

import {
  advanceSkippedCompletions,
  busySubagentOwnerIds,
  forkSuppressesCompletion,
  hasHoldingPendingWork,
  pendingTaskHoldsCompletion,
} from "./notificationHold";

const rawThread = (
  id: string,
  overrides: Partial<{
    archivedAt: string | null;
    parentThreadId: string | null;
    relationshipToParent: "fork" | "subagent" | null;
    sideChat: boolean;
    workflowStep: boolean;
    delegatedFrom: { environmentId: EnvironmentId; threadId: ThreadId; title: string } | null;
    status:
      | "idle"
      | "preparing"
      | "starting"
      | "queued"
      | "running"
      | "waiting"
      | "completed"
      | "failed";
    activeRunId: RunId | null;
    activityRunStatus: "preparing" | "starting" | "running" | "waiting" | null;
    blockedOnThreadWait: boolean;
    latestRunBackgroundWake: boolean;
    pendingBackgroundTasks: ReadonlyArray<{
      taskId: string;
      kind: "command" | "monitor" | "subagent" | "background_task";
      awaited?: true;
    }>;
  }> = {},
) => ({
  id: ThreadId.make(id),
  archivedAt: overrides.archivedAt != null ? DateTime.makeUnsafe(overrides.archivedAt) : null,
  lineage: {
    rootThreadId: ThreadId.make(overrides.parentThreadId ?? id),
    parentThreadId: overrides.parentThreadId ? ThreadId.make(overrides.parentThreadId) : null,
    relationshipToParent: overrides.relationshipToParent ?? null,
    ...(overrides.sideChat ? { sideChat: true } : {}),
    ...(overrides.workflowStep ? { workflowStep: true } : {}),
  },
  ...(overrides.delegatedFrom != null ? { delegatedFrom: overrides.delegatedFrom } : {}),
  status: overrides.status ?? "completed",
  activeRunId: overrides.activeRunId ?? null,
  activityRunStatus: overrides.activityRunStatus ?? null,
  blockedOnThreadWait: overrides.blockedOnThreadWait ?? false,
  latestRunBackgroundWake: overrides.latestRunBackgroundWake ?? false,
  pendingBackgroundTasks: overrides.pendingBackgroundTasks ?? [],
});

describe("pendingTaskHoldsCompletion", () => {
  it("holds completion for subagents, background tasks, commands, and awaited monitors", () => {
    expect(pendingTaskHoldsCompletion({ kind: "subagent" })).toBe(true);
    expect(pendingTaskHoldsCompletion({ kind: "background_task" })).toBe(true);
    expect(pendingTaskHoldsCompletion({ kind: "command" })).toBe(true);
    expect(pendingTaskHoldsCompletion({ kind: "command", awaited: true })).toBe(true);
    expect(pendingTaskHoldsCompletion({ kind: "monitor", awaited: true })).toBe(true);
    expect(pendingTaskHoldsCompletion({ kind: "monitor" })).toBe(false);
    expect(hasHoldingPendingWork([{ kind: "command" }])).toBe(true);
    expect(hasHoldingPendingWork([{ kind: "monitor" }])).toBe(false);
    expect(hasHoldingPendingWork([])).toBe(false);
  });
});

describe("busySubagentOwnerIds & forkSuppressesCompletion", () => {
  it("finds top-level owners of busy direct and nested subagents while ignoring idle, waiting, or archived children", () => {
    const threads = [
      rawThread("lead"),
      rawThread("child", { parentThreadId: "lead", relationshipToParent: "subagent" }),
      rawThread("grandchild", {
        parentThreadId: "child",
        relationshipToParent: "subagent",
        status: "running",
        activityRunStatus: "running",
      }),
      rawThread("waiting-owner"),
      rawThread("waiting-child", {
        parentThreadId: "waiting-owner",
        relationshipToParent: "subagent",
        status: "waiting",
        activityRunStatus: "waiting",
      }),
      rawThread("archived-owner"),
      rawThread("archived-child", {
        parentThreadId: "archived-owner",
        relationshipToParent: "subagent",
        archivedAt: "2026-11-01T00:00:00.000Z",
        status: "running",
      }),
      rawThread("cmd-owner"),
      rawThread("cmd-child", {
        parentThreadId: "cmd-owner",
        relationshipToParent: "subagent",
        pendingBackgroundTasks: [{ taskId: "cmd-1", kind: "command" }],
      }),
    ];
    expect(Array.from(busySubagentOwnerIds(threads)).toSorted()).toEqual(["cmd-owner", "lead"]);
  });

  it("suppresses completion for commands, subagents, busy child threads, and remote delegated tasks", () => {
    const busy = new Set([ThreadId.make("with-child")]);
    expect(
      forkSuppressesCompletion(
        rawThread("a", { pendingBackgroundTasks: [{ taskId: "cmd", kind: "command" }] }),
        busy,
      ),
    ).toBe(true);
    expect(forkSuppressesCompletion(rawThread("with-child"), busy)).toBe(true);
    expect(
      forkSuppressesCompletion(
        rawThread("blocked", { activeRunId: RunId.make("run-1"), blockedOnThreadWait: true }),
        busy,
      ),
    ).toBe(true);
    // Stale blockedOnThreadWait without an active run does not suppress.
    expect(
      forkSuppressesCompletion(
        rawThread("stale-blocked", { activeRunId: null, blockedOnThreadWait: true }),
        busy,
      ),
    ).toBe(false);
    expect(
      forkSuppressesCompletion(
        rawThread("remote", {
          delegatedFrom: {
            environmentId: EnvironmentId.make("env-a"),
            threadId: ThreadId.make("parent-1"),
            title: "Parent",
          },
        }),
        busy,
      ),
    ).toBe(true);
    expect(forkSuppressesCompletion(rawThread("idle"), busy)).toBe(false);
  });
});

describe("advanceSkippedCompletions", () => {
  const t1 = "2026-11-01T00:01:00.000Z";
  const t2 = "2026-11-01T00:02:00.000Z";

  it("never skips a normal completion that was not observed while waiting", () => {
    const previous = {};
    const next = advanceSkippedCompletions(previous, [
      { key: "a", waiting: false, completedAt: t1 },
    ]);
    expect(next).toBe(previous);
  });

  it("keeps a waiting turn skipped across wake handoffs and clears it as soon as a newer turn completes", () => {
    const held = advanceSkippedCompletions({}, [{ key: "a", waiting: true, completedAt: t1 }]);
    expect(held).toEqual({ a: t1 });

    // Background work clears before the wake run starts: same turn stays skipped (referential identity preserved).
    const cleared = advanceSkippedCompletions(held, [
      { key: "a", waiting: false, completedAt: t1 },
    ]);
    expect(cleared).toBe(held);

    // Wake run starts: completedAt becomes null, dropping the old entry.
    const waking = advanceSkippedCompletions(cleared, [
      { key: "a", waiting: true, completedAt: null },
    ]);
    expect(waking).toEqual({});

    // Final main-agent turn completes cleanly: not skipped.
    const done = advanceSkippedCompletions(waking, [{ key: "a", waiting: false, completedAt: t2 }]);
    expect(done).toEqual({});
  });
});
