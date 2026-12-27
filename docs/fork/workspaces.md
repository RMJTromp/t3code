# Workspaces

A workspace is a separate copy of a repository on its own branch, where you can run many chats
side by side. Each one is a git worktree named after a city, such as `oslo`.

## Create a workspace

Click **+** next to a repository in the sidebar to open the new-workspace composer:

- **What do you want to work on?** becomes the workspace's first message. It waits in the chat's
  queue and is sent once setup finishes, even if you close the chat or the app. Until then you can
  edit or cancel it, and queue more messages behind it. Leave it empty to open an empty chat
  instead. The footer picks that chat's model, reasoning, and access, like the chat composer.
- The message box works like the chat composer: Markdown formats as you type, `@` mentions files
  from the repository, `#` tags an open pull request or issue, and `$` or `/` insert the chosen
  agent's skills and commands. Files are
  found in the repository's main folder, since the workspace's folder doesn't exist yet.
- The repository menu at the top left switches repositories.
- The branch next to it is the **target branch**, which the new branch starts from. It defaults
  to the repository's default branch. **Start from remote** in its menu uses origin's latest copy.
- The branch icon at the top right checks out something that already exists instead, or starts a
  new branch stacked on an open pull request. Pick a branch, or an open pull request from **Pull
  requests** to check it out, or click the layers button next to a pull request to stack a new
  branch on top of it locally with [gh stack](https://github.com/github/gh-stack) (nothing is
  pushed or opened as a pull request). A branch that is already checked out in another folder can't
  be picked. Your choice replaces the icon; click it to change it, or hover it and click the **x**
  to go back to a new branch. Stacking locks the target branch to the parent pull request's branch
  until you clear it.
- **Issues** in the same menu appends an open issue to your message as a fenced Markdown block
  (a linked heading, then its body), with the cursor placed below it. You can edit it before
  sending. Removing the issue removes that
  text, unless you changed it.
- Pull requests and issues come from the GitHub CLI on the machine running T3 Code, so install
  `gh` and run `gh auth login` there. Without it, pull requests come from **Settings → Source
  Control** instead, and issues are unavailable. All three lists load as soon as the composer
  opens.

T3 Code then creates the workspace: a worktree named after a city, on a new branch that uses your
**Settings → Source Control → Worktree branch naming** prefix (for example `t3/oslo`), or on the
branch or pull request you picked. A new branch is renamed after the task (for example
`t3/fix-login-redirect`) when a reply finishes and the chat so far shows what the task is. Setup
chores you ask for first, such as merging the main branch, building, or running migrations, don't
name it; the name waits for the message that does. When you point at an issue or link, the name
comes from what the agent found there. A branch that has been pushed or has a pull request
keeps its name. The name follows your branch naming mode and prefix and
comes from your Source Control writer or text generation model. The folder keeps its city name, and branches you checked out keep theirs. A stacked workspace names its branch from your first message before creating it, since `gh stack` cannot rename a tracked layer afterward (an empty or inconclusive message keeps the city name). It opens the first chat right away, and the setup script's
output streams live in a terminal in the right panel. Your message stays queued and is sent once
setup finishes, even if you have moved on to another workspace.
If setup fails, the message is still sent, and the workspace shows a warning icon. If the workspace
can't be created, your message stays in the composer.

Hold **⌘** (macOS) or **Ctrl** while clicking **+** to skip the composer and create a workspace
on a new branch from the default branch at once.

The **+** next to **Workspaces** opens the same composer for the repository you are viewing. To start from a folder or a git URL
you have not added yet, use **Add repository** first.

Starting a new chat in a repository from anywhere else, such as the command palette or a shortcut,
opens it in the workspace you are viewing, or asks you to create one.

## Profiles

A profile is a named set of repositories, such as Work or School. Open the menu at the top of the
sidebar and choose **New profile…**, name it, and pick its repositories. A repository can be in more
than one. Switch from the same menu, or with **Switch to …** in the command palette.

While a profile is active, other repositories and their chats stay out of the sidebar, the command
palette, the project pickers, and notifications. Switching opens the chat you last visited in that
profile. A repository you add joins the active profile. A repository in no profile shows only under
**All projects**.

The repository of the chat you have open always shows, also when it is outside the profile. Chats
without a repository show in every profile. Settings, Usage, and the Issues and Pull requests pages
still cover every repository.

Profiles belong to the browser or desktop app where you made them. They do not sync to other devices.

## Chats

