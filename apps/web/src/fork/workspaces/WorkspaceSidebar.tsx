import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import type {
  EnvironmentProject,
  EnvironmentThreadShell,
} from "@t3tools/client-runtime/state/models";
import type {
  EnvironmentId,
  PullRequestState,
  Workspace,
  WorkspaceStackLayer,
} from "@t3tools/contracts";
import { useNavigate } from "@tanstack/react-router";
import * as Schema from "effect/Schema";
import { useMessages } from "gt-react";
import {
  ArchiveIcon,
  ChevronRightIcon,
  CircleAlertIcon,
  CircleDotIcon,
  FolderPlusIcon,
  MessageCircleQuestionIcon,
  PlusIcon,
  SettingsIcon,
} from "lucide-react";

import { openCommandPalette } from "../../commandPaletteBus";
import { ProjectFavicon } from "../../components/ProjectFavicon";
import { resolvePullRequestState } from "../../components/pullRequest/pullRequestPresentation";
import { SidebarChromeFooter, SidebarChromeHeader } from "../../components/sidebar/SidebarChrome";
import { Button } from "../../components/ui/button";
import { SharedTooltipTrigger } from "../../components/ui/shared-tooltip";
import { SidebarContent, SidebarGroup } from "../../components/ui/sidebar";
import { isElectron } from "../../env";
import { useLocalStorage } from "../../hooks/useLocalStorage";
import { useClientSettings } from "../../hooks/useSettings";
import {
  deriveLogicalProjectKeyFromSettings,
  selectProjectGroupingSettings,
} from "@t3tools/client-runtime/state/project-grouping";
import { useNowMinute } from "../../hooks/useNowMinute";
import { useScratchProject } from "../../hooks/useScratchProject";
import { cn, isMacPlatform } from "../../lib/utils";
import { useProjects } from "../../state/entities";
import { usePrimaryEnvironmentId } from "../../state/environments";
import { buildThreadRouteParams } from "../../threadRoutes";
import { formatRelativeTimeLabel } from "../../timestampFormat";
import { InboxButton } from "../inbox/InboxButton";
import { ProfileMenu } from "../profiles/ProfileMenu";
import { useProfiles } from "../profiles/store";
import { useProfileProjects } from "../profiles/useProfileScope";
import { openNewWorkspaceDialog, openWorkspaceLog } from "./dialogStore";
import {
  compactRelativeTime,
  isUserChat,
  sameWorkspacePath,
  subagentsByEnvironment,
  threadsForWorkspace,
  unassignedProjectThreads,
  threadLastTurnAt,
  workspaceBranchLabel,
  workspaceIssueNumbers,
  workspaceLastActivity,
  workspaceListEntries,
} from "./logic";
import { useEnvironmentWorkspaces } from "./state";
import { useWorkspaceTerminalActivity } from "./terminalActivity";
import { useActiveWorkspaceLocation } from "./useActiveWorkspaceLocation";
import { useArchiveWorkspace } from "./useArchiveWorkspace";
import { useCreateWorkspace, useOpenWorkspace } from "./useOpenWorkspace";
import { TrackStackButton, UpdateFromBaseButton } from "./UpdateFromBaseButton";
import {
  isMergeAgentWorking,
  type ThreadAttention,
  useThreadAttention,
} from "./useThreadAttention";
import { useThreadShells } from "./useThreadShells";
import { BrailleSpinner } from "./BrailleSpinner";

const EXPANDED_STORAGE_KEY = "t3fork:workspace-sidebar:v1";
const ExpandedSchema = Schema.Record(Schema.String, Schema.Boolean);
const EMPTY_SUBAGENTS: ReadonlyMap<string, ReadonlyArray<EnvironmentThreadShell>> = new Map();

