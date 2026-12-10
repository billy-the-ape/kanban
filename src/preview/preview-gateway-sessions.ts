// ER-02: the generation-scoped gateway session.
//
// Redeeming a bootstrap grant establishes a session for exactly one hostname and
// exactly one generation. Two rules make the neighboring-preview and stale-socket
// acceptance checks real:
//
// * A session is keyed by its token and *bound* to its hostname + generation id.
//   Validation re-checks both, so the cookie of preview A is worthless at preview
//   B, and every session of a generation dies with Stop/restart/removal.
// * The store tracks the upgrade sockets it admitted per generation, so retiring
//   a generation also *closes* live WebSockets (HMR, dev-server sockets) instead
//   of leaving a "stopped" generation streaming through an open tunnel.

import { randomBytes } from "node:crypto";
import type { Duplex } from "node:stream";
import { PREVIEW_GATEWAY_OWNED_COOKIE_NAMES, PREVIEW_GATEWAY_SESSION_COOKIE } from "./preview-gateway-contract";

/** Absolute lifetime of a preview session (the board re-issues at any time). */
export const PREVIEW_SESSION_TTL_MS = 8 * 60 * 60 * 1000;
/** An untouched session expires early: nobody should be able to sit and wait on one. */
export const PREVIEW_SESSION_IDLE_MS = 2 * 60 * 60 * 1000;
/** Bound the sessions per generation so a reload loop cannot grow state forever — by *evicting* the stalest, never by refusing an operator at the cap. */
export const MAX_SESSIONS_PER_GENERATION = 16;
/** Bound the concurrent upgraded connections per generation. */
export const MAX_LIVE_UPGRADES_PER_GENERATION = 4;

interface SessionRecord {
	hostname: string;
	generationId: string;
	issuedAt: number;
	lastUsedAt: number;
	expiresAt: number;
	/**
	 * ER-06: set when the session was opened through a share grant. Share
	 * sessions carry this binding so every request can re-check the grant is
	 * still live (not expired, not revoked) and the edge identity still
	 * authorizes the recipient — a share session never outlives its grant.
	 */
	share?: { grantId: string; audienceId: string };
}

/** The share binding a validated session carries, if any. */
export interface PreviewSessionShareBinding {
	grantId: string;
	audienceId: string;
}

export type SessionValidationStatus = "ok" | "absent" | "unknown" | "host-mismatch" | "expired";

export type SessionValidationDetailed =
	| { status: "ok"; share: PreviewSessionShareBinding | null }
	| { status: Exclude<SessionValidationStatus, "ok"> };

export function buildPreviewSessionCookie(token: string, isTls: boolean): string {
	const attributes = [
		`${PREVIEW_GATEWAY_SESSION_COOKIE}=${token}`,
		"HttpOnly",
		"SameSite=Lax",
		"Path=/",
		// Deliberately no `Domain`: host-only, and `__Host-` forbids one anyway.
		// `Secure` is mandatory for the `__Host-` prefix — the gateway is TLS-only.
		...(isTls ? ["Secure"] : []),
	];
	return attributes.join("; ");
}

/** The gateway session token from a Cookie header (prefixed name preferred), or null. */
export function readPreviewSessionCookie(cookieHeader: string | undefined): string | null {
	if (!cookieHeader) {
		return null;
	}
	const values = new Map<string, string>();
	for (const part of cookieHeader.split(";")) {
		const trimmed = part.trim();
		const eq = trimmed.indexOf("=");
		if (eq <= 0) {
			continue;
		}
		const name = trimmed.slice(0, eq);
		if (!PREVIEW_GATEWAY_OWNED_COOKIE_NAMES.includes(name)) {
			continue;
		}
		const value = trimmed.slice(eq + 1).trim();
		if (value.length > 0 && !values.has(name)) {
			values.set(name, value);
		}
	}
	for (const name of PREVIEW_GATEWAY_OWNED_COOKIE_NAMES) {
		const value = values.get(name);
		if (value) {
			return value;
		}
	}
	return null;
}

