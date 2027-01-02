// AUTOREV-03: durable auto-review orchestration over the existing PR tracking
// coordinator/consumer registry (no second poller, no second PR registry).
//
// The orchestrator observes coordinator polls for PRs linked to tasks with
// auto-review enabled by default, gathers exact-head diff/CI evidence through
// the coordinator's coalesced read path, reserves work with the fenced
// `auto_review` operation (server-only), persists small versioned run
// receipts keyed by a STABLE logical review fingerprint (never the mutable
// iteration count), shares one activated-episode review/repair iteration
// budget with automatic comment repair, and recovers conservatively after
// restarts. All scheduling is gated by AUTOREV-01's server rollout switch:
//   - off:      no auto-review work at all;
//   - dry-run:  read-only observation and evidence reconciliation only — no
//               reviewer launch, publication, repair dispatch, budget
//               accounting/stop, or merge gate;
//   - active:   explicit scheduling (backfill of eligible existing heads on
//               activation; queued-work cancellation when leaving active).
//
// V1 does NOT launch real reviewers or publish to GitHub: the worker handoff
// is a stubbed port (AUTOREV-04 owns adapters, AUTOREV-05 owns publication
// attribution/routing). A launcher that reports `launched: false` produces a
// visible blocked receipt and never activates the episode budget, so legacy
// comment-repair behavior is unchanged until a real adapter exists.
import { createHash } from "node:crypto";

import {
	AUTO_REVIEW_DEFAULT_MAX_ITERATIONS,
	AUTO_REVIEW_MAX_RUNS_PER_PR,
	AUTO_REVIEW_RUN_RECEIPT_SCHEMA_VERSION,
	type AutoMergePolicy,
	type AutoReviewCiPolicy,
	type AutoReviewEpisode,
	type AutoReviewRunReceipt,
	type AutoReviewRunState,
	type AutoReviewState,
	type GitHubPrTrackingRecord,
	type RuntimeAgentId,
	type RuntimeAutoReviewRolloutMode,
	type RuntimeBoardCard,
	type RuntimeBoardColumnId,
	type RuntimePrConsumerKind,
	type RuntimeReviewHarnessCatalog,
} from "../core/api-contract";
import { getRuntimeReviewHarnessCatalog, resolveEffectiveReviewHarness } from "../core/review-harness-catalog";
import type {
	AutoReviewEvidenceOptions,
	AutoReviewEvidenceResult,
	AutoReviewFileEvidence,
} from "./auto-review-evidence";
import { resolveCardAutomationPrKey } from "./pr-card-selection";
import type { PrConsumerObservation } from "./pr-consumer-registry";
import { isTrackingSupportedPr } from "./pr-identity";
import { PR_OWNER_ACTIVE_COLUMNS, type PrBoardSnapshot } from "./pr-owner-selection";
import type { PrRecordStoreBase } from "./pr-record-store";
import { releasePrOperation, reservePrOperation } from "./pr-reservations";

/** The server-owned global auto-review settings the orchestrator needs. */
export interface AutoReviewGlobalSettings {
	autoReviewHarnessId: string | null;
	autoReviewMaxIterations: number;
	autoReviewCanApprove: boolean;
	autoReviewPromptTemplate: string;
	autoReviewRolloutMode: RuntimeAutoReviewRolloutMode;
}

/** The coordinator surface the orchestrator uses (structural, lazy-wired). */
export interface AutoReviewCoordinatorPort {
	readAutoReviewEvidence(
		canonicalPrKey: string,
		accessScopeId: string | undefined,
		options: AutoReviewEvidenceOptions,
	): Promise<AutoReviewEvidenceResult>;
	refresh(prKey: string, accessScopeId: string): Promise<{ coalesced: boolean }>;
	listSubscriptions(): Array<{
		workspaceId: string;
		taskId: string;
		canonicalPrKey: string;
		accessScopeId: string;
		consumers: Record<RuntimePrConsumerKind, boolean>;
	}>;
}

/** Stubbed review/repair routing handoff (AUTOREV-04 implements real adapters). */
export interface AutoReviewLaunchInput {
	canonicalPrKey: string;
	workspaceId: string;
	taskId: string;
	headSha: string;
	baseSha: string | null;
	mergeBaseSha: string | null;
	harnessId: string;
	promptTemplate: string;
	/** Sanitized CI context only; CI results never substitute for review. */
	ciSummary: string;
	accessScopeId: string;
	files: AutoReviewFileEvidence[];
	receiptFingerprint: string;
}

export interface AutoReviewWorkerLauncher {
	launch(input: AutoReviewLaunchInput): Promise<{ launched: boolean; error?: string; verdict?: unknown }>;
}

/** Production V1 stub: no local reviewer execution exists in this phase. */
export const stubAutoReviewWorkerLauncher: AutoReviewWorkerLauncher = {
	launch: async () => ({
		launched: false,
		error: "Auto-review worker adapters are not implemented yet (AUTOREV-04).",
	}),
};

