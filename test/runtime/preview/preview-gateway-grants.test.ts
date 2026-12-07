// ER-02: bootstrap grants are single-use, short-lived, and bound.
//
// The grant is the only credential a browser ever holds before it has a preview
// session, so the whole point of this store is what it refuses: replay of a used
// token, redemption after expiry, redemption at a host other than the one the
// grant was minted for, and redemption after the generation or the access policy
// moved on. Every one of those attempts *consumes* the token as well — an
// attacker probing grants cannot leave them alive.
import { describe, expect, it, vi } from "vitest";

import {
	isSafeInternalRedirectPath,
	normalizePurposePath,
	PreviewGatewayGrants,
} from "../../../src/preview/preview-gateway-grants";

function store(nowValue = 1_000_000) {
	const now = vi.fn(() => nowValue);
	return {
		now,
		value: () => nowValue,
		set: (value: number) => {
			nowValue = value;
		},
		grants: new PreviewGatewayGrants(now),
	};
}

const HOST = "abc123.preview.example.ts.net";

describe("PreviewGatewayGrants", () => {
	it("redeems once, at the issued host, within the TTL", () => {
		const { grants } = store();
		const issued = grants.issue({ hostname: HOST, generationId: "gen-1", policy: "local-bypass" });
		expect(issued.token).toMatch(/^[0-9a-f]{64}$/);
		expect(grants.redeem({ token: issued.token, hostname: HOST, currentPolicy: "local-bypass" })).toMatchObject({
			ok: true,
			generationId: "gen-1",
		});
	});

	it("consumes a replayed grant and reports it as already used", () => {
		const { grants } = store();
		const issued = grants.issue({ hostname: HOST, generationId: "gen-1", policy: "local-bypass" });
		grants.redeem({ token: issued.token, hostname: HOST, currentPolicy: "local-bypass" });
		const replay = grants.redeem({ token: issued.token, hostname: HOST, currentPolicy: "local-bypass" });
		expect(replay).toEqual({ ok: false, reason: "consumed" });
	});

	it("burns a grant even when redemption fails for another reason", () => {
		const { grants } = store();
		const issued = grants.issue({ hostname: HOST, generationId: "gen-1", policy: "local-bypass" });
		expect(
			grants.redeem({
				token: issued.token,
				hostname: "other.preview.example.ts.net",
				currentPolicy: "local-bypass",
			}),
		).toEqual({ ok: false, reason: "host-mismatch" });
		// The wrong-host attempt removed the record; a correct retry must not work.
		expect(grants.redeem({ token: issued.token, hostname: HOST, currentPolicy: "local-bypass" }).ok).toBe(false);
		expect(grants.outstanding).toBe(0);
	});

	it("expires on its own clock and burns the expired grant", () => {
		const clock = store();
		const issued = clock.grants.issue({ hostname: HOST, generationId: "gen-1", policy: "local-bypass", ttlMs: 10 });
		clock.set(1_000_100);
		expect(clock.grants.redeem({ token: issued.token, hostname: HOST, currentPolicy: "local-bypass" })).toEqual({
			ok: false,
			reason: "expired",
		});
		expect(clock.grants.outstanding).toBe(0);
	});

	it("refuses a grant issued under a different access policy, except the internal lane", () => {
		const { grants } = store();
		const boardGrant = grants.issue({ hostname: HOST, generationId: "gen-1", policy: "board-session" });
		expect(grants.redeem({ token: boardGrant.token, hostname: HOST, currentPolicy: "local-bypass" })).toEqual({
			ok: false,
			reason: "policy-changed",
		});
		const internal = grants.issue({ hostname: HOST, generationId: "gen-1", policy: "internal" });
		expect(grants.redeem({ token: internal.token, hostname: HOST, currentPolicy: "local-bypass" }).ok).toBe(true);
	});

	it("revokes outstanding grants when a generation is stopped or restarted", () => {
		const { grants } = store();
		grants.issue({ hostname: HOST, generationId: "gen-1", policy: "local-bypass" });
		grants.issue({ hostname: "x.preview.example.ts.net", generationId: "gen-2", policy: "local-bypass" });
		expect(grants.revokeByGeneration("gen-1")).toBe(1);
		expect(grants.outstanding).toBe(1);
	});

	it("refuses to mint past its bound and says so instead of evicting others", () => {
		const grants = new PreviewGatewayGrants(() => 1, 2);
		grants.issue({ hostname: HOST, generationId: "gen-1", policy: "local-bypass" });
		grants.issue({ hostname: HOST, generationId: "gen-1", policy: "local-bypass" });
		expect(() => grants.issue({ hostname: HOST, generationId: "gen-1", policy: "local-bypass" })).toThrow(
			/outstanding/,
		);
	});

	it("treats an unknown or empty token as unknown, never as redeemable", () => {
		const { grants } = store();
		expect(grants.redeem({ token: null, hostname: HOST, currentPolicy: "local-bypass" })).toEqual({
			ok: false,
			reason: "unknown",
		});
		expect(grants.redeem({ token: "", hostname: HOST, currentPolicy: "local-bypass" }).ok).toBe(false);
		expect(grants.redeem({ token: "f".repeat(64), hostname: HOST, currentPolicy: "local-bypass" })).toEqual({
			ok: false,
			reason: "unknown",
		});
	});
});

describe("post-bootstrap destinations", () => {
	it("keeps only root-relative paths and refuses the open-redirect spellings", () => {
		expect(isSafeInternalRedirectPath("/deep/report")).toBe(true);
		expect(isSafeInternalRedirectPath("/?query=1")).toBe(true);
		expect(isSafeInternalRedirectPath("//evil.example.com")).toBe(false);
		expect(isSafeInternalRedirectPath("\\\\evil.example.com")).toBe(false);
		expect(isSafeInternalRedirectPath("https://evil.example.com/")).toBe(false);
		expect(isSafeInternalRedirectPath("")).toBe(false);
		expect(normalizePurposePath("//evil.example.com")).toBe("/");
		expect(normalizePurposePath("/deep/report")).toBe("/deep/report");
	});
});
