// BE-01: server-owned task lifecycle automation.
//
// Migrates automatic card transitions, Auto PR, and Auto Commit orchestration
// from the browser to the backend. The service operates autonomously across
// all managed workspaces with zero connected frontend clients.
//
// Responsibilities:
// - Observe agent session state changes (running, awaiting_review, etc.)
// - Move cards between columns based on authoritative session events
// - Evaluate Auto PR/Commit eligibility (committed-only for PR, uncommitted for commit)
// - Dispatch git action prompts to agents with durable dedupe records
// - Complete tasks based on delivery receipts or clean worktree evidence
// - Reconcile at startup and periodically across all managed projects
//
// Preserves existing semantics:
// - Committed-only Auto PR eligibility (PR #196)
// - Uncommitted-change eligibility for Auto Commit
// - Linked-PR suppression (no Auto PR when PR already linked)
// - PR lifecycle gates (PRTRACK-1)
// - Never mistake permission requests, failed turns, or interrupted sessions for completion
import type {
	RuntimeBoardCard,
	RuntimeBoardData,
	RuntimeTaskAutoReviewMode,
	RuntimeTaskGitActionPromptAction,
	RuntimeTaskSessionSummary,
} from "../core/api-contract";
import { getTaskColumnId, moveTaskToColumn } from "../core/task-board-mutations";
import { isLiveTaskSessionState } from "../core/task-display-state";
import { evaluatePrLifecycleGate } from "../pr-tracking/pr-lifecycle-gate";
import { toInstalledConsumerFlags, type PrConsumerRegistry } from "../pr-tracking/pr-consumer-registry";
import { acquireTaskGitActionPrompt, releaseTaskGitActionPrompt } from "../workspace/task-git-action-prompt";
import { mutateWorkspaceState } from "../state/workspace-state";
import type { TerminalSessionManager } from "../terminal/session-manager";
import type { ClineTaskSessionService } from "../cline-sdk/cline-task-session-service";
import { probeGitWorkspaceState } from "../workspace/git-sync";
import { hasCommittedTaskChanges, resolveTaskChangeBaseline } from "../workspace/task-change-baseline";
import { getTaskWorkspacePathInfo } from "../workspace/task-worktree";
import { isDeliveryReceiptComplete, readTaskDeliveryReceipt } from "../workspace/git-delivery";

const AUTOMATION_POLL_INTERVAL_MS = 5_000;

interface AutomationWorkspace {
	workspaceId: string;
	workspacePath: string;
	board: RuntimeBoardData;
	terminalManager: TerminalSessionManager | null;
	clineService: ClineTaskSessionService | null;
	pollTimer: NodeJS.Timeout | null;
}

export interface TaskLifecycleAutomationDependencies {
	listManagedWorkspaces: () => Array<{
		workspaceId: string;
		workspacePath: string | null;
		terminalManager: TerminalSessionManager;
	}>;
	getClineService: (workspaceId: string) => ClineTaskSessionService | null;
	getPrConsumerRegistry: () => PrConsumerRegistry;
	onStateChanged: (workspaceId: string, workspacePath: string) => void;
}

export interface TaskLifecycleAutomationService {
	start: () => void;
	stop: () => void;
	reconcileWorkspace: (workspaceId: string) => Promise<void>;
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

async function getTaskGitMetadata(
	workspacePath: string,
	card: RuntimeBoardCard,
): Promise<{ changedFiles: number; hasCommittedChanges: boolean | null } | null> {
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
			baseline && probe.headCommit
				? await hasCommittedTaskChanges(pathInfo.path, baseline, probe.headCommit)
				: null;
		return {
			changedFiles: probe.changedFiles,
			hasCommittedChanges,
		};
	} catch {
		return null;
	}
}

function hasEligibleGitChanges(
	metadata: { changedFiles: number; hasCommittedChanges: boolean | null } | null,
	action: RuntimeTaskGitActionPromptAction,
): boolean {
	if (!metadata) {
		return false;
	}
	if (action === "commit") {
		return metadata.changedFiles > 0;
	}
	// Auto PR: committed-only eligibility (PR #196) — dirty OR committed changes
	return metadata.changedFiles > 0 || metadata.hasCommittedChanges === true;
}

function shouldSuppressAutoPr(card: RuntimeBoardCard, mode: RuntimeTaskAutoReviewMode): boolean {
	return mode === "pr" && hasLinkedPullRequests(card);
}

function getSessionSummary(
	workspace: AutomationWorkspace,
	taskId: string,
): RuntimeTaskSessionSummary | null {
	const terminalSummary = workspace.terminalManager?.getSummary(taskId) ?? null;
	const clineSummaries = workspace.clineService?.listSummaries() ?? [];
	const clineSummary = clineSummaries.find((s) => s.taskId === taskId) ?? null;
	// Prefer the newer summary
	if (!terminalSummary) return clineSummary;
	if (!clineSummary) return terminalSummary;
	return terminalSummary.updatedAt >= clineSummary.updatedAt ? terminalSummary : clineSummary;
}

