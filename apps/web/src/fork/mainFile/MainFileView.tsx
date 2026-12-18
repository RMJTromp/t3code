import type {
  EditorId,
  EnvironmentId,
  ProjectId,
  ResolvedKeybindingsConfig,
  ScopedThreadRef,
} from "@t3tools/contracts";
import { MessageSquareIcon } from "lucide-react";
import { type CSSProperties, lazy, Suspense } from "react";

import type { DraftId } from "~/composerDraftStore";

import { type MainFile, openMainFile } from "./store";

const FilePreviewPanel = lazy(() => import("~/components/files/FilePreviewPanel"));
const DiffPanel = lazy(() => import("~/components/DiffPanel"));

const ignorePendingChange = () => {};

/** The workspace's file, or one file's diff, in the chat column with the chat box below it. */
export function MainFileView(props: {
  readonly scope: string;
  readonly file: MainFile;
  readonly environmentId: EnvironmentId;
  readonly cwd: string;
  readonly projectName: string;
  readonly projectId: ProjectId | undefined;
  readonly threadRef: ScopedThreadRef;
  readonly serverThreadRef: ScopedThreadRef | null;
  readonly composerDraftTarget: ScopedThreadRef | DraftId;
  readonly keybindings: ResolvedKeybindingsConfig;
  readonly availableEditors: ReadonlyArray<EditorId>;
  readonly workspaceMutationId: string | null;
  readonly chatTitle: string;
  /** Height the chat box covers at the bottom of the column; the file scrolls clear of it. */
  readonly bottomInset: number;
}) {
  const { scope } = props;
  return (
    <div
      className="relative flex min-h-0 flex-1 flex-col [&_.file-preview-virtualizer]:pb-(--main-file-bottom-inset)"
      data-main-file-view
      style={{ "--main-file-bottom-inset": `${props.bottomInset + 32}px` } as CSSProperties}
    >
      <Suspense fallback={null}>
        {props.file.kind === "diff" ? (
          <DiffPanel
            mode="embedded"
            threadRef={props.serverThreadRef}
            composerDraftTarget={props.composerDraftTarget}
            workspaceMutationId={props.workspaceMutationId}
            visible
            presentation={{
              kind: "file",
              path: props.file.relativePath,
              revealRequestId: props.file.revealRequestId,
            }}
          />
        ) : (
          <FilePreviewPanel
            key={`${props.environmentId}:${props.cwd}`}
            environmentId={props.environmentId}
            cwd={props.cwd}
            projectName={props.projectName}
            projectId={props.projectId}
            threadRef={props.threadRef}
            composerDraftTarget={props.composerDraftTarget}
            keybindings={props.keybindings}
            availableEditors={props.availableEditors}
            openInShortcutEnabled
            relativePath={props.file.relativePath}
            revealLine={props.file.revealLine}
            revealRequestId={props.file.revealRequestId}
            onOpenFile={(relativePath) => openMainFile(scope, relativePath)}
            onNavigateFolder={(relativePath) => openMainFile(scope, relativePath)}
            folderTrail={undefined}
            onPendingChange={ignorePendingChange}
            selectedFilePending={false}
            workspaceMutationId={props.workspaceMutationId}
            hideExplorer
          />
        )}
      </Suspense>
      <div
        className="pointer-events-none absolute inset-x-0 z-10 flex justify-center"
        style={{ bottom: props.bottomInset }}
      >
        <span className="flex max-w-[min(32rem,90%)] items-center gap-1.5 rounded-t-md border border-b-0 bg-background px-2 py-0.5 text-muted-foreground text-xs">
          <MessageSquareIcon className="size-3 shrink-0" />
          <span className="shrink-0">Sending to</span>
          <span className="truncate font-medium text-foreground">{props.chatTitle}</span>
        </span>
      </div>
    </div>
  );
}
