// ER-01: container engine argv for the Linux preview runner.
//
// Every flag here exists for the deployment contract, so the flags are built in
// one pure module and asserted directly by tests:
//
// * private networking — each generation gets its own `--internal` network, so
//   two previews can bind the *same* internal port with separate contents, and
//   neither can reach the host, the Kanban control plane, or each other;
// * no published ports — nothing is added to a host listener, and no host port
//   is ever allocated or read;
// * least privilege — all capabilities dropped, no new privileges, a read-only
//   root filesystem with tmpfs only where a dev server must write, a pid cap so
//   a fork bomb cannot exhaust the host, a memory cap (swap pinned to the same
//   value so it cannot be traded for disk), and a cpu share;
// * ownership proof — the per-generation token is written as an engine label on
//   both the container and the network, which is how cleanup and startup
//   reconciliation prove an object is Kanban's without a PID or a port;
// * bounded engine-side logs — the engine's own log rotation is capped, since
//   an unbounded dev-server log is a disk-full bug on the host.
import {
	PREVIEW_LABEL_DATA_RETAINED,
	PREVIEW_LABEL_ENGINE,
	PREVIEW_LABEL_GENERATION_ID,
	PREVIEW_LABEL_MANAGED_BY,
	PREVIEW_LABEL_TASK_ID,
	PREVIEW_LABEL_TOKEN,
	PREVIEW_LABEL_WORKSPACE_ID,
	PREVIEW_MANAGED_BY_VALUE,
	type PreviewResourceLimits,
} from "./preview-runner";

export type PreviewContainerEngine = "podman" | "docker";

export interface PreviewEngineCommand {
	command: string;
	args: string[];
}

interface PreviewLabelInput {
	workspaceId: string;
	taskId: string;
	generationId: string;
	ownershipToken: string;
	/** The engine writing the label. See `PREVIEW_LABEL_ENGINE`. */
	engine?: string;
}

export function buildPreviewLabels(input: PreviewLabelInput): string[] {
	return [
		`${PREVIEW_LABEL_MANAGED_BY}=${PREVIEW_MANAGED_BY_VALUE}`,
		`${PREVIEW_LABEL_WORKSPACE_ID}=${input.workspaceId}`,
		`${PREVIEW_LABEL_TASK_ID}=${input.taskId}`,
		`${PREVIEW_LABEL_GENERATION_ID}=${input.generationId}`,
		`${PREVIEW_LABEL_TOKEN}=${input.ownershipToken}`,
		// Written last and never filtered on: an engine cannot list another engine's objects, so
		// this label is forensic detail for the operator, not part of any absence proof.
		...(input.engine ? [`${PREVIEW_LABEL_ENGINE}=${input.engine}`] : []),
	];
}

function labelFlags(input: PreviewLabelInput): string[] {
	return buildPreviewLabels(input).flatMap((label) => ["--label", label]);
}

/**
 * Engine probe. Answers for a reachable daemon; fails fast when it is not.
 *
 * The version template is engine-specific and cannot be shared: podman answers
 * `.Version`, while docker's `system.versionInfo` has no such field and answers
 * `can't evaluate field Version` (or an empty line, which is just as fatal because
 * the probe reads the first line as the version). `{{.Client.Version}}` is docker's
 * own field. Each engine is probed with the template that engine documents rather
 * than with one that happens to work on the developer's machine.
 */
export function buildEngineVersionCommand(engine: PreviewContainerEngine): PreviewEngineCommand {
	return {
		command: engine,
		args: ["version", "--format", engine === "docker" ? "{{.Client.Version}}" : "{{.Version}}"],
	};
}

/**
 * Whether the engine answers as a rootless engine. Reported, not required: a
 * deployment that runs a root engine is still isolated per-container, but the
 * documented pilot runs rootless and the operator should know which they have.
 */
export function buildEngineRootlessProbeCommand(engine: PreviewContainerEngine): PreviewEngineCommand {
	// podman reports a boolean field; docker's `info` template has no such field
	// (`can't evaluate field Host in type system.dockerInfo`) and lists rootless among
	// its security options instead, so each engine is asked in the form it answers.
	return engine === "docker"
		? { command: engine, args: ["info", "--format", "{{.SecurityOptions}}"] }
		: { command: engine, args: ["info", "--format", "{{.Host.Security.Rootless}}"] };
}

