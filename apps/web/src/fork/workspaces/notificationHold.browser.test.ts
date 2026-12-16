import type { AnyRouter } from "@tanstack/react-router";
import { BearerConnectionTarget } from "@t3tools/client-runtime/connection";
import type { EnvironmentCatalogState } from "@t3tools/client-runtime/state/connections";
import { EnvironmentId } from "@t3tools/contracts";
import { DEFAULT_CLIENT_SETTINGS } from "@t3tools/contracts/settings";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Option from "effect/Option";
import { AsyncResult, AtomRegistry } from "effect/reactivity";
import { expect, it, vi } from "vite-plus/test";

import { fakeTimers, stubGlobal } from "../../../test/render";
import { startThreadNotifications } from "../../components/ThreadNotificationCoordinator";
import { RELEASED_COMPLETION_GRACE_MS } from "../../components/ThreadNotificationCoordinator.logic";
import {
  __resetClientSettingsPersistenceForTests,
  __setClientSettingsForTests,
} from "../../hooks/useSettings";
import { environmentCatalog } from "../../connection/catalog";
import { connectionAtomRuntime } from "../../connection/runtime";
import { environmentShell } from "../../state/shell";

const ENVIRONMENT_ID = EnvironmentId.make("one");

class TestNotification extends EventTarget {
  static permission = "granted";
  static sent: TestNotification[] = [];
  close = vi.fn();
  get tag() {
    return this.options.tag ?? "";
  }
  constructor(
    readonly title: string,
    readonly options: NotificationOptions,
  ) {
    super();
    TestNotification.sent.push(this);
  }
}

const SHELL_NOW = DateTime.makeUnsafe("2026-09-13T07:00:00.000Z");

function makeShell(
  overrides: {
    id?: string;
    title?: string;
    status?: "running" | "completed";
    turnId?: string;
    completedAt?: string | null;
    parentThreadId?: string | null;
    relationshipToParent?: "subagent" | null;
    delegatedFrom?: { environmentId: string; threadId: string };
    pendingGuestMessageCount?: number;
    pendingApprovalId?: string | null;
    pendingBackgroundTasks?: ReadonlyArray<{
      taskId: string;
      kind: "command" | "monitor" | "subagent" | "background_task";
      awaited?: true;
    }>;
  } = {},
) {
  const id = overrides.id ?? "main";
  const status = overrides.status ?? "running";
  return {
    id,
    projectId: "project",
    title: overrides.title ?? "Main chat",
    providerInstanceId: "codex",
    modelSelection: { instanceId: "codex", model: "gpt-5.4" },
    runtimeMode: "full-access",
    interactionMode: "default",
    branch: null,
    worktreePath: null,
    activeProviderThreadId: null,
    lineage: {
      rootThreadId: overrides.parentThreadId ?? id,
      parentThreadId: overrides.parentThreadId ?? null,
      relationshipToParent: overrides.relationshipToParent ?? null,
    },
    ...(overrides.delegatedFrom ? { delegatedFrom: overrides.delegatedFrom } : {}),
    forkedFrom: null,
    createdBy: "user",
    creationSource: "web",
    latestRunId: overrides.turnId ?? "turn-1",
    activeRunId: status === "running" ? (overrides.turnId ?? "turn-1") : null,
    activityRunStatus: status === "running" ? "running" : null,
    status,
    pendingRuntimeRequest:
      overrides.pendingApprovalId != null
        ? { id: overrides.pendingApprovalId, kind: "command", createdAt: SHELL_NOW }
        : null,
    pendingGuestMessageCount: overrides.pendingGuestMessageCount ?? 0,
    latestVisibleMessage: null,
    latestUserMessageAt: null,
    hasActionableProposedPlan: false,
    pendingBackgroundTasks: overrides.pendingBackgroundTasks ?? [],
    itemCount: 1,
    visibleItemCount: 1,
    createdAt: SHELL_NOW,
    updatedAt: SHELL_NOW,
    archivedAt: null,
    settledOverride: null,
    settledAt: null,
    unsettledAt: null,
    snoozedUntil: null,
    snoozedAt: null,
    pinnedAt: null,
    pinOrderKey: null,
    activeOrderKey: null,
    lastVisitedAt: null,
    deletedAt: null,
    latestRunRequestedAt: SHELL_NOW,
    latestRunStartedAt: SHELL_NOW,
    latestRunCompletedAt:
      overrides.completedAt != null ? DateTime.makeUnsafe(overrides.completedAt) : null,
  };
}

