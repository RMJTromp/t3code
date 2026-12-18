import type { ProjectScript } from "@t3tools/contracts";
import { PlayIcon } from "lucide-react";

import { MenuGroup, MenuGroupLabel, MenuItem, MenuSeparator } from "~/components/ui/menu";

import { workspaceAcceptsChats } from "../workspaces/logic";
import { RunScriptMenu } from "../workspaces/RunScriptMenu";
import { useProjectWorkspaceScripts, useWorkspaceForPath } from "../workspaces/state";
import { useActiveWorkspaceLocation } from "../workspaces/useActiveWorkspaceLocation";

/**
 * The terminals' "+" menu below "New terminal": the project's scripts, each run in
 * a terminal of its own as soon as it is picked.
 */
export function SidebarScriptItems(props: {
  readonly projectScripts: ReadonlyArray<ProjectScript>;
  readonly onRunScript: (script: ProjectScript) => void;
}) {
  const active = useActiveWorkspaceLocation();
  const workspace = useWorkspaceForPath(active.environmentId, active.worktreePath);
  const { scripts } = useProjectWorkspaceScripts(active.environmentId, active.projectId);
  const inWorkspace = workspace !== null && workspaceAcceptsChats(workspace);
  const runnable = scripts.filter((script) => script.command.trim().length > 0);

  return (
    <>
      {inWorkspace ? (
        // Workspace runs track the script, so a second click shows the one already running.
        <RunScriptMenu variant="items" />
      ) : runnable.length > 0 ? (
        <>
          <MenuSeparator />
          <MenuGroup>
            <MenuGroupLabel>Scripts</MenuGroupLabel>
            {runnable.map((script) => (
              <MenuItem
                key={script.id}
                onClick={() =>
                  props.onRunScript({
                    id: script.id,
                    name: script.name.trim() || "Untitled script",
                    command: script.command,
                    icon: "play",
                    runOnWorktreeCreate: false,
                  })
                }
              >
                <PlayIcon />
                <span className="min-w-0 truncate">{script.name.trim() || "Untitled script"}</span>
              </MenuItem>
            ))}
          </MenuGroup>
        </>
      ) : null}
      {props.projectScripts.length > 0 ? (
        <>
          <MenuSeparator />
          <MenuGroup>
            <MenuGroupLabel>Project actions</MenuGroupLabel>
            {props.projectScripts.map((script) => (
              <MenuItem key={script.id} onClick={() => props.onRunScript(script)}>
                <PlayIcon />
                <span className="min-w-0 truncate">{script.name}</span>
              </MenuItem>
            ))}
          </MenuGroup>
        </>
      ) : null}
    </>
  );
}

/** Without anything to run, "+" opens a terminal instead of a one-item menu. */
export function useHasSidebarScripts(projectScripts: ReadonlyArray<ProjectScript>): boolean {
  const active = useActiveWorkspaceLocation();
  const { scripts } = useProjectWorkspaceScripts(active.environmentId, active.projectId);
  return projectScripts.length > 0 || scripts.some((script) => script.command.trim().length > 0);
}
