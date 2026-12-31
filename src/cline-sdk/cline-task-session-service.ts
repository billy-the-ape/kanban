// Task-oriented facade for native Cline sessions.
// runtime-api.ts uses this service to start sessions, send messages, load
// history, and subscribe to summaries and chat events without knowing SDK
// host, repository, or event-adapter details.
import type {
	RuntimeClineContextCompactionEvent,
	RuntimeClineReasoningEffort,
	RuntimeTaskImage,
	RuntimeTaskSessionMode,
	RuntimeTaskSessionSummary,
	RuntimeTaskTurnCheckpoint,
} from "../core/api-contract";
import { isHomeAgentSessionId } from "../core/home-agent-session";
import { detectCreatedPullRequests } from "../core/pull-request-detection";
import { resolveHomeAgentAppendSystemPrompt } from "../prompts/append-system-prompt";
import { appendSystemPrompt, resolveTaskAgentSystemPromptAppend } from "../prompts/task-agent-system-prompt";
import { recordTaskPullRequests } from "../workspace/task-pull-requests";
import { getTaskWorktreePath } from "../workspace/task-worktree";
import { captureTaskTurnCheckpoint, deleteTaskTurnCheckpointRef } from "../workspace/turn-checkpoints";
import {
	type CompactClineConversationMessagesResult,
	compactClineConversationMessages,
} from "./cline-compaction-callback";
import { type ClineCompactionConfig, calibrateClineCompactionConfig } from "./cline-compaction-config";
import { readTaskCompactionEvent, recordTaskCompactionEvent } from "./cline-context-events";
import type { ContextLimitSource } from "./cline-context-policy";
import {
	describeClineUnresolvedToolCalls,
	evaluateClineContextRecoveryBudget,
	evaluateClineRecoveryRequirements,
	findClineUnresolvedToolCalls,
	isContextOverflowError,
	readReportedContextLimit,
	withoutFailedResend,
} from "./cline-context-recovery";
import { applyClineSessionEvent } from "./cline-event-adapter";
import {
	type ClineMessageRepository,
	createInMemoryClineMessageRepository,
	createTaskEntryFromPersistedSession,
} from "./cline-message-repository";
import { type ClineRuntimeSetup, createClineRuntimeSetup } from "./cline-runtime-setup";
import { isPublicationCapableSessionId } from "./cline-session-ids";
import {
	type ClineLaunchConfigResolver,
	type ClinePersistedTaskSessionSnapshot,
	type ClineSessionRestartStartRequest,
	type ClineSessionRuntime,
	type CreateInMemoryClineSessionRuntimeOptions,
	createInMemoryClineSessionRuntime,
	type StartClineSessionRuntimeRequest,
} from "./cline-session-runtime";
import {
	type ClineTaskMessage,
	type ClineTaskSessionEntry,
	clearActiveTurnState,
	cloneSummary,
	createAssistantMessage,
	createDefaultSummary,
	createMessage,
	isCreditLimitError,
	now,
	setOrCreateAssistantMessage,
	updateSummary,
} from "./cline-session-state";
import {
	buildSessionExportLiveTail,
	type ClineTaskExportSnapshot,
	type ClineTaskExportSnapshotOptions,
} from "./cline-task-export-snapshot";
import { CLINE_TURN_SKIPPED, type ClineTurnOutcome, type ClineTurnPreparation } from "./cline-turn-preparation";
import {
	type ClineRuntimeSetupLease,
	type ClineWatcherRegistry,
	createClineWatcherRegistry,
} from "./cline-watcher-registry";
import { extractCommandStrings } from "./review-tool-policy";
import { SDK_DEFAULT_MODEL_ID, SDK_DEFAULT_PROVIDER_ID } from "./sdk-provider-boundary";
import {
	type ClineSdkPersistedMessage,
	type ClineSdkSlashCommand,
	type ClineSdkToolApprovalRequest,
	type ClineSdkToolApprovalResult,
	listClineSdkWorkflowSlashCommands,
	resolveClineSdkSystemPrompt,
} from "./sdk-runtime-boundary.js";

export type { ClineTaskMessage } from "./cline-session-state";

type ClineSdkToolApprovalHandler = (request: ClineSdkToolApprovalRequest) => Promise<ClineSdkToolApprovalResult>;

export interface StartClineTaskSessionRequest {
	taskId: string;
	cwd: string;
	prompt: string;
	startInPlanMode?: boolean;
	/** Normalized Kanban task title; written to SDK session metadata (best-effort). */
	taskTitle?: string;
	initialMessages?: ClineSdkPersistedMessage[];
	images?: RuntimeTaskImage[];
	resumeFromTrash?: boolean;
	resumeFromPersistence?: boolean;
	providerId?: string | null;
	modelId?: string | null;
	mode?: RuntimeTaskSessionMode;
	apiKey?: string | null;
	baseUrl?: string | null;
	reasoningEffort?: RuntimeClineReasoningEffort | null;
	systemPrompt?: string | null;
	/** B-2.2: resolved effective context limit in tokens (override → metadata → fallback). */
	contextWindowTokens?: number;
	/** Which tier supplied the resolved effective context limit. */
	contextWindowSource?: ContextLimitSource;
	/** B-2.4: explicit SDK compaction config built from the resolved launch config. */
	compaction?: ClineCompactionConfig;
	/**
	 * B-2.9: user-set safety margin (tokens) from the global context budget;
	 * forwarded to the session runtime for calibration + beforeModel hook.
	 */
	compactionSafetyMarginTokens?: number;
	/**
	 * B-6.6: per-session tool-approval layer (e.g. the bounded review tool
	 * policy). It receives the workspace runtime setup's approval handler and
	 * must delegate to it for anything it does not deny, so existing project
	 * approvals stay effective. When omitted, the workspace handler applies.
	 */
	wrapToolApproval?: (workspaceApproval: ClineSdkToolApprovalHandler) => ClineSdkToolApprovalHandler;
}

export interface ClineTaskSessionService {
	onSummary(listener: (summary: RuntimeTaskSessionSummary) => void): () => void;
	onMessage(listener: (taskId: string, message: ClineTaskMessage) => void): () => void;
	startTaskSession(request: StartClineTaskSessionRequest): Promise<RuntimeTaskSessionSummary>;
	/**
	 * True when a live session, an in-memory restartable session, or a persisted
	 * SDK session exists for the task. The persisted lookup matches session ids by
	 * task-id prefix across the whole session host, so it can also report true for
	 * a same-named task in another workspace. Callers that act on a false result
	 * must still verify the task's own worktree and delivery state.
	 */
	hasRecoverableTaskSession(taskId: string): Promise<boolean>;
	resetUnstartedQueuedTask(taskId: string, reset: (withdraw: () => Promise<boolean>) => Promise<void>): Promise<void>;
	stopTaskSession(taskId: string): Promise<RuntimeTaskSessionSummary | null>;
	abortTaskSession(taskId: string): Promise<RuntimeTaskSessionSummary | null>;
	cancelTaskTurn(taskId: string): Promise<RuntimeTaskSessionSummary | null>;
	sendTaskSessionInput(
		taskId: string,
		text: string,
		mode?: RuntimeTaskSessionMode,
		images?: RuntimeTaskImage[],
		preparePrompt?: ClineTurnPreparation,
	): Promise<RuntimeTaskSessionSummary | null>;
	reloadTaskSession(taskId: string): Promise<RuntimeTaskSessionSummary | null>;
	clearTaskSession(taskId: string): Promise<RuntimeTaskSessionSummary | null>;
	rebindPersistedTaskSession(taskId: string): Promise<RuntimeTaskSessionSummary | null>;
	getSummary(taskId: string): RuntimeTaskSessionSummary | null;
	listSummaries(): RuntimeTaskSessionSummary[];
	listMessages(taskId: string): ClineTaskMessage[];
	listSlashCommands(workspacePath: string): Promise<ClineSdkSlashCommand[]>;
	loadTaskSessionMessages(taskId: string): Promise<ClineTaskMessage[]>;
	/**
	 * B-10.4: context snapshot for diagnostics: the live (or, after a
	 * Kanban restart, persisted) transcript and the task's last recorded
	 * compaction event. Null when the task has no session at all.
	 */
	getTaskContextSnapshot(taskId: string): Promise<{
		messages: ClineTaskMessage[];
		lastCompaction: RuntimeClineContextCompactionEvent | null;
	} | null>;
	/**
	 * DIAG-2 (2a): read-only export snapshot of every session this task owns
	 * (working session + its restart lineage), oldest first, with the live
	 * in-memory tail attached to the currently bound session (Decision 4).
	 * Never pauses, clears, or mutates task state. Returns null when the task
	 * has no session at all. `options.ownerPaths` overrides the default
	 * ownership filter (workspace repo path + task worktree path).
	 */
	getTaskExportSnapshot(
		taskId: string,
		options?: ClineTaskExportSnapshotOptions,
	): Promise<ClineTaskExportSnapshot | null>;
	applyTurnCheckpoint(taskId: string, checkpoint: RuntimeTaskTurnCheckpoint): RuntimeTaskSessionSummary | null;
	dispose(): Promise<void>;
}

