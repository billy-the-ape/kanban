import { z } from "zod";
import { resolveTaskTitle } from "./task-title.js";

export const runtimeWorkspaceFileStatusSchema = z.enum([
	"modified",
	"added",
	"deleted",
	"renamed",
	"copied",
	"untracked",
	"unknown",
]);
export type RuntimeWorkspaceFileStatus = z.infer<typeof runtimeWorkspaceFileStatusSchema>;

export const runtimeWorkspaceFileChangeSchema = z.object({
	path: z.string(),
	previousPath: z.string().optional(),
	status: runtimeWorkspaceFileStatusSchema,
	additions: z.number(),
	deletions: z.number(),
	oldText: z.string().nullable(),
	newText: z.string().nullable(),
	previewUnavailable: z.enum(["binary", "too_large", "unavailable"]).optional(),
});
export type RuntimeWorkspaceFileChange = z.infer<typeof runtimeWorkspaceFileChangeSchema>;

export const runtimeWorkspaceChangesRequestSchema = z.object({
	taskId: z.string(),
	baseRef: z.string(),
	mode: z.enum(["working_copy", "last_turn"]).optional(),
	pageOffset: z.number().int().nonnegative().optional(),
	filePath: z.string().min(1).max(4096).optional(),
});
export type RuntimeWorkspaceChangesRequest = z.infer<typeof runtimeWorkspaceChangesRequestSchema>;

export const runtimeWorkspaceChangesModeSchema = z.enum(["working_copy", "last_turn"]);
export type RuntimeWorkspaceChangesMode = z.infer<typeof runtimeWorkspaceChangesModeSchema>;

export const runtimeWorkspaceChangesResponseSchema = z.object({
	repoRoot: z.string(),
	generatedAt: z.number(),
	files: z.array(runtimeWorkspaceFileChangeSchema),
	page: z.object({ offset: z.number(), size: z.number(), total: z.number() }).optional(),
});
export type RuntimeWorkspaceChangesResponse = z.infer<typeof runtimeWorkspaceChangesResponseSchema>;

export const runtimeWorkspaceFileSearchRequestSchema = z.object({
	query: z.string(),
	limit: z.number().int().positive().optional(),
});
export type RuntimeWorkspaceFileSearchRequest = z.infer<typeof runtimeWorkspaceFileSearchRequestSchema>;

export const runtimeWorkspaceFileSearchMatchSchema = z.object({
	path: z.string(),
	name: z.string(),
	changed: z.boolean(),
});
export type RuntimeWorkspaceFileSearchMatch = z.infer<typeof runtimeWorkspaceFileSearchMatchSchema>;

export const runtimeWorkspaceFileSearchResponseSchema = z.object({
	query: z.string(),
	files: z.array(runtimeWorkspaceFileSearchMatchSchema),
});
export type RuntimeWorkspaceFileSearchResponse = z.infer<typeof runtimeWorkspaceFileSearchResponseSchema>;

export const runtimeSlashCommandSchema = z.object({
	name: z.string(),
	instructions: z.string(),
	description: z.string().optional(),
});
export type RuntimeSlashCommand = z.infer<typeof runtimeSlashCommandSchema>;

export const runtimeSlashCommandsResponseSchema = z.object({
	commands: z.array(runtimeSlashCommandSchema),
});
export type RuntimeSlashCommandsResponse = z.infer<typeof runtimeSlashCommandsResponseSchema>;

export const runtimeAgentIdSchema = z.enum([
	"claude",
	"codex",
	"gemini",
	"opencode",
	"droid",
	"kiro",
	// AA-P1: Pi (`pi` CLI from @earendil-works/pi-coding-agent).
	"pi",
	// Mistral Vibe's `vibe` CLI (mistral-vibe package).
	"vibe",
	"cline",
]);
export type RuntimeAgentId = z.infer<typeof runtimeAgentIdSchema>;

// Board columns are split into a distinct "done" column (completed work,
// workspace retained) and a "trash" column (discarded work, safety-gated
// cleanup). Legacy persisted boards that only have a "trash" column are
// migrated by workspace-state normalization (trash cards -> done).
const runtimeBoardColumnIdEnum = z.enum(["backlog", "in_progress", "review", "done", "trash"]);
export const runtimeBoardColumnIdSchema = runtimeBoardColumnIdEnum;
export type RuntimeBoardColumnId = z.infer<typeof runtimeBoardColumnIdEnum>;

const runtimeTaskAutoReviewModeEnum = z.enum(["commit", "pr"]);
export const runtimeTaskAutoReviewModeSchema = z.preprocess(
	(val) => (val === "move_to_trash" || val === "move_to_done" ? "commit" : val),
	runtimeTaskAutoReviewModeEnum,
);
export type RuntimeTaskAutoReviewMode = z.infer<typeof runtimeTaskAutoReviewModeEnum>;

// ── AUTOREV-01: PR auto-review settings contracts ──────────────────────────
//
// Server-owned data contracts for PR auto-review. This phase adds persistence
// and API schemas only — no worker launch, no GitHub writes. The rollout
// switch defaults to "off"; per-card auto-review defaults on but nothing
// schedules or publishes while the mode is off or dry-run.

/** Server-level rollout/kill switch for PR auto-review. Default: "off". */
export const runtimeAutoReviewRolloutModeSchema = z.enum(["off", "dry-run", "active"]);
export type RuntimeAutoReviewRolloutMode = z.infer<typeof runtimeAutoReviewRolloutModeSchema>;

/** Default max review/repair iterations (shared budget within an activated episode). */
export const AUTO_REVIEW_DEFAULT_MAX_ITERATIONS = 8;
/** Server-enforced maximum for auto-review iteration limits. */
export const AUTO_REVIEW_MAX_ITERATIONS_LIMIT = 64;

/** Iteration limit schema: positive integer, 1–64. */
export const runtimeAutoReviewMaxIterationsSchema = z.number().int().min(1).max(AUTO_REVIEW_MAX_ITERATIONS_LIMIT);
export type RuntimeAutoReviewMaxIterations = z.infer<typeof runtimeAutoReviewMaxIterationsSchema>;

/**
 * Reviewer harness catalog entry. A harness is "available" only when its
 * binary is installed, its adapter is launch-supported, and its read-only
 * capabilities have been audited. Task-agent autonomous/write flags are
 * NEVER reviewer capabilities.
 */
export const runtimeReviewHarnessCapabilitySchema = z.enum([
	"read-only-diff",
	"exact-head-file-read",
	"bounded-output",
	"structured-verdict",
]);
export type RuntimeReviewHarnessCapability = z.infer<typeof runtimeReviewHarnessCapabilitySchema>;

export const runtimeReviewHarnessCatalogEntrySchema = z.object({
	id: z.string().min(1),
	label: z.string().min(1),
	binary: z.string().min(1),
	/** Whether the binary is installed and the adapter is launch-supported. */
	available: z.boolean(),
	/** Audited read-only reviewer capabilities. Empty when not audited. */
	capabilities: z.array(runtimeReviewHarnessCapabilitySchema),
	/** Human-readable blocker when unavailable (install, adapter, or audit). */
	blocker: z.string().nullable(),
});
export type RuntimeReviewHarnessCatalogEntry = z.infer<typeof runtimeReviewHarnessCatalogEntrySchema>;

export const runtimeReviewHarnessCatalogSchema = z.object({
	harnesses: z.array(runtimeReviewHarnessCatalogEntrySchema),
});
export type RuntimeReviewHarnessCatalog = z.infer<typeof runtimeReviewHarnessCatalogSchema>;

/**
 * Effective auto-review settings resolved server-side at launch:
 * explicit task override → explicit global override → selected task agent harness.
 */
export const runtimeAutoReviewEffectiveSettingsSchema = z.object({
	enabled: z.boolean(),
	harnessId: z.string().nullable(),
	harnessAvailable: z.boolean(),
	harnessBlocker: z.string().nullable(),
	maxIterations: runtimeAutoReviewMaxIterationsSchema,
	canApprove: z.boolean(),
	promptTemplate: z.string(),
	rolloutMode: runtimeAutoReviewRolloutModeSchema,
});
export type RuntimeAutoReviewEffectiveSettings = z.infer<typeof runtimeAutoReviewEffectiveSettingsSchema>;

export const runtimeClineReasoningEffortSchema = z.enum(["low", "medium", "high", "xhigh"]);
export type RuntimeClineReasoningEffort = z.infer<typeof runtimeClineReasoningEffortSchema>;
export const runtimeTaskClineSettingsSchema = z.object({
	providerId: z.string().optional(),
	modelId: z.string().optional(),
	reasoningEffort: runtimeClineReasoningEffortSchema.optional(),
});
export type RuntimeTaskClineSettings = z.infer<typeof runtimeTaskClineSettingsSchema>;
export const runtimeTaskImageSchema = z.object({
	id: z.string(),
	data: z.string(),
	mimeType: z.string(),
	name: z.string().optional(),
});
export type RuntimeTaskImage = z.infer<typeof runtimeTaskImageSchema>;

const runtimeLegacyTaskClineReasoningEffortSchema = z.enum(["default", "low", "medium", "high", "xhigh"]);

function normalizeRuntimeTaskClineSettings(input: {
	clineSettings?: RuntimeTaskClineSettings;
	clineProviderId?: string;
	clineModelId?: string;
	clineReasoningEffort?: z.infer<typeof runtimeLegacyTaskClineReasoningEffortSchema>;
}): RuntimeTaskClineSettings | undefined {
	if (input.clineSettings !== undefined) {
		return input.clineSettings;
	}
	const providerId = input.clineProviderId?.trim();
	const modelId = input.clineModelId?.trim();
	if (!providerId && !modelId && input.clineReasoningEffort === undefined) {
		return undefined;
	}
	return {
		...(providerId ? { providerId } : {}),
		...(modelId ? { modelId } : {}),
		...(input.clineReasoningEffort && input.clineReasoningEffort !== "default"
			? { reasoningEffort: input.clineReasoningEffort }
			: {}),
	};
}

export const runtimeTaskPullRequestProviderSchema = z.enum(["github", "gitlab", "bitbucket"]);
export type RuntimeTaskPullRequestProvider = z.infer<typeof runtimeTaskPullRequestProviderSchema>;

export const runtimeTaskPullRequestSourceSchema = z.enum(["agent_tool", "delivery", "manual", "branch_lookup"]);
export type RuntimeTaskPullRequestSource = z.infer<typeof runtimeTaskPullRequestSourceSchema>;

/**
 * A pull request linked to a task card. Recorded by the runtime (tool-call
 * detection, deterministic delivery, branch lookup) or added manually; the
 * card-level `pullRequests` array is server-owned (see workspace-state save).
 */
export const runtimeTaskPullRequestSchema = z.object({
	provider: runtimeTaskPullRequestProviderSchema,
	/** "github.com", or a GHE / self-hosted GitLab host (lowercase). */
	host: z.string(),
	/** "owner/repo" (GitLab may be "group/subgroup/repo"). */
	repository: z.string(),
	number: z.number().int().positive(),
	/** Canonical URL produced by the shared parser, never raw agent text. */
	url: z.string(),
	source: runtimeTaskPullRequestSourceSchema,
	/** First time Kanban recorded this link. */
	createdAt: z.number(),
	// Optional snapshot; may be stale. Populated by delivery/branch lookup/refresh only.
	title: z.string().optional(),
	state: z.enum(["open", "closed", "merged", "draft"]).optional(),
	stateCheckedAt: z.number().optional(),
	/**
	 * PRLINK-6: last time Kanban successfully observed this PR (capture,
	 * delivery, branch lookup, manual re-add, or a successful provider
	 * metadata read). Throttled to at most one advance per 10 minutes; it is
	 * an observation timestamp, not proof of state freshness. Missing on old
	 * cards (display falls back to `createdAt`).
	 */
	lastSeenAt: z.number().nonnegative().optional(),
	/**
	 * PRLINK-6: explicit display-only primary. Never authorizes automation
	 * (the Automation PR is `selectedAutomationPrKey`, selected separately).
	 * At most one entry should carry this flag; malformed older data with
	 * several is resolved deterministically and the next primary mutation
	 * clears the extras.
	 */
	isPrimary: z.boolean().optional(),
	/**
	 * PRLINK-9: provider detail projected from a metadata refresh (same read
	 * as title/state — no extra fetch). Optional so older cards keep
	 * validating and the UI hides anything absent.
	 */
	headSha: z.string().optional(),
	additions: z.number().int().nonnegative().optional(),
	deletions: z.number().int().nonnegative().optional(),
	changedFiles: z.number().int().nonnegative().optional(),
	commits: z.number().int().nonnegative().optional(),
	comments: z.number().int().nonnegative().optional(),
	reviewComments: z.number().int().nonnegative().optional(),
	/** Provider-side PR creation time (epoch ms). */
	openedAt: z.number().nonnegative().optional(),
	/** Provider-side PR last-update time (epoch ms). */
	updatedAt: z.number().nonnegative().optional(),
	labels: z.array(z.string()).optional(),
	mergeableState: z.string().optional(),
	requestedReviewers: z.array(z.string()).optional(),
});
export type RuntimeTaskPullRequest = z.infer<typeof runtimeTaskPullRequestSchema>;

// PRLINK-5: manual PR link management. The server re-parses the URL with the
// strict shared parser and is authoritative; raw client text is never stored.
export const runtimeTaskPullRequestLinkRequestSchema = z.object({
	taskId: z.string(),
	url: z.string().min(1).max(2048),
});
export type RuntimeTaskPullRequestLinkRequest = z.infer<typeof runtimeTaskPullRequestLinkRequestSchema>;

export const runtimeTaskPullRequestLinkResponseSchema = z.object({
	ok: z.boolean(),
	error: z.string().optional(),
	/** The recorded entry (re-read from the board) or the existing identical one; null for remove / not-found. */
	pullRequest: runtimeTaskPullRequestSchema.nullable(),
});
export type RuntimeTaskPullRequestLinkResponse = z.infer<typeof runtimeTaskPullRequestLinkResponseSchema>;

// PRLINK-6: explicit display-only primary. `url: null` clears all explicit
// primary flags; the response reuses the link-response shape (the selected
// entry re-read from the board, or null when cleared).
export const runtimeTaskPullRequestPrimaryRequestSchema = z.object({
	taskId: z.string(),
	url: z.string().min(1).max(2048).nullable(),
});
export type RuntimeTaskPullRequestPrimaryRequest = z.infer<typeof runtimeTaskPullRequestPrimaryRequestSchema>;

export const runtimeTaskPullRequestsRefreshRequestSchema = z.object({
	taskId: z.string(),
});
export type RuntimeTaskPullRequestsRefreshRequest = z.infer<typeof runtimeTaskPullRequestsRefreshRequestSchema>;

/**
 * Why a branch lookup produced its result. Set on ok refresh responses so the
 * explicit Refresh action can toast it; the automatic review-entry lookup
 * ignores it.
 */
export const runtimeTaskPullRequestRefreshReasonSchema = z.enum([
	"no_task",
	"no_worktree",
	"no_remote",
	"no_branch",
	"no_gh",
	"gh_failed",
	"none_found",
	"unchanged",
	"updated",
	"failed",
]);
export type RuntimeTaskPullRequestRefreshReason = z.infer<typeof runtimeTaskPullRequestRefreshReasonSchema>;

export const runtimeTaskPullRequestsRefreshResponseSchema = z.object({
	ok: z.boolean(),
	/** Number of PR entries that changed (added or snapshot-updated). */
	updated: z.number().int().nonnegative(),
	/** Present on ok responses; drives the explicit Refresh toast. */
	reason: runtimeTaskPullRequestRefreshReasonSchema.optional(),
	error: z.string().optional(),
});
export type RuntimeTaskPullRequestsRefreshResponse = z.infer<typeof runtimeTaskPullRequestsRefreshResponseSchema>;

// PRLINK-9: provider-aware metadata refresh of already-linked PRs. The
// current `refreshTaskPullRequests` only lists PRs for the task's current
// branch; these routes refresh the stored links by identity instead.
//
// A single refresh names one link by URL; the linked refresh covers every
// existing link (capped at 20) with at most 4 in-flight reads and a bounded
// overall deadline. Both return per-identity outcomes and an updated count.
export const runtimeTaskPullRequestSingleRefreshRequestSchema = z.object({
	taskId: z.string(),
	url: z.string().min(1).max(2048),
});
export type RuntimeTaskPullRequestSingleRefreshRequest = z.infer<
	typeof runtimeTaskPullRequestSingleRefreshRequestSchema
>;

export const runtimeTaskPullRequestLinkedRefreshRequestSchema = z.object({
	taskId: z.string(),
});
export type RuntimeTaskPullRequestLinkedRefreshRequest = z.infer<
	typeof runtimeTaskPullRequestLinkedRefreshRequestSchema
>;

/**
 * Per-identity outcome of a metadata refresh. `checkedAt` and `error` are
 * set where applicable; errors are sanitized category strings, never raw
 * provider output.
 */
export const runtimeTaskPullRequestRefreshOutcomeSchema = z.object({
	provider: runtimeTaskPullRequestProviderSchema,
	host: z.string(),
	repository: z.string(),
	number: z.number().int().positive(),
	outcome: z.enum(["refreshed", "unsupported", "failed", "unlinked"]),
	checkedAt: z.number().optional(),
	error: z.string().optional(),
});
export type RuntimeTaskPullRequestRefreshOutcome = z.infer<typeof runtimeTaskPullRequestRefreshOutcomeSchema>;

export const runtimeTaskPullRequestRefreshResponseSchema = z.object({
	ok: z.boolean(),
	/** Number of linked entries whose snapshot actually changed. */
	updated: z.number().int().nonnegative(),
	outcomes: z.array(runtimeTaskPullRequestRefreshOutcomeSchema),
	error: z.string().optional(),
});
export type RuntimeTaskPullRequestRefreshResponse = z.infer<typeof runtimeTaskPullRequestRefreshResponseSchema>;

// --- PR comment automation (COMMENT-0) ----------------------------------------

/**
 * Structured dedupe descriptor for an aggregate of eligible PR feedback
 * events. Not a bare string: SHA-256 digest of the sorted event-version
 * tokens, the latest `updatedAt` watermark, and the sorted version tokens at
 * exactly that watermark timestamp. This is compact transport dedupe data,
 * not per-comment fix state (see docs/plans/pr-comment-handling).
 */
export const runtimePrFeedbackFingerprintSchema = z.object({
	digest: z.string(),
	watermark: z.number().int().nonnegative(),
	watermarkTokens: z.array(z.string()),
	/** All current event versions; detects edits older than the timestamp watermark. */
	eventTokens: z.array(z.string()).optional(),
});
export type RuntimePrFeedbackFingerprint = z.infer<typeof runtimePrFeedbackFingerprintSchema>;

export const runtimePrCommentDispatchStatusSchema = z.enum(["queued", "waiting", "running", "completed", "failed"]);
export type RuntimePrCommentDispatchStatus = z.infer<typeof runtimePrCommentDispatchStatusSchema>;

/**
 * One automatic comment follow-up instruction. Describes instruction
 * execution, not proof that every comment was fixed; GitHub and the task
 * transcript hold the substantive outcome.
 */
export const runtimePrCommentDispatchSchema = z.object({
	dispatchId: z.string(),
	/** Epoch ms when the send was provably attempted; null while unsent. */
	attemptedAt: z.number().nullable(),
	/** Eligible feedback aggregate captured at execution; provisional while queued. */
	fingerprint: runtimePrFeedbackFingerprintSchema,
	/** Restore on an unsuccessful admitted turn so explicit Resume can retry its batch. */
	previousFeedbackFingerprint: runtimePrFeedbackFingerprintSchema.nullable().optional(),
	/**
	 * PR head and published-identity count observed when the turn was
	 * authorized. A later head move plus a published identity added since then
	 * proves the turn pushed and replied even when its outcome was recorded as
	 * failed (the #180 sequence), so Resume can clear without re-dispatching.
	 */
	baseHeadSha: z.string().nullable().optional(),
	baselinePublishedCount: z.number().int().nonnegative().optional(),
	/** The failed dispatch this instruction retries when an explicit Resume replaced it. */
	retryOfDispatchId: z.string().optional(),
	/** Ownership revision the instruction was dispatched under. */
	ownerRevision: z.number().int().nonnegative(),
	status: runtimePrCommentDispatchStatusSchema,
	/** Explicit pre-execution blocker, recoverable through Resume. */
	errorCode: z.enum(["git_refresh_blocked", "preparation_failed"]).optional(),
	/** Normal session/turn reference (the accepted chat message id). */
	turnRef: z.string().nullable(),
	error: z.string().nullable(),
});
export type RuntimePrCommentDispatch = z.infer<typeof runtimePrCommentDispatchSchema>;

export const runtimePrCommentOwnerSchema = z.object({
	workspaceId: z.string(),
	taskId: z.string(),
	/** Ownership revision; advanced on assignment/transfer, never reset. */
	revision: z.number().int().nonnegative(),
});
export type RuntimePrCommentOwner = z.infer<typeof runtimePrCommentOwnerSchema>;

/**
 * One implementation-published GitHub feedback identity (kind + numeric
 * database id), namespaced like the feedback event provider ids
 * (`conversation-123`, `inline-123`, `review-123`) and scoped to the
 * record's canonical PR. Publication attribution metadata only — not a
 * ledger of fixes, decisions, or repair outcomes.
 */
export const runtimePrPublishedIdentitySchema = z.object({
	kind: z.enum(["conversation", "inline", "review"]),
	id: z.number().int().positive(),
});
export type RuntimePrPublishedIdentity = z.infer<typeof runtimePrPublishedIdentitySchema>;

/**
 * A publication capture that started but has not been resolved (tool
 * result missing, ambiguous, or interrupted by a restart). Minimal
 * correlation metadata only — no command text, tokens, or bodies.
 */
export const runtimePrPublicationPendingSchema = z.object({
	/** SDK tool call id (or a generated id when the event had none). */
	captureId: z.string(),
	taskId: z.string(),
	workspaceId: z.string(),
	/** Minimal operation label, e.g. "gh pr comment". */
	operation: z.string(),
	kind: z.enum(["conversation", "inline", "review"]),
	/** Resolved target PR when the command made it determinable. */
	target: z
		.object({
			host: z.string(),
			repository: z.string(),
			number: z.number().int().positive(),
		})
		.nullable(),
	startedAt: z.number().int().nonnegative(),
	/** Correlates a missing result with the provider's exact body and reply parent. */
	evidence: z
		.object({
			bodyDigest: z.string().regex(/^[0-9a-f]{64}$/),
			replyToId: z.number().int().positive().nullable(),
		})
		.optional(),
	/** True when the exact identity is unknowable from existing evidence. */
	uncertain: z.boolean(),
	uncertainReason: z.string().nullable(),
});
export type RuntimePrPublicationPending = z.infer<typeof runtimePrPublicationPendingSchema>;

export const runtimePrPublicationAttributionSchema = z.object({
	/** Deduplicated published identities; retained for the PR's lifetime. */
	published: z.array(runtimePrPublishedIdentitySchema).default([]),
	pending: z.array(runtimePrPublicationPendingSchema).default([]),
});
export type RuntimePrPublicationAttribution = z.infer<typeof runtimePrPublicationAttributionSchema>;

/** One durably recorded automatic send attempt (rolling safety cap input). */
export const runtimePrAutoSendAttemptSchema = z.object({
	dispatchId: z.string(),
	attemptedAt: z.number().int().nonnegative(),
});
export type RuntimePrAutoSendAttempt = z.infer<typeof runtimePrAutoSendAttemptSchema>;

export const runtimePrCommentDispatchHoldSchema = z.object({
	kind: z.enum([
		"writer_active",
		"session_unavailable",
		"github_auth",
		"snapshot_incomplete",
		"publication_pending",
		"internal_error",
		"not_subscribed",
	]),
	message: z.string(),
	since: z.number().int().nonnegative(),
	lastCheckedAt: z.number().int().nonnegative(),
	retryAt: z.number().int().nonnegative().nullable(),
});
export type RuntimePrCommentDispatchHold = z.infer<typeof runtimePrCommentDispatchHoldSchema>;

/**
 * Minimal comment automation block in the PR tracking record. No comment
 * bodies, per-item dispositions, batch ledgers, or repair-budget counters
 * are durable fields.
 */
export const runtimePrCommentAutomationSchema = z.object({
	repairOwner: runtimePrCommentOwnerSchema.nullable(),
	pendingFeedbackFingerprint: runtimePrFeedbackFingerprintSchema.nullable(),
	pendingCount: z.number().int().nonnegative().nullable(),
	/** Dispatch due time: 120s after the last feedback change, capped at 600s from firstPendingAt. */
	debounceDeadline: z.number().nullable(),
	firstPendingAt: z.number().nullable(),
	/** Watermark preserved when previously dispatched feedback disappears. */
	lastDispatchedFeedbackFingerprint: runtimePrFeedbackFingerprintSchema.nullable(),
	dispatch: runtimePrCommentDispatchSchema.nullable(),
	/** Last observed pre-send hold; optional for records created before hold diagnostics. */
	dispatchHold: runtimePrCommentDispatchHoldSchema.nullable().optional(),
	/** Implementation-published feedback excluded from automatic handling. */
	publication: runtimePrPublicationAttributionSchema,
	/** Automatic send attempts within the rolling 60-minute safety window. */
	autoSendAttempts: z.array(runtimePrAutoSendAttemptSchema).default([]),
	/** Safety cap tripped; explicit Resume required, never auto-resumed. */
	autoSendPaused: z.boolean().default(false),
});
export type RuntimePrCommentAutomation = z.infer<typeof runtimePrCommentAutomationSchema>;

export const runtimePrTaskBindingSchema = z.object({
	workspaceId: z.string(),
	taskId: z.string(),
	/** Terminal PR observation marker (merged/closed); no further follow-ups. */
	terminal: z.boolean(),
});
export type RuntimePrTaskBinding = z.infer<typeof runtimePrTaskBindingSchema>;

/**
 * Foundation GitHub PR tracking record (schema version 1), keyed by the
 * canonical PR identity. Stored under `<runtimeHome>/pr-tracking/comments/<sha256(key)>.json`
 * and mutated only through revision-checked atomic updates serialized by the
 * single tracking-registry mutex.
 */
export const runtimeGitHubPrTrackingRecordSchema = z.object({
	schemaVersion: z.literal(1),
	revision: z.number().int().nonnegative(),
	canonicalPrKey: z.string(),
	/** Opaque, nonsecret identifier of the active github.com credential context. */
	accessScopeId: z.string(),
	pr: runtimeTaskPullRequestSchema,
	taskBindings: z.array(runtimePrTaskBindingSchema),
	commentAutomation: runtimePrCommentAutomationSchema,
});
export type RuntimeGitHubPrTrackingRecord = z.infer<typeof runtimeGitHubPrTrackingRecordSchema>;

// --- PR comment automation API -------------------------------------------------

export const runtimeTaskPrAutomationSettingsRequestSchema = z.object({
	taskId: z.string(),
	autoAddressComments: z.boolean(),
});
export type RuntimeTaskPrAutomationSettingsRequest = z.infer<typeof runtimeTaskPrAutomationSettingsRequestSchema>;

export const runtimeTaskPrAutomationSettingsResponseSchema = z.object({
	ok: z.boolean(),
	error: z.string().optional(),
	autoAddressComments: z.boolean().optional(),
});
export type RuntimeTaskPrAutomationSettingsResponse = z.infer<typeof runtimeTaskPrAutomationSettingsResponseSchema>;

export const runtimeTaskPrTrackingStateRequestSchema = z.object({
	taskId: z.string(),
});
export type RuntimeTaskPrTrackingStateRequest = z.infer<typeof runtimeTaskPrTrackingStateRequestSchema>;

/**
 * Read-only view of the comment automation state for a task's linked PR:
 * pending count/deadline from the last GitHub snapshot, dispatch status, and
 * any visible blocker. No comment bodies are exposed.
 */
export const runtimeTaskPrTrackingStateSchema = z.object({
	enabled: z.boolean(),
	/** v1: comment automation is native Cline only. */
	supported: z.boolean(),
	pr: runtimeTaskPullRequestSchema.nullable(),
	pendingCount: z.number().int().nonnegative(),
	pendingDeadline: z.number().nullable(),
	dispatchHold: runtimePrCommentDispatchHoldSchema.nullable().optional(),
	dispatch: runtimePrCommentDispatchSchema.nullable(),
	blocker: z.string().nullable(),
	/** A failed dispatch that can be resumed via "Resume comment handling". */
	resumable: z.boolean(),
	/** True when Resume must acknowledge the unresolved capture risk. */
	resumeRequiresAcknowledgment: z.boolean().default(false),
});
export type RuntimeTaskPrTrackingState = z.infer<typeof runtimeTaskPrTrackingStateSchema>;

export const runtimeTaskPrTrackingStateResponseSchema = z.object({
	ok: z.boolean(),
	error: z.string().optional(),
	state: runtimeTaskPrTrackingStateSchema,
});
export type RuntimeTaskPrTrackingStateResponse = z.infer<typeof runtimeTaskPrTrackingStateResponseSchema>;

export const runtimeTaskPrCommentResumeRequestSchema = z.object({
	taskId: z.string(),
	/** Explicitly accept the unresolved publication capture risk. */
	acknowledgeCaptureUncertainty: z.boolean().optional(),
});
export type RuntimeTaskPrCommentResumeRequest = z.infer<typeof runtimeTaskPrCommentResumeRequestSchema>;

export const runtimeTaskPrCommentResumeResponseSchema = z.object({
	ok: z.boolean(),
	error: z.string().optional(),
	/** True when a fresh follow-up instruction was accepted. */
	dispatched: z.boolean(),
});
export type RuntimeTaskPrCommentResumeResponse = z.infer<typeof runtimeTaskPrCommentResumeResponseSchema>;

/** AUTOGIT: the generated git action kinds that can be prompted to an agent. */
export type RuntimeTaskGitActionPromptAction = "commit" | "pr";

/**
 * AUTOGIT: client request to record (or re-record, for manual intent) that a
 * generated auto git-action prompt was sent to the task's session.
 */
export const runtimeTaskGitActionPromptRequestSchema = z.object({
	taskId: z.string(),
	action: z.enum(["commit", "pr"]),
	/** "auto" is set-if-absent (dedupe); "manual" always records the send. */
	intent: z.enum(["manual", "auto"]),
});
export type RuntimeTaskGitActionPromptRequest = z.infer<typeof runtimeTaskGitActionPromptRequestSchema>;

export const runtimeTaskGitActionPromptResponseSchema = z.object({
	ok: z.boolean(),
	status: z.enum(["acquired", "already_sent", "no_task", "not_in_review", "error"]),
});
export type RuntimeTaskGitActionPromptResponse = z.infer<typeof runtimeTaskGitActionPromptResponseSchema>;

/** AUTOGIT: client request to clear a recorded auto git-action prompt (failed send). */
export const runtimeTaskGitActionPromptReleaseRequestSchema = z.object({
	taskId: z.string(),
	action: z.enum(["commit", "pr"]),
});
export type RuntimeTaskGitActionPromptReleaseRequest = z.infer<typeof runtimeTaskGitActionPromptReleaseRequestSchema>;

export const runtimeTaskGitActionPromptReleaseResponseSchema = z.object({
	ok: z.boolean(),
});
export type RuntimeTaskGitActionPromptReleaseResponse = z.infer<typeof runtimeTaskGitActionPromptReleaseResponseSchema>;

/**
 * PCR-2: the durable conflict-repair dispatch record, keyed by head SHA and
 * kept on the task card (deliberately NOT `sentGitActionPrompt`, whose union
 * is `commit | pr` and which is cleared when the card leaves Review: a failed
 * repair must be re-triggerable while a duplicate from a second tab must
 * not be). Set before the send; a later dispatch overwrites it; a second
 * click while `dispatched` for the SAME head is refused. It is never
 * replayed on restart (same rule as comment repair: an accepted prompt is
 * never re-run) — it only explains the state, and a fresh click against the
 * current head is what retries. After a successful push the head SHA
 * changes, so the record naturally no longer matches the next read.
 */
export const runtimeTaskConflictRepairRecordSchema = z.object({
	prKey: z.string(),
	headSha: z.string(),
	dispatchedAt: z.number().int().nonnegative(),
	status: z.enum(["dispatched", "failed"]),
	error: z.string().optional(),
});
export type RuntimeTaskConflictRepairRecord = z.infer<typeof runtimeTaskConflictRepairRecordSchema>;

export const runtimeBoardCardSchema = z
	.object({
		id: z.string(),
		title: z.string().optional(),
		prompt: z.string(),
		startInPlanMode: z.boolean(),
		autoReviewEnabled: z.boolean().optional(),
		autoReviewMode: runtimeTaskAutoReviewModeSchema.optional(),
		images: z.array(runtimeTaskImageSchema).optional(),
		agentId: runtimeAgentIdSchema.optional(),
		clineSettings: runtimeTaskClineSettingsSchema.optional(),
		clineProviderId: z.string().optional(),
		clineModelId: z.string().optional(),
		clineReasoningEffort: runtimeLegacyTaskClineReasoningEffortSchema.optional(),
		baseRef: z.string(),
		/**
		 * UPD-0: whether the start lifecycle refreshes the origin-backed base ref
		 * before creating a fresh task's worktree. Missing values normalize to
		 * true; an explicit false is honored as-is.
		 */
		updateBaseRefBeforeStart: z.boolean().optional(),
		/**
		 * Pull requests linked to this task. Server-owned: the runtime records
		 * links through board mutations and `saveWorkspaceState` restores the
		 * persisted list over any client-supplied value (see workspace-state).
		 */
		pullRequests: z.array(runtimeTaskPullRequestSchema).optional(),
		/**
		 * PRTRACK-1: "Auto address comments" task preference. Optional so old
		 * cards read as false without migration; server-owned (restored over
		 * stale whole-board saves).
		 */
		autoAddressComments: z.boolean().optional(),
		/**
		 * PRTRACK-1: "Auto complete task when PR is merged" task preference.
		 * Optional so old cards read as false without migration; server-owned.
		 */
		autoFinishOnMerge: z.boolean().optional(),
		/**
		 * PRTRACK-1: the one selected Automation PR (canonical PR identity key)
		 * driving both preferences. Absent = unselected (auto-select applies).
		 * Server-owned.
		 */
		selectedAutomationPrKey: z.string().optional(),
		/**
		 * PRTRACK-1: monotonically increasing revision of the server-owned PR
		 * settings block (preferences + selected PR). Absent reads as 0; used
		 * for the dedicated revision-checked settings mutation. Server-owned.
		 */
		settingsRevision: z.number().int().nonnegative().optional(),
		/**
		 * Auto-merge preference. Missing defaults to on; explicit false persists.
		 * Server-owned: execution additionally requires a policy revision bound
		 * by the settings mutation or server subscription reconciliation.
		 */
		autoMergeWhenApproved: z.boolean().optional(),
		/**
		 * AM-1: the repository auto-merge policy revision this opt-in was
		 * armed against. Absent = not armed. Server-owned: a later policy
		 * revision invalidates prior arms (re-arming requires a deliberate
		 * re-enable), and changing or unlinking the selected Automation PR
		 * disarms the setting.
		 */
		armedAutoMergePolicyRevision: z.number().int().nonnegative().optional(),
		/**
		 * AUTOREV-01: "Enable auto review" task preference. Missing defaults to
		 * true (on); explicit false disables. Server-owned: restored over stale
		 * whole-board saves. Distinct from legacy `autoReviewEnabled`/`autoReviewMode`.
		 */
		autoPrReviewEnabled: z.boolean().optional(),
		/**
		 * AUTOREV-01: task-level auto-review harness override. Null/absent means
		 * inherit the global default; a concrete harness id selects it explicitly.
		 * Server-owned. The UI contract: either only inherit + concrete harnesses
		 * are exposed, or a distinct explicit task-agent sentinel is defined.
		 */
		autoReviewHarnessOverride: z.string().nullable().optional(),
		/**
		 * AUTOREV-01: task-level max review/repair iterations override.
		 * Null/absent means inherit the global value. Positive integer 1–64.
		 * Server-owned. Do NOT reuse B-6 reviewPolicy.maxRepairRounds.
		 */
		autoReviewMaxIterationsOverride: runtimeAutoReviewMaxIterationsSchema.nullable().optional(),
		/**
		 * AUTOREV-01: task-level "Reviewer can approve PR" override.
		 * Null/absent means inherit the global value (default false).
		 * Server-owned. Controls only APPROVE submission, never REQUEST_CHANGES/merge.
		 */
		autoReviewCanApproveOverride: z.boolean().nullable().optional(),
		/**
		 * MERGE-1: server-owned marker set when a task is manually reopened
		 * from Done into In Review. While set, the SAME merged PR (the same
		 * merge commit already consumed for the task's binding) must not
		 * immediately send the task back to Done; a later merge (a different
		 * merge commit) completes it again. The marker is cleared when the
		 * task reaches Done or Trash.
		 */
		manualReopenAt: z.number().optional(),
		/**
		 * LASTPROMPT: the latest user-authored task-chat prompt (server-owned).
		 * Display-only: the card's description preview falls back to `prompt`
		 * when this is absent, and `prompt` always remains the original task
		 * description used for startup/review/dispatch/recovery. Optional so
		 * legacy cards keep working without backfill. Written only through the
		 * native chat-send path under the workspace lock, and restored over any
		 * client-supplied value by `saveWorkspaceState` (stale/omitted/forged
		 * values never win; new cards never accept it).
		 */
		lastPrompt: z.string().optional(),
		/**
		 * LASTPROMPT: server-owned acceptance timestamp of `lastPrompt`. Used
		 * to order concurrent accepted sends (an older accepted prompt never
		 * overwrites a newer one, regardless of async completion order).
		 */
		lastPromptAt: z.number().int().nonnegative().optional(),
		/**
		 * AUTOGIT: server-owned dedupe record — a generated auto git-action
		 * prompt (commit or PR) was already delivered to this task's session
		 * during the current review episode. Written only through the
		 * acquire/release mutations under the workspace lock; restored over
		 * any client-supplied value by `saveWorkspaceState` while the card
		 * stays in Review, and cleared automatically once the card leaves
		 * Review (a new episode may prompt again).
		 */
		sentGitActionPrompt: z
			.object({
				action: z.enum(["commit", "pr"]),
				sentAt: z.number().int().nonnegative(),
			})
			.optional(),
		/**
		 * PCR-2: the last explicit conflict-repair dispatch for this task's
		 * Automation PR (server-owned; written only by the repair dispatch
		 * under the workspace lock and restored over any client-supplied value
		 * by `saveWorkspaceState`).
		 */
		conflictRepair: runtimeTaskConflictRepairRecordSchema.optional(),
		createdAt: z.number(),
		updatedAt: z.number(),
	})
	.transform(
		({
			clineProviderId: _legacyProviderId,
			clineModelId: _legacyModelId,
			clineReasoningEffort: _legacyReasoningEffort,
			...card
		}) => {
			const clineSettings = normalizeRuntimeTaskClineSettings({
				clineSettings: card.clineSettings,
				clineProviderId: _legacyProviderId,
				clineModelId: _legacyModelId,
				clineReasoningEffort: _legacyReasoningEffort,
			});
			return {
				...card,
				...(clineSettings !== undefined ? { clineSettings } : {}),
				title: resolveTaskTitle(card.title, card.prompt),
			};
		},
	);
