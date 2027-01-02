// BE-02: backend-owned automatic interrupted-session recovery.
//
// A Kanban restart (or a crash) leaves a persisted Pi task with no backing
// process. Until BE-02 that recovery was requested by browser-owned hooks when
// a task detail or terminal view mounted; this module moves the decision into
// the runtime so eligible interrupted sessions are reconciled with zero
// connected clients.
//
// The pass reuses the exact-session restoration guards instead of inventing a
// new launch path:
//   - `collectRestorablePiCardIds` / `isDetachedPiRestoreCandidate` decide which
//     cards a reattach may still be asked for (the same lane rule the shutdown
//     coordinator keeps worktrees for).
//   - The restore itself goes through the guarded `restoreDetachedSession`
//     runtime API path, which re-verifies the exact Pi conversation and the
//     original worktree and never creates a new conversation.
//
// Recovery is a reattachment, never a continuation of an interrupted model
// turn: no prompt is sent, an In Progress card is restored paused, and a Review
// card stays awaiting review. Intentionally stopped, completed, failed, or
// crashed sessions (idle/failed with no pid, or a turn that already ended) are
// left exactly as they are. Harnesses without exact-session restore support are
// reported explicitly through a durable `unsupported_agent` record rather than
// silently substituting another agent or conversation.
import type { RuntimeBoardData, RuntimeTaskSessionSummary } from "../core/api-contract";
import { isLiveTaskSessionState } from "../core/task-display-state";
import { taskWorktreeExists } from "../workspace/task-worktree";
import { derivePiSessionId, getPiTaskSessionDir, readPiSessionRecord } from "./pi-session-options";
import { collectRestorablePiCardIds, isDetachedPiRestoreCandidate } from "./pi-session-restore";
import { readTaskSessionRecoveryRecord, writeTaskSessionRecoveryRecord } from "./session-recovery-records";

/** BE-02: automatic restore attempts per task before recovery gives up. */
export const TASK_SESSION_RECOVERY_RETRY_CAP = 3;

export interface SessionRecoveryPassDeps {
	workspaceId: string;
	/** Main repository checkout path. */
	workspacePath: string;
	loadBoard: () => Promise<RuntimeBoardData>;
	/** Terminal session summaries known to this runtime, including ones hydrated from disk. */
	listTerminalSummaries: () => RuntimeTaskSessionSummary[];
	hasActiveProcess: (taskId: string) => boolean;
	/** Test seam; production probes the original task worktree. */
	taskWorktreeExists?: (taskId: string) => Promise<boolean>;
	/** Test seam; production reads the exact Pi conversation Kanban owns for the task. */
	readPiConversation?: (scope: { workspaceId: string; taskId: string }) => Promise<{ found: boolean }>;
	/**
	 * Exact-session restore through the guarded runtime API path. Must send no
	 * prompt and must not create a new conversation.
	 */
	restoreSession: (input: { taskId: string; baseRef: string }) => Promise<{ ok: boolean; error?: string }>;
	/** Broadcast a state update after an outcome was persisted (fire-and-forget is fine). */
	onStateUpdated?: () => void;
}

export interface SessionRecoveryPassResult {
	recoveredTaskIds: string[];
	skippedTaskIds: string[];
}

async function defaultReadPiConversation(scope: { workspaceId: string; taskId: string }): Promise<{ found: boolean }> {
	const record = await readPiSessionRecord({
		sessionId: derivePiSessionId(scope),
		sessionDir: getPiTaskSessionDir(scope),
	});
	return { found: record.found };
}

function findBoardCard(board: RuntimeBoardData, taskId: string) {
	for (const column of board.columns) {
		const card = column.cards.find((candidate) => candidate.id === taskId);
		if (card) {
			return card;
		}
	}
	return null;
}

/**
 * Whether the persisted summary describes a process this runtime lost: Kanban
 * wrote `interrupted` itself, or a hydrated record still claims a live state
 * with a pid the previous runtime answered. A turn that already ended on its
 * own (intentional stop, crash exit, finished Review) is not a recovery case.
 */
function hasLostProcess(summary: RuntimeTaskSessionSummary): boolean {
	if (summary.state === "interrupted") {
		return true;
	}
	return isLiveTaskSessionState(summary.state) && summary.pid !== null;
}

/**
 * Run one recovery pass for a workspace. Serialization between passes and
 * against dispatch reconciliation is the caller's job (the service holds a
 * per-workspace single-flight); the durable record bounds retries across
 * restarts, and the guarded restore path dedupes competing restore requests.
 */
