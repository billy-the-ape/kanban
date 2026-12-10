import { spawnSync } from "node:child_process";
import { constants, existsSync } from "node:fs";
import { chmod, mkdtemp, open, readFile, rm, stat, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { RuntimePreviewEffectiveProfile } from "../../../src/core/api-contract";
import {
	buildContainerCreateCommand,
	buildContainerFollowLogsCommand,
	buildContainerListByTokenCommand,
	buildContainerProbeCommand,
	buildContainerRemoveCommand,
	buildEngineVersionCommand,
	buildNetworkCreateCommand,
	buildNetworkListCommand,
	buildPreviewLabels,
	buildPreviewProbeUrl,
	buildServiceCreateCommand,
	buildVolumeInspectCommand,
	PREVIEW_PROBE_SCRIPT,
	parseIdNameStateLines,
} from "../../../src/preview/preview-container-argv";
import {
	createPreviewContainerRunner,
	type PreviewAttachedInput,
	type PreviewContainerRunnerOptions,
	type PreviewEnvFileWriter,
	writePreviewEnvFile,
} from "../../../src/preview/preview-container-runner";
import type { PreviewOwnershipRecord } from "../../../src/preview/preview-ownership";
import {
	PREVIEW_LABEL_TOKEN,
	type PreviewCommandInput,
	type PreviewCommandResult,
	type PreviewServiceRequest,
	type PreviewStartedHandle,
} from "../../../src/preview/preview-runner";

const WORKSPACE_ID = "a1b2c3d4e5f6";
const TASK_ID = "aaaaa11111";
const GENERATION_ID = "b3c4d5e6f7a8b9c0d1e2f3a4b5c6d7e8";
const OWNERSHIP_TOKEN = "0123456789abcdef0123456789abcdef01234567";
const WORKTREE_PATH = "/home/user/.cline/worktrees/aaaaa11111/alpha";
const CONTAINER_ROOT = "/srv/preview";

const profile: RuntimePreviewEffectiveProfile = {
	enabled: true,
	directory: "web-ui",
	command: "npm",
	args: ["run", "dev", "--port", "5174"],
	applicationPort: 5174,
	entryPath: "/",
	readinessPath: "/health/live",
	readinessTimeoutMs: 30_000,
	image: "node:22-slim",
	env: [],
	writablePaths: ["tmp"],
	limits: { cpus: 1.5, memoryMb: 1024, pids: 128 },
	dependencies: { roots: [], toolchains: [], prepare: "auto" },
	services: [],
	setup: { migrate: null, seed: null },
	shareSafeForWan: false,
};

const createInput = {
	containerName: "kanban-preview-a1b2c3d4e5f6-aaaaa11111-b3c4d5e6f7a8",
	networkName: "kanban-preview-a1b2c3d4e5f6-aaaaa11111-b3c4d5e6f7a8b9c0d1e2",
	image: "node:22-slim",
	labels: { workspaceId: WORKSPACE_ID, taskId: TASK_ID, generationId: GENERATION_ID, ownershipToken: OWNERSHIP_TOKEN },
	mounts: [
		{ source: WORKTREE_PATH, target: CONTAINER_ROOT, access: "read" as const },
		{ source: `${WORKTREE_PATH}/tmp`, target: `${CONTAINER_ROOT}/tmp`, access: "write" as const },
	],
	envFile: "/tmp/preview-env/secret.env",
	workdir: `${CONTAINER_ROOT}/web-ui`,
	containerHome: "/home/preview",
	internalPort: 5174,
	limits: { cpus: 1.5, memoryMb: 1024, pids: 128 },
	stopGraceSeconds: 10,
	user: "1000:1000",
	useUserNamespace: true,
	command: "npm",
	args: ["run", "dev", "--port", "5174"],
};

function flags(args: readonly string[]): string {
	return args.join(" ");
}

describe("preview container argv", () => {
	it("creates a container that cannot reach the host, the network, or extra capabilities", () => {
		const { args } = buildContainerCreateCommand("podman", createInput);
		const joined = flags(args);
		expect(args.slice(0, 2)).toEqual(["create", "--name"]);
		// Read-only root filesystem, no ambient capabilities, no privilege escalation.
		expect(args).toContain("--read-only");
		expect(joined).toContain("--security-opt no-new-privileges");
		expect(joined).toContain("--cap-drop ALL");
		expect(joined).toContain("--tmpfs /tmp:rw,size=256m,nosuid,nodev");
		// Process and resource limits, with swap pinned to the memory cap.
		expect(joined).toContain("--pids-limit 128");
		expect(joined).toContain("--memory 1024m");
		expect(joined).toContain("--memory-swap 1024m");
		expect(joined).toContain("--cpus 1.5");
		// Bounded engine-side logs.
		expect(joined).toContain("--log-opt max-size=2m");
		expect(joined).toContain("--log-opt max-file=2");
		// Nothing is published to the host and no host namespace is shared.
		expect(args).not.toContain("-p");
		expect(args).not.toContain("--publish");
		expect(args).not.toContain("--publish-all");
		expect(joined).not.toContain("--network host");
		expect(joined).not.toContain("--privileged");
		expect(joined).not.toContain("--pid=host");
		expect(joined).not.toContain("--ipc host");
		expect(joined).not.toContain("--network-alias");
		// Private network, not the default bridge.
		expect(joined).toContain(`--network ${createInput.networkName}`);
		expect(joined).not.toContain("--network default");
		// Rootless podman keeps the caller's uid inside so the bind stays readable.
		// `--userns=keep-id` must sit before `--user`, or podman reads the uid as
		// the flag's value and the image as the user.
		expect(joined).toContain(`--userns=keep-id --user ${createInput.user}`);
	});

	it("gives the home tmpfs to the uid the dev server actually runs as", () => {
		// The runner passes `--user` as the caller's `uid:gid`; a tmpfs owned by a
		// hard-coded 1000 is mode 700 and unwritable for anyone else, so npm/yarn
		// caches fail against a read-only root on the GitHub runner (uid 1001) and on
		// most developer machines.
		const other = buildContainerCreateCommand("podman", { ...createInput, user: "1001:1002" });
		expect(flags(other.args)).toContain("--tmpfs /home/preview:rw,size=64m,uid=1001,gid=1002,mode=700");
		// A non-numeric user gets no owner options at all rather than a wrong pair.
		const named = buildContainerCreateCommand("podman", { ...createInput, user: "previewuser" });
		expect(flags(named.args)).toContain("--tmpfs /home/preview:rw,size=64m,mode=700");
	});

	it("probes each engine with the version template that engine actually answers", () => {
		// `{{.Version}}` is podman's field. docker's `system.versionInfo` has no such
		// field, so the same template yields an empty line (or
		// `can't evaluate field Version`), and the probe would report every docker host
		// as having no usable engine.
		expect(buildEngineVersionCommand("podman").args).toEqual(["version", "--format", "{{.Version}}"]);
		expect(buildEngineVersionCommand("docker").args).toEqual(["version", "--format", "{{.Client.Version}}"]);
	});

	it("lists networks with flags both engines accept", () => {
		// `network ls --all` is not a flag either engine has (`unknown flag: --all`,
		// exit 125). It used to make every release return `released: false`, which
		// kept the ownership record and the private network forever and stopped the
		// worktree from ever being freed.
		for (const engine of ["podman", "docker"] as const) {
			const { args } = buildNetworkListCommand(engine, OWNERSHIP_TOKEN);
			expect(args.slice(0, 2)).toEqual(["network", "ls"]);
			expect(args).not.toContain("--all");
			expect(args).toContain("--no-trunc");
			expect(flags(args)).toContain(`--filter label=${PREVIEW_LABEL_TOKEN}=${OWNERSHIP_TOKEN}`);
			expect(args.at(-1)).toBe("{{.Name}}");
		}
	});

	it("follows logs without a tail count, which podman rejects", () => {
		// docker spells "everything" as `all`; podman parses --tail as an integer and
		// rejects it, so following produced no log lines at all (and the engine's own
		// error text could arrive as log content). Both engines default to everything.
		const { args } = buildContainerFollowLogsCommand("podman", "containerid123");
		expect(args).toEqual(["logs", "--follow", "containerid123"]);
		expect(args).not.toContain("--tail");
	});

	it("keeps the image and command positional so a config file cannot inject engine flags", () => {
		// The image is read from `<repo>/.cline/kanban/config.json`. Before `--`, an
		// image of `--network` (with a command of `host`) overrode the private network
		// set earlier in the same argv, defeating `--internal`, `--cap-drop ALL` and
		// `no-new-privileges` in one field.
		const { args } = buildContainerCreateCommand("podman", createInput);
		const separator = args.indexOf("--");
		expect(separator).toBeGreaterThan(-1);
		expect(args[separator + 1]).toBe(createInput.image);
		expect(args[separator + 2]).toBe(createInput.command);
		expect(args.slice(separator + 3)).toEqual(createInput.args);
		// Everything the isolation depends on is still a flag *before* the separator.
		expect(args.slice(0, separator)).toContain("--read-only");
		expect(args.slice(0, separator)).toContain("--cap-drop");
		// The last gate before argv refuses anything the engine would read as a flag.
		expect(() => buildContainerCreateCommand("podman", { ...createInput, image: "--privileged" })).toThrow(
			/cannot be passed to the engine/,
		);
		expect(() => buildContainerCreateCommand("podman", { ...createInput, image: "--network" })).toThrow(
			/cannot be passed to the engine/,
		);
	});

	it("mounts only the planned paths, with the worktree itself read-only", () => {
		const { args } = buildContainerCreateCommand("podman", createInput);
		const mounts = args.filter((arg) => arg.startsWith("--mount=type=bind"));
		expect(mounts).toEqual([
			`--mount=type=bind,src=${WORKTREE_PATH},dst=${CONTAINER_ROOT},ro,bind-propagation=rprivate`,
			// A writable bind emits no access token: `--mount` has no bare `rw`, and docker
			// rejected the whole create because of it.
			`--mount=type=bind,src=${WORKTREE_PATH}/tmp,dst=${CONTAINER_ROOT}/tmp,bind-propagation=rprivate`,
		]);
		expect(flags(args)).not.toContain(",rw,");
		const joined = flags(args);
		// The host home, the engine socket, ambient credentials, and any sibling
		// checkout are never reachable from inside the preview.
		expect(joined).not.toContain("/home/user:");
		expect(joined).not.toContain("docker.sock");
		expect(joined).not.toContain(".aws");
		expect(joined).not.toContain(".ssh");
		expect(joined).not.toContain(".docker");
		expect(joined).not.toContain(".cline/worktrees/other");
		// Declared writable paths are the only writes, and only inside the mount: exactly
		// one mount has no `ro`, the worktree and every other bind stays read-only.
		const writable = mounts.filter((mount) => !mount.includes(",ro,"));
		expect(writable).toHaveLength(1);
		expect(writable[0]).toContain(`dst=${CONTAINER_ROOT}/tmp`);
	});

	it("refuses a mount path that would be read as more than one engine field", () => {
		// `--mount` is parsed by the engine as a comma-separated `key=value` list, so a
		// comma in a path is option injection with the same power as a leading `-` in the
		// image: a writable path `a,src=/home/victim` produced
		// `--mount=type=bind,src=<wt>/a,src=/home/victim,dst=…`, where the later `src=`
		// wins. Quoting cannot fix it, because the engine (not a shell) splits the value.
		const escapeAttempt = {
			source: `${WORKTREE_PATH}/a,src=/home/victim`,
			target: `${CONTAINER_ROOT}/a`,
			access: "write" as const,
		};
		expect(() => buildContainerCreateCommand("podman", { ...createInput, mounts: [escapeAttempt] })).toThrow(
			/cannot be passed to the engine unambiguously/,
		);
		expect(() =>
			buildContainerCreateCommand("podman", {
				...createInput,
				mounts: [{ source: WORKTREE_PATH, target: `${CONTAINER_ROOT}/a\nb`, access: "read" }],
			}),
		).toThrow(/cannot be passed to the engine unambiguously/);
		// Ordinary paths are unaffected.
		expect(() => buildContainerCreateCommand("podman", createInput)).not.toThrow();
	});

	it("labels every object with the ownership proof and the task identity", () => {
		const labels = buildPreviewLabels(createInput.labels);
		expect(labels).toEqual([
			`io.kanban.preview.managed-by=kanban`,
			`io.kanban.preview.workspace-id=${WORKSPACE_ID}`,
			`io.kanban.preview.task-id=${TASK_ID}`,
			`io.kanban.preview.generation-id=${GENERATION_ID}`,
			`${PREVIEW_LABEL_TOKEN}=${OWNERSHIP_TOKEN}`,
		]);
		const joined = flags(buildContainerCreateCommand("podman", createInput).args);
		for (const label of labels) {
			expect(joined).toContain(`--label ${label}`);
		}
	});

	it("creates a private network that cannot reach the outside world", () => {
		const { args } = buildNetworkCreateCommand("podman", createInput.networkName, createInput.labels);
		expect(args.slice(0, 2)).toEqual(["network", "create"]);
		expect(args).toContain("--internal");
		expect(args).toContain("--ipv6=false");
		expect(args).not.toContain("-p");
		expect(args).not.toContain("--publish");
		expect(args.at(-1)).toBe(createInput.networkName);
	});

	it("gives the service container the network alias the app resolves it by", () => {
		// Docker and podman resolve user-defined-network names by container name or network alias —
		// never by the container's `--hostname`, which every service in a generation shares. Without
		// the alias the generated `<PREFIX>_HOST` (the service's profile id) names nothing.
		const { args } = buildServiceCreateCommand("podman", {
			containerName: "kanban-preview-svc-a1b2c3d4e5f6-aaaaa11111-db",
			networkName: createInput.networkName,
			networkAlias: "db",
			image: "postgres:16",
			labels: createInput.labels,
			volumeName: null,
			volumeMountPath: null,
			envFile: "/tmp/preview-env/db.env",
			containerHome: "/home/preview",
			limits: { cpus: 1, memoryMb: 512, pids: 64 },
			stopGraceSeconds: 10,
			command: "",
			args: [],
		});
		const aliasIndex = args.indexOf("--network-alias");
		expect(aliasIndex).toBeGreaterThan(-1);
		expect(args[aliasIndex + 1]).toBe("db");
	});

	it("gives the service container the entrypoint capabilities a database image initializes with", () => {
		// The official postgres, mysql/mariadb, redis and mongo entrypoints start as root, chown
		// their data directory, and then drop privileges with gosu/setpriv. With `--cap-drop ALL`
		// and nothing added back the container exits at start (`chown: ... Operation not permitted`),
		// and the readiness probe only notices after the full readiness timeout. The minimal set is
		// what those entrypoints need — nothing host-facing is added back.
		const { args } = buildServiceCreateCommand("podman", {
			containerName: "kanban-preview-svc-a1b2c3d4e5f6-aaaaa11111-db",
			networkName: createInput.networkName,
			networkAlias: "db",
			image: "postgres:16",
			labels: createInput.labels,
			volumeName: null,
			volumeMountPath: null,
			envFile: "/tmp/preview-env/db.env",
			containerHome: "/home/preview",
			limits: { cpus: 1, memoryMb: 512, pids: 64 },
			stopGraceSeconds: 10,
			command: "",
			args: [],
		});
		const added: string[] = [];
		for (let index = 0; index < args.length - 1; index += 1) {
			if (args[index] === "--cap-add") {
				added.push(args[index + 1]);
			}
		}
		expect(added).toEqual(["CHOWN", "DAC_OVERRIDE", "FOWNER", "SETGID", "SETUID"]);
		const dropIndex = args.indexOf("--cap-drop");
		expect(args[dropIndex + 1]).toBe("ALL");
		// Still no privilege escalation and no published port: the caps only cover the entrypoint's
		// own chown-and-hand-over.
		expect(args).toContain("no-new-privileges");
		expect(args).not.toContain("--publish");
		expect(args).not.toContain("--privileged");
	});

	it("passes a service's declared args even when the command is the image's own", () => {
		// An empty command means "the image's own entrypoint", not "no arguments": everything after
		// the image is positional (the `--` terminates flag parsing), and the engines hand it to the
		// entrypoint. Dropping declared args silently would run the image's defaults instead.
		const { args } = buildServiceCreateCommand("podman", {
			containerName: "kanban-preview-svc-a1b2c3d4e5f6-aaaaa11111-db",
			networkName: createInput.networkName,
			networkAlias: "db",
			image: "postgres:16",
			labels: createInput.labels,
			volumeName: null,
			volumeMountPath: null,
			envFile: "/tmp/preview-env/db.env",
			containerHome: "/home/preview",
			limits: { cpus: 1, memoryMb: 512, pids: 64 },
			stopGraceSeconds: 10,
			command: "",
			args: ["-c", "listen_addresses=*"],
		});
		const separator = args.indexOf("--");
		expect(separator).toBeGreaterThan(-1);
		expect(args[separator + 1]).toBe("postgres:16");
		expect(args[separator + 2]).toBe("-c");
		expect(args[separator + 3]).toBe("listen_addresses=*");
	});

	it("removes a container together with its anonymous volumes", () => {
		// Without `--volumes`, an image's VOLUME directives leave anonymous volumes that outlive
		// the container and accumulate across launches of the same image. Named volumes are
		// unaffected by the flag and stay the ownership lane's to release from the record.
		expect(buildContainerRemoveCommand("docker", "abc123").args).toEqual(["rm", "--force", "--volumes", "abc123"]);
		expect(buildContainerRemoveCommand("podman", "abc123").args).toEqual(["rm", "--force", "--volumes", "abc123"]);
	});

	it("proves a volume exists without a flag the engines do not have", () => {
		// `--type` belongs to the top-level `inspect`, not `volume inspect`: both engines answer it
		// with `unknown flag`, which would make the retained-volume create-then-explain impossible
		// and fail the second launch of every task with retained data.
		const { args } = buildVolumeInspectCommand("docker", "kanban-preview-retained-volume");
		expect(args.slice(0, 2)).toEqual(["volume", "inspect"]);
		expect(args).not.toContain("--type");
		expect(args).toContain("-f");
		expect(args.at(-1)).toBe("kanban-preview-retained-volume");
	});

	it("probes readiness from inside the private network, never from the host", () => {
		const url = buildPreviewProbeUrl(5174, "/health/live");
		expect(url).toBe("http://127.0.0.1:5174/health/live");
		const { args } = buildContainerProbeCommand("podman", "containerid123", url);
		expect(args.slice(0, 2)).toEqual(["exec", "containerid123"]);
		expect(args).toContain("sh");
		expect(args).toContain("-c");
		expect(args.at(-1)).toBe(url);
		// The readiness path is configuration that reaches a shell: it is passed as
		// an argument the script reads with `$1`, never interpolated into the script.
		expect(PREVIEW_PROBE_SCRIPT).toContain('"$1"');
		expect(PREVIEW_PROBE_SCRIPT).toContain("curl");
		expect(PREVIEW_PROBE_SCRIPT).toContain("wget");
		// The wget branch may not treat a non-zero exit as "not listening" - busybox wget exits
		// non-zero for any HTTP error status - so it must parse a status, and only with flags
		// busybox wget also accepts. See the executable test at the bottom of this file.
		expect(PREVIEW_PROBE_SCRIPT).toContain("command -v wget");
		expect(PREVIEW_PROBE_SCRIPT).toContain("-S -q -t 1 -T");
		expect(PREVIEW_PROBE_SCRIPT).not.toMatch(/if wget [^\n]*then echo/);
		expect(PREVIEW_PROBE_SCRIPT).not.toContain("health/live");
	});

	it("reads engine listings without a shell and scopes them by ownership token", () => {
		const { args } = buildContainerListByTokenCommand("podman", OWNERSHIP_TOKEN);
		expect(args.slice(0, 2)).toEqual(["ps", "--all"]);
		expect(flags(args)).toContain(`--filter label=${PREVIEW_LABEL_TOKEN}=${OWNERSHIP_TOKEN}`);
		// Parsed by the runner, not by a shell.
		expect(args).not.toContain("sh");
		expect(args).not.toContain("-c");
		expect(args).not.toContain("&&");
		const parsed = parseIdNameStateLines(`c1|kanban-preview-a-b-c|running\nc2|kanban-preview-d-e-f|exited\n`);
		expect(parsed).toEqual([
			{ id: "c1", name: "kanban-preview-a-b-c", state: "running" },
			{ id: "c2", name: "kanban-preview-d-e-f", state: "exited" },
		]);
	});
});

describe("preview launch environment", () => {
	it("writes resolved secrets to a private file and disposes it", async () => {
		const dir = await mkdtemp(join(tmpdir(), "kanban-preview-env-"));
		process.env.KANBAN_PREVIEW_STATE_DIR = dir;
		try {
			const handle = await writePreviewEnvFile(
				{ DEV_TOKEN: "declared-secret", MULTILINE: "one\ntwo" },
				GENERATION_ID,
			);
			expect(existsSync(handle.path)).toBe(true);
			// Owner-only: a resolved secret must not be world-readable on disk.
			expect(((await stat(handle.path)).mode & 0o777).toString(8)).toBe("600");
			const content = await readFile(handle.path, "utf8");
			expect(content).toContain("DEV_TOKEN=declared-secret");
			// A newline in a value cannot inject an extra variable.
			expect(content.split("\n").filter((line) => line.includes("="))).toHaveLength(2);
			await handle.dispose();
			expect(existsSync(handle.path)).toBe(false);
		} finally {
			delete process.env.KANBAN_PREVIEW_STATE_DIR;
			await rm(dir, { recursive: true, force: true });
		}
	});
});

interface EngineStub {
	runCommand: NonNullable<PreviewContainerRunnerOptions["runCommand"]>;
	commands: string[];
	/** The full invocation of every call, so per-command budgets are assertable. */
	inputs: PreviewCommandInput[];
	attached: PreviewAttachedInput[];
	failFor?: (args: readonly string[]) => boolean;
}

function ok(stdout = ""): PreviewCommandResult {
	return { exitCode: 0, stdout, stderr: "", error: null, timedOut: false };
}

function fail(stderr: string, exitCode = 1): PreviewCommandResult {
	return { exitCode, stdout: "", stderr, error: null, timedOut: false };
}

function createEngineStub(
	options: {
		responses?: (args: readonly string[]) => PreviewCommandResult | null;
		failFor?: (args: readonly string[]) => boolean;
	} = {},
): EngineStub {
	const commands: string[] = [];
	const inputs: PreviewCommandInput[] = [];
	const attached: PreviewAttachedInput[] = [];
	const runCommand = vi.fn(async (input: PreviewCommandInput) => {
		const key = [input.command, ...input.args].join(" ");
		commands.push(key);
		inputs.push(input);
		if (options.failFor?.(input.args)) {
			return fail(`engine refused: ${input.args.slice(0, 2).join(" ")}`);
		}
		return options.responses?.(input.args) ?? ok();
	});
	return { runCommand: runCommand as unknown as EngineStub["runCommand"], commands, inputs, attached };
}

function releaseHandle(): PreviewStartedHandle {
	return {
		generationId: GENERATION_ID,
		ownershipToken: OWNERSHIP_TOKEN,
		backendId: "containerid123",
		containerName: createInput.containerName,
		networkName: createInput.networkName,
		image: "node:22-slim",
		internalPort: 5174,
		startedAt: 1,
	};
}

function launchRequest() {
	return {
		scope: { workspaceId: WORKSPACE_ID, workspacePath: "/repo/alpha", taskId: TASK_ID },
		generationId: GENERATION_ID,
		ownershipToken: OWNERSHIP_TOKEN,
		containerName: createInput.containerName,
		networkName: createInput.networkName,
		image: createInput.image,
		profile,
		worktreePath: WORKTREE_PATH,
		containerWorktreeRoot: CONTAINER_ROOT,
		mounts: createInput.mounts,
		env: { DEV_TOKEN: "declared-secret", PORT: "5174", HOME: "/home/preview", PATH: "/usr/local/bin:/usr/bin:/bin" },
		limits: createInput.limits,
		internalPort: 5174,
		readinessPath: "/health/live",
		readinessTimeoutMs: 30_000,
	};
}

const NO_EVENTS = {
	onLog: () => undefined,
	onExit: () => undefined,
	signal: new AbortController().signal,
};

/** The provision/step events the service lanes take; a fresh signal per use keeps tests isolated. */
function provisionEvents(): { onLog: () => undefined; signal: AbortSignal } {
	return { onLog: () => undefined, signal: new AbortController().signal };
}

const fakeEnvFile: PreviewEnvFileWriter = async () => ({
	path: "/tmp/kanban-preview-fake.env",
	dispose: async () => undefined,
});

function previewServiceRequest(overrides: Partial<PreviewServiceRequest> = {}): PreviewServiceRequest {
	return {
		id: "db",
		image: "postgres:16",
		command: "postgres",
		args: ["-c", "listen_addresses=*"],
		port: 5432,
		containerName: "kanban-preview-svc-a1b2c3d4e5f6-aaaaa11111-db",
		host: "db",
		volumeName: null,
		volumeMountPath: null,
		retainedVolume: false,
		env: { POSTGRES_PASSWORD: "generated-secret" },
		readinessCommand: "pg_isready",
		readinessArgs: ["-U", "postgres"],
		readinessTimeoutMs: 30_000,
		...overrides,
	};
}

describe("preview container runner process handling", () => {
	it("refuses to launch before an engine has been probed", async () => {
		const stub = createEngineStub();
		const runner = createPreviewContainerRunner({ engine: "auto", runCommand: stub.runCommand });
		await expect(runner.launch(launchRequest(), NO_EVENTS)).rejects.toThrow("probed");
		expect(stub.commands).toHaveLength(0);
	});

	it("reports an unavailable engine instead of launching anyway", async () => {
		const stub = createEngineStub({ responses: () => fail("podman: command not found", 127) });
		const runner = createPreviewContainerRunner({ engine: "podman", runCommand: stub.runCommand });
		const availability = await runner.inspectAvailability();
		expect(availability.ok).toBe(false);
		expect(availability.reason).toContain("command not found");
		expect(stub.commands.some((entry) => entry.includes("version"))).toBe(true);
	});

	it("launches through the engine argv with a private network, then disposes the env file", async () => {
		const written: { path: string; content: string }[] = [];
		const attached: PreviewAttachedInput[] = [];
		const stub = createEngineStub({
			responses: (args) => {
				if (args[0] === "create") {
					return ok("containerid123");
				}
				return null;
			},
		});
		const runner = createPreviewContainerRunner({
			engine: "podman",
			runCommand: stub.runCommand,
			openAttached: (input) => {
				attached.push(input);
			},
			writeEnvFile: async (env) => {
				const dir = await mkdtemp(join(tmpdir(), "kanban-preview-envfile-"));
				const path = join(dir, `${GENERATION_ID}.env`);
				const handle = await open(path, constants.O_CREAT | constants.O_TRUNC | constants.O_WRONLY, 0o600);
				await handle.writeFile(
					Object.entries(env)
						.map(([key, value]) => `${key}=${value}`)
						.join("\n"),
					"utf8",
				);
				await handle.close();
				written.push({ path, content: await readFile(path, "utf8") });
				return {
					path,
					dispose: async () => {
						await rm(path, { force: true });
					},
				};
			},
		});
		const handle = await runner.launch(launchRequest(), NO_EVENTS);
		expect(handle.backendId).toBe("containerid123");
		expect(handle.internalPort).toBe(5174);

		const order = stub.commands.map((entry) => entry.split(" ").slice(0, 2).join(" "));
		const networkStep = order.indexOf("podman network");
		const createStep = order.indexOf("podman create");
		const startStep = order.indexOf("podman start");
		expect(networkStep).toBeGreaterThanOrEqual(0);
		expect(networkStep).toBeLessThan(createStep);
		expect(createStep).toBeLessThan(startStep);
		// The env file exists only between create and its disposal, and its contents
		// never travel through argv or a shell.
		expect(written).toHaveLength(1);
		expect(written[0]?.content).toContain("DEV_TOKEN=declared-secret");
		expect(existsSync(written[0]?.path ?? "")).toBe(false);
		const createCommand = stub.commands.find((entry) => entry.startsWith("podman create"));
		expect(createCommand).toContain("--env-file");
		expect(createCommand ?? "").not.toContain("declared-secret");
		expect(createCommand ?? "").not.toMatch(/sh -c/);
		// Attached before start so neither the first log lines nor the exit can be missed.
		expect(attached.map((input) => input.args[0])).toEqual(["logs", "wait"]);
		// The attached streams are the runner's, not extra `run` calls.
		expect(order.some((entry) => entry.includes("logs"))).toBe(false);
	});

	it("waits for the exit only after the container has started", async () => {
		// docker's `wait` is satisfied by any container that is *not running*, which a
		// freshly created one already is, so a waiter attached before `start` returned
		// immediately with exit 0 and every docker launch died as "The preview process
		// exited with code 0" before readiness. Podman blocks on a created container, which
		// is why this only shows up on docker. `--condition` is not the portable fix (the
		// engines accept different values), so the ordering is the contract.
		const sequence: string[] = [];
		const attached: PreviewAttachedInput[] = [];
		const runner = createPreviewContainerRunner({
			engine: "podman",
			runCommand: (async (input: { command: string; args: string[] }) => {
				sequence.push(input.args[0] ?? "");
				return input.args[0] === "create" ? ok("containerid123") : ok("");
			}) as unknown as EngineStub["runCommand"],
			openAttached: (input: PreviewAttachedInput) => {
				sequence.push(`attach:${input.args[0]}`);
				attached.push(input);
			},
		});
		await runner.launch(launchRequest(), NO_EVENTS);

		const startStep = sequence.indexOf("start");
		expect(startStep).toBeGreaterThanOrEqual(0);
		expect(sequence.indexOf("attach:logs")).toBeGreaterThanOrEqual(0);
		expect(sequence.indexOf("attach:logs")).toBeLessThan(startStep);
		expect(sequence.indexOf("attach:wait")).toBeGreaterThan(startStep);
		const waiter = attached.find((input) => input.args[0] === "wait");
		expect(waiter?.args).toEqual(["wait", "containerid123"]);
		expect(waiter?.args ?? []).not.toContain("--condition");
	});

	it("does not read an unreachable engine as proof that nothing is owned", async () => {
		// A missing engine socket answers `... connect: no such file or directory`, which
		// matches the same not-found wording used for a named object that is gone. On a
		// listing that reading reported `released: true`, and the service then deleted the
		// ownership record over a live container and network.
		const socketError =
			"Cannot connect to the Podman socket: connect /run/user/1000/podman/podman.sock: connect: no such file or directory";
		for (const stage of ["containers", "networks"] as const) {
			const stub = createEngineStub({
				responses: (args) =>
					stage === "containers"
						? args[0] === "ps"
							? fail(socketError, 255)
							: null
						: args[0] === "ps"
							? ok("")
							: args[0] === "network" && args[1] === "ls"
								? fail(socketError, 255)
								: null,
			});
			const runner = createPreviewContainerRunner({
				engine: "podman",
				runCommand: stub.runCommand,
				openAttached: () => undefined,
			});
			const result = await runner.release(releaseHandle());
			expect(result.released, stage).toBe(false);
			expect(result.reason ?? "", stage).toContain(
				stage === "containers" ? "listing preview containers" : "listing preview networks",
			);
		}
	});

	it("releases the container it started when the engine refuses to start it", async () => {
		const stub = createEngineStub({
			failFor: (args) => args[0] === "start",
			responses: (args) => {
				if (args[0] === "create") {
					return ok("containerid9");
				}
				// The rollback finds this generation's network through its token label.
				if (args[0] === "network" && args[1] === "ls") {
					return ok(createInput.networkName);
				}
				return null;
			},
		});
		const runner = createPreviewContainerRunner({
			engine: "podman",
			runCommand: stub.runCommand,
			openAttached: () => undefined,
		});
		await expect(runner.launch(launchRequest(), NO_EVENTS)).rejects.toThrow("starting the preview container");
		const keys = stub.commands.join(" | ");
		// Rollback is bounded to this generation's objects, by ownership token.
		expect(keys).toContain(`--filter label=${PREVIEW_LABEL_TOKEN}=${OWNERSHIP_TOKEN}`);
		expect(keys).toContain(`network remove ${createInput.networkName}`);
	});

	it("ends the generation when the container process exits", async () => {
		const stub = createEngineStub({
			responses: (args) => {
				if (args[0] === "create") {
					return ok("containerid123");
				}
				if (args[0] === "inspect") {
					return ok("exited|1|false|");
				}
				return null;
			},
		});
		const waitStreams: PreviewAttachedInput[] = [];
		const runner = createPreviewContainerRunner({
			engine: "podman",
			runCommand: stub.runCommand,
			openAttached: (input) => {
				if (input.args[0] === "wait") {
					waitStreams.push(input);
				}
			},
		});
		let exitReason: string | null = null;
		const handle = await runner.launch(launchRequest(), {
			onLog: () => undefined,
			onExit: (event) => {
				exitReason = event.reason;
			},
			signal: new AbortController().signal,
		});
		expect(exitReason).toBeNull();
		// The engine reports the wait as ended: the container process is gone.
		waitStreams[0]?.onClose(1);
		await new Promise((resolve) => setTimeout(resolve, 10));
		expect(exitReason).toBe("exited with code 1");
		expect(handle.generationId).toBe(GENERATION_ID);
	});

	it("reports an oom kill as the reason when the engine says so", async () => {
		const stub = createEngineStub({
			responses: (args) => (args[0] === "inspect" ? ok("killed|-1|true|") : args[0] === "create" ? ok("cid") : null),
		});
		const waitStreams: PreviewAttachedInput[] = [];
		const runner = createPreviewContainerRunner({
			engine: "podman",
			runCommand: stub.runCommand,
			openAttached: (input) => {
				if (input.args[0] === "wait") {
					waitStreams.push(input);
				}
			},
		});
		let exitReason: string | null = null;
		await runner.launch(launchRequest(), {
			onLog: () => {},
			onExit: (event) => {
				exitReason = event.reason;
			},
			signal: new AbortController().signal,
		});
		waitStreams[0]?.onClose(137);
		await new Promise((resolve) => setTimeout(resolve, 10));
		expect(exitReason).toContain("memory limit");
	});

	it("releases only objects this feature named, and says so when the engine refuses", async () => {
		const stub = createEngineStub({
			failFor: (args) => args[0] === "stop",
			responses: (args) =>
				args[0] === "ps" ? ok("c1|kanban-preview-a1b2c3d4e5f6-aaaaa11111-b3c4d5e6f7a8|running") : null,
		});
		const runner = createPreviewContainerRunner({
			engine: "podman",
			runCommand: stub.runCommand,
			openAttached: () => undefined,
		});
		const result = await runner.release({
			generationId: GENERATION_ID,
			ownershipToken: OWNERSHIP_TOKEN,
			backendId: "containerid123",
			containerName: createInput.containerName,
			networkName: createInput.networkName,
			image: "node:22-slim",
			internalPort: 5174,
			startedAt: 1,
		});
		expect(result.released).toBe(false);
		expect(result.reason).toContain("stopping preview container");
		const keys = stub.commands.join(" | ");
		expect(keys).toContain("stop --time");
		expect(keys).not.toContain("someones-else");
	});

	it("removes the stopped container so the private network can go with it", async () => {
		// `create` has no `--rm`, and podman refuses `network rm` while a stopped
		// container is still attached, so a release that only stops leaks both objects
		// and leaves the container in the operator's `ps`.
		const stub = createEngineStub({
			responses: (args) =>
				args[0] === "ps"
					? ok(`c1|${createInput.containerName}|running`)
					: args[0] === "network" && args[1] === "ls"
						? ok(`${createInput.networkName}\n`)
						: null,
		});
		const runner = createPreviewContainerRunner({
			engine: "podman",
			runCommand: stub.runCommand,
			openAttached: () => undefined,
		});
		const result = await runner.release(releaseHandle());
		expect(result).toEqual({ released: true, reason: null });
		const keys = stub.commands.filter(
			(entry) => entry.includes(" stop ") || entry.includes(" rm ") || entry.includes("network remove"),
		);
		expect(keys.some((entry) => entry.includes(" stop "))).toBe(true);
		// The container is removed by id, then the network that was pinned to it.
		const shape = keys.map((entry) =>
			entry
				.split(" ")
				.filter((word) => !word.startsWith("--"))
				.slice(0, 2)
				.join(" "),
		);
		expect(shape).toEqual(["podman stop", "podman rm", "podman network"]);
		expect(keys.some((entry) => entry.includes("--force"))).toBe(true);
		expect(keys.at(-1)).toContain(`network remove ${createInput.networkName}`);
	});

	it("does not read a generic engine failure as proof the objects are gone", async () => {
		// Podman exits 125 for any failure of the command itself, `network rm` of a
		// network that still has containers among them. Treating the code as "already
		// gone" would report a successful release and let the caller delete the
		// ownership record while the engine still holds both objects.
		const stub = createEngineStub({
			responses: (args) =>
				args[0] === "ps"
					? ok("")
					: args[0] === "network" && args[1] === "ls"
						? ok(`${createInput.networkName}\n`)
						: args[0] === "network" && args[1] === "remove"
							? fail(
									`network ${createInput.networkName} has dependent containers which must be removed before it can be removed`,
									125,
								)
							: null,
		});
		const runner = createPreviewContainerRunner({
			engine: "podman",
			runCommand: stub.runCommand,
			openAttached: () => undefined,
		});
		const result = await runner.release(releaseHandle());
		expect(result.released).toBe(false);
		expect(result.reason).toContain(`removing preview network ${createInput.networkName}`);
	});

	it("treats an engine error while listing containers as unproven, not absent", async () => {
		const stub = createEngineStub({
			responses: (args) => (args[0] === "ps" ? fail("podman: rootless runtime is broken", 125) : null),
		});
		const runner = createPreviewContainerRunner({
			engine: "podman",
			runCommand: stub.runCommand,
			openAttached: () => undefined,
		});
		const result = await runner.release(releaseHandle());
		expect(result.released).toBe(false);
		expect(result.reason).toContain("listing preview containers");
	});

	it("ignores a labelled container it never named", async () => {
		const stub = createEngineStub({
			responses: (args) => (args[0] === "ps" ? ok("c9|someone-elses-container|running") : null),
		});
		const runner = createPreviewContainerRunner({
			engine: "podman",
			runCommand: stub.runCommand,
			openAttached: () => undefined,
		});
		const result = await runner.release({
			generationId: GENERATION_ID,
			ownershipToken: OWNERSHIP_TOKEN,
			backendId: "containerid123",
			containerName: createInput.containerName,
			networkName: createInput.networkName,
			image: "node:22-slim",
			internalPort: 5174,
			startedAt: 1,
		});
		expect(result.released).toBe(true);
		expect(stub.commands.some((entry) => entry.includes(" rm "))).toBe(false);
		expect(stub.commands.some((entry) => entry.includes("stop"))).toBe(false);
	});

	it("reconciles a leftover generation without ever starting anything", async () => {
		const stub = createEngineStub({
			responses: (args) =>
				args[0] === "version"
					? ok("1.19.6")
					: args[0] === "ps"
						? ok("c1|kanban-preview-a1b2c3d4e5f6-aaaaa11111-deadbeefdead|exited")
						: null,
		});
		const runner = createPreviewContainerRunner({
			engine: "podman",
			runCommand: stub.runCommand,
			openAttached: () => undefined,
		});
		const [outcome] = await runner.reconcileOrphans([
			{
				ownershipId: `${WORKSPACE_ID}:${TASK_ID}`,
				workspaceId: WORKSPACE_ID,
				workspacePath: "/repo/alpha",
				taskId: TASK_ID,
				generationId: GENERATION_ID,
				ownershipToken: OWNERSHIP_TOKEN,
				runnerId: "container",
				backendId: "c1",
				containerName: "kanban-preview-a1b2c3d4e5f6-aaaaa11111-deadbeefdead",
				networkName: createInput.networkName,
				image: "node:22-slim",
				internalPort: 5174,
				worktreePath: WORKTREE_PATH,
				phase: "live",
				startedAt: 1,
				updatedAt: 1,
			},
		]);
		expect(outcome?.action).toBe("released");
		expect(stub.commands.some((entry) => entry.includes(" rm --force --volumes c1"))).toBe(true);
		expect(stub.commands.some((entry) => entry.includes(" start "))).toBe(false);
		expect(stub.commands.some((entry) => entry.includes(" run "))).toBe(false);
	});

	it("blocks reconciliation when the engine will not list the networks", async () => {
		// A failed listing is not an empty one. Reaching "released"/"absent" here would
		// delete the ownership record while the labelled private network is still there,
		// and startup would then never look for it again.
		const stub = createEngineStub({
			responses: (args) =>
				args[0] === "version"
					? ok("1.19.6")
					: args[0] === "ps"
						? ok("")
						: args[0] === "network" && args[1] === "ls"
							? fail("cannot list networks: storage backend is damaged", 125)
							: null,
		});
		const runner = createPreviewContainerRunner({
			engine: "podman",
			runCommand: stub.runCommand,
			openAttached: () => undefined,
		});
		const [outcome] = await runner.reconcileOrphans([
			{
				ownershipId: `${WORKSPACE_ID}:${TASK_ID}`,
				workspaceId: WORKSPACE_ID,
				workspacePath: "/repo/alpha",
				taskId: TASK_ID,
				generationId: GENERATION_ID,
				ownershipToken: OWNERSHIP_TOKEN,
				runnerId: "container",
				backendId: "c1",
				containerName: "kanban-preview-a1b2c3d4e5f6-aaaaa11111-deadbeefdead",
				networkName: createInput.networkName,
				image: "node:22-slim",
				internalPort: 5174,
				worktreePath: WORKTREE_PATH,
				phase: "live",
				startedAt: 1,
				updatedAt: 1,
			},
		]);
		expect(outcome?.action).toBe("blocked");
		expect(outcome?.detail).toContain("listing orphan preview networks");
	});

	it("blocks reconciliation when the record cannot prove ownership", async () => {
		const stub = createEngineStub({ responses: (args) => (args[0] === "version" ? ok("1.19.6") : null) });
		const runner = createPreviewContainerRunner({
			engine: "podman",
			runCommand: stub.runCommand,
			openAttached: () => undefined,
		});
		const [outcome] = await runner.reconcileOrphans([
			{
				ownershipId: `${WORKSPACE_ID}:${TASK_ID}`,
				workspaceId: WORKSPACE_ID,
				workspacePath: "/repo/alpha",
				taskId: TASK_ID,
				generationId: GENERATION_ID,
				ownershipToken: "",
				runnerId: "container",
				backendId: "c1",
				containerName: "kanban-preview-a-b-c",
				networkName: createInput.networkName,
				image: "node:22-slim",
				internalPort: 5174,
				worktreePath: WORKTREE_PATH,
				phase: "live",
				startedAt: 1,
				updatedAt: 1,
			},
		]);
		expect(outcome?.action).toBe("blocked");
		expect(outcome?.detail).toContain("token");
		expect(stub.commands.some((entry) => entry.includes(" rm "))).toBe(false);
	});

	it("fails a service whose container exited at startup instead of waiting out the readiness timeout", async () => {
		// A database image whose entrypoint dies at start (the capability story in the argv suite)
		// fails every readiness probe with the same generic exec error. Without a state check the
		// launch burns the full readiness timeout to report it; one `inspect` says why in one step.
		const stub = createEngineStub({
			responses: (args) => {
				if (args[0] === "create") {
					return ok("svccontainer123");
				}
				if (args[0] === "exec") {
					return fail("OCI runtime exec failed: container not running", 125);
				}
				if (args[0] === "inspect") {
					return ok("exited|1|false|");
				}
				return null;
			},
		});
		const runner = createPreviewContainerRunner({
			engine: "podman",
			runCommand: stub.runCommand,
			openAttached: () => undefined,
			writeEnvFile: fakeEnvFile,
		});
		await expect(
			runner.provisionServices(
				{
					scope: { workspaceId: WORKSPACE_ID, workspacePath: "/repo/alpha", taskId: TASK_ID },
					generationId: GENERATION_ID,
					ownershipToken: OWNERSHIP_TOKEN,
					networkName: createInput.networkName,
					// Far beyond any test budget: if the loop waited this out instead of failing
					// fast, the test would time out rather than assert the error.
					services: [previewServiceRequest({ readinessTimeoutMs: 600_000 })],
					limits: createInput.limits,
				},
				provisionEvents(),
			),
		).rejects.toThrow(/container exited with exit code 1/);
		// Exactly one state read answered for the whole loop.
		expect(stub.commands.filter((entry) => entry.startsWith("podman inspect")).length).toBe(1);
	});
});

describe("preview container runner network ordering", () => {
	const PROVISION_EVENTS = provisionEvents();

	// ER-05: service containers and setup runs attach to the generation network *before* the app
	// container's `launch` runs, so the network must be ensured at those entry points too — and
	// `network create` must tolerate a name an earlier lane already created.
	it("creates the generation network before the first service container attaches", async () => {
		const stub = createEngineStub({
			responses: (args) => (args[0] === "create" ? ok("svccontainer123") : null),
		});
		const runner = createPreviewContainerRunner({
			engine: "podman",
			runCommand: stub.runCommand,
			openAttached: () => undefined,
			writeEnvFile: fakeEnvFile,
		});
		const handles = await runner.provisionServices(
			{
				scope: { workspaceId: WORKSPACE_ID, workspacePath: "/repo/alpha", taskId: TASK_ID },
				generationId: GENERATION_ID,
				ownershipToken: OWNERSHIP_TOKEN,
				networkName: createInput.networkName,
				services: [previewServiceRequest()],
				limits: createInput.limits,
			},
			PROVISION_EVENTS,
		);
		expect(handles).toHaveLength(1);
		const order = stub.commands.map((entry) => entry.split(" ").slice(0, 2).join(" "));
		const firstNetworkStep = order.indexOf("podman network");
		const serviceCreateStep = order.indexOf("podman create");
		expect(firstNetworkStep).toBeGreaterThanOrEqual(0);
		expect(firstNetworkStep).toBeLessThan(serviceCreateStep);
		expect(stub.commands.some((entry) => entry.startsWith("podman network create"))).toBe(true);
	});

	it("creates the generation network before a setup step runs as its own container", async () => {
		const stub = createEngineStub({ responses: () => null });
		const runner = createPreviewContainerRunner({
			engine: "podman",
			runCommand: stub.runCommand,
			writeEnvFile: fakeEnvFile,
		});
		const result = await runner.runSetupStep(
			{
				name: "migrate",
				containerName: "kanban-preview-setup-a1b2c3d4e5f6-aaaaa11111-migrate-b3c4d5e6",
				generationId: GENERATION_ID,
				image: "node:22-slim",
				command: "npm",
				args: ["run", "migrate"],
				workdir: "/srv/preview",
				mounts: createInput.mounts,
				networkName: createInput.networkName,
				ownershipToken: OWNERSHIP_TOKEN,
				scope: { workspaceId: WORKSPACE_ID, workspacePath: "/repo/alpha", taskId: TASK_ID },
				env: { DB_PASSWORD: "generated-secret" },
				limits: createInput.limits,
				timeoutMs: 30_000,
				execInContainer: null,
			},
			PROVISION_EVENTS,
		);
		expect(result.ok).toBe(true);
		const order = stub.commands.map((entry) => entry.split(" ").slice(0, 2).join(" "));
		const firstNetworkStep = order.indexOf("podman network");
		const runStep = order.indexOf("podman run");
		expect(firstNetworkStep).toBeGreaterThanOrEqual(0);
		expect(firstNetworkStep).toBeLessThan(runStep);
	});

	it("reuses a network an earlier lane already created instead of failing the launch", async () => {
		const stub = createEngineStub({
			responses: (args) => {
				if (args[0] === "create") {
					return ok("containerid123");
				}
				if (args[0] === "network" && args[1] === "ls") {
					return ok(createInput.networkName);
				}
				return null;
			},
		});
		const runner = createPreviewContainerRunner({
			engine: "podman",
			runCommand: stub.runCommand,
			writeEnvFile: fakeEnvFile,
		});
		const handle = await runner.launch(launchRequest(), NO_EVENTS);
		expect(handle.backendId).toBe("containerid123");
		// The listing proves the network exists, so no second `network create` is issued.
		expect(stub.commands.some((entry) => entry.startsWith("podman network create"))).toBe(false);
		expect(stub.commands.some((entry) => entry.startsWith("podman network ls"))).toBe(true);
	});
});

describe("engine command budgets and log streams", () => {
	it("gives the image pull inside `create` a pull-sized budget, not the 15 s default", async () => {
		// Both engines pull the image during `create` when it is not cached, and a SIGKILL
		// mid-pull made the first launch of any uncached image - a typical Node or Python
		// dev image, well over 15 s - fail every time.
		const stub = createEngineStub({
			responses: (args) => (args[0] === "create" ? ok("containerid123") : null),
		});
		const runner = createPreviewContainerRunner({ engine: "podman", runCommand: stub.runCommand });
		await runner.launch(launchRequest(), NO_EVENTS);
		const budgetOf = (subcommand: string) =>
			stub.inputs.find((input) => input.args[0] === subcommand)?.timeoutMs ?? null;
		const createBudget = budgetOf("create");
		expect(createBudget).not.toBeNull();
		expect((createBudget ?? 0) / 1_000).toBeGreaterThanOrEqual(60);
		// Everything else stays on the short budget: a hung start or readiness probe must
		// not hold a launch open for ten minutes.
		expect(budgetOf("start")).toBe(15_000);
		// Exactly one command may hold the long budget: a hung start, probe or removal must
		// still fail on the short one, or a wedged engine would hold a launch for minutes.
		const longBudgets = stub.inputs.filter((input) => (input.timeoutMs ?? 0) > 60_000);
		expect(longBudgets).toHaveLength(1);
		expect(longBudgets[0]?.args[0]).toBe("create");
		expect(budgetOf("network")).not.toBe(budgetOf("create"));
	});

	it("says the create timed out instead of reporting an empty exit code", async () => {
		const stub = createEngineStub({
			responses: (args) =>
				args[0] === "create" ? { exitCode: null, stdout: "", stderr: "", error: null, timedOut: true } : null,
		});
		const runner = createPreviewContainerRunner({ engine: "podman", runCommand: stub.runCommand });
		await expect(runner.launch(launchRequest(), NO_EVENTS)).rejects.toThrow(
			/creating the preview container failed: .*timed out/s,
		);
	});

	it("reads the container's stderr, where dev-server failures actually land", async () => {
		const buildFailure = "EACCES: read-only file system, open '/srv/preview/node_modules/.vite/deps/_metadata.json'";
		const stub = createEngineStub({
			responses: (args) =>
				args[0] === "logs"
					? { exitCode: 0, stdout: "ready in 512 ms\n", stderr: `${buildFailure}\n`, error: null, timedOut: false }
					: null,
		});
		const runner = createPreviewContainerRunner({ engine: "podman", runCommand: stub.runCommand });
		const logs = await runner.readLogs(releaseHandle(), 50);
		expect(logs.lines).toContain("ready in 512 ms");
		// Without a TTY the engine forwards the container's stderr on its own stderr, and
		// the read-only-filesystem error is the one signal the docs tell operators to look
		// for when a writable path is missing.
		expect(logs.lines.some((line) => line.includes("read-only file system"))).toBe(true);
		expect(logs.truncated).toBe(false);
	});
});

describe("readiness probe script", () => {
	function toolPath(name: string): string | null {
		const located = spawnSync("sh", ["-c", `command -v ${name}`], { encoding: "utf8" });
		return located.status === 0 && located.stdout.trim().length > 0 ? located.stdout.trim() : null;
	}

	/**
	 * Run the emitted probe with a fake `wget` and no `curl` on PATH, so the wget branch is
	 * exercised exactly as it would be on an image that ships only busybox wget. Returns null
	 * when this host has no POSIX shell tooling to run it with.
	 */
	async function probeWithWget(response: string, exitCode: number): Promise<{ status: string; code: number } | null> {
		const sh = toolPath("sh");
		const sed = toolPath("sed");
		const tail = toolPath("tail");
		if (sh === null || sed === null || tail === null) {
			return null;
		}
		const bin = await mkdtemp(join(tmpdir(), "kanban-preview-probe-bin-"));
		try {
			const script = join(bin, "probe.sh");
			await writeFile(script, PREVIEW_PROBE_SCRIPT, "utf8");
			await writeFile(
				join(bin, "wget"),
				`#!/bin/sh\nprintf '%s' ${JSON.stringify(response)} >&2\nexit ${exitCode}\n`,
				"utf8",
			);
			await chmod(join(bin, "wget"), 0o755);
			await symlink(sed, join(bin, "sed"));
			await symlink(tail, join(bin, "tail"));
			// `sh` by absolute path: the probe PATH deliberately contains no shell, and no
			// `curl`, so only the wget branch can answer.
			const probed = spawnSync(sh, [script, "kanban-preview-probe", "http://127.0.0.1:5173/ready"], {
				encoding: "utf8",
				env: { PATH: bin },
				timeout: 20_000,
			});
			if (probed.error) {
				throw probed.error;
			}
			return { status: probed.stdout.trim(), code: probed.status ?? -1 };
		} finally {
			await rm(bin, { recursive: true, force: true });
		}
	}

	it("treats an HTTP error status as listening, like the curl branch", async (context) => {
		// The probe means "something answers HTTP on the internal port", so a 404 or a 503 is
		// ready. busybox wget reports an HTTP error through its exit code, so a wget-only image
		// (node:alpine and friends) would otherwise sit out the whole readiness timeout and fail
		// a dev server that is up.
		const busybox404 = await probeWithWget("wget: server returned error: HTTP/1.1 404 Not Found\n", 1);
		if (busybox404 === null) {
			context.skip();
			return;
		}
		expect(busybox404.status).toBe("404");
		expect(busybox404.code).toBe(0);

		// GNU wget spells the same response with a comma and exits 8 on a 5xx.
		const gnu503 = await probeWithWget("  HTTP/1.1, 503 Service Unavailable\r\n  Content-Length: 0\r\n", 8);
		expect(gnu503?.status).toBe("503");
		expect(gnu503?.code).toBe(0);

		const gnu200 = await probeWithWget("  HTTP/1.1, 200 OK\r\n", 0);
		expect(gnu200?.status).toBe("200");
		expect(gnu200?.code).toBe(0);

		// And it still refuses to call a closed port ready: no status line at all.
		const refused = await probeWithWget("wget: can't connect to remote host: Connection refused\n", 1);
		expect(refused?.status).toBe("");
		expect(refused?.code).not.toBe(0);
	});
});

function orphanRecord(engine?: string | null): PreviewOwnershipRecord {
	return {
		ownershipId: `${WORKSPACE_ID}:${TASK_ID}`,
		workspaceId: WORKSPACE_ID,
		workspacePath: "/repo/alpha",
		taskId: TASK_ID,
		generationId: GENERATION_ID,
		ownershipToken: OWNERSHIP_TOKEN,
		runnerId: "container",
		...(engine === undefined ? {} : { engine }),
		backendId: "c9",
		containerName: "kanban-preview-a1b2c3d4e5f6-aaaaa11111-deadbeefdead",
		networkName: createInput.networkName,
		image: "node:22-slim",
		internalPort: 5174,
		worktreePath: WORKTREE_PATH,
		phase: "live",
		startedAt: 1,
		updatedAt: 1,
	};
}

/** A stub that can answer per-engine, which `createEngineStub` cannot. */
function engineAwareStub(answer: (engine: string, args: readonly string[]) => PreviewCommandResult) {
	const commands: string[] = [];
	const runCommand = vi.fn(async (input: PreviewCommandInput) => {
		const key = [input.command, ...input.args].join(" ");
		commands.push(key);
		return answer(input.command, input.args);
	});
	return { runCommand: runCommand as unknown as NonNullable<PreviewContainerRunnerOptions["runCommand"]>, commands };
}

describe("launch cancellation and recorded engines", () => {
	// `launch` writes a resolved-secret env file under the preview state directory, so these tests
	// need the same redirect every other suite in this file applies - without it the writes land
	// in the developer's real ~/.cline/kanban/preview/env.
	let stateDir = "";

	beforeEach(async () => {
		stateDir = await mkdtemp(join(tmpdir(), "kanban-preview-runner-cancel-"));
		process.env.KANBAN_PREVIEW_STATE_DIR = stateDir;
	});

	afterEach(async () => {
		delete process.env.KANBAN_PREVIEW_STATE_DIR;
		await rm(stateDir, { recursive: true, force: true });
	});

	it("kills an engine command that is still running when the launch is cancelled", async () => {
		// `create` is where the image pull happens, and it is the one engine command budgeted in
		// minutes. `start()` holds the task's lifecycle chain until the launch returns, so without
		// the signal Stop, a worktree delete, project removal and shutdown each queued behind a
		// cold pull - and a killed pull looked like a broken profile.
		let enteredCreate: () => void = () => undefined;
		const createStarted = new Promise<void>((resolve) => {
			enteredCreate = resolve;
		});
		const signals: (AbortSignal | undefined)[] = [];
		const commands: string[] = [];
		const runCommand = vi.fn(async (input: PreviewCommandInput) => {
			const key = [input.command, ...input.args].join(" ");
			commands.push(key);
			signals.push(input.signal);
			if (input.args[0] === "create") {
				await new Promise<void>((resolve) => {
					enteredCreate();
					input.signal?.addEventListener("abort", () => resolve(), { once: true });
				});
				return input.signal?.aborted
					? {
							exitCode: null,
							stdout: "",
							stderr: "",
							error: "The engine command was cancelled by Kanban.",
							timedOut: false,
						}
					: ok("containerid123");
			}
			return ok(input.args[0] === "version" || input.args[0] === "info" ? "" : "");
		});
		const controller = new AbortController();
		const runner = createPreviewContainerRunner({
			engine: "podman",
			runCommand: runCommand as unknown as NonNullable<PreviewContainerRunnerOptions["runCommand"]>,
		});
		expect((await runner.inspectAvailability()).ok).toBe(true);
		const launching = runner.launch(launchRequest(), {
			onLog: () => undefined,
			onExit: () => undefined,
			signal: controller.signal,
		});
		await createStarted;
		controller.abort();
		await expect(launching).rejects.toThrow("cancelled");
		// Every long-lived step was cancellable, and nothing was started after the abort.
		expect(commands.some((entry) => entry.includes(" network create "))).toBe(true);
		expect(signals.filter((signal) => signal !== undefined).length).toBeGreaterThanOrEqual(2);
		expect(commands.some((entry) => entry.includes(" start "))).toBe(false);
		expect(commands.some((entry) => entry.includes(" wait "))).toBe(false);
	});

	it("removes the env file when the write itself fails, instead of leaving partial secrets", async () => {
		// ENOSPC/EIO are the motivating failures; forcing them needs a full filesystem, so this
		// forces the same exit path by handing the writer a value it cannot serialize, which
		// throws *after* `open` has already created the 0600 file. Without the disposal the
		// partial file (plaintext secrets) and the descriptor both leak: the caller only sees an
		// error, so no `dispose` ever runs, and startup's sweep only clears files older than a
		// launch that never happens.
		const partialSecrets = { DEV_TOKEN: 42 as unknown as string };
		await expect(writePreviewEnvFile(partialSecrets, GENERATION_ID)).rejects.toThrow();
		// This suite pins its own `KANBAN_PREVIEW_STATE_DIR`, so that is where the file lands.
		expect(existsSync(join(stateDir, "env", `${GENERATION_ID}.env`))).toBe(false);
	});

	it("removes the resolved-secrets env file when the launch is cancelled right after it is written", async () => {
		// `writeEnvFile` puts the *resolved* operator secrets on disk, and they are only meant to
		// live between the write and `create`, which is when the engine reads them. A Stop landing
		// exactly there must still dispose the file: release works from engine labels only, so
		// nothing else would remove it, and the state directory would hold plaintext secrets until
		// the next startup's stale-file cleanup - or forever, if no launch ever ran again.
		const controller = new AbortController();
		const written: string[] = [];
		const stub = createEngineStub();
		const runner = createPreviewContainerRunner({
			engine: "podman",
			runCommand: stub.runCommand,
			writeEnvFile: async (env, generationId) => {
				const handle = await writePreviewEnvFile(env, generationId);
				written.push(handle.path);
				// The cancellation arrives in the window between the write and the container.
				controller.abort();
				return handle;
			},
		});
		expect((await runner.inspectAvailability()).ok).toBe(true);
		await expect(
			runner.launch(launchRequest(), {
				onLog: () => undefined,
				onExit: () => undefined,
				signal: controller.signal,
			}),
		).rejects.toThrow("cancelled");
		expect(written.length).toBe(1);
		expect(written[0]).toContain(join("env", GENERATION_ID));
		// The exact file that held the secrets is gone, and nothing was created to read it.
		expect(existsSync(written[0] ?? "")).toBe(false);
		expect(stub.commands.some((entry) => entry.includes(" create --name"))).toBe(false);
	});

	it("creates nothing once the launch has been cancelled", async () => {
		const stub = createEngineStub();
		const runner = createPreviewContainerRunner({ engine: "podman", runCommand: stub.runCommand });
		expect((await runner.inspectAvailability()).ok).toBe(true);
		const controller = new AbortController();
		controller.abort();
		await expect(
			runner.launch(launchRequest(), { onLog: () => undefined, onExit: () => undefined, signal: controller.signal }),
		).rejects.toThrow("cancelled");
		// A cancellation that arrived before the first engine command must not create a network,
		// let alone pull an image nobody is waiting for. (Only the availability probe ran.)
		expect(stub.commands.filter((entry) => entry.includes("create") || entry.includes(" start "))).toEqual([]);
	});

	it("records which engine wrote the labels it puts on every object", async () => {
		const stub = createEngineStub({
			responses: (args) => (args[0] === "create" ? ok("containerid123") : null),
		});
		const runner = createPreviewContainerRunner({ engine: "podman", runCommand: stub.runCommand });
		await runner.inspectAvailability();
		await runner.launch(launchRequest(), NO_EVENTS);
		// An operator looking at `ps`/`network ls` on a two-engine host can tell which engine a
		// leftover belongs to. Nothing filters on it, since an engine cannot list the other's.
		expect(stub.commands.some((entry) => entry.includes("--label io.kanban.preview.engine=podman"))).toBe(true);
	});

	it("releases through the engine the record names, not the one this process resolved", async () => {
		const stub = engineAwareStub(() => ok());
		const runner = createPreviewContainerRunner({ engine: "docker", runCommand: stub.runCommand });
		expect((await runner.inspectAvailability()).ok).toBe(true);
		const outcome = await runner.release({ ...releaseHandle(), engine: "podman" });
		expect(outcome.released).toBe(true);
		const asked = stub.commands.filter(
			(entry) =>
				entry.includes(" ps ") ||
				entry.includes(" network ls ") ||
				entry.includes(" rm ") ||
				entry.includes(" stop "),
		);
		expect(asked.length).toBeGreaterThan(0);
		expect(asked.every((entry) => entry.startsWith("podman "))).toBe(true);
		expect(stub.commands.some((entry) => entry.startsWith("docker ps"))).toBe(false);
	});

	it("blocks a release when the recorded engine has gone, rather than trust the current engine's empty listing", async () => {
		// podman held this preview; the host now drives docker, which dutifully reports no such
		// labelled object. Reading that as proven absence deletes the ownership record - and the
		// caller then deletes the task's worktree - under a running podman container.
		const stub = engineAwareStub((engine, args) => {
			if (engine === "podman" && (args[0] === "version" || args[0] === "info")) {
				return fail("podman: command not found", 127);
			}
			return ok();
		});
		const runner = createPreviewContainerRunner({ engine: "docker", runCommand: stub.runCommand });
		expect((await runner.inspectAvailability()).ok).toBe(true);
		const outcome = await runner.release({ ...releaseHandle(), engine: "podman" });
		expect(outcome.released).toBe(false);
		expect(outcome.reason).toContain("podman");
	});

	it("releases an orphan on the engine its record names, not the one auto would prefer", async () => {
		// `auto` prefers podman, and podman truthfully reports no such labelled object. The record
		// says docker wrote it, and docker is where the leftover actually is - asking the preferred
		// engine instead would report "absent", drop the record, and let the worktree be deleted
		// under a running container.
		const stub = engineAwareStub((engine, args) => {
			if (args[0] === "ps") {
				// The listing format is `id|name|state`.
				return ok(engine === "docker" ? "c9|kanban-preview-a1b2c3d4e5f6-aaaaa11111-deadbeefdead|running" : "");
			}
			return ok();
		});
		const runner = createPreviewContainerRunner({ engine: "auto", runCommand: stub.runCommand });
		const [outcome] = await runner.reconcileOrphans([orphanRecord("docker")]);
		expect(outcome?.action).toBe("released");
		expect(stub.commands.some((entry) => entry.includes("docker rm --force --volumes c9"))).toBe(true);
		// Narrowed to the recorded engine: no scan of the preferred one.
		expect(stub.commands.some((entry) => entry.startsWith("podman ps"))).toBe(false);
	});

	it("blocks an orphan whose record names no engine when one engine on the host cannot answer", async () => {
		// podman is installed but broken and docker lists nothing, so the container podman may
		// still hold has not been looked for. That is unknown ownership, not absence: the record
		// must survive so a later startup asks again.
		const stub = engineAwareStub((engine, args) => {
			if (engine === "podman" && (args[0] === "version" || args[0] === "info")) {
				return fail("podman: cannot connect", 125);
			}
			return ok();
		});
		const runner = createPreviewContainerRunner({ engine: "auto", runCommand: stub.runCommand });
		const [outcome] = await runner.reconcileOrphans([orphanRecord()]);
		expect(outcome?.action).toBe("blocked");
		expect(outcome?.detail).toContain("podman");
	});

	it("proves an engine-less orphan absent only when every engine the host offers was asked", async () => {
		const stub = engineAwareStub(() => ok(""));
		const runner = createPreviewContainerRunner({ engine: "auto", runCommand: stub.runCommand });
		const [outcome] = await runner.reconcileOrphans([orphanRecord()]);
		expect(outcome?.action).toBe("absent");
		expect(stub.commands.some((entry) => entry.startsWith("podman ps"))).toBe(true);
		expect(stub.commands.some((entry) => entry.startsWith("docker ps"))).toBe(true);
	});
});

describe("preview container runner retained-data engine scan", () => {
	// ER-05: retained volumes record no engine, so the cleanup must ask every engine the host could
	// provide — and treat an installed-but-unaskable engine as unproven absence, while an engine
	// that is not installed cannot hold data and must not block a single-engine or engine-less host.
	it("finds a retained volume under an engine that is not the preferred one", async () => {
		const stub = engineAwareStub((engine, args) => {
			if (args[0] === "version") {
				return ok(`${engine} 5.0`);
			}
			if (args[0] === "volume" && args[1] === "ls") {
				// The volume lives under docker; `auto` resolves podman as the preferred engine.
				return engine === "docker" ? ok("kanban-preview-vol-ws-alpha-t1-db") : ok("");
			}
			return ok("");
		});
		const runner = createPreviewContainerRunner({ engine: "auto", runCommand: stub.runCommand });
		expect((await runner.inspectAvailability()).ok).toBe(true);

		const result = await runner.removeRetainedServiceData({ workspaceId: "ws-alpha" });
		expect(result.blocked).toBe(false);
		expect(result.removed).toBe(1);
		// The scan reached docker (where the volume actually is), not just the preferred podman.
		expect(stub.commands.some((entry) => entry.startsWith("docker volume ls"))).toBe(true);
		expect(
			stub.commands.some((entry) => entry.startsWith("docker volume remove kanban-preview-vol-ws-alpha-t1-db")),
		).toBe(true);
	});

	it("blocks when an installed engine cannot be asked, rather than claim nothing retained", async () => {
		const binDir = await mkdtemp(join(tmpdir(), "kanban-preview-retained-bin-"));
		await writeFile(join(binDir, "docker"), "#!/bin/sh\nexit 1\n", "utf8");
		await chmod(join(binDir, "docker"), 0o755);
		const previousPath = process.env.PATH;
		process.env.PATH = binDir;
		try {
			const stub = engineAwareStub((engine, args) => {
				if (args[0] === "version") {
					return engine === "docker" ? fail("docker: cannot connect to the Docker daemon", 1) : ok("podman 5.0");
				}
				return ok("");
			});
			const runner = createPreviewContainerRunner({ engine: "auto", runCommand: stub.runCommand });
			const result = await runner.removeRetainedServiceData({ workspaceId: "ws-alpha" });
			// podman answered with nothing, but docker is installed and could not be asked, so its
			// retained volumes are not proven absent and the cleanup must not report success.
			expect(result.blocked).toBe(true);
			expect(result.reason ?? "").toContain("docker");
		} finally {
			process.env.PATH = previousPath;
			await rm(binDir, { recursive: true, force: true });
		}
	});

	it("does not block when the engine that cannot be asked is not installed at all", async () => {
		// A host with no container engine has nothing that could hold retained data. Blocking here
		// would make project removal impossible on every engine-less host.
		const binDir = await mkdtemp(join(tmpdir(), "kanban-preview-retained-empty-bin-"));
		const previousPath = process.env.PATH;
		process.env.PATH = binDir;
		try {
			const stub = engineAwareStub(() => fail("command not found", 127));
			const runner = createPreviewContainerRunner({ engine: "auto", runCommand: stub.runCommand });
			const result = await runner.removeRetainedServiceData({ workspaceId: "ws-alpha" });
			expect(result.blocked).toBe(false);
			expect(result.removed).toBe(0);
		} finally {
			process.env.PATH = previousPath;
			await rm(binDir, { recursive: true, force: true });
		}
	});
});