export class PreviewGatewaySessions {
	private readonly byToken = new Map<string, SessionRecord>();
	/** Live upgraded sockets per generation, so retiring a generation closes them. */
	private readonly socketsByGeneration = new Map<string, Set<Duplex>>();
	/** ER-06: live upgraded sockets per session token, so a share revoke closes just its tunnels. */
	private readonly socketsBySession = new Map<string, Set<Duplex>>();
	/**
	 * ER-06: live upgraded sockets per *share grant*. This index is the authority
	 * for revoke/expiry, not the session records: a session record can be deleted
	 * while its tunnel is still open (the join POST supersedes its own cookie,
	 * the per-generation cap evicts the stalest record, a session expires), and a
	 * grant-keyed index closes every tunnel the grant ever opened regardless of
	 * which records survived.
	 */
	private readonly shareSocketsByGrant = new Map<string, Set<Duplex>>();
	private readonly revokedGenerations = new Set<string>();

	constructor(
		private readonly now: () => number = () => Date.now(),
		private readonly maxPerGeneration: number = MAX_SESSIONS_PER_GENERATION,
	) {}

	get size(): number {
		return this.byToken.size;
	}

	/**
	 * Mint a session. Always succeeds: the per-generation cap bounds memory by
	 * evicting that generation's *stalest* record, never by turning legitimate
	 * repeated "Open Preview" use into a refusal. Refusing at the cap was a hard
	 * lockout: each "Open Preview" redeems its own one-time grant, the browser
	 * keeps exactly one cookie (so every superseded record is already orphaned),
	 * and the bootstrap grant is consumed before any session decision — a 429
	 * there could not be retried around until the orphans aged out.
	 *
	 * `supersedeToken` — the session cookie the redeeming request already carries
	 * — reaps the record *this* browser is about to orphan: when it validates for
	 * the same hostname and generation, its record is dropped before the new one
	 * is added, so reopens converge instead of stacking toward the cap.
	 */
	issue(
		hostname: string,
		generationId: string,
		supersedeToken?: string | null,
		share?: { grantId: string; audienceId: string } | null,
	): string {
		if (typeof supersedeToken === "string" && supersedeToken.length > 0) {
			const existing = this.byToken.get(supersedeToken);
			if (existing && existing.hostname === hostname && existing.generationId === generationId) {
				this.byToken.delete(supersedeToken);
			}
		}
		this.sweep();
		while (this.countForGeneration(generationId) >= this.maxPerGeneration) {
			const stalest = this.oldestForGeneration(generationId);
			if (stalest === null) {
				break; // cannot happen (count > 0 implies a candidate), defensive only
			}
			// An evicted session's *live sockets* are unaffected until they close
			// or the generation retires — eviction removes only the credential, so
			// an open tab keeps streaming while a stale cookie is no longer trusted.
			this.byToken.delete(stalest);
		}
		const token = randomBytes(32).toString("hex");
		this.byToken.set(token, {
			hostname,
			generationId,
			issuedAt: this.now(),
			lastUsedAt: this.now(),
			expiresAt: this.now() + PREVIEW_SESSION_TTL_MS,
			...(share ? { share } : {}),
		});
		return token;
	}

	/**
	 * The ER-02 `validate`, kept as a plain verdict for existing callers. The
	 * share lane needs the binding, so it calls `validateDetailed`.
	 */
	validate(token: string | null, hostname: string, generationId: string): SessionValidationStatus {
		return this.validateDetailed(token, hostname, generationId).status;
	}

	validateDetailed(token: string | null, hostname: string, generationId: string): SessionValidationDetailed {
		if (!token) {
			return { status: "absent" };
		}
		const record = this.byToken.get(token);
		if (!record) {
			return { status: "unknown" };
		}
		if (record.hostname !== hostname) {
			// A cookie from a different preview host. Never validated further, and
			// reported without echoing anything about the other host.
			return { status: "host-mismatch" };
		}
		if (record.generationId !== generationId || this.revokedGenerations.has(generationId)) {
			// Same hostname spelling, different generation: a retired generation's
			// session must not authenticate the next one that reuses the record path.
			this.byToken.delete(token);
			return { status: "unknown" };
		}
		const now = this.now();
		if (now >= record.expiresAt || now - record.lastUsedAt >= PREVIEW_SESSION_IDLE_MS) {
			this.byToken.delete(token);
			return { status: "expired" };
		}
		record.lastUsedAt = now;
		return { status: "ok", share: record.share ?? null };
	}

