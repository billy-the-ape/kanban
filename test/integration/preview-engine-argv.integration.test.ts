// Engine argv validity, checked with the CLI's own flag parser.
//
// Every flag in `src/preview/preview-container-argv.ts` is a claim about a program
// Kanban does not own, and the two engines disagree: `network ls --all` is accepted
// by neither, `logs --follow --tail all` is podman-rejected, `{{.Version}}` is
// podman's template and docker has no such field. None of that can be caught by the
// fake runners the unit suites use, and the real-engine suite is opt-in — so those
// bugs shipped green twice.
//
// Flag and template parsing, however, happens client-side: `docker` reports
// `unknown flag`/`invalid argument`/`can't evaluate field` before it ever reaches a
// daemon. So this suite executes the generated argv against the installed docker CLI
// with `DOCKER_HOST` pointed at a socket that does not exist — reachable-daemon calls
// would otherwise make this suite as slow as it is shallow (see `probeEnv`).
// and asserts the *absence of a parse failure*. A permission-denied or no-such-container
// answer is a pass; a flag or template complaint is the bug.
//
// The CLI-dependent tests skip visibly (`context.skip()`) when the docker CLI is not
// installed; the argv assertions above them run everywhere. The suite never creates
// anything, needs no
// daemon, and writes no engine storage, so unlike the real-engine suite it is safe to
// leave enabled in CI. Podman is not probed here: on a host that has it the same
// commands can be checked by running this file with `podman` installed, and the
// podman-only regressions (`--tail all`, the version template) are asserted from argv
// in test/runtime/preview/preview-container-runner.test.ts.
import { spawnSync } from "node:child_process";

import { describe, expect, it } from "vitest";
import {
	buildContainerCreateCommand,
	buildContainerFollowLogsCommand,
	buildContainerInspectLabelCommand,
	buildContainerInspectStateCommand,
	buildContainerListByTokenCommand,
	buildContainerLogsCommand,
	buildContainerProbeCommand,
	buildContainerRemoveCommand,
	buildContainerStopCommand,
	buildEngineRootlessProbeCommand,
	buildEngineVersionCommand,
	buildNetworkCreateCommand,
	buildNetworkListCommand,
	buildNetworkRemoveCommand,
	buildPreviewProbeUrl,
	buildServiceCreateCommand,
	buildVolumeCreateCommand,
	buildVolumeInspectCommand,
	buildVolumeListByTokenCommand,
	buildVolumeRemoveCommand,
	type PreviewContainerCreateInput,
} from "../../src/preview/preview-container-argv";

const TOKEN = "0123456789abcdef0123456789abcdef01234567";
/** Nothing by this name can exist, so read commands fail after parsing, never before. */
const PROBE_CONTAINER = "kanban-preview-argv-probe-does-not-exist";
/** An invalid name, so `create` cannot succeed even on a reachable daemon. */
const PROBE_CONTAINER_NAME = "!!kanban-preview-argv-probe";
/** A well-formed name that cannot exist, so read commands fail after parsing, never before. */
const PROBE_VOLUME = "kanban-preview-argv-probe-does-not-exist";
/** An invalid volume name, so `volume create` cannot succeed even on a reachable daemon. */
const PROBE_VOLUME_NAME = "!!kanban-preview-argv-probe";

function cliAvailable(command: string): boolean {
	const probed = spawnSync(command, ["--version"], { encoding: "utf8", timeout: 10_000 });
	return !probed.error && probed.status === 0;
}

const docker = cliAvailable("docker") ? "docker" : null;

/**
 * Cobra reports flag problems before connecting, so these substrings mean the argv is
 * wrong for this engine. Deliberately narrow: docker's own runtime messages
 * ("invalid mount config for type bind", "no such image") must not read as failures,
 * or the suite would go red for reasons unrelated to argv.
 */
const PARSE_FAILURES = [
	"unknown flag",
	"unknown shorthand flag",
	"bad flag syntax",
	"flag needs an argument",
	"flag provided but not defined",
	'invalid argument "',
	"can't evaluate field",
] as const;

function expectParseAccepted(label: string, stderr: string, stdout = ""): void {
	const text = `${stderr}\n${stdout}`.toLowerCase();
	const matched = PARSE_FAILURES.find((failure) => text.includes(failure.toLowerCase()));
	// `matched` is the offending signature and the message carries the engine's first
	// stderr line, so a failure names the command instead of dumping 200 lines.
	expect(matched, `${label} => ${stderr.trim().split("\n")[0] ?? ""}`).toBeUndefined();
}

