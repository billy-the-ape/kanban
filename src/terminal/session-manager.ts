// PTY-backed runtime for non-Cline task sessions and the workspace shell terminal.
// It owns process lifecycle, terminal protocol filtering, and summary updates
// for command-driven agents such as Claude Code, Codex, Gemini, and shell sessions.
import type {
	RuntimeTaskHookActivity,
	RuntimeTaskImage,
	RuntimeTaskSessionSummary,
	RuntimeTaskTurnCheckpoint,
} from "../core/api-contract";
import {
	isLiveTaskSessionState,
	MODEL_CAPACITY_WAIT_ACTIVITY_TEXT,
	MODEL_CAPACITY_WAIT_HOOK_EVENT_NAME,
} from "../core/task-display-state";
import {
	type AgentAdapterLaunchInput,
	type AgentOutputTransitionDetector,
	type AgentOutputTransitionInspectionPredicate,
	prepareAgentLaunch,
} from "./agent-session-adapters";
import {
	hasClaudeWorkspaceTrustPrompt,
	shouldAutoConfirmClaudeWorkspaceTrust,
	stopWorkspaceTrustTimers,
	WORKSPACE_TRUST_CONFIRM_DELAY_MS,
} from "./claude-workspace-trust";
import { hasCodexWorkspaceTrustPrompt, shouldAutoConfirmCodexWorkspaceTrust } from "./codex-workspace-trust";
import { createLaunchAttemptId } from "./hook-runtime-context";
import { createLaunchProvenance } from "./launch-provenance";
import { stripAnsi } from "./output-utils";
import { buildRestorePendingPiPatch, isDetachedPiRestoreCandidate } from "./pi-session-restore";
import { PtySession } from "./pty-session";
import { type HookReviewReason, reduceSessionTransition, type SessionTransitionEvent } from "./session-state-machine";
import { formatErrorText, formatTaskLaunchFailureMessage, logTaskLaunchFailure } from "./task-launch-failure-log";
import {
	createTerminalProtocolFilterState,
	disableOscColorQueryIntercept,
	filterTerminalProtocolOutput,
	type TerminalProtocolFilterState,
} from "./terminal-protocol-filter";
import type { TerminalSessionListener, TerminalSessionService } from "./terminal-session-service";
import { TerminalStateMirror } from "./terminal-state-mirror";

const MAX_WORKSPACE_TRUST_BUFFER_CHARS = 16_384;
const AUTO_RESTART_WINDOW_MS = 5_000;
const MAX_AUTO_RESTARTS_PER_WINDOW = 3;
/** Shown on a task whose initial Pi start is queued behind another model turn. */
const MODEL_CAPACITY_WAIT_MESSAGE = "Waiting for a free model slot; the agent starts when the model has capacity.";
// TUI apps (Codex, OpenCode) can query OSC 10/11 before the browser terminal is attached
// and ready to answer. We intercept those startup probes during early PTY output, synthesize
// foreground/background color replies, then disable the filter once a live terminal listener
// has attached.
const OSC_FOREGROUND_QUERY_REPLY = "\u001b]10;rgb:e6e6/eded/f3f3\u001b\\";
const OSC_BACKGROUND_QUERY_REPLY = "\u001b]11;rgb:1717/1717/2121\u001b\\";

type RestartableSessionRequest =
	| { kind: "task"; request: StartTaskSessionRequest }
	| { kind: "shell"; request: StartShellSessionRequest };

interface ActiveProcessState {
	session: PtySession;
	workspaceTrustBuffer: string | null;
	cols: number;
	rows: number;
	terminalProtocolFilter: TerminalProtocolFilterState;
	onSessionCleanup: (() => Promise<void>) | null;
	deferredStartupInput: string | null;
	detectOutputTransition: AgentOutputTransitionDetector | null;
	shouldInspectOutputForTransition: AgentOutputTransitionInspectionPredicate | null;
	awaitingCodexPromptAfterEnter: boolean;
	autoConfirmedWorkspaceTrust: boolean;
	workspaceTrustConfirmTimer: NodeJS.Timeout | null;
}

interface SessionEntry {
	summary: RuntimeTaskSessionSummary;
	active: ActiveProcessState | null;
	/**
	 * The argv the CLI was launched with, kept for the entry's whole life (unlike
	 * `restartRequest`, which a guarded Pi restore clears). Pi picks its model
	 * endpoint from `--model`/`--provider`, so a follow-up turn must join the
	 * per-model capacity pool its own start joined, not the one the settings
	 * happen to describe now.
	 */
	launchArgs: readonly string[] | null;
	/**
	 * Whether this runtime ever spawned a process for the entry. A record
	 * hydrated after a restart has never run here, so its summary still
	 * describes the previous runtime's conversation — the only thing that says
	 * whether the guarded Pi restore may reattach it.
	 */
	startedInThisRuntime: boolean;
	terminalStateMirror: TerminalStateMirror | null;
	listenerIdCounter: number;
	listeners: Map<number, TerminalSessionListener>;
	restartRequest: RestartableSessionRequest | null;
	suppressAutoRestartOnExit: boolean;
	autoRestartTimestamps: number[];
	pendingAutoRestart: Promise<void> | null;
}

export interface StartTaskSessionRequest {
	taskId: string;
	agentId: AgentAdapterLaunchInput["agentId"];
	binary: string;
	args: string[];
	autonomousModeEnabled?: boolean;
	cwd: string;
	prompt: string;
	images?: RuntimeTaskImage[];
	startInPlanMode?: boolean;
	resumeFromTrash?: boolean;
	/** Reattach a saved Pi conversation but do not begin a model turn. */
	restoreDetachedSession?: boolean;
	restorePaused?: boolean;
	cols?: number;
	rows?: number;
	env?: Record<string, string | undefined>;
	workspaceId?: string;
}

export interface StartShellSessionRequest {
	taskId: string;
	cwd: string;
	cols?: number;
	rows?: number;
	binary: string;
	args?: string[];
	env?: Record<string, string | undefined>;
}

function now(): number {
	return Date.now();
}

function createDefaultSummary(taskId: string): RuntimeTaskSessionSummary {
	return {
		taskId,
		state: "idle",
		agentId: null,
		workspacePath: null,
		pid: null,
		startedAt: null,
		updatedAt: now(),
		lastOutputAt: null,
		reviewReason: null,
		exitCode: null,
		lastHookAt: null,
		latestHookActivity: null,
		warningMessage: null,
		latestTurnCheckpoint: null,
		previousTurnCheckpoint: null,
		launchAttemptId: null,
		launchProvenance: null,
	};
}

function cloneSummary(summary: RuntimeTaskSessionSummary): RuntimeTaskSessionSummary {
	return {
		...summary,
	};
}

function updateSummary(entry: SessionEntry, patch: Partial<RuntimeTaskSessionSummary>): RuntimeTaskSessionSummary {
	entry.summary = {
		...entry.summary,
		...patch,
		updatedAt: now(),
	};
	return entry.summary;
}

