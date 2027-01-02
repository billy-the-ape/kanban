import { readFile } from "node:fs/promises";
import { createServer, type IncomingMessage } from "node:http";
import { createServer as createHttpsServer } from "node:https";
import { join } from "node:path";
import { createHTTPHandler } from "@trpc/server/adapters/standalone";
import { handleClineMcpOauthCallback } from "../cline-sdk/cline-mcp-runtime-service";
import { createClineProviderService } from "../cline-sdk/cline-provider-service";
import {
	type ClineReviewSessionService,
	createClineReviewSessionService,
} from "../cline-sdk/cline-review-session-service";
import type { ClineTaskExportSnapshot } from "../cline-sdk/cline-task-export-snapshot";
import { createTaskScopedClineLaunchConfigResolver } from "../cline-sdk/cline-task-scoped-launch-config";
import {
	type ClineTaskSessionService,
	createInMemoryClineTaskSessionService,
} from "../cline-sdk/cline-task-session-service";
import type { ClineTurnOutcome } from "../cline-sdk/cline-turn-preparation";
import { createClineWatcherRegistry } from "../cline-sdk/cline-watcher-registry";
import { readGlobalRuntimeAutoReviewSettings } from "../config/runtime-config";
import type {
	GitHubPrMergeCompletion,
	RuntimeAgentId,
	RuntimeCommandRunResponse,
	RuntimeRunUpdateResponse,
	RuntimeUpdateStatusResponse,
	RuntimeWorkspaceStateResponse,
} from "../core/api-contract";
import {
	AUTO_REVIEW_PUBLICATION_JOURNAL_SCHEMA_VERSION,
	type AutoReviewPublicationJournal,
} from "../core/api-contract";
import {
	buildKanbanRuntimeUrl,
	getKanbanRuntimeHost,
	getKanbanRuntimeOrigin,
	getKanbanRuntimePort,
	getKanbanRuntimeTls,
	isKanbanRemoteHost,
} from "../core/runtime-endpoint";
import { completeTaskAndGetReadyLinkedTaskIds, moveTaskToColumn } from "../core/task-board-mutations";
import { resolveWorkspaceSessionSummaries } from "../core/workspace-session-summaries";
import { prepareAutoMergeArming } from "../pr-tracking/auto-merge-arming";
import { registerAutoMergeConsumer } from "../pr-tracking/auto-merge-eligibility";
import { createAutoMergeExecutor } from "../pr-tracking/auto-merge-executor";
import { AutoMergePolicyStore } from "../pr-tracking/auto-merge-policy-store";
import {
	type AutoReviewGlobalSettings,
	AutoReviewOrchestrator,
	type AutoReviewWorkerLauncher,
} from "../pr-tracking/auto-review-orchestration";
import { createPrCommentAutomationService } from "../pr-tracking/comment-automation-service";
import { createConflictRepairService } from "../pr-tracking/conflict-repair-dispatch";
import { createConflictStateService } from "../pr-tracking/conflict-state-service";
import { createGitHubGhAdapter } from "../pr-tracking/github-gh-adapter";
import { createGitHubPrClient, resolveGitHubAccessScopeId } from "../pr-tracking/github-pr-client";
import { PR_CONSUMER_READ_SOURCES, PrConsumerRegistry } from "../pr-tracking/pr-consumer-registry";
import { defaultInspectWorktree, registerMergeCompletionConsumer } from "../pr-tracking/pr-merge-completion";
import { findTaskCard, resolveCardAutomationPrKey } from "../pr-tracking/pr-owner-selection";
import { PrRecordStore } from "../pr-tracking/pr-record-store";
import { createReconcilePass, type PrTaskReconcileOptions } from "../pr-tracking/pr-task-subscriptions";
import { createPrTrackingCoordinator } from "../pr-tracking/pr-tracking-coordinator";
import {
	sendPreparedOpenCodeRepair,
	sendPreparedPiRepair,
	sendPreparedVibeRepair,
} from "../pr-tracking/terminal-repair-dispatch";
import { schedulePreviewTurnCheckpoint } from "../preview/preview-follow";
import type { PreviewGatewayAccessPolicy } from "../preview/preview-gateway-contract";
import { setPreviewGatewayBridge, setPreviewShareBridge } from "../preview/preview-gateway-contract";
import { type RunningPreviewGateway, startPreviewGateway } from "../preview/preview-gateway-service";
import { loadPreviewGatewayTls, resolvePreviewGatewaySettings } from "../preview/preview-gateway-settings";
import {
	getTaskPreviewService,
	recoverPreviewOrphans,
	setPreviewWarnSink,
	stopPreviewsForTask,
} from "../preview/preview-registry";
import { resolvePreviewSharePolicy } from "../preview/preview-share-policy";
import { buildLlamaSwapConfig, readAutoReviewHostConfig } from "../review/host-config";
import { GitHubAutoReviewPublisher, type PublicationJournalEntry } from "../review/review-publisher";
import { LocalAutoReviewWorkerLauncher } from "../review/worker-launcher";
import {
	extractBearerToken,
	extractSessionTokenFromCookie,
	isPasscodeEnabled,
	validateInternalToken,
	validateSession,
} from "../security/passcode-manager";
import {
	listWorkspaceIndexEntries,
	loadWorkspaceBoardById,
	loadWorkspaceContextById,
	loadWorkspaceSessionsById,
	loadWorkspaceState,
	mutateWorkspaceState,
} from "../state/workspace-state";
import { shouldRunMergedPrStartupRecovery } from "../task-dispatch/task-dispatch-service";
import { createTaskOperationsApi } from "../task-operations/task-operations-service";
import { sharedPiModelCapacityGate } from "../terminal/pi-model-capacity";
import { resolvePiTurnTarget } from "../terminal/pi-turn-target";
import type { TerminalSessionManager } from "../terminal/session-manager";
import { createTerminalWebSocketBridge } from "../terminal/ws-server";
import { type RuntimeTrpcContext, type RuntimeTrpcWorkspaceScope, runtimeAppRouter } from "../trpc/app-router";
import { createHooksApi } from "../trpc/hooks-api";
import { createPrTrackingApi } from "../trpc/pr-tracking-api";
import { createPreviewApi, createPreviewApiDependencies } from "../trpc/preview-api";
import { createPreviewChecksApi, type PreviewCheckWriterIdentity } from "../trpc/preview-checks-api";
import { createProjectsApi } from "../trpc/projects-api";
import { createRecordsApi } from "../trpc/records-api";
import { createRuntimeApi, createTaskChatMessageSender } from "../trpc/runtime-api";
import { createWorkspaceApi } from "../trpc/workspace-api";
import { evaluateDependentsUnlock, readTaskDeliveryReceipt } from "../workspace/git-delivery";
import { buildServerTaskGitActionPrompt } from "../workspace/task-git-action-prompt";
import { runTaskWorkspaceMaintenance } from "../workspace/task-workspace-maintenance";
import { resolveTaskCwd } from "../workspace/task-worktree";
import { getWebUiDir, normalizeRequestPath, readAsset } from "./assets";
import { boardFramePolicyHeader, handleHttpRequest, handleSocketUpgrade } from "./middleware";
import {
	handleRuntimeHttpAuthGate,
	isRuntimeRequestAuthenticated,
	resolveWorkspaceScopeFromRequest,
} from "./request-auth-gate";
import type { RuntimeStateHub } from "./runtime-state-hub";
import { createSessionRecoveryService } from "./session-recovery-service";
import { runStartupTaskWorkspaceMaintenance } from "./startup-maintenance";
import { handleTaskDiagnosticsDownload, TASK_DIAGNOSTICS_DOWNLOAD_PATHNAME } from "./task-diagnostics-download";
import { createTaskLifecycleAutomationService } from "./task-lifecycle-automation";
import { getTaskWriterActivity, isTaskWriterActive } from "./task-writer-activity";
import type { WorkspaceRegistry, WorkspaceRegistryScope } from "./workspace-registry";

interface DisposeTrackedWorkspaceResult {
	terminalManager: TerminalSessionManager | null;
	workspacePath: string | null;
}

export interface CreateRuntimeServerDependencies {
	workspaceRegistry: WorkspaceRegistry;
	runtimeStateHub: RuntimeStateHub;
	warn: (message: string) => void;
	ensureTerminalManagerForWorkspace: (workspaceId: string, repoPath: string) => Promise<TerminalSessionManager>;
	resolveInteractiveShellCommand: () => { binary: string; args: string[] };
	runCommand: (command: string, cwd: string) => Promise<RuntimeCommandRunResponse>;
	resolveProjectInputPath: (inputPath: string, basePath: string) => string;
	assertPathIsDirectory: (targetPath: string) => Promise<void>;
	hasGitRepository: (path: string) => boolean;
	disposeWorkspace: (
		workspaceId: string,
		options?: {
			stopTerminalSessions?: boolean;
		},
	) => DisposeTrackedWorkspaceResult;
	collectProjectWorktreeTaskIdsForRemoval: (board: RuntimeWorkspaceStateResponse["board"]) => Set<string>;
	pickDirectoryPathFromSystemDialog: () => string | null;
	getUpdateStatus: () => RuntimeUpdateStatusResponse;
	runUpdateNow: () => Promise<RuntimeRunUpdateResponse>;
}

export interface RuntimeServer {
	url: string;
	close: () => Promise<void>;
}

