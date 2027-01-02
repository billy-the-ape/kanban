// Coordinates the runtime-side TRPC handlers used by the browser.
// This is the main backend entrypoint for sessions, settings, git, and
// workspace actions, but detailed Cline, terminal, and config behavior
// should stay in focused services instead of accumulating here.

import { rm } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { TRPCError } from "@trpc/server";
import {
	buildClineCompactionConfig,
	CLINE_COMPACTION_RESERVE_TOKENS_DEFAULT,
} from "../cline-sdk/cline-compaction-config";
import { readTaskCompactionEvent } from "../cline-sdk/cline-context-events";
import { buildTaskContextUsage } from "../cline-sdk/cline-context-usage";
import { createClineMcpRuntimeService } from "../cline-sdk/cline-mcp-runtime-service";
import { createClineMcpSettingsService } from "../cline-sdk/cline-mcp-settings-service";
import type { ResolvedClineLaunchConfig } from "../cline-sdk/cline-provider-service";
import { createClineProviderService } from "../cline-sdk/cline-provider-service";
import type { ClineReviewSessionService } from "../cline-sdk/cline-review-session-service";
import { isClineClearSlashCommand } from "../cline-sdk/cline-slash-commands";
import type { ClineTaskExportSnapshot } from "../cline-sdk/cline-task-export-snapshot";
import type { ClineTaskSessionService } from "../cline-sdk/cline-task-session-service";
import type { ClineTurnPreparation } from "../cline-sdk/cline-turn-preparation";
import {
	listValidationJobRecords,
	readValidationJobLogReference,
	type ValidationJobRecord,
} from "../cline-sdk/validation-job-service";
import type { RuntimeConfigState } from "../config/runtime-config";
import { updateGlobalRuntimeConfig, updateRuntimeConfig } from "../config/runtime-config";
import type {
	GitHubPrMergeCompletion,
	RuntimeAgentId,
	RuntimeBoardCard,
	RuntimeCommandRunResponse,
	RuntimeEffectiveContextWindow,
	RuntimeGitDeliveryReceipt,
	RuntimeRunUpdateResponse,
	RuntimeTaskChatPrLinking,
	RuntimeTaskChatSendRequest,
	RuntimeTaskChatSendResponse,
	RuntimeTaskDeliveryInfoResponse,
	RuntimeTaskDeliveryStartResponse,
	RuntimeTaskDiagnosticsActionResponse,
	RuntimeTaskDiagnosticsResponse,
	RuntimeTaskDispatchRecord,
	RuntimeTaskInitialStartOutcome,
	RuntimeTaskPhaseSummary,
	RuntimeTaskPhasesResponse,
	RuntimeTaskPreservationInfoResponse,
	RuntimeTaskPreservationRecord,
	RuntimeTaskPrTrackingStateResponse,
	RuntimeTaskQualitySummaryResponse,
	RuntimeTaskReviewInfoResponse,
	RuntimeTaskSessionRecoveryRecord,
	RuntimeTaskSessionStartRequest,
	RuntimeTaskSessionStartResponse,
	RuntimeTaskSessionSummary,
	RuntimeTaskWriterActivity,
	RuntimeUpdateStatusResponse,
} from "../core/api-contract";
import {
	runtimeTaskInitialStartStatusRequestSchema,
	runtimeTaskLaunchRecoveryRequestSchema,
	runtimeTaskTranscriptRequestSchema,
} from "../core/api-contract";
import {
	parseClineAccountSwitchRequest,
	parseClineAddProviderRequest,
	parseClineDeviceAuthCompleteRequest,
	parseClineMcpOAuthRequest,
	parseClineMcpSettingsSaveRequest,
	parseClineOauthLoginRequest,
	parseClineProviderModelsRequest,
	parseClineProviderSettingsSaveRequest,
	parseClineUpdateProviderRequest,
	parseCommandRunRequest,
	parseRuntimeConfigSaveRequest,
	parseShellSessionStartRequest,
	parseTaskChatAbortRequest,
	parseTaskChatCancelRequest,
	parseTaskChatClearRequest,
	parseTaskChatMessagesRequest,
	parseTaskChatReloadRequest,
	parseTaskChatSendRequest,
	parseTaskDeliveryInfoRequest,
	parseTaskDeliveryStartRequest,
	parseTaskDiagnosticsActionRequest,
	parseTaskDiagnosticsRequest,
	parseTaskPhasesRequest,
	parseTaskPrAutomationSettingsRequest,
	parseTaskPrCommentResumeRequest,
	parseTaskPrTrackingStateRequest,
	parseTaskQualitySummaryRequest,
	parseTaskReviewInfoRequest,
	parseTaskReviewStartRequest,
	parseTaskSessionInputRequest,
	parseTaskSessionStartRequest,
	parseTaskSessionStopRequest,
} from "../core/api-validation";
import { isHomeAgentSessionId } from "../core/home-agent-session";
import { getTaskColumnId, moveTaskToColumn, setTaskAutoAddressComments } from "../core/task-board-mutations";
import { computeTaskPhase, isDeliveryResumable, type TaskPhaseInput } from "../core/task-diagnostics";
import { buildTaskDiagnosticsExportV3, type TaskDiagnosticsExportV3Plan } from "../core/task-diagnostics-export-v3";
import { isLiveTaskSessionState } from "../core/task-display-state";
import { checkTaskLaunchRequirements } from "../core/task-launch-requirements";
import {
	buildTaskQualitySummaryResponse,
	buildUnavailableTaskQualitySummaryResponse,
	type TaskQualitySummaryJobEvent,
} from "../core/task-quality-summary";
import { resolveTaskTitle } from "../core/task-title.js";
import { reconcileOrphanedSessionSummary, resolveWorkspaceSessionSummaries } from "../core/workspace-session-summaries";
import type { PrCommentAutomationService } from "../pr-tracking/comment-automation-service";
import { openInBrowser } from "../server/browser";
import { getTaskWriterActivity } from "../server/task-writer-activity";
import { loadWorkspaceBoardById, mutateWorkspaceState } from "../state/workspace-state";
import { readTaskDispatchRecord, writeTaskDispatchRecord } from "../task-dispatch/dispatch-records";
import {
	collectTaskDispatchSessions,
	getTaskDispatchStatus,
	reconcileTaskDispatch,
	releaseTaskFromDispatchQueue,
	dispatchReadyTasks as runTaskDispatchPass,
	type TaskDispatchDeps,
} from "../task-dispatch/task-dispatch-service";
import { buildRuntimeConfigResponse, describeUnrunnableAgent, resolveAgentCommand } from "../terminal/agent-registry";
import { buildBracketedPasteFrame } from "../terminal/bracketed-paste";
import { type PiModelCapacityGate, sharedPiModelCapacityGate } from "../terminal/pi-model-capacity";
import { derivePiSessionId, getPiTaskSessionDir, readPiSessionRecord } from "../terminal/pi-session-options";
import { collectRestorablePiCardIds, isDetachedPiRestoreCandidate } from "../terminal/pi-session-restore";
import { resolvePiTurnTarget } from "../terminal/pi-turn-target";
import type { TerminalSessionManager } from "../terminal/session-manager";
import { readTaskSessionRecoveryRecord } from "../terminal/session-recovery-records";
import { logTaskLaunchFailure } from "../terminal/task-launch-failure-log";
import { assessUnstartedTaskRecovery, type UnstartedTaskRecoveryAssessment } from "../terminal/task-unstarted-recovery";
import { readTaskTranscriptPage } from "../transcript/task-transcript";
import { resolveVibeTaskSession } from "../transcript/vibe-session-resolver";
import { createVerificationRunner } from "../verification/verification-service";
import { prepareTaskWorktreeDependencies } from "../workspace/dependencies/prepare-task-worktree-dependencies";
import { evaluateDependentsUnlock, getGitDeliveryService, readTaskDeliveryReceipt } from "../workspace/git-delivery";
import { resolveTaskChatPrLinking } from "../workspace/task-chat-pr-linking";
import {
	readTaskInitialStartRecord,
	getTaskInitialStartStatus as readTaskInitialStartStatus,
} from "../workspace/task-initial-start";
import { clearTaskLastPrompt, recordTaskLastPrompt } from "../workspace/task-last-prompt";
import { findTaskPatch } from "../workspace/task-patch";
import { readTaskPreservationRecord } from "../workspace/task-preservation";
import { resetUnstartedQueuedWorktree } from "../workspace/task-queued-reset";
import { findTaskBaseRef, readReviewOutcome } from "../workspace/task-review-handoff";
import {
	getTaskPreservationInfo,
	prepareInitialTaskWorktree,
	recoverTaskWorktree,
	resolveTaskCwd,
	taskWorktreeExists,
} from "../workspace/task-worktree";
import { captureTaskTurnCheckpoint } from "../workspace/turn-checkpoints";
import type { RuntimeTrpcContext, RuntimeTrpcWorkspaceScope } from "./app-router";

export interface CreateRuntimeApiDependencies {
	getActiveWorkspaceId: () => string | null;
	getActiveRuntimeConfig?: () => RuntimeConfigState;
	loadScopedRuntimeConfig: (scope: RuntimeTrpcWorkspaceScope) => Promise<RuntimeConfigState>;
	setActiveRuntimeConfig: (config: RuntimeConfigState) => void;
	/**
	 * AUTOREV-03: invoked after a runtime config update so server-owned
	 * rollout transitions (off/dry-run/active) can trigger backfill of
	 * eligible heads and queued-work cancellation.
	 */
	onRuntimeConfigUpdated?: (previous: RuntimeConfigState | null, next: RuntimeConfigState) => void | Promise<void>;
	getScopedTerminalManager: (scope: RuntimeTrpcWorkspaceScope) => Promise<TerminalSessionManager>;
	/**
	 * The per-model capacity queue every Pi coding turn joins: the initial prompt
	 * and each later input Kanban submits. Defaults to the process-wide gate; a
	 * caller with its own queue (or a test with fixed capacity) injects one.
	 */
	piCapacityGate?: PiModelCapacityGate;
	getScopedClineTaskSessionService: (scope: RuntimeTrpcWorkspaceScope) => Promise<ClineTaskSessionService>;
	/** B-6: the per-workspace bounded review session service (its own Cline session instance). */
	getScopedReviewSessionService?: (scope: RuntimeTrpcWorkspaceScope) => Promise<ClineReviewSessionService>;
	/**
	 * DIAG-2: read-only, typed transcript export snapshot of every session a
	 * task owns (working + review + verification repair). The diagnostics
	 * export streams the full, unmodified bundle; a missing snapshot degrades
	 * to an explicit transcript gap, never an error.
	 */
	getTaskExportSnapshot: (
		workspaceScope: RuntimeTrpcWorkspaceScope,
		taskId: string,
	) => Promise<{
		taskSnapshot: ClineTaskExportSnapshot | null;
		/** Non-null when the task class snapshot read failed (Decision 5: carried as an export gap). */
		taskSnapshotError: string | null;
		reviewSnapshot: ClineTaskExportSnapshot | null;
		/** Non-null when the review/repair lineage snapshot read failed (Decision 5: carried as an export gap). */
		reviewSnapshotError: string | null;
	}>;
	resolveInteractiveShellCommand: () => { binary: string; args: string[] };
	runCommand: (command: string, cwd: string) => Promise<RuntimeCommandRunResponse>;
	broadcastClineMcpAuthStatusesUpdated?: (
		statuses: Awaited<ReturnType<ReturnType<typeof createClineMcpRuntimeService>["getAuthStatuses"]>>,
	) => void;
	broadcastTaskChatCleared?: (workspaceId: string, taskId: string) => void;
	bumpClineSessionContextVersion?: () => void;
	prepareForStateReset?: () => Promise<void>;
	getUpdateStatus: () => RuntimeUpdateStatusResponse;
	runUpdateNow: () => Promise<RuntimeRunUpdateResponse>;
	/** B-9: broadcast after dispatch-driven board mutations (fire-and-forget is fine). */
	broadcastRuntimeWorkspaceStateUpdated?: (workspaceId: string, workspacePath: string) => void;
	/** B-9: surface fire-and-forget dispatch pass failures (a missed pass is retried by the next trigger). */
	warnTaskDispatchError?: (error: unknown) => void;
	/** COMMENT-0: the runtime-wide comment-handling observer (optional in partial harnesses). */
	getPrCommentAutomationService?: () => PrCommentAutomationService | null;
	/**
	 * PRTRACK-1: shared lifecycle gate for deterministic delivery — reports
	 * whether another task's PR operation currently holds a reservation on the
	 * task's automation PR (busy → delivery must not race it).
	 */
	checkPrDeliveryReservation?: (
		scope: RuntimeTrpcWorkspaceScope,
		taskId: string,
	) => Promise<{ busy: boolean; reason: string | null }>;
	/**
	 * MERGE-1: completed merge-completion bindings per task in this workspace
	 * (taskId → latest completed binding). Feeds dispatch readiness with merge
	 * evidence as an alternative to delivery receipts. Optional in partial
	 * harnesses: readiness then falls back to delivery receipts only.
	 */
	getCompletedMergeCompletions?: (scope: RuntimeTrpcWorkspaceScope) => Promise<Map<string, GitHubPrMergeCompletion>>;
}

/**
 * The reusable backend task-chat sender — the same path the browser's
 * `sendTaskChatMessage` procedure and the COMMENT-0 automation service use.
 */
