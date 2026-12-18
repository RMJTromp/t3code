import {
  isListedThreadLineage,
  normalizeWorkspacePath,
  workspaceForPath,
  type EnvironmentId,
  type OrchestrationV2AppThreadLineage,
  type ProjectId,
  type Workspace,
  type WorkspaceIssue,
  type WorkspaceStack,
  type WorkspaceStackLayer,
  type WorkspaceLogEvent,
} from "@t3tools/contracts";

/** Matches the server's retained window so a long-lived tab cannot grow without bound. */
const LOG_MAX_CHARS = 256 * 1024;

export function accumulateWorkspaceLog(log: string, event: WorkspaceLogEvent): string {
  const next = event.type === "snapshot" ? event.text : log + event.text;
  return next.length <= LOG_MAX_CHARS ? next : next.slice(-LOG_MAX_CHARS);
}

export function sameWorkspacePath(left: string | null, right: string | null): boolean {
  if (left === null || right === null) return false;
  return normalizeWorkspacePath(left) === normalizeWorkspacePath(right);
}

interface ThreadLineageCandidate {
  readonly id: string;
  readonly lineage: {
    readonly parentThreadId: string | null;
    readonly relationshipToParent: OrchestrationV2AppThreadLineage["relationshipToParent"];
    readonly sideChat?: boolean | undefined;
    readonly workflowStep?: boolean | undefined;
  };
}

interface WorkspaceThreadCandidate extends ThreadLineageCandidate {
  readonly projectId: ProjectId;
  readonly worktreePath: string | null;
  readonly archivedAt: string | null;
  readonly createdAt: string;
}

/** Subagents, side chats, and workflow steps live under their parent, not as standalone tabs or rows. */
export function isUserChat(thread: Pick<ThreadLineageCandidate, "lineage">): boolean {
  return isListedThreadLineage(thread.lineage as OrchestrationV2AppThreadLineage);
}

export function owningUserChatIdFromMap<T extends ThreadLineageCandidate>(
  byId: ReadonlyMap<string, T>,
  threadId: string,
): T["id"] | null {
  let current = byId.get(threadId);
  // Bounded by the map size so a malformed parent cycle cannot spin.
  for (let hops = 0; current && hops <= byId.size; hops += 1) {
    if (isUserChat(current)) return current.id;
    const parentId = current.lineage.parentThreadId;
    current = parentId === null ? undefined : byId.get(parentId);
  }
  return null;
}

/** The user chat a chat descends from through subagents: itself unless it is a subagent. */
export function owningUserChatId<T extends ThreadLineageCandidate>(
  threads: ReadonlyArray<T>,
  threadId: string,
): T["id"] | null {
  return owningUserChatIdFromMap(
    new Map(threads.map((thread) => [thread.id, thread] as const)),
    threadId,
  );
}

/** Unarchived subagent chats by the user chat they descend from, which they keep busy. */
export function subagentsByChat<
  T extends Pick<WorkspaceThreadCandidate, "id" | "lineage" | "archivedAt">,
>(threads: ReadonlyArray<T>): ReadonlyMap<T["id"], ReadonlyArray<T>> {
  const byId = new Map(threads.map((thread) => [thread.id, thread] as const));
  const byChat = new Map<T["id"], Array<T>>();
  for (const thread of threads) {
    if (thread.lineage.relationshipToParent !== "subagent" || thread.archivedAt !== null) continue;
    const owner = owningUserChatIdFromMap(byId, thread.id);
    if (owner === null) continue;
    const siblings = byChat.get(owner);
    if (siblings) siblings.push(thread);
    else byChat.set(owner, [thread]);
  }
  return byChat;
}

/** Unarchived subagents grouped first by environment, then by owning user chat id. */
export function subagentsByEnvironment<
  T extends Pick<WorkspaceThreadCandidate, "id" | "lineage" | "archivedAt"> & {
    readonly environmentId: EnvironmentId;
  },
>(threads: ReadonlyArray<T>): ReadonlyMap<EnvironmentId, ReadonlyMap<T["id"], ReadonlyArray<T>>> {
  const byEnv = new Map<EnvironmentId, Array<T>>();
  for (const thread of threads) {
    const group = byEnv.get(thread.environmentId);
    if (group) group.push(thread);
    else byEnv.set(thread.environmentId, [thread]);
  }
  const result = new Map<EnvironmentId, ReadonlyMap<T["id"], ReadonlyArray<T>>>();
  for (const [environmentId, envThreads] of byEnv) {
    result.set(environmentId, subagentsByChat(envThreads));
  }
  return result;
}

