import type {
  InboxItem,
  InboxScope,
  InboxState,
  PullRequestActor,
  PullRequestChecksState,
  PullRequestReviewDecision,
} from "@t3tools/contracts";
import * as Schema from "effect/Schema";

export const INBOX_SEARCH_LIMIT = 50;

const ACTOR = "author { __typename login avatarUrl ... on User { name } }";
const PEOPLE = "nodes { __typename login avatarUrl name }";
const COMMENTS = `comments(last: 10) { totalCount nodes { createdAt ${ACTOR} } }`;
const SHARED = `number title url createdAt updatedAt ${ACTOR}
  assignees(first: 10) { ${PEOPLE} }
  labels(first: 10) { nodes { name color description } }
  ${COMMENTS}`;
const ISSUE_FIELDS = `... on Issue { __typename ${SHARED} state stateReason
  closedByPullRequestsReferences(first: 5, includeClosedPrs: false) { nodes { number headRefName } } }`;
const PULL_REQUEST_FIELDS = `... on PullRequest { __typename ${SHARED} state isDraft headRefName baseRefName reviewDecision
  latestReviews(last: 10) { nodes { submittedAt state ${ACTOR} } }
  reviewRequests(first: 20) { nodes { requestedReviewer { ... on User { login } } } }
  commits(last: 1) { nodes { commit { statusCheckRollup { state } } } } }`;

/** Search aliases per scope; `reviewing` marks rows the viewer is asked to review. */
export function inboxSearches(input: {
  readonly repository: string;
  readonly scope: InboxScope;
  readonly state: InboxState;
}): ReadonlyArray<{ readonly alias: string; readonly query: string }> {
  const base = `repo:${input.repository} is:${input.state}`;
  return input.scope === "all"
    ? [
        { alias: "issues", query: `${base} is:issue` },
        { alias: "pulls", query: `${base} is:pr` },
      ]
    : [
        { alias: "assigned", query: `${base} is:issue assignee:@me` },
        { alias: "authored", query: `${base} is:issue author:@me no:assignee` },
        { alias: "myPulls", query: `${base} is:pr author:@me` },
        { alias: "assignedPulls", query: `${base} is:pr assignee:@me` },
        { alias: "reviewing", query: `${base} is:pr review-requested:@me` },
      ];
}

export function inboxQuery(aliases: ReadonlyArray<string>): string {
  const variables = aliases.map((alias) => `$${alias}: String!`).join(", ");
  const searches = aliases
    .map(
      (alias) =>
        `${alias}: search(query: $${alias}, type: ISSUE, first: ${INBOX_SEARCH_LIMIT}) { issueCount nodes { ${ISSUE_FIELDS} ${PULL_REQUEST_FIELDS} } }`,
    )
    .join("\n");
  return `query(${variables}) { viewer { login }\n${searches} }`;
}

const GqlActor = Schema.NullOr(
  Schema.Struct({
    __typename: Schema.optional(Schema.String),
    login: Schema.String,
    avatarUrl: Schema.optional(Schema.NullOr(Schema.String)),
    name: Schema.optional(Schema.NullOr(Schema.String)),
  }),
);
const GqlComment = Schema.Struct({ createdAt: Schema.String, author: GqlActor });
const GqlNode = Schema.Struct({
  __typename: Schema.optional(Schema.String),
  number: Schema.optional(Schema.Number),
  title: Schema.optional(Schema.String),
  url: Schema.optional(Schema.String),
  createdAt: Schema.optional(Schema.String),
  updatedAt: Schema.optional(Schema.String),
  state: Schema.optional(Schema.String),
  stateReason: Schema.optional(Schema.NullOr(Schema.String)),
  isDraft: Schema.optional(Schema.Boolean),
  headRefName: Schema.optional(Schema.String),
  baseRefName: Schema.optional(Schema.String),
  reviewDecision: Schema.optional(Schema.NullOr(Schema.String)),
  author: Schema.optional(GqlActor),
  assignees: Schema.optional(Schema.Struct({ nodes: Schema.Array(GqlActor) })),
  labels: Schema.optional(
    Schema.Struct({
      nodes: Schema.Array(
        Schema.Struct({
          name: Schema.String,
          color: Schema.optional(Schema.NullOr(Schema.String)),
          description: Schema.optional(Schema.NullOr(Schema.String)),
        }),
      ),
    }),
  ),
  comments: Schema.optional(
    Schema.Struct({ totalCount: Schema.Number, nodes: Schema.Array(GqlComment) }),
  ),
  latestReviews: Schema.optional(
    Schema.Struct({
      nodes: Schema.Array(
        Schema.Struct({ submittedAt: Schema.NullOr(Schema.String), author: GqlActor }),
      ),
    }),
  ),
  reviewRequests: Schema.optional(
    Schema.Struct({
      nodes: Schema.Array(
        Schema.Struct({
          requestedReviewer: Schema.NullOr(
            Schema.Struct({ login: Schema.optional(Schema.String) }),
          ),
        }),
      ),
    }),
  ),
  commits: Schema.optional(
    Schema.Struct({
      nodes: Schema.Array(
        Schema.Struct({
          commit: Schema.Struct({
            statusCheckRollup: Schema.NullOr(Schema.Struct({ state: Schema.String })),
          }),
        }),
      ),
    }),
  ),
  closedByPullRequestsReferences: Schema.optional(
    Schema.Struct({
      nodes: Schema.Array(Schema.Struct({ number: Schema.Number, headRefName: Schema.String })),
    }),
  ),
});
type GqlNode = typeof GqlNode.Type;

