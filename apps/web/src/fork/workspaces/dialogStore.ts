import type { EnvironmentId, ProjectId, WorkspaceId, WorkspaceIssue } from "@t3tools/contracts";
import { create } from "zustand";

import type { LinkableItem } from "../inbox/logic";
import type { CheckoutChoice } from "./CheckoutPicker";

interface WorkspaceTarget {
  readonly environmentId: EnvironmentId;
  readonly workspaceId: WorkspaceId;
}

/** What the dialog starts with when opened for a known piece of work, such as an inbox item. */
export interface NewWorkspaceSeed {
  readonly checkout?: CheckoutChoice;
  readonly issue?: WorkspaceIssue;
  readonly prompt?: string;
}

export interface NewWorkspacePreset {
  readonly environmentId: EnvironmentId | null;
  readonly projectId: ProjectId | null;
  readonly seed?: NewWorkspaceSeed;
}

/** The issue or pull request the link dialog picks a workspace for. */
export interface WorkspaceLinkTarget {
  readonly environmentId: EnvironmentId;
  readonly projectId: ProjectId;
  readonly item: LinkableItem;
}

interface ForkWorkspaceDialogState {
  readonly newWorkspace: NewWorkspacePreset | null;
  readonly linkItem: WorkspaceLinkTarget | null;
  readonly log: WorkspaceTarget | null;
}

export const useForkWorkspaceDialogs = create<ForkWorkspaceDialogState>(() => ({
  newWorkspace: null,
  linkItem: null,
  log: null,
}));

export function openNewWorkspaceDialog(
  preset: {
    readonly environmentId: EnvironmentId;
    readonly projectId: ProjectId;
    readonly seed?: NewWorkspaceSeed;
  } | null = null,
): void {
  useForkWorkspaceDialogs.setState({
    newWorkspace: {
      environmentId: preset?.environmentId ?? null,
      projectId: preset?.projectId ?? null,
      ...(preset?.seed === undefined ? {} : { seed: preset.seed }),
    },
  });
}

export function openWorkspaceLinkDialog(target: WorkspaceLinkTarget): void {
  useForkWorkspaceDialogs.setState({ linkItem: target });
}

export function openWorkspaceLog(target: WorkspaceTarget): void {
  useForkWorkspaceDialogs.setState({ log: target });
}

export function closeWorkspaceDialog(kind: keyof ForkWorkspaceDialogState): void {
  useForkWorkspaceDialogs.setState({ [kind]: null });
}