export interface AutoReviewOrchestratorDeps {
	store: PrRecordStoreBase;
	getCoordinator: () => AutoReviewCoordinatorPort | null;
	loadGlobalSettings: () => Promise<AutoReviewGlobalSettings>;
	loadPolicy: (repository: string) => Promise<AutoMergePolicy | null>;
	/** Reviewer harness catalog (injectable for tests; production default). */
	reviewHarnessCatalog?: () => RuntimeReviewHarnessCatalog;
	listBoards: () => Promise<PrBoardSnapshot[]>;
	getSelectedAgentId?: (workspaceId: string) => Promise<RuntimeAgentId | null>;
	getTaskCard: (
		workspaceId: string,
		taskId: string,
	) => Promise<{ card: RuntimeBoardCard; columnId: RuntimeBoardColumnId } | null>;
	launcher: AutoReviewWorkerLauncher;
	/** AUTOREV-05: review publisher for validated verdicts. */
	publisher?: AutoReviewPublisherPort;
	/** One-shot cap notification (task panel/activity + optional browser). */
	notifyIterationLimit?: (input: {
		workspaceId: string;
		taskId: string;
		canonicalPrKey: string;
		launchesUsed: number;
		cap: number;
	}) => void | Promise<void>;
	warn?: (message: string) => void;
	now?: () => number;
}

/** AUTOREV-05: publisher port (structural, injectable for tests). */
export interface AutoReviewPublisherPort {
	publish(
		verdict: unknown,
		input: {
			canonicalPrKey: string;
			headSha: string;
			baseSha: string | null;
			currentHeadSha: string;
			prAuthorLogin: string;
			canApprove: boolean;
			rolloutMode: RuntimeAutoReviewRolloutMode;
			manifestFiles: AutoReviewFileEvidence[];
			diffText: string;
			fingerprint: string;
		},
	): Promise<{ ok: boolean; blocker: string | null; event: "COMMENT" | "APPROVE" | null }>;
}

function emptyAutoReviewState(): AutoReviewState {
	return { schemaVersion: AUTO_REVIEW_RUN_RECEIPT_SCHEMA_VERSION, episode: null, runs: [] };
}

function hashRevision(material: string): string {
	return createHash("sha256").update(material).digest("hex");
}

/**
 * Stable logical review fingerprint: repository + canonical PR + exact
 * head/base/merge-base SHAs + effective harness + harness/prompt revisions +
 * approval policy + access scope + CI policy revision. It is deliberately NOT
 * the mutable iteration count — incrementing the budget must not make an
 * already-submitted same-head run look new.
 */
export function computeAutoReviewRunFingerprint(input: {
	repository: string;
	canonicalPrKey: string;
	headSha: string | null;
	baseSha: string | null;
	mergeBaseSha: string | null;
	harnessId: string | null;
	harnessRevision: string;
	promptRevision: string;
	canApprove: boolean;
	accessScopeId: string;
	ciPolicyRevision: number | null;
}): string {
	const material = [
		input.repository.trim().toLowerCase(),
		input.canonicalPrKey,
		input.headSha ?? "",
		input.baseSha ?? "",
		input.mergeBaseSha ?? "",
		input.harnessId ?? "",
		input.harnessRevision,
		input.promptRevision,
		String(input.canApprove),
		input.accessScopeId,
		String(input.ciPolicyRevision ?? ""),
	].join("|");
	return hashRevision(material);
}

export interface AutoReviewTaskEffectiveSettings {
	enabled: boolean;
	harnessId: string | null;
	harnessAvailable: boolean;
	harnessBlocker: string | null;
	harnessRevision: string;
	maxIterations: number;
	canApprove: boolean;
	promptTemplate: string;
	promptRevision: string;
}

/**
 * Resolve effective per-task settings server-side: explicit task override →
 * explicit global override → selected task agent harness (never a hard-coded
 * Vibe fallback). Unavailable/unsafe harnesses produce a visible blocker.
 */
export function resolveAutoReviewTaskSettings(
	card: RuntimeBoardCard,
	global: AutoReviewGlobalSettings,
	taskAgentId: string | null,
	catalog: RuntimeReviewHarnessCatalog = getRuntimeReviewHarnessCatalog(),
): AutoReviewTaskEffectiveSettings {
	const resolved = resolveEffectiveReviewHarness(
		card.autoReviewHarnessOverride,
		global.autoReviewHarnessId,
		taskAgentId,
		catalog,
	);
	const entry = resolved.entry;
	return {
		enabled: card.autoPrReviewEnabled !== false,
		harnessId: resolved.harnessId,
		harnessAvailable: resolved.blocker === null && entry !== null && entry.available,
		harnessBlocker: resolved.blocker,
		harnessRevision: entry
			? hashRevision(JSON.stringify({ id: entry.id, binary: entry.binary, capabilities: entry.capabilities }))
			: "unavailable",
		maxIterations:
			card.autoReviewMaxIterationsOverride ?? global.autoReviewMaxIterations ?? AUTO_REVIEW_DEFAULT_MAX_ITERATIONS,
		canApprove: card.autoReviewCanApproveOverride ?? global.autoReviewCanApprove ?? false,
		promptTemplate: global.autoReviewPromptTemplate,
		promptRevision: hashRevision(global.autoReviewPromptTemplate),
	};
}

export interface AutoReviewClaimantCandidate {
	workspaceId: string;
	taskId: string;
	settings: AutoReviewTaskEffectiveSettings;
}

/**
 * Independent stable review claimant (separate from the repair-owner
 * selection, which only considers autoAddressComments). Works when comments
 * automation is off and never assigns a repair owner. Same-PR cards with
 * conflicting overrides resolve deterministically: the MOST RESTRICTIVE
 * effective settings win (canApprove=false before true, then the smaller
 * iteration cap, then harness id, then workspace/task id); the canonical
 * PR/head-ref fencing (the auto_review reservation) ensures only one
 * claimant holds a given PR/head.
 */
