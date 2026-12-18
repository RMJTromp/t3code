import {
  issueBucket,
  type InboxAttentionReason,
  type InboxItem,
  type InboxItemKind,
  type IssueBucket,
  type Workspace,
} from "@t3tools/contracts";

import type { NewWorkspaceSeed } from "../workspaces/dialogStore";
import { workspaceIssueNumbers } from "../workspaces/logic";

export interface InboxListFilter {
  readonly kind: InboxItemKind;
  readonly attentionOnly: boolean;
  readonly query: string;
}

export function filterInboxItems(
  items: ReadonlyArray<InboxItem>,
  filter: InboxListFilter,
): ReadonlyArray<InboxItem> {
  const query = filter.query.trim().toLowerCase();
  return items.filter(
    (item) =>
      item.kind === filter.kind &&
      (!filter.attentionOnly || item.attention.length > 0) &&
      (query.length === 0 ||
        `#${item.number} ${item.title} ${item.author?.login ?? ""} ${item.headBranch ?? ""}`
          .toLowerCase()
          .includes(query)),
  );
}

export function attentionCount(items: ReadonlyArray<InboxItem>, kind: InboxItemKind): number {
  return items.filter((item) => item.kind === kind && item.attention.length > 0).length;
}

/** What linking needs to know about an issue or pull request; every `InboxItem` is one. */
export interface LinkableItem extends Pick<
  InboxItem,
  "kind" | "number" | "title" | "url" | "headBranch" | "baseBranch"
> {
  readonly closingPullRequests: ReadonlyArray<{
    readonly number: number;
    readonly headBranch: string | null;
  }>;
}

export function isLinkedByHand(item: LinkableItem, workspace: Workspace): boolean {
  return item.kind === "issue"
    ? workspace.linkedIssueNumber === item.number
    : workspace.linkedPullRequestNumber === item.number;
}

function carriesPullRequest(
  workspace: Workspace,
  pull: { readonly number: number; readonly headBranch: string | null },
): boolean {
  return (
    workspace.linkedPullRequestNumber === pull.number ||
    (workspace.checkout.type === "pullRequest" && workspace.checkout.number === pull.number) ||
    (pull.headBranch !== null && workspace.branch === pull.headBranch)
  );
}

/**
 * The workspace an item is being worked on in. Live workspaces win over archived ones, then the
 * one it was linked to by hand, then the newest. Without a link, a pull request matches by
 * checkout or branch, and an issue through an open pull request that closes it.
 */
export function workspaceForItem(
  item: LinkableItem,
  workspaces: ReadonlyArray<Workspace>,
): Workspace | null {
  const ranked = workspaces
    .filter(
      (workspace) =>
        isLinkedByHand(item, workspace) ||
        (item.kind === "pullRequest"
          ? carriesPullRequest(workspace, item)
          : item.closingPullRequests.some((pull) => carriesPullRequest(workspace, pull))),
    )
    .toSorted(
      (left, right) =>
        Number(left.status === "archived") - Number(right.status === "archived") ||
        Number(isLinkedByHand(item, right)) - Number(isLinkedByHand(item, left)) ||
        right.createdAt.localeCompare(left.createdAt),
    );
  return ranked[0] ?? null;
}

export function inboxBucket(item: InboxItem, workspace: Workspace | null): IssueBucket {
  if (item.kind === "pullRequest") return item.state === "open" ? "open" : "done";
  return issueBucket(
    item,
    workspace !== null && workspace.status !== "archived" && workspace.status !== "archiving",
  );
}

const PICK_UP_ORDER = ["todo", "open", "backlog", "draft"];

/** What to pick up first; equal ones keep the newest activity on top. */
export function pickUpRank(item: InboxItem): number {
  const rank = PICK_UP_ORDER.indexOf(item.issueState?.name.toLowerCase() ?? "");
  return rank === -1 ? 0 : rank;
}

