// PRTRACK-1: the frozen consumer API for PR-driven task workflows.
//
// This router exposes: task PR settings/selection/resume/tracking-state,
// authorized versioned snapshot reads + refresh, revision-checked record
// mutators (comment dispatch, merge binding), repair-owner
// select/transfer/release, fenced operation reservations, and versioned
// snapshot subscriptions with durable replay cursors.
//
// No new pollers or settings plumbing live here: every read is delegated to
// the runtime-wide PR tracking coordinator (one coordinator, one poll per
// canonical PR per access scope) and every durable mutation goes through the
// revision-checked PR record store under the tracking-registry mutex.
import type {
	AutoMergeCheckCandidatesRequest,
	AutoMergeCheckCandidatesResponse,
	AutoMergeCheckEvidence,
	AutoMergePolicyGetRequest,
	AutoMergePolicyGetResponse,
	AutoMergePolicyUpdateRequest,
	AutoMergePolicyUpdateResponse,
	GitHubPrTaskBinding,
	GitHubPrTaskIdentity,
	GitHubPrTrackingRecord,
	RuntimeAgentId,
	RuntimeAutoReviewEffectiveSettings,
	RuntimeAutoReviewResetEpisodeRequest,
	RuntimeAutoReviewResetEpisodeResponse,
	RuntimeBoardCard,
	RuntimePrAuthorizedSnapshotRequest,
	RuntimePrAuthorizedSnapshotResponse,
	RuntimePrCommentDispatchUpdateRequest,
	RuntimePrConflictRecheckRequest,
	RuntimePrConflictRecheckResponse,
	RuntimePrConflictRepairRequest,
	RuntimePrConflictRepairResponse,
	RuntimePrConflictState,
	RuntimePrOperationReleaseRequest,
	RuntimePrOperationReservationRequest,
	RuntimePrOperationReservationResponse,
	RuntimePrOperationValidateRequest,
	RuntimePrRecordMutationResponse,
	RuntimePrRepairOwnerResponse,
	RuntimePrRepairOwnerSelectRequest,
	RuntimePrRepairOwnerTransferRequest,
	RuntimePrReservationState,
	RuntimePrSnapshotRefreshRequest,
	RuntimePrSnapshotRefreshResponse,
	RuntimePrSubscriptionRequest,
	RuntimePrSubscriptionResponse,
	RuntimePrTaskOwner,
	RuntimeTaskAutomationPrSelectRequest,
	RuntimeTaskAutomationPrSelectResponse,
	RuntimeTaskMergeBindingUpdateRequest,
	RuntimeTaskPrSettingsRequest,
	RuntimeTaskPrSettingsResponse,
	RuntimeTaskPrTrackingResumeRequest,
	RuntimeTaskPrTrackingResumeResponse,
	RuntimeTaskTrackingStateRequest,
	RuntimeTaskTrackingStateResponse,
} from "../core/api-contract";
import { setTaskSelectedAutomationPr, updateTaskPrSettings } from "../core/task-board-mutations";
import { type AutoMergePolicyStore, normalizeAutoMergeRepository } from "../pr-tracking/auto-merge-policy-store";
import {
	type AutoReviewGlobalSettings,
	type AutoReviewOrchestrator,
	resolveAutoReviewTaskSettings,
} from "../pr-tracking/auto-review-orchestration";
import { type ConflictRepairService, findLinkForPrKey } from "../pr-tracking/conflict-repair-dispatch";
import type { ConflictStateService } from "../pr-tracking/conflict-state-service";
import type { PrInstalledConsumers } from "../pr-tracking/pr-consumer-registry";
import { isTrackingSupportedPr, parseCanonicalPrKey } from "../pr-tracking/pr-identity";
import { evaluatePrLifecycleGate, isCommentServableAgent } from "../pr-tracking/pr-lifecycle-gate";
import {
	assignRepairOwner,
	findTaskCard,
	getCardLinkedPrKeys,
	listRepairOwnerCandidates,
	type PrBoardSnapshot,
	resolveCardAutomationPrKey,
	selectRepairOwner,
	transferRepairOwner,
} from "../pr-tracking/pr-owner-selection";
import type { PrRecordStoreBase } from "../pr-tracking/pr-record-store";
import { releasePrOperation, reservePrOperation, validatePrOperation } from "../pr-tracking/pr-reservations";
import { reconcileTaskSubscriptions } from "../pr-tracking/pr-task-subscriptions";
import type { PrTrackingCoordinator } from "../pr-tracking/pr-tracking-coordinator";
import { loadWorkspaceBoardById, mutateWorkspaceState } from "../state/workspace-state";
import type { RuntimeTrpcWorkspaceScope } from "./app-router";

export interface CreatePrTrackingApiDependencies {
	getPrTrackingCoordinator: () => PrTrackingCoordinator | null;
	getPrTrackingStore: () => PrRecordStoreBase;
	/** AUTOREV-03: server-owned auto-review orchestration (episode reset). */
	getAutoReviewOrchestrator?: () => AutoReviewOrchestrator | null;
	/** AUTOREV-07: load global auto-review settings for effective-settings resolution. */
	loadGlobalAutoReviewSettings?: () => Promise<AutoReviewGlobalSettings> | AutoReviewGlobalSettings;
	/**
	 * AM-1: the durable per-repository auto-merge policy store. Used to
	 * resolve the CURRENT policy for a task's selected Automation PR before
	 * the settings mutation arms the card against it.
	 */
	getAutoMergePolicyStore: () => AutoMergePolicyStore;
	listManagedWorkspaceBoards: () => Promise<PrBoardSnapshot[]>;
	broadcastRuntimeWorkspaceStateUpdated: (scope: RuntimeTrpcWorkspaceScope) => void | Promise<void>;
	/** B-5.5-style writer liveness probe (drain precondition for repair-owner transfer). */
	isTaskWriterActive?: (workspaceId: string, taskId: string) => Promise<boolean> | boolean;
	/**
	 * PRTRACK-1: the shared single-flight reconcile pass (server wiring).
	 * When present, ALL subscription reconciliation in this API goes through
	 * it so passes never interleave; the fallback reconciles directly.
	 */
	runPrTrackingReconcilePass?: () => Promise<void>;
	/**
	 * PRTRACK-1: resolves the task's effective agent — a live session's
	 * agent when one exists, else the workspace's selected agent. A card
	 * with `agentId` unset does NOT default to Cline; it inherits the
	 * workspace's selected agent (same precedence as task start).
	 */
	getEffectiveTaskAgentId?: (
		scope: RuntimeTrpcWorkspaceScope,
		taskId: string,
	) => Promise<RuntimeAgentId | null> | (RuntimeAgentId | null);
	/** Audited operator actions (force releases) are reported here. */
	warn?: (message: string) => void;
	/**
	 * PCR-1: the conflict-state provider (lazy snapshot top-up + advisory local
	 * probe). Optional in partial harnesses: no conflict block is produced and
	 * the tracking-state read never blocks on it.
	 */
	getConflictStateService?: () => ConflictStateService | null;
	/**
	 * PCR-2: the explicit conflict-repair dispatcher behind the Resolve
	 * conflicts button. Optional in partial harnesses (the mutation refuses).
	 */
	getConflictRepairService?: () => ConflictRepairService | null;
}

/** Human-facing mapping for coordinator subscription blockers. */
const SUBSCRIPTION_BLOCKER_MESSAGES: Record<
	string,
	{ kind: RuntimeTaskTrackingStateResponse["blockers"][number]["kind"]; message: string }
