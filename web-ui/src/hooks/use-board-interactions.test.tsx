import { act, type Dispatch, type SetStateAction, useEffect, useState } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { useBoardInteractions } from "@/hooks/use-board-interactions";
import type { UseTaskSessionsResult } from "@/hooks/use-task-sessions";
import type {
	RuntimeTaskInitialStartStage,
	RuntimeTaskInitialStartStatusResponse,
	RuntimeTaskSessionSummary,
	RuntimeWorktreeDeleteResponse,
} from "@/runtime/types";
import type { BoardCard, BoardData } from "@/types";

const returnQueuedTaskMock = vi.hoisted(() => vi.fn());
vi.mock("@/runtime/task-queue", () => ({ returnQueuedTaskToBacklog: returnQueuedTaskMock }));

const notifyErrorMock = vi.hoisted(() => vi.fn());
const showAppToastMock = vi.hoisted(() => vi.fn());
const useLinkedBacklogTaskActionsMock = vi.hoisted(() => vi.fn());
const useProgrammaticCardMovesMock = vi.hoisted(() => vi.fn());

vi.mock("@/components/app-toaster", () => ({
	notifyError: notifyErrorMock,
	showAppToast: showAppToastMock,
}));

vi.mock("@/hooks/use-linked-backlog-task-actions", () => ({
	useLinkedBacklogTaskActions: useLinkedBacklogTaskActionsMock,
}));

vi.mock("@/hooks/use-programmatic-card-moves", () => ({
	useProgrammaticCardMoves: useProgrammaticCardMovesMock,
}));

vi.mock("@/hooks/use-review-auto-actions", () => ({
	useReviewAutoActions: () => ({}) as ReturnType<typeof useBoardInteractions>,
}));

function createTask(taskId: string, prompt: string, createdAt: number): BoardCard {
	return {
		id: taskId,
		title: prompt,
		prompt,
		startInPlanMode: false,
		autoReviewEnabled: false,
		autoReviewMode: "commit",
		baseRef: "main",
		createdAt,
		updatedAt: createdAt,
	};
}

function createBoard(): BoardData {
	return {
		columns: [
			{
				id: "backlog",
				title: "Backlog",
				cards: [createTask("task-1", "Backlog task", 1)],
			},
			{ id: "in_progress", title: "In Progress", cards: [] },
			{ id: "review", title: "Review", cards: [] },
			{ id: "done", title: "Done", cards: [] },
			{ id: "trash", title: "Trash", cards: [] },
		],
		dependencies: [],
	};
}

const NOOP_STOP_SESSION = async (): Promise<void> => {};
const NOOP_CLEANUP_WORKSPACE = async (): Promise<null> => null;
const NOOP_FETCH_WORKSPACE_INFO = async (): Promise<null> => null;
const NOOP_SEND_TASK_INPUT = async (): Promise<{ ok: boolean }> => ({ ok: true });
const NOOP_SEND_TASK_CHAT = async (): Promise<{ ok: boolean }> => ({ ok: true });
const NOOP_RUN_AUTO_REVIEW = async (): Promise<boolean> => false;
// UPD-0: null simulates a failed status query, which must fall back to the
// conservative ensure-before-start behavior (keeps legacy tests intact).
const NOOP_INITIAL_START_STATUS = async (): Promise<RuntimeTaskInitialStartStatusResponse | null> => null;

interface HookSnapshot {
	handleCompleteTask: () => void;
	handleDragEnd: ReturnType<typeof useBoardInteractions>["handleDragEnd"];
	handleRestoreTaskFromTrash: (taskId: string) => void;
	handleStartTask: (taskId: string) => void;
	handleResumeTask: (taskId: string) => void;
	handleCardSelect: (taskId: string) => void;
	handleConfirmClearTrash: () => void;
	initialStartStageByTaskId: Record<string, RuntimeTaskInitialStartStage>;
}

function createRect(width: number, height: number): DOMRect {
	return {
		x: 0,
		y: 0,
		left: 0,
		top: 0,
		width,
		height,
		right: width,
		bottom: height,
		toJSON: () => ({}),
	} as DOMRect;
}

function HookHarness({
	board,
	setBoard,
	ensureTaskWorkspace,
	getTaskInitialStartStatus = NOOP_INITIAL_START_STATUS,
	startTaskSession,
	sendTaskChatMessage = NOOP_SEND_TASK_CHAT,
	sendTaskSessionInput = NOOP_SEND_TASK_INPUT,
	stopTaskSession = NOOP_STOP_SESSION,
	cleanupTaskWorkspace = NOOP_CLEANUP_WORKSPACE,
	selectedCard = null,
	setSelectedTaskIdOverride,
	onSnapshot,
	initialSessions = {},
}: {
	board: BoardData;
	initialSessions?: Record<string, RuntimeTaskSessionSummary>;
	setBoard: Dispatch<SetStateAction<BoardData>>;
	ensureTaskWorkspace: UseTaskSessionsResult["ensureTaskWorkspace"];
	getTaskInitialStartStatus?: UseTaskSessionsResult["getTaskInitialStartStatus"];
	startTaskSession: UseTaskSessionsResult["startTaskSession"];
	sendTaskChatMessage?: UseTaskSessionsResult["sendTaskChatMessage"];
	sendTaskSessionInput?: UseTaskSessionsResult["sendTaskSessionInput"];
	stopTaskSession?: (taskId: string) => Promise<void>;
	cleanupTaskWorkspace?: (taskId: string) => Promise<RuntimeWorktreeDeleteResponse | null>;
	selectedCard?: { card: BoardCard; column: { id: "backlog" | "in_progress" | "review" | "trash" } } | null;
	setSelectedTaskIdOverride?: Dispatch<SetStateAction<string | null>>;
	onSnapshot?: (snapshot: HookSnapshot) => void;
}): null {
	const [sessions, setSessions] = useState<Record<string, RuntimeTaskSessionSummary>>(initialSessions);
	const [, setSelectedTaskId] = useState<string | null>(null);
	const [, setIsClearTrashDialogOpen] = useState(false);
	const [, setIsGitHistoryOpen] = useState(false);

	const actions = useBoardInteractions({
		board,
		setBoard,
		sessions,
		setSessions,
		selectedCard,
		selectedTaskId: null,
		currentProjectId: "project-1",
		setSelectedTaskId: setSelectedTaskIdOverride ?? setSelectedTaskId,
		setIsClearTrashDialogOpen,
		setIsGitHistoryOpen,
		stopTaskSession,
		cleanupTaskWorkspace,
		ensureTaskWorkspace,
		getTaskInitialStartStatus,
		startTaskSession,
		fetchTaskWorkspaceInfo: NOOP_FETCH_WORKSPACE_INFO,
		sendTaskSessionInput,
		sendTaskChatMessage,
		readyForReviewNotificationsEnabled: false,
		taskGitActionLoadingByTaskId: {},
		runAutoReviewGitAction: NOOP_RUN_AUTO_REVIEW,
	});

	useEffect(() => {
		onSnapshot?.({
			handleCompleteTask: actions.handleCompleteTask,
			handleDragEnd: actions.handleDragEnd,
			handleRestoreTaskFromTrash: actions.handleRestoreTaskFromTrash,
			handleStartTask: actions.handleStartTask,
			handleResumeTask: actions.handleResumeTask,
			handleCardSelect: actions.handleCardSelect,
			handleConfirmClearTrash: actions.handleConfirmClearTrash,
			initialStartStageByTaskId: actions.initialStartStageByTaskId,
		});
	}, [
		actions.handleCompleteTask,
		actions.handleCardSelect,
		actions.handleDragEnd,
		actions.handleConfirmClearTrash,
		actions.handleRestoreTaskFromTrash,
		actions.handleStartTask,
		actions.handleResumeTask,
		actions.initialStartStageByTaskId,
		onSnapshot,
	]);

	return null;
}