export interface CreateInMemoryClineTaskSessionServiceOptions {
	createSessionRuntime?: (options: CreateInMemoryClineSessionRuntimeOptions) => ClineSessionRuntime;
	createMessageRepository?: () => ClineMessageRepository;
	createRuntimeSetup?: (workspacePath: string) => Promise<ClineRuntimeSetup>;
	watcherRegistry?: ClineWatcherRegistry;
	/**
	 * B-2.8: forwarded to the session runtime so restarts re-resolve the
	 * launch config (context limit, compaction policy, credentials) from the
	 * current provider settings instead of replaying the start-time snapshot.
	 */
	resolveClineLaunchConfig?: ClineLaunchConfigResolver;
	/**
	 * B-3.5: maximum number of compaction + restart attempts the reactive
	 * context-overflow recovery path may make before surfacing the error to
	 * the user. Defaults to DEFAULT_CONTEXT_RECOVERY_MAX_ATTEMPTS.
	 */
	contextRecoveryMaxAttempts?: number;
	/**
	 * PRLINK-1: the repo root of this service instance's workspace — NOT a
	 * task session's cwd, which is usually a linked worktree. Cline-created
	 * PRs are recorded against this path and state updates are broadcast
	 * for it. When omitted, PR capture is disabled for this service.
	 */
	workspacePath?: string | null;
	/**
	 * PRLINK-1: broadcast board state to open UIs after server-side card
	 * writes (e.g. PR recording from Cline tool calls).
	 */
	broadcastWorkspaceStateUpdated?: (workspacePath: string) => void;
	/**
	 * ER-08: fired after a completed turn's checkpoint has been applied, so a
	 * downstream consumer (preview Follow) can resolve the turn's change
	 * target. Fire-and-forget by contract: it must never block, reject, or
	 * fail the checkpoint capture.
	 */
	onTurnCheckpointCaptured?: (input: {
		taskId: string;
		previousCheckpoint: RuntimeTaskTurnCheckpoint | null;
		latestCheckpoint: RuntimeTaskTurnCheckpoint;
	}) => void;
	/**
	 * COMMENT-0: implementation-session publication capture. Only task
	 * session services install this observer (review sessions never do),
	 * which is what keeps reviewer output from being attributed as
	 * implementation output. The observer must not block, deny, or fail the
	 * tool; it only records publication attribution.
	 */
	recordPrPublicationToolEvent?: (input: {
		workspacePath: string;
		taskId: string;
		phase: "started" | "finished";
		toolCallId: string | null;
		toolName: string | null;
		commands: string[];
		output: string | null;
		error: string | null;
	}) => Promise<void>;
}

function toErrorMessage(error: unknown): string {
	if (error instanceof Error) {
		const message = error.message.trim();
		if (message.length > 0) {
			return message;
		}
	}
	return "Unknown error";
}

function readAgentResultText(result: unknown): string | null {
	if (!result || typeof result !== "object") {
		return null;
	}
	if (!("text" in result)) {
		return null;
	}
	const text = result.text;
	if (typeof text !== "string") {
		return null;
	}
	const normalized = text.trim();
	return normalized.length > 0 ? normalized : null;
}

/** Some SDK hosts resolve a failed turn with the provider error as plain text. */
function returnedContextOverflow(result: unknown): string | null {
	const text = readAgentResultText(result);
	return text && isContextOverflowError(text) ? text : null;
}

function formatStartWarnings(warnings: readonly string[] | undefined): string | null {
	if (!warnings) {
		return null;
	}
	const normalized = warnings.map((warning) => warning.trim()).filter((warning) => warning.length > 0);
	if (normalized.length === 0) {
		return null;
	}
	if (normalized.length === 1) {
		return normalized[0] ?? null;
	}
	return `${normalized[0]} (+${normalized.length - 1} more MCP warning${normalized.length === 2 ? "" : "s"})`;
}

function buildClineStartPrompt(prompt: string, startInPlanMode?: boolean): string {
	if (!startInPlanMode) {
		return prompt;
	}
	const trimmedPrompt = prompt.trim();
	return [
		"First, inspect the codebase and produce a clear implementation plan only.",
		"Do not modify files, do not use write tools, and do not implement anything yet.",
		"After you present the plan, ask for approval before making changes.",
		trimmedPrompt ? `\n\nTask:\n${trimmedPrompt}` : " Ask the user what they want planned if the task is unclear.",
	].join(" ");
}
/**
 * B-3.5: default bound on reactive context-overflow recovery attempts.
 * Each attempt re-compacts the persisted transcript, so a transcript that
 * still overflows after this many compactions is surfaced to the user
 * instead of retried forever.
 */
const DEFAULT_CONTEXT_RECOVERY_MAX_ATTEMPTS = 3;
/** B-10.4: minimum spacing between durable writes of repeated proactive compaction events. */
const COMPACTION_EVENT_PERSIST_INTERVAL_MS = 60_000;

export class InMemoryClineTaskSessionService implements ClineTaskSessionService {
	private readonly resettingTaskIds = new Set<string>();
	private readonly pendingTurnCancelTaskIds = new Set<string>();
	/** Non-throwing SDK failure events observed during the current send. */
	private readonly pendingContextOverflowByTaskId = new Map<string, string>();
	/** Keep one SDK turn (including recovery) in flight per task. */
	private readonly turnDispatchByTaskId = new Map<string, Promise<void>>();
	private readonly turnGenerationByTaskId = new Map<string, number>();
	private readonly providerIdByTaskId = new Map<string, string>();
	private readonly contextRecoveryMaxAttempts: number;
	private readonly sessionRuntime: ClineSessionRuntime;
	private readonly messageRepository: ClineMessageRepository;
	private readonly watcherRegistry: ClineWatcherRegistry;
	private readonly runtimeSetupLeaseByWorkspacePath = new Map<string, Promise<ClineRuntimeSetupLease>>();
	/**
	 * B-10.4: latest compaction per task (updated on every observation) and
	 * when it was last persisted. The local-mode beforeModel hook compacts per
	 * request without shortening the transcript, so it fires on every model
	 * request once a session is over budget; memory stays exact while disk
	 * writes are throttled.
	 */
	private readonly latestCompactionByTaskId = new Map<string, RuntimeClineContextCompactionEvent>();
	private readonly compactionPersistedAtByTaskId = new Map<string, number>();
	private readonly options: CreateInMemoryClineTaskSessionServiceOptions;

	constructor(options: CreateInMemoryClineTaskSessionServiceOptions = {}) {
		this.options = options;
		if (
			options.contextRecoveryMaxAttempts !== undefined &&
			(!Number.isInteger(options.contextRecoveryMaxAttempts) || options.contextRecoveryMaxAttempts < 1)
		) {
			throw new Error("contextRecoveryMaxAttempts must be a positive integer.");
		}
		this.contextRecoveryMaxAttempts = options.contextRecoveryMaxAttempts ?? DEFAULT_CONTEXT_RECOVERY_MAX_ATTEMPTS;
		const createSessionRuntime = options.createSessionRuntime ?? createInMemoryClineSessionRuntime;
		const createMessageRepository = options.createMessageRepository ?? createInMemoryClineMessageRepository;
		this.watcherRegistry =
			options.watcherRegistry ??
			createClineWatcherRegistry({
				createRuntimeSetup: options.createRuntimeSetup ?? createClineRuntimeSetup,
			});
		this.sessionRuntime = createSessionRuntime({
			onTaskEvent: (taskId: string, event: unknown) => {
				this.handleTaskEvent(taskId, event);
			},
			resolveClineLaunchConfig: options.resolveClineLaunchConfig,
			// B-4.8: when a start request is reconstructed from the durable
			// session record after a process restart, the workspace services
			// (rules, tool approval) must come from the live per-workspace
			// runtime setup — the same lease path startTaskSession uses.
			resolveWorkspaceRuntime: async ({ taskId, cwd, rebuildSystemPromptForProvider }) => {
				const runtimeSetup = await this.ensureRuntimeSetup(cwd);
				let systemPrompt: string | undefined;
				if (rebuildSystemPromptForProvider) {
					systemPrompt = await resolveClineSdkSystemPrompt({
						cwd,
						providerId: rebuildSystemPromptForProvider,
						rules: runtimeSetup.loadRules(),
						includePublicationGuidance: isPublicationCapableSessionId(taskId),
					});
					const appended = resolveHomeAgentAppendSystemPrompt(taskId);
					if (appended) systemPrompt = `${systemPrompt}\n\n${appended}`;
					const taskAgentAppend = await resolveTaskAgentSystemPromptAppend(taskId);
					systemPrompt = appendSystemPrompt(systemPrompt ?? "", taskAgentAppend);
				}
				return {
					systemPrompt,
					userInstructionService: runtimeSetup.userInstructionService,
					requestToolApproval: runtimeSetup.requestToolApproval,
				};
			},
			// B-10.4: budget compactions (SDK compact callback in hub mode,
			// beforeModel hook in local mode) become durable diagnostics
			// events; overflow recovery records its own event (below).
			onCompactionObserved: (taskId, info) => {
				this.recordCompactionEvent(taskId, "proactive", info);
			},
		});
		this.messageRepository = createMessageRepository();
	}

