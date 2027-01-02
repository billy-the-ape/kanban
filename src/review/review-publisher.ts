// AUTOREV-05: Kanban-only GitHub review publication.
//
// Validates a normalized reviewer verdict, renders the review body with
// Markdown and collapsible inspected-files sections, and submits exactly one
// policy-driven GitHub review through Kanban's non-interactive gh integration.
// The reviewer credential is bound to each invocation; live PR metadata is
// re-read before writing, and remote reconciliation prevents duplicate writes.
//
// This PR does NOT merge or complete tasks. It does NOT submit
// REQUEST_CHANGES. It NEVER blindly submits twice.
import type { RuntimeAutoReviewRolloutMode } from "../core/api-contract";
import type { AccessScope, GitHubGhAdapter, ReviewWriteOutcome } from "../pr-tracking/github-gh-adapter";
import { type ParsedCanonicalPrKey, parseCanonicalPrKey } from "../pr-tracking/pr-identity";
import { computeCandidateDigest, generatePublicationMarker, renderReviewBody } from "./review-renderer";
import {
	checkReviewerPermission,
	type ReviewerCredential,
	resolveReviewerCredential,
	verifyReviewerIdentity,
} from "./reviewer-credentials";
import { type AutoReviewVerdict, normalizeAutoReviewVerdict } from "./verdict-schema";
import { isEligibleForApproval, type ServerManifestFile, validateAutoReviewVerdict } from "./verdict-validation";

/** Publication journal entry (persisted BEFORE the GitHub write). */
export interface PublicationJournalEntry {
	canonicalPrKey: string;
	fingerprint: string;
	/** Stable unique publication ID/marker (Kanban-generated). */
	publicationMarker: string;
	/** SHA-256 candidate digest of the validated verdict. */
	candidateDigest: string;
	repository: string;
	prNumber: number;
	headSha: string;
	baseSha: string | null;
	actorLogin: string;
	accessScopeId: string;
	event: "COMMENT" | "APPROVE";
	journaledAt: number;
	published: boolean;
	reviewId: number | null;
	readBackState: string | null;
	error: string | null;
}

/** Result of attempting publication. */
export interface PublicationResult {
	ok: boolean;
	journal: PublicationJournalEntry;
	blocker: string | null;
	event: "COMMENT" | "APPROVE" | null;
}

/** Input supplied by the orchestrator after the worker returns a verdict. */
export interface AutoReviewPublicationInput {
	canonicalPrKey: string;
	headSha: string;
	baseSha: string | null;
	canApprove: boolean;
	rolloutMode: RuntimeAutoReviewRolloutMode;
	manifestFiles: readonly ServerManifestFile[];
	/** Exact-head diff returned by the worker launcher. */
	diffText: string;
	fingerprint: string;
}

/** Production publisher port, implemented by GitHubAutoReviewPublisher. */
export interface AutoReviewPublisherPort {
	publish(verdict: unknown, input: AutoReviewPublicationInput): Promise<PublicationResult>;
}

/** Dependencies for direct publication and tests. */
export interface ReviewPublisherDeps {
	adapter: GitHubGhAdapter;
	parsedPr: ParsedCanonicalPrKey;
	prAuthorLogin: string;
	currentHeadSha: string;
	canApprove: boolean;
	rolloutMode: RuntimeAutoReviewRolloutMode;
	manifestFiles: readonly ServerManifestFile[];
	diffText: string;
	fingerprint: string;
	headSha: string;
	baseSha: string | null;
	credential?: ReviewerCredential;
	env?: NodeJS.ProcessEnv;
	/** Durable journal callback; production wiring supplies the record store. */
	writeJournal?: (journal: PublicationJournalEntry) => Promise<void>;
	now?: () => number;
}

function canonicalKey(parsed: ParsedCanonicalPrKey): string {
	return `${parsed.provider}|${parsed.host}|${parsed.repository}|${parsed.number}`;
}

function blockedPublication(deps: ReviewPublisherDeps, blocker: string, actorLogin = ""): PublicationResult {
	return {
		ok: false,
		blocker,
		event: null,
		journal: {
			canonicalPrKey: canonicalKey(deps.parsedPr),
			fingerprint: deps.fingerprint,
			publicationMarker: "",
			candidateDigest: "",
			repository: deps.parsedPr.repository,
			prNumber: deps.parsedPr.number,
			headSha: deps.headSha,
			baseSha: deps.baseSha,
			actorLogin,
			accessScopeId: "",
			event: "COMMENT",
			journaledAt: (deps.now ?? Date.now)(),
			published: false,
			reviewId: null,
			readBackState: null,
			error: blocker,
		},
	};
}