/** Question icon when awaiting an answer, else spinner while working, else blue dot when unread. */
function ThreadAttentionMark({ attention }: { attention: ThreadAttention }) {
  if (attention.needsInput) {
    return (
      <MessageCircleQuestionIcon
        aria-label="Question pending"
        className="size-3.5 shrink-0 text-info-foreground"
      />
    );
  }
  if (attention.working) return <BrailleSpinner className="text-xs" />;
  if (attention.unread) {
    return <span aria-label="Unread" className="size-1.5 shrink-0 rounded-full bg-primary" />;
  }
  return null;
}

export default function WorkspaceSidebar() {
  const projects = useProjects();
  const threads = useThreadShells();
  const primaryEnvironmentId = usePrimaryEnvironmentId();
  const { startScratchThread, scratchEnvironmentId } = useScratchProject();
  const active = useActiveWorkspaceLocation();
  const [expanded, setExpanded] = useLocalStorage(EXPANDED_STORAGE_KEY, {}, ExpandedSchema);
  const toggle = (key: string, fallback: boolean) =>
    setExpanded((current) => ({ ...current, [key]: !(current[key] ?? fallback) }));

  const { active: profile } = useProfiles();
  const repositories = useProfileProjects(projects).filter((project) => project.isScratch !== true);
  const subagentsByEnv = subagentsByEnvironment(threads);
  const looseChats = threads
    .filter(
      (thread) =>
        thread.archivedAt === null &&
        isUserChat(thread) &&
        projects.some(
          (project) =>
            project.isScratch === true &&
            project.id === thread.projectId &&
            project.environmentId === thread.environmentId,
        ),
    )
    .toSorted((left, right) => threadLastTurnAt(right).localeCompare(threadLastTurnAt(left)));
  const chatEnvironmentId = scratchEnvironmentId(active.environmentId ?? primaryEnvironmentId);

  return (
    <>
      <SidebarChromeHeader isElectron={isElectron} />
      <SidebarContent className="min-h-full">
        <SidebarGroup className="flex-1">
          <div className="flex flex-1 flex-col gap-3">
            <div className="flex items-center gap-1 px-1">
              <div className="-ml-2 flex min-w-0 flex-1">
                <ProfileMenu />
              </div>
              <Button
                size="icon-xs"
                variant="ghost-muted"
                aria-label="Add repository"
                title="Add repository"
                onClick={() => openCommandPalette({ open: "add-project" })}
              >
                <FolderPlusIcon />
              </Button>
              <Button
                size="icon-xs"
                variant="ghost-muted"
                aria-label="New workspace"
                title="New workspace"
                onClick={() =>
                  openNewWorkspaceDialog(
                    active.environmentId && active.projectId
                      ? { environmentId: active.environmentId, projectId: active.projectId }
                      : null,
                  )
                }
              >
                <PlusIcon />
              </Button>
            </div>
            <ul className="flex flex-col gap-1">
              {repositories.map((project) => (
                <ProjectGroup
                  key={`${project.environmentId}:${project.id}`}
                  project={project}
                  threads={threads}
                  subagents={subagentsByEnv.get(project.environmentId) ?? EMPTY_SUBAGENTS}
                  active={active}
                  expanded={expanded}
                  onToggle={toggle}
                />
              ))}
              {repositories.length === 0 ? (
                <li className="px-2 py-4 text-center text-muted-foreground/60 text-xs">
                  {profile === null
                    ? "Add a repository, then create a workspace in it."
                    : `No repositories in ${profile.name}.`}
                </li>
              ) : null}
            </ul>
            <div className="mt-auto flex flex-col gap-1 border-sidebar-border border-t pt-2">
              <div className="flex items-center gap-1 px-1">
                <span className="flex-1 text-sidebar-muted-foreground text-xs font-medium">
                  Chats
                </span>
                <Button
                  size="icon-xs"
                  variant="ghost-muted"
                  aria-label="New chat"
                  title="New chat without a project"
                  disabled={chatEnvironmentId === null}
                  onClick={() => {
                    if (chatEnvironmentId !== null) void startScratchThread(chatEnvironmentId);
                  }}
                >
                  <PlusIcon />
                </Button>
              </div>
              <ul className="flex flex-col gap-px">
                {looseChats.map((thread) => (
                  <ThreadRow
                    key={`${thread.environmentId}:${thread.id}`}
                    thread={thread}
                    subagents={subagentsByEnv.get(thread.environmentId)?.get(thread.id)}
                    isActive={active.threadId === thread.id}
                  />
                ))}
                {looseChats.length === 0 ? (
                  <li className="px-2 py-1 text-muted-foreground/60 text-xs">No chats yet</li>
                ) : null}
              </ul>
            </div>
          </div>
        </SidebarGroup>
      </SidebarContent>
      <SidebarChromeFooter isElectron={isElectron} />
    </>
  );
}

