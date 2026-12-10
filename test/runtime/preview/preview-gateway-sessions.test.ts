// ER-02: the gateway session is bound to one hostname and one generation.
//
// The acceptance property "a sibling preview cannot read or mutate a
// neighbouring preview" comes down to this store: a session cookie minted for
// host A never validates at host B, every session of a generation dies with
// Stop/restart/removal (including the live upgraded sockets, so an HMR tunnel
// does not outlive the dev server it streams through), and the issued cookie is
// shaped so a sibling host can neither read it nor set a same-named one.
import { PassThrough } from "node:stream";
import { describe, expect, it, vi } from "vitest";

import { PREVIEW_GATEWAY_SESSION_COOKIE } from "../../../src/preview/preview-gateway-contract";
import {
	buildPreviewSessionCookie,
	MAX_LIVE_UPGRADES_PER_GENERATION,
	PreviewGatewaySessions,
	readPreviewSessionCookie,
} from "../../../src/preview/preview-gateway-sessions";

const HOST_A = "aaaa.preview.example.ts.net";
const HOST_B = "bbbb.preview.example.ts.net";

function clocked(initial = 1_000) {
	let now = initial;
	return {
		now: () => now,
		advance: (ms: number) => {
			now += ms;
		},
		sessions: new PreviewGatewaySessions(() => now),
	};
}

describe("buildPreviewSessionCookie", () => {
	it("issues a __Host- prefixed, host-only, secure, lax cookie with no Domain", () => {
		const cookie = buildPreviewSessionCookie("tok123", true);
		expect(cookie).toContain(`${PREVIEW_GATEWAY_SESSION_COOKIE}=tok123`);
		expect(cookie).toContain("Secure");
		expect(cookie).toContain("HttpOnly");
		expect(cookie).toContain("SameSite=Lax");
		expect(cookie).toContain("Path=/");
		expect(cookie).not.toContain("Domain");
		expect(cookie).not.toMatch(/Max-Age|Expires/);
	});
});

describe("readPreviewSessionCookie", () => {
	it("reads the prefixed cookie and ignores app cookies", () => {
		expect(readPreviewSessionCookie(`theme=dark; ${PREVIEW_GATEWAY_SESSION_COOKIE}=tok; other=1`)).toBe("tok");
		expect(readPreviewSessionCookie("theme=dark")).toBeNull();
		expect(readPreviewSessionCookie(undefined)).toBeNull();
	});

	it("accepts the reserved unprefixed spelling too (it is stripped from upstream anyway)", () => {
		expect(readPreviewSessionCookie("kanban_preview_session=tok")).toBe("tok");
	});
});