/** Whether an engine's rootless-probe output says the daemon runs rootless. */
export function isRootlessEngineAnswer(engine: PreviewContainerEngine, stdout: string): boolean {
	return engine === "docker" ? /\brootless\b/i.test(stdout) : singleLine(stdout).toLowerCase() === "true";
}

function singleLine(stdout: string): string {
	return stdout.split("\n")[0]?.trim() ?? "";
}

export function buildNetworkCreateCommand(
	engine: PreviewContainerEngine,
	networkName: string,
	labels: PreviewLabelInput,
): PreviewEngineCommand {
	return {
		command: engine,
		args: [
			"network",
			"create",
			// `--internal` removes the default route: the preview has no egress,
			// so it cannot reach the host control plane or any sibling task.
			"--internal",
			"--ipv6=false",
			...labelFlags(labels),
			networkName,
		],
	};
}

export function buildNetworkRemoveCommand(engine: PreviewContainerEngine, networkName: string): PreviewEngineCommand {
	return { command: engine, args: ["network", "remove", networkName] };
}

// --- ER-05: volumes, sidecars, setup steps -----------------------------------

function labelFlagsWithExtra(labels: PreviewLabelInput, extraLabels: readonly string[] = []): string[] {
	return [...buildPreviewLabels(labels), ...extraLabels].flatMap((label) => ["--label", label]);
}

/**
 * A preview volume is named by Kanban and labelled like everything else, and only a name this
 * feature gave (`kanban-preview-vol-…`, checked by the caller) is ever removed: an engine host
 * usually holds other projects' volumes, and a mistaken `volume rm` destroys data no preview wrote.
 *
 * `retained` is recorded as a label rather than encoded in the name so the bulk lanes (project
 * cleanup, an explicit reset) can list exactly what a Stop was not allowed to remove.
 */
export function buildVolumeCreateCommand(
	engine: PreviewContainerEngine,
	input: { name: string; labels: PreviewLabelInput; retained: boolean },
): PreviewEngineCommand {
	return {
		command: engine,
		args: [
			"volume",
			"create",
			...labelFlagsWithExtra(input.labels, input.retained ? [`${PREVIEW_LABEL_DATA_RETAINED}=true`] : []),
			input.name,
		],
	};
}

export function buildVolumeRemoveCommand(engine: PreviewContainerEngine, volumeName: string): PreviewEngineCommand {
	return { command: engine, args: ["volume", "remove", volumeName] };
}

/**
 * Whether one named volume exists. A **retained** volume is created again on the launch after a
 * Stop, and that is the expected case rather than an error, so `create` failing with "volume already
 * exists" has to be told apart from a create that genuinely failed — and only this command proves
 * which one happened. Absence is answered by a non-zero exit and a non-zero exit is also what a dead
 * engine answers, so the caller must read the *wording* before concluding anything (see
 * `isNotFoundFailure` in the runner).
 *
 * No `--type`: that is a flag of the top-level `inspect` (`inspect --type volume`), not of
 * `volume inspect`, and both engines answer it with `unknown flag` — which would make this proof
 * impossible and fail the second launch of every task with retained data.
 */
export function buildVolumeInspectCommand(engine: PreviewContainerEngine, volumeName: string): PreviewEngineCommand {
	return { command: engine, args: ["volume", "inspect", "-f", "{{.Name}}", volumeName] };
}

/**
 * Volumes carrying one generation's ownership token. No `--no-trunc`: podman's `volume ls` has no
 * such flag (`unknown flag`, and a failed listing is *not* an empty one), and `{{.Name}}` needs no
 * truncation. Absence is an empty result on exit 0, so callers must check the exit code first.
 */
export function buildVolumeListByTokenCommand(
	engine: PreviewContainerEngine,
	ownershipToken: string,
): PreviewEngineCommand {
	return {
		command: engine,
		args: ["volume", "ls", "--filter", `label=${PREVIEW_LABEL_TOKEN}=${ownershipToken}`, "--format", "{{.Name}}"],
	};
}

/**
 * Retained volumes for one workspace, and optionally one task. This is the listing behind project
 * cleanup and **Reset data**, which have to reach data whose generation ended long ago and whose
 * ownership record may already be gone.
 */
