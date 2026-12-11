// ER-07: the agent preview-check worker, exercised end to end against real
// Playwright.
//
// This is the one layer a fake worker cannot stand in for: the real
// `playwright.preview-checks.config.ts` in existing-server mode, the real
// `interactions.spec.ts`, the real fixture origin allow-list, and the real
// report the runner parses. It runs behind an explicit gate because it needs a
// working browser (same posture as the preview-container integration suite):
//
//   KANBAN_PREVIEW_CHECK_ITEST=1 npx vitest run test/integration/preview-check-worker.integration.test.ts
//
// On hosts whose chromium needs extra library paths (containers), export
// LD_LIBRARY_PATH for the run — the worker env passes it through.
//
// The "gateway" here is a plain HTTP stand-in that serves the bootstrap lane
// and a tiny fixture app; the point is the worker machinery, not TLS.

import { mkdtemp, rm } from "node:fs/promises";
import { createServer, type Server } from "node:http";
import * as os from "node:os";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { resetActivePreviewChecks } from "../../src/preview/preview-check-cancellation";
import { resolvePreviewCheckWorker, runPreviewCheck } from "../../src/preview/preview-check-runner";
import type { PreviewGatewayAccessResult, PreviewGatewayBridge } from "../../src/preview/preview-gateway-contract";

const ITEST_ENABLED = process.env.KANBAN_PREVIEW_CHECK_ITEST === "1";

/**
 * The real browser cache, captured before this suite redirects HOME. The tests
 * isolate HOME (repository rule), and the worker env resolves the cache through
 * the process home — so the deployment's own override is pinned here exactly as
 * an operator would pin it.
 */
const REAL_BROWSER_PATH = (() => {
	const fromEnv = process.env.PLAYWRIGHT_BROWSERS_PATH?.trim();
	if (fromEnv) {
		return fromEnv;
	}
	// The vitest test environment redirects HOME to a per-file temp dir before
	// this module loads, so the process home is not the operator home here. The
	// OS user database is immune to that override.
	const realHome = os.userInfo().homedir;
	return realHome && realHome.trim().length > 0
		? join(realHome, process.platform === "darwin" ? "Library/Caches/ms-playwright" : ".cache/ms-playwright")
		: undefined;
})();

let home: string;
let previousHome: string | undefined;
let previousUserProfile: string | undefined;
let gateway: Server;
let probe: Server;
let gatewayUrl: string;
let probeUrl: string;
let probeHits: number;

function fixtureHtml(probeTarget: string): string {
	return `<!doctype html>
<html>
	<head><title>Fixture preview</title></head>
	<body>
		<h1>Backlog</h1>
		<div data-task-id="demo1">Add a Preview section to README.md</div>
		<div id="probe-result">pending</div>
		<script>
			fetch(${JSON.stringify(probeTarget)})
				.then(() => { document.getElementById("probe-result").textContent = "fetch-ok"; })
				.catch(() => { document.getElementById("probe-result").textContent = "fetch-blocked"; });
		</script>
	</body>
</html>`;
}

async function listen(server: Server): Promise<string> {
	await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
	const address = server.address();
	const port = typeof address === "object" && address !== null ? address.port : 0;
	return `http://127.0.0.1:${String(port)}`;
}

beforeEach(async () => {
	probeHits = 0;
	if (REAL_BROWSER_PATH !== undefined) {
		process.env.PLAYWRIGHT_BROWSERS_PATH = REAL_BROWSER_PATH;
	}
	home = await mkdtemp(join(tmpdir(), "kanban-preview-check-itest-home-"));
	previousHome = process.env.HOME;
	previousUserProfile = process.env.USERPROFILE;
	process.env.HOME = home;
	process.env.USERPROFILE = home;
	probe = createServer((_request, response) => {
		probeHits += 1;
		response.writeHead(200, { "content-type": "text/plain" });
		response.end("probe");
	});
	const probeBase = await listen(probe);
	probeUrl = `${probeBase}/probe`;
	gateway = createServer((request, response) => {
		if (request.method === "POST" && request.url === "/__kanban/bootstrap") {
			request.resume();
			request.on("end", () => {
				response.writeHead(303, {
					location: "/",
					"set-cookie": "__Host-kanban_preview_session=itest-session; Path=/; HttpOnly; SameSite=Lax; Secure",
				});
				response.end();
			});
			return;
		}
		response.writeHead(200, { "content-type": "text/html; charset=utf-8" });
		response.end(fixtureHtml(probeUrl));
	});
	gatewayUrl = await listen(gateway);
});