function cloneStartTaskSessionRequest(request: StartTaskSessionRequest): StartTaskSessionRequest {
	return {
		...request,
		args: [...request.args],
		images: request.images ? request.images.map((image) => ({ ...image })) : undefined,
		env: request.env ? { ...request.env } : undefined,
	};
}

function cloneStartShellSessionRequest(request: StartShellSessionRequest): StartShellSessionRequest {
	return {
		...request,
		args: request.args ? [...request.args] : undefined,
		env: request.env ? { ...request.env } : undefined,
	};
}

function formatSpawnFailure(binary: string, error: unknown): string {
	const message = error instanceof Error ? error.message : String(error);
	const normalized = message.toLowerCase();
	if (normalized.includes("posix_spawnp failed") || normalized.includes("enoent")) {
		return `Failed to launch "${binary}". Command not found. Install a supported agent CLI and select it in Settings.`;
	}
	return `Failed to launch "${binary}": ${message}`;
}

/**
 * The summary patch a launch that never produced a process writes.
 *
 * Two shapes on purpose:
 *
 * - A **new** launch has nothing left to protect, so the record becomes a failure
 *   the card, the detail view and a diagnostics download can all still show after
 *   the toast is gone (`warningMessage`). `externalSessionId` is deliberately
 *   kept: it is the id the agent itself reported for this card and the only
 *   handle for resuming that exact conversation, and a failed launch destroyed
 *   the attempt, not the agent's record.
 * - A **restore** attempt must leave the prior record alone. `interrupted` (plus
 *   its pid, checkpoints and last output) is the only evidence that a Pi
 *   conversation exists to reattach: overwriting it with `failed` makes
 *   `isDetachedPiRestoreCandidate` false for good, every later Restore answers
 *   "No interrupted Pi process exists", and the settled-record path can then
 *   archive a worktree whose JSONL is still intact. A transient failure in the
 *   restore path must not consume the card's ability to recover.
 */
function launchFailurePatch(
	isRestoreAttempt: boolean,
	request: StartTaskSessionRequest,
	message: string,
): Partial<RuntimeTaskSessionSummary> {
	if (isRestoreAttempt) {
		return { warningMessage: message };
	}
	return {
		state: "failed",
		agentId: request.agentId,
		workspacePath: request.cwd,
		pid: null,
		startedAt: null,
		lastOutputAt: null,
		reviewReason: "error",
		exitCode: null,
		lastHookAt: null,
		latestHookActivity: null,
		latestTurnCheckpoint: null,
		previousTurnCheckpoint: null,
		// No live attempt to own hook events after a failed launch.
		launchAttemptId: null,
		launchProvenance: null,
		warningMessage: message,
	};
}

function formatShellSpawnFailure(binary: string, error: unknown): string {
	const message = error instanceof Error ? error.message : String(error);
	const normalized = message.toLowerCase();
	if (normalized.includes("posix_spawnp failed") || normalized.includes("enoent")) {
		return `Failed to launch "${binary}". Command not found on this system.`;
	}
	return `Failed to launch "${binary}": ${message}`;
}

function buildTerminalEnvironment(
	...sources: Array<Record<string, string | undefined> | undefined>
): Record<string, string | undefined> {
	return {
		...process.env,
		...Object.assign({}, ...sources),
		COLORTERM: "truecolor",
		TERM: "xterm-256color",
		TERM_PROGRAM: "kanban",
	};
}

function hasCodexInteractivePrompt(text: string): boolean {
	const stripped = stripAnsi(text);
	return /(?:^|[\n\r])\s*›\s*/u.test(stripped);
}

function hasCodexStartupUiRendered(text: string): boolean {
	const stripped = stripAnsi(text).toLowerCase();
	return stripped.includes("openai codex (v");
}

export class TerminalSessionManager implements TerminalSessionService {
	private readonly entries = new Map<string, SessionEntry>();
	private readonly summaryListeners = new Set<(summary: RuntimeTaskSessionSummary) => void>();
	/** Runs before this manager's sessions are bulk-stopped; see `setOnBulkStop`. */
	private bulkStopListener: (() => void) | null = null;

	private trySendDeferredCodexStartupInput(taskId: string): boolean {
		const entry = this.entries.get(taskId);
		const active = entry?.active;
		if (!entry || !active || entry.summary.agentId !== "codex") {
			return false;
		}
		if (active.deferredStartupInput === null) {
			return false;
		}
		const trustPromptVisible =
			active.workspaceTrustBuffer !== null && hasCodexWorkspaceTrustPrompt(active.workspaceTrustBuffer);
		if (trustPromptVisible) {
			return false;
		}
		const deferredInput = active.deferredStartupInput;
		active.deferredStartupInput = null;
		active.session.write(deferredInput);
		return true;
	}

	private hasLiveOutputListener(entry: SessionEntry): boolean {
		for (const listener of entry.listeners.values()) {
			if (listener.onOutput) {
				return true;
			}
		}
		return false;
	}

	onSummary(listener: (summary: RuntimeTaskSessionSummary) => void): () => void {
		this.summaryListeners.add(listener);
		return () => {
			this.summaryListeners.delete(listener);
		};
	}

	hydrateFromRecord(record: Record<string, RuntimeTaskSessionSummary>): void {
		for (const [taskId, summary] of Object.entries(record)) {
			this.entries.set(taskId, {
				summary: cloneSummary(summary),
				active: null,
				// Nothing was launched in this runtime, so no argv survives a restart;
				// the next start records its own.
				launchArgs: null,
				// Hydrated records never ran here: they still describe the previous
				// runtime's conversation, which is what makes them restore candidates.
				startedInThisRuntime: false,
				terminalStateMirror: null,
				listenerIdCounter: 1,
				listeners: new Map(),
				restartRequest: null,
				suppressAutoRestartOnExit: false,
				autoRestartTimestamps: [],
				pendingAutoRestart: null,
			});
		}
	}

	getSummary(taskId: string): RuntimeTaskSessionSummary | null {
		const entry = this.entries.get(taskId);
		return entry ? cloneSummary(entry.summary) : null;
	}

	listSummaries(): RuntimeTaskSessionSummary[] {
		return Array.from(this.entries.values()).map((entry) => cloneSummary(entry.summary));
	}

	/**
	 * Whether a process is running for this task in this runtime. Summaries
	 * hydrated from disk after a restart have no process behind them, even when
	 * their persisted state still reads "running".
	 */
	hasActiveProcess(taskId: string): boolean {
		return Boolean(this.entries.get(taskId)?.active);
	}

	/**
	 * The argv the task's CLI was launched with, or null when no session started
	 * here. Read-only: callers may not rewrite what a live process was started
	 * with.
	 */
	getLaunchArgs(taskId: string): readonly string[] | null {
		const args = this.entries.get(taskId)?.launchArgs;
		return args ? [...args] : null;
	}

