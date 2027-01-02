// B-9: backend-owned sequential task dispatch ("reliable queue").
//
// When taskDispatchPolicy.enabled, the backend — not the browser — decides
// which backlog tasks are ready: every prerequisite must sit in the done
// column and carry a delivery receipt in {delivered, no_op}. The base SHA is
// resolved from the delivered prerequisite receipts, a fresh-context prompt is
// built, the card is moved to in_progress, and a fresh session is launched.
// Up to workerLimit model workers per workspace hold a slot at a time.
// Dispatch records are persisted before launch so restart reconciliation can
// recover in-flight work (B-9.6), and failed launches retry with a bounded
// attempt cap (B-9.7).
import { join } from "node:path";
import { baseTaskIdForReviewSessionId } from "../cline-sdk/cline-review-session-service";
import type { RuntimeConfigState } from "../config/runtime-config";
import { getRuntimeAgentCapabilities } from "../core/agent-capabilities";
import type {
	GitHubPrMergeCompletion,
	RuntimeBoardCard,
	RuntimeBoardColumnId,
	RuntimeBoardData,
	RuntimeGitDeliveryReceipt,
	RuntimeTaskDispatchPolicy,
	RuntimeTaskDispatchPrerequisite,
	RuntimeTaskDispatchReconcileResponse,
	RuntimeTaskDispatchRecord,
	RuntimeTaskDispatchRunResponse,
	RuntimeTaskDispatchStatusResponse,
	RuntimeTaskDispatchTaskView,
	RuntimeTaskSessionSummary,
} from "../core/api-contract";
import { runtimeAgentIdSchema } from "../core/api-contract";
import { getTaskColumnId, moveTaskToColumn } from "../core/task-board-mutations";
import { isLiveTaskSessionState } from "../core/task-display-state";
import { checkTaskLaunchRequirements } from "../core/task-launch-requirements";
import { lockedFileSystem } from "../fs/locked-file-system";
import { getWorkspaceDirectoryPath } from "../state/workspace-state";
import { isDetachedPiRestoreCandidate } from "../terminal/pi-session-restore";
import { logTaskLaunchFailure } from "../terminal/task-launch-failure-log";
import { findMissingAncestorCommits, readGitHeadInfo } from "../workspace/git-utils";
import { prepareInitialTaskWorktree, resolveTaskCwd } from "../workspace/task-worktree";
import { clearTaskDispatchRecord, readTaskDispatchRecord, writeTaskDispatchRecord } from "./dispatch-records";

/** B-9.7: automatic launch/recovery attempts per task before the queue gives up. */
export const TASK_DISPATCH_RETRY_CAP = 3;

/** B-9: the queue is opt-in; one model worker per workspace by default. */
export const TASK_DISPATCH_DEFAULT_POLICY: RuntimeTaskDispatchPolicy = { enabled: false, workerLimit: 1 };

/**
 * MERGE-1: gate for the startup successor-recovery pass. Only
 * policy-enabled workspaces run it: with the task dispatch policy disabled,
 * users rely on manual starts, and an unrestricted auto-start of every
 * merge-ready backlog card at every restart would relaunch parked or
 * late-linked cards. Enabled workspaces already auto-queue ready backlog
 * cards (B-9), so the recovery pass is consistent with the mode.
 */
export function shouldRunMergedPrStartupRecovery(config: RuntimeConfigState | null): boolean {
	return (config?.taskDispatchPolicy ?? TASK_DISPATCH_DEFAULT_POLICY).enabled;
}

const TASK_DISPATCH_LOCK_DIR_NAME = "dispatch";

export interface TaskDispatchSessionStartInput {
	taskId: string;
	baseRef: string;
	prompt: string;
	taskTitle: string;
	/**
	 * AA-UNSUPPORTED: the launch settings saved on the card, forwarded verbatim so
	 * the queued launch is the launch the readiness guard vetted. Without them the
	 * queue validated the card's agent + plan mode and then started the workspace
	 * default agent in Act mode with no attachments — which both silently
	 * downgraded a plan request and blocked cards whose settings the agent that
	 * would actually run honors. See `dispatchSingleTask`.
	 */
	agentId?: RuntimeBoardCard["agentId"];
	startInPlanMode?: RuntimeBoardCard["startInPlanMode"];
	images?: RuntimeBoardCard["images"];
	clineSettings?: RuntimeBoardCard["clineSettings"];
}

export interface TaskDispatchSessionStartResult {
	ok: boolean;
	error?: string;
	summary?: RuntimeTaskSessionSummary | null;
}

export interface TaskDispatchWorktreePreparation {
	ok: boolean;
	worktreePath: string | null;
	/** Verified baseline commit for the worktree (its actual HEAD). */
	baseSha: string | null;
	error: string | null;
}

/** A task session as the runtime sees it right now. */
export interface TaskDispatchSessionSnapshot {
	summary: RuntimeTaskSessionSummary;
	/**
	 * True only when a process or SDK turn is running for the task in this
	 * runtime. Summaries hydrated from disk after a restart are not live, even
	 * when their persisted state still reads "running".
	 */
	live: boolean;
	/**
	 * True while this session's start is queued for a model slot: there is no
	 * process yet, so `live` is false, yet the card still owns the worker slot
	 * the dispatch pass gave it and its CLI launches as soon as the model frees.
	 */
	waitingForCapacity?: boolean;
}

/**
 * Build session snapshots from the runtime's session sources. Terminal
 * summaries include ones hydrated from disk at startup, which have no process
 * behind them. Cline summaries only exist in memory, so a running Cline
 * summary is a turn running in this runtime. B-11.2: review/repair sessions
 * are in-memory Cline sessions too and hold the base task's worker slot, so
 * they are scoped to the base task id.
 */
