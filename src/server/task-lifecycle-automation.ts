// BE-01: server-owned task lifecycle automation.
//
// The backend owns automatic card transitions, Auto PR/Auto Commit eligibility,
// dispatch, completion, and reconciliation. It operates with zero connected
// frontend clients and preserves the previous frontend lifecycle semantics.

import type {
	RuntimeAgentId,
	RuntimeBoardCard,
	RuntimeBoardColumnId,
	RuntimeBoardData,
	RuntimeGitDeliveryPolicy,
	RuntimeGitDeliveryReceipt,
	RuntimeTaskAutoReviewMode,
	RuntimeTaskDeliveryStartResponse,
	RuntimeTaskGitActionPromptAction,
	RuntimeTaskSessionSummary,
} from "../core/api-contract";
import { getTaskColumnId } from "../core/task-board-mutations";
import { mergeSessionSummaries } from "../core/task-display-state";
import {
	type PrConsumerRegistry,
	type PrInstalledConsumers,
	toInstalledConsumerFlags,
} from "../pr-tracking/pr-consumer-registry";
import { evaluatePrLifecycleGate, isCommentServableAgent } from "../pr-tracking/pr-lifecycle-gate";
import { isDeliveryReceiptComplete, readTaskDeliveryReceipt } from "../workspace/git-delivery";
import { probeGitWorkspaceState } from "../workspace/git-sync";
import { hasCommittedTaskChanges, resolveTaskChangeBaseline } from "../workspace/task-change-baseline";
import {
	acquireTaskGitActionPrompt,
	releaseTaskGitActionPrompt,
	type TaskGitActionPromptAcquireStatus,
} from "../workspace/task-git-action-prompt";
import { getTaskWorkspacePathInfo } from "../workspace/task-worktree";

const AUTOMATION_POLL_INTERVAL_MS = 5_000;
const DELIVERY_RETRY_BASE_MS = 60_000;
const DELIVERY_RETRY_MAX_MS = 900_000;

export interface AutomationWorkspaceRef {
	workspaceId: string;
	workspacePath: string;
}

export interface AutomationTerminalManager {
	listSummaries: () => RuntimeTaskSessionSummary[];
	getSummary: (taskId: string) => RuntimeTaskSessionSummary | null;
}

export interface AutomationClineService {
	listSummaries: () => RuntimeTaskSessionSummary[];
}

export interface ManagedAutomationWorkspace extends AutomationWorkspaceRef {
	terminalManager: AutomationTerminalManager;
}

export interface TaskGitMetadata {
	changedFiles: number;
	hasCommittedChanges: boolean | null;
}

export type AutomatedPromptSendResult = {
	status: "sent" | "failed" | "unknown";
	error?: string;
};

