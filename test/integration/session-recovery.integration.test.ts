import { spawnSync } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { RuntimeBoardData, RuntimeTaskSessionSummary } from "../../src/core/api-contract";
import {
	createSessionRecoveryService,
	type ManagedSessionRecoveryWorkspace,
	type SessionRecoveryServiceDependencies,
} from "../../src/server/session-recovery-service";
import { derivePiSessionId, getPiTaskSessionDir } from "../../src/terminal/pi-session-options";
import { readTaskSessionRecoveryRecord } from "../../src/terminal/session-recovery-records";
import { createGitTestEnv } from "../utilities/git-env";
import { createTempDir } from "../utilities/temp-dir";

function createSummary(taskId: string, overrides: Partial<RuntimeTaskSessionSummary> = {}): RuntimeTaskSessionSummary {
	return {
		taskId,
		state: "interrupted",
		agentId: "pi",
		workspacePath: null,
		pid: null,
		startedAt: 1,
		updatedAt: 2,
		lastOutputAt: 2,
		reviewReason: "interrupted",
		exitCode: null,
		lastHookAt: null,
		latestHookActivity: null,
		...overrides,
	};
}

function createBoard(taskIds: string[]): RuntimeBoardData {
	return {
		columns: [
			{ id: "backlog", title: "Backlog", cards: [] },
			{
				id: "in_progress",
				title: "In Progress",
				cards: taskIds.map((taskId) => ({ id: taskId, baseRef: "main" })),
			},
			{ id: "review", title: "Review", cards: [] },
			{ id: "done", title: "Done", cards: [] },
			{ id: "trash", title: "Trash", cards: [] },
		],
		dependencies: [],
	} as unknown as RuntimeBoardData;
}

/** Writes the exact Pi session file Kanban owns for a task, so the default
 * conversation probe can prove the conversation exists. */
function writePiSessionFile(workspaceId: string, taskId: string): void {
	const scope = { workspaceId, taskId };
	const sessionDir = getPiTaskSessionDir(scope);
	mkdirSync(sessionDir, { recursive: true });
	const sessionId = derivePiSessionId(scope);
	writeFileSync(
		join(sessionDir, `${sessionId}.jsonl`),
		`${JSON.stringify({ id: sessionId, cwd: "/tmp/worktree" })}\n`,
	);
}

describe.sequential("session recovery integration (zero connected clients)", () => {
	let tempHome: string;
	let cleanupHome: () => void;
	let workspacePath: string;
	let cleanupWorkspace: () => void;
	let previousHome: string | undefined;
	let previousUserProfile: string | undefined;

	beforeEach(() => {
		const home = createTempDir("kanban-recovery-it-home-");
		tempHome = home.path;
		cleanupHome = home.cleanup;
		const workspace = createTempDir("kanban-recovery-it-workspace-");
		workspacePath = workspace.path;
		cleanupWorkspace = workspace.cleanup;
		previousHome = process.env.HOME;
		previousUserProfile = process.env.USERPROFILE;
		process.env.HOME = tempHome;
		process.env.USERPROFILE = tempHome;
		spawnSync("git", ["init"], { cwd: workspacePath, stdio: "ignore", env: createGitTestEnv() });
	});

	afterEach(() => {
		if (previousHome === undefined) {
			delete process.env.HOME;
		} else {
			process.env.HOME = previousHome;
		}
		if (previousUserProfile === undefined) {
			delete process.env.USERPROFILE;
		} else {
			process.env.USERPROFILE = previousUserProfile;
		}
		cleanupHome();
		cleanupWorkspace();
	});

	it("reattaches an interrupted Pi conversation at startup without a browser, and never duplicates it", async () => {
		const workspaceId = "workspace-1";
		writePiSessionFile(workspaceId, "task-1");

		const summaries = new Map<string, RuntimeTaskSessionSummary>([
			["task-1", createSummary("task-1")],
			// Intentionally stopped: the turn ended on its own, so recovery must not touch it.
			["task-2", createSummary("task-2", { state: "awaiting_review", reviewReason: "exit", exitCode: 0 })],
			// Failed/crashed: stays failed.
			["task-3", createSummary("task-3", { state: "failed", reviewReason: "error" })],
			// Unsupported harness: reported, never substituted.
			["task-4", createSummary("task-4", { agentId: "codex" })],
			// Missing conversation: blocked with a reason, no new conversation.
			["task-5", createSummary("task-5")],
		]);
		const liveTaskIds = new Set<string>();
		const restoreSession = vi.fn(async (input: { taskId: string; baseRef: string }) => {
			liveTaskIds.add(input.taskId);
			summaries.set(input.taskId, createSummary(input.taskId, { state: "paused", pid: 5678, reviewReason: null }));
			return { ok: true };
		});
		const workspace: ManagedSessionRecoveryWorkspace = {
			workspaceId,
			workspacePath,
			terminalManager: {
				listSummaries: () => [...summaries.values()],
				hasActiveProcess: (taskId) => liveTaskIds.has(taskId),
			},
		};
		const deps: SessionRecoveryServiceDependencies = {
			listManagedWorkspaces: async () => [workspace],
			loadBoard: async () => createBoard(["task-1", "task-2", "task-3", "task-4", "task-5", "task-6"]),
			restoreSession: async (_workspace, input) => restoreSession(input),
			taskWorktreeExists: async (_workspace, taskId) => taskId !== "task-6",
			onStateChanged: () => {},
		};

		// Startup with no connected clients: the service reconciles on its own.
		const service = createSessionRecoveryService(deps);
		service.start();
		await service.reconcileAll();

		// Only the eligible interrupted Pi conversation was reattached, with no
		// prompt and no new-launch options.
		expect(restoreSession).toHaveBeenCalledTimes(1);
		expect(restoreSession).toHaveBeenCalledWith({ taskId: "task-1", baseRef: "main" });
		expect(await readTaskSessionRecoveryRecord("task-1")).toMatchObject({
			status: "recovered",
			reasonCode: "restored",
		});
		expect(await readTaskSessionRecoveryRecord("task-2")).toBeNull();
		expect(await readTaskSessionRecoveryRecord("task-3")).toBeNull();
		expect(await readTaskSessionRecoveryRecord("task-4")).toMatchObject({
			status: "blocked",
			reasonCode: "unsupported_agent",
		});
		expect(await readTaskSessionRecoveryRecord("task-5")).toMatchObject({
			status: "blocked",
			reasonCode: "missing_conversation",
		});
		// task-6 has a conversation? No: it has no session file either, so it is
		// blocked as missing_conversation before the worktree probe. Give it a
		// conversation to exercise the missing-worktree blocker.
		writePiSessionFile(workspaceId, "task-6");
		summaries.set("task-6", createSummary("task-6"));
		await service.reconcileAll();
		expect(await readTaskSessionRecoveryRecord("task-6")).toMatchObject({
			status: "blocked",
			reasonCode: "missing_worktree",
		});
		expect(restoreSession).toHaveBeenCalledTimes(1);

		// Repeated recovery events do not duplicate the process.
		await service.reconcileAll();
		expect(restoreSession).toHaveBeenCalledTimes(1);
		service.stop();

		// A service restart (new instance, durable records on disk) still does
		// not spawn a duplicate process or create a new conversation.
		const restarted = createSessionRecoveryService(deps);
		await restarted.reconcileAll();
		expect(restoreSession).toHaveBeenCalledTimes(1);
		expect(await readTaskSessionRecoveryRecord("task-1")).toMatchObject({ status: "recovered" });
		restarted.stop();
	});
});
