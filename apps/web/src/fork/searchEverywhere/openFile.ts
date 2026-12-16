import type { ScopedThreadRef } from "@t3tools/contracts";

import { requestWorkspaceFocus } from "~/lib/workspaceFocus";
import { useRightPanelStore } from "~/rightPanelStore";

import { mainFileScopeOf } from "../mainFile/store";

/** Opens the file with the caret in its editor, at `line` when given. */
export function openFileForEditing(
  threadRef: ScopedThreadRef,
  path: string,
  ...line: [line?: number]
) {
  const inMainView = mainFileScopeOf(threadRef) !== null;
  useRightPanelStore.getState().openFile(threadRef, path, ...line);
  requestWorkspaceFocus(
    inMainView
      ? { area: "conversation", selector: "[data-main-file-view] [data-file-content-focus]" }
      : { area: "panel", selector: "[data-file-content-focus]" },
  );
}
