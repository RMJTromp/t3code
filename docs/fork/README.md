# Fork layer

This fork adds features on top of upstream T3 Code without rewriting upstream code, so
merging upstream stays a routine pull.

## The rule

- Fork logic lives in `fork/` folders: `packages/contracts/src/fork/`,
  `packages/provider-core/src/server/fork/`, `apps/server/src/fork/`, `apps/web/src/fork/`, and
  `docs/fork/`.
- Upstream files only gain imports, one spread per registration list, component mounts, and
  one-line delegations. Every such line carries its feature's tag, such as `// fork:workspaces`
  (or `{/* fork:workspaces */}` in JSX), so `git grep -E "fork:[a-z-]+"` lists every touch point.
- Spreads go at the top of upstream lists, because upstream appends to the end.
- Keep fork RPCs to the three that exist (one command, two streams). Upstream's RPC group sits near
  a TypeScript complexity limit; a new fork RPC can tip the server build into `any` errors. Add a
  `type` to `WorkspaceCommand` instead.
- Fork tables use their own migration ledger (`fork_schema_migrations`), never upstream's numbered
  `Migrations/NNN_*` files.
- Server guards read `WorkspaceOwnership`, a `Context.Reference` with an empty default, so upstream
  layers and tests run unchanged without the fork layer.
- Upstream web hooks import `apps/web/src/fork/workspaces/registry.ts`, not `state.ts`, so their
  module graphs and test mocks never pull in the connection runtime.

Deleting the tagged lines and the `fork/` folders restores upstream behavior.

## Features

Every fork feature, where a user reaches it, and the commit that introduced it. After an upstream
merge, walk this list to confirm each one is still reachable.

