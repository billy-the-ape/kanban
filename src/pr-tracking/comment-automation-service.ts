// COMMENT-0: the comment-handling observer/coordinator.
//
// One runtime-wide service (not per-workspace): active task cards with
// "auto address comments" enabled subscribe their github.com PRs to the
// service's ~60s poller (jittered, exponential backoff on transient
// failure). Owner selection: exactly one valid enabled task for a PR owns
// its comment handling; multiple candidates block all with a visible
// "choose repair owner" state; a held owner survives restarts until release
// or transfer. When eligible feedback is pending, a 120s quiet deadline
// (capped at 600s from first pending) schedules one debounced follow-up
// through the normal task chat path in Act mode. Failed dispatches stop
// automatic instructions until Resume unless execution provably never began;
// restarts reconcile in-flight dispatches without ever re-running an
// accepted prompt.
//
// Implementation-agent publication attribution: the implementation session's
// own `gh pr comment` / `gh api` / `gh pr review --comment` writes are
// observed from native Cline tool events (implementation sessions only) and
// their exact comment/review identities are persisted in the record's
// `publication` block, then excluded from every fingerprint, pending count,
// deadline, and captured dispatch aggregate. A rolling safety cap allows at
// most five automatic send attempts per PR in 60 minutes; a sixth pauses
// automation until an explicit Resume.

import { randomUUID } from "node:crypto";
import type { ClineTaskSessionService } from "../cline-sdk/cline-task-session-service";
import type { ClineTurnOutcome, ClineTurnPreparation } from "../cline-sdk/cline-turn-preparation";
import { extractCommandStrings } from "../cline-sdk/review-tool-policy";
import type {
	RuntimeAgentId,
	RuntimeBoardCard,
	RuntimeGitHubPrTrackingRecord,
	RuntimePrCommentAutomation,
	RuntimePrCommentDispatchHold,
	RuntimePrCommentOwner,
	RuntimePrFeedbackFingerprint,
	RuntimePrPublicationPending,
	RuntimeTaskChatSendRequest,
	RuntimeTaskChatSendResponse,
	RuntimeTaskPrCommentResumeResponse,
	RuntimeTaskPrTrackingState,
	RuntimeTaskPrTrackingStateResponse,
	RuntimeTaskPullRequest,
	RuntimeTaskSessionSummary,
	RuntimeWorkspaceStateResponse,
} from "../core/api-contract";
import { getPullRequestIdentityKey } from "../core/pull-request-links";
import { resolveWorkspaceSessionSummaries } from "../core/workspace-session-summaries";
import { isTaskWriterActive } from "../server/task-writer-activity";
import type { TerminalSessionManager } from "../terminal/session-manager";
import { refreshCommentWorktree } from "./comment-git-refresh";
import { prepareCommentHandlingInstruction } from "./comment-handling-prompt";
import type { PrFeedbackEvent } from "./feedback-fingerprint";
import { computePrFeedbackFingerprint, findPrFeedbackPendingEvents } from "./feedback-fingerprint";
import type { GitHubPrClient, GitHubPrSnapshot } from "./github-pr-client";
import { listPrTrackingRecords, loadPrTrackingRecord, upsertPrTrackingRecord } from "./pr-comment-record-store";
import { isCommentServableAgent } from "./pr-lifecycle-gate";
import {
	analyzePrPublication,
	detectPublicationOperations,
	isEditOnlyPublicationActivity,
	type PrPublicationObservation,
	type PrPublishedIdentity,
	prPublishedIdentityKey,
	resolvePublicationOutput,
} from "./pr-publication-attribution";

export { buildCommentHandlingInstruction } from "./comment-handling-prompt";

export interface PrCommentAutomationWorkspaceScope {
	workspaceId: string;
	workspacePath: string;
}

export interface PrCommentCandidate {
	workspaceId: string;
	workspacePath: string;
	taskId: string;
}

interface PrSubscriptionState {
	key: string;
	pr: RuntimeTaskPullRequest;
	candidates: Map<string, PrCommentCandidate>;
	nextPollAt: number;
	dispatchRetryAt: number | null;
	consecutiveFailures: number;
	/** Last poll failure, surfaced even before a first successful snapshot. */
	pollError: string | null;
	pollInFlight: boolean;
	settleInFlight: boolean;
	/**
	 * First polling observation of a terminal failure summary for the currently
	 * running dispatch. Anchors the confirmation window: a summary is rewritten
	 * for many reasons (warning message, hook activity), so its `updatedAt` must
	 * never move the deadline that publishes the sticky failure.
	 */
	terminalFailureObservation: { dispatchId: string; observedAt: number } | null;
}

/**
 * What a dispatch attempt did: sent the instruction, found nothing left to
 * address, or was held (pause, unresolved capture, failed send, ...) with a
 * user-visible reason.
 */
type DispatchOutcome = { status: "sent" } | { status: "nothing-pending" } | { status: "held"; reason: string };

const POLL_INTERVAL_MS = 60_000;
const POLL_JITTER_MS = 5_000;
const TICK_INTERVAL_MS = 10_000;
const DEBOUNCE_MS = 120_000;
const MAX_PENDING_MS = 600_000;
const DISPATCH_RETRY_MS = 30_000;
/**
 * A live session summary can briefly report a failure while its terminal
 * outcome and final hook are still being reconciled. The task-service
 * onSettled callback remains authoritative and reports actual failures
 * immediately; only the polling fallback waits for this grace period. The
 * window is anchored on the first observation of the terminal state (see
 * `PrSubscriptionState.terminalFailureObservation`), never on the summary's
 * `updatedAt`, so a summary that keeps being rewritten cannot postpone it.
 */
const TERMINAL_FAILURE_CONFIRM_MS = 30_000;
/**
 * Terminal turns settle through their live hook observer. A lost observer
 * cannot infer completion from persisted terminal output.
 */
function isTerminalRepairRef(ref: string | null | undefined): boolean {
	return ref?.startsWith("pi:") === true || ref?.startsWith("opencode:") === true || ref?.startsWith("vibe:") === true;
}
/** How long dispose() waits for already-running work before giving up on it. */
const DISPOSE_GRACE_MS = 3_000;
const BACKOFF_SCHEDULE_MS = [60_000, 120_000, 240_000, 480_000, 900_000];
/** Bounded automatic-turn backstop: at most N sends per PR per window. */
const MAX_AUTO_SEND_PER_WINDOW = 5;
const AUTO_SEND_WINDOW_MS = 60 * 60 * 1000;
const RATE_LIMIT_PAUSED_REASON = `Automatic comment handling is paused after ${MAX_AUTO_SEND_PER_WINDOW} attempts in the last hour. Resume to continue.`;
/**
 * A start-phase capture whose tool result never arrived (turn cancelled,
 * host interrupted, ...) is stale after this long: it becomes an explicit
 * uncertainty so the visible blocker/Resume flow surfaces instead of a
 * silent settle block that only a restart would resolve.
 */
const CAPTURE_PENDING_STALE_MS = 10 * 60 * 1000;
const STALE_PENDING_CAPTURE_REASON =
	"A publication command started but its result never arrived; the published identity could not be confirmed.";
/** Columns whose tasks count as active comment-handling subscriptions. */
const ACTIVE_COLUMN_IDS = new Set(["backlog", "in_progress", "review"]);

/**
 * Whether a polled session summary reports a turn that ended in failure
 * (finished as failed/interrupted, or parked by an error) rather than one
 * still running or waiting for input. Both the stale-observation reset and the
 * sticky-failure decision read this, so the two cannot drift apart.
 */
function isTerminalFailureSummary(session: RuntimeTaskSessionSummary): boolean {
	return session.state === "failed" || session.state === "interrupted" || session.reviewReason === "error";
}

function backoffMs(consecutiveFailures: number): number {
	return BACKOFF_SCHEDULE_MS[Math.min(Math.max(consecutiveFailures, 1) - 1, BACKOFF_SCHEDULE_MS.length - 1)];
}

export interface PrCommentAutomationServiceDependencies {
	listManagedWorkspaces: () => Array<PrCommentAutomationWorkspaceScope>;
	loadWorkspaceState: (workspacePath: string) => Promise<RuntimeWorkspaceStateResponse>;
	getClineTaskSessionService: (scope: PrCommentAutomationWorkspaceScope) => Promise<ClineTaskSessionService>;
	getTerminalManager: (scope: PrCommentAutomationWorkspaceScope) => Promise<TerminalSessionManager>;
	/**
	 * Resolves a workspaceId to its path from the durable workspace index —
	 * including workspaces that are not (yet) in `listManagedWorkspaces`.
	 * Restart reconciliation uses this so a queued dispatch for a not-yet
	 * loaded workspace is never wrongly failed at startup. Optional for test
	 * harnesses; when absent, only managed workspaces are reconciled.
	 */
	resolveWorkspacePathById?: (workspaceId: string) => Promise<string | null>;
	/** Reusable backend chat send — the same path the browser's sendTaskChatMessage uses. */
	sendTaskChatMessage: (
		scope: PrCommentAutomationWorkspaceScope,
		body: RuntimeTaskChatSendRequest,
		preparePrompt?: ClineTurnPreparation,
	) => Promise<RuntimeTaskChatSendResponse>;
	/** Pi accepts prepared repair turns through its task-scoped PTY. */
	sendPreparedPiTaskMessage?: (
		scope: PrCommentAutomationWorkspaceScope,
		taskId: string,
		preparePrompt: ClineTurnPreparation,
	) => Promise<RuntimeTaskChatSendResponse>;
	sendPreparedOpenCodeTaskMessage?: PrCommentAutomationServiceDependencies["sendPreparedPiTaskMessage"];
	/** Vibe accepts prepared repair turns through its task-scoped PTY. */
	sendPreparedVibeTaskMessage?: PrCommentAutomationServiceDependencies["sendPreparedPiTaskMessage"];
	/**
	 * Effective agent for a card — a live session's agent when one exists,
	 * else the workspace's selected agent (same precedence as task start).
	 * Optional for test harnesses; when absent, only an explicit per-card
	 * `agentId: "cline"` counts as supported.
	 */
	getEffectiveTaskAgentId?: (
		scope: PrCommentAutomationWorkspaceScope,
		taskId: string,
	) => Promise<RuntimeAgentId | null>;
	/**
	 * AUTOREV-03: shared activated-episode iteration budget gate. Called
	 * immediately before an automatic comment-repair launch intent is
	 * persisted; within an activated auto-review episode the repair consumes
	 * the shared budget, and at the cap automatic repair stops for the
	 * episode. Legacy comment-only episodes are unchanged, and
	 * operator-initiated conflict repair never calls this gate.
	 */
	autoReviewIterationGate?: {
		checkAndConsume: (
			canonicalPrKey: string,
			task: { workspaceId: string; taskId: string },
		) => Promise<{ allowed: boolean }>;
	};
	getGitHubAccessScopeId: () => Promise<string>;
	ghClient: GitHubPrClient;
	refreshGit?: typeof refreshCommentWorktree;
	now?: () => number;
	warn?: (message: string) => void;
}

/**
 * The original input/output/error of one transcript `tool_call_end` message.
 * The message content is the `Tool:`/`Input:`/`Output:`/`Error:`/`Duration:`
 * text produced by the session-state tool-call formatter (see
 * `buildToolCallContent` in cline-session-state.ts); a message without that
 * wrapper (plain content) does not parse and yields null.
 */
function parseTranscriptToolCall(content: string): {
	input: unknown;
	output: string | null;
	error: string | null;
} | null {
	const lines = content.split("\n");
	if (!lines[0]?.startsWith("Tool: ")) {
		return null;
	}
	const sections = new Map<string, string[]>();
	let current: string | null = null;
	for (const line of lines.slice(1)) {
		if (line === "Input:" || line === "Output:" || line === "Error:") {
			current = line.slice(0, -1);
			sections.set(current, []);
			continue;
		}
		if (/^Duration: \d+ms$/.test(line)) {
			current = null;
			continue;
		}
		if (current !== null) {
			sections.get(current)?.push(line);
		}
	}
	const read = (name: string): string | null => {
		const section = sections.get(name);
		if (section === undefined) {
			return null;
		}
		const text = section.join("\n");
		return text.length > 0 ? text : null;
	};
	const inputRaw = read("Input");
	let input: unknown = null;
	if (inputRaw !== null) {
		try {
			input = JSON.parse(inputRaw);
		} catch {
			// Unparseable input: the fallback plain-text scan still applies.
			input = null;
		}
	}
	return { input, output: read("Output"), error: read("Error") };
}

/**
 * Recover a recognized write from the complete PR snapshot. Time only bounds
 * the search for the publication; feedback selection still uses event versions.
 */
function recoverPublicationIdentities(
	record: RuntimeGitHubPrTrackingRecord,
	events: readonly PrFeedbackEvent[],
	nowMs: number,
): RuntimeGitHubPrTrackingRecord {
	const { commentAutomation, accessScopeId } = record;
	const { pending, published } = commentAutomation.publication;
	const claimed = new Set(published.map(prPublishedIdentityKey));
	const eligible = new Map<string, PrPublishedIdentity>();
	const matchCounts = new Map<string, number>();
	for (const capture of pending) {
		const { evidence, startedAt } = capture;
		if (!evidence || !capture.target) continue;
		const earliest = Math.floor(startedAt / 1000) * 1000;
		const prefix = `${capture.kind}-`;
		const candidates = events.filter(
			(event) =>
				event.kind === capture.kind &&
				event.author?.toLowerCase() === accessScopeId.toLowerCase() &&
				event.bodyDigest === evidence.bodyDigest &&
				(event.replyToId ?? null) === evidence.replyToId &&
				event.createdAt !== undefined &&
				event.createdAt >= earliest &&
				event.createdAt <= startedAt + CAPTURE_PENDING_STALE_MS &&
				event.providerId.startsWith(prefix) &&
				/^\d+$/.test(event.providerId.slice(prefix.length)),
		);
		for (const candidate of candidates) {
			// A live or ambiguous capture can still conflict with another one.
			matchCounts.set(candidate.providerId, (matchCounts.get(candidate.providerId) ?? 0) + 1);
		}
		const candidate = candidates[0];
		if (candidates.length !== 1 || claimed.has(candidate.providerId)) continue;
		// Give an in-flight tool time to return an exact identity first.
		if (!capture.uncertain && nowMs < startedAt + CAPTURE_PENDING_STALE_MS) continue;
		const id = Number(candidate.providerId.slice(prefix.length));
		if (Number.isSafeInteger(id) && id > 0) eligible.set(capture.captureId, { kind: capture.kind, id });
	}
	const recovered = new Map(
		[...eligible].filter(([, identity]) => matchCounts.get(prPublishedIdentityKey(identity)) === 1),
	);
	if (recovered.size === 0) return record;
	return {
		...record,
		commentAutomation: {
			...commentAutomation,
			publication: {
				pending: pending.filter((entry) => !recovered.has(entry.captureId)),
				published: [...published, ...recovered.values()],
			},
		},
	};
}