	/**
	 * B-10.4: record a compaction event. The in-memory latest event is always
	 * updated; the durable copy (fire-and-forget) is written for every overflow
	 * recovery and at most once per COMPACTION_EVENT_PERSIST_INTERVAL_MS for
	 * repeated proactive compactions. The event is diagnostic-only: a failed
	 * write must never affect the session, and missing events simply read back
	 * as `lastCompaction: null`.
	 */
	private recordCompactionEvent(
		taskId: string,
		trigger: RuntimeClineContextCompactionEvent["trigger"],
		info: { messagesBefore: number; messagesAfter: number; tokensBefore: number; tokensAfter: number },
	): void {
		const event: RuntimeClineContextCompactionEvent = {
			at: new Date().toISOString(),
			trigger,
			tokensBefore: Math.max(0, Math.round(info.tokensBefore)),
			tokensAfter: Math.max(0, Math.round(info.tokensAfter)),
			messagesBefore: Math.max(0, Math.round(info.messagesBefore)),
			messagesAfter: Math.max(0, Math.round(info.messagesAfter)),
		};
		this.latestCompactionByTaskId.set(taskId, event);
		const now = Date.now();
		const persistedAt = this.compactionPersistedAtByTaskId.get(taskId);
		if (
			trigger === "proactive" &&
			persistedAt !== undefined &&
			now - persistedAt < COMPACTION_EVENT_PERSIST_INTERVAL_MS
		) {
			return;
		}
		this.compactionPersistedAtByTaskId.set(taskId, now);
		void recordTaskCompactionEvent(taskId, event).catch(() => {
			// Intentionally swallowed (see above).
		});
	}

	private invalidatePendingTaskTurns(taskId: string): void {
		this.turnGenerationByTaskId.set(taskId, (this.turnGenerationByTaskId.get(taskId) ?? 0) + 1);
	}

	private enqueueTaskTurn<T>(taskId: string, run: () => Promise<T>): Promise<T> {
		const previous = this.turnDispatchByTaskId.get(taskId) ?? Promise.resolve();
		const result = previous.then(run);
		const settled = result.then(
			() => undefined,
			() => undefined,
		);
		this.turnDispatchByTaskId.set(taskId, settled);
		void settled.then(() => {
			if (this.turnDispatchByTaskId.get(taskId) === settled) {
				this.turnDispatchByTaskId.delete(taskId);
			}
		});
		return result;
	}

	onSummary(listener: (summary: RuntimeTaskSessionSummary) => void): () => void {
		return this.messageRepository.onSummary(listener);
	}

	onMessage(listener: (taskId: string, message: ClineTaskMessage) => void): () => void {
		return this.messageRepository.onMessage(listener);
	}

	private resolveProviderIdForTask(taskId: string): string {
		const cached = this.providerIdByTaskId.get(taskId);
		if (cached) {
			return cached;
		}
		// Fall back to the runtime's last-start-request for tasks rebound from persistence.
		const fromRuntime = this.sessionRuntime.getTaskProviderId(taskId);
		if (fromRuntime) {
			this.providerIdByTaskId.set(taskId, fromRuntime);
			return fromRuntime;
		}
		return SDK_DEFAULT_PROVIDER_ID;
	}

	private isClineProviderForTask(taskId: string): boolean {
		return this.resolveProviderIdForTask(taskId) === "cline";
	}

	private emitTaskFailure(
		taskId: string,
		entry: ClineTaskSessionEntry,
		context: "start" | "send",
		error: unknown,
	): void {
		const errorMessage = toErrorMessage(error);
		const creditLimitError = this.isClineProviderForTask(taskId) && isCreditLimitError(errorMessage);
		if (!creditLimitError) {
			const systemMessage = createMessage(
				taskId,
				"system",
				`Cline SDK ${context} failed: ${errorMessage}. Check the error above before retrying.`,
			);
			entry.messages.push(systemMessage);
			this.emitMessage(taskId, systemMessage);
		}
		clearActiveTurnState(entry);
		const errorSummary = updateSummary(entry, {
			state: "awaiting_review",
			reviewReason: "error",
			lastOutputAt: now(),
			lastHookAt: now(),
			warningMessage: creditLimitError ? null : errorMessage,
			latestHookActivity: {
				activityText: `${context === "start" ? "Start" : "Send"} failed: ${errorMessage}`,
				toolName: null,
				toolInputSummary: null,
				finalMessage: errorMessage,
				hookEventName: "agent_error",
				notificationType: creditLimitError ? "credit_limit" : null,
				source: "cline-sdk",
			},
		});
		this.emitSummary(errorSummary);
	}

	/** SDK local hosts may resolve a failed run instead of rejecting send(). */
	private emitReturnedTaskFailure(
		taskId: string,
		entry: ClineTaskSessionEntry,
		context: "start" | "send",
		result: unknown,
	): boolean {
		if (!result || typeof result !== "object") return false;
		const failed =
			("finishReason" in result && result.finishReason === "error") ||
			("status" in result && result.status === "failed");
		if (!failed) return false;
		// Keep the precise error already reported by the event path, including credit-limit handling.
		if (entry.summary.reviewReason === "error") return true;
		const error = "error" in result ? result.error : undefined;
		const message =
			error instanceof Error
				? error.message
				: typeof error === "string"
					? error
					: (readAgentResultText(result) ?? "Cline SDK turn failed without an error event.");
		this.emitTaskFailure(taskId, entry, context, new Error(message));
		return true;
	}

	private async dispatchResolvedTaskInput(input: {
		taskId: string;
		prompt: string;
		mode?: RuntimeTaskSessionMode;
		images?: RuntimeTaskImage[];
		delivery?: "queue" | "steer";
		preparePrompt?: ClineTurnPreparation;
	}): Promise<{
		result: unknown;
		warnings?: string[];
	}> {
		if (this.sessionRuntime.getTaskSessionId(input.taskId)) {
			try {
				return {
					result: await this.sessionRuntime.sendTaskSessionInput(
						input.taskId,
						input.prompt,
						input.mode,
						input.images,
						input.delivery,
						input.preparePrompt,
					),
				};
			} catch (error) {
				// A failed SDK turn can leave a binding to a session the host no
				// longer owns. This rejection occurs before prompt delivery, so
				// restarting from the durable transcript is safe.
				if (!/^session not found(?::|$)/i.test(toErrorMessage(error))) {
					throw error;
				}
				await this.sessionRuntime.stopTaskSession(input.taskId).catch(() => null);
			}
		}

		if (isHomeAgentSessionId(input.taskId) && !this.sessionRuntime.canRestartTaskSession(input.taskId)) {
			throw new Error(`No previous Cline session config is available for task ${input.taskId}.`);
		}

		const persistedSnapshot = await this.sessionRuntime.readPersistedTaskSession(input.taskId);
		const restartedSession = await this.sessionRuntime.restartTaskSession({
			taskId: input.taskId,
			prompt: input.prompt,
			mode: input.mode,
			images: input.images,
			preparePrompt: input.preparePrompt,
			initialMessages: persistedSnapshot ? withoutFailedResend(persistedSnapshot.messages, input.prompt) : undefined,
		});
		return {
			result: restartedSession.result,
			warnings: restartedSession.warnings,
		};
	}

