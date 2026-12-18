import type { IssueState } from "@t3tools/contracts";
import { CircleDashedIcon } from "lucide-react";

import type { Icon } from "../../components/Icons";
import { PULL_REQUEST_STATE_PRESENTATION } from "../../components/pullRequest/pullRequestIcons";

function progressIcon(arc: string): Icon {
  return function IssueProgressIcon(props) {
    return (
      <svg
        viewBox="0 0 24 24"
        fill="none"
        stroke="currentColor"
        strokeWidth={2}
        strokeLinecap="round"
        {...props}
      >
        <circle cx={12} cy={12} r={10} />
        <path d={arc} />
      </svg>
    );
  };
}

const MARKS: Partial<Record<string, { readonly Icon: Icon; readonly toneClassName?: string }>> = {
  draft: {
    Icon: CircleDashedIcon,
    toneClassName: PULL_REQUEST_STATE_PRESENTATION.draft.toneClassName,
  },
  todo: { Icon: progressIcon("M12 6.5a5.5 5.5 0 0 1 5.5 5.5") },
  "in progress": { Icon: progressIcon("M12 6.5a5.5 5.5 0 0 1 0 11") },
  "in review": { Icon: progressIcon("M12 6.5a5.5 5.5 0 1 1-5.5 5.5") },
};

export const forkIssueStatusMark = ({ name }: IssueState) => MARKS[name.toLowerCase()];
