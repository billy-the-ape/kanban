import { spawn } from "node:child_process";
import { mkdtemp, readdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { createServer, type Server } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import type { RuntimeAgentId } from "../../../src/core/api-contract";
import {
	cancelActiveChecksForGeneration,
	countActivePreviewChecks,
	resetActivePreviewChecks,
} from "../../../src/preview/preview-check-cancellation";
import {
	buildPreviewCheckWorkerEnv,
	type PreviewCheckRunnerDeps,
	type PreviewCheckWorker,
	parsePreviewCheckReport,
	redeemGatewayGrant,
	resolvePreviewCheckExtraOrigins,
	runPreviewCheck,
} from "../../../src/preview/preview-check-runner";
import { getPreviewCheckDir, getTaskPreviewChecksDir } from "../../../src/preview/preview-check-store";
import type { PreviewGatewayAccessResult, PreviewGatewayBridge } from "../../../src/preview/preview-gateway-contract";

let homeDir: string;
let previousHome: string | undefined;
let fixtureDir: string;
let gateway: Server;
let gatewayUrl: string;
let issuedGrants: number;

/** A minimal gateway stand-in: one bootstrap lane that issues the session cookie. */
function startFakeGateway(): Promise<{ server: Server; url: string }> {
	return new Promise((resolve) => {
		const server = createServer((request, response) => {
			if (request.method === "POST" && request.url === "/__kanban/bootstrap") {
				const chunks: Buffer[] = [];
				request.on("data", (chunk) => chunks.push(chunk));
				request.on("end", () => {
					const body = Buffer.concat(chunks).toString("utf8");
					let grant: unknown = null;
					try {
						grant = (JSON.parse(body) as { grant?: unknown }).grant;
					} catch {
						grant = null;
					}
					if (typeof grant !== "string" || grant.length === 0) {
						response.writeHead(401, { "content-type": "text/plain" });
						response.end("no grant");
						return;
					}
					issuedGrants += 1;
					response.writeHead(303, {
						location: "/demo-project",
						"set-cookie":
							"__Host-kanban_preview_session=test-session-token; Path=/; HttpOnly; SameSite=Lax; Secure",
					});
					response.end();
				});
				return;
			}
			response.writeHead(403);
			response.end();
		});
		server.listen(0, "127.0.0.1", () => {
			const address = server.address();
			const port = typeof address === "object" && address !== null ? address.port : 0;
			resolve({ server, url: `http://127.0.0.1:${String(port)}` });
		});
	});
}

function fakeBridge(): PreviewGatewayBridge {
	return {
		enabled: true,
		disabledReason: null,
		onGenerationReady: async () => ({ url: gatewayUrl }),
		onGenerationRetired: () => undefined,
		onWorkspaceRetired: () => undefined,
		requestAccess: async () => {
			const result: PreviewGatewayAccessResult = {
				ok: true,
				url: gatewayUrl,
				bootstrapUrl: `${gatewayUrl}/__kanban/bootstrap`,
				grant: "single-use-grant-token",
				expiresAt: Date.now() + 60_000,
				reason: null,
			};
			return result;
		},
		revokeAll: () => undefined,
		close: async () => undefined,
	};
}

/**
 * The fake worker stands in for `playwright test`: it reads the same env the
 * real worker receives, writes a JSON report (or hangs, or emits bounded
 * output), and exits. Its behavior is fully driven by env the test sets.
 */
function fakeWorkerScript(): string {
	return `
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";

const reportFile = process.env.KANBAN_PREVIEW_CHECK_REPORT_FILE;
const outputDir = process.env.KANBAN_PREVIEW_CHECK_OUTPUT_DIR;
const hang = process.env.FAKE_WORKER_HANG === "1";
if (hang) {
	// Never exit: the runner's wall-clock kill is what settles this run.
	setInterval(() => undefined, 1000);
} else {
	if (process.env.FAKE_WORKER_OUTPUT) {
		process.stdout.write(process.env.FAKE_WORKER_OUTPUT);
	}
	const screenshot = process.env.FAKE_WORKER_SCREENSHOT;
	if (screenshot === "1" && outputDir) {
		mkdirSync(join(outputDir, "test-failed-1"), { recursive: true });
		writeFileSync(join(outputDir, "test-failed-1", "failure.png"), Buffer.alloc(64, 3));
	}
	const report = {
		suites: [
			{
				title: "preview-checks",
				specs: [
					{
						title: process.env.FAKE_WORKER_TEST_TITLE ?? "seeded board renders",
						tests: [
							{
								status: process.env.FAKE_WORKER_RESULT ?? "passed",
								results: [
									{
										status: process.env.FAKE_WORKER_RESULT ?? "passed",
										...(process.env.FAKE_WORKER_ERROR
											? { error: { message: process.env.FAKE_WORKER_ERROR } }
											: {}),
									},
								],
							},
						],
					},
				],
			},
		],
	};
	if (reportFile) {
		mkdirSync(dirname(reportFile), { recursive: true });
		writeFileSync(reportFile, JSON.stringify(report));
	}
	const exitCode = process.env.FAKE_WORKER_RESULT === "failed" ? 1 : 0;
	process.exitCode = exitCode;
}
`;
}

async function setup(): Promise<void> {
	homeDir = await mkdtemp(join(tmpdir(), "kanban-preview-check-runner-home-"));
	previousHome = process.env.HOME;
	process.env.HOME = homeDir;
	process.env.USERPROFILE = homeDir;
	fixtureDir = await mkdtemp(join(tmpdir(), "kanban-preview-check-worker-"));
	await writeFile(join(fixtureDir, "playwright.preview-checks.config.ts"), "export default {};\n");
	const cliPath = join(fixtureDir, "fake-playwright-cli.mjs");
	await writeFile(cliPath, fakeWorkerScript());
	const started = await startFakeGateway();
	gateway = started.server;
	gatewayUrl = started.url;
	issuedGrants = 0;
}

beforeEach(async () => {
	await setup();
});

afterEach(async () => {
	resetActivePreviewChecks();
	gateway.close();
	if (previousHome === undefined) {
		delete process.env.HOME;
		delete process.env.USERPROFILE;
	} else {
		process.env.HOME = previousHome;
	}
	await rm(homeDir, { recursive: true, force: true });
	await rm(fixtureDir, { recursive: true, force: true });
});

function worker(): PreviewCheckWorker {
	return {
		webUiDir: fixtureDir,
		cliPath: join(fixtureDir, "fake-playwright-cli.mjs"),
		configPath: join(fixtureDir, "playwright.preview-checks.config.ts"),
	};
}

function runnerDeps(overrides: Partial<PreviewCheckRunnerDeps> = {}): PreviewCheckRunnerDeps {
	return {
		getGateway: () => fakeBridge(),
		resolveWorker: () => worker(),
		policy: { enabled: true, agents: ["pi"] as RuntimeAgentId[], timeoutMs: 10_000, maxConcurrent: 2 },
		...overrides,
	};
}

const SCOPE = { workspaceId: "ws-alpha", workspacePath: "/repo/alpha" };

function runInput(overrides: Record<string, unknown> = {}) {
	return {
		scope: SCOPE,
		taskId: "task-1",
		generationId: "gen-1",
		suite: "kanban-board",
		...overrides,
	};
}

describe("preview check worker env", () => {
	it("passes only the allow-list plus the check's own inputs", () => {
		const env = buildPreviewCheckWorkerEnv(
			{
				browsersPath: "/shared/ms-playwright",
				workDir: "/work",
				baseUrl: "https://abc.preview.test",
				storageStatePath: "/work/gateway-session.json",
				reportPath: "/work/report.json",
				outputDir: "/work/output",
				allowedOrigins: "https://abc.preview.test",
				testTimeoutMs: 30_000,
			},
			{
				PATH: "/usr/bin",
				LANG: "C.UTF-8",
				// Everything else in the operator environment must not cross over.
				ANTHROPIC_API_KEY: "secret",
				KANBAN_RUNTIME_PORT: "9999",
				HOME: "/real/home",
			},
		);
		expect(env.PATH).toBe("/usr/bin");
		expect(env.HOME).toBe(join("/work", "browser-home"));
		expect(env.ANTHROPIC_API_KEY).toBeUndefined();
		expect(env.KANBAN_RUNTIME_PORT).toBeUndefined();
		expect(env.KANBAN_PREVIEW_CHECK_BASE_URL).toBe("https://abc.preview.test");
		expect(env.PLAYWRIGHT_BROWSERS_PATH).toBe("/shared/ms-playwright");
	});
});

describe("preview check extra origins", () => {
	it("are loopback-only, bounded, and refused otherwise", () => {
		expect(resolvePreviewCheckExtraOrigins({}).origins).toEqual([]);
		expect(
			resolvePreviewCheckExtraOrigins({ KANBAN_PREVIEW_CHECK_EXTRA_ORIGINS: "http://127.0.0.1:4321" }).origins,
		).toEqual(["http://127.0.0.1:4321"]);
		expect(
			resolvePreviewCheckExtraOrigins({ KANBAN_PREVIEW_CHECK_EXTRA_ORIGINS: "https://example.com" }).issue,
		).toContain("loopback");
		const many = Array.from({ length: 5 }, (_, index) => `http://127.0.0.1:${4000 + index}`).join(",");
		expect(resolvePreviewCheckExtraOrigins({ KANBAN_PREVIEW_CHECK_EXTRA_ORIGINS: many }).issue).not.toBeNull();
	});
});

describe("preview check report parsing", () => {
	it("counts the last result of each test and keeps bounded failed steps", () => {
		const report = parsePreviewCheckReport(
			JSON.stringify({
				suites: [
					{
						specs: [
							{
								title: "passing",
								tests: [{ status: "passed", results: [{ status: "passed" }] }],
							},
							{
								title: "failing",
								tests: [
									{
										status: "failed",
										results: [{ status: "failed", error: { message: "expect(received)" } }],
									},
								],
							},
						],
					},
				],
			}),
		);
		expect(report?.totals).toEqual({ total: 2, passed: 1, failed: 1, skipped: 0 });
		expect(report?.failedSteps).toHaveLength(1);
		expect(report?.failedSteps[0]?.title).toBe("failing");
	});

	it("refuses shapes it cannot understand", () => {
		expect(parsePreviewCheckReport("not json")).toBeNull();
		expect(parsePreviewCheckReport(JSON.stringify({ weird: true }))).toEqual({
			totals: { total: 0, passed: 0, failed: 0, skipped: 0 },
			failedSteps: [],
		});
	});
});

describe("preview check gateway redemption", () => {
	it("consumes the grant and returns the session cookie", async () => {
		const session = await redeemGatewayGrant({
			bootstrapUrl: `${gatewayUrl}/__kanban/bootstrap`,
			grant: "single-use-grant-token",
		});
		expect(session).toEqual({ token: "test-session-token", hostname: "127.0.0.1" });
		expect(issuedGrants).toBe(1);
	});

	it("reports a refusal instead of guessing a session", async () => {
		const session = await redeemGatewayGrant({
			bootstrapUrl: `${gatewayUrl}/__kanban/bootstrap`,
			grant: "",
		});
		if ("error" in session) {
			expect(session.error).toContain("401");
		} else {
			throw new Error("expected the redemption to be refused");
		}
		expect(issuedGrants).toBe(0);
	});
});

describe("preview check runs", () => {
	it("passes a suite run, writes the record, and removes the work dir", async () => {
		const response = await runPreviewCheck(runnerDeps(), runInput());
		expect(response.ok).toBe(true);
		expect(response.result?.status).toBe("passed");
		expect(response.result?.suite).toBe("kanban-board");
		expect(response.result?.verifiedRoute).toBe("/demo-project");
		expect(response.result?.testTarget).toBe("kanban-board");
		expect(response.result?.totals.total).toBe(1);
		// The record is durable; the ephemeral work directory (session file
		// included) is gone.
		if (response.result === null) {
			throw new Error("expected a settled result");
		}
		const checkDir = getPreviewCheckDir("task-1", response.result.checkId);
		expect(checkDir).not.toBeNull();
		expect(await readFile(join(checkDir ?? "", "result.json"), "utf8")).toContain("passed");
		const entries = await readdir(checkDir ?? "");
		expect(entries).toContain("result.json");
		expect(entries).not.toContain("work");
	});

	it("settles a failing run with bounded failed steps and a screenshot artifact", async () => {
		const deps = runnerDeps({
			spawn: (command, args, options) =>
				spawn(command, args, {
					...options,
					env: {
						...options.env,
						FAKE_WORKER_RESULT: "failed",
						FAKE_WORKER_ERROR: "expect(locator).toBeVisible() failed",
						FAKE_WORKER_SCREENSHOT: "1",
					},
				}),
		});
		const response = await runPreviewCheck(deps, runInput());
		expect(response.ok).toBe(false);
		expect(response.result?.status).toBe("failed");
		expect(response.result?.failedSteps[0]?.title).toBe("seeded board renders");
		expect(response.result?.failedSteps[0]?.error).toContain("toBeVisible");
		expect(response.result?.artifacts.length).toBe(1);
		expect(response.result?.verifiedRoute).toBeNull();
	});

	it("refuses with the exact stopped-preview contract when the gateway is missing", async () => {
		const response = await runPreviewCheck({ ...runnerDeps(), getGateway: () => null }, runInput());
		expect(response.ok).toBe(false);
		expect(response.message).toContain("preview gateway");
	});

	it("enforces the per-task single-check rule", async () => {
		// The first run hangs, so it is deterministically still in flight when the
		// second request arrives (a fixed sleep raced the fake worker's exit on
		// slow CI runners and let the second run through).
		const deps = runnerDeps({
			spawn: (command, args, options) =>
				spawn(command, args, { ...options, env: { ...options.env, FAKE_WORKER_HANG: "1" } }),
		});
		const first = runPreviewCheck(
			deps,
			runInput({ suite: undefined, interactions: [{ action: "goto", route: "/" }] }),
		);
		for (let attempt = 0; attempt < 100 && countActivePreviewChecks() < 1; attempt += 1) {
			await new Promise((resolve) => setTimeout(resolve, 20));
		}
		expect(countActivePreviewChecks()).toBe(1);
		// The first run is in flight; a second run for the same task must refuse.
		const second = await runPreviewCheck(
			deps,
			runInput({ suite: undefined, interactions: [{ action: "goto", route: "/" }] }),
		);
		expect(second.ok).toBe(false);
		expect(second.message).toContain("already running");
		cancelActiveChecksForGeneration("task-1", "gen-1");
		const firstResponse = await first;
		expect(firstResponse.result?.status).toBe("cancelled");
	});

	it("runs two tasks concurrently up to the global cap", async () => {
		const deps = runnerDeps({
			policy: { enabled: true, agents: ["pi"], timeoutMs: 10_000, maxConcurrent: 2 },
			spawn: (command, args, options) =>
				spawn(command, args, { ...options, env: { ...options.env, FAKE_WORKER_HANG: "1" } }),
		});
		const first = runPreviewCheck(deps, runInput({ taskId: "task-a" }));
		const second = runPreviewCheck(deps, runInput({ taskId: "task-b" }));
		// Wait until both runs are active (the spawn is async).
		for (let attempt = 0; attempt < 100 && countActivePreviewChecks() < 2; attempt += 1) {
			await new Promise((resolve) => setTimeout(resolve, 20));
		}
		expect(countActivePreviewChecks()).toBe(2);
		cancelActiveChecksForGeneration("task-a", "gen-1");
		cancelActiveChecksForGeneration("task-b", "gen-1");
		const [firstResponse, secondResponse] = await Promise.all([first, second]);
		expect(firstResponse.result?.status).toBe("cancelled");
		expect(secondResponse.result?.status).toBe("cancelled");
		expect(countActivePreviewChecks()).toBe(0);
	});

	it("releases the registration and work dir when a pre-spawn step throws", async () => {
		// A transient failure between registration and the settle hand-off (here:
		// a rejecting gateway bridge) must not leak the registration — that would
		// refuse every later check for the task until the generation stops — and
		// must not strand the check's work directory.
		const rejectingBridge: PreviewGatewayBridge = {
			...fakeBridge(),
			requestAccess: async () => {
				throw new Error("gateway bridge exploded");
			},
		};
		const response = await runPreviewCheck(runnerDeps({ getGateway: () => rejectingBridge }), runInput());
		expect(response.ok).toBe(false);
		expect(response.message).toContain("gateway bridge exploded");
		expect(countActivePreviewChecks()).toBe(0);
		// The task is not blocked: the next run proceeds and passes.
		const followUp = await runPreviewCheck(runnerDeps(), runInput());
		expect(followUp.ok).toBe(true);
		// No work directory (the redeemed session file's home) is left behind.
		const checksDir = getTaskPreviewChecksDir("task-1");
		const entries = await readdir(checksDir).catch(() => [] as string[]);
		for (const entry of entries) {
			const workPath = join(checksDir, entry, "work");
			await expect(
				stat(workPath).then(
					() => "exists" as const,
					() => "absent" as const,
				),
			).resolves.toBe("absent");
		}
	});

	it("settles as cancelled when the owning generation stops, and discards late results", async () => {
		const deps = runnerDeps({
			spawn: (command, args, options) =>
				spawn(command, args, { ...options, env: { ...options.env, FAKE_WORKER_HANG: "1" } }),
		});
		const running = runPreviewCheck(deps, runInput());
		await new Promise((resolve) => setTimeout(resolve, 200));
		expect(countActivePreviewChecks()).toBe(1);
		const cancelled = cancelActiveChecksForGeneration("task-1", "gen-1");
		expect(cancelled).toBe(1);
		const response = await running;
		expect(response.ok).toBe(false);
		expect(response.result?.status).toBe("cancelled");
		expect(response.result?.message).toContain("generation stopped");
		expect(countActivePreviewChecks()).toBe(0);
	});

	it("settles as timed_out when the wall-clock limit is hit", async () => {
		const deps = runnerDeps({
			policy: { enabled: true, agents: ["pi"], timeoutMs: 1_000, maxConcurrent: 2 },
			spawn: (command, args, options) =>
				spawn(command, args, { ...options, env: { ...options.env, FAKE_WORKER_HANG: "1" } }),
		});
		const response = await runPreviewCheck(deps, runInput());
		expect(response.result?.status).toBe("timed_out");
		expect(response.ok).toBe(false);
	});

	it("bounds the recorded output excerpt", async () => {
		const deps = runnerDeps({
			spawn: (command, args, options) =>
				spawn(command, args, {
					...options,
					// Under the OS per-argument limit (128 KiB) but over both the
					// 64 KiB capture cap and the 4 KiB excerpt cap.
					env: { ...options.env, FAKE_WORKER_OUTPUT: "x".repeat(100_000) },
				}),
		});
		const response = await runPreviewCheck(deps, runInput());
		expect(response.result?.outputExcerpt.length).toBeLessThanOrEqual(5_000);
	});
});
