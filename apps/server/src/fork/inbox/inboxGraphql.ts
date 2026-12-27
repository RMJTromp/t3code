import {
  ISSUE_OPEN,
  type InboxItem,
  type InboxScope,
  type InboxState,
  type IssueState,
  type PullRequestActor,
  type PullRequestChecksState,
  type PullRequestReviewDecision,
} from "@t3tools/contracts";
import * as Schema from "effect/Schema";

const ACTOR = "author { __typename login avatarUrl ... on User { name } }";
const PEOPLE = "nodes { __typename login avatarUrl name }";
const COMMENTS = `comments(last: 10) { totalCount nodes { createdAt ${ACTOR} } }`;
const SHARED = `__typename number title url createdAt updatedAt state ${ACTOR}
  assignees(first: 10) { ${PEOPLE} }
  labels(first: 10) { nodes { name color description } }
  ${COMMENTS}`;
const STATUS = "name category { state stateReason }";
const issueFragment = (statuses: boolean) => `fragment IssueRow on Issue { ${SHARED} stateReason
  ${statuses ? `status { ${STATUS} }` : ""}
  closedByPullRequestsReferences(first: 5, includeClosedPrs: false) { nodes { number headRefName isDraft } } }`;
const PULL_REQUEST_FRAGMENT = `fragment PullRequestRow on PullRequest { ${SHARED} isDraft headRefName baseRefName reviewDecision
  latestReviews(last: 10) { nodes { submittedAt state ${ACTOR} } }
  reviewRequests(first: 20) { nodes { requestedReviewer { ... on User { login } } } }
  commits(last: 1) { nodes { commit { statusCheckRollup { state } } } } }`;

interface InboxFilter {
  readonly repository: string;
  readonly viewer: string;
  readonly scope: InboxScope;
  readonly state: InboxState;
}

interface InboxPart {
  readonly alias: string;
  readonly selection: string;
  readonly limit: number;
}

/** Listed, not searched: GitHub's search index misses an issue for seconds after it moves. */
function issueLists({ viewer, scope, state }: InboxFilter): ReadonlyArray<InboxPart> {
  const login = JSON.stringify(viewer);
  const limit = state === "open" ? 100 : 50;
  const list = (alias: string, filter: string): InboxPart => ({
    alias,
    limit,
    selection: `${alias}: issues(first: ${limit}, filterBy: { states: [${state.toUpperCase()}] ${filter} }, orderBy: { field: UPDATED_AT, direction: DESC }) { total: totalCount nodes { ...IssueRow } }`,
  });
  return scope === "all"
    ? [list("issues", "")]
    : [
        list("assigned", `assignee: ${login}`),
        list("authored", `createdBy: ${login} assignee: null`),
      ];
}

/** `reviewing` marks rows the viewer is asked to review. */
function pullRequestSearches({ repository, scope, state }: InboxFilter): ReadonlyArray<InboxPart> {
  const limit = 50;
  const search = (alias: string, filter: string): InboxPart => ({
    alias,
    limit,
    selection: `${alias}: search(query: ${JSON.stringify(`repo:${repository} is:pr is:${state} ${filter} sort:updated-desc`)}, type: ISSUE, first: ${limit}) { total: issueCount nodes { ...PullRequestRow } }`,
  });
  return scope === "all"
    ? [search("pulls", "")]
    : [
        search("myPulls", "author:@me"),
        search("assignedPulls", "assignee:@me"),
        search("reviewing", "review-requested:@me"),
      ];
}

export interface InboxQuery {
  readonly text: string;
  readonly issues: ReadonlyArray<InboxPart>;
  readonly pullRequests: ReadonlyArray<InboxPart>;
}

export function inboxQuery(
  input: InboxFilter & {
    readonly linkedIssues: ReadonlyArray<number>;
    readonly statuses: boolean;
  },
): InboxQuery {
  const issues = issueLists(input);
  const pullRequests = pullRequestSearches(input);
  const [owner = "", name = ""] = input.repository.split("/");
  const text = [
    "query { viewer { login }",
    `repository(owner: ${JSON.stringify(owner)}, name: ${JSON.stringify(name)}) {`,
    input.statuses ? `planningStatuses(first: 50) { nodes { ${STATUS} } }` : "",
    ...issues.map(({ selection }) => selection),
    ...input.linkedIssues.map(
      (number) => `linked${number}: issue(number: ${number}) { ...IssueRow }`,
    ),
    "}",
    ...pullRequests.map(({ selection }) => selection),
    "}",
    issueFragment(input.statuses),
    PULL_REQUEST_FRAGMENT,
  ].join("\n");
  return { text, issues, pullRequests };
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
const GqlStatus = Schema.Struct({
  name: Schema.String,
  category: Schema.Struct({
    state: Schema.String,
    stateReason: Schema.optional(Schema.NullOr(Schema.String)),
  }),
});
type GqlStatus = typeof GqlStatus.Type;
const GqlNode = Schema.Struct({
  __typename: Schema.optional(Schema.String),
  number: Schema.optional(Schema.Number),
  title: Schema.optional(Schema.String),
  url: Schema.optional(Schema.String),
  createdAt: Schema.optional(Schema.String),
  updatedAt: Schema.optional(Schema.String),
  state: Schema.optional(Schema.String),
  stateReason: Schema.optional(Schema.NullOr(Schema.String)),
  status: Schema.optional(Schema.NullOr(GqlStatus)),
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
      nodes: Schema.Array(
        Schema.Struct({
          number: Schema.Number,
          headRefName: Schema.String,
          isDraft: Schema.Boolean,
        }),
      ),
    }),
  ),
});
type GqlNode = typeof GqlNode.Type;

