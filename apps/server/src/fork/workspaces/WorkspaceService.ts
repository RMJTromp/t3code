import {
  CommandId,
  MessageId,
  normalizeWorkspaceBaseRef,
  normalizeWorkspacePath,
  WorkspaceError,
  WorkspaceId,
  WorkspaceProjectFileConfig,
  type IssueMoveOutcome,
  type OrchestrationV2ThreadShell,
  type ProjectId,
  type PullRequestLinkResult,
  type SetProjectWorkspaceScriptsInput,
  type ThreadId,
  type Workspace,
  type WorkspaceArchiveInput,
  type WorkspaceCreateInput,
  WorkspaceIssue,
  type WorkspacePullRequest,
  type ProjectWorkspaceScripts,
  type WorkspaceRunScriptInput,
  type WorkspaceRunningScript,
  type WorkspaceStateEvent,
  type WorkspaceLinkItemInput,
  type WorkspaceLogEvent,
  type WorkspaceScriptKind,
  type WorkspaceStatus,
  type WorkspaceFirstMessage,
  type WorkspaceUpdateOutcome,
  type TerminalMetadataStreamEvent,
  type TerminalSummary,
  WORKSPACE_ARCHIVE_TERMINAL_ID,
  WORKSPACE_SETUP_TERMINAL_ID,
  workspaceForPath,
  workspaceMergePrompt,
  workspaceStackKey,
  workspaceStackRebasePrompt,
  type WorkspaceMergeSource,
  type WorkspaceStack,
  type WorkspaceSync,
  workspaceScriptTerminalId,
} from "@t3tools/contracts";
import { formatGeneratedBranchName } from "@t3tools/shared/git";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { resolveProjectSettings } from "@t3tools/shared/projectSettings";
import {
  projectScriptRuntimeEnv,
  resolveProjectScripts,
  setupProjectScript,
} from "@t3tools/shared/projectScripts";
import * as Cause from "effect/Cause";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as PubSub from "effect/PubSub";
import * as Queue from "effect/Queue";
import * as Schedule from "effect/Schedule";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";
import * as Semaphore from "effect/Semaphore";
import * as SqlClient from "effect/sql/SqlClient";
import * as Stream from "effect/Stream";

import * as ServerConfig from "../../config.ts";
import * as GitWorkflowService from "../../git/GitWorkflowService.ts";
import * as ThreadLaunchService from "../../orchestration-v2/ThreadLaunchService.ts";
import * as ThreadManagementService from "../../orchestration-v2/ThreadManagementService.ts";
import * as ProcessRunner from "../../processRunner.ts";
import * as ProjectService from "../../project/ProjectService.ts";
import * as ProviderRegistry from "../../provider/ProviderRegistry.ts";
import * as ServerSettings from "../../serverSettings.ts";
import * as TerminalManager from "../../terminal/Manager.ts";
import * as TextGeneration from "../../textGeneration/TextGeneration.ts";
import { withGitCheckoutLease, withWorkspaceLease } from "../../workspace/workspaceLease.ts";
import { resolveWorktreesDirectory } from "../../worktreesDirectory.ts";
import * as InboxService from "../inbox/InboxService.ts";
import { generateWorkspaceBranchName, nameWorkspaceBranch } from "./branchNaming.ts";
import {
  decodeStackView,
  githubPullRequestState,
  githubStacksOf,
  githubStacksQuery,
  isGhStackVersionSupported,
  localStackLayers,
  localStackOf,
  localStacksOf,
  parseGithubStacks,
  sameStack,
  stackParent,
  type LocalStack,
  type StackView,
} from "./ghStack.ts";
import { pickCityName } from "./cityNames.ts";
import {
  GhPullRequestState,
  HEAD_CONFIG_PATTERN,
  pullRequestsOf,
  pullRequestsQuery,
  sameRepositoryBranches,
} from "./pullRequestBatch.ts";
import { WorkspaceOwnership } from "./WorkspaceOwnership.ts";
import { runWorkspaceScript, trimWorkspaceLog } from "./WorkspaceScriptRunner.ts";
import { WorkspaceStore, type StoredWorkspace } from "./WorkspaceStore.ts";

export class WorkspaceService extends Context.Service<
  WorkspaceService,
  {
    readonly create: (input: WorkspaceCreateInput) => Effect.Effect<Workspace, WorkspaceError>;
    readonly archive: (input: WorkspaceArchiveInput) => Effect.Effect<Workspace, WorkspaceError>;
    readonly unarchive: (workspaceId: WorkspaceId) => Effect.Effect<Workspace, WorkspaceError>;
    /** Resumes whatever a restart or failure interrupted. */
    readonly retry: (workspaceId: WorkspaceId) => Effect.Effect<Workspace, WorkspaceError>;
    /**
     * Pulls what others pushed to the branch, then merges origin's copy of the target, which
     * follows an open pull request's base. A merge that conflicts is undone and handed to an
     * agent in a new chat of the workspace.
     */
    readonly updateFromBase: (workspaceId: WorkspaceId) => Effect.Effect<
      {
        readonly workspace: Workspace;
        readonly outcome: WorkspaceUpdateOutcome;
        readonly pushed: boolean;
        readonly agentThreadId: ThreadId | null;
        readonly mergeSource: WorkspaceMergeSource | null;
        readonly stacked: boolean;
      },
      WorkspaceError
    >;
    readonly trackStack: (workspaceId: WorkspaceId) => Effect.Effect<Workspace, WorkspaceError>;
    /**
     * Pulls what was pushed to each idle workspace's branch, then merges the target when that is
     * clean, pushing only to an open pull request. Runs after 5 minutes behind, at most every 15,
     * once per pair of tips. A workspace whose pull request merged archives itself.
     */
    readonly autoUpdateFromBase: Effect.Effect<void>;
    readonly list: Effect.Effect<ReadonlyArray<Workspace>>;
    /** Workspaces plus every project's scripts, re-sent whole on each change; both are small. */
    readonly stream: Stream.Stream<WorkspaceStateEvent>;
    readonly logStream: (workspaceId: WorkspaceId) => Stream.Stream<WorkspaceLogEvent>;
    /** Runs one of the project's extra scripts in a terminal of the chat in view. */
    readonly runProjectScript: (
      input: WorkspaceRunScriptInput,
    ) => Effect.Effect<Workspace, WorkspaceError>;
    /**
     * An item belongs to one workspace, so linking it takes it from any other. Linking an issue
     * also starts it on GitHub and adds it to the branch's open pull request; unlinking sends it
     * back to Todo and takes back only that pull request link.
     */
    readonly linkItem: (input: WorkspaceLinkItemInput) => Effect.Effect<
      {
        readonly workspace: Workspace | null;
        readonly issueMove?: IssueMoveOutcome;
        readonly pullRequestLink?: PullRequestLinkResult;
      },
      WorkspaceError
    >;
    readonly setProjectScripts: (
      scripts: SetProjectWorkspaceScriptsInput,
    ) => Effect.Effect<ProjectWorkspaceScripts, WorkspaceError>;
    /** Open issues through the GitHub CLI, which brings its own auth. */
    readonly listIssues: (input: {
      readonly projectId: ProjectId;
      readonly query?: string | undefined;
    }) => Effect.Effect<ReadonlyArray<WorkspaceIssue>, WorkspaceError>;
    readonly listPullRequests: (input: {
      readonly projectId: ProjectId;
      readonly query?: string | undefined;
    }) => Effect.Effect<ReadonlyArray<WorkspacePullRequest>, WorkspaceError>;
    readonly readIssue: (input: {
      readonly projectId: ProjectId;
      readonly number: number;
    }) => Effect.Effect<WorkspaceIssue, WorkspaceError>;
  }
>()("t3/fork/workspaces/WorkspaceService") {}

const OUTBOX_DRAIN_TIMEOUT = Duration.seconds(30);
const STACK_BRANCH_NAME_TIMEOUT = Duration.seconds(6);
const GH_LIST_LIMIT = 50;
// A first message stays readable; the agent can still `gh issue view` the rest.
const ISSUE_BODY_MAX_CHARS = 20_000;
const decodeIssues = Schema.decodeUnknownEffect(
  Schema.fromJsonString(Schema.Array(WorkspaceIssue)),
);
const decodeIssue = Schema.decodeUnknownEffect(Schema.fromJsonString(WorkspaceIssue));
const decodeGhPullRequestState = Schema.decodeUnknownOption(
  Schema.fromJsonString(GhPullRequestState),
);
const PULL_REQUEST_LOOKUP_TTL_MS = 5 * 60_000;
const PULL_REQUEST_BATCH_SIZE = 25;
const FETCH_RETRY_MS = 5 * 60_000;
// English stderr, so a missing ref is recognized.
const NON_INTERACTIVE_GIT_ENV = {
  GCM_INTERACTIVE: "never",
  GIT_ASKPASS: "",
  GIT_TERMINAL_PROMPT: "0",
  LC_ALL: "C",
  SSH_ASKPASS: "",
  SSH_ASKPASS_REQUIRE: "never",
};
const decodeGhPullRequestHead = Schema.decodeUnknownOption(
  Schema.fromJsonString(
    Schema.Struct({ headRefName: Schema.String, isCrossRepository: Schema.Boolean }),
  ),
);
const decodeGhStackParentPullRequest = Schema.decodeUnknownEffect(
  Schema.fromJsonString(
    Schema.Struct({
      state: Schema.String,
      isCrossRepository: Schema.Boolean,
      headRefName: Schema.String,
      baseRefName: Schema.String,
    }),
  ),
);

/**
 * How long a branch must trail its target before merging on its own, and how far apart those
 * merges stay, so a burst of merges on the target lands as one. Tests shorten them.
 */
export const AutoMergeTiming = Context.Reference<{
  readonly behindForMs: number;
  readonly intervalMs: number;
}>("t3/fork/workspaces/AutoMergeTiming", {
  defaultValue: () => ({ behindForMs: 5 * 60_000, intervalMs: 15 * 60_000 }),
});

export function autoMergeDue(input: {
  readonly now: number;
  readonly behindSince: number;
  readonly lastMergeAt: number | undefined;
  readonly timing: typeof AutoMergeTiming.Service;
}): boolean {
  return (
    input.now - input.behindSince >= input.timing.behindForMs &&
    (input.lastMergeAt === undefined || input.now - input.lastMergeAt >= input.timing.intervalMs)
  );
}
const decodeGhPullRequests = Schema.decodeUnknownEffect(
  Schema.fromJsonString(
    Schema.Array(
      Schema.Struct({
        number: Schema.Int,
        title: Schema.String,
        url: Schema.String,
        headRefName: Schema.String,
        baseRefName: Schema.String,
        isDraft: Schema.Boolean,
      }),
    ),
  ),
);
const decodeProjectFileConfig = Schema.decodeUnknownOption(
  Schema.fromJsonString(WorkspaceProjectFileConfig),
);

const workspaceError = (reason: WorkspaceError["reason"], message: string) =>
  new WorkspaceError({ reason, message });

const describe = (cause: unknown): string => {
  if (cause instanceof Error && cause.message.trim().length > 0) return cause.message;
  if (typeof cause === "object" && cause !== null && "detail" in cause) {
    return String((cause as { detail: unknown }).detail);
  }
  return String(cause);
};

const gitFailure = (message: string) => (cause: unknown) =>
  workspaceError("git-failed", `${message}: ${describe(cause)}`);

const isBusy = (thread: {
  readonly activeRunId: unknown;
  readonly activityRunStatus?: unknown;
}): boolean => thread.activeRunId !== null || (thread.activityRunStatus ?? null) !== null;

/** Busy, or still running a background subagent or command after its turn ended. */
const isBusyInBackground = (thread: {
  readonly activeRunId: unknown;
  readonly activityRunStatus?: unknown;
  readonly pendingBackgroundTasks?: ReadonlyArray<unknown> | undefined;
}): boolean => isBusy(thread) || (thread.pendingBackgroundTasks?.length ?? 0) > 0;

const nowIso = Effect.map(DateTime.now, DateTime.formatIso);

/** A new branch still named after its city waits for a turn that shows the task. */
const awaitingBranchName = (workspace: Workspace): string | null =>
  workspace.checkout.type === "new" &&
  workspace.branch !== null &&
  (workspace.branch === workspace.name || workspace.branch.endsWith(`/${workspace.name}`))
    ? workspace.branch
    : null;
const isWorkspaceError = Schema.is(WorkspaceError);

const isLive = ({ status }: Workspace): boolean => status !== "archived" && status !== "archiving";

const hasBranchCollision = (existing: ReadonlySet<string>, candidate: string): boolean => {
  for (const name of [candidate, `origin/${candidate}`]) {
    if (existing.has(name)) return true;
    const prefix = `${name}/`;
    for (const ref of existing) {
      if (ref.startsWith(prefix) || name.startsWith(`${ref}/`)) return true;
    }
  }
  return false;
};

