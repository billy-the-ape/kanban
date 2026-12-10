import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type {
	RuntimeBoardData,
	RuntimePreviewProfile,
	RuntimePreviewTaskOverride,
} from "../../../src/core/api-contract";
import { PREVIEW_MIN_READINESS_TIMEOUT_MS } from "../../../src/core/api-contract";
import { getPreviewDependencyTaskDir } from "../../../src/preview/preview-dependencies";
import {
	buildPreviewOwnershipId,
	getPreviewOwnershipPath,
	listPreviewOwnershipRecords,
	readPreviewOwnershipState,
	writePreviewOwnership,
} from "../../../src/preview/preview-ownership";
import { getDefaultPreviewProfile } from "../../../src/preview/preview-profile";
import type { PreviewSecretResolver, PreviewWorktreeContext } from "../../../src/preview/preview-service";
import {
	buildPreviewContainerName,
	findCardEligibility,
	TaskPreviewService,
} from "../../../src/preview/preview-service";
import { getPreviewServiceSecretPath } from "../../../src/preview/preview-service-secrets";
import { LoopbackFixturePreviewRunner, writeFixtureWorktreeContent } from "../../utilities/preview-fake-runner";

const WORKSPACE_ID = "ws-alpha";
const WORKSPACE_PATH = "/repo/alpha";

interface Harness {
	service: TaskPreviewService;
	runner: LoopbackFixturePreviewRunner;
	stateDir: string;
	worktrees: Map<string, string>;
	profile: RuntimePreviewProfile;
	ensureWorktree(taskId: string): Promise<string>;
	setProfile(profile: RuntimePreviewProfile | null): void;
	setOverride(override: RuntimePreviewTaskOverride | null): void;
	setWorktree(taskId: string, context: PreviewWorktreeContext): void;
	setBoard(board: RuntimeBoardData | null): void;
	releaseBlocked(): void;
}

type BoardColumnId = "backlog" | "in_progress" | "review" | "done" | "trash";

