import type { InboxAttentionReason, InboxItem, Workspace } from "@t3tools/contracts";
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
import { ATTENTION_LABELS } from "./logic";

const ATTENTION_BADGES: Record<
  Exclude<InboxAttentionReason, "new-activity">,
  "info" | "warning" | "error"
> = {
  "review-requested": "info",
  "changes-requested": "warning",
  "checks-failing": "error",
};

export function InboxItemGlyph({ item, className }: { item: InboxItem; className?: string }) {
  return item.kind === "pullRequest" ? (
    <PullRequestStateGlyph
      state={item.state}
      isDraft={item.isDraft}
      {...(className === undefined ? {} : { className })}
    />
  ) : (
    <IssueStateGlyph
      state={
        item.state === "open"
          ? { category: "open", name: "Open" }
          : { category: "closed", name: "Closed", closeReason: "completed" }
      }
      {...(className === undefined ? {} : { className })}
    />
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
  workspace,
  selected,
  onSelect,
}: {
  item: InboxItem;
  workspace: Workspace | null;
  selected: boolean;
  onSelect: (item: InboxItem) => void;
}) {
  const unread = item.attention.includes("new-activity");
  const badges = item.attention.filter(
    (reason): reason is keyof typeof ATTENTION_BADGES => reason !== "new-activity",
  );
  return (
    <button
      type="button"
      aria-current={selected ? "true" : undefined}
      onClick={() => onSelect(item)}
      className={cn(
        PULL_REQUEST_ROW_CLASS,
        PULL_REQUEST_PAGE_ROW_CLASS,
        "items-start [content-visibility:auto] [contain-intrinsic-block-size:58px]",
        selected ? "bg-accent" : "hover:bg-accent/60",
        unread && "font-semibold",
      )}
    >
      <span className="relative mt-0.5 inline-flex w-4 shrink-0 justify-center">
        <InboxItemGlyph item={item} />
        {unread ? (
          <span
            aria-label={ATTENTION_LABELS["new-activity"]}
            className="absolute -top-0.5 -left-1.5 size-1.5 rounded-full bg-info"
          />
        ) : null}
      </span>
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
                label={`Workspace on ${workspace.branch}${workspace.status === "archived" ? " (archived)" : ""}`}
              >
                {workspace.status === "archived" ? (
                  <ArchiveIcon aria-hidden className="size-2.5 shrink-0" />
                ) : (
                  <LayersIcon aria-hidden className="size-2.5 shrink-0" />
                )}
                <span className="max-w-24 truncate">{workspace.branch}</span>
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
  );
}

export const InboxRow = memo(InboxRowImpl);