/**
 * Drops feedback events whose exact identities the implementation session
 * published (attribution metadata from the record's `publication` block).
 * Inline comments submitted inside a published review carry that review's id
 * but no captured identity of their own, so they are excluded via the review
 * id as well. Applied before every fingerprint, pending, deadline, and
 * captured aggregate computation — polling, dispatch validation, Resume, and
 * restart recovery all go through it.
 */
function excludePublishedEvents(
	events: PrFeedbackEvent[],
	published: Array<{ kind: "conversation" | "inline" | "review"; id: number }>,
): PrFeedbackEvent[] {
	if (published.length === 0) {
		return events;
	}
	const excluded = new Set(published.map(prPublishedIdentityKey));
	const publishedReviewIds = new Set(
		published.filter((identity) => identity.kind === "review").map((identity) => identity.id),
	);
	return events.filter(
		(event) =>
			!excluded.has(event.providerId) &&
			!(
				event.pullRequestReviewId !== undefined &&
				event.pullRequestReviewId !== null &&
				publishedReviewIds.has(event.pullRequestReviewId)
			),
	);
}

/** Keeps only distinct attempts inside the rolling safety window. */
function pruneAutoSendAttempts(
	attempts: Array<{ dispatchId: string; attemptedAt: number }>,
	nowMs: number,
): Array<{ dispatchId: string; attemptedAt: number }> {
	const seen = new Set<string>();
	const kept: Array<{ dispatchId: string; attemptedAt: number }> = [];
	for (const attempt of attempts) {
		if (attempt.attemptedAt < nowMs - AUTO_SEND_WINDOW_MS || seen.has(attempt.dispatchId)) {
			continue;
		}
		seen.add(attempt.dispatchId);
		kept.push(attempt);
	}
	return kept;
}

/**
 * Applies one successful GitHub poll outcome to a PR tracking record.
 * Owner selection, terminal observation, debounce scheduling, and pending
 * bookkeeping all happen here; the returned record is either unchanged (skip
 * the write) or advanced by exactly one revision.
 */
export function applyPrPollOutcome(
	record: RuntimeGitHubPrTrackingRecord,
	input: {
		candidates: PrCommentCandidate[];
		snapshot: GitHubPrSnapshot;
		nowMs: number;
	},
): RuntimeGitHubPrTrackingRecord {
	const automation = record.commentAutomation;
	const terminal = input.snapshot.prState !== "open";
	const candidateKey = (candidate: PrCommentCandidate) => `${candidate.workspaceId}/${candidate.taskId}`;
	const candidateMap = new Map(input.candidates.map((candidate) => [candidateKey(candidate), candidate]));

	// Bindings: upsert candidates, drop tasks that are no longer enabled.
	const nextBindings = [...record.taskBindings];
	for (const candidate of input.candidates) {
		const existing = nextBindings.find(
			(binding) => binding.workspaceId === candidate.workspaceId && binding.taskId === candidate.taskId,
		);
		if (!existing) {
			nextBindings.push({ workspaceId: candidate.workspaceId, taskId: candidate.taskId, terminal });
		} else if (existing.terminal !== terminal) {
			nextBindings[nextBindings.indexOf(existing)] = { ...existing, terminal };
		}
	}
	const keptBindings = nextBindings.filter((binding) => candidateMap.has(`${binding.workspaceId}/${binding.taskId}`));

	// Owner: held until released; assigned atomically for exactly one valid
	// candidate; blocked (null) when several candidates remain.
	let owner = automation.repairOwner;
	if (owner && !candidateMap.has(`${owner.workspaceId}/${owner.taskId}`)) {
		owner = null;
	}
	if (!owner) {
		const active = input.candidates.filter((_candidate) => !terminal);
		if (active.length === 1) {
			owner = {
				workspaceId: active[0].workspaceId,
				taskId: active[0].taskId,
				revision: (automation.repairOwner?.revision ?? 0) + 1,
			};
		}
	}

	const nextAutomation: RuntimePrCommentAutomation = { ...automation, repairOwner: owner };
	// A sent dispatch belongs to the owner it was sent to. When ownership
	// moves to another task, its turn can no longer be settled from the new
	// owner's session: fail it visibly (Resume) instead of waiting forever.
	const previousOwner = automation.repairOwner;
	const ownerChanged =
		previousOwner !== null &&
		(owner === null || owner.workspaceId !== previousOwner.workspaceId || owner.taskId !== previousOwner.taskId);
	const sentDispatch = automation.dispatch;
	if (
		ownerChanged &&
		sentDispatch !== null &&
		(sentDispatch.status === "running" ||
			sentDispatch.status === "waiting" ||
			(sentDispatch.status === "queued" && sentDispatch.attemptedAt !== null))
	) {
		if (sentDispatch.previousFeedbackFingerprint !== undefined)
			nextAutomation.lastDispatchedFeedbackFingerprint = sentDispatch.previousFeedbackFingerprint;
		nextAutomation.dispatch = {
			...sentDispatch,
			status: "failed",
			error: `The repair owner changed while comments were being addressed; resume manually.`,
		};
	}
	if (terminal || owner === null) {
		// Terminal PR observation or blocked owner: cancel the queued intent
		// and pending scheduling. The dispatched watermark and in-flight or
		// failed dispatch survive on purpose.
		nextAutomation.pendingFeedbackFingerprint = null;
		nextAutomation.pendingCount = null;
		nextAutomation.debounceDeadline = null;
		nextAutomation.firstPendingAt = null;
		nextAutomation.dispatchHold = null;
		if (
			nextAutomation.dispatch !== null &&
			nextAutomation.dispatch.status === "queued" &&
			nextAutomation.dispatch.attemptedAt === null
		) {
			nextAutomation.dispatch = null;
		}
	} else {
		const events = excludePublishedEvents(input.snapshot.events, automation.publication.published);
		const pending = findPrFeedbackPendingEvents(events, automation.lastDispatchedFeedbackFingerprint);
		const dispatch = automation.dispatch;
		const inFlight =
			dispatch !== null &&
			(dispatch.status === "queued" || dispatch.status === "waiting" || dispatch.status === "running");
		const failed = dispatch !== null && dispatch.status === "failed";
		if (pending.length === 0) {
			nextAutomation.pendingFeedbackFingerprint = null;
			nextAutomation.pendingCount = null;
			nextAutomation.debounceDeadline = null;
			nextAutomation.firstPendingAt = null;
			nextAutomation.dispatchHold = null;
			if (dispatch !== null && dispatch.status === "queued") {
				// Nothing left to dispatch: cancel the queued intent.
				nextAutomation.dispatch = dispatch.attemptedAt === null ? null : dispatch;
			}
		} else if (!inFlight && !failed) {
			const fingerprint = computePrFeedbackFingerprint(pending);
			if (fingerprint === null) {
				nextAutomation.pendingFeedbackFingerprint = null;
				nextAutomation.pendingCount = 0;
				nextAutomation.debounceDeadline = null;
				nextAutomation.firstPendingAt = null;
				nextAutomation.dispatchHold = null;
			} else {
				const firstPendingAt = automation.firstPendingAt ?? input.nowMs;
				nextAutomation.pendingFeedbackFingerprint = fingerprint;
				nextAutomation.pendingCount = pending.length;
				nextAutomation.firstPendingAt = firstPendingAt;
				// 120s after the last feedback change, capped at 600s from
				// first pending.
				nextAutomation.debounceDeadline = Math.min(
					fingerprint.watermark + DEBOUNCE_MS,
					firstPendingAt + MAX_PENDING_MS,
				);
				// Persist the queued intent up front so settle, restart
				// reconciliation, and cancellation have a durable target.
				if (dispatch === null || dispatch.status === "completed") {
					nextAutomation.dispatch = {
						dispatchId: randomUUID(),
						attemptedAt: null,
						fingerprint,
						ownerRevision: owner?.revision ?? 0,
						status: "queued",
						turnRef: null,
						error: null,
					};
				}
			}
		} else if (inFlight) {
			// A batch is queued/running: new feedback waits for the next batch;
			// the accepted instruction is never mutated.
			const fingerprint = computePrFeedbackFingerprint(pending);
			if (fingerprint !== null) {
				nextAutomation.pendingFeedbackFingerprint = fingerprint;
				nextAutomation.pendingCount = pending.length;
				nextAutomation.firstPendingAt = automation.firstPendingAt ?? input.nowMs;
				const baseDeadline = automation.debounceDeadline ?? automation.firstPendingAt ?? input.nowMs;
				nextAutomation.debounceDeadline = Math.min(
					Math.max(fingerprint.watermark + DEBOUNCE_MS, baseDeadline),
					nextAutomation.firstPendingAt + MAX_PENDING_MS,
				);
			}
		} else {
			// Failed dispatch: sticky until the explicit Resume. Track the
			// pending aggregate for visibility but never schedule a deadline.
			const fingerprint = computePrFeedbackFingerprint(pending);
			nextAutomation.pendingFeedbackFingerprint = fingerprint;
			nextAutomation.pendingCount = pending.length;
			nextAutomation.debounceDeadline = null;
			nextAutomation.firstPendingAt = null;
			nextAutomation.dispatchHold = null;
		}
	}

	const unchanged =
		JSON.stringify(nextAutomation) === JSON.stringify(automation) &&
		JSON.stringify(keptBindings) === JSON.stringify(record.taskBindings);
	if (unchanged) {
		return record;
	}
	return {
		...record,
		revision: record.revision + 1,
		taskBindings: keptBindings,
		commentAutomation: nextAutomation,
	};
}

export class PrCommentAutomationService {
	private readonly subscriptions = new Map<string, PrSubscriptionState>();
	/**
	 * In-memory capture-pause fallback: PR keys whose attribution update
	 * could not be persisted (store failure or an unresolvable GitHub access
	 * scope). Settle waits on these until a later publication capture for
	 * the same PR is persisted or the user resumes with acknowledgment.
	 * Being in memory, the pause does not survive a process restart.
	 */
	private readonly captureBlocked = new Set<string>();
	/** PR keys with a send in progress (between the `attemptedAt` write and the outcome write). */
	private readonly sendsInFlight = new Set<string>();
	/** Exact turns accepted by this runtime; task-wide summaries cannot settle them. */
	private readonly liveDispatches = new Map<string, string>();
	private timer: NodeJS.Timeout | null = null;
	private started = false;
	private disposed = false;
	/** Fire-and-forget work that dispose() lets finish before the process exits. */
	private readonly inFlight = new Set<Promise<unknown>>();

	constructor(private readonly deps: PrCommentAutomationServiceDependencies) {}

	private nowMs(): number {
		return this.deps.now ? this.deps.now() : Date.now();
	}

	private warn(message: string): void {
		this.deps.warn ? this.deps.warn(message) : process.stderr.write(`[pr-comment-automation] ${message}\n`);
	}

	/** A hold never consumes feedback or requires Resume; normal ticks recheck it. */
	private async holdDispatch(
		sub: PrSubscriptionState,
		kind: RuntimePrCommentDispatchHold["kind"],
		message: string,
	): Promise<void> {
		const nowMs = this.nowMs();
		sub.dispatchRetryAt = nowMs + DISPATCH_RETRY_MS;
		const loaded = await loadPrTrackingRecord(sub.key);
		if (loaded.status !== "ok") return;
		await upsertPrTrackingRecord(sub.key, { accessScopeId: loaded.record.accessScopeId, pr: sub.pr }, (record) => {
			const automation = record.commentAutomation;
			const dispatch = automation.dispatch;
			if (
				automation.debounceDeadline === null ||
				(dispatch && (dispatch.status !== "queued" || dispatch.attemptedAt !== null))
			)
				return record;
			const previous = automation.dispatchHold;
			const hold = {
				kind,
				message,
				since: previous?.kind === kind && previous.message === message ? previous.since : nowMs,
				lastCheckedAt: nowMs,
				retryAt: sub.dispatchRetryAt,
			};
			if (JSON.stringify(previous) === JSON.stringify(hold)) return record;
			return { ...record, revision: record.revision + 1, commentAutomation: { ...automation, dispatchHold: hold } };
		});
	}

	/** Reconciles durable state from a restart, then starts the poll tick. */
	async start(): Promise<void> {
		if (this.started || this.disposed) {
			return;
		}
		this.started = true;
		this.timer = setInterval(() => {
			void this.runTick().catch((error: unknown) => {
				this.warn(`tick failed: ${error instanceof Error ? error.message : String(error)}`);
			});
		}, TICK_INTERVAL_MS);
		this.timer.unref?.();
		await this.track(this.reconcileOnStartup());
	}

	private async reconcileOnStartup(): Promise<void> {
		try {
			await this.reconcileRestartedDispatches();
			await this.reconcilePublicationCaptures();
			for (const scope of this.deps.listManagedWorkspaces()) {
				await this.refreshWorkspace(scope);
			}
		} catch (error) {
			this.warn(`startup reconciliation failed: ${error instanceof Error ? error.message : String(error)}`);
		}
	}