export interface TaskLifecycleAutomationDependencies {
	listManagedWorkspaces: () => Promise<ManagedAutomationWorkspace[]>;
	getClineService: (workspace: AutomationWorkspaceRef) => Promise<AutomationClineService | null>;
	getPrConsumerRegistry: () => PrConsumerRegistry;
	loadBoard: (workspace: AutomationWorkspaceRef) => Promise<RuntimeBoardData>;
	moveCard: (
		workspace: AutomationWorkspaceRef,
		taskId: string,
		targetColumnId: RuntimeBoardColumnId,
	) => Promise<RuntimeBoardData | null>;
	/** Test seam; production uses the real git probe. */
	getGitMetadata?: (workspacePath: string, card: RuntimeBoardCard) => Promise<TaskGitMetadata | null>;
	/** Test seam; production uses the durable server-owned acquire record. */
	acquireGitActionPrompt?: (input: {
		workspacePath: string;
		taskId: string;
		action: RuntimeTaskGitActionPromptAction;
		intent: "auto";
	}) => Promise<TaskGitActionPromptAcquireStatus>;
	/** Test seam; production uses the durable server-owned release record. */
	releaseGitActionPrompt?: (input: {
		workspacePath: string;
		taskId: string;
		action: RuntimeTaskGitActionPromptAction;
	}) => Promise<boolean>;
	/** Test seam; production uses the durable delivery receipt. */
	readDeliveryReceipt?: (taskId: string) => Promise<RuntimeGitDeliveryReceipt | null>;
	getGitDeliveryPolicy: (workspace: AutomationWorkspaceRef) => Promise<RuntimeGitDeliveryPolicy | null>;
	getSelectedAgentId: (workspace: AutomationWorkspaceRef) => Promise<RuntimeAgentId | null>;
	startTaskDelivery: (workspace: AutomationWorkspaceRef, taskId: string) => Promise<RuntimeTaskDeliveryStartResponse>;
	buildPrompt: (
		workspace: AutomationWorkspaceRef,
		card: RuntimeBoardCard,
		action: RuntimeTaskGitActionPromptAction,
	) => Promise<string>;
	sendPrompt: (
		workspace: AutomationWorkspaceRef,
		taskId: string,
		agentId: RuntimeAgentId | null,
		prompt: string,
	) => Promise<AutomatedPromptSendResult>;
	completeTask: (workspace: AutomationWorkspaceRef, taskId: string) => Promise<RuntimeBoardData>;
	onStateChanged: (workspace: AutomationWorkspaceRef) => void;
}

export interface TaskLifecycleAutomationService {
	start: () => void;
	stop: () => void;
	reconcileWorkspace: (workspaceId: string) => Promise<void>;
	reconcileAll: () => Promise<void>;
}

interface DeliveryRetryState {
	failures: number;
	nextRetryAt: number;
}

interface AutomationWorkspace extends AutomationWorkspaceRef {
	terminalManager: AutomationTerminalManager;
	board: RuntimeBoardData;
	inFlight: Promise<void> | null;
	deliveryRetries: Map<string, DeliveryRetryState>;
}

interface ResolvedTaskLifecycleAutomationDependencies extends TaskLifecycleAutomationDependencies {
	getGitMetadata: (workspacePath: string, card: RuntimeBoardCard) => Promise<TaskGitMetadata | null>;
	acquireGitActionPrompt: (input: {
		workspacePath: string;
		taskId: string;
		action: RuntimeTaskGitActionPromptAction;
		intent: "auto";
	}) => Promise<TaskGitActionPromptAcquireStatus>;
	releaseGitActionPrompt: (input: {
		workspacePath: string;
		taskId: string;
		action: RuntimeTaskGitActionPromptAction;
	}) => Promise<boolean>;
	readDeliveryReceipt: (taskId: string) => Promise<RuntimeGitDeliveryReceipt | null>;
}

function resolveDependencies(deps: TaskLifecycleAutomationDependencies): ResolvedTaskLifecycleAutomationDependencies {
	return {
		...deps,
		getGitMetadata: deps.getGitMetadata ?? getTaskGitMetadata,
		acquireGitActionPrompt: deps.acquireGitActionPrompt ?? acquireTaskGitActionPrompt,
		releaseGitActionPrompt: deps.releaseGitActionPrompt ?? releaseTaskGitActionPrompt,
		readDeliveryReceipt: deps.readDeliveryReceipt ?? readTaskDeliveryReceipt,
	};
}

function resolveAutoReviewMode(card: RuntimeBoardCard): RuntimeTaskAutoReviewMode {
	return card.autoReviewMode === "pr" ? "pr" : "commit";
}

function hasLinkedPullRequests(card: RuntimeBoardCard): boolean {
	return (card.pullRequests?.length ?? 0) > 0;
}

function isTaskAutoReviewEnabled(card: RuntimeBoardCard): boolean {
	return card.autoReviewEnabled === true;
}

