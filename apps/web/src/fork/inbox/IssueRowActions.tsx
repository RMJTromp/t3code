import {
  ISSUE_IN_PROGRESS,
  isIssueStateNamed,
  type InboxItem,
  type IssueBucket,
  type IssueState,
  type Workspace,
} from "@t3tools/contracts";
import { CheckIcon, LayersIcon, PlayIcon } from "lucide-react";
import { Fragment } from "react";

import { issueStatePresentation } from "../../components/issue/issuePresentation";
import { Button } from "../../components/ui/button";
import { Menu, MenuItem, MenuPopup, MenuSeparator, MenuTrigger } from "../../components/ui/menu";
import { SharedTooltipTrigger } from "../../components/ui/shared-tooltip";
import { cn } from "../../lib/utils";

export interface IssueMoves {
  readonly states: ReadonlyArray<IssueState>;
  readonly onMove: (item: InboxItem, state: IssueState) => void;
}

export function IssueStatusMenu({
  item,
  current,
  states,
  onMove,
}: IssueMoves & { item: InboxItem; current: IssueState }) {
  const presentation = issueStatePresentation(current);
  const others = states.filter((state) => state.name !== current.name);
  return (
    <Menu>
      <MenuTrigger
        render={
          <Button
            size="icon-xs"
            variant="ghost"
            aria-label={`Status of #${item.number}: ${current.name}`}
          />
        }
      >
        <presentation.Icon aria-hidden className={cn("size-4", presentation.toneClassName)} />
      </MenuTrigger>
      <MenuPopup align="start">
        {others.map((state, index) => {
          const option = issueStatePresentation(state);
          return (
            <Fragment key={state.name}>
              {index > 0 && state.category !== others[index - 1]?.category ? (
                <MenuSeparator />
              ) : null}
              <MenuItem onClick={() => onMove(item, state)}>
                <option.Icon
                  aria-hidden
                  className={cn("size-3.5 shrink-0", option.toneClassName)}
                />
                {state.name}
              </MenuItem>
            </Fragment>
          );
        })}
      </MenuPopup>
    </Menu>
  );
}

export function IssueRowActions({
  item,
  bucket,
  workspace,
  states,
  onMove,
  onOpenWorkspace,
}: IssueMoves & {
  item: InboxItem;
  bucket: Exclude<IssueBucket, "done">;
  workspace: Workspace | null;
  onOpenWorkspace: (workspace: Workspace) => void;
}) {
  const started = states.find((state) => isIssueStateNamed(state, ISSUE_IN_PROGRESS));
  const finished = states.find((state) => state.closeReason === "completed");
  if (bucket === "open") {
    return started === undefined ? null : (
      <Button size="xs" variant="outline" onClick={() => onMove(item, started)}>
        <PlayIcon />
        Start
      </Button>
    );
  }
  return (
    <>
      {workspace === null || workspace.status === "archived" ? null : (
        <SharedTooltipTrigger
          render={
            <Button
              size="icon-xs"
              variant="outline"
              aria-label="Open workspace"
              onClick={() => onOpenWorkspace(workspace)}
            />
          }
          label="Open workspace"
        >
          <LayersIcon aria-hidden />
        </SharedTooltipTrigger>
      )}
      {finished === undefined ? null : (
        <Button size="xs" variant="outline" onClick={() => onMove(item, finished)}>
          <CheckIcon />
          Done
        </Button>
      )}
    </>
  );
}