export async function createRuntimeServer(deps: CreateRuntimeServerDependencies): Promise<RuntimeServer> {
	const webUiDir = getWebUiDir();

	try {
		await readFile(join(webUiDir, "index.html"));
	} catch {
		throw new Error("Could not find web UI assets. Run `npm run build` to generate and package the web UI.");
	}

	const getScopedTerminalManager = async (scope: RuntimeTrpcWorkspaceScope): Promise<TerminalSessionManager> =>
		await deps.ensureTerminalManagerForWorkspace(scope.workspaceId, scope.workspacePath);
	const clineTaskSessionServiceByWorkspaceId = new Map<string, ClineTaskSessionService>();
	const clineWatcherRegistry = createClineWatcherRegistry();
	// B-2.8: one provider service per runtime server so the model-capacity
	// cache is shared across all session starts/restarts in this process.
	const clineProviderService = createClineProviderService();
	const getScopedClineTaskSessionService = async (
		scope: RuntimeTrpcWorkspaceScope,
	): Promise<ClineTaskSessionService> => {
		let service = clineTaskSessionServiceByWorkspaceId.get(scope.workspaceId);
		if (!service) {
			service = createInMemoryClineTaskSessionService({
				// PRLINK-1: record Cline-created PRs against the workspace's
				// repo root (task session cwds are linked worktrees).
				workspacePath: scope.workspacePath,
				watcherRegistry: clineWatcherRegistry,
				// B-2.8: restarts re-resolve the launch config (context limit,
				// compaction policy, credentials) from the current provider
				// settings instead of replaying the start-time snapshot. The
				// task-scoped wrapper additionally resolves the card's
				// CURRENT clineSettings for card-backed sessions, so a model
				// saved on the card while a task is paused takes effect when
				// the task resumes (fresh-launch precedence). Sessions
				// without card ownership (home agent, or review/repair roles
				// which run on the separate review service) keep the pinned
				// saved provider/model.
				resolveClineLaunchConfig: createTaskScopedClineLaunchConfigResolver({
					resolveLaunchConfig: (launchOverrides) => clineProviderService.resolveLaunchConfig(launchOverrides),
					loadTaskCard: async (taskId) => {
						const board = await loadWorkspaceBoardById(scope.workspaceId);
						return board.columns.flatMap((column) => column.cards).find((card) => card.id === taskId) ?? null;
					},
				}),
				// PRLINK-1: open UIs pick up server-side card writes (Cline PR
				// recording) without a reload; only fired when the card changed.
				broadcastWorkspaceStateUpdated: (workspacePath) =>
					void broadcastRuntimeWorkspaceStateUpdatedWithReconcile(scope.workspaceId, workspacePath),
				// ER-08: the completed-turn signal for native Cline sessions — the
				// applied turn checkpoint is what preview Follow resolves.
				onTurnCheckpointCaptured: (input) =>
					schedulePreviewTurnCheckpoint({
						scope: { workspaceId: scope.workspaceId, workspacePath: scope.workspacePath },
						taskId: input.taskId,
						previousCheckpoint: input.previousCheckpoint,
						latestCheckpoint: input.latestCheckpoint,
					}),
				// COMMENT-0: publication capture for implementation sessions.
				// Only this (task) service installs the observer; review
				// session services never do, which is what keeps reviewer
				// output out of the implementation attribution set.
				recordPrPublicationToolEvent: (input) =>
					prCommentAutomationService.recordPrPublicationToolEvent({
						workspaceId: scope.workspaceId,
						workspacePath: input.workspacePath,
						taskId: input.taskId,
						phase: input.phase,
						toolCallId: input.toolCallId,
						toolName: input.toolName,
						commands: input.commands,
						output: input.output,
						error: input.error,
					}),
			});
			clineTaskSessionServiceByWorkspaceId.set(scope.workspaceId, service);
			deps.runtimeStateHub.trackClineTaskSessionService(scope.workspaceId, scope.workspacePath, service);
		}
		return service;
	};
	const disposeClineTaskSessionServiceAsync = async (workspaceId: string): Promise<void> => {
		const service = clineTaskSessionServiceByWorkspaceId.get(workspaceId);
		if (!service) {
			return;
		}
		clineTaskSessionServiceByWorkspaceId.delete(workspaceId);
		await service.dispose();
	};
	const disposeClineTaskSessionService = (workspaceId: string): void => {
		void disposeClineTaskSessionServiceAsync(workspaceId);
	};
	const reviewSessionServiceByWorkspaceId = new Map<
		string,
		{ reviewService: ClineReviewSessionService; sessionService: ClineTaskSessionService }
	>();
	// B-6: a review runs in its own in-memory Cline session instance so it never
	// collides with the task's working session (isolated single-session guard) and
	// starts from a fresh context. It shares the workspace watcher registry and the
	// shared provider service (so the model-capacity cache is reused).
	const getScopedReviewSessionService = async (
		scope: RuntimeTrpcWorkspaceScope,
	): Promise<ClineReviewSessionService> => {
		let bundle = reviewSessionServiceByWorkspaceId.get(scope.workspaceId);
		if (!bundle) {
			const reviewSessionService = createInMemoryClineTaskSessionService({
				watcherRegistry: clineWatcherRegistry,
				resolveClineLaunchConfig: (overrides) => clineProviderService.resolveLaunchConfig(overrides),
			});
			const reviewService = createClineReviewSessionService({
				clineTaskSessionService: reviewSessionService,
				resolveClineLaunchConfig: (overrides) => clineProviderService.resolveLaunchConfig(overrides),
				workspaceId: scope.workspaceId,
				repoPath: scope.workspacePath,
				// B-6.2: the implementation writer is the task's native Cline session
				// or its terminal agent session.
				isTaskWriterActive: async (taskId) =>
					isTaskWriterActive(taskId, {
						clineTaskSessionService: await getScopedClineTaskSessionService(scope),
						terminalManager: await getScopedTerminalManager(scope),
					}),
			});
			bundle = { reviewService, sessionService: reviewSessionService };
			reviewSessionServiceByWorkspaceId.set(scope.workspaceId, bundle);
		}
		return bundle.reviewService;
	};
	const disposeReviewSessionServiceAsync = async (workspaceId: string): Promise<void> => {
		const bundle = reviewSessionServiceByWorkspaceId.get(workspaceId);
		if (!bundle) {
			return;
		}
		reviewSessionServiceByWorkspaceId.delete(workspaceId);
		// Dispose the orchestrator first (stops in-flight review sessions) while the
		// underlying in-memory service is still alive.
		await bundle.reviewService.dispose();
		await bundle.sessionService.dispose();
	};
	const disposeReviewSessionService = (workspaceId: string): void => {
		void disposeReviewSessionServiceAsync(workspaceId);
	};
	const prepareForStateReset = async (): Promise<void> => {
		const workspaceIds = new Set<string>();
		for (const { workspaceId } of deps.workspaceRegistry.listManagedWorkspaces()) {
			workspaceIds.add(workspaceId);
		}
		for (const workspaceId of clineTaskSessionServiceByWorkspaceId.keys()) {
			workspaceIds.add(workspaceId);
		}
		for (const workspaceId of reviewSessionServiceByWorkspaceId.keys()) {
			workspaceIds.add(workspaceId);
		}
		const activeWorkspaceId = deps.workspaceRegistry.getActiveWorkspaceId();
		if (activeWorkspaceId) {
			workspaceIds.add(activeWorkspaceId);
		}
		for (const workspaceId of workspaceIds) {
			await disposeClineTaskSessionServiceAsync(workspaceId);
			await disposeReviewSessionServiceAsync(workspaceId);
			deps.disposeWorkspace(workspaceId, {
				stopTerminalSessions: true,
			});
		}
		deps.workspaceRegistry.clearActiveWorkspace();
	};

	// COMMENT-0: the runtime-wide PR comment-handling observer. Reconciles
	// durable tracking records on startup and polls subscribed PRs on a
	// jittered ~60s cadence; it never blocks startup or dispatch.
	let accessScopePromise: Promise<string> | null = null;
	const resolveAccessScopeId = (): Promise<string> => {
		if (!accessScopePromise) {
			accessScopePromise = resolveGitHubAccessScopeId().catch((error: unknown) => {
				accessScopePromise = null;
				throw error;
			});
		}
		return accessScopePromise;
	};
	// COMMENT-0: the single effective-agent resolver — same precedence as
	// task start: persisted session agent, then the card's explicit agentId,
	// then the workspace default. Shared by the comment-automation service
	// and the PR-tracking API so both agree on a card's servability; a
	// separate second resolver used to skip the card step and report an
	// explicit-Pi card as unservable to the tracking-state API.
	const resolveEffectiveTaskAgentId = async (
		scope: WorkspaceRegistryScope,
		taskId: string,
	): Promise<RuntimeAgentId | null> => {
		const workspacePath = scope.workspacePath || deps.workspaceRegistry.getWorkspacePathById(scope.workspaceId);
		if (workspacePath) {
			try {
				const state = await loadWorkspaceState(workspacePath);
				const sessionAgent = state.sessions[taskId]?.agentId;
				if (sessionAgent) {
					return sessionAgent;
				}
				const card = state.board.columns
					.flatMap((column) => column.cards)
					.find((candidate) => candidate.id === taskId);
				if (card?.agentId) {
					return card.agentId;
				}
			} catch {
				// No readable session state: fall through to the
				// workspace's selected agent below.
			}
		}
		const config = await deps.workspaceRegistry.loadScopedRuntimeConfig(scope);
		return config.selectedAgentId;
	};
	const prCommentAutomationService = createPrCommentAutomationService({
		listManagedWorkspaces: () =>
			deps.workspaceRegistry
				.listManagedWorkspaces()
				.filter(
					(
						workspace,
					): workspace is {
						workspaceId: string;
						workspacePath: string;
						terminalManager: TerminalSessionManager;
					} => workspace.workspacePath !== null,
				)
				.map((workspace) => ({ workspaceId: workspace.workspaceId, workspacePath: workspace.workspacePath })),
		loadWorkspaceState: (workspacePath) => loadWorkspaceState(workspacePath),
		// Startup reconciliation must not fail dispatches for workspaces
		// that are indexed but not loaded yet.
		resolveWorkspacePathById: async (workspaceId) => (await loadWorkspaceContextById(workspaceId))?.repoPath ?? null,
		// AUTOREV-03: shared activated-episode iteration budget gate for
		// automatic comment repair (legacy episodes are unchanged).
		autoReviewIterationGate: {
			checkAndConsume: (canonicalPrKey, task) =>
				getPrTrackingState().autoReviewOrchestrator.checkAndConsumeRepairIteration(canonicalPrKey, task),
		},
		getClineTaskSessionService: getScopedClineTaskSessionService,
		getTerminalManager: getScopedTerminalManager,
		sendTaskChatMessage: createTaskChatMessageSender({
			getScopedClineTaskSessionService,
			broadcastTaskChatCleared: deps.runtimeStateHub.broadcastTaskChatCleared,
			resolveClineLaunchConfig: () => clineProviderService.resolveLaunchConfig(),
		}),
		sendPreparedOpenCodeTaskMessage: async (scope, taskId, prepare) =>
			await sendPreparedOpenCodeRepair({ manager: await getScopedTerminalManager(scope), taskId, prepare }),
		sendPreparedVibeTaskMessage: async (scope, taskId, prepare) =>
			await sendPreparedVibeRepair({ manager: await getScopedTerminalManager(scope), taskId, prepare }),
		sendPreparedPiTaskMessage: async (scope, taskId, prepare) => {
			const manager = await getScopedTerminalManager(scope);
			return await sendPreparedPiRepair({
				manager,
				taskId,
				prepare,
				// An automated PR feedback turn is a Pi coding turn like any other: it
				// takes its place behind the shared per-model budget rather than
				// silently running a third request against the model. The launch argv keeps
				// it in the pool its own CLI started in.
				capacity: async ({ taskId: repairTaskId, manager: repairManager, onNotRun, run }) => {
					await sharedPiModelCapacityGate.request({
						kind: "turn",
						workspaceId: scope.workspaceId,
						taskId: repairTaskId,
						manager: repairManager,
						target: await resolvePiTurnTarget(repairManager.getLaunchArgs(repairTaskId) ?? []),
						onNotRun,
						run,
					});
				},
				restoreSavedSession: async () => {
					const state = await loadWorkspaceState(scope.workspacePath);
					const card = state.board.columns
						.flatMap((column) => column.cards)
						.find((candidate) => candidate.id === taskId);
					if (!card) return { ok: false, error: "The PR repair task was removed." };
					const result = await buildRuntimeApi().startTaskSession(scope, {
						taskId,
						agentId: "pi",
						prompt: "",
						baseRef: card.baseRef,
						restoreDetachedSession: true,
					});
					return { ok: result.ok, error: result.error };
				},
			});
		},
		// COMMENT-0: same effective-agent precedence as task start
		// (session agent → card override → workspace default).
		getEffectiveTaskAgentId: resolveEffectiveTaskAgentId,
		getGitHubAccessScopeId: resolveAccessScopeId,
		ghClient: createGitHubPrClient(),
		warn: (message) => deps.warn(`[pr-comment-automation] ${message}`),
	});
	void prCommentAutomationService.start();
	// PCR-1/PCR-2: the merge-conflict signal and the explicit Resolve-conflicts
	// dispatch. The state service reads the durable record directly (never
	// auto-merge's opt-in-gated status) and tops the snapshot up lazily; the
	// repair dispatcher delivers the server-rendered turn through the same
	// Cline/Pi lanes the comment repair uses.
	const resolveTaskWorktreeOrNull = async (input: {
		workspacePath: string;
		taskId: string;
		baseRef: string;
	}): Promise<string | null> => {
		try {
			return await resolveTaskCwd({
				cwd: input.workspacePath,
				taskId: input.taskId,
				baseRef: input.baseRef,
				ensure: false,
			});
		} catch {
			// A missing/unreadable task checkout is a refusal, never a re-create.
			return null;
		}
	};
	const conflictStateService = createConflictStateService({
		getCoordinator: () => getPrTrackingState().coordinator,
		getStore: () => getPrTrackingState().store,
		resolveWorktreePath: resolveTaskWorktreeOrNull,
		warn: (message) => deps.warn(`[pr-conflict] ${message}`),
	});
	// Automated sends never feed the last-prompt preview or PR-linking
	// classification (same rule as the comment-automation sender).
	const conflictRepairChatSender = createTaskChatMessageSender({
		getScopedClineTaskSessionService,
		broadcastTaskChatCleared: deps.runtimeStateHub.broadcastTaskChatCleared,
		resolveClineLaunchConfig: () => clineProviderService.resolveLaunchConfig(),
	});
	// ER-01: task preview environments. One API instance (and thus one service
	// registry) per runtime, because a live preview is per workspace/task and a
	// second registry could start a second generation for the same task.
	setPreviewWarnSink((message) => deps.warn(message));
	const previewApi = createPreviewApi(createPreviewApiDependencies((message) => deps.warn(`[preview] ${message}`)));
	// ER-07: agent-initiated Playwright checks. The writer identity comes from
	// the same two session owners the rest of the runtime uses (terminal manager
	// and native Cline session service), so a check can only be requested by the
	// task's live writer session — never by a stale child or an unbound caller.
	const resolvePreviewCheckTaskWriter = async (
		scope: RuntimeTrpcWorkspaceScope,
		taskId: string,
	): Promise<PreviewCheckWriterIdentity | null> => {
		const terminalManager = await getScopedTerminalManager(scope);
		const clineTaskSessionService = await getScopedClineTaskSessionService(scope);
		const activity = getTaskWriterActivity(taskId, { clineTaskSessionService, terminalManager });
		const summary = activity.terminalSummary ?? activity.clineSummary ?? null;
		if (summary === null) {
			return null;
		}
		return {
			agentId: summary.agentId ?? null,
			launchAttemptId: summary.launchAttemptId ?? summary.launchProvenance?.attemptId ?? null,
			active: activity.writerActive,
		};
	};
	const previewChecksApi = createPreviewChecksApi({
		getPreviewService: (scope) => getTaskPreviewService(scope),
		resolveTaskWriter: resolvePreviewCheckTaskWriter,
		warn: (message) => deps.warn(`[preview-checks] ${message}`),
	});
	// ER-02: which access lane a request arrived through. A bootstrap grant is
	// bound to this value, and the gateway re-resolves it at redeem time, so a
	// grant minted on the local access bypass cannot be redeemed after the runtime
	// starts enforcing passcodes (and vice versa) — the stale lane fails closed.
	const gatewaySettings = resolvePreviewGatewaySettings();
	// ER-06: the administrator's network-sharing policy, resolved from the
	// environment exactly like the gateway settings. Off by default; a
	// misconfigured policy disables sharing with a reason instead of half-opening.
	const sharePolicy = resolvePreviewSharePolicy();
	const currentAccessPolicy = (): PreviewGatewayAccessPolicy =>
		isRemoteModePasscodeActive() ? "board-session" : "local-bypass";
	function isRemoteModePasscodeActive(): boolean {
		return isKanbanRemoteHost() && isPasscodeEnabled();
	}
	const resolvePreviewAccessPolicy = (req: IncomingMessage): PreviewGatewayAccessPolicy => {
		const bearer = extractBearerToken(req.headers.authorization);
		if (bearer !== null && validateInternalToken(bearer)) {
			return "internal";
		}
		return currentAccessPolicy();
	};
	const conflictRepairService = createConflictRepairService({
		loadWorkspaceState: (workspacePath) => loadWorkspaceState(workspacePath),
		getCoordinator: () => getPrTrackingState().coordinator,
		getStore: () => getPrTrackingState().store,
		resolveWorktreePath: resolveTaskWorktreeOrNull,
		// Deferred read: the writer probe is declared below in this factory.
		isTaskWriterActive: async (workspaceId, taskId) => await probeTaskWriterActive(workspaceId, taskId),
		getEffectiveTaskAgentId: async (scope, taskId) => await resolveEffectiveTaskAgentId(scope, taskId),
		sendClineMessage: async (scope, taskId, prompt) =>
			await conflictRepairChatSender(scope, { taskId, text: prompt, mode: "act", source: "automated" }),
		sendOpenCodeMessage: async (scope, taskId, prompt, onFailed) =>
			await sendPreparedOpenCodeRepair({
				manager: await getScopedTerminalManager(scope),
				taskId,
				prepare: Object.assign(async () => prompt, {
					onSettled: async (outcome: ClineTurnOutcome) => {
						if (outcome.status === "failed") await onFailed(outcome.error);
					},
				}),
			}),
		sendVibeMessage: async (scope, taskId, prompt, onFailed) =>
			await sendPreparedVibeRepair({
				manager: await getScopedTerminalManager(scope),
				taskId,
				prepare: Object.assign(async () => prompt, {
					onSettled: async (outcome: ClineTurnOutcome) => {
						if (outcome.status === "failed") await onFailed(outcome.error);
					},
				}),
			}),
		sendPiMessage: async (scope, taskId, prompt) => {
			const manager = await getScopedTerminalManager(scope);
			return await sendPreparedPiRepair({
				manager,
				taskId,
				// The conflict prompt is fully rendered server-side; no per-turn
				// feedback capture is needed, so the preparation is static.
				prepare: async () => prompt,
				// A conflict-repair turn is a Pi coding turn like any other: it waits
				// behind the shared per-model budget, in the pool its own CLI started in.
				capacity: async ({ taskId: repairTaskId, manager: repairManager, onNotRun, run }) => {
					await sharedPiModelCapacityGate.request({
						kind: "turn",
						workspaceId: scope.workspaceId,
						taskId: repairTaskId,
						manager: repairManager,
						target: await resolvePiTurnTarget(repairManager.getLaunchArgs(repairTaskId) ?? []),
						onNotRun,
						run,
					});
				},
				restoreSavedSession: async () => {
					const state = await loadWorkspaceState(scope.workspacePath);
					const card = state.board.columns
						.flatMap((column) => column.cards)
						.find((candidate) => candidate.id === taskId);
					if (!card) return { ok: false, error: "The conflict-repair task was removed." };
					const result = await buildRuntimeApi().startTaskSession(scope, {
						taskId,
						agentId: "pi",
						prompt: "",
						baseRef: card.baseRef,
						restoreDetachedSession: true,
					});
					return { ok: result.ok, error: result.error };
				},
			});
		},
		getConflictPromptTemplate: async (scope) => {
			const config = await deps.workspaceRegistry.loadScopedRuntimeConfig(scope);
			return config.conflictPromptTemplate;
		},
		broadcastWorkspaceUpdated: (scope) =>
			broadcastRuntimeWorkspaceStateUpdatedWithReconcile(scope.workspaceId, scope.workspacePath),
		warn: (message) => deps.warn(`[pr-conflict] ${message}`),
	});
	// PRTRACK-1: runtime-wide PR tracking state (coordinator + durable record
	// store + consumer registry). One coordinator serves every workspace; the
	// trpc API and board-save reconciliation share these singletons.
	let prTrackingState: {
		coordinator: ReturnType<typeof createPrTrackingCoordinator>;
		store: PrRecordStore;
		registry: PrConsumerRegistry;
		autoMergePolicyStore: AutoMergePolicyStore;
		autoMergeExecutor: ReturnType<typeof createAutoMergeExecutor>;
		autoReviewOrchestrator: AutoReviewOrchestrator;
	} | null = null;
	/**
	 * PRTRACK-1: every reconcile trigger (startup, board save, PR-link
	 * add/remove from ANY writer, workspace removal, consumer registration,
	 * the poll-time backstop) queues a pass AFTER the in-flight one, so a
	 * coalesced trigger never runs on a board view older than the trigger.
	 * A dirty flag coalesces bursts: at most one follow-up pass runs after
	 * the current one, re-reading demand fresh.
	 */
	let prTrackingReconcileRunning = false;
	let prTrackingReconcileDirty = false;
	let prTrackingReconcilePass: ((options?: PrTaskReconcileOptions) => Promise<void>) | null = null;
	const getPrTrackingReconcilePass = () => {
		if (!prTrackingReconcilePass) {
			const state = getPrTrackingState();
			prTrackingReconcilePass = createReconcilePass(
				state.coordinator,
				{
					listBoards: listManagedWorkspaceBoards,
					prepareBoard: async (snapshot) => {
						const path = deps.workspaceRegistry.getWorkspacePathById(snapshot.workspaceId);
						if (!path) return snapshot;
						const arm = await prepareAutoMergeArming(snapshot.board, (repository) =>
							state.autoMergePolicyStore.loadPolicy(repository),
						);
						if (!arm) return snapshot;
						const result = await mutateWorkspaceState(path, (current) => {
							const board = arm(current.board);
							return { value: board, board, save: board !== current.board };
						});
						return { ...snapshot, board: result.value };
					},
					// Poll-time backstop reads each task's own board instead of
					// enumerating every workspace.
					listBoard: (workspaceId) =>
						loadWorkspaceBoardById(workspaceId).then((board) => ({ workspaceId, board })),
					// All four PR tracking consumers (comment follow-up, merge
					// completion, the AM-3 auto-merge eligibility observer, and
					// the AUTOREV-03 auto-review orchestrator) are always installed.
					installedConsumers: () => ({ comments: true, mergeCompletion: true, autoMerge: true, autoReview: true }),
					// AUTOREV-03: auto-review demand is gated by the server rollout
					// switch (off performs no auto-review work).
					getAutoReviewRolloutMode: async () =>
						(await readGlobalRuntimeAutoReviewSettings()).autoReviewRolloutMode,
					getSelectedAgentId: async (workspaceId) => {
						const workspacePath = deps.workspaceRegistry.getWorkspacePathById(workspaceId);
						if (!workspacePath) {
							return null;
						}
						try {
							const config = await deps.workspaceRegistry.loadScopedRuntimeConfig({
								workspaceId,
								workspacePath,
							});
							return config.selectedAgentId;
						} catch {
							return null;
						}
					},
				},
				(error) =>
					deps.warn(
						`[pr-tracking] Reconcile pass failed: ${error instanceof Error ? error.message : String(error)}`,
					),
			);
		}
		return prTrackingReconcilePass;
	};
	const runPrTrackingReconcilePassShared = (options: PrTaskReconcileOptions = {}): Promise<void> => {
		if (prTrackingReconcileRunning) {
			// Coalesce: one follow-up FULL pass (which subsumes any per-PR
			// revalidation) after the current one completes.
			prTrackingReconcileDirty = true;
			return Promise.resolve();
		}
		prTrackingReconcileRunning = true;
		return getPrTrackingReconcilePass()(options).finally(() => {
			prTrackingReconcileRunning = false;
			if (prTrackingReconcileDirty) {
				prTrackingReconcileDirty = false;
				void runPrTrackingReconcilePassShared().catch((error) => {
					deps.warn(
						`[pr-tracking] Follow-up reconcile pass failed: ${error instanceof Error ? error.message : String(error)}`,
					);
				});
			}
		});
	};
	/**
	 * PRTRACK-1: any board-change broadcast (save, PR-link add/remove from
	 * manual/hook/agent-tool/delivery/review-lookup writers) re-derives
	 * task-derived subscription demand. Coalesced through the shared pass.
	 */
	const broadcastRuntimeWorkspaceStateUpdatedWithReconcile = (workspaceId: string, workspacePath: string) => {
		void prCommentAutomationService.refreshWorkspace({ workspaceId, workspacePath }).catch((error) => {
			deps.warn(`[pr-comment-automation] Refresh after board broadcast failed: ${String(error)}`);
		});
		void runPrTrackingReconcilePassShared().catch((error) => {
			deps.warn(
				`[pr-tracking] Reconcile pass after workspace broadcast failed: ${error instanceof Error ? error.message : String(error)}`,
			);
		});
		return deps.runtimeStateHub.broadcastRuntimeWorkspaceStateUpdated(workspaceId, workspacePath);
	};
	// Shared writer-activity probe (PR tracking API + merge completion
	// consumer): true when a live terminal process, Cline task session, or
	// review session exists for the task.
	const probeTaskWriterActive = async (workspaceId: string, taskId: string): Promise<boolean> => {
		const workspacePath = deps.workspaceRegistry.getWorkspacePathById(workspaceId);
		if (!workspacePath) {
			return false;
		}
		const scope = { workspaceId, workspacePath };
		return isTaskWriterActive(taskId, {
			clineTaskSessionService: await getScopedClineTaskSessionService(scope),
			terminalManager: await getScopedTerminalManager(scope),
		});
	};

	const getPrTrackingState = () => {
		if (!prTrackingState) {
			const store = new PrRecordStore();
			const registry = new PrConsumerRegistry();
			// AM-1: the durable per-repository auto-merge policy store lives in
			// the runtime home; one instance per runtime server.
			const autoMergePolicyStore = new AutoMergePolicyStore();
			// AM-4: ONE shared non-interactive gh adapter for the coordinator
			// (reads) and the auto-merge executor (the single merge writer),
			// so the in-flight cap, rate-limit state, and body digests are
			// shared. The executor is the only path that writes a merge.
			const ghAdapter = createGitHubGhAdapter();
			const autoMergeExecutor = createAutoMergeExecutor({
				store,
				getCoordinator: () => (prTrackingState ? prTrackingState.coordinator : null),
				getTaskCard: async (workspaceId, taskId) => {
					const board = await loadWorkspaceBoardById(workspaceId).catch(() => null);
					if (!board) {
						return null;
					}
					for (const column of board.columns) {
						const card = column.cards.find((item) => item.id === taskId);
						if (card) {
							return { card, columnId: column.id };
						}
					}
					return null;
				},
				listBoards: listManagedWorkspaceBoards,
				loadPolicy: (repository) => autoMergePolicyStore.loadPolicy(repository),
				getRolloutMode: async () => (await readGlobalRuntimeAutoReviewSettings()).autoReviewRolloutMode,
				isTaskWriterActive: probeTaskWriterActive,
				adapter: ghAdapter,
				warn: (message) => deps.warn(`[pr-tracking] ${message}`),
			});
			// MERGE-1: register the merge completion consumer on the
			// installed-consumer registry BEFORE the coordinator is created,
			// so every read the coordinator performs already delivers
			// observations to the consumer.
			registerMergeCompletionConsumer(registry, {
				store,
				getTaskCard: async (workspaceId, taskId) => {
					const board = await loadWorkspaceBoardById(workspaceId).catch(() => null);
					if (!board) {
						return null;
					}
					for (const column of board.columns) {
						const card = column.cards.find((item) => item.id === taskId);
						if (card) {
							return { card, columnId: column.id };
						}
					}
					return null;
				},
				isTaskWriterActive: probeTaskWriterActive,
				// Resolve the task worktree and probe its relationship to the
				// task's base branch directly (no remote, no model work).
				inspectWorktree: async ({ task, baseRef, baseRepository, mergeCommitSha, finalHeadSha }) => {
					const workspacePath = deps.workspaceRegistry.getWorkspacePathById(task.workspaceId);
					if (!workspacePath) {
						return null;
					}
					let worktreePath: string | null = null;
					try {
						worktreePath = await resolveTaskCwd({
							cwd: workspacePath,
							taskId: task.taskId,
							baseRef,
							ensure: false,
						});
					} catch (error) {
						// Only the specific "no worktree" case means nothing to
						// reconcile; any other failure is transient and must
						// retry (pending), never silently skip the
						// base-branch verification.
						if (error instanceof Error && error.message.startsWith("Task worktree not found")) {
							return null;
						}
						throw error;
					}
					return await defaultInspectWorktree({
						workspacePath,
						worktreePath,
						baseRef,
						baseRepository,
						mergeCommitSha,
						finalHeadSha,
					});
				},
				// Move the task to Done through the server-owned board
				// mutation (idempotent), broadcast + reconcile, and return
				// the released ready linked task ids. Called AFTER the
				// completion binding is persisted, so a failure here leaves
				// the card in an active column (still subscribed) with the
				// completed binding, and the next observation's idempotent
				// re-run lands the move. The successor dispatch pass itself
				// is fired by the consumer only after BOTH land
				// (dispatchSuccessors below).
				completeTask: async (workspaceId, taskId) => {
					const workspacePath = deps.workspaceRegistry.getWorkspacePathById(workspaceId);
					if (!workspacePath) {
						throw new Error(`Workspace ${workspaceId} not found; cannot move task ${taskId} to Done.`);
					}
					let readyLinkedTaskIds: string[] = [];
					await mutateWorkspaceState<void>(workspacePath, (state) => {
						const result = completeTaskAndGetReadyLinkedTaskIds(state.board, taskId);
						readyLinkedTaskIds = result.readyTaskIds;
						return { board: result.board, value: undefined, save: result.moved };
					});
					broadcastRuntimeWorkspaceStateUpdatedWithReconcile(workspaceId, workspacePath);
					return readyLinkedTaskIds;
				},
				// MERGE-1: hand off the released children once the completed
				// binding is persisted. The merged_pr trigger launches them
				// even when the B-9 task dispatch policy is disabled; only
				// this task's direct linked dependents are candidates.
				// Fire-and-forget: a failure is warned, and the startup
				// recovery pass retries it for policy-enabled workspaces.
				dispatchSuccessors: async (workspaceId, _taskId, readyTaskIds) => {
					const workspacePath = deps.workspaceRegistry.getWorkspacePathById(workspaceId);
					if (!workspacePath) {
						throw new Error(`Workspace ${workspaceId} not found; cannot dispatch merge-completed successors.`);
					}
					void buildRuntimeApi()
						.dispatchMergedPrSuccessors({ workspaceId, workspacePath }, readyTaskIds)
						.catch((error) => {
							deps.warn(
								`[pr-tracking] Merge completion dispatch pass failed: ${
									error instanceof Error ? error.message : String(error)
								}`,
							);
						});
				},
				warn: (message) => deps.warn(`[pr-tracking] ${message}`),
			});
			registerAutoMergeConsumer(registry, {
				store,
				// The coordinator is created just below; the lazy accessor keeps
				// the consumer registration order registry-first.
				getCoordinator: () => (prTrackingState ? prTrackingState.coordinator : null),
				getTaskCard: async (workspaceId, taskId) => {
					const board = await loadWorkspaceBoardById(workspaceId).catch(() => null);
					if (!board) {
						return null;
					}
					for (const column of board.columns) {
						const card = column.cards.find((item) => item.id === taskId);
						if (card) {
							return { card, columnId: column.id };
						}
					}
					return null;
				},
				listBoards: listManagedWorkspaceBoards,
				loadPolicy: (repository) => autoMergePolicyStore.loadPolicy(repository),
				getRolloutMode: async () => (await readGlobalRuntimeAutoReviewSettings()).autoReviewRolloutMode,
				isTaskWriterActive: probeTaskWriterActive,
				// AM-4: hand off to the fenced merge executor — the only code
				// path allowed to write a GitHub PR merge.
				onEligible: (handoff) => {
					void autoMergeExecutor.execute(handoff).catch((error) => {
						deps.warn(
							`[pr-tracking] Auto-merge execution failed for ${handoff.taskId} (PR ${handoff.canonicalPrKey}): ${
								error instanceof Error ? error.message : String(error)
							}`,
						);
					});
				},
				warn: (message) => deps.warn(`[pr-tracking] ${message}`),
			});
			// AUTOREV-04: the local auto-review worker launcher. Reads host
			// configuration from environment variables; produces a visible
			// blocker when required config is missing (no silent fallback).
			const autoReviewLauncher: AutoReviewWorkerLauncher = (() => {
				const host = readAutoReviewHostConfig();
				const inference = buildLlamaSwapConfig(host);
				if (!inference || !host.assetsRef) {
					// Host config incomplete: return a launcher that always
					// produces a visible blocker.
					return {
						launch: async () => ({
							launched: false,
							error: "Auto-review host configuration incomplete. Set KANBAN_AUTO_REVIEW_COMPLETIONS_URL, KANBAN_AUTO_REVIEW_MODEL, and KANBAN_AUTO_REVIEW_ASSETS_REF.",
						}),
					};
				}
				return new LocalAutoReviewWorkerLauncher({
					adapter: ghAdapter,
					inference,
					assetsRef: host.assetsRef,
					stateRoot: host.stateRoot ?? undefined,
				});
			})();
			const autoReviewPublisher = new GitHubAutoReviewPublisher(
				ghAdapter,
				async (journal: PublicationJournalEntry) => {
					const updated = await store.updateRecord(journal.canonicalPrKey, undefined, (record) => {
						const autoReview = record.autoReview;
						if (!autoReview) {
							return null;
						}
						let found = false;
						const runs = autoReview.runs.map((run) => {
							if (run.fingerprint !== journal.fingerprint) {
								return run;
							}
							found = true;
							const publicationJournal: AutoReviewPublicationJournal = {
								schemaVersion: AUTO_REVIEW_PUBLICATION_JOURNAL_SCHEMA_VERSION,
								...journal,
							};
							return { ...run, publicationJournal };
						});
						return found ? { ...record, autoReview: { ...autoReview, runs } } : null;
					});
					if (!updated.ok) {
						throw new Error(`auto-review journal update failed: ${updated.reason}`);
					}
				},
			);
			const autoReviewOrchestrator = new AutoReviewOrchestrator({
				store,
				getCoordinator: () => (prTrackingState ? prTrackingState.coordinator : null),
				loadGlobalSettings: async (): Promise<AutoReviewGlobalSettings> =>
					await readGlobalRuntimeAutoReviewSettings(),
				loadPolicy: (repository) => autoMergePolicyStore.loadPolicy(repository),
				listBoards: listManagedWorkspaceBoards,
				getSelectedAgentId: async (workspaceId) => {
					const workspacePath = deps.workspaceRegistry.getWorkspacePathById(workspaceId);
					if (!workspacePath) {
						return null;
					}
					try {
						const config = await deps.workspaceRegistry.loadScopedRuntimeConfig({
							workspaceId,
							workspacePath,
						});
						return config.selectedAgentId;
					} catch {
						return null;
					}
				},
				getTaskCard: async (workspaceId, taskId) => {
					const board = await loadWorkspaceBoardById(workspaceId).catch(() => null);
					if (!board) {
						return null;
					}
					for (const column of board.columns) {
						const card = column.cards.find((item) => item.id === taskId);
						if (card) {
							return { card, columnId: column.id };
						}
					}
					return null;
				},
				launcher: autoReviewLauncher,
				publisher: autoReviewPublisher,
				notifyIterationLimit: (input) => {
					deps.warn(
						`[auto-review] Iteration limit reached for ${input.canonicalPrKey} (${input.workspaceId}/${input.taskId}): ${input.launchesUsed}/${input.cap} launches used. Automatic review and repair stopped until an explicit resume/reset.`,
					);
				},
				warn: (message) => deps.warn(`[auto-review] ${message}`),
			});
			registry.register({
				kind: "autoReview",
				requiredReadSources: PR_CONSUMER_READ_SOURCES.autoReview,
				onObservation: (observation) => autoReviewOrchestrator.handleObservation(observation),
			});
			prTrackingState = {
				coordinator: createPrTrackingCoordinator({
					// The coordinator and every PR API consumer share ONE
					// durable record store: reads written by the API must be
					// visible to the coordinator (and vice versa).
					store,
					// MERGE-1: deliver observations to installed consumers.
					consumerRegistry: registry,
					// Poll-time backstop: re-derive task-derived demand for the
					// PR being polled before each poll (single-board reads only).
					revalidateSubscriptions: (canonicalPrKey) =>
						runPrTrackingReconcilePassShared(canonicalPrKey ? { onlyPr: canonicalPrKey } : {}),
					warn: (message) => deps.warn(`[pr-tracking] ${message}`),
					logError: (message) => deps.warn(`[pr-tracking] ${message}`),
					// AM-4: shared gh adapter (see above).
					adapter: ghAdapter,
				}),
				store,
				registry,
				autoMergePolicyStore,
				autoMergeExecutor,
				autoReviewOrchestrator,
			};
		}
		return prTrackingState;
	};

	// The boards of every managed workspace (task-derived subscription demand).
	const listManagedWorkspaceBoards = async () => {
		const entries = await listWorkspaceIndexEntries();
		const boards: Array<{ workspaceId: string; board: Awaited<ReturnType<typeof loadWorkspaceBoardById>> }> = [];
		for (const entry of entries) {
			boards.push({
				workspaceId: entry.workspaceId,
				board: await loadWorkspaceBoardById(entry.workspaceId),
			});
		}
		return boards;
	};

	// B-9: shared by per-request contexts and the post-startup reconciliation pass.
	const buildRuntimeApi = () =>
		createRuntimeApi({
			getActiveWorkspaceId: deps.workspaceRegistry.getActiveWorkspaceId,
			getActiveRuntimeConfig: deps.workspaceRegistry.getActiveRuntimeConfig,
			loadScopedRuntimeConfig: deps.workspaceRegistry.loadScopedRuntimeConfig,
			setActiveRuntimeConfig: deps.workspaceRegistry.setActiveRuntimeConfig,
			// AUTOREV-03: server rollout transitions trigger a demand
			// reconcile (backfill subscriptions on activation, remove demand
			// on off) and then the orchestrator's backfill/cancellation.
			onRuntimeConfigUpdated: async (previous, next) => {
				const previousMode = previous?.autoReviewRolloutMode ?? "off";
				const nextMode = next.autoReviewRolloutMode;
				if (previousMode === nextMode) {
					return;
				}
				await runPrTrackingReconcilePassShared({});
				await getPrTrackingState().autoReviewOrchestrator.onRolloutModeChanged(previousMode, nextMode);
			},
			getScopedTerminalManager,
			getScopedClineTaskSessionService,
			getScopedReviewSessionService,
			// DIAG-2: read-only, typed transcript export snapshots for the
			// full-fidelity diagnostics bundle. Snapshot building never pauses
			// or clears sessions; a failure degrades to an explicit gap.
			getTaskExportSnapshot: async (scope, taskId) => {
				// Decision 5: a failed class read is captured (task vs. review/repair)
				// and carried into the export as an explicit gap.
				let taskSnapshot: ClineTaskExportSnapshot | null = null;
				let taskSnapshotError: string | null = null;
				try {
					taskSnapshot = await getScopedClineTaskSessionService(scope).then((service) =>
						service.getTaskExportSnapshot(taskId),
					);
				} catch (error) {
					taskSnapshotError = error instanceof Error ? error.message : String(error);
				}
				let reviewSnapshot: ClineTaskExportSnapshot | null = null;
				let reviewSnapshotError: string | null = null;
				try {
					reviewSnapshot = await getScopedReviewSessionService(scope).then((reviewSessionService) =>
						reviewSessionService.getSessionExportSnapshot(taskId),
					);
				} catch (error) {
					reviewSnapshotError = error instanceof Error ? error.message : String(error);
				}
				return { taskSnapshot, taskSnapshotError, reviewSnapshot, reviewSnapshotError };
			},
			resolveInteractiveShellCommand: deps.resolveInteractiveShellCommand,
			runCommand: deps.runCommand,
			broadcastClineMcpAuthStatusesUpdated: deps.runtimeStateHub.broadcastClineMcpAuthStatusesUpdated,
			broadcastTaskChatCleared: deps.runtimeStateHub.broadcastTaskChatCleared,
			bumpClineSessionContextVersion: deps.runtimeStateHub.bumpClineSessionContextVersion,
			prepareForStateReset,
			getUpdateStatus: deps.getUpdateStatus,
			runUpdateNow: deps.runUpdateNow,
			broadcastRuntimeWorkspaceStateUpdated: broadcastRuntimeWorkspaceStateUpdatedWithReconcile,
			getPrCommentAutomationService: () => prCommentAutomationService,
			warnTaskDispatchError: (error) => {
				deps.warn(`[task-dispatch] Queue pass failed: ${error instanceof Error ? error.message : String(error)}`);
			},
			// PRTRACK-1: shared lifecycle gate for deterministic delivery.
			checkPrDeliveryReservation: async (scope, taskId) => {
				const board = await loadWorkspaceBoardById(scope.workspaceId).catch(() => null);
				if (!board) {
					return { busy: false, reason: null };
				}
				const found = findTaskCard(board, taskId);
				if (!found) {
					return { busy: false, reason: null };
				}
				const resolved = resolveCardAutomationPrKey(found.card);
				if (!resolved.key) {
					return { busy: false, reason: null };
				}
				const loaded = await getPrTrackingState().store.loadRecord(resolved.key);
				if (!loaded.ok) {
					return { busy: false, reason: null };
				}
				const reservation = loaded.record.reservation;
				if (reservation.state !== "reserved" || !reservation.reservedBy) {
					return { busy: false, reason: null };
				}
				const holder = reservation.reservedBy;
				if (holder.workspaceId === scope.workspaceId && holder.taskId === taskId) {
					return { busy: false, reason: null };
				}
				return {
					busy: true,
					reason: `The task's PR write target is reserved by ${holder.workspaceId}/${holder.taskId}; retry after it drains.`,
				};
			},
			// MERGE-1: dispatch readiness needs the workspace's completed
			// merge-completion bindings (taskId → latest completed binding),
			// so merge-released successors can launch without a legacy
			// delivery receipt.
			getCompletedMergeCompletions: async (scope) => {
				const { store } = getPrTrackingState();
				const { records } = await store.listRecords().catch(() => ({
					records: [],
					malformedFiles: [] as string[],
				}));
				const completedByTask = new Map<string, GitHubPrMergeCompletion>();
				for (const record of records) {
					for (const binding of record.taskBindings) {
						if (binding.workspaceId !== scope.workspaceId) {
							continue;
						}
						const completion = binding.mergeCompletion;
						if (!completion || completion.status !== "completed" || completion.mergeCommitSha === null) {
							continue;
						}
						const existing = completedByTask.get(binding.taskId);
						if (!existing || (completion.completedAt ?? 0) > (existing.completedAt ?? 0)) {
							completedByTask.set(binding.taskId, completion);
						}
					}
				}
				return completedByTask;
			},
		});

	const createTrpcContext = async (req: IncomingMessage): Promise<RuntimeTrpcContext> => {
		const requestUrl = new URL(req.url ?? "/", "http://localhost");
		const scope = await resolveWorkspaceScopeFromRequest(req, requestUrl);
		const runtimeApi = buildRuntimeApi();
		const workspaceApi = createWorkspaceApi({
			ensureTerminalManagerForWorkspace: deps.ensureTerminalManagerForWorkspace,
			getScopedClineTaskSessionService,
			getClineTaskSessionSummaries: (workspaceId) => deps.runtimeStateHub.listClineTaskSessionSummaries(workspaceId),
			broadcastRuntimeWorkspaceStateUpdated: broadcastRuntimeWorkspaceStateUpdatedWithReconcile,
			broadcastRuntimeProjectsUpdated: deps.runtimeStateHub.broadcastRuntimeProjectsUpdated,
			buildWorkspaceStateSnapshot: deps.workspaceRegistry.buildWorkspaceStateSnapshot,
			// B-9.2: a board save may complete prerequisites — fire a queue pass.
			runTaskDispatchPass: (dispatchScope) => {
				void runtimeApi.dispatchReadyTasks(dispatchScope).catch((error) => {
					deps.warn(
						`[task-dispatch] Queue pass after board save failed for ${dispatchScope.workspaceId}: ${
							error instanceof Error ? error.message : String(error)
						}`,
					);
				});
			},
			// COMMENT-0: board saves can add/remove/enable PR comment
			// subscriptions; refresh immediately (fire-and-forget).
			refreshPrCommentTracking: (refreshScope) => {
				void prCommentAutomationService.refreshWorkspace(refreshScope).catch((error) => {
					deps.warn(
						`[pr-comment-automation] Refresh failed for ${refreshScope.workspaceId}: ${error instanceof Error ? error.message : String(error)}`,
					);
				});
			},
			// PRTRACK-1: reconcile task-derived PR tracking subscriptions after
			// a board change (card created/moved/checkboxes changed).
			runPrTrackingReconcilePass: (scope) => {
				// Shared single-flight pass (also used by the poll-time backstop
				// and the PR tracking API), so passes never interleave.
				void runPrTrackingReconcilePassShared().catch((error) => {
					deps.warn(`[pr-tracking] Reconcile pass failed for ${scope.workspaceId}: ${error}`);
				});
			},
			// PRLINK-9: one-shot metadata refresh of already-linked PRs.
			getPrTrackingCoordinator: () => getPrTrackingState().coordinator,
		});
		return {
			requestedWorkspaceId: scope.requestedWorkspaceId,
			workspaceScope: scope.workspaceScope,
			runtimeApi,
			workspaceApi,
			// BE-03: server-owned task operations reuse the runtime launch and
			// workspace cleanup safeguards rather than reimplementing them.
			taskOperationsApi: createTaskOperationsApi({
				mutateWorkspaceState,
				loadWorkspaceStateSnapshot: deps.workspaceRegistry.buildWorkspaceStateSnapshot,
				getSelectedAgentId: async (taskScope) => {
					const config = await deps.workspaceRegistry.loadScopedRuntimeConfig(taskScope);
					return config.selectedAgentId;
				},
				loadTaskDispatchConfig: (taskScope) => deps.workspaceRegistry.loadScopedRuntimeConfig(taskScope),
				readTaskDeliveryReceipt,
				startTaskSession: runtimeApi.startTaskSession,
				stopTaskSession: runtimeApi.stopTaskSession,
				returnQueuedTaskToBacklog: runtimeApi.returnQueuedTaskToBacklog,
				deleteWorktree: workspaceApi.deleteWorktree,
				runTaskWorkspaceMaintenance: workspaceApi.runTaskWorkspaceMaintenance,
				runTaskDispatchPass: (dispatchScope) => {
					void runtimeApi.dispatchReadyTasks(dispatchScope).catch((error) => {
						deps.warn(
							`[task-dispatch] Queue pass after task operation failed for ${dispatchScope.workspaceId}: ${
								error instanceof Error ? error.message : String(error)
							}`,
						);
					});
				},
				broadcastRuntimeWorkspaceStateUpdated: broadcastRuntimeWorkspaceStateUpdatedWithReconcile,
				broadcastRuntimeProjectsUpdated: deps.runtimeStateHub.broadcastRuntimeProjectsUpdated,
			}),
			projectsApi: createProjectsApi({
				getActiveWorkspacePath: deps.workspaceRegistry.getActiveWorkspacePath,
				getActiveWorkspaceId: deps.workspaceRegistry.getActiveWorkspaceId,
				rememberWorkspace: deps.workspaceRegistry.rememberWorkspace,
				setActiveWorkspace: deps.workspaceRegistry.setActiveWorkspace,
				clearActiveWorkspace: deps.workspaceRegistry.clearActiveWorkspace,
				resolveProjectInputPath: deps.resolveProjectInputPath,
				assertPathIsDirectory: deps.assertPathIsDirectory,
				hasGitRepository: deps.hasGitRepository,
				summarizeProjectTaskCounts: deps.workspaceRegistry.summarizeProjectTaskCounts,
				createProjectSummary: deps.workspaceRegistry.createProjectSummary,
				broadcastRuntimeProjectsUpdated: deps.runtimeStateHub.broadcastRuntimeProjectsUpdated,
				getTerminalManagerForWorkspace: deps.workspaceRegistry.getTerminalManagerForWorkspace,
				disposeWorkspace: (workspaceId, options) => {
					disposeClineTaskSessionService(workspaceId);
					disposeReviewSessionService(workspaceId);
					return deps.disposeWorkspace(workspaceId, options);
				},
				collectProjectWorktreeTaskIdsForRemoval: deps.collectProjectWorktreeTaskIdsForRemoval,
				// PRTRACK-1: workspace removal drops task-derived PR tracking demand.
				runPrTrackingReconcilePass: () => {
					void runPrTrackingReconcilePassShared().catch((error) => {
						deps.warn(`[pr-tracking] Reconcile pass after workspace removal failed: ${error}`);
					});
				},
				warn: deps.warn,
				buildProjectsPayload: deps.workspaceRegistry.buildProjectsPayload,
				buildProjectTasksPayload: deps.workspaceRegistry.buildProjectTasksPayload,
				pickDirectoryPathFromSystemDialog: deps.pickDirectoryPathFromSystemDialog,
				serverCwd: process.cwd(),
			}),
			previewApi,
			previewChecksApi,
			previewAccessPolicy: resolvePreviewAccessPolicy(req),
			hooksApi: createHooksApi({
				getWorkspacePathById: deps.workspaceRegistry.getWorkspacePathById,
				ensureTerminalManagerForWorkspace: deps.ensureTerminalManagerForWorkspace,
				broadcastRuntimeWorkspaceStateUpdated: broadcastRuntimeWorkspaceStateUpdatedWithReconcile,
				broadcastTaskReadyForReview: deps.runtimeStateHub.broadcastTaskReadyForReview,
				// ER-08: hook-driven adapters (Pi, OpenCode, …) report turn
				// completion through the to_review hook; the applied checkpoint is
				// the preview Follow signal.
				onTurnCheckpointCaptured: (input) =>
					schedulePreviewTurnCheckpoint({
						scope: { workspaceId: input.workspaceId, workspacePath: input.workspacePath },
						taskId: input.taskId,
						previousCheckpoint: input.previousCheckpoint,
						latestCheckpoint: input.latestCheckpoint,
					}),
				recordTerminalPublicationToolEvent: (event) =>
					prCommentAutomationService.recordPrPublicationToolEvent(event),
			}),
			prTrackingApi: createPrTrackingApi({
				getPrTrackingCoordinator: () => getPrTrackingState().coordinator,
				getPrTrackingStore: () => getPrTrackingState().store,
				// AUTOREV-03: explicit operator episode reset.
				getAutoReviewOrchestrator: () => getPrTrackingState().autoReviewOrchestrator,
				// AUTOREV-07: load global auto-review settings for effective resolution.
				loadGlobalAutoReviewSettings: () => readGlobalRuntimeAutoReviewSettings(),
				// AM-1: durable per-repository auto-merge policies.
				getAutoMergePolicyStore: () => getPrTrackingState().autoMergePolicyStore,
				listManagedWorkspaceBoards,
				broadcastRuntimeWorkspaceStateUpdated: (scope) =>
					broadcastRuntimeWorkspaceStateUpdatedWithReconcile(scope.workspaceId, scope.workspacePath),
				// PRTRACK-1: all subscription reconciliation goes through the
				// shared single-flight pass (never interleaves with the poll-time
				// backstop or board-save triggers).
				runPrTrackingReconcilePass: () => runPrTrackingReconcilePassShared(),
				warn: (message) => deps.warn(`[pr-tracking] ${message}`),
				isTaskWriterActive: probeTaskWriterActive,
				// PRTRACK-1: the SAME shared effective-agent resolver as the
				// comment-automation service — session agent, card override, then
				// workspace default. An unset per-card agentId inherits the
				// workspace agent, which may be unservable.
				getEffectiveTaskAgentId: resolveEffectiveTaskAgentId,
				// PCR-1/PCR-2: conflict signal + explicit Resolve-conflicts dispatch.
				getConflictStateService: () => conflictStateService,
				getConflictRepairService: () => conflictRepairService,
			}),
			recordsApi: createRecordsApi({
				runtimeApi,
				workspaceApi,
				resolveSessions: async (scope) => {
					const persisted = await loadWorkspaceSessionsById(scope.workspaceId);
					const terminalManager = deps.workspaceRegistry.getTerminalManagerForWorkspace(scope.workspaceId);
					const terminal = terminalManager ?? {
						listSummaries: () => [],
						hasActiveProcess: () => false,
					};
					return resolveWorkspaceSessionSummaries(
						persisted,
						terminal,
						deps.runtimeStateHub.listClineTaskSessionSummaries(scope.workspaceId),
					);
				},
			}),
		};
	};

	const trpcHttpHandler = createHTTPHandler({
		basePath: "/api/trpc/",
		router: runtimeAppRouter,
		createContext: async ({ req }) => await createTrpcContext(req),
	});

	const isRemoteMode = isKanbanRemoteHost();
	// ER-02: set once the gateway listener resolves. While the gateway is off,
	// the board keeps its existing (unrestricted) framing, exactly like every
	// deployment that never configured preview DNS/TLS.
	let previewWildcardOrigin: string | null = null;

	const tlsConfig = getKanbanRuntimeTls();
	const requestHandler = async (req: IncomingMessage, res: import("node:http").ServerResponse) => {
		try {
			if (handleHttpRequest(req, res).end) {
				return;
			}

			const requestUrl = new URL(req.url ?? "/", "http://localhost");
			const pathname = normalizeRequestPath(requestUrl.pathname);

			// Passcode gate (remote mode only). The gate writes a complete
			// response for the /api/passcode/* endpoints and 401s unauthenticated
			// /api/* requests; everything else continues through the gate.
			const authGate = await handleRuntimeHttpAuthGate(req, res, pathname, {
				isRemoteMode,
				isTls: tlsConfig !== null,
			});
			if (authGate.handled) {
				return;
			}

			const oauthCallbackResponse = await handleClineMcpOauthCallback(requestUrl);
			if (oauthCallbackResponse) {
				res.writeHead(oauthCallbackResponse.statusCode, {
					"Content-Type": "text/html; charset=utf-8",
					"Cache-Control": "no-store",
				});
				res.end(oauthCallbackResponse.body);
				return;
			}
			if (pathname.startsWith("/api/trpc")) {
				await trpcHttpHandler(req, res);
				return;
			}
			// DIAG-3: full-fidelity diagnostics download, dispatched after the
			// auth gate and before the unmatched /api/ 404. Streams the
			// schemaVersion 3 bundle to the response; never writes host files.
			if (pathname === TASK_DIAGNOSTICS_DOWNLOAD_PATHNAME) {
				await handleTaskDiagnosticsDownload(req, res, requestUrl, {
					buildExportPlan: (scope, taskId) => buildRuntimeApi().buildTaskDiagnosticsExportPlan(scope, taskId),
					warn: deps.warn,
				});
				return;
			}
			if (pathname.startsWith("/api/")) {
				res.writeHead(404, { "Content-Type": "application/json; charset=utf-8" });
				res.end('{"error":"Not found"}');
				return;
			}

			const asset = await readAsset(webUiDir, pathname);
			const assetHeaders: Record<string, string> = {
				"Content-Type": asset.contentType,
				"Cache-Control": "no-store",
			};
			// ER-02: with a preview gateway configured, the board's frame policy is
			// scoped to its own origin plus the configured preview origins (and only
			// documents; see `boardFramePolicyHeader`).
			if (asset.contentType === "text/html; charset=utf-8") {
				Object.assign(assetHeaders, boardFramePolicyHeader(previewWildcardOrigin));
			}
			res.writeHead(200, assetHeaders);
			res.end(asset.content);
		} catch {
			res.writeHead(404, { "Content-Type": "text/plain; charset=utf-8" });
			res.end("Not Found");
		}
	};
	const server = tlsConfig
		? createHttpsServer({ key: tlsConfig.key, cert: tlsConfig.cert }, requestHandler)
		: createServer(requestHandler);
	server.on("upgrade", (request, socket, head) => {
		if (handleSocketUpgrade(request, socket).end) {
			return;
		}

		let requestUrl: URL;
		try {
			requestUrl = new URL(request.url ?? "/", getKanbanRuntimeOrigin());
		} catch {
			socket.destroy();
			return;
		}
		if (normalizeRequestPath(requestUrl.pathname) !== "/api/runtime/ws") {
			return;
		}
		// ── Passcode gate for WebSocket upgrades (remote mode only) ──────────
		const passcodeActive = isRemoteMode && isPasscodeEnabled();
		if (passcodeActive && !isRuntimeRequestAuthenticated(request, tlsConfig !== null)) {
			socket.write("HTTP/1.1 401 Unauthorized\r\nConnection: close\r\n\r\n");
			socket.destroy();
			return;
		}
		// ── End passcode gate ─────────────────────────────────────────────────
		(request as IncomingMessage & { __kanbanUpgradeHandled?: boolean }).__kanbanUpgradeHandled = true;
		const requestedWorkspaceId = requestUrl.searchParams.get("workspaceId")?.trim() || null;
		deps.runtimeStateHub.handleUpgrade(request, socket, head, { requestedWorkspaceId });
	});
	const terminalWebSocketBridge = createTerminalWebSocketBridge({
		server,
		resolveTerminalManager: (workspaceId) => deps.workspaceRegistry.getTerminalManagerForWorkspace(workspaceId),
		isTerminalIoWebSocketPath: (pathname) => normalizeRequestPath(pathname) === "/api/terminal/io",
		isTerminalControlWebSocketPath: (pathname) => normalizeRequestPath(pathname) === "/api/terminal/control",
		validateUpgradeSession:
			isRemoteMode && isPasscodeEnabled()
				? (cookieHeader) => {
						const token = extractSessionTokenFromCookie(cookieHeader, tlsConfig !== null);
						return token !== null && validateSession(token);
					}
				: undefined,
	});
	server.on("upgrade", (request, socket) => {
		const handled = (request as IncomingMessage & { __kanbanUpgradeHandled?: boolean }).__kanbanUpgradeHandled;
		if (handled) {
			return;
		}
		socket.destroy();
	});

	await new Promise<void>((resolveListen, rejectListen) => {
		server.once("error", rejectListen);
		server.listen(getKanbanRuntimePort(), getKanbanRuntimeHost(), () => {
			server.off("error", rejectListen);
			resolveListen();
		});
	});

	const address = server.address();
	if (!address || typeof address === "string") {
		throw new Error("Failed to start local server.");
	}

	// ER-02: the private preview gateway. A missing prerequisite (no opt-in, no
	// DNS suffix, unreadable TLS material, a failed bind) resolves to `null` with
	// a warning: the board keeps serving, previews simply have no origin to be
	// loaded at, and nothing half-listens. It listens on its own TLS port because
	// `__Host-` preview session cookies — the ones a sibling host cannot inject —
	// only exist over HTTPS.
	let previewGateway: RunningPreviewGateway | null = null;
	if (gatewaySettings.enabled) {
		const tlsLoad = await loadPreviewGatewayTls(gatewaySettings);
		if ("reason" in tlsLoad) {
			deps.warn(`[preview] gateway disabled: ${tlsLoad.reason}`);
		} else {
			const boardOrigin = gatewaySettings.boardOrigin ?? getKanbanRuntimeOrigin();
			const started = await startPreviewGateway({
				settings: gatewaySettings,
				tls: tlsLoad.tls,
				isGenerationLive: (target) =>
					getTaskPreviewService({
						workspaceId: target.workspaceId,
						workspacePath: target.workspacePath,
					}).isGenerationLive(target.taskId, target.generationId),
				resolveCurrentPolicy: currentAccessPolicy,
				boardOrigin,
				sharePolicy,
				warn: (message) => deps.warn(`[preview-gateway] ${message}`),
			});
			if (started) {
				previewGateway = started;
				setPreviewGatewayBridge(started.bridge);
				setPreviewShareBridge(started.bridge);
				previewWildcardOrigin = started.wildcardOrigin;
				deps.warn(
					`[preview] gateway listening for ${started.wildcardOrigin} (private ingress must forward TLS for these hosts to this machine).`,
				);
				if (sharePolicy.enabled) {
					deps.warn(
						`[preview] network sharing enabled for ${sharePolicy.projects.length} project(s) and ${sharePolicy.audiences.length} audience(s); the trusted ingress must inject the audience identity headers and the shared edge token.`,
					);
				} else if (sharePolicy.disabledReason) {
					deps.warn(`[preview] ${sharePolicy.disabledReason}`);
				}
			}
		}
	}

	// B-9.6: restart reconciliation — a runtime restart killed in-flight model
	// sessions, so dispatched tasks with no live session and no delivery receipt
	// are relaunched from their recorded base. Fire-and-forget: startup must not
	// block on git worktree verification, and the pass is a no-op when the
	// workspace's taskDispatchPolicy is disabled.
	for (const workspace of deps.workspaceRegistry.listManagedWorkspaces()) {
		if (!workspace.workspacePath) {
			continue;
		}
		const reconcileScope = { workspaceId: workspace.workspaceId, workspacePath: workspace.workspacePath };
		void buildRuntimeApi()
			.reconcileTaskDispatch(reconcileScope)
			.catch((error) => {
				deps.warn(
					`[task-dispatch] Restart reconciliation failed for ${reconcileScope.workspaceId}: ${
						error instanceof Error ? error.message : String(error)
					}`,
				);
			});
		// MERGE-1: crash recovery for the merge-completion → successor dispatch
		// boundary — if the runtime died after a parent moved to Done but
		// before the successor pass ran, the released children are still in
		// the backlog and are re-eligible here (no-op when none exist).
		// Policy-enabled workspaces only: with the task dispatch policy off,
		// users rely on manual starts, and an unrestricted auto-start at
		// every restart would relaunch parked or late-linked cards.
		const startupConfig = await deps.workspaceRegistry.loadScopedRuntimeConfig(reconcileScope).catch(() => null);
		if (shouldRunMergedPrStartupRecovery(startupConfig)) {
			void buildRuntimeApi()
				.dispatchMergedPrSuccessors(reconcileScope, null)
				.catch((error) => {
					deps.warn(
						`[task-dispatch] Merge-completion successor recovery failed for ${reconcileScope.workspaceId}: ${
							error instanceof Error ? error.message : String(error)
						}`,
					);
				});
		}
	}

	// ER-01: startup reconciliation for preview environments. It adopts nothing,
	// releases what a crash left behind (proven by the generation's ownership
	// label), and never relaunches a preview — a reboot must not start one.
	// Background: an unavailable engine warns and leaves the records in place for
	// the next startup rather than blocking Kanban.
	void recoverPreviewOrphans((message) => deps.warn(`[preview] ${message}`)).catch((error: unknown) => {
		deps.warn(`[preview] Startup reconciliation failed: ${error instanceof Error ? error.message : String(error)}`);
	});
	// B-5.7/B-5.9: background maintenance; close() waits for it so no git
	// subprocess outlives the server. A task whose preview could not be drained
	// keeps its worktree, reported as a blocked cleanup.
	const startupMaintenance = runStartupTaskWorkspaceMaintenance(deps.warn, {
		stopTaskPreview: async (scope, taskId) => {
			const outcome = await stopPreviewsForTask(
				{ workspaceId: scope.workspaceId, workspacePath: scope.repoPath },
				taskId,
			);
			return { released: outcome.released, reason: outcome.reason };
		},
	});
	// PRTRACK-0/1: one runtime-wide PR tracking coordinator (created lazily
	// with the durable record store and consumer registry). Starts idle;
	// task-derived subscriptions are reconciled at startup in the background.
	const { coordinator: prTrackingCoordinator } = getPrTrackingState();
	await prTrackingCoordinator.start();
	// AUTOREV-03: startup crash recovery — running run receipts (launch intent
	// persisted, outcome unknown) become needs_attention and their reservations
	// are released only after the durable outcome is persisted. Background;
	// never blocks startup and never blindly duplicates a review.
	void getPrTrackingState()
		.autoReviewOrchestrator.reconcileOnStartup()
		.catch((error) => {
			deps.warn(
				`[auto-review] Startup reconciliation failed: ${error instanceof Error ? error.message : String(error)}`,
			);
		});
	// PRTRACK-1: reconcile task-derived subscriptions at startup (background,
	// fire-and-forget; never blocks startup).
	void runPrTrackingReconcilePassShared().catch((error) => {
		deps.warn(`[pr-tracking] Startup reconcile failed: ${error instanceof Error ? error.message : String(error)}`);
	});
	// BE-01: server-owned task lifecycle automation. Operates autonomously
	// across all managed workspaces with zero connected frontend clients.
	const lifecycleAutomation = createTaskLifecycleAutomationService({
		listManagedWorkspaces: async () => {
			const entries = await listWorkspaceIndexEntries();
			return await Promise.all(
				entries.map(async (entry) => ({
					workspaceId: entry.workspaceId,
					workspacePath: entry.repoPath,
					terminalManager: await deps.ensureTerminalManagerForWorkspace(entry.workspaceId, entry.repoPath),
				})),
			);
		},
		getClineService: async (workspace) => {
			try {
				return await getScopedClineTaskSessionService(workspace);
			} catch {
				return null;
			}
		},
		getPrConsumerRegistry: () => getPrTrackingState().registry,
		loadBoard: async (workspace) => await loadWorkspaceBoardById(workspace.workspaceId),
		moveCard: async (workspace, taskId, targetColumnId) => {
			const result = await mutateWorkspaceState<void>(workspace.workspacePath, (state) => {
				const moved = moveTaskToColumn(state.board, taskId, targetColumnId, { insertAtTop: true });
				return { board: moved.moved ? moved.board : state.board, value: undefined, save: moved.moved };
			});
			return result.saved ? result.state.board : null;
		},
		getGitDeliveryPolicy: async (workspace) => {
			const config = await deps.workspaceRegistry.loadScopedRuntimeConfig(workspace);
			return config.gitDeliveryPolicy ?? null;
		},
		getSelectedAgentId: async (workspace) => {
			const config = await deps.workspaceRegistry.loadScopedRuntimeConfig(workspace);
			return config.selectedAgentId;
		},
		startTaskDelivery: async (workspace, taskId) => {
			const scope = { workspaceId: workspace.workspaceId, workspacePath: workspace.workspacePath };
			return await buildRuntimeApi().startTaskDelivery(scope, { taskId });
		},
		buildPrompt: async (workspace, card, action) => {
			const config = await deps.workspaceRegistry.loadScopedRuntimeConfig(workspace);
			return buildServerTaskGitActionPrompt(action, card.baseRef, config);
		},
		sendPrompt: async (workspace, taskId, agentId, prompt) => {
			const scope = { workspaceId: workspace.workspaceId, workspacePath: workspace.workspacePath };
			const runtimeApi = buildRuntimeApi();
			try {
				const config = await deps.workspaceRegistry.loadScopedRuntimeConfig(scope);
				const resolvedAgentId = agentId ?? config.selectedAgentId ?? null;
				if (resolvedAgentId === "cline") {
					const response = await runtimeApi.sendTaskChatMessage(scope, {
						taskId,
						text: prompt,
						mode: "act",
						source: "automated",
					});
					return response.ok
						? { status: "sent" }
						: { status: "failed", error: response.error ?? "Task chat session is not running." };
				}
				const typed = await runtimeApi.sendTaskSessionInput(scope, {
					taskId,
					text: prompt,
					appendNewline: false,
					paste: true,
				});
				if (!typed.ok) {
					return { status: "failed", error: typed.error ?? "Task session is not running." };
				}
				await new Promise<void>((resolve) => setTimeout(resolve, 200));
				const submitted = await runtimeApi.sendTaskSessionInput(scope, {
					taskId,
					text: "\r",
					appendNewline: false,
				});
				return submitted.ok
					? { status: "sent" }
					: { status: "failed", error: submitted.error ?? "Could not submit the git-action prompt." };
			} catch (error) {
				return {
					status: "unknown",
					error: error instanceof Error ? error.message : String(error),
				};
			}
		},
		completeTask: async (workspace, taskId) => {
			const scope = { workspaceId: workspace.workspaceId, workspacePath: workspace.workspacePath };
			let readyTaskIds: string[] = [];
			await mutateWorkspaceState<void>(workspace.workspacePath, (state) => {
				const result = completeTaskAndGetReadyLinkedTaskIds(state.board, taskId);
				readyTaskIds = result.readyTaskIds;
				return { board: result.board, value: undefined, save: result.moved };
			});
			const [terminalManager, clineService] = await Promise.all([
				deps.ensureTerminalManagerForWorkspace(scope.workspaceId, scope.workspacePath),
				getScopedClineTaskSessionService(scope).catch(() => null),
			]);
			await Promise.all([
				Promise.resolve(terminalManager.stopTaskSession(taskId)),
				clineService ? clineService.stopTaskSession(taskId) : Promise.resolve(null),
			]);
			const config = await deps.workspaceRegistry.loadScopedRuntimeConfig(scope);
			if (config.taskDispatchPolicy?.enabled) {
				await buildRuntimeApi().dispatchReadyTasks(scope);
			} else if (readyTaskIds.length > 0) {
				const receipt = await readTaskDeliveryReceipt(taskId);
				const unlock = evaluateDependentsUnlock(config.gitDeliveryPolicy, receipt);
				if (unlock.allowed) {
					const board = await loadWorkspaceBoardById(scope.workspaceId);
					for (const readyTaskId of readyTaskIds) {
						const card = board.columns
							.flatMap((column) => column.cards)
							.find((entry) => entry.id === readyTaskId);
						if (!card) {
							continue;
						}
						await buildRuntimeApi().startTaskSession(scope, {
							taskId: readyTaskId,
							baseRef: card.baseRef,
							prompt: card.prompt,
							taskTitle: card.title,
							agentId: card.agentId,
							startInPlanMode: card.startInPlanMode,
							images: card.images,
							clineSettings: card.clineSettings,
						});
					}
				}
			}
			if (config.gitDeliveryPolicy?.enabled) {
				const board = await loadWorkspaceBoardById(scope.workspaceId);
				await runTaskWorkspaceMaintenance({
					repoPath: scope.workspacePath,
					board,
					readDeliveryReceipt: readTaskDeliveryReceipt,
					isTaskWriterActive: async (id) => await probeTaskWriterActive(scope.workspaceId, id),
					stopTaskPreview: async (id) => {
						const outcome = await stopPreviewsForTask(
							{ workspaceId: scope.workspaceId, workspacePath: scope.workspacePath },
							id,
						);
						return { released: outcome.released, reason: outcome.reason };
					},
				});
			}
			return await loadWorkspaceBoardById(scope.workspaceId);
		},
		onStateChanged: (workspace) => {
			void deps.runtimeStateHub.broadcastRuntimeWorkspaceStateUpdated(
				workspace.workspaceId,
				workspace.workspacePath,
			);
		},
	});
	// BE-02: server-owned interrupted-session recovery. Reattaches eligible
	// interrupted Pi conversations at startup and on the recovery poll across
	// all indexed workspaces, with zero connected clients. The browser no longer
	// requests automatic restores; the guarded exact-session path is reused, so
	// recovery never sends a prompt or creates a new conversation.
	const sessionRecovery = createSessionRecoveryService({
		listManagedWorkspaces: async () => {
			const entries = await listWorkspaceIndexEntries();
			return await Promise.all(
				entries.map(async (entry) => ({
					workspaceId: entry.workspaceId,
					workspacePath: entry.repoPath,
					terminalManager: await deps.ensureTerminalManagerForWorkspace(entry.workspaceId, entry.repoPath),
				})),
			);
		},
		loadBoard: async (workspace) => await loadWorkspaceBoardById(workspace.workspaceId),
		restoreSession: async (workspace, input) => {
			const scope = { workspaceId: workspace.workspaceId, workspacePath: workspace.workspacePath };
			const response = await buildRuntimeApi().startTaskSession(scope, {
				taskId: input.taskId,
				agentId: "pi",
				prompt: "",
				baseRef: input.baseRef,
				restoreDetachedSession: true,
			});
			return response.ok ? { ok: true } : { ok: false, error: response.error ?? "Session restore failed." };
		},
		onStateChanged: (workspace) => {
			broadcastRuntimeWorkspaceStateUpdatedWithReconcile(workspace.workspaceId, workspace.workspacePath);
		},
		warn: (message) => deps.warn(`[session-recovery] ${message}`),
	});
	lifecycleAutomation.start();
	sessionRecovery.start();
	// AM-4: startup crash recovery — reconcile durable `attempting`
	// auto-merge attempts by READING GitHub first (never by repeating the
	// write). Background; a failure warns and retries at the next startup.
	void getPrTrackingState()
		.autoMergeExecutor.reconcilePending()
		.catch((error) => {
			deps.warn(
				`[pr-tracking] Auto-merge startup reconciliation failed: ${error instanceof Error ? error.message : String(error)}`,
			);
		});
	const activeWorkspaceId = deps.workspaceRegistry.getActiveWorkspaceId();
	const url = activeWorkspaceId
		? buildKanbanRuntimeUrl(`/${encodeURIComponent(activeWorkspaceId)}`)
		: getKanbanRuntimeOrigin();

	return {
		url,
		close: async () => {
			await startupMaintenance;
			lifecycleAutomation.stop();
			sessionRecovery.stop();
			// ER-02: retire every hostname, grant, session, and live upgrade before
			// the process ends. The bridge must be cleared first so no lifecycle hook
			// reached by later shutdown steps queues work on a closed gateway.
			setPreviewGatewayBridge(null);
			setPreviewShareBridge(null);
			if (previewGateway) {
				await previewGateway.close();
				previewGateway = null;
			}
			await prCommentAutomationService.dispose();
			await Promise.all(
				Array.from(clineTaskSessionServiceByWorkspaceId.values()).map(async (service) => {
					await service.dispose();
				}),
			);
			clineTaskSessionServiceByWorkspaceId.clear();
			await clineWatcherRegistry.close();
			await prTrackingCoordinator.stop();
			await deps.runtimeStateHub.close();
			await terminalWebSocketBridge.close();
			await new Promise<void>((resolveClose, rejectClose) => {
				server.close((error) => {
					if (error) {
						rejectClose(error);
						return;
					}
					resolveClose();
				});
			});
		},
	};
}
