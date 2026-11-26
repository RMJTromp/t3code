import type { ProjectContentMatch } from "@t3tools/contracts";
import { ArrowRightIcon } from "lucide-react";
import type { ReactNode } from "react";

import { PierreEntryIcon } from "~/components/chat/PierreEntryIcon";
import {
  type CommandPaletteActionItem,
  type CommandPaletteGroup,
  ITEM_ICON_CLASS,
} from "~/components/CommandPalette.logic";
import {
  getProjectFilePickerMatches,
  groupMatchRanges,
} from "~/components/files/ProjectFilePicker.logic";
import { useActiveProjectTarget } from "~/hooks/useActiveProjectTarget";
import { useTheme } from "~/hooks/useTheme";
import { useProjectContentSearch, useProjectPathSearch } from "~/state/queries";

import { openFileForEditing } from "./openFile";
import { selectSearchEverywhereTab, useSearchEverywhereTab } from "./state";

const ALL_TAB_FILE_LIMIT = 6;
const ALL_TAB_TEXT_LIMIT = 6;
const ALL_TAB_TEXT_MIN_QUERY = 3;

export interface AllTabGroups {
  readonly leading: ReadonlyArray<CommandPaletteGroup>;
  readonly trailing: ReadonlyArray<CommandPaletteGroup>;
}

const NO_GROUPS: AllTabGroups = { leading: [], trailing: [] };

function Highlighted(props: {
  readonly value: string;
  readonly ranges: ReadonlyArray<readonly [number, number]>;
}) {
  const parts: ReactNode[] = [];
  let cursor = 0;
  for (const [start, end] of props.ranges) {
    if (start < cursor || end <= start) continue;
    if (cursor < start) parts.push(props.value.slice(cursor, start));
    parts.push(
      <strong className="font-semibold text-foreground" key={start}>
        {props.value.slice(start, end)}
      </strong>,
    );
    cursor = end;
  }
  if (cursor < props.value.length) parts.push(props.value.slice(cursor));
  return <span className="text-muted-foreground">{parts}</span>;
}

/** The line without its indentation, with match ranges moved to match. */
export function trimmedMatchLine(match: Pick<ProjectContentMatch, "lineContent" | "matchRanges">) {
  const indent = match.lineContent.length - match.lineContent.trimStart().length;
  const text = match.lineContent.trim();
  const ranges = match.matchRanges
    .map(
      (range) =>
        [Math.max(0, range.start - indent), Math.min(text.length, range.end - indent)] as const,
    )
    .filter(([start, end]) => end > start)
    .toSorted((left, right) => left[0] - right[0]);
  return { text, ranges };
}

function showAllItem(value: string, title: string, run: () => void): CommandPaletteActionItem {
  return {
    kind: "action",
    value,
    searchTerms: [],
    title,
    icon: <ArrowRightIcon className={ITEM_ICON_CLASS} />,
    keepOpen: true,
    secondary: true,
    run: async () => run(),
  };
}

/** Files and text matches the "All" tab shows around the palette's own results. */
export function useSearchEverywhereAllGroups(query: string): AllTabGroups {
  const enabled = useSearchEverywhereTab() === "all";
  const target = useActiveProjectTarget();
  const { resolvedTheme } = useTheme();
  const trimmed = query.trim();
  const searchable = enabled && target !== null && trimmed.length > 0 && !trimmed.startsWith(">");
  const environmentId = searchable ? target.environmentId : null;
  const cwd = target?.cwd ?? null;

  const fileSearch = useProjectPathSearch(
    { environmentId, cwd, query: trimmed, kind: "file" },
    ALL_TAB_FILE_LIMIT + 1,
  );
  const textSearch = useProjectContentSearch({
    environmentId: trimmed.length >= ALL_TAB_TEXT_MIN_QUERY ? environmentId : null,
    cwd,
    query,
    caseSensitive: false,
    wholeWord: false,
    useRegex: false,
  });

  if (!searchable) return NO_GROUPS;

  const fileMatches = getProjectFilePickerMatches(
    fileSearch.entries,
    fileSearch.searchedQuery,
    ALL_TAB_FILE_LIMIT + 1,
  );
  const fileItems: CommandPaletteActionItem[] = fileMatches
    .slice(0, ALL_TAB_FILE_LIMIT)
    .map((match) => ({
      kind: "action",
      value: `search-everywhere:file:${match.path}`,
      searchTerms: [match.name, match.path],
      title: <Highlighted value={match.name} ranges={groupMatchRanges(match.nameMatchIndices)} />,
      description: (
        <Highlighted value={match.path} ranges={groupMatchRanges(match.pathMatchIndices)} />
      ),
      icon: <PierreEntryIcon pathValue={match.path} kind="file" theme={resolvedTheme} />,
      run: async () => {
        openFileForEditing(target.threadRef, match.path);
      },
    }));
  if (fileMatches.length > ALL_TAB_FILE_LIMIT) {
    fileItems.push(
      showAllItem("search-everywhere:more-files", "Show all matching files", () =>
        selectSearchEverywhereTab("files"),
      ),
    );
  }

  const textMatches = textSearch.matches;
  const textItems: CommandPaletteActionItem[] = textMatches
    .slice(0, ALL_TAB_TEXT_LIMIT)
    .map((match, index) => {
      const line = trimmedMatchLine(match);
      return {
        kind: "action",
        value: `search-everywhere:text:${index}:${match.path}:${match.lineNumber}`,
        searchTerms: [line.text, match.path],
        title: (
          <span className="font-mono text-xs">
            <Highlighted value={line.text} ranges={line.ranges} />
          </span>
        ),
        description: `${match.path}:${match.lineNumber}`,
        icon: <PierreEntryIcon pathValue={match.path} kind="file" theme={resolvedTheme} />,
        run: async () => {
          openFileForEditing(target.threadRef, match.path, match.lineNumber);
        },
      };
    });
  if (textMatches.length > ALL_TAB_TEXT_LIMIT) {
    textItems.push(
      showAllItem(
        "search-everywhere:more-text",
        `Show all ${textSearch.truncated ? `${textMatches.length}+` : textMatches.length} text results`,
        () => selectSearchEverywhereTab("text"),
      ),
    );
  }

  return {
    leading:
      fileItems.length > 0
        ? [{ value: "search-everywhere-files", label: "Files", items: fileItems }]
        : [],
    trailing:
      textItems.length > 0
        ? [{ value: "search-everywhere-text", label: "Text", items: textItems }]
        : [],
  };
}
