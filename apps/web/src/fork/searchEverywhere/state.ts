import { create } from "zustand";

import { dispatchCommandPalette, useCommandPaletteStore } from "~/commandPaletteStore";
import type { SearchOverlayMode } from "~/components/CommandPalette.logic";

export const SEARCH_EVERYWHERE_TABS = ["all", "files", "text", "actions"] as const;
export type SearchEverywhereTab = (typeof SEARCH_EVERYWHERE_TABS)[number];

interface SearchEverywhereState {
  readonly tabbed: boolean;
  readonly commandTab: "all" | "actions";
  readonly lastTab: SearchEverywhereTab;
  /** What the input held when the tab changed, for the next tab's input to start with. */
  readonly carriedQuery: string;
}

export const useSearchEverywhereStore = create<SearchEverywhereState>(() => ({
  tabbed: false,
  commandTab: "all",
  lastTab: "files",
  carriedQuery: "",
}));

let openingTabbed = false;

function tabForMode(mode: SearchOverlayMode, commandTab: "all" | "actions") {
  return mode === "files" ? "files" : mode === "content" ? "text" : commandTab;
}

function nextTab(tab: SearchEverywhereTab, step: 1 | -1): SearchEverywhereTab {
  const index = SEARCH_EVERYWHERE_TABS.indexOf(tab);
  const count = SEARCH_EVERYWHERE_TABS.length;
  return SEARCH_EVERYWHERE_TABS[(index + step + count) % count]!;
}

export function useSearchEverywhereTab(): SearchEverywhereTab | null {
  const mode = useCommandPaletteStore((state) => state.mode);
  const { tabbed, commandTab } = useSearchEverywhereStore();
  return tabbed ? tabForMode(mode, commandTab) : null;
}

export function isSearchEverywhereOpen(): boolean {
  return useCommandPaletteStore.getState().open && useSearchEverywhereStore.getState().tabbed;
}

/** The query a tab's input starts with: what the previous tab held. */
export function searchEverywhereInitialQuery(): string {
  return isSearchEverywhereOpen() ? useSearchEverywhereStore.getState().carriedQuery : "";
}

function readPaletteQuery(): string {
  const input = document.querySelector<HTMLInputElement>("[data-command-palette] input");
  return input?.value ?? "";
}

export function selectSearchEverywhereTab(tab: SearchEverywhereTab, query = readPaletteQuery()) {
  useSearchEverywhereStore.setState({
    tabbed: true,
    lastTab: tab,
    carriedQuery: query,
    ...(tab === "all" || tab === "actions" ? { commandTab: tab } : {}),
  });
  const palette = useCommandPaletteStore.getState();
  openingTabbed = !palette.open;
  if (tab === "files" || tab === "text") {
    const mode = tab === "files" ? "files" : "content";
    if (palette.open && palette.mode === mode) return;
    dispatchCommandPalette({
      _tag: "OpenChildSearch",
      mode,
      context: { query, linkedThreadSearch: null },
    });
    return;
  }
  if (palette.open && palette.mode === "command") return;
  if (!palette.open) {
    dispatchCommandPalette({ _tag: "ToggleMode", mode: "command" });
    return;
  }
  useCommandPaletteStore.setState(
    {
      open: true,
      mode: "command",
      openIntent: null,
      session: palette.session,
      restoredSearch: { query, linkedThreadSearch: null },
    },
    true,
  );
}

export function cycleSearchEverywhereTab(step: 1 | -1) {
  const { mode } = useCommandPaletteStore.getState();
  const { commandTab } = useSearchEverywhereStore.getState();
  selectSearchEverywhereTab(nextTab(tabForMode(mode, commandTab), step));
}

export function toggleSearchEverywhere() {
  const palette = useCommandPaletteStore.getState();
  const { tabbed, lastTab } = useSearchEverywhereStore.getState();
  if (!palette.open) {
    selectSearchEverywhereTab(lastTab, "");
  } else if (tabbed) {
    cycleSearchEverywhereTab(1);
  } else {
    selectSearchEverywhereTab(tabForMode(palette.mode, "actions"));
  }
}

/**
 * A palette shortcut inside Search Everywhere switches to its tab, and closes
 * the window only from that tab. Returns false when it is not handled here.
 */
export function routePaletteShortcutToTab(mode: SearchOverlayMode): boolean {
  if (!isSearchEverywhereOpen()) return false;
  const current = tabForMode(
    useCommandPaletteStore.getState().mode,
    useSearchEverywhereStore.getState().commandTab,
  );
  const target = tabForMode(mode, "actions");
  if (current === target || (mode === "command" && current === "all")) return false;
  selectSearchEverywhereTab(target);
  return true;
}

// Reset on the next open, not on close, so the closing window keeps its tabs while it fades.
useCommandPaletteStore.subscribe((state, previous) => {
  if (!previous.open && state.open && !openingTabbed) {
    useSearchEverywhereStore.setState({ tabbed: false, carriedQuery: "" });
  }
  openingTabbed = false;
});
