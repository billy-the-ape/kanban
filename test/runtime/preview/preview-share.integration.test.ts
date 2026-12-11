// ER-06 integration: network sharing over the real gateway.
//
// This is the file that proves the plan's acceptance path end to end: an
// authorized operator publishes a ready generation, a recipient on the
// configured audience joins and navigates, and every rejection the plan names
// is a *distinct, tested* state — unauthorized identity, expired grant, revoked
// share, retired generation — plus the defensive cases: forged forwarding and
// identity headers, direct-ingress bypass attempts, and share sessions that
// cannot read a sibling preview.
//
// Like the ER-02 suite, everything runs against a real TLS listener and a real
// lifecycle; the fixture runner models the private dev-server network.
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { PassThrough } from "node:stream";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { RuntimeBoardData, RuntimePreviewProfile } from "../../../src/core/api-contract";
import { getDefaultPreviewProfile } from "../../../src/preview/preview-profile";
import { TaskPreviewService } from "../../../src/preview/preview-service";
import type { PreviewSharePolicy } from "../../../src/preview/preview-share-policy";
import { LoopbackFixturePreviewRunner, writeFixtureWorktreeContent } from "../../utilities/preview-fake-runner";
import { gatewayRequest, startTestGateway, type TestGatewayHandle } from "../../utilities/preview-gateway-test-helpers";

const WORKSPACE_ID = "ws-share";
const WORKSPACE_PATH = "/repo/share";
const INGRESS_TOKEN = "share-test-ingress-token-0123456789abcdef";
const EDGE_IDENTITY = "alice@example.com";
const MAX_LIFETIME_MS = 24 * 60 * 60 * 1000;

const sharePolicy: PreviewSharePolicy = {
	enabled: true,
	disabledReason: null,
	projects: [WORKSPACE_ID, WORKSPACE_PATH],
	audiences: [
		{
			id: "tailnet",
			label: "Tailnet members",
			network: "tailnet",
			identityHeader: "x-tailnet-user",
			allowedIdentities: [EDGE_IDENTITY],
		},
		{
			id: "wan-staging",
			label: "Staging WAN",
			network: "wan",
			identityHeader: "x-sso-group",
			allowedIdentities: ["preview-reviewers"],
		},
	],
	maxGrantLifetimeMs: MAX_LIFETIME_MS,
	ingressToken: INGRESS_TOKEN,
};

/** The headers a request that crossed the trusted edge carries. */
function edgeHeaders(identity: string = EDGE_IDENTITY): Record<string, string> {
	return {
		"x-kanban-share-edge-token": INGRESS_TOKEN,
		"x-tailnet-user": identity,
	};
}

let stateDir = "";
let home = "";
let previousHome: string | undefined;
let previousUserProfile: string | undefined;
let fakeNow = 1_000_000;

function boardWith(taskIds: readonly string[]): RuntimeBoardData {
	const columns = ["backlog", "in_progress", "review", "done", "trash"] as const;
	return {
		columns: columns.map((id) => ({
			id,
			title: id,
			cards:
				id === "in_progress"
					? taskIds.map((taskId) => ({
							id: taskId,
							title: taskId,
							prompt: "p",
							baseRef: "main",
							startInPlanMode: false,
							createdAt: 1,
							updatedAt: 1,
						}))
					: [],
		})),
		dependencies: [],
	};
}

const profile: RuntimePreviewProfile = {
	...getDefaultPreviewProfile(),
	enabled: true,
	command: "node",
	args: ["server.mjs"],
	image: "node:22-slim",
	applicationPort: 4173,
	entryPath: "/report",
};

let runner: LoopbackFixturePreviewRunner;
let gateway: TestGatewayHandle;
let service: TaskPreviewService;
const worktreeDirs = new Map<string, string>();

