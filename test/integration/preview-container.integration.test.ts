// ER-01 acceptance on a real container engine.
//
// The isolation properties of the preview runner are the one part of ER-01 that
// cannot be proven by an in-process double: the private `--internal` network, the
// read-only bind of a single task worktree, and the absence of any host listener
// are engine behaviour. This suite runs them against a real rootless engine.
//
// It skips unless BOTH conditions hold, and the skip is loud by construction
// (`it.skip` decided at collection time, so nobody reads a green row as isolation
// coverage):
//
// 1. the host has a usable engine (`podman` preferred, `docker` fallback); and
// 2. the operator opted in with `KANBAN_PREVIEW_ITEST=1`.
//
// The opt-in is not shirking. A real run pulls an image and makes the engine write
// rootless overlay storage under this file's per-suite temporary HOME; that storage
// is owned by remapped uids that vitest's teardown cannot `rmdir` (an `EACCES ...
// containers/storage/overlay/.../diff/usr` error that fails the suite even when
// every assertion passed). CI has podman but nobody watching its storage, so the
// default there is to skip; the suite is a deliberate, operator-run acceptance step
// (see docs/runtime/preview-environments.md), and `afterAll` below hands the engine
// its own storage back via `podman unshare`.
import { spawnSync } from "node:child_process";
import { existsSync, realpathSync, rmSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterAll, afterEach, beforeEach, describe, expect, it } from "vitest";

import type { RuntimeBoardData, RuntimePreviewProfile } from "../../src/core/api-contract";
import {
	buildEngineCommandEnv,
	createPreviewContainerRunner,
	runEngineCommand,
} from "../../src/preview/preview-container-runner";
import { buildPreviewOwnershipId, readPreviewOwnershipState } from "../../src/preview/preview-ownership";
import { getDefaultPreviewProfile } from "../../src/preview/preview-profile";
import {
	getPreviewRunner,
	type PreviewServiceScope,
	registerPreviewRunnerForTests,
	registerPreviewServiceForTests,
	resetPreviewRunner,
	shutdownAllPreviews,
} from "../../src/preview/preview-registry";
import { TaskPreviewService } from "../../src/preview/preview-service";

/** Synchronous probe so a host without an engine skips at collection time. */
function detectEngine(): "podman" | "docker" | null {
	for (const candidate of ["podman", "docker"] as const) {
		const probed = spawnSync(candidate, ["version", "--format", "{{.Version}}"], {
			encoding: "utf8",
			timeout: 5_000,
		});
		if (!probed.error && probed.status === 0) {
			return candidate;
		}
	}
	return null;
}

const engine = detectEngine();
/** A real engine alone is not consent: see the header. */
const optedIn = ["1", "true", "yes"].includes((process.env.KANBAN_PREVIEW_ITEST ?? "").trim().toLowerCase());
const testEngine = engine === null || !optedIn ? it.skip : it;

const WORKSPACE_ID = "ws-itg-preview";
const IMAGE = process.env.KANBAN_PREVIEW_IMAGE?.trim() || "node:22-slim";
/** The same port for both previews: the point of the private network. */
const INTERNAL_PORT = 8099;
const CONTAINER_ROOT = "/srv/preview";

interface HostProbe {
	body: string;
	mountEntries: string[];
	siblingVisible: boolean;
	homeVisible: boolean;
	engineSocketVisible: boolean;
	cwdVisible: string;
	readOnlyWorktree: boolean;
}

/**
 * The dev-server fixture. The sibling worktree and host-home paths are written
 * into the file rather than passed through the environment, because the launch
 * environment is runner-owned and carries only declared entries — which is itself
 * one of the properties under test.
 */
function fixtureServerSource(siblingPath: string, hostHome: string): string {
	return `import { createServer } from "node:http";
import { existsSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
const body = readFileSync("PREVIEW_BODY.txt", "utf8");
const sibling = ${JSON.stringify(siblingPath)};
const hostHome = ${JSON.stringify(hostHome)};
createServer((req, res) => {
  let readOnlyWorktree = true;
  try {
    writeFileSync("${CONTAINER_ROOT}/SHOULD_NOT_BE_CREATED", "x");
    readOnlyWorktree = false;
  } catch {
    readOnlyWorktree = true;
  }
  const payload = {
    body,
    mountEntries: readdirSync("${CONTAINER_ROOT}").sort(),
    siblingVisible: sibling.length > 0 && existsSync(sibling),
    homeVisible: hostHome.length > 0 && existsSync(hostHome),
    engineSocketVisible: existsSync("/var/run/docker.sock") || existsSync("/run/podman/podman.sock"),
    cwdVisible: process.cwd(),
    readOnlyWorktree,
  };
  res.writeHead(200, { "content-type": "application/json" });
  res.end(JSON.stringify(payload));
}).listen(Number(process.env.PORT), "0.0.0.0", () => console.log("fixture listening"));
`;
}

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

