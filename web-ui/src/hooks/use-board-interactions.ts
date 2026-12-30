import type { DropResult } from "@hello-pangea/dnd";
import pLimit from "p-limit";
import type { Dispatch, SetStateAction } from "react";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { notifyError, showAppToast } from "@/components/app-toaster";
import type { TaskGitAction } from "@/git-actions/build-task-git-action-prompt";
import { useLinkedBacklogTaskActions } from "@/hooks/use-linked-backlog-task-actions";
import { useProgrammaticCardMoves } from "@/hooks/use-programmatic-card-moves";
import { useReviewAutoActions } from "@/hooks/use-review-auto-actions";
import type { UseTaskSessionsResult } from "@/hooks/use-task-sessions";
import { fetchTaskDependentsUnlock, requestTaskWorkspaceMaintenance } from "@/runtime/task-delivery";
import { returnQueuedTaskToBacklog } from "@/runtime/task-queue";
import type {
	RuntimeAgentId,
	RuntimeTaskDependentsUnlock,
	RuntimeTaskInitialStartStage,
	RuntimeTaskSessionSummary,
	RuntimeTaskWorkspaceInfoResponse,
	RuntimeWorktreeDeleteResponse,
} from "@/runtime/types";
import {
	applyDragResult,
	clearColumnTasks,
	disableTaskAutoReview,
	findCardSelection,
	getTaskColumnId,
	moveTaskToColumn,
	updateTask,
} from "@/state/board-state";
import { canReturnQueuedTaskToBacklog, isTaskSessionRunning } from "@/state/drag-rules";
import { clearTaskWorkspaceInfo, setTaskWorkspaceInfo } from "@/stores/workspace-metadata-store";
import type { SendTerminalInputOptions } from "@/terminal/terminal-input";
import type { BoardCard, BoardColumnId, BoardData } from "@/types";
import { resolveTaskAutoReviewMode } from "@/types";
import {
	getBrowserNotificationPermission,
	hasPromptedForBrowserNotificationPermission,
	requestBrowserNotificationPermission,
} from "@/utils/notification-permission";
import { computePrLifecycleGatedTaskIds } from "@/utils/pr-tracking";

// Clearing the Done column fires stopTaskSession + cleanupTaskWorkspace per task.
// The tRPC client batches same-tick calls into one request, so an unbounded
// Promise.all makes the server run every stop/worktree-delete concurrently —
// with a large column that means 100+ simultaneous git operations against the
// shared repo, which can freeze or crash the runtime. Bound the fan-out instead.
const CLEAR_TRASH_CLEANUP_CONCURRENCY = 4;

// UPD-1.3: live preparation stage refresh cadence while a start is in flight.
const INITIAL_START_STAGE_POLL_INTERVAL_MS = 500;

interface TaskGitActionLoadingStateLike {
	commitSource: string | null;
	prSource: string | null;
}

interface SelectedBoardCard {
	card: BoardCard;
	column: {
		id: BoardColumnId;
	};
}

interface PendingProgrammaticStartMoveCompletion {
	resolve: (started: boolean) => void;
	timeoutId: number;
}

interface UseBoardInteractionsInput {
	board: BoardData;
	setBoard: Dispatch<SetStateAction<BoardData>>;
	sessions: Record<string, RuntimeTaskSessionSummary>;
	setSessions: Dispatch<SetStateAction<Record<string, RuntimeTaskSessionSummary>>>;
	selectedCard: SelectedBoardCard | null;
	selectedTaskId: string | null;
	currentProjectId: string | null;
	setSelectedTaskId: Dispatch<SetStateAction<string | null>>;
	setIsClearTrashDialogOpen: Dispatch<SetStateAction<boolean>>;
	setIsGitHistoryOpen: Dispatch<SetStateAction<boolean>>;
	stopTaskSession: (taskId: string) => Promise<void>;
	cleanupTaskWorkspace: (taskId: string) => Promise<RuntimeWorktreeDeleteResponse | null>;
	ensureTaskWorkspace: UseTaskSessionsResult["ensureTaskWorkspace"];
	/** UPD-0: server-derived initial-start preparation status (fresh-task gate). */
	getTaskInitialStartStatus: UseTaskSessionsResult["getTaskInitialStartStatus"];
	startTaskSession: UseTaskSessionsResult["startTaskSession"];
	fetchTaskWorkspaceInfo: (task: BoardCard) => Promise<RuntimeTaskWorkspaceInfoResponse | null>;
	sendTaskSessionInput: (
		taskId: string,
		input: string,
		options?: SendTerminalInputOptions,
	) => Promise<{ ok: boolean; message?: string }>;
	/** Native Cline chat send used to resume a paused In Progress session. */
	sendTaskChatMessage: UseTaskSessionsResult["sendTaskChatMessage"];
	readyForReviewNotificationsEnabled: boolean;
	taskGitActionLoadingByTaskId: Record<string, TaskGitActionLoadingStateLike>;
	runAutoReviewGitAction: (taskId: string, action: TaskGitAction) => Promise<boolean>;
	/** B-8: deterministic delivery is enabled, so a delivery receipt (not a clean tree) completes a task. */
	deterministicDeliveryEnabled?: boolean;
	/** B-9.5: backend task dispatch is enabled, so completed tasks queue their dependents for the backend queue. */
	backendTaskDispatchEnabled?: boolean;
	/**
	 * The workspace's selected agent: resolves an unset card agentId for the
	 * PR lifecycle gate (the comments half only serves Cline, Pi, OpenCode, and Vibe tasks).
	 */
	selectedAgentId?: RuntimeAgentId | null;
}