function ProjectGroup({
  project,
  threads,
  subagents,
  active,
  expanded,
  onToggle,
}: {
  project: EnvironmentProject;
  threads: ReadonlyArray<EnvironmentThreadShell>;
  subagents: ReadonlyMap<string, ReadonlyArray<EnvironmentThreadShell>>;
  active: ReturnType<typeof useActiveWorkspaceLocation>;
  expanded: Readonly<Record<string, boolean>>;
  onToggle: (key: string, fallback: boolean) => void;
}) {
  const createWorkspace = useCreateWorkspace();
  const navigate = useNavigate();
  const groupingSettings = useClientSettings(selectProjectGroupingSettings);
  const workspaces = useEnvironmentWorkspaces(project.environmentId).filter(
    (workspace) => workspace.projectId === project.id,
  );
  const projectThreads = threads.filter((thread) => thread.environmentId === project.environmentId);
  const live = workspaces
    .filter((workspace) => workspace.status !== "archived")
    .map((workspace) => ({
      workspace,
      lastActivity: workspaceLastActivity(
        workspace,
        threadsForWorkspace(projectThreads, workspace),
      ),
    }))
    .toSorted((left, right) => right.lastActivity.localeCompare(left.lastActivity))
    .map((entry) => entry.workspace);
  const unassigned = unassignedProjectThreads(projectThreads, project.id, workspaces);
  const key = `${project.environmentId}:${project.id}`;
  const isExpanded = expanded[key] ?? true;
  const showUnassigned = expanded[`${key}:unassigned`] ?? false;

  return (
    <li className="flex flex-col">
      <div className="group/project flex items-center gap-1 rounded-md pr-1 hover:bg-sidebar-row-hover">
        <button
          type="button"
          className="flex h-8 min-w-0 flex-1 cursor-pointer items-center gap-2 px-2 text-left text-sm"
          aria-expanded={isExpanded}
          onClick={() => onToggle(key, true)}
        >
          <ChevronRightIcon
            className={cn("size-3.5 shrink-0 text-muted-foreground", isExpanded && "rotate-90")}
          />
          <ProjectFavicon project={project} className="size-4 shrink-0" />
          <span className="min-w-0 truncate font-medium">{project.title}</span>
        </button>
        <span className="hidden group-focus-within/project:flex group-hover/project:flex">
          <Button
            size="icon-xs"
            variant="ghost-muted"
            aria-label={`Workspace settings for ${project.title}`}
            onClick={() =>
              void navigate({
                to: "/settings/projects",
                search: {
                  project: deriveLogicalProjectKeyFromSettings(project, groupingSettings),
                  machine: undefined,
                },
                hash: "workspace-scripts",
              })
            }
          >
            <SettingsIcon />
          </Button>
        </span>
        {project.repositoryIdentity?.provider === "github" ? (
          <InboxButton
            environmentId={project.environmentId}
            projectId={project.id}
            projectTitle={project.title}
          />
        ) : null}
        <Button
          size="icon-xs"
          variant="ghost-muted"
          aria-label={`New workspace in ${project.title}`}
          title={`New workspace (${isMacPlatform(navigator.platform) ? "⌘" : "Ctrl"}-click to skip options)`}
          onClick={(event) => {
            // Mod-click skips the dialog, the same shortcut upstream's sidebar uses.
            const quick = isMacPlatform(navigator.platform) ? event.metaKey : event.ctrlKey;
            if (quick) {
              void createWorkspace(project.environmentId, project.id);
            } else {
              openNewWorkspaceDialog({
                environmentId: project.environmentId,
                projectId: project.id,
              });
            }
          }}
        >
          <PlusIcon />
        </Button>
      </div>
      {isExpanded ? (
        <ul className="ml-4 flex flex-col gap-px border-sidebar-border border-l pl-1">
          {workspaceListEntries(live).map((entry) => {
            const row = (workspace: Workspace, depth: number) => (
              <WorkspaceRow
                key={workspace.id}
                environmentId={project.environmentId}
                workspace={workspace}
                depth={depth}
                members={threadsForWorkspace(projectThreads, workspace)}
                mergeAgentWorking={isMergeAgentWorking(
                  projectThreads,
                  workspace.mergeAgentThreadId,
                )}
                subagents={subagents}
                isActive={
                  active.environmentId === project.environmentId &&
                  sameWorkspacePath(active.worktreePath, workspace.worktreePath)
                }
              />
            );
            if (entry.type === "workspace") return row(entry.workspace, 0);
            return (
              <li key={entry.key}>
                <ul aria-label="Stacked pull requests" className="flex flex-col gap-px">
                  {entry.rows.map((stacked, depth) =>
                    stacked.type === "workspace" ? (
                      row(stacked.workspace, depth)
                    ) : (
                      <StackLayerRow
                        key={stacked.layer.branch}
                        layer={stacked.layer}
                        depth={depth}
                      />
                    ),
                  )}
                </ul>
              </li>
            );
          })}
          {live.length === 0 ? (
            <li className="px-2 py-1 text-muted-foreground/60 text-xs">No workspaces</li>
          ) : null}
          {unassigned.length > 0 ? (
            <li className="flex flex-col">
              <ShelfToggle
                label={`Unassigned chats (${unassigned.length})`}
                expanded={showUnassigned}
                onToggle={() => onToggle(`${key}:unassigned`, false)}
              />
              {showUnassigned ? (
                <ul className="flex flex-col gap-px">
                  {unassigned.map((thread) => (
                    <ThreadRow
                      key={thread.id}
                      thread={thread}
                      subagents={subagents.get(thread.id)}
                      isActive={active.threadId === thread.id}
                    />
                  ))}
                </ul>
              ) : null}
            </li>
          ) : null}
        </ul>
      ) : null}
    </li>
  );
}

