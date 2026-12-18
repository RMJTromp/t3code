/**
 * Fork-owned: a GitHub inbox per project, read through the server's GitHub CLI. Rows reuse
 * upstream's pull request shapes so upstream's list and detail components render them.
 */
import * as Schema from "effect/Schema";

import { IsoDateTime, NonNegativeInt, PositiveInt, ProjectId } from "../baseSchemas.ts";
import { IssueState } from "../issue.ts";
import {
  PullRequestActor,
  PullRequestChecksState,
  PullRequestLabel,
  PullRequestReviewDecision,
  PullRequestState,
} from "../pullRequest.ts";

export const InboxItemKind = Schema.Literals(["pullRequest", "issue"]);
export type InboxItemKind = typeof InboxItemKind.Type;

/** `mine` reads only what involves the viewer; the client narrows it to the default filter. */
export const InboxScope = Schema.Literals(["mine", "all"]);
export type InboxScope = typeof InboxScope.Type;

export const InboxState = Schema.Literals(["open", "closed"]);
export type InboxState = typeof InboxState.Type;

export const InboxAttentionReason = Schema.Literals([
  "review-requested",
  "changes-requested",
  "checks-failing",
  "new-activity",
]);
export type InboxAttentionReason = typeof InboxAttentionReason.Type;

export const InboxItem = Schema.Struct({
  kind: InboxItemKind,
  number: PositiveInt,
  title: Schema.String,
  url: Schema.String,
  state: PullRequestState,
  /** Issues only: GitHub's issue status, or plain open and closed where it has none. */
  issueState: Schema.NullOr(IssueState),
  isDraft: Schema.Boolean,
  author: Schema.NullOr(PullRequestActor),
  assignees: Schema.Array(PullRequestActor),
  labels: Schema.Array(PullRequestLabel),
  commentCount: NonNegativeInt,
  createdAt: IsoDateTime,
  updatedAt: IsoDateTime,
  /** Pull requests only. */
  headBranch: Schema.NullOr(Schema.String),
  baseBranch: Schema.NullOr(Schema.String),
  reviewDecision: Schema.NullOr(PullRequestReviewDecision),
  checks: Schema.NullOr(PullRequestChecksState),
  /** The viewer is asked to review this pull request. */
  reviewRequested: Schema.Boolean,
  /** Open pull requests that close this issue when they merge. */
  closingPullRequests: Schema.Array(
    Schema.Struct({ number: PositiveInt, headBranch: Schema.String, isDraft: Schema.Boolean }),
  ),
  /** The newest comment or review by someone other than the viewer. */
  latestExternalActivity: Schema.NullOr(
    Schema.Struct({ at: IsoDateTime, actor: Schema.NullOr(PullRequestActor) }),
  ),
  attention: Schema.Array(InboxAttentionReason),
});
export type InboxItem = typeof InboxItem.Type;

export const InboxResult = Schema.Struct({
  projectId: ProjectId,
  /** `owner/name`, as the GitHub CLI resolves the project's repository. */
  repository: Schema.String,
  host: Schema.String,
  viewer: Schema.String,
  items: Schema.Array(InboxItem),
  /** Every state an issue of this repository can be moved to, in workflow order. */
  issueStates: Schema.Array(IssueState),
  /** A kind hit the read limit, so older matches were left out. */
  truncated: Schema.Boolean,
  fetchedAt: IsoDateTime,
});
export type InboxResult = typeof InboxResult.Type;

/** What the sidebar badge shows: open items of the default filter that want the viewer. */
export const InboxCounts = Schema.Struct({
  projectId: ProjectId,
  pullRequests: NonNegativeInt,
  issues: NonNegativeInt,
  reasons: Schema.Array(Schema.Struct({ reason: InboxAttentionReason, count: PositiveInt })),
});
export type InboxCounts = typeof InboxCounts.Type;

export const ISSUE_IN_PROGRESS = "In progress";
export const ISSUE_TODO = "Todo";
/** What an issue without a status reads as; also GitHub's only open state without statuses. */
export const ISSUE_OPEN = "Open";

export const isIssueStateNamed = (state: IssueState | null, name: string): boolean =>
  state?.name.toLowerCase() === name.toLowerCase();

export type IssueBucket = "open" | "inProgress" | "done";

/**
 * Which inbox tab an issue belongs to. A live workspace counts as work in progress even while
 * GitHub still says Todo; an issue from before GitHub had statuses follows its pull requests.
 */
export function issueBucket(
  issue: Pick<InboxItem, "state" | "issueState"> & {
    readonly closingPullRequests: ReadonlyArray<{ readonly isDraft: boolean }>;
  },
  hasLiveWorkspace: boolean,
): IssueBucket {
  const { issueState, closingPullRequests } = issue;
  const unset = isIssueStateNamed(issueState, ISSUE_OPEN);
  if (issue.state !== "open" || isIssueStateNamed(issueState, "In review")) return "done";
  if (unset && closingPullRequests.some((pull) => !pull.isDraft)) return "done";
  return hasLiveWorkspace ||
    isIssueStateNamed(issueState, ISSUE_IN_PROGRESS) ||
    (unset && closingPullRequests.length > 0)
    ? "inProgress"
    : "open";
}

export function assignsOnStart(
  issue: {
    readonly author: { readonly login: string } | null;
    readonly assignees: ReadonlyArray<unknown>;
  },
  viewer: string,
): boolean {
  return issue.assignees.length === 0 && issue.author?.login.toLowerCase() === viewer.toLowerCase();
}
