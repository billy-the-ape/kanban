import { execFileSync } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { RuntimeBoardData } from "../../../src/core/api-contract";
import { createGitProcessEnv } from "../../../src/core/git-process-env";
import { createWorkspaceMetadataMonitor } from "../../../src/server/workspace-metadata-monitor";
import { hasCommittedTaskChanges, resolveTaskChangeBaseline } from "../../../src/workspace/task-change-baseline";
import { readTaskInitialStartRecord } from "../../../src/workspace/task-initial-start";
import { getTaskWorkspacePathInfo } from "../../../src/workspace/task-worktree";

vi.mock("../../../src/workspace/task-initial-start", () => ({
	readTaskInitialStartRecord: vi.fn(),
}));

vi.mock("../../../src/workspace/task-worktree", () => ({
	getTaskWorkspacePathInfo: vi.fn(),
}));

describe("task committed-change evidence", () => {
	let cwd: string;
	let baseline: string;
	const git = (...args: string[]): string =>
		execFileSync("git", args, { cwd, encoding: "utf8", env: createGitProcessEnv() }).trim();

	beforeEach(async () => {
		cwd = await mkdtemp(join(tmpdir(), "kanban-task-change-baseline-"));
		git("init", "-b", "main");
		git("config", "user.name", "Test User");
		git("config", "user.email", "test@example.com");
		await writeFile(join(cwd, "file.txt"), "initial\n");
		git("add", ".");
		git("commit", "-m", "initial");
		baseline = git("rev-parse", "HEAD");
		git("checkout", "--detach");
		vi.mocked(readTaskInitialStartRecord).mockResolvedValue(null);
	});

	afterEach(async () => {
		vi.resetAllMocks();
		await rm(cwd, { recursive: true, force: true });
	});

	it("detects committed work on a detached head with no upstream", async () => {
		await writeFile(join(cwd, "file.txt"), "implemented\n");
		git("commit", "-am", "implementation");
		const headCommit = git("rev-parse", "HEAD");
		expect(git("status", "--porcelain")).toBe("");
		const resolved = await resolveTaskChangeBaseline({ cwd, taskId: "task-1", baseRef: "main", headCommit });
		expect(resolved).toBe(baseline);
		expect(await hasCommittedTaskChanges(cwd, baseline, headCommit)).toBe(true);
	});

	it("does not mistake an empty or reverted commit for committed file changes", async () => {
		git("commit", "--allow-empty", "-m", "empty");
		expect(await hasCommittedTaskChanges(cwd, baseline, git("rev-parse", "HEAD"))).toBe(false);
		await writeFile(join(cwd, "file.txt"), "different\n");
		git("commit", "-am", "temporary");
		git("revert", "--no-edit", "HEAD");
		expect(await hasCommittedTaskChanges(cwd, baseline, git("rev-parse", "HEAD"))).toBe(false);
	});

	it("prefers the persisted baseline when the base ref advances", async () => {
		vi.mocked(readTaskInitialStartRecord).mockResolvedValue({
			taskId: "task-1",
			baseRef: "main",
			updateBaseRefBeforeStart: true,
			state: "prepared",
			baselineSha: baseline,
			failure: null,
			updatedAt: 1,
		});
		git("checkout", "main");
		await writeFile(join(cwd, "file.txt"), "new base\n");
		git("commit", "-am", "advanced main");
		git("checkout", "--detach", baseline);
		const headCommit = git("rev-parse", "HEAD");
		expect(await resolveTaskChangeBaseline({ cwd, taskId: "task-1", baseRef: "main", headCommit })).toBe(baseline);
		expect(await hasCommittedTaskChanges(cwd, baseline, headCommit)).toBe(false);
	});

	it("refreshes committed evidence on entering Review with an unchanged clean HEAD", async () => {
		await writeFile(join(cwd, "file.txt"), "implemented\n");
		git("commit", "-am", "implementation");
		vi.mocked(getTaskWorkspacePathInfo).mockResolvedValue({
			taskId: "task-1",
			path: cwd,
			exists: true,
			baseRef: "main",
		});
		const board: RuntimeBoardData = {
			columns: [
				{
					id: "in_progress",
					title: "In Progress",
					cards: [
						{
							id: "task-1",
							title: "Task",
							prompt: "Task",
							startInPlanMode: false,
							autoReviewEnabled: true,
							autoReviewMode: "pr",
							baseRef: "main",
							createdAt: 1,
							updatedAt: 1,
						},
					],
				},
			],
			dependencies: [],
		};
		const monitor = createWorkspaceMetadataMonitor({ onMetadataUpdated: vi.fn() });
		try {
			const active = await monitor.connectWorkspace({ workspaceId: "workspace", workspacePath: cwd, board });
			expect(active.taskWorkspaces[0]?.changedFiles).toBe(0);
			expect(active.taskWorkspaces[0]?.hasCommittedChanges).toBeNull();
			const reviewBoard: RuntimeBoardData = {
				...board,
				columns: board.columns.map((column) => ({ ...column, id: "review", title: "Review" })),
			};
			const review = await monitor.updateWorkspaceState({
				workspaceId: "workspace",
				workspacePath: cwd,
				board: reviewBoard,
			});
			expect(review.taskWorkspaces[0]?.headCommit).toBe(active.taskWorkspaces[0]?.headCommit);
			expect(review.taskWorkspaces[0]?.changedFiles).toBe(0);
			expect(review.taskWorkspaces[0]?.hasCommittedChanges).toBe(true);
		} finally {
			monitor.close();
		}
	});

	it("returns unknown instead of inferring committed changes when Git evidence is missing", async () => {
		expect(await resolveTaskChangeBaseline({ cwd, taskId: "task-1", baseRef: "missing" })).toBeNull();
		expect(await hasCommittedTaskChanges(cwd, "missing", baseline)).toBeNull();
	});
});