	attach(taskId: string, listener: TerminalSessionListener): (() => void) | null {
		const entry = this.ensureEntry(taskId);

		listener.onState?.(cloneSummary(entry.summary));
		if (entry.active && listener.onOutput) {
			disableOscColorQueryIntercept(entry.active.terminalProtocolFilter);
		}

		const listenerId = entry.listenerIdCounter;
		entry.listenerIdCounter += 1;
		entry.listeners.set(listenerId, listener);

		return () => {
			entry.listeners.delete(listenerId);
		};
	}

	async getRestoreSnapshot(taskId: string) {
		const entry = this.entries.get(taskId);
		if (!entry?.terminalStateMirror) {
			return null;
		}
		return await entry.terminalStateMirror.getSnapshot();
	}

	async startTaskSession(request: StartTaskSessionRequest): Promise<RuntimeTaskSessionSummary> {
		if (request.restoreDetachedSession && request.agentId !== "pi") {
			throw new Error("Detached session restoration is only supported for Pi.");
		}
		const entry = this.ensureEntry(request.taskId);
		// From here on the entry describes a process this runtime owns, so its
		// summary no longer stands in for a previous runtime's conversation.
		entry.startedInThisRuntime = true;
		const summaryBeforeRestore = entry.summary;
		// Restored Pi sessions never inherit the normal PTY auto-restart path.
		// Doing so would bypass the API's exact-session/worktree safety checks.
		if (request.restoreDetachedSession) {
			entry.restartRequest = null;
		} else {
			entry.restartRequest = {
				kind: "task",
				request: cloneStartTaskSessionRequest(request),
			};
		}
		if (entry.active && isLiveTaskSessionState(entry.summary.state)) {
			return cloneSummary(entry.summary);
		}

		entry.launchArgs = [...request.args];
		if (entry.active) {
			stopWorkspaceTrustTimers(entry.active);
			entry.active.session.stop();
			entry.active = null;
		}
		entry.terminalStateMirror?.dispose();
		entry.terminalStateMirror = null;

		const cols = Number.isFinite(request.cols) && (request.cols ?? 0) > 0 ? Math.floor(request.cols ?? 0) : 120;
		const rows = Number.isFinite(request.rows) && (request.rows ?? 0) > 0 ? Math.floor(request.rows ?? 0) : 40;
		const terminalStateMirror = new TerminalStateMirror(cols, rows, {
			onInputResponse: (data) => {
				if (!entry.active || this.hasLiveOutputListener(entry)) {
					return;
				}
				entry.active.session.write(data);
			},
		});

		// AA-S1: each start mints a fresh launch attempt token. Hook events
		// carrying an older token belong to a superseded attempt and are
		// rejected at the hook boundary instead of moving this card.
		const launchAttemptId = createLaunchAttemptId();
		// AA-S1: a deliberate resume records the fingerprint it changed from. A
		// first launch for this card has no previous attempt, so it stays null.
		const previousConfigFingerprint = entry.summary.launchProvenance?.configFingerprint ?? null;
		// AA-UNSUPPORTED: adapter preparation used to sit outside the spawn guard
		// below, so an adapter that refused the request (an unsupported setting) or
		// failed to generate its launch resources threw past every summary write.
		// The card then looked like an ordinary paused task with an empty terminal:
		// `idle`, no pid, no message. Preparation is a launch failure like any other,
		// so it persists a failed summary the card, the detail view and a diagnostics
		// download can all show, and logs it with the stage that broke.
		let launch: Awaited<ReturnType<typeof prepareAgentLaunch>>;
		try {
			launch = await prepareAgentLaunch({
				taskId: request.taskId,
				agentId: request.agentId,
				binary: request.binary,
				args: request.args,
				autonomousModeEnabled: request.autonomousModeEnabled,
				cwd: request.cwd,
				prompt: request.prompt,
				images: request.images,
				startInPlanMode: request.startInPlanMode,
				resumeFromTrash: request.resumeFromTrash,
				env: request.env,
				workspaceId: request.workspaceId,
				attemptId: launchAttemptId,
				// AA-O1a: the session id this card's own agent reported earlier. Only
				// adapters with exact resume use it, and only for resume intent: a fresh
				// launch starts a new conversation, so a stale id must not reach it.
				externalSessionId: request.resumeFromTrash ? (entry.summary.externalSessionId ?? null) : null,
			});
		} catch (error) {
			terminalStateMirror.dispose();
			const preparedFailure = formatTaskLaunchFailureMessage("adapter-preparation", formatErrorText(error));
			const summary = updateSummary(
				entry,
				launchFailurePatch(request.restoreDetachedSession === true, request, preparedFailure),
			);
			this.emitSummary(summary);
			logTaskLaunchFailure({
				taskId: request.taskId,
				agentId: request.agentId,
				stage: "adapter-preparation",
				error,
				workspaceId: request.workspaceId ?? null,
			});
			throw error;
		}
		const launchEnvForProvenance: Record<string, string | undefined> = {
			...request.env,
			...launch.env,
		};

		const env = buildTerminalEnvironment(request.env, launch.env);

		// Adapters can wrap the configured agent binary when they need extra runtime wiring
		// (for example, Codex uses a wrapper script to watch session logs for hook transitions).
		const commandBinary = launch.binary ?? request.binary;
		const commandArgs = [...launch.args];
		if (request.agentId === "opencode" || request.agentId === "vibe") entry.launchArgs = commandArgs;
		const hasCodexLaunchSignature = [commandBinary, ...commandArgs].some((part) =>
			part.toLowerCase().includes("codex"),
		);
		let session: PtySession;
		try {
			session = PtySession.spawn({
				binary: commandBinary,
				args: commandArgs,
				cwd: request.cwd,
				env,
				cols,
				rows,
				onData: (chunk) => {
					if (!entry.active) {
						return;
					}

					const filteredChunk = filterTerminalProtocolOutput(entry.active.terminalProtocolFilter, chunk, {
						onOsc10ForegroundQuery: () => entry.active?.session.write(OSC_FOREGROUND_QUERY_REPLY),
						onOsc11BackgroundQuery: () => entry.active?.session.write(OSC_BACKGROUND_QUERY_REPLY),
					});
					if (filteredChunk.byteLength === 0) {
						return;
					}
					entry.terminalStateMirror?.applyOutput(filteredChunk);

					const needsDecodedOutput =
						entry.active.workspaceTrustBuffer !== null ||
						(entry.active.detectOutputTransition !== null &&
							(entry.active.shouldInspectOutputForTransition?.(entry.summary) ?? true));
					const data = needsDecodedOutput ? filteredChunk.toString("utf8") : "";

					if (entry.active.workspaceTrustBuffer !== null) {
						entry.active.workspaceTrustBuffer += data;
						if (entry.active.workspaceTrustBuffer.length > MAX_WORKSPACE_TRUST_BUFFER_CHARS) {
							entry.active.workspaceTrustBuffer = entry.active.workspaceTrustBuffer.slice(
								-MAX_WORKSPACE_TRUST_BUFFER_CHARS,
							);
						}
						if (!entry.active.autoConfirmedWorkspaceTrust && entry.active.workspaceTrustConfirmTimer === null) {
							const hasClaudePrompt = hasClaudeWorkspaceTrustPrompt(entry.active.workspaceTrustBuffer);
							const hasCodexPrompt = hasCodexWorkspaceTrustPrompt(entry.active.workspaceTrustBuffer);
							if (hasClaudePrompt || hasCodexPrompt) {
								entry.active.autoConfirmedWorkspaceTrust = true;
								const trustConfirmDelayMs = WORKSPACE_TRUST_CONFIRM_DELAY_MS;
								entry.active.workspaceTrustConfirmTimer = setTimeout(() => {
									const activeEntry = this.entries.get(request.taskId)?.active;
									if (!activeEntry || !activeEntry.autoConfirmedWorkspaceTrust) {
										return;
									}
									activeEntry.session.write("\r");
									// Trust text can remain in the rolling buffer after we auto-confirm.
									// Clear it so later startup/prompt checks do not match stale trust output.
									if (activeEntry.workspaceTrustBuffer !== null) {
										activeEntry.workspaceTrustBuffer = "";
									}
									activeEntry.workspaceTrustConfirmTimer = null;
								}, trustConfirmDelayMs);
							}
						}
					}
					updateSummary(entry, { lastOutputAt: now() });

					// Codex plan-mode startup input is deferred until we know the TUI rendered.
					// Trigger on either the interactive prompt marker or the startup header text.
					if (
						entry.summary.agentId === "codex" &&
						entry.active.deferredStartupInput !== null &&
						data.length > 0 &&
						(hasCodexInteractivePrompt(data) ||
							hasCodexStartupUiRendered(data) ||
							(entry.active.workspaceTrustBuffer !== null &&
								(hasCodexInteractivePrompt(entry.active.workspaceTrustBuffer) ||
									hasCodexStartupUiRendered(entry.active.workspaceTrustBuffer))))
					) {
						this.trySendDeferredCodexStartupInput(request.taskId);
					}

					const adapterEvent = entry.active.detectOutputTransition?.(data, entry.summary) ?? null;
					if (adapterEvent) {
						const requiresEnterForCodex =
							adapterEvent.type === "agent.prompt-ready" &&
							entry.summary.agentId === "codex" &&
							!entry.active.awaitingCodexPromptAfterEnter;
						if (!requiresEnterForCodex) {
							const summary = this.applySessionEvent(entry, adapterEvent);
							if (adapterEvent.type === "agent.prompt-ready" && entry.summary.agentId === "codex") {
								entry.active.awaitingCodexPromptAfterEnter = false;
							}
							for (const taskListener of entry.listeners.values()) {
								taskListener.onState?.(cloneSummary(summary));
							}
							this.emitSummary(summary);
						}
					}

					for (const taskListener of entry.listeners.values()) {
						taskListener.onOutput?.(filteredChunk);
					}
				},
				onExit: (event) => {
					const currentEntry = this.entries.get(request.taskId);
					if (!currentEntry) {
						return;
					}
					const currentActive = currentEntry.active;
					if (!currentActive) {
						return;
					}
					stopWorkspaceTrustTimers(currentActive);

					const summary = this.applySessionEvent(currentEntry, {
						type: "process.exit",
						exitCode: event.exitCode,
						interrupted: currentActive.session.wasInterrupted(),
					});
					const shouldAutoRestart = this.shouldAutoRestart(currentEntry);

					for (const taskListener of currentEntry.listeners.values()) {
						taskListener.onState?.(cloneSummary(summary));
						taskListener.onExit?.(event.exitCode);
					}
					currentEntry.active = null;
					this.emitSummary(summary);
					const cleanupFn = currentActive.onSessionCleanup;
					currentActive.onSessionCleanup = null;
					// Cleanup is ordered before the replacement attempt on purpose: an
					// agent whose generated file is per task (Kiro) would otherwise have
					// the new attempt's file deleted by the attempt that just exited.
					if (cleanupFn) {
						void cleanupFn()
							.catch(() => {
								// Best effort: cleanup failure is non-critical.
							})
							.finally(() => {
								if (shouldAutoRestart) {
									this.scheduleAutoRestart(currentEntry);
								}
							});
					} else if (shouldAutoRestart) {
						this.scheduleAutoRestart(currentEntry);
					}
				},
			});
		} catch (error) {
			if (launch.cleanup) {
				void launch.cleanup().catch(() => {
					// Best effort: cleanup failure is non-critical.
				});
			}
			terminalStateMirror.dispose();
			const spawnFailure = formatSpawnFailure(commandBinary, error);
			const summary = updateSummary(
				entry,
				launchFailurePatch(request.restoreDetachedSession === true, request, spawnFailure),
			);
			this.emitSummary(summary);
			logTaskLaunchFailure({
				taskId: request.taskId,
				agentId: request.agentId,
				stage: "process-spawn",
				error,
				workspaceId: request.workspaceId ?? null,
			});
			throw new Error(spawnFailure);
		}

		const active: ActiveProcessState = {
			session,
			workspaceTrustBuffer:
				shouldAutoConfirmClaudeWorkspaceTrust(request.agentId, request.cwd) ||
				shouldAutoConfirmCodexWorkspaceTrust(request.agentId, request.cwd) ||
				hasCodexLaunchSignature
					? ""
					: null,
			cols,
			rows,
			terminalProtocolFilter: createTerminalProtocolFilterState({
				interceptOscColorQueries: true,
				suppressDeviceAttributeQueries: request.agentId === "droid",
			}),
			onSessionCleanup: launch.cleanup ?? null,
			deferredStartupInput: launch.deferredStartupInput ?? null,
			detectOutputTransition: launch.detectOutputTransition ?? null,
			shouldInspectOutputForTransition: launch.shouldInspectOutputForTransition ?? null,
			awaitingCodexPromptAfterEnter: false,
			autoConfirmedWorkspaceTrust: false,
			workspaceTrustConfirmTimer: null,
		};
		entry.active = active;
		entry.terminalStateMirror = terminalStateMirror;

		const startedAt = now();
		// AA-S1: pin the running process to the settings it started with. A
		// deliberate resume after a configuration change records the fingerprint
		// it changed from; the first launch has nothing to compare against.
		const launchProvenance = createLaunchProvenance({
			attemptId: launchAttemptId,
			agentId: request.agentId,
			binary: commandBinary,
			args: commandArgs,
			env: launchEnvForProvenance,
			prompt: request.prompt,
			cwd: request.cwd,
			taskId: request.taskId,
			workspaceId: request.workspaceId ?? null,
			startedAt,
			previousConfigFingerprint,
		});
		// A restored Pi has a live prompt and no active turn. Its board lane
		// determines whether to show Pause or retain its previous review reason.
		const restoredReviewReason =
			summaryBeforeRestore.state === "awaiting_review" &&
			(summaryBeforeRestore.reviewReason === "hook" ||
				summaryBeforeRestore.reviewReason === "attention" ||
				summaryBeforeRestore.reviewReason === "error")
				? summaryBeforeRestore.reviewReason
				: "attention";
		const restorePausedPi = request.restoreDetachedSession && request.restorePaused;
		updateSummary(entry, {
			state: restorePausedPi
				? "paused"
				: request.restoreDetachedSession || request.resumeFromTrash
					? "awaiting_review"
					: "running",
			agentId: request.agentId,
			workspacePath: request.cwd,
			pid: session.pid,
			startedAt,
			lastOutputAt: request.restoreDetachedSession ? summaryBeforeRestore.lastOutputAt : null,
			reviewReason: restorePausedPi
				? null
				: request.restoreDetachedSession
					? restoredReviewReason
					: request.resumeFromTrash
						? "attention"
						: null,
			exitCode: null,
			lastHookAt: null,
			latestHookActivity: null,
			// An adapter that could not honor part of the request says so here.
			warningMessage: launch.warningMessage ?? null,
			latestTurnCheckpoint: request.restoreDetachedSession ? summaryBeforeRestore.latestTurnCheckpoint : null,
			previousTurnCheckpoint: request.restoreDetachedSession ? summaryBeforeRestore.previousTurnCheckpoint : null,
			launchAttemptId,
			// A fresh launch is a new conversation, so the session id reported for the
			// previous one stops describing this card until the integration reports the
			// new id; a resume keeps the id it resumed with. Vibe's adapter mints the
			// id itself, while OpenCode's plugin reports it through hooks.
			externalSessionId:
				launch.externalSessionId ??
				(request.resumeFromTrash || request.restoreDetachedSession
					? (summaryBeforeRestore.externalSessionId ?? null)
					: null),
			launchProvenance,
		});
		this.emitSummary(entry.summary);

		return cloneSummary(entry.summary);
	}