	/**
	 * Stops scheduling and waits (bounded) for work that is already running;
	 * work requested afterwards is dropped. Refreshes, ticks, and the startup
	 * reconcile are fire-and-forget and each reads workspace state, which takes
	 * the workspace-index lock. A process that exits while one holds it leaves
	 * the lockfile behind, and the next start then fails with "Lock file is
	 * already being held".
	 */
	async dispose(): Promise<void> {
		this.disposed = true;
		this.started = false;
		if (this.timer) {
			clearInterval(this.timer);
			this.timer = null;
		}
		await this.waitForInFlight();
	}

	private track<T>(operation: Promise<T>): Promise<T> {
		this.inFlight.add(operation);
		const forget = () => {
			this.inFlight.delete(operation);
		};
		void operation.then(forget, forget);
		return operation;
	}

	private async waitForInFlight(): Promise<void> {
		if (this.inFlight.size === 0) {
			return;
		}
		let graceTimer: NodeJS.Timeout | undefined;
		const graceElapsed = new Promise<void>((resolve) => {
			graceTimer = setTimeout(resolve, DISPOSE_GRACE_MS);
		});
		try {
			await Promise.race([this.settleInFlight(), graceElapsed]);
		} finally {
			clearTimeout(graceTimer);
		}
	}

	private async settleInFlight(): Promise<void> {
		while (this.inFlight.size > 0) {
			await Promise.allSettled([...this.inFlight]);
		}
	}

	/**
	 * Rescans one workspace's board and updates PR subscriptions. Called on
	 * startup and after every board save. Disabling, unlinking, or moving a
	 * card to a terminal column cancels its queued intent. A no-op once the
	 * service is disposed.
	 */
	async refreshWorkspace(scope: PrCommentAutomationWorkspaceScope): Promise<void> {
		if (this.disposed) {
			return;
		}
		await this.track(this.syncWorkspaceSubscriptions(scope));
	}

	/**
	 * Only agents with a verified, prepared-turn sender are supported.
	 * Other terminal harnesses remain blocked to avoid losing dispatch receipts.
	 */
	private async isSupportedAgentTask(
		scope: PrCommentAutomationWorkspaceScope,
		card: RuntimeBoardCard,
	): Promise<boolean> {
		let effectiveAgentId: RuntimeAgentId | null = null;
		if (this.deps.getEffectiveTaskAgentId) {
			try {
				effectiveAgentId = await this.deps.getEffectiveTaskAgentId(scope, card.id);
			} catch {
				effectiveAgentId = null;
			}
		}
		if (effectiveAgentId === null && isCommentServableAgent(card.agentId)) {
			// Resolver unavailable: only an explicit servable per-card agent counts.
			effectiveAgentId = card.agentId;
		}
		return (
			effectiveAgentId === "cline" ||
			(effectiveAgentId === "pi" && this.deps.sendPreparedPiTaskMessage !== undefined) ||
			(effectiveAgentId === "opencode" && this.deps.sendPreparedOpenCodeTaskMessage !== undefined) ||
			(effectiveAgentId === "vibe" && this.deps.sendPreparedVibeTaskMessage !== undefined)
		);
	}

	/**
	 * Live session summary for a task: persisted state reconciled against
	 * the terminal manager and the in-memory Cline summaries (the same
	 * resolution buildWorkspaceStateSnapshot uses). The raw persisted
	 * sessions file is only written on browser saves/shutdown and must
	 * never settle dispatch turns on its own.
	 */
	private async resolveLiveSessionSummary(
		candidate: PrCommentCandidate,
		taskId: string,
	): Promise<RuntimeTaskSessionSummary | null> {
		const state = await this.deps.loadWorkspaceState(candidate.workspacePath).catch(() => null);
		if (!state) {
			return null;
		}
		let terminal: TerminalSessionManager | null = null;
		let cline: ClineTaskSessionService | null = null;
		try {
			terminal = await this.deps.getTerminalManager(candidate);
			cline = await this.deps.getClineTaskSessionService(candidate);
		} catch {
			terminal = null;
			cline = null;
		}
		if (!terminal || !cline) {
			return state.sessions[taskId] ?? null;
		}
		return resolveWorkspaceSessionSummaries(state.sessions, terminal, cline.listSummaries())[taskId] ?? null;
	}

	private async syncWorkspaceSubscriptions(scope: PrCommentAutomationWorkspaceScope): Promise<void> {
		let state: RuntimeWorkspaceStateResponse;
		try {
			state = await this.deps.loadWorkspaceState(scope.workspacePath);
		} catch {
			return;
		}
		const emptiedSubscriptions: PrSubscriptionState[] = [];
		const activeCandidateIds = new Map<string, PrCommentCandidate>();
		for (const column of state.board.columns) {
			if (!ACTIVE_COLUMN_IDS.has(column.id)) {
				continue;
			}
			for (const card of column.cards) {
				if (card.autoAddressComments !== true) {
					continue;
				}
				// Same eligibility as the detail surface and Resume: exactly
				// one linked github.com PR and the native Cline agent.
				const prs = (card.pullRequests ?? []).filter(
					(pullRequest) => pullRequest.provider === "github" && pullRequest.host === "github.com",
				);
				const pullRequest = prs.length === 1 ? (prs[0] ?? null) : null;
				if (pullRequest === null || !(await this.isSupportedAgentTask(scope, card))) {
					continue;
				}
				const key = getPullRequestIdentityKey(pullRequest);
				const candidateId = `${scope.workspaceId}/${card.id}`;
				const candidate: PrCommentCandidate = {
					workspaceId: scope.workspaceId,
					workspacePath: scope.workspacePath,
					taskId: card.id,
				};
				activeCandidateIds.set(`${key}/${candidateId}`, candidate);
				const existing = this.subscriptions.get(key);
				const sub =
					existing ??
					({
						key,
						pr: pullRequest,
						candidates: new Map<string, PrCommentCandidate>(),
						nextPollAt: 0,
						dispatchRetryAt: null,
						consecutiveFailures: 0,
						pollError: null,
						pollInFlight: false,
						settleInFlight: false,
						terminalFailureObservation: null,
					} satisfies PrSubscriptionState);
				if (!existing) {
					this.subscriptions.set(key, sub);
				}
				if (!sub.candidates.has(candidateId)) {
					// New candidate: poll immediately.
					sub.nextPollAt = 0;
				}
				sub.candidates.set(candidateId, candidate);
			}
		}
		for (const [key, sub] of [...this.subscriptions]) {
			for (const [candidateId, candidate] of [...sub.candidates]) {
				if (candidate.workspaceId !== scope.workspaceId) {
					continue;
				}
				if (!activeCandidateIds.has(`${key}/${candidateId}`)) {
					sub.candidates.delete(candidateId);
				}
			}
			if (sub.candidates.size === 0) {
				this.subscriptions.delete(key);
				emptiedSubscriptions.push(sub);
			}
		}
		// Only a PR with no remaining candidate loses its scheduling; while
		// any candidate remains, the next applyPrPollOutcome re-derives the
		// bindings and owner.
		for (const sub of emptiedSubscriptions) {
			try {
				await this.cancelPendingRecord(sub);
			} catch (error) {
				this.warn(`cancel pending failed: ${error instanceof Error ? error.message : String(error)}`);
			}
		}
	}
	/**
	 * One poll/settle cycle. Polls are awaited before settles so the settle
	 * always sees the freshest record; the per-subscription in-flight flags
	 * keep overlapping ticks from double-polling or double-sending. A no-op
	 * once the service is disposed.
	 */
	async runTick(): Promise<void> {
		if (this.disposed) {
			return;
		}
		await this.track(this.pollAndSettle());
	}

	/**
	 * Read-only view of the in-memory scheduling for one PR key so a caller can
	 * tell an armed retry or an open terminal-failure confirmation window from a
	 * dispatch that is actually stuck. Never exposes durable record state;
	 * returns null when the PR has no live subscription.
	 */
	peekDispatchScheduling(
		key: string,
	): { dispatchRetryAt: number | null; terminalFailureObservedAt: number | null } | null {
		const sub = this.subscriptions.get(key);
		if (!sub) {
			return null;
		}
		return {
			dispatchRetryAt: sub.dispatchRetryAt,
			terminalFailureObservedAt: sub.terminalFailureObservation?.observedAt ?? null,
		};
	}

	private async pollAndSettle(): Promise<void> {
		const nowMs = this.nowMs();
		const polls: Promise<void>[] = [];
		for (const sub of [...this.subscriptions.values()]) {
			if (sub.pollInFlight || nowMs < sub.nextPollAt) {
				continue;
			}
			sub.pollInFlight = true;
			polls.push(
				this.pollSubscription(sub)
					.catch((error: unknown) => {
						this.warn(`poll failed: ${error instanceof Error ? error.message : String(error)}`);
					})
					.finally(() => {
						sub.pollInFlight = false;
					}),
			);
		}
		await Promise.all(polls);
		if (this.disposed) {
			// Shutting down: leave durable state untouched; settle resumes on the next start.
			return;
		}
		const settles: Promise<void>[] = [];
		for (const sub of [...this.subscriptions.values()]) {
			if (sub.settleInFlight) {
				continue;
			}
			sub.settleInFlight = true;
			settles.push(
				this.settleDispatch(sub)
					.catch(async (error: unknown) => {
						this.warn(`settle failed: ${error instanceof Error ? error.message : String(error)}`);
						await this.holdDispatch(
							sub,
							"internal_error",
							`Dispatch check failed: ${error instanceof Error ? error.message : String(error)}`,
						).catch((holdError: unknown) => this.warn(`could not persist dispatch hold: ${String(holdError)}`));
					})
					.finally(() => {
						sub.settleInFlight = false;
					}),
			);
		}
		await Promise.all(settles);
	}

	private async pollSubscription(sub: PrSubscriptionState): Promise<void> {
		const nowMs = this.nowMs();
		if (sub.candidates.size === 0) {
			this.subscriptions.delete(sub.key);
			return;
		}
		const backOff = (reason: string): void => {
			const message = `Cannot refresh PR feedback: ${reason.slice(0, 1000)}. Retrying automatically.`;
			if (sub.pollError !== message) {
				this.warn(`${sub.key}: ${message}`);
			}
			sub.pollError = message;
			sub.consecutiveFailures += 1;
			sub.nextPollAt = nowMs + backoffMs(sub.consecutiveFailures);
		};
		let accessScopeId: string;
		try {
			accessScopeId = await this.deps.getGitHubAccessScopeId();
		} catch (error) {
			// Visible auth blocker: back off, never hot-loop or auto-login.
			backOff(error instanceof Error ? error.message : String(error));
			return;
		}
		const scope = this.firstCandidateScope(sub);
		try {
			const snapshot = await this.deps.ghClient.fetchSnapshot(
				{ host: sub.pr.host, repository: sub.pr.repository, number: sub.pr.number },
				scope.workspacePath,
				accessScopeId,
			);
			if (!snapshot.complete) {
				// Partial failures cannot dispatch: back off and retry later.
				backOff(snapshot.error ?? snapshot.authError ?? "GitHub returned an incomplete snapshot");
				return;
			}
			const candidates = [...sub.candidates.values()];
			await upsertPrTrackingRecord(sub.key, { accessScopeId, pr: sub.pr }, (record) => {
				const recovered =
					record.accessScopeId === accessScopeId
						? recoverPublicationIdentities(record, snapshot.events, nowMs)
						: record;
				const next = applyPrPollOutcome(recovered, { candidates, snapshot, nowMs });
				return next === record ? record : { ...next, revision: record.revision + 1 };
			});
		} catch (error) {
			// A throwing fetch or record write (malformed record, disk error)
			// must back off too; otherwise every tick re-polls GitHub.
			backOff(error instanceof Error ? error.message : String(error));
			return;
		}
		sub.pollError = null;
		sub.consecutiveFailures = 0;
		sub.nextPollAt = nowMs + POLL_INTERVAL_MS + Math.floor(Math.random() * POLL_JITTER_MS);
	}

	private firstCandidateScope(sub: PrSubscriptionState): PrCommentAutomationWorkspaceScope {
		const candidate = sub.candidates.values().next().value;
		if (candidate === undefined) {
			throw new Error("No candidate scopes available for subscription.");
		}
		return { workspaceId: candidate.workspaceId, workspacePath: candidate.workspacePath };
	}

	/**
	 * Decides whether a terminal failure summary observed by the polling
	 * fallback is confirmed yet. Records the first observation for the running
	 * dispatch and keeps deferring the sticky failure - re-arming the dispatch
	 * retry no later than the moment the window closes - until the observation
	 * is TERMINAL_FAILURE_CONFIRM_MS old, then clears it so the caller may fail
	 * the dispatch. Returns true while the caller must keep waiting.
	 */
	private withinTerminalFailureWindow(sub: PrSubscriptionState, dispatchId: string, nowMs: number): boolean {
		const previous = sub.terminalFailureObservation;
		const observedAt = previous === null || previous.dispatchId !== dispatchId ? nowMs : previous.observedAt;
		sub.terminalFailureObservation = { dispatchId, observedAt };
		if (nowMs - observedAt >= TERMINAL_FAILURE_CONFIRM_MS) {
			sub.terminalFailureObservation = null;
			return false;
		}
		sub.dispatchRetryAt = Math.min(nowMs + DISPATCH_RETRY_MS, observedAt + TERMINAL_FAILURE_CONFIRM_MS);
		return true;
	}

