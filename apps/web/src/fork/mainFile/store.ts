import { scopeProjectRef } from "@t3tools/client-runtime/environment";
import type { EnvironmentId, ScopedThreadRef } from "@t3tools/contracts";
import { create } from "zustand";
import { createJSONStorage, persist } from "zustand/middleware";

import { useComposerDraftStore } from "~/composerDraftStore";
import { resolveStorage } from "~/lib/storage";
import { readProject, readThreadShell } from "~/state/entities";

export interface MainFile {
  /** A file's contents, or its changes as the diff panel's current selection shows them. */
  readonly kind: "file" | "diff";
  readonly relativePath: string;
  readonly revealLine: number | null;
  readonly revealRequestId: number;
  /** False while a chat tab is in front; the file keeps its tab. */
  readonly shown: boolean;
}

interface MainFileState {
  readonly byScope: Readonly<Record<string, MainFile>>;
}

/** The one file a workspace shows in the main view, in front of or behind its chats. */
export const useMainFileStore = create<MainFileState>()(
  persist(() => ({ byScope: {} }), {
    name: "t3fork:main-file:v1",
    storage: createJSONStorage(() =>
      resolveStorage(typeof window !== "undefined" ? window.localStorage : undefined),
    ),
  }),
);

/** Chats in the same checkout share one file tab. */
export function mainFileScope(environmentId: EnvironmentId, cwd: string): string {
  return `${environmentId}\u0000${cwd}`;
}

export function mainFileScopeOf(ref: ScopedThreadRef): string | null {
  const shell = readThreadShell(ref);
  const draft = shell ? null : useComposerDraftStore.getState().getDraftSessionByRef(ref);
  const source = shell ?? draft;
  if (!source) return null;
  const cwd =
    source.worktreePath ??
    readProject(scopeProjectRef(ref.environmentId, source.projectId))?.workspaceRoot ??
    null;
  return cwd === null ? null : mainFileScope(ref.environmentId, cwd);
}

function update(scope: string, change: (current: MainFile | undefined) => MainFile | null) {
  useMainFileStore.setState((state) => {
    const current = state.byScope[scope];
    const next = change(current);
    if (next === (current ?? null)) return state;
    const { [scope]: _, ...rest } = state.byScope;
    return { byScope: next === null ? rest : { ...rest, [scope]: next } };
  });
}

export function openMainFile(
  scope: string,
  relativePath: string,
  line?: number,
  kind: MainFile["kind"] = "file",
) {
  update(scope, (current) => ({
    kind,
    relativePath,
    revealLine: line ?? null,
    revealRequestId: (current?.revealRequestId ?? 0) + 1,
    shown: true,
  }));
}

export function setMainFileShown(scope: string, shown: boolean) {
  update(scope, (current) =>
    current === undefined || current.shown === shown ? (current ?? null) : { ...current, shown },
  );
}

export function closeMainFile(scope: string) {
  update(scope, () => null);
}

/** Sends a workspace file to the main view; false when the thread has no checkout to show it in. */
export function openFileInMainView(ref: ScopedThreadRef, relativePath: string, line?: number) {
  const scope = mainFileScopeOf(ref);
  if (scope === null) return false;
  openMainFile(scope, relativePath, line);
  return true;
}

/** Shows a changed file's diff in the main view; false when the thread has no checkout. */
export function openDiffInMainView(ref: ScopedThreadRef, relativePath: string) {
  const scope = mainFileScopeOf(ref);
  if (scope === null) return false;
  openMainFile(scope, relativePath, undefined, "diff");
  return true;
}

export function useMainFile(scope: string | null): MainFile | null {
  return useMainFileStore((state) => (scope === null ? null : (state.byScope[scope] ?? null)));
}