export function buildRetainedVolumeListCommand(
	engine: PreviewContainerEngine,
	scope: { workspaceId: string; taskId?: string },
): PreviewEngineCommand {
	const filters = [
		"--filter",
		`label=${PREVIEW_LABEL_DATA_RETAINED}=true`,
		"--filter",
		`label=${PREVIEW_LABEL_WORKSPACE_ID}=${scope.workspaceId}`,
	];
	if (scope.taskId !== undefined) {
		filters.push("--filter", `label=${PREVIEW_LABEL_TASK_ID}=${scope.taskId}`);
	}
	return { command: engine, args: ["volume", "ls", ...filters, "--format", "{{.Name}}"] };
}

export interface PreviewServiceCreateInput {
	containerName: string;
	networkName: string;
	/**
	 * The name the app resolves the service by (its profile `id`). Docker and podman resolve
	 * user-defined-network names by container name *or network alias*, never by the container's own
	 * `--hostname` — and every service in a generation would share one hostname anyway. Without this
	 * alias the generated `<PREFIX>_HOST` would name something the network does not know.
	 */
	networkAlias: string;
	image: string;
	labels: PreviewLabelInput;
	volumeName: string | null;
	volumeMountPath: string | null;
	envFile: string;
	containerHome: string;
	limits: PreviewResourceLimits;
	stopGraceSeconds: number;
	command: string;
	args: string[];
}

/**
 * The sidecar container.
 *
 * It differs from the app container in exactly one way, and the difference is deliberate: a service
 * gets **no `--read-only` root**. A database image legitimately writes to its own filesystem (a
 * socket directory, a runtime config, an init step before the data volume is usable), and refusing
 * that would break the only supported service type for a guarantee that is worth less than the
 * equivalent one on the app container — which mounts the operator's worktree and must not be able to
 * write to it. Everything that carries isolation across the *host* boundary stays: the `--internal`
 * network, no published port, no cap, no new privileges, a pid cap, a pinned memory cap, and the
 * same bounded engine-side log rotation.
 *
 * There is no `--user` either: an image's entrypoint expects its own uid, and mapping Kanban's uid
 * into a Postgres container produces a data directory nobody can chown.
 */
export function buildServiceCreateCommand(
	engine: PreviewContainerEngine,
	input: PreviewServiceCreateInput,
): PreviewEngineCommand {
	const args: string[] = [
		"create",
		"--name",
		input.containerName,
		...labelFlagsWithExtra(input.labels),
		"--network",
		input.networkName,
		"--network-alias",
		input.networkAlias,
		// No `--publish`/`--expose`: like the app, a service is reachable only from inside the
		// generation network, so two tasks can each run `postgres:17` on 5432 at the same time and
		// neither is a host listener.
		"--hostname",
		"kanban-preview-service",
		"--env-file",
		input.envFile,
		"--tmpfs",
		"/tmp:rw,size=64m,nosuid,nodev",
		"--tmpfs",
		buildHomeTmpfsOption(input.containerHome, "0:0"),
		"--security-opt",
		"no-new-privileges",
		"--cap-drop",
		"ALL",
		// The entrypoint init set documented above: chown the data directory, then gosu/setpriv
		// down to the image's own uid. Dropping these is what makes a database service die at
		// `chown: ... Operation not permitted` instead of ever answering its readiness probe.
		"--cap-add",
		"CHOWN",
		"--cap-add",
		"DAC_OVERRIDE",
		"--cap-add",
		"FOWNER",
		"--cap-add",
		"SETGID",
		"--cap-add",
		"SETUID",
		"--pids-limit",
		String(input.limits.pids),
		"--memory",
		`${input.limits.memoryMb}m`,
		"--memory-swap",
		`${input.limits.memoryMb}m`,
		"--cpus",
		String(input.limits.cpus),
		"--stop-signal",
		"SIGTERM",
		"--stop-timeout",
		String(input.stopGraceSeconds),
		"--log-driver",
		"json-file",
		"--log-opt",
		"max-file=2",
		"--log-opt",
		"max-size=2m",
	];
	if (input.volumeName !== null && input.volumeMountPath !== null) {
		args.push(volumeMountFlag(input.volumeName, input.volumeMountPath));
	}
	args.push("--", enginePositional(input.image, "image"));
	if (input.command.trim().length > 0) {
		args.push(enginePositional(input.command, "command"));
	}
	// An empty command means "the image's own entrypoint", not "no arguments": everything after
	// the image is a positional (the `--` above terminates flag parsing), and the engines pass it
	// to the entrypoint, replacing the image's CMD. A profile that declared args without a command
	// asked for exactly that; dropping them silently would run the image's defaults instead.
	args.push(...input.args);
	return { command: engine, args };
}