/** A workspace's chats are its project's threads that run in its folder. */
export function threadsForWorkspace<T extends WorkspaceThreadCandidate>(
  threads: ReadonlyArray<T>,
  workspace: Pick<Workspace, "projectId" | "worktreePath" | "mergeAgentThreadId">,
): ReadonlyArray<T> {
  return threads
    .filter(
      (thread) =>
        thread.archivedAt === null &&
        isUserChat(thread) &&
        thread.id !== workspace.mergeAgentThreadId &&
        thread.projectId === workspace.projectId &&
        sameWorkspacePath(thread.worktreePath, workspace.worktreePath),
    )
    .toSorted((left, right) => left.createdAt.localeCompare(right.createdAt));
}

interface WorkspaceDraftCandidate {
  readonly projectId: ProjectId;
  readonly worktreePath: string | null;
  readonly threadId: string;
  readonly createdAt: string;
  readonly promotedTo?: unknown;
}

export interface WorkspaceDraftTab<K extends string> {
  readonly draftId: K;
  readonly threadId: string;
  readonly createdAt: string;
  readonly hasContent: boolean;
}

/**
 * A workspace's unsent drafts, oldest first. Empty drafts only show while open,
 * so a draft abandoned before typing leaves no tab behind.
 */
export function draftsForWorkspace<K extends string>(
  sessions: Readonly<Record<K, WorkspaceDraftCandidate>>,
  workspace: Pick<Workspace, "projectId" | "worktreePath">,
  options: {
    readonly activeDraftId: string | null;
    readonly sentThreadIds: ReadonlySet<string>;
    readonly hasContent: (draftId: K) => boolean;
  },
): ReadonlyArray<WorkspaceDraftTab<K>> {
  return (Object.entries(sessions) as Array<[K, WorkspaceDraftCandidate]>)
    .filter(
      ([, session]) =>
        session.promotedTo == null &&
        session.projectId === workspace.projectId &&
        sameWorkspacePath(session.worktreePath, workspace.worktreePath) &&
        !options.sentThreadIds.has(session.threadId),
    )
    .toSorted(([, left], [, right]) => left.createdAt.localeCompare(right.createdAt))
    .map(([draftId, session]) => ({
      draftId,
      threadId: session.threadId,
      createdAt: session.createdAt,
      hasContent: options.hasContent(draftId),
    }))
    .filter((draft) => draft.hasContent || draft.draftId === options.activeDraftId);
}

export type WorkspaceTab<T, K extends string> =
  | { readonly kind: "thread"; readonly key: string; readonly at: string; readonly thread: T }
  | {
      readonly kind: "draft";
      readonly key: K;
      readonly at: string;
      readonly draft: WorkspaceDraftTab<K>;
    };

/**
 * Chats and drafts in the order their tabs opened, never by activity. A sent
 * chat keeps its draft's place when `openedAt` remembers it.
 */
export function orderWorkspaceTabs<
  T extends { readonly id: string; readonly createdAt: string },
  K extends string,
>(
  members: ReadonlyArray<T>,
  drafts: ReadonlyArray<WorkspaceDraftTab<K>>,
  openedAt: Readonly<Record<string, string>>,
): ReadonlyArray<WorkspaceTab<T, K>> {
  const tabs: Array<WorkspaceTab<T, K>> = [
    ...members.map((thread) => ({
      kind: "thread" as const,
      key: thread.id,
      at: openedAt[thread.id] ?? thread.createdAt,
      thread,
    })),
    ...drafts.map((draft) => ({
      kind: "draft" as const,
      key: draft.draftId,
      at: draft.createdAt,
      draft,
    })),
  ];
  return tabs.toSorted((left, right) => left.at.localeCompare(right.at));
}

/** Project threads that predate workspaces or came from clients without them. */
export function unassignedProjectThreads<T extends WorkspaceThreadCandidate>(
  threads: ReadonlyArray<T>,
  projectId: ProjectId,
  workspaces: ReadonlyArray<Workspace>,
): ReadonlyArray<T> {
  return threads.filter(
    (thread) =>
      thread.archivedAt === null &&
      isUserChat(thread) &&
      thread.projectId === projectId &&
      !workspaces.some(
        (workspace) =>
          workspace.projectId === projectId &&
          sameWorkspacePath(thread.worktreePath, workspace.worktreePath),
      ),
  );
}

