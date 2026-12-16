import {
  assignsOnStart,
  ISSUE_IN_PROGRESS,
  ISSUE_TODO,
  isIssueStateNamed,
  IssueTrackerKind,
  type EnvironmentId,
  type InboxItem,
  type InboxResult,
  type IssueState,
} from "@t3tools/contracts";
import { useAtomValue } from "@effect/atom-react";
import { squashAtomCommandFailure } from "@t3tools/client-runtime/state/runtime";

import { issuePanelReference } from "../../components/issue/useIssueIntentPrefetch";
import { readableFailure } from "../../components/pullRequest/pullRequestDetail.logic";
import { toastManager } from "../../components/ui/toast";
import { issueEnvironment, refreshIssueLists } from "../../state/issues";
import { useAtomCommand } from "../../state/use-atom-command";
import { cachedIssue, showIssueMove } from "./useInbox";

/** The state that brings an issue back; one that had no status before goes to Todo. */
function stateBefore(
  previous: IssueState,
  states: ReadonlyArray<IssueState>,
): IssueState | undefined {
  return (
    states.find((state) => state.name === previous.name) ??
    states.find((state) =>
      previous.category === "open"
        ? isIssueStateNamed(state, ISSUE_TODO)
        : state.category === "closed" && state.closeReason === previous.closeReason,
    )
  );
}

export function useMoveIssue(environmentId: EnvironmentId, inbox: InboxResult | null) {
  const allowed = useAtomValue(issueEnvironment.setState.permissionAtom(environmentId));
  const setState = useAtomCommand(issueEnvironment.setState, { reportFailure: false });
  const update = useAtomCommand(issueEnvironment.update, { reportFailure: false });
  if (!allowed || inbox === null) return null;
  const { projectId, host, repository, viewer, issueStates } = inbox;
  const project = { environmentId, projectId };

  const referenceTo = (number: number) =>
    issuePanelReference({
      projectId,
      tracker: IssueTrackerKind.make("github"),
      host,
      scope: repository,
      key: String(number),
    });

  const move = (number: number, issueState: IssueState) =>
    showIssueMove({ project, number, issueState }, async () => {
      const result = await setState({
        environmentId,
        input: { ...referenceTo(number), state: issueState.name },
      });
      if (result._tag === "Success") return true;
      toastManager.add({
        type: "error",
        title: `Could not move #${number} to ${issueState.name}`,
        description: readableFailure(squashAtomCommandFailure(result), "GitHub refused it."),
      });
      return false;
    });

  const assign = async (number: number, assignees: ReadonlyArray<string>) => {
    const result = await update({
      environmentId,
      input: { ...referenceTo(number), assignees: [...assignees] },
    });
    return result._tag === "Success";
  };

  return async (item: InboxItem, target: IssueState) => {
    const { number, issueState: previous } = item;
    if (previous === null) return;
    const moved = await move(number, target);
    const assigned =
      moved &&
      isIssueStateNamed(target, ISSUE_IN_PROGRESS) &&
      assignsOnStart(item, viewer) &&
      (await assign(number, [viewer]));
    refreshIssueLists(environmentId);
    if (!moved) return;

    const back = stateBefore(previous, issueStates);
    const undo = async (restored: IssueState) => {
      toastManager.close(toastId);
      if ((await move(number, restored)) && assigned) {
        await assign(
          number,
          (cachedIssue(project, number)?.assignees ?? [])
            .map(({ login }) => login)
            .filter((login) => login.toLowerCase() !== viewer.toLowerCase()),
        );
      }
      refreshIssueLists(environmentId);
    };
    const toastId = toastManager.add({
      type: "success",
      title: `Moved #${number} to ${target.name}`,
      ...(back === undefined
        ? {}
        : { actionProps: { children: "Undo", onClick: () => void undo(back) } }),
    });
  };
}
