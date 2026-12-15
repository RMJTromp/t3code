/**
 * Fork-owned: a GitHub inbox per project, read through the server's GitHub CLI. Rows reuse
 * upstream's pull request shapes so upstream's list and detail components render them.
 */
import * as Schema from "effect/Schema";

import { IsoDateTime, NonNegativeInt, PositiveInt, ProjectId } from "../baseSchemas.ts";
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
    Schema.Struct({ number: PositiveInt, headBranch: Schema.String }),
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
