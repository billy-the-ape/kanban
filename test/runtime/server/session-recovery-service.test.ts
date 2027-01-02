import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { RuntimeBoardData, RuntimeTaskSessionSummary } from "../../../src/core/api-contract";
import {
	createSessionRecoveryService,
	type ManagedSessionRecoveryWorkspace,
	type SessionRecoveryServiceDependencies,
} from "../../../src/server/session-recovery-service";
import { readTaskSessionRecoveryRecord } from "../../../src/terminal/session-recovery-records";
import { createTempDir } from "../../utilities/temp-dir";

function createSummary(overrides: Partial<RuntimeTaskSessionSummary> = {}): RuntimeTaskSessionSummary {
	return {
		taskId: "task-1",
		state: "interrupted",
		agentId: "pi",
		workspacePath: "/tmp/worktree",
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

function createBoard(): RuntimeBoardData {
	return {
		columns: [
			{ id: "backlog", title: "Backlog", cards: [] },
			{
				id: "in_progress",
				title: "In Progress",
				cards: [{ id: "task-1", baseRef: "main" }],
			},
			{ id: "review", title: "Review", cards: [] },
			{ id: "done", title: "Done", cards: [] },
			{ id: "trash", title: "Trash", cards: [] },
		],
		dependencies: [],
	} as unknown as RuntimeBoardData;
}

interface ServiceHarness {
	deps: SessionRecoveryServiceDependencies;
	workspace: ManagedSessionRecoveryWorkspace;
	restoreSession: ReturnType<typeof vi.fn>;
	summaries: RuntimeTaskSessionSummary[];
	liveTaskIds: Set<string>;
}

function createHarness(overrides: { restoreResult?: { ok: boolean; error?: string } } = {}): ServiceHarness {
	const summaries = [createSummary()];
	const liveTaskIds = new Set<string>();
	const restoreSession = vi.fn(async (input: { taskId: string; baseRef: string }) => {
		const result = overrides.restoreResult ?? { ok: true };
		if (result.ok) {
			// A successful exact reattach leaves a live (paused) process behind.
			liveTaskIds.add(input.taskId);
			const index = summaries.findIndex((summary) => summary.taskId === input.taskId);
			summaries[index] = createSummary({ taskId: input.taskId, state: "paused", pid: 5678, reviewReason: null });
		}
		return result;
	});
	const workspace: ManagedSessionRecoveryWorkspace = {
		workspaceId: "workspace-1",
		workspacePath: "/tmp/repo",
		terminalManager: {
			listSummaries: () => summaries,
			hasActiveProcess: (taskId) => liveTaskIds.has(taskId),
		},
	};
	const deps: SessionRecoveryServiceDependencies = {
		listManagedWorkspaces: async () => [workspace],
		loadBoard: async () => createBoard(),
		restoreSession: async (_workspace, input) => restoreSession(input),
		readPiConversation: async () => ({ found: true }),
		taskWorktreeExists: async () => true,
		onStateChanged: () => {},
	};
	return { deps, workspace, restoreSession, summaries, liveTaskIds };
}

describe("session recovery service", () => {
	let tempHome: string;
	let cleanupHome: () => void;
	let previousHome: string | undefined;
	let previousUserProfile: string | undefined;

	beforeEach(() => {
		const { path, cleanup } = createTempDir("kanban-recovery-service-");
		tempHome = path;
		cleanupHome = cleanup;
		previousHome = process.env.HOME;
		previousUserProfile = process.env.USERPROFILE;
		process.env.HOME = tempHome;
		process.env.USERPROFILE = tempHome;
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
	});

	it("recovers eligible sessions at start with zero connected clients", async () => {
		const harness = createHarness();
		const service = createSessionRecoveryService(harness.deps);
		service.start();
		await service.reconcileAll();

		expect(harness.restoreSession).toHaveBeenCalledTimes(1);
		expect(harness.restoreSession).toHaveBeenCalledWith({ taskId: "task-1", baseRef: "main" });
		expect(await readTaskSessionRecoveryRecord("task-1")).toMatchObject({ status: "recovered" });
		service.stop();
	});

	it("does not duplicate the restore when reconcile triggers overlap", async () => {
		const harness = createHarness();
		const service = createSessionRecoveryService(harness.deps);

		await Promise.all([service.reconcileAll(), service.reconcileAll()]);

		expect(harness.restoreSession).toHaveBeenCalledTimes(1);
		service.stop();
	});

	it("does not restore again once the process is live", async () => {
		const harness = createHarness();
		const service = createSessionRecoveryService(harness.deps);

		await service.reconcileAll();
		await service.reconcileAll();

		expect(harness.restoreSession).toHaveBeenCalledTimes(1);
		service.stop();
	});

	it("does not retry after a service restart once retries are exhausted", async () => {
		const harness = createHarness({ restoreResult: { ok: false, error: "spawn failed" } });
		const first = createSessionRecoveryService(harness.deps);
		for (let pass = 0; pass < 3; pass++) {
			await first.reconcileAll();
		}
		expect(harness.restoreSession).toHaveBeenCalledTimes(3);
		expect(await readTaskSessionRecoveryRecord("task-1")).toMatchObject({ status: "exhausted" });
		first.stop();

		// A new service instance (runtime restart) reads the durable record and
		// leaves the task alone instead of spawning a duplicate process.
		const second = createSessionRecoveryService(harness.deps);
		await second.reconcileAll();
		expect(harness.restoreSession).toHaveBeenCalledTimes(3);
		second.stop();
	});

	it("stop prevents further reconciliation", async () => {
		const harness = createHarness();
		const service = createSessionRecoveryService(harness.deps);
		service.stop();
		await service.reconcileAll();
		await service.reconcileWorkspace("workspace-1");

		expect(harness.restoreSession).not.toHaveBeenCalled();
	});
});
