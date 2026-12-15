import {
  WorkspaceError,
  type InboxCounts,
  type InboxItem,
  type InboxItemKind,
  type InboxResult,
  type InboxScope,
  type InboxState,
  type ProjectId,
} from "@t3tools/contracts";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schedule from "effect/Schedule";
import * as Scope from "effect/Scope";
import * as SqlClient from "effect/sql/SqlClient";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";

import * as ProcessRunner from "../../processRunner.ts";
import * as ProjectService from "../../project/ProjectService.ts";
import { WorkspaceStore } from "../workspaces/WorkspaceStore.ts";
import { inboxAttention, inboxCounts } from "./inboxAttention.ts";
import {
  INBOX_SEARCH_LIMIT,
  decodeInboxEnvelope,
  decodeRepository,
  decodeSearch,
  decodeViewer,
  inboxItemOf,
  inboxQuery,
  inboxSearches,
} from "./inboxGraphql.ts";

const CACHE_TTL_MS = 30_000;
const POLL_INTERVAL = "3 minutes";

type RawItem = Omit<InboxItem, "attention">;
interface RawInbox {
  readonly repository: string;
  readonly host: string;
  readonly viewer: string;
  readonly items: ReadonlyArray<RawItem>;
  readonly truncated: boolean;
  readonly fetchedAt: string;
}

export class InboxService extends Context.Service<
  InboxService,
  {
    readonly read: (input: {
      readonly projectId: ProjectId;
      readonly scope: InboxScope;
      readonly state: InboxState;
      readonly refresh?: boolean | undefined;
    }) => Effect.Effect<InboxResult, WorkspaceError>;
    readonly markSeen: (input: {
      readonly projectId: ProjectId;
      readonly kind: InboxItemKind;
      readonly number: number;
    }) => Effect.Effect<void, WorkspaceError>;
    /** Per-project attention counts, current value first. */
    readonly counts: Stream.Stream<ReadonlyArray<InboxCounts>>;
  }
>()("t3/fork/inbox/InboxService") {}

const ghError = (message: string) =>
  new WorkspaceError({ reason: "github-cli-unavailable", message });

