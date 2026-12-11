// ER-01: the preview runner boundary.
//
// A runner is the isolation boundary between an operator-approved dev server and
// the machine Kanban runs on. Kanban (the caller) owns the lifecycle:
// generations, readiness, logs, cleanup, and the durable ownership record. The
// runner owns only "start this exact request inside a private context, tell me
// when the process ends, probe it, and release exactly what I handed you".
//
// Keeping that seam narrow is what lets the lifecycle be tested without a
// container engine, and lets a later platform runner (ER-01 deployment notes)
// ship without touching the service.
import type { RuntimePreviewEffectiveProfile } from "../core/api-contract";
import type { PreviewOwnershipRecord } from "./preview-ownership";

export interface PreviewScope {
	workspaceId: string;
	workspacePath: string;
	taskId: string;
}

export interface PreviewCommandResult {
	exitCode: number | null;
	stdout: string;
	stderr: string;
	/** Spawn/timeout failure text; an engine that exits non-zero is not an error. */
	error: string | null;
	timedOut: boolean;
}

export interface PreviewCommandInput {
	command: string;
	args: string[];
	/** Kill the command (then the process group) after this long. */
	timeoutMs: number;
	/** Runner-owned environment only; never `process.env`. */
	env: Record<string, string>;
	/**
	 * Cancel the command while it runs. Every engine command except `create` finishes in
	 * seconds, but `create` also pulls the image, and an uncancellable pull holds the task's
	 * lifecycle chain - so Stop, Restart, a worktree delete, project removal and shutdown would
	 * each queue behind it for minutes. A runner that sees an abort must kill the child and
	 * resolve; the caller reads its own signal and reports a cancellation, not a failure.
	 */
	signal?: AbortSignal;
}

/** Injectable engine-invocation seam so argv is testable without an engine. */
export type PreviewCommandRunner = (input: PreviewCommandInput) => Promise<PreviewCommandResult>;

export interface PreviewResourceLimits {
	cpus: number;
	memoryMb: number;
	pids: number;
}

export interface PreviewLaunchRequest {
	scope: PreviewScope;
	generationId: string;
	/** Random per-generation secret stored in engine labels: the ownership proof. */
	ownershipToken: string;
	containerName: string;
	networkName: string;
	image: string;
	profile: RuntimePreviewEffectiveProfile;
	worktreePath: string;
	containerWorktreeRoot: string;
	mounts: ReadonlyArray<{ source: string; target: string; access: "read" | "write" }>;
	/** Fully resolved launch environment, with secrets already substituted. */
	env: Record<string, string>;
	limits: PreviewResourceLimits;
	/** Port inside the runner's private network. Never a host port. */
	internalPort: number;
	readinessPath: string;
	readinessTimeoutMs: number;
}

export interface PreviewStartedHandle {
	generationId: string;
	ownershipToken: string;
	/** Engine object id (container id) — the ownership anchor, not a PID. */
	backendId: string;
	/**
	 * The concrete backend that created these objects (`podman`, `docker`, ...). Cleanup has to
	 * ask the *same* backend: an empty listing from a different engine proves nothing about
	 * objects the first one still holds, and an empty listing is read as "released". Null for a
	 * runner with no notion of one, and for records written before this existed.
	 */
	engine?: string | null;
	containerName: string;
	networkName: string;
	image: string;
	internalPort: number;
	startedAt: number;
	/**
	 * ER-05: the volumes this generation created. `release` removes the non-retained ones and leaves
	 * retained data exactly where a Stop is documented to leave it, so the list has to travel with the
	 * handle — after a crash it is reconstructed from the ownership record, and it is the only way to
	 * know which of a task's volumes a restart may still delete.
	 */
	volumes?: PreviewVolumeRef[];
	/** ER-05: the sidecars this generation brought up, for reporting and cleanup. */
	services?: PreviewServiceHandle[];
	/**
	 * ER-02: the endpoint a gateway can proxy to for this generation, recorded by
	 * the runner — never supplied by a caller. Loopback only, and null/absent when
	 * the runner keeps the dev server inside a network the host cannot reach
	 * (the container runner's `--internal` network): the gateway then reports the
	 * preview as unreachable-by-design rather than opening a host port or guessing.
	 */
	gatewayEndpoint?: PreviewGatewayEndpoint | null;
}

/** A host:port pair the preview gateway may proxy HTTP/WebSockets to. */
export interface PreviewGatewayEndpoint {
	host: string;
	port: number;
}

export interface PreviewExitEvent {
	generationId: string;
	/** Engine-reported reason, e.g. `exited (code 1)` or `oom killed`. */
	reason: string;
	exitCode: number | null;
}

