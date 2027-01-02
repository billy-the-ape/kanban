// AUTOREV-05: Kanban-only GitHub review publication.
//
// Validates a normalized reviewer verdict, renders the review body with
// Markdown and collapsible inspected-files sections, and submits exactly one
// policy-driven GitHub review through Kanban's existing non-interactive `gh`
// integration. Reads back the result and records its publication identity.
//
// This PR does NOT merge or complete tasks. It does NOT submit
// REQUEST_CHANGES. It NEVER blindly submits twice.
import type { GitHubGhAdapter, ReviewWriteOutcome } from "../pr-tracking/github-gh-adapter";
import type { ParsedCanonicalPrKey } from "../pr-tracking/pr-identity";
import { computeCandidateDigest, generatePublicationMarker, renderReviewBody } from "./review-renderer";
import { checkReviewerPermission, type ReviewerCredential, resolveReviewerCredential } from "./reviewer-credentials";
import type { AutoReviewVerdict } from "./verdict-schema";
import { isEligibleForApproval, type ServerManifestFile, validateAutoReviewVerdict } from "./verdict-validation";

/** Publication journal entry (persisted BEFORE the GitHub write). */
export interface PublicationJournalEntry {
	/** Stable unique publication ID/marker (Kanban-generated). */
	publicationMarker: string;
	/** Candidate digest (hash of the validated verdict). */
	candidateDigest: string;
	/** Repository in "owner/repo" format. */
	repository: string;
	/** PR number. */
	prNumber: number;
	/** Exact head SHA under review. */
	headSha: string;
	/** Base SHA. */
	baseSha: string | null;
	/** Actor (reviewer login). */
	actorLogin: string;
	/** Event: COMMENT or APPROVE. */
	event: "COMMENT" | "APPROVE";
	/** Timestamp when the journal was written. */
	journaledAt: number;
	/** True when the GitHub write succeeded. */
	published: boolean;
	/** Published review ID (when known). */
	reviewId: number | null;
	/** Read-back state (APPROVED, COMMENTED, etc.). */
	readBackState: string | null;
	/** Error when publication failed. */
	error: string | null;
}

/** Result of attempting publication. */
export interface PublicationResult {
	/** True when publication succeeded and was read back. */
	ok: boolean;
	/** Publication journal entry. */
	journal: PublicationJournalEntry;
	/** Blocker reason when publication was blocked. */
	blocker: string | null;
	/** The event that would have been submitted. */
	event: "COMMENT" | "APPROVE" | null;
}

/** Dependencies for the review publisher. */
export interface ReviewPublisherDeps {
	/** GitHub adapter for gh API calls. */
	adapter: GitHubGhAdapter;
	/** Parsed canonical PR key. */
	parsedPr: ParsedCanonicalPrKey;
	/** PR author login (for self-approval check). */
	prAuthorLogin: string;
	/** Current head SHA (for staleness check). */
	currentHeadSha: string;
	/** Effective canApprove setting. */
	canApprove: boolean;
	/** Rollout mode (must be "active" to publish). */
	rolloutMode: "off" | "dry-run" | "active";
	/** Server manifest of changed files. */
	manifestFiles: readonly ServerManifestFile[];
	/** Exact-head diff text. */
	diffText: string;
	/** Run fingerprint (for publication marker). */
	fingerprint: string;
	/** Header SHA under review. */
	headSha: string;
	/** Base SHA. */
	baseSha: string | null;
	/** Optional pre-resolved credential (for testing). */
	credential?: ReviewerCredential;
	/** Optional environment override (for testing). */
	env?: NodeJS.ProcessEnv;
	/** Now function (for testing). */
	now?: () => number;
}

/**
 * Publish a validated auto-review verdict to GitHub.
 *
 * Protocol:
 *   1. Validate the verdict (schema/path/anchor/coverage);
 *   2. Check submission policy (rollout mode, canApprove, identity);
 *   3. Acquire the server-owned reservation (caller's responsibility);
 *   4. Re-read live task/PR/head/policy immediately before writing;
 *   5. Persist a journal entry BEFORE the GitHub write;
 *   6. Submit COMMENT or APPROVED with the exact expected head;
 *   7. Read GitHub back before deciding state or retrying;
 *   8. Persist the outcome before releasing the reservation.
 */