	/**
	 * B-3: safe bounded reactive context-overflow recovery for the send path.
	 *
	 * - B-3.1: `isContextOverflowError` classifies structured and nested
	 *   provider errors, not just `Error` messages.
	 * - B-3.2: the persisted transcript is compacted with the same
	 *   deterministic, token-budget-aware compactor the SDK compaction path
	 *   uses (the retired message-halving fallback is gone).
	 * - B-3.4: pauses with an actionable reason when the original task
	 *   requirements cannot fit the compaction target.
	 * - B-3.5: bounded by `contextRecoveryMaxAttempts`; each attempt
	 *   re-compacts the freshly read persisted transcript (which includes
	 *   the failed resend), so the restarted request only gets smaller.
	 * - B-3.6: a canceled turn is never revived by recovery, and the
	 *   restart reuses the full saved session config (B-2.8).
	 * - B-3.7: pauses with an actionable reason when the restart prompt +
	 *   system prompt + images alone exceed the effective input budget.
	 */
	private async retryAfterContextOverflow(input: {
		taskId: string;
		prompt: string;
		mode: RuntimeTaskSessionMode;
		images?: RuntimeTaskImage[];
		error: unknown;
	}): Promise<{ result: unknown; warnings?: string[] } | null> {
		if (!isContextOverflowError(input.error)) {
			return null;
		}
		const entry = this.messageRepository.getTaskEntry(input.taskId);
		if (!entry) {
			return null;
		}
		// B-3.6: a turn the user just canceled must not be revived by
		// recovery (cancelTaskTurn records the intent before the abort
		// surfaces).
		if (this.pendingTurnCancelTaskIds.has(input.taskId)) {
			return null;
		}

		// The request the restart will use — including after a Kanban process
		// restart, when it is reconstructed from the durable session record
		// (B-4.8) with the live context/compaction policy (B-2.8).
		const startRequest = await this.sessionRuntime.resolveRestartStartRequest(input.taskId).catch(() => null);
		if (!startRequest) {
			return null;
		}

		const reportedLimit = readReportedContextLimit(input.error);
		const configuredLimit = startRequest.compaction?.contextWindowTokens;
		const contextWindowCapTokens =
			reportedLimit !== null && typeof configuredLimit === "number"
				? Math.min(reportedLimit, configuredLimit)
				: reportedLimit;
		const baseLimit = contextWindowCapTokens ?? configuredLimit ?? null;
		const requestForAttempt = (attempt: number) => {
			// Keep the saved policy for errors without a provider ceiling. When
			// the provider supplies one, progressively lower it after a rejected retry.
			const limit =
				reportedLimit !== null && baseLimit !== null
					? Math.max(256, Math.floor(baseLimit * (1 - (attempt - 1) * 0.05)))
					: null;
			return {
				limit,
				request: {
					...startRequest,
					...(limit !== null && startRequest.compaction
						? { compaction: { ...startRequest.compaction, contextWindowTokens: limit } }
						: {}),
				},
			};
		};
		const firstAttempt = requestForAttempt(1);

		// B-3.7: the restart prompt is pinned material — if system prompt +
		// prompt + images alone exceed the effective input budget, no amount
		// of history compaction can make this turn fit.
		const budget = evaluateClineContextRecoveryBudget({
			contextWindowTokens: firstAttempt.request.compaction?.contextWindowTokens,
			reserveTokens: firstAttempt.request.compaction?.reserveTokens,
			safetyMarginTokens: startRequest.compactionSafetyMarginTokens,
			systemPrompt: startRequest.systemPrompt,
			prompt: input.prompt,
			images: input.images,
		});
		if (budget.checked && !budget.fits) {
			throw new Error(
				budget.reason ?? "Context overflow recovery cannot fit this turn within the effective context budget.",
			);
		}

		for (let attempt = 1; attempt <= this.contextRecoveryMaxAttempts; attempt += 1) {
			const { limit, request: recoveryRequest } = requestForAttempt(attempt);
			try {
				const persistedSnapshot = await this.sessionRuntime
					.readPersistedTaskSession(input.taskId)
					.catch(() => null);
				const persistedMessages = persistedSnapshot?.messages ?? [];
				// B-3.5: never resend over a tool call whose completion is unknown.
				const unresolvedToolCalls = findClineUnresolvedToolCalls(persistedMessages);
				if (unresolvedToolCalls.length > 0) {
					throw new Error(describeClineUnresolvedToolCalls(unresolvedToolCalls));
				}
				const history = withoutFailedResend(persistedMessages, input.prompt);
				const compacted = this.compactTranscriptForRecovery(recoveryRequest, history);
				// B-10.4: overflow recovery compaction is the "overflow"
				// trigger class (budget compactions report "proactive").
				if (compacted.changed) {
					this.recordCompactionEvent(input.taskId, "overflow", {
						messagesBefore: history.length,
						messagesAfter: compacted.messages.length,
						tokensBefore: compacted.tokensBefore,
						tokensAfter: compacted.tokensAfter,
					});
				}
				const messages = compacted.messages;
				this.pendingContextOverflowByTaskId.delete(input.taskId);
				await this.sessionRuntime.abortTaskSession(input.taskId).catch((error: unknown) => {
					if (!/^session not found(?::|$)/i.test(toErrorMessage(error))) {
						throw error;
					}
				});
				// The previous overflow belongs to the failed session. Report the
				// replacement turn as active before awaiting its model call; a
				// later retry error or terminal event will update the summary.
				this.emitSummary(
					updateSummary(entry, {
						state: "running",
						reviewReason: null,
						warningMessage: null,
						lastOutputAt: now(),
					}),
				);
				const restartedSession = await this.sessionRuntime.restartTaskSession({
					taskId: input.taskId,
					prompt: input.prompt,
					mode: input.mode,
					images: input.images,
					initialMessages: messages,
					contextWindowCapTokens: limit ?? undefined,
				});
				// A resumed SDK turn can fail by resolving to error text or by
				// emitting a terminal event without rejecting the send promise.
				const restartOverflow =
					returnedContextOverflow(restartedSession.result) ??
					this.pendingContextOverflowByTaskId.get(input.taskId);
				if (restartOverflow) {
					throw new Error(restartOverflow);
				}
				return {
					result: restartedSession.result,
					warnings: restartedSession.warnings,
				};
			} catch (recoveryError) {
				if (!isContextOverflowError(recoveryError)) {
					// Budget/requirements pauses (and any non-overflow
					// failure) surface immediately; only a repeat overflow
					// re-enters the bounded retry loop.
					throw recoveryError;
				}
				if (attempt >= this.contextRecoveryMaxAttempts) {
					throw new Error(
						`Context overflow recovery failed after ${this.contextRecoveryMaxAttempts} attempt${
							this.contextRecoveryMaxAttempts === 1 ? "" : "s"
						}: the conversation still exceeds the context window after compaction. Reduce the conversation or task size, or use a model with a larger context window.`,
					);
				}
				// The compacted transcript still overflowed — the next
				// attempt re-reads the persisted transcript (now including
				// this failed resend) and compacts it again.
			}
		}
		return null;
	}

	/**
	 * B-3.2/B-3.4: compacts the persisted transcript to the calibrated
	 * compaction target using the same deterministic compactor the B-2.5
	 * beforeModel hook / SDK compact callback use, after verifying the
	 * original task requirements can survive compaction.
	 */
	private compactTranscriptForRecovery(
		startRequest: ClineSessionRestartStartRequest,
		persistedMessages: ClineSdkPersistedMessage[],
	): CompactClineConversationMessagesResult {
		const compaction = startRequest.compaction;
		if (
			!compaction ||
			typeof compaction.contextWindowTokens !== "number" ||
			!Number.isFinite(compaction.contextWindowTokens) ||
			compaction.contextWindowTokens <= 0
		) {
			// No known context window: there is no target to compact to, and
			// resending the same transcript can only overflow again.
			throw new Error(
				"Context overflow recovery cannot compact this conversation: the model's context window is unknown. Set a context budget for the model in the runtime settings, then retry.",
			);
		}
		const calibration = calibrateClineCompactionConfig({
			config: compaction,
			systemPrompt: startRequest.systemPrompt,
			providerId: startRequest.providerId,
			extraTools: [],
			safetyMarginTokens: startRequest.compactionSafetyMarginTokens,
		});
		const targetTokens = calibration.breakdown?.triggerTokens;
		if (typeof targetTokens !== "number" || targetTokens <= 0) {
			throw new Error(
				"Context overflow recovery cannot compact this conversation: no usable compaction target could be derived from the context budget.",
			);
		}
		const requirements = evaluateClineRecoveryRequirements({
			messages: persistedMessages,
			targetTokens,
		});
		if (requirements.checked && !requirements.fits) {
			throw new Error(requirements.reason ?? "Original task requirements exceed the compaction target.");
		}
		const compacted = compactClineConversationMessages(persistedMessages, targetTokens);
		return compacted;
	}

	async hasRecoverableTaskSession(taskId: string): Promise<boolean> {
		if (this.sessionRuntime.getTaskSessionId(taskId) || this.sessionRuntime.canRestartTaskSession(taskId)) {
			return true;
		}
		return (await this.sessionRuntime.readPersistedTaskSession(taskId)) !== null;
	}

