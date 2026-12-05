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

/** Tasks already reattached - or already refused - in this page session. */
const attemptedTaskKeys = new Set<string>();

/** Test seam: forget which tasks have been attempted. */
export function resetDetachedPiSessionRestore(): void {
	attemptedTaskKeys.clear();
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
		// One attempt per task per page session: not one per restarted process (that
		// is a client-side crash loop), and not one per lane, because the transcript
		// and the terminal are two views of the same card.
		const key = `${current.workspaceId}:${current.taskId}`;
		if (attemptedTaskKeys.has(key)) {
			return;
		}
		attemptedTaskKeys.add(key);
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
				// Do not fall back to starting a new conversation if reattachment fails.
			});
		return () => {
			cancelled = true;
		};
	}, [enabled, workspaceId, taskId, baseRef, sessionSummary?.agentId, sessionSummary?.state, sessionSummary?.pid]);
}