async function ensureWorktree(taskId: string): Promise<string> {
	const existing = worktreeDirs.get(taskId);
	if (existing) {
		return existing;
	}
	const path = join(stateDir, "worktrees", taskId);
	await mkdir(path, { recursive: true });
	worktreeDirs.set(taskId, path);
	return path;
}

beforeEach(async () => {
	home = await mkdtemp(join(tmpdir(), "kanban-preview-share-home-"));
	previousHome = process.env.HOME;
	previousUserProfile = process.env.USERPROFILE;
	process.env.HOME = home;
	process.env.USERPROFILE = home;
	stateDir = await mkdtemp(join(tmpdir(), "kanban-preview-share-"));
	process.env.KANBAN_PREVIEW_STATE_DIR = stateDir;
	fakeNow = 1_000_000;
	runner = new LoopbackFixturePreviewRunner();
	gateway = await startTestGateway({
		sharePolicy,
		now: () => fakeNow,
	});
	service = new TaskPreviewService({
		workspaceId: WORKSPACE_ID,
		workspacePath: WORKSPACE_PATH,
		getRunner: async () => runner,
		getProjectProfile: async () => profile,
		getTaskOverride: async () => null,
		getSecretResolver: () => null,
		readBoard: async () => boardWith(["task-1", "task-2"]),
		inspectWorktree: async (taskId) => ({ path: await ensureWorktree(taskId), exists: true, prepared: true }),
		gateway: () => gateway.service,
		probeIntervalMs: 5,
		warn: () => undefined,
	});
});

afterEach(async () => {
	process.env.HOME = previousHome;
	process.env.USERPROFILE = previousUserProfile;
	delete process.env.KANBAN_PREVIEW_STATE_DIR;
	await gateway.close();
	await rm(home, { recursive: true, force: true });
	await rm(stateDir, { recursive: true, force: true });
	worktreeDirs.clear();
});

async function startTask(taskId: string, body: string): Promise<string> {
	const path = await ensureWorktree(taskId);
	await writeFixtureWorktreeContent(path, body);
	const started = await service.start(taskId);
	if (!started.ok || started.state !== "ready") {
		throw new Error(`start failed: ${JSON.stringify(started.failure)} ${JSON.stringify(started.blockers)}`);
	}
	const status = await service.getStatus(taskId, { refresh: true });
	if (!status.gatewayUrl) {
		throw new Error(`no gateway url: ${status.gatewayError ?? "none"}`);
	}
	return status.gatewayUrl;
}

async function createShare(input: {
	taskId: string;
	audienceId?: string;
	lifetimeMs?: number;
	wanProfileApproved?: boolean;
	workspaceId?: string;
}) {
	const workspaceId = input.workspaceId ?? WORKSPACE_ID;
	return await gateway.service.createShareGrant({
		workspaceId,
		// The eligible workspace is the only one whose path the policy lists too.
		workspacePath: workspaceId === WORKSPACE_ID ? WORKSPACE_PATH : "/repo/someone-else",
		taskId: input.taskId,
		audienceId: input.audienceId ?? "tailnet",
		lifetimeMs: input.lifetimeMs ?? 60 * 60 * 1000,
		wanProfileApproved: input.wanProfileApproved ?? false,
	});
}

/** Redeem a join link the way the join page does: POST the fragment token. */
async function joinShare(input: {
	hostname: string;
	url: string;
	headers?: Record<string, string>;
	cookie?: string | null;
}): Promise<{ status: number; body: string; sessionCookie: string | null }> {
	const token = new URL(input.url).hash.slice(1);
	const response = await gatewayRequest({
		port: gateway.port,
		ca: gateway.ca,
		hostname: input.hostname,
		path: "/__kanban/share",
		method: "POST",
		headers: {
			"content-type": "application/json",
			...(input.cookie ? { cookie: input.cookie } : {}),
			...input.headers,
		},
		body: JSON.stringify({ token }),
	});
	const setCookie = response.headers["set-cookie"];
	const raw = Array.isArray(setCookie) ? (setCookie[0] ?? "") : (setCookie ?? "");
	const match = /__Host-kanban_preview_session=([^;]+)/.exec(raw);
	return {
		status: response.status,
		body: response.body,
		sessionCookie: match ? `__Host-kanban_preview_session=${match[1]}` : null,
	};
}