function boardWith(taskIds: string[] | string, columnId: BoardColumnId): RuntimeBoardData {
	const ids = Array.isArray(taskIds) ? taskIds : [taskIds];
	const columns: BoardColumnId[] = ["backlog", "in_progress", "review", "done", "trash"];
	return {
		columns: columns.map((id) => ({
			id,
			title: id,
			cards:
				id === columnId
					? ids.map((taskId) => ({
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

async function createHarness(): Promise<Harness> {
	const stateDir = await mkdtemp(join(tmpdir(), "kanban-preview-state-"));
	const repoRoot = await mkdtemp(join(tmpdir(), "kanban-preview-repo-"));
	const runner = new LoopbackFixturePreviewRunner();
	const worktrees = new Map<string, string>();
	const worktreeStates = new Map<string, PreviewWorktreeContext>();
	let profile: RuntimePreviewProfile | null = {
		...getDefaultPreviewProfile(),
		enabled: true,
		command: "node",
		args: ["server.mjs"],
		image: "node:22-slim",
		applicationPort: 4173,
	};
	let override: RuntimePreviewTaskOverride | null = null;
	let board: RuntimeBoardData | null = boardWith("t1", "in_progress");

	const ensureWorktree = async (taskId: string): Promise<string> => {
		const existing = worktrees.get(taskId);
		if (existing) {
			return existing;
		}
		const path = join(repoRoot, "worktrees", taskId);
		await mkdir(path, { recursive: true });
		worktrees.set(taskId, path);
		return path;
	};

	const service = new TaskPreviewService({
		workspaceId: WORKSPACE_ID,
		workspacePath: WORKSPACE_PATH,
		getRunner: async () => runner,
		getProjectProfile: async () => profile,
		getTaskOverride: async () => override,
		getSecretResolver: () => null,
		readBoard: async () => board,
		inspectWorktree: async (taskId) => {
			const context = worktreeStates.get(taskId);
			if (context) {
				return context;
			}
			const path = await ensureWorktree(taskId);
			return { path, exists: true, prepared: true };
		},
		probeIntervalMs: 5,
		warn: () => undefined,
	});

	return {
		service,
		runner,
		stateDir,
		worktrees,
		ensureWorktree: ensureWorktree,
		get profile() {
			return (profile ?? getDefaultPreviewProfile()) as RuntimePreviewProfile;
		},
		setProfile(next) {
			profile = next;
		},
		setOverride(next) {
			override = next;
		},
		setWorktree(taskId, context) {
			worktreeStates.set(taskId, context);
		},
		setBoard(next) {
			board = next;
		},
		releaseBlocked() {
			runner.options.releaseFails = true;
		},
	};
}

async function writeWorktreeBody(path: string, body: string): Promise<void> {
	await writeFile(join(path, "PREVIEW_BODY.txt"), body, "utf8");
}

/**
 * An ownership record for a generation this process never ran: exactly the state after a
 * crash or restart, where the record is the only handle to engine objects that may exist.
 */
async function writeOrphanOwnership(taskId: string): Promise<string> {
	const generationId = "gen-crashed";
	const ownershipId = `${WORKSPACE_ID}:${taskId}`;
	await writePreviewOwnership({
		ownershipId,
		workspaceId: WORKSPACE_ID,
		workspacePath: WORKSPACE_PATH,
		taskId,
		generationId,
		ownershipToken: "tokenforgenerationabcdef0123456789",
		runnerId: "loopback-fixture",
		backendId: "container-from-before",
		containerName: buildPreviewContainerName(WORKSPACE_ID, taskId, generationId),
		networkName: `kanban-preview-${WORKSPACE_ID}-${taskId}-gen-crashed`,
		image: "node:22-slim",
		internalPort: 4173,
		worktreePath: `/repo/alpha/.wt/${taskId}`,
		phase: "live",
		startedAt: 1,
		updatedAt: 1,
	});
	return ownershipId;
}

describe("TaskPreviewService lifecycle", () => {
	let harness: Harness;

	beforeEach(async () => {
		process.env.KANBAN_PREVIEW_STATE_DIR = await mkdtemp(join(tmpdir(), "kanban-preview-ownership-"));
		harness = await createHarness();
	});

	afterEach(async () => {
		await harness.runner.dispose();
		delete process.env.KANBAN_PREVIEW_STATE_DIR;
		await rm(harness.stateDir, { recursive: true, force: true });
	});

	it("refuses to launch when no runner is configured (the feature stays off)", async () => {
		const service = new TaskPreviewService({
			workspaceId: WORKSPACE_ID,
			workspacePath: WORKSPACE_PATH,
			getRunner: async () => null,
			getProjectProfile: async () => harness.profile,
			getTaskOverride: async () => null,
			getSecretResolver: () => null,
			readBoard: async () => boardWith("t1", "in_progress"),
			inspectWorktree: async () => ({ path: "/repo/alpha/.wt/t1", exists: true, prepared: true }),
			probeIntervalMs: 5,
		});
		const status = await service.getStatus("t1");
		expect(status.featureEnabled).toBe(false);
		expect(status.state).toBe("absent");
		const started = await service.start("t1");
		expect(started.ok).toBe(false);
		expect(started.failure?.kind).toBe("disabled");
		expect(harness.runner.launchCount).toBe(0);
	});

	it("reports a project that never configured a preview as disabled, not as misconfigured", async () => {
		// The defaults have an empty `command`, so inspecting a null project profile answered
		// "command: is required" for *every* task in an ordinary project: Start refused with a
		// `configuration` failure the operator never earned, and every status read repeated it.
		// Nothing configured and no override is absence.
		harness.setProfile(null);
		harness.setOverride(null);
		const started = await harness.service.start("t1");
		expect(started.ok).toBe(false);
		expect(started.failure?.kind).toBe("disabled");
		expect(started.failure?.message).toContain("No preview profile is configured");
		expect(harness.runner.launchCount).toBe(0);
		const status = await harness.service.getStatus("t1");
		// And the reads stop inventing work for the operator.
		expect(status.profileIssues).toEqual([]);
	});

	it("refuses a task without a prepared worktree and never prepares one itself", async () => {
		harness.setWorktree("t1", { path: "/repo/alpha/.wt/t1", exists: false, prepared: false });
		const started = await harness.service.start("t1");
		expect(started.ok).toBe(false);
		expect(started.failure?.kind).toBe("worktree");
		expect(started.blockers.join(" ")).toContain("does not exist yet");
		expect(harness.runner.launchCount).toBe(0);

		harness.setWorktree("t1", { path: "/repo/alpha/.wt/t1", exists: true, prepared: false });
		const unregistered = await harness.service.start("t1");
		expect(unregistered.ok).toBe(false);
		expect(unregistered.blockers.join(" ")).toContain("not registered");
	});

	it("refuses a card outside In Progress/In Review/Done", async () => {
		harness.setBoard(boardWith("t1", "backlog"));
		const started = await harness.service.start("t1");
		expect(started.ok).toBe(false);
		const status = await harness.service.getStatus("t1", { refresh: true });
		expect(status.taskEligible).toBe(false);
		expect(status.worktreePrepared).toBe(true);
		expect(findCardEligibility(boardWith("t1", "review"), "t1")).toEqual({ eligible: true });
		expect(findCardEligibility(boardWith("t1", "trash"), "t1")).toEqual({ eligible: false });
		expect(findCardEligibility(boardWith("t1", "done"), "t1")).toEqual({ eligible: true });
		expect(findCardEligibility(boardWith("other", "in_progress"), "t1")).toBeNull();
	});

	it("starts, becomes ready, and records ownership that no pid or port could provide", async () => {
		const worktree = await harness.ensureWorktree("t1");
		await writeWorktreeBody(worktree, "alpha body");
		const started = await harness.service.start("t1");
		expect(started.ok).toBe(true);
		expect(started.changed).toBe(true);
		expect(started.state).toBe("ready");
		expect(started.generationId).not.toBeNull();

		const status = await harness.service.getStatus("t1");
		expect(status).toMatchObject({ state: "ready", stage: "ready", applicationPort: 4173, worktreePrepared: true });
		expect(status.readyAt).not.toBeNull();

		const generationId = started.generationId ?? "";
		expect(await harness.runner.readBody(generationId)).toBe("alpha body");

		const ownershipId = `${WORKSPACE_ID}:t1`;
		const stored = await readPreviewOwnershipState(ownershipId);
		expect(stored.record).not.toBeNull();
		expect(stored.record?.phase).toBe("live");
		expect(stored.record?.generationId).toBe(generationId);
		expect(stored.unreadable).toBe(false);
		// The proof of ownership is the token, not an addressable pid/port.
		expect(stored.record?.ownershipToken).toHaveLength(40);
		expect(JSON.stringify(stored.record)).not.toContain("pid");

		const launch = harness.runner.lastLaunchFor("t1");
		expect(launch?.containerWorktreeRoot).toBe("/srv/preview");
		expect(launch?.mounts.map((mount) => mount.access)).toEqual(["read"]);

		const stopped = await harness.service.stop("t1");
		expect(stopped.state).toBe("stopped");
		expect((await readPreviewOwnershipState(ownershipId)).record).toBeNull();
		expect(harness.runner.releaseCount).toBe(1);
	});

	it("lets two tasks use the same internal application port and keeps their contents separate", async () => {
		harness.setBoard(boardWith(["t1", "t2"], "in_progress"));
		const first = await harness.service.start("t1");
		const second = await harness.service.start("t2");
		expect(first.generationId).not.toBe(second.generationId);
		expect(first.state).toBe("ready");
		expect(second.state).toBe("ready");
		const firstGenerationId = first.generationId ?? "";
		const secondGenerationId = second.generationId ?? "";
		// Same configured port, different private network: the point of the runner.
		expect(harness.runner.internalPortFor(firstGenerationId)).toBe(4173);
		expect(harness.runner.internalPortFor(secondGenerationId)).toBe(4173);
		const firstBody = await harness.runner.readBody(firstGenerationId);
		const secondBody = await harness.runner.readBody(secondGenerationId);
		// Separate contents: each generation only sees its own task worktree.
		expect(firstBody).not.toBe(secondBody);
		expect(firstBody).toContain("t1");
		expect(secondBody).toContain("t2");

		await harness.service.stop("t1");
		expect((await harness.service.getStatus("t2")).state).toBe("ready");
		expect(harness.runner.releaseCount).toBe(1);
	});

	it("a second Start is idempotent and never creates a second live generation", async () => {
		const first = await harness.service.start("t1");
		const second = await harness.service.start("t1");
		expect(second.changed).toBe(false);
		expect(second.generationId).toBe(first.generationId);
		expect(harness.runner.launchCount).toBe(1);
		expect(harness.runner.liveGenerationIds).toEqual([first.generationId]);
		const stoppedTwice = await harness.service.stop("t1");
		expect(stoppedTwice.state).toBe("stopped");
		const stoppedAgain = await harness.service.stop("t1");
		expect(stoppedAgain.changed).toBe(false);
		expect(harness.runner.releaseCount).toBe(1);
	});

	it("a Stop during readiness cancels the launch and releases what it created", async () => {
		harness.runner.options.launchDelayMs = 40;
		const launching = harness.service.start("t1");
		const stopped = await harness.service.stop("t1");
		await launching;
		expect(stopped.state).toBe("stopped");
		const status = await harness.service.getStatus("t1", { refresh: true });
		expect(status.state).toBe("stopped");
		expect(status.failure).toBeNull();
		expect(harness.runner.releaseCount).toBeGreaterThanOrEqual(1);
		expect((await readPreviewOwnershipState(`${WORKSPACE_ID}:t1`)).record).toBeNull();
	});

	it("a Stop is felt during a launch, not only after it ends", async () => {
		// The per-task mutation chain is held by `start()` for the whole launch, so a
		// Stop that merely queued behind it would not be felt until the readiness
		// timeout. The abort is raised before the chain is entered, so the readiness
		// loop exits on its next probe and the generation is torn down promptly.
		harness.runner.options.readyAfterMs = 5_000;
		const launching = harness.service.start("t1");
		await vi.waitFor(() => expect(harness.runner.launchesFor("t1")).toHaveLength(1));
		const stopStarted = Date.now();
		const stopped = await harness.service.stop("t1");
		const waitedMs = Date.now() - stopStarted;
		await launching;
		expect(stopped.state).toBe("stopped");
		expect(waitedMs).toBeLessThan(1_000);
		const status = await harness.service.getStatus("t1", { refresh: true });
		expect(status.state).toBe("stopped");
		expect(status.failure).toBeNull();
		expect((await readPreviewOwnershipState(`${WORKSPACE_ID}:t1`)).record).toBeNull();
	});

	it("a retried Stop re-attempts a release the engine refused", async () => {
		// A release that was not proven must stay retryable: an "already released"
		// answer would let the ownership record be deleted over a live container.
		const started = await harness.service.start("t1");
		const generationId = started.generationId ?? "";
		harness.runner.options.releaseFails = true;
		const blocked = await harness.service.stop("t1");
		expect(blocked.state).toBe("failed");
		const blockedReleases = harness.runner.releaseCount;
		expect((await readPreviewOwnershipState(`${WORKSPACE_ID}:t1`)).record?.generationId).toBe(generationId);

		harness.runner.options.releaseFails = false;
		const retried = await harness.service.stop("t1");
		expect(retried.state).toBe("stopped");
		expect(harness.runner.releaseCount).toBeGreaterThan(blockedReleases);
		expect(harness.runner.liveGenerationIds).toEqual([]);
		expect((await readPreviewOwnershipState(`${WORKSPACE_ID}:t1`)).record).toBeNull();
	});

	it("refuses to start over a generation whose release was never proven", async () => {
		// There is one ownership record per task. Starting a new generation over one
		// that still owns engine objects would overwrite the only handle to them.
		const started = await harness.service.start("t1");
		const generationId = started.generationId ?? "";
		harness.runner.options.releaseFails = true;
		expect((await harness.service.stop("t1")).state).toBe("failed");
		const launches = harness.runner.launchCount;

		const blocked = await harness.service.start("t1");
		expect(blocked.ok).toBe(false);
		expect(blocked.failure?.kind).toBe("ownership");
		expect(harness.runner.launchCount).toBe(launches);
		expect((await readPreviewOwnershipState(`${WORKSPACE_ID}:t1`)).record?.generationId).toBe(generationId);

		// Once the old generation is proven gone, Start works again.
		harness.runner.options.releaseFails = false;
		expect((await harness.service.stop("t1")).state).toBe("stopped");
		const retried = await harness.service.start("t1");
		expect(retried.state).toBe("ready");
		expect(retried.generationId).not.toBe(generationId);
		expect(harness.runner.launchCount).toBe(launches + 1);
	});

	it("a readiness timeout is a failed launch that releases its resources", async () => {
		harness.runner.options.neverReady = true;
		harness.setProfile({
			...harness.profile,
			// The profile validator's floor is the shortest timeout a launch may use.
			readinessTimeoutMs: PREVIEW_MIN_READINESS_TIMEOUT_MS,
		});
		const started = await harness.service.start("t1");
		expect(started.ok).toBe(false);
		expect(started.failure?.kind).toBe("readiness");
		const status = await harness.service.getStatus("t1", { refresh: true });
		expect(status.state).toBe("failed");
		expect(status.stage).toBe("failed");
		expect(harness.runner.releaseCount).toBe(1);
		expect((await readPreviewOwnershipState(`${WORKSPACE_ID}:t1`)).record).toBeNull();
	});

	it("a premature exit ends the generation, and a stale event from an older one is dropped", async () => {
		const started = await harness.service.start("t1");
		const generationId = started.generationId ?? "";
		harness.runner.emitExit(generationId, "exited with code 1", 1);
		const crashed = await harness.service.getStatus("t1", { refresh: true });
		expect(crashed.state).toBe("failed");
		expect(crashed.failure?.kind).toBe("exit");
		expect(crashed.exitReason).toBe("exited with code 1");

		const restarted = await harness.service.restart("t1");
		expect(restarted.generationId).not.toBe(generationId);
		expect(restarted.state).toBe("ready");
		// A late event from the generation that has already ended must be ignored.
		harness.runner.emitExit(generationId, "exited with code 1 (stale)", 1);
		const afterStale = await harness.service.getStatus("t1", { refresh: true });
		expect(afterStale.state).toBe("ready");
		expect(afterStale.generationId).toBe(restarted.generationId);

		const stopped = await harness.service.stop("t1");
		expect(stopped.state).toBe("stopped");
	});

	it("an explicit restart applies the saved profile as a new generation", async () => {
		const first = await harness.service.start("t1");
		harness.setProfile({ ...harness.profile, applicationPort: 4300 });
		const statusWhileStale = await harness.service.getStatus("t1", { refresh: true });
		expect(statusWhileStale.staleProfile).toBe(true);
		expect(statusWhileStale.applicationPort).toBe(4173);

		const restarted = await harness.service.restart("t1");
		expect(restarted.state).toBe("ready");
		expect(restarted.generationId).not.toBe(first.generationId);
		const status = await harness.service.getStatus("t1", { refresh: true });
		expect(status.applicationPort).toBe(4300);
		expect(status.staleProfile).toBe(false);
		expect(harness.runner.releaseCount).toBe(1);
	});

	it("reports a profile problem instead of launching a half-configured preview", async () => {
		harness.setProfile({ ...harness.profile, command: "/bin/sh" });
		const started = await harness.service.start("t1");
		expect(started.ok).toBe(false);
		expect(started.failure?.kind).toBe("configuration");
		const status = await harness.service.getStatus("t1", { refresh: true });
		expect(status.profileIssues.map((issue) => issue.field)).toContain("command");
		expect(harness.runner.launchCount).toBe(0);
	});

	it("resolves a secret reference at launch, never returns it, and redacts it from logs", async () => {
		const secret = "super-secret-token-value";
		const resolver: PreviewSecretResolver = {
			id: "test",
			resolve: async (reference) => (reference === "dev/token" ? secret : null),
		};
		const service = new TaskPreviewService({
			workspaceId: WORKSPACE_ID,
			workspacePath: WORKSPACE_PATH,
			getRunner: async () => harness.runner,
			getProjectProfile: async () => ({
				...getDefaultPreviewProfile(),
				enabled: true,
				command: "node",
				image: "node:22-slim",
				env: [{ kind: "secret_ref", name: "DEV_TOKEN", secretRef: "dev/token" }],
			}),
			getTaskOverride: async () => null,
			getSecretResolver: () => resolver,
			readBoard: async () => boardWith("t1", "in_progress"),
			inspectWorktree: async () => ({ path: await harness.ensureWorktree("t1"), exists: true, prepared: true }),
			probeIntervalMs: 5,
		});
		const started = await service.start("t1");
		expect(started.ok).toBe(true);
		const launch = harness.runner.lastLaunchFor("t1");
		expect(launch?.env.DEV_TOKEN).toBe(secret);
		// Runner-owned values are set last, and nothing of Kanban's environment is
		// inherited: the launch environment is exactly what was declared.
		expect(launch?.env.PATH).toBe("/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin");
		expect(launch?.env.HOME).toBe("/home/preview");
		expect(Object.keys(launch?.env ?? {}).filter((key) => !key.startsWith("KANBAN_") && key !== "DEV_TOKEN")).toEqual(
			expect.arrayContaining(["PATH", "HOME", "PORT", "HOST"]),
		);
		harness.runner.emitLog(started.generationId ?? "", `booting with DEV_TOKEN=${secret} and Bearer ${secret}`);
		const logs = service.getRecentLogs("t1");
		expect(logs.lines.join("\n")).toContain("[redacted]");
		expect(logs.lines.join("\n")).not.toContain(secret);
		await service.stop("t1");
	});

	it("refuses a launch whose secret reference cannot be resolved", async () => {
		const service = new TaskPreviewService({
			workspaceId: WORKSPACE_ID,
			workspacePath: WORKSPACE_PATH,
			getRunner: async () => harness.runner,
			getProjectProfile: async () => ({
				...getDefaultPreviewProfile(),
				enabled: true,
				command: "node",
				image: "node:22-slim",
				env: [{ kind: "secret_ref", name: "DEV_TOKEN", secretRef: "dev/missing" }],
			}),
			getTaskOverride: async () => null,
			getSecretResolver: () => ({ id: "test", resolve: async () => null }),
			readBoard: async () => boardWith("t1", "in_progress"),
			inspectWorktree: async () => ({ path: await harness.ensureWorktree("t1"), exists: true, prepared: true }),
			probeIntervalMs: 5,
		});
		const started = await service.start("t1");
		expect(started.ok).toBe(false);
		expect(started.failure?.kind).toBe("secret");
		expect(harness.runner.launchCount).toBe(0);
	});

	it("resolves a service env secret reference at launch and redacts it from logs", async () => {
		// A service's env is validated with the same rules as the app's, so a secret_ref there is a
		// legitimate declaration — it must be resolved and handed to the sidecar, not silently
		// dropped (the bug: only `kind === "plain"` entries reached the container).
		const secret = "service-secret-token-value";
		const resolver: PreviewSecretResolver = {
			id: "test",
			resolve: async (reference) => (reference === "cache/token" ? secret : null),
		};
		const service = new TaskPreviewService({
			workspaceId: WORKSPACE_ID,
			workspacePath: WORKSPACE_PATH,
			getRunner: async () => harness.runner,
			getProjectProfile: async () => ({
				...getDefaultPreviewProfile(),
				enabled: true,
				command: "node",
				image: "node:22-slim",
				services: [
					{
						id: "cache",
						image: "redis:7",
						port: 6379,
						readiness: { command: "redis-cli", args: ["ping"] },
						env: [{ kind: "secret_ref", name: "CACHE_TOKEN", secretRef: "cache/token" }],
					},
				],
			}),
			getTaskOverride: async () => null,
			getSecretResolver: () => resolver,
			readBoard: async () => boardWith("t1", "in_progress"),
			inspectWorktree: async () => ({ path: await harness.ensureWorktree("t1"), exists: true, prepared: true }),
			probeIntervalMs: 5,
		});
		const started = await service.start("t1");
		expect(started.ok).toBe(true);
		// The sidecar is provisioned with the resolved value, not silently missing it.
		const provisioned = harness.runner.provisionedServices;
		expect(provisioned).toHaveLength(1);
		expect(provisioned[0]?.env.CACHE_TOKEN).toBe(secret);
		// The resolved secret joins this launch's redaction set: a sidecar log that prints its env
		// cannot leak it into a status read.
		harness.runner.emitLog(started.generationId ?? "", `cache booting with CACHE_TOKEN=${secret}`);
		const logs = service.getRecentLogs("t1");
		expect(logs.lines.join("\n")).toContain("[redacted]");
		expect(logs.lines.join("\n")).not.toContain(secret);
		await service.stop("t1");
	});

	it("a cleanup that cannot prove its release is a blocker, not a silent success", async () => {
		await harness.service.start("t1");
		harness.releaseBlocked();
		const stopped = await harness.service.stop("t1");
		expect(stopped.ok).toBe(false);
		expect(stopped.failure?.kind).toBe("ownership");
		const cleanup = await harness.service.stopForTaskCleanup("t1");
		expect(cleanup.released).toBe(false);
		expect(cleanup.reason).toContain("generation");
		expect((await readPreviewOwnershipState(`${WORKSPACE_ID}:t1`)).record).not.toBeNull();
	});

	it("a cleanup after a failed launch is not blocked by that launch\u0027s failure", async () => {
		// The launch timed out and its own cleanup released the generation. A failure left
		// on the runtime afterwards used to be read as "resources may still exist", so the
		// task worktree could never be deleted, trashed, or shut down, and Stop kept
		// answering ok: false for a preview that had nothing left to release.
		harness.runner.options.neverReady = true;
		harness.setProfile({ ...harness.profile, readinessTimeoutMs: PREVIEW_MIN_READINESS_TIMEOUT_MS });
		const failed = await harness.service.start("t1");
		expect(failed.failure?.kind).toBe("readiness");
		expect((await readPreviewOwnershipState(`${WORKSPACE_ID}:t1`)).record).toBeNull();
		harness.runner.options.neverReady = false;

		const cleanup = await harness.service.stopForTaskCleanup("t1");
		expect(cleanup.released).toBe(true);
		expect(cleanup.reason).toBeNull();
		const stopped = await harness.service.stop("t1");
		expect(stopped.state).toBe("stopped");
		expect(stopped.failure ?? null).toBeNull();
		const status = await harness.service.getStatus("t1", { refresh: true });
		expect(status.failure).toBeNull();
	});

	it("releases an orphan from a previous process at cleanup and never relaunches it", async () => {
		const ownershipId = `${WORKSPACE_ID}:t1`;
		await writePreviewOwnership({
			ownershipId,
			workspaceId: WORKSPACE_ID,
			workspacePath: WORKSPACE_PATH,
			taskId: "t1",
			generationId: "gen-crashed",
			ownershipToken: "tokenforgenerationabcdef0123456789",
			runnerId: "loopback-fixture",
			backendId: "container-from-before",
			containerName: buildPreviewContainerName(WORKSPACE_ID, "t1", "gen-crashed"),
			networkName: "kanban-preview-ws-alpha-t1-gen-crashed",
			image: "node:22-slim",
			internalPort: 4173,
			worktreePath: "/repo/alpha/.wt/t1",
			phase: "live",
			startedAt: 1,
			updatedAt: 1,
		});
		const cleanup = await harness.service.stopForTaskCleanup("t1");
		expect(cleanup.released).toBe(true);
		expect(harness.runner.launchCount).toBe(0);
		expect(harness.runner.releaseCount).toBe(1);
		expect(harness.runner.releasedHandles[0]?.backendId).toBe("container-from-before");
		expect((await readPreviewOwnershipState(ownershipId)).record).toBeNull();
	});

	it("treats an ownership record it cannot read as unknown ownership rather than as nothing owned", async () => {
		const ownershipDir = join(process.env.KANBAN_PREVIEW_STATE_DIR ?? "", "ownership");
		await mkdir(ownershipDir, { recursive: true });
		// The store sanitizes `workspaceId:taskId` into a file name; an unreadable
		// record must never be treated as "nothing owned".
		await writeFile(join(ownershipDir, "ws-beta_3At2.json"), "{ not json", "utf8");
		const service = new TaskPreviewService({
			workspaceId: "ws-beta",
			workspacePath: "/repo/beta",
			getRunner: async () => harness.runner,
			getProjectProfile: async () => null,
			getTaskOverride: async () => null,
			getSecretResolver: () => null,
			readBoard: async () => null,
			inspectWorktree: async () => ({ path: "/repo/beta/.wt/t2", exists: false, prepared: false }),
			probeIntervalMs: 5,
		});
		const stopped = await service.stop("t2");
		expect(stopped.ok).toBe(false);
		expect(stopped.failure?.kind).toBe("ownership");
		const cleanup = await service.stopForTaskCleanup("t2");
		expect(cleanup.released).toBe(false);
		expect(cleanup.reason).toContain("could not be read");
		expect(harness.runner.releaseCount).toBe(0);
	});

	it("reads status repeatedly with zero new work: no fs, no board, no new snapshot", async () => {
		let worktreeReads = 0;
		let boardReads = 0;
		let profileReads = 0;
		const service = new TaskPreviewService({
			workspaceId: WORKSPACE_ID,
			workspacePath: WORKSPACE_PATH,
			getRunner: async () => harness.runner,
			getProjectProfile: async () => {
				profileReads += 1;
				return harness.profile;
			},
			getTaskOverride: async () => null,
			getSecretResolver: () => null,
			readBoard: async () => {
				boardReads += 1;
				return boardWith("t1", "in_progress");
			},
			inspectWorktree: async () => {
				worktreeReads += 1;
				return { path: await harness.ensureWorktree("t1"), exists: true, prepared: true };
			},
			probeIntervalMs: 5,
		});
		const started = await service.start("t1");
		expect(started.state).toBe("ready");
		const readsAfterStart = { worktreeReads, boardReads, profileReads };
		const first = await service.getStatus("t1");
		for (let index = 0; index < 2_000; index += 1) {
			// A repeated status read of an unchanged preview returns the identical
			// frozen snapshot and re-reads nothing: no config, board, or worktree I/O.
			expect(await service.getStatus("t1")).toBe(first);
		}
		expect(worktreeReads).toBe(readsAfterStart.worktreeReads);
		expect(boardReads).toBe(readsAfterStart.boardReads);
		expect(profileReads).toBe(readsAfterStart.profileReads);
		await service.stop("t1");
	});

	it("caps stored logs and reports that they were truncated", async () => {
		const started = await harness.service.start("t1");
		const generationId = started.generationId ?? "";
		for (let index = 0; index < 700; index += 1) {
			harness.runner.emitLog(generationId, `line ${index}`);
		}
		const logs = harness.service.getRecentLogs("t1", 500);
		expect(logs.lines).toHaveLength(500);
		expect(logs.truncated).toBe(true);
		expect(logs.lines.at(-1)).toBe("line 699");
		expect((await harness.service.getStatus("t1")).logLines).toBe(500);
		await harness.service.stop("t1");
	});

	it("leaves the task worktree intact when its preview is stopped", async () => {
		const worktree = await harness.ensureWorktree("t1");
		await writeFixtureWorktreeContent(worktree, "keep me");
		await harness.service.start("t1");
		await harness.service.stop("t1");
		expect(await readFile(join(worktree, "PREVIEW_BODY.txt"), "utf8")).toBe("keep me");
	});

	it("refuses to start over a stored generation it cannot prove released", async () => {
		// There is one ownership record per task. After a crash or restart there is no
		// in-memory runtime, so the stored record is the only handle to engine objects that
		// may still exist - and the launch would atomically replace it, orphaning the old
		// token, container and network forever.
		const ownershipId = await writeOrphanOwnership("t1");
		harness.runner.options.releaseFails = true;
		const blocked = await harness.service.start("t1");
		expect(blocked.ok).toBe(false);
		expect(blocked.failure?.kind).toBe("ownership");
		// The engine's own reason reaches the operator, not just a generic refusal.
		expect(blocked.failure?.message ?? "").toContain("refused to release");
		// Nothing launched, nothing forgotten: the old objects stay findable for a later Stop.
		expect(harness.runner.launchCount).toBe(0);
		expect((await readPreviewOwnershipState(ownershipId)).record?.backendId).toBe("container-from-before");
	});

	it("refuses to start when the stored ownership record cannot be read", async () => {
		// Ownership unknown is ownership unproven: writing over it would lose the handle just
		// as surely as releasing something that is still live.
		const ownershipId = `${WORKSPACE_ID}:t1`;
		await mkdir(join(process.env.KANBAN_PREVIEW_STATE_DIR ?? "", "ownership"), { recursive: true });
		await writeFile(getPreviewOwnershipPath(ownershipId), "{ not json", "utf8");
		const blocked = await harness.service.start("t1");
		expect(blocked.ok).toBe(false);
		expect(blocked.failure?.kind).toBe("ownership");
		expect(blocked.failure?.message ?? "").toContain("cannot read it");
		expect(harness.runner.launchCount).toBe(0);
	});

	it("does not report a cleanup as released while a Start is still queued", async () => {
		// The cleanup shortcut looks at in-memory runtimes and stored records, and a Start
		// registers neither until it is past `getRunner`, the stored-generation drain and the
		// profile read. Treat a queued operation as a generation in progress, or the worktree
		// delete is answered with "released", the caller removes the directory, and the Start
		// goes on to create a network and a container inside it.
		let openGate: () => void = () => undefined;
		const gate = new Promise<void>((resolve) => {
			openGate = resolve;
		});
		const service = new TaskPreviewService({
			workspaceId: WORKSPACE_ID,
			workspacePath: WORKSPACE_PATH,
			getRunner: async () => {
				await gate;
				return harness.runner;
			},
			getProjectProfile: async () => harness.profile,
			getTaskOverride: async () => null,
			getSecretResolver: () => null,
			readBoard: async () => boardWith("t1", "in_progress"),
			inspectWorktree: async () => ({ path: await harness.ensureWorktree("t1"), exists: true, prepared: true }),
			probeIntervalMs: 5,
			warn: () => undefined,
		});
		const started = service.start("t1");
		let cleanupSettled = false;
		const cleanup = service.stopForTaskCleanup("t1").then((outcome) => {
			cleanupSettled = true;
			return outcome;
		});
		// Let the cleanup's ownership read finish. With the shortcut it would already have
		// answered while the Start sits parked at `getRunner`.
		await new Promise((resolve) => setTimeout(resolve, 25));
		expect(cleanupSettled).toBe(false);
		expect(harness.runner.launchCount).toBe(0);

		openGate();
		const outcome = await cleanup;
		await started;
		expect(cleanupSettled).toBe(true);
		expect(outcome.released).toBe(true);
		// Anything the Start managed to create was released before cleanup claimed success.
		expect(harness.runner.releasedHandles).toHaveLength(harness.runner.launchCount);
		expect((await readPreviewOwnershipState(`${WORKSPACE_ID}:t1`)).record).toBeNull();
	});

	it("releases a previous process's generation before writing the new ownership record", async () => {
		const ownershipId = await writeOrphanOwnership("t1");
		const started = await harness.service.start("t1");
		expect(started.ok).toBe(true);
		// Released first, then replaced: the new record never shadows a live generation.
		expect(harness.runner.releaseCount).toBe(1);
		expect(harness.runner.releasedHandles[0]?.backendId).toBe("container-from-before");
		const stored = await readPreviewOwnershipState(ownershipId);
		expect(stored.record?.generationId).not.toBe("gen-crashed");
		expect(stored.record?.backendId).not.toBe("container-from-before");
		const stopped = await harness.service.stop("t1");
		expect(stopped.ok).toBe(true);
		expect((await readPreviewOwnershipState(ownershipId)).record).toBeNull();
	});

	it("lists the tasks a workspace still owns for shutdown reporting", async () => {
		await harness.service.start("t1");
		const { records } = await listPreviewOwnershipRecords();
		expect(records.map((record) => record.taskId)).toContain("t1");
		expect(await harness.service.listOwnedTaskIds()).toEqual(["t1"]);
		const stopped = await harness.service.stopAll();
		expect(stopped.stopped).toEqual(["t1"]);
		expect(stopped.blocked).toEqual([]);
	});

	it("cancels a launch that is still inside the engine work and releases it promptly", async () => {
		// ER-01 promises Stop cancels a launch in progress. That promise used to break exactly
		// here, in the engine work: `create` is where the image pull happens, it is budgeted in
		// minutes, and the task's lifecycle chain is held until the launch returns - so Stop, a
		// worktree delete, project removal and shutdown each queued behind a cold pull. What has
		// to unblock them is the abort killing the child, not the engine finishing.
		let blockedLaunch = false;
		const runner = new LoopbackFixturePreviewRunner({
			launchBlocksUntilAborted: true,
			onLaunchBlocked: () => {
				blockedLaunch = true;
			},
		});
		const service = new TaskPreviewService({
			workspaceId: WORKSPACE_ID,
			workspacePath: WORKSPACE_PATH,
			getRunner: async () => runner,
			getProjectProfile: async () => harness.profile,
			getTaskOverride: async () => null,
			getSecretResolver: () => null,
			readBoard: async () => boardWith("t1", "in_progress"),
			inspectWorktree: async () => ({ path: await harness.ensureWorktree("t1"), exists: true, prepared: true }),
			probeIntervalMs: 5,
			warn: () => undefined,
		});
		const started = service.start("t1");
		await vi.waitFor(() => expect(blockedLaunch).toBe(true));
		// The launch is parked at the engine, exactly as a pull would, with a `launching` ownership
		// record already written for it.
		expect((await readPreviewOwnershipState(`${WORKSPACE_ID}:t1`)).record?.phase).toBe("launching");

		const beganAt = Date.now();
		const stopped = await service.stop("t1");
		expect(Date.now() - beganAt).toBeLessThan(5_000);
		expect(stopped.ok).toBe(true);
		// A cancelled launch is a cancellation, not a broken profile: the start response carries no
		// failure, so the card does not keep an error for a pull the operator stopped on purpose.
		const startResponse = await started;
		expect(startResponse.failure ?? null).toBeNull();
		// Released through the stored record (the launch never returned a handle), and nothing is
		// left live or recorded for the task.
		expect(runner.releasedHandles.length).toBeGreaterThanOrEqual(1);
		expect(runner.liveGenerationIds).toEqual([]);
		expect((await readPreviewOwnershipState(`${WORKSPACE_ID}:t1`)).record).toBeNull();
		await runner.dispose();
	});

	it("records the engine that created a generation and still reads one that names none", async () => {
		// Cleanup must ask the engine that owns the objects. docker asked about a podman container
		// answers "no such labelled object", and an empty listing is what a release reads as
		// proven absence - so the engine has to outlive the process that picked it.
		await writePreviewOwnership({
			ownershipId: `${WORKSPACE_ID}:engine-a`,
			workspaceId: WORKSPACE_ID,
			workspacePath: WORKSPACE_PATH,
			taskId: "engine-a",
			generationId: "gen-engine-a",
			ownershipToken: "0123456789abcdef0123456789abcdef01234567",
			runnerId: "container",
			engine: "podman",
			backendId: "c1",
			containerName: "kanban-preview-engine-a",
			networkName: "kanban-preview-engine-a",
			image: "node:22-slim",
			internalPort: 5174,
			worktreePath: "/repo/alpha",
			phase: "live",
			startedAt: 1,
			updatedAt: 1,
		});
		const written = await readPreviewOwnershipState(`${WORKSPACE_ID}:engine-a`);
		expect(written.unreadable).toBe(false);
		expect(written.record?.engine).toBe("podman");

		// A record from a build that recorded no engine is *unknown* ownership, so it has to keep
		// parsing - dropping it here would read as "no record" and clear the way for a worktree
		// delete under a container whose engine is still running.
		const legacy = {
			ownershipId: `${WORKSPACE_ID}:engine-b`,
			workspaceId: WORKSPACE_ID,
			workspacePath: WORKSPACE_PATH,
			taskId: "engine-b",
			generationId: "gen-engine-b",
			ownershipToken: "0123456789abcdef0123456789abcdef01234567",
			runnerId: "container",
			backendId: "c2",
			containerName: "kanban-preview-engine-b",
			networkName: "kanban-preview-engine-b",
			image: "node:22-slim",
			internalPort: 5174,
			worktreePath: "/repo/alpha",
			phase: "live",
			startedAt: 1,
			updatedAt: 1,
		};
		await writeFile(getPreviewOwnershipPath(`${WORKSPACE_ID}:engine-b`), JSON.stringify(legacy), "utf8");
		const legacyState = await readPreviewOwnershipState(`${WORKSPACE_ID}:engine-b`);
		expect(legacyState.unreadable).toBe(false);
		// Parsed, not discarded: `null` here means "nobody knows which engine", which every
		// cleanup lane must treat as a blocker rather than as absence.
		expect(legacyState.record?.taskId).toBe("engine-b");
		expect(legacyState.record?.engine ?? null).toBeNull();
	});
});

// --- ER-05: services, setup steps, retained data, and the reset lane ----------

/**
 * A profile with one credentialed database sidecar and the ordered setup contract. Everything a
 * launch plan needs is declared here, so the lifecycle tests below observe provisioning, setup,
 * storage, and reset as engine-level facts on the fixture runner.
 */
function er05Profile(dataMode: "ephemeral" | "retained" = "retained"): RuntimePreviewProfile {
	return {
		...getDefaultPreviewProfile(),
		enabled: true,
		command: "node",
		args: ["server.mjs"],
		image: "node:22-slim",
		applicationPort: 4173,
		services: [
			{
				id: "db",
				image: "postgres:16",
				port: 5432,
				readiness: { command: "pg_isready", args: ["-q", "-U", "postgres"] },
				data: {
					mountPath: "/var/lib/postgresql/data",
					mode: dataMode,
					// The validator refuses a quota on an ephemeral volume: it dies with the generation.
					retentionMb: dataMode === "retained" ? 256 : null,
				},
				credentials: { username: "app", database: "appdb", urlScheme: "postgresql" },
			},
		],
		setup: {
			migrate: { command: "node", args: ["migrate.mjs"] },
			seed: { command: "node", args: ["seed.mjs"] },
		},
	};
}

describe("TaskPreviewService ER-05 lifecycle", () => {
	let harness: Harness;

	beforeEach(async () => {
		process.env.KANBAN_PREVIEW_STATE_DIR = await mkdtemp(join(tmpdir(), "kanban-preview-er05-"));
		harness = await createHarness();
		harness.setProfile(er05Profile());
		harness.setBoard(boardWith(["t1", "t2"], "in_progress"));
	});

	afterEach(async () => {
		await harness.runner.dispose();
		delete process.env.KANBAN_PREVIEW_STATE_DIR;
		await rm(harness.stateDir, { recursive: true, force: true });
	});

	it("provisions the declared service, runs migrate then seed, and gives the app generated credentials", async () => {
		const worktree = await harness.ensureWorktree("t1");
		await writeWorktreeBody(worktree, "t1 body");

		const started = await harness.service.start("t1");
		console.dir({ failure: started.failure, state: started.state }, { depth: 6 });
		expect(started.ok).toBe(true);
		expect(started.state).toBe("ready");

		// The service is provisioned on the generation's network under its own name, probed with the
		// image's own client, and mounted on a named volume.
		const provisioned = harness.runner.provisionedServices;
		expect(provisioned).toHaveLength(1);
		expect(provisioned[0]?.id).toBe("db");
		// The runner reaches the service by its container name on the private network; the app reaches
		// it by the in-network service name (asserted below via DB_HOST).
		expect(provisioned[0]?.host).toBe(provisioned[0]?.containerName);
		expect(provisioned[0]?.readinessCommand).toBe("pg_isready");
		expect(provisioned[0]?.volumeName).toBeTruthy();

		// The ordered contract: migrate strictly before seed, and only what the profile declared.
		expect(harness.runner.ranSetupSteps.map((step) => step.name)).toEqual(["migrate", "seed"]);

		// The app sees the generated trio and the client URL; the host is always the service name.
		const launch = harness.runner.lastLaunchFor("t1");
		expect(launch?.env.DB_HOST).toBe("db");
		expect(launch?.env.DB_USER).toBe("app");
		expect(launch?.env.DB_DATABASE).toBe("appdb");
		expect(launch?.env.DB_PASSWORD).toBeTruthy();
		expect(launch?.env.DATABASE_URL).toContain("@db:5432/appdb");

		// The ownership record was written *before* the first service container existed, and it names
		// the volume the generation owns.
		const stored = await readPreviewOwnershipState(`${WORKSPACE_ID}:t1`);
		expect(stored.record?.volumes?.map((volume) => volume.name)).toContain(provisioned[0]?.volumeName);
		expect(stored.record?.retainedQuotaMb).toBe(256);
		// ...and the generated password is nowhere in the record or the log stream.
		expect(JSON.stringify(stored.record)).not.toContain(launch?.env.DB_PASSWORD ?? "");
		harness.runner.emitLog(started.generationId ?? "", `booting with DB_PASSWORD=${launch?.env.DB_PASSWORD}`);
		const logs = harness.service.getRecentLogs("t1");
		expect(logs.lines.join("\n")).not.toContain(launch?.env.DB_PASSWORD ?? "");
		expect(logs.lines.join("\n")).toContain("[redacted]");

		await harness.service.stop("t1");
	});

	it("gives setup steps the runner-owned env the app launch gets", async () => {
		await harness.ensureWorktree("t1");

		const started = await harness.service.start("t1");
		expect(started.ok).toBe(true);

		// The setup container is `--read-only --user uid:gid`: without HOME, an image with no
		// passwd entry for that uid resolves it to the read-only root, and a migration writing
		// ~/.npm or ~/.cache (prisma migrate deploy, npm run db:migrate) fails with EROFS.
		expect(harness.runner.ranSetupSteps.map((step) => step.name)).toEqual(["migrate", "seed"]);
		for (const step of harness.runner.ranSetupSteps) {
			expect(step.env.HOME).toBe("/home/preview");
			expect(step.env.PATH).toBeTruthy();
			expect(step.env.NODE_ENV).toBe("development");
		}
		// The generated service env still reaches the steps alongside the runner-owned env.
		expect(harness.runner.ranSetupSteps[0]?.env.DB_PASSWORD).toBeTruthy();

		await harness.service.stop("t1");
	});

	it("gives two tasks on one profile independent service storage", async () => {
		await harness.ensureWorktree("t1");
		await harness.ensureWorktree("t2");
		const first = await harness.service.start("t1");
		const second = await harness.service.start("t2");
		expect(first.state).toBe("ready");
		expect(second.state).toBe("ready");

		const firstVolume = harness.runner.provisionedServices.find((service) => service.id === "db");
		const secondVolume = harness.runner.provisionedServices[1];
		// Same profile text, different names and different volumes: that is the isolation.
		expect(firstVolume?.volumeName).toBeTruthy();
		expect(secondVolume?.volumeName).toBeTruthy();
		expect(firstVolume?.volumeName).not.toBe(secondVolume?.volumeName);
		expect(firstVolume?.containerName).not.toBe(secondVolume?.containerName);

		// Seed both, mutate one, and the other is unaffected — the acceptance case for shared profiles.
		harness.runner.mutateServiceData(firstVolume?.volumeName ?? "", "t1-mutated");
		expect(harness.runner.readServiceData(firstVolume?.volumeName ?? "")).toBe("t1-mutated");
		expect(harness.runner.readServiceData(secondVolume?.volumeName ?? "")).toBe("seeded");

		await harness.service.stop("t1");
		await harness.service.stop("t2");
	});

	it("reports the retained quota from the profile when no runtime exists", async () => {
		// A runtime exists only after a `start` in *this* process, but a retained volume outlives
		// both a Stop and a Kanban restart. Without the profile-derived fallback the status would
		// report a null quota after a restart, and the Reset data control would be unreachable in
		// exactly the case the reset lane exists for.
		await harness.ensureWorktree("t1");

		const status = await harness.service.getStatus("t1");
		expect(status.state).toBe("absent");
		// The ER-05 profile declares one retained service with a 256 MB quota.
		expect(status.retainedQuotaMb).toBe(256);

		// And the reset lane itself works with no runtime in memory: it removes only this task's
		// retained data (none exists yet here, which is a proven removal, not a failure).
		const reset = await harness.service.resetTaskData("t1");
		expect(reset.ok).toBe(true);
		expect(reset.taskId).toBe("t1");
	});

	it("refuses a data reset while the generation is live", async () => {
		await harness.ensureWorktree("t1");
		await harness.service.start("t1");

		const reset = await harness.service.resetTaskData("t1");
		expect(reset.ok).toBe(false);
		expect(reset.blocked).toBe(true);
		expect(reset.reason).toMatch(/still running|stop it/i);
		// The refused reset touched nothing: the retained volume is still there with its data.
		const volume = harness.runner.provisionedServices[0]?.volumeName ?? "";
		expect(harness.runner.liveVolumeNames).toContain(volume);
		expect(harness.runner.readServiceData(volume)).toBe("seeded");

		await harness.service.stop("t1");
	});

	it("refuses a data reset when the ownership record cannot be read", async () => {
		await harness.ensureWorktree("t1");
		// A record this build cannot read is not a record that is absent: without it no generation
		// can be *shown* to own nothing (for example after a Kanban restart with a corrupt file),
		// and the destructive lane refuses like every other one here — the repo's
		// "absence must be proven" rule applied to the reset.
		const ownershipPath = getPreviewOwnershipPath(buildPreviewOwnershipId(WORKSPACE_ID, "t1"));
		await mkdir(dirname(ownershipPath), { recursive: true });
		await writeFile(ownershipPath, "{ not json", "utf8");

		const reset = await harness.service.resetTaskData("t1");
		expect(reset.ok).toBe(false);
		expect(reset.blocked).toBe(true);
		expect(reset.reason).toMatch(/could not be read/i);
		// Nothing was removed: the unreadable record is kept for an operator, not silently dropped.
		expect(harness.runner.removedVolumeNames).toHaveLength(0);
		expect(existsSync(ownershipPath)).toBe(true);
	});

	it("a reset after Stop removes only that task's retained data", async () => {
		await harness.ensureWorktree("t1");
		await harness.ensureWorktree("t2");
		await harness.service.start("t1");
		await harness.service.start("t2");
		const t1Volume = harness.runner.provisionedServices[0]?.volumeName ?? "";
		const t2Volume = harness.runner.provisionedServices[1]?.volumeName ?? "";
		expect(t1Volume).not.toBe(t2Volume);
		await harness.service.stop("t1");
		await harness.service.stop("t2");

		const reset = await harness.service.resetTaskData("t1");
		expect(reset.ok).toBe(true);
		expect(reset.removed).toBe(1);
		// Only the asking task's data went: the sibling's database is untouched.
		expect(harness.runner.removedVolumeNames).toEqual([t1Volume]);
		expect(harness.runner.readServiceData(t2Volume)).toBe("seeded");
		expect(harness.runner.readServiceData(t1Volume)).toBeNull();
	});

	it("a reset drops the task's dependency trees, not just trims them to the cap", async () => {
		await harness.ensureWorktree("t1");
		// Give the task more trees than the cap, so a prune (which trims to the cap) would be
		// distinguishable from the full drop the reset's comment promises.
		const taskDir = getPreviewDependencyTaskDir(WORKSPACE_ID, "t1");
		for (const key of ["tree-a", "tree-b", "tree-c"]) {
			await mkdir(join(taskDir, key), { recursive: true });
		}
		const reset = await harness.service.resetTaskData("t1");
		expect(reset.ok).toBe(true);
		// The whole task tree directory is gone, not trimmed to the cap.
		expect(existsSync(taskDir)).toBe(false);
	});

	it("project cleanup removes the retained data the profiles declared", async () => {
		await harness.ensureWorktree("t1");
		await harness.ensureWorktree("t2");
		await harness.service.start("t1");
		await harness.service.start("t2");
		await harness.service.stop("t1");
		await harness.service.stop("t2");
		expect(harness.runner.liveVolumeNames).toHaveLength(2);

		const removed = await harness.service.removeWorkspaceRetainedData();
		expect(removed?.ok).toBe(true);
		expect(removed?.removed).toBe(2);
		expect(harness.runner.liveVolumeNames).toEqual([]);
		expect(harness.runner.retainedRemovalScopes).toEqual([{ workspaceId: WORKSPACE_ID, taskId: null }]);
	});

	it("a failed setup step fails the launch, drops the ephemeral volume, and leaves no ownership record", async () => {
		harness.setProfile(er05Profile("ephemeral"));
		harness.runner.options.setupExitCodes = { migrate: 1 };
		await harness.ensureWorktree("t1");

		const started = await harness.service.start("t1");
		expect(started.ok).toBe(false);
		expect(started.failure?.kind).toBe("setup");
		// The app never started, and the failed launch released everything it touched: an ephemeral
		// volume is destroyed with the generation, and the ownership record is gone.
		expect(harness.runner.launchCount).toBe(0);
		expect(harness.runner.liveVolumeNames).toEqual([]);
		expect((await readPreviewOwnershipState(`${WORKSPACE_ID}:t1`)).record).toBeNull();
		expect(harness.runner.releaseCount).toBeGreaterThanOrEqual(1);
	});

	it("a Stop during migration cancels the launch and removes the partial resources", async () => {
		harness.setProfile(er05Profile("ephemeral"));
		harness.runner.options.setupBlocksUntilAborted = "migrate";
		await harness.ensureWorktree("t1");
		const migrationStarted = new Promise<void>((resolve) => {
			harness.runner.options.onSetupBlocked = resolve;
		});

		const launching = harness.service.start("t1");
		await migrationStarted;
		const stopped = await harness.service.stop("t1");
		await launching;

		expect(stopped.state).toBe("stopped");
		// The cancelled launch is a cancellation, not a broken environment: nothing is left behind.
		expect(harness.runner.launchCount).toBe(0);
		expect(harness.runner.liveVolumeNames).toEqual([]);
		expect((await readPreviewOwnershipState(`${WORKSPACE_ID}:t1`)).record).toBeNull();

		// An explicit retry creates consistent state: the same profile launches cleanly afterwards.
		delete harness.runner.options.setupBlocksUntilAborted;
		const retried = await harness.service.start("t1");
		expect(retried.state).toBe("ready");
		expect(harness.runner.launchCount).toBe(1);
		await harness.service.stop("t1");
	});

	it("treats a Stop while a setup step is starting as a cancellation, not a failed launch", async () => {
		// The shape the review called out: a profile with setup steps and **no services**, so the
		// step's run is where the generation network gets created. The real runSetupStep throws the
		// runner's plain cancellation Error when a Stop lands there (its abort guard, or
		// ensureNetwork mid-create). Without the wrap, handleLaunchFailure would classify that plain
		// Error as a `launch` failure and record the task `failed`; with it, the launch is a
		// cancellation and the runtime is `stopped` with no failure.
		harness.setProfile({
			...getDefaultPreviewProfile(),
			enabled: true,
			command: "node",
			image: "node:22-slim",
			applicationPort: 4173,
			setup: { migrate: { command: "node", args: ["migrate.mjs"] }, seed: null },
		});
		harness.runner.options.setupBlocksUntilAborted = "migrate";
		harness.runner.options.setupThrowsOnAbort = true;
		await harness.ensureWorktree("t1");
		const migrationStarted = new Promise<void>((resolve) => {
			harness.runner.options.onSetupBlocked = resolve;
		});

		const launching = harness.service.start("t1");
		await migrationStarted;
		const stopped = await harness.service.stop("t1");
		await launching;

		expect(stopped.state).toBe("stopped");
		const status = await harness.service.getStatus("t1");
		expect(status.state).toBe("stopped");
		expect(status.failure).toBeNull();
		expect(harness.runner.launchCount).toBe(0);
		expect(harness.runner.liveVolumeNames).toEqual([]);
	});

	it("a timed-out seed fails the launch the same way a non-zero exit does", async () => {
		harness.setProfile(er05Profile("ephemeral"));
		harness.runner.options.setupTimedOut = "seed";
		await harness.ensureWorktree("t1");

		const started = await harness.service.start("t1");
		expect(started.ok).toBe(false);
		expect(started.failure?.kind).toBe("setup");
		expect(harness.runner.launchCount).toBe(0);
		expect(harness.runner.liveVolumeNames).toEqual([]);
		expect((await readPreviewOwnershipState(`${WORKSPACE_ID}:t1`)).record).toBeNull();
	});

	it("Stop on a ready generation removes its ephemeral volume", async () => {
		// The live release lane reads the volumes off the *handle* it started with; a handle that
		// carries none leaves the volume behind on every Stop, which is only visible on the ready
		// path (a failed launch releases from the ownership record, which does carry them).
		harness.setProfile(er05Profile("ephemeral"));
		await harness.ensureWorktree("t1");
		const started = await harness.service.start("t1");
		expect(started.state).toBe("ready");
		const volume = harness.runner.provisionedServices[0]?.volumeName ?? "";
		expect(volume).not.toBe("");
		expect(harness.runner.liveVolumeNames).toContain(volume);

		const stopped = await harness.service.stop("t1");
		expect(stopped.state).toBe("stopped");
		expect(harness.runner.liveVolumeNames).toEqual([]);
		expect(harness.runner.removedVolumeNames).toEqual([volume]);
	});

	it("a setup step that echoes its own credentials does not leak them into the failure message", async () => {
		// The failure message reaches the status response and the UI without the log lane's redaction,
		// so the tail of a failed step is redacted before it is embedded.
		harness.setProfile(er05Profile("retained"));
		harness.runner.options.setupEchoesEnv = true;
		harness.runner.options.setupExitCodes = { migrate: 1 };
		await harness.ensureWorktree("t1");

		const started = await harness.service.start("t1");
		expect(started.ok).toBe(false);
		expect(started.failure?.kind).toBe("setup");
		const password = harness.runner.provisionedServices[0]?.env.DB_PASSWORD ?? "";
		expect(password).not.toBe("");
		expect(started.failure?.message ?? "").not.toContain(password);
		expect(started.failure?.message ?? "").toContain("[redacted]");
		// The log lane redacts it too, and the retained volume is untouched by a failed launch.
		expect(harness.service.getRecentLogs("t1").lines.join("\n")).not.toContain(password);
		expect(harness.runner.liveVolumeNames).toHaveLength(1);
	});

	it("hands a retained service the same generated password across generations", async () => {
		await harness.ensureWorktree("t1");
		const first = await harness.service.start("t1");
		expect(first.state).toBe("ready");
		await harness.service.stop("t1");
		const second = await harness.service.start("t1");
		expect(second.state).toBe("ready");

		const launches = harness.runner.launchesFor("t1");
		expect(launches).toHaveLength(2);
		const firstPassword = launches[0]?.env.DB_PASSWORD ?? "";
		const secondPassword = launches[1]?.env.DB_PASSWORD ?? "";
		expect(firstPassword).toBeTruthy();
		// The database image skips initialization on an existing data directory, so a fresh random
		// password per generation would leave the app connecting with a credential the stored database
		// never learned — and `pg_isready` would still pass, hiding it. A retained volume's password
		// is derived from the workspace seed and must be stable across generations.
		expect(secondPassword).toBe(firstPassword);

		// The service container is initialized with the same password the app connects with.
		expect(harness.runner.provisionedServices[0]?.env.DB_PASSWORD).toBe(firstPassword);
		expect(harness.runner.provisionedServices[1]?.env.DB_PASSWORD).toBe(secondPassword);

		await harness.service.stop("t1");
	});

	it("gives each ephemeral generation its own generated password", async () => {
		harness.setProfile(er05Profile("ephemeral"));
		await harness.ensureWorktree("t1");
		await harness.service.start("t1");
		await harness.service.stop("t1");
		await harness.service.start("t1");

		const launches = harness.runner.launchesFor("t1");
		expect(launches).toHaveLength(2);
		// An ephemeral volume dies with the generation, so every launch initializes a fresh database
		// and can safely use a fresh random password.
		expect(launches[0]?.env.DB_PASSWORD).toBeTruthy();
		expect(launches[1]?.env.DB_PASSWORD).not.toBe(launches[0]?.env.DB_PASSWORD);

		await harness.service.stop("t1");
	});

	it("removes the workspace seed only after retained data is proven gone", async () => {
		await harness.ensureWorktree("t1");
		await harness.service.start("t1");
		await harness.service.stop("t1");
		const seedPath = getPreviewServiceSecretPath(WORKSPACE_ID);
		expect(existsSync(seedPath)).toBe(true);

		// A blocked removal keeps the seed: deleting it while a retained volume lives would change
		// that volume's password on the next launch and reproduce the auth failure.
		harness.runner.options.retainedRemovalFails = true;
		const blocked = await harness.service.removeWorkspaceRetainedData();
		expect(blocked?.blocked).toBe(true);
		expect(existsSync(seedPath)).toBe(true);

		// A proven removal has nothing left to derive a password for, so the seed goes with it.
		harness.runner.options.retainedRemovalFails = false;
		const removed = await harness.service.removeWorkspaceRetainedData();
		expect(removed?.blocked).toBe(false);
		expect(existsSync(seedPath)).toBe(false);
	});
});
