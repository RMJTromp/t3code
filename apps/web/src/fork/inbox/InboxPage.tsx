import {
  IssueTrackerKind,
  type InboxItem,
  type InboxItemKind,
  type IssueBucket,
  type ProjectId,
} from "@t3tools/contracts";
import { useNavigate, useSearch } from "@tanstack/react-router";
import { useState } from "react";
import {
  CircleDotIcon,
  ExternalLinkIcon,
  InboxIcon,
  PlusIcon,
  UserIcon,
  XIcon,
  ZapIcon,
} from "lucide-react";

import { IssueDetailPanel } from "../../components/issue/IssueDetailPanel";
import { issuePanelReference } from "../../components/issue/useIssueIntentPrefetch";
import { ProjectFavicon } from "../../components/ProjectFavicon";
import { PullRequestGlyph } from "../../components/pullRequest/pullRequestIcons";
import { PullRequestDetailPanel } from "../../components/pullRequest/PullRequestDetailPanel";
import { PullRequestListGhost } from "../../components/pullRequest/PullRequestGhosts";
import { PullRequestSearchInput } from "../../components/pullRequest/PullRequestListFilters";
import { WorkspaceBreadcrumb, WorkspaceBreadcrumbItem } from "../../components/WorkspaceBreadcrumb";
import { WorkspacePageHeader } from "../../components/WorkspacePageHeader";
import { Button } from "../../components/ui/button";
import {
  Empty,
  EmptyDescription,
  EmptyHeader,
  EmptyMedia,
  EmptyTitle,
} from "../../components/ui/empty";
import { RefreshIcon } from "../../components/ui/refresh-icon";
import { SharedTooltipTrigger } from "../../components/ui/shared-tooltip";
import { SidebarInset } from "../../components/ui/sidebar";
import { Toggle, ToggleGroup } from "../../components/ui/toggle-group";
import { isElectron } from "../../env";
import { cn } from "../../lib/utils";
import { isTerminalFocused } from "../../lib/terminalFocus";
import { useProjects } from "../../state/entities";
import { useEnvironmentWorkspaces } from "../workspaces/state";
import { useOpenWorkspace } from "../workspaces/useOpenWorkspace";
import { InboxRow } from "./InboxRow";
import { InboxWorkspaceBar } from "./InboxWorkspaceBar";
import {
  attentionCount,
  filterInboxItems,
  inboxBucket,
  pickUpRank,
  workspaceForItem,
} from "./logic";
import type { InboxSearch } from "./search";
import { useInbox } from "./useInbox";
import { useMoveIssue } from "./useMoveIssue";
import { InboxRepositoryContext } from "./WorkspaceLinks";

function getShortcutContext() {
  return {
    terminalFocus: isTerminalFocused(),
    terminalOpen: false,
    previewFocus: false,
    previewOpen: false,
    modelPickerOpen: false,
    isWeb: !isElectron,
    isDesktop: isElectron,
  };
}

const VIEWS: Record<
  InboxItemKind,
  ReadonlyArray<{ readonly value: IssueBucket; readonly label: string }>
> = {
  pullRequest: [
    { value: "open", label: "Open" },
    { value: "done", label: "Closed" },
  ],
  issue: [
    { value: "open", label: "Open" },
    { value: "inProgress", label: "In progress" },
    { value: "done", label: "Done" },
  ],
};

const GITHUB_TRACKER = IssueTrackerKind.make("github");

const MINE_DESCRIPTIONS: Record<InboxItemKind, string> = {
  pullRequest: "Opened by you, assigned to you, or waiting on your review",
  issue: "Assigned to you, or opened by you with no assignee",
};

export function InboxPage() {
  const search = useSearch({ from: "/_chat/inbox" });
  const project = useProjects().find(
    (candidate) =>
      candidate.environmentId === search.environmentId && candidate.id === search.projectId,
  );
  if (project === undefined || project.repositoryIdentity?.provider !== "github") {
    return (
      <SidebarInset className="h-dvh min-h-0 overflow-hidden">
        <WorkspacePageHeader electron={isElectron} />
        <Empty>
          <EmptyMedia variant="icon">
            <InboxIcon />
          </EmptyMedia>
          <EmptyHeader>
            <EmptyTitle>No GitHub repository chosen</EmptyTitle>
            <EmptyDescription>
              Open the inbox from a GitHub repository in the sidebar.
            </EmptyDescription>
          </EmptyHeader>
        </Empty>
      </SidebarInset>
    );
  }
  return <ProjectInbox key={`${project.environmentId}:${project.id}`} project={project} />;
}

