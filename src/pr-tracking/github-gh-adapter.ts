// PRTRACK-0: fixed noninteractive GitHub gh adapter.
//
// Reads go through `gh api --hostname github.com` via direct execFile with a
// sanitized, prompt-disabled environment (never an interactive shell), a
// 30-second timeout, and an 8 MiB output bound per page. At most four read
// requests may be in flight runtime-wide.
//
// Known deviation from the plan's "per-source ETag/conditional reads": the gh
// CLI does not expose response headers (no `If-None-Match` / `Retry-After`),
// so "conditional reads" compare the SHA-256 of the previous full response
// body: an unchanged body is reported as `not_modified` and the caller keeps
// its last state. Every poll still performs a full GET (no rate-limit credit
// for 304s). The coordinator compensates: `not_modified` sources contribute
// their retained events, and any failed store write forces a `fresh` re-read
// so applied state never lags the recorded body digest. Rate-limit deadlines
// come from the `/rate_limit` endpoint (primary core window); the 900 s
// backoff cap covers secondary limits that endpoint does not report.
import { execFile } from "node:child_process";
import { promisify } from "node:util";

import type {
	AutoMergePolicyMergeMethod,
	GitHubPrMetadataSnapshot,
	GitHubPrNormalizedFeedbackEvent,
} from "../core/api-contract";
import { createGitProcessEnv } from "../core/git-process-env";
import type { ParsedCanonicalPrKey } from "./pr-identity";
import { normalizePrMetadata, type PrThreadInfo, sha256Digest } from "./pr-snapshots";

const execFileAsync = promisify(execFile);

export const GITHUB_TRACKING_HOST = "github.com";
export const GH_API_TIMEOUT_MS = 30_000;
export const GH_API_MAX_BUFFER_BYTES = 8 * 1024 * 1024;
/** Maximum read requests in flight runtime-wide. */
export const PR_MAX_IN_FLIGHT_READS = 4;
const REST_LIST_PAGE_SIZE = 100;

/** Upper bound on raw REST pagination pages; hitting the cap is an incomplete read, never a truncated success. */
const GH_PAGINATION_SAFETY_LIMIT_PAGES = 1000;
const GH_PAGINATION_SAFETY_LIMIT_MESSAGE = "pagination safety guard reached";
const ERROR_DETAIL_MAX_CHARS = 500;

/**
 * Noninteractive gh environment: sanitized Git routing plus prompt disabling.
 * Prevents any interactive login flow; missing credentials must surface as a
 * visible auth blocker, never a login loop.
 */
export function createNonInteractiveGhEnv(overrides: NodeJS.ProcessEnv = {}): NodeJS.ProcessEnv {
	return createGitProcessEnv({
		GH_PROMPT_DISABLED: "1",
		GH_NO_PROMPT: "1",
		NO_COLOR: "1",
		...overrides,
	});
}

export type GhAdapterFailureCategory =
	| "auth"
	| "rate_limit"
	| "not_found"
	| "access"
	| "network"
	| "timeout"
	| "buffer_bound"
	| "partial_page";

export interface GhAdapterFailure {
	category: GhAdapterFailureCategory;
	/** Sanitized, bounded error detail with a timestamp. */
	message: string;
	at: number;
	/** Epoch ms when the API rate limit resets (rate_limit only). */
	rateLimitResetAt?: number;
}

/**
 * Relabel a MID-LIST failure as `partial_page` without discarding categories
 * that carry their own classification semantics: `auth` stops all polls,
 * `access` stops this poll, and `rate_limit` extends the deadline from
 * `rateLimitResetAt`. A rate limit or auth failure hitting page 2+ must keep
 * its category (and reset time) or the shared failure classification never
 * sees it. Only transient categories are relabeled.
 */
function relabelMidListFailure(failure: GhAdapterFailure): GhAdapterFailure {
	if (failure.category === "auth" || failure.category === "access" || failure.category === "rate_limit") {
		return failure;
	}
	return { ...failure, category: "partial_page" };
}

export interface AccessScope {
	/** Opaque hash of host + login + credential source; never token material. */
	accessScopeId: string;
	login: string;
	tokenSource: string;
}

export type AccessScopeResult = { ok: true; scope: AccessScope } | { ok: false; failure: GhAdapterFailure };

export type MetadataReadResult =
	| { kind: "ok"; metadata: GitHubPrMetadataSnapshot; nodeId: string; bodyDigest: string }
	| { kind: "not_modified" }
	| { kind: "failed"; failure: GhAdapterFailure };

export type FeedbackReadResult =
	| { kind: "ok"; events: GitHubPrNormalizedFeedbackEvent[]; bodyDigest: string }
	| { kind: "ok_threads"; threads: Map<string, PrThreadInfo> }
	| { kind: "not_modified" }
	| { kind: "failed"; failure: GhAdapterFailure };

/**
 * AM-2: complete raw REST list (every page). A mid-list failure is always a
 * `partial_page` failure — the list is incomplete, never a truncated success.
 */
export type RawRestListResult = { kind: "ok"; items: unknown[] } | { kind: "failed"; failure: GhAdapterFailure };

/**
 * AM-2: the full commit-statuses object for one commit (all pages).
 * `aggregateState` is the endpoint's composite `state`; `totalCount` the
 * provider's `total_count`; `statuses` every status item in order.
 */
export type CommitStatusesReadResult =
	| { kind: "ok"; aggregateState: string | null; totalCount: number | null; statuses: unknown[] }
	| { kind: "failed"; failure: GhAdapterFailure };

