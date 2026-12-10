/**
 * ER-04: the shared launch contract behind `npm run dev:full` and a Kanban preview of Kanban.
 *
 * This module is deliberately plain ESM over node built-ins only. `scripts/dev-full.mjs` imports
 * it *before* dependencies exist, so pulling in anything from `node_modules` — or anything from
 * `src/`, which needs tsx — would break the very first run it is used to set up. It is also read
 * by `web-ui/vite.config.ts`, so the variable names, the defaults, and the loopback rules have one
 * owner instead of three.
 *
 * What it owns:
 * - the flag/env contract for an explicit preview launch (both application ports, both bind
 *   addresses, the extra Host names, headless, the Vite dep-cache outside the source tree);
 * - strict port checking, so a preview that cannot have its port says so instead of starting on a
 *   neighbour and reporting a frame that 404s;
 * - the "dependencies must already be prepared" check a preview launch uses instead of installing,
 *   because the preview's source tree is mounted read-only and silently installing against the
 *   wrong tree is how an agent's edits get frozen out of its own app.
 */
import { connect, createServer } from "node:net";
import { access, stat } from "node:fs/promises";
import { join } from "node:path";

/** Kanban's default runtime port (`src/core/runtime-endpoint.ts`). */
export const DEFAULT_RUNTIME_PORT = 3484;
/** Kanban's default Vite dev-server port (`web-ui/vite.config.ts`). */
export const DEFAULT_WEB_UI_PORT = 4173;
/** The private interface an inner preview runtime binds. */
export const DEFAULT_PREVIEW_RUNTIME_HOST = "127.0.0.1";
/** Loopback is the default front-end bind; a preview container needs `0.0.0.0`. */
export const DEFAULT_PREVIEW_WEB_HOST = "0.0.0.0";
/** Variable that lists the exact origins the runtime accepts from its front end. */
export const DEV_SERVER_ORIGINS_ENV = "KANBAN_DEV_SERVER_ORIGINS";
/** Variable that relocates the inner runtime's state root (ER-04). */
export const RUNTIME_HOME_DIR_ENV = "KANBAN_HOME_DIR";
/** Variable that relocates the inner runtime's task-worktrees root (ER-04). */
export const WORKTREES_HOME_DIR_ENV = "KANBAN_WORKTREES_HOME_DIR";
/** Vite's dep cache, when the source tree must stay read-only. */
export const WEB_UI_CACHE_DIR_ENV = "KANBAN_WEB_UI_CACHE_DIR";
/** Extra `Host` values Vite accepts (the exact preview hostname; not a wildcard). */
export const WEB_UI_ALLOWED_HOSTS_ENV = "KANBAN_WEB_UI_ALLOWED_HOSTS";
/** Vite's bind address. */
export const WEB_UI_HOST_ENV = "KANBAN_WEB_UI_HOST";
/**
 * How the launcher obtains `node_modules`. `install` is the historical `dev:full` behavior,
 * `prepared` refuses to install, and `skip` neither installs nor checks.
 */
export const DEPS_MODES = ["install", "prepared", "skip"];
export const DEPS_MODE_ENV = "KANBAN_PREVIEW_DEPS";

/** Marks a launch that is a preview rather than a human's own dev server. */
export const PREVIEW_LAUNCH_ENV = "KANBAN_PREVIEW_LAUNCH";

/**
 * Credentials a host-launched preview must never inherit. Kanban forwards its environment to the
 * runtime and the dev server, and both hand parts of it to agent CLIs and to `gh`, so a demo
 * instance started outside a container would otherwise be able to open pull requests, push, and
 * bill a real provider account on the operator's token. Prefixes only: the point is that nothing
 * matching a deploy- or provider-shaped name survives.
 */
export const PREVIEW_SCRUB_PREFIXES = [
	"AWS_",
	"AZURE_",
	"GITHUB_",
	"GH_",
	"GITLAB_",
	"ANTHROPIC_",
	"OPENAI_",
	"GOOGLE_",
	"GEMINI_",
	"CLINE_",
	"NPM_",
	"NODE_AUTH_",
	"SLACK_",
	"LINEAR_",
	"SENTRY_",
	"POSTHOG_",
	"FEATUREBASE_",
];

/** Variables whose *value* is a secret regardless of how the name is spelled. */
export const PREVIEW_SCRUB_SUFFIXES = ["_API_KEY", "_TOKEN", "_SECRET", "_PASSWORD", "_CREDENTIALS"];

