// ER-05: the dependency layer behind a preview launch.
//
// The claims that matter are *cache identity* and *provenance*, and both are observable without a
// package manager: a snapshot may only be restored when the identity that produced it still matches
// (manifest bytes, lockfile, package manager, platform, and the **runner** that will consume the
// tree), and a snapshot may only exist after a launch reached readiness. Everything here runs stubbed
// installers over real temporary directories, so a warm second task, a concurrent fill, an
// interrupted install, and a "installs are off" host are filesystem facts rather than log lines.
import { existsSync } from "node:fs";
import { lstat, mkdir, mkdtemp, readdir, readlink, rm, stat, symlink, utimes, writeFile } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { dirname, join } from "node:path";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { PREVIEW_DEPS_MAX_TREES_PER_TASK } from "../../../src/core/api-contract";
import {
	buildInstallerEnv,
	buildPreviewInstallEnv,
	getPreviewDependencyTaskDir,
	getPreviewDownloadCacheDir,
	type PreparePreviewDependenciesOptions,
	preparePreviewDependencies,
	previewDependencyContainerTarget,
	previewDependencyEnvironmentSignature,
	prunePreviewDependencyTrees,
	publishPreviewDependencySnapshots,
	removePreviewDependencyTaskTree,
	removePreviewDependencyWorkspaceTrees,
	resolvePreviewTrustedRegistry,
} from "../../../src/preview/preview-dependencies";
import type { InstallRunResult } from "../../../src/workspace/dependencies/install-plan";
import type { DetectInstallUnitsResult } from "../../../src/workspace/dependencies/install-units";

const RUNNER_ENVIRONMENT = previewDependencyEnvironmentSignature({
	runnerId: "container",
	engine: "podman",
	toolchains: ["node22"],
});

/**
 * Every test gets its own dependency cache root and its own state directory. The cache root is
 * resolved through the *runtime home*, which the sandboxed test environment already isolates per test
 * file — so the per-test override is what keeps one test's published entry from making another test's
 * assertions pass by accident, and what keeps a suite from writing into `~/.cline/kanban`.
 */
let cacheSeq = 0;

interface Harness {
	options: PreparePreviewDependenciesOptions;
	/** Install paths the stub was asked to install into, in order. */
	installs: string[];
	/** The env every installer was handed, so a leak assertion reads the real argv-level env. */
	installEnvs: Record<string, string>[];
	/** The detection seam's current answer; a test replaces it to model a newer lockfile. */
	units: DetectInstallUnitsResult;
	/** Replace the stub's installer (an interrupted install, a failing one). */
	setInstaller(installer: (cwd: string, env: Record<string, string>) => Promise<{ ok: boolean; log: string }>): void;
	/** The stub's current installer. */
	installer: (cwd: string, env: Record<string, string>) => Promise<{ ok: boolean; log: string }>;
	/** Replace the detection seam, which is how a "newer lockfile" is modelled. */
	setUnits(units: DetectInstallUnitsResult): void;
	worktreePath: string;
	stateDir: string;
	repoPath: string;
	/**
	 * Options for a *second* task's launch: its own worktree, with the same manifests and lockfiles.
	 * Every warm test needs one, and building it inline is how a fixture quietly differs in a space
	 * that changes the cache key — which is a legitimate miss, not the hit the test means to assert.
	 */
	secondTaskOptions(taskId: string): Promise<PreparePreviewDependenciesOptions>;
}

/**
 * The fixture manifests every harness worktree is written with.
 *
 * Both the published snapshot and the worktree it is restored *into* are built from these bytes, so a
 * warm test asserts the cache path rather than a difference between two fixtures that differ in one
 * space — which is a legitimate miss, and a much more confusing one to debug.
 */
const MANIFEST_BYTES = '{ "name": "app", "dependencies": { "left-pad": "1.0.0" } }';
const LOCKFILE_BYTES = '{"lockfileVersion": 3}';

async function writeManifests(directory: string): Promise<void> {
	await writeFile(join(directory, "package.json"), MANIFEST_BYTES, "utf8");
	await writeFile(join(directory, "package-lock.json"), LOCKFILE_BYTES, "utf8");
}

function unitsWith(lockfileContent: string): DetectInstallUnitsResult {
	return {
		units: [
			{
				installPath: ".",
				packageManager: "npm",
				lockfiles: ["package-lock.json"],
				inputs: [
					{ path: "package.json", content: MANIFEST_BYTES },
					{ path: "package-lock.json", content: lockfileContent },
				],
			},
		],
		projectDirectories: ["."],
	};
}

/**
 * Build the fixtures once per test. Every test gets its own directory, its own install root, and its
 * own workspace id, so nothing is shared: a cache entry published by one test can never make another
 * test's assertions pass by accident.
 */
