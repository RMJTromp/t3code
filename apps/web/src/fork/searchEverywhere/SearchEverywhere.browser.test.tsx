import { RegistryContext } from "@effect/atom-react";
import {
  createMemoryHistory,
  createRootRoute,
  createRoute,
  createRouter,
  RouterProvider,
} from "@tanstack/react-router";
import { BearerConnectionTarget } from "@t3tools/client-runtime/connection";
import type { EnvironmentCatalogState } from "@t3tools/client-runtime/state/connections";
import {
  AuthStandardClientScopes,
  EnvironmentId,
  type ProjectSearchContentsResult,
  type ProjectSearchEntriesResult,
  ProjectId,
  ThreadId,
} from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as Option from "effect/Option";
import { AsyncResult, AtomRegistry } from "effect/reactivity";
import type { ReactNode } from "react";
import { describe, expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import { act, render } from "../../../test/render";
import { dispatchCommandPalette, useCommandPaletteStore } from "../../commandPaletteStore";
import { CommandPalette } from "../../components/CommandPalette";
import { PROJECT_FILE_PICKER_RESULT_LIMIT } from "../../components/files/ProjectFilePicker.logic";
import { DraftId, useComposerDraftStore } from "../../composerDraftStore";
import { environmentCatalog } from "../../connection/catalog";
import { connectionAtomRuntime } from "../../connection/runtime";
import { useRightPanelStore } from "../../rightPanelStore";
import { appAtomRegistry } from "../../rpc/atomRegistry";
import { projectContentSearch, projectEnvironment } from "../../state/projects";
import { environmentSession } from "../../state/session";
import { environmentShell } from "../../state/shell";
import { installSearchEverywhere } from "./install";
import { useSearchEverywhereStore } from "./state";

const threadRef = {
  environmentId: EnvironmentId.make("local"),
  threadId: ThreadId.make("thread"),
};
const { environmentId } = threadRef;
const projectId = ProjectId.make("project");
const draftId = DraftId.make("draft");
const cwd = "/workspace";
const files = [
  "src/WorkspaceService.ts",
  ...Array.from({ length: 7 }, (_, index) => `src/workspace/part${index}.ts`),
  "README.md",
];

const fileResults = (query: string, limit: number): ProjectSearchEntriesResult => ({
  entries: files
    .filter((path) => path.toLowerCase().includes(query.toLowerCase()))
    .slice(0, limit)
    .map((path) => ({ path, kind: "file" })),
  truncated: false,
});

const textResults = (query: string): ProjectSearchContentsResult => ({
  matches: Array.from({ length: 8 }, (_, index) => ({
    path: `src/workspace/part${index}.ts`,
    lineNumber: index + 10,
    lineContent: `  const ${query} = ${index};`,
    matchRanges: [{ start: 8, end: 8 + query.length }],
  })),
  truncated: false,
});

const session = AsyncResult.success({
  authenticated: true,
  scopes: AuthStandardClientScopes,
} as never);

const catalog: EnvironmentCatalogState = {
  isReady: true,
  entries: new Map([
    [
      environmentId,
      {
        target: new BearerConnectionTarget({
          environmentId,
          connectionId: environmentId,
          label: environmentId,
        }),
        profile: Option.none(),
        enabled: true,
      },
    ],
  ]),
};

const shell = {
  status: "live",
  snapshot: Option.some({
    projects: [{ id: projectId, title: "workspace", workspaceRoot: cwd, scripts: [] }],
    threads: [],
    archivedThreads: [],
  }),
  error: Option.none(),
};

const searches = ["", "WorkspaceService", "part", "needle"].flatMap((query) => [
  ...[7, PROJECT_FILE_PICKER_RESULT_LIMIT].map(
    (limit) =>
      [
        projectEnvironment.searchEntries({
          environmentId,
          input: { cwd, query, limit, kind: "file" },
        }),
        AsyncResult.success(fileResults(query, limit)),
      ] as const,
  ),
  [
    projectContentSearch({
      environmentId,
      input: { cwd, query, limit: 500, caseSensitive: false, wholeWord: false, useRegex: false },
    }),
    AsyncResult.success(textResults(query)),
  ] as const,
]);

function makeWorkspaceRegistry() {
  const seeds = [
    [connectionAtomRuntime, AsyncResult.success(Context.empty())],
    [environmentCatalog.catalogAtom, AsyncResult.success(catalog)],
    [environmentShell.stateAtom(environmentId), AsyncResult.success(shell)],
    [environmentSession.sessionStateAtom(environmentId), session],
    ...searches,
  ] as const;
  const registry = AtomRegistry.make({
    initialValues: seeds.map(([atom, value]) => [atom, value, { skipInitialRun: true }] as const),
  });
  for (const [atom] of seeds) registry.mount<unknown>(atom);
  return registry;
}

async function renderInWorkspace(ui: ReactNode) {
  await using stack = new AsyncDisposableStack();
  const registry = makeWorkspaceRegistry();
  stack.defer(() => registry.dispose());
  const rootRoute = createRootRoute();
  const router = createRouter({
    routeTree: rootRoute.addChildren([
      createRoute({
        getParentRoute: () => rootRoute,
        path: "/draft/$draftId",
        component: () => ui,
      }),
    ]),
    history: createMemoryHistory({ initialEntries: [`/draft/${draftId}`] }),
  });
  await router.load();
  stack.use(
    await render(
      <RegistryContext.Provider value={registry}>
        <RouterProvider router={router as never} />
      </RegistryContext.Provider>,
      { router: false },
    ),
  );
  return stack.move();
}

const doubleShift = () => userEvent.keyboard("{Shift}{Shift}");
const palette = () => page.getByTestId("command-palette");
const tab = (name: string) => page.getByTestId(`search-everywhere-tab-${name}`);
const input = () => page.getByRole("combobox");

function setup() {
  useCommandPaletteStore.setState(useCommandPaletteStore.getInitialState(), true);
  useSearchEverywhereStore.setState(useSearchEverywhereStore.getInitialState(), true);
  const stack = new DisposableStack();
  const sessionAtom = environmentSession.sessionStateAtom(environmentId);
  appAtomRegistry.ensureNode(sessionAtom).setInitialValue(session);
  stack.defer(appAtomRegistry.mount(sessionAtom));
  useComposerDraftStore.getState().setProjectDraftThreadId({ environmentId, projectId }, draftId, {
    threadId: threadRef.threadId,
  });
  stack.defer(installSearchEverywhere());
  return stack;
}

describe("Search Everywhere", () => {
  it("opens on double Shift and carries the query from tab to tab", async () => {
    using _searchEverywhere = setup();
    await using _screen = await renderInWorkspace(<CommandPalette>{null}</CommandPalette>);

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
    await using _screen = await renderInWorkspace(<CommandPalette>{null}</CommandPalette>);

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
    await using _screen = await renderInWorkspace(<CommandPalette>{null}</CommandPalette>);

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
    await using _screen = await renderInWorkspace(<CommandPalette>{null}</CommandPalette>);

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
    expect(openFile).toHaveBeenCalledExactlyOnceWith(threadRef, "src/workspace/part0.ts");
    expect(useCommandPaletteStore.getState().open).toBe(false);
  });

  it("opens a text match at its line from the All tab", async () => {
    using _searchEverywhere = setup();
    using openFile = vi
      .spyOn(useRightPanelStore.getState(), "openFile")
      .mockImplementation(() => {});
    await using _screen = await renderInWorkspace(<CommandPalette>{null}</CommandPalette>);

    await act(() => useSearchEverywhereStore.setState({ lastTab: "all" }));
    await doubleShift();
    await input().fill("needle");
    await page.getByRole("option", { name: /src\/workspace\/part2\.ts:12/ }).click();
    expect(openFile).toHaveBeenCalledExactlyOnceWith(threadRef, "src/workspace/part2.ts", 12);
  });

  it("jumps from the All tab's Show all row to the Files tab with the query", async () => {
    using _searchEverywhere = setup();
    await using _screen = await renderInWorkspace(<CommandPalette>{null}</CommandPalette>);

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
    await using _screen = await renderInWorkspace(<CommandPalette>{null}</CommandPalette>);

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
    await using _screen = await renderInWorkspace(
      <CommandPalette>
        <input aria-label="Outside" />
      </CommandPalette>,
    );
    await page.getByLabelText("Outside").click();
    await userEvent.keyboard("Hello World");
    expect(useCommandPaletteStore.getState().open).toBe(false);
  });
});