/** Loopback names a browser can use to reach a dev server bound to all interfaces. */
const LOOPBACK_HOSTS = new Set(["127.0.0.1", "localhost", "0.0.0.0", "::", "::1"]);

function trim(value) {
	return typeof value === "string" ? value.trim() : "";
}

/** Whether a variable name is deploy- or provider-shaped and must not reach a demo instance. */
export function isPreviewScrubbedName(name) {
	const upper = name.toUpperCase();
	return (
		PREVIEW_SCRUB_PREFIXES.some((prefix) => upper.startsWith(prefix)) ||
		PREVIEW_SCRUB_SUFFIXES.some((suffix) => upper.endsWith(suffix))
	);
}

function parsePortValue(raw, label) {
	const value = trim(raw);
	if (value.length === 0) {
		return null;
	}
	const parsed = Number.parseInt(value, 10);
	if (!Number.isInteger(parsed) || parsed < 1 || parsed > 65535) {
		throw new Error(`${label} must be an integer between 1 and 65535 (received ${JSON.stringify(raw)}).`);
	}
	return parsed;
}

function parseList(raw) {
	return (raw ?? "")
		.split(",")
		.map((entry) => entry.trim())
		.filter((entry) => entry.length > 0);
}

/**
 * Everything `dev:full` understands beyond the flags it forwards to the runtime. Unknown flags are
 * returned untouched so `kanban`'s own options (`--agent`, `--https`, …) keep working, and the
 * historical `--with-shutdown-cleanup` / `--skip-shutdown-cleanup` pair is preserved verbatim.
 */
export function parsePreviewDevArgs(argv) {
	const parsed = {
		runtimePort: null,
		webUiPort: null,
		host: null,
		webHost: null,
		allowedHosts: [],
		strictPorts: false,
		headless: false,
		depsMode: null,
		stateRoot: null,
		worktreesRoot: null,
		viteCacheDir: null,
		demoDir: null,
		preview: false,
		runtimeArgs: [],
	};
	const requireValue = (name, value) => {
		if (value === undefined || value.startsWith("-")) {
			throw new Error(`Missing value for ${name}.`);
		}
		return value;
	};

	for (let index = 0; index < argv.length; index += 1) {
		const arg = argv[index];
		switch (arg) {
			case "--runtime-port":
				parsed.runtimePort = parsePortValue(requireValue(arg, argv[++index]), arg);
				break;
			case "--web-ui-port":
				parsed.webUiPort = parsePortValue(requireValue(arg, argv[++index]), arg);
				break;
			case "--host":
				parsed.host = requireValue(arg, argv[++index]);
				break;
			case "--web-host":
				parsed.webHost = requireValue(arg, argv[++index]);
				break;
			case "--allow-host":
				parsed.allowedHosts.push(requireValue(arg, argv[++index]));
				break;
			case "--vite-cache":
				parsed.viteCacheDir = requireValue(arg, argv[++index]);
				break;
			case "--state-root":
				parsed.stateRoot = requireValue(arg, argv[++index]);
				break;
			case "--worktrees-root":
				parsed.worktreesRoot = requireValue(arg, argv[++index]);
				break;
			case "--seed-demo":
				parsed.demoDir = argv[index + 1] && !argv[index + 1].startsWith("-") ? argv[++index] : "auto";
				break;
			case "--strict-ports":
				parsed.strictPorts = true;
				break;
			case "--headless":
				parsed.headless = true;
				break;
			case "--deps": {
				const mode = requireValue(arg, argv[++index]);
				if (!DEPS_MODES.includes(mode)) {
					throw new Error(
						`--deps must be one of ${DEPS_MODES.join(", ")} (received ${JSON.stringify(mode)}).`,
					);
				}
				parsed.depsMode = mode;
				break;
			}
			case "--preview":
				parsed.preview = true;
				break;
			default:
				// Anything else belongs to the runtime, in order. `--agent codex` therefore arrives
				// as two entries across two iterations, which is exactly what the historical
				// pass-through produced.
				parsed.runtimeArgs.push(arg);
		}
	}
	return parsed;
}