export type RuntimeBoardCard = z.infer<typeof runtimeBoardCardSchema>;

export const runtimeBoardColumnSchema = z.object({
	id: runtimeBoardColumnIdSchema,
	title: z.string(),
	cards: z.array(runtimeBoardCardSchema),
});
export type RuntimeBoardColumn = z.infer<typeof runtimeBoardColumnSchema>;

export const runtimeBoardDependencySchema = z.object({
	id: z.string(),
	fromTaskId: z.string(),
	toTaskId: z.string(),
	createdAt: z.number(),
});
export type RuntimeBoardDependency = z.infer<typeof runtimeBoardDependencySchema>;

export const runtimeBoardDataSchema = z.object({
	columns: z.array(runtimeBoardColumnSchema),
	dependencies: z.array(runtimeBoardDependencySchema).default([]),
});
export type RuntimeBoardData = z.infer<typeof runtimeBoardDataSchema>;

export const runtimeGitRepositoryInfoSchema = z.object({
	currentBranch: z.string().nullable(),
	defaultBranch: z.string().nullable(),
	branches: z.array(z.string()),
});
export type RuntimeGitRepositoryInfo = z.infer<typeof runtimeGitRepositoryInfoSchema>;

export const runtimeGitSyncActionSchema = z.enum(["fetch", "pull", "push"]);
export type RuntimeGitSyncAction = z.infer<typeof runtimeGitSyncActionSchema>;

export const runtimeGitSyncSummarySchema = z.object({
	currentBranch: z.string().nullable(),
	upstreamBranch: z.string().nullable(),
	changedFiles: z.number(),
	additions: z.number(),
	deletions: z.number(),
	aheadCount: z.number(),
	behindCount: z.number(),
});
export type RuntimeGitSyncSummary = z.infer<typeof runtimeGitSyncSummarySchema>;

export const runtimeGitSummaryResponseSchema = z.object({
	ok: z.boolean(),
	summary: runtimeGitSyncSummarySchema,
	error: z.string().optional(),
});
export type RuntimeGitSummaryResponse = z.infer<typeof runtimeGitSummaryResponseSchema>;

export const runtimeGitSyncResponseSchema = z.object({
	ok: z.boolean(),
	action: runtimeGitSyncActionSchema,
	summary: runtimeGitSyncSummarySchema,
	output: z.string(),
	error: z.string().optional(),
});
export type RuntimeGitSyncResponse = z.infer<typeof runtimeGitSyncResponseSchema>;

export const runtimeGitCheckoutRequestSchema = z.object({
	branch: z.string(),
});
export type RuntimeGitCheckoutRequest = z.infer<typeof runtimeGitCheckoutRequestSchema>;

export const runtimeGitCheckoutResponseSchema = z.object({
	ok: z.boolean(),
	branch: z.string(),
	summary: runtimeGitSyncSummarySchema,
	output: z.string(),
	error: z.string().optional(),
});
export type RuntimeGitCheckoutResponse = z.infer<typeof runtimeGitCheckoutResponseSchema>;

export const runtimeGitDiscardResponseSchema = z.object({
	ok: z.boolean(),
	summary: runtimeGitSyncSummarySchema,
	output: z.string(),
	error: z.string().optional(),
});
export type RuntimeGitDiscardResponse = z.infer<typeof runtimeGitDiscardResponseSchema>;

export const runtimeTaskSessionStateSchema = z.enum([
	"idle",
	"running",
	"paused",
	"awaiting_review",
	"failed",
	"interrupted",
]);
export type RuntimeTaskSessionState = z.infer<typeof runtimeTaskSessionStateSchema>;

export const runtimeTaskSessionModeSchema = z.enum(["act", "plan"]);
export type RuntimeTaskSessionMode = z.infer<typeof runtimeTaskSessionModeSchema>;

export const runtimeTaskSessionReviewReasonSchema = z
	.enum(["attention", "exit", "error", "interrupted", "hook"])
	.nullable();
export type RuntimeTaskSessionReviewReason = z.infer<typeof runtimeTaskSessionReviewReasonSchema>;

export const runtimeTaskHookActivitySchema = z.object({
	canReturnToBacklog: z.boolean().optional(),
	queuePosition: z.number().int().positive().nullable().optional(),
	activityText: z.string().nullable().default(null),
	toolName: z.string().nullable().default(null),
	toolInputSummary: z.string().nullable().default(null),
	finalMessage: z.string().nullable().default(null),
	hookEventName: z.string().nullable().default(null),
	notificationType: z.string().nullable().default(null),
	source: z.string().nullable().default(null),
});
export type RuntimeTaskHookActivity = z.infer<typeof runtimeTaskHookActivitySchema>;

export const runtimeTaskTurnCheckpointSchema = z.object({
	turn: z.number().int().positive(),
	ref: z.string(),
	commit: z.string(),
	createdAt: z.number(),
});
export type RuntimeTaskTurnCheckpoint = z.infer<typeof runtimeTaskTurnCheckpointSchema>;

// ── AA-S1: shared agent capability + provenance contracts ───────────────────
//
// The smallest typed capability description these integrations need. Callers
// check capabilities instead of branching on agent ids, so an unsupported
// operation is a useful error rather than a silent fall through to Cline
// behavior. See docs/plans/additional-agents/shared.md.
/**
 * How an agent expresses an interactive mode (plan/review, approval bypass):
 * `cli-flag` = documented command-line switch, `config-file` = generated or
 * user settings file, `prompt` = instructions only (nothing enforced),
 * `none` = unsupported.
 */
export const runtimeAgentModeExpressionSchema = z.enum(["cli-flag", "config-file", "prompt", "none"]);
export type RuntimeAgentModeExpression = z.infer<typeof runtimeAgentModeExpressionSchema>;

export const runtimeAgentCompletionSignalCapabilitySchema = z.enum(["hook", "exit-only"]);
export type RuntimeAgentCompletionSignalCapability = z.infer<typeof runtimeAgentCompletionSignalCapabilitySchema>;

export const runtimeAgentCapabilitiesSchema = z.object({
	/** Renders a usable TUI in the Kanban PTY terminal (presentation only). */
	terminalPresentation: z.boolean(),
	/** Kanban can resume the exact persisted external session, not "the latest one". */
	explicitSessionResume: z.boolean(),
	/** Image attachments actually reach the agent. */
	images: z.boolean(),
	/** Plan/review-style read-only mode. */
	planMode: runtimeAgentModeExpressionSchema,
	/** How an approval-bypass (autonomous) request is expressed, if at all. */
	approvalMode: runtimeAgentModeExpressionSchema,
	/** How a normal end-of-turn is observed. Process exit alone is never completion. */
	completionSignal: runtimeAgentCompletionSignalCapabilitySchema,
	/** Kanban's commit/PR prompts and review gates can drive this agent end to end. */
	automatedDelivery: z.boolean(),
});
export type RuntimeAgentCapabilities = z.infer<typeof runtimeAgentCapabilitiesSchema>;

/** A start/follow-up option that can be requested and may be unsupported. */
export const runtimeAgentLaunchOperationSchema = z.enum([
	"plan-mode",
	"image-attachment",
	"autonomous-mode",
	"explicit-resume",
]);
export type RuntimeAgentLaunchOperation = z.infer<typeof runtimeAgentLaunchOperationSchema>;

/**
 * Where the model actually used by an agent is configured. Cline's Kanban
 * provider settings are never presented as the model source of another agent.
 */
export const runtimeAgentModelSourceSchema = z.enum(["kanban-settings", "agent-native", "unknown"]);
export type RuntimeAgentModelSource = z.infer<typeof runtimeAgentModelSourceSchema>;

export const runtimeAgentModelConfigurationSchema = z.object({
	source: runtimeAgentModelSourceSchema,
	/** Operator-facing locations, `~`-relative when under the home directory. */
	configLocations: z.array(z.string()),
	note: z.string(),
});
export type RuntimeAgentModelConfiguration = z.infer<typeof runtimeAgentModelConfigurationSchema>;

/**
 * AA-S1: launch provenance snapshotted with the task session. Requested and
 * observed settings are distinct facts; unknown values stay null instead of
 * being filled in from another agent's configuration.
 */
export const runtimeTaskLaunchProvenanceSchema = z.object({
	/** Opaque per-launch token; also the hook event ownership token. */
	attemptId: z.string(),
	agentId: runtimeAgentIdSchema.nullable(),
	agentLabel: z.string().nullable(),
	binary: z.string(),
	/** Version observed at launch. Unknown stays null and is never guessed. */
	agentVersion: z.string().nullable(),
	/** Model Kanban asked this agent to use (from launch arguments). */
	requestedModel: z.string().nullable(),
	/** Model the agent itself reported using. Never inferred; unknown stays null. */
	observedModel: z.string().nullable(),
	modelSource: runtimeAgentModelSourceSchema,
	configLocations: z.array(z.string()),
	/**
	 * `sha256:` over the agent id, binary, launch arguments, configuration-shaped
	 * environment values and configuration locations, with machine paths and
	 * per-attempt scopes normalized away. Prompt text is excluded and credentials
	 * contribute nothing, so a plain restart keeps the same fingerprint.
	 */
	configFingerprint: z.string(),
	/**
	 * Fingerprint of this task's previous launch, or null on a first launch. A
	 * relaunch always records it; compare with `configFingerprint` to tell whether
	 * the configuration actually changed.
	 */
	previousConfigFingerprint: z.string().nullable(),
	cwd: z.string(),
	taskId: z.string(),
	workspaceId: z.string().nullable(),
	startedAt: z.number(),
});
export type RuntimeTaskLaunchProvenance = z.infer<typeof runtimeTaskLaunchProvenanceSchema>;

export const runtimeTaskSessionSummarySchema = z.object({
	taskId: z.string(),
	state: runtimeTaskSessionStateSchema,
	mode: runtimeTaskSessionModeSchema.nullable().optional(),
	agentId: runtimeAgentIdSchema.nullable(),
	workspacePath: z.string().nullable(),
	pid: z.number().nullable(),
	startedAt: z.number().nullable(),
	updatedAt: z.number(),
	lastOutputAt: z.number().nullable(),
	reviewReason: runtimeTaskSessionReviewReasonSchema,
	exitCode: z.number().nullable(),
	lastHookAt: z.number().nullable().default(null),
	latestHookActivity: runtimeTaskHookActivitySchema.nullable().default(null),
	warningMessage: z.string().nullable().optional(),
	latestTurnCheckpoint: runtimeTaskTurnCheckpointSchema.nullable().optional(),
	previousTurnCheckpoint: runtimeTaskTurnCheckpointSchema.nullable().optional(),
	/**
	 * AA-S1: ownership token for the current launch attempt, echoed by hook
	 * integrations through the environment. Optional so persisted summaries
	 * from before AA-S1 keep loading; a summary without one cannot reject an
	 * event, only accept it.
	 */
	launchAttemptId: z.string().nullable().optional(),
	/** AA-S1: provenance snapshot of the settings this session was launched with. */
	launchProvenance: runtimeTaskLaunchProvenanceSchema.nullable().optional(),
	/**
	 * The exact external session a later launch should resume. OpenCode reports
	 * it through its plugin; Vibe's adapter mints and records a UUID itself.
	 * A later launch names this conversation instead of whichever session the
	 * CLI touched last. Optional so summaries persisted before these integrations
	 * keep loading.
	 */
	externalSessionId: z.string().nullable().optional(),
});
export type RuntimeTaskSessionSummary = z.infer<typeof runtimeTaskSessionSummarySchema>;

export const runtimeWorkspaceStateResponseSchema = z.object({
	repoPath: z.string(),
	statePath: z.string(),
	git: runtimeGitRepositoryInfoSchema,
	board: runtimeBoardDataSchema,
	sessions: z.record(z.string(), runtimeTaskSessionSummarySchema),
	revision: z.number(),
});
export type RuntimeWorkspaceStateResponse = z.infer<typeof runtimeWorkspaceStateResponseSchema>;

export const runtimeWorkspaceStateSaveRequestSchema = z.object({
	board: runtimeBoardDataSchema,
	sessions: z.record(z.string(), runtimeTaskSessionSummarySchema),
	expectedRevision: z.number().int().nonnegative().optional(),
});
export type RuntimeWorkspaceStateSaveRequest = z.infer<typeof runtimeWorkspaceStateSaveRequestSchema>;

export const runtimeWorkspaceStateConflictResponseSchema = z.object({
	error: z.string(),
	currentRevision: z.number(),
});
export type RuntimeWorkspaceStateConflictResponse = z.infer<typeof runtimeWorkspaceStateConflictResponseSchema>;

export const runtimeWorkspaceStateNotifyResponseSchema = z.object({
	ok: z.boolean(),
});
export type RuntimeWorkspaceStateNotifyResponse = z.infer<typeof runtimeWorkspaceStateNotifyResponseSchema>;

export const runtimeProjectTaskCountsSchema = z.object({
	backlog: z.number(),
	in_progress: z.number(),
	paused: z.number(),
	review: z.number(),
	done: z.number(),
	trash: z.number(),
});
export type RuntimeProjectTaskCounts = z.infer<typeof runtimeProjectTaskCountsSchema>;

export const runtimeProjectSummarySchema = z.object({
	id: z.string(),
	path: z.string(),
	name: z.string(),
	taskCounts: runtimeProjectTaskCountsSchema,
});
export type RuntimeProjectSummary = z.infer<typeof runtimeProjectSummarySchema>;

export const runtimeTaskWorkspaceMetadataSchema = z.object({
	taskId: z.string(),
	path: z.string(),
	exists: z.boolean(),
	baseRef: z.string(),
	branch: z.string().nullable(),
	isDetached: z.boolean(),
	headCommit: z.string().nullable(),
	changedFiles: z.number().nullable(),
	/** Committed net changes from the task baseline; null/absent when not known or checked. */
	hasCommittedChanges: z.boolean().nullable().optional(),
	additions: z.number().nullable(),
	deletions: z.number().nullable(),
	stateVersion: z.number().int().nonnegative(),
});
export type RuntimeTaskWorkspaceMetadata = z.infer<typeof runtimeTaskWorkspaceMetadataSchema>;

export const runtimeWorkspaceMetadataSchema = z.object({
	homeGitSummary: runtimeGitSyncSummarySchema.nullable(),
	homeGitStateVersion: z.number().int().nonnegative(),
	taskWorkspaces: z.array(runtimeTaskWorkspaceMetadataSchema),
});
export type RuntimeWorkspaceMetadata = z.infer<typeof runtimeWorkspaceMetadataSchema>;

export const runtimeClineMcpServerAuthStatusSchema = z.object({
	serverName: z.string(),
	oauthSupported: z.boolean(),
	oauthConfigured: z.boolean(),
	lastError: z.string().nullable(),
	lastAuthenticatedAt: z.number().nullable(),
});
export type RuntimeClineMcpServerAuthStatus = z.infer<typeof runtimeClineMcpServerAuthStatusSchema>;

export const runtimeStateStreamSnapshotMessageSchema = z.object({
	type: z.literal("snapshot"),
	currentProjectId: z.string().nullable(),
	projects: z.array(runtimeProjectSummarySchema),
	workspaceState: runtimeWorkspaceStateResponseSchema.nullable(),
	workspaceMetadata: runtimeWorkspaceMetadataSchema.nullable(),
	clineSessionContextVersion: z.number().int().nonnegative(),
});
export type RuntimeStateStreamSnapshotMessage = z.infer<typeof runtimeStateStreamSnapshotMessageSchema>;

export const runtimeStateStreamWorkspaceStateMessageSchema = z.object({
	type: z.literal("workspace_state_updated"),
	workspaceId: z.string(),
	workspaceState: runtimeWorkspaceStateResponseSchema,
});
export type RuntimeStateStreamWorkspaceStateMessage = z.infer<typeof runtimeStateStreamWorkspaceStateMessageSchema>;

export const runtimeStateStreamTaskSessionsMessageSchema = z.object({
	type: z.literal("task_sessions_updated"),
	workspaceId: z.string(),
	summaries: z.array(runtimeTaskSessionSummarySchema),
});
export type RuntimeStateStreamTaskSessionsMessage = z.infer<typeof runtimeStateStreamTaskSessionsMessageSchema>;

export const runtimeStateStreamProjectsMessageSchema = z.object({
	type: z.literal("projects_updated"),
	currentProjectId: z.string().nullable(),
	projects: z.array(runtimeProjectSummarySchema),
});
export type RuntimeStateStreamProjectsMessage = z.infer<typeof runtimeStateStreamProjectsMessageSchema>;

export const runtimeStateStreamWorkspaceMetadataMessageSchema = z.object({
	type: z.literal("workspace_metadata_updated"),
	workspaceId: z.string(),
	workspaceMetadata: runtimeWorkspaceMetadataSchema,
});
export type RuntimeStateStreamWorkspaceMetadataMessage = z.infer<
	typeof runtimeStateStreamWorkspaceMetadataMessageSchema
>;

export const runtimeStateStreamTaskReadyForReviewMessageSchema = z.object({
	type: z.literal("task_ready_for_review"),
	workspaceId: z.string(),
	taskId: z.string(),
	triggeredAt: z.number(),
});
export type RuntimeStateStreamTaskReadyForReviewMessage = z.infer<
	typeof runtimeStateStreamTaskReadyForReviewMessageSchema
>;

export const runtimeStateStreamTaskChatMessageSchema = z.object({
	type: z.literal("task_chat_message"),
	workspaceId: z.string(),
	taskId: z.string(),
	message: z.lazy(() => runtimeTaskChatMessageSchema),
});
export type RuntimeStateStreamTaskChatMessage = z.infer<typeof runtimeStateStreamTaskChatMessageSchema>;

export const runtimeStateStreamTaskChatClearedMessageSchema = z.object({
	type: z.literal("task_chat_cleared"),
	workspaceId: z.string(),
	taskId: z.string(),
});
export type RuntimeStateStreamTaskChatClearedMessage = z.infer<typeof runtimeStateStreamTaskChatClearedMessageSchema>;

export const runtimeStateStreamMcpAuthUpdatedMessageSchema = z.object({
	type: z.literal("mcp_auth_updated"),
	statuses: z.array(runtimeClineMcpServerAuthStatusSchema),
});
export type RuntimeStateStreamMcpAuthUpdatedMessage = z.infer<typeof runtimeStateStreamMcpAuthUpdatedMessageSchema>;

export const runtimeStateStreamClineSessionContextUpdatedMessageSchema = z.object({
	type: z.literal("cline_session_context_updated"),
	version: z.number().int().nonnegative(),
});
export type RuntimeStateStreamClineSessionContextUpdatedMessage = z.infer<
	typeof runtimeStateStreamClineSessionContextUpdatedMessageSchema
>;

export const runtimeStateStreamErrorMessageSchema = z.object({
	type: z.literal("error"),
	message: z.string(),
});
export type RuntimeStateStreamErrorMessage = z.infer<typeof runtimeStateStreamErrorMessageSchema>;

export const runtimeStateStreamMessageSchema = z.discriminatedUnion("type", [
	runtimeStateStreamSnapshotMessageSchema,
	runtimeStateStreamWorkspaceStateMessageSchema,
	runtimeStateStreamTaskSessionsMessageSchema,
	runtimeStateStreamProjectsMessageSchema,
	runtimeStateStreamWorkspaceMetadataMessageSchema,
	runtimeStateStreamTaskReadyForReviewMessageSchema,
	runtimeStateStreamTaskChatMessageSchema,
	runtimeStateStreamTaskChatClearedMessageSchema,
	runtimeStateStreamMcpAuthUpdatedMessageSchema,
	runtimeStateStreamClineSessionContextUpdatedMessageSchema,
	runtimeStateStreamErrorMessageSchema,
]);
export type RuntimeStateStreamMessage = z.infer<typeof runtimeStateStreamMessageSchema>;

export const runtimeProjectsResponseSchema = z.object({
	currentProjectId: z.string().nullable(),
	projects: z.array(runtimeProjectSummarySchema),
});
export type RuntimeProjectsResponse = z.infer<typeof runtimeProjectsResponseSchema>;

export const runtimeTaskDisplayStateSchema = z.enum(["backlog", "in_progress", "paused", "review", "done", "trash"]);
export type RuntimeTaskDisplayState = z.infer<typeof runtimeTaskDisplayStateSchema>;

export const runtimeProjectTaskListItemSchema = z.object({
	projectId: z.string(),
	projectName: z.string(),
	taskId: z.string(),
	title: z.string(),
	displayState: runtimeTaskDisplayStateSchema,
	lastActivityAt: z.number(),
});
export type RuntimeProjectTaskListItem = z.infer<typeof runtimeProjectTaskListItemSchema>;

export const runtimeProjectTasksResponseSchema = z.object({
	tasks: z.array(runtimeProjectTaskListItemSchema),
	unavailableProjectIds: z.array(z.string()),
});
export type RuntimeProjectTasksResponse = z.infer<typeof runtimeProjectTasksResponseSchema>;

export const runtimeProjectAddRequestSchema = z
	.object({
		path: z.string().optional(),
		gitUrl: z.string().optional(),
		initializeGit: z.boolean().optional(),
	})
	.refine((data) => data.path || data.gitUrl, { message: "Either path or gitUrl is required" });
export type RuntimeProjectAddRequest = z.infer<typeof runtimeProjectAddRequestSchema>;

export const runtimeProjectAddResponseSchema = z.object({
	ok: z.boolean(),
	project: runtimeProjectSummarySchema.nullable(),
	requiresGitInitialization: z.boolean().optional(),
	error: z.string().optional(),
});
export type RuntimeProjectAddResponse = z.infer<typeof runtimeProjectAddResponseSchema>;

export const runtimeProjectDirectoryPickerResponseSchema = z.object({
	ok: z.boolean(),
	path: z.string().nullable(),
	error: z.string().optional(),
});
export type RuntimeProjectDirectoryPickerResponse = z.infer<typeof runtimeProjectDirectoryPickerResponseSchema>;

export const runtimeDirectoryListEntrySchema = z.object({
	name: z.string(),
	path: z.string(),
	isGitRepository: z.boolean(),
});
export type RuntimeDirectoryListEntry = z.infer<typeof runtimeDirectoryListEntrySchema>;

export const runtimeDirectoryListRequestSchema = z.object({
	path: z.string().optional(),
});
export type RuntimeDirectoryListRequest = z.infer<typeof runtimeDirectoryListRequestSchema>;

export const runtimeDirectoryListResponseSchema = z.object({
	ok: z.boolean(),
	currentPath: z.string(),
	parentPath: z.string().nullable(),
	rootPath: z.string(),
	entries: z.array(runtimeDirectoryListEntrySchema),
	error: z.string().optional(),
});
export type RuntimeDirectoryListResponse = z.infer<typeof runtimeDirectoryListResponseSchema>;

export const runtimeProjectRemoveRequestSchema = z.object({
	projectId: z.string(),
});
export type RuntimeProjectRemoveRequest = z.infer<typeof runtimeProjectRemoveRequestSchema>;

export const runtimeProjectRemoveResponseSchema = z.object({
	ok: z.boolean(),
	error: z.string().optional(),
});
export type RuntimeProjectRemoveResponse = z.infer<typeof runtimeProjectRemoveResponseSchema>;

export const runtimeWorktreeEnsureRequestSchema = z.object({
	taskId: z.string(),
	baseRef: z.string(),
});
export type RuntimeWorktreeEnsureRequest = z.infer<typeof runtimeWorktreeEnsureRequestSchema>;

export const runtimeWorktreeEnsureResponseSchema = z.union([
	z.object({
		ok: z.literal(true),
		path: z.string(),
		baseRef: z.string(),
		baseCommit: z.string(),
		warning: z.string().optional(),
		error: z.string().optional(),
		restoredFromPreservation: z.boolean().default(false),
	}),
	z.object({
		ok: z.literal(false),
		path: z.null(),
		baseRef: z.string(),
		baseCommit: z.null(),
		error: z.string().optional(),
		/** UPD-0: named failure category (e.g. initial_start_preparation_required). */
		category: z.string().optional(),
		/** UPD-0: what the user can do about this failure. */
		remedy: z.string().optional(),
	}),
]);
export type RuntimeWorktreeEnsureResponse = z.infer<typeof runtimeWorktreeEnsureResponseSchema>;

// ---------------------------------------------------------------------------
// UPD-0: base-ref refresh before initial start (preparation + baseline record).
// ---------------------------------------------------------------------------

export const runtimeTaskBaseRefreshFailureCategorySchema = z.enum([
	"missing_origin",
	"missing_remote_branch",
	"unsupported_ref",
	"dirty_checkout",
	"local_ahead_or_diverged",
	"auth_or_network_timeout",
	"concurrent_change",
	"worktree_setup_failed",
]);
export type RuntimeTaskBaseRefreshFailureCategory = z.infer<typeof runtimeTaskBaseRefreshFailureCategorySchema>;

export const runtimeTaskBaseRefreshFailureSchema = z.object({
	category: runtimeTaskBaseRefreshFailureCategorySchema,
	reason: z.string(),
	remedy: z.string(),
	/** The base ref the failing refresh was attempted against. */
	selectedRef: z.string().nullable().default(null),
});
export type RuntimeTaskBaseRefreshFailure = z.infer<typeof runtimeTaskBaseRefreshFailureSchema>;

export const runtimeTaskInitialStartStageSchema = z.enum([
	"idle",
	"refreshing",
	"creating_worktree",
	"recording_baseline",
	"preparing_dependencies",
	"ready",
	"blocked",
]);
export type RuntimeTaskInitialStartStage = z.infer<typeof runtimeTaskInitialStartStageSchema>;

/** Terminal preparation outcome surfaced on the task-start response. */
export const runtimeTaskInitialStartOutcomeSchema = z.object({
	stage: runtimeTaskInitialStartStageSchema,
	baselineSha: z.string().nullable().default(null),
	/** True when the base ref was refreshed from origin for this preparation. */
	refreshed: z.boolean().default(false),
	failure: runtimeTaskBaseRefreshFailureSchema.nullable().default(null),
});
export type RuntimeTaskInitialStartOutcome = z.infer<typeof runtimeTaskInitialStartOutcomeSchema>;

export const runtimeTaskInitialStartStatusRequestSchema = z.object({
	taskId: z.string(),
});
export type RuntimeTaskInitialStartStatusRequest = z.infer<typeof runtimeTaskInitialStartStatusRequestSchema>;

/**
 * UPD-0.7: pollable preparation status. A live in-process preparation reports
 * its current stage; completed preparations report their durable outcome
 * (ready/blocked from the persisted record).
 */
export const runtimeTaskInitialStartStatusResponseSchema = z.object({
	ok: z.boolean(),
	taskId: z.string(),
	stage: runtimeTaskInitialStartStageSchema,
	baselineSha: z.string().nullable().default(null),
	/** Same durable signal that gates the refresh (single source of truth). */
	initialStartBaselineFixed: z.boolean().default(false),
	failure: runtimeTaskBaseRefreshFailureSchema.nullable().default(null),
	error: z.string().optional(),
});
export type RuntimeTaskInitialStartStatusResponse = z.infer<typeof runtimeTaskInitialStartStatusResponseSchema>;

/**
 * AA-UNSUPPORTED: whether a task that has a prepared worktree but never started
 * an agent conversation can be relaunched in place with its stored prompt.
 *
 * The server owns this answer: it needs the persisted baseline, the worktree's
 * HEAD/dirty state, any delivery receipt or stored patch, and the agent's own
 * session evidence. A `recoverable: false` response always carries the reason,
 * so the card explains itself (and says what to fix) instead of looking like an
 * ordinary paused task with an empty terminal.
 */
export const runtimeTaskLaunchRecoveryRequestSchema = z.object({
	taskId: z.string(),
});
export type RuntimeTaskLaunchRecoveryRequest = z.infer<typeof runtimeTaskLaunchRecoveryRequestSchema>;

export const runtimeTaskLaunchRecoveryResponseSchema = z.object({
	ok: z.boolean(),
	taskId: z.string(),
	/** True only when relaunching the stored prompt is safe right now. */
	recoverable: z.boolean(),
	/**
	 * Nothing shows an agent ever ran for this task (no process, no session that
	 * ever started, no agent-side conversation). This is what separates "the
	 * launch never happened" from an ordinary paused or interrupted task.
	 */
	neverLaunched: z.boolean().default(false),
	/** The agent a relaunch would use (card override, then project default). */
	agentId: runtimeAgentIdSchema.nullable().default(null),
	/** The stored task prompt, so recovery never substitutes a generic resume. */
	prompt: z.string().default(""),
	/** Null when recoverable, otherwise what the user can do about it. */
	reason: z.string().nullable().default(null),
	/** Set when the saved settings must be corrected before a retry. */
	settingsError: z.string().nullable().default(null),
	/** Durable failure text recorded by the failed launch, when there is one. */
	launchFailure: z.string().nullable().default(null),
	error: z.string().optional(),
});
export type RuntimeTaskLaunchRecoveryResponse = z.infer<typeof runtimeTaskLaunchRecoveryResponseSchema>;

export const runtimeWorktreeDeleteRequestSchema = z.object({
	taskId: z.string(),
});
export type RuntimeWorktreeDeleteRequest = z.infer<typeof runtimeWorktreeDeleteRequestSchema>;

export const runtimeWorktreeDeleteResponseSchema = z.object({
	ok: z.boolean(),
	removed: z.boolean(),
	// Whether the task work was durably preserved (ref + patch + archive)
	// before the worktree was removed. When cleanup is blocked, removed is
	// false and the worktree is retained as-is.
	preserved: z.boolean().default(false),
	blockedReason: z.string().nullable().default(null),
	error: z.string().optional(),
});
export type RuntimeWorktreeDeleteResponse = z.infer<typeof runtimeWorktreeDeleteResponseSchema>;

export const runtimeTaskPreservationRecordSchema = z.object({
	taskId: z.string(),
	worktreePath: z.string(),
	repoPath: z.string(),
	// Commit the worktree was created from (the task's starting point).
	startingCommit: z.string().nullable().default(null),
	// Latest commit observed at the worktree HEAD during the last
	// preservation/reconciliation pass.
	latestCommit: z.string().nullable().default(null),
	status: z.enum(["active", "preserved", "blocked"]),
	blockedReasons: z.array(z.string()).default([]),
	patchPath: z.string().nullable().default(null),
	archivePath: z.string().nullable().default(null),
	// refs/kanban/tasks/<taskId> captured in the repository object store.
	refName: z.string().nullable().default(null),
	preservedAt: z.number().nullable().default(null),
	// B-5.9: why the last worktree cleanup attempt was blocked (null once it
	// succeeds). Blocked cleanups are retried by workspace maintenance.
	cleanupBlockedReason: z.string().nullable().default(null),
	updatedAt: z.number(),
});
export type RuntimeTaskPreservationRecord = z.infer<typeof runtimeTaskPreservationRecordSchema>;

export const runtimeTaskPreservationRecordStoreSchema = z.record(z.string(), runtimeTaskPreservationRecordSchema);
export type RuntimeTaskPreservationRecordStore = z.infer<typeof runtimeTaskPreservationRecordStoreSchema>;

export const runtimeTaskPreservationRequestSchema = z.object({
	taskId: z.string(),
});
export type RuntimeTaskPreservationRequest = z.infer<typeof runtimeTaskPreservationRequestSchema>;

export const runtimeTaskPreservationInfoResponseSchema = z.object({
	ok: z.boolean(),
	worktreeExists: z.boolean(),
	worktreePath: z.string(),
	headCommit: z.string().nullable().default(null),
	dirty: z.boolean(),
	changedFiles: z.array(z.string()).default([]),
	commitsAheadOfBase: z.number().int().min(0).default(0),
	preservation: runtimeTaskPreservationRecordSchema.nullable().default(null),
	error: z.string().optional(),
});
export type RuntimeTaskPreservationInfoResponse = z.infer<typeof runtimeTaskPreservationInfoResponseSchema>;

/** B-5.9: one blocked worktree cleanup and why. */
export const runtimeBlockedTaskCleanupSchema = z.object({
	taskId: z.string(),
	reason: z.string(),
});
export type RuntimeBlockedTaskCleanup = z.infer<typeof runtimeBlockedTaskCleanupSchema>;

export const runtimeBlockedTaskCleanupsResponseSchema = z.object({
	blocked: z.array(runtimeBlockedTaskCleanupSchema),
});
export type RuntimeBlockedTaskCleanupsResponse = z.infer<typeof runtimeBlockedTaskCleanupsResponseSchema>;

/** B-5.7/B-5.9: result of one workspace maintenance pass. */
export const runtimeTaskWorkspaceMaintenanceReportSchema = z.object({
	removedWorktrees: z.array(z.string()),
	blockedCleanups: z.array(runtimeBlockedTaskCleanupSchema),
	prunedPreservation: z.array(z.string()),
	flaggedPreservation: z.array(runtimeBlockedTaskCleanupSchema),
	preservationBytes: z.number().int().min(0),
});
export type RuntimeTaskWorkspaceMaintenanceReport = z.infer<typeof runtimeTaskWorkspaceMaintenanceReportSchema>;

export const runtimeTaskWorktreeRecoverResponseSchema = z.object({
	ok: z.boolean(),
	restored: z.boolean(),
	path: z.string().nullable(),
	headCommit: z.string().nullable().default(null),
	warning: z.string().optional(),
	error: z.string().optional(),
});
export type RuntimeTaskWorktreeRecoverResponse = z.infer<typeof runtimeTaskWorktreeRecoverResponseSchema>;

export const runtimeTaskWorkspaceInfoRequestSchema = z.object({
	taskId: z.string(),
	baseRef: z.string(),
});
export type RuntimeTaskWorkspaceInfoRequest = z.infer<typeof runtimeTaskWorkspaceInfoRequestSchema>;

export const runtimeTaskWorkspaceInfoResponseSchema = z.object({
	taskId: z.string(),
	path: z.string(),
	/**
	 * UPD-0: true when the task's initial baseline is fixed (existing worktree,
	 * persisted baseline record, preservation, saved patch, or delivery receipt)
	 * and its base ref must not be re-resolved against a newer origin state.
	 */
	initialStartBaselineFixed: z.boolean().optional(),
	exists: z.boolean(),
	baseRef: z.string(),
	branch: z.string().nullable(),
	isDetached: z.boolean(),
	headCommit: z.string().nullable(),
});
export type RuntimeTaskWorkspaceInfoResponse = z.infer<typeof runtimeTaskWorkspaceInfoResponseSchema>;

