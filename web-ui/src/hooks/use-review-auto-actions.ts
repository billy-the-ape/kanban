import { useCallback, useEffect, useRef } from "react";

import type { TaskGitAction } from "@/git-actions/build-task-git-action-prompt";
import type { RuntimeTaskSessionSummary } from "@/runtime/types";
import { findCardSelection } from "@/state/board-state";
import { getTaskWorkspaceSnapshot, subscribeToAnyTaskMetadata } from "@/stores/workspace-metadata-store";
import type { BoardCard, BoardColumnId, BoardData, TaskAutoReviewMode } from "@/types";
import { resolveTaskAutoReviewMode } from "@/types";

const AUTO_REVIEW_ACTION_DELAY_MS = 500;

// The chat accepts an instruction before the agent finishes. Keep its receipt
// across UI remounts and while an accepted git instruction moves the card
// through In Progress. That movement must not re-arm the same instruction.
function autoReviewPromptKey(projectId: string | null | undefined, taskId: string, action: TaskGitAction): string {
	return ["kanban:auto-review-prompt", projectId ?? "default", taskId, action].join(":");
}

function hasSentAutoReviewPrompt(key: string): boolean {
	try {
		return window.localStorage.getItem(key) === "sent";
	} catch {
		return false;
	}
}

function setAutoReviewPromptSent(key: string, sent: boolean): void {
	try {
		if (sent) {
			window.localStorage.setItem(key, "sent");
		} else {
			window.localStorage.removeItem(key);
		}
	} catch {
		// Storage may be disabled; the in-memory guard still protects this mount.
	}
}

function isTaskAutoReviewEnabled(task: BoardCard): boolean {
	return task.autoReviewEnabled === true;
}

/**
 * The card-level `pullRequests` array is server-owned link state. Any stored
 * entry counts as a linked PR regardless of provider, source, or PR status —
 * no provider lookup is involved.
 */
function hasLinkedPullRequests(card: BoardCard): boolean {
	return (card.pullRequests?.length ?? 0) > 0;
}

function hasEligibleGitChanges(taskId: string, action: TaskGitAction): boolean {
	const snapshot = getTaskWorkspaceSnapshot(taskId);
	return (
		(snapshot?.changedFiles ?? 0) > 0 ||
		(action === "pr" && snapshot?.changedFiles === 0 && snapshot.hasCommittedChanges === true)
	);
}

interface TaskGitActionLoadingStateLike {
	commitSource: string | null;
	prSource: string | null;
}

interface RequestCompleteTaskOptions {
	skipWorkingChangeWarning?: boolean;
}

interface UseReviewAutoActionsOptions {
	board: BoardData;
	taskGitActionLoadingByTaskId: Record<string, TaskGitActionLoadingStateLike>;
	runAutoReviewGitAction: (taskId: string, action: TaskGitAction) => Promise<boolean>;
	requestCompleteTask: (
		taskId: string,
		fromColumnId: BoardColumnId,
		options?: RequestCompleteTaskOptions,
	) => Promise<void>;
	/**
	 * B-5.1: true when a successful git action is itself completion evidence
	 * (deterministic delivery returns success only with a delivered/no-op
	 * receipt). Otherwise the legacy prompt-driven flow waits for a clean
	 * worktree after the agent runs the git prompt.
	 */
	completeOnGitActionSuccess?: boolean;
	/**
	 * PRTRACK-1: task ids whose linked PR workflow is owned by an installed
	 * enabled consumer — legacy automatic completion must not run for them
	 * (the consumer owns completion).
	 */
	prCompletionGatedTaskIds?: ReadonlySet<string>;
	resetKey?: string | null;
	/**
	 * AUTOGIT: live session summaries. While a task's session is actively
	 * `running`, the generated prompt is deferred (not injected mid-turn);
	 * the evaluation re-runs when the session state changes.
	 */
	taskSessions?: Record<string, RuntimeTaskSessionSummary>;
}

