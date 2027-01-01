import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { TaskGitAction } from "@/git-actions/build-task-git-action-prompt";
import { useReviewAutoActions } from "@/hooks/use-review-auto-actions";
import type { RuntimeTaskPullRequest, RuntimeTaskSessionSummary } from "@/runtime/types";
import {
	replaceWorkspaceMetadata,
	resetWorkspaceMetadataStore,
	setTaskWorkspaceSnapshot,
} from "@/stores/workspace-metadata-store";
import type { BoardColumnId, BoardData, ReviewTaskWorkspaceSnapshot } from "@/types";

function createBoard(autoReviewEnabled: boolean): BoardData {
	return {
		columns: [
			{ id: "backlog", title: "Backlog", cards: [] },
			{ id: "in_progress", title: "In Progress", cards: [] },
			{
				id: "review",
				title: "Review",
				cards: [
					{
						id: "task-1",
						title: "Test task",
						prompt: "Test task",
						startInPlanMode: false,
						autoReviewEnabled,
						autoReviewMode: "commit",
						baseRef: "main",
						createdAt: 1,
						updatedAt: 1,
					},
				],
			},
			{ id: "trash", title: "Done", cards: [] },
		],
		dependencies: [],
	};
}

const workspaceSnapshots: Record<string, ReviewTaskWorkspaceSnapshot> = {
	"task-1": {
		taskId: "task-1",
		path: "/tmp/task-1",
		branch: "task-1",
		isDetached: false,
		headCommit: "abc123",
		changedFiles: 3,
		additions: 10,
		deletions: 2,
	},
};

function linkedPr(overrides?: Partial<RuntimeTaskPullRequest>): RuntimeTaskPullRequest {
	return {
		provider: "github",
		host: "github.com",
		repository: "owner/repo",
		number: 12,
		url: "https://github.com/owner/repo/pull/12",
		source: "manual",
		createdAt: 1,
		...overrides,
	};
}

function createBoardWithPrMode(pullRequests?: RuntimeTaskPullRequest[]): BoardData {
	const board = createBoard(true);
	const reviewColumn = board.columns.find((column) => column.id === "review");
	const task = reviewColumn?.cards[0];
	if (!reviewColumn || !task) {
		throw new Error("Missing test card or column");
	}
	task.autoReviewMode = "pr";
	task.pullRequests = pullRequests;
	return board;
}

