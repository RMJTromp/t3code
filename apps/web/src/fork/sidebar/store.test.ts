import { scopedThreadKey, scopeThreadRef } from "@t3tools/client-runtime/environment";
import { EnvironmentId, ThreadId } from "@t3tools/contracts";
import { beforeEach, describe, expect, it } from "vite-plus/test";

import { type RightPanelSurface, useRightPanelStore } from "~/rightPanelStore";

import {
  activateSidebarSection,
  sidebarSections,
  toggleSidebarTerminals,
  useSidebarLayout,
} from "./store";

const ref = scopeThreadRef(EnvironmentId.make("env-1"), ThreadId.make("thread-1"));
const key = scopedThreadKey(ref);

const terminal = (id: string): RightPanelSurface => ({
  id: `terminal:${id}`,
  kind: "terminal",
  resourceId: id,
  terminalIds: [id],
  activeTerminalId: id,
});
const browser: RightPanelSurface = { id: "browser:tab-1", kind: "preview", resourceId: "tab-1" };

beforeEach(() => {
  useSidebarLayout.setState(useSidebarLayout.getInitialState(), true);
  useRightPanelStore.setState({
    byThreadKey: {},
    threadPanelVisibilityByThreadKey: {},
    userActionRevisionByThreadKey: {},
    closeRevisionByThreadKey: {},
  });
});

describe("sidebarSections", () => {
  it("leads with Files and Diffs, keeps terminals and workspace files out of the top", () => {
    const sections = sidebarSections(
      [
        terminal("a"),
        browser,
        {
          id: "file:src/a.ts",
          kind: "file",
          relativePath: "src/a.ts",
          revealLine: null,
          revealRequestId: 1,
        },
        { id: "diff", kind: "diff" },
      ],
      undefined,
      undefined,
    );

    expect(sections.topSurfaces.map((surface) => surface.id)).toEqual([
      "files",
      "diff",
      "browser:tab-1",
    ]);
    expect(sections.topSurface.id).toBe("files");
    expect(sections.terminalSurfaces.map((surface) => surface.id)).toEqual(["terminal:a"]);
  });

  it("falls back to Files and the newest terminal when the remembered tabs are gone", () => {
    const sections = sidebarSections(
      [terminal("a"), terminal("b")],
      "browser:closed",
      "terminal:closed",
    );

    expect(sections.topSurface.id).toBe("files");
    expect(sections.terminalSurface?.id).toBe("terminal:b");
  });
});

describe("opening a terminal", () => {
  it("shows it below without taking the top section's tab away", () => {
    useSidebarLayout.setState({ bottomCollapsed: true });
    const store = useRightPanelStore.getState();
    store.openBrowser(ref, "tab-1");
    store.openTerminal(ref, "t1");

    const layout = useSidebarLayout.getState();
    expect(layout.lastTopByThread[key]).toBe("browser:tab-1");
    expect(layout.lastTerminalByThread[key]).toBe("terminal:t1");
    expect(layout.bottomCollapsed).toBe(false);
  });
});

describe("toggleSidebarTerminals", () => {
  it("brings the terminals up from elsewhere, making one, and folds them only from inside", () => {
    const added: string[] = [];
    const addTerminal = () => {
      added.push("t1");
      useRightPanelStore.getState().openTerminal(ref, "t1");
    };

    toggleSidebarTerminals(ref, addTerminal, false);
    expect(added).toEqual(["t1"]);
    expect(useRightPanelStore.getState().byThreadKey[key]?.isOpen).toBe(true);

    useRightPanelStore.getState().openBrowser(ref, "tab-1");
    toggleSidebarTerminals(ref, addTerminal, false);
    expect(added).toEqual(["t1"]);
    expect(useSidebarLayout.getState().bottomCollapsed).toBe(false);
    expect(useRightPanelStore.getState().byThreadKey[key]?.activeSurfaceId).toBe("terminal:t1");

    toggleSidebarTerminals(ref, addTerminal, true);
    expect(useSidebarLayout.getState().bottomCollapsed).toBe(true);

    toggleSidebarTerminals(ref, addTerminal, false);
    expect(useSidebarLayout.getState().bottomCollapsed).toBe(false);
  });
});

describe("activateSidebarSection", () => {
  it("keeps a just-opened terminal in front when focus lands in the terminals", () => {
    const store = useRightPanelStore.getState();
    store.openBrowser(ref, "tab-1");
    store.openTerminal(ref, "t1");
    store.openTerminal(ref, "t2");
    const active = () => useRightPanelStore.getState().byThreadKey[key]?.activeSurfaceId;

    activateSidebarSection(ref, "terminals");
    expect(active()).toBe("terminal:t2");

    activateSidebarSection(ref, "top");
    expect(active()).toBe("browser:tab-1");

    activateSidebarSection(ref, "terminals");
    expect(active()).toBe("terminal:t2");
  });
});
