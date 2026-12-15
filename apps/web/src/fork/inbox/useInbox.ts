import type {
  EnvironmentId,
  InboxItemKind,
  InboxResult,
  InboxScope,
  InboxState,
  ProjectId,
} from "@t3tools/contracts";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import { useEffect, useEffectEvent } from "react";
import { create } from "zustand";

import { useLiveRefresh } from "../../hooks/useLiveRefresh";
import { useAtomCommand } from "../../state/use-atom-command";
import { forkWorkspaceEnvironment } from "../workspaces/state";
import { markItemSeen } from "./logic";

interface InboxAnswer {
  readonly result: InboxResult | null;
  readonly error: string | null;
}

// A store, not a Map: the React Compiler memoizes reads of untracked module state.
const useInboxCache = create<{
  readonly answers: Readonly<Record<string, InboxAnswer>>;
  readonly pending: Readonly<Record<string, true>>;
}>(() => ({ answers: {}, pending: {} }));

interface InboxTarget {
  readonly environmentId: EnvironmentId;
  readonly projectId: ProjectId;
  readonly scope: InboxScope;
  readonly state: InboxState;
}

const inboxKey = ({ environmentId, projectId, scope, state }: InboxTarget) =>
  JSON.stringify([environmentId, projectId, scope, state]);

function setPending(key: string, pending: boolean) {
  useInboxCache.setState(({ pending: current }) => {
    const { [key]: _dropped, ...rest } = current;
    return { pending: pending ? { ...rest, [key]: true } : rest };
  });
}

function failureMessage(cause: unknown): string {
  return typeof cause === "object" && cause !== null && "message" in cause
    ? String(cause.message)
    : "The GitHub CLI could not be reached.";
}

export function useInbox(target: InboxTarget) {
  const { environmentId, projectId, scope, state } = target;
  const key = inboxKey(target);
  const answer = useInboxCache((cache) => cache.answers[key]);
  const pending = useInboxCache((cache) => cache.pending[key] === true);
  const command = useAtomCommand(forkWorkspaceEnvironment.command, { reportFailure: false });
  const seenCommand = useAtomCommand(forkWorkspaceEnvironment.command, { reportFailure: false });

  const load = useEffectEvent((next: InboxTarget, refresh: boolean) => {
    const loadKey = inboxKey(next);
    setPending(loadKey, true);
    void command({
      environmentId: next.environmentId,
      input: {
        type: "inbox",
        projectId: next.projectId,
        scope: next.scope,
        state: next.state,
        ...(refresh ? { refresh: true } : {}),
      },
    }).then((result) => {
      if (isAtomCommandInterrupted(result)) return;
      setPending(loadKey, false);
      const previous = useInboxCache.getState().answers[loadKey];
      const answer: InboxAnswer =
        result._tag === "Success"
          ? { result: result.value.inbox ?? null, error: null }
          : {
              result: previous?.result ?? null,
              error: failureMessage(squashAtomCommandFailure(result)),
            };
      useInboxCache.setState(({ answers }) => ({ answers: { ...answers, [loadKey]: answer } }));
    });
  });

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Reads the inbox from gh on the server whenever the project or filter changes.
  useEffect(() => {
    load({ environmentId, projectId, scope, state }, false);
  }, [environmentId, projectId, scope, state]);

  const refresh = () => load({ environmentId, projectId, scope, state }, true);
  useLiveRefresh(refresh, { key: `inbox:${key}`, intervalMs: 2 * 60_000 });

  const markSeen = (kind: InboxItemKind, number: number) => {
    useInboxCache.setState(({ answers }) => {
      const current = answers[key];
      if (current?.result == null) return { answers };
      return {
        answers: {
          ...answers,
          [key]: {
            ...current,
            result: { ...current.result, items: markItemSeen(current.result.items, kind, number) },
          },
        },
      };
    });
    void seenCommand({ environmentId, input: { type: "inboxSeen", projectId, kind, number } });
  };

  return {
    result: answer?.result ?? null,
    error: answer?.error ?? null,
    isPending: pending || answer === undefined,
    refresh,
    markSeen,
  };
}
