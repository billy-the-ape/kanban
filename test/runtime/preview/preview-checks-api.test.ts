import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import type { RuntimePreviewCheckResponse, RuntimePreviewStatusResponse } from "../../../src/core/api-contract";
import type { PreviewCheckRunInput } from "../../../src/preview/preview-check-runner";
import type { PreviewServiceScope } from "../../../src/preview/preview-registry";
import type { TaskPreviewService } from "../../../src/preview/preview-service";
import { createPreviewChecksApi, type PreviewCheckWriterIdentity } from "../../../src/trpc/preview-checks-api";

const SCOPE: PreviewServiceScope = { workspaceId: "ws-alpha", workspacePath: "/repo/alpha" };

const ENABLED_ENV: NodeJS.ProcessEnv = {
	KANBAN_PREVIEW_CHECKS_ENABLED: "1",
	KANBAN_PREVIEW_CHECK_AGENTS: "pi",
};

interface HarnessOptions {
	env?: NodeJS.ProcessEnv;
	state?: RuntimePreviewStatusResponse["state"];
	gatewayUrl?: string | null;
	generationId?: string | null;
	writer?: PreviewCheckWriterIdentity | null;
	/** Overrides the workspace path so a follow-hint test can point at a real mapping file. */
	workspacePath?: string;
	onRunCheck?: (input: PreviewCheckRunInput) => RuntimePreviewCheckResponse;
}

function statusResponse(
	state: RuntimePreviewStatusResponse["state"],
	gatewayUrl: string | null,
	generationId: string | null,
): RuntimePreviewStatusResponse {
	return {
		ok: true,
		taskId: "task-1",
		featureEnabled: true,
		runnerId: "container",
		state,
		stage: "ready",
		generationId,
		image: null,
		applicationPort: 4173,
		entryPath: "/",
		readinessPath: "/",
		startedAt: 1,
		readyAt: state === "ready" ? 2 : null,
		exitReason: null,
		failure: null,
		progress: [],
		dependencies: [],
		services: [],
		retainedQuotaMb: null,
		gatewayUrl,
		gatewayError: gatewayUrl === null && state === "ready" ? "no gateway origin for this generation." : null,
		worktreePath: "/repo/alpha/task-1",
		worktreeExists: true,
		worktreePrepared: true,
		taskEligible: true,
		blockers: [],
		profileIssues: [],
		staleProfile: false,
		logLines: 0,
		logsTruncated: false,
	};
}

function createHarness(options: HarnessOptions = {}) {
	const previousEnv: Record<string, string | undefined> = {};
	for (const key of [
		"KANBAN_PREVIEW_CHECKS_ENABLED",
		"KANBAN_PREVIEW_CHECK_AGENTS",
		"KANBAN_PREVIEW_CHECK_TIMEOUT_MS",
		"KANBAN_PREVIEW_CHECK_MAX_CONCURRENT",
	]) {
		previousEnv[key] = process.env[key];
		if (key in (options.env ?? ENABLED_ENV)) {
			const value = (options.env ?? ENABLED_ENV)[key];
			if (value === undefined) {
				delete process.env[key];
			} else {
				process.env[key] = value;
			}
		} else {
			delete process.env[key];
		}
	}
	const runInputs: PreviewCheckRunInput[] = [];
	const service = {
		getStatus: async () =>
			statusResponse(
				options.state ?? "ready",
				options.gatewayUrl === undefined ? "https://abc.preview.test" : options.gatewayUrl,
				options.generationId === undefined ? "gen-1" : options.generationId,
			),
	} as unknown as TaskPreviewService;
	const writer =
		options.writer === undefined ? { agentId: "pi", launchAttemptId: "attempt-1", active: true } : options.writer;
	const api = createPreviewChecksApi({
		getPreviewService: () => service,
		resolveTaskWriter: async () => writer,
		runCheck: (input) => {
			runInputs.push(input);
			return Promise.resolve(
				options.onRunCheck?.(input) ?? {
					ok: true,
					message: null,
					result: null,
				},
			);
		},
		warn: () => undefined,
	});
	return {
		api,
		runInputs,
		scope: { workspaceId: SCOPE.workspaceId, workspacePath: options.workspacePath ?? SCOPE.workspacePath },
		restore: () => {
			for (const [key, value] of Object.entries(previousEnv)) {
				if (value === undefined) {
					delete process.env[key];
				} else {
					process.env[key] = value;
				}
			}
		},
	};
}

