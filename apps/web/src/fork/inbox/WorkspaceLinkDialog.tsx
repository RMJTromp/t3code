import {
  ISSUE_IN_PROGRESS,
  ISSUE_TODO,
  IssueTrackerKind,
  type PullRequestLinkResult,
  type Workspace,
  type WorkspaceId,
} from "@t3tools/contracts";
import { CheckIcon, LayersIcon, Link2OffIcon, PlusIcon } from "lucide-react";
import { useState } from "react";

import { issuePanelReference } from "../../components/issue/useIssueIntentPrefetch";
import { Command, CommandInput, CommandItem, CommandList } from "../../components/ui/command";
import { Dialog, DialogPopup, DialogTitle } from "../../components/ui/dialog";
import { PickerRowContent } from "../../components/ui/picker-row-content";
import { toastManager } from "../../components/ui/toast";
import { appAtomRegistry } from "../../rpc/atomRegistry";
import { issueEnvironment, refreshIssueLists } from "../../state/issues";
import { useAtomCommand } from "../../state/use-atom-command";
import { formatRelativeTimeLabel } from "../../timestampFormat";
import {
  closeWorkspaceDialog,
  openNewWorkspaceDialog,
  type WorkspaceLinkTarget,
} from "../workspaces/dialogStore";
import {
  compactRelativeTime,
  threadsForWorkspace,
  workspaceBranchLabel,
  workspaceLastActivity,
} from "../workspaces/logic";
import { forkWorkspaceEnvironment, useEnvironmentWorkspaces } from "../workspaces/state";
import { useThreadShells } from "../workspaces/useThreadShells";
import { isLinkedByHand, newWorkspaceSeedFor, workspaceForItem, workspaceWorkLabel } from "./logic";

const NEW_WORKSPACE = "new-workspace";
const UNLINK = "unlink";
const PULL_REQUEST_LINK_NOTES: Record<
  PullRequestLinkResult["outcome"],
  (pullRequestNumber: number) => string
> = {
  linked: (number) => `Linked to PR #${number}.`,
  unlinked: (number) => `Unlinked from PR #${number}.`,
  "link-failed": (number) => `Could not link it to PR #${number}.`,
  "unlink-failed": (number) => `Could not unlink it from PR #${number}.`,
};

function chatCountLabel(count: number): string {
  if (count === 0) return "No chats yet";
  return count === 1 ? "1 chat" : `${count} chats`;
}

