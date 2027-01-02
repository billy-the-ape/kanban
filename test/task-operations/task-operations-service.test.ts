import { describe, expect, it, vi } from "vitest";

import type { RuntimeConfigState } from "../../src/config/runtime-config";
import type {
	RuntimeBoardCard,
	RuntimeBoardData,
	RuntimeGitDeliveryPolicy,
	RuntimeTaskPullRequest,
	RuntimeTaskSessionStartResponse,
	RuntimeTaskSessionStopResponse,
	RuntimeWorkspaceStateResponse,
} from "../../src/core/api-contract";
import type {
	RuntimeWorkspaceAtomicMutationResponse,
	RuntimeWorkspaceAtomicMutationResult,
} from "../../src/state/workspace-state";
import {
	createTaskOperationsApi,
	type TaskOperationScope,
	type TaskOperationsApiDependencies,
} from "../../src/task-operations/task-operations-service";

const scope: TaskOperationScope = { workspaceId: "ws-1", workspacePath: "/repo" };

const PR_LINK: RuntimeTaskPullRequest = {
	provider: "github",
	host: "github.com",
	repository: "cline/kanban",
	number: 49,
	url: "https://github.com/cline/kanban/pull/49",
	source: "agent_tool",
	createdAt: 1_700_000_000_000,
};

const DELIVERY_POLICY: RuntimeGitDeliveryPolicy = {
	enabled: true,
	remote: "origin",
	destinationBranch: null,
	pushRequired: false,
	protectedBranches: [],
	integrationStrategy: "fast_forward",
	requirePullRequest: false,
	pullRequestBaseBranch: null,
};

function createCard(id: string): RuntimeBoardCard {
	return {
		id,
		title: `Task ${id}`,
		prompt: `prompt for ${id}`,
		startInPlanMode: false,
		baseRef: "main",
		createdAt: 1,
		updatedAt: 1,
	};
}

function createBoard(
	cards: {
		backlog?: RuntimeBoardCard[];
		in_progress?: RuntimeBoardCard[];
		review?: RuntimeBoardCard[];
		done?: RuntimeBoardCard[];
		trash?: RuntimeBoardCard[];
	} = {},
	dependencies: RuntimeBoardData["dependencies"] = [],
): RuntimeBoardData {
	return {
		columns: [
			{ id: "backlog", title: "Backlog", cards: cards.backlog ?? [] },
			{ id: "in_progress", title: "In Progress", cards: cards.in_progress ?? [] },
			{ id: "review", title: "Review", cards: cards.review ?? [] },
			{ id: "done", title: "Done", cards: cards.done ?? [] },
			{ id: "trash", title: "Trash", cards: cards.trash ?? [] },
		],
		dependencies,
	};
}

interface Harness {
	api: ReturnType<typeof createTaskOperationsApi>;
	getBoard: () => RuntimeBoardData;
	getRevision: () => number;
	mocks: {
		startTaskSession: ReturnType<typeof vi.fn>;
		stopTaskSession: ReturnType<typeof vi.fn>;
		returnQueuedTaskToBacklog: ReturnType<typeof vi.fn>;
		deleteWorktree: ReturnType<typeof vi.fn>;
		runTaskDispatchPass: ReturnType<typeof vi.fn>;
		runTaskWorkspaceMaintenance: ReturnType<typeof vi.fn>;
		readTaskDeliveryReceipt: ReturnType<typeof vi.fn>;
	};
}

