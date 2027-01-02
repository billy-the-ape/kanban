// BE-03: authoritative server-side task operations.
//
// These operations consolidate task creation, editing, dependency linking,
// and lifecycle transitions into single server calls. Clients (web UI, CLI,
// MCP adapter) request an action and display the outcome; they never
// orchestrate a multi-step workflow or mutate workspace state directly.
//
// Every board mutation runs inside `mutateWorkspaceState`, which holds the
// per-workspace directory lock, so concurrent clients serialize and retries
// are idempotent. Launch, session-stop, delivery-evidence, dispatch, and
// worktree-preservation safeguards are reused from the existing runtime and
// workspace services rather than reimplemented here. Follow-up work (queue
// dispatch, cleanup maintenance, broadcasts) is triggered server-side and is
// durable: dispatch records and maintenance are reconciled across restarts,
// so a client disconnect cannot strand completion, cleanup, or successor
// dispatch.

import type { RuntimeConfigState } from "../config/runtime-config";
import type {
	RuntimeAgentId,
	RuntimeBoardCard,
	RuntimeBoardData,
	RuntimeGitDeliveryReceipt,
	RuntimeTaskCompleteResponse,
	RuntimeTaskCreateAndStartResponse,
	RuntimeTaskCreateRequest,
	RuntimeTaskCreateResponse,
	RuntimeTaskDeleteResponse,
	RuntimeTaskDiscardResponse,
	RuntimeTaskLinkDependencyResponse,
	RuntimeTaskPauseResponse,
	RuntimeTaskResumeResponse,
	RuntimeTaskReturnToBacklogResponse,
	RuntimeTaskSessionStartRequest,
	RuntimeTaskSessionStartResponse,
	RuntimeTaskSessionStopRequest,
	RuntimeTaskSessionStopResponse,
	RuntimeTaskStartResponse,
	RuntimeTaskUnlinkDependencyResponse,
	RuntimeTaskUpdateRequest,
	RuntimeTaskUpdateResponse,
	RuntimeWorkspaceStateResponse,
	RuntimeWorktreeDeleteResponse,
} from "../core/api-contract";
import {
	addTaskDependency,
	addTaskToColumn,
	completeTaskAndGetReadyLinkedTaskIds,
	deleteTasksFromBoard,
	getTaskColumnId,
	moveTaskToColumn,
	type RuntimeAddTaskDependencyResult,
	removeTaskDependency,
	trashTaskAndGetReadyLinkedTaskIds,
	updateTask,
} from "../core/task-board-mutations";
import type { PrInstalledConsumers } from "../pr-tracking/pr-consumer-registry";
import { evaluatePrLifecycleGate, isCommentServableAgent } from "../pr-tracking/pr-lifecycle-gate";
import type {
	RuntimeWorkspaceAtomicMutationResponse,
	RuntimeWorkspaceAtomicMutationResult,
} from "../state/workspace-state";
import { evaluateDependentsUnlock } from "../workspace/git-delivery";

/** Workspace scope, structurally identical to the tRPC scope. */
export interface TaskOperationScope {
	workspaceId: string;
	workspacePath: string;
}

type TaskDispatchConfig = Pick<RuntimeConfigState, "taskDispatchPolicy" | "gitDeliveryPolicy">;

/**
 * Dependencies are wired from the existing runtime/workspace services so the
 * operations reuse their safeguards instead of duplicating them.
 */
