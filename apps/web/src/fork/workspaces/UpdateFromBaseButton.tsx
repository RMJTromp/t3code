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
import { BrailleSpinner } from "./BrailleSpinner";
import { workspaceBranchLabel } from "./logic";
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
    const name = workspaceBranchLabel(workspace);
    if (result.value.stacked === true && result.value.update === "updated") {
      toastManager.add({
        type: "success",
        title:
          result.value.pushed === true
            ? `Rebased ${name} onto origin/${baseRef}`
            : `Pulled the latest ${workspace.name}`,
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
    const verb = result.value.stacked === true ? "rebase" : "merge";
    const agentThreadId = result.value.agentThreadId;
    if (agentThreadId !== undefined) {
      await openThread(environmentId, agentThreadId);
      toastManager.add({
        type: "info",
        title: `${sourceRef} conflicts with ${name}`,
        description: `An agent is resolving the ${verb} in the background.`,
      });
      return;
    }
    // No chat to copy a model from: the prompt waits in a draft for the user to send.
    const after = result.value.workspace ?? workspace;
    const next =
      after.baseRef !== null &&
      (source.remote !== "origin" || source.branch !== after.baseRef) &&
      (after.behindBy ?? 0) > 0
        ? { remote: "origin", branch: after.baseRef }
        : undefined;
    const opened = await newChat(environmentId, workspace);
    if (opened === null) return;
    useComposerDraftStore.getState().setPrompt(
      opened.draftId,
      result.value.stacked === true
        ? workspaceStackRebasePrompt({ branch: name, parent: source.branch, autonomous: false })
        : workspaceMergePrompt(source, {
            push: false,
            autonomous: false,
            ...(next === undefined ? {} : { next }),
          }),
    );
    toastManager.add({
      type: "info",
      title: `${sourceRef} conflicts with ${name}`,
      description: `Send the prompt in the new chat to have an agent ${verb} it.`,
    });
  };
}

const commits = (count: number) => `${count} ${count === 1 ? "commit" : "commits"}`;

/** What the branch lacks from its own remote and from origin's target branch. */
function behindLabel(workspace: Workspace): string | null {
  if (workspace.stack !== null) return stackBehindLabel(workspace);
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
  const remote = workspace.behindRemoteBy ?? 0;
  const base = workspace.behindBy ?? 0;
  if (workspace.diverged)
    return `${workspace.branch} and its remote have both changed. Reconcile them first.`;
  if (remote > 0 && base > 0 && workspace.baseRef !== null)
    return `${commits(remote)} on its remote and ${commits(base)} new on origin/${workspace.baseRef}. Click to pull and rebase.`;
  if (remote > 0) return `${commits(remote)} on its remote this branch lacks. Click to pull them.`;
  if (base === 0 || workspace.baseRef === null) return null;
  return `${commits(base)} new on origin/${workspace.baseRef}. Click to rebase onto it.`;
}

function syncLabel(workspace: Workspace, mergeAgentWorking: boolean): string | null {
  const sync = workspace.syncing;
  if (sync === null) return mergeAgentWorking ? "Resolving conflicts…" : null;
  const ref = `${sync.source.remote}/${sync.source.branch}`;
  if (sync.action === "pull") return `Pulling ${ref}…`;
  if (sync.action === "merge") return `Merging ${ref}…`;
  return `Rebasing onto ${ref}…`;
}

/**
 * Shows how far the branch trails its own remote and origin's target branch; a click updates it.
 * While a sync changes its files, or its merge chat resolves a conflict, it says so instead.
 */
export function UpdateFromBaseButton({
  environmentId,
  workspace,
  mergeAgentWorking,
}: {
  environmentId: EnvironmentId;
  workspace: Workspace;
  mergeAgentWorking: boolean;
}) {
  const updateFromBase = useUpdateFromBase();
  const { openThread } = useOpenWorkspace();
  const [updating, setUpdating] = useState(false);
  if (workspace.status !== "ready") return null;
  const syncing = syncLabel(workspace, mergeAgentWorking);
  if (syncing !== null) {
    const mergeAgentThreadId = workspace.syncing === null ? workspace.mergeAgentThreadId : null;
    return (
      <Tooltip>
        <TooltipTrigger
          render={
            mergeAgentThreadId === null ? (
              <span
                role="status"
                aria-label={syncing}
                className="relative inline-flex shrink-0 items-center px-1"
              />
            ) : (
              <Button
                size="micro"
                variant="ghost-muted"
                aria-label={syncing}
                onClick={() => void openThread(environmentId, mergeAgentThreadId)}
              />
            )
          }
        >
          <span aria-hidden className="inline-flex">
            <BrailleSpinner className="text-xs" />
          </span>
        </TooltipTrigger>
        <TooltipPopup side="top">{syncing}</TooltipPopup>
      </Tooltip>
    );
  }
  const behindBy = (workspace.behindBy ?? 0) + (workspace.behindRemoteBy ?? 0);
  const label = behindLabel(workspace);
  if (label === null) return null;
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
  const label = "Track with gh stack";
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