> = {
	malformed_key: { kind: "auth", message: "The recorded PR link cannot be parsed." },
	unsupported_host: { kind: "unsupported_host", message: "This PR host is not supported by tracking automation." },
	auth: { kind: "auth", message: "GitHub authentication is unavailable for this PR." },
	scope: { kind: "auth", message: "No access scope is available for this task's PR." },
	scheduler: { kind: "scheduler", message: "The PR tracking scheduler is blocked; reads are paused." },
	record_malformed: { kind: "needs_human", message: "The PR tracking record is malformed." },
};

/**
 * The repair owner's current state against the live boards: deleted when the
 * task no longer exists anywhere, disabled when it is no longer an eligible
 * candidate (work stops, no handoff), active otherwise.
 */
function toOwnerView(
	owner: (GitHubPrTaskIdentity & { ownerRevision: number }) | null,
	candidates: Array<{ workspaceId: string; taskId: string; label: string }>,
	boards: PrBoardSnapshot[],
): RuntimePrTaskOwner | null {
	if (!owner) {
		return null;
	}
	const candidate = candidates.find((c) => c.workspaceId === owner.workspaceId && c.taskId === owner.taskId);
	if (candidate) {
		return {
			workspaceId: owner.workspaceId,
			taskId: owner.taskId,
			ownerRevision: owner.ownerRevision,
			label: candidate.label,
			state: "active",
		};
	}
	const boardEntry = boards.find((entry) => entry.workspaceId === owner.workspaceId);
	const card = boardEntry ? findTaskCard(boardEntry.board, owner.taskId) : null;
	if (!card) {
		return {
			workspaceId: owner.workspaceId,
			taskId: owner.taskId,
			ownerRevision: owner.ownerRevision,
			label: `${owner.workspaceId}/${owner.taskId}`,
			state: "deleted",
		};
	}
	return {
		workspaceId: owner.workspaceId,
		taskId: owner.taskId,
		ownerRevision: owner.ownerRevision,
		label: `${owner.workspaceId}/${card.card.title || card.card.id}`,
		state: "disabled",
	};
}

function toReservationView(record: GitHubPrTrackingRecord | null): RuntimePrReservationState {
	if (!record) {
		return { state: "none", reservedBy: null, reservedOperation: null, fencingGeneration: 0 };
	}
	return {
		state: record.reservation.state,
		reservedBy: record.reservation.reservedBy,
		reservedOperation: record.reservation.reservedOperation,
		fencingGeneration: record.reservation.fencingGeneration,
	};
}