	/** Sessions that still belong to a live generation. */
	private countForGeneration(generationId: string): number {
		let count = 0;
		for (const record of this.byToken.values()) {
			if (record.generationId === generationId) {
				count += 1;
			}
		}
		return count;
	}

	/** The generation's session least recently used — the eviction candidate. */
	private oldestForGeneration(generationId: string): string | null {
		let oldestToken: string | null = null;
		let oldestUsed = Number.POSITIVE_INFINITY;
		for (const [token, record] of this.byToken) {
			if (record.generationId === generationId && record.lastUsedAt < oldestUsed) {
				oldestToken = token;
				oldestUsed = record.lastUsedAt;
			}
		}
		return oldestToken;
	}

	revokeByGeneration(generationId: string): number {
		let removed = 0;
		for (const [token, record] of Array.from(this.byToken.entries())) {
			if (record.generationId === generationId) {
				this.byToken.delete(token);
				removed += 1;
			}
		}
		this.revokedGenerations.add(generationId);
		this.closeGenerationSockets(generationId);
		return removed;
	}

	revokeByHostnamePredicate(matches: (hostname: string) => boolean): number {
		let removed = 0;
		const generations = new Set<string>();
		for (const [token, record] of Array.from(this.byToken.entries())) {
			if (matches(record.hostname)) {
				this.byToken.delete(token);
				generations.add(record.generationId);
				removed += 1;
			}
		}
		for (const generationId of generations) {
			this.revokedGenerations.add(generationId);
			this.closeGenerationSockets(generationId);
		}
		return removed;
	}

	revokeAll(): number {
		const count = this.byToken.size;
		const generations = new Set(Array.from(this.byToken.values()).map((record) => record.generationId));
		this.byToken.clear();
		this.socketsBySession.clear();
		this.shareSocketsByGrant.clear();
		for (const generationId of generations) {
			this.revokedGenerations.add(generationId);
			this.closeGenerationSockets(generationId);
		}
		return count;
	}

	/**
	 * ER-06: close every live tunnel one share grant ever opened, without
	 * deleting the session records: the gateway's per-request grant check then
	 * answers the next HTTP request with the distinct "revoked" state (instead of
	 * an opaque "session required"), and the expiry sweep drops the records. The
	 * tunnels themselves end now, so a revoked share stops streaming immediately.
	 *
	 * The grant-keyed socket index — not the session records — is the authority
	 * here: a record can be deleted while its tunnel is still open (the join POST
	 * supersedes its own cookie, the per-generation cap evicts the stalest
	 * record, a session expires), and walking `byToken` would miss exactly those
	 * tunnels. Operator sessions of the same generation are untouched.
	 */
	closeShareSocketsByGrant(grantId: string): number {
		const sockets = this.shareSocketsByGrant.get(grantId);
		this.shareSocketsByGrant.delete(grantId);
		if (!sockets || sockets.size === 0) {
			return 0;
		}
		let closed = 0;
		for (const socket of Array.from(sockets)) {
			closed += 1;
			socket.destroy();
		}
		return closed;
	}

	/**
	 * ER-06: the expiry sweep's record lane — drop every share session of one
	 * grant and close its tunnels (grant-keyed, so superseded/evicted/expired
	 * records that left tunnels behind are closed too).
	 */
	dropShareSessionsByGrant(grantId: string): number {
		let removed = 0;
		for (const [token, record] of Array.from(this.byToken.entries())) {
			if (record.share?.grantId === grantId) {
				this.byToken.delete(token);
				this.closeSessionSockets(token);
				removed += 1;
			}
		}
		this.closeShareSocketsByGrant(grantId);
		return removed;
	}

	/** ER-06: grants with live tunnels, for the sweep's orphan-tunnel lane. */
	shareGrantIdsWithSockets(): string[] {
		return Array.from(this.shareSocketsByGrant.keys());
	}

	/** ER-06: the share-session tokens, for the gateway's expiry sweep. */
	listShareSessions(): { token: string; grantId: string }[] {
		const sessions: { token: string; grantId: string }[] = [];
		for (const [token, record] of Array.from(this.byToken.entries())) {
			if (record.share) {
				sessions.push({ token, grantId: record.share.grantId });
			}
		}
		return sessions;
	}

