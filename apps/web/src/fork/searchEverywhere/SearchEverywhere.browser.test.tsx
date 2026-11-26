import { EnvironmentId, ThreadId } from "@t3tools/contracts";
import { describe, expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import { act, render } from "../../../test/render";
import { dispatchCommandPalette, useCommandPaletteStore } from "../../commandPaletteStore";
import { CommandPalette } from "../../components/CommandPalette";
import { useRightPanelStore } from "../../rightPanelStore";
import { installSearchEverywhere } from "./install";
import { useSearchEverywhereStore } from "./state";

const threadRef = {
  environmentId: EnvironmentId.make("local"),
  threadId: ThreadId.make("thread"),
};

const fixtures = vi.hoisted(() => ({
  files: [
    "src/WorkspaceService.ts",
    ...Array.from({ length: 7 }, (_, index) => `src/workspace/part${index}.ts`),
    "README.md",
  ],
}));

vi.mock("~/hooks/useActiveProjectTarget", () => ({
  useActiveProjectTarget: () => ({
    environmentId: threadRef.environmentId,
    cwd: "/workspace",
    projectName: "workspace",
    threadRef,
  }),
}));
vi.mock("~/state/session", async (original) => ({
  ...(await original<typeof import("~/state/session")>()),
  readEnvironmentScope: () => true,
}));
vi.mock("~/state/queries", async (original) => {
  const actual = await original<typeof import("~/state/queries")>();
  return {
    ...actual,
    useProjectPathSearch: (
      target: { environmentId: unknown; query: string | null },
      limit: number,
    ) => {
      const query = target.query?.trim().toLowerCase() ?? "";
      const entries =
        target.environmentId === null || query.length === 0
          ? []
          : fixtures.files
              .filter((path) => path.toLowerCase().includes(query))
              .slice(0, limit)
              .map((path) => ({ path, kind: "file" as const }));
      return {
        entries,
        error: null,
        isPending: false,
        searchedTarget: target,
        searchedQuery: query,
        truncated: false,
        refresh: () => {},
      };
    },
    useProjectContentSearch: (target: { environmentId: unknown; query: string }) => {
      const query = target.query.trim();
      const matches =
        target.environmentId === null || query.length === 0
          ? []
          : Array.from({ length: 8 }, (_, index) => ({
              path: `src/workspace/part${index}.ts`,
              lineNumber: index + 10,
              lineContent: `  const ${query} = ${index};`,
              matchRanges: [{ start: 8, end: 8 + query.length }],
            }));
      return {
        canReadFiles: true,
        isCheckingAccess: false,
        hasQuery: query.length > 0,
        isPending: false,
        error: null,
        invalidRegex: false,
        truncated: false,
        matches,
      };
    },
  };
});

const doubleShift = () => userEvent.keyboard("{Shift}{Shift}");
const palette = () => page.getByTestId("command-palette");
const tab = (name: string) => page.getByTestId(`search-everywhere-tab-${name}`);
const input = () => page.getByRole("combobox");

function setup() {
  useCommandPaletteStore.setState(useCommandPaletteStore.getInitialState(), true);
  useSearchEverywhereStore.setState(useSearchEverywhereStore.getInitialState(), true);
  return { [Symbol.dispose]: installSearchEverywhere() };
}

describe("Search Everywhere", () => {
  it("opens on double Shift and carries the query from tab to tab", async () => {
    using _searchEverywhere = setup();
    await using _screen = await render(<CommandPalette>{null}</CommandPalette>);

    await doubleShift();
    await expect.element(palette()).toHaveAttribute("data-palette-mode", "files");
    await expect.element(tab("files")).toHaveAttribute("aria-pressed", "true");
    await expect.element(input()).toHaveFocus();

    await input().fill("WorkspaceService");
    await expect.element(page.getByRole("option", { name: /WorkspaceService\.ts/ })).toBeVisible();

    await userEvent.keyboard("{Tab}");
    await expect.element(palette()).toHaveAttribute("data-palette-mode", "content");
    await expect.element(tab("text")).toHaveAttribute("aria-pressed", "true");
    await expect.element(input()).toHaveValue("WorkspaceService");
    await expect.element(input()).toHaveFocus();

    await userEvent.keyboard("{Tab}");
    await expect.element(palette()).toHaveAttribute("data-palette-mode", "command");
    await expect.element(tab("actions")).toHaveAttribute("aria-pressed", "true");
    await expect.element(input()).toHaveValue("WorkspaceService");

    await userEvent.keyboard("{Shift>}{Tab}{/Shift}");
    await expect.element(tab("text")).toHaveAttribute("aria-pressed", "true");
    await expect.element(input()).toHaveValue("WorkspaceService");

    await userEvent.keyboard("{Escape}");
    await expect.element(palette()).not.toBeInTheDocument();
    expect(useCommandPaletteStore.getState().open).toBe(false);
  });

  it("cycles tabs on another double Shift and reopens on the last tab", async () => {
    using _searchEverywhere = setup();
    await using _screen = await render(<CommandPalette>{null}</CommandPalette>);

    await doubleShift();
    await expect.element(tab("files")).toHaveAttribute("aria-pressed", "true");
    await doubleShift();
    await expect.element(tab("text")).toHaveAttribute("aria-pressed", "true");
    await doubleShift();
    await expect.element(tab("actions")).toHaveAttribute("aria-pressed", "true");
    await doubleShift();
    await expect.element(tab("all")).toHaveAttribute("aria-pressed", "true");

    await userEvent.keyboard("{Escape}");
    await expect.element(palette()).not.toBeInTheDocument();

    await doubleShift();
    await expect.element(tab("all")).toHaveAttribute("aria-pressed", "true");
    await expect.element(input()).toHaveValue("");
  });

  it("switches tabs when a tab is clicked, without taking focus from the input", async () => {
    using _searchEverywhere = setup();
    await using _screen = await render(<CommandPalette>{null}</CommandPalette>);

    await doubleShift();
    await input().fill("part");
    const mouseDown = new MouseEvent("mousedown", { bubbles: true, cancelable: true });
    await act(() => {
      tab("all").element().dispatchEvent(mouseDown);
      (tab("all").element() as HTMLElement).click();
    });
    expect(mouseDown.defaultPrevented).toBe(true);
    await expect.element(tab("all")).toHaveAttribute("aria-pressed", "true");
    await expect.element(input()).toHaveValue("part");
    await expect.element(input()).toHaveFocus();
  });

  it("shows files, palette results and text together on the All tab", async () => {
    using _searchEverywhere = setup();
    using openFile = vi
      .spyOn(useRightPanelStore.getState(), "openFile")
      .mockImplementation(() => {});
    await using _screen = await render(<CommandPalette>{null}</CommandPalette>);

    await act(() => useSearchEverywhereStore.setState({ lastTab: "all" }));
    await doubleShift();
    await expect.element(tab("all")).toHaveAttribute("aria-pressed", "true");
    await input().fill("part");

    await expect.element(page.getByText("Files", { exact: true })).toBeVisible();
    await expect.element(page.getByText("Text", { exact: true })).toBeVisible();
    await expect.element(page.getByRole("option", { name: /part0\.ts/ }).first()).toBeVisible();
    await expect
      .element(page.getByRole("option", { name: "Show all matching files" }))
      .toBeVisible();
    await expect
      .element(page.getByRole("option", { name: "Show all 8 text results" }))
      .toBeInTheDocument();

    await userEvent.keyboard("{Enter}");
    expect(openFile).toHaveBeenCalledExactlyOnceWith(
      threadRef,
      "src/workspace/part0.ts",
      undefined,
    );
    expect(useCommandPaletteStore.getState().open).toBe(false);
  });

  it("opens a text match at its line from the All tab", async () => {
    using _searchEverywhere = setup();
    using openFile = vi
      .spyOn(useRightPanelStore.getState(), "openFile")
      .mockImplementation(() => {});
    await using _screen = await render(<CommandPalette>{null}</CommandPalette>);

    await act(() => useSearchEverywhereStore.setState({ lastTab: "all" }));
    await doubleShift();
    await input().fill("needle");
    await page.getByRole("option", { name: /src\/workspace\/part2\.ts:12/ }).click();
    expect(openFile).toHaveBeenCalledExactlyOnceWith(threadRef, "src/workspace/part2.ts", 12);
  });

  it("jumps from the All tab's Show all row to the Files tab with the query", async () => {
    using _searchEverywhere = setup();
    await using _screen = await render(<CommandPalette>{null}</CommandPalette>);

    await act(() => useSearchEverywhereStore.setState({ lastTab: "all" }));
    await doubleShift();
    await input().fill("part");
    await page.getByRole("option", { name: "Show all matching files" }).click();

    await expect.element(tab("files")).toHaveAttribute("aria-pressed", "true");
    await expect.element(input()).toHaveValue("part");
    await expect.element(page.getByRole("option", { name: /part6\.ts/ })).toBeVisible();
  });

  it("leaves the plain palette untabbed and turns it into Search Everywhere on double Shift", async () => {
    using _searchEverywhere = setup();
    await using _screen = await render(<CommandPalette>{null}</CommandPalette>);

    await act(() => dispatchCommandPalette({ _tag: "ToggleMode", mode: "files" }));
    await expect.element(palette()).toHaveAttribute("data-palette-mode", "files");
    await expect.element(tab("files")).not.toBeInTheDocument();

    await userEvent.keyboard("{Escape}");
    await expect.element(palette()).toHaveAttribute("data-palette-mode", "command");

    await doubleShift();
    await expect.element(tab("actions")).toHaveAttribute("aria-pressed", "true");
    await doubleShift();
    await expect.element(tab("all")).toHaveAttribute("aria-pressed", "true");

    await userEvent.keyboard("{Escape}");
    await act(() => dispatchCommandPalette({ _tag: "ToggleMode", mode: "command" }));
    await expect.element(palette()).toHaveAttribute("data-palette-mode", "command");
    await expect.element(tab("all")).not.toBeInTheDocument();
  });

  it("does not open while typing capitals in a field outside the palette", async () => {
    using _searchEverywhere = setup();
    await using _screen = await render(
      <CommandPalette>
        <input aria-label="Outside" />
      </CommandPalette>,
    );
    await page.getByLabelText("Outside").click();
    await userEvent.keyboard("Hello World");
    expect(useCommandPaletteStore.getState().open).toBe(false);
  });
});