function ShelfToggle({
  label,
  expanded,
  onToggle,
}: {
  label: string;
  expanded: boolean;
  onToggle: () => void;
}) {
  return (
    <button
      type="button"
      aria-expanded={expanded}
      onClick={onToggle}
      className="flex h-7 cursor-pointer items-center gap-1.5 rounded-md px-2 text-left text-sidebar-muted-foreground text-xs hover:bg-sidebar-row-hover hover:text-sidebar-foreground"
    >
      <ChevronRightIcon className={cn("size-3 shrink-0", expanded && "rotate-90")} />
      {label}
    </button>
  );
}

const MAX_STACK_INDENT = 4;

function StackIndent({ depth }: { depth: number }) {
  if (depth === 0) return null;
  return (
    <span
      aria-hidden
      className="-mt-2.5 h-3 w-2 shrink-0 rounded-bl-sm border-sidebar-border border-b border-l"
      style={{ marginLeft: (Math.min(depth, MAX_STACK_INDENT) - 1) * 10 }}
    />
  );
}

function PullRequestMark({
  pullRequest,
  onClick,
}: {
  pullRequest: { number: number; state: PullRequestState; isDraft: boolean } | null;
  onClick?: () => void;
}) {
  const m = useMessages();
  if (pullRequest === null) return <span aria-hidden className="size-3.5 shrink-0" />;
  const presentation = resolvePullRequestState(pullRequest, m);
  const label = `PR #${pullRequest.number} · ${presentation.label}`;
  return (
    <SharedTooltipTrigger
      render={
        <span
          className={cn("relative z-10 inline-flex shrink-0", onClick && "cursor-pointer")}
          onClick={onClick}
        />
      }
      label={label}
    >
      <presentation.Icon
        role="img"
        aria-label={label}
        className={cn("size-3.5 shrink-0", presentation.toneClassName)}
      />
    </SharedTooltipTrigger>
  );
}