export function selectAutoReviewClaimant(
	candidates: AutoReviewClaimantCandidate[],
): AutoReviewClaimantCandidate | null {
	if (candidates.length === 0) {
		return null;
	}
	const sorted = [...candidates].sort((a, b) => {
		if (a.settings.canApprove !== b.settings.canApprove) {
			return a.settings.canApprove ? 1 : -1;
		}
		if (a.settings.maxIterations !== b.settings.maxIterations) {
			return a.settings.maxIterations - b.settings.maxIterations;
		}
		const ah = a.settings.harnessId ?? "";
		const bh = b.settings.harnessId ?? "";
		if (ah !== bh) {
			return ah < bh ? -1 : 1;
		}
		if (a.workspaceId !== b.workspaceId) {
			return a.workspaceId < b.workspaceId ? -1 : 1;
		}
		return a.taskId < b.taskId ? -1 : a.taskId === b.taskId ? 0 : 1;
	});
	return sorted[0] ?? null;
}

interface RunIdentity {
	headSha: string | null;
	baseSha: string | null;
	mergeBaseSha: string | null;
	harnessId: string | null;
	harnessRevision: string;
	promptRevision: string;
	canApprove: boolean;
	accessScopeId: string;
	ciPolicy: AutoReviewCiPolicy;
}

interface RunPatch {
	state: AutoReviewRunState;
	reason: string | null;
	attempt?: number;
	launchedAt?: number | null;
}

/**
 * Pure receipt patch over a record. Returns null for a no-op so pollers never
 * cause write spam; bounds the runs array by pruning the oldest terminal
 * receipt when full.
 */
function patchAutoReviewRuns(
	record: GitHubPrTrackingRecord,
	input: {
		fingerprint: string;
		workspaceId: string;
		taskId: string;
		identity: RunIdentity;
		patch: RunPatch;
		now: number;
	},
): GitHubPrTrackingRecord | null {
	const autoReview = record.autoReview ?? emptyAutoReviewState();
	const runs = [...autoReview.runs];
	const index = runs.findIndex((run) => run.fingerprint === input.fingerprint);
	if (index === -1) {
		if (runs.length >= AUTO_REVIEW_MAX_RUNS_PER_PR) {
			const prunable = runs.findIndex((run) => run.state !== "queued" && run.state !== "running");
			if (prunable === -1) {
				return null;
			}
			runs.splice(prunable, 1);
		}
		runs.push({
			schemaVersion: AUTO_REVIEW_RUN_RECEIPT_SCHEMA_VERSION,
			fingerprint: input.fingerprint,
			canonicalPrKey: record.canonicalPrKey,
			workspaceId: input.workspaceId,
			taskId: input.taskId,
			...input.identity,
			state: input.patch.state,
			reason: input.patch.reason,
			attempt: input.patch.attempt ?? 0,
			launchedAt: input.patch.launchedAt ?? null,
			createdAt: input.now,
			updatedAt: input.now,
		});
	} else {
		const current = runs[index];
		if (!current) {
			return null;
		}
		const next: AutoReviewRunReceipt = {
			...current,
			state: input.patch.state,
			reason: input.patch.reason,
			...(input.patch.attempt !== undefined ? { attempt: input.patch.attempt } : {}),
			...(input.patch.launchedAt !== undefined ? { launchedAt: input.patch.launchedAt } : {}),
			updatedAt: input.now,
		};
		if (
			next.state === current.state &&
			next.reason === current.reason &&
			next.attempt === current.attempt &&
			next.launchedAt === current.launchedAt
		) {
			return null;
		}
		runs[index] = next;
	}
	return { ...record, autoReview: { ...autoReview, runs } };
}

export class AutoReviewOrchestrator {
	private readonly deps: AutoReviewOrchestratorDeps;
	private readonly now: () => number;

	constructor(deps: AutoReviewOrchestratorDeps) {
		this.deps = deps;
		this.now = deps.now ?? Date.now;
	}

	private settingsFor(
		card: RuntimeBoardCard,
		global: AutoReviewGlobalSettings,
		taskAgentId: string | null,
	): AutoReviewTaskEffectiveSettings {
		return resolveAutoReviewTaskSettings(
			card,
			global,
			taskAgentId,
			this.deps.reviewHarnessCatalog?.() ?? getRuntimeReviewHarnessCatalog(),
		);
	}

	private async updateRecordWithRetry(
		prKey: string,
		mutate: (record: GitHubPrTrackingRecord) => GitHubPrTrackingRecord | null,
	): Promise<boolean> {
		// Revision-checked CAS with bounded retries. A conflict reloads the
		// durable record instead of ignoring the failed reconciliation write.
		for (let attempt = 0; attempt < 3; attempt += 1) {
			const loaded = await this.deps.store.loadRecord(prKey);
			if (!loaded.ok) {
				return false;
			}
			const result = await this.deps.store.updateRecord(prKey, loaded.record.revision, mutate);
			if (result.ok) {
				return true;
			}
			if (result.reason === "conflict") {
				continue;
			}
			return false;
		}
		return false;
	}

	private async upsertRun(
		prKey: string,
		fingerprint: string,
		claimant: { workspaceId: string; taskId: string },
		identity: RunIdentity,
		patch: RunPatch,
	): Promise<void> {
		await this.deps.store.updateRecord(prKey, undefined, (record) =>
			patchAutoReviewRuns(record, {
				fingerprint,
				workspaceId: claimant.workspaceId,
				taskId: claimant.taskId,
				identity,
				patch,
				now: this.now(),
			}),
		);
	}