export function collectTaskDispatchSessions(input: {
	terminal: {
		listSummaries: () => RuntimeTaskSessionSummary[];
		hasActiveProcess: (taskId: string) => boolean;
	};
	clineSummaries: RuntimeTaskSessionSummary[];
	reviewSummaries?: RuntimeTaskSessionSummary[];
	/**
	 * Whether a terminal start is queued for a model slot. The runtime's
	 * capacity queue is the authority here (a waiting record on its own could
	 * outlive the wait across a restart), and a queued card still holds its
	 * worker slot — see `getActiveWorkerTaskIds`.
	 */
	capacityWait?: (taskId: string) => boolean;
}): TaskDispatchSessionSnapshot[] {
	return [
		...input.terminal.listSummaries().map((summary) => ({
			summary,
			live: input.terminal.hasActiveProcess(summary.taskId),
			waitingForCapacity: input.capacityWait?.(summary.taskId) ?? false,
		})),
		...input.clineSummaries.map((summary) => ({ summary, live: summary.state === "running" })),
		...(input.reviewSummaries ?? []).map((summary) => ({
			summary: scopeReviewSessionSummary(summary),
			live: summary.state === "running",
		})),
	];
}

/** B-11.2: scope a review session summary to the base task holding the worker slot. */
function scopeReviewSessionSummary(summary: RuntimeTaskSessionSummary): RuntimeTaskSessionSummary {
	const baseTaskId = baseTaskIdForReviewSessionId(summary.taskId);
	return baseTaskId === null ? summary : { ...summary, taskId: baseTaskId };
}

export interface TaskDispatchDeps {
	workspaceId: string;
	/** Main repository checkout path. */
	workspacePath: string;
	loadConfig: () => Promise<RuntimeConfigState>;
	loadBoard: () => Promise<RuntimeBoardData>;
	/** Persist a board transform atomically (revision bump handled by the state layer). */
	persistBoard: (mutate: (board: RuntimeBoardData) => RuntimeBoardData) => Promise<void>;
	/** Every task session known to this runtime (terminal and Cline), with liveness. */
	listSessions: () => Promise<TaskDispatchSessionSnapshot[]>;
	/** Read a task's durable delivery receipt (null when absent). */
	readReceipt: (taskId: string) => Promise<RuntimeGitDeliveryReceipt | null>;
	/**
	 * MERGE-1: read the task's latest confirmed-merge completion binding (the
	 * authoritative merge receipt; null when the task was not completed by a
	 * confirmed PR merge). Absent in partial harnesses: readiness then falls
	 * back to delivery receipts only.
	 */
	readMergeCompletion?: (taskId: string) => Promise<GitHubPrMergeCompletion | null>;
	/** Start a fresh task session (agent/model resolution happens inside). */
	startSession: (input: TaskDispatchSessionStartInput) => Promise<TaskDispatchSessionStartResult>;
	/** Worktree creation/verification (injectable for tests). */
	prepareWorktree?: (input: {
		taskId: string;
		baseRef: string;
		requiredAncestors: string[];
		updateBaseRefBeforeStart: boolean;
	}) => Promise<TaskDispatchWorktreePreparation>;
	/** Broadcast a state update after board mutations (fire-and-forget is fine). */
	onStateUpdated?: () => void;
}

type ReadyEntry = Extract<TaskDispatchReadiness, { ready: true }>;

export type TaskDispatchReadinessCode =
	| "prerequisite_in_progress"
	| "prerequisite_delivery_missing"
	| "prerequisite_delivery_paused"
	| "prerequisite_delivery_failed"
	| "prerequisite_delivery_incomplete"
	| "prerequisite_discarded";

export type TaskDispatchReadiness =
	| {
			taskId: string;
			ready: true;
			reason: null;
			prerequisites: RuntimeTaskDispatchPrerequisite[];
	  }
	| {
			taskId: string;
			ready: false;
			code: TaskDispatchReadinessCode;
			reason: string;
			prerequisites: RuntimeTaskDispatchPrerequisite[];
	  };

export interface TaskDispatchReadinessInput {
	board: RuntimeBoardData;
	workspaceId: string;
	/**
	 * Whether deterministic delivery can write receipts. When it is off, a
	 * "no receipt" block will never clear on its own, so the reason says so.
	 * Defaults to true.
	 */
	deliveryEnabled?: boolean;
	prereqStatus: (taskId: string) => {
		columnId: RuntimeBoardColumnId | null;
		receipt: RuntimeGitDeliveryReceipt | null;
		/** MERGE-1: the prerequisite's confirmed-merge completion (null when not merge-completed). */
		mergeCompletion: GitHubPrMergeCompletion | null;
	} | null;
}

/**
 * The start input for one dispatched card: the fresh prompt the queue built plus
 * the launch settings the card itself saved. One helper so both launch sites (the
 * normal dispatch and the merge-successor recovery) match the settings
 * `dispatchSingleTask` checked before it took any side effect.
 */
function dispatchSessionInput(
	card: RuntimeBoardCard,
	prompt: string,
	taskTitle: string,
): TaskDispatchSessionStartInput {
	return {
		taskId: card.id,
		baseRef: card.baseRef,
		prompt,
		taskTitle,
		agentId: card.agentId,
		startInPlanMode: card.startInPlanMode,
		images: card.images,
		clineSettings: card.clineSettings,
	};
}

function cardTitle(card: Pick<RuntimeBoardCard, "id" | "title"> | null): string {
	if (!card) {
		return "unknown task";
	}
	const trimmed = card.title?.trim();
	return trimmed && trimmed.length > 0 ? trimmed : card.id;
}

function findBoardCard(board: RuntimeBoardData, taskId: string): RuntimeBoardCard | null {
	for (const column of board.columns) {
		const card = column.cards.find((candidate) => candidate.id === taskId);
		if (card) {
			return card;
		}
	}
	return null;
}

function collectCardTitles(board: RuntimeBoardData): Record<string, string> {
	const titles: Record<string, string> = {};
	for (const column of board.columns) {
		for (const card of column.cards) {
			titles[card.id] = cardTitle(card);
		}
	}
	return titles;
}

function toTaskView(
	board: RuntimeBoardData,
	entry: TaskDispatchReadiness,
	blockedReason: string | null,
): RuntimeTaskDispatchTaskView {
	const card = findBoardCard(board, entry.taskId);
	return {
		taskId: entry.taskId,
		title: cardTitle(card),
		baseRef: card?.baseRef ?? "",
		blockedReason,
		prerequisites: entry.prerequisites,
	};
}

function blockedReasonOf(entry: TaskDispatchReadiness): string | null {
	return entry.ready ? null : entry.reason;
}