	/**
	 * Settles dispatch lifecycle for one subscription: completes/fails
	 * running turns from session state, and attempts due queued dispatches
	 * after a fresh successful re-read.
	 */
	private async settleDispatch(sub: PrSubscriptionState): Promise<void> {
		// The durable waiting write precedes chat admission. Never interpret the
		// previous task summary as evidence about that in-flight send.
		if (this.sendsInFlight.has(sub.key)) return;
		const nowMs = this.nowMs();
		const loaded = await loadPrTrackingRecord(sub.key);
		if (loaded.status === "missing") {
			return;
		}
		if (loaded.status === "malformed") {
			this.warn(`record for ${sub.key} is malformed; skipping settle`);
			return;
		}
		const record = loaded.record;
		const automation = record.commentAutomation;
		// A start-phase capture whose tool result never arrived becomes an
		// explicit uncertainty: the visible blocker/Resume flow surfaces
		// instead of a silent settle block that only a restart would resolve.
		await this.markStalePendingCaptures(sub.key, record);
		const dispatch = automation.dispatch;
		const owner = automation.repairOwner;
		if (this.sendsInFlight.has(sub.key)) return;
		if (dispatch && this.liveDispatches.get(sub.key) === dispatch.dispatchId) return;

		if (dispatch?.status === "waiting") {
			const candidate = owner ? sub.candidates.get(`${owner.workspaceId}/${owner.taskId}`) : undefined;
			if (!candidate) {
				await this.setDispatchFailed(sub, "The repair owner is unavailable; Resume to retry.", dispatch.dispatchId);
			} else {
				await this.setDispatchFailed(
					sub,
					"The queued PR repair has no live turn in this runtime; its outcome could not be verified. Resume to retry.",
					dispatch.dispatchId,
				);
			}
			// No live turn or send owns this attempted intent (for example a
			// workspace loaded after startup). Do not guess cancellation or replay.
			return;
		}
		if (dispatch !== null && dispatch.status === "running") {
			if (isTerminalRepairRef(dispatch.turnRef)) {
				// A terminal turn is settled by its live hook observer, never by
				// a generic output timestamp. If the observer is gone, fail closed.
				await this.setDispatchFailed(
					sub,
					"Terminal PR repair lost its completion observer; inspect GitHub and Resume explicitly.",
					dispatch.dispatchId,
				);
				return;
			}
			if (!owner) {
				await this.setDispatchFailed(sub, `The repair owner is unavailable; resume manually.`, dispatch.dispatchId);
				return;
			}
			const candidate = sub.candidates.get(`${owner.workspaceId}/${owner.taskId}`);
			if (!candidate) {
				await this.setDispatchFailed(
					sub,
					`The repair owner task is no longer enabled; resume manually.`,
					dispatch.dispatchId,
				);
				return;
			}
			const session = await this.resolveLiveSessionSummary(candidate, owner.taskId);
			// Not a terminal failure observation (still running, recovered, or no
			// summary at all): any earlier observation is stale, so a later failure
			// must start a fresh confirmation window.
			if (session === null || !isTerminalFailureSummary(session)) {
				sub.terminalFailureObservation = null;
			}

			if (session?.state === "running") {
				return;
			}
			// Only settle turns that produced output after the dispatch was
			// accepted: a stale persisted state from before the dispatch must
			// never complete or fail it. No evidence yet: keep waiting.
			if (
				session === null ||
				dispatch.attemptedAt === null ||
				session.lastOutputAt === null ||
				session.lastOutputAt < dispatch.attemptedAt
			) {
				sub.dispatchRetryAt = nowMs + DISPATCH_RETRY_MS;
				return;
			}
			if (isTerminalFailureSummary(session)) {
				// A summary is an observation, not the settled turn outcome: give the
				// terminal owner time to publish its final hook/summary before making
				// a sticky failure that only a manual Resume can clear. The window is
				// anchored on the first observation of the terminal state, so a
				// summary that keeps being refreshed cannot postpone it.
				if (this.withinTerminalFailureWindow(sub, dispatch.dispatchId, nowMs)) {
					return;
				}
				const detail = session.warningMessage ?? session.latestHookActivity?.finalMessage;
				await this.setDispatchFailed(
					sub,
					`The comment-handling turn ended without completion.${detail ? ` ${detail.slice(0, 2000)}` : ""}`,
					dispatch.dispatchId,
				);
				return;
			}
			if (session.state === "idle" || session.state === "awaiting_review") {
				await this.setDispatchCompleted(sub, dispatch.dispatchId);
				return;
			}
			// Unknown turn state: do not guess; require an explicit resume.
			await this.setDispatchFailed(
				sub,
				`The turn state could not be determined; resume manually.`,
				dispatch.dispatchId,
			);
			return;
		}

		// A queued dispatch whose send was already attempted (the post-send
		// write failed, or a restart left it behind) has an unknown outcome:
		// never send it again automatically; surface it for an explicit Resume.
		if (dispatch !== null && dispatch.status === "queued" && dispatch.attemptedAt !== null) {
			await this.setDispatchFailed(
				sub,
				`A previous send attempt's outcome is unknown; resume manually.`,
				dispatch.dispatchId,
			);
			return;
		}
		// A failed dispatch is sticky: only an explicit Resume can retry it.
		// dispatch === null or completed stays dispatchable so records that
		// predate queued-intent creation (or lost it) still settle when due.
		if (dispatch !== null && dispatch.status !== "queued" && dispatch.status !== "completed") {
			return;
		}
		// Safety cap tripped: only an explicit Resume continues (it resets
		// the attempt history). Never auto-resumes when the window expires.
		if (automation.autoSendPaused) {
			return;
		}
		// Wait while a publication capture is unresolved: a dispatch racing
		// an in-flight implementation reply could send work the reply is
		// already addressing or that was never recorded.
		if (automation.publication.pending.length > 0 || this.captureBlocked.has(sub.key)) {
			if (sub.dispatchRetryAt === null || nowMs >= sub.dispatchRetryAt)
				await this.holdDispatch(
					sub,
					"publication_pending",
					"Waiting for an implementation publication to be identified.",
				);
			return;
		}
		if (sub.dispatchRetryAt !== null && nowMs < sub.dispatchRetryAt) {
			return;
		}
		// No scheduled deadline means the last successful poll saw no pending
		// feedback: settle must not burn gh API calls to re-derive that.
		if (automation.debounceDeadline === null || nowMs < automation.debounceDeadline) {
			return;
		}
		if (!owner) {
			await this.cancelPendingRecord(sub);
			return;
		}
		const candidate = sub.candidates.get(`${owner.workspaceId}/${owner.taskId}`);
		if (!candidate) {
			await this.cancelPendingRecord(sub);
			return;
		}
		let accessScopeId: string;
		try {
			accessScopeId = await this.deps.getGitHubAccessScopeId();
		} catch {
			await this.holdDispatch(sub, "github_auth", "Waiting for GitHub authentication to become available.");
			return;
		}
		// At the due time: a successful fresh read re-validates the owner,
		// link, settings, PR open state, and eligible feedback before sending.
		const snapshot = await this.deps.ghClient.fetchSnapshot(
			{ host: sub.pr.host, repository: sub.pr.repository, number: sub.pr.number },
			candidate.workspacePath,
			accessScopeId,
		);
		if (!snapshot.complete) {
			await this.holdDispatch(
				sub,
				"snapshot_incomplete",
				snapshot.error ?? snapshot.authError ?? "Waiting for a complete fresh GitHub feedback snapshot.",
			);
			return;
		}
		if (snapshot.prState !== "open") {
			// Terminal observation cancels the queued intent (keeps the
			// dispatched watermark).
			await this.cancelPendingRecord(sub);
			return;
		}
		const pending = findPrFeedbackPendingEvents(
			excludePublishedEvents(snapshot.events, automation.publication.published),
			automation.lastDispatchedFeedbackFingerprint,
		);
		if (pending.length === 0) {
			await this.cancelPendingRecord(sub);
			return;
		}
		// The persisted deadline came from the last poll. Feedback that
		// arrived since then restarts the quiet window (still capped from
		// first pending), so a reviewer who is still commenting is never
		// interrupted mid-batch.
		const freshFingerprint = computePrFeedbackFingerprint(pending);
		if (freshFingerprint !== null) {
			const freshDeadline = Math.min(
				Math.max(freshFingerprint.watermark + DEBOUNCE_MS, automation.debounceDeadline),
				(automation.firstPendingAt ?? nowMs) + MAX_PENDING_MS,
			);
			if (nowMs < freshDeadline) {
				const candidates = [...sub.candidates.values()];
				await upsertPrTrackingRecord(sub.key, { accessScopeId, pr: sub.pr }, (current) =>
					applyPrPollOutcome(current, { candidates, snapshot, nowMs }),
				);
				return;
			}
		}
		// Wait while a conflicting writer, review, or manual operation is
		// active: never inject feedback mid-turn.
		try {
			const clineTaskSessionService = await this.deps.getClineTaskSessionService(candidate);
			const terminalManager = await this.deps.getTerminalManager(candidate);
			if (isTaskWriterActive(owner.taskId, { clineTaskSessionService, terminalManager })) {
				await this.holdDispatch(sub, "writer_active", "Waiting for the task's running agent to finish.");
				return;
			}
		} catch (error) {
			this.warn(`writer check failed: ${error instanceof Error ? error.message : String(error)}`);
			await this.holdDispatch(sub, "session_unavailable", "Waiting for task session activity to be readable.");
			return;
		}
		await this.executeDispatch(sub, owner, candidate, accessScopeId, snapshot, nowMs);
	}

	/**
	 * The send path: persist the queued intent first, then `attemptedAt`,
	 * then send through the normal chat send, then record the outcome.
	 * Restart between any two steps leaves a durable, unambiguous state.
	 */
	private async executeDispatch(
		sub: PrSubscriptionState,
		owner: RuntimePrCommentOwner,
		scope: PrCommentAutomationWorkspaceScope,
		accessScopeId: string,
		snapshot: GitHubPrSnapshot,
		capturedAt: number,
		/** Failed dispatch this send retries, when an explicit Resume replaced it. */
		retryOfDispatchId?: string,
	): Promise<DispatchOutcome> {
		// One send per PR at a time: a concurrent settle or Resume (two tabs)
		// must never deliver the instruction twice.
		if (this.sendsInFlight.has(sub.key)) {
			return { status: "held", reason: `A comment-handling send is already in progress for this pull request.` };
		}
		this.sendsInFlight.add(sub.key);
		try {
			return await this.sendDispatch(sub, owner, scope, accessScopeId, snapshot, capturedAt, retryOfDispatchId);
		} finally {
			this.sendsInFlight.delete(sub.key);
		}
	}

	/**
	 * Drops this attempt's live-dispatch claim, but only while this attempt
	 * still owns it: an older send finishing late must not release the claim a
	 * newer attempt took over.
	 */
	private releaseLiveDispatch(key: string, dispatchId: string): void {
		if (this.liveDispatches.get(key) === dispatchId) {
			this.liveDispatches.delete(key);
		}
	}

