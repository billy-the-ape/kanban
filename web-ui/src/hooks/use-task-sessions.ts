// Frontend facade for task-scoped runtime actions.
// It owns how the board and detail view start, stop, resize, and route task
// sessions across native Cline and PTY-backed agents.
import type { Dispatch, SetStateAction } from "react";
import { useCallback } from "react";

import { notifyError } from "@/components/app-toaster";
import { selectNewestTaskSessionSummary } from "@/hooks/home-sidebar-agent-panel-session-summary";
import { type ClineChatActionResult, useClineChatRuntimeActions } from "@/hooks/use-cline-chat-runtime-actions";
import { estimateTaskSessionGeometry } from "@/runtime/task-session-geometry";
import { getRuntimeTrpcClient } from "@/runtime/trpc-client";
import type {
	RuntimeTaskChatMessage,
	RuntimeTaskInitialStartOutcome,
	RuntimeTaskInitialStartStatusResponse,
	RuntimeTaskSessionMode,
	RuntimeTaskSessionSummary,
	RuntimeTaskWorkspaceInfoResponse,
	RuntimeWorktreeDeleteResponse,
	RuntimeWorktreeEnsureResponse,
} from "@/runtime/types";
import { trackTaskResumedFromTrash } from "@/telemetry/events";
import { getTerminalController } from "@/terminal/terminal-controller-registry";
import { getTerminalGeometry } from "@/terminal/terminal-geometry-registry";
import type { SendTerminalInputOptions } from "@/terminal/terminal-input";
import type { BoardCard } from "@/types";

interface UseTaskSessionsInput {
	currentProjectId: string | null;
	setSessions: Dispatch<SetStateAction<Record<string, RuntimeTaskSessionSummary>>>;
}

interface EnsureTaskWorkspaceResult {
	ok: boolean;
	message?: string;
	response?: Extract<RuntimeWorktreeEnsureResponse, { ok: true }>;
}

interface SendTaskSessionInputResult {
	ok: boolean;
	message?: string;
}

interface StartTaskSessionResult {
	ok: boolean;
	message?: string;
	/** UPD-1: server-reported initial-start preparation outcome (final stage on success, structured failure on a blocked refresh). */
	initialStart?: RuntimeTaskInitialStartOutcome | null;
}

/** How long the submit keystroke waits for a pasted prompt to reach the CLI. */
const TERMINAL_SUBMIT_GAP_MS = 200;

interface StartTaskSessionOptions {
	resumeFromTrash?: boolean;
}

export interface UseTaskSessionsResult {
	upsertSession: (summary: RuntimeTaskSessionSummary) => void;
	ensureTaskWorkspace: (task: BoardCard) => Promise<EnsureTaskWorkspaceResult>;
	/**
	 * UPD-0: pollable initial-start preparation status. Callers use
	 * `initialStartBaselineFixed` to distinguish fresh, unstarted tasks (server-
	 * derived; never a local heuristic) from tasks that already have a fixed
	 * baseline and keep the pre-start ensure.
	 */
	getTaskInitialStartStatus: (taskId: string) => Promise<RuntimeTaskInitialStartStatusResponse | null>;
	startTaskSession: (task: BoardCard, options?: StartTaskSessionOptions) => Promise<StartTaskSessionResult>;
	/**
	 * AA-UNSUPPORTED: relaunches a task that never started, in its existing
	 * worktree and with its stored prompt. The server refuses the call unless the
	 * worktree is still at its saved baseline and no conversation exists, so a
	 * double click cannot start a second agent or replay the prompt.
	 */
	recoverUnstartedTask: (task: BoardCard) => Promise<StartTaskSessionResult>;
	stopTaskSession: (taskId: string) => Promise<void>;
	pausePiTask: (taskId: string) => Promise<void>;
	sendTaskSessionInput: (
		taskId: string,
		text: string,
		options?: SendTerminalInputOptions,
	) => Promise<SendTaskSessionInputResult>;
	/**
	 * Delivers a composed prompt to a live session as one paste plus its own
	 * submit keystroke, so a multi-line instruction arrives as a single turn.
	 */
	sendTaskSessionPrompt: (taskId: string, text: string) => Promise<SendTaskSessionInputResult>;
	sendTaskChatMessage: (
		taskId: string,
		text: string,
		options?: { mode?: RuntimeTaskSessionMode; source?: "user" | "automated" },
	) => Promise<ClineChatActionResult>;
	abortTaskChatTurn: (taskId: string) => Promise<ClineChatActionResult>;
	cancelTaskChatTurn: (taskId: string) => Promise<ClineChatActionResult>;
	fetchTaskChatMessages: (taskId: string) => Promise<RuntimeTaskChatMessage[] | null>;
	cleanupTaskWorkspace: (taskId: string) => Promise<RuntimeWorktreeDeleteResponse | null>;
	fetchTaskWorkspaceInfo: (task: BoardCard) => Promise<RuntimeTaskWorkspaceInfoResponse | null>;
}

