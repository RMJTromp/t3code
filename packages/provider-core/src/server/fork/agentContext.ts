const LINE_BREAKING = /[\p{Cc}\p{Zl}\p{Zp}]/gu;

const quotedPath = (value: string) =>
  value.replaceAll(LINE_BREAKING, "?").replaceAll("<", "‹").replaceAll(">", "›");

const BRANCH_PULL_REQUEST =
  "- A thread's pull request is its checked-out branch's; T3 Code links it automatically. Don't link other pull requests; use watch_pull_request to wait on one.";

export function buildAgentContextInstructions(input: {
  readonly cwd: string | null;
  readonly notesDir?: string | undefined;
  readonly assignedWorktree?: boolean | undefined;
}): string {
  const notes =
    input.notesDir === undefined
      ? []
      : [
          `- Notes folder: ${quotedPath(input.notesDir)}. Git ignores it. It belongs to this checkout and the task in it; other checkouts keep their own. Keep your memories, findings, plans, scratch files and screenshots there, not in the repository. Check it when you start a task, and before you finish, save what the next agent should know. One topic per file with a descriptive name; update a file rather than adding a duplicate.`,
        ];
  const worktree =
    input.assignedWorktree === true && input.cwd !== null
      ? [
          `- T3 Code assigned you this worktree: ${quotedPath(input.cwd)}, on a branch it named for you. Make your changes only there. Never create, switch or rename a branch or a worktree, or move to another checkout, unless the user explicitly asks you to.`,
        ]
      : [];
  if (notes.length === 0 && worktree.length === 0) return "";
  return ["<agent_context>", ...notes, ...worktree, BRANCH_PULL_REQUEST, "</agent_context>"].join(
    "\n",
  );
}