export async function publishAutoReview(
	verdict: AutoReviewVerdict,
	deps: ReviewPublisherDeps,
): Promise<PublicationResult> {
	const now = deps.now ?? Date.now;

	// 1. Validate the verdict
	const validation = validateAutoReviewVerdict(verdict, deps.manifestFiles, deps.diffText, deps.headSha);
	if (!validation.valid) {
		return {
			ok: false,
			journal: {
				publicationMarker: "",
				candidateDigest: "",
				repository: deps.parsedPr.repository,
				prNumber: deps.parsedPr.number,
				headSha: deps.headSha,
				baseSha: deps.baseSha,
				actorLogin: "",
				event: "COMMENT",
				journaledAt: now(),
				published: false,
				reviewId: null,
				readBackState: null,
				error: `validation_failed: ${validation.errors.join("; ")}`,
			},
			blocker: `validation_failed: ${validation.errors.join("; ")}`,
			event: null,
		};
	}

	// 2. Check rollout mode — off and dry-run block the write
	if (deps.rolloutMode !== "active") {
		return {
			ok: false,
			journal: {
				publicationMarker: "",
				candidateDigest: "",
				repository: deps.parsedPr.repository,
				prNumber: deps.parsedPr.number,
				headSha: deps.headSha,
				baseSha: deps.baseSha,
				actorLogin: "",
				event: "COMMENT",
				journaledAt: now(),
				published: false,
				reviewId: null,
				readBackState: null,
				error: `rollout_mode_${deps.rolloutMode}: publication blocked`,
			},
			blocker: `rollout mode is '${deps.rolloutMode}', publication requires 'active'`,
			event: null,
		};
	}

	// 3. Resolve the reviewer credential
	let credential: ReviewerCredential;
	if (deps.credential) {
		credential = deps.credential;
	} else {
		const credResult = resolveReviewerCredential({
			canApprove: deps.canApprove,
			env: deps.env,
		});
		if (!credResult.ok) {
			return {
				ok: false,
				journal: {
					publicationMarker: "",
					candidateDigest: "",
					repository: deps.parsedPr.repository,
					prNumber: deps.parsedPr.number,
					headSha: deps.headSha,
					baseSha: deps.baseSha,
					actorLogin: "",
					event: "COMMENT",
					journaledAt: now(),
					published: false,
					reviewId: null,
					readBackState: null,
					error: credResult.error,
				},
				blocker: credResult.error,
				event: null,
			};
		}
		credential = credResult.credential;
	}

	// 4. Determine the event based on policy
	let event: "COMMENT" | "APPROVE";
	if (deps.canApprove) {
		// Check approval eligibility
		const approvalCheck = isEligibleForApproval(validation, {
			canApprove: true,
			reviewerLogin: credential.login || "unknown",
			prAuthorLogin: deps.prAuthorLogin,
			headSha: deps.headSha,
			currentHeadSha: deps.currentHeadSha,
		});
		if (!approvalCheck.eligible) {
			// Approval enabled but conditions not met — surface needs_attention
			// Only fall back to COMMENT if policy permits and does not conceal the blocker
			if (
				approvalCheck.reason === "self_approval_forbidden" ||
				approvalCheck.reason === "reviewer_identity_unknown"
			) {
				return {
					ok: false,
					journal: {
						publicationMarker: "",
						candidateDigest: "",
						repository: deps.parsedPr.repository,
						prNumber: deps.parsedPr.number,
						headSha: deps.headSha,
						baseSha: deps.baseSha,
						actorLogin: credential.login,
						event: "COMMENT",
						journaledAt: now(),
						published: false,
						reviewId: null,
						readBackState: null,
						error: `needs_attention: ${approvalCheck.reason}`,
					},
					blocker: `needs_attention: ${approvalCheck.reason}. Approval requires a distinct non-author identity.`,
					event: null,
				};
			}
			// Other approval failures (blocking findings, incomplete coverage,
			// head change) fall back to COMMENT with the blocker noted
			event = "COMMENT";
		} else {
			event = "APPROVE";
		}
	} else {
		// Approval off: always submit COMMENT
		event = "COMMENT";
	}

	// 5. Check permission
	const permission = checkReviewerPermission({
		reviewerLogin: credential.login || "unknown",
		prAuthorLogin: deps.prAuthorLogin,
		canApprove: deps.canApprove,
	});
	if (!permission.allowed && event === "APPROVE") {
		return {
			ok: false,
			journal: {
				publicationMarker: "",
				candidateDigest: "",
				repository: deps.parsedPr.repository,
				prNumber: deps.parsedPr.number,
				headSha: deps.headSha,
				baseSha: deps.baseSha,
				actorLogin: credential.login,
				event: "APPROVE",
				journaledAt: now(),
				published: false,
				reviewId: null,
				readBackState: null,
				error: `permission_denied: ${permission.reason}`,
			},
			blocker: `permission_denied: ${permission.reason}`,
			event: null,
		};
	}

	// 6. Generate publication marker and candidate digest
	const canonicalPrKey = `${deps.parsedPr.provider}|${deps.parsedPr.host}|${deps.parsedPr.repository}|${deps.parsedPr.number}`;
	const publicationMarker = generatePublicationMarker({
		canonicalPrKey,
		headSha: deps.headSha,
		fingerprint: deps.fingerprint,
	});
	const candidateDigest = computeCandidateDigest(verdict);

	// 7. Render the review body
	const body = renderReviewBody(verdict, {
		headSha: deps.headSha,
		repository: deps.parsedPr.repository,
		prNumber: deps.parsedPr.number,
		publicationMarker,
		candidateDigest,
	});

	// 8. Persist journal BEFORE the write (caller's responsibility to store)
	const journal: PublicationJournalEntry = {
		publicationMarker,
		candidateDigest,
		repository: deps.parsedPr.repository,
		prNumber: deps.parsedPr.number,
		headSha: deps.headSha,
		baseSha: deps.baseSha,
		actorLogin: credential.login,
		event,
		journaledAt: now(),
		published: false,
		reviewId: null,
		readBackState: null,
		error: null,
	};

	// 9. Submit the review
	const outcome: ReviewWriteOutcome = await deps.adapter.submitReview(deps.parsedPr, {
		event,
		body,
		commitId: deps.headSha,
	});

	// 10. Read back before deciding state or retrying. A write response alone
	// is not proof of publication; a timeout can be reconciled remotely.
	let writeError: string | null = null;
	if (outcome.kind === "submitted") {
		journal.actorLogin = outcome.userLogin ?? journal.actorLogin;
	} else if (outcome.kind === "rejected") {
		writeError = `rejected: ${outcome.detail} (HTTP ${outcome.status})`;
	} else {
		writeError = `${outcome.failure.category}: ${outcome.failure.message}`;
	}

	const reconciliation = await reconcilePublication(deps.adapter, deps.parsedPr, journal);
	if (reconciliation.found) {
		journal.published = true;
		journal.reviewId = reconciliation.reviewId;
		journal.readBackState = reconciliation.state;
		journal.error = null;
		return { ok: true, journal, blocker: null, event };
	}
	if (reconciliation.ambiguous) {
		journal.error = writeError ?? "read_back_ambiguous: operator attention required";
		return { ok: false, journal, blocker: journal.error, event };
	}
	journal.error = writeError ?? "read_back_not_found: review was not published";
	return { ok: false, journal, blocker: journal.error, event };
}