/**
 * AM-4: one bounded, non-interactive GitHub merge write. `rejected` carries
 * the GitHub denial status (403/451 permission, 405 conflicts, 409 head
 * moved, 422 validation) so the executor can classify it; `failed` is an
 * adapter-level failure (timeout, network, auth, ...). The caller must
 * confirm the merged state with a fresh read regardless of this outcome —
 * a write response alone never confirms the merge.
 */
export type MergeWriteOutcome =
	| { kind: "merged"; mergeCommitSha: string | null }
	| { kind: "rejected"; status: number | null; detail: string }
	| { kind: "failed"; failure: GhAdapterFailure };

/**
 * AUTOREV-05: one bounded, non-interactive GitHub review write. `submitted`
 * carries the created review's identity; `rejected` carries the GitHub denial
 * status (422 validation, 403/451 permission); `failed` is an adapter-level
 * failure (timeout, network, auth, rate_limit). The caller must confirm the
 * published state with a fresh read regardless of this outcome.
 */
export type ReviewWriteOutcome =
	| { kind: "submitted"; reviewId: number | null; state: string | null; userLogin: string | null }
	| { kind: "rejected"; status: number | null; detail: string }
	| { kind: "failed"; failure: GhAdapterFailure };

export interface GhRunnerCommandResult {
	ok: boolean;
	stdout: string;
	stderr: string;
	exitCode: number;
	missingBinary: boolean;
	timeout?: boolean;
	bufferBound?: boolean;
}

/** Injectable gh runner (tests substitute a scripted runner). */
export type GhApiRunner = (args: string[], cwd: string, env?: NodeJS.ProcessEnv) => Promise<GhRunnerCommandResult>;

export interface GitHubGhAdapterOptions {
	ghRunner?: GhApiRunner;
	now?: () => number;
	timeoutMs?: number;
	maxBufferBytes?: number;
	inFlightLimit?: number;
	/** Deterministic cwd for gh calls (does not affect request or credentials). */
	cwd?: string;
}

