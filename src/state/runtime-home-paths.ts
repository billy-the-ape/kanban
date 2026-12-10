// ER-04: the runtime state root is relocatable, so Kanban can run Kanban.
//
// Both roots used to be derived from the process home and nothing else, which is fine for the
// one Kanban a human starts from a shell and fatal for the second one a preview starts inside a
// container: the inner instance would read (and write) the *host* operator's
// `~/.cline/kanban` — its workspace index, task worktrees, dispatch records and Cline state —
// through the very same bind that carries the task's source. The container's own `HOME` is a
// per-generation tmpfs, so that bind never exists; the two overrides below are the explicit
// version of the same isolation, and the reason the preview's state root is a *path* an operator
// can inspect rather than a side effect of whichever home the engine happened to mount.
//
// Only a launcher may set them. A preview profile cannot: `KANBAN_` is a reserved environment
// prefix (`src/preview/preview-profile.ts`), so the values come from the dev script the operator
// approved, never from a profile entry — and never from a task override.
import { homedir } from "node:os";
import { isAbsolute, join, resolve } from "node:path";

export const RUNTIME_HOME_PARENT_DIR = ".cline";
export const RUNTIME_HOME_DIR = "kanban";
export const RUNTIME_WORKTREES_DIR = "worktrees";

/** Explicit disposable state root for an inner Kanban (`~/.cline/kanban` otherwise). */
export const KANBAN_HOME_DIR_ENV = "KANBAN_HOME_DIR";
/** Explicit disposable task-worktrees root (`~/.cline/worktrees` otherwise). */
export const KANBAN_WORKTREES_HOME_DIR_ENV = "KANBAN_WORKTREES_HOME_DIR";

export type PathOverrideEnv = Record<string, string | undefined>;

/**
 * Read one path override. An empty or blank value means "not set" so a launcher that exports the
 * name unconditionally (`KANBAN_HOME_DIR=`) still gets the documented default. A value that is
 * present but not absolute is refused rather than quietly resolved against the current directory:
 * a relative state root would move the whole state tree somewhere depending on where the process
 * was started, which is exactly the class of bug this module exists to prevent.
 */
function readPathOverride(env: PathOverrideEnv, name: string): string | null {
	const raw = env[name];
	if (typeof raw !== "string") {
		return null;
	}
	const trimmed = raw.trim();
	if (trimmed.length === 0) {
		return null;
	}
	if (!isAbsolute(trimmed)) {
		throw new Error(
			`${name} must be an absolute path (received ${JSON.stringify(raw)}). ` +
				`A relative value would resolve against the current working directory and move the runtime state tree.`,
		);
	}
	return resolve(trimmed);
}

function homeFrom(home: string | null): string {
	return home && home.trim().length > 0 ? home : homedir();
}

/**
 * The runtime state root. `KANBAN_HOME_DIR` wins outright — no merging with the process home —
 * because a caller that sets it is asking for a *different* home, and a partially-applied
 * override would split the state tree across two roots.
 */
export function resolveRuntimeHomePath(env: PathOverrideEnv = process.env, home: string | null = null): string {
	const override = readPathOverride(env, KANBAN_HOME_DIR_ENV);
	if (override) {
		return override;
	}
	return join(homeFrom(home), RUNTIME_HOME_PARENT_DIR, RUNTIME_HOME_DIR);
}

/**
 * The task-worktrees root. It is deliberately independent of `KANBAN_HOME_DIR`: the two already
 * live in different directories on a normal host (`~/.cline/kanban` vs `~/.cline/worktrees`), and
 * nesting one inside the other would put disposable worktrees under a root an operator may have
 * mounted from the host.
 */
export function resolveTaskWorktreesHomePath(env: PathOverrideEnv = process.env, home: string | null = null): string {
	const override = readPathOverride(env, KANBAN_WORKTREES_HOME_DIR_ENV);
	if (override) {
		return override;
	}
	return join(homeFrom(home), RUNTIME_HOME_PARENT_DIR, RUNTIME_WORKTREES_DIR);
}

/**
 * Startup check for a launcher: report both roots the way the runtime will see them, so a bad
 * override fails with a message about the variable instead of a workspace index that cannot be
 * read three layers deeper.
 */
export function describeRuntimeHomePaths(env: PathOverrideEnv = process.env): string {
	return `${KANBAN_HOME_DIR_ENV}=${resolveRuntimeHomePath(env)} ${KANBAN_WORKTREES_HOME_DIR_ENV}=${resolveTaskWorktreesHomePath(env)}`;
}
