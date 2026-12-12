import { scopedThreadKey, scopeThreadRef } from "@t3tools/client-runtime/environment";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/models";
import { useEffect } from "react";

import { useQuietThreadShells } from "../../state/entities";
import { isUserChat, subagentsByEnvironment } from "./logic";
import type { SkippedCompletionObservation } from "./notificationHold";
import {
  isChatWaitingOnWork,
  resetSkippedCompletions,
  syncSkippedCompletions,
} from "./useThreadAttention";

function observationsFromThreads(
  threads: ReadonlyArray<EnvironmentThreadShell>,
): ReadonlyArray<SkippedCompletionObservation> {
  const subagentsByEnv = subagentsByEnvironment(threads);
  const observations: Array<SkippedCompletionObservation> = [];
  for (const thread of threads) {
    if (thread.archivedAt !== null || !isUserChat(thread)) continue;
    const key = scopedThreadKey(scopeThreadRef(thread.environmentId, thread.id));
    observations.push({
      key,
      waiting: isChatWaitingOnWork(
        thread,
        subagentsByEnv.get(thread.environmentId)?.get(thread.id),
      ),
      completedAt: thread.latestRun?.completedAt ?? null,
    });
  }
  return observations;
}

/** Tracks turns that ended while waiting on commands/subagents so they never flash unread on wake handoff. */
export function ThreadCompletionHoldWatcher() {
  const threads = useQuietThreadShells();

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Syncs skipped waiting-turn timestamps from quiet thread shells into the hold store.
  useEffect(() => {
    syncSkippedCompletions(observationsFromThreads(threads));
  }, [threads]);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Clear in-memory holds if the workspace UI unmounts.
  useEffect(() => () => resetSkippedCompletions(), []);

  return null;
}