Open a workspace from the sidebar to see its chats as tabs above the conversation, in the order
you opened them. **+** starts another chat in the same worktree. Hover a tab and click its **x** to close the chat; the history
button at the right of the tabs reopens closed chats. Right-click a tab to mark it unread, rename
it, close it, or close the others.

The sidebar names the branch checked out in the workspace, even one you switched to yourself, or
`detached @abc1234` for a detached commit. Once that branch has a pull request, an icon before the
name shows its state: green when open, gray as a draft, purple once merged, and red when closed. A
workspace without one has no icon there. A pull request an agent only opened, watched or merged from
another branch never takes its place. A small issue icon lists the issues that pull request closes,
and the issue the workspace was started for while its branch is checked out.

Linking an issue to a workspace also links it to the open pull request of the workspace's branch on
GitHub, as if you had picked it under **Development**, or once that pull request opens. Unlinking the
issue, or linking it elsewhere, removes only a link T3 Code added; a `Closes #N` in the pull request's
description stays. This needs the GitHub CLI (`gh`) and permission to edit the issue.

While an agent works, its tab and the workspace in the sidebar show a small spinner. That includes
setup before a first message, and subagents still running after the main agent's reply. When an
agent or one of its subagents asks a question, a chat question icon replaces the workspace, tab,
and chat icon and highlights the row until you answer. A top-level chat with a reply you have not
read shows a blue dot and brightens its workspace name once the main agent is done. Turns that end
while waiting on subagents or background commands do not count as unread or notify, and final
messages from subagents never get a blue dot.

Workspace chats don't settle on their own after a while, whatever **Settings** says about
settling. They stay until you delete them or the workspace's pull request merges.

Chats without a repository stay in **Chats** at the bottom of the sidebar.

## Long-running terminal commands

When a command in one of a workspace's terminals has been running for more than 5 seconds, a red
dot with a slow pulse appears beside the workspace's name. Script terminals (setup, archive, and
**Run script**) count too, so a running dev server keeps it on. The dot also shows while an
agent has a command running in the background, such as one it waits on after its reply. Only one
dot shows at a time on a workspace row. A blue unread dot takes precedence over the red dot so a
finished reply is never hidden behind a running terminal command, and the red dot reappears once
you open the workspace.

If the command ran for at least 30 seconds and you are in another workspace when it finishes, the
workspace gets the blue unread dot until you open it. Its place in the sidebar doesn't change.
T3 Code also plays the completion sound if you are in another workspace or another app, as long as
**Settings → Notifications** includes sound. Script terminals never play it. The dot is kept only
until you reload the app.

## Stay up to date with the target branch

When the target branch on origin gets commits your workspace's branch doesn't have, the workspace
shows **↓** and how many, in the sidebar and beside its chat tabs. T3 Code fetches the target
branch every minute and recounts after each reply.

Click it to pull what others pushed to the branch, then merge origin's latest target branch into
it. It merges rather than rebases, so a branch you already pushed or opened a pull request for stays
intact. Wait for the workspace's agents to finish first. If the merge conflicts, or your uncommitted
changes are in the way, T3 Code undoes it and opens the workspace's merge chat, where an agent
merges and resolves the conflicts.

Every workspace also stays up to date by itself while nothing is happening in it (no agent or
subagent working, no command running, no uncommitted files). Once its branch has been behind for
five minutes, so a run of merges on the target lands as one, T3 Code pulls what others pushed to
the branch, then merges the target branch when that merges without conflicts, at most once every
15 minutes. While it changes files, a spinner replaces **↓**; hover it to see what it is doing.

It pushes only when the branch has an open pull request (draft or ready) and the merge is all
there is to push, so a merge never publishes work in progress; a branch without a pull request keeps
its merges until you push. If someone force-pushed over commits you already have, the pull is left
to you. A branch whose pull request is ready for review and fully pushed also hands conflicts to an
agent, which merges, resolves, commits, and pushes in the workspace's merge chat; the spinner stays
while it works, and clicking it opens that chat. A branch whose pull request was merged or closed is
never touched. Telling pull requests apart needs the GitHub CLI (`gh`) on the machine running T3
Code.

Each workspace has one merge chat, reused for every conflict and kept out of the sidebar, its chat
tabs, and completion notifications; you still get a notification if it needs an approval. Its
agent works without you: when a conflict needs a decision only you can make, it aborts the merge
and leaves the branch as it was. Updating by hand opens the merge chat so you can watch.

