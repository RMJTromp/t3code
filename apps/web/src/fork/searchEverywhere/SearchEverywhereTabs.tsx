import { isFilesystemBrowseQuery } from "@t3tools/client-runtime/state/projects";
import type { KeyboardEvent } from "react";

import { Kbd } from "~/components/ui/kbd";
import { Toggle, ToggleGroup } from "~/components/ui/toggle-group";

import {
  cycleSearchEverywhereTab,
  isSearchEverywhereOpen,
  SEARCH_EVERYWHERE_TABS,
  type SearchEverywhereTab,
  selectSearchEverywhereTab,
  useSearchEverywhereTab,
} from "./state";

const TAB_LABELS: Record<SearchEverywhereTab, string> = {
  all: "All",
  files: "Files",
  text: "Text",
  actions: "Actions",
};

/** Tab and Shift+Tab switch tabs, except while the palette completes a folder path. */
export function handleSearchEverywhereKeyDown(event: KeyboardEvent<HTMLElement>): void {
  if (!isSearchEverywhereOpen()) return;
  if (event.key !== "Tab" || event.altKey || event.ctrlKey || event.metaKey) return;
  if (event.nativeEvent.isComposing) return;
  const input = event.target instanceof HTMLInputElement ? event.target : null;
  if (input && isFilesystemBrowseQuery(input.value, navigator.platform)) return;
  event.preventDefault();
  event.stopPropagation();
  cycleSearchEverywhereTab(event.shiftKey ? -1 : 1);
}

export function SearchEverywhereTabs() {
  const tab = useSearchEverywhereTab();
  if (tab === null) return null;

  return (
    <div className="flex shrink-0 items-center justify-between gap-3 border-b border-foreground/[0.07] px-2.5 py-2">
      <ToggleGroup
        aria-label="Search in"
        value={[tab]}
        onValueChange={(values) => {
          const next = SEARCH_EVERYWHERE_TABS.find((value) => value === values[0]);
          if (next && next !== tab) selectSearchEverywhereTab(next);
        }}
      >
        {SEARCH_EVERYWHERE_TABS.map((value) => (
          <Toggle
            key={value}
            value={value}
            data-testid={`search-everywhere-tab-${value}`}
            onMouseDown={(event) => event.preventDefault()}
          >
            {TAB_LABELS[value]}
          </Toggle>
        ))}
      </ToggleGroup>
      <span className="flex items-center gap-1.5 text-muted-foreground text-xs max-sm:hidden">
        <Kbd>Tab</Kbd>
        <span>Next tab</span>
      </span>
    </div>
  );
}