function blockedInputPublication(input: AutoReviewPublicationInput, blocker: string): PublicationResult {
	return {
		ok: false,
		blocker,
		event: null,
		journal: {
			canonicalPrKey: input.canonicalPrKey,
			fingerprint: input.fingerprint,
			publicationMarker: "",
			candidateDigest: "",
			repository: "",
			prNumber: 0,
			headSha: input.headSha,
			baseSha: input.baseSha,
			actorLogin: "",
			accessScopeId: "",
			event: "COMMENT",
			journaledAt: Date.now(),
			published: false,
			reviewId: null,
			readBackState: null,
			error: blocker,
		},
	};
}

async function persistJournal(deps: ReviewPublisherDeps, journal: PublicationJournalEntry): Promise<string | null> {
	if (!deps.writeJournal) {
		return null;
	}
	try {
		await deps.writeJournal(journal);
		return null;
	} catch (error) {
		return `journal_write_failed: ${error instanceof Error ? error.message : String(error)}`;
	}
}

/**
 * Publish a validated auto-review verdict to GitHub.
 *
 * The caller must provide live author/head evidence and the exact-head diff.
 * The production publisher class resolves those values through the adapter;
 * empty placeholders are rejected rather than weakening approval guards.
 */
export async function publishAutoReview(
	verdict: AutoReviewVerdict,
	deps: ReviewPublisherDeps,
): Promise<PublicationResult> {
	if (!deps.prAuthorLogin) {
		return blockedPublication(deps, "pr_author_unknown");
	}
	if (!deps.currentHeadSha) {
		return blockedPublication(deps, "live_head_unknown");
	}
	if (deps.currentHeadSha !== deps.headSha) {
		return blockedPublication(deps, "head_changed");
	}
	if (!deps.diffText) {
		return blockedPublication(deps, "exact_head_diff_unavailable");
	}

	const validation = validateAutoReviewVerdict(verdict, deps.manifestFiles, deps.diffText, deps.headSha);
	if (!validation.valid) {
		return blockedPublication(deps, `validation_failed: ${validation.errors.join("; ")}`);
	}
	if (deps.rolloutMode !== "active") {
		return blockedPublication(deps, `rollout mode is '${deps.rolloutMode}', publication requires 'active'`);
	}

	let credential = deps.credential;
	if (!credential) {
		const credResult = resolveReviewerCredential({ canApprove: deps.canApprove, env: deps.env });
		if (!credResult.ok) {
			return blockedPublication(deps, credResult.error);
		}
		credential = credResult.credential;
	}
	if (!credential.login) {
		const identity = await verifyReviewerIdentity(credential.token, deps.adapter);
		if (!identity.ok) {
			return blockedPublication(deps, `identity_verification_failed: ${identity.error}`);
		}
		credential = { ...credential, login: identity.login };
	}
	if (!credential.login) {
		return blockedPublication(deps, "reviewer_identity_unknown");
	}

	let event: "COMMENT" | "APPROVE" = "COMMENT";
	let approvalBlocker: string | null = null;
	if (deps.canApprove) {
		const approvalCheck = isEligibleForApproval(validation, {
			canApprove: true,
			reviewerLogin: credential.login,
			prAuthorLogin: deps.prAuthorLogin,
			headSha: deps.headSha,
			currentHeadSha: deps.currentHeadSha,
		});
		if (approvalCheck.eligible) {
			event = "APPROVE";
		} else if (
			approvalCheck.reason === "self_approval_forbidden" ||
			approvalCheck.reason === "reviewer_identity_unknown"
		) {
			return blockedPublication(
				deps,
				`needs_attention: ${approvalCheck.reason}. Approval requires a distinct non-author identity.`,
				credential.login,
			);
		} else {
			// A comment may explain the blocker; it must not conceal it.
			approvalBlocker = approvalCheck.reason;
		}
	}

	const permission = checkReviewerPermission({
		reviewerLogin: credential.login,
		prAuthorLogin: deps.prAuthorLogin,
		canApprove: deps.canApprove,
	});
	if (!permission.allowed) {
		return blockedPublication(deps, `permission_denied: ${permission.reason}`, credential.login);
	}

	const publicationMarker = generatePublicationMarker({
		canonicalPrKey: canonicalKey(deps.parsedPr),
		headSha: deps.headSha,
		fingerprint: deps.fingerprint,
	});
	const candidateDigest = computeCandidateDigest(verdict);
	let body = renderReviewBody(verdict, {
		headSha: deps.headSha,
		repository: deps.parsedPr.repository,
		prNumber: deps.parsedPr.number,
		publicationMarker,
		candidateDigest,
	});
	if (approvalBlocker) {
		body += `\n\n> **Auto-review blocker:** ${approvalBlocker}\n`;
	}

	const journal: PublicationJournalEntry = {
		canonicalPrKey: canonicalKey(deps.parsedPr),
		fingerprint: deps.fingerprint,
		publicationMarker,
		candidateDigest,
		repository: deps.parsedPr.repository,
		prNumber: deps.parsedPr.number,
		headSha: deps.headSha,
		baseSha: deps.baseSha,
		actorLogin: credential.login,
		accessScopeId: credential.accessScopeId,
		event,
		journaledAt: (deps.now ?? Date.now)(),
		published: false,
		reviewId: null,
		readBackState: null,
		error: null,
	};

	// Persist intent before any remote reconciliation or write. A crash then
	// leaves a marker that a later invocation can reconcile before retrying.
	const initialJournalError = await persistJournal(deps, journal);
	if (initialJournalError) {
		journal.error = initialJournalError;
		return { ok: false, journal, blocker: initialJournalError, event: null };
	}

	const prior = await reconcilePublication(deps.adapter, deps.parsedPr, journal, credential.token);
	if (prior.found) {
		journal.published = true;
		journal.reviewId = prior.reviewId;
		journal.readBackState = prior.state;
		const error = await persistJournal(deps, journal);
		return error ? { ok: false, journal, blocker: error, event: null } : { ok: true, journal, blocker: null, event };
	}
	if (prior.ambiguous) {
		journal.error = "prewrite_reconcile_ambiguous: operator attention required";
		await persistJournal(deps, journal);
		return { ok: false, journal, blocker: journal.error, event: null };
	}

	let writeError: string | null = null;
	const outcome: ReviewWriteOutcome = await deps.adapter.submitReview(deps.parsedPr, {
		event,
		body,
		commitId: deps.headSha,
		token: credential.token,
	});
	if (outcome.kind === "submitted") {
		if (outcome.userLogin && outcome.userLogin !== credential.login) {
			writeError = "actor_mismatch: write response identity differs from verified reviewer";
		}
	} else if (outcome.kind === "rejected") {
		writeError = `rejected: ${outcome.detail} (HTTP ${outcome.status})`;
	} else {
		writeError = `${outcome.failure.category}: ${outcome.failure.message}`;
	}

	// Read back with the same token and expected actor/head/state. A timeout
	// can be reconciled remotely; an ambiguous absence stops for attention.
	const reconciliation = await reconcilePublication(deps.adapter, deps.parsedPr, journal, credential.token);
	if (reconciliation.found) {
		journal.published = true;
		journal.reviewId = reconciliation.reviewId;
		journal.readBackState = reconciliation.state;
		journal.error = null;
		const error = await persistJournal(deps, journal);
		return error ? { ok: false, journal, blocker: error, event: null } : { ok: true, journal, blocker: null, event };
	}
	journal.error =
		writeError ??
		(reconciliation.ambiguous ? "read_back_ambiguous: operator attention required" : "read_back_not_found");
	await persistJournal(deps, journal);
	return { ok: false, journal, blocker: journal.error, event };
}