A merge that lands on top of an earlier target-branch merge replaces it, so the branch carries a
single merge commit instead of one per update. An earlier merge that is already pushed is only
replaced when the update pushes too, with a force push that fails if anyone else pushed since.

### Stacked pull requests

T3 Code installs `github/gh-stack` or upgrades it in the background on startup when the GitHub CLI
is available. You can start a new stacked layer directly from the new-workspace composer by
clicking the layers button next to an open pull request in **Pull requests**. Stacking requires an
open pull request from the same repository that does not already have another layer on top of it,
and registers the new branch locally with `gh stack` without pushing or creating a pull request.

A branch that is a layer of a [gh stack](https://github.com/github/gh-stack) nests under the layer it
builds on in the sidebar, bottom layer first. A parent layer with no workspace here shows as a dim row
with its pull request's state, so the chain stays readable.

A layer is never merged into. It follows what was pushed to its parent: **↓** shows commits on
`origin/<parent>` it lacks, and a click rebases only this branch onto `origin/<parent>`, replaying
just its own commits, then pushes it with a force push that fails if anyone else pushed since. Your
local copy of the parent, other layers and the trunk are never used or changed. The branch has to be
pushed first, with nothing unpushed; new commits on its remote are pulled first. On its own, a layer
pulls its remote under the same rules as a single workspace, and rebases only when its pull request
is ready for review. If the rebase conflicts, it is undone and an agent rebases
in the workspace's merge chat.

Hover a workspace in a stack that exists only on GitHub and click the layers icon to track it with
gh stack as well, for the `gh stack` commands in your terminal.

Once the pull request merges, T3 Code settles the workspace's chats and archives the workspace,
running its archive script, within about five minutes. It waits while an agent is still working,
and leaves the workspace alone if it has uncommitted files.

## Workspaces

Hover a repository in the sidebar and click its cog, or open **Settings → Projects** and pick the
repository, to reach **Workspaces**. Each project has its own.

- **Default target branch** is the branch new workspaces start from and merge in, such as `dev`.
  Left empty, it is the repository's default branch. The new-workspace composer can still pick
  another. Behind counts and merge-in track `origin/<branch>`, so a local-only branch can start
  workspaces while updates wait until it is pushed.
- **Setup script** runs once when a workspace is created or restored, in a terminal that opens in
  the right panel. Only your script's output shows there.
- **Archive script** runs before a workspace's folder is removed.
- **Scripts** are extra named commands, such as `dev`. Run one from **Run script** in the right
  panel's **+** menu or on its empty screen. It runs in a terminal in the right panel of the
  chat you're viewing, and the workspace shows its name in blue while it runs. Press `Ctrl+C` in
  the terminal, or close its tab, to stop it.

A repository can also set setup and archive in `t3.json`:

```json
{
  "workspace": {
    "setup": "pnpm install",
    "archive": "docker compose down"
  }
}
```

`t3.json` is read from the workspace's own branch. Without any setup script, the project's setup
action runs, or a `t3.json` script with `"runOnWorktreeCreate": true`. With none of these, nothing
runs and no terminal opens.

Scripts receive `T3_WORKSPACE_NAME`, `T3_WORKSPACE_PATH`, `T3_ROOT_PATH` (the main checkout),
`T3_DEFAULT_BRANCH`, `T3CODE_PROJECT_ROOT`, and `T3CODE_WORKTREE_PATH`. If setup fails, the
workspace shows a warning icon in the sidebar; click it to see the output.

## Archive a workspace

Hover a workspace in the sidebar and click its archive button. Archiving runs the archive script in
the background, archives the workspace's chats, and removes the folder. The branch is kept, and the
workspace leaves the sidebar.

Archiving stops and tells you when:

- an agent is still working in the workspace,
- the folder has uncommitted or untracked files. **Discard and archive** deletes them.
- the archive script fails. **Show output** opens its output, where **Archive anyway** continues
  without it.

## Limits

- The mobile app shows workspace chats in its normal thread list, without tabs.
- Storage cleanup never removes a workspace's folder. Archive the workspace instead.

## Tag pull requests and issues

Type `#` in a chat's composer, or in the new-workspace composer, to list the repository's open pull
requests and issues. Type a number to jump to it, or words to search titles. A pull request becomes
a chip the agent receives with its branch and link; an issue becomes a chip with its title and
link. Click a chip to open it. Both come from the
GitHub CLI (`gh`); without it, `#` lists pull requests through **Settings → Source Control** as
before, and issues are unavailable.
