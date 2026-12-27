// oxlint-disable effecttsgo/node-builtin-import -- the fixture repo is real git on disk
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import { assert, describe, it } from "@effect/vitest";
import {
  GitCommandError,
  ProjectId,
  ThreadId,
  WorkspaceId,
  type OrchestrationV2DomainEvent,
  type OrchestrationV2ServerCommand,
  type TerminalSummary,
  type Workspace,
} from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import * as Stream from "effect/Stream";

import * as McpToolkitSupport from "../../../testkit/McpToolkitSupport.ts";
import * as GitWorkflowService from "../../git/GitWorkflowService.ts";
import * as ThreadLaunchService from "../../orchestration-v2/ThreadLaunchService.ts";
import * as ThreadManagementService from "../../orchestration-v2/ThreadManagementService.ts";
import * as ProjectService from "../../project/ProjectService.ts";
import * as TerminalManager from "../../terminal/Manager.ts";
import * as TextGeneration from "../../textGeneration/TextGeneration.ts";
import * as InboxService from "../inbox/InboxService.ts";
import { pickCityName } from "./cityNames.ts";
import {
  forkGuardWorktreeRemoval,
  forkWithoutWorkspaceChats,
  forkWorkspaceOwnsPath,
  makeWorkspaceOwnershipRegistry,
  WorkspaceOwnership,
} from "./WorkspaceOwnership.ts";
import * as WorkspaceService from "./WorkspaceService.ts";
import * as WorkspaceStore from "./WorkspaceStore.ts";

const git = (cwd: string, ...args: string[]) =>
  NodeChildProcess.execFileSync("git", args, { cwd, encoding: "utf8" }).trim();

describe("pickCityName", () => {
  it("skips taken names and falls back to a numbered name", () => {
    assert.equal(
      pickCityName((name) => name !== "oslo"),
      "oslo",
    );
    const fallback = pickCityName(
      (name) => !/-\d+$/.test(name) || name.endsWith("-2"),
      () => 0,
    );
    assert.equal(fallback, "abidjan-3");
  });
});

describe("autoMergeDue", () => {
  const timing = { behindForMs: 5 * 60_000, intervalMs: 15 * 60_000 };
  const minutes = (count: number) => count * 60_000;

  it("waits for the target to settle, then keeps merges 15 minutes apart", () => {
    const due = (now: number, behindSince: number, lastMergeAt?: number) =>
      WorkspaceService.autoMergeDue({
        now: minutes(now),
        behindSince: minutes(behindSince),
        lastMergeAt: lastMergeAt === undefined ? undefined : minutes(lastMergeAt),
        timing,
      });
    assert.isFalse(due(4, 0));
    assert.isTrue(due(5, 0));
    // Behind again right after a merge: settled for five minutes, but merged ten ago.
    assert.isFalse(due(15, 10, 5));
    assert.isTrue(due(20, 10, 5));
  });
});

describe("WorkspaceOwnership", () => {
  const owned = WorkspaceId.make("ws-1");

  it.effect("guards a live workspace's folder under either spelling", () =>
    Effect.gen(function* () {
      const registry = makeWorkspaceOwnershipRegistry();
      registry.set(owned, ["/tmp/link/oslo/", "/private/tmp/link/oslo"], {
        workspaceId: owned,
        status: "ready",
      });
      const run = <A, E>(effect: Effect.Effect<A, E>) =>
        effect.pipe(Effect.provideService(WorkspaceOwnership, registry));

      assert.isTrue(yield* run(forkWorkspaceOwnsPath("/private/tmp/link/oslo")));
      assert.isFalse(yield* run(forkWorkspaceOwnsPath("/tmp/link/other")));
      const blocked = yield* run(
        forkGuardWorktreeRemoval({ cwd: "/repo", path: "/tmp/link/oslo" }),
      ).pipe(Effect.exit);
      assert.isTrue(Exit.isFailure(blocked));

      registry.set(owned, ["/tmp/link/oslo"], {
        workspaceId: owned,
        status: "archiving",
      });
      yield* run(forkGuardWorktreeRemoval({ cwd: "/repo", path: "/tmp/link/oslo" }));
      // The old real-path spelling no longer maps to anything once re-registered.
      assert.isFalse(yield* run(forkWorkspaceOwnsPath("/private/tmp/link/oslo")));
    }),
  );

  it.effect("leaves a live workspace's chats to settle with its pull request", () =>
    Effect.gen(function* () {
      const registry = makeWorkspaceOwnershipRegistry();
      registry.set(owned, ["/tmp/oslo"], { workspaceId: owned, status: "ready" });
      const chat = (id: string, worktreePath: string | null, subagent = false) => ({
        id,
        worktreePath,
        lineage: { relationshipToParent: subagent ? ("subagent" as const) : null },
      });
      const kept = yield* forkWithoutWorkspaceChats([
        chat("workspace-chat", "/tmp/oslo/"),
        chat("workspace-subagent", "/tmp/oslo", true),
        chat("elsewhere", "/tmp/lima"),
        chat("root", null),
      ]).pipe(Effect.provideService(WorkspaceOwnership, registry));
      assert.deepEqual(
        kept.map((thread) => thread.id),
        ["workspace-subagent", "elsewhere", "root"],
      );
    }),
  );

  it.effect("is empty without the fork layer", () =>
    Effect.gen(function* () {
      assert.isFalse(yield* forkWorkspaceOwnsPath("/nowhere"));
    }),
  );
});

const overriding = <Identifier, Service extends object>(
  service: Context.Service<Identifier, Service>,
  overrides: Partial<Service>,
) =>
  Layer.effect(
    service,
    Effect.map(service, (real) => ({ ...real, ...overrides })),
  );

/**
 * Runs what the runner types into the terminal with /bin/sh, so the test
 * exercises the real wrapper and exit-code sentinel.
 */
function fakeTerminals(fixture: Fixture) {
  const listeners = new Set<
    Parameters<TerminalManager.TerminalManager["Service"]["subscribe"]>[0]
  >();
  const cwdByTerminal = new Map<string, { cwd: string; env: Record<string, string> }>();
  return overriding(TerminalManager.TerminalManager, {
    open: (input) =>
      Effect.sync(() => {
        fixture.terminals.push(`${input.threadId}/${input.terminalId}`);
        cwdByTerminal.set(`${input.threadId}/${input.terminalId}`, {
          cwd: input.cwd,
          env: { ...input.env },
        });
        return {} as never;
      }),
    subscribe: (listener) =>
      Effect.sync(() => {
        listeners.add(listener);
        return () => listeners.delete(listener);
      }),
    write: (input) =>
      Effect.promise(
        () =>
          new Promise<string>((resolve) => {
            const session = cwdByTerminal.get(`${input.threadId}/${input.terminalId}`)!;
            NodeChildProcess.execFile(
              "/bin/sh",
              ["-c", input.data.replaceAll("\r", "\n")],
              { cwd: session.cwd, env: { ...process.env, ...session.env } },
              (_error, stdout) => resolve(stdout),
            );
          }),
      ).pipe(
        Effect.flatMap((data) =>
          Effect.forEach(
            [...listeners],
            (listener) =>
              listener({
                type: "output",
                threadId: input.threadId,
                terminalId: input.terminalId,
                data,
                createdAt: "2026-10-19T00:00:00.000Z",
              } as never),
            { discard: true },
          ),
        ),
      ),
    close: () => Effect.void,
    subscribeMetadata: (listener) =>
      listener({ type: "snapshot", terminals: fixture.terminalSummaries }).pipe(
        Effect.as(() => {}),
      ),
  });
}

interface Fixture {
  readonly root: string;
  readonly projectId: ProjectId;
  threads: Array<{
    id: ThreadId;
    title: string;
    worktreePath: string | null;
    activeRunId: string | null;
    archivedAt: null;
  }>;
  readonly dispatched: Array<OrchestrationV2ServerCommand>;
  readonly terminals: Array<string>;
  /** Shells by thread id; archived ones are only listed in the archive snapshot. */
  readonly shells: Map<string, { readonly shell: unknown; readonly archived: boolean }>;
  /** Queues into `pendingEvents` until the service subscribes, so start-up timing loses nothing. */
  emit: (event: OrchestrationV2DomainEvent) => void;
  readonly pendingEvents: Array<OrchestrationV2DomainEvent>;
  readonly messages: Array<{ role: string; text: string; streaming: boolean }>;
  /** Branch naming answers, in order; each call records the conversation it was given. */
  readonly branchNameReplies: Array<{ branch: string; inconclusive?: boolean }>;
  readonly namedConversations: Array<{ cwd: string; message: string }>;
  readonly renames: Array<{ oldBranch: string; newBranch: string }>;
  readonly branchUpdated: Deferred.Deferred<OrchestrationV2ServerCommand>;
  readonly terminalSummaries: Array<TerminalSummary>;
  readonly launches: Array<ThreadLaunchService.ThreadLaunchInput>;
}

function makeFixture(): Fixture {
  const root = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "fork-ws-repo-"));
  git(root, "init", "--initial-branch=main");
  git(root, "config", "user.email", "test@example.com");
  git(root, "config", "user.name", "Test");
  NodeFS.writeFileSync(
    NodePath.join(root, "t3.json"),
    JSON.stringify({
      workspace: {
        setup: 'echo "setup $T3_WORKSPACE_NAME" >> "$T3_ROOT_PATH/setup.log"',
        archive: 'echo archived >> "$T3_ROOT_PATH/archive.log"',
      },
    }),
  );
  NodeFS.writeFileSync(NodePath.join(root, ".gitignore"), "setup.log\narchive.log\n");
  git(root, "add", ".");
  git(root, "commit", "-m", "init");
  const pending: Array<OrchestrationV2DomainEvent> = [];
  return {
    root,
    projectId: ProjectId.make("project-1"),
    threads: [],
    dispatched: [],
    terminals: [],
    shells: new Map(),
    emit: (event) => {
      pending.push(event);
    },
    pendingEvents: pending,
    messages: [],
    branchNameReplies: [],
    namedConversations: [],
    renames: [],
    branchUpdated: Deferred.makeUnsafe(),
    terminalSummaries: [],
    launches: [],
  };
}

function servicesLayer(fixture: Fixture) {
  const project = {
    id: fixture.projectId,
    title: "Repo",
    workspaceRoot: fixture.root,
    repositoryIdentity: null,
    faviconPath: null,
    defaultModelSelection: null,
    scripts: [],
    createdAt: "2026-10-19T00:00:00.000Z",
    updatedAt: "2026-10-19T00:00:00.000Z",
    deletedAt: null,
  };
  return Layer.mergeAll(
    overriding(ProjectService.ProjectService, {
      getById: () => Effect.succeedSome(project),
    }),
    overriding(GitWorkflowService.GitWorkflowService, {
      remoteExists: () => Effect.succeed(false),
      fetchRemote: (input) =>
        Effect.sync(() => {
          git(
            input.cwd,
            "fetch",
            "--quiet",
            "--",
            input.remoteName,
            ...(input.refName ? [input.refName] : []),
          );
        }).pipe(Effect.catchDefect(() => Effect.void)),
      // Stands in for the host checkout: the PR's head lands on its own branch.
      preparePullRequestThread: (input) =>
        Effect.sync(() => {
          const branch = `pr-${input.reference}`;
          git(input.cwd, "checkout", "-b", branch);
          return {
            pullRequest: {
              number: Number(input.reference),
              title: "PR",
              url: "https://example.com/pr",
              baseBranch: "main",
              headBranch: branch,
              state: "open" as const,
            },
            branch,
            worktreePath: null,
            isOnPullRequestHead: true,
          };
        }),
      createWorktree: (input) =>
        Effect.sync(() => {
          const target = input.path!;
          if (input.newRefName) {
            git(input.cwd, "worktree", "add", "-b", input.newRefName, "--", target, input.refName);
          } else {
            git(input.cwd, "worktree", "add", "--", target, input.refName);
          }
          return { worktree: { path: target, refName: input.newRefName ?? input.refName } };
        }),
      renameBranch: (input) =>
        Effect.sync(() => {
          fixture.renames.push({ oldBranch: input.oldBranch, newBranch: input.newBranch });
          if (NodeFS.existsSync(input.cwd)) {
            git(input.cwd, "branch", "-m", input.oldBranch, input.newBranch);
          }
          return { branch: input.newBranch };
        }),
      removeWorktree: (input) =>
        forkGuardWorktreeRemoval(input).pipe(
          Effect.andThen(
            Effect.try({
              try: () => {
                git(input.cwd, "worktree", "remove", "--force", "--", input.path);
              },
              catch: (cause) =>
                new GitCommandError({
                  operation: "GitVcsDriver.removeWorktree",
                  command: "git worktree remove",
                  cwd: input.cwd,
                  detail: String(cause),
                }),
            }),
          ),
        ),
    }),
    overriding(ThreadManagementService.ThreadManagementService, {
      getShellSnapshot: (options) =>
        Effect.sync(
          () =>
            ({
              threads:
                options?.worktreePath === undefined
                  ? Array.from(fixture.shells.values())
                      .filter((entry) => entry.archived === (options?.location === "archive"))
                      .map((entry) => entry.shell)
                  : fixture.threads,
            }) as never,
        ),
      getThreadShell: (threadId) =>
        Effect.sync(() => (fixture.shells.get(threadId)?.shell ?? null) as never),
      getThreadRecords: () => Effect.sync(() => ({ messages: fixture.messages }) as never),
      streamDomainEvents: Stream.callback<OrchestrationV2DomainEvent>((mailbox) =>
        Effect.sync(() => {
          for (const event of fixture.pendingEvents.splice(0)) Queue.offerUnsafe(mailbox, event);
          fixture.emit = (event) => {
            Queue.offerUnsafe(mailbox, event);
          };
        }),
      ),
      dispatch: (command) =>
        Effect.sync(() => {
          fixture.dispatched.push(command);
          return { sequence: fixture.dispatched.length, storedEvents: [] };
        }).pipe(
          Effect.tap(() =>
            command.type === "thread.metadata.update"
              ? Deferred.succeed(fixture.branchUpdated, command)
              : Effect.void,
          ),
        ),
    }),
    overriding(TextGeneration.TextGeneration, {
      generateBranchName: (input) =>
        Effect.sync(() => {
          fixture.namedConversations.push({ cwd: input.cwd, message: input.message });
          return fixture.branchNameReplies.shift() ?? { branch: "", inconclusive: true };
        }),
    }),
    overriding(ThreadLaunchService.ThreadLaunchService, {
      launch: (input) =>
        Effect.sync(() => {
          fixture.launches.push(input);
          return { threadId: ThreadId.make(`launched-${fixture.launches.length}`) } as never;
        }),
    }),
    fakeTerminals(fixture),
  ).pipe(
    Layer.provideMerge(
      McpToolkitSupport.makeMcpTestBaseLayer({
        prefix: "fork-ws-home-",
        name: "fork-workspaces",
        baseDir: fixture.root,
        settings: { branchNamePrefix: "fork" },
      }),
    ),
  );
}