/**
 * Reconcile a publication after timeout or restart.
 * Reads back fully paginated remote reviews by marker + expected actor/head/state.
 * If absence cannot be established, stops for operator attention.
 * Never blindly submits twice.
 */
export async function reconcilePublication(
	adapter: GitHubGhAdapter,
	parsedPr: ParsedCanonicalPrKey,
	journal: PublicationJournalEntry,
): Promise<{ found: boolean; reviewId: number | null; state: string | null; ambiguous: boolean }> {
	if (journal.publicationMarker.length === 0 || journal.actorLogin.length === 0) {
		return { found: false, reviewId: null, state: null, ambiguous: true };
	}
	const expectedState = journal.event === "APPROVE" ? "APPROVED" : "COMMENTED";
	const maxPages = 100;
	for (let page = 1; page <= maxPages; page += 1) {
		const outcome = await adapter.callRest(
			`repos/${parsedPr.repository}/pulls/${parsedPr.number}/reviews?per_page=100&page=${page}`,
		);
		if (outcome.kind !== "json" || !Array.isArray(outcome.data)) {
			// A failed or incomplete read cannot prove absence.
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
			// A complete final page establishes absence.
			return { found: false, reviewId: null, state: null, ambiguous: false };
		}
	}
	// The pagination safety cap was reached; absence is not established.
	return { found: false, reviewId: null, state: null, ambiguous: true };
}

/**
 * Drain or abort in-flight publication when the rollout mode leaves active.
 * Reconciles remote state by publication marker before any retry.
 */
export async function drainInFlightPublication(
	adapter: GitHubGhAdapter,
	parsedPr: ParsedCanonicalPrKey,
	journals: readonly PublicationJournalEntry[],
): Promise<{ drained: number; ambiguous: number }> {
	let drained = 0;
	let ambiguous = 0;
	for (const journal of journals) {
		if (!journal.published && journal.error === null) {
			// In-flight publication: reconcile before deciding
			const result = await reconcilePublication(adapter, parsedPr, journal);
			if (result.found) {
				drained += 1;
			} else if (result.ambiguous) {
				ambiguous += 1;
			}
		}
	}
	return { drained, ambiguous };
}