/**
 * The environment both children share. Ports are always published (the runtime and Vite resolve
 * the same numbers the launcher probed), and the front-end origins are derived from the port that
 * will actually be served — the historical hard-coding of 4173 is what broke the inner Kanban.
 *
 * In preview mode the environment is also *reduced*. A host-launched preview would otherwise
 * inherit the operator's tokens (the runtime hands them to agent CLIs and to `gh`) and, worse, the
 * operator's own preview settings — so the inner Kanban could start a nested preview of itself and
 * fight the outer one for the engine. Nothing named `KANBAN_PREVIEW*` survives, and the launch
 * turns the lane off explicitly instead of relying on the variable being absent.
 */
export function buildPreviewChildEnv(options) {
	const preview = Boolean(options.preview);
	const env = { ...options.baseEnv };
	if (preview) {
		for (const name of Object.keys(env)) {
			if (name.toUpperCase().startsWith("KANBAN_PREVIEW") || isPreviewScrubbedName(name)) {
				delete env[name];
			}
		}
		// An inner instance never launches a preview, whatever the host shell exported.
		env.KANBAN_PREVIEW_ENABLED = "0";
		env.KANBAN_PREVIEW_RUNNER = "none";
		env.KANBAN_PREVIEW_GATEWAY_ENABLED = "0";
	}
	env.NODE_ENV = "development";
	env.KANBAN_RUNTIME_PORT = String(options.runtimePort);
	env.KANBAN_WEB_UI_PORT = String(options.webUiPort);
	if (options.webHost) {
		env[WEB_UI_HOST_ENV] = options.webHost;
	}
	if (options.allowedHosts?.length) {
		env[WEB_UI_ALLOWED_HOSTS_ENV] = options.allowedHosts.join(",");
	}
	if (options.viteCacheDir) {
		env[WEB_UI_CACHE_DIR_ENV] = options.viteCacheDir;
	}
	if (options.stateRoot) {
		env[RUNTIME_HOME_DIR_ENV] = options.stateRoot;
	}
	if (options.worktreesRoot) {
		env[WORKTREES_HOME_DIR_ENV] = options.worktreesRoot;
	}
	if (preview) {
		env[PREVIEW_LAUNCH_ENV] = "1";
	}
	env[DEV_SERVER_ORIGINS_ENV] = buildDevServerOrigins({
		webUiPort: options.webUiPort,
		webHost: options.webHost,
	}).join(",");
	return env;
}

/**
 * Exact origins a browser may present to the runtime through the dev server. A front end bound to
 * a wildcard address is reached by name, so loopback names are what we can honestly publish here;
 * a concrete bind address adds its own name. Never a wildcard: this list *is* the runtime's CORS
 * allow list for browser traffic.
 */
export function buildDevServerOrigins(options) {
	const port = options.webUiPort;
	const hosts = [];
	const webHost = trim(options.webHost);
	if (webHost.length > 0 && !LOOPBACK_HOSTS.has(webHost)) {
		hosts.push(webHost);
	}
	hosts.push("localhost", "127.0.0.1");
	const origins = [];
	for (const host of hosts) {
		const origin = `http://${host}:${port}`;
		if (!origins.includes(origin)) {
			origins.push(origin);
		}
	}
	return origins;
}

function listenOnce(port, host) {
	return new Promise((resolve) => {
		const server = createServer();
		server.once("error", (error) => {
			resolve({ port, host, error: error?.code ?? "error" });
		});
		server.listen(port, host, () => {
			server.close(() => resolve(null));
		});
	});
}

/**
 * Report the ports that are already taken. Probing is done by the launcher rather than left to the
 * children: a dev server that silently starts on the next free port answers the gateway with an
 * origin nobody reserved, and the operator sees a frame that cannot load.
 */
export async function findPortConflicts(ports, host) {
	const conflicts = [];
	for (const port of ports) {
		const result = await listenOnce(port, host);
		if (result) {
			conflicts.push(result);
		}
	}
	return conflicts;
}

/** Wait for a TCP port to accept connections (used for the runtime before Vite starts). */
export function waitForPort(port, { timeout = 15000, host = "127.0.0.1" } = {}) {
	const start = Date.now();
	return new Promise((resolve, reject) => {
		const attempt = () => {
			const socket = connect(port, host);
			socket.on("connect", () => {
				socket.destroy();
				resolve();
			});
			socket.on("error", () => {
				if (Date.now() - start > timeout) {
					reject(new Error(`Runtime did not start within ${timeout}ms`));
				} else {
					setTimeout(attempt, 200);
				}
			});
		};
		attempt();
	});
}