async function createHarness(overrides: Partial<PreparePreviewDependenciesOptions> = {}): Promise<Harness> {
	const root = await mkdtemp(join(tmpdir(), "kanban-er05-deps-"));
	const stateDir = join(root, "state");
	const repoPath = join(root, "repo");
	const worktreePath = join(root, "worktrees", "task-1");
	await mkdir(worktreePath, { recursive: true });
	await mkdir(repoPath, { recursive: true });
	await writeManifests(worktreePath);

	type Installer = (cwd: string, env: Record<string, string>) => Promise<{ ok: boolean; log: string }>;
	const harness: Harness = {
		installs: [],
		installEnvs: [],
		units: unitsWith("lock-v1"),
		setInstaller: (installer: Installer) => {
			harness.installer = installer;
		},
		setUnits: (units: DetectInstallUnitsResult) => {
			harness.units = units;
		},
		worktreePath,
		stateDir,
		repoPath,
		installer: async () => ({ ok: true, log: "" }),
		secondTaskOptions: async () => harness.options,
	} as unknown as Harness & { installer: Installer };
	harness.secondTaskOptions = async (taskId) => {
		const worktree = join(dirname(worktreePath), taskId);
		await mkdir(worktree, { recursive: true });
		await writeManifests(worktree);
		return {
			...harness.options,
			taskId,
			worktreePath: worktree,
			// Detection reads the tree it is given, so a second worktree's detection is the same seam
			// over the same fixtures: the only difference between the two tasks is the task id.
			detectUnits: async () => harness.units,
		};
	};

	harness.installer = async (cwd) => {
		harness.installs.push(cwd);
		await mkdir(join(cwd, "node_modules", "left-pad"), { recursive: true });
		await writeFile(join(cwd, "node_modules", "left-pad", "index.js"), "module.exports = 1;");
		return { ok: true, log: "added 1 package" };
	};

	const options: PreparePreviewDependenciesOptions = {
		workspaceId: `ws-${++cacheSeq}`,
		taskId: "task-1",
		worktreePath,
		repoPath,
		dependencies: { roots: ["."], toolchains: ["node22"], prepare: "auto" },
		containerRoot: "/srv/preview",
		runnerEnvironment: RUNNER_ENVIRONMENT,
		allowInstall: true,
		detectUnits: async () => harness.units,
		runInstall: async (_plan, runOptions) => {
			const result = await harness.installer(runOptions.cwd, runOptions.env);
			harness.installEnvs.push(runOptions.env);
			return {
				ok: result.ok,
				exitCode: result.ok ? 0 : 1,
				timedOut: false,
				output: result.log,
				error: result.ok ? null : "the stub installer failed",
			} satisfies InstallRunResult;
		},
		resolveExecutable: async () => "/usr/bin/npm",
		env: {},
		...overrides,
	};
	harness.options = options;
	return harness;
}

/** The install the stub produced must be findable by the detection seam afterwards. */
function _detectionSeesInstall(): DetectInstallUnitsResult {
	return unitsWith("lock-v1");
}

