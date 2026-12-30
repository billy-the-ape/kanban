// B-9 unit tests: receipt-based readiness resolution, worker slot accounting,
// fresh-context prompt building, dispatch orchestration (durable records,
// board ownership moves, bounded retries), and restart reconciliation.
import { mkdtempSync, rmSync } from "node:fs";
import { mkdir, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { baseTaskIdForReviewSessionId } from "../../src/cline-sdk/cline-review-session-service";
import type { RuntimeConfigState } from "../../src/config/runtime-config";
import type {
	GitHubPrMergeCompletion,
	RuntimeAgentId,
	RuntimeBoardCard,
	RuntimeBoardColumnId,
	RuntimeBoardData,
	RuntimeBoardDependency,
	RuntimeGitDeliveryReceipt,
	RuntimeTaskDispatchRecord,
	RuntimeTaskSessionState,
	RuntimeTaskSessionSummary,
} from "../../src/core/api-contract";
import {
	getTaskDispatchDir,
	readTaskDispatchRecord,
	writeTaskDispatchRecord,
} from "../../src/task-dispatch/dispatch-records";
import {
	buildFreshDispatchPrompt,
	collectTaskDispatchSessions,
	dispatchReadyTasks,
	getActiveWorkerTaskIds,
	getTaskDispatchStatus,
	reconcileTaskDispatch,
	releaseTaskFromDispatchQueue,
	resolveReadyTasks,
	shouldRunMergedPrStartupRecovery,
	TASK_DISPATCH_RETRY_CAP,
	type TaskDispatchDeps,
	type TaskDispatchSessionSnapshot,
} from "../../src/task-dispatch/task-dispatch-service";

const WORKSPACE_ID = "ws-dispatch-unit";

function createCard(id: string, overrides: Partial<RuntimeBoardCard> = {}): RuntimeBoardCard {
	return {
		id,
		title: id,
		prompt: `Prompt for ${id}`,
		startInPlanMode: false,
		baseRef: "main",
		createdAt: 1,
		updatedAt: 1,
		...overrides,
	};
}

function createDependency(id: string, fromTaskId: string, toTaskId: string): RuntimeBoardDependency {
	return { id, fromTaskId, toTaskId, createdAt: 1 };
}

function createBoard(
	options: {
		cardsByColumn?: Partial<Record<RuntimeBoardColumnId, RuntimeBoardCard[]>>;
		dependencies?: RuntimeBoardDependency[];
	} = {},
): RuntimeBoardData {
	const cardsByColumn = options.cardsByColumn ?? {};
	return {
		columns: [
			{ id: "backlog", title: "Backlog", cards: cardsByColumn.backlog ?? [] },
			{ id: "in_progress", title: "In Progress", cards: cardsByColumn.in_progress ?? [] },
			{ id: "review", title: "Review", cards: cardsByColumn.review ?? [] },
			{ id: "done", title: "Done", cards: cardsByColumn.done ?? [] },
			{ id: "trash", title: "Trash", cards: cardsByColumn.trash ?? [] },
		],
		dependencies: options.dependencies ?? [],
	};
}

function createSummary(
	taskId: string,
	state: RuntimeTaskSessionState,
	agentId: RuntimeAgentId | null = null,
): RuntimeTaskSessionSummary {
	return {
		taskId,
		state,
		agentId,
		workspacePath: null,
		pid: null,
		startedAt: null,
		updatedAt: 1,
		lastOutputAt: null,
		reviewReason: null,
		exitCode: null,
		lastHookAt: null,
		latestHookActivity: null,
	};
}

/** A session running (or awaiting review) in this runtime. */
function liveSession(taskId: string, state: RuntimeTaskSessionState = "running"): TaskDispatchSessionSnapshot {
	return { summary: createSummary(taskId, state), live: true };
}

/** A summary hydrated from disk after a restart: no process behind it. */
function hydratedSession(taskId: string, state: RuntimeTaskSessionState): TaskDispatchSessionSnapshot {
	return { summary: createSummary(taskId, state), live: false };
}

/**
 * A card whose start is queued for a model slot: `idle` with no process, yet
 * the queue still owes it a CLI, so it keeps the worker slot it was given.
 */
function waitingSession(taskId: string): TaskDispatchSessionSnapshot {
	return { summary: createSummary(taskId, "idle"), live: false, waitingForCapacity: true };
}

/**
 * A Pi turn the human interrupted with Escape: the CLI is alive and waiting for
 * Resume, and the card displays as Paused while the board keeps it In Progress.
 */
function pausedSession(taskId: string): TaskDispatchSessionSnapshot {
	return {
		summary: { ...createSummary(taskId, "paused", "pi"), pid: 4242 },
		live: true,
	};
}

function createReceipt(
	taskId: string,
	status: "delivered" | "no_op" | "paused" | "failed",
	overrides: Partial<RuntimeGitDeliveryReceipt> = {},
): RuntimeGitDeliveryReceipt {
	return {
		taskId,
		workspaceId: WORKSPACE_ID,
		repoPath: "/repo",
		worktreePath: `/wt/${taskId}`,
		baseRef: "main",
		baseSha: null,
		destinationBranch: "main",
		remote: "origin",
		remoteBranchSha: null,
		taskCommitSha: status === "no_op" ? null : `${taskId}-commit`,
		integratedSha: status === "no_op" ? null : `${taskId}-integrated`,
		status,
		stage: status === "delivered" ? "pushed" : "validated",
		policy: {
			enabled: true,
			remote: "origin",
			destinationBranch: "main",
			pushRequired: true,
			protectedBranches: ["main"],
			integrationStrategy: "fast_forward",
			requirePullRequest: false,
			pullRequestBaseBranch: null,
		},
		commitMessageSource: null,
		stagedPaths: [],
		excludedPaths: [],
		reviewOutcome: null,
		verificationPassed: null,
		candidateTreeHash: null,
		combinedVerificationPassed: null,
		pr: null,
		evidence: [],
		attempt: 1,
		startedAt: 1,
		updatedAt: 1,
		...overrides,
	};
}

interface CreateTestDepsOptions {
	board?: RuntimeBoardData;
	receipts?: Map<string, RuntimeGitDeliveryReceipt | null>;
	mergeCompletions?: Map<string, GitHubPrMergeCompletion | null>;
	sessions?: TaskDispatchSessionSnapshot[];
	enabled?: boolean;
	deliveryEnabled?: boolean;
	workerLimit?: number;
	startSessionError?: string;
	prepareWorktree?: TaskDispatchDeps["prepareWorktree"];
	/** The project default agent the runtime would launch with. */
	selectedAgentId?: RuntimeAgentId;
}

/** A confirmed-merge completion binding on a task (MERGE-1 receipt). */
function createMergeCompletion(
	taskId: string,
	status: GitHubPrMergeCompletion["status"] = "completed",
): GitHubPrMergeCompletion {
	return {
		schemaVersion: 1,
		workspaceId: WORKSPACE_ID,
		taskId,
		linkGeneration: 1,
		prKey: `github|github.com|acme/repo|7-${taskId}`,
		finalHeadSha: `h-${taskId}`,
		baseRepository: `github.com|acme|repo`,
		baseRef: "main",
		mergeCommitSha: status === "completed" ? `m-${taskId}` : null,
		mergedAt: status === "completed" ? 2 : null,
		observedAt: 2,
		status,
		completedAt: status === "completed" ? 2 : null,
		error: status === "blocked" ? `block-${taskId}` : null,
	};
}

function createTestDeps(options: CreateTestDepsOptions = {}) {
	let board = options.board ?? createBoard();
	const receipts = options.receipts ?? new Map<string, RuntimeGitDeliveryReceipt | null>();
	const startedTasks: Array<{
		taskId: string;
		baseRef: string;
		prompt: string;
		taskTitle: string;
		agentId?: RuntimeAgentId;
		startInPlanMode?: boolean;
		images?: RuntimeBoardCard["images"];
		clineSettings?: RuntimeBoardCard["clineSettings"];
	}> = [];
	let stateUpdateCount = 0;
	const config = {
		taskDispatchPolicy: { enabled: options.enabled ?? true, workerLimit: options.workerLimit ?? 1 },
		gitDeliveryPolicy: { enabled: options.deliveryEnabled ?? true },
		// The queue resolves the launch agent the same way the runtime does.
		selectedAgentId: options.selectedAgentId ?? "cline",
		agentAutonomousModeEnabled: true,
	} as unknown as RuntimeConfigState;
	const deps: TaskDispatchDeps = {
		workspaceId: WORKSPACE_ID,
		workspacePath: "/repo",
		loadConfig: () => Promise.resolve(config),
		loadBoard: () => Promise.resolve(board),
		persistBoard: async (mutate) => {
			board = mutate(board);
		},
		listSessions: () => Promise.resolve(options.sessions ?? []),
		readReceipt: (taskId) => Promise.resolve(receipts.get(taskId) ?? null),
		readMergeCompletion: (taskId) => Promise.resolve(options.mergeCompletions?.get(taskId) ?? null),
		startSession: async (input) => {
			startedTasks.push(input);
			if (options.startSessionError) {
				return { ok: false, error: options.startSessionError };
			}
			return { ok: true, summary: createSummary(input.taskId, "running", "cline") };
		},
		prepareWorktree:
			options.prepareWorktree ??
			(async (input) => ({
				ok: true,
				worktreePath: `/wt/${input.taskId}`,
				baseSha: "b".repeat(40),
				error: null,
			})),
		onStateUpdated: () => {
			stateUpdateCount += 1;
		},
	};
	return {
		deps,
		startedTasks,
		getBoard: () => board,
		getStateUpdateCount: () => stateUpdateCount,
	};
}

function readinessInputFor(
	board: RuntimeBoardData,
	receipts: Map<string, RuntimeGitDeliveryReceipt | null>,
	mergeCompletions: Map<string, GitHubPrMergeCompletion | null> = new Map(),
) {
	const columnIdFor = (taskId: string): RuntimeBoardColumnId | null => {
		for (const column of board.columns) {
			if (column.cards.some((card) => card.id === taskId)) {
				return column.id;
			}
		}
		return null;
	};
	return {
		board,
		workspaceId: WORKSPACE_ID,
		prereqStatus: (taskId: string) => ({
			columnId: columnIdFor(taskId),
			receipt: receipts.get(taskId) ?? null,
			mergeCompletion: mergeCompletions.get(taskId) ?? null,
		}),
	};
}

function findEntry(result: ReturnType<typeof resolveReadyTasks>, taskId: string) {
	const entry = result.find((candidate) => candidate.taskId === taskId);
	if (!entry) {
		throw new Error(`No readiness entry for ${taskId}`);
	}
	return entry;
}

// The dispatch layer reads/writes records and locks under the runtime home
// (via os.homedir()); point HOME at a temp dir so unit tests never touch the
// real task-state home.
let previousHome: string | undefined;
let previousUserProfile: string | undefined;
let tempHome: string;

beforeEach(() => {
	tempHome = mkdtempSync(join(tmpdir(), "kanban-dispatch-test-"));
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
	rmSync(tempHome, { recursive: true, force: true });
});

describe("resolveReadyTasks", () => {
	const receipts = new Map<string, RuntimeGitDeliveryReceipt | null>();

	// The map is shared by the tests in this block; reset it per test.
	beforeEach(() => {
		receipts.clear();
	});

	it("treats a card with no dependencies as ready", () => {
		const board = createBoard({
			cardsByColumn: { backlog: [createCard("solo")] },
		});
		const result = resolveReadyTasks(readinessInputFor(board, receipts));
		expect(result).toHaveLength(1);
		expect(findEntry(result, "solo")).toMatchObject({ ready: true, reason: null, prerequisites: [] });
	});

	it("blocks when a prerequisite is not in the done column", () => {
		const board = createBoard({
			cardsByColumn: { backlog: [createCard("b")] },
			dependencies: [createDependency("dep-b-a", "b", "a")],
		});
		const entry = findEntry(resolveReadyTasks(readinessInputFor(board, receipts)), "b");
		expect(entry.ready).toBe(false);
		expect((entry as { code: string }).code).toBe("prerequisite_in_progress");
	});

	it("blocks when the prerequisite is done but has no delivery receipt", () => {
		const board = createBoard({
			cardsByColumn: { backlog: [createCard("b")], done: [createCard("a")] },
			dependencies: [createDependency("dep-b-a", "b", "a")],
		});
		const entry = findEntry(resolveReadyTasks(readinessInputFor(board, receipts)), "b");
		expect(entry.ready).toBe(false);
		expect((entry as { code: string }).code).toBe("prerequisite_delivery_missing");
	});

	it("blocks when the prerequisite delivery is paused", () => {
		const board = createBoard({
			cardsByColumn: { backlog: [createCard("b")], done: [createCard("a")] },
			dependencies: [createDependency("dep-b-a", "b", "a")],
		});
		receipts.set("a", createReceipt("a", "paused"));
		const entry = findEntry(resolveReadyTasks(readinessInputFor(board, receipts)), "b");
		expect(entry.ready).toBe(false);
		expect((entry as { code: string }).code).toBe("prerequisite_delivery_paused");
	});

	it("blocks when the prerequisite delivery failed", () => {
		const board = createBoard({
			cardsByColumn: { backlog: [createCard("b")], done: [createCard("a")] },
			dependencies: [createDependency("dep-b-a", "b", "a")],
		});
		receipts.set("a", createReceipt("a", "failed"));
		const entry = findEntry(resolveReadyTasks(readinessInputFor(board, receipts)), "b");
		expect(entry.ready).toBe(false);
		expect((entry as { code: string }).code).toBe("prerequisite_delivery_failed");
	});

	it("is ready when the prerequisite is delivered", () => {
		const board = createBoard({
			cardsByColumn: { backlog: [createCard("b")], done: [createCard("a")] },
			dependencies: [createDependency("dep-b-a", "b", "a")],
		});
		receipts.set("a", createReceipt("a", "delivered"));
		const entry = findEntry(resolveReadyTasks(readinessInputFor(board, receipts)), "b");
		expect(entry.ready).toBe(true);
		expect((entry as { prerequisites: unknown[] }).prerequisites).toHaveLength(1);
	});

	it("is ready when the prerequisite was a no-op delivery", () => {
		const board = createBoard({
			cardsByColumn: { backlog: [createCard("b")], done: [createCard("a")] },
			dependencies: [createDependency("dep-b-a", "b", "a")],
		});
		receipts.set("a", createReceipt("a", "no_op"));
		const entry = findEntry(resolveReadyTasks(readinessInputFor(board, receipts)), "b");
		expect(entry.ready).toBe(true);
	});

	it("resolves a linear chain (b ready after a; c blocked until b is done)", () => {
		const board = createBoard({
			cardsByColumn: {
				backlog: [createCard("b"), createCard("c")],
				done: [createCard("a")],
			},
			dependencies: [createDependency("dep-b-a", "b", "a"), createDependency("dep-c-b", "c", "b")],
		});
		receipts.set("a", createReceipt("a", "delivered"));
		const result = resolveReadyTasks(readinessInputFor(board, receipts));
		expect(findEntry(result, "b").ready).toBe(true);
		const c = findEntry(result, "c");
		expect(c.ready).toBe(false);
		expect((c as { code: string }).code).toBe("prerequisite_in_progress");
	});

	it("resolves a diamond (both parents must be delivered)", () => {
		const board = createBoard({
			cardsByColumn: {
				backlog: [createCard("d")],
				done: [createCard("a"), createCard("b"), createCard("c")],
			},
			dependencies: [
				createDependency("dep-b-a", "b", "a"),
				createDependency("dep-c-a", "c", "a"),
				createDependency("dep-d-b", "d", "b"),
				createDependency("dep-d-c", "d", "c"),
			],
		});
		receipts.set("a", createReceipt("a", "delivered"));
		receipts.set("b", createReceipt("b", "delivered"));
		receipts.set("c", createReceipt("c", "no_op"));
		const entry = findEntry(resolveReadyTasks(readinessInputFor(board, receipts)), "d");
		expect(entry.ready).toBe(true);
		const prereqs = (entry as { prerequisites: { taskId: string }[] }).prerequisites;
		expect(prereqs.map((prereq) => prereq.taskId).sort()).toEqual(["b", "c"]);
	});

	it("stays blocked on a diamond until every parent is delivered", () => {
		const board = createBoard({
			cardsByColumn: {
				backlog: [createCard("d")],
				done: [createCard("a"), createCard("b"), createCard("c")],
			},
			dependencies: [
				createDependency("dep-b-a", "b", "a"),
				createDependency("dep-c-a", "c", "a"),
				createDependency("dep-d-b", "d", "b"),
				createDependency("dep-d-c", "d", "c"),
			],
		});
		receipts.set("a", createReceipt("a", "delivered"));
		receipts.set("b", createReceipt("b", "delivered"));
		// "c" is done but was never delivered.
		const entry = findEntry(resolveReadyTasks(readinessInputFor(board, receipts)), "d");
		expect(entry.ready).toBe(false);
	});

	it("ignores receipts that belong to another workspace", () => {
		const board = createBoard({
			cardsByColumn: { backlog: [createCard("b")], done: [createCard("a")] },
			dependencies: [createDependency("dep-b-a", "b", "a")],
		});
		receipts.set("a", createReceipt("a", "delivered", { workspaceId: "other-workspace" }));
		const entry = findEntry(resolveReadyTasks(readinessInputFor(board, receipts)), "b");
		expect(entry.ready).toBe(false);
		expect((entry as { code: string }).code).toBe("prerequisite_delivery_missing");
	});

	it("collapses duplicate edges to the same prerequisite", () => {
		const board = createBoard({
			cardsByColumn: { backlog: [createCard("a")], done: [createCard("b")] },
			dependencies: [createDependency("dep-a-b-1", "a", "b"), createDependency("dep-a-b-2", "a", "b")],
		});
		receipts.set("b", createReceipt("b", "delivered"));
		const entry = findEntry(resolveReadyTasks(readinessInputFor(board, receipts)), "a");
		expect(entry.ready).toBe(true);
		expect(entry.prerequisites.map((prereq) => prereq.taskId)).toEqual(["b"]);
	});

	it("blocks when a prerequisite was moved to trash", () => {
		const board = createBoard({
			cardsByColumn: { backlog: [createCard("b")], trash: [createCard("a", { title: "Set up schema" })] },
			dependencies: [createDependency("dep-b-a", "b", "a")],
		});
		const entry = findEntry(resolveReadyTasks(readinessInputFor(board, receipts)), "b");
		expect(entry.ready).toBe(false);
		expect((entry as { code: string }).code).toBe("prerequisite_discarded");
		// Reasons name the prerequisite by its card title, not its id.
		expect((entry as { reason: string }).reason).toContain('"Set up schema"');
	});

	it("explains that no receipt will arrive when deterministic delivery is disabled", () => {
		const board = createBoard({
			cardsByColumn: { backlog: [createCard("b")], done: [createCard("a")] },
			dependencies: [createDependency("dep-b-a", "b", "a")],
		});
		const entry = findEntry(
			resolveReadyTasks({ ...readinessInputFor(board, receipts), deliveryEnabled: false }),
			"b",
		);
		expect((entry as { code: string }).code).toBe("prerequisite_delivery_missing");
		expect((entry as { reason: string }).reason).toContain("gitDeliveryPolicy");
	});
});

describe("getActiveWorkerTaskIds", () => {
	const board = createBoard({
		cardsByColumn: {
			in_progress: [createCard("t-running"), createCard("t-idle"), createCard("t-failed"), createCard("t-dead")],
			review: [createCard("t-review")],
			done: [createCard("t-done")],
		},
	});

	it("counts live running and awaiting-review board sessions as held slots", () => {
		const ids = getActiveWorkerTaskIds(
			[liveSession("t-running"), hydratedSession("t-review", "awaiting_review")],
			board,
		);
		expect(ids.sort()).toEqual(["t-review", "t-running"]);
	});

	it("ignores idle, failed, and interrupted sessions and cards outside in_progress/review", () => {
		const ids = getActiveWorkerTaskIds(
			[
				liveSession("t-idle", "idle"),
				liveSession("t-failed", "failed"),
				hydratedSession("t-dead", "interrupted"),
				liveSession("t-done"),
			],
			board,
		);
		expect(ids).toEqual([]);
	});

	it("ignores a summary hydrated from disk that still claims to be running", () => {
		expect(getActiveWorkerTaskIds([hydratedSession("t-dead", "running")], board)).toEqual([]);
	});

	it("counts a card whose start waits for a model slot", () => {
		// `t-idle` sits in in_progress with an idle, process-less card: exactly
		// the shape a Pi start queued behind another model turn leaves behind.
		// Without this the pass treats the queue as empty and starts more cards
		// than there are model slots, draining the whole ready backlog.
		const ids = getActiveWorkerTaskIds([waitingSession("t-idle"), liveSession("t-running")], board);
		expect(ids.sort()).toEqual(["t-idle", "t-running"]);
	});

	it("releases the slot once the capacity wait is over", () => {
		// Stop or a spawn that could not run settles the record; the card must
		// not keep occupying a worker nothing is waiting for.
		const ids = getActiveWorkerTaskIds([{ ...waitingSession("t-idle"), waitingForCapacity: false }], board);
		expect(ids).toEqual([]);
	});

	it("counts a live Paused Pi as a held slot", () => {
		// Interrupting a Pi turn ends the turn, not the session: Resume goes through
		// the model-capacity gate but not this limit, so releasing the slot here let
		// another backlog card start alongside the still-live CLI.
		const ids = getActiveWorkerTaskIds([pausedSession("t-running")], board);
		expect(ids).toEqual(["t-running"]);
	});

	it("ignores a summary hydrated from disk that still claims to be paused", () => {
		// Same rule as a hydrated `running` record: nothing runs here, and the
		// guarded Pi reattachment (not the queue) owns bringing that conversation
		// back, so a dead record must not stall the worker budget forever.
		expect(getActiveWorkerTaskIds([hydratedSession("t-dead", "paused")], board)).toEqual([]);
	});

	it("never counts shell terminals or the home agent as workers", () => {
		const ids = getActiveWorkerTaskIds(
			[
				liveSession("__home_terminal__"),
				liveSession("__detail_terminal__:t-idle"),
				liveSession("__home_agent__:ws:cline"),
			],
			board,
		);
		expect(ids).toEqual([]);
	});
});

describe("B-11 shared worker budget", () => {
	// A review/repair session runs for a card sitting in review; it holds that
	// card's worker slot. "b" depends on the delivered "d" and is ready.
	const createBudgetBoard = (extra: Partial<Record<RuntimeBoardColumnId, RuntimeBoardCard[]>> = {}) =>
		createBoard({
			cardsByColumn: {
				backlog: [createCard("b"), ...(extra.backlog ?? [])],
				in_progress: extra.in_progress ?? [],
				review: [createCard("a"), ...(extra.review ?? [])],
				done: [createCard("d")],
			},
			dependencies: [
				createDependency("dep-b-d", "b", "d"),
				...(extra.backlog ?? []).map((card) => createDependency(`dep-${card.id}-d`, card.id, "d")),
			],
		});
	const deliveredReceipts = () => new Map([["d", createReceipt("d", "delivered")]]);
	/** Review sessions as the runtime reports them (scoped to their base task). */
	const reviewSessions = (...sessionIds: string[]) =>
		collectTaskDispatchSessions({
			terminal: { listSummaries: () => [], hasActiveProcess: () => false },
			clineSummaries: [],
			reviewSummaries: sessionIds.map((sessionId) => createSummary(sessionId, "running")),
		});

	it("scopes review and repair sessions to their base task", () => {
		const sessions = reviewSessions("a::review", "a::verification-repair-1");
		expect(sessions.map((session) => session.summary.taskId)).toEqual(["a", "a"]);
		expect(sessions.every((session) => session.live)).toBe(true);
	});

	it("counts a running review session against the shared worker budget", async () => {
		const { deps, startedTasks } = createTestDeps({
			board: createBudgetBoard(),
			receipts: deliveredReceipts(),
			sessions: reviewSessions("a::review"),
		});
		const response = await dispatchReadyTasks(deps);
		expect(response.dispatchedTaskId).toBeNull();
		expect(response.skippedReason).toBe("worker_busy");
		expect(startedTasks).toHaveLength(0);
	});

	it("counts review sessions for distinct tasks as distinct slots", async () => {
		const board = createBudgetBoard({ in_progress: [createCard("w")], backlog: [createCard("c")] });
		const sessions = [liveSession("w"), ...reviewSessions("a::review")];
		const { deps, startedTasks } = createTestDeps({
			board,
			receipts: deliveredReceipts(),
			workerLimit: 2,
			sessions,
		});
		const response = await dispatchReadyTasks(deps);
		// Two distinct holders (w + a) fill a limit of 2 → the ready tasks wait.
		expect(response.dispatchedTaskId).toBeNull();
		expect(response.skippedReason).toBe("worker_busy");
		expect(startedTasks).toHaveLength(0);

		// With a limit of 3, one slot is free and the first ready task dispatches.
		const open = createTestDeps({ board, receipts: deliveredReceipts(), workerLimit: 3, sessions });
		const second = await dispatchReadyTasks(open.deps);
		expect(second.dispatchedTaskId).toBe("b");
		expect(open.startedTasks.map((task) => task.taskId)).toEqual(["b"]);
	});

	it("counts a task and its own review/repair sessions as a single slot", async () => {
		const board = createBudgetBoard();
		const sessions = [
			liveSession("a", "awaiting_review"),
			...reviewSessions("a::review", "a::verification-repair-1"),
		];
		// One holder (a) → the single slot is full even though three sessions exist.
		const full = createTestDeps({ board, receipts: deliveredReceipts(), sessions });
		const busy = await dispatchReadyTasks(full.deps);
		expect(busy.skippedReason).toBe("worker_busy");
		expect(full.startedTasks).toHaveLength(0);

		// A second free slot dispatches the ready task.
		const open = createTestDeps({ board, receipts: deliveredReceipts(), workerLimit: 2, sessions });
		const dispatched = await dispatchReadyTasks(open.deps);
		expect(dispatched.dispatchedTaskId).toBe("b");
	});

	it("reports every active worker task (including review sessions) in the dispatch status", async () => {
		const { deps } = createTestDeps({
			board: createBudgetBoard({ in_progress: [createCard("w")] }),
			receipts: deliveredReceipts(),
			sessions: [liveSession("w"), ...reviewSessions("a::review")],
		});
		const status = await getTaskDispatchStatus(deps);
		expect(status.activeWorkerTaskId).toBe("w");
		expect(status.activeWorkerTaskIds).toEqual(["w", "a"]);
	});
});

describe("baseTaskIdForReviewSessionId", () => {
	it("maps review session ids to their base task id", () => {
		expect(baseTaskIdForReviewSessionId("task-1::review")).toBe("task-1");
		expect(baseTaskIdForReviewSessionId("task-1::verification-repair-1")).toBe("task-1");
		expect(baseTaskIdForReviewSessionId("task-1::verification-repair-12")).toBe("task-1");
	});

	it("returns null for non-review session ids", () => {
		expect(baseTaskIdForReviewSessionId("task-1")).toBeNull();
		expect(baseTaskIdForReviewSessionId("__home_agent__:ws:cline")).toBeNull();
	});
});

describe("buildFreshDispatchPrompt", () => {
	it("includes the task identity, verified base, and prerequisite results", () => {
		const prompt = buildFreshDispatchPrompt({
			task: createCard("task-b", { title: "Build the thing" }),
			baseRef: "main",
			baseSha: "b".repeat(40),
			prerequisites: [
				{
					taskId: "task-a",
					integratedSha: "a".repeat(40),
					taskCommitSha: "c".repeat(40),
					deliveryStatus: "delivered",
					mergeCommitSha: null,
				},
				{
					taskId: "task-n",
					integratedSha: null,
					taskCommitSha: null,
					deliveryStatus: "no_op",
					mergeCommitSha: null,
				},
			],
			titleByTaskId: { "task-a": "Prepare the base", "task-n": "No changes" },
		});
		expect(prompt).toContain("Build the thing");
		expect(prompt).toContain("main");
		expect(prompt).toContain("b".repeat(40));
		expect(prompt).toContain("Prepare the base");
		expect(prompt).toContain("a".repeat(40));
		expect(prompt).toContain("c".repeat(12));
		expect(prompt).toContain("no-op");
		expect(prompt).toContain("Prompt for task-b");
	});

	it("falls back to guidance when the card has no prompt", () => {
		const prompt = buildFreshDispatchPrompt({
			task: createCard("empty", { prompt: "   " }),
			baseRef: "main",
			baseSha: "b".repeat(40),
			prerequisites: [],
		});
		expect(prompt).toContain("No task prompt was provided");
	});
});

describe("dispatchReadyTasks", () => {
	const linearBoard = () =>
		createBoard({
			cardsByColumn: {
				backlog: [createCard("b")],
				done: [createCard("a")],
			},
			dependencies: [createDependency("dep-b-a", "b", "a")],
		});
	const deliveredReceipts = () => new Map([["a", createReceipt("a", "delivered")]]);

	it("dispatches a ready task: fresh prompt, ownership before launch, durable record", async () => {
		const { deps, startedTasks, getBoard, getStateUpdateCount } = createTestDeps({
			board: linearBoard(),
			receipts: deliveredReceipts(),
		});
		const response = await dispatchReadyTasks(deps);
		expect(response.dispatchedTaskId).toBe("b");
		expect(response.skippedReason).toBeNull();
		expect(startedTasks).toHaveLength(1);
		expect(startedTasks[0]?.taskId).toBe("b");
		expect(startedTasks[0]?.prompt).toContain("Fresh Kanban task session");
		expect(startedTasks[0]?.taskTitle).toBe("b");
		// Ownership moved to in_progress before the session started.
		expect(
			getBoard()
				.columns.find((column) => column.id === "in_progress")
				?.cards.map((card) => card.id),
		).toEqual(["b"]);
		expect(getStateUpdateCount()).toBeGreaterThan(0);
		const record = await readTaskDispatchRecord("b");
		expect(record?.status).toBe("dispatched");
		expect(record?.attempt).toBe(1);
		expect(record?.baseSha).toBe("b".repeat(40));
		expect(record?.prompt).toBe(startedTasks[0]?.prompt);
	});

	it("is a no-op when the policy is disabled", async () => {
		const { deps, startedTasks, getBoard } = createTestDeps({
			board: linearBoard(),
			receipts: deliveredReceipts(),
			enabled: false,
		});
		const response = await dispatchReadyTasks(deps);
		expect(response.dispatchedTaskId).toBeNull();
		expect(response.skippedReason).toBe("disabled");
		expect(startedTasks).toHaveLength(0);
		expect(
			getBoard()
				.columns.find((column) => column.id === "backlog")
				?.cards.map((card) => card.id),
		).toEqual(["b"]);
	});

	it("skips when the only worker slot is held", async () => {
		const board = linearBoard();
		board.columns.find((column) => column.id === "in_progress")?.cards.push(createCard("other-task"));
		const { deps, startedTasks } = createTestDeps({
			board,
			receipts: deliveredReceipts(),
			sessions: [liveSession("other-task")],
		});
		const response = await dispatchReadyTasks(deps);
		expect(response.dispatchedTaskId).toBeNull();
		expect(response.skippedReason).toBe("worker_busy");
		expect(startedTasks).toHaveLength(0);
	});

	it("is not blocked by an open shell terminal or a dead hydrated session", async () => {
		const board = linearBoard();
		board.columns.find((column) => column.id === "in_progress")?.cards.push(createCard("crashed"));
		const { deps, startedTasks } = createTestDeps({
			board,
			receipts: deliveredReceipts(),
			sessions: [liveSession("__home_terminal__"), hydratedSession("crashed", "running")],
		});
		const response = await dispatchReadyTasks(deps);
		expect(response.dispatchedTaskId).toBe("b");
		expect(startedTasks.map((entry) => entry.taskId)).toEqual(["b"]);
	});

	it("holds a worker slot for a card queued for model capacity", async () => {
		// One model slot means one card runs at a time. "queued" is waiting for
		// that slot with no process yet, so it still fills the worker limit of 1:
		// otherwise every pass starts another backlog card into the same single
		// model slot and `workerLimit` stops limiting anything.
		const board = createBoard({
			cardsByColumn: {
				backlog: [createCard("b"), createCard("c")],
				in_progress: [createCard("queued")],
			},
		});
		const { deps, startedTasks } = createTestDeps({
			board,
			workerLimit: 1,
			sessions: [waitingSession("queued")],
		});
		const response = await dispatchReadyTasks(deps);
		expect(response.dispatchedTaskId).toBeNull();
		expect(response.skippedReason).toBe("worker_busy");
		expect(startedTasks).toHaveLength(0);
		// Diagnostics report the same worker set the pass used.
		expect((await getTaskDispatchStatus(deps)).activeWorkerTaskIds).toEqual(["queued"]);
	});

	it("holds a worker slot for a card the human paused", async () => {
		// One model slot, and `paused` is a live Pi whose turn was interrupted with
		// Escape. Resume goes through the model-capacity gate rather than this pass,
		// so a released slot let a second backlog card start next to the still-live
		// CLI, and the board ended up with more agents than `workerLimit`.
		const board = createBoard({
			cardsByColumn: {
				backlog: [createCard("b"), createCard("c")],
				in_progress: [createCard("paused")],
			},
		});
		const { deps, startedTasks } = createTestDeps({
			board,
			workerLimit: 1,
			sessions: [pausedSession("paused")],
		});
		const response = await dispatchReadyTasks(deps);
		expect(response.dispatchedTaskId).toBeNull();
		expect(response.skippedReason).toBe("worker_busy");
		expect(startedTasks).toHaveLength(0);
		expect((await getTaskDispatchStatus(deps)).activeWorkerTaskIds).toEqual(["paused"]);
	});

	it("starts the next card once a queued card's wait ends", async () => {
		// Stop (or a spawn that never ran) settles the wait, which frees the slot
		// for the next ready card instead of stranding the queue.
		const board = createBoard({
			cardsByColumn: {
				backlog: [createCard("b")],
				in_progress: [createCard("queued")],
			},
		});
		const { deps, startedTasks } = createTestDeps({
			board,
			workerLimit: 1,
			sessions: [{ ...waitingSession("queued"), waitingForCapacity: false }],
		});
		const response = await dispatchReadyTasks(deps);
		expect(response.dispatchedTaskId).toBe("b");
		expect(startedTasks.map((entry) => entry.taskId)).toEqual(["b"]);
	});

	it("reports no_ready_tasks when the backlog has nothing ready", async () => {
		const { deps } = createTestDeps({ board: createBoard() });
		const response = await dispatchReadyTasks(deps);
		expect(response.dispatchedTaskId).toBeNull();
		expect(response.skippedReason).toBe("no_ready_tasks");
	});

	it("honors the worker limit by dispatching backlog order", async () => {
		const { deps, startedTasks } = createTestDeps({
			board: createBoard({
				cardsByColumn: { backlog: [createCard("first"), createCard("second")] },
			}),
			workerLimit: 1,
		});
		const response = await dispatchReadyTasks(deps);
		expect(response.dispatchedTaskId).toBe("first");
		expect(startedTasks.map((entry) => entry.taskId)).toEqual(["first"]);
		// The still-ready task is surfaced for the next pass.
		expect(response.readyTasks.map((view) => view.taskId)).toEqual(["second"]);
	});

	it("returns the card to backlog and records the failure when the session start fails", async () => {
		const { deps, getBoard, getStateUpdateCount } = createTestDeps({
			board: linearBoard(),
			receipts: deliveredReceipts(),
			startSessionError: "agent binary not found",
		});
		const response = await dispatchReadyTasks(deps);
		expect(response.dispatchedTaskId).toBeNull();
		expect(response.blockedTasks.map((view) => view.taskId)).toEqual(["b"]);
		expect(response.blockedTasks[0]?.blockedReason).toContain("agent binary not found");
		expect(
			getBoard()
				.columns.find((column) => column.id === "backlog")
				?.cards.map((card) => card.id),
		).toEqual(["b"]);
		// The board moved twice, so the browser must hear about it.
		expect(getStateUpdateCount()).toBeGreaterThan(0);
		const record = await readTaskDispatchRecord("b");
		expect(record?.status).toBe("failed");
		expect(record?.attempt).toBe(1);
	});

	it("starts the card's own agent and plan flag, not the workspace default", async () => {
		// AA-UNSUPPORTED: the queue used to forward only the prompt and `mode: "act"`,
		// so it validated one launch and performed another. A claude card asking for
		// plan mode under a Pi default passed the guard and launched Pi in Act mode —
		// the silent plan-to-act downgrade this change exists to prevent — while a pi
		// card under a claude default was blocked over a setting the real launch
		// would have honored. Both guards now see the same configuration.
		const board = createBoard({
			cardsByColumn: {
				backlog: [createCard("b", { agentId: "claude" as RuntimeAgentId, startInPlanMode: true })],
				done: [createCard("a")],
			},
			dependencies: [createDependency("dep-b-a", "b", "a")],
		});
		const { deps, startedTasks } = createTestDeps({
			board,
			receipts: deliveredReceipts(),
			// The project default cannot do what the card asked for.
			selectedAgentId: "pi" as RuntimeAgentId,
		});

		const response = await dispatchReadyTasks(deps);

		expect(response.dispatchedTaskId).toBe("b");
		expect(startedTasks).toHaveLength(1);
		expect(startedTasks[0]?.agentId).toBe("claude");
		expect(startedTasks[0]?.startInPlanMode).toBe(true);
	});

	it("refuses an unsupportable card before any dispatch side effect", async () => {
		// AA-UNSUPPORTED: the queue used to refresh the base ref, prepare the
		// worktree and move the card to In Progress, and only then fail the launch
		// when the agent refused the request — the half-started card the ticket is
		// about. The capability check now runs first, so there is nothing to undo.
		const prepareWorktree = vi.fn(async () => ({
			ok: true,
			worktreePath: "/wt/b",
			baseSha: "b".repeat(40),
			error: null,
		}));
		const board = createBoard({
			cardsByColumn: {
				backlog: [createCard("b", { agentId: "pi", startInPlanMode: true })],
				done: [createCard("a")],
			},
			dependencies: [createDependency("dep-b-a", "b", "a")],
		});
		const { deps, startedTasks, getBoard } = createTestDeps({
			board,
			receipts: deliveredReceipts(),
			prepareWorktree,
		});

		const response = await dispatchReadyTasks(deps);

		expect(response.dispatchedTaskId).toBeNull();
		expect(prepareWorktree).not.toHaveBeenCalled();
		expect(startedTasks).toHaveLength(0);
		expect(
			getBoard()
				.columns.find((column) => column.id === "backlog")
				?.cards.map((card) => card.id),
		).toEqual(["b"]);
		// The reason is durable, so the browser can show it next to the card.
		const record = await readTaskDispatchRecord("b");
		expect(record?.status).toBe("blocked");
		expect(record?.error).toContain("plan mode");
		// Nothing was attempted, so the card has not spent a retry.
		expect(record?.attempt).toBe(0);
		expect(response.blockedTasks[0]?.blockedReason).toContain("plan mode");
	});

	it("starts a new attempt cycle after an earlier successful dispatch", async () => {
		// The task was dispatched before (attempt 2 of its first cycle), then
		// returned to the backlog; one failure now must not exhaust it.
		await writeTaskDispatchRecord(dispatchRecordFor("b", { attempt: TASK_DISPATCH_RETRY_CAP - 1 }));
		const { deps } = createTestDeps({
			board: linearBoard(),
			receipts: deliveredReceipts(),
			startSessionError: "agent binary not found",
		});
		await dispatchReadyTasks(deps);
		const record = await readTaskDispatchRecord("b");
		expect(record?.status).toBe("failed");
		expect(record?.attempt).toBe(1);
	});

	it("takes a task over from the queue when it is started manually", async () => {
		const { deps, startedTasks } = createTestDeps({
			board: linearBoard(),
			receipts: deliveredReceipts(),
			startSessionError: "agent binary not found",
		});
		for (let attempt = 0; attempt < TASK_DISPATCH_RETRY_CAP; attempt += 1) {
			await dispatchReadyTasks(deps);
		}
		expect((await readTaskDispatchRecord("b"))?.status).toBe("exhausted");
		await releaseTaskFromDispatchQueue("b");
		expect(await readTaskDispatchRecord("b")).toBeNull();
		// Released: the queue may try again from a fresh cycle.
		await dispatchReadyTasks(deps);
		expect(startedTasks).toHaveLength(TASK_DISPATCH_RETRY_CAP + 1);
	});

	it("keeps a manually deferred backlog task paused through dispatch and reconciliation until manual start", async () => {
		const { deps, startedTasks } = createTestDeps({ board: linearBoard(), receipts: deliveredReceipts() });
		await writeTaskDispatchRecord(
			dispatchRecordFor("b", { status: "blocked", manuallyDeferred: true, error: "Start manually when ready." }),
		);
		expect((await dispatchReadyTasks(deps)).dispatchedTaskId).toBeNull();
		await reconcileTaskDispatch(deps);
		expect(startedTasks).toHaveLength(0);
		const status = await getTaskDispatchStatus(deps);
		expect(status.readyTasks.some((task) => task.taskId === "b")).toBe(false);
		expect(status.blockedTasks.find((task) => task.taskId === "b")?.blockedReason).toBe("Start manually when ready.");
		await releaseTaskFromDispatchQueue("b");
		expect(await readTaskDispatchRecord("b")).toBeNull();
		expect((await dispatchReadyTasks(deps)).dispatchedTaskId).toBe("b");
	});

	it("keeps an in-flight queue record when the queue itself starts the task", async () => {
		await writeTaskDispatchRecord(dispatchRecordFor("b"));
		await releaseTaskFromDispatchQueue("b");
		expect((await readTaskDispatchRecord("b"))?.status).toBe("dispatched");
	});

	it("retries failed launches up to the cap, then blocks as exhausted", async () => {
		const { deps, startedTasks, getBoard } = createTestDeps({
			board: linearBoard(),
			receipts: deliveredReceipts(),
			startSessionError: "agent binary not found",
		});
		for (let attempt = 0; attempt < TASK_DISPATCH_RETRY_CAP; attempt += 1) {
			await dispatchReadyTasks(deps);
		}
		expect(startedTasks).toHaveLength(TASK_DISPATCH_RETRY_CAP);
		const record = await readTaskDispatchRecord("b");
		expect(record?.status).toBe("exhausted");
		// The next pass must not dispatch again.
		const response = await dispatchReadyTasks(deps);
		expect(response.dispatchedTaskId).toBeNull();
		expect(startedTasks).toHaveLength(TASK_DISPATCH_RETRY_CAP);
		expect(response.blockedTasks[0]?.blockedReason).toContain("exhausted");
		expect(
			getBoard()
				.columns.find((column) => column.id === "backlog")
				?.cards.map((card) => card.id),
		).toEqual(["b"]);
	});

	it("blocks the task when worktree baseline verification fails (stale base)", async () => {
		const { deps, startedTasks, getBoard } = createTestDeps({
			board: linearBoard(),
			receipts: deliveredReceipts(),
			prepareWorktree: async () => ({
				ok: false,
				worktreePath: "/wt/b",
				baseSha: "b".repeat(40),
				error: "Worktree does not contain delivered prerequisite work: aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
			}),
		});
		const response = await dispatchReadyTasks(deps);
		expect(response.dispatchedTaskId).toBeNull();
		expect(startedTasks).toHaveLength(0);
		expect(response.blockedTasks[0]?.blockedReason).toContain("does not contain delivered prerequisite work");
		expect(
			getBoard()
				.columns.find((column) => column.id === "backlog")
				?.cards.map((card) => card.id),
		).toEqual(["b"]);
		const record = await readTaskDispatchRecord("b");
		expect(record?.status).toBe("blocked");
		// Nothing was launched, so no attempt was spent.
		expect(record?.attempt).toBe(0);
	});
});

function dispatchRecordFor(
	taskId: string,
	overrides: Partial<RuntimeTaskDispatchRecord> = {},
): RuntimeTaskDispatchRecord {
	return {
		taskId,
		workspaceId: WORKSPACE_ID,
		baseRef: "main",
		baseSha: "b".repeat(40),
		attempt: 1,
		status: "dispatched",
		error: null,
		prerequisites: [],
		prompt: `Recorded prompt for ${taskId}`,
		agentId: "cline",
		dispatchedAt: 1,
		updatedAt: 1,
		...overrides,
	};
}

describe("reconcileTaskDispatch", () => {
	const inProgressBoard = () =>
		createBoard({
			cardsByColumn: { in_progress: [createCard("b")] },
		});

	it("is a no-op when the policy is disabled", async () => {
		await writeTaskDispatchRecord(dispatchRecordFor("b"));
		const { deps, startedTasks } = createTestDeps({ board: inProgressBoard(), enabled: false });
		const response = await reconcileTaskDispatch(deps);
		expect(response).toEqual({ relaunchedTaskIds: [], skippedTaskIds: [] });
		expect(startedTasks).toHaveLength(0);
	});

	it("relaunches a dispatched task whose session was lost, reusing the recorded prompt", async () => {
		await writeTaskDispatchRecord(dispatchRecordFor("b"));
		const { deps, startedTasks } = createTestDeps({ board: inProgressBoard() });
		const response = await reconcileTaskDispatch(deps);
		expect(response.relaunchedTaskIds).toEqual(["b"]);
		expect(response.skippedTaskIds).toEqual([]);
		expect(startedTasks).toHaveLength(1);
		expect(startedTasks[0]?.taskId).toBe("b");
		// Reuses the recorded prompt instead of rebuilding it.
		expect(startedTasks[0]?.prompt).toBe("Recorded prompt for b");
		const record = await readTaskDispatchRecord("b");
		expect(record?.status).toBe("dispatched");
		expect(record?.attempt).toBe(2);
	});

	it("does not replay a Vibe prompt during restart reconciliation", async () => {
		await writeTaskDispatchRecord(dispatchRecordFor("b", { agentId: "vibe" }));
		const { deps, startedTasks } = createTestDeps({
			board: inProgressBoard(),
			sessions: [hydratedSession("b", "idle")],
		});
		const response = await reconcileTaskDispatch(deps);

		expect(response).toEqual({ relaunchedTaskIds: [], skippedTaskIds: ["b"] });
		expect(startedTasks).toHaveLength(0);
		const record = await readTaskDispatchRecord("b");
		expect(record?.status).toBe("blocked");
		expect(record?.error).toContain("no verified end-of-turn signal");
	});

	it("rebuilds the prompt when the recorded one is empty", async () => {
		await writeTaskDispatchRecord(dispatchRecordFor("b", { prompt: "" }));
		const { deps, startedTasks } = createTestDeps({ board: inProgressBoard() });
		const response = await reconcileTaskDispatch(deps);
		expect(response.relaunchedTaskIds).toEqual(["b"]);
		expect(startedTasks[0]?.prompt).toContain("Fresh Kanban task session");
	});

	it("relaunches a task whose only session summary was hydrated from disk", async () => {
		// After a restart, the terminal manager hydrates persisted summaries:
		// "interrupted" after a clean shutdown, a stale "running" after a crash.
		for (const state of ["interrupted", "running"] as const) {
			await writeTaskDispatchRecord(dispatchRecordFor("b"));
			const { deps, startedTasks } = createTestDeps({
				board: inProgressBoard(),
				sessions: [hydratedSession("b", state)],
			});
			const response = await reconcileTaskDispatch(deps);
			expect(response.relaunchedTaskIds).toEqual(["b"]);
			expect(startedTasks).toHaveLength(1);
		}
	});

	it("leaves a task whose session finished and awaits review alone", async () => {
		await writeTaskDispatchRecord(dispatchRecordFor("b"));
		const { deps, startedTasks } = createTestDeps({
			board: inProgressBoard(),
			sessions: [hydratedSession("b", "awaiting_review")],
		});
		const response = await reconcileTaskDispatch(deps);
		expect(response.relaunchedTaskIds).toEqual([]);
		expect(startedTasks).toHaveLength(0);
	});

	it("leaves tasks whose record is not queue-owned in flight alone", async () => {
		for (const status of ["failed", "blocked", "exhausted"] as const) {
			await writeTaskDispatchRecord(dispatchRecordFor("b", { status }));
			const { deps, startedTasks } = createTestDeps({ board: inProgressBoard() });
			const response = await reconcileTaskDispatch(deps);
			expect(response).toEqual({ relaunchedTaskIds: [], skippedTaskIds: [] });
			expect(startedTasks).toHaveLength(0);
		}
	});

	it("leaves tasks with a live session alone", async () => {
		await writeTaskDispatchRecord(dispatchRecordFor("b"));
		const { deps, startedTasks } = createTestDeps({
			board: inProgressBoard(),
			sessions: [liveSession("b")],
		});
		const response = await reconcileTaskDispatch(deps);
		expect(response.relaunchedTaskIds).toEqual([]);
		expect(startedTasks).toHaveLength(0);
	});

	it("leaves tasks with a delivery receipt alone", async () => {
		await writeTaskDispatchRecord(dispatchRecordFor("b"));
		const { deps, startedTasks } = createTestDeps({
			board: inProgressBoard(),
			receipts: new Map([["b", createReceipt("b", "delivered")]]),
		});
		const response = await reconcileTaskDispatch(deps);
		expect(response.relaunchedTaskIds).toEqual([]);
		expect(startedTasks).toHaveLength(0);
	});

	it("leaves manually started tasks (no record) alone", async () => {
		const { deps, startedTasks } = createTestDeps({ board: inProgressBoard() });
		const response = await reconcileTaskDispatch(deps);
		expect(response.relaunchedTaskIds).toEqual([]);
		expect(startedTasks).toHaveLength(0);
	});

	it("blocks a task as exhausted and returns it to the backlog when the cap is hit", async () => {
		await writeTaskDispatchRecord(dispatchRecordFor("b", { attempt: TASK_DISPATCH_RETRY_CAP }));
		const { deps, startedTasks, getBoard } = createTestDeps({
			board: inProgressBoard(),
			startSessionError: "still failing",
		});
		const response = await reconcileTaskDispatch(deps);
		// attempt would become CAP + 1, so the task is finalized as exhausted.
		expect(response.relaunchedTaskIds).toEqual([]);
		expect(response.skippedTaskIds).toEqual(["b"]);
		expect(startedTasks).toHaveLength(0);
		const record = await readTaskDispatchRecord("b");
		expect(record?.status).toBe("exhausted");
		expect(
			getBoard()
				.columns.find((column) => column.id === "backlog")
				?.cards.map((card) => card.id),
		).toEqual(["b"]);
	});
});

describe("getTaskDispatchStatus", () => {
	it("reports policy, active worker, ready/blocked views, and records", async () => {
		const board = createBoard({
			cardsByColumn: {
				backlog: [createCard("b"), createCard("c")],
				in_progress: [createCard("w")],
				done: [createCard("a")],
			},
			dependencies: [createDependency("dep-b-a", "b", "a"), createDependency("dep-c-w", "c", "w")],
		});
		await writeTaskDispatchRecord(dispatchRecordFor("w"));
		const { deps } = createTestDeps({
			board,
			receipts: new Map([["a", createReceipt("a", "delivered")]]),
			sessions: [liveSession("w")],
		});
		const status = await getTaskDispatchStatus(deps);
		expect(status.enabled).toBe(true);
		expect(status.workerLimit).toBe(1);
		expect(status.activeWorkerTaskId).toBe("w");
		expect(status.readyTasks.map((view) => view.taskId)).toEqual(["b"]);
		expect(status.blockedTasks.map((view) => view.taskId)).toEqual(["c"]);
		expect(status.blockedTasks[0]?.blockedReason).toContain("not done");
		expect(status.records.map((record) => record.taskId)).toEqual(["w"]);
	});
});

describe("MERGE-1: merge-completion successor handoff", () => {
	// A parent completed by PR merge (done, no delivery receipt, confirmed
	// merge binding) plus a receipt-delivered parent and one unrelated card.
	const mergedParentBoard = () =>
		createBoard({
			cardsByColumn: {
				backlog: [createCard("child"), createCard("unrelated")],
				done: [createCard("parent"), createCard("delivered-parent")],
			},
			dependencies: [
				createDependency("dep-child-parent", "child", "parent"),
				createDependency("dep-unrelated-dp", "unrelated", "delivered-parent"),
			],
		});
	const mergedCompletions = () =>
		new Map<string, GitHubPrMergeCompletion | null>([["parent", createMergeCompletion("parent")]]);

	it("treats a done prerequisite with a completed merge binding as satisfied", () => {
		const result = resolveReadyTasks(readinessInputFor(mergedParentBoard(), new Map(), mergedCompletions()));
		const child = findEntry(result, "child");
		expect(child.ready).toBe(true);
		expect(child.prerequisites).toEqual([
			{
				taskId: "parent",
				integratedSha: null,
				taskCommitSha: null,
				deliveryStatus: null,
				mergeCommitSha: "m-parent",
			},
		]);
	});

	it("does not satisfy a prerequisite whose merge is still pending", () => {
		const result = resolveReadyTasks(
			readinessInputFor(
				mergedParentBoard(),
				new Map(),
				new Map<string, GitHubPrMergeCompletion | null>([["parent", createMergeCompletion("parent", "pending")]]),
			),
		);
		const child = findEntry(result, "child");
		expect(child.ready).toBe(false);
		expect((child as { code: string }).code).toBe("prerequisite_delivery_missing");
	});

	it("dispatches the merge-released child even when the dispatch policy is disabled", async () => {
		const { deps, startedTasks, getBoard } = createTestDeps({
			board: mergedParentBoard(),
			mergeCompletions: mergedCompletions(),
			enabled: false,
			deliveryEnabled: false,
		});
		const response = await dispatchReadyTasks(deps, { trigger: "merged_pr", candidateTaskIds: ["child"] });
		expect(response.dispatchedTaskId).toBe("child");
		expect(startedTasks).toHaveLength(1);
		expect(startedTasks[0]?.taskId).toBe("child");
		// The landed merge commit (not the PR head) is handed off in the prompt,
		// and the merge-only prerequisite renders without a delivery-status
		// placeholder.
		expect(startedTasks[0]?.prompt).toContain("completed without a delivery record; its PR merged at m-parent");
		// Unrelated backlog cards stay put.
		expect(
			getBoard()
				.columns.find((column) => column.id === "backlog")
				?.cards.map((card) => card.id),
		).toEqual(["unrelated"]);
	});

	it("never dispatches receipt-completed backlog cards on the merged_pr trigger", async () => {
		const { deps, startedTasks, getBoard } = createTestDeps({
			board: mergedParentBoard(),
			receipts: new Map<string, RuntimeGitDeliveryReceipt | null>([
				["delivered-parent", createReceipt("delivered-parent", "delivered")],
			]),
			mergeCompletions: mergedCompletions(),
			enabled: false,
		});
		// Both children are ready (one via merge, one via receipt); only the
		// merge-released one may be launched by this trigger.
		const response = await dispatchReadyTasks(deps, { trigger: "merged_pr" });
		expect(response.dispatchedTaskId).toBe("child");
		expect(startedTasks.map((task) => task.taskId)).toEqual(["child"]);
		expect(
			getBoard()
				.columns.find((column) => column.id === "backlog")
				?.cards.map((card) => card.id),
		).toEqual(["unrelated"]);
	});

	it("limits merged_pr candidates to the provided task ids", async () => {
		const { deps, startedTasks } = createTestDeps({
			board: mergedParentBoard(),
			mergeCompletions: mergedCompletions(),
			enabled: false,
		});
		const response = await dispatchReadyTasks(deps, { trigger: "merged_pr", candidateTaskIds: ["unrelated"] });
		expect(response.dispatchedTaskId).toBeNull();
		expect(response.skippedReason).toBe("no_ready_tasks");
		expect(startedTasks).toHaveLength(0);
	});

	it("also dispatches merge-released children through the default pass when enabled", async () => {
		const { deps, startedTasks } = createTestDeps({
			board: mergedParentBoard(),
			mergeCompletions: mergedCompletions(),
			enabled: true,
			deliveryEnabled: false,
		});
		const response = await dispatchReadyTasks(deps);
		// workerLimit 1: the first ready backlog card (board order) dispatches.
		expect(response.dispatchedTaskId).toBe("child");
		expect(startedTasks.map((task) => task.taskId)).toEqual(["child"]);
	});

	it("is not capped by the worker limit on the merged_pr trigger when the dispatch policy is disabled", async () => {
		// Regression: with the queue off, nothing re-runs the handoff when a
		// slot frees, so a cap here dropped the released child for good
		// whenever any other card held a session (awaiting review counts).
		const board = mergedParentBoard();
		board.columns.find((column) => column.id === "in_progress")?.cards.push(createCard("busy"));
		board.columns.find((column) => column.id === "review")?.cards.push(createCard("waiting-review"));
		const { deps, startedTasks, getBoard } = createTestDeps({
			board,
			mergeCompletions: mergedCompletions(),
			enabled: false,
			sessions: [liveSession("busy"), liveSession("waiting-review", "awaiting_review")],
		});
		const response = await dispatchReadyTasks(deps, { trigger: "merged_pr", candidateTaskIds: ["child"] });
		expect(response.dispatchedTaskId).toBe("child");
		expect(response.skippedReason).toBeNull();
		expect(startedTasks.map((task) => task.taskId)).toEqual(["child"]);
		expect(
			getBoard()
				.columns.find((column) => column.id === "in_progress")
				?.cards.map((card) => card.id),
		).toContain("child");
	});

	it("dispatches every released child of the merged parent when the dispatch policy is disabled", async () => {
		const board = createBoard({
			cardsByColumn: {
				backlog: [createCard("child-1"), createCard("child-2")],
				done: [createCard("parent")],
			},
			dependencies: [
				createDependency("dep-child-1-parent", "child-1", "parent"),
				createDependency("dep-child-2-parent", "child-2", "parent"),
			],
		});
		const { deps, startedTasks } = createTestDeps({
			board,
			mergeCompletions: mergedCompletions(),
			enabled: false,
		});
		const response = await dispatchReadyTasks(deps, {
			trigger: "merged_pr",
			candidateTaskIds: ["child-1", "child-2"],
		});
		expect(response.dispatchedTaskId).toBe("child-1");
		expect(startedTasks.map((task) => task.taskId)).toEqual(["child-1", "child-2"]);
	});

	it("keeps the configured worker slot limit on the merged_pr trigger when the dispatch policy is enabled", async () => {
		// An enabled queue re-runs a pass when the slot frees, and its default
		// pass accepts merge-completed prerequisites, so the child waits.
		const board = mergedParentBoard();
		board.columns.find((column) => column.id === "in_progress")?.cards.push(createCard("busy"));
		const sessions = [liveSession("busy")];
		const { deps, startedTasks } = createTestDeps({
			board,
			mergeCompletions: mergedCompletions(),
			enabled: true,
			sessions,
		});
		const response = await dispatchReadyTasks(deps, { trigger: "merged_pr", candidateTaskIds: ["child"] });
		expect(response.dispatchedTaskId).toBeNull();
		expect(response.skippedReason).toBe("worker_busy");
		expect(startedTasks).toHaveLength(0);

		sessions.length = 0;
		const afterRelease = await dispatchReadyTasks(deps);
		expect(afterRelease.dispatchedTaskId).toBe("child");
		expect(startedTasks.map((task) => task.taskId)).toEqual(["child"]);
	});

	it("never dispatches a ready card outside the candidate list (late-linked card)", async () => {
		// "late" was linked to an already-merged parent after the fact: it is
		// ready, but it was not released by the just-completed parent, so the
		// live handoff (candidates = that parent's readyTaskIds) must skip it
		// and leave it for a manual start.
		const board = createBoard({
			cardsByColumn: {
				backlog: [createCard("child"), createCard("late")],
				done: [createCard("parent"), createCard("old-parent")],
			},
			dependencies: [
				createDependency("dep-child-parent", "child", "parent"),
				createDependency("dep-late-old", "late", "old-parent"),
			],
		});
		const completions = new Map<string, GitHubPrMergeCompletion | null>([
			["parent", createMergeCompletion("parent")],
			["old-parent", createMergeCompletion("old-parent")],
		]);
		const { deps, startedTasks, getBoard } = createTestDeps({
			board,
			mergeCompletions: completions,
			enabled: false,
		});
		const response = await dispatchReadyTasks(deps, { trigger: "merged_pr", candidateTaskIds: ["child"] });
		expect(response.dispatchedTaskId).toBe("child");
		expect(startedTasks.map((task) => task.taskId)).toEqual(["child"]);
		expect(
			getBoard()
				.columns.find((column) => column.id === "backlog")
				?.cards.map((card) => card.id),
		).toEqual(["late"]);
	});

	it("keeps a manually parked released child parked on the merged_pr trigger", async () => {
		const { deps, startedTasks, getBoard } = createTestDeps({
			board: mergedParentBoard(),
			mergeCompletions: mergedCompletions(),
			enabled: false,
		});
		// The explicit "return unstarted queued task to Backlog" action parks
		// the released child; no dispatch pass may relaunch it.
		await writeTaskDispatchRecord({
			...dispatchRecordFor("child"),
			manuallyDeferred: true,
			error: "parked by the user",
		});
		const response = await dispatchReadyTasks(deps, { trigger: "merged_pr", candidateTaskIds: ["child"] });
		expect(response.dispatchedTaskId).toBeNull();
		expect(response.skippedReason).toBe("no_ready_tasks");
		expect(startedTasks).toHaveLength(0);
		expect(
			getBoard()
				.columns.find((column) => column.id === "backlog")
				?.cards.map((card) => card.id),
		).toContain("child");
	});

	it("parses pre-MERGE-1 records: a prerequisite entry without mergeCommitSha stays readable", async () => {
		// Upgraded on-disk records predate the mergeCommitSha field; the schema
		// default must keep them readable, or in-flight, exhausted, and
		// manuallyDeferred state is silently lost on upgrade.
		const legacy = {
			...dispatchRecordFor("b"),
			manuallyDeferred: true,
			status: "exhausted",
			prerequisites: [
				{
					taskId: "a",
					integratedSha: "a-integrated",
					taskCommitSha: "a-commit",
					deliveryStatus: "delivered",
				},
			],
		};
		const dispatchDir = join(getTaskDispatchDir("b"), "dispatch.json");
		await mkdir(dirname(dispatchDir), { recursive: true });
		await writeFile(dispatchDir, JSON.stringify(legacy), "utf8");
		const record = await readTaskDispatchRecord("b");
		expect(record?.status).toBe("exhausted");
		expect(record?.manuallyDeferred).toBe(true);
		expect(record?.prerequisites[0]?.mergeCommitSha).toBeNull();
	});
});

describe("shouldRunMergedPrStartupRecovery", () => {
	it("skips workspaces without a task dispatch policy or with it disabled", () => {
		expect(shouldRunMergedPrStartupRecovery(null)).toBe(false);
		expect(shouldRunMergedPrStartupRecovery({} as unknown as RuntimeConfigState)).toBe(false);
		expect(
			shouldRunMergedPrStartupRecovery({
				taskDispatchPolicy: { enabled: false, workerLimit: 1 },
			} as unknown as RuntimeConfigState),
		).toBe(false);
	});

	it("runs only for policy-enabled workspaces", () => {
		expect(
			shouldRunMergedPrStartupRecovery({
				taskDispatchPolicy: { enabled: true, workerLimit: 2 },
			} as unknown as RuntimeConfigState),
		).toBe(true);
	});
});