/**
 * A named volume mount. Like a bind mount the engine parses this as a comma-separated field, so the
 * same path rules apply (checked by the caller and again here).
 */
function volumeMountFlag(volumeName: string, mountPath: string): string {
	const source = assertMountPath(volumeName, "source");
	const target = assertMountPath(mountPath, "target");
	return `--mount=type=volume,src=${source},dst=${target}`;
}

export interface PreviewSetupRunInput {
	containerName: string;
	networkName: string;
	image: string;
	labels: PreviewLabelInput;
	mounts: readonly PreviewContainerMountArg[];
	envFile: string;
	workdir: string;
	containerHome: string;
	limits: PreviewResourceLimits;
	user: string;
	useUserNamespace: boolean;
	command: string;
	args: string[];
}

/**
 * A one-shot setup container (`run --rm`): it is built from the app's image and mounts, so a
 * migration runs against the same code and `node_modules` the dev server will use, and `--rm` means
 * a failed migration leaves no container behind for the release lane to discover.
 *
 * The root filesystem stays read-only, exactly as it is for the app: a setup command is code from
 * the mounted worktree, and giving it a writable root would trade the isolation this whole module
 * exists for in order to save declaring one writable path.
 */
export function buildSetupRunCommand(
	engine: PreviewContainerEngine,
	input: PreviewSetupRunInput,
): PreviewEngineCommand {
	const args: string[] = [
		"run",
		"--rm",
		"--name",
		input.containerName,
		...labelFlagsWithExtra(input.labels),
		"--network",
		input.networkName,
		"--hostname",
		"kanban-preview-setup",
		"--workdir",
		input.workdir,
		"--env-file",
		input.envFile,
		"--user",
		input.user,
		"--read-only",
		"--tmpfs",
		buildHomeTmpfsOption(input.containerHome, input.user),
		"--tmpfs",
		"/tmp:rw,size=256m,nosuid,nodev",
		"--security-opt",
		"no-new-privileges",
		"--cap-drop",
		"ALL",
		"--pids-limit",
		String(input.limits.pids),
		"--memory",
		`${input.limits.memoryMb}m`,
		"--memory-swap",
		`${input.limits.memoryMb}m`,
		"--cpus",
		String(input.limits.cpus),
	];
	if (input.useUserNamespace) {
		args.splice(args.indexOf("--user"), 0, "--userns=keep-id");
	}
	for (const mount of input.mounts) {
		args.push(mountFlag(mount));
	}
	args.push("--", enginePositional(input.image, "image"), enginePositional(input.command, "command"), ...input.args);
	return { command: engine, args };
}

/**
 * Exec a command inside an already-running service container, where the service's own client tools
 * live (`psql`, `redis-cli`, a schema loader). Exit code is the answer, and nothing about the
 * command survives: the container it ran in is the generation's.
 */
export function buildContainerExecCommand(
	engine: PreviewContainerEngine,
	containerId: string,
	command: string,
	args: readonly string[],
): PreviewEngineCommand {
	return { command: engine, args: ["exec", containerId, enginePositional(command, "command"), ...args] };
}

export function buildNetworkListCommand(engine: PreviewContainerEngine, ownershipToken: string): PreviewEngineCommand {
	return {
		command: engine,
		args: [
			"network",
			"ls",
			// No `--all`: neither engine has it (`unknown flag: --all`, exit 125), and
			// reading that failure as "no networks" would leak the private network and
			// delete the ownership record over it. `network ls` lists every network.
			"--no-trunc",
			"--filter",
			`label=${PREVIEW_LABEL_TOKEN}=${ownershipToken}`,
			"--format",
			"{{.Name}}",
		],
	};
}

export interface PreviewContainerMountArg {
	source: string;
	target: string;
	access: "read" | "write";
}

export interface PreviewContainerCreateInput {
	containerName: string;
	networkName: string;
	image: string;
	labels: PreviewLabelInput;
	mounts: readonly PreviewContainerMountArg[];
	envFile: string;
	workdir: string;
	containerHome: string;
	internalPort: number;
	limits: PreviewResourceLimits;
	stopGraceSeconds: number;
	user: string;
	useUserNamespace: boolean;
	command: string;
	args: string[];
}