	/** Cancel queued (never-launched) runs for one task when work stops. */
	private async cancelTaskQueuedRuns(
		prKey: string,
		task: { workspaceId: string; taskId: string },
		reason: string,
	): Promise<void> {
		await this.deps.store.updateRecord(prKey, undefined, (record) => {
			const autoReview = record.autoReview;
			if (
				!autoReview ||
				!autoReview.runs.some(
					(run) => run.state === "queued" && run.workspaceId === task.workspaceId && run.taskId === task.taskId,
				)
			) {
				return null;
			}
			return {
				...record,
				autoReview: {
					...autoReview,
					runs: autoReview.runs.map((run) =>
						run.state === "queued" && run.workspaceId === task.workspaceId && run.taskId === task.taskId
							? { ...run, state: "stale" as const, reason, updatedAt: this.now() }
							: run,
					),
				},
			};
		});
	}

	/** Invalidate every queued run of a PR when the PR becomes ineligible. */
	private async cancelPrQueuedRuns(prKey: string, reason: string): Promise<void> {
		await this.deps.store.updateRecord(prKey, undefined, (record) => {
			const autoReview = record.autoReview;
			if (!autoReview || !autoReview.runs.some((run) => run.state === "queued")) {
				return null;
			}
			return {
				...record,
				autoReview: {
					...autoReview,
					runs: autoReview.runs.map((run) =>
						run.state === "queued" ? { ...run, state: "stale" as const, reason, updatedAt: this.now() } : run,
					),
				},
			};
		});
	}

	/** Mark runs invalidated by a head/base/policy change as stale. */
	private async invalidateStaleRuns(
		prKey: string,
		current: { headSha: string | null; baseSha: string | null; ciPolicyRevision: number | null },
	): Promise<void> {
		// Unreadable or short-circuited evidence may not carry a usable identity.
		// Unknown identity must never invalidate durable in-flight runs.
		if (current.headSha === null || current.baseSha === null) {
			return;
		}
		await this.deps.store.updateRecord(prKey, undefined, (record) => {
			const autoReview = record.autoReview;
			if (!autoReview) {
				return null;
			}
			let changed = false;
			const runs = autoReview.runs.map((run) => {
				if (run.state === "submitted" || run.state === "needs_attention") {
					return run;
				}
				const invalid =
					run.headSha !== current.headSha ||
					run.baseSha !== current.baseSha ||
					(run.ciPolicy.state === "inherit" &&
						current.ciPolicyRevision !== null &&
						run.ciPolicy.policyRevision !== current.ciPolicyRevision);
				if (!invalid) {
					return run;
				}
				changed = true;
				return { ...run, state: "stale" as const, reason: "head_base_or_policy_changed", updatedAt: this.now() };
			});
			return changed ? { ...record, autoReview: { ...autoReview, runs } } : null;
		});
	}

	/** Read the activated-episode budget state without consuming. */
	private async readBudget(
		prKey: string,
	): Promise<{ activated: boolean; launchesUsed: number; capNotifiedAt: number | null }> {
		const loaded = await this.deps.store.loadRecord(prKey);
		if (!loaded.ok) {
			return { activated: false, launchesUsed: 0, capNotifiedAt: null };
		}
		const episode = loaded.record.autoReview?.episode ?? null;
		return {
			activated: episode?.activated === true,
			launchesUsed: episode?.launchesUsed ?? 0,
			capNotifiedAt: episode?.capNotifiedAt ?? null,
		};
	}

	/**
	 * Persist the one-shot cap notification marker BEFORE notifying, so a
	 * restart never duplicates the cap notification (at-most-once).
	 */
	private async notifyIterationLimitOnce(
		prKey: string,
		task: { workspaceId: string; taskId: string },
		cap: number,
	): Promise<void> {
		const loaded = await this.deps.store.loadRecord(prKey);
		if (!loaded.ok) {
			return;
		}
		const episode = loaded.record.autoReview?.episode ?? null;
		if (!episode || episode.capNotifiedAt !== null) {
			return;
		}
		const now = this.now();
		const updated = await this.deps.store.updateRecord(prKey, loaded.record.revision, (current) => {
			const autoReview = current.autoReview ?? emptyAutoReviewState();
			const currentEpisode = autoReview.episode ?? episode;
			return {
				...current,
				autoReview: { ...autoReview, episode: { ...currentEpisode, capNotifiedAt: now } },
			};
		});
		if (updated.ok) {
			await this.deps.notifyIterationLimit?.({
				workspaceId: task.workspaceId,
				taskId: task.taskId,
				canonicalPrKey: prKey,
				launchesUsed: episode.launchesUsed,
				cap,
			});
		}
	}

	/**
	 * Atomically consume one shared iteration (revision-checked CAS with
	 * bounded retries). `activate` is true only for an ACTUAL auto-review
	 * worker launch; automatic comment repair passes false and is unchanged
	 * while the episode is not activated (legacy comment-only episodes).
	 */
	private async consumeAutoReviewIteration(
		prKey: string,
		options: { cap: number; activate: boolean },
	): Promise<{ allowed: boolean; capped: boolean }> {
		for (let attempt = 0; attempt < 3; attempt += 1) {
			const loaded = await this.deps.store.loadRecord(prKey);
			if (!loaded.ok) {
				return { allowed: false, capped: false };
			}
			const record = loaded.record;
			const result = await this.deps.store.updateRecord(prKey, record.revision, (current) => {
				const autoReview = current.autoReview ?? emptyAutoReviewState();
				const episode: AutoReviewEpisode | null = autoReview.episode;
				if (!episode || !episode.activated) {
					if (!options.activate) {
						return null; // legacy episode: no consumption, no write
					}
					return {
						...current,
						autoReview: {
							...autoReview,
							episode: { activated: true, activatedAt: this.now(), launchesUsed: 1, capNotifiedAt: null },
						},
					};
				}
				if (episode.launchesUsed >= options.cap) {
					return null; // cap reached: caller re-reads and treats as capped
				}
				return {
					...current,
					autoReview: { ...autoReview, episode: { ...episode, launchesUsed: episode.launchesUsed + 1 } },
				};
			});
			if (result.ok) {
				return { allowed: true, capped: false };
			}
			if (result.reason === "conflict") {
				continue;
			}
			// A null mutate means either a legacy no-op or the cap is reached:
			// re-read the durable state to distinguish them.
			const after = await this.deps.store.loadRecord(prKey);
			if (!after.ok) {
				return { allowed: false, capped: false };
			}
			const episode = after.record.autoReview?.episode ?? null;
			if (episode?.activated && episode.launchesUsed >= options.cap) {
				return { allowed: false, capped: true };
			}
			if (!episode?.activated && !options.activate) {
				return { allowed: true, capped: false };
			}
			return { allowed: false, capped: false };
		}
		return { allowed: false, capped: false };
	}