	private async sendDispatch(
		sub: PrSubscriptionState,
		owner: RuntimePrCommentOwner,
		scope: PrCommentAutomationWorkspaceScope,
		accessScopeId: string,
		snapshot: GitHubPrSnapshot,
		capturedAt: number,
		/** Failed dispatch this send retries, when an explicit Resume replaced it. */
		retryOfDispatchId?: string,
	): Promise<DispatchOutcome> {
		const identity = { accessScopeId, pr: sub.pr };
		const nowMs = this.nowMs();
		// Final fresh attribution check before sending: a capture that lands
		// after the settle's initial read must still hold the send, and the
		// safety cap is enforced against the durable attempt history.
		const preCheck = await loadPrTrackingRecord(sub.key);
		if (preCheck.status !== "ok") {
			return { status: "held", reason: `The PR tracking record is unavailable.` };
		}
		const preAutomation = preCheck.record.commentAutomation;
		if (preAutomation.publication.pending.length > 0 || this.captureBlocked.has(sub.key)) {
			sub.dispatchRetryAt = nowMs + DISPATCH_RETRY_MS;
			return {
				status: "held",
				reason: `An implementation comment is still being captured; comment handling continues once it resolves.`,
			};
		}
		if (preAutomation.autoSendPaused) {
			return { status: "held", reason: RATE_LIMIT_PAUSED_REASON };
		}
		const currentDispatch = preAutomation.dispatch;
		if (
			currentDispatch !== null &&
			(currentDispatch.status === "running" ||
				currentDispatch.status === "waiting" ||
				(currentDispatch.status === "queued" && currentDispatch.attemptedAt !== null))
		) {
			// Another send (e.g. a second Resume) already went out.
			return { status: "held", reason: `The comment-handling instruction was already sent.` };
		}
		const windowStart = nowMs - AUTO_SEND_WINDOW_MS;
		const attemptsInWindow = preAutomation.autoSendAttempts.filter((attempt) => attempt.attemptedAt >= windowStart);
		if (attemptsInWindow.length >= MAX_AUTO_SEND_PER_WINDOW) {
			// Bounded backstop tripped: pause with a durable, visible state
			// that requires an explicit Resume (never auto-resumes).
			await upsertPrTrackingRecord(sub.key, identity, (record) => ({
				...record,
				revision: record.revision + 1,
				commentAutomation: {
					...record.commentAutomation,
					autoSendAttempts: pruneAutoSendAttempts(record.commentAutomation.autoSendAttempts, nowMs),
					autoSendPaused: true,
				},
			}));
			return { status: "held", reason: RATE_LIMIT_PAUSED_REASON };
		}
		const dispatchId = randomUUID();
		const captured = computePrFeedbackFingerprint(
			excludePublishedEvents(snapshot.events, preAutomation.publication.published),
		);
		if (captured === null) {
			await this.cancelPendingRecord(sub);
			return { status: "nothing-pending" };
		}
		await upsertPrTrackingRecord(sub.key, identity, (record) => ({
			...record,
			revision: record.revision + 1,
			commentAutomation: {
				...record.commentAutomation,
				dispatch: {
					dispatchId,
					attemptedAt: null,
					fingerprint: captured,
					previousFeedbackFingerprint: preAutomation.lastDispatchedFeedbackFingerprint,
					...(retryOfDispatchId !== undefined ? { retryOfDispatchId } : {}),
					ownerRevision: record.commentAutomation.repairOwner?.revision ?? 0,
					status: "queued",
					turnRef: null,
					error: null,
				},
			},
		}));
		// AUTOREV-03: within an activated auto-review episode, automatic comment
		// repair shares the review/repair iteration budget. The gate runs
		// immediately before the launch intent is persisted; at the cap both
		// automatic review and automatic comment repair stop for the episode.
		if (this.deps.autoReviewIterationGate) {
			let gateAllowed = false;
			try {
				const gate = await this.deps.autoReviewIterationGate.checkAndConsume(sub.key, {
					workspaceId: owner.workspaceId,
					taskId: owner.taskId,
				});
				gateAllowed = gate.allowed;
			} catch (error) {
				// Fail closed: a gate failure must never exceed the shared cap.
				this.deps.warn?.(`Auto-review iteration gate failed: ${String(error)}`);
			}
			if (!gateAllowed) {
				sub.dispatchRetryAt = nowMs + DISPATCH_RETRY_MS;
				return {
					status: "held",
					reason:
						"Auto-review iteration limit reached; automatic repair stopped for this episode. Resume/reset the automation to continue.",
				};
			}
		}
		// Persist the attempted-at timestamp immediately before invoking the
		// send so a crash in flight is never ambiguous. The attempt joins the
		// durable safety-cap history (unique per dispatchId) in the same write.
		const attempted = await upsertPrTrackingRecord(sub.key, identity, (record) => {
			const dispatch = record.commentAutomation.dispatch;
			if (dispatch === null || dispatch.dispatchId !== dispatchId) {
				return record;
			}
			return {
				...record,
				revision: record.revision + 1,
				commentAutomation: {
					...record.commentAutomation,
					autoSendAttempts: [
						...pruneAutoSendAttempts(record.commentAutomation.autoSendAttempts, nowMs),
						{ dispatchId, attemptedAt: nowMs },
					],
					dispatchHold: null,
					dispatch: { ...dispatch, attemptedAt: nowMs, status: "waiting" },
				},
			};
		});
		// The intent can be cancelled between the two writes (toggle off,
		// feedback resolved, PR closed): never send without a durable attempt.
		if (attempted.commentAutomation.dispatch?.dispatchId !== dispatchId) {
			return { status: "nothing-pending" };
		}
		const prepare: ClineTurnPreparation = (context) =>
			this.prepareDispatch({
				sub,
				owner,
				scope,
				accessScopeId,
				snapshot,
				capturedAt,
				dispatchId,
				baseline: preAutomation.lastDispatchedFeedbackFingerprint,
				...context,
			});
		prepare.onQueued = () => this.liveDispatches.set(sub.key, dispatchId);
		prepare.onSettled = async (outcome) => {
			try {
				await this.settlePreparedDispatch(sub, dispatchId, outcome);
			} finally {
				this.releaseLiveDispatch(sub.key, dispatchId);
			}
		};
		// Both agents use the same queued intent, preparation, and completion receipt.
		const effectiveAgentId = (await this.deps.getEffectiveTaskAgentId?.(scope, owner.taskId)) ?? "cline";
		let response: RuntimeTaskChatSendResponse;
		if (effectiveAgentId === "pi" || effectiveAgentId === "opencode" || effectiveAgentId === "vibe") {
			const send =
				effectiveAgentId === "pi"
					? this.deps.sendPreparedPiTaskMessage
					: effectiveAgentId === "opencode"
						? this.deps.sendPreparedOpenCodeTaskMessage
						: this.deps.sendPreparedVibeTaskMessage;
			response = send
				? await send(scope, owner.taskId, prepare)
				: { ok: false, summary: null, error: "The terminal PR comment dispatcher is not configured." };
		} else if (effectiveAgentId === "cline") {
			response = await this.deps.sendTaskChatMessage(
				scope,
				{
					taskId: owner.taskId,
					text: `Queued automatic PR repair for ${sub.pr.url}. Feedback will be captured when execution begins.`,
					mode: "act",
				},
				prepare,
			);
		} else {
			response = {
				ok: false,
				summary: null,
				error: "The task agent changed and no longer supports PR comment handling.",
			};
		}
		if (response.ok) {
			await upsertPrTrackingRecord(sub.key, identity, (record) => {
				const dispatch = record.commentAutomation.dispatch;
				if (dispatch?.dispatchId !== dispatchId) return record;
				return {
					...record,
					revision: record.revision + 1,
					commentAutomation: {
						...record.commentAutomation,
						dispatch: {
							...dispatch,
							turnRef:
								effectiveAgentId === "pi" || effectiveAgentId === "opencode" || effectiveAgentId === "vibe"
									? `${effectiveAgentId}:${dispatchId}`
									: (response.message?.id ?? null),
						},
					},
				};
			});
			return { status: "sent" };
		}
		const error = response.error ?? `Could not send the comment-handling instruction.`;
		this.releaseLiveDispatch(sub.key, dispatchId);
		await upsertPrTrackingRecord(sub.key, identity, (record) => {
			const dispatch = record.commentAutomation.dispatch;
			if (dispatch === null || dispatch.dispatchId !== dispatchId) {
				return record;
			}
			return {
				...record,
				revision: record.revision + 1,
				commentAutomation: {
					...record.commentAutomation,
					dispatch: { ...dispatch, status: "failed", error },
				},
			};
		});
		return { status: "held", reason: error };
	}

	/** Executes inside model admission, after both the task queue and capacity queue. */
	private async prepareDispatch(input: {
		sub: PrSubscriptionState;
		owner: RuntimePrCommentOwner;
		scope: PrCommentAutomationWorkspaceScope;
		accessScopeId: string;
		snapshot: GitHubPrSnapshot;
		capturedAt: number;
		dispatchId: string;
		baseline: RuntimePrFeedbackFingerprint | null;
		cwd: string;
		signal: AbortSignal;
	}): Promise<string | null> {
		const { sub, scope, owner, dispatchId, signal } = input;
		const identity = { accessScopeId: input.accessScopeId, pr: sub.pr };
		let errorCode: "preparation_failed" | "git_refresh_blocked" = "preparation_failed";
		const update = async (mutate: (automation: RuntimePrCommentAutomation) => RuntimePrCommentAutomation) => {
			await upsertPrTrackingRecord(sub.key, identity, (record) => {
				if (record.commentAutomation.dispatch?.dispatchId !== dispatchId) return record;
				return { ...record, revision: record.revision + 1, commentAutomation: mutate(record.commentAutomation) };
			});
		};
		const skip = async () => {
			await update((automation) => ({
				...automation,
				pendingFeedbackFingerprint: null,
				pendingCount: null,
				debounceDeadline: null,
				firstPendingAt: null,
				dispatchHold: null,
				dispatch: automation.dispatch ? { ...automation.dispatch, status: "completed", error: null } : null,
			}));
			return null;
		};
		try {
			signal.throwIfAborted();
			if (this.disposed) throw new Error("Comment handling stopped before execution; Resume after restart.");
			const state = await this.deps.loadWorkspaceState(scope.workspacePath);
			const card = state.board.columns
				.filter((column) => ACTIVE_COLUMN_IDS.has(column.id))
				.flatMap((column) => column.cards)
				.find((card) => card.id === owner.taskId);
			const prs = (card?.pullRequests ?? []).filter((pr) => pr.host === "github.com" && pr.provider === "github");
			if (
				!card?.autoAddressComments ||
				prs.length !== 1 ||
				getPullRequestIdentityKey(prs[0]) !== sub.key ||
				!(await this.isSupportedAgentTask(scope, card))
			)
				return skip();
			const loaded = await loadPrTrackingRecord(sub.key);
			if (loaded.status !== "ok") throw new Error("The PR tracking record is unavailable.");
			const automation = loaded.record.commentAutomation;
			if (
				automation.dispatch?.dispatchId !== dispatchId ||
				(automation.dispatch.status !== "waiting" && automation.dispatch.status !== "running") ||
				automation.repairOwner?.revision !== owner.revision ||
				automation.repairOwner.taskId !== owner.taskId ||
				automation.repairOwner.workspaceId !== owner.workspaceId
			)
				return null;
			if (automation.publication.pending.length || this.captureBlocked.has(sub.key))
				throw new Error("Publication capture is unresolved; Resume after it is reconciled.");
			if ((await this.deps.getGitHubAccessScopeId()) !== input.accessScopeId)
				throw new Error("GitHub authentication changed while queued; Resume to revalidate.");
			const reuseSnapshot = this.nowMs() - input.capturedAt < 30_000;
			const snapshot = reuseSnapshot
				? input.snapshot
				: await this.deps.ghClient.fetchSnapshot(
						{ host: sub.pr.host, repository: sub.pr.repository, number: sub.pr.number },
						scope.workspacePath,
						input.accessScopeId,
					);
			const capturedAt = reuseSnapshot ? input.capturedAt : this.nowMs();
			if (!snapshot.complete)
				throw new Error(
					snapshot.error ??
						snapshot.authError ??
						"Cannot refresh complete PR feedback; Resume when GitHub is reachable.",
				);
			if (snapshot.prState !== "open") return skip();
			const events = excludePublishedEvents(snapshot.events, automation.publication.published);
			const pending = findPrFeedbackPendingEvents(events, input.baseline);
			if (pending.length === 0) return skip();
			// Save oversized feedback before touching Git or advancing the dispatch boundary.
			const prompt = await prepareCommentHandlingInstruction(
				sub.pr.url,
				{ events: pending, capturedAt, headSha: snapshot.headSha ?? "unknown" },
				{ taskId: owner.taskId, dispatchId },
			);
			signal.throwIfAborted();
			errorCode = "git_refresh_blocked";
			await (this.deps.refreshGit ?? refreshCommentWorktree)(input.cwd, snapshot, signal);
			errorCode = "preparation_failed";
			signal.throwIfAborted();
			const finalState = await this.deps.loadWorkspaceState(scope.workspacePath);
			const finalCard = finalState.board.columns
				.filter((column) => ACTIVE_COLUMN_IDS.has(column.id))
				.flatMap((column) => column.cards)
				.find((card) => card.id === owner.taskId);
			const finalPrs = (finalCard?.pullRequests ?? []).filter(
				(pr) => pr.host === "github.com" && pr.provider === "github",
			);
			if (
				!finalCard?.autoAddressComments ||
				finalPrs.length !== 1 ||
				getPullRequestIdentityKey(finalPrs[0]) !== sub.key
			)
				return skip();
			let authorized = false;
			await update((current) => {
				if (
					current.repairOwner?.revision !== owner.revision ||
					current.repairOwner.taskId !== owner.taskId ||
					current.repairOwner.workspaceId !== owner.workspaceId
				)
					return current;
				if (current.dispatch?.status !== "waiting" && current.dispatch?.status !== "running") return current;
				if (current.publication.pending.length || this.captureBlocked.has(sub.key))
					throw new Error("Publication capture changed during preparation.");
				authorized = true;
				return {
					...current,
					pendingFeedbackFingerprint: null,
					pendingCount: null,
					debounceDeadline: null,
					firstPendingAt: null,
					dispatchHold: null,
					lastDispatchedFeedbackFingerprint: computePrFeedbackFingerprint(events),
					dispatch: current.dispatch
						? {
								...current.dispatch,
								status: "running",
								fingerprint: computePrFeedbackFingerprint(events) ?? current.dispatch.fingerprint,
								// The head the turn starts from and the published
								// identities that predate it: a later head move plus an
								// identity added since proves the turn pushed and replied
								// even when its outcome was recorded failed.
								baseHeadSha: snapshot.headSha,
								baselinePublishedCount: automation.publication.published.length,
								error: null,
							}
						: null,
				};
			});
			return authorized ? prompt : null;
		} catch (error) {
			const message = `${errorCode === "git_refresh_blocked" ? "Git refresh blocked" : "PR repair preparation failed"}: ${error instanceof Error ? error.message : String(error)}`;
			await update((automation) => ({
				...automation,
				lastDispatchedFeedbackFingerprint: input.baseline,
				dispatch: automation.dispatch
					? { ...automation.dispatch, status: "failed", errorCode, error: message }
					: null,
			}));
			throw new Error(message);
		}
	}

	private async settlePreparedDispatch(
		sub: PrSubscriptionState,
		dispatchId: string,
		outcome: ClineTurnOutcome,
	): Promise<void> {
		const loaded = await loadPrTrackingRecord(sub.key);
		if (loaded.status !== "ok") return;
		const dispatch = loaded.record.commentAutomation.dispatch;
		if (dispatch?.dispatchId !== dispatchId || (dispatch.status !== "waiting" && dispatch.status !== "running"))
			return;
		if (outcome.status === "completed" && dispatch.status === "running") {
			await this.setDispatchCompleted(sub, dispatchId);
		} else {
			const retryUnstarted = outcome.status === "failed" && dispatch.status === "waiting" && !dispatch.errorCode;
			const detail = "error" in outcome ? outcome.error : "The turn ended without executing its prepared feedback.";
			await this.setDispatchFailed(
				sub,
				`The PR repair ${dispatch.status === "waiting" ? "ended before execution" : "ended without completion"}: ${detail.slice(0, 2000)} Resume to retry.`,
				dispatchId,
				retryUnstarted,
			);
			if (retryUnstarted) sub.nextPollAt = 0;
		}
	}

	private async setDispatchCompleted(sub: PrSubscriptionState, expectedDispatchId?: string): Promise<void> {
		const loaded = await loadPrTrackingRecord(sub.key);
		if (loaded.status !== "ok") {
			return;
		}
		const record = loaded.record;
		const dispatch = record.commentAutomation.dispatch;
		if (
			dispatch === null ||
			dispatch.status !== "running" ||
			(expectedDispatchId && dispatch.dispatchId !== expectedDispatchId)
		) {
			return;
		}
		await upsertPrTrackingRecord(sub.key, { accessScopeId: record.accessScopeId, pr: record.pr }, (current) => {
			const currentDispatch = current.commentAutomation.dispatch;
			if (
				currentDispatch === null ||
				currentDispatch.dispatchId !== dispatch.dispatchId ||
				currentDispatch.status !== "running"
			) {
				return current;
			}
			return {
				...current,
				revision: current.revision + 1,
				commentAutomation: {
					...current.commentAutomation,
					dispatch: { ...currentDispatch, status: "completed" },
				},
			};
		});
	}

