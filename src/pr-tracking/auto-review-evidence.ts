// AUTOREV-03: bounded, read-only exact-head review evidence collection.
//
// Produces a coherent evidence snapshot for ONE canonical PR, one access
// scope, and one exact head SHA:
//   - Pinned snapshot: fresh authoritative metadata pins the head SHA, base
//     SHA, and (via the compare endpoint) the merge-base SHA BEFORE any
//     diff/file evidence is read.
//   - Complete paginated changed-file manifest (readRawRestList fails closed
//     on partial pages and paging caps) is fetched before diff interpretation.
//   - Monitored CI evidence: effective latest check-run/commit-status
//     attempts for the exact head, distinguishing terminal success/failure/
//     skipped from pending/missing/stale attempts. An empty check list is
//     never proof of success: monitored checks come from an explicit policy.
//   - Consistency: authoritative metadata is re-read after the sources; any
//     head/base identity change discards the evidence (never a silent green).
//   - Deleted/renamed files are flagged for base-side content at the pinned
//     base SHA; omitted/truncated patches and binary files are flagged, never
//     silently approved.
//
// This module NEVER writes to GitHub, launches workers, or starts timers.
// The coordinator exposes it as a consumer-requested read that coalesces
// concurrent requests per (PR, scope, options). Normalization is pure and
// injectable (tests script the adapter's gh runner).
import type { AutoMergeCheckEvidence, GitHubPrMetadataSnapshot } from "../core/api-contract";
import { selectEffectiveCheckRuns, selectEffectiveCommitStatuses } from "./auto-merge-evidence";
import type { AccessScope, GhAdapterFailure, GitHubGhAdapter, MetadataReadResult } from "./github-gh-adapter";
import type { ParsedCanonicalPrKey } from "./pr-identity";

export const AUTO_REVIEW_EVIDENCE_SCHEMA_VERSION = 1;
/**
 * GitHub's changed-files endpoint caps the manifest at 3000 entries; hitting
 * that cap is reported as truncated, never as a complete manifest.
 */
export const AUTO_REVIEW_MAX_MANIFEST_FILES = 3000;

type RawObject = Record<string, unknown>;

function asString(value: unknown): string | null {
	return typeof value === "string" && value.length > 0 ? value : null;
}

function asNumber(value: unknown): number | null {
	return typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : null;
}

function asObject(value: unknown): RawObject | null {
	return typeof value === "object" && value !== null ? (value as RawObject) : null;
}

export type AutoReviewFileStatus = "added" | "modified" | "removed" | "renamed" | "copied" | "unchanged" | "unknown";

function normalizeFileStatus(value: string | null): AutoReviewFileStatus {
	switch (value) {
		case "added":
		case "modified":
		case "removed":
		case "renamed":
		case "copied":
		case "unchanged":
			return value;
		default:
			return "unknown";
	}
}

/** One changed-file manifest entry at the pinned head SHA. */
export interface AutoReviewFileEvidence {
	filename: string;
	previousFilename: string | null;
	status: AutoReviewFileStatus;
	additions: number;
	deletions: number;
	/**
	 * Patch text presence. GitHub omits `patch` for binary files and for
	 * oversized/truncated patches; an omitted patch is never treated as an
	 * empty diff.
	 */
	hasPatch: boolean;
	/** Removed/renamed files require base-side content at the pinned base SHA. */
	baseSideRequired: boolean;
}

/** Normalize the raw changed-files manifest. Pure; exported for tests. */
export function normalizeAutoReviewFileManifest(rawItems: unknown[]): {
	files: AutoReviewFileEvidence[];
	truncated: boolean;
} {
	const files: AutoReviewFileEvidence[] = [];
	for (const item of rawItems) {
		const file = asObject(item);
		const filename = asString(file?.filename);
		if (!filename) {
			continue;
		}
		const status = normalizeFileStatus(asString(file?.status));
		files.push({
			filename,
			previousFilename: asString(file?.previous_filename),
			status,
			additions: asNumber(file?.additions) ?? 0,
			deletions: asNumber(file?.deletions) ?? 0,
			hasPatch: asString(file?.patch) !== null,
			baseSideRequired: status === "removed" || status === "renamed",
		});
	}
	return { files, truncated: files.length >= AUTO_REVIEW_MAX_MANIFEST_FILES };
}