/**
 * `--mount` is parsed by the engine as a comma-separated `key=value` list, so a comma in
 * a path is option injection: a worktree containing a directory named `a,src=` and a
 * writable path `a,src=/home/victim` produced
 * `--mount=type=bind,src=<wt>/a,src=/home/victim,dst=…`, where the later `src=` wins and
 * an arbitrary host directory is bind-mounted read-write. Quoting cannot help (the value
 * is not shell-interpolated; the engine splits it), so a path that cannot be expressed
 * unambiguously is refused. Same for the target and for a worktree path that itself
 * contains a comma, which would silently alter the read-only worktree mount.
 */
const UNSAFE_MOUNT_PATH_CHARACTERS = /[,"'\\\n\r\0]/;

/** Whether a path can appear in an engine `--mount` field without changing its meaning. */
export function isMountPathUnambiguous(value: string): boolean {
	return value.trim().length > 0 && !UNSAFE_MOUNT_PATH_CHARACTERS.test(value);
}

function assertMountPath(value: string, what: "source" | "target"): string {
	if (!isMountPathUnambiguous(value)) {
		throw new Error(`Preview mount ${what} ${JSON.stringify(value)} cannot be passed to the engine unambiguously.`);
	}
	return value;
}

function mountFlag(mount: PreviewContainerMountArg): string {
	const source = assertMountPath(mount.source, "source");
	const target = assertMountPath(mount.target, "target");
	// `--mount` fields are `key=value` pairs plus the `ro` shorthand, so a writable
	// bind emits no access token at all: docker rejects a bare `rw`
	// (`invalid field 'rw' must be a key=value pair`), which failed every launch that
	// declared a writable path. Read-write is the default, and `rprivate` keeps a mount
	// made inside the preview from propagating back out — no shared propagation option
	// is ever emitted.
	const access = mount.access === "write" ? "" : ",ro";
	return `--mount=type=bind,src=${source},dst=${target}${access},bind-propagation=rprivate`;
}

/**
 * `create` (not `run`): the caller needs the container id before the process
 * starts so an interrupted launch still has something to release.
 */
/**
 * The home tmpfs belongs to the container user. A dev server runs as the caller's
 * `uid:gid`, so a tmpfs owned by a hard-coded 1000 is unwritable (mode 700) to any
 * other uid, and npm/yarn caches and config writes then fail against a read-only
 * root. The runner always passes `--user` as `uid:gid`; a non-numeric user gets no
 * owner options at all rather than a wrong pair.
 */
function buildHomeTmpfsOption(containerHome: string, user: string): string {
	const [uid, gid] = user.trim().split(":");
	const owner = /^\d+$/.test(uid ?? "") && /^\d+$/.test(gid ?? "") ? `,uid=${uid},gid=${gid}` : "";
	return `${containerHome}:rw,size=64m${owner},mode=700`;
}

/**
 * Refuse anything the engine could read as a flag instead of a positional. This is
 * defense in depth behind `validatePreviewProfile`: the image and command come from
 * a file inside the cloned repository, so a value such as `--privileged` would
 * otherwise reach argv carrying the project's intent, not the operator's.
 */
function enginePositional(value: string, what: "image" | "command"): string {
	const trimmed = value.trim();
	if (trimmed.length === 0 || trimmed.startsWith("-")) {
		throw new Error(`Preview ${what} ${JSON.stringify(value)} cannot be passed to the engine as an argument.`);
	}
	return trimmed;
}

export function buildContainerCreateCommand(
	engine: PreviewContainerEngine,
	input: PreviewContainerCreateInput,
): PreviewEngineCommand {
	const args: string[] = [
		"create",
		"--name",
		input.containerName,
		...labelFlags(input.labels),
		"--network",
		input.networkName,
		// No `--publish`, `--publish-all`, or `--expose`: the container has no
		// route to a host port and Kanban never needs one.
		"--hostname",
		"kanban-preview",
		"--workdir",
		input.workdir,
		"--env-file",
		input.envFile,
		"--user",
		input.user,
		"--read-only",
		"--tmpfs",
		buildHomeTmpfsOption(input.containerHome, input.user),
		"--tmpfs",
		"/tmp:rw,size=256m,nosuid,nodev",
		"--security-opt",
		"no-new-privileges",
		"--cap-drop",
		"ALL",
		"--pids-limit",
		String(input.limits.pids),
		"--memory",
		`${input.limits.memoryMb}m`,
		// Pinning swap to the memory limit stops the cap from being paid in disk.
		"--memory-swap",
		`${input.limits.memoryMb}m`,
		"--cpus",
		String(input.limits.cpus),
		"--stop-signal",
		"SIGTERM",
		"--stop-timeout",
		String(input.stopGraceSeconds),
		"--log-driver",
		"json-file",
		"--log-opt",
		"max-file=2",
		"--log-opt",
		"max-size=2m",
		"--label",
		`${PREVIEW_LABEL_TOKEN}=${input.labels.ownershipToken}`,
	];
	if (input.useUserNamespace) {
		// Rootless podman: keep the caller's uid inside so a root-owned uid 1000
		// bind mount does not turn every source file into an unreadable one. The
		// flag goes *before* `--user`, never between it and its value.
		args.splice(args.indexOf("--user"), 0, "--userns=keep-id");
	}
	for (const mount of input.mounts) {
		args.push(mountFlag(mount));
	}
	// The image, command and arguments are positional, and `--` keeps them that way.
	// Without it an image read from a project's own config file (`--network`,
	// `--privileged`, …) is parsed by the engine as a flag, which silently replaces
	// the isolation this module exists to build — the profile validator's job is to
	// say why, this guard is the last gate before argv.
	args.push("--", enginePositional(input.image, "image"), enginePositional(input.command, "command"), ...input.args);
	return { command: engine, args };
}

export function buildContainerStartCommand(engine: PreviewContainerEngine, containerId: string): PreviewEngineCommand {
	return { command: engine, args: ["start", containerId] };
}

/** Blocks until the container exits; this is the "the process ended" signal. */
export function buildContainerWaitCommand(engine: PreviewContainerEngine, containerId: string): PreviewEngineCommand {
	return { command: engine, args: ["wait", containerId] };
}

export function buildContainerInspectStateCommand(
	engine: PreviewContainerEngine,
	containerId: string,
): PreviewEngineCommand {
	return {
		command: engine,
		args: [
			"inspect",
			"--type",
			"container",
			"-f",
			"{{.State.Status}}|{{.State.ExitCode}}|{{.State.OOMKilled}}|{{.State.Error}}",
			containerId,
		],
	};
}

export function buildContainerLogsCommand(
	engine: PreviewContainerEngine,
	containerId: string,
	tailLines: number,
): PreviewEngineCommand {
	return { command: engine, args: ["logs", "--tail", String(Math.max(1, tailLines)), containerId] };
}

/**
 * `logs -f` for the lifetime of a generation (the caller aborts it on stop).
 *
 * `--tail` is omitted deliberately: docker spells "everything" `all` and podman rejects it
 * (`invalid argument "all" for "--tail" flag: strconv.ParseInt`), while both engines default to
 * everything when the flag is absent — which is what a following log stream means anyway.
 */
export function buildContainerFollowLogsArgs(containerId: string): string[] {
	return ["logs", "--follow", containerId];
}

export function buildContainerFollowLogsCommand(
	engine: PreviewContainerEngine,
	containerId: string,
): PreviewEngineCommand {
	return { command: engine, args: buildContainerFollowLogsArgs(containerId) };
}

export function buildContainerStopCommand(
	engine: PreviewContainerEngine,
	containerId: string,
	graceSeconds: number,
): PreviewEngineCommand {
	return { command: engine, args: ["stop", "--time", String(Math.max(1, graceSeconds)), containerId] };
}

export function buildContainerRemoveCommand(engine: PreviewContainerEngine, containerId: string): PreviewEngineCommand {
	// `--volumes` removes the *anonymous* volumes an image's VOLUME directives (or the engine)
	// created for this container: without it they outlive the container and accumulate across
	// launches of the same image. Named volumes are untouched by the flag and stay the ownership
	// lane's to release from the record.
	return { command: engine, args: ["rm", "--force", "--volumes", containerId] };
}

/** `|`-separated id/name/state, so a caller can read a listing without a parser. */
export function buildContainerListByTokenCommand(
	engine: PreviewContainerEngine,
	ownershipToken: string,
): PreviewEngineCommand {
	return {
		command: engine,
		args: [
			"ps",
			"--all",
			"--no-trunc",
			"--filter",
			`label=${PREVIEW_LABEL_TOKEN}=${ownershipToken}`,
			"--format",
			"{{.ID}}|{{.Names}}|{{.State}}",
		],
	};
}

export function buildContainerInspectLabelCommand(
	engine: PreviewContainerEngine,
	containerId: string,
): PreviewEngineCommand {
	return {
		command: engine,
		args: ["inspect", "--type", "container", "-f", "{{index .Config.Labels}}", containerId],
	};
}

/**
 * One readiness request from *inside* the private network. The host cannot open a
 * socket to the internal port by design, so the probe runs in the container and
 * only a status code (or a failure) crosses the boundary.
 *
 * The image must provide a POSIX shell and either `curl` or `wget` — the two
 * clients available in the base images this feature is documented against.
 */
/**
 * The in-container readiness probe.
 *
 * Readiness means "something answers HTTP on the internal port", so *any* HTTP status counts -
 * a dev server that answers 404 or 500 is up, and Kanban deliberately does not judge the
 * application (see `probe` in the container runner). The two branches must agree on that, and
 * they cannot share an implementation: `curl` can print the status, while `wget` signals an
 * HTTP error with its exit code, so `wget -q -O /dev/null` reports a live 404 as "not listening"
 * and an image that ships only busybox wget (node:alpine and friends) would never become ready.
 * So the wget branch asks for the response headers (`-S`) and reads the status out of them,
 * ignoring the exit code. Flags are limited to ones both busybox wget and GNU wget accept
 * (`-S -q -t -T -O`), and `-t 1` keeps a 503 from turning one probe into twenty retries.
 */
export const PREVIEW_PROBE_SCRIPT = `probe_url="$1"
if command -v curl >/dev/null 2>&1; then
  code=$(curl -s -o /dev/null -w '%{http_code}' --max-time 5 "$probe_url" 2>/dev/null)
  if [ -n "$code" ] && [ "$code" != "000" ]; then echo "$code"; exit 0; fi
  exit 1
fi
if command -v wget >/dev/null 2>&1; then
  response=$(wget -S -q -t 1 -T 5 -O /dev/null "$probe_url" 2>&1)
  status=$(printf '%s' "$response" | sed -n 's#.*HTTP/[0-9][0-9.]*[,: ]*\\([0-9][0-9][0-9]\\).*#\\1#p' | tail -n 1)
  if [ -n "$status" ] && [ "$status" != "000" ]; then echo "$status"; exit 0; fi
  exit 1
fi
exit 1
`;

export function buildContainerProbeCommand(
	engine: PreviewContainerEngine,
	containerId: string,
	url: string,
): PreviewEngineCommand {
	return {
		command: engine,
		args: ["exec", containerId, "sh", "-c", PREVIEW_PROBE_SCRIPT, "kanban-preview-probe", url],
	};
}

/** The URL the probe uses: internal only, and never a host address. */
export function buildPreviewProbeUrl(port: number, readinessPath: string): string {
	return `http://127.0.0.1:${port}${readinessPath}`;
}

export function parseContainerStateLine(line: string): {
	status: string | null;
	exitCode: number | null;
	oomKilled: boolean;
	engineError: string | null;
} {
	const [status, exitCode, oomKilled, ...rest] = line.trim().split("|");
	if (!status) {
		return { status: null, exitCode: null, oomKilled: false, engineError: null };
	}
	const parsedExit = Number.isFinite(Number(exitCode)) ? Number(exitCode) : null;
	return {
		status,
		exitCode: parsedExit,
		oomKilled: String(oomKilled ?? "").toLowerCase() === "true",
		engineError: rest.join("|").trim().length > 0 ? rest.join("|").trim() : null,
	};
}

export function parseIdNameStateLines(output: string): Array<{ id: string; name: string; state: string }> {
	return output
		.split("\n")
		.map((line) => line.trim())
		.filter((line) => line.length > 0)
		.map((line) => {
			const [id, name, state] = line.split("|");
			return { id: (id ?? "").trim(), name: (name ?? "").trim(), state: (state ?? "").trim() };
		})
		.filter((entry) => entry.id.length > 0);
}

export function parseNetworkNames(output: string): string[] {
	return output
		.split("\n")
		.map((line) => line.trim())
		.filter((line) => line.length > 0);
}

/** Volume listings answer one name per line; see `buildVolumeListByTokenCommand`. */
export function parseVolumeNames(output: string): string[] {
	return parseNetworkNames(output);
}