/**
 * A deliberately dead socket, so every call fails *after* flag parsing instead of
 * round-tripping a real daemon. On a runner with a reachable daemon each of the ~14
 * calls below costs about a second and the suite blew the repo's 15 s per-test timeout;
 * the parse assertions are client-side, so they are unaffected. `docker version` still
 * prints the client version against a dead socket, which the first test relies on.
 */
const DEAD_DOCKER_HOST = "unix:///nonexistent/kanban-preview-argv-probe.sock";

function probeEnv(): NodeJS.ProcessEnv {
	return { ...process.env, DOCKER_HOST: DEAD_DOCKER_HOST, DOCKER_CONTEXT: "" };
}

function runDocker(args: readonly string[]): { status: number | null; stdout: string; stderr: string } {
	const probed = spawnSync("docker", [...args], { encoding: "utf8", timeout: 20_000, env: probeEnv() });
	if (probed.error) {
		throw new Error(`running docker ${args.slice(0, 2).join(" ")} failed: ${probed.error.message}`);
	}
	return { status: probed.status, stdout: probed.stdout, stderr: probed.stderr };
}

const createInput: PreviewContainerCreateInput = {
	containerName: PROBE_CONTAINER_NAME,
	networkName: "kanban-preview-argv-probe-network",
	image: "alpine",
	labels: {
		workspaceId: "a1b2c3d4e5f6",
		taskId: "aaaaa11111",
		generationId: "b3c4d5e6f7a8b9c0d1e2f3a4b5c6d7e8",
		ownershipToken: TOKEN,
	},
	mounts: [
		{ source: "/tmp", target: "/srv/preview", access: "read" },
		{ source: "/tmp", target: "/srv/preview/tmp", access: "write" },
	],
	envFile: "/tmp/kanban-preview-argv-probe.env",
	workdir: "/srv/preview",
	containerHome: "/home/preview",
	internalPort: 5174,
	limits: { cpus: 1.5, memoryMb: 1024, pids: 128 },
	stopGraceSeconds: 10,
	user: "1000:1000",
	// `--userns=keep-id` is podman-only, and the runner only sends it to podman.
	useUserNamespace: false,
	command: "node",
	args: ["--version"],
};

