import { TRPCError } from "@trpc/server";
import type { ClineTaskSessionService } from "../cline-sdk/cline-task-session-service";
import type {
	RuntimeBoardData,
	RuntimeGitCheckoutResponse,
	RuntimeGitDiscardResponse,
	RuntimeGitSummaryResponse,
	RuntimeGitSyncAction,
	RuntimeGitSyncResponse,
	RuntimeTaskGitActionPromptReleaseResponse,
	RuntimeTaskGitActionPromptResponse,
	RuntimeTaskPullRequestLinkResponse,
	RuntimeTaskPullRequestRefreshResponse,
	RuntimeTaskPullRequestsRefreshResponse,
	RuntimeTaskSessionSummary,
	RuntimeWorkspaceChangesMode,
	RuntimeWorkspaceFileSearchResponse,
	RuntimeWorkspaceStateResponse,
} from "../core/api-contract";
import {
	parseGitCheckoutRequest,
	parseTaskGitActionPromptReleaseRequest,
	parseTaskGitActionPromptRequest,
	parseTaskPreservationRequest,
	parseTaskPullRequestLinkedRefreshRequest,
	parseTaskPullRequestLinkRequest,
	parseTaskPullRequestPrimaryRequest,
	parseTaskPullRequestSingleRefreshRequest,
	parseTaskPullRequestsRefreshRequest,
	parseWorktreeDeleteRequest,
	parseWorktreeEnsureRequest,
} from "../core/api-validation";
import { getPullRequestIdentityKey, parsePullRequestUrl } from "../core/pull-request-links";
import { removeTaskPullRequest, setPrimaryTaskPullRequest } from "../core/task-board-mutations";
import { resolveWorkspaceSessionSummaries } from "../core/workspace-session-summaries";
import type { PrTrackingCoordinator } from "../pr-tracking/pr-tracking-coordinator";
import { forgetPreviewTask, stopPreviewsForTask } from "../preview/preview-registry";
import { isTaskWriterActive } from "../server/task-writer-activity";
import {
	loadWorkspaceBoardById,
	mutateWorkspaceState,
	saveWorkspaceState,
	WorkspaceStateConflictError,
} from "../state/workspace-state";
import type { TerminalSessionManager } from "../terminal/session-manager";
import {
	createEmptyWorkspaceChangesResponse,
	getTaskChangesPage,
	getWorkspaceChanges,
	getWorkspaceChangesBetweenRefs,
	getWorkspaceChangesFromRef,
} from "../workspace/get-workspace-changes";
import { readTaskDeliveryReceipt } from "../workspace/git-delivery";
import { getCommitDiff, getGitLog, getGitRefs } from "../workspace/git-history";
import { discardGitChanges, getGitSyncSummary, runGitCheckoutAction, runGitSyncAction } from "../workspace/git-sync";
import { getGitStdout } from "../workspace/git-utils";
import { searchWorkspaceFiles } from "../workspace/search-workspace-files";
import { acquireTaskGitActionPrompt, releaseTaskGitActionPrompt } from "../workspace/task-git-action-prompt";
import { readTaskInitialStartRecord } from "../workspace/task-initial-start";
import {
	findTasksEnteringReviewWithoutPullRequests,
	fireReviewPullRequestLookup,
	lookupTaskPullRequests,
} from "../workspace/task-pull-request-lookup";
import {
	refreshLinkedTaskPullRequests as refreshLinkedTaskPullRequestsCore,
	refreshTaskPullRequestEntry as refreshTaskPullRequestEntryCore,
} from "../workspace/task-pull-request-refresh";
import { recordTaskPullRequests } from "../workspace/task-pull-requests";
import { listBlockedTaskCleanups, runTaskWorkspaceMaintenance } from "../workspace/task-workspace-maintenance";
import {
	deleteTaskWorktree,
	ensureTaskWorktreeIfDoesntExist,
	getTaskPreservationInfo,
	getTaskWorkspaceInfo,
	recoverTaskWorktree,
	resolveTaskCwd,
} from "../workspace/task-worktree";
import type { RuntimeTrpcContext } from "./app-router";