async function sendGitActionPrompt(
	workspace: AutomationWorkspace,
	card: RuntimeBoardCard,
	action: RuntimeTaskGitActionPromptAction,
): Promise<boolean> {
	const prompt =
		action === "commit"
			? "When you are done, please commit your changes."
			: "When you are done, please commit your changes and open a pull request.";
	try {
		if (workspace.terminalManager) {
			const summary = workspace.terminalManager.writeInput(card.id, Buffer.from(prompt, "utf8"));
			return summary !== null;
		}
		if (workspace.clineService) {
			const summary = await workspace.clineService.sendTaskSessionInput(card.id, prompt);
			return summary !== null;
		}
		return false;
	} catch {
		return false;
	}
}

async function refreshBoard(workspace: AutomationWorkspace): Promise<void> {
	try {
		const state = await mutateWorkspaceState(workspace.workspacePath, (current) => ({
			board: current.board,
			value: null,
			save: false,
		}));
		workspace.board = state.state.board;
	} catch {
		// Ignore — next poll will retry
	}
}

async function evaluateAndDispatchAutoAction(
	workspace: AutomationWorkspace,
	card: RuntimeBoardCard,
	registry: PrConsumerRegistry,
): Promise<void> {
	const columnId = getTaskColumnId(workspace.board, card.id);
	if (columnId !== "review") {
		return;
	}
	if (!isTaskAutoReviewEnabled(card)) {
		return;
	}
	const mode = resolveAutoReviewMode(card);
	if (shouldSuppressAutoPr(card, mode)) {
		return;
	}
	// PR lifecycle gate: skip if an installed consumer owns the linked PR workflow
	const gate = evaluatePrLifecycleGate({
		card,
		installed: toInstalledConsumerFlags(registry),
	});
	if (gate.legacyCompletionGated) {
		return;
	}
	const summary = getSessionSummary(workspace, card.id);
	// Do not inject mid-turn; wait for the session to stop
	if (summary && summary.state === "running") {
		return;
	}
	// Check server-owned dedupe record
	if (card.sentGitActionPrompt?.action === mode) {
		return;
	}
	const metadata = await getTaskGitMetadata(workspace.workspacePath, card);
	if (!hasEligibleGitChanges(metadata, mode)) {
		return;
	}
	// Acquire the server-owned dedupe record
	const acquireStatus = await acquireTaskGitActionPrompt({
		workspacePath: workspace.workspacePath,
		taskId: card.id,
		action: mode,
		intent: "auto",
	});
	if (acquireStatus !== "acquired") {
		return;
	}
	// Send the prompt
	const sent = await sendGitActionPrompt(workspace, card, mode);
	if (!sent) {
		// Release the record on failed send so the auto path can retry
		await releaseTaskGitActionPrompt({
			workspacePath: workspace.workspacePath,
			taskId: card.id,
			action: mode,
		});
	}
}

async function evaluateCardTransitions(workspace: AutomationWorkspace): Promise<void> {
	const sessions = new Map<string, RuntimeTaskSessionSummary>();
	if (workspace.terminalManager) {
		for (const summary of workspace.terminalManager.listSummaries()) {
			sessions.set(summary.taskId, summary);
		}
	}
	if (workspace.clineService) {
		for (const summary of workspace.clineService.listSummaries()) {
			const existing = sessions.get(summary.taskId);
			if (!existing || summary.updatedAt > existing.updatedAt) {
				sessions.set(summary.taskId, summary);
			}
		}
	}
	let changed = false;
	for (const column of workspace.board.columns) {
		for (const card of column.cards) {
			const summary = sessions.get(card.id);
			if (!summary) continue;
			const currentColumnId = column.id;
			// Backlog → In Progress when session starts running
			if (
				summary.state === "running" &&
				(summary.agentId === "cline" || summary.pid !== null) &&
				currentColumnId === "backlog"
			) {
				const result = await mutateWorkspaceState(workspace.workspacePath, (state) => {
					const moved = moveTaskToColumn(state.board, card.id, "in_progress");
					return { board: moved.moved ? moved.board : state.board, value: null, save: moved.moved };
				});
				if (result.saved) changed = true;
				continue;
			}
			// In Progress → Review when session reaches awaiting_review
			if (summary.state === "awaiting_review" && currentColumnId === "in_progress") {
				const result = await mutateWorkspaceState(workspace.workspacePath, (state) => {
					const moved = moveTaskToColumn(state.board, card.id, "review");
					return { board: moved.moved ? moved.board : state.board, value: null, save: moved.moved };
				});
				if (result.saved) changed = true;
				continue;
			}
			// Review → In Progress when session resumes (running or paused)
			if (
				(summary.state === "running" || summary.state === "paused") &&
				currentColumnId === "review"
			) {
				const result = await mutateWorkspaceState(workspace.workspacePath, (state) => {
					const moved = moveTaskToColumn(state.board, card.id, "in_progress");
					return { board: moved.moved ? moved.board : state.board, value: null, save: moved.moved };
				});
				if (result.saved) changed = true;
			}
		}
	}
	if (changed) {
		await refreshBoard(workspace);
	}
}