const GqlSearch = Schema.Struct({ issueCount: Schema.Number, nodes: Schema.Array(GqlNode) });

export const decodeInboxEnvelope = Schema.decodeUnknownEffect(
  Schema.fromJsonString(Schema.Struct({ data: Schema.Record(Schema.String, Schema.Unknown) })),
);
export const decodeViewer = Schema.decodeUnknownOption(Schema.Struct({ login: Schema.String }));
export const decodeSearch = Schema.decodeUnknownOption(GqlSearch);
export const decodeRepository = Schema.decodeUnknownEffect(
  Schema.fromJsonString(Schema.Struct({ nameWithOwner: Schema.String, url: Schema.String })),
);

const actorOf = (actor: GqlNode["author"]): PullRequestActor | null =>
  actor == null || actor.login.trim() === ""
    ? null
    : {
        login: actor.login,
        name: actor.name ?? null,
        avatarUrl: actor.avatarUrl ?? null,
        ...(actor.__typename === "Bot" ? { isBot: true } : {}),
      };

const CHECKS: Record<string, PullRequestChecksState> = {
  SUCCESS: "passing",
  FAILURE: "failing",
  ERROR: "failing",
  PENDING: "pending",
  EXPECTED: "pending",
};

const REVIEW_DECISIONS: Record<string, PullRequestReviewDecision> = {
  APPROVED: "approved",
  CHANGES_REQUESTED: "changes-requested",
  REVIEW_REQUIRED: "review-required",
};

const newest = (times: ReadonlyArray<{ at: string; actor: PullRequestActor | null }>) =>
  times.reduce<{ at: string; actor: PullRequestActor | null } | null>(
    (latest, entry) => (latest === null || entry.at > latest.at ? entry : latest),
    null,
  );

/** A search row as an inbox item without attention, which depends on what the viewer has seen. */
export function inboxItemOf(
  node: GqlNode,
  context: { readonly viewer: string; readonly reviewing: boolean },
): Omit<InboxItem, "attention"> | null {
  const kind =
    node.__typename === "PullRequest"
      ? "pullRequest"
      : node.__typename === "Issue"
        ? "issue"
        : null;
  if (
    kind === null ||
    node.number === undefined ||
    node.number < 1 ||
    node.title === undefined ||
    node.url === undefined ||
    node.createdAt === undefined ||
    node.updatedAt === undefined
  ) {
    return null;
  }
  const viewer = context.viewer.toLowerCase();
  const external = (actor: PullRequestActor | null) =>
    actor !== null && actor.login.toLowerCase() !== viewer;
  const activity = [
    ...(node.comments?.nodes ?? []).map((comment) => ({
      at: comment.createdAt,
      actor: actorOf(comment.author),
    })),
    ...(node.latestReviews?.nodes ?? []).flatMap((review) =>
      review.submittedAt === null
        ? []
        : [{ at: review.submittedAt, actor: actorOf(review.author) }],
    ),
  ].filter((entry) => external(entry.actor));
  const rollup = node.commits?.nodes[0]?.commit.statusCheckRollup?.state;
  const state =
    node.state === "MERGED" ? "merged" : node.state === "CLOSED" ? "closed" : ("open" as const);
  return {
    kind,
    number: node.number,
    title: node.title,
    url: node.url,
    state,
    isDraft: node.isDraft ?? false,
    author: actorOf(node.author ?? null),
    assignees: (node.assignees?.nodes ?? []).flatMap((actor) => {
      const resolved = actorOf(actor);
      return resolved === null ? [] : [resolved];
    }),
    labels: (node.labels?.nodes ?? []).flatMap((label) =>
      label.name.trim() === ""
        ? []
        : [
            {
              name: label.name,
              color: label.color ?? null,
              ...(label.description == null ? {} : { description: label.description }),
            },
          ],
    ),
    commentCount: node.comments?.totalCount ?? 0,
    createdAt: node.createdAt,
    updatedAt: node.updatedAt,
    headBranch: node.headRefName ?? null,
    baseBranch: node.baseRefName ?? null,
    reviewDecision:
      node.reviewDecision == null ? null : (REVIEW_DECISIONS[node.reviewDecision] ?? null),
    checks: rollup === undefined ? null : (CHECKS[rollup] ?? null),
    reviewRequested:
      kind === "pullRequest" &&
      (context.reviewing ||
        (node.reviewRequests?.nodes ?? []).some(
          (request) => request.requestedReviewer?.login?.toLowerCase() === viewer,
        )),
    closingPullRequests: (node.closedByPullRequestsReferences?.nodes ?? []).flatMap((pull) =>
      pull.number > 0 ? [{ number: pull.number, headBranch: pull.headRefName }] : [],
    ),
    latestExternalActivity: newest(activity),
  };
}
