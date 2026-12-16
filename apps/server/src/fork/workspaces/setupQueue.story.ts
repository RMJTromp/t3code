import { assert, it } from "@effect/vitest";
import { ProviderInstanceId, WorkspaceId, type ThreadId } from "@t3tools/contracts";
import * as Effect from "effect/Effect";

import { Provider, Story, Thread } from "../../../testkit/story/Story.ts";
import type { CommandContext } from "../../../testkit/story/ThreadCommands.ts";
import { makeWorkspaceOwnershipRegistry, WorkspaceOwnership } from "./WorkspaceOwnership.ts";

const claudeModel = { instanceId: ProviderInstanceId.make("claude"), model: "claude-sonnet-5-5" };

const launchInWorktree = (threadId: ThreadId, text: string, worktreePath: string) => {
  const send = Thread.send(threadId, text);
  return {
    ...send,
    peerId: undefined,
    build: (ctx: CommandContext, id: ThreadId) =>
      send.build(ctx, id, id).pipe(
        Effect.map((command) => ({
          ...command,
          dispatchMode: {
            type: "defer_start" as const,
            workspaceStrategy: { type: "existing_worktree" as const, worktreePath },
          },
        })),
      ),
  };
};

it.effect("a first message waits in the queue, editable, until the workspace is set up", () => {
  const worktreePath = process.cwd();
  const registry = makeWorkspaceOwnershipRegistry();
  const workspaceId = WorkspaceId.make("ws-setup-queue");
  const setOwner = (setupPending: boolean) =>
    registry.set(workspaceId, [worktreePath], { workspaceId, status: "ready", setupPending });
  setOwner(true);
  const t1 = Thread.ref("setup-queue");
  const story = Story.make({
    name: "setup-queue",
    providers: { codex: { driver: "codex" }, claude: { driver: "claudeAgent" } },
  });

  return story(
    Story.when(Thread.create(t1, { worktreePath })),
    Story.when(launchInWorktree(t1, "typo", worktreePath)),
    Story.runs(t1, ["queued"]),
    Story.when(Thread.cancelQueued(t1)),
    Story.when(Thread.send(t1, "first")),
    Story.when(Thread.queue(t1, "second")),
    Story.when(Thread.startQueued(t1)),
    Story.when(Thread.editQueued(t1, 0, { text: "first, edited", modelSelection: claudeModel })),
    Story.runs(t1, ["cancelled", "queued", "queued"]),
    Story.projection(t1, (projection) => {
      assert.isEmpty(projection.turnItems);
      setOwner(false);
    }),
    Story.advance("1 second"),
    Story.turnStarts(t1, "first, edited", { provider: story.providers.claude }),
    Story.runs(t1, ["cancelled", "running", "queued"]),
    Story.emit(Provider.turnCompleted(t1)),
    Story.turnStarts(t1, /second/),
    Story.emit(Provider.turnCompleted(t1)),
    Story.runs(t1, ["cancelled", "completed", "completed"]),
  ).pipe(Effect.provideService(WorkspaceOwnership, registry));
});