	/** ER-06: drop one session (its credentials and its live tunnels). */
	dropSession(token: string): void {
		this.byToken.delete(token);
		this.closeSessionSockets(token);
	}

	/** Close (and forget) the live upgrade sockets one session token opened. */
	private closeSessionSockets(sessionToken: string): number {
		const sockets = this.socketsBySession.get(sessionToken);
		this.socketsBySession.delete(sessionToken);
		if (!sockets || sockets.size === 0) {
			return 0;
		}
		for (const socket of Array.from(sockets)) {
			socket.destroy();
		}
		return sockets.size;
	}

	// --- live upgrade bookkeeping -------------------------------------------

	/**
	 * Track an admitted upgrade. `sessionToken` (ER-06) is recorded too, so
	 * revoking one share grant can close exactly the sockets its sessions
	 * opened instead of tearing down the generation's other tunnels. A share
	 * session's tunnel is indexed by its *grant* as well, resolved now while the
	 * record is still live, so revoke/expiry closes it even if the record is
	 * superseded, evicted, or expired before the grant ends.
	 */
	trackSocket(generationId: string, socket: Duplex, sessionToken?: string | null): boolean {
		const sockets = this.socketsByGeneration.get(generationId) ?? new Set<Duplex>();
		if (sockets.size >= MAX_LIVE_UPGRADES_PER_GENERATION) {
			return false;
		}
		sockets.add(socket);
		this.socketsByGeneration.set(generationId, sockets);
		const shareGrantId = sessionToken ? (this.byToken.get(sessionToken)?.share?.grantId ?? null) : null;
		if (sessionToken) {
			const sessionSockets = this.socketsBySession.get(sessionToken) ?? new Set<Duplex>();
			sessionSockets.add(socket);
			this.socketsBySession.set(sessionToken, sessionSockets);
		}
		if (shareGrantId !== null) {
			const grantSockets = this.shareSocketsByGrant.get(shareGrantId) ?? new Set<Duplex>();
			grantSockets.add(socket);
			this.shareSocketsByGrant.set(shareGrantId, grantSockets);
		}
		const release = () => {
			this.untrackSocket(generationId, socket, sessionToken, shareGrantId);
		};
		socket.once("close", release);
		socket.once("error", release);
		return true;
	}

	untrackSocket(
		generationId: string,
		socket: Duplex,
		sessionToken?: string | null,
		shareGrantId?: string | null,
	): void {
		const sockets = this.socketsByGeneration.get(generationId);
		if (sockets) {
			sockets.delete(socket);
			if (sockets.size === 0) {
				this.socketsByGeneration.delete(generationId);
			}
		}
		if (sessionToken) {
			const sessionSockets = this.socketsBySession.get(sessionToken);
			if (sessionSockets) {
				sessionSockets.delete(socket);
				if (sessionSockets.size === 0) {
					this.socketsBySession.delete(sessionToken);
				}
			}
		}
		if (shareGrantId) {
			const grantSockets = this.shareSocketsByGrant.get(shareGrantId);
			if (grantSockets) {
				grantSockets.delete(socket);
				if (grantSockets.size === 0) {
					this.shareSocketsByGrant.delete(shareGrantId);
				}
			}
		}
	}

	liveUpgradeCount(generationId: string): number {
		return this.socketsByGeneration.get(generationId)?.size ?? 0;
	}

	closeGenerationSockets(generationId: string): number {
		const sockets = this.socketsByGeneration.get(generationId);
		if (!sockets || sockets.size === 0) {
			this.socketsByGeneration.delete(generationId);
			return 0;
		}
		let closed = 0;
		for (const socket of Array.from(sockets)) {
			closed += 1;
			socket.destroy();
		}
		this.socketsByGeneration.delete(generationId);
		return closed;
	}

	closeAllSockets(): number {
		let closed = 0;
		for (const generationId of Array.from(this.socketsByGeneration.keys())) {
			closed += this.closeGenerationSockets(generationId);
		}
		return closed;
	}

	sweep(): number {
		const now = this.now();
		let removed = 0;
		for (const [token, record] of Array.from(this.byToken.entries())) {
			if (now >= record.expiresAt || now - record.lastUsedAt >= PREVIEW_SESSION_IDLE_MS) {
				this.byToken.delete(token);
				removed += 1;
			}
		}
		return removed;
	}
}
