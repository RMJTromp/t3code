/**
 * Fork-owned: Conductor-style workspaces. A workspace is a durable git worktree
 * that groups the project's threads whose `worktreePath` matches its path.
 * See docs/fork/README.md for the boundary rules this layer follows.
 */
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as Rpc from "effect/rpc/Rpc";

import {
  AuthOrchestrationReadScope,
  AuthSourceControlWriteScope,
  EnvironmentAuthorizationError,
} from "../auth.ts";
import {
  IsoDateTime,
  PositiveInt,
  ProjectId,
  ThreadId,
  TrimmedNonEmptyString,
} from "../baseSchemas.ts";
import { OrchestrationMessageContext } from "../composerContext.ts";
import { PullRequestState } from "../pullRequest.ts";
import { InboxCounts, InboxItemKind, InboxResult, InboxScope, InboxState } from "./inbox.ts";
import { ModelSelection } from "../modelSelection.ts";
import { RuntimeMode } from "../providerPolicy.ts";

export const WorkspaceId = TrimmedNonEmptyString.pipe(Schema.brand("WorkspaceId"));
export type WorkspaceId = typeof WorkspaceId.Type;

export const WorkspaceStatus = Schema.Literals([
  "creating",
  "ready",
  "archiving",
  "archived",
  "failed",
]);
export type WorkspaceStatus = typeof WorkspaceStatus.Type;

export const WorkspacePendingOperation = Schema.Literals(["create", "archive", "unarchive"]);
export type WorkspacePendingOperation = typeof WorkspacePendingOperation.Type;

export const WorkspaceScriptKind = Schema.Literals(["setup", "archive"]);
export type WorkspaceScriptKind = typeof WorkspaceScriptKind.Type;

export const WorkspaceScriptRun = Schema.Struct({
  kind: WorkspaceScriptKind,
  command: Schema.String,
  phase: Schema.Literals(["running", "succeeded", "failed"]),
  exitCode: Schema.NullOr(Schema.Int),
  startedAt: IsoDateTime,
  endedAt: Schema.NullOr(IsoDateTime),
});
export type WorkspaceScriptRun = typeof WorkspaceScriptRun.Type;

export const WorkspaceRunningScript = Schema.Struct({
  scriptId: TrimmedNonEmptyString,
  name: TrimmedNonEmptyString,
  threadId: ThreadId,
  terminalId: TrimmedNonEmptyString,
});
export type WorkspaceRunningScript = typeof WorkspaceRunningScript.Type;

/** A named project script a workspace can run on demand from the right panel. */
export const ProjectExtraScript = Schema.Struct({
  id: TrimmedNonEmptyString,
  name: Schema.String,
  command: Schema.String,
});
export type ProjectExtraScript = typeof ProjectExtraScript.Type;

/**
 * Workspace settings for a project. An empty setup or archive falls back to t3.json, and an empty
 * target branch to the repository's default branch.
 */
export const ProjectWorkspaceScripts = Schema.Struct({
  projectId: ProjectId,
  setup: Schema.String,
  archive: Schema.String,
  scripts: Schema.Array(ProjectExtraScript),
  targetBranch: Schema.String.pipe(Schema.withDecodingDefault(Effect.succeed(""))),
});
export type ProjectWorkspaceScripts = typeof ProjectWorkspaceScripts.Type;

/** Write payload for `setProjectScripts`; omitting `targetBranch` preserves the stored value. */
export const SetProjectWorkspaceScriptsInput = Schema.Struct({
  ...ProjectWorkspaceScripts.fields,
  targetBranch: Schema.optional(Schema.String),
});
export type SetProjectWorkspaceScriptsInput = typeof SetProjectWorkspaceScriptsInput.Type;