	async startShellSession(request: StartShellSessionRequest): Promise<RuntimeTaskSessionSummary> {
		const entry = this.ensureEntry(request.taskId);
		entry.startedInThisRuntime = true;
		entry.launchArgs = request.args ? [...request.args] : [];
		entry.restartRequest = {
			kind: "shell",
			request: cloneStartShellSessionRequest(request),
		};
		if (entry.active && entry.summary.state === "running") {
			return cloneSummary(entry.summary);
		}

		if (entry.active) {
			stopWorkspaceTrustTimers(entry.active);
			entry.active.session.stop();
			entry.active = null;
		}
		entry.terminalStateMirror?.dispose();
		entry.terminalStateMirror = null;

		const cols = Number.isFinite(request.cols) && (request.cols ?? 0) > 0 ? Math.floor(request.cols ?? 0) : 120;
		const rows = Number.isFinite(request.rows) && (request.rows ?? 0) > 0 ? Math.floor(request.rows ?? 0) : 40;
		const terminalStateMirror = new TerminalStateMirror(cols, rows, {
			onInputResponse: (data) => {
				if (!entry.active || this.hasLiveOutputListener(entry)) {
					return;
				}
				entry.active.session.write(data);
			},
		});
		const env = buildTerminalEnvironment(request.env);

		let session: PtySession;
		try {
			session = PtySession.spawn({
				binary: request.binary,
				args: request.args ?? [],
				cwd: request.cwd,
				env,
				cols,
				rows,
				onData: (chunk) => {
					if (!entry.active) {
						return;
					}

					const filteredChunk = filterTerminalProtocolOutput(entry.active.terminalProtocolFilter, chunk, {
						onOsc10ForegroundQuery: () => entry.active?.session.write(OSC_FOREGROUND_QUERY_REPLY),
						onOsc11BackgroundQuery: () => entry.active?.session.write(OSC_BACKGROUND_QUERY_REPLY),
					});
					if (filteredChunk.byteLength === 0) {
						return;
					}
					entry.terminalStateMirror?.applyOutput(filteredChunk);

					if (entry.active.workspaceTrustBuffer !== null) {
						entry.active.workspaceTrustBuffer += filteredChunk.toString("utf8");
						if (entry.active.workspaceTrustBuffer.length > MAX_WORKSPACE_TRUST_BUFFER_CHARS) {
							entry.active.workspaceTrustBuffer = entry.active.workspaceTrustBuffer.slice(
								-MAX_WORKSPACE_TRUST_BUFFER_CHARS,
							);
						}
					}
					updateSummary(entry, { lastOutputAt: now() });

					for (const taskListener of entry.listeners.values()) {
						taskListener.onOutput?.(filteredChunk);
					}
				},
				onExit: (event) => {
					const currentEntry = this.entries.get(request.taskId);
					if (!currentEntry) {
						return;
					}
					const currentActive = currentEntry.active;
					if (!currentActive) {
						return;
					}
					stopWorkspaceTrustTimers(currentActive);

					const summary = updateSummary(currentEntry, {
						state: currentActive.session.wasInterrupted() ? "interrupted" : "idle",
						reviewReason: currentActive.session.wasInterrupted() ? "interrupted" : null,
						exitCode: event.exitCode,
						pid: null,
					});

					for (const taskListener of currentEntry.listeners.values()) {
						taskListener.onState?.(cloneSummary(summary));
						taskListener.onExit?.(event.exitCode);
					}
					currentEntry.active = null;
					this.emitSummary(summary);
				},
			});
		} catch (error) {
			terminalStateMirror.dispose();
			const summary = updateSummary(entry, {
				state: "failed",
				agentId: null,
				workspacePath: request.cwd,
				pid: null,
				startedAt: null,
				lastOutputAt: null,
				reviewReason: "error",
				exitCode: null,
				lastHookAt: null,
				latestHookActivity: null,
				latestTurnCheckpoint: null,
				previousTurnCheckpoint: null,
			});
			this.emitSummary(summary);
			throw new Error(formatShellSpawnFailure(request.binary, error));
		}

		const active: ActiveProcessState = {
			session,
			workspaceTrustBuffer: null,
			cols,
			rows,
			terminalProtocolFilter: createTerminalProtocolFilterState({
				interceptOscColorQueries: true,
			}),
			onSessionCleanup: null,
			deferredStartupInput: null,
			detectOutputTransition: null,
			shouldInspectOutputForTransition: null,
			awaitingCodexPromptAfterEnter: false,
			autoConfirmedWorkspaceTrust: false,
			workspaceTrustConfirmTimer: null,
		};
		entry.active = active;
		entry.terminalStateMirror = terminalStateMirror;

		updateSummary(entry, {
			state: "running",
			agentId: null,
			workspacePath: request.cwd,
			pid: session.pid,
			startedAt: now(),
			lastOutputAt: null,
			reviewReason: null,
			exitCode: null,
			lastHookAt: null,
			latestHookActivity: null,
			warningMessage: null,
			latestTurnCheckpoint: null,
			previousTurnCheckpoint: null,
			// A plain shell is not an agent attempt: nothing may move the card.
			launchAttemptId: null,
			launchProvenance: null,
		});
		this.emitSummary(entry.summary);

		return cloneSummary(entry.summary);
	}