export interface UseBoardInteractionsResult {
	handleProgrammaticCardMoveReady: ReturnType<typeof useProgrammaticCardMoves>["handleProgrammaticCardMoveReady"];
	confirmMoveTaskToTrash: (task: BoardCard, currentBoard?: BoardData) => Promise<void>;
	handleCreateDependency: (fromTaskId: string, toTaskId: string) => void;
	handleDeleteDependency: (dependencyId: string) => void;
	handleDragEnd: (result: DropResult, options?: { selectDroppedTask?: boolean }) => void;
	handleStartTask: (taskId: string) => void;
	/** Sends "Resume" to a paused In Progress task's chat to continue its workload. */
	handleResumeTask: (taskId: string) => void;
	handleStartAllBacklogTasks: (taskIds?: string[]) => void;
	handleDetailTaskDragEnd: (result: DropResult) => void;
	handleCardSelect: (taskId: string) => void;
	handleMoveToTrash: () => void;
	handleMoveReviewCardToTrash: (taskId: string) => void;
	handleCompleteTask: () => void;
	handleCompleteReviewCard: (taskId: string) => void;
	handleRestoreTaskFromTrash: (taskId: string) => void;
	handleCancelAutomaticTaskAction: (taskId: string) => void;
	handleOpenClearTrash: () => void;
	handleConfirmClearTrash: () => void;
	handleAddReviewComments: (taskId: string, text: string) => Promise<void>;
	handleSendReviewComments: (taskId: string, text: string) => Promise<void>;
	moveToTrashLoadingById: Record<string, boolean>;
	completeTaskLoadingById: Record<string, boolean>;
	/** UPD-1.3: live initial-start preparation stage per task while a start is in flight. */
	initialStartStageByTaskId: Record<string, RuntimeTaskInitialStartStage>;
	trashTaskCount: number;
}

