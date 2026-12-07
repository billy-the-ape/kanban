// ER-02: the single-use bootstrap grant store.
//
// The grant is how an authenticated board action becomes a preview session
// without the token ever touching a URL: `requestAccess` mints a random token
// bound to one (hostname, generation, policy); the browser POSTs it once to the
// exact preview host; the redeem consumes it before validating, so replay and a
// concurrent double-redeem both fail; and Stop/restart/removal revoke it.
// Nothing here is persisted — a restart of Kanban ends every generation anyway
// (ER-01 drains previews on shutdown), so a grant cannot outlive its generation.

import { randomBytes } from "node:crypto";
import type { PreviewGatewayAccessPolicy } from "./preview-gateway-contract";

/** A grant is useful for one navigation, not a parking lot: 60 seconds. */
export const PREVIEW_GRANT_TTL_MS = 60_000;
/** Bound the outstanding set so nothing can grow the table unboundedly. */
export const MAX_OUTSTANDING_GRANTS = 64;

export interface IssuedGrant {
	token: string;
	hostname: string;
	generationId: string;
	policy: PreviewGatewayAccessPolicy;
	purposePath: string;
	expiresAt: number;
}

interface GrantRecord {
	hostname: string;
	generationId: string;
	policy: PreviewGatewayAccessPolicy;
	purposePath: string;
	expiresAt: number;
}

export type GrantRedeemOutcome =
	| { ok: true; generationId: string; purposePath: string }
	| { ok: false; reason: PreviewGrantFailure };

export type PreviewGrantFailure =
	| "unknown"
	| "consumed"
	| "expired"
	| "host-mismatch"
	| "generation-retired"
	| "policy-changed";

export class PreviewGatewayGrants {
	private readonly byToken = new Map<string, GrantRecord>();
	private readonly maxOutstanding: number;
	private consumedUnknown = new Set<string>();

	constructor(
		private readonly now: () => number = () => Date.now(),
		maxOutstanding: number = MAX_OUTSTANDING_GRANTS,
	) {
		this.maxOutstanding = maxOutstanding;
	}

	get outstanding(): number {
		return this.byToken.size;
	}

	issue(input: {
		hostname: string;
		generationId: string;
		policy: PreviewGatewayAccessPolicy;
		purposePath?: string;
		ttlMs?: number;
	}): IssuedGrant {
		this.sweep();
		if (this.byToken.size >= this.maxOutstanding) {
			// Refuse rather than evict: silently dropping someone's grant would make
			// "my Open Preview stopped working" undiagnosable.
			throw new Error("too many outstanding preview grants; retry after the older ones expire.");
		}
		const ttl = input.ttlMs ?? PREVIEW_GRANT_TTL_MS;
		const grant: IssuedGrant = {
			token: randomBytes(32).toString("hex"),
			hostname: input.hostname,
			generationId: input.generationId,
			policy: input.policy,
			purposePath: normalizePurposePath(input.purposePath ?? "/"),
			expiresAt: this.now() + ttl,
		};
		this.byToken.set(grant.token, {
			hostname: grant.hostname,
			generationId: grant.generationId,
			policy: grant.policy,
			purposePath: grant.purposePath,
			expiresAt: grant.expiresAt,
		});
		return grant;
	}

	/**
	 * Consume a grant for `hostname`. The record is removed *before* any check
	 * runs, so every failure below (wrong host, expired, generation retired,
	 * policy moved on) still burns the grant: a leaked grant is never left alive
	 * to be guessed at, and two concurrent redeems cannot both pass.
	 */
	redeem(input: {
		token: string | null;
		hostname: string;
		currentPolicy: PreviewGatewayAccessPolicy;
	}): GrantRedeemOutcome {
		if (!input.token || input.token.length === 0) {
			return { ok: false, reason: "unknown" };
		}
		const record = this.byToken.get(input.token);
		if (!record) {
			// Distinguish "replayed" from "never existed" for the operator-facing page.
			return { ok: false, reason: this.consumedUnknown.has(input.token) ? "consumed" : "unknown" };
		}
		this.byToken.delete(input.token);
		this.consumedUnknown.add(input.token);
		if (record.hostname !== input.hostname) {
			return { ok: false, reason: "host-mismatch" };
		}
		if (this.now() >= record.expiresAt) {
			return { ok: false, reason: "expired" };
		}
		if (record.policy !== "internal" && record.policy !== input.currentPolicy) {
			// E.g. issued on the local access bypass and redeemed while the runtime
			// is enforcing passcodes: the operator's access lane changed, so the
			// grant is no longer evidence of anything. The internal lane is the host
			// operator's own bearer token, valid in every mode, and redeems as such.
			return { ok: false, reason: "policy-changed" };
		}
		return { ok: true, generationId: record.generationId, purposePath: record.purposePath };
	}

	revokeByGeneration(generationId: string): number {
		let removed = 0;
		for (const [token, record] of Array.from(this.byToken.entries())) {
			if (record.generationId === generationId) {
				this.byToken.delete(token);
				removed += 1;
			}
		}
		return removed;
	}

	revokeByWorkspaceHostnamePredicate(matches: (hostname: string) => boolean): number {
		let removed = 0;
		for (const [token, record] of Array.from(this.byToken.entries())) {
			if (matches(record.hostname)) {
				this.byToken.delete(token);
				removed += 1;
			}
		}
		return removed;
	}

	revokeAll(): void {
		this.byToken.clear();
	}

	sweep(): number {
		const now = this.now();
		let removed = 0;
		for (const [token, record] of Array.from(this.byToken.entries())) {
			if (now >= record.expiresAt) {
				this.byToken.delete(token);
				removed += 1;
			}
		}
		// The replay marker is bounded the same way the live set is.
		if (this.consumedUnknown.size > this.maxOutstanding * 4) {
			this.consumedUnknown.clear();
		}
		return removed;
	}
}

/**
 * The post-bootstrap destination is always a root-relative path on the *same*
 * preview host — anything else (protocol, protocol-relative `//host`, `\` which
 * some parsers treat like `//`) is refused by the caller before it gets here.
 */
export function normalizePurposePath(path: string): string {
	if (!path.startsWith("/") || path.startsWith("//")) {
		return "/";
	}
	return path;
}

/**
 * A destination is redirectable only when it stays on the same origin: a
 * root-relative path with no authority component. `//evil` and `/\evil` are the
 * classic open-redirect spellings, so the rule is exclusion, not allow-listing
 * letters.
 */
export function isSafeInternalRedirectPath(path: string): boolean {
	if (path.length === 0 || path.charCodeAt(0) !== 47 /* / */) {
		return false;
	}
	if (path.startsWith("//")) {
		return false;
	}
	// Backslashes are normalized to `/` by URL parsers before the authority check.
	if (path.includes("\\")) {
		return false;
	}
	// Reject a control/whitespace prefix that could hide a scheme.
	if (/[^\x21-\x7e]/.test(path)) {
		return false;
	}
	return true;
}