	recoverStaleSession(taskId: string): RuntimeTaskSessionSummary | null {
		const entry = this.entries.get(taskId);
		if (!entry) {
			return null;
		}
		if (entry.active || !isLiveTaskSessionState(entry.summary.state)) {
			return cloneSummary(entry.summary);
		}

		// A Pi record hydrated after a restart still describes the exact persisted
		// conversation, and the task-detail terminal attaches its websocket in the
		// same render that asks the runtime API to reattach it. Resetting that
		// record to `idle` here would erase the only proof the guarded restore has
		// that a Pi conversation existed and strand the card instead, so it is
		// normalized into the same restore-pending shape a graceful shutdown
		// writes: the stale process identity is dropped, while the lane, the last
		// output, and the turn checkpoints survive.
		if (!entry.startedInThisRuntime && isDetachedPiRestoreCandidate(entry.summary)) {
			const restorePending = updateSummary(entry, buildRestorePendingPiPatch());
			for (const listener of entry.listeners.values()) {
				listener.onState?.(cloneSummary(restorePending));
			}
			this.emitSummary(restorePending);
			return cloneSummary(restorePending);
		}
		// Preserve agentId so the server can route to the correct agent type
		// (Cline SDK vs terminal PTY) when a task is restored from trash.
		const summary = updateSummary(entry, {
			state: "idle",
			workspacePath: null,
			pid: null,
			startedAt: null,
			lastOutputAt: null,
			reviewReason: null,
			exitCode: null,
			lastHookAt: null,
			latestHookActivity: null,
			latestTurnCheckpoint: null,
			previousTurnCheckpoint: null,
		});

		for (const listener of entry.listeners.values()) {
			listener.onState?.(cloneSummary(summary));
		}
		this.emitSummary(summary);
		return cloneSummary(summary);
	}