export const runtimeProjectShortcutSchema = z.object({
	label: z.string(),
	command: z.string(),
	icon: z.string().optional(),
});
export type RuntimeProjectShortcut = z.infer<typeof runtimeProjectShortcutSchema>;

export const runtimeClineOauthProviderSchema = z.enum(["cline", "oca", "openai-codex"]);
export type RuntimeClineOauthProvider = z.infer<typeof runtimeClineOauthProviderSchema>;

export const runtimeClineProviderSettingsSchema = z.object({
	providerId: z.string().nullable(),
	modelId: z.string().nullable(),
	baseUrl: z.string().nullable(),
	reasoningEffort: runtimeClineReasoningEffortSchema.nullable().optional(),
	apiKeyConfigured: z.boolean(),
	oauthProvider: runtimeClineOauthProviderSchema.nullable(),
	oauthAccessTokenConfigured: z.boolean(),
	oauthRefreshTokenConfigured: z.boolean(),
	oauthAccountId: z.string().nullable(),
	oauthExpiresAt: z.number().int().positive().nullable(),
});
export type RuntimeClineProviderSettings = z.infer<typeof runtimeClineProviderSettingsSchema>;

export const runtimeClineAccountProfileSchema = z.object({
	accountId: z.string().nullable(),
	email: z.string().nullable(),
	displayName: z.string().nullable(),
});
export type RuntimeClineAccountProfile = z.infer<typeof runtimeClineAccountProfileSchema>;

export const runtimeClineAccountProfileResponseSchema = z.object({
	profile: runtimeClineAccountProfileSchema.nullable(),
	error: z.string().optional(),
});
export type RuntimeClineAccountProfileResponse = z.infer<typeof runtimeClineAccountProfileResponseSchema>;

export const runtimeClineKanbanAccessResponseSchema = z.object({
	enabled: z.boolean(),
	error: z.string().optional(),
});
export type RuntimeClineKanbanAccessResponse = z.infer<typeof runtimeClineKanbanAccessResponseSchema>;

export const runtimeClineAccountOrganizationSchema = z.object({
	organizationId: z.string(),
	name: z.string(),
	active: z.boolean(),
	roles: z.array(z.string()),
});
export type RuntimeClineAccountOrganization = z.infer<typeof runtimeClineAccountOrganizationSchema>;

export const runtimeClineAccountOrganizationsResponseSchema = z.object({
	organizations: z.array(runtimeClineAccountOrganizationSchema),
	error: z.string().optional(),
});
export type RuntimeClineAccountOrganizationsResponse = z.infer<typeof runtimeClineAccountOrganizationsResponseSchema>;

export const runtimeClineAccountBalanceResponseSchema = z.object({
	balance: z.number().nullable(),
	activeAccountLabel: z.string().nullable(),
	activeOrganizationId: z.string().nullable(),
	error: z.string().optional(),
});
export type RuntimeClineAccountBalanceResponse = z.infer<typeof runtimeClineAccountBalanceResponseSchema>;

export const runtimeClineAccountSwitchRequestSchema = z.object({
	organizationId: z.string().nullable(),
});
export type RuntimeClineAccountSwitchRequest = z.infer<typeof runtimeClineAccountSwitchRequestSchema>;

export const runtimeClineAccountSwitchResponseSchema = z.object({
	ok: z.boolean(),
	error: z.string().optional(),
});
export type RuntimeClineAccountSwitchResponse = z.infer<typeof runtimeClineAccountSwitchResponseSchema>;

export const runtimeFeaturebaseTokenResponseSchema = z.object({
	featurebaseJwt: z.string(),
});
export type RuntimeFeaturebaseTokenResponse = z.infer<typeof runtimeFeaturebaseTokenResponseSchema>;

export const runtimeClineProviderCatalogItemSchema = z.object({
	id: z.string(),
	name: z.string(),
	oauthSupported: z.boolean(),
	enabled: z.boolean(),
	defaultModelId: z.string().nullable(),
	baseUrl: z.string().nullable(),
	supportsBaseUrl: z.boolean(),
	env: z.array(z.string()).optional(),
});
export type RuntimeClineProviderCatalogItem = z.infer<typeof runtimeClineProviderCatalogItemSchema>;

export const runtimeClineProviderCatalogResponseSchema = z.object({
	providers: z.array(runtimeClineProviderCatalogItemSchema),
});
export type RuntimeClineProviderCatalogResponse = z.infer<typeof runtimeClineProviderCatalogResponseSchema>;

export const runtimeClineProviderModelsRequestSchema = z.object({
	providerId: z.string(),
});
export type RuntimeClineProviderModelsRequest = z.infer<typeof runtimeClineProviderModelsRequestSchema>;

export const runtimeClineProviderModelSchema = z.object({
	id: z.string(),
	name: z.string(),
	supportsVision: z.boolean().optional(),
	supportsAttachments: z.boolean().optional(),
	supportsReasoningEffort: z.boolean().optional(),
	// Optional context capacity in tokens, reported by the model's source
	// (SDK catalog or LiteLLM /model/info). Absent (undefined) and null both
	// mean "unknown" — never "unlimited".
	contextWindow: z.number().int().positive().nullable().optional(),
	// Optional max output tokens per model (SDK catalog ModelInfo.maxTokens
	// or LiteLLM /model/info max_output_tokens). B-2.4: feeds the SDK
	// compaction reserve. Same unknown semantics as contextWindow.
	maxTokens: z.number().int().positive().nullable().optional(),
});
export type RuntimeClineProviderModel = z.infer<typeof runtimeClineProviderModelSchema>;

export const runtimeClineProviderModelsResponseSchema = z.object({
	providerId: z.string(),
	models: z.array(runtimeClineProviderModelSchema),
});
export type RuntimeClineProviderModelsResponse = z.infer<typeof runtimeClineProviderModelsResponseSchema>;

export const runtimeClineProviderCapabilitySchema = z.enum([
	"streaming",
	"tools",
	"reasoning",
	"vision",
	"prompt-cache",
]);
export type RuntimeClineProviderCapability = z.infer<typeof runtimeClineProviderCapabilitySchema>;

export const runtimeClineAddProviderRequestSchema = z.object({
	providerId: z.string(),
	name: z.string(),
	baseUrl: z.string(),
	apiKey: z.string().nullable().optional(),
	headers: z.record(z.string(), z.string()).optional(),
	timeoutMs: z.number().int().positive().optional(),
	models: z.array(z.string()),
	defaultModelId: z.string().nullable().optional(),
	modelsSourceUrl: z.string().nullable().optional(),
	capabilities: z.array(runtimeClineProviderCapabilitySchema).optional(),
});
export type RuntimeClineAddProviderRequest = z.infer<typeof runtimeClineAddProviderRequestSchema>;

export const runtimeClineAddProviderResponseSchema = runtimeClineProviderSettingsSchema;
export type RuntimeClineAddProviderResponse = z.infer<typeof runtimeClineAddProviderResponseSchema>;

export const runtimeClineUpdateProviderRequestSchema = z.object({
	providerId: z.string(),
	name: z.string().optional(),
	baseUrl: z.string().optional(),
	apiKey: z.string().nullable().optional(),
	headers: z.record(z.string(), z.string()).nullable().optional(),
	timeoutMs: z.number().int().positive().nullable().optional(),
	models: z.array(z.string()).optional(),
	defaultModelId: z.string().nullable().optional(),
	modelsSourceUrl: z.string().nullable().optional(),
	capabilities: z.array(runtimeClineProviderCapabilitySchema).optional(),
});
export type RuntimeClineUpdateProviderRequest = z.infer<typeof runtimeClineUpdateProviderRequestSchema>;

export const runtimeClineUpdateProviderResponseSchema = runtimeClineProviderSettingsSchema;
export type RuntimeClineUpdateProviderResponse = z.infer<typeof runtimeClineUpdateProviderResponseSchema>;

export const runtimeClineOauthLoginRequestSchema = z.object({
	provider: runtimeClineOauthProviderSchema,
	baseUrl: z.string().nullable().optional(),
});
export type RuntimeClineOauthLoginRequest = z.infer<typeof runtimeClineOauthLoginRequestSchema>;

export const runtimeClineOauthLoginResponseSchema = z.object({
	ok: z.boolean(),
	provider: runtimeClineOauthProviderSchema,
	settings: runtimeClineProviderSettingsSchema.optional(),
	error: z.string().optional(),
});
export type RuntimeClineOauthLoginResponse = z.infer<typeof runtimeClineOauthLoginResponseSchema>;

export const runtimeClineDeviceAuthStartResponseSchema = z.object({
	deviceCode: z.string(),
	userCode: z.string(),
	verificationUrl: z.string(),
	expiresInSeconds: z.number(),
	pollIntervalSeconds: z.number(),
});
export type RuntimeClineDeviceAuthStartResponse = z.infer<typeof runtimeClineDeviceAuthStartResponseSchema>;

export const runtimeClineDeviceAuthCompleteRequestSchema = z.object({
	deviceCode: z.string(),
	expiresInSeconds: z.number(),
	pollIntervalSeconds: z.number(),
	baseUrl: z.string().nullable().optional(),
});
export type RuntimeClineDeviceAuthCompleteRequest = z.infer<typeof runtimeClineDeviceAuthCompleteRequestSchema>;

export const runtimeClineDeviceAuthCompleteResponseSchema = runtimeClineOauthLoginResponseSchema;
export type RuntimeClineDeviceAuthCompleteResponse = z.infer<typeof runtimeClineDeviceAuthCompleteResponseSchema>;

export const runtimeClineProviderSettingsSaveRequestSchema = z.object({
	providerId: z.string(),
	modelId: z.string().nullable().optional(),
	apiKey: z.string().nullable().optional(),
	baseUrl: z.string().nullable().optional(),
	reasoningEffort: runtimeClineReasoningEffortSchema.nullable().optional(),
	region: z.string().nullable().optional(),
	aws: z
		.object({
			accessKey: z.string().nullable().optional(),
			secretKey: z.string().nullable().optional(),
			sessionToken: z.string().nullable().optional(),
			region: z.string().nullable().optional(),
			profile: z.string().nullable().optional(),
			authentication: z.enum(["iam", "api-key", "profile"]).nullable().optional(),
			endpoint: z.string().nullable().optional(),
		})
		.optional(),
	gcp: z
		.object({
			projectId: z.string().nullable().optional(),
			region: z.string().nullable().optional(),
		})
		.optional(),
});
export type RuntimeClineProviderSettingsSaveRequest = z.infer<typeof runtimeClineProviderSettingsSaveRequestSchema>;

export const runtimeClineProviderSettingsSaveResponseSchema = runtimeClineProviderSettingsSchema;
export type RuntimeClineProviderSettingsSaveResponse = z.infer<typeof runtimeClineProviderSettingsSaveResponseSchema>;

const runtimeClineMcpServerBaseSchema = z.object({
	name: z.string(),
	disabled: z.boolean(),
});

export const runtimeClineMcpServerSchema = z.discriminatedUnion("type", [
	runtimeClineMcpServerBaseSchema.extend({
		type: z.literal("stdio"),
		command: z.string(),
		args: z.array(z.string()).optional(),
		cwd: z.string().optional(),
		env: z.record(z.string(), z.string()).optional(),
	}),
	runtimeClineMcpServerBaseSchema.extend({
		type: z.literal("sse"),
		url: z.string().url(),
		headers: z.record(z.string(), z.string()).optional(),
	}),
	runtimeClineMcpServerBaseSchema.extend({
		type: z.literal("streamableHttp"),
		url: z.string().url(),
		headers: z.record(z.string(), z.string()).optional(),
	}),
]);
export type RuntimeClineMcpServer = z.infer<typeof runtimeClineMcpServerSchema>;

export const runtimeClineMcpSettingsResponseSchema = z.object({
	path: z.string(),
	servers: z.array(runtimeClineMcpServerSchema),
});
export type RuntimeClineMcpSettingsResponse = z.infer<typeof runtimeClineMcpSettingsResponseSchema>;

export const runtimeClineMcpSettingsSaveRequestSchema = z.object({
	servers: z.array(runtimeClineMcpServerSchema),
});
export type RuntimeClineMcpSettingsSaveRequest = z.infer<typeof runtimeClineMcpSettingsSaveRequestSchema>;

export const runtimeClineMcpSettingsSaveResponseSchema = runtimeClineMcpSettingsResponseSchema;
export type RuntimeClineMcpSettingsSaveResponse = z.infer<typeof runtimeClineMcpSettingsSaveResponseSchema>;

export const runtimeClineMcpAuthStatusResponseSchema = z.object({
	statuses: z.array(runtimeClineMcpServerAuthStatusSchema),
});
export type RuntimeClineMcpAuthStatusResponse = z.infer<typeof runtimeClineMcpAuthStatusResponseSchema>;

export const runtimeClineMcpOAuthRequestSchema = z.object({
	serverName: z.string(),
});
export type RuntimeClineMcpOAuthRequest = z.infer<typeof runtimeClineMcpOAuthRequestSchema>;

export const runtimeClineMcpOAuthResponseSchema = z.object({
	serverName: z.string(),
	authorized: z.literal(true),
	message: z.string(),
});
export type RuntimeClineMcpOAuthResponse = z.infer<typeof runtimeClineMcpOAuthResponseSchema>;

export const runtimeCommandRunRequestSchema = z.object({
	command: z.string(),
});
export type RuntimeCommandRunRequest = z.infer<typeof runtimeCommandRunRequestSchema>;

export const runtimeCommandRunResponseSchema = z.object({
	exitCode: z.number(),
	stdout: z.string(),
	stderr: z.string(),
	combinedOutput: z.string(),
	durationMs: z.number(),
});
export type RuntimeCommandRunResponse = z.infer<typeof runtimeCommandRunResponseSchema>;

export const runtimeOpenFileRequestSchema = z.object({
	filePath: z.string(),
});
export type RuntimeOpenFileRequest = z.infer<typeof runtimeOpenFileRequestSchema>;

export const runtimeOpenFileResponseSchema = z.object({
	ok: z.boolean(),
});
export type RuntimeOpenFileResponse = z.infer<typeof runtimeOpenFileResponseSchema>;

export const runtimeDebugResetAllStateResponseSchema = z.object({
	ok: z.boolean(),
	clearedPaths: z.array(z.string()),
});
export type RuntimeDebugResetAllStateResponse = z.infer<typeof runtimeDebugResetAllStateResponseSchema>;

export const runtimeUpdateStatusResponseSchema = z.object({
	currentVersion: z.string(),
	latestVersion: z.string().nullable(),
	updateAvailable: z.boolean(),
	updateTiming: z.enum(["startup", "shutdown"]).nullable(),
	installCommand: z.string().nullable(),
});
export type RuntimeUpdateStatusResponse = z.infer<typeof runtimeUpdateStatusResponseSchema>;

export const runtimeRunUpdateResponseSchema = z.object({
	status: z.enum([
		"updated",
		"already_up_to_date",
		"cache_refreshed",
		"unsupported_installation",
		"check_failed",
		"update_failed",
	]),
	currentVersion: z.string(),
	latestVersion: z.string().nullable(),
	message: z.string(),
});
export type RuntimeRunUpdateResponse = z.infer<typeof runtimeRunUpdateResponseSchema>;

export const runtimeAgentDefinitionSchema = z.object({
	id: runtimeAgentIdSchema,
	label: z.string(),
	binary: z.string(),
	command: z.string(),
	defaultArgs: z.array(z.string()),
	installed: z.boolean(),
	configured: z.boolean(),
	/** AA-S1: what Kanban may ask this agent to do. */
	capabilities: runtimeAgentCapabilitiesSchema,
	/** AA-S1: where this agent's own model/provider settings live. */
	modelConfiguration: runtimeAgentModelConfigurationSchema,
	/** AA-S1: where to install the CLI when `installed` is false. */
	installUrl: z.string(),
});
export type RuntimeAgentDefinition = z.infer<typeof runtimeAgentDefinitionSchema>;

// B-2.9: user-facing context budget settings (global scope, stored in the
// global runtime config). All fields are optional — absent/null means "use
// the default" for that setting.
export const runtimeCompactionStrategySchema = z.enum(["basic", "agentic"]);
export type RuntimeCompactionStrategy = z.infer<typeof runtimeCompactionStrategySchema>;

export const runtimeContextBudgetSchema = z.object({
	contextWindowOverrideTokens: z.number().int().positive().optional(),
	compactionStrategy: runtimeCompactionStrategySchema.optional(),
	triggerThresholdRatio: z.number().gt(0).max(1).optional(),
	outputReserveTokens: z.number().int().positive().optional(),
	safetyMarginTokens: z.number().int().positive().optional(),
});
export type RuntimeContextBudget = z.infer<typeof runtimeContextBudgetSchema>;

const CONTEXT_WINDOW_OVERRIDE_TOKENS_ERROR = "contextWindowOverrideTokens must be a positive integer token count.";
const OUTPUT_RESERVE_TOKENS_ERROR = "outputReserveTokens must be a positive integer token count.";
const SAFETY_MARGIN_TOKENS_ERROR = "safetyMarginTokens must be a positive integer token count.";
const TRIGGER_THRESHOLD_RATIO_ERROR = "triggerThresholdRatio must be a number between 0 and 1 (exclusive of 0).";
const COMPACTION_STRATEGY_ERROR = "compactionStrategy must be either 'basic' or 'agentic'.";

/**
 * B-2.9: save variant of the context budget. `null` clears a field (resets
 * it to the default); `undefined` leaves the stored value untouched.
 */
export const runtimeContextBudgetSaveSchema = z.object({
	contextWindowOverrideTokens: z
		.number({ message: CONTEXT_WINDOW_OVERRIDE_TOKENS_ERROR })
		.int(CONTEXT_WINDOW_OVERRIDE_TOKENS_ERROR)
		.positive(CONTEXT_WINDOW_OVERRIDE_TOKENS_ERROR)
		.nullable()
		.optional(),
	compactionStrategy: z.enum(["basic", "agentic"], { message: COMPACTION_STRATEGY_ERROR }).nullable().optional(),
	triggerThresholdRatio: z
		.number({ message: TRIGGER_THRESHOLD_RATIO_ERROR })
		.gt(0, TRIGGER_THRESHOLD_RATIO_ERROR)
		.max(1, TRIGGER_THRESHOLD_RATIO_ERROR)
		.nullable()
		.optional(),
	outputReserveTokens: z
		.number({ message: OUTPUT_RESERVE_TOKENS_ERROR })
		.int(OUTPUT_RESERVE_TOKENS_ERROR)
		.positive(OUTPUT_RESERVE_TOKENS_ERROR)
		.nullable()
		.optional(),
	safetyMarginTokens: z
		.number({ message: SAFETY_MARGIN_TOKENS_ERROR })
		.int(SAFETY_MARGIN_TOKENS_ERROR)
		.positive(SAFETY_MARGIN_TOKENS_ERROR)
		.nullable()
		.optional(),
});
export type RuntimeContextBudgetSave = z.infer<typeof runtimeContextBudgetSaveSchema>;

/** B-2.9: which tier supplied the effective context window shown in settings. */
export const runtimeContextLimitSourceSchema = z.enum(["override", "provider-metadata", "fallback"]);
export type RuntimeContextLimitSource = z.infer<typeof runtimeContextLimitSourceSchema>;

/** B-2.9: the effective context window for the selected provider/model, including the user budget override. */
export const runtimeEffectiveContextWindowSchema = z.object({
	limitTokens: z.number().int().positive(),
	source: runtimeContextLimitSourceSchema,
});
export type RuntimeEffectiveContextWindow = z.infer<typeof runtimeEffectiveContextWindowSchema>;

/** B-6: review lifecycle policy — global settings for the review/repair phase. */
export const runtimeReviewPolicySchema = z.object({
	/** "required" gates delivery on a review; "off" leaves review opt-in. */
	enabled: z.enum(["required", "off"]),
	/** Free-form reviewer instructions injected into every review prompt. */
	instructions: z.string(),
	/** Explicit model override for review sessions; null means reuse the card's model. */
	modelOverride: z
		.object({
			providerId: z.string().min(1),
			modelId: z.string().min(1),
		})
		.nullable(),
	/** Bounded repair rounds a review session may apply before it must stop and report. */
	maxRepairRounds: z.number().int().min(1).max(10),
});
export type RuntimeReviewPolicy = z.infer<typeof runtimeReviewPolicySchema>;

export const runtimeReviewPolicySaveSchema = z.object({
	enabled: z.enum(["required", "off"]).optional(),
	instructions: z.string().optional(),
	modelOverride: z
		.object({
			providerId: z.string().min(1),
			modelId: z.string().min(1),
		})
		.nullable()
		.optional(),
	maxRepairRounds: z.number().int().min(1).max(10).optional(),
});
export type RuntimeReviewPolicySave = z.infer<typeof runtimeReviewPolicySaveSchema>;

// --- B-7: deterministic verification gate ------------------------------------

/** B-7.1: one operator-configured verification check (trusted executable config). */
export const runtimeVerificationCheckSchema = z.object({
	/** Stable identifier used in receipts and logs (unique within the config). */
	id: z.string().min(1),
	/** Executable invoked directly (never through a shell). */
	command: z.string().min(1),
	/** Arguments passed verbatim to the executable. */
	args: z.array(z.string()).default([]),
	/** Working directory relative to the task worktree root (defaults to the root). */
	cwd: z.string().min(1).optional(),
	/** Per-check timeout in milliseconds (the service default applies when omitted). */
	timeoutMs: z.number().int().positive().max(86_400_000).optional(),
	/** Explicit environment values handed to the check (on top of the minimal base env). */
	env: z.record(z.string(), z.string()).optional(),
	/** Exit codes that count as success — the only configured exit semantics. */
	successExitCodes: z.array(z.number().int().min(0).max(255)).min(1).default([0]),
	/** Required checks gate delivery; optional checks are informational only. */
	required: z.boolean().default(true),
});
export type RuntimeVerificationCheck = z.infer<typeof runtimeVerificationCheckSchema>;

/** B-7.1: the global verification gate config (trusted, operator-managed). */
export const runtimeVerificationConfigSchema = z.object({
	/** "required" gates delivery on the checks; "off" leaves the gate inactive. */
	enabled: z.enum(["required", "off"]),
	checks: z.array(runtimeVerificationCheckSchema),
});
export type RuntimeVerificationConfig = z.infer<typeof runtimeVerificationConfigSchema>;

/** B-7.1: partial save request for one check; provided entries replace the stored check. */
export const runtimeVerificationCheckSaveSchema = z.object({
	id: z.string().min(1),
	command: z.string().min(1),
	args: z.array(z.string()).optional(),
	cwd: z.string().min(1).optional(),
	timeoutMs: z.number().int().positive().max(86_400_000).optional(),
	env: z.record(z.string(), z.string()).optional(),
	successExitCodes: z.array(z.number().int().min(0).max(255)).min(1).optional(),
	required: z.boolean().optional(),
});
export type RuntimeVerificationCheckSave = z.infer<typeof runtimeVerificationCheckSaveSchema>;

/** Partial save request for the verification gate; `undefined` leaves it untouched. */
export const runtimeVerificationConfigSaveSchema = z.object({
	enabled: z.enum(["required", "off"]).optional(),
	checks: z.array(runtimeVerificationCheckSaveSchema).optional(),
});
export type RuntimeVerificationConfigSave = z.infer<typeof runtimeVerificationConfigSaveSchema>;

/** B-7.3: outcome of one verification check run (decided by exit semantics only). */
export const runtimeVerificationCheckResultSchema = z.object({
	id: z.string().min(1),
	command: z.string().min(1),
	args: z.array(z.string()),
	status: z.enum(["passed", "failed", "timeout", "missing_executable", "cancelled", "error"]),
	exitCode: z.number().int().nullable(),
	/** True when the check produced no stdout/stderr at all (never a pass by itself). */
	emptyOutput: z.boolean(),
	/** Bounded head excerpt of the combined stdout/stderr. */
	outputExcerpt: z.string(),
	/** Absolute path to the full log artifact (null when unavailable). */
	logPath: z.string().nullable(),
	startedAt: z.number().int(),
	finishedAt: z.number().int(),
	/** Operational error detail (spawn failure, bad cwd, cancellation, ...). */
	error: z.string().nullable(),
});
export type RuntimeVerificationCheckResult = z.infer<typeof runtimeVerificationCheckResultSchema>;

/** B-7.2/B-7.3/B-7.6: durable receipt binding the check results to an exact tree identity. */
export const runtimeVerificationReceiptSchema = z.object({
	/** Tree identity recorded before the checks ran. */
	treeHashBefore: z.string().nullable(),
	/** Tree identity recorded after the checks ran. */
	treeHashAfter: z.string().nullable(),
	/** True only when before === after (checks did not mutate the tree). */
	treeIdentityPreserved: z.boolean(),
	/** True only when the checks ran on the exact candidate that was reviewed. */
	matchesCandidate: z.boolean(),
	checks: z.array(runtimeVerificationCheckResultSchema),
	/** Delivery gate: all required checks passed and the tree identity is bound. */
	passed: z.boolean(),
	/** Non-empty when the gate failed for a configured or operational reason. */
	error: z.string().nullable(),
	startedAt: z.number().int(),
	finishedAt: z.number().int(),
});
export type RuntimeVerificationReceipt = z.infer<typeof runtimeVerificationReceiptSchema>;

// --- B-8: deterministic git delivery -----------------------------------------

/** B-8.4: how the task commit is integrated into the destination branch. */
export const runtimeGitDeliveryIntegrationStrategySchema = z.enum(["fast_forward", "merge"]);
export type RuntimeGitDeliveryIntegrationStrategy = z.infer<typeof runtimeGitDeliveryIntegrationStrategySchema>;

/**
 * B-8.3: global git delivery policy (trusted, operator-managed). When
 * `enabled`, commit/integrate/push/delivery are application-controlled and
 * independent of model availability (B-8.1..B-8.9).
 */
export const runtimeGitDeliveryPolicySchema = z.object({
	enabled: z.boolean(),
	/** Remote name used for the explicit-refspec push (B-8.6). */
	remote: z.string().min(1),
	/**
	 * Delivery destination branch. `null` means "the task's base ref" (the
	 * branch the task worktree was based on).
	 */
	destinationBranch: z.string().nullable(),
	/** True when delivery is incomplete until the remote contains the commit (B-8.6/B-8.7). */
	pushRequired: z.boolean(),
	/** B-8.3: branches that direct push/integration must never target. */
	protectedBranches: z.array(z.string()),
	integrationStrategy: runtimeGitDeliveryIntegrationStrategySchema,
	/** B-8.9: open (or reuse) a PR from the destination branch after delivery. */
	requirePullRequest: z.boolean(),
	/** B-8.9: PR base branch; `null` lets the forge use the repository default branch. */
	pullRequestBaseBranch: z.string().nullable(),
});
export type RuntimeGitDeliveryPolicy = z.infer<typeof runtimeGitDeliveryPolicySchema>;

/** Partial save request for git delivery; `undefined` leaves the stored policy untouched. */
export const runtimeGitDeliveryPolicySaveSchema = z.object({
	enabled: z.boolean().optional(),
	remote: z.string().optional(),
	destinationBranch: z.string().nullable().optional(),
	pushRequired: z.boolean().optional(),
	protectedBranches: z.array(z.string()).optional(),
	integrationStrategy: runtimeGitDeliveryIntegrationStrategySchema.optional(),
	requirePullRequest: z.boolean().optional(),
	pullRequestBaseBranch: z.string().nullable().optional(),
});
export type RuntimeGitDeliveryPolicySave = z.infer<typeof runtimeGitDeliveryPolicySaveSchema>;

// B-9: backend-owned sequential task dispatch ("reliable queue"). The backend
// decides which backlog task is ready (delivery-receipt based), resolves the
// base SHA, starts a fresh-context session, and records the dispatch durably.
export const runtimeTaskDeliveryStartRequestSchema = z.object({
	taskId: z.string(),
	/** Optional model-supplied commit message; sanitized to a subject/body (B-8.2). */
	commitMessage: z.string().max(5000).optional(),
});
export type RuntimeTaskDeliveryStartRequest = z.infer<typeof runtimeTaskDeliveryStartRequestSchema>;

export const runtimeTaskDeliveryInfoRequestSchema = z.object({
	taskId: z.string(),
});
export type RuntimeTaskDeliveryInfoRequest = z.infer<typeof runtimeTaskDeliveryInfoRequestSchema>;

/**
 * B-8.8: delivery status. `in_progress` is what a crash mid-pipeline leaves
 * behind; the next attempt resumes from the recorded stage.
 */
export const runtimeGitDeliveryStatusSchema = z.enum(["in_progress", "delivered", "no_op", "paused", "failed"]);
export type RuntimeGitDeliveryStatus = z.infer<typeof runtimeGitDeliveryStatusSchema>;

/** B-8.8: last pipeline stage completed successfully. */
export const runtimeGitDeliveryStageSchema = z.enum([
	"validated",
	"staged",
	"committed",
	"integrated",
	"pushed",
	"verified",
	"pr",
]);
export type RuntimeGitDeliveryStage = z.infer<typeof runtimeGitDeliveryStageSchema>;

// ── B-9: backend-owned sequential task dispatch ("reliable queue") ──────────

export const runtimeTaskDispatchPolicySchema = z.object({
	/** False: the browser keeps its legacy local auto-start behavior. */
	enabled: z.boolean(),
	/** Max concurrent dispatched model workers per workspace (default 1). */
	workerLimit: z.number().int().min(1).max(4),
});
export type RuntimeTaskDispatchPolicy = z.infer<typeof runtimeTaskDispatchPolicySchema>;

export const runtimeTaskDispatchPolicySaveSchema = z.object({
	enabled: z.boolean().optional(),
	workerLimit: z.number().int().min(1).max(4).optional(),
});
export type RuntimeTaskDispatchPolicySave = z.infer<typeof runtimeTaskDispatchPolicySaveSchema>;

export const runtimeTaskDispatchStatusSchema = z.enum(["dispatching", "dispatched", "failed", "blocked", "exhausted"]);
export type RuntimeTaskDispatchStatus = z.infer<typeof runtimeTaskDispatchStatusSchema>;

export const runtimeTaskDispatchPrerequisiteSchema = z.object({
	taskId: z.string(),
	/** Integrated commit sha for delivered prerequisites (null for no-op / undelivered). */
	integratedSha: z.string().nullable(),
	/** The prerequisite's delivery task commit (null for no-op / undelivered). */
	taskCommitSha: z.string().nullable(),
	/** null when the prerequisite has no durable delivery receipt yet. */
	deliveryStatus: runtimeGitDeliveryStatusSchema.nullable(),
	/**
	 * MERGE-1: the landed merge commit when the prerequisite was completed by a
	 * confirmed GitHub PR merge (null when it was not). Verified baseline
	 * ancestry must contain this commit; it is the squash/rebase-safe landed
	 * commit, never the original PR head. Defaulted so pre-MERGE-1 persisted
	 * records (which predate the field) still parse on upgrade.
	 */
	mergeCommitSha: z.string().nullable().default(null),
});
export type RuntimeTaskDispatchPrerequisite = z.infer<typeof runtimeTaskDispatchPrerequisiteSchema>;

/**
 * Durable per-task dispatch record (B-9.4): what was dispatched, from which
 * verified base, with which prompt. Written before the session is started and
 * before the board mutation, so restart reconciliation can always recover.
 */
export const runtimeTaskDispatchRecordSchema = z.object({
	manuallyDeferred: z.boolean().optional(),
	taskId: z.string(),
	workspaceId: z.string().min(1),
	/** The card's base ref at dispatch time. */
	baseRef: z.string(),
	/** Verified baseline commit the dispatched worktree sits on (null for blocked records without a resolved base). */
	baseSha: z.string().nullable(),
	/**
	 * Launch attempts in the current dispatch cycle; bounds automatic retries.
	 * 0 for a task that was blocked before any launch; a new cycle (the task
	 * returns to the backlog after a successful dispatch) starts again at 1.
	 */
	attempt: z.number().int().min(0),
	status: runtimeTaskDispatchStatusSchema,
	error: z.string().nullable(),
	prerequisites: z.array(runtimeTaskDispatchPrerequisiteSchema),
	/** The fresh-context prompt handed to the worker (audit + restart reuse). */
	prompt: z.string().nullable(),
	agentId: z.string().nullable(),
	dispatchedAt: z.number().int(),
	updatedAt: z.number().int(),
});
export type RuntimeTaskDispatchRecord = z.infer<typeof runtimeTaskDispatchRecordSchema>;

/**
 * BE-02: durable per-task session-recovery record. The backend's automatic
 * interrupted-session recovery pass writes it so recovery outcomes, reason
 * codes, blockers, and the bounded retry state survive a runtime restart and
 * are exposed in task diagnostics. Statuses mirror the dispatch record: a
 * terminal status ("recovered", "blocked", "exhausted") means no further
 * automatic attempt until the evidence changes; "failed" is retried up to the
 * recovery retry cap.
 */
export const runtimeTaskSessionRecoveryStatusSchema = z.enum(["recovered", "failed", "blocked", "exhausted"]);
export type RuntimeTaskSessionRecoveryStatus = z.infer<typeof runtimeTaskSessionRecoveryStatusSchema>;

export const runtimeTaskSessionRecoveryReasonCodeSchema = z.enum([
	"restored",
	"restore_failed",
	"retry_cap_exhausted",
	"missing_conversation",
	"missing_worktree",
	"unsupported_agent",
]);
export type RuntimeTaskSessionRecoveryReasonCode = z.infer<typeof runtimeTaskSessionRecoveryReasonCodeSchema>;

export const runtimeTaskSessionRecoveryRecordSchema = z.object({
	taskId: z.string(),
	workspaceId: z.string().min(1),
	agentId: z.string().nullable(),
	status: runtimeTaskSessionRecoveryStatusSchema,
	reasonCode: runtimeTaskSessionRecoveryReasonCodeSchema,
	/** Restore attempts spent in the current recovery cycle; bounds automatic retries. */
	attempt: z.number().int().min(0),
	error: z.string().nullable(),
	updatedAt: z.number().int(),
});
export type RuntimeTaskSessionRecoveryRecord = z.infer<typeof runtimeTaskSessionRecoveryRecordSchema>;

export const runtimeTaskDispatchTaskViewSchema = z.object({
	taskId: z.string(),
	title: z.string(),
	baseRef: z.string(),
	/** null when the task can be dispatched right now. */
	blockedReason: z.string().nullable(),
	prerequisites: z.array(runtimeTaskDispatchPrerequisiteSchema),
});
export type RuntimeTaskDispatchTaskView = z.infer<typeof runtimeTaskDispatchTaskViewSchema>;

export const runtimeTaskDispatchStatusResponseSchema = z.object({
	enabled: z.boolean(),
	workerLimit: z.number().int().min(1).max(4),
	/** Task id currently holding a worker slot (null when free). */
	activeWorkerTaskId: z.string().nullable(),
	/** B-11.2: every task id currently holding a worker slot (review/repair sessions count). */
	activeWorkerTaskIds: z.array(z.string()),
	readyTasks: z.array(runtimeTaskDispatchTaskViewSchema),
	blockedTasks: z.array(runtimeTaskDispatchTaskViewSchema),
	records: z.array(runtimeTaskDispatchRecordSchema),
});
export type RuntimeTaskDispatchStatusResponse = z.infer<typeof runtimeTaskDispatchStatusResponseSchema>;

export const runtimeTaskDispatchRunResponseSchema = z.object({
	dispatchedTaskId: z.string().nullable(),
	/** null when a task was dispatched. */
	skippedReason: z.enum(["disabled", "worker_busy", "no_ready_tasks", "none"]).nullable(),
	readyTasks: z.array(runtimeTaskDispatchTaskViewSchema),
	blockedTasks: z.array(runtimeTaskDispatchTaskViewSchema),
});
export type RuntimeTaskDispatchRunResponse = z.infer<typeof runtimeTaskDispatchRunResponseSchema>;

export const runtimeTaskDispatchReconcileResponseSchema = z.object({
	relaunchedTaskIds: z.array(z.string()),
	skippedTaskIds: z.array(z.string()),
});
export type RuntimeTaskDispatchReconcileResponse = z.infer<typeof runtimeTaskDispatchReconcileResponseSchema>;

export const runtimeGitDeliveryPrStatusSchema = z.enum(["not_required", "created", "existing", "skipped", "failed"]);
export type RuntimeGitDeliveryPrStatus = z.infer<typeof runtimeGitDeliveryPrStatusSchema>;

