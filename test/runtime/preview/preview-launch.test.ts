import { execFile } from "node:child_process";
import { copyFile, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

import { afterEach, describe, expect, it } from "vitest";

import {
	buildDevServerOrigins,
	buildPreviewChildEnv,
	DEFAULT_PREVIEW_WEB_HOST,
	DEFAULT_RUNTIME_PORT,
	DEFAULT_WEB_UI_PORT,
	describePreparedDependencyFailure,
	findPortConflicts,
	inspectPreparedDependencies,
	isPreviewScrubbedName,
	parsePreviewDevArgs,
	resolvePreviewViteOverrides,
} from "../../../scripts/preview-launch.mjs";

const execFileAsync = promisify(execFile);

const repoRoot = fileURLToPath(new URL("../../..", import.meta.url));
const scriptDir = join(repoRoot, "scripts");

const tempDirs: string[] = [];

afterEach(async () => {
	while (tempDirs.length > 0) {
		const dir = tempDirs.pop();
		if (dir) {
			await rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
		}
	}
});

/**
 * `dev-full.mjs` resolves everything relative to its own file, so a failure-lane test needs a copy
 * of the two scripts in a throwaway root rather than a temporary `cwd`. Copying (rather than
 * mocking) is the point: these are the lanes a preview hits when its environment is wrong, and they
 * must fail from the real script, before it needs `node_modules` at all.
 */
async function createFakeRepoRoot(options: { prepared?: boolean } = {}): Promise<string> {
	const dir = await mkdtemp(join(tmpdir(), "kanban-dev-full-"));
	tempDirs.push(dir);
	await mkdir(join(dir, "scripts"), { recursive: true });
	await copyFile(join(scriptDir, "dev-full.mjs"), join(dir, "scripts", "dev-full.mjs"));
	await copyFile(join(scriptDir, "preview-launch.mjs"), join(dir, "scripts", "preview-launch.mjs"));
	await writeFile(join(dir, "package.json"), `${JSON.stringify({ name: "fake-repo", type: "module" }, null, 2)}\n`);
	await mkdir(join(dir, "web-ui"), { recursive: true });
	await writeFile(join(dir, "web-ui", "package.json"), `${JSON.stringify({ name: "fake-web" }, null, 2)}\n`);
	if (options.prepared) {
		for (const unit of ["", "web-ui"]) {
			const base = unit.length > 0 ? join(dir, unit) : dir;
			await mkdir(join(base, "node_modules"), { recursive: true });
			await writeFile(join(base, "node_modules", ".package-lock.json"), "{}\n");
		}
	}
	return dir;
}

async function runDevFull(dir: string, args: string[]): Promise<{ code: number; output: string }> {
	try {
		const { stdout, stderr } = await execFileAsync(
			process.execPath,
			[join(dir, "scripts", "dev-full.mjs"), ...args],
			{
				cwd: dir,
				encoding: "utf8",
			},
		);
		return { code: 0, output: `${stdout}\n${stderr}` };
	} catch (error) {
		const failure = error as { code?: number; stdout?: string; stderr?: string };
		return { code: failure.code ?? 1, output: `${failure.stdout ?? ""}\n${failure.stderr ?? ""}` };
	}
}

/** Bind an ephemeral port and hand back its number, still bound. */
async function bindPort(): Promise<{ port: number; release: () => Promise<void> }> {
	const server = createServer();
	await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
	const address = server.address();
	if (address === null || typeof address === "string") {
		throw new Error("expected a port address");
	}
	return {
		port: address.port,
		release: () =>
			new Promise<void>((resolve) => {
				server.close(() => resolve());
			}),
	};
}

describe("parsePreviewDevArgs", () => {
	it("keeps the historical launch when no preview flag is present", () => {
		const parsed = parsePreviewDevArgs(["--agent", "codex"]);
		expect(parsed).toMatchObject({
			runtimePort: null,
			webUiPort: null,
			strictPorts: false,
			headless: false,
			depsMode: null,
			preview: false,
			demoDir: null,
		});
		// Unknown arguments are still forwarded to the runtime, in order.
		expect(parsed.runtimeArgs).toEqual(["--agent", "codex"]);
	});

	it("reads the preview inputs the Kanban profile relies on", () => {
		const parsed = parsePreviewDevArgs([
			"--runtime-port",
			"3484",
			"--web-ui-port",
			"5173",
			"--web-host",
			DEFAULT_PREVIEW_WEB_HOST,
			"--strict-ports",
			"--headless",
			"--deps",
			"prepared",
			"--seed-demo",
			"--preview",
		]);
		expect(parsed.runtimePort).toBe(DEFAULT_RUNTIME_PORT);
		expect(parsed.webUiPort).toBe(5173);
		expect(parsed.webHost).toBe(DEFAULT_PREVIEW_WEB_HOST);
		expect(parsed.headless).toBe(true);
		expect(parsed.depsMode).toBe("prepared");
		expect(parsed.preview).toBe(true);
		// `--seed-demo` takes an optional directory; without one the launcher resolves it from the
		// state root the child environment already carries.
		expect(parsed.demoDir).toBe("auto");
		expect(parsed.runtimeArgs).toEqual([]);
	});

	it("collects repeated --allow-host values without splitting them", () => {
		const parsed = parsePreviewDevArgs(["--allow-host", "a.example", "--allow-host", "b.example"]);
		expect(parsed.allowedHosts).toEqual(["a.example", "b.example"]);
	});

	it("refuses a missing flag value and an unknown dependency mode", () => {
		expect(() => parsePreviewDevArgs(["--runtime-port"])).toThrow("Missing value for --runtime-port.");
		expect(() => parsePreviewDevArgs(["--runtime-port", "abc"])).toThrow("must be an integer");
		expect(() => parsePreviewDevArgs(["--deps", "yolo"])).toThrow("--deps must be one of");
	});
});

describe("buildPreviewChildEnv", () => {
	it("publishes both ports and the derived dev-server origins for the port actually served", () => {
		const env = buildPreviewChildEnv({ baseEnv: { FOO: "bar" }, runtimePort: 3999, webUiPort: 4321 });
		expect(env.FOO).toBe("bar");
		expect(env.NODE_ENV).toBe("development");
		expect(env.KANBAN_RUNTIME_PORT).toBe("3999");
		expect(env.KANBAN_WEB_UI_PORT).toBe("4321");
		// The historical hard-coding of 4173 is what made the inner runtime reject its own front end.
		expect(env.KANBAN_DEV_SERVER_ORIGINS).toBe("http://localhost:4321,http://127.0.0.1:4321");
		expect(env.KANBAN_WEB_UI_HOST).toBeUndefined();
	});

	it("only emits the preview-only inputs when they were asked for", () => {
		const env = buildPreviewChildEnv({
			baseEnv: {},
			runtimePort: 3484,
			webUiPort: 5173,
			webHost: DEFAULT_PREVIEW_WEB_HOST,
			allowedHosts: ["tok.preview.example.ts.net"],
			viteCacheDir: "/tmp/kanban-preview/vite",
			stateRoot: "/home/preview/state",
			worktreesRoot: "/home/preview/worktrees",
		});
		expect(env.KANBAN_WEB_UI_HOST).toBe("0.0.0.0");
		expect(env.KANBAN_WEB_UI_ALLOWED_HOSTS).toBe("tok.preview.example.ts.net");
		expect(env.KANBAN_WEB_UI_CACHE_DIR).toBe("/tmp/kanban-preview/vite");
		expect(env.KANBAN_HOME_DIR).toBe("/home/preview/state");
		expect(env.KANBAN_WORKTREES_HOME_DIR).toBe("/home/preview/worktrees");
	});

	it("turns nested preview launches off and strips credential-shaped variables", () => {
		const env = buildPreviewChildEnv({
			baseEnv: {
				HOME: "/home/dev",
				GITHUB_TOKEN: "secret",
				GH_TOKEN: "secret",
				ANTHROPIC_API_KEY: "secret",
				AWS_SECRET_ACCESS_KEY: "secret",
				SENTRY_AUTH_TOKEN: "secret",
				NPM_TOKEN: "secret",
				KANBAN_PREVIEW_ENABLED: "1",
				KANBAN_PREVIEW_GATEWAY_SUFFIX: "preview.example.ts.net",
				KANBAN_PREVIEW_STATE_DIR: "/tmp/state",
				PATH: "/usr/bin",
			},
			runtimePort: 3484,
			webUiPort: 5173,
			preview: true,
		});
		// An inner Kanban must not be able to reach the engine, the gateway, or the outer instance's
		// preview state — whatever the pilot host's shell exported.
		expect(env.KANBAN_PREVIEW_ENABLED).toBe("0");
		expect(env.KANBAN_PREVIEW_RUNNER).toBe("none");
		expect(env.KANBAN_PREVIEW_GATEWAY_ENABLED).toBe("0");
		expect(env.KANBAN_PREVIEW_GATEWAY_SUFFIX).toBeUndefined();
		expect(env.KANBAN_PREVIEW_STATE_DIR).toBeUndefined();
		expect(env.KANBAN_PREVIEW_LAUNCH).toBe("1");
		for (const name of [
			"GITHUB_TOKEN",
			"GH_TOKEN",
			"ANTHROPIC_API_KEY",
			"AWS_SECRET_ACCESS_KEY",
			"SENTRY_AUTH_TOKEN",
			"NPM_TOKEN",
		]) {
			expect(env[name]).toBeUndefined();
		}
		// Ordinary values survive: this is a dev server, not a hardened sandbox.
		expect(env.PATH).toBe("/usr/bin");
		expect(env.HOME).toBe("/home/dev");
	});

	it("leaves a plain dev launch untouched", () => {
		const env = buildPreviewChildEnv({
			baseEnv: { GITHUB_TOKEN: "secret", KANBAN_PREVIEW_ENABLED: "1" },
			runtimePort: 3484,
			webUiPort: 4173,
		});
		expect(env.GITHUB_TOKEN).toBe("secret");
		expect(env.KANBAN_PREVIEW_ENABLED).toBe("1");
		expect(env.KANBAN_PREVIEW_LAUNCH).toBeUndefined();
	});

	it("never publishes a wildcard origin, even for a bind-all front end", () => {
		const origins = buildDevServerOrigins({ webUiPort: 5173, webHost: "0.0.0.0" });
		expect(origins).toEqual(["http://localhost:5173", "http://127.0.0.1:5173"]);
		expect(buildDevServerOrigins({ webUiPort: 5173, webHost: "10.0.0.5" })).toContain("http://10.0.0.5:5173");
	});

	it("names the credential shapes it strips", () => {
		expect(isPreviewScrubbedName("MY_DEPLOY_TOKEN")).toBe(true);
		expect(isPreviewScrubbedName("SOME_PROVIDER_API_KEY")).toBe(true);
		expect(isPreviewScrubbedName("VITE_APP_NAME")).toBe(false);
		expect(isPreviewScrubbedName("PATH")).toBe(false);
	});
});

describe("resolvePreviewViteOverrides", () => {
	it("keeps the shipped dev-server defaults when nothing is exported", () => {
		const overrides = resolvePreviewViteOverrides({});
		expect(overrides).toEqual({
			host: "127.0.0.1",
			port: DEFAULT_WEB_UI_PORT,
			strictPort: true,
			allowedHosts: [],
			cacheDir: undefined,
			runtimePort: DEFAULT_RUNTIME_PORT,
		});
	});

	it("applies the preview inputs, including exact Host names and an out-of-tree dep cache", () => {
		const overrides = resolvePreviewViteOverrides({
			KANBAN_WEB_UI_HOST: "0.0.0.0",
			KANBAN_WEB_UI_PORT: "5173",
			KANBAN_RUNTIME_PORT: "3484",
			KANBAN_WEB_UI_ALLOWED_HOSTS: "tok.preview.example.ts.net, other.example",
			KANBAN_WEB_UI_CACHE_DIR: "/tmp/kanban-preview/vite",
		});
		expect(overrides.host).toBe("0.0.0.0");
		expect(overrides.port).toBe(5173);
		expect(overrides.allowedHosts).toEqual(["tok.preview.example.ts.net", "other.example"]);
		expect(overrides.cacheDir).toBe("/tmp/kanban-preview/vite");
	});

	it("refuses a port that is not a port instead of silently serving a default", () => {
		expect(() => resolvePreviewViteOverrides({ KANBAN_WEB_UI_PORT: "0" })).toThrow("KANBAN_WEB_UI_PORT");
		expect(() => resolvePreviewViteOverrides({ KANBAN_RUNTIME_PORT: "nope" })).toThrow("KANBAN_RUNTIME_PORT");
	});
});

describe("inspectPreparedDependencies", () => {
	it("reports both install units of this repository when nothing is installed", async () => {
		const dir = await createFakeRepoRoot();
		const inspection = await inspectPreparedDependencies(dir);
		expect(inspection.ready).toBe(false);
		expect(inspection.missing).toEqual(["node_modules", "web-ui/node_modules"]);
		expect(inspection.incomplete).toEqual([]);
	});

	it("accepts a tree whose install marker proves the install", async () => {
		const dir = await createFakeRepoRoot({ prepared: true });
		expect(await inspectPreparedDependencies(dir)).toMatchObject({ ready: true, missing: [], incomplete: [] });
	});

	it("treats an unmarked node_modules as not prepared", async () => {
		const dir = await createFakeRepoRoot();
		await mkdir(join(dir, "node_modules"), { recursive: true });
		await mkdir(join(dir, "web-ui", "node_modules"), { recursive: true });
		const inspection = await inspectPreparedDependencies(dir);
		expect(inspection.ready).toBe(false);
		expect(inspection.incomplete).toEqual(["node_modules", "web-ui/node_modules"]);
		expect(describePreparedDependencyFailure(inspection, dir)).toContain("no install marker");
	});

	it("ignores a nested directory that has no package.json of its own", async () => {
		const dir = await createFakeRepoRoot();
		await mkdir(join(dir, "docs"), { recursive: true });
		const inspection = await inspectPreparedDependencies(dir, ["", "web-ui", "docs"]);
		expect(inspection.missing).toEqual(["node_modules", "web-ui/node_modules"]);
	});
});

describe("findPortConflicts", () => {
	it("names the port another process already holds", async () => {
		const taken = await bindPort();
		try {
			const conflicts = await findPortConflicts([taken.port], "127.0.0.1");
			expect(conflicts).toHaveLength(1);
			expect(conflicts[0]?.port).toBe(taken.port);
		} finally {
			await taken.release();
		}
	});

	it("reports nothing for a free port", async () => {
		const probe = await bindPort();
		const port = probe.port;
		await probe.release();
		expect(await findPortConflicts([port], "127.0.0.1")).toEqual([]);
	});
});

describe("dev-full failure lanes", () => {
	it("refuses to launch a preview whose dependencies were never prepared", async () => {
		const dir = await createFakeRepoRoot();
		const result = await runDevFull(dir, ["--deps", "prepared", "--preview"]);
		expect(result.code).not.toBe(0);
		// The message has to name the tree and the fix: inside a container the operator cannot run
		// anything except the profile's own command, so "install the dependencies" is not actionable.
		expect(result.output).toContain("dependencies prepared");
		expect(result.output).toContain("`node_modules`");
		expect(result.output).toContain("`web-ui/node_modules`");
	}, 30_000);

	it("fails on a Vite port another preview holds instead of drifting", async () => {
		const dir = await createFakeRepoRoot({ prepared: true });
		const taken = await bindPort();
		const free = await bindPort();
		const freePort = free.port;
		await free.release();
		try {
			const result = await runDevFull(dir, [
				"--deps",
				"prepared",
				"--preview",
				"--runtime-port",
				String(freePort),
				"--web-ui-port",
				String(taken.port),
			]);
			expect(result.code).not.toBe(0);
			expect(result.output).toContain(`Web UI port ${taken.port} is already in use`);
		} finally {
			await taken.release();
		}
	}, 30_000);

	it("refuses one port asked for by both processes", async () => {
		const dir = await createFakeRepoRoot({ prepared: true });
		const probe = await bindPort();
		const port = probe.port;
		await probe.release();
		const result = await runDevFull(dir, [
			"--deps",
			"skip",
			"--runtime-port",
			String(port),
			"--web-ui-port",
			String(port),
		]);
		expect(result.code).not.toBe(0);
		expect(result.output).toContain("must differ");
	}, 30_000);

	it("opens a browser only when the launch did not ask to be headless", async () => {
		// Headless is a behavior, not a string: the source decides it in exactly one place, and that
		// one place is what keeps an auto-open from becoming a startup failure inside a container
		// that has no browser. Asserting the guard exists (and sits above the open) is cheap;
		// asserting it from a real run would need a browser to be observably missing.
		const source = await readFile(join(scriptDir, "dev-full.mjs"), "utf8");
		const guard = source.indexOf("if (!previewArgs.headless) {");
		const openCall = source.indexOf("open(`http://127.0.0.1:");
		expect(guard).toBeGreaterThan(-1);
		expect(openCall).toBeGreaterThan(guard);
	});
});