/** How the worktree is made; kept on the workspace so a retry repeats it. */
export const WorkspaceCheckout = Schema.Union([
  /** A new branch cut from `baseRef`, named after its city until the first message names it. */
  Schema.Struct({ type: Schema.Literal("new"), startFromOrigin: Schema.Boolean }),
  /** The existing `branch`, local or on origin. */
  Schema.Struct({ type: Schema.Literal("branch") }),
  Schema.Struct({ type: Schema.Literal("pullRequest"), number: PositiveInt }),
  /** A new branch stacked locally with gh-stack on top of open pull request `number`. */
  Schema.Struct({ type: Schema.Literal("stack"), number: PositiveInt }),
]);
export type WorkspaceCheckout = typeof WorkspaceCheckout.Type;

const DEFAULT_WORKSPACE_CHECKOUT: WorkspaceCheckout = { type: "new", startFromOrigin: true };

export const WorkspaceBranchPullRequest = Schema.Struct({
  number: PositiveInt,
  url: TrimmedNonEmptyString,
  state: PullRequestState,
  isDraft: Schema.Boolean,
});
export type WorkspaceBranchPullRequest = typeof WorkspaceBranchPullRequest.Type;

export const WorkspaceStackLayer = Schema.Struct({
  branch: TrimmedNonEmptyString,
  pullRequest: Schema.NullOr(
    Schema.Struct({ number: PositiveInt, state: PullRequestState, isDraft: Schema.Boolean }),
  ),
});
export type WorkspaceStackLayer = typeof WorkspaceStackLayer.Type;

export const WorkspaceStack = Schema.Struct({
  tracked: Schema.Literals(["local", "github"]),
  number: Schema.NullOr(PositiveInt),
  trunk: TrimmedNonEmptyString,
  /** Bottom (next to the trunk) to top. */
  layers: Schema.Array(WorkspaceStackLayer),
});
export type WorkspaceStack = typeof WorkspaceStack.Type;

export const workspaceStackKey = (stack: {
  readonly trunk: string;
  readonly layers: ReadonlyArray<{ readonly branch: string }>;
}): string => [stack.trunk, ...stack.layers.map(({ branch }) => branch)].join("\u0000");

/** A branch on a remote that a workspace merges in. */
export const WorkspaceMergeSource = Schema.Struct({
  remote: TrimmedNonEmptyString,
  branch: TrimmedNonEmptyString,
});
export type WorkspaceMergeSource = typeof WorkspaceMergeSource.Type;

/** The git command changing a workspace's files right now. */
export const WorkspaceSync = Schema.Struct({
  action: Schema.Literals(["pull", "merge", "rebase"]),
  source: WorkspaceMergeSource,
});
export type WorkspaceSync = typeof WorkspaceSync.Type;