const storedWorkspace = (
  fixture: Fixture,
  name: string,
  overrides: Partial<Workspace> = {},
): WorkspaceStore.StoredWorkspace => ({
  workspace: {
    id: WorkspaceId.make(`ws-${name}`),
    projectId: fixture.projectId,
    name,
    worktreePath: NodePath.join(fixture.root, name),
    branch: `fork/${name}`,
    baseRef: "main",
    status: "ready",
    pendingOperation: null,
    error: null,
    lastScript: null,
    setupTerminal: null,
    runningScripts: [],
    setupPending: false,
    checkout: { type: "new", startFromOrigin: true },
    createdAt: "2026-10-19T00:00:00.000Z",
    archivedAt: null,
    lastTurnAt: null,
    behindBy: null,
    behindRemoteBy: null,
    mergeAgentThreadId: null,
    linkedIssueNumber: null,
    issueReturnedAt: null,
    linkedPullRequestNumber: null,
    addedClosingReference: null,
    linkedIssueBranch: null,
    pullRequest: null,
    closingIssueNumbers: [],
    stack: null,
    diverged: false,
    syncing: null,
    detachedHead: null,
    targetRef: null,
    ...overrides,
  },
  archivedThreadIds: [],
  log: "",
});

const awaitWorkspace = (
  service: WorkspaceService.WorkspaceService["Service"],
  predicate: (workspace: Workspace) => boolean,
) =>
  service.stream.pipe(
    Stream.map((state) => state.workspaces.find(predicate)),
    Stream.filter((workspace) => workspace !== undefined),
    Stream.runHead,
    Effect.map((workspace) => Option.getOrThrow(workspace)!),
  );

const scriptDone = (workspace: Workspace) =>
  workspace.lastScript !== null && workspace.lastScript.phase !== "running";