export interface CreateWorkspaceApiDependencies {
	ensureTerminalManagerForWorkspace: (workspaceId: string, repoPath: string) => Promise<TerminalSessionManager>;
	getScopedClineTaskSessionService: (scope: {
		workspaceId: string;
		workspacePath: string;
	}) => Promise<ClineTaskSessionService>;
	/** Read live Cline task session summaries for tracked services only (no service creation). */
	getClineTaskSessionSummaries?: (workspaceId: string) => RuntimeTaskSessionSummary[];
	broadcastRuntimeWorkspaceStateUpdated: (workspaceId: string, workspacePath: string) => Promise<void> | void;
	broadcastRuntimeProjectsUpdated: (preferredCurrentProjectId: string | null) => Promise<void> | void;
	buildWorkspaceStateSnapshot: (workspaceId: string, workspacePath: string) => Promise<RuntimeWorkspaceStateResponse>;
	/** B-9.2: fire-and-forget queue pass after a board save (a card may have just reached Done). */
	runTaskDispatchPass?: (scope: { workspaceId: string; workspacePath: string }) => void;
	/** COMMENT-0: fire-and-forget PR comment-tracking subscription refresh after a board save. */
	refreshPrCommentTracking?: (scope: { workspaceId: string; workspacePath: string }) => void;
	/** PRTRACK-1: reconcile task-derived PR tracking subscriptions after a board change. */
	runPrTrackingReconcilePass?: (scope: { workspaceId: string; workspacePath: string }) => void;
	/**
	 * PRLINK-9: the tracking coordinator backing the one-shot metadata refresh
	 * of already-linked PRs. Null when PR tracking is not available.
	 */
	getPrTrackingCoordinator?: () => PrTrackingCoordinator | null;
}

function normalizeOptionalTaskWorkspaceScopeInput(
	input: { taskId: string; baseRef: string } | null,
): { taskId: string; baseRef: string } | null {
	if (!input) {
		return null;
	}
	const taskId = input.taskId.trim();
	const baseRef = input.baseRef.trim();
	if (!taskId || !baseRef) {
		throw new Error("baseRef query parameter requires taskId.");
	}
	return {
		taskId,
		baseRef,
	};
}

function normalizeRequiredTaskWorkspaceScopeInput(input: {
	taskId: string;
	baseRef: string;
	mode?: RuntimeWorkspaceChangesMode;
}): {
	taskId: string;
	baseRef: string;
	mode: RuntimeWorkspaceChangesMode;
} {
	const taskId = input.taskId.trim();
	const baseRef = input.baseRef.trim();
	if (!taskId) {
		throw new Error("Missing taskId query parameter.");
	}
	if (!baseRef) {
		throw new Error("Missing baseRef query parameter.");
	}
	const mode: RuntimeWorkspaceChangesMode = input.mode ?? "working_copy";
	return {
		taskId,
		baseRef,
		mode,
	};
}

function selectLastTurnSummary(
	terminalSummary: RuntimeTaskSessionSummary | null,
	clineSummary: RuntimeTaskSessionSummary | null,
	terminalHasActiveProcess: boolean,
): RuntimeTaskSessionSummary | null {
	return terminalHasActiveProcess ? terminalSummary : (clineSummary ?? terminalSummary);
}

function createEmptyGitSummaryErrorResponse(error: unknown): RuntimeGitSummaryResponse {
	const message = error instanceof Error ? error.message : String(error);
	return {
		ok: false,
		summary: {
			currentBranch: null,
			upstreamBranch: null,
			changedFiles: 0,
			additions: 0,
			deletions: 0,
			aheadCount: 0,
			behindCount: 0,
		},
		error: message,
	};
}

function createEmptyGitSyncErrorResponse(action: RuntimeGitSyncAction, error: unknown): RuntimeGitSyncResponse {
	const message = error instanceof Error ? error.message : String(error);
	return {
		ok: false,
		action,
		summary: {
			currentBranch: null,
			upstreamBranch: null,
			changedFiles: 0,
			additions: 0,
			deletions: 0,
			aheadCount: 0,
			behindCount: 0,
		},
		output: "",
		error: message,
	};
}

function createEmptyGitCheckoutErrorResponse(error: unknown): RuntimeGitCheckoutResponse {
	const message = error instanceof Error ? error.message : String(error);
	return {
		ok: false,
		branch: "",
		summary: {
			currentBranch: null,
			upstreamBranch: null,
			changedFiles: 0,
			additions: 0,
			deletions: 0,
			aheadCount: 0,
			behindCount: 0,
		},
		output: "",
		error: message,
	};
}

function createEmptyGitDiscardErrorResponse(error: unknown): RuntimeGitDiscardResponse {
	const message = error instanceof Error ? error.message : String(error);
	return {
		ok: false,
		summary: {
			currentBranch: null,
			upstreamBranch: null,
			changedFiles: 0,
			additions: 0,
			deletions: 0,
			aheadCount: 0,
			behindCount: 0,
		},
		output: "",
		error: message,
	};
}

function isMissingTaskWorktreeError(error: unknown): boolean {
	if (!(error instanceof Error)) {
		return false;
	}
	return error.message.startsWith("Task worktree not found for task ");
}

function taskExistsOnBoard(board: RuntimeBoardData, taskId: string): boolean {
	return board.columns.some((column) => column.cards.some((card) => card.id === taskId));
}