	private async setDispatchFailed(
		sub: PrSubscriptionState,
		error: string,
		expectedDispatchId?: string,
		retryUnstarted = false,
	): Promise<void> {
		const loaded = await loadPrTrackingRecord(sub.key);
		if (loaded.status !== "ok") {
			return;
		}
		const record = loaded.record;
		const dispatch = record.commentAutomation.dispatch;
		if (
			dispatch === null ||
			(expectedDispatchId !== undefined && dispatch.dispatchId !== expectedDispatchId) ||
			(dispatch.status !== "running" && dispatch.status !== "waiting" && dispatch.status !== "queued")
		) {
			return;
		}
		await upsertPrTrackingRecord(sub.key, { accessScopeId: record.accessScopeId, pr: record.pr }, (current) => {
			const currentDispatch = current.commentAutomation.dispatch;
			if (
				currentDispatch === null ||
				currentDispatch.dispatchId !== dispatch.dispatchId ||
				currentDispatch.status !== dispatch.status
			) {
				return current;
			}
			return {
				...current,
				revision: current.revision + 1,
				commentAutomation: {
					...current.commentAutomation,
					// A failed dispatch also releases the queued scheduling.
					pendingFeedbackFingerprint: null,
					pendingCount: null,
					debounceDeadline: null,
					firstPendingAt: null,
					dispatchHold: null,
					lastDispatchedFeedbackFingerprint:
						currentDispatch.previousFeedbackFingerprint !== undefined
							? currentDispatch.previousFeedbackFingerprint
							: current.commentAutomation.lastDispatchedFeedbackFingerprint,
					dispatch: retryUnstarted ? null : { ...currentDispatch, status: "failed", error },
				},
			};
		});
	}

	/** Cancels the pending scheduling and the provably-unsent queued intent. */
	private async cancelPendingRecord(sub: PrSubscriptionState): Promise<void> {
		const loaded = await loadPrTrackingRecord(sub.key);
		if (loaded.status !== "ok") {
			return;
		}
		const record = loaded.record;
		const automation = record.commentAutomation;
		const shouldCancel =
			automation.pendingFeedbackFingerprint !== null ||
			automation.pendingCount !== null ||
			automation.debounceDeadline !== null ||
			automation.firstPendingAt !== null ||
			automation.dispatchHold != null ||
			(automation.dispatch !== null &&
				automation.dispatch.status === "queued" &&
				automation.dispatch.attemptedAt === null);
		if (!shouldCancel) {
			return;
		}
		await upsertPrTrackingRecord(sub.key, { accessScopeId: record.accessScopeId, pr: record.pr }, (current) => {
			const currentAutomation = current.commentAutomation;
			return {
				...current,
				revision: current.revision + 1,
				commentAutomation: {
					...currentAutomation,
					pendingFeedbackFingerprint: null,
					pendingCount: null,
					debounceDeadline: null,
					firstPendingAt: null,
					dispatchHold: null,
					...(currentAutomation.dispatch !== null &&
					currentAutomation.dispatch.status === "queued" &&
					currentAutomation.dispatch.attemptedAt === null
						? { dispatch: null }
						: {}),
				},
			};
		});
	}

	/**
	 * Capture entry point from implementation-session tool events. Only task
	 * session services wire this observer (review sessions never do), so
	 * reviewer output is never attributed as implementation output. The
	 * observer never denies, rewrites, or fails the terminal command; it
	 * only establishes pending state before execution and persists exact
	 * identities after.
	 */
	async recordPrPublicationToolEvent(input: {
		workspaceId: string;
		workspacePath: string;
		taskId: string;
		phase: "started" | "finished";
		toolCallId: string | null;
		toolName: string | null;
		commands: string[];
		output: string | null;
		error: string | null;
	}): Promise<void> {
		const state = await this.deps.loadWorkspaceState(input.workspacePath).catch(() => null);
		if (!state) {
			return;
		}
		const card = state.board.columns
			.flatMap((column) => column.cards)
			.find((candidate) => candidate.id === input.taskId);
		if (!card) {
			return;
		}
		// Captured regardless of the "auto address comments" setting, so
		// later enabling it cannot process already-recorded implementation
		// replies.
		const linked = (card.pullRequests ?? []).filter(
			(pullRequest) => pullRequest.provider === "github" && pullRequest.host === "github.com",
		);
		if (linked.length === 0) {
			return;
		}
		const targets = linked.map((pullRequest) => ({
			host: pullRequest.host,
			repository: pullRequest.repository,
			number: pullRequest.number,
		}));
		const observation = analyzePrPublication({
			toolName: input.toolName,
			commands: input.commands,
			phase: input.phase,
			output: input.phase === "started" ? null : input.output,
			error: input.error,
			linkedPullRequests: targets,
		});
		if (observation.status === "none") {
			// Includes an explicit selector that targets a PR not linked to
			// this task: the write demonstrably does not touch our PRs.
			return;
		}
		if (observation.target === null) {
			// Ambiguous: the write may touch any of this task's linked PRs
			// but the exact target cannot be established. Every linked PR
			// gets an uncertain capture so automation pauses visibly (a
			// silent drop would let the reply retrigger handling).
			await this.markAmbiguousCapture(input, linked, observation);
			return;
		}
		const pullRequest = linked.find(
			(candidate) =>
				candidate.host === observation.target?.host &&
				candidate.repository === observation.target?.repository &&
				candidate.number === observation.target?.number,
		);
		if (!pullRequest) {
			return;
		}
		const key = getPullRequestIdentityKey(pullRequest);
		let accessScopeId: string;
		try {
			accessScopeId = await this.deps.getGitHubAccessScopeId();
		} catch {
			// No resolvable scope: nothing could have been published through
			// gh, but do not let dispatch race an unresolvable capture.
			this.captureBlocked.add(key);
			this.warn(`cannot resolve GitHub access scope for publication capture`);
			return;
		}
		const identity = { accessScopeId, pr: pullRequest };
		const captureId = input.toolCallId ?? randomUUID();
		try {
			if (input.phase === "started" && observation.status === "pending") {
				await this.upsertCapturePending(key, identity, {
					captureId,
					taskId: input.taskId,
					workspaceId: input.workspaceId,
					operation: observation.operation ?? "pr publication",
					kind: observation.kind ?? "conversation",
					target: observation.target,
					evidence: observation.evidence,
					uncertain: false,
					uncertainReason: null,
				});
			} else if (observation.status === "failed") {
				// The write clearly failed: nothing was published; drop any
				// start-phase pending entry.
				await this.upsertCapturePending(key, identity, null, captureId);
			} else if (observation.status === "published") {
				await this.applyPublishedIdentities(key, identity, observation.identities, captureId);
			} else {
				// uncertain: visible pause until reconciled or explicitly resumed.
				await this.upsertCapturePending(key, identity, {
					captureId,
					taskId: input.taskId,
					workspaceId: input.workspaceId,
					operation: observation.operation ?? "pr publication",
					kind: observation.kind ?? "conversation",
					target: observation.target,
					evidence: observation.evidence,
					uncertain: true,
					uncertainReason: observation.reason ?? "The publication identity could not be confirmed.",
				});
			}
		} catch (error) {
			// Storage failure: pause in memory; settle must not race a
			// capture that could not be recorded.
			this.captureBlocked.add(key);
			this.warn(`publication capture persistence failed: ${error instanceof Error ? error.message : String(error)}`);
			return;
		}
		this.captureBlocked.delete(key);
	}

	/**
	 * Marks every linked PR with an uncertain capture: a recognized write
	 * happened but none of this task's linked PRs could be attributed with
	 * confidence. Automation pauses visibly until the ambiguity is resolved
	 * or explicitly resumed.
	 */
	private async markAmbiguousCapture(
		input: { workspaceId: string; taskId: string; toolCallId: string | null },
		linked: RuntimeTaskPullRequest[],
		observation: PrPublicationObservation,
	): Promise<void> {
		let accessScopeId: string;
		try {
			accessScopeId = await this.deps.getGitHubAccessScopeId();
		} catch {
			for (const pullRequest of linked) {
				this.captureBlocked.add(getPullRequestIdentityKey(pullRequest));
			}
			this.warn(`cannot resolve GitHub access scope for publication capture`);
			return;
		}
		const captureId = input.toolCallId ?? randomUUID();
		for (const pullRequest of linked) {
			const key = getPullRequestIdentityKey(pullRequest);
			try {
				await this.upsertCapturePending(
					key,
					{ accessScopeId, pr: pullRequest },
					{
						captureId,
						taskId: input.taskId,
						workspaceId: input.workspaceId,
						operation: observation.operation ?? "pr publication",
						kind: observation.kind ?? "conversation",
						target: null,
						uncertain: true,
						uncertainReason:
							observation.reason ??
							"Could not identify which linked pull request the implementation comment posted to.",
					},
				);
			} catch (error) {
				this.captureBlocked.add(key);
				this.warn(
					`publication capture persistence failed: ${error instanceof Error ? error.message : String(error)}`,
				);
			}
		}
	}

	/**
	 * True for a start-phase (non-uncertain) capture whose tool result never
	 * arrived within the stale window (turn cancelled, host interrupted, ...).
	 */
	private isCapturePendingStale(entry: RuntimePrPublicationPending, nowMs: number): boolean {
		return !entry.uncertain && nowMs - entry.startedAt > CAPTURE_PENDING_STALE_MS;
	}

	/**
	 * Persists stale pending captures as explicit uncertainties (visible in
	 * the panel and resumable with acknowledgment). Idempotent per captureId.
	 */
	private async markStalePendingCaptures(key: string, record: RuntimeGitHubPrTrackingRecord): Promise<void> {
		const nowMs = this.nowMs();
		const staleIds = record.commentAutomation.publication.pending
			.filter((entry) => this.isCapturePendingStale(entry, nowMs))
			.map((entry) => entry.captureId);
		if (staleIds.length === 0) {
			return;
		}
		const stale = new Set(staleIds);
		await upsertPrTrackingRecord(key, { accessScopeId: record.accessScopeId, pr: record.pr }, (current) => {
			const automation = current.commentAutomation;
			const changed = automation.publication.pending.some((entry) => stale.has(entry.captureId) && !entry.uncertain);
			if (!changed) {
				return current;
			}
			return {
				...current,
				revision: current.revision + 1,
				commentAutomation: {
					...automation,
					publication: {
						...automation.publication,
						pending: automation.publication.pending.map((entry) =>
							stale.has(entry.captureId) && !entry.uncertain
								? { ...entry, uncertain: true, uncertainReason: STALE_PENDING_CAPTURE_REASON }
								: entry,
						),
					},
				},
			};
		});
	}

	/**
	 * Persists one capture-pending entry (idempotent per captureId), or
	 * removes the entry for `removeCaptureId` when `pending` is null.
	 */
	private async upsertCapturePending(
		key: string,
		identity: { accessScopeId: string; pr: RuntimeTaskPullRequest },
		pending: Omit<RuntimePrPublicationPending, "startedAt"> | null,
		removeCaptureId?: string,
	): Promise<void> {
		await upsertPrTrackingRecord(key, identity, (record) => {
			const automation = record.commentAutomation;
			const current = automation.publication.pending;
			const next = current.filter((entry) => entry.captureId !== removeCaptureId);
			let changed = next.length !== current.length;
			if (pending !== null) {
				const index = next.findIndex((entry) => entry.captureId === pending.captureId);
				if (index < 0) {
					next.push({ ...pending, startedAt: this.nowMs() });
					changed = true;
				} else {
					const existing = next[index];
					if (
						existing !== undefined &&
						(existing.uncertain !== pending.uncertain ||
							existing.uncertainReason !== pending.uncertainReason ||
							(!existing.evidence && pending.evidence !== undefined))
					) {
						next[index] = {
							...existing,
							evidence: existing.evidence ?? pending.evidence,
							uncertain: pending.uncertain,
							uncertainReason: pending.uncertainReason,
						};
						changed = true;
					}
				}
			}
			if (!changed) {
				return record;
			}
			return {
				...record,
				revision: record.revision + 1,
				commentAutomation: {
					...automation,
					publication: { ...automation.publication, pending: next },
				},
			};
		});
	}

	/**
	 * Persists newly captured published identities (deduplicated; retained
	 * for the tracked PR's lifetime) and drops the capture's pending entry.
	 * Recording a reply also removes any pending scheduling caused solely by
	 * it; a forced re-poll re-derives the reviewer-only state with the
	 * exclusion applied. Idempotent for duplicate events.
	 */
	private async applyPublishedIdentities(
		key: string,
		identity: { accessScopeId: string; pr: RuntimeTaskPullRequest },
		identities: PrPublishedIdentity[],
		captureId: string,
	): Promise<void> {
		let added = false;
		await upsertPrTrackingRecord(key, identity, (record) => {
			const automation = record.commentAutomation;
			const published = [...automation.publication.published];
			const seen = new Set(published.map(prPublishedIdentityKey));
			for (const entry of identities) {
				const entryKey = prPublishedIdentityKey(entry);
				if (!seen.has(entryKey)) {
					published.push(entry);
					seen.add(entryKey);
					added = true;
				}
			}
			const pending = automation.publication.pending.filter((entry) => entry.captureId !== captureId);
			if (!added && pending.length === automation.publication.pending.length) {
				return record;
			}
			// The pending scheduling and queued intent are intentionally left
			// in place: the forced re-poll (or the due settle) re-derives
			// them with the exclusion applied, which drops scheduling caused
			// solely by the recorded reply while preserving a reviewer's
			// existing quiet-time deadline.
			return {
				...record,
				revision: record.revision + 1,
				commentAutomation: {
					...automation,
					publication: { published, pending },
				},
			};
		});
		if (!added) {
			return;
		}
		// Force an immediate re-poll so remaining reviewer feedback keeps its
		// own quiet window (not the reply's extended one).
		const subscription = this.subscriptions.get(key);
		if (subscription) {
			subscription.nextPollAt = 0;
		}
	}