	/**
	 * Comment-repair budget gate: called immediately before an automatic
	 * comment-repair launch intent is persisted. Within an activated episode
	 * the repair consumes the shared budget; at the cap both automatic review
	 * and automatic comment repair stop for the episode (one notification).
	 * Operator-initiated conflict repair never calls this gate.
	 */
	async checkAndConsumeRepairIteration(
		canonicalPrKey: string,
		task: { workspaceId: string; taskId: string },
	): Promise<{ allowed: boolean }> {
		const global = await this.deps.loadGlobalSettings().catch(() => null);
		// AUTOREV-03: off, dry-run, and an unreadable rollout mode leave
		// legacy comment repair unchanged. Do not consume or stop the shared
		// budget unless scheduling is explicitly active.
		if (global?.autoReviewRolloutMode !== "active") {
			return { allowed: true };
		}
		const found = await this.deps.getTaskCard(task.workspaceId, task.taskId).catch(() => null);
		let cap = global?.autoReviewMaxIterations ?? AUTO_REVIEW_DEFAULT_MAX_ITERATIONS;
		if (global && found) {
			const agentId =
				found.card.agentId ??
				(this.deps.getSelectedAgentId
					? await this.deps.getSelectedAgentId(task.workspaceId).catch(() => null)
					: null);
			cap = this.settingsFor(found.card, global, agentId).maxIterations;
		}
		const budget = await this.readBudget(canonicalPrKey);
		if (!budget.activated) {
			return { allowed: true }; // legacy comment-only episode: unchanged
		}
		if (budget.launchesUsed >= cap) {
			await this.notifyIterationLimitOnce(canonicalPrKey, task, cap);
			return { allowed: false };
		}
		const consumed = await this.consumeAutoReviewIteration(canonicalPrKey, { cap, activate: false });
		return { allowed: consumed.allowed && !consumed.capped };
	}