	async startTaskSession(request: StartClineTaskSessionRequest): Promise<RuntimeTaskSessionSummary> {
		if (this.resettingTaskIds.has(request.taskId)) throw new Error("Task is returning to Backlog.");
		const existing = this.messageRepository.getTaskEntry(request.taskId);
		if (
			!request.resumeFromTrash &&
			!request.resumeFromPersistence &&
			existing &&
			(existing.summary.state === "running" || existing.summary.state === "awaiting_review")
		) {
			return cloneSummary(existing.summary);
		}

		this.invalidatePendingTaskTurns(request.taskId);
		const providerId = request.providerId?.trim().toLowerCase() || SDK_DEFAULT_PROVIDER_ID;
		this.providerIdByTaskId.set(request.taskId, providerId);
		const modelId = request.modelId?.trim() || SDK_DEFAULT_MODEL_ID;
		const resolvedMode: RuntimeTaskSessionMode = request.startInPlanMode ? "act" : (request.mode ?? "act");
		const normalizedPrompt = request.prompt.trim();
		const hasRequestImages = Boolean(request.images && request.images.length > 0);
		const initialState = request.resumeFromTrash
			? "awaiting_review"
			: normalizedPrompt.length > 0 || hasRequestImages
				? "running"
				: "idle";
		const initialReviewReason = request.resumeFromTrash ? "attention" : null;
		const shouldHydratePersistedHistory = request.resumeFromTrash || request.resumeFromPersistence;
		const persistedResumeSnapshot = shouldHydratePersistedHistory
			? await this.sessionRuntime.readPersistedTaskSession(request.taskId).catch(() => null)
			: null;

		const entry = persistedResumeSnapshot
			? createTaskEntryFromPersistedSession(request.taskId, persistedResumeSnapshot.messages, {
					state: initialState,
					mode: resolvedMode,
					workspacePath: request.cwd,
					startedAt: now(),
					lastOutputAt: now(),
					reviewReason: initialReviewReason,
				})
			: ({
					summary: {
						...createDefaultSummary(request.taskId),
						state: initialState,
						mode: resolvedMode,
						workspacePath: request.cwd,
						startedAt: now(),
						lastOutputAt: now(),
						reviewReason: initialReviewReason,
					},
					messages: [],
					activeAssistantMessageId: null,
					activeReasoningMessageId: null,
					toolMessageIdByToolCallId: new Map<string, string>(),
					toolInputByToolCallId: new Map<string, unknown>(),
				} satisfies ClineTaskSessionEntry);
		this.messageRepository.setTaskEntry(request.taskId, entry);
		this.pendingTurnCancelTaskIds.delete(request.taskId);

		if (!request.resumeFromTrash && (normalizedPrompt.length > 0 || hasRequestImages)) {
			const message = createMessage(request.taskId, "user", normalizedPrompt, request.images);
			entry.messages.push(message);
			this.emitMessage(request.taskId, message);
			const runningSummary = updateSummary(entry, {
				state: "running",
				reviewReason: null,
				lastOutputAt: now(),
				lastHookAt: now(),
				latestHookActivity: {
					activityText: "Agent active",
					toolName: null,
					toolInputSummary: null,
					finalMessage: null,
					hookEventName: "turn_start",
					notificationType: null,
					source: "cline-sdk",
				},
			});
			this.emitSummary(runningSummary);
		}
		this.emitSummary(entry.summary);

		const startGeneration = this.turnGenerationByTaskId.get(request.taskId) ?? 0;
		void this.enqueueTaskTurn(request.taskId, async () => {
			const assistantCountBeforeStart = entry.messages.filter((message) => message.role === "assistant").length;
			try {
				const runtimeSetup = await this.ensureRuntimeSetup(request.cwd);
				const runtimePrompt = runtimeSetup.resolvePrompt(
					buildClineStartPrompt(request.prompt, request.startInPlanMode),
				);
				let systemPrompt =
					request.systemPrompt?.trim() ||
					(await resolveClineSdkSystemPrompt({
						cwd: request.cwd,
						providerId,
						rules: runtimeSetup.loadRules(),
						includePublicationGuidance: isPublicationCapableSessionId(request.taskId),
					}));
				const appendedSystemPrompt = resolveHomeAgentAppendSystemPrompt(request.taskId);
				if (appendedSystemPrompt) {
					systemPrompt = `${systemPrompt}\n\n${appendedSystemPrompt}`;
				}
				const taskAgentAppend = await resolveTaskAgentSystemPromptAppend(request.taskId);
				systemPrompt = appendSystemPrompt(systemPrompt, taskAgentAppend);

				const runtimeStartRequest: StartClineSessionRuntimeRequest = {
					taskId: request.taskId,
					cwd: request.cwd,
					prompt: runtimePrompt,
					taskTitle: request.taskTitle,
					initialMessages: persistedResumeSnapshot?.messages ?? request.initialMessages,
					images: request.images,
					providerId,
					modelId,
					mode: resolvedMode,
					apiKey: request.apiKey,
					baseUrl: request.baseUrl,
					reasoningEffort: request.reasoningEffort,
					systemPrompt,
					userInstructionService: runtimeSetup.userInstructionService,
					requestToolApproval: request.wrapToolApproval
						? request.wrapToolApproval(runtimeSetup.requestToolApproval)
						: runtimeSetup.requestToolApproval,
					contextWindowTokens: request.contextWindowTokens,
					contextWindowSource: request.contextWindowSource,
					compaction: request.compaction,
					compactionSafetyMarginTokens: request.compactionSafetyMarginTokens,
				};
				if ((this.turnGenerationByTaskId.get(request.taskId) ?? 0) !== startGeneration) return;
				const startResult = await this.sessionRuntime.startTaskSession(runtimeStartRequest);
				if (this.emitReturnedTaskFailure(request.taskId, entry, "start", startResult.result)) return;
				if ((this.turnGenerationByTaskId.get(request.taskId) ?? 0) !== startGeneration) return;
				const warningMessage = formatStartWarnings(startResult.warnings);
				if (warningMessage) {
					this.emitSummary(
						updateSummary(entry, {
							warningMessage,
						}),
					);
				}

				const initialAgentText = readAgentResultText(startResult.result);
				if (initialAgentText) {
					const assistantCountAfterStart = entry.messages.filter((message) => message.role === "assistant").length;
					if (assistantCountAfterStart > assistantCountBeforeStart) {
						return;
					}
					const agentMessage =
						setOrCreateAssistantMessage(entry, request.taskId, initialAgentText) ??
						createAssistantMessage(entry, request.taskId, initialAgentText);
					this.emitMessage(request.taskId, agentMessage);
				}
			} catch (error) {
				if ((this.turnGenerationByTaskId.get(request.taskId) ?? 0) === startGeneration) {
					this.emitTaskFailure(request.taskId, entry, "start", error);
				}
			}
		});

		return cloneSummary(entry.summary);
	}

	async resetUnstartedQueuedTask(
		taskId: string,
		reset: (withdraw: () => Promise<boolean>) => Promise<void>,
	): Promise<void> {
		const entry = this.messageRepository.getTaskEntry(taskId);
		if (
			this.resettingTaskIds.has(taskId) ||
			!entry ||
			entry.summary.state !== "running" ||
			entry.summary.latestHookActivity?.canReturnToBacklog !== true
		) {
			throw new Error("Only a queued task with no prior execution can return to Backlog.");
		}
		this.resettingTaskIds.add(taskId);
		let withdrawn = false;
		try {
			if (
				this.sessionRuntime.canRestartTaskSession(taskId) ||
				(await this.sessionRuntime.readPersistedTaskSession(taskId))
			) {
				throw new Error("This task has prior execution and cannot return to Backlog.");
			}
			await reset(async () => {
				if (!this.sessionRuntime.cancelQueuedUnstartedTask(taskId)) return false;
				withdrawn = true;
				this.invalidatePendingTaskTurns(taskId);
				await this.turnDispatchByTaskId.get(taskId);
				return true;
			});
			if (!withdrawn) throw new Error("Queued turn was not withdrawn.");
			this.providerIdByTaskId.delete(taskId);
			this.messageRepository.forgetTask(taskId);
			this.emitSummary(createDefaultSummary(taskId));
		} catch (error) {
			if (withdrawn) {
				this.emitSummary(
					updateSummary(entry, {
						state: "interrupted",
						reviewReason: "interrupted",
						latestHookActivity: null,
						warningMessage: `Return to Backlog failed: ${toErrorMessage(error)}`,
					}),
				);
			}
			throw error;
		} finally {
			this.resettingTaskIds.delete(taskId);
		}
	}

	async stopTaskSession(taskId: string): Promise<RuntimeTaskSessionSummary | null> {
		let entry = this.messageRepository.getTaskEntry(taskId);
		if (!entry) {
			// Runtime restarts can clear in-memory task entries while the SDK still has a persisted
			// session for this task. Rebind first so stop() can target that recovered session id.
			const reboundSummary = await this.rebindPersistedTaskSession(taskId);
			if (!reboundSummary) {
				return null;
			}
			entry = this.messageRepository.getTaskEntry(taskId);
			if (!entry) {
				return reboundSummary;
			}
		}
		this.invalidatePendingTaskTurns(taskId);
		this.pendingTurnCancelTaskIds.delete(taskId);
		await this.sessionRuntime.stopTaskSession(taskId).catch(() => null);
		if (entry.summary.state === "idle") {
			return cloneSummary(entry.summary);
		}
		const summary = updateSummary(entry, {
			state: "interrupted",
			reviewReason: "interrupted",
			exitCode: null,
			lastOutputAt: now(),
		});
		this.emitSummary(summary);
		return summary;
	}

