import {
  assignsOnStart,
  ISSUE_IN_PROGRESS,
  ISSUE_TODO,
  isIssueStateNamed,
  issueBucket,
  IssueTrackerKind,
  WorkspaceError,
  type InboxCounts,
  type InboxItem,
  type InboxItemKind,
  type InboxResult,
  type InboxScope,
  type InboxState,
  type IssueMoveOutcome,
  type ProjectId,
} from "@t3tools/contracts";
import * as Cache from "effect/Cache";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schedule from "effect/Schedule";
import * as Scope from "effect/Scope";
import * as SqlClient from "effect/sql/SqlClient";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";

import * as IssueService from "../../issue/IssueService.ts";
import * as ProcessRunner from "../../processRunner.ts";
import * as ProjectService from "../../project/ProjectService.ts";
import { WorkspaceStore } from "../workspaces/WorkspaceStore.ts";
import { inboxAttention, inboxCounts } from "./inboxAttention.ts";
import {
  CLOSING_REFERENCES_QUERY,
  closingReferencesMutation,
  decodeClosingReferences,
  decodeFields,
  decodeNode,
  decodeStatuses,
  decodeInboxEnvelope,
  decodeRepository,
  decodeRows,
  decodeViewer,
  inboxItemOf,
  inboxQuery,
  issueStatesOf,
} from "./inboxGraphql.ts";

const CACHE_TTL = Duration.seconds(30);
const POLL_INTERVAL = "3 minutes";
const GITHUB = IssueTrackerKind.make("github");
/** GitHub names the field it refuses, as it does where issue statuses are not enabled. */
const refusesStatuses = (message: string) => /planningStatus|\bstatus\b/i.test(message);

type RawItem = Omit<InboxItem, "attention">;
interface RawInbox {
  readonly repository: string;
  readonly host: string;
  readonly viewer: string;
  readonly items: ReadonlyArray<RawItem>;
  readonly issueStates: InboxResult["issueStates"];
  readonly truncated: boolean;
  readonly fetchedAt: string;
}

interface InboxKey {
  readonly projectId: ProjectId;
  readonly scope: InboxScope;
  readonly state: InboxState;
}

interface IssueInput {
  readonly projectId: ProjectId;
  readonly number: number;
}

interface ClosingReferenceInput extends IssueInput {
  readonly pullRequestUrl: string;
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
    /** Moves an issue someone starts working on to In progress; never moves one backwards. */
    readonly startIssue: (input: IssueInput) => Effect.Effect<IssueMoveOutcome>;
    /** Sends an issue nobody is working on any more back to Todo, unless a pull request has it. */
    readonly returnIssue: (input: IssueInput) => Effect.Effect<IssueMoveOutcome>;
    /** Links an issue to an open pull request as a manual closing reference, unless it closes it. */
    readonly addClosingReference: (
      input: ClosingReferenceInput,
    ) => Effect.Effect<"added" | "unchanged" | "failed">;
    /** Removes that manual link while the pull request is open; body keywords stay. */
    readonly removeClosingReference: (
      input: ClosingReferenceInput,
    ) => Effect.Effect<"removed" | "unchanged" | "failed">;
    /** Per-project attention counts, current value first. */
    readonly counts: Stream.Stream<ReadonlyArray<InboxCounts>>;
  }
>()("t3/fork/inbox/InboxService") {}

const ghError = (message: string) =>
  new WorkspaceError({ reason: "github-cli-unavailable", message });