	/** Coordinator observation hook (registered as the autoReview consumer). */
	async handleObservation(observation: PrConsumerObservation): Promise<void> {
		const prKey = observation.record.canonicalPrKey;
		const task = observation.task;
		const global = await this.deps.loadGlobalSettings().catch(() => null);
		if (!global || global.autoReviewRolloutMode === "off") {
			return; // rollout off performs no auto-review work
		}
		const rollout = global.autoReviewRolloutMode;
		// A subscription without auto-review demand (disabled, unlinked,
		// ambiguous selection, inactive column) stops future work: cancel its
		// queued, never-launched runs.
		if (!observation.consumers.autoReview) {
			await this.cancelTaskQueuedRuns(prKey, task, "auto_review_demand_removed");
			return;
		}
		const loaded = await this.deps.store.loadRecord(prKey);
		if (!loaded.ok) {
			return;
		}
		const record = loaded.record;
		const metadata = observation.snapshot.metadata;
		if (!metadata) {
			return;
		}
		const found = await this.deps.getTaskCard(task.workspaceId, task.taskId).catch(() => null);
		if (!found || !PR_OWNER_ACTIVE_COLUMNS.has(found.columnId)) {
			return;
		}
		if (resolveCardAutomationPrKey(found.card).key !== prKey || found.card.autoPrReviewEnabled === false) {
			await this.cancelTaskQueuedRuns(prKey, task, "auto_review_disabled_or_unlinked");
			return;
		}
		// V1 eligibility: github.com, open, non-draft, same-repository
		// non-fork head. Ineligible PRs produce no review work.
		if (!isTrackingSupportedPr(prKey) || metadata.state !== "open" || metadata.headSha === null) {
			await this.cancelPrQueuedRuns(prKey, "pr_ineligible");
			return;
		}
		if (
			metadata.headRepository === null ||
			metadata.headRepository.trim().toLowerCase() !== record.repository.trim().toLowerCase()
		) {
			await this.cancelPrQueuedRuns(prKey, "fork_or_unverifiable_head");
			return;
		}
		// Independent stable review claimant across all same-PR cards.
		const boards = await this.deps.listBoards().catch(() => null);
		if (!boards) {
			return;
		}
		const candidates: AutoReviewClaimantCandidate[] = [];
		for (const snapshot of boards) {
			for (const column of snapshot.board.columns) {
				if (!PR_OWNER_ACTIVE_COLUMNS.has(column.id)) {
					continue;
				}
				for (const card of column.cards) {
					if (card.autoPrReviewEnabled === false || resolveCardAutomationPrKey(card).key !== prKey) {
						continue;
					}
					const agentId =
						card.agentId ??
						(this.deps.getSelectedAgentId
							? await this.deps.getSelectedAgentId(snapshot.workspaceId).catch(() => null)
							: null);
					candidates.push({
						workspaceId: snapshot.workspaceId,
						taskId: card.id,
						settings: this.settingsFor(card, global, agentId),
					});
				}
			}
		}
		const claimant = selectAutoReviewClaimant(candidates);
		if (!claimant || claimant.workspaceId !== task.workspaceId || claimant.taskId !== task.taskId) {
			return; // only the single deterministic claimant schedules work
		}
		const settings = claimant.settings;
		const claimantTask = { workspaceId: claimant.workspaceId, taskId: claimant.taskId };
		if (!settings.enabled) {
			return;
		}
		if (!settings.harnessAvailable || settings.harnessId === null) {
			// Visible blocker; never silently fall back to Vibe or another harness.
			const identity: RunIdentity = {
				headSha: metadata.headSha,
				baseSha: metadata.baseSha ?? null,
				mergeBaseSha: null,
				harnessId: settings.harnessId,
				harnessRevision: settings.harnessRevision,
				promptRevision: settings.promptRevision,
				canApprove: settings.canApprove,
				accessScopeId: observation.snapshot.accessScopeId,
				ciPolicy: { state: "missing", policyRevision: null, monitoredChecks: [] },
			};
			const fingerprint = computeAutoReviewRunFingerprint({
				repository: record.repository,
				canonicalPrKey: prKey,
				headSha: identity.headSha,
				baseSha: identity.baseSha,
				mergeBaseSha: null,
				harnessId: identity.harnessId,
				harnessRevision: identity.harnessRevision,
				promptRevision: identity.promptRevision,
				canApprove: identity.canApprove,
				accessScopeId: identity.accessScopeId,
				ciPolicyRevision: null,
			});
			await this.upsertRun(prKey, fingerprint, claimantTask, identity, {
				state: "blocked",
				reason: settings.harnessBlocker ?? "harness_unavailable",
			});
			return;
		}
		// Effective CI policy: inherit the repository's required checks WITHOUT
		// needing auto-merge arming. A missing policy is a clear configuration
		// state — never an inferred empty pass (explicit no-CI is not V1).
		const policy = await this.deps.loadPolicy(record.repository).catch(() => null);
		const ciPolicy: AutoReviewCiPolicy = policy
			? { state: "inherit", policyRevision: policy.revision, monitoredChecks: policy.requiredChecks }
			: { state: "missing", policyRevision: null, monitoredChecks: [] };
		if (ciPolicy.state === "missing") {
			const identity: RunIdentity = {
				headSha: metadata.headSha,
				baseSha: metadata.baseSha ?? null,
				mergeBaseSha: null,
				harnessId: settings.harnessId,
				harnessRevision: settings.harnessRevision,
				promptRevision: settings.promptRevision,
				canApprove: settings.canApprove,
				accessScopeId: observation.snapshot.accessScopeId,
				ciPolicy,
			};
			const fingerprint = computeAutoReviewRunFingerprint({
				repository: record.repository,
				canonicalPrKey: prKey,
				headSha: identity.headSha,
				baseSha: identity.baseSha,
				mergeBaseSha: null,
				harnessId: identity.harnessId,
				harnessRevision: identity.harnessRevision,
				promptRevision: identity.promptRevision,
				canApprove: identity.canApprove,
				accessScopeId: identity.accessScopeId,
				ciPolicyRevision: null,
			});
			await this.upsertRun(prKey, fingerprint, claimantTask, identity, {
				state: "blocked",
				reason: "ci_policy_missing: configure an auto-merge policy to define monitored checks for auto-review.",
			});
			return;
		}
		// Exact-head diff/CI evidence collection (read-only in both dry-run
		// and active; coalesced through the coordinator).
		const coordinator = this.deps.getCoordinator();
		if (!coordinator) {
			return;
		}
		const evidenceResult = await coordinator
			.readAutoReviewEvidence(prKey, observation.snapshot.accessScopeId, {
				policyRevision: ciPolicy.policyRevision ?? 0,
				monitoredChecks: ciPolicy.monitoredChecks,
			})
			.catch(() => null);
		if (!evidenceResult) {
			return;
		}
		const evidence = evidenceResult.envelope;
		const fingerprint = computeAutoReviewRunFingerprint({
			repository: record.repository,
			canonicalPrKey: prKey,
			headSha: evidence.headSha,
			baseSha: evidence.baseSha,
			mergeBaseSha: evidence.mergeBaseSha,
			harnessId: settings.harnessId,
			harnessRevision: settings.harnessRevision,
			promptRevision: settings.promptRevision,
			canApprove: settings.canApprove,
			accessScopeId: observation.snapshot.accessScopeId,
			ciPolicyRevision: ciPolicy.policyRevision,
		});
		const identity: RunIdentity = {
			headSha: evidence.headSha,
			baseSha: evidence.baseSha,
			mergeBaseSha: evidence.mergeBaseSha,
			harnessId: settings.harnessId,
			harnessRevision: settings.harnessRevision,
			promptRevision: settings.promptRevision,
			canApprove: settings.canApprove,
			accessScopeId: observation.snapshot.accessScopeId,
			ciPolicy,
		};
		// A head/base/policy change invalidates old work and prevents stale
		// submission.
		await this.invalidateStaleRuns(prKey, {
			headSha: evidence.headSha,
			baseSha: evidence.baseSha,
			ciPolicyRevision: ciPolicy.policyRevision,
		});
		const existing = record.autoReview?.runs.find((run) => run.fingerprint === fingerprint) ?? null;
		if (rollout === "dry-run") {
			// Observation only: reconcile existing receipts; never queue,
			// launch, publish, or account budget.
			if (existing && !evidence.complete) {
				await this.upsertRun(prKey, fingerprint, claimantTask, identity, {
					state: "blocked",
					reason: evidence.reasons.join(",") || "evidence_incomplete",
				});
			}
			return;
		}
		// active: scheduling.
		if (existing?.state === "needs_attention") {
			return; // ambiguous outcome (e.g. crash after a possible write): operator attention, never a blind duplicate
		}
		if (existing?.state === "submitted") {
			return; // never rerun a completed review simply on polling
		}
		if (existing?.state === "running") {
			return; // coalesce one in-flight review per PR/head
		}
		if (!evidence.complete) {
			await this.upsertRun(prKey, fingerprint, claimantTask, identity, {
				state: "blocked",
				reason: evidence.reasons.join(",") || "evidence_incomplete",
			});
			return;
		}
		if (!evidence.ci || !evidence.ci.terminal) {
			// Pending/missing/stale/unreadable CI evidence blocks; failed CI
			// (terminal) does not block an advisory review.
			const pending = evidence.ci?.checks.filter(
				(check) => check.state === "pending" || check.state === "missing" || check.state === "stale",
			);
			await this.upsertRun(prKey, fingerprint, claimantTask, identity, {
				state: "blocked",
				reason:
					pending && pending.length > 0
						? `ci_not_terminal:${pending.map((check) => `${check.name}:${check.state}`).join(",")}`
						: "ci_unreadable",
			});
			return;
		}
		// Distinguish queued work from a started attempt: persist the queued
		// receipt first when none exists.
		if (!existing) {
			await this.upsertRun(prKey, fingerprint, claimantTask, identity, { state: "queued", reason: null });
		}
		// Shared activated-episode budget gate before any launch.
		const cap = settings.maxIterations;
		const budget = await this.readBudget(prKey);
		if (budget.activated && budget.launchesUsed >= cap) {
			await this.notifyIterationLimitOnce(prKey, claimantTask, cap);
			await this.upsertRun(prKey, fingerprint, claimantTask, identity, {
				state: "iteration_limit_reached",
				reason: "iteration_limit_reached",
			});
			return;
		}
		// Reserve the slot and persist launch intent ATOMICALLY immediately
		// before the actual review dispatch (same registry transaction).
		const reservation = await reservePrOperation(this.deps.store, prKey, "auto_review", claimantTask, {
			requireOwner: false, // the review claimant is independent of the repair owner
			transform: (current) =>
				patchAutoReviewRuns(current, {
					fingerprint,
					workspaceId: claimantTask.workspaceId,
					taskId: claimantTask.taskId,
					identity,
					patch: { state: "running", reason: null, attempt: (existing?.attempt ?? 0) + 1 },
					now: this.now(),
				}) ?? current,
		});
		if (reservation.status !== "reserved") {
			return; // queued work remains; a later observation retries
		}
		const ciSummary = (evidence.ci?.checks ?? []).map((check) => `${check.name}:${check.state}`).join(", ");
		const launch = await this.deps.launcher
			.launch({
				canonicalPrKey: prKey,
				workspaceId: claimantTask.workspaceId,
				taskId: claimantTask.taskId,
				headSha: evidence.headSha ?? "",
				baseSha: evidence.baseSha,
				mergeBaseSha: evidence.mergeBaseSha,
				harnessId: settings.harnessId ?? "",
				promptTemplate: settings.promptTemplate,
				ciSummary,
				accessScopeId: observation.snapshot.accessScopeId,
				files: evidence.files,
				receiptFingerprint: fingerprint,
			})
			.catch((error: unknown): { launched: boolean; error?: string; verdict?: unknown } => ({
				launched: false,
				error: String(error),
				verdict: undefined,
			}));
		if (!launch.launched) {
			// No actual launch: visible blocker, no budget consumption, and the
			// episode stays unactivated (legacy comment repair unchanged).
			await this.upsertRun(prKey, fingerprint, claimantTask, identity, {
				state: "blocked",
				reason: launch.error ?? "launcher_unavailable",
			});
			await releasePrOperation(this.deps.store, prKey, "auto_review", claimantTask).catch(() => undefined);
			return;
		}
		// An actual launch occurred: activate/consume the shared budget. The
		// durable launch intent (running receipt) is persisted BEFORE the
		// slot is released.
		await this.consumeAutoReviewIteration(prKey, { cap, activate: true });
		await this.upsertRun(prKey, fingerprint, claimantTask, identity, {
			state: "running",
			reason: null,
			launchedAt: this.now(),
		});

		// AUTOREV-05: If the launcher produced a verdict AND a publisher is
		// configured, validate and publish it. Otherwise preserve the original
		// behavior: the run stays "running" and the reservation is released.
		if (launch.verdict && this.deps.publisher) {
			try {
				const publishResult = await this.deps.publisher.publish(launch.verdict, {
					canonicalPrKey: prKey,
					headSha: evidence.headSha ?? "",
					baseSha: evidence.baseSha,
					currentHeadSha: evidence.headSha ?? "",
					prAuthorLogin: "", // Resolved by the publisher via gh api
					canApprove: settings.canApprove,
					rolloutMode: global.autoReviewRolloutMode,
					manifestFiles: evidence.files,
					diffText: "", // The publisher fetches this via the adapter
					fingerprint,
				});
				if (publishResult.ok) {
					await this.upsertRun(prKey, fingerprint, claimantTask, identity, {
						state: "submitted",
						reason: publishResult.event === "APPROVE" ? "approved" : "commented",
					});
				} else {
					await this.upsertRun(prKey, fingerprint, claimantTask, identity, {
						state: "needs_attention",
						reason: publishResult.blocker ?? "publication_failed",
					});
				}
			} catch (error) {
				await this.upsertRun(prKey, fingerprint, claimantTask, identity, {
					state: "needs_attention",
					reason: `publication_error: ${error instanceof Error ? error.message : String(error)}`,
				});
			}
		}
		await releasePrOperation(this.deps.store, prKey, "auto_review", claimantTask).catch(() => undefined);
	}