describe("useBoardInteractions", () => {
	let container: HTMLDivElement;
	let root: Root;
	let previousActEnvironment: boolean | undefined;

	beforeEach(() => {
		vi.useFakeTimers();
		vi.spyOn(performance, "now").mockImplementation(() => Date.now());
		vi.spyOn(window, "requestAnimationFrame").mockImplementation((callback: FrameRequestCallback) => {
			return window.setTimeout(() => {
				callback(performance.now());
			}, 16);
		});
		vi.spyOn(window, "cancelAnimationFrame").mockImplementation((handle: number) => {
			window.clearTimeout(handle);
		});
		returnQueuedTaskMock.mockReset();
		notifyErrorMock.mockReset();
		showAppToastMock.mockReset();
		useLinkedBacklogTaskActionsMock.mockReset();
		useProgrammaticCardMovesMock.mockReset();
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
		vi.restoreAllMocks();
		vi.useRealTimers();
		container.remove();
		if (previousActEnvironment === undefined) {
			delete (globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT;
		} else {
			(globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT =
				previousActEnvironment;
		}
	});

	it.each(["running", "idle", "interrupted"] as const)(
		"only completes a stopped in-progress task (%s)",
		async (state) => {
			const complete = vi.fn(async () => {});
			useProgrammaticCardMovesMock.mockReturnValue({
				handleProgrammaticCardMoveReady: () => {},
				setRequestMoveTaskToTrashHandler: () => {},
				setRequestCompleteTaskHandler: () => {},
				tryProgrammaticCardMove: () => "unavailable",
				consumeProgrammaticCardMove: () => ({}),
				resolvePendingProgrammaticTrashMove: () => {},
				resolvePendingProgrammaticCompleteMove: () => {},
				waitForProgrammaticCardMoveAvailability: async () => {},
				resetProgrammaticCardMoves: () => {},
				requestMoveTaskToTrashWithAnimation: async () => {},
				requestCompleteTaskWithAnimation: complete,
				programmaticCardMoveCycle: 0,
			});
			useLinkedBacklogTaskActionsMock.mockReturnValue({});
			const task = createTask("7wp6m", "PRLINK-6", 1);
			const board = createBoard();
			board.columns = board.columns.map((column) => ({
				...column,
				cards: column.id === "in_progress" ? [task] : [],
			}));
			const summary: RuntimeTaskSessionSummary = {
				taskId: task.id,
				state,
				agentId: "cline",
				pid: null,
				workspacePath: "/tmp/task",
				startedAt: 1,
				updatedAt: 2,
				lastOutputAt: 2,
				reviewReason: null,
				exitCode: null,
				lastHookAt: null,
				latestHookActivity: null,
			};
			let actions: HookSnapshot | undefined;
			await act(async () => {
				root.render(
					<HookHarness
						board={board}
						setBoard={vi.fn()}
						ensureTaskWorkspace={vi.fn()}
						startTaskSession={vi.fn()}
						selectedCard={{ card: task, column: { id: "in_progress" } }}
						initialSessions={{ [task.id]: summary }}
						onSnapshot={(value) => {
							actions = value;
						}}
					/>,
				);
			});
			await act(async () => {
				actions?.handleCompleteTask();
			});
			if (state === "running") expect(complete).not.toHaveBeenCalled();
			else expect(complete).toHaveBeenCalledWith(task.id, "in_progress");
		},
	);

	it.each(["cline", "pi"] as const)("resumes a paused %s task and surfaces delivery failures", async (agentId) => {
		useProgrammaticCardMovesMock.mockReturnValue({
			handleProgrammaticCardMoveReady: () => {},
			setRequestMoveTaskToTrashHandler: () => {},
			setRequestCompleteTaskHandler: () => {},
			tryProgrammaticCardMove: () => "unavailable",
			consumeProgrammaticCardMove: () => ({}),
			resolvePendingProgrammaticTrashMove: () => {},
			resolvePendingProgrammaticCompleteMove: () => {},
			waitForProgrammaticCardMoveAvailability: async () => {},
			resetProgrammaticCardMoves: () => {},
			requestMoveTaskToTrashWithAnimation: async () => {},
			requestCompleteTaskWithAnimation: async () => {},
			programmaticCardMoveCycle: 0,
		});
		useLinkedBacklogTaskActionsMock.mockReturnValue({});
		const sendTaskChatMessage = vi.fn(
			async (): Promise<{ ok: boolean; message?: string }> => ({
				ok: false,
				message: "Task chat session is not running.",
			}),
		);
		const board = createBoard();
		const task = createTask("resume-1", "Paused task", 1);
		const sendTaskSessionInput = vi.fn(async () => ({ ok: false, message: "Task session is not running." }));
		const initialSessions: Record<string, RuntimeTaskSessionSummary> = {
			[task.id]: {
				taskId: task.id,
				agentId,
				state: agentId === "pi" ? "paused" : "idle",
				pid: agentId === "pi" ? 4321 : null,
				workspacePath: null,
				startedAt: 1,
				updatedAt: 2,
				lastOutputAt: null,
				reviewReason: null,
				exitCode: null,
				lastHookAt: null,
				latestHookActivity: null,
			},
		};
		board.columns = board.columns.map((column) => ({
			...column,
			cards: column.id === "in_progress" ? [task] : [],
		}));
		let actions: HookSnapshot | undefined;
		await act(async () => {
			root.render(
				<HookHarness
					board={board}
					setBoard={vi.fn()}
					ensureTaskWorkspace={vi.fn()}
					startTaskSession={vi.fn()}
					initialSessions={initialSessions}
					sendTaskChatMessage={sendTaskChatMessage}
					sendTaskSessionInput={sendTaskSessionInput}
					onSnapshot={(value) => {
						actions = value;
					}}
				/>,
			);
		});
		await act(async () => {
			actions?.handleResumeTask(task.id);
			await Promise.resolve();
			await Promise.resolve();
		});
		if (agentId === "pi") {
			expect(sendTaskSessionInput).toHaveBeenCalledWith(task.id, "Resume\r", {
				appendNewline: false,
				preferTerminal: false,
			});
			expect(sendTaskChatMessage).not.toHaveBeenCalled();
			expect(notifyErrorMock).toHaveBeenCalledWith("Task session is not running.");
		} else {
			expect(sendTaskChatMessage).toHaveBeenCalledWith(task.id, "Resume");
			expect(sendTaskSessionInput).not.toHaveBeenCalled();
			expect(notifyErrorMock).toHaveBeenCalledWith("Task chat session is not running.");
		}
	});

	it("moves a running backlog task into In Progress when its session is hydrated", async () => {
		useProgrammaticCardMovesMock.mockReturnValue({
			handleProgrammaticCardMoveReady: () => {},
			setRequestMoveTaskToTrashHandler: () => {},
			setRequestCompleteTaskHandler: () => {},
			tryProgrammaticCardMove: () => "unavailable",
			consumeProgrammaticCardMove: () => ({}),
			resolvePendingProgrammaticTrashMove: () => {},
			resolvePendingProgrammaticCompleteMove: () => {},
			waitForProgrammaticCardMoveAvailability: async () => {},
			resetProgrammaticCardMoves: () => {},
			requestMoveTaskToTrashWithAnimation: async () => {},
			requestCompleteTaskWithAnimation: async () => {},
			programmaticCardMoveCycle: 0,
		});
		useLinkedBacklogTaskActionsMock.mockReturnValue({});

		let board = createBoard();
		const setBoard = vi.fn<Dispatch<SetStateAction<BoardData>>>((nextBoard) => {
			board = typeof nextBoard === "function" ? nextBoard(board) : nextBoard;
		});
		const task = board.columns.find((column) => column.id === "backlog")?.cards[0];
		if (!task) throw new Error("Expected a backlog task.");
		const runningSession: RuntimeTaskSessionSummary = {
			taskId: task.id,
			state: "running",
			agentId: "cline",
			workspacePath: "/tmp/task",
			pid: null,
			startedAt: 1,
			updatedAt: 2,
			lastOutputAt: 2,
			reviewReason: null,
			exitCode: null,
			lastHookAt: null,
			latestHookActivity: null,
		};

		await act(async () => {
			root.render(
				<HookHarness
					board={board}
					setBoard={setBoard}
					ensureTaskWorkspace={vi.fn()}
					startTaskSession={vi.fn()}
					initialSessions={{ [task.id]: runningSession }}
				/>,
			);
		});

		expect(board.columns.find((column) => column.id === "in_progress")?.cards[0]?.id).toBe(task.id);
		expect(board.columns.find((column) => column.id === "backlog")?.cards).toHaveLength(0);
	});

	it.each([true, false])(
		"moves an eligible queued task only after the backend returns success=%s",
		async (success) => {
			useProgrammaticCardMovesMock.mockReturnValue({
				handleProgrammaticCardMoveReady: () => {},
				setRequestMoveTaskToTrashHandler: () => {},
				setRequestCompleteTaskHandler: () => {},
				consumeProgrammaticCardMove: () => ({}),
				resetProgrammaticCardMoves: () => {},
			});
			useLinkedBacklogTaskActionsMock.mockReturnValue({});
			const board = createBoard();
			const task = board.columns[0]?.cards.pop();
			if (!task || !board.columns[1]) throw new Error("Missing task fixture");
			board.columns[1].cards.push(task);
			const setBoard = vi.fn();
			let actions: HookSnapshot | undefined;
			let resolveRequest: ((response: { ok: boolean; summary: null; error?: string }) => void) | undefined;
			returnQueuedTaskMock.mockImplementation(
				() =>
					new Promise((resolve) => {
						resolveRequest = resolve;
					}),
			);
			const summary: RuntimeTaskSessionSummary = {
				taskId: task.id,
				state: "running",
				agentId: "cline",
				workspacePath: "/tmp/task",
				pid: null,
				startedAt: 1,
				updatedAt: 1,
				lastOutputAt: null,
				reviewReason: null,
				exitCode: null,
				lastHookAt: 1,
				latestHookActivity: {
					activityText: "Waiting for model capacity",
					toolName: null,
					toolInputSummary: null,
					finalMessage: null,
					hookEventName: "concurrency_waiting",
					notificationType: null,
					source: "cline-sdk",
					queuePosition: 1,
					canReturnToBacklog: true,
				},
			};
			await act(async () => {
				root.render(
					<HookHarness
						board={board}
						setBoard={setBoard}
						ensureTaskWorkspace={vi.fn()}
						startTaskSession={vi.fn()}
						initialSessions={{ [task.id]: summary }}
						onSnapshot={(value) => {
							actions = value;
						}}
					/>,
				);
			});
			setBoard.mockClear();
			await act(async () => {
				actions?.handleDragEnd({
					draggableId: task.id,
					type: "CARD",
					source: { droppableId: "in_progress", index: 0 },
					destination: { droppableId: "backlog", index: 0 },
					reason: "DROP",
					mode: "FLUID",
					combine: null,
				});
			});
			expect(returnQueuedTaskMock).toHaveBeenCalledWith("project-1", task.id);
			expect(setBoard).not.toHaveBeenCalled();
			await act(async () => {
				resolveRequest?.({ ok: success, summary: null, error: success ? undefined : "Task has prior work" });
			});
			if (success) {
				expect(setBoard).toHaveBeenCalled();
				const updated = setBoard.mock.calls[0]?.[0](board) as BoardData;
				expect(updated.columns.find((column) => column.id === "backlog")?.cards[0]?.id).toBe(task.id);
			} else {
				expect(setBoard).not.toHaveBeenCalled();
				expect(notifyErrorMock).toHaveBeenCalledWith("Task has prior work");
			}
		},
	);

	it("starts dependency-unblocked tasks even when setBoard updater is deferred", async () => {
		let startBacklogTaskWithAnimation: ((task: BoardCard) => Promise<boolean>) | null = null;

		useProgrammaticCardMovesMock.mockReturnValue({
			handleProgrammaticCardMoveReady: () => {},
			setRequestMoveTaskToTrashHandler: () => {},
			setRequestCompleteTaskHandler: () => {},
			tryProgrammaticCardMove: () => "unavailable",
			consumeProgrammaticCardMove: () => ({}),
			resolvePendingProgrammaticTrashMove: () => {},
			resolvePendingProgrammaticCompleteMove: () => {},
			waitForProgrammaticCardMoveAvailability: async () => {},
			resetProgrammaticCardMoves: () => {},
			requestMoveTaskToTrashWithAnimation: async () => {},
			requestCompleteTaskWithAnimation: async () => {},
			programmaticCardMoveCycle: 0,
		});

		useLinkedBacklogTaskActionsMock.mockImplementation(
			(input: { startBacklogTaskWithAnimation?: (task: BoardCard) => Promise<boolean> }) => {
				startBacklogTaskWithAnimation = input.startBacklogTaskWithAnimation ?? null;
				return {
					handleCreateDependency: () => {},
					handleDeleteDependency: () => {},
					confirmMoveTaskToTrash: async () => {},
					requestMoveTaskToTrash: async () => {},
					requestCompleteTask: async () => {},
				};
			},
		);

		const board = createBoard();
		const setBoard = vi.fn<Dispatch<SetStateAction<BoardData>>>((_nextBoard) => {
			// Simulate React deferring state updater execution.
		});
		const ensureTaskWorkspace = vi.fn(async () => ({
			ok: true as const,
			response: {
				ok: true as const,
				path: "/tmp/task-1",
				baseRef: "main",
				baseCommit: "abc123",
				restoredFromPreservation: false,
			},
		}));
		const startTaskSession = vi.fn(async () => ({ ok: true as const }));

		await act(async () => {
			root.render(
				<HookHarness
					board={board}
					setBoard={setBoard}
					ensureTaskWorkspace={ensureTaskWorkspace}
					startTaskSession={startTaskSession}
				/>,
			);
		});

		if (!startBacklogTaskWithAnimation) {
			throw new Error("Expected startBacklogTaskWithAnimation to be provided.");
		}

		const backlogTask = board.columns[0]?.cards[0];
		if (!backlogTask) {
			throw new Error("Expected a backlog task.");
		}

		let started = false;
		await act(async () => {
			started = await startBacklogTaskWithAnimation!(backlogTask);
		});

		expect(started).toBe(true);
		expect(ensureTaskWorkspace).toHaveBeenCalledWith(backlogTask);
		expect(startTaskSession).toHaveBeenCalledWith(backlogTask);
	});

	function createInitialStartStatus(initialStartBaselineFixed: boolean): RuntimeTaskInitialStartStatusResponse {
		return {
			ok: true,
			taskId: "task-1",
			stage: "idle",
			baselineSha: null,
			initialStartBaselineFixed,
			failure: null,
		};
	}

	it("skips the eager ensure for a fresh, unstarted task and starts directly (UPD-0)", async () => {
		let startBacklogTaskWithAnimation: ((task: BoardCard) => Promise<boolean>) | null = null;

		useProgrammaticCardMovesMock.mockReturnValue({
			handleProgrammaticCardMoveReady: () => {},
			setRequestMoveTaskToTrashHandler: () => {},
			setRequestCompleteTaskHandler: () => {},
			tryProgrammaticCardMove: () => "unavailable",
			consumeProgrammaticCardMove: () => ({}),
			resolvePendingProgrammaticTrashMove: () => {},
			resolvePendingProgrammaticCompleteMove: () => {},
			waitForProgrammaticCardMoveAvailability: async () => {},
			resetProgrammaticCardMoves: () => {},
			requestMoveTaskToTrashWithAnimation: async () => {},
			requestCompleteTaskWithAnimation: async () => {},
			programmaticCardMoveCycle: 0,
		});

		useLinkedBacklogTaskActionsMock.mockImplementation(
			(input: { startBacklogTaskWithAnimation?: (task: BoardCard) => Promise<boolean> }) => {
				startBacklogTaskWithAnimation = input.startBacklogTaskWithAnimation ?? null;
				return {
					handleCreateDependency: () => {},
					handleDeleteDependency: () => {},
					confirmMoveTaskToTrash: async () => {},
					requestMoveTaskToTrash: async () => {},
					requestCompleteTask: async () => {},
				};
			},
		);

		const board = createBoard();
		const setBoard = vi.fn<Dispatch<SetStateAction<BoardData>>>((_nextBoard) => {});
		const ensureTaskWorkspace = vi.fn(async () => ({
			ok: true as const,
			response: {
				ok: true as const,
				path: "/tmp/task-1",
				baseRef: "main",
				baseCommit: "abc123",
				restoredFromPreservation: false,
			},
		}));
		const getTaskInitialStartStatus = vi.fn(async () => createInitialStartStatus(false));
		const startTaskSession = vi.fn(async () => ({ ok: true as const }));

		await act(async () => {
			root.render(
				<HookHarness
					board={board}
					setBoard={setBoard}
					ensureTaskWorkspace={ensureTaskWorkspace}
					getTaskInitialStartStatus={getTaskInitialStartStatus}
					startTaskSession={startTaskSession}
				/>,
			);
		});

		if (!startBacklogTaskWithAnimation) {
			throw new Error("Expected startBacklogTaskWithAnimation to be provided.");
		}

		const backlogTask = board.columns[0]?.cards[0];
		if (!backlogTask) {
			throw new Error("Expected a backlog task.");
		}

		let started = false;
		await act(async () => {
			started = await startBacklogTaskWithAnimation!(backlogTask);
		});

		// The runtime start owns worktree creation at the post-refresh SHA; the
		// browser must not materialize a stale worktree ahead of the refresh.
		expect(started).toBe(true);
		expect(getTaskInitialStartStatus).toHaveBeenCalledWith("task-1");
		expect(ensureTaskWorkspace).not.toHaveBeenCalled();
		expect(startTaskSession).toHaveBeenCalledWith(backlogTask);
	});

	it("keeps the pre-start ensure when the initial baseline is fixed (UPD-0)", async () => {
		let startBacklogTaskWithAnimation: ((task: BoardCard) => Promise<boolean>) | null = null;

		useProgrammaticCardMovesMock.mockReturnValue({
			handleProgrammaticCardMoveReady: () => {},
			setRequestMoveTaskToTrashHandler: () => {},
			setRequestCompleteTaskHandler: () => {},
			tryProgrammaticCardMove: () => "unavailable",
			consumeProgrammaticCardMove: () => ({}),
			resolvePendingProgrammaticTrashMove: () => {},
			resolvePendingProgrammaticCompleteMove: () => {},
			waitForProgrammaticCardMoveAvailability: async () => {},
			resetProgrammaticCardMoves: () => {},
			requestMoveTaskToTrashWithAnimation: async () => {},
			requestCompleteTaskWithAnimation: async () => {},
			programmaticCardMoveCycle: 0,
		});

		useLinkedBacklogTaskActionsMock.mockImplementation(
			(input: { startBacklogTaskWithAnimation?: (task: BoardCard) => Promise<boolean> }) => {
				startBacklogTaskWithAnimation = input.startBacklogTaskWithAnimation ?? null;
				return {
					handleCreateDependency: () => {},
					handleDeleteDependency: () => {},
					confirmMoveTaskToTrash: async () => {},
					requestMoveTaskToTrash: async () => {},
					requestCompleteTask: async () => {},
				};
			},
		);

		const board = createBoard();
		const setBoard = vi.fn<Dispatch<SetStateAction<BoardData>>>((_nextBoard) => {});
		const ensureTaskWorkspace = vi.fn(async () => ({
			ok: true as const,
			response: {
				ok: true as const,
				path: "/tmp/task-1",
				baseRef: "main",
				baseCommit: "abc123",
				restoredFromPreservation: false,
			},
		}));
		const getTaskInitialStartStatus = vi.fn(async () => createInitialStartStatus(true));
		const startTaskSession = vi.fn(async () => ({ ok: true as const }));

		await act(async () => {
			root.render(
				<HookHarness
					board={board}
					setBoard={setBoard}
					ensureTaskWorkspace={ensureTaskWorkspace}
					getTaskInitialStartStatus={getTaskInitialStartStatus}
					startTaskSession={startTaskSession}
				/>,
			);
		});

		if (!startBacklogTaskWithAnimation) {
			throw new Error("Expected startBacklogTaskWithAnimation to be provided.");
		}

		const backlogTask = board.columns[0]?.cards[0];
		if (!backlogTask) {
			throw new Error("Expected a backlog task.");
		}

		let started = false;
		await act(async () => {
			started = await startBacklogTaskWithAnimation!(backlogTask);
		});

		expect(started).toBe(true);
		expect(ensureTaskWorkspace).toHaveBeenCalledWith(backlogTask);
		expect(startTaskSession).toHaveBeenCalledWith(backlogTask);
	});

	it("falls back to the pre-start ensure when the initial start status query fails (UPD-0)", async () => {
		let startBacklogTaskWithAnimation: ((task: BoardCard) => Promise<boolean>) | null = null;

		useProgrammaticCardMovesMock.mockReturnValue({
			handleProgrammaticCardMoveReady: () => {},
			setRequestMoveTaskToTrashHandler: () => {},
			setRequestCompleteTaskHandler: () => {},
			tryProgrammaticCardMove: () => "unavailable",
			consumeProgrammaticCardMove: () => ({}),
			resolvePendingProgrammaticTrashMove: () => {},
			resolvePendingProgrammaticCompleteMove: () => {},
			waitForProgrammaticCardMoveAvailability: async () => {},
			resetProgrammaticCardMoves: () => {},
			requestMoveTaskToTrashWithAnimation: async () => {},
			requestCompleteTaskWithAnimation: async () => {},
			programmaticCardMoveCycle: 0,
		});

		useLinkedBacklogTaskActionsMock.mockImplementation(
			(input: { startBacklogTaskWithAnimation?: (task: BoardCard) => Promise<boolean> }) => {
				startBacklogTaskWithAnimation = input.startBacklogTaskWithAnimation ?? null;
				return {
					handleCreateDependency: () => {},
					handleDeleteDependency: () => {},
					confirmMoveTaskToTrash: async () => {},
					requestMoveTaskToTrash: async () => {},
					requestCompleteTask: async () => {},
				};
			},
		);

		const board = createBoard();
		const setBoard = vi.fn<Dispatch<SetStateAction<BoardData>>>((_nextBoard) => {});
		const ensureTaskWorkspace = vi.fn(async () => ({
			ok: true as const,
			response: {
				ok: true as const,
				path: "/tmp/task-1",
				baseRef: "main",
				baseCommit: "abc123",
				restoredFromPreservation: false,
			},
		}));
		// Transport failure: conservative fallback, ensure still runs.
		const getTaskInitialStartStatus = vi.fn(async () => null);
		const startTaskSession = vi.fn(async () => ({ ok: true as const }));

		await act(async () => {
			root.render(
				<HookHarness
					board={board}
					setBoard={setBoard}
					ensureTaskWorkspace={ensureTaskWorkspace}
					getTaskInitialStartStatus={getTaskInitialStartStatus}
					startTaskSession={startTaskSession}
				/>,
			);
		});

		if (!startBacklogTaskWithAnimation) {
			throw new Error("Expected startBacklogTaskWithAnimation to be provided.");
		}

		const backlogTask = board.columns[0]?.cards[0];
		if (!backlogTask) {
			throw new Error("Expected a backlog task.");
		}

		let started = false;
		await act(async () => {
			started = await startBacklogTaskWithAnimation!(backlogTask);
		});

		expect(started).toBe(true);
		expect(ensureTaskWorkspace).toHaveBeenCalledWith(backlogTask);
		expect(startTaskSession).toHaveBeenCalledWith(backlogTask);
	});

	it("rolls back an optimistically moved card when the base refresh blocks the start (UPD-1)", async () => {
		let startBacklogTaskWithAnimation: ((task: BoardCard) => Promise<boolean>) | null = null;
		const stageState: { current: Record<string, RuntimeTaskInitialStartStage> | null } = { current: null };

		useProgrammaticCardMovesMock.mockReturnValue({
			handleProgrammaticCardMoveReady: () => {},
			setRequestMoveTaskToTrashHandler: () => {},
			setRequestCompleteTaskHandler: () => {},
			tryProgrammaticCardMove: () => "unavailable",
			consumeProgrammaticCardMove: () => ({}),
			resolvePendingProgrammaticTrashMove: () => {},
			resolvePendingProgrammaticCompleteMove: () => {},
			waitForProgrammaticCardMoveAvailability: async () => {},
			resetProgrammaticCardMoves: () => {},
			requestMoveTaskToTrashWithAnimation: async () => {},
			requestCompleteTaskWithAnimation: async () => {},
			programmaticCardMoveCycle: 0,
		});

		useLinkedBacklogTaskActionsMock.mockImplementation(
			(input: { startBacklogTaskWithAnimation?: (task: BoardCard) => Promise<boolean> }) => {
				startBacklogTaskWithAnimation = input.startBacklogTaskWithAnimation ?? null;
				return {
					handleCreateDependency: () => {},
					handleDeleteDependency: () => {},
					confirmMoveTaskToTrash: async () => {},
					requestMoveTaskToTrash: async () => {},
					requestCompleteTask: async () => {},
				};
			},
		);

		const board = createBoard();
		// Apply the functional updates so the final column can be asserted.
		let currentBoard = board;
		const setBoard = vi.fn<Dispatch<SetStateAction<BoardData>>>((next) => {
			currentBoard = typeof next === "function" ? (next as (current: BoardData) => BoardData)(currentBoard) : next;
		});
		const ensureTaskWorkspace = vi.fn(async () => ({
			ok: true as const,
			response: {
				ok: true as const,
				path: "/tmp/task-1",
				baseRef: "main",
				baseCommit: "abc123",
				restoredFromPreservation: false,
			},
		}));
		const getTaskInitialStartStatus = vi.fn(async () => createInitialStartStatus(false));
		const blockedMessage =
			"Base ref update blocked for main: The base branch has local commits not on origin. Push or reconcile it, or disable the update option.";
		const startTaskSession = vi.fn(async () => ({
			ok: false as const,
			message: blockedMessage,
			initialStart: {
				stage: "blocked" as const,
				baselineSha: null,
				refreshed: false,
				failure: {
					category: "local_ahead_or_diverged" as const,
					reason: "The base branch has local commits not on origin.",
					remedy: "Push or reconcile it, or disable the update option.",
					selectedRef: "main",
				},
			},
		}));

		const backlogTask = board.columns[0]?.cards[0];
		if (!backlogTask) {
			throw new Error("Expected a backlog task.");
		}

		await act(async () => {
			root.render(
				<HookHarness
					board={board}
					setBoard={setBoard}
					ensureTaskWorkspace={ensureTaskWorkspace}
					getTaskInitialStartStatus={getTaskInitialStartStatus}
					startTaskSession={startTaskSession}
					// A selected card takes the immediate (optimistic-move) path.
					selectedCard={{ card: backlogTask, column: { id: "backlog" } }}
					onSnapshot={(snapshot) => {
						stageState.current = snapshot.initialStartStageByTaskId;
					}}
				/>,
			);
		});

		if (!startBacklogTaskWithAnimation) {
			throw new Error("Expected startBacklogTaskWithAnimation to be provided.");
		}

		let started = true;
		await act(async () => {
			started = await startBacklogTaskWithAnimation!(backlogTask);
		});

		expect(started).toBe(false);
		// The structured failure (selected ref + reason + remedy) is surfaced.
		expect(notifyErrorMock).toHaveBeenCalledWith(blockedMessage);
		// The card returns from the optimistically entered in_progress to backlog.
		const inProgressCard = currentBoard.columns
			.find((column) => column.id === "in_progress")
			?.cards.find((card) => card.id === "task-1");
		expect(inProgressCard).toBeUndefined();
		const backlogCard = currentBoard.columns
			.find((column) => column.id === "backlog")
			?.cards.find((card) => card.id === "task-1");
		expect(backlogCard).toBeTruthy();
		// The live preparation stage is cleared once the blocked start settles.
		expect(stageState.current?.["task-1"]).toBeUndefined();
	});

	it("suppresses duplicate start submissions while a start is in flight (UPD-1)", async () => {
		let startBacklogTaskWithAnimation: ((task: BoardCard) => Promise<boolean>) | null = null;

		useProgrammaticCardMovesMock.mockReturnValue({
			handleProgrammaticCardMoveReady: () => {},
			setRequestMoveTaskToTrashHandler: () => {},
			setRequestCompleteTaskHandler: () => {},
			tryProgrammaticCardMove: () => "unavailable",
			consumeProgrammaticCardMove: () => ({}),
			resolvePendingProgrammaticTrashMove: () => {},
			resolvePendingProgrammaticCompleteMove: () => {},
			waitForProgrammaticCardMoveAvailability: async () => {},
			resetProgrammaticCardMoves: () => {},
			requestMoveTaskToTrashWithAnimation: async () => {},
			requestCompleteTaskWithAnimation: async () => {},
			programmaticCardMoveCycle: 0,
		});

		useLinkedBacklogTaskActionsMock.mockImplementation(
			(input: { startBacklogTaskWithAnimation?: (task: BoardCard) => Promise<boolean> }) => {
				startBacklogTaskWithAnimation = input.startBacklogTaskWithAnimation ?? null;
				return {
					handleCreateDependency: () => {},
					handleDeleteDependency: () => {},
					confirmMoveTaskToTrash: async () => {},
					requestMoveTaskToTrash: async () => {},
					requestCompleteTask: async () => {},
				};
			},
		);

		const board = createBoard();
		const setBoard = vi.fn<Dispatch<SetStateAction<BoardData>>>((_nextBoard) => {});
		const ensureTaskWorkspace = vi.fn(async () => ({
			ok: true as const,
			response: {
				ok: true as const,
				path: "/tmp/task-1",
				baseRef: "main",
				baseCommit: "abc123",
				restoredFromPreservation: false,
			},
		}));
		const getTaskInitialStartStatus = vi.fn(async () => createInitialStartStatus(false));
		let resolveStart: ((result: { ok: boolean }) => void) | null = null;
		const startTaskSession = vi.fn(
			() =>
				new Promise<{ ok: boolean }>((resolve) => {
					resolveStart = resolve;
				}),
		);

		await act(async () => {
			root.render(
				<HookHarness
					board={board}
					setBoard={setBoard}
					ensureTaskWorkspace={ensureTaskWorkspace}
					getTaskInitialStartStatus={getTaskInitialStartStatus}
					startTaskSession={startTaskSession}
				/>,
			);
		});

		if (!startBacklogTaskWithAnimation) {
			throw new Error("Expected startBacklogTaskWithAnimation to be provided.");
		}

		const backlogTask = board.columns[0]?.cards[0];
		if (!backlogTask) {
			throw new Error("Expected a backlog task.");
		}

		let firstStarted = false;
		let secondStarted = true;
		await act(async () => {
			const firstStart = startBacklogTaskWithAnimation!(backlogTask);
			// A second submission while the first is in flight is a no-op.
			secondStarted = await startBacklogTaskWithAnimation!(backlogTask);
			resolveStart?.({ ok: true });
			firstStarted = await firstStart;
		});

		expect(firstStarted).toBe(true);
		expect(secondStarted).toBe(false);
		expect(startTaskSession).toHaveBeenCalledTimes(1);
	});

	it("waits for a new backlog card height to settle before starting animation", async () => {
		let latestSnapshot: HookSnapshot | null = null;
		const tryProgrammaticCardMove = vi.fn(() => "unavailable" as const);
		let measurementCount = 0;
		const boardElement = document.createElement("section");
		boardElement.className = "kb-board";
		const taskElement = document.createElement("div");
		taskElement.dataset.taskId = "task-1";
		vi.spyOn(taskElement, "getBoundingClientRect").mockImplementation(() => {
			measurementCount += 1;
			if (measurementCount === 1) {
				return createRect(160, 44);
			}
			return createRect(160, 96);
		});
		boardElement.appendChild(taskElement);
		document.body.appendChild(boardElement);

		useProgrammaticCardMovesMock.mockReturnValue({
			handleProgrammaticCardMoveReady: () => {},
			setRequestMoveTaskToTrashHandler: () => {},
			setRequestCompleteTaskHandler: () => {},
			tryProgrammaticCardMove,
			consumeProgrammaticCardMove: () => ({}),
			resolvePendingProgrammaticTrashMove: () => {},
			resolvePendingProgrammaticCompleteMove: () => {},
			waitForProgrammaticCardMoveAvailability: async () => {},
			resetProgrammaticCardMoves: () => {},
			requestMoveTaskToTrashWithAnimation: async () => {},
			requestCompleteTaskWithAnimation: async () => {},
			programmaticCardMoveCycle: 0,
		});

		useLinkedBacklogTaskActionsMock.mockReturnValue({
			handleCreateDependency: () => {},
			handleDeleteDependency: () => {},
			confirmMoveTaskToTrash: async () => {},
			requestMoveTaskToTrash: async () => {},
			requestCompleteTask: async () => {},
		});

		const board = createBoard();
		const setBoard = vi.fn<Dispatch<SetStateAction<BoardData>>>(() => {});
		const ensureTaskWorkspace = vi.fn(async () => ({
			ok: true as const,
			response: {
				ok: true as const,
				path: "/tmp/task-1",
				baseRef: "main",
				baseCommit: "abc123",
				restoredFromPreservation: false,
			},
		}));
		const startTaskSession = vi.fn(async () => ({ ok: true as const }));

		await act(async () => {
			root.render(
				<HookHarness
					board={board}
					setBoard={setBoard}
					ensureTaskWorkspace={ensureTaskWorkspace}
					startTaskSession={startTaskSession}
					onSnapshot={(snapshot) => {
						latestSnapshot = snapshot;
					}}
				/>,
			);
		});

		if (!latestSnapshot) {
			throw new Error("Expected a hook snapshot.");
		}

		await act(async () => {
			latestSnapshot!.handleStartTask("task-1");
		});

		expect(tryProgrammaticCardMove).not.toHaveBeenCalled();

		await act(async () => {
			vi.advanceTimersByTime(32);
			await Promise.resolve();
		});

		expect(tryProgrammaticCardMove).not.toHaveBeenCalled();

		await act(async () => {
			vi.advanceTimersByTime(16);
			await Promise.resolve();
		});

		expect(tryProgrammaticCardMove).toHaveBeenCalledWith("task-1", "backlog", "in_progress");
		boardElement.remove();
	});

	it("starts backlog tasks immediately from detail view without waiting for card height to settle", async () => {
		let latestSnapshot: HookSnapshot | null = null;
		const tryProgrammaticCardMove = vi.fn(() => "unavailable" as const);
		let measurementCount = 0;
		const boardElement = document.createElement("section");
		boardElement.className = "kb-board";
		const taskElement = document.createElement("div");
		taskElement.dataset.taskId = "task-1";
		vi.spyOn(taskElement, "getBoundingClientRect").mockImplementation(() => {
			measurementCount += 1;
			if (measurementCount === 1) {
				return createRect(160, 44);
			}
			return createRect(160, 96);
		});
		boardElement.appendChild(taskElement);
		document.body.appendChild(boardElement);

		useProgrammaticCardMovesMock.mockReturnValue({
			handleProgrammaticCardMoveReady: () => {},
			setRequestMoveTaskToTrashHandler: () => {},
			setRequestCompleteTaskHandler: () => {},
			tryProgrammaticCardMove,
			consumeProgrammaticCardMove: () => ({}),
			resolvePendingProgrammaticTrashMove: () => {},
			resolvePendingProgrammaticCompleteMove: () => {},
			waitForProgrammaticCardMoveAvailability: async () => {},
			resetProgrammaticCardMoves: () => {},
			requestMoveTaskToTrashWithAnimation: async () => {},
			requestCompleteTaskWithAnimation: async () => {},
			programmaticCardMoveCycle: 0,
		});

		useLinkedBacklogTaskActionsMock.mockReturnValue({
			handleCreateDependency: () => {},
			handleDeleteDependency: () => {},
			confirmMoveTaskToTrash: async () => {},
			requestMoveTaskToTrash: async () => {},
			requestCompleteTask: async () => {},
		});

		const board = createBoard();
		const setBoard = vi.fn<Dispatch<SetStateAction<BoardData>>>(() => {});
		const ensureTaskWorkspace = vi.fn(async () => ({
			ok: true as const,
			response: {
				ok: true as const,
				path: "/tmp/task-1",
				baseRef: "main",
				baseCommit: "abc123",
				restoredFromPreservation: false,
			},
		}));
		const startTaskSession = vi.fn(async () => ({ ok: true as const }));

		await act(async () => {
			root.render(
				<HookHarness
					board={board}
					setBoard={setBoard}
					ensureTaskWorkspace={ensureTaskWorkspace}
					startTaskSession={startTaskSession}
					selectedCard={{ card: board.columns[0]!.cards[0]!, column: { id: "backlog" } }}
					onSnapshot={(snapshot) => {
						latestSnapshot = snapshot;
					}}
				/>,
			);
		});

		if (!latestSnapshot) {
			throw new Error("Expected a hook snapshot.");
		}

		await act(async () => {
			latestSnapshot!.handleStartTask("task-1");
		});

		expect(tryProgrammaticCardMove).not.toHaveBeenCalled();
		expect(measurementCount).toBe(0);
		expect(setBoard).toHaveBeenCalled();
		expect(startTaskSession).toHaveBeenCalledWith(board.columns[0]!.cards[0]!);
		boardElement.remove();
	});

	it("shows a warning toast when restoring a trashed task with a saved patch warning", async () => {
		let latestSnapshot: HookSnapshot | null = null;

		useProgrammaticCardMovesMock.mockReturnValue({
			handleProgrammaticCardMoveReady: () => {},
			setRequestMoveTaskToTrashHandler: () => {},
			setRequestCompleteTaskHandler: () => {},
			tryProgrammaticCardMove: () => "unavailable",
			consumeProgrammaticCardMove: () => ({}),
			resolvePendingProgrammaticTrashMove: () => {},
			resolvePendingProgrammaticCompleteMove: () => {},
			waitForProgrammaticCardMoveAvailability: async () => {},
			resetProgrammaticCardMoves: () => {},
			requestMoveTaskToTrashWithAnimation: async () => {},
			requestCompleteTaskWithAnimation: async () => {},
			programmaticCardMoveCycle: 0,
		});

		useLinkedBacklogTaskActionsMock.mockReturnValue({
			handleCreateDependency: () => {},
			handleDeleteDependency: () => {},
			confirmMoveTaskToTrash: async () => {},
			requestMoveTaskToTrash: async () => {},
			requestCompleteTask: async () => {},
		});

		const trashTask = createTask("task-trash", "Trash task", 2);
		const board: BoardData = {
			columns: [
				{ id: "backlog", title: "Backlog", cards: [] },
				{ id: "in_progress", title: "In Progress", cards: [] },
				{ id: "review", title: "Review", cards: [] },
				{ id: "trash", title: "Done", cards: [trashTask] },
			],
			dependencies: [],
		};
		const setBoard = vi.fn<Dispatch<SetStateAction<BoardData>>>((_nextBoard) => {
			// The optimistic move is not part of this assertion.
		});
		const ensureTaskWorkspace = vi.fn(async () => ({
			ok: true as const,
			response: {
				ok: true as const,
				path: "/tmp/task-trash",
				baseRef: "main",
				baseCommit: "abc123",
				restoredFromPreservation: false,
				warning: "Saved task changes could not be reapplied automatically.",
			},
		}));
		const startTaskSession = vi.fn(async () => ({ ok: true as const }));

		await act(async () => {
			root.render(
				<HookHarness
					board={board}
					setBoard={setBoard}
					ensureTaskWorkspace={ensureTaskWorkspace}
					startTaskSession={startTaskSession}
					onSnapshot={(snapshot) => {
						latestSnapshot = snapshot;
					}}
				/>,
			);
		});

		if (!latestSnapshot) {
			throw new Error("Expected a hook snapshot.");
		}

		await act(async () => {
			latestSnapshot!.handleRestoreTaskFromTrash("task-trash");
			// resumeTaskFromTrash is fire-and-forget (void), so flush enough
			// microtasks for ensureTaskWorkspace and startTaskSession to resolve.
			for (let i = 0; i < 10; i++) {
				await Promise.resolve();
			}
		});

		// moveTaskToColumn updates updatedAt with Date.now(), so match fields except updatedAt.
		const expectedTask = expect.objectContaining({
			id: trashTask.id,
			prompt: trashTask.prompt,
			baseRef: trashTask.baseRef,
			createdAt: trashTask.createdAt,
		});
		expect(ensureTaskWorkspace).toHaveBeenCalledWith(expectedTask);
		expect(startTaskSession).toHaveBeenCalledWith(expectedTask, { resumeFromTrash: true });
		expect(showAppToastMock).toHaveBeenCalledWith({
			intent: "warning",
			icon: "warning-sign",
			message: "Saved task changes could not be reapplied automatically.",
			timeout: 7000,
		});
	});

	it("skips the pre-start ensure when reopening a task without a fixed baseline (UPD-0)", async () => {
		// A reopened task without durable evidence is refused by the generic
		// ensure; the server-side trash resume owns worktree creation.
		let latestSnapshot: HookSnapshot | null = null;

		useProgrammaticCardMovesMock.mockReturnValue({
			handleProgrammaticCardMoveReady: () => {},
			setRequestMoveTaskToTrashHandler: () => {},
			setRequestCompleteTaskHandler: () => {},
			tryProgrammaticCardMove: () => "unavailable",
			consumeProgrammaticCardMove: () => ({}),
			resolvePendingProgrammaticTrashMove: () => {},
			resolvePendingProgrammaticCompleteMove: () => {},
			waitForProgrammaticCardMoveAvailability: async () => {},
			resetProgrammaticCardMoves: () => {},
			requestMoveTaskToTrashWithAnimation: async () => {},
			requestCompleteTaskWithAnimation: async () => {},
			programmaticCardMoveCycle: 0,
		});

		useLinkedBacklogTaskActionsMock.mockReturnValue({
			handleCreateDependency: () => {},
			handleDeleteDependency: () => {},
			confirmMoveTaskToTrash: async () => {},
			requestMoveTaskToTrash: async () => {},
			requestCompleteTask: async () => {},
		});

		const trashTask = createTask("task-trash-fresh", "Fresh trash task", 2);
		const board: BoardData = {
			columns: [
				{ id: "backlog", title: "Backlog", cards: [] },
				{ id: "in_progress", title: "In Progress", cards: [] },
				{ id: "review", title: "Review", cards: [] },
				{ id: "trash", title: "Done", cards: [trashTask] },
			],
			dependencies: [],
		};
		const setBoard = vi.fn<Dispatch<SetStateAction<BoardData>>>((_nextBoard) => {
			// The optimistic move is not part of this assertion.
		});
		const ensureTaskWorkspace = vi.fn(async () => ({
			ok: true as const,
			response: {
				ok: true as const,
				path: "/tmp/task-trash-fresh",
				baseRef: "main",
				baseCommit: "abc123",
				restoredFromPreservation: false,
			},
		}));
		const getTaskInitialStartStatus = vi.fn(async () => createInitialStartStatus(false));
		const startTaskSession = vi.fn(async () => ({ ok: true as const }));

		await act(async () => {
			root.render(
				<HookHarness
					board={board}
					setBoard={setBoard}
					ensureTaskWorkspace={ensureTaskWorkspace}
					getTaskInitialStartStatus={getTaskInitialStartStatus}
					startTaskSession={startTaskSession}
					onSnapshot={(snapshot) => {
						latestSnapshot = snapshot;
					}}
				/>,
			);
		});

		if (!latestSnapshot) {
			throw new Error("Expected a hook snapshot.");
		}

		await act(async () => {
			latestSnapshot!.handleRestoreTaskFromTrash("task-trash-fresh");
			// resumeTaskFromTrash is fire-and-forget (void), so flush enough
			// microtasks for the status query and startTaskSession to resolve.
			for (let i = 0; i < 10; i++) {
				await Promise.resolve();
			}
		});

		const expectedTask = expect.objectContaining({
			id: trashTask.id,
			prompt: trashTask.prompt,
			baseRef: trashTask.baseRef,
			createdAt: trashTask.createdAt,
		});
		expect(getTaskInitialStartStatus).toHaveBeenCalledWith("task-trash-fresh");
		// No durable evidence: the generic ensure would refuse, so the
		// browser skips it and lets the server-side resume create the worktree.
		expect(ensureTaskWorkspace).not.toHaveBeenCalled();
		expect(startTaskSession).toHaveBeenCalledWith(expectedTask, { resumeFromTrash: true });
	});

	it("reopens a completed task in review and puts it back in done when the session cannot resume", async () => {
		let latestSnapshot: HookSnapshot | null = null;

		useProgrammaticCardMovesMock.mockReturnValue({
			handleProgrammaticCardMoveReady: () => {},
			setRequestMoveTaskToTrashHandler: () => {},
			setRequestCompleteTaskHandler: () => {},
			tryProgrammaticCardMove: () => "unavailable",
			consumeProgrammaticCardMove: () => ({}),
			resolvePendingProgrammaticTrashMove: () => {},
			resolvePendingProgrammaticCompleteMove: () => {},
			waitForProgrammaticCardMoveAvailability: async () => {},
			resetProgrammaticCardMoves: () => {},
			requestMoveTaskToTrashWithAnimation: async () => {},
			requestCompleteTaskWithAnimation: async () => {},
			programmaticCardMoveCycle: 0,
		});

		useLinkedBacklogTaskActionsMock.mockReturnValue({
			handleCreateDependency: () => {},
			handleDeleteDependency: () => {},
			confirmMoveTaskToTrash: async () => {},
			requestMoveTaskToTrash: async () => {},
			requestCompleteTask: async () => {},
		});

		const doneTask = createTask("task-done", "Done task", 2);
		let currentBoard: BoardData = {
			columns: [
				{ id: "backlog", title: "Backlog", cards: [] },
				{ id: "in_progress", title: "In Progress", cards: [] },
				{ id: "review", title: "Review", cards: [] },
				{ id: "done", title: "Done", cards: [doneTask] },
				{ id: "trash", title: "Trash", cards: [] },
			],
			dependencies: [],
		};
		const setBoard = vi.fn<Dispatch<SetStateAction<BoardData>>>((nextBoard) => {
			currentBoard = typeof nextBoard === "function" ? nextBoard(currentBoard) : nextBoard;
		});
		const ensureTaskWorkspace = vi.fn(async () => ({
			ok: true as const,
			response: {
				ok: true as const,
				path: "/tmp/task-done",
				baseRef: "main",
				baseCommit: "abc123",
				restoredFromPreservation: true,
			},
		}));
		const startTaskSession = vi.fn(async () => ({ ok: false as const, message: "boom" }));

		await act(async () => {
			root.render(
				<HookHarness
					board={currentBoard}
					setBoard={setBoard}
					ensureTaskWorkspace={ensureTaskWorkspace}
					startTaskSession={startTaskSession}
					onSnapshot={(snapshot) => {
						latestSnapshot = snapshot;
					}}
				/>,
			);
		});

		if (!latestSnapshot) {
			throw new Error("Expected a hook snapshot.");
		}

		await act(async () => {
			latestSnapshot!.handleRestoreTaskFromTrash("task-done");
			for (let i = 0; i < 10; i++) {
				await Promise.resolve();
			}
		});

		const expectedTask = expect.objectContaining({ id: doneTask.id, prompt: doneTask.prompt });
		expect(ensureTaskWorkspace).toHaveBeenCalledWith(expectedTask);
		expect(startTaskSession).toHaveBeenCalledWith(expectedTask, { resumeFromTrash: true });
		const columnOf = (taskId: string) =>
			currentBoard.columns.find((column) => column.cards.some((card) => card.id === taskId))?.id;
		expect(columnOf("task-done")).toBe("done");
	});

	it("preserves model fields when restoring a trashed task", async () => {
		let latestSnapshot: HookSnapshot | null = null;

		useProgrammaticCardMovesMock.mockReturnValue({
			handleProgrammaticCardMoveReady: () => {},
			setRequestMoveTaskToTrashHandler: () => {},
			setRequestCompleteTaskHandler: () => {},
			tryProgrammaticCardMove: () => "unavailable",
			consumeProgrammaticCardMove: () => ({}),
			resolvePendingProgrammaticTrashMove: () => {},
			resolvePendingProgrammaticCompleteMove: () => {},
			waitForProgrammaticCardMoveAvailability: async () => {},
			resetProgrammaticCardMoves: () => {},
			requestMoveTaskToTrashWithAnimation: async () => {},
			requestCompleteTaskWithAnimation: async () => {},
			programmaticCardMoveCycle: 0,
		});

		useLinkedBacklogTaskActionsMock.mockReturnValue({
			handleCreateDependency: () => {},
			handleDeleteDependency: () => {},
			confirmMoveTaskToTrash: async () => {},
			requestMoveTaskToTrash: async () => {},
			requestCompleteTask: async () => {},
		});

		const trashTask: BoardCard = {
			id: "task-trash-model",
			title: "Trash task with model title",
			prompt: "Trash task with model",
			startInPlanMode: false,
			autoReviewEnabled: false,
			autoReviewMode: "commit",
			agentId: "codex",
			clineSettings: {
				providerId: "my-provider",
				modelId: "my-model",
			},
			baseRef: "main",
			createdAt: 2,
			updatedAt: 2,
		};
		let currentBoard: BoardData = {
			columns: [
				{ id: "backlog", title: "Backlog", cards: [] },
				{ id: "in_progress", title: "In Progress", cards: [] },
				{ id: "review", title: "Review", cards: [] },
				{ id: "trash", title: "Done", cards: [trashTask] },
			],
			dependencies: [],
		};
		const setBoard = vi.fn<Dispatch<SetStateAction<BoardData>>>((nextBoard) => {
			if (typeof nextBoard === "function") {
				currentBoard = nextBoard(currentBoard);
			} else {
				currentBoard = nextBoard;
			}
		});
		const ensureTaskWorkspace = vi.fn(async () => ({
			ok: true as const,
			response: {
				ok: true as const,
				path: "/tmp/task-trash-model",
				baseRef: "main",
				baseCommit: "abc123",
				restoredFromPreservation: false,
			},
		}));
		const startTaskSession = vi.fn(async () => ({ ok: true as const }));

		await act(async () => {
			root.render(
				<HookHarness
					board={currentBoard}
					setBoard={setBoard}
					ensureTaskWorkspace={ensureTaskWorkspace}
					startTaskSession={startTaskSession}
					onSnapshot={(snapshot) => {
						latestSnapshot = snapshot;
					}}
				/>,
			);
		});

		if (!latestSnapshot) {
			throw new Error("Expected a hook snapshot.");
		}

		await act(async () => {
			latestSnapshot!.handleRestoreTaskFromTrash("task-trash-model");
			for (let i = 0; i < 10; i++) {
				await Promise.resolve();
			}
		});

		// After restore, disableTaskAutoReview is called via setBoard updater.
		// Verify model fields survived the restore flow.
		const reviewCards = currentBoard.columns.find((col) => col.id === "review")?.cards ?? [];
		const restoredTask = reviewCards.find((card) => card.id === "task-trash-model");
		expect(restoredTask).toBeDefined();
		expect(restoredTask?.clineSettings).toEqual({
			providerId: "my-provider",
			modelId: "my-model",
		});
		expect(restoredTask?.agentId).toBe("codex");
	});

	it("ignores card selection requests for trashed tasks", async () => {
		let latestSnapshot: HookSnapshot | null = null;

		useProgrammaticCardMovesMock.mockReturnValue({
			handleProgrammaticCardMoveReady: () => {},
			setRequestMoveTaskToTrashHandler: () => {},
			setRequestCompleteTaskHandler: () => {},
			tryProgrammaticCardMove: () => "unavailable",
			consumeProgrammaticCardMove: () => ({}),
			resolvePendingProgrammaticTrashMove: () => {},
			resolvePendingProgrammaticCompleteMove: () => {},
			waitForProgrammaticCardMoveAvailability: async () => {},
			resetProgrammaticCardMoves: () => {},
			requestMoveTaskToTrashWithAnimation: async () => {},
			requestCompleteTaskWithAnimation: async () => {},
			programmaticCardMoveCycle: 0,
		});

		useLinkedBacklogTaskActionsMock.mockReturnValue({
			handleCreateDependency: () => {},
			handleDeleteDependency: () => {},
			confirmMoveTaskToTrash: async () => {},
			requestMoveTaskToTrash: async () => {},
			requestCompleteTask: async () => {},
		});

		const trashTask = createTask("task-trash", "Trash task", 2);
		const board: BoardData = {
			columns: [
				{ id: "backlog", title: "Backlog", cards: [] },
				{ id: "in_progress", title: "In Progress", cards: [] },
				{ id: "review", title: "Review", cards: [] },
				{ id: "trash", title: "Done", cards: [trashTask] },
			],
			dependencies: [],
		};
		const setSelectedTaskId = vi.fn<Dispatch<SetStateAction<string | null>>>();

		await act(async () => {
			root.render(
				<HookHarness
					board={board}
					setBoard={() => board}
					ensureTaskWorkspace={async () => ({ ok: true as const })}
					startTaskSession={async () => ({ ok: true as const })}
					setSelectedTaskIdOverride={setSelectedTaskId}
					onSnapshot={(snapshot) => {
						latestSnapshot = snapshot;
					}}
				/>,
			);
		});

		if (!latestSnapshot) {
			throw new Error("Expected a hook snapshot.");
		}

		await act(async () => {
			latestSnapshot!.handleCardSelect("task-trash");
		});

		expect(setSelectedTaskId).not.toHaveBeenCalled();
	});

	it("bounds clear-trash cleanup concurrency while still cleaning up every task", async () => {
		let latestSnapshot: HookSnapshot | null = null;

		useProgrammaticCardMovesMock.mockReturnValue({
			handleProgrammaticCardMoveReady: () => {},
			setRequestMoveTaskToTrashHandler: () => {},
			setRequestCompleteTaskHandler: () => {},
			tryProgrammaticCardMove: () => "unavailable",
			consumeProgrammaticCardMove: () => ({}),
			resolvePendingProgrammaticTrashMove: () => {},
			resolvePendingProgrammaticCompleteMove: () => {},
			waitForProgrammaticCardMoveAvailability: async () => {},
			resetProgrammaticCardMoves: () => {},
			requestMoveTaskToTrashWithAnimation: async () => {},
			requestCompleteTaskWithAnimation: async () => {},
			programmaticCardMoveCycle: 0,
		});

		useLinkedBacklogTaskActionsMock.mockReturnValue({
			handleCreateDependency: () => {},
			handleDeleteDependency: () => {},
			confirmMoveTaskToTrash: async () => {},
			requestMoveTaskToTrash: async () => {},
			requestCompleteTask: async () => {},
		});

		const trashTaskCount = 25;
		const trashTasks = Array.from({ length: trashTaskCount }, (_, index) =>
			createTask(`task-trash-${index}`, `Trash task ${index}`, index + 1),
		);
		const board: BoardData = {
			columns: [
				{ id: "backlog", title: "Backlog", cards: [] },
				{ id: "in_progress", title: "In Progress", cards: [] },
				{ id: "review", title: "Review", cards: [] },
				{ id: "trash", title: "Done", cards: trashTasks },
			],
			dependencies: [],
		};

		// Track how many per-task cleanup chains (stop -> cleanup) run at once.
		let inFlight = 0;
		let maxInFlight = 0;
		const stopTaskSession = vi.fn(async (_taskId: string) => {
			inFlight += 1;
			maxInFlight = Math.max(maxInFlight, inFlight);
			await Promise.resolve();
		});
		const cleanupTaskWorkspace = vi.fn(async (_taskId: string) => {
			await Promise.resolve();
			inFlight -= 1;
			return null;
		});

		await act(async () => {
			root.render(
				<HookHarness
					board={board}
					setBoard={() => board}
					ensureTaskWorkspace={async () => ({ ok: true as const })}
					startTaskSession={async () => ({ ok: true as const })}
					stopTaskSession={stopTaskSession}
					cleanupTaskWorkspace={cleanupTaskWorkspace}
					onSnapshot={(snapshot) => {
						latestSnapshot = snapshot;
					}}
				/>,
			);
		});

		if (!latestSnapshot) {
			throw new Error("Expected a hook snapshot.");
		}

		await act(async () => {
			latestSnapshot!.handleConfirmClearTrash();
		});

		expect(stopTaskSession).toHaveBeenCalledTimes(trashTaskCount);
		expect(cleanupTaskWorkspace).toHaveBeenCalledTimes(trashTaskCount);
		expect(maxInFlight).toBeGreaterThan(0);
		expect(maxInFlight).toBeLessThanOrEqual(4);
		for (const task of trashTasks) {
			expect(stopTaskSession).toHaveBeenCalledWith(task.id);
			expect(cleanupTaskWorkspace).toHaveBeenCalledWith(task.id);
		}
	});
});