afterEach(async () => {
	resetActivePreviewChecks();
	gateway.close();
	probe.close();
	if (previousHome === undefined) {
		delete process.env.HOME;
	} else {
		process.env.HOME = previousHome;
	}
	if (previousUserProfile === undefined) {
		delete process.env.USERPROFILE;
	} else {
		process.env.USERPROFILE = previousUserProfile;
	}
	await rm(home, { recursive: true, force: true });
});

function fakeBridge(): PreviewGatewayBridge {
	return {
		enabled: true,
		disabledReason: null,
		onGenerationReady: async () => ({ url: gatewayUrl }),
		onGenerationRetired: () => undefined,
		onWorkspaceRetired: () => undefined,
		requestAccess: async (): Promise<PreviewGatewayAccessResult> => ({
			ok: true,
			url: gatewayUrl,
			bootstrapUrl: `${gatewayUrl}/__kanban/bootstrap`,
			grant: "itest-grant",
			expiresAt: Date.now() + 60_000,
			reason: null,
		}),
		revokeAll: () => undefined,
		close: async () => undefined,
	};
}

(ITEST_ENABLED ? describe : describe.skip)("preview check worker integration", () => {
	it("runs the real Playwright worker against the fixture preview", async () => {
		const worker = resolvePreviewCheckWorker();
		expect(worker).not.toBeNull();
		const response = await runPreviewCheck(
			{
				getGateway: () => fakeBridge(),
				policy: { enabled: true, agents: ["pi"], timeoutMs: 90_000, maxConcurrent: 2 },
			},
			{
				scope: { workspaceId: "ws-itest", workspacePath: "/repo/itest" },
				taskId: "task-itest",
				generationId: "gen-itest",
				interactions: [
					{ action: "goto", route: "/" },
					{ action: "expectText", text: "fetch-blocked" },
				],
			},
		);
		expect(response.message).toBeNull();
		expect(response.ok).toBe(true);
		expect(response.result?.status).toBe("passed");
		expect(response.result?.totals).toEqual({ total: 1, passed: 1, failed: 0, skipped: 0 });
		// The ER-08 seam: the interactions run reports its verified route.
		expect(response.result?.verifiedRoute).toBe("/");
		expect(response.result?.testTarget).toBe("interactions");
		// The origin allow-list held: the fixture page's cross-origin fetch was
		// blocked at the context boundary and the probe server was never hit.
		expect(probeHits).toBe(0);
	}, 120_000);

	it("settles a real assertion failure with failed steps and a screenshot artifact", async () => {
		const worker = resolvePreviewCheckWorker();
		expect(worker).not.toBeNull();
		const response = await runPreviewCheck(
			{
				getGateway: () => fakeBridge(),
				policy: { enabled: true, agents: ["pi"], timeoutMs: 45_000, maxConcurrent: 2 },
			},
			{
				scope: { workspaceId: "ws-itest", workspacePath: "/repo/itest" },
				taskId: "task-itest",
				generationId: "gen-itest",
				interactions: [
					{ action: "goto", route: "/" },
					// Never true: the allow-list blocks the fetch, so "fetch-ok"
					// never appears. This exercises the real failure path.
					{ action: "expectText", text: "fetch-ok" },
				],
			},
		);
		expect(response.ok).toBe(false);
		expect(response.result?.status).toBe("failed");
		expect(response.result?.failedSteps.length).toBeGreaterThanOrEqual(1);
		expect(response.result?.artifacts.length).toBeGreaterThanOrEqual(1);
		expect(response.result?.verifiedRoute).toBeNull();
	}, 120_000);
});
