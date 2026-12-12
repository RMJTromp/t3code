import type { AnyRouter } from "@tanstack/react-router";
import { EnvironmentId } from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Option from "effect/Option";
import { Atom, AtomRegistry } from "effect/reactivity";
import { expect, it, vi } from "vite-plus/test";

import { fakeTimers, stubGlobal } from "../../../test/render";
import { RELEASED_COMPLETION_GRACE_MS } from "../../components/ThreadNotificationCoordinator.logic";

const state = vi.hoisted(() => ({
  mode: "notifications-and-sound",
  inApp: false,
  toast: vi.fn(),
  closeToast: vi.fn(),
  shells: null as unknown as { set: (id: string, value: unknown) => void },
  navigate: vi.fn(),
  sound: vi.fn(),
  unlock: vi.fn(),
  badge: vi.fn(),
}));
vi.mock(import("../../components/ui/toast"), async (original) => {
  const actual = await original();
  return {
    ...actual,
    toastManager: {
      ...actual.toastManager,
      add: state.toast as never,
      close: state.closeToast as never,
    },
  };
});
vi.mock(import("../../state/shell"), async (original) => {
  const actual = await original();
  return {
    ...actual,
    environmentShell: {
      ...actual.environmentShell,
      stateValueAtom: ((id: string) => shellAtom(id)) as never,
    },
  };
});
vi.mock(import("../../state/presentation"), async (original) => {
  const actual = await original();
  return {
    ...actual,
    environmentSummaries: {
      ...actual.environmentSummaries,
      get environmentIdsAtom() {
        return environmentIdsAtom as never;
      },
    },
  };
});
vi.mock(import("../../state/threads"), async (original) => {
  const actual = await original();
  return {
    ...actual,
    environmentThreadShells: {
      ...actual.environmentThreadShells,
      pendingSubagentRequestsAtom: (() => noRequestsAtom) as never,
      get delegatedUnderParentAtom() {
        return noDelegatedAtom as never;
      },
    },
  };
});
vi.mock(import("../../hooks/useSettings"), async (original) => ({
  ...(await original()),
  subscribeClientSettings: (() => () => {}) as never,
  getClientSettings: (() => ({
    notificationMode: state.mode,
    inAppNotificationsEnabled: state.inApp,
  })) as never,
}));
vi.mock(import("../../threadNotifications"), async (original) => ({
  ...(await original()),
  playNotificationSound: state.sound,
  unlockNotificationAudio: state.unlock,
  setNotificationBadge: state.badge,
}));

import { startThreadNotifications } from "../../components/ThreadNotificationCoordinator";

let registry: AtomRegistry.AtomRegistry;
const shellAtom = Atom.family((_id: string) => Atom.make<unknown>(null));
const environmentIdsAtom = Atom.make<ReadonlyArray<string>>([]);
const noRequestsAtom = Atom.make(new Map());
const noDelegatedAtom = Atom.make<ReadonlySet<string>>(new Set<string>());
state.shells = { set: (id, value) => registry.set(shellAtom(id), value) };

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

const live = (...threads: ReturnType<typeof makeShell>[]) => ({
  status: "live",
  snapshot: Option.some({ threads }),
});

function setup(...initialThreads: ReturnType<typeof makeShell>[]) {
  const stack = new DisposableStack();
  TestNotification.sent = [];
  state.sound.mockReset();
  state.badge.mockReset();
  const testRegistry = AtomRegistry.make();
  registry = testRegistry;
  stack.defer(() => testRegistry.dispose());
  testRegistry.set(environmentIdsAtom, [EnvironmentId.make("one")]);
  testRegistry.set(
    shellAtom("one"),
    live(...(initialThreads.length > 0 ? initialThreads : [makeShell()])),
  );
  stack.use(stubGlobal("Notification", TestNotification));
  const hasFocus = vi.spyOn(document, "hasFocus").mockReturnValue(false);
  stack.defer(() => hasFocus.mockRestore());
  const router = {
    state: { matches: [] },
    subscribe: () => () => {},
    navigate: state.navigate,
  } as unknown as AnyRouter;
  stack.defer(startThreadNotifications(testRegistry, router));
  return {
    [Symbol.dispose]: () => stack.dispose(),
  };
}