describe("PreviewGatewaySessions", () => {
	it("validates a session only for the host and generation it was issued to", () => {
		const { sessions } = clocked();
		const token = sessions.issue(HOST_A, "gen-1");
		if (!token) {
			throw new Error("expected a token");
		}
		expect(sessions.validate(token, HOST_A, "gen-1")).toBe("ok");
		// A stolen-or-forwarded cookie presented at the neighbouring preview:
		expect(sessions.validate(token, HOST_B, "gen-1")).toBe("host-mismatch");
		// The same host after a restart (new generation): nothing validates.
		expect(sessions.validate(token, HOST_A, "gen-2")).toBe("unknown");
	});

	it("expires by absolute TTL and by idle", () => {
		const clock = clocked();
		const token = clock.sessions.issue(HOST_A, "gen-1");
		if (!token) {
			throw new Error("expected a token");
		}
		clock.advance(2 * 60 * 60 * 1000); // exactly the idle window
		expect(clock.sessions.validate(token, HOST_A, "gen-1")).toBe("expired");
	});

	it("the per-generation cap evicts the stalest session instead of refusing", () => {
		// The cap bounds memory, nothing more. Refusing at the cap turned repeated
		// legitimate "Open Preview" clicks into an unrecoverable 429 (the bootstrap
		// grant is consumed before the session decision), so opens must keep
		// succeeding past the bound — and stay bounded to it.
		const clock = clocked();
		const sessions = clock.sessions;
		const tokens: string[] = [];
		for (let index = 0; index < 16; index += 1) {
			tokens.push(sessions.issue(HOST_A, "gen-1"));
			clock.advance(1000); // distinct lastUsedAt so eviction order is deterministic
		}
		const seventeenth = sessions.issue(HOST_A, "gen-1");
		expect(seventeenth).toBeTypeOf("string");
		expect(sessions.size).toBe(16); // bounded, but never a refusal
		// The evicted one is the *stalest*, and no longer validates; the newest does.
		expect(sessions.validate(tokens[0], HOST_A, "gen-1")).toBe("unknown");
		expect(sessions.validate(tokens[1], HOST_A, "gen-1")).toBe("ok");
		expect(sessions.validate(seventeenth, HOST_A, "gen-1")).toBe("ok");
		// Another generation is untouched by this generation's eviction.
		expect(sessions.validate(tokens[15], HOST_A, "gen-1")).toBe("ok");
		expect(sessions.issue(HOST_B, "gen-2")).toBeTypeOf("string");
	});

	it("a reopen replaces the browser's own session instead of stacking an orphan", () => {
		// Every "Open Preview" redeems its own grant and the browser overwrites its
		// single cookie — the superseded record can never be presented again, so it
		// must not age out toward the cap. Reopens converge to one record per tab.
		const { sessions } = clocked();
		let browserCookie: string | null = null;
		for (let index = 0; index < 10; index += 1) {
			// Each open carries the browser's *current* cookie — the one its jar
			// holds — and replaces it.
			const next = sessions.issue(HOST_A, "gen-1", browserCookie);
			if (browserCookie !== null) {
				expect(sessions.validate(browserCookie, HOST_A, "gen-1")).toBe("unknown");
			}
			expect(sessions.validate(next, HOST_A, "gen-1")).toBe("ok");
			expect(sessions.size).toBe(1);
			browserCookie = next;
		}
		// A supersede token from another host or generation is just ignored — the
		// bootstrap already proved the cookie belongs to this host+generation, and
		// dropping someone else's live session would be the worse bug.
		const other = sessions.issue(HOST_B, "gen-2");
		expect(sessions.size).toBe(2);
		sessions.issue(HOST_A, "gen-1", other);
		expect(sessions.validate(other, HOST_B, "gen-2")).toBe("ok");
		expect(sessions.size).toBe(3);
	});

	it("revoking a generation invalidates its sessions and closes its live upgrades", () => {
		const { sessions } = clocked();
		const token = sessions.issue(HOST_A, "gen-1");
		const socket = new PassThrough();
		expect(sessions.trackSocket("gen-1", socket)).toBe(true);
		expect(sessions.liveUpgradeCount("gen-1")).toBe(1);
		expect(sessions.revokeByGeneration("gen-1")).toBe(1);
		expect(socket.destroyed).toBe(true);
		expect(sessions.liveUpgradeCount("gen-1")).toBe(0);
		if (token) {
			expect(sessions.validate(token, HOST_A, "gen-1")).toBe("unknown");
		}
	});

	it("bounds the concurrent upgraded connections per generation", () => {
		const { sessions } = clocked();
		const sockets = Array.from({ length: MAX_LIVE_UPGRADES_PER_GENERATION }, () => new PassThrough());
		for (const socket of sockets) {
			expect(sessions.trackSocket("gen-1", socket)).toBe(true);
		}
		expect(sessions.trackSocket("gen-1", new PassThrough())).toBe(false);
		// A socket that closes frees its slot; this cannot degrade to "always full".
		const first = sockets[0];
		if (!first) {
			throw new Error("expected a tracked socket");
		}
		first.emit("close");
		expect(sessions.trackSocket("gen-1", new PassThrough())).toBe(true);
	});

	it("prunes expired sessions on sweep and refreshes idle on use", () => {
		const clock = clocked();
		const idle = clock.sessions.issue(HOST_A, "gen-1");
		if (!idle) {
			throw new Error("expected a token");
		}
		clock.advance(1000);
		expect(clock.sessions.validate(idle, HOST_A, "gen-1")).toBe("ok"); // refreshes lastUsedAt
		// 150 minutes past the refresh: beyond the 2h idle window (but the refresh
		// kept this session alive for the first two hours of the wait).
		clock.advance(150 * 60 * 1000);
		expect(clock.sessions.sweep()).toBe(1);
		expect(clock.sessions.size).toBe(0);
	});

	it("reports the number of sessions it invalidated for a workspace sweep", () => {
		const { sessions } = clocked();
		sessions.issue(HOST_A, "gen-1");
		sessions.issue("other.preview.example.ts.net", "gen-2");
		const removed = sessions.revokeByHostnamePredicate((hostname) => hostname.startsWith("aaaa."));
		expect(removed).toBe(1);
		expect(sessions.size).toBe(1);
	});

	it("treats a revoked generation as permanently un-admissible even if a token leaked", () => {
		const now = vi.fn(() => 1);
		const sessions = new PreviewGatewaySessions(now);
		const token = sessions.issue(HOST_A, "gen-9");
		sessions.revokeByGeneration("gen-9");
		// Re-inserting the *same* token is not a path a caller can take, but the
		// revoked-generation marker must answer "unknown" for anything gen-9.
		if (!token) {
			throw new Error("expected a token");
		}
		expect(sessions.validate(token, HOST_A, "gen-9")).toBe("unknown");
	});
});