export const Workspace = Schema.Struct({
  id: WorkspaceId,
  projectId: ProjectId,
  name: TrimmedNonEmptyString,
  worktreePath: TrimmedNonEmptyString,
  branch: Schema.NullOr(TrimmedNonEmptyString),
  detachedHead: Schema.NullOr(TrimmedNonEmptyString).pipe(
    Schema.withDecodingDefault(Effect.succeed(null)),
  ),
  baseRef: Schema.NullOr(TrimmedNonEmptyString),
  /** The target branch picked at creation. */
  targetRef: Schema.NullOr(TrimmedNonEmptyString).pipe(
    Schema.withDecodingDefault(Effect.succeed(null)),
  ),
  status: WorkspaceStatus,
  pendingOperation: Schema.NullOr(WorkspacePendingOperation),
  error: Schema.NullOr(Schema.String),
  lastScript: Schema.NullOr(WorkspaceScriptRun),
  /** The terminal showing setup output, in the chat whose right panel opens it. */
  setupTerminal: Schema.NullOr(
    Schema.Struct({ threadId: ThreadId, terminalId: TrimmedNonEmptyString }),
  ).pipe(Schema.withDecodingDefault(Effect.succeed(null))),
  /** Extra project scripts running in this workspace's terminals. */
  runningScripts: Schema.Array(WorkspaceRunningScript).pipe(
    Schema.withDecodingDefault(Effect.succeed([])),
  ),
  /** True from creation until its setup script has finished, whether or not one ran. */
  setupPending: Schema.Boolean.pipe(Schema.withDecodingDefault(Effect.succeed(false))),
  checkout: WorkspaceCheckout.pipe(
    Schema.withDecodingDefault(Effect.succeed(DEFAULT_WORKSPACE_CHECKOUT)),
  ),
  createdAt: IsoDateTime,
  archivedAt: Schema.NullOr(IsoDateTime),
  /** Newest turn start or end in its chats, kept after those chats are archived or deleted. */
  lastTurnAt: Schema.NullOr(IsoDateTime).pipe(Schema.withDecodingDefault(Effect.succeed(null))),
  /** Commits on origin's copy of `baseRef` that the branch lacks; null until first counted. */
  behindBy: Schema.NullOr(Schema.Int).pipe(Schema.withDecodingDefault(Effect.succeed(null))),
  /**
   * Commits pushed to the branch's own remote that it lacks, leaving out those already on
   * `baseRef`, so adding `behindBy` never counts a commit twice; null until first counted.
   */
  behindRemoteBy: Schema.NullOr(Schema.Int).pipe(Schema.withDecodingDefault(Effect.succeed(null))),
  /** The chat that resolves merge conflicts, reused for each one and left out of the sidebar. */
  mergeAgentThreadId: Schema.NullOr(ThreadId).pipe(
    Schema.withDecodingDefault(Effect.succeed(null)),
  ),
  /** The GitHub issue this workspace was started for, or linked to later. */
  linkedIssueNumber: Schema.NullOr(PositiveInt).pipe(
    Schema.withDecodingDefault(Effect.succeed(null)),
  ),
  /** The branch that issue's work is on; null for records older than this field. */
  linkedIssueBranch: Schema.NullOr(TrimmedNonEmptyString).pipe(
    Schema.withDecodingDefault(Effect.succeed(null)),
  ),
  pullRequest: Schema.NullOr(WorkspaceBranchPullRequest).pipe(
    Schema.withDecodingDefault(Effect.succeed(null)),
  ),
  closingIssueNumbers: Schema.Array(PositiveInt).pipe(
    Schema.withDecodingDefault(Effect.succeed([])),
  ),
  stack: Schema.NullOr(WorkspaceStack).pipe(Schema.withDecodingDefault(Effect.succeed(null))),
  diverged: Schema.Boolean.pipe(Schema.withDecodingDefault(Effect.succeed(false))),
  syncing: Schema.NullOr(WorkspaceSync).pipe(Schema.withDecodingDefault(Effect.succeed(null))),
  /** When archiving sent the linked issue back to Todo; restoring clears it. */
  issueReturnedAt: Schema.NullOr(IsoDateTime).pipe(
    Schema.withDecodingDefault(Effect.succeed(null)),
  ),
  /** A pull request linked by hand; one on its branch or checkout belongs to it without this. */
  linkedPullRequestNumber: Schema.NullOr(PositiveInt).pipe(
    Schema.withDecodingDefault(Effect.succeed(null)),
  ),
  /** The closing reference T3 Code added for the linked issue; unlinking removes only this one. */
  addedClosingReference: Schema.NullOr(
    Schema.Struct({
      issueNumber: PositiveInt,
      pullRequestNumber: PositiveInt,
      pullRequestUrl: TrimmedNonEmptyString,
    }),
  ).pipe(Schema.withDecodingDefault(Effect.succeed(null))),
});
export type Workspace = typeof Workspace.Type;

/** The first event carries the whole retained log, later ones only what was appended. */
export const WorkspaceLogEvent = Schema.Union([
  Schema.Struct({ type: Schema.Literal("snapshot"), text: Schema.String }),
  Schema.Struct({ type: Schema.Literal("append"), text: Schema.String }),
]);
export type WorkspaceLogEvent = typeof WorkspaceLogEvent.Type;

export class WorkspaceError extends Schema.TaggedError<WorkspaceError>()("WorkspaceError", {
  reason: Schema.Literals([
    "not-found",
    "project-not-found",
    "invalid-state",
    "agents-running",
    "uncommitted-changes",
    "git-failed",
    "script-failed",
    "persistence-failed",
    "github-cli-unavailable",
  ]),
  message: Schema.String,
  /** Uncommitted and untracked paths when `reason` is `uncommitted-changes`. */
  changedFiles: Schema.optional(Schema.Array(Schema.String)),
}) {}