export function createTaskChatMessageSender(deps: {
	getScopedClineTaskSessionService: (scope: RuntimeTrpcWorkspaceScope) => Promise<ClineTaskSessionService>;
	broadcastTaskChatCleared?: (workspaceId: string, taskId: string) => void;
	resolveClineLaunchConfig: () => Promise<ResolvedClineLaunchConfig>;
	/**
	 * LASTPROMPT: optional post-send recording of the latest user-authored
	 * prompt on the task card. It runs after the send (including the
	 * rebind/retry path) succeeded; rejected sends and clear commands
	 * return before it. The automation service sender deliberately does
	 * not wire it, so auto-generated instructions never update the card
	 * preview. Must never throw.
	 */
	recordLastUserPrompt?: (
		scope: RuntimeTrpcWorkspaceScope,
		body: RuntimeTaskChatSendRequest,
		acceptedAt: number,
	) => Promise<void>;
	/**
	 * PRLINK-8: optional post-send classification for native chat sends only.
	 * It runs after the send (including the rebind/retry path) succeeded;
	 * rejected sends and clear commands return before it. The automation
	 * service sender deliberately does not wire it, so auto-generated
	 * instructions never feed PR linking. Must never throw.
	 */
	resolvePostSendPrLinking?: (
		scope: RuntimeTrpcWorkspaceScope,
		body: RuntimeTaskChatSendRequest,
	) => Promise<RuntimeTaskChatPrLinking | undefined>;
}): (
	scope: RuntimeTrpcWorkspaceScope,
	body: RuntimeTaskChatSendRequest,
	preparePrompt?: ClineTurnPreparation,
) => Promise<RuntimeTaskChatSendResponse> {
	return async (workspaceScope, body, preparePrompt) => {
		try {
			const clineTaskSessionService = await deps.getScopedClineTaskSessionService(workspaceScope);
			if (isClineClearSlashCommand(body.text)) {
				const summary = await clineTaskSessionService.clearTaskSession(body.taskId);
				deps.broadcastTaskChatCleared?.(workspaceScope.workspaceId, body.taskId);
				return {
					ok: true,
					summary,
					message: null,
				};
			}
			const requestedMode = body.mode;
			let summary = await clineTaskSessionService.sendTaskSessionInput(
				body.taskId,
				body.text,
				requestedMode,
				body.images,
				...(preparePrompt ? ([preparePrompt] as const) : ([] as const)),
			);
			if (!summary) {
				if (!isHomeAgentSessionId(body.taskId)) {
					const reboundSummary = await clineTaskSessionService.rebindPersistedTaskSession(body.taskId);
					if (reboundSummary) {
						summary = await clineTaskSessionService.sendTaskSessionInput(
							body.taskId,
							body.text,
							requestedMode,
							body.images,
							...(preparePrompt ? ([preparePrompt] as const) : ([] as const)),
						);
					}
					if (!summary) {
						return {
							ok: false,
							summary: null,
							error: "Task chat session is not running.",
						};
					}
				} else {
					const clineLaunchConfig = await deps.resolveClineLaunchConfig();
					summary = await clineTaskSessionService.startTaskSession({
						taskId: body.taskId,
						cwd: workspaceScope.workspacePath,
						prompt: body.text,
						images: body.images,
						resumeFromPersistence: true,
						providerId: clineLaunchConfig.providerId,
						modelId: clineLaunchConfig.modelId,
						mode: requestedMode,
						apiKey: clineLaunchConfig.apiKey,
						baseUrl: clineLaunchConfig.baseUrl,
						reasoningEffort: clineLaunchConfig.reasoningEffort,
						contextWindowTokens: clineLaunchConfig.contextWindowTokens,
						contextWindowSource: clineLaunchConfig.contextWindowSource,
						compaction: buildClineCompactionConfig({ launchConfig: clineLaunchConfig }),
						compactionSafetyMarginTokens: clineLaunchConfig.compactionSettings?.safetyMarginTokens,
					});
				}
			}
			// LASTPROMPT: record the latest user-authored prompt as soon as
			// the send was accepted (queued or successful rebind), before
			// any model completion. Rejected sends and /clear return above;
			// home-agent sessions, automated callers, and blank/image-only
			// sends never participate. The recorder never throws, so a
			// persistence failure cannot turn an accepted send into a failure.
			if (!isHomeAgentSessionId(body.taskId) && body.source !== "automated" && body.text.trim().length > 0) {
				await deps.recordLastUserPrompt?.(workspaceScope, body, Date.now());
			}
			const latestMessage = clineTaskSessionService.listMessages(body.taskId).at(-1) ?? null;
			const pullRequestLinking = await deps.resolvePostSendPrLinking?.(workspaceScope, body);
			return {
				ok: true,
				summary,
				message: latestMessage,
				...(pullRequestLinking ? { pullRequestLinking } : {}),
			};
		} catch (error) {
			const message = error instanceof Error ? error.message : String(error);
			return {
				ok: false,
				summary: null,
				error: message,
			};
		}
	};
}

async function resolveExistingTaskCwdOrEnsure(options: {
	cwd: string;
	taskId: string;
	baseRef: string;
}): Promise<string> {
	try {
		return await resolveTaskCwd({
			cwd: options.cwd,
			taskId: options.taskId,
			baseRef: options.baseRef,
			ensure: false,
		});
	} catch {
		return await resolveTaskCwd({
			cwd: options.cwd,
			taskId: options.taskId,
			baseRef: options.baseRef,
			ensure: true,
		});
	}
}

/** AR-3/AR-7: cap on the quality summary's validation-job item list. */
const TASK_QUALITY_SUMMARY_JOB_EVENT_LIMIT = 200;

/** AR-3: normalized outcome of a settled validation-job record (for display). */
function validationJobOutcome(record: ValidationJobRecord): TaskQualitySummaryJobEvent["outcome"] {
	if (record.state === "running") return "started";
	if (record.state === "exited") return record.exitCode === 0 ? "completed" : "failed";
	if (record.state === "canceled") return "cancelled";
	if (record.state === "timed_out") return "timeout";
	if (record.state === "spawn_failed") return "failed";
	return "interrupted";
}

/**
 * AR-3/AR-7: read-only observation of a task's validation jobs for the
 * quality summary. Never starts, cancels, or reclassifies anything; a read
 * problem degrades to an empty list, never an error. Most recent first;
 * `items` is capped while `total` covers all recorded job records.
 */
async function collectQualitySummaryJobEvents(taskId: string): Promise<{
	events: TaskQualitySummaryJobEvent[];
	total: number;
}> {
	const records = await listValidationJobRecords(taskId).catch(() => [] as ValidationJobRecord[]);
	const total = records.length;
	const recent = [...records].sort((a, b) => (a.startedAt > b.startedAt ? -1 : a.startedAt < b.startedAt ? 1 : 0));
	const events: TaskQualitySummaryJobEvent[] = [];
	for (const record of recent) {
		if (events.length >= TASK_QUALITY_SUMMARY_JOB_EVENT_LIMIT) break;
		const logReference = await readValidationJobLogReference(record).catch(() => null);
		events.push({
			jobId: record.jobId,
			toolCallId: record.toolCallId,
			sessionId: record.sessionId,
			command: record.command,
			state: record.state,
			outcome: validationJobOutcome(record),
			exitCode: record.exitCode,
			startedAt: record.startedAt,
			endedAt: record.endedAt,
			logReference,
			// The record's own retention-cap flag is the truncation signal;
			// a retained full log is not truncated by this read-only view.
			logTruncated: record.logTruncated,
		});
	}
	return { events, total };
}

// Shared across API objects: runtime-server creates one API wrapper per request.
// This single-flight lock must outlive each wrapper.
const restoringDetachedSessions = new Map<string, Promise<RuntimeTaskSessionStartResponse>>();