export const runtimeGitDeliveryEvidenceSchema = z.object({
	stage: z.string().min(1),
	detail: z.string(),
});
export type RuntimeGitDeliveryEvidence = z.infer<typeof runtimeGitDeliveryEvidenceSchema>;

/**
 * B-8.8: durable per-task delivery receipt — the single source of truth for
 * whether a task's work was delivered (and the evidence for how).
 */
export const runtimeGitDeliveryReceiptSchema = z.object({
	taskId: z.string(),
	workspaceId: z.string().min(1),
	repoPath: z.string().min(1),
	worktreePath: z.string().min(1),
	/** The task's base ref from the card (null when unknown). */
	baseRef: z.string().nullable(),
	/** The recorded starting commit (review handoff; null when unrecorded). */
	baseSha: z.string().nullable(),
	destinationBranch: z.string().min(1),
	remote: z.string().min(1),
	/** Remote branch sha verified to contain the delivery (null when unverified). */
	remoteBranchSha: z.string().nullable(),
	/** The task commit (null for no-op deliveries). */
	taskCommitSha: z.string().nullable(),
	/** Destination branch sha after integration (null for no-op deliveries). */
	integratedSha: z.string().nullable(),
	status: runtimeGitDeliveryStatusSchema,
	stage: runtimeGitDeliveryStageSchema,
	/** Policy snapshot under which this delivery ran. */
	policy: runtimeGitDeliveryPolicySchema,
	commitMessageSource: z.enum(["model", "fallback", "reused"]).nullable(),
	stagedPaths: z.array(z.string()),
	excludedPaths: z.array(z.string()),
	/** Review gate status observed at delivery start (null when never checked). */
	reviewOutcome: z.enum(["ready", "not_ready", "absent"]).nullable(),
	/** Verification gate outcome from the stored receipt (null when no receipt). */
	verificationPassed: z.boolean().nullable(),
	/** B-7.6: content hash of the candidate tree that was committed (null when not computed). */
	candidateTreeHash: z.string().nullable().default(null),
	/**
	 * B-11.5: combined verification of the integrated tree (null when not run —
	 * the fast path integrates without merging in parallel work).
	 */
	combinedVerificationPassed: z.boolean().nullable().default(null),
	pr: z
		.object({
			status: runtimeGitDeliveryPrStatusSchema,
			number: z.number().int().nullable(),
			url: z.string().nullable(),
			error: z.string().nullable(),
		})
		.nullable(),
	/** Bounded evidence trail (most recent last); carries divergence detail when paused. */
	evidence: z.array(runtimeGitDeliveryEvidenceSchema),
	/** 1-based delivery attempt counter (crash + retry diagnostics). */
	attempt: z.number().int().min(1),
	startedAt: z.number().int(),
	updatedAt: z.number().int(),
});
export type RuntimeGitDeliveryReceipt = z.infer<typeof runtimeGitDeliveryReceiptSchema>;

export const runtimeTaskDeliveryStartResponseSchema = z.object({
	ok: z.boolean(),
	receipt: runtimeGitDeliveryReceiptSchema.nullable(),
	error: z.string().nullable(),
});
export type RuntimeTaskDeliveryStartResponse = z.infer<typeof runtimeTaskDeliveryStartResponseSchema>;

/**
 * B-5.9/B-8.8: whether completing this task may start its linked backlog
 * tasks. With deterministic delivery enabled only a completed delivery
 * receipt unlocks dependents; without it the legacy behavior (unlock on
 * completion) applies.
 */
export const runtimeTaskDependentsUnlockSchema = z.object({
	allowed: z.boolean(),
	reason: z.string().nullable(),
});
export type RuntimeTaskDependentsUnlock = z.infer<typeof runtimeTaskDependentsUnlockSchema>;

export const runtimeTaskDeliveryInfoResponseSchema = z.object({
	ok: z.boolean(),
	receipt: runtimeGitDeliveryReceiptSchema.nullable(),
	error: z.string().nullable(),
	dependentsUnlock: runtimeTaskDependentsUnlockSchema,
});
export type RuntimeTaskDeliveryInfoResponse = z.infer<typeof runtimeTaskDeliveryInfoResponseSchema>;

// B-10.6: reliable-completion pipeline status (derived; nothing extra stored).

/**
 * B-10.6: effective state of the reliable-completion pipeline, derived from
 * the underlying policies so file edits and the toggle can never disagree.
 */
export const runtimeReliableCompletionStatusSchema = z.object({
	/** True only when every gate is on (review, checks, push, dispatch). */
	enabled: z.boolean(),
	reviewRequired: z.boolean(),
	/** "off" gate or no checks configured both count as not required. */
	checksRequired: z.boolean(),
	pushRequired: z.boolean(),
	dispatchEnabled: z.boolean(),
	workerLimit: z.number().int().min(1).max(4),
});
export type RuntimeReliableCompletionStatus = z.infer<typeof runtimeReliableCompletionStatusSchema>;

/**
 * Consumer kind. Registration is explicit at runtime; the real consumers
 * (comment follow-up, merge completion, and the AM-3 auto-merge
 * eligibility observer) stay unregistered until their own wiring lands
 * (tests use fake consumers).
 */
export const runtimePrConsumerKindSchema = z.enum(["comments", "mergeCompletion", "autoMerge", "autoReview"]);
export type RuntimePrConsumerKind = z.infer<typeof runtimePrConsumerKindSchema>;

/**
 * Per-consumer required read sources (the demand rule): every installed
 * consumer requests metadata; only the comment consumer requests the
 * feedback/review/thread sources.
 */
export const runtimePrConsumerReadSourceSchema = z.enum([
	"metadata",
	"reviews",
	"conversationComments",
	"inlineComments",
	"threads",
]);
export type RuntimePrConsumerReadSource = z.infer<typeof runtimePrConsumerReadSourceSchema>;
export const runtimeConfigResponseSchema = z.object({
	selectedAgentId: runtimeAgentIdSchema,
	selectedShortcutLabel: z.string().nullable(),
	agentAutonomousModeEnabled: z.boolean(),
	debugModeEnabled: z.boolean().optional(),
	effectiveCommand: z.string().nullable(),
	globalConfigPath: z.string(),
	projectConfigPath: z.string().nullable(),
	readyForReviewNotificationsEnabled: z.boolean(),
	detectedCommands: z.array(z.string()),
	agents: z.array(runtimeAgentDefinitionSchema),
	shortcuts: z.array(runtimeProjectShortcutSchema),
	clineProviderSettings: runtimeClineProviderSettingsSchema,
	commitPromptTemplate: z.string(),
	openPrPromptTemplate: z.string(),
	commitPromptTemplateDefault: z.string(),
	openPrPromptTemplateDefault: z.string(),
	/** PCR-2: the server-rendered conflict-repair template (+ default). */
	conflictPromptTemplate: z.string().optional(),
	conflictPromptTemplateDefault: z.string().optional(),
	/** Global instructions appended to every task agent's system prompt; empty means none. */
	taskAgentSystemPrompt: z.string().optional(),
	clineConcurrencyLimit: z.number().int().min(1).max(64).nullable().optional(),
	contextBudget: runtimeContextBudgetSchema.nullable(),
	/** B-6: global review lifecycle policy; null means all defaults (off, 2 repair rounds). */
	reviewPolicy: runtimeReviewPolicySchema.nullable(),
	/** B-7: global verification gate; null means the gate is inactive (off, no checks). */
	verification: runtimeVerificationConfigSchema.nullable(),
	/** B-8: global git delivery policy; null means delivery is disabled (model-driven git flow). */
	gitDeliveryPolicy: runtimeGitDeliveryPolicySchema.nullable(),
	/** B-9: global sequential task dispatch policy; null means the queue is off (legacy browser auto-start). */
	taskDispatchPolicy: runtimeTaskDispatchPolicySchema.nullable(),
	/** B-10.6: derived reliable-completion pipeline status (no separate storage). */
	reliableCompletion: runtimeReliableCompletionStatusSchema,
	effectiveContextWindow: runtimeEffectiveContextWindowSchema.nullable(),
	/** AUTOREV-01: global default auto-review harness; null/absent = task-agent default (not Vibe). */
	autoReviewHarnessId: z.string().nullable(),
	/** AUTOREV-01: global max review/repair iterations (default 8, max 64). */
	autoReviewMaxIterations: runtimeAutoReviewMaxIterationsSchema,
	/** AUTOREV-01: global "Reviewer can approve PR" (default false). */
	autoReviewCanApprove: z.boolean(),
	/** AUTOREV-01: auto-review prompt template and its shipped default. */
	autoReviewPromptTemplate: z.string(),
	autoReviewPromptTemplateDefault: z.string(),
	/** AUTOREV-01: server-level rollout switch; default "off". */
	autoReviewRolloutMode: runtimeAutoReviewRolloutModeSchema,
	/** AUTOREV-01: server-owned reviewer harness catalog (read-only, audited capabilities). */
	reviewHarnessCatalog: runtimeReviewHarnessCatalogSchema,
});
export type RuntimeConfigResponse = z.infer<typeof runtimeConfigResponseSchema>;

export const runtimeConfigSaveRequestSchema = z.object({
	selectedAgentId: runtimeAgentIdSchema.optional(),
	selectedShortcutLabel: z.string().nullable().optional(),
	agentAutonomousModeEnabled: z.boolean().optional(),
	shortcuts: z.array(runtimeProjectShortcutSchema).optional(),
	readyForReviewNotificationsEnabled: z.boolean().optional(),
	commitPromptTemplate: z.string().optional(),
	openPrPromptTemplate: z.string().optional(),
	/** PCR-2: conflict-repair template; mirrors the other two. */
	conflictPromptTemplate: z.string().optional(),
	/** Blank clears the appended task-agent instructions; `undefined` leaves them untouched. */
	taskAgentSystemPrompt: z.string().optional(),
	clineConcurrencyLimit: z.number().int().min(1).max(64).nullable().optional(),
	contextBudget: runtimeContextBudgetSaveSchema.optional(),
	/** B-6: `null` clears the stored review policy; `undefined` leaves it untouched. */
	reviewPolicy: runtimeReviewPolicySaveSchema.optional(),
	/** B-7: verification gate; `undefined` leaves it untouched. */
	verification: runtimeVerificationConfigSaveSchema.optional(),
	/** B-8: git delivery policy; `null` clears the stored policy, `undefined` leaves it untouched. */
	gitDeliveryPolicy: runtimeGitDeliveryPolicySaveSchema.optional(),
	/** B-9: sequential task dispatch policy; `null` clears, `undefined` leaves untouched. */
	taskDispatchPolicy: runtimeTaskDispatchPolicySaveSchema.optional(),
	/**
	 * B-10.6: convenience switch that expands into the underlying policies in
	 * the same save (explicit fields in this request win per-gate).
	 */
	reliableCompletion: z.boolean().optional(),
	/** AUTOREV-01: global default auto-review harness; null = task-agent default, undefined = unchanged. */
	autoReviewHarnessId: z.string().nullable().optional(),
	/** AUTOREV-01: global max iterations (1–64); undefined = unchanged. */
	autoReviewMaxIterations: runtimeAutoReviewMaxIterationsSchema.optional(),
	/** AUTOREV-01: global "Reviewer can approve PR"; undefined = unchanged. */
	autoReviewCanApprove: z.boolean().optional(),
	/** AUTOREV-01: auto-review prompt template; undefined = unchanged. */
	autoReviewPromptTemplate: z.string().optional(),
	/** AUTOREV-01: server-level rollout mode transition (off/dry-run/active); undefined = unchanged. */
	autoReviewRolloutMode: runtimeAutoReviewRolloutModeSchema.optional(),
});
export type RuntimeConfigSaveRequest = z.infer<typeof runtimeConfigSaveRequestSchema>;

export const runtimeTaskSessionStartRequestSchema = z.object({
	taskId: z.string(),
	prompt: z.string(),
	/** Display title from the Kanban task card. Propagated to SDK session metadata as a convenience copy. */
	taskTitle: z.string().optional(),
	images: z.array(runtimeTaskImageSchema).optional(),
	startInPlanMode: z.boolean().optional(),
	mode: runtimeTaskSessionModeSchema.optional(),
	resumeFromTrash: z.boolean().optional(),
	/** Internal recovery: replace an unstarted failed Cline entry, never a live SDK session. */
	recoverUnstartedSession: z.boolean().optional(),
	/** Reattach a saved Pi session without submitting a turn or changing Review status. */
	restoreDetachedSession: z.boolean().optional(),
	baseRef: z.string(),
	/**
	 * UPD-0: optional client-side copy of the card's persisted policy. The
	 * runtime re-reads the persisted board value and prefers it when present.
	 */
	updateBaseRefBeforeStart: z.boolean().optional(),
	cols: z.number().int().positive().optional(),
	rows: z.number().int().positive().optional(),
	agentId: runtimeAgentIdSchema.optional(),
	clineSettings: runtimeTaskClineSettingsSchema.optional(),
});
export type RuntimeTaskSessionStartRequest = z.infer<typeof runtimeTaskSessionStartRequestSchema>;

export const runtimeTaskSessionStartResponseSchema = z.object({
	ok: z.boolean(),
	summary: runtimeTaskSessionSummarySchema.nullable(),
	error: z.string().optional(),
	/**
	 * UPD-0: initial-start preparation outcome (fixed baseline SHA and final
	 * stage on success, structured failure on a block). Null for home-agent
	 * sessions and non-preparation failures.
	 */
	initialStart: runtimeTaskInitialStartOutcomeSchema.nullable().default(null),
});
export type RuntimeTaskSessionStartResponse = z.infer<typeof runtimeTaskSessionStartResponseSchema>;

// ---------------------------------------------------------------------------
// B-6: task review lifecycle (handoff artifact, structured findings, result).
// ---------------------------------------------------------------------------

/**
 * B-6.4: one structured review finding. `evidence` is mandatory so every
 * finding carries file/line or diff evidence instead of a bare claim.
 */
export const runtimeReviewFindingSchema = z.object({
	severity: z.enum(["blocking", "non-blocking"]),
	/** Worktree-relative file path the finding points at; null for whole-change findings. */
	file: z.string().nullable(),
	line: z.number().int().positive().nullable(),
	description: z.string().min(1),
	evidence: z.string().min(1),
});
export type RuntimeReviewFinding = z.infer<typeof runtimeReviewFindingSchema>;

/**
 * B-6.4: the JSON payload the reviewer must emit in its final message
 * (inside a fenced `kanban-review-result` block). Kanban stamps taskId,
 * candidateTreeHash, and reviewedAt when persisting the full result.
 */
export const runtimeReviewResultOutputSchema = z.object({
	findings: z.array(runtimeReviewFindingSchema),
	/** True when an acceptance criterion is unmet or a required fix could not complete. */
	blocking: z.boolean(),
	/** Human-readable summary of each scoped fix the reviewer applied. */
	fixesApplied: z.array(z.string()),
	/** Acceptance criteria / changed paths the reviewer explicitly covered. */
	requirementsCovered: z.array(z.string()),
	/** Items the reviewer could not resolve within its repair-round budget. */
	unresolvedItems: z.array(z.string()),
});
export type RuntimeReviewResultOutput = z.infer<typeof runtimeReviewResultOutputSchema>;

/** B-6.4/B-6.7: persisted review result, bound to the candidate content tree. */
export const runtimeReviewResultSchema = runtimeReviewResultOutputSchema.extend({
	taskId: z.string().min(1),
	/** Git tree hash of the whole worktree (tracked + untracked) at review time (B-6.7). */
	candidateTreeHash: z.string().nullable(),
	reviewedAt: z.number().int(),
});
export type RuntimeReviewResult = z.infer<typeof runtimeReviewResultSchema>;

/**
 * B-6.4: terminal status of a review run. A missing/malformed result block is
 * `parse_failed` and never treated as a pass.
 */
export const runtimeTaskReviewStatusSchema = z.enum(["ready", "blocked", "failed", "parse_failed"]);
export type RuntimeTaskReviewStatus = z.infer<typeof runtimeTaskReviewStatusSchema>;

/** B-6.7: durable per-task review outcome (status + result or failure detail). */
export const runtimeReviewOutcomeFileSchema = z.object({
	status: runtimeTaskReviewStatusSchema,
	result: runtimeReviewResultSchema.nullable(),
	error: z.string().nullable(),
	sessionId: z.string().nullable(),
	warnings: z.array(z.string()),
	/** B-7.2: durable verification receipt bound to the candidate tree (null when the gate is off or failed before running). Optional in the durable file so pre-B-7 stored outcomes keep loading; readers normalize to null. */
	verification: runtimeVerificationReceiptSchema.nullable().optional(),
	updatedAt: z.number().int(),
});
export type RuntimeReviewOutcomeFile = z.infer<typeof runtimeReviewOutcomeFileSchema>;

/** B-6.1: authoritative plan document referenced by a review handoff. */
export const runtimeReviewHandoffPlanDocumentSchema = z.object({
	/** Worktree-relative path. */
	path: z.string().min(1),
	/** SHA-256 of the current file content (null when the file is missing). */
	sha256: z.string().nullable(),
	/** Last commit that touched the path (null when untracked or unknown). */
	revision: z.string().nullable(),
	exists: z.boolean(),
});
export type RuntimeReviewHandoffPlanDocument = z.infer<typeof runtimeReviewHandoffPlanDocumentSchema>;

/**
 * B-6.1: the implementation handoff — everything a fresh review session needs
 * without the implementation transcript: authoritative description criteria,
 * plan documents, recorded starting revision, and the exact change set.
 */
export const runtimeReviewHandoffArtifactSchema = z.object({
	taskId: z.string().min(1),
	worktreePath: z.string().min(1),
	repoPath: z.string().min(1),
	/** Recorded starting revision (null when no baseline was recorded). */
	startingCommit: z.string().nullable(),
	/** Worktree HEAD at handoff time (null for a repository without commits). */
	latestCommit: z.string().nullable(),
	/** Worktree-relative paths changed vs the starting revision (committed + uncommitted). */
	changedPaths: z.array(z.string()),
	/** Worktree-relative untracked files. */
	untrackedPaths: z.array(z.string()),
	planDocuments: z.array(runtimeReviewHandoffPlanDocumentSchema),
	acceptanceCriteria: z.array(z.string()),
	designDecisions: z.array(z.string()),
	testsAttempted: z.array(z.string()),
	knownLimitations: z.array(z.string()),
	unresolvedQuestions: z.array(z.string()),
	createdAt: z.number().int(),
});
export type RuntimeReviewHandoffArtifact = z.infer<typeof runtimeReviewHandoffArtifactSchema>;

export const runtimeTaskReviewStartRequestSchema = z.object({
	taskId: z.string().min(1),
	/** Authoritative task description the review is judged against. */
	description: z.string().min(1),
	taskTitle: z.string().optional(),
	planDocumentPaths: z.array(z.string().min(1)).optional(),
	/** Structured self-report from the implementation session (unverified claims). */
	agentNotes: z
		.object({
			designDecisions: z.array(z.string()).optional(),
			testsAttempted: z.array(z.string()).optional(),
			knownLimitations: z.array(z.string()).optional(),
			unresolvedQuestions: z.array(z.string()).optional(),
		})
		.nullable()
		.optional(),
	/** Recorded starting revision; falls back to the preservation record. */
	startingCommit: z.string().nullable().optional(),
});
export type RuntimeTaskReviewStartRequest = z.infer<typeof runtimeTaskReviewStartRequestSchema>;

export const runtimeTaskReviewStartResponseSchema = z.object({
	ok: z.boolean(),
	status: runtimeTaskReviewStatusSchema,
	handoff: runtimeReviewHandoffArtifactSchema.nullable(),
	result: runtimeReviewResultSchema.nullable(),
	candidateTreeHash: z.string().nullable(),
	sessionId: z.string().nullable(),
	error: z.string().nullable(),
	warnings: z.array(z.string()),
	/** B-7: the verification receipt for this run (null when the gate is off or never ran). */
	verification: runtimeVerificationReceiptSchema.nullable(),
});
export type RuntimeTaskReviewStartResponse = z.infer<typeof runtimeTaskReviewStartResponseSchema>;

export const runtimeTaskReviewInfoRequestSchema = z.object({
	taskId: z.string().min(1),
});
export type RuntimeTaskReviewInfoRequest = z.infer<typeof runtimeTaskReviewInfoRequestSchema>;

/**
 * B-6.7: review status for a card, including the live candidate tree hash so
 * callers can tell whether later edits invalidated the stored result.
 */
export const runtimeTaskReviewInfoResponseSchema = z.object({
	ok: z.boolean(),
	/** null when no review handoff exists for the task yet. */
	status: runtimeTaskReviewStatusSchema.nullable(),
	handoff: runtimeReviewHandoffArtifactSchema.nullable(),
	result: runtimeReviewResultSchema.nullable(),
	/** Current worktree tree hash (recomputed on read). */
	candidateTreeHash: z.string().nullable(),
	/** True only when the stored result was bound to the current tree hash. */
	resultMatchesTree: z.boolean().nullable(),
	error: z.string().nullable(),
	warnings: z.array(z.string()),
	/** B-7: the stored verification receipt (null when the gate never ran). */
	verification: runtimeVerificationReceiptSchema.nullable(),
});
export type RuntimeTaskReviewInfoResponse = z.infer<typeof runtimeTaskReviewInfoResponseSchema>;

export const runtimeTaskSessionStopRequestSchema = z.object({
	taskId: z.string(),
});
export type RuntimeTaskSessionStopRequest = z.infer<typeof runtimeTaskSessionStopRequestSchema>;

export const runtimeTaskSessionStopResponseSchema = z.object({
	ok: z.boolean(),
	summary: runtimeTaskSessionSummarySchema.nullable(),
	error: z.string().optional(),
});
export type RuntimeTaskSessionStopResponse = z.infer<typeof runtimeTaskSessionStopResponseSchema>;

export const runtimeTaskSessionInputRequestSchema = z.object({
	taskId: z.string(),
	text: z.string(),
	appendNewline: z.boolean().optional(),
	/**
	 * Deliver `text` to the task's terminal as one paste rather than as typed
	 * keystrokes: framed for bracketed paste, with control characters removed so
	 * the text cannot close its own frame. Without the frame a multi-line prompt
	 * submits on its first line, because a CLI sitting on its prompt treats every
	 * Enter as a submit. Ignored by a native Cline chat session, which receives the
	 * text itself.
	 */
	paste: z.boolean().optional(),
});
export type RuntimeTaskSessionInputRequest = z.infer<typeof runtimeTaskSessionInputRequestSchema>;

export const runtimeTaskSessionInputResponseSchema = z.object({
	ok: z.boolean(),
	summary: runtimeTaskSessionSummarySchema.nullable(),
	error: z.string().optional(),
});
export type RuntimeTaskSessionInputResponse = z.infer<typeof runtimeTaskSessionInputResponseSchema>;

export const runtimeTaskChatMessageSchema = z.object({
	id: z.string(),
	role: z.enum(["user", "assistant", "system", "tool", "reasoning", "status"]),
	content: z.string(),
	images: z.array(runtimeTaskImageSchema).optional(),
	createdAt: z.number(),
	meta: z
		.object({
			toolName: z.string().nullable().optional(),
			hookEventName: z.string().nullable().optional(),
			toolCallId: z.string().nullable().optional(),
			streamType: z.string().nullable().optional(),
			messageKind: z.string().nullable().optional(),
			displayRole: z.string().nullable().optional(),
			reason: z.string().nullable().optional(),
		})
		.nullable()
		.optional(),
});
export type RuntimeTaskChatMessage = z.infer<typeof runtimeTaskChatMessageSchema>;

export const runtimeTaskChatMessagesRequestSchema = z.object({
	taskId: z.string(),
});
export type RuntimeTaskChatMessagesRequest = z.infer<typeof runtimeTaskChatMessagesRequestSchema>;

export const runtimeTaskChatMessagesResponseSchema = z.object({
	ok: z.boolean(),
	messages: z.array(runtimeTaskChatMessageSchema),
	error: z.string().optional(),
});
export type RuntimeTaskChatMessagesResponse = z.infer<typeof runtimeTaskChatMessagesResponseSchema>;

export const runtimeTaskChatSendRequestSchema = z.object({
	taskId: z.string(),
	text: z.string(),
	images: z.array(runtimeTaskImageSchema).optional(),
	mode: runtimeTaskSessionModeSchema.optional(),
	/**
	 * LASTPROMPT: explicit authorship of the send. Absent reads as
	 * user-authored; automated callers (generated commit/PR instructions)
	 * must mark themselves so the card's last-user-prompt preview is
	 * preserved.
	 */
	source: z.enum(["user", "automated"]).optional(),
});
export type RuntimeTaskChatSendRequest = z.infer<typeof runtimeTaskChatSendRequestSchema>;

// PRLINK-8: pull-request linking derived from a native chat send. The field
// is local UI guidance for the latest completed send, never a new message
// type and never injected into the model transcript.
export const runtimeTaskChatPrLinkingLinkSchema = z.object({
	provider: runtimeTaskPullRequestProviderSchema,
	host: z.string(),
	repository: z.string(),
	number: z.number().int().positive(),
	/** Canonical URL produced by the shared parser. */
	url: z.string(),
	/** True when the task card already carries this identity. */
	alreadyLinked: z.boolean(),
});
export type RuntimeTaskChatPrLinkingLink = z.infer<typeof runtimeTaskChatPrLinkingLinkSchema>;

export const runtimeTaskChatPrLinkingSchema = z.object({
	/**
	 * linked: a bare-URL send was recorded as source:manual.
	 * already_linked: the identity was already linked (no duplicate write).
	 * suggestions: prose references found; the user must click to link.
	 * failed: the message was sent but the link could not be saved.
	 */
	status: z.enum(["linked", "already_linked", "suggestions", "failed"]),
	/** Canonical parsed identifiers, at most three. */
	links: z.array(runtimeTaskChatPrLinkingLinkSchema).max(3),
	/** Concise sanitized message, present only when status is failed. */
	error: z.string().optional(),
});
export type RuntimeTaskChatPrLinking = z.infer<typeof runtimeTaskChatPrLinkingSchema>;

export const runtimeTaskChatSendResponseSchema = z.object({
	ok: z.boolean(),
	summary: runtimeTaskSessionSummarySchema.nullable(),
	message: runtimeTaskChatMessageSchema.nullable().optional(),
	error: z.string().optional(),
	/**
	 * PRLINK-8: pull-request linking derived from the just-sent chat message.
	 * Present only on successful native chat sends that produced candidates;
	 * absent for rejected sends, slash commands, home-agent sessions, and
	 * messages with no pull-request URLs.
	 */
	pullRequestLinking: runtimeTaskChatPrLinkingSchema.optional(),
});
export type RuntimeTaskChatSendResponse = z.infer<typeof runtimeTaskChatSendResponseSchema>;

export const runtimeTaskChatReloadRequestSchema = z.object({
	taskId: z.string(),
});
export type RuntimeTaskChatReloadRequest = z.infer<typeof runtimeTaskChatReloadRequestSchema>;

export const runtimeTaskChatReloadResponseSchema = z.object({
	ok: z.boolean(),
	summary: runtimeTaskSessionSummarySchema.nullable(),
	error: z.string().optional(),
});
export type RuntimeTaskChatReloadResponse = z.infer<typeof runtimeTaskChatReloadResponseSchema>;

/**
 * NEW-SESSION: explicit "start this chat over from scratch" request. Unlike a
 * `/clear` message it is a session-control call rather than prompt text, so the
 * caller never risks sending the words to the model, and a surface can reset a
 * session it did not compose the last message for.
 */
export const runtimeTaskChatClearRequestSchema = z.object({
	taskId: z.string(),
});
export type RuntimeTaskChatClearRequest = z.infer<typeof runtimeTaskChatClearRequestSchema>;

export const runtimeTaskChatClearResponseSchema = z.object({
	ok: z.boolean(),
	/** Null when the session had no in-memory entry; the conversation is still gone. */
	summary: runtimeTaskSessionSummarySchema.nullable(),
	error: z.string().optional(),
});
export type RuntimeTaskChatClearResponse = z.infer<typeof runtimeTaskChatClearResponseSchema>;

export const runtimeTaskChatAbortRequestSchema = z.object({
	taskId: z.string(),
});
export type RuntimeTaskChatAbortRequest = z.infer<typeof runtimeTaskChatAbortRequestSchema>;

export const runtimeTaskChatAbortResponseSchema = z.object({
	ok: z.boolean(),
	summary: runtimeTaskSessionSummarySchema.nullable(),
	error: z.string().optional(),
});
export type RuntimeTaskChatAbortResponse = z.infer<typeof runtimeTaskChatAbortResponseSchema>;

export const runtimeTaskChatCancelRequestSchema = z.object({
	taskId: z.string(),
});
export type RuntimeTaskChatCancelRequest = z.infer<typeof runtimeTaskChatCancelRequestSchema>;

export const runtimeTaskChatCancelResponseSchema = z.object({
	ok: z.boolean(),
	summary: runtimeTaskSessionSummarySchema.nullable(),
	error: z.string().optional(),
});
export type RuntimeTaskChatCancelResponse = z.infer<typeof runtimeTaskChatCancelResponseSchema>;

export const runtimeShellSessionStartRequestSchema = z.object({
	taskId: z.string(),
	cols: z.number().int().positive().optional(),
	rows: z.number().int().positive().optional(),
	workspaceTaskId: z.string().optional(),
	baseRef: z.string(),
});
export type RuntimeShellSessionStartRequest = z.infer<typeof runtimeShellSessionStartRequestSchema>;

export const runtimeShellSessionStartResponseSchema = z.object({
	ok: z.boolean(),
	summary: runtimeTaskSessionSummarySchema.nullable(),
	shellBinary: z.string().nullable().optional(),
	error: z.string().optional(),
});
export type RuntimeShellSessionStartResponse = z.infer<typeof runtimeShellSessionStartResponseSchema>;

export const runtimeTerminalWsResizeMessageSchema = z.object({
	type: z.literal("resize"),
	cols: z.number().int().positive(),
	rows: z.number().int().positive(),
	pixelWidth: z.number().int().positive().optional(),
	pixelHeight: z.number().int().positive().optional(),
});
export type RuntimeTerminalWsResizeMessage = z.infer<typeof runtimeTerminalWsResizeMessageSchema>;

export const runtimeTerminalWsStopMessageSchema = z.object({
	type: z.literal("stop"),
});
export type RuntimeTerminalWsStopMessage = z.infer<typeof runtimeTerminalWsStopMessageSchema>;

export const runtimeTerminalWsOutputAckMessageSchema = z.object({
	type: z.literal("output_ack"),
	bytes: z.number().int().nonnegative(),
});
export type RuntimeTerminalWsOutputAckMessage = z.infer<typeof runtimeTerminalWsOutputAckMessageSchema>;

export const runtimeTerminalWsRestoreCompleteMessageSchema = z.object({
	type: z.literal("restore_complete"),
});
export type RuntimeTerminalWsRestoreCompleteMessage = z.infer<typeof runtimeTerminalWsRestoreCompleteMessageSchema>;

export const runtimeTerminalWsClientMessageSchema = z.discriminatedUnion("type", [
	runtimeTerminalWsResizeMessageSchema,
	runtimeTerminalWsStopMessageSchema,
	runtimeTerminalWsOutputAckMessageSchema,
	runtimeTerminalWsRestoreCompleteMessageSchema,
]);
export type RuntimeTerminalWsClientMessage = z.infer<typeof runtimeTerminalWsClientMessageSchema>;

export const runtimeTerminalWsStateMessageSchema = z.object({
	type: z.literal("state"),
	summary: runtimeTaskSessionSummarySchema,
});
export type RuntimeTerminalWsStateMessage = z.infer<typeof runtimeTerminalWsStateMessageSchema>;

export const runtimeTerminalWsErrorMessageSchema = z.object({
	type: z.literal("error"),
	message: z.string(),
});
export type RuntimeTerminalWsErrorMessage = z.infer<typeof runtimeTerminalWsErrorMessageSchema>;

export const runtimeTerminalWsExitMessageSchema = z.object({
	type: z.literal("exit"),
	code: z.number().nullable(),
});
export type RuntimeTerminalWsExitMessage = z.infer<typeof runtimeTerminalWsExitMessageSchema>;

export const runtimeTerminalWsRestoreMessageSchema = z.object({
	type: z.literal("restore"),
	snapshot: z.string(),
	cols: z.number().int().positive().nullable().optional(),
	rows: z.number().int().positive().nullable().optional(),
});
export type RuntimeTerminalWsRestoreMessage = z.infer<typeof runtimeTerminalWsRestoreMessageSchema>;

export const runtimeTerminalWsServerMessageSchema = z.discriminatedUnion("type", [
	runtimeTerminalWsStateMessageSchema,
	runtimeTerminalWsErrorMessageSchema,
	runtimeTerminalWsExitMessageSchema,
	runtimeTerminalWsRestoreMessageSchema,
]);
export type RuntimeTerminalWsServerMessage = z.infer<typeof runtimeTerminalWsServerMessageSchema>;

/**
 * Close code the terminal I/O stream uses when input arrives for a task session
 * that has already exited (`writeInput` returned no summary; see
 * `src/terminal/ws-server.ts`). It is deliberately not 1011: the server also
 * closes the stream with 1011 when `writeInput` throws, which can happen while
 * the PTY is still live, and a viewer that treated that as an exited session
 * would stop reconnecting and silently drop keystrokes from a running task.
 * The viewer keeps the stream closed for this code until the card reports a
 * running session again.
 *
 * A private-range code (RFC 6455 §7.4.2) is used because no registered status
 * code distinguishes "the session ended" from "the transport failed".
 */
export const RUNTIME_TERMINAL_IO_CLOSE_CODE_SESSION_NOT_RUNNING = 4001;

export const runtimeGitCommitSchema = z.object({
	hash: z.string(),
	shortHash: z.string(),
	authorName: z.string(),
	authorEmail: z.string(),
	date: z.string(),
	message: z.string(),
	parentHashes: z.array(z.string()),
	relation: z.enum(["selected", "upstream", "shared"]).optional(),
});
export type RuntimeGitCommit = z.infer<typeof runtimeGitCommitSchema>;

export const runtimeGitRefSchema = z.object({
	name: z.string(),
	type: z.enum(["branch", "remote", "detached"]),
	hash: z.string(),
	isHead: z.boolean(),
	upstreamName: z.string().optional(),
	ahead: z.number().optional(),
	behind: z.number().optional(),
});
export type RuntimeGitRef = z.infer<typeof runtimeGitRefSchema>;

export const runtimeGitLogRequestSchema = z.object({
	ref: z.string().nullable().optional(),
	refs: z.array(z.string()).optional(),
	maxCount: z.number().int().positive().optional(),
	skip: z.number().int().nonnegative().optional(),
	taskScope: runtimeTaskWorkspaceInfoRequestSchema.nullable().optional(),
});
export type RuntimeGitLogRequest = z.infer<typeof runtimeGitLogRequestSchema>;

export const runtimeGitLogResponseSchema = z.object({
	ok: z.boolean(),
	commits: z.array(runtimeGitCommitSchema),
	totalCount: z.number(),
	error: z.string().optional(),
});
export type RuntimeGitLogResponse = z.infer<typeof runtimeGitLogResponseSchema>;

export const runtimeGitCommitDiffFileSchema = z.object({
	path: z.string(),
	previousPath: z.string().optional(),
	status: z.enum(["modified", "added", "deleted", "renamed"]),
	additions: z.number(),
	deletions: z.number(),
	patch: z.string(),
});
export type RuntimeGitCommitDiffFile = z.infer<typeof runtimeGitCommitDiffFileSchema>;

export const runtimeGitCommitDiffRequestSchema = z.object({
	commitHash: z.string(),
	taskScope: runtimeTaskWorkspaceInfoRequestSchema.nullable().optional(),
});
export type RuntimeGitCommitDiffRequest = z.infer<typeof runtimeGitCommitDiffRequestSchema>;

export const runtimeGitCommitDiffResponseSchema = z.object({
	ok: z.boolean(),
	commitHash: z.string(),
	files: z.array(runtimeGitCommitDiffFileSchema),
	error: z.string().optional(),
});
export type RuntimeGitCommitDiffResponse = z.infer<typeof runtimeGitCommitDiffResponseSchema>;

export const runtimeGitRefsResponseSchema = z.object({
	ok: z.boolean(),
	refs: z.array(runtimeGitRefSchema),
	error: z.string().optional(),
});
export type RuntimeGitRefsResponse = z.infer<typeof runtimeGitRefsResponseSchema>;

export const runtimeHookEventSchema = z.enum(["to_review", "to_in_progress", "activity"]);
export type RuntimeHookEvent = z.infer<typeof runtimeHookEventSchema>;