export function createWorkspaceApi(deps: CreateWorkspaceApiDependencies): RuntimeTrpcContext["workspaceApi"] {
	return {
		loadGitSummary: async (workspaceScope, input) => {
			try {
				const taskScope = normalizeOptionalTaskWorkspaceScopeInput(input);
				let summaryCwd = workspaceScope.workspacePath;
				if (taskScope) {
					summaryCwd = await resolveTaskCwd({
						cwd: workspaceScope.workspacePath,
						taskId: taskScope.taskId,
						baseRef: taskScope.baseRef,
						ensure: false,
					});
				}
				const summary = await getGitSyncSummary(summaryCwd);
				return {
					ok: true,
					summary,
				} satisfies RuntimeGitSummaryResponse;
			} catch (error) {
				return createEmptyGitSummaryErrorResponse(error);
			}
		},
		runGitSyncAction: async (workspaceScope, input) => {
			try {
				return await runGitSyncAction({
					cwd: workspaceScope.workspacePath,
					action: input.action,
				});
			} catch (error) {
				return createEmptyGitSyncErrorResponse(input.action, error);
			}
		},
		checkoutGitBranch: async (workspaceScope, input) => {
			try {
				const body = parseGitCheckoutRequest(input);
				const response = await runGitCheckoutAction({
					cwd: workspaceScope.workspacePath,
					branch: body.branch,
				});
				if (response.ok) {
					void deps.broadcastRuntimeWorkspaceStateUpdated(
						workspaceScope.workspaceId,
						workspaceScope.workspacePath,
					);
				}
				return response;
			} catch (error) {
				return createEmptyGitCheckoutErrorResponse(error);
			}
		},
		discardGitChanges: async (workspaceScope, input) => {
			try {
				const taskScope = normalizeOptionalTaskWorkspaceScopeInput(input);
				let discardCwd = workspaceScope.workspacePath;
				if (taskScope) {
					discardCwd = await resolveTaskCwd({
						cwd: workspaceScope.workspacePath,
						taskId: taskScope.taskId,
						baseRef: taskScope.baseRef,
						ensure: false,
					});
				}
				const response = await discardGitChanges({
					cwd: discardCwd,
				});
				if (response.ok) {
					void deps.broadcastRuntimeWorkspaceStateUpdated(
						workspaceScope.workspaceId,
						workspaceScope.workspacePath,
					);
				}
				return response;
			} catch (error) {
				return createEmptyGitDiscardErrorResponse(error);
			}
		},
		loadChanges: async (workspaceScope, input) => {
			const normalizedInput = normalizeRequiredTaskWorkspaceScopeInput(input);
			const paginated = input.pageOffset !== undefined || input.filePath !== undefined;
			const pagination = { pageOffset: input.pageOffset, filePath: input.filePath };
			let taskCwd: string;
			try {
				taskCwd = await resolveTaskCwd({
					cwd: workspaceScope.workspacePath,
					taskId: normalizedInput.taskId,
					baseRef: normalizedInput.baseRef,
					ensure: false,
				});
			} catch (error) {
				if (!isMissingTaskWorktreeError(error)) {
					throw error;
				}
				return await createEmptyWorkspaceChangesResponse(workspaceScope.workspacePath);
			}
			if (normalizedInput.mode === "last_turn") {
				const terminalManager = await deps.ensureTerminalManagerForWorkspace(
					workspaceScope.workspaceId,
					workspaceScope.workspacePath,
				);
				const clineTaskSessionService = await deps.getScopedClineTaskSessionService(workspaceScope);
				const summary = selectLastTurnSummary(
					terminalManager.getSummary(normalizedInput.taskId),
					clineTaskSessionService.getSummary(normalizedInput.taskId),
					terminalManager.hasActiveProcess?.(normalizedInput.taskId) === true,
				);
				const fromCheckpoint = summary?.previousTurnCheckpoint;
				const toCheckpoint = summary?.latestTurnCheckpoint;
				if (!toCheckpoint) {
					return await createEmptyWorkspaceChangesResponse(taskCwd);
				}
				if (paginated) {
					const compareToWorktree = summary?.state === "running" || !fromCheckpoint;
					return await getTaskChangesPage({
						cwd: taskCwd,
						fromRef: compareToWorktree ? toCheckpoint.commit : fromCheckpoint.commit,
						toRef: compareToWorktree ? undefined : toCheckpoint.commit,
						...pagination,
					});
				}
				if (summary?.state === "running" || !fromCheckpoint) {
					return await getWorkspaceChangesFromRef({
						cwd: taskCwd,
						fromRef: toCheckpoint.commit,
					});
				}
				return await getWorkspaceChangesBetweenRefs({
					cwd: taskCwd,
					fromRef: fromCheckpoint.commit,
					toRef: toCheckpoint.commit,
				});
			}
			if (paginated) {
				const start = await readTaskInitialStartRecord(normalizedInput.taskId);
				let baseline = start?.state === "prepared" ? start.baselineSha : null;
				if (!baseline) {
					// Older tasks may predate the persisted starting commit.
					const options = { timeoutMs: 8_000 };
					const base = await getGitStdout(
						["rev-parse", "--verify", "--end-of-options", `${normalizedInput.baseRef}^{commit}`],
						taskCwd,
						options,
					).catch(() => null);
					baseline = base
						? await getGitStdout(["merge-base", base, "HEAD"], taskCwd, options).catch(() => null)
						: null;
				}
				return await getTaskChangesPage({ cwd: taskCwd, fromRef: baseline ?? "HEAD", ...pagination });
			}
			return await getWorkspaceChanges(taskCwd);
		},
		ensureWorktree: async (workspaceScope, input) => {
			const body = parseWorktreeEnsureRequest(input);
			return await ensureTaskWorktreeIfDoesntExist({
				cwd: workspaceScope.workspacePath,
				taskId: body.taskId,
				baseRef: body.baseRef,
			});
		},
		deleteWorktree: async (workspaceScope, input) => {
			const body = parseWorktreeDeleteRequest(input);
			// B-5.5: cleanup never removes a worktree that is still being written.
			const writerActive = isTaskWriterActive(body.taskId, {
				clineTaskSessionService: await deps.getScopedClineTaskSessionService(workspaceScope),
				terminalManager: await deps.ensureTerminalManagerForWorkspace(
					workspaceScope.workspaceId,
					workspaceScope.workspacePath,
				),
			});
			if (writerActive) {
				const blockedReason = "The task's agent session is still running; stop it before cleaning up its worktree.";
				return { ok: false, removed: false, preserved: false, blockedReason, error: blockedReason };
			}
			// ER-01: a preview is a reader of this worktree. Drain it first, and if
			// its release cannot be proven, keep the worktree instead of deleting
			// underneath a running dev server.
			const preview = await stopPreviewsForTask(
				{ workspaceId: workspaceScope.workspaceId, workspacePath: workspaceScope.workspacePath },
				body.taskId,
			);
			if (!preview.released) {
				const blockedReason =
					preview.reason ?? "The task's preview environment could not be released, so its worktree was kept.";
				return { ok: false, removed: false, preserved: true, blockedReason, error: blockedReason };
			}
			const deleted = await deleteTaskWorktree({
				repoPath: workspaceScope.workspacePath,
				taskId: body.taskId,
			});
			if (deleted.ok) {
				// The task's preview state (including any operator override) has no
				// owner once its worktree is gone.
				await forgetPreviewTask(
					{ workspaceId: workspaceScope.workspaceId, workspacePath: workspaceScope.workspacePath },
					body.taskId,
				);
			}
			return deleted;
		},
		getTaskPreservationInfo: async (workspaceScope, input) => {
			const body = parseTaskPreservationRequest(input);
			return await getTaskPreservationInfo({
				repoPath: workspaceScope.workspacePath,
				taskId: body.taskId,
			});
		},
		recoverTaskWorktree: async (workspaceScope, input) => {
			const body = parseTaskPreservationRequest(input);
			return await recoverTaskWorktree({
				repoPath: workspaceScope.workspacePath,
				taskId: body.taskId,
			});
		},
		runTaskWorkspaceMaintenance: async (workspaceScope) => {
			const clineTaskSessionService = await deps.getScopedClineTaskSessionService(workspaceScope);
			const terminalManager = await deps.ensureTerminalManagerForWorkspace(
				workspaceScope.workspaceId,
				workspaceScope.workspacePath,
			);
			return await runTaskWorkspaceMaintenance({
				repoPath: workspaceScope.workspacePath,
				board: await loadWorkspaceBoardById(workspaceScope.workspaceId),
				readDeliveryReceipt: readTaskDeliveryReceipt,
				isTaskWriterActive: async (taskId) =>
					isTaskWriterActive(taskId, { clineTaskSessionService, terminalManager }),
				// ER-01: maintenance may remove a Done/trash worktree, so drain its
				// preview first and treat an unverifiable release as a blocked cleanup.
				stopTaskPreview: async (taskId) =>
					await stopPreviewsForTask(
						{ workspaceId: workspaceScope.workspaceId, workspacePath: workspaceScope.workspacePath },
						taskId,
					),
			});
		},
		listBlockedTaskCleanups: async (workspaceScope) => ({
			blocked: await listBlockedTaskCleanups({
				repoPath: workspaceScope.workspacePath,
				board: await loadWorkspaceBoardById(workspaceScope.workspaceId),
			}),
		}),
		loadTaskContext: async (workspaceScope, input) => {
			const normalizedInput = normalizeRequiredTaskWorkspaceScopeInput(input);
			return await getTaskWorkspaceInfo({
				cwd: workspaceScope.workspacePath,
				taskId: normalizedInput.taskId,
				baseRef: normalizedInput.baseRef,
			});
		},
		searchFiles: async (workspaceScope, input) => {
			const query = input.query.trim();
			const limit = input.limit;
			const files = await searchWorkspaceFiles(workspaceScope.workspacePath, query, limit);
			return {
				query,
				files,
			} satisfies RuntimeWorkspaceFileSearchResponse;
		},
		loadState: async (workspaceScope) => {
			return await deps.buildWorkspaceStateSnapshot(workspaceScope.workspaceId, workspaceScope.workspacePath);
		},
		notifyStateUpdated: async (workspaceScope) => {
			void deps.broadcastRuntimeWorkspaceStateUpdated(workspaceScope.workspaceId, workspaceScope.workspacePath);
			void deps.broadcastRuntimeProjectsUpdated(workspaceScope.workspaceId);
			return {
				ok: true,
			};
		},
		saveState: async (workspaceScope, input) => {
			try {
				const terminalManager = await deps.ensureTerminalManagerForWorkspace(
					workspaceScope.workspaceId,
					workspaceScope.workspacePath,
				);
				// Live-owner merge: the browser's sessions, the terminal
				// manager's summaries (orphaned running entries are reconciled
				// to interrupted), and the tracked live Cline summaries. A
				// copied object is passed to saveWorkspaceState, so the request
				// is never mutated.
				const mergedSessions = resolveWorkspaceSessionSummaries(
					input.sessions,
					terminalManager,
					deps.getClineTaskSessionSummaries?.(workspaceScope.workspaceId) ?? [],
				);
				// PRLINK-5: capture the pre-save board so we can detect cards that
				// just moved into Review without PRs (best-effort lookup trigger).
				const previousBoard = await loadWorkspaceBoardById(workspaceScope.workspaceId);
				const response = await saveWorkspaceState(workspaceScope.workspacePath, {
					...input,
					sessions: mergedSessions,
				});
				void deps.broadcastRuntimeWorkspaceStateUpdated(workspaceScope.workspaceId, workspaceScope.workspacePath);
				void deps.broadcastRuntimeProjectsUpdated(workspaceScope.workspaceId);
				// B-9.2: a board save is the trigger that moves a card to Done;
				// the pass itself is locked and a no-op unless dispatch is enabled.
				deps.runTaskDispatchPass?.({
					workspaceId: workspaceScope.workspaceId,
					workspacePath: workspaceScope.workspacePath,
				});
				// COMMENT-0: board edits can add/remove/enable PR comment
				// subscriptions; refresh immediately (fire-and-forget).
				deps.refreshPrCommentTracking?.({
					workspaceId: workspaceScope.workspaceId,
					workspacePath: workspaceScope.workspacePath,
				});
				// PRTRACK-1: a board change may start or drop task-derived PR tracking
				// subscriptions. Fire-and-forget: the save response is never delayed.
				deps.runPrTrackingReconcilePass?.({
					workspaceId: workspaceScope.workspaceId,
					workspacePath: workspaceScope.workspacePath,
				});
				// PRLINK-5: a card entering Review without PRs gets a best-effort
				// branch lookup. Fire-and-forget: the save response is never delayed.
				for (const taskId of findTasksEnteringReviewWithoutPullRequests(previousBoard, response.board)) {
					fireReviewPullRequestLookup({
						workspacePath: workspaceScope.workspacePath,
						taskId,
						onChanged: () => {
							// PRTRACK-1: recorded branch_lookup links mutate the
							// board with no other broadcast, so the lookup must
							// refresh open UIs and re-derive PR tracking demand
							// itself.
							void deps.broadcastRuntimeWorkspaceStateUpdated(
								workspaceScope.workspaceId,
								workspaceScope.workspacePath,
							);
						},
					});
				}

				return response;
			} catch (error) {
				if (error instanceof WorkspaceStateConflictError) {
					throw new TRPCError({
						code: "CONFLICT",
						message: error.message,
						cause: {
							currentRevision: error.currentRevision,
						},
					});
				}
				throw error;
			}
		},
		// AUTOGIT: server-owned dedupe record for the generated auto
		// commit/PR prompts. A write only happens on state change, so a
		// successful mutation broadcasts the board update that lets the
		// clients' auto-review evaluations observe the new record.
		acquireTaskGitActionPrompt: async (workspaceScope, input): Promise<RuntimeTaskGitActionPromptResponse> => {
			const body = parseTaskGitActionPromptRequest(input);
			const status = await acquireTaskGitActionPrompt({
				workspacePath: workspaceScope.workspacePath,
				taskId: body.taskId,
				action: body.action,
				intent: body.intent,
			});
			if (status === "acquired") {
				void deps.broadcastRuntimeWorkspaceStateUpdated(workspaceScope.workspaceId, workspaceScope.workspacePath);
			}
			return { ok: true, status };
		},
		releaseTaskGitActionPrompt: async (workspaceScope, input): Promise<RuntimeTaskGitActionPromptReleaseResponse> => {
			const body = parseTaskGitActionPromptReleaseRequest(input);
			const released = await releaseTaskGitActionPrompt({
				workspacePath: workspaceScope.workspacePath,
				taskId: body.taskId,
				action: body.action,
			});
			if (released) {
				void deps.broadcastRuntimeWorkspaceStateUpdated(workspaceScope.workspaceId, workspaceScope.workspacePath);
			}
			return { ok: released };
		},
		// PRLINK-5: manual PR link add. The server re-parses the URL with the
		// strict shared parser (authoritative); invalid URLs are never stored.
		addTaskPullRequest: async (workspaceScope, input): Promise<RuntimeTaskPullRequestLinkResponse> => {
			try {
				const body = parseTaskPullRequestLinkRequest(input);
				const board = await loadWorkspaceBoardById(workspaceScope.workspaceId);
				if (!taskExistsOnBoard(board, body.taskId)) {
					return {
						ok: false,
						error: `Task "${body.taskId}" not found`,
						pullRequest: null,
					} satisfies RuntimeTaskPullRequestLinkResponse;
				}
				const parsed = parsePullRequestUrl(body.url);
				if (!parsed) {
					return {
						ok: false,
						error: "Not a valid pull request URL.",
						pullRequest: null,
					} satisfies RuntimeTaskPullRequestLinkResponse;
				}
				const result = await recordTaskPullRequests({
					workspacePath: workspaceScope.workspacePath,
					taskId: body.taskId,
					links: [parsed],
					source: "manual",
				});
				if (result.changed) {
					void deps.broadcastRuntimeWorkspaceStateUpdated(
						workspaceScope.workspaceId,
						workspaceScope.workspacePath,
					);
					// PRTRACK-1: a new PR link changes task-derived subscription
					// demand. Fire-and-forget: the response is never delayed.
					deps.runPrTrackingReconcilePass?.({
						workspaceId: workspaceScope.workspaceId,
						workspacePath: workspaceScope.workspacePath,
					});
				}
				// Re-read from the board: the recorded entry, or the existing
				// identical one on a duplicate add (no revision bump).
				const recorded =
					(await loadWorkspaceBoardById(workspaceScope.workspaceId)).columns
						.flatMap((column) => column.cards)
						.find((card) => card.id === body.taskId)?.pullRequests ?? [];
				const pullRequest =
					recorded.find((entry) => getPullRequestIdentityKey(entry) === getPullRequestIdentityKey(parsed)) ?? null;
				if (!pullRequest) {
					return {
						ok: false,
						error: "Could not record the pull request.",
						pullRequest: null,
					} satisfies RuntimeTaskPullRequestLinkResponse;
				}
				return {
					ok: true,
					pullRequest,
				} satisfies RuntimeTaskPullRequestLinkResponse;
			} catch (error) {
				return {
					ok: false,
					error: error instanceof Error ? error.message : String(error),
					pullRequest: null,
				} satisfies RuntimeTaskPullRequestLinkResponse;
			}
		},
		// PRLINK-5: manual PR link remove. Unknown URL -> ok: false (no throw),
		// matching the neighboring routes' error style.
		removeTaskPullRequest: async (workspaceScope, input): Promise<RuntimeTaskPullRequestLinkResponse> => {
			try {
				const body = parseTaskPullRequestLinkRequest(input);
				const parsed = parsePullRequestUrl(body.url);
				if (!parsed) {
					return {
						ok: false,
						error: "Not a valid pull request URL.",
						pullRequest: null,
					} satisfies RuntimeTaskPullRequestLinkResponse;
				}
				const board = await loadWorkspaceBoardById(workspaceScope.workspaceId);
				if (!taskExistsOnBoard(board, body.taskId)) {
					return {
						ok: false,
						error: `Task "${body.taskId}" not found`,
						pullRequest: null,
					} satisfies RuntimeTaskPullRequestLinkResponse;
				}
				// This mutation has no "add" counterpart in recordTaskPullRequests,
				// so it is the documented direct mutateWorkspaceState call outside
				// the record path (PRLINK-5).
				const identityKey = getPullRequestIdentityKey(parsed);
				const response = await mutateWorkspaceState<boolean>(workspaceScope.workspacePath, (state) => {
					const result = removeTaskPullRequest(state.board, body.taskId, identityKey);
					return { board: result.board, value: result.removed, save: result.removed };
				});
				if (response.saved) {
					void deps.broadcastRuntimeWorkspaceStateUpdated(
						workspaceScope.workspaceId,
						workspaceScope.workspacePath,
					);
					// PRTRACK-1: a removed PR link may clear a card's selected
					// automation PR or its last link — re-derive demand.
					// Fire-and-forget: the response is never delayed.
					deps.runPrTrackingReconcilePass?.({
						workspaceId: workspaceScope.workspaceId,
						workspacePath: workspaceScope.workspacePath,
					});
				}
				return response.value
					? ({ ok: true, pullRequest: null } satisfies RuntimeTaskPullRequestLinkResponse)
					: ({
							ok: false,
							error: "No matching pull request is recorded for this task.",
							pullRequest: null,
						} satisfies RuntimeTaskPullRequestLinkResponse);
			} catch (error) {
				return {
					ok: false,
					error: error instanceof Error ? error.message : String(error),
					pullRequest: null,
				} satisfies RuntimeTaskPullRequestLinkResponse;
			}
		},
		// PRLINK-6: explicit display-only primary. Display preference only —
		// never touches the Automation PR selection, settings, or tracking.
		// `url: null` clears all explicit flags. The response reuses the
		// link-response shape: the selected entry re-read from the board, or
		// null when cleared.
		setPrimaryTaskPullRequest: async (workspaceScope, input): Promise<RuntimeTaskPullRequestLinkResponse> => {
			try {
				const body = parseTaskPullRequestPrimaryRequest(input);
				let identityKey: string | null;
				if (body.url === null) {
					identityKey = null;
				} else {
					const parsed = parsePullRequestUrl(body.url);
					if (!parsed) {
						return {
							ok: false,
							error: "Not a valid pull request URL.",
							pullRequest: null,
						} satisfies RuntimeTaskPullRequestLinkResponse;
					}
					identityKey = getPullRequestIdentityKey(parsed);
				}
				const board = await loadWorkspaceBoardById(workspaceScope.workspaceId);
				if (!taskExistsOnBoard(board, body.taskId)) {
					return {
						ok: false,
						error: `Task "${body.taskId}" not found`,
						pullRequest: null,
					} satisfies RuntimeTaskPullRequestLinkResponse;
				}
				const recorded =
					board.columns.flatMap((column) => column.cards).find((card) => card.id === body.taskId)?.pullRequests ??
					[];
				if (identityKey !== null && !recorded.some((entry) => getPullRequestIdentityKey(entry) === identityKey)) {
					return {
						ok: false,
						error: "That pull request is not linked to this task.",
						pullRequest: null,
					} satisfies RuntimeTaskPullRequestLinkResponse;
				}
				const response = await mutateWorkspaceState<boolean>(workspaceScope.workspacePath, (state) => {
					const result = setPrimaryTaskPullRequest(state.board, body.taskId, identityKey);
					// save: false on a no-op so a redundant choice does not bump
					// the revision or trigger a broadcast.
					return { board: result.board, value: result.updated, save: result.updated };
				});
				if (response.saved) {
					void deps.broadcastRuntimeWorkspaceStateUpdated(
						workspaceScope.workspaceId,
						workspaceScope.workspacePath,
					);
				}
				// Re-read the board so the response reflects the authoritative
				// entry (or null when cleared), matching the add/remove style.
				const authoritative =
					(await loadWorkspaceBoardById(workspaceScope.workspaceId)).columns
						.flatMap((column) => column.cards)
						.find((card) => card.id === body.taskId)?.pullRequests ?? [];
				const pullRequest =
					identityKey === null
						? null
						: (authoritative.find((entry) => getPullRequestIdentityKey(entry) === identityKey) ?? null);
				// A null result is the successful cleared state, not an error.
				if (pullRequest === null && identityKey !== null) {
					return {
						ok: false,
						error: "Could not update the display primary.",
						pullRequest: null,
					} satisfies RuntimeTaskPullRequestLinkResponse;
				}
				return {
					ok: true,
					pullRequest,
				} satisfies RuntimeTaskPullRequestLinkResponse;
			} catch (error) {
				return {
					ok: false,
					error: error instanceof Error ? error.message : String(error),
					pullRequest: null,
				} satisfies RuntimeTaskPullRequestLinkResponse;
			}
		},
		// PRLINK-5: opt-in refresh. User-initiated, so a bounded await (the 10s
		// gh timeout inside the lookup) is fine.
		refreshTaskPullRequests: async (workspaceScope, input): Promise<RuntimeTaskPullRequestsRefreshResponse> => {
			try {
				const body = parseTaskPullRequestsRefreshRequest(input);
				const board = await loadWorkspaceBoardById(workspaceScope.workspaceId);
				if (!taskExistsOnBoard(board, body.taskId)) {
					return {
						ok: false,
						updated: 0,
						error: `Task "${body.taskId}" not found`,
					} satisfies RuntimeTaskPullRequestsRefreshResponse;
				}
				const result = await lookupTaskPullRequests({
					workspacePath: workspaceScope.workspacePath,
					taskId: body.taskId,
				});
				if (result.recorded > 0) {
					void deps.broadcastRuntimeWorkspaceStateUpdated(
						workspaceScope.workspaceId,
						workspaceScope.workspacePath,
					);
				}
				// The reason is what the explicit Refresh toasts; it is never
				// surfaced for the automatic review-entry lookup.
				return {
					ok: true,
					updated: result.recorded,
					reason: result.reason,
				} satisfies RuntimeTaskPullRequestsRefreshResponse;
			} catch (error) {
				return {
					ok: false,
					updated: 0,
					error: error instanceof Error ? error.message : String(error),
				} satisfies RuntimeTaskPullRequestsRefreshResponse;
			}
		},
		// PRLINK-9: provider-aware metadata refresh of ONE linked PR (by URL).
		refreshTaskPullRequestEntry: async (workspaceScope, input): Promise<RuntimeTaskPullRequestRefreshResponse> => {
			try {
				const body = parseTaskPullRequestSingleRefreshRequest(input);
				const board = await loadWorkspaceBoardById(workspaceScope.workspaceId);
				if (!taskExistsOnBoard(board, body.taskId)) {
					return {
						ok: false,
						updated: 0,
						outcomes: [],
						error: `Task "${body.taskId}" not found`,
					} satisfies RuntimeTaskPullRequestRefreshResponse;
				}
				const coordinator = deps.getPrTrackingCoordinator?.();
				if (!coordinator) {
					return {
						ok: false,
						updated: 0,
						outcomes: [],
						error: "PR tracking is not available",
					} satisfies RuntimeTaskPullRequestRefreshResponse;
				}
				const result = await refreshTaskPullRequestEntryCore({
					workspacePath: workspaceScope.workspacePath,
					taskId: body.taskId,
					url: body.url,
					refresh: (canonicalPrKey) => coordinator.refreshPrMetadataOnce(canonicalPrKey),
				});
				if (result.updated > 0) {
					void deps.broadcastRuntimeWorkspaceStateUpdated(
						workspaceScope.workspaceId,
						workspaceScope.workspacePath,
					);
				}
				return result;
			} catch (error) {
				return {
					ok: false,
					updated: 0,
					outcomes: [],
					error: error instanceof Error ? error.message : String(error),
				} satisfies RuntimeTaskPullRequestRefreshResponse;
			}
		},
		// PRLINK-9: provider-aware metadata refresh of EVERY linked PR.
		refreshLinkedTaskPullRequests: async (workspaceScope, input): Promise<RuntimeTaskPullRequestRefreshResponse> => {
			try {
				const body = parseTaskPullRequestLinkedRefreshRequest(input);
				const board = await loadWorkspaceBoardById(workspaceScope.workspaceId);
				if (!taskExistsOnBoard(board, body.taskId)) {
					return {
						ok: false,
						updated: 0,
						outcomes: [],
						error: `Task "${body.taskId}" not found`,
					} satisfies RuntimeTaskPullRequestRefreshResponse;
				}
				const coordinator = deps.getPrTrackingCoordinator?.();
				if (!coordinator) {
					return {
						ok: false,
						updated: 0,
						outcomes: [],
						error: "PR tracking is not available",
					} satisfies RuntimeTaskPullRequestRefreshResponse;
				}
				const result = await refreshLinkedTaskPullRequestsCore({
					workspacePath: workspaceScope.workspacePath,
					taskId: body.taskId,
					refresh: (canonicalPrKey) => coordinator.refreshPrMetadataOnce(canonicalPrKey),
				});
				if (result.updated > 0) {
					void deps.broadcastRuntimeWorkspaceStateUpdated(
						workspaceScope.workspaceId,
						workspaceScope.workspacePath,
					);
				}
				return result;
			} catch (error) {
				return {
					ok: false,
					updated: 0,
					outcomes: [],
					error: error instanceof Error ? error.message : String(error),
				} satisfies RuntimeTaskPullRequestRefreshResponse;
			}
		},
		loadWorkspaceChanges: async (workspaceScope) => {
			return await getWorkspaceChanges(workspaceScope.workspacePath);
		},
		loadGitLog: async (workspaceScope, input) => {
			const taskScope = normalizeOptionalTaskWorkspaceScopeInput(input.taskScope ?? null);
			let logCwd = workspaceScope.workspacePath;
			if (taskScope) {
				logCwd = await resolveTaskCwd({
					cwd: workspaceScope.workspacePath,
					taskId: taskScope.taskId,
					baseRef: taskScope.baseRef,
					ensure: false,
				});
			}
			return await getGitLog({
				cwd: logCwd,
				ref: input.ref ?? null,
				refs: input.refs ?? null,
				maxCount: input.maxCount,
				skip: input.skip,
			});
		},
		loadGitRefs: async (workspaceScope, input) => {
			const taskScope = normalizeOptionalTaskWorkspaceScopeInput(input ?? null);
			let refsCwd = workspaceScope.workspacePath;
			if (taskScope) {
				refsCwd = await resolveTaskCwd({
					cwd: workspaceScope.workspacePath,
					taskId: taskScope.taskId,
					baseRef: taskScope.baseRef,
					ensure: false,
				});
			}
			return await getGitRefs(refsCwd);
		},
		loadCommitDiff: async (workspaceScope, input) => {
			const taskScope = normalizeOptionalTaskWorkspaceScopeInput(input.taskScope ?? null);
			let diffCwd = workspaceScope.workspacePath;
			if (taskScope) {
				diffCwd = await resolveTaskCwd({
					cwd: workspaceScope.workspacePath,
					taskId: taskScope.taskId,
					baseRef: taskScope.baseRef,
					ensure: false,
				});
			}
			return await getCommitDiff({
				cwd: diffCwd,
				commitHash: input.commitHash,
			});
		},
	};
}