export function createRuntimeApi(deps: CreateRuntimeApiDependencies): RuntimeTrpcContext["runtimeApi"] {
	const piCapacityGate = deps.piCapacityGate ?? sharedPiModelCapacityGate;
	const clineProviderService = createClineProviderService();
	const clineMcpSettingsService = createClineMcpSettingsService();
	const clineMcpRuntimeService = createClineMcpRuntimeService({
		onAuthStatusesChanged: (statuses) => {
			deps.broadcastClineMcpAuthStatusesUpdated?.(statuses);
		},
	});
	const debugResetTargetPaths = [
		join(homedir(), ".cline", "data"),
		join(homedir(), ".cline", "kanban"),
		join(homedir(), ".cline", "worktrees"),
	] as const;
	// The two bookkeeping steps a successful browser send performs on an accepted
	// prompt. They are split out of `createTaskChatMessageSender`'s hook wiring - the
	// sender takes them directly, and the recovery path below calls the same two - so
	// both record identical state without repeating the argument plumbing, and an
	// automation sender can keep leaving them unwired.
	const persistAcceptedPrompt = async (
		workspaceScope: RuntimeTrpcWorkspaceScope,
		body: RuntimeTaskChatSendRequest,
		acceptedAt: number,
	): Promise<void> => {
		await recordTaskLastPrompt({
			workspaceId: workspaceScope.workspaceId,
			workspacePath: workspaceScope.workspacePath,
			taskId: body.taskId,
			text: body.text,
			acceptedAt,
			broadcast: deps.broadcastRuntimeWorkspaceStateUpdated,
		});
	};

	const classifySentPrLinks = async (
		workspaceScope: RuntimeTrpcWorkspaceScope,
		body: RuntimeTaskChatSendRequest,
	): Promise<RuntimeTaskChatPrLinking | undefined> => {
		// PRLINK-8: home-agent sessions never participate.
		// resolveTaskChatPrLinking never throws.
		if (isHomeAgentSessionId(body.taskId)) {
			return undefined;
		}
		return resolveTaskChatPrLinking({
			workspaceId: workspaceScope.workspaceId,
			workspacePath: workspaceScope.workspacePath,
			taskId: body.taskId,
			text: body.text,
			hasImages: Boolean(body.images && body.images.length > 0),
			broadcast: deps.broadcastRuntimeWorkspaceStateUpdated,
		});
	};

	const sendTaskChatMessageCore = createTaskChatMessageSender({
		getScopedClineTaskSessionService: deps.getScopedClineTaskSessionService,
		broadcastTaskChatCleared: deps.broadcastTaskChatCleared,
		resolveClineLaunchConfig: () => clineProviderService.resolveLaunchConfig(),
		// LASTPROMPT: only the browser sender records the latest user prompt;
		// the COMMENT-0 automation service sender leaves it unwired so
		// auto-generated instructions never update the card preview.
		recordLastUserPrompt: persistAcceptedPrompt,
		resolvePostSendPrLinking: classifySentPrLinks,
	});

	// B-2.9: the effective context window (budget override → provider-settings
	// override → provider metadata → fallback) is diagnostic input for the
	// settings UI; a lookup failure must never fail the whole config read.
	// B-6: the review session service is wired per-workspace by the server; a
	// missing binding (e.g. a partial test harness) is a clear, recoverable error.
	const requireReviewSessionService = (): ((
		scope: RuntimeTrpcWorkspaceScope,
	) => Promise<ClineReviewSessionService>) => {
		if (!deps.getScopedReviewSessionService) {
			throw new Error("The review session service is not configured for this workspace.");
		}
		return deps.getScopedReviewSessionService;
	};

	const buildConfigResponse = async (runtimeConfig: RuntimeConfigState) => {
		const clineProviderSettings = clineProviderService.getProviderSettingsSummary();
		let effectiveContextWindow: RuntimeEffectiveContextWindow | null = null;
		try {
			effectiveContextWindow = await clineProviderService.resolveEffectiveContextWindow(
				runtimeConfig.contextBudget?.contextWindowOverrideTokens,
			);
		} catch {
			effectiveContextWindow = null;
		}
		return buildRuntimeConfigResponse(runtimeConfig, clineProviderSettings, { effectiveContextWindow });
	};

	// A pause while the SDK start is still queued leaves a prepared worktree
	// but no session record. Recover on explicit user input, not on startup.
	// Only a failed start is surfaced to the caller: every other outcome —
	// including a pre-check that could not run — falls through to the ordinary
	// chat sender, so recovery never breaks a send that would otherwise work.
	type UnstartedRecoveryOutcome =
		| { status: "not_applicable" }
		| { status: "recovered"; summary: RuntimeTaskSessionSummary }
		| { status: "failed"; error: string };
	const unstartedRecoveryByTaskId = new Map<string, Promise<UnstartedRecoveryOutcome>>();
	const notApplicableRecovery = (): UnstartedRecoveryOutcome => ({ status: "not_applicable" });
	const runUnstartedClineRecovery = async (
		workspaceScope: RuntimeTrpcWorkspaceScope,
		taskId: string,
		body: RuntimeTaskChatSendRequest,
	): Promise<UnstartedRecoveryOutcome> => {
		try {
			// Reject non-Cline cards before probing the SDK session host.
			const board = await loadWorkspaceBoardById(workspaceScope.workspaceId);
			const card = board?.columns
				.find((column) => column.id === "in_progress")
				?.cards.find((entry) => entry.id === taskId);
			if (!card || !card.prompt.trim()) return notApplicableRecovery();
			const configuredAgent = card.agentId ?? (await deps.loadScopedRuntimeConfig(workspaceScope)).selectedAgentId;
			// Terminal agents recover through the explicit action in the detail view,
			// never through a chat send, so this path stays Cline-scoped.
			if (configuredAgent !== "cline") return notApplicableRecovery();
			// AA-UNSUPPORTED: the same evidence rules the explicit recovery action uses,
			// so a chat "resume" and the detail view's recover button agree about what an
			// unstarted task is. Missing SDK state must never erase changes or replay
			// already delivered work, so every guard fails closed.
			const assessment = await assessUnstartedTaskRecoveryForScope(workspaceScope, taskId, card, configuredAgent);
			if (!assessment.recoverable) return notApplicableRecovery();
			// Preserve additional user instructions without turning a generic
			// Resume action into the only task prompt.
			const normalized = body.text.trim();
			const prompt = /^(resume|continue|go ahead|proceed)[.!\s]*$/i.test(normalized)
				? card.prompt
				: normalized
					? `${card.prompt}\n\nAdditional instruction on resuming: ${normalized}`
					: card.prompt;
			const started = await startTaskSessionWithAssessment(
				workspaceScope,
				{
					taskId,
					prompt,
					recoverUnstartedSession: true,
					taskTitle: card.title,
					images: [...(card.images ?? []), ...(body.images ?? [])],
					mode: body.mode,
					startInPlanMode: body.mode ? false : card.startInPlanMode,
					baseRef: card.baseRef,
					updateBaseRefBeforeStart: card.updateBaseRefBeforeStart !== false,
					agentId: card.agentId,
					clineSettings: card.clineSettings,
				},
				// The assessment above already gated this recovery; reusing it keeps one
				// launch to one read of the persisted evidence.
				assessment,
			);
			if (!started.ok || !started.summary) {
				// The recovery took over this send, so a failed start is the answer.
				return { status: "failed", error: started.error ?? "Unstarted Cline task recovery failed." };
			}
			return { status: "recovered", summary: started.summary };
		} catch {
			// Every guard above is a best-effort pre-check over persisted state and
			// the session host. A failed lookup must never turn an ordinary chat
			// send into an error, so fall back to the pre-recovery send path.
			return notApplicableRecovery();
		}
	};

	const recoverUnstartedClineTask = (
		workspaceScope: RuntimeTrpcWorkspaceScope,
		taskId: string,
		body: RuntimeTaskChatSendRequest,
	): Promise<UnstartedRecoveryOutcome> => {
		const pending = unstartedRecoveryByTaskId.get(taskId);
		if (pending) {
			// Another send already owns this task's recovery. Order this one behind
			// it and then fall through to the ordinary sender, so its own text is
			// delivered to the recovered session instead of being reported as
			// delivered and silently dropped.
			return pending.then(notApplicableRecovery, notApplicableRecovery);
		}
		const recovery = runUnstartedClineRecovery(workspaceScope, taskId, body);
		unstartedRecoveryByTaskId.set(taskId, recovery);
		const clearRecovery = () => {
			if (unstartedRecoveryByTaskId.get(taskId) === recovery) unstartedRecoveryByTaskId.delete(taskId);
		};
		void recovery.then(clearRecovery, clearRecovery);
		return recovery;
	};

	// Bookkeeping a recovery start shares with a successful native chat send: the
	// `persistAcceptedPrompt`/`classifySentPrLinks` helpers, which record the
	// accepted prompt preview and classify PR links. Neither helper may turn an
	// accepted recovery into a failure, so both stay defensive and their errors
	// are swallowed here.
	const recordUnstartedRecoverySend = async (
		workspaceScope: RuntimeTrpcWorkspaceScope,
		body: RuntimeTaskChatSendRequest,
	): Promise<RuntimeTaskChatPrLinking | undefined> => {
		let pullRequestLinking: RuntimeTaskChatPrLinking | undefined;
		try {
			if (body.text.trim()) {
				await persistAcceptedPrompt(workspaceScope, body, Date.now());
			}
			pullRequestLinking = await classifySentPrLinks(workspaceScope, body);
		} catch {
			// Best-effort preview and PR-link classification only.
		}
		return pullRequestLinking;
	};

	/**
	 * AA-UNSUPPORTED: gather the evidence an unstarted-task recovery needs and
	 * assess it. Read-only: nothing here touches the worktree, the board or a
	 * session record.
	 *
	 * The worktree/baseline/receipt guards are agent-independent. The one thing
	 * that cannot be shared is proving no agent conversation exists, so each
	 * agent contributes its own probe and an agent without one is refused rather
	 * than guessed at (see `assessUnstartedTaskRecovery`).
	 */
	const assessUnstartedTaskRecoveryForScope = async (
		workspaceScope: RuntimeTrpcWorkspaceScope,
		taskId: string,
		card: RuntimeBoardCard | null,
		agentId: RuntimeAgentId | null,
	): Promise<UnstartedTaskRecoveryAssessment> => {
		const terminalManager = await deps.getScopedTerminalManager(workspaceScope);
		// The session evidence is sampled first and remembered as a value: a
		// conversation that appears while the (slower) worktree reads are in flight
		// must still be caught by the launch-time re-check, exactly as it was before
		// these guards were shared. Native Cline sessions live outside the terminal
		// manager, and the Cline host is only started for a card that could
		// realistically be one, because probing it cold-starts the SDK host.
		const conversationEvidence = await (async (): Promise<{
			hasAgentConversation: (() => Promise<boolean>) | undefined;
			additionalSummaries: RuntimeTaskSessionSummary[];
		}> => {
			if (agentId === "cline") {
				const clineTaskSessionService = await deps.getScopedClineTaskSessionService(workspaceScope);
				const summary = clineTaskSessionService.getSummary(taskId);
				const hasConversation = await clineTaskSessionService.hasRecoverableTaskSession(taskId).catch(() => true);
				const hasAssistantMessage = clineTaskSessionService
					.listMessages(taskId)
					.some((message) => message.role === "assistant");
				return {
					additionalSummaries: summary ? [summary] : [],
					hasAgentConversation: async () => hasConversation || hasAssistantMessage,
				};
			}
			if (agentId === "pi") {
				const piScope = { workspaceId: workspaceScope.workspaceId, taskId };
				// Pi keeps its conversation under a Kanban-minted id in a Kanban-owned
				// directory, so "no file" really does mean "no conversation to duplicate".
				const hasConversation = (
					await readPiSessionRecord({
						sessionId: derivePiSessionId(piScope),
						sessionDir: getPiTaskSessionDir(piScope),
					})
				).found;
				return {
					additionalSummaries: [],
					hasAgentConversation: async () => hasConversation,
				};
			}
			return { additionalSummaries: [], hasAgentConversation: undefined };
		})();
		const [baseline, work, deliveryReceipt, storedPatch] = await Promise.all([
			readTaskInitialStartRecord(taskId).catch(() => null),
			getTaskPreservationInfo({ repoPath: workspaceScope.workspacePath, taskId }).catch(() => null),
			readTaskDeliveryReceipt(taskId).catch(() => null),
			findTaskPatch(taskId)
				.then((patch) => patch !== null)
				.catch(() => true),
		]);
		return await assessUnstartedTaskRecovery({
			taskId,
			card,
			agentId,
			terminal: {
				getSummary: (id) => terminalManager.getSummary(id),
				hasActiveProcess: (id) => terminalManager.hasActiveProcess(id),
			},
			baseline,
			work,
			deliveryReceipt,
			hasStoredPatch: storedPatch,
			additionalSummaries: conversationEvidence.additionalSummaries,
			hasAgentConversation: conversationEvidence.hasAgentConversation,
		});
	};

	/** The persisted card for one task, or null when the board cannot be read. */
	const loadBoardCardById = async (workspaceScope: RuntimeTrpcWorkspaceScope, taskId: string) => {
		const board = await loadWorkspaceBoardById(workspaceScope.workspaceId).catch(() => null);
		return board?.columns.flatMap((column) => column.cards).find((entry) => entry.id === taskId) ?? null;
	};

	const returningTaskIds = new Set<string>();
	const taskLaunchVersions = new Map<string, number>();
	// Shared by the tRPC handler (manual starts) and the B-9 dispatch queue, so
	// queued tasks launch through exactly the code path the UI uses.
	/**
	 * `recoveryAssessment` lets a caller that already assessed the same evidence —
	 * the Cline chat recovery below — hand the answer over instead of making the
	 * runtime read the baseline record, the worktree state and the agent's own
	 * session host twice for one launch. It is deliberately an extra parameter of
	 * the internal function rather than a request field: the assessment is
	 * runtime-internal evidence, and a tRPC caller must not be able to talk its way
	 * past the guard. `startTaskSession` below is the two-argument public surface.
	 */
	const startTaskSessionWithAssessment = async (
		workspaceScope: RuntimeTrpcWorkspaceScope,
		input: unknown,
		recoveryAssessment?: UnstartedTaskRecoveryAssessment,
	) => {
		// UPD-0: terminal initial-start preparation outcome surfaced on the
		// response (null for home-agent sessions and non-preparation failures).
		let initialStart: RuntimeTaskInitialStartOutcome | null = null;
		try {
			const body = parseTaskSessionStartRequest(input);
			let restorePaused = false;
			if (body.restoreDetachedSession) {
				if (
					body.prompt.trim() ||
					body.resumeFromTrash ||
					body.images?.length ||
					body.startInPlanMode ||
					(body.agentId !== undefined && body.agentId !== "pi")
				) {
					throw new Error("Pi session restoration cannot run a prompt or change execution options.");
				}
				if (isHomeAgentSessionId(body.taskId)) throw new Error("Home sessions cannot be auto-restored.");
				const board = await loadWorkspaceBoardById(workspaceScope.workspaceId);
				// The same lane rule the shutdown coordinator uses to decide which
				// worktree to keep, so a card it preserved is never refused here.
				if (!collectRestorablePiCardIds(board).has(body.taskId)) {
					throw new Error("Only active or Review tasks can be restored.");
				}
				// A restored Pi conversation starts without a turn. Keep an In Progress
				// card paused and leave a card that already reached Review in that lane.
				restorePaused = getTaskColumnId(board, body.taskId) === "in_progress";
				const manager = await deps.getScopedTerminalManager(workspaceScope);
				const saved = manager.getSummary(body.taskId);
				if (manager.hasActiveProcess(body.taskId)) return { ok: true, summary: saved, initialStart: null };
				if (!isDetachedPiRestoreCandidate(saved)) {
					throw new Error(
						"No interrupted Pi process exists; refusing to launch a new conversation. A stopped or crashed Pi session stays ended.",
					);
				}
				const piScope = { workspaceId: workspaceScope.workspaceId, taskId: body.taskId };
				const record = await readPiSessionRecord({
					sessionId: derivePiSessionId(piScope),
					sessionDir: getPiTaskSessionDir(piScope),
				});
				if (!record.found) throw new Error("The exact Pi conversation is unavailable.");
				if (!(await taskWorktreeExists(workspaceScope.workspacePath, body.taskId))) {
					throw new Error("The original worktree is missing; refusing to create a new one.");
				}
			}
			const launchVersion = taskLaunchVersions.get(body.taskId) ?? 0;
			const isLaunchCurrent = (): boolean =>
				!returningTaskIds.has(body.taskId) && launchVersion === (taskLaunchVersions.get(body.taskId) ?? 0);
			const assertLaunchCurrent = () => {
				if (!isLaunchCurrent()) {
					throw new Error("Task was returned to Backlog during launch.");
				}
			};
			if (returningTaskIds.has(body.taskId)) throw new Error("Task is returning to Backlog.");
			if (body.resumeFromTrash) {
				deps.broadcastTaskChatCleared?.(workspaceScope.workspaceId, body.taskId);
			}
			const requestedClineTaskMode = body.mode ?? "act";
			const scopedRuntimeConfig = await deps.loadScopedRuntimeConfig(workspaceScope);
			const terminalManager = await deps.getScopedTerminalManager(workspaceScope);

			// Per-task config source-of-truth precedence:
			//
			// agentId resolution (which agent runtime to use):
			//   1. previousTerminalAgentId — persisted in the terminal session summary from
			//      the last run; ensures trash-restore resumes with the same agent runtime.
			//   2. body.agentId — the card's current per-task agent override.
			//   3. scopedRuntimeConfig.selectedAgentId — the workspace-level default.
			//
			// clineSettings (which LLM model and reasoning profile the Cline agent uses):
			//   Always taken from the card's current override object. There is no
			//   session-level persistence for these;
			//   if the user changes the model on the card, the next session launch
			//   (including trash-restore) uses the updated values.
			const previousTerminalAgentId =
				body.resumeFromTrash || body.restoreDetachedSession
					? (terminalManager.getSummary(body.taskId)?.agentId ?? null)
					: null;
			const effectiveAgentId = previousTerminalAgentId ?? body.agentId ?? scopedRuntimeConfig.selectedAgentId;
			// AA-UNSUPPORTED: the effective agent and the settings this launch asks
			// for are checked here — before the base ref is refreshed, before a
			// worktree exists, before the card moves to In Progress, before a
			// model-capacity claim and before any process spawn. The web UI already
			// refuses to compose such a request, but it is not the authority: an API
			// caller (or a card saved before the rule existed) must be refused here or
			// it leaves a prepared worktree whose launch can never run. The request is
			// refused rather than downgraded: running Act mode instead of a plan would
			// let an agent edit files the user only wanted planned.
			const launchRequirements = checkTaskLaunchRequirements(effectiveAgentId, {
				startInPlanMode: body.startInPlanMode === true,
				imagesRequested: (body.images?.length ?? 0) > 0,
				// The global autonomous toggle is deliberately not a refusal here. For
				// an agent that runs tools without asking, "bypass approvals" has
				// nothing to turn off, so the setting is not applicable rather than
				// unsupported — and a workspace-wide setting must never strand a task
				// the user already committed to starting.
				autonomousModeRequested: false,
			});
			if (!launchRequirements.ok) {
				logTaskLaunchFailure({
					taskId: body.taskId,
					agentId: effectiveAgentId,
					stage: "settings-validation",
					error: launchRequirements.error ?? "Unsupported launch settings.",
					workspaceId: workspaceScope.workspaceId,
				});
				return {
					ok: false,
					summary: null,
					error: launchRequirements.error ?? "This task requests a setting the selected agent does not support.",
					initialStart,
				};
			}
			let taskCwd: string;
			// AA-UNSUPPORTED: an explicit recovery request is assessed here — before the
			// start-owned preparation below — because that preparation creates a worktree
			// and persists a new baseline. A recovery whose worktree has vanished (or whose
			// saved work was already delivered) is refused by its own guards, and running
			// the assessment only after preparation would have created the fresh worktree
			// the recovery is meant to reuse. It also runs before the Cline branch, which
			// bypasses the service's live-session short-circuit and therefore needs the
			// same baseline/worktree/conversation evidence as a terminal relaunch, not just
			// the presence check below. Rejected recoveries say which guard failed.
			if (body.recoverUnstartedSession === true) {
				const assessed =
					recoveryAssessment ??
					(await assessUnstartedTaskRecoveryForScope(
						workspaceScope,
						body.taskId,
						await loadBoardCardById(workspaceScope, body.taskId),
						effectiveAgentId,
					));
				if (!assessed.recoverable) {
					const recoveryError = assessed.reason ?? "This task cannot be recovered in place.";
					logTaskLaunchFailure({
						taskId: body.taskId,
						agentId: effectiveAgentId,
						stage: "recovery-precheck",
						error: recoveryError,
						workspaceId: workspaceScope.workspaceId,
					});
					return { ok: false, summary: null, error: recoveryError, initialStart };
				}
			}
			if (isHomeAgentSessionId(body.taskId)) {
				taskCwd = workspaceScope.workspacePath;
			} else {
				// UPD-0: the start owns initial worktree preparation. An
				// existing worktree is authoritative (never refreshed); a
				// missing worktree goes through the start-owned preparation,
				// which refreshes the origin-backed base ref for fresh tasks
				// with the persisted update option enabled and fixes the
				// baseline before the agent starts.
				const worktreeExists = await taskWorktreeExists(workspaceScope.workspacePath, body.taskId);
				if (worktreeExists) {
					taskCwd = await resolveExistingTaskCwdOrEnsure({
						cwd: workspaceScope.workspacePath,
						taskId: body.taskId,
						baseRef: body.baseRef,
					});
				} else {
					if (body.restoreDetachedSession) {
						throw new Error("The task worktree disappeared during restoration; a new one will not be created.");
					}
					// UPD-0: prior-session detection is a preparation concern — an
					// existing session makes the baseline fixed even without a
					// persisted evidence record. A trash resume is a resume, never
					// a fresh start: it must not refresh the base even when no
					// durable evidence remains (fast-forwarding a local branch
					// during a trash restore is surprising).
					const prepTerminalManager = await deps.getScopedTerminalManager(workspaceScope);
					const prepClineTaskSessionService = await deps.getScopedClineTaskSessionService(workspaceScope);
					const hasPriorSession =
						prepTerminalManager.getSummary(body.taskId) !== null ||
						prepClineTaskSessionService.getSummary(body.taskId) !== null ||
						body.resumeFromTrash === true;
					// UPD-0: the persisted board card policy is authoritative
					// (missing values normalize to true; explicit false honored).
					const board = await loadWorkspaceBoardById(workspaceScope.workspaceId).catch(() => null);
					const card = board?.columns.flatMap((column) => column.cards).find((entry) => entry.id === body.taskId);
					const updateBaseRefBeforeStart =
						card !== undefined
							? card.updateBaseRefBeforeStart !== false
							: body.updateBaseRefBeforeStart !== false;
					const prepared = await prepareInitialTaskWorktree({
						cwd: workspaceScope.workspacePath,
						taskId: body.taskId,
						baseRef: body.baseRef,
						updateBaseRefBeforeStart,
						hasPriorSession,
					});
					if (!prepared.ok || prepared.path === null) {
						initialStart = prepared.initialStart;
						// AA-UNSUPPORTED: a blocked preparation is a launch failure with a
						// structured remedy, and nothing above this call logged it.
						logTaskLaunchFailure({
							taskId: body.taskId,
							agentId: effectiveAgentId,
							stage: "worktree-preparation",
							error: prepared.error ?? "Initial start preparation failed.",
							workspaceId: workspaceScope.workspaceId,
						});
						return {
							ok: false,
							summary: null,
							error: prepared.error ?? "Initial start preparation failed.",
							initialStart: prepared.initialStart,
						};
					}
					taskCwd = prepared.path;
					initialStart = prepared.initialStart;
				}
			}
			// WORKTREE-PACKAGES: hand the agent a runnable worktree. The cache is
			// consulted for the worktree's exact manifests/lockfiles and, only when
			// a dependency tree is genuinely missing, restored or installed here so
			// the agent can run the project's scripts immediately. Every failure mode
			// falls through to launching the session anyway, matching the behavior
			// before this layer existed.
			await prepareTaskWorktreeDependencies({
				workspacePath: workspaceScope.workspacePath,
				taskId: body.taskId,
				taskCwd,
			});
			const shouldCaptureTurnCheckpoint =
				!body.resumeFromTrash && !body.restoreDetachedSession && !isHomeAgentSessionId(body.taskId);
			let useClinePath = effectiveAgentId === "cline";
			const shouldProbePersistedClineSession =
				body.resumeFromTrash && !useClinePath && previousTerminalAgentId === null;
			if (shouldProbePersistedClineSession) {
				// If the terminal summary already has a concrete non-Cline agentId,
				// skip Cline persisted-session probing. That probe can cold-start the
				// Cline session host and adds multi-second latency to Codex restores.
				const clineSessionService = await deps.getScopedClineTaskSessionService(workspaceScope);
				const persistedSession = await clineSessionService
					.rebindPersistedTaskSession(body.taskId)
					.catch(() => null);
				if (persistedSession) {
					useClinePath = true;
				}
			}

			if (useClinePath) {
				const hasTaskLevelClineSettingsOverride = body.clineSettings !== undefined;
				const clineLaunchConfig = await clineProviderService.resolveLaunchConfig({
					providerIdOverride: body.clineSettings?.providerId ?? undefined,
					modelIdOverride: body.clineSettings?.modelId ?? undefined,
					...(hasTaskLevelClineSettingsOverride
						? {
								reasoningEffortOverride: body.clineSettings?.reasoningEffort ?? null,
							}
						: {}),
				});
				const clineTaskSessionService = await deps.getScopedClineTaskSessionService(workspaceScope);
				// Recovery bypasses the service's live-entry short-circuit, so re-check
				// session presence at launch: a live or durable session that appeared
				// while the recovery pre-checks ran is never replaced. An unreadable
				// session host fails closed.
				if (body.recoverUnstartedSession === true) {
					const hasRecoverableSession = await clineTaskSessionService
						.hasRecoverableTaskSession(body.taskId)
						.catch(() => true);
					if (hasRecoverableSession) {
						return {
							ok: false,
							summary: null,
							error: "A Cline session now exists for this task, so recovery was canceled.",
							initialStart,
						};
					}
				}
				const resolvedClineTitle = resolveTaskTitle(body.taskTitle?.trim(), body.prompt);
				assertLaunchCurrent();
				const summary = await clineTaskSessionService.startTaskSession({
					taskId: body.taskId,
					cwd: taskCwd,
					prompt: body.prompt,
					taskTitle: resolvedClineTitle.length > 0 ? resolvedClineTitle : undefined,
					images: body.images,
					resumeFromTrash: body.resumeFromTrash,
					resumeFromPersistence: body.recoverUnstartedSession === true,
					providerId: clineLaunchConfig.providerId,
					modelId: clineLaunchConfig.modelId,
					mode: requestedClineTaskMode,
					startInPlanMode: body.startInPlanMode,
					apiKey: clineLaunchConfig.apiKey,
					baseUrl: clineLaunchConfig.baseUrl,
					reasoningEffort: clineLaunchConfig.reasoningEffort,
					contextWindowTokens: clineLaunchConfig.contextWindowTokens,
					contextWindowSource: clineLaunchConfig.contextWindowSource,
					compaction: buildClineCompactionConfig({ launchConfig: clineLaunchConfig }),
					compactionSafetyMarginTokens: clineLaunchConfig.compactionSettings?.safetyMarginTokens,
				});

				let nextSummary = summary;
				if (shouldCaptureTurnCheckpoint) {
					try {
						const nextTurn = (summary.latestTurnCheckpoint?.turn ?? 0) + 1;
						const checkpoint = await captureTaskTurnCheckpoint({
							cwd: taskCwd,
							taskId: body.taskId,
							turn: nextTurn,
						});
						nextSummary = clineTaskSessionService.applyTurnCheckpoint(body.taskId, checkpoint) ?? summary;
					} catch {
						// Best effort checkpointing only.
					}
				}

				return {
					ok: true,
					summary: nextSummary,
					initialStart,
				};
			}

			const resolvedConfig =
				effectiveAgentId !== scopedRuntimeConfig.selectedAgentId
					? { ...scopedRuntimeConfig, selectedAgentId: effectiveAgentId }
					: scopedRuntimeConfig;
			const resolved = resolveAgentCommand(resolvedConfig);
			if (!resolved) {
				// A selected CLI that is not installed is named with its own install
				// guidance, so the fix is in the error rather than a settings tour.
				const missingAgentError =
					describeUnrunnableAgent(resolvedConfig) ??
					"No runnable agent command is configured. Open Settings, install a supported CLI, and select it.";
				logTaskLaunchFailure({
					taskId: body.taskId,
					agentId: effectiveAgentId,
					stage: "settings-validation",
					error: missingAgentError,
					workspaceId: workspaceScope.workspaceId,
				});
				return {
					ok: false,
					summary: null,
					error: missingAgentError,
					initialStart,
				};
			}
			assertLaunchCurrent();
			const launchTerminal = async () =>
				await terminalManager.startTaskSession({
					taskId: body.taskId,
					agentId: resolved.agentId,
					binary: resolved.binary,
					args: resolved.args,
					autonomousModeEnabled: scopedRuntimeConfig.agentAutonomousModeEnabled,
					cwd: taskCwd,
					prompt: body.prompt,
					images: body.images,
					startInPlanMode: body.startInPlanMode,
					resumeFromTrash: body.resumeFromTrash,
					restoreDetachedSession: body.restoreDetachedSession,
					...(restorePaused ? { restorePaused } : {}),
					cols: body.cols,
					rows: body.rows,
					workspaceId: workspaceScope.workspaceId,
				});
			/**
			 * Captures the requested turn checkpoint after a launch and returns the
			 * summary it saved. A queued start runs this from the background spawn, so
			 * the checkpoint still describes the worktree as its agent sees it.
			 */
			const captureTurnCheckpoint = async (summary: RuntimeTaskSessionSummary) => {
				if (!shouldCaptureTurnCheckpoint) {
					return summary;
				}
				try {
					const nextTurn = (summary.latestTurnCheckpoint?.turn ?? 0) + 1;
					const checkpoint = await captureTaskTurnCheckpoint({
						cwd: taskCwd,
						taskId: body.taskId,
						turn: nextTurn,
					});
					return terminalManager.applyTurnCheckpoint(body.taskId, checkpoint) ?? summary;
				} catch {
					// Best effort checkpointing only.
					return summary;
				}
			};
			// Pi coding turns share the same model-capacity pool as Cline. The start
			// request itself never waits for admission: a queued Pi start returns the
			// manager's waiting record now and its CLI spawns in the background once
			// the model frees a slot. Task dispatch awaits this call while it holds the
			// per-workspace dispatch lock (documented as brief), and must not hold it
			// across another task's whole first turn.
			// Restoring an existing conversation never consumes a new admission; the
			// follow-up input that turn eventually receives is gated by
			// `sendTaskSessionInput` instead.
			if (
				resolved.agentId === "pi" &&
				!body.restoreDetachedSession &&
				body.prompt.trim().length > 0 &&
				!terminalManager.hasActiveProcess(body.taskId)
			) {
				const admission = await piCapacityGate.request({
					kind: "start",
					workspaceId: workspaceScope.workspaceId,
					taskId: body.taskId,
					workspacePath: taskCwd,
					manager: terminalManager,
					target: await resolvePiTurnTarget(resolved.args),
					// A queued start spawns later from inside the gate, and captures
					// its turn checkpoint when the CLI actually starts.
					run: async () => await captureTurnCheckpoint(await launchTerminal()),
					isCurrent: isLaunchCurrent,
				});
				// A launched admission returns the checkpointed launch summary; a
				// queued one returns the waiting record that describes the card
				// until its CLI spawns.
				return {
					ok: true,
					summary: admission.summary,
					initialStart,
				};
			}
			return {
				ok: true,
				summary: await captureTurnCheckpoint(await launchTerminal()),
				initialStart,
			};
		} catch (error) {
			const message = error instanceof Error ? error.message : String(error);
			return {
				ok: false,
				summary: null,
				error: message,
				initialStart,
			};
		}
	};

	/** The launch entry point: the tRPC handler and the B-9 dispatch queue both use it. */
	const startTaskSession: RuntimeTrpcContext["runtimeApi"]["startTaskSession"] = (workspaceScope, input) =>
		startTaskSessionWithAssessment(workspaceScope, input);

	// UPD-0: pollable initial-start preparation status. A live in-process
	// preparation reports its current stage; completed preparations report
	// their durable outcome from the persisted baseline record.
	const getTaskInitialStartStatus: RuntimeTrpcContext["runtimeApi"]["getTaskInitialStartStatus"] = async (
		workspaceScope,
		input,
	) => {
		const body = runtimeTaskInitialStartStatusRequestSchema.parse(input);
		const worktreeExists = await taskWorktreeExists(workspaceScope.workspacePath, body.taskId);
		return await readTaskInitialStartStatus({
			taskId: body.taskId,
			worktreeExists,
		});
	};

	/**
	 * AA-UNSUPPORTED: the answer behind "this card has a worktree but no agent".
	 * The web UI cannot derive it (the baseline record, the worktree's HEAD, any
	 * delivery receipt and the agent's own session file are all server-side), and
	 * the answer has to come with a reason: a card that cannot be recovered in
	 * place still needs to tell the user why and what to do instead.
	 */
	const getTaskLaunchRecoveryStatus: RuntimeTrpcContext["runtimeApi"]["getTaskLaunchRecoveryStatus"] = async (
		workspaceScope,
		input,
	) => {
		const body = runtimeTaskLaunchRecoveryRequestSchema.parse(input);
		try {
			const card = await loadBoardCardById(workspaceScope, body.taskId);
			const scopedRuntimeConfig = await deps.loadScopedRuntimeConfig(workspaceScope);
			const agentId = card?.agentId ?? scopedRuntimeConfig.selectedAgentId;
			const assessment = await assessUnstartedTaskRecoveryForScope(workspaceScope, body.taskId, card, agentId);
			const lookupSession = await createTaskSessionLookup(workspaceScope);
			const session = lookupSession(body.taskId);
			// The failed launch (if any) left its own explanation on the record; a
			// never-launched task has none, which is itself the "nothing started" signal.
			const launchFailure = session.summary?.state === "failed" ? (session.summary.warningMessage ?? null) : null;
			return {
				ok: true,
				taskId: body.taskId,
				recoverable: assessment.recoverable,
				neverLaunched: assessment.neverLaunched,
				agentId: assessment.agentId,
				prompt: assessment.prompt,
				reason: assessment.reason,
				settingsError: assessment.settingsError,
				launchFailure,
			};
		} catch (error) {
			return {
				ok: false,
				taskId: body.taskId,
				recoverable: false,
				neverLaunched: false,
				agentId: null,
				prompt: "",
				reason: null,
				settingsError: null,
				launchFailure: null,
				error: error instanceof Error ? error.message : String(error),
			};
		}
	};

	// AA-ACTIVITY: one bounded page of a task's structured transcript. The agent is
	// taken from the card or its own session record and never from the workspace's
	// currently selected agent, so a card keeps showing the conversation it
	// actually ran and switching the agent picker cannot pull another agent's
	// history into the detail view.
	const getTaskTranscript: RuntimeTrpcContext["runtimeApi"]["getTaskTranscript"] = async (workspaceScope, input) => {
		const body = runtimeTaskTranscriptRequestSchema.parse(input);
		const taskId = body.taskId;
		try {
			const terminalManager = await deps.getScopedTerminalManager(workspaceScope).catch(() => null);
			const summary = terminalManager?.getSummary(taskId) ?? null;
			const card = await loadBoardCardById(workspaceScope, taskId);
			const agentId = summary?.agentId ?? card?.agentId ?? null;
			const page = await readTaskTranscriptPage({
				workspaceId: workspaceScope.workspaceId,
				taskId,
				agentId,
				externalSessionId: summary?.externalSessionId ?? null,
				workspacePath: summary?.workspacePath ?? workspaceScope.workspacePath,
				before: body.before ?? null,
				after: body.after ?? null,
				limit: body.limit,
			});
			return {
				ok: true,
				taskId,
				...page,
				// The card's own session record owns turn status: the history says what
				// happened, the record says whether the agent is mid-turn right now.
				turn: summary
					? {
							state: summary.state,
							activityText: summary.latestHookActivity?.activityText ?? null,
						}
					: null,
			};
		} catch (error) {
			return {
				ok: false,
				taskId,
				agentId: null,
				sessionId: null,
				entries: [],
				prevCursor: null,
				nextCursor: null,
				hasOlder: false,
				hasNewer: false,
				cursorUnresolved: false,
				turn: null,
				unsupported: null,
				message: null,
				error: error instanceof Error ? error.message : String(error),
			};
		}
	};

	const buildTaskDispatchDeps = (workspaceScope: RuntimeTrpcWorkspaceScope): TaskDispatchDeps => {
		// MERGE-1: per-pass cache of the workspace's completed merge-completion
		// bindings — readiness loads every prerequisite in one parallel batch,
		// so the store is read at most once per queue pass.
		let mergeCompletionCache: Promise<Map<string, GitHubPrMergeCompletion>> | null = null;
		return {
			workspaceId: workspaceScope.workspaceId,
			workspacePath: workspaceScope.workspacePath,
			loadConfig: () => deps.loadScopedRuntimeConfig(workspaceScope),
			loadBoard: () => loadWorkspaceBoardById(workspaceScope.workspaceId),
			persistBoard: async (mutate) => {
				await mutateWorkspaceState<void>(workspaceScope.workspacePath, (state) => ({
					board: mutate(state.board),
					value: undefined,
				}));
			},
			listSessions: async () => {
				const terminalManager = await deps.getScopedTerminalManager(workspaceScope);
				const clineTaskSessionService = await deps.getScopedClineTaskSessionService(workspaceScope);
				// B-11.2: review/repair sessions hold model worker slots too; a missing
				// binding (partial test harness) simply means no review sessions.
				const reviewSessionService = await deps.getScopedReviewSessionService?.(workspaceScope);
				return collectTaskDispatchSessions({
					terminal: terminalManager,
					clineSummaries: clineTaskSessionService.listSummaries(),
					reviewSummaries: reviewSessionService?.listSessionSummaries() ?? [],
					// AA-P2: a Pi start queued for a model slot has no process yet, but
					// the card still owns the worker slot the pass gave it. The queue
					// answers for its own waits, so nothing stale can hold a slot.
					capacityWait: (taskId) => piCapacityGate.hasPending(workspaceScope.workspaceId, taskId),
				});
			},
			readReceipt: (taskId) => readTaskDeliveryReceipt(taskId),
			// MERGE-1: completed merge bindings are an alternative to delivery
			// receipts for successor readiness.
			readMergeCompletion: async (taskId) => {
				if (!deps.getCompletedMergeCompletions) {
					return null;
				}
				if (mergeCompletionCache === null) {
					mergeCompletionCache = deps
						.getCompletedMergeCompletions(workspaceScope)
						.catch(() => new Map<string, GitHubPrMergeCompletion>());
				}
				return (await mergeCompletionCache).get(taskId) ?? null;
			},
			startSession: async ({
				taskId,
				baseRef,
				prompt,
				taskTitle,
				agentId,
				startInPlanMode,
				images,
				clineSettings,
			}) => {
				// AA-UNSUPPORTED: the queued start carries the same card settings the
				// dispatch guard checked, so the queue launches what it vetted. `mode` is
				// deliberately left out to match the browser's Start: the plan request is
				// expressed by `startInPlanMode`, and the hardcoded "act" here was what
				// turned a dispatched plan-mode card into an Act session.
				const request: RuntimeTaskSessionStartRequest = {
					taskId,
					baseRef,
					prompt,
					taskTitle,
					agentId,
					startInPlanMode,
					images,
					clineSettings,
				};
				const response = await startTaskSession(workspaceScope, request);
				return response.ok && response.summary
					? { ok: true, summary: response.summary }
					: { ok: false, error: response.error ?? "Task session start failed." };
			},
			onStateUpdated: () => {
				deps.broadcastRuntimeWorkspaceStateUpdated?.(workspaceScope.workspaceId, workspaceScope.workspacePath);
			},
		};
	};
	const runTaskDispatchAfterStateChange = (workspaceScope: RuntimeTrpcWorkspaceScope): void => {
		void runTaskDispatchPass(buildTaskDispatchDeps(workspaceScope)).catch((error) => {
			// A missed pass is never fatal: the next state change (delivery,
			// session stop, board save, or explicit trigger) will retry it.
			deps.warnTaskDispatchError?.(error);
		});
	};

	// B-10: shared raw-data snapshot for task diagnostics. The single-task
	// core gather includes git and tree-hash work (preservation info, review
	// tree binding); the batched phases endpoint uses the durable records only
	// (gatherTaskPhaseInputs). The context snapshot (full transcript) is only
	// fetched for the single-task diagnostics and export paths.
	type TaskContextSnapshot = Awaited<ReturnType<ClineTaskSessionService["getTaskContextSnapshot"]>>;

	/** The task's session as the runtime sees it right now (Cline or terminal agent). */
	interface TaskSessionState {
		writerActivity: RuntimeTaskWriterActivity;
		summary: RuntimeTaskSessionSummary | null;
		/** A session is live in this runtime (running or awaiting review input) and can be cancelled. */
		active: boolean;
		source: "cline" | "terminal" | null;
	}

	/**
	 * Resolve task sessions from both session sources. Terminal summaries can
	 * be hydrated from disk after a restart with no process behind them, so a
	 * terminal session only counts as active while its process is alive (the
	 * same liveness rule the dispatch queue uses).
	 */
	const createTaskSessionLookup = async (
		workspaceScope: RuntimeTrpcWorkspaceScope,
	): Promise<(taskId: string) => TaskSessionState> => {
		const [clineTaskSessionService, terminalManager] = await Promise.all([
			deps.getScopedClineTaskSessionService(workspaceScope).catch(() => null),
			deps.getScopedTerminalManager(workspaceScope).catch(() => null),
		]);
		return (taskId) => {
			const clineSummary = (clineTaskSessionService?.getSummary(taskId) ?? null) as RuntimeTaskSessionSummary | null;
			const terminalSummary = terminalManager?.getSummary(taskId) ?? null;
			const writerActivity =
				clineTaskSessionService && terminalManager
					? getTaskWriterActivity(taskId, { clineTaskSessionService, terminalManager })
					: {
							clineSummary,
							terminalSummary,
							terminalHasActiveProcess: terminalManager?.hasActiveProcess(taskId) ?? null,
							writerActive: null,
						};
			if (clineSummary) {
				return {
					summary: clineSummary,
					active: isLiveTaskSessionState(clineSummary.state),
					source: "cline",
					writerActivity,
				};
			}
			if (terminalSummary) {
				const hasActiveProcess = terminalManager?.hasActiveProcess(taskId) === true;
				return {
					summary: reconcileOrphanedSessionSummary(terminalSummary, hasActiveProcess),
					active: isLiveTaskSessionState(terminalSummary.state) && hasActiveProcess,
					source: "terminal",
					writerActivity,
				};
			}
			return { summary: null, active: false, source: null, writerActivity };
		};
	};

	interface TaskDiagnosticsCore {
		prCommentHandling: RuntimeTaskPrTrackingStateResponse | null;
		task: { id: string; title: string; columnId: string; updatedAt: number } | null;
		/** The card's prompt — the authoritative description a review retry needs. */
		taskPrompt: string | null;
		baseRef: string | null;
		delivery: RuntimeTaskDeliveryInfoResponse;
		review: RuntimeTaskReviewInfoResponse;
		dispatchRecord: RuntimeTaskDispatchRecord | null;
		/** BE-02: the durable automatic session-recovery outcome, when one exists. */
		sessionRecovery: RuntimeTaskSessionRecoveryRecord | null;
		preservation: RuntimeTaskPreservationInfoResponse | null;
		session: TaskSessionState;
	}

	const gatherTaskDiagnosticsCore = async (
		workspaceScope: RuntimeTrpcWorkspaceScope,
		taskId: string,
	): Promise<TaskDiagnosticsCore> => {
		const board = await loadWorkspaceBoardById(workspaceScope.workspaceId).catch(() => null);
		const columnWithTask = board?.columns.find((column) => column.cards.some((card) => card.id === taskId));
		const card = columnWithTask?.cards.find((c) => c.id === taskId) ?? null;
		// Reuse the exact procedure behavior (including the cross-workspace
		// receipt filter) rather than duplicating it here.
		const [delivery, review, dispatchRecord, sessionRecovery, preservation, lookupSession, prCommentHandling] =
			await Promise.all([
				runtimeApi.getTaskDeliveryInfo(workspaceScope, { taskId }),
				runtimeApi.getTaskReviewInfo(workspaceScope, { taskId }),
				readTaskDispatchRecord(taskId).catch(() => null),
				readTaskSessionRecoveryRecord(taskId).catch(() => null),
				getTaskPreservationInfo({ repoPath: workspaceScope.workspacePath, taskId }).catch(() => null),
				createTaskSessionLookup(workspaceScope),
				deps
					.getPrCommentAutomationService?.()
					?.getTaskPrTrackingState(workspaceScope, taskId)
					.catch(() => null) ?? null,
			]);

		return {
			task:
				card && columnWithTask
					? {
							id: card.id,
							title: card.title,
							columnId: columnWithTask.id,
							updatedAt: card.updatedAt,
						}
					: null,
			taskPrompt: card?.prompt ?? null,
			baseRef: card?.baseRef ?? delivery.receipt?.baseRef ?? null,
			delivery,
			review,
			dispatchRecord,
			sessionRecovery,
			preservation,
			session: lookupSession(taskId),
			prCommentHandling,
		};
	};

	const gatherTaskDiagnosticsSnapshot = async (
		workspaceScope: RuntimeTrpcWorkspaceScope,
		taskId: string,
	): Promise<TaskDiagnosticsCore & { contextSnapshot: TaskContextSnapshot }> => {
		const core = await gatherTaskDiagnosticsCore(workspaceScope, taskId);
		// Only native Cline sessions have a transcript Kanban can measure.
		const contextSnapshot =
			core.session.source === "cline"
				? await deps
						.getScopedClineTaskSessionService(workspaceScope)
						.then((service) => service.getTaskContextSnapshot(taskId))
						.catch(() => null)
				: null;
		return { ...core, contextSnapshot };
	};

	/** Map lifecycle records onto the pure phase computation's input. */
	const toTaskPhaseInput = (records: {
		sessionActive: boolean;
		sessionRunning: boolean;
		receipt: RuntimeGitDeliveryReceipt | null;
		reviewStatus: RuntimeTaskReviewInfoResponse["status"];
		reviewError: string | null;
		dispatchRecord: RuntimeTaskDispatchRecord | null;
		preservationRecord: RuntimeTaskPreservationRecord | null;
		worktreeExists: boolean;
	}): TaskPhaseInput => ({
		sessionActive: records.sessionActive,
		sessionRunning: records.sessionRunning,
		deliveryStatus: records.receipt?.status ?? null,
		deliveryStage: records.receipt?.stage ?? null,
		deliveryEvidence: records.receipt?.evidence ?? [],
		reviewStatus: records.reviewStatus,
		reviewError: records.reviewError,
		dispatchStatus: records.dispatchRecord?.status ?? null,
		dispatchError: records.dispatchRecord?.error ?? null,
		preservationStatus: records.preservationRecord?.status ?? "none",
		preservationBlockedReasons: records.preservationRecord?.blockedReasons ?? [],
		worktreeExists: records.worktreeExists,
	});

	/** Map the single-task snapshot onto the pure phase computation's input. */
	const buildTaskPhaseInput = (core: TaskDiagnosticsCore): TaskPhaseInput =>
		toTaskPhaseInput({
			sessionActive: core.session.active,
			sessionRunning: core.session.active && core.session.summary?.state === "running",
			receipt: core.delivery.receipt,
			reviewStatus: core.review.status,
			reviewError: core.review.error,
			dispatchRecord: core.dispatchRecord,
			preservationRecord: core.preservation?.preservation ?? null,
			worktreeExists: core.preservation?.worktreeExists ?? false,
		});

	/**
	 * B-10.1: phase inputs for many tasks from the durable records alone — no
	 * board load, no git commands, no candidate-tree hashing — so the board
	 * chips can refresh often. Sessions are resolved once for the batch.
	 */
	const gatherTaskPhaseInputs = async (
		workspaceScope: RuntimeTrpcWorkspaceScope,
		taskIds: string[],
	): Promise<Map<string, TaskPhaseInput | null>> => {
		const lookupSession = await createTaskSessionLookup(workspaceScope);
		const entries = await Promise.all(
			taskIds.map(async (taskId): Promise<[string, TaskPhaseInput | null]> => {
				try {
					const [receipt, outcome, dispatchRecord, preservationRecord, worktreeExists] = await Promise.all([
						readTaskDeliveryReceipt(taskId).catch(() => null),
						readReviewOutcome(taskId).catch(() => null),
						readTaskDispatchRecord(taskId).catch(() => null),
						readTaskPreservationRecord(taskId).catch(() => null),
						taskWorktreeExists(workspaceScope.workspacePath, taskId),
					]);
					const session = lookupSession(taskId);
					return [
						taskId,
						toTaskPhaseInput({
							sessionActive: session.active,
							sessionRunning: session.active && session.summary?.state === "running",
							// Same cross-workspace filter as getTaskDeliveryInfo.
							receipt: receipt && receipt.workspaceId === workspaceScope.workspaceId ? receipt : null,
							reviewStatus: outcome?.status ?? null,
							reviewError: outcome?.error ?? null,
							dispatchRecord,
							preservationRecord,
							worktreeExists,
						}),
					];
				} catch {
					return [taskId, null];
				}
			}),
		);
		return new Map(entries);
	};

	const buildEmptyContextUsage = (error: string | null) => ({
		ok: error === null,
		source: "unavailable" as const,
		messageCount: null,
		estimatedMessageTokens: null,
		effectiveCapacityTokens: null,
		triggerTokens: null,
		utilizationRatio: null,
		lastCompaction: null,
		historyOmitted: false,
		omittedHistoryNotice: null,
		error,
	});

	/**
	 * B-10.4: assemble the context-usage payload from the transcript snapshot
	 * and the resolved capacity. Trigger level is the compaction trigger
	 * (window - output reserve), matching what the session will actually do.
	 */
	const buildDiagnosticsContextUsage = async (
		workspaceScope: RuntimeTrpcWorkspaceScope,
		snapshot: TaskDiagnosticsCore & { contextSnapshot: TaskContextSnapshot },
	) => {
		const scopedRuntimeConfig = await deps.loadScopedRuntimeConfig(workspaceScope);
		const contextBudget = scopedRuntimeConfig.contextBudget ?? null;
		const effectiveContextWindow = await clineProviderService
			.resolveEffectiveContextWindow(contextBudget?.contextWindowOverrideTokens ?? null)
			.catch(() => null);
		const effectiveCapacityTokens = effectiveContextWindow?.limitTokens ?? null;
		const reserveTokens = contextBudget?.outputReserveTokens ?? CLINE_COMPACTION_RESERVE_TOKENS_DEFAULT;
		const triggerTokens =
			effectiveCapacityTokens !== null ? Math.max(0, effectiveCapacityTokens - reserveTokens) : null;
		const { contextSnapshot } = snapshot;
		return buildTaskContextUsage({
			messages: contextSnapshot ? contextSnapshot.messages.map((message) => ({ content: message.content })) : null,
			effectiveCapacityTokens,
			triggerTokens,
			lastCompaction: contextSnapshot?.lastCompaction ?? null,
		});
	};

	const buildEmptyDiagnosticsResponse = (error: string | null): RuntimeTaskDiagnosticsResponse => ({
		ok: error === null,
		task: null,
		phase: "idle",
		lastSuccessfulPhase: null,
		needsAttention: false,
		blockedReason: null,
		branch: null,
		commit: null,
		baseRef: null,
		baseSha: null,
		workspace: { worktreePath: null, exists: false },
		preservedWork: {
			status: "none",
			refName: null,
			patchPath: null,
			archivePath: null,
			latestCommit: null,
			blockedReasons: [],
			preservedAt: null,
		},
		delivery: {
			ok: error === null,
			receipt: null,
			error,
			dependentsUnlock: { allowed: false, reason: error ?? "No delivery receipt." },
		},
		review: {
			ok: error === null,
			status: null,
			handoff: null,
			result: null,
			candidateTreeHash: null,
			resultMatchesTree: null,
			error,
			warnings: [],
			verification: null,
		},
		dispatchRecord: null,
		sessionRecovery: null,
		session: { summary: null, active: false },
		context: buildEmptyContextUsage(error),
		actions: {
			retry_phase: { enabled: false, reason: error ?? "No failed phase to retry." },
			resume_repair: { enabled: false, reason: error ?? "No delivery to resume." },
			cancel: { enabled: false, reason: error ?? "No active session to cancel." },
			recover_workspace: { enabled: false, reason: error ?? "No preserved work for this task." },
		},
		error,
	});

	/** B-10.2: assemble the aggregated diagnostics response from a snapshot. */
	const buildTaskDiagnosticsResponse = async (
		workspaceScope: RuntimeTrpcWorkspaceScope,
		snapshot: TaskDiagnosticsCore & { contextSnapshot: TaskContextSnapshot },
	): Promise<RuntimeTaskDiagnosticsResponse> => {
		const phase = computeTaskPhase(buildTaskPhaseInput(snapshot));
		const receipt = snapshot.delivery.receipt;
		const preservation = snapshot.preservation;
		const preservationRecord = preservation?.preservation ?? null;
		return {
			ok: true,
			task: snapshot.task,
			phase: phase.phase,
			lastSuccessfulPhase: phase.lastSuccessfulPhase,
			needsAttention: phase.needsAttention,
			blockedReason: phase.blockedReason,
			branch: receipt?.destinationBranch ?? null,
			commit: receipt?.taskCommitSha ?? (preservation?.worktreeExists ? preservation.headCommit : null) ?? null,
			baseRef: snapshot.baseRef,
			baseSha: receipt?.baseSha ?? preservationRecord?.startingCommit ?? null,
			workspace: {
				worktreePath: preservation?.worktreePath ?? null,
				exists: preservation?.worktreeExists ?? false,
			},
			preservedWork: {
				status: preservationRecord?.status ?? "none",
				refName: preservationRecord?.refName ?? null,
				patchPath: preservationRecord?.patchPath ?? null,
				archivePath: preservationRecord?.archivePath ?? null,
				latestCommit: preservationRecord?.latestCommit ?? null,
				blockedReasons: preservationRecord?.blockedReasons ?? [],
				preservedAt: preservationRecord?.preservedAt
					? new Date(preservationRecord.preservedAt).toISOString()
					: null,
			},
			delivery: snapshot.delivery,
			review: snapshot.review,
			dispatchRecord: snapshot.dispatchRecord,
			sessionRecovery: snapshot.sessionRecovery ?? null,
			session: {
				summary: snapshot.session.summary,
				active: snapshot.session.active,
				writerActivity: snapshot.session.writerActivity,
			},
			prCommentHandling: snapshot.prCommentHandling,
			context: await buildDiagnosticsContextUsage(workspaceScope, snapshot),
			actions: phase.actions,
			error: null,
		};
	};

	// B-10.3: in-flight dedup for diagnostics actions, keyed by
	// workspace:task:action so a double-click or a UI+CLI race only runs the
	// action once. The map holds the promise (never a flag) so concurrent
	// callers join the same run and all see its outcome.
	const taskDiagnosticsActionInFlight = new Map<string, Promise<RuntimeTaskDiagnosticsActionResponse>>();

	// DIAG-PANEL: in-flight dedup for recorded quality summaries, keyed by
	// workspace:task. Identical requests share one promise; the per-workspace
	// chain serializes analyses so at most one task summary per workspace is
	// built at a time (on-demand, operator-driven — never a board-wide scan).
	const taskQualitySummaryInFlight = new Map<string, Promise<RuntimeTaskQualitySummaryResponse>>();
	const taskQualitySummaryWorkspaceChains = new Map<string, Promise<unknown>>();

	const runtimeApi: RuntimeTrpcContext["runtimeApi"] = {
		loadConfig: async (workspaceScope) => {
			const activeRuntimeConfig = deps.getActiveRuntimeConfig?.();
			if (!workspaceScope && !activeRuntimeConfig) {
				throw new Error("No active runtime config provider is available.");
			}
			let scopedRuntimeConfig: RuntimeConfigState;
			if (workspaceScope) {
				scopedRuntimeConfig = await deps.loadScopedRuntimeConfig(workspaceScope);
			} else if (activeRuntimeConfig) {
				scopedRuntimeConfig = activeRuntimeConfig;
			} else {
				throw new Error("No active runtime config provider is available.");
			}
			const configResponse = await buildConfigResponse(scopedRuntimeConfig);
			return configResponse;
		},
		saveConfig: async (workspaceScope, input) => {
			const parsed = parseRuntimeConfigSaveRequest(input);
			// B-10.6: the reliable-completion convenience switch expands into
			// the underlying policies in the same save; any gate explicitly set
			// in this request wins per-gate. Turning it on without any
			// verification checks configured still derives as "not fully on" —
			// the response's reliableCompletion block shows which gate is
			// missing.
			if (parsed.reliableCompletion !== undefined) {
				const enabled = parsed.reliableCompletion;
				if (parsed.reviewPolicy === undefined) {
					parsed.reviewPolicy = { enabled: enabled ? "required" : "off" };
				}
				if (parsed.verification === undefined) {
					parsed.verification = { enabled: enabled ? "required" : "off" };
				}
				if (parsed.gitDeliveryPolicy === undefined) {
					parsed.gitDeliveryPolicy = { enabled, pushRequired: enabled };
				}
				if (parsed.taskDispatchPolicy === undefined) {
					parsed.taskDispatchPolicy = { enabled };
				}
			}
			const previousRuntimeConfig = deps.getActiveRuntimeConfig?.() ?? null;
			let nextRuntimeConfig: RuntimeConfigState;
			if (workspaceScope) {
				nextRuntimeConfig = await updateRuntimeConfig(workspaceScope.workspacePath, parsed);
			} else {
				const activeRuntimeConfig = deps.getActiveRuntimeConfig?.();
				if (!activeRuntimeConfig) {
					throw new TRPCError({
						code: "BAD_REQUEST",
						message: "No active runtime config is available.",
					});
				}
				nextRuntimeConfig = await updateGlobalRuntimeConfig(activeRuntimeConfig, parsed);
			}
			if (workspaceScope && workspaceScope.workspaceId === deps.getActiveWorkspaceId()) {
				deps.setActiveRuntimeConfig(nextRuntimeConfig);
			}
			if (!workspaceScope) {
				deps.setActiveRuntimeConfig(nextRuntimeConfig);
			}
			await deps.onRuntimeConfigUpdated?.(previousRuntimeConfig, nextRuntimeConfig);
			return buildConfigResponse(nextRuntimeConfig);
		},
		saveClineProviderSettings: async (_workspaceScope, input) => {
			const body = parseClineProviderSettingsSaveRequest(input);
			const response = clineProviderService.saveProviderSettings(body);
			deps.bumpClineSessionContextVersion?.();
			return response;
		},
		addClineProvider: async (_workspaceScope, input) => {
			const body = parseClineAddProviderRequest(input);
			const response = await clineProviderService.addCustomProvider(body);
			deps.bumpClineSessionContextVersion?.();
			return response;
		},
		updateClineProvider: async (_workspaceScope, input) => {
			const body = parseClineUpdateProviderRequest(input);
			const response = await clineProviderService.updateCustomProvider(body);
			deps.bumpClineSessionContextVersion?.();
			return response;
		},
		startTaskSession: async (workspaceScope, input) => {
			if (input.restoreDetachedSession) {
				const restoreKey = `${workspaceScope.workspaceId}:${input.taskId}`;
				const existing = restoringDetachedSessions.get(restoreKey);
				if (existing) return await existing;
				const restore = startTaskSession(workspaceScope, input);
				restoringDetachedSessions.set(restoreKey, restore);
				try {
					return await restore;
				} finally {
					restoringDetachedSessions.delete(restoreKey);
				}
			}
			const launchVersion = taskLaunchVersions.get(input.taskId) ?? 0;
			if (returningTaskIds.has(input.taskId))
				return { ok: false, summary: null, initialStart: null, error: "Task is returning to Backlog." };
			// B-9: a manual start takes the task over from the queue, clearing any
			// failed/blocked/exhausted dispatch state it had accumulated.
			if (!isHomeAgentSessionId(input.taskId)) {
				await releaseTaskFromDispatchQueue(input.taskId).catch(() => null);
			}
			if (launchVersion !== (taskLaunchVersions.get(input.taskId) ?? 0)) {
				return {
					ok: false,
					summary: null,
					initialStart: null,
					error: "Task was returned to Backlog during launch.",
				};
			}
			return await startTaskSession(workspaceScope, input);
		},
		getTaskInitialStartStatus,
		getTaskLaunchRecoveryStatus,
		getTaskTranscript,
		// B-6.2: start a bounded, fresh-context review session for a task. The
		// effective review policy comes from the scoped runtime config; the service
		// resolves the worktree, builds the handoff, runs the session (with the
		// review tool policy), and persists the durable, tree-bound verdict.
		startTaskReview: async (workspaceScope, input) => {
			try {
				const body = parseTaskReviewStartRequest(input);
				const scopedRuntimeConfig = await deps.loadScopedRuntimeConfig(workspaceScope);
				const reviewService = await requireReviewSessionService()(workspaceScope);
				return await reviewService.startTaskReview({
					...body,
					reviewPolicy: scopedRuntimeConfig.reviewPolicy,
					verification: scopedRuntimeConfig.verification,
				});
			} catch (error) {
				const message = error instanceof Error ? error.message : String(error);
				return {
					ok: false,
					status: "failed",
					handoff: null,
					result: null,
					candidateTreeHash: null,
					sessionId: null,
					error: message,
					warnings: [],
					verification: null,
				};
			}
		},
		// B-6.7: read the durable review verdict + the live candidate tree hash.
		getTaskReviewInfo: async (workspaceScope, input) => {
			try {
				const body = parseTaskReviewInfoRequest(input);
				const reviewService = await requireReviewSessionService()(workspaceScope);
				return await reviewService.getReviewInfo(body.taskId);
			} catch (error) {
				const message = error instanceof Error ? error.message : String(error);
				return {
					ok: false,
					status: null,
					handoff: null,
					result: null,
					candidateTreeHash: null,
					resultMatchesTree: null,
					error: message,
					warnings: [],
					verification: null,
				};
			}
		},
		// B-8: deterministic git delivery — the application controls commit,
		// integration, push, remote verification, and the durable receipt,
		// independent of model availability.
		startTaskDelivery: async (workspaceScope, input): Promise<RuntimeTaskDeliveryStartResponse> => {
			try {
				const body = parseTaskDeliveryStartRequest(input);
				const scopedRuntimeConfig = await deps.loadScopedRuntimeConfig(workspaceScope);
				const policy = scopedRuntimeConfig.gitDeliveryPolicy;
				const verificationConfig = scopedRuntimeConfig.verification;
				if (!policy?.enabled) {
					return {
						ok: false,
						receipt: null,
						error: "Git delivery is not enabled; enable gitDeliveryPolicy in the runtime settings first.",
					};
				}
				// PRTRACK-1: the shared lifecycle gate — if another task's PR
				// operation holds a reservation on this task's PR write target,
				// deterministic delivery must not race it (busy result).
				if (deps.checkPrDeliveryReservation) {
					const reservationCheck = await deps.checkPrDeliveryReservation(workspaceScope, body.taskId);
					if (reservationCheck.busy) {
						return {
							ok: false,
							receipt: null,
							error:
								reservationCheck.reason ??
								"The task's PR write target is reserved by another operation; retry after it drains.",
						};
					}
				}
				const baseRef = await findTaskBaseRef(workspaceScope.workspaceId, body.taskId);
				if (!baseRef) {
					return {
						ok: false,
						receipt: null,
						error: "Task has no base ref; its worktree cannot be resolved for delivery.",
					};
				}
				let worktreePath: string;
				try {
					worktreePath = await resolveTaskCwd({
						cwd: workspaceScope.workspacePath,
						taskId: body.taskId,
						baseRef,
						ensure: false,
					});
				} catch {
					return {
						ok: false,
						receipt: null,
						error: `Task worktree for "${body.taskId}" was not found; start the task session before delivery.`,
					};
				}
				return await getGitDeliveryService()
					.startDelivery({
						taskId: body.taskId,
						workspaceId: workspaceScope.workspaceId,
						repoPath: workspaceScope.workspacePath,
						worktreePath,
						baseRef,
						policy,
						// B-6.7/B-7.6: a required review/verification must be ready and
						// bound to the exact candidate tree before delivery commits it.
						gates: {
							reviewRequired: scopedRuntimeConfig.reviewPolicy?.enabled === "required",
							verificationRequired: scopedRuntimeConfig.verification?.enabled === "required",
						},
						commitMessage: body.commitMessage,
						// PRLINK-3: surface the delivery-recorded PR on the card
						// without a reload; only fires when the board changed.
						onPullRequestRecorded: (workspaceId, workspacePath) => {
							void deps.broadcastRuntimeWorkspaceStateUpdated?.(workspaceId, workspacePath);
						},
						// B-11.5: rerun the required checks against the combined tree
						// once parallel work has been integrated (diverged path only).
						runCombinedVerification:
							verificationConfig?.enabled === "required" && verificationConfig.checks.length > 0
								? async ({ taskId, worktreePath, candidateTreeHash }) => {
										const receipt = await createVerificationRunner().run(verificationConfig, {
											taskId,
											worktreePath,
											candidateTreeHash,
										});
										return { passed: receipt.passed, error: receipt.error };
									}
								: undefined,
					})
					.then(async (response) => {
						// B-9.2: a durable delivery receipt is the only thing that unlocks
						// dependent tasks — give the queue a pass as soon as one is written.
						if (response.receipt) {
							runTaskDispatchAfterStateChange(workspaceScope);
						}
						return response;
					});
			} catch (error) {
				const message = error instanceof Error ? error.message : String(error);
				return { ok: false, receipt: null, error: message };
			}
		},
		// B-8.8: read the durable delivery receipt for a task. The receipt is
		// keyed by task id only, so a receipt from another workspace is not
		// surfaced here.
		getTaskDeliveryInfo: async (workspaceScope, input): Promise<RuntimeTaskDeliveryInfoResponse> => {
			try {
				const body = parseTaskDeliveryInfoRequest(input);
				const scopedRuntimeConfig = await deps.loadScopedRuntimeConfig(workspaceScope);
				const info = await getGitDeliveryService().getDeliveryInfo(
					body.taskId,
					scopedRuntimeConfig.gitDeliveryPolicy,
				);
				if (info.receipt && info.receipt.workspaceId !== workspaceScope.workspaceId) {
					return {
						...info,
						receipt: null,
						dependentsUnlock: evaluateDependentsUnlock(scopedRuntimeConfig.gitDeliveryPolicy, null),
					};
				}
				return info;
			} catch (error) {
				const message = error instanceof Error ? error.message : String(error);
				return {
					ok: false,
					receipt: null,
					error: message,
					dependentsUnlock: { allowed: false, reason: `The delivery receipt could not be read: ${message}` },
				};
			}
		},
		// B-10: operational controls & diagnostics.
		getTaskDiagnostics: async (workspaceScope, input): Promise<RuntimeTaskDiagnosticsResponse> => {
			try {
				const body = parseTaskDiagnosticsRequest(input);
				const snapshot = await gatherTaskDiagnosticsSnapshot(workspaceScope, body.taskId);
				return await buildTaskDiagnosticsResponse(workspaceScope, snapshot);
			} catch (error) {
				const message = error instanceof Error ? error.message : String(error);
				return buildEmptyDiagnosticsResponse(message);
			}
		},
		// B-10.1: batched phase summaries for board chips. Tasks without any
		// lifecycle artifact map to `idle` rather than failing the batch.
		getTaskPhases: async (workspaceScope, input): Promise<RuntimeTaskPhasesResponse> => {
			try {
				const body = parseTaskPhasesRequest(input);
				const phases: Record<string, RuntimeTaskPhaseSummary> = {};
				const inputs = await gatherTaskPhaseInputs(workspaceScope, body.taskIds);
				for (const taskId of body.taskIds) {
					const input = inputs.get(taskId);
					if (!input) {
						phases[taskId] = { phase: "idle", needsAttention: false, blockedReason: null };
						continue;
					}
					const phase = computeTaskPhase(input);
					phases[taskId] = {
						phase: phase.phase,
						needsAttention: phase.needsAttention,
						blockedReason: phase.blockedReason,
					};
				}
				return { ok: true, phases, error: null };
			} catch (error) {
				const message = error instanceof Error ? error.message : String(error);
				return { ok: false, phases: {}, error: message };
			}
		},
		// B-9: backend-owned sequential task dispatch ("reliable queue").
		dispatchReadyTasks: async (workspaceScope) => {
			return await runTaskDispatchPass(buildTaskDispatchDeps(workspaceScope));
		},
		// MERGE-1: successor handoff — run the queue pass for the backlog
		// dependents of a merge-completed task. Runs even when the task
		// dispatch policy is disabled; never launches unrelated backlog cards.
		dispatchMergedPrSuccessors: async (workspaceScope, candidateTaskIds) => {
			return await runTaskDispatchPass(buildTaskDispatchDeps(workspaceScope), {
				trigger: "merged_pr",
				candidateTaskIds: candidateTaskIds ?? undefined,
			});
		},
		getDispatchStatus: async (workspaceScope) => {
			return await getTaskDispatchStatus(buildTaskDispatchDeps(workspaceScope));
		},
		reconcileTaskDispatch: async (workspaceScope) => {
			return await reconcileTaskDispatch(buildTaskDispatchDeps(workspaceScope));
		},
		// B-10.3: run an operator action with in-flight dedup. The action is
		// re-checked against the current snapshot at run time (availability may
		// have changed since the UI rendered the button), then delegated to the
		// native handler for that phase.
		runTaskDiagnosticsAction: async (workspaceScope, input): Promise<RuntimeTaskDiagnosticsActionResponse> => {
			const body = parseTaskDiagnosticsActionRequest(input);
			const dedupKey = `${workspaceScope.workspaceId}:${body.taskId}:${body.action}`;
			const inFlight = taskDiagnosticsActionInFlight.get(dedupKey);
			if (inFlight) {
				const prior = await inFlight;
				return { ...prior, deduplicated: true };
			}
			const run: Promise<RuntimeTaskDiagnosticsActionResponse> = (async () => {
				try {
					const core = await gatherTaskDiagnosticsCore(workspaceScope, body.taskId);
					const availability = computeTaskPhase(buildTaskPhaseInput(core)).actions[body.action];
					if (!availability.enabled) {
						return {
							ok: false,
							action: body.action,
							deduplicated: false,
							result: null,
							error: availability.reason ?? "This action is not available for the task's current state.",
						};
					}
					switch (body.action) {
						case "retry_phase":
						case "resume_repair": {
							// A failed/paused receipt drives the resume from the last
							// successful stage; otherwise the retry is for a broken
							// review, which retries the review pass.
							if (isDeliveryResumable(core.delivery.receipt?.status ?? null)) {
								const response = await runtimeApi.startTaskDelivery(workspaceScope, {
									taskId: body.taskId,
								});
								return {
									ok: response.ok,
									action: body.action,
									deduplicated: false,
									result: { kind: "delivery" as const, response },
									error: response.ok ? null : (response.error ?? "Delivery retry failed."),
								};
							}
							if (core.taskPrompt) {
								const response = await runtimeApi.startTaskReview(workspaceScope, {
									taskId: body.taskId,
									description: core.taskPrompt,
								});
								return {
									ok: response.ok,
									action: body.action,
									deduplicated: false,
									result: { kind: "review" as const, response },
									error: response.ok ? null : (response.error ?? "Review retry failed."),
								};
							}
							return {
								ok: false,
								action: body.action,
								deduplicated: false,
								result: null,
								error: "No delivery receipt or task prompt to retry; start the task session first.",
							};
						}
						case "cancel": {
							const response = await runtimeApi.stopTaskSession(workspaceScope, { taskId: body.taskId });
							return {
								ok: response.ok,
								action: body.action,
								deduplicated: false,
								result: { kind: "cancel" as const, response },
								error: response.ok ? null : (response.error ?? "Session cancel failed."),
							};
						}
						case "recover_workspace": {
							const response = await recoverTaskWorktree({
								repoPath: workspaceScope.workspacePath,
								taskId: body.taskId,
							});
							return {
								ok: response.ok,
								action: body.action,
								deduplicated: false,
								result: { kind: "recover_workspace" as const, response },
								error: response.ok ? null : (response.error ?? "Workspace recovery failed."),
							};
						}
					}
				} catch (error) {
					const message = error instanceof Error ? error.message : String(error);
					return {
						ok: false,
						action: body.action,
						deduplicated: false,
						result: null,
						error: message,
					};
				} finally {
					taskDiagnosticsActionInFlight.delete(dedupKey);
				}
			})();
			taskDiagnosticsActionInFlight.set(dedupKey, run);
			return await run;
		},
		// DIAG-3: assemble the full-fidelity diagnostic export plan
		// (schemaVersion 3) for the GET download route. Read-only: it never
		// starts, restarts, or mutates a session and never writes host files;
		// the route streams the plan to the response and the client owns the
		// resulting file. A missing transcript snapshot degrades to an
		// explicit transcript gap, never an error.
		buildTaskDiagnosticsExportPlan: async (workspaceScope, taskId): Promise<TaskDiagnosticsExportV3Plan> => {
			const snapshot = await gatherTaskDiagnosticsSnapshot(workspaceScope, taskId);
			const diagnostics = await buildTaskDiagnosticsResponse(workspaceScope, snapshot);
			const { taskSnapshot, taskSnapshotError, reviewSnapshot, reviewSnapshotError } = await deps
				.getTaskExportSnapshot(workspaceScope, taskId)
				.catch((error) => {
					// Decision 5: a snapshot class that failed to read is a gap the
					// export must carry, not a silent omission.
					const message = error instanceof Error ? error.message : String(error);
					return {
						taskSnapshot: null,
						taskSnapshotError: message,
						reviewSnapshot: null,
						reviewSnapshotError: message,
					};
				});
			// Pi owns a durable task-scoped JSONL transcript. Resolve only this
			// workspace/task's deterministic session id, never a global "latest"
			// session or a file path supplied by the caller.
			const piScope = { workspaceId: workspaceScope.workspaceId, taskId };
			const piSessionFile =
				snapshot.session.source === "terminal" && snapshot.session.summary?.agentId === "pi"
					? (
							await readPiSessionRecord({
								sessionId: derivePiSessionId(piScope),
								sessionDir: getPiTaskSessionDir(piScope),
							})
						).sessionFile
					: null;
			// Vibe owns a durable task-scoped session directory. Resolve the exact
			// session UUID the card is bound to, never a global "latest" session.
			const vibeScope = { workspaceId: workspaceScope.workspaceId, taskId };
			const vibeExternalSessionId = snapshot.session.summary?.externalSessionId ?? null;
			const vibeSession =
				snapshot.session.source === "terminal" &&
				snapshot.session.summary?.agentId === "vibe" &&
				vibeExternalSessionId
					? await resolveVibeTaskSession(vibeScope, vibeExternalSessionId)
							.then((result) =>
								result.ok && result.session
									? {
											sessionId: result.session.sessionId,
											layout: result.session.layout,
											rootDir: result.session.rootDir,
											generationDir: result.session.generationDir,
											journalFiles: result.session.journalFiles,
											messagesFile: result.session.messagesFile,
										}
									: null,
							)
							.catch(() => null)
					: null;
			return await buildTaskDiagnosticsExportV3({
				taskId,
				diagnostics,
				taskPrompt: snapshot.taskPrompt,
				sessionSnapshots: [
					...(taskSnapshot ? [taskSnapshot] : []),
					...(reviewSnapshot && (reviewSnapshot.segments.length > 0 || reviewSnapshot.enumerationErrors.length > 0)
						? [reviewSnapshot]
						: []),
				],
				snapshotFailures: [
					...(taskSnapshotError ? [{ kind: "task" as const, reason: taskSnapshotError }] : []),
					...(reviewSnapshotError ? [{ kind: "review" as const, reason: reviewSnapshotError }] : []),
				],
				sessionSource: snapshot.session.source,
				sessionSummary: snapshot.session.summary,
				piSessionFile,
				vibeSession,
				capturedAt: Date.now(),
				exportedAt: new Date().toISOString(),
			});
		},
		// DIAG-PANEL: on-demand recorded quality summary for the diagnostics
		// panel. Read-only and target-scoped: it reads only this task's
		// export snapshot (working + review/repair lineage) plus the task's
		// own session lookup — never the board, unrelated SDK history, or any
		// other task — and never starts or mutates a session. Identical
		// requests share one in-flight analysis; different tasks in the same
		// workspace run serially. The handler is intentionally not async:
		// callers must receive the exact shared promise, not a wrapper.
		getTaskQualitySummary: (workspaceScope, input): Promise<RuntimeTaskQualitySummaryResponse> => {
			const body = parseTaskQualitySummaryRequest(input);
			const workspaceId = workspaceScope.workspaceId;
			const dedupKey = `${workspaceId}:${body.taskId}`;
			const existing = taskQualitySummaryInFlight.get(dedupKey);
			if (existing) {
				return existing;
			}
			const run = async (): Promise<RuntimeTaskQualitySummaryResponse> => {
				try {
					const { taskSnapshot, taskSnapshotError, reviewSnapshot, reviewSnapshotError } = await deps
						.getTaskExportSnapshot(workspaceScope, body.taskId)
						.catch((error) => {
							// Decision 5 equivalent: a snapshot class that failed
							// to read is a gap the summary carries, not a crash.
							const message = error instanceof Error ? error.message : String(error);
							return {
								taskSnapshot: null,
								taskSnapshotError: message,
								reviewSnapshot: null,
								reviewSnapshotError: message,
							};
						});
					// AR-3/AR-7: observed validation jobs (read-only — nothing
					// is started, canceled, or reclassified here).
					const jobObservations = await collectQualitySummaryJobEvents(body.taskId);
					// AR-7: the measured compaction record (B-10.4 latest
					// event), read separately from the estimated context usage.
					const measuredCompaction = await readTaskCompactionEvent(body.taskId).catch(() => null);
					// The task's own current-session lookup (never other
					// tasks' summaries) separates terminal summary
					// availability from native transcript availability.
					const lookupSession = await createTaskSessionLookup(workspaceScope);
					const session = lookupSession(body.taskId);
					return buildTaskQualitySummaryResponse({
						taskId: body.taskId,
						capturedAt: Date.now(),
						taskSnapshot,
						taskSnapshotError,
						reviewSnapshot,
						reviewSnapshotError,
						sessionSource: session.source,
						terminalSummaryAvailable: session.summary !== null,
						jobEvents: jobObservations.events,
						jobEventsTotal: jobObservations.total,
						measuredCompaction,
					});
				} catch (error) {
					const message = error instanceof Error ? error.message : String(error);
					return buildUnavailableTaskQualitySummaryResponse(body.taskId, message);
				} finally {
					if (taskQualitySummaryInFlight.get(dedupKey) === sharedQualitySummary) {
						taskQualitySummaryInFlight.delete(dedupKey);
					}
				}
			};
			const previousChain = taskQualitySummaryWorkspaceChains.get(workspaceId) ?? Promise.resolve();
			const sharedQualitySummary = previousChain.then(run);
			taskQualitySummaryWorkspaceChains.set(
				workspaceId,
				sharedQualitySummary.catch(() => undefined),
			);
			taskQualitySummaryInFlight.set(dedupKey, sharedQualitySummary);
			return sharedQualitySummary;
		},
		returnQueuedTaskToBacklog: async (workspaceScope, input) => {
			const body = parseTaskSessionStopRequest(input);
			if (returningTaskIds.has(body.taskId))
				return { ok: false, summary: null, error: "Task is already returning to Backlog." };
			returningTaskIds.add(body.taskId);
			taskLaunchVersions.set(body.taskId, (taskLaunchVersions.get(body.taskId) ?? 0) + 1);
			try {
				const board = await loadWorkspaceBoardById(workspaceScope.workspaceId);
				if (getTaskColumnId(board, body.taskId) !== "in_progress") throw new Error("Task must be in In Progress.");
				const terminal = await deps.getScopedTerminalManager(workspaceScope);
				if (terminal.getSummary(body.taskId)) throw new Error("Task has a prior terminal session.");
				const service = await deps.getScopedClineTaskSessionService(workspaceScope);
				await service.resetUnstartedQueuedTask(body.taskId, (withdraw) =>
					resetUnstartedQueuedWorktree({
						repoPath: workspaceScope.workspacePath,
						taskId: body.taskId,
						withdraw,
					}),
				);
				// An explicit deferral must survive dispatch passes and runtime restarts.
				const card = board.columns.flatMap((column) => column.cards).find((card) => card.id === body.taskId);
				await writeTaskDispatchRecord({
					taskId: body.taskId,
					workspaceId: workspaceScope.workspaceId,
					baseRef: card?.baseRef ?? "",
					baseSha: null,
					attempt: 0,
					status: "blocked",
					manuallyDeferred: true,
					error: "Returned to Backlog by the user; start manually when ready.",
					prerequisites: [],
					prompt: null,
					agentId: "cline",
					dispatchedAt: Date.now(),
					updatedAt: Date.now(),
				});
				await mutateWorkspaceState<void>(workspaceScope.workspacePath, (state) => {
					if (getTaskColumnId(state.board, body.taskId) !== "in_progress")
						throw new Error("Task column changed during reset.");
					const moved = moveTaskToColumn(state.board, body.taskId, "backlog");
					// LASTPROMPT: an explicit reset to Backlog clears the
					// conversation, so the card preview returns to the original
					// task prompt.
					const board = clearTaskLastPrompt(moved.board, body.taskId);
					const sessions = { ...state.sessions };
					delete sessions[body.taskId];
					return { board, sessions, value: undefined };
				});
				deps.broadcastTaskChatCleared?.(workspaceScope.workspaceId, body.taskId);
				void deps.broadcastRuntimeWorkspaceStateUpdated?.(workspaceScope.workspaceId, workspaceScope.workspacePath);
				return { ok: true, summary: null };
			} catch (error) {
				return { ok: false, summary: null, error: error instanceof Error ? error.message : String(error) };
			} finally {
				returningTaskIds.delete(body.taskId);
			}
		},
		stopTaskSession: async (workspaceScope, input) => {
			try {
				const body = parseTaskSessionStopRequest(input);
				const canceledPiAdmission = piCapacityGate.cancel(workspaceScope.workspaceId, body.taskId);
				const clineTaskSessionService = await deps.getScopedClineTaskSessionService(workspaceScope);
				const clineSummary = await clineTaskSessionService.stopTaskSession(body.taskId);
				if (clineSummary) {
					// B-9.2: a freed worker slot may unblock the next ready task.
					runTaskDispatchAfterStateChange(workspaceScope);
					return {
						ok: true,
						summary: clineSummary,
					};
				}
				const terminalManager = await deps.getScopedTerminalManager(workspaceScope);
				const summary = terminalManager.stopTaskSession(body.taskId);
				if (summary) {
					runTaskDispatchAfterStateChange(workspaceScope);
				}
				return {
					ok: Boolean(summary) || canceledPiAdmission,
					summary,
				};
			} catch (error) {
				const message = error instanceof Error ? error.message : String(error);
				return {
					ok: false,
					summary: null,
					error: message,
				};
			}
		},
		sendTaskSessionInput: async (workspaceScope, input) => {
			try {
				const body = parseTaskSessionInputRequest(input);
				// A native Cline chat session receives the text itself, so the paste frame
				// built below belongs to the terminal path only.
				const payloadText = body.appendNewline ? `${body.text}\n` : body.text;
				const clineTaskSessionService = await deps.getScopedClineTaskSessionService(workspaceScope);
				const clineSummary = await clineTaskSessionService.sendTaskSessionInput(body.taskId, payloadText);
				if (clineSummary) {
					return {
						ok: true,
						summary: clineSummary,
					};
				}
				const terminalManager = await deps.getScopedTerminalManager(workspaceScope);
				const liveSummary = terminalManager.getSummary(body.taskId);
				// A paste has to reach the CLI as one bracketed-paste frame: a terminal app
				// on its prompt submits on every Enter, so the newlines inside a multi-line
				// instruction would run its first line as a whole turn and type the rest
				// into the next one. The browser asks for this explicitly because its own
				// paste belongs to a mounted terminal, and the Activity transcript lane
				// usually has none; without the flag here, a paste request silently
				// degrades to typing on exactly the path the transcript takes. The frame is
				// built with its control characters removed, so text that could close its own
				// frame cannot deliver the rest of itself as keystrokes.
				const terminalPayloadText =
					body.paste === true
						? `${buildBracketedPasteFrame(body.text)}${body.appendNewline ? "\n" : ""}`
						: payloadText;
				// A Pi turn Kanban is asked to submit goes through the same model
				// capacity queue as the initial prompt and as every Cline turn. Capping
				// only the first turn let a card that had already settled keep working
				// outside the budget, so a limit of 2 was observed running three agents
				// at once. With no slot free the input is annotated as waiting on the
				// card and written in the background when capacity frees.
				//
				// Only input that actually starts a turn may hold a slot, and that has to
				// be decided by the bytes going to Pi rather than by the request fields:
				// text ending in a newline is a submit - the composer's Enter, or the lone
				// `"\r"` the web UI sends after pasting review comments or a git-action
				// prompt - while a paste with no Enter is only typed text. Gating a paste
				// would reserve a slot for a turn that may never start
				// (`handleAddReviewComments` never sends an Enter at all); leaving the lone
				// Enter ungated would let the submission that follows it run a third
				// concurrent turn with no reservation.
				const submitsTurn = /[\r\n]$/.test(terminalPayloadText);
				if (liveSummary?.agentId === "pi" && submitsTurn && terminalManager.hasActiveProcess(body.taskId)) {
					const admission = await piCapacityGate.request({
						kind: "turn",
						workspaceId: workspaceScope.workspaceId,
						taskId: body.taskId,
						manager: terminalManager,
						// The follow-up joins the pool the CLI's own start joined. Pi takes its
						// model from `--model`/`--provider`, so the launch argv — not the settings
						// read now — decides which per-model budget applies.
						target: await resolvePiTurnTarget(terminalManager.getLaunchArgs(body.taskId) ?? []),
						run: async () => {
							const written = terminalManager.writeInput(body.taskId, Buffer.from(terminalPayloadText, "utf8"));
							if (!written) {
								throw new Error("Task session is not running.");
							}
							return written;
						},
					});
					return {
						ok: true,
						summary: admission.summary,
					};
				}
				const summary = terminalManager.writeInput(body.taskId, Buffer.from(terminalPayloadText, "utf8"));
				if (!summary) {
					return {
						ok: false,
						summary: null,
						error: "Task session is not running.",
					};
				}
				return {
					ok: true,
					summary,
				};
			} catch (error) {
				const message = error instanceof Error ? error.message : String(error);
				return {
					ok: false,
					summary: null,
					error: message,
				};
			}
		},
		getTaskChatMessages: async (workspaceScope, input) => {
			try {
				const body = parseTaskChatMessagesRequest(input);
				const clineTaskSessionService = await deps.getScopedClineTaskSessionService(workspaceScope);
				const summary = clineTaskSessionService.getSummary(body.taskId);
				const messages = await clineTaskSessionService.loadTaskSessionMessages(body.taskId);
				if (!summary && messages.length === 0) {
					return {
						ok: false,
						messages: [],
						error: "Task chat session is not available.",
					};
				}
				return {
					ok: true,
					messages,
				};
			} catch (error) {
				const message = error instanceof Error ? error.message : String(error);
				return {
					ok: false,
					messages: [],
					error: message,
				};
			}
		},
		getClineSlashCommands: async (workspaceScope) => {
			if (!workspaceScope) {
				return {
					commands: [],
				};
			}
			const clineTaskSessionService = await deps.getScopedClineTaskSessionService(workspaceScope);
			return {
				commands: await clineTaskSessionService.listSlashCommands(workspaceScope.workspacePath),
			};
		},
		reloadTaskChatSession: async (workspaceScope, input) => {
			try {
				const body = parseTaskChatReloadRequest(input);
				const clineTaskSessionService = await deps.getScopedClineTaskSessionService(workspaceScope);
				let summary = await clineTaskSessionService.reloadTaskSession(body.taskId);
				if (!summary && isHomeAgentSessionId(body.taskId)) {
					const clineLaunchConfig = await clineProviderService.resolveLaunchConfig();
					summary = await clineTaskSessionService.startTaskSession({
						taskId: body.taskId,
						cwd: workspaceScope.workspacePath,
						prompt: "",
						resumeFromPersistence: true,
						providerId: clineLaunchConfig.providerId,
						modelId: clineLaunchConfig.modelId,
						apiKey: clineLaunchConfig.apiKey,
						baseUrl: clineLaunchConfig.baseUrl,
						reasoningEffort: clineLaunchConfig.reasoningEffort,
						contextWindowTokens: clineLaunchConfig.contextWindowTokens,
						contextWindowSource: clineLaunchConfig.contextWindowSource,
						compaction: buildClineCompactionConfig({ launchConfig: clineLaunchConfig }),
						compactionSafetyMarginTokens: clineLaunchConfig.compactionSettings?.safetyMarginTokens,
					});
				}
				if (!summary) {
					return {
						ok: false,
						summary: null,
						error: "Task chat session is not available.",
					};
				}
				return {
					ok: true,
					summary,
				};
			} catch (error) {
				const message = error instanceof Error ? error.message : String(error);
				return {
					ok: false,
					summary: null,
					error: message,
				};
			}
		},
		/**
		 * NEW-SESSION: drop one chat conversation entirely so the next message is a
		 * brand-new session. `clearTaskSession` aborts any live turn, deletes the
		 * persisted Cline session records (so nothing can be resumed later), and
		 * empties the in-memory transcript; the broadcast clears the same transcript
		 * in every open browser surface, not just the caller's.
		 */
		clearTaskChatSession: async (workspaceScope, input) => {
			try {
				const body = parseTaskChatClearRequest(input);
				const clineTaskSessionService = await deps.getScopedClineTaskSessionService(workspaceScope);
				const summary = await clineTaskSessionService.clearTaskSession(body.taskId);
				deps.broadcastTaskChatCleared?.(workspaceScope.workspaceId, body.taskId);
				return {
					ok: true,
					summary,
				};
			} catch (error) {
				const message = error instanceof Error ? error.message : String(error);
				return {
					ok: false,
					summary: null,
					error: message,
				};
			}
		},
		abortTaskChatTurn: async (workspaceScope, input) => {
			try {
				const body = parseTaskChatAbortRequest(input);
				const clineTaskSessionService = await deps.getScopedClineTaskSessionService(workspaceScope);
				const summary = await clineTaskSessionService.abortTaskSession(body.taskId);
				if (!summary) {
					return {
						ok: false,
						summary: null,
						error: "Task chat session is not running.",
					};
				}
				return {
					ok: true,
					summary,
				};
			} catch (error) {
				const message = error instanceof Error ? error.message : String(error);
				return {
					ok: false,
					summary: null,
					error: message,
				};
			}
		},
		cancelTaskChatTurn: async (workspaceScope, input) => {
			try {
				const body = parseTaskChatCancelRequest(input);
				const clineTaskSessionService = await deps.getScopedClineTaskSessionService(workspaceScope);
				let summary = await clineTaskSessionService.cancelTaskTurn(body.taskId);
				if (!summary) {
					const terminal = await deps.getScopedTerminalManager(workspaceScope);
					const reconciled = await mutateWorkspaceState<RuntimeTaskSessionSummary>(
						workspaceScope.workspacePath,
						(state) => {
							// Recheck ownership under the state lock: a newer turn may have
							// started while this request was waiting. Never clear that turn.
							const currentCline = clineTaskSessionService.getSummary(body.taskId);
							if (currentCline) return { board: state.board, value: currentCline, save: false };
							if (terminal.hasActiveProcess(body.taskId)) {
								throw new Error("Task has an active terminal session; use the task's Stop control.");
							}
							const resolved = resolveWorkspaceSessionSummaries(state.sessions, terminal, []);
							const stopped = resolved[body.taskId];
							if (!stopped) throw new Error("Task chat session is not available.");
							return {
								board: state.board,
								sessions: { ...state.sessions, [body.taskId]: stopped },
								value: stopped,
							};
						},
					);
					summary = reconciled.value;
					void deps.broadcastRuntimeWorkspaceStateUpdated?.(
						workspaceScope.workspaceId,
						workspaceScope.workspacePath,
					);
				}
				return {
					ok: true,
					summary,
				};
			} catch (error) {
				const message = error instanceof Error ? error.message : String(error);
				return {
					ok: false,
					summary: null,
					error: message,
				};
			}
		},
		getClineProviderCatalog: async (_workspaceScope) => {
			return await clineProviderService.getProviderCatalog();
		},
		getClineAccountProfile: async (_workspaceScope) => {
			return await clineProviderService.getClineAccountProfile();
		},
		getClineKanbanAccess: async (_workspaceScope) => {
			return await clineProviderService.getClineKanbanAccess();
		},
		getFeaturebaseToken: async (_workspaceScope) => {
			return await clineProviderService.getFeaturebaseToken();
		},
		getClineAccountBalance: async (_workspaceScope) => {
			return await clineProviderService.getClineAccountBalance();
		},
		getClineAccountOrganizations: async (_workspaceScope) => {
			return await clineProviderService.getClineAccountOrganizations();
		},
		switchClineAccount: async (_workspaceScope, input) => {
			const body = parseClineAccountSwitchRequest(input);
			return await clineProviderService.switchClineAccount(body.organizationId);
		},
		getClineProviderModels: async (_workspaceScope, input) => {
			const body = parseClineProviderModelsRequest(input);
			return await clineProviderService.getProviderModels(body.providerId);
		},
		getClineMcpAuthStatuses: async (_workspaceScope) => {
			const statuses = await clineMcpRuntimeService.getAuthStatuses();
			return {
				statuses,
			};
		},
		runClineMcpServerOAuth: async (_workspaceScope, input) => {
			const body = parseClineMcpOAuthRequest(input);
			const response = await clineMcpRuntimeService.authorizeServer({
				serverName: body.serverName,
				onAuthorizationUrl: (url: string) => {
					openInBrowser(url);
				},
			});
			deps.bumpClineSessionContextVersion?.();
			return response;
		},
		getClineMcpSettings: async (_workspaceScope) => {
			return clineMcpSettingsService.loadSettings();
		},
		saveClineMcpSettings: async (_workspaceScope, input) => {
			const body = parseClineMcpSettingsSaveRequest(input);
			const response = await clineMcpSettingsService.saveSettings(body);
			deps.bumpClineSessionContextVersion?.();
			return response;
		},
		runClineProviderOAuthLogin: async (_workspaceScope, input) => {
			const body = parseClineOauthLoginRequest(input);
			const response = await clineProviderService.runOauthLogin({
				providerId: body.provider,
				baseUrl: body.baseUrl,
			});
			if (response.ok) {
				deps.bumpClineSessionContextVersion?.();
			}
			return response;
		},
		startClineDeviceAuth: async () => {
			return await clineProviderService.startDeviceAuth();
		},
		completeClineDeviceAuth: async (_workspaceScope, input) => {
			const body = parseClineDeviceAuthCompleteRequest(input);
			const response = await clineProviderService.completeDeviceAuth({
				deviceCode: body.deviceCode,
				expiresInSeconds: body.expiresInSeconds,
				pollIntervalSeconds: body.pollIntervalSeconds,
				baseUrl: body.baseUrl,
			});
			if (response.ok) {
				deps.bumpClineSessionContextVersion?.();
			}
			return response;
		},
		sendTaskChatMessage: async (workspaceScope, input) => {
			// Invalid input is a send failure for the caller, never a thrown
			// procedure error (the response shape it had before the extraction).
			let body: ReturnType<typeof parseTaskChatSendRequest>;
			try {
				body = parseTaskChatSendRequest(input);
			} catch (error) {
				return { ok: false, summary: null, error: error instanceof Error ? error.message : String(error) };
			}
			// A queued task whose SDK start was canceled before a session existed is
			// recovered from the saved card instead of replaying through the missing
			// session. Every other outcome (including a failed pre-check) keeps the
			// ordinary send path below.
			if (
				!isHomeAgentSessionId(body.taskId) &&
				body.source !== "automated" &&
				!isClineClearSlashCommand(body.text)
			) {
				const recovery = await recoverUnstartedClineTask(workspaceScope, body.taskId, body);
				if (recovery.status === "failed") {
					// Recovery took over this send, so its start failure is the answer.
					return { ok: false, summary: null, error: recovery.error };
				}
				if (recovery.status === "recovered") {
					const pullRequestLinking = await recordUnstartedRecoverySend(workspaceScope, body);
					return {
						ok: true,
						summary: recovery.summary,
						message: null,
						...(pullRequestLinking ? { pullRequestLinking } : {}),
					};
				}
			}

			return await sendTaskChatMessageCore(workspaceScope, body);
		},
		// --- COMMENT-0: PR comment automation --------------------------------
		setTaskPrAutomationSettings: async (workspaceScope, input) => {
			const body = parseTaskPrAutomationSettingsRequest(input);
			const board = await loadWorkspaceBoardById(workspaceScope.workspaceId).catch(() => null);
			if (!board?.columns.flatMap((column) => column.cards).some((card) => card.id === body.taskId)) {
				return { ok: false, error: `Task "${body.taskId}" not found.` };
			}
			await mutateWorkspaceState(workspaceScope.workspacePath, (state) => {
				const mutation = setTaskAutoAddressComments(state.board, body.taskId, body.autoAddressComments);
				return { board: mutation.board, value: mutation };
			});
			deps.broadcastRuntimeWorkspaceStateUpdated?.(workspaceScope.workspaceId, workspaceScope.workspacePath);
			const automationService = deps.getPrCommentAutomationService?.() ?? null;
			if (automationService) {
				// Subscription changes are reflected immediately (no 60s wait).
				await automationService.refreshWorkspace(workspaceScope).catch(() => null);
			}
			return {
				ok: true,
				autoAddressComments: body.autoAddressComments,
			};
		},
		getTaskPrTrackingState: async (workspaceScope, input) => {
			const body = parseTaskPrTrackingStateRequest(input);
			const automationService = deps.getPrCommentAutomationService?.() ?? null;
			if (!automationService) {
				return {
					ok: false,
					error: "Comment tracking is not available in this runtime.",
					state: {
						enabled: false,
						supported: true,
						pr: null,
						pendingCount: 0,
						pendingDeadline: null,
						dispatch: null,
						blocker: null,
						resumable: false,
						resumeRequiresAcknowledgment: false,
					},
				};
			}
			return await automationService.getTaskPrTrackingState(workspaceScope, body.taskId);
		},
		resumeTaskPrCommentHandling: async (workspaceScope, input) => {
			const body = parseTaskPrCommentResumeRequest(input);
			const automationService = deps.getPrCommentAutomationService?.() ?? null;
			if (!automationService) {
				return {
					ok: false,
					error: "Comment tracking is not available in this runtime.",
					dispatched: false,
				};
			}
			return await automationService.resumeCommentHandling(workspaceScope, body.taskId, {
				acknowledgeCaptureUncertainty: body.acknowledgeCaptureUncertainty,
			});
		},
		startShellSession: async (workspaceScope, input) => {
			try {
				const body = parseShellSessionStartRequest(input);
				const terminalManager = await deps.getScopedTerminalManager(workspaceScope);
				const shell = deps.resolveInteractiveShellCommand();
				const shellCwd = body.workspaceTaskId
					? await resolveTaskCwd({
							cwd: workspaceScope.workspacePath,
							taskId: body.workspaceTaskId,
							baseRef: body.baseRef,
							ensure: true,
						})
					: workspaceScope.workspacePath;
				const summary = await terminalManager.startShellSession({
					taskId: body.taskId,
					cwd: shellCwd,
					cols: body.cols,
					rows: body.rows,
					binary: shell.binary,
					args: shell.args,
				});
				return {
					ok: true,
					summary,
					shellBinary: shell.binary,
				};
			} catch (error) {
				const message = error instanceof Error ? error.message : String(error);
				return {
					ok: false,
					summary: null,
					shellBinary: null,
					error: message,
				};
			}
		},
		runCommand: async (workspaceScope, input) => {
			try {
				const body = parseCommandRunRequest(input);
				return await deps.runCommand(body.command, workspaceScope.workspacePath);
			} catch (error) {
				const message = error instanceof Error ? error.message : String(error);
				throw new TRPCError({
					code: "INTERNAL_SERVER_ERROR",
					message,
				});
			}
		},
		resetAllState: async (_workspaceScope) => {
			await deps.prepareForStateReset?.();
			await Promise.all(
				debugResetTargetPaths.map(async (path) => {
					await rm(path, { recursive: true, force: true });
				}),
			);
			return {
				ok: true,
				clearedPaths: [...debugResetTargetPaths],
			};
		},
		openFile: async (input) => {
			const filePath = input.filePath.trim();
			if (!filePath) {
				throw new TRPCError({
					code: "BAD_REQUEST",
					message: "File path cannot be empty.",
				});
			}
			openInBrowser(filePath);
			return { ok: true };
		},
		getUpdateStatus: async () => {
			return deps.getUpdateStatus();
		},
		runUpdateNow: async () => {
			return await deps.runUpdateNow();
		},
	};
	return runtimeApi;
}