export function workspaceDraftSlot(workspace: Pick<Workspace, "id">): string {
  return `#fork-workspace:${workspace.id}`;
}

export function workspaceAcceptsChats(workspace: Pick<Workspace, "status">): boolean {
  return workspace.status === "ready" || workspace.status === "failed";
}

export type NewThreadRouting =
  | { readonly kind: "upstream" }
  | { readonly kind: "workspace"; readonly workspace: Workspace }
  | { readonly kind: "choose-workspace" };

/**
 * Where an upstream "new thread" request goes. Projectless chats and explicit
 * worktree requests keep upstream behavior; other project chats belong to a
 * workspace, preferably the one the user is looking at.
 */
export function routeNewThread(input: {
  readonly isScratchProject: boolean;
  readonly projectId: ProjectId;
  readonly requestedWorktreePath: string | null | undefined;
  readonly currentWorktreePath: string | null;
  readonly workspaces: ReadonlyArray<Workspace>;
}): NewThreadRouting {
  if (input.isScratchProject) return { kind: "upstream" };
  const inProject = input.workspaces.filter(
    (workspace) => workspace.projectId === input.projectId && workspaceAcceptsChats(workspace),
  );
  if (input.requestedWorktreePath) {
    const requested = workspaceForPath(inProject, input.requestedWorktreePath);
    return requested ? { kind: "workspace", workspace: requested } : { kind: "upstream" };
  }
  const current =
    input.currentWorktreePath === null
      ? null
      : workspaceForPath(inProject, input.currentWorktreePath);
  return current ? { kind: "workspace", workspace: current } : { kind: "choose-workspace" };
}

/** The tab to show after closing `closingKey`: the next one, else the previous. */
export function neighbourAfterClose(
  keys: ReadonlyArray<string>,
  closingKey: string,
): string | null {
  const index = keys.indexOf(closingKey);
  if (index < 0) return null;
  return keys[index + 1] ?? keys[index - 1] ?? null;
}

interface ThreadRunTimes {
  readonly createdAt: string;
  readonly latestRun: {
    readonly requestedAt: string | null;
    readonly completedAt: string | null;
  } | null;
}

/**
 * When a chat last handed control back: its latest turn's end, or while a turn
 * runs, when it was asked for. Tool calls and streaming never move it, so
 * working agents hold their place instead of reshuffling the list.
 */
export function threadLastTurnAt(thread: ThreadRunTimes): string {
  return thread.latestRun?.completedAt ?? thread.latestRun?.requestedAt ?? thread.createdAt;
}

/**
 * A workspace's newest turn start or end. The server remembers it past archived
 * and deleted chats; live chats still count so a reply moves it at once. A
 * workspace that never ran a turn dates from its creation.
 */
export function workspaceLastActivity(
  workspace: Pick<Workspace, "createdAt" | "lastTurnAt">,
  members: ReadonlyArray<ThreadRunTimes>,
): string {
  const remembered =
    workspace.lastTurnAt !== null && workspace.lastTurnAt > workspace.createdAt
      ? workspace.lastTurnAt
      : workspace.createdAt;
  return members.reduce((latest, thread) => {
    const at = threadLastTurnAt(thread);
    return at > latest ? at : latest;
  }, remembered);
}

const COMMIT_SHA = /^[0-9a-f]{40}$/;

/** The checked-out branch, else the detached commit, else the city name before a worktree exists. */
export function workspaceBranchLabel(
  workspace: Pick<Workspace, "branch" | "detachedHead" | "name">,
): string {
  const { branch, detachedHead } = workspace;
  if (branch !== null && !COMMIT_SHA.test(branch)) return branch;
  const commit = detachedHead ?? branch;
  return commit === null ? workspace.name : `detached @${commit.slice(0, 7)}`;
}

/** The issue it was started for while that branch is checked out, and those its pull request closes. */
export function workspaceIssueNumbers(
  workspace: Pick<
    Workspace,
    "branch" | "linkedIssueNumber" | "linkedIssueBranch" | "closingIssueNumbers"
  >,
): ReadonlyArray<number> {
  const { linkedIssueNumber, linkedIssueBranch } = workspace;
  const started =
    linkedIssueNumber !== null &&
    (linkedIssueBranch === null || linkedIssueBranch === workspace.branch)
      ? [linkedIssueNumber]
      : [];
  return [...new Set([...started, ...workspace.closingIssueNumbers])];
}