const GqlRows = Schema.Struct({ total: Schema.Number, nodes: Schema.Array(GqlNode) });

export const decodeInboxEnvelope = Schema.decodeUnknownEffect(
  Schema.fromJsonString(
    Schema.Struct({
      data: Schema.optional(Schema.NullOr(Schema.Record(Schema.String, Schema.Unknown))),
      errors: Schema.optional(Schema.Array(Schema.Struct({ message: Schema.String }))),
    }),
  ),
);
export const decodeViewer = Schema.decodeUnknownOption(Schema.Struct({ login: Schema.String }));
export const decodeRows = Schema.decodeUnknownOption(GqlRows);
export const decodeStatuses = Schema.decodeUnknownOption(
  Schema.Struct({ planningStatuses: Schema.Struct({ nodes: Schema.Array(GqlStatus) }) }),
);
export const decodeFields = Schema.decodeUnknownOption(
  Schema.Record(Schema.String, Schema.Unknown),
);
export const decodeNode = Schema.decodeUnknownOption(GqlNode);
export const decodeRepository = Schema.decodeUnknownEffect(
  Schema.fromJsonString(Schema.Struct({ nameWithOwner: Schema.String, url: Schema.String })),
);

export const CLOSING_REFERENCES_QUERY = `query($owner: String!, $name: String!, $number: Int!, $url: URI!) {
  repository(owner: $owner, name: $name) { issue(number: $number) { id } }
  resource(url: $url) {
    ... on PullRequest {
      id
      state
      all: closingIssuesReferences(first: 50) { nodes { id } }
      manual: closingIssuesReferences(first: 50, userLinkedOnly: true) { nodes { id } }
    }
  }
}`;

export const closingReferencesMutation = (
  name: "addCloseIssueReferences" | "removeCloseIssueReferences",
) => `mutation($issue: ID!, $pull: ID!) {
  ${name}(input: { issueId: $issue, pullRequestIds: [$pull] }) { clientMutationId }
}`;

const GqlIds = Schema.Struct({
  nodes: Schema.NullOr(Schema.Array(Schema.NullOr(Schema.Struct({ id: Schema.String })))),
});
export const decodeClosingReferences = Schema.decodeUnknownOption(
  Schema.Struct({
    repository: Schema.Struct({ issue: Schema.Struct({ id: Schema.String }) }),
    resource: Schema.Struct({
      id: Schema.String,
      state: Schema.String,
      all: GqlIds,
      manual: GqlIds,
    }),
  }),
);

const closeReasonOf = (reason: string | null | undefined): { readonly closeReason?: string } =>
  reason == null || reason === "" || reason === "REOPENED"
    ? {}
    : { closeReason: reason.toLowerCase().replace("_", "-") };

const stateOfStatus = ({ name, category }: GqlStatus): IssueState =>
  category.state === "CLOSED"
    ? { category: "closed", name, ...closeReasonOf(category.stateReason) }
    : { category: "open", name };

const STATES_WITHOUT_STATUSES: ReadonlyArray<IssueState> = [
  { category: "open", name: ISSUE_OPEN },
  { category: "closed", name: "Completed", closeReason: "completed" },
  { category: "closed", name: "Not planned", closeReason: "not-planned" },
  { category: "closed", name: "Duplicate", closeReason: "duplicate" },
];

/** Named as upstream's issue service names them, because a move asks for a state by name. */
export const issueStatesOf = (statuses: ReadonlyArray<GqlStatus>): ReadonlyArray<IssueState> =>
  statuses.length === 0 ? STATES_WITHOUT_STATUSES : statuses.map(stateOfStatus);

const issueStateOf = (node: GqlNode): IssueState => {
  if (node.status != null) return stateOfStatus(node.status);
  if (node.state !== "CLOSED") return { category: "open", name: ISSUE_OPEN };
  const { closeReason } = closeReasonOf(node.stateReason);
  return (
    STATES_WITHOUT_STATUSES.find(
      (state) => state.category === "closed" && state.closeReason === closeReason,
    ) ?? { category: "closed", name: "Closed" }
  );
};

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

/** Without attention, which depends on what the viewer has seen. */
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
    issueState: kind === "issue" ? issueStateOf(node) : null,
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
      pull.number > 0
        ? [{ number: pull.number, headBranch: pull.headRefName, isDraft: pull.isDraft }]
        : [],
    ),
    latestExternalActivity: newest(activity),
  };
}