function extractRequiredAncestors(prerequisites: RuntimeTaskDispatchPrerequisite[]): string[] {
	const ancestors: string[] = [];
	for (const prereq of prerequisites) {
		if (prereq.deliveryStatus === "delivered" && prereq.integratedSha) {
			ancestors.push(prereq.integratedSha);
		}
		// MERGE-1: a merge-completed prerequisite pins the landed merge commit
		// (the squash/rebase-safe commit that actually entered the base).
		if (prereq.mergeCommitSha) {
			ancestors.push(prereq.mergeCommitSha);
		}
	}
	return ancestors;
}

function getTaskDispatchLockRequest(workspaceId: string) {
	// Dedicated lock (proper-lockfile is not reentrant): dispatch holds this
	// while it may briefly take the workspace state lock inside persistBoard.
	return {
		path: join(getWorkspaceDirectoryPath(workspaceId), TASK_DISPATCH_LOCK_DIR_NAME),
		type: "directory" as const,
		lockfileName: ".lock",
	};
}

/**
 * B-9.2: which backlog tasks are ready right now. A task is ready when every
 * prerequisite sits in the done column and has a durable delivery receipt with
 * status delivered or no_op. The receipt (not the live board graph alone) is
 * the source of truth for "prerequisite satisfied"; the board edge only names
 * the prerequisite. paused/failed receipts, not-done prerequisites, and
 * prerequisites moved to trash block.
 */
export function resolveReadyTasks(input: TaskDispatchReadinessInput): TaskDispatchReadiness[] {
	const results: TaskDispatchReadiness[] = [];
	const backlogColumn = input.board.columns.find((column) => column.id === "backlog");
	if (!backlogColumn) {
		return results;
	}
	for (const card of backlogColumn.cards) {
		results.push(resolveTaskReadiness(card, input));
	}
	return results;
}

function resolveTaskReadiness(card: RuntimeBoardCard, input: TaskDispatchReadinessInput): TaskDispatchReadiness {
	const name = cardTitle(card);
	const prereqIds = new Set(
		input.board.dependencies
			.filter((dependency) => dependency.fromTaskId === card.id)
			.map((dependency) => dependency.toTaskId),
	);
	const prerequisites: RuntimeTaskDispatchPrerequisite[] = [];
	const columnIds = new Map<string, RuntimeBoardColumnId | null>();
	for (const prereqId of prereqIds) {
		const status = input.prereqStatus(prereqId);
		const receipt = status?.receipt && status.receipt.workspaceId === input.workspaceId ? status.receipt : null;
		const mergeCompletion =
			status?.mergeCompletion && status.mergeCompletion.workspaceId === input.workspaceId
				? status.mergeCompletion
				: null;
		columnIds.set(prereqId, status?.columnId ?? null);
		prerequisites.push({
			taskId: prereqId,
			integratedSha: receipt?.integratedSha ?? null,
			taskCommitSha: receipt?.taskCommitSha ?? null,
			deliveryStatus: receipt?.status ?? null,
			mergeCommitSha: mergeCompletion?.status === "completed" ? mergeCompletion.mergeCommitSha : null,
		});
	}
	const blocked = (code: TaskDispatchReadinessCode, reason: string): TaskDispatchReadiness => ({
		taskId: card.id,
		ready: false,
		code,
		reason,
		prerequisites,
	});
	for (const prereq of prerequisites) {
		const prereqName = cardTitle(findBoardCard(input.board, prereq.taskId) ?? { id: prereq.taskId, title: "" });
		const columnId = columnIds.get(prereq.taskId) ?? null;
		if (columnId === "trash") {
			return blocked(
				"prerequisite_discarded",
				`Prerequisite "${prereqName}" was moved to trash; restore it, or remove the link, before "${name}" can start.`,
			);
		}
		if (columnId !== "done") {
			return blocked(
				"prerequisite_in_progress",
				`Prerequisite "${prereqName}" is not done (currently in ${columnId ?? "an unknown column"}); it must complete first.`,
			);
		}
		if (!prereq.deliveryStatus) {
			// MERGE-1: a confirmed-merge completion is a first-class
			// prerequisite receipt — no legacy delivery receipt is fabricated.
			// The landed merge commit enters the required-ancestor check below.
			if (prereq.mergeCommitSha !== null) {
				continue;
			}
			const hint =
				input.deliveryEnabled === false
					? " Deterministic delivery (gitDeliveryPolicy) is disabled, so no receipt will be written; enable it to use the task queue."
					: "";
			return blocked(
				"prerequisite_delivery_missing",
				`Prerequisite "${prereqName}" is done but has no delivery receipt; deliver it before "${name}" can start.${hint}`,
			);
		}
		if (prereq.deliveryStatus === "paused") {
			return blocked(
				"prerequisite_delivery_paused",
				`Prerequisite "${prereqName}" delivery is paused; resume and finish it before "${name}" can start.`,
			);
		}
		if (prereq.deliveryStatus === "failed") {
			return blocked(
				"prerequisite_delivery_failed",
				`Prerequisite "${prereqName}" delivery failed; fix and re-deliver it before "${name}" can start.`,
			);
		}
		// B-9: only a completed receipt (delivered/no_op) is delivery
		// evidence. A receipt stuck mid-pipeline (in_progress, e.g. after a
		// crash) must not unlock dependents.
		if (prereq.deliveryStatus !== "delivered" && prereq.deliveryStatus !== "no_op") {
			return blocked(
				"prerequisite_delivery_incomplete",
				`Prerequisite "${prereqName}" delivery is ${prereq.deliveryStatus}; finish it before "${name}" can start.`,
			);
		}
	}
	return { taskId: card.id, ready: true, reason: null, prerequisites };
}

async function buildReadinessInput(
	deps: TaskDispatchDeps,
	board: RuntimeBoardData,
	config: RuntimeConfigState,
): Promise<TaskDispatchReadinessInput> {
	const prereqIds = new Set<string>();
	for (const dependency of board.dependencies) {
		prereqIds.add(dependency.toTaskId);
	}
	const receipts = new Map<string, RuntimeGitDeliveryReceipt | null>();
	// MERGE-1: merge-completion bindings are an alternative to delivery
	// receipts, so they are loaded for the same prerequisite set.
	const mergeCompletions = new Map<string, GitHubPrMergeCompletion | null>();
	await Promise.all(
		[...prereqIds].map(async (taskId) => {
			receipts.set(taskId, await deps.readReceipt(taskId).catch(() => null));
			mergeCompletions.set(
				taskId,
				await (deps.readMergeCompletion?.(taskId) ?? Promise.resolve(null)).catch(() => null),
			);
		}),
	);
	return {
		board,
		workspaceId: deps.workspaceId,
		deliveryEnabled: config.gitDeliveryPolicy?.enabled === true,
		prereqStatus: (taskId) => ({
			columnId: getTaskColumnId(board, taskId),
			receipt: receipts.get(taskId) ?? null,
			mergeCompletion: mergeCompletions.get(taskId) ?? null,
		}),
	};
}