export interface PreviewLaunchEvents {
	/** Only events carrying the current generation may change state. */
	onExit: (event: PreviewExitEvent) => void;
	onLog: (line: string) => void;
	signal: AbortSignal;
}

export interface PreviewProbeResult {
	ok: boolean;
	status: number | null;
	error: string | null;
}

// --- ER-05: the sidecar and setup-command seam -------------------------------

/**
 * One declared service, as the plan decided to run it.
 *
 * `host` is the container name the app must resolve *inside the generation network* — never an
 * address, and never a name the profile chose. `volumeName`/`volumeMountPath` are null when the
 * service holds no data; `retainedVolume` says whether the volume outlives the generation (Stop
 * keeps it; an explicit reset does not).
 */
export interface PreviewServiceRequest {
	id: string;
	image: string;
	command: string;
	args: string[];
	port: number | null;
	containerName: string;
	host: string;
	volumeName: string | null;
	volumeMountPath: string | null;
	retainedVolume: boolean;
	env: Record<string, string>;
	readinessCommand: string;
	readinessArgs: string[];
	readinessTimeoutMs: number;
}

export interface PreviewServiceHandle {
	id: string;
	containerName: string;
	image: string;
	host: string;
	port: number | null;
	volumeName: string | null;
	retainedVolume: boolean;
}

/** A volume this generation created. Retained ones are the caller's to keep. */
export interface PreviewVolumeRef {
	name: string;
	retained: boolean;
}

/**
 * One approved setup command (a migration, a seed).
 *
 * It runs either in a one-shot container built from the app's image and mounts, or exec'd inside an
 * already-running service container where the service's own client tools live. Both are
 * fire-and-forget (`run --rm` / `exec`): nothing about a setup command survives the launch that ran
 * it, beyond the container the generation already owns.
 */
export interface PreviewSetupStepRequest {
	name: string;
	containerName: string;
	generationId: string;
	image: string;
	command: string;
	args: string[];
	workdir: string;
	mounts: ReadonlyArray<{ source: string; target: string; access: "read" | "write" }>;
	networkName: string;
	ownershipToken: string;
	scope: PreviewScope;
	env: Record<string, string>;
	limits: PreviewResourceLimits;
	timeoutMs: number;
	/** Set to run the step inside a service container instead of its own. */
	execInContainer: string | null;
}

export interface PreviewSetupStepResult {
	ok: boolean;
	exitCode: number | null;
	/** Bounded command output; the caller redacts it before it reaches a log. */
	output: string;
	timedOut: boolean;
}

/** Only the current generation's signal can end a provision or a step. */
export interface PreviewProvisionEvents {
	signal: AbortSignal;
	onLog: (line: string) => void;
}

export interface PreviewRetainedDataResult {
	removed: number;
	/** True when the engine could not prove the data was gone, so the caller keeps the record. */
	blocked: boolean;
	reason: string | null;
}

export interface PreviewReleaseResult {
	/** False when the runner could not prove the resources were its own. */
	released: boolean;
	reason: string | null;
}

export interface PreviewOrphanOutcome {
	ownershipId: string;
	action: "released" | "absent" | "blocked";
	detail: string;
}

export interface PreviewAvailability {
	ok: boolean;
	/** Why the runner cannot be used right now (disabled, missing engine, ...). */
	reason: string | null;
	engineVersion?: string | null;
}

export interface PreviewRunner {
	readonly id: string;
	readonly displayName: string;
	/**
	 * The concrete backend currently resolved, if any. Recorded in the ownership record at launch
	 * so a later cleanup — possibly in a process whose engine choice differs — can ask the engine
	 * that actually owns the objects instead of guessing.
	 */
	readonly engineName?: string | null;
	inspectAvailability(): Promise<PreviewAvailability>;
	/** Resolves once the process exists; readiness is the caller's probe loop. */
	launch(request: PreviewLaunchRequest, events: PreviewLaunchEvents): Promise<PreviewStartedHandle>;
	probe(handle: PreviewStartedHandle, path: string): Promise<PreviewProbeResult>;
	readLogs(handle: PreviewStartedHandle, limitLines: number): Promise<{ lines: string[]; truncated: boolean }>;
	release(handle: PreviewStartedHandle): Promise<PreviewReleaseResult>;
	/** Adopt nothing, clean up everything: an orphan is never relaunched. */
	reconcileOrphans(records: readonly PreviewOwnershipRecord[]): Promise<PreviewOrphanOutcome[]>;
	/**
	 * ER-05: bring the declared services up on the generation's network, in the order given, and
	 * resolve only once each has answered its own readiness command. A runner without sidecar support
	 * leaves these absent — which is how "this runner cannot do services" becomes a refusal at Start
	 * instead of a launch that silently starts an app against a database that never came up.
	 */
	provisionServices?(
		input: {
			scope: PreviewScope;
			generationId: string;
			ownershipToken: string;
			networkName: string;
			services: readonly PreviewServiceRequest[];
			limits: PreviewResourceLimits;
		},
		events: PreviewProvisionEvents,
	): Promise<PreviewServiceHandle[]>;
	/** ER-05: run one approved setup command to completion, reporting its exit code and output. */
	runSetupStep?(request: PreviewSetupStepRequest, events: PreviewProvisionEvents): Promise<PreviewSetupStepResult>;
	/**
	 * ER-05: remove retained service data. Scoped by workspace and (optionally) task, because project
	 * cleanup has to reach data whose generation ended long ago. Absence is only proven by an engine
	 * that answered, so an unreachable engine comes back `blocked`, never as "nothing retained".
	 */
	removeRetainedServiceData?(scope: { workspaceId: string; taskId?: string }): Promise<PreviewRetainedDataResult>;
}