function StackLayerRow({ layer, depth }: { layer: WorkspaceStackLayer; depth: number }) {
  return (
    <li className="flex h-8 items-center gap-2 pr-1 pl-2 text-sm text-sidebar-muted-foreground/60">
      <StackIndent depth={depth} />
      <PullRequestMark pullRequest={layer.pullRequest} />
      <span className="min-w-0 truncate">{layer.branch}</span>
    </li>
  );
}

function WorkspaceRow({
  environmentId,
  workspace,
  depth,
  members,
  mergeAgentWorking,
  subagents,
  isActive,
}: {
  environmentId: EnvironmentId;
  workspace: Workspace;
  depth: number;
  members: ReadonlyArray<EnvironmentThreadShell>;
  mergeAgentWorking: boolean;
  subagents: ReadonlyMap<string, ReadonlyArray<EnvironmentThreadShell>>;
  isActive: boolean;
}) {
  const { open } = useOpenWorkspace();
  const archive = useArchiveWorkspace();
  const siblings = useEnvironmentWorkspaces(environmentId);
  const attentionOf = useThreadAttention();
  const attention = members.map((member) => attentionOf(member, subagents.get(member.id)));
  // Creating, archiving, or a running setup or archive script count as busy, like an agent.
  const working =
    attention.some((entry) => entry.working) ||
    workspace.status === "creating" ||
    workspace.status === "archiving" ||
    workspace.lastScript?.phase === "running" ||
    workspace.runningScripts.length > 0;
  const terminal = useWorkspaceTerminalActivity(environmentId, workspace.worktreePath);
  const needsInput = attention.some((entry) => entry.needsInput);
  const unread = attention.some((entry) => entry.unread) || terminal.finished;
  const commandRunning = terminal.longRunning || attention.some((entry) => entry.commandRunning);
  const failed = workspace.status === "failed" || workspace.error !== null;
  const target = { environmentId, workspaceId: workspace.id };
  const runningScript = workspace.runningScripts[0];
  const lastActivity = workspaceLastActivity(workspace, members);
  const issues = workspaceIssueNumbers(workspace);
  const openRow = () => void open(environmentId, workspace);
  return (
    <li
      className={cn(
        "group/workspace relative flex h-8 items-center gap-1 rounded-md pr-1 text-sm hover:bg-sidebar-row-hover",
        isActive && "bg-sidebar-row-active",
      )}
    >
      {/* The name's button covers the row, so the ↓ button can sit inline without nesting. */}
      <div className="flex min-w-0 flex-1 items-center gap-2 pl-2">
        <StackIndent depth={depth} />
        {needsInput ? (
          <MessageCircleQuestionIcon
            aria-label="Question pending"
            className="size-3.5 shrink-0 text-info-foreground"
          />
        ) : working ? (
          <BrailleSpinner className="text-xs" />
        ) : (
          <PullRequestMark pullRequest={workspace.pullRequest} onClick={openRow} />
        )}
        <button
          type="button"
          className={cn(
            "min-w-0 cursor-pointer truncate text-left outline-none after:absolute after:inset-0 after:rounded-md focus-visible:after:ring-2 focus-visible:after:ring-inset focus-visible:after:ring-ring",
            unread || needsInput ? "font-medium text-foreground" : "text-sidebar-muted-foreground",
            isActive && "text-foreground",
          )}
          onClick={openRow}
        >
          {workspaceBranchLabel(workspace)}
        </button>
        {issues.length > 0 ? (
          <SharedTooltipTrigger
            render={<span className="relative flex shrink-0 text-muted-foreground" />}
            label={issues.map((number) => `Issue #${number}`).join(" · ")}
          >
            <CircleDotIcon aria-hidden className="size-3" />
          </SharedTooltipTrigger>
        ) : null}
        {unread ? (
          <span aria-label="Unread" className="size-1.5 shrink-0 rounded-full bg-primary" />
        ) : commandRunning ? (
          <span
            aria-label="Command running"
            data-fork-terminal-dot
            className="pointer-events-none size-1.5 shrink-0 rounded-full bg-destructive"
          />
        ) : null}
        <UpdateFromBaseButton
          environmentId={environmentId}
          workspace={workspace}
          mergeAgentWorking={mergeAgentWorking}
        />
        {runningScript ? (
          <span className="ml-auto max-w-24 shrink-0 truncate pr-1 text-primary text-xs group-hover/workspace:hidden">
            {runningScript.name.toLowerCase()}
          </span>
        ) : (
          <span className="ml-auto shrink-0 pr-1 text-muted-foreground/70 text-xs tabular-nums group-hover/workspace:hidden">
            <RelativeTime timestamp={lastActivity} />
          </span>
        )}
      </div>
      {failed ? (
        <Button
          size="icon-xs"
          variant="ghost-destructive"
          aria-label={`${workspace.name} needs attention; show script output`}
          onClick={() => openWorkspaceLog(target)}
        >
          <CircleAlertIcon />
        </Button>
      ) : null}
      {/* Takes the time's place on hover rather than reserving room beside it. */}
      <span className="hidden group-focus-within/workspace:flex group-hover/workspace:flex">
        <TrackStackButton environmentId={environmentId} workspace={workspace} />
        <Button
          size="icon-xs"
          variant="ghost-muted"
          aria-label={`Archive ${workspace.name}`}
          disabled={workspace.status === "creating" || workspace.status === "archiving"}
          onClick={() => void archive(environmentId, workspace, siblings)}
        >
          <ArchiveIcon />
        </Button>
      </span>
    </li>
  );
}