export function useBoardInteractions({
	board,
	setBoard,
	sessions,
	setSessions,
	selectedCard,
	selectedTaskId,
	currentProjectId,
	setSelectedTaskId,
	setIsClearTrashDialogOpen,
	setIsGitHistoryOpen,
	stopTaskSession,
	cleanupTaskWorkspace,
	ensureTaskWorkspace,
	getTaskInitialStartStatus,
	startTaskSession,
	fetchTaskWorkspaceInfo,
	sendTaskSessionInput,
	sendTaskChatMessage,
	readyForReviewNotificationsEnabled,
	taskGitActionLoadingByTaskId,
	runAutoReviewGitAction,
	deterministicDeliveryEnabled = false,
	backendTaskDispatchEnabled = false,
	selectedAgentId = null,
}: UseBoardInteractionsInput): UseBoardInteractionsResult {
	const previousSessionsRef = useRef<Record<string, RuntimeTaskSessionSummary>>({});
	const notificationPermissionPromptInFlightRef = useRef(false);
	const moveToTrashLoadingByIdRef = useRef<Record<string, true>>({});
	const completeTaskLoadingByIdRef = useRef<Record<string, true>>({});
	const pendingProgrammaticStartMoveCompletionByTaskIdRef = useRef<
		Record<string, PendingProgrammaticStartMoveCompletion>
	>({});
	const [moveToTrashLoadingById, setMoveToTrashLoadingById] = useState<Record<string, boolean>>({});
	const [completeTaskLoadingById, setCompleteTaskLoadingById] = useState<Record<string, boolean>>({});
	// UPD-1.3: live preparation stage per task, driven by the server's
	// UPD-0 status query (also the reconnect/reload snapshot). Cleared when
	// the start settles; never derived from local heuristics.
	const [initialStartStageByTaskId, setInitialStartStageByTaskId] = useState<
		Record<string, RuntimeTaskInitialStartStage>
	>({});
	const inFlightStartTaskIdsRef = useRef<Set<string>>(new Set());
	const {
		handleProgrammaticCardMoveReady,
		setRequestMoveTaskToTrashHandler,
		setRequestCompleteTaskHandler,
		tryProgrammaticCardMove,
		consumeProgrammaticCardMove,
		resolvePendingProgrammaticTrashMove,
		resolvePendingProgrammaticCompleteMove,
		waitForProgrammaticCardMoveAvailability,
		resetProgrammaticCardMoves,
		requestMoveTaskToTrashWithAnimation,
		requestCompleteTaskWithAnimation,
		programmaticCardMoveCycle,
	} = useProgrammaticCardMoves();

	const resolvePendingProgrammaticStartMove = useCallback((taskId: string, started: boolean) => {
		const pending = pendingProgrammaticStartMoveCompletionByTaskIdRef.current[taskId];
		if (!pending) {
			return;
		}
		window.clearTimeout(pending.timeoutId);
		delete pendingProgrammaticStartMoveCompletionByTaskIdRef.current[taskId];
		pending.resolve(started);
	}, []);

	const getPrimaryBoardTaskElement = useCallback((taskId: string): HTMLElement | null => {
		const boardElement = document.querySelector<HTMLElement>(".kb-board");
		if (!boardElement) {
			return null;
		}
		for (const element of boardElement.querySelectorAll<HTMLElement>("[data-task-id]")) {
			if (element.dataset.taskId === taskId) {
				return element;
			}
		}
		return null;
	}, []);

	const waitForBacklogCardHeightToSettle = useCallback(
		async (taskId: string): Promise<void> => {
			if (!getPrimaryBoardTaskElement(taskId)) {
				return;
			}

			await new Promise<void>((resolve) => {
				let previousHeight = 0;
				let stableFrameCount = 0;
				let framesRemaining = 8;

				const measure = () => {
					const cardElement = getPrimaryBoardTaskElement(taskId);
					const nextHeight = cardElement?.getBoundingClientRect().height ?? 0;
					if (nextHeight > 0 && previousHeight > 0 && Math.abs(nextHeight - previousHeight) < 0.5) {
						stableFrameCount += 1;
					} else {
						stableFrameCount = 0;
					}
					previousHeight = nextHeight;

					if (stableFrameCount >= 1 || framesRemaining <= 0) {
						resolve();
						return;
					}

					framesRemaining -= 1;
					window.requestAnimationFrame(measure);
				};

				window.requestAnimationFrame(measure);
			});
		},
		[getPrimaryBoardTaskElement],
	);

	const setTaskMoveToTrashLoading = useCallback((taskId: string, isLoading: boolean) => {
		if (isLoading) {
			moveToTrashLoadingByIdRef.current[taskId] = true;
			setMoveToTrashLoadingById((current) => {
				if (current[taskId]) {
					return current;
				}
				return {
					...current,
					[taskId]: true,
				};
			});
			return;
		}

		delete moveToTrashLoadingByIdRef.current[taskId];
		setMoveToTrashLoadingById((current) => {
			if (!current[taskId]) {
				return current;
			}
			const next = { ...current };
			delete next[taskId];
			return next;
		});
	}, []);

	const setTaskCompleteLoading = useCallback((taskId: string, isLoading: boolean) => {
		if (isLoading) {
			completeTaskLoadingByIdRef.current[taskId] = true;
			setCompleteTaskLoadingById((current) => {
				if (current[taskId]) {
					return current;
				}
				return {
					...current,
					[taskId]: true,
				};
			});
			return;
		}

		delete completeTaskLoadingByIdRef.current[taskId];
		setCompleteTaskLoadingById((current) => {
			if (!current[taskId]) {
				return current;
			}
			const next = { ...current };
			delete next[taskId];
			return next;
		});
	}, []);

	const handleAddReviewComments = useCallback(
		async (taskId: string, text: string) => {
			const typed = await sendTaskSessionInput(taskId, text, { appendNewline: false, mode: "paste" });
			if (!typed.ok) {
				showAppToast({
					intent: "danger",
					icon: "warning-sign",
					message: typed.message ?? "Could not add review comments to the task session.",
					timeout: 7000,
				});
			}
		},
		[sendTaskSessionInput],
	);

	const handleSendReviewComments = useCallback(
		async (taskId: string, text: string) => {
			const typed = await sendTaskSessionInput(taskId, text, { appendNewline: false, mode: "paste" });
			if (!typed.ok) {
				showAppToast({
					intent: "danger",
					icon: "warning-sign",
					message: typed.message ?? "Could not send review comments to the task session.",
					timeout: 7000,
				});
				return;
			}
			await new Promise<void>((resolve) => {
				setTimeout(resolve, 200);
			});
			const submitted = await sendTaskSessionInput(taskId, "\r", { appendNewline: false });
			if (!submitted.ok) {
				showAppToast({
					intent: "danger",
					icon: "warning-sign",
					message: submitted.message ?? "Could not submit review comments to the task session.",
					timeout: 7000,
				});
			}
		},
		[sendTaskSessionInput],
	);

	const trashTaskIds = useMemo(() => {
		const trashColumn = board.columns.find((column) => column.id === "trash");
		return trashColumn ? trashColumn.cards.map((card) => card.id) : [];
	}, [board.columns]);
	const trashTaskCount = trashTaskIds.length;

	const maybeRequestNotificationPermissionForTaskStart = useCallback(() => {
		const shouldPromptForNotificationPermission =
			readyForReviewNotificationsEnabled &&
			getBrowserNotificationPermission() === "default" &&
			!hasPromptedForBrowserNotificationPermission() &&
			!notificationPermissionPromptInFlightRef.current;
		if (!shouldPromptForNotificationPermission) {
			return;
		}
		notificationPermissionPromptInFlightRef.current = true;
		void requestBrowserNotificationPermission().finally(() => {
			notificationPermissionPromptInFlightRef.current = false;
		});
	}, [readyForReviewNotificationsEnabled]);

	const kickoffTaskInProgress = useCallback(
		async (
			task: BoardCard,
			taskId: string,
			fromColumnId: BoardColumnId,
			options?: { optimisticMove?: boolean },
		): Promise<boolean> => {
			const optimisticMove = options?.optimisticMove ?? true;
			// UPD-1.3: a second start submission while a preparation is in
			// flight (e.g. a double click before the card re-renders) is a no-op.
			if (inFlightStartTaskIdsRef.current.has(taskId)) {
				return false;
			}
			inFlightStartTaskIdsRef.current.add(taskId);
			const setInitialStartStage = (stage: RuntimeTaskInitialStartStage | null) => {
				setInitialStartStageByTaskId((current) => {
					if (stage === null) {
						if (!Object.hasOwn(current, taskId)) {
							return current;
						}
						const next = { ...current };
						delete next[taskId];
						return next;
					}
					if (current[taskId] === stage) {
						return current;
					}
					return { ...current, [taskId]: stage };
				});
			};
			let stagePollTimerId: number | null = null;
			let isStartSettled = false;
			try {
				// UPD-0.6: fresh, unstarted tasks (no existing worktree and no fixed
				// initial baseline, per the server's durable record) skip the eager
				// ensure so runtime.startTaskSession owns worktree creation at the
				// post-refresh SHA. An eager ensure would materialize a stale
				// worktree ahead of the base refresh and defeat it. Tasks with an
				// existing worktree or a fixed baseline keep the pre-start ensure;
				// a failed status query falls back to the conservative behavior.
				const initialStartStatus = await getTaskInitialStartStatus(taskId);
				const isFreshUnstartedTask =
					initialStartStatus?.ok && initialStartStatus.initialStartBaselineFixed === false;
				// UPD-1.3: while a fresh task is preparing, mirror the server's
				// live preparation stage on the card. The status query doubles as
				// the reconnect/reload snapshot; no local heuristic drives it.
				if (isFreshUnstartedTask && initialStartStatus) {
					if (initialStartStatus.stage !== "idle") {
						setInitialStartStage(initialStartStatus.stage);
					}
					stagePollTimerId = window.setInterval(() => {
						void getTaskInitialStartStatus(taskId).then((status) => {
							// A poll that resolves after the start settled must not
							// resurrect the chip (it would never be cleared).
							if (!isStartSettled && status?.ok && status.stage !== "idle") {
								setInitialStartStage(status.stage);
							}
						});
					}, INITIAL_START_STAGE_POLL_INTERVAL_MS);
				}
				if (!isFreshUnstartedTask) {
					const ensured = await ensureTaskWorkspace(task);
					if (!ensured.ok) {
						notifyError(ensured.message ?? "Could not set up task workspace.");
						if (optimisticMove) {
							setBoard((currentBoard) => {
								const currentColumnId = getTaskColumnId(currentBoard, taskId);
								if (currentColumnId !== "in_progress") {
									return currentBoard;
								}
								const reverted = moveTaskToColumn(currentBoard, taskId, fromColumnId);
								return reverted.moved ? reverted.board : currentBoard;
							});
						}
						return false;
					}
					if (ensured.response?.warning) {
						showAppToast({
							intent: "warning",
							icon: "warning-sign",
							message: ensured.response.warning,
							timeout: 7000,
						});
					}
					if (selectedTaskId === taskId) {
						if (ensured.response) {
							setTaskWorkspaceInfo({
								taskId,
								path: ensured.response.path,
								exists: true,
								baseRef: ensured.response.baseRef,
								branch: null,
								isDetached: true,
								headCommit: ensured.response.baseCommit,
							});
						}
						const infoAfterEnsure = await fetchTaskWorkspaceInfo(task);
						if (infoAfterEnsure) {
							setTaskWorkspaceInfo(infoAfterEnsure);
						}
					}
				}
				const started = await startTaskSession(task);
				if (started.initialStart?.stage) {
					setInitialStartStage(started.initialStart.stage);
				}
				if (!started.ok) {
					notifyError(started.message ?? "Could not start task session.");
					if (optimisticMove) {
						setBoard((currentBoard) => {
							const currentColumnId = getTaskColumnId(currentBoard, taskId);
							if (currentColumnId !== "in_progress") {
								return currentBoard;
							}
							const reverted = moveTaskToColumn(currentBoard, taskId, fromColumnId);
							return reverted.moved ? reverted.board : currentBoard;
						});
					}
					return false;
				}
				if (!optimisticMove) {
					setBoard((currentBoard) => {
						const currentColumnId = getTaskColumnId(currentBoard, taskId);
						if (currentColumnId !== fromColumnId) {
							return currentBoard;
						}
						const moved = moveTaskToColumn(currentBoard, taskId, "in_progress", { insertAtTop: true });
						return moved.moved ? moved.board : currentBoard;
					});
				}
				return true;
			} finally {
				isStartSettled = true;
				if (stagePollTimerId !== null) {
					window.clearInterval(stagePollTimerId);
				}
				setInitialStartStage(null);
				inFlightStartTaskIdsRef.current.delete(taskId);
			}
		},
		[
			ensureTaskWorkspace,
			fetchTaskWorkspaceInfo,
			getTaskInitialStartStatus,
			selectedTaskId,
			setBoard,
			startTaskSession,
		],
	);

	const startBacklogTaskImmediately = useCallback(
		async (task: BoardCard): Promise<boolean> => {
			const selection = findCardSelection(board, task.id);
			if (selection?.column.id !== "backlog") {
				return false;
			}

			setBoard((currentBoard) => {
				const currentSelection = findCardSelection(currentBoard, task.id);
				if (currentSelection?.column.id !== "backlog") {
					return currentBoard;
				}
				const moved = moveTaskToColumn(currentBoard, task.id, "in_progress", { insertAtTop: true });
				return moved.moved ? moved.board : currentBoard;
			});

			return kickoffTaskInProgress(task, task.id, "backlog", {
				optimisticMove: true,
			});
		},
		[board, kickoffTaskInProgress, setBoard],
	);

	const startBacklogTaskWithAnimation = useCallback(
		async (task: BoardCard): Promise<boolean> => {
			if (selectedCard) {
				return startBacklogTaskImmediately(task);
			}

			await waitForBacklogCardHeightToSettle(task.id);

			const programmaticMoveAttempt = tryProgrammaticCardMove(task.id, "backlog", "in_progress");
			if (programmaticMoveAttempt === "blocked") {
				await waitForProgrammaticCardMoveAvailability();
				return startBacklogTaskWithAnimation(task);
			}
			if (programmaticMoveAttempt === "unavailable") {
				return kickoffTaskInProgress(task, task.id, "backlog", {
					optimisticMove: false,
				});
			}

			let resolveCompletion: ((started: boolean) => void) | null = null;
			const completionPromise = new Promise<boolean>((resolve) => {
				resolveCompletion = resolve;
			});
			const timeoutId = window.setTimeout(() => {
				resolvePendingProgrammaticStartMove(task.id, false);
			}, 5000);
			pendingProgrammaticStartMoveCompletionByTaskIdRef.current[task.id] = {
				resolve: (started) => {
					resolveCompletion?.(started);
					resolveCompletion = null;
				},
				timeoutId,
			};
			return completionPromise;
		},
		[
			kickoffTaskInProgress,
			resolvePendingProgrammaticStartMove,
			selectedCard,
			startBacklogTaskImmediately,
			tryProgrammaticCardMove,
			waitForBacklogCardHeightToSettle,
			waitForProgrammaticCardMoveAvailability,
		],
	);

	useEffect(() => {
		setBoard((currentBoard) => {
			let nextBoard = currentBoard;
			const previousSessions = previousSessionsRef.current;
			for (const summary of Object.values(sessions)) {
				const previous = previousSessions[summary.taskId];
				if (previous && previous.updatedAt > summary.updatedAt) {
					continue;
				}
				const columnId = getTaskColumnId(nextBoard, summary.taskId);
				// A session can be restored or launched while the board snapshot still
				// has its card in Backlog. Keep the board in sync with the live session
				// so the task remains visible and can be opened or controlled.
				if (
					summary.state === "running" &&
					(summary.agentId === "cline" || summary.pid !== null) &&
					columnId === "backlog"
				) {
					const moved = moveTaskToColumn(nextBoard, summary.taskId, "in_progress", { insertAtTop: true });
					if (moved.moved) {
						nextBoard = moved.board;
					}
					continue;
				}
				if (summary.state === "awaiting_review" && columnId === "in_progress") {
					const programmaticMoveAttempt = tryProgrammaticCardMove(summary.taskId, columnId, "review");
					if (programmaticMoveAttempt === "started" || programmaticMoveAttempt === "blocked") {
						continue;
					}
					const moved = moveTaskToColumn(nextBoard, summary.taskId, "review", { insertAtTop: true });
					if (moved.moved) {
						nextBoard = moved.board;
					}
					continue;
				}
				if ((summary.state === "running" || summary.state === "paused") && columnId === "review") {
					const programmaticMoveAttempt = tryProgrammaticCardMove(summary.taskId, columnId, "in_progress", {
						skipKickoff: true,
					});
					if (programmaticMoveAttempt === "started" || programmaticMoveAttempt === "blocked") {
						continue;
					}
					const moved = moveTaskToColumn(nextBoard, summary.taskId, "in_progress", { insertAtTop: true });
					if (moved.moved) {
						nextBoard = moved.board;
					}
				}
				// B-5: an interrupted session leaves its card where it is (matching
				// the runtime's shutdown handling); its work is preserved, not
				// discarded, so it never moves to Trash automatically.
			}
			previousSessionsRef.current = { ...sessions };
			return nextBoard;
		});
	}, [programmaticCardMoveCycle, sessions, setBoard, tryProgrammaticCardMove]);

	const checkDependentsUnlock = useCallback(
		async (taskId: string): Promise<RuntimeTaskDependentsUnlock> =>
			currentProjectId
				? await fetchTaskDependentsUnlock(currentProjectId, taskId)
				: { allowed: false, reason: "No active project." },
		[currentProjectId],
	);

	const handleTaskCompleted = useCallback(
		(_taskId: string) => {
			// B-5.7: a delivered task's worktree is disposed by runtime maintenance.
			if (deterministicDeliveryEnabled && currentProjectId) {
				void requestTaskWorkspaceMaintenance(currentProjectId);
			}
		},
		[currentProjectId, deterministicDeliveryEnabled],
	);

	const {
		confirmMoveTaskToTrash,
		handleCreateDependency,
		handleDeleteDependency,
		requestMoveTaskToTrash,
		requestCompleteTask,
	} = useLinkedBacklogTaskActions({
		board,
		setBoard,
		setSelectedTaskId,
		stopTaskSession,
		cleanupTaskWorkspace,
		maybeRequestNotificationPermissionForTaskStart,
		kickoffTaskInProgress,
		startBacklogTaskWithAnimation,
		waitForBacklogStartAnimationAvailability: waitForProgrammaticCardMoveAvailability,
		checkDependentsUnlock,
		isBackendTaskDispatchEnabled: backendTaskDispatchEnabled,
		onTaskCompleted: handleTaskCompleted,
	});

	useEffect(() => {
		setRequestMoveTaskToTrashHandler(requestMoveTaskToTrash);
	}, [requestMoveTaskToTrash, setRequestMoveTaskToTrashHandler]);

	useEffect(() => {
		setRequestCompleteTaskHandler(requestCompleteTask);
	}, [requestCompleteTask, setRequestCompleteTaskHandler]);

	// PRTRACK-1: the shared lifecycle gate — legacy automatic completion is
	// skipped for tasks whose linked PR workflow is owned by an installed
	// enabled consumer (both consumers are always installed; the comments
	// half only owns Cline, Pi, OpenCode, and Vibe tasks).
	const prCompletionGatedTaskIds = useMemo(
		() => computePrLifecycleGatedTaskIds(board, selectedAgentId),
		[board, selectedAgentId],
	);

	useReviewAutoActions({
		board,
		taskGitActionLoadingByTaskId,
		runAutoReviewGitAction,
		requestCompleteTask: requestCompleteTaskWithAnimation,
		completeOnGitActionSuccess: deterministicDeliveryEnabled,
		prCompletionGatedTaskIds,
		resetKey: currentProjectId,
		taskSessions: sessions,
	});

	// Reopens a discarded (trash) or completed (done) task in Review: recreate
	// its worktree (from preserved work if it was removed) and resume its agent
	// session with the prior history. A failure puts the card back where it was.
	const reopenTaskInReview = useCallback(
		async (
			task: BoardCard,
			taskId: string,
			options: { fromColumnId: BoardColumnId; optimisticMoveApplied?: boolean },
		): Promise<void> => {
			const revertOptimisticMove = () => {
				if (!options.optimisticMoveApplied) {
					return;
				}
				setBoard((currentBoard) => {
					const currentColumnId = getTaskColumnId(currentBoard, taskId);
					if (currentColumnId !== "review") {
						return currentBoard;
					}
					const reverted = moveTaskToColumn(currentBoard, taskId, options.fromColumnId, {
						insertAtTop: true,
					});
					return reverted.moved ? reverted.board : currentBoard;
				});
			};
			// UPD-0: a reopened task without durable evidence (worktree, prepared
			// baseline, preservation, saved patch, delivery receipt) is refused
			// by the generic ensure ("start the task to create its worktree"),
			// which is not actionable for a card already leaving trash/done.
			// Skip the ensure and let the server-side start (a trash resume,
			// which never refreshes the base) own worktree creation. A failed
			// status query keeps the conservative ensure-first behavior.
			const initialStartStatus = await getTaskInitialStartStatus(taskId);
			const isFreshUnreopenedTask = initialStartStatus?.ok && initialStartStatus.initialStartBaselineFixed === false;
			if (!isFreshUnreopenedTask) {
				const ensured = await ensureTaskWorkspace(task);
				if (!ensured.ok) {
					notifyError(ensured.message ?? "Could not set up task workspace.");
					revertOptimisticMove();
					return;
				}
				if (ensured.response?.warning) {
					showAppToast({
						intent: "warning",
						icon: "warning-sign",
						message: ensured.response.warning,
						timeout: 7000,
					});
				}
			}
			const resumed = await startTaskSession(task, { resumeFromTrash: true });
			if (resumed.ok) {
				setBoard((currentBoard) => {
					const disabledAutoReview = disableTaskAutoReview(currentBoard, taskId);
					return disabledAutoReview.updated ? disabledAutoReview.board : currentBoard;
				});
				return;
			}

			notifyError(resumed.message ?? "Could not resume task session.");
			revertOptimisticMove();
		},
		[ensureTaskWorkspace, getTaskInitialStartStatus, setBoard, startTaskSession],
	);

	const handleDragEnd = useCallback(
		(result: DropResult, options?: { selectDroppedTask?: boolean }) => {
			if (options?.selectDroppedTask && result.type.startsWith("CARD") && result.destination) {
				setSelectedTaskId(result.draggableId);
			}
			const { behavior: programmaticMoveBehavior, programmaticCardMoveInFlight } = consumeProgrammaticCardMove(
				result.draggableId,
			);

			const applied = applyDragResult(board, result, {
				programmaticCardMoveInFlight,
				isTaskSessionRunning: isTaskSessionRunning(sessions[result.draggableId]),
				canReturnTaskToBacklog: canReturnQueuedTaskToBacklog(sessions[result.draggableId]),
			});

			const moveEvent = applied.moveEvent;
			if (!moveEvent) {
				resolvePendingProgrammaticStartMove(result.draggableId, false);
				setBoard(applied.board);
				return;
			}

			if (moveEvent.toColumnId === "backlog" && moveEvent.fromColumnId === "in_progress") {
				if (!currentProjectId) return;
				void returnQueuedTaskToBacklog(currentProjectId, moveEvent.taskId)
					.then((response) => {
						if (!response.ok) throw new Error(response.error ?? "Could not return task to Backlog.");
						setSessions((current) => {
							const next = { ...current };
							delete next[moveEvent.taskId];
							return next;
						});
						clearTaskWorkspaceInfo(moveEvent.taskId);
						setBoard((current) => moveTaskToColumn(current, moveEvent.taskId, "backlog").board);
					})
					.catch((error: unknown) => notifyError(error instanceof Error ? error.message : String(error)));
				return;
			}

			if (moveEvent.toColumnId === "trash") {
				setBoard(applied.board);
				const requestPromise = requestMoveTaskToTrash(moveEvent.taskId, moveEvent.fromColumnId, {
					optimisticMoveApplied: true,
					skipWorkingChangeWarning: programmaticMoveBehavior?.skipWorkingChangeWarning,
				});
				void requestPromise.finally(() => {
					resolvePendingProgrammaticTrashMove(moveEvent.taskId);
				});
				return;
			}

			if (moveEvent.toColumnId === "done") {
				setBoard(applied.board);
				const completeRequestPromise = requestCompleteTask(moveEvent.taskId, moveEvent.fromColumnId, {
					optimisticMoveApplied: true,
					skipWorkingChangeWarning: programmaticMoveBehavior?.skipWorkingChangeWarning,
				});
				void completeRequestPromise.finally(() => {
					resolvePendingProgrammaticCompleteMove(moveEvent.taskId);
				});
				return;
			}

			if (
				(moveEvent.fromColumnId === "trash" || moveEvent.fromColumnId === "done") &&
				moveEvent.toColumnId === "review"
			) {
				setBoard(applied.board);
				const movedSelection = findCardSelection(applied.board, moveEvent.taskId);
				if (!movedSelection) {
					return;
				}
				void reopenTaskInReview(movedSelection.card, moveEvent.taskId, {
					fromColumnId: moveEvent.fromColumnId,
					optimisticMoveApplied: true,
				});
				return;
			}

			setBoard(applied.board);

			if (
				moveEvent.toColumnId === "in_progress" &&
				moveEvent.fromColumnId === "backlog" &&
				!programmaticMoveBehavior?.skipKickoff
			) {
				maybeRequestNotificationPermissionForTaskStart();
				const movedSelection = findCardSelection(applied.board, moveEvent.taskId);
				if (movedSelection) {
					void kickoffTaskInProgress(movedSelection.card, moveEvent.taskId, moveEvent.fromColumnId)
						.then((started) => {
							resolvePendingProgrammaticStartMove(moveEvent.taskId, started);
						})
						.catch(() => {
							resolvePendingProgrammaticStartMove(moveEvent.taskId, false);
						});
					return;
				}
				resolvePendingProgrammaticStartMove(moveEvent.taskId, false);
				return;
			}
			resolvePendingProgrammaticStartMove(moveEvent.taskId, false);
		},
		[
			board,
			currentProjectId,
			setSessions,
			consumeProgrammaticCardMove,
			kickoffTaskInProgress,
			maybeRequestNotificationPermissionForTaskStart,
			requestCompleteTask,
			requestMoveTaskToTrash,
			reopenTaskInReview,
			resolvePendingProgrammaticCompleteMove,
			resolvePendingProgrammaticStartMove,
			resolvePendingProgrammaticTrashMove,
			sessions,
			setBoard,
			setSelectedTaskId,
		],
	);

	const handleStartTask = useCallback(
		(taskId: string) => {
			const selection = findCardSelection(board, taskId);
			if (selection?.column.id !== "backlog") {
				return;
			}
			maybeRequestNotificationPermissionForTaskStart();
			void startBacklogTaskWithAnimation(selection.card);
		},
		[board, maybeRequestNotificationPermissionForTaskStart, startBacklogTaskWithAnimation],
	);

	const handleResumeTask = useCallback(
		(taskId: string) => {
			// Send Pi's Resume through tRPC so it takes the normal model-capacity path.
			const sendResume =
				sessions[taskId]?.agentId === "pi"
					? sendTaskSessionInput(taskId, "Resume\r", { appendNewline: false, preferTerminal: false })
					: sendTaskChatMessage(taskId, "Resume");
			void sendResume.then((result) => {
				if (!result.ok) {
					notifyError(result.message ?? "Could not resume task session.");
				}
			});
		},
		[sendTaskChatMessage, sendTaskSessionInput, sessions],
	);

	const handleStartAllBacklogTasks = useCallback(
		(taskIds?: string[]) => {
			const requestedTaskIds =
				taskIds ?? board.columns.find((column) => column.id === "backlog")?.cards.map((card) => card.id) ?? [];
			if (requestedTaskIds.length === 0) {
				return;
			}

			let nextBoard = board;
			const pendingStarts: BoardCard[] = [];
			const startedTaskIds = new Set<string>();

			for (const taskId of requestedTaskIds) {
				if (!taskId || startedTaskIds.has(taskId)) {
					continue;
				}
				const selection = findCardSelection(nextBoard, taskId);
				if (selection?.column.id !== "backlog") {
					continue;
				}
				const moved = moveTaskToColumn(nextBoard, taskId, "in_progress", { insertAtTop: true });
				if (!moved.moved) {
					continue;
				}
				nextBoard = moved.board;
				const movedSelection = findCardSelection(nextBoard, taskId);
				if (!movedSelection) {
					continue;
				}
				pendingStarts.push(movedSelection.card);
				startedTaskIds.add(taskId);
			}

			if (pendingStarts.length === 0) {
				return;
			}

			setBoard(nextBoard);
			maybeRequestNotificationPermissionForTaskStart();
			for (const task of pendingStarts) {
				void kickoffTaskInProgress(task, task.id, "backlog");
			}
		},
		[board, kickoffTaskInProgress, maybeRequestNotificationPermissionForTaskStart, setBoard],
	);

	const handleDetailTaskDragEnd = useCallback(
		(result: DropResult) => {
			handleDragEnd(result);
		},
		[handleDragEnd],
	);

	const handleCardSelect = useCallback(
		(taskId: string) => {
			const selection = findCardSelection(board, taskId);
			if (!selection || selection.column.id === "trash" || selection.column.id === "done") {
				return;
			}
			setSelectedTaskId(taskId);
			setIsGitHistoryOpen(false);
		},
		[board, setIsGitHistoryOpen, setSelectedTaskId],
	);

	const handleMoveToTrash = useCallback(() => {
		if (!selectedCard) {
			return;
		}
		if (moveToTrashLoadingByIdRef.current[selectedCard.card.id]) {
			return;
		}
		setTaskMoveToTrashLoading(selectedCard.card.id, true);
		void requestMoveTaskToTrashWithAnimation(selectedCard.card.id, selectedCard.column.id).finally(() => {
			setTaskMoveToTrashLoading(selectedCard.card.id, false);
		});
	}, [requestMoveTaskToTrashWithAnimation, selectedCard, setTaskMoveToTrashLoading]);

	const handleMoveReviewCardToTrash = useCallback(
		(taskId: string) => {
			if (moveToTrashLoadingByIdRef.current[taskId]) {
				return;
			}
			setTaskMoveToTrashLoading(taskId, true);
			// Review cards and completed (done) cards can both be discarded.
			const fromColumnId = getTaskColumnId(board, taskId) ?? "review";
			void requestMoveTaskToTrashWithAnimation(taskId, fromColumnId).finally(() => {
				setTaskMoveToTrashLoading(taskId, false);
			});
		},
		[board, requestMoveTaskToTrashWithAnimation, setTaskMoveToTrashLoading],
	);

	const handleCompleteTask = useCallback(() => {
		if (
			!selectedCard ||
			(selectedCard.column.id !== "review" &&
				(selectedCard.column.id !== "in_progress" || isTaskSessionRunning(sessions[selectedCard.card.id])))
		) {
			return;
		}
		if (completeTaskLoadingByIdRef.current[selectedCard.card.id]) {
			return;
		}
		setTaskCompleteLoading(selectedCard.card.id, true);
		void requestCompleteTaskWithAnimation(selectedCard.card.id, selectedCard.column.id).finally(() => {
			setTaskCompleteLoading(selectedCard.card.id, false);
		});
	}, [requestCompleteTaskWithAnimation, selectedCard, sessions, setTaskCompleteLoading]);

	const handleCompleteReviewCard = useCallback(
		(taskId: string) => {
			if (completeTaskLoadingByIdRef.current[taskId]) {
				return;
			}
			setTaskCompleteLoading(taskId, true);
			void requestCompleteTaskWithAnimation(taskId, "review").finally(() => {
				setTaskCompleteLoading(taskId, false);
			});
		},
		[requestCompleteTaskWithAnimation, setTaskCompleteLoading],
	);

	const handleRestoreTaskFromTrash = useCallback(
		(taskId: string) => {
			const fromColumnId = getTaskColumnId(board, taskId);
			if (fromColumnId !== "trash" && fromColumnId !== "done") {
				return;
			}
			const programmaticMoveAttempt = tryProgrammaticCardMove(taskId, fromColumnId, "review");
			if (programmaticMoveAttempt === "started" || programmaticMoveAttempt === "blocked") {
				return;
			}

			const moved = moveTaskToColumn(board, taskId, "review", { insertAtTop: true });
			if (!moved.moved) {
				return;
			}
			setBoard(moved.board);
			const movedSelection = findCardSelection(moved.board, taskId);
			if (!movedSelection) {
				return;
			}
			void reopenTaskInReview(movedSelection.card, taskId, { fromColumnId, optimisticMoveApplied: true });
		},
		[board, reopenTaskInReview, setBoard, tryProgrammaticCardMove],
	);

	const handleCancelAutomaticTaskAction = useCallback(
		(taskId: string) => {
			setBoard((currentBoard) => {
				const selection = findCardSelection(currentBoard, taskId);
				if (selection?.card.autoReviewEnabled !== true) {
					return currentBoard;
				}
				const updated = updateTask(currentBoard, taskId, {
					prompt: selection.card.prompt,
					startInPlanMode: selection.card.startInPlanMode,
					autoReviewEnabled: false,
					autoReviewMode: resolveTaskAutoReviewMode(selection.card.autoReviewMode),
					images: selection.card.images,
					agentId: selection.card.agentId,
					clineSettings: selection.card.clineSettings,
					baseRef: selection.card.baseRef,
				});
				return updated.updated ? updated.board : currentBoard;
			});
		},
		[setBoard],
	);

	const handleOpenClearTrash = useCallback(() => {
		if (trashTaskCount === 0) {
			return;
		}
		setIsClearTrashDialogOpen(true);
	}, [setIsClearTrashDialogOpen, trashTaskCount]);

	const handleConfirmClearTrash = useCallback(() => {
		const taskIds = [...trashTaskIds];
		setIsClearTrashDialogOpen(false);
		if (taskIds.length === 0) {
			return;
		}

		setBoard((currentBoard) => clearColumnTasks(currentBoard, "trash").board);
		setSessions((currentSessions) => {
			const nextSessions = { ...currentSessions };
			for (const taskId of taskIds) {
				delete nextSessions[taskId];
			}
			return nextSessions;
		});
		if (selectedTaskId && taskIds.includes(selectedTaskId)) {
			setSelectedTaskId(null);
			clearTaskWorkspaceInfo(selectedTaskId);
		}

		const limitCleanup = pLimit(CLEAR_TRASH_CLEANUP_CONCURRENCY);
		void (async () => {
			await Promise.all(
				taskIds.map((taskId) =>
					limitCleanup(async () => {
						await stopTaskSession(taskId);
						await cleanupTaskWorkspace(taskId);
					}),
				),
			);
		})();
	}, [
		cleanupTaskWorkspace,
		selectedTaskId,
		setBoard,
		setIsClearTrashDialogOpen,
		setSelectedTaskId,
		setSessions,
		stopTaskSession,
		trashTaskIds,
	]);

	const resetBoardInteractionsState = useCallback(() => {
		previousSessionsRef.current = {};
		moveToTrashLoadingByIdRef.current = {};
		setMoveToTrashLoadingById({});
		completeTaskLoadingByIdRef.current = {};
		setCompleteTaskLoadingById({});
		for (const taskId of Object.keys(pendingProgrammaticStartMoveCompletionByTaskIdRef.current)) {
			resolvePendingProgrammaticStartMove(taskId, false);
		}
		resetProgrammaticCardMoves();
		setIsClearTrashDialogOpen(false);
	}, [resetProgrammaticCardMoves, resolvePendingProgrammaticStartMove, setIsClearTrashDialogOpen]);

	useEffect(() => {
		resetBoardInteractionsState();
	}, [currentProjectId, resetBoardInteractionsState]);

	return {
		handleProgrammaticCardMoveReady,
		confirmMoveTaskToTrash,
		handleCreateDependency,
		handleDeleteDependency,
		handleDragEnd,
		handleStartTask,
		handleResumeTask,
		handleStartAllBacklogTasks,
		handleDetailTaskDragEnd,
		handleCardSelect,
		handleMoveToTrash,
		handleMoveReviewCardToTrash,
		handleCompleteTask,
		handleCompleteReviewCard,
		handleRestoreTaskFromTrash,
		handleCancelAutomaticTaskAction,
		handleOpenClearTrash,
		handleConfirmClearTrash,
		handleAddReviewComments,
		handleSendReviewComments,
		moveToTrashLoadingById,
		completeTaskLoadingById,
		initialStartStageByTaskId,
		trashTaskCount,
	};
}
