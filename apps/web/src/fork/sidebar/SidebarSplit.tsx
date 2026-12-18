import {
  ChevronDownIcon,
  ChevronUpIcon,
  PanelTopCloseIcon,
  PanelTopOpenIcon,
  PlusIcon,
  TerminalSquareIcon,
} from "lucide-react";
import { type PointerEvent, type ReactNode, useRef } from "react";

import { Button } from "~/components/ui/button";
import { Menu, MenuItem, MenuPopup, MenuTrigger } from "~/components/ui/menu";
import { PanelTabCloseButton } from "~/components/ui/panel-tab-close-button";
import { ScrollArea } from "~/components/ui/scroll-area";
import { cn } from "~/lib/utils";
import type { RightPanelSurface } from "~/rightPanelStore";

import { setTopShare, toggleSidebarSection, useSidebarLayout } from "./store";

type TerminalSurface = Extract<RightPanelSurface, { kind: "terminal" }>;

export interface SidebarTerminalsProps {
  readonly surfaces: ReadonlyArray<TerminalSurface>;
  readonly active: TerminalSurface | null;
  readonly labelOf: (surface: TerminalSurface, index: number) => string;
  readonly available: boolean;
  readonly onActivate: (surface: TerminalSurface) => void;
  readonly onClose: (surface: TerminalSurface) => void;
  readonly onNewTerminal: () => void;
  /** Script entries for the "+" menu; without any, "+" opens a terminal directly. */
  readonly scriptItems: ReactNode;
  readonly hasScripts: boolean;
  readonly content: ReactNode;
  readonly onFocus: () => void;
}

/** The sidebar's two sections: the open tab on top, terminals below, split by a handle. */
export function SidebarSplit(props: {
  readonly top: ReactNode;
  readonly onFocusTop: () => void;
  readonly terminals: SidebarTerminalsProps;
}) {
  const { topShare, topCollapsed, bottomCollapsed } = useSidebarLayout();
  const containerRef = useRef<HTMLDivElement>(null);
  const bothOpen = !topCollapsed && !bottomCollapsed;

  const startResize = (event: PointerEvent<HTMLDivElement>) => {
    const container = containerRef.current;
    if (!container || !bothOpen) return;
    event.preventDefault();
    const handle = event.currentTarget;
    handle.setPointerCapture(event.pointerId);
    const bounds = container.getBoundingClientRect();
    const move = (moveEvent: globalThis.PointerEvent) =>
      setTopShare((moveEvent.clientY - bounds.top) / bounds.height);
    const end = () => {
      handle.removeEventListener("pointermove", move);
      handle.removeEventListener("pointerup", end);
      handle.removeEventListener("pointercancel", end);
    };
    handle.addEventListener("pointermove", move);
    handle.addEventListener("pointerup", end);
    handle.addEventListener("pointercancel", end);
  };

  return (
    <div ref={containerRef} className="flex min-h-0 flex-1 flex-col" data-sidebar-split>
      <div
        className={cn("flex min-h-0 flex-col", topCollapsed && "hidden")}
        style={bothOpen ? { flex: `${topShare} 1 0` } : { flex: "1 1 0" }}
        onFocusCapture={props.onFocusTop}
        data-sidebar-top
      >
        {props.top}
      </div>
      <SidebarTerminals
        {...props.terminals}
        collapsed={bottomCollapsed}
        grow={bothOpen ? 1 - topShare : 1}
        fillsSidebar={topCollapsed}
        onResizeStart={startResize}
      />
    </div>
  );
}

