import type { EnvironmentId, InboxItem, ProjectId, Workspace } from "@t3tools/contracts";
import {
  ArchiveIcon,
  ArrowUpRightIcon,
  BotIcon,
  ChevronDownIcon,
  ExternalLinkIcon,
  LayersIcon,
  Link2Icon,
  RotateCcwIcon,
} from "lucide-react";
import { useState } from "react";

import { Button } from "../../components/ui/button";
import { Group, GroupSeparator } from "../../components/ui/group";
import { Menu, MenuItem, MenuPopup, MenuTrigger } from "../../components/ui/menu";
import { toastManager } from "../../components/ui/toast";
import { useComposerDraftStore } from "../../composerDraftStore";
import { useAtomCommand } from "../../state/use-atom-command";
import { openNewWorkspaceDialog, openWorkspaceLinkDialog } from "../workspaces/dialogStore";
import { workspaceBranchLabel } from "../workspaces/logic";
import { forkWorkspaceEnvironment } from "../workspaces/state";
import { useOpenWorkspace } from "../workspaces/useOpenWorkspace";
import {
  type InboxAgentAction,
  INBOX_ACTION_LABELS,
  inboxActionPrompt,
  inboxActionsFor,
  newWorkspaceSeedFor,
} from "./logic";
import { LinkWorkspaceButton } from "./WorkspaceLinks";

export function InboxWorkspaceBar({
  environmentId,
  projectId,
  item,
  repository,
  viewer,
  workspace,
}: {
  environmentId: EnvironmentId;
  projectId: ProjectId;
  item: InboxItem;
  repository: string;
  viewer: string;
  workspace: Workspace | null;
}) {
  const { open, newChat } = useOpenWorkspace();
  const command = useAtomCommand(forkWorkspaceEnvironment.command);
  const [busy, setBusy] = useState(false);
  const archived = workspace?.status === "archived";
  const actions = inboxActionsFor(item, viewer);
  const [primary, ...secondary] = actions;

  const restore = async (target: Workspace): Promise<Workspace | null> => {
    const result = await command({
      environmentId,
      input: { type: "unarchive", workspaceId: target.id },
    });
    return result._tag === "Success" ? (result.value.workspace ?? null) : null;
  };

  const run = async (action: InboxAgentAction) => {
    const prompt = inboxActionPrompt(action, item, repository);
    if (workspace === null) {
      openNewWorkspaceDialog({
        environmentId,
        projectId,
        seed: {
          prompt,
          ...newWorkspaceSeedFor(item),
        },
      });
      return;
    }
    setBusy(true);
    const target = archived ? await restore(workspace) : workspace;
    const opened = target === null ? null : await newChat(environmentId, target);
    setBusy(false);
    if (opened === null) return;
    useComposerDraftStore.getState().setPrompt(opened.draftId, prompt);
    toastManager.add({
      type: "info",
      title: `${INBOX_ACTION_LABELS[action]} #${item.number}`,
      description: "The prompt is ready in a new chat; review it and send.",
    });
  };

  return (
    <div className="flex min-h-11 shrink-0 flex-wrap items-center gap-x-3 gap-y-1.5 border-b bg-muted/30 px-4 py-1.5">
      <div className="flex min-w-0 flex-1 items-center gap-2 text-xs">
        {workspace === null ? (
          <span className="text-muted-foreground">
            No workspace yet. Link one, or start an action to create it.
          </span>
        ) : (
          <>
            {archived ? (
              <ArchiveIcon aria-hidden className="size-3.5 shrink-0 text-muted-foreground" />
            ) : (
              <LayersIcon aria-hidden className="size-3.5 shrink-0 text-muted-foreground" />
            )}
            <span className="shrink-0 text-muted-foreground">
              {archived ? "Archived workspace" : "Workspace"}
            </span>
            <code className="min-w-0 truncate rounded bg-muted px-1.5 py-0.5 font-mono text-2xs">
              {workspaceBranchLabel(workspace)}
            </code>
            <LinkWorkspaceButton environmentId={environmentId} projectId={projectId} item={item} />
          </>
        )}
      </div>
      <div className="flex shrink-0 items-center gap-1.5">
        {workspace === null ? (
          <Button
            size="xs"
            variant="outline"
            onClick={() => openWorkspaceLinkDialog({ environmentId, projectId, item })}
          >
            <Link2Icon />
            Link to workspace
          </Button>
        ) : null}
        {workspace !== null && !archived ? (
          <Button size="xs" variant="ghost" onClick={() => void open(environmentId, workspace)}>
            Open workspace
            <ArrowUpRightIcon />
          </Button>
        ) : null}
        {workspace !== null && archived ? (
          <Button
            size="xs"
            variant="ghost"
            disabled={busy}
            onClick={async () => {
              setBusy(true);
              const restored = await restore(workspace);
              setBusy(false);
              if (restored !== null) await open(environmentId, restored);
            }}
          >
            <RotateCcwIcon />
            Restore
          </Button>
        ) : null}
        <Button
          size="xs"
          variant="ghost"
          render={<a href={item.url} target="_blank" rel="noreferrer" />}
          aria-label="Open on GitHub"
        >
          <ExternalLinkIcon />
        </Button>
        {primary === undefined ? null : (
          <Group aria-label="Agent actions">
            <Button size="xs" variant="default" disabled={busy} onClick={() => void run(primary)}>
              <BotIcon />
              {INBOX_ACTION_LABELS[primary]}
            </Button>
            {secondary.length > 0 ? (
              <>
                <GroupSeparator />
                <Menu>
                  <MenuTrigger
                    render={
                      <Button
                        size="icon-xs"
                        variant="default"
                        disabled={busy}
                        aria-label="More agent actions"
                      />
                    }
                  >
                    <ChevronDownIcon />
                  </MenuTrigger>
                  <MenuPopup align="end">
                    {secondary.map((action) => (
                      <MenuItem key={action} onClick={() => void run(action)}>
                        {INBOX_ACTION_LABELS[action]}
                      </MenuItem>
                    ))}
                  </MenuPopup>
                </Menu>
              </>
            ) : null}
          </Group>
        )}
      </div>
    </div>
  );
}
