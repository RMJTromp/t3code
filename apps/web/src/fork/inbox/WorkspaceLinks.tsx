import type { EnvironmentId, IssueDetail, ProjectId } from "@t3tools/contracts";
import { LayersIcon, Link2Icon } from "lucide-react";
import { type ComponentProps, createContext, use } from "react";

import { IssueThreadLinks } from "../../components/issue/IssueThreadLinks";
import { PullRequestThreadLinks } from "../../components/pullRequest/PullRequestThreadLinks";
import { Button } from "../../components/ui/button";
import { MenuItem } from "../../components/ui/menu";
import { SharedTooltipTrigger } from "../../components/ui/shared-tooltip";
import { useProjects } from "../../state/entities";
import { useSharedPullRequestSummary } from "../../state/pullRequests";
import { openWorkspaceLinkDialog } from "../workspaces/dialogStore";
import { forkWorkspaceSidebarEnabled } from "../workspaces/registry";
import { useEnvironmentWorkspaces } from "../workspaces/state";
import { useOpenWorkspace } from "../workspaces/useOpenWorkspace";
import { workspaceBranchLabel } from "../workspaces/logic";
import { type LinkableItem, workspaceForItem } from "./logic";

/** The repository the inbox shows; its own bar already names the workspace. */
export const InboxRepositoryContext = createContext<string | null>(null);

/** Workspaces store bare numbers, so only the project's own GitHub repository can link to them. */
function useLinksToWorkspaces(
  environmentId: EnvironmentId,
  projectId: ProjectId,
  repository: string,
): boolean {
  const inboxRepository = use(InboxRepositoryContext);
  const identity = useProjects().find(
    (project) => project.environmentId === environmentId && project.id === projectId,
  )?.repositoryIdentity;
  if (!forkWorkspaceSidebarEnabled() || identity?.provider !== "github") return false;
  const wanted = repository.toLowerCase();
  return (
    wanted === inboxRepository?.toLowerCase() ||
    wanted === `${identity.owner}/${identity.name}`.toLowerCase()
  );
}

function useItemWorkspace(environmentId: EnvironmentId, projectId: ProjectId, item: LinkableItem) {
  return workspaceForItem(
    item,
    useEnvironmentWorkspaces(environmentId).filter(
      (workspace) => workspace.projectId === projectId,
    ),
  );
}

interface WorkspaceLinkProps {
  readonly environmentId: EnvironmentId;
  readonly projectId: ProjectId;
  readonly item: LinkableItem;
}

function ItemWorkspaceChip({ environmentId, projectId, item }: WorkspaceLinkProps) {
  const inInbox = use(InboxRepositoryContext) !== null;
  const workspace = useItemWorkspace(environmentId, projectId, item);
  const { open } = useOpenWorkspace();
  if (inInbox || workspace === null || workspace.status === "archived") return null;
  const label = workspaceBranchLabel(workspace);
  return (
    <SharedTooltipTrigger
      render={
        <Button
          size="xs"
          variant="ghost"
          aria-label={`Open workspace ${label}`}
          onClick={() => void open(environmentId, workspace)}
        />
      }
      label="Open its workspace"
    >
      <LayersIcon aria-hidden />
      <span className="max-w-40 truncate">{label}</span>
    </SharedTooltipTrigger>
  );
}

function linkLabel(linked: boolean): string {
  return linked ? "Change workspace" : "Link to workspace";
}

export function LinkWorkspaceButton({ environmentId, projectId, item }: WorkspaceLinkProps) {
  const label = linkLabel(useItemWorkspace(environmentId, projectId, item) !== null);
  return (
    <SharedTooltipTrigger
      render={
        <Button
          size="icon-xs"
          variant="ghost"
          aria-label={label}
          onClick={() => openWorkspaceLinkDialog({ environmentId, projectId, item })}
        />
      }
      label={label}
    >
      <Link2Icon aria-hidden />
    </SharedTooltipTrigger>
  );
}

function LinkWorkspaceMenuItem({ environmentId, projectId, item }: WorkspaceLinkProps) {
  const linked = useItemWorkspace(environmentId, projectId, item) !== null;
  return (
    <MenuItem onClick={() => openWorkspaceLinkDialog({ environmentId, projectId, item })}>
      <Link2Icon aria-hidden className="size-3.5" />
      {linkLabel(linked)}
    </MenuItem>
  );
}

/** Stands in for upstream's thread links wherever the pull request can belong to a workspace. */
export function PullRequestWorkspaceLinks(props: ComponentProps<typeof PullRequestThreadLinks>) {
  const { environmentId, reference, url, display } = props;
  const summary = useSharedPullRequestSummary(environmentId, reference);
  if (!useLinksToWorkspaces(environmentId, reference.projectId, reference.repository)) {
    return <PullRequestThreadLinks {...props} />;
  }
  const link: WorkspaceLinkProps = {
    environmentId,
    projectId: reference.projectId,
    item: {
      kind: "pullRequest",
      number: reference.number,
      title: summary?.title ?? "",
      url,
      headBranch: summary?.headBranch ?? null,
      baseBranch: summary?.baseBranch ?? null,
      closingPullRequests: [],
    },
  };
  if (display === "count") return <ItemWorkspaceChip {...link} />;
  return display === "menu-item" ? <LinkWorkspaceMenuItem {...link} /> : null;
}

export function IssueWorkspaceLinks({
  issue,
  ...props
}: Omit<ComponentProps<typeof IssueThreadLinks>, "issue"> & {
  issue: Pick<IssueDetail, "url" | "displayKey" | "title" | "linkedPullRequests">;
}) {
  const { environmentId, reference } = props;
  const number = Number(reference.key);
  const linksToWorkspaces = useLinksToWorkspaces(
    environmentId,
    reference.projectId,
    reference.scope,
  );
  if (!linksToWorkspaces || reference.tracker !== "github" || !Number.isSafeInteger(number)) {
    return <IssueThreadLinks {...props} issue={issue} />;
  }
  const link: WorkspaceLinkProps = {
    environmentId,
    projectId: reference.projectId,
    item: {
      kind: "issue",
      number,
      title: issue.title,
      url: issue.url,
      headBranch: null,
      baseBranch: null,
      closingPullRequests: issue.linkedPullRequests
        .filter(
          (pull) =>
            pull.closesIssue &&
            pull.state === "open" &&
            pull.repository.toLowerCase() === reference.scope.toLowerCase(),
        )
        .map((pull) => ({ number: pull.number, headBranch: null })),
    },
  };
  return (
    <>
      <ItemWorkspaceChip {...link} />
      <LinkWorkspaceButton {...link} />
    </>
  );
}