describe("preview network sharing", () => {
	it("publishes a ready generation and lets an edge-authenticated recipient navigate", async () => {
		const url = await startTask("task-1", "preview one\n");
		const hostname = new URL(url).hostname;

		const created = await createShare({ taskId: "task-1" });
		expect(created.ok).toBe(true);
		if (!created.ok) {
			return;
		}
		// The link carries the token in the fragment and nothing else.
		const joinUrl = new URL(created.url);
		expect(joinUrl.pathname).toBe("/__kanban/share");
		expect(joinUrl.hash.length).toBeGreaterThan(1);
		expect(joinUrl.search).toBe("");

		// The join page itself is token-free: a GET never sees the token.
		const page = await gatewayRequest({ port: gateway.port, ca: gateway.ca, hostname, path: "/__kanban/share" });
		expect(page.status).toBe(200);
		expect(page.body).toContain("__kanban/share");
		expect(page.body).not.toContain(new URL(created.url).hash.slice(1));

		// The recipient redeems it through the edge...
		const joined = await joinShare({ hostname, url: created.url, headers: edgeHeaders() });
		expect(joined.status).toBe(200);
		expect(joined.sessionCookie).not.toBeNull();
		expect(JSON.parse(joined.body)).toEqual({ ok: true, destination: "/report" });

		// ...and navigates, deep links included, with the share session.
		const home = await gatewayRequest({
			port: gateway.port,
			ca: gateway.ca,
			hostname,
			path: "/report",
			headers: { cookie: joined.sessionCookie ?? "", ...edgeHeaders() },
		});
		expect(home.status).toBe(200);
		expect(home.body).toBe("preview one\n");
		const deep = await gatewayRequest({
			port: gateway.port,
			ca: gateway.ca,
			hostname,
			path: "/report/deeper",
			headers: { cookie: joined.sessionCookie ?? "", ...edgeHeaders() },
		});
		expect(deep.status).toBe(200);
	});

	it("refuses a URL alone: no edge proof, a forged identity, or a foreign identity", async () => {
		const url = await startTask("task-1", "preview one\n");
		const hostname = new URL(url).hostname;
		const created = await createShare({ taskId: "task-1" });
		if (!created.ok) {
			throw new Error(created.reason);
		}

		// No edge headers at all: the defensive "direct gateway ingress" case.
		const bare = await joinShare({ hostname, url: created.url });
		expect(bare.status).toBe(401);
		expect(bare.body).toContain("did not arrive through the configured network edge");

		// A forged identity header without the ingress proof is worthless.
		const forged = await joinShare({
			hostname,
			url: created.url,
			headers: { "x-tailnet-user": EDGE_IDENTITY },
		});
		expect(forged.status).toBe(401);
		expect(forged.body).toContain("did not arrive through the configured network edge");

		// Edge proof, but an identity outside the audience's allow-list.
		const foreign = await joinShare({
			hostname,
			url: created.url,
			headers: { "x-kanban-share-edge-token": INGRESS_TOKEN, "x-tailnet-user": "mallory@example.com" },
		});
		expect(foreign.status).toBe(401);
		expect(foreign.body).toContain("not allowed for this audience");

		// Edge proof with the wrong shared secret.
		const wrongToken = await joinShare({
			hostname,
			url: created.url,
			headers: { "x-kanban-share-edge-token": "not-the-shared-secret-0123456789", "x-tailnet-user": EDGE_IDENTITY },
		});
		expect(wrongToken.status).toBe(401);
		expect(wrongToken.body).toContain("did not authenticate");

		// An ambiguous (duplicated) identity header is refused, not parsed.
		const ambiguous = await joinShare({
			hostname,
			url: created.url,
			headers: {
				"x-kanban-share-edge-token": INGRESS_TOKEN,
				"x-tailnet-user": `${EDGE_IDENTITY}, mallory@example.com`,
			},
		});
		expect(ambiguous.status).toBe(401);

		// None of the refusals minted a session: the app still answers 401.
		const page = await gatewayRequest({ port: gateway.port, ca: gateway.ca, hostname, path: "/report" });
		expect(page.status).toBe(401);
	});

	it("refuses forged forwarding headers as a bypass of the edge proof", async () => {
		const url = await startTask("task-1", "preview one\n");
		const hostname = new URL(url).hostname;
		const created = await createShare({ taskId: "task-1" });
		if (!created.ok) {
			throw new Error(created.reason);
		}
		// Forwarding headers prove nothing: the edge proof is the shared secret.
		const bypass = await joinShare({
			hostname,
			url: created.url,
			headers: {
				"x-forwarded-for": "10.0.0.1",
				forwarded: "for=10.0.0.1",
				"x-tailnet-user": EDGE_IDENTITY,
			},
		});
		expect(bypass.status).toBe(401);
		expect(bypass.body).toContain("did not arrive through the configured network edge");
	});

	it("expires a grant on timeout and revokes it on demand, with distinct states", async () => {
		const url = await startTask("task-1", "preview one\n");
		const hostname = new URL(url).hostname;

		const short = await createShare({ taskId: "task-1", lifetimeMs: 60_000 });
		if (!short.ok) {
			throw new Error(short.reason);
		}
		const joined = await joinShare({ hostname, url: short.url, headers: edgeHeaders() });
		expect(joined.status).toBe(200);

		// While active, the grant is listed as active...
		let grants = gateway.service.listShareGrants(WORKSPACE_ID, "task-1");
		expect(grants.map((grant) => grant.state)).toContain("active");

		// ...and once the lifetime passes, both the join and the existing share
		// session are refused — the per-request check, not just the join.
		fakeNow += 61_000;
		const lateJoin = await joinShare({ hostname, url: short.url, headers: edgeHeaders() });
		expect(lateJoin.status).toBe(401);
		expect(lateJoin.body).toContain("expired");
		const staleRequest = await gatewayRequest({
			port: gateway.port,
			ca: gateway.ca,
			hostname,
			path: "/report",
			headers: { cookie: joined.sessionCookie ?? "", ...edgeHeaders() },
		});
		expect(staleRequest.status).toBe(401);
		expect(staleRequest.body).toContain("expired");

		// A revoked grant reports "revoked" and ends its session immediately.
		const second = await createShare({ taskId: "task-1" });
		if (!second.ok) {
			throw new Error(second.reason);
		}
		const secondJoined = await joinShare({ hostname, url: second.url, headers: edgeHeaders() });
		expect(secondJoined.status).toBe(200);
		const revoked = gateway.service.revokeShareGrant(WORKSPACE_ID, "task-1", second.shareId);
		expect(revoked.revoked).toBe(true);
		const afterRevoke = await gatewayRequest({
			port: gateway.port,
			ca: gateway.ca,
			hostname,
			path: "/report",
			headers: { cookie: secondJoined.sessionCookie ?? "", ...edgeHeaders() },
		});
		expect(afterRevoke.status).toBe(401);
		expect(afterRevoke.body).toContain("revoked");
		// And the join link is dead too.
		const deadJoin = await joinShare({ hostname, url: second.url, headers: edgeHeaders() });
		expect(deadJoin.status).toBe(401);
		expect(deadJoin.body).toContain("revoked");

		// The grants list keeps both settled states visible.
		grants = gateway.service.listShareGrants(WORKSPACE_ID, "task-1");
		expect(grants.find((grant) => grant.id === second.shareId)?.state).toBe("revoked");
		expect(grants.find((grant) => grant.id === short.shareId)?.state).toBe("expired");

		// Revoking is idempotent and scoped to the task.
		expect(gateway.service.revokeShareGrant(WORKSPACE_ID, "task-1", second.shareId).revoked).toBe(false);
		expect(gateway.service.revokeShareGrant(WORKSPACE_ID, "task-2", second.shareId).revoked).toBe(false);
	});

	it("retires the generation's share on Stop and invalidates the link after a Restart", async () => {
		const url1 = await startTask("task-1", "preview one\n");
		const host1 = new URL(url1).hostname;
		const created = await createShare({ taskId: "task-1" });
		if (!created.ok) {
			throw new Error(created.reason);
		}
		const joined = await joinShare({ hostname: host1, url: created.url, headers: edgeHeaders() });
		expect(joined.status).toBe(200);

		await service.stop("task-1");
		// The hostname is gone: even the join page no longer routes.
		const afterStop = await gatewayRequest({
			port: gateway.port,
			ca: gateway.ca,
			hostname: host1,
			path: "/__kanban/share",
		});
		expect(afterStop.status).toBe(403);
		expect(gateway.service.listShareGrants(WORKSPACE_ID, "task-1").every((grant) => grant.state === "revoked")).toBe(
			true,
		);

		// A restart mints a new origin; the prior link stays invalid.
		const restarted = await service.restart("task-1");
		expect(restarted.ok).toBe(true);
		const status = await service.getStatus("task-1", { refresh: true });
		expect(status.gatewayUrl).not.toBeNull();
		expect(status.gatewayUrl).not.toBe(url1);
		const newHost = new URL(status.gatewayUrl ?? "").hostname;
		const staleLink = await joinShare({ hostname: host1, url: created.url, headers: edgeHeaders() });
		expect(staleLink.status).toBe(403);
		// The new generation has no *active* grant until someone shares again (the
		// revoked record stays listed so the operator sees what happened).
		expect(
			gateway.service.listShareGrants(WORKSPACE_ID, "task-1").filter((grant) => grant.state === "active"),
		).toHaveLength(0);
		const freshJoinOnNewHost = await gatewayRequest({
			port: gateway.port,
			ca: gateway.ca,
			hostname: newHost,
			path: "/__kanban/share",
		});
		expect(freshJoinOnNewHost.status).toBe(200);
	});

	it("keeps a share session inside its own preview: sibling hosts and reserved routes stay out", async () => {
		const url1 = await startTask("task-1", "preview one\n");
		const url2 = await startTask("task-2", "preview two\n");
		const host1 = new URL(url1).hostname;
		const host2 = new URL(url2).hostname;
		const created = await createShare({ taskId: "task-1" });
		if (!created.ok) {
			throw new Error(created.reason);
		}
		const joined = await joinShare({ hostname: host1, url: created.url, headers: edgeHeaders() });
		expect(joined.status).toBe(200);

		// The sibling preview's content is not readable with task-1's share session.
		const crossRead = await gatewayRequest({
			port: gateway.port,
			ca: gateway.ca,
			hostname: host2,
			path: "/",
			headers: { cookie: joined.sessionCookie ?? "", ...edgeHeaders() },
		});
		expect(crossRead.status).toBe(401);

		// The join token for task-1 redeemed at task-2's host is a different
		// generation's link and is refused there.
		const wrongHostJoin = await joinShare({ hostname: host2, url: created.url, headers: edgeHeaders() });
		expect(wrongHostJoin.status).toBe(401);
		expect(wrongHostJoin.body).toContain("different preview generation");

		// The control-plane/bootstrap lane is never part of the share surface.
		const bootstrap = await gatewayRequest({
			port: gateway.port,
			ca: gateway.ca,
			hostname: host1,
			path: "/__kanban/bootstrap",
			method: "POST",
			headers: { cookie: joined.sessionCookie ?? "", ...edgeHeaders() },
			body: "grant=x",
		});
		expect(bootstrap.status).not.toBe(200);
	});

	it("gates WAN sharing on the profile's explicit share-safe approval", async () => {
		await startTask("task-1", "preview one\n");

		const withoutApproval = await createShare({ taskId: "task-1", audienceId: "wan-staging" });
		expect(withoutApproval.ok).toBe(false);
		if (!withoutApproval.ok) {
			expect(withoutApproval.reason).toContain("share-safe");
		}

		const withApproval = await createShare({
			taskId: "task-1",
			audienceId: "wan-staging",
			wanProfileApproved: true,
		});
		expect(withApproval.ok).toBe(true);
	});

	it("refuses shares for ineligible projects, unknown audiences, dead generations, and over-long lifetimes", async () => {
		await startTask("task-1", "preview one\n");

		const ineligible = await createShare({ taskId: "task-1", workspaceId: "ws-someone-else" });
		expect(ineligible.ok).toBe(false);
		if (!ineligible.ok) {
			expect(ineligible.reason).toContain("allowlist");
		}

		const unknownAudience = await createShare({ taskId: "task-1", audienceId: "nope" });
		expect(unknownAudience.ok).toBe(false);

		const noGeneration = await createShare({ taskId: "task-2" });
		expect(noGeneration.ok).toBe(false);
		if (!noGeneration.ok) {
			expect(noGeneration.reason).toContain("no live preview hostname");
		}

		const tooLong = await createShare({ taskId: "task-1", lifetimeMs: MAX_LIFETIME_MS + 1 });
		expect(tooLong.ok).toBe(false);
		if (!tooLong.ok) {
			expect(tooLong.reason).toContain("maximum");
		}
	});

	it("closes a share tunnel whose session record was superseded when the grant is revoked (ER-06 review)", async () => {
		const url = await startTask("task-1", "preview one\n");
		const hostname = new URL(url).hostname;
		const created = await createShare({ taskId: "task-1" });
		if (!created.ok) {
			throw new Error(created.reason);
		}

		// The recipient joins (session A) and opens an HMR tunnel while A is the
		// live session, then reopens the same link carrying cookie A — the join
		// POST supersedes A's record with B, exactly the reload a recipient (or a
		// hostile one) can trigger.
		const first = await joinShare({ hostname, url: created.url, headers: edgeHeaders() });
		expect(first.status).toBe(200);
		const generationId = gateway.service.registry.findByTask(WORKSPACE_ID, "task-1")?.generationId;
		expect(generationId).toBeTruthy();
		const tokenA = (first.sessionCookie ?? "").split("=")[1] ?? "";
		expect(tokenA.length).toBeGreaterThan(0);
		const orphanedSocket = new PassThrough();
		expect(gateway.service.sessions.trackSocket(generationId ?? "", orphanedSocket, tokenA)).toBe(true);

		const second = await joinShare({
			hostname,
			url: created.url,
			headers: edgeHeaders(),
			cookie: first.sessionCookie,
		});
		expect(second.status).toBe(200);
		expect(second.sessionCookie).not.toBe(first.sessionCookie);

		// A's record is gone (superseded), yet its tunnel is closed by the revoke.
		const revoked = gateway.service.revokeShareGrant(WORKSPACE_ID, "task-1", created.shareId);
		expect(revoked.revoked).toBe(true);
		expect(orphanedSocket.destroyed).toBe(true);

		// And the surviving session B cannot reach the app anymore either.
		const afterRevoke = await gatewayRequest({
			port: gateway.port,
			ca: gateway.ca,
			hostname,
			path: "/report",
			headers: { cookie: second.sessionCookie ?? "", ...edgeHeaders() },
		});
		expect(afterRevoke.status).toBe(401);
		expect(afterRevoke.body).toContain("revoked");
	});
});
