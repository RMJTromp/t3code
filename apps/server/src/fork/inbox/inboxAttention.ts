import {
  issueBucket,
  type InboxAttentionReason,
  type InboxCounts,
  type InboxItem,
  type ProjectId,
} from "@t3tools/contracts";

/**
 * Why an open item wants the viewer. Review state counts until it changes; new activity counts
 * only past what the viewer saw here, and never before the repository's first scan.
 */
export function inboxAttention(
  item: Omit<InboxItem, "attention">,
  context: { readonly viewer: string; readonly seenAt: string | null; readonly baselineAt: string },
): ReadonlyArray<InboxAttentionReason> {
  if (item.state !== "open") return [];
  const viewer = context.viewer.toLowerCase();
  const authored = item.author?.login.toLowerCase() === viewer;
  const assigned = item.assignees.some((assignee) => assignee.login.toLowerCase() === viewer);
  const reasons: Array<InboxAttentionReason> = [];
  if (item.reviewRequested && !item.isDraft) reasons.push("review-requested");
  if (authored && item.reviewDecision === "changes-requested") reasons.push("changes-requested");
  if (authored && !item.isDraft && item.checks === "failing") reasons.push("checks-failing");
  const readUpTo =
    context.seenAt !== null && context.seenAt > context.baselineAt
      ? context.seenAt
      : context.baselineAt;
  if (
    (authored || assigned || item.reviewRequested) &&
    item.latestExternalActivity !== null &&
    item.latestExternalActivity.at > readUpTo
  ) {
    reasons.push("new-activity");
  }
  return reasons;
}

export function inboxCounts(projectId: ProjectId, items: ReadonlyArray<InboxItem>): InboxCounts {
  const tally = new Map<InboxAttentionReason, number>();
  let pullRequests = 0;
  let issues = 0;
  for (const item of items) {
    if (item.attention.length === 0) continue;
    if (item.kind === "issue" && issueBucket(item, false) === "done") continue;
    if (item.kind === "pullRequest") pullRequests += 1;
    else issues += 1;
    for (const reason of item.attention) tally.set(reason, (tally.get(reason) ?? 0) + 1);
  }
  return {
    projectId,
    pullRequests,
    issues,
    reasons: Array.from(tally, ([reason, count]) => ({ reason, count })),
  };
}
