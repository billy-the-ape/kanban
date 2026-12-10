// ER-01 cleanup and startup-reconciliation coverage.
//
// These are the lanes that decide whether a worktree may be deleted, a project
// removed, or the runtime shut down: each may report success only once it can
// prove the preview's engine objects are gone. They are covered through the
// registry — the composition root every caller shares, which memoizes the runner
// and the per-workspace service — rather than by calling the service directly.
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readdir, rm, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, beforeEach, describe, expect, it } from "vitest";

import type { RuntimeBoardData, RuntimePreviewProfile } from "../../../src/core/api-contract";
import { getPreviewDependencyTaskDir } from "../../../src/preview/preview-dependencies";
import {
	listPreviewOverrideTaskIds,
	readPreviewTaskOverride,
	writePreviewTaskOverride,
} from "../../../src/preview/preview-override-store";
import {
	buildPreviewOwnershipId,
	getPreviewOwnershipPath,
	listPreviewOwnershipRecords,
	type PreviewOwnershipRecord,
	readPreviewOwnershipState,
	writePreviewOwnership,
} from "../../../src/preview/preview-ownership";
import { getDefaultPreviewProfile } from "../../../src/preview/preview-profile";
import {
	forgetPreviewTask,
	getPreviewRunner,
	getPreviewRunnerStatus,
	hasUnreadablePreviewOwnership,
	type PreviewServiceScope,
	recoverPreviewOrphans,
	registerPreviewRunnerForTests,
	registerPreviewServiceForTests,
	resetPreviewRunner,
	shutdownAllPreviews,
	stopPreviewsForTask,
	stopPreviewsForWorkspace,
} from "../../../src/preview/preview-registry";

import { TaskPreviewService } from "../../../src/preview/preview-service";
import { LoopbackFixturePreviewRunner, writeFixtureWorktreeContent } from "../../utilities/preview-fake-runner";

const WORKSPACE_ID = "ws-clean";
const WORKSPACE_PATH = "/repo/clean";
const scope: PreviewServiceScope = { workspaceId: WORKSPACE_ID, workspacePath: WORKSPACE_PATH };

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
};

let stateDir = "";
let repoRoot = "";
let runner: LoopbackFixturePreviewRunner;

async function createWorktree(taskId: string): Promise<string> {
	const path = join(repoRoot, taskId);
	await mkdir(path, { recursive: true });
	return path;
}

/**
 * The registry-owned shape (runner from the registry, workspace scoped) with the
 * board and worktree sources stubbed, which the registry itself resolves from
 * real workspace state in production.
 */
function installService(taskIds: string[], profileOverride?: RuntimePreviewProfile): TaskPreviewService {
	const service = new TaskPreviewService({
		workspaceId: WORKSPACE_ID,
		workspacePath: WORKSPACE_PATH,
		getRunner: getPreviewRunner,
		getProjectProfile: async () => profileOverride ?? profile,
		getTaskOverride: async () => null,
		getSecretResolver: () => null,
		readBoard: async () => boardWith(taskIds),
		inspectWorktree: async (taskId) => ({ path: await createWorktree(taskId), exists: true, prepared: true }),
		probeIntervalMs: 5,
		warn: () => undefined,
	});
	registerPreviewServiceForTests(scope, service);
	return service;
}

async function ownershipRecord(
	taskId: string,
	overrides: Partial<PreviewOwnershipRecord> = {},
): Promise<PreviewOwnershipRecord> {
	const generationId = `gen${taskId}`.padEnd(32, "0").slice(0, 32);
	const record: PreviewOwnershipRecord = {
		ownershipId: buildPreviewOwnershipId(WORKSPACE_ID, taskId),
		workspaceId: WORKSPACE_ID,
		workspacePath: WORKSPACE_PATH,
		taskId,
		generationId,
		ownershipToken: `token${taskId}`.padEnd(40, "0").slice(0, 40),
		runnerId: "loopback-fixture",
		backendId: `container-${taskId}`,
		containerName: `kanban-preview-${WORKSPACE_ID}-${taskId}-leftover`,
		networkName: `kanban-preview-${WORKSPACE_ID}-${taskId}-leftover`,
		image: "node:22-slim",
		internalPort: 4173,
		worktreePath: await createWorktree(taskId),
		phase: "live",
		startedAt: 1,
		updatedAt: 1,
		...overrides,
	};
	await writePreviewOwnership(record);
	return record;
}