export interface TaskOperationsApiDependencies {
	/** Atomic per-workspace mutation under the directory lock (injected for testability). */
	mutateWorkspaceState: <T>(
		cwd: string,
		mutate: (state: RuntimeWorkspaceStateResponse) => RuntimeWorkspaceAtomicMutationResult<T>,
	) => Promise<RuntimeWorkspaceAtomicMutationResponse<T>>;
	/** Load a full workspace snapshot (board, sessions, git info) for base-ref resolution. */
	loadWorkspaceStateSnapshot: (workspaceId: string, workspacePath: string) => Promise<RuntimeWorkspaceStateResponse>;
	/** Resolve the workspace default agent for PR comment-workflow ownership. */
	getSelectedAgentId: (scope: TaskOperationScope) => Promise<RuntimeAgentId | null>;
	/** Read only the policies needed for dependent dispatch after completion. */
	loadTaskDispatchConfig: (scope: TaskOperationScope) => Promise<TaskDispatchConfig>;
	/** Read durable delivery evidence for the legacy dependent-unlock fallback. */
	readTaskDeliveryReceipt: (taskId: string) => Promise<RuntimeGitDeliveryReceipt | null>;
	/** Launch a task session with the existing launch safeguards (capability, recovery, worktree prep). */
	startTaskSession: (
		scope: TaskOperationScope,
		input: RuntimeTaskSessionStartRequest,
	) => Promise<RuntimeTaskSessionStartResponse>;
	/** Stop a task session (used by pause and by complete/discard/delete). */
	stopTaskSession: (
		scope: TaskOperationScope,
		input: RuntimeTaskSessionStopRequest,
	) => Promise<RuntimeTaskSessionStopResponse>;
	/** Server-owned return-to-backlog deferral. */
	returnQueuedTaskToBacklog: (
		scope: TaskOperationScope,
		input: RuntimeTaskSessionStopRequest,
	) => Promise<RuntimeTaskSessionStopResponse>;
	/** Worktree deletion with active-writer, preview, and preservation guards. */
	deleteWorktree: (scope: TaskOperationScope, input: { taskId: string }) => Promise<RuntimeWorktreeDeleteResponse>;
	/** Cleanup reconciliation (trash/done retention) — safe to re-run after a restart. */
	runTaskWorkspaceMaintenance: (scope: TaskOperationScope) => Promise<unknown>;
	/** Fire-and-forget dispatch pass; durable records make it restart-safe. */
	runTaskDispatchPass: (scope: TaskOperationScope) => void;
	broadcastRuntimeWorkspaceStateUpdated: (workspaceId: string, workspacePath: string) => void;
	broadcastRuntimeProjectsUpdated: (preferredCurrentProjectId: string | null) => void;
}

export interface TaskOperationsApi {
	createTask: (scope: TaskOperationScope, input: RuntimeTaskCreateRequest) => Promise<RuntimeTaskCreateResponse>;
	createAndStartTask: (
		scope: TaskOperationScope,
		input: RuntimeTaskCreateRequest,
	) => Promise<RuntimeTaskCreateAndStartResponse>;
	updateTask: (scope: TaskOperationScope, input: RuntimeTaskUpdateRequest) => Promise<RuntimeTaskUpdateResponse>;
	linkTaskDependency: (
		scope: TaskOperationScope,
		input: { taskId: string; linkedTaskId: string },
	) => Promise<RuntimeTaskLinkDependencyResponse>;
	unlinkTaskDependency: (
		scope: TaskOperationScope,
		input: { dependencyId: string },
	) => Promise<RuntimeTaskUnlinkDependencyResponse>;
	startTask: (scope: TaskOperationScope, input: { taskId: string }) => Promise<RuntimeTaskStartResponse>;
	pauseTask: (scope: TaskOperationScope, input: { taskId: string }) => Promise<RuntimeTaskPauseResponse>;
	resumeTask: (scope: TaskOperationScope, input: { taskId: string }) => Promise<RuntimeTaskResumeResponse>;
	returnTaskToBacklog: (
		scope: TaskOperationScope,
		input: { taskId: string },
	) => Promise<RuntimeTaskReturnToBacklogResponse>;
	completeTask: (scope: TaskOperationScope, input: { taskId: string }) => Promise<RuntimeTaskCompleteResponse>;
	discardTask: (scope: TaskOperationScope, input: { taskId: string }) => Promise<RuntimeTaskDiscardResponse>;
	deleteTask: (scope: TaskOperationScope, input: { taskId: string }) => Promise<RuntimeTaskDeleteResponse>;
}