/**
 * Task ids holding a model worker slot. A slot belongs to a board card in
 * in_progress or review whose session is either running in this runtime,
 * finished and awaiting review, Paused with a live process, or waiting for a
 * model slot — a queued start has no process yet but its CLI launches as soon
 * as the model frees, so it still owns the slot the pass gave it. Without that
 * last case a queue of waiting cards would let each pass start more work past
 * `workerLimit` (the whole ready backlog would drain into In Progress).
 * A Paused card holds its slot too: interrupting a turn does not finish the
 * work, and Resume goes through the model-capacity gate rather than this limit,
 * so releasing the slot would let another backlog card start next to the
 * still-live CLI and put more agents on the board than `workerLimit` allows.
 * Sessions that are not board cards (home agent, home and per-task shell
 * terminals) never hold a slot, and neither do summaries hydrated from disk
 * that only claim to be live.
 */
export function getActiveWorkerTaskIds(sessions: TaskDispatchSessionSnapshot[], board: RuntimeBoardData): string[] {
	const workerTaskIds = new Set<string>();
	for (const session of sessions) {
		const columnId = getTaskColumnId(board, session.summary.taskId);
		if (columnId !== "in_progress" && columnId !== "review") {
			continue;
		}
		const { state } = session.summary;
		if (
			session.waitingForCapacity === true ||
			(session.live && isLiveTaskSessionState(state)) ||
			state === "awaiting_review"
		) {
			workerTaskIds.add(session.summary.taskId);
		}
	}
	return [...workerTaskIds];
}

/**
 * Whether a task still has a session that restart reconciliation must not
 * replace: one running in this runtime, one that finished and awaits review, or
 * one whose start is still queued for a model slot (relaunching it then would
 * claim a second slot for the same card).
 *
 * A Paused card needs no state clause of its own: the pause only exists while
 * the CLI is alive, and `session.live` is exactly that process. A hydrated
 * record that still reads `paused` with no process behind it is treated like a
 * hydrated `running` one — not recoverable here, and the guarded Pi reattachment
 * owns bringing its conversation back.
 */
function hasRecoverableSession(sessions: TaskDispatchSessionSnapshot[], taskId: string): boolean {
	return sessions.some(
		(session) =>
			session.summary.taskId === taskId &&
			(session.live || session.waitingForCapacity === true || session.summary.state === "awaiting_review"),
	);
}

// --- baseline verification (B-9.4) -------------------------------------------

/** Worktree variant of the ancestry check: null when every delivered prerequisite is present. */
async function describeMissingWorktreeAncestors(
	repoPath: string,
	ancestors: string[],
	headSha: string,
): Promise<string | null> {
	const ancestry = await findMissingAncestorCommits(repoPath, ancestors, headSha);
	if (ancestry.error) {
		return ancestry.error;
	}
	if (ancestry.missing.length > 0) {
		return `Worktree does not contain delivered prerequisite work: ${ancestry.missing.join(", ")}`;
	}
	return null;
}

/**
 * Resolve the task worktree and verify the delivered prerequisite work is in
 * its HEAD. Existing worktrees are authoritative (B-5): the task's own
 * in-progress commits on top of the base are expected, so only prerequisite
 * ancestry is verified. A missing worktree is created at the resolved base
 * ref (B-5 preservation restore honored); if the restored work predates a
 * delivered prerequisite, the result is a block, not a silent reset.
 * UPD-0: missing worktrees are created through the start-owned preparation
 * (persisted refresh policy + fixed-baseline evidence), never the generic
 * ensure route. The preparation verifies the required ancestors against the
 * baseline it fixes (after the origin refresh) before creating the worktree:
 * a merged PR lands on origin, so checking the local base ref first would
 * block every merge successor until the user pulled the base by hand.
 */
export async function prepareTaskWorktreeBaseline(options: {
	workspacePath: string;
	taskId: string;
	baseRef: string;
	requiredAncestors: string[];
	/** UPD-0: the persisted card policy; honored only for never-started tasks. */
	updateBaseRefBeforeStart: boolean;
}): Promise<TaskDispatchWorktreePreparation> {
	const existingPath = await resolveTaskCwd({
		cwd: options.workspacePath,
		taskId: options.taskId,
		baseRef: options.baseRef,
		ensure: false,
	}).catch(() => null);
	if (existingPath) {
		const head = await readGitHeadInfo(existingPath).catch(() => null);
		const headSha = head?.headCommit ?? null;
		if (!headSha) {
			return {
				ok: false,
				worktreePath: existingPath,
				baseSha: null,
				error: `Task worktree at ${existingPath} has no readable HEAD; recover or delete the worktree manually.`,
			};
		}
		const missing = await describeMissingWorktreeAncestors(existingPath, options.requiredAncestors, headSha);
		if (missing) {
			return { ok: false, worktreePath: existingPath, baseSha: headSha, error: missing };
		}
		return { ok: true, worktreePath: existingPath, baseSha: headSha, error: null };
	}

	// UPD-0: the start-owned preparation is the only initial-creation path.
	// It honors the persisted refresh policy and fixed-baseline evidence
	// (prepared baseline, preservation, patch, receipt, prior session) and
	// never re-resolves a baseline that was already prepared. A fresh
	// baseline that lacks a required ancestor blocks before the worktree is
	// created.
	const prepared = await prepareInitialTaskWorktree({
		cwd: options.workspacePath,
		taskId: options.taskId,
		baseRef: options.baseRef,
		updateBaseRefBeforeStart: options.updateBaseRefBeforeStart,
		requiredAncestors: options.requiredAncestors,
	});
	if (!prepared.ok || prepared.path === null || prepared.baseCommit === null) {
		return {
			ok: false,
			worktreePath: null,
			baseSha: null,
			error: prepared.error ?? "Worktree preparation failed.",
		};
	}
	// B-5: when preserved work is restored or a stored patch is applied, the
	// baseline is the recorded commit, not the requested base ref, so the
	// ancestry is verified again on what was actually checked out.
	const baseSha = prepared.baseCommit;
	const missing = await describeMissingWorktreeAncestors(prepared.path, options.requiredAncestors, baseSha);
	if (missing) {
		return { ok: false, worktreePath: prepared.path, baseSha, error: missing };
	}
	return { ok: true, worktreePath: prepared.path, baseSha, error: null };
}
// --- fresh-context prompt (B-9.5) -------------------------------------------

