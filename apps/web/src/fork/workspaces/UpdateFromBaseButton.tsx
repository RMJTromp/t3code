import {
  workspaceMergePrompt,
  workspaceStackRebasePrompt,
  type EnvironmentId,
  type Workspace,
  type WorkspaceError,
} from "@t3tools/contracts";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import { ArrowDownIcon, LayersIcon, TriangleAlertIcon } from "lucide-react";
import { useState } from "react";

import { Button } from "../../components/ui/button";
import { toastManager } from "../../components/ui/toast";
import { Tooltip, TooltipPopup, TooltipTrigger } from "../../components/ui/tooltip";
import { useComposerDraftStore } from "../../composerDraftStore";
import { useAtomCommand } from "../../state/use-atom-command";
import { forkWorkspaceEnvironment } from "./state";
import { useOpenWorkspace } from "./useOpenWorkspace";

const asWorkspaceError = (cause: unknown): WorkspaceError | null =>
  typeof cause === "object" && cause !== null && "_tag" in cause && cause._tag === "WorkspaceError"
    ? (cause as WorkspaceError)
    : null;

/**
 * Pulls what others pushed to the branch, then merges origin's latest target branch. A merge
 * that conflicts is undone on the server and handed to an agent in a new chat of the workspace.
 */
function useUpdateFromBase() {
  const command = useAtomCommand(forkWorkspaceEnvironment.command, { reportFailure: false });
  const { newChat, openThread } = useOpenWorkspace();
  return async (environmentId: EnvironmentId, workspace: Workspace) => {
    const result = await command({
      environmentId,
      input: { type: "updateFromBase", workspaceId: workspace.id },
    });
    if (isAtomCommandInterrupted(result)) return;
    const baseRef =
      (result._tag === "Success" ? result.value.workspace?.baseRef : workspace.baseRef) ??
      "the target branch";
    if (result._tag !== "Success") {
      const error = asWorkspaceError(squashAtomCommandFailure(result));
      toastManager.add({
        type: error?.reason === "agents-running" ? "warning" : "error",
        title: `Couldn't update ${workspace.name}`,
        description: error?.message,
      });
      return;
    }
    if (result.value.update === "up-to-date") {
      toastManager.add({ type: "info", title: `${workspace.name} is up to date` });
      return;
    }
    if (result.value.stacked === true) {
      const parent = `origin/${baseRef}`;
      if (result.value.update === "updated") {
        toastManager.add({
          type: "success",
          title: `Rebased ${workspace.branch ?? workspace.name} onto ${parent}`,
          description:
            result.value.pushed === true
              ? "Its pull request is updated."
              : "It has unpushed commits, so it wasn't pushed.",
        });
        return;
      }
      if (result.value.agentThreadId !== undefined) {
        await openThread(environmentId, result.value.agentThreadId);
        toastManager.add({
          type: "info",
          title: `${parent} conflicts with ${workspace.branch ?? workspace.name}`,
          description: "An agent is rebasing it in the background.",
        });
        return;
      }
      const opened = await newChat(environmentId, workspace);
      if (opened === null) return;
      useComposerDraftStore.getState().setPrompt(
        opened.draftId,
        workspaceStackRebasePrompt({
          branch: workspace.branch ?? workspace.name,
          parent: baseRef,
          push: false,
          autonomous: false,
        }),
      );
      toastManager.add({
        type: "info",
        title: `${parent} conflicts with ${workspace.branch ?? workspace.name}`,
        description: "Send the prompt in the new chat to have an agent rebase it.",
      });
      return;
    }
    if (result.value.update === "updated") {
      const pulled = (workspace.behindRemoteBy ?? 0) > 0;
      const merged = (workspace.behindBy ?? 0) > 0;
      toastManager.add({
        type: "success",
        title:
          pulled && merged
            ? `Pulled ${workspace.name} and merged origin/${baseRef} into it`
            : pulled
              ? `Pulled the latest ${workspace.name}`
              : `Merged origin/${baseRef} into ${workspace.name}`,
        ...(result.value.pushed === true ? { description: "Pushed to its pull request." } : {}),
      });
      return;
    }
    const source = result.value.mergeSource ?? { remote: "origin", branch: baseRef };
    const sourceRef = `${source.remote}/${source.branch}`;
    const agentThreadId = result.value.agentThreadId;
    if (agentThreadId !== undefined) {
      await openThread(environmentId, agentThreadId);
      toastManager.add({
        type: "info",
        title: `${sourceRef} conflicts with ${workspace.name}`,
        description: "An agent is merging it in the background.",
      });
      return;
    }
    // No chat to copy a model from: the prompt waits in a draft for the user to send.
    const opened = await newChat(environmentId, workspace);
    if (opened === null) return;
    useComposerDraftStore
      .getState()
      .setPrompt(opened.draftId, workspaceMergePrompt(source, { push: false, autonomous: false }));
    toastManager.add({
      type: "info",
      title: `${sourceRef} conflicts with ${workspace.name}`,
      description: "Send the prompt in the new chat to have an agent merge it.",
    });
  };
}