	/**
	 * AA-P2: an initial Pi start that has to wait for a model slot has no
	 * process to describe yet, so this record is the only thing the board card,
	 * the terminal viewer, and Stop can point at while the capacity queue holds
	 * it. `idle` (not `running`) is deliberate: a process-less waiting record
	 * must never look like a Pi conversation the guarded restore may reattach.
	 * The shared capacity-wait marker is what makes the record self-describing;
	 * dispatch counts the card's worker slot from the queue's own pending ids
	 * (see `PiModelCapacityGate.hasPending`), not from this record, so a
	 * stale record left by a restart cannot hold a slot forever. The real launch
	 * summary replaces it as soon as a slot frees.
	 */
	recordModelCapacityWait(input: {
		taskId: string;
		agentId: AgentAdapterLaunchInput["agentId"];
		workspacePath: string;
		/** The capacity queue's position for this start, when the queue knows it. */
		queuePosition?: number | null;
	}): RuntimeTaskSessionSummary {
		const entry = this.ensureEntry(input.taskId);
		const summary = updateSummary(entry, {
			state: "idle",
			agentId: input.agentId,
			workspacePath: input.workspacePath,
			pid: null,
			startedAt: null,
			lastOutputAt: null,
			reviewReason: null,
			exitCode: null,
			lastHookAt: null,
			latestHookActivity: {
				// Only a queued Cline turn can hand its card back to Backlog; a
				// queued Pi start is canceled with Stop instead.
				canReturnToBacklog: false,
				queuePosition: typeof input.queuePosition === "number" ? input.queuePosition : null,
				activityText: MODEL_CAPACITY_WAIT_ACTIVITY_TEXT,
				toolName: null,
				toolInputSummary: null,
				finalMessage: null,
				// Same marker the Cline queue writes, so a card waiting for a
				// model slot says the same thing whichever agent owns it.
				hookEventName: MODEL_CAPACITY_WAIT_HOOK_EVENT_NAME,
				notificationType: null,
				source: "kanban",
			},
			warningMessage: MODEL_CAPACITY_WAIT_MESSAGE,
		});
		this.emitSummary(summary);
		return cloneSummary(summary);
	}

	/**
	 * Ends a capacity wait whose queued launch never produced a process: with an
	 * `error` the waiting record becomes a normal failure, and without one the
	 * wait was canceled (Stop). A live process means the queued launch won, so
	 * its own summary is left alone.
	 */
	settleModelCapacityWait(taskId: string, error: string | null): RuntimeTaskSessionSummary | null {
		const entry = this.entries.get(taskId);
		if (!entry || entry.active) {
			return entry ? cloneSummary(entry.summary) : null;
		}
		const summary = updateSummary(
			entry,
			error !== null
				? { state: "failed", reviewReason: "error", warningMessage: error, latestHookActivity: null }
				: { state: "idle", reviewReason: null, warningMessage: null, latestHookActivity: null },
		);
		this.emitSummary(summary);
		return cloneSummary(summary);
	}

	/**
	 * AA-P3: a Pi *follow-up* turn that has to wait for a model slot is different
	 * from a queued initial start: its session is live, so its own summary stays
	 * valid and only gains the shared capacity-wait marker. State and pid are kept
	 * on purpose - the process is real, and `isDetachedPiRestoreCandidate` must
	 * keep reading the record as a live session rather than a lost process.
	 */
	markTurnCapacityWait(input: {
		taskId: string;
		/** The capacity queue's position for this turn, when the queue knows it. */
		queuePosition?: number | null;
	}): RuntimeTaskSessionSummary {
		const entry = this.ensureEntry(input.taskId);
		const summary = updateSummary(entry, {
			latestHookActivity: {
				// Answering a waiting turn is Stop, not returning the card to Backlog.
				canReturnToBacklog: false,
				queuePosition: typeof input.queuePosition === "number" ? input.queuePosition : null,
				activityText: MODEL_CAPACITY_WAIT_ACTIVITY_TEXT,
				toolName: null,
				toolInputSummary: null,
				finalMessage: null,
				hookEventName: MODEL_CAPACITY_WAIT_HOOK_EVENT_NAME,
				notificationType: null,
				source: "kanban",
			},
			warningMessage: MODEL_CAPACITY_WAIT_MESSAGE,
		});
		this.emitSummary(summary);
		return cloneSummary(summary);
	}

	/**
	 * Removes a turn's capacity-wait annotation once its input is written (or the
	 * wait was canceled/failed). Pi's own turn hooks land in milliseconds and may
	 * already have replaced the marker, so only the parts of the record the wait
	 * owns are cleared: its marker, when still present, and its warning.
	 */
	clearTurnCapacityWait(taskId: string, error: string | null = null): RuntimeTaskSessionSummary | null {
		const entry = this.entries.get(taskId);
		if (!entry) {
			return null;
		}
		const hasMarker = entry.summary.latestHookActivity?.hookEventName === MODEL_CAPACITY_WAIT_HOOK_EVENT_NAME;
		if (!hasMarker && entry.summary.warningMessage !== MODEL_CAPACITY_WAIT_MESSAGE) {
			return cloneSummary(entry.summary);
		}
		const summary = updateSummary(entry, {
			...(hasMarker ? { latestHookActivity: null } : {}),
			warningMessage: error,
		});
		this.emitSummary(summary);
		return cloneSummary(summary);
	}