/**
 * Reconcile a publication after timeout or restart. Pages through remote
 * reviews and matches marker + expected actor/head/state. Absence is only
 * reported when a complete final page proves it; otherwise stop for attention.
 */
export async function reconcilePublication(
	adapter: GitHubGhAdapter,
	parsedPr: ParsedCanonicalPrKey,
	journal: PublicationJournalEntry,
	token?: string,
): Promise<{ found: boolean; reviewId: number | null; state: string | null; ambiguous: boolean }> {
	if (journal.publicationMarker.length === 0 || journal.actorLogin.length === 0) {
		return { found: false, reviewId: null, state: null, ambiguous: true };
	}
	const expectedState = journal.event === "APPROVE" ? "APPROVED" : "COMMENTED";
	const env = token ? { GH_TOKEN: token } : undefined;
	const maxPages = 100;
	for (let page = 1; page <= maxPages; page += 1) {
		const outcome = await adapter.callRest(
			`repos/${parsedPr.repository}/pulls/${parsedPr.number}/reviews?per_page=100&page=${page}`,
			env,
		);
		if (outcome.kind !== "json" || !Array.isArray(outcome.data)) {
			return { found: false, reviewId: null, state: null, ambiguous: true };
		}
		for (const item of outcome.data) {
			if (typeof item !== "object" || item === null) {
				continue;
			}
			const review = item as Record<string, unknown>;
			const body = typeof review.body === "string" ? review.body : "";
			const commitId = typeof review.commit_id === "string" ? review.commit_id : null;
			const state = typeof review.state === "string" ? review.state : null;
			const id = typeof review.id === "number" ? review.id : null;
			const user =
				typeof review.user === "object" && review.user !== null ? (review.user as Record<string, unknown>) : null;
			const login = user && typeof user.login === "string" ? user.login : null;
			if (
				body.includes(journal.publicationMarker) &&
				commitId === journal.headSha &&
				state === expectedState &&
				login === journal.actorLogin
			) {
				return { found: true, reviewId: id, state, ambiguous: false };
			}
		}
		if (outcome.data.length < 100) {
			return { found: false, reviewId: null, state: null, ambiguous: false };
		}
	}
	return { found: false, reviewId: null, state: null, ambiguous: true };
}

