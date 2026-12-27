import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import { issueBucket, ProjectId, type IssueDetail, type IssueState } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import * as IssueService from "../../issue/IssueService.ts";
import * as SqlitePersistence from "../../persistence/Sqlite.ts";
import * as ProcessRunner from "../../processRunner.ts";
import * as ProjectService from "../../project/ProjectService.ts";
import * as WorkspaceStore from "../workspaces/WorkspaceStore.ts";
import * as InboxService from "./InboxService.ts";

const open = (name: string): IssueState => ({ category: "open", name });
const CLOSED: IssueState = { category: "closed", name: "Done", closeReason: "completed" };
const projectId = ProjectId.make("project-1");
const actor = (login: string) => ({ login, name: null, avatarUrl: null });

describe("issueBucket", () => {
  const bucket = (
    issueState: IssueState,
    options: { workspace?: boolean; pulls?: ReadonlyArray<{ isDraft: boolean }> } = {},
  ) =>
    issueBucket(
      { state: issueState.category, issueState, closingPullRequests: options.pulls ?? [] },
      options.workspace ?? false,
    );

  it("keeps finished and in-review work out of the way, even with a live workspace", () => {
    assert.equal(bucket(CLOSED, { workspace: true }), "done");
    assert.equal(bucket(open("In review"), { workspace: true }), "done");
  });

  it("shows work with a live workspace as in progress while GitHub still says Todo", () => {
    assert.equal(bucket(open("Todo"), { workspace: true }), "inProgress");
    assert.equal(bucket(open("Todo")), "open");
    assert.equal(bucket(open("Backlog")), "open");
    assert.equal(bucket(open("In progress")), "inProgress");
  });

  it("follows the pull request of an issue that never had a status", () => {
    assert.equal(bucket(open("Open")), "open");
    assert.equal(bucket(open("Open"), { pulls: [{ isDraft: true }] }), "inProgress");
    assert.equal(bucket(open("Open"), { pulls: [{ isDraft: false }] }), "done");
  });
});

describe("InboxService issue moves", () => {
  const move = (
    operation: "startIssue" | "returnIssue",
    issue: Pick<IssueDetail, "state"> &
      Partial<Pick<IssueDetail, "author" | "assignees" | "linkedPullRequests">>,
  ) => {
    const writes: Array<string> = [];
    const detail = {
      author: actor("teammate"),
      assignees: [],
      linkedPullRequests: [],
      viewer: "me",
      viewerPermissions: { setState: true },
      states: ["Todo", "In progress", "In review"].map(open),
      ...issue,
    };
    return Effect.gen(function* () {
      const inbox = yield* InboxService.InboxService;
      const outcome = yield* inbox[operation]({ projectId, number: 7 });
      return { outcome, writes };
    }).pipe(
      Effect.provide(InboxService.layer),
      Effect.provideService(IssueService.IssueService, {
        detail: () => Effect.succeed(detail),
        setState: ({ key, scope, state }: { key: string; scope: string; state: string }) =>
          Effect.sync(() => writes.push(`${scope}#${key} ${state}`)),
        update: ({ assignees }: { assignees: ReadonlyArray<string> }) =>
          Effect.sync(() => writes.push(`assign ${assignees.join(",")}`)),
      } as never),
      Effect.provideService(ProjectService.ProjectService, {
        getById: () => Effect.succeedSome({ workspaceRoot: "/repo" }),
        listPage: () => Effect.succeed({ projects: [], nextCursor: null }),
      } as never),
      Effect.provideService(ProcessRunner.ProcessRunner, {
        run: () =>
          Effect.succeed({
            code: 0,
            stdout: '{"nameWithOwner":"acme/app","url":"https://github.com/acme/app"}',
            stderr: "",
          }),
      } as never),
      Effect.provide(
        WorkspaceStore.layer.pipe(
          Layer.provideMerge(SqlitePersistence.layerMemory),
          Layer.provide(NodeServices.layer),
        ),
      ),
    );
  };

  const start = (issue: Parameters<typeof move>[1]) => move("startIssue", issue);
  const pullRequest = {
    repository: "acme/app",
    number: 9,
    title: "Fix",
    url: "https://github.com/acme/app/pull/9",
    state: "open" as const,
    isDraft: false,
    closesIssue: true,
  };

  it.effect("takes the viewer's own unassigned issue and leaves everyone else's unassigned", () =>
    Effect.gen(function* () {
      const own = yield* start({ state: open("Backlog"), author: actor("Me") });
      assert.deepEqual(own, {
        outcome: "moved",
        writes: ["acme/app#7 In progress", "assign me"],
      });
      const teammates = yield* start({ state: open("Todo") });
      assert.deepEqual(teammates.writes, ["acme/app#7 In progress"]);
      const assigned = yield* start({
        state: open("Todo"),
        author: actor("me"),
        assignees: [actor("teammate")],
      });
      assert.deepEqual(assigned.writes, ["acme/app#7 In progress"]);
    }),
  );

  it.effect("never moves an issue backwards or reopens it", () =>
    Effect.gen(function* () {
      for (const issue of [
        { state: open("In progress") },
        { state: open("In review") },
        { state: CLOSED },
        { state: open("Open"), linkedPullRequests: [pullRequest] },
      ]) {
        assert.deepEqual(yield* start(issue), { outcome: "unchanged", writes: [] });
      }
    }),
  );

  it.effect("returns only an issue that is in progress with no pull request to finish it", () =>
    Effect.gen(function* () {
      assert.deepEqual(yield* move("returnIssue", { state: open("In progress") }), {
        outcome: "moved",
        writes: ["acme/app#7 Todo"],
      });
      for (const issue of [
        { state: open("Backlog") },
        { state: open("In review") },
        { state: CLOSED },
        {
          state: open("In progress"),
          linkedPullRequests: [{ ...pullRequest, isDraft: true }],
        },
      ]) {
        assert.deepEqual(yield* move("returnIssue", issue), { outcome: "unchanged", writes: [] });
      }
    }),
  );
});

