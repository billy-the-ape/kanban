import type {
	RuntimeAgentId,
	RuntimeBoardColumnId,
	RuntimeTaskAutoReviewMode,
	RuntimeTaskClineSettings,
	RuntimeTaskConflictRepairRecord,
	RuntimeTaskImage,
	RuntimeTaskPullRequest,
} from "@/runtime/types";

export type BoardColumnId = RuntimeBoardColumnId;

export type TaskAutoReviewMode = RuntimeTaskAutoReviewMode;
export type TaskImage = RuntimeTaskImage;

export const DEFAULT_TASK_AUTO_REVIEW_MODE: TaskAutoReviewMode = "commit";

export function resolveTaskAutoReviewMode(mode: TaskAutoReviewMode | null | undefined): TaskAutoReviewMode {
	if (mode === "pr") {
		return mode;
	}
	return DEFAULT_TASK_AUTO_REVIEW_MODE;
}

export function getTaskAutoReviewActionLabel(mode: TaskAutoReviewMode | null | undefined): string {
	const resolvedMode = resolveTaskAutoReviewMode(mode);
	if (resolvedMode === "pr") {
		return "PR";
	}
	return "commit";
}

export function getTaskAutoReviewCancelButtonLabel(mode: TaskAutoReviewMode | null | undefined): string {
	const resolvedMode = resolveTaskAutoReviewMode(mode);
	if (resolvedMode === "pr") {
		return "Cancel Auto-PR";
	}
	return "Cancel Auto-commit";
}

export interface BoardCard {
	id: string;
	title: string;
	prompt: string;
	startInPlanMode: boolean;
	autoReviewEnabled?: boolean;
	autoReviewMode?: TaskAutoReviewMode;
	images?: TaskImage[];
	agentId?: RuntimeAgentId;
	clineSettings?: RuntimeTaskClineSettings;
	/** PRLINK-0: pull requests linked to this task (server-owned; optional on cards). */
	pullRequests?: RuntimeTaskPullRequest[];
	/** PRTRACK-1: auto address PR review comments (server-owned; absent reads false). */
	autoAddressComments?: boolean;
	/** PRTRACK-1: auto complete the task when the selected PR merges (server-owned; absent reads false). */
	autoFinishOnMerge?: boolean;
	/** AM: auto-merge when CI passes (server-owned; absent reads true — the opt-in is default on). */
	autoMergeWhenApproved?: boolean;
	/** AUTOREV-01/07: auto-review settings (server-owned; absent reads default-on/inherit). */
	autoPrReviewEnabled?: boolean;
	autoReviewHarnessOverride?: string | null;
	autoReviewMaxIterationsOverride?: number | null;
	autoReviewCanApproveOverride?: boolean | null;
	/** PRTRACK-1: the selected Automation PR canonical key (server-owned). */
	selectedAutomationPrKey?: string;
	/** PRTRACK-1: optimistic-concurrency revision shared by the server-owned settings block. */
	settingsRevision?: number;
	/** LASTPROMPT: the latest user-authored task-chat prompt (server-owned).
	 * Display-only: the card preview falls back to `prompt` when absent.
	 */
	lastPrompt?: string;
	/** LASTPROMPT: acceptance timestamp of `lastPrompt` (server-owned). */
	lastPromptAt?: number;
	/**
	 * AUTOGIT: a generated auto git-action prompt (commit or PR) was already
	 * delivered to this task's session during the current review episode
	 * (server-owned; cleared automatically when the card leaves Review).
	 */
	sentGitActionPrompt?: { action: "commit" | "pr"; sentAt: number };
	/**
	 * PCR-2: the last explicit conflict-repair dispatch for the task's
	 * Automation PR (server-owned, keyed by the head SHA it was dispatched
	 * against; see `docs/runtime/pr-conflict-repair.md`).
	 */
	conflictRepair?: RuntimeTaskConflictRepairRecord;
	baseRef: string;
	/** UPD-0: missing values normalize to true; an explicit false disables the pre-start base refresh. */
	updateBaseRefBeforeStart?: boolean;
	createdAt: number;
	updatedAt: number;
}

export interface BoardColumn {
	id: BoardColumnId;
	title: string;
	cards: BoardCard[];
}

export interface BoardDependency {
	id: string;
	fromTaskId: string;
	toTaskId: string;
	createdAt: number;
}

export interface BoardData {
	columns: BoardColumn[];
	dependencies: BoardDependency[];
}

export interface ReviewTaskWorkspaceSnapshot {
	taskId: string;
	path: string;
	branch: string | null;
	isDetached: boolean;
	headCommit: string | null;
	changedFiles: number | null;
	hasCommittedChanges?: boolean | null;
	additions: number | null;
	deletions: number | null;
}

export interface CardSelection {
	card: BoardCard;
	column: BoardColumn;
	allColumns: BoardColumn[];
}