	async abortTaskSession(taskId: string): Promise<RuntimeTaskSessionSummary | null> {
		const entry = this.messageRepository.getTaskEntry(taskId);
		if (!entry) {
			return null;
		}
		this.invalidatePendingTaskTurns(taskId);
		this.pendingTurnCancelTaskIds.delete(taskId);
		await this.sessionRuntime.abortTaskSession(taskId).catch(() => null);
		const summary = updateSummary(entry, {
			state: "interrupted",
			reviewReason: "interrupted",
			exitCode: null,
			lastOutputAt: now(),
		});
		this.emitSummary(summary);
		return summary;
	}

	async cancelTaskTurn(taskId: string): Promise<RuntimeTaskSessionSummary | null> {
		const entry = this.messageRepository.getTaskEntry(taskId);
		if (!entry) {
			return null;
		}
		if (entry.summary.state !== "running") {
			// Pause is idempotent: return the owner's stopped state so a stale
			// client can reconcile without losing a completed turn or its history.
			const summary = updateSummary(entry, {});
			this.emitSummary(summary);
			return summary;
		}
		this.invalidatePendingTaskTurns(taskId);
		this.pendingTurnCancelTaskIds.add(taskId);
		await this.sessionRuntime.abortTaskSession(taskId).catch(() => null);
		clearActiveTurnState(entry);
		const summary = updateSummary(entry, {
			state: "idle",
			reviewReason: null,
			exitCode: null,
			lastOutputAt: now(),
			lastHookAt: now(),
			latestHookActivity: {
				activityText: "Turn canceled",
				toolName: null,
				toolInputSummary: null,
				finalMessage: null,
				hookEventName: "turn_canceled",
				notificationType: null,
				source: "cline-sdk",
			},
		});
		this.emitSummary(summary);
		return summary;
	}

	async sendTaskSessionInput(
		taskId: string,
		text: string,
		mode?: RuntimeTaskSessionMode,
		images?: RuntimeTaskImage[],
		preparePrompt?: ClineTurnPreparation,
	): Promise<RuntimeTaskSessionSummary | null> {
		if (this.resettingTaskIds.has(taskId)) throw new Error("Task is returning to Backlog.");
		const entry = this.messageRepository.getTaskEntry(taskId);
		if (!entry) {
			return null;
		}
		// B-5: an interrupted task keeps its card in place (it is no longer
		// discarded to Trash and restored from there), so a new message must be
		// able to resume it; with no live SDK session the dispatch below
		// restarts from the durable session record, as it does for "failed".
		if (
			entry.summary.state !== "running" &&
			entry.summary.state !== "awaiting_review" &&
			entry.summary.state !== "idle" &&
			entry.summary.state !== "failed" &&
			entry.summary.state !== "interrupted"
		) {
			return null;
		}
		const normalized = text.trim();
		const hasImages = Boolean(images && images.length > 0);
		const effectiveMode: RuntimeTaskSessionMode = mode ?? entry.summary.mode ?? "act";
		if (normalized.length === 0 && !hasImages) {
			return null;
		}
		if (!this.sessionRuntime.getTaskSessionId(taskId)) {
			if (isHomeAgentSessionId(taskId) && !this.sessionRuntime.canRestartTaskSession(taskId)) {
				return null;
			}
		}
		{
			preparePrompt?.onQueued?.();
			const message = createMessage(taskId, "user", normalized, images);
			entry.messages.push(message);
			this.emitMessage(taskId, message);
			clearActiveTurnState(entry);
			const queueDelivery = entry.summary.state === "running";
			const waitingSummary = updateSummary(entry, {
				state: "running",
				mode: effectiveMode,
				reviewReason: null,
				warningMessage: null,
				lastOutputAt: now(),
				lastHookAt: now(),
				latestHookActivity: {
					activityText: "Agent active",
					toolName: null,
					toolInputSummary: null,
					finalMessage: null,
					hookEventName: "turn_start",
					notificationType: null,
					source: "cline-sdk",
				},
			});
			this.emitSummary(waitingSummary);
			const turnGeneration = this.turnGenerationByTaskId.get(taskId) ?? 0;
			let assistantCountBeforeSend = 0;
			let outcome: ClineTurnOutcome = { status: "completed" };
			void this.enqueueTaskTurn(taskId, () =>
				this.ensureRuntimeSetup(entry.summary.workspacePath ?? "")
					.then(async (runtimeSetup) => {
						if ((this.turnGenerationByTaskId.get(taskId) ?? 0) !== turnGeneration) {
							return { result: null };
						}
						this.pendingTurnCancelTaskIds.delete(taskId);
						this.pendingContextOverflowByTaskId.delete(taskId);
						this.emitSummary(
							updateSummary(entry, {
								state: "running",
								reviewReason: null,
								warningMessage: null,
								lastOutputAt: now(),
							}),
						);
						assistantCountBeforeSend = entry.messages.filter((message) => message.role === "assistant").length;
						let resolvedPrompt = runtimeSetup.resolvePrompt(normalized);
						const prepare: ClineTurnPreparation | undefined = preparePrompt
							? async (context) => {
									const text = await preparePrompt(context);
									message.content =
										text ?? "Automatic PR repair skipped before execution: its prerequisites changed.";
									this.emitMessage(taskId, message);
									if (text === null) return null;
									resolvedPrompt = runtimeSetup.resolvePrompt(text);
									return resolvedPrompt;
								}
							: undefined;
						try {
							let result: { result: unknown; warnings?: string[] };
							try {
								result = await this.dispatchResolvedTaskInput({
									taskId,
									prompt: resolvedPrompt,
									mode: effectiveMode,
									images,
									delivery: queueDelivery ? "queue" : undefined,
									preparePrompt: prepare,
								});
								const returnedOverflow = returnedContextOverflow(result.result);
								if (returnedOverflow) {
									throw new Error(returnedOverflow);
								}
							} catch (error) {
								const recovered = await this.retryAfterContextOverflow({
									taskId,
									prompt: resolvedPrompt,
									mode: effectiveMode,
									images,
									error,
								});
								if (recovered) {
									return recovered;
								}
								throw error;
							}
							const eventError = this.pendingContextOverflowByTaskId.get(taskId);
							if (eventError) {
								const recovered = await this.retryAfterContextOverflow({
									taskId,
									prompt: resolvedPrompt,
									mode: effectiveMode,
									images,
									error: eventError,
								});
								if (recovered) {
									return recovered;
								}
								throw new Error(
									"Context overflow recovery could not restart this task. Check its context settings and worktree before retrying.",
								);
							}
							return result;
						} finally {
							this.pendingContextOverflowByTaskId.delete(taskId);
						}
					})
					.then(({ result, warnings }) => {
						if ((this.turnGenerationByTaskId.get(taskId) ?? 0) !== turnGeneration) {
							outcome = { status: "canceled", error: "The queued turn was canceled or superseded." };
							return;
						}
						if (result === CLINE_TURN_SKIPPED) {
							outcome = { status: "skipped" };
							this.emitSummary(updateSummary(entry, { state: "idle", reviewReason: null, lastOutputAt: now() }));
							return;
						}
						const returnedFailure = this.emitReturnedTaskFailure(taskId, entry, "send", result);
						if (returnedFailure || entry.summary.reviewReason === "error") {
							outcome = {
								status: "failed",
								error: entry.summary.warningMessage ?? "The repair turn ended with an error.",
							};
						}
						if (returnedFailure) return;
						const warningMessage = formatStartWarnings(warnings);
						if (warningMessage) {
							this.emitSummary(
								updateSummary(entry, {
									warningMessage,
								}),
							);
						}
						const agentText = readAgentResultText(result);
						if (agentText) {
							const assistantCountAfterSend = entry.messages.filter(
								(message) => message.role === "assistant",
							).length;
							if (assistantCountAfterSend > assistantCountBeforeSend) {
								return;
							}
							const agentMessage =
								setOrCreateAssistantMessage(entry, taskId, agentText) ??
								createAssistantMessage(entry, taskId, agentText);
							this.emitMessage(taskId, agentMessage);
						}
					})
					.catch((error: unknown) => {
						const isCurrentTurn = (this.turnGenerationByTaskId.get(taskId) ?? 0) === turnGeneration;
						outcome = {
							status: isCurrentTurn ? "failed" : "canceled",
							error: error instanceof Error ? error.message : String(error),
						};
						if (isCurrentTurn) {
							this.emitTaskFailure(taskId, entry, "send", error);
						}
					})
					.finally(async () => {
						try {
							await preparePrompt?.onSettled?.(outcome);
						} catch (error) {
							process.stderr.write(
								`[cline-task-session] Could not settle automatic turn for ${taskId}: ${String(error)}\n`,
							);
						}
					}),
			);
		}
		const summary = updateSummary(entry, {
			state: "running",
			mode: effectiveMode,
			reviewReason: null,
			lastOutputAt: now(),
		});
		this.emitSummary(summary);
		return summary;
	}