/** What the new-workspace composer sends; the server sends it once the workspace exists. */
export const WorkspaceFirstMessage = Schema.Struct({
  text: TrimmedNonEmptyString,
  context: Schema.optional(OrchestrationMessageContext),
  title: TrimmedNonEmptyString,
  modelSelection: ModelSelection,
  runtimeMode: RuntimeMode,
});
export type WorkspaceFirstMessage = typeof WorkspaceFirstMessage.Type;

export const WorkspaceCreateInput = Schema.Struct({
  projectId: ProjectId,
  /** The client's draft for this workspace; setup output streams into its terminal. */
  setupThreadId: Schema.optional(ThreadId),
  /** Local branch name the new branch starts from; the default branch when absent. */
  baseRef: Schema.optional(TrimmedNonEmptyString),
  checkout: Schema.optional(
    Schema.Union([
      Schema.Struct({ type: Schema.Literal("new"), startFromOrigin: Schema.Boolean }),
      Schema.Struct({ type: Schema.Literal("branch"), branch: TrimmedNonEmptyString }),
      Schema.Struct({ type: Schema.Literal("pullRequest"), number: PositiveInt }),
      Schema.Struct({ type: Schema.Literal("stack"), number: PositiveInt }),
    ]),
  ),
  /** Starts `setupThreadId` as a chat with this message, held until setup finishes. */
  firstMessage: Schema.optional(WorkspaceFirstMessage),
  linkedIssueNumber: Schema.optional(PositiveInt),
});
export type WorkspaceCreateInput = typeof WorkspaceCreateInput.Type;

export const WorkspaceRefInput = Schema.Struct({ workspaceId: WorkspaceId });
export type WorkspaceRefInput = typeof WorkspaceRefInput.Type;

export const WorkspaceArchiveInput = Schema.Struct({
  workspaceId: WorkspaceId,
  /** Separate from `ignoreScriptFailure` so getting past a failed script never discards files. */
  discardChanges: Schema.optional(Schema.Boolean),
  ignoreScriptFailure: Schema.optional(Schema.Boolean),
});
export type WorkspaceArchiveInput = typeof WorkspaceArchiveInput.Type;

/** Moves an issue or pull request to one workspace of its project; null only unlinks it. */
export const WorkspaceLinkItemInput = Schema.Struct({
  projectId: ProjectId,
  kind: InboxItemKind,
  number: PositiveInt,
  workspaceId: Schema.NullOr(WorkspaceId),
});
export type WorkspaceLinkItemInput = typeof WorkspaceLinkItemInput.Type;

export const WorkspaceRunScriptInput = Schema.Struct({
  workspaceId: WorkspaceId,
  scriptId: TrimmedNonEmptyString,
  /** The chat in view; the script runs in a terminal in its right panel. */
  threadId: ThreadId,
});
export type WorkspaceRunScriptInput = typeof WorkspaceRunScriptInput.Type;

/** An open issue from the GitHub CLI; `body` only when one issue is read for a prompt. */
export const WorkspaceIssue = Schema.Struct({
  number: PositiveInt,
  title: Schema.String,
  url: Schema.String,
  body: Schema.optional(Schema.String),
});
export type WorkspaceIssue = typeof WorkspaceIssue.Type;

/** An open pull request from the GitHub CLI, for checking it out in a workspace. */
export const WorkspacePullRequest = Schema.Struct({
  number: PositiveInt,
  title: Schema.String,
  url: Schema.String,
  headBranch: Schema.String,
  baseBranch: Schema.String,
  isDraft: Schema.Boolean.pipe(Schema.withDecodingDefault(Effect.succeed(false))),
});
export type WorkspacePullRequest = typeof WorkspacePullRequest.Type;

/**
 * Every fork mutation travels through one RPC. Upstream's RPC group sits close
 * to a TypeScript complexity limit, so each extra fork RPC risks breaking the
 * build on the next upstream merge.
 */