function installedConsumersForCard(
	registry: PrConsumerRegistry,
	card: RuntimeBoardCard,
	selectedAgentId: RuntimeAgentId | null,
): PrInstalledConsumers {
	const installed = toInstalledConsumerFlags(registry);
	return {
		...installed,
		comments: installed.comments && isCommentServableAgent(card.agentId ?? selectedAgentId),
	};
}

async function getTaskGitMetadata(workspacePath: string, card: RuntimeBoardCard): Promise<TaskGitMetadata | null> {
	try {
		const pathInfo = await getTaskWorkspacePathInfo({
			cwd: workspacePath,
			taskId: card.id,
			baseRef: card.baseRef,
		});
		if (!pathInfo.exists) {
			return null;
		}
		const probe = await probeGitWorkspaceState(pathInfo.path);
		const shouldCheckCommitted =
			card.autoReviewEnabled === true &&
			card.autoReviewMode === "pr" &&
			(card.pullRequests?.length ?? 0) === 0 &&
			probe.changedFiles === 0 &&
			probe.headCommit !== null;
		const baseline = shouldCheckCommitted
			? await resolveTaskChangeBaseline({
					cwd: pathInfo.path,
					taskId: card.id,
					baseRef: pathInfo.baseRef,
					headCommit: probe.headCommit ?? undefined,
				}).catch(() => null)
			: null;
		const hasCommittedChanges =
			baseline && probe.headCommit ? await hasCommittedTaskChanges(pathInfo.path, baseline, probe.headCommit) : null;
		return { changedFiles: probe.changedFiles, hasCommittedChanges };
	} catch {
		return null;
	}
}

function hasEligibleGitChanges(metadata: TaskGitMetadata | null, action: RuntimeTaskGitActionPromptAction): boolean {
	if (!metadata) {
		return false;
	}
	if (action === "commit") {
		return metadata.changedFiles > 0;
	}
	// PR #196: Auto PR may deliver either dirty or already-committed work.
	return metadata.changedFiles > 0 || metadata.hasCommittedChanges === true;
}

function deliveryRetryKey(taskId: string, mode: RuntimeTaskAutoReviewMode): string {
	return `${taskId}:${mode}`;
}

function deliveryRetryDelay(failures: number): number {
	const exponent = Math.min(4, Math.max(0, failures - 1));
	return Math.min(DELIVERY_RETRY_MAX_MS, DELIVERY_RETRY_BASE_MS * 2 ** exponent);
}

function isDeliveryRetryBlocked(
	workspace: AutomationWorkspace,
	card: RuntimeBoardCard,
	mode: RuntimeTaskAutoReviewMode,
	receipt: RuntimeGitDeliveryReceipt | null,
	now: number,
): boolean {
	const key = deliveryRetryKey(card.id, mode);
	const retry = workspace.deliveryRetries.get(key);
	if (retry && now < retry.nextRetryAt) {
		return true;
	}
	if (receipt && (receipt.status === "failed" || receipt.status === "paused")) {
		// The durable receipt preserves backoff across a backend restart.
		return now < receipt.updatedAt + deliveryRetryDelay(receipt.attempt);
	}
	return false;
}

function recordDeliveryFailure(
	workspace: AutomationWorkspace,
	key: string,
	receipt: RuntimeGitDeliveryReceipt | null,
): void {
	const previous = workspace.deliveryRetries.get(key);
	const failures = previous ? previous.failures + 1 : 1;
	const attempt = Math.max(failures, receipt?.attempt ?? 0);
	const updatedAt = receipt?.updatedAt ?? Date.now();
	workspace.deliveryRetries.set(key, {
		failures: attempt,
		nextRetryAt: Math.max(Date.now(), updatedAt) + deliveryRetryDelay(attempt),
	});
}

function collectSessionSummaries(
	workspace: AutomationWorkspace,
	clineService: AutomationClineService | null,
): Record<string, RuntimeTaskSessionSummary> {
	return mergeSessionSummaries(workspace.terminalManager.listSummaries(), clineService?.listSummaries() ?? []);
}