export type WorkspaceStackRow =
  | { readonly type: "workspace"; readonly workspace: Workspace }
  | { readonly type: "layer"; readonly layer: WorkspaceStackLayer };

export type WorkspaceListEntry =
  | { readonly type: "workspace"; readonly workspace: Workspace }
  | {
      readonly type: "stack";
      readonly key: string;
      readonly rows: ReadonlyArray<WorkspaceStackRow>;
    };

const stackKeyOf = (stack: WorkspaceStack) =>
  [stack.trunk, ...stack.layers.map(({ branch }) => branch)].join("\u0000");

/**
 * Workspaces in the order given, with a stack's layers gathered bottom to top where its most
 * recent one sits. A parent layer without a workspace keeps its place unless it merged, so the
 * chain stays readable; layers above the top workspace are left out.
 */
export function workspaceListEntries(
  workspaces: ReadonlyArray<Workspace>,
): ReadonlyArray<WorkspaceListEntry> {
  const entries: Array<WorkspaceListEntry> = [];
  const placed = new Set<string>();
  for (const workspace of workspaces) {
    const stack = workspace.stack;
    const key = stack === null ? null : stackKeyOf(stack);
    const top =
      stack === null
        ? -1
        : stack.layers.findLastIndex(({ branch }) =>
            workspaces.some(
              (member) =>
                member.branch === branch &&
                member.stack !== null &&
                stackKeyOf(member.stack) === key,
            ),
          );
    if (stack === null || key === null || top === -1) {
      entries.push({ type: "workspace", workspace });
      continue;
    }
    if (placed.has(key)) continue;
    placed.add(key);
    const rows = stack.layers.slice(0, top + 1).flatMap((layer): Array<WorkspaceStackRow> => {
      const holder = workspaces.find(
        (member) =>
          member.branch === layer.branch &&
          member.stack !== null &&
          stackKeyOf(member.stack) === key,
      );
      if (holder !== undefined) return [{ type: "workspace", workspace: holder }];
      return layer.pullRequest?.state === "merged" ? [] : [{ type: "layer", layer }];
    });
    entries.push({ type: "stack", key, rows });
  }
  return entries;
}

/** "3h ago" → "3h", "just now" → "now", as upstream's sidebar shortens it. */
export function compactRelativeTime(label: string): string {
  if (label === "just now") return "now";
  return label.endsWith(" ago") ? label.slice(0, -4) : label;
}

/**
 * The issue as a fenced Markdown block, how to link a pull request to it, then a
 * blank line so typing continues below it. The fence outgrows any backtick run in the body, so the body's own
 * code blocks cannot close it early.
 */
export function formatIssueForPrompt(issue: WorkspaceIssue): string {
  const body = issue.body?.trim() ?? "";
  const longestRun = Math.max(0, ...(body.match(/`+/g) ?? []).map((run) => run.length));
  const fence = "`".repeat(Math.max(3, longestRun + 1));
  const heading = `## [#${issue.number}: ${issue.title}](${issue.url})`;
  const content = body.length > 0 ? `${heading}\n\n${body}` : heading;
  return `${fence}md\n${content}\n${fence}\n\nIf you open a pull request, put \`Closes #${issue.number}\` in its description.\n\n`;
}

/**
 * Pull requests and issues for a `#` query. Digits match the number's start,
 * anything else the title; an exact number comes first, then newest first.
 */
export function matchHashReferences<T extends { readonly number: number; readonly title: string }>(
  candidates: ReadonlyArray<T>,
  query: string,
  limit: number,
): ReadonlyArray<T> {
  const trimmed = query.trim().toLowerCase();
  const byNumber = /^\d+$/.test(trimmed);
  const exact = byNumber ? Number(trimmed) : null;
  return candidates
    .filter((candidate) =>
      trimmed.length === 0
        ? true
        : byNumber
          ? String(candidate.number).startsWith(trimmed)
          : candidate.title.toLowerCase().includes(trimmed),
    )
    .toSorted(
      (left, right) =>
        Number(right.number === exact) - Number(left.number === exact) ||
        right.number - left.number,
    )
    .slice(0, limit);
}