export const make = Effect.gen(function* () {
  const store = yield* WorkspaceStore;
  const git = yield* GitWorkflowService.GitWorkflowService;
  const projects = yield* ProjectService.ProjectService;
  const threads = yield* ThreadManagementService.ThreadManagementService;
  const threadLaunch = yield* ThreadLaunchService.ThreadLaunchService;
  const settingsService = yield* ServerSettings.ServerSettingsService;
  const textGeneration = yield* TextGeneration.TextGeneration;
  const providerRegistry = yield* ProviderRegistry.ProviderRegistry;
  const terminals = yield* TerminalManager.TerminalManager;
  const processRunner = yield* ProcessRunner.ProcessRunner;
  const sql = yield* SqlClient.SqlClient;
  const config = yield* ServerConfig.ServerConfig;
  const path = yield* Path.Path;
  const home = yield* HostProcess.HomeDirectory;
  const ownership = yield* WorkspaceOwnership;
  const inbox = yield* Effect.serviceOption(InboxService.InboxService);
  const fileSystem = yield* FileSystem.FileSystem;
  const random = yield* SecureRandom.SecureRandom;

  const exists = (target: string) =>
    fileSystem.exists(target).pipe(Effect.orElseSucceed(() => false));
  const newId = random.uuidV4();
  const samePath = (left: string | null, right: string): boolean =>
    left !== null &&
    normalizeWorkspacePath(path.resolve(left)) === normalizeWorkspacePath(path.resolve(right));

  const records = new Map<WorkspaceId, StoredWorkspace>();
  const projectScripts = new Map<ProjectId, ProjectWorkspaceScripts>();
  // The created path and its real path, so guards match either spelling.
  const realPaths = new Map<WorkspaceId, string>();
  const logListeners = new Map<WorkspaceId, Set<(event: WorkspaceLogEvent) => void>>();
  const locks = new Map<WorkspaceId, Semaphore.Semaphore>();
  // Name picking reads git and the record set, so creates take turns.
  const createLock = yield* Semaphore.make(1);
  // A background sync still adding a link must finish before an unlink decides what to remove.
  const closingReferenceLock = yield* Semaphore.make(1);
  const changes = yield* PubSub.unbounded<WorkspaceStateEvent>();
  const backgroundScope = yield* Scope.make("parallel");
  yield* Effect.addFinalizer(() => Scope.close(backgroundScope, Exit.void));

  /** Scripts with no chat to show them (archive, older records) run on this terminal owner. */
  const workspaceTerminalThread = (workspaceId: WorkspaceId) => `fork-workspace-${workspaceId}`;

  const snapshot = (): ReadonlyArray<Workspace> =>
    Array.from(records.values(), (record) => record.workspace);
  const list = Effect.sync(snapshot);
  const state = (): WorkspaceStateEvent => ({
    workspaces: snapshot(),
    projectScripts: Array.from(projectScripts.values()),
    inbox: [],
  });

  const lockFor = (workspaceId: WorkspaceId) => {
    let lock = locks.get(workspaceId);
    if (!lock) {
      lock = Semaphore.makeUnsafe(1);
      locks.set(workspaceId, lock);
    }
    return lock;
  };
  const locked = <A, E>(workspaceId: WorkspaceId, effect: Effect.Effect<A, E>) =>
    lockFor(workspaceId).withPermits(1)(effect);

  const syncOwnership = (workspace: Workspace) => {
    const winner = workspaceForPath(snapshot(), workspace.worktreePath);
    if (winner !== null && winner.id !== workspace.id && winner.status !== "archived") return;
    ownership.set(
      workspace.id,
      [
        workspace.worktreePath,
        ...(realPaths.has(workspace.id) ? [realPaths.get(workspace.id)!] : []),
      ],
      { workspaceId: workspace.id, status: workspace.status, setupPending: workspace.setupPending },
    );
  };

  const recordRealPath = (workspace: Workspace) =>
    fileSystem.realPath(workspace.worktreePath).pipe(
      Effect.map((real) => {
        realPaths.set(workspace.id, real);
        syncOwnership(workspace);
      }),
      Effect.ignore,
    );

  const put = Effect.fn("WorkspaceService.put")(function* (record: StoredWorkspace) {
    // Saved first, so clients never see a state a restart would lose.
    yield* store.save(record);
    records.set(record.workspace.id, record);
    syncOwnership(record.workspace);
    yield* PubSub.publish(changes, state());
    return record.workspace;
  });

  const get = (workspaceId: WorkspaceId) =>
    Effect.suspend(() => {
      const record = records.get(workspaceId);
      return record
        ? Effect.succeed(record)
        : Effect.fail(workspaceError("not-found", "This workspace no longer exists."));
    });

  // Turn tracking writes outside the per-workspace locks, so every read-modify-write takes turns.
  const writeLock = yield* Semaphore.make(1);
  const update = (workspaceId: WorkspaceId, change: (record: StoredWorkspace) => StoredWorkspace) =>
    writeLock.withPermits(1)(Effect.flatMap(get(workspaceId), (record) => put(change(record))));

  const setStatus = (
    workspaceId: WorkspaceId,
    status: WorkspaceStatus,
    fields: Partial<Workspace> = {},
  ) =>
    update(workspaceId, (record) => ({
      ...record,
      workspace: { ...record.workspace, status, ...fields },
    }));

  const appendLog = (workspaceId: WorkspaceId, text: string) => {
    const record = records.get(workspaceId);
    if (!record) return;
    records.set(workspaceId, { ...record, log: trimWorkspaceLog(record.log + text) });
    for (const listener of logListeners.get(workspaceId) ?? []) {
      listener({ type: "append", text });
    }
  };

  const resetLog = (workspaceId: WorkspaceId, header: string) => {
    const record = records.get(workspaceId);
    if (!record) return;
    records.set(workspaceId, { ...record, log: header });
    for (const listener of logListeners.get(workspaceId) ?? []) {
      listener({ type: "snapshot", text: header });
    }
  };

  const loadProject = (projectId: ProjectId) =>
    projects.getById(projectId).pipe(
      Effect.mapError(() => workspaceError("project-not-found", "The project could not be read.")),
      Effect.flatMap(
        Option.match({
          onNone: () =>
            Effect.fail(workspaceError("project-not-found", "The project no longer exists.")),
          onSome: Effect.succeed,
        }),
      ),
    );

  const runGit = (cwd: string, args: ReadonlyArray<string>) =>
    processRunner.run({ command: "git", args, cwd }).pipe(
      Effect.map((output) => ({ ok: output.code === 0, stdout: output.stdout.trim() })),
      Effect.orElseSucceed(() => ({ ok: false, stdout: "" })),
    );

  const resolveCommit = (cwd: string, ref: string) =>
    runGit(cwd, ["rev-parse", "--verify", "--quiet", "--end-of-options", `${ref}^{commit}`]);

  const resolveDefaultBranch = Effect.fn("WorkspaceService.resolveDefaultBranch")(function* (
    root: string,
  ) {
    const remoteHead = yield* runGit(root, [
      "symbolic-ref",
      "--quiet",
      "--short",
      "refs/remotes/origin/HEAD",
    ]);
    if (remoteHead.ok && remoteHead.stdout.startsWith("origin/")) {
      return remoteHead.stdout.slice("origin/".length);
    }
    const current = yield* runGit(root, ["rev-parse", "--abbrev-ref", "HEAD"]);
    return current.ok && current.stdout !== "HEAD" ? current.stdout : "main";
  });

  const listBranchNames = (root: string) =>
    runGit(root, [
      "for-each-ref",
      "--format=%(refname:short)",
      "refs/heads",
      "refs/remotes/origin",
    ]).pipe(Effect.map((result) => new Set(result.ok ? result.stdout.split("\n") : [])));

  const worktreeParent = Effect.fn("WorkspaceService.worktreeParent")(function* (root: string) {
    const settings = yield* settingsService.getSettings.pipe(
      Effect.mapError(gitFailure("Could not read settings")),
    );
    const parent = resolveWorktreesDirectory(
      settings.worktreesDirectory,
      config.worktreesDir,
      path,
      home,
    );
    if (parent === null) {
      return yield* workspaceError(
        "git-failed",
        "The worktree location must be an absolute folder. Change it in Settings → Storage.",
      );
    }
    // Same layout upstream uses, so its managed-worktree checks still apply.
    return path.join(parent, path.basename(path.resolve(root)));
  });

  const readProjectFileConfig = (worktreePath: string) =>
    fileSystem.readFileString(path.join(worktreePath, "t3.json")).pipe(
      Effect.map((text) => Option.getOrUndefined(decodeProjectFileConfig(text))),
      Effect.orElseSucceed(() => undefined),
    );

  /**
   * Settings win, then `workspace.setup`/`archive` from the branch's t3.json.
   * Setup then falls back to the project's setup action and t3.json's
   * `runOnWorktreeCreate` script. Archive has no further fallback: settle
   * scripts serve a different event.
   */
  const resolveScript = Effect.fn("WorkspaceService.resolveScript")(function* (
    workspace: Workspace,
    kind: WorkspaceScriptKind,
  ) {
    const configured = projectScripts.get(workspace.projectId);
    const fromSettings = kind === "setup" ? configured?.setup : configured?.archive;
    if (fromSettings !== undefined && fromSettings.trim().length > 0) return fromSettings;
    const fileConfig = yield* readProjectFileConfig(workspace.worktreePath);
    const fromFile =
      kind === "setup" ? fileConfig?.workspace?.setup : fileConfig?.workspace?.archive;
    if (fromFile !== undefined && fromFile.trim().length > 0) return fromFile;
    if (kind === "archive") return null;
    const project = yield* loadProject(workspace.projectId);
    const settings = yield* settingsService.getSettings.pipe(Effect.orElseSucceed(() => null));
    const fromProject =
      settings === null ? null : setupProjectScript(resolveProjectScripts(settings, project));
    if (fromProject !== null) return fromProject.command;
    return (
      fileConfig?.scripts?.find((script) => script.runOnWorktreeCreate === true)?.command ?? null
    );
  });

  const scriptEnv = (workspace: Workspace, projectRoot: string) =>
    projectScriptRuntimeEnv({
      project: { cwd: projectRoot },
      worktreePath: workspace.worktreePath,
      extraEnv: {
        T3_WORKSPACE_NAME: workspace.name,
        T3_WORKSPACE_PATH: workspace.worktreePath,
        T3_ROOT_PATH: projectRoot,
        T3_DEFAULT_BRANCH: workspace.baseRef ?? "",
      },
    });

  /** Returns true when the script succeeded or there was none. */
  const runScript = Effect.fn("WorkspaceService.runScript")(function* (
    workspaceId: WorkspaceId,
    kind: WorkspaceScriptKind,
  ) {
    const { workspace } = yield* get(workspaceId);
    const command = yield* resolveScript(workspace, kind);
    if (command === null) return true;
    const project = yield* loadProject(workspace.projectId);
    const startedAt = yield* nowIso;
    resetLog(workspaceId, `$ ${command}\n`);
    yield* update(workspaceId, (record) => ({
      ...record,
      workspace: {
        ...record.workspace,
        lastScript: { kind, command, phase: "running", exitCode: null, startedAt, endedAt: null },
      },
    }));
    const terminal =
      kind === "setup" && workspace.setupTerminal !== null
        ? workspace.setupTerminal
        : {
            threadId: workspaceTerminalThread(workspace.id),
            terminalId:
              kind === "setup" ? WORKSPACE_SETUP_TERMINAL_ID : WORKSPACE_ARCHIVE_TERMINAL_ID,
          };
    const result = yield* runWorkspaceScript({
      threadId: terminal.threadId,
      terminalId: terminal.terminalId,
      command,
      cwd: workspace.worktreePath,
      env: scriptEnv(workspace, project.workspaceRoot),
      onOutput: (text) => appendLog(workspaceId, text),
    }).pipe(
      Effect.provideService(TerminalManager.TerminalManager, terminals),
      Effect.provideService(SecureRandom.SecureRandom, random),
      Effect.provideService(FileSystem.FileSystem, fileSystem),
      Effect.provideService(Path.Path, path),
    );
    const succeeded = result.exitCode === 0;
    appendLog(
      workspaceId,
      `\n[${kind} ${succeeded ? "finished" : "failed"}${
        result.exitCode === null ? "" : ` with exit code ${result.exitCode}`
      }]\n`,
    );
    const endedAt = yield* nowIso;
    yield* update(workspaceId, (record) => ({
      ...record,
      workspace: {
        ...record.workspace,
        lastScript: {
          kind,
          command,
          phase: succeeded ? "succeeded" : "failed",
          exitCode: result.exitCode,
          startedAt,
          endedAt,
        },
      },
    }));
    return succeeded;
  });

  const memberThreads = (workspace: Workspace) =>
    threads
      .getShellSnapshot({
        location: "active",
        projectId: workspace.projectId,
        worktreePath: workspace.worktreePath,
      })
      .pipe(
        // The snapshot also carries the threads its forks came from, wherever they ran.
        Effect.map(({ threads: shells }) =>
          shells.filter(
            (shell) =>
              shell.lineage.sideChat !== true &&
              samePath(shell.worktreePath, workspace.worktreePath),
          ),
        ),
        Effect.mapError(() =>
          workspaceError("invalid-state", "Could not read the workspace's chats."),
        ),
      );

  const isWorkspaceChat = (
    workspace: Workspace,
    thread: {
      readonly projectId: ProjectId;
      readonly worktreePath: string | null;
      readonly lineage: { readonly relationshipToParent: string | null };
    },
  ) =>
    thread.lineage.relationshipToParent !== "subagent" &&
    thread.projectId === workspace.projectId &&
    samePath(thread.worktreePath, workspace.worktreePath);

  const followBranchChange = Effect.fn("WorkspaceService.followBranchChange")(function* (thread: {
    readonly projectId: ProjectId;
    readonly worktreePath: string | null;
    readonly branch: string | null;
    readonly lineage: { readonly relationshipToParent: string | null };
  }) {
    for (const { workspace } of Array.from(records.values())) {
      if (workspace.status !== "ready" || workspace.branch === thread.branch) continue;
      if (!isWorkspaceChat(workspace, thread)) continue;
      yield* refreshHead(workspace.id);
    }
  });

  /** Null while a rebase moves HEAD around, so the branch it rebases is not mistaken for gone. */
  const readHead = Effect.fn("WorkspaceService.readHead")(function* (cwd: string) {
    const branch = yield* runGit(cwd, ["symbolic-ref", "--quiet", "--short", "HEAD"]);
    if (branch.ok && branch.stdout !== "") return { branch: branch.stdout, detachedHead: null };
    for (const state of ["rebase-merge", "rebase-apply"]) {
      const gitPath = yield* runGit(cwd, ["rev-parse", "--git-path", state]);
      if (gitPath.ok && (yield* exists(path.resolve(cwd, gitPath.stdout)))) return null;
    }
    const sha = yield* runGit(cwd, ["rev-parse", "--verify", "--quiet", "HEAD"]);
    return sha.ok ? { branch: null, detachedHead: sha.stdout } : null;
  });

  const refreshHead = Effect.fn("WorkspaceService.refreshHead")(function* (
    workspaceId: WorkspaceId,
  ) {
    const record = records.get(workspaceId);
    if (record === undefined || record.workspace.status !== "ready") return;
    const { workspace } = record;
    const head = yield* readHead(workspace.worktreePath);
    if (head === null) return;
    if (head.branch === workspace.branch && head.detachedHead === workspace.detachedHead) return;
    const issueBranch = workspace.linkedIssueBranch;
    const renamed =
      issueBranch !== null &&
      issueBranch === workspace.branch &&
      head.branch !== null &&
      !(yield* runGit(workspace.worktreePath, [
        "rev-parse",
        "--verify",
        "--quiet",
        `refs/heads/${issueBranch}`,
      ])).ok;
    let moved = false;
    yield* update(workspaceId, (current) => {
      if (
        current.workspace.branch === head.branch &&
        current.workspace.detachedHead === head.detachedHead
      ) {
        return current;
      }
      moved = true;
      return {
        ...current,
        workspace: {
          ...current.workspace,
          ...head,
          stack: null,
          diverged: false,
          pullRequest: null,
          closingIssueNumbers: [],
          ...(renamed ? { linkedIssueBranch: head.branch } : {}),
        },
      };
    });
    if (moved) yield* followCheckout(workspaceId);
  });

  const followCheckout = Effect.fn("WorkspaceService.followCheckout")(function* (
    workspaceId: WorkspaceId,
  ) {
    pullRequestLookups.delete(workspaceId);
    behindSince.delete(workspaceId);
    const pr = yield* recentPullRequestOf((yield* get(workspaceId)).workspace, { fresh: true });
    yield* refreshStacks.pipe(
      Effect.catchCause((cause) => Effect.logWarning("workspace stacks not read", { cause })),
    );
    const { workspace } = yield* get(workspaceId);
    if (workspace.stack !== null) return yield* refreshBehind(workspaceId);
    const followed = yield* followPullRequestBase(workspace, pr);
    if (!isOpen(pr) && followed.targetRef !== null && followed.baseRef !== followed.targetRef) {
      const targetRef = followed.targetRef;
      yield* update(workspaceId, (current) => ({
        ...current,
        workspace: { ...current.workspace, baseRef: targetRef },
      }));
    }
    yield* refreshBehind(workspaceId);
  });

  /** A pushed branch, or one with a pull request, keeps its name: a rename would orphan both. */
  const branchIsPublished = Effect.fn("WorkspaceService.branchIsPublished")(function* (
    cwd: string,
    branch: string,
  ) {
    if ((yield* runGit(cwd, ["config", "--get", `branch.${branch}.remote`])).ok) return true;
    const remote = yield* runGit(cwd, [
      "for-each-ref",
      "--count=1",
      "--format=%(refname)",
      `refs/remotes/*/${branch}`,
    ]);
    return remote.stdout.length > 0;
  });

  // One naming at a time, so a turn that ends mid-naming sees the renamed branch and stops.
  const namingLock = yield* Semaphore.make(1);
  /** Each finished turn retries until the model finds a task among the chores. */
  const nameBranchAfterTurn = Effect.fn("WorkspaceService.nameBranchAfterTurn")(
    function* (threadId: ThreadId) {
      const shell = yield* threads.getThreadShell(threadId);
      if (shell === null || shell.worktreePath === null || shell.branch === null) return;
      const awaiting = Array.from(records.values()).some(
        ({ workspace }) =>
          workspace.status !== "archived" &&
          awaitingBranchName(workspace) === shell.branch &&
          isWorkspaceChat(workspace, shell),
      );
      if (!awaiting) return;
      if (shell.branchPullRequest) return;
      // gh-stack tracks layers by name; a rename would drop this one from its stack.
      const stacks = yield* readLocalStacks(shell.worktreePath);
      if (localStackOf(stacks, shell.branch) !== null) return;
      if (yield* branchIsPublished(shell.worktreePath, shell.branch)) return;
      yield* nameWorkspaceBranch({
        threadId,
        projectId: shell.projectId,
        worktreePath: shell.worktreePath,
        branch: shell.branch,
      });
    },
    (effect, threadId) =>
      effect.pipe(
        namingLock.withPermits(1),
        Effect.catchCause((cause) =>
          Effect.logWarning("workspace branch naming failed", { threadId, cause }),
        ),
      ),
  );

  const countCommits = (cwd: string, range: ReadonlyArray<string>) =>
    runGit(cwd, ["rev-list", "--count", ...range]).pipe(
      Effect.map((result) => {
        const count = Number.parseInt(result.stdout, 10);
        return result.ok && Number.isSafeInteger(count) ? count : null;
      }),
    );

  /** Commits on origin's copy of the target branch that the branch lacks; null when unknown. */
  const countBehind = (workspace: Workspace) =>
    workspace.baseRef === null
      ? Effect.succeed(null)
      : countCommits(workspace.worktreePath, [`HEAD..refs/remotes/origin/${workspace.baseRef}`]);

  /** Origin's branch of the same name, else the upstream a fork's pull request tracks. */
  const ownRemoteOf = Effect.fn("WorkspaceService.ownRemoteOf")(function* (cwd: string) {
    const branch = yield* runGit(cwd, ["symbolic-ref", "--short", "HEAD"]);
    if (!branch.ok) return null;
    const onOrigin = yield* runGit(cwd, [
      "rev-parse",
      "--verify",
      "--quiet",
      `refs/remotes/origin/${branch.stdout}`,
    ]);
    if (onOrigin.ok) return { remote: "origin", branch: branch.stdout };
    const remote = yield* runGit(cwd, ["config", `branch.${branch.stdout}.remote`]);
    const merge = yield* runGit(cwd, ["config", `branch.${branch.stdout}.merge`]);
    if (!remote.ok || remote.stdout === "." || !merge.stdout.startsWith("refs/heads/")) return null;
    return { remote: remote.stdout, branch: merge.stdout.slice("refs/heads/".length) };
  });

  const remoteRefOf = (source: WorkspaceMergeSource) =>
    `refs/remotes/${source.remote}/${source.branch}`;

  /** Commits someone else pushed to the branch, other than ones the target branch brings. */
  const countBehindRemote = Effect.fn("WorkspaceService.countBehindRemote")(function* (
    workspace: Workspace,
  ) {
    const source = yield* ownRemoteOf(workspace.worktreePath);
    if (source === null) return null;
    return yield* countCommits(workspace.worktreePath, [
      `HEAD..${remoteRefOf(source)}`,
      ...(workspace.baseRef === null ? [] : [`^refs/remotes/origin/${workspace.baseRef}`]),
    ]);
  });

  const isDiverged = Effect.fn("WorkspaceService.isDiverged")(function* (workspace: Workspace) {
    if (workspace.stack === null) return false;
    const source = yield* ownRemoteOf(workspace.worktreePath);
    if (source === null) return false;
    const cwd = workspace.worktreePath;
    const ahead = yield* countCommits(cwd, [`${remoteRefOf(source)}..HEAD`]);
    const behind = yield* countCommits(cwd, [`HEAD..${remoteRefOf(source)}`]);
    return (ahead ?? 0) > 0 && (behind ?? 0) > 0;
  });

  const countAllBehind = (workspace: Workspace) =>
    Effect.all({
      behindBy: countBehind(workspace),
      behindRemoteBy: countBehindRemote(workspace),
      diverged: isDiverged(workspace),
    });

  const refreshBehind = Effect.fn("WorkspaceService.refreshBehind")(function* (
    workspaceId: WorkspaceId,
  ) {
    const record = records.get(workspaceId);
    if (record === undefined || record.workspace.status !== "ready") return;
    const counts = yield* countAllBehind(record.workspace);
    if (
      counts.behindBy === record.workspace.behindBy &&
      counts.behindRemoteBy === record.workspace.behindRemoteBy &&
      counts.diverged === record.workspace.diverged
    ) {
      return;
    }
    yield* update(workspaceId, (current) =>
      current.workspace.baseRef === record.workspace.baseRef
        ? { ...current, workspace: { ...current.workspace, ...counts } }
        : current,
    );
  });

  const fetchOwnRemote = Effect.fn("WorkspaceService.fetchOwnRemote")(function* (
    workspace: Workspace,
  ) {
    const source = yield* ownRemoteOf(workspace.worktreePath);
    if (source === null) return null;
    yield* git.fetchRemote({
      cwd: workspace.worktreePath,
      remoteName: source.remote,
      refName: source.branch,
    });
    return source;
  });

  const fetchBase = (projectId: ProjectId, baseRef: string) =>
    loadProject(projectId).pipe(
      Effect.flatMap((project) =>
        git.fetchRemote({ cwd: project.workspaceRoot, remoteName: "origin", refName: baseRef }),
      ),
    );

  const fetchSkippedUntil = new Map<string, number>();
  const fetchRefs = Effect.fn("WorkspaceService.fetchRefs")(function* (
    root: string,
    remote: string,
    branches: ReadonlyArray<string>,
  ) {
    const now = yield* Clock.currentTimeMillis;
    const key = (...parts: ReadonlyArray<string>) => [root, remote, ...parts].join("\u0000");
    if ((fetchSkippedUntil.get(key()) ?? 0) > now) return;
    let pending = branches.filter((branch) => (fetchSkippedUntil.get(key(branch)) ?? 0) <= now);
    while (pending.length > 0) {
      const output = yield* processRunner
        .run({
          command: "git",
          args: [
            "fetch",
            "--quiet",
            "--no-tags",
            "--no-write-fetch-head",
            "--",
            remote,
            ...pending.map((branch) => `+refs/heads/${branch}:refs/remotes/${remote}/${branch}`),
          ],
          cwd: root,
          env: NON_INTERACTIVE_GIT_ENV,
          timeout: "30 seconds",
        })
        .pipe(Effect.option);
      if (Option.isSome(output) && output.value.code === 0) return;
      // One branch the remote lacks fails the whole fetch.
      const missing = Option.isSome(output)
        ? /^fatal: couldn't find remote ref refs\/heads\/([^\r\n]+)$/m.exec(
            output.value.stderr,
          )?.[1]
        : undefined;
      if (Option.isSome(output) && output.value.stderr.includes("cannot lock ref")) return;
      if (missing === undefined || !pending.includes(missing)) {
        fetchSkippedUntil.set(key(), now + FETCH_RETRY_MS);
        return yield* Effect.logWarning("workspace fetch failed", { root, remote });
      }
      fetchSkippedUntil.set(key(missing), now + FETCH_RETRY_MS);
      pending = pending.filter((branch) => branch !== missing);
    }
  });

  const fetchProjects = Effect.fn("WorkspaceService.fetchProjects")(function* (
    live: ReadonlyArray<Workspace>,
  ) {
    yield* Effect.forEach(
      Map.groupBy(live, (workspace) => workspace.projectId),
      ([projectId, workspaces]) =>
        Effect.gen(function* () {
          const root = (yield* loadProject(projectId)).workspaceRoot;
          const remotes = new Set((yield* runGit(root, ["remote"])).stdout.split("\n"));
          const branches = new Map<string, Set<string>>([["origin", new Set()]]);
          for (const workspace of workspaces) {
            if (workspace.baseRef !== null) branches.get("origin")!.add(workspace.baseRef);
            const source = yield* ownRemoteOf(workspace.worktreePath);
            if (source === null) continue;
            branches.set(
              source.remote,
              (branches.get(source.remote) ?? new Set()).add(source.branch),
            );
          }
          for (const [remote, names] of branches) {
            if (remotes.has(remote) && names.size > 0) {
              yield* fetchRefs(root, remote, Array.from(names));
            }
          }
        }).pipe(
          Effect.catchCause((cause) =>
            Effect.logWarning("workspace fetch skipped", { projectId, cause }),
          ),
        ),
      { concurrency: 4, discard: true },
    );
  });

  const refreshAllBehind = Effect.gen(function* () {
    const ready = () => snapshot().filter((workspace) => workspace.status === "ready");
    yield* fetchProjects(ready());
    yield* Effect.forEach(
      ready(),
      (workspace) =>
        refreshHead(workspace.id).pipe(Effect.andThen(refreshBehind(workspace.id)), Effect.ignore),
      { discard: true },
    );
    yield* refreshPullRequests(ready());
    yield* autoUpdateFromBase;
  });

  const refreshAfterTurn = Effect.fn("WorkspaceService.refreshAfterTurn")(function* (
    workspaceId: WorkspaceId,
  ) {
    const branch = records.get(workspaceId)?.workspace.branch;
    yield* refreshHead(workspaceId);
    const current = records.get(workspaceId)?.workspace;
    if (current?.status !== "ready" || current.branch !== branch) return;
    yield* refreshBehind(workspaceId);
    yield* recentPullRequestOf(current, { fresh: true });
  });

  const refreshThreadWorkspace = (threadId: ThreadId) =>
    threads.getThreadShell(threadId).pipe(
      Effect.flatMap((shell) => {
        if (shell === null) return Effect.void;
        const owner = Array.from(records.values()).find(
          ({ workspace }) => workspace.status === "ready" && isWorkspaceChat(workspace, shell),
        );
        return owner === undefined ? Effect.void : refreshAfterTurn(owner.workspace.id);
      }),
      Effect.catchCause((cause) =>
        Effect.logWarning("workspace behind count skipped", { threadId, cause }),
      ),
    );

  const isOpen = (pr: Option.Option<GhPullRequestState>) =>
    Option.exists(pr, ({ state }) => state === "OPEN");

  /** A stacked branch trails the branch its open pull request targets, which can be retargeted. */
  const followPullRequestBase = Effect.fn("WorkspaceService.followPullRequestBase")(function* (
    workspace: Workspace,
    pr: Option.Option<GhPullRequestState>,
  ) {
    if (Option.isNone(pr) || pr.value.state !== "OPEN") return workspace;
    if (workspace.stack !== null) return workspace;
    const baseRef = pr.value.baseRefName;
    if (baseRef === workspace.baseRef) return workspace;
    yield* fetchBase(workspace.projectId, baseRef).pipe(Effect.ignore);
    behindSince.delete(workspace.id);
    const counts = yield* countAllBehind({ ...workspace, baseRef });
    appendLog(workspace.id, `Its pull request targets ${baseRef}, so the workspace does too.\n`);
    return yield* update(workspace.id, (current) => ({
      ...current,
      workspace: { ...current.workspace, baseRef, ...counts },
    }));
  });

  /** A merge, not a rebase: the branch may already be pushed or have a pull request. */
  const mergeIn = (cwd: string, source: WorkspaceMergeSource) =>
    runGit(cwd, ["merge", "--no-edit", remoteRefOf(source)]).pipe(
      Effect.tap((merged) => (merged.ok ? Effect.void : runGit(cwd, ["merge", "--abort"]))),
      Effect.map((merged) => merged.ok),
    );

  /** HEAD when it only merged the target branch in, so the next target merge can replace it. */
  const replaceableBaseMerge = Effect.fn("WorkspaceService.replaceableBaseMerge")(function* (
    cwd: string,
    base: WorkspaceMergeSource,
    options: { readonly push: boolean; readonly ownRef: string | null },
  ) {
    const parents = yield* runGit(cwd, ["rev-list", "--parents", "-n", "1", "HEAD"]);
    const [head, branchParent, mergedParent, ...extra] = parents.stdout.split(" ");
    if (!parents.ok || head === undefined || branchParent === undefined) return null;
    if (mergedParent === undefined || extra.length > 0) return null;
    const fromBase = yield* runGit(cwd, [
      "merge-base",
      "--is-ancestor",
      mergedParent,
      remoteRefOf(base),
    ]);
    if (!fromBase.ok) return null;
    const published =
      (yield* runGit(cwd, ["merge-base", "--is-ancestor", "HEAD", "@{upstream}"])).ok ||
      (options.ownRef !== null &&
        (yield* runGit(cwd, ["merge-base", "--is-ancestor", "HEAD", options.ownRef])).ok);
    if (published && !options.push) return null;
    return { head, branchParent, published };
  });

  /**
   * Merges the target branch, folding a previous target merge at HEAD into the new one so
   * repeated updates leave a single merge commit. The tree is the plain merge's, so whatever
   * the previous merge resolved stays resolved.
   */
  const mergeBaseIn = Effect.fn("WorkspaceService.mergeBaseIn")(function* (
    cwd: string,
    base: WorkspaceMergeSource,
    options: { readonly push: boolean; readonly ownRef: string | null },
  ) {
    const previous = yield* replaceableBaseMerge(cwd, base, options);
    if (!(yield* mergeIn(cwd, base))) return { merged: false, replaced: null };
    if (previous === null) return { merged: true, replaced: null };
    const merge = yield* runGit(cwd, ["rev-parse", "HEAD"]);
    const message = yield* runGit(cwd, ["log", "-1", "--format=%B", "HEAD"]);
    if (!merge.ok || !message.ok) return { merged: true, replaced: null };
    const folded = yield* runGit(cwd, [
      "commit-tree",
      "HEAD^{tree}",
      "-p",
      previous.branchParent,
      "-p",
      remoteRefOf(base),
      "-m",
      message.stdout,
    ]);
    if (!folded.ok || !(yield* runGit(cwd, ["reset", "--soft", folded.stdout])).ok) {
      return { merged: true, replaced: null };
    }
    return {
      merged: true,
      replaced: previous.published ? { published: previous.head, unfolded: merge.stdout } : null,
    };
  });

  const mergesCleanly = (cwd: string, ref: string) =>
    runGit(cwd, ["merge-tree", "--write-tree", "--no-messages", "HEAD", ref]).pipe(
      Effect.map((result) => result.ok),
    );

  const isAncestor = (cwd: string, commit: string, of: string) =>
    runGit(cwd, ["merge-base", "--is-ancestor", commit, of]).pipe(
      Effect.map((result) => result.ok),
    );

  const refExists = (cwd: string, ref: string) =>
    runGit(cwd, ["rev-parse", "--verify", "--quiet", ref]).pipe(Effect.map((result) => result.ok));

  /**
   * Whether pulling `ref` brings only commits we never had: a local amend or reset leaves the
   * remote tip the branch last held outside HEAD, and a force-push over our commits leaves the
   * tip we built on outside the remote. Both are read from reflogs; without them it is unknown.
   */
  const pullHistory = Effect.fn("WorkspaceService.pullHistory")(function* (
    cwd: string,
    ref: string,
  ) {
    const branch = yield* runGit(cwd, ["symbolic-ref", "--quiet", "HEAD"]);
    if (!branch.ok) return "unknown" as const;
    const lastHeld = yield* runGit(cwd, ["merge-base", "--fork-point", branch.stdout, ref]);
    if (!lastHeld.ok || lastHeld.stdout === "") return "unknown" as const;
    if (!(yield* isAncestor(cwd, lastHeld.stdout, "HEAD"))) return "rewritten" as const;
    if (yield* isAncestor(cwd, "HEAD", ref)) return "kept" as const;
    const builtOn = yield* runGit(cwd, ["merge-base", "--fork-point", ref, "HEAD"]);
    if (!builtOn.ok || builtOn.stdout === "") return "unknown" as const;
    return (yield* isAncestor(cwd, builtOn.stdout, ref))
      ? ("kept" as const)
      : ("rewritten" as const);
  });

  const rewrittenApart = (branch: string, source: WorkspaceMergeSource) =>
    `${branch} and ${source.remote}/${source.branch} were rewritten apart; reconcile them first.`;

  const syncAs = (workspaceId: WorkspaceId, syncing: WorkspaceSync) =>
    update(workspaceId, (record) => ({ ...record, workspace: { ...record.workspace, syncing } }));

  const stopSyncing = (workspaceId: WorkspaceId) =>
    Effect.suspend(() =>
      (records.get(workspaceId)?.workspace.syncing ?? null) === null
        ? Effect.void
        : update(workspaceId, (record) => ({
            ...record,
            workspace: { ...record.workspace, syncing: null },
          })).pipe(Effect.ignore),
    );

  const workspaceBusy = (workspace: Workspace) =>
    Array.from(busyTerminals.values()).some((busy) => samePath(busy, workspace.worktreePath))
      ? Effect.succeed(true)
      : Effect.map(memberThreads(workspace), (members) => members.some(isBusyInBackground));

  /**
   * Pulls what others pushed to the branch, then merges the target branch. Pushes the merge
   * when the pull request is open and the merges are all there is to push, so a merge never
   * publishes work in progress.
   */
  const updateFromBase = (workspaceId: WorkspaceId, auto: { readonly agent: boolean } | null) =>
    locked(
      workspaceId,
      Effect.gen(function* () {
        const current = (yield* get(workspaceId)).workspace;
        if (current.status !== "ready") {
          return yield* workspaceError("invalid-state", "Wait for the workspace to be ready.");
        }
        const checked = auto === null ? yield* checkedPullRequestOf(current) : undefined;
        const pr = checked ?? (yield* recentPullRequestOf(current));
        const workspace = yield* followPullRequestBase(current, pr);
        const baseRef = workspace.baseRef;
        if (baseRef === null) {
          return yield* workspaceError("invalid-state", "This workspace has no target branch.");
        }
        const members = yield* memberThreads(workspace);
        if (members.some(isBusyInBackground)) {
          return yield* workspaceError(
            "agents-running",
            "Wait for the agents in this workspace to finish.",
          );
        }
        yield* fetchBase(workspace.projectId, baseRef).pipe(
          Effect.mapError(gitFailure(`Could not fetch origin/${baseRef}`)),
        );
        const ownRemote = yield* fetchOwnRemote(workspace).pipe(
          Effect.mapError(gitFailure("Could not fetch the branch's remote")),
        );
        const behindBy = yield* countBehind(workspace);
        if (behindBy === null) {
          return yield* workspaceError("git-failed", `origin/${baseRef} could not be read.`);
        }
        const cwd = workspace.worktreePath;
        const isInHead = (ref: string) => isAncestor(cwd, ref, "HEAD");
        const base: WorkspaceMergeSource = { remote: "origin", branch: baseRef };
        const ownRef = ownRemote === null ? null : remoteRefOf(ownRemote);
        const sources = [
          ...(ownRemote !== null &&
          ownRef !== null &&
          (yield* refExists(cwd, ownRef)) &&
          !(yield* isInHead(ownRef))
            ? [ownRemote]
            : []),
          ...(behindBy > 0 ? [base] : []),
        ];
        const { outcome, push, mergedBase, conflicting, pushed } =
          sources.length === 0
            ? {
                outcome: "up-to-date" as WorkspaceUpdateOutcome,
                push: false,
                mergedBase: false,
                conflicting: null,
                pushed: false,
              }
            : yield* withGitCheckoutLease(
                cwd,
                Effect.gen(function* () {
                  const head = yield* runGit(cwd, ["symbolic-ref", "--quiet", "--short", "HEAD"]);
                  if (!head.ok || head.stdout !== workspace.branch) {
                    return yield* workspaceError(
                      "invalid-state",
                      "The checked-out branch changed; try again.",
                    );
                  }
                  if (yield* gitOperationInProgress(cwd)) {
                    return yield* workspaceError(
                      "invalid-state",
                      "Finish the rebase, merge or cherry-pick in progress first.",
                    );
                  }
                  const busy =
                    auto === null
                      ? (yield* memberThreads(workspace)).some(isBusyInBackground)
                      : yield* workspaceBusy(workspace);
                  if (busy) {
                    return yield* workspaceError(
                      "agents-running",
                      "Wait for the agents in this workspace to finish.",
                    );
                  }
                  const status = yield* runGit(cwd, ["status", "--porcelain"]);
                  const clean = status.ok && status.stdout === "";
                  if (auto !== null && !clean) {
                    return yield* workspaceError(
                      "uncommitted-changes",
                      "Files changed during the update.",
                    );
                  }
                  const push =
                    checked !== null && isOpen(pr) && clean && !(yield* hasUnpushedCommits(cwd));
                  const agent = auto === null || (auto.agent && push);
                  let outcome: WorkspaceUpdateOutcome = "up-to-date";
                  let mergedBase = false;
                  let conflicting: WorkspaceMergeSource | null = null;
                  let replaced: { readonly published: string; readonly unfolded: string } | null =
                    null;
                  for (const source of sources) {
                    const isBase = source === base;
                    const sourceRef = remoteRefOf(source);
                    if (isBase && (yield* isInHead(sourceRef))) continue;
                    const history = isBase ? null : yield* pullHistory(cwd, sourceRef);
                    if (auto === null && history === "rewritten") {
                      return yield* workspaceError(
                        "invalid-state",
                        rewrittenApart(workspace.branch ?? "This branch", source),
                      );
                    }
                    const allowed =
                      auto === null ||
                      (isBase
                        ? agent || (yield* mergesCleanly(cwd, sourceRef))
                        : history === "kept" && (yield* mergesCleanly(cwd, sourceRef)));
                    if (!allowed) break;
                    yield* syncAs(workspaceId, { action: isBase ? "merge" : "pull", source });
                    const merge = isBase
                      ? yield* mergeBaseIn(cwd, source, { push, ownRef })
                      : { merged: yield* mergeIn(cwd, source), replaced: null };
                    if (merge.merged) {
                      outcome = "updated";
                      replaced = merge.replaced;
                      mergedBase ||= isBase;
                      appendLog(
                        workspaceId,
                        `${isBase ? "Merged" : "Pulled"} ${source.remote}/${source.branch}.\n`,
                      );
                      continue;
                    }
                    const handOff = isBase ? agent : auto === null;
                    if (handOff) {
                      outcome = "needs-agent";
                      conflicting = source;
                    }
                    break;
                  }
                  const pushed =
                    mergedBase &&
                    push &&
                    (yield* pushBranch(
                      workspace,
                      replaced === null ? {} : { lease: replaced.published },
                    ));
                  if (!pushed && replaced !== null) {
                    yield* runGit(cwd, ["reset", "--soft", replaced.unfolded]);
                  }
                  return { outcome, push, mergedBase, conflicting, pushed };
                }),
              );
        if (pushed) appendLog(workspaceId, "Pushed.\n");
        if (mergedBase && push && !pushed) {
          yield* Effect.logWarning("workspace merged its target branch but could not push", {
            workspaceId,
          });
        }
        const next =
          conflicting !== null && conflicting !== base && behindBy > 0 ? base : undefined;
        const agentThreadId =
          conflicting !== null
            ? yield* launchMergeAgent(workspace, conflicting, members, push, next).pipe(
                Effect.catchCause((cause) =>
                  Effect.logWarning("workspace merge agent not started", {
                    workspaceId,
                    cause,
                  }).pipe(Effect.as(null)),
                ),
              )
            : null;
        const after = yield* countAllBehind(workspace);
        const updated = yield* update(workspaceId, (record) => ({
          ...record,
          workspace: { ...record.workspace, ...after, syncing: null },
        }));
        return { workspace: updated, outcome, pushed, agentThreadId, mergeSource: conflicting };
      }).pipe(Effect.ensuring(stopSyncing(workspaceId))),
    );

  const updateFromBaseNow = (workspaceId: WorkspaceId) =>
    Effect.flatMap(get(workspaceId), ({ workspace }) =>
      workspace.stack !== null
        ? updateLayer(workspace)
        : updateFromBase(workspaceId, null).pipe(
            Effect.map((result) => ({ ...result, stacked: false })),
          ),
    );

  // Paths of terminals running a command, from the same metadata the clients' red dot reads.
  const busyTerminals = new Map<string, string>();
  const trackTerminal = (terminal: TerminalSummary) => {
    const key = `${terminal.threadId}\u0000${terminal.terminalId}`;
    if (terminal.status === "running" && terminal.hasRunningSubprocess) {
      busyTerminals.set(key, terminal.worktreePath ?? terminal.cwd);
    } else {
      busyTerminals.delete(key);
    }
  };
  const onTerminalMetadata = (event: TerminalMetadataStreamEvent) =>
    Effect.sync(() => {
      if (event.type === "snapshot") {
        busyTerminals.clear();
        for (const terminal of event.terminals) trackTerminal(terminal);
      } else if (event.type === "upsert") {
        trackTerminal(event.terminal);
      } else {
        busyTerminals.delete(`${event.threadId}\u0000${event.terminalId}`);
      }
    });

  const pullRequestOf = (workspace: Workspace) =>
    workspace.branch === null
      ? Effect.succeed({ pr: Option.none<GhPullRequestState>(), known: true })
      : processRunner
          .run({
            command: "gh",
            args: [
              "pr",
              "view",
              "--json",
              "number,url,state,isDraft,mergedAt,baseRefName,headRefName,closingIssuesReferences",
            ],
            cwd: workspace.worktreePath,
            timeout: "20 seconds",
          })
          .pipe(
            Effect.map((output) =>
              output.code === 0
                ? { pr: decodeGhPullRequestState(output.stdout), known: true }
                : {
                    pr: Option.none<GhPullRequestState>(),
                    known: /no pull requests? found/i.test(output.stderr),
                  },
            ),
            Effect.orElseSucceed(() => ({ pr: Option.none<GhPullRequestState>(), known: false })),
          );

  // The sweep runs every minute; gh is asked about each branch at most every five.
  const pullRequestLookups = new Map<
    WorkspaceId,
    {
      readonly at: number;
      readonly branch: string | null;
      readonly pr: Option.Option<GhPullRequestState>;
    }
  >();
  const cachedPullRequestOf = (workspace: Workspace) => {
    const cached = pullRequestLookups.get(workspace.id);
    return cached?.branch === workspace.branch ? cached : undefined;
  };
  const rememberPullRequest = Effect.fn("WorkspaceService.rememberPullRequest")(function* (
    workspace: Workspace,
    at: number,
    pr: Option.Option<GhPullRequestState>,
  ) {
    if (records.get(workspace.id)?.workspace.branch !== workspace.branch) return;
    if ((cachedPullRequestOf(workspace)?.at ?? -1) > at) return;
    pullRequestLookups.set(workspace.id, { at, branch: workspace.branch, pr });
    yield* showPullRequest(workspace.id, workspace.branch, pr);
  });
  /** Asks gh now; null when gh could not tell, never a cached answer. */
  const checkedPullRequestOf = Effect.fn("WorkspaceService.checkedPullRequestOf")(function* (
    workspace: Workspace,
  ) {
    const now = yield* Clock.currentTimeMillis;
    const { pr, known } = yield* pullRequestOf(workspace);
    if (!known) return null;
    yield* rememberPullRequest(workspace, now, pr);
    return pr;
  });
  const recentPullRequestOf = Effect.fn("WorkspaceService.recentPullRequestOf")(function* (
    workspace: Workspace,
    options?: { readonly fresh?: boolean },
  ) {
    const now = yield* Clock.currentTimeMillis;
    const cached = cachedPullRequestOf(workspace);
    if (
      options?.fresh !== true &&
      cached !== undefined &&
      now - cached.at < PULL_REQUEST_LOOKUP_TTL_MS
    ) {
      return cached.pr;
    }
    return (yield* checkedPullRequestOf(workspace)) ?? cached?.pr ?? Option.none();
  });

  const pullRequestBatchRetryAt = new Map<ProjectId, number>();
  const refreshProjectPullRequests = Effect.fn("WorkspaceService.refreshProjectPullRequests")(
    function* (projectId: ProjectId, workspaces: ReadonlyArray<Workspace>, now: number) {
      const stale = (workspace: Workspace) => {
        const cached = cachedPullRequestOf(workspace);
        return cached === undefined || now - cached.at >= PULL_REQUEST_LOOKUP_TTL_MS;
      };
      if (!workspaces.some((workspace) => workspace.branch !== null && stale(workspace))) return;
      if ((pullRequestBatchRetryAt.get(projectId) ?? 0) > now) return;
      const root = (yield* loadProject(projectId)).workspaceRoot;
      const repository = yield* githubRepositoryOf(projectId, root);
      if (repository === null) {
        pullRequestBatchRetryAt.set(projectId, now + FETCH_RETRY_MS);
        return;
      }
      const [owner, name] = repository.split("/");
      if (owner === undefined || name === undefined) return;
      const config = yield* runGit(root, ["config", "--null", "--get-regexp", HEAD_CONFIG_PATTERN]);
      if (!config.ok) return;
      const batched = new Set(
        sameRepositoryBranches(
          config.stdout,
          repository,
          workspaces.flatMap((workspace) => (workspace.branch === null ? [] : [workspace.branch])),
        ),
      );
      const eligible = workspaces.filter(
        (workspace) => workspace.branch !== null && batched.has(workspace.branch),
      );
      if (!eligible.some(stale)) return;
      const branches = Array.from(batched);
      for (let start = 0; start < branches.length; start += PULL_REQUEST_BATCH_SIZE) {
        const chunk = branches.slice(start, start + PULL_REQUEST_BATCH_SIZE);
        const output = yield* processRunner
          .run({
            command: "gh",
            args: [
              "api",
              "graphql",
              "-f",
              `query=${pullRequestsQuery(chunk.length)}`,
              "-f",
              `owner=${owner}`,
              "-f",
              `name=${name}`,
              ...chunk.flatMap((branch, index) => ["-f", `h${index}=${branch}`]),
            ],
            cwd: root,
            timeout: "20 seconds",
          })
          .pipe(Effect.option);
        if (Option.isNone(output) || output.value.code !== 0) {
          pullRequestBatchRetryAt.set(projectId, now + FETCH_RETRY_MS);
          return;
        }
        const found = pullRequestsOf(output.value.stdout, chunk);
        for (const workspace of eligible) {
          const pr = found.get(workspace.branch!);
          if (pr !== undefined) yield* rememberPullRequest(workspace, now, Option.fromNullOr(pr));
        }
      }
    },
  );

  const refreshPullRequests = Effect.fn("WorkspaceService.refreshPullRequests")(function* (
    live: ReadonlyArray<Workspace>,
  ) {
    const now = yield* Clock.currentTimeMillis;
    yield* Effect.forEach(
      Map.groupBy(live, (workspace) => workspace.projectId),
      ([projectId, workspaces]) =>
        refreshProjectPullRequests(projectId, workspaces, now).pipe(
          Effect.catchCause((cause) =>
            Effect.logWarning("workspace pull requests not read", { projectId, cause }),
          ),
        ),
      { concurrency: 4, discard: true },
    );
  });

  const showPullRequest = Effect.fn("WorkspaceService.showPullRequest")(function* (
    workspaceId: WorkspaceId,
    branch: string | null,
    pr: Option.Option<GhPullRequestState>,
  ) {
    const found = Option.getOrNull(pr);
    const shown = {
      pullRequest:
        found?.number === undefined || found.url === undefined || found.number < 1
          ? null
          : {
              number: found.number,
              url: found.url,
              state: githubPullRequestState(found.state),
              isDraft: found.isDraft,
            },
      closingIssueNumbers: (found?.closingIssuesReferences ?? []).flatMap(({ number }) =>
        number >= 1 ? [number] : [],
      ),
    };
    const current = records.get(workspaceId)?.workspace;
    if (
      current === undefined ||
      current.branch !== branch ||
      (current.pullRequest?.number === shown.pullRequest?.number &&
        current.pullRequest?.state === shown.pullRequest?.state &&
        current.pullRequest?.isDraft === shown.pullRequest?.isDraft &&
        current.closingIssueNumbers.join() === shown.closingIssueNumbers.join())
    ) {
      return;
    }
    const updated = yield* update(workspaceId, (record) =>
      record.workspace.branch === branch
        ? { ...record, workspace: { ...record.workspace, ...shown } }
        : record,
    );
    const opened =
      shown.pullRequest?.state === "open" &&
      !(
        current.pullRequest?.state === "open" &&
        current.pullRequest.number === shown.pullRequest.number
      );
    if (
      opened &&
      updated.linkedIssueNumber !== null &&
      !shown.closingIssueNumbers.includes(updated.linkedIssueNumber)
    ) {
      yield* Effect.forkIn(syncClosingReference(workspaceId), backgroundScope);
    }
  });

  const sameReference = (
    left: Workspace["addedClosingReference"],
    right: Workspace["addedClosingReference"],
  ) => left?.issueNumber === right?.issueNumber && left?.pullRequestUrl === right?.pullRequestUrl;

  const syncClosingReference = Effect.fn("WorkspaceService.syncClosingReference")(function* (
    workspaceId: WorkspaceId,
  ) {
    const workspace = records.get(workspaceId)?.workspace;
    if (workspace === undefined || Option.isNone(inbox)) return {};
    const { projectId, linkedIssueNumber, linkedIssueBranch, pullRequest } = workspace;
    const added = workspace.addedClosingReference;
    const onItsBranch =
      linkedIssueBranch === null ||
      linkedIssueBranch === (workspace.branch ?? workspace.detachedHead);
    const desired =
      linkedIssueNumber !== null && onItsBranch && pullRequest?.state === "open"
        ? {
            issueNumber: linkedIssueNumber,
            pullRequestNumber: pullRequest.number,
            pullRequestUrl: pullRequest.url,
          }
        : null;
    const steps: {
      removed?: { result: "removed" | "unchanged" | "failed"; pullRequestNumber: number };
      added?: { result: "added" | "unchanged" | "failed"; pullRequestNumber: number };
    } = {};
    if (added !== null && added.issueNumber !== linkedIssueNumber) {
      const result = yield* inbox.value.removeClosingReference({
        projectId,
        number: added.issueNumber,
        pullRequestUrl: added.pullRequestUrl,
      });
      yield* update(workspaceId, (record) => {
        const current = record.workspace;
        if (result === "failed" || !sameReference(current.addedClosingReference, added)) {
          return record;
        }
        const shown = result === "removed" && current.pullRequest?.url === added.pullRequestUrl;
        return {
          ...record,
          workspace: {
            ...current,
            addedClosingReference: null,
            closingIssueNumbers: shown
              ? current.closingIssueNumbers.filter((number) => number !== added.issueNumber)
              : current.closingIssueNumbers,
          },
        };
      }).pipe(Effect.ignore);
      steps.removed = { result, pullRequestNumber: added.pullRequestNumber };
    }
    if (desired !== null && !sameReference(added, desired) && steps.removed?.result !== "failed") {
      const result = yield* inbox.value.addClosingReference({
        projectId,
        number: desired.issueNumber,
        pullRequestUrl: desired.pullRequestUrl,
      });
      if (result === "added") {
        yield* update(workspaceId, (record) => {
          const current = record.workspace;
          const shown = current.pullRequest?.url === desired.pullRequestUrl;
          return {
            ...record,
            workspace: {
              ...current,
              addedClosingReference: desired,
              closingIssueNumbers: shown
                ? [...new Set([...current.closingIssueNumbers, desired.issueNumber])]
                : current.closingIssueNumbers,
            },
          };
        }).pipe(Effect.ignore);
      }
      steps.added = { result, pullRequestNumber: desired.pullRequestNumber };
    }
    return steps;
  }, closingReferenceLock.withPermits(1));

  /** A branch whose pull request merged before the workspace existed is being reused. */
  const mergedHere = (workspace: Workspace, pr: Option.Option<GhPullRequestState>) => {
    const mergedAt = Option.getOrNull(pr)?.mergedAt;
    return mergedAt != null && Date.parse(mergedAt) >= Date.parse(workspace.createdAt);
  };

  /** Its issue has no pull request on this branch and no other workspace, so nobody has it now. */
  const leavesIssueBehind = Effect.fn("WorkspaceService.leavesIssueBehind")(function* (
    workspace: Workspace,
  ) {
    if (workspace.linkedIssueNumber === null || Option.isNone(inbox)) return false;
    const elsewhere = snapshot().some(
      (other) =>
        other.id !== workspace.id &&
        other.projectId === workspace.projectId &&
        other.linkedIssueNumber === workspace.linkedIssueNumber &&
        isLive(other),
    );
    if (elsewhere) return false;
    const pr = yield* recentPullRequestOf(workspace, { fresh: true });
    return !isOpen(pr) && !mergedHere(workspace, pr);
  });

  const returnIssueOf = ({ projectId, linkedIssueNumber }: Workspace) =>
    linkedIssueNumber === null || Option.isNone(inbox)
      ? Effect.succeed("unchanged" as const)
      : inbox.value.returnIssue({ projectId, number: linkedIssueNumber });

  /** Commits the branch's upstream lacks; a branch without one counts as having them. */
  const hasUnpushedCommits = (cwd: string) =>
    runGit(cwd, ["rev-list", "--count", "@{upstream}..HEAD"]).pipe(
      Effect.map((result) => !result.ok || result.stdout !== "0"),
    );

  /**
   * Pushes to the branch's own upstream, which for a checked-out fork PR is not origin. With a
   * lease it replaces that remote commit, and only that one.
   */
  const pushBranch = Effect.fn("WorkspaceService.pushBranch")(function* (
    workspace: Workspace,
    options: { readonly lease?: string } = {},
  ) {
    const cwd = workspace.worktreePath;
    const branch = yield* runGit(cwd, ["symbolic-ref", "--short", "HEAD"]);
    if (!branch.ok) return false;
    const pushRemote = yield* runGit(cwd, ["config", `branch.${branch.stdout}.pushRemote`]);
    const remote = pushRemote.ok
      ? pushRemote
      : yield* runGit(cwd, ["config", `branch.${branch.stdout}.remote`]);
    const merge = yield* runGit(cwd, ["config", `branch.${branch.stdout}.merge`]);
    if (!remote.ok || !merge.ok) return false;
    const pushed = yield* processRunner
      .run({
        command: "git",
        args: [
          "push",
          ...(options.lease === undefined
            ? []
            : [`--force-with-lease=${merge.stdout}:${options.lease}`]),
          remote.stdout,
          `HEAD:${merge.stdout}`,
        ],
        cwd,
        timeout: "2 minutes",
        env: { GIT_TERMINAL_PROMPT: "0" },
      })
      .pipe(Effect.orElseSucceed(() => ({ code: 1 })));
    return pushed.code === 0;
  });

  const launchMergeAgent = (
    workspace: Workspace,
    source: WorkspaceMergeSource,
    members: ReadonlyArray<OrchestrationV2ThreadShell>,
    push: boolean,
    next: WorkspaceMergeSource | undefined,
  ) =>
    launchUpdateAgent(
      workspace,
      {
        text: workspaceMergePrompt(source, {
          push,
          autonomous: true,
          ...(next === undefined ? {} : { next }),
        }),
        title: `Merge ${source.remote}/${source.branch}`,
      },
      members,
    );

  const launchUpdateAgent = Effect.fn("WorkspaceService.launchUpdateAgent")(function* (
    workspace: Workspace,
    { text, title }: { readonly text: string; readonly title: string },
    members: ReadonlyArray<OrchestrationV2ThreadShell>,
  ) {
    const reused = yield* reuseMergeAgent(workspace, text).pipe(
      Effect.catchCause((cause) =>
        Effect.logWarning("workspace merge agent not reused", {
          workspaceId: workspace.id,
          cause,
        }).pipe(Effect.as(null)),
      ),
    );
    if (reused !== null) return reused;
    // The newest chat's model and access; plan mode would only describe the merge.
    const latest = members
      .filter((shell) => isWorkspaceChat(workspace, shell))
      .reduce<OrchestrationV2ThreadShell | null>(
        (newest, shell) =>
          newest === null ||
          DateTime.toEpochMillis(shell.updatedAt) > DateTime.toEpochMillis(newest.updatedAt)
            ? shell
            : newest,
        null,
      );
    if (latest === null) {
      yield* Effect.logWarning("workspace merge agent skipped: no chat to copy a model from", {
        workspaceId: workspace.id,
      });
      return null;
    }
    const launched = yield* threadLaunch.launch({
      commandId: CommandId.make(`fork-merge-agent:${workspace.id}:${yield* newId}`),
      projectId: workspace.projectId,
      title,
      modelSelection: latest.modelSelection,
      runtimeMode: latest.runtimeMode,
      interactionMode: "default",
      workspaceStrategy: {
        type: "existing_worktree",
        worktreePath: workspace.worktreePath,
        ...(workspace.branch === null ? {} : { branch: workspace.branch }),
      },
      initialMessage: { text, attachments: [] },
      createdBy: "system",
      creationSource: "server",
    });
    yield* update(workspace.id, (record) => ({
      ...record,
      workspace: { ...record.workspace, mergeAgentThreadId: launched.threadId },
    }));
    return launched.threadId;
  });

  /** Sends the next merge to the workspace's merge chat, reopening it if it was closed. */
  const reuseMergeAgent = Effect.fn("WorkspaceService.reuseMergeAgent")(function* (
    workspace: Workspace,
    text: string,
  ) {
    const threadId = workspace.mergeAgentThreadId;
    if (threadId === null) return null;
    const shell = yield* threads.getThreadShell(threadId);
    if (shell === null || isBusy(shell)) return null;
    if (shell.archivedAt !== null) {
      yield* threads.dispatch({
        type: "thread.unarchive",
        commandId: CommandId.make(`fork-merge-agent-unarchive:${yield* newId}`),
        threadId,
      });
    }
    const id = yield* newId;
    yield* threads.dispatch({
      type: "message.dispatch",
      commandId: CommandId.make(`fork-merge-agent:${workspace.id}:${id}`),
      messageId: MessageId.make(`fork-merge-agent:${id}`),
      threadId,
      text,
      attachments: [],
      createdBy: "system",
      creationSource: "server",
      dispatchMode: { type: "start_immediately" },
    });
    return threadId;
  });

  // The target and own-remote tips each workspace last tried, so a failure waits until one moves.
  const autoUpdatedTo = new Map<WorkspaceId, string>();
  const autoMergeTiming = yield* AutoMergeTiming;
  const behindSince = new Map<WorkspaceId, number>();
  const autoMergedAt = new Map<WorkspaceId, number>();
  const readyForReview = (pr: Option.Option<GhPullRequestState>) =>
    Option.exists(pr, ({ state, isDraft }) => state === "OPEN" && !isDraft);
  const finished = (pr: Option.Option<GhPullRequestState>) =>
    Option.exists(pr, ({ state }) => state !== "OPEN");
  const autoUpdateWorkspace = Effect.fn("WorkspaceService.autoUpdateWorkspace")(function* (
    workspace: Workspace,
    cached: Option.Option<GhPullRequestState>,
  ) {
    const baseRef = workspace.baseRef;
    if (workspace.status !== "ready" || workspace.setupPending || baseRef === null) return;
    if (workspace.diverged || workspace.branch === null || finished(cached)) return;
    const behindBy = ((yield* countBehind(workspace)) ?? 0) + (workspace.behindRemoteBy ?? 0);
    const now = yield* Clock.currentTimeMillis;
    if (behindBy === 0) {
      behindSince.delete(workspace.id);
      return;
    }
    const since = behindSince.get(workspace.id) ?? now;
    behindSince.set(workspace.id, since);
    const lastMergeAt = autoMergedAt.get(workspace.id);
    if (!autoMergeDue({ now, behindSince: since, lastMergeAt, timing: autoMergeTiming })) return;
    const cwd = workspace.worktreePath;
    const baseRemoteRef = `refs/remotes/origin/${baseRef}`;
    const own = yield* ownRemoteOf(cwd);
    const tips = yield* runGit(cwd, [
      "rev-parse",
      "HEAD",
      baseRemoteRef,
      ...(own === null ? [] : [remoteRefOf(own)]),
    ]);
    const attempt = `${tips.stdout}\n${readyForReview(cached)}`;
    if (!tips.ok || autoUpdatedTo.get(workspace.id) === attempt) return;
    if (yield* workspaceBusy(workspace)) return;
    const status = yield* runGit(cwd, ["status", "--porcelain"]);
    if (!status.ok || status.stdout !== "" || (yield* gitOperationInProgress(cwd))) return;
    const unpushed =
      own === null || (yield* countCommits(cwd, [`${remoteRefOf(own)}..HEAD`])) !== 0;
    const remoteMoved = (workspace.behindRemoteBy ?? 0) > 0;
    const nothingToDo =
      workspace.stack !== null
        ? unpushed || (!readyForReview(cached) && !remoteMoved)
        : !(readyForReview(cached) && !unpushed) &&
          !remoteMoved &&
          !(yield* mergesCleanly(cwd, baseRemoteRef));
    autoUpdatedTo.set(workspace.id, attempt);
    if (nothingToDo) return;
    autoMergedAt.set(workspace.id, now);
    // A merge moves the target ahead of the branch, often before the cache sees it merged;
    // merging that target back in would push to a finished branch.
    const pr = Option.isSome(cached) ? yield* checkedPullRequestOf(workspace) : cached;
    if (pr === null) {
      autoUpdatedTo.delete(workspace.id);
      return;
    }
    if (finished(pr)) return;
    behindSince.delete(workspace.id);
    const retryLater = Effect.sync(() => autoUpdatedTo.delete(workspace.id));
    if (workspace.stack !== null) {
      const result = yield* rebaseLayer(workspace.id, {
        automatic: true,
        rebase: readyForReview(pr),
      });
      if (result.outcome === "skipped") yield* retryLater;
      return;
    }
    yield* updateFromBase(workspace.id, { agent: readyForReview(pr) }).pipe(
      Effect.tapError(() => retryLater),
    );
  });

  const stackFiles = new Map<
    string,
    { readonly stamp: string; readonly stacks: ReadonlyArray<LocalStack> }
  >();
  const readLocalStacks = Effect.fn("WorkspaceService.readLocalStacks")(function* (
    cwd: string,
    options?: { readonly fresh?: boolean },
  ) {
    const commonDir = yield* runGit(cwd, [
      "rev-parse",
      "--path-format=absolute",
      "--git-common-dir",
    ]);
    if (!commonDir.ok) return [];
    const file = path.join(commonDir.stdout, "gh-stack");
    const info = yield* fileSystem.stat(file).pipe(Effect.option);
    if (Option.isNone(info)) {
      stackFiles.delete(file);
      return [];
    }
    const stamp = `${Option.getOrUndefined(info.value.mtime)?.getTime() ?? 0}:${info.value.size}`;
    const cached = stackFiles.get(file);
    if (options?.fresh !== true && cached?.stamp === stamp) return cached.stacks;
    const text = yield* fileSystem.readFileString(file).pipe(Effect.orElseSucceed(() => ""));
    const stacks = localStacksOf(text);
    stackFiles.set(file, { stamp, stacks });
    stackViews.clear();
    return stacks;
  });

  const stackViews = new Map<string, { readonly at: number; readonly view: StackView | null }>();
  const stackViewOf = Effect.fn("WorkspaceService.stackViewOf")(function* (
    key: string,
    cwd: string,
  ) {
    const now = yield* Clock.currentTimeMillis;
    const cached = stackViews.get(key);
    if (cached !== undefined && now - cached.at < PULL_REQUEST_LOOKUP_TTL_MS) return cached.view;
    const output = yield* runGhStack(cwd, ["view", "--json"], "1 minute");
    const view = output.code === 0 ? Option.getOrNull(decodeStackView(output.stdout)) : null;
    if (view === null) return cached?.view ?? null;
    stackViews.set(key, { at: now, view });
    return view;
  });

  const runGhStack = (cwd: string, args: ReadonlyArray<string>, timeout: Duration.Input) =>
    processRunner
      .run({
        command: "gh",
        args: ["stack", ...args],
        cwd,
        env: { GH_PROMPT_DISABLED: "1" },
        timeout,
      })
      .pipe(Effect.orElseSucceed(() => ({ code: -1, stdout: "", stderr: "" })));

  const githubRepositories = new Map<ProjectId, string | null>();
  const githubRepositoryOf = Effect.fn("WorkspaceService.githubRepositoryOf")(function* (
    projectId: ProjectId,
    cwd: string,
  ) {
    if (githubRepositories.has(projectId)) return githubRepositories.get(projectId) ?? null;
    const output = yield* processRunner
      .run({
        command: "gh",
        args: ["repo", "view", "--json", "url", "--jq", ".url"],
        cwd,
        timeout: "20 seconds",
      })
      .pipe(Effect.option);
    if (Option.isNone(output) || output.value.code !== 0) return null;
    const url = output.value.stdout.trim();
    const repository = url.startsWith("https://github.com/")
      ? url.slice("https://github.com/".length)
      : null;
    githubRepositories.set(projectId, repository);
    return repository;
  });

  const githubStackLookups = new Map<
    ProjectId,
    {
      readonly at: number;
      readonly key: string;
      readonly stacks: ReadonlyMap<number, WorkspaceStack>;
    }
  >();
  const githubStacks = Effect.fn("WorkspaceService.githubStacks")(function* (
    projectId: ProjectId,
    cwd: string,
    numbers: ReadonlyArray<number>,
  ) {
    const key = numbers.toSorted((left, right) => left - right).join();
    const now = yield* Clock.currentTimeMillis;
    const cached = githubStackLookups.get(projectId);
    if (cached?.key === key && now - cached.at < PULL_REQUEST_LOOKUP_TTL_MS) return cached.stacks;
    const repository = yield* githubRepositoryOf(projectId, cwd);
    const query = repository === null ? null : githubStacksQuery(repository, numbers);
    const output =
      query === null
        ? null
        : yield* processRunner
            .run({
              command: "gh",
              args: ["api", "graphql", "-f", `query=${query}`],
              cwd,
              timeout: "20 seconds",
            })
            .pipe(Effect.option, Effect.map(Option.getOrNull));
    if (query !== null && output?.code !== 0) return cached?.stacks ?? new Map();
    const stacks = output === null ? new Map() : githubStacksOf(output.stdout);
    githubStackLookups.set(projectId, { at: now, key, stacks });
    return stacks;
  });

  const refreshProjectStacks = Effect.fn("WorkspaceService.refreshProjectStacks")(function* (
    projectId: ProjectId,
    workspaces: ReadonlyArray<Workspace>,
  ) {
    const root = (yield* loadProject(projectId)).workspaceRoot;
    const stacks = yield* readLocalStacks(root);
    const found = new Map<WorkspaceId, WorkspaceStack>();
    const tracked = new Map<string, { stack: LocalStack; cwd: string }>();
    for (const workspace of workspaces) {
      const stack = workspace.branch === null ? null : localStackOf(stacks, workspace.branch);
      if (stack === null) continue;
      const key = workspaceStackKey({
        trunk: stack.trunk,
        layers: stack.branches.map((branch) => ({ branch })),
      });
      if (!tracked.has(key)) tracked.set(key, { stack, cwd: workspace.worktreePath });
    }
    for (const [key, { stack, cwd }] of tracked) {
      const view = yield* stackViewOf(`${projectId}\u0000${key}`, cwd);
      const isDraft = (branch: string) =>
        workspaces.find((workspace) => workspace.branch === branch)?.pullRequest?.isDraft === true;
      const layers = localStackLayers(stack, view, isDraft);
      for (const workspace of workspaces) {
        if (workspace.branch !== null && stack.branches.includes(workspace.branch)) {
          found.set(workspace.id, { tracked: "local", number: null, trunk: stack.trunk, layers });
        }
      }
    }
    const untracked = workspaces.flatMap((workspace) =>
      !found.has(workspace.id) && workspace.pullRequest?.state === "open"
        ? [workspace.pullRequest.number]
        : [],
    );
    if (untracked.length > 0) {
      const onGithub = yield* githubStacks(projectId, root, untracked);
      for (const workspace of workspaces) {
        const stack =
          workspace.pullRequest === null ? undefined : onGithub.get(workspace.pullRequest.number);
        if (!found.has(workspace.id) && stack !== undefined) found.set(workspace.id, stack);
      }
    }
    for (const workspace of workspaces) {
      const stack = found.get(workspace.id) ?? null;
      const parent =
        stack !== null && workspace.branch !== null ? stackParent(stack, workspace.branch) : null;
      const leftStack = stack === null && workspace.stack !== null;
      const pr = Option.getOrNull(pullRequestLookups.get(workspace.id)?.pr ?? Option.none());
      const baseRef =
        parent ??
        (leftStack ? (pr?.state === "OPEN" ? pr.baseRefName : workspace.targetRef) : null) ??
        workspace.baseRef;
      if (sameStack(workspace.stack, stack) && baseRef === workspace.baseRef) continue;
      const moved = yield* update(workspace.id, (record) =>
        record.workspace.status === "ready" && record.workspace.branch === workspace.branch
          ? { ...record, workspace: { ...record.workspace, stack, baseRef } }
          : record,
      );
      if (moved.baseRef !== workspace.baseRef) {
        behindSince.delete(workspace.id);
        yield* refreshBehind(workspace.id);
      }
    }
  });

  const refreshStacks = Effect.gen(function* () {
    const live = snapshot().filter((workspace) => workspace.status === "ready");
    for (const projectId of new Set(live.map((workspace) => workspace.projectId))) {
      yield* refreshProjectStacks(
        projectId,
        live.filter((workspace) => workspace.projectId === projectId),
      ).pipe(
        Effect.catchCause((cause) =>
          Effect.logWarning("workspace stacks not read", { projectId, cause }),
        ),
      );
    }
  });

  type LayerRebase =
    | { readonly outcome: "skipped" | "up-to-date" }
    | { readonly outcome: "updated"; readonly pushed: boolean }
    | { readonly outcome: "needs-agent"; readonly agentThreadId: ThreadId | null };

  const gitOperationInProgress = Effect.fn("WorkspaceService.gitOperationInProgress")(function* (
    cwd: string,
  ) {
    const gitDir = yield* runGit(cwd, ["rev-parse", "--absolute-git-dir"]);
    if (!gitDir.ok) return false;
    for (const state of [
      "rebase-merge",
      "rebase-apply",
      "MERGE_HEAD",
      "CHERRY_PICK_HEAD",
      "REVERT_HEAD",
    ]) {
      if (yield* exists(path.join(gitDir.stdout, state))) return true;
    }
    return false;
  });

  const rebaseLayer = Effect.fn("WorkspaceService.rebaseLayer")(function* (
    workspaceId: WorkspaceId,
    { automatic, rebase }: { readonly automatic: boolean; readonly rebase: boolean },
  ) {
    const refuse = (reason: WorkspaceError["reason"], message: string) =>
      automatic
        ? Effect.succeed<LayerRebase>({ outcome: "skipped" })
        : workspaceError(reason, message);
    return yield* locked(
      workspaceId,
      Effect.gen(function* () {
        const { workspace } = yield* get(workspaceId);
        const { stack, branch } = workspace;
        const parent = stack === null || branch === null ? null : stackParent(stack, branch);
        if (workspace.status !== "ready" || stack === null || branch === null || parent === null) {
          return yield* refuse("invalid-state", "This branch is not a layer of a stack.");
        }
        const cwd = workspace.worktreePath;
        const source = yield* ownRemoteOf(cwd);
        if (source === null) return yield* refuse("invalid-state", `Push ${branch} first.`);
        const fetched = yield* Effect.all([
          fetchBase(workspace.projectId, parent),
          git.fetchRemote({ cwd, remoteName: source.remote, refName: source.branch }),
        ]).pipe(Effect.option);
        if (Option.isNone(fetched)) {
          return yield* refuse("git-failed", `Could not fetch origin/${parent} and ${branch}.`);
        }
        const result = yield* withGitCheckoutLease(
          cwd,
          Effect.gen(function* () {
            const head = yield* runGit(cwd, ["symbolic-ref", "--quiet", "--short", "HEAD"]);
            if (!head.ok || head.stdout !== branch) {
              return yield* refuse("invalid-state", `${branch} is no longer checked out here.`);
            }
            if (yield* gitOperationInProgress(cwd)) {
              return yield* refuse(
                "invalid-state",
                "Finish the rebase, merge or cherry-pick in progress first.",
              );
            }
            if (yield* workspaceBusy(workspace)) {
              return yield* refuse(
                "agents-running",
                "Wait for the agents in this workspace to finish.",
              );
            }
            const status = yield* runGit(cwd, ["status", "--porcelain"]);
            if (!status.ok || status.stdout !== "") {
              return yield* refuse(
                "uncommitted-changes",
                "Commit or stash the uncommitted changes first.",
              );
            }
            const ownRef = remoteRefOf(source);
            const published = yield* runGit(cwd, ["rev-parse", "--verify", "--quiet", ownRef]);
            const ahead = yield* countCommits(cwd, [`${ownRef}..HEAD`]);
            const behind = yield* countCommits(cwd, [`HEAD..${ownRef}`]);
            if (!published.ok || ahead === null || behind === null) {
              return yield* refuse("invalid-state", `Push ${branch} first.`);
            }
            if (ahead > 0 && behind > 0) {
              return yield* refuse(
                "invalid-state",
                `${branch} and ${source.remote}/${source.branch} have both changed; reconcile them first.`,
              );
            }
            if (ahead > 0) {
              return yield* refuse(
                "invalid-state",
                `Push ${branch} first; it has unpushed commits.`,
              );
            }
            if (behind > 0) {
              const history = yield* pullHistory(cwd, ownRef);
              if (history === "rewritten" || (automatic && history !== "kept")) {
                return yield* refuse("invalid-state", rewrittenApart(branch, source));
              }
              yield* syncAs(workspaceId, { action: "pull", source });
              if (!(yield* runGit(cwd, ["merge", "--ff-only", ownRef])).ok) {
                return yield* refuse(
                  "git-failed",
                  `Could not fast-forward ${branch} to ${source.remote}/${source.branch}.`,
                );
              }
              appendLog(workspaceId, `Pulled ${source.remote}/${source.branch}.\n`);
            }
            const pulled: LayerRebase =
              behind > 0 ? { outcome: "updated", pushed: false } : { outcome: "up-to-date" };
            const onto = `refs/remotes/origin/${parent}`;
            if (!rebase || (yield* runGit(cwd, ["merge-base", "--is-ancestor", onto, "HEAD"])).ok) {
              return pulled;
            }
            const oldBase = yield* layerBaseOf(cwd, stack, branch, parent);
            if (oldBase === null) {
              return yield* refuse(
                "git-failed",
                `Could not tell which commits belong to ${branch}.`,
              );
            }
            yield* syncAs(workspaceId, {
              action: "rebase",
              source: { remote: "origin", branch: parent },
            });
            if (!(yield* runGit(cwd, ["rebase", "--onto", onto, oldBase])).ok) {
              if (
                (yield* gitOperationInProgress(cwd)) &&
                !(yield* runGit(cwd, ["rebase", "--abort"])).ok
              ) {
                return yield* workspaceError(
                  "git-failed",
                  "The rebase stopped and could not be undone; finish it in the workspace.",
                );
              }
              return { outcome: "conflict", oldBase } as const;
            }
            const pushed = yield* processRunner
              .run({
                command: "git",
                args: [
                  "push",
                  `--force-with-lease=refs/heads/${source.branch}:${published.stdout}`,
                  source.remote,
                  `HEAD:refs/heads/${source.branch}`,
                ],
                cwd,
                timeout: "2 minutes",
                env: { GIT_TERMINAL_PROMPT: "0" },
              })
              .pipe(
                Effect.map((result) => result.code === 0),
                Effect.orElseSucceed(() => false),
              );
            if (!pushed) {
              yield* runGit(cwd, ["reset", "--keep", published.stdout]);
              return yield* refuse(
                "git-failed",
                `Could not push ${branch}; it is back where it was.`,
              );
            }
            appendLog(workspaceId, `Rebased ${branch} onto origin/${parent}.\n`);
            return { outcome: "updated", pushed: true } satisfies LayerRebase;
          }),
        );
        if (result.outcome !== "conflict") return result;
        const text = workspaceStackRebasePrompt({
          branch,
          parent,
          oldBase: result.oldBase,
          autonomous: true,
        });
        const agentThreadId = yield* memberThreads(workspace).pipe(
          Effect.flatMap((members) =>
            launchUpdateAgent(workspace, { text, title: `Rebase onto origin/${parent}` }, members),
          ),
          Effect.catchCause((cause) =>
            Effect.logWarning("workspace stack agent not started", { workspaceId, cause }).pipe(
              Effect.as(null),
            ),
          ),
        );
        return { outcome: "needs-agent", agentThreadId } satisfies LayerRebase;
      }).pipe(
        Effect.ensuring(
          stopSyncing(workspaceId).pipe(Effect.andThen(refreshBehind(workspaceId)), Effect.ignore),
        ),
      ),
    );
  });

  const layerBaseOf = Effect.fn("WorkspaceService.layerBaseOf")(function* (
    cwd: string,
    stack: WorkspaceStack,
    branch: string,
    parent: string,
  ) {
    const inHistory = (commit: string) =>
      runGit(cwd, ["merge-base", "--is-ancestor", commit, "HEAD"]).pipe(Effect.map((r) => r.ok));
    const recorded = localStackOf(yield* readLocalStacks(cwd), branch)?.bases.get(branch);
    if (recorded !== undefined && (yield* inHistory(recorded))) return recorded;
    const index = stack.layers.findIndex((layer) => layer.branch === branch);
    const merged = stack.layers
      .slice(0, Math.max(index, 0))
      .toReversed()
      .filter((layer) => layer.pullRequest?.state === "merged");
    for (const ref of [...merged.map((layer) => layer.branch), parent].map(
      (name) => `refs/remotes/origin/${name}`,
    )) {
      const forked = yield* runGit(cwd, ["merge-base", "--fork-point", ref, "HEAD"]);
      if (forked.ok && forked.stdout !== "") return forked.stdout;
      const tip = yield* runGit(cwd, ["rev-parse", "--verify", "--quiet", ref]);
      if (tip.ok && (yield* inHistory(tip.stdout))) return tip.stdout;
    }
    const base = yield* runGit(cwd, ["merge-base", `refs/remotes/origin/${parent}`, "HEAD"]);
    return base.ok && base.stdout !== "" ? base.stdout : null;
  });

  const updateLayer = Effect.fn("WorkspaceService.updateLayer")(function* (workspace: Workspace) {
    const pr = yield* checkedPullRequestOf(workspace);
    if (pr === null) {
      return yield* workspaceError(
        "git-failed",
        "Could not check this branch's pull request; try again.",
      );
    }
    if (finished(pr)) {
      return yield* workspaceError(
        "invalid-state",
        "This branch's pull request is already merged or closed.",
      );
    }
    const result = yield* rebaseLayer(workspace.id, { automatic: false, rebase: true });
    return {
      workspace: (yield* get(workspace.id)).workspace,
      outcome: result.outcome === "skipped" ? ("up-to-date" as const) : result.outcome,
      pushed: result.outcome === "updated" && result.pushed,
      agentThreadId: result.outcome === "needs-agent" ? result.agentThreadId : null,
      mergeSource:
        workspace.baseRef === null ? null : { remote: "origin", branch: workspace.baseRef },
      stacked: true,
    };
  });

  const trackStack = Effect.fn("WorkspaceService.trackStack")(function* (workspaceId: WorkspaceId) {
    yield* locked(
      workspaceId,
      Effect.gen(function* () {
        const { workspace } = yield* get(workspaceId);
        if (workspace.stack?.tracked !== "github" || workspace.pullRequest === null) {
          return yield* workspaceError("invalid-state", "This branch is not in a stack on GitHub.");
        }
        const cwd = workspace.worktreePath;
        if (yield* workspaceBusy(workspace)) {
          return yield* workspaceError(
            "agents-running",
            "Wait for the agents in this workspace to finish.",
          );
        }
        const status = yield* runGit(cwd, ["status", "--porcelain"]);
        if (!status.ok || status.stdout !== "") {
          return yield* workspaceError(
            "uncommitted-changes",
            "Commit or stash the uncommitted changes first.",
          );
        }
        // gh stack checks out the pull request's head branch, so any other name would switch away.
        const head = Option.getOrNull(
          yield* recentPullRequestOf(workspace, { fresh: true }),
        )?.headRefName;
        if (head === undefined || head !== workspace.branch) {
          return yield* workspaceError(
            "invalid-state",
            "The checked-out branch is not the pull request's own branch.",
          );
        }
        const output = yield* runGhStack(cwd, ["checkout", workspace.pullRequest.url], "2 minutes");
        if (output.code !== 0) {
          return yield* workspaceError(
            "git-failed",
            output.stderr.trim().split("\n").at(-1) || "gh stack could not track this stack.",
          );
        }
      }),
    );
    yield* refreshHead(workspaceId);
    yield* refreshStacks;
    return (yield* get(workspaceId)).workspace;
  });

  // Workspaces whose archive started after their pull request merged, so a failed archive
  // script is not rerun every sweep.
  const archivedAfterMerge = new Set<WorkspaceId>();
  const archiveIfMerged = Effect.fn("WorkspaceService.archiveIfMerged")(function* (
    workspace: Workspace,
  ) {
    if (workspace.status !== "ready" || archivedAfterMerge.has(workspace.id)) return;
    const pr = yield* recentPullRequestOf(workspace);
    if (!mergedHere(workspace, pr)) return;
    const members = yield* memberThreads(workspace);
    if (members.some(isBusyInBackground)) return;
    for (const chat of members) {
      if (!isWorkspaceChat(workspace, chat) || chat.archivedAt !== null) continue;
      if (chat.settledAt !== null) continue;
      yield* threads.dispatch({
        type: "thread.settle",
        commandId: CommandId.make(`fork-workspace-merged:${chat.id}:${yield* newId}`),
        threadId: chat.id,
      });
    }
    // Uncommitted files refuse the archive; it retries on the next sweep.
    yield* archive({ workspaceId: workspace.id });
    archivedAfterMerge.add(workspace.id);
    appendLog(workspace.id, "Its pull request merged, so the workspace archived itself.\n");
  });

  // The loop and a direct call never sweep at once, so one target commit starts one agent.
  const autoUpdateLock = yield* Semaphore.make(1);
  const autoUpdateFromBase: WorkspaceService["Service"]["autoUpdateFromBase"] = Effect.gen(
    function* () {
      const skipped = (workspaceId: WorkspaceId) => (cause: Cause.Cause<unknown>) =>
        Effect.logWarning("workspace auto update skipped", { workspaceId, cause });
      yield* Effect.forEach(
        snapshot(),
        (workspace) =>
          archiveIfMerged(workspace).pipe(
            Effect.andThen(() => {
              const current = records.get(workspace.id)?.workspace;
              return current?.status === "ready" ? recentPullRequestOf(current) : Effect.void;
            }),
            Effect.catchCause(skipped(workspace.id)),
          ),
        { discard: true },
      );
      yield* refreshStacks.pipe(
        Effect.catchCause((cause) => Effect.logWarning("workspace stacks not read", { cause })),
      );
      yield* Effect.forEach(
        snapshot(),
        (workspace) => {
          const current = records.get(workspace.id)?.workspace;
          return current?.status === "ready"
            ? recentPullRequestOf(current).pipe(
                Effect.flatMap((pr) =>
                  followPullRequestBase(current, pr).pipe(
                    Effect.flatMap((followed) => autoUpdateWorkspace(followed, pr)),
                  ),
                ),
                Effect.catchCause(skipped(workspace.id)),
              )
            : Effect.void;
        },
        { discard: true },
      );
    },
  ).pipe(autoUpdateLock.withPermits(1));

  /** Kept on the workspace so archiving or deleting the chat does not drop it in the sidebar. */
  const recordTurn = Effect.fn("WorkspaceService.recordTurn")(function* (
    threadId: ThreadId,
    at: string,
  ) {
    const shell = yield* threads.getThreadShell(threadId);
    if (shell === null) return;
    for (const { workspace } of Array.from(records.values())) {
      if (workspace.status === "archived" || !isWorkspaceChat(workspace, shell)) continue;
      if (shell.id === workspace.mergeAgentThreadId) continue;
      if (workspace.lastTurnAt !== null && workspace.lastTurnAt >= at) continue;
      yield* update(workspace.id, (record) =>
        record.workspace.lastTurnAt !== null && record.workspace.lastTurnAt >= at
          ? record
          : { ...record, workspace: { ...record.workspace, lastTurnAt: at } },
      );
    }
  });

  const changedFiles = (worktreePath: string) =>
    runGit(worktreePath, ["status", "--porcelain=v1", "--untracked-files=all"]).pipe(
      Effect.map((result) =>
        result.ok ? result.stdout.split("\n").filter((line) => line.length > 0) : [],
      ),
    );

  const fork = <A, E>(workspaceId: WorkspaceId, operation: string, effect: Effect.Effect<A, E>) =>
    locked(workspaceId, effect).pipe(
      Effect.catchCause((cause) =>
        setStatus(workspaceId, "failed", { error: `${operation} failed: ${describe(cause)}` }).pipe(
          Effect.ignore,
        ),
      ),
      Effect.forkIn(backgroundScope),
      Effect.asVoid,
    );

  /** The commit a new worktree starts from: origin's copy of `baseRef` when asked and present. */
  const resolveStartRef = Effect.fn("WorkspaceService.resolveStartRef")(function* (
    workspaceId: WorkspaceId,
    root: string,
    baseRef: string,
    startFromOrigin: boolean,
  ) {
    const localBranch = `refs/heads/${baseRef}`;
    if (!startFromOrigin && (yield* resolveCommit(root, localBranch)).ok) return baseRef;
    const hasOrigin = yield* git
      .remoteExists({ cwd: root, remoteName: "origin" })
      .pipe(Effect.orElseSucceed(() => false));
    if (hasOrigin) {
      appendLog(workspaceId, `Fetching origin/${baseRef}…\n`);
      yield* git
        .fetchRemote({ cwd: root, remoteName: "origin", refName: baseRef })
        .pipe(
          Effect.catch((error) =>
            Effect.sync(() => appendLog(workspaceId, `${describe(error)}\n`)),
          ),
        );
      const remoteBase = yield* git
        .remoteBranchExists({ cwd: root, remoteName: "origin", refName: baseRef })
        .pipe(Effect.orElseSucceed(() => false));
      if (remoteBase) {
        const remoteCommit = yield* git
          .resolveRemoteTrackingCommit({
            cwd: root,
            refName: baseRef,
            fallbackRemoteName: "origin",
          })
          .pipe(
            Effect.map((resolved) => resolved.commitSha),
            Effect.orElseSucceed(() => null),
          );
        if (remoteCommit !== null) return remoteCommit;
      }
    }
    return (yield* resolveCommit(root, localBranch)).ok ? baseRef : null;
  });

  /** Checks out an existing branch, tracking origin's copy when there is no local one. */
  const checkoutExistingBranch = Effect.fn("WorkspaceService.checkoutExistingBranch")(function* (
    workspaceId: WorkspaceId,
    root: string,
    branch: string,
    worktreePath: string,
  ) {
    let branches = yield* listBranchNames(root);
    if (!branches.has(branch)) {
      appendLog(workspaceId, `Fetching origin/${branch}…\n`);
      yield* git
        .fetchRemote({ cwd: root, remoteName: "origin", refName: branch })
        .pipe(
          Effect.catch((error) =>
            Effect.sync(() => appendLog(workspaceId, `${describe(error)}\n`)),
          ),
        );
      branches = yield* listBranchNames(root);
    }
    appendLog(workspaceId, `Creating worktree ${worktreePath} on ${branch}…\n`);
    if (branches.has(branch)) {
      return yield* git
        .createWorktree({ cwd: root, refName: branch, path: worktreePath })
        .pipe(Effect.mapError(gitFailure("Could not create the worktree")));
    }
    if (!branches.has(`origin/${branch}`)) {
      return yield* workspaceError("git-failed", `The branch ${branch} no longer exists.`);
    }
    // Starting from a remote-tracking ref makes git set it as the upstream.
    return yield* git
      .createWorktree({
        cwd: root,
        refName: `origin/${branch}`,
        newRefName: branch,
        path: worktreePath,
      })
      .pipe(Effect.mapError(gitFailure("Could not create the worktree")));
  });

  const writeBranchMergeBase = (cwd: string, branch: string, baseBranch: string) =>
    runGit(cwd, ["config", `branch.${branch}.t3-merge-base`, baseBranch]);

  const branchForProject = Effect.fn("WorkspaceService.branchForProject")(function* (
    projectId: ProjectId,
    city: string,
  ) {
    const settings = yield* settingsService.getSettings.pipe(Effect.orElseSucceed(() => null));
    // The folder keeps the bare city; the branch follows the user's naming prefix.
    return settings === null
      ? city
      : formatGeneratedBranchName(city, {
          mode: "static",
          prefix: resolveProjectSettings(settings, projectId).settings.branchNamePrefix,
          instructions: "",
        });
  });

  const requireSupportedGhStack = Effect.fn("WorkspaceService.requireSupportedGhStack")(function* (
    cwd: string,
  ) {
    const version = yield* runGhStack(cwd, ["--version"], "20 seconds");
    if (version.code !== 0) {
      return yield* workspaceError(
        "github-cli-unavailable",
        "Stacking workspaces requires gh-stack 0.2.0 or newer. Install it with `gh extension install github/gh-stack`.",
      );
    }
    if (!isGhStackVersionSupported(version.stdout)) {
      return yield* workspaceError(
        "github-cli-unavailable",
        "Stacking workspaces requires gh-stack 0.2.0 or newer. Upgrade it with `gh extension upgrade stack`.",
      );
    }
  });

  const readStackParentPullRequest = Effect.fn("WorkspaceService.readStackParentPullRequest")(
    function* (projectId: ProjectId, number: number) {
      const stdout = yield* runGh(projectId, [
        "pr",
        "view",
        String(number),
        "--json",
        "state,isCrossRepository,headRefName,baseRefName",
      ]);
      const pr = yield* decodeGhStackParentPullRequest(stdout).pipe(
        Effect.mapError(unreadableGhOutput),
      );
      if (pr.state !== "OPEN") {
        return yield* workspaceError(
          "invalid-state",
          `Pull request #${number} is ${pr.state.toLowerCase()}; stack on an open pull request instead.`,
        );
      }
      if (pr.isCrossRepository) {
        return yield* workspaceError(
          "invalid-state",
          `Pull request #${number} comes from a fork repository and cannot be stacked on locally.`,
        );
      }
      return pr;
    },
  );

  const queryFreshGithubStack = Effect.fn("WorkspaceService.queryFreshGithubStack")(function* (
    projectId: ProjectId,
    root: string,
    number: number,
  ) {
    const repository = yield* githubRepositoryOf(projectId, root);
    if (repository === null) {
      return yield* workspaceError(
        "github-cli-unavailable",
        "Could not identify the GitHub repository for this project.",
      );
    }
    const query = githubStacksQuery(repository, [number]);
    if (query === null) {
      return yield* workspaceError(
        "github-cli-unavailable",
        "Could not identify the GitHub repository for this project.",
      );
    }
    const stdout = yield* runGh(projectId, ["api", "graphql", "-f", `query=${query}`]);
    const parsed = parseGithubStacks(stdout);
    if (Option.isNone(parsed)) return yield* unreadableGhOutput();
    return parsed.value.get(number) ?? null;
  });

  const validateStackParent = Effect.fn("WorkspaceService.validateStackParent")(function* (
    projectId: ProjectId,
    root: string,
    number: number,
    options?: { readonly ignoreExistingBranch?: string },
  ) {
    yield* requireSupportedGhStack(root);
    const pr = yield* readStackParentPullRequest(projectId, number);
    const parent = pr.headRefName;
    const localStacks = yield* readLocalStacks(root, { fresh: true });
    const localParentStack = localStackOf(localStacks, parent);
    if (localParentStack !== null) {
      const topBranch = localParentStack.branches.at(-1);
      if (topBranch !== parent && topBranch !== options?.ignoreExistingBranch) {
        const parentIndex = localParentStack.branches.indexOf(parent);
        const aboveBranch = localParentStack.branches[parentIndex + 1] ?? topBranch;
        const labelFor = (branch: string) => {
          const matched = snapshot().find(
            (candidate) =>
              candidate.projectId === projectId &&
              isLive(candidate) &&
              candidate.branch === branch &&
              candidate.pullRequest !== null,
          );
          return matched?.pullRequest ? `#${matched.pullRequest.number}` : branch;
        };
        const aboveLabel = aboveBranch === undefined ? "another branch" : labelFor(aboveBranch);
        const topLabel = topBranch === undefined ? null : labelFor(topBranch);
        return yield* workspaceError(
          "invalid-state",
          topLabel !== null && topLabel !== aboveLabel
            ? `#${number} already has ${aboveLabel} stacked on it. Stack on ${topLabel} instead.`
            : `#${number} already has ${aboveLabel} stacked on it.`,
        );
      }
    }
    const githubStack = yield* queryFreshGithubStack(projectId, root, number);
    let trunk = localParentStack?.trunk ?? pr.baseRefName;
    let openLowerLayers: Array<string> = [];
    if (githubStack !== null) {
      if (localParentStack === null) trunk = githubStack.trunk;
      const parentIndex = githubStack.layers.findIndex(
        (layer) => layer.pullRequest?.number === number || layer.branch === parent,
      );
      if (parentIndex >= 0) {
        const openAbove = githubStack.layers
          .slice(parentIndex + 1)
          .filter(
            (layer) =>
              layer.pullRequest?.state === "open" && layer.branch !== options?.ignoreExistingBranch,
          );
        if (openAbove.length > 0) {
          const firstAbove = openAbove[0]!;
          const topAbove = openAbove.at(-1)!;
          const firstLabel =
            firstAbove.pullRequest !== null
              ? `#${firstAbove.pullRequest.number}`
              : firstAbove.branch;
          const topLabel =
            topAbove.pullRequest !== null ? `#${topAbove.pullRequest.number}` : topAbove.branch;
          return yield* workspaceError(
            "invalid-state",
            `#${number} already has ${firstLabel} stacked on it. Stack on ${topLabel}.`,
          );
        }
        if (localParentStack === null) {
          openLowerLayers = githubStack.layers
            .slice(0, parentIndex)
            .filter((layer) => layer.pullRequest?.state === "open")
            .map((layer) => layer.branch)
            .filter(
              (branch) =>
                branch !== trunk && branch !== parent && branch !== options?.ignoreExistingBranch,
            );
          const conflictingLower = openLowerLayers.find(
            (branch) => localStackOf(localStacks, branch) !== null,
          );
          if (conflictingLower !== undefined) {
            return yield* workspaceError(
              "invalid-state",
              `Lower layer ${conflictingLower} is already in a local stack. Track or sync the existing stack first before stacking on #${number}.`,
            );
          }
        }
      }
    }
    return { parent, trunk, openLowerLayers, localParentStack };
  });

  const ensureLocalBranchAligned = Effect.fn("WorkspaceService.ensureLocalBranchAligned")(
    function* (
      workspaceId: WorkspaceId,
      root: string,
      branchName: string,
      options: { readonly requireAlignedWithOrigin: boolean; readonly allowLocalOnly?: boolean },
    ) {
      appendLog(workspaceId, `Fetching origin/${branchName}…\n`);
      const fetched = yield* git
        .fetchRemote({ cwd: root, remoteName: "origin", refName: branchName })
        .pipe(Effect.option);
      const remoteRef = `refs/remotes/origin/${branchName}`;
      const localRef = `refs/heads/${branchName}`;
      const localExists = (yield* runGit(root, ["rev-parse", "--verify", "--quiet", localRef])).ok;
      const remoteExists = (yield* runGit(root, ["rev-parse", "--verify", "--quiet", remoteRef]))
        .ok;
      if (Option.isNone(fetched) || !remoteExists) {
        if (options.allowLocalOnly === true && localExists) return;
        return yield* workspaceError("git-failed", `Could not fetch origin/${branchName}.`);
      }
      if (!localExists) {
        const created = yield* runGit(root, ["branch", "--track", branchName, remoteRef]);
        if (!created.ok) {
          return yield* workspaceError(
            "git-failed",
            `Could not create local branch ${branchName} from origin/${branchName}.`,
          );
        }
        return;
      }
      const localIncludesRemote = (yield* runGit(root, [
        "merge-base",
        "--is-ancestor",
        remoteRef,
        localRef,
      ])).ok;
      if (localIncludesRemote) return;
      const strictlyBehind = (yield* runGit(root, [
        "merge-base",
        "--is-ancestor",
        localRef,
        remoteRef,
      ])).ok;
      const holder = yield* checkedOutAt(root, branchName);
      if (strictlyBehind && holder === null) {
        const fastForwarded = yield* runGit(root, ["branch", "-f", branchName, remoteRef]);
        if (!fastForwarded.ok) {
          return yield* workspaceError(
            "git-failed",
            `Could not fast-forward local branch ${branchName} to origin/${branchName}.`,
          );
        }
        return;
      }
      if (options.requireAlignedWithOrigin) {
        return yield* workspaceError(
          "invalid-state",
          strictlyBehind
            ? `Local branch ${branchName} is behind origin/${branchName} and checked out at ${holder}; pull or update it first.`
            : `Local branch ${branchName} has diverged from origin/${branchName}; reconcile it first.`,
        );
      }
    },
  );

  const resolveStackedBranchName = Effect.fn("WorkspaceService.resolveStackedBranchName")(
    function* (workspace: Workspace, root: string, promptHint: string | undefined) {
      if (workspace.branch !== null) return workspace.branch;
      let chosen: string | null = null;
      if (promptHint !== undefined && promptHint.trim().length > 0) {
        const generated = yield* generateWorkspaceBranchName({
          projectId: workspace.projectId,
          cwd: root,
          prompt: promptHint,
        }).pipe(
          Effect.provideService(TextGeneration.TextGeneration, textGeneration),
          Effect.provideService(ServerSettings.ServerSettingsService, settingsService),
          Effect.provideService(ProviderRegistry.ProviderRegistry, providerRegistry),
          Effect.timeoutOption(STACK_BRANCH_NAME_TIMEOUT),
          Effect.catchCause(() => Effect.succeed(Option.none<string | null>())),
        );
        const candidate = Option.getOrNull(generated);
        if (candidate !== null) {
          const validRef = (yield* runGit(root, ["check-ref-format", "--branch", candidate])).ok;
          const existing = yield* listBranchNames(root);
          if (validRef && !hasBranchCollision(existing, candidate)) {
            chosen = candidate;
          }
        }
      }
      const branch = chosen ?? (yield* branchForProject(workspace.projectId, workspace.name));
      yield* update(workspace.id, (record) => ({
        ...record,
        workspace: {
          ...record.workspace,
          branch,
          linkedIssueBranch:
            record.workspace.linkedIssueNumber === null
              ? null
              : (record.workspace.linkedIssueBranch ?? branch),
        },
      }));
      return branch;
    },
  );

  const provisionStack = Effect.fn("WorkspaceService.provisionStack")(function* (
    workspace: Workspace,
    root: string,
    number: number,
    promptHint: string | undefined,
  ) {
    const workspaceId = workspace.id;
    const branch = yield* resolveStackedBranchName(workspace, root, promptHint);
    const initialStacks = yield* readLocalStacks(root, { fresh: true });
    if (localStackOf(initialStacks, branch) !== null) {
      const parent =
        workspace.baseRef ??
        (yield* readStackParentPullRequest(workspace.projectId, number)).headRefName;
      if (!(yield* exists(workspace.worktreePath))) {
        appendLog(workspaceId, `Creating worktree ${workspace.worktreePath} on ${branch}…\n`);
        yield* git
          .createWorktree({ cwd: root, refName: branch, path: workspace.worktreePath })
          .pipe(Effect.mapError(gitFailure("Could not create the worktree")));
      }
      yield* writeBranchMergeBase(workspace.worktreePath, branch, parent);
      return { baseRef: parent, branch };
    }

    const { parent, trunk, openLowerLayers, localParentStack } = yield* validateStackParent(
      workspace.projectId,
      root,
      number,
      { ignoreExistingBranch: branch },
    );

    yield* ensureLocalBranchAligned(workspaceId, root, parent, {
      requireAlignedWithOrigin: true,
    });
    if (localParentStack === null) {
      yield* ensureLocalBranchAligned(workspaceId, root, trunk, {
        requireAlignedWithOrigin: false,
        allowLocalOnly: true,
      });
      for (const lower of openLowerLayers) {
        yield* ensureLocalBranchAligned(workspaceId, root, lower, {
          requireAlignedWithOrigin: false,
        });
      }
    }

    const freshStacks = yield* readLocalStacks(root, { fresh: true });
    const currentLocalParentStack = localStackOf(freshStacks, parent);
    const parentWorktree = yield* checkedOutAt(root, parent);
    const parentInOtherWorktree =
      parentWorktree !== null && !samePath(parentWorktree, workspace.worktreePath);

    if (currentLocalParentStack === null) {
      // 3a: parent is not in a local stack yet (standalone PR or GitHub-only stack).
      if (!(yield* exists(workspace.worktreePath))) {
        const branchExists = (yield* runGit(root, [
          "rev-parse",
          "--verify",
          "--quiet",
          `refs/heads/${branch}`,
        ])).ok;
        appendLog(workspaceId, `Creating worktree ${workspace.worktreePath} on ${branch}…\n`);
        yield* git
          .createWorktree({
            cwd: root,
            refName: branchExists ? branch : parent,
            ...(branchExists ? {} : { newRefName: branch, baseRefName: parent }),
            path: workspace.worktreePath,
          })
          .pipe(Effect.mapError(gitFailure("Could not create the worktree")));
      }
      yield* writeBranchMergeBase(workspace.worktreePath, branch, parent);
      const afterStacks = yield* readLocalStacks(root, { fresh: true });
      if (localStackOf(afterStacks, branch) === null) {
        appendLog(workspaceId, `Initializing gh stack on ${parent}…\n`);
        const init = yield* runGhStack(
          workspace.worktreePath,
          ["init", "--base", trunk, ...openLowerLayers, parent, branch],
          "1 minute",
        );
        if (init.code !== 0) {
          return yield* workspaceError(
            "git-failed",
            init.stderr.trim().split("\n").at(-1) || "gh stack init failed.",
          );
        }
      }
    } else if (parentInOtherWorktree) {
      // 3b: parent is in a local stack and checked out in another worktree W.
      const parentWorkspace = snapshot().find(
        (candidate) =>
          candidate.id !== workspaceId &&
          isLive(candidate) &&
          samePath(candidate.worktreePath, parentWorktree),
      );
      const registerInParentWorktree = Effect.gen(function* () {
        if (yield* gitOperationInProgress(parentWorktree)) {
          return yield* workspaceError(
            "invalid-state",
            `Finish the git operation in progress on ${parent} first.`,
          );
        }
        const headRef = yield* runGit(parentWorktree, ["symbolic-ref", "--quiet", "HEAD"]);
        if (!headRef.ok || headRef.stdout !== `refs/heads/${parent}`) {
          return yield* workspaceError(
            "invalid-state",
            `${parent} is no longer checked out at ${parentWorktree}.`,
          );
        }
        const parentShaResult = yield* runGit(parentWorktree, [
          "rev-parse",
          "--verify",
          "--quiet",
          `refs/heads/${parent}`,
        ]);
        if (!parentShaResult.ok || parentShaResult.stdout === "") {
          return yield* workspaceError("git-failed", `Could not read ${parent}.`);
        }
        const parentSha = parentShaResult.stdout;
        if (!(yield* exists(workspace.worktreePath))) {
          const branchExists = (yield* runGit(root, [
            "rev-parse",
            "--verify",
            "--quiet",
            `refs/heads/${branch}`,
          ])).ok;
          appendLog(workspaceId, `Creating worktree ${workspace.worktreePath} on ${branch}…\n`);
          yield* git
            .createWorktree({
              cwd: root,
              refName: branchExists ? branch : parentSha,
              ...(branchExists ? {} : { newRefName: branch, baseRefName: parent }),
              path: workspace.worktreePath,
            })
            .pipe(Effect.mapError(gitFailure("Could not create the worktree")));
        }
        yield* writeBranchMergeBase(workspace.worktreePath, branch, parent);
        const afterHeadRef = yield* runGit(parentWorktree, ["symbolic-ref", "--quiet", "HEAD"]);
        const afterHeadSha = yield* runGit(parentWorktree, [
          "rev-parse",
          "--verify",
          "--quiet",
          "HEAD",
        ]);
        if (
          !afterHeadRef.ok ||
          afterHeadRef.stdout !== `refs/heads/${parent}` ||
          !afterHeadSha.ok ||
          afterHeadSha.stdout !== parentSha
        ) {
          return yield* workspaceError(
            "invalid-state",
            `${parent} changed while creating the stacked workspace; retry to finish stacking.`,
          );
        }
        const afterStacks = yield* readLocalStacks(root, { fresh: true });
        if (localStackOf(afterStacks, branch) === null) {
          appendLog(workspaceId, `Adding ${branch} to gh stack on ${parent}…\n`);
          const added = yield* runGhStack(parentWorktree, ["add", branch], "1 minute");
          if (added.code !== 0) {
            return yield* workspaceError(
              "git-failed",
              added.stderr.trim().split("\n").at(-1) || "gh stack add failed.",
            );
          }
        }
      });
      if (parentWorkspace !== undefined) {
        yield* locked(parentWorkspace.id, registerInParentWorktree);
      } else {
        yield* registerInParentWorktree;
      }
    } else {
      // 3c: parent is in a local stack and not checked out in another worktree.
      const removeIfStillOnParent = Effect.gen(function* () {
        const head = yield* runGit(workspace.worktreePath, [
          "symbolic-ref",
          "--quiet",
          "--short",
          "HEAD",
        ]);
        if (!head.ok || head.stdout !== branch) {
          // Direct git call: `git.removeWorktree` rejects live `creating` workspaces via ownership guard.
          yield* runGit(root, ["worktree", "remove", "--force", "--", workspace.worktreePath]);
        }
      });
      if (!(yield* exists(workspace.worktreePath))) {
        appendLog(workspaceId, `Creating worktree ${workspace.worktreePath} on ${parent}…\n`);
        yield* git
          .createWorktree({ cwd: root, refName: parent, path: workspace.worktreePath })
          .pipe(Effect.mapError(gitFailure("Could not create the worktree")));
        appendLog(workspaceId, `Adding ${branch} to gh stack on ${parent}…\n`);
        const added = yield* runGhStack(workspace.worktreePath, ["add", branch], "1 minute");
        if (added.code !== 0) {
          yield* removeIfStillOnParent;
          return yield* workspaceError(
            "git-failed",
            added.stderr.trim().split("\n").at(-1) || "gh stack add failed.",
          );
        }
        const head = yield* runGit(workspace.worktreePath, [
          "symbolic-ref",
          "--quiet",
          "--short",
          "HEAD",
        ]);
        if (!head.ok || head.stdout !== branch) {
          const switched = yield* runGit(workspace.worktreePath, ["checkout", branch]);
          if (!switched.ok) {
            yield* removeIfStillOnParent;
            return yield* workspaceError("git-failed", `Could not switch to ${branch}.`);
          }
        }
      } else {
        const head = yield* runGit(workspace.worktreePath, [
          "symbolic-ref",
          "--quiet",
          "--short",
          "HEAD",
        ]);
        if (head.ok && head.stdout === parent) {
          const afterStacks = yield* readLocalStacks(root, { fresh: true });
          if (localStackOf(afterStacks, branch) === null) {
            appendLog(workspaceId, `Adding ${branch} to gh stack on ${parent}…\n`);
            const added = yield* runGhStack(workspace.worktreePath, ["add", branch], "1 minute");
            if (added.code !== 0) {
              yield* removeIfStillOnParent;
              return yield* workspaceError(
                "git-failed",
                added.stderr.trim().split("\n").at(-1) || "gh stack add failed.",
              );
            }
          }
          const afterHead = yield* runGit(workspace.worktreePath, [
            "symbolic-ref",
            "--quiet",
            "--short",
            "HEAD",
          ]);
          if (!afterHead.ok || afterHead.stdout !== branch) {
            const switched = yield* runGit(workspace.worktreePath, ["checkout", branch]);
            if (!switched.ok) {
              yield* removeIfStillOnParent;
              return yield* workspaceError("git-failed", `Could not switch to ${branch}.`);
            }
          }
        } else if (head.ok && head.stdout === branch) {
          const afterStacks = yield* readLocalStacks(root, { fresh: true });
          if (localStackOf(afterStacks, branch) === null) {
            const status = yield* runGit(workspace.worktreePath, ["status", "--porcelain"]);
            if (!status.ok || status.stdout !== "") {
              return yield* workspaceError(
                "uncommitted-changes",
                "Commit or stash uncommitted changes before retrying stack registration.",
              );
            }
            const toParent = yield* runGit(workspace.worktreePath, ["checkout", parent]);
            if (!toParent.ok) {
              return yield* workspaceError(
                "git-failed",
                `Could not switch to ${parent} to register stack.`,
              );
            }
            appendLog(workspaceId, `Adding ${branch} to gh stack on ${parent}…\n`);
            const added = yield* runGhStack(workspace.worktreePath, ["add", branch], "1 minute");
            const backToBranch = yield* runGit(workspace.worktreePath, ["checkout", branch]);
            if (added.code !== 0) {
              if (!backToBranch.ok) yield* removeIfStillOnParent;
              return yield* workspaceError(
                "git-failed",
                added.stderr.trim().split("\n").at(-1) || "gh stack add failed.",
              );
            }
            if (!backToBranch.ok) {
              yield* removeIfStillOnParent;
              return yield* workspaceError("git-failed", `Could not switch back to ${branch}.`);
            }
          }
        }
      }
      yield* writeBranchMergeBase(workspace.worktreePath, branch, parent);
    }

    return { baseRef: parent, branch };
  });

  const provision = Effect.fn("WorkspaceService.provision")(function* (
    workspaceId: WorkspaceId,
    options?: { readonly promptHint?: string },
  ) {
    const { workspace } = yield* get(workspaceId);
    const project = yield* loadProject(workspace.projectId);
    const root = project.workspaceRoot;
    if (workspace.checkout.type === "stack") {
      const { baseRef, branch } = yield* provisionStack(
        workspace,
        root,
        workspace.checkout.number,
        options?.promptHint,
      );
      yield* update(workspaceId, (record) => ({
        ...record,
        workspace: {
          ...record.workspace,
          baseRef,
          targetRef: baseRef,
          branch,
          linkedIssueBranch:
            record.workspace.linkedIssueNumber === null
              ? null
              : (record.workspace.linkedIssueBranch ?? branch),
        },
      }));
      const firstChat = workspace.setupTerminal?.threadId;
      if (firstChat !== undefined) {
        yield* threads
          .dispatch({
            type: "thread.metadata.update",
            commandId: CommandId.make(`fork-workspace-branch:${workspaceId}`),
            threadId: firstChat,
            branch,
          })
          .pipe(Effect.ignore);
      }
    } else if (!(yield* exists(workspace.worktreePath))) {
      const configuredTarget = normalizeWorkspaceBaseRef(
        projectScripts.get(workspace.projectId)?.targetBranch ?? "",
      );
      const explicitBaseRef = workspace.baseRef;
      let baseRef = explicitBaseRef ?? (configuredTarget || (yield* resolveDefaultBranch(root)));
      const checkout = workspace.checkout;
      let branch = workspace.branch;
      if (checkout.type === "branch" && branch !== null) {
        yield* checkoutExistingBranch(workspaceId, root, branch, workspace.worktreePath);
      } else if (checkout.type === "pullRequest") {
        // Detached first, so upstream's single-checkout PR flow can run inside it.
        // A commit, not a branch name: the branch may be checked out in the main folder.
        const startRef =
          explicitBaseRef === null
            ? "HEAD"
            : ((yield* resolveStartRef(workspaceId, root, explicitBaseRef, true)) ?? "HEAD");
        const startCommit = yield* resolveCommit(root, startRef);
        appendLog(workspaceId, `Creating worktree ${workspace.worktreePath}…\n`);
        yield* git
          .createWorktree({
            cwd: root,
            refName: startCommit.ok ? startCommit.stdout : startRef,
            path: workspace.worktreePath,
          })
          .pipe(Effect.mapError(gitFailure("Could not create the worktree")));
        appendLog(workspaceId, `Checking out pull request #${checkout.number}…\n`);
        const prepared = yield* git
          .preparePullRequestThread({
            cwd: workspace.worktreePath,
            reference: String(checkout.number),
            mode: "local",
          })
          .pipe(Effect.mapError(gitFailure("Could not check out the pull request")));
        branch = prepared.branch;
        if (explicitBaseRef === null) baseRef = prepared.pullRequest.baseBranch;
      } else {
        branch = branch ?? workspace.name;
        const branchExists = (yield* listBranchNames(root)).has(branch);
        const startRef = branchExists
          ? branch
          : yield* resolveStartRef(
              workspaceId,
              root,
              baseRef,
              checkout.type === "new" ? checkout.startFromOrigin : true,
            );
        if (startRef === null) {
          return yield* workspaceError(
            "git-failed",
            explicitBaseRef === null && configuredTarget.length > 0
              ? `Default target branch "${baseRef}" was not found locally or on origin. Update it in Settings → Projects → Workspaces.`
              : `Target branch "${baseRef}" was not found locally or on origin.`,
          );
        }
        appendLog(workspaceId, `Creating worktree ${workspace.worktreePath} on ${branch}…\n`);
        yield* git
          .createWorktree({
            cwd: root,
            refName: startRef,
            ...(branchExists ? {} : { newRefName: branch, baseRefName: baseRef }),
            path: workspace.worktreePath,
          })
          .pipe(Effect.mapError(gitFailure("Could not create the worktree")));
      }
      yield* update(workspaceId, (record) => ({
        ...record,
        workspace: {
          ...record.workspace,
          baseRef,
          targetRef: record.workspace.targetRef ?? baseRef,
          branch,
          linkedIssueBranch:
            record.workspace.linkedIssueNumber === null
              ? null
              : (record.workspace.linkedIssueBranch ?? branch),
        },
      }));
      // A pull request's branch is known only now; the first chat started without one.
      const firstChat = workspace.setupTerminal?.threadId;
      if (checkout.type === "pullRequest" && branch !== null && firstChat !== undefined) {
        yield* threads
          .dispatch({
            type: "thread.metadata.update",
            commandId: CommandId.make(`fork-workspace-branch:${workspaceId}`),
            threadId: firstChat,
            branch,
          })
          .pipe(Effect.ignore);
      }
    }
    yield* recordRealPath(workspace);
    yield* setStatus(workspaceId, "ready", { pendingOperation: null, error: null });
    if (workspace.checkout.type === "stack") {
      stackFiles.clear();
      stackViews.clear();
      const readyInProject = snapshot().filter(
        (candidate) => candidate.projectId === workspace.projectId && candidate.status === "ready",
      );
      yield* refreshProjectStacks(workspace.projectId, readyInProject).pipe(
        Effect.catchCause((cause) => Effect.logWarning("workspace stacks not read", { cause })),
      );
    }
    const setupOk = yield* runScript(workspaceId, "setup");
    // Chats' first turns wait on this (`forkWorkspaceSetupSettled`), so they run after setup.
    yield* update(workspaceId, (record) => ({
      ...record,
      workspace: {
        ...record.workspace,
        setupPending: false,
        ...(setupOk ? {} : { error: "The setup script failed. Chats still work." }),
      },
    }));
  });

  /** The folder that has `branch` checked out, if any; git refuses a second checkout. */
  const checkedOutAt = (root: string, branch: string) =>
    runGit(root, ["worktree", "list", "--porcelain"]).pipe(
      Effect.map((result) => {
        let current: string | null = null;
        for (const line of result.ok ? result.stdout.split("\n") : []) {
          if (line.startsWith("worktree ")) current = line.slice("worktree ".length);
          if (line === `branch refs/heads/${branch}`) return current;
        }
        return null;
      }),
    );

  /** The local branch a pull request checks out on; null when gh cannot say. */
  const pullRequestBranch = Effect.fn("WorkspaceService.pullRequestBranch")(function* (
    projectId: ProjectId,
    root: string,
    number: number,
  ) {
    const output = yield* runGh(projectId, [
      "pr",
      "view",
      String(number),
      "--json",
      "headRefName,isCrossRepository",
    ]).pipe(Effect.option);
    const head = Option.flatMap(output, decodeGhPullRequestHead);
    if (Option.isNone(head)) return null;
    const { headRefName, isCrossRepository } = head.value;
    // A fork's default branch checks out under its owner's name, so it cannot collide.
    if (isCrossRepository && headRefName === (yield* resolveDefaultBranch(root))) return null;
    return headRefName;
  });

  /** The composer's prompt, held in the preparing run until setup finishes, no client needed. */
  const startFirstChat = Effect.fn("WorkspaceService.startFirstChat")(function* (
    workspace: Workspace,
    threadId: ThreadId,
    message: WorkspaceFirstMessage,
  ) {
    yield* threadLaunch.launch({
      commandId: CommandId.make(`fork-workspace-first-chat:${workspace.id}`),
      threadId,
      projectId: workspace.projectId,
      title: message.title,
      generateTitle: true,
      modelSelection: message.modelSelection,
      runtimeMode: message.runtimeMode,
      interactionMode: "default",
      workspaceStrategy: {
        type: "existing_worktree",
        worktreePath: workspace.worktreePath,
        ...(workspace.branch === null ? {} : { branch: workspace.branch }),
      },
      initialMessage: {
        text: message.text,
        attachments: [],
        ...(message.context === undefined ? {} : { context: message.context }),
      },
      createdBy: "user",
      creationSource: "web",
    });
  });

  const create: WorkspaceService["Service"]["create"] = ({
    projectId,
    setupThreadId,
    baseRef,
    checkout,
    firstMessage,
    linkedIssueNumber,
  }) =>
    createLock.withPermits(1)(
      Effect.gen(function* () {
        const project = yield* loadProject(projectId);
        const stackParentInfo =
          checkout?.type === "stack"
            ? yield* validateStackParent(projectId, project.workspaceRoot, checkout.number)
            : null;
        const branchToCheckOut =
          checkout?.type === "branch"
            ? checkout.branch
            : checkout?.type === "pullRequest"
              ? yield* pullRequestBranch(projectId, project.workspaceRoot, checkout.number)
              : null;
        if (branchToCheckOut !== null) {
          const holder = yield* checkedOutAt(project.workspaceRoot, branchToCheckOut);
          if (holder !== null) {
            return yield* workspaceError(
              "invalid-state",
              `${branchToCheckOut} is already checked out at ${holder}.`,
            );
          }
        }
        const settings = yield* settingsService.getSettings.pipe(Effect.orElseSucceed(() => null));
        // The folder keeps the bare city; the branch follows the user's naming prefix.
        const branchFor = (city: string) =>
          settings === null
            ? city
            : formatGeneratedBranchName(city, {
                mode: "static",
                prefix: resolveProjectSettings(settings, projectId).settings.branchNamePrefix,
                instructions: "",
              });
        const parent = yield* worktreeParent(project.workspaceRoot);
        const branches = yield* listBranchNames(project.workspaceRoot);
        const folders = new Set(
          yield* fileSystem.readDirectory(parent).pipe(Effect.orElseSucceed(() => [])),
        );
        const usedNames = new Set(
          snapshot()
            .filter(
              (workspace) =>
                workspace.projectId === projectId ||
                samePath(path.dirname(workspace.worktreePath), parent),
            )
            .map((workspace) => workspace.name),
        );
        const name = pickCityName(
          (candidate) =>
            usedNames.has(candidate) ||
            branches.has(branchFor(candidate)) ||
            branches.has(`origin/${branchFor(candidate)}`) ||
            folders.has(candidate),
        );
        const normalizedBaseRef =
          baseRef === undefined ? null : normalizeWorkspaceBaseRef(baseRef) || null;
        const resolvedBaseRef = stackParentInfo?.parent ?? normalizedBaseRef;
        const workspace: Workspace = {
          id: WorkspaceId.make(yield* newId),
          projectId,
          name,
          worktreePath: path.join(parent, name),
          branch:
            checkout?.type === "branch"
              ? checkout.branch
              : checkout?.type === "pullRequest" || checkout?.type === "stack"
                ? null
                : branchFor(name),
          detachedHead: null,
          baseRef: resolvedBaseRef,
          targetRef: resolvedBaseRef,
          status: "creating",
          pendingOperation: "create",
          error: null,
          lastScript: null,
          setupTerminal:
            setupThreadId === undefined
              ? null
              : { threadId: setupThreadId, terminalId: WORKSPACE_SETUP_TERMINAL_ID },
          runningScripts: [],
          setupPending: true,
          checkout:
            checkout === undefined
              ? { type: "new", startFromOrigin: true }
              : checkout.type === "branch"
                ? { type: "branch" }
                : checkout,
          createdAt: yield* nowIso,
          archivedAt: null,
          lastTurnAt: null,
          behindBy: null,
          behindRemoteBy: null,
          mergeAgentThreadId: null,
          linkedIssueNumber: linkedIssueNumber ?? null,
          linkedIssueBranch: null,
          issueReturnedAt: null,
          linkedPullRequestNumber: null,
          pullRequest: null,
          closingIssueNumbers: [],
          addedClosingReference: null,
          stack: null,
          diverged: false,
          syncing: null,
        };
        yield* put({ workspace, archivedThreadIds: [], log: "" });
        if (linkedIssueNumber !== undefined && Option.isSome(inbox)) {
          yield* inbox.value
            .startIssue({ projectId, number: linkedIssueNumber })
            .pipe(Effect.forkIn(backgroundScope));
        }
        yield* fork(
          workspace.id,
          "Creating the workspace",
          provision(
            workspace.id,
            firstMessage === undefined ? undefined : { promptHint: firstMessage.text },
          ),
        );
        if (firstMessage !== undefined && setupThreadId !== undefined) {
          // The workspace exists either way; without the chat, the client keeps the prompt.
          yield* startFirstChat(workspace, setupThreadId, firstMessage).pipe(
            Effect.catchCause((cause) =>
              Effect.logWarning("workspace first chat not started", {
                workspaceId: workspace.id,
                cause,
              }),
            ),
          );
        }
        return workspace;
      }),
    );

  const waitForThreadCleanup = Effect.fn("WorkspaceService.waitForThreadCleanup")(function* (
    threadIds: ReadonlyArray<ThreadId>,
  ) {
    if (threadIds.length === 0) return;
    const pending = sql<{ thread_id: string }>`
        SELECT thread_id FROM orchestration_v2_effect_outbox
        WHERE thread_id IN ${sql.in(threadIds)} AND status IN ('pending', 'running')
        LIMIT 1
      `.pipe(Effect.map((rows) => rows.length > 0));
    // The archive dispatch only queues session detach and terminal cleanup;
    // the folder must outlive them.
    yield* pending.pipe(
      Effect.repeat({ while: (busy) => busy, schedule: Schedule.spaced("250 millis") }),
      Effect.timeoutOrElse({
        duration: OUTBOX_DRAIN_TIMEOUT,
        orElse: () =>
          Effect.fail(
            workspaceError("invalid-state", "The workspace's chats are still shutting down."),
          ),
      }),
      Effect.mapError((cause) =>
        isWorkspaceError(cause) ? cause : workspaceError("persistence-failed", describe(cause)),
      ),
    );
  });

  /**
   * Git unregisters a worktree even when it fails to delete every file, so a removal that
   * a running watcher interrupted leaves a folder whose `.git` names an admin directory of
   * this repository that is gone. Git then refuses to touch it again.
   */
  const isForgottenWorktree = Effect.fn("WorkspaceService.isForgottenWorktree")(function* (
    repoRoot: string,
    worktreePath: string,
  ) {
    const gitFile = yield* fileSystem
      .readFileString(path.join(worktreePath, ".git"))
      .pipe(Effect.orElseSucceed(() => ""));
    const gitDir = /^gitdir: (.+)$/m.exec(gitFile)?.[1]?.trim();
    if (gitDir === undefined) return false;
    const adminDir = path.resolve(worktreePath, gitDir);
    if (yield* exists(adminDir)) return false;
    const commonDir = yield* runGit(repoRoot, [
      "rev-parse",
      "--path-format=absolute",
      "--git-common-dir",
    ]);
    if (!commonDir.ok) return false;
    const realPath = (target: string) =>
      fileSystem.realPath(target).pipe(Effect.orElseSucceed(() => target));
    return (
      (yield* realPath(path.dirname(adminDir))) ===
      (yield* realPath(path.join(commonDir.stdout, "worktrees")))
    );
  });

  const removeForgottenWorktree = Effect.fn("WorkspaceService.removeForgottenWorktree")(function* (
    workspaceId: WorkspaceId,
    repoRoot: string,
    workspace: Workspace,
  ) {
    appendLog(
      workspaceId,
      "Git no longer tracks this worktree, so its leftover folder is deleted directly.\n",
    );
    yield* fileSystem.remove(workspace.worktreePath, { recursive: true });
    yield* runGit(repoRoot, ["worktree", "prune"]);
  });

  const teardown = Effect.fn("WorkspaceService.teardown")(function* (
    workspaceId: WorkspaceId,
    ignoreScriptFailure: boolean,
  ) {
    const scriptOk = yield* runScript(workspaceId, "archive");
    if (!scriptOk && !ignoreScriptFailure) {
      yield* setStatus(workspaceId, "ready", {
        pendingOperation: null,
        error: "The archive script failed. Fix it, or archive anyway.",
      });
      return;
    }
    const { workspace } = yield* get(workspaceId);
    const members = (yield* memberThreads(workspace)).filter(
      (thread) => thread.archivedAt === undefined || thread.archivedAt === null,
    );
    const archivedIds: Array<ThreadId> = [];
    for (const thread of members) {
      yield* threads
        .dispatch({
          type: "thread.archive",
          commandId: CommandId.make(`fork-workspace-archive:${yield* newId}`),
          threadId: thread.id,
        })
        .pipe(
          Effect.mapError(() =>
            workspaceError("invalid-state", `Could not archive "${thread.title}".`),
          ),
        );
      archivedIds.push(thread.id);
      yield* terminals.close({ threadId: thread.id }).pipe(Effect.ignore);
    }
    yield* update(workspaceId, (record) => ({
      ...record,
      archivedThreadIds: [...new Set([...record.archivedThreadIds, ...archivedIds])],
    }));
    yield* waitForThreadCleanup(archivedIds);
    if ((yield* memberThreads(workspace)).some(isBusy)) {
      return yield* workspaceError("agents-running", "An agent started while archiving.");
    }
    const project = yield* loadProject(workspace.projectId);
    // Asked while the folder is still there, because gh finds the pull request from it.
    const abandoned = yield* leavesIssueBehind(workspace);
    if (yield* exists(workspace.worktreePath)) {
      appendLog(workspaceId, `Removing ${workspace.worktreePath}…\n`);
      yield* withWorkspaceLease(
        workspace.worktreePath,
        git
          .removeWorktree({
            cwd: project.workspaceRoot,
            path: workspace.worktreePath,
            force: true,
          })
          .pipe(
            Effect.catch((error) =>
              Effect.gen(function* () {
                if (!(yield* isForgottenWorktree(project.workspaceRoot, workspace.worktreePath))) {
                  return yield* error;
                }
                yield* removeForgottenWorktree(workspaceId, project.workspaceRoot, workspace);
              }),
            ),
          ),
      ).pipe(Effect.mapError(gitFailure("Could not remove the worktree")));
    }
    yield* terminals.close({ threadId: workspaceTerminalThread(workspaceId) }).pipe(Effect.ignore);
    appendLog(workspaceId, "Archived. The branch was kept.\n");
    yield* setStatus(workspaceId, "archived", {
      pendingOperation: null,
      error: null,
      archivedAt: yield* nowIso,
    });
    if (abandoned && (yield* returnIssueOf(workspace)) === "moved") {
      yield* setStatus(workspaceId, "archived", { issueReturnedAt: yield* nowIso });
    }
  });

  const archive: WorkspaceService["Service"]["archive"] = (input) =>
    locked(
      input.workspaceId,
      Effect.gen(function* () {
        const { workspace } = yield* get(input.workspaceId);
        if (workspace.status === "archived" || workspace.status === "archiving") {
          return yield* workspaceError("invalid-state", "This workspace is already archived.");
        }
        if (workspace.status === "creating") {
          return yield* workspaceError(
            "invalid-state",
            "Wait for the workspace to finish creating.",
          );
        }
        if ((yield* memberThreads(workspace)).some(isBusy)) {
          return yield* workspaceError(
            "agents-running",
            "Stop the agents in this workspace first.",
          );
        }
        const folderExists = yield* exists(workspace.worktreePath);
        if (folderExists && input.discardChanges !== true) {
          const changed = yield* changedFiles(workspace.worktreePath);
          if (changed.length > 0) {
            return yield* new WorkspaceError({
              reason: "uncommitted-changes",
              message: `${changed.length} uncommitted file${changed.length === 1 ? "" : "s"} would be lost.`,
              changedFiles: changed.slice(0, 50),
            });
          }
        }
        const head = folderExists ? yield* readHead(workspace.worktreePath) : null;
        return yield* setStatus(input.workspaceId, "archiving", {
          pendingOperation: "archive",
          error: null,
          ...head,
        });
      }),
    ).pipe(
      Effect.tap(() =>
        fork(
          input.workspaceId,
          "Archiving the workspace",
          teardown(input.workspaceId, input.ignoreScriptFailure === true),
        ),
      ),
    );

  const restore = Effect.fn("WorkspaceService.restore")(function* (workspaceId: WorkspaceId) {
    const { workspace, archivedThreadIds } = yield* get(workspaceId);
    const project = yield* loadProject(workspace.projectId);
    // Upstream may have recreated the folder when a chat was resumed directly.
    if (!(yield* exists(workspace.worktreePath))) {
      const ref = workspace.branch ?? workspace.detachedHead ?? workspace.name;
      appendLog(workspaceId, `Restoring ${workspace.worktreePath} from ${ref}…\n`);
      yield* git
        .createWorktree({
          cwd: project.workspaceRoot,
          refName: ref,
          path: workspace.worktreePath,
        })
        .pipe(Effect.mapError(gitFailure("Could not restore the worktree")));
    }
    const stillArchived: Array<ThreadId> = [];
    for (const threadId of archivedThreadIds) {
      const commandId = CommandId.make(`fork-workspace-unarchive:${yield* newId}`);
      yield* threads
        .dispatch({ type: "thread.unarchive", commandId, threadId })
        .pipe(Effect.catch(() => Effect.sync(() => stillArchived.push(threadId))));
    }
    yield* recordRealPath(workspace);
    // Unreopened chats stay listed so Restore on a later retry still finds them.
    yield* update(workspaceId, (record) => ({
      ...record,
      archivedThreadIds: stillArchived,
      workspace: {
        ...record.workspace,
        setupTerminal:
          archivedThreadIds[0] === undefined
            ? record.workspace.setupTerminal
            : { threadId: archivedThreadIds[0], terminalId: WORKSPACE_SETUP_TERMINAL_ID },
        status: "ready",
        pendingOperation: null,
        error:
          stillArchived.length === 0
            ? null
            : `${stillArchived.length} chat${stillArchived.length === 1 ? "" : "s"} could not be reopened.`,
        archivedAt: null,
        issueReturnedAt: null,
      },
    }));
    if (workspace.linkedIssueNumber !== null && Option.isSome(inbox)) {
      yield* inbox.value
        .startIssue({ projectId: workspace.projectId, number: workspace.linkedIssueNumber })
        .pipe(Effect.forkIn(backgroundScope));
    }
    const setupOk = yield* runScript(workspaceId, "setup");
    if (!setupOk) {
      yield* update(workspaceId, (record) => ({
        ...record,
        workspace: { ...record.workspace, error: "The setup script failed. Chats still work." },
      }));
    }
  });

  const unarchive: WorkspaceService["Service"]["unarchive"] = (workspaceId) =>
    locked(
      workspaceId,
      Effect.gen(function* () {
        const { workspace } = yield* get(workspaceId);
        if (workspace.status !== "archived" && workspace.pendingOperation !== "unarchive") {
          return yield* workspaceError("invalid-state", "This workspace is not archived.");
        }
        return yield* setStatus(workspaceId, "creating", {
          pendingOperation: "unarchive",
          error: null,
        });
      }),
    ).pipe(Effect.tap(() => fork(workspaceId, "Restoring the workspace", restore(workspaceId))));

  const retry: WorkspaceService["Service"]["retry"] = Effect.fn("WorkspaceService.retry")(
    function* (workspaceId: WorkspaceId) {
      const { workspace } = yield* get(workspaceId);
      switch (workspace.pendingOperation) {
        case "create": {
          const updated = yield* locked(
            workspaceId,
            setStatus(workspaceId, "creating", { error: null }),
          );
          yield* fork(workspaceId, "Creating the workspace", provision(workspaceId));
          return updated;
        }
        case "archive":
          return yield* archive({ workspaceId });
        case "unarchive":
          return yield* unarchive(workspaceId);
        case null:
          return yield* workspaceError("invalid-state", "Nothing to retry.");
      }
    },
  );

  const stream: WorkspaceService["Service"]["stream"] = Stream.callback<WorkspaceStateEvent>(
    (mailbox) =>
      Effect.gen(function* () {
        const subscription = yield* PubSub.subscribe(changes);
        Queue.offerUnsafe(mailbox, state());
        yield* Stream.fromSubscription(subscription).pipe(
          Stream.runForEach((workspaces) =>
            Effect.sync(() => Queue.offerUnsafe(mailbox, workspaces)),
          ),
          Effect.forkScoped,
        );
      }),
    { bufferSize: 1, strategy: "sliding" },
  );

  const runGh = Effect.fn("WorkspaceService.runGh")(function* (
    projectId: ProjectId,
    args: ReadonlyArray<string>,
  ) {
    const project = yield* loadProject(projectId);
    const output = yield* processRunner
      .run({ command: "gh", args, cwd: project.workspaceRoot, timeout: "20 seconds" })
      .pipe(
        Effect.mapError(() =>
          workspaceError(
            "github-cli-unavailable",
            "This needs the GitHub CLI. Install gh, then run `gh auth login`.",
          ),
        ),
      );
    if (output.code !== 0) {
      const reason = output.stderr.trim().split("\n")[0] ?? "";
      return yield* workspaceError(
        "github-cli-unavailable",
        reason.length > 0 ? reason : "The GitHub CLI failed.",
      );
    }
    return output.stdout;
  });

  const unreadableGhOutput = () =>
    workspaceError(
      "github-cli-unavailable",
      "The GitHub CLI returned output T3 Code could not read.",
    );

  const listIssues: WorkspaceService["Service"]["listIssues"] = Effect.fn(
    "WorkspaceService.listIssues",
  )(function* ({ projectId, query }) {
    const stdout = yield* runGh(projectId, [
      "issue",
      "list",
      "--state",
      "open",
      "--limit",
      String(GH_LIST_LIMIT),
      "--json",
      "number,title,url",
      ...(query === undefined ? [] : ["--search", query]),
    ]);
    return yield* decodeIssues(stdout).pipe(Effect.mapError(unreadableGhOutput));
  });

  const listPullRequests: WorkspaceService["Service"]["listPullRequests"] = Effect.fn(
    "WorkspaceService.listPullRequests",
  )(function* ({ projectId, query }) {
    const stdout = yield* runGh(projectId, [
      "pr",
      "list",
      "--state",
      "open",
      "--limit",
      String(GH_LIST_LIMIT),
      "--json",
      "number,title,url,headRefName,baseRefName,isDraft",
      ...(query === undefined ? [] : ["--search", query]),
    ]);
    const pullRequests = yield* decodeGhPullRequests(stdout).pipe(
      Effect.mapError(unreadableGhOutput),
    );
    return pullRequests.map(({ headRefName, baseRefName, ...rest }) => ({
      ...rest,
      headBranch: headRefName,
      baseBranch: baseRefName,
    }));
  });

  const readIssue: WorkspaceService["Service"]["readIssue"] = Effect.fn(
    "WorkspaceService.readIssue",
  )(function* ({ projectId, number }) {
    const stdout = yield* runGh(projectId, [
      "issue",
      "view",
      String(number),
      "--json",
      "number,title,url,body",
    ]);
    const issue = yield* decodeIssue(stdout).pipe(Effect.mapError(unreadableGhOutput));
    const body = issue.body ?? "";
    return body.length > ISSUE_BODY_MAX_CHARS
      ? { ...issue, body: `${body.slice(0, ISSUE_BODY_MAX_CHARS)}\n\n[Truncated]` }
      : issue;
  });

  const linkItem: WorkspaceService["Service"]["linkItem"] = Effect.fn("WorkspaceService.linkItem")(
    function* ({ projectId, kind, number, workspaceId }) {
      const setLink = (id: WorkspaceId, value: number | null) =>
        update(id, (record) => ({
          ...record,
          workspace:
            kind === "issue"
              ? {
                  ...record.workspace,
                  linkedIssueNumber: value,
                  linkedIssueBranch:
                    value === null
                      ? null
                      : (record.workspace.branch ?? record.workspace.detachedHead),
                }
              : { ...record.workspace, linkedPullRequestNumber: value },
        }));
      const field = kind === "issue" ? "linkedIssueNumber" : "linkedPullRequestNumber";
      let linked: Workspace | null = null;
      if (workspaceId !== null) {
        const { workspace } = yield* get(workspaceId);
        if (workspace.projectId !== projectId) {
          return yield* workspaceError("invalid-state", "This workspace is in another project.");
        }
        if (workspace.status === "archived") {
          return yield* workspaceError("invalid-state", "Restore this workspace first.");
        }
        linked = yield* setLink(workspaceId, number);
      }
      const previous = snapshot().filter(
        (workspace) =>
          workspace.id !== workspaceId &&
          workspace.projectId === projectId &&
          workspace[field] === number,
      );
      yield* Effect.forEach(previous, ({ id }) => setLink(id, null), { discard: true });
      if (kind !== "issue" || Option.isNone(inbox)) return { workspace: linked };
      const left = previous.find(isLive);
      const started =
        linked === null ? undefined : yield* inbox.value.startIssue({ projectId, number });
      const synced = yield* Effect.forEach(
        [...(linked === null ? [] : [linked]), ...previous],
        ({ id }) => syncClosingReference(id),
      );
      const issueMove =
        started ??
        (left !== undefined && linked === null && (yield* leavesIssueBehind(left))
          ? yield* returnIssueOf(left)
          : undefined);
      const target = linked === null ? undefined : synced[0]?.added;
      const removals = synced.flatMap(({ removed }) => (removed === undefined ? [] : [removed]));
      const removalFailed = removals.find(({ result }) => result === "failed");
      const removal = removals.find(({ result }) => result === "removed");
      const pullRequestLink: PullRequestLinkResult | undefined =
        target?.result === "failed"
          ? { outcome: "link-failed", pullRequestNumber: target.pullRequestNumber }
          : removalFailed !== undefined
            ? { outcome: "unlink-failed", pullRequestNumber: removalFailed.pullRequestNumber }
            : target?.result === "added"
              ? { outcome: "linked", pullRequestNumber: target.pullRequestNumber }
              : removal !== undefined
                ? { outcome: "unlinked", pullRequestNumber: removal.pullRequestNumber }
                : undefined;
      return {
        workspace: linked === null ? null : (records.get(linked.id)?.workspace ?? linked),
        ...(issueMove === undefined ? {} : { issueMove }),
        ...(pullRequestLink === undefined ? {} : { pullRequestLink }),
      };
    },
  );

  const setProjectScripts: WorkspaceService["Service"]["setProjectScripts"] = Effect.fn(
    "WorkspaceService.setProjectScripts",
  )(function* (input: SetProjectWorkspaceScriptsInput) {
    const scripts: ProjectWorkspaceScripts = {
      ...input,
      targetBranch: input.targetBranch ?? projectScripts.get(input.projectId)?.targetBranch ?? "",
    };
    yield* store.saveProjectScripts(scripts);
    projectScripts.set(scripts.projectId, scripts);
    yield* PubSub.publish(changes, state());
    return scripts;
  });

  const setRunning = (
    workspaceId: WorkspaceId,
    change: (
      running: ReadonlyArray<WorkspaceRunningScript>,
    ) => ReadonlyArray<WorkspaceRunningScript>,
  ) =>
    update(workspaceId, (record) => ({
      ...record,
      workspace: { ...record.workspace, runningScripts: change(record.workspace.runningScripts) },
    })).pipe(Effect.ignore);

  const runProjectScript: WorkspaceService["Service"]["runProjectScript"] = Effect.fn(
    "WorkspaceService.runProjectScript",
  )(function* (input: WorkspaceRunScriptInput) {
    const { workspace } = yield* get(input.workspaceId);
    if (workspace.status !== "ready" && workspace.status !== "failed") {
      return yield* workspaceError("invalid-state", "Scripts run once the workspace is ready.");
    }
    const script = projectScripts
      .get(workspace.projectId)
      ?.scripts.find((entry) => entry.id === input.scriptId);
    if (script === undefined || script.command.trim().length === 0) {
      return yield* workspaceError("not-found", "This script no longer exists.");
    }
    // Its terminal is still busy; the client just shows it again.
    if (workspace.runningScripts.some((entry) => entry.scriptId === script.id)) return workspace;
    const project = yield* loadProject(workspace.projectId);
    const running: WorkspaceRunningScript = {
      scriptId: script.id,
      name: script.name.trim() || "script",
      threadId: input.threadId,
      terminalId: workspaceScriptTerminalId(script.id),
    };
    yield* runWorkspaceScript({
      threadId: running.threadId,
      terminalId: running.terminalId,
      command: script.command,
      cwd: workspace.worktreePath,
      env: scriptEnv(workspace, project.workspaceRoot),
      onOutput: (text) => appendLog(workspace.id, text),
      onOpened: setRunning(workspace.id, (current) => [...current, running]),
    }).pipe(
      Effect.provideService(TerminalManager.TerminalManager, terminals),
      Effect.provideService(SecureRandom.SecureRandom, random),
      Effect.provideService(FileSystem.FileSystem, fileSystem),
      Effect.provideService(Path.Path, path),
      // Ctrl+C or closing the terminal also ends the run.
      Effect.ensuring(
        setRunning(workspace.id, (current) =>
          current.filter((entry) => entry.scriptId !== running.scriptId),
        ),
      ),
      Effect.forkIn(backgroundScope),
    );
    return workspace;
  });

  const logStream: WorkspaceService["Service"]["logStream"] = (workspaceId) =>
    Stream.callback<WorkspaceLogEvent>((mailbox) =>
      Effect.acquireRelease(
        Effect.sync(() => {
          const listener = (event: WorkspaceLogEvent) => {
            Queue.offerUnsafe(mailbox, event);
          };
          let listeners = logListeners.get(workspaceId);
          if (!listeners) {
            listeners = new Set();
            logListeners.set(workspaceId, listeners);
          }
          listeners.add(listener);
          Queue.offerUnsafe(mailbox, {
            type: "snapshot",
            text: records.get(workspaceId)?.log ?? "",
          });
          return listener;
        }),
        (listener) => Effect.sync(() => logListeners.get(workspaceId)?.delete(listener)),
      ),
    );

  for (const scripts of yield* store.listProjectScripts.pipe(Effect.orElseSucceed(() => []))) {
    projectScripts.set(scripts.projectId, scripts);
  }
  const startedAt = yield* nowIso;
  for (const record of yield* store.list.pipe(Effect.orElseSucceed(() => []))) {
    // Script terminals do not survive a restart.
    let workspace: Workspace =
      record.workspace.runningScripts.length === 0
        ? record.workspace
        : { ...record.workspace, runningScripts: [] };
    const folderExists = yield* exists(workspace.worktreePath);
    // Nothing runs across a restart; leave an explicit retry instead of a lying spinner.
    if (workspace.status === "creating" || workspace.status === "archiving") {
      workspace =
        workspace.status === "archiving" && !folderExists
          ? { ...workspace, status: "archived", pendingOperation: null, archivedAt: startedAt }
          : { ...workspace, status: "failed", error: "Interrupted by a server restart." };
    }
    if (workspace.lastScript?.phase === "running") {
      workspace = {
        ...workspace,
        lastScript: { ...workspace.lastScript, phase: "failed", endedAt: startedAt },
      };
    }
    if (workspace.setupPending) workspace = { ...workspace, setupPending: false };
    if (workspace.syncing !== null) workspace = { ...workspace, syncing: null };
    records.set(workspace.id, { ...record, workspace });
    syncOwnership(workspace);
    if (folderExists) yield* recordRealPath(workspace);
    if (workspace !== record.workspace) {
      yield* store.save({ ...record, workspace }).pipe(Effect.ignore);
    }
  }

  // Chats that ran before turns were remembered on the workspace, archived ones included.
  if (
    Array.from(records.values()).some(
      ({ workspace }) => workspace.status !== "archived" && workspace.lastTurnAt === null,
    )
  ) {
    const shells = yield* Effect.forEach(["active", "archive"] as const, (location) =>
      threads.getShellSnapshot({ location }).pipe(
        Effect.map((snapshot) => snapshot.threads),
        Effect.orElseSucceed(() => []),
      ),
    ).pipe(Effect.map((locations) => locations.flat()));
    for (const record of records.values()) {
      const { workspace } = record;
      if (workspace.status === "archived" || workspace.lastTurnAt !== null) continue;
      const lastTurnAt = shells
        .filter((shell) => isWorkspaceChat(workspace, shell))
        .map((shell) => shell.latestRunCompletedAt ?? shell.latestRunRequestedAt)
        .filter((at) => at != null)
        .map(DateTime.formatIso)
        .reduce<string | null>(
          (latest, at) => (latest === null || at > latest ? at : latest),
          null,
        );
      if (lastTurnAt === null) continue;
      const next = { ...record, workspace: { ...workspace, lastTurnAt } };
      records.set(workspace.id, next);
      yield* store.save(next).pipe(Effect.ignore);
    }
  }

  yield* threads.streamDomainEvents.pipe(
    Stream.runForEach((event) => {
      if (event.type === "thread.metadata-updated") {
        return followBranchChange(event.payload).pipe(
          Effect.catchCause((cause) =>
            Effect.logWarning("workspace branch tracking skipped", {
              threadId: event.threadId,
              cause,
            }),
          ),
        );
      }
      if (event.type !== "run.created" && event.type !== "run.updated") return Effect.void;
      const { requestedAt, completedAt } = event.payload;
      // A start counts when the run is created, an end once it completes; nothing in between.
      if (event.type === "run.updated" && completedAt === null) return Effect.void;
      return recordTurn(event.threadId, DateTime.formatIso(completedAt ?? requestedAt)).pipe(
        Effect.andThen(
          completedAt === null
            ? Effect.void
            : nameBranchAfterTurn(event.threadId).pipe(
                Effect.andThen(refreshThreadWorkspace(event.threadId)),
                Effect.forkIn(backgroundScope),
              ),
        ),
        Effect.catchCause((cause) =>
          Effect.logWarning("workspace turn tracking skipped", { threadId: event.threadId, cause }),
        ),
      );
    }),
    Effect.catchCause((cause) =>
      Effect.logWarning("workspace turn tracking stream failed", { cause }),
    ),
    Effect.forkIn(backgroundScope),
  );

  const stopTerminalTracking = yield* terminals.subscribeMetadata(onTerminalMetadata);
  yield* Effect.addFinalizer(() => Effect.sync(stopTerminalTracking));

  yield* refreshAllBehind.pipe(
    Effect.repeat(Schedule.spaced("1 minute")),
    Effect.catchCause((cause) => Effect.logWarning("workspace behind counts stopped", { cause })),
    Effect.forkIn(backgroundScope),
  );

  return WorkspaceService.of({
    updateFromBase: updateFromBaseNow,
    trackStack,
    autoUpdateFromBase,
    runProjectScript,
    linkItem,
    setProjectScripts,
    listIssues,
    listPullRequests,
    readIssue,
    create,
    archive,
    unarchive,
    retry,
    list,
    stream,
    logStream,
  });
});

export const layer = Layer.effect(WorkspaceService, make);