function isPromptDispatchBlocked(summary: RuntimeTaskSessionSummary | undefined): boolean {
	if (!summary) {
		return false;
	}
	if (summary.state === "running" || summary.state === "failed" || summary.state === "interrupted") {
		return true;
	}
	return summary.reviewReason === "attention" || summary.reviewReason === "error";
}

function hasSuccessfulPromptCompletion(summary: RuntimeTaskSessionSummary | undefined, sentAt: number): boolean {
	if (!summary || summary.state !== "awaiting_review") {
		return false;
	}
	if (summary.reviewReason !== "hook" && summary.reviewReason !== "exit") {
		return false;
	}
	// A prompt receipt alone is not completion evidence. Require activity after
	// the prompt so a previous Review turn cannot complete the new instruction.
	const hookCompleted = summary.lastHookAt !== null && summary.lastHookAt >= sentAt;
	const laterOutput = (summary.lastOutputAt ?? 0) > sentAt;
	const laterUpdate = summary.updatedAt > sentAt;
	return hookCompleted || laterOutput || laterUpdate;
}

async function refreshBoard(workspace: AutomationWorkspace, deps: ResolvedTaskLifecycleAutomationDependencies) {
	workspace.board = await deps.loadBoard(workspace);
}

async function evaluateCardTransitions(
	workspace: AutomationWorkspace,
	sessions: Record<string, RuntimeTaskSessionSummary>,
	deps: ResolvedTaskLifecycleAutomationDependencies,
): Promise<void> {
	const board = workspace.board;
	for (const column of board.columns) {
		for (const card of column.cards) {
			const summary = sessions[card.id];
			if (!summary) {
				continue;
			}
			let targetColumnId: RuntimeBoardColumnId | null = null;
			if (
				summary.state === "running" &&
				(summary.agentId === "cline" || summary.pid !== null) &&
				column.id === "backlog"
			) {
				targetColumnId = "in_progress";
			} else if (summary.state === "awaiting_review" && column.id === "in_progress") {
				targetColumnId = "review";
			} else if ((summary.state === "running" || summary.state === "paused") && column.id === "review") {
				targetColumnId = "in_progress";
			}
			if (!targetColumnId) {
				continue;
			}
			const nextBoard = await deps.moveCard(workspace, card.id, targetColumnId);
			if (nextBoard) {
				workspace.board = nextBoard;
			}
		}
	}
}

async function evaluateAutoCompletion(
	workspace: AutomationWorkspace,
	sessions: Record<string, RuntimeTaskSessionSummary>,
	deps: ResolvedTaskLifecycleAutomationDependencies,
	deterministicDeliveryEnabled: boolean,
	selectedAgentId: RuntimeAgentId | null,
): Promise<void> {
	const registry = deps.getPrConsumerRegistry();
	const board = workspace.board;
	for (const column of board.columns) {
		if (column.id !== "review") {
			continue;
		}
		for (const card of column.cards) {
			if (!isTaskAutoReviewEnabled(card)) {
				continue;
			}
			const gate = evaluatePrLifecycleGate({
				card,
				installed: installedConsumersForCard(registry, card, selectedAgentId),
			});
			if (gate.legacyCompletionGated) {
				continue;
			}
			// A durable delivery receipt is independent completion evidence.
			const receipt = await deps.readDeliveryReceipt(card.id);
			if (isDeliveryReceiptComplete(receipt)) {
				workspace.board = await deps.completeTask(workspace, card.id);
				continue;
			}
			// B-5.1: deterministic delivery never treats a clean tree as completion evidence.
			if (deterministicDeliveryEnabled) {
				continue;
			}
			const mode = resolveAutoReviewMode(card);
			const promptRecord = card.sentGitActionPrompt?.action === mode ? card.sentGitActionPrompt : null;
			if (!promptRecord) {
				continue;
			}
			const metadata = await deps.getGitMetadata(workspace.workspacePath, card);
			if (!metadata || metadata.changedFiles !== 0) {
				continue;
			}
			if (mode === "pr" && !hasLinkedPullRequests(card)) {
				continue;
			}
			if (!hasSuccessfulPromptCompletion(sessions[card.id], promptRecord.sentAt)) {
				continue;
			}
			workspace.board = await deps.completeTask(workspace, card.id);
		}
	}
}