/**
 * B-9.5: every dispatched session starts with a fresh conversation plus
 * durable references to its requirements and prerequisite results — no
 * inherited history from earlier tasks.
 */
export function buildFreshDispatchPrompt(options: {
	task: RuntimeBoardCard;
	baseRef: string;
	baseSha: string;
	prerequisites: RuntimeTaskDispatchPrerequisite[];
	titleByTaskId?: Record<string, string>;
}): string {
	const title = options.titleByTaskId?.[options.task.id] ?? cardTitle(options.task);
	const taskPrompt = options.task.prompt?.trim();
	const prereqLines = options.prerequisites.map((prereq) => {
		const prereqTitle = options.titleByTaskId?.[prereq.taskId] ?? prereq.taskId;
		let description: string;
		if (prereq.deliveryStatus === "delivered" && prereq.integratedSha) {
			const commit = prereq.taskCommitSha ? ` (task commit ${prereq.taskCommitSha.slice(0, 12)})` : "";
			description = `delivered and integrated at ${prereq.integratedSha}${commit}`;
		} else if (prereq.deliveryStatus === "no_op") {
			description = "completed with no changes (no-op delivery)";
		} else if (prereq.mergeCommitSha) {
			// Merge-completed without a delivery receipt: state that directly
			// instead of the "delivered (unknown)" placeholder; the merge tail
			// below carries the landed commit.
			description = "completed without a delivery record";
		} else {
			description = `delivered (${prereq.deliveryStatus ?? "unknown"})`;
		}
		// MERGE-1: merge-completed prerequisites hand off the landed merge
		// commit (verified against this baseline), not the original PR head.
		if (prereq.mergeCommitSha) {
			description += `; its PR merged at ${prereq.mergeCommitSha}`;
		}
		return `- "${prereqTitle}": ${description}.`;
	});
	const prereqSection = prereqLines.length > 0 ? prereqLines.join("\n") : "- None — this task has no prerequisites.";
	const promptBody =
		taskPrompt && taskPrompt.length > 0
			? taskPrompt
			: "(No task prompt was provided. Inspect the repository and determine the work from the task title and repository conventions.)";
	return [
		"Fresh Kanban task session.",
		"",
		"## Task",
		title,
		"",
		promptBody,
		"",
		"## Ground rules",
		"- First read the repository rules (AGENTS.md or CLAUDE.md at the repository root, if present) and follow them.",
		`- Your worktree is checked out at commit ${options.baseSha} (base ref: ${options.baseRef}). All delivered prerequisite work listed below is already included in this commit.`,
		"- Do not switch branches, rebase, pull from remotes, or create new worktrees.",
		"",
		"## Delivered prerequisite work",
		prereqSection,
		"",
		"Build directly on the code as it exists in your worktree: read the relevant files before changing them.",
		"",
		"## Definition of done",
		"When the implementation is complete and you have verified it, stop and summarize exactly what you changed. The Kanban backend reviews and delivers the work deterministically after you finish.",
		"",
	].join("\n");
}
// --- dispatch orchestration (B-9.1–B-9.4) -----------------------------------

interface DispatchSingleTaskOutcome {
	dispatched: boolean;
	/** The board was persisted, so the browser must be told even when nothing launched. */
	boardChanged: boolean;
	/** Set when the task could not be dispatched right now (surfaced in the response). */
	surfaceReason: string | null;
}

/**
 * Launch attempts already spent in the task's current dispatch cycle. A
 * successful dispatch closes the cycle, so a task that later returns to the
 * backlog starts counting from zero again.
 */
function launchAttemptsInCycle(record: RuntimeTaskDispatchRecord | null): number {
	if (!record || record.status === "dispatched") {
		return 0;
	}
	return record.attempt;
}

function moveTaskPreservingBoard(
	board: RuntimeBoardData,
	taskId: string,
	toColumnId: "in_progress" | "backlog",
): RuntimeBoardData {
	const moved = moveTaskToColumn(board, taskId, toColumnId);
	return moved.moved ? moved.board : board;
}

/**
 * Dispatch one ready backlog task: verify/create the worktree at a verified
 * base, persist the dispatch record, move the card to in_progress (ownership
 * before launch), start the fresh session, and finalize the record. On
 * launch failure the card returns to backlog and the attempt counter bounds
 * automatic retries (B-9.7).
 */