export function useReviewAutoActions({
	board,
	taskGitActionLoadingByTaskId,
	runAutoReviewGitAction,
	requestCompleteTask,
	completeOnGitActionSuccess = false,
	prCompletionGatedTaskIds,
	resetKey,
	taskSessions,
}: UseReviewAutoActionsOptions): void {
	const boardRef = useRef<BoardData>(board);
	const runAutoReviewGitActionRef = useRef(runAutoReviewGitAction);
	const requestCompleteTaskRef = useRef(requestCompleteTask);
	const completeOnGitActionSuccessRef = useRef(completeOnGitActionSuccess);
	const taskSessionsRef = useRef(taskSessions);
	const awaitingCleanActionByTaskIdRef = useRef<Record<string, TaskGitAction>>({});
	const timerByTaskIdRef = useRef<Record<string, number>>({});
	type ScheduledAutoReviewAction = TaskAutoReviewMode | "move_to_done_after_git_action";
	const scheduledActionByTaskIdRef = useRef<Record<string, ScheduledAutoReviewAction>>({});
	const completeTaskInFlightTaskIdsRef = useRef<Set<string>>(new Set());

	useEffect(() => {
		boardRef.current = board;
	}, [board]);

	useEffect(() => {
		runAutoReviewGitActionRef.current = runAutoReviewGitAction;
	}, [runAutoReviewGitAction]);

	useEffect(() => {
		requestCompleteTaskRef.current = requestCompleteTask;
	}, [requestCompleteTask]);

	useEffect(() => {
		completeOnGitActionSuccessRef.current = completeOnGitActionSuccess;
	}, [completeOnGitActionSuccess]);

	useEffect(() => {
		taskSessionsRef.current = taskSessions;
	}, [taskSessions]);

	const prCompletionGatedTaskIdsRef = useRef<ReadonlySet<string> | undefined>(prCompletionGatedTaskIds);
	useEffect(() => {
		prCompletionGatedTaskIdsRef.current = prCompletionGatedTaskIds;
	}, [prCompletionGatedTaskIds]);

	const clearAutoReviewTimer = useCallback((taskId: string) => {
		const timer = timerByTaskIdRef.current[taskId];
		if (typeof timer === "number") {
			window.clearTimeout(timer);
		}
		delete timerByTaskIdRef.current[taskId];
		delete scheduledActionByTaskIdRef.current[taskId];
	}, []);

	const clearAllAutoReviewState = useCallback(() => {
		for (const timer of Object.values(timerByTaskIdRef.current)) {
			window.clearTimeout(timer);
		}
		awaitingCleanActionByTaskIdRef.current = {};
		timerByTaskIdRef.current = {};
		scheduledActionByTaskIdRef.current = {};
		completeTaskInFlightTaskIdsRef.current.clear();
	}, []);

	const scheduleAutoReviewAction = useCallback(
		(taskId: string, action: ScheduledAutoReviewAction, execute: () => void) => {
			const existingTimer = timerByTaskIdRef.current[taskId];
			const existingAction = scheduledActionByTaskIdRef.current[taskId];
			if (typeof existingTimer === "number" && existingAction === action) {
				return;
			}
			if (typeof existingTimer === "number") {
				window.clearTimeout(existingTimer);
			}
			scheduledActionByTaskIdRef.current[taskId] = action;
			timerByTaskIdRef.current[taskId] = window.setTimeout(() => {
				delete timerByTaskIdRef.current[taskId];
				delete scheduledActionByTaskIdRef.current[taskId];
				execute();
			}, AUTO_REVIEW_ACTION_DELAY_MS);
		},
		[],
	);

	useEffect(() => {
		return () => {
			clearAllAutoReviewState();
		};
	}, [clearAllAutoReviewState]);

	useEffect(() => {
		clearAllAutoReviewState();
	}, [clearAllAutoReviewState, resetKey]);

	const evaluateAutoReview = useCallback(
		(_trigger: { source: string; taskId?: string }) => {
			const columnByTaskId = new Map<string, BoardColumnId>();
			const reviewCardsForAutomation: BoardCard[] = [];
			for (const column of boardRef.current.columns) {
				for (const card of column.cards) {
					columnByTaskId.set(card.id, column.id);
					if (column.id !== "review" && column.id !== "in_progress") {
						setAutoReviewPromptSent(autoReviewPromptKey(resetKey, card.id, "pr"), false);
						setAutoReviewPromptSent(autoReviewPromptKey(resetKey, card.id, "commit"), false);
					}
					if (column.id === "review") {
						reviewCardsForAutomation.push(card);
					}
				}
			}

			for (const taskId of Object.keys(awaitingCleanActionByTaskIdRef.current)) {
				const columnId = columnByTaskId.get(taskId);
				if (!columnId || columnId === "trash" || columnId === "done") {
					delete awaitingCleanActionByTaskIdRef.current[taskId];
					clearAutoReviewTimer(taskId);
					completeTaskInFlightTaskIdsRef.current.delete(taskId);
				}
			}

			for (const taskId of completeTaskInFlightTaskIdsRef.current) {
				if (columnByTaskId.get(taskId) !== "review") {
					completeTaskInFlightTaskIdsRef.current.delete(taskId);
				}
			}

			const reviewTaskIds = new Set(reviewCardsForAutomation.map((card) => card.id));
			for (const taskId of Object.keys(timerByTaskIdRef.current)) {
				if (!reviewTaskIds.has(taskId)) {
					clearAutoReviewTimer(taskId);
				}
			}

			for (const reviewTask of reviewCardsForAutomation) {
				// PRTRACK-1: an installed enabled consumer owns this task's linked
				// PR workflow — legacy automatic completion must not run for it.
				if (prCompletionGatedTaskIdsRef.current?.has(reviewTask.id)) {
					delete awaitingCleanActionByTaskIdRef.current[reviewTask.id];
					clearAutoReviewTimer(reviewTask.id);
					completeTaskInFlightTaskIdsRef.current.delete(reviewTask.id);
					continue;
				}

				const autoReviewEnabled = isTaskAutoReviewEnabled(reviewTask);
				if (!autoReviewEnabled) {
					delete awaitingCleanActionByTaskIdRef.current[reviewTask.id];
					clearAutoReviewTimer(reviewTask.id);
					continue;
				}

				const autoReviewMode = resolveTaskAutoReviewMode(reviewTask.autoReviewMode);
				// A task that already has a stored linked PR in Kanban does not
				// need the generated Auto-PR instruction; Auto-commit is
				// unaffected. Stored entries only — no provider lookup.
				const suppressAutoPr = autoReviewMode === "pr" && hasLinkedPullRequests(reviewTask);
				const loadingState = taskGitActionLoadingByTaskId[reviewTask.id];
				const isGitActionInFlight =
					autoReviewMode === "commit"
						? loadingState?.commitSource !== null && loadingState?.commitSource !== undefined
						: autoReviewMode === "pr"
							? loadingState?.prSource !== null && loadingState?.prSource !== undefined
							: false;

				// Commit/PR automation mental model:
				// - Auto-commit needs working changes; Auto-PR may also deliver already-committed task changes.
				// - A clean task with no committed changes (e.g. a planning turn) stays in Review.
				// - Once armed, a clean tree is sufficient for legacy auto-commit, but Auto-PR also needs a linked PR.
				// - With deterministic delivery the git action's own success (a delivery receipt) completes the
				//   task directly; a clean worktree is never treated as evidence (B-5.1).
				const changedFiles = getTaskWorkspaceSnapshot(reviewTask.id)?.changedFiles;
				const awaitingAction = awaitingCleanActionByTaskIdRef.current[reviewTask.id] ?? null;
				const promptKey = autoReviewPromptKey(resetKey, reviewTask.id, autoReviewMode);
				if (awaitingAction && completeOnGitActionSuccess) {
					clearAutoReviewTimer(reviewTask.id);
					continue;
				}
				if (awaitingAction) {
					if (
						changedFiles === 0 &&
						(awaitingAction !== "pr" || hasLinkedPullRequests(reviewTask)) &&
						!isGitActionInFlight &&
						!completeTaskInFlightTaskIdsRef.current.has(reviewTask.id)
					) {
						scheduleAutoReviewAction(reviewTask.id, "move_to_done_after_git_action", () => {
							const latestSelection = findCardSelection(boardRef.current, reviewTask.id);
							if (!latestSelection || latestSelection.column.id !== "review") {
								return;
							}
							if (!isTaskAutoReviewEnabled(latestSelection.card)) {
								return;
							}
							const latestMode = resolveTaskAutoReviewMode(latestSelection.card.autoReviewMode);
							if (
								latestMode !== autoReviewMode ||
								(awaitingAction === "pr" && !hasLinkedPullRequests(latestSelection.card)) ||
								getTaskWorkspaceSnapshot(reviewTask.id)?.changedFiles !== 0 ||
								prCompletionGatedTaskIdsRef.current?.has(reviewTask.id)
							) {
								return;
							}
							completeTaskInFlightTaskIdsRef.current.add(reviewTask.id);
							void requestCompleteTaskRef
								.current(reviewTask.id, "review", {
									skipWorkingChangeWarning: true,
								})
								.finally(() => {
									delete awaitingCleanActionByTaskIdRef.current[reviewTask.id];
									completeTaskInFlightTaskIdsRef.current.delete(reviewTask.id);
								});
						});
					} else {
						clearAutoReviewTimer(reviewTask.id);
					}
					continue;
				}

				if (
					!hasEligibleGitChanges(reviewTask.id, autoReviewMode) ||
					isGitActionInFlight ||
					hasSentAutoReviewPrompt(promptKey) ||
					// AUTOGIT: server-owned record — the same prompt was already
					// delivered during this review episode (manual or auto).
					reviewTask.sentGitActionPrompt?.action === autoReviewMode ||
					// AUTOGIT: do not inject the "when you are done, commit/PR"
					// instruction mid-turn; re-evaluate once the session stops.
					// Deterministic delivery is unaffected (it operates on the
					// worktree, not the session).
					(!completeOnGitActionSuccess && taskSessions?.[reviewTask.id]?.state === "running") ||
					suppressAutoPr
				) {
					clearAutoReviewTimer(reviewTask.id);
					continue;
				}

				scheduleAutoReviewAction(reviewTask.id, autoReviewMode, () => {
					const latestSelection = findCardSelection(boardRef.current, reviewTask.id);
					if (!latestSelection || latestSelection.column.id !== "review") {
						return;
					}
					if (!isTaskAutoReviewEnabled(latestSelection.card)) {
						return;
					}
					const latestMode = resolveTaskAutoReviewMode(latestSelection.card.autoReviewMode);
					if (
						latestMode !== autoReviewMode ||
						!hasEligibleGitChanges(reviewTask.id, latestMode) ||
						(!completeOnGitActionSuccessRef.current &&
							taskSessionsRef.current?.[reviewTask.id]?.state === "running") ||
						prCompletionGatedTaskIdsRef.current?.has(reviewTask.id)
					) {
						return;
					}
					if (latestMode === "pr" && hasLinkedPullRequests(latestSelection.card)) {
						// A linked PR appeared while the timer was pending — the
						// latest card state wins; do not send the Auto-PR prompt.
						return;
					}
					if (!completeOnGitActionSuccessRef.current && hasSentAutoReviewPrompt(promptKey)) {
						return;
					}
					// AUTOGIT: a server-owned same-episode record appeared while
					// the timer was pending (e.g. a manual click); the server
					// acquire would reject it, so skip here too.
					if (latestSelection.card.sentGitActionPrompt?.action === latestMode) {
						return;
					}
					awaitingCleanActionByTaskIdRef.current[reviewTask.id] = latestMode;
					if (!completeOnGitActionSuccessRef.current) {
						setAutoReviewPromptSent(promptKey, true);
					}
					void runAutoReviewGitActionRef.current(reviewTask.id, latestMode).then((triggered) => {
						if (!triggered && !completeOnGitActionSuccessRef.current) {
							setAutoReviewPromptSent(promptKey, false);
						}
						if (!triggered && awaitingCleanActionByTaskIdRef.current[reviewTask.id] === latestMode) {
							delete awaitingCleanActionByTaskIdRef.current[reviewTask.id];
							return;
						}
						if (triggered && completeOnGitActionSuccessRef.current) {
							completeTaskInFlightTaskIdsRef.current.add(reviewTask.id);
							void requestCompleteTaskRef
								.current(reviewTask.id, "review", { skipWorkingChangeWarning: true })
								.finally(() => {
									delete awaitingCleanActionByTaskIdRef.current[reviewTask.id];
									completeTaskInFlightTaskIdsRef.current.delete(reviewTask.id);
								});
						}
					});
				});
			}
		},
		[
			clearAutoReviewTimer,
			completeOnGitActionSuccess,
			resetKey,
			scheduleAutoReviewAction,
			taskGitActionLoadingByTaskId,
			taskSessions,
		],
	);

	useEffect(() => {
		evaluateAutoReview({
			source: "board_or_loading_change",
		});
	}, [board, evaluateAutoReview, taskGitActionLoadingByTaskId]);

	useEffect(() => {
		return subscribeToAnyTaskMetadata((taskId) => {
			const selection = findCardSelection(boardRef.current, taskId);
			if (!selection || selection.column.id !== "review") {
				return;
			}
			evaluateAutoReview({
				source: "task_metadata_store",
				taskId,
			});
		});
	}, [evaluateAutoReview]);
}