	/**
	 * Startup/timeout reconciliation: a crash after a possible write must
	 * never cause a blind duplicate review. `running` receipts (launch intent
	 * persisted, outcome unknown) become `needs_attention`; the auto_review
	 * reservation is released only in the same atomic write that persists
	 * that durable outcome. Queued receipts are left for backfill.
	 */
	async reconcileOnStartup(): Promise<void> {
		const { records } = await this.deps.store.listRecords();
		for (const record of records) {
			await this.updateRecordWithRetry(record.canonicalPrKey, (current) => {
				const currentAuto = current.autoReview;
				if (!currentAuto) {
					return null;
				}
				const hasRunning = currentAuto.runs.some((run) => run.state === "running");
				const reservationHeld =
					current.reservation.state === "reserved" && current.reservation.reservedOperation === "auto_review";
				if (!hasRunning && !reservationHeld) {
					return null;
				}
				return {
					...current,
					autoReview: {
						...currentAuto,
						runs: currentAuto.runs.map((run) =>
							run.state === "running"
								? {
										...run,
										state: "needs_attention" as const,
										reason: "launch_interrupted_unknown_outcome",
										updatedAt: this.now(),
									}
								: run,
						),
					},
					reservation: reservationHeld
						? {
								...current.reservation,
								state: "none" as const,
								reservedBy: null,
								reservedOperation: null,
								transferHandoff: null,
							}
						: current.reservation,
				};
			});
		}
	}