	/**
	 * Restart reconciliation for unresolved publication captures. Each
	 * pending entry is re-resolved from the exact existing tool result in the
	 * task transcript (read-only); when the transcript no longer holds the
	 * result, the entry becomes an explicit uncertainty that pauses
	 * automatic handling until reconciled or explicitly resumed. Nothing is
	 * silently cleared because a session finished or restarted, and no
	 * publication command is ever run here.
	 */
	/**
	 * Resolves a workspaceId to a scope: managed workspaces first, then the
	 * durable workspace index (for workspaces not loaded yet at startup).
	 */
	private async resolveWorkspaceScope(workspaceId: string): Promise<PrCommentAutomationWorkspaceScope | null> {
		const managed = this.deps.listManagedWorkspaces().find((scope) => scope.workspaceId === workspaceId);
		if (managed) {
			return managed;
		}
		const resolver = this.deps.resolveWorkspacePathById;
		if (!resolver) {
			return null;
		}
		const workspacePath = await resolver(workspaceId).catch(() => null);
		return workspacePath ? { workspaceId, workspacePath } : null;
	}

	private async reconcilePublicationCaptures(): Promise<void> {
		const records = await listPrTrackingRecords();
		for (const record of records) {
			const pending = record.commentAutomation.publication.pending;
			if (pending.length === 0) {
				continue;
			}
			const newIdentities: PrPublishedIdentity[] = [];
			const dropped = new Set<string>();
			const uncertainties = new Map<string, string>();
			for (const entry of pending) {
				let resolution: ReturnType<typeof resolvePublicationOutput> | null = null;
				let spuriousEdit = false;
				const scope = await this.resolveWorkspaceScope(entry.workspaceId);
				if (scope) {
					try {
						const sessionService = await this.deps.getClineTaskSessionService(scope);
						const messages = await sessionService.loadTaskSessionMessages(entry.taskId);
						const toolResult = messages.find(
							(message) =>
								message.meta?.toolCallId === entry.captureId && message.meta?.hookEventName === "tool_call_end",
						);
						if (toolResult) {
							// Restart recovery: re-run the same resolution against the
							// transcript. The `tool_call_end` message content carries the
							// original tool input and result, so the original commands
							// (endpoint, kind, `--jq` filter) are evidence scoped to this
							// capture's own tool call — never a wider transcript scan.
							const transcript = parseTranscriptToolCall(toolResult.content);
							const operations = transcript
								? detectPublicationOperations(extractCommandStrings(transcript.input))
								: [];
							if (transcript !== null && operations.length > 0) {
								resolution = resolvePublicationOutput({
									operations,
									target: entry.target,
									output: transcript.output,
									error: transcript.error,
								});
							} else if (
								transcript !== null &&
								isEditOnlyPublicationActivity(extractCommandStrings(transcript.input))
							) {
								// The original command only edited existing feedback:
								// it created no new feedback identity, so a pre-fix
								// capture for it is spurious. Clear it without
								// registering any identity (the edited item is never
								// claimed as implementation-published).
								spuriousEdit = true;
							} else {
								// Older records, or a transcript that does not carry the
								// original command: plain-text scan with the multi-object
								// guard.
								resolution = resolvePublicationOutput({
									operations: [
										{
											operation: entry.operation,
											kind: entry.kind,
											explicitRepository: null,
											explicitNumber: null,
											fragment: "",
											bareIdOutput: false,
										},
									],
									target: entry.target,
									output: toolResult.content,
									error: null,
								});
							}
						}
					} catch {
						// Transcript unavailable: fall through to uncertainty.
					}
				}
				if (spuriousEdit) {
					dropped.add(entry.captureId);
				} else if (resolution?.status === "published") {
					newIdentities.push(...resolution.identities);
					dropped.add(entry.captureId);
				} else if (resolution?.status === "failed") {
					dropped.add(entry.captureId);
				} else {
					uncertainties.set(
						entry.captureId,
						entry.uncertainReason ?? `Capture was interrupted; the published identity could not be confirmed.`,
					);
				}
			}
			if (dropped.size === 0 && uncertainties.size === 0) {
				continue;
			}
			await upsertPrTrackingRecord(
				record.canonicalPrKey,
				{ accessScopeId: record.accessScopeId, pr: record.pr },
				(current) => {
					const automation = current.commentAutomation;
					const published = [...automation.publication.published];
					const seen = new Set(published.map(prPublishedIdentityKey));
					for (const identity of newIdentities) {
						const identityKey = prPublishedIdentityKey(identity);
						if (!seen.has(identityKey)) {
							published.push(identity);
							seen.add(identityKey);
						}
					}
					const nextPending = automation.publication.pending
						.filter((entry) => !dropped.has(entry.captureId))
						.map((entry) => {
							const reason = uncertainties.get(entry.captureId);
							return reason !== undefined && !entry.uncertain
								? { ...entry, uncertain: true, uncertainReason: reason }
								: entry;
						});
					const changed =
						published.length !== automation.publication.published.length ||
						nextPending.length !== automation.publication.pending.length ||
						nextPending.some((entry, index) => {
							const original = automation.publication.pending[index];
							return original === undefined || original.uncertain !== entry.uncertain;
						});
					if (!changed) {
						return current;
					}
					return {
						...current,
						revision: current.revision + 1,
						commentAutomation: {
							...automation,
							...(newIdentities.length > 0
								? {
										pendingFeedbackFingerprint: null,
										pendingCount: null,
										debounceDeadline: null,
										firstPendingAt: null,
										dispatchHold: null,
									}
								: {}),
							publication: { published, pending: nextPending },
						},
					};
				},
			);
		}
	}

	/**
	 * Restart reconciliation: a queued intent that was provably never sent is
	 * re-queued (re-validated at its deadline); a dispatched or running
	 * intent whose turn state cannot be established becomes a failed dispatch
	 * that requires an explicit resume. No prompt is ever re-sent here.
	 */
	private async reconcileRestartedDispatches(): Promise<void> {
		const records = await listPrTrackingRecords();
		for (const record of records) {
			if (this.disposed) {
				return;
			}
			const dispatch = record.commentAutomation.dispatch;
			if (
				dispatch === null ||
				(dispatch.status !== "queued" && dispatch.status !== "waiting" && dispatch.status !== "running")
			) {
				continue;
			}

			const owner = record.commentAutomation.repairOwner;
			let sessionState: string | null = null;
			let sessionLastOutputAt: number | null = null;
			let taskExists = false;
			let workspaceStateUnavailable = false;
			let terminalOwnerAtRestart = false;
			if (owner) {
				const workspace = await this.resolveWorkspaceScope(owner.workspaceId);
				if (workspace) {
					const state = await this.deps.loadWorkspaceState(workspace.workspacePath).catch(() => null);
					if (state) {
						terminalOwnerAtRestart =
							(await this.deps.getEffectiveTaskAgentId?.(workspace, owner.taskId).then(
								(agentId) => agentId === "pi" || agentId === "opencode" || agentId === "vibe",
								() => false,
							)) ?? false;
						taskExists = state.board.columns.some((column) =>
							column.cards.some((card) => card.id === owner.taskId),
						);
						// Live resolution: the persisted sessions file alone is not
						// trustworthy evidence of a turn's outcome.
						const session =
							(await this.resolveLiveSessionSummary(
								{
									workspaceId: owner.workspaceId,
									workspacePath: workspace.workspacePath,
									taskId: owner.taskId,
								},
								owner.taskId,
							)) ??
							state.sessions[owner.taskId] ??
							null;
						sessionState = session?.state ?? null;
						sessionLastOutputAt = session?.lastOutputAt ?? null;
					} else {
						// The owner's workspace exists but is not loaded yet:
						// no evidence either way. Leave the dispatch as-is; it
						// reconciles when the workspace loads.
						workspaceStateUnavailable = true;
					}
				}
			}
			if (workspaceStateUnavailable) {
				continue;
			}
			if (dispatch.status === "queued" && dispatch.attemptedAt === null) {
				if (!owner || !taskExists) {
					await upsertPrTrackingRecord(
						record.canonicalPrKey,
						{ accessScopeId: record.accessScopeId, pr: record.pr },
						(current) => {
							const currentDispatch = current.commentAutomation.dispatch;
							if (
								current.revision !== record.revision ||
								currentDispatch === null ||
								currentDispatch.dispatchId !== dispatch.dispatchId
							) {
								return current;
							}
							return {
								...current,
								revision: current.revision + 1,
								commentAutomation: {
									...current.commentAutomation,
									dispatch: {
										...currentDispatch,
										status: "failed",
										error: `The repair owner is unavailable; resume manually.`,
									},
								},
							};
						},
					);
				}
				// Otherwise: keep queued; the deadline pass re-validates.
				continue;
			}
			if (terminalOwnerAtRestart || isTerminalRepairRef(dispatch.turnRef)) {
				// After a restart no exact terminal turn outcome can be proved. Require
				// explicit Resume rather than replaying feedback or guessing success.
				await upsertPrTrackingRecord(
					record.canonicalPrKey,
					{ accessScopeId: record.accessScopeId, pr: record.pr },
					(current) => {
						const active = current.commentAutomation.dispatch;
						if (current.revision !== record.revision || active?.dispatchId !== dispatch.dispatchId)
							return current;
						return {
							...current,
							revision: current.revision + 1,
							commentAutomation: {
								...current.commentAutomation,
								lastDispatchedFeedbackFingerprint:
									active.previousFeedbackFingerprint !== undefined
										? active.previousFeedbackFingerprint
										: current.commentAutomation.lastDispatchedFeedbackFingerprint,
								dispatch: {
									...active,
									status: "failed",
									error: "Terminal repair was interrupted by server restart; inspect GitHub and Resume explicitly.",
								},
							},
						};
					},
				);
				continue;
			}
			if (sessionState === "running" && dispatch.status !== "waiting") {
				continue; // The turn may still be our turn; settle it live.
			}
			// Live post-dispatch evidence settles the dispatch as it actually
			// ended; without it the outcome is unknown.
			const completed =
				dispatch.status !== "waiting" &&
				dispatch.attemptedAt !== null &&
				sessionLastOutputAt !== null &&
				sessionLastOutputAt >= dispatch.attemptedAt &&
				(sessionState === "idle" || sessionState === "awaiting_review");
			await upsertPrTrackingRecord(
				record.canonicalPrKey,
				{ accessScopeId: record.accessScopeId, pr: record.pr },
				(current) => {
					const currentDispatch = current.commentAutomation.dispatch;
					if (
						current.revision !== record.revision ||
						currentDispatch === null ||
						currentDispatch.dispatchId !== dispatch.dispatchId
					) {
						return current;
					}
					return {
						...current,
						revision: current.revision + 1,
						commentAutomation: {
							...current.commentAutomation,
							// The turn provably produced post-attempt output, so
							// the captured batch was dispatched: advance the
							// watermark (and clear the pending-tracking fields,
							// as the post-send upsert does) so the same
							// feedback cannot be requeued after restart.
							...(!completed && currentDispatch.previousFeedbackFingerprint !== undefined
								? { lastDispatchedFeedbackFingerprint: currentDispatch.previousFeedbackFingerprint }
								: {}),
							...(completed
								? {
										pendingFeedbackFingerprint: null,
										pendingCount: null,
										debounceDeadline: null,
										firstPendingAt: null,
										dispatchHold: null,
										lastDispatchedFeedbackFingerprint: currentDispatch.fingerprint,
									}
								: {}),
							dispatch: {
								...currentDispatch,
								status: completed ? "completed" : "failed",
								error: completed
									? null
									: `The comment-handling outcome could not be verified; resume manually.`,
							},
						},
					};
				},
			);
		}
	}