export type AutoReviewMonitoredCheckState = "success" | "failure" | "skipped" | "pending" | "missing" | "stale";

export interface AutoReviewMonitoredCheck {
	name: string;
	state: AutoReviewMonitoredCheckState;
	conclusion: string | null;
}

export interface AutoReviewCiEvaluation {
	checks: AutoReviewMonitoredCheck[];
	/** False while any monitored check is pending/missing/stale. */
	terminal: boolean;
	/** Failed CI does not itself block an advisory review. */
	anyFailure: boolean;
}

/** Coherent exact-head evidence snapshot (transient; never persisted whole). */
export interface AutoReviewEvidenceEnvelope {
	schemaVersion: typeof AUTO_REVIEW_EVIDENCE_SCHEMA_VERSION;
	accessScopeId: string;
	checkedAt: number;
	/** Effective CI policy revision this evidence was read for. */
	policyRevision: number;
	headSha: string | null;
	baseSha: string | null;
	mergeBaseSha: string | null;
	headRepository: string | null;
	headRef: string | null;
	baseRepository: string | null;
	baseRef: string | null;
	prState: GitHubPrMetadataSnapshot["state"] | "unknown";
	draft: boolean;
	files: AutoReviewFileEvidence[];
	/** False when the manifest read was partial/truncated/unreadable. */
	filesComplete: boolean;
	/** Null when CI sources could not be read (unreadable evidence). */
	ci: AutoReviewCiEvaluation | null;
	complete: boolean;
	reasons: string[];
}

export interface AutoReviewEvidenceResult {
	envelope: AutoReviewEvidenceEnvelope;
	failures: GhAdapterFailure[];
}

export interface AutoReviewEvidenceOptions {
	/** Effective CI policy revision (auto-merge policy revision when inherited). */
	policyRevision: number;
	/** Exact GitHub check names the rollout monitors; an empty list is never a pass. */
	monitoredChecks: string[];
	/** Caller-expected head SHA; a mismatch discards the evidence immediately. */
	declaredHeadSha?: string | null;
	now?: () => number;
}

function baseEnvelope(
	accessScopeId: string,
	checkedAt: number,
	policyRevision: number,
	headSha: string | null,
): AutoReviewEvidenceEnvelope {
	return {
		schemaVersion: AUTO_REVIEW_EVIDENCE_SCHEMA_VERSION,
		accessScopeId,
		checkedAt,
		policyRevision,
		headSha,
		baseSha: null,
		mergeBaseSha: null,
		headRepository: null,
		headRef: null,
		baseRepository: null,
		baseRef: null,
		prState: "unknown",
		draft: false,
		files: [],
		filesComplete: false,
		ci: null,
		complete: false,
		reasons: [],
	};
}

function addReason(reasons: string[], reason: string): void {
	if (!reasons.includes(reason)) {
		reasons.push(reason);
	}
}

/**
 * Classify one effective check attempt. A non-terminal status or an unknown
 * terminal conclusion fails closed as `pending` (blocks), never as success.
 */
function classifyCheckAttempt(check: AutoMergeCheckEvidence): AutoReviewMonitoredCheckState {
	if (check.status !== "completed") {
		return "pending";
	}
	switch (check.conclusion) {
		case "success":
			return "success";
		case "failure":
		case "error":
		case "timed_out":
		case "cancelled":
			return "failure";
		case "skipped":
		case "neutral":
			return "skipped";
		default:
			return "pending";
	}
}

/**
 * Evaluate the explicitly monitored checks against the exact-head evidence.
 * Runs whose `head_sha` differs from the pinned head are STALE attempts, not
 * evidence for this head; a check with only stale attempts is `stale`, and a
 * check with no attempt at all is `missing`. Both block.
 */
