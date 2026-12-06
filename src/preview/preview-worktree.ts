// ER-01: is this task's worktree a *prepared* one?
//
// The rule a launch must satisfy is "the task is eligible and its prepared
// worktree is registered", and only the runtime's own worktree layer can answer
// it. Opening Preview never prepares or creates a worktree, so this read is the
// difference between a preview that starts from the agent's tree and one that
// invents a directory.
//
// Two signals count as prepared:
// 1. the durable initial-start record for the task is `prepared` (the current
//    start lifecycle writes it before the agent runs), and
// 2. fallback for tasks prepared before that record existed: git itself lists the
//    path as one of the repository's worktrees.
import { stat } from "node:fs/promises";
import { resolve } from "node:path";

import { getGitStdout } from "../workspace/git-utils";
import { readTaskInitialStartRecord } from "../workspace/task-initial-start";
import { getTaskWorktreePath } from "../workspace/task-worktree";
import { normalizeTaskIdForWorktreePath } from "../workspace/task-worktree-path";

export interface PreviewWorktreeInspection {
	path: string;
	exists: boolean;
	prepared: boolean;
}

async function pathExists(path: string): Promise<boolean> {
	try {
		await stat(path);
		return true;
	} catch {
		return false;
	}
}

/** True when git lists `worktreePath` among this repository's worktrees. */
export async function isTaskWorktreeRegistered(repoPath: string, worktreePath: string): Promise<boolean> {
	const output = await getGitStdout(["worktree", "list", "--porcelain"], repoPath, {
		timeoutMs: 5_000,
	}).catch(() => "");
	const wanted = resolve(worktreePath);
	return output
		.split("\n")
		.map((line) => (line.startsWith("worktree ") ? line.slice("worktree ".length).trim() : ""))
		.filter((line) => line.length > 0)
		.some((line) => resolve(line.replace(/^"|"$/g, "")) === wanted);
}

export async function inspectPreviewWorktree(input: {
	repoPath: string;
	taskId: string;
}): Promise<PreviewWorktreeInspection> {
	const taskId = normalizeTaskIdForWorktreePath(input.taskId);
	const path = getTaskWorktreePath(input.repoPath, taskId);
	const exists = await pathExists(path);
	if (!exists) {
		return { path, exists: false, prepared: false };
	}
	const record = await readTaskInitialStartRecord(taskId).catch(() => null);
	const prepared = record?.state === "prepared" || (await isTaskWorktreeRegistered(input.repoPath, path));
	return { path, exists: true, prepared };
}