function errorMessage(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
}

/** Resolve the base ref for a new card from the workspace's git info. */
async function resolveBaseRef(
	deps: TaskOperationsApiDependencies,
	scope: TaskOperationScope,
	requested: string | undefined,
): Promise<string> {
	const explicit = requested?.trim();
	if (explicit) {
		return explicit;
	}
	const snapshot = await deps.loadWorkspaceStateSnapshot(scope.workspaceId, scope.workspacePath);
	return snapshot.git.currentBranch ?? snapshot.git.defaultBranch ?? snapshot.git.branches[0] ?? "";
}

function findCard(board: RuntimeBoardData, taskId: string): RuntimeBoardCard | null {
	for (const column of board.columns) {
		const card = column.cards.find((candidate) => candidate.id === taskId);
		if (card) {
			return card;
		}
	}
	return null;
}

/** Build the session-start input from a persisted card. */
function sessionStartInputFromCard(card: RuntimeBoardCard): RuntimeTaskSessionStartRequest {
	return {
		taskId: card.id,
		taskTitle: card.title,
		prompt: card.prompt,
		images: card.images,
		startInPlanMode: card.startInPlanMode,
		baseRef: card.baseRef,
		updateBaseRefBeforeStart: card.updateBaseRefBeforeStart,
		agentId: card.agentId,
		clineSettings: card.clineSettings,
	};
}

