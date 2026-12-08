import { isLiveTaskSessionState } from "@runtime-task-display-state";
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
 * restart recovery. Both lanes call this hook, so the dedupe that keeps a card to one
 * request lives in this module rather than in either lane.
 */

/**
 * Requests still outstanding, keyed by the task *and the shape of the record that
 * prompted the ask* (state, and whether a pid exists). A key is added just before a
 * request and dropped the moment that request settles, so it dedupes asks that would
 * otherwise overlap - the transcript lane and the terminal lane mount the same card at
 * the same time, and one lane's unanswered request must not decide what happens to a
 * record that looks different from the one it was made about (`running` with a pid is
 * a request the server ignores; `interrupted` with no pid is the request that recovers
 * a conversation).
 *
 * Nothing here bounds how *often* a card may ask: re-asking takes a change of scope,
 * base ref, agent, state, or pid, because the effect below depends on exactly those.
 * That is what keeps a crash loop bounded, and it is deliberately not delegated to
 * this set. A key that outlived its attempt blocked recovery for the rest of the page
 * session in both directions - a failed ask left the card with nothing to retry, and a
 * *successful* one spent the key for `interrupted` with no pid, which is the shape the
 * *next* Kanban restart returns to, when that conversation is once again exactly as
 * lost as it was before the first restore.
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
			summary.state === "interrupted" || (isLiveTaskSessionState(summary.state) && summary.pid !== null);
		if (!recoverable) {
			return;
		}
		// At most one outstanding request per card per shape of its record: not one per
		// render or per restarted process (that is the crash loop), and not one per lane
		// either, because the transcript and the terminal are two views of the same card.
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
				if (!cancelled && response.ok && response.summary) {
					current.onRestored?.(response.summary);
				}
			})
			.catch(() => {
				// Still no fallback to starting a new conversation if reattachment fails.
			})
			.finally(() => {
				// Released whatever the attempt achieved. Success is the case that looks
				// safe and is not: the restore moves the record on, the card comes back
				// `interrupted` with no pid after the next restart, and that is exactly
				// the key this request spent - so neither lane would ask again and the
				// card would sit on a dead conversation for the rest of the page session.
				attemptedKeys.delete(key);
			});
		return () => {
			cancelled = true;
		};
	}, [enabled, workspaceId, taskId, baseRef, sessionSummary?.agentId, sessionSummary?.state, sessionSummary?.pid]);
}