async function dispatchSingleTask(
	deps: TaskDispatchDeps,
	card: RuntimeBoardCard,
	entry: ReadyEntry,
	previousRecord: RuntimeTaskDispatchRecord | null,
	titleByTaskId: Record<string, string>,
): Promise<DispatchSingleTaskOutcome> {
	const taskId = entry.taskId;
	const spentAttempts = launchAttemptsInCycle(previousRecord);
	const attempt = spentAttempts + 1;
	const cycleStartedAt = previousRecord && spentAttempts > 0 ? previousRecord.dispatchedAt : Date.now();

	// AA-UNSUPPORTED: an invalid configuration is refused before the queue takes
	// any of its side effects. Otherwise the pass refreshes the base ref, creates
	// a worktree, moves the card to In Progress and only then fails the launch -
	// leaving exactly the half-started card this task is about. Blocking here
	// leaves the card in Backlog with a dispatch record that says what to fix.
	const dispatchConfig = await deps.loadConfig();
	const dispatchAgentId = card.agentId ?? dispatchConfig.selectedAgentId;
	const dispatchRequirements = checkTaskLaunchRequirements(dispatchAgentId, {
		startInPlanMode: card.startInPlanMode === true,
		imagesRequested: (card.images?.length ?? 0) > 0,
	});
	if (!dispatchRequirements.ok) {
		const dispatchError = dispatchRequirements.error ?? "Unsupported launch settings.";
		await writeTaskDispatchRecord({
			taskId,
			workspaceId: deps.workspaceId,
			baseRef: card.baseRef,
			baseSha: null,
			// Nothing was attempted, so no launch attempt is spent.
			attempt: spentAttempts,
			status: "blocked",
			error: dispatchError,
			prerequisites: entry.prerequisites,
			prompt: null,
			agentId: dispatchAgentId,
			dispatchedAt: cycleStartedAt,
			updatedAt: Date.now(),
		}).catch(() => null);
		logTaskLaunchFailure({
			taskId,
			agentId: dispatchAgentId,
			stage: "settings-validation",
			error: dispatchError,
			workspaceId: deps.workspaceId,
		});
		return { dispatched: false, boardChanged: false, surfaceReason: dispatchError };
	}
	const requiredAncestors = extractRequiredAncestors(entry.prerequisites);
	const prepare =
		deps.prepareWorktree ??
		((input: { taskId: string; baseRef: string; requiredAncestors: string[]; updateBaseRefBeforeStart: boolean }) =>
			prepareTaskWorktreeBaseline({ workspacePath: deps.workspacePath, ...input }));
	const preparation = await prepare({
		taskId,
		baseRef: card.baseRef,
		requiredAncestors,
		// UPD-0: the persisted card policy is authoritative for dispatch starts.
		updateBaseRefBeforeStart: card.updateBaseRefBeforeStart !== false,
	});
	if (!preparation.ok || !preparation.worktreePath || !preparation.baseSha) {
		const error = preparation.error ?? "Worktree baseline verification failed.";
		await writeTaskDispatchRecord({
			taskId,
			workspaceId: deps.workspaceId,
			baseRef: card.baseRef,
			baseSha: preparation.baseSha,
			// Nothing was launched, so no attempt is spent.
			attempt: spentAttempts,
			status: "blocked",
			error,
			prerequisites: entry.prerequisites,
			prompt: null,
			agentId: null,
			dispatchedAt: cycleStartedAt,
			updatedAt: Date.now(),
		}).catch(() => null);
		return { dispatched: false, boardChanged: false, surfaceReason: error };
	}

	const prompt = buildFreshDispatchPrompt({
		task: card,
		baseRef: card.baseRef,
		baseSha: preparation.baseSha,
		prerequisites: entry.prerequisites,
		titleByTaskId,
	});
	const record: RuntimeTaskDispatchRecord = {
		taskId,
		workspaceId: deps.workspaceId,
		baseRef: card.baseRef,
		baseSha: preparation.baseSha,
		attempt,
		status: "dispatching",
		error: null,
		prerequisites: entry.prerequisites,
		prompt,
		agentId: null,
		dispatchedAt: cycleStartedAt,
		updatedAt: Date.now(),
	};
	await writeTaskDispatchRecord(record);
	// B-9.3: persist readiness and ownership before the session is started.
	await deps.persistBoard((currentBoard) => moveTaskPreservingBoard(currentBoard, taskId, "in_progress"));
	const started = await deps.startSession(
		dispatchSessionInput(card, prompt, titleByTaskId[taskId] ?? cardTitle(card)),
	);
	if (!started.ok) {
		const exhausted = attempt >= TASK_DISPATCH_RETRY_CAP;
		const error = started.error ?? "Task session start failed.";
		await writeTaskDispatchRecord({
			...record,
			status: exhausted ? "exhausted" : "failed",
			error,
			updatedAt: Date.now(),
		}).catch(() => null);
		// Return the card to backlog so a later trigger can retry (bounded by the cap).
		await deps.persistBoard((currentBoard) => moveTaskPreservingBoard(currentBoard, taskId, "backlog"));
		return { dispatched: false, boardChanged: true, surfaceReason: error };
	}
	await writeTaskDispatchRecord({
		...record,
		status: "dispatched",
		agentId: started.summary?.agentId ?? null,
		updatedAt: Date.now(),
	}).catch(() => null);
	return { dispatched: true, boardChanged: true, surfaceReason: null };
}

/**
 * MERGE-1: options for a merge-completion-triggered queue pass.
 */
export interface TaskDispatchPassOptions {
	/**
	 * Runs even when the task dispatch policy is disabled (and is then not
	 * capped by the queue's worker limit, since no later pass retries it).
	 * Only ready candidates that owe their readiness to at least one
	 * prerequisite completed by a confirmed PR merge are dispatched;
	 * unrelated backlog cards are never launched by this trigger.
	 */
	trigger?: "merged_pr";
	/**
	 * Restrict candidates to these task ids (the direct linked dependents of
	 * the just-completed task). When omitted, candidates are derived from the
	 * readiness result itself.
	 */
	candidateTaskIds?: readonly string[];
}

/**
 * B-9.1/B-9.3: run one queue pass. Serialized per workspace by a dedicated
 * lock so concurrent triggers (board save, delivery, session stop) cannot
 * double-dispatch. Dispatches up to the free worker slots, in backlog order.
 */
