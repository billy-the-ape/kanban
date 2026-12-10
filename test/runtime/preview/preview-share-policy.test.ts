// ER-06: the administrator network-sharing policy.
//
// The acceptance rules this file exists to protect: sharing is OFF unless every
// prerequisite resolves, every audience binds to a trusted-edge identity with an
// explicit allow-list, and a request that did not cross the configured edge (or
// crosses it with a forged/duplicated identity) is refused.
import { describe, expect, it } from "vitest";

import {
	authenticateShareEdgeRequest,
	findShareAudience,
	isWorkspaceShareEligible,
	PREVIEW_SHARE_INGRESS_TOKEN_HEADER,
	type PreviewSharePolicy,
	resolvePreviewSharePolicy,
	shareEdgeProofHeaderNames,
} from "../../../src/preview/preview-share-policy";

const INGRESS_TOKEN = "ingress-shared-secret-0123456789abcdef";

function envWith(overrides: Record<string, string> = {}): NodeJS.ProcessEnv {
	return {
		KANBAN_PREVIEW_SHARE_ENABLED: "1",
		KANBAN_PREVIEW_SHARE_PROJECTS: "/repo/alpha,ws-beta",
		KANBAN_PREVIEW_SHARE_AUDIENCES: JSON.stringify([
			{
				id: "tailnet",
				label: "Tailnet members",
				network: "tailnet",
				identityHeader: "x-tailnet-user",
				allowedIdentities: ["alice@example.com", "bob@example.com"],
			},
			{
				id: "wan-staging",
				label: "Staging WAN",
				network: "wan",
				identityHeader: "x-sso-group",
				allowedIdentities: ["preview-reviewers"],
			},
		]),
		KANBAN_PREVIEW_SHARE_INGRESS_TOKEN: INGRESS_TOKEN,
		...overrides,
	};
}

function enabledPolicy(overrides: Record<string, string> = {}): PreviewSharePolicy {
	const policy = resolvePreviewSharePolicy(envWith(overrides));
	if (!policy.enabled) {
		throw new Error(`expected an enabled policy: ${policy.disabledReason}`);
	}
	return policy;
}