/** Labels the runner writes on every engine object it creates. */
export const PREVIEW_LABEL_NAMESPACE = "io.kanban.preview" as const;
export const PREVIEW_LABEL_WORKSPACE_ID = `${PREVIEW_LABEL_NAMESPACE}.workspace-id`;
export const PREVIEW_LABEL_TASK_ID = `${PREVIEW_LABEL_NAMESPACE}.task-id`;
export const PREVIEW_LABEL_GENERATION_ID = `${PREVIEW_LABEL_NAMESPACE}.generation-id`;
export const PREVIEW_LABEL_TOKEN = `${PREVIEW_LABEL_NAMESPACE}.token`;
export const PREVIEW_LABEL_MANAGED_BY = `${PREVIEW_LABEL_NAMESPACE}.managed-by`;
/**
 * Marks a volume as data this feature intends to *retain* between launches (ER-05). Written on the
 * retained volumes only, so the bulk cleanup lanes (project removal, an explicit reset) can list
 * exactly what a Stop was not allowed to delete — and so an operator inspecting `volume ls` can tell
 * a preview database that survives from one that should already be gone.
 */
export const PREVIEW_LABEL_DATA_RETAINED = `${PREVIEW_LABEL_NAMESPACE}.data-retained`;
/**
 * Which engine created the object. Absence proofs never rely on it (a listing taken from the
 * other engine cannot see it), but it lets an operator tell, from `ps`/`network ls`, which engine
 * a leftover belongs to when two engines share one host.
 */
export const PREVIEW_LABEL_ENGINE = `${PREVIEW_LABEL_NAMESPACE}.engine`;
export const PREVIEW_MANAGED_BY_VALUE = "kanban" as const;
/** Prefix for the private networks this feature owns. */
export const PREVIEW_NETWORK_PREFIX = "kanban-preview-" as const;
/** Prefix for the containers this feature names, so a name clash is detectable. */
export const PREVIEW_CONTAINER_PREFIX = "kanban-preview-" as const;
/** Prefix for the volumes this feature names, so a foreign volume is never removed by accident. */
export const PREVIEW_VOLUME_PREFIX = "kanban-preview-vol-" as const;

/**
 * The runner-owned environment. It is the only environment a preview process
 * sees, and the values here can never be overridden by a profile (the profile
 * validator refuses the same names).
 */
export function buildPreviewRunnerOwnedEnv(request: {
	workspaceId: string;
	taskId: string;
	generationId: string;
	containerWorktreeRoot: string;
	directory: string;
	internalPort: number;
	homeDir: string;
}): Record<string, string> {
	return {
		PATH: "/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin",
		HOME: request.homeDir,
		PWD: request.containerWorktreeRoot,
		PORT: String(request.internalPort),
		HOST: "0.0.0.0",
		KANBAN_PREVIEW: "1",
		KANBAN_PREVIEW_WORKSPACE_ID: request.workspaceId,
		KANBAN_PREVIEW_TASK_ID: request.taskId,
		KANBAN_PREVIEW_GENERATION_ID: request.generationId,
		KANBAN_PREVIEW_ROOT: request.containerWorktreeRoot,
		NODE_ENV: "development",
	};
}

/** Merge operator entries under the runner-owned values (runner wins last). */
export function buildPreviewLaunchEnv(
	operatorEnv: Record<string, string>,
	runnerOwnedEnv: Record<string, string>,
): Record<string, string> {
	return { ...operatorEnv, ...runnerOwnedEnv };
}