export async function dispatchReadyTasks(
	deps: TaskDispatchDeps,
	options?: TaskDispatchPassOptions,
): Promise<RuntimeTaskDispatchRunResponse> {
	const config = await deps.loadConfig();
	const policy = config.taskDispatchPolicy ?? TASK_DISPATCH_DEFAULT_POLICY;
	const mergedPrTrigger = options?.trigger === "merged_pr";
	// A disabled policy is a true no-op: no lock, no state directories, no
	// readiness work — the browser keeps its legacy local auto-start behavior.
	// MERGE-1: only the merged_pr trigger bypasses the gate — the runtime owns
	// the successor handoff even without the reliable queue or deterministic
	// delivery, and it launches only merge-released candidates.
	if (!policy.enabled && !mergedPrTrigger) {
		return {
			dispatchedTaskId: null,
			skippedReason: "disabled",
			readyTasks: [],
			blockedTasks: [],
		};
	}
	return await lockedFileSystem.withLock(getTaskDispatchLockRequest(deps.workspaceId), async () => {
		const board = await deps.loadBoard();
		const readiness = resolveReadyTasks(await buildReadinessInput(deps, board, config));
		const deferredRecords = (
			await Promise.all(readiness.map((entry) => readTaskDispatchRecord(entry.taskId)))
		).filter((record): record is RuntimeTaskDispatchRecord => record?.manuallyDeferred === true);
		const deferredById = new Map(deferredRecords.map((record) => [record.taskId, record]));
		let readyEntries = readiness.filter(
			(entry): entry is ReadyEntry => entry.ready && !deferredById.has(entry.taskId),
		);
		if (mergedPrTrigger) {
			// MERGE-1: candidate gate — a candidate is a ready backlog card
			// whose readiness owes at least one prerequisite to a confirmed
			// merge completion (optionally restricted to the completed
			// parent's direct linked dependents).
			const candidateIds = options?.candidateTaskIds !== undefined ? new Set(options.candidateTaskIds) : null;
			readyEntries = readyEntries.filter(
				(entry) =>
					(candidateIds === null || candidateIds.has(entry.taskId)) &&
					entry.prerequisites.some((prereq) => prereq.mergeCommitSha !== null),
			);
		}
		const blockedViews: RuntimeTaskDispatchTaskView[] = readiness
			.filter((entry) => !entry.ready || deferredById.has(entry.taskId))
			.map((entry) => toTaskView(board, entry, deferredById.get(entry.taskId)?.error ?? blockedReasonOf(entry)));

		// The worker limit is the reliable queue's cap, and only an enabled
		// queue re-runs passes when a slot frees (session stop, delivery,
		// board save). With the policy disabled, only the merged_pr handoff
		// reaches this point and it fires once per merge: capping it would
		// drop the released children for good whenever any other card holds a
		// session (a card awaiting review counts). It is then uncapped, like
		// the browser's own complete-and-start-linked-tasks path, and stays
		// limited to the just-completed parent's released dependents.
		const slotsToFill = policy.enabled
			? policy.workerLimit - getActiveWorkerTaskIds(await deps.listSessions(), board).length
			: Number.POSITIVE_INFINITY;
		const titleByTaskId = collectCardTitles(board);
		let boardChanged = false;
		const dispatchedTaskIds: string[] = [];
		if (slotsToFill > 0) {
			for (const entry of readyEntries) {
				if (dispatchedTaskIds.length >= slotsToFill) {
					break;
				}
				const card = findBoardCard(board, entry.taskId);
				if (!card) {
					continue;
				}
				const previousRecord = await readTaskDispatchRecord(entry.taskId).catch(() => null);
				if (previousRecord?.status === "exhausted") {
					blockedViews.push(
						toTaskView(
							board,
							entry,
							`Dispatch retry cap (${TASK_DISPATCH_RETRY_CAP}) exhausted: ${previousRecord.error ?? "session start kept failing."} Start the task manually to take it over from the queue.`,
						),
					);
					continue;
				}
				const outcome = await dispatchSingleTask(deps, card, entry, previousRecord, titleByTaskId);
				boardChanged ||= outcome.boardChanged;
				if (outcome.dispatched) {
					dispatchedTaskIds.push(entry.taskId);
				} else if (outcome.surfaceReason) {
					blockedViews.push(toTaskView(board, entry, outcome.surfaceReason));
				}
			}
		}
		if (boardChanged) {
			deps.onStateUpdated?.();
		}
		const readyViews = readyEntries
			.filter((entry) => !dispatchedTaskIds.includes(entry.taskId))
			.map((entry) => toTaskView(board, entry, null));
		return {
			dispatchedTaskId: dispatchedTaskIds[0] ?? null,
			skippedReason: dispatchedTaskIds.length > 0 ? null : slotsToFill <= 0 ? "worker_busy" : "no_ready_tasks",
			readyTasks: readyViews,
			blockedTasks: blockedViews,
		};
	});
}

/**
 * A manual start takes a task over from the queue: forget the failed, blocked,
 * or exhausted dispatch state so the retry cap no longer applies to it and
 * restart reconciliation leaves it alone. A queue-owned in-flight record
 * (dispatching/dispatched) is kept, because the queue itself is launching it.
 */
export async function releaseTaskFromDispatchQueue(taskId: string): Promise<void> {
	const record = await readTaskDispatchRecord(taskId);
	if (!record || record.status === "dispatching" || record.status === "dispatched") {
		return;
	}
	await clearTaskDispatchRecord(taskId);
}

// --- restart reconciliation (B-9.6) -----------------------------------------

/**
 * B-9.6: after a runtime restart, in_progress tasks the queue launched
 * (record status dispatching/dispatched) that have no live session, no
 * session awaiting review, and no delivery receipt are relaunched from their
 * recorded base (fresh session, same verified baseline), with the attempt
 * counter continuing to bound automatic retries. Session summaries hydrated
 * from disk do not count as live. Tasks without a queue-owned record were
 * started manually and are left alone.
 */
