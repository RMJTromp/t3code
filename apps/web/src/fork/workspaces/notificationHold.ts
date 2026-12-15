import type {
  OrchestrationV2PendingBackgroundTask,
  OrchestrationV2ThreadShell,
  ThreadId,
} from "@t3tools/contracts";
import {
  backgroundWorkHoldsCompletion,
  monitorHoldsWakeCompletion,
} from "@t3tools/shared/orchestrationV2PendingBackgroundWork";

import { owningUserChatIdFromMap } from "./logic";

const ACTIVE_SHELL_STATUSES = new Set<OrchestrationV2ThreadShell["status"]>([
  "preparing",
  "starting",
  "queued",
  "running",
]);

/**
 * Background work that means the agent is still waiting: all subagents, background tasks,
 * commands, and awaited monitors (reusing upstream's awaited rule for monitors).
 */
export function pendingTaskHoldsCompletion(
  task: Pick<OrchestrationV2PendingBackgroundTask, "kind" | "awaited">,
): boolean {
  return task.kind === "command" || backgroundWorkHoldsCompletion([task]);
}

export function hasHoldingPendingWork(
  tasks: ReadonlyArray<Pick<OrchestrationV2PendingBackgroundTask, "kind" | "awaited">> | undefined,
): boolean {
  return tasks?.some(pendingTaskHoldsCompletion) ?? false;
}

type RawThreadHoldInput = Pick<
  OrchestrationV2ThreadShell,
  | "id"
  | "archivedAt"
  | "lineage"
  | "delegatedFrom"
  | "status"
  | "activeRunId"
  | "activityRunStatus"
  | "blockedOnThreadWait"
  | "pendingBackgroundTasks"
  | "latestRunBackgroundWake"
>;

function isRawSubagentBusy(
  thread: Pick<
    RawThreadHoldInput,
    | "status"
    | "activeRunId"
    | "activityRunStatus"
    | "pendingBackgroundTasks"
    | "latestRunBackgroundWake"
  >,
): boolean {
  return (
    thread.activeRunId !== null ||
    (thread.activityRunStatus != null && thread.activityRunStatus !== "waiting") ||
    ACTIVE_SHELL_STATUSES.has(thread.status) ||
    hasHoldingPendingWork(thread.pendingBackgroundTasks) ||
    monitorHoldsWakeCompletion(thread)
  );
}

/** Top-level user chat ids with at least one busy unarchived descendant subagent. */
export function busySubagentOwnerIds<T extends RawThreadHoldInput>(
  threads: ReadonlyArray<T>,
): ReadonlySet<ThreadId> {
  const byId = new Map(threads.map((thread) => [thread.id, thread] as const));
  const owners = new Set<ThreadId>();
  for (const thread of threads) {
    if (thread.lineage.relationshipToParent !== "subagent" || thread.archivedAt !== null) continue;
    if (!isRawSubagentBusy(thread)) continue;
    const owner = owningUserChatIdFromMap(byId, thread.id);
    if (owner !== null) owners.add(owner);
  }
  return owners;
}

/**
 * Suppresses completion notifications (never approval/input alerts) when the thread is a
 * remote delegated subagent, a hidden merge chat, or is still waiting on background commands
 * or subagents.
 */
export function forkSuppressesCompletion(
  thread: Pick<
    RawThreadHoldInput,
    "id" | "delegatedFrom" | "activeRunId" | "blockedOnThreadWait" | "pendingBackgroundTasks"
  >,
  busySubagentOwners: ReadonlySet<ThreadId>,
  hiddenThreadIds: ReadonlySet<string> = new Set(),
): boolean {
  return (
    thread.delegatedFrom != null ||
    hiddenThreadIds.has(thread.id) ||
    busySubagentOwners.has(thread.id) ||
    (thread.activeRunId !== null && thread.blockedOnThreadWait === true) ||
    hasHoldingPendingWork(thread.pendingBackgroundTasks)
  );
}

export interface SkippedCompletionObservation {
  readonly key: string;
  readonly waiting: boolean;
  readonly completedAt: string | null;
}

/**
 * Remembers turns that ended while waiting on commands or subagents so they stay non-unread
 * across wake handoffs and never retroactively pop an unread dot when background work clears.
 */
export function advanceSkippedCompletions(
  previous: Readonly<Record<string, string>>,
  observations: ReadonlyArray<SkippedCompletionObservation>,
): Readonly<Record<string, string>> {
  const next: Record<string, string> = {};
  for (const { key, waiting, completedAt } of observations) {
    if (completedAt === null) continue;
    if (waiting || previous[key] === completedAt) {
      next[key] = completedAt;
    }
  }
  const nextKeys = Object.keys(next);
  if (
    nextKeys.length === Object.keys(previous).length &&
    nextKeys.every((key) => previous[key] === next[key])
  ) {
    return previous;
  }
  return next;
}