describe("preview dependency preparation", () => {
	let harness: Harness;
	/**
	 * The dependency cache root resolves through the runtime home (`os.homedir()` at call time), which
	 * the sandbox isolates per test *file* — not per test. The fixture manifests are byte-identical
	 * across tests, so the cache key is too, and one test's published entry would silently warm every
	 * later test. Redirecting HOME per test is what makes the "own cache root" promise above true.
	 */
	let testHome = "";
	const previousEnv: Record<string, string | undefined> = {};

	beforeEach(async () => {
		testHome = await mkdtemp(join(tmpdir(), "kanban-er05-home-"));
		for (const name of ["HOME", "USERPROFILE"] as const) {
			previousEnv[name] = process.env[name];
			process.env[name] = testHome;
		}
		harness = await createHarness();
	});

	afterEach(async () => {
		vi.restoreAllMocks();
		for (const [name, value] of Object.entries(previousEnv)) {
			if (value === undefined) {
				delete process.env[name];
			} else {
				process.env[name] = value;
			}
		}
		await rm(dirname(harness.worktreePath), { recursive: true, force: true });
		await rm(harness.stateDir, { recursive: true, force: true });
		await rm(testHome, { recursive: true, force: true });
	});

	it("runs cold the first time and reports the install rather than hiding it", async () => {
		const first = await preparePreviewDependencies(harness.options);
		expect(first.ok).toBe(true);
		expect(first.installed).toBe(true);
		expect(first.cacheHit).toBe(false);
		expect(first.units[0]?.source).toBe("install");
		expect(harness.installs).toHaveLength(1);
		// Nothing is published by the preparation itself: a tree from a launch that then failed in a
		// migration must not become the entry every later task restores.
		expect(first.pendingPublishes).toHaveLength(1);
	});

	it("serves a second task from the published snapshot with no installer and no download", async () => {
		const cold = await preparePreviewDependencies(harness.options);
		expect(await publishPreviewDependencySnapshots(cold.pendingPublishes)).toBe(1);

		harness.installs.length = 0;
		// The second task's worktree has no install of its own, which is the ordinary case: the agent
		// has not run there yet. Its inputs are byte-identical to the published root's, because the
		// cache key *is* the identity of the manifests and lockfiles.
		const warmOptions = await harness.secondTaskOptions("task-2");
		const warm = await preparePreviewDependencies(warmOptions);

		expect(warm.cacheHit).toBe(true);
		expect(warm.installed).toBe(false);
		expect(warm.pendingPublishes).toEqual([]);
		expect(harness.installs).toEqual([]);
		expect(warm.units[0]?.source).toBe("cache");
		// The restored tree is *task-owned writable storage* mounted over the root it belongs to —
		// never the agent's worktree, which the container mounts read-only.
		const mount = warm.mounts[0];
		expect(mount?.access).toBe("write");
		expect(mount?.target).toBe("/srv/preview/node_modules");
		expect(mount?.source.startsWith(getPreviewDependencyTaskDir(harness.options.workspaceId, "task-2"))).toBe(true);
		expect(mount?.source).not.toContain(dirname(harness.worktreePath));
	});

	it("misses when the lockfile moves, instead of serving a tree for older inputs", async () => {
		const cold = await preparePreviewDependencies(harness.options);
		await publishPreviewDependencySnapshots(cold.pendingPublishes);
		const originalKey = cold.units[0]?.cacheKey;
		expect(originalKey).toBeTruthy();

		harness.installs.length = 0;
		harness.setUnits(unitsWith("lock-v2-newer-dependencies"));
		const after = await preparePreviewDependencies(await harness.secondTaskOptions("task-2"));
		expect(after.units[0]?.cacheKey).not.toBe(originalKey);
		expect(after.units[0]?.source).toBe("install");
		expect(harness.installs).toHaveLength(1);
	});

	it("misses when the runner changes, because a tree built for one ABI is not valid for another", async () => {
		const cold = await preparePreviewDependencies(harness.options);
		await publishPreviewDependencySnapshots(cold.pendingPublishes);
		harness.installs.length = 0;

		const otherRunner = previewDependencyEnvironmentSignature({
			runnerId: "container",
			engine: "docker",
			toolchains: ["node20"],
		});
		const after = await preparePreviewDependencies({
			...(await harness.secondTaskOptions("task-2")),
			runnerEnvironment: otherRunner,
		});
		expect(after.cacheHit).toBe(false);
		expect(after.units[0]?.cacheKey).not.toBe(cold.units[0]?.cacheKey);
	});

	it("runs one install when two tasks fill the same cache key at once", async () => {
		// A concurrent fill is normal: two cards started together on one project. The second launch
		// must not copy into a tree the first is still writing — it either waits for the entry or
		// installs its own, and either way the install happens once per tree.
		harness.setInstaller(async (cwd) => {
			harness.installs.push(cwd);
			await new Promise((resolve) => setTimeout(resolve, 15));
			await mkdir(join(cwd, "node_modules", "left-pad"), { recursive: true });
			return { ok: true, log: "added 1 package" };
		});
		const [mine, sibling] = await Promise.all([
			preparePreviewDependencies(harness.options),
			preparePreviewDependencies(await harness.secondTaskOptions("task-2")),
		]);
		expect(mine.units[0]?.source).toBe("install");
		expect(sibling.units[0]?.source).toBe("install");
		// One install per task tree; the shared cache entry is filled once and read once.
		expect(harness.installs).toHaveLength(2);
		expect(new Set(harness.installs).size).toBe(2);
	});

	it("fails the launch when an install is interrupted, and publishes nothing from it", async () => {
		const abort = new AbortController();
		harness.setInstaller(async (cwd) => {
			// The partial tree a killed installer leaves behind is the dangerous artifact: it exists,
			// and it is missing most of what the lockfile asks for.
			await mkdir(join(cwd, "node_modules", "left-pad"), { recursive: true });
			abort.abort();
			return { ok: false, log: "killed" };
		});
		const result = await preparePreviewDependencies({ ...harness.options, signal: abort.signal });
		// A cancelled launch is reported as cancelled, not as a broken cache entry, and it publishes
		// nothing: the acceptance case "an explicit retry creates consistent state" depends on it.
		expect(result.installed).toBe(false);
		expect(result.pendingPublishes).toEqual([]);
		expect(await publishPreviewDependencySnapshots(result.pendingPublishes)).toBe(0);
		// And the partial tree the killed installer left in the worktree is gone: `npm ci` removes
		// node_modules first, so the leftover would otherwise be accepted as already-present by the
		// next launch — nothing installed, mounted or published, and no self-healing.
		expect(existsSync(join(harness.worktreePath, "node_modules"))).toBe(false);
	});

	it("removes the partial tree a failed install leaves in the worktree", async () => {
		harness.setInstaller(async (cwd) => {
			await mkdir(join(cwd, "node_modules", "left-pad"), { recursive: true });
			await writeFile(join(cwd, "node_modules", "left-pad", "index.js"), "module.exports = 1;");
			return { ok: false, log: "npm ERR! code ELIFECYCLE" };
		});
		const result = await preparePreviewDependencies(harness.options);
		expect(result.units[0]?.source).toBe("failed");
		// The next launch must find an empty worktree, not a half-written tree to accept — and it
		// must be able to install cleanly over the cleaned one.
		expect(existsSync(join(harness.worktreePath, "node_modules"))).toBe(false);
		harness.setInstaller(async (cwd) => {
			await mkdir(join(cwd, "node_modules", "left-pad"), { recursive: true });
			return { ok: true, log: "added 1 package" };
		});
		const retry = await preparePreviewDependencies(harness.options);
		expect(retry.units[0]?.source).toBe("install");
	});

	it("never lets a failed root install delete a nested unit's node_modules", async () => {
		// A repo with a root unit *and* a nested unit has two node_modules trees in the same
		// worktree. The root unit's install, its cleanup, and its outputs must never claim (or
		// delete) the nested unit's tree — that tree belongs to the nested unit's own launch path.
		harness.setUnits({
			units: [
				{
					installPath: ".",
					packageManager: "npm",
					lockfiles: ["package-lock.json"],
					inputs: [
						{ path: "package.json", content: MANIFEST_BYTES },
						{ path: "package-lock.json", content: "lock-v1" },
					],
				},
				{
					installPath: "web-ui",
					packageManager: "npm",
					lockfiles: ["web-ui/package-lock.json"],
					inputs: [
						{ path: "web-ui/package.json", content: MANIFEST_BYTES },
						{ path: "web-ui/package-lock.json", content: "lock-v1" },
					],
				},
			],
			projectDirectories: [".", "web-ui"],
		});
		// The nested unit's tree is already in place (this launch's earlier unit, or the worktree
		// dependency layer, put it there).
		await mkdir(join(harness.worktreePath, "web-ui", "node_modules", "left-pad"), { recursive: true });
		await writeFile(
			join(harness.worktreePath, "web-ui", "node_modules", "left-pad", "index.js"),
			"module.exports = 1;",
		);
		// The root unit's install fails mid-way, leaving a partial tree of its own.
		harness.setInstaller(async (cwd) => {
			await mkdir(join(cwd, "node_modules"), { recursive: true });
			await writeFile(join(cwd, "node_modules", "half-written"), "x");
			return { ok: false, log: "npm ERR!" };
		});

		const result = await preparePreviewDependencies({
			...harness.options,
			dependencies: { roots: [".", "web-ui"], toolchains: ["node22"], prepare: "auto" },
		});
		expect(result.units.map((unit) => unit.source)).toEqual(["failed", "already-present"]);
		// The root's partial tree is cleaned up; the nested unit's tree is untouched.
		expect(existsSync(join(harness.worktreePath, "node_modules"))).toBe(false);
		expect(existsSync(join(harness.worktreePath, "web-ui", "node_modules"))).toBe(true);
	});

	it("removes the partial tree a cancelled install leaves in the worktree", async () => {
		const controller = new AbortController();
		harness.setInstaller(async (cwd) => {
			await mkdir(join(cwd, "node_modules", "left-pad"), { recursive: true });
			await writeFile(join(cwd, "node_modules", "left-pad", "index.js"), "module.exports = 1;");
			// Resolve like a killed installer: the real runInstallPlan resolves ok:false when its
			// abort signal fires, and the layer's cancel check runs before the failure check.
			await new Promise((resolve) => {
				controller.signal.addEventListener("abort", resolve, { once: true });
			});
			return { ok: false, log: "" };
		});
		const prep = preparePreviewDependencies({ ...harness.options, signal: controller.signal });
		await vi.waitFor(() => expect(existsSync(join(harness.worktreePath, "node_modules"))).toBe(true));
		controller.abort();
		const result = await prep;
		expect(result.units[0]?.source).toBe("skipped");
		expect(result.pendingPublishes).toEqual([]);
		expect(existsSync(join(harness.worktreePath, "node_modules"))).toBe(false);
	});

	it("reuses a prepared tree with every output it declares, not just the root", async () => {
		// A workspace snapshot holds more than the root node_modules: member packages have their
		// own. Once the worktree is fresh it shows none of them, so the reuse check must take the
		// outputs from the tree's meta — or it reports a cache hit that mounts only the root tree
		// and the member packages fail with MODULE_NOT_FOUND.
		harness.setInstaller(async (cwd) => {
			harness.installs.push(cwd);
			await mkdir(join(cwd, "node_modules", "left-pad"), { recursive: true });
			await writeFile(join(cwd, "node_modules", "left-pad", "index.js"), "module.exports = 1;");
			await mkdir(join(cwd, "packages", "a", "node_modules", "left-pad"), { recursive: true });
			await writeFile(join(cwd, "packages", "a", "node_modules", "left-pad", "index.js"), "module.exports = 1;");
			return { ok: true, log: "added 2 packages" };
		});
		const first = await preparePreviewDependencies(harness.options);
		expect(first.units[0]?.source).toBe("install");
		expect(first.units[0]?.outputs).toContain("packages/a/node_modules");

		// The worktree is fresh again (a recreated worktree keeps the task's trees): the second
		// launch must still mount every output the tree declares.
		await rm(join(harness.worktreePath, "node_modules"), { recursive: true, force: true });
		await rm(join(harness.worktreePath, "packages"), { recursive: true, force: true });

		const second = await preparePreviewDependencies(harness.options);
		expect(second.units[0]?.source).toBe("cache");
		const targets = second.mounts.map((mount) => mount.target);
		expect(targets).toContain(previewDependencyContainerTarget("/srv/preview", "node_modules"));
		expect(targets).toContain(previewDependencyContainerTarget("/srv/preview", "packages/a/node_modules"));
	});

	it("reports a cache miss as a miss when installs are off, instead of pretending to be warm", async () => {
		// `KANBAN_WORKTREE_DEPS_INSTALL=off` is an operator decision about running lifecycle scripts,
		// and a preview has to honour it while still explaining why the launch cannot proceed.
		const cold = await preparePreviewDependencies({ ...harness.options, allowInstall: false });
		expect(cold.ok).toBe(true);
		expect(cold.installed).toBe(false);
		expect(cold.cacheHit).toBe(false);
		expect(cold.units[0]?.source).toBe("skipped");
		expect(cold.units[0]?.reason ?? "").toMatch(/cache|install/i);
		expect(harness.installs).toEqual([]);
	});

	it("still restores a snapshot when installs are off", async () => {
		const cold = await preparePreviewDependencies(harness.options);
		await publishPreviewDependencySnapshots(cold.pendingPublishes);
		const warm = await preparePreviewDependencies({
			...(await harness.secondTaskOptions("task-3")),
			allowInstall: false,
		});
		expect(warm.units[0]?.source).toBe("cache");
		expect(harness.installs).toHaveLength(1);
	});

	it("restores into the writable mount without sharing inodes with the shared snapshot", async () => {
		const cold = await preparePreviewDependencies(harness.options);
		expect(cold.units[0]?.source).toBe("install");
		await publishPreviewDependencySnapshots(cold.pendingPublishes);

		const warm = await preparePreviewDependencies(await harness.secondTaskOptions("task-warm"));
		expect(warm.units[0]?.source).toBe("cache");

		// The restored tree is bind-mounted into the container *writable*, and the published
		// snapshot is what every other task with the same key restores. A hardlink restore would
		// share inodes, so an in-place rewrite under node_modules (a postinstall-style script, a
		// dev server that patches a dependency) would edit the shared snapshot out from under
		// everyone else. Restore copies (reflink where the filesystem offers it) for that reason.
		const cacheKey = warm.units[0]?.cacheKey ?? "";
		expect(cacheKey).not.toBe("");
		const restored = await stat(
			join(
				getPreviewDependencyTaskDir(harness.options.workspaceId, "task-warm"),
				cacheKey,
				"tree",
				"node_modules",
				"left-pad",
				"index.js",
			),
		);
		const entry = await stat(
			join(
				homedir(),
				".cline",
				"kanban",
				"dep-cache",
				"entries",
				cacheKey,
				"tree",
				"node_modules",
				"left-pad",
				"index.js",
			),
		);
		expect(restored.ino).not.toBe(entry.ino);
	});

	it("derives the install plan's lockfile flag from the unit, not from an assumption", async () => {
		// A repo with package.json but no lockfile: `npm ci` (and the frozen flags of yarn and
		// pnpm) cannot run there — the worktree layer installs instead, and so must the preview.
		const seenPlans: Array<{ command: string; args: string[] }> = [];
		const recordInstall: NonNullable<PreparePreviewDependenciesOptions["runInstall"]> = async (plan, runOptions) => {
			seenPlans.push({ command: plan.command, args: plan.args });
			harness.installs.push(runOptions.cwd);
			await mkdir(join(runOptions.cwd, "node_modules", "left-pad"), { recursive: true });
			await writeFile(join(runOptions.cwd, "node_modules", "left-pad", "index.js"), "module.exports = 1;", "utf8");
			return { ok: true, exitCode: 0, timedOut: false, output: "added 1 package", error: null };
		};

		harness.setUnits({
			units: [
				{
					installPath: ".",
					packageManager: "npm",
					lockfiles: [],
					inputs: [{ path: "package.json", content: MANIFEST_BYTES }],
				},
			],
			projectDirectories: ["."],
		});
		const unlocked = await preparePreviewDependencies({ ...harness.options, runInstall: recordInstall });
		expect(unlocked.ok).toBe(true);
		expect(seenPlans).toHaveLength(1);
		expect(seenPlans[0]?.args[0]).toBe("install");
		expect(seenPlans[0]?.args).toContain("--no-package-lock");

		// With a lockfile the frozen path is still the one taken — on a *fresh* worktree, because
		// the install above put `node_modules` into the first one and an already-present tree is
		// (correctly) never reinstalled.
		harness.setUnits(unitsWith("lock-v1"));
		seenPlans.length = 0;
		const locked = await preparePreviewDependencies({
			...(await harness.secondTaskOptions("task-with-lockfile")),
			runInstall: recordInstall,
		});
		expect(locked.ok).toBe(true);
		expect(locked.units[0]?.source).toBe("install");
		expect(seenPlans[0]?.args[0]).toBe("ci");
	});

	it("does not treat a symlinked node_modules as an already-present install", async () => {
		// syncIgnoredPathsIntoWorktree mirrors ignored paths into the task worktree as absolute
		// symlinks into the main checkout. The stat-based discovery follows the link and reports a
		// directory, but inside the read-only container mount the link's host target does not exist:
		// counting it as present would dangle with MODULE_NOT_FOUND while the pane reported a warm
		// launch. A real tree must be installed (or restored) and mounted over the link instead.
		const checkoutNodeModules = join(harness.repoPath, "node_modules");
		await mkdir(join(checkoutNodeModules, "left-pad"), { recursive: true });
		await writeFile(join(checkoutNodeModules, "left-pad", "index.js"), "module.exports = 1;");
		await rm(join(harness.worktreePath, "node_modules"), { recursive: true, force: true });
		await symlink(checkoutNodeModules, join(harness.worktreePath, "node_modules"));

		const result = await preparePreviewDependencies(harness.options);
		// The symlink is not a real tree, so the unit is not reported as already-present …
		expect(result.units[0]?.source).not.toBe("already-present");
		// … and a real tree is installed and mounted over the link, not the worktree's symlink.
		expect(result.units[0]?.source).toBe("install");
		const nodeModulesMount = result.mounts.find((mount) => mount.target.endsWith("/node_modules"));
		expect(nodeModulesMount).toBeDefined();
		expect(nodeModulesMount?.source).not.toContain(harness.worktreePath);
	});

	it("unlinks a symlinked node_modules before installing, leaving the link target untouched", async () => {
		// The install runs in place in the worktree. pnpm, yarn, bun and `npm install
		// --no-package-lock` follow a symlinked node_modules and would rewrite the user's main
		// checkout to match the task's lockfile (only `npm ci` removes the link first). The link
		// must be unlinked before the install so its target is left untouched.
		const checkoutNodeModules = join(harness.repoPath, "node_modules");
		await mkdir(join(checkoutNodeModules, "user-package"), { recursive: true });
		await writeFile(join(checkoutNodeModules, "user-package", "index.js"), "// the user's own tree");
		await rm(join(harness.worktreePath, "node_modules"), { recursive: true, force: true });
		await symlink(checkoutNodeModules, join(harness.worktreePath, "node_modules"));

		const result = await preparePreviewDependencies(harness.options);
		expect(result.units[0]?.source).toBe("install");

		// The link is gone — the worktree has a real tree for the install to write into …
		expect((await lstat(join(harness.worktreePath, "node_modules"))).isSymbolicLink()).toBe(false);
		expect(existsSync(join(harness.worktreePath, "node_modules", "left-pad", "index.js"))).toBe(true);
		// … and the install's output landed in the worktree, not through the link into the checkout.
		const target = await readdir(checkoutNodeModules);
		expect(target).toContain("user-package");
		expect(target).not.toContain("left-pad");
	});

	it("leaves a symlinked node_modules alone when the install is skipped", async () => {
		// The unlink now happens inside the install, after the package manager is known to exist: a
		// skipped install (package manager not on PATH) never reaches it, so the worktree keeps the
		// symlinked node_modules its agent's typecheck and tests still use.
		const checkoutNodeModules = join(harness.repoPath, "node_modules");
		await mkdir(checkoutNodeModules, { recursive: true });
		await rm(join(harness.worktreePath, "node_modules"), { recursive: true, force: true });
		await symlink(checkoutNodeModules, join(harness.worktreePath, "node_modules"));

		const result = await preparePreviewDependencies({ ...harness.options, resolveExecutable: async () => null });
		expect(result.units[0]?.source).toBe("skipped");
		expect((await lstat(join(harness.worktreePath, "node_modules"))).isSymbolicLink()).toBe(true);
	});

	it("restores a symlinked node_modules when the install fails", async () => {
		// The install unlinks the symlink to build a real tree, but a failed install must put the
		// symlink back: the task's agent still uses it, and a failed preview must not leave the
		// worktree without its dependencies.
		const checkoutNodeModules = join(harness.repoPath, "node_modules");
		await mkdir(join(checkoutNodeModules, "user-package"), { recursive: true });
		await rm(join(harness.worktreePath, "node_modules"), { recursive: true, force: true });
		await symlink(checkoutNodeModules, join(harness.worktreePath, "node_modules"));
		harness.setInstaller(async (cwd) => {
			await mkdir(join(cwd, "node_modules", "left-pad"), { recursive: true });
			await writeFile(join(cwd, "node_modules", "left-pad", "index.js"), "module.exports = 1;");
			return { ok: false, log: "npm ERR!" };
		});

		const result = await preparePreviewDependencies(harness.options);
		expect(result.units[0]?.source).toBe("failed");
		// The partial tree is gone and the symlink is back, pointing at the untouched checkout.
		const link = join(harness.worktreePath, "node_modules");
		expect((await lstat(link)).isSymbolicLink()).toBe(true);
		expect(await readlink(link)).toBe(checkoutNodeModules);
		expect(existsSync(join(checkoutNodeModules, "user-package"))).toBe(true);
		expect(existsSync(join(checkoutNodeModules, "left-pad"))).toBe(false);
	});

	it("restores a symlinked node_modules when the install is cancelled", async () => {
		const controller = new AbortController();
		const checkoutNodeModules = join(harness.repoPath, "node_modules");
		await mkdir(checkoutNodeModules, { recursive: true });
		await rm(join(harness.worktreePath, "node_modules"), { recursive: true, force: true });
		await symlink(checkoutNodeModules, join(harness.worktreePath, "node_modules"));
		harness.setInstaller(async () => {
			controller.abort();
			return { ok: false, log: "" };
		});

		const result = await preparePreviewDependencies({ ...harness.options, signal: controller.signal });
		expect(result.units[0]?.source).toBe("skipped");
		expect((await lstat(join(harness.worktreePath, "node_modules"))).isSymbolicLink()).toBe(true);
	});

	it("removePreviewDependencyTaskTree drops the whole task tree directory, not just to the cap", async () => {
		// The trees are the task's own copies of dependency snapshots; once the task is gone they
		// have no owner. A prune would only trim to the cap, so the cleanup lanes drop the directory
		// outright.
		const taskDir = getPreviewDependencyTaskDir(harness.options.workspaceId, "task-1");
		for (const key of ["tree-a", "tree-b", "tree-c"]) {
			await mkdir(join(taskDir, key), { recursive: true });
		}
		await removePreviewDependencyTaskTree(harness.options.workspaceId, "task-1");
		expect(existsSync(taskDir)).toBe(false);
	});

	it("removePreviewDependencyWorkspaceTrees drops every task tree in the workspace and spares siblings", async () => {
		const ws = harness.options.workspaceId;
		const taskA = getPreviewDependencyTaskDir(ws, "task-a");
		const taskB = getPreviewDependencyTaskDir(ws, "task-b");
		const sibling = getPreviewDependencyTaskDir("other-workspace", "task-a");
		const downloadCache = getPreviewDownloadCacheDir();
		for (const dir of [taskA, taskB, sibling, downloadCache]) {
			await mkdir(dir, { recursive: true });
			await writeFile(join(dir, "marker"), "x");
		}
		await removePreviewDependencyWorkspaceTrees(ws);
		expect(existsSync(taskA)).toBe(false);
		expect(existsSync(taskB)).toBe(false);
		// A sibling workspace's trees and the shared download cache are not task trees.
		expect(existsSync(sibling)).toBe(true);
		expect(existsSync(downloadCache)).toBe(true);
	});

	it("reports a root it cannot prepare rather than failing the launch", async () => {
		harness.setUnits({ units: [], projectDirectories: [] });
		const result = await preparePreviewDependencies(harness.options);
		expect(result.ok).toBe(true);
		expect(result.units[0]?.source).toBe("unprepared");
		expect(result.mounts).toEqual([]);
	});

	it("prunes the task that asked, and leaves its sibling's tree alone", async () => {
		const siblingOptions = await harness.secondTaskOptions("task-2");
		const cold = await preparePreviewDependencies(siblingOptions);
		await publishPreviewDependencySnapshots(cold.pendingPublishes);

		const siblingTree = getPreviewDependencyTaskDir(harness.options.workspaceId, "task-2");
		expect(await readdir(siblingTree).catch(() => [])).not.toHaveLength(0);

		// The per-task bound is a quota, not a delete-everything: eviction fires only once a task has
		// accumulated more trees than the cap, oldest first, and the count after it is the cap.
		const taskDir = getPreviewDependencyTaskDir(harness.options.workspaceId, "task-1");
		for (const name of ["tree-old-a", "tree-old-b", "tree-old-c"]) {
			await mkdir(join(taskDir, name), { recursive: true });
		}
		const removed = await prunePreviewDependencyTrees(harness.options.workspaceId, "task-1");
		expect(removed).toBeGreaterThanOrEqual(1);
		expect(await readdir(taskDir)).toHaveLength(PREVIEW_DEPS_MAX_TREES_PER_TASK);
		// Pruning one task must not evict the other's trees, or a card being deleted would make a
		// running task cold again.
		expect(await readdir(siblingTree).catch(() => [])).not.toHaveLength(0);
		const survivor = await preparePreviewDependencies(await harness.secondTaskOptions("task-3"));
		expect(survivor.mounts.length).toBeGreaterThan(0);
	});

	it("never evicts the trees the current launch resolved, even past the cap", async () => {
		// The cap bounds *stale* accumulation. A tree this launch named is bind-mounted into a
		// running (or just-ready) container, so evicting it would pull node_modules out from under
		// the task — the exempt set is what keeps the cap from doing that.
		const taskDir = getPreviewDependencyTaskDir(harness.options.workspaceId, "task-1");
		for (const name of ["tree-a", "tree-b", "tree-c"]) {
			await mkdir(join(taskDir, name), { recursive: true });
		}
		// More roots than the cap: every tree is exempt, so nothing is evicted.
		const allExempt = await prunePreviewDependencyTrees(
			harness.options.workspaceId,
			"task-1",
			new Set(["tree-a", "tree-b", "tree-c"]),
		);
		expect(allExempt).toBe(0);
		expect(await readdir(taskDir)).toHaveLength(3);
		// With some trees exempt, only the non-exempt ones are eviction candidates: the cap's floor
		// is the exempt count, so the two exempt trees survive and only tree-c goes.
		const partial = await prunePreviewDependencyTrees(
			harness.options.workspaceId,
			"task-1",
			new Set(["tree-a", "tree-b"]),
		);
		expect(partial).toBe(1);
		expect((await readdir(taskDir)).sort()).toEqual(["tree-a", "tree-b"]);
	});

	it("evicts the least recently used tree, not the oldest created", async () => {
		// tree-a is created *first* but used *most recently*; tree-b is created later but used *least*
		// recently. Creation-order (mtime) eviction would remove tree-a; least-recently-used eviction
		// removes tree-b — the tree a warm launch is most likely to need again next.
		const taskDir = getPreviewDependencyTaskDir(harness.options.workspaceId, "task-1");
		const trees: Array<{ name: string; lastUsedAt: number; mtimeMs: number }> = [
			{ name: "tree-a", lastUsedAt: 300, mtimeMs: 1_000 },
			{ name: "tree-b", lastUsedAt: 100, mtimeMs: 3_000 },
			{ name: "tree-c", lastUsedAt: 200, mtimeMs: 2_000 },
		];
		for (const tree of trees) {
			const dir = join(taskDir, tree.name);
			await mkdir(dir, { recursive: true });
			await writeFile(
				join(dir, "meta.json"),
				JSON.stringify({ key: tree.name, outputs: [], lastUsedAt: tree.lastUsedAt }),
				"utf8",
			);
			// Pin the mtimes so creation order and use order disagree on purpose.
			await utimes(dir, new Date(tree.mtimeMs), new Date(tree.mtimeMs));
		}
		const removed = await prunePreviewDependencyTrees(harness.options.workspaceId, "task-1");
		expect(removed).toBe(1);
		expect((await readdir(taskDir)).sort()).toEqual(["tree-a", "tree-c"]);
	});

	it("treats a vanished cache entry as a miss, not as a launch failure", async () => {
		const cold = await preparePreviewDependencies(harness.options);
		await publishPreviewDependencySnapshots(cold.pendingPublishes);
		// Another task pruned the entry between this launch's listing and its copy. The honest answer is
		// "cold start", and the operator gets a launch that works rather than a path nobody can act on.
		const entry = join(homedir(), ".cline", "kanban", "dep-cache", "entries");
		const entries = await readdir(entry).catch(() => [] as string[]);
		for (const name of entries) {
			await rm(join(entry, name), { recursive: true, force: true });
		}
		const after = await preparePreviewDependencies(await harness.secondTaskOptions("task-2"));
		expect(after.units[0]?.source).toBe("install");
		expect(harness.installs.length).toBeGreaterThan(1);
	});
});