export async function reconcileTaskDispatch(deps: TaskDispatchDeps): Promise<RuntimeTaskDispatchReconcileResponse> {
	const config = await deps.loadConfig();
	const policy = config.taskDispatchPolicy ?? TASK_DISPATCH_DEFAULT_POLICY;
	if (!policy.enabled) {
		return { relaunchedTaskIds: [], skippedTaskIds: [] };
	}
	return await lockedFileSystem.withLock(getTaskDispatchLockRequest(deps.workspaceId), async () => {
		const board = await deps.loadBoard();
		const inProgressColumn = board.columns.find((column) => column.id === "in_progress");
		const sessions = await deps.listSessions();
		const titleByTaskId = collectCardTitles(board);
		const prepare =
			deps.prepareWorktree ??
			((input: {
				taskId: string;
				baseRef: string;
				requiredAncestors: string[];
				updateBaseRefBeforeStart: boolean;
			}) => prepareTaskWorktreeBaseline({ workspacePath: deps.workspacePath, ...input }));
		const relaunchedTaskIds: string[] = [];
		const skippedTaskIds: string[] = [];
		for (const card of inProgressColumn?.cards ?? []) {
			if (hasRecoverableSession(sessions, card.id)) {
				continue;
			}
			// BE-02: an intact exact Pi conversation is reattached by the
			// server-owned session-recovery pass, never replaced here by a fresh
			// prompt replay. A hydrated record that still reads live with a stale
			// pid is a restore candidate, not a recoverable session.
			const piRestoreCandidate = sessions.some(
				(session) =>
					session.summary.taskId === card.id &&
					!session.live &&
					session.summary.agentId === "pi" &&
					isDetachedPiRestoreCandidate(session.summary),
			);
			if (piRestoreCandidate) {
				skippedTaskIds.push(card.id);
				continue;
			}
			const record = await readTaskDispatchRecord(card.id).catch(() => null);
			if (!record || (record.status !== "dispatching" && record.status !== "dispatched")) {
				continue;
			}
			const receipt = await deps.readReceipt(card.id).catch(() => null);
			if (receipt && (receipt.status === "delivered" || receipt.status === "no_op")) {
				continue;
			}
			const recordedAgent = runtimeAgentIdSchema.safeParse(record.agentId);
			const dispatchAgentId = recordedAgent.success ? recordedAgent.data : (card.agentId ?? config.selectedAgentId);
			if (getRuntimeAgentCapabilities(dispatchAgentId).completionSignal === "exit-only") {
				// Reconciliation starts a fresh prompt. Without a verified end-of-turn
				// signal it could replay side effects after a lost Vibe process, so
				// leave the exact-session recovery to the operator instead.
				const error = `Automatic restart reconciliation is disabled for ${dispatchAgentId}: no verified end-of-turn signal is available. Restore the exact session or start a new task manually.`;
				await writeTaskDispatchRecord({
					...record,
					status: "blocked",
					error,
					updatedAt: Date.now(),
				}).catch(() => null);
				skippedTaskIds.push(card.id);
				continue;
			}
			const attempt = record.attempt + 1;
			if (attempt > TASK_DISPATCH_RETRY_CAP) {
				await writeTaskDispatchRecord({
					...record,
					status: "exhausted",
					error: "Restart reconciliation: retry cap exhausted.",
					updatedAt: Date.now(),
				}).catch(() => null);
				await deps.persistBoard((currentBoard) => moveTaskPreservingBoard(currentBoard, card.id, "backlog"));
				skippedTaskIds.push(card.id);
				continue;
			}
			const preparation = await prepare({
				taskId: card.id,
				baseRef: record.baseRef,
				requiredAncestors: extractRequiredAncestors(record.prerequisites),
				// UPD-0: recovery never re-resolves; the flag only matters for
				// the (unlikely) never-prepared worktree in the recovery path.
				updateBaseRefBeforeStart: card.updateBaseRefBeforeStart !== false,
			});
			if (!preparation.ok || !preparation.baseSha) {
				await writeTaskDispatchRecord({
					...record,
					status: "blocked",
					error: preparation.error ?? "Worktree baseline verification failed.",
					updatedAt: Date.now(),
				}).catch(() => null);
				skippedTaskIds.push(card.id);
				continue;
			}
			const prompt =
				record.prompt && record.prompt.trim().length > 0
					? record.prompt
					: buildFreshDispatchPrompt({
							task: card,
							baseRef: record.baseRef,
							baseSha: preparation.baseSha,
							prerequisites: record.prerequisites,
							titleByTaskId,
						});
			const started = await deps.startSession({
				...dispatchSessionInput(card, prompt, titleByTaskId[card.id] ?? cardTitle(card)),
				// The recovery re-uses the base ref the dispatch record captured, not
				// whichever ref the card happens to name now.
				baseRef: record.baseRef,
			});
			if (!started.ok) {
				const exhausted = attempt >= TASK_DISPATCH_RETRY_CAP;
				const error = started.error ?? "Recovery session start failed.";
				await writeTaskDispatchRecord({
					...record,
					attempt,
					status: exhausted ? "exhausted" : "failed",
					error,
					updatedAt: Date.now(),
				}).catch(() => null);
				if (exhausted) {
					await deps.persistBoard((currentBoard) => moveTaskPreservingBoard(currentBoard, card.id, "backlog"));
				}
				skippedTaskIds.push(card.id);
				continue;
			}
			await writeTaskDispatchRecord({
				...record,
				attempt,
				status: "dispatched",
				baseSha: preparation.baseSha,
				prompt,
				agentId: started.summary?.agentId ?? null,
				updatedAt: Date.now(),
			}).catch(() => null);
			relaunchedTaskIds.push(card.id);
		}
		if (relaunchedTaskIds.length > 0 || skippedTaskIds.length > 0) {
			deps.onStateUpdated?.();
		}
		return { relaunchedTaskIds, skippedTaskIds };
	});
}

// --- diagnostics (B-9.5 / B-10) ----------------------------------------------

/** Read-only queue status for the UI and diagnostics (no dispatch side effects). */
export async function getTaskDispatchStatus(deps: TaskDispatchDeps): Promise<RuntimeTaskDispatchStatusResponse> {
	const config = await deps.loadConfig();
	const policy = config.taskDispatchPolicy ?? TASK_DISPATCH_DEFAULT_POLICY;
	const board = await deps.loadBoard();
	const readiness = resolveReadyTasks(await buildReadinessInput(deps, board, config));
	const activeWorkers = getActiveWorkerTaskIds(await deps.listSessions(), board);
	const taskIds = new Set<string>();
	for (const column of board.columns) {
		for (const card of column.cards) {
			taskIds.add(card.id);
		}
	}
	const loadedRecords = await Promise.all(
		[...taskIds].map((taskId) => readTaskDispatchRecord(taskId).catch(() => null)),
	);
	return {
		enabled: policy.enabled,
		workerLimit: policy.workerLimit,
		activeWorkerTaskId: activeWorkers[0] ?? null,
		activeWorkerTaskIds: activeWorkers,
		readyTasks: readiness
			.filter(
				(entry) =>
					entry.ready &&
					!loadedRecords.some((record) => record?.taskId === entry.taskId && record.manuallyDeferred),
			)
			.map((entry) => toTaskView(board, entry, null)),
		blockedTasks: readiness
			.filter(
				(entry) =>
					!entry.ready ||
					loadedRecords.some((record) => record?.taskId === entry.taskId && record.manuallyDeferred),
			)
			.map((entry) =>
				toTaskView(
					board,
					entry,
					loadedRecords.find((record) => record?.taskId === entry.taskId && record.manuallyDeferred)?.error ??
						blockedReasonOf(entry),
				),
			),
		records: loadedRecords.filter((record): record is RuntimeTaskDispatchRecord => record !== null),
	};
}