export function evaluateAutoReviewMonitoredChecks(
	monitoredChecks: string[],
	rawCheckRuns: unknown[],
	rawStatuses: unknown[],
	headSha: string,
): AutoReviewCiEvaluation {
	const effectiveRuns = selectEffectiveCheckRuns(rawCheckRuns, headSha);
	const effectiveStatuses = selectEffectiveCommitStatuses(rawStatuses, headSha);
	const staleNames = new Set<string>();
	for (const item of rawCheckRuns) {
		const run = asObject(item);
		const name = asString(run?.name);
		if (name && asString(run?.head_sha) !== headSha) {
			staleNames.add(name);
		}
	}
	const checks: AutoReviewMonitoredCheck[] = monitoredChecks.map((name) => {
		const effective =
			effectiveRuns.find((check) => check.name === name) ?? effectiveStatuses.find((check) => check.name === name);
		if (effective) {
			return { name, state: classifyCheckAttempt(effective), conclusion: effective.conclusion };
		}
		return { name, state: staleNames.has(name) ? "stale" : "missing", conclusion: null };
	});
	const terminalStates: ReadonlySet<AutoReviewMonitoredCheckState> = new Set(["success", "failure", "skipped"]);
	return {
		checks,
		// An empty monitored-check list is NEVER proof of success: with no
		// explicit policy the evaluation fails closed.
		terminal: monitoredChecks.length > 0 && checks.every((check) => terminalStates.has(check.state)),
		anyFailure: checks.some((check) => check.state === "failure"),
	};
}

/**
 * Validate review coverage against the SERVER's changed-file manifest and the
 * evidence actually delivered — never model-supplied `coverageComplete` or
 * claimed file reads. Every manifest file must be covered by delivered
 * head-side content (or base-side content for removed/renamed files), and
 * delivered paths must exist in the manifest.
 */
export function validateAutoReviewEvidenceCoverage(
	envelope: AutoReviewEvidenceEnvelope,
	delivered: ReadonlyArray<{ filename: string; side: "head" | "base" }>,
): { complete: boolean; missing: string[]; unknown: string[] } {
	const manifestNames = new Set(envelope.files.map((file) => file.filename));
	const deliveredHead = new Set(delivered.filter((item) => item.side === "head").map((item) => item.filename));
	const deliveredBase = new Set(delivered.filter((item) => item.side === "base").map((item) => item.filename));
	const missing: string[] = [];
	for (const file of envelope.files) {
		const covered = file.baseSideRequired
			? deliveredBase.has(file.filename) ||
				(file.previousFilename !== null && deliveredBase.has(file.previousFilename))
			: deliveredHead.has(file.filename);
		if (!covered) {
			missing.push(file.filename);
		}
	}
	const unknown = delivered.filter((item) => !manifestNames.has(item.filename)).map((item) => item.filename);
	return {
		complete: envelope.complete && missing.length === 0 && unknown.length === 0,
		missing,
		unknown,
	};
}

/**
 * Collect one coherent exact-head evidence snapshot. Always resolves to an
 * envelope: `complete: true` only when every source read to completion and
 * the head/base identity did not change between the first and final
 * metadata reads. Every failure mode lands in `reasons` (never "green").
 */