/** Picks the workspace an issue or pull request belongs to, listed as the sidebar lists them. */
export function WorkspaceLinkDialog({ target }: { target: WorkspaceLinkTarget }) {
  const { environmentId, projectId, item } = target;
  const command = useAtomCommand(forkWorkspaceEnvironment.command);
  const [query, setQuery] = useState("");
  const [pending, setPending] = useState(false);
  const threads = useThreadShells().filter((thread) => thread.environmentId === environmentId);
  const workspaces = useEnvironmentWorkspaces(environmentId).filter(
    (workspace) => workspace.projectId === projectId,
  );
  const current = workspaceForItem(item, workspaces);
  const noun = item.kind === "issue" ? "issue" : "pull request";
  const needle = query.trim().toLowerCase();
  const rows = workspaces
    .filter((workspace) => workspace.status !== "archived" && workspace.status !== "archiving")
    .map((workspace) => {
      const members = threadsForWorkspace(threads, workspace);
      return {
        workspace,
        work: workspaceWorkLabel(workspace),
        chats: members.length,
        lastActivity: workspaceLastActivity(workspace, members),
      };
    })
    .filter(({ workspace, work }) =>
      `${workspaceBranchLabel(workspace)} ${workspace.name} ${work ?? ""}`
        .toLowerCase()
        .includes(needle),
    )
    .toSorted((left, right) => right.lastActivity.localeCompare(left.lastActivity));

  const close = () => closeWorkspaceDialog("linkItem");

  const link = async (workspace: Workspace | null) => {
    if (pending) return;
    setPending(true);
    const workspaceId: WorkspaceId | null = workspace?.id ?? null;
    const result = await command({
      environmentId,
      input: { type: "linkItem", projectId, kind: item.kind, number: item.number, workspaceId },
    });
    setPending(false);
    if (result._tag !== "Success") return;
    const { issueMove, pullRequestLink } = result.value;
    const linkChanged =
      pullRequestLink?.outcome === "linked" || pullRequestLink?.outcome === "unlinked";
    const linkFailed = pullRequestLink !== undefined && !linkChanged;
    if (issueMove === "moved" || linkChanged) {
      const { host, pathname } = new URL(item.url);
      const reference = issuePanelReference({
        projectId,
        tracker: IssueTrackerKind.make("github"),
        host,
        scope: pathname.split("/").slice(1, 3).join("/"),
        key: String(item.number),
      });
      appAtomRegistry.refresh(issueEnvironment.detail({ environmentId, input: reference }));
    }
    refreshIssueLists(environmentId);
    const replaced =
      item.kind === "issue" ? workspace?.linkedIssueNumber : workspace?.linkedPullRequestNumber;
    const destination = workspace === null ? ISSUE_TODO : ISSUE_IN_PROGRESS;
    const notes = [
      issueMove === "moved" ? `Moved to ${destination}.` : undefined,
      issueMove === "failed" ? `Could not move it to ${destination}.` : undefined,
      pullRequestLink === undefined
        ? undefined
        : PULL_REQUEST_LINK_NOTES[pullRequestLink.outcome](pullRequestLink.pullRequestNumber),
      replaced == null ? undefined : `It replaces ${noun} #${replaced} there.`,
    ].filter((note) => note !== undefined);
    toastManager.add({
      type: issueMove === "failed" || linkFailed ? "warning" : "success",
      title:
        workspace === null
          ? `Unlinked #${item.number}`
          : `Linked #${item.number} to ${workspaceBranchLabel(workspace)}`,
      ...(notes.length === 0 ? {} : { description: notes.join(" ") }),
      ...(workspace === null && current !== null && current.status !== "archived"
        ? { actionProps: { children: "Undo", onClick: () => void link(current) } }
        : {}),
    });
    close();
  };

  return (
    <Dialog open onOpenChange={(open) => (open ? undefined : close())}>
      <DialogPopup className="max-w-md" showCloseButton={false}>
        <DialogTitle className="sr-only">
          Link {noun} #{item.number} to a workspace
        </DialogTitle>
        <Command
          mode="none"
          value={query}
          onValueChange={setQuery}
          aria-label={`Choose a workspace for ${noun} #${item.number}`}
        >
          <CommandInput
            placeholder={`Link ${item.kind === "issue" ? "issue" : "PR"} #${item.number} to a workspace...`}
            disabled={pending}
          />
          <CommandList className="max-h-80 overflow-y-auto">
            {rows.map(({ workspace, work, chats, lastActivity }) => {
              const isCurrent = workspace.id === current?.id;
              return (
                <CommandItem
                  key={workspace.id}
                  value={workspace.id}
                  disabled={pending || isCurrent}
                  onClick={() => void link(workspace)}
                >
                  <PickerRowContent
                    icon={<LayersIcon aria-hidden className="size-4 shrink-0" />}
                    title={<span className="truncate">{workspaceBranchLabel(workspace)}</span>}
                    description={
                      <span className="truncate text-xs text-muted-foreground">
                        {[work, chatCountLabel(chats)].filter((part) => part !== null).join(" · ")}
                      </span>
                    }
                  />
                  {isCurrent ? (
                    <span className="flex items-center gap-1 text-xs text-muted-foreground">
                      <CheckIcon aria-hidden className="size-3.5" />
                      {isLinkedByHand(item, workspace)
                        ? "Linked"
                        : item.kind === "issue"
                          ? "Has its PR"
                          : "On its branch"}
                    </span>
                  ) : (
                    <span className="text-xs text-muted-foreground tabular-nums">
                      {compactRelativeTime(formatRelativeTimeLabel(lastActivity))}
                    </span>
                  )}
                </CommandItem>
              );
            })}
            {rows.length === 0 ? (
              <div role="status" className="px-3 py-4 text-center text-sm text-muted-foreground">
                {needle === "" ? "No workspaces in this project yet." : "No matching workspaces."}
              </div>
            ) : null}
            <CommandItem
              value={NEW_WORKSPACE}
              disabled={pending}
              onClick={() => {
                close();
                openNewWorkspaceDialog({
                  environmentId,
                  projectId,
                  seed: newWorkspaceSeedFor(item),
                });
              }}
            >
              <PickerRowContent
                icon={<PlusIcon aria-hidden className="size-4 shrink-0" />}
                title="New workspace"
              />
            </CommandItem>
            {current !== null && isLinkedByHand(item, current) ? (
              <CommandItem value={UNLINK} disabled={pending} onClick={() => void link(null)}>
                <PickerRowContent
                  icon={<Link2OffIcon aria-hidden className="size-4 shrink-0" />}
                  title={
                    <span className="truncate">Unlink from {workspaceBranchLabel(current)}</span>
                  }
                />
              </CommandItem>
            ) : null}
          </CommandList>
        </Command>
      </DialogPopup>
    </Dialog>
  );
}
