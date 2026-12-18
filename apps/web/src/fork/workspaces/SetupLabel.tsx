import type { ReactNode } from "react";

import { useActiveWorkspaceLocation } from "./useActiveWorkspaceLocation";
import { useWorkspaceSetupPending } from "./useWorkspaceSetupPending";

export function SetupLabel({ children }: { readonly children: ReactNode }) {
  const { environmentId, worktreePath } = useActiveWorkspaceLocation();
  return useWorkspaceSetupPending(environmentId, worktreePath) ? "Setting up workspace…" : children;
}