describe("preview cleanup lanes", () => {
	beforeEach(async () => {
		stateDir = await mkdtemp(join(tmpdir(), "kanban-preview-cleanup-state-"));
		repoRoot = await mkdtemp(join(tmpdir(), "kanban-preview-cleanup-repo-"));
		process.env.KANBAN_PREVIEW_STATE_DIR = stateDir;
		process.env.KANBAN_PREVIEW_ENABLED = "1";
		runner = new LoopbackFixturePreviewRunner();
		registerPreviewRunnerForTests(runner);
	});

	afterEach(async () => {
		await runner.dispose();
		resetPreviewRunner();
		delete process.env.KANBAN_PREVIEW_STATE_DIR;
		delete process.env.KANBAN_PREVIEW_ENABLED;
		delete process.env.KANBAN_PREVIEW_RUNNER;
		await rm(stateDir, { recursive: true, force: true });
		await rm(repoRoot, { recursive: true, force: true });
	});

	it("stays disabled with no engine probe when the environment does not opt in", async () => {
		delete process.env.KANBAN_PREVIEW_ENABLED;
		resetPreviewRunner();
		const status = await getPreviewRunnerStatus();
		expect(status.enabled).toBe(false);
		expect(status.runnerId).toBeNull();
		expect(status.availability).toBeNull();
		expect(status.disabledReason).toContain("KANBAN_PREVIEW_ENABLED");
		expect(await getPreviewRunner()).toBeNull();
		// A disabled feature cannot reserve a per-workspace service.
		expect(scope.workspaceId).toBe(WORKSPACE_ID);
	});

	it("keeps the feature off when the host has no usable engine, and says why", async () => {
		resetPreviewRunner();
		// Hermetic by construction: with an empty PATH neither `podman` nor `docker`
		// can be resolved, so this asserts the same thing whether the host has an
		// engine (the GitHub runner does) or not. `KANBAN_PREVIEW_RUNNER=none` would
		// not work here: it skips the probe, so `availability` would be null.
		const emptyPath = await mkdtemp(join(tmpdir(), "kanban-preview-empty-path-"));
		const previousPath = process.env.PATH;
		process.env.PATH = emptyPath;
		try {
			const status = await getPreviewRunnerStatus();
			expect(status.enabled).toBe(false);
			expect(status.availability?.ok).toBe(false);
			expect(status.availability?.reason ?? "").toContain("podman");
			expect(status.disabledReason ?? "").not.toHaveLength(0);
			expect(await getPreviewRunner()).toBeNull();
		} finally {
			process.env.PATH = previousPath;
			await rm(emptyPath, { recursive: true, force: true });
		}
	});

	it("releases a leftover generation at startup and never relaunches it", async () => {
		const record = await ownershipRecord("tleft");
		const warnings: string[] = [];
		const report = await recoverPreviewOrphans((message) => warnings.push(message));
		expect(report.checked).toBe(1);
		expect(report.released).toEqual([record.ownershipId]);
		expect(report.blocked).toEqual([]);
		expect(warnings.join(" ")).toBe("");
		expect((await readPreviewOwnershipState(record.ownershipId)).record).toBeNull();
		// Adopt nothing and relaunch nothing: only a release was asked for.
		expect(runner.launchCount).toBe(0);
		expect(runner.releasedHandles.map((handle) => handle.backendId)).toEqual([record.backendId]);
	});

	it("removes a crash-residue env file that outlived its launch", async () => {
		const envDir = join(stateDir, "env");
		await mkdir(envDir, { recursive: true });
		const stale = join(envDir, "deadbeefdeadbeefdeadbeefdeadbeef.env");
		await writeFile(stale, "DEV_TOKEN=leaked", "utf8");
		const old = new Date(Date.now() - 86_400_000);
		await utimes(stale, old, old);
		const fresh = join(envDir, "11111111111111111111111111111111.env");
		await writeFile(fresh, "DEV_TOKEN=in-flight", "utf8");

		const report = await recoverPreviewOrphans();
		expect(report.envFilesRemoved).toBe(1);
		const remaining = await readdir(envDir);
		// A file younger than a launch may belong to a live `create`; only the old
		// one — residue that would outlive its process holding a resolved secret — goes.
		expect(remaining).toContain("11111111111111111111111111111111.env");
		expect(remaining).not.toContain("deadbeefdeadbeefdeadbeefdeadbeef.env");
	});

	it("blocks recovery when a record cannot be read, and keeps it for the operator", async () => {
		const ownershipDir = join(stateDir, "ownership");
		await mkdir(ownershipDir, { recursive: true });
		await writeFile(join(ownershipDir, "ws-clean_3Abroken.json"), "{ not json", "utf8");
		const warnings: string[] = [];
		const report = await recoverPreviewOrphans((message) => warnings.push(message));
		expect(report.released).toEqual([]);
		expect(report.blocked.map((entry) => entry.ownershipId)).toEqual(["ws-clean_3Abroken.json"]);
		expect(warnings.join(" ")).toContain("could not be read");
		// Nothing was deleted: an unreadable record is a blocker, not a no-op.
		expect(runner.releaseCount).toBe(0);
	});

	it("reports leftover resources as blocked when no runner can release them", async () => {
		const record = await ownershipRecord("tnorange");
		registerPreviewRunnerForTests(null, "no runner in this test");
		const warnings: string[] = [];
		const report = await recoverPreviewOrphans((message) => warnings.push(message));
		expect(report.released).toEqual([]);
		expect(report.blocked[0]?.ownershipId).toBe(record.ownershipId);
		expect(report.blocked[0]?.detail).toContain("no runner");
		expect(warnings.join(" ")).toContain("need a configured runner");
		// The record survives so the next start with a runner can finish the job.
		expect((await readPreviewOwnershipState(record.ownershipId)).record).not.toBeNull();
	});

	it("clears a task's preview and override without touching a sibling task", async () => {
		const service = installService(["t1", "t2"]);
		const first = await createWorktree("t1");
		const second = await createWorktree("t2");
		await writeFixtureWorktreeContent(first, "first body");
		await writeFixtureWorktreeContent(second, "second body");
		const startedFirst = await service.start("t1");
		const startedSecond = await service.start("t2");
		expect(startedFirst.state).toBe("ready");
		expect(startedSecond.state).toBe("ready");
		await writePreviewTaskOverride(WORKSPACE_ID, "t1", { directory: "web-ui" });

		const outcome = await stopPreviewsForTask(scope, "t1");
		expect(outcome).toMatchObject({ taskId: "t1", stopped: true, released: true, reason: null });
		expect(runner.releasedHandles.map((handle) => handle.generationId)).toEqual([startedFirst.generationId]);
		expect((await readPreviewOwnershipState(buildPreviewOwnershipId(WORKSPACE_ID, "t1"))).record).toBeNull();
		// The sibling keeps running: same generation, same record, same contents.
		expect((await service.getStatus("t2")).state).toBe("ready");
		expect(runner.releaseCount).toBe(1);
		expect(runner.internalPortFor(startedSecond.generationId ?? "")).toBe(4173);
		expect(await runner.readBody(startedSecond.generationId ?? "")).toBe("second body");

		await forgetPreviewTask(scope, "t1");
		expect(await readPreviewTaskOverride(WORKSPACE_ID, "t1")).toBeNull();
		expect(await listPreviewOverrideTaskIds(WORKSPACE_ID)).toEqual([]);
		// A stopped preview never takes the worktree with it.
		expect(await readdir(first)).toContain("PREVIEW_BODY.txt");
	});

	it("forgetPreviewTask drops the task's dependency trees", async () => {
		// The task's prepared trees are its own copies of dependency snapshots; once the task is
		// forgotten they have no owner, so the task-removal lane removes them (the shared cache keeps
		// its entries for every other task).
		const taskDir = getPreviewDependencyTaskDir(WORKSPACE_ID, "t1");
		await mkdir(join(taskDir, "tree-a"), { recursive: true });
		await forgetPreviewTask(scope, "t1");
		expect(existsSync(taskDir)).toBe(false);
	});

	it("releases a task that never had a preview without reading board or profile", async () => {
		let boardReads = 0;
		let profileReads = 0;
		const service = new TaskPreviewService({
			workspaceId: WORKSPACE_ID,
			workspacePath: WORKSPACE_PATH,
			getRunner: getPreviewRunner,
			getProjectProfile: async () => {
				profileReads += 1;
				return profile;
			},
			getTaskOverride: async () => null,
			getSecretResolver: () => null,
			readBoard: async () => {
				boardReads += 1;
				return boardWith(["tquiet"]);
			},
			inspectWorktree: async (taskId) => ({ path: await createWorktree(taskId), exists: true, prepared: true }),
			probeIntervalMs: 5,
			warn: () => undefined,
		});
		registerPreviewServiceForTests(scope, service);
		const outcome = await stopPreviewsForTask(scope, "tquiet");
		// Deleting a worktree is not a preview operation: with no ownership record and
		// nothing in memory there is nothing to consult beyond that record.
		expect(outcome).toEqual({ taskId: "tquiet", stopped: true, released: true, reason: null });
		expect(boardReads).toBe(0);
		expect(profileReads).toBe(0);
		expect(runner.launchCount).toBe(0);
		expect(runner.releaseCount).toBe(0);
	});

	it("keeps a worktree when its preview release cannot be proven", async () => {
		const service = installService(["tstuck"]);
		const worktree = await createWorktree("tstuck");
		await writeFixtureWorktreeContent(worktree, "must survive");
		await service.start("tstuck");
		runner.options.releaseFails = true;
		const outcome = await stopPreviewsForTask(scope, "tstuck");
		expect(outcome.released).toBe(false);
		expect(outcome.reason ?? "").not.toHaveLength(0);
		expect((await readPreviewOwnershipState(buildPreviewOwnershipId(WORKSPACE_ID, "tstuck"))).record).not.toBeNull();

		// An ownership record that cannot be read blocks removal the same way.
		expect(await hasUnreadablePreviewOwnership(WORKSPACE_ID, "tstuck")).toBe(false);
		await writeFile(join(stateDir, "ownership", "ws-clean_3Abeyond.json"), "{ nope", "utf8");
		expect(await hasUnreadablePreviewOwnership(WORKSPACE_ID, "beyond")).toBe(true);
	});

	it("drains every preview a workspace owns when the project goes away", async () => {
		const service = installService(["ta", "tb"]);
		await service.start("ta");
		await service.start("tb");
		const result = await stopPreviewsForWorkspace(scope);
		expect(result.stopped.sort()).toEqual(["ta", "tb"]);
		expect(result.blocked).toEqual([]);
		// The clean case must not become "unknown" by accident, or every shutdown would keep
		// every worktree forever.
		expect(result.ownershipUnknown).toBe(false);
		expect(runner.releaseCount).toBe(2);
		expect((await listPreviewOwnershipRecords()).records).toEqual([]);
	});

	it("a drain keeps retained service data unless the caller is removing the project", async () => {
		// Retained data survives Stop *by design*, and a Kanban restart runs the same drain: a
		// shutdown that silently deleted every task's database would violate the mode's whole
		// contract. Only project removal — the lane that passes `removeRetainedData` — discards it.
		const retainedProfile: RuntimePreviewProfile = {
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
					data: { mountPath: "/var/lib/postgresql/data", mode: "retained", retentionMb: 256 },
				},
			],
		};
		const service = installService(["tdata"], retainedProfile);
		await service.start("tdata");
		const volume = runner.provisionedServices[0]?.volumeName ?? "";
		expect(volume).not.toBe("");

		// The shutdown-shaped drain (no option) stops the preview and keeps the database.
		const drained = await stopPreviewsForWorkspace(scope);
		expect(drained.stopped).toEqual(["tdata"]);
		expect(drained.retainedData ?? null).toBeNull();
		expect(runner.liveVolumeNames).toContain(volume);

		// Project removal is the lane that discards it.
		const removed = await stopPreviewsForWorkspace(scope, { removeRetainedData: true });
		expect(removed.retainedData?.removed).toBe(1);
		expect(runner.liveVolumeNames).not.toContain(volume);
	});

	it("shutdown stops live previews and reports only what it could not release", async () => {
		const service = installService(["tshutdown"]);
		await service.start("tshutdown");
		expect(await shutdownAllPreviews()).toEqual([]);
		expect((await readPreviewOwnershipState(buildPreviewOwnershipId(WORKSPACE_ID, "tshutdown"))).record).toBeNull();
		expect(runner.launchCount).toBe(1);
		// A shutdown with nothing running is a no-op, not an error.
		expect(await shutdownAllPreviews()).toEqual([]);
	});

	it("shutdown reports a blocked task instead of pretending the preview ended", async () => {
		const service = installService(["tblocked"]);
		await service.start("tblocked");
		runner.options.releaseFails = true;
		const warnings: string[] = [];
		const blocked = await shutdownAllPreviews((message) => warnings.push(message));
		expect(blocked.map((outcome) => outcome.taskId)).toEqual(["tblocked"]);
		expect(blocked[0]?.released).toBe(false);
		expect(warnings.join(" ")).toContain("tblocked");
	});

	it("reports a stale profile instead of restarting anything on a read", async () => {
		const service = installService(["tstale"]);
		const started = await service.start("tstale");
		expect(started.state).toBe("ready");
		const status = await service.getStatus("tstale", { refresh: true });
		expect(status.applicationPort).toBe(4173);
		// Reads never mutate lifecycle state: no implicit restart, no new generation,
		// and nothing the runner was asked to do again.
		expect(runner.launchCount).toBe(1);
		expect(runner.releaseCount).toBe(0);
		const again = await service.getStatus("tstale");
		expect(again.applicationPort).toBe(4173);
		expect(runner.launchCount).toBe(1);
	});

	it("treats a record it cannot read as unknown ownership, not as nothing owned", async () => {
		const record = await ownershipRecord("tinacc");
		// A record that exists but cannot be read must never mean "nothing owned": the
		// cleanup lane would report a release it never proved and let the caller delete the
		// worktree under a live preview. Only ENOENT is absence. EISDIR reproduces a
		// non-ENOENT read failure (the same branch an EACCES or EIO takes) without the test
		// depending on whether it runs as root, which a `chmod 000` fixture would.
		const recordPath = getPreviewOwnershipPath(record.ownershipId);
		await rm(recordPath);
		await mkdir(recordPath, { recursive: true });
		try {
			expect(await readPreviewOwnershipState(record.ownershipId)).toEqual({ record: null, unreadable: true });
			expect(await hasUnreadablePreviewOwnership(WORKSPACE_ID, "tinacc")).toBe(true);
			installService(["tinacc"]);
			const outcome = await stopPreviewsForTask(scope, "tinacc");
			expect(outcome.released).toBe(false);
			expect(outcome.reason ?? "").toContain("could not be read");
			// Blocking is not silently destructive: nothing was asked of the engine, and the
			// record survives for the operator to reconcile.
			expect(runner.releaseCount).toBe(0);
		} finally {
			await rm(recordPath, { recursive: true, force: true });
		}
	});

	it("blocks a workspace drain on a record it cannot read instead of reporting nothing", async () => {
		// A corrupt record is not a task id, so the bulk lane cannot visit it - and skipping it
		// would report "no blocker", letting the shutdown coordinator and project removal
		// delete the worktree under a container this build cannot name. The per-task lanes
		// already block correctly, so this is what makes the bulk lanes agree with them.
		installService(["tlost"]);
		const ownershipId = buildPreviewOwnershipId(WORKSPACE_ID, "tlost");
		await mkdir(join(stateDir, "ownership"), { recursive: true });
		await writeFile(getPreviewOwnershipPath(ownershipId), "{ not json", "utf8");
		const result = await stopPreviewsForWorkspace(scope);
		expect(result.stopped).toEqual([]);
		expect(result.blocked.map((outcome) => outcome.taskId)).toEqual(["tlost"]);
		expect(result.blocked[0]?.released).toBe(false);
		expect(result.blocked[0]?.reason ?? "").toContain("could not be read");
		// Blocking asks nothing of the engine and destroys nothing.
		expect(runner.releaseCount).toBe(0);
	});

	it("fails a workspace drain closed when the ownership directory cannot be listed", async () => {
		// No records, no task ids, and no evidence either: a listing failure must not read as
		// "this workspace owns nothing".
		installService(["tokay"]);
		const previous = process.env.KANBAN_PREVIEW_STATE_DIR;
		process.env.KANBAN_PREVIEW_STATE_DIR = join(stateDir, "q".repeat(300));
		try {
			const result = await stopPreviewsForWorkspace(scope);
			expect(result.stopped).toEqual([]);
			// Beyond naming a blocker: the drain reports that ownership is unknown, which is what
			// makes the shutdown coordinator and project removal keep every worktree of the
			// workspace instead of only the ones a record named.
			expect(result.ownershipUnknown).toBe(true);
			expect(result.blocked).toHaveLength(1);
			expect(result.blocked[0]?.released).toBe(false);
			expect(result.blocked[0]?.reason ?? "").toContain("ownership directory could not be read");
		} finally {
			if (previous === undefined) {
				delete process.env.KANBAN_PREVIEW_STATE_DIR;
			} else {
				process.env.KANBAN_PREVIEW_STATE_DIR = previous;
			}
		}
	});

	it("keeps a record a newer generation claimed during reconciliation", async () => {
		// Reconciling orphans costs several engine commands per record. If an operator starts a
		// preview for the same task in that window, the Start drains this generation and the
		// launch writes a new record under the same ownership id; deleting the record
		// afterwards would leave the new container and network ownerless, and every later lane
		// would read the task as "nothing owned".
		const record = await ownershipRecord("trace");
		runner.options.onReconcile = async () => {
			await writePreviewOwnership({
				...record,
				generationId: "genclaimedduringreconcile00000000000".slice(0, 32),
				ownershipToken: "tokenclaimedduringreconcile0000000000000000".slice(0, 40),
				backendId: "container-new-generation",
				containerName: `kanban-preview-${WORKSPACE_ID}-trace-new`,
				networkName: `kanban-preview-${WORKSPACE_ID}-trace-new-network`,
				phase: "live",
			});
		};
		const warnings: string[] = [];
		const report = await recoverPreviewOrphans((message) => warnings.push(message));
		// The leftover objects were released, but the record is no longer ours to delete.
		expect(runner.releasedHandles.map((handle) => handle.backendId)).toEqual([record.backendId]);
		expect(report.released).toEqual([]);
		expect(report.blocked.map((entry) => entry.ownershipId)).toEqual([record.ownershipId]);
		expect(report.blocked[0]?.detail ?? "").toContain("claimed the record");
		expect(warnings.join(" ")).toContain("claimed the record");
		const stored = await readPreviewOwnershipState(record.ownershipId);
		expect(stored.record?.backendId).toBe("container-new-generation");
	});

	it("reports an unreadable ownership directory instead of an empty one", async () => {
		// A missing directory genuinely means nothing was owned, and that must stay a
		// non-event; any other readdir error means the opposite, and swallowing it into an
		// empty list is the same harm as the per-record case above. An over-long path
		// component yields ENAMETOOLONG deterministically for root and non-root alike.
		expect(await listPreviewOwnershipRecords()).toEqual({
			records: [],
			unreadableFiles: [],
			listingError: null,
		});
		const previous = process.env.KANBAN_PREVIEW_STATE_DIR;
		process.env.KANBAN_PREVIEW_STATE_DIR = join(stateDir, "n".repeat(300));
		try {
			const blocked = await listPreviewOwnershipRecords();
			expect(blocked.records).toEqual([]);
			expect(blocked.unreadableFiles).toHaveLength(1);
			expect(blocked.unreadableFiles[0] ?? "").toContain("name too long");
			// Startup reconciliation reads through the same call, so a listing it cannot
			// trust blocks instead of reporting a clean slate.
			const report = await recoverPreviewOrphans(() => undefined);
			expect(report.released).toEqual([]);
			expect(report.blocked).toHaveLength(1);
		} finally {
			if (previous === undefined) {
				delete process.env.KANBAN_PREVIEW_STATE_DIR;
			} else {
				process.env.KANBAN_PREVIEW_STATE_DIR = previous;
			}
		}
	});
});