const make = Effect.gen(function* () {
  // Fork migrations, this service's tables included, run when the store is built.
  yield* WorkspaceStore;
  const sql = yield* SqlClient.SqlClient;
  const projects = yield* ProjectService.ProjectService;
  const processRunner = yield* ProcessRunner.ProcessRunner;
  const backgroundScope = yield* Scope.make("parallel");
  yield* Effect.addFinalizer((exit) => Scope.close(backgroundScope, exit));

  const repositories = new Map<ProjectId, { readonly repository: string; readonly host: string }>();
  const cache = new Map<string, { readonly at: number; readonly inbox: RawInbox }>();
  const countsRef = yield* SubscriptionRef.make<ReadonlyMap<ProjectId, InboxCounts>>(new Map());

  const loadRoot = (projectId: ProjectId) =>
    projects.getById(projectId).pipe(
      Effect.tapError((cause) => Effect.logWarning("The inbox could not read a project", cause)),
      Effect.mapError(
        () =>
          new WorkspaceError({
            reason: "project-not-found",
            message: "The project could not be read.",
          }),
      ),
      Effect.flatMap(
        Option.match({
          onNone: () =>
            Effect.fail(
              new WorkspaceError({
                reason: "project-not-found",
                message: "The project no longer exists.",
              }),
            ),
          onSome: (project) => Effect.succeed(project.workspaceRoot),
        }),
      ),
    );

  const runGh = Effect.fn("InboxService.runGh")(function* (
    cwd: string,
    args: ReadonlyArray<string>,
  ) {
    const output = yield* processRunner
      .run({ command: "gh", args, cwd, timeout: "30 seconds" })
      .pipe(
        Effect.mapError(() =>
          ghError("The inbox needs the GitHub CLI. Install gh, then run `gh auth login`."),
        ),
      );
    if (output.code !== 0) {
      const reason = output.stderr.trim().split("\n")[0] ?? "";
      return yield* ghError(reason.length > 0 ? reason : "The GitHub CLI failed.");
    }
    return output.stdout;
  });

  /** The repository `gh` itself would use here, so a fork's `gh repo set-default` is honored. */
  const repositoryOf = Effect.fn("InboxService.repositoryOf")(function* (
    projectId: ProjectId,
    cwd: string,
  ) {
    const known = repositories.get(projectId);
    if (known !== undefined) return known;
    const stdout = yield* runGh(cwd, ["repo", "view", "--json", "nameWithOwner,url"]);
    const repo = yield* decodeRepository(stdout).pipe(
      Effect.mapError(() => ghError("The GitHub CLI could not name this project's repository.")),
    );
    const resolved = { repository: repo.nameWithOwner, host: new URL(repo.url).host };
    repositories.set(projectId, resolved);
    return resolved;
  });

  const fetchInbox = Effect.fn("InboxService.fetchInbox")(function* (
    projectId: ProjectId,
    scope: InboxScope,
    state: InboxState,
  ) {
    const cwd = yield* loadRoot(projectId);
    const { repository, host } = yield* repositoryOf(projectId, cwd);
    const searches = inboxSearches({ repository, scope, state });
    const stdout = yield* runGh(cwd, [
      "api",
      "graphql",
      "--hostname",
      host,
      "-f",
      `query=${inboxQuery(searches.map((search) => search.alias))}`,
      ...searches.flatMap((search) => ["-f", `${search.alias}=${search.query}`]),
    ]);
    const unreadable = () => ghError("GitHub answered in a shape T3 Code could not read.");
    const envelope = yield* decodeInboxEnvelope(stdout).pipe(Effect.mapError(unreadable));
    const viewer = Option.getOrNull(decodeViewer(envelope.data.viewer));
    if (viewer === null) return yield* unreadable();
    const byKey = new Map<string, RawItem>();
    let truncated = false;
    for (const search of searches) {
      const page = Option.getOrNull(decodeSearch(envelope.data[search.alias]));
      if (page === null) continue;
      if (page.issueCount > INBOX_SEARCH_LIMIT) truncated = true;
      for (const node of page.nodes) {
        const item = inboxItemOf(node, {
          viewer: viewer.login,
          reviewing: search.alias === "reviewing",
        });
        if (item === null) continue;
        const key = `${item.kind}:${item.number}`;
        const previous = byKey.get(key);
        byKey.set(
          key,
          previous === undefined
            ? item
            : { ...previous, reviewRequested: previous.reviewRequested || item.reviewRequested },
        );
      }
    }
    const items = Array.from(byKey.values()).toSorted((left, right) =>
      right.updatedAt.localeCompare(left.updatedAt),
    );
    return {
      repository,
      host,
      viewer: viewer.login,
      items,
      truncated,
      fetchedAt: DateTime.formatIso(yield* DateTime.now),
    } satisfies RawInbox;
  });

  const persistenceError = () =>
    new WorkspaceError({
      reason: "persistence-failed",
      message: "Could not read what you've seen.",
    });

  const repositoryKey = (inbox: Pick<RawInbox, "host" | "repository">) =>
    `${inbox.host}/${inbox.repository}`.toLowerCase();

  /** The first scan of a repository marks everything before it read. */
  const baselineOf = Effect.fn("InboxService.baselineOf")(function* (key: string, now: string) {
    const rows = yield* sql<{ baseline_at: string }>`
      SELECT baseline_at FROM fork_inbox_baselines WHERE repository = ${key}
    `;
    const existing = rows[0]?.baseline_at;
    if (existing !== undefined) return existing;
    yield* sql`
      INSERT INTO fork_inbox_baselines (repository, baseline_at) VALUES (${key}, ${now})
      ON CONFLICT (repository) DO NOTHING
    `;
    return now;
  });

  const withAttention = Effect.fn("InboxService.withAttention")(function* (
    projectId: ProjectId,
    inbox: RawInbox,
  ) {
    const key = repositoryKey(inbox);
    const baselineAt = yield* baselineOf(key, inbox.fetchedAt);
    const seenRows = yield* sql<{ kind: string; number: number; seen_at: string }>`
      SELECT kind, number, seen_at FROM fork_inbox_seen WHERE repository = ${key}
    `;
    const seen = new Map(seenRows.map((row) => [`${row.kind}:${row.number}`, row.seen_at]));
    return {
      projectId,
      repository: inbox.repository,
      host: inbox.host,
      viewer: inbox.viewer,
      truncated: inbox.truncated,
      fetchedAt: inbox.fetchedAt,
      items: inbox.items.map((item) => ({
        ...item,
        attention: inboxAttention(item, {
          viewer: inbox.viewer,
          seenAt: seen.get(`${item.kind}:${item.number}`) ?? null,
          baselineAt,
        }),
      })),
    } satisfies InboxResult;
  });

  const publishCounts = (result: InboxResult) =>
    SubscriptionRef.update(countsRef, (current) =>
      new Map(current).set(result.projectId, inboxCounts(result.projectId, result.items)),
    );

  const read: InboxService["Service"]["read"] = Effect.fn("InboxService.read")(function* ({
    projectId,
    scope,
    state,
    refresh,
  }) {
    const cacheKey = `${projectId}|${scope}|${state}`;
    const now = yield* Clock.currentTimeMillis;
    const cached = cache.get(cacheKey);
    const raw =
      refresh !== true && cached !== undefined && now - cached.at < CACHE_TTL_MS
        ? cached.inbox
        : yield* fetchInbox(projectId, scope, state);
    cache.set(cacheKey, { at: cached?.inbox === raw ? cached.at : now, inbox: raw });
    const result = yield* withAttention(projectId, raw).pipe(Effect.mapError(persistenceError));
    if (scope === "mine" && state === "open") yield* publishCounts(result);
    return result;
  });

  const markSeen: InboxService["Service"]["markSeen"] = Effect.fn("InboxService.markSeen")(
    function* ({ projectId, kind, number }) {
      const cwd = yield* loadRoot(projectId);
      const repo = yield* repositoryOf(projectId, cwd);
      const now = DateTime.formatIso(yield* DateTime.now);
      yield* sql`
        INSERT INTO fork_inbox_seen (repository, kind, number, seen_at)
        VALUES (${repositoryKey(repo)}, ${kind}, ${number}, ${now})
        ON CONFLICT (repository, kind, number) DO UPDATE SET seen_at = excluded.seen_at
      `.pipe(Effect.mapError(persistenceError));
      const mine = cache.get(`${projectId}|mine|open`);
      if (mine === undefined) return;
      const result = yield* withAttention(projectId, mine.inbox).pipe(
        Effect.mapError(persistenceError),
      );
      yield* publishCounts(result);
    },
  );

  const githubProjects = Effect.gen(function* () {
    const found: Array<ProjectId> = [];
    let cursor: number | null = 0;
    while (cursor !== null) {
      const page: Effect.Success<ReturnType<typeof projects.listPage>> = yield* projects.listPage({
        cursor,
        limit: 100,
      });
      for (const project of page.projects) {
        if (project.repositoryIdentity?.provider === "github") found.push(project.id);
      }
      cursor = page.nextCursor;
    }
    return found;
  });

  /** Keeps every GitHub project's badge current, one project at a time. */
  const pollCounts = Effect.gen(function* () {
    const ids = yield* githubProjects;
    yield* Effect.forEach(
      ids,
      (projectId) =>
        read({ projectId, scope: "mine", state: "open", refresh: true }).pipe(Effect.ignore),
      { discard: true },
    );
  });

  yield* pollCounts.pipe(
    Effect.catchCause((cause) => Effect.logWarning("inbox counts poll failed", { cause })),
    Effect.repeat(Schedule.spaced(POLL_INTERVAL)),
    Effect.forkIn(backgroundScope),
  );

  return InboxService.of({
    read,
    markSeen,
    counts: SubscriptionRef.changes(countsRef).pipe(
      Stream.map((counts) => Array.from(counts.values())),
    ),
  });
});

export const layer = Layer.effect(InboxService, make);