	writeInput(taskId: string, data: Buffer): RuntimeTaskSessionSummary | null {
		const entry = this.entries.get(taskId);
		if (!entry?.active) {
			return null;
		}
		if (
			entry.summary.agentId === "codex" &&
			entry.summary.state === "awaiting_review" &&
			(entry.summary.reviewReason === "hook" ||
				entry.summary.reviewReason === "attention" ||
				entry.summary.reviewReason === "error") &&
			(data.includes(13) || data.includes(10))
		) {
			entry.active.awaitingCodexPromptAfterEnter = true;
		}
		entry.active.session.write(data);
		return cloneSummary(entry.summary);
	}

	resize(taskId: string, cols: number, rows: number, pixelWidth?: number, pixelHeight?: number): boolean {
		const entry = this.entries.get(taskId);
		if (!entry?.active) {
			return false;
		}
		const safeCols = Math.max(1, Math.floor(cols));
		const safeRows = Math.max(1, Math.floor(rows));
		const safePixelWidth = Number.isFinite(pixelWidth ?? Number.NaN) ? Math.floor(pixelWidth as number) : undefined;
		const safePixelHeight = Number.isFinite(pixelHeight ?? Number.NaN)
			? Math.floor(pixelHeight as number)
			: undefined;
		const normalizedPixelWidth = safePixelWidth !== undefined && safePixelWidth > 0 ? safePixelWidth : undefined;
		const normalizedPixelHeight = safePixelHeight !== undefined && safePixelHeight > 0 ? safePixelHeight : undefined;
		entry.active.session.resize(safeCols, safeRows, normalizedPixelWidth, normalizedPixelHeight);
		entry.terminalStateMirror?.resize(safeCols, safeRows);
		entry.active.cols = safeCols;
		entry.active.rows = safeRows;
		return true;
	}

	pauseOutput(taskId: string): boolean {
		const entry = this.entries.get(taskId);
		if (!entry?.active) {
			return false;
		}
		entry.active.session.pause();
		return true;
	}

	resumeOutput(taskId: string): boolean {
		const entry = this.entries.get(taskId);
		if (!entry?.active) {
			return false;
		}
		entry.active.session.resume();
		return true;
	}

	transitionToReview(taskId: string, reason: HookReviewReason): RuntimeTaskSessionSummary | null {
		const entry = this.entries.get(taskId);
		if (!entry) {
			return null;
		}
		// AA-O1: the reason reaches the reducer, so an approval pause and a failed
		// turn park the card as `attention`/`error` rather than every hook review
		// claiming an ordinary finished turn. Dropping the reason here would make
		// those integrations silent no-ops.
		const before = entry.summary;
		const summary = this.applySessionEvent(entry, { type: "hook.to_review", reason });
		if (summary !== before && entry.active) {
			for (const listener of entry.listeners.values()) {
				listener.onState?.(cloneSummary(summary));
			}
			this.emitSummary(summary);
		}
		return cloneSummary(summary);
	}

	applyHookActivity(taskId: string, activity: Partial<RuntimeTaskHookActivity>): RuntimeTaskSessionSummary | null {
		const entry = this.entries.get(taskId);
		if (!entry) {
			return null;
		}

		const hasActivityUpdate =
			typeof activity.activityText === "string" ||
			typeof activity.toolName === "string" ||
			typeof activity.toolInputSummary === "string" ||
			typeof activity.finalMessage === "string" ||
			typeof activity.hookEventName === "string" ||
			typeof activity.notificationType === "string" ||
			typeof activity.source === "string";
		if (!hasActivityUpdate) {
			return cloneSummary(entry.summary);
		}

		const previous = entry.summary.latestHookActivity;
		const next: RuntimeTaskHookActivity = {
			activityText:
				typeof activity.activityText === "string" ? activity.activityText : (previous?.activityText ?? null),
			toolName: typeof activity.toolName === "string" ? activity.toolName : (previous?.toolName ?? null),
			toolInputSummary:
				typeof activity.toolInputSummary === "string"
					? activity.toolInputSummary
					: (previous?.toolInputSummary ?? null),
			finalMessage:
				typeof activity.finalMessage === "string" ? activity.finalMessage : (previous?.finalMessage ?? null),
			hookEventName:
				typeof activity.hookEventName === "string" ? activity.hookEventName : (previous?.hookEventName ?? null),
			notificationType:
				typeof activity.notificationType === "string"
					? activity.notificationType
					: (previous?.notificationType ?? null),
			source: typeof activity.source === "string" ? activity.source : (previous?.source ?? null),
		};

		const didChange =
			next.activityText !== (previous?.activityText ?? null) ||
			next.toolName !== (previous?.toolName ?? null) ||
			next.toolInputSummary !== (previous?.toolInputSummary ?? null) ||
			next.finalMessage !== (previous?.finalMessage ?? null) ||
			next.hookEventName !== (previous?.hookEventName ?? null) ||
			next.notificationType !== (previous?.notificationType ?? null) ||
			next.source !== (previous?.source ?? null);
		// Pi reports an aborted turn independently of process exit. Keep the live
		// PTY and publish the pause with the settle marker the capacity gate consumes.
		const pausedPiTurn =
			entry.active !== null &&
			entry.summary.agentId === "pi" &&
			(entry.summary.state === "running" ||
				(entry.summary.state === "awaiting_review" && entry.summary.reviewReason === "attention")) &&
			activity.source === "pi" &&
			activity.hookEventName === "agent_settled" &&
			activity.notificationType === "aborted";
		if (!didChange && !pausedPiTurn) {
			return cloneSummary(entry.summary);
		}

		const summary = updateSummary(entry, {
			...(pausedPiTurn ? { state: "paused", reviewReason: null, warningMessage: null } : {}),
			lastHookAt: now(),
			latestHookActivity: next,
		});
		if (entry.active) {
			for (const listener of entry.listeners.values()) {
				listener.onState?.(cloneSummary(summary));
			}
		}
		this.emitSummary(summary);
		return cloneSummary(summary);
	}

	/**
	 * AA-O1a: remember the session id the agent reported for this card, so the
	 * next launch can name that exact conversation instead of whichever session
	 * the CLI touched last. Only a real change is recorded, and the value is
	 * bounded so a misbehaving integration cannot grow the state file. Like the
	 * rest of the session record it lives in the workspace state file and is not
	 * treated as a secret.
	 */
	applyExternalSessionId(taskId: string, sessionId: string): RuntimeTaskSessionSummary | null {
		const entry = this.entries.get(taskId);
		if (!entry) {
			return null;
		}
		const trimmed = sessionId.trim();
		if (!trimmed || trimmed.length > 200 || entry.summary.externalSessionId === trimmed) {
			return cloneSummary(entry.summary);
		}
		const summary = updateSummary(entry, { externalSessionId: trimmed });
		if (entry.active) {
			for (const listener of entry.listeners.values()) {
				listener.onState?.(cloneSummary(summary));
			}
		}
		this.emitSummary(summary);
		return cloneSummary(summary);
	}