const live = (...threads: ReturnType<typeof makeShell>[]) =>
  ({ status: "live", snapshot: Option.some({ threads }) }) as never;

function setup(...initialThreads: ReturnType<typeof makeShell>[]) {
  const stack = new DisposableStack();
  TestNotification.sent = [];
  __setClientSettingsForTests({
    ...DEFAULT_CLIENT_SETTINGS,
    notificationMode: "notifications",
    inAppNotificationsEnabled: false,
  });
  stack.defer(__resetClientSettingsPersistenceForTests);
  const registry = AtomRegistry.make({
    initialValues: [
      [
        connectionAtomRuntime,
        AsyncResult.success(Context.empty() as never),
        { skipInitialRun: true },
      ],
      [
        environmentCatalog.catalogAtom,
        AsyncResult.success({
          isReady: true,
          entries: new Map([
            [
              ENVIRONMENT_ID,
              {
                target: new BearerConnectionTarget({
                  environmentId: ENVIRONMENT_ID,
                  connectionId: ENVIRONMENT_ID,
                  label: ENVIRONMENT_ID,
                }),
                profile: Option.none(),
                enabled: true,
              },
            ],
          ]),
        } satisfies EnvironmentCatalogState),
        { skipInitialRun: true },
      ],
    ],
  });
  stack.defer(() => registry.dispose());
  const showThreads = (...threads: ReturnType<typeof makeShell>[]) =>
    registry
      .ensureNode(environmentShell.stateValueAtom(ENVIRONMENT_ID))
      .setInitialValue(live(...threads));
  showThreads(...(initialThreads.length > 0 ? initialThreads : [makeShell()]));
  stack.use(stubGlobal("Notification", TestNotification));
  const hasFocus = vi.spyOn(document, "hasFocus").mockReturnValue(false);
  stack.defer(() => hasFocus.mockRestore());
  const router = {
    state: { matches: [] },
    subscribe: () => () => {},
    navigate: () => Promise.resolve(),
  } as unknown as AnyRouter;
  stack.defer(startThreadNotifications(registry, router));
  return { showThreads, [Symbol.dispose]: () => stack.dispose() };
}

it("does not notify while waiting on a background command, across the wake handoff, or if the command ends without waking", async () => {
  using app = setup();
  using _timers = fakeTimers();

  // Turn 1 finishes while a background command is still running.
  app.showThreads(
    makeShell({
      status: "completed",
      turnId: "turn-1",
      completedAt: "2026-09-13T07:01:00.000Z",
      pendingBackgroundTasks: [{ taskId: "cmd-1", kind: "command" }],
    }),
  );
  await vi.advanceTimersByTimeAsync(0);
  expect(TestNotification.sent).toHaveLength(0);

  // Command clears with no wake run: turn 1 still does not notify even past the grace window.
  app.showThreads(
    makeShell({
      status: "completed",
      turnId: "turn-1",
      completedAt: "2026-09-13T07:01:00.000Z",
      pendingBackgroundTasks: [],
    }),
  );
  await vi.advanceTimersByTimeAsync(RELEASED_COMPLETION_GRACE_MS + 1_000);
  expect(TestNotification.sent).toHaveLength(0);

  // Main agent wakes up and finishes its final turn: notifies once.
  app.showThreads(makeShell({ status: "running", turnId: "turn-2" }));
  app.showThreads(
    makeShell({
      status: "completed",
      turnId: "turn-2",
      completedAt: "2026-09-13T07:02:00.000Z",
    }),
  );
  await vi.waitFor(() => expect(TestNotification.sent).toHaveLength(1));
  expect(TestNotification.sent.map((n) => n.title)).toEqual(["Thread completed"]);
});