describe("WorkspaceService", () => {
  it.live("creates, archives, and restores a workspace around its scripts", () => {
    const fixture = makeFixture();
    return Effect.gen(function* () {
      const service = yield* WorkspaceService.make;

      const created = yield* service.create({
        projectId: fixture.projectId,
        setupThreadId: ThreadId.make("thread-draft"),
        firstMessage: {
          text: "Fix the login bug",
          title: "Fix the login bug",
          modelSelection: { instanceId: "codex", model: "gpt-5" } as never,
          runtimeMode: "full-access",
        },
      });
      assert.equal(created.status, "creating");
      assert.isTrue(created.setupPending);
      // Started at once, before the folder exists; its turn waits for setup on the server.
      assert.equal(fixture.launches.length, 1);
      const [firstChat] = fixture.launches;
      assert.equal(firstChat?.threadId, "thread-draft");
      assert.equal(firstChat?.initialMessage?.text, "Fix the login bug");
      assert.deepEqual(firstChat?.workspaceStrategy, {
        type: "existing_worktree",
        worktreePath: created.worktreePath,
        branch: created.branch!,
      });
      const ready = yield* awaitWorkspace(
        service,
        (workspace) => workspace.status === "ready" && !workspace.setupPending,
      );
      assert.equal(ready.name, created.name);
      assert.equal(ready.branch, `fork/${ready.name}`);
      assert.deepEqual(fixture.terminals, ["thread-draft/workspace-setup"]);
      assert.equal(NodePath.basename(ready.worktreePath), ready.name);
      assert.equal(ready.lastScript?.phase, "succeeded");
      assert.isTrue(NodeFS.existsSync(ready.worktreePath));
      assert.equal(
        git(ready.worktreePath, "rev-parse", "--abbrev-ref", "HEAD"),
        `fork/${ready.name}`,
      );
      assert.equal(
        NodeFS.readFileSync(NodePath.join(fixture.root, "setup.log"), "utf8"),
        `setup ${ready.name}\n`,
      );

      const member = {
        id: ThreadId.make("thread-member"),
        title: "Member",
        worktreePath: `${ready.worktreePath}/`,
        activeRunId: null,
        archivedAt: null,
        lineage: { relationshipToParent: null },
      } as const;
      fixture.threads = [
        member,
        { ...member, id: ThreadId.make("thread-other"), worktreePath: fixture.root },
      ];

      fixture.threads[0] = { ...member, activeRunId: "run-1" };
      const busy = yield* service.archive({ workspaceId: ready.id }).pipe(Effect.flip);
      assert.equal(busy.reason, "agents-running");
      fixture.threads[0] = member;

      NodeFS.writeFileSync(NodePath.join(ready.worktreePath, "draft.txt"), "unsaved");
      const dirty = yield* service.archive({ workspaceId: ready.id }).pipe(Effect.flip);
      assert.equal(dirty.reason, "uncommitted-changes");
      assert.deepEqual(dirty.changedFiles, ["?? draft.txt"]);

      // Archiving refreshes the branch, which the user may have renamed.
      git(ready.worktreePath, "branch", "-m", "renamed-branch");
      yield* service.archive({ workspaceId: ready.id, discardChanges: true });
      const archived = yield* awaitWorkspace(
        service,
        (workspace) => workspace.status === "archived",
      );
      assert.equal(archived.branch, "renamed-branch");
      assert.isFalse(NodeFS.existsSync(ready.worktreePath));
      assert.include(git(fixture.root, "branch", "--list", "renamed-branch"), "renamed-branch");
      assert.equal(
        NodeFS.readFileSync(NodePath.join(fixture.root, "archive.log"), "utf8"),
        "archived\n",
      );
      assert.deepEqual(
        fixture.dispatched.map(
          (command) => `${command.type}:${"threadId" in command ? command.threadId : ""}`,
        ),
        ["thread.archive:thread-member"],
      );

      fixture.dispatched.length = 0;
      yield* service.unarchive(ready.id);
      const restored = yield* awaitWorkspace(
        service,
        (workspace) =>
          workspace.status === "ready" && workspace.archivedAt === null && scriptDone(workspace),
      );
      assert.equal(restored.worktreePath, ready.worktreePath);
      assert.equal(
        git(restored.worktreePath, "rev-parse", "--abbrev-ref", "HEAD"),
        "renamed-branch",
      );
      assert.deepEqual(
        fixture.dispatched.map((command) => command.type),
        ["thread.unarchive"],
      );
    }).pipe(
      Effect.scoped,
      Effect.provide(WorkspaceStore.layer.pipe(Layer.provideMerge(servicesLayer(fixture)))),
    );
  });

  it.live("prefers settings scripts and runs extra scripts in the viewed chat", () => {
    const fixture = makeFixture();
    return Effect.gen(function* () {
      const service = yield* WorkspaceService.make;
      yield* service.setProjectScripts({
        projectId: fixture.projectId,
        setup: 'echo "from settings"',
        archive: "",
        scripts: [{ id: "dev", name: "Dev", command: "sleep 0.5; echo dev-ran" }],
        targetBranch: "",
      });
      const created = yield* service.create({
        projectId: fixture.projectId,
        setupThreadId: ThreadId.make("thread-draft"),
      });
      yield* awaitWorkspace(
        service,
        (workspace) => workspace.id === created.id && scriptDone(workspace),
      );
      // Settings beat the t3.json `workspace.setup` key.
      assert.isFalse(NodeFS.existsSync(NodePath.join(fixture.root, "setup.log")));

      yield* service.runProjectScript({
        workspaceId: created.id,
        scriptId: "dev",
        threadId: ThreadId.make("thread-chat"),
      });
      yield* awaitWorkspace(
        service,
        (workspace) => workspace.id === created.id && workspace.runningScripts.length > 0,
      );
      const finished = yield* awaitWorkspace(
        service,
        (workspace) => workspace.id === created.id && workspace.runningScripts.length === 0,
      );
      assert.deepEqual(finished.runningScripts, []);
      assert.include(fixture.terminals, "thread-chat/script-dev");

      const missing = yield* service
        .runProjectScript({
          workspaceId: created.id,
          scriptId: "nope",
          threadId: ThreadId.make("thread-chat"),
        })
        .pipe(Effect.flip);
      assert.equal(missing.reason, "not-found");
    }).pipe(
      Effect.scoped,
      Effect.provide(WorkspaceStore.layer.pipe(Layer.provideMerge(servicesLayer(fixture)))),
    );
  });

  it.live("keeps an archive open when its script fails", () => {
    const fixture = makeFixture();
    NodeFS.writeFileSync(
      NodePath.join(fixture.root, "t3.json"),
      JSON.stringify({ workspace: { archive: "echo nope; exit 3" } }),
    );
    git(fixture.root, "commit", "-am", "failing archive");
    return Effect.gen(function* () {
      const service = yield* WorkspaceService.make;
      const created = yield* service.create({
        projectId: fixture.projectId,
        setupThreadId: ThreadId.make("thread-draft"),
      });
      yield* awaitWorkspace(service, (workspace) => workspace.status === "ready");
      yield* service.archive({ workspaceId: created.id });
      const reopened = yield* awaitWorkspace(
        service,
        (workspace) =>
          workspace.status === "ready" &&
          workspace.lastScript?.kind === "archive" &&
          scriptDone(workspace),
      );
      assert.equal(reopened.lastScript?.exitCode, 3);
      // No setup script: only the archive script ever opened a terminal, never the chat's.
      assert.deepEqual(
        fixture.terminals.filter((terminal) => terminal.endsWith("/workspace-setup")),
        [],
      );
      assert.isNotNull(reopened.error);
      assert.isTrue(NodeFS.existsSync(reopened.worktreePath));

      // Getting past the failed script must not also discard new work.
      NodeFS.writeFileSync(NodePath.join(reopened.worktreePath, "late.txt"), "work");
      const refused = yield* service
        .archive({ workspaceId: created.id, ignoreScriptFailure: true })
        .pipe(Effect.flip);
      assert.equal(refused.reason, "uncommitted-changes");
      yield* service.archive({
        workspaceId: created.id,
        ignoreScriptFailure: true,
        discardChanges: true,
      });
      yield* awaitWorkspace(service, (workspace) => workspace.status === "archived");
      assert.isFalse(NodeFS.existsSync(reopened.worktreePath));
    }).pipe(
      Effect.scoped,
      Effect.provide(WorkspaceStore.layer.pipe(Layer.provideMerge(servicesLayer(fixture)))),
    );
  });

  it.live("starts a new branch from the chosen base", () => {
    const fixture = makeFixture();
    git(fixture.root, "checkout", "-b", "dev");
    NodeFS.writeFileSync(NodePath.join(fixture.root, "dev.txt"), "dev");
    git(fixture.root, "add", ".");
    git(fixture.root, "commit", "-m", "dev");
    git(fixture.root, "checkout", "main");
    return Effect.gen(function* () {
      const service = yield* WorkspaceService.make;
      const created = yield* service.create({
        projectId: fixture.projectId,
        baseRef: "dev",
        checkout: { type: "new", startFromOrigin: false },
      });
      const ready = yield* awaitWorkspace(
        service,
        (workspace) => workspace.id === created.id && workspace.status === "ready",
      );
      assert.equal(ready.baseRef, "dev");
      assert.equal(ready.branch, `fork/${ready.name}`);
      assert.isTrue(NodeFS.existsSync(NodePath.join(ready.worktreePath, "dev.txt")));
    }).pipe(
      Effect.scoped,
      Effect.provide(WorkspaceStore.layer.pipe(Layer.provideMerge(servicesLayer(fixture)))),
    );
  });

  it.live("starts from the project's target branch when none is chosen", () => {
    const fixture = makeFixture();
    git(fixture.root, "checkout", "-b", "dev");
    NodeFS.writeFileSync(NodePath.join(fixture.root, "dev.txt"), "dev");
    git(fixture.root, "add", ".");
    git(fixture.root, "commit", "-m", "dev");
    git(fixture.root, "checkout", "main");
    // A remote-only target branch and an origin/-prefixed spelling.
    git(fixture.root, "remote", "add", "origin", fixture.root);
    git(fixture.root, "update-ref", "refs/remotes/origin/release", "dev");
    return Effect.gen(function* () {
      const service = yield* WorkspaceService.make;
      yield* service.setProjectScripts({
        projectId: fixture.projectId,
        setup: "",
        archive: "",
        scripts: [],
        targetBranch: "dev",
      });
      // An older client omitting targetBranch keeps the stored value.
      const preserved = yield* service.setProjectScripts({
        projectId: fixture.projectId,
        setup: "echo hi",
        archive: "",
        scripts: [],
      });
      assert.equal(preserved.targetBranch, "dev");

      const created = yield* service.create({
        projectId: fixture.projectId,
        checkout: { type: "new", startFromOrigin: false },
      });
      const ready = yield* awaitWorkspace(
        service,
        (workspace) => workspace.id === created.id && workspace.status === "ready",
      );
      assert.equal(ready.baseRef, "dev");
      assert.isTrue(NodeFS.existsSync(NodePath.join(ready.worktreePath, "dev.txt")));

      // Remote-only target configured with an origin/ prefix still starts and stores a bare baseRef.
      yield* service.setProjectScripts({
        projectId: fixture.projectId,
        setup: "",
        archive: "",
        scripts: [],
        targetBranch: "origin/release",
      });
      const remoteOnly = yield* service.create({
        projectId: fixture.projectId,
        checkout: { type: "new", startFromOrigin: false },
      });
      const remoteReady = yield* awaitWorkspace(
        service,
        (workspace) => workspace.id === remoteOnly.id && workspace.status === "ready",
      );
      assert.equal(remoteReady.baseRef, "release");
      assert.isTrue(NodeFS.existsSync(NodePath.join(remoteReady.worktreePath, "dev.txt")));

      // A missing or non-branch target (such as HEAD) fails with a clear message pointing to Settings.
      yield* service.setProjectScripts({
        projectId: fixture.projectId,
        setup: "",
        archive: "",
        scripts: [],
        targetBranch: "HEAD",
      });
      const missing = yield* service.create({
        projectId: fixture.projectId,
        checkout: { type: "new", startFromOrigin: false },
      });
      const failed = yield* awaitWorkspace(
        service,
        (workspace) => workspace.id === missing.id && workspace.status === "failed",
      );
      assert.include(failed.error ?? "", 'Default target branch "HEAD"');

      // A missing configured target does not block checking out a pull request.
      const pr = yield* service.create({
        projectId: fixture.projectId,
        checkout: { type: "pullRequest", number: 42 },
      });
      const prReady = yield* awaitWorkspace(
        service,
        (workspace) => workspace.id === pr.id && workspace.status === "ready",
      );
      assert.equal(prReady.branch, "pr-42");
      assert.equal(prReady.baseRef, "main");
      assert.equal(prReady.targetRef, "main");
    }).pipe(
      Effect.scoped,
      Effect.provide(
        WorkspaceStore.layer.pipe(
          Layer.provideMerge(
            overriding(GitWorkflowService.GitWorkflowService, {
              remoteExists: () => Effect.succeed(true),
            }).pipe(Layer.provideMerge(servicesLayer(fixture))),
          ),
        ),
      ),
    );
  });

  it.live("checks out an existing branch instead of creating one", () => {
    const fixture = makeFixture();
    git(fixture.root, "branch", "feature");
    // A branch only origin has, as after a fetch.
    git(fixture.root, "remote", "add", "origin", fixture.root);
    git(fixture.root, "update-ref", "refs/remotes/origin/remote-only", "HEAD");
    return Effect.gen(function* () {
      const service = yield* WorkspaceService.make;
      const local = yield* service.create({
        projectId: fixture.projectId,
        checkout: { type: "branch", branch: "feature" },
      });
      assert.equal(local.branch, "feature");
      const remote = yield* service.create({
        projectId: fixture.projectId,
        checkout: { type: "branch", branch: "remote-only" },
      });
      const ready = (id: WorkspaceId) =>
        awaitWorkspace(service, (workspace) => workspace.id === id && workspace.status === "ready");
      const localReady = yield* ready(local.id);
      const remoteReady = yield* ready(remote.id);
      assert.equal(git(localReady.worktreePath, "rev-parse", "--abbrev-ref", "HEAD"), "feature");
      assert.equal(
        git(remoteReady.worktreePath, "rev-parse", "--abbrev-ref", "@{upstream}"),
        "origin/remote-only",
      );
      assert.notInclude(git(fixture.root, "branch", "--list"), "fork/");

      const taken = yield* service
        .create({ projectId: fixture.projectId, checkout: { type: "branch", branch: "main" } })
        .pipe(Effect.flip);
      assert.equal(taken.reason, "invalid-state");
    }).pipe(
      Effect.scoped,
      Effect.provide(WorkspaceStore.layer.pipe(Layer.provideMerge(servicesLayer(fixture)))),
    );
  });

  it.live("checks out a pull request in its own workspace", () => {
    const fixture = makeFixture();
    const bin = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "fork-ws-gh-"));
    NodeFS.writeFileSync(
      NodePath.join(bin, "gh"),
      `#!/bin/sh\necho '{"headRefName":"pr-'"$3"'","isCrossRepository":false}'\n`,
      { mode: 0o755 },
    );
    const previousPath = process.env.PATH;
    process.env.PATH = `${bin}${NodePath.delimiter}${previousPath ?? ""}`;
    const restorePath = () => {
      process.env.PATH = previousPath;
    };
    return Effect.gen(function* () {
      const service = yield* WorkspaceService.make;
      const created = yield* service.create({
        projectId: fixture.projectId,
        baseRef: "main",
        checkout: { type: "pullRequest", number: 42 },
      });
      assert.isNull(created.branch);
      const ready = yield* awaitWorkspace(
        service,
        (workspace) => workspace.id === created.id && workspace.status === "ready",
      );
      assert.equal(ready.branch, "pr-42");
      assert.deepEqual(ready.checkout, { type: "pullRequest", number: 42 });
      assert.equal(git(ready.worktreePath, "rev-parse", "--abbrev-ref", "HEAD"), "pr-42");

      const elsewhere = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "fork-ws-elsewhere-"));
      git(fixture.root, "worktree", "add", "-b", "pr-43", "--", elsewhere, "main");
      const taken = yield* service
        .create({ projectId: fixture.projectId, checkout: { type: "pullRequest", number: 43 } })
        .pipe(Effect.flip);
      assert.equal(taken.reason, "invalid-state");
      assert.include(taken.message, NodeFS.realpathSync(elsewhere));
    }).pipe(
      Effect.ensuring(Effect.sync(restorePath)),
      Effect.scoped,
      Effect.provide(WorkspaceStore.layer.pipe(Layer.provideMerge(servicesLayer(fixture)))),
    );
  });

  it.live("lists issues and pull requests through the GitHub CLI", () => {
    const fixture = makeFixture();
    // A stand-in gh that answers the two calls the service makes.
    const bin = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "fork-ws-gh-"));
    NodeFS.writeFileSync(
      NodePath.join(bin, "gh"),
      [
        "#!/bin/sh",
        'if [ "$1" = "pr" ]; then',
        `  echo '[{"number":9,"title":"Fix crash","url":"https://example.com/9","headRefName":"fix","baseRefName":"main","isDraft":true}]'`,
        'elif [ "$2" = "list" ]; then',
        `  echo '[{"number":7,"title":"Crash on start","url":"https://example.com/7"}]'`,
        'elif [ "$3" = "404" ]; then',
        "  echo 'issue not found' >&2; exit 1",
        "else",
        `  echo '{"number":7,"title":"Crash on start","url":"https://example.com/7","body":"Steps"}'`,
        "fi",
      ].join("\n"),
      { mode: 0o755 },
    );
    const previousPath = process.env.PATH;
    process.env.PATH = `${bin}${NodePath.delimiter}${previousPath ?? ""}`;
    const restorePath = () => {
      process.env.PATH = previousPath;
    };
    return Effect.gen(function* () {
      const service = yield* WorkspaceService.make;
      const issues = yield* service.listIssues({ projectId: fixture.projectId, query: "crash" });
      assert.deepEqual(issues, [
        { number: 7, title: "Crash on start", url: "https://example.com/7" },
      ]);
      const pullRequests = yield* service.listPullRequests({ projectId: fixture.projectId });
      assert.deepEqual(pullRequests, [
        {
          number: 9,
          title: "Fix crash",
          url: "https://example.com/9",
          headBranch: "fix",
          baseBranch: "main",
          isDraft: true,
        },
      ]);
      const issue = yield* service.readIssue({ projectId: fixture.projectId, number: 7 });
      assert.equal(issue.body, "Steps");
      const missing = yield* service
        .readIssue({ projectId: fixture.projectId, number: 404 })
        .pipe(Effect.flip);
      assert.equal(missing.reason, "github-cli-unavailable");
      assert.equal(missing.message, "issue not found");
    }).pipe(
      Effect.ensuring(Effect.sync(restorePath)),
      Effect.scoped,
      Effect.provide(WorkspaceStore.layer.pipe(Layer.provideMerge(servicesLayer(fixture)))),
    );
  });

  it.live("archives a worktree git forgot after a removal that left files behind", () => {
    const fixture = makeFixture();
    const record = (name: string) => storedWorkspace(fixture, name);
    const oslo = NodePath.join(fixture.root, "oslo");
    git(fixture.root, "worktree", "add", "-b", "fork/oslo", oslo, "main");
    // Git unregisters the worktree even when a watcher keeps it from deleting every file.
    NodeFS.rmSync(NodePath.join(fixture.root, ".git", "worktrees", "oslo"), { recursive: true });
    NodeFS.writeFileSync(NodePath.join(oslo, "written-by-a-watcher.log"), "late\n");
    // A folder pointing at another repository's worktree is never this repository's to delete.
    const lima = NodePath.join(fixture.root, "lima");
    NodeFS.mkdirSync(lima);
    const elsewhere = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "fork-ws-other-"));
    NodeFS.writeFileSync(
      NodePath.join(lima, ".git"),
      `gitdir: ${NodePath.join(elsewhere, ".git", "worktrees", "lima")}\n`,
    );

    return Effect.gen(function* () {
      const store = yield* WorkspaceStore.WorkspaceStore;
      yield* store.save(record("oslo"));
      yield* store.save(record("lima"));
      const service = yield* WorkspaceService.make;

      yield* service.archive({ workspaceId: WorkspaceId.make("ws-oslo") });
      yield* awaitWorkspace(
        service,
        (workspace) => workspace.id === "ws-oslo" && workspace.status === "archived",
      );
      assert.isFalse(NodeFS.existsSync(oslo));
      assert.include(git(fixture.root, "branch", "--list", "fork/oslo"), "fork/oslo");

      yield* service.archive({ workspaceId: WorkspaceId.make("ws-lima") });
      const failed = yield* awaitWorkspace(
        service,
        (workspace) => workspace.id === "ws-lima" && workspace.status === "failed",
      );
      assert.include(failed.error ?? "", "is not a working tree");
      assert.isTrue(NodeFS.existsSync(NodePath.join(lima, ".git")));
    }).pipe(
      Effect.scoped,
      Effect.provide(WorkspaceStore.layer.pipe(Layer.provideMerge(servicesLayer(fixture)))),
    );
  });

  it.effect("keeps a reused folder guarded after a restart", () => {
    const fixture = makeFixture();
    const oslo = NodePath.join(fixture.root, "oslo");
    const registry = makeWorkspaceOwnershipRegistry();
    const { workspace: current } = storedWorkspace(fixture, "oslo", {
      id: WorkspaceId.make("ws-1-current"),
      worktreePath: oslo,
      createdAt: "2026-12-16T00:00:00.000Z",
    });
    const leftover: Workspace = {
      ...current,
      id: WorkspaceId.make("ws-2-leftover"),
      projectId: ProjectId.make("project-removed"),
      status: "archived",
      createdAt: "2026-10-22T00:00:00.000Z",
      archivedAt: "2026-10-27T00:00:00.000Z",
    };
    git(fixture.root, "worktree", "add", "-b", "fork/oslo", oslo, "main");

    return Effect.gen(function* () {
      const store = yield* WorkspaceStore.WorkspaceStore;
      yield* store.save({ workspace: current, archivedThreadIds: [], log: "" });
      yield* store.save({ workspace: leftover, archivedThreadIds: [], log: "" });
      yield* WorkspaceService.make;

      for (const path of [oslo, NodeFS.realpathSync(oslo)]) {
        assert.equal(registry.ownerOf(path)?.workspaceId, current.id);
      }
    }).pipe(
      Effect.provideService(WorkspaceOwnership, registry),
      Effect.scoped,
      Effect.provide(WorkspaceStore.layer.pipe(Layer.provideMerge(servicesLayer(fixture)))),
    );
  });

  it.live("lets go of a reused folder once its last live workspace is archived", () => {
    const fixture = makeFixture();
    const registry = makeWorkspaceOwnershipRegistry();
    const older = storedWorkspace(fixture, "oslo");
    const newer = storedWorkspace(fixture, "lima", {
      worktreePath: older.workspace.worktreePath,
      status: "archived",
      createdAt: "2026-11-01T00:00:00.000Z",
      archivedAt: "2026-11-02T00:00:00.000Z",
    });
    git(fixture.root, "worktree", "add", "-b", "fork/oslo", older.workspace.worktreePath, "main");

    return Effect.gen(function* () {
      const store = yield* WorkspaceStore.WorkspaceStore;
      yield* store.save(older);
      yield* store.save(newer);
      const service = yield* WorkspaceService.make;

      yield* service.archive({ workspaceId: older.workspace.id });
      yield* awaitWorkspace(
        service,
        (workspace) => workspace.id === older.workspace.id && workspace.status === "archived",
      );
      assert.equal(registry.ownerOf(older.workspace.worktreePath)?.status, "archived");
    }).pipe(
      Effect.provideService(WorkspaceOwnership, registry),
      Effect.scoped,
      Effect.provide(WorkspaceStore.layer.pipe(Layer.provideMerge(servicesLayer(fixture)))),
    );
  });

  it.live("gives an archived workspace's issue back unless the work goes on or was merged", () => {
    const fixture = makeFixture();
    const issues = { oslo: 1, lima: 2, rome: 3 };
    const archived = ["oslo", "lima", "rome"] as const;
    for (const name of archived) {
      const folder = NodePath.join(fixture.root, name);
      git(fixture.root, "worktree", "add", "-b", `fork/${name}`, folder, "main");
    }
    const bin = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "fork-ws-gh-"));
    NodeFS.writeFileSync(
      NodePath.join(bin, "gh"),
      [
        "#!/bin/sh",
        '[ "$(basename "$(pwd)")" = lima ] || exit 1',
        `echo '{"state":"MERGED","isDraft":false,"mergedAt":"2026-10-20T00:00:00Z","baseRefName":"main"}'`,
      ].join("\n"),
      { mode: 0o755 },
    );
    const previousPath = process.env.PATH;
    process.env.PATH = `${bin}${NodePath.delimiter}${previousPath ?? ""}`;
    const restorePath = () => {
      process.env.PATH = previousPath;
    };
    const returned: Array<number> = [];
    const started = Deferred.makeUnsafe<number>();

    return Effect.gen(function* () {
      const store = yield* WorkspaceStore.WorkspaceStore;
      for (const name of archived) {
        yield* store.save(storedWorkspace(fixture, name, { linkedIssueNumber: issues[name] }));
      }
      yield* store.save(
        storedWorkspace(fixture, "kyiv", { linkedIssueNumber: issues.rome, status: "failed" }),
      );
      const service = yield* WorkspaceService.make;
      for (const name of archived) {
        const workspaceId = WorkspaceId.make(`ws-${name}`);
        yield* service.archive({ workspaceId });
        yield* awaitWorkspace(
          service,
          (workspace) =>
            workspace.id === workspaceId &&
            workspace.status === "archived" &&
            (name !== "oslo" || workspace.issueReturnedAt !== null),
        );
      }
      assert.deepEqual(returned, [issues.oslo]);

      yield* service.unarchive(WorkspaceId.make("ws-oslo"));
      const restored = yield* awaitWorkspace(
        service,
        (workspace) => workspace.id === "ws-oslo" && workspace.status === "ready",
      );
      assert.isNull(restored.issueReturnedAt);
      assert.equal(yield* Deferred.await(started), issues.oslo);
    }).pipe(
      Effect.provideService(InboxService.InboxService, {
        returnIssue: ({ number }: { number: number }) =>
          Effect.sync(() => {
            returned.push(number);
            return "moved" as const;
          }),
        startIssue: ({ number }: { number: number }) =>
          Effect.as(Deferred.succeed(started, number), "moved" as const),
      } as never),
      Effect.ensuring(Effect.sync(restorePath)),
      Effect.scoped,
      Effect.provide(WorkspaceStore.layer.pipe(Layer.provideMerge(servicesLayer(fixture)))),
    );
  });

  it.effect("turns operations a restart interrupted into explicit retries", () => {
    const fixture = makeFixture();
    return Effect.gen(function* () {
      const store = yield* WorkspaceStore.WorkspaceStore;
      const { workspace: base } = storedWorkspace(fixture, "oslo", {
        id: WorkspaceId.make("ws-creating"),
        worktreePath: NodePath.join(fixture.root, "missing-oslo"),
        branch: "oslo",
        status: "creating",
        pendingOperation: "create",
        setupPending: true,
      });
      yield* store.save({ workspace: base, archivedThreadIds: [], log: "" });
      yield* store.save({
        workspace: {
          ...base,
          id: WorkspaceId.make("ws-archiving"),
          status: "archiving",
          pendingOperation: "archive",
        },
        archivedThreadIds: [],
        log: "",
      });

      const service = yield* WorkspaceService.make;
      const workspaces = yield* service.list;
      const byId = new Map(workspaces.map((workspace) => [workspace.id, workspace]));
      assert.equal(byId.get(WorkspaceId.make("ws-creating"))?.status, "failed");
      assert.equal(byId.get(WorkspaceId.make("ws-creating"))?.pendingOperation, "create");
      // Its folder is already gone, so the archive had finished.
      assert.equal(byId.get(WorkspaceId.make("ws-archiving"))?.status, "archived");
    }).pipe(
      Effect.scoped,
      Effect.provide(WorkspaceStore.layer.pipe(Layer.provideMerge(servicesLayer(fixture)))),
    );
  });

  it.effect("moves an item to the workspace it is linked to, and unlinks it everywhere", () => {
    const fixture = makeFixture();
    const record = (name: string, projectId = fixture.projectId) =>
      storedWorkspace(fixture, name, {
        projectId,
        branch: name,
        status: "failed",
        linkedIssueNumber: 7,
        linkedPullRequestNumber: 7,
      });
    return Effect.gen(function* () {
      const store = yield* WorkspaceStore.WorkspaceStore;
      yield* store.save(record("oslo"));
      yield* store.save(record("elsewhere", ProjectId.make("other-project")));
      const lima = record("lima");
      yield* store.save({
        ...lima,
        workspace: { ...lima.workspace, linkedIssueNumber: 3, linkedPullRequestNumber: null },
      });
      const service = yield* WorkspaceService.make;
      const links = Effect.map(service.list, (workspaces) =>
        Object.fromEntries(
          workspaces.map(({ name, linkedIssueNumber, linkedPullRequestNumber }) => [
            name,
            [linkedIssueNumber, linkedPullRequestNumber],
          ]),
        ),
      );
      const item = { projectId: fixture.projectId, kind: "issue" as const, number: 7 };

      yield* service.linkItem({ ...item, workspaceId: lima.workspace.id });
      assert.deepEqual(yield* links, { oslo: [null, 7], lima: [7, null], elsewhere: [7, 7] });

      yield* service.linkItem({ ...item, workspaceId: null });
      assert.deepEqual(yield* links, { oslo: [null, 7], lima: [null, null], elsewhere: [7, 7] });
    }).pipe(
      Effect.scoped,
      Effect.provide(WorkspaceStore.layer.pipe(Layer.provideMerge(servicesLayer(fixture)))),
    );
  });

  it.effect("adds a linked issue to the branch's open PR and takes back only what it added", () => {
    const fixture = makeFixture();
    const bin = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "fork-ws-gh-closing-"));
    NodeFS.writeFileSync(NodePath.join(bin, "gh"), "#!/bin/sh\nexit 1\n", { mode: 0o755 });
    const previousPath = process.env.PATH;
    process.env.PATH = `${bin}${NodePath.delimiter}${previousPath ?? ""}`;
    const restorePath = () => {
      process.env.PATH = previousPath;
    };
    const url = (number: number) => `https://github.com/o/r/pull/${number}`;
    const record = (name: string, number: number, linkedIssueNumber: number | null = null) =>
      storedWorkspace(fixture, name, {
        branch: name,
        status: "failed",
        linkedIssueNumber,
        pullRequest: { number, url: url(number), state: "open", isDraft: false },
      });
    const keywordClosed = 3;
    let writes: Array<string> = [];
    let failRemoval = false;
    const takeWrites = () => {
      const taken = writes.toSorted();
      writes = [];
      return taken;
    };
    return Effect.gen(function* () {
      const store = yield* WorkspaceStore.WorkspaceStore;
      yield* store.save(record("oslo", 10));
      yield* store.save(record("lima", 20, keywordClosed));
      const service = yield* WorkspaceService.make;
      const link = (number: number, workspaceId: WorkspaceId | null) =>
        Effect.map(
          service.linkItem({ projectId: fixture.projectId, kind: "issue", number, workspaceId }),
          ({ pullRequestLink }) => pullRequestLink,
        );
      const oslo = WorkspaceId.make("ws-oslo");
      const lima = WorkspaceId.make("ws-lima");

      assert.deepEqual(yield* link(7, oslo), { outcome: "linked", pullRequestNumber: 10 });
      assert.deepEqual(takeWrites(), [`add #7 ${url(10)}`]);

      failRemoval = true;
      assert.deepEqual(yield* link(7, null), { outcome: "unlink-failed", pullRequestNumber: 10 });
      assert.isUndefined(yield* link(7, oslo));
      assert.deepEqual(takeWrites(), [`remove #7 ${url(10)}`]);

      assert.deepEqual(yield* link(7, lima), { outcome: "linked", pullRequestNumber: 20 });
      assert.deepEqual(takeWrites(), [`add #7 ${url(20)}`, `remove #7 ${url(10)}`]);

      assert.deepEqual(yield* link(7, null), { outcome: "unlinked", pullRequestNumber: 20 });
      assert.deepEqual(takeWrites(), [`remove #7 ${url(20)}`]);

      assert.isUndefined(yield* link(keywordClosed, lima));
      assert.isUndefined(yield* link(keywordClosed, null));
      assert.deepEqual(takeWrites(), [`add #${keywordClosed} ${url(20)}`]);

      assert.deepEqual(yield* link(7, oslo), { outcome: "linked", pullRequestNumber: 10 });
      failRemoval = true;
      assert.deepEqual(yield* link(8, oslo), { outcome: "unlink-failed", pullRequestNumber: 10 });
      assert.deepEqual(takeWrites(), [`add #7 ${url(10)}`, `remove #7 ${url(10)}`]);
      assert.deepEqual(yield* link(8, oslo), { outcome: "linked", pullRequestNumber: 10 });
      assert.deepEqual(takeWrites(), [`add #8 ${url(10)}`, `remove #7 ${url(10)}`]);
    }).pipe(
      Effect.provideService(InboxService.InboxService, {
        startIssue: () => Effect.succeed("unchanged" as const),
        returnIssue: () => Effect.succeed("unchanged" as const),
        addClosingReference: ({
          number,
          pullRequestUrl,
        }: {
          number: number;
          pullRequestUrl: string;
        }) =>
          Effect.sync(() => {
            writes.push(`add #${number} ${pullRequestUrl}`);
            return number === keywordClosed ? ("unchanged" as const) : ("added" as const);
          }),
        removeClosingReference: ({
          number,
          pullRequestUrl,
        }: {
          number: number;
          pullRequestUrl: string;
        }) =>
          Effect.sync(() => {
            writes.push(`remove #${number} ${pullRequestUrl}`);
            const result = failRemoval ? ("failed" as const) : ("removed" as const);
            failRemoval = false;
            return result;
          }),
      } as never),
      Effect.ensuring(Effect.sync(restorePath)),
      Effect.scoped,
      Effect.provide(WorkspaceStore.layer.pipe(Layer.provideMerge(servicesLayer(fixture)))),
    );
  });

  it.effect("remembers its chats' latest turn start or end, archived chats included", () => {
    const fixture = makeFixture();
    const worktreePath = NodePath.join(fixture.root, "oslo");
    const at = (hour: number) => `2026-10-19T0${hour}:00:00.000Z`;
    const shell = (
      id: string,
      completedHour: number | null,
      options: { readonly subagent?: boolean; readonly archived?: boolean } = {},
    ) =>
      fixture.shells.set(id, {
        archived: options.archived ?? false,
        shell: {
          id,
          projectId: fixture.projectId,
          worktreePath: `${worktreePath}/`,
          lineage: {
            parentThreadId: options.subagent ? "chat-live" : null,
            relationshipToParent: options.subagent ? "subagent" : null,
          },
          latestRunRequestedAt: null,
          latestRunCompletedAt:
            completedHour === null ? null : DateTime.makeUnsafe(at(completedHour)),
        },
      });
    const run = (
      type: "run.created" | "run.updated",
      threadId: string,
      requestedHour: number,
      completedHour: number | null,
    ) =>
      fixture.emit({
        type,
        threadId: ThreadId.make(threadId),
        payload: {
          requestedAt: DateTime.makeUnsafe(at(requestedHour)),
          completedAt: completedHour === null ? null : DateTime.makeUnsafe(at(completedHour)),
        },
      } as never);
    const turnAt = (service: WorkspaceService.WorkspaceService["Service"], hour: number) =>
      awaitWorkspace(
        service,
        (workspace) => workspace.lastTurnAt !== null && workspace.lastTurnAt >= at(hour),
      ).pipe(Effect.map((workspace) => workspace.lastTurnAt));

    return Effect.gen(function* () {
      const store = yield* WorkspaceStore.WorkspaceStore;
      yield* store.save(
        storedWorkspace(fixture, "oslo", { worktreePath, branch: "oslo", createdAt: at(0) }),
      );
      shell("chat-live", 1);
      shell("chat-archived", 3, { archived: true });
      shell("chat-subagent", 9, { subagent: true });

      const service = yield* WorkspaceService.make;
      const [backfilled] = yield* service.list;
      assert.equal(backfilled?.lastTurnAt, at(3));

      // Mid-run updates and subagents never move it; a start and an end do.
      run("run.updated", "chat-live", 4, null);
      run("run.updated", "chat-subagent", 8, 9);
      run("run.created", "chat-live", 5, null);
      assert.equal(yield* turnAt(service, 5), at(5));
      run("run.updated", "chat-live", 5, 6);
      assert.equal(yield* turnAt(service, 6), at(6));

      // A deleted chat's turn stays, and an older one cannot pull it back.
      fixture.shells.delete("chat-live");
      shell("chat-new", null);
      run("run.updated", "chat-new", 2, 2);
      run("run.created", "chat-new", 7, null);
      assert.equal(yield* turnAt(service, 7), at(7));
    }).pipe(
      Effect.scoped,
      Effect.provide(WorkspaceStore.layer.pipe(Layer.provideMerge(servicesLayer(fixture)))),
    );
  });

  it.effect("names the city branch once a finished turn shows the task", () => {
    const fixture = makeFixture();
    const record = (name: string, branch: string, checkout: Workspace["checkout"]) =>
      storedWorkspace(fixture, name, { branch, checkout });
    const chat = (name: string, branch: string, branchPullRequest: unknown = null) =>
      fixture.shells.set(`chat-${name}`, {
        archived: false,
        shell: {
          id: ThreadId.make(`chat-${name}`),
          projectId: fixture.projectId,
          worktreePath: NodePath.join(fixture.root, name),
          branch,
          pullRequests: [{ number: 9 }],
          branchPullRequest,
          lineage: { parentThreadId: null, relationshipToParent: null },
        },
      });
    const turnEnded = (name: string) =>
      fixture.emit({
        type: "run.updated",
        threadId: ThreadId.make(`chat-${name}`),
        payload: {
          requestedAt: DateTime.makeUnsafe("2026-10-19T01:00:00.000Z"),
          completedAt: DateTime.makeUnsafe("2026-10-19T02:00:00.000Z"),
        },
      } as never);
    const renamed = (name: string, branch: string) =>
      fixture.emit({
        type: "thread.metadata-updated",
        threadId: ThreadId.make(`chat-${name}`),
        payload: {
          projectId: fixture.projectId,
          worktreePath: NodePath.join(fixture.root, name),
          branch,
          lineage: { relationshipToParent: null },
        },
      } as never);

    return Effect.gen(function* () {
      const store = yield* WorkspaceStore.WorkspaceStore;
      yield* store.save(record("oslo", "fork/oslo", { type: "new", startFromOrigin: true }));
      yield* store.save(record("lima", "feature/lima", { type: "branch" }));
      yield* store.save(record("rome", "fork/rome", { type: "new", startFromOrigin: true }));
      yield* store.save(record("bern", "fork/bern", { type: "new", startFromOrigin: true }));
      git(fixture.root, "worktree", "add", "-b", "fork/rome", NodePath.join(fixture.root, "rome"));
      git(fixture.root, "worktree", "add", "-b", "fork/oslo", NodePath.join(fixture.root, "oslo"));
      git(fixture.root, "config", "branch.fork/rome.remote", "origin");
      chat("oslo", "fork/oslo");
      chat("lima", "feature/lima");
      chat("rome", "fork/rome");
      chat("bern", "fork/bern", { number: 7 });
      fixture.messages.push(
        { role: "user", text: "merge master into this branch", streaming: false },
        { role: "assistant", text: "Merged master.", streaming: false },
        { role: "assistant", text: "Still typing", streaming: true },
      );
      fixture.branchNameReplies.push(
        { branch: "", inconclusive: true },
        { branch: "fork/fix-login-redirect" },
      );

      const service = yield* WorkspaceService.make;
      // Checked-out, pushed, and pull request branches keep their names; chores wait a turn.
      turnEnded("lima");
      turnEnded("rome");
      turnEnded("bern");
      turnEnded("oslo");
      turnEnded("oslo");
      const update = yield* Deferred.await(fixture.branchUpdated);
      assert.deepEqual(fixture.renames, [
        { oldBranch: "fork/oslo", newBranch: "fork/fix-login-redirect" },
      ]);
      const oslo = NodePath.join(fixture.root, "oslo");
      assert.deepEqual(
        fixture.namedConversations.map((call) => call.cwd),
        [oslo, oslo],
      );
      assert.equal(
        fixture.namedConversations[0]?.message,
        "User: merge master into this branch\n\nAgent: Merged master.",
      );
      assert.deepInclude(update, {
        threadId: ThreadId.make("chat-oslo"),
        branch: "fork/fix-login-redirect",
        expectedBranch: "fork/oslo",
      });

      renamed("lima", "fork/elsewhere");
      renamed("oslo", "fork/fix-login-redirect");
      yield* awaitWorkspace(service, (workspace) => workspace.branch === "fork/fix-login-redirect");
      const byName = new Map((yield* service.list).map((workspace) => [workspace.name, workspace]));
      assert.equal(byName.get("lima")?.branch, "feature/lima");
    }).pipe(
      Effect.scoped,
      Effect.provide(WorkspaceStore.layer.pipe(Layer.provideMerge(servicesLayer(fixture)))),
    );
  });
  it.effect("follows the checkout to another branch, a detached commit, and back", () => {
    const fixture = makeFixture();
    const oslo = NodePath.join(fixture.root, "oslo");
    git(fixture.root, "worktree", "add", "-b", "fork/oslo", oslo);
    const bin = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "fork-ws-gh-"));
    NodeFS.writeFileSync(
      NodePath.join(bin, "gh"),
      [
        "#!/bin/sh",
        'if [ "$(git symbolic-ref --quiet --short HEAD)" != fork/oslo ]; then exit 1; fi',
        `echo '{"number":30,"url":"https://github.com/o/r/pull/30","state":"OPEN","isDraft":false,"mergedAt":null,"baseRefName":"parent","closingIssuesReferences":[{"number":12}]}'`,
      ].join("\n"),
      { mode: 0o755 },
    );
    const previousPath = process.env.PATH;
    process.env.PATH = `${bin}${NodePath.delimiter}${previousPath ?? ""}`;
    const restorePath = () => {
      process.env.PATH = previousPath;
    };
    const checkedOut = (branch: string | null) =>
      fixture.emit({
        type: "thread.metadata-updated",
        threadId: ThreadId.make("chat-oslo"),
        payload: {
          projectId: fixture.projectId,
          worktreePath: oslo,
          branch,
          lineage: { relationshipToParent: null },
        },
      } as never);

    return Effect.gen(function* () {
      const store = yield* WorkspaceStore.WorkspaceStore;
      yield* store.save(storedWorkspace(fixture, "oslo", { baseRef: "parent", targetRef: "main" }));
      const service = yield* WorkspaceService.make;

      git(oslo, "checkout", "-b", "other");
      checkedOut("other");
      const other = yield* awaitWorkspace(
        service,
        (workspace) => workspace.branch === "other" && workspace.baseRef === "main",
      );
      assert.isNull(other.pullRequest);
      assert.deepEqual(other.closingIssueNumbers, []);

      git(oslo, "checkout", "--detach");
      checkedOut(null);
      const detached = yield* awaitWorkspace(service, (workspace) => workspace.branch === null);
      assert.equal(detached.detachedHead, git(oslo, "rev-parse", "HEAD"));

      git(oslo, "checkout", "fork/oslo");
      checkedOut("fork/oslo");
      const back = yield* awaitWorkspace(
        service,
        (workspace) => workspace.branch === "fork/oslo" && workspace.baseRef === "parent",
      );
      assert.deepInclude(back.pullRequest, { number: 30, state: "open" });
      assert.deepEqual(back.closingIssueNumbers, [12]);

      git(oslo, "checkout", "other");
      checkedOut("other");
      const left = yield* awaitWorkspace(service, (workspace) => workspace.branch === "other");
      assert.isNull(left.pullRequest);
      assert.deepEqual(left.closingIssueNumbers, []);
    }).pipe(
      Effect.ensuring(Effect.sync(restorePath)),
      Effect.scoped,
      Effect.provide(WorkspaceStore.layer.pipe(Layer.provideMerge(servicesLayer(fixture)))),
    );
  });

  it.effect("merges origin's latest target branch, and undoes a merge that conflicts", () => {
    const fixture = makeFixture();
    const commit = (cwd: string, file: string, text: string) => {
      NodeFS.writeFileSync(NodePath.join(cwd, file), text);
      git(cwd, "add", file);
      git(cwd, "commit", "-m", `edit ${file}`);
    };
    const record = (name: string) => storedWorkspace(fixture, name);
    const oslo = NodePath.join(fixture.root, "oslo");
    const lima = NodePath.join(fixture.root, "lima");
    git(fixture.root, "worktree", "add", "-b", "fork/oslo", oslo, "main");
    git(fixture.root, "worktree", "add", "-b", "fork/lima", lima, "main");
    commit(lima, "t3.json", "{}\n");
    // Stands in for a fetch: origin's main moves on after both branches started.
    commit(fixture.root, "t3.json", '{ "workspace": {} }\n');
    commit(fixture.root, "notes.md", "release notes\n");
    git(fixture.root, "update-ref", "refs/remotes/origin/main", "main");

    return Effect.gen(function* () {
      const store = yield* WorkspaceStore.WorkspaceStore;
      yield* store.save(record("oslo"));
      yield* store.save(record("lima"));
      const service = yield* WorkspaceService.make;

      const clean = yield* service.updateFromBase(WorkspaceId.make("ws-oslo"));
      assert.equal(clean.outcome, "updated");
      assert.equal(clean.workspace.behindBy, 0);
      assert.isTrue(NodeFS.existsSync(NodePath.join(oslo, "notes.md")));
      assert.equal(
        (yield* service.updateFromBase(WorkspaceId.make("ws-oslo"))).outcome,
        "up-to-date",
      );

      const conflicted = yield* service.updateFromBase(WorkspaceId.make("ws-lima"));
      assert.equal(conflicted.outcome, "needs-agent");
      assert.equal(conflicted.workspace.behindBy, 2);
      // Undone, so the agent starts from the branch as it was.
      assert.equal(git(lima, "status", "--porcelain"), "");
      assert.equal(NodeFS.readFileSync(NodePath.join(lima, "t3.json"), "utf8"), "{}\n");
    }).pipe(
      Effect.scoped,
      Effect.provide(WorkspaceStore.layer.pipe(Layer.provideMerge(servicesLayer(fixture)))),
    );
  });

  it.effect("pulls what others pushed to the branch before merging the target branch", () => {
    const fixture = makeFixture();
    const commit = (cwd: string, file: string, text: string) => {
      NodeFS.writeFileSync(NodePath.join(cwd, file), text);
      git(cwd, "add", file);
      git(cwd, "commit", "-m", `edit ${file}`);
    };
    const record = (name: string) => storedWorkspace(fixture, name);
    const remote = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "fork-ws-origin-"));
    git(remote, "init", "--bare", "--initial-branch=main");
    git(fixture.root, "remote", "add", "origin", remote);
    git(fixture.root, "push", "origin", "main");
    const oslo = NodePath.join(fixture.root, "oslo");
    const lima = NodePath.join(fixture.root, "lima");
    for (const [name, worktree] of [
      ["oslo", oslo],
      ["lima", lima],
    ] as const) {
      git(fixture.root, "worktree", "add", "-b", `fork/${name}`, worktree, "main");
      git(worktree, "push", "-u", "origin", "HEAD");
    }
    const teammate = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "fork-ws-teammate-"));
    git(teammate, "clone", remote, ".");
    git(teammate, "config", "user.email", "teammate@example.com");
    git(teammate, "config", "user.name", "Teammate");
    for (const name of ["oslo", "lima"]) {
      git(teammate, "checkout", `fork/${name}`);
      commit(teammate, "review.md", "teammate's fix\n");
      git(teammate, "push", "origin", "HEAD");
    }
    commit(lima, "review.md", "my own fix\n");
    commit(fixture.root, "notes.md", "release notes\n");
    commit(fixture.root, "changelog.md", "changes\n");
    git(fixture.root, "push", "origin", "main");

    return Effect.gen(function* () {
      const store = yield* WorkspaceStore.WorkspaceStore;
      yield* store.save(record("oslo"));
      yield* store.save(record("lima"));
      const service = yield* WorkspaceService.make;

      const pulled = yield* service.updateFromBase(WorkspaceId.make("ws-oslo"));
      assert.equal(pulled.outcome, "updated");
      assert.equal(pulled.workspace.behindBy, 0);
      assert.equal(pulled.workspace.behindRemoteBy, 0);
      assert.equal(
        NodeFS.readFileSync(NodePath.join(oslo, "review.md"), "utf8"),
        "teammate's fix\n",
      );
      assert.isTrue(NodeFS.existsSync(NodePath.join(oslo, "notes.md")));

      const conflicted = yield* service.updateFromBase(WorkspaceId.make("ws-lima"));
      assert.equal(conflicted.outcome, "needs-agent");
      assert.deepEqual(conflicted.mergeSource, { remote: "origin", branch: "fork/lima" });
      assert.equal(conflicted.workspace.behindRemoteBy, 1);
      assert.equal(conflicted.workspace.behindBy, 2);
      assert.equal(git(lima, "status", "--porcelain"), "");
      assert.isFalse(NodeFS.existsSync(NodePath.join(lima, "notes.md")));
    }).pipe(
      Effect.scoped,
      Effect.provide(WorkspaceStore.layer.pipe(Layer.provideMerge(servicesLayer(fixture)))),
    );
  });

  it.effect(
    "on its own, lands on what was pushed to the branch since the last fetch before merging the target branch",
    () => {
      const fixture = makeFixture();
      const commit = (cwd: string, file: string, text: string) => {
        NodeFS.writeFileSync(NodePath.join(cwd, file), text);
        git(cwd, "add", file);
        git(cwd, "commit", "-m", `edit ${file}`);
      };
      const remote = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "fork-ws-origin-"));
      git(remote, "init", "--bare", "--initial-branch=main");
      git(fixture.root, "remote", "add", "origin", remote);
      git(fixture.root, "push", "origin", "main", "main:stable");
      const paths = Object.fromEntries(
        ["oslo", "lima", "kyiv", "riga", "nice"].map((name) => {
          const worktree = NodePath.join(fixture.root, name);
          git(fixture.root, "worktree", "add", "-b", `fork/${name}`, worktree, "main");
          git(worktree, "push", "-u", "origin", "HEAD");
          return [name, worktree];
        }),
      );
      const teammate = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "fork-ws-teammate-"));
      git(teammate, "clone", "--quiet", remote, ".");
      git(teammate, "config", "user.email", "teammate@example.com");
      git(teammate, "config", "user.name", "Teammate");
      const teammatePush = (name: string) => {
        git(teammate, "checkout", "--quiet", `fork/${name}`);
        commit(teammate, "review.md", "teammate's fix\n");
        git(teammate, "push", "--quiet", "origin", "HEAD");
        return git(teammate, "rev-parse", "HEAD");
      };
      const kyivSeen = teammatePush("kyiv");
      git(paths.kyiv!, "pull", "--quiet", "--ff-only");
      git(teammate, "commit", "--quiet", "--amend", "-m", "rewritten fix");
      git(teammate, "push", "--quiet", "--force", "origin", "HEAD");
      const osloTip = teammatePush("oslo");
      const limaTip = teammatePush("lima");
      teammatePush("riga");
      commit(paths.lima!, "mine.md", "my own work\n");
      commit(paths.nice!, "draft.md", "first take\n");
      git(paths.nice!, "push", "--quiet");
      git(paths.nice!, "commit", "--quiet", "--amend", "-m", "second take");
      const niceAmended = git(paths.nice!, "rev-parse", "HEAD");
      commit(fixture.root, "notes.md", "release notes\n");
      git(fixture.root, "push", "origin", "main");
      const bin = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "fork-ws-gh-"));
      NodeFS.writeFileSync(
        NodePath.join(bin, "gh"),
        [
          "#!/bin/sh",
          'if [ "$(basename "$(pwd)")" = riga ]; then echo "no pull requests found" >&2; exit 1; fi',
          `echo '{"state":"OPEN","isDraft":false,"mergedAt":null,"baseRefName":"main"}'`,
        ].join("\n"),
        { mode: 0o755 },
      );
      const previousPath = process.env.PATH;
      process.env.PATH = `${bin}${NodePath.delimiter}${previousPath ?? ""}`;
      const restorePath = () => {
        process.env.PATH = previousPath;
      };
      const has = (name: string, file: string) =>
        NodeFS.existsSync(NodePath.join(paths[name]!, file));
      const head = (name: string) => git(paths[name]!, "rev-parse", "HEAD");
      const isAncestor = (name: string, commit: string) =>
        git(paths[name]!, "merge-base", "--is-ancestor", commit, "HEAD") === "";
      return Effect.gen(function* () {
        const store = yield* WorkspaceStore.WorkspaceStore;
        for (const name of ["oslo", "lima", "kyiv", "nice"]) {
          yield* store.save(storedWorkspace(fixture, name, { behindBy: 1 }));
        }
        yield* store.save(
          storedWorkspace(fixture, "riga", { baseRef: "stable", behindBy: 0, behindRemoteBy: 1 }),
        );
        const service = yield* WorkspaceService.make;

        yield* service.autoUpdateFromBase;

        assert.isTrue(has("oslo", "review.md") && has("oslo", "notes.md"));
        assert.isTrue(isAncestor("oslo", osloTip));
        assert.equal(git(remote, "rev-parse", "fork/oslo"), head("oslo"));

        assert.isTrue(
          has("lima", "review.md") && has("lima", "mine.md") && has("lima", "notes.md"),
        );
        assert.equal(git(remote, "rev-parse", "fork/lima"), limaTip);

        assert.equal(head("kyiv"), kyivSeen);
        assert.isFalse(has("kyiv", "notes.md"));

        assert.equal(head("nice"), niceAmended);

        assert.isTrue(has("riga", "review.md"));
        assert.isFalse(has("riga", "notes.md"));
        assert.equal(fixture.launches.length, 0);
      }).pipe(
        Effect.provideService(WorkspaceService.AutoMergeTiming, { behindForMs: 0, intervalMs: 0 }),
        Effect.ensuring(Effect.sync(restorePath)),
        Effect.scoped,
        Effect.provide(WorkspaceStore.layer.pipe(Layer.provideMerge(servicesLayer(fixture)))),
      );
    },
  );

  it.effect(
    "keeps a ready, fully pushed pull request current, and hands conflicts to an agent once",
    () => {
      const fixture = makeFixture();
      const commit = (cwd: string, file: string, text: string) => {
        NodeFS.writeFileSync(NodePath.join(cwd, file), text);
        git(cwd, "add", file);
        git(cwd, "commit", "-m", `edit ${file}`);
      };
      const record = (name: string) => storedWorkspace(fixture, name, { behindBy: 2 });
      const remote = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "fork-ws-origin-"));
      git(remote, "init", "--bare", "--initial-branch=main");
      git(fixture.root, "remote", "add", "origin", remote);
      git(fixture.root, "push", "origin", "main");
      const paths = Object.fromEntries(
        ["oslo", "lima", "rome", "kyiv", "nice", "bern", "riga", "pisa", "vigo"].map((name) => {
          const worktree = NodePath.join(fixture.root, name);
          git(fixture.root, "worktree", "add", "-b", `fork/${name}`, worktree, "main");
          return [name, worktree];
        }),
      );
      commit(paths.lima!, "t3.json", "{}\n");
      commit(paths.pisa!, "t3.json", "[]\n");
      for (const worktree of Object.values(paths)) {
        git(worktree, "push", "-u", "origin", "HEAD");
      }
      const rigaPushed = git(paths.riga!, "rev-parse", "HEAD");
      commit(paths.nice!, "wip.md", "wip\n");
      // origin's main moves on after every branch opened its pull request.
      commit(fixture.root, "t3.json", '{ "workspace": {} }\n');
      commit(fixture.root, "notes.md", "release notes\n");
      git(fixture.root, "push", "origin", "main");
      fixture.threads = [
        {
          id: ThreadId.make("thread-lima"),
          title: "Lima",
          worktreePath: paths.lima!,
          activeRunId: null,
          archivedAt: null,
          projectId: fixture.projectId,
          lineage: { relationshipToParent: null },
          updatedAt: DateTime.makeUnsafe("2026-10-19T00:00:00.000Z"),
          modelSelection: { instanceId: "codex", model: "gpt-5" },
          runtimeMode: "full-access",
          interactionMode: "plan",
        } as never,
        // A background command after its turn ended keeps bern untouched.
        {
          id: ThreadId.make("thread-bern"),
          title: "Bern",
          worktreePath: paths.bern!,
          activeRunId: null,
          archivedAt: null,
          projectId: fixture.projectId,
          lineage: { relationshipToParent: null },
          pendingBackgroundTasks: [{ kind: "command", taskId: "dev" }],
        } as never,
      ];
      // A dev server in rome's terminal keeps it untouched.
      fixture.terminalSummaries.push({
        threadId: "thread-rome",
        terminalId: "default",
        cwd: paths.rome!,
        worktreePath: paths.rome!,
        status: "running",
        pid: 1,
        exitCode: null,
        exitSignal: null,
        hasRunningSubprocess: true,
        label: "vp dev",
        updatedAt: "2026-10-19T00:00:00.000Z",
      });
      const bin = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "fork-ws-gh-"));
      NodeFS.writeFileSync(
        NodePath.join(bin, "gh"),
        [
          "#!/bin/sh",
          'case "$(basename "$(pwd)")" in',
          "  kyiv) state=OPEN draft=true ;;",
          "  vigo) state=CLOSED draft=false ;;",
          "  riga|pisa) echo 'no pull requests found for branch' >&2; exit 1 ;;",
          "  *) state=OPEN draft=false ;;",
          "esac",
          `echo "{\\"state\\":\\"$state\\",\\"isDraft\\":$draft,\\"mergedAt\\":null,\\"baseRefName\\":\\"main\\"}"`,
        ].join("\n"),
        { mode: 0o755 },
      );
      const previousPath = process.env.PATH;
      process.env.PATH = `${bin}${NodePath.delimiter}${previousPath ?? ""}`;

      const restorePath = () => {
        process.env.PATH = previousPath;
      };
      return Effect.gen(function* () {
        const store = yield* WorkspaceStore.WorkspaceStore;
        for (const name of Object.keys(paths)) yield* store.save(record(name));
        const service = yield* WorkspaceService.make;

        yield* service.autoUpdateFromBase;
        yield* service.autoUpdateFromBase;

        const merged = (name: string) => NodeFS.existsSync(NodePath.join(paths[name]!, "notes.md"));
        const pushedHead = (name: string) =>
          git(remote, "rev-parse", `fork/${name}`) === git(paths[name]!, "rev-parse", "HEAD");
        for (const name of ["oslo", "kyiv"]) {
          assert.isTrue(merged(name) && pushedHead(name), name);
        }
        assert.isTrue(merged("nice") && !pushedHead("nice"));
        assert.isTrue(merged("riga"));
        assert.equal(git(remote, "rev-parse", "fork/riga"), rigaPushed);
        for (const untouched of ["rome", "bern", "pisa", "vigo"]) {
          assert.isFalse(merged(untouched), untouched);
        }
        assert.isTrue((yield* service.list).every((workspace) => workspace.syncing === null));
        assert.equal(fixture.launches.length, 1);
        const [launch] = fixture.launches;
        assert.equal(launch?.interactionMode, "default");
        assert.equal(launch?.runtimeMode, "full-access");
        assert.deepEqual(launch?.workspaceStrategy, {
          type: "existing_worktree",
          worktreePath: paths.lima!,
          branch: "fork/lima",
        });
        assert.include(launch?.initialMessage?.text ?? "", "push the branch");

        fixture.shells.set("launched-1", {
          shell: { id: "launched-1", activeRunId: null, archivedAt: "2026-10-19T00:00:00.000Z" },
          archived: true,
        });
        commit(fixture.root, "t3.json", '{ "workspace": { "again": true } }\n');
        git(fixture.root, "push", "origin", "main");
        yield* service.autoUpdateFromBase;

        assert.equal(fixture.launches.length, 1);
        const reopened = fixture.dispatched.filter(
          (command) =>
            "threadId" in command &&
            command.threadId === "launched-1" &&
            (command.type === "thread.unarchive" || command.type === "message.dispatch"),
        );
        assert.deepEqual(
          reopened.map((command) => command.type),
          ["thread.unarchive", "message.dispatch"],
        );
        assert.include(
          reopened[1]?.type === "message.dispatch" ? reopened[1].text : "",
          "git merge --abort",
        );
      }).pipe(
        // The timing has its own test; here every sweep may merge.
        Effect.provideService(WorkspaceService.AutoMergeTiming, { behindForMs: 0, intervalMs: 0 }),
        Effect.ensuring(Effect.sync(restorePath)),
        Effect.scoped,
        Effect.provide(WorkspaceStore.layer.pipe(Layer.provideMerge(servicesLayer(fixture)))),
      );
    },
  );

  it.effect(
    "counts a stacked branch against its pull request's base, and pushes only a lone merge",
    () => {
      const fixture = makeFixture();
      const commit = (cwd: string, file: string, text: string) => {
        NodeFS.writeFileSync(NodePath.join(cwd, file), text);
        git(cwd, "add", file);
        git(cwd, "commit", "-m", `edit ${file}`);
      };
      const remote = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "fork-ws-origin-"));
      git(remote, "init", "--bare", "--initial-branch=main");
      git(fixture.root, "remote", "add", "origin", remote);
      git(fixture.root, "push", "origin", "main");
      git(fixture.root, "branch", "parent", "main");
      git(fixture.root, "push", "origin", "parent");
      const paths = Object.fromEntries(
        ["oslo", "lima"].map((name) => {
          const worktree = NodePath.join(fixture.root, name);
          git(fixture.root, "worktree", "add", "-b", `fork/${name}`, worktree, "parent");
          git(worktree, "push", "-u", "origin", "HEAD");
          return [name, worktree];
        }),
      );
      commit(paths.lima!, "wip.md", "wip\n");
      const parent = NodePath.join(fixture.root, "parent");
      git(fixture.root, "worktree", "add", parent, "parent");
      commit(parent, "parent-1.md", "1\n");
      commit(parent, "parent-2.md", "2\n");
      git(parent, "push", "origin", "parent");
      for (const file of ["main-1.md", "main-2.md", "main-3.md"]) commit(fixture.root, file, "x\n");
      git(fixture.root, "push", "origin", "main");
      const bin = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "fork-ws-gh-"));
      NodeFS.writeFileSync(
        NodePath.join(bin, "gh"),
        `#!/bin/sh\necho '{"state":"OPEN","isDraft":true,"mergedAt":null,"baseRefName":"parent"}'\n`,
        { mode: 0o755 },
      );
      const previousPath = process.env.PATH;
      process.env.PATH = `${bin}${NodePath.delimiter}${previousPath ?? ""}`;
      const restorePath = () => {
        process.env.PATH = previousPath;
      };
      return Effect.gen(function* () {
        const store = yield* WorkspaceStore.WorkspaceStore;
        for (const name of ["oslo", "lima"]) {
          yield* store.save(storedWorkspace(fixture, name, { worktreePath: paths[name]! }));
        }
        const service = yield* WorkspaceService.make;

        yield* service.autoUpdateFromBase;
        const oslo = (yield* service.list).find((workspace) => workspace.name === "oslo");
        assert.equal(oslo?.baseRef, "parent");
        assert.equal(oslo?.behindBy, 2);

        const pushed = yield* service.updateFromBase(WorkspaceId.make("ws-oslo"));
        assert.equal(pushed.outcome, "updated");
        assert.isTrue(pushed.pushed);
        assert.equal(git(remote, "rev-parse", "fork/oslo"), git(paths.oslo!, "rev-parse", "HEAD"));
        assert.isFalse(NodeFS.existsSync(NodePath.join(paths.oslo!, "main-1.md")));

        const held = yield* service.updateFromBase(WorkspaceId.make("ws-lima"));
        assert.equal(held.outcome, "updated");
        assert.isFalse(held.pushed);
        assert.notEqual(
          git(remote, "rev-parse", "fork/lima"),
          git(paths.lima!, "rev-parse", "HEAD"),
        );
      }).pipe(
        Effect.ensuring(Effect.sync(restorePath)),
        Effect.scoped,
        Effect.provide(WorkspaceStore.layer.pipe(Layer.provideMerge(servicesLayer(fixture)))),
      );
    },
  );

  it.effect(
    "rebases a stack layer onto its parent's pushed tip, through a rewrite and a squash merge, never the local parent",
    () => {
      const fixture = makeFixture();
      const commit = (cwd: string, file: string) => {
        NodeFS.writeFileSync(NodePath.join(cwd, file), `${file}\n`);
        git(cwd, "add", file);
        git(cwd, "commit", "-m", `edit ${file}`);
      };
      const has = (file: string) => NodeFS.existsSync(NodePath.join(lima, file));
      const remote = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "fork-ws-origin-"));
      git(remote, "init", "--bare", "--initial-branch=main");
      git(fixture.root, "remote", "add", "origin", remote);
      git(fixture.root, "push", "origin", "main");
      const lima = NodePath.join(fixture.root, "lima");
      const scratch = NodePath.join(fixture.root, "scratch");
      git(fixture.root, "worktree", "add", "-b", "auth", scratch, "main");
      commit(scratch, "auth.md");
      git(fixture.root, "push", "origin", "auth");
      git(fixture.root, "worktree", "remove", scratch);
      git(fixture.root, "worktree", "add", "-b", "api", lima, "auth");
      commit(lima, "api.md");
      git(lima, "push", "-u", "origin", "HEAD");
      commit(lima, "wip.md");
      const teammate = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "fork-ws-teammate-"));
      git(teammate, "clone", "--quiet", "--branch", "auth", remote, ".");
      git(teammate, "config", "user.email", "t@example.com");
      git(teammate, "config", "user.name", "Teammate");
      commit(teammate, "auth-2.md");
      git(teammate, "push", "origin", "auth");
      git(fixture.root, "worktree", "add", scratch, "auth");
      commit(scratch, "auth-unpushed.md");
      git(fixture.root, "worktree", "remove", scratch);
      commit(fixture.root, "main-1.md");
      git(fixture.root, "push", "origin", "main");
      git(fixture.root, "fetch", "origin");
      const localAuth = git(fixture.root, "rev-parse", "auth");
      const stackFile = NodePath.join(fixture.root, ".git", "gh-stack");
      const writeStack = (extra: string) =>
        NodeFS.writeFileSync(
          stackFile,
          JSON.stringify({
            schemaVersion: 1,
            note: extra,
            stacks: [
              { trunk: { branch: "main" }, branches: [{ branch: "auth" }, { branch: "api" }] },
            ],
          }),
        );
      writeStack("");
      const bin = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "fork-ws-gh-"));
      const merged = NodePath.join(bin, "merged");
      NodeFS.writeFileSync(
        NodePath.join(bin, "gh"),
        [
          "#!/bin/sh",
          'case "$1 $2" in',
          '  "stack view")',
          `    if [ -e "${merged}" ]; then state=true; else state=false; fi`,
          `    echo "{\\"trunk\\":\\"main\\",\\"branches\\":[{\\"name\\":\\"auth\\",\\"isMerged\\":$state,\\"pr\\":{\\"number\\":1,\\"state\\":\\"OPEN\\"}},{\\"name\\":\\"api\\",\\"isMerged\\":false,\\"pr\\":{\\"number\\":2,\\"state\\":\\"OPEN\\"}}]}" ;;`,
          `  "pr view") echo '{"number":2,"url":"https://github.com/o/r/pull/2","state":"OPEN","isDraft":false,"mergedAt":null,"baseRefName":"auth","headRefName":"api"}' ;;`,
          "  *) exit 1 ;;",
          "esac",
        ].join("\n"),
        { mode: 0o755 },
      );
      const previousPath = process.env.PATH;
      process.env.PATH = `${bin}${NodePath.delimiter}${previousPath ?? ""}`;
      const restorePath = () => {
        process.env.PATH = previousPath;
      };
      return Effect.gen(function* () {
        const store = yield* WorkspaceStore.WorkspaceStore;
        yield* store.save(storedWorkspace(fixture, "lima", { branch: "api", worktreePath: lima }));
        const service = yield* WorkspaceService.make;

        yield* service.autoUpdateFromBase;
        const layer = (yield* service.list).find((workspace) => workspace.name === "lima");
        assert.equal(layer?.baseRef, "auth");
        assert.isFalse(has("auth-2.md"));

        git(lima, "push");
        yield* service.autoUpdateFromBase;
        assert.isTrue(has("auth-2.md"));
        assert.isFalse(has("auth-unpushed.md"));
        assert.isFalse(has("main-1.md"));
        assert.equal(git(fixture.root, "rev-parse", "auth"), localAuth);
        assert.equal(git(remote, "rev-parse", "api"), git(lima, "rev-parse", "HEAD"));
        assert.equal(git(lima, "rev-list", "--merges", "--count", "HEAD"), "0");

        git(teammate, "fetch", "--quiet", "origin", "api");
        git(teammate, "checkout", "--quiet", "-B", "api", "origin/api");
        commit(teammate, "api-2.md");
        git(teammate, "push", "--quiet", "origin", "api");
        git(teammate, "checkout", "--quiet", "auth");
        git(teammate, "reset", "--hard", "HEAD~1");
        commit(teammate, "auth-3.md");
        git(teammate, "push", "--force", "origin", "auth");
        git(fixture.root, "fetch", "origin");
        yield* service.autoUpdateFromBase;
        assert.isTrue(has("auth-3.md"));
        assert.isTrue(has("api-2.md"));
        assert.isFalse(has("auth-2.md"));
        assert.equal(git(lima, "rev-list", "--count", "origin/auth..HEAD"), "3");
        assert.equal(git(remote, "rev-parse", "api"), git(lima, "rev-parse", "HEAD"));

        git(teammate, "fetch", "origin", "main");
        git(teammate, "checkout", "--quiet", "-B", "main", "origin/main");
        git(teammate, "merge", "--squash", "auth");
        git(teammate, "commit", "-m", "auth (#1)");
        git(teammate, "push", "origin", "main");
        NodeFS.writeFileSync(merged, "");
        writeStack("merged");
        git(fixture.root, "fetch", "origin");
        yield* service.autoUpdateFromBase;
        assert.equal(
          (yield* service.list).find((workspace) => workspace.name === "lima")?.baseRef,
          "main",
        );
        assert.isTrue(has("main-1.md"));
        assert.equal(git(lima, "rev-list", "--count", "origin/main..HEAD"), "3");
        assert.equal(git(remote, "rev-parse", "api"), git(lima, "rev-parse", "HEAD"));

        git(lima, "reset", "--hard", "HEAD~1");
        const dropped = git(lima, "rev-parse", "HEAD");
        const refused = yield* Effect.flip(service.updateFromBase(layer!.id));
        assert.equal(refused.reason, "invalid-state");
        assert.equal(git(lima, "rev-parse", "HEAD"), dropped);
      }).pipe(
        Effect.provideService(WorkspaceService.AutoMergeTiming, { behindForMs: 0, intervalMs: 0 }),
        Effect.ensuring(Effect.sync(restorePath)),
        Effect.scoped,
        Effect.provide(WorkspaceStore.layer.pipe(Layer.provideMerge(servicesLayer(fixture)))),
      );
    },
  );

  it.effect("never merges the target into a branch whose pull request just merged", () => {
    const fixture = makeFixture();
    const remote = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "fork-ws-origin-"));
    git(remote, "init", "--bare", "--initial-branch=main");
    git(fixture.root, "remote", "add", "origin", remote);
    git(fixture.root, "push", "origin", "main");
    const rio = NodePath.join(fixture.root, "rio");
    git(fixture.root, "worktree", "add", "-b", "fork/rio", rio, "main");
    git(rio, "push", "-u", "origin", "HEAD");
    const bin = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "fork-ws-gh-"));
    const mergedMarker = NodePath.join(bin, "merged");
    NodeFS.writeFileSync(
      NodePath.join(bin, "gh"),
      [
        "#!/bin/sh",
        `if [ -e "${mergedMarker}" ]; then`,
        `  echo '{"state":"MERGED","isDraft":false,"mergedAt":"2026-10-20T00:00:00Z","baseRefName":"main"}'`,
        "else",
        `  echo '{"state":"OPEN","isDraft":false,"mergedAt":null,"baseRefName":"main"}'`,
        "fi",
      ].join("\n"),
      { mode: 0o755 },
    );
    const previousPath = process.env.PATH;
    process.env.PATH = `${bin}${NodePath.delimiter}${previousPath ?? ""}`;
    const restorePath = () => {
      process.env.PATH = previousPath;
    };
    return Effect.gen(function* () {
      const store = yield* WorkspaceStore.WorkspaceStore;
      yield* store.save(storedWorkspace(fixture, "rio", { worktreePath: rio, behindBy: 0 }));
      const service = yield* WorkspaceService.make;
      // Seen open while up to date.
      yield* service.autoUpdateFromBase;

      // The merge lands on main, which now leads the branch by the merge itself.
      NodeFS.writeFileSync(mergedMarker, "");
      NodeFS.writeFileSync(NodePath.join(fixture.root, "merged.md"), "merged\n");
      git(fixture.root, "add", "merged.md");
      git(fixture.root, "commit", "-m", "Merge fork/rio");
      git(fixture.root, "push", "origin", "main");
      yield* service.autoUpdateFromBase;

      assert.isFalse(NodeFS.existsSync(NodePath.join(rio, "merged.md")));
      assert.notEqual(git(remote, "rev-parse", "fork/rio"), git(remote, "rev-parse", "main"));
    }).pipe(
      Effect.provideService(WorkspaceService.AutoMergeTiming, { behindForMs: 0, intervalMs: 0 }),
      Effect.ensuring(Effect.sync(restorePath)),
      Effect.scoped,
      Effect.provide(WorkspaceStore.layer.pipe(Layer.provideMerge(servicesLayer(fixture)))),
    );
  });

  it.effect(
    "folds repeated target merges into one, but never rewrites a merge it cannot push",
    () => {
      const fixture = makeFixture();
      const commit = (cwd: string, file: string) => {
        NodeFS.writeFileSync(NodePath.join(cwd, file), `${file}\n`);
        git(cwd, "add", file);
        git(cwd, "commit", "-m", `add ${file}`);
      };
      const remote = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "fork-ws-origin-"));
      git(remote, "init", "--bare", "--initial-branch=main");
      git(fixture.root, "remote", "add", "origin", remote);
      git(fixture.root, "push", "origin", "main");
      const rio = NodePath.join(fixture.root, "rio");
      git(fixture.root, "worktree", "add", "-b", "fork/rio", rio, "main");
      commit(rio, "feature.md");
      git(rio, "push", "-u", "origin", "HEAD");
      const feature = git(rio, "rev-parse", "HEAD");
      const bin = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "fork-ws-gh-"));
      NodeFS.writeFileSync(
        NodePath.join(bin, "gh"),
        `#!/bin/sh\necho '{"state":"OPEN","isDraft":false,"mergedAt":null,"baseRefName":"main"}'\n`,
        { mode: 0o755 },
      );
      const previousPath = process.env.PATH;
      process.env.PATH = `${bin}${NodePath.delimiter}${previousPath ?? ""}`;
      const restorePath = () => {
        process.env.PATH = previousPath;
      };
      const advanceMain = (file: string) => {
        commit(fixture.root, file);
        git(fixture.root, "push", "origin", "main");
      };
      const mergesOnBranch = () =>
        git(rio, "rev-list", "--merges", "origin/main..HEAD").split("\n");
      return Effect.gen(function* () {
        const store = yield* WorkspaceStore.WorkspaceStore;
        yield* store.save(storedWorkspace(fixture, "rio", { worktreePath: rio, behindBy: 0 }));
        const service = yield* WorkspaceService.make;

        advanceMain("first.md");
        assert.isTrue((yield* service.updateFromBase(WorkspaceId.make("ws-rio"))).pushed);
        advanceMain("second.md");
        assert.isTrue((yield* service.updateFromBase(WorkspaceId.make("ws-rio"))).pushed);

        assert.lengthOf(mergesOnBranch(), 1);
        assert.equal(git(rio, "rev-parse", "HEAD^1"), feature);
        assert.equal(git(rio, "rev-parse", "HEAD^2"), git(fixture.root, "rev-parse", "main"));
        assert.equal(git(remote, "rev-parse", "fork/rio"), git(rio, "rev-parse", "HEAD"));
        assert.isTrue(NodeFS.existsSync(NodePath.join(rio, "second.md")));

        const published = git(rio, "rev-parse", "HEAD");
        NodeFS.writeFileSync(NodePath.join(rio, "wip.md"), "wip\n");
        advanceMain("third.md");
        assert.isFalse((yield* service.updateFromBase(WorkspaceId.make("ws-rio"))).pushed);

        assert.lengthOf(mergesOnBranch(), 2);
        assert.equal(git(rio, "rev-parse", "HEAD^1"), published);
        assert.equal(git(remote, "rev-parse", "fork/rio"), published);
      }).pipe(
        Effect.ensuring(Effect.sync(restorePath)),
        Effect.scoped,
        Effect.provide(WorkspaceStore.layer.pipe(Layer.provideMerge(servicesLayer(fixture)))),
      );
    },
  );

  it.effect("fetches the target branch even when the remote deleted a workspace's branch", () => {
    const fixture = makeFixture();
    const remote = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "fork-ws-origin-"));
    git(remote, "init", "--bare", "--initial-branch=main");
    git(fixture.root, "remote", "add", "origin", remote);
    git(fixture.root, "push", "origin", "main");
    const paths = Object.fromEntries(
      ["oslo", "lima"].map((name) => {
        const worktree = NodePath.join(fixture.root, name);
        git(fixture.root, "worktree", "add", "-b", `fork/${name}`, worktree, "main");
        git(worktree, "push", "-u", "origin", "HEAD");
        return [name, worktree];
      }),
    );
    git(fixture.root, "push", "origin", "--delete", "fork/lima");
    const elsewhere = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "fork-ws-clone-"));
    git(elsewhere, "clone", "--quiet", remote, ".");
    for (const file of ["one.md", "two.md"]) {
      NodeFS.writeFileSync(NodePath.join(elsewhere, file), "x\n");
      git(elsewhere, "add", file);
      git(elsewhere, "-c", "user.name=T", "-c", "user.email=t@t", "commit", "-m", file);
    }
    git(elsewhere, "push", "origin", "main");
    const bin = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "fork-ws-gh-"));
    NodeFS.writeFileSync(NodePath.join(bin, "gh"), "#!/bin/sh\nexit 1\n", { mode: 0o755 });
    const previousPath = process.env.PATH;
    process.env.PATH = `${bin}${NodePath.delimiter}${previousPath ?? ""}`;
    const restorePath = () => {
      process.env.PATH = previousPath;
    };
    return Effect.gen(function* () {
      const store = yield* WorkspaceStore.WorkspaceStore;
      for (const name of ["oslo", "lima"]) {
        yield* store.save(storedWorkspace(fixture, name, { worktreePath: paths[name]! }));
      }
      const service = yield* WorkspaceService.make;

      for (const id of ["ws-oslo", "ws-lima"]) {
        yield* awaitWorkspace(
          service,
          (workspace) => workspace.id === id && workspace.behindBy === 2,
        );
      }
    }).pipe(
      Effect.ensuring(Effect.sync(restorePath)),
      Effect.scoped,
      Effect.provide(WorkspaceStore.layer.pipe(Layer.provideMerge(servicesLayer(fixture)))),
    );
  });

  it.effect(
    "reads every workspace's pull request in one GitHub call, never another owner's",
    () => {
      const fixture = makeFixture();
      const remotes = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "fork-ws-github-"));
      const origin = NodePath.join(remotes, "o", "r.git");
      NodeFS.mkdirSync(origin, { recursive: true });
      git(origin, "init", "--bare", "--initial-branch=main");
      git(fixture.root, "config", `url.${remotes}/.insteadOf`, "https://github.com/");
      git(fixture.root, "remote", "add", "origin", "https://github.com/o/r.git");
      git(fixture.root, "push", "origin", "main");
      const paths = Object.fromEntries(
        ["oslo", "zurich"].map((name) => {
          const worktree = NodePath.join(fixture.root, name);
          git(fixture.root, "worktree", "add", "-b", `fork/${name}`, worktree, "main");
          git(worktree, "push", "-u", "origin", "HEAD");
          return [name, worktree];
        }),
      );
      const node = (fields: Record<string, unknown>) => ({
        url: `https://github.com/o/r/pull/${String(fields.number)}`,
        isDraft: false,
        mergedAt: null,
        baseRefName: "main",
        isCrossRepository: false,
        closingIssuesReferences: { nodes: [] },
        ...fields,
      });
      const mergedInAnotherOwnersFork = node({
        number: 9,
        state: "MERGED",
        mergedAt: "2026-10-20T00:00:00Z",
        headRefName: "fork/oslo",
        isCrossRepository: true,
      });
      const nodes = [
        mergedInAnotherOwnersFork,
        node({ number: 7, state: "OPEN", headRefName: "fork/zurich" }),
      ];
      const answer = JSON.stringify({
        data: {
          repository: {
            defaultBranchRef: { name: "main" },
            h0: { nodes },
            h1: { nodes },
          },
        },
      });
      const bin = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "fork-ws-gh-"));
      const calls = NodePath.join(bin, "calls.log");
      NodeFS.writeFileSync(
        NodePath.join(bin, "gh"),
        [
          "#!/bin/sh",
          `echo "$1 $2" >> "${calls}"`,
          'case "$1 $2" in',
          '  "repo view") echo "https://github.com/o/r" ;;',
          '  "api graphql")',
          '    case "$*" in',
          `      *"pullRequests(headRefName"*) echo batch >> "${calls}"; echo '${answer}' ;;`,
          `      *) echo '{"data":{"repository":{}}}' ;;`,
          "    esac ;;",
          "  *) exit 1 ;;",
          "esac",
        ].join("\n"),
        { mode: 0o755 },
      );
      const previousPath = process.env.PATH;
      process.env.PATH = `${bin}${NodePath.delimiter}${previousPath ?? ""}`;
      const restorePath = () => {
        process.env.PATH = previousPath;
      };
      return Effect.gen(function* () {
        const store = yield* WorkspaceStore.WorkspaceStore;
        for (const name of ["oslo", "zurich"]) {
          yield* store.save(
            storedWorkspace(fixture, name, { worktreePath: paths[name]!, behindBy: 0 }),
          );
        }
        const service = yield* WorkspaceService.make;

        yield* awaitWorkspace(
          service,
          (workspace) => workspace.id === "ws-zurich" && workspace.pullRequest?.number === 7,
        );
        yield* service.autoUpdateFromBase;

        const oslo = (yield* service.list).find((workspace) => workspace.id === "ws-oslo");
        assert.equal(oslo?.status, "ready");
        assert.isNull(oslo?.pullRequest);
        const asked = NodeFS.readFileSync(calls, "utf8").split("\n");
        assert.notInclude(asked, "pr view");
        assert.equal(asked.filter((call) => call === "batch").length, 1);
      }).pipe(
        Effect.ensuring(Effect.sync(restorePath)),
        Effect.scoped,
        Effect.provide(WorkspaceStore.layer.pipe(Layer.provideMerge(servicesLayer(fixture)))),
      );
    },
  );

  it.live("settles its chats and archives itself once its pull request merges", () => {
    const fixture = makeFixture();
    const paths = Object.fromEntries(
      ["oslo", "lima"].map((name) => {
        const worktree = NodePath.join(fixture.root, name);
        git(fixture.root, "worktree", "add", "-b", `fork/${name}`, worktree, "main");
        return [name, worktree];
      }),
    );
    const record = (name: string) =>
      storedWorkspace(fixture, name, { worktreePath: paths[name]!, behindBy: 0 });
    fixture.threads = (["oslo", "lima"] as const).map(
      (name) =>
        ({
          id: ThreadId.make(`thread-${name}`),
          title: name,
          worktreePath: paths[name]!,
          activeRunId: null,
          archivedAt: null,
          settledAt: null,
          projectId: fixture.projectId,
          lineage: { relationshipToParent: null },
        }) as never,
    );
    const bin = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "fork-ws-gh-"));
    NodeFS.writeFileSync(
      NodePath.join(bin, "gh"),
      [
        "#!/bin/sh",
        // lima's branch is reused: its pull request merged before the workspace existed.
        'if [ "$(basename "$(pwd)")" = lima ]; then at=2026-10-01; else at=2026-10-20; fi',
        `echo "{\\"state\\":\\"MERGED\\",\\"isDraft\\":false,\\"mergedAt\\":\\"\${at}T00:00:00Z\\",\\"baseRefName\\":\\"main\\"}"`,
      ].join("\n"),
      { mode: 0o755 },
    );
    const previousPath = process.env.PATH;
    process.env.PATH = `${bin}${NodePath.delimiter}${previousPath ?? ""}`;
    const restorePath = () => {
      process.env.PATH = previousPath;
    };
    return Effect.gen(function* () {
      const store = yield* WorkspaceStore.WorkspaceStore;
      for (const name of ["oslo", "lima"]) yield* store.save(record(name));
      const service = yield* WorkspaceService.make;

      yield* service.autoUpdateFromBase;
      yield* awaitWorkspace(
        service,
        (workspace) => workspace.id === "ws-oslo" && workspace.status === "archived",
      );

      assert.isFalse(NodeFS.existsSync(paths.oslo!));
      assert.isTrue(NodeFS.existsSync(paths.lima!));
      assert.deepEqual(
        fixture.dispatched.map(
          (command) => `${command.type}:${"threadId" in command ? command.threadId : ""}`,
        ),
        ["thread.settle:thread-oslo", "thread.archive:thread-oslo"],
      );
    }).pipe(
      Effect.ensuring(Effect.sync(restorePath)),
      Effect.scoped,
      Effect.provide(WorkspaceStore.layer.pipe(Layer.provideMerge(servicesLayer(fixture)))),
    );
  });

  it.effect("refuses invalid stacked workspace parents synchronously before creating", () => {
    const fixture = makeFixture();
    const bin = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "fork-ws-gh-stack-reject-"));
    const modeFile = NodePath.join(bin, "mode");
    NodeFS.writeFileSync(
      NodePath.join(bin, "gh"),
      [
        "#!/bin/sh",
        `mode=$(cat "${modeFile}")`,
        'case "$1 $2" in',
        '  "stack --version")',
        '    if [ "$mode" = "old-version" ]; then echo "gh stack version 0.1.9"; else echo "gh stack version 0.2.1"; fi ;;',
        '  "pr view")',
        '    case "$mode" in',
        '      closed) echo \'{"state":"MERGED","isCrossRepository":false,"headRefName":"feat-a","baseRefName":"main"}\' ;;',
        '      fork) echo \'{"state":"OPEN","isCrossRepository":true,"headRefName":"feat-a","baseRefName":"main"}\' ;;',
        '      *) echo \'{"state":"OPEN","isCrossRepository":false,"headRefName":"feat-a","baseRefName":"main"}\' ;;',
        "    esac ;;",
        '  "repo view") echo "https://github.com/o/r" ;;',
        '  "api graphql")',
        '    case "$mode" in',
        '      github-above) echo \'{"data":{"repository":{"pr10":{"stack":{"number":1,"baseRefName":"main","entries":{"nodes":[{"position":1,"pullRequest":{"number":10,"state":"OPEN","isDraft":false,"headRefName":"feat-a"}},{"position":2,"pullRequest":{"number":11,"state":"OPEN","isDraft":false,"headRefName":"feat-b"}}]}}}}} }\' ;;',
        '      lower-local) echo \'{"data":{"repository":{"pr10":{"stack":{"number":1,"baseRefName":"main","entries":{"nodes":[{"position":1,"pullRequest":{"number":9,"state":"OPEN","isDraft":false,"headRefName":"feat-lower"}},{"position":2,"pullRequest":{"number":10,"state":"OPEN","isDraft":false,"headRefName":"feat-a"}}]}}}}} }\' ;;',
        '      *) echo \'{"data":{"repository":{"pr10":{"stack":null}}}}\' ;;',
        "    esac ;;",
        "  *) exit 1 ;;",
        "esac",
      ].join("\n"),
      { mode: 0o755 },
    );
    const previousPath = process.env.PATH;
    process.env.PATH = `${bin}${NodePath.delimiter}${previousPath ?? ""}`;
    const restorePath = () => {
      process.env.PATH = previousPath;
    };
    const stackFile = NodePath.join(fixture.root, ".git", "gh-stack");
    return Effect.gen(function* () {
      const service = yield* WorkspaceService.make;
      const tryCreate = () =>
        service
          .create({ projectId: fixture.projectId, checkout: { type: "stack", number: 10 } })
          .pipe(Effect.flip);

      NodeFS.writeFileSync(modeFile, "old-version");
      const oldVer = yield* tryCreate();
      assert.equal(oldVer.reason, "github-cli-unavailable");
      assert.include(oldVer.message, "0.2.0");

      NodeFS.writeFileSync(modeFile, "closed");
      const closed = yield* tryCreate();
      assert.equal(closed.reason, "invalid-state");
      assert.include(closed.message, "merged");

      NodeFS.writeFileSync(modeFile, "fork");
      const fork = yield* tryCreate();
      assert.equal(fork.reason, "invalid-state");
      assert.include(fork.message, "fork");

      // Parent in a local stack with another branch above it (even without a PR).
      NodeFS.writeFileSync(modeFile, "ok");
      NodeFS.writeFileSync(
        stackFile,
        JSON.stringify({
          schemaVersion: 1,
          stacks: [
            {
              trunk: { branch: "main" },
              branches: [{ branch: "feat-a" }, { branch: "feat-local-top" }],
            },
          ],
        }),
      );
      const nonTopLocal = yield* tryCreate();
      assert.equal(nonTopLocal.reason, "invalid-state");
      assert.include(nonTopLocal.message, "feat-local-top");
      NodeFS.unlinkSync(stackFile);

      // Parent has an open PR stacked on top of it on GitHub.
      NodeFS.writeFileSync(modeFile, "github-above");
      const githubAbove = yield* tryCreate();
      assert.equal(githubAbove.reason, "invalid-state");
      assert.include(githubAbove.message, "#11");

      // Parent is not in a local stack, but an open lower layer is.
      NodeFS.writeFileSync(modeFile, "lower-local");
      NodeFS.writeFileSync(
        stackFile,
        JSON.stringify({
          schemaVersion: 1,
          stacks: [{ trunk: { branch: "main" }, branches: [{ branch: "feat-lower" }] }],
        }),
      );
      const lowerLocal = yield* tryCreate();
      assert.equal(lowerLocal.reason, "invalid-state");
      assert.include(lowerLocal.message, "feat-lower");
      assert.lengthOf(yield* service.list, 0);
    }).pipe(
      Effect.ensuring(Effect.sync(restorePath)),
      Effect.scoped,
      Effect.provide(WorkspaceStore.layer.pipe(Layer.provideMerge(servicesLayer(fixture)))),
    );
  });

  it.live(
    "initializes a local stack from a GitHub-only stack, skips merged layers, and names the branch from the first message",
    () => {
      const fixture = makeFixture();
      const commit = (cwd: string, file: string) => {
        NodeFS.writeFileSync(NodePath.join(cwd, file), `${file}\n`);
        git(cwd, "add", file);
        git(cwd, "commit", "-m", `add ${file}`);
      };
      const remote = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "fork-ws-origin-"));
      git(remote, "init", "--bare", "--initial-branch=main");
      git(fixture.root, "remote", "add", "origin", remote);
      git(fixture.root, "push", "origin", "main");
      const scratch = NodePath.join(fixture.root, "scratch");
      git(fixture.root, "worktree", "add", "-b", "lower", scratch, "main");
      commit(scratch, "lower.md");
      git(scratch, "push", "origin", "lower");
      git(scratch, "checkout", "-b", "parent");
      commit(scratch, "parent.md");
      git(scratch, "push", "origin", "parent");
      git(fixture.root, "worktree", "remove", "--force", scratch);
      git(fixture.root, "branch", "-D", "lower", "parent");

      const bin = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "fork-ws-gh-stack-init-"));
      const callsFile = NodePath.join(bin, "calls.log");
      const stackFile = NodePath.join(fixture.root, ".git", "gh-stack");
      NodeFS.writeFileSync(
        NodePath.join(bin, "gh"),
        [
          "#!/bin/sh",
          'case "$1 $2" in',
          '  "stack --version") echo "gh stack version 0.2.1" ;;',
          '  "pr view") echo \'{"state":"OPEN","isCrossRepository":false,"headRefName":"parent","baseRefName":"lower"}\' ;;',
          '  "repo view") echo "https://github.com/o/r" ;;',
          '  "api graphql") echo \'{"data":{"repository":{"pr20":{"stack":{"number":4,"baseRefName":"main","entries":{"nodes":[{"position":1,"pullRequest":{"number":18,"state":"MERGED","isDraft":false,"headRefName":"merged-layer"}},{"position":2,"pullRequest":{"number":19,"state":"OPEN","isDraft":false,"headRefName":"lower"}},{"position":3,"pullRequest":{"number":20,"state":"OPEN","isDraft":false,"headRefName":"parent"}}]}}}}} }\' ;;',
          '  "stack init")',
          `    printf "%s|%s\\n" "$(pwd)" "$*" >> "${callsFile}"`,
          "    shift 2",
          '    trunk=""',
          '    if [ "$1" = "--base" ]; then trunk="$2"; shift 2; fi',
          `    node -e 'const fs=require("fs");const [f,t,...bs]=process.argv.slice(1);fs.writeFileSync(f,JSON.stringify({schemaVersion:1,stacks:[{trunk:{branch:t},branches:bs.map((b)=>({branch:b}))}]}));' "${stackFile}" "$trunk" "$@"`,
          "    ;;",
          '  "stack view")',
          '    echo \'{"trunk":"main","branches":[{"name":"lower","isMerged":false,"pr":{"number":19,"state":"OPEN"}},{"name":"parent","isMerged":false,"pr":{"number":20,"state":"OPEN"}},{"name":"fork/add-rate-limit","isMerged":false}]}\' ;;',
          "  *) exit 1 ;;",
          "esac",
        ].join("\n"),
        { mode: 0o755 },
      );
      const previousPath = process.env.PATH;
      process.env.PATH = `${bin}${NodePath.delimiter}${previousPath ?? ""}`;
      const restorePath = () => {
        process.env.PATH = previousPath;
      };
      fixture.branchNameReplies.push({ branch: "fork/add-rate-limit", inconclusive: false });
      return Effect.gen(function* () {
        const service = yield* WorkspaceService.make;
        const created = yield* service.create({
          projectId: fixture.projectId,
          setupThreadId: ThreadId.make("thread-stack-init"),
          checkout: { type: "stack", number: 20 },
          firstMessage: {
            text: "Add per-user rate limiting to the API endpoints",
            title: "Add per-user rate limiting",
            modelSelection: { instanceId: "codex", model: "gpt-5" } as never,
            runtimeMode: "full-access",
          },
        });
        assert.isNull(created.branch);
        assert.equal(created.baseRef, "parent");
        assert.equal(created.targetRef, "parent");

        const ready = yield* awaitWorkspace(
          service,
          (workspace) =>
            workspace.id === created.id && workspace.status === "ready" && !workspace.setupPending,
        );
        assert.equal(ready.branch, "fork/add-rate-limit");
        assert.equal(
          git(ready.worktreePath, "rev-parse", "--abbrev-ref", "HEAD"),
          "fork/add-rate-limit",
        );
        assert.equal(
          git(ready.worktreePath, "config", "branch.fork/add-rate-limit.t3-merge-base"),
          "parent",
        );
        assert.equal(ready.stack?.tracked, "local");
        assert.deepEqual(
          ready.stack?.layers.map((layer) => layer.branch),
          ["lower", "parent", "fork/add-rate-limit"],
        );
        assert.isTrue(
          fixture.dispatched.some(
            (cmd) =>
              cmd.type === "thread.metadata.update" &&
              cmd.threadId === "thread-stack-init" &&
              cmd.branch === "fork/add-rate-limit",
          ),
        );
        const [initCwd, initArgs] = NodeFS.readFileSync(callsFile, "utf8").trim().split("|");
        assert.equal(NodeFS.realpathSync(initCwd!), NodeFS.realpathSync(ready.worktreePath));
        assert.equal(initArgs, "stack init --base main lower parent fork/add-rate-limit");
      }).pipe(
        Effect.ensuring(Effect.sync(restorePath)),
        Effect.scoped,
        Effect.provide(WorkspaceStore.layer.pipe(Layer.provideMerge(servicesLayer(fixture)))),
      );
    },
  );

  it.live(
    "runs gh stack add in the parent's worktree when checked out, and cleans up and retries cleanly when not checked out",
    () => {
      const fixture = makeFixture();
      const commit = (cwd: string, file: string) => {
        NodeFS.writeFileSync(NodePath.join(cwd, file), `${file}\n`);
        git(cwd, "add", file);
        git(cwd, "commit", "-m", `add ${file}`);
      };
      const remote = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "fork-ws-origin-"));
      git(remote, "init", "--bare", "--initial-branch=main");
      git(fixture.root, "remote", "add", "origin", remote);
      git(fixture.root, "push", "origin", "main");

      // Parent branch `auth` in a local stack and checked out in worktree `parentWt`.
      const parentWt = NodePath.join(fixture.root, "parent-wt");
      git(fixture.root, "worktree", "add", "-b", "auth", parentWt, "main");
      commit(parentWt, "auth.md");
      git(parentWt, "push", "origin", "auth");

      const stackFile = NodePath.join(fixture.root, ".git", "gh-stack");
      NodeFS.writeFileSync(
        stackFile,
        JSON.stringify({
          schemaVersion: 1,
          stacks: [{ trunk: { branch: "main" }, branches: [{ branch: "auth" }] }],
        }),
      );

      const bin = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "fork-ws-gh-stack-add-"));
      const callsFile = NodePath.join(bin, "calls.log");
      const failAddMarker = NodePath.join(bin, "fail-add");
      NodeFS.writeFileSync(
        NodePath.join(bin, "gh"),
        [
          "#!/bin/sh",
          'case "$1 $2" in',
          '  "stack --version") echo "gh stack version 0.2.1" ;;',
          '  "pr view")',
          '    if [ "$3" = "31" ]; then',
          '      echo \'{"state":"OPEN","isCrossRepository":false,"headRefName":"auth","baseRefName":"main"}\'',
          "    else",
          '      echo \'{"state":"OPEN","isCrossRepository":false,"headRefName":"billing","baseRefName":"main"}\'',
          "    fi ;;",
          '  "repo view") echo "https://github.com/o/r" ;;',
          '  "api graphql") echo \'{"data":{"repository":{"pr31":{"stack":null},"pr32":{"stack":null}}}}\' ;;',
          '  "stack add")',
          `    printf "%s|%s\\n" "$(pwd)" "$*" >> "${callsFile}"`,
          `    if [ -e "${failAddMarker}" ]; then echo "simulated add failure" >&2; exit 1; fi`,
          "    parent=$(git symbolic-ref --quiet --short HEAD)",
          '    branch="$3"',
          '    if ! git rev-parse --verify --quiet "refs/heads/$branch" >/dev/null; then',
          '      git checkout -q -b "$branch"',
          "    fi",
          `    node -e 'const fs=require("fs");const [f,b,p]=process.argv.slice(1);const d=JSON.parse(fs.readFileSync(f,"utf8"));const s=d.stacks.find((x)=>x.branches.some((y)=>y.branch===p));if(s&&!s.branches.some((y)=>y.branch===b))s.branches.push({branch:b});fs.writeFileSync(f,JSON.stringify(d));' "${stackFile}" "$branch" "$parent"`,
          "    ;;",
          '  "stack view") echo \'{"trunk":"main","branches":[]}\' ;;',
          "  *) exit 1 ;;",
          "esac",
        ].join("\n"),
        { mode: 0o755 },
      );
      const previousPath = process.env.PATH;
      process.env.PATH = `${bin}${NodePath.delimiter}${previousPath ?? ""}`;
      const restorePath = () => {
        process.env.PATH = previousPath;
      };
      return Effect.gen(function* () {
        const service = yield* WorkspaceService.make;

        // 3b: parent checked out in `parentWt` -> `gh stack add` MUST run with cwd = parentWt.
        const first = yield* service.create({
          projectId: fixture.projectId,
          checkout: { type: "stack", number: 31 },
        });
        const firstReady = yield* awaitWorkspace(
          service,
          (workspace) =>
            workspace.id === first.id && workspace.status === "ready" && !workspace.setupPending,
        );
        assert.equal(firstReady.branch, `fork/${firstReady.name}`);
        assert.equal(git(parentWt, "rev-parse", "--abbrev-ref", "HEAD"), "auth");
        assert.equal(
          git(firstReady.worktreePath, "config", `branch.${firstReady.branch}.t3-merge-base`),
          "auth",
        );
        assert.equal(firstReady.stack?.tracked, "local");
        const [addCwd, addArgs] = NodeFS.readFileSync(callsFile, "utf8").trim().split("|");
        assert.equal(NodeFS.realpathSync(addCwd!), NodeFS.realpathSync(parentWt));
        assert.equal(addArgs, `stack add ${firstReady.branch}`);

        // 3c: parent `billing` in local stack and NOT checked out anywhere, strictly behind origin.
        const tempWt = NodePath.join(fixture.root, "temp-billing");
        git(fixture.root, "worktree", "add", "-b", "billing", tempWt, "main");
        commit(tempWt, "b1.md");
        git(tempWt, "push", "origin", "billing");
        const b1Sha = git(tempWt, "rev-parse", "HEAD");
        commit(tempWt, "b2.md");
        git(tempWt, "push", "origin", "billing");
        const b2Sha = git(tempWt, "rev-parse", "HEAD");
        git(fixture.root, "worktree", "remove", "--force", tempWt);
        git(fixture.root, "branch", "-f", "billing", b1Sha);
        const currentStack = JSON.parse(NodeFS.readFileSync(stackFile, "utf8")) as {
          schemaVersion: number;
          stacks: Array<{ trunk: { branch: string }; branches: Array<{ branch: string }> }>;
        };
        currentStack.stacks.push({ trunk: { branch: "main" }, branches: [{ branch: "billing" }] });
        NodeFS.writeFileSync(stackFile, JSON.stringify(currentStack));

        // First attempt fails `gh stack add`: worktree must be removed so `billing` is not left locked.
        NodeFS.writeFileSync(failAddMarker, "");
        fixture.branchNameReplies.push({ branch: "fork/invoice-pdf", inconclusive: false });
        const second = yield* service.create({
          projectId: fixture.projectId,
          checkout: { type: "stack", number: 32 },
          firstMessage: {
            text: "Generate PDF invoices for billing",
            title: "Generate PDF invoices",
            modelSelection: { instanceId: "codex", model: "gpt-5" } as never,
            runtimeMode: "full-access",
          },
        });
        const failed = yield* awaitWorkspace(
          service,
          (workspace) => workspace.id === second.id && workspace.status === "failed",
        );
        assert.equal(failed.branch, "fork/invoice-pdf");
        assert.isFalse(NodeFS.existsSync(failed.worktreePath));
        assert.equal(git(fixture.root, "rev-parse", "billing"), b2Sha);

        // Retry succeeds, reusing persisted `fork/invoice-pdf` without calling text generation again.
        NodeFS.unlinkSync(failAddMarker);
        const namedCountBeforeRetry = fixture.namedConversations.length;
        yield* service.retry(second.id);
        const secondReady = yield* awaitWorkspace(
          service,
          (workspace) =>
            workspace.id === second.id && workspace.status === "ready" && !workspace.setupPending,
        );
        assert.equal(fixture.namedConversations.length, namedCountBeforeRetry);
        assert.equal(secondReady.branch, "fork/invoice-pdf");
        assert.equal(
          git(secondReady.worktreePath, "rev-parse", "--abbrev-ref", "HEAD"),
          "fork/invoice-pdf",
        );
        assert.equal(git(secondReady.worktreePath, "rev-parse", "HEAD"), b2Sha);
        assert.equal(
          git(secondReady.worktreePath, "config", "branch.fork/invoice-pdf.t3-merge-base"),
          "billing",
        );
        assert.equal(secondReady.stack?.tracked, "local");
      }).pipe(
        Effect.ensuring(Effect.sync(restorePath)),
        Effect.scoped,
        Effect.provide(WorkspaceStore.layer.pipe(Layer.provideMerge(servicesLayer(fixture)))),
      );
    },
  );
});
