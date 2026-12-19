import {
  FORK_WORKSPACE_WS_METHODS,
  WorkspaceError,
  type Workspace,
  type WorkspaceCommand,
  type WorkspaceRefInput,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Stream from "effect/Stream";

import * as ProcessRunner from "../../processRunner.ts";
import * as InboxService from "../inbox/InboxService.ts";
import { GhStackInstallLayer } from "./ghStackInstall.ts";
import * as WorkspaceService from "./WorkspaceService.ts";
import * as WorkspaceStore from "./WorkspaceStore.ts";

export const ForkWorkspaceLayer = Layer.merge(WorkspaceService.layer, GhStackInstallLayer).pipe(
  Layer.provideMerge(InboxService.layer),
  Layer.provide(WorkspaceStore.layer),
  Layer.provide(ProcessRunner.layer),
);

/** Transport only: decode, call one service method, let the typed error through. */
export const makeForkWorkspaceHandlers = Effect.gen(function* () {
  const workspaces = yield* WorkspaceService.WorkspaceService;
  // Optional, so upstream tests that stub only the workspace service still build these handlers.
  const inbox = yield* Effect.serviceOption(InboxService.InboxService);
  const noInbox = new WorkspaceError({
    reason: "invalid-state",
    message: "This server has no GitHub inbox.",
  });
  const withWorkspace = Effect.map((workspace: Workspace) => ({ workspace }));
  return {
    [FORK_WORKSPACE_WS_METHODS.forkWorkspacesCommand]: (command: WorkspaceCommand) => {
      switch (command.type) {
        case "create":
          return workspaces.create(command).pipe(withWorkspace);
        case "archive":
          return workspaces.archive(command).pipe(withWorkspace);
        case "unarchive":
          return workspaces.unarchive(command.workspaceId).pipe(withWorkspace);
        case "retry":
          return workspaces.retry(command.workspaceId).pipe(withWorkspace);
        case "runScript":
          return workspaces.runProjectScript(command).pipe(withWorkspace);
        case "linkItem":
          return workspaces.linkItem(command);
        case "updateFromBase":
          return workspaces.updateFromBase(command.workspaceId).pipe(
            Effect.map(({ workspace, outcome, pushed, agentThreadId, mergeSource, stacked }) => ({
              workspace,
              update: outcome,
              pushed,
              stacked,
              ...(agentThreadId === null ? {} : { agentThreadId }),
              ...(mergeSource === null ? {} : { mergeSource }),
            })),
          );
        case "trackStack":
          return workspaces.trackStack(command.workspaceId).pipe(withWorkspace);
        case "setProjectScripts":
          return workspaces.setProjectScripts(command.scripts).pipe(Effect.as({ workspace: null }));
        case "listIssues":
          return workspaces
            .listIssues(command)
            .pipe(Effect.map((issues) => ({ workspace: null, issues })));
        case "listPullRequests":
          return workspaces
            .listPullRequests(command)
            .pipe(Effect.map((pullRequests) => ({ workspace: null, pullRequests })));
        case "readIssue":
          return workspaces
            .readIssue(command)
            .pipe(Effect.map((issue) => ({ workspace: null, issues: [issue] })));
        case "startIssue":
          return Option.isNone(inbox)
            ? Effect.fail(noInbox)
            : inbox.value
                .startIssue(command)
                .pipe(Effect.map((issueMove) => ({ workspace: null, issueMove })));
        case "inbox":
          return Option.isNone(inbox)
            ? Effect.fail(noInbox)
            : inbox.value
                .read(command)
                .pipe(Effect.map((result) => ({ workspace: null, inbox: result })));
        case "inboxSeen":
          return Option.isNone(inbox)
            ? Effect.fail(noInbox)
            : inbox.value.markSeen(command).pipe(Effect.as({ workspace: null }));
      }
    },
    [FORK_WORKSPACE_WS_METHODS.forkSubscribeWorkspaces]: () =>
      Option.isNone(inbox)
        ? workspaces.stream
        : workspaces.stream.pipe(
            Stream.zipLatestWith(inbox.value.counts, (state, counts) => ({
              ...state,
              inbox: counts,
            })),
          ),
    [FORK_WORKSPACE_WS_METHODS.forkSubscribeWorkspaceLog]: (input: WorkspaceRefInput) =>
      workspaces.logStream(input.workspaceId),
  } as const;
});