export const runtimeHookIngestRequestSchema = z.object({
	taskId: z.string(),
	workspaceId: z.string(),
	event: runtimeHookEventSchema,
	metadata: runtimeTaskHookActivitySchema.partial().optional(),
	/**
	 * AA-S1: launch attempt token echoed from the agent environment. Absent
	 * for integrations predating AA-S1; a mismatch means the event belongs to
	 * a superseded attempt and must not move the card.
	 */
	attemptId: z.string().min(1).max(200).optional(),
	/**
	 * AA-O1a: the agent's own session id, echoed by an integration that can
	 * observe it. Kanban records it on the session summary so the next launch
	 * resumes this exact conversation; bounded to the shape the agent emits so a
	 * malformed integration cannot grow the state file.
	 */
	sessionId: z.string().min(1).max(200).optional(),
	/** Canonical PR URLs detected by the hook CLI (re-parsed server-side; max 10). */
	pullRequestUrls: z.array(z.string().min(1).max(2048)).max(10).optional(),
	/** Pi tool evidence used to exclude implementation-authored PR comments from review feedback. */
	publicationTool: z
		.object({
			phase: z.enum(["started", "finished"]),
			toolCallId: z.string().max(200).nullable(),
			toolName: z.string().max(128).nullable(),
			commands: z.array(z.string().max(10_000)).max(10),
			output: z.string().max(4000).nullable(),
			error: z.string().max(1000).nullable(),
		})
		.optional(),
});
export type RuntimeHookIngestRequest = z.infer<typeof runtimeHookIngestRequestSchema>;

export const runtimeHookIngestResponseSchema = z.object({
	ok: z.boolean(),
	error: z.string().optional(),
});
export type RuntimeHookIngestResponse = z.infer<typeof runtimeHookIngestResponseSchema>;

// ── B-10: operational controls & diagnostics ────────────────────────────────

/**
 * B-10.1: unified task phase — one read model over the review / delivery /
 * dispatch lifecycles. Phases describe *what is happening now*, not where the
 * card sits on the board; the board column stays the task state of record.
 * `idle` is the no-active-work fallback, `needs_attention` is an overlay
 * computed together with the concrete phase (a failed delivery is
 * `needs_attention` with last successful phase `committing`).
 */
export const runtimeTaskPhaseSchema = z.enum([
	"idle",
	"implementing",
	"reviewing",
	"checking",
	"committing",
	"integrating",
	"pushing",
	"verifying_remote",
	"done",
	"needs_attention",
]);
export type RuntimeTaskPhase = z.infer<typeof runtimeTaskPhaseSchema>;

/** B-10.3: backend actions exposed on the task detail view. */
export const runtimeTaskDiagnosticsActionNameSchema = z.enum([
	"retry_phase",
	"resume_repair",
	"cancel",
	"recover_workspace",
]);
export type RuntimeTaskDiagnosticsActionName = z.infer<typeof runtimeTaskDiagnosticsActionNameSchema>;

export const runtimeTaskActionAvailabilitySchema = z.object({
	enabled: z.boolean(),
	/** Human-readable reason when disabled (null when enabled). */
	reason: z.string().nullable(),
});
export type RuntimeTaskActionAvailability = z.infer<typeof runtimeTaskActionAvailabilitySchema>;

export const runtimeTaskDiagnosticsActionsSchema = z.object({
	retry_phase: runtimeTaskActionAvailabilitySchema,
	resume_repair: runtimeTaskActionAvailabilitySchema,
	cancel: runtimeTaskActionAvailabilitySchema,
	recover_workspace: runtimeTaskActionAvailabilitySchema,
});
export type RuntimeTaskDiagnosticsActions = z.infer<typeof runtimeTaskDiagnosticsActionsSchema>;

// B-10.4: context usage. Every token figure is a chars/4 estimate — the API
// never reports exact provider token counts.

/** Durable record of the task's most recent compaction event. */
export const runtimeClineContextCompactionEventSchema = z.object({
	/** ISO timestamp of the compaction. */
	at: z.string().min(1),
	/** "proactive" = budget compaction, "overflow" = post-overflow recovery. */
	trigger: z.enum(["proactive", "overflow"]),
	tokensBefore: z.number().int().min(0),
	tokensAfter: z.number().int().min(0),
	messagesBefore: z.number().int().min(0),
	messagesAfter: z.number().int().min(0),
});
export type RuntimeClineContextCompactionEvent = z.infer<typeof runtimeClineContextCompactionEventSchema>;

export const runtimeClineContextUsageResponseSchema = z.object({
	ok: z.boolean(),
	/** "estimated" when numbers are available (chars/4), "unavailable" otherwise. */
	source: z.enum(["estimated", "unavailable"]),
	/**
	 * Messages / estimated tokens the model currently sees: the latest
	 * request-scoped compaction's result when it covered the whole stored
	 * transcript, otherwise the stored transcript itself.
	 */
	messageCount: z.number().int().min(0).nullable(),
	estimatedMessageTokens: z.number().int().min(0).nullable(),
	/** Resolved effective context limit (override -> provider window -> fallback). */
	effectiveCapacityTokens: z.number().int().min(0).nullable(),
	/** Message-token level at which compaction fires (window - reserve). */
	triggerTokens: z.number().int().min(0).nullable(),
	/** estimatedMessageTokens / effectiveCapacityTokens (null when unknown). */
	utilizationRatio: z.number().min(0).nullable(),
	lastCompaction: runtimeClineContextCompactionEventSchema.nullable(),
	/** True when a compaction removed history from what the model can see. */
	historyOmitted: z.boolean(),
	/** Explains that compaction is lossy; null when no history was omitted. */
	omittedHistoryNotice: z.string().nullable(),
	error: z.string().nullable(),
});
export type RuntimeClineContextUsageResponse = z.infer<typeof runtimeClineContextUsageResponseSchema>;

// B-10.2: aggregated task diagnostics.

export const runtimeTaskDiagnosticsRequestSchema = z.object({
	taskId: z.string().min(1),
});
export type RuntimeTaskDiagnosticsRequest = z.infer<typeof runtimeTaskDiagnosticsRequestSchema>;

export const runtimeTaskDiagnosticsActionRequestSchema = z.object({
	taskId: z.string().min(1),
	action: runtimeTaskDiagnosticsActionNameSchema,
});
export type RuntimeTaskDiagnosticsActionRequest = z.infer<typeof runtimeTaskDiagnosticsActionRequestSchema>;

export const runtimeTaskDiagnosticsTaskInfoSchema = z.object({
	id: z.string(),
	title: z.string(),
	columnId: z.string(),
	updatedAt: z.number().int(),
});
export type RuntimeTaskDiagnosticsTaskInfo = z.infer<typeof runtimeTaskDiagnosticsTaskInfoSchema>;

export const runtimeTaskDiagnosticsWorkspaceSchema = z.object({
	worktreePath: z.string().nullable(),
	/** True when the worktree directory currently exists on disk. */
	exists: z.boolean(),
});
export type RuntimeTaskDiagnosticsWorkspace = z.infer<typeof runtimeTaskDiagnosticsWorkspaceSchema>;

/** B-10.2: preserved work (B-5) as surfaced for operators. */
export const runtimeTaskDiagnosticsPreservedWorkSchema = z.object({
	/** "none" when no preservation record exists for the task. */
	status: z.enum(["none", "active", "preserved", "blocked"]),
	refName: z.string().nullable(),
	patchPath: z.string().nullable(),
	archivePath: z.string().nullable(),
	latestCommit: z.string().nullable(),
	blockedReasons: z.array(z.string()),
	preservedAt: z.string().nullable(),
});
export type RuntimeTaskDiagnosticsPreservedWork = z.infer<typeof runtimeTaskDiagnosticsPreservedWorkSchema>;

export const runtimeTaskWriterActivitySchema = z.object({
	clineSummary: runtimeTaskSessionSummarySchema.nullable(),
	terminalSummary: runtimeTaskSessionSummarySchema.nullable(),
	/** Null means the terminal source could not be read. */
	terminalHasActiveProcess: z.boolean().nullable(),
	/** Null means one or both session sources could not be read safely. */
	writerActive: z.boolean().nullable(),
});
export type RuntimeTaskWriterActivity = z.infer<typeof runtimeTaskWriterActivitySchema>;

export const runtimeTaskDiagnosticsResponseSchema = z.object({
	ok: z.boolean(),
	/** null when the task no longer exists on the board. */
	task: runtimeTaskDiagnosticsTaskInfoSchema.nullable(),
	phase: runtimeTaskPhaseSchema,
	/** Last phase that completed successfully (null before anything ran). */
	lastSuccessfulPhase: runtimeTaskPhaseSchema.nullable(),
	needsAttention: z.boolean(),
	/** Primary operator-facing explanation when needs attention (null otherwise). */
	blockedReason: z.string().nullable(),
	/** Task worktree branch (receipt/integration branch; null when unknown). */
	branch: z.string().nullable(),
	/** Task commit: receipt task commit when present, else worktree HEAD. */
	commit: z.string().nullable(),
	baseRef: z.string().nullable(),
	baseSha: z.string().nullable(),
	workspace: runtimeTaskDiagnosticsWorkspaceSchema,
	preservedWork: runtimeTaskDiagnosticsPreservedWorkSchema,
	delivery: runtimeTaskDeliveryInfoResponseSchema,
	review: runtimeTaskReviewInfoResponseSchema,
	dispatchRecord: runtimeTaskDispatchRecordSchema.nullable(),
	/** BE-02: the durable automatic session-recovery outcome for this task, when one exists. */
	sessionRecovery: runtimeTaskSessionRecoveryRecordSchema.nullable().optional(),
	session: z.object({
		summary: runtimeTaskSessionSummarySchema.nullable(),
		writerActivity: runtimeTaskWriterActivitySchema.optional(),
		/** True when a live session is running or awaiting review input. */
		active: z.boolean(),
	}),
	context: runtimeClineContextUsageResponseSchema,
	/** Includes the durable queued intent and hold timestamps; distinct from the task queue. */
	prCommentHandling: runtimeTaskPrTrackingStateResponseSchema.nullable().optional(),
	actions: runtimeTaskDiagnosticsActionsSchema,
	error: z.string().nullable(),
});
export type RuntimeTaskDiagnosticsResponse = z.infer<typeof runtimeTaskDiagnosticsResponseSchema>;

/** Per-action result payloads (the action's native response, tagged for the UI). */
export const runtimeTaskDiagnosticsActionResultSchema = z.discriminatedUnion("kind", [
	z.object({
		kind: z.literal("delivery"),
		response: runtimeTaskDeliveryStartResponseSchema,
	}),
	z.object({
		kind: z.literal("review"),
		response: runtimeTaskReviewStartResponseSchema,
	}),
	z.object({
		kind: z.literal("cancel"),
		response: runtimeTaskSessionStopResponseSchema,
	}),
	z.object({
		kind: z.literal("recover_workspace"),
		response: runtimeTaskWorktreeRecoverResponseSchema,
	}),
]);
export type RuntimeTaskDiagnosticsActionResult = z.infer<typeof runtimeTaskDiagnosticsActionResultSchema>;

export const runtimeTaskDiagnosticsActionResponseSchema = z.object({
	ok: z.boolean(),
	action: runtimeTaskDiagnosticsActionNameSchema,
	/** True when this call joined an identical in-flight request (duplicate suppressed). */
	deduplicated: z.boolean(),
	result: runtimeTaskDiagnosticsActionResultSchema.nullable(),
	error: z.string().nullable(),
});
export type RuntimeTaskDiagnosticsActionResponse = z.infer<typeof runtimeTaskDiagnosticsActionResponseSchema>;

// DIAG-PANEL: recorded quality summary for the diagnostics panel.
// Read-only, on-demand point-in-time analysis of the task's recorded native
// sessions (working + review + verification-repair lineage). It never
// re-reads the whole board, never hydrates unrelated SDK history, and never
// starts or mutates a session.

export const runtimeTaskQualitySummaryRequestSchema = z.object({
	taskId: z.string().min(1),
});
export type RuntimeTaskQualitySummaryRequest = z.infer<typeof runtimeTaskQualitySummaryRequestSchema>;

/** Per-usage-counter coverage: which fraction of distinct responses report it. */
export const runtimeTaskQualitySummaryUsageCounterSchema = z.object({
	/** null when no distinct response reports this counter (zero stays zero). */
	total: z.number().int().min(0).nullable(),
	coverage: z.number().min(0).max(1),
});

/** Compact evidence reference (session/message/part) — never full text. */
export const runtimeTaskQualitySummaryReferenceSchema = z.object({
	sessionId: z.string(),
	kind: z.enum(["task", "review", "verification-repair"]),
	messageIndex: z.number().int().min(0),
	partIndex: z.number().int().min(0),
	toolCallId: z.string(),
});

/**
 * AR-7 conservative edit-recovery episode: a confirmed failed editor call
 * plus the next successful editor call to the same canonical file in the
 * task's recorded lineage (or an explicit unresolved end). `elapsedMs` is a
 * wall-clock interval that includes intervening work and waits — it is never
 * active runtime, and sums of episodes are never subtracted from totals.
 */
export const runtimeTaskQualitySummaryEditEpisodeSchema = z.object({
	failureReference: runtimeTaskQualitySummaryReferenceSchema,
	/** The confirmed editor-failure rule that opened the episode. */
	failureRule: z.string(),
	/** Canonical file path from the recorded editor arguments (null = unknown). */
	file: z.string().nullable(),
	/** Distinct editor calls to this file observed between failure and end. */
	attemptsBetween: z.number().int().min(0),
	/** Distinct read calls referencing this file observed between failure and end. */
	readsBetween: z.number().int().min(0),
	/** The next successful edit of this file, when one was recorded. */
	nextSuccessReference: runtimeTaskQualitySummaryReferenceSchema.nullable(),
	end: z.enum([
		"next_successful_edit",
		"no_successful_edit_before_next_failure",
		"no_successful_edit_recorded",
		"file_path_unknown",
	]),
	/** Failure message timestamp (null when not recorded). */
	startedAt: z.number().nullable(),
	/** End reference timestamp (null when the episode has no successful end). */
	endedAt: z.number().nullable(),
	/** Wall-clock failure→success interval; null when timestamps are unknown. */
	elapsedMs: z.number().int().min(0).nullable(),
	/** True when a timestamp was missing or chronologically inconsistent. */
	timestampWarning: z.boolean(),
	/** Reducer version that classified this episode. */
	ruleVersion: z.number().int().min(1),
});

/**
 * AR-7 per-session launch provenance. Fingerprints are deterministic hashes
 * of the recorded composed prompt bytes; SDK/guidance versions are recorded
 * only for launches made after AR-7 (null = unknown, never inferred).
 */
export const runtimeTaskQualitySummaryLaunchProvenanceSchema = z.object({
	sessionId: z.string(),
	kind: z.enum(["task", "review", "verification-repair"]),
	/** SHA-256 hex of the recorded composed system prompt (null = not recorded). */
	promptFingerprint: z.string().nullable(),
	/** True when a composed prompt was recorded for this session. */
	promptRecorded: z.boolean(),
	sdkVersion: z.string().nullable(),
	guidanceVersion: z.string().nullable(),
});

/**
 * AR-3/AR-7: one recorded validation-job observation. Statuses are
 * observations of the durable record — reading them never starts a test.
 */
export const runtimeTaskQualitySummaryJobEventSchema = z.object({
	jobId: z.string(),
	/** Links the transcript's start receipt to the settled record. */
	toolCallId: z.string(),
	sessionId: z.string(),
	command: z.string(),
	/** Recorded state as written by the job service. */
	state: z.enum(["running", "exited", "canceled", "timed_out", "spawn_failed", "interrupted"]),
	/** Normalized outcome for display (started/completed/failed/timeout/cancelled). */
	outcome: z.enum(["started", "completed", "failed", "timeout", "cancelled", "interrupted"]),
	exitCode: z.number().int().nullable(),
	startedAt: z.string(),
	endedAt: z.string().nullable(),
	/** Path of the retained archived log (null when no log was archived). */
	logReference: z.string().nullable(),
	logTruncated: z.boolean(),
});

/** Compact evidence reference (session/message/part) — never full text. */
export const runtimeTaskQualitySummaryEvidenceSchema = z.object({
	sessionId: z.string(),
	kind: z.enum(["task", "review", "verification-repair"]),
	messageIndex: z.number().int().min(0),
	partIndex: z.number().int().min(0),
	toolCallId: z.string(),
	timestamp: z.number().nullable(),
	ruleId: z.string(),
	classification: z.enum(["confirmed_failure", "unmatched_call", "unchanged_retry", "heuristic_tag"]),
	/** The recorded result's `is_error` flag (structural evidence, reducer v2). */
	resultIsError: z.boolean(),
	/** The prior identical failed call for unchanged-retry evidence. */
	priorReference: z
		.object({
			sessionId: z.string(),
			messageIndex: z.number().int().min(0),
			partIndex: z.number().int().min(0),
			toolCallId: z.string(),
		})
		.nullable(),
});

export const runtimeTaskQualitySummaryResponseSchema = z.object({
	ok: z.boolean(),
	taskId: z.string(),
	capturedAt: z.number().int(),
	/**
	 * Version of the analysis semantics that produced this response.
	 * 1 = original semantics. 2 (AR-1): the native adapter preserves direct
	 * structured command arrays and the `{ recovery, output }` envelope, an
	 * `is_error` flag no longer erases a known editor category, command
	 * timeouts are a distinct confirmed rule, evidence carries
	 * `resultIsError`, and calls with empty/unavailable recorded arguments
	 * are never declared identical for unchanged-retry evidence.
	 * 3 (AR-7): adds per-rule failure counts, per-session-class recorded
	 * spans, conservative edit-recovery episodes, per-session launch
	 * provenance (prompt fingerprint + recorded SDK/guidance versions),
	 * AR-3 validation-job observations, and the measured compaction record
	 * shown separately from the estimated context usage.
	 */
	reducerVersion: z.number().int().min(1),
	coverage: z.object({
		status: z.enum(["complete", "partial", "unavailable"]),
		/** Reasons that drive partial/unavailable (never a silent gap). */
		reasons: z.array(z.string()),
		/** Informational gaps (live tail, truncated results). */
		warnings: z.array(z.string()),
	}),
	timing: z.object({
		/** Earliest valid recorded session start; null when unknown. Not card creation. */
		firstRecordedStart: z.number().nullable(),
		/** Latest valid recorded session end; null when unknown. Not merge time. */
		lastRecordedEnd: z.number().nullable(),
		/** Segments with no valid recorded end (incomplete/open). */
		openSegmentCount: z.number().int().min(0),
		/** Segments whose end is valid but whose start is missing/invalid/reversed. */
		invalidIntervalCount: z.number().int().min(0),
		/**
		 * Union of valid closed start/end intervals across all included
		 * session classes. Includes waits inside sessions; excludes gaps
		 * between sessions. Never active runtime.
		 */
		recordedSessionSpanMs: z.number().int().min(0).nullable(),
		coveredSegmentCount: z.number().int().min(0),
		totalSegmentCount: z.number().int().min(0),
	}),
	/** Restarts are multiple recorded working sessions, not automatically crashes. */
	sessionCounts: z.object({
		working: z.number().int().min(0),
		review: z.number().int().min(0),
		verificationRepair: z.number().int().min(0),
		distinctSessions: z.number().int().min(0),
	}),
	/** Identity-reuse / duplicate-record ambiguities (reported, never merged silently). */
	ambiguities: z.array(z.object({ ruleId: z.string(), detail: z.string() })),
	models: z.object({
		pairs: z.array(z.object({ provider: z.string(), model: z.string() })),
		/** True when more than one provider/model pair is recorded. */
		mixedModels: z.boolean(),
	}),
	responses: z.object({
		/** Distinct assistant responses (inherited copies counted once). */
		assistantResponses: z.number().int().min(0),
		/** Responses reporting at least one usage metric. */
		withReportedMetrics: z.number().int().min(0),
		/** Maximum observed per-response input metric; not a context estimate. */
		peakReportedInput: z.number().int().min(0).nullable(),
	}),
	usage: z.object({
		inputTokens: runtimeTaskQualitySummaryUsageCounterSchema,
		outputTokens: runtimeTaskQualitySummaryUsageCounterSchema,
		cacheReadTokens: runtimeTaskQualitySummaryUsageCounterSchema,
		cacheWriteTokens: runtimeTaskQualitySummaryUsageCounterSchema,
	}),
	tools: z.object({
		/** Distinct tool calls (deduplicated across restarts). */
		totalCalls: z.number().int().min(0),
		byName: z.record(z.string(), z.number().int().min(0)),
		/** Calls whose matched result explicitly reports failure (once per call). */
		reportedFailures: z.number().int().min(0),
		/** Calls with no observed result (separate from confirmed failures). */
		unmatchedCalls: z.number().int().min(0),
		/** Matched results stored as truncated excerpts (full outputs not loaded). */
		truncatedResults: z.number().int().min(0),
	}),
	retries: z.object({
		/** Later identical calls after the prior identical call reported failure. */
		unchangedFailedRetries: z.number().int().min(0),
	}),
	/** Heuristic evidence tags (never confirmed failures, never a score). */
	heuristicTags: z.record(z.string(), z.number().int().min(0)),
	/** True when the capture has a live display tail (excluded from totals). */
	liveTailExcluded: z.boolean(),
	/** Compact evidence references for failed/unmatched calls, retries, tags. */
	evidence: z.array(runtimeTaskQualitySummaryEvidenceSchema),
	/** Source of the task's current session (separate from native transcript availability). */
	sessionSource: z.enum(["cline", "terminal"]).nullable(),
	terminalSummaryAvailable: z.boolean(),
	/** Set when the current session is terminal and native totals are historical. */
	sourceWarning: z.string().nullable(),
	/** Union of valid closed session intervals per session class (recorded, never runtime). */
	sessionSpans: z.object({
		working: z.number().int().min(0).nullable(),
		review: z.number().int().min(0).nullable(),
		verificationRepair: z.number().int().min(0).nullable(),
	}),
	/** Confirmed failure counts by rule id (structural categories, once per call). */
	failuresByRule: z.record(z.string(), z.number().int().min(0)),
	/** AR-7: conservative edit-recovery episodes, capped with total/omitted counts. */
	editEpisodes: z.object({
		/** All episodes found over the full source (not just the returned items). */
		total: z.number().int().min(0),
		/** Episodes omitted because the returned list is capped. */
		omitted: z.number().int().min(0),
		/** Cap applied to the returned item list. */
		cap: z.number().int().min(0),
		items: z.array(runtimeTaskQualitySummaryEditEpisodeSchema),
	}),
	/** AR-7: recorded launch provenance per distinct session (mixed values stay mixed). */
	launchProvenance: z.array(runtimeTaskQualitySummaryLaunchProvenanceSchema),
	/** AR-3: observations of the task's recorded validation-job events (read-only). */
	validationJobs: z.object({
		/** All recorded job records for the task, not just the returned items. */
		total: z.number().int().min(0),
		/** Records omitted because the returned item list is capped. */
		omitted: z.number().int().min(0),
		items: z.array(runtimeTaskQualitySummaryJobEventSchema),
	}),
	/** AR-7: the measured compaction record, separate from the estimated context usage. */
	measuredCompaction: runtimeClineContextCompactionEventSchema.nullable(),
	/** Non-null only when the summary could not be built at all. */
	error: z.string().nullable(),
});
export type RuntimeTaskQualitySummaryResponse = z.infer<typeof runtimeTaskQualitySummaryResponseSchema>;

// B-10.1: batched phase summaries for board chips.

export const runtimeTaskPhasesRequestSchema = z.object({
	taskIds: z.array(z.string().min(1)).max(500),
});
export type RuntimeTaskPhasesRequest = z.infer<typeof runtimeTaskPhasesRequestSchema>;

export const runtimeTaskPhaseSummarySchema = z.object({
	phase: runtimeTaskPhaseSchema,
	needsAttention: z.boolean(),
	blockedReason: z.string().nullable(),
});
export type RuntimeTaskPhaseSummary = z.infer<typeof runtimeTaskPhaseSummarySchema>;

export const runtimeTaskPhasesResponseSchema = z.object({
	ok: z.boolean(),
	/** taskId -> summary; ids without any lifecycle artifact map to `idle`. */
	phases: z.record(z.string(), runtimeTaskPhaseSummarySchema),
	error: z.string().nullable(),
});
export type RuntimeTaskPhasesResponse = z.infer<typeof runtimeTaskPhasesResponseSchema>;

// ── PRTRACK-0: GitHub PR tracking foundation (provider-free contract) ─────────
//
// The durable record is keyed by the canonical PR identity produced by
// `getPullRequestIdentityKey` (src/core/pull-request-links.ts). Field shapes for
// the comment automation block, task merge binding, and owner/operation
// reservation block are declared here; their semantics are normatively frozen by
// the comment-handling and merge-tracking plans (PRTRACK-1 must not change
// storage).

/** Schema version of the durable GitHub PR tracking record. */
export const GITHUB_PR_TRACKING_RECORD_SCHEMA_VERSION = 1;

/**
 * Durable metadata snapshot of the PR, scoped to one opaque accessScopeId
 * (hash of host + authenticated login + credential source — never token
 * material). Stored inside the record keyed by accessScopeId.
 */
export const githubPrMetadataSnapshotSchema = z
	.object({
		accessScopeId: z.string(),
		checkedAt: z.number(),
		state: z.enum(["open", "closed", "draft", "merged"]),
		headRepository: z.string().nullable(),
		headRef: z.string().nullable(),
		baseRepository: z.string().nullable(),
		baseRef: z.string().nullable(),
		headSha: z.string().nullable(),
		mergedAt: z.number().nullable(),
		mergeCommitSha: z.string().nullable(),
		/**
		 * PRLINK-9: optional display title projected from the same read
		 * (no second fetch). Optional so older snapshots keep validating.
		 */
		title: z.string().optional(),
		/**
		 * PRLINK-9: optional provider details projected from the same read
		 * (no second fetch). Nullable so older snapshots keep validating.
		 */
		additions: z.number().int().nonnegative().nullable().optional(),
		deletions: z.number().int().nonnegative().nullable().optional(),
		changedFiles: z.number().int().nonnegative().nullable().optional(),
		commits: z.number().int().nonnegative().nullable().optional(),
		comments: z.number().int().nonnegative().nullable().optional(),
		reviewComments: z.number().int().nonnegative().nullable().optional(),
		/** Provider-side PR creation time (epoch ms). */
		openedAt: z.number().nullable().optional(),
		/** Provider-side PR last-update time (epoch ms). */
		updatedAt: z.number().nullable().optional(),
		labels: z.array(z.string()).nullable().optional(),
		mergeableState: z.string().nullable().optional(),
		requestedReviewers: z.array(z.string()).nullable().optional(),
		/**
		 * AM-2: authoritative facts projected from the same read. All
		 * nullable+optional so older snapshots keep validating.
		 */
		baseSha: z.string().nullable().optional(),
		/** `null` when GitHub has not computed mergeability yet. */
		mergeable: z.boolean().nullable().optional(),
		authorLogin: z.string().nullable().optional(),
		/** Native GitHub auto-merge enabled for the PR (field absent = null). */
		autoMergePresent: z.boolean().nullable().optional(),
	})
	.passthrough();
export type GitHubPrMetadataSnapshot = z.infer<typeof githubPrMetadataSnapshotSchema>;

/**
 * Structured feedback dedupe descriptor (frozen by the comment plan): SHA-256
 * digest of the sorted eligible event-version tokens, the latest-`updatedAt`
 * watermark, and the sorted version tokens at that exact watermark. Never a
 * bare string.
 */
export const githubPrFeedbackFingerprintSchema = z
	.object({
		digest: z.string(),
		latestUpdatedAt: z.number(),
		tokensAtWatermark: z.array(z.string()),
	})
	.passthrough();
export type GitHubPrFeedbackFingerprint = z.infer<typeof githubPrFeedbackFingerprintSchema>;

export const githubPrTaskIdentitySchema = z.object({
	workspaceId: z.string(),
	taskId: z.string(),
});
export type GitHubPrTaskIdentity = z.infer<typeof githubPrTaskIdentitySchema>;

/** Comment automation block (semantics frozen by the comment plan). */
export const githubPrCommentDispatchStatusSchema = z.enum(["queued", "running", "completed", "failed"]);
export type GitHubPrCommentDispatchStatus = z.infer<typeof githubPrCommentDispatchStatusSchema>;

export const githubPrCommentDispatchSchema = z
	.object({
		dispatchId: z.string(),
		/** Null while provably unsent; persisted immediately before invoking chat send. */
		attemptedAt: z.number().nullable(),
		fingerprint: githubPrFeedbackFingerprintSchema,
		ownerRevision: z.number(),
		status: githubPrCommentDispatchStatusSchema,
		turnReference: z.string().nullable(),
		error: z.string().nullable(),
	})
	.passthrough();
export type GitHubPrCommentDispatch = z.infer<typeof githubPrCommentDispatchSchema>;

export const githubPrCommentAutomationSchema = z
	.object({
		repairOwner: githubPrTaskIdentitySchema
			.extend({
				ownerRevision: z.number(),
			})
			.nullable(),
		pendingFeedbackFingerprint: githubPrFeedbackFingerprintSchema.nullable(),
		lastDispatchedFeedbackFingerprint: githubPrFeedbackFingerprintSchema.nullable(),
		debounceDeadline: z.number().nullable(),
		firstPendingAt: z.number().nullable(),
		dispatch: githubPrCommentDispatchSchema.nullable(),
	})
	.passthrough();
export type GitHubPrCommentAutomation = z.infer<typeof githubPrCommentAutomationSchema>;

/** Merge completion binding on a task binding (semantics frozen by the merge plan). */
export const githubPrMergeCompletionStatusSchema = z.enum(["pending", "completed", "blocked"]);
export type GitHubPrMergeCompletionStatus = z.infer<typeof githubPrMergeCompletionStatusSchema>;

export const githubPrMergeCompletionSchema = z
	.object({
		schemaVersion: z.literal(GITHUB_PR_TRACKING_RECORD_SCHEMA_VERSION),
		workspaceId: z.string(),
		taskId: z.string(),
		linkGeneration: z.number().int().nonnegative(),
		/** Canonical PR identity this binding was selected against. */
		prKey: z.string(),
		finalHeadSha: z.string().nullable(),
		baseRepository: z.string().nullable(),
		baseRef: z.string().nullable(),
		mergeCommitSha: z.string().nullable(),
		mergedAt: z.number().nullable(),
		observedAt: z.number(),
		status: githubPrMergeCompletionStatusSchema,
		completedAt: z.number().nullable(),
		error: z.string().nullable(),
	})
	.passthrough();
export type GitHubPrMergeCompletion = z.infer<typeof githubPrMergeCompletionSchema>;

/**
 * Owner/operation reservation block (fenced durable intent). Reservations are
 * record entries mutated through short CAS operations under the single
 * tracking-registry mutex; they are never held while awaiting network/model work.
 */
export const githubPrOperationReservationStateSchema = z.enum(["none", "reserved"]);
export type GitHubPrOperationReservationState = z.infer<typeof githubPrOperationReservationStateSchema>;

export const githubPrOperationReservationSchema = z
	.object({
		ownerRevision: z.number().int().nonnegative(),
		fencingGeneration: z.number().int().nonnegative(),
		state: githubPrOperationReservationStateSchema,
		reservedBy: githubPrTaskIdentitySchema.nullable(),
		/** Operation kind holding the reservation (e.g. "comment_followup"). */
		reservedOperation: z.string().nullable(),
		/** Set while an explicit repair-owner transfer handoff is in progress. */
		transferHandoff: z
			.object({
				fromWorkspaceId: z.string(),
				fromTaskId: z.string(),
				toWorkspaceId: z.string(),
				toTaskId: z.string(),
				handedOffAt: z.number(),
			})
			.passthrough()
			.nullable(),
	})
	.passthrough();
export type GitHubPrOperationReservation = z.infer<typeof githubPrOperationReservationSchema>;

// ── AM-3: auto-merge eligibility (pure evaluation + persisted summary) ──────

export const AUTO_MERGE_ELIGIBILITY_SCHEMA_VERSION = 1;

/**
 * Machine-readable eligibility outcome. `blocked` is a structural /
 * permission / configuration problem; `waiting` is a normal pending
 * condition (checks, approval, threads, in-flight operations).
 */
export const autoMergeEligibilityKindSchema = z.enum(["eligible", "waiting", "blocked"]);
export type AutoMergeEligibilityKind = z.infer<typeof autoMergeEligibilityKindSchema>;

/** One machine-readable blocker with a short human-facing message. */
export const autoMergeEligibilityBlockerSchema = z.object({
	code: z.string().min(1),
	message: z.string().min(1),
});
export type AutoMergeEligibilityBlocker = z.infer<typeof autoMergeEligibilityBlockerSchema>;

/**
 * Transient result of one pure eligibility evaluation (never persisted
 * whole; a projection is persisted on the task binding).
 */
export const autoMergeEligibilityResultSchema = z.object({
	schemaVersion: z.literal(AUTO_MERGE_ELIGIBILITY_SCHEMA_VERSION),
	kind: autoMergeEligibilityKindSchema,
	/** Blockers in fixed priority order (empty when eligible). */
	blockers: z.array(autoMergeEligibilityBlockerSchema),
	evaluatedAt: z.number(),
	headSha: z.string().nullable(),
	baseSha: z.string().nullable(),
	/** The policy revision the evaluation targeted (the task's armed revision). */
	policyRevision: z.number().int().nonnegative(),
	evidenceCheckedAt: z.number(),
	evidenceAgeMs: z.number().int().nonnegative(),
});
export type AutoMergeEligibilityResult = z.infer<typeof autoMergeEligibilityResultSchema>;

/** Cap on the blocker codes persisted in an eligibility summary (shared with the evaluator). */
export const AUTO_MERGE_ELIGIBILITY_SUMMARY_MAX_CODES = 10;

/**
 * Cap on one persisted blocker message (shared with the evaluator, which truncates
 * to exactly this many characters so a long diagnostic never fails validation).
 */
export const AUTO_MERGE_ELIGIBILITY_SUMMARY_MAX_MESSAGE_LENGTH = 1000;

/**
 * The small eligibility summary/diagnostic persisted on the task binding
 * (a projection of the full result; at most this summary).
 */
export const autoMergeEligibilitySummarySchema = z
	.object({
		schemaVersion: z.literal(AUTO_MERGE_ELIGIBILITY_SCHEMA_VERSION),
		kind: autoMergeEligibilityKindSchema,
		/** Ordered blocker codes, capped by the constant above. */
		codes: z.array(z.string().min(1)).max(AUTO_MERGE_ELIGIBILITY_SUMMARY_MAX_CODES),
		/** Bounded diagnostic messages; absent on summaries written by older runtimes. */
		blockers: z
			.array(
				autoMergeEligibilityBlockerSchema.extend({
					message: z.string().min(1).max(AUTO_MERGE_ELIGIBILITY_SUMMARY_MAX_MESSAGE_LENGTH),
				}),
			)
			.max(AUTO_MERGE_ELIGIBILITY_SUMMARY_MAX_CODES)
			.optional(),
		evaluatedAt: z.number(),
		headSha: z.string().nullable(),
		baseSha: z.string().nullable(),
		policyRevision: z.number().int().nonnegative(),
		evidenceCheckedAt: z.number(),
	})
	.passthrough();
export type AutoMergeEligibilitySummary = z.infer<typeof autoMergeEligibilitySummarySchema>;

/** Merge methods the GitHub merge API accepts (AM-1 policy + AM-4 attempt). */
export const autoMergePolicyMergeMethodSchema = z.enum(["merge", "squash", "rebase"]);
export type AutoMergePolicyMergeMethod = z.infer<typeof autoMergePolicyMergeMethodSchema>;

// ── AM-4: durable auto-merge attempt journal ─────────────────────────────────

export const AUTO_MERGE_ATTEMPT_SCHEMA_VERSION = 1;

/**
 * AM-4: attempt states: `attempting` (journal persisted before the GitHub
 * call; an unknown outcome stays blocked) → `merged_confirmed` (a remote
 * observation verified the merge) | `waiting` (precondition drift; ordinary
 * polling resumes) | `needs_attention` (terminal; operator action required).
 */
export const autoMergeAttemptStateSchema = z.enum(["attempting", "merged_confirmed", "waiting", "needs_attention"]);
export type AutoMergeAttemptState = z.infer<typeof autoMergeAttemptStateSchema>;

/**
 * AM-4: the small durable journal entry persisted on the task binding
 * BEFORE the merge call. One attempt per immutable evidence identity
 * (`canonicalPrKey`, head SHA, base SHA, policy revision) — a retry for the
 * same identity updates this entry instead of appending. Never holds
 * secrets or review bodies: evidence SHAs and blocker codes only.
 */
