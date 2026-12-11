// ER-06: the tRPC boundary for network sharing.
//
// The rules this file exists to protect: the share procedures are scoped reads
// and explicit mutations (a read never shares anything), the WAN gate reads the
// *project* profile and vouches for the approval only when the profile says so,
// and every refusal arrives with the runtime's own reason. The gateway-side
// enforcement lives in preview-share.integration.test.ts; this suite drives the
// boundary with a recording fake bridge.
import { describe, expect, it } from "vitest";

import type { RuntimePreviewProfile } from "../../../src/core/api-contract";
import type { PreviewShareBridge, PreviewShareGrantView } from "../../../src/preview/preview-gateway-contract";
import { getDefaultPreviewProfile } from "../../../src/preview/preview-profile";
import type { PreviewServiceScope } from "../../../src/preview/preview-registry";
import { createPreviewApi, createPreviewApiDependencies, type PreviewApi } from "../../../src/trpc/preview-api";

const WORKSPACE_ID = "ws-share-api";
const scope: PreviewServiceScope = { workspaceId: WORKSPACE_ID, workspacePath: "/repo/share-api" };

interface RecordingShareBridge extends PreviewShareBridge {
	calls: { method: string; input?: unknown }[];
	shareEnabled: boolean;
	eligible: boolean;
	grants: PreviewShareGrantView[];
	revokeResult: { revoked: boolean; reason: string | null };
	createResult: { ok: true; shareId: string; url: string; expiresAt: number } | { ok: false; reason: string };
}

function makeBridge(overrides: Partial<RecordingShareBridge> = {}): RecordingShareBridge {
	const bridge: RecordingShareBridge = {
		calls: [],
		eligible: true,
		grants: [],
		revokeResult: { revoked: true, reason: null },
		createResult: { ok: true, shareId: "share-1", url: "https://abc.preview.test/__kanban/share#tok", expiresAt: 42 },
		get shareEnabled() {
			return overrides.shareEnabled ?? true;
		},
		shareDisabledReason: () => (overrides.shareEnabled === false ? "sharing is off" : null),
		sharePolicySummary: () => ({
			audiences: [
				{ id: "tailnet", label: "Tailnet members", network: "tailnet" },
				{ id: "wan-staging", label: "Staging WAN", network: "wan" },
			],
			maxGrantLifetimeMs: 86_400_000,
		}),
		isProjectShareEligible: (workspaceId) => {
			bridge.calls.push({ method: "isProjectShareEligible", input: { workspaceId } });
			return overrides.eligible ?? true;
		},
		createShareGrant: async (input) => {
			bridge.calls.push({ method: "createShareGrant", input });
			return bridge.createResult;
		},
		listShareGrants: (workspaceId, taskId) => {
			bridge.calls.push({ method: "listShareGrants", input: { workspaceId, taskId } });
			return bridge.grants;
		},
		revokeShareGrant: (workspaceId, taskId, shareId) => {
			bridge.calls.push({ method: "revokeShareGrant", input: { workspaceId, taskId, shareId } });
			return bridge.revokeResult;
		},
	};
	return bridge;
}

function apiWith(bridge: PreviewShareBridge | null, profile: RuntimePreviewProfile | null): PreviewApi {
	return createPreviewApi({
		...createPreviewApiDependencies(() => undefined),
		getShareBridge: () => bridge,
		loadProjectProfile: async () => profile,
	});
}

const approvedProfile: RuntimePreviewProfile = { ...getDefaultPreviewProfile(), enabled: true, shareSafeForWan: true };
const privateProfile: RuntimePreviewProfile = { ...getDefaultPreviewProfile(), enabled: true, shareSafeForWan: false };