export const WorkspaceCommand = Schema.Union([
  Schema.Struct({ type: Schema.Literal("create"), ...WorkspaceCreateInput.fields }),
  Schema.Struct({ type: Schema.Literal("archive"), ...WorkspaceArchiveInput.fields }),
  Schema.Struct({ type: Schema.Literal("unarchive"), ...WorkspaceRefInput.fields }),
  Schema.Struct({ type: Schema.Literal("retry"), ...WorkspaceRefInput.fields }),
  Schema.Struct({ type: Schema.Literal("runScript"), ...WorkspaceRunScriptInput.fields }),
  Schema.Struct({ type: Schema.Literal("linkItem"), ...WorkspaceLinkItemInput.fields }),
  /** Merges origin's latest `baseRef` into the branch. */
  Schema.Struct({ type: Schema.Literal("updateFromBase"), ...WorkspaceRefInput.fields }),
  Schema.Struct({ type: Schema.Literal("trackStack"), ...WorkspaceRefInput.fields }),
  Schema.Struct({
    type: Schema.Literal("setProjectScripts"),
    scripts: SetProjectWorkspaceScriptsInput,
  }),
  // GitHub CLI reads ride the command RPC too, for the same reason; they change nothing.
  Schema.Struct({
    type: Schema.Literals(["listIssues", "listPullRequests"]),
    projectId: ProjectId,
    query: Schema.optional(TrimmedNonEmptyString.check(Schema.isMaxLength(200))),
  }),
  Schema.Struct({
    type: Schema.Literals(["readIssue", "startIssue"]),
    projectId: ProjectId,
    number: PositiveInt,
  }),
  Schema.Struct({
    type: Schema.Literal("inbox"),
    projectId: ProjectId,
    scope: InboxScope,
    state: InboxState,
    /** Skip the short-lived cache, as an explicit refresh does. */
    refresh: Schema.optional(Schema.Boolean),
  }),
  /** Marks an item read up to now, which clears its new-activity attention. */
  Schema.Struct({
    type: Schema.Literal("inboxSeen"),
    projectId: ProjectId,
    kind: InboxItemKind,
    number: PositiveInt,
  }),
]);
export type WorkspaceCommand = typeof WorkspaceCommand.Type;

export const IssueMoveOutcome = Schema.Literals(["moved", "unchanged", "failed"]);
export type IssueMoveOutcome = typeof IssueMoveOutcome.Type;

/** What linking or unlinking an issue did to the branch pull request's closing references. */
export const PullRequestLinkResult = Schema.Struct({
  outcome: Schema.Literals(["linked", "unlinked", "link-failed", "unlink-failed"]),
  pullRequestNumber: PositiveInt,
});
export type PullRequestLinkResult = typeof PullRequestLinkResult.Type;

/** `needs-agent`: the merge hit conflicts or local changes and was undone, for an agent to redo. */
export const WorkspaceUpdateOutcome = Schema.Literals(["updated", "up-to-date", "needs-agent"]);
export type WorkspaceUpdateOutcome = typeof WorkspaceUpdateOutcome.Type;

export const WorkspaceCommandResult = Schema.Struct({
  workspace: Schema.NullOr(Workspace),
  update: Schema.optional(WorkspaceUpdateOutcome),
  /** The merge went to the pull request too. */
  pushed: Schema.optional(Schema.Boolean),
  /** The chat an agent resolves a `needs-agent` merge in. */
  agentThreadId: Schema.optional(ThreadId),
  /** What the `needs-agent` merge was bringing in. */
  mergeSource: Schema.optional(WorkspaceMergeSource),
  stacked: Schema.optional(Schema.Boolean),
  issues: Schema.optional(Schema.Array(WorkspaceIssue)),
  pullRequests: Schema.optional(Schema.Array(WorkspacePullRequest)),
  inbox: Schema.optional(InboxResult),
  /** What linking, unlinking or starting an issue did to its GitHub status. */
  issueMove: Schema.optional(IssueMoveOutcome),
  pullRequestLink: Schema.optional(PullRequestLinkResult),
});
export type WorkspaceCommandResult = typeof WorkspaceCommandResult.Type;

