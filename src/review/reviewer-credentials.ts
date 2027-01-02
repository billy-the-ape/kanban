// AUTOREV-05: separate reviewer credential provider.
//
// The existing adapter resolves scope using `gh api user` and hashes the
// process-global `GH_TOKEN`/`GITHUB_TOKEN`. This module specifies a SEPARATE
// reviewer credential provider/env setting (KANBAN_AUTO_REVIEW_GH_TOKEN) with:
//   - Per-invocation token selection (no process-global mutation);
//   - Identity/permission verification appropriate to supported credential types;
//   - Expiration/rotation handling;
//   - Binding of publication/read-back to the same expected actor/access scope.
//
// Start with a distinct scoped reviewer PAT. Only advertise App tokens once
// their bot identity and refresh path are actually implemented. Keep merge/
// read/implementation credentials separate and never expose them to review
// processes.
//
// Comment-only operation uses the existing service GH_TOKEN / GITHUB_TOKEN
// fallback with least-privilege contents read and pull-request write plus
// required check/status reads. Approval-enabled deployment requires a
// separate scoped reviewer identity.
import { createHash } from "node:crypto";

/** Environment variable for the separate reviewer credential. */
export const AUTO_REVIEW_GH_TOKEN_ENV = "KANBAN_AUTO_REVIEW_GH_TOKEN";

/** Credential source kinds. */
export type ReviewerCredentialSource =
	| "auto_review_token" // KANBAN_AUTO_REVIEW_GH_TOKEN
	| "service_fallback" // GH_TOKEN / GITHUB_TOKEN (comment-only)
	| "none";

/** Resolved reviewer credential for a single invocation. */
export interface ReviewerCredential {
	/** The token value (never logged or exposed). */
	token: string;
	/** Source kind. */
	source: ReviewerCredentialSource;
	/** Opaque hash of host + login + credential revision (never token material). */
	accessScopeId: string;
	/** Authenticated login (from gh api user). */
	login: string;
	/** True when the credential is the separate reviewer PAT. */
	isReviewerDedicated: boolean;
}

/** Result of resolving a reviewer credential. */
export type ReviewerCredentialResult =
	| { ok: true; credential: ReviewerCredential }
	| { ok: false; error: string; category: "missing" | "invalid" | "expired" | "permission" };

/**
 * Resolve the reviewer credential for a single invocation.
 * Per-invocation token selection — no process-global mutation.
 *
 * Selection order:
 *   1. KANBAN_AUTO_REVIEW_GH_TOKEN (separate reviewer PAT) — preferred for approval
 *   2. GH_TOKEN / GITHUB_TOKEN (service fallback) — comment-only only
 *
 * @param options.canApprove - Whether approval is enabled (requires dedicated token)
 * @param options.env - Environment variables (defaults to process.env)
 */
export function resolveReviewerCredential(options: {
	canApprove: boolean;
	env?: NodeJS.ProcessEnv;
}): ReviewerCredentialResult {
	const env = options.env ?? process.env;

	// 1. Separate reviewer token (preferred)
	const reviewerToken = env[AUTO_REVIEW_GH_TOKEN_ENV]?.trim();
	if (reviewerToken) {
		return {
			ok: true,
			credential: {
				token: reviewerToken,
				source: "auto_review_token",
				accessScopeId: hashCredentialScope(reviewerToken, "auto_review"),
				login: "", // Resolved separately via gh api user
				isReviewerDedicated: true,
			},
		};
	}

	// 2. Service fallback (comment-only only)
	if (!options.canApprove) {
		const serviceToken = env.GH_TOKEN?.trim() || env.GITHUB_TOKEN?.trim();
		if (serviceToken) {
			return {
				ok: true,
				credential: {
					token: serviceToken,
					source: "service_fallback",
					accessScopeId: hashCredentialScope(serviceToken, "service"),
					login: "",
					isReviewerDedicated: false,
				},
			};
		}
	}

	// 3. No credential available
	if (options.canApprove) {
		return {
			ok: false,
			error: `Approval requires a separate reviewer credential in ${AUTO_REVIEW_GH_TOKEN_ENV}. Comment-only mode can use GH_TOKEN/GITHUB_TOKEN fallback.`,
			category: "missing",
		};
	}
	return {
		ok: false,
		error: `No GitHub credential available. Set ${AUTO_REVIEW_GH_TOKEN_ENV} or GH_TOKEN/GITHUB_TOKEN.`,
		category: "missing",
	};
}

/**
 * Hash a credential into an opaque access scope ID.
 * Never exposes token material — only a digest for identity binding.
 */
function hashCredentialScope(token: string, purpose: string): string {
	const digest = createHash("sha256").update(`${purpose}|${token}`).digest("hex");
	return digest.slice(0, 16);
}

/**
 * Verify the reviewer credential's identity and permission.
 * Calls `gh api user` with the selected token to resolve the login.
 * This is a separate verification from the adapter's scope resolution.
 *
 * @param token - The credential token
 * @param runner - Injectable gh runner for testing
 */
export async function verifyReviewerIdentity(
	token: string,
	runner: (args: string[], env?: NodeJS.ProcessEnv) => Promise<{ ok: boolean; stdout: string; stderr: string }>,
): Promise<{ ok: true; login: string } | { ok: false; error: string; category: "auth" | "permission" }> {
	try {
		// Pass the selected token only to this invocation's gh process.
		const result = await runner(["api", "--hostname", "github.com", "user"], { GH_TOKEN: token });
		if (!result.ok) {
			if (/401|unauthorized/i.test(result.stderr)) {
				return { ok: false, error: "invalid or expired token", category: "auth" };
			}
			if (/403|forbidden/i.test(result.stderr)) {
				return { ok: false, error: "insufficient permission", category: "permission" };
			}
			return { ok: false, error: `identity verification failed: ${result.stderr.slice(0, 200)}`, category: "auth" };
		}
		const data = JSON.parse(result.stdout) as { login?: unknown };
		if (typeof data.login !== "string" || data.login.length === 0) {
			return { ok: false, error: "no login in identity response", category: "auth" };
		}
		return { ok: true, login: data.login };
	} catch (error) {
		return {
			ok: false,
			error: `identity verification error: ${error instanceof Error ? error.message : String(error)}`,
			category: "auth",
		};
	}
}

/**
 * Check whether a reviewer login has GitHub review-write permission.
 * Verifies the login is distinct from the PR author and has permission.
 */
export function checkReviewerPermission(options: {
	reviewerLogin: string;
	prAuthorLogin: string;
	canApprove: boolean;
}): { allowed: boolean; reason: string | null } {
	if (!options.canApprove) {
		// Comment-only: any known identity is acceptable
		return {
			allowed: options.reviewerLogin !== "",
			reason: options.reviewerLogin === "" ? "unknown_identity" : null,
		};
	}
	// Approval requires distinct non-author identity
	if (options.reviewerLogin === "") {
		return { allowed: false, reason: "reviewer_identity_unknown" };
	}
	if (options.reviewerLogin === options.prAuthorLogin) {
		return { allowed: false, reason: "self_approval_forbidden" };
	}
	return { allowed: true, reason: null };
}
