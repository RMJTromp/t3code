import type { EnvironmentId } from "@t3tools/contracts";

import { useWorkspaceForPath } from "./state";

export function useWorkspaceSetupPending(
  environmentId: EnvironmentId | null,
  worktreePath: string | null,
): boolean {
  const workspace = useWorkspaceForPath(environmentId, worktreePath);
  return (
    workspace !== null &&
    workspace.setupPending &&
    (workspace.status === "creating" || workspace.status === "ready")
  );
}
