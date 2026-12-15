import type { EnvironmentId, ProjectId } from "@t3tools/contracts";
import { useNavigate, useSearch } from "@tanstack/react-router";
import { InboxIcon } from "lucide-react";

import { Button } from "../../components/ui/button";
import { SharedTooltipTrigger } from "../../components/ui/shared-tooltip";
import { cn } from "../../lib/utils";
import { useInboxCounts } from "../workspaces/state";
import { ATTENTION_LABELS } from "./logic";

export function InboxButton({
  environmentId,
  projectId,
  projectTitle,
}: {
  environmentId: EnvironmentId;
  projectId: ProjectId;
  projectTitle: string;
}) {
  const navigate = useNavigate();
  const counts = useInboxCounts(environmentId, projectId);
  const search = useSearch({ strict: false });
  const viewing =
    "tab" in search && search.environmentId === environmentId && search.projectId === projectId;
  const total = (counts?.pullRequests ?? 0) + (counts?.issues ?? 0);
  const label =
    total === 0 ? (
      `Inbox for ${projectTitle}`
    ) : (
      <span className="flex flex-col gap-0.5">
        <span className="font-medium">
          {total} {total === 1 ? "item needs" : "items need"} you
        </span>
        {counts?.reasons.map(({ reason, count }) => (
          <span key={reason} className="text-muted-foreground">
            {ATTENTION_LABELS[reason]}: {count}
          </span>
        ))}
      </span>
    );
  return (
    <span
      className={cn(
        total > 0 || viewing
          ? "flex"
          : "hidden group-focus-within/project:flex group-hover/project:flex",
      )}
    >
      <SharedTooltipTrigger
        render={
          <Button
            size={total > 0 ? "xs" : "icon-xs"}
            variant={viewing ? "secondary" : "ghost-muted"}
            aria-label={
              total > 0
                ? `Inbox for ${projectTitle}, ${total} need you`
                : `Inbox for ${projectTitle}`
            }
            onClick={() =>
              void navigate({
                to: "/inbox",
                search: {
                  environmentId,
                  projectId,
                  tab: "pullRequest",
                  scope: "mine",
                  state: "open",
                },
              })
            }
          />
        }
        label={label}
      >
        <InboxIcon />
        {total > 0 ? (
          <span className="rounded-full bg-info px-1 text-3xs font-semibold leading-3.5 text-white tabular-nums">
            {total > 99 ? "99+" : total}
          </span>
        ) : null}
      </SharedTooltipTrigger>
    </span>
  );
}