async function evaluateAndDispatchAutoAction(
	workspace: AutomationWorkspace,
	card: RuntimeBoardCard,
	sessions: Record<string, RuntimeTaskSessionSummary>,
	deps: ResolvedTaskLifecycleAutomationDependencies,
	deterministicDeliveryEnabled: boolean,
	selectedAgentId: RuntimeAgentId | null,
): Promise<void> {
	if (getTaskColumnId(workspace.board, card.id) !== "review" || !isTaskAutoReviewEnabled(card)) {
		return;
	}
	const mode = resolveAutoReviewMode(card);
	if (mode === "pr" && hasLinkedPullRequests(card)) {
		return;
	}
	const gate = evaluatePrLifecycleGate({
		card,
		installed: installedConsumersForCard(deps.getPrConsumerRegistry(), card, selectedAgentId),
	});
	if (gate.legacyCompletionGated || card.sentGitActionPrompt?.action === mode) {
		return;
	}
	const summary = sessions[card.id];
	if (!deterministicDeliveryEnabled && isPromptDispatchBlocked(summary)) {
		return;
	}
	const metadata = await deps.getGitMetadata(workspace.workspacePath, card);
	if (!metadata || !hasEligibleGitChanges(metadata, mode)) {
		return;
	}
	if (deterministicDeliveryEnabled) {
		const retryKey = deliveryRetryKey(card.id, mode);
		const receipt = await deps.readDeliveryReceipt(card.id);
		if (isDeliveryRetryBlocked(workspace, card, mode, receipt, Date.now())) {
			return;
		}
		try {
			const response = await deps.startTaskDelivery(workspace, card.id);
			await refreshBoard(workspace, deps);
			if (response.ok && isDeliveryReceiptComplete(response.receipt)) {
				workspace.deliveryRetries.delete(retryKey);
				workspace.board = await deps.completeTask(workspace, card.id);
			} else {
				recordDeliveryFailure(workspace, retryKey, response.receipt ?? receipt);
			}
		} catch {
			// A failed or uncertain delivery must not fall back to a model prompt.
			recordDeliveryFailure(workspace, retryKey, receipt);
		}
		return;
	}
	const prompt = await deps.buildPrompt(workspace, card, mode);
	const acquireStatus = await deps.acquireGitActionPrompt({
		workspacePath: workspace.workspacePath,
		taskId: card.id,
		action: mode,
		intent: "auto",
	});
	if (acquireStatus !== "acquired") {
		return;
	}
	await refreshBoard(workspace, deps);
	const agentId = summary?.agentId ?? card.agentId ?? null;
	let result: AutomatedPromptSendResult;
	try {
		result = await deps.sendPrompt(workspace, card.id, agentId, prompt);
	} catch {
		// Acceptance is uncertain. Keep the durable record so a retry cannot
		// blindly duplicate an instruction that may already have reached the agent.
		result = { status: "unknown" };
	}
	if (result.status === "failed") {
		await deps.releaseGitActionPrompt({
			workspacePath: workspace.workspacePath,
			taskId: card.id,
			action: mode,
		});
		await refreshBoard(workspace, deps);
	}
}