describe("InboxService closing references", () => {
  const ISSUE = "I_7";
  const ids = (present: boolean) => ({ nodes: present ? [{ id: ISSUE }] : [] });
  const run = (
    operation: "addClosingReference" | "removeClosingReference",
    pullRequest: { state: string; closes: boolean; linkedByHand: boolean },
  ) => {
    const mutations: Array<string> = [];
    const answer = (args: ReadonlyArray<string>) => {
      if (args[0] === "repo")
        return '{"nameWithOwner":"acme/app","url":"https://github.com/acme/app"}';
      if (args[0] === "api" && args[1] === "user") return "me";
      const query = args.find((arg) => arg.startsWith("query=")) ?? "";
      if (query.startsWith("query=mutation")) {
        mutations.push(/(add|remove)CloseIssueReferences/.exec(query)?.[0] ?? query);
        return '{"data":{"done":{"clientMutationId":null}}}';
      }
      return JSON.stringify({
        data: {
          repository: { issue: { id: ISSUE } },
          resource: {
            id: "PR_9",
            state: pullRequest.state,
            all: ids(pullRequest.closes),
            manual: ids(pullRequest.linkedByHand),
          },
        },
      });
    };
    return Effect.gen(function* () {
      const inbox = yield* InboxService.InboxService;
      const outcome = yield* inbox[operation]({
        projectId,
        number: 7,
        pullRequestUrl: "https://github.com/acme/app/pull/9",
      });
      return { outcome, mutations };
    }).pipe(
      Effect.provide(InboxService.layer),
      Effect.provideService(ProjectService.ProjectService, {
        getById: () => Effect.succeedSome({ workspaceRoot: "/repo" }),
        listPage: () => Effect.succeed({ projects: [], nextCursor: null }),
      } as never),
      Effect.provideService(ProcessRunner.ProcessRunner, {
        run: ({ args }: { args: ReadonlyArray<string> }) =>
          Effect.succeed({ code: 0, stdout: answer(args), stderr: "" }),
      } as never),
      Effect.provide(
        WorkspaceStore.layer.pipe(
          Layer.provideMerge(SqlitePersistence.layerMemory),
          Layer.provide(NodeServices.layer),
        ),
      ),
    );
  };

  it.effect("writes only a manual link of its own, and only on an open pull request", () =>
    Effect.gen(function* () {
      const open = { state: "OPEN", closes: false, linkedByHand: false };
      assert.deepEqual(yield* run("addClosingReference", open), {
        outcome: "added",
        mutations: ["addCloseIssueReferences"],
      });
      assert.deepEqual(
        yield* run("removeClosingReference", { ...open, closes: true, linkedByHand: true }),
        {
          outcome: "removed",
          mutations: ["removeCloseIssueReferences"],
        },
      );
      for (const [operation, pullRequest] of [
        ["addClosingReference", { ...open, closes: true }],
        ["addClosingReference", { ...open, state: "MERGED" }],
        ["removeClosingReference", { ...open, closes: true }],
        ["removeClosingReference", { ...open, state: "CLOSED", closes: true, linkedByHand: true }],
      ] as const) {
        assert.deepEqual(yield* run(operation, pullRequest), {
          outcome: "unchanged",
          mutations: [],
        });
      }
    }),
  );
});