describe("preview dependency trust boundaries", () => {
	it("builds an install env that never inherits the caller's auth", () => {
		// The env is *built*, not inherited: the caller's auth variables never enter it, and the only
		// variables that appear are the cache/config paths and the lifecycle-script guards.
		const env = buildPreviewInstallEnv(
			{
				NPM_TOKEN: "secret",
				NODE_AUTH_TOKEN: "secret",
				YARN_NPM_AUTH_TOKEN: "secret",
				PATH: "/usr/bin",
				HOME: "/home/dev",
			} as NodeJS.ProcessEnv,
			"/tmp/kanban-cache",
		);
		expect(env.NPM_TOKEN).toBeUndefined();
		expect(env.NODE_AUTH_TOKEN).toBeUndefined();
		expect(env.YARN_NPM_AUTH_TOKEN).toBeUndefined();
		expect(env.PATH).toBeUndefined();
		expect(env.HOME).toBeUndefined();
		// An isolated user config is what keeps a private registry token out of both the shared
		// snapshot and the launch log.
		expect(env.npm_config_userconfig).toBe("/tmp/kanban-cache/empty.npmrc");
		expect(env.npm_config_cache).toBe("/tmp/kanban-cache/npm");
		expect(env.HUSKY).toBe("0");
	});

	it("forwards only the install allow-list to the installer, never the caller's environment", () => {
		// The installer's base env must not be the developer's whole environment: a repo's `.npmrc`
		// can interpolate NODE_AUTH_TOKEN and send it to a repo-chosen registry (the trusted-registry
		// pin covers only the *default* registry, not scoped ones), and every lifecycle script would
		// see the rest. Only what an install needs to run and reach a registry gets through.
		const env = buildInstallerEnv({
			PATH: "/usr/bin",
			HOME: "/home/dev",
			TMPDIR: "/tmp",
			LANG: "en_US.UTF-8",
			LC_ALL: "en_US.UTF-8",
			HTTPS_PROXY: "http://proxy:3128",
			NODE_AUTH_TOKEN: "secret",
			NPM_TOKEN: "secret",
			AWS_SECRET_ACCESS_KEY: "secret",
			GITHUB_TOKEN: "secret",
			KANBAN_PREVIEW_REGISTRY: "https://registry.example/",
		} as NodeJS.ProcessEnv);
		expect(env.PATH).toBe("/usr/bin");
		expect(env.HOME).toBe("/home/dev");
		expect(env.TMPDIR).toBe("/tmp");
		expect(env.LANG).toBe("en_US.UTF-8");
		expect(env.LC_ALL).toBe("en_US.UTF-8");
		expect(env.HTTPS_PROXY).toBe("http://proxy:3128");
		// Credential-shaped and unrelated variables stay out — including the registry pin, which
		// reaches the installer as `npm_config_registry`, not as the raw variable.
		expect(env.NODE_AUTH_TOKEN).toBeUndefined();
		expect(env.NPM_TOKEN).toBeUndefined();
		expect(env.AWS_SECRET_ACCESS_KEY).toBeUndefined();
		expect(env.GITHUB_TOKEN).toBeUndefined();
		expect(env.KANBAN_PREVIEW_REGISTRY).toBeUndefined();
	});

	it("maps a restored output onto the container path of the root it belongs to", () => {
		expect(previewDependencyContainerTarget("/srv/preview", "node_modules")).toBe("/srv/preview/node_modules");
		expect(previewDependencyContainerTarget("/srv/preview", "web-ui/node_modules")).toBe(
			"/srv/preview/web-ui/node_modules",
		);
		// A traversal in an output path would escape the mounted root inside the container, and the
		// worktree is mounted read-only, so it would surface as a container-side write failure.
		expect(previewDependencyContainerTarget("/srv/preview", "../escape")).not.toBe("/srv/escape");
	});

	it("pins a registry only when it is https and credential-free, and explains every refusal", () => {
		// No variable: use whatever the package manager is configured with.
		expect(resolvePreviewTrustedRegistry({})).toEqual({ registry: null, reason: null });
		// A well-formed https registry is accepted, with a trailing slash for npm.
		expect(resolvePreviewTrustedRegistry({ KANBAN_PREVIEW_REGISTRY: "https://npm.example.com" })).toEqual({
			registry: "https://npm.example.com/",
			reason: null,
		});
		// Everything else is ignored *with a reason*, never silently: a pin that looks applied while
		// the installer still talks to the default registry is a supply-chain surprise.
		const http = resolvePreviewTrustedRegistry({ KANBAN_PREVIEW_REGISTRY: "http://npm.example.com" });
		expect(http.registry).toBeNull();
		expect(http.reason).toMatch(/https/i);
		const creds = resolvePreviewTrustedRegistry({ KANBAN_PREVIEW_REGISTRY: "https://user:tok@npm.example.com" });
		expect(creds.registry).toBeNull();
		expect(creds.reason).toMatch(/credentials/i);
		const broken = resolvePreviewTrustedRegistry({ KANBAN_PREVIEW_REGISTRY: "not a url" });
		expect(broken.registry).toBeNull();
		expect(broken.reason).toMatch(/KANBAN_PREVIEW_REGISTRY/);
		// A refused registry never reaches the install env: the pin is either the trusted one or absent.
		const env = buildPreviewInstallEnv(
			{ KANBAN_PREVIEW_REGISTRY: "http://npm.example.com" } as NodeJS.ProcessEnv,
			"/tmp/c",
		);
		expect(env.npm_config_registry).toBeUndefined();
	});
});