async function evaluateAutoCompletion(
	workspace: AutomationWorkspace,
	registry: PrConsumerRegistry,
): Promise<void> {
	let changed = false;
	for (const column of workspace.board.columns) {
		if (column.id !== "review") continue;
		for (const card of column.cards) {
			if (!isTaskAutoReviewEnabled(card)) continue;
			const mode = resolveAutoReviewMode(card);
			if (shouldSuppressAutoPr(card, mode)) continue;
			const gate = evaluatePrLifecycleGate({
				card,
				installed: toInstalledConsumerFlags(registry),
			});
			if (gate.legacyCompletionGated) continue;
			const summary = getSessionSummary(workspace, card.id);
			if (summary && isLiveTaskSessionState(summary.state)) continue;
			const metadata = await getTaskGitMetadata(workspace.workspacePath, card);
			if (!metadata) continue;
			// Complete when: delivery receipt exists OR clean worktree with eligible changes
			const receipt = await readTaskDeliveryReceipt(card.id);
			const hasDeliveryReceipt = isDeliveryReceiptComplete(receipt);
			const isClean = metadata.changedFiles === 0;
			const hasEligibleChanges = hasEligibleGitChanges(metadata, mode);
			if (hasDeliveryReceipt || (isClean && hasEligibleChanges)) {
				const result = await mutateWorkspaceState(workspace.workspacePath, (state) => {
					const moved = moveTaskToColumn(state.board, card.id, "done");
					return { board: moved.moved ? moved.board : state.board, value: null, save: moved.moved };
				});
				if (result.saved) changed = true;
			}
		}
	}
	if (changed) {
		await refreshBoard(workspace);
	}
}

async function reconcileWorkspace(
	workspace: AutomationWorkspace,
	deps: TaskLifecycleAutomationDependencies,
): Promise<void> {
	await refreshBoard(workspace);
	await evaluateCardTransitions(workspace);
	await evaluateAutoCompletion(workspace, deps.getPrConsumerRegistry());
	// Evaluate Auto PR/Commit for Review cards
	for (const column of workspace.board.columns) {
		if (column.id !== "review") continue;
		for (const card of column.cards) {
			await evaluateAndDispatchAutoAction(workspace, card, deps.getPrConsumerRegistry());
		}
	}
	deps.onStateChanged(workspace.workspaceId, workspace.workspacePath);
}

export function createTaskLifecycleAutomationService(
	deps: TaskLifecycleAutomationDependencies,
): TaskLifecycleAutomationService {
	const workspaces = new Map<string, AutomationWorkspace>();

	const ensureWorkspace = (workspaceId: string, workspacePath: string | null, terminalManager: TerminalSessionManager) => {
		if (!workspacePath) return null;
		let workspace = workspaces.get(workspaceId);
		if (!workspace) {
			workspace = {
				workspaceId,
				workspacePath,
				board: { columns: [], dependencies: [] },
				terminalManager,
				clineService: deps.getClineService(workspaceId),
				pollTimer: null,
			};
			workspaces.set(workspaceId, workspace);
		}
		workspace.terminalManager = terminalManager;
		workspace.clineService = deps.getClineService(workspaceId);
		return workspace;
	};

	const startPolling = (workspace: AutomationWorkspace) => {
		if (workspace.pollTimer) return;
		workspace.pollTimer = setInterval(() => {
			void reconcileWorkspace(workspace, deps).catch(() => {
				// Ignore transient errors; next poll will retry
			});
		}, AUTOMATION_POLL_INTERVAL_MS);
		workspace.pollTimer.unref();
	};

	return {
		start: () => {
			for (const managed of deps.listManagedWorkspaces()) {
				const workspace = ensureWorkspace(
					managed.workspaceId,
					managed.workspacePath,
					managed.terminalManager,
				);
				if (!workspace) continue;
				startPolling(workspace);
				void reconcileWorkspace(workspace, deps).catch(() => {});
			}
		},
		stop: () => {
			for (const workspace of workspaces.values()) {
				if (workspace.pollTimer) {
					clearInterval(workspace.pollTimer);
					workspace.pollTimer = null;
				}
			}
			workspaces.clear();
		},
		reconcileWorkspace: async (workspaceId: string) => {
			const workspace = workspaces.get(workspaceId);
			if (!workspace) return;
			await reconcileWorkspace(workspace, deps);
		},
	};
}