/** Drain in-flight publication when rollout leaves active. */
export async function drainInFlightPublication(
	adapter: GitHubGhAdapter,
	parsedPr: ParsedCanonicalPrKey,
	journals: readonly PublicationJournalEntry[],
	token?: string,
): Promise<{ drained: number; ambiguous: number }> {
	let drained = 0;
	let ambiguous = 0;
	for (const journal of journals) {
		if (!journal.published && journal.error === null) {
			const result = await reconcilePublication(adapter, parsedPr, journal, token);
			if (result.found) {
				drained += 1;
			} else if (result.ambiguous) {
				ambiguous += 1;
			}
		}
	}
	return { drained, ambiguous };
}

/**
 * Production publisher. Resolves the reviewer identity and live PR metadata
 * through the same per-invocation credential before calling the strict writer.
 */
export class GitHubAutoReviewPublisher implements AutoReviewPublisherPort {
	constructor(
		private readonly adapter: GitHubGhAdapter,
		private readonly writeJournal: (journal: PublicationJournalEntry) => Promise<void>,
		private readonly env?: NodeJS.ProcessEnv,
	) {}

	async publish(verdict: unknown, input: AutoReviewPublicationInput): Promise<PublicationResult> {
		const normalized = normalizeAutoReviewVerdict(verdict);
		if (!normalized) {
			return blockedInputPublication(input, "verdict_normalization_failed");
		}
		const parsed = parseCanonicalPrKey(input.canonicalPrKey);
		if (!parsed) {
			return blockedInputPublication(input, "malformed_pr_key");
		}
		const credResult = resolveReviewerCredential({ canApprove: input.canApprove, env: this.env });
		if (!credResult.ok) {
			return blockedInputPublication(input, credResult.error);
		}
		let credential = credResult.credential;
		const identity = await verifyReviewerIdentity(credential.token, this.adapter);
		if (!identity.ok) {
			return blockedInputPublication(input, `identity_verification_failed: ${identity.error}`);
		}
		credential = { ...credential, login: identity.login };
		const scope: AccessScope = {
			accessScopeId: credential.accessScopeId,
			login: credential.login,
			tokenSource: credential.source,
		};
		const metadataResult = await this.adapter.readPrMetadata(parsed, scope, {
			fresh: true,
			recordDigest: false,
			token: credential.token,
		});
		if (metadataResult.kind !== "ok") {
			return blockedInputPublication(input, `live_pr_metadata_unavailable: ${metadataResult.kind}`);
		}
		const metadata = metadataResult.metadata;
		if (!metadata.authorLogin) {
			return blockedInputPublication(input, "pr_author_unknown");
		}
		if (metadata.headSha !== input.headSha) {
			return blockedInputPublication(input, "head_changed");
		}
		if (metadata.baseSha !== input.baseSha) {
			return blockedInputPublication(input, "base_changed");
		}
		if (!input.diffText) {
			return blockedInputPublication(input, "exact_head_diff_unavailable");
		}
		return publishAutoReview(normalized, {
			adapter: this.adapter,
			parsedPr: parsed,
			prAuthorLogin: metadata.authorLogin,
			currentHeadSha: metadata.headSha,
			canApprove: input.canApprove,
			rolloutMode: input.rolloutMode,
			manifestFiles: input.manifestFiles,
			diffText: input.diffText,
			fingerprint: input.fingerprint,
			headSha: input.headSha,
			baseSha: metadata.baseSha,
			credential,
			writeJournal: this.writeJournal,
		});
	}
}