export const autoMergeAttemptSchema = z
	.object({
		schemaVersion: z.literal(AUTO_MERGE_ATTEMPT_SCHEMA_VERSION),
		/** SHA-256 of `${canonicalPrKey}|${headSha}|${baseSha}|${policyRevision}`. */
		attemptId: z.string().min(1),
		canonicalPrKey: z.string().min(1),
		headSha: z.string().min(1),
		baseSha: z.string().min(1),
		policyRevision: z.number().int().nonnegative(),
		mergeMethod: autoMergePolicyMergeMethodSchema,
		/** First attempt start for this identity (durable audit timestamp). */
		startedAt: z.number(),
		state: autoMergeAttemptStateSchema,
		/** Blocker code, failure category, or confirmation message. */
		reason: z.string().nullable(),
		/** The remote-confirmed merge commit (merged_confirmed only). */
		mergeCommitSha: z.string().nullable(),
		finishedAt: z.number().nullable(),
	})
	.passthrough();
export type AutoMergeAttempt = z.infer<typeof autoMergeAttemptSchema>;

/** Durable replay cursors live on each task binding, per consumer kind. */
export const githubPrReplayCursorsSchema = z
	.object({
		comments: z.number().int().nonnegative().optional(),
		mergeCompletion: z.number().int().nonnegative().optional(),
		autoMerge: z.number().int().nonnegative().optional(),
	})
	.passthrough();
export type GitHubPrReplayCursors = z.infer<typeof githubPrReplayCursorsSchema>;

export const githubPrTerminalStopReasonSchema = z.enum([
	/** Transient: bounded merge-reconciliation episode still within its read budget. */
	"merged_reconciling",
	/** Terminal: reconciliation read budget exhausted without resolution (needs human). */
	"merged_unresolved",
	/** Terminal: merge completion already consumed for this binding. */
	"merged_completed",
	/** Terminal: PR closed without merging. */
	"closed_unmerged",
	/** Task in Backlog/Done/Trash. */
	"inactive_task",
	/** Both task checkboxes disabled. */
	"no_enabled_consumers",
	/** Unsupported provider/host or ambiguous PR selection. */
	"unsupported_host",
	"ambiguous_selection",
]);
export type GitHubPrTerminalStopReason = z.infer<typeof githubPrTerminalStopReasonSchema>;

export const githubPrTaskBindingSchema = z
	.object({
		workspaceId: z.string(),
		taskId: z.string(),
		/**
		 * Monotonic per-binding link generation. Re-establishing a subscription for
		 * the same handled PR increments the generation without erasing consumed
		 * markers (terminalStop / mergeCompletion survive).
		 */
		linkGeneration: z.number().int().nonnegative(),
		linkedAt: z.number(),
		/** Persisted terminal observation + stop reason; restart cannot rearm from it. */
		terminalStop: z
			.object({
				reason: githubPrTerminalStopReasonSchema,
				observedAt: z.number(),
				/** Remote reads used by the terminal reconciliation episode. */
				reconciliationReads: z.number().int().nonnegative(),
			})
			.passthrough()
			.nullable(),
		mergeCompletion: githubPrMergeCompletionSchema.nullable(),
		/**
		 * AM-3: the small persisted auto-merge eligibility summary/diagnostic
		 * (a projection of the last pure evaluation). Absent on older records.
		 */
		autoMerge: autoMergeEligibilitySummarySchema.nullable().optional(),
		/**
		 * AM-4: the durable auto-merge attempt journal for this task binding
		 * (one entry per immutable evidence identity). Absent on older records.
		 */
		autoMergeAttempt: autoMergeAttemptSchema.nullable().optional(),
		replayCursors: githubPrReplayCursorsSchema,
	})
	.passthrough();
export type GitHubPrTaskBinding = z.infer<typeof githubPrTaskBindingSchema>;

// ── AUTOREV-03: durable auto-review runs, receipts, and episode budget ─────

export const AUTO_REVIEW_RUN_RECEIPT_SCHEMA_VERSION = 1;
/** Bound the per-PR receipt history; oldest terminal entries are pruned. */
export const AUTO_REVIEW_MAX_RUNS_PER_PR = 32;

/**
 * Durable auto-review run states. `queued` is scheduled-but-not-launched
 * work; `running` has a persisted launch intent; `submitted` is a completed
 * publication (AUTOREV-05); `stale` is invalidated by a head/base/policy or
 * selection change; `blocked` is a configuration/evidence blocker;
 * `iteration_limit_reached` is the shared episode cap; `needs_attention`
 * is an ambiguous outcome (e.g. a crash after a possible write) that must
 * never trigger a blind duplicate review.
 */
export const autoReviewRunStateSchema = z.enum([
	"queued",
	"running",
	"submitted",
	"stale",
	"blocked",
	"iteration_limit_reached",
	"needs_attention",
]);
export type AutoReviewRunState = z.infer<typeof autoReviewRunStateSchema>;

/**
 * Effective CI policy for an auto-review run. `inherit` reuses the
 * repository's auto-merge policy required checks WITHOUT needing auto-merge
 * arming; `missing` is a clear configuration state (never an empty pass).
 * An explicit no-CI policy is not supported in V1.
 */
export const autoReviewCiPolicyStateSchema = z.enum(["inherit", "missing"]);
export type AutoReviewCiPolicyState = z.infer<typeof autoReviewCiPolicyStateSchema>;

export const autoReviewCiPolicySchema = z
	.object({
		state: autoReviewCiPolicyStateSchema,
		/** Auto-merge policy revision the monitored checks came from. */
		policyRevision: z.number().int().nonnegative().nullable(),
		monitoredChecks: z.array(z.string().min(1)).max(100),
	})
	.passthrough();
export type AutoReviewCiPolicy = z.infer<typeof autoReviewCiPolicySchema>;

/** AUTOREV-05: durable publication attempt journal, persisted before a write. */
export const AUTO_REVIEW_PUBLICATION_JOURNAL_SCHEMA_VERSION = 1;
export const autoReviewPublicationJournalSchema = z
	.object({
		schemaVersion: z.literal(AUTO_REVIEW_PUBLICATION_JOURNAL_SCHEMA_VERSION),
		canonicalPrKey: z.string().min(1),
		fingerprint: z.string().min(1),
		publicationMarker: z.string().min(1),
		candidateDigest: z.string().min(1),
		repository: z.string().min(1),
		prNumber: z.number().int().positive(),
		headSha: z.string().min(1),
		baseSha: z.string().nullable(),
		actorLogin: z.string().min(1),
		accessScopeId: z.string().min(1),
		event: z.enum(["COMMENT", "APPROVE"]),
		journaledAt: z.number(),
		published: z.boolean(),
		reviewId: z.number().nullable(),
		readBackState: z.string().nullable(),
		error: z.string().nullable(),
	})
	.passthrough();
export type AutoReviewPublicationJournal = z.infer<typeof autoReviewPublicationJournalSchema>;

/**
 * One durable auto-review run receipt. The `fingerprint` is the stable
 * logical review identity (repository + canonical PR + exact head/base/
 * merge-base SHAs + effective harness + harness/prompt revisions + approval
 * policy + access scope + CI policy revision) — NEVER the mutable iteration
 * count. `attempt` is the separate launch counter.
 */
export const autoReviewRunReceiptSchema = z
	.object({
		schemaVersion: z.literal(AUTO_REVIEW_RUN_RECEIPT_SCHEMA_VERSION),
		fingerprint: z.string().min(1),
		canonicalPrKey: z.string().min(1),
		workspaceId: z.string(),
		taskId: z.string(),
		headSha: z.string().nullable(),
		baseSha: z.string().nullable(),
		mergeBaseSha: z.string().nullable(),
		harnessId: z.string().nullable(),
		/** Revision of the harness adapter/asset bundle (hash of the catalog entry). */
		harnessRevision: z.string(),
		/** Revision of the effective prompt template (hash of its text). */
		promptRevision: z.string(),
		canApprove: z.boolean(),
		accessScopeId: z.string(),
		ciPolicy: autoReviewCiPolicySchema,
		state: autoReviewRunStateSchema,
		/** Blocker code or diagnostic for blocked/stale/needs_attention states. */
		reason: z.string().nullable(),
		/** Launch/attempt counter, separate from the stable fingerprint. */
		attempt: z.number().int().nonnegative(),
		launchedAt: z.number().nullable(),
		createdAt: z.number(),
		updatedAt: z.number(),
		/** AUTOREV-05: publication attempt persisted before and after the write. */
		publicationJournal: autoReviewPublicationJournalSchema.nullable().optional(),
	})
	.passthrough();
export type AutoReviewRunReceipt = z.infer<typeof autoReviewRunReceiptSchema>;

/**
 * The activated-episode shared iteration budget, persisted per PR record.
 * An episode activates only when rollout is `active` AND at least one actual
 * auto-review worker launch has occurred; while off/dry-run or before that
 * first launch, legacy comment-repair behavior is unchanged. `launchesUsed`
 * counts actual review + automatic comment-repair worker launches across
 * head changes and restarts; operator-initiated conflict repair is excluded.
 * `capNotifiedAt` is the one-shot notification marker (survives restarts).
 */
export const autoReviewEpisodeSchema = z
	.object({
		activated: z.boolean(),
		activatedAt: z.number().nullable(),
		launchesUsed: z.number().int().nonnegative(),
		capNotifiedAt: z.number().nullable(),
	})
	.passthrough();
export type AutoReviewEpisode = z.infer<typeof autoReviewEpisodeSchema>;

export const autoReviewStateSchema = z
	.object({
		schemaVersion: z.literal(AUTO_REVIEW_RUN_RECEIPT_SCHEMA_VERSION),
		episode: autoReviewEpisodeSchema.nullable(),
		runs: z.array(autoReviewRunReceiptSchema).max(AUTO_REVIEW_MAX_RUNS_PER_PR),
	})
	.passthrough();
export type AutoReviewState = z.infer<typeof autoReviewStateSchema>;

/**
 * The durable GitHub PR tracking record: one per canonical PR identity, stored
 * under the runtime home, schema version 1, revision-checked atomic updates.
 * All record-level objects are passthrough: fields added by newer builds are
 * preserved through revision-checked updates instead of being stripped.
 */
export const githubPrTrackingRecordSchema = z
	.object({
		schemaVersion: z.literal(GITHUB_PR_TRACKING_RECORD_SCHEMA_VERSION),
		revision: z.number().int().nonnegative(),
		updatedAt: z.number(),
		canonicalPrKey: z.string(),
		provider: z.literal("github"),
		host: z.string(),
		repository: z.string(),
		number: z.number().int().positive(),
		/**
		 * Timestamp the record was first observed orphaned (no current card links
		 * this PR); starts the 24-hour retention clock. Null while linked.
		 */
		orphanedAt: z.number().nullable(),
		/** Authorized metadata snapshots keyed by opaque accessScopeId. */
		snapshots: z.record(z.string(), githubPrMetadataSnapshotSchema),
		taskBindings: z.array(githubPrTaskBindingSchema),
		commentAutomation: githubPrCommentAutomationSchema,
		reservation: githubPrOperationReservationSchema,
		/**
		 * AUTOREV-03: durable auto-review run receipts + activated-episode
		 * iteration budget. Absent/null on older records (no migration).
		 */
		autoReview: autoReviewStateSchema.nullable().optional(),
	})
	.passthrough();
export type GitHubPrTrackingRecord = z.infer<typeof githubPrTrackingRecordSchema>;

// ── Transient normalized observation types (never persisted whole) ───────────

/** Author classification carried by every normalized feedback event. */
export const githubPrFeedbackAuthorKindSchema = z.enum(["human", "bot"]);
export type GitHubPrFeedbackAuthorKind = z.infer<typeof githubPrFeedbackAuthorKindSchema>;

/**
 * Normalized feedback event. The foundation normalizes and exposes the full
 * feedback with classification metadata; the bot/eligibility policy is applied
 * downstream (COMMENT-0), never by the foundation.
 */
export const githubPrNormalizedFeedbackEventSchema = z.object({
	kind: z.enum(["review", "inline_comment", "conversation_comment"]),
	providerId: z.string(),
	authorLogin: z.string(),
	authorKind: githubPrFeedbackAuthorKindSchema,
	/** True when the author is the service's own authenticated account. */
	isOwnAccount: z.boolean(),
	/** Reviews only: submitted (published) vs pending (unpublished). */
	reviewState: z.enum(["submitted", "pending"]).nullable(),
	/** Inline comments only: thread resolved flag (null when not thread-scoped). */
	threadResolved: z.boolean().nullable(),
	/**
	 * Inline comments only: thread deleted flag. Outdated (diff moved) is NOT
	 * treated as deleted and is carried separately in `threadOutdated`.
	 */
	threadDeleted: z.boolean().nullable(),
	/** Inline comments only: thread outdated flag (diff moved under the comment). */
	threadOutdated: z.boolean().nullable(),
	updatedAt: z.number(),
	/** SHA-256 digest of the event body (bodies themselves stay transient). */
	bodyDigest: z.string(),
});
export type GitHubPrNormalizedFeedbackEvent = z.infer<typeof githubPrNormalizedFeedbackEventSchema>;

/** Per-source completeness: a snapshot publishes only after all pages succeed. */
export const githubPrFeedbackCompletenessSchema = z.object({
	reviews: z.boolean(),
	conversationComments: z.boolean(),
	inlineComments: z.boolean(),
	threads: z.boolean(),
});
export type GitHubPrFeedbackCompleteness = z.infer<typeof githubPrFeedbackCompletenessSchema>;

/**
 * Transient normalized snapshot (metadata + optional feedback) labelled as-of
 * `checkedAt`. Stale once older than one poll interval plus backoff jitter;
 * invalidated on auth-context change.
 */
export const githubPrNormalizedSnapshotSchema = z.object({
	canonicalPrKey: z.string(),
	accessScopeId: z.string(),
	checkedAt: z.number(),
	metadata: githubPrMetadataSnapshotSchema,
	feedback: z.array(githubPrNormalizedFeedbackEventSchema).nullable(),
	feedbackCompleteness: githubPrFeedbackCompletenessSchema.nullable(),
});
export type GitHubPrNormalizedSnapshot = z.infer<typeof githubPrNormalizedSnapshotSchema>;

// ── PRTRACK-1: frozen consumer API (request/response contracts) ────────────
//
// These schemas freeze the consumer surface the comment-handling (COMMENT-0)
// and merge-tracking (MERGE-1) features build on. Downstream features add
// consumer modules and targeted existing API integrations, never new pollers,
// settings plumbing, or ownership primitives.

// ── Settings, selection, resume, tracking state ─────────────────────────────

export const runtimeTaskPrSettingsRequestSchema = z.object({
	taskId: z.string().min(1),
	/** undefined = keep current; explicit boolean overwrites. */
	autoAddressComments: z.boolean().optional(),
	/** undefined = keep current; explicit boolean overwrites. */
	autoFinishOnMerge: z.boolean().optional(),
	/**
	 * Undefined = keep current; explicit boolean saves the preference.
	 * The server binds ready tasks to the selected/sole PR repository policy;
	 * missing setup leaves the preference enabled but execution unarmed.
	 */
	autoMergeWhenApproved: z.boolean().optional(),
	/** AUTOREV-01: undefined = keep current; explicit boolean overwrites. Default on. */
	autoPrReviewEnabled: z.boolean().optional(),
	/** AUTOREV-01: undefined = keep current; null = reset to inherit global; string = set concrete harness. */
	autoReviewHarnessOverride: z.string().nullable().optional(),
	/** AUTOREV-01: undefined = keep current; null = reset to inherit global; 1–64 = set override. */
	autoReviewMaxIterationsOverride: runtimeAutoReviewMaxIterationsSchema.nullable().optional(),
	/** AUTOREV-01: undefined = keep current; null = reset to inherit global; boolean = set override. */
	autoReviewCanApproveOverride: z.boolean().nullable().optional(),
	/**
	 * Revision-checked: must equal the card's current `settingsRevision`
	 * (absent reads as 0). A mismatch is a conflict, never a silent overwrite.
	 */
	expectedSettingsRevision: z.number().int().nonnegative().optional(),
});
export type RuntimeTaskPrSettingsRequest = z.infer<typeof runtimeTaskPrSettingsRequestSchema>;

export const runtimeTaskPrSettingsResponseSchema = z.object({
	ok: z.boolean(),
	taskId: z.string(),
	autoAddressComments: z.boolean(),
	autoFinishOnMerge: z.boolean(),
	autoMergeWhenApproved: z.boolean(),
	/** AUTOREV-01: effective auto-review enabled (default true when absent). */
	autoPrReviewEnabled: z.boolean(),
	/** AUTOREV-01: task harness override (null = inherit global). */
	autoReviewHarnessOverride: z.string().nullable(),
	/** AUTOREV-01: task iteration override (null = inherit global). */
	autoReviewMaxIterationsOverride: runtimeAutoReviewMaxIterationsSchema.nullable(),
	/** AUTOREV-01: task approve override (null = inherit global). */
	autoReviewCanApproveOverride: z.boolean().nullable(),
	/** The repository policy revision the opt-in is armed against (null = not armed). */
	armedAutoMergePolicyRevision: z.number().nullable(),
	selectedAutomationPrKey: z.string().nullable(),
	settingsRevision: z.number().int().nonnegative(),
	/**
	 * "conflict" (stale expectedSettingsRevision) | "missing_task" |
	 * "no_selected_pr" (enabling auto-merge without a resolvable selected
	 * Automation PR) | "no_policy" (no current auto-merge policy for the
	 * selected PR's repository) | "invalid".
	 */
	reason: z.enum(["conflict", "missing_task", "no_selected_pr", "no_policy", "invalid"]).nullable(),
	error: z.string().nullable(),
});
export type RuntimeTaskPrSettingsResponse = z.infer<typeof runtimeTaskPrSettingsResponseSchema>;

// ── AM-1: per-repository auto-merge policy ───────────────────────────────────

/**
 * AM-1: the small versioned policy for one normalized canonical GitHub
 * `owner/repo`. `requiredChecks` is an explicit, nonempty, unique set of
 * exact (case-sensitive) GitHub check names — never an empty list, never a
 * wildcard expansion or an implicit "all required checks"
 * fallback. No tokens or credentials live in this record.
 */
export const autoMergePolicySchema = z.object({
	/** Normalized canonical GitHub `owner/repo` (lowercase). */
	repository: z.string(),
	/** Nonempty, unique, trimmed, case-sensitive exact GitHub check names. */
	requiredChecks: z.array(z.string()).min(1),
	mergeMethod: autoMergePolicyMergeMethodSchema,
	revision: z.number().int().nonnegative(),
	updatedAt: z.number(),
});
export type AutoMergePolicy = z.infer<typeof autoMergePolicySchema>;

export const autoMergePolicyGetRequestSchema = z.object({
	repository: z.string().min(1),
});
export type AutoMergePolicyGetRequest = z.infer<typeof autoMergePolicyGetRequestSchema>;

export const autoMergePolicyGetResponseSchema = z.object({
	ok: z.boolean(),
	/** Normalized repository key ("" when the input does not normalize). */
	repository: z.string(),
	/** Null when the repository has no policy (missing or malformed store). */
	policy: autoMergePolicySchema.nullable(),
});
export type AutoMergePolicyGetResponse = z.infer<typeof autoMergePolicyGetResponseSchema>;

export const autoMergePolicyUpdateRequestSchema = z.object({
	repository: z.string().min(1),
	/** Explicit exact GitHub check names; the server trims, rejects malformed entries. */
	requiredChecks: z.array(z.string()),
	/** Defaults to "merge" when omitted. */
	mergeMethod: autoMergePolicyMergeMethodSchema.optional(),
	/**
	 * Revision-checked: must equal the stored policy revision (a missing
	 * policy reads as 0). A mismatch is a conflict, never a silent overwrite.
	 */
	expectedRevision: z.number().int().nonnegative().optional(),
});
export type AutoMergePolicyUpdateRequest = z.infer<typeof autoMergePolicyUpdateRequestSchema>;

export const autoMergePolicyUpdateResponseSchema = z.object({
	ok: z.boolean(),
	repository: z.string(),
	policy: autoMergePolicySchema.nullable(),
	/**
	 * "invalid" (unnormalizable repository or malformed checks) |
	 * "conflict" (stale expectedRevision) | "malformed" (store file corrupt).
	 */
	reason: z.enum(["invalid", "conflict", "malformed"]).nullable(),
});
export type AutoMergePolicyUpdateResponse = z.infer<typeof autoMergePolicyUpdateResponseSchema>;

// ── AM-5: operator-facing check-name suggestions (read-only) ────────────────

/** One observed check name with the evidence sources that reported it. */
export const autoMergeCheckCandidateSchema = z.object({
	/** Exact (case-sensitive) GitHub check-run `name` / status `context`. */
	name: z.string().min(1),
	/** The effective evidence sources carrying this name (check_run, commit_status). */
	sources: z.array(z.enum(["check_run", "commit_status"])).min(1),
});
export type AutoMergeCheckCandidate = z.infer<typeof autoMergeCheckCandidateSchema>;

export const autoMergeCheckCandidatesRequestSchema = z.object({
	taskId: z.string().min(1),
});
export type AutoMergeCheckCandidatesRequest = z.infer<typeof autoMergeCheckCandidatesRequestSchema>;

/**
 * AM-5: operator confirmation aid for configuring a repository CI policy.
 * Suggests the exact check names observed on the task's selected Automation
 * PR's current head from one bounded, coalesced evidence read. Suggestions
 * only: the operator must confirm names before saving a policy (no
 * autofill, no write here).
 */
export const autoMergeCheckCandidatesResponseSchema = z.object({
	ok: z.boolean(),
	/** Normalized repository of the selected PR (the policy key); null when the selected PR cannot be resolved. */
	repository: z.string().nullable(),
	/** Suggested names, sorted, deduplicated by exact name. */
	candidates: z.array(autoMergeCheckCandidateSchema),
	/** Head SHA the candidates were observed on (null when unknown). */
	headSha: z.string().nullable(),
	checkedAt: z.number().nullable(),
	/**
	 * "missing_task" | "no_selected_pr" | "ambiguous_selection" |
	 * "unsupported_host" | "coordinator_unavailable" | "evidence_incomplete".
	 */
	error: z.string().nullable(),
});
export type AutoMergeCheckCandidatesResponse = z.infer<typeof autoMergeCheckCandidatesResponseSchema>;

// ── AM-2: transient auto-merge evidence envelopes (read-only) ───────────────

/**
 * AM-2: one coherent, exact-head GitHub evidence snapshot for a canonical PR.
 * Transient only (never persisted whole): the caller (AM-3) derives a small
 * eligibility summary. `complete` is true only when every source was read to
 * completion AND the head/base identity was unchanged between the first and
 * the final metadata read. Any partial/failed read, head churn, unknown
 * mergeability, or auth problem makes `complete` false with stable reason
 * tokens — unknown evidence is never green.
 */
export const AUTO_MERGE_EVIDENCE_SCHEMA_VERSION = 1;

/** One effective (latest) CI observation for one check name/context. */
export const autoMergeCheckEvidenceSchema = z
	.object({
		kind: z.enum(["check_run", "commit_status"]),
		/** Check-run `name` or status `context` (case-sensitive exact name). */
		name: z.string(),
		/**
		 * Reporting identity: the check-run app integration id, or the
		 * status `creator` login. Null when the provider omitted it.
		 */
		sourceId: z.string().nullable(),
		/** Check-run `status`; commit statuses map to a terminal/in-progress phase. */
		status: z.string().nullable(),
		/** Check-run `conclusion`; commit statuses carry their `state` here. */
		conclusion: z.string().nullable(),
		/** Exact head SHA the observation was collected for. */
		sha: z.string(),
		/** Provider run/status identity (check-run id or status id, as string). */
		runId: z.string(),
		/** Effective-attempt selection timestamp (epoch ms); 0 when omitted. */
		occurredAt: z.number(),
	})
	.passthrough();
export type AutoMergeCheckEvidence = z.infer<typeof autoMergeCheckEvidenceSchema>;

/**
 * One submitted-or-pending GitHub review with its authoritative facts.
 * `state` is the raw REST review state (APPROVED, CHANGES_REQUESTED,
 * COMMENTED, DISMISSED, PENDING, ...): classification happens downstream,
 * never from the (absent) body text.
 */
export const autoMergeReviewEvidenceSchema = z
	.object({
		id: z.string(),
		state: z.string(),
		authorLogin: z.string(),
		authorKind: z.enum(["human", "bot"]),
		isOwnAccount: z.boolean(),
		/** Head SHA the review was submitted against (`commit_id`). */
		commitId: z.string().nullable(),
		submittedAt: z.number().nullable(),
	})
	.passthrough();
export type AutoMergeReviewEvidence = z.infer<typeof autoMergeReviewEvidenceSchema>;

/** Completeness of each evidence source in the envelope. */
export const autoMergeEvidenceSourcesSchema = z
	.object({
		prMetadata: z.boolean(),
		reviews: z.boolean(),
		checkRuns: z.boolean(),
		commitStatuses: z.boolean(),
		reviewThreads: z.boolean(),
	})
	.passthrough();
export type AutoMergeEvidenceSources = z.infer<typeof autoMergeEvidenceSourcesSchema>;

export const autoMergeEvidenceEnvelopeSchema = z
	.object({
		schemaVersion: z.literal(AUTO_MERGE_EVIDENCE_SCHEMA_VERSION),
		accessScopeId: z.string(),
		/** End of the coherent collection window (epoch ms). */
		checkedAt: z.number(),
		/** Repository policy revision this evidence was read for. */
		policyRevision: z.number().int().nonnegative(),
		/** Null when the initial metadata read failed. */
		headSha: z.string().nullable(),
		baseSha: z.string().nullable(),
		baseRepository: z.string().nullable(),
		baseRef: z.string().nullable(),
		headRepository: z.string().nullable(),
		headRef: z.string().nullable(),
		prState: z.enum(["open", "closed", "draft", "merged", "unknown"]),
		draft: z.boolean(),
		/** Null = unknown (never computed by GitHub, or metadata unread). */
		mergeable: z.boolean().nullable(),
		mergeableState: z.string().nullable(),
		authorLogin: z.string().nullable(),
		autoMergePresent: z.boolean().nullable(),
		sources: autoMergeEvidenceSourcesSchema,
		/** Legacy thread diagnostic; current merge evidence leaves it null (not a merge gate). */
		unresolvedActiveThreads: z.number().int().nonnegative().nullable(),
		complete: z.boolean(),
		/** Stable reason tokens (empty when complete). */
		reasons: z.array(z.string()),
		/** All submitted/pending reviews, in provider order. */
		reviews: z.array(autoMergeReviewEvidenceSchema),
		/** Effective latest check-run attempt per check name. */
		checks: z.array(autoMergeCheckEvidenceSchema),
		/** Effective latest commit status per context. */
		statuses: z.array(autoMergeCheckEvidenceSchema),
	})
	.passthrough();
export type AutoMergeEvidenceEnvelope = z.infer<typeof autoMergeEvidenceEnvelopeSchema>;

export const runtimeTaskAutomationPrSelectRequestSchema = z.object({
	taskId: z.string().min(1),
	/**
	 * Canonical PR key to select explicitly. Absent = auto-select: when
	 * exactly one link matches the task's repository and actual
	 * delivery/head branch, it is selected; otherwise the response reports
	 * the ambiguity blocker. Null = clear the selection.
	 */
	prKey: z.string().nullable().optional(),
	expectedSettingsRevision: z.number().int().nonnegative().optional(),
});
export type RuntimeTaskAutomationPrSelectRequest = z.infer<typeof runtimeTaskAutomationPrSelectRequestSchema>;

export const runtimeTaskAutomationPrSelectResponseSchema = z.object({
	ok: z.boolean(),
	taskId: z.string(),
	selectedAutomationPrKey: z.string().nullable(),
	settingsRevision: z.number().int().nonnegative(),
	/** Canonical keys of links eligible for selection (task repo + head branch match). */
	candidates: z.array(z.string()),
	/** "ambiguous" when multiple candidates exist and no explicit choice was given. */
	blocker: z.enum(["ambiguous", "unsupported_host", "no_matching_link", "conflict", "missing_task"]).nullable(),
	error: z.string().nullable(),
});
export type RuntimeTaskAutomationPrSelectResponse = z.infer<typeof runtimeTaskAutomationPrSelectResponseSchema>;

export const runtimeTaskPrTrackingResumeRequestSchema = z.object({
	taskId: z.string().min(1),
});
export type RuntimeTaskPrTrackingResumeRequest = z.infer<typeof runtimeTaskPrTrackingResumeRequestSchema>;

export const runtimeTaskPrTrackingResumeResponseSchema = z.object({
	ok: z.boolean(),
	/** True when the one-shot fresh read confirmed open/draft and eligibility holds. */
	resumed: z.boolean(),
	/** "no_subscription" | "auth" | "scope" | "record" | "no_binding" | "still_terminal" | "ineligible" | "unsupported_host" | "failed". */
	reason: z
		.enum([
			"no_subscription",
			"auth",
			"scope",
			"record",
			"no_binding",
			"still_terminal",
			"ineligible",
			"unsupported_host",
			"failed",
		])
		.nullable(),
	error: z.string().nullable(),
});
export type RuntimeTaskPrTrackingResumeResponse = z.infer<typeof runtimeTaskPrTrackingResumeResponseSchema>;

/**
 * PCR-1: the conflict block on the task tracking state — the trigger signal
 * for the explicit Resolve-conflicts action, independent of the auto-merge
 * opt-in (a button driven off `deriveAutoMergeStatus()` would be dead for
 * most cards). `state` follows the fixed resolution order in
 * `src/pr-tracking/pr-conflict-state.ts`: provider snapshot first, advisory
 * local probe as the fallback, then unknown/unsupported with a `note`.
 */
export const runtimePrConflictStateSchema = z.object({
	/** `clean` is only ever reported from a provider snapshot, never a probe. */
	state: z.enum(["clean", "conflicting", "unknown", "unsupported"]),
	/** The canonical PR key this block is scoped to. */
	prKey: z.string().nullable(),
	headRef: z.string().nullable(),
	baseRef: z.string().nullable(),
	headSha: z.string().nullable(),
	baseSha: z.string().nullable(),
	checkedAt: z.number().nullable(),
	source: z.enum(["provider_snapshot", "local_probe", "none"]),
	/** "GitHub is still computing mergeability", "gh unavailable", … */
	note: z.string().nullable(),
});
export type RuntimePrConflictState = z.infer<typeof runtimePrConflictStateSchema>;

/**
 * PCR-2: dispatch the server-rendered conflict-repair turn to the task's own
 * agent session. The PR is named by the row the user clicked, never by
 * "whichever PR the automation would pick".
 */
export const runtimePrConflictRepairRequestSchema = z.object({
	taskId: z.string().min(1),
	prKey: z.string().min(1),
});
export type RuntimePrConflictRepairRequest = z.infer<typeof runtimePrConflictRepairRequestSchema>;

export const runtimePrConflictRepairResponseSchema = z.object({
	ok: z.boolean(),
	taskId: z.string(),
	prKey: z.string().nullable(),
	/** The head SHA the repair was keyed against (null on refusal). */
	headSha: z.string().nullable(),
	dispatchedAt: z.number().nullable(),
	/** Stable machine-readable refusal reason (null when ok). */
	reason: z
		.enum([
			"no_task",
			"inactive_task",
			"no_automation_pr",
			"pr_mismatch",
			"agent_unsupported",
			"launch_unsupported",
			"worktree_missing",
			"git_operation_in_progress",
			"unmerged_index",
			"writer_active",
			"comment_repair_pending",
			"auto_merge_attempting",
			"already_dispatched",
			"pr_reserved",
			"no_snapshot",
			"pr_not_open",
			"native_auto_merge",
			"head_unknown",
			"clean_merge",
			"invalid_ref",
			"no_head_remote",
			"prompt_invalid",
			"send_failed",
		])
		.nullable(),
	error: z.string().nullable(),
});
export type RuntimePrConflictRepairResponse = z.infer<typeof runtimePrConflictRepairResponseSchema>;

/**
 * PCR-1: force one provider metadata read for the conflict block (the
 * Re-check affordance). Server-side debounced; never claims a green light a
 * provider has not reported.
 */
export const runtimePrConflictRecheckRequestSchema = z.object({
	taskId: z.string().min(1),
	prKey: z.string().min(1),
});
export type RuntimePrConflictRecheckRequest = z.infer<typeof runtimePrConflictRecheckRequestSchema>;

export const runtimePrConflictRecheckResponseSchema = z.object({
	ok: z.boolean(),
	conflict: runtimePrConflictStateSchema.nullable(),
	error: z.string().nullable(),
});
export type RuntimePrConflictRecheckResponse = z.infer<typeof runtimePrConflictRecheckResponseSchema>;

/**
 * Revision-checked task tracking-state diagnostics: the single server source
 * for the UI's active/disabled checkbox state, blockers, owner, reservation,
 * snapshot freshness, and installed-consumer/capability signals.
 */
export const runtimeTaskTrackingStateRequestSchema = z.object({
	taskId: z.string().min(1),
	/** Diagnostic staleness check: mismatch does not fail, it is reported. */
	expectedSettingsRevision: z.number().int().nonnegative().optional(),
});
export type RuntimeTaskTrackingStateRequest = z.infer<typeof runtimeTaskTrackingStateRequestSchema>;

export const runtimePrTaskOwnerSchema = z.object({
	workspaceId: z.string(),
	taskId: z.string(),
	ownerRevision: z.number().int().nonnegative(),
	/** Workspace/task label for the "Repairs owned by …" display. */
	label: z.string().nullable(),
	/** "active" | "disabled" (owner no longer eligible, work stopped, no handoff) | "deleted". */
	state: z.enum(["active", "disabled", "deleted"]),
});
export type RuntimePrTaskOwner = z.infer<typeof runtimePrTaskOwnerSchema>;

export const runtimePrReservationStateSchema = z.object({
	state: z.enum(["none", "reserved"]),
	reservedBy: githubPrTaskIdentitySchema.nullable(),
	reservedOperation: z.string().nullable(),
	fencingGeneration: z.number().int().nonnegative(),
});
export type RuntimePrReservationState = z.infer<typeof runtimePrReservationStateSchema>;

export const runtimeTaskTrackingStateResponseSchema = z.object({
	ok: z.boolean(),
	taskId: z.string(),
	settingsRevision: z.number().int().nonnegative(),
	/** True when the caller's expectedSettingsRevision is stale. */
	staleRevision: z.boolean(),
	autoAddressComments: z.boolean(),
	autoFinishOnMerge: z.boolean(),
	/** The task's auto-merge preference (absent defaults to on). */
	autoMergeWhenApproved: z.boolean(),
	/** AUTOREV-07: effective auto-review enabled (default true when absent). */
	autoPrReviewEnabled: z.boolean(),
	/** AUTOREV-07: task harness override (null = inherit global). */
	autoReviewHarnessOverride: z.string().nullable(),
	/** AUTOREV-07: task iteration override (null = inherit global). */
	autoReviewMaxIterationsOverride: runtimeAutoReviewMaxIterationsSchema.nullable(),
	/** AUTOREV-07: task approve override (null = inherit global). */
	autoReviewCanApproveOverride: z.boolean().nullable(),
	/** AUTOREV-07: effective auto-review settings resolved server-side. */
	autoReviewEffective: runtimeAutoReviewEffectiveSettingsSchema.nullable().optional(),
	/** AUTOREV-07: durable auto-review run receipts + episode budget from the PR record. */
	autoReviewState: autoReviewStateSchema.nullable().optional(),
	/** AM-1: the repository policy revision the opt-in is armed against (null = not armed). */
	armedAutoMergePolicyRevision: z.number().nullable(),
	selectedAutomationPrKey: z.string().nullable(),
	/**
	 * The card's explicit Automation PR selection, validated against its links.
	 * A sole linked PR also suffices for auto-merge via selectedAutomationPrKey.
	 */
	explicitAutomationPrKey: z.string().nullable(),
	/** Eligible for live PR tracking (active card + selected/sole link + installed enabled consumer). */
	eligible: z.boolean(),
	/**
	 * Legacy clean-tree/PR-delivery completion must not run (browser, CLI,
	 * deterministic delivery): an installed enabled consumer owns this task's
	 * linked PR workflow.
	 */
	legacyCompletionGated: z.boolean(),
	/**
	 * autoFinishOnMerge persisted true + merge consumer installed: delivery
	 * with a clean worktree leaves the task In Review, never Done.
	 */
	mergeFinishesInReview: z.boolean(),
	blockers: z.array(
		z.object({
			kind: z.enum([
				"auth",
				"unsupported_host",
				"ambiguous_selection",
				"waiting_for_linked_pr",
				"comments_unsupported",
				"choose_repair_owner",
				"owner_deleted",
				"owner_invalidated",
				"needs_human",
				"scheduler",
			]),
			/** Concise user-facing reason. */
			message: z.string(),
		}),
	),
	/** Per-task agent support: comments serve native Cline, Pi, OpenCode, and Vibe; merge is provider-independent. */
	commentsSupportedForTask: z.boolean(),
	owner: runtimePrTaskOwnerSchema.nullable(),
	/** "Repairs owned by <workspace/task>" label for non-owner tasks. */
	ownerLabel: z.string().nullable(),
	/** Candidate tasks when the repair-owner selection is ambiguous. */
	ownerCandidates: z.array(githubPrTaskIdentitySchema),
	reservation: runtimePrReservationStateSchema,
	snapshot: z
		.object({
			checkedAt: z.number().nullable(),
			isStale: z.boolean(),
			prState: z.enum(["open", "closed", "draft", "merged"]).nullable(),
		})
		.nullable(),
	/** True when a terminal stop marker is set on this task's binding. */
	terminalStop: z
		.object({
			reason: githubPrTerminalStopReasonSchema,
			observedAt: z.number(),
		})
		.nullable(),
	/**
	 * AM-3: the last persisted auto-merge eligibility summary/diagnostic for
	 * this task's binding (null until the first evaluation while opted in).
	 */
	autoMergeEligibility: autoMergeEligibilitySummarySchema.nullable().optional(),
	/**
	 * AM-5: the durable AM-4 auto-merge attempt journal for this task's
	 * binding (null while no attempt was journaled). Read-only: the browser
	 * never writes the journal; the server-side executor owns it.
	 */
	autoMergeAttempt: autoMergeAttemptSchema.nullable().optional(),
	/**
	 * PCR-1: the merge-conflict trigger block for the task's Automation PR
	 * (null while no PR is resolvable). Additive/optional so older casts of
	 * this response keep working.
	 */
	conflict: runtimePrConflictStateSchema.nullable().optional(),
	/**
	 * PCR-2: the durable conflict-repair dispatch record for this task
	 * (projected from the card; null while nothing was dispatched).
	 */
	conflictRepair: runtimeTaskConflictRepairRecordSchema.nullable().optional(),
	error: z.string().nullable(),
});
export type RuntimeTaskTrackingStateResponse = z.infer<typeof runtimeTaskTrackingStateResponseSchema>;