	transitionToRunning(taskId: string): RuntimeTaskSessionSummary | null {
		const entry = this.entries.get(taskId);
		if (!entry) {
			return null;
		}
		const before = entry.summary;
		const summary = this.applySessionEvent(entry, { type: "hook.to_in_progress" });
		if (summary !== before && entry.active) {
			for (const listener of entry.listeners.values()) {
				listener.onState?.(cloneSummary(summary));
			}
			this.emitSummary(summary);
		}
		return cloneSummary(summary);
	}

	applyTurnCheckpoint(taskId: string, checkpoint: RuntimeTaskTurnCheckpoint): RuntimeTaskSessionSummary | null {
		const entry = this.entries.get(taskId);
		if (!entry) {
			return null;
		}

		const latestCheckpoint = entry.summary.latestTurnCheckpoint ?? null;
		if (latestCheckpoint?.ref === checkpoint.ref && latestCheckpoint.commit === checkpoint.commit) {
			return cloneSummary(entry.summary);
		}

		const summary = updateSummary(entry, {
			previousTurnCheckpoint: latestCheckpoint,
			latestTurnCheckpoint: checkpoint,
		});
		if (entry.active) {
			for (const listener of entry.listeners.values()) {
				listener.onState?.(cloneSummary(summary));
			}
		}
		this.emitSummary(summary);
		return cloneSummary(summary);
	}

	stopTaskSession(taskId: string): RuntimeTaskSessionSummary | null {
		const entry = this.entries.get(taskId);
		if (!entry?.active) {
			return entry ? cloneSummary(entry.summary) : null;
		}
		entry.suppressAutoRestartOnExit = true;
		const cleanupFn = entry.active.onSessionCleanup;
		entry.active.onSessionCleanup = null;
		stopWorkspaceTrustTimers(entry.active);
		entry.active.session.stop();
		if (cleanupFn) {
			cleanupFn().catch(() => {
				// Best effort: cleanup failure is non-critical.
			});
		}
		return cloneSummary(entry.summary);
	}

	/**
	 * Registers the work that must run when every session on this manager is
	 * bulk-stopped. That stop can only reach processes, so a claim with no process
	 * behind it - a Pi start queued for a model slot, wired in the composition root
	 * - survives it and would spawn later against a manager being torn down, once
	 * the stopped process frees the slot.
	 */
	setOnBulkStop(listener: () => void): void {
		this.bulkStopListener = listener;
	}

	markInterruptedAndStopAll(): RuntimeTaskSessionSummary[] {
		// Drop queued work before stopping anything: ending the session that holds
		// a model slot frees it, and a start queued behind it would otherwise be
		// admitted while this manager is still being shut down or disposed.
		try {
			this.bulkStopListener?.();
		} catch {
			// Best effort: releasing a claim never outranks stopping live work.
		}
		const activeEntries = Array.from(this.entries.values()).filter((entry) => entry.active != null);
		for (const entry of activeEntries) {
			if (!entry.active) {
				continue;
			}
			stopWorkspaceTrustTimers(entry.active);
			entry.active.session.stop({ interrupted: true });
		}
		return activeEntries.map((entry) => cloneSummary(entry.summary));
	}

	private applySessionEvent(entry: SessionEntry, event: SessionTransitionEvent): RuntimeTaskSessionSummary {
		const transition = reduceSessionTransition(entry.summary, event);
		if (!transition.changed) {
			return entry.summary;
		}
		if (transition.clearAttentionBuffer && entry.active) {
			if (entry.active.workspaceTrustBuffer !== null) {
				entry.active.workspaceTrustBuffer = "";
			}
		}
		if (entry.active && transition.changed && transition.patch.state === "awaiting_review") {
			entry.active.awaitingCodexPromptAfterEnter = false;
		}
		return updateSummary(entry, transition.patch);
	}

	private ensureEntry(taskId: string): SessionEntry {
		const existing = this.entries.get(taskId);
		if (existing) {
			return existing;
		}
		const created: SessionEntry = {
			summary: createDefaultSummary(taskId),
			active: null,
			launchArgs: null,
			startedInThisRuntime: false,
			terminalStateMirror: null,
			listenerIdCounter: 1,
			listeners: new Map(),
			restartRequest: null,
			suppressAutoRestartOnExit: false,
			autoRestartTimestamps: [],
			pendingAutoRestart: null,
		};
		this.entries.set(taskId, created);
		return created;
	}

	private shouldAutoRestart(entry: SessionEntry): boolean {
		const wasSuppressed = entry.suppressAutoRestartOnExit;
		entry.suppressAutoRestartOnExit = false;
		if (wasSuppressed) {
			return false;
		}
		// Pi's initial task request contains the original coding prompt. A PTY
		// crash must never automatically replay that prompt (and its external
		// side effects). The guarded exact-session restore handles reconnection.
		if (entry.summary.agentId === "pi" || entry.summary.agentId === "vibe") {
			// Vibe, like Pi, must not replay the initial coding prompt after a PTY
			// crash. Its exact-session trash restore is an explicit operator action.
			return false;
		}
		if (entry.listeners.size === 0 || entry.restartRequest?.kind !== "task") {
			return false;
		}
		const currentTime = now();
		entry.autoRestartTimestamps = entry.autoRestartTimestamps.filter(
			(timestamp) => currentTime - timestamp < AUTO_RESTART_WINDOW_MS,
		);
		if (entry.autoRestartTimestamps.length >= MAX_AUTO_RESTARTS_PER_WINDOW) {
			return false;
		}
		entry.autoRestartTimestamps.push(currentTime);
		return true;
	}

	private scheduleAutoRestart(entry: SessionEntry): void {
		if (entry.pendingAutoRestart) {
			return;
		}
		const restartRequest = entry.restartRequest;
		if (!restartRequest || restartRequest.kind !== "task") {
			return;
		}
		let pendingAutoRestart: Promise<void> | null = null;
		pendingAutoRestart = (async () => {
			try {
				await this.startTaskSession(cloneStartTaskSessionRequest(restartRequest.request));
			} catch (error) {
				const message = error instanceof Error ? error.message : String(error);
				const summary = updateSummary(entry, {
					warningMessage: message,
				});
				const output = Buffer.from(`\r\n[kanban] ${message}\r\n`, "utf8");
				for (const listener of entry.listeners.values()) {
					listener.onOutput?.(output);
					listener.onState?.(cloneSummary(summary));
				}
				this.emitSummary(summary);
			} finally {
				if (entry.pendingAutoRestart === pendingAutoRestart) {
					entry.pendingAutoRestart = null;
				}
			}
		})();
		entry.pendingAutoRestart = pendingAutoRestart;
	}

	private emitSummary(summary: RuntimeTaskSessionSummary): void {
		const snapshot = cloneSummary(summary);
		for (const listener of this.summaryListeners) {
			listener(snapshot);
		}
	}
}
