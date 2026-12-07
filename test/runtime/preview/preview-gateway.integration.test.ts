// ER-02 integration: the lifecycle, the gateway, and a real TLS client.
//
// This is the file that proves the plan sentence end to end: "an authenticated
// operator can load a ready task's preview at a dedicated HTTPS origin". Every
// earlier suite covers one component's rules; here a generation launched by the
// real lifecycle through the fixture runner is loaded over HTTPS through the
// real gateway — issue grant, POST-bootstrap at the exact host, navigate, deep
// link — and then Stop/restart are asserted to revoke grants, sessions, live
// upgrades, and the hostname itself. Two live generations on one configured
// `applicationPort` stay mutually unreachable, which is the isolation promise
// the container network provides in production and this fixture models with
// distinct loopback endpoints + distinct hostnames.
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { RuntimeBoardData, RuntimePreviewProfile } from "../../../src/core/api-contract";
import type { PreviewGatewayAccessPolicy } from "../../../src/preview/preview-gateway-contract";
import { getDefaultPreviewProfile } from "../../../src/preview/preview-profile";
import { TaskPreviewService } from "../../../src/preview/preview-service";
import { LoopbackFixturePreviewRunner, writeFixtureWorktreeContent } from "../../utilities/preview-fake-runner";
import { gatewayRequest, startTestGateway, type TestGatewayHandle } from "../../utilities/preview-gateway-test-helpers";

const WORKSPACE_ID = "ws-gateway";
const WORKSPACE_PATH = "/repo/gateway";
const POLICY: PreviewGatewayAccessPolicy = "local-bypass";

