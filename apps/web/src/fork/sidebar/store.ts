import type { ScopedThreadRef } from "@t3tools/contracts";
import { scopedThreadKey } from "@t3tools/client-runtime/environment";
import { create } from "zustand";
import { createJSONStorage, persist } from "zustand/middleware";

import { resolveStorage } from "~/lib/storage";
import { focusTerminal } from "~/lib/terminalFocus";
import {
  type RightPanelSurface,
  selectThreadRightPanelState,
  useRightPanelStore,
} from "~/rightPanelStore";

type TerminalSurface = Extract<RightPanelSurface, { kind: "terminal" }>;

interface SidebarLayoutState {
  /** Share of the sidebar's height the top section takes while both are open. */
  readonly topShare: number;
  readonly topCollapsed: boolean;
  readonly bottomCollapsed: boolean;
  readonly lastTopByThread: Readonly<Record<string, string>>;
  readonly lastTerminalByThread: Readonly<Record<string, string>>;
}

export const useSidebarLayout = create<SidebarLayoutState>()(
  persist(
    (): SidebarLayoutState => ({
      topShare: 0.6,
      topCollapsed: false,
      bottomCollapsed: false,
      lastTopByThread: {},
      lastTerminalByThread: {},
    }),
    {
      name: "t3fork:sidebar-layout:v1",
      storage: createJSONStorage(() =>
        resolveStorage(typeof window !== "undefined" ? window.localStorage : undefined),
      ),
    },
  ),
);

const PINNED_TOP: ReadonlyArray<RightPanelSurface> = [
  { id: "files", kind: "files" },
  { id: "diff", kind: "diff" },
];
export const PINNED_TOP_IDS: ReadonlySet<string> = new Set(PINNED_TOP.map((surface) => surface.id));

/** Files open in the main view; only attachments still show here. */
function belongsOnTop(surface: RightPanelSurface): boolean {
  if (surface.kind === "terminal") return false;
  if (surface.kind === "file") return surface.attachment !== undefined;
  return !PINNED_TOP_IDS.has(surface.id);
}

export interface SidebarSections {
  /** Files and Diffs first, whether or not the panel has made them yet. */
  readonly topSurfaces: ReadonlyArray<RightPanelSurface>;
  readonly topSurface: RightPanelSurface;
  readonly terminalSurfaces: ReadonlyArray<TerminalSurface>;
  readonly terminalSurface: TerminalSurface | null;
}

export function sidebarSections(
  surfaces: ReadonlyArray<RightPanelSurface>,
  lastTopId: string | undefined,
  lastTerminalId: string | undefined,
): SidebarSections {
  const pinned = PINNED_TOP.map(
    (fallback) => surfaces.find((surface) => surface.id === fallback.id) ?? fallback,
  );
  const topSurfaces = [...pinned, ...surfaces.filter(belongsOnTop)];
  const terminalSurfaces = surfaces.filter(
    (surface): surface is TerminalSurface => surface.kind === "terminal",
  );
  return {
    topSurfaces,
    topSurface: topSurfaces.find((surface) => surface.id === lastTopId) ?? pinned[0]!,
    terminalSurfaces,
    terminalSurface:
      terminalSurfaces.find((surface) => surface.id === lastTerminalId) ??
      terminalSurfaces.at(-1) ??
      null,
  };
}

export function useSidebarSections(
  threadKey: string | null,
  surfaces: ReadonlyArray<RightPanelSurface>,
): SidebarSections {
  const lastTopId = useSidebarLayout((state) =>
    threadKey === null ? undefined : state.lastTopByThread[threadKey],
  );
  const lastTerminalId = useSidebarLayout((state) =>
    threadKey === null ? undefined : state.lastTerminalByThread[threadKey],
  );
  return sidebarSections(surfaces, lastTopId, lastTerminalId);
}

export function setTopShare(share: number) {
  useSidebarLayout.setState({ topShare: Math.min(0.85, Math.max(0.15, share)) });
}