const make = Effect.gen(function* () {
  // Fork migrations, this service's tables included, run when the store is built.
  const store = yield* WorkspaceStore;
  const issues = yield* Effect.serviceOption(IssueService.IssueService);
  const sql = yield* SqlClient.SqlClient;
  const projects = yield* ProjectService.ProjectService;
  const processRunner = yield* ProcessRunner.ProcessRunner;
  const backgroundScope = yield* Scope.make("parallel");
  yield* Effect.addFinalizer((exit) => Scope.close(backgroundScope, exit));

  const repositories = new Map<
    ProjectId,
    { readonly repository: string; readonly host: string; readonly viewer: string }
  >();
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

  const runGh = (cwd: string, args: ReadonlyArray<string>) =>
    processRunner
      .run({ command: "gh", args, cwd, timeout: "30 seconds" })
      .pipe(
        Effect.mapError(() =>
          ghError("The inbox needs the GitHub CLI. Install gh, then run `gh auth login`."),
        ),
      );
  const ghFailure = (stderr: string) => {
    const reason = stderr.trim().split("\n")[0] ?? "";
    return ghError(reason.length > 0 ? reason : "The GitHub CLI failed.");
  };

  /** The repository `gh` itself would use here, so a fork's `gh repo set-default` is honored. */
  const repositoryOf = Effect.fn("InboxService.repositoryOf")(function* (
    projectId: ProjectId,
    cwd: string,
  ) {
    const known = repositories.get(projectId);
    if (known !== undefined) return known;
    const output = yield* runGh(cwd, ["repo", "view", "--json", "nameWithOwner,url"]);
    if (output.code !== 0) return yield* ghFailure(output.stderr);
    const repo = yield* decodeRepository(output.stdout).pipe(
      Effect.mapError(() => ghError("The GitHub CLI could not name this project's repository.")),
    );
    const { host } = new URL(repo.url);
    const account = yield* runGh(cwd, ["api", "user", "--hostname", host, "--jq", ".login"]);
    if (account.code !== 0) return yield* ghFailure(account.stderr);
    const resolved = { repository: repo.nameWithOwner, host, viewer: account.stdout.trim() };
    repositories.set(projectId, resolved);
    return resolved;
  });

  const fetchInbox = Effect.fn("InboxService.fetchInbox")(function* ({
    projectId,
    scope,
    state,
  }: InboxKey) {
    const cwd = yield* loadRoot(projectId);
    const { repository, host, viewer } = yield* repositoryOf(projectId, cwd);
    // Someone else's linked issue is in no list of the viewer's, so it is read by number.
    const linkedIssues =
      scope === "mine" && state === "open" ? yield* store.liveIssueNumbers(projectId) : [];
    const unreadable = () => ghError("GitHub answered in a shape T3 Code could not read.");
    const ask = Effect.fnUntraced(function* (statuses: boolean) {
      const query = inboxQuery({ repository, viewer, scope, state, linkedIssues, statuses });
      const output = yield* runGh(cwd, [
        "api",
        "graphql",
        "--hostname",
        host,
        "-f",
        `query=${query.text}`,
      ]);
      const failure = output.code === 0 ? unreadable() : ghFailure(output.stderr);
      // A linked issue that was deleted fails the call, yet everything else is answered.
      const { data, errors = [] } = yield* decodeInboxEnvelope(output.stdout).pipe(
        Effect.mapError(() => failure),
      );
      return {
        query,
        data: data ?? null,
        refused: errors.some(({ message }) => refusesStatuses(message)),
        failure,
      };
    });
    const first = yield* ask(host === "github.com");
    const { query, data, failure } = first.refused ? yield* ask(false) : first;
    const answering = Option.getOrNull(decodeViewer(data?.viewer));
    if (data === null || answering === null) return yield* failure;
    // `gh` was switched to another account; the next read asks for that one's issues.
    if (answering.login !== viewer) repositories.delete(projectId);
    const fields: Record<string, unknown> = Option.getOrElse(
      decodeFields(data.repository),
      () => ({}),
    );
    const byKey = new Map<string, RawItem>();
    let truncated = false;
    const add = (node: Parameters<typeof inboxItemOf>[0], reviewing = false) => {
      const item = inboxItemOf(node, { viewer, reviewing });
      if (item === null) return;
      const key = `${item.kind}:${item.number}`;
      const previous = byKey.get(key);
      byKey.set(
        key,
        previous === undefined
          ? item
          : { ...previous, reviewRequested: previous.reviewRequested || item.reviewRequested },
      );
    };
    for (const { alias, limit } of [...query.issues, ...query.pullRequests]) {
      const rows = Option.getOrNull(decodeRows(fields[alias] ?? data[alias]));
      if (rows === null) continue;
      if (rows.total > limit) truncated = true;
      for (const node of rows.nodes) add(node, alias === "reviewing");
    }
    for (const number of linkedIssues) {
      const node = Option.getOrNull(decodeNode(fields[`linked${number}`]));
      if (node?.state === "OPEN") add(node);
    }
    const items = Array.from(byKey.values()).toSorted((left, right) =>
      right.updatedAt.localeCompare(left.updatedAt),
    );
    return {
      repository,
      host,
      viewer,
      items,
      issueStates: issueStatesOf(
        Option.match(decodeStatuses(data.repository), {
          onNone: () => [],
          onSome: ({ planningStatuses }) => planningStatuses.nodes,
        }),
      ),
      truncated,
      fetchedAt: DateTime.formatIso(yield* DateTime.now),
    } satisfies RawInbox;
  });

  const inboxes = yield* Cache.makeWith(fetchInbox, {
    capacity: 256,
    timeToLive: (exit) => (Exit.isSuccess(exit) ? CACHE_TTL : Duration.zero),
  });
  // Reads still under way stay: the open and closed lists are refreshed side by side.
  const forget = Effect.fn("InboxService.forget")(function* (projectId: ProjectId) {
    for (const key of Array.from(yield* Cache.keys(inboxes))) {
      if (key.projectId !== projectId) continue;
      if (Option.isSome(yield* Cache.getSuccess(inboxes, key))) {
        yield* Cache.invalidate(inboxes, key);
      }
    }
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
      issueStates: inbox.issueStates,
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
    const key: InboxKey = { projectId, scope, state };
    if (refresh === true) {
      // A move shows in every scope and state, so the project's other reads are dropped too.
      yield* forget(projectId);
      yield* Cache.invalidate(inboxes, key);
    }
    const raw = yield* Cache.get(inboxes, key);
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
      const badge: InboxKey = { projectId, scope: "mine", state: "open" };
      const mine = yield* Cache.getSuccess(inboxes, badge);
      if (Option.isNone(mine)) return;
      const result = yield* withAttention(projectId, mine.value).pipe(
        Effect.mapError(persistenceError),
      );
      yield* publishCounts(result);
    },
  );

  const readIssue = Effect.fn("InboxService.readIssue")(function* (
    service: IssueService.IssueService["Service"],
    { projectId, number }: IssueInput,
    destination: string,
  ) {
    const { repository, host } = yield* repositoryOf(projectId, yield* loadRoot(projectId));
    const ref = { projectId, tracker: GITHUB, host, scope: repository, key: String(number) };
    const issue = yield* service.detail({ ...ref, refresh: true });
    return {
      ref,
      issue,
      target: issue.viewerPermissions.setState
        ? issue.states.find((state) => isIssueStateNamed(state, destination))
        : undefined,
      closingPullRequests: issue.linkedPullRequests.filter(
        (pull) => pull.closesIssue && pull.state === "open",
      ),
    };
  });

  const moveToInProgress = Effect.fn("InboxService.moveToInProgress")(function* (
    service: IssueService.IssueService["Service"],
    input: IssueInput,
  ) {
    const { ref, issue, target, closingPullRequests } = yield* readIssue(
      service,
      input,
      ISSUE_IN_PROGRESS,
    );
    const { state: issueState } = issue;
    const bucket = issueBucket(
      { state: issueState.category, issueState, closingPullRequests },
      false,
    );
    if (
      target === undefined ||
      bucket === "done" ||
      isIssueStateNamed(issueState, ISSUE_IN_PROGRESS)
    ) {
      return null;
    }
    yield* service.setState({ ...ref, state: target.name });
    const assignee =
      issue.viewer !== null && assignsOnStart(issue, issue.viewer) ? issue.viewer : null;
    return { ref, assignee };
  });

  const orFailed =
    (destination: string, input: IssueInput) =>
    <E, R>(effect: Effect.Effect<IssueMoveOutcome, E, R>) =>
      effect.pipe(
        Effect.catchCause((cause) =>
          Effect.as(
            Effect.logWarning(`issue not moved to ${destination}`, { ...input, cause }),
            "failed" as const,
          ),
        ),
      );

  const startIssue: InboxService["Service"]["startIssue"] = Effect.fn("InboxService.startIssue")(
    function* (input) {
      if (Option.isNone(issues)) return "unchanged";
      const moved = yield* moveToInProgress(issues.value, input).pipe(Effect.timeout("20 seconds"));
      if (moved?.assignee != null) {
        yield* issues.value.update({ ...moved.ref, assignees: [moved.assignee] }).pipe(
          Effect.timeout("10 seconds"),
          Effect.catchCause((cause) =>
            Effect.logWarning("started issue not assigned", { ...input, cause }),
          ),
        );
      }
      yield* forget(input.projectId);
      return moved === null ? "unchanged" : "moved";
    },
    (effect, input) => orFailed(ISSUE_IN_PROGRESS, input)(effect),
  );

  const returnIssue: InboxService["Service"]["returnIssue"] = Effect.fn("InboxService.returnIssue")(
    function* (input) {
      if (Option.isNone(issues)) return "unchanged";
      const { ref, issue, target, closingPullRequests } = yield* readIssue(
        issues.value,
        input,
        ISSUE_TODO,
      );
      if (
        target === undefined ||
        closingPullRequests.length > 0 ||
        !isIssueStateNamed(issue.state, ISSUE_IN_PROGRESS)
      ) {
        return "unchanged";
      }
      yield* issues.value.setState({ ...ref, state: target.name });
      yield* forget(input.projectId);
      return "moved";
    },
    (effect, input) => orFailed(ISSUE_TODO, input)(effect.pipe(Effect.timeout("20 seconds"))),
  );

  const graphql = Effect.fn("InboxService.graphql")(function* (
    projectId: ProjectId,
    args: ReadonlyArray<string>,
  ) {
    const cwd = yield* loadRoot(projectId);
    const { host } = yield* repositoryOf(projectId, cwd);
    const output = yield* runGh(cwd, ["api", "graphql", "--hostname", host, ...args]);
    if (output.code !== 0) return yield* ghFailure(output.stderr);
    const { data, errors = [] } = yield* decodeInboxEnvelope(output.stdout).pipe(
      Effect.mapError(() => ghError("GitHub answered in a shape T3 Code could not read.")),
    );
    if (data == null || errors.length > 0) {
      return yield* ghError(errors[0]?.message ?? "GitHub returned no data.");
    }
    return data;
  });

  const closingReferences = Effect.fn("InboxService.closingReferences")(function* ({
    projectId,
    number,
    pullRequestUrl,
  }: ClosingReferenceInput) {
    const { repository } = yield* repositoryOf(projectId, yield* loadRoot(projectId));
    const [owner = "", name = ""] = repository.split("/");
    const data = yield* graphql(projectId, [
      "-f",
      `query=${CLOSING_REFERENCES_QUERY}`,
      "-f",
      `owner=${owner}`,
      "-f",
      `name=${name}`,
      "-F",
      `number=${number}`,
      "-f",
      `url=${pullRequestUrl}`,
    ]);
    const refs = Option.getOrNull(decodeClosingReferences(data));
    if (refs === null) return yield* ghError("GitHub has no such issue or pull request.");
    const issueId = refs.repository.issue.id;
    const has = (ids: typeof refs.resource.all) => ids.nodes.some(({ id }) => id === issueId);
    const write = (mutation: Parameters<typeof closingReferencesMutation>[0]) =>
      graphql(projectId, [
        "-f",
        `query=${closingReferencesMutation(mutation)}`,
        "-f",
        `issue=${issueId}`,
        "-f",
        `pull=${refs.resource.id}`,
      ]).pipe(Effect.andThen(forget(projectId)));
    return {
      open: refs.resource.state === "OPEN",
      closes: has(refs.resource.all),
      linkedByHand: has(refs.resource.manual),
      write,
    };
  });

  const logFailure =
    (message: string, input: ClosingReferenceInput) =>
    <A, E, R>(effect: Effect.Effect<A, E, R>) =>
      effect.pipe(
        Effect.timeout("20 seconds"),
        Effect.catchCause((cause) =>
          Effect.as(Effect.logWarning(message, { ...input, cause }), "failed" as const),
        ),
      );

  const addClosingReference: InboxService["Service"]["addClosingReference"] = Effect.fn(
    "InboxService.addClosingReference",
  )(
    function* (input) {
      const refs = yield* closingReferences(input);
      if (!refs.open || refs.closes) return "unchanged" as const;
      yield* refs.write("addCloseIssueReferences");
      return "added" as const;
    },
    (effect, input) => logFailure("closing reference not added", input)(effect),
  );

  const removeClosingReference: InboxService["Service"]["removeClosingReference"] = Effect.fn(
    "InboxService.removeClosingReference",
  )(
    function* (input) {
      const refs = yield* closingReferences(input);
      if (!refs.open || !refs.linkedByHand) return "unchanged" as const;
      yield* refs.write("removeCloseIssueReferences");
      return "removed" as const;
    },
    (effect, input) => logFailure("closing reference not removed", input)(effect),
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
    startIssue,
    returnIssue,
    addClosingReference,
    removeClosingReference,
    counts: SubscriptionRef.changes(countsRef).pipe(
      Stream.map((counts) => Array.from(counts.values())),
    ),
  });
});

export const layer = Layer.effect(InboxService, make);