// ── Authorized snapshots ────────────────────────────────────────────────────

export const runtimePrAuthorizedSnapshotRequestSchema = z.object({
	taskId: z.string().min(1),
});
export type RuntimePrAuthorizedSnapshotRequest = z.infer<typeof runtimePrAuthorizedSnapshotRequestSchema>;

export const runtimePrAuthorizedSnapshotResponseSchema = z.object({
	ok: z.boolean(),
	taskId: z.string(),
	/** Versioned: the record revision and snapshot checkedAt the data was read from. */
	version: z.number().int().nonnegative(),
	snapshot: githubPrNormalizedSnapshotSchema.nullable(),
	/** True when no fresh read has completed for this task yet. */
	isStale: z.boolean(),
	checkedAt: z.number().nullable(),
	error: z.string().nullable(),
});
export type RuntimePrAuthorizedSnapshotResponse = z.infer<typeof runtimePrAuthorizedSnapshotResponseSchema>;

export const runtimePrSnapshotRefreshRequestSchema = z.object({
	taskId: z.string().min(1),
});
export type RuntimePrSnapshotRefreshRequest = z.infer<typeof runtimePrSnapshotRefreshRequestSchema>;

export const runtimePrSnapshotRefreshResponseSchema = z.object({
	ok: z.boolean(),
	/** True when this call joined an identical in-flight read (no duplicate request). */
	coalesced: z.boolean(),
	checkedAt: z.number().nullable(),
	error: z.string().nullable(),
});
export type RuntimePrSnapshotRefreshResponse = z.infer<typeof runtimePrSnapshotRefreshResponseSchema>;

// ── PR record mutators (revision-checked, inside the PR record) ─────────────

export const runtimePrCommentDispatchUpdateRequestSchema = z.object({
	taskId: z.string().min(1),
	/** Expected PR-record revision — caller-side CAS (required). */
	expectedRecordRevision: z.number().int().nonnegative(),
	/**
	 * Expected ownerRevision of the caller's owner tenure (absent = any).
	 * A handoff between read and write is a conflict even when the record
	 * revision is unchanged.
	 */
	expectedOwnerRevision: z.number().int().nonnegative().optional(),
	dispatch: githubPrCommentDispatchSchema.nullable(),
});
export type RuntimePrCommentDispatchUpdateRequest = z.infer<typeof runtimePrCommentDispatchUpdateRequestSchema>;

export const runtimePrRecordMutationResponseSchema = z.object({
	ok: z.boolean(),
	/** Current PR-record revision after a successful write. */
	recordRevision: z.number().int().nonnegative().nullable(),
	/** "conflict" (stale record revision) | "not_owner" (caller is not the repair owner) | "missing_task" | "no_record" | "ambiguous_selection". */
	reason: z.enum(["conflict", "not_owner", "missing_task", "no_record", "ambiguous_selection"]).nullable(),
	error: z.string().nullable(),
});
export type RuntimePrRecordMutationResponse = z.infer<typeof runtimePrRecordMutationResponseSchema>;

export const runtimeTaskMergeBindingUpdateRequestSchema = z.object({
	taskId: z.string().min(1),
	/** Expected PR-record revision — caller-side CAS (required). */
	expectedRecordRevision: z.number().int().nonnegative(),
	mergeCompletion: githubPrMergeCompletionSchema.nullable(),
});
export type RuntimeTaskMergeBindingUpdateRequest = z.infer<typeof runtimeTaskMergeBindingUpdateRequestSchema>;

// ── Repair owner selection / transfer ───────────────────────────────────────

export const runtimePrRepairOwnerSelectRequestSchema = z.object({
	/** The task to assign as repair owner (explicit selection). */
	taskId: z.string().min(1),
	/** Defaults to the caller's workspace (cross-workspace candidate selection). */
	workspaceId: z.string().min(1).optional(),
	/** Expected ownerRevision (absent = any) — revision-checked explicit assignment. */
	expectedOwnerRevision: z.number().int().nonnegative().optional(),
});
export type RuntimePrRepairOwnerSelectRequest = z.infer<typeof runtimePrRepairOwnerSelectRequestSchema>;

export const runtimePrRepairOwnerTransferRequestSchema = z.object({
	fromTaskId: z.string().min(1),
	/** null = explicit release (same drain/invalidate/reconcile preconditions). */
	toTaskId: z.string().nullable(),
	/** Target workspace for cross-workspace transfers (defaults to the caller's). */
	toWorkspaceId: z.string().min(1).optional(),
	/** Expected ownerRevision (absent reads as 0) — revision-checked handoff. */
	expectedOwnerRevision: z.number().int().nonnegative().optional(),
});
export type RuntimePrRepairOwnerTransferRequest = z.infer<typeof runtimePrRepairOwnerTransferRequestSchema>;

export const runtimePrRepairOwnerResponseSchema = z.object({
	ok: z.boolean(),
	owner: runtimePrTaskOwnerSchema.nullable(),
	/**
	 * "ambiguous" (multiple candidates, none selected) | "no_candidates" |
	 * "conflict" (stale expectedOwnerRevision) | "not_owner" (caller is not
	 * the current owner) | "drain_required" (writer actions / in-flight
	 * dispatch not drained) | "missing_task" | "no_record" |
	 * "not_valid_candidate" (target not a valid owner candidate).
	 */
	reason: z
		.enum([
			"ambiguous",
			"no_candidates",
			"conflict",
			"not_owner",
			"drain_required",
			"missing_task",
			"no_record",
			"not_valid_candidate",
		])
		.nullable(),
	/** Candidates for the explicit selector (linked tasks with labels). */
	candidates: z.array(runtimePrTaskOwnerSchema),
	error: z.string().nullable(),
});
export type RuntimePrRepairOwnerResponse = z.infer<typeof runtimePrRepairOwnerResponseSchema>;

// ── Fenced operation reservations ────────────────────────────────────────────

export const runtimePrOperationKindSchema = z.enum([
	"comment_followup",
	"merge_completion",
	"auto_merge",
	"conflict_repair",
	// AUTOREV-03: server-only auto-review run reservation. Browsers can
	// neither reserve, validate, nor release it (see pr-tracking-api guards).
	"auto_review",
]);
export type RuntimePrOperationKind = z.infer<typeof runtimePrOperationKindSchema>;

export const runtimePrOperationReservationRequestSchema = z.object({
	taskId: z.string().min(1),
	operation: runtimePrOperationKindSchema,
	/**
	 * Expected fencing generation of the caller's owner tenure (stale
	 * detection). The head-ref write gate is keyed by the record's verified
	 * head mapping (never caller-supplied).
	 */
	expectedFencingGeneration: z.number().int().nonnegative().optional(),
	/**
	 * Head-ref validation hints (informational): the authoritative head
	 * mapping is the one persisted on the record. A mismatch with a
	 * verified mapping rejects the reservation.
	 */
	headRepository: z.string().min(1).optional(),
	headRef: z.string().min(1).optional(),
});
export type RuntimePrOperationReservationRequest = z.infer<typeof runtimePrOperationReservationRequestSchema>;

export const runtimePrOperationReservationResponseSchema = z.object({
	ok: z.boolean(),
	/**
	 * "reserved" | "busy" (another task holds the PR gate or the head-ref
	 * gate) | "blocked" (caller not the repair owner / owner invalidated /
	 * terminal) | "stale" (fencing generation mismatch — a newer owner tenure
	 * exists; the old generation must not act).
	 */
	status: z.enum(["reserved", "busy", "blocked", "stale"]).nullable(),
	reservation: runtimePrReservationStateSchema,
	error: z.string().nullable(),
});
export type RuntimePrOperationReservationResponse = z.infer<typeof runtimePrOperationReservationResponseSchema>;

export const runtimePrOperationValidateRequestSchema = z.object({
	taskId: z.string().min(1),
	operation: runtimePrOperationKindSchema,
});
export type RuntimePrOperationValidateRequest = z.infer<typeof runtimePrOperationValidateRequestSchema>;

export const runtimePrOperationReleaseRequestSchema = z.object({
	taskId: z.string().min(1),
	operation: runtimePrOperationKindSchema,
	/**
	 * Operator path: clear a reservation held by a crashed holder. Audited on
	 * the server (warning log with holder + operation); never implicit.
	 * Requires `expectedHolder` + `expectedFencingGeneration` (the
	 * reservation the operator actually observed), and is refused while the
	 * holder's writer is still active.
	 */
	force: z.boolean().optional(),
	/** The reservation holder the operator observed (required with `force`). */
	expectedHolder: githubPrTaskIdentitySchema.optional(),
	/** The fencing generation the operator observed (required with `force`). */
	expectedFencingGeneration: z.number().int().nonnegative().optional(),
});
export type RuntimePrOperationReleaseRequest = z.infer<typeof runtimePrOperationReleaseRequestSchema>;

// ── AUTOREV-03: explicit operator episode reset ─────────────────────────────
//
// The shared activated-episode iteration budget resets ONLY through this
// explicit operator action (or selecting a new PR / raising the limit).
// Ordinary edits, polling, and restarts never reset it.
export const runtimeAutoReviewResetEpisodeRequestSchema = z.object({
	taskId: z.string().min(1),
});
export type RuntimeAutoReviewResetEpisodeRequest = z.infer<typeof runtimeAutoReviewResetEpisodeRequestSchema>;

export const runtimeAutoReviewResetEpisodeResponseSchema = z.object({
	ok: z.boolean(),
	error: z.string().nullable(),
});
export type RuntimeAutoReviewResetEpisodeResponse = z.infer<typeof runtimeAutoReviewResetEpisodeResponseSchema>;

// ── Versioned subscriptions with durable replay cursors ──────────────────────

export const runtimePrSubscriptionRequestSchema = z.object({
	taskId: z.string().min(1),
	/** Consumer kind owning the durable replay cursor on the task binding. */
	consumer: z.enum(["comments", "mergeCompletion", "autoMerge"]).default("comments"),
	/**
	 * Durable replay cursor (per consumer kind, persisted on the task
	 * binding). Events with seq > fromCursor are returned; the cursor
	 * advances to the latest returned seq. Absent = 0 (full replay of the
	 * retained events for this session).
	 */
	fromCursor: z.number().int().nonnegative().optional(),
});
export type RuntimePrSubscriptionRequest = z.infer<typeof runtimePrSubscriptionRequestSchema>;

export const runtimePrSnapshotEventSchema = z.object({
	seq: z.number().int().positive(),
	kind: z.enum(["snapshot", "terminal_invalidation"]),
	/** Snapshot events: the version the snapshot advanced to. */
	version: z.number().int().nonnegative().nullable(),
	checkedAt: z.number().nullable(),
	prState: z.enum(["open", "closed", "draft", "merged"]).nullable(),
	/** Terminal events: the stop reason that invalidated the workflow. */
	terminalReason: githubPrTerminalStopReasonSchema.nullable(),
});
export type RuntimePrSnapshotEvent = z.infer<typeof runtimePrSnapshotEventSchema>;

export const runtimePrSubscriptionResponseSchema = z.object({
	ok: z.boolean(),
	/**
	 * Events are HINTS: consumers must reconcile authoritative state on
	 * startup (and after any hint), never trust hints as complete state.
	 */
	events: z.array(runtimePrSnapshotEventSchema),
	/** Advanced durable replay cursor (persisted on the task binding). */
	nextCursor: z.number().int().nonnegative(),
	error: z.string().nullable(),
});
export type RuntimePrSubscriptionResponse = z.infer<typeof runtimePrSubscriptionResponseSchema>;
// ── AA-ACTIVITY: browser-native task transcript (Pi + OpenCode) ─────────────
//
// A task's Activity transcript is a normalized, paginated view over the agent's
// own persisted conversation, so the human can read a long run with ordinary
// browser text selection instead of a terminal screen. Entry ids come from the
// agent's own records, which is what makes paging stable across refetches and
// keeps a reconnect from duplicating or cross-reading another task's output.
// See `src/transcript/task-transcript.ts` for the bounds this contract promises.

/** Every bound is exported so the server, the browser and tests share one number. */
export const TRANSCRIPT_PAGE_ENTRY_LIMIT = 100;
export const TRANSCRIPT_PAGE_DEFAULT_ENTRIES = 40;
export const TRANSCRIPT_TEXT_ENTRY_LIMIT = 8_000;
export const TRANSCRIPT_TOOL_INPUT_LIMIT = 800;
export const TRANSCRIPT_TOOL_OUTPUT_LIMIT = 6_000;
export const TRANSCRIPT_NOTICE_ENTRY_LIMIT = 600;
/** Records read from the tail of one session history. Bounds the per-request work. */
export const TRANSCRIPT_SCAN_RECORD_LIMIT = 4_000;
/** Bytes read from the tail of one session history file. */
export const TRANSCRIPT_SCAN_BYTE_LIMIT = 6 * 1024 * 1024;
/** Upper bound on the JSON one OpenCode session export may add to memory. */
export const TRANSCRIPT_EXPORT_BYTE_LIMIT = 32 * 1024 * 1024;
/** One `opencode export` must not hold a transcript request open forever. */
export const TRANSCRIPT_EXPORT_TIMEOUT_MS = 10_000;

export const runtimeTranscriptEntryKindSchema = z.enum(["user", "assistant", "thinking", "tool", "notice"]);
export type RuntimeTranscriptEntryKind = z.infer<typeof runtimeTranscriptEntryKindSchema>;

/** What an agent recorded about one tool call once its result existed. */
export const runtimeTranscriptToolStatusSchema = z.enum(["running", "completed", "failed"]);
export type RuntimeTranscriptToolStatus = z.infer<typeof runtimeTranscriptToolStatusSchema>;

export const runtimeTranscriptEntrySchema = z.object({
	/**
	 * Stable id derived from the agent's own record (plus the block index when one
	 * record holds several entries). Callers page and de-duplicate on this, so it
	 * must not change across reads of the same history.
	 */
	id: z.string(),
	kind: runtimeTranscriptEntryKindSchema,
	/** Epoch ms from the agent's own record, or null when it recorded none. */
	ts: z.number().nullable(),
	/** Rendered for `user`, `assistant`, `thinking` and `notice` entries. */
	text: z.string().nullable(),
	/** True when `text` was cut to the per-entry bound. */
	textTruncated: z.boolean().default(false),
	toolName: z.string().nullable().default(null),
	toolCallId: z.string().nullable().default(null),
	/** Bounded one-line view of the call arguments, never the whole payload. */
	toolInput: z.string().nullable().default(null),
	toolInputTruncated: z.boolean().default(false),
	/** Collapsed by default in the browser; bounded and flagged when cut. */
	toolOutput: z.string().nullable().default(null),
	toolOutputTruncated: z.boolean().default(false),
	toolStatus: runtimeTranscriptToolStatusSchema.nullable().default(null),
});
export type RuntimeTranscriptEntry = z.infer<typeof runtimeTranscriptEntrySchema>;

/**
 * Why a task has no readable history. `agent` = this agent exposes no structured
 * history (everything but Pi and OpenCode today); `session` = Kanban cannot bind
 * the card to one of the agent's sessions; `history` = the history exists but
 * Kanban could not read it. Each one is an explicit fallback to the terminal.
 */
export const runtimeTranscriptUnsupportedReasonSchema = z.enum(["agent", "session", "history"]);
export type RuntimeTranscriptUnsupportedReason = z.infer<typeof runtimeTranscriptUnsupportedReasonSchema>;

export const runtimeTaskTranscriptRequestSchema = z.object({
	taskId: z.string().min(1),
	/**
	 * Load the page ending just before this entry id ("Load older"). Unknown ids
	 * resolve to the oldest page Kanban can still read, never to a duplicate of
	 * what the caller already has.
	 */
	before: z.string().nullable().optional(),
	/**
	 * Load the entries after this entry id (live catch-up and "Jump to latest").
	 * Unknown ids resolve to the newest page, which is what a stale caller needs.
	 */
	after: z.string().nullable().optional(),
	limit: z.number().int().min(1).max(TRANSCRIPT_PAGE_ENTRY_LIMIT).optional(),
});
export type RuntimeTaskTranscriptRequest = z.infer<typeof runtimeTaskTranscriptRequestSchema>;

export const runtimeTaskTranscriptResponseSchema = z.object({
	ok: z.boolean(),
	taskId: z.string(),
	/** The agent whose history this page came from. */
	agentId: runtimeAgentIdSchema.nullable(),
	/** The agent session bound to this task, so the page can name what it shows. */
	sessionId: z.string().nullable(),
	/** Ascending (oldest first) so the browser appends in read order. */
	entries: z.array(runtimeTranscriptEntrySchema),
	/** Oldest id in `entries`; send as `before` to page backwards. */
	prevCursor: z.string().nullable(),
	/** Newest id in `entries`; send as `after` to follow live output. */
	nextCursor: z.string().nullable(),
	hasOlder: z.boolean(),
	hasNewer: z.boolean(),
	/**
	 * True when the requested cursor was not in the readable window, so the
	 * browser should stop stitching and show what it has.
	 */
	cursorUnresolved: z.boolean().default(false),
	turn: z
		.object({
			/** Session state as Kanban tracks it, which is the turn status. */
			state: runtimeTaskSessionStateSchema,
			/** Live tool line for a running turn, from the card's own hook activity. */
			activityText: z.string().nullable(),
		})
		.nullable(),
	unsupported: runtimeTranscriptUnsupportedReasonSchema.nullable(),
	/** Human-readable fallback line shown with the Open terminal action. */
	message: z.string().nullable(),
	error: z.string().optional(),
});
export type RuntimeTaskTranscriptResponse = z.infer<typeof runtimeTaskTranscriptResponseSchema>;

// --- ER-01: task preview environments ---------------------------------------
//
// A preview environment is one bounded dev server for one task, launched only by
// an explicit operator action. Every value below is runner-side configuration:
// `applicationPort` is the port inside the runner's private network and is never
// a host, gateway, or Kanban control-plane port (ER-02 owns those).

/** Stored profiles are versioned so an unrecognized shape is reported, not guessed. */
export const PREVIEW_PROFILE_SCHEMA_VERSION = 1;

/** Privileged ports are never preview ports: the runner maps nothing to the host. */
export const PREVIEW_MIN_APPLICATION_PORT = 1024;
export const PREVIEW_MAX_APPLICATION_PORT = 65535;
export const PREVIEW_DEFAULT_APPLICATION_PORT = 5173;
export const PREVIEW_DEFAULT_READINESS_TIMEOUT_MS = 30_000;
export const PREVIEW_MIN_READINESS_TIMEOUT_MS = 1_000;
export const PREVIEW_MAX_READINESS_TIMEOUT_MS = 600_000;
export const PREVIEW_MAX_COMMAND_ARGS = 64;
export const PREVIEW_MAX_ENV_ENTRIES = 64;
export const PREVIEW_MAX_WRITABLE_PATHS = 16;
export const PREVIEW_MAX_LOG_LINES = 500;
export const PREVIEW_DEFAULT_LOG_LINES = 200;
export const PREVIEW_DEFAULT_LIMIT_CPUS = 1;
export const PREVIEW_DEFAULT_LIMIT_MEMORY_MB = 1024;
export const PREVIEW_DEFAULT_LIMIT_PIDS = 256;
export const PREVIEW_MIN_LIMIT_CPUS = 0.1;
export const PREVIEW_MIN_LIMIT_MEMORY_MB = 128;
export const PREVIEW_MIN_LIMIT_PIDS = 32;
export const PREVIEW_MAX_LIMIT_CPUS = 16;
export const PREVIEW_MAX_LIMIT_MEMORY_MB = 32_768;
export const PREVIEW_MAX_LIMIT_PIDS = 8192;

// ER-05: the service and prep contract. Bounds only — the *rules* live in
// `inspectPreviewProfile` (see the note on `runtimePreviewResourceLimitsSchema`),
// so a profile that holds one out-of-range number is still readable enough to be
// refused with a message that names the field.
/** How many sidecars one generation may ask for. Each is a full container. */
export const PREVIEW_MAX_SERVICES = 4;
export const PREVIEW_MAX_SERVICE_ENV_ENTRIES = 32;
export const PREVIEW_MIN_SERVICE_PORT = 1;
export const PREVIEW_MAX_SERVICE_PORT = 65535;
export const PREVIEW_DEFAULT_SERVICE_READINESS_TIMEOUT_MS = 60_000;
export const PREVIEW_MIN_SERVICE_READINESS_TIMEOUT_MS = 1_000;
export const PREVIEW_MAX_SERVICE_READINESS_TIMEOUT_MS = 600_000;
export const PREVIEW_DEFAULT_SETUP_STEP_TIMEOUT_MS = 300_000;
export const PREVIEW_MIN_SETUP_STEP_TIMEOUT_MS = 1_000;
export const PREVIEW_MAX_SETUP_STEP_TIMEOUT_MS = 900_000;
/**
 * The declared MB budget for retained service data. It is **advisory**: validated against the
 * documented bounds and shown in the UI, but not enforced — neither Docker's nor podman's local
 * volume driver supports a per-volume size limit, so a profile can still fill the host's disk.
 */
export const PREVIEW_DEFAULT_DATA_RETENTION_MB = 1_024;
export const PREVIEW_MIN_DATA_RETENTION_MB = 64;
export const PREVIEW_MAX_DATA_RETENTION_MB = 20_480;
export const PREVIEW_MAX_DEPENDENCY_ROOTS = 16;
export const PREVIEW_MAX_TOOLCHAINS = 8;
/** Bounded launch timeline: cache hit/miss, service, migration, seed, readiness. */
export const PREVIEW_MAX_PROGRESS_ENTRIES = 64;
export const PREVIEW_MAX_SERVICE_ID_LENGTH = 32;
/** How many prepared dependency trees one task keeps before the oldest is dropped. */
export const PREVIEW_DEPS_MAX_TREES_PER_TASK = 2;

/**
 * One development environment variable. Secrets are stored as references only:
 * a plain value is written to disk, a secret reference is resolved at launch by
 * a configured resolver, and neither resolved secret value is ever returned.
 */
export const runtimePreviewEnvEntrySchema = z.discriminatedUnion("kind", [
	z.object({
		kind: z.literal("plain"),
		name: z.string(),
		value: z.string(),
	}),
	z.object({
		kind: z.literal("secret_ref"),
		name: z.string(),
		secretRef: z.string(),
	}),
]);
export type RuntimePreviewEnvEntry = z.infer<typeof runtimePreviewEnvEntrySchema>;

/**
 * Structural only on purpose: the *ranges* live in `inspectPreviewProfile`
 * (`src/preview/preview-profile.ts`), which is the single validation owner shared by
 * the settings save and a launch. Encoding the bounds here too made a profile with one
 * out-of-range number fail the parse, so it read as *absent*: the range messages could
 * never surface, and the next unrelated project-config save wrote `preview: null` and
 * erased what the operator had stored. A stored value must stay readable to be refused
 * with a reason.
 */
export const runtimePreviewResourceLimitsSchema = z.object({
	cpus: z.number().optional(),
	memoryMb: z.number().int().optional(),
	pids: z.number().int().optional(),
});
export type RuntimePreviewResourceLimits = z.infer<typeof runtimePreviewResourceLimitsSchema>;

/**
 * Settings-save shape for the resource limits, and the only place these three are nullable.
 * `undefined` means "the operator did not touch this field", which the merge leaves exactly as
 * stored; **`null` means "clear it", so the documented runner default applies again** — the same
 * signal `applicationPort` uses. Sending `undefined` to reset a limit is a silent no-op: the merge
 * keeps the stored number, the save answers `ok: true`, and the next read puts the old value back
 * in the field. The stored and fully-resolved shapes above stay numeric.
 */
export const runtimePreviewResourceLimitsSaveSchema = z.object({
	cpus: z.number().nullable().optional(),
	memoryMb: z.number().int().nullable().optional(),
	pids: z.number().int().nullable().optional(),
});
export type RuntimePreviewResourceLimitsSave = z.infer<typeof runtimePreviewResourceLimitsSaveSchema>;

/**
 * ER-05: how the preview gets its `node_modules`.
 *
 * `roots` names the install scopes the dev server needs (`.` plus nested projects such as
 * `web-ui`); `toolchains` names what the runner image provides (`node22`) and is part of the cache
 * identity, so a tree built for one ABI is never handed to a container built for another.
 * `prepare` is the install policy on top of `KANBAN_WORKTREE_DEPS_INSTALL`: `cache_only` restores a
 * snapshot and says so when there is none, and `off` grants nothing beyond what the worktree
 * already has.
 *
 * Deep-partial on purpose, exactly like the resource limits above: a stored value has to stay
 * **readable** so it can be refused with a reason naming its field, because a profile whose parse
 * failed reads as *absent* — which would let one half-written service entry delete the operator's
 * whole preview configuration on the next unrelated project-config save. Every rule about these
 * shapes therefore lives in `inspectPreviewProfile` (`src/preview/preview-profile.ts`), which the
 * settings save and a launch share.
 */
export const runtimePreviewDependencyPolicySchema = z.object({
	roots: z.array(z.string()).optional(),
	toolchains: z.array(z.string()).optional(),
	prepare: z.enum(["auto", "cache_only", "off"]).optional(),
});
export type RuntimePreviewDependencyPolicy = z.infer<typeof runtimePreviewDependencyPolicySchema>;

/**
 * ER-05: one disposable sidecar service (a database, a queue) that lives on the generation's own
 * private network for the lifetime of one launch.
 *
 * There is deliberately **no host, URL, or endpoint field**: a service is reachable only by its
 * service name inside the generation network, so no live production endpoint can be supplied here.
 * `credentials` names the user and database the runner generates an ephemeral password for; that
 * password never appears in a profile, an ownership record, a status response, or a log line.
 */
export const runtimePreviewServiceDataSchema = z.object({
	/** Where the service's data lives inside its container (a volume, never the worktree). */
	mountPath: z.string().optional(),
	/** `ephemeral` is destroyed with the generation; `retained` survives Stop only. */
	mode: z.enum(["ephemeral", "retained"]).optional(),
	/** Quota bound for retained data, in MB. Ignored for `ephemeral`. */
	retentionMb: z.number().int().nullable().optional(),
});
export type RuntimePreviewServiceData = z.infer<typeof runtimePreviewServiceDataSchema>;

/**
 * Readiness is an exec inside the service container whose exit code is the answer (`pg_isready`,
 * `redis-cli ping`): the app image cannot be expected to speak the service's protocol, and an HTTP
 * probe would judge the application rather than the dependency it depends on.
 */
export const runtimePreviewServiceReadinessSchema = z.object({
	command: z.string().optional(),
	args: z.array(z.string()).optional(),
	timeoutMs: z.number().int().optional(),
});
export type RuntimePreviewServiceReadiness = z.infer<typeof runtimePreviewServiceReadinessSchema>;

export const runtimePreviewServiceSchema = z.object({
	/** Slug that doubles as the in-network hostname and the env-var prefix. */
	id: z.string().optional(),
	image: z.string().optional(),
	/** Empty means the image's own entrypoint. */
	command: z.string().optional(),
	args: z.array(z.string()).optional(),
	/** The TCP port the app connects to. Null means "no port" (a file-only service). */
	port: z.number().int().nullable().optional(),
	readiness: runtimePreviewServiceReadinessSchema.optional(),
	env: z.array(runtimePreviewEnvEntrySchema).optional(),
	data: runtimePreviewServiceDataSchema.nullable().optional(),
	credentials: z
		.object({
			username: z.string().optional(),
			database: z.string().optional(),
			/** Env-name prefix for the generated trio; defaults to the uppercased id. */
			prefix: z.string().nullable().optional(),
			/**
			 * Client URL scheme (`postgresql`, `redis`, `mysql`) for the generated `<PREFIX>_URL`
			 * and, on the first credentialed service, `DATABASE_URL`. Only a scheme: the host is
			 * always the in-network service name, so no live endpoint can be expressed here.
			 */
			urlScheme: z.string().nullable().optional(),
		})
		.nullable()
		.optional(),
});
export type RuntimePreviewService = z.infer<typeof runtimePreviewServiceSchema>;

/**
 * ER-05: one approved setup command. It is exec'd directly (never through a shell), and `runsOn`
 * decides which container runs it: the app's own image and mounts, or exec'd inside the named
 * service, where the service's client tools live.
 */
export const runtimePreviewSetupStepSchema = z.object({
	command: z.string().optional(),
	args: z.array(z.string()).optional(),
	timeoutMs: z.number().int().optional(),
	runsOn: z.enum(["app", "service"]).optional(),
	serviceId: z.string().nullable().optional(),
});
export type RuntimePreviewSetupStep = z.infer<typeof runtimePreviewSetupStepSchema>;

/** Ordered setup contract: migrate, then seed, after every service is ready and before the app starts. */
export const runtimePreviewSetupSchema = z.object({
	migrate: runtimePreviewSetupStepSchema.nullable().optional(),
	seed: runtimePreviewSetupStepSchema.nullable().optional(),
});
export type RuntimePreviewSetup = z.infer<typeof runtimePreviewSetupSchema>;

/**
 * The stored project profile. Every field is present after normalization;
 * `applicationPort` null means "use the profile default".
 */
export const runtimePreviewProfileSchema = z.object({
	schemaVersion: z.number().int().positive(),
	enabled: z.boolean(),
	/** Worktree-relative directory the dev server starts in. */
	directory: z.string(),
	/** Image-resolved executable name, or a worktree-relative path. */
	command: z.string(),
	args: z.array(z.string()),
	/** Range-checked by `inspectPreviewProfile`, not here (see the note above). */
	applicationPort: z.number().int().nullable(),
	entryPath: z.string(),
	readinessPath: z.string(),
	readinessTimeoutMs: z.number().int(),
	/** Explicit runner image/toolchain. Runner-side: never a task override. */
	image: z.string(),
	writablePaths: z.array(z.string()),
	env: z.array(runtimePreviewEnvEntrySchema),
	limits: runtimePreviewResourceLimitsSchema,
	/** ER-05: the prep and service contract. Present after normalization. */
	dependencies: runtimePreviewDependencyPolicySchema,
	services: z.array(runtimePreviewServiceSchema),
	setup: runtimePreviewSetupSchema,
	/**
	 * ER-06: the operator's explicit approval that this profile's dev surface is
	 * share-safe over an internet-facing ingress. Defaults to false: WAN sharing
	 * is refused for every profile that has not been approved here, because dev
	 * servers can expose source, maps, file-related endpoints, and diagnostics.
	 * Project-level only — a task override can never widen it.
	 */
	shareSafeForWan: z.boolean(),
});
export type RuntimePreviewProfile = z.infer<typeof runtimePreviewProfileSchema>;

/** Settings-save shape: absent fields are untouched, nulls clear to defaults. */
export const runtimePreviewProfileSaveSchema = z.object({
	schemaVersion: z.number().int().positive().optional(),
	enabled: z.boolean().optional(),
	directory: z.string().optional(),
	command: z.string().optional(),
	args: z.array(z.string()).optional(),
	applicationPort: z.number().int().nullable().optional(),
	entryPath: z.string().optional(),
	readinessPath: z.string().optional(),
	/** Nullable like `applicationPort`: `null` clears the timeout back to its documented default. */
	readinessTimeoutMs: z.number().int().nullable().optional(),
	image: z.string().optional(),
	writablePaths: z.array(z.string()).optional(),
	env: z.array(runtimePreviewEnvEntrySchema).optional(),
	limits: runtimePreviewResourceLimitsSaveSchema.optional(),
	// ER-05. `null` clears each back to its documented default (no services, no prep),
	// the same signal `applicationPort` uses; `undefined` leaves what is stored alone,
	// so a settings save that names two fields never silently deletes a service.
	dependencies: runtimePreviewDependencyPolicySchema.nullable().optional(),
	services: z.array(runtimePreviewServiceSchema).nullable().optional(),
	setup: runtimePreviewSetupSchema.nullable().optional(),
	/** ER-06: operator approval for WAN sharing; `false`/omitted keeps the profile private. */
	shareSafeForWan: z.boolean().optional(),
});
export type RuntimePreviewProfileSave = z.infer<typeof runtimePreviewProfileSaveSchema>;

/**
 * Operator-controlled per-task override. Deliberately narrower than the project
 * profile: a task may not choose the runner image or raise resource limits.
 */
export const runtimePreviewTaskOverrideSaveSchema = z.object({
	enabled: z.boolean().optional(),
	directory: z.string().optional(),
	command: z.string().optional(),
	args: z.array(z.string()).optional(),
	applicationPort: z.number().int().nullable().optional(),
	entryPath: z.string().optional(),
	readinessPath: z.string().optional(),
	readinessTimeoutMs: z.number().int().optional(),
	writablePaths: z.array(z.string()).optional(),
	env: z.array(runtimePreviewEnvEntrySchema).optional(),
});
export type RuntimePreviewTaskOverrideSave = z.infer<typeof runtimePreviewTaskOverrideSaveSchema>;

/** A stored task override on the board card. */
export const runtimePreviewTaskOverrideSchema = runtimePreviewTaskOverrideSaveSchema;
export type RuntimePreviewTaskOverride = z.infer<typeof runtimePreviewTaskOverrideSchema>;

/** Fully resolved launch inputs: defaults applied, port never null. */
export const runtimePreviewEffectiveProfileSchema = z.object({
	enabled: z.boolean(),
	directory: z.string(),
	command: z.string(),
	args: z.array(z.string()),
	applicationPort: z.number().int(),
	entryPath: z.string(),
	readinessPath: z.string(),
	readinessTimeoutMs: z.number().int(),
	image: z.string(),
	writablePaths: z.array(z.string()),
	/** ER-05: what the launch will prepare and start alongside the dev server. */
	dependencies: runtimePreviewDependencyPolicySchema,
	services: z.array(runtimePreviewServiceSchema),
	setup: runtimePreviewSetupSchema,
	/** ER-06: the approval the share path reads (project-level; overrides never carry it). */
	shareSafeForWan: z.boolean(),
	limits: z.object({
		cpus: z.number(),
		memoryMb: z.number().int(),
		pids: z.number().int(),
	}),
	env: z.array(
		z
			.object({
				name: z.string(),
				kind: z.enum(["plain", "secret_ref"]),
				/** Plain value only; resolved secret values are never exposed. */
				value: z.string().nullable(),
				/** The reference itself, never the secret. */
				secretRef: z.string().nullable(),
				/** False when no resolver could resolve the reference at read time. */
				resolved: z.boolean(),
			})
			.passthrough(),
	),
});
export type RuntimePreviewEffectiveProfile = z.infer<typeof runtimePreviewEffectiveProfileSchema>;