export async function collectAutoReviewEvidence(
	adapter: GitHubGhAdapter,
	parsed: ParsedCanonicalPrKey,
	scope: AccessScope,
	options: AutoReviewEvidenceOptions,
): Promise<AutoReviewEvidenceResult> {
	const now = options.now ?? Date.now;
	const repo = parsed.repository;
	const number = parsed.number;
	const failures: GhAdapterFailure[] = [];
	const envelope = baseEnvelope(scope.accessScopeId, now(), options.policyRevision, options.declaredHeadSha ?? null);

	// Pinned snapshot: fresh authoritative metadata pins head/base BEFORE any
	// diff or CI evidence is read. Cache-neutral (recordDigest: false) so the
	// poller's own conditional reads are not disturbed.
	const initial: MetadataReadResult = await adapter.readPrMetadata(parsed, scope, {
		fresh: true,
		recordDigest: false,
	});
	if (initial.kind !== "ok") {
		if (initial.kind === "failed") {
			failures.push(initial.failure);
		}
		addReason(envelope.reasons, initial.kind === "failed" ? initial.failure.category : "metadata_unreadable");
		return { envelope, failures };
	}
	const metadata = initial.metadata;
	const headSha = metadata.headSha;
	envelope.headSha = headSha;
	envelope.baseSha = metadata.baseSha ?? null;
	envelope.headRepository = metadata.headRepository;
	envelope.headRef = metadata.headRef;
	envelope.baseRepository = metadata.baseRepository;
	envelope.baseRef = metadata.baseRef;
	envelope.prState = metadata.state;
	envelope.draft = metadata.state === "draft";
	if (headSha === null) {
		addReason(envelope.reasons, "head_unknown");
		return { envelope, failures };
	}
	if (options.declaredHeadSha && options.declaredHeadSha !== headSha) {
		addReason(envelope.reasons, "declared_head_mismatch");
		return { envelope, failures };
	}
	const baseSha = metadata.baseSha ?? null;
	if (baseSha === null) {
		addReason(envelope.reasons, "base_unknown");
	}

	// Parallel source reads inside the pinned window: monitored CI attempts,
	// the complete paginated changed-file manifest, and the merge-base pin.
	const [checkRuns, statuses, files, mergeBase] = await Promise.all([
		adapter.readRawRestList(`repos/${repo}/commits/${headSha}/check-runs`, "check_runs"),
		adapter.readCommitStatuses(`repos/${repo}/commits/${headSha}/status`),
		adapter.readRawRestList(`repos/${repo}/pulls/${number}/files`),
		baseSha === null ? Promise.resolve(null) : adapter.callRest(`repos/${repo}/compare/${baseSha}...${headSha}`),
	]);

	if (checkRuns.kind === "ok") {
		if (statuses.kind === "ok") {
			envelope.ci = evaluateAutoReviewMonitoredChecks(
				options.monitoredChecks,
				checkRuns.items,
				statuses.statuses,
				headSha,
			);
		} else if (statuses.kind === "failed") {
			failures.push(statuses.failure);
			addReason(envelope.reasons, "commit_statuses_incomplete");
			addReason(envelope.reasons, statuses.failure.category);
		}
	} else if (checkRuns.kind === "failed") {
		failures.push(checkRuns.failure);
		addReason(envelope.reasons, "check_runs_incomplete");
		addReason(envelope.reasons, checkRuns.failure.category);
	}

	if (files.kind === "ok") {
		const manifest = normalizeAutoReviewFileManifest(files.items);
		envelope.files = manifest.files;
		envelope.filesComplete = !manifest.truncated;
		if (manifest.truncated) {
			addReason(envelope.reasons, "manifest_truncated");
		}
	} else if (files.kind === "failed") {
		failures.push(files.failure);
		addReason(envelope.reasons, "files_manifest_incomplete");
		addReason(envelope.reasons, files.failure.category);
	}

	if (mergeBase !== null) {
		if (mergeBase.kind === "json") {
			const compare = asObject(mergeBase.data);
			const mergeBaseCommit = asObject(compare?.merge_base_commit);
			const sha = asString(mergeBaseCommit?.sha);
			if (sha) {
				envelope.mergeBaseSha = sha;
			} else {
				addReason(envelope.reasons, "merge_base_unknown");
			}
		} else if (mergeBase.kind === "failure") {
			failures.push(mergeBase.failure);
			addReason(envelope.reasons, "merge_base_unreadable");
			addReason(envelope.reasons, mergeBase.failure.category);
		} else {
			addReason(envelope.reasons, "merge_base_unreadable");
		}
	}

	// Coherent-snapshot check: re-read the authoritative identity and discard
	// completeness if head/base changed while the sources were collected.
	const final: MetadataReadResult = await adapter.readPrMetadata(parsed, scope, {
		fresh: true,
		recordDigest: false,
	});
	if (final.kind === "ok") {
		const m = final.metadata;
		if (m.headSha === headSha && (m.baseSha ?? null) === baseSha) {
			// The final read is the freshest identity truth for the window.
			envelope.prState = m.state;
			envelope.draft = m.state === "draft";
		} else {
			addReason(envelope.reasons, "head_changed");
		}
	} else {
		if (final.kind === "failed") {
			failures.push(final.failure);
		}
		addReason(envelope.reasons, final.kind === "failed" ? final.failure.category : "metadata_unreadable");
	}

	envelope.complete =
		envelope.reasons.length === 0 && envelope.filesComplete && envelope.ci !== null && envelope.mergeBaseSha !== null;
	return { envelope, failures };
}