async function reconcileWorkspace(
	workspace: AutomationWorkspace,
	deps: ResolvedTaskLifecycleAutomationDependencies,
): Promise<void> {
	await refreshBoard(workspace, deps);
	const clineService = await deps.getClineService(workspace).catch(() => null);
	const sessions = collectSessionSummaries(workspace, clineService);
	const gitDeliveryPolicy = await deps.getGitDeliveryPolicy(workspace);
	const selectedAgentId = await deps.getSelectedAgentId(workspace);
	const deterministicDeliveryEnabled = gitDeliveryPolicy?.enabled === true;
	await evaluateCardTransitions(workspace, sessions, deps);
	await evaluateAutoCompletion(workspace, sessions, deps, deterministicDeliveryEnabled, selectedAgentId);
	const reviewCards = workspace.board.columns.find((column) => column.id === "review")?.cards ?? [];
	for (const card of reviewCards) {
		await evaluateAndDispatchAutoAction(
			workspace,
			card,
			sessions,
			deps,
			deterministicDeliveryEnabled,
			selectedAgentId,
		);
	}
	deps.onStateChanged(workspace);
}

export function createTaskLifecycleAutomationService(
	deps: TaskLifecycleAutomationDependencies,
): TaskLifecycleAutomationService {
	const resolvedDeps = resolveDependencies(deps);
	const workspaces = new Map<string, AutomationWorkspace>();
	let pollTimer: NodeJS.Timeout | null = null;
	let managedReconcileInFlight: Promise<void> | null = null;
	let stopped = false;

	const ensureWorkspace = (managed: ManagedAutomationWorkspace): AutomationWorkspace => {
		let workspace = workspaces.get(managed.workspaceId);
		if (!workspace) {
			workspace = {
				workspaceId: managed.workspaceId,
				workspacePath: managed.workspacePath,
				terminalManager: managed.terminalManager,
				board: { columns: [], dependencies: [] },
				inFlight: null,
				deliveryRetries: new Map(),
			};
			workspaces.set(managed.workspaceId, workspace);
		}
		workspace.workspacePath = managed.workspacePath;
		workspace.terminalManager = managed.terminalManager;
		return workspace;
	};

	const runWorkspaceReconcile = (workspace: AutomationWorkspace): Promise<void> => {
		if (workspace.inFlight) {
			return workspace.inFlight;
		}
		const promise = reconcileWorkspace(workspace, resolvedDeps).finally(() => {
			workspace.inFlight = null;
		});
		workspace.inFlight = promise;
		return promise;
	};

	const reconcileAll = (): Promise<void> => {
		if (managedReconcileInFlight) {
			return managedReconcileInFlight;
		}
		const promise = (async () => {
			if (stopped) {
				return;
			}
			const managed = await resolvedDeps.listManagedWorkspaces();
			const activeIds = new Set(managed.filter((entry) => entry.workspacePath).map((entry) => entry.workspaceId));
			for (const [workspaceId] of workspaces) {
				if (!activeIds.has(workspaceId)) {
					workspaces.delete(workspaceId);
				}
			}
			await Promise.all(
				managed.map(async (entry) => {
					if (!entry.workspacePath) {
						return;
					}
					await runWorkspaceReconcile(ensureWorkspace(entry));
				}),
			);
		})().finally(() => {
			managedReconcileInFlight = null;
		});
		managedReconcileInFlight = promise;
		return promise;
	};

	return {
		start: () => {
			if (pollTimer) {
				return;
			}
			stopped = false;
			void reconcileAll().catch(() => {});
			pollTimer = setInterval(() => {
				void reconcileAll().catch(() => {});
			}, AUTOMATION_POLL_INTERVAL_MS);
			pollTimer.unref();
		},
		stop: () => {
			stopped = true;
			if (pollTimer) {
				clearInterval(pollTimer);
				pollTimer = null;
			}
			workspaces.clear();
		},
		reconcileWorkspace: async (workspaceId: string) => {
			if (stopped) {
				return;
			}
			const managed = (await resolvedDeps.listManagedWorkspaces()).find(
				(entry) => entry.workspaceId === workspaceId,
			);
			if (!managed?.workspacePath) {
				workspaces.delete(workspaceId);
				return;
			}
			await runWorkspaceReconcile(ensureWorkspace(managed));
		},
		reconcileAll,
	};
}
