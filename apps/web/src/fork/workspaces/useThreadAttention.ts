import {
  type EnvironmentThreadShell,
  threadRuntimeIsActive,
} from "@t3tools/client-runtime/state/models";
import { scopedThreadKey, scopeThreadRef } from "@t3tools/client-runtime/environment";
import type { OrchestrationV2PendingBackgroundTask } from "@t3tools/contracts";
import {
  isPullRequestWatchTask,
  monitorHoldsWakeCompletion,
} from "@t3tools/shared/orchestrationV2PendingBackgroundWork";
import { create } from "zustand";

import {
  hasUnseenCompletion,
  resolveThreadListStatus,
} from "@t3tools/client-runtime/state/thread-status";
import { resolveThreadLastVisitedAt } from "../../components/Sidebar.logic";
import { useUiStateStore } from "../../uiStateStore";
import { isUserChat } from "./logic";
import {
  advanceSkippedCompletions,
  hasHoldingPendingWork,
  type SkippedCompletionObservation,
} from "./notificationHold";

export interface ThreadAttention {
  readonly working: boolean;
  readonly unread: boolean;
  /** The chat (or one of its subagents) is waiting on the user to answer a question. */
  readonly needsInput: boolean;
  /** A command or monitor the agent left running in the background, such as one it awaits. */
  readonly commandRunning: boolean;
}

type ActivityInput = Parameters<typeof resolveThreadListStatus>[0] &
  Pick<EnvironmentThreadShell, "pendingBackgroundTasks">;

type WaitingInput = ActivityInput & {
  readonly source: Pick<
    EnvironmentThreadShell["source"],
    "latestRunBackgroundWake" | "pendingBackgroundTasks"
  >;
};

type AttentionInput = Parameters<typeof hasUnseenCompletion>[0] &
  WaitingInput &
  Parameters<typeof isUserChat>[0] &
  Pick<EnvironmentThreadShell, "delegatedFrom">;

interface SkippedCompletionsState {
  readonly skippedCompletedAtByKey: Readonly<Record<string, string>>;
}

const useSkippedCompletionsStore = create<SkippedCompletionsState>(() => ({
  skippedCompletedAtByKey: {},
}));

export function syncSkippedCompletions(
  observations: ReadonlyArray<SkippedCompletionObservation>,
): void {
  useSkippedCompletionsStore.setState((state) => {
    const next = advanceSkippedCompletions(state.skippedCompletedAtByKey, observations);
    return next === state.skippedCompletedAtByKey ? state : { skippedCompletedAtByKey: next };
  });
}

export function clearSkippedCompletion(key: string): void {
  useSkippedCompletionsStore.setState((state) => {
    if (state.skippedCompletedAtByKey[key] === undefined) return state;
    const { [key]: _removed, ...rest } = state.skippedCompletedAtByKey;
    return { skippedCompletedAtByKey: rest };
  });
}

export function resetSkippedCompletions(): void {
  useSkippedCompletionsStore.setState({ skippedCompletedAtByKey: {} });
}

/**
 * A turn, its setup, or a subagent still running. Upstream calls a turn blocked on a
 * subagent, or a thread parked on a background subagent, "waiting"; here that is working.
 */
export function isChatWorking(thread: ActivityInput): boolean {
  const status = resolveThreadListStatus(thread);
  return (
    status === "working" ||
    status === "preparing" ||
    (thread.runtime?.status === "running" && thread.blockedOnThreadWait === true) ||
    thread.pendingBackgroundTasks.some(
      (task) => task.kind === "subagent" || task.kind === "background_task",
    )
  );
}

function isBackgroundCommandTask(
  task: Pick<OrchestrationV2PendingBackgroundTask, "kind" | "taskId" | "awaited">,
): boolean {
  if (task.kind === "command") return true;
  if (task.kind !== "monitor") return false;
  return task.awaited === true || !isPullRequestWatchTask(task);
}

export function hasBackgroundCommand(thread: ActivityInput): boolean {
  return thread.pendingBackgroundTasks.some(isBackgroundCommandTask);
}

function hasPendingQuestion(
  thread: Pick<ActivityInput, "hasPendingUserInput" | "pendingSubagentRequest">,
): boolean {
  return thread.hasPendingUserInput || thread.pendingSubagentRequest === "user_input";
}

function isEntryActiveOrHolding(entry: WaitingInput): boolean {
  return (
    threadRuntimeIsActive(entry.runtime) ||
    entry.remoteWorking === true ||
    hasHoldingPendingWork(entry.pendingBackgroundTasks) ||
    monitorHoldsWakeCompletion(entry.source)
  );
}

/** Whether a chat (or its subagents) is still working or waiting on commands/subagents. */
export function isChatWaitingOnWork(
  thread: WaitingInput,
  subagents: ReadonlyArray<WaitingInput> = [],
): boolean {
  if (isEntryActiveOrHolding(thread)) return true;
  return subagents.some(isEntryActiveOrHolding);
}

/** The workspace's hidden merge chat is resolving a conflict. */
export function isMergeAgentWorking(
  threads: ReadonlyArray<WaitingInput & { readonly id: string }>,
  mergeAgentThreadId: string | null,
): boolean {
  return threads.some((thread) => thread.id === mergeAgentThreadId && isChatWaitingOnWork(thread));
}

export function resolveThreadAttention(
  thread: AttentionInput,
  subagents: ReadonlyArray<WaitingInput> = [],
  options: {
    readonly lastVisitedAt?: string | null | undefined;
    readonly skippedCompletedAt?: string | undefined;
  } = {},
): ThreadAttention {
  let working = isChatWorking(thread);
  let commandRunning = hasBackgroundCommand(thread);
  let needsInput = hasPendingQuestion(thread);
  let waiting = isEntryActiveOrHolding(thread);
  for (const child of subagents) {
    if (!working && isChatWorking(child)) working = true;
    if (!commandRunning && hasBackgroundCommand(child)) commandRunning = true;
    if (!needsInput && hasPendingQuestion(child)) needsInput = true;
    if (!waiting && isEntryActiveOrHolding(child)) waiting = true;
  }
  const completedAt = thread.latestRun?.completedAt ?? null;
  const skippedWaitingTurn = completedAt !== null && options.skippedCompletedAt === completedAt;
  const unread =
    isUserChat(thread) &&
    thread.delegatedFrom == null &&
    !waiting &&
    !needsInput &&
    !skippedWaitingTurn &&
    hasUnseenCompletion({
      ...thread,
      lastVisitedAt: options.lastVisitedAt,
    });
  return { working, unread, needsInput, commandRunning };
}

/** Top-level chat attention: unread only once main agent is done; working, questions, and commands also count subagents. */
export function useThreadAttention() {
  const localVisited = useUiStateStore((state) => state.threadLastVisitedAtById);
  const skippedCompletedAtByKey = useSkippedCompletionsStore(
    (state) => state.skippedCompletedAtByKey,
  );
  return (
    thread: EnvironmentThreadShell,
    subagents: ReadonlyArray<EnvironmentThreadShell> = [],
  ): ThreadAttention => {
    const key = scopedThreadKey(scopeThreadRef(thread.environmentId, thread.id));
    return resolveThreadAttention(thread, subagents, {
      lastVisitedAt: resolveThreadLastVisitedAt(thread.lastVisitedAt, localVisited[key]),
      skippedCompletedAt: skippedCompletedAtByKey[key],
    });
  };
}