function createTaskSessionSummary(
	taskId: string,
	state: RuntimeTaskSessionSummary["state"],
): RuntimeTaskSessionSummary {
	return {
		taskId,
		state,
		mode: "act",
		agentId: null,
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

function HookHarness({
	board,
	runAutoReviewGitAction,
	requestCompleteTask,
	completeOnGitActionSuccess,
	taskSessions,
}: {
	board: BoardData;
	runAutoReviewGitAction: (taskId: string, action: TaskGitAction) => Promise<boolean>;
	requestCompleteTask: (taskId: string, fromColumnId: BoardColumnId) => Promise<void>;
	completeOnGitActionSuccess?: boolean;
	taskSessions?: Record<string, RuntimeTaskSessionSummary>;
}): null {
	setTaskWorkspaceSnapshot(workspaceSnapshots["task-1"] ?? null);
	useReviewAutoActions({
		board,
		taskGitActionLoadingByTaskId: {},
		runAutoReviewGitAction,
		requestCompleteTask,
		completeOnGitActionSuccess,
		taskSessions,
	});
	return null;
}

describe("useReviewAutoActions", () => {
	let container: HTMLDivElement;
	let root: Root;
	let previousActEnvironment: boolean | undefined;

	beforeEach(() => {
		vi.useFakeTimers();
		window.localStorage.clear();
		previousActEnvironment = (globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean })
			.IS_REACT_ACT_ENVIRONMENT;
		(globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
		container = document.createElement("div");
		document.body.appendChild(container);
		root = createRoot(container);
	});

	afterEach(() => {
		act(() => {
			root.unmount();
		});
		resetWorkspaceMetadataStore();
		container.remove();
		if (previousActEnvironment === undefined) {
			delete (globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT;
		} else {
			(globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT =
				previousActEnvironment;
		}
		window.localStorage.clear();
		vi.useRealTimers();
	});

	it("cancels a scheduled auto review action when autoReviewEnabled is turned off", async () => {
		const runAutoReviewGitAction = vi.fn(async () => true);
		const requestCompleteTask = vi.fn(async () => {});

		await act(async () => {
			root.render(
				<HookHarness
					board={createBoard(true)}
					runAutoReviewGitAction={runAutoReviewGitAction}
					requestCompleteTask={requestCompleteTask}
				/>,
			);
		});

		await act(async () => {
			root.render(
				<HookHarness
					board={createBoard(false)}
					runAutoReviewGitAction={runAutoReviewGitAction}
					requestCompleteTask={requestCompleteTask}
				/>,
			);
		});

		await act(async () => {
			vi.advanceTimersByTime(1000);
		});

		expect(runAutoReviewGitAction).not.toHaveBeenCalled();
		expect(requestCompleteTask).not.toHaveBeenCalled();
	});

	it("does not resend an accepted prompt after the hook remounts with a dirty worktree", async () => {
		const runAutoReviewGitAction = vi.fn(async () => true);
		const requestCompleteTask = vi.fn(async () => {});

		await act(async () => {
			root.render(
				<HookHarness
					board={createBoard(true)}
					runAutoReviewGitAction={runAutoReviewGitAction}
					requestCompleteTask={requestCompleteTask}
				/>,
			);
		});
		await act(async () => {
			vi.advanceTimersByTime(1000);
		});
		expect(runAutoReviewGitAction).toHaveBeenCalledTimes(1);

		await act(async () => {
			root.render(null);
		});
		await act(async () => {
			root.render(
				<HookHarness
					board={createBoard(true)}
					runAutoReviewGitAction={runAutoReviewGitAction}
					requestCompleteTask={requestCompleteTask}
				/>,
			);
		});
		await act(async () => {
			vi.advanceTimersByTime(1000);
		});
		expect(runAutoReviewGitAction).toHaveBeenCalledTimes(1);
	});

	it("does not resend Auto-PR after the accepted instruction moves through In Progress", async () => {
		const runAutoReviewGitAction = vi.fn(async () => true);
		const requestCompleteTask = vi.fn(async () => {});
		const reviewBoard = createBoard(true);
		const reviewColumn = reviewBoard.columns.find((column) => column.id === "review");
		const inProgressColumn = reviewBoard.columns.find((column) => column.id === "in_progress");
		const task = reviewColumn?.cards[0];
		if (!reviewColumn || !inProgressColumn || !task) {
			throw new Error("Missing test card or column");
		}
		task.autoReviewMode = "pr";

		await act(async () => {
			root.render(
				<HookHarness
					board={reviewBoard}
					runAutoReviewGitAction={runAutoReviewGitAction}
					requestCompleteTask={requestCompleteTask}
				/>,
			);
		});
		await act(async () => {
			vi.advanceTimersByTime(1000);
		});
		expect(runAutoReviewGitAction).toHaveBeenCalledTimes(1);

		const runningBoard = createBoard(true);
		const runningReview = runningBoard.columns.find((column) => column.id === "review");
		const runningColumn = runningBoard.columns.find((column) => column.id === "in_progress");
		const runningTask = runningReview?.cards.shift();
		if (!runningColumn || !runningTask) {
			throw new Error("Missing test card or column");
		}
		runningTask.autoReviewMode = "pr";
		runningColumn.cards.push(runningTask);
		await act(async () => {
			root.render(
				<HookHarness
					board={runningBoard}
					runAutoReviewGitAction={runAutoReviewGitAction}
					requestCompleteTask={requestCompleteTask}
				/>,
			);
		});
		await act(async () => {
			root.render(null);
		});
		await act(async () => {
			root.render(
				<HookHarness
					board={reviewBoard}
					runAutoReviewGitAction={runAutoReviewGitAction}
					requestCompleteTask={requestCompleteTask}
				/>,
			);
		});
		await act(async () => {
			vi.advanceTimersByTime(1000);
		});
		expect(runAutoReviewGitAction).toHaveBeenCalledTimes(1);
	});

	it("does not re-arm a sent prompt after a transient clean snapshot", async () => {
		const snapshot = workspaceSnapshots["task-1"];
		if (!snapshot) {
			throw new Error("Missing task workspace snapshot");
		}
		const runAutoReviewGitAction = vi.fn(async () => true);
		const requestCompleteTask = vi.fn(async () => {});
		await act(async () => {
			root.render(
				<HookHarness
					board={createBoard(true)}
					runAutoReviewGitAction={runAutoReviewGitAction}
					requestCompleteTask={requestCompleteTask}
				/>,
			);
		});
		await act(async () => {
			vi.advanceTimersByTime(1000);
		});
		expect(runAutoReviewGitAction).toHaveBeenCalledTimes(1);

		await act(async () => {
			setTaskWorkspaceSnapshot({ ...snapshot, changedFiles: 0 });
			setTaskWorkspaceSnapshot(snapshot);
		});
		await act(async () => {
			root.render(null);
		});
		await act(async () => {
			root.render(
				<HookHarness
					board={createBoard(true)}
					runAutoReviewGitAction={runAutoReviewGitAction}
					requestCompleteTask={requestCompleteTask}
				/>,
			);
		});
		await act(async () => {
			vi.advanceTimersByTime(1000);
		});
		expect(runAutoReviewGitAction).toHaveBeenCalledTimes(1);
	});

	it("completes on a successful deterministic delivery even while the worktree still shows changes", async () => {
		const runAutoReviewGitAction = vi.fn(async () => true);
		const requestCompleteTask = vi.fn(async () => {});

		await act(async () => {
			root.render(
				<HookHarness
					board={createBoard(true)}
					runAutoReviewGitAction={runAutoReviewGitAction}
					requestCompleteTask={requestCompleteTask}
					completeOnGitActionSuccess
				/>,
			);
		});
		await act(async () => {
			vi.advanceTimersByTime(1000);
		});

		expect(runAutoReviewGitAction).toHaveBeenCalledWith("task-1", "commit");
		// B-5.1: the delivery receipt, not a clean tree (changedFiles is still 3), is the evidence.
		expect(requestCompleteTask).toHaveBeenCalledWith("task-1", "review", { skipWorkingChangeWarning: true });
	});

	it("does not complete when deterministic delivery did not succeed", async () => {
		const runAutoReviewGitAction = vi.fn(async () => false);
		const requestCompleteTask = vi.fn(async () => {});

		await act(async () => {
			root.render(
				<HookHarness
					board={createBoard(true)}
					runAutoReviewGitAction={runAutoReviewGitAction}
					requestCompleteTask={requestCompleteTask}
					completeOnGitActionSuccess
				/>,
			);
		});
		await act(async () => {
			vi.advanceTimersByTime(1000);
		});

		expect(runAutoReviewGitAction).toHaveBeenCalled();
		expect(requestCompleteTask).not.toHaveBeenCalled();
	});

	it("does not schedule or send an Auto-PR when the task already has a linked PR", async () => {
		const runAutoReviewGitAction = vi.fn(async () => true);
		const requestCompleteTask = vi.fn(async () => {});

		await act(async () => {
			root.render(
				<HookHarness
					board={createBoardWithPrMode([
						linkedPr({ provider: "gitlab", host: "gitlab.example.com", source: "manual" }),
					])}
					runAutoReviewGitAction={runAutoReviewGitAction}
					requestCompleteTask={requestCompleteTask}
				/>,
			);
		});
		await act(async () => {
			vi.advanceTimersByTime(1000);
		});

		expect(runAutoReviewGitAction).not.toHaveBeenCalled();
		expect(requestCompleteTask).not.toHaveBeenCalled();
	});

	it("cancels a pending Auto-PR when a linked PR is added while the timer is pending", async () => {
		const runAutoReviewGitAction = vi.fn(async () => true);
		const requestCompleteTask = vi.fn(async () => {});

		await act(async () => {
			root.render(
				<HookHarness
					board={createBoardWithPrMode()}
					runAutoReviewGitAction={runAutoReviewGitAction}
					requestCompleteTask={requestCompleteTask}
				/>,
			);
		});
		// The 500 ms Auto-PR timer is pending but has not fired yet.
		await act(async () => {
			vi.advanceTimersByTime(200);
		});
		expect(runAutoReviewGitAction).not.toHaveBeenCalled();

		// A board update links a PR to the task; the pending timer must be
		// cleared and the prompt must not be sent.
		await act(async () => {
			root.render(
				<HookHarness
					board={createBoardWithPrMode([linkedPr()])}
					runAutoReviewGitAction={runAutoReviewGitAction}
					requestCompleteTask={requestCompleteTask}
				/>,
			);
		});
		await act(async () => {
			vi.advanceTimersByTime(1000);
		});

		expect(runAutoReviewGitAction).not.toHaveBeenCalled();
		expect(requestCompleteTask).not.toHaveBeenCalled();
	});

	it("honors a linked PR that appears in the latest card state before dispatch", async () => {
		const runAutoReviewGitAction = vi.fn(async () => true);
		const requestCompleteTask = vi.fn(async () => {});
		const board = createBoardWithPrMode();
		const reviewColumn = board.columns.find((column) => column.id === "review");
		const task = reviewColumn?.cards[0];
		if (!reviewColumn || !task) {
			throw new Error("Missing test card or column");
		}

		await act(async () => {
			root.render(
				<HookHarness
					board={board}
					runAutoReviewGitAction={runAutoReviewGitAction}
					requestCompleteTask={requestCompleteTask}
				/>,
			);
		});

		// The board prop reference stays the same, so the dispatch callback is
		// the only place that observes the link appearing in the latest state.
		task.pullRequests = [linkedPr()];

		await act(async () => {
			vi.advanceTimersByTime(1000);
		});

		expect(runAutoReviewGitAction).not.toHaveBeenCalled();
		expect(requestCompleteTask).not.toHaveBeenCalled();
	});

	it("keeps Auto-commit eligible when a PR is linked", async () => {
		const runAutoReviewGitAction = vi.fn(async () => true);
		const requestCompleteTask = vi.fn(async () => {});
		const board = createBoard(true);
		const reviewColumn = board.columns.find((column) => column.id === "review");
		const task = reviewColumn?.cards[0];
		if (!reviewColumn || !task) {
			throw new Error("Missing test card or column");
		}
		task.pullRequests = [linkedPr()];

		await act(async () => {
			root.render(
				<HookHarness
					board={board}
					runAutoReviewGitAction={runAutoReviewGitAction}
					requestCompleteTask={requestCompleteTask}
				/>,
			);
		});
		await act(async () => {
			vi.advanceTimersByTime(1000);
		});

		expect(runAutoReviewGitAction).toHaveBeenCalledWith("task-1", "commit");
	});

	it("still sends Auto-PR when no PR is linked", async () => {
		const runAutoReviewGitAction = vi.fn(async () => true);
		const requestCompleteTask = vi.fn(async () => {});

		await act(async () => {
			root.render(
				<HookHarness
					board={createBoardWithPrMode()}
					runAutoReviewGitAction={runAutoReviewGitAction}
					requestCompleteTask={requestCompleteTask}
				/>,
			);
		});
		await act(async () => {
			vi.advanceTimersByTime(1000);
		});

		expect(runAutoReviewGitAction).toHaveBeenCalledTimes(1);
		expect(runAutoReviewGitAction).toHaveBeenCalledWith("task-1", "pr");
	});

	it("sends Auto-PR once for a committed-only task and does not complete without a linked PR", async () => {
		const runAutoReviewGitAction = vi.fn(async () => true);
		const requestCompleteTask = vi.fn(async () => {});
		const board = createBoardWithPrMode();
		const metadata = {
			homeGitSummary: null,
			homeGitStateVersion: 0,
			taskWorkspaces: [
				{
					taskId: "task-1",
					path: "/tmp/task-1",
					exists: true,
					baseRef: "main",
					branch: "task-1",
					isDetached: false,
					headCommit: "committed-head",
					changedFiles: 0,
					hasCommittedChanges: false,
					additions: 0,
					deletions: 0,
					stateVersion: 1,
				},
			],
		};
		await act(async () => {
			root.render(
				<HookHarness
					board={board}
					runAutoReviewGitAction={runAutoReviewGitAction}
					requestCompleteTask={requestCompleteTask}
				/>,
			);
		});
		await act(async () => {
			replaceWorkspaceMetadata(metadata);
			vi.advanceTimersByTime(1000);
		});
		expect(runAutoReviewGitAction).not.toHaveBeenCalled();

		// Only the server's committed-change evidence changes; the worktree stays clean.
		await act(async () => {
			replaceWorkspaceMetadata({
				...metadata,
				taskWorkspaces: metadata.taskWorkspaces.map((task) => ({ ...task, hasCommittedChanges: true })),
			});
			vi.advanceTimersByTime(1000);
		});
		expect(runAutoReviewGitAction).toHaveBeenCalledExactlyOnceWith("task-1", "pr");
		// Trigger a further metadata evaluation while the PR is not yet linked.
		await act(async () => {
			replaceWorkspaceMetadata({
				...metadata,
				taskWorkspaces: metadata.taskWorkspaces.map((task) => ({
					...task,
					hasCommittedChanges: true,
					stateVersion: 2,
				})),
			});
			vi.advanceTimersByTime(1000);
		});
		expect(runAutoReviewGitAction).toHaveBeenCalledTimes(1);
		expect(requestCompleteTask).not.toHaveBeenCalled();
	});

	it.each([
		{ mode: "pr", hasCommittedChanges: false },
		{ mode: "pr", hasCommittedChanges: null },
		{ mode: "commit", hasCommittedChanges: true },
	] as const)(
		"does not prompt for a clean $mode task with committed evidence $hasCommittedChanges",
		async (scenario) => {
			const runAutoReviewGitAction = vi.fn(async () => true);
			const requestCompleteTask = vi.fn(async () => {});
			const board = scenario.mode === "pr" ? createBoardWithPrMode() : createBoard(true);
			const snapshot = workspaceSnapshots["task-1"];
			if (!snapshot) {
				throw new Error("Missing task workspace snapshot");
			}
			await act(async () => {
				root.render(
					<HookHarness
						board={board}
						runAutoReviewGitAction={runAutoReviewGitAction}
						requestCompleteTask={requestCompleteTask}
					/>,
				);
			});
			await act(async () => {
				setTaskWorkspaceSnapshot({
					...snapshot,
					changedFiles: 0,
					hasCommittedChanges: scenario.hasCommittedChanges,
				});
				vi.advanceTimersByTime(1000);
			});
			expect(runAutoReviewGitAction).not.toHaveBeenCalled();
			expect(requestCompleteTask).not.toHaveBeenCalled();
		},
	);

	it("does not resend when the server-owned episode record already exists", async () => {
		const runAutoReviewGitAction = vi.fn(async () => true);
		const requestCompleteTask = vi.fn(async () => {});
		const board = createBoard(true);
		const reviewColumn = board.columns.find((column) => column.id === "review");
		const task = reviewColumn?.cards[0];
		if (!reviewColumn || !task) {
			throw new Error("Missing test card or column");
		}
		// The server record says the auto-commit prompt was already delivered
		// this review episode (manual or auto), so this client must not resend.
		task.sentGitActionPrompt = { action: "commit", sentAt: 1 };

		await act(async () => {
			root.render(
				<HookHarness
					board={board}
					runAutoReviewGitAction={runAutoReviewGitAction}
					requestCompleteTask={requestCompleteTask}
				/>,
			);
		});
		await act(async () => {
			vi.advanceTimersByTime(1000);
		});

		expect(runAutoReviewGitAction).not.toHaveBeenCalled();
		expect(requestCompleteTask).not.toHaveBeenCalled();
	});

	it("defers the auto prompt while the session is running and sends once it stops", async () => {
		const runAutoReviewGitAction = vi.fn(async () => true);
		const requestCompleteTask = vi.fn(async () => {});

		// Session is actively running: the prompt is deferred (no mid-turn
		// injection).
		await act(async () => {
			root.render(
				<HookHarness
					board={createBoard(true)}
					runAutoReviewGitAction={runAutoReviewGitAction}
					requestCompleteTask={requestCompleteTask}
					taskSessions={{ "task-1": createTaskSessionSummary("task-1", "running") }}
				/>,
			);
		});
		await act(async () => {
			vi.advanceTimersByTime(1000);
		});
		expect(runAutoReviewGitAction).not.toHaveBeenCalled();

		// The session stops; the re-evaluation fires the prompt.
		await act(async () => {
			root.render(
				<HookHarness
					board={createBoard(true)}
					runAutoReviewGitAction={runAutoReviewGitAction}
					requestCompleteTask={requestCompleteTask}
					taskSessions={{ "task-1": createTaskSessionSummary("task-1", "idle") }}
				/>,
			);
		});
		await act(async () => {
			vi.advanceTimersByTime(1000);
		});
		expect(runAutoReviewGitAction).toHaveBeenCalledTimes(1);
		expect(runAutoReviewGitAction).toHaveBeenCalledWith("task-1", "commit");
	});
});
