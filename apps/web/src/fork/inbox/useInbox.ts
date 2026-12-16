import type {
  EnvironmentId,
  InboxItem,
  InboxItemKind,
  InboxResult,
  InboxScope,
  InboxState,
  IssueState,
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
import { onIssueWritten } from "./issueWrites";
import { markItemSeen } from "./logic";

interface InboxAnswer {
  readonly target: InboxTarget;
  readonly result: InboxResult | null;
  readonly error: string | null;
}

// A store, not a Map: the React Compiler memoizes reads of untracked module state.
const useInboxCache = create<{
  readonly answers: Readonly<Record<string, InboxAnswer>>;
  readonly pending: Readonly<Record<string, true>>;
  readonly moves: ReadonlyArray<IssueMove>;
}>(() => ({ answers: {}, pending: {}, moves: [] }));

const reads = new Map<
  string,
  { readonly target: InboxTarget; readonly controller: AbortController }
>();

interface InboxProject {
  readonly environmentId: EnvironmentId;
  readonly projectId: ProjectId;
}

interface IssueMove {
  readonly project: InboxProject;
  readonly number: number;
  readonly issueState: IssueState;
}

interface InboxTarget extends InboxProject {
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

const ofProject = (project: InboxProject) => (other: InboxProject) =>
  other.environmentId === project.environmentId && other.projectId === project.projectId;

export function cachedIssue(project: InboxProject, number: number): InboxItem | undefined {
  return Object.values(useInboxCache.getState().answers)
    .filter(({ target }) => ofProject(project)(target))
    .flatMap(({ result }) => (result === null ? [] : [result]))
    .toSorted((left, right) => right.fetchedAt.localeCompare(left.fetchedAt))
    .flatMap(({ items }) => items)
    .find((item) => item.kind === "issue" && item.number === number);
}

function withMoves(answer: InboxAnswer, moves: ReadonlyArray<IssueMove>): InboxResult | null {
  const moving = moves.filter(({ project }) => ofProject(project)(answer.target));
  if (answer.result === null || moving.length === 0) return answer.result;
  const items = answer.result.items.map((item) => {
    const move = moving.findLast(({ number }) => item.kind === "issue" && item.number === number);
    return move === undefined
      ? item
      : { ...item, issueState: move.issueState, state: move.issueState.category };
  });
  return { ...answer.result, items };
}

/** Shows a move while it is written. One that fails just stops showing. */
export async function showIssueMove(
  move: IssueMove,
  write: () => Promise<boolean>,
): Promise<boolean> {
  useInboxCache.setState(({ moves }) => ({ moves: [...moves, move] }));
  const written = await write();
  if (written) {
    // These started before the write and would bring the old state back.
    for (const { target, controller } of reads.values()) {
      if (ofProject(move.project)(target)) controller.abort();
    }
  }
  useInboxCache.setState(({ answers, moves }) => ({
    moves: moves.filter((other) => other !== move),
    answers: !written
      ? answers
      : Object.fromEntries(
          Object.entries(answers).map(([key, answer]) => [
            key,
            { ...answer, result: withMoves(answer, [move]) },
          ]),
        ),
  }));
  return written;
}

export function useInbox(target: InboxTarget, enabled = true) {
  const { environmentId, projectId, scope, state } = target;
  const key = inboxKey(target);
  const answer = useInboxCache((cache) => cache.answers[key]);
  const pending = useInboxCache((cache) => cache.pending[key] === true);
  const moves = useInboxCache((cache) => cache.moves);
  const command = useAtomCommand(forkWorkspaceEnvironment.command, { reportFailure: false });
  const seenCommand = useAtomCommand(forkWorkspaceEnvironment.command, { reportFailure: false });

  const load = useEffectEvent((next: InboxTarget, refresh: boolean) => {
    const loadKey = inboxKey(next);
    reads.get(loadKey)?.controller.abort();
    const controller = new AbortController();
    reads.set(loadKey, { target: next, controller });
    setPending(loadKey, true);
    void command(
      {
        environmentId: next.environmentId,
        input: {
          type: "inbox",
          projectId: next.projectId,
          scope: next.scope,
          state: next.state,
          ...(refresh ? { refresh: true } : {}),
        },
      },
      { signal: controller.signal },
    ).then((result) => {
      if (reads.get(loadKey)?.controller === controller) {
        reads.delete(loadKey);
        setPending(loadKey, false);
      }
      if (controller.signal.aborted || isAtomCommandInterrupted(result)) return;
      const previous = useInboxCache.getState().answers[loadKey];
      const answer: InboxAnswer =
        result._tag === "Success"
          ? { target: next, result: result.value.inbox ?? null, error: null }
          : {
              target: next,
              result: previous?.result ?? null,
              error: failureMessage(squashAtomCommandFailure(result)),
            };
      useInboxCache.setState(({ answers }) => ({ answers: { ...answers, [loadKey]: answer } }));
    });
  });

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Reads the inbox from gh on the server whenever the project or filter changes.
  useEffect(() => {
    if (enabled) load({ environmentId, projectId, scope, state }, false);
  }, [enabled, environmentId, projectId, scope, state]);

  const refresh = () => {
    if (enabled) load({ environmentId, projectId, scope, state }, true);
  };
  useLiveRefresh(refresh, { key: `inbox:${key}`, intervalMs: 2 * 60_000, enabled });

  const onWritten = useEffectEvent((changed: EnvironmentId) => {
    if (changed === environmentId) refresh();
  });
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Subscribes to issue writes made elsewhere, such as the detail panel's state menu.
  useEffect(() => onIssueWritten(onWritten), []);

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
    result: enabled && answer !== undefined ? withMoves(answer, moves) : null,
    error: enabled ? (answer?.error ?? null) : null,
    isPending: enabled && (pending || answer === undefined),
    refresh,
    markSeen,
  };
}