function createHarness(
	initialBoard: RuntimeBoardData,
	config: Pick<RuntimeConfigState, "taskDispatchPolicy" | "gitDeliveryPolicy"> = {
		taskDispatchPolicy: { enabled: true, workerLimit: 1 },
		gitDeliveryPolicy: undefined,
	},
): Harness {
	let board = initialBoard;
	let sessions: RuntimeWorkspaceStateResponse["sessions"] = {};
	let revision = 0;

	const snapshot = (): RuntimeWorkspaceStateResponse => ({
		repoPath: scope.workspacePath,
		statePath: "/state",
		git: { currentBranch: "main", defaultBranch: "main", branches: ["main"] },
		board,
		sessions,
		revision,
	});

	const mutateWorkspaceState = <T>(
		_cwd: string,
		mutate: (state: RuntimeWorkspaceStateResponse) => RuntimeWorkspaceAtomicMutationResult<T>,
	): Promise<RuntimeWorkspaceAtomicMutationResponse<T>> => {
		const current = snapshot();
		const result = mutate(current);
		if (result.save === false) {
			return Promise.resolve({ value: result.value, state: current, saved: false });
		}
		board = result.board;
		if (result.sessions !== undefined) {
			sessions = result.sessions;
		}
		revision += 1;
		return Promise.resolve({ value: result.value, state: snapshot(), saved: true });
	};

	const startTaskSession = vi.fn(
		async (): Promise<RuntimeTaskSessionStartResponse> => ({ ok: true, summary: null, initialStart: null }),
	);
	const stopTaskSession = vi.fn(async (): Promise<RuntimeTaskSessionStopResponse> => ({ ok: true, summary: null }));
	const returnQueuedTaskToBacklog = vi.fn(
		async (): Promise<RuntimeTaskSessionStopResponse> => ({ ok: true, summary: null }),
	);
	const deleteWorktree = vi.fn(async () => ({ ok: true, removed: true, preserved: false, blockedReason: null }));
	const runTaskDispatchPass = vi.fn();
	const runTaskWorkspaceMaintenance = vi.fn(async () => ({}));
	const readTaskDeliveryReceipt = vi.fn(async () => null);

	const deps: TaskOperationsApiDependencies = {
		mutateWorkspaceState,
		loadWorkspaceStateSnapshot: async () => snapshot(),
		getSelectedAgentId: async () => null,
		loadTaskDispatchConfig: async () => config,
		readTaskDeliveryReceipt,
		startTaskSession,
		stopTaskSession,
		returnQueuedTaskToBacklog,
		deleteWorktree,
		runTaskWorkspaceMaintenance,
		runTaskDispatchPass,
		broadcastRuntimeWorkspaceStateUpdated: vi.fn(),
		broadcastRuntimeProjectsUpdated: vi.fn(),
	};

	return {
		api: createTaskOperationsApi(deps),
		getBoard: () => board,
		getRevision: () => revision,
		mocks: {
			startTaskSession,
			stopTaskSession,
			returnQueuedTaskToBacklog,
			deleteWorktree,
			runTaskDispatchPass,
			runTaskWorkspaceMaintenance,
			readTaskDeliveryReceipt,
		},
	};
}

