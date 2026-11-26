import { isCommandPaletteMounted } from "~/commandPaletteStore";

import { installDoubleShift } from "./doubleShift";
import { toggleSearchEverywhere } from "./state";

function isInsideShortcutRecorderOrConfirmation(target: EventTarget | null): boolean {
  return (
    target instanceof Element &&
    target.closest('[data-keybinding-capture], [role="alertdialog"]') !== null
  );
}

export function installSearchEverywhere(): () => void {
  return installDoubleShift(window, (event) => {
    if (!isCommandPaletteMounted() || isInsideShortcutRecorderOrConfirmation(event.target)) return;
    toggleSearchEverywhere();
  });
}
