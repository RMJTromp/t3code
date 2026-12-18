import type { InboxAttentionReason, InboxItem, IssueBucket, Workspace } from "@t3tools/contracts";
import { ArchiveIcon, LayersIcon, MessageSquareIcon } from "lucide-react";
import { memo } from "react";

import { IssueStateGlyph } from "../../components/issue/issuePresentation";
import {
  PULL_REQUEST_PAGE_ROW_CLASS,
  PULL_REQUEST_ROW_CLASS,
  PULL_REQUEST_ROW_NUMBER_CLASS,
  PullRequestRowAuthor,
  PullRequestRowLines,
} from "../../components/pullRequest/PullRequestListRow";
import {
  PullRequestLabelChip,
  PullRequestReviewDecisionGlyph,
  PullRequestStateGlyph,
  pullRequestChecksStatePresentation,
} from "../../components/pullRequest/pullRequestPresentation";
import { Badge } from "../../components/ui/badge";
import { SharedTooltipTrigger } from "../../components/ui/shared-tooltip";
import { cn } from "../../lib/utils";
import { type IssueMoves, IssueRowActions, IssueStatusMenu } from "./IssueRowActions";
import { workspaceBranchLabel } from "../workspaces/logic";
import { ATTENTION_LABELS } from "./logic";

const ATTENTION_BADGES: Record<
  Exclude<InboxAttentionReason, "new-activity">,
  "info" | "warning" | "error"
> = {
  "review-requested": "info",
  "changes-requested": "warning",
  "checks-failing": "error",
};

function InboxItemGlyph({ item, moves }: { item: InboxItem; moves: IssueMoves | null }) {
  if (item.issueState === null) {
    return <PullRequestStateGlyph state={item.state} isDraft={item.isDraft} />;
  }
  return moves === null ? (
    <IssueStateGlyph state={item.issueState} />
  ) : (
    <IssueStatusMenu item={item} current={item.issueState} {...moves} />
  );
}

function ChecksGlyph({ checks }: { checks: NonNullable<InboxItem["checks"]> }) {
  const presentation = pullRequestChecksStatePresentation(checks);
  return (
    <SharedTooltipTrigger
      render={<span className="inline-flex shrink-0" />}
      label={presentation.label}
    >
      <presentation.Icon aria-hidden className={cn("size-3.5", presentation.toneClassName)} />
      <span className="sr-only">{presentation.label}</span>
    </SharedTooltipTrigger>
  );
}

function InboxRowImpl({
  item,
  bucket,
  workspace,
  selected,
  moves,
  onSelect,
  onOpenWorkspace,
}: {
  item: InboxItem;
  bucket: IssueBucket;
  workspace: Workspace | null;
  selected: boolean;
  /** Null for pull requests, and for issues the viewer cannot move. */
  moves: IssueMoves | null;
  onSelect: (item: InboxItem) => void;
  onOpenWorkspace: (workspace: Workspace) => void;
}) {
  const unread = item.attention.includes("new-activity");
  const badges = item.attention.filter(
    (reason): reason is keyof typeof ATTENTION_BADGES => reason !== "new-activity",
  );
  const hasMenu = moves !== null && item.issueState !== null;
  const lead = (
    <span
      className={cn(
        "relative inline-flex shrink-0 items-center justify-center",
        hasMenu ? "mt-2 ml-2 size-6" : "mt-0.5 w-4",
      )}
    >
      <InboxItemGlyph item={item} moves={moves} />
      {unread ? (
        <span
          aria-label={ATTENTION_LABELS["new-activity"]}
          className={cn(
            "absolute size-1.5 rounded-full bg-info",
            hasMenu ? "top-0.5 left-0" : "-top-0.5 -left-1.5",
          )}
        />
      ) : null}
    </span>
  );
  return (
    <div
      className={cn(
        "group/inbox-row relative flex items-start rounded-md [content-visibility:auto] [contain-intrinsic-block-size:58px]",
        selected ? "bg-accent" : "hover:bg-accent/60",
      )}
    >
      {hasMenu ? lead : null}
      <button
        type="button"
        aria-current={selected ? "true" : undefined}
        onClick={() => onSelect(item)}
        className={cn(
          PULL_REQUEST_ROW_CLASS,
          PULL_REQUEST_PAGE_ROW_CLASS,
          "items-start",
          hasMenu && "pl-1",
          unread && "font-semibold",
        )}
      >
        {hasMenu ? null : lead}
        <PullRequestRowLines
          number={<span className={PULL_REQUEST_ROW_NUMBER_CLASS}>#{item.number}</span>}
          title={item.title}
          signals={
            <>
              {item.checks === null ? null : <ChecksGlyph checks={item.checks} />}
              {item.reviewDecision === null ? null : (
                <PullRequestReviewDecisionGlyph decision={item.reviewDecision} />
              )}
            </>
          }
          status={
            item.commentCount > 0 ? (
              <span className="flex items-center gap-0.5 text-muted-foreground tabular-nums">
                <MessageSquareIcon aria-hidden className="size-3" />
                {item.commentCount}
              </span>
            ) : null
          }
          meta={
            <>
              <PullRequestRowAuthor
                actor={item.author}
                className="min-w-3.5 max-w-32"
                labelClassName="truncate"
              />
              {badges.map((reason) => (
                <Badge key={reason} size="sm" variant={ATTENTION_BADGES[reason]}>
                  {ATTENTION_LABELS[reason]}
                </Badge>
              ))}
              {workspace === null ? null : (
                <SharedTooltipTrigger
                  render={
                    <span className="flex min-w-0 items-center gap-1 rounded-full border border-border/70 px-1.5 text-3xs" />
                  }
                  label={`Workspace on ${workspaceBranchLabel(workspace)}${workspace.status === "archived" ? " (archived)" : ""}`}
                >
                  {workspace.status === "archived" ? (
                    <ArchiveIcon aria-hidden className="size-2.5 shrink-0" />
                  ) : (
                    <LayersIcon aria-hidden className="size-2.5 shrink-0" />
                  )}
                  <span className="max-w-24 truncate">{workspaceBranchLabel(workspace)}</span>
                </SharedTooltipTrigger>
              )}
              {item.labels.slice(0, 2).map((label) => (
                <PullRequestLabelChip key={label.name} label={label} />
              ))}
            </>
          }
          metaClassName={cn("mt-0.5 font-normal", unread && "text-foreground/80")}
          updatedAt={item.updatedAt}
        />
      </button>
      {moves === null || bucket === "done" ? null : (
        <span
          className={cn(
            "absolute top-1.5 right-1.5 flex items-center gap-1 rounded-md bg-background",
            !selected &&
              "pointer-events-none opacity-0 group-focus-within/inbox-row:pointer-events-auto group-focus-within/inbox-row:opacity-100 group-hover/inbox-row:pointer-events-auto group-hover/inbox-row:opacity-100",
          )}
        >
          <IssueRowActions
            item={item}
            bucket={bucket}
            workspace={workspace}
            onOpenWorkspace={onOpenWorkspace}
            {...moves}
          />
        </span>
      )}
    </div>
  );
}

export const InboxRow = memo(InboxRowImpl);