export async function runSessionRecoveryPass(deps: SessionRecoveryPassDeps): Promise<SessionRecoveryPassResult> {
	const board = await deps.loadBoard();
	const restorableCardIds = collectRestorablePiCardIds(board);
	const summariesByTaskId = new Map(deps.listTerminalSummaries().map((summary) => [summary.taskId, summary]));
	const readConversation = deps.readPiConversation ?? defaultReadPiConversation;
	const probeWorktreeExists =
		deps.taskWorktreeExists ?? ((taskId: string) => taskWorktreeExists(deps.workspacePath, taskId));
	const recoveredTaskIds: string[] = [];
	const skippedTaskIds: string[] = [];
	let stateChanged = false;

	const recordOutcome = async (
		input: Pick<RuntimeTaskSessionSummary, "agentId"> & {
			taskId: string;
			status: "recovered" | "failed" | "blocked" | "exhausted";
			reasonCode:
				| "restored"
				| "restore_failed"
				| "retry_cap_exhausted"
				| "missing_conversation"
				| "missing_worktree"
				| "unsupported_agent";
			attempt: number;
			error: string | null;
		},
	): Promise<void> => {
		const existing = await readTaskSessionRecoveryRecord(input.taskId).catch(() => null);
		// A pre-check blocker that already says the same thing needs no rewrite;
		// the pass re-evaluates it on the next pass so an operator fix (a restored
		// conversation or worktree) can unblock recovery without a manual clear.
		if (
			existing &&
			existing.status === input.status &&
			existing.reasonCode === input.reasonCode &&
			existing.error === input.error &&
			existing.attempt === input.attempt
		) {
			return;
		}
		await writeTaskSessionRecoveryRecord({
			taskId: input.taskId,
			workspaceId: deps.workspaceId,
			agentId: input.agentId,
			status: input.status,
			reasonCode: input.reasonCode,
			attempt: input.attempt,
			error: input.error,
			updatedAt: Date.now(),
		});
		stateChanged = true;
	};

	for (const taskId of restorableCardIds) {
		const summary = summariesByTaskId.get(taskId) ?? null;
		if (!summary) {
			continue;
		}
		// A live process means the conversation is attached; there is nothing to recover.
		if (deps.hasActiveProcess(taskId)) {
			continue;
		}
		if (!hasLostProcess(summary)) {
			// Intentionally stopped, completed, failed, or idle sessions keep their
			// state; automatic recovery must never reattach them.
			continue;
		}
		const existing = await readTaskSessionRecoveryRecord(taskId).catch(() => null);
		if (existing?.status === "exhausted") {
			skippedTaskIds.push(taskId);
			continue;
		}
		if (summary.agentId !== "pi" || !isDetachedPiRestoreCandidate(summary)) {
			// Audit: exact-session automatic restore is supported only for Pi today.
			// Other harnesses keep their conversation untouched and are reported
			// explicitly instead of being silently substituted with a new launch.
			const label = summary.agentId ?? "this agent";
			await recordOutcome({
				taskId,
				agentId: summary.agentId,
				status: "blocked",
				reasonCode: "unsupported_agent",
				attempt: existing?.attempt ?? 0,
				error: `Automatic exact-session recovery is not supported for ${label}; restore the conversation manually.`,
			});
			skippedTaskIds.push(taskId);
			continue;
		}
		// Pre-checks name the blocker precisely and have no side effects, so a
		// later pass can recover once the operator restores what was missing.
		const conversation = await readConversation({ workspaceId: deps.workspaceId, taskId }).catch(() => ({
			found: false,
		}));
		if (!conversation.found) {
			await recordOutcome({
				taskId,
				agentId: summary.agentId,
				status: "blocked",
				reasonCode: "missing_conversation",
				attempt: existing?.attempt ?? 0,
				error: "The exact Pi conversation is unavailable; the session was not relaunched.",
			});
			skippedTaskIds.push(taskId);
			continue;
		}
		const worktreeExists = await probeWorktreeExists(taskId).catch(() => false);
		if (!worktreeExists) {
			await recordOutcome({
				taskId,
				agentId: summary.agentId,
				status: "blocked",
				reasonCode: "missing_worktree",
				attempt: existing?.attempt ?? 0,
				error: "The original worktree is missing; a new one will not be created for recovery.",
			});
			skippedTaskIds.push(taskId);
			continue;
		}
		// Only an actual restore attempt spends an attempt; pre-check blocks do
		// not. A successful dispatch cycle or a later interruption starts again
		// from zero because only `failed` records carry attempts forward.
		const attempt = (existing?.status === "failed" ? existing.attempt : 0) + 1;
		const card = findBoardCard(board, taskId);
		const result = await deps.restoreSession({ taskId, baseRef: card?.baseRef ?? "" });
		if (result.ok) {
			await recordOutcome({
				taskId,
				agentId: summary.agentId,
				status: "recovered",
				reasonCode: "restored",
				attempt,
				error: null,
			});
			recoveredTaskIds.push(taskId);
			continue;
		}
		const error = result.error ?? "Session restore failed.";
		const exhausted = attempt >= TASK_SESSION_RECOVERY_RETRY_CAP;
		await recordOutcome({
			taskId,
			agentId: summary.agentId,
			status: exhausted ? "exhausted" : "failed",
			reasonCode: exhausted ? "retry_cap_exhausted" : "restore_failed",
			attempt,
			error,
		});
		skippedTaskIds.push(taskId);
	}
	if (stateChanged) {
		deps.onStateUpdated?.();
	}
	return { recoveredTaskIds, skippedTaskIds };
}