export function createTaskOperationsApi(deps: TaskOperationsApiDependencies): TaskOperationsApi {
	const notifyStateChanged = (scope: TaskOperationScope): void => {
		deps.broadcastRuntimeWorkspaceStateUpdated(scope.workspaceId, scope.workspacePath);
		deps.broadcastRuntimeProjectsUpdated(scope.workspaceId);
	};

	const dispatchCompletedTaskDependents = async (
		scope: TaskOperationScope,
		taskId: string,
		readyTaskIds: string[],
		config: TaskDispatchConfig,
	): Promise<void> => {
		if (config.taskDispatchPolicy?.enabled) {
			deps.runTaskDispatchPass(scope);
			return;
		}
		if (readyTaskIds.length === 0) {
			return;
		}
		const receipt = config.gitDeliveryPolicy?.enabled
			? await deps.readTaskDeliveryReceipt(taskId).catch(() => null)
			: null;
		const unlock = evaluateDependentsUnlock(config.gitDeliveryPolicy, receipt);
		if (!unlock.allowed) {
			return;
		}
		const board = (await deps.loadWorkspaceStateSnapshot(scope.workspaceId, scope.workspacePath)).board;
		for (const readyTaskId of readyTaskIds) {
			const card = findCard(board, readyTaskId);
			if (card) {
				await deps.startTaskSession(scope, sessionStartInputFromCard(card));
			}
		}
	};

	const createTask = async (
		scope: TaskOperationScope,
		input: RuntimeTaskCreateRequest,
	): Promise<RuntimeTaskCreateResponse> => {
		try {
			const baseRef = await resolveBaseRef(deps, scope, input.baseRef);
			if (!baseRef) {
				return { ok: false, task: null, error: "Could not determine task base branch for this workspace." };
			}
			const result = await deps.mutateWorkspaceState(scope.workspacePath, (state) => {
				const created = addTaskToColumn(
					state.board,
					"backlog",
					{
						title: input.title,
						prompt: input.prompt,
						baseRef,
						startInPlanMode: input.startInPlanMode,
						autoReviewEnabled: input.autoReviewEnabled,
						autoReviewMode: input.autoReviewMode,
						images: input.images,
						agentId: input.agentId,
						clineSettings: input.clineSettings,
					},
					() => globalThis.crypto.randomUUID(),
				);
				return { board: created.board, value: created.task };
			});
			notifyStateChanged(scope);
			return { ok: true, task: result.value };
		} catch (error) {
			return { ok: false, task: null, error: errorMessage(error) };
		}
	};

	const startTask = async (
		scope: TaskOperationScope,
		input: { taskId: string },
	): Promise<RuntimeTaskStartResponse> => {
		const taskId = input.taskId.trim();
		try {
			const board = (await deps.loadWorkspaceStateSnapshot(scope.workspaceId, scope.workspacePath)).board;
			const card = findCard(board, taskId);
			if (!card) {
				return { ok: false, task: null, summary: null, error: `Task "${taskId}" was not found.` };
			}
			const columnId = getTaskColumnId(board, taskId);
			if (columnId === "done" || columnId === "trash") {
				return {
					ok: false,
					task: card,
					summary: null,
					error: "A settled task must be reopened before it can be started.",
				};
			}
			const started = await deps.startTaskSession(scope, sessionStartInputFromCard(card));
			if (!started.ok) {
				return { ok: false, task: card, summary: started.summary, error: started.error };
			}
			// The launch safeguards own the session; the operation owns the
			// Backlog -> In Progress transition so the card reflects the run.
			if (columnId === "backlog") {
				await deps.mutateWorkspaceState(scope.workspacePath, (state) => {
					if (getTaskColumnId(state.board, taskId) !== "backlog") {
						return { board: state.board, value: null };
					}
					const moved = moveTaskToColumn(state.board, taskId, "in_progress");
					return { board: moved.board, value: moved.task };
				});
			}
			notifyStateChanged(scope);
			deps.runTaskDispatchPass(scope);
			const latest = findCard(
				(await deps.loadWorkspaceStateSnapshot(scope.workspaceId, scope.workspacePath)).board,
				taskId,
			);
			return { ok: true, task: latest, summary: started.summary };
		} catch (error) {
			return { ok: false, task: null, summary: null, error: errorMessage(error) };
		}
	};

	return {
		createTask,
		createAndStartTask: async (scope, input) => {
			const created = await createTask(scope, input);
			if (!created.ok || !created.task) {
				return { ok: false, task: created.task, summary: null, error: created.error };
			}
			const started = await startTask(scope, { taskId: created.task.id });
			return { ok: started.ok, task: started.task ?? created.task, summary: started.summary, error: started.error };
		},
		updateTask: async (scope, input) => {
			try {
				const result = await deps.mutateWorkspaceState<RuntimeTaskUpdateResponse>(scope.workspacePath, (state) => {
					const existing = findCard(state.board, input.taskId);
					if (!existing) {
						return {
							board: state.board,
							save: false,
							value: {
								ok: false,
								updated: false,
								task: null,
								error: `Task "${input.taskId}" was not found.`,
							},
						};
					}
					const updated = updateTask(state.board, input.taskId, {
						title: input.title ?? existing.title,
						prompt: input.prompt,
						baseRef: input.baseRef ?? existing.baseRef,
						startInPlanMode: input.startInPlanMode ?? existing.startInPlanMode,
						autoReviewEnabled: input.autoReviewEnabled ?? existing.autoReviewEnabled ?? false,
						autoReviewMode: input.autoReviewMode ?? existing.autoReviewMode,
						images: input.images,
						agentId: input.agentId,
						clineSettings: input.clineSettings,
					});
					if (!updated.updated || !updated.task) {
						return {
							board: state.board,
							save: false,
							value: {
								ok: false,
								updated: false,
								task: updated.task,
								error: `Task "${input.taskId}" could not be updated.`,
							},
						};
					}
					return {
						board: updated.board,
						value: { ok: true, updated: true, task: updated.task },
					};
				});
				if (result.value.updated) {
					notifyStateChanged(scope);
				}
				return result.value;
			} catch (error) {
				return { ok: false, updated: false, task: null, error: errorMessage(error) };
			}
		},
		linkTaskDependency: async (scope, input) => {
			try {
				const result = await deps.mutateWorkspaceState(scope.workspacePath, (state) => {
					const linked: RuntimeAddTaskDependencyResult = addTaskDependency(
						state.board,
						input.taskId,
						input.linkedTaskId,
					);
					return { board: linked.board, value: linked };
				});
				const linked = result.value;
				if (linked.added) {
					notifyStateChanged(scope);
				}
				return {
					ok: linked.added || linked.reason === "duplicate",
					added: linked.added,
					dependency: linked.dependency ?? null,
					reason: linked.reason ?? null,
				};
			} catch (error) {
				return { ok: false, added: false, dependency: null, reason: null, error: errorMessage(error) };
			}
		},
		unlinkTaskDependency: async (scope, input) => {
			try {
				const result = await deps.mutateWorkspaceState(scope.workspacePath, (state) => {
					const removed = removeTaskDependency(state.board, input.dependencyId);
					return { board: removed.board, value: removed };
				});
				if (result.value.removed) {
					notifyStateChanged(scope);
				}
				return { ok: true, removed: result.value.removed };
			} catch (error) {
				return { ok: false, removed: false, error: errorMessage(error) };
			}
		},
		startTask,
		pauseTask: async (scope, input) => {
			try {
				// Pause stops the running process but leaves the card where it is;
				// the server does not complete or move the task.
				const stopped = await deps.stopTaskSession(scope, { taskId: input.taskId });
				return { ok: stopped.ok, summary: stopped.summary, error: stopped.error };
			} catch (error) {
				return { ok: false, summary: null, error: errorMessage(error) };
			}
		},
		resumeTask: startTask,
		returnTaskToBacklog: async (scope, input) => {
			try {
				const returned = await deps.returnQueuedTaskToBacklog(scope, { taskId: input.taskId });
				if (returned.ok) {
					notifyStateChanged(scope);
					deps.runTaskDispatchPass(scope);
				}
				return { ok: returned.ok, error: returned.error };
			} catch (error) {
				return { ok: false, error: errorMessage(error) };
			}
		},
		completeTask: async (scope, input) => {
			const taskId = input.taskId.trim();
			try {
				const selectedAgentId = await deps.getSelectedAgentId(scope).catch(() => null);
				const config = await deps.loadTaskDispatchConfig(scope);
				const result = await deps.mutateWorkspaceState<RuntimeTaskCompleteResponse>(
					scope.workspacePath,
					(state) => {
						const card = findCard(state.board, taskId);
						if (!card) {
							return {
								board: state.board,
								save: false,
								value: {
									ok: false,
									moved: false,
									readyTaskIds: [],
									error: `Task "${taskId}" was not found in workspace ${scope.workspacePath}.`,
								},
							};
						}
						// Match the legacy manual-completion gate: an installed PR
						// consumer owns the linked workflow instead of the operator's
						// direct Done transition.
						if (getTaskColumnId(state.board, taskId) !== "done") {
							const installed: PrInstalledConsumers = {
								comments: isCommentServableAgent(card.agentId ?? selectedAgentId),
								mergeCompletion: true,
								autoMerge: true,
								autoReview: true,
							};
							const gate = evaluatePrLifecycleGate({ card, installed });
							if (gate.legacyCompletionGated) {
								return {
									board: state.board,
									save: false,
									value: {
										ok: false,
										moved: false,
										readyTaskIds: [],
										error: `Task "${taskId}" has a linked PR workflow owned by an installed PR tracking consumer; legacy completion is gated. Disable the task's PR automation settings or let the consumer complete it.`,
									},
								};
							}
						}
						const completed = completeTaskAndGetReadyLinkedTaskIds(state.board, taskId);
						return {
							board: completed.board,
							value: { ok: true, moved: completed.moved, readyTaskIds: completed.readyTaskIds },
						};
					},
				);
				const completed = result.value;
				if (!completed.ok) {
					return completed;
				}
				// Stop any live session behind the terminal card (best-effort; the
				// stop is idempotent and safe to retry).
				await deps.stopTaskSession(scope, { taskId }).catch(() => null);
				if (completed.moved) {
					notifyStateChanged(scope);
				}
				// The queue owns dependent dispatch when enabled. With the queue
				// disabled, preserve the legacy unlock-on-completion behavior,
				// but only for a transition that actually moved the card.
				if (completed.moved || config.taskDispatchPolicy?.enabled) {
					await dispatchCompletedTaskDependents(scope, taskId, completed.readyTaskIds, config);
				}
				void deps.runTaskWorkspaceMaintenance(scope).catch(() => null);
				return completed;
			} catch (error) {
				return { ok: false, moved: false, readyTaskIds: [], error: errorMessage(error) };
			}
		},
		discardTask: async (scope, input) => {
			const taskId = input.taskId.trim();
			try {
				const result = await deps.mutateWorkspaceState<RuntimeTaskDiscardResponse>(scope.workspacePath, (state) => {
					if (!findCard(state.board, taskId)) {
						return {
							board: state.board,
							save: false,
							value: {
								ok: false,
								moved: false,
								cleanup: null,
								error: `Task "${taskId}" was not found in workspace ${scope.workspacePath}.`,
							},
						};
					}
					const trashed = trashTaskAndGetReadyLinkedTaskIds(state.board, taskId);
					return {
						board: trashed.board,
						value: { ok: true, moved: trashed.moved, cleanup: null },
					};
				});
				const trashed = result.value;
				if (!trashed.ok) {
					return trashed;
				}
				await deps.stopTaskSession(scope, { taskId }).catch(() => null);
				// Cleanup runs server-side with the active-writer, preview, and
				// preservation guards; a blocked cleanup is retained and retried
				// by maintenance rather than stranded by a client callback.
				const cleanup = await deps.deleteWorktree(scope, { taskId }).catch(() => null);
				if (trashed.moved) {
					notifyStateChanged(scope);
				}
				void deps.runTaskWorkspaceMaintenance(scope).catch(() => null);
				return { ...trashed, cleanup };
			} catch (error) {
				return { ok: false, moved: false, cleanup: null, error: errorMessage(error) };
			}
		},
		deleteTask: async (scope, input) => {
			const taskId = input.taskId.trim();
			try {
				const result = await deps.mutateWorkspaceState<RuntimeTaskDeleteResponse>(scope.workspacePath, (state) => {
					if (!findCard(state.board, taskId)) {
						return {
							board: state.board,
							save: false,
							value: {
								ok: false,
								deleted: false,
								cleanup: null,
								error: `Task "${taskId}" was not found in workspace ${scope.workspacePath}.`,
							},
						};
					}
					const deleted = deleteTasksFromBoard(state.board, [taskId]);
					if (!deleted.deleted) {
						return {
							board: state.board,
							save: false,
							value: {
								ok: false,
								deleted: false,
								cleanup: null,
								error: `Task "${taskId}" could not be deleted.`,
							},
						};
					}
					return {
						board: deleted.board,
						value: { ok: true, deleted: true, cleanup: null },
					};
				});
				const deleted = result.value;
				if (!deleted.ok) {
					return deleted;
				}
				await deps.stopTaskSession(scope, { taskId }).catch(() => null);
				const cleanup = await deps.deleteWorktree(scope, { taskId }).catch(() => null);
				notifyStateChanged(scope);
				void deps.runTaskWorkspaceMaintenance(scope).catch(() => null);
				return { ...deleted, cleanup };
			} catch (error) {
				return { ok: false, deleted: false, cleanup: null, error: errorMessage(error) };
			}
		},
	};
}