| Feature                    | How to reach it                                                                                                                                                                                                                                                                                                                                                                                            | Commits                  |
| -------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------ |
| Workspace sidebar          | Replaces upstream's sidebar: Workspaces by repository, sorted by their latest turn start or end (archived and deleted chats still count), with compact times, spinner and unread state, then Chats.                                                                                                                                                                                                        | `e5d7f528c`, `3f91f1b27` |
| Create a workspace         | **+** on a repository row opens a composer: prompt, model, target branch, a branch or PR to check out, or an issue (`gh`) to attach. The server starts the first chat with the prompt, held until setup finishes, so it sends with no client open. ⌘/Ctrl-click creates at once.                                                                                                                           | `e5d7f528c`, `7167058b4` |
| Tag PRs and issues         | `#` in the chat composer or the new-workspace composer lists open PRs and issues from `gh`; upstream lookup without it.                                                                                                                                                                                                                                                                                    | —                        |
| Chat tabs                  | Tabs under a workspace chat's header, in the order they opened: **+**, close, history to reopen, right-click to mark unread, rename, close others. **+** always opens a new draft; unsent drafts keep an Untitled tab, with an orange dot once they hold text. Closing one discards it, with undo.                                                                                                         | `e5d7f528c`              |
| New chats join a workspace | New chat from the command palette or a shortcut opens in the workspace in view, or asks to create one. Each workspace keeps its draft.                                                                                                                                                                                                                                                                     | `e5d7f528c`              |
| Locked checkout            | Chats in a workspace cannot switch to another checkout in the branch toolbar.                                                                                                                                                                                                                                                                                                                              | `e5d7f528c`              |
| Archive a workspace        | Archive button on a workspace row. One click; script, uncommitted-file, and running-agent failures arrive as toasts.                                                                                                                                                                                                                                                                                       | `e5d7f528c`, `06b1132ca` |
| Workspace scripts          | Cog on a repository row, or **Settings → Projects**: setup, archive, and named scripts. Settings win over `t3.json`.                                                                                                                                                                                                                                                                                       | `3f91f1b27`              |
| Run script                 | Right panel's **+** menu and empty screen. Runs a named script in a terminal; the workspace row shows its name while it runs.                                                                                                                                                                                                                                                                              | `3f91f1b27`, `fee04f460` |
| Setup failure output       | Warning icon on a workspace row whose setup failed; opens the output with retry.                                                                                                                                                                                                                                                                                                                           | `e5d7f528c`              |
| Server guards              | Setup runs once per workspace, storage cleanup keeps workspace worktrees, only archive may remove one, and upstream's auto-settle skips workspace chats.                                                                                                                                                                                                                                                   | `e5d7f528c`              |
| Branch named from the task | After each turn in a chat on a new workspace's city branch, the conversation so far is sent to the branch namer. Setup chores (merges, builds, migrations) come back inconclusive and wait for a later turn; the first turn that shows the task renames the branch, unless it was pushed or has a pull request, following **Settings → Source Control → Worktree branch naming**.                          | —                        |
| Pull request state         | A workspace row's branch icon becomes its PR's state icon: open, draft, merged, or closed.                                                                                                                                                                                                                                                                                                                 | —                        |
| Terminal activity          | A red pulsing dot on a workspace row while a terminal command runs past 5 s, or an agent's background command runs. The spinner also covers setup and subagents. A terminal run of 30 s or more that ends while you are elsewhere marks the row unread and plays the completion sound (not for script terminals).                                                                                          | —                        |
| Attention & notifications  | Unread dots and completion notifications apply only to top-level chats that are done (not waiting on commands or subagents). Pending questions replace the workspace, tab, and chat icon with a chat question icon. Workspace rows show at most one dot, with the blue unread dot taking precedence over the red command dot.                                                                              | —                        |
| Behind the target branch   | **↓N** on a workspace row and beside its chat tabs counts commits on origin's target branch the branch lacks. Clicking it merges them in; conflicts go to an agent in a new chat. With a ready-for-review PR, nothing running, and nothing unpushed, it merges and pushes on its own, after 5 minutes behind and at most every 15. Once the PR merges, the chats settle and the workspace archives itself. | —                        |
| Diff pane defaults         | Opening the diff pane from its toggle, the **+** menu, or after a turn shows **Uncommitted** with every file collapsed, including files that appear later. Turn, tool-call, and commit links still open their target. Tag: `fork:diff-defaults`.                                                                                                                                                           | —                        |
| Antigravity limits         | **Usage → Limits** shows Session and Weekly bars per Antigravity model group once usage access is allowed. Read from agy's own `agy -p /usage --output-format json`, never Google's internal API (removed upstream in #43026). agy reports the keychain account's quota. Tag: `fork:antigravity-limits`.                                                                                                   | —                        |

Restore is implemented on the server (`unarchive`), but since `06b1132ca` the sidebar no longer
lists archived workspaces, so no client reaches it.

## Touch points

| File                                                                                                   | Why                                                                                              |
| ------------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------ |
| `packages/contracts/src/{index,rpc,clientRpcPermissions}.ts`                                           | Export and register the workspace RPCs and client scopes.                                        |
| `packages/client-runtime/src/rpc/client.ts`                                                            | Let clients subscribe to the two workspace streams.                                              |
| `apps/server/src/server.ts`, `ws.ts`, `ws.test.ts`                                                     | Provide the workspace layer and its RPC handlers.                                                |
| `apps/server/src/auth/RpcAuthorization.ts`, `observability/RpcInstrumentation.ts`                      | Scopes and metrics tags for the new RPCs.                                                        |
| `apps/server/src/project/ProjectSetupScriptRunner.ts`                                                  | A workspace runs its setup once; new chats skip the project's setup and wait for it.             |
| `apps/server/src/git/GitWorkflowService.ts`                                                            | Refuse to remove a live workspace's worktree from anywhere but its own archive.                  |
| `packages/provider-core/src/server/{textGeneration,textGenerationOperations}.ts`                       | A workspace branch-name request uses the fork prompt, which may answer inconclusive.             |
| `apps/server/src/storageCleanup.ts`                                                                    | Cleanup policies keep workspace worktrees.                                                       |
| `apps/server/src/orchestration-v2/ThreadSettlementService.ts`                                          | Auto-settle skips workspace chats; they settle when their PR merges.                             |
| `apps/web/src/components/AppSidebarLayout.tsx`                                                         | Mount the workspace sidebar and dialogs.                                                         |
| `apps/web/src/components/ThreadNotificationCoordinator.tsx`                                            | Hold completion notifications while waiting on commands or subagents, and skip remote subagents. |
| `apps/web/src/components/ChatView.tsx`                                                                 | Mount the chat tabs.                                                                             |
| `apps/web/src/components/chat/{ChatComposer,ComposerCommandMenu}.tsx`, `useComposerMenuItems.ts`       | `#` suggestions come from `gh` when it works; issues are a fork menu item.                       |
| `apps/web/src/components/composerContextPresentation.tsx`, `chat/UserMessageContextChips.tsx`          | Issue references render as the same issue chip in the composer and in sent messages.             |
| `apps/web/src/hooks/useHandleNewThread.ts`                                                             | Route new project chats into a workspace and give each workspace its own draft.                  |
| `apps/web/src/hooks/useThreadActions.ts`                                                               | Deleting a workspace's last chat never offers to delete its worktree.                            |
| `apps/web/src/components/BranchToolbarEnvModeSelector.tsx`                                             | Chats in a workspace cannot switch to another checkout.                                          |
| `apps/web/src/components/settings/ProjectSettingsPanel.tsx`                                            | Mount the Workspace scripts section on a project's settings page.                                |
| `apps/web/src/components/RightPanelTabs.tsx`                                                           | Mount the Run script menu in the right panel's "+" menu and empty screen.                        |
| `apps/web/src/components/DiffPanel.tsx`, `chat/useRightPanelActions.ts`, `hooks/useProactivePanels.ts` | Open the diff pane on uncommitted changes and reset its folds (`fork:diff-defaults`).            |
| `apps/server/src/provider/AntigravityProvider.ts`, `Drivers/AntigravityDriver.ts`                      | Read Antigravity limits via agy `/usage`; keep them across checks.                               |

## Merging upstream

1. `git fetch upstream && git merge upstream/main`.
2. Conflicts can only touch the lines above. Re-apply each tagged line where the surrounding code
   moved.
3. Run the fork tests: `vp test run apps/server/src/fork apps/web/src/fork`, then typecheck the
   server and web packages.

To use upstream's sidebar instead, set `t3fork:use-upstream-sidebar` in the browser's localStorage.
That also turns off routing new chats into workspaces.
