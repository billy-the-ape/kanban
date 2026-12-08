/**
 * Starts both the runtime server and Vite web UI dev server on an
 * automatically-selected free port. Use via `npm run dev:full` or the
 * VS Code "Dev (Full Stack)" launch config.
 *
 * ER-04 added the explicit-launch inputs a managed preview needs — both application ports, both
 * bind addresses, the extra `Host` name Vite must accept, headless, a Vite dep-cache outside the
 * source tree, a disposable state root, and a seeded demo project to run the inner instance from.
 * With none of those flags this script behaves exactly as it always did: auto-selected ports, a
 * browser tab, and `npm ci` in whichever install unit was missing. The shared contract lives in
 * `scripts/preview-launch.mjs` (node built-ins only, because it runs before dependencies exist).
 */
import { dirname, isAbsolute, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { spawn, spawnSync } from "node:child_process";

import {
	buildPreviewChildEnv,
	DEPS_MODE_ENV,
	describePreparedDependencyFailure,
	findPort,
	findPortConflicts,
	inspectPreparedDependencies,
	parsePreviewDevArgs,
	PREVIEW_LAUNCH_ENV,
	waitForPort,
} from "./preview-launch.mjs";

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const isWindows = process.platform === "win32";

async function fail(message, code = 1) {
	console.error(`\n[dev-full] ${message}\n`);
	process.exit(code);
}

const previewArgs = parsePreviewDevArgs(process.argv.slice(2));
const depsMode = previewArgs.depsMode ?? (process.env[DEPS_MODE_ENV]?.trim() || "install");

async function ensureDependenciesInstalled() {
	if (depsMode === "skip") {
		return;
	}
	if (depsMode === "prepared") {
		// A preview mounts the task worktree read-only, so an install here could only ever write
		// into the wrong tree (the host checkout, or a sibling worktree). Refuse instead: the
		// worktree dependency layer — or an explicit `npm run install:all` — owns preparing deps.
		const inspection = await inspectPreparedDependencies(repoRoot);
		if (!inspection.ready) {
			await fail(describePreparedDependencyFailure(inspection, repoRoot));
		}
		return;
	}
	const lockIndicator = join(repoRoot, "node_modules", ".package-lock.json");
	const { access } = await import("node:fs/promises");
	try {
		await access(lockIndicator);
		return;
	} catch {
		// node_modules is missing; fall through to install below.
	}
	console.warn("node_modules not installed in this worktree. Running npm ci...");
	for (const args of [["ci"], ["--prefix", "web-ui", "ci"]]) {
		const result = spawnSync("npm", args, { cwd: repoRoot, stdio: "inherit", shell: isWindows });
		if (result.status !== 0) {
			process.exit(result.status ?? 1);
		}
	}
}

// Must run before importing any third-party modules so a fresh worktree with
// an empty node_modules can bootstrap itself using only node: built-ins.
await ensureDependenciesInstalled();

const withShutdownCleanupFlag = "--with-shutdown-cleanup";
const requestedRuntimeArgs = previewArgs.runtimeArgs.filter((arg) => arg !== withShutdownCleanupFlag);
const hasExplicitSkipCleanupArg = requestedRuntimeArgs.some((arg) => arg === "--skip-shutdown-cleanup");
const shouldDefaultSkipShutdownCleanup = !previewArgs.runtimeArgs.includes(withShutdownCleanupFlag);

/**
 * An explicitly requested port is a strict one: drifting to the next free port would hand the
 * gateway an origin nobody reserved and the operator would see a frame that cannot load. Auto-
 * selection is only for the historical no-flag launch, where nothing upstream pinned a number.
 */
async function resolvePort(explicit, start, reserved) {
	if (explicit !== null) {
		return explicit;
	}
	return findPort(start, reserved);
}

const runtimeHost = previewArgs.host ?? "127.0.0.1";
const webHost = previewArgs.webHost ?? "127.0.0.1";
const isPreview = previewArgs.preview || process.env[PREVIEW_LAUNCH_ENV]?.trim() === "1";
/**
 * Vite's dep optimizer writes `node_modules/.vite` on first load, which a read-only preview mount
 * forbids. Defaulting it into the generation's `/tmp` tmpfs is what keeps the profile from having
 * to grant `node_modules` write access just to survive its own first request.
 */
const viteCacheDir =
	previewArgs.viteCacheDir ??
	(isPreview ? join(process.env.TMPDIR?.trim() || "/tmp", "kanban-preview", "vite") : null);
const runtimePort = await resolvePort(previewArgs.runtimePort, 3484);
const webUiPort = await resolvePort(previewArgs.webUiPort, 4173, new Set([runtimePort]));
const strictPorts = isPreview || previewArgs.strictPorts || previewArgs.runtimePort !== null || previewArgs.webUiPort !== null;

if (runtimePort === webUiPort) {
	await fail(`--runtime-port and --web-ui-port must differ (both asked for ${runtimePort}).`);
}
if (strictPorts) {
	// Each port is probed against the address its own process binds, and released immediately —
	// a preview that cannot have its port says so here, instead of answering the gateway with an
	// origin nobody reserved.
	const probes = [
		{ port: runtimePort, host: runtimeHost, label: "Runtime" },
		{ port: webUiPort, host: webHost, label: "Web UI" },
	];
	for (const probe of probes) {
		const conflicts = await findPortConflicts([probe.port], probe.host);
		if (conflicts.length > 0) {
			await fail(
				`${probe.label} port ${probe.port} is already in use on ${probe.host}. ` +
					(probe.port === webUiPort
						? "Another preview or dev server holds it; pass a different --web-ui-port."
						: "Pass a different --runtime-port, or stop the process holding it."),
			);
		}
	}
}

const runtimeCliArgs = [
	"--port",
	String(runtimePort),
	"--no-open",
	...(previewArgs.host ? ["--host", previewArgs.host] : []),
	...(shouldDefaultSkipShutdownCleanup && !hasExplicitSkipCleanupArg ? ["--skip-shutdown-cleanup"] : []),
	...requestedRuntimeArgs,
];

const childEnv = buildPreviewChildEnv({
	baseEnv: process.env,
	runtimePort,
	webUiPort,
	webHost: previewArgs.webHost,
	allowedHosts: previewArgs.allowedHosts,
	viteCacheDir,
	stateRoot: previewArgs.stateRoot,
	worktreesRoot: previewArgs.worktreesRoot,
	preview: isPreview,
});

console.log(`\n  Runtime port: ${runtimePort}`);
console.log(`  Web UI:       http://127.0.0.1:${webUiPort}`);
if (previewArgs.webHost) {
	console.log(`  Web UI bind:  ${previewArgs.webHost}`);
}
if (previewArgs.stateRoot) {
	console.log(`  State root:   ${previewArgs.stateRoot}`);
}
if (viteCacheDir) {
	console.log(`  Vite cache:   ${viteCacheDir}`);
}
console.log("");

const tsxBin = isWindows
	? join(repoRoot, "node_modules", ".bin", "tsx.cmd")
	: join(repoRoot, "node_modules", ".bin", "tsx");
const cliEntry = join(repoRoot, "src", "cli.ts");

/**
 * A preview runs the inner Kanban against a synthetic project, not the task checkout, while both
 * processes still execute the task's own code. That split is only sound because every path above
 * is absolute: with a relative `src/cli.ts` or `--prefix web-ui`, the demo project would silently
 * start the *host's* CLI out of whatever tree happened to be nearby.
 */
let runtimeCwd = repoRoot;
if (previewArgs.demoDir) {
	const seedArgs = [join(repoRoot, "scripts", "preview-demo-seed.ts")];
	if (previewArgs.demoDir !== "auto") {
		seedArgs.push("--demo-dir", previewArgs.demoDir);
	}
	const seeded = await new Promise((resolveSeed) => {
		const child = spawn(tsxBin, seedArgs, { env: childEnv, cwd: repoRoot });
		let output = "";
		child.stdout.on("data", (chunk) => {
			output += chunk.toString();
		});
		child.stderr.on("data", (chunk) => process.stderr.write(chunk));
		child.on("exit", (code) => resolveSeed({ code, output }));
	});
	if (seeded.code !== 0) {
		await fail("Seeding the preview demo project failed, so the inner runtime was not started.");
	}
	const seededPath = seeded.output.trim().split("\n").filter(Boolean).pop();
	if (!seededPath || !isAbsolute(seededPath)) {
		await fail("Seeding the preview demo project produced no absolute project path.");
	}
	runtimeCwd = seededPath;
	console.log(`  Demo project: ${runtimeCwd}\n`);
}

// Deferred until every check that needs only node built-ins has run, so a launch that is going to
// fail (unprepared dependencies, a port someone else holds) fails with its own message instead of
// ERR_MODULE_NOT_FOUND from a tree that was never installed.
const { default: treeKill } = await import("tree-kill");
const { default: open } = await import("open");

const runtime = spawn(tsxBin, ["watch", cliEntry, ...runtimeCliArgs], {
	env: childEnv,
	cwd: runtimeCwd,
	stdio: "inherit",
});

let vite;
let exiting = false;

function cleanup(exitCode = 0) {
	if (exiting) return;
	exiting = true;
	if (runtime.pid) treeKill(runtime.pid);
	if (vite?.pid) treeKill(vite.pid);
	process.exit(exitCode);
}

process.on("SIGTERM", () => cleanup(0));
process.on("SIGINT", () => cleanup(0));
runtime.on("exit", () => cleanup(1));

// Wait for runtime to accept connections before starting Vite.
// A bind-all address is still reachable on loopback; anything else is probed where it was bound.
try {
	await waitForPort(runtimePort, { host: runtimeHost === "0.0.0.0" ? "127.0.0.1" : runtimeHost });
} catch (error) {
	const message = error instanceof Error ? error.message : String(error);
	console.error(`Failed to start runtime: ${message}`);
	cleanup(1);
}

vite = spawn("npm", ["--prefix", join(repoRoot, "web-ui"), "run", "dev"], {
	env: childEnv,
	cwd: repoRoot,
	stdio: "inherit",
	shell: isWindows,
});

vite.on("exit", () => cleanup(1));

// Auto-open browser after a short delay for Vite to start. A managed preview is headless: the
// frame is opened by the outer board through the gateway, and an auto-open would spawn a browser
// inside a container that has none.
if (!previewArgs.headless) {
	setTimeout(() => {
		open(`http://127.0.0.1:${webUiPort}`);
	}, 2000);
}