export const runtimePreviewStateSchema = z.enum(["absent", "stopped", "starting", "ready", "stopping", "failed"]);
export type RuntimePreviewState = z.infer<typeof runtimePreviewStateSchema>;

/** Redacted launch stage. Never a path, command line, environment, or credential. */
export const runtimePreviewStageSchema = z.enum([
	"idle",
	"validated",
	"worktree_ready",
	"mounts_planned",
	"secrets_resolved",
	// ER-05: the prep/service stages. Only reached by a profile that declares them.
	"dependencies_preparing",
	"dependencies_ready",
	"services_starting",
	"services_ready",
	"migrating",
	"seeding",
	"container_starting",
	"readiness_waiting",
	"ready",
	"stopping",
	"stopped",
	"failed",
]);
export type RuntimePreviewStage = z.infer<typeof runtimePreviewStageSchema>;

export const runtimePreviewIssueSchema = z.object({
	field: z.string(),
	message: z.string(),
});
export type RuntimePreviewIssue = z.infer<typeof runtimePreviewIssueSchema>;

/**
 * ER-05: one entry in the launch timeline. `stage` is the same vocabulary as `stage`
 * so a pane can group entries, and `message` is operator text that has been through
 * the same redaction as the logs — never a credential, a command line, or an env value.
 */
export const runtimePreviewProgressEntrySchema = z.object({
	stage: runtimePreviewStageSchema,
	message: z.string(),
	at: z.number(),
});
export type RuntimePreviewProgressEntry = z.infer<typeof runtimePreviewProgressEntrySchema>;

/** ER-05: how one dependency root got its tree. Mirrors the worktree dependency layer's vocabulary. */
export const runtimePreviewDependencyStatusSchema = z.object({
	root: z.string(),
	// The dependency layer's own vocabulary, deliberately not a second enum: a source the layer can
	// never report would leave the pane rendering a state no launch produces, and a source it adds
	// without touching this list fails to compile here instead of reporting "skipped".
	source: z.enum(["cache", "install", "already-present", "skipped", "failed", "off", "unprepared"]),
	detail: z.string().nullable(),
	cacheKey: z.string().nullable(),
});
export type RuntimePreviewDependencyStatus = z.infer<typeof runtimePreviewDependencyStatusSchema>;

/** ER-05: what one sidecar is doing right now. */
export const runtimePreviewServiceStatusSchema = z.object({
	id: z.string(),
	image: z.string(),
	state: z.enum(["pending", "starting", "ready", "failed", "released"]),
	detail: z.string().nullable(),
	/** True when this service keeps data between launches. */
	retained: z.boolean(),
});
export type RuntimePreviewServiceStatus = z.infer<typeof runtimePreviewServiceStatusSchema>;

export const runtimePreviewFailureSchema = z.object({
	kind: z.enum([
		"disabled",
		"runner_unavailable",
		"configuration",
		"worktree",
		"secret",
		"launch",
		"readiness",
		"exit",
		"cancelled",
		"ownership",
		// ER-05: the dependency store, a sidecar, and a setup command each fail for
		// their own reasons, and an operator reading "launch" learns nothing.
		"dependencies",
		"service",
		"setup",
	]),
	stage: runtimePreviewStageSchema,
	message: z.string(),
	at: z.number(),
});
export type RuntimePreviewFailure = z.infer<typeof runtimePreviewFailureSchema>;

export const runtimePreviewTaskRequestSchema = z.object({
	taskId: z.string().min(1),
});
export type RuntimePreviewTaskRequest = z.infer<typeof runtimePreviewTaskRequestSchema>;

export const runtimePreviewLogsRequestSchema = z.object({
	taskId: z.string().min(1),
	limit: z.number().int().min(1).max(PREVIEW_MAX_LOG_LINES).optional(),
});
export type RuntimePreviewLogsRequest = z.infer<typeof runtimePreviewLogsRequestSchema>;

export const runtimePreviewStatusResponseSchema = z.object({
	ok: z.boolean(),
	taskId: z.string(),
	/** False when no runner is configured, so the feature is off for every task. */
	featureEnabled: z.boolean(),
	runnerId: z.string().nullable(),
	state: runtimePreviewStateSchema,
	stage: runtimePreviewStageSchema,
	/** Current generation. Absent means no launch has ever been owned here. */
	generationId: z.string().nullable(),
	image: z.string().nullable(),
	applicationPort: z.number().int().nullable(),
	entryPath: z.string().nullable(),
	readinessPath: z.string().nullable(),
	startedAt: z.number().nullable(),
	readyAt: z.number().nullable(),
	/** How the current generation's process ended (never a secret). */
	exitReason: z.string().nullable(),
	failure: runtimePreviewFailureSchema.nullable(),
	/** Live worktree state, re-read for every start but reported here read-only. */
	worktreePath: z.string(),
	worktreeExists: z.boolean(),
	/** True when the runtime prepared/registered the task's worktree. */
	worktreePrepared: z.boolean(),
	/** True when the card exists outside Backlog/Trash, so a preview may be launched. */
	taskEligible: z.boolean(),
	/** Human-readable reasons a start would be refused right now. */
	blockers: z.array(z.string()),
	/** Validation problems in the stored/effective profile (reported, never guessed). */
	profileIssues: z.array(runtimePreviewIssueSchema),
	/**
	 * ER-05: the bounded launch timeline — cache hit/miss, service startup, migration,
	 * seed, readiness — newest last. It is what tells an operator a warm launch took the
	 * cache path without an install, and which step a failed launch died in.
	 */
	progress: z.array(runtimePreviewProgressEntrySchema),
	/** ER-05: per-dependency-root outcome (cache / install / already present / skipped). */
	dependencies: z.array(runtimePreviewDependencyStatusSchema),
	/** ER-05: per-service state, in the order the launch brings them up. */
	services: z.array(runtimePreviewServiceStatusSchema),
	/** ER-05: the task's declared retained-service-data budget in MB (advisory: not measured, not enforced). */
	retainedQuotaMb: z.number().int().nullable(),
	/** True when the effective profile changed since the live generation started. */
	staleProfile: z.boolean(),
	/**
	 * ER-02: the clean gateway origin reserved for the ready generation, or null
	 * when no gateway is configured, the generation is not ready, or its runner
	 * records no gateway-reachable endpoint. Reads never reserve one.
	 */
	gatewayUrl: z.string().nullable(),
	/** Why the ready generation has no gateway origin, in one operator-facing sentence. */
	gatewayError: z.string().nullable(),
	logLines: z.number().int().nonnegative(),
	logsTruncated: z.boolean(),
	error: z.string().optional(),
});
export type RuntimePreviewStatusResponse = z.infer<typeof runtimePreviewStatusResponseSchema>;

export const runtimePreviewLogsResponseSchema = z.object({
	ok: z.boolean(),
	taskId: z.string(),
	state: runtimePreviewStateSchema,
	generationId: z.string().nullable(),
	/** Oldest first; every line already redacted and bounded. */
	lines: z.array(z.string()),
	truncated: z.boolean(),
	error: z.string().optional(),
});
export type RuntimePreviewLogsResponse = z.infer<typeof runtimePreviewLogsResponseSchema>;

export const runtimePreviewActionResponseSchema = z.object({
	ok: z.boolean(),
	taskId: z.string(),
	state: runtimePreviewStateSchema,
	generationId: z.string().nullable(),
	/** False for an idempotent duplicate (a second Start, a Stop of nothing). */
	changed: z.boolean(),
	failure: runtimePreviewFailureSchema.nullable(),
	blockers: z.array(z.string()),
	error: z.string().optional(),
});
export type RuntimePreviewActionResponse = z.infer<typeof runtimePreviewActionResponseSchema>;

export const runtimePreviewEffectiveProfileRequestSchema = z.object({
	taskId: z.string().min(1),
});
export type RuntimePreviewEffectiveProfileRequest = z.infer<typeof runtimePreviewEffectiveProfileRequestSchema>;

// ER-05: the explicit data reset. A *mutation*, and a narrow one: it removes only the
// retained service data this task owns, it refuses while a generation is live (the data a
// running dev server is using is not "resettable"), and it never touches another task's
// volumes — which is what makes two copies of one service-backed profile independent.
export const runtimePreviewResetDataResponseSchema = z.object({
	ok: z.boolean(),
	taskId: z.string(),
	/** Volumes removed by this call. */
	removed: z.number().int().nonnegative(),
	/** True when something could not be proven removed, so the caller keeps the evidence. */
	blocked: z.boolean(),
	reason: z.string().nullable(),
	retainedQuotaMb: z.number().int().nullable(),
	error: z.string().optional(),
});
export type RuntimePreviewResetDataResponse = z.infer<typeof runtimePreviewResetDataResponseSchema>;

// ER-02: the one-time bootstrap grant for a ready generation. The response's
// `grant` must be POSTed once to `bootstrapUrl` (the exact preview host); it is
// never embedded in a link, so it stays out of the address bar and access logs.
export const runtimePreviewGatewayOpenRequestSchema = z.object({
	taskId: z.string().min(1),
});
export type RuntimePreviewGatewayOpenRequest = z.infer<typeof runtimePreviewGatewayOpenRequestSchema>;

export const runtimePreviewGatewayOpenResponseSchema = z.object({
	ok: z.boolean(),
	/** Clean preview origin (no grant) for the live generation. */
	url: z.string().nullable(),
	/** Exact-host one-time POST endpoint for the grant. */
	bootstrapUrl: z.string().nullable(),
	grant: z.string().nullable(),
	expiresAt: z.number().nullable(),
	/** Why no grant was issued (no live generation, gateway off, ...). */
	reason: z.string().nullable(),
	error: z.string().optional(),
});
export type RuntimePreviewGatewayOpenResponse = z.infer<typeof runtimePreviewGatewayOpenResponseSchema>;

// ── ER-06: network sharing ────────────────────────────────────────────────
//
// Sharing is a deployment-owned extension of the ER-02 gateway: an operator
// (from the board, behind normal access) publishes one ready generation to a
// configured audience for a bounded lifetime, and revokes it at any time.
// Nothing here carries a grant token — the join link lives in the response's
// `url`, and access is bound to the edge identity policy at the gateway.

/** The network an audience represents; WAN audiences need a share-safe profile. */
export const runtimePreviewShareAudienceNetworkSchema = z.enum(["lan", "tailnet", "wan"]);
export type RuntimePreviewShareAudienceNetwork = z.infer<typeof runtimePreviewShareAudienceNetworkSchema>;

/** One configured audience, as the operator sees it (never the identity policy itself). */
export const runtimePreviewShareAudienceSchema = z.object({
	id: z.string(),
	label: z.string(),
	network: runtimePreviewShareAudienceNetworkSchema,
});
export type RuntimePreviewShareAudience = z.infer<typeof runtimePreviewShareAudienceSchema>;

/**
 * What this workspace may share right now. `eligible` false means the policy is
 * configured but this project is not on its list (or the gateway is off); the
 * reasons say which, in the runtime's own words.
 */
export const runtimePreviewSharePolicyResponseSchema = z.object({
	ok: z.boolean(),
	/** True when sharing is configured, this gateway serves it, and this project is eligible. */
	enabled: z.boolean(),
	/** Why sharing is unavailable, in one operator-facing sentence (null when enabled). */
	reason: z.string().nullable(),
	/** Configured audiences, in configuration order. */
	audiences: z.array(runtimePreviewShareAudienceSchema),
	/** The longest lifetime an operator may request (policy maximum). */
	maxGrantLifetimeMs: z.number().int().nullable(),
	error: z.string().optional(),
});
export type RuntimePreviewSharePolicyResponse = z.infer<typeof runtimePreviewSharePolicyResponseSchema>;

export const runtimePreviewShareCreateRequestSchema = z.object({
	taskId: z.string().min(1),
	audienceId: z.string().min(1),
	/** Requested lifetime; refused above the policy maximum. */
	lifetimeMs: z.number().int().positive(),
});
export type RuntimePreviewShareCreateRequest = z.infer<typeof runtimePreviewShareCreateRequestSchema>;

export const runtimePreviewShareCreateResponseSchema = z.object({
	ok: z.boolean(),
	taskId: z.string(),
	/** Stable id for the grants list / revoke lane. */
	shareId: z.string().nullable(),
	/**
	 * The join link to hand out. The token rides in the URL *fragment*, which
	 * never reaches a server log; the link alone still grants nothing — the edge
	 * identity policy authorizes the recipient.
	 */
	url: z.string().nullable(),
	expiresAt: z.number().nullable(),
	/** Why no grant was issued (not eligible, WAN without approval, ...). */
	reason: z.string().nullable(),
	error: z.string().optional(),
});
export type RuntimePreviewShareCreateResponse = z.infer<typeof runtimePreviewShareCreateResponseSchema>;

/** One outstanding (or recently settled) share grant, as the grants list shows it. */
export const runtimePreviewShareGrantSchema = z.object({
	id: z.string(),
	audienceId: z.string(),
	audienceLabel: z.string(),
	generationId: z.string(),
	createdAt: z.number(),
	expiresAt: z.number(),
	/** `revoked` wins over `expired`; the gateway settles these lazily. */
	state: z.enum(["active", "expired", "revoked"]),
});
export type RuntimePreviewShareGrant = z.infer<typeof runtimePreviewShareGrantSchema>;

export const runtimePreviewShareListResponseSchema = z.object({
	ok: z.boolean(),
	taskId: z.string(),
	grants: z.array(runtimePreviewShareGrantSchema),
	reason: z.string().nullable(),
	error: z.string().optional(),
});
export type RuntimePreviewShareListResponse = z.infer<typeof runtimePreviewShareListResponseSchema>;

export const runtimePreviewShareRevokeRequestSchema = z.object({
	taskId: z.string().min(1),
	shareId: z.string().min(1),
});
export type RuntimePreviewShareRevokeRequest = z.infer<typeof runtimePreviewShareRevokeRequestSchema>;

export const runtimePreviewShareRevokeResponseSchema = z.object({
	ok: z.boolean(),
	taskId: z.string(),
	shareId: z.string(),
	/** True when the grant was live and is now revoked (a second revoke is idempotent-false). */
	revoked: z.boolean(),
	reason: z.string().nullable(),
	error: z.string().optional(),
});
export type RuntimePreviewShareRevokeResponse = z.infer<typeof runtimePreviewShareRevokeResponseSchema>;

export const runtimePreviewEffectiveProfileResponseSchema = z.object({
	/**
	 * True when the **read** succeeded. Nothing configured (no project profile, no task
	 * override) is absence, reported as `profile: null` with no issues and no error — not a
	 * failed read — because that is the state of every project that never enabled previews.
	 */
	ok: z.boolean(),
	taskId: z.string(),
	/** Null when nothing is configured (absent) or the merge is unusable; read `issues` for the latter. */
	profile: runtimePreviewEffectiveProfileSchema.nullable(),
	issues: z.array(runtimePreviewIssueSchema),
	/** True when a secret reference exists but no resolver is configured. */
	secretResolverConfigured: z.boolean(),
	error: z.string().optional(),
});
export type RuntimePreviewEffectiveProfileResponse = z.infer<typeof runtimePreviewEffectiveProfileResponseSchema>;

export const runtimePreviewProfileGetResponseSchema = z.object({
	ok: z.boolean(),
	/** Stored project profile. Null means absent (the feature is off for old projects). */
	profile: runtimePreviewProfileSchema.nullable(),
	/** Defaults a newly saved profile would receive, so the UI can show them. */
	defaults: runtimePreviewProfileSchema,
	issues: z.array(runtimePreviewIssueSchema),
	error: z.string().optional(),
});
export type RuntimePreviewProfileGetResponse = z.infer<typeof runtimePreviewProfileGetResponseSchema>;

export const runtimePreviewProfileSaveRequestSchema = z.object({
	/** Null removes the project profile entirely (back to the absent default). */
	profile: runtimePreviewProfileSaveSchema.nullable(),
});
export type RuntimePreviewProfileSaveRequest = z.infer<typeof runtimePreviewProfileSaveRequestSchema>;

export const runtimePreviewProfileSaveResponseSchema = z.object({
	ok: z.boolean(),
	profile: runtimePreviewProfileSchema.nullable(),
	issues: z.array(runtimePreviewIssueSchema),
	error: z.string().optional(),
});
export type RuntimePreviewProfileSaveResponse = z.infer<typeof runtimePreviewProfileSaveResponseSchema>;

export const runtimePreviewTaskOverrideSaveRequestSchema = z.object({
	taskId: z.string().min(1),
	/** Null removes the task override, falling back to the project profile. */
	override: runtimePreviewTaskOverrideSaveSchema.nullable(),
});
export type RuntimePreviewTaskOverrideSaveRequest = z.infer<typeof runtimePreviewTaskOverrideSaveRequestSchema>;

export const runtimePreviewTaskOverrideSaveResponseSchema = z.object({
	/** False only when nothing was written. A written override whose merged profile is unusable reports `issues` with `ok: true`. */
	ok: z.boolean(),
	taskId: z.string(),
	override: runtimePreviewTaskOverrideSchema.nullable(),
	effective: runtimePreviewEffectiveProfileSchema.nullable(),
	issues: z.array(runtimePreviewIssueSchema),
	/** True when the live generation no longer matches the saved profile (explicit restart applies it). */
	staleProfile: z.boolean(),
	error: z.string().optional(),
});
export type RuntimePreviewTaskOverrideSaveResponse = z.infer<typeof runtimePreviewTaskOverrideSaveResponseSchema>;

/**
 * ER-03: the *stored* per-task override, read on its own so the Preview pane can
 * label each field inherited or overridden. The effective profile alone cannot
 * answer that: an override that happens to equal the project default is
 * indistinguishable from an unset field once merged.
 */
export const runtimePreviewTaskOverrideGetResponseSchema = z.object({
	ok: z.boolean(),
	taskId: z.string(),
	/** Null when the task has no override, so every field is inherited. */
	override: runtimePreviewTaskOverrideSchema.nullable(),
	error: z.string().optional(),
});
export type RuntimePreviewTaskOverrideGetResponse = z.infer<typeof runtimePreviewTaskOverrideGetResponseSchema>;

// ── ER-07: agent-initiated Playwright checks against a live preview ─────────
//
// A running task preview can be checked by an agent through one bounded,
// task-scoped action. The request names either an approved suite or a bounded
// list of Playwright interactions; it never carries arbitrary test code, and it
// is bound to the task's active writer session and preview generation. The
// result record is the durable evidence a task can point at (and ER-08 can
// reuse its `verifiedRoute`/`testTarget` fields).

/**
 * One bounded Playwright interaction inside a check request. The vocabulary is
 * deliberately small and typed: the worker executes these as data, never as
 * code supplied by the agent.
 */
export const runtimePreviewCheckInteractionSchema = z.discriminatedUnion("action", [
	/** Navigate the preview to a root-relative route on its own origin. */
	z.object({
		action: z.literal("goto"),
		route: z.string().min(1).max(500),
	}),
	/** Assert the rendered page contains the given text. */
	z.object({
		action: z.literal("expectText"),
		text: z.string().min(1).max(200),
	}),
	/** Click the first element whose accessible text matches. */
	z.object({
		action: z.literal("clickText"),
		text: z.string().min(1).max(200),
	}),
]);
export type RuntimePreviewCheckInteraction = z.infer<typeof runtimePreviewCheckInteractionSchema>;

/** An agent-declared hint about where the turn's change is visible (ER-08). */
export const runtimePreviewCheckFollowHintSchema = z.object({
	/** Same-preview root-relative route the agent declares (validated against project mappings). */
	route: z.string().min(1).max(500),
	/** Optional stable component anchor within that route. */
	component: z.string().min(1).max(100).optional(),
});
export type RuntimePreviewCheckFollowHint = z.infer<typeof runtimePreviewCheckFollowHintSchema>;

export const runtimePreviewCheckRequestSchema = z.object({
	taskId: z.string().min(1).max(200),
	/** An approved suite id (see the preview-check suite registry); mutually exclusive with `interactions`. */
	suite: z.string().min(1).max(64).optional(),
	/** A bounded interaction list; mutually exclusive with `suite`. */
	interactions: z.array(runtimePreviewCheckInteractionSchema).max(12).optional(),
	/**
	 * AA-S1: the launch attempt token from the agent environment, so a superseded
	 * child or plugin cannot request a check for a task it no longer owns.
	 */
	attemptId: z.string().min(1).max(200).optional(),
	/**
	 * ER-08: an agent-declared hint about where this turn's change is visible.
	 * The route is validated against the project's declared route mappings at
	 * request time and re-validated at follow-resolution time; an unvalidated
	 * or unmapped hint is a refusal, never a navigation.
	 */
	followHint: runtimePreviewCheckFollowHintSchema.optional(),
});
export type RuntimePreviewCheckRequest = z.infer<typeof runtimePreviewCheckRequestSchema>;

/** Terminal outcome of one check run. `passed` is the only success status. */
export const runtimePreviewCheckStatusSchema = z.enum(["passed", "failed", "timed_out", "cancelled", "error"]);
export type RuntimePreviewCheckStatus = z.infer<typeof runtimePreviewCheckStatusSchema>;

/** One failed step, bounded: the step title plus a short error excerpt. */
export const runtimePreviewCheckFailedStepSchema = z.object({
	title: z.string(),
	error: z.string().nullable(),
});
export type RuntimePreviewCheckFailedStep = z.infer<typeof runtimePreviewCheckFailedStepSchema>;

/** A retained check artifact (a screenshot), bounded in count and size. */
export const runtimePreviewCheckArtifactSchema = z.object({
	name: z.string(),
	bytes: z.number().int().nonnegative(),
});
export type RuntimePreviewCheckArtifact = z.infer<typeof runtimePreviewCheckArtifactSchema>;

/**
 * The durable result record for one check run, stored task-scoped and returned
 * verbatim by the reads. `verifiedRoute` and `testTarget` are the small typed
 * seam ER-08 reuses: the route a passing check verified and what it targeted.
 */
export const runtimePreviewCheckResultSchema = z.object({
	schemaVersion: z.literal(1),
	checkId: z.string(),
	taskId: z.string(),
	workspaceId: z.string(),
	/** The preview generation this check was bound to at request time. */
	generationId: z.string(),
	suite: z.string().nullable(),
	interactionCount: z.number().int().nonnegative().nullable(),
	status: runtimePreviewCheckStatusSchema,
	startedAt: z.number(),
	finishedAt: z.number().nullable(),
	durationMs: z.number().int().nonnegative().nullable(),
	totals: z.object({
		total: z.number().int().nonnegative(),
		passed: z.number().int().nonnegative(),
		failed: z.number().int().nonnegative(),
		skipped: z.number().int().nonnegative(),
	}),
	failedSteps: z.array(runtimePreviewCheckFailedStepSchema),
	/** Bounded tail of the worker's output; never contains the gateway grant. */
	outputExcerpt: z.string(),
	artifacts: z.array(runtimePreviewCheckArtifactSchema),
	/** ER-08 seam: the same-preview route a passing check verified (null otherwise). */
	verifiedRoute: z.string().nullable(),
	/** ER-08 seam: the suite id or interaction target the check ran (null otherwise). */
	testTarget: z.string().nullable(),
	/** ER-08: the agent-declared follow hint this run carried, when it carried one. */
	followHint: runtimePreviewCheckFollowHintSchema.nullable().optional(),
	message: z.string().nullable(),
});
export type RuntimePreviewCheckResult = z.infer<typeof runtimePreviewCheckResultSchema>;

export const runtimePreviewCheckResponseSchema = z.object({
	ok: z.boolean(),
	message: z.string().nullable(),
	/** Present for every settled run (including failures); null for a refusal. */
	result: runtimePreviewCheckResultSchema.nullable(),
});
export type RuntimePreviewCheckResponse = z.infer<typeof runtimePreviewCheckResponseSchema>;

export const runtimePreviewCheckGetRequestSchema = z.object({
	taskId: z.string().min(1).max(200),
	/** Omit to read the task's most recent settled or running check. */
	checkId: z.string().min(1).max(200).optional(),
});
export type RuntimePreviewCheckGetRequest = z.infer<typeof runtimePreviewCheckGetRequestSchema>;

export const runtimePreviewCheckGetResponseSchema = z.object({
	ok: z.boolean(),
	message: z.string().nullable(),
	result: runtimePreviewCheckResultSchema.nullable(),
});
export type RuntimePreviewCheckGetResponse = z.infer<typeof runtimePreviewCheckGetResponseSchema>;

export const runtimePreviewCheckListResponseSchema = z.object({
	ok: z.boolean(),
	message: z.string().nullable(),
	/** Newest first, bounded. */
	results: z.array(runtimePreviewCheckResultSchema),
});
export type RuntimePreviewCheckListResponse = z.infer<typeof runtimePreviewCheckListResponseSchema>;

// ── ER-08: follow the last completed turn ─────────────────────────────────
//
// A completed agent turn can resolve to one *preview follow target*: a
// validated same-preview relative route (plus an optional stable component
// anchor) that the Preview pane may bring into view. Targets are resolved
// server-side from the turn's own evidence — a route a passing Playwright run
// verified, an agent-declared hint checked against the project's route
// mappings, or deterministic changed-file mappings — and published bound to
// the preview generation they belong to. A turn that yields no reliable
// target publishes `target: null` with a `note` saying why, never a guess.

/**
 * One resolved follow target. `route` is always a validated same-preview
 * root-relative route — the pane builds the navigation URL from the live
 * generation's own gateway origin plus this route, and nothing else.
 */
export const runtimePreviewFollowTargetSchema = z.object({
	route: z.string().min(1).max(500),
	/** Stable component anchor for in-place focus (opt-in app anchors), or null. */
	component: z.string().min(1).max(100).nullable(),
	/** How the target resolved: a passing Playwright run, a validated agent hint, or file mappings. */
	source: z.enum(["playwright", "hint", "mapping"]),
	/** The declared mapping entry the target came from (null for a Playwright-verified route). */
	mappingId: z.string().min(1).max(64).nullable(),
	/** Bounded changed-path list the mapping resolution considered (empty for playwright/hint). */
	changedPaths: z.array(z.string()),
});
export type RuntimePreviewFollowTarget = z.infer<typeof runtimePreviewFollowTargetSchema>;

/**
 * The published outcome for one completed turn. `generationId` binds the
 * publication to the preview generation it was resolved against; a retained
 * publication re-binds (never re-guesses) when the operator explicitly brings
 * a new generation up.
 */
export const runtimePreviewFollowPublicationSchema = z.object({
	schemaVersion: z.literal(1),
	workspaceId: z.string(),
	taskId: z.string(),
	/** The preview generation this publication is bound to; null while no generation owns it. */
	generationId: z.string().nullable(),
	/** The completed turn's checkpoint number. */
	turn: z.number().int().positive(),
	/** The completed turn's checkpoint commit — the dedupe identity together with the generation. */
	checkpointCommit: z.string(),
	publishedAt: z.number(),
	/** The resolved target, or null when the turn yields none (`note` says why). */
	target: runtimePreviewFollowTargetSchema.nullable(),
	/** Why there is no target, when there is none. */
	note: z.string().nullable(),
	/** True when the turn changed more paths than the bounded list carries. */
	truncated: z.boolean(),
});
export type RuntimePreviewFollowPublication = z.infer<typeof runtimePreviewFollowPublicationSchema>;

/** The Preview pane's read of one task's follow state (poll-able, in-memory, cheap). */
export const runtimePreviewFollowStatusResponseSchema = z.object({
	ok: z.boolean(),
	taskId: z.string(),
	state: runtimePreviewStateSchema,
	generationId: z.string().nullable(),
	/** The latest publication for this task, or null when no completed turn has been followed yet. */
	publication: runtimePreviewFollowPublicationSchema.nullable(),
	error: z.string().optional(),
});
export type RuntimePreviewFollowStatusResponse = z.infer<typeof runtimePreviewFollowStatusResponseSchema>;

// ---------------------------------------------------------------------------
// BE-03: server-owned task operations.
//
// Typed procedures that consolidate task creation, editing, dependency
// linking, lifecycle transitions (start/pause/resume/return-to-backlog,
// complete, discard, delete) into authoritative server-side operations.
// Clients request an action and display the outcome; they do not orchestrate
// multi-step workflows or bypass server safeguards. Every mutation runs under
// the per-workspace lock, validates the lifecycle transition, and returns a
// stable, structured result so retries are idempotent.
// ---------------------------------------------------------------------------

/** Fields accepted when creating a task card (placed in Backlog). */
export const runtimeTaskCreateRequestSchema = z.object({
	title: z.string().optional(),
	prompt: z.string().min(1),
	baseRef: z.string().optional(),
	startInPlanMode: z.boolean().optional(),
	autoReviewEnabled: z.boolean().optional(),
	autoReviewMode: runtimeTaskAutoReviewModeSchema.optional(),
	images: z.array(runtimeTaskImageSchema).optional(),
	agentId: runtimeAgentIdSchema.optional(),
	clineSettings: runtimeTaskClineSettingsSchema.optional(),
});
export type RuntimeTaskCreateRequest = z.infer<typeof runtimeTaskCreateRequestSchema>;

export const runtimeTaskCreateResponseSchema = z.object({
	ok: z.boolean(),
	task: runtimeBoardCardSchema.nullable(),
	error: z.string().optional(),
});
export type RuntimeTaskCreateResponse = z.infer<typeof runtimeTaskCreateResponseSchema>;

/** Create a task and start its agent session as one server-owned workflow. */
export const runtimeTaskCreateAndStartRequestSchema = runtimeTaskCreateRequestSchema;
export type RuntimeTaskCreateAndStartRequest = z.infer<typeof runtimeTaskCreateAndStartRequestSchema>;

export const runtimeTaskCreateAndStartResponseSchema = z.object({
	ok: z.boolean(),
	task: runtimeBoardCardSchema.nullable(),
	summary: runtimeTaskSessionSummarySchema.nullable(),
	error: z.string().optional(),
});
export type RuntimeTaskCreateAndStartResponse = z.infer<typeof runtimeTaskCreateAndStartResponseSchema>;

/**
 * Edit a task card's mutable fields. Omitted optional fields preserve the
 * card's current values; null clears agentId/clineSettings.
 */
export const runtimeTaskUpdateRequestSchema = z.object({
	taskId: z.string().min(1),
	title: z.string().optional(),
	prompt: z.string().min(1),
	baseRef: z.string().optional(),
	startInPlanMode: z.boolean().optional(),
	autoReviewEnabled: z.boolean().optional(),
	autoReviewMode: runtimeTaskAutoReviewModeSchema.optional(),
	images: z.array(runtimeTaskImageSchema).optional(),
	agentId: runtimeAgentIdSchema.nullable().optional(),
	clineSettings: runtimeTaskClineSettingsSchema.nullable().optional(),
});
export type RuntimeTaskUpdateRequest = z.infer<typeof runtimeTaskUpdateRequestSchema>;

export const runtimeTaskUpdateResponseSchema = z.object({
	ok: z.boolean(),
	updated: z.boolean(),
	task: runtimeBoardCardSchema.nullable(),
	error: z.string().optional(),
});
export type RuntimeTaskUpdateResponse = z.infer<typeof runtimeTaskUpdateResponseSchema>;

/** Link two tasks as a dependency edge (at least one endpoint in Backlog). */
export const runtimeTaskLinkDependencyRequestSchema = z.object({
	taskId: z.string().min(1),
	linkedTaskId: z.string().min(1),
});
export type RuntimeTaskLinkDependencyRequest = z.infer<typeof runtimeTaskLinkDependencyRequestSchema>;

export const runtimeTaskLinkDependencyResponseSchema = z.object({
	ok: z.boolean(),
	added: z.boolean(),
	dependency: runtimeBoardDependencySchema.nullable(),
	reason: z.enum(["missing_task", "same_task", "duplicate", "trash_task", "non_backlog"]).nullable(),
	error: z.string().optional(),
});
export type RuntimeTaskLinkDependencyResponse = z.infer<typeof runtimeTaskLinkDependencyResponseSchema>;

/** Remove a dependency edge by its id. */
export const runtimeTaskUnlinkDependencyRequestSchema = z.object({
	dependencyId: z.string().min(1),
});
export type RuntimeTaskUnlinkDependencyRequest = z.infer<typeof runtimeTaskUnlinkDependencyRequestSchema>;

export const runtimeTaskUnlinkDependencyResponseSchema = z.object({
	ok: z.boolean(),
	removed: z.boolean(),
	error: z.string().optional(),
});
export type RuntimeTaskUnlinkDependencyResponse = z.infer<typeof runtimeTaskUnlinkDependencyResponseSchema>;

/** Start a task's agent session (server-owned launch with safeguards). */
export const runtimeTaskStartRequestSchema = z.object({
	taskId: z.string().min(1),
});
export type RuntimeTaskStartRequest = z.infer<typeof runtimeTaskStartRequestSchema>;

export const runtimeTaskStartResponseSchema = z.object({
	ok: z.boolean(),
	task: runtimeBoardCardSchema.nullable(),
	summary: runtimeTaskSessionSummarySchema.nullable(),
	error: z.string().optional(),
});
export type RuntimeTaskStartResponse = z.infer<typeof runtimeTaskStartResponseSchema>;

/** Pause a running task session (stop the process, keep the card in place). */
export const runtimeTaskPauseRequestSchema = z.object({
	taskId: z.string().min(1),
});
export type RuntimeTaskPauseRequest = z.infer<typeof runtimeTaskPauseRequestSchema>;

export const runtimeTaskPauseResponseSchema = z.object({
	ok: z.boolean(),
	summary: runtimeTaskSessionSummarySchema.nullable(),
	error: z.string().optional(),
});
export type RuntimeTaskPauseResponse = z.infer<typeof runtimeTaskPauseResponseSchema>;

/** Resume a paused task session. */
export const runtimeTaskResumeRequestSchema = z.object({
	taskId: z.string().min(1),
});
export type RuntimeTaskResumeRequest = z.infer<typeof runtimeTaskResumeRequestSchema>;

export const runtimeTaskResumeResponseSchema = runtimeTaskStartResponseSchema;
export type RuntimeTaskResumeResponse = z.infer<typeof runtimeTaskResumeResponseSchema>;

/** Return an In Progress task to Backlog (server-owned deferral). */
export const runtimeTaskReturnToBacklogRequestSchema = z.object({
	taskId: z.string().min(1),
});
export type RuntimeTaskReturnToBacklogRequest = z.infer<typeof runtimeTaskReturnToBacklogRequestSchema>;

export const runtimeTaskReturnToBacklogResponseSchema = z.object({
	ok: z.boolean(),
	error: z.string().optional(),
});
export type RuntimeTaskReturnToBacklogResponse = z.infer<typeof runtimeTaskReturnToBacklogResponseSchema>;

/** Complete a task: move to Done, stop sessions, and let the server queue
 * dispatch any newly-ready dependents according to policy. */
export const runtimeTaskCompleteRequestSchema = z.object({
	taskId: z.string().min(1),
});
export type RuntimeTaskCompleteRequest = z.infer<typeof runtimeTaskCompleteRequestSchema>;

export const runtimeTaskCompleteResponseSchema = z.object({
	ok: z.boolean(),
	moved: z.boolean(),
	/** Backlog dependents that became ready; the server queue owns their dispatch. */
	readyTaskIds: z.array(z.string()),
	error: z.string().optional(),
});
export type RuntimeTaskCompleteResponse = z.infer<typeof runtimeTaskCompleteResponseSchema>;

/** Discard a task: move to Trash, stop sessions, and reconcile worktree cleanup. */
export const runtimeTaskDiscardRequestSchema = z.object({
	taskId: z.string().min(1),
});
export type RuntimeTaskDiscardRequest = z.infer<typeof runtimeTaskDiscardRequestSchema>;

export const runtimeTaskDiscardResponseSchema = z.object({
	ok: z.boolean(),
	moved: z.boolean(),
	cleanup: runtimeWorktreeDeleteResponseSchema.nullable(),
	error: z.string().optional(),
});
export type RuntimeTaskDiscardResponse = z.infer<typeof runtimeTaskDiscardResponseSchema>;

/** Delete a task: remove it from the board, stop sessions, and delete its worktree. */
export const runtimeTaskDeleteRequestSchema = z.object({
	taskId: z.string().min(1),
});
export type RuntimeTaskDeleteRequest = z.infer<typeof runtimeTaskDeleteRequestSchema>;

export const runtimeTaskDeleteResponseSchema = z.object({
	ok: z.boolean(),
	deleted: z.boolean(),
	cleanup: runtimeWorktreeDeleteResponseSchema.nullable(),
	error: z.string().optional(),
});
export type RuntimeTaskDeleteResponse = z.infer<typeof runtimeTaskDeleteResponseSchema>;