	/** Backfill of eligible existing heads when the rollout becomes active. */
	async backfillEligibleHeads(): Promise<void> {
		const coordinator = this.deps.getCoordinator();
		if (!coordinator) {
			return;
		}
		const subscriptions = coordinator.listSubscriptions().filter((sub) => sub.consumers.autoReview);
		for (const sub of subscriptions) {
			await coordinator.refresh(sub.canonicalPrKey, sub.accessScopeId).catch(() => undefined);
		}
	}

	/** Cancellation of queued work when leaving active (in-flight publication drain is AUTOREV-05). */
	async cancelQueuedWork(): Promise<void> {
		const { records } = await this.deps.store.listRecords();
		for (const record of records) {
			const autoReview = record.autoReview;
			if (!autoReview || !autoReview.runs.some((run) => run.state === "queued")) {
				continue;
			}
			await this.updateRecordWithRetry(record.canonicalPrKey, (current) => {
				const currentAuto = current.autoReview;
				if (!currentAuto || !currentAuto.runs.some((run) => run.state === "queued")) {
					return null;
				}
				return {
					...current,
					autoReview: {
						...currentAuto,
						runs: currentAuto.runs.map((run) =>
							run.state === "queued"
								? { ...run, state: "stale" as const, reason: "rollout_deactivated", updatedAt: this.now() }
								: run,
						),
					},
				};
			});
		}
	}

	/** Rollout transition hook (wired from the server-side operator mutation). */
	async onRolloutModeChanged(
		previous: RuntimeAutoReviewRolloutMode,
		next: RuntimeAutoReviewRolloutMode,
	): Promise<void> {
		if (next === "active" && previous !== "active") {
			await this.backfillEligibleHeads();
		}
		if (previous === "active" && next !== "active") {
			await this.cancelQueuedWork();
		}
	}

	/**
	 * Explicit operator resume/reset of an activated episode: zeroes prior
	 * usage, clears the one-shot notification marker, and requeues runs that
	 * stopped at the cap. Ordinary edits, polling, and restarts never reset.
	 */
	async resetEpisode(canonicalPrKey: string): Promise<{ ok: boolean; reason?: string }> {
		const loaded = await this.deps.store.loadRecord(canonicalPrKey);
		if (!loaded.ok) {
			return { ok: false, reason: "not_found" };
		}
		const updated = await this.updateRecordWithRetry(canonicalPrKey, (current) => {
			const autoReview = current.autoReview;
			if (!autoReview || !autoReview.episode) {
				return null;
			}
			return {
				...current,
				autoReview: {
					...autoReview,
					episode: { ...autoReview.episode, launchesUsed: 0, capNotifiedAt: null },
					runs: autoReview.runs.map((run) =>
						run.state === "iteration_limit_reached"
							? { ...run, state: "queued" as const, reason: null, updatedAt: this.now() }
							: run,
					),
				},
			};
		});
		if (!updated) {
			return { ok: false, reason: "reset_failed" };
		}
		const coordinator = this.deps.getCoordinator();
		const subscriptions =
			coordinator
				?.listSubscriptions()
				.filter((sub) => sub.canonicalPrKey === canonicalPrKey && sub.consumers.autoReview) ?? [];
		for (const sub of subscriptions) {
			await coordinator?.refresh(sub.canonicalPrKey, sub.accessScopeId).catch(() => undefined);
		}
		return { ok: true };
	}
}