describe("preview checks api", () => {
	it("refuses while the action is disabled, without touching anything", async () => {
		const harness = createHarness({ env: { KANBAN_PREVIEW_CHECKS_ENABLED: "0", KANBAN_PREVIEW_CHECK_AGENTS: "pi" } });
		try {
			const response = await harness.api.requestCheck(SCOPE, { taskId: "task-1", suite: "kanban-board" });
			expect(response.ok).toBe(false);
			expect(response.message).toContain("KANBAN_PREVIEW_CHECKS_ENABLED");
			expect(harness.runInputs).toHaveLength(0);
		} finally {
			harness.restore();
		}
	});

	it("answers a stopped preview with the exact operator message and no side effects", async () => {
		const harness = createHarness({ state: "stopped" });
		try {
			const response = await harness.api.requestCheck(SCOPE, {
				taskId: "task-1",
				suite: "kanban-board",
				attemptId: "attempt-1",
			});
			expect(response.ok).toBe(false);
			expect(response.message).toBe("Start environment in Preview");
			expect(response.result).toBeNull();
			expect(harness.runInputs).toHaveLength(0);
		} finally {
			harness.restore();
		}
	});

	it("refuses an absent preview the same way as a stopped one", async () => {
		const harness = createHarness({ state: "absent" });
		try {
			const response = await harness.api.requestCheck(SCOPE, {
				taskId: "task-1",
				suite: "kanban-board",
				attemptId: "attempt-1",
			});
			expect(response.message).toBe("Start environment in Preview");
		} finally {
			harness.restore();
		}
	});

	it("distinguishes a starting preview from a stopped one", async () => {
		const harness = createHarness({ state: "starting" });
		try {
			const response = await harness.api.requestCheck(SCOPE, {
				taskId: "task-1",
				suite: "kanban-board",
				attemptId: "attempt-1",
			});
			expect(response.message).toContain("still starting");
		} finally {
			harness.restore();
		}
	});

	it("refuses a ready preview that has no gateway origin", async () => {
		const harness = createHarness({ gatewayUrl: null });
		try {
			const response = await harness.api.requestCheck(SCOPE, {
				taskId: "task-1",
				suite: "kanban-board",
				attemptId: "attempt-1",
			});
			expect(response.ok).toBe(false);
			expect(response.message).toContain("gateway");
			expect(harness.runInputs).toHaveLength(0);
		} finally {
			harness.restore();
		}
	});

	it("requires suite or interactions, exactly one, and validates both", async () => {
		const harness = createHarness();
		try {
			const neither = await harness.api.requestCheck(SCOPE, { taskId: "task-1" });
			expect(neither.message).toContain("either an approved suite or");
			const both = await harness.api.requestCheck(SCOPE, {
				taskId: "task-1",
				suite: "kanban-board",
				interactions: [{ action: "expectText", text: "x" }],
			});
			expect(both.message).toContain("not both");
			const unknown = await harness.api.requestCheck(SCOPE, { taskId: "task-1", suite: "nope" });
			expect(unknown.message).toContain("Unknown check suite");
			const badRoute = await harness.api.requestCheck(SCOPE, {
				taskId: "task-1",
				interactions: [{ action: "goto", route: "https://evil.example" }],
			});
			expect(badRoute.ok).toBe(false);
			expect(harness.runInputs).toHaveLength(0);
		} finally {
			harness.restore();
		}
	});

	it("binds the request to the active writer session", async () => {
		const harness = createHarness({ writer: null });
		try {
			const response = await harness.api.requestCheck(SCOPE, { taskId: "task-1", suite: "kanban-board" });
			expect(response.message).toContain("No writer session");
		} finally {
			harness.restore();
		}
		const inactive = createHarness({ writer: { agentId: "pi", launchAttemptId: "attempt-1", active: false } });
		try {
			const response = await inactive.api.requestCheck(SCOPE, {
				taskId: "task-1",
				suite: "kanban-board",
				attemptId: "attempt-1",
			});
			expect(response.message).toContain("no active writer session");
		} finally {
			inactive.restore();
		}
	});

	it("rejects a stale or missing launch attempt token", async () => {
		const stale = createHarness();
		try {
			const response = await stale.api.requestCheck(SCOPE, {
				taskId: "task-1",
				suite: "kanban-board",
				attemptId: "some-other-attempt",
			});
			expect(response.message).toContain("stale launch attempt");
		} finally {
			stale.restore();
		}
		const missing = createHarness();
		try {
			const response = await missing.api.requestCheck(SCOPE, { taskId: "task-1", suite: "kanban-board" });
			expect(response.message).toContain("missing the launch attempt token");
		} finally {
			missing.restore();
		}
		// A session without an attempt token (pre-AA-S1) keeps working.
		const legacy = createHarness({ writer: { agentId: "pi", launchAttemptId: null, active: true } });
		try {
			const response = await legacy.api.requestCheck(SCOPE, { taskId: "task-1", suite: "kanban-board" });
			expect(response.ok).toBe(true);
			expect(legacy.runInputs).toHaveLength(1);
		} finally {
			legacy.restore();
		}
	});

	it("opts agent adapters in explicitly", async () => {
		const noAgents = createHarness({ env: { KANBAN_PREVIEW_CHECKS_ENABLED: "1" } });
		try {
			const response = await noAgents.api.requestCheck(SCOPE, {
				taskId: "task-1",
				suite: "kanban-board",
				attemptId: "attempt-1",
			});
			expect(response.message).toContain("KANBAN_PREVIEW_CHECK_AGENTS");
		} finally {
			noAgents.restore();
		}
		const wrongAgent = createHarness({
			writer: { agentId: "claude", launchAttemptId: "attempt-1", active: true },
		});
		try {
			const response = await wrongAgent.api.requestCheck(SCOPE, {
				taskId: "task-1",
				suite: "kanban-board",
				attemptId: "attempt-1",
			});
			expect(response.message).toContain("not enabled for this task's agent adapter");
		} finally {
			wrongAgent.restore();
		}
	});

	it("passes the bound generation and validated interactions to the runner", async () => {
		const harness = createHarness();
		try {
			const response = await harness.api.requestCheck(SCOPE, {
				taskId: "task-1",
				interactions: [{ action: "goto", route: "/demo-project?task=demo4" }],
				attemptId: "attempt-1",
			});
			expect(response.ok).toBe(true);
			expect(harness.runInputs).toHaveLength(1);
			expect(harness.runInputs[0]).toMatchObject({
				taskId: "task-1",
				generationId: "gen-1",
				interactions: [{ action: "goto", route: "/demo-project?task=demo4" }],
			});
			expect(harness.runInputs[0]?.suite).toBeUndefined();
		} finally {
			harness.restore();
		}
	});

	it("reads stored checks through the task-scoped store", async () => {
		const previousHome = process.env.HOME;
		const homeDir = await mkdtemp(join(tmpdir(), "kanban-preview-checks-api-home-"));
		process.env.HOME = homeDir;
		process.env.USERPROFILE = homeDir;
		const harness = createHarness();
		try {
			const empty = await harness.api.listChecks(SCOPE, { taskId: "task-1" });
			expect(empty.ok).toBe(true);
			expect(empty.results).toEqual([]);
			const missing = await harness.api.getCheck(SCOPE, { taskId: "task-1", checkId: "not-a-uuid" });
			expect(missing.ok).toBe(false);
		} finally {
			harness.restore();
			await rm(homeDir, { recursive: true, force: true });
			if (previousHome === undefined) {
				delete process.env.HOME;
				delete process.env.USERPROFILE;
			} else {
				process.env.HOME = previousHome;
			}
		}
	});

	// ── ER-08: the agent-declared follow hint rides along with a check ───────

	it("refuses a follow hint that names no declared route mapping", async () => {
		const harness = createHarness();
		try {
			const response = await harness.api.requestCheck(harness.scope, {
				taskId: "task-1",
				suite: "kanban-board",
				attemptId: "attempt-1",
				followHint: { route: "/not-a-declared-route" },
			});
			expect(response.ok).toBe(false);
			expect(response.message).toContain("follow hint");
			expect(harness.runInputs).toHaveLength(0);
		} finally {
			harness.restore();
		}
	});

	it("refuses a follow hint whose route is not a same-preview route", async () => {
		const harness = createHarness();
		try {
			const response = await harness.api.requestCheck(harness.scope, {
				taskId: "task-1",
				suite: "kanban-board",
				attemptId: "attempt-1",
				followHint: { route: "https://evil.example/x" },
			});
			expect(response.ok).toBe(false);
			expect(response.message).toContain("follow hint");
			expect(harness.runInputs).toHaveLength(0);
		} finally {
			harness.restore();
		}
	});

	it("passes a validated follow hint through to the run", async () => {
		const repoRoot = await mkdtemp(join(tmpdir(), "kanban-preview-checks-hint-"));
		const mappingsDir = join(repoRoot, ".cline", "kanban");
		await mkdir(mappingsDir, { recursive: true });
		await writeFile(
			join(mappingsDir, "preview-routes.json"),
			JSON.stringify({
				schemaVersion: 1,
				routes: [{ id: "board", match: ["web-ui"], route: "/demo-project", component: null }],
			}),
			"utf8",
		);
		const harness = createHarness({ workspacePath: repoRoot });
		try {
			const response = await harness.api.requestCheck(harness.scope, {
				taskId: "task-1",
				suite: "kanban-board",
				attemptId: "attempt-1",
				followHint: { route: "board", component: "board-root" },
			});
			expect(response.ok).toBe(true);
			expect(harness.runInputs).toHaveLength(1);
			expect(harness.runInputs[0]?.followHint).toEqual({ route: "board", component: "board-root" });
		} finally {
			harness.restore();
			await rm(repoRoot, { recursive: true, force: true });
		}
	});
});