/** Find a free port at or after `start`, skipping `reserved`. */
export function findPort(start, reserved = new Set()) {
	if (reserved.has(start)) {
		return findPort(start + 1, reserved);
	}
	return new Promise((resolve) => {
		const server = createServer();
		server.listen(start, "127.0.0.1", () => {
			server.close(() => resolve(start));
		});
		server.on("error", () => resolve(findPort(start + 1, reserved)));
	});
}

/**
 * Marker files that prove an install happened *for this tree*. npm writes
 * `node_modules/.package-lock.json`, pnpm `.modules.yaml`, and a `.bin` directory is what every
 * supported manager leaves behind, so the check works for the manager the project actually uses
 * without having to resolve it here.
 */
const INSTALL_MARKERS = [
	join("node_modules", ".package-lock.json"),
	join("node_modules", ".modules.yaml"),
	join("node_modules", ".yarn-state.yml"),
	join("node_modules", ".bin"),
];

async function pathExists(path) {
	try {
		await access(path);
		return true;
	} catch {
		return false;
	}
}

/**
 * Which install units in `rootDir` have no prepared dependencies. An install unit is one
 * package-manager scope (the repository root, plus a nested project that owns its own lockfile),
 * which is the same unit the worktree dependency layer prepares — so the launcher checks exactly
 * what that layer produces, and a preview never "succeeds" by installing against a tree it should
 * only read.
 */
export async function inspectPreparedDependencies(rootDir, units = ["", "web-ui"]) {
	const missing = [];
	const incomplete = [];
	for (const unit of units) {
		const unitDir = unit.length > 0 ? join(rootDir, unit) : rootDir;
		const label = unit.length > 0 ? `${unit}/node_modules` : "node_modules";
		if (!(await pathExists(join(unitDir, "package.json")))) {
			continue;
		}
		const hasNodeModules = await stat(join(unitDir, "node_modules"))
			.then((entry) => entry.isDirectory())
			.catch(() => false);
		if (!hasNodeModules) {
			missing.push(label);
			continue;
		}
		// A `node_modules` directory with no install marker is a partially-restored or
		// hand-created tree, which fails later as a missing binary with no explanation.
		let marked = false;
		for (const marker of INSTALL_MARKERS.map((entry) => join(unitDir, entry))) {
			if (await pathExists(marker)) {
				marked = true;
				break;
			}
		}
		if (!marked) {
			incomplete.push(label);
		}
	}
	return { ready: missing.length === 0 && incomplete.length === 0, missing, incomplete };
}

/** The operator-facing sentence for an unprepared tree. */
export function describePreparedDependencyFailure(inspection, rootDir) {
	const paths = [...inspection.missing, ...inspection.incomplete].map((entry) => `\`${entry}\``);
	const reasons = [];
	if (inspection.missing.length > 0) {
		reasons.push("has no dependencies installed");
	}
	if (inspection.incomplete.length > 0) {
		reasons.push("has a `node_modules` directory with no install marker");
	}
	return (
		`Preview startup needs the task worktree's dependencies prepared, but ${rootDir} ` +
		`${reasons.join(", and ")}: ${paths.join(", ")}. ` +
		"Install them there (`npm run install:all`) or launch with a profile that omits `--deps prepared` " +
		"to let the launcher install them itself."
	);
}

/**
 * The Vite-side view of the same contract. Kept here so `web-ui/vite.config.ts` cannot drift from
 * what the launcher actually exported.
 */
export function resolvePreviewViteOverrides(env = process.env) {
	const runtimePort = parsePortValue(env.KANBAN_RUNTIME_PORT, "KANBAN_RUNTIME_PORT") ?? DEFAULT_RUNTIME_PORT;
	return {
		host: trim(env[WEB_UI_HOST_ENV]) || "127.0.0.1",
		port: parsePortValue(env.KANBAN_WEB_UI_PORT, "KANBAN_WEB_UI_PORT") ?? DEFAULT_WEB_UI_PORT,
		strictPort: true,
		allowedHosts: parseList(env[WEB_UI_ALLOWED_HOSTS_ENV]),
		cacheDir: trim(env[WEB_UI_CACHE_DIR_ENV]) || undefined,
		runtimePort,
	};
}

/** Flags the preview profile passes that mean "this is a managed preview launch". */
export function isPreviewLaunchArgv(argv) {
	return argv.some((arg) => arg === "--preview");
}
