## npx kanban (Research Preview)

<p align="center">
  <img src="https://github.com/user-attachments/assets/2aa3dcc7-94e3-4076-bcfe-6d0272007cfe" width="100%" />
</p>

A replacement for your IDE better suited for running many agents in parallel and reviewing diffs. Each task card gets its own terminal and worktree, all handled for you automatically. Enable auto-commit and link cards together to create dependency chains that complete large amounts of work autonomously.

> [!WARNING]
> Kanban is a research preview and uses experimental features of CLI agents like bypassing permissions and runtime hooks for more autonomy. We'd love your feedback in #kanban on our [discord](https://discord.gg/cline).

<div align="left">
<table>
<tbody>
<td align="center">
<a href="https://www.npmjs.com/package/kanban" target="_blank">NPM</a>
</td>
<td align="center">
<a href="https://github.com/cline/kanban" target="_blank">GitHub</a>
</td>
<td align="center">
<a href="https://github.com/cline/kanban/issues" target="_blank">Issues</a>
</td>
<td align="center">
<a href="https://github.com/cline/kanban/discussions/categories/feature-requests?discussions_q=is%3Aopen+category%3A%22Feature+Requests%22+sort%3Atop" target="_blank">Feature Requests</a>
</td>
<td align="center">
<a href="https://discord.gg/cline" target="_blank">Discord</a>
</td>
<td align="center">
<a href="https://x.com/cline" target="_blank">@cline</a>
</td>
</tbody>
</table>
</div>

### 1. Open kanban
```bash
# Run directly (no install required)
npx kanban

# Or install globally
npm i -g kanban
kanban
```
Run this from the root of any git repo. Kanban will detect your installed CLI agent and launch a local running webserver in your browser. No account or setup required, it works right out of the box.

### 2. Create tasks
Create a task card manually, or open the sidebar chat and ask your agent to break work down into tasks for you. Kanban injects board-management instructions into that session so you can simply ask it to add tasks, link tasks, or start work on your board.

### 3. Kanbani MCP (optional)

Kanbani can expose the task CLI to local MCP clients through a stdio server. It is **disabled by default**. Enable it in **Settings → General → Kanbani MCP**, then restart the MCP client. The setting is stored in the Kanban runtime state directory.

Start the server from the workspace you want to use:

```bash
kanban mcp
```

Clients using the usual `mcpServers` JSON shape can use this entry:

```json
{
  "mcpServers": {
    "kanbani": {
      "command": "kanban",
      "args": ["mcp"]
    }
  }
}
```

The server exposes `list_tasks`, `create_task`, `update_task`, `link_tasks`, `unlink_tasks`, and `start_task`. Each tool accepts an optional `projectPath`; omit it to use the server's working directory. The Kanban runtime must be running for task operations. Starting a task can launch an agent, so keep the setting disabled unless you intend to grant that access.

### 4. Link and automate
<kbd>⌘</kbd> + click a card to link it to another task. When a card is completed and moved to trash, linked tasks auto-start. Combine with auto-commit for fully autonomous dependency chains: one task completes → commits → kicks off the next → repeat. It’s a pretty magical experience asking your agent to decompose a big task into subtasks that auto-commit - he’ll cleverly do it in a way that parallelizes for maximum efficiency and links tasks together for end-to-end autonomy.

### 5. Start tasks
Hit the play button on a card. Kanban creates an ephemeral worktree just for that task so agents work in parallel without merge conflicts. Before the agent starts, Kanban also makes the worktree runnable: it detects the package manager the project actually uses (npm, pnpm, Yarn, Yarn Berry, or Bun, including nested projects and workspaces), and restores a matching dependency snapshot from a central cache (`~/.cline/kanban/dep-cache`) instead of running an install. A snapshot is keyed by the exact manifests and lockfiles of the worktree, so a task starting on a newer base ref gets the tree for that state, and restoring one costs milliseconds rather than seconds. When nothing matches yet, Kanban reuses the install already in your checkout if it resolves the same lockfiles, and otherwise installs once — that result becomes the snapshot every later task reuses. Other gitignored paths such as build caches are still symlinked from the main repo, so you don't have to worry about slow `npm install`s for each copy of your project.

By default, before a task's first start Kanban fetches origin and fast-forwards the task's base ref so the worktree is created from the newest known state. You can toggle this off with the **Update base ref before starting** checkbox in the create-task form or when editing a backlog card; the choice is saved with the card and also applies to automated starts. Once a task has started, its baseline is fixed and the checkbox becomes read-only. If the update can't fast-forward (for example a dirty or diverged base), the task stays in the backlog and the card shows the ref, reason, and how to fix it — resolve the fault and start again.

> [!NOTE]
> [Symlinks (symbolic links)](https://en.wikipedia.org/wiki/Symbolic_link) are special "shortcuts" pointing to another file or directory, allowing access to the target from a new location without duplicating data. They work great in this case since you typically don't modify gitignored files in day-to-day work, but for when you do then don't use Kanban.
> [!NOTE]
> A restored `node_modules` keeps its internal symlinks intact: `node_modules/.bin` CLI shims and `file:`/workspace links resolve inside the task worktree, so a task's own edits to a local package stay visible to the packages that import it. Kanban never installs into your own checkout, only into a task worktree, and `KANBAN_WORKTREE_DEPS_INSTALL=off` turns automatic installs off entirely if you would rather have agents install for themselves (cached snapshots are still restored).

As agents work, Kanban uses hooks to display the latest message or tool call on each card, so you can monitor hundreds of agents at a glance without opening each one.

### 6. Review changes
Click a card to view the agent's TUI and a diff of all the changes in that worktree. Kanban includes its own checkpointing system so you can also see a diff from the last messages you've sent. Click on lines to leave comments and send them back to the agent.

To easily test and debug your app, create a Script Shortcut in settings. Use a command like `npm run dev` so that all you have to do is hit a play button in the navbar instead of remembering commands or asking your agent to do it.

### 7. Ship it
When the work looks good, hit **Commit** or **Open PR**. Kanban sends a dynamic prompt to the agent to convert the worktree into a commit on your base ref or a new PR branch, and work through any merge conflicts intelligently. Or skip review by enabling auto-commit / auto-PR and the agent ships as soon as it's done. Move the card to trash to clean up the worktree (you can always resume later since Kanban tracks the resume ID).

### 8. Keep track with git interface
Click the branch name in the navbar to open a full git interface to browse commit history, switch branches, fetch, pull, push, and visualize your git all without leaving Kanban. Keep track of everything your agents are doing across branches as work is completed.

---

[Apache 2.0 © 2026 Cline Bot Inc.](./LICENSE)
