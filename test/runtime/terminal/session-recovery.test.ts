import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { RuntimeBoardData, RuntimeTaskSessionSummary } from "../../../src/core/api-contract";
import {
	runSessionRecoveryPass,
	type SessionRecoveryPassDeps,
	TASK_SESSION_RECOVERY_RETRY_CAP,
} from "../../../src/terminal/session-recovery";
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

function createBoard(cardsByColumn: Record<string, Array<{ id: string; baseRef?: string }>>): RuntimeBoardData {
	return {
		columns: Object.entries(cardsByColumn).map(([id, cards]) => ({
			id,
			title: id,
			cards: cards.map((card) => ({ id: card.id, baseRef: card.baseRef ?? "main" })),
		})),
		dependencies: [],
	} as unknown as RuntimeBoardData;
}

interface PassHarness {
	deps: SessionRecoveryPassDeps;
	restoreSession: ReturnType<typeof vi.fn>;
}

function createHarness(overrides: {
	board: RuntimeBoardData;
	summaries?: RuntimeTaskSessionSummary[];
	activeProcessTaskIds?: string[];
	conversationFound?: boolean;
	worktreeExists?: boolean;
	restoreResult?: { ok: boolean; error?: string };
}): PassHarness {
	const summaries = overrides.summaries ?? [createSummary()];
	const activeProcessTaskIds = new Set(overrides.activeProcessTaskIds ?? []);
	const restoreSession = vi.fn(async () => overrides.restoreResult ?? { ok: true });
	const deps: SessionRecoveryPassDeps = {
		workspaceId: "workspace-1",
		workspacePath: "/tmp/repo",
		loadBoard: async () => overrides.board,
		listTerminalSummaries: () => summaries,
		hasActiveProcess: (taskId) => activeProcessTaskIds.has(taskId),
		readPiConversation: async () => ({ found: overrides.conversationFound ?? true }),
		taskWorktreeExists: async () => overrides.worktreeExists ?? true,
		restoreSession,
	};
	return { deps, restoreSession };
}