export const WorkspaceStateEvent = Schema.Struct({
  workspaces: Schema.Array(Workspace),
  projectScripts: Schema.Array(ProjectWorkspaceScripts),
  inbox: Schema.Array(InboxCounts).pipe(Schema.withDecodingDefault(Effect.succeed([]))),
});
export type WorkspaceStateEvent = typeof WorkspaceStateEvent.Type;

export const FORK_WORKSPACE_WS_METHODS = {
  forkWorkspacesCommand: "fork.workspaces.command",
  forkSubscribeWorkspaces: "fork.subscribeWorkspaces",
  forkSubscribeWorkspaceLog: "fork.subscribeWorkspaceLog",
} as const;

export const ForkWorkspaceRpcs = [
  Rpc.make(FORK_WORKSPACE_WS_METHODS.forkWorkspacesCommand, {
    payload: WorkspaceCommand,
    success: WorkspaceCommandResult,
    error: Schema.Union([WorkspaceError, EnvironmentAuthorizationError]),
  }),
  Rpc.make(FORK_WORKSPACE_WS_METHODS.forkSubscribeWorkspaces, {
    payload: Schema.Struct({}),
    success: WorkspaceStateEvent,
    error: EnvironmentAuthorizationError,
    stream: true,
  }),
  Rpc.make(FORK_WORKSPACE_WS_METHODS.forkSubscribeWorkspaceLog, {
    payload: WorkspaceRefInput,
    success: WorkspaceLogEvent,
    error: EnvironmentAuthorizationError,
    stream: true,
  }),
] as const;

export const FORK_WORKSPACE_RPC_AGGREGATES = {
  [FORK_WORKSPACE_WS_METHODS.forkWorkspacesCommand]: "fork-workspaces",
  [FORK_WORKSPACE_WS_METHODS.forkSubscribeWorkspaces]: "fork-workspaces",
  [FORK_WORKSPACE_WS_METHODS.forkSubscribeWorkspaceLog]: "fork-workspaces",
} as const;

/** Mutations the client checks before offering them; the server still authorizes. */
export const FORK_WORKSPACE_CLIENT_SCOPES = {
  [FORK_WORKSPACE_WS_METHODS.forkWorkspacesCommand]: AuthSourceControlWriteScope,
} as const;

export const FORK_WORKSPACE_READ_SCOPES = {
  [FORK_WORKSPACE_WS_METHODS.forkSubscribeWorkspaces]: AuthOrchestrationReadScope,
  [FORK_WORKSPACE_WS_METHODS.forkSubscribeWorkspaceLog]: AuthOrchestrationReadScope,
} as const;

/**
 * The fork-owned `workspace` key in t3.json, which upstream's decoder ignores,
 * plus the upstream script fields setup falls back to.
 */
export const WorkspaceProjectFileConfig = Schema.Struct({
  workspace: Schema.optional(
    Schema.Struct({
      setup: Schema.optional(Schema.String),
      archive: Schema.optional(Schema.String),
    }),
  ),
  scripts: Schema.optional(
    Schema.Array(
      Schema.Struct({
        command: Schema.String,
        runOnWorktreeCreate: Schema.optional(Schema.Boolean),
      }),
    ),
  ),
});
export type WorkspaceProjectFileConfig = typeof WorkspaceProjectFileConfig.Type;

export function normalizeWorkspacePath(path: string): string {
  const trimmed = path.trim();
  if (trimmed.length <= 1) return trimmed;
  return trimmed.replace(/[\\/]+$/, "");
}

/** Bare branch name without leading `origin/` or `refs/` prefixes. */
export function normalizeWorkspaceBaseRef(ref: string): string {
  return ref.trim().replace(/^(?:refs\/(?:heads|remotes\/origin)\/|origin\/)/, "");
}

export function workspaceForPath<
  T extends Pick<Workspace, "worktreePath" | "status" | "createdAt">,