export function toggleSidebarSection(section: "top" | "bottom") {
  useSidebarLayout.setState((state) =>
    section === "top"
      ? { topCollapsed: !state.topCollapsed }
      : { bottomCollapsed: !state.bottomCollapsed },
  );
}

/**
 * Cmd+J: from outside the terminals, brings them up and puts the cursor in one,
 * making one when there is none; from inside a terminal, folds them away.
 */
export function toggleSidebarTerminals(
  ref: ScopedThreadRef,
  addTerminal: () => void,
  focusedInTerminals: boolean,
): "folded" | "shown" {
  const store = useRightPanelStore.getState();
  const panel = selectThreadRightPanelState(store.byThreadKey, ref);
  const { bottomCollapsed, lastTerminalByThread } = useSidebarLayout.getState();
  if (focusedInTerminals && panel.isOpen && !bottomCollapsed) {
    useSidebarLayout.setState({ bottomCollapsed: true });
    return "folded";
  }
  useSidebarLayout.setState({ bottomCollapsed: false });
  store.show(ref);
  const terminals = panel.surfaces.filter(
    (surface): surface is TerminalSurface => surface.kind === "terminal",
  );
  const target =
    terminals.find((surface) => surface.id === lastTerminalByThread[scopedThreadKey(ref)]) ??
    terminals.at(-1);
  if (!target) {
    addTerminal();
    return "shown";
  }
  store.activateSurface(ref, target.id);
  focusTerminal(ref, target.activeTerminalId);
  return "shown";
}

// Whatever the panel last brought forward picks that section's tab: a new terminal
// shows in the bottom section without taking the top one away.
useRightPanelStore.subscribe((state, previous) => {
  if (state.byThreadKey === previous.byThreadKey) return;
  const layout = useSidebarLayout.getState();
  const lastTop: Record<string, string> = { ...layout.lastTopByThread };
  const lastTerminal: Record<string, string> = { ...layout.lastTerminalByThread };
  let changed = false;
  let openedTerminal = false;
  for (const [threadKey, panel] of Object.entries(state.byThreadKey)) {
    if (panel === previous.byThreadKey[threadKey]) continue;
    const active = panel.surfaces.find((surface) => surface.id === panel.activeSurfaceId);
    if (!active) continue;
    const remembered = active.kind === "terminal" ? lastTerminal : lastTop;
    if (remembered[threadKey] === active.id) continue;
    remembered[threadKey] = active.id;
    changed = true;
    if (active.kind === "terminal") {
      const wasKnown = previous.byThreadKey[threadKey]?.surfaces.some(
        (surface) => surface.id === active.id,
      );
      openedTerminal ||= wasKnown !== true;
    }
  }
  if (!changed) return;
  useSidebarLayout.setState({
    lastTopByThread: lastTop,
    lastTerminalByThread: lastTerminal,
    ...(openedTerminal ? { bottomCollapsed: false } : {}),
  });
});

/**
 * Focus moving into a section makes its tab the panel's active one, so terminal shortcuts
 * act on the terminal in use. Read at focus time: a terminal opened a moment ago owns it.
 */
export function activateSidebarSection(ref: ScopedThreadRef, section: "top" | "terminals") {
  const store = useRightPanelStore.getState();
  const panel = selectThreadRightPanelState(store.byThreadKey, ref);
  const active = panel.surfaces.find((surface) => surface.id === panel.activeSurfaceId);
  const wantsTerminal = section === "terminals";
  if ((active?.kind === "terminal") === wantsTerminal) return;
  const layout = useSidebarLayout.getState();
  const key = scopedThreadKey(ref);
  const remembered = wantsTerminal ? layout.lastTerminalByThread[key] : layout.lastTopByThread[key];
  const target = panel.surfaces.find(
    (surface) => surface.id === remembered && (surface.kind === "terminal") === wantsTerminal,
  );
  if (target) store.activateSurface(ref, target.id);
}

export function sidebarThreadKey(ref: ScopedThreadRef | null): string | null {
  return ref === null ? null : scopedThreadKey(ref);
}