describe("resolvePreviewSharePolicy", () => {
	it("is off by default, with a reason that says how to turn it on", () => {
		const policy = resolvePreviewSharePolicy({});
		expect(policy.enabled).toBe(false);
		expect(policy.disabledReason).toContain("KANBAN_PREVIEW_SHARE_ENABLED");
		expect(policy.audiences).toEqual([]);
		expect(policy.ingressToken).toBeNull();
	});

	it("enables when every prerequisite resolves", () => {
		const policy = enabledPolicy();
		expect(policy.enabled).toBe(true);
		expect(policy.disabledReason).toBeNull();
		expect(policy.projects).toEqual(["/repo/alpha", "ws-beta"]);
		expect(policy.audiences.map((audience) => audience.id)).toEqual(["tailnet", "wan-staging"]);
		expect(policy.maxGrantLifetimeMs).toBe(24 * 60 * 60 * 1000);
	});

	it("fails closed on a missing project list, audiences, or ingress secret", () => {
		const noProjects = resolvePreviewSharePolicy(envWith({ KANBAN_PREVIEW_SHARE_PROJECTS: "" }));
		expect(noProjects.enabled).toBe(false);
		expect(noProjects.disabledReason).toContain("KANBAN_PREVIEW_SHARE_PROJECTS");

		const noAudiences = resolvePreviewSharePolicy(envWith({ KANBAN_PREVIEW_SHARE_AUDIENCES: "" }));
		expect(noAudiences.enabled).toBe(false);
		expect(noAudiences.disabledReason).toContain("KANBAN_PREVIEW_SHARE_AUDIENCES");

		const shortToken = resolvePreviewSharePolicy(envWith({ KANBAN_PREVIEW_SHARE_INGRESS_TOKEN: "short" }));
		expect(shortToken.enabled).toBe(false);
		expect(shortToken.disabledReason).toContain("KANBAN_PREVIEW_SHARE_INGRESS_TOKEN");
	});

	it("refuses an audience without an identity header or with an empty allow-list", () => {
		const noHeader = resolvePreviewSharePolicy(
			envWith({
				KANBAN_PREVIEW_SHARE_AUDIENCES: JSON.stringify([
					{ id: "lan", label: "LAN", network: "lan", allowedIdentities: ["someone"] },
				]),
			}),
		);
		expect(noHeader.enabled).toBe(false);
		expect(noHeader.disabledReason).toContain("identityHeader");

		const emptyIdentities = resolvePreviewSharePolicy(
			envWith({
				KANBAN_PREVIEW_SHARE_AUDIENCES: JSON.stringify([
					{ id: "lan", label: "LAN", network: "lan", identityHeader: "x-lan-user", allowedIdentities: [] },
				]),
			}),
		);
		expect(emptyIdentities.enabled).toBe(false);
		expect(emptyIdentities.disabledReason).toContain("allowedIdentities");
	});

	it("refuses identity headers that collide with gateway/proxy-owned names", () => {
		for (const header of ["cookie", "host", "origin", PREVIEW_SHARE_INGRESS_TOKEN_HEADER]) {
			const policy = resolvePreviewSharePolicy(
				envWith({
					KANBAN_PREVIEW_SHARE_AUDIENCES: JSON.stringify([
						{ id: "lan", label: "LAN", network: "lan", identityHeader: header, allowedIdentities: ["x"] },
					]),
				}),
			);
			expect(policy.enabled, `header ${header} should be refused`).toBe(false);
		}
	});

	it("accepts project paths with spaces or non-ASCII characters, and rejects control characters", () => {
		// A space or a non-ASCII character in a workspace path is a legal directory
		// name; refusing it disabled sharing for the whole runtime with a misleading
		// "control characters" reason (ER-06 review).
		const spaced = resolvePreviewSharePolicy(
			envWith({ KANBAN_PREVIEW_SHARE_PROJECTS: "/home/me/My Projects/app,/home/café/répo" }),
		);
		expect(spaced.enabled).toBe(true);
		expect(spaced.projects).toEqual(["/home/me/My Projects/app", "/home/café/répo"]);

		const controlled = resolvePreviewSharePolicy(
			envWith({ KANBAN_PREVIEW_SHARE_PROJECTS: "/repo\u0007/alarm" }),
		);
		expect(controlled.enabled).toBe(false);
		expect(controlled.disabledReason).toContain("control characters");
	});

	it("refuses duplicate audience ids and a lifetime above the maximum", () => {
		const duplicates = resolvePreviewSharePolicy(
			envWith({
				KANBAN_PREVIEW_SHARE_AUDIENCES: JSON.stringify([
					{ id: "lan", label: "One", network: "lan", identityHeader: "x-a", allowedIdentities: ["x"] },
					{ id: "lan", label: "Two", network: "lan", identityHeader: "x-b", allowedIdentities: ["y"] },
				]),
			}),
		);
		expect(duplicates.enabled).toBe(false);
		expect(duplicates.disabledReason).toContain("more than once");

		const hugeLifetime = resolvePreviewSharePolicy(envWith({ KANBAN_PREVIEW_SHARE_MAX_GRANT_MS: "99999999999" }));
		expect(hugeLifetime.enabled).toBe(false);
		expect(hugeLifetime.disabledReason).toContain("KANBAN_PREVIEW_SHARE_MAX_GRANT_MS");
	});
});

