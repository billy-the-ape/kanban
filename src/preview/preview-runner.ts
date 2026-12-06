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
	containerName: string;
	networkName: string;
	image: string;
	internalPort: number;
	startedAt: number;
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
	inspectAvailability(): Promise<PreviewAvailability>;
	/** Resolves once the process exists; readiness is the caller's probe loop. */
	launch(request: PreviewLaunchRequest, events: PreviewLaunchEvents): Promise<PreviewStartedHandle>;
	probe(handle: PreviewStartedHandle, path: string): Promise<PreviewProbeResult>;
	readLogs(handle: PreviewStartedHandle, limitLines: number): Promise<{ lines: string[]; truncated: boolean }>;
	release(handle: PreviewStartedHandle): Promise<PreviewReleaseResult>;
	/** Adopt nothing, clean up everything: an orphan is never relaunched. */
	reconcileOrphans(records: readonly PreviewOwnershipRecord[]): Promise<PreviewOrphanOutcome[]>;
}

/** Labels the runner writes on every engine object it creates. */
export const PREVIEW_LABEL_NAMESPACE = "io.kanban.preview" as const;
export const PREVIEW_LABEL_WORKSPACE_ID = `${PREVIEW_LABEL_NAMESPACE}.workspace-id`;
export const PREVIEW_LABEL_TASK_ID = `${PREVIEW_LABEL_NAMESPACE}.task-id`;
export const PREVIEW_LABEL_GENERATION_ID = `${PREVIEW_LABEL_NAMESPACE}.generation-id`;
export const PREVIEW_LABEL_TOKEN = `${PREVIEW_LABEL_NAMESPACE}.token`;
export const PREVIEW_LABEL_MANAGED_BY = `${PREVIEW_LABEL_NAMESPACE}.managed-by`;
export const PREVIEW_MANAGED_BY_VALUE = "kanban" as const;
/** Prefix for the private networks this feature owns. */
export const PREVIEW_NETWORK_PREFIX = "kanban-preview-" as const;
/** Prefix for the containers this feature names, so a name clash is detectable. */
export const PREVIEW_CONTAINER_PREFIX = "kanban-preview-" as const;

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
