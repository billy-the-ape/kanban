import { getGitStdout, runGit } from "./git-utils";
import { readTaskInitialStartRecord } from "./task-initial-start";

const GIT_OPTIONS = { timeoutMs: 8_000 };

/** The fixed task start commit, or the merge base for legacy tasks without a start record. */
export async function resolveTaskChangeBaseline(input: {
	cwd: string;
	taskId: string;
	baseRef: string;
	headCommit?: string;
}): Promise<string | null> {
	const start = await readTaskInitialStartRecord(input.taskId);
	if (start?.state === "prepared" && start.baselineSha) {
		return start.baselineSha;
	}

	const base = await getGitStdout(
		["rev-parse", "--verify", "--end-of-options", `${input.baseRef}^{commit}`],
		input.cwd,
		GIT_OPTIONS,
	).catch(() => null);
	return base
		? await getGitStdout(["merge-base", base, input.headCommit ?? "HEAD"], input.cwd, GIT_OPTIONS).catch(() => null)
		: null;
}

/** Compare committed trees, not commit IDs or upstream tracking state. Git errors are unknown. */
export async function hasCommittedTaskChanges(
	cwd: string,
	baseline: string,
	headCommit: string,
): Promise<boolean | null> {
	const result = await runGit(
		cwd,
		["diff", "--quiet", "--no-ext-diff", "--no-textconv", "--end-of-options", baseline, headCommit, "--"],
		GIT_OPTIONS,
	);
	return result.exitCode === 0 ? false : result.exitCode === 1 ? true : null;
}