const commits = (count: number) => `${count} ${count === 1 ? "commit" : "commits"}`;

/** What the branch lacks from its own remote and from origin's target branch. */
function behindLabel(workspace: Workspace): string | null {
  if (workspace.stack?.tracked === "local") return stackBehindLabel(workspace);
  const remote = workspace.behindRemoteBy ?? 0;
  const base = workspace.behindBy ?? 0;
  const parts = [
    ...(remote > 0 ? [`${commits(remote)} pushed to this branch by someone else`] : []),
    ...(base > 0 ? [`${commits(base)} new on origin/${workspace.baseRef}`] : []),
  ];
  if (parts.length === 0) return null;
  const action =
    remote > 0 && base > 0 ? "pull and merge them in" : remote > 0 ? "pull them" : "merge them in";
  return `${parts.join(", ")}. Click to ${action}.`;
}

function stackBehindLabel(workspace: Workspace): string | null {
  if (workspace.diverged) {
    return `${workspace.branch} and its remote both have commits the other lacks. Reconcile them before it can be rebased.`;
  }
  const base = workspace.behindBy ?? 0;
  const remote = workspace.behindRemoteBy ?? 0;
  if (base === 0 && remote === 0) return null;
  const parts = [
    ...(base > 0 ? [`${commits(base)} new on origin/${workspace.baseRef}`] : []),
    ...(remote > 0 ? [`${commits(remote)} pushed to this branch by someone else`] : []),
  ];
  return `${parts.join(", ")}. Click to rebase onto origin/${workspace.baseRef}.`;
}

/** Shows how far the branch trails its own remote and origin's target branch; a click updates it. */
export function UpdateFromBaseButton({
  environmentId,
  workspace,
}: {
  environmentId: EnvironmentId;
  workspace: Workspace;
}) {
  const updateFromBase = useUpdateFromBase();
  const [updating, setUpdating] = useState(false);
  const behindBy = (workspace.behindBy ?? 0) + (workspace.behindRemoteBy ?? 0);
  const label = behindLabel(workspace);
  if (label === null || workspace.status !== "ready") return null;
  return (
    <Tooltip>
      <TooltipTrigger
        render={
          <Button
            size="micro"
            variant="ghost-muted"
            aria-label={label}
            disabled={updating}
            onClick={async () => {
              setUpdating(true);
              await updateFromBase(environmentId, workspace);
              setUpdating(false);
            }}
          />
        }
      >
        {workspace.diverged ? (
          <TriangleAlertIcon className="text-warning-foreground" />
        ) : (
          <>
            <ArrowDownIcon />
            <span className="tabular-nums">{behindBy}</span>
          </>
        )}
      </TooltipTrigger>
      <TooltipPopup side="top">{label}</TooltipPopup>
    </Tooltip>
  );
}

/** Has gh-stack track a stack that exists only on GitHub, so updates rebase it like one made here. */
export function TrackStackButton({
  environmentId,
  workspace,
}: {
  environmentId: EnvironmentId;
  workspace: Workspace;
}) {
  const command = useAtomCommand(forkWorkspaceEnvironment.command, { reportFailure: false });
  const [tracking, setTracking] = useState(false);
  if (workspace.stack?.tracked !== "github" || workspace.status !== "ready") return null;
  const label = "Track this stack with gh stack, so updates rebase it";
  return (
    <Tooltip>
      <TooltipTrigger
        render={
          <Button
            size="icon-xs"
            variant="ghost-muted"
            aria-label={label}
            disabled={tracking}
            onClick={async () => {
              setTracking(true);
              const result = await command({
                environmentId,
                input: { type: "trackStack", workspaceId: workspace.id },
              });
              setTracking(false);
              if (isAtomCommandInterrupted(result) || result._tag === "Success") return;
              toastManager.add({
                type: "error",
                title: "Couldn't track the stack",
                description: asWorkspaceError(squashAtomCommandFailure(result))?.message,
              });
            }}
          />
        }
      >
        <LayersIcon />
      </TooltipTrigger>
      <TooltipPopup side="top">{label}</TooltipPopup>
    </Tooltip>
  );
}