	async reloadTaskSession(taskId: string): Promise<RuntimeTaskSessionSummary | null> {
		let entry = this.messageRepository.getTaskEntry(taskId);
		if (!entry) {
			const reboundSummary = await this.rebindPersistedTaskSession(taskId);
			if (!reboundSummary) {
				return null;
			}
			entry = this.messageRepository.getTaskEntry(taskId);
			if (!entry) {
				return reboundSummary;
			}
		}

		this.invalidatePendingTaskTurns(taskId);
		this.pendingTurnCancelTaskIds.delete(taskId);
		await this.sessionRuntime.stopTaskSession(taskId).catch(() => null);
		clearActiveTurnState(entry);

		const effectiveMode: RuntimeTaskSessionMode = entry.summary.mode ?? "act";
		if (!this.sessionRuntime.getTaskSessionId(taskId)) {
			if (isHomeAgentSessionId(taskId) && !this.sessionRuntime.canRestartTaskSession(taskId)) {
				return null;
			}
		}
		try {
			const { warnings } = await this.dispatchResolvedTaskInput({
				taskId,
				prompt: "",
				mode: effectiveMode,
			});
			const warningMessage = formatStartWarnings(warnings);
			const summary = updateSummary(entry, {
				state: "idle",
				mode: effectiveMode,
				reviewReason: null,
				warningMessage: warningMessage ?? null,
				lastOutputAt: now(),
			});
			this.emitSummary(summary);
			return cloneSummary(summary);
		} catch (error) {
			this.emitTaskFailure(taskId, entry, "start", error);
			return cloneSummary(entry.summary);
		}
	}

	async clearTaskSession(taskId: string): Promise<RuntimeTaskSessionSummary | null> {
		const existingEntry = this.messageRepository.getTaskEntry(taskId);
		this.invalidatePendingTaskTurns(taskId);
		this.pendingTurnCancelTaskIds.delete(taskId);
		this.providerIdByTaskId.delete(taskId);
		await this.sessionRuntime.clearTaskSessions(taskId).catch(() => undefined);
		this.messageRepository.clearHydratedTaskMessages(taskId);
		if (!existingEntry) {
			return null;
		}

		const clearedEntry: ClineTaskSessionEntry = {
			summary: {
				...createDefaultSummary(taskId),
				mode: existingEntry.summary.mode,
				workspacePath: existingEntry.summary.workspacePath,
			},
			messages: [],
			activeAssistantMessageId: null,
			activeReasoningMessageId: null,
			toolMessageIdByToolCallId: new Map<string, string>(),
			toolInputByToolCallId: new Map<string, unknown>(),
		};
		this.messageRepository.setTaskEntry(taskId, clearedEntry);
		this.emitSummary(clearedEntry.summary);
		return cloneSummary(clearedEntry.summary);
	}

	async rebindPersistedTaskSession(taskId: string): Promise<RuntimeTaskSessionSummary | null> {
		const existingEntry = this.messageRepository.getTaskEntry(taskId);
		if (existingEntry && existingEntry.summary.state !== "failed") {
			return cloneSummary(existingEntry.summary);
		}
		const snapshot = await this.sessionRuntime.readPersistedTaskSession(taskId);
		if (!snapshot) {
			return existingEntry ? cloneSummary(existingEntry.summary) : null;
		}
		const startedAt = Date.parse(snapshot.record.startedAt);
		const updatedAt = Date.parse(snapshot.record.updatedAt || snapshot.record.startedAt);
		const persistedCwd = typeof snapshot.record.cwd === "string" ? snapshot.record.cwd.trim() : "";
		const persistedWorkspaceRoot =
			typeof snapshot.record.workspaceRoot === "string" ? snapshot.record.workspaceRoot.trim() : "";
		const reboundState = existingEntry?.summary.state === "failed" ? "failed" : "awaiting_review";
		const reboundReviewReason = existingEntry?.summary.state === "failed" ? "error" : "attention";
		const entry = createTaskEntryFromPersistedSession(taskId, snapshot.messages, {
			agentId: "cline",
			state: reboundState,
			mode: existingEntry?.summary.mode ?? null,
			reviewReason: reboundReviewReason,
			workspacePath: persistedCwd || persistedWorkspaceRoot || null,
			startedAt: Number.isFinite(startedAt) ? startedAt : null,
			lastOutputAt: Number.isFinite(updatedAt) ? updatedAt : null,
			warningMessage: existingEntry?.summary.warningMessage ?? null,
			latestHookActivity: existingEntry?.summary.latestHookActivity ?? null,
			latestTurnCheckpoint: existingEntry?.summary.latestTurnCheckpoint ?? null,
			previousTurnCheckpoint: existingEntry?.summary.previousTurnCheckpoint ?? null,
		});
		this.messageRepository.setTaskEntry(taskId, entry);
		return cloneSummary(entry.summary);
	}

	getSummary(taskId: string): RuntimeTaskSessionSummary | null {
		return this.messageRepository.getSummary(taskId);
	}

	listSummaries(): RuntimeTaskSessionSummary[] {
		return this.messageRepository.listSummaries();
	}

	listMessages(taskId: string): ClineTaskMessage[] {
		return this.messageRepository.listMessages(taskId);
	}

	async listSlashCommands(workspacePath: string): Promise<ClineSdkSlashCommand[]> {
		const runtimeSetup = await this.ensureRuntimeSetup(workspacePath);
		await Promise.all([
			runtimeSetup.userInstructionService.refreshType("skill"),
			runtimeSetup.userInstructionService.refreshType("workflow"),
		]);
		return listClineSdkWorkflowSlashCommands(runtimeSetup.userInstructionService);
	}

	async loadTaskSessionMessages(taskId: string): Promise<ClineTaskMessage[]> {
		return await this.messageRepository.hydrateTaskMessages(taskId, async () => {
			return await this.sessionRuntime.readPersistedTaskSession(taskId);
		});
	}

	/**
	 * B-10.4: context snapshot for diagnostics. Live in-memory messages win;
	 * after a Kanban restart the durable transcript is read instead. Returns
	 * null only when the task has no session at all (no live entry and no
	 * persisted session) — an existing but empty transcript still reports.
	 */
	async getTaskContextSnapshot(taskId: string) {
		const hasLiveEntry = Boolean(this.messageRepository.getTaskEntry(taskId));
		let persisted: ClinePersistedTaskSessionSnapshot | null = null;
		if (!hasLiveEntry) {
			persisted = await this.sessionRuntime.readPersistedTaskSession(taskId).catch(() => null);
			if (!persisted) {
				return null;
			}
		}
		const messages = await this.messageRepository.hydrateTaskMessages(taskId, async () => persisted).catch(() => []);
		const lastCompaction = this.latestCompactionByTaskId.get(taskId) ?? (await readTaskCompactionEvent(taskId));
		return { messages, lastCompaction };
	}

	/**
	 * DIAG-2 (2a): read-only export snapshot of every session this task owns.
	 * The default ownership filter is the workspace repo path plus the task's
	 * worktree path (home agent sessions run directly in the repo checkout).
	 * For the currently bound session, the live in-memory tail beyond the
	 * durable transcript is attached (Decision 4). Building the snapshot never
	 * pauses, clears, or mutates task state.
	 */
	async getTaskExportSnapshot(
		taskId: string,
		options?: ClineTaskExportSnapshotOptions,
	): Promise<ClineTaskExportSnapshot | null> {
		const snapshot = await this.sessionRuntime.getTaskExportSnapshot(taskId, {
			ownerPaths: options?.ownerPaths ?? (await this.resolveDefaultExportOwnerPaths(taskId)),
			sessionIdPrefix: options?.sessionIdPrefix,
		});
		if (!snapshot) {
			return null;
		}
		const entry = this.messageRepository.getTaskEntry(taskId);
		const boundSessionId = this.sessionRuntime.getTaskSessionId(taskId);
		if (entry && boundSessionId) {
			const segment = snapshot.segments.find((candidate) => candidate.header.sessionId === boundSessionId);
			if (segment) {
				// Decision 5: keep the available live evidence even when the
				// durable transcript could not be read — the segment's
				// readError and unavailable status still report the gap.
				const liveTail = buildSessionExportLiveTail(segment.messages, entry.messages);
				if (liveTail) {
					segment.liveTail = liveTail;
				}
			}
		}
		return snapshot;
	}

