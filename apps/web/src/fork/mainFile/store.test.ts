import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import { EnvironmentId, ThreadId } from "@t3tools/contracts";
import { beforeEach, describe, expect, it, vi } from "vite-plus/test";

import { selectThreadRightPanelState, useRightPanelStore } from "~/rightPanelStore";

import { mainFileScope, openDiffInMainView, setMainFileShown, useMainFileStore } from "./store";

const environmentId = EnvironmentId.make("env-1");
const worktreeChat = scopeThreadRef(environmentId, ThreadId.make("worktree-chat"));
const siblingChat = scopeThreadRef(environmentId, ThreadId.make("sibling-chat"));
const rootChat = scopeThreadRef(environmentId, ThreadId.make("root-chat"));
const unknownChat = scopeThreadRef(environmentId, ThreadId.make("unknown"));

vi.mock("~/state/entities", () => ({
  readThreadShell: (ref: { threadId: string }) =>
    ({
      "worktree-chat": { projectId: "project", worktreePath: "/work/oslo" },
      "sibling-chat": { projectId: "project", worktreePath: "/work/oslo" },
      "root-chat": { projectId: "project", worktreePath: null },
    })[ref.threadId] ?? null,
  readProject: () => ({ workspaceRoot: "/repo" }),
}));

const surfacesOf = (ref: typeof worktreeChat) =>
  selectThreadRightPanelState(useRightPanelStore.getState().byThreadKey, ref).surfaces;

beforeEach(() => {
  useMainFileStore.setState({ byScope: {} });
  useRightPanelStore.setState({
    byThreadKey: {},
    threadPanelVisibilityByThreadKey: {},
    userActionRevisionByThreadKey: {},
    closeRevisionByThreadKey: {},
  });
});

describe("opening a file", () => {
  it("shows it in the main view of the chat's checkout instead of the right panel", () => {
    useRightPanelStore.getState().openFile(worktreeChat, "src/a.ts", 12);

    expect(useMainFileStore.getState().byScope[mainFileScope(environmentId, "/work/oslo")]).toEqual(
      { kind: "file", relativePath: "src/a.ts", revealLine: 12, revealRequestId: 1, shown: true },
    );
    expect(surfacesOf(worktreeChat)).toEqual([]);
  });

  it("shares one file tab between chats of the same worktree, apart from the project root", () => {
    const store = useRightPanelStore.getState();
    store.openFile(worktreeChat, "src/a.ts");
    store.openFile(siblingChat, "src/b.ts");
    store.openFile(rootChat, "README.md");

    const { byScope } = useMainFileStore.getState();
    expect(byScope[mainFileScope(environmentId, "/work/oslo")]?.relativePath).toBe("src/b.ts");
    expect(byScope[mainFileScope(environmentId, "/repo")]?.relativePath).toBe("README.md");
  });

  it("brings a file hidden behind a chat back to the front and reveals the line again", () => {
    const scope = mainFileScope(environmentId, "/work/oslo");
    useRightPanelStore.getState().openFile(worktreeChat, "src/a.ts", 3);
    setMainFileShown(scope, false);
    useRightPanelStore.getState().openFile(worktreeChat, "src/a.ts", 3);

    expect(useMainFileStore.getState().byScope[scope]).toMatchObject({
      shown: true,
      revealRequestId: 2,
    });
  });

  it("keeps the right panel for the folder browser and for threads without a checkout", () => {
    const store = useRightPanelStore.getState();
    store.openFile(worktreeChat, ".");
    store.openFile(unknownChat, "src/a.ts");

    expect(surfacesOf(worktreeChat).map((surface) => surface.kind)).toEqual(["files"]);
    expect(surfacesOf(unknownChat).map((surface) => surface.kind)).toEqual(["file"]);
    expect(useMainFileStore.getState().byScope).toEqual({});
  });

  it("holds one file or one diff at a time, each replacing the other", () => {
    const scope = mainFileScope(environmentId, "/work/oslo");
    useRightPanelStore.getState().openFile(worktreeChat, "src/a.ts", 4);
    openDiffInMainView(siblingChat, "src/b.ts");

    expect(useMainFileStore.getState().byScope[scope]).toMatchObject({
      kind: "diff",
      relativePath: "src/b.ts",
      revealLine: null,
    });

    useRightPanelStore.getState().openFile(worktreeChat, "src/a.ts");
    expect(useMainFileStore.getState().byScope[scope]).toMatchObject({
      kind: "file",
      relativePath: "src/a.ts",
    });
  });
});