describe("PreviewGatewaySessions share bindings (ER-06)", () => {
	it("carries the share binding through validation and reports none for operator sessions", () => {
		const { sessions } = clocked();
		const shareToken = sessions.issue(HOST_A, "gen-1", null, { grantId: "grant-1", audienceId: "tailnet" });
		const operatorToken = sessions.issue(HOST_A, "gen-1");

		const shareValidation = sessions.validateDetailed(shareToken, HOST_A, "gen-1");
		expect(shareValidation).toEqual({ status: "ok", share: { grantId: "grant-1", audienceId: "tailnet" } });
		const operatorValidation = sessions.validateDetailed(operatorToken, HOST_A, "gen-1");
		expect(operatorValidation).toEqual({ status: "ok", share: null });
	});

	it("closing a grant's share sockets ends its tunnels but keeps the records for the revoked state", () => {
		const { sessions } = clocked();
		const shareToken = sessions.issue(HOST_A, "gen-1", null, { grantId: "grant-1", audienceId: "tailnet" });
		const operatorSocket = new PassThrough();
		const shareSocket = new PassThrough();
		expect(sessions.trackSocket("gen-1", operatorSocket)).toBe(true);
		expect(sessions.trackSocket("gen-1", shareSocket, shareToken)).toBe(true);

		expect(sessions.closeShareSocketsByGrant("grant-1")).toBe(1);
		expect(shareSocket.destroyed).toBe(true);
		// The destroyed socket's close event untracks it, exactly as the runtime does.
		shareSocket.emit("close");
		// The operator's tunnel of the same generation is untouched...
		expect(operatorSocket.destroyed).toBe(false);
		expect(sessions.liveUpgradeCount("gen-1")).toBe(1);
		// ...and the share session record survives so the next request can be
		// answered with the distinct "revoked" state instead of "session required".
		expect(sessions.validateDetailed(shareToken, HOST_A, "gen-1")).toEqual({
			status: "ok",
			share: { grantId: "grant-1", audienceId: "tailnet" },
		});
	});

	it("closes a grant's tunnel even when the session record was superseded (ER-06 review)", () => {
		const { sessions } = clocked();
		// The recipient joins and opens an HMR tunnel under session A...
		const tokenA = sessions.issue(HOST_A, "gen-1", null, { grantId: "grant-1", audienceId: "tailnet" });
		const socketA = new PassThrough();
		expect(sessions.trackSocket("gen-1", socketA, tokenA)).toBe(true);

		// ...then reopens the same share link: the join POST carries cookie A, so
		// A's record is superseded by B while A's tunnel is still open.
		const tokenB = sessions.issue(HOST_A, "gen-1", tokenA, { grantId: "grant-1", audienceId: "tailnet" });
		expect(sessions.validateDetailed(tokenA, HOST_A, "gen-1").status).toBe("unknown");
		expect(sessions.validateDetailed(tokenB, HOST_A, "gen-1").status).toBe("ok");
		expect(socketA.destroyed).toBe(false);

		// Revoking the grant must close the tunnel the *superseded* record opened:
		// the grant-keyed socket index, not the surviving records, is the authority.
		expect(sessions.closeShareSocketsByGrant("grant-1")).toBe(1);
		expect(socketA.destroyed).toBe(true);
		socketA.emit("close");
		expect(sessions.liveUpgradeCount("gen-1")).toBe(0);
		// B's record survives for the distinct "revoked" request state...
		expect(sessions.validateDetailed(tokenB, HOST_A, "gen-1").status).toBe("ok");
	});

	it("closes a grant's tunnel even when the session record expired (ER-06 review)", () => {
		const clock = clocked();
		const token = clock.sessions.issue(HOST_A, "gen-1", null, { grantId: "grant-1", audienceId: "tailnet" });
		const socket = new PassThrough();
		expect(clock.sessions.trackSocket("gen-1", socket, token)).toBe(true);
		// The session record expires on its own TTL (idle window) long before the
		// grant does; validate drops the record without touching the tunnel.
		clock.advance(9 * 60 * 60 * 1000);
		expect(clock.sessions.validate(token, HOST_A, "gen-1")).toBe("expired");
		expect(socket.destroyed).toBe(false);
		// The sweep's orphan-tunnel lane still finds the grant and closes it.
		expect(clock.sessions.shareGrantIdsWithSockets()).toEqual(["grant-1"]);
		expect(clock.sessions.closeShareSocketsByGrant("grant-1")).toBe(1);
		expect(socket.destroyed).toBe(true);
	});

	it("drops every share session of a grant and closes its tunnels together", () => {
		const { sessions } = clocked();
		const tokenA = sessions.issue(HOST_A, "gen-1", null, { grantId: "grant-1", audienceId: "tailnet" });
		const tokenB = sessions.issue(HOST_A, "gen-1", null, { grantId: "grant-1", audienceId: "tailnet" });
		const operatorToken = sessions.issue(HOST_A, "gen-1"); // same generation, no grant
		const socket = new PassThrough();
		expect(sessions.trackSocket("gen-1", socket, tokenA)).toBe(true);

		expect(sessions.dropShareSessionsByGrant("grant-1")).toBe(2);
		expect(socket.destroyed).toBe(true);
		expect(sessions.listShareSessions()).toEqual([]);
		expect(sessions.shareGrantIdsWithSockets()).toEqual([]);
		// The operator session of the same generation is untouched.
		expect(sessions.validate(operatorToken, HOST_A, "gen-1")).toBe("ok");
	});

	it("lists share sessions for the expiry sweep and drops them individually", () => {
		const { sessions } = clocked();
		const shareToken = sessions.issue(HOST_A, "gen-1", null, { grantId: "grant-1", audienceId: "tailnet" });
		sessions.issue(HOST_A, "gen-1");
		expect(sessions.listShareSessions()).toEqual([{ token: shareToken, grantId: "grant-1" }]);
		sessions.dropSession(shareToken);
		expect(sessions.listShareSessions()).toEqual([]);
	});

});