function ProjectInbox({ project }: { project: ReturnType<typeof useProjects>[number] }) {
  const search = useSearch({ from: "/_chat/inbox" });
  const navigate = useNavigate({ from: "/inbox" });
  const { environmentId } = project;
  const projectId: ProjectId = project.id;
  const reading = { environmentId, projectId, scope: search.scope };
  const inbox = useInbox({ ...reading, state: "open" });
  const closed = useInbox({ ...reading, state: "closed" }, search.view === "done");
  const shown = search.view === "done" ? closed : inbox;
  const { open: openWorkspace } = useOpenWorkspace();
  const meta = inbox.result ?? closed.result;
  const moveIssue = useMoveIssue(environmentId, meta);
  const [picked, setPicked] = useState<InboxItem | null>(null);
  const workspaces = useEnvironmentWorkspaces(environmentId).filter(
    (workspace) => workspace.projectId === projectId,
  );
  const identity = project.repositoryIdentity;
  const repository =
    meta?.repository ??
    (identity?.owner && identity.name ? `${identity.owner}/${identity.name}` : "");
  const repositoryUrl = identity?.webUrl ?? `https://github.com/${repository}`;
  const openItems = inbox.result?.items ?? [];
  const openKeys = new Set(openItems.map((item) => `${item.kind}:${item.number}`));
  const items = [
    ...openItems,
    ...(closed.result?.items ?? []).filter((item) => !openKeys.has(`${item.kind}:${item.number}`)),
  ];
  const bucketOf = (item: InboxItem) => inboxBucket(item, workspaceForItem(item, workspaces));
  const visible = filterInboxItems(items, {
    kind: search.tab,
    attentionOnly: search.attention === true,
    query: search.q ?? "",
  })
    .filter((item) => bucketOf(item) === search.view)
    .toSorted(
      (left, right) =>
        (search.tab === "issue" && search.view === "open"
          ? pickUpRank(left) - pickUpRank(right)
          : 0) || right.updatedAt.localeCompare(left.updatedAt),
    );
  const isSelected = (item: InboxItem) => item.kind === search.tab && item.number === search.item;
  // An issue that was just moved to another tab stays open for reading.
  const selected =
    items.find(isSelected) ?? (picked !== null && isSelected(picked) ? picked : null);

  const update = (patch: Partial<InboxSearch>) =>
    void navigate({
      search: (current) => {
        const next = { ...current, ...patch };
        return Object.fromEntries(
          Object.entries(next).filter(([, value]) => value !== undefined),
        ) as unknown as InboxSearch;
      },
      replace: true,
    });

  const select = (item: InboxItem) => {
    update({ item: item.number });
    setPicked(item);
    if (item.attention.includes("new-activity")) inbox.markSeen(item.kind, item.number);
  };

  const tabCount = (kind: InboxItemKind) => {
    const pending = openItems.filter((item) => item.kind === kind && bucketOf(item) !== "done");
    const needing = attentionCount(pending, kind);
    return needing > 0 ? (
      <span className="rounded-full bg-info/16 px-1.5 text-3xs font-semibold text-info-foreground tabular-nums">
        {needing}
      </span>
    ) : (
      <span className="text-3xs text-muted-foreground tabular-nums">{pending.length || ""}</span>
    );
  };

  return (
    <SidebarInset className="h-dvh min-h-0 overflow-hidden overscroll-y-none">
      <WorkspacePageHeader electron={isElectron} className="border-b bg-background">
        <WorkspaceBreadcrumb ariaLabel="Inbox breadcrumb">
          <WorkspaceBreadcrumbItem>
            <span className="flex min-w-0 items-center gap-1.5">
              <ProjectFavicon project={project} className="size-4 shrink-0" />
              <span className="truncate">{project.title}</span>
            </span>
          </WorkspaceBreadcrumbItem>
          <WorkspaceBreadcrumbItem current>
            <h1 className="truncate">Inbox</h1>
          </WorkspaceBreadcrumbItem>
        </WorkspaceBreadcrumb>
        <div className="min-w-0 flex-1" />
        <div
          className="flex items-center gap-1 [-webkit-app-region:no-drag]"
          data-workspace-titlebar-controls
        >
          {meta ? (
            <span className="mr-1 hidden truncate text-xs text-muted-foreground sm:inline">
              {meta.repository} · @{meta.viewer}
            </span>
          ) : null}
          <Button
            size="xs"
            variant="ghost"
            render={
              <a
                href={`${repositoryUrl}/${search.tab === "issue" ? "issues" : "pulls"}`}
                target="_blank"
                rel="noreferrer"
              />
            }
          >
            GitHub
            <ExternalLinkIcon />
          </Button>
          <Button
            size="icon-xs"
            variant="outline"
            aria-label="Refresh inbox"
            disabled={inbox.isPending || closed.isPending}
            onClick={() => {
              inbox.refresh();
              closed.refresh();
            }}
          >
            <RefreshIcon size="sm" refreshing={inbox.isPending || closed.isPending} />
          </Button>
        </div>
      </WorkspacePageHeader>

      <div className="flex min-h-0 flex-1">
        <section
          aria-label="Inbox items"
          className="flex w-[clamp(320px,34%,460px)] shrink-0 flex-col border-r"
        >
          <div className="flex flex-col gap-2 border-b p-3">
            <ToggleGroup
              aria-label="Item kind"
              className="w-full *:flex-1"
              value={[search.tab]}
              onValueChange={(next) => {
                const tab = next[0];
                if (tab === "pullRequest" || tab === "issue") {
                  update({ tab, view: "open", item: undefined });
                }
              }}
            >
              <Toggle value="pullRequest">
                <PullRequestGlyph.pullRequest />
                Pull requests
                {tabCount("pullRequest")}
              </Toggle>
              <Toggle value="issue">
                <CircleDotIcon />
                Issues
                {tabCount("issue")}
              </Toggle>
            </ToggleGroup>
            <PullRequestSearchInput
              value={search.q ?? ""}
              label={search.tab === "issue" ? "Filter issues" : "Filter pull requests"}
              placeholder={search.tab === "issue" ? "Filter issues" : "Filter pull requests"}
              onChange={(q) => update({ q: q || undefined })}
              onSubmit={(q) => update({ q: q || undefined })}
            />
            <div className="flex flex-wrap items-center gap-1.5">
              {search.scope === "mine" ? (
                <SharedTooltipTrigger
                  render={
                    <span className="inline-flex h-6 items-center gap-1 rounded-full border border-primary/30 bg-primary/8 pr-0.5 pl-2 text-xs text-foreground" />
                  }
                  label={MINE_DESCRIPTIONS[search.tab]}
                >
                  <UserIcon aria-hidden className="size-3" />
                  Mine
                  <button
                    type="button"
                    aria-label="Remove the Mine filter"
                    className="ml-0.5 inline-flex size-5 cursor-pointer items-center justify-center rounded-full text-muted-foreground hover:bg-accent hover:text-foreground"
                    onClick={() => update({ scope: "all", item: undefined })}
                  >
                    <XIcon className="size-3" />
                  </button>
                </SharedTooltipTrigger>
              ) : (
                <button
                  type="button"
                  className="inline-flex h-6 cursor-pointer items-center gap-1 rounded-full border border-dashed px-2 text-xs text-muted-foreground hover:bg-accent hover:text-foreground"
                  onClick={() => update({ scope: "mine", item: undefined })}
                >
                  <PlusIcon aria-hidden className="size-3" />
                  Mine
                </button>
              )}
              <SharedTooltipTrigger
                render={
                  <button
                    type="button"
                    aria-pressed={search.attention === true}
                    className={cn(
                      "inline-flex h-6 cursor-pointer items-center gap-1 rounded-full border px-2 text-xs",
                      search.attention === true
                        ? "border-info/40 bg-info/10 text-foreground"
                        : "border-border text-muted-foreground hover:bg-accent hover:text-foreground",
                    )}
                    onClick={() =>
                      update({ attention: search.attention === true ? undefined : true })
                    }
                  />
                }
                label="Only what needs you: reviews, requested changes, failing checks, and new replies"
              >
                <ZapIcon aria-hidden className="size-3" />
                Attention
              </SharedTooltipTrigger>
              <ToggleGroup
                aria-label="State"
                className={search.tab === "issue" ? "w-full *:flex-1" : "ml-auto"}
                value={[search.view]}
                onValueChange={(next) => {
                  const view = VIEWS[search.tab].find(({ value }) => value === next[0]);
                  if (view !== undefined) update({ view: view.value, item: undefined });
                }}
              >
                {VIEWS[search.tab].map(({ value, label }) => (
                  <Toggle key={value} value={value}>
                    {label}
                    {search.tab === "issue" && value !== "done" ? (
                      <span className="text-3xs text-muted-foreground tabular-nums">
                        {openItems.filter(
                          (item) => item.kind === "issue" && bucketOf(item) === value,
                        ).length || ""}
                      </span>
                    ) : null}
                  </Toggle>
                ))}
              </ToggleGroup>
            </div>
          </div>
          <div className="min-h-0 flex-1 overflow-y-auto p-1.5">
            {shown.error !== null ? (
              <div className="m-1.5 flex items-center justify-between gap-3 rounded-lg border border-warning/30 bg-warning-surface px-3 py-2 text-xs">
                <span>{shown.error}</span>
                <Button size="xs" variant="outline" onClick={shown.refresh}>
                  Retry
                </Button>
              </div>
            ) : null}
            {visible.length === 0 && shown.result === null && shown.isPending ? (
              <PullRequestListGhost />
            ) : visible.length === 0 ? (
              <EmptyList
                filtered={(search.q ?? "").length > 0 || search.attention === true}
                kind={search.tab}
              />
            ) : (
              <ul className="flex flex-col gap-px">
                {visible.map((item) => (
                  <li key={`${item.kind}:${item.number}`}>
                    <InboxRow
                      item={item}
                      bucket={bucketOf(item)}
                      workspace={workspaceForItem(item, workspaces)}
                      selected={isSelected(item)}
                      moves={
                        item.kind === "pullRequest" || moveIssue === null || meta === null
                          ? null
                          : {
                              states: meta.issueStates,
                              onMove: (moved, state) => void moveIssue(moved, state),
                            }
                      }
                      onSelect={select}
                      onOpenWorkspace={(workspace) => void openWorkspace(environmentId, workspace)}
                    />
                  </li>
                ))}
              </ul>
            )}
            {shown.result?.truncated ? (
              <p className="px-3 py-2 text-2xs text-muted-foreground">
                Showing the most recently updated.
              </p>
            ) : null}
          </div>
        </section>

        <section aria-label="Details" className="flex min-w-0 flex-1 flex-col">
          {selected === null || meta === null ? (
            <Empty>
              <EmptyMedia variant="icon">
                {search.tab === "issue" ? <CircleDotIcon /> : <PullRequestGlyph.pullRequest />}
              </EmptyMedia>
              <EmptyHeader>
                <EmptyTitle>
                  {search.tab === "issue" ? "Pick an issue" : "Pick a pull request"}
                </EmptyTitle>
                <EmptyDescription>
                  Read and reply here, or hand it to an agent in its workspace.
                </EmptyDescription>
              </EmptyHeader>
            </Empty>
          ) : (
            <div className="mx-auto flex min-h-0 w-full max-w-240 flex-1 flex-col">
              <InboxWorkspaceBar
                environmentId={environmentId}
                projectId={projectId}
                item={selected}
                repository={repository}
                viewer={meta.viewer}
                workspace={workspaceForItem(selected, workspaces)}
              />
              <InboxRepositoryContext value={repository}>
                <div className="flex min-h-0 flex-1 flex-col overflow-hidden">
                  {selected.kind === "pullRequest" ? (
                    <PullRequestDetailPanel
                      key={`pr:${selected.number}`}
                      environmentId={environmentId}
                      getShortcutContext={getShortcutContext}
                      shortcutsEnabled
                      reference={{
                        projectId,
                        repository,
                        number: selected.number,
                        host: meta.host,
                      }}
                      onSelectPullRequest={(reference) => {
                        if (reference.repository.toLowerCase() === repository.toLowerCase()) {
                          update({ tab: "pullRequest", item: reference.number });
                        }
                      }}
                    />
                  ) : (
                    <IssueDetailPanel
                      key={`issue:${selected.number}`}
                      environmentId={environmentId}
                      reference={issuePanelReference({
                        projectId,
                        tracker: GITHUB_TRACKER,
                        host: meta.host,
                        scope: repository,
                        key: String(selected.number),
                      })}
                      onSelectPullRequest={(reference) => {
                        if (reference.repository.toLowerCase() === repository.toLowerCase()) {
                          update({ tab: "pullRequest", item: reference.number });
                        }
                      }}
                    />
                  )}
                </div>
              </InboxRepositoryContext>
            </div>
          )}
        </section>
      </div>
    </SidebarInset>
  );
}

function EmptyList({ filtered, kind }: { filtered: boolean; kind: InboxItemKind }) {
  const noun = kind === "issue" ? "issues" : "pull requests";
  return (
    <div className="flex flex-col items-center gap-1 px-6 py-12 text-center">
      <InboxIcon aria-hidden className="mb-1 size-6 text-muted-foreground/60" />
      <p className="text-sm font-medium">{filtered ? "Nothing matches" : `No ${noun}`}</p>
      <p className="text-xs text-muted-foreground">
        {filtered ? "Clear a filter to see more." : "You're all caught up here."}
      </p>
    </div>
  );
}