function sanitizeErrorDetail(stderr: string): string {
	const redacted = stderr.replace(/gh_[A-Za-z0-9]{20,}/g, "[redacted]").replace(/token=[^\s"]+/gi, "token=[redacted]");
	return redacted.slice(0, ERROR_DETAIL_MAX_CHARS);
}

function createDefaultGhRunner(timeoutMs: number, maxBufferBytes: number): GhApiRunner {
	return async (args, cwd, env) => {
		try {
			const { stdout, stderr } = await execFileAsync("gh", args, {
				cwd,
				encoding: "utf8",
				maxBuffer: maxBufferBytes,
				env: createNonInteractiveGhEnv(env),
				signal: AbortSignal.timeout(timeoutMs),
			});
			return {
				ok: true,
				stdout: String(stdout ?? ""),
				stderr: String(stderr ?? ""),
				exitCode: 0,
				missingBinary: false,
			};
		} catch (error) {
			const candidate = error as {
				code?: string | number | null;
				name?: string;
				signal?: string;
				stdout?: unknown;
				stderr?: unknown;
				message?: unknown;
			};
			const message = String(candidate.message ?? "");
			if (candidate.code === "ENOENT" || /ENOENT/.test(message)) {
				return { ok: false, stdout: "", stderr: message, exitCode: -1, missingBinary: true };
			}
			if (candidate.name === "TimeoutError" || candidate.name === "AbortError") {
				return {
					ok: false,
					stdout: "",
					stderr: "request timed out",
					exitCode: -1,
					missingBinary: false,
					timeout: true,
				};
			}
			// Node 12+ reports ERR_CHILD_PROCESS_STDIO_MAXBUFFER ("stdout maxBuffer
			// length exceeded"); match the code, not just legacy message text.
			if (
				candidate.code === "ERR_CHILD_PROCESS_STDIO_MAXBUFFER" ||
				/ERR_CHILD_PROCESS_STDIO_MAXBUFFER|maxBuffer (size|length) exceeded/.test(message)
			) {
				return {
					ok: false,
					stdout: "",
					stderr: message,
					exitCode: -1,
					missingBinary: false,
					bufferBound: true,
				};
			}
			return {
				ok: false,
				stdout: String(candidate.stdout ?? ""),
				stderr: String(candidate.stderr ?? message),
				exitCode: typeof candidate.code === "number" ? candidate.code : -1,
				missingBinary: false,
			};
		}
	};
}

export type RestCallOutcome =
	| { kind: "json"; data: unknown; stdout: string }
	| { kind: "not_modified" }
	| { kind: "failure"; failure: GhAdapterFailure };

export class GitHubGhAdapter {
	private readonly runner: GhApiRunner;
	private readonly now: () => number;
	private readonly cwd: string;
	private readonly inFlightLimit: number;
	private inFlight = 0;
	private waiters: Array<{ wake: () => void; handedSlot: boolean }> = [];
	private cachedRateLimitResetAt: number | null = null;

	constructor(options: GitHubGhAdapterOptions = {}) {
		this.runner =
			options.ghRunner ??
			createDefaultGhRunner(
				options.timeoutMs ?? GH_API_TIMEOUT_MS,
				options.maxBufferBytes ?? GH_API_MAX_BUFFER_BYTES,
			);
		this.now = options.now ?? Date.now;
		this.cwd = options.cwd ?? process.cwd();
		this.inFlightLimit = options.inFlightLimit ?? PR_MAX_IN_FLIGHT_READS;
	}

	/**
	 * In-flight read cap. `inFlight` counts the slots currently held,
	 * INCLUDING slots already handed to a woken-but-not-yet-resumed waiter,
	 * so it never exceeds `inFlightLimit`.
	 */
	private async acquireSlot(): Promise<void> {
		if (this.inFlight < this.inFlightLimit) {
			this.inFlight += 1;
			return;
		}
		const entry: { wake: () => void; handedSlot: boolean } = { wake: () => {}, handedSlot: false };
		this.waiters.push(entry);
		await new Promise<void>((resolve) => {
			entry.wake = resolve;
		});
		if (!entry.handedSlot) {
			// Defensive: a waiter is only woken via a direct hand-off.
			this.inFlight += 1;
		}
	}

	private releaseSlot(): void {
		const next = this.waiters.shift();
		if (next) {
			// Hand the freed slot directly to the waiter without touching
			// the counter: a fresh acquireSlot cannot steal the slot in the
			// window before the waiter resumes, so the cap is never
			// temporarily exceeded.
			next.handedSlot = true;
			next.wake();
			return;
		}
		this.inFlight -= 1;
	}

	private classifyExit(result: GhRunnerCommandResult): RestCallOutcome {
		const at = this.now();
		const detail = sanitizeErrorDetail(result.stderr);
		if (result.missingBinary) {
			return {
				kind: "failure",
				failure: { category: "auth", message: "gh CLI is not installed (ENOENT)", at },
			};
		}
		if (result.timeout) {
			return { kind: "failure", failure: { category: "timeout", message: detail || "request timed out", at } };
		}
		if (result.bufferBound) {
			return {
				kind: "failure",
				failure: { category: "buffer_bound", message: detail || "output bound exceeded", at },
			};
		}
		if (result.ok) {
			try {
				return { kind: "json", data: JSON.parse(result.stdout), stdout: result.stdout };
			} catch {
				return { kind: "failure", failure: { category: "network", message: "unparseable gh response", at } };
			}
		}
		if (/HTTP 304|Not Modified/i.test(result.stderr)) {
			return { kind: "not_modified" };
		}
		if (/HTTP 404|Not Found/i.test(result.stderr)) {
			return { kind: "failure", failure: { category: "not_found", message: detail, at } };
		}
		if (
			/HTTP 401|Authentication failed|not logged in|Invalid OAuth token|bad credentials|GH_TOKEN/i.test(
				result.stderr,
			)
		) {
			return { kind: "failure", failure: { category: "auth", message: detail, at } };
		}
		if (/HTTP 429|rate limit|abuse/i.test(result.stderr)) {
			return {
				kind: "failure",
				failure: {
					category: "rate_limit",
					message: detail,
					at,
					rateLimitResetAt: this.cachedRateLimitResetAt ?? undefined,
				},
			};
		}
		// A 403 (SAML enforcement, missing repo access, ...) or a 451
		// (content unavailable by rule) is a permission problem, not a
		// transient network failure: surface it as a visible access blocker
		// instead of retrying on the ordinary backoff ladder forever.
		if (/HTTP 403|HTTP 451/i.test(result.stderr)) {
			return { kind: "failure", failure: { category: "access", message: detail, at } };
		}
		return {
			kind: "failure",
			failure: { category: "network", message: detail || `gh exited ${result.exitCode}`, at },
		};
	}

	/**
	 * Best-effort rate-limit reset deadline; never throws. Runs WITHOUT
	 * holding a read slot: the in-flight reads are exactly the ones that get
	 * throttled, so taking a slot here would deadlock the cap when every
	 * slot is busy with rate-limit failures. The `rate_limit` endpoint is
	 * not itself rate limited, so a direct runner call is safe.
	 */
	private async fetchRateLimitReset(env?: NodeJS.ProcessEnv): Promise<number | null> {
		const result = await this.runner(["api", "--hostname", GITHUB_TRACKING_HOST, "rate_limit"], this.cwd, env);
		const outcome = this.classifyExit(result);
		if (outcome.kind !== "json") {
			return null;
		}
		const data = outcome.data as { resources?: { core?: { reset?: number } } };
		const reset = data.resources?.core?.reset;
		if (typeof reset !== "number" || !Number.isFinite(reset)) {
			return null;
		}
		this.cachedRateLimitResetAt = reset * 1000;
		return this.cachedRateLimitResetAt;
	}

	/** Public best-effort rate-limit reset deadline; never throws. */
	async refreshRateLimitReset(): Promise<number | null> {
		return await this.fetchRateLimitReset();
	}

	/** One REST call through gh (single page or single object). */
	async callRest(endpoint: string, env?: NodeJS.ProcessEnv): Promise<RestCallOutcome> {
		await this.acquireSlot();
		try {
			const result = await this.runner(["api", "--hostname", GITHUB_TRACKING_HOST, endpoint], this.cwd, env);
			const outcome = this.classifyExit(result);
			if (outcome.kind === "failure" && outcome.failure.category === "rate_limit") {
				// Refresh on EVERY rate-limit failure (never cached forever):
				// the next throttled window an hour later carries a new reset.
				const resetAt = await this.fetchRateLimitReset(env);
				if (resetAt !== null) {
					outcome.failure.rateLimitResetAt = resetAt;
				}
			}
			return outcome;
		} finally {
			this.releaseSlot();
		}
	}

	/** One GraphQL call through gh. */
	private async callGraphql(query: string, variables: Record<string, string>): Promise<RestCallOutcome> {
		await this.acquireSlot();
		try {
			const args = ["api", "--hostname", GITHUB_TRACKING_HOST, "graphql", "-f", `query=${query}`];
			for (const [key, value] of Object.entries(variables)) {
				args.push("-f", `${key}=${value}`);
			}
			const result = await this.runner(args, this.cwd);
			const outcome = this.classifyExit(result);
			if (outcome.kind === "json") {
				const body = outcome.data as { errors?: Array<{ message?: string }>; data?: unknown };
				const message = (body.errors ?? []).map((item) => String(item.message ?? "")).join("; ");
				if (body.errors && body.errors.length > 0) {
					if (/rate limit|secondary/i.test(message)) {
						const resetAt = await this.fetchRateLimitReset();
						return {
							kind: "failure",
							failure: {
								category: "rate_limit",
								message: sanitizeErrorDetail(message),
								at: this.now(),
								...(resetAt !== null ? { rateLimitResetAt: resetAt } : {}),
							},
						};
					}
					if (/not found/i.test(message)) {
						return {
							kind: "failure",
							failure: { category: "not_found", message: sanitizeErrorDetail(message), at: this.now() },
						};
					}
					return {
						kind: "failure",
						failure: { category: "network", message: sanitizeErrorDetail(message), at: this.now() },
					};
				}
				// `gh api graphql` prints GitHub's FULL response body
				// ({data: {node: …}}): unwrap so callers read the inner data.
				return { kind: "json", data: body.data ?? outcome.data, stdout: outcome.stdout };
			}
			return outcome;
		} finally {
			this.releaseSlot();
		}
	}

	/**
	 * Resolve the authenticated github.com access scope (noninteractive).
	 * Identity comes from the same adapter path as every other read —
	 * `gh api user` (stable JSON, always the ACTIVE credential) — instead of
	 * scraping `gh auth status` text, which changed format with the
	 * multi-account rewrite and lists every account (first-match could pick
	 * an inactive one). 401, missing binary, or missing login are the auth
	 * blocker.
	 */
	async resolveAccessScope(token?: string): Promise<AccessScopeResult> {
		const at = this.now();
		await this.acquireSlot();
		try {
			const result = await this.runner(
				["api", "--hostname", GITHUB_TRACKING_HOST, "user"],
				this.cwd,
				token ? { GH_TOKEN: token } : undefined,
			);
			const outcome = this.classifyExit(result);
			if (outcome.kind === "failure") {
				// Missing binary, 401, or any other failure on the identity
				// endpoint is an auth-context blocker for tracking.
				return {
					ok: false,
					failure: {
						...outcome.failure,
						category: "auth",
						message:
							outcome.failure.category === "auth"
								? outcome.failure.message
								: `identity resolution failed (${outcome.failure.category}): ${outcome.failure.message}`,
					},
				};
			}
			const data = outcome.kind === "json" ? (outcome.data as { login?: unknown }) : null;
			if (!data || typeof data.login !== "string" || data.login.length === 0) {
				return {
					ok: false,
					failure: { category: "auth", message: "gh api user returned no authenticated login", at },
				};
			}
			return { ok: true, scope: this.buildAccessScope(data.login, token) };
		} finally {
			this.releaseSlot();
		}
	}

	/**
	 * AM-4: one bounded, non-interactive merge write through
	 * `gh api --method PUT repos/{owner}/{repo}/pulls/{n}/merge` with the
	 * verified head SHA (`sha`) and the policy merge method. Never
	 * force-pushes and never bypasses GitHub rules; the write counts against
	 * the shared in-flight slot cap like every other gh call.
	 */
	async mergePullRequest(
		parsed: ParsedCanonicalPrKey,
		options: { expectedHeadSha: string; mergeMethod: AutoMergePolicyMergeMethod },
	): Promise<MergeWriteOutcome> {
		const at = this.now();
		await this.acquireSlot();
		try {
			const result = await this.runner(
				[
					"api",
					"--hostname",
					GITHUB_TRACKING_HOST,
					"--method",
					"PUT",
					`repos/${parsed.repository}/pulls/${parsed.number}/merge`,
					"-f",
					`sha=${options.expectedHeadSha}`,
					"-f",
					`merge_method=${options.mergeMethod}`,
				],
				this.cwd,
			);
			const detail = sanitizeErrorDetail(result.stderr);
			if (result.missingBinary) {
				return { kind: "failed", failure: { category: "auth", message: "gh CLI is not installed (ENOENT)", at } };
			}
			if (result.timeout) {
				return { kind: "failed", failure: { category: "timeout", message: detail || "request timed out", at } };
			}
			if (result.bufferBound) {
				return {
					kind: "failed",
					failure: { category: "buffer_bound", message: detail || "output bound exceeded", at },
				};
			}
			if (result.ok) {
				try {
					const data = JSON.parse(result.stdout) as { sha?: unknown };
					return {
						kind: "merged",
						mergeCommitSha: typeof data.sha === "string" && data.sha.length > 0 ? data.sha : null,
					};
				} catch {
					return { kind: "failed", failure: { category: "network", message: "unparseable merge response", at } };
				}
			}
			const statusMatch = /HTTP (\d{3})/.exec(result.stderr);
			const status = statusMatch ? Number(statusMatch[1]) : null;
			if (status === 401) {
				return { kind: "failed", failure: { category: "auth", message: detail, at } };
			}
			if (status === 404) {
				return { kind: "failed", failure: { category: "not_found", message: detail, at } };
			}
			if (status === 429 || (status === 403 && /rate limit|abuse|secondary/i.test(result.stderr))) {
				// 429 is the primary rate limit. GitHub also answers SECONDARY
				// rate limits with 403: a transient throttle, not a permission
				// denial. Both are rate_limit so the caller treats them as
				// waiting, never a terminal needs_attention.
				const resetAt = await this.fetchRateLimitReset();
				return {
					kind: "failed",
					failure: {
						category: "rate_limit",
						message: detail,
						at,
						...(resetAt !== null ? { rateLimitResetAt: resetAt } : {}),
					},
				};
			}
			// GitHub denials: permission/rulesets (403/451), merge conflicts
			// (405), head moved (409), validation (422). The executor
			// classifies these; none of them is a transient retry.
			if (status === 403 || status === 451 || status === 405 || status === 409 || status === 422) {
				return { kind: "rejected", status, detail };
			}
			return {
				kind: "failed",
				failure: { category: "network", message: detail || `gh exited ${result.exitCode}`, at },
			};
		} finally {
			this.releaseSlot();
		}
	}

	/**
	 * AUTOREV-05: submit a single GitHub review (COMMENT or APPROVED) through
	 * `gh api --method POST repos/{owner}/{repo}/pulls/{n}/reviews` with the
	 * exact expected head SHA as `commit_id`. Distinguishes API request
	 * `APPROVE` from read-back state `APPROVED`. Never submits
	 * `REQUEST_CHANGES`, never merges.
	 *
	 * The caller must confirm the published state with a fresh read regardless
	 * of this outcome — a write response alone never confirms publication.
	 */
	async submitReview(
		parsed: ParsedCanonicalPrKey,
		options: {
			event: "COMMENT" | "APPROVE";
			body: string;
			commitId: string;
			/** Reviewer credential for this invocation only; never ambient gh auth. */
			token: string;
		},
	): Promise<ReviewWriteOutcome> {
		const at = this.now();
		await this.acquireSlot();
		try {
			const endpoint = `repos/${parsed.repository}/pulls/${parsed.number}/reviews`;
			const args = [
				"api",
				"--hostname",
				GITHUB_TRACKING_HOST,
				"--method",
				"POST",
				endpoint,
				"-f",
				`event=${options.event}`,
				"-f",
				`body=${options.body}`,
				"-f",
				`commit_id=${options.commitId}`,
			];
			const result = await this.runner(args, this.cwd, { GH_TOKEN: options.token });
			const detail = sanitizeErrorDetail(result.stderr);
			if (result.missingBinary) {
				return { kind: "failed", failure: { category: "auth", message: "gh CLI is not installed (ENOENT)", at } };
			}
			if (result.timeout) {
				return { kind: "failed", failure: { category: "timeout", message: detail || "request timed out", at } };
			}
			if (result.bufferBound) {
				return {
					kind: "failed",
					failure: { category: "buffer_bound", message: detail || "output bound exceeded", at },
				};
			}
			if (result.ok) {
				try {
					const data = JSON.parse(result.stdout) as { id?: unknown; state?: unknown; user?: { login?: unknown } };
					return {
						kind: "submitted",
						reviewId: typeof data.id === "number" ? data.id : null,
						state: typeof data.state === "string" ? data.state : null,
						userLogin: data.user && typeof data.user.login === "string" ? data.user.login : null,
					};
				} catch {
					return { kind: "failed", failure: { category: "network", message: "unparseable review response", at } };
				}
			}
			const statusMatch = /HTTP (\d{3})/.exec(result.stderr);
			const status = statusMatch ? Number(statusMatch[1]) : null;
			if (status === 401) {
				return { kind: "failed", failure: { category: "auth", message: detail, at } };
			}
			if (status === 404) {
				return { kind: "failed", failure: { category: "not_found", message: detail, at } };
			}
			if (status === 422) {
				return { kind: "rejected", status, detail: detail || "validation failed" };
			}
			if (status === 429 || (status === 403 && /rate limit|abuse|secondary/i.test(result.stderr))) {
				const resetAt = await this.fetchRateLimitReset({ GH_TOKEN: options.token });
				return {
					kind: "failed",
					failure: {
						category: "rate_limit",
						message: detail,
						at,
						...(resetAt !== null ? { rateLimitResetAt: resetAt } : {}),
					},
				};
			}
			if (status === 403 || status === 451) {
				return { kind: "rejected", status, detail: detail || "permission denied" };
			}
			return {
				kind: "failed",
				failure: { category: "network", message: detail || `gh exited ${result.exitCode}`, at },
			};
		} finally {
			this.releaseSlot();
		}
	}

	/**
	 * Build the opaque access scope for a resolved login. The scope id tracks
	 * the authenticated account AND the credential/env revision (a digest of
	 * the token environment — never the token material itself), so a token
	 * rotation or `gh auth switch` to another account yields a new scope and
	 * invalidates the old one.
	 */
	private buildAccessScope(login: string, token?: string): AccessScope {
		const configRevision = token
			? sha256Digest(`auto-review|${token}`)
			: sha256Digest([process.env.GH_TOKEN ?? "", process.env.GITHUB_TOKEN ?? ""].join("|"));
		return {
			accessScopeId: sha256Digest(`${GITHUB_TRACKING_HOST}|${login}|${configRevision}`),
			login,
			tokenSource: token ? `auto-review-${configRevision.slice(0, 12)}` : `gh-config-${configRevision.slice(0, 12)}`,
		};
	}

	private bodyDigestCache = new Map<string, string>();

	private conditionalKey(parsed: ParsedCanonicalPrKey, scope: AccessScope, source: string): string {
		return `${parsed.host}|${parsed.repository}|${parsed.number}|${scope.accessScopeId}|${source}`;
	}

	/**
	 * Conditional-read bookkeeping. `recordDigest: false` reads the cache but
	 * never writes it, so cache-neutral readers (e.g. AM-2 evidence reads)
	 * cannot shadow the poller's own `not_modified` short-circuit.
	 */
	private applyConditionalRead(
		key: string,
		body: string,
		fresh: boolean,
		recordDigest = true,
	): "changed" | "not_modified" {
		const digest = sha256Digest(body);
		if (!fresh && this.bodyDigestCache.get(key) === digest) {
			return "not_modified";
		}
		if (recordDigest) {
			this.bodyDigestCache.set(key, digest);
		}
		return "changed";
	}

	/**
	 * Read PR metadata (single REST object) with conditional-read retention:
	 * an unchanged body reports `not_modified` so callers keep last state.
	 */
	async readPrMetadata(
		parsed: ParsedCanonicalPrKey,
		scope: AccessScope,
		options?: { fresh?: boolean; recordDigest?: boolean; token?: string },
	): Promise<MetadataReadResult> {
		const endpoint = `repos/${parsed.repository}/pulls/${parsed.number}`;
		const outcome = await this.callRest(endpoint, options?.token ? { GH_TOKEN: options.token } : undefined);
		if (outcome.kind === "not_modified") {
			return { kind: "not_modified" };
		}
		if (outcome.kind === "failure") {
			return { kind: "failed", failure: outcome.failure };
		}
		const condition = this.applyConditionalRead(
			this.conditionalKey(parsed, scope, "metadata"),
			outcome.stdout,
			options?.fresh ?? false,
			options?.recordDigest ?? true,
		);
		if (condition === "not_modified") {
			return { kind: "not_modified" };
		}
		const pr = outcome.data as { node_id?: unknown };
		const nodeId = typeof pr.node_id === "string" && pr.node_id.length > 0 ? pr.node_id : "";
		return {
			kind: "ok",
			metadata: normalizePrMetadata(outcome.data, scope.accessScopeId, this.now()),
			nodeId,
			bodyDigest: sha256Digest(outcome.stdout),
		};
	}

	/**
	 * Read one paginated REST list source completely. A mid-list failure is a
	 * partial-page failure: the caller retains last state and pauses decisions.
	 */
	async readRestListSource(
		parsed: ParsedCanonicalPrKey,
		scope: AccessScope,
		source: "reviews" | "conversationComments" | "inlineComments",
		endpointBase: string,
		normalize: (items: unknown[], ownAccountLogin: string) => GitHubPrNormalizedFeedbackEvent[],
		options?: { fresh?: boolean },
	): Promise<FeedbackReadResult> {
		const all: unknown[] = [];
		for (let page = 1; ; page += 1) {
			const outcome = await this.callRest(`${endpointBase}?per_page=${REST_LIST_PAGE_SIZE}&page=${page}`);
			if (outcome.kind === "not_modified") {
				// Page 1 unchanged: the combined body cannot have changed either.
				if (page === 1) {
					return { kind: "not_modified" };
				}
				// A later 304 means we cannot reconstruct the full list body.
				return {
					kind: "failed",
					failure: {
						category: "partial_page",
						message: `conditional 304 on page ${page}; retaining last state`,
						at: this.now(),
					},
				};
			}
			if (outcome.kind === "failure") {
				return {
					kind: "failed",
					failure: page === 1 ? outcome.failure : { ...outcome.failure, category: "partial_page" },
				};
			}
			const items = Array.isArray(outcome.data) ? outcome.data : [];
			all.push(...items);
			// Complete pagination: stop only on a short (final) page.
			if (items.length < REST_LIST_PAGE_SIZE) {
				break;
			}
			if (page >= GH_PAGINATION_SAFETY_LIMIT_PAGES) {
				break; // safety guard against runaway pagination
			}
		}
		const body = JSON.stringify(all);
		const condition = this.applyConditionalRead(
			this.conditionalKey(parsed, scope, source),
			body,
			options?.fresh ?? false,
		);
		if (condition === "not_modified") {
			return { kind: "not_modified" };
		}
		return { kind: "ok", events: normalize(all, scope.login), bodyDigest: sha256Digest(body) };
	}

	/**
	 * Read one paginated REST list source completely, returning the RAW
	 * provider items (no feedback normalization, no conditional-read
	 * retention). Evidence reads must always see the full current body —
	 * a mid-list failure, an unreconstructable 304, or an unexpected
	 * response shape is a partial-page failure, never a silent truncation.
	 *
	 * `itemKey` unwraps object-wrapped list endpoints such as
	 * `GET /repos/{repo}/commits/{sha}/check-runs` (body:
	 * `{ total_count, check_runs: [...] }`, NOT a bare array). When the
	 * unwrapped list has a known `total_count`, pagination completes only
	 * once that count is reached; a short page below the total is an
	 * ambiguous (partial) read.
	 */
	async readRawRestList(endpointBase: string, itemKey?: string): Promise<RawRestListResult> {
		const all: unknown[] = [];
		let totalCount: number | null = null;
		for (let page = 1; ; page += 1) {
			const outcome = await this.callRest(`${endpointBase}?per_page=${REST_LIST_PAGE_SIZE}&page=${page}`);
			if (outcome.kind === "not_modified") {
				// A 304 cannot reconstruct the full list body.
				return {
					kind: "failed",
					failure: {
						category: "partial_page",
						message: `conditional 304 on page ${page}; raw list unreconstructable`,
						at: this.now(),
					},
				};
			}
			if (outcome.kind === "failure") {
				return {
					kind: "failed",
					failure: page === 1 ? outcome.failure : relabelMidListFailure(outcome.failure),
				};
			}
			// Fail closed on unexpected shapes: never treat a non-array as
			// an empty list.
			let items: unknown[];
			if (itemKey !== undefined) {
				const container =
					typeof outcome.data === "object" && outcome.data !== null
						? (outcome.data as Record<string, unknown>)
						: null;
				const wrapped = container?.[itemKey];
				if (!Array.isArray(wrapped)) {
					return {
						kind: "failed",
						failure: {
							category: "partial_page",
							message: `unexpected response shape for "${itemKey}" on page ${page}`,
							at: this.now(),
						},
					};
				}
				items = wrapped;
				const count = container?.total_count;
				if (typeof count === "number" && Number.isFinite(count) && count >= 0) {
					totalCount ??= count;
				}
			} else if (Array.isArray(outcome.data)) {
				items = outcome.data;
			} else {
				return {
					kind: "failed",
					failure: {
						category: "partial_page",
						message: `unexpected response shape (expected array) on page ${page}`,
						at: this.now(),
					},
				};
			}
			all.push(...items);
			const reachedTotal = totalCount !== null && all.length >= totalCount;
			// Complete pagination: stop on a short (final) page or once the
			// known total_count is reached.
			if (reachedTotal || items.length < REST_LIST_PAGE_SIZE) {
				if (totalCount !== null && all.length < totalCount) {
					// Short page below a known total: ambiguous completeness.
					return {
						kind: "failed",
						failure: {
							category: "partial_page",
							message: `only ${all.length} of ${totalCount} items returned`,
							at: this.now(),
						},
					};
				}
				break;
			}
			if (page >= GH_PAGINATION_SAFETY_LIMIT_PAGES) {
				// Paging cap: unknown completeness, never a truncated success.
				return {
					kind: "failed",
					failure: { category: "partial_page", message: GH_PAGINATION_SAFETY_LIMIT_MESSAGE, at: this.now() },
				};
			}
		}
		return { kind: "ok", items: all };
	}

	/**
	 * Read the full commit-statuses endpoint (`/commits/{sha}/status`) to
	 * completion: aggregate state, `total_count`, and every status item.
	 * Pages exhausted before `total_count` is reached are an ambiguous
	 * status read (partial), never a partial success.
	 */
	async readCommitStatuses(endpointBase: string): Promise<CommitStatusesReadResult> {
		const statuses: unknown[] = [];
		let aggregateState: string | null = null;
		let totalCount: number | null = null;
		for (let page = 1; ; page += 1) {
			const outcome = await this.callRest(`${endpointBase}?per_page=${REST_LIST_PAGE_SIZE}&page=${page}`);
			if (outcome.kind === "not_modified") {
				return {
					kind: "failed",
					failure: {
						category: "partial_page",
						message: `conditional 304 on page ${page}; statuses unreadable`,
						at: this.now(),
					},
				};
			}
			if (outcome.kind === "failure") {
				return {
					kind: "failed",
					failure: page === 1 ? outcome.failure : relabelMidListFailure(outcome.failure),
				};
			}
			const data =
				typeof outcome.data === "object" && outcome.data !== null
					? (outcome.data as Record<string, unknown>)
					: null;
			if (!data) {
				return {
					kind: "failed",
					failure: { category: "network", message: "unparseable commit status response", at: this.now() },
				};
			}
			if (typeof data.state === "string") {
				aggregateState = data.state;
			}
			if (typeof data.total_count === "number" && Number.isInteger(data.total_count)) {
				totalCount = data.total_count;
			}
			if (!Array.isArray(data.statuses)) {
				return {
					kind: "failed",
					failure: {
						category: "partial_page",
						message: `commit statuses response missing statuses array on page ${page}`,
						at: this.now(),
					},
				};
			}
			const pageItems = data.statuses;
			statuses.push(...pageItems);
			const reachedTotal = totalCount !== null && statuses.length >= totalCount;
			const shortPage = pageItems.length < REST_LIST_PAGE_SIZE;
			if (reachedTotal || shortPage) {
				if (totalCount !== null && statuses.length < totalCount) {
					return {
						kind: "failed",
						failure: {
							category: "partial_page",
							message: `status pages exhausted at ${statuses.length}/${totalCount} statuses`,
							at: this.now(),
						},
					};
				}
				return { kind: "ok", aggregateState, totalCount, statuses };
			}
			if (page >= GH_PAGINATION_SAFETY_LIMIT_PAGES) {
				return {
					kind: "failed",
					failure: { category: "partial_page", message: GH_PAGINATION_SAFETY_LIMIT_MESSAGE, at: this.now() },
				};
			}
		}
	}

	/**
	 * Read review-thread resolution/outdated state via paginated GraphQL.
	 * The returned map is keyed by BOTH the GraphQL node id and the numeric
	 * `databaseId` (REST `id` as string) for every comment in the thread, and
	 * `outdated` is carried separately from `resolved`. Comment pages within
	 * a thread are paginated too, so very long threads are not truncated.
	 */
	async readReviewThreads(
		parsed: ParsedCanonicalPrKey,
		scope: AccessScope,
		nodeId: string,
		options?: { fresh?: boolean; recordDigest?: boolean },
	): Promise<FeedbackReadResult> {
		const key = this.conditionalKey(parsed, scope, "threads");
		const threads = new Map<string, PrThreadInfo>();
		let after: string | null = null;
		for (let guard = 0; guard < 100; guard += 1) {
			const variables: Record<string, string> = { nodeId };
			if (after !== null) {
				variables.after = after;
			}
			const outcome = await this.callGraphql(THREADS_QUERY, variables);
			if (outcome.kind === "not_modified") {
				return { kind: "not_modified" };
			}
			if (outcome.kind === "failure") {
				return { kind: "failed", failure: outcome.failure };
			}
			const data = outcome.data as {
				node?: {
					reviewThreads?: {
						pageInfo?: { hasNextPage?: boolean; endCursor?: string | null };
						nodes?: Array<{
							id?: string | null;
							isResolved?: boolean;
							isOutdated?: boolean;
							comments?: {
								pageInfo?: { hasNextPage?: boolean; endCursor?: string | null };
								nodes?: Array<{ id?: string | null; databaseId?: number | null }>;
							};
						}>;
					};
				};
			};
			const page = data.node?.reviewThreads;
			for (const threadNode of page?.nodes ?? []) {
				if (typeof threadNode.id !== "string" || threadNode.id.length === 0) {
					continue;
				}
				const info: PrThreadInfo = {
					resolved: threadNode.isResolved === true,
					outdated: threadNode.isOutdated === true,
				};
				const commentNodes: Array<{ id?: string | null; databaseId?: number | null }> = [
					...(threadNode.comments?.nodes ?? []),
				];
				// Paginate comments within the thread (very long threads).
				let commentsAfter = threadNode.comments?.pageInfo?.endCursor;
				let commentsHasNext = threadNode.comments?.pageInfo?.hasNextPage === true;
				while (commentsHasNext && typeof commentsAfter === "string" && commentsAfter.length > 0) {
					const commentOutcome = await this.callGraphql(THREAD_COMMENTS_QUERY, {
						threadId: threadNode.id,
						after: commentsAfter,
					});
					if (commentOutcome.kind === "not_modified") {
						return { kind: "not_modified" };
					}
					if (commentOutcome.kind === "failure") {
						return { kind: "failed", failure: commentOutcome.failure };
					}
					const commentData = commentOutcome.data as {
						node?: {
							comments?: {
								pageInfo?: { hasNextPage?: boolean; endCursor?: string | null };
								nodes?: Array<{ id?: string | null; databaseId?: number | null }>;
							};
						};
					};
					const extra = commentData.node?.comments;
					if (!extra) {
						break;
					}
					commentNodes.push(...(extra.nodes ?? []));
					commentsHasNext = extra.pageInfo?.hasNextPage === true;
					const nextAfter = extra.pageInfo?.endCursor;
					if (typeof nextAfter !== "string" || nextAfter === commentsAfter) {
						break;
					}
					commentsAfter = nextAfter;
					if (commentNodes.length > 100 * 100) {
						break; // safety guard against runaway pagination
					}
				}
				for (const comment of commentNodes) {
					if (typeof comment.id !== "string" || comment.id.length === 0) {
						continue;
					}
					threads.set(comment.id, info);
					if (typeof comment.databaseId === "number") {
						threads.set(String(comment.databaseId), info);
					}
				}
			}
			const hasNext = page?.pageInfo?.hasNextPage === true;
			const endCursor = page?.pageInfo?.endCursor;
			if (!hasNext || typeof endCursor !== "string" || endCursor.length === 0 || endCursor === after) {
				break;
			}
			after = endCursor;
		}
		const body = JSON.stringify([...threads.entries()]);
		const condition = this.applyConditionalRead(key, body, options?.fresh ?? false, options?.recordDigest ?? true);
		if (condition === "not_modified") {
			return { kind: "not_modified" };
		}
		return { kind: "ok_threads", threads };
	}
}

/**
 * Exported so tests can validate every GraphQL document in this module
 * against GitHub's published schema (@octokit/graphql-schema).
 */
export const THREADS_QUERY = `
query($nodeId: ID!, $after: String) {
  node(id: $nodeId) {
    ... on PullRequest {
      reviewThreads(first: 100, after: $after) {
        pageInfo {
          hasNextPage
          endCursor
        }
        nodes {
          id
          isResolved
          isOutdated
          comments(first: 100) {
            pageInfo {
              hasNextPage
              endCursor
            }
            nodes {
              id
              databaseId
            }
          }
        }
      }
    }
  }
}
`;

export const THREAD_COMMENTS_QUERY = `
query($threadId: ID!, $after: String) {
  node(id: $threadId) {
    ... on PullRequestReviewThread {
      comments(first: 100, after: $after) {
        pageInfo {
          hasNextPage
          endCursor
        }
        nodes {
          id
          databaseId
        }
      }
    }
  }
}
`;

export function createGitHubGhAdapter(options: GitHubGhAdapterOptions = {}): GitHubGhAdapter {
	return new GitHubGhAdapter(options);
}