describe("preview engine argv against the installed docker CLI", () => {
	it("probes the docker version with a template docker answers", (context) => {
		// The regression this exists for: `{{.Version}}` is podman's field, and docker's
		// `system.versionInfo` has no such field, so the probe answered empty and every
		// docker host was reported as having no usable engine. `version` is evaluated
		// client-side, so this needs no daemon.
		const { command, args } = buildEngineVersionCommand("docker");
		expect(command).toBe("docker");
		expect(args).toEqual(["version", "--format", "{{.Client.Version}}"]);
		if (docker === null) {
			// Visible skip: the CLI half of this suite needs the docker CLI.
			context.skip();
			return;
		}
		const probed = runDocker(args);
		expectParseAccepted("docker version", probed.stderr, probed.stdout);
		// The client version prints even when this host's socket is unreachable, which
		// is what proves the template evaluates. (A reachable daemon is required for the
		// exit status, and the probe itself does require exit 0.)
		expect(probed.stdout.trim()).toMatch(/^\d+\.\d+/);

		// Control: the podman template must not yield a usable version on docker —
		// either an error (older CLIs: `can't evaluate field Version`) or an empty line,
		// both of which made `probeEngine` report no engine on every docker host.
		const wrong = runDocker(["version", "--format", "{{.Version}}"]);
		const usable = wrong.status === 0 && /^\d+\.\d+/.test(wrong.stdout.trim());
		expect(usable, wrong.stderr.trim().split("\n")[0] ?? "").toBe(false);
	});

	it("generates docker argv the CLI's own parser accepts", (context) => {
		if (docker === null) {
			context.skip();
			return;
		}
		const cases: Array<{ label: string; args: string[] }> = [
			{ label: "engine version", args: buildEngineVersionCommand("docker").args },
			{ label: "rootless probe", args: buildEngineRootlessProbeCommand("docker").args },
			{
				label: "network list",
				// The reported bug: `network ls --all` is `unknown flag: --all` on both
				// engines, which made every release return `released: false`.
				args: (() => {
					const { args } = buildNetworkListCommand("docker", TOKEN);
					expect(args).not.toContain("--all");
					return args;
				})(),
			},
			{ label: "network remove", args: buildNetworkRemoveCommand("docker", "kanban-preview-argv-probe").args },
			{ label: "container list", args: buildContainerListByTokenCommand("docker", TOKEN).args },
			{ label: "follow logs", args: buildContainerFollowLogsCommand("docker", PROBE_CONTAINER).args },
			{ label: "tail logs", args: buildContainerLogsCommand("docker", PROBE_CONTAINER, 50).args },
			{ label: "inspect state", args: buildContainerInspectStateCommand("docker", PROBE_CONTAINER).args },
			{ label: "inspect labels", args: buildContainerInspectLabelCommand("docker", PROBE_CONTAINER).args },
			{ label: "stop", args: buildContainerStopCommand("docker", PROBE_CONTAINER, 10).args },
			{ label: "remove", args: buildContainerRemoveCommand("docker", PROBE_CONTAINER).args },
			{
				label: "probe exec",
				args: buildContainerProbeCommand("docker", PROBE_CONTAINER, buildPreviewProbeUrl(5174, "/")).args,
			},
			{ label: "create", args: buildContainerCreateCommand("docker", createInput).args },
			{
				// The reported bug: `--type` is a flag of the top-level `inspect`, not of `volume
				// inspect`, and both engines answer it with `unknown flag` — which broke the
				// create-then-explain that accepts an existing retained volume and failed the second
				// launch of every task with retained data.
				label: "volume inspect",
				args: buildVolumeInspectCommand("docker", PROBE_VOLUME).args,
			},
			{ label: "volume list", args: buildVolumeListByTokenCommand("docker", TOKEN).args },
			{ label: "volume remove", args: buildVolumeRemoveCommand("docker", PROBE_VOLUME).args },
			{
				// An invalid volume name: the daemon refuses it, so nothing is created even on a
				// reachable daemon, and the label/mount argv still parses.
				label: "volume create",
				args: buildVolumeCreateCommand("docker", {
					name: PROBE_VOLUME_NAME,
					labels: createInput.labels,
					retained: true,
				}).args,
			},
			{
				// The whole ER-05 sidecar flag set: network alias, the entrypoint capability set,
				// and the volume mount. The container name is invalid, so it cannot succeed.
				label: "service create",
				args: buildServiceCreateCommand("docker", {
					containerName: PROBE_CONTAINER_NAME,
					networkName: "kanban-preview-argv-probe-network",
					networkAlias: "db",
					image: "postgres:16",
					labels: createInput.labels,
					volumeName: PROBE_VOLUME,
					volumeMountPath: "/var/lib/postgresql/data",
					envFile: "/dev/null",
					containerHome: "/home/preview",
					limits: { cpus: 1, memoryMb: 512, pids: 64 },
					stopGraceSeconds: 10,
					command: "",
					args: [],
				}).args,
			},
			{
				// Flags are parsed before the driver is resolved, so an impossible driver
				// exercises the whole flag set without leaving a network behind.
				label: "network create",
				args: [
					...buildNetworkCreateCommand("docker", "kanban-preview-argv-probe", createInput.labels).args,
					"--driver",
					"not-a-real-driver",
				],
			},
		];
		for (const entry of cases) {
			const probed = runDocker(entry.args);
			expectParseAccepted(`docker ${entry.args.slice(0, 3).join(" ")}`, probed.stderr, probed.stdout);
			// The mutating cases are built to fail (invalid container name, impossible
			// network driver). If one ever succeeded on a reachable daemon, take it back
			// instead of leaving engine state behind.
			if (probed.status === 0) {
				if (entry.label === "create" || entry.label === "service create") {
					runDocker(["rm", "--force", PROBE_CONTAINER_NAME]);
				}
				if (entry.label === "network create") {
					runDocker(["network", "remove", "kanban-preview-argv-probe"]);
				}
				if (entry.label === "volume create") {
					runDocker(["volume", "rm", PROBE_VOLUME_NAME]);
				}
			}
		}
	}, 60_000);

	it("detects a rejected flag rather than passing on any engine error", (context) => {
		// The control for the suite above: `network ls --all` is the exact bug that
		// shipped, and it must be reported as a parse failure here — otherwise a green
		// row would only prove the probe is blind.
		if (docker === null) {
			context.skip();
			return;
		}
		const probed = runDocker(["network", "ls", "--all"]);
		expect(probed.status).not.toBe(0);
		expect(probed.stderr.toLowerCase()).toContain("unknown flag");
		const text = `${probed.stderr}\n${probed.stdout}`.toLowerCase();
		expect(PARSE_FAILURES.some((failure) => text.includes(failure.toLowerCase()))).toBe(true);
	}, 60_000);
});