describe("task-operations service", () => {
	it("createTask adds a card to Backlog and resolves the base ref from the workspace", async () => {
		const harness = createHarness(createBoard());
		const result = await harness.api.createTask(scope, { prompt: "  new task  " });
		expect(result.ok).toBe(true);
		expect(result.task?.prompt).toBe("new task");
		expect(result.task?.baseRef).toBe("main");
		expect(harness.getBoard().columns.find((c) => c.id === "backlog")?.cards).toHaveLength(1);
		expect(harness.getRevision()).toBe(1);
	});

	it("createTask honors an explicit baseRef and rejects an empty prompt", async () => {
		const harness = createHarness(createBoard());
		const result = await harness.api.createTask(scope, { prompt: "task", baseRef: "feature/x" });
		expect(result.ok).toBe(true);
		expect(result.task?.baseRef).toBe("feature/x");

		const invalid = await harness.api.createTask(scope, { prompt: "   " });
		expect(invalid.ok).toBe(false);
		expect(invalid.error).toBeTruthy();
	});

	it("createAndStartTask creates then starts the card, moving it to In Progress", async () => {
		const harness = createHarness(createBoard());
		const result = await harness.api.createAndStartTask(scope, { prompt: "start me" });
		expect(result.ok).toBe(true);
		expect(harness.mocks.startTaskSession).toHaveBeenCalledTimes(1);
		const inProgress = harness.getBoard().columns.find((c) => c.id === "in_progress")?.cards ?? [];
		expect(inProgress).toHaveLength(1);
		expect(inProgress[0]?.prompt).toBe("start me");
		expect(harness.getBoard().columns.find((c) => c.id === "backlog")?.cards).toHaveLength(0);
	});

	it("updateTask edits mutable fields and preserves the card", async () => {
		const harness = createHarness(createBoard({ backlog: [createCard("t1")] }));
		const result = await harness.api.updateTask(scope, { taskId: "t1", prompt: "updated", title: "New title" });
		expect(result.ok).toBe(true);
		expect(result.updated).toBe(true);
		expect(result.task?.prompt).toBe("updated");
		expect(result.task?.title).toBe("New title");
	});

	it("updateTask preserves omitted fields from the persisted card", async () => {
		const card: RuntimeBoardCard = {
			...createCard("t1"),
			baseRef: "task-base",
			startInPlanMode: true,
			autoReviewEnabled: true,
			autoReviewMode: "pr",
		};
		const harness = createHarness(createBoard({ backlog: [card] }));
		const result = await harness.api.updateTask(scope, { taskId: "t1", prompt: "updated prompt" });
		expect(result.ok).toBe(true);
		expect(result.task?.title).toBe(card.title);
		expect(result.task?.baseRef).toBe("task-base");
		expect(result.task?.startInPlanMode).toBe(true);
		expect(result.task?.autoReviewEnabled).toBe(true);
		expect(result.task?.autoReviewMode).toBe("pr");
	});

	it("updateTask reports a missing task without saving", async () => {
		const harness = createHarness(createBoard());
		const result = await harness.api.updateTask(scope, { taskId: "missing", prompt: "prompt" });
		expect(result.ok).toBe(false);
		expect(result.error).toContain("not found");
		expect(harness.getRevision()).toBe(0);
	});

	it("linkTaskDependency adds an edge and rejects duplicates and self-links", async () => {
		const harness = createHarness(createBoard({ backlog: [createCard("a"), createCard("b")] }));
		const added = await harness.api.linkTaskDependency(scope, { taskId: "a", linkedTaskId: "b" });
		expect(added.ok).toBe(true);
		expect(added.added).toBe(true);
		expect(added.dependency?.fromTaskId).toBe("a");
		expect(added.dependency?.toTaskId).toBe("b");

		const duplicate = await harness.api.linkTaskDependency(scope, { taskId: "a", linkedTaskId: "b" });
		expect(duplicate.added).toBe(false);
		expect(duplicate.reason).toBe("duplicate");

		const self = await harness.api.linkTaskDependency(scope, { taskId: "a", linkedTaskId: "a" });
		expect(self.reason).toBe("same_task");
	});

	it("unlinkTaskDependency removes an edge by id", async () => {
		const dependency = { id: "dep-1", fromTaskId: "a", toTaskId: "b", createdAt: 1 };
		const harness = createHarness(createBoard({ backlog: [createCard("a"), createCard("b")] }, [dependency]));
		const result = await harness.api.unlinkTaskDependency(scope, { dependencyId: "dep-1" });
		expect(result.ok).toBe(true);
		expect(result.removed).toBe(true);
		expect(harness.getBoard().dependencies).toHaveLength(0);
	});

	it("startTask launches the session and moves a Backlog card to In Progress", async () => {
		const harness = createHarness(createBoard({ backlog: [createCard("t1")] }));
		const result = await harness.api.startTask(scope, { taskId: "t1" });
		expect(result.ok).toBe(true);
		expect(harness.mocks.startTaskSession).toHaveBeenCalledTimes(1);
		expect(
			harness
				.getBoard()
				.columns.find((c) => c.id === "in_progress")
				?.cards.map((c) => c.id),
		).toEqual(["t1"]);
	});

	it("startTask refuses to start a settled task", async () => {
		const harness = createHarness(createBoard({ done: [createCard("t1")] }));
		const result = await harness.api.startTask(scope, { taskId: "t1" });
		expect(result.ok).toBe(false);
		expect(harness.mocks.startTaskSession).not.toHaveBeenCalled();
	});

	it("completeTask moves to Done, stops the session, and triggers server dispatch", async () => {
		const dependency = { id: "dep-1", fromTaskId: "dependent", toTaskId: "t1", createdAt: 1 };
		const harness = createHarness(
			createBoard({ review: [createCard("t1")], backlog: [createCard("dependent")] }, [dependency]),
		);
		const result = await harness.api.completeTask(scope, { taskId: "t1" });
		expect(result.ok).toBe(true);
		expect(result.moved).toBe(true);
		expect(result.readyTaskIds).toEqual(["dependent"]);
		expect(
			harness
				.getBoard()
				.columns.find((c) => c.id === "done")
				?.cards.map((c) => c.id),
		).toEqual(["t1"]);
		expect(harness.mocks.stopTaskSession).toHaveBeenCalledWith(scope, { taskId: "t1" });
		expect(harness.mocks.runTaskDispatchPass).toHaveBeenCalledWith(scope);
		// The service never auto-starts dependents itself; the queue owns dispatch.
		expect(harness.mocks.startTaskSession).not.toHaveBeenCalled();
	});

	it("completeTask is idempotent when the card is already Done", async () => {
		const harness = createHarness(createBoard({ done: [createCard("t1")] }));
		const result = await harness.api.completeTask(scope, { taskId: "t1" });
		expect(result.ok).toBe(true);
		expect(result.moved).toBe(false);
	});

	it("completeTask refuses a PR-gated card without stopping or dispatching", async () => {
		const card: RuntimeBoardCard = {
			...createCard("t1"),
			autoFinishOnMerge: true,
			pullRequests: [PR_LINK],
		};
		const harness = createHarness(createBoard({ review: [card] }));
		const result = await harness.api.completeTask(scope, { taskId: "t1" });
		expect(result.ok).toBe(false);
		expect(result.error).toContain("legacy completion is gated");
		expect(harness.getBoard().columns.find((c) => c.id === "review")?.cards).toHaveLength(1);
		expect(harness.mocks.stopTaskSession).not.toHaveBeenCalled();
		expect(harness.mocks.runTaskDispatchPass).not.toHaveBeenCalled();
		expect(harness.mocks.runTaskWorkspaceMaintenance).not.toHaveBeenCalled();
	});

	it("completeTask starts ready dependents in legacy mode when delivery is unlocked", async () => {
		const dependency = { id: "dep-1", fromTaskId: "dependent", toTaskId: "t1", createdAt: 1 };
		const harness = createHarness(
			createBoard({ review: [createCard("t1")], backlog: [createCard("dependent")] }, [dependency]),
			{ taskDispatchPolicy: { enabled: false, workerLimit: 1 }, gitDeliveryPolicy: undefined },
		);
		const result = await harness.api.completeTask(scope, { taskId: "t1" });
		expect(result.ok).toBe(true);
		expect(result.readyTaskIds).toEqual(["dependent"]);
		expect(harness.mocks.runTaskDispatchPass).not.toHaveBeenCalled();
		expect(harness.mocks.startTaskSession).toHaveBeenCalledWith(
			scope,
			expect.objectContaining({ taskId: "dependent" }),
		);
	});

	it("completeTask keeps dependents blocked when deterministic delivery has no receipt", async () => {
		const dependency = { id: "dep-1", fromTaskId: "dependent", toTaskId: "t1", createdAt: 1 };
		const harness = createHarness(
			createBoard({ review: [createCard("t1")], backlog: [createCard("dependent")] }, [dependency]),
			{ taskDispatchPolicy: { enabled: false, workerLimit: 1 }, gitDeliveryPolicy: DELIVERY_POLICY },
		);
		const result = await harness.api.completeTask(scope, { taskId: "t1" });
		expect(result.ok).toBe(true);
		expect(harness.mocks.runTaskDispatchPass).not.toHaveBeenCalled();
		expect(harness.mocks.startTaskSession).not.toHaveBeenCalled();
		expect(harness.mocks.readTaskDeliveryReceipt).toHaveBeenCalledWith("t1");
	});

	it("completeTask does not restart dependents when the card is already Done in legacy mode", async () => {
		const dependency = { id: "dep-1", fromTaskId: "dependent", toTaskId: "t1", createdAt: 1 };
		const harness = createHarness(
			createBoard({ done: [createCard("t1")], backlog: [createCard("dependent")] }, [dependency]),
			{ taskDispatchPolicy: { enabled: false, workerLimit: 1 }, gitDeliveryPolicy: undefined },
		);
		const result = await harness.api.completeTask(scope, { taskId: "t1" });
		expect(result.ok).toBe(true);
		expect(result.moved).toBe(false);
		expect(harness.mocks.startTaskSession).not.toHaveBeenCalled();
	});

	it("missing task ids fail without session stops or worktree cleanup", async () => {
		const harness = createHarness(createBoard());
		const completed = await harness.api.completeTask(scope, { taskId: "missing" });
		const discarded = await harness.api.discardTask(scope, { taskId: "missing" });
		const deleted = await harness.api.deleteTask(scope, { taskId: "missing" });
		expect(completed).toMatchObject({ ok: false, moved: false });
		expect(discarded).toMatchObject({ ok: false, moved: false, cleanup: null });
		expect(deleted).toMatchObject({ ok: false, deleted: false, cleanup: null });
		expect(completed.error).toContain("not found");
		expect(discarded.error).toContain("not found");
		expect(deleted.error).toContain("not found");
		expect(harness.getRevision()).toBe(0);
		expect(harness.mocks.stopTaskSession).not.toHaveBeenCalled();
		expect(harness.mocks.deleteWorktree).not.toHaveBeenCalled();
		expect(harness.mocks.runTaskDispatchPass).not.toHaveBeenCalled();
		expect(harness.mocks.runTaskWorkspaceMaintenance).not.toHaveBeenCalled();
	});

	it("discardTask moves to Trash, stops the session, and cleans up the worktree", async () => {
		const harness = createHarness(createBoard({ in_progress: [createCard("t1")] }));
		const result = await harness.api.discardTask(scope, { taskId: "t1" });
		expect(result.ok).toBe(true);
		expect(result.moved).toBe(true);
		expect(result.cleanup?.removed).toBe(true);
		expect(
			harness
				.getBoard()
				.columns.find((c) => c.id === "trash")
				?.cards.map((c) => c.id),
		).toEqual(["t1"]);
		expect(harness.mocks.stopTaskSession).toHaveBeenCalledWith(scope, { taskId: "t1" });
		expect(harness.mocks.deleteWorktree).toHaveBeenCalledWith(scope, { taskId: "t1" });
		expect(harness.mocks.runTaskDispatchPass).not.toHaveBeenCalled();
	});

	it("discardTask does not start linked dependents", async () => {
		const dependency = { id: "dep-1", fromTaskId: "dependent", toTaskId: "t1", createdAt: 1 };
		const harness = createHarness(
			createBoard({ in_progress: [createCard("t1")], backlog: [createCard("dependent")] }, [dependency]),
		);
		const result = await harness.api.discardTask(scope, { taskId: "t1" });
		expect(result.ok).toBe(true);
		expect(harness.mocks.startTaskSession).not.toHaveBeenCalled();
		expect(harness.mocks.runTaskDispatchPass).not.toHaveBeenCalled();
		expect(
			harness
				.getBoard()
				.columns.find((c) => c.id === "backlog")
				?.cards.map((c) => c.id),
		).toEqual(["dependent"]);
	});

	it("deleteTask removes the card and cleans up the worktree", async () => {
		const harness = createHarness(createBoard({ backlog: [createCard("t1")] }));
		const result = await harness.api.deleteTask(scope, { taskId: "t1" });
		expect(result.ok).toBe(true);
		expect(result.deleted).toBe(true);
		expect(harness.getBoard().columns.find((c) => c.id === "backlog")?.cards).toHaveLength(0);
		expect(harness.mocks.deleteWorktree).toHaveBeenCalledWith(scope, { taskId: "t1" });
	});

	it("returnTaskToBacklog delegates to the server-owned deferral", async () => {
		const harness = createHarness(createBoard({ in_progress: [createCard("t1")] }));
		const result = await harness.api.returnTaskToBacklog(scope, { taskId: "t1" });
		expect(result.ok).toBe(true);
		expect(harness.mocks.returnQueuedTaskToBacklog).toHaveBeenCalledWith(scope, { taskId: "t1" });
	});

	it("pauseTask stops the session without moving the card", async () => {
		const harness = createHarness(createBoard({ in_progress: [createCard("t1")] }));
		const result = await harness.api.pauseTask(scope, { taskId: "t1" });
		expect(result.ok).toBe(true);
		expect(harness.mocks.stopTaskSession).toHaveBeenCalledWith(scope, { taskId: "t1" });
		expect(
			harness
				.getBoard()
				.columns.find((c) => c.id === "in_progress")
				?.cards.map((c) => c.id),
		).toEqual(["t1"]);
	});
});