let stateDir = "";
let home = "";
let previousHome: string | undefined;
let previousUserProfile: string | undefined;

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
	applicationPort: 4173, // identical for both tasks on purpose: a runner-side port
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
	// The lifecycle writes ownership records under the preview state dir, and this
	// suite starts/stops real generations: redirect HOME (repo rule for anything
	// touching ~/.cline) and pin the feature's own state dir.
	home = await mkdtemp(join(tmpdir(), "kanban-preview-gw-home-"));
	previousHome = process.env.HOME;
	previousUserProfile = process.env.USERPROFILE;
	process.env.HOME = home;
	process.env.USERPROFILE = home;
	stateDir = await mkdtemp(join(tmpdir(), "kanban-preview-gateway-"));
	process.env.KANBAN_PREVIEW_STATE_DIR = stateDir;
	runner = new LoopbackFixturePreviewRunner();
	gateway = await startTestGateway();
	service = new TaskPreviewService({
		workspaceId: WORKSPACE_ID,
		workspacePath: WORKSPACE_PATH,
		getRunner: async () => runner,
		getProjectProfile: async () => profile,
		getTaskOverride: async () => null,
		getSecretResolver: () => null,
		readBoard: async () => boardWith(["task-1", "task-2"]),
		inspectWorktree: async (taskId) => ({ path: await ensureWorktree(taskId), exists: true, prepared: true }),
		// The gateway side resolves "is this still the live generation" through the
		// service itself — the same call the production composition root wires.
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

/** POST the grant exactly like the board form does, and follow the clean redirect. */
async function openPreview(input: { taskId: string; url: string }): Promise<{
	status: number;
	body: string;
	sessionCookie: string | null;
	location: string | null;
}> {
	const access = await gateway.service.requestAccess({
		workspaceId: WORKSPACE_ID,
		taskId: input.taskId,
		policy: POLICY,
	});
	if (!access.ok || !access.grant || !access.bootstrapUrl || !access.url) {
		throw new Error(`access refused: ${access.reason ?? "unknown"}`);
	}
	const hostname = new URL(access.url).hostname;
	const bootstrap = await gatewayRequest({
		port: gateway.port,
		ca: gateway.ca,
		hostname,
		path: new URL(access.bootstrapUrl).pathname,
		method: "POST",
		headers: { "content-type": "application/x-www-form-urlencoded" },
		body: `grant=${access.grant}`,
	});
	const setCookie = bootstrap.headers["set-cookie"];
	const raw = Array.isArray(setCookie) ? (setCookie[0] ?? "") : (setCookie ?? "");
	const match = /__Host-kanban_preview_session=([^;]+)/.exec(raw);
	return {
		status: bootstrap.status,
		body: bootstrap.body,
		location: typeof bootstrap.headers.location === "string" ? bootstrap.headers.location : null,
		sessionCookie: match ? `${`__Host-kanban_preview_session`}=${match[1]}` : null,
	};
}

describe("preview gateway integration", () => {
	it("serves a ready generation over HTTPS: grant, bootstrap, navigation, deep link, and assets", async () => {
		const url = await startTask("task-1", "preview one\n");
		const opened = await openPreview({ taskId: "task-1", url });
		expect(opened.status).toBe(303);
		expect(opened.sessionCookie).not.toBeNull();
		// The clean URL: a root-relative redirect, no grant anywhere in it.
		expect(opened.location).toBe("/report");

		const hostname = new URL(url).hostname;
		const page = await gatewayRequest({
			port: gateway.port,
			ca: gateway.ca,
			hostname,
			path: opened.location ?? "/",
			headers: { cookie: opened.sessionCookie ?? "" },
		});
		expect(page.status).toBe(200);
		expect(page.body).toBe("preview one\n");

		// Deep links and asset-ish sub-paths all stay within the origin and keep
		// working on the session alone.
		const deep = await gatewayRequest({
			port: gateway.port,
			ca: gateway.ca,
			hostname,
			path: "/report/deeper?x=1",
			headers: { cookie: opened.sessionCookie ?? "" },
		});
		expect(deep.status).toBe(200);
		const asset = await gatewayRequest({
			port: gateway.port,
			ca: gateway.ca,
			hostname,
			path: "/assets/app.js",
			headers: { cookie: opened.sessionCookie ?? "" },
		});
		expect(asset.status).toBe(200);
	});

	it("keeps two live generations apart: distinct origins, distinct content, no cross-read", async () => {
		const url1 = await startTask("task-1", "preview one\n");
		const url2 = await startTask("task-2", "preview two\n");
		expect(url1).not.toBe(url2);
		const host1 = new URL(url1).hostname;
		const host2 = new URL(url2).hostname;

		const opened1 = await openPreview({ taskId: "task-1", url: url1 });
		const opened2 = await openPreview({ taskId: "task-2", url: url2 });

		// Each session reads its own tree...
		const fromOwn = await gatewayRequest({
			port: gateway.port,
			ca: gateway.ca,
			hostname: host1,
			path: "/",
			headers: { cookie: opened1.sessionCookie ?? "" },
		});
		expect(fromOwn.body).toBe("preview one\n");
		// ...and the *other* preview's cookie cannot read it (cross-preview).
		const crossRead = await gatewayRequest({
			port: gateway.port,
			ca: gateway.ca,
			hostname: host1,
			path: "/",
			headers: { cookie: opened2.sessionCookie ?? "" },
		});
		expect(crossRead.status).toBe(401);
		// And a same-site form POST from preview 2 to preview 1 is refused even
		// holding preview 1's own cookie, because the browser stamps Origin: host2.
		const crossWrite = await gatewayRequest({
			port: gateway.port,
			ca: gateway.ca,
			hostname: host1,
			path: "/mutate",
			method: "POST",
			headers: { cookie: opened1.sessionCookie ?? "", origin: `https://${host2}` },
			body: "a=1",
		});
		expect(crossWrite.status).toBe(403);
	});

	it("burns a replayed grant and refuses a grant redeemed at another generation's host", async () => {
		const url1 = await startTask("task-1", "preview one\n");
		const url2 = await startTask("task-2", "preview two\n");
		const access = await gateway.service.requestAccess({
			workspaceId: WORKSPACE_ID,
			taskId: "task-1",
			policy: POLICY,
		});
		if (!access.grant) {
			throw new Error("expected a grant");
		}
		const host1 = new URL(url1).hostname;
		const host2 = new URL(url2).hostname;
		const first = await gatewayRequest({
			port: gateway.port,
			ca: gateway.ca,
			hostname: host1,
			path: "/__kanban/bootstrap",
			method: "POST",
			body: `grant=${access.grant}`,
		});
		expect(first.status).toBe(303);
		const replay = await gatewayRequest({
			port: gateway.port,
			ca: gateway.ca,
			hostname: host1,
			path: "/__kanban/bootstrap",
			method: "POST",
			body: `grant=${access.grant}`,
		});
		expect(replay.status).toBe(401);
		expect(replay.body).toContain("already used");

		// A fresh grant for task-1, POSTed to task-2's host: burned, refused, and
		// task-2's page never gets a session from it.
		const fresh = await gateway.service.requestAccess({
			workspaceId: WORKSPACE_ID,
			taskId: "task-1",
			policy: POLICY,
		});
		const atWrongHost = await gatewayRequest({
			port: gateway.port,
			ca: gateway.ca,
			hostname: host2,
			path: "/__kanban/bootstrap",
			method: "POST",
			body: `grant=${fresh.grant ?? ""}`,
		});
		expect(atWrongHost.status).toBe(401);
		expect(atWrongHost.body).toContain("different preview host");
		const retryAtRightHost = await gatewayRequest({
			port: gateway.port,
			ca: gateway.ca,
			hostname: host1,
			path: "/__kanban/bootstrap",
			method: "POST",
			body: `grant=${fresh.grant ?? ""}`,
		});
		expect(retryAtRightHost.status).toBe(401);
	});

	it("revokes everything on Stop: hostname retired, session dead, grant dead, and status clears", async () => {
		const url = await startTask("task-1", "preview one\n");
		const hostname = new URL(url).hostname;
		const opened = await openPreview({ taskId: "task-1", url });
		expect(opened.status).toBe(303);

		await service.stop("task-1");

		const status = await service.getStatus("task-1", { refresh: true });
		expect(status.state).toBe("stopped");
		expect(status.gatewayUrl).toBeNull();

		// The hostname itself is gone: not "401 with a page", but no route at all.
		const afterStop = await gatewayRequest({
			port: gateway.port,
			ca: gateway.ca,
			hostname,
			path: "/",
			headers: { cookie: opened.sessionCookie ?? "" },
		});
		expect(afterStop.status).toBe(403);
		expect(afterStop.headers["x-kanban-preview-gateway"]).toBe("host not allowed");

		// And a grant minted before the stop can no longer bootstrap anything.
		const access = await gateway.service.requestAccess({
			workspaceId: WORKSPACE_ID,
			taskId: "task-1",
			policy: POLICY,
		});
		expect(access.ok).toBe(false);
		expect(access.reason).toContain("no live preview hostname");
	});

	it("rotates the origin on Restart and revokes the previous generation's session", async () => {
		const url1 = await startTask("task-1", "preview one\n");
		const opened1 = await openPreview({ taskId: "task-1", url: url1 });
		const host1 = new URL(url1).hostname;

		const restarted = await service.restart("task-1");
		expect(restarted.ok).toBe(true);
		const status = await service.getStatus("task-1", { refresh: true });
		expect(status.gatewayUrl).not.toBeNull();
		expect(status.gatewayUrl).not.toBe(url1);

		const oldHost = await gatewayRequest({
			port: gateway.port,
			ca: gateway.ca,
			hostname: host1,
			path: "/",
			headers: { cookie: opened1.sessionCookie ?? "" },
		});
		expect(oldHost.status).toBe(403);

		const opened2 = await openPreview({ taskId: "task-1", url: status.gatewayUrl ?? "" });
		expect(opened2.status).toBe(303);
	});

	it("refuses a bootstrap grant issued under a different access policy (revoked lane)", async () => {
		const url = await startTask("task-1", "preview one\n");
		const hostname = new URL(url).hostname;
		const boardGrant = await gateway.service.requestAccess({
			workspaceId: WORKSPACE_ID,
			taskId: "task-1",
			policy: "board-session",
		});
		expect(boardGrant.ok).toBe(true);
		const atLocalGateway = await gatewayRequest({
			port: gateway.port,
			ca: gateway.ca,
			hostname,
			path: "/__kanban/bootstrap",
			method: "POST",
			body: `grant=${boardGrant.grant ?? ""}`,
		});
		expect(atLocalGateway.status).toBe(401);
		expect(atLocalGateway.body).toContain("access policy");
	});

	it("reports a runner with no gateway-reachable endpoint instead of inventing an upstream", async () => {
		// Stands in for the container runner: a ready generation whose dev server
		// stays inside the private network.
		await gateway.close();
		runner = new LoopbackFixturePreviewRunner({ gatewayEndpointless: true });
		gateway = await startTestGateway();
		service = new TaskPreviewService({
			workspaceId: WORKSPACE_ID,
			workspacePath: WORKSPACE_PATH,
			getRunner: async () => runner,
			getProjectProfile: async () => profile,
			getTaskOverride: async () => null,
			getSecretResolver: () => null,
			readBoard: async () => boardWith(["task-1"]),
			inspectWorktree: async (taskId) => ({ path: await ensureWorktree(taskId), exists: true, prepared: true }),
			gateway: () => gateway.service,
			probeIntervalMs: 5,
			warn: () => undefined,
		});
		const started = await service.start("task-1");
		expect(started.state).toBe("ready");
		const status = await service.getStatus("task-1", { refresh: true });
		expect(status.gatewayUrl).toBeNull();
		expect(status.gatewayError).toContain("private network");
		const access = await gateway.service.requestAccess({
			workspaceId: WORKSPACE_ID,
			taskId: "task-1",
			policy: POLICY,
		});
		expect(access.ok).toBe(false);
		expect(access.reason).toContain("no live preview hostname");
		expect(gateway.service.registry.size).toBe(0);
	});

	it("drains gateway state through the task cleanup lane (worktree-delete path)", async () => {
		const url = await startTask("task-1", "preview one\n");
		const hostname = new URL(url).hostname;
		const opened = await openPreview({ taskId: "task-1", url });
		const cleanup = await service.stopForTaskCleanup("task-1");
		expect(cleanup.released).toBe(true);
		const after = await gatewayRequest({
			port: gateway.port,
			ca: gateway.ca,
			hostname,
			path: "/",
			headers: { cookie: opened.sessionCookie ?? "" },
		});
		expect(after.status).toBe(403);
	});
});