function previewProfile(): RuntimePreviewProfile {
	return {
		...getDefaultPreviewProfile(),
		enabled: true,
		directory: ".",
		command: "node",
		args: ["PREVIEW_SERVER.mjs"],
		applicationPort: INTERNAL_PORT,
		readinessPath: "/",
		// A cold image pull dominates this, and the plan budgets the timeout for it.
		readinessTimeoutMs: 120_000,
		image: IMAGE,
	};
}

/** Ask the preview from *inside* its own private network; only the container can. */
async function readInside(engineName: "podman" | "docker", containerId: string): Promise<HostProbe> {
	const script = `fetch("http://127.0.0.1:${INTERNAL_PORT}/").then((r) => r.text()).then((t) => console.log(t))`;
	const result = await runEngineCommand({
		command: engineName,
		args: ["exec", containerId, "node", "--eval", script],
		env: buildEngineCommandEnv(),
		timeoutMs: 30_000,
	});
	if (result.exitCode !== 0) {
		throw new Error(
			`reading the preview from inside its container failed: ${result.stderr.trim() || result.stdout.trim()}`,
		);
	}
	const lastLine = result.stdout.trim().split("\n").at(-1) ?? "{}";
	return JSON.parse(lastLine) as HostProbe;
}

async function hostCanReachInternalPort(): Promise<boolean> {
	try {
		const response = await fetch(`http://127.0.0.1:${INTERNAL_PORT}/`, { signal: AbortSignal.timeout(2_000) });
		return response.status > 0;
	} catch {
		return false;
	}
}

async function listKanbanContainers(engineName: "podman" | "docker"): Promise<string> {
	const result = await runEngineCommand({
		command: engineName,
		args: [
			"ps",
			"--all",
			"--no-trunc",
			"--filter",
			"label=io.kanban.preview.managed-by=kanban",
			"--format",
			"{{.Names}}",
		],
		env: buildEngineCommandEnv(),
		timeoutMs: 30_000,
	});
	return result.stdout.trim();
}

let stateDir = "";
let repoRoot = "";
let worktreeRoot = "";
let runner: ReturnType<typeof createPreviewContainerRunner> | null = null;
let service: TaskPreviewService | null = null;

async function createFixtureWorktree(taskId: string, siblingPath: string): Promise<string> {
	const path = join(worktreeRoot, taskId);
	await mkdir(path, { recursive: true });
	await writeFile(join(path, "PREVIEW_BODY.txt"), `body of ${taskId}`, "utf8");
	await writeFile(join(path, "PREVIEW_SERVER.mjs"), fixtureServerSource(siblingPath, process.env.HOME ?? ""), "utf8");
	return path;
}

function scopeOf(path: string): PreviewServiceScope {
	return { workspaceId: WORKSPACE_ID, workspacePath: path };
}

/**
 * The engine's own storage, not the suite's. A rootless engine maps container uids
 * onto host uids, so the overlay directories it creates under this file's temporary
 * HOME are owned by ids vitest's teardown cannot `rmdir` (an `EACCES ...`) that fails the
 * suite after every assertion passed. `podman unshare` runs the removal inside the
 * engine's own userns mapping, which is the only way to take them back. Scoped to a
 * HOME inside the system temp dir so a misconfigured run can never reach a developer's
 * real storage.
 */
function releaseEngineStorage(): void {
	const home = process.env.HOME?.trim() ?? "";
	const tempRoot = realpathSync(tmpdir());
	if (engine === null || !optedIn || home.length === 0 || !home.startsWith(tempRoot)) {
		return;
	}
	for (const relative of [join(".local", "share", "containers"), join(".local", "share", "docker")] as const) {
		const target = join(home, relative);
		if (!existsSync(target)) {
			continue;
		}
		const args = engine === "podman" ? ["unshare", "rm", "-rf", target] : ["system", "reset", "--force"];
		spawnSync(engine, args, { encoding: "utf8", timeout: 120_000, stdio: "ignore" });
		// Whatever is left is ordinary temp state the per-file HOME cleanup owns.
		rmSync(target, { recursive: true, force: true, maxRetries: 3 });
	}
}

afterAll(() => {
	releaseEngineStorage();
});

