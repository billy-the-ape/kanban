// ER-01: the first Linux preview runner — a rootless container engine.
//
// Supported runner: `podman` (preferred, rootless by construction) or `docker`
// (rootless dockerd / rootlesskit). The engine CLI is invoked directly with no
// shell, and everything the container may see comes from the mount plan, so:
//
// * the host home directory, `~/.ssh`, cloud credentials, and the engine's own
//   socket are never mounted;
// * sibling task worktrees are unreachable — the only bind sources are paths
//   inside this task's worktree, and Kanban is the only writer of those mounts;
// * the container sits on its own `--internal` network with no published port,
//   so it cannot open the Kanban control plane, and every preview on the host can
//   bind the same internal port at the same time;
// * privileged work (network create/remove, container create/remove) stays in
//   this supervisor process: the container itself has all capabilities dropped,
//   `no-new-privileges`, and a read-only root filesystem.
//
// In-worktree writes: the worktree is mounted read-only, so a dev server that
// writes into its own source tree needs those paths declared as `writablePaths`
// in the project profile (`.next`, `tmp`, `storage`, ...). They are granted
// individually and only after the mount policy proves they resolve inside the
// task worktree and contain no symlink out of it. An undeclared write fails with
// `Read-only file system` in the preview log, which is the intended signal to
// declare the path — never a fallback to a writable worktree root.
import { spawn } from "node:child_process";
import { constants, type FileHandle, mkdir, open, readdir, rm, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";

import {
	buildContainerCreateCommand,
	buildContainerFollowLogsCommand,
	buildContainerInspectStateCommand,
	buildContainerListByTokenCommand,
	buildContainerLogsCommand,
	buildContainerProbeCommand,
	buildContainerRemoveCommand,
	buildContainerStartCommand,
	buildContainerStopCommand,
	buildContainerWaitCommand,
	buildEngineRootlessProbeCommand,
	buildEngineVersionCommand,
	buildNetworkCreateCommand,
	buildNetworkListCommand,
	buildNetworkRemoveCommand,
	buildPreviewProbeUrl,
	isRootlessEngineAnswer,
	type PreviewContainerEngine,
	type PreviewEngineCommand,
	parseContainerStateLine,
	parseIdNameStateLines,
	parseNetworkNames,
} from "./preview-container-argv";
import type { PreviewOwnershipRecord } from "./preview-ownership";
import { getPreviewStatePath } from "./preview-ownership";
import {
	PREVIEW_CONTAINER_PREFIX,
	PREVIEW_NETWORK_PREFIX,
	type PreviewAvailability,
	type PreviewCommandInput,
	type PreviewCommandResult,
	type PreviewLaunchEvents,
	type PreviewLaunchRequest,
	type PreviewOrphanOutcome,
	type PreviewProbeResult,
	type PreviewReleaseResult,
	type PreviewRunner,
	type PreviewStartedHandle,
} from "./preview-runner";

const ENGINE_COMMAND_TIMEOUT_MS = 15_000;
const ENGINE_PROBE_TIMEOUT_MS = 10_000;
/**
 * `create` is not a cheap call on either engine: when the image is not cached locally
 * both docker and podman pull it as part of `create`, and a typical Node or Python dev
 * image takes well over the 15 s budget every other engine command gets. A cold first
 * launch would then always die as "creating the preview container failed: exit code
 * null" with the CLI SIGKILLed mid-pull, so `create` gets a pull-sized budget.
 */
const ENGINE_CREATE_TIMEOUT_MS = 10 * 60_000;
/** Dev servers get a real shutdown window before the engine escalates to SIGKILL. */
const DEFAULT_STOP_GRACE_SECONDS = 10;
const MAX_COMMAND_OUTPUT_BYTES = 512_000;
/** An env file only lives between `create` and the engine reading it. */
const STALE_ENV_FILE_MAX_AGE_MS = 15 * 60 * 1000;

export interface PreviewAttachedInput {
	command: string;
	args: string[];
	env: Record<string, string>;
	signal: AbortSignal;
	/** Fired per output line for `logs --follow`. */
	onLine: (line: string) => void;
	/** Fired once when the attached command ends (used by `wait`). */
	onClose: (exitCode: number | null) => void;
}

/** Long-lived engine invocations (`logs --follow`, `wait`), killed by the signal. */
export type PreviewAttachedRunner = (input: PreviewAttachedInput) => void;

export interface PreviewEnvFileHandle {
	path: string;
	dispose: () => Promise<void>;
}

export type PreviewEnvFileWriter = (env: Record<string, string>, generationId: string) => Promise<PreviewEnvFileHandle>;

export interface PreviewContainerRunnerOptions {
	/** `auto` prefers rootless podman and falls back to docker. */
	engine?: PreviewContainerEngine | "auto";
	runCommand?: (input: PreviewCommandInput) => Promise<PreviewCommandResult>;
	openAttached?: PreviewAttachedRunner;
	writeEnvFile?: PreviewEnvFileWriter;
	now?: () => number;
	stopGraceSeconds?: number;
	/** `uid:gid` the dev server runs as; defaults to the caller's. */
	user?: string;
}

/** Minimal environment for the engine CLI itself (rootless config lives in HOME). */
export function buildEngineCommandEnv(env: NodeJS.ProcessEnv = process.env): Record<string, string> {
	const uid = typeof process.getuid === "function" ? process.getuid() : 1000;
	const builder: Record<string, string> = {
		PATH: env.PATH ?? "/usr/local/bin:/usr/bin:/bin",
		HOME: env.HOME ?? homedir(),
	};
	const runtimeDir = env.XDG_RUNTIME_DIR ?? (uid >= 0 ? `/run/user/${uid}` : undefined);
	if (runtimeDir) {
		builder.XDG_RUNTIME_DIR = runtimeDir;
	}
	if (env.XDG_CONFIG_HOME) {
		builder.XDG_CONFIG_HOME = env.XDG_CONFIG_HOME;
	}
	if (env.CONTAINER_HOST) {
		builder.CONTAINER_HOST = env.CONTAINER_HOST;
	}
	if (env.DOCKER_HOST) {
		builder.DOCKER_HOST = env.DOCKER_HOST;
	}
	return builder;
}

export async function runEngineCommand(input: {
	command: string;
	args: string[];
	env: Record<string, string>;
	timeoutMs: number;
	signal?: AbortSignal;
}): Promise<PreviewCommandResult> {
	return await new Promise((resolve) => {
		// An already-cancelled launch must not touch the engine at all: `create` would start an
		// image pull whose result nobody is waiting for.
		if (input.signal?.aborted) {
			resolve({
				exitCode: null,
				stdout: "",
				stderr: "",
				error: "The engine command was cancelled before it started.",
				timedOut: false,
			});
			return;
		}
		let child: ReturnType<typeof spawn>;
		try {
			child = spawn(input.command, input.args, {
				env: input.env,
				stdio: ["ignore", "pipe", "pipe"],
				shell: false,
				windowsHide: true,
			});
		} catch (error) {
			resolve({
				exitCode: null,
				stdout: "",
				stderr: "",
				error: error instanceof Error ? error.message : String(error),
				timedOut: false,
			});
			return;
		}
		let stdout = "";
		let stderr = "";
		let timedOut = false;
		let cancelled = false;
		const timer = setTimeout(() => {
			timedOut = true;
			child.kill("SIGKILL");
		}, input.timeoutMs);
		const cancel = (): void => {
			cancelled = true;
			child.kill("SIGKILL");
		};
		if (input.signal) {
			input.signal.addEventListener("abort", cancel, { once: true });
		}
		child.stdout?.setEncoding("utf8");
		child.stderr?.setEncoding("utf8");
		child.stdout?.on("data", (chunk: string) => {
			if (stdout.length < MAX_COMMAND_OUTPUT_BYTES) {
				stdout += chunk;
			}
		});
		child.stderr?.on("data", (chunk: string) => {
			if (stderr.length < MAX_COMMAND_OUTPUT_BYTES) {
				stderr += chunk;
			}
		});
		child.on("error", (error) => {
			clearTimeout(timer);
			resolve({ exitCode: null, stdout, stderr, error: error.message, timedOut: false });
		});
		child.on("close", (code) => {
			clearTimeout(timer);
			input.signal?.removeEventListener("abort", cancel);
			// A cancelled child is neither a timeout nor an engine failure; the caller owns the
			// signal and turns it into a cancellation.
			resolve(
				cancelled
					? {
							exitCode: null,
							stdout,
							stderr,
							error: "The engine command was cancelled by Kanban.",
							timedOut: false,
						}
					: { exitCode: code, stdout, stderr, error: null, timedOut },
			);
		});
	});
}

export function openEngineAttached(input: PreviewAttachedInput): void {
	let child: ReturnType<typeof spawn>;
	try {
		child = spawn(input.command, input.args, {
			env: input.env,
			stdio: ["ignore", "pipe", "pipe"],
			shell: false,
			windowsHide: true,
		});
	} catch (error) {
		input.onLine(`kanban preview runner: ${error instanceof Error ? error.message : String(error)}`);
		input.onClose(null);
		return;
	}
	let buffer = "";
	const emit = (chunk: string): void => {
		buffer += chunk;
		const lines = buffer.split("\n");
		buffer = lines.pop() ?? "";
		for (const line of lines) {
			if (line.trim().length > 0) {
				input.onLine(line);
			}
		}
	};
	child.stdout?.setEncoding("utf8");
	child.stderr?.setEncoding("utf8");
	child.stdout?.on("data", (chunk: string) => emit(chunk));
	child.stderr?.on("data", (chunk: string) => emit(chunk));
	child.on("error", (error) => {
		input.onLine(`kanban preview runner: ${error.message}`);
	});
	child.on("close", (code) => {
		if (buffer.trim().length > 0) {
			input.onLine(buffer.trim());
		}
		input.onClose(code);
	});
	const kill = (): void => {
		child.kill("SIGKILL");
	};
	if (input.signal.aborted) {
		kill();
		return;
	}
	input.signal.addEventListener("abort", kill, { once: true });
}

function quoteEnvValue(value: string): string {
	// The engine's env-file parser takes `KEY=VALUE` literally; the only thing to
	// keep out is a newline, which would inject an extra variable.
	return value.replace(/[\r\n]+/g, " ");
}

export function buildPreviewEnvFileContent(env: Record<string, string>): string {
	return `${Object.entries(env)
		.map(([key, value]) => `${key}=${quoteEnvValue(value)}`)
		.join("\n")}\n`;
}

/**
 * Resolved secrets must not appear in argv (`ps` and engine inspect both show
 * it), so they are written to a private file the engine reads during `create`
 * and Kanban deletes as soon as the container exists.
 */
export async function writePreviewEnvFile(
	env: Record<string, string>,
	generationId: string,
): Promise<PreviewEnvFileHandle> {
	const dir = join(getPreviewStatePath(), "env");
	const path = join(dir, `${generationId}.env`);
	// The state directory does not exist until the first launch ever, and `open`
	// with O_CREAT does not create parents: without this the first preview on a
	// fresh install fails before the engine is asked for anything.
	await mkdir(dir, { recursive: true, mode: 0o700 });
	const handle: FileHandle = await open(path, constants.O_CREAT | constants.O_TRUNC | constants.O_WRONLY, 0o600);
	// From this line the file holds plaintext secrets, so a failed write has to remove it. ENOSPC or
	// EIO leaves a partial file behind; the caller only receives an error, so no `dispose` runs, the
	// engine never read it, and startup's sweep only clears entries *older than a launch* - which
	// never arrives for a task whose launch just failed. Closing before the removal also keeps the
	// descriptor from leaking, which a retrying launcher would turn into fd exhaustion on top of the
	// secrets left on disk.
	try {
		await handle.writeFile(buildPreviewEnvFileContent(env), "utf8");
	} catch (error) {
		await handle.close().catch(() => undefined);
		await rm(path, { force: true }).catch(() => undefined);
		throw error;
	}
	await handle.close();
	return {
		path,
		dispose: async () => {
			await rm(path, { force: true });
		},
	};
}

function singleLine(stdout: string): string {
	return stdout.split("\n")[0]?.trim() ?? "";
}

function commandFailure(result: PreviewCommandResult, action: string): string {
	// A timed-out command has neither stderr nor an exit code, and "exit code null" told
	// an operator nothing about a pull that was killed mid-flight.
	if (result.timedOut) {
		return `${action} failed: the engine command timed out before it finished`;
	}
	const detail = result.stderr.trim() || result.stdout.trim() || result.error || `exit code ${result.exitCode}`;
	return `${action} failed: ${detail}`;
}

/**
 * Whether the engine said *this named object* is absent. Only for commands that name a
 * specific object (`stop`, `rm`, `network remove`): a listing scoped by label reports
 * absence as an empty result on exit 0, and a failed listing tells us nothing, so
 * applying this there could report a release that never happened.
 */
function isNotFoundFailure(result: PreviewCommandResult): boolean {
	// Message text only. Podman and docker both exit 125 for *any* failure of the
	// command itself — `network remove` on a network that still has a container, a
	// broken rootless runtime, a bad flag — so the code proves nothing about the
	// object being absent, and reading it that way would report a release that never
	// happened and let the caller delete the ownership record over live objects.
	const text = `${result.stderr} ${result.stdout}`.toLowerCase();
	return text.includes("no such") || text.includes("not found") || text.includes("does not exist");
}

/**
 * The engine command was killed because the caller cancelled the launch. Reported as a plain
 * error: the caller owns the abort signal, so it — not the runner — decides whether an aborted
 * launch is a cancellation or a failure (`runLaunch` in the service).
 */
function launchCancelled(): Error {
	return new Error("The preview launch was cancelled while the engine was preparing the container.");
}

/**
 * The engine a record names, when this build recognises it. Anything else — an older record with
 * no engine, or a runner id that is not an engine — is `null`, meaning "unknown", never "absent".
 */
function recordedEngine(value: string | null | undefined): PreviewContainerEngine | null {
	return value === "podman" || value === "docker" ? value : null;
}

export class PreviewContainerRunner implements PreviewRunner {
	readonly id = "container";
	readonly displayName = "Linux rootless container runner";

	private readonly engineChoice: PreviewContainerEngine | "auto";
	private readonly runCommand: NonNullable<PreviewContainerRunnerOptions["runCommand"]>;
	private readonly openAttached: PreviewAttachedRunner;
	private readonly writeEnvFile: PreviewEnvFileWriter;
	private readonly now: () => number;
	private readonly stopGraceSeconds: number;
	private readonly user: string;
	private resolvedEngine: PreviewContainerEngine | null;

	constructor(options: PreviewContainerRunnerOptions = {}) {
		this.engineChoice = options.engine ?? "auto";
		this.runCommand = options.runCommand ?? runEngineCommand;
		this.openAttached = options.openAttached ?? openEngineAttached;
		this.writeEnvFile = options.writeEnvFile ?? writePreviewEnvFile;
		this.now = options.now ?? (() => Date.now());
		this.stopGraceSeconds = options.stopGraceSeconds ?? DEFAULT_STOP_GRACE_SECONDS;
		this.user =
			options.user ??
			(typeof process.getuid === "function" && typeof process.getgid === "function"
				? `${process.getuid()}:${process.getgid()}`
				: "1000:1000");
		this.resolvedEngine = options.engine && options.engine !== "auto" ? options.engine : null;
	}

	get engine(): PreviewContainerEngine | null {
		return this.resolvedEngine;
	}

	/** Written into every ownership record, so cleanup can ask this engine again later. */
	get engineName(): string | null {
		return this.resolvedEngine;
	}

	/**
	 * Which engine to ask for a generation's objects.
	 *
	 * A record that names an engine is asked for *that* engine even when this process would have
	 * chosen the other one: an empty `ps --filter label=...` from docker says nothing about a
	 * container podman still holds, and an empty listing is exactly what `release` reads as
	 * "proven absent" — which then lets the caller delete the ownership record and the task's
	 * worktree underneath a live container. An engine that cannot be driven now is a blocker, not
	 * silence. Only a record that names no engine (written before this existed) falls back to this
	 * process's choice.
	 */
	private async engineForOwnership(
		recorded: string | null | undefined,
	): Promise<{ ok: true; engine: PreviewContainerEngine } | { ok: false; reason: string }> {
		const named = recordedEngine(recorded);
		if (named === null) {
			if (this.resolvedEngine) {
				return { ok: true, engine: this.resolvedEngine };
			}
			return {
				ok: false,
				reason:
					"The ownership record names no engine and this process has not probed one, so no engine can be asked whether the objects are gone.",
			};
		}
		if (named === this.resolvedEngine) {
			return { ok: true, engine: named };
		}
		// Probing does not change this process's choice for the next launch: the objects this
		// record describes belong to `named`, whoever `auto` would pick tomorrow.
		const availability = await this.probeEngine(named);
		if (!availability.ok) {
			return {
				ok: false,
				reason: `The record was written by ${named}, which this host cannot drive now (${availability.reason ?? "unavailable"}); asking ${this.resolvedEngine ?? "the engine chosen now"} cannot prove those objects absent.`,
			};
		}
		return { ok: true, engine: named };
	}

	/**
	 * Engines to consult for one orphan record. A record that names an engine narrows the scan to
	 * that engine; a record that names none must be looked for on every engine this host offers,
	 * and an engine that cannot be probed is reported as unasked — an object it might be holding
	 * has not been proven absent.
	 */
	private async enginesForOrphanScan(recorded: string | null | undefined): Promise<{
		usable: PreviewContainerEngine[];
		unusable: string[];
	}> {
		const named = recordedEngine(recorded);
		const candidates: PreviewContainerEngine[] = named
			? [named]
			: this.engineChoice === "auto"
				? ["podman", "docker"]
				: [this.engineChoice];
		const usable: PreviewContainerEngine[] = [];
		const unusable: string[] = [];
		for (const candidate of candidates) {
			const availability = await this.probeEngine(candidate);
			if (availability.ok) {
				usable.push(candidate);
			} else {
				unusable.push(`${candidate}: ${availability.reason ?? "unavailable"}`);
			}
		}
		return { usable, unusable };
	}

	private get env(): Record<string, string> {
		return buildEngineCommandEnv();
	}

	private requireEngine(): PreviewContainerEngine {
		if (!this.resolvedEngine) {
			throw new Error("No container engine has been probed yet; check preview availability first.");
		}
		return this.resolvedEngine;
	}

	private async probeEngine(engine: PreviewContainerEngine): Promise<PreviewAvailability> {
		const version = await this.runCommand({
			...buildEngineVersionCommand(engine),
			env: this.env,
			timeoutMs: ENGINE_COMMAND_TIMEOUT_MS,
		});
		if (version.error !== null || version.exitCode !== 0) {
			return {
				ok: false,
				reason: version.stderr.trim() || version.error || `${engine} is not usable`,
				engineVersion: null,
			};
		}
		const engineVersion = singleLine(version.stdout);
		const rootless = await this.runCommand({
			...buildEngineRootlessProbeCommand(engine),
			env: this.env,
			timeoutMs: ENGINE_COMMAND_TIMEOUT_MS,
		});
		if (isRootlessEngineAnswer(engine, rootless.stdout)) {
			return { ok: true, reason: null, engineVersion };
		}
		return {
			ok: true,
			reason:
				rootless.error !== null || rootless.exitCode !== 0
					? `${engine} answered but could not confirm a rootless engine.`
					: `${engine} answered but did not report a rootless engine; the documented pilot runs rootless.`,
			engineVersion,
		};
	}

	async inspectAvailability(): Promise<PreviewAvailability> {
		if (this.resolvedEngine) {
			return await this.probeEngine(this.resolvedEngine);
		}
		const candidates: PreviewContainerEngine[] =
			this.engineChoice === "auto" ? ["podman", "docker"] : [this.engineChoice];
		const failures: string[] = [];
		for (const candidate of candidates) {
			const availability = await this.probeEngine(candidate);
			if (availability.ok) {
				this.resolvedEngine = candidate;
				return availability;
			}
			failures.push(`${candidate}: ${availability.reason ?? "unavailable"}`);
		}
		return {
			ok: false,
			reason: `No usable container engine (${failures.join("; ")}). Preview launch is unavailable on this host.`,
		};
	}

	async launch(request: PreviewLaunchRequest, events: PreviewLaunchEvents): Promise<PreviewStartedHandle> {
		const engine = this.requireEngine();
		const labels = {
			workspaceId: request.scope.workspaceId,
			taskId: request.scope.taskId,
			generationId: request.generationId,
			ownershipToken: request.ownershipToken,
			// Forensic only (see `PREVIEW_LABEL_ENGINE`): the record, not the label, is what tells
			// a later cleanup which engine to ask.
			engine,
		};
		const directory =
			request.profile.directory === "."
				? request.containerWorktreeRoot
				: `${request.containerWorktreeRoot}/${request.profile.directory}`;
		const containerHome = "/home/preview";

		if (events.signal.aborted) {
			// Stop, a worktree delete, project removal and shutdown all wait behind this call, so
			// a cancellation that arrives before the first engine command must not create anything.
			throw launchCancelled();
		}
		const network = await this.runCommand({
			...buildNetworkCreateCommand(engine, request.networkName, labels),
			env: this.env,
			timeoutMs: ENGINE_COMMAND_TIMEOUT_MS,
			signal: events.signal,
		});
		if (events.signal.aborted) {
			// A cancelled `network create` leaves at most the network, which the caller's label-based
			// release removes. Reading its output as a failure would blame the profile instead.
			throw launchCancelled();
		}
		if (network.error !== null || network.exitCode !== 0) {
			throw new Error(commandFailure(network, `creating private network ${request.networkName}`));
		}

		let envFile: PreviewEnvFileHandle;
		try {
			envFile = await this.writeEnvFile(request.env, request.generationId);
		} catch (error) {
			await this.runCommand({
				...buildNetworkRemoveCommand(engine, request.networkName),
				env: this.env,
				timeoutMs: ENGINE_COMMAND_TIMEOUT_MS,
			});
			throw error;
		}
		// From here the resolved secrets are on disk, and every exit path - including a
		// cancellation - must dispose the file. This `try` deliberately covers the abort check
		// below it as well as `create`: an earlier version of this code checked the signal between
		// the write and the `try`, so a Stop landing in that window threw past the `finally` and
		// left the secrets file in the state directory until the next startup's cleanup.
		let containerId = "";
		try {
			if (events.signal.aborted) {
				throw launchCancelled();
			}
			const created = await this.runCommand({
				...buildContainerCreateCommand(engine, {
					containerName: request.containerName,
					networkName: request.networkName,
					image: request.image,
					labels,
					mounts: request.mounts,
					envFile: envFile.path,
					workdir: directory,
					containerHome,
					internalPort: request.internalPort,
					limits: request.limits,
					stopGraceSeconds: this.stopGraceSeconds,
					user: this.user,
					useUserNamespace: engine === "podman",
					command: request.profile.command,
					args: request.profile.args,
				}),
				env: this.env,
				timeoutMs: ENGINE_CREATE_TIMEOUT_MS,
				// `create` is where the image pull happens, and it is the one engine command whose
				// budget is measured in minutes. Without the signal it would run to completion (or be
				// SIGKILLed at 10 minutes) while Stop, a worktree delete, project removal and
				// shutdown waited behind the task's lifecycle chain.
				signal: events.signal,
			});
			if (events.signal.aborted) {
				throw launchCancelled();
			}
			if (created.error !== null || created.exitCode !== 0) {
				throw new Error(commandFailure(created, "creating the preview container"));
			}
			containerId = singleLine(created.stdout);
			if (containerId.length === 0) {
				throw new Error("The engine created no container to track.");
			}
		} finally {
			await envFile.dispose().catch(() => undefined);
		}

		// Attached before `start` so the first lines of output are never missed. The log
		// stream tolerates a container that has not run yet; the exit waiter must not.
		this.attachLogs(engine, containerId, events);

		if (events.signal.aborted) {
			throw launchCancelled();
		}
		const started = await this.runCommand({
			...buildContainerStartCommand(engine, containerId),
			env: this.env,
			timeoutMs: ENGINE_COMMAND_TIMEOUT_MS,
			signal: events.signal,
		});
		if (events.signal.aborted) {
			throw launchCancelled();
		}
		const handle: PreviewStartedHandle = {
			generationId: request.generationId,
			ownershipToken: request.ownershipToken,
			backendId: containerId,
			containerName: request.containerName,
			networkName: request.networkName,
			image: request.image,
			internalPort: request.internalPort,
			startedAt: this.now(),
			// ER-02: the container keeps the dev server on a `--internal` network with
			// no host listener — that isolation is the feature — so this runner has no
			// host-side endpoint to record. The gateway reports the preview as having no
			// gateway-reachable endpoint (see docs/runtime/preview-environments.md for
			// the per-deployment ingress options) instead of opening a host port.
			gatewayEndpoint: null,
		};
		if (started.error !== null || started.exitCode !== 0) {
			await this.release(handle);
			throw new Error(commandFailure(started, "starting the preview container"));
		}
		// Only now: docker's `wait` is satisfied by any container that is *not running*,
		// which a freshly created one already is, so a waiter attached before `start`
		// returned exit 0 at once and the generation died as "exited with code 0" before
		// readiness ever began (podman blocks, which is why the podman path hid it). An
		// exit between `start` and this attach is still caught: `wait` on a container that
		// has already stopped returns its exit code immediately. `--condition` is not the
		// fix — its accepted values differ between the engines.
		this.attachExitWaiter(engine, containerId, request, events);
		return handle;
	}

	private attachLogs(engine: PreviewContainerEngine, containerId: string, events: PreviewLaunchEvents): void {
		this.openAttached({
			...this.attachCommandParts(buildContainerFollowLogsCommand(engine, containerId)),
			signal: events.signal,
			onLine: (line) => {
				if (!events.signal.aborted) {
					events.onLog(line);
				}
			},
			onClose: () => {
				// `wait` reports the process ending, not the log stream.
			},
		});
	}

	private attachExitWaiter(
		engine: PreviewContainerEngine,
		containerId: string,
		request: PreviewLaunchRequest,
		events: PreviewLaunchEvents,
	): void {
		this.openAttached({
			...this.attachCommandParts(buildContainerWaitCommand(engine, containerId)),
			signal: events.signal,
			onLine: () => {
				// The wait command carries no useful output.
			},
			onClose: () => {
				if (events.signal.aborted) {
					return;
				}
				void (async () => {
					const state = await this.runCommand({
						...buildContainerInspectStateCommand(engine, containerId),
						env: this.env,
						timeoutMs: ENGINE_PROBE_TIMEOUT_MS,
					});
					const parsed = parseContainerStateLine(state.stdout);
					events.onExit({
						generationId: request.generationId,
						reason: parsed.oomKilled
							? "was killed for exceeding its memory limit"
							: (parsed.engineError ?? `exited with code ${parsed.exitCode ?? "unknown"}`),
						exitCode: parsed.exitCode,
					});
				})().catch(() => undefined);
			},
		});
	}

	private attachCommandParts(cmd: PreviewEngineCommand): {
		command: string;
		args: string[];
		env: Record<string, string>;
	} {
		return { command: cmd.command, args: cmd.args, env: this.env };
	}

	/**
	 * Readiness is an HTTP request made *inside* the private network: the host is
	 * deliberately unable to reach the internal port.
	 */
	async probe(handle: PreviewStartedHandle, path: string): Promise<PreviewProbeResult> {
		const engine = this.requireEngine();
		const result = await this.runCommand({
			...buildContainerProbeCommand(engine, handle.backendId, buildPreviewProbeUrl(handle.internalPort, path)),
			env: this.env,
			timeoutMs: ENGINE_PROBE_TIMEOUT_MS,
		});
		if (result.error !== null) {
			return { ok: false, status: null, error: result.error };
		}
		const status = Number.parseInt(singleLine(result.stdout), 10);
		if (result.exitCode === 0 && Number.isFinite(status)) {
			// Any HTTP response means the dev server is listening. A 500 from a
			// half-started app is still "listening" for ER-01; ER-03 shows the page.
			return { ok: true, status, error: null };
		}
		return { ok: false, status: null, error: result.stderr.trim() || "no HTTP response yet" };
	}

	async readLogs(handle: PreviewStartedHandle, limitLines: number): Promise<{ lines: string[]; truncated: boolean }> {
		const engine = this.requireEngine();
		const result = await this.runCommand({
			...buildContainerLogsCommand(engine, handle.backendId, limitLines),
			env: this.env,
			timeoutMs: ENGINE_PROBE_TIMEOUT_MS,
		});
		if (result.error !== null) {
			return { lines: [`kanban preview runner: ${result.error}`], truncated: false };
		}
		// The container has no TTY, so `docker logs`/`podman logs` write whatever the
		// process sent to its own stderr into the CLI's stderr. That is where build errors,
		// stack traces and the read-only-filesystem failures this PR's docs tell operators
		// to look for actually land, so dropping stderr meant the single class of failure a
		// preview exists to surface never reached `getTaskLogs`. Without a TTY the engines
		// give the two streams no shared clock, so stdout is emitted first and stderr
		// after: recent stderr dominates the tail, which is the half an operator reads.
		// (`--timestamps` could restore the interleaving, but podman's support for that
		// spelling is not verifiable from this host, and a log read that fails because of a
		// flag is worse than one whose order is approximate.)
		const all = [...result.stdout.split("\n"), ...result.stderr.split("\n")].filter((line) => line.trim().length > 0);
		const truncated = all.length > limitLines;
		return { lines: truncated ? all.slice(all.length - limitLines) : all, truncated };
	}

	/**
	 * Release exactly what this generation owns: the engine objects are found by
	 * their ownership label, never by the ids in memory alone, and a network is
	 * only removed when this feature named it.
	 */
	async release(handle: PreviewStartedHandle): Promise<PreviewReleaseResult> {
		// The engine recorded when the objects were created, not the one this process resolved.
		const chosen = await this.engineForOwnership(handle.engine);
		if (!chosen.ok) {
			return { released: false, reason: chosen.reason };
		}
		const engine = chosen.engine;
		const containers = await this.runCommand({
			...buildContainerListByTokenCommand(engine, handle.ownershipToken),
			env: this.env,
			timeoutMs: ENGINE_PROBE_TIMEOUT_MS,
		});
		// A listing is scoped by label, so absence is an *empty* result on exit 0. Any
		// non-zero exit means we could not look: `no such file or directory` is what a
		// missing engine socket says, and reading that as "nothing to release" would
		// delete the ownership record over a live container and network.
		if (containers.error !== null || containers.exitCode !== 0) {
			return { released: false, reason: commandFailure(containers, "listing preview containers") };
		}
		for (const entry of this.filterOwnedContainers(parseIdNameStateLines(containers.stdout))) {
			const stopped = await this.runCommand({
				...buildContainerStopCommand(engine, entry.id, this.stopGraceSeconds),
				env: this.env,
				timeoutMs: ENGINE_COMMAND_TIMEOUT_MS,
			});
			if ((stopped.error !== null || stopped.exitCode !== 0) && !isNotFoundFailure(stopped)) {
				return {
					released: false,
					reason: commandFailure(stopped, `stopping preview container ${entry.name || entry.id}`),
				};
			}
			// Stopping is not releasing: without `--rm` at create time the container
			// still exists, still holds the private network (which the engine then
			// refuses to remove), and still shows up in the operator's `ps`. A stopped
			// container is a leak the release lane owns.
			const removed = await this.runCommand({
				...buildContainerRemoveCommand(engine, entry.id),
				env: this.env,
				timeoutMs: ENGINE_COMMAND_TIMEOUT_MS,
			});
			if (removed.error !== null || (removed.exitCode !== 0 && !isNotFoundFailure(removed))) {
				return {
					released: false,
					reason: commandFailure(removed, `removing preview container ${entry.name || entry.id}`),
				};
			}
		}
		return await this.releaseNetworks(engine, handle);
	}

	private filterOwnedContainers(
		entries: ReadonlyArray<{ id: string; name: string; state: string }>,
	): Array<{ id: string; name: string; state: string }> {
		// Never touch a container this feature did not name, even if it carries our
		// label: a copied label proves nothing about ownership.
		return entries.filter((entry) => entry.name.startsWith(PREVIEW_CONTAINER_PREFIX));
	}

	private async releaseNetworks(
		engine: PreviewContainerEngine,
		handle: PreviewStartedHandle,
	): Promise<PreviewReleaseResult> {
		const listed = await this.runCommand({
			...buildNetworkListCommand(engine, handle.ownershipToken),
			env: this.env,
			timeoutMs: ENGINE_PROBE_TIMEOUT_MS,
		});
		// Same rule as the container listing: an engine that could not answer is not
		// evidence that no network carries this generation's label.
		if (listed.error !== null || listed.exitCode !== 0) {
			return { released: false, reason: commandFailure(listed, "listing preview networks") };
		}
		for (const name of parseNetworkNames(listed.stdout)) {
			if (!name.startsWith(PREVIEW_NETWORK_PREFIX)) {
				continue;
			}
			const removed = await this.runCommand({
				...buildNetworkRemoveCommand(engine, name),
				env: this.env,
				timeoutMs: ENGINE_COMMAND_TIMEOUT_MS,
			});
			if (removed.error !== null || (removed.exitCode !== 0 && !isNotFoundFailure(removed))) {
				return { released: false, reason: commandFailure(removed, `removing preview network ${name}`) };
			}
		}
		return { released: true, reason: null };
	}

	async reconcileOrphans(records: readonly PreviewOwnershipRecord[]): Promise<PreviewOrphanOutcome[]> {
		const outcomes: PreviewOrphanOutcome[] = [];
		for (const record of records) {
			if (record.ownershipToken.length < 8) {
				outcomes.push({
					ownershipId: record.ownershipId,
					action: "blocked",
					detail: "the ownership record carries no usable ownership token, so nothing can be proven owned.",
				});
				continue;
			}
			const engines = await this.enginesForOrphanScan(record.engine);
			if (engines.usable.length === 0) {
				outcomes.push({
					ownershipId: record.ownershipId,
					action: "blocked",
					detail: engines.unusable.join("; ") || "no container engine is usable on this host",
				});
				continue;
			}
			// One record may have to be released on the engine it names while a second record from
			// an older build is searched across both; absence is only proven where a scan was run.
			let blocked: string | null = null;
			let releasedContainers = 0;
			for (const engine of engines.usable) {
				const scan = await this.releaseOrphanGeneration(engine, record);
				releasedContainers += scan.containers;
				if (scan.blocked !== null) {
					blocked = scan.blocked;
					break;
				}
			}
			if (blocked) {
				outcomes.push({ ownershipId: record.ownershipId, action: "blocked", detail: blocked });
				continue;
			}
			if (releasedContainers === 0 && engines.unusable.length > 0) {
				// Nothing was found on the engines that answered, but an engine that could not be
				// driven may well be the one holding this generation, so this is unknown ownership
				// and the record must survive.
				outcomes.push({
					ownershipId: record.ownershipId,
					action: "blocked",
					detail: `no engine found this generation's objects, but ${engines.unusable.join(", ")} could not be asked, so their absence is not proven.`,
				});
				continue;
			}
			outcomes.push({
				ownershipId: record.ownershipId,
				action: releasedContainers > 0 ? "released" : "absent",
				detail:
					releasedContainers > 0
						? `released ${releasedContainers} leftover container(s) and their private network`
						: "no leftover engine object carries this generation's ownership label",
			});
		}
		return outcomes;
	}

	/**
	 * Release one orphan record's objects on one engine. A listing is only conclusive on exit 0
	 * (see `release`), and a network is only removed once nothing of ours is attached to it.
	 */
	private async releaseOrphanGeneration(
		engine: PreviewContainerEngine,
		record: PreviewOwnershipRecord,
	): Promise<{ blocked: string | null; containers: number }> {
		const listed = await this.runCommand({
			...buildContainerListByTokenCommand(engine, record.ownershipToken),
			env: this.env,
			timeoutMs: ENGINE_PROBE_TIMEOUT_MS,
		});
		if (listed.error !== null || listed.exitCode !== 0) {
			return { blocked: commandFailure(listed, "listing orphan preview containers"), containers: 0 };
		}
		const found = this.filterOwnedContainers(parseIdNameStateLines(listed.stdout));
		for (const entry of found) {
			const removed = await this.runCommand({
				...buildContainerRemoveCommand(engine, entry.id),
				env: this.env,
				timeoutMs: ENGINE_COMMAND_TIMEOUT_MS,
			});
			if (removed.error !== null || (removed.exitCode !== 0 && !isNotFoundFailure(removed))) {
				return {
					blocked: commandFailure(removed, `removing orphan preview container ${entry.name || entry.id}`),
					containers: 0,
				};
			}
		}
		const networks = await this.runCommand({
			...buildNetworkListCommand(engine, record.ownershipToken),
			env: this.env,
			timeoutMs: ENGINE_PROBE_TIMEOUT_MS,
		});
		// A listing that failed is not a listing that came back empty: reporting
		// "released"/"absent" here would drop the ownership record over a private network
		// that is still attached.
		if (networks.error !== null || networks.exitCode !== 0) {
			return { blocked: commandFailure(networks, "listing orphan preview networks"), containers: found.length };
		}
		for (const name of parseNetworkNames(networks.stdout)) {
			if (!name.startsWith(PREVIEW_NETWORK_PREFIX)) {
				continue;
			}
			const removed = await this.runCommand({
				...buildNetworkRemoveCommand(engine, name),
				env: this.env,
				timeoutMs: ENGINE_COMMAND_TIMEOUT_MS,
			});
			if (removed.error !== null || (removed.exitCode !== 0 && !isNotFoundFailure(removed))) {
				return {
					blocked: commandFailure(removed, `removing orphan preview network ${name}`),
					containers: found.length,
				};
			}
		}
		return { blocked: null, containers: found.length };
	}
}

export function createPreviewContainerRunner(options: PreviewContainerRunnerOptions = {}): PreviewContainerRunner {
	return new PreviewContainerRunner(options);
}

/**
 * A resolved-secret env file only exists between `create` and the engine reading
 * it, so anything older than a launch is the residue of a process that died
 * mid-launch. Startup removes those; nothing reads them afterwards.
 */
export async function cleanupStalePreviewEnvFiles(
	now = Date.now(),
	maxAgeMs = STALE_ENV_FILE_MAX_AGE_MS,
): Promise<number> {
	const dir = join(getPreviewStatePath(), "env");
	const names = await readdir(dir).catch(() => [] as string[]);
	let removed = 0;
	for (const name of names.filter((entry) => entry.endsWith(".env"))) {
		const path = join(dir, name);
		const info = await stat(path).catch(() => null);
		if (!info || now - info.mtimeMs < maxAgeMs) {
			continue;
		}
		await rm(path, { force: true }).catch(() => undefined);
		removed += 1;
	}
	return removed;
}