function SidebarTerminals(
  props: SidebarTerminalsProps & {
    readonly collapsed: boolean;
    readonly grow: number;
    readonly fillsSidebar: boolean;
    readonly onResizeStart: (event: PointerEvent<HTMLDivElement>) => void;
  },
) {
  const { active } = props;
  return (
    <div
      className={cn("flex min-h-0 flex-col border-border border-t", props.collapsed && "flex-none")}
      style={props.collapsed ? undefined : { flex: `${props.grow} 1 0` }}
      onFocusCapture={props.onFocus}
      data-sidebar-terminals
    >
      <div
        role="separator"
        aria-orientation="horizontal"
        aria-label="Resize terminals"
        className={cn(
          "-mt-1 h-1.5 shrink-0",
          !props.collapsed && !props.fillsSidebar && "cursor-row-resize hover:bg-primary/30",
        )}
        onPointerDown={props.onResizeStart}
      />
      <div className="flex h-8 shrink-0 items-center gap-1 pr-1.5 pl-2">
        <ScrollArea radius="none" hideScrollbars scrollFade className="min-w-0 flex-1">
          <div
            role="tablist"
            aria-label="Terminals"
            className="flex h-full w-max min-w-full items-center gap-1"
          >
            {props.surfaces.map((surface, index) => {
              const label = props.labelOf(surface, index);
              const selected = surface.id === active?.id;
              return (
                <div
                  key={surface.id}
                  className={cn(
                    "group/tab flex h-6 max-w-40 shrink-0 cursor-pointer items-center gap-0.5 rounded-md pr-2 pl-1.5 text-xs",
                    selected
                      ? "bg-accent text-foreground"
                      : "text-muted-foreground hover:bg-accent/60 hover:text-foreground",
                  )}
                >
                  <PanelTabCloseButton
                    label={`Close ${label}`}
                    onClick={() => props.onClose(surface)}
                  >
                    <TerminalSquareIcon className="size-3" />
                  </PanelTabCloseButton>
                  <button
                    type="button"
                    role="tab"
                    aria-selected={selected}
                    className="min-w-0 cursor-pointer truncate outline-none focus-visible:underline"
                    onClick={() => {
                      if (props.collapsed) toggleSidebarSection("bottom");
                      props.onActivate(surface);
                    }}
                  >
                    {label}
                  </button>
                </div>
              );
            })}
            {props.hasScripts ? (
              <Menu>
                <MenuTrigger
                  render={
                    <Button
                      aria-label="New terminal or script"
                      size="icon-xs"
                      variant="ghost-muted"
                      disabled={!props.available}
                    />
                  }
                >
                  <PlusIcon className="size-3.5" />
                </MenuTrigger>
                <MenuPopup align="start" side="top" sideOffset={6} className="max-w-64">
                  <MenuItem onClick={props.onNewTerminal}>
                    <TerminalSquareIcon />
                    New terminal
                  </MenuItem>
                  {props.scriptItems}
                </MenuPopup>
              </Menu>
            ) : (
              <Button
                aria-label="New terminal"
                size="icon-xs"
                variant="ghost-muted"
                disabled={!props.available}
                onClick={props.onNewTerminal}
              >
                <PlusIcon className="size-3.5" />
              </Button>
            )}
          </div>
        </ScrollArea>
        <TopSectionToggle />
        <Button
          aria-label={props.collapsed ? "Show terminals" : "Hide terminals"}
          size="icon-xs"
          variant="ghost-muted"
          onClick={() => toggleSidebarSection("bottom")}
        >
          {props.collapsed ? (
            <ChevronUpIcon className="size-3.5" />
          ) : (
            <ChevronDownIcon className="size-3.5" />
          )}
        </Button>
      </div>
      {props.collapsed ? null : (
        <div className="flex min-h-0 flex-1 flex-col">
          {active === null ? (
            <div className="flex flex-1 flex-col items-center justify-center gap-2 text-muted-foreground text-xs">
              <span>No terminals open</span>
              <Button
                size="xs"
                variant="outline"
                disabled={!props.available}
                onClick={props.onNewTerminal}
              >
                <TerminalSquareIcon />
                New terminal
              </Button>
            </div>
          ) : (
            props.content
          )}
        </div>
      )}
    </div>
  );
}

/** Folds the files and diffs away so the terminals take the whole sidebar. */
function TopSectionToggle() {
  const collapsed = useSidebarLayout((state) => state.topCollapsed);
  return (
    <Button
      aria-label={collapsed ? "Show files and diffs" : "Hide files and diffs"}
      size="icon-xs"
      variant="ghost-muted"
      onClick={() => toggleSidebarSection("top")}
    >
      {collapsed ? (
        <PanelTopOpenIcon className="size-3.5" />
      ) : (
        <PanelTopCloseIcon className="size-3.5" />
      )}
    </Button>
  );
}