describe("preview share api", () => {
	it("reports sharing off with a reason when no gateway or bridge exists", async () => {
		const api = apiWith(null, privateProfile);
		const policy = await api.getSharePolicy(scope);
		expect(policy).toMatchObject({ ok: true, enabled: false, audiences: [] });
		expect(policy.reason).toContain("no preview gateway");
	});

	it("reports the audiences and eligibility for an enabled policy", async () => {
		const api = apiWith(makeBridge(), privateProfile);
		const policy = await api.getSharePolicy(scope);
		expect(policy.enabled).toBe(true);
		expect(policy.reason).toBeNull();
		expect(policy.audiences.map((audience) => audience.id)).toEqual(["tailnet", "wan-staging"]);
		expect(policy.maxGrantLifetimeMs).toBe(86_400_000);
	});

	it("reports an ineligible project as not enabled, with the reason", async () => {
		const api = apiWith(makeBridge({ eligible: false }), privateProfile);
		const policy = await api.getSharePolicy(scope);
		expect(policy.enabled).toBe(false);
		expect(policy.reason).toContain("allowlist");
		// Audiences still list: the operator can see what exists even when this
		// project is not on it.
		expect(policy.audiences.length).toBe(2);
	});

	it("vouches for WAN sharing only when the project profile approves it", async () => {
		const bridge = makeBridge();
		// The fake gateway refuses unapproved WAN, exactly like the real one.
		bridge.createResult = {
			ok: false,
			reason:
				"WAN sharing requires a preview profile with explicitly approved share-safe exposure (shareSafeForWan).",
		};
		const api = apiWith(bridge, privateProfile);
		const refused = await api.shareEnvironment(scope, {
			taskId: "task-1",
			audienceId: "wan-staging",
			lifetimeMs: 3600_000,
		});
		expect(refused.ok).toBe(false);
		expect(refused.reason).toContain("share-safe");
		const firstCall = bridge.calls.find((call) => call.method === "createShareGrant")?.input as {
			wanProfileApproved: boolean;
		};
		expect(firstCall.wanProfileApproved).toBe(false);

		// With the approval on the profile, the vouch flips to true.
		bridge.createResult = { ok: true, shareId: "share-1", url: "https://x/__kanban/share#t", expiresAt: 7 };
		const approvedApi = apiWith(bridge, approvedProfile);
		const approved = await approvedApi.shareEnvironment(scope, {
			taskId: "task-1",
			audienceId: "wan-staging",
			lifetimeMs: 3600_000,
		});
		expect(approved.ok).toBe(true);
		const wanInputs = bridge.calls
			.filter((call) => call.method === "createShareGrant")
			.map((call) => call.input as { wanProfileApproved: boolean; audienceId: string });
		expect(wanInputs[wanInputs.length - 1]).toMatchObject({ audienceId: "wan-staging", wanProfileApproved: true });
	});

	it("does not read the project profile for private audiences", async () => {
		let reads = 0;
		const api = createPreviewApi({
			...createPreviewApiDependencies(() => undefined),
			getShareBridge: () => makeBridge(),
			loadProjectProfile: async () => {
				reads += 1;
				return privateProfile;
			},
		});
		await api.shareEnvironment(scope, { taskId: "task-1", audienceId: "tailnet", lifetimeMs: 3600_000 });
		expect(reads).toBe(0);
	});

	it("refuses a share when the gateway has sharing disabled", async () => {
		const api = apiWith(makeBridge({ shareEnabled: false }), approvedProfile);
		const created = await api.shareEnvironment(scope, {
			taskId: "task-1",
			audienceId: "tailnet",
			lifetimeMs: 3600_000,
		});
		expect(created.ok).toBe(false);
		expect(created.reason).toContain("sharing is off");
		const listed = await api.listEnvironmentShares(scope, { taskId: "task-1" });
		expect(listed.grants).toEqual([]);
		const revoked = await api.revokeEnvironmentShare(scope, { taskId: "task-1", shareId: "share-1" });
		expect(revoked.ok).toBe(false);
	});

	it("passes the share create through with the runtime's url and expiry", async () => {
		const bridge = makeBridge();
		const api = apiWith(bridge, privateProfile);
		const created = await api.shareEnvironment(scope, {
			taskId: "task-1",
			audienceId: "tailnet",
			lifetimeMs: 3600_000,
		});
		expect(created).toMatchObject({ ok: true, taskId: "task-1", shareId: "share-1", expiresAt: 42 });
		expect(created.url).toContain("/__kanban/share#");
		const call = bridge.calls.find((entry) => entry.method === "createShareGrant");
		expect(call?.input).toMatchObject({
			workspaceId: WORKSPACE_ID,
			taskId: "task-1",
			audienceId: "tailnet",
			lifetimeMs: 3600_000,
		});
	});

	it("lists the task's grants and revokes through the bridge", async () => {
		const bridge = makeBridge();
		bridge.grants = [
			{
				id: "share-1",
				audienceId: "tailnet",
				audienceLabel: "Tailnet members",
				generationId: "gen-1",
				createdAt: 1,
				expiresAt: 2,
				state: "active",
			},
		];
		const api = apiWith(bridge, privateProfile);
		const listed = await api.listEnvironmentShares(scope, { taskId: "task-1" });
		expect(listed.ok).toBe(true);
		expect(listed.grants[0]?.id).toBe("share-1");

		const revoked = await api.revokeEnvironmentShare(scope, { taskId: "task-1", shareId: "share-1" });
		expect(revoked).toMatchObject({ ok: true, revoked: true, reason: null });

		bridge.revokeResult = { revoked: false, reason: "that share was already revoked." };
		const again = await api.revokeEnvironmentShare(scope, { taskId: "task-1", shareId: "share-1" });
		// Already revoked is an honest no-op, not a failure.
		expect(again.ok).toBe(true);
		expect(again.revoked).toBe(false);

		bridge.revokeResult = { revoked: false, reason: "that share belongs to a different task." };
		const wrongTask = await api.revokeEnvironmentShare(scope, { taskId: "task-1", shareId: "share-9" });
		expect(wrongTask.ok).toBe(false);
	});
});