describe("isWorkspaceShareEligible", () => {
	it("matches a workspace id or an absolute workspace path exactly", () => {
		const policy = enabledPolicy();
		expect(isWorkspaceShareEligible(policy, { workspaceId: "ws-beta" })).toBe(true);
		expect(isWorkspaceShareEligible(policy, { workspaceId: "other", workspacePath: "/repo/alpha" })).toBe(true);
		expect(isWorkspaceShareEligible(policy, { workspaceId: "other", workspacePath: "/repo/beta" })).toBe(false);
		// A near-miss path is a refusal, not a guess.
		expect(isWorkspaceShareEligible(policy, { workspaceId: "other", workspacePath: "/repo/alpha/" })).toBe(false);
	});

	it("never matches when sharing is disabled", () => {
		const policy = resolvePreviewSharePolicy({});
		expect(isWorkspaceShareEligible(policy, { workspaceId: "ws-beta" })).toBe(false);
	});
});

describe("findShareAudience", () => {
	it("finds configured audiences and trims the lookup id", () => {
		const policy = enabledPolicy();
		expect(findShareAudience(policy, " tailnet ")?.network).toBe("tailnet");
		expect(findShareAudience(policy, "nope")).toBeNull();
	});
});

describe("authenticateShareEdgeRequest", () => {
	const policy = enabledPolicy();
	const audience = findShareAudience(policy, "tailnet");
	if (!audience) {
		throw new Error("fixture audience missing");
	}

	// A const arrow (not a hoisted function declaration) so TypeScript keeps the
	// non-null narrowing of `audience` inside it.
	const edgeHeaders = (identity: string | string[], token: string | null = INGRESS_TOKEN): Record<string, string> => {
		const headers: Record<string, string> = {};
		if (token !== null) {
			headers[PREVIEW_SHARE_INGRESS_TOKEN_HEADER] = token;
		}
		if (Array.isArray(identity)) {
			// Node joins duplicate headers with ", " — what the gateway actually sees.
			headers[audience.identityHeader] = identity.join(", ");
		} else {
			headers[audience.identityHeader] = identity;
		}
		return headers;
	};

	it("admits a request that crossed the edge with an allowed identity", () => {
		expect(authenticateShareEdgeRequest(policy, audience, edgeHeaders("alice@example.com")).ok).toBe(true);
	});

	it("refuses a request that never crossed the edge, even with a forged identity", () => {
		// The defensive case from the plan: direct gateway ingress with a forged
		// identity header and no ingress proof.
		const result = authenticateShareEdgeRequest(policy, audience, { [audience.identityHeader]: "alice@example.com" });
		expect(result).toEqual({ ok: false, reason: "missing-edge-proof" });
	});

	it("refuses a wrong or missing ingress token", () => {
		expect(authenticateShareEdgeRequest(policy, audience, edgeHeaders("alice@example.com", "wrong-token"))).toEqual({
			ok: false,
			reason: "bad-edge-proof",
		});
		expect(authenticateShareEdgeRequest(policy, audience, edgeHeaders("alice@example.com", null))).toEqual({
			ok: false,
			reason: "missing-edge-proof",
		});
	});

	it("refuses an identity outside the audience's allow-list", () => {
		expect(authenticateShareEdgeRequest(policy, audience, edgeHeaders("mallory@example.com"))).toEqual({
			ok: false,
			reason: "identity-not-allowed",
		});
	});

	it("refuses an ambiguous (duplicated) identity header instead of guessing", () => {
		expect(
			authenticateShareEdgeRequest(policy, audience, edgeHeaders(["alice@example.com", "mallory@example.com"])),
		).toEqual({ ok: false, reason: "bad-edge-proof" });
	});
});

describe("shareEdgeProofHeaderNames", () => {
	it("lists every audience identity header plus the ingress token header", () => {
		const policy = enabledPolicy();
		const names = shareEdgeProofHeaderNames(policy);
		expect(names).toContain("x-tailnet-user");
		expect(names).toContain("x-sso-group");
		expect(names).toContain(PREVIEW_SHARE_INGRESS_TOKEN_HEADER);
	});
});