	/** Read-only tracking state for the task detail surface. */
	async getTaskPrTrackingState(
		scope: PrCommentAutomationWorkspaceScope,
		taskId: string,
	): Promise<RuntimeTaskPrTrackingStateResponse> {
		const neutral: RuntimeTaskPrTrackingState = {
			enabled: false,
			supported: true,
			pr: null,
			pendingCount: 0,
			pendingDeadline: null,
			dispatch: null,
			blocker: null,
			resumable: false,
			resumeRequiresAcknowledgment: false,
		};
		const state = await this.deps.loadWorkspaceState(scope.workspacePath);
		const card = state.board.columns.flatMap((column) => column.cards).find((candidate) => candidate.id === taskId);
		if (!card) {
			return { ok: false, error: `Task "${taskId}" not found.`, state: neutral };
		}
		const enabled = card.autoAddressComments === true;
		const prs = (card.pullRequests ?? []).filter(
			(pullRequest) => pullRequest.provider === "github" && pullRequest.host === "github.com",
		);
		// Same effective-agent gate as subscription and dispatch (an unset
		// card agentId inherits the workspace's selected agent, not Cline).
		const supported = enabled && (await this.isSupportedAgentTask(scope, card));
		if (!enabled) {
			return { ok: true, state: { ...neutral, pr: prs[0] ?? null } };
		}
		if (!supported) {
			return {
				ok: true,
				state: {
					...neutral,
					enabled: true,
					supported: false,
					pr: prs[0] ?? null,
					blocker: `Automatic comment handling requires a Cline, Pi, OpenCode, or Vibe task session.`,
				},
			};
		}
		if (prs.length === 0) {
			return {
				ok: true,
				state: {
					...neutral,
					enabled: true,
					blocker: `Link a github.com pull request to enable comment handling.`,
				},
			};
		}
		if (prs.length > 1) {
			return {
				ok: true,
				state: {
					...neutral,
					enabled: true,
					blocker: `Multiple github.com pull requests are linked; keep exactly one for comment handling.`,
				},
			};
		}
		const pr = prs[0];
		const key = getPullRequestIdentityKey(pr);
		const sub = this.subscriptions.get(key);
		const loaded = await loadPrTrackingRecord(key);
		if (loaded.status === "malformed") {
			return {
				ok: true,
				state: {
					...neutral,
					enabled: true,
					pr,
					blocker: `The PR tracking record is malformed; tracking is blocked. ${loaded.error}`,
				},
			};
		}
		if (loaded.status === "missing") {
			return { ok: true, state: { ...neutral, enabled: true, pr, blocker: sub?.pollError ?? null } };
		}
		const record = loaded.record;
		const automation = record.commentAutomation;
		const nowMs = this.nowMs();
		// A stale start-phase capture (result never arrived) surfaces as the
		// same blocker/resume flow as an explicit uncertainty.
		const uncertainEntry = automation.publication.pending.find(
			(entry) => entry.uncertain || this.isCapturePendingStale(entry, nowMs),
		);
		const capturePaused = this.captureBlocked.has(key);
		const dispatch = automation.dispatch;
		const unsent =
			dispatch === null ||
			dispatch.status === "completed" ||
			(dispatch.status === "queued" && dispatch.attemptedAt === null);
		const pending = (automation.pendingCount ?? 0) > 0 && automation.debounceDeadline !== null;
		// A previous admission hold is historical while newer feedback restarts
		// the quiet window. Show the countdown until admission is due again.
		const due = automation.debounceDeadline !== null && nowMs >= automation.debounceDeadline;
		const dispatchHold =
			pending && unsent
				? !sub?.candidates.has(`${scope.workspaceId}/${taskId}`)
					? {
							kind: "not_subscribed" as const,
							message: "Comment handling is not subscribed for this task. Check its lane and runtime workspace.",
							since: automation.firstPendingAt ?? nowMs,
							lastCheckedAt: nowMs,
							retryAt: null,
						}
					: due
						? (automation.dispatchHold ?? null)
						: null
				: null;
		const blocker = capturePaused
			? `Publication capture could not be persisted; automatic comment handling is paused for this pull request.`
			: uncertainEntry
				? (uncertainEntry.uncertainReason ??
					(this.isCapturePendingStale(uncertainEntry, nowMs)
						? STALE_PENDING_CAPTURE_REASON
						: `An implementation comment could not be identified; automatic comment handling is paused.`))
				: automation.autoSendPaused === true
					? RATE_LIMIT_PAUSED_REASON
					: sub !== undefined && sub.candidates.size > 1 && automation.repairOwner === null
						? `Multiple tasks have comment handling enabled for this pull request. Choose one repair owner.`
						: (sub?.pollError ?? null);
		return {
			ok: true,
			state: {
				enabled: true,
				supported: true,
				pr,
				pendingCount: automation.pendingCount ?? 0,
				pendingDeadline: automation.debounceDeadline,
				dispatchHold,
				dispatch: automation.dispatch,
				blocker,
				resumable:
					automation.dispatch?.status === "failed" ||
					automation.autoSendPaused === true ||
					uncertainEntry !== undefined ||
					capturePaused,
				resumeRequiresAcknowledgment: uncertainEntry !== undefined || capturePaused,
			},
		};
	}

	/**
	 * Clears the state an explicit Resume acknowledges: uncertain/stale
	 * capture entries and the rate-limit history (attempts + pause). Called
	 * only after every validation that can fail has passed, so a resume that
	 * fails never clears the pause it was asked to resolve.
	 */
	private async clearResumedCommentAutomation(
		key: string,
		record: RuntimeGitHubPrTrackingRecord,
		nowMs: number,
	): Promise<void> {
		await upsertPrTrackingRecord(key, { accessScopeId: record.accessScopeId, pr: record.pr }, (current) => {
			const currentAutomation = current.commentAutomation;
			if (
				!currentAutomation.autoSendPaused &&
				currentAutomation.autoSendAttempts.length === 0 &&
				!currentAutomation.publication.pending.some(
					(entry) => entry.uncertain || this.isCapturePendingStale(entry, nowMs),
				)
			) {
				return current;
			}
			return {
				...current,
				revision: current.revision + 1,
				commentAutomation: {
					...currentAutomation,
					publication: {
						...currentAutomation.publication,
						pending: currentAutomation.publication.pending.filter(
							(entry) => !(entry.uncertain || this.isCapturePendingStale(entry, nowMs)),
						),
					},
					autoSendAttempts: [],
					autoSendPaused: false,
				},
			};
		});
		this.captureBlocked.delete(key);
	}

	/**
	 * Explicit "Resume comment handling": allowed for a failed dispatch, a
	 * tripped safety-cap pause, or an unresolved capture uncertainty (the
	 * last two require nothing else; an uncertain capture additionally
	 * requires explicit acknowledgment). Rechecks PR open state and scope
	 * with a fresh read, and dispatches exactly one new instruction when a
	 * failed dispatch is involved; `dispatched` reports whether it was
	 * actually sent. Fingerprint history is retained; the rate-limit history
	 * is reset by this explicit action only.
	 */
	async resumeCommentHandling(
		scope: PrCommentAutomationWorkspaceScope,
		taskId: string,
		options: { acknowledgeCaptureUncertainty?: boolean } = {},
	): Promise<RuntimeTaskPrCommentResumeResponse> {
		const state = await this.deps.loadWorkspaceState(scope.workspacePath);
		const card = state.board.columns.flatMap((column) => column.cards).find((candidate) => candidate.id === taskId);
		if (!card || card.autoAddressComments !== true) {
			return { ok: false, error: `Comment handling is not enabled for this task.`, dispatched: false };
		}
		const prs = (card.pullRequests ?? []).filter(
			(pullRequest) => pullRequest.provider === "github" && pullRequest.host === "github.com",
		);
		if (prs.length !== 1) {
			return {
				ok: false,
				error: `Exactly one github.com pull request must be linked to resume.`,
				dispatched: false,
			};
		}
		const pr = prs[0];
		const key = getPullRequestIdentityKey(pr);
		const loaded = await loadPrTrackingRecord(key);
		if (loaded.status !== "ok") {
			return { ok: false, error: `The PR tracking record is unavailable.`, dispatched: false };
		}
		const nowMs = this.nowMs();
		let record = loaded.record;
		let refreshed: { accessScopeId: string; snapshot: GitHubPrSnapshot } | undefined;
		if (
			record.commentAutomation.publication.pending.some(
				(entry) => entry.evidence && (entry.uncertain || this.isCapturePendingStale(entry, nowMs)),
			)
		) {
			// The normal poll retries transient failures. Leave the blocker in
			// place if this opportunistic read cannot confirm the publication.
			try {
				const accessScopeId = await this.deps.getGitHubAccessScopeId();
				if (record.accessScopeId === accessScopeId) {
					const snapshot = await this.deps.ghClient.fetchSnapshot(pr, scope.workspacePath, accessScopeId);
					refreshed = { accessScopeId, snapshot };
					if (snapshot.complete && snapshot.prState === "open") {
						record = await upsertPrTrackingRecord(key, { accessScopeId, pr }, (current) => {
							if (current.accessScopeId !== accessScopeId) return current;
							const next = recoverPublicationIdentities(current, snapshot.events, nowMs);
							return next === current ? current : { ...next, revision: current.revision + 1 };
						});
					}
				}
			} catch {
				// Fall through to the existing uncertainty acknowledgement.
			}
		}
		const automation = record.commentAutomation;
		const hasFailedDispatch = automation.dispatch?.status === "failed";
		const ratePaused = automation.autoSendPaused === true;
		// A stale start-phase capture follows the same acknowledgment flow.
		const uncertainEntry = automation.publication.pending.find(
			(entry) => entry.uncertain || this.isCapturePendingStale(entry, nowMs),
		);
		// An unpersisted capture is surfaced as resumable (with
		// acknowledgment) by getTaskPrTrackingState; Resume must accept it.
		const capturePaused = this.captureBlocked.has(key);
		const captureUnresolved = uncertainEntry !== undefined || capturePaused;
		if (!hasFailedDispatch && !ratePaused && !captureUnresolved) {
			if (record.revision !== loaded.record.revision) {
				const sub = this.subscriptions.get(key);
				if (sub) sub.nextPollAt = 0;
				return { ok: true, dispatched: false };
			}
			return { ok: false, error: `There is nothing to resume.`, dispatched: false };
		}
		if (captureUnresolved && options.acknowledgeCaptureUncertainty !== true) {
			return {
				ok: false,
				error: `Publication capture is unresolved: an unidentified implementation comment could retrigger comment handling. Resume with acknowledgment to accept that risk.`,
				dispatched: false,
			};
		}
		if (!hasFailedDispatch) {
			// A pause-only resume resolves the acknowledged pause; normal
			// scheduling continues from the next poll once feedback is pending.
			await this.clearResumedCommentAutomation(key, record, nowMs);
			return { ok: true, dispatched: false };
		}
		// Re-check the PR and GitHub reachability BEFORE clearing the pause a
		// failed-dispatch Resume resolves: a resume that cannot proceed must
		// leave the pause intact.
		if (automation.repairOwner?.taskId !== taskId) {
			return { ok: false, error: `This task is not the current repair owner.`, dispatched: false };
		}
		let accessScopeId: string;
		try {
			accessScopeId = refreshed?.accessScopeId ?? (await this.deps.getGitHubAccessScopeId());
		} catch (error) {
			return { ok: false, error: error instanceof Error ? error.message : String(error), dispatched: false };
		}
		const snapshot =
			refreshed?.snapshot ?? (await this.deps.ghClient.fetchSnapshot(pr, scope.workspacePath, accessScopeId));
		if (!snapshot.complete) {
			return {
				ok: false,
				error: snapshot.error ?? snapshot.authError ?? "Cannot reach GitHub right now; try again.",
				dispatched: false,
			};
		}
		if (snapshot.prState !== "open") {
			return { ok: false, error: `The pull request is no longer open.`, dispatched: false };
		}
		const pending = findPrFeedbackPendingEvents(
			excludePublishedEvents(snapshot.events, automation.publication.published),
			automation.lastDispatchedFeedbackFingerprint,
		);
		// Explicit user Resume: clear the acknowledged capture uncertainty and
		// reset the rate-limit history, so a failed-dispatch Resume is not
		// immediately re-paused by the cap. This is the explicit
		// acknowledgment itself, never a silent bypass.
		await this.clearResumedCommentAutomation(key, record, nowMs);
		if (pending.length === 0) {
			// Nothing left to address: close the failure, keep the history.
			const identity = { accessScopeId: record.accessScopeId, pr: record.pr };
			await upsertPrTrackingRecord(key, identity, (current) => {
				const currentDispatch = current.commentAutomation.dispatch;
				if (currentDispatch === null || currentDispatch.status !== "failed") {
					return current;
				}
				return {
					...current,
					revision: current.revision + 1,
					commentAutomation: {
						...current.commentAutomation,
						pendingFeedbackFingerprint: null,
						pendingCount: null,
						debounceDeadline: null,
						firstPendingAt: null,
						dispatchHold: null,
						dispatch: { ...currentDispatch, status: "completed" },
					},
				};
			});
			return { ok: true, dispatched: false };
		}
		// The failed turn's own send window holds a pushed head and a published
		// reply: the turn demonstrably handled the batch it carried (the
		// instruction contract makes a posted reply a handling act, even for a
		// disagreement). Advance the watermark to exactly the aggregate that
		// dispatch captured and close the failure, so Resume never re-dispatches
		// the same feedback; anything that arrived since stays pending for the
		// next scheduled batch. Without this proof the retry below is the path.
		const failedDispatch = automation.dispatch;
		if (
			failedDispatch !== null &&
			failedDispatch.status === "failed" &&
			failedDispatch.attemptedAt !== null &&
			failedDispatch.baseHeadSha != null &&
			failedDispatch.baselinePublishedCount !== undefined &&
			snapshot.headSha != null &&
			snapshot.headSha !== failedDispatch.baseHeadSha &&
			automation.publication.published.length > failedDispatch.baselinePublishedCount
		) {
			const identity = { accessScopeId: record.accessScopeId, pr: record.pr };
			await upsertPrTrackingRecord(key, identity, (current) => {
				const currentDispatch = current.commentAutomation.dispatch;
				if (currentDispatch === null || currentDispatch.status !== "failed") {
					return current;
				}
				return {
					...current,
					revision: current.revision + 1,
					commentAutomation: {
						...current.commentAutomation,
						lastDispatchedFeedbackFingerprint: currentDispatch.fingerprint,
						pendingFeedbackFingerprint: null,
						pendingCount: null,
						debounceDeadline: null,
						firstPendingAt: null,
						dispatchHold: null,
						dispatch: { ...currentDispatch, status: "completed", error: null },
					},
				};
			});
			return { ok: true, dispatched: false };
		}
		if (!this.subscriptions.has(key)) {
			await this.refreshWorkspace(scope);
		}
		const sub = this.subscriptions.get(key);
		const candidate = sub?.candidates.get(`${scope.workspaceId}/${taskId}`);
		if (!sub || !candidate) {
			return { ok: false, error: `Comment handling is not currently enabled for this task.`, dispatched: false };
		}
		try {
			const clineTaskSessionService = await this.deps.getClineTaskSessionService(candidate);
			const terminalManager = await this.deps.getTerminalManager(candidate);
			if (isTaskWriterActive(taskId, { clineTaskSessionService, terminalManager })) {
				return { ok: false, error: `The task agent is active; try again when it is idle.`, dispatched: false };
			}
		} catch (error) {
			return { ok: false, error: error instanceof Error ? error.message : String(error), dispatched: false };
		}
		const owner = automation.repairOwner;
		if (!owner) {
			return { ok: false, error: `The repair owner is unavailable.`, dispatched: false };
		}
		// The replacement turn is tracked as a retry of the failed dispatch it
		// replaces, so the retry relationship is durable and inspectable.
		const outcome = await this.executeDispatch(
			sub,
			owner,
			candidate,
			record.accessScopeId,
			snapshot,
			nowMs,
			failedDispatch?.dispatchId,
		);
		if (outcome.status === "held") {
			return { ok: false, error: outcome.reason, dispatched: false };
		}
		return { ok: true, dispatched: outcome.status === "sent" };
	}
}

export function createPrCommentAutomationService(
	deps: PrCommentAutomationServiceDependencies,
): PrCommentAutomationService {
	return new PrCommentAutomationService(deps);
}