it("never fires a stale notification when a thread was already held at launch or blocked by a guest request during release", async () => {
  const heldAtLaunch = makeShell({
    status: "completed",
    turnId: "turn-old",
    completedAt: "2026-09-13T06:55:00.000Z",
    pendingBackgroundTasks: [{ taskId: "dev", kind: "command" }],
  });
  using app = setup(heldAtLaunch);
  using _timers = fakeTimers();

  // Background command clears while a guest request briefly changes status, then clears.
  app.showThreads(
    makeShell({
      status: "completed",
      turnId: "turn-old",
      completedAt: "2026-09-13T06:55:00.000Z",
      pendingGuestMessageCount: 1,
    }),
  );
  app.showThreads(
    makeShell({
      status: "completed",
      turnId: "turn-old",
      completedAt: "2026-09-13T06:55:00.000Z",
      pendingGuestMessageCount: 0,
    }),
  );
  await vi.advanceTimersByTimeAsync(RELEASED_COMPLETION_GRACE_MS + 1_000);
  expect(TestNotification.sent.map((n) => n.title)).toEqual(["Guest request"]);
});

it("holds parent completion for busy subagents and suppresses remote delegated completions without dropping approvals", async () => {
  using app = setup();
  using _timers = fakeTimers();

  const parentDone = makeShell({
    id: "main",
    status: "completed",
    turnId: "turn-1",
    completedAt: "2026-09-13T07:01:00.000Z",
  });
  const runningChild = makeShell({
    id: "sub-1",
    parentThreadId: "main",
    relationshipToParent: "subagent",
    status: "running",
  });
  const remoteChildRunning = makeShell({
    id: "remote-1",
    delegatedFrom: { environmentId: "other-env", threadId: "other-parent" },
    status: "running",
  });

  app.showThreads(parentDone, runningChild, remoteChildRunning);
  await vi.advanceTimersByTimeAsync(0);
  expect(TestNotification.sent).toHaveLength(0);

  // Unlisted remote delegated child asks for approval: approval alert still fires.
  app.showThreads(
    parentDone,
    runningChild,
    makeShell({
      id: "remote-1",
      delegatedFrom: { environmentId: "other-env", threadId: "other-parent" },
      status: "running",
      pendingApprovalId: "req-remote-1",
    }),
  );
  await vi.waitFor(() => expect(TestNotification.sent).toHaveLength(1));
  expect(TestNotification.sent.map((n) => n.title)).toEqual(["Approval needed"]);

  // Both subagents finish; neither triggers a completion notification.
  app.showThreads(
    parentDone,
    makeShell({
      id: "sub-1",
      parentThreadId: "main",
      relationshipToParent: "subagent",
      status: "completed",
      completedAt: "2026-09-13T07:01:30.000Z",
    }),
    makeShell({
      id: "remote-1",
      delegatedFrom: { environmentId: "other-env", threadId: "other-parent" },
      status: "completed",
      completedAt: "2026-09-13T07:01:30.000Z",
    }),
  );
  await vi.advanceTimersByTimeAsync(300);
  expect(TestNotification.sent.map((n) => n.title)).toEqual(["Approval needed"]);

  // Parent wakes up and produces its final response.
  app.showThreads(makeShell({ id: "main", status: "running", turnId: "turn-2" }));
  app.showThreads(
    makeShell({
      id: "main",
      status: "completed",
      turnId: "turn-2",
      completedAt: "2026-09-13T07:02:00.000Z",
    }),
  );
  await vi.waitFor(() => expect(TestNotification.sent).toHaveLength(2));
  expect(TestNotification.sent.map((n) => n.title)).toEqual([
    "Approval needed",
    "Thread completed",
  ]);
});