export function createPrTrackingApi(deps: CreatePrTrackingApiDependencies) {
	const source = {
		listBoards: () => deps.listManagedWorkspaceBoards(),
		// All three PR tracking consumers (comment follow-up, merge
		// completion, and the AM-3 auto-merge eligibility observer) are
		// always installed.
		installedConsumers: () => ({ comments: true, mergeCompletion: true, autoMerge: true, autoReview: true }),
	};

	/** Reconcile live task-derived subscriptions after a board change. */
	async function reconcileDemand(): Promise<void> {
		if (deps.runPrTrackingReconcilePass) {
			// The shared single-flight pass: coalesced with the startup pass,
			// board-save triggers, poll-time backstop, and other API triggers.
			await deps.runPrTrackingReconcilePass();
			return;
		}
		const coordinator = deps.getPrTrackingCoordinator();
		if (!coordinator) {
			return;
		}
		await reconcileTaskSubscriptions(coordinator, source);
	}

	/**
	 * Best-effort auto owner-selection for one canonical PR: exactly one
	 * eligible candidate is assigned atomically; multiple candidates report
	 * ambiguity (no assignment). Selection is card-link based; the
	 * cross-repository-reference protection lives at the point of use
	 * (the record's verified head mapping keys the write gate, and the
	 * repair turn validates the task's delivery branch — see
	 * pr-owner-selection).
	 */
	async function autoSelectOwnerFor(canonicalPrKey: string, boards: PrBoardSnapshot[]): Promise<void> {
		const store = deps.getPrTrackingStore();
		await selectRepairOwner(store, canonicalPrKey, boards);
	}

	async function loadScopedCard(
		scope: RuntimeTrpcWorkspaceScope,
		taskId: string,
	): Promise<{ card: RuntimeBoardCard; columnId: string } | null> {
		const board = await loadWorkspaceBoardById(scope.workspaceId);
		return findTaskCard(board, taskId);
	}

	const setTaskPrSettings = async (
		scope: RuntimeTrpcWorkspaceScope,
		input: RuntimeTaskPrSettingsRequest,
	): Promise<RuntimeTaskPrSettingsResponse> => {
		// AM-1: resolve the CURRENT repository policy for the task's selected
		// Automation PR BEFORE the locked board write: enabling
		// autoMergeWhenApproved arms the card against this policy revision.
		// If the policy edits in the tiny window between this read and the
		// write, the card is armed at most one revision behind and the
		// eligibility evaluator (AM-3) fails closed against the stale
		// revision — the next deliberate re-enable re-arms it.
		let autoMergePolicy: { repository: string; revision: number } | null = null;
		if (input.autoMergeWhenApproved === true) {
			const preCard = await loadScopedCard(scope, input.taskId);
			const selectedKey = preCard ? resolveCardAutomationPrKey(preCard.card).key : null;
			const parsed = selectedKey ? parseCanonicalPrKey(selectedKey) : null;
			if (parsed && selectedKey && isTrackingSupportedPr(selectedKey)) {
				const policy = await deps.getAutoMergePolicyStore().loadPolicy(parsed.repository);
				if (policy) {
					autoMergePolicy = { repository: policy.repository, revision: policy.revision };
				}
			}
		}
		const response = await mutateWorkspaceState<RuntimeTaskPrSettingsResponse>(scope.workspacePath, (state) => {
			const result = updateTaskPrSettings(
				state.board,
				input.taskId,
				{
					autoAddressComments: input.autoAddressComments,
					autoFinishOnMerge: input.autoFinishOnMerge,
					autoMergeWhenApproved: input.autoMergeWhenApproved,
					autoPrReviewEnabled: input.autoPrReviewEnabled,
					autoReviewHarnessOverride: input.autoReviewHarnessOverride,
					autoReviewMaxIterationsOverride: input.autoReviewMaxIterationsOverride,
					autoReviewCanApproveOverride: input.autoReviewCanApproveOverride,
					expectedSettingsRevision: input.expectedSettingsRevision,
				},
				Date.now(),
				{ autoMergePolicy },
			);
			const toResponse = (
				ok: boolean,
				reason: RuntimeTaskPrSettingsResponse["reason"],
			): RuntimeTaskPrSettingsResponse => ({
				ok,
				taskId: input.taskId,
				autoAddressComments: result.autoAddressComments,
				autoFinishOnMerge: result.autoFinishOnMerge,
				autoMergeWhenApproved: result.autoMergeWhenApproved,
				autoPrReviewEnabled: result.autoPrReviewEnabled,
				autoReviewHarnessOverride: result.autoReviewHarnessOverride,
				autoReviewMaxIterationsOverride: result.autoReviewMaxIterationsOverride,
				autoReviewCanApproveOverride: result.autoReviewCanApproveOverride,
				armedAutoMergePolicyRevision: result.armedAutoMergePolicyRevision,
				selectedAutomationPrKey: result.selectedAutomationPrKey,
				settingsRevision: result.settingsRevision,
				reason,
				error: null,
			});
			if (result.conflict) {
				return { value: toResponse(false, "conflict"), board: state.board, save: false };
			}
			if (!result.updated) {
				if (result.task === null) {
					return { value: toResponse(false, "missing_task"), board: state.board, save: false };
				}
				// Auto-merge precondition rejected: no write happened.
				if (result.reason) {
					return { value: toResponse(false, result.reason), board: state.board, save: false };
				}
				// No-op write: nothing changed; the revision is untouched and
				// this reports success.
				return { value: toResponse(true, null), board: state.board, save: false };
			}
			return { value: toResponse(true, null), board: result.board, save: true };
		});
		if (response.value.ok) {
			await reconcileDemand();
			const boards = await deps.listManagedWorkspaceBoards();
			const after = await loadScopedCard(scope, input.taskId);
			if (after) {
				const resolved = resolveCardAutomationPrKey(after.card);
				if (resolved.key) {
					await autoSelectOwnerFor(resolved.key, boards);
				}
			}
			await deps.broadcastRuntimeWorkspaceStateUpdated(scope);
		}
		return response.value;
	};

	const selectTaskAutomationPr = async (
		scope: RuntimeTrpcWorkspaceScope,
		input: RuntimeTaskAutomationPrSelectRequest,
	): Promise<RuntimeTaskAutomationPrSelectResponse> => {
		const found = await loadScopedCard(scope, input.taskId);
		if (!found) {
			return {
				ok: false,
				taskId: input.taskId,
				selectedAutomationPrKey: null,
				settingsRevision: 0,
				candidates: [],
				blocker: "missing_task",
				error: null,
			};
		}
		const card = found.card;
		const currentRevision = card.settingsRevision ?? 0;
		const candidates = resolveCardAutomationPrKey(card).candidates;
		if (typeof input.expectedSettingsRevision === "number" && input.expectedSettingsRevision !== currentRevision) {
			return {
				ok: false,
				taskId: input.taskId,
				selectedAutomationPrKey: card.selectedAutomationPrKey ?? null,
				settingsRevision: currentRevision,
				candidates,
				blocker: "conflict",
				error: null,
			};
		}
		let selected: string | null;
		let blocker: RuntimeTaskAutomationPrSelectResponse["blocker"] = null;
		if (input.prKey === undefined) {
			if (card.selectedAutomationPrKey) {
				selected = card.selectedAutomationPrKey;
			} else if (candidates.length === 1) {
				selected = candidates[0];
			} else if (candidates.length > 1) {
				selected = null;
				blocker = "ambiguous";
			} else {
				selected = null;
				blocker = "no_matching_link";
			}
		} else if (input.prKey === null) {
			selected = null;
		} else if (candidates.includes(input.prKey)) {
			selected = input.prKey;
		} else {
			selected = null;
			blocker = "no_matching_link";
		}
		if (blocker !== null) {
			return {
				ok: false,
				taskId: input.taskId,
				selectedAutomationPrKey: card.selectedAutomationPrKey ?? null,
				settingsRevision: currentRevision,
				candidates,
				blocker,
				error: null,
			};
		}
		// The selection write happens INSIDE the workspace-state mutation:
		// setTaskSelectedAutomationPr re-checks the revision against the
		// just-read card, so a concurrent settings write between the pre-read
		// and this write is a conflict, never silently overwritten.
		let written = false;
		let writtenRevision = 0;
		await mutateWorkspaceState<null>(scope.workspacePath, (state) => {
			const result = setTaskSelectedAutomationPr(state.board, input.taskId, selected, currentRevision);
			if (result.conflict || !result.changed) {
				return { value: null, board: state.board, save: false };
			}
			written = true;
			writtenRevision = result.settingsRevision;
			return { value: null, board: result.board, save: true };
		});
		if (!written) {
			return {
				ok: false,
				taskId: input.taskId,
				selectedAutomationPrKey: card.selectedAutomationPrKey ?? null,
				settingsRevision: currentRevision,
				candidates,
				blocker: "conflict",
				error: null,
			};
		}
		await reconcileDemand();
		const boards = await deps.listManagedWorkspaceBoards();
		if (selected) {
			await autoSelectOwnerFor(selected, boards);
		}
		await deps.broadcastRuntimeWorkspaceStateUpdated(scope);
		return {
			ok: true,
			taskId: input.taskId,
			selectedAutomationPrKey: selected,
			settingsRevision: writtenRevision,
			candidates,
			blocker: null,
			error: null,
		};
	};

	const getTaskTrackingState = async (
		scope: RuntimeTrpcWorkspaceScope,
		input: RuntimeTaskTrackingStateRequest,
	): Promise<RuntimeTaskTrackingStateResponse> => {
		const coordinator = deps.getPrTrackingCoordinator();
		const found = await loadScopedCard(scope, input.taskId);
		if (!found) {
			return {
				ok: false,
				taskId: input.taskId,
				settingsRevision: 0,
				staleRevision: false,
				autoAddressComments: false,
				autoFinishOnMerge: false,
				autoMergeWhenApproved: false,
				autoPrReviewEnabled: true,
				autoReviewHarnessOverride: null,
				autoReviewMaxIterationsOverride: null,
				autoReviewCanApproveOverride: null,
				autoReviewEffective: null,
				autoReviewState: null,
				armedAutoMergePolicyRevision: null,
				selectedAutomationPrKey: null,
				explicitAutomationPrKey: null,
				eligible: false,
				legacyCompletionGated: false,
				mergeFinishesInReview: false,
				blockers: [{ kind: "needs_human", message: "Task not found" }],
				commentsSupportedForTask: false,
				owner: null,
				ownerLabel: null,
				ownerCandidates: [],
				reservation: { state: "none", reservedBy: null, reservedOperation: null, fencingGeneration: 0 },
				snapshot: null,
				terminalStop: null,
				autoMergeEligibility: null,
				autoMergeAttempt: null,
				error: null,
			};
		}
		const card = found.card;
		const settingsRevision = card.settingsRevision ?? 0;
		const resolved = resolveCardAutomationPrKey(card);
		// Per-task agent support: comment follow-up serves native Cline, Pi,
		// OpenCode, and Vibe tasks; merge completion is provider-independent. An UNSET card
		// agentId means "use the workspace's selected agent", not Cline —
		// resolve the effective agent the same way task start does.
		let effectiveAgentId: RuntimeAgentId | null = null;
		if (deps.getEffectiveTaskAgentId) {
			try {
				effectiveAgentId = await deps.getEffectiveTaskAgentId(scope, input.taskId);
			} catch {
				effectiveAgentId = null;
			}
		}
		if (effectiveAgentId === null && isCommentServableAgent(card.agentId)) {
			// Resolver unavailable: only an explicit servable per-card agent counts.
			effectiveAgentId = card.agentId;
		}
		const commentsServableTask = isCommentServableAgent(effectiveAgentId);
		// Both PR tracking consumers are always installed, so the shared
		// lifecycle gate keys off the task's own PR automation settings —
		// except the comments half, which only owns tasks the comment
		// automation can actually serve (native Cline, Pi, OpenCode, or Vibe).
		const installed: PrInstalledConsumers = {
			comments: commentsServableTask,
			mergeCompletion: true,
			autoMerge: true,
			autoReview: true,
		};
		const gate = evaluatePrLifecycleGate({ card, installed });
		const blockers: Array<{ kind: RuntimeTaskTrackingStateResponse["blockers"][number]["kind"]; message: string }> =
			[];
		const commentsSupportedForTask = commentsServableTask;
		const coordinatorState = coordinator ? coordinator.getState() : null;
		if (coordinatorState?.schedulerBlocked) {
			blockers.push({ kind: "scheduler", message: "The PR tracking scheduler is blocked; reads are paused." });
		}
		// Per-task access blocker from the live subscription (e.g. an
		// unsupported host or scope failure for this task's PR).
		const subscriptionState = coordinator
			? coordinator
					.listSubscriptions()
					.find((entry) => entry.workspaceId === scope.workspaceId && entry.taskId === input.taskId)
			: undefined;
		if (subscriptionState && subscriptionState.canonicalPrKey === resolved.key) {
			if (coordinatorState?.authBlocker) {
				blockers.push({ kind: "auth", message: coordinatorState.authBlocker });
			}
			if (subscriptionState.blocker && !(subscriptionState.blocker === "auth" && coordinatorState?.authBlocker)) {
				const mapping = SUBSCRIPTION_BLOCKER_MESSAGES[subscriptionState.blocker];
				blockers.push({
					kind: mapping.kind,
					message:
						subscriptionState.blocker === "auth"
							? "PR tracking has not reconnected yet. Retry PR tracking."
							: mapping.message,
				});
			}
		}
		const active = found.columnId === "in_progress" || found.columnId === "review";
		if (resolved.ambiguous) {
			blockers.push({
				kind: "ambiguous_selection",
				message: "Multiple PR links are recorded; select the Automation PR explicitly.",
			});
		}
		if (!resolved.key) {
			blockers.push({ kind: "waiting_for_linked_pr", message: "No PR link is recorded for this task yet." });
		}
		if (card.autoAddressComments === true && !commentsServableTask) {
			blockers.push({
				kind: "comments_unsupported",
				message: "Comment follow-up automation requires a native Cline, Pi, OpenCode, or Vibe task.",
			});
		}
		const eligible = active && resolved.key !== null && gate.legacyCompletionGated;
		let record: GitHubPrTrackingRecord | null = null;
		let binding: GitHubPrTaskBinding | null = null;
		if (resolved.key) {
			const loaded = await deps.getPrTrackingStore().loadRecord(resolved.key);
			if (loaded.ok) {
				record = loaded.record;
				binding =
					record.taskBindings.find(
						(item) => item.workspaceId === scope.workspaceId && item.taskId === input.taskId,
					) ?? null;
			}
		}
		const boards = await deps.listManagedWorkspaceBoards();
		const candidates = resolved.key ? listRepairOwnerCandidates(resolved.key, boards) : [];
		const owner = resolved.key && record ? record.commentAutomation.repairOwner : null;
		const ownerView = toOwnerView(owner, candidates, boards);
		if (owner && ownerView?.state === "deleted") {
			blockers.push({ kind: "owner_deleted", message: "The repair owner task was deleted; reassign to continue." });
		}
		if (owner && ownerView?.state === "disabled") {
			blockers.push({
				kind: "owner_invalidated",
				message: "The repair owner is no longer eligible; work stopped without handoff.",
			});
		}
		if (resolved.key && candidates.length > 1 && (!owner || ownerView?.state !== "active")) {
			blockers.push({
				kind: "choose_repair_owner",
				message: "Multiple tasks qualify to repair this PR; choose the owner.",
			});
		}
		if (binding?.terminalStop?.reason === "merged_unresolved") {
			blockers.push({ kind: "needs_human", message: "Merge reconciliation needs a human decision." });
		}
		// AUTOREV-07: resolve effective auto-review settings for this task.
		let autoReviewEffective: RuntimeAutoReviewEffectiveSettings | null = null;
		if (deps.loadGlobalAutoReviewSettings) {
			try {
				const global = await deps.loadGlobalAutoReviewSettings();
				autoReviewEffective = resolveAutoReviewTaskSettings(card, global, effectiveAgentId);
			} catch {
				autoReviewEffective = null;
			}
		}
		// AUTOREV-07: a PR record is shared by same-PR cards. Send only this
		// task's receipts, and only expose the shared episode when this task
		// has a receipt that can use it; never let another card drive this
		// panel's status or reset action.
		const autoReviewState = record?.autoReview
			? {
					...record.autoReview,
					episode: record.autoReview.runs.some(
						(run) => run.workspaceId === scope.workspaceId && run.taskId === input.taskId,
					)
						? record.autoReview.episode
						: null,
					runs: record.autoReview.runs.filter(
						(run) => run.workspaceId === scope.workspaceId && run.taskId === input.taskId,
					),
				}
			: null;
		const snapshot = coordinator ? coordinator.getTaskAuthorizedSnapshot(scope.workspaceId, input.taskId) : null;
		// PCR-1: the conflict block for the resolved Automation PR. Read from
		// the durable record (never auto-merge's opt-in-gated status); the
		// service tops the snapshot up lazily so opening the PRs tab is enough
		// to know the answer. A failure here must never fail the whole read.
		let conflict: RuntimePrConflictState | null = null;
		if (resolved.key !== null) {
			const conflictService = deps.getConflictStateService?.() ?? null;
			const link = findLinkForPrKey(card, resolved.key);
			if (conflictService !== null && link !== null) {
				try {
					conflict = await conflictService.compute({
						workspaceId: scope.workspaceId,
						workspacePath: scope.workspacePath,
						taskId: input.taskId,
						prKey: resolved.key,
						baseRef: card.baseRef,
						provider: link.provider,
						host: link.host,
						repository: link.repository,
						active,
					});
				} catch (error) {
					deps.warn?.(
						`[pr-conflict] state read failed task=${input.taskId} error=${
							error instanceof Error ? error.message : String(error)
						}`,
					);
				}
			}
		}
		return {
			ok: true,
			taskId: input.taskId,
			settingsRevision,
			staleRevision:
				typeof input.expectedSettingsRevision === "number" && input.expectedSettingsRevision !== settingsRevision,
			autoAddressComments: card.autoAddressComments === true,
			autoFinishOnMerge: card.autoFinishOnMerge === true,
			autoMergeWhenApproved: card.autoMergeWhenApproved !== false,
			autoPrReviewEnabled: card.autoPrReviewEnabled !== false,
			autoReviewHarnessOverride: card.autoReviewHarnessOverride ?? null,
			autoReviewMaxIterationsOverride: card.autoReviewMaxIterationsOverride ?? null,
			autoReviewCanApproveOverride: card.autoReviewCanApproveOverride ?? null,
			autoReviewEffective,
			autoReviewState,
			armedAutoMergePolicyRevision: card.armedAutoMergePolicyRevision ?? null,
			selectedAutomationPrKey: resolved.key,
			explicitAutomationPrKey:
				card.selectedAutomationPrKey && getCardLinkedPrKeys(card).includes(card.selectedAutomationPrKey)
					? card.selectedAutomationPrKey
					: null,
			eligible,
			legacyCompletionGated: gate.legacyCompletionGated,
			mergeFinishesInReview: gate.mergeFinishesInReview,
			blockers,
			commentsSupportedForTask,
			owner: ownerView,
			ownerLabel: owner && owner.workspaceId !== scope.workspaceId ? (ownerView?.label ?? null) : null,
			ownerCandidates: candidates.map((candidate) => ({
				workspaceId: candidate.workspaceId,
				taskId: candidate.taskId,
			})),
			reservation: toReservationView(record),
			snapshot: snapshot
				? {
						checkedAt: snapshot.checkedAt,
						isStale: snapshot.isStale,
						prState: snapshot.snapshot ? snapshot.snapshot.metadata.state : null,
					}
				: null,
			terminalStop: binding?.terminalStop
				? { reason: binding.terminalStop.reason, observedAt: binding.terminalStop.observedAt }
				: null,
			autoMergeEligibility: binding?.autoMerge ?? null,
			autoMergeAttempt: binding?.autoMergeAttempt ?? null,
			conflict,
			conflictRepair: card.conflictRepair ?? null,
			error: null,
		};
	};

	/**
	 * PCR-1: the Re-check affordance — one forced provider metadata read for
	 * the conflict block, then a recompute. Rate limits argue for a debounce,
	 * so the forced read goes through the coordinator's own coalescing and
	 * Retry-After handling; it never claims a green light GitHub has not
	 * reported.
	 */
	const refreshTaskPrConflict = async (
		scope: RuntimeTrpcWorkspaceScope,
		input: RuntimePrConflictRecheckRequest,
	): Promise<RuntimePrConflictRecheckResponse> => {
		const conflictService = deps.getConflictStateService?.() ?? null;
		if (conflictService === null) {
			return { ok: false, conflict: null, error: "Conflict-state reads are not available in this runtime." };
		}
		const found = await loadScopedCard(scope, input.taskId);
		if (!found) {
			return { ok: false, conflict: null, error: "Task not found" };
		}
		const resolved = resolveCardAutomationPrKey(found.card);
		if (resolved.key !== input.prKey) {
			return { ok: false, conflict: null, error: "This PR is not the task's Automation PR." };
		}
		const link = findLinkForPrKey(found.card, input.prKey);
		if (link === null) {
			return { ok: false, conflict: null, error: "The PR link could not be parsed." };
		}
		const active = found.columnId === "in_progress" || found.columnId === "review";
		try {
			const conflict = await conflictService.recheck({
				workspaceId: scope.workspaceId,
				workspacePath: scope.workspacePath,
				taskId: input.taskId,
				prKey: input.prKey,
				baseRef: found.card.baseRef,
				provider: link.provider,
				host: link.host,
				repository: link.repository,
				active,
			});
			return { ok: true, conflict, error: null };
		} catch (error) {
			return {
				ok: false,
				conflict: null,
				error: error instanceof Error ? error.message : String(error),
			};
		}
	};

	/**
	 * PCR-2: dispatch the explicit conflict-repair turn for one named PR.
	 * Every precondition is a visible refusal (see the guard table in
	 * `docs/runtime/pr-conflict-repair.md`).
	 */
	const resolveTaskPrConflicts = async (
		scope: RuntimeTrpcWorkspaceScope,
		input: RuntimePrConflictRepairRequest,
	): Promise<RuntimePrConflictRepairResponse> => {
		const service = deps.getConflictRepairService?.() ?? null;
		if (service === null) {
			return {
				ok: false,
				taskId: input.taskId,
				prKey: input.prKey,
				headSha: null,
				dispatchedAt: null,
				reason: "send_failed",
				error: "Conflict repair is not available in this runtime.",
			};
		}
		return await service.resolveTaskPrConflicts(scope, input);
	};

	const getTaskPrSnapshot = async (
		scope: RuntimeTrpcWorkspaceScope,
		input: RuntimePrAuthorizedSnapshotRequest,
	): Promise<RuntimePrAuthorizedSnapshotResponse> => {
		const coordinator = deps.getPrTrackingCoordinator();
		if (!coordinator) {
			return {
				ok: false,
				taskId: input.taskId,
				version: 0,
				snapshot: null,
				isStale: true,
				checkedAt: null,
				error: null,
			};
		}
		const result = coordinator.getTaskAuthorizedSnapshot(scope.workspaceId, input.taskId);
		return {
			ok: true,
			taskId: input.taskId,
			version: result.version ?? 0,
			snapshot: result.snapshot,
			isStale: result.isStale,
			checkedAt: result.checkedAt,
			error: null,
		};
	};

	const refreshTaskPrSnapshot = async (
		scope: RuntimeTrpcWorkspaceScope,
		input: RuntimePrSnapshotRefreshRequest,
	): Promise<RuntimePrSnapshotRefreshResponse> => {
		const coordinator = deps.getPrTrackingCoordinator();
		if (!coordinator) {
			return { ok: false, coalesced: false, checkedAt: null, error: "PR tracking coordinator is not available" };
		}
		const sub = coordinator
			.listSubscriptions()
			.find((entry) => entry.workspaceId === scope.workspaceId && entry.taskId === input.taskId);
		if (!sub) {
			return { ok: false, coalesced: false, checkedAt: null, error: "No active subscription for this task" };
		}
		const found = await loadScopedCard(scope, input.taskId);
		const resolved = found ? resolveCardAutomationPrKey(found.card) : null;
		if (!resolved?.key || resolved.key !== sub.canonicalPrKey) {
			return {
				ok: false,
				coalesced: false,
				checkedAt: null,
				error: "No current Automation PR subscription for this task",
			};
		}
		const refreshed = await coordinator.refresh(sub.canonicalPrKey, sub.accessScopeId);
		const after = coordinator.getTaskAuthorizedSnapshot(scope.workspaceId, input.taskId);
		return { ok: true, coalesced: refreshed.coalesced, checkedAt: after.checkedAt, error: null };
	};

	/**
	 * Resolve the caller's task -> canonical PR key + record + repair-owner
	 * check. `ambiguous_selection` / `missing_task` / `no_record` /
	 * `not_owner` are the only preconditions for record mutators.
	 */
	async function resolveRecordContext(
		scope: RuntimeTrpcWorkspaceScope,
		taskId: string,
	): Promise<
		| { ok: true; prKey: string; record: GitHubPrTrackingRecord; isOwner: boolean }
		| {
				ok: false;
				reason: "missing_task" | "ambiguous_selection" | "no_record" | "not_owner";
				recordRevision: number | null;
		  }
	> {
		const found = await loadScopedCard(scope, taskId);
		if (!found) {
			return { ok: false, reason: "missing_task", recordRevision: null };
		}
		const resolved = resolveCardAutomationPrKey(found.card);
		if (!resolved.key) {
			return { ok: false, reason: resolved.ambiguous ? "ambiguous_selection" : "no_record", recordRevision: null };
		}
		const loaded = await deps.getPrTrackingStore().loadRecord(resolved.key);
		if (!loaded.ok) {
			return { ok: false, reason: "no_record", recordRevision: null };
		}
		const owner = loaded.record.commentAutomation.repairOwner;
		const isOwner = owner !== null && owner.workspaceId === scope.workspaceId && owner.taskId === taskId;
		return { ok: true, prKey: resolved.key, record: loaded.record, isOwner };
	}

	const updateTaskCommentDispatch = async (
		scope: RuntimeTrpcWorkspaceScope,
		input: RuntimePrCommentDispatchUpdateRequest,
	): Promise<RuntimePrRecordMutationResponse> => {
		const context = await resolveRecordContext(scope, input.taskId);
		if (!context.ok) {
			return { ok: false, recordRevision: context.recordRevision, reason: context.reason, error: null };
		}
		if (!context.isOwner) {
			return {
				ok: false,
				recordRevision: context.record.revision,
				reason: "not_owner",
				error: "Only the repair owner may dispatch comment follow-ups.",
			};
		}
		// Consumer-side CAS: the caller must hold the same owner tenure it
		// observed (a handoff between read and write is a conflict, even
		// though the record CAS already covers the revision bump).
		if (
			typeof input.expectedOwnerRevision === "number" &&
			context.record.commentAutomation.repairOwner?.ownerRevision !== input.expectedOwnerRevision
		) {
			return {
				ok: false,
				recordRevision: context.record.revision,
				reason: "conflict",
				error: "Owner revision mismatch: a repair-owner handoff occurred.",
			};
		}
		const store = deps.getPrTrackingStore();
		const expected = input.expectedRecordRevision;
		const result = await store.updateRecord(context.prKey, expected, (record) => ({
			...record,
			commentAutomation: {
				...record.commentAutomation,
				dispatch: input.dispatch,
			},
		}));
		if (!result.ok) {
			return { ok: false, recordRevision: null, reason: "conflict", error: `Record conflict: ${result.reason}` };
		}
		return { ok: true, recordRevision: result.record.revision, reason: null, error: null };
	};

	const resumeTaskPrTracking = async (
		scope: RuntimeTrpcWorkspaceScope,
		input: RuntimeTaskPrTrackingResumeRequest,
	): Promise<RuntimeTaskPrTrackingResumeResponse> => {
		const coordinator = deps.getPrTrackingCoordinator();
		const found = await loadScopedCard(scope, input.taskId);
		if (!coordinator) {
			return { ok: false, resumed: false, reason: "no_subscription", error: null };
		}
		if (!found) {
			return { ok: false, resumed: false, reason: "no_subscription", error: "Task not found" };
		}
		const resolved = resolveCardAutomationPrKey(found.card);
		if (!resolved.key) {
			return {
				ok: false,
				resumed: false,
				reason: resolved.ambiguous ? "ineligible" : "no_subscription",
				error: null,
			};
		}
		const result = await coordinator.resumePrTracking(scope.workspaceId, input.taskId);
		if (!result.ok) {
			const known = new Set([
				"no_subscription",
				"auth",
				"scope",
				"record",
				"no_binding",
				"still_terminal",
				"ineligible",
				"unsupported_host",
			]);
			return {
				ok: false,
				resumed: false,
				reason: known.has(result.reason)
					? (result.reason as RuntimeTaskPrTrackingResumeResponse["reason"])
					: "failed",
				error: null,
			};
		}
		return { ok: true, resumed: result.resumed, reason: null, error: null };
	};

	const updateTaskMergeBinding = async (
		scope: RuntimeTrpcWorkspaceScope,
		input: RuntimeTaskMergeBindingUpdateRequest,
	): Promise<RuntimePrRecordMutationResponse> => {
		const context = await resolveRecordContext(scope, input.taskId);
		if (!context.ok) {
			return { ok: false, recordRevision: context.recordRevision, reason: context.reason, error: null };
		}
		// The merge binding is per TASK, not per owner: any task whose own
		// binding selects this PR consumes its own merge completion. The
		// revision-checked record CAS (required expectedRecordRevision) is
		// the only concurrency guard.
		const store = deps.getPrTrackingStore();
		const expected = input.expectedRecordRevision;
		const result = await store.updateRecord(context.prKey, expected, (record) => ({
			...record,
			taskBindings: record.taskBindings.map((item) =>
				item.workspaceId === scope.workspaceId && item.taskId === input.taskId
					? { ...item, mergeCompletion: input.mergeCompletion }
					: item,
			),
		}));
		if (!result.ok) {
			return { ok: false, recordRevision: null, reason: "conflict", error: `Record conflict: ${result.reason}` };
		}
		return { ok: true, recordRevision: result.record.revision, reason: null, error: null };
	};

	const selectRepairOwnerProcedure = async (
		scope: RuntimeTrpcWorkspaceScope,
		input: RuntimePrRepairOwnerSelectRequest,
	): Promise<RuntimePrRepairOwnerResponse> => {
		// Explicit owner assignment (the ambiguity-resolution path): the
		// caller names the task to assign; validation against the live
		// candidate list happens inside assignRepairOwner.
		const found = await loadScopedCard(scope, input.taskId);
		if (!found) {
			return { ok: false, owner: null, reason: "missing_task", candidates: [], error: null };
		}
		const resolved = resolveCardAutomationPrKey(found.card);
		if (!resolved.key) {
			return {
				ok: false,
				owner: null,
				reason: resolved.ambiguous ? "ambiguous" : "no_candidates",
				candidates: [],
				error: null,
			};
		}
		const boards = await deps.listManagedWorkspaceBoards();
		const result = await assignRepairOwner(
			deps.getPrTrackingStore(),
			resolved.key,
			boards,
			{ workspaceId: scope.workspaceId, taskId: input.taskId },
			{ expectedOwnerRevision: input.expectedOwnerRevision },
		);
		return {
			ok: result.ok,
			owner: result.owner ? toOwnerView(result.owner, result.candidates, boards) : null,
			reason: result.reason,
			candidates: toOwnerList(result.candidates, result.owner),
			error: null,
		};
	};

	const transferRepairOwnerProcedure = async (
		scope: RuntimeTrpcWorkspaceScope,
		input: RuntimePrRepairOwnerTransferRequest,
	): Promise<RuntimePrRepairOwnerResponse> => {
		const fromFound = await loadScopedCard(scope, input.fromTaskId);
		if (!fromFound) {
			return { ok: false, owner: null, reason: "missing_task", candidates: [], error: null };
		}
		const resolved = resolveCardAutomationPrKey(fromFound.card);
		if (!resolved.key) {
			return {
				ok: false,
				owner: null,
				reason: resolved.ambiguous ? "ambiguous" : "no_candidates",
				candidates: [],
				error: null,
			};
		}
		// Drain precondition: no live writer session on source or target.
		const toWorkspaceId = input.toWorkspaceId ?? scope.workspaceId;
		let drained = true;
		try {
			if (await deps.isTaskWriterActive?.(scope.workspaceId, input.fromTaskId)) {
				drained = false;
			}
			if (drained && input.toTaskId && (await deps.isTaskWriterActive?.(toWorkspaceId, input.toTaskId)) === true) {
				drained = false;
			}
		} catch {
			drained = false;
		}
		const boards = await deps.listManagedWorkspaceBoards();
		const result = await transferRepairOwner(
			deps.getPrTrackingStore(),
			resolved.key,
			{ workspaceId: scope.workspaceId, taskId: input.fromTaskId },
			input.toTaskId ? { workspaceId: toWorkspaceId, taskId: input.toTaskId } : null,
			boards,
			{ writerActionsDrained: drained, expectedOwnerRevision: input.expectedOwnerRevision },
		);
		return {
			ok: result.ok,
			owner: result.owner ? toOwnerView(result.owner, result.candidates, boards) : null,
			reason: result.reason,
			candidates: toOwnerList(result.candidates, result.owner),
			error: null,
		};
	};

	const reservePrOperationProcedure = async (
		scope: RuntimeTrpcWorkspaceScope,
		input: RuntimePrOperationReservationRequest,
	): Promise<RuntimePrOperationReservationResponse> => {
		const context = await resolveRecordContext(scope, input.taskId);
		if (!context.ok) {
			return { ok: false, status: "blocked", reservation: toReservationView(null), error: context.reason };
		}
		// AM-4/AUTOREV-03: the fenced merge write and the auto-review run
		// reservation are exclusive to the server-side executors; the browser
		// can neither reserve nor trigger them.
		if (input.operation === "auto_merge" || input.operation === "auto_review") {
			return {
				ok: false,
				status: "blocked",
				reservation: toReservationView(context.record),
				error:
					input.operation === "auto_merge"
						? "Auto-merge is reserved exclusively by the server-side auto-merge executor."
						: "Auto-review is reserved exclusively by the server-side auto-review orchestrator.",
			};
		}
		const result = await reservePrOperation(
			deps.getPrTrackingStore(),
			context.prKey,
			input.operation,
			{
				workspaceId: scope.workspaceId,
				taskId: input.taskId,
			},
			{
				// Per-operation authorization: comment follow-ups are
				// owner-gated; merge completion is claimable by the task
				// whose own binding selects this PR (already verified by
				// resolveRecordContext from the caller's card).
				requireOwner: input.operation === "comment_followup",
				headRepository: input.headRepository ?? null,
				headRef: input.headRef ?? null,
				expectedFencingGeneration: input.expectedFencingGeneration,
			},
		);
		const record = await deps.getPrTrackingStore().loadRecord(context.prKey);
		return {
			ok: result.status === "reserved",
			status: result.status,
			reservation: toReservationView(record.ok ? record.record : null),
			error: result.status === "reserved" ? null : `Reservation ${result.status}`,
		};
	};

	const validatePrOperationProcedure = async (
		scope: RuntimeTrpcWorkspaceScope,
		input: RuntimePrOperationValidateRequest,
	): Promise<RuntimePrOperationReservationResponse> => {
		const context = await resolveRecordContext(scope, input.taskId);
		if (!context.ok) {
			return { ok: false, status: "blocked", reservation: toReservationView(null), error: context.reason };
		}
		// AUTOREV-03: the auto_review reservation is server-only; browsers
		// must not validate it either.
		if (input.operation === "auto_review") {
			return {
				ok: false,
				status: "blocked",
				reservation: toReservationView(context.record),
				error: "Auto-review is reserved exclusively by the server-side auto-review orchestrator.",
			};
		}
		const result = await validatePrOperation(deps.getPrTrackingStore(), context.prKey, input.operation, {
			workspaceId: scope.workspaceId,
			taskId: input.taskId,
		});
		const record = await deps.getPrTrackingStore().loadRecord(context.prKey);
		return {
			ok: result.status === "reserved",
			status: result.status,
			reservation: toReservationView(record.ok ? record.record : null),
			error: result.status === "reserved" ? null : `Operation validation ${result.status}`,
		};
	};

	const releasePrOperationProcedure = async (
		scope: RuntimeTrpcWorkspaceScope,
		input: RuntimePrOperationReleaseRequest,
	): Promise<RuntimePrOperationReservationResponse> => {
		const context = await resolveRecordContext(scope, input.taskId);
		if (!context.ok) {
			return { ok: false, status: "blocked", reservation: toReservationView(null), error: context.reason };
		}
		// AM-4/AUTOREV-03: the `auto_merge` and `auto_review` fences are
		// exclusively owned by the server-side executors: the browser can
		// neither reserve nor release them (a same-task non-force release
		// would pass `heldByCaller`, and the force liveness probe cannot see
		// the in-process executor/orchestrator).
		if (input.operation === "auto_merge" || input.operation === "auto_review") {
			return {
				ok: false,
				status: "blocked",
				reservation: toReservationView(context.record),
				error:
					input.operation === "auto_merge"
						? "Auto-merge is reserved exclusively by the server-side auto-merge executor."
						: "Auto-review is reserved exclusively by the server-side auto-review orchestrator.",
			};
		}
		const force = input.force === true;
		if (force) {
			const reservation = context.record.reservation;
			const held =
				reservation.state === "reserved" && reservation.reservedBy !== null
					? {
							operation: reservation.reservedOperation,
							holder: reservation.reservedBy,
							generation: reservation.fencingGeneration,
						}
					: null;
			if (
				!input.expectedHolder ||
				typeof input.expectedFencingGeneration !== "number" ||
				!held ||
				held.operation !== input.operation ||
				held.holder.workspaceId !== input.expectedHolder.workspaceId ||
				held.holder.taskId !== input.expectedHolder.taskId ||
				held.generation !== input.expectedFencingGeneration
			) {
				// The reservation changed since the operator observed it (or the
				// observation was incomplete): a stale operator click must not
				// clear a newer reservation. Audited even when refused.
				deps.warn?.(
					`PR tracking operator force release refused on ${context.prKey} (${input.operation}) by ${scope.workspaceId}/${input.taskId}: observed holder/generation does not match the record`,
				);
				return {
					ok: false,
					status: "stale",
					reservation: toReservationView(context.record),
					error: "Force release requires the holder and fencing generation the operator actually observed.",
				};
			}
			// A live holder can finish its write: verify prior process/session
			// exit before taking over. An uncertain (or unavailable) probe refuses.
			let holderActive: boolean;
			if (!deps.isTaskWriterActive) {
				holderActive = true;
				deps.warn?.(
					`PR tracking operator force release refused on ${context.prKey} (${input.operation}): holder-exit probe unavailable`,
				);
			} else {
				try {
					holderActive = await deps.isTaskWriterActive(held.holder.workspaceId, held.holder.taskId);
				} catch (error: unknown) {
					holderActive = true;
					deps.warn?.(
						`PR tracking operator force release refused on ${context.prKey} (${input.operation}): holder-exit probe failed (${String(error)})`,
					);
				}
			}
			if (holderActive) {
				deps.warn?.(
					`PR tracking operator force release refused on ${context.prKey} (${input.operation}) by ${scope.workspaceId}/${input.taskId}: holder ${held.holder.workspaceId}/${held.holder.taskId} is still active`,
				);
				return {
					ok: false,
					status: "busy",
					reservation: toReservationView(context.record),
					error: "The reservation holder's writer is still active; it can finish or must be stopped first.",
				};
			}
		}
		const result = await releasePrOperation(
			deps.getPrTrackingStore(),
			context.prKey,
			input.operation,
			{
				workspaceId: scope.workspaceId,
				taskId: input.taskId,
			},
			undefined,
			// Re-validate the operator's observed reservation INSIDE the
			// registry transaction: the holder-exit probe above is async, so a
			// re-reservation can land between the record read and this call.
			// A stale observation must return `stale`, never clear a newer
			// reservation.
			{
				force,
				...(force
					? { expectedHolder: input.expectedHolder, expectedFencingGeneration: input.expectedFencingGeneration }
					: {}),
			},
		);
		if (force) {
			// Audited operator action: an explicit release of a reservation
			// held by another (verified-dead) holder.
			deps.warn?.(
				`PR tracking operator force-release of ${input.operation} reservation on ${context.prKey} by ${scope.workspaceId}/${input.taskId} (cleared holder ${input.expectedHolder?.workspaceId}/${input.expectedHolder?.taskId} gen ${input.expectedFencingGeneration}, status ${result.status})`,
			);
		}
		const record = await deps.getPrTrackingStore().loadRecord(context.prKey);
		return {
			ok: result.status === "reserved",
			status: result.status,
			reservation: toReservationView(record.ok ? record.record : null),
			error: result.status === "reserved" ? null : `Release ${result.status}`,
		};
	};

	const readPrSnapshotEvents = async (
		scope: RuntimeTrpcWorkspaceScope,
		input: RuntimePrSubscriptionRequest,
	): Promise<RuntimePrSubscriptionResponse> => {
		const coordinator = deps.getPrTrackingCoordinator();
		if (!coordinator) {
			return { ok: false, events: [], nextCursor: input.fromCursor ?? 0, error: null };
		}
		const result = await coordinator.readTaskSnapshotEvents(
			scope.workspaceId,
			input.taskId,
			input.consumer,
			input.fromCursor,
		);
		return { ok: true, events: result.events, nextCursor: result.nextCursor, error: null };
	};

	/**
	 * AM-5: operator confirmation aid for configuring a repository CI policy.
	 * Suggests the exact check names observed on the task's selected
	 * Automation PR's current head, from ONE bounded, coalesced evidence
	 * read (the shared coordinator read — no new poller, no extra reads per
	 * candidate). Suggestions only: the operator confirms names before
	 * saving a policy. Unknown evidence yields an empty list, never green.
	 */
	const listAutoMergeCheckCandidates = async (
		scope: RuntimeTrpcWorkspaceScope,
		input: AutoMergeCheckCandidatesRequest,
	): Promise<AutoMergeCheckCandidatesResponse> => {
		const found = await loadScopedCard(scope, input.taskId);
		if (!found) {
			return { ok: false, repository: null, candidates: [], headSha: null, checkedAt: null, error: "missing_task" };
		}
		const resolved = resolveCardAutomationPrKey(found.card);
		if (!resolved.key) {
			return {
				ok: false,
				repository: null,
				candidates: [],
				headSha: null,
				checkedAt: null,
				error: resolved.ambiguous ? "ambiguous_selection" : "no_selected_pr",
			};
		}
		const coordinator = deps.getPrTrackingCoordinator();
		if (!coordinator) {
			return {
				ok: false,
				repository: null,
				candidates: [],
				headSha: null,
				checkedAt: null,
				error: "coordinator_unavailable",
			};
		}
		const parsed = parseCanonicalPrKey(resolved.key);
		if (!parsed || !isTrackingSupportedPr(resolved.key)) {
			return {
				ok: false,
				repository: parsed?.repository ?? null,
				candidates: [],
				headSha: null,
				checkedAt: null,
				error: "unsupported_host",
			};
		}
		// Reuse the task's live access scope when one exists (the same scope
		// the polls and the AM-3 observer evaluate against); the coordinator
		// resolves a fresh scope otherwise.
		const subscriptionState = coordinator
			.listSubscriptions()
			.find((entry) => entry.workspaceId === scope.workspaceId && entry.taskId === input.taskId);
		// Coalesce with the AM-3 consumer's evidence reads when the card is
		// armed (same PR + scope + policy revision key).
		const policyRevision = found.card.armedAutoMergePolicyRevision ?? 0;
		const envelope = await coordinator.readAutoMergeEvidence(resolved.key, subscriptionState?.accessScopeId, {
			policyRevision,
		});
		if (!envelope.complete || envelope.headSha === null) {
			return {
				ok: false,
				repository: parsed.repository,
				candidates: [],
				headSha: envelope.headSha,
				checkedAt: envelope.checkedAt,
				error: "evidence_incomplete",
			};
		}
		// Suggested names: only checks that RAN and PASSED on the exact head,
		// so the operator is not pointed at in-flight, failed, stale, or
		// skipped checks (an unknown check name would fail closed forever
		// once armed). Exact identity is required (runId and reporting
		// identity); anything unknown is omitted, never guessed.
		type AutoMergeCheckSource = AutoMergeCheckEvidence["kind"];
		const byName = new Map<string, Set<AutoMergeCheckSource>>();
		const observed = (entry: AutoMergeCheckEvidence): boolean =>
			entry.conclusion === "success" &&
			entry.sha === envelope.headSha &&
			entry.runId !== "0" &&
			entry.sourceId !== null;
		// One pass over both sources: each evidence entry carries its own
		// `kind`, so the check-run and commit-status paths cannot drift.
		for (const entry of [...envelope.checks, ...envelope.statuses]) {
			if (!observed(entry)) {
				continue;
			}
			const sources = byName.get(entry.name) ?? new Set<AutoMergeCheckSource>();
			sources.add(entry.kind);
			byName.set(entry.name, sources);
		}
		const candidates = [...byName.entries()]
			.map(([name, sources]) => ({
				name,
				sources: [...sources].sort((a, b) => a.localeCompare(b)),
			}))
			.sort((a, b) => a.name.localeCompare(b.name));
		return {
			ok: true,
			repository: parsed.repository,
			candidates,
			headSha: envelope.headSha,
			checkedAt: envelope.checkedAt,
			error: null,
		};
	};

	/**
	 * AM-1: read the auto-merge policy for one GitHub repository. Fails
	 * closed: an unnormalizable repository or a malformed store reads as
	 * "no policy" (auto-merge stays disabled). No GitHub access here — this
	 * is purely the durable policy store.
	 */
	const getAutoMergePolicy = async (
		_scope: RuntimeTrpcWorkspaceScope,
		input: AutoMergePolicyGetRequest,
	): Promise<AutoMergePolicyGetResponse> => {
		const normalized = normalizeAutoMergeRepository(input.repository);
		if (!normalized) {
			return { ok: false, repository: "", policy: null };
		}
		const policy = await deps.getAutoMergePolicyStore().loadPolicy(normalized);
		return { ok: true, repository: normalized, policy };
	};

	/**
	 * AM-1: create or replace the auto-merge policy for one GitHub
	 * repository. Revision-checked: a stale `expectedRevision` is a
	 * conflict, never a silent overwrite. Operator edits are audited.
	 */
	const updateAutoMergePolicy = async (
		scope: RuntimeTrpcWorkspaceScope,
		input: AutoMergePolicyUpdateRequest,
	): Promise<AutoMergePolicyUpdateResponse> => {
		const normalized = normalizeAutoMergeRepository(input.repository);
		if (!normalized) {
			// Audited operator action: an unnormalizable repository.
			deps.warn?.(`Auto-merge policy update refused: invalid repository (workspace ${scope.workspaceId})`);
			return { ok: false, repository: "", policy: null, reason: "invalid" };
		}
		const result = await deps.getAutoMergePolicyStore().updatePolicy(
			normalized,
			{
				requiredChecks: input.requiredChecks,
				mergeMethod: input.mergeMethod,
			},
			input.expectedRevision,
		);
		if (!result.ok) {
			// Audited operator action: a rejected policy write (invalid input,
			// a stale revision, or a corrupt store file).
			deps.warn?.(
				`Auto-merge policy update for ${normalized} refused: ${result.reason} (workspace ${scope.workspaceId})`,
			);
			return { ok: false, repository: normalized, policy: null, reason: result.reason };
		}
		deps.warn?.(
			`Auto-merge policy updated for ${normalized}: revision ${result.policy.revision}, ${result.policy.requiredChecks.length} required check(s), method ${result.policy.mergeMethod} (workspace ${scope.workspaceId})`,
		);
		await reconcileDemand();
		return { ok: true, repository: normalized, policy: result.policy, reason: null };
	};

	// AUTOREV-03: explicit operator resume/reset of the shared activated-episode
	// iteration budget. This is the ONLY API path that zeroes prior usage and
	// clears the one-shot cap notification marker.
	const resetAutoReviewEpisodeProcedure = async (
		scope: RuntimeTrpcWorkspaceScope,
		input: RuntimeAutoReviewResetEpisodeRequest,
	): Promise<RuntimeAutoReviewResetEpisodeResponse> => {
		const context = await resolveRecordContext(scope, input.taskId);
		if (!context.ok) {
			return { ok: false, error: context.reason };
		}
		const orchestrator = deps.getAutoReviewOrchestrator?.() ?? null;
		if (!orchestrator) {
			return { ok: false, error: "Auto-review orchestration is not configured." };
		}
		const result = await orchestrator.resetEpisode(context.prKey);
		return { ok: result.ok, error: result.ok ? null : (result.reason ?? "Episode reset failed.") };
	};

	return {
		setTaskPrSettings,
		selectTaskAutomationPr,
		resumeTaskPrTracking,
		getTaskTrackingState,
		refreshTaskPrConflict,
		resolveTaskPrConflicts,
		getTaskPrSnapshot,
		refreshTaskPrSnapshot,
		updateTaskCommentDispatch,
		updateTaskMergeBinding,
		getAutoMergePolicy,
		updateAutoMergePolicy,
		listAutoMergeCheckCandidates,
		selectRepairOwner: selectRepairOwnerProcedure,
		transferRepairOwner: transferRepairOwnerProcedure,
		reservePrOperation: reservePrOperationProcedure,
		validatePrOperation: validatePrOperationProcedure,
		releasePrOperation: releasePrOperationProcedure,
		resetAutoReviewEpisode: resetAutoReviewEpisodeProcedure,
		readPrSnapshotEvents,
	};
}

function toOwnerList(
	candidates: Array<{ workspaceId: string; taskId: string; label: string }>,
	currentOwner: (GitHubPrTaskIdentity & { ownerRevision: number }) | null,
): RuntimePrTaskOwner[] {
	return candidates.map((candidate) => ({
		workspaceId: candidate.workspaceId,
		taskId: candidate.taskId,
		// Only the current owner holds a fencing generation; candidates are
		// reported at generation 0 (the value a fresh assignment would start from).
		ownerRevision:
			currentOwner && candidate.workspaceId === currentOwner.workspaceId && candidate.taskId === currentOwner.taskId
				? currentOwner.ownerRevision
				: 0,
		label: candidate.label,
		state: "active" as const,
	}));
}