/** Only this label re-renders on the minute tick, as in upstream's sidebar. */
function RelativeTime({ timestamp }: { timestamp: string }) {
  const nowMinute = useNowMinute();
  return compactRelativeTime(
    formatRelativeTimeLabel(timestamp, Date.parse(`${nowMinute}:00.000Z`)),
  );
}

function ThreadRow({
  thread,
  subagents,
  isActive,
}: {
  thread: EnvironmentThreadShell;
  subagents?: ReadonlyArray<EnvironmentThreadShell> | undefined;
  isActive: boolean;
}) {
  const navigate = useNavigate();
  const attentionOf = useThreadAttention();
  const attention = attentionOf(thread, subagents);
  return (
    <li>
      <button
        type="button"
        className={cn(
          "flex h-7 w-full min-w-0 cursor-pointer items-center gap-2 rounded-md px-2 text-left text-sm hover:bg-sidebar-row-hover",
          (attention.unread || attention.needsInput) && "font-medium text-foreground",
          isActive && "bg-sidebar-row-active",
        )}
        onClick={() =>
          void navigate({
            to: "/$environmentId/$threadId",
            params: buildThreadRouteParams(scopeThreadRef(thread.environmentId, thread.id)),
          })
        }
      >
        <span className="min-w-0 flex-1 truncate">{thread.title}</span>
        <ThreadAttentionMark attention={attention} />
      </button>
    </li>
  );
}