describe("runSessionRecoveryPass", () => {
	let tempHome: string;
	let cleanupHome: () => void;
	let previousHome: string | undefined;
	let previousUserProfile: string | undefined;

	beforeEach(() => {
		const { path, cleanup } = createTempDir("kanban-recovery-test-");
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

	it("reattaches an interrupted Pi conversation without a prompt and persists the outcome", async () => {
		const harness = createHarness({
			board: createBoard({ in_progress: [{ id: "task-1", baseRef: "main" }] }),
		});
		const onStateUpdated = vi.fn();
		harness.deps.onStateUpdated = onStateUpdated;

		const result = await runSessionRecoveryPass(harness.deps);

		expect(result.recoveredTaskIds).toEqual(["task-1"]);
		expect(result.skippedTaskIds).toEqual([]);
		// The restore request carries only the identity needed for an exact
		// reattach: no prompt, no new-launch options.
		expect(harness.restoreSession).toHaveBeenCalledTimes(1);
		expect(harness.restoreSession).toHaveBeenCalledWith({ taskId: "task-1", baseRef: "main" });
		expect(onStateUpdated).toHaveBeenCalledTimes(1);
		const record = await readTaskSessionRecoveryRecord("task-1");
		expect(record).toMatchObject({
			taskId: "task-1",
			workspaceId: "workspace-1",
			agentId: "pi",
			status: "recovered",
			reasonCode: "restored",
			attempt: 1,
			error: null,
		});
	});

	it("recovers a hydrated record that still claims a live state with a stale pid", async () => {
		const harness = createHarness({
			board: createBoard({ review: [{ id: "task-1" }] }),
			summaries: [createSummary({ state: "running", pid: 1234, reviewReason: null })],
		});

		const result = await runSessionRecoveryPass(harness.deps);

		expect(result.recoveredTaskIds).toEqual(["task-1"]);
		expect(harness.restoreSession).toHaveBeenCalledTimes(1);
	});

	it("does not restore again once the process is live", async () => {
		const harness = createHarness({
			board: createBoard({ in_progress: [{ id: "task-1" }] }),
			activeProcessTaskIds: ["task-1"],
			summaries: [createSummary({ state: "paused", pid: 5678, reviewReason: null })],
		});

		const result = await runSessionRecoveryPass(harness.deps);

		expect(result.recoveredTaskIds).toEqual([]);
		expect(harness.restoreSession).not.toHaveBeenCalled();
	});

	it.each([
		[
			"intentionally stopped",
			createSummary({ state: "awaiting_review", reviewReason: "exit", pid: null, exitCode: 0 }),
		],
		["crashed", createSummary({ state: "failed", reviewReason: "error", pid: null })],
		["idle", createSummary({ state: "idle", pid: null, reviewReason: null, startedAt: null })],
		["finished review", createSummary({ state: "awaiting_review", reviewReason: "hook", pid: null })],
	])("leaves a %s session untouched", async (_label, summary) => {
		const harness = createHarness({
			board: createBoard({ in_progress: [{ id: "task-1" }] }),
			summaries: [summary],
		});

		const result = await runSessionRecoveryPass(harness.deps);

		expect(result.recoveredTaskIds).toEqual([]);
		expect(result.skippedTaskIds).toEqual([]);
		expect(harness.restoreSession).not.toHaveBeenCalled();
		expect(await readTaskSessionRecoveryRecord("task-1")).toBeNull();
	});

	it("ignores cards outside the restorable lanes", async () => {
		const harness = createHarness({
			board: createBoard({
				backlog: [{ id: "task-1" }],
				done: [{ id: "task-2" }],
			}),
			summaries: [createSummary({ taskId: "task-1" }), createSummary({ taskId: "task-2" })],
		});

		const result = await runSessionRecoveryPass(harness.deps);

		expect(result.recoveredTaskIds).toEqual([]);
		expect(harness.restoreSession).not.toHaveBeenCalled();
	});

	it("reports a missing conversation as a blocker without attempting a restore", async () => {
		const harness = createHarness({
			board: createBoard({ in_progress: [{ id: "task-1" }] }),
			conversationFound: false,
		});

		const result = await runSessionRecoveryPass(harness.deps);

		expect(result.recoveredTaskIds).toEqual([]);
		expect(result.skippedTaskIds).toEqual(["task-1"]);
		expect(harness.restoreSession).not.toHaveBeenCalled();
		expect(await readTaskSessionRecoveryRecord("task-1")).toMatchObject({
			status: "blocked",
			reasonCode: "missing_conversation",
			attempt: 0,
		});
	});

	it("recovers on a later pass once the conversation reappears", async () => {
		const harness = createHarness({
			board: createBoard({ in_progress: [{ id: "task-1" }] }),
			conversationFound: false,
		});
		await runSessionRecoveryPass(harness.deps);
		harness.deps.readPiConversation = async () => ({ found: true });

		const result = await runSessionRecoveryPass(harness.deps);

		expect(result.recoveredTaskIds).toEqual(["task-1"]);
		expect(harness.restoreSession).toHaveBeenCalledTimes(1);
		expect(await readTaskSessionRecoveryRecord("task-1")).toMatchObject({ status: "recovered" });
	});

	it("reports a missing worktree as a blocker without creating a new one", async () => {
		const harness = createHarness({
			board: createBoard({ in_progress: [{ id: "task-1" }] }),
			worktreeExists: false,
		});

		const result = await runSessionRecoveryPass(harness.deps);

		expect(result.skippedTaskIds).toEqual(["task-1"]);
		expect(harness.restoreSession).not.toHaveBeenCalled();
		expect(await readTaskSessionRecoveryRecord("task-1")).toMatchObject({
			status: "blocked",
			reasonCode: "missing_worktree",
		});
	});

	it("reports unsupported harnesses explicitly instead of substituting a conversation", async () => {
		const harness = createHarness({
			board: createBoard({ in_progress: [{ id: "task-1" }] }),
			summaries: [createSummary({ agentId: "codex" })],
		});

		const result = await runSessionRecoveryPass(harness.deps);

		expect(result.skippedTaskIds).toEqual(["task-1"]);
		expect(harness.restoreSession).not.toHaveBeenCalled();
		const record = await readTaskSessionRecoveryRecord("task-1");
		expect(record).toMatchObject({ status: "blocked", reasonCode: "unsupported_agent", agentId: "codex" });
		expect(record?.error).toContain("codex");
	});

	it("bounds automatic retries and stays exhausted across later passes", async () => {
		const harness = createHarness({
			board: createBoard({ in_progress: [{ id: "task-1" }] }),
			restoreResult: { ok: false, error: "spawn failed" },
		});

		for (let pass = 1; pass <= TASK_SESSION_RECOVERY_RETRY_CAP; pass++) {
			const result = await runSessionRecoveryPass(harness.deps);
			expect(result.skippedTaskIds).toEqual(["task-1"]);
		}
		expect(harness.restoreSession).toHaveBeenCalledTimes(TASK_SESSION_RECOVERY_RETRY_CAP);
		expect(await readTaskSessionRecoveryRecord("task-1")).toMatchObject({
			status: "exhausted",
			reasonCode: "retry_cap_exhausted",
			attempt: TASK_SESSION_RECOVERY_RETRY_CAP,
			error: "spawn failed",
		});

		// A later pass (for example after a service restart) does not retry.
		const later = await runSessionRecoveryPass(harness.deps);
		expect(later.skippedTaskIds).toEqual(["task-1"]);
		expect(harness.restoreSession).toHaveBeenCalledTimes(TASK_SESSION_RECOVERY_RETRY_CAP);
	});

	it("starts a fresh attempt cycle after a recovered session is lost again", async () => {
		const harness = createHarness({
			board: createBoard({ in_progress: [{ id: "task-1" }] }),
		});
		await runSessionRecoveryPass(harness.deps);
		expect(await readTaskSessionRecoveryRecord("task-1")).toMatchObject({ status: "recovered", attempt: 1 });
		// The reattached process is lost again on a later restart: the recovered
		// record closes the previous cycle, so the next attempt starts at 1.
		harness.deps.restoreSession = vi.fn(async () => ({ ok: false, error: "spawn failed" }));

		const result = await runSessionRecoveryPass(harness.deps);

		expect(result.skippedTaskIds).toEqual(["task-1"]);
		expect(await readTaskSessionRecoveryRecord("task-1")).toMatchObject({ status: "failed", attempt: 1 });
	});
});