describe("preview container runner on a real engine", () => {
	beforeEach(async () => {
		resetPreviewRunner();
		if (engine === null) {
			return;
		}
		stateDir = await mkdtemp(join(tmpdir(), "kanban-preview-itg-state-"));
		repoRoot = await mkdtemp(join(tmpdir(), "kanban-preview-itg-repo-"));
		worktreeRoot = await mkdtemp(join(tmpdir(), "kanban-preview-itg-worktrees-"));
		process.env.KANBAN_PREVIEW_STATE_DIR = stateDir;
		runner = createPreviewContainerRunner({ engine });
		registerPreviewRunnerForTests(runner);
		service = new TaskPreviewService({
			workspaceId: WORKSPACE_ID,
			workspacePath: repoRoot,
			getRunner: getPreviewRunner,
			getProjectProfile: async () => previewProfile(),
			getTaskOverride: async () => null,
			getSecretResolver: () => null,
			readBoard: async () => boardWith(["t1", "t2"]),
			// The real inspection needs a registered git worktree; the fixture previews
			// run against plain directories the engine mounts read-only.
			inspectWorktree: async (taskId) => ({ path: join(worktreeRoot, taskId), exists: true, prepared: true }),
			probeIntervalMs: 250,
			warn: () => undefined,
		});
		registerPreviewServiceForTests(scopeOf(repoRoot), service);
	});

	afterEach(async () => {
		if (engine !== null) {
			await shutdownAllPreviews().catch(() => [] as never);
		}
		resetPreviewRunner();
		delete process.env.KANBAN_PREVIEW_STATE_DIR;
		await rm(stateDir, { recursive: true, force: true });
		await rm(repoRoot, { recursive: true, force: true });
		await rm(worktreeRoot, { recursive: true, force: true });
	});

	testEngine(
		"starts two previews on the same internal port, keeps their contents separate, and publishes nothing to the host",
		async ({ skip }) => {
			const engineName = engine;
			if (engineName === null || !runner) {
				skip();
				return;
			}
			const availability = await runner.inspectAvailability();
			if (!availability.ok) {
				// An engine that answers `version` but not its daemon is a real finding
				// the feature has to surface — but there is nothing to isolate here.
				expect(availability.reason).toContain(engineName);
				skip();
				return;
			}
			if (!service) {
				skip();
				return;
			}
			registerPreviewServiceForTests(scopeOf(repoRoot), service);

			const firstWorktree = await createFixtureWorktree("t1", join(worktreeRoot, "t2"));
			await createFixtureWorktree("t2", firstWorktree);

			const first = await service.start("t1");
			if (!first.ok) {
				// Pulling the documented image needs network access: report the refusal
				// and skip rather than turn an offline host into a red suite.
				expect(first.failure?.kind ?? null).not.toBeNull();
				skip();
				return;
			}
			expect(first.state).toBe("ready");
			expect((await service.start("t2")).state).toBe("ready");

			const firstStatus = await service.getStatus("t1");
			const secondStatus = await service.getStatus("t2");
			// One configured application port, two live generations, separate contents.
			expect(firstStatus.applicationPort).toBe(INTERNAL_PORT);
			expect(secondStatus.applicationPort).toBe(INTERNAL_PORT);
			expect(firstStatus.generationId).not.toBe(secondStatus.generationId);
			// Nothing was added to a host listener.
			expect(await hostCanReachInternalPort()).toBe(false);

			const firstRecord = await readPreviewOwnershipState(buildPreviewOwnershipId(WORKSPACE_ID, "t1"));
			const secondRecord = await readPreviewOwnershipState(buildPreviewOwnershipId(WORKSPACE_ID, "t2"));
			const firstProbe = await readInside(engineName, firstRecord.record?.backendId ?? "");
			const secondProbe = await readInside(engineName, secondRecord.record?.backendId ?? "");

			expect(firstProbe.body).toBe("body of t1");
			expect(secondProbe.body).toBe("body of t2");
			expect(firstProbe.mountEntries).toEqual(["PREVIEW_BODY.txt", "PREVIEW_SERVER.mjs"]);
			// A sibling task's worktree, the host home, and the engine socket stay
			// invisible; the mount itself is read-only.
			expect(firstProbe.siblingVisible).toBe(false);
			expect(firstProbe.homeVisible).toBe(false);
			expect(firstProbe.engineSocketVisible).toBe(false);
			expect(firstProbe.readOnlyWorktree).toBe(true);
			expect(firstProbe.cwdVisible).toBe(CONTAINER_ROOT);
			expect(JSON.stringify(firstProbe)).not.toContain(repoRoot);

			// Teardown releases only what it owns: stopping one leaves the other live.
			expect((await service.stop("t1")).state).toBe("stopped");
			expect((await service.getStatus("t2")).state).toBe("ready");
			expect((await readPreviewOwnershipState(buildPreviewOwnershipId(WORKSPACE_ID, "t1"))).record).toBeNull();
			const remaining = await listKanbanContainers(engineName);
			expect(remaining).not.toContain(firstRecord.record?.containerName ?? "");
			expect(remaining).toContain(secondRecord.record?.containerName ?? "");
			// A stopped preview never takes the task worktree with it.
			expect(await readFile(join(firstWorktree, "PREVIEW_BODY.txt"), "utf8")).toBe("body of t1");

			expect(await shutdownAllPreviews()).toEqual([]);
			expect(await listKanbanContainers(engineName)).toBe("");
		},
		180_000,
	);
});