it("does not notify while waiting on a background command, across the wake handoff, or if the command ends without waking", () => {
  using _app = setup();
  using _timers = fakeTimers();

  // Turn 1 finishes while a background command is still running.
  state.shells.set(
    "one",
    live(
      makeShell({
        status: "completed",
        turnId: "turn-1",
        completedAt: "2026-09-13T07:01:00.000Z",
        pendingBackgroundTasks: [{ taskId: "cmd-1", kind: "command" }],
      }),
    ),
  );
  expect(TestNotification.sent).toHaveLength(0);
  expect(state.sound).not.toHaveBeenCalled();

  // Command clears with no wake run: turn 1 still does not notify even past the grace window.
  state.shells.set(
    "one",
    live(
      makeShell({
        status: "completed",
        turnId: "turn-1",
        completedAt: "2026-09-13T07:01:00.000Z",
        pendingBackgroundTasks: [],
      }),
    ),
  );
  vi.advanceTimersByTime(RELEASED_COMPLETION_GRACE_MS + 1_000);
  expect(TestNotification.sent).toHaveLength(0);

  // Main agent wakes up and finishes its final turn: notifies once.
  state.shells.set("one", live(makeShell({ status: "running", turnId: "turn-2" })));
  state.shells.set(
    "one",
    live(
      makeShell({
        status: "completed",
        turnId: "turn-2",
        completedAt: "2026-09-13T07:02:00.000Z",
      }),
    ),
  );
  expect(TestNotification.sent.map((n) => n.title)).toEqual(["Thread completed"]);
  expect(state.sound).toHaveBeenCalledTimes(1);
});

it("never fires a stale notification when a thread was already held at launch or blocked by a guest request during release", () => {
  const heldAtLaunch = makeShell({
    status: "completed",
    turnId: "turn-old",
    completedAt: "2026-09-13T06:55:00.000Z",
    pendingBackgroundTasks: [{ taskId: "dev", kind: "command" }],
  });
  using _app = setup(heldAtLaunch);
  using _timers = fakeTimers();

  // Background command clears while a guest request briefly changes status, then clears.
  state.shells.set(
    "one",
    live(
      makeShell({
        status: "completed",
        turnId: "turn-old",
        completedAt: "2026-09-13T06:55:00.000Z",
        pendingGuestMessageCount: 1,
      }),
    ),
  );
  state.shells.set(
    "one",
    live(
      makeShell({
        status: "completed",
        turnId: "turn-old",
        completedAt: "2026-09-13T06:55:00.000Z",
        pendingGuestMessageCount: 0,
      }),
    ),
  );
  vi.advanceTimersByTime(RELEASED_COMPLETION_GRACE_MS + 1_000);
  expect(TestNotification.sent.map((n) => n.title)).toEqual(["Guest request"]);
});

it("holds parent completion for busy subagents and suppresses remote delegated completions without dropping approvals", () => {
  using _app = setup();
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

  state.shells.set("one", live(parentDone, runningChild, remoteChildRunning));
  expect(TestNotification.sent).toHaveLength(0);

  // Unlisted remote delegated child asks for approval: approval alert still fires.
  state.shells.set(
    "one",
    live(
      parentDone,
      runningChild,
      makeShell({
        id: "remote-1",
        delegatedFrom: { environmentId: "other-env", threadId: "other-parent" },
        status: "running",
        pendingApprovalId: "req-remote-1",
      }),
    ),
  );
  expect(TestNotification.sent.map((n) => n.title)).toEqual(["Approval needed"]);

  // Both subagents finish; neither triggers a completion notification.
  state.shells.set(
    "one",
    live(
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
    ),
  );
  vi.advanceTimersByTime(300);
  expect(TestNotification.sent.map((n) => n.title)).toEqual(["Approval needed"]);

  // Parent wakes up and produces its final response.
  state.shells.set("one", live(makeShell({ id: "main", status: "running", turnId: "turn-2" })));
  state.shells.set(
    "one",
    live(
      makeShell({
        id: "main",
        status: "completed",
        turnId: "turn-2",
        completedAt: "2026-09-13T07:02:00.000Z",
      }),
    ),
  );
  expect(TestNotification.sent.map((n) => n.title)).toEqual([
    "Approval needed",
    "Thread completed",
  ]);
});
