import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";

import { isWithinRoot } from "../../workspace/KnownWorkspaces.ts";
import type { ThreadWorkspace } from "../../workspace/WorkspaceFolders.ts";

const NOTES_DIR_NAME = ".context";
const EXCLUDE_PATTERN = `${NOTES_DIR_NAME}/`;

export const makeAgentContext = Effect.gen(function* () {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;

  const findExcludeFile = Effect.fn("AgentContext.findExcludeFile")(function* (
    projectRoot: string,
  ) {
    let directory = projectRoot;
    while (true) {
      const dotGit = path.join(directory, ".git");
      const info = yield* fileSystem.stat(dotGit).pipe(Effect.option);
      if (info._tag === "Some" && info.value.type === "Directory") {
        return path.join(dotGit, "info", "exclude");
      }
      if (info._tag === "Some" && info.value.type === "File") {
        const gitDir = /^gitdir:\s*(.+?)\s*$/m.exec(yield* fileSystem.readFileString(dotGit))?.[1];
        if (gitDir === undefined) return null;
        const adminDir = path.resolve(directory, gitDir);
        const commonDir = yield* fileSystem
          .readFileString(path.join(adminDir, "commondir"))
          .pipe(Effect.option);
        const repositoryDir =
          commonDir._tag === "Some" ? path.resolve(adminDir, commonDir.value.trim()) : adminDir;
        return path.join(repositoryDir, "info", "exclude");
      }
      const parent = path.dirname(directory);
      if (parent === directory) return null;
      directory = parent;
    }
  });

  /**
   * The project's shared notes folder, made on demand and kept out of git through the
   * repository's exclude file, which every worktree of it reads. Null when the root is gone.
   */
  const prepareNotesDir = Effect.fn("AgentContext.prepareNotesDir")(
    function* (projectRoot: string) {
      if (!(yield* fileSystem.exists(projectRoot))) return null;
      const notesDir = path.join(projectRoot, NOTES_DIR_NAME);
      yield* fileSystem.makeDirectory(notesDir, { recursive: true });
      const exclude = yield* findExcludeFile(projectRoot);
      if (exclude === null) return notesDir;
      const current = yield* fileSystem
        .readFileString(exclude)
        .pipe(Effect.orElseSucceed(() => ""));
      const lines = current.split(/\r?\n/).map((line) => line.trim());
      if (lines.includes(EXCLUDE_PATTERN) || lines.includes(`/${EXCLUDE_PATTERN}`)) {
        return notesDir;
      }
      yield* fileSystem.makeDirectory(path.dirname(exclude), { recursive: true });
      const separator = current === "" || current.endsWith("\n") ? "" : "\n";
      yield* fileSystem.writeFileString(exclude, `${current}${separator}${EXCLUDE_PATTERN}\n`);
      return notesDir;
    },
    Effect.catch((cause) =>
      Effect.logWarning("Could not prepare the project's agent notes folder.", cause).pipe(
        Effect.as(null),
      ),
    ),
  );

  /**
   * The thread's workspace with its notes folder, granted when it lies outside `cwd`, and
   * whether T3 Code assigned the thread its worktree.
   */
  const withAgentContext = (input: {
    readonly workspace: ThreadWorkspace | undefined;
    readonly cwd: string;
    readonly notesDir: string | null;
    readonly assignedWorktree: boolean;
  }) => {
    const folders = input.workspace?.folders ?? [];
    const extraRoots = input.workspace?.extraRoots ?? [];
    if (input.notesDir === null && !input.assignedWorktree) {
      return folders.length === 0 ? undefined : input.workspace;
    }
    const granted =
      input.notesDir === null || isWithinRoot(path, input.notesDir, input.cwd)
        ? []
        : [input.notesDir];
    return {
      folders,
      extraRoots: [...new Set([...extraRoots, ...granted])],
      ...(input.notesDir === null ? {} : { notesDir: input.notesDir }),
      ...(input.assignedWorktree ? { assignedWorktree: true } : {}),
    };
  };

  return { prepareNotesDir, withAgentContext };
});