>(workspaces: ReadonlyArray<T>, worktreePath: string): T | null {
  const target = normalizeWorkspacePath(worktreePath);
  const atPath = workspaces.filter(
    (workspace) => normalizeWorkspacePath(workspace.worktreePath) === target,
  );
  const [liveThenNewest] = [...atPath].sort(
    (left, right) =>
      Number(left.status === "archived") - Number(right.status === "archived") ||
      right.createdAt.localeCompare(left.createdAt),
  );
  return liveThenNewest ?? null;
}

export const WORKSPACE_SETUP_TERMINAL_ID = "workspace-setup";
export const WORKSPACE_ARCHIVE_TERMINAL_ID = "workspace-archive";

export function workspaceScriptTerminalId(scriptId: string): string {
  return `script-${scriptId}`;
}

/** Setup, archive, and Run script terminals, as opposed to ones the user opened. */
export function isWorkspaceScriptTerminalId(terminalId: string): boolean {
  return (
    terminalId === WORKSPACE_SETUP_TERMINAL_ID ||
    terminalId === WORKSPACE_ARCHIVE_TERMINAL_ID ||
    terminalId.startsWith("script-")
  );
}

const shellQuote = (value: string) => `'${value.replaceAll("'", "'\\''")}'`;

export function workspaceStackRebasePrompt(options: {
  readonly branch: string;
  readonly parent: string;
  readonly oldBase?: string;
  readonly autonomous: boolean;
}): string {
  const onto = shellQuote(`origin/${options.parent}`);
  const rebase =
    options.oldBase === undefined
      ? `Find the commit it was built on with \`git merge-base --fork-point ${onto} HEAD\`, then run \`git rebase --onto ${onto} <that commit>\`.`
      : `Run \`git rebase --onto ${onto} ${shellQuote(options.oldBase)}\`.`;
  return [
    `This branch is a layer of a gh stack built on \`${options.parent}\`. Rebase it onto what was pushed to \`origin/${options.parent}\`, never onto the local \`${options.parent}\`, and don't touch \`${options.parent}\` itself.`,
    `Run \`git fetch origin ${shellQuote(options.parent)}\`. ${rebase} Resolve each conflict so both sides' changes keep working, \`git add\` the files, and run \`git rebase --continue\` until it finishes.`,
    `Run the checks that cover the conflicted files, then push only this branch: \`git push --force-with-lease origin ${shellQuote(`HEAD:${options.branch}`)}\`.`,
    ...(options.autonomous
      ? [
          "You are working autonomously: nobody reads this chat or answers questions, so never ask the user anything or wait for a reply.",
          "If a conflict can only be resolved by a product decision, or resolving it risks losing either side's work, do not guess: run `git rebase --abort`, which restores the branch, and end with one short line naming what blocked the rebase.",
        ]
      : []),
  ].join("\n");
}

export function workspaceMergePrompt(
  source: WorkspaceMergeSource,
  options: {
    readonly push: boolean;
    readonly autonomous: boolean;
    readonly next?: WorkspaceMergeSource;
  },
): string {
  const ref = `${source.remote}/${source.branch}`;
  const next = options.next;
  return [
    `Merge the latest \`${ref}\` into this branch: run \`git fetch ${source.remote} ${source.branch}\`, then \`git merge ${ref}\`.`,
    "Resolve every conflict so both sides' changes keep working, and keep any uncommitted work.",
    ...(next === undefined
      ? []
      : [
          `Once that merge is committed, merge the latest \`${next.remote}/${next.branch}\` the same way: run \`git fetch ${next.remote} ${next.branch}\`, then \`git merge ${next.remote}/${next.branch}\`.`,
        ]),
    options.push
      ? "Run the checks that cover the conflicted files, commit the merge, then push the branch so its pull request updates."
      : "Run the checks that cover the conflicted files, then commit the merge.",
    ...(options.autonomous
      ? [
          "You are working autonomously: nobody reads this chat or answers questions, so never ask the user anything or wait for a reply.",
          "If a conflict can only be resolved by a product decision, or resolving it risks losing either side's work, do not guess: run `git merge --abort`, leave the branch as it was, and end with one short line naming what blocked the merge.",
        ]
      : []),
  ].join("\n");
}
