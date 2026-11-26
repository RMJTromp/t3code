import type { ScopedThreadRef } from "@t3tools/contracts";

import { requestWorkspaceFocus } from "~/lib/workspaceFocus";
import { useRightPanelStore } from "~/rightPanelStore";

/** Opens the file in the right panel with the caret in its editor, at `line` when given. */
export function openFileForEditing(threadRef: ScopedThreadRef, path: string, line?: number) {
  useRightPanelStore.getState().openFile(threadRef, path, line);
  requestWorkspaceFocus({ area: "panel", selector: "[data-file-content-focus]" });
}
