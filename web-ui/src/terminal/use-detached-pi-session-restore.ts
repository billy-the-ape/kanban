import { useEffect, useRef } from "react";

import { getRuntimeTrpcClient } from "@/runtime/trpc-client";
import type { RuntimeTaskSessionSummary } from "@/runtime/types";

/**
 * AA-P1 / AA-ACTIVITY: reattach a Pi conversation that outlived its process.
 *
 * After a Kanban restart a persisted Pi task can have no backing PTY, and nothing
 * in the browser knows the conversation is still there unless someone asks. The
 * card asks: `runtime.startTaskSession` with `restoreDetachedSession: true`
 * reattaches an existing conversation, and the backend verifies the session id,
 * worktree, lifecycle, and actual process liveness before starting anything - it
 * never creates a new conversation, so asking is safe. The recoverable rule mirrors
 * `isDetachedPiRestoreCandidate` server-side: a session that already ended (no pid,
 * and not `interrupted`) stays ended.
 *
 * This lived inside `usePersistentTerminalSession` while the terminal was the only
 * way to open a task. A Pi card now opens on the Activity transcript, so a hook
 * mounted only by the terminal would leave an `interrupted` card reading a dead
 * conversation until the reader pressed `Open terminal` - a silent change to
 * restart recovery. Both lanes call this hook, and the attempt cap is module-level
 * so the two lanes can never both ask about the same task.
 */

/**
 * Attempts already made, keyed by the task *and by the state of the record that
 * made asking worth it*. A key answers "have I already asked about this card while
 * it looked like this", which is the question a crash loop is measured against.
 * Keying on the task alone would be too coarse: a `running` card spends the key on
 * a request the server ignores, and the same card after the next Kanban restart is
 * `interrupted` and genuinely needs the request - from either lane.
 */
const attemptedKeys = new Set<string>();

function attemptKey(
	workspaceId: string,
	taskId: string,
	summary: Pick<RuntimeTaskSessionSummary, "state" | "pid">,
): string {
	return `${workspaceId}:${taskId}:${summary.state}:${summary.pid === null ? "detached" : "pid"}`;
}

/** Test seam: forget which attempts have been recorded. */
export function resetDetachedPiSessionRestore(): void {
	attemptedKeys.clear();
}

export interface UseDetachedPiSessionRestoreInput {
	/** Gate for the lane: mounted, on screen, and eligible to hold a session. */
	enabled: boolean;
	workspaceId: string | null;
	taskId: string;
	baseRef: string | null | undefined;
	sessionSummary: RuntimeTaskSessionSummary | null | undefined;
	onRestored?: ((summary: RuntimeTaskSessionSummary) => void) | undefined;
}

export function useDetachedPiSessionRestore(input: UseDetachedPiSessionRestoreInput): void {
	const { enabled, workspaceId, taskId, baseRef, sessionSummary } = input;
	// The effect must re-run when a *different* session record appears, not whenever
	// the summary object is refreshed, so the values it reads are sampled here.
	const latestRef = useRef(input);
	latestRef.current = input;

	useEffect(() => {
		const current = latestRef.current;
		if (!current.enabled || !current.workspaceId || !current.baseRef) {
			return;
		}
		const summary = current.sessionSummary;
		if (!summary || summary.agentId !== "pi") {
			return;
		}
		const recoverable =
			summary.state === "interrupted" ||
			((summary.state === "running" || summary.state === "awaiting_review") && summary.pid !== null);
		if (!recoverable) {
			return;
		}
		// One attempt per card per shape of its record: not one per render or per
		// restarted process (that is the crash loop this cap exists for), and not one
		// per lane either, because the transcript and the terminal are two views of
		// the same card while its record is unchanged.
		const key = attemptKey(current.workspaceId, current.taskId, summary);
		if (attemptedKeys.has(key)) {
			return;
		}
		attemptedKeys.add(key);
		let cancelled = false;
		const workspaceId = current.workspaceId;
		const request = {
			taskId: current.taskId,
			agentId: "pi" as const,
			prompt: "",
			baseRef: current.baseRef,
			restoreDetachedSession: true,
		};
		void getRuntimeTrpcClient(workspaceId)
			.runtime.startTaskSession.mutate(request)
			.then((response) => {
				if (response.ok && response.summary) {
					if (!cancelled) {
						current.onRestored?.(response.summary);
					}
					return;
				}
				// Nothing was reattached, so the cap must not outlive the attempt. A
				// refusal or a response without a summary leaves the conversation
				// exactly where it was, and the record can become worth asking about
				// again later in the same page session; a spent key would silence the
				// only request that can bring it back, for both lanes at once.
				attemptedKeys.delete(key);
			})
			.catch(() => {
				// Same reasoning for a transport failure, and still no fallback to
				// starting a new conversation if reattachment fails.
				attemptedKeys.delete(key);
			});
		return () => {
			cancelled = true;
		};
	}, [enabled, workspaceId, taskId, baseRef, sessionSummary?.agentId, sessionSummary?.state, sessionSummary?.pid]);
}