export function useTaskSessions({ currentProjectId, setSessions }: UseTaskSessionsInput): UseTaskSessionsResult {
	/*
		This merge needs to stay monotonic.

		We chased a nasty terminal bug where Home and Detail panes would appear to
		clear themselves right after starting a task or shell command. The actual
		sequence was:

		1. A new live session started and the terminal correctly saw a new startedAt.
		2. usePersistentTerminalSession reset the xterm instance for the new session.
		3. A stale summary from an older interrupted session was replayed back into
		   React state from workspace hydration or the persistent terminal cache.
		4. That older summary overwrote the newer running one.
		5. The UI then bounced between old and new session identities, causing extra
		   cleanup, remount, and reset cycles that looked like the terminal output
		   had vanished.

		Because of that, every task/session summary write here must prefer the
		newest summary and ignore older ones. If this ever becomes a plain
		last-write-wins assignment again, the "terminal randomly clears out"
		regression is very likely to come back.
	*/
	const upsertSession = useCallback(
		(summary: RuntimeTaskSessionSummary) => {
			setSessions((current) => {
				const previousSummary = current[summary.taskId] ?? null;
				const newestSummary = selectNewestTaskSessionSummary(previousSummary, summary);
				if (newestSummary !== summary) {
					return current;
				}
				return {
					...current,
					[summary.taskId]: newestSummary,
				};
			});
		},
		[setSessions],
	);
	const {
		sendTaskChatMessage,
		loadTaskChatMessages: fetchTaskChatMessages,
		abortTaskChatTurn,
		cancelTaskChatTurn,
	} = useClineChatRuntimeActions({
		currentProjectId,
		onSessionSummary: upsertSession,
	});

	const ensureTaskWorkspace = useCallback(
		async (task: BoardCard): Promise<EnsureTaskWorkspaceResult> => {
			if (!currentProjectId) {
				return { ok: false, message: "No project selected." };
			}
			try {
				const trpcClient = getRuntimeTrpcClient(currentProjectId);
				const payload = await trpcClient.workspace.ensureWorktree.mutate({
					taskId: task.id,
					baseRef: task.baseRef,
				});
				if (!payload.ok) {
					// UPD-0: a never-started task's worktree is created by
					// runtime.startTaskSession (after the base refresh), so the
					// refusal is not a failure for a caller that is about to start.
					if (payload.category === "initial_start_preparation_required") {
						return { ok: true };
					}
					return {
						ok: false,
						message: payload.error ?? "Worktree setup failed.",
					};
				}
				return { ok: true, response: payload };
			} catch (error) {
				const message = error instanceof Error ? error.message : String(error);
				return { ok: false, message };
			}
		},
		[currentProjectId],
	);

	const startTaskSession = useCallback(
		async (task: BoardCard, options?: StartTaskSessionOptions): Promise<StartTaskSessionResult> => {
			if (!currentProjectId) {
				return { ok: false, message: "No project selected." };
			}
			try {
				const kickoffPrompt = options?.resumeFromTrash ? "" : task.prompt.trim();
				const trpcClient = getRuntimeTrpcClient(currentProjectId);
				const geometry =
					getTerminalGeometry(task.id) ?? estimateTaskSessionGeometry(window.innerWidth, window.innerHeight);
				const payload = await trpcClient.runtime.startTaskSession.mutate({
					taskId: task.id,
					prompt: kickoffPrompt,
					taskTitle: task.title,
					images: options?.resumeFromTrash ? undefined : task.images,
					startInPlanMode: options?.resumeFromTrash ? undefined : task.startInPlanMode,
					resumeFromTrash: options?.resumeFromTrash,
					baseRef: task.baseRef,
					// UPD-1: client-side copy of the persisted card policy; the
					// runtime re-reads the board value and prefers it when present.
					updateBaseRefBeforeStart: task.updateBaseRefBeforeStart !== false,
					cols: geometry.cols,
					rows: geometry.rows,
					agentId: task.agentId,
					clineSettings: task.clineSettings,
				});
				if (!payload.ok || !payload.summary) {
					// UPD-1: a blocked base refresh is a structured failure
					// (selected ref + reason + remedy) surfaced verbatim.
					const failure = payload.initialStart?.failure;
					const message = failure
						? `Base ref update blocked for ${failure.selectedRef ?? task.baseRef}: ${failure.reason} ${failure.remedy}`
						: (payload.error ?? "Task session start failed.");
					return {
						ok: false,
						message,
						initialStart: payload.initialStart,
					};
				}
				upsertSession(payload.summary);
				if (options?.resumeFromTrash) {
					trackTaskResumedFromTrash();
				}
				return { ok: true, initialStart: payload.initialStart };
			} catch (error) {
				const message = error instanceof Error ? error.message : String(error);
				return { ok: false, message };
			}
		},
		[currentProjectId, upsertSession],
	);

	// UPD-0: durable, server-derived preparation status for the start path.
	// Null on transport errors so callers fall back to the conservative
	// (ensure-before-start) behavior instead of skipping preparation work.
	const getTaskInitialStartStatus = useCallback(
		async (taskId: string): Promise<RuntimeTaskInitialStartStatusResponse | null> => {
			if (!currentProjectId) {
				return null;
			}
			try {
				const trpcClient = getRuntimeTrpcClient(currentProjectId);
				return await trpcClient.runtime.taskInitialStartStatus.query({ taskId });
			} catch {
				return null;
			}
		},
		[currentProjectId],
	);

	// AA-UNSUPPORTED: in-place relaunch of a task whose launch never produced an
	// agent. It sends the stored prompt with `recoverUnstartedSession`, so the
	// server applies its own guards (existing clean worktree, no conversation)
	// rather than trusting the caller's view of the board.
	const recoverUnstartedTask = useCallback(
		async (task: BoardCard): Promise<StartTaskSessionResult> => {
			if (!currentProjectId) {
				return { ok: false, message: "No project selected." };
			}
			try {
				const trpcClient = getRuntimeTrpcClient(currentProjectId);
				const geometry =
					getTerminalGeometry(task.id) ?? estimateTaskSessionGeometry(window.innerWidth, window.innerHeight);
				const payload = await trpcClient.runtime.startTaskSession.mutate({
					taskId: task.id,
					// The stored prompt is the point of recovery: the task never sent it.
					prompt: task.prompt.trim(),
					taskTitle: task.title,
					images: task.images,
					startInPlanMode: task.startInPlanMode,
					recoverUnstartedSession: true,
					baseRef: task.baseRef,
					// The worktree already exists, so nothing here refreshes the base ref.
					updateBaseRefBeforeStart: false,
					cols: geometry.cols,
					rows: geometry.rows,
					agentId: task.agentId,
					clineSettings: task.clineSettings,
				});
				if (!payload.ok || !payload.summary) {
					return {
						ok: false,
						message: payload.error ?? "Could not relaunch this task.",
						initialStart: payload.initialStart,
					};
				}
				upsertSession(payload.summary);
				return { ok: true, initialStart: payload.initialStart };
			} catch (error) {
				const message = error instanceof Error ? error.message : String(error);
				return { ok: false, message };
			}
		},
		[currentProjectId, upsertSession],
	);

	const stopTaskSession = useCallback(
		async (taskId: string): Promise<void> => {
			if (!currentProjectId) {
				return;
			}
			try {
				const trpcClient = getRuntimeTrpcClient(currentProjectId);
				await trpcClient.runtime.stopTaskSession.mutate({ taskId });
			} catch {
				// Ignore stop errors during cleanup.
			}
		},
		[currentProjectId],
	);

	const sendTaskSessionInput = useCallback(
		async (taskId: string, text: string, options?: SendTerminalInputOptions): Promise<SendTaskSessionInputResult> => {
			const appendNewline = options?.appendNewline ?? true;
			const controller = options?.preferTerminal === false ? null : getTerminalController(taskId);
			if (controller) {
				const sent =
					options?.mode === "paste"
						? !appendNewline && controller.paste(text)
						: controller.input(appendNewline ? `${text}\n` : text);
				if (sent) {
					return { ok: true };
				}
			}
			if (!currentProjectId) {
				return { ok: false, message: "No project selected." };
			}
			try {
				const trpcClient = getRuntimeTrpcClient(currentProjectId);
				const payload = await trpcClient.runtime.sendTaskSessionInput.mutate({
					taskId,
					text,
					appendNewline,
					// Reaching this line means no mounted terminal took the paste, and the
					// server write is otherwise verbatim keystrokes: a multi-line prompt told
					// as a paste has to be framed as one there or its own newlines submit it
					// line by line.
					paste: options?.mode === "paste",
				});
				if (!payload.ok) {
					const errorMessage = payload.error || "Task session input failed.";
					return { ok: false, message: errorMessage };
				}
				if (payload.summary) {
					upsertSession(payload.summary);
				}
				return { ok: true };
			} catch (error) {
				const message = error instanceof Error ? error.message : String(error);
				return { ok: false, message };
			}
		},
		[currentProjectId, upsertSession],
	);

	const pausePiTask = useCallback(
		async (taskId: string) => {
			// Escape is Pi's default turn interrupt. It leaves the prompt and PTY open.
			const result = await sendTaskSessionInput(taskId, "\u001b", {
				appendNewline: false,
				preferTerminal: false,
			});
			if (!result.ok) {
				notifyError(result.message ?? "Could not pause Pi.");
			}
		},
		[sendTaskSessionInput],
	);

	/**
	 * Sends a composed prompt to a live session the way a terminal typist would:
	 * the text as one paste, then Enter as its own keystroke behind it.
	 *
	 * Both halves matter, and neither is a stylistic choice. Pasting keeps a
	 * multi-line instruction from submitting itself on its first line - every Enter
	 * a TUI receives between turns is a submit, so `text + "\n"` would run the first
	 * line as a whole turn and type the rest into the next one - and that has to hold
	 * on both delivery paths: a mounted terminal frames the paste itself, and the
	 * server path is told it is a paste (see `sendTaskSessionInput`) so it frames it
	 * too, which is the usual case on the Activity lane. Enter has to arrive after
	 * the paste has landed, or the CLI submits whatever was already on its input line
	 * and leaves the real prompt sitting there unsubmitted.
	 */
	const sendTaskSessionPrompt = useCallback(
		async (taskId: string, text: string): Promise<SendTaskSessionInputResult> => {
			const trimmed = text.trim();
			if (trimmed.length === 0) {
				// A bare Enter is a keystroke with meaning: it submits whatever the CLI
				// already has on its input line. Never send one on an empty draft.
				return { ok: false, message: "There is nothing to send." };
			}
			const typed = await sendTaskSessionInput(taskId, trimmed, { appendNewline: false, mode: "paste" });
			if (!typed.ok) {
				return typed;
			}
			await new Promise((resolve) => {
				setTimeout(resolve, TERMINAL_SUBMIT_GAP_MS);
			});
			return await sendTaskSessionInput(taskId, "\r", { appendNewline: false });
		},
		[sendTaskSessionInput],
	);

	const cleanupTaskWorkspace = useCallback(
		async (taskId: string): Promise<RuntimeWorktreeDeleteResponse | null> => {
			if (!currentProjectId) {
				return null;
			}
			try {
				const trpcClient = getRuntimeTrpcClient(currentProjectId);
				const payload = await trpcClient.workspace.deleteWorktree.mutate({ taskId });
				if (!payload.ok) {
					const message = payload.error ?? "Could not clean up task workspace.";
					console.error(`[cleanupTaskWorkspace] ${message}`);
					return null;
				}
				return payload;
			} catch (error) {
				const message = error instanceof Error ? error.message : String(error);
				console.error(`[cleanupTaskWorkspace] ${message}`);
				return null;
			}
		},
		[currentProjectId],
	);

	const fetchTaskWorkspaceInfo = useCallback(
		async (task: BoardCard): Promise<RuntimeTaskWorkspaceInfoResponse | null> => {
			if (!currentProjectId) {
				return null;
			}
			try {
				const trpcClient = getRuntimeTrpcClient(currentProjectId);
				return await trpcClient.workspace.getTaskContext.query({
					taskId: task.id,
					baseRef: task.baseRef,
				});
			} catch (error) {
				const message = error instanceof Error ? error.message : String(error);
				notifyError(message);
				return null;
			}
		},
		[currentProjectId],
	);

	return {
		upsertSession,
		ensureTaskWorkspace,
		startTaskSession,
		getTaskInitialStartStatus,
		recoverUnstartedTask,
		stopTaskSession,
		pausePiTask,
		sendTaskSessionInput,
		sendTaskSessionPrompt,
		sendTaskChatMessage,
		abortTaskChatTurn,
		cancelTaskChatTurn,
		fetchTaskChatMessages,
		cleanupTaskWorkspace,
		fetchTaskWorkspaceInfo,
	};
}