/** The issues and pull request of its checked-out branch, such as "Issue #12 · PR #30". */
export function workspaceWorkLabel(workspace: Workspace): string | null {
  const pullRequest =
    workspace.pullRequest?.number ??
    workspace.linkedPullRequestNumber ??
    (workspace.checkout.type === "pullRequest" ? workspace.checkout.number : null);
  const parts = [
    ...workspaceIssueNumbers(workspace).map((number) => `Issue #${number}`),
    ...(pullRequest === null ? [] : [`PR #${pullRequest}`]),
  ];
  return parts.length === 0 ? null : parts.join(" · ");
}

export function newWorkspaceSeedFor(item: LinkableItem): NewWorkspaceSeed {
  return item.kind === "pullRequest"
    ? {
        checkout: {
          type: "pullRequest",
          number: item.number,
          title: item.title,
          baseBranch: item.baseBranch ?? "",
        },
      }
    : { issue: { number: item.number, title: item.title, url: item.url } };
}

export type InboxAgentAction = "investigate" | "fix" | "review" | "address-reviews" | "fix-checks";

export const INBOX_ACTION_LABELS: Record<InboxAgentAction, string> = {
  investigate: "Investigate",
  fix: "Fix",
  review: "Review",
  "address-reviews": "Address reviews",
  "fix-checks": "Fix failing checks",
};

/** Actions that fit the item, the one its attention asks for first. */
export function inboxActionsFor(item: InboxItem, viewer: string): ReadonlyArray<InboxAgentAction> {
  if (item.kind === "issue") return ["fix", "investigate"];
  const authored = item.author?.login.toLowerCase() === viewer.toLowerCase();
  const first: Partial<Record<InboxAttentionReason, InboxAgentAction>> = {
    "review-requested": "review",
    "changes-requested": "address-reviews",
    "checks-failing": "fix-checks",
  };
  const fromAttention = item.attention.flatMap((reason) => {
    const action = first[reason];
    return action === undefined ? [] : [action];
  });
  const defaults: ReadonlyArray<InboxAgentAction> = authored
    ? ["address-reviews", "fix-checks", "review"]
    : ["review", "address-reviews", "fix-checks"];
  return [...new Set([...fromAttention, ...defaults])];
}

export function inboxActionPrompt(
  action: InboxAgentAction,
  item: Pick<InboxItem, "number" | "title" | "url">,
  repository: string,
): string {
  const ref = `#${item.number} in ${repository} ("${item.title}", ${item.url})`;
  switch (action) {
    case "investigate":
      return `Investigate issue ${ref}. Read it with \`gh issue view ${item.number} --comments\`, find the cause in the code, and report what you found and how you would fix it. Don't change any code yet.`;
    case "fix":
      return `Fix issue ${ref}. Read it with \`gh issue view ${item.number} --comments\`, implement the fix, run the checks that cover it, then open a pull request with \`Closes #${item.number}\` in its description.`;
    case "review":
      return `Review pull request ${ref}. Read the description and diff with \`gh pr view ${item.number}\` and \`gh pr diff ${item.number}\`, then list real problems by severity with file and line. Don't push changes.`;
    case "address-reviews":
      return `Address the review feedback on pull request ${ref}. Read the reviews and inline threads (\`gh pr view ${item.number} --comments\` and \`gh api repos/${repository}/pulls/${item.number}/comments\`), make the requested changes, run the checks that cover them, push, and reply on each thread with what changed.`;
    case "fix-checks":
      return `The checks on pull request ${ref} are failing. Inspect them with \`gh pr checks ${item.number}\` and the failed logs (\`gh run view <run-id> --log-failed\`), fix the cause, run the checks locally, and push.`;
  }
}

export const ATTENTION_LABELS: Record<InboxAttentionReason, string> = {
  "review-requested": "Review requested",
  "changes-requested": "Changes requested",
  "checks-failing": "Checks failing",
  "new-activity": "New activity",
};

/** Clears new activity at once when an item is opened, ahead of the server's answer. */
export function markItemSeen(
  items: ReadonlyArray<InboxItem>,
  kind: InboxItemKind,
  number: number,
): ReadonlyArray<InboxItem> {
  return items.map((item) =>
    item.kind === kind && item.number === number && item.attention.includes("new-activity")
      ? { ...item, attention: item.attention.filter((reason) => reason !== "new-activity") }
      : item,
  );
}