	/**
	 * Default ownership filter for the export snapshot: the workspace repo
	 * path plus the task worktree path. Home agent sessions run directly in
	 * the repo checkout, so they are owned by the repo path alone. Returns
	 * undefined (no filtering) when no repo root is known.
	 */
	private async resolveDefaultExportOwnerPaths(taskId: string): Promise<string[] | undefined> {
		const workspacePath = this.options.workspacePath?.trim();
		if (!workspacePath) {
			return undefined;
		}
		if (isHomeAgentSessionId(taskId)) {
			return [workspacePath];
		}
		return [workspacePath, getTaskWorktreePath(workspacePath, taskId)];
	}

	applyTurnCheckpoint(taskId: string, checkpoint: RuntimeTaskTurnCheckpoint): RuntimeTaskSessionSummary | null {
		const summary = this.messageRepository.applyTurnCheckpoint(taskId, checkpoint);
		if (!summary) {
			return null;
		}
		this.emitSummary(summary);
		return summary;
	}

	async dispose(): Promise<void> {
		await this.sessionRuntime.dispose();
		this.pendingTurnCancelTaskIds.clear();
		this.turnDispatchByTaskId.clear();
		this.turnGenerationByTaskId.clear();
		this.latestCompactionByTaskId.clear();
		this.compactionPersistedAtByTaskId.clear();
		for (const leasePromise of this.runtimeSetupLeaseByWorkspacePath.values()) {
			try {
				const lease = await leasePromise;
				await lease.release();
			} catch {
				// Ignore runtime setup disposal failures.
			}
		}
		this.runtimeSetupLeaseByWorkspacePath.clear();
		this.messageRepository.dispose();
	}

	private emitSummary(summary: RuntimeTaskSessionSummary): void {
		this.messageRepository.emitSummary(summary);
	}

	private emitMessage(taskId: string, message: ClineTaskMessage): void {
		this.messageRepository.emitMessage(taskId, message);
	}

	private shouldCaptureReviewCheckpoint(
		previousSummary: RuntimeTaskSessionSummary,
		nextSummary: RuntimeTaskSessionSummary | null,
	): nextSummary is RuntimeTaskSessionSummary {
		if (!nextSummary) {
			return false;
		}
		if (isHomeAgentSessionId(nextSummary.taskId) || !nextSummary.workspacePath) {
			return false;
		}
		return previousSummary.state !== "awaiting_review" && nextSummary.state === "awaiting_review";
	}

	private captureReviewCheckpoint(taskId: string, summary: RuntimeTaskSessionSummary): void {
		const nextTurn = (summary.latestTurnCheckpoint?.turn ?? 0) + 1;
		const staleRef = summary.previousTurnCheckpoint?.ref ?? null;
		void captureTaskTurnCheckpoint({
			cwd: summary.workspacePath ?? ".",
			taskId,
			turn: nextTurn,
		})
			.then((checkpoint) => {
				const applied = this.applyTurnCheckpoint(taskId, checkpoint);
				// ER-08: the completed-turn signal. Fire-and-forget: a follow
				// resolution must never hold up checkpoint cleanup or fail it.
				this.options.onTurnCheckpointCaptured?.({
					taskId,
					previousCheckpoint: applied?.previousTurnCheckpoint ?? null,
					latestCheckpoint: checkpoint,
				});
				if (!staleRef) {
					return;
				}
				void deleteTaskTurnCheckpointRef({
					cwd: summary.workspacePath ?? ".",
					ref: staleRef,
				}).catch(() => {
					// Best effort cleanup only.
				});
			})
			.catch(() => {
				// Best effort checkpointing only.
			});
	}

	private async ensureRuntimeSetup(workspacePath: string): Promise<ClineRuntimeSetup> {
		const normalizedWorkspacePath = workspacePath.trim();
		let leasePromise = this.runtimeSetupLeaseByWorkspacePath.get(normalizedWorkspacePath);
		if (!leasePromise) {
			leasePromise = this.watcherRegistry.acquire(normalizedWorkspacePath);
			this.runtimeSetupLeaseByWorkspacePath.set(normalizedWorkspacePath, leasePromise);
		}
		const lease = await leasePromise;
		return lease.setup;
	}

	/**
	 * COMMENT-0: forwards one tool event to the publication-capture callback
	 * (implementation sessions only). The callback owns all state work; this
	 * wrapper guarantees the observer can never block, deny, or fail the
	 * observed tool.
	 */
	private capturePrPublicationToolEvent(
		taskId: string,
		phase: "started" | "finished",
		tool: {
			toolCallId: string | null;
			toolName: string | null;
			commands: string[];
			output: string | null;
			error: string | null;
		},
	): void {
		const callback = this.options.recordPrPublicationToolEvent;
		const workspacePath = this.options.workspacePath;
		if (!callback || !workspacePath) {
			return;
		}
		void callback({
			workspacePath,
			taskId,
			phase,
			toolCallId: tool.toolCallId,
			toolName: tool.toolName,
			commands: tool.commands,
			output: tool.output,
			error: tool.error,
		}).catch(() => {
			// Best-effort capture by contract; a failure pauses automation
			// inside the callback, never against the tool.
		});
	}

	private handleTaskEvent(taskId: string, event: unknown): void {
		const entry = this.messageRepository.getTaskEntry(taskId);
		if (!entry) {
			return;
		}
		const previousSummary = cloneSummary(entry.summary);
		let latestSummary: RuntimeTaskSessionSummary | null = null;
		applyClineSessionEvent({
			event,
			taskId,
			entry,
			pendingTurnCancelTaskIds: this.pendingTurnCancelTaskIds,
			isClineProvider: this.isClineProviderForTask(taskId),
			emitSummary: (summary: RuntimeTaskSessionSummary) => {
				latestSummary = summary;
				this.emitSummary(summary);
			},
			emitMessage: (taskIdFromEvent: string, message: ClineTaskMessage) => {
				this.emitMessage(taskIdFromEvent, message);
			},
			// PRLINK-1: PR-creation capture for Cline tool calls. Detection is a
			// pure string scan, so this gate is cheap for every tool; only
			// PR-creating commands produce links to record.
			onToolStarted: (tool) => {
				// COMMENT-0: capture-pending state is established before
				// execution so automatic dispatch can coordinate with
				// in-flight publications.
				const commands = extractCommandStrings(tool.toolInput);
				if (commands.length === 0) {
					return;
				}
				void this.capturePrPublicationToolEvent(taskId, "started", {
					toolCallId: tool.toolCallId,
					toolName: tool.toolName,
					commands,
					output: null,
					error: null,
				});
			},
			onToolFinished: (tool) => {
				const links = detectCreatedPullRequests({
					toolName: tool.toolName,
					commands: extractCommandStrings(tool.toolInput),
					// stderr is folded into the scanned text because `gh pr
					// create` prints the "already exists" PR URL to stderr.
					output: [tool.output, tool.error].filter((part): part is string => Boolean(part)).join("\n") || null,
				});
				// COMMENT-0: publication capture for this implementation session
				// (review sessions never install this observer). Best-effort; a
				// storage failure pauses automation inside the callback, never
				// here and never against the tool.
				const commands = extractCommandStrings(tool.toolInput);
				if (commands.length > 0) {
					void this.capturePrPublicationToolEvent(taskId, "finished", {
						toolCallId: tool.toolCallId,
						toolName: tool.toolName,
						commands,
						output: tool.output,
						error: tool.error,
					});
				}
				if (links.length === 0) {
					return;
				}
				// Record against the workspace repo root that owns this
				// service instance: a task session's cwd is usually a linked
				// worktree and is not where the workspace state (and the
				// card) live.
				const workspacePath = this.options.workspacePath;
				if (!workspacePath) {
					return;
				}
				void recordTaskPullRequests({ workspacePath, taskId, links, source: "agent_tool" })
					.then((result) => {
						if (result.changed) {
							this.options.broadcastWorkspaceStateUpdated?.(workspacePath);
						}
					})
					.catch(() => {
						// recordTaskPullRequests is best-effort by contract; nothing to escalate.
					});
			},
		});
		const currentSummary = entry.summary;
		if (
			currentSummary.reviewReason === "error" &&
			currentSummary.warningMessage &&
			isContextOverflowError(currentSummary.warningMessage)
		) {
			this.pendingContextOverflowByTaskId.set(taskId, currentSummary.warningMessage);
		}
		const shouldAbortForCreditLimit =
			entry.summary.latestHookActivity?.notificationType === "credit_limit" &&
			previousSummary?.latestHookActivity?.notificationType !== "credit_limit";
		if (this.shouldCaptureReviewCheckpoint(previousSummary, latestSummary)) {
			this.captureReviewCheckpoint(taskId, latestSummary);
		}
		if (shouldAbortForCreditLimit) {
			void this.sessionRuntime.abortTaskSession(taskId).catch(() => undefined);
		}
	}
}

export function createInMemoryClineTaskSessionService(
	options: CreateInMemoryClineTaskSessionServiceOptions = {},
): ClineTaskSessionService {
	return new InMemoryClineTaskSessionService(options);
}
