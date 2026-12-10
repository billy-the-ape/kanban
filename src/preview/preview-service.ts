// ER-01: the task preview lifecycle service.
//
// One service instance per workspace owns at most one live preview per task.
// Everything the acceptance criteria call "explicit" lives here:
//
// * only an operator action reaches `start`/`stop`/`restart` — no page read,
//   shortcut, or agent start ever calls them (they are separate typed endpoints);
// * every mutation is serialized per task, a duplicate Start/Stop is idempotent,
//   and a Stop cancels a launch that is still in flight;
// * each launch is a new generation with its own random ownership token, and a
//   late event from a previous generation is dropped rather than applied;
// * a conflict, a readiness timeout, or a premature exit is a failed launch, and
//   a failed launch releases what it created;
// * status/log reads never relaunch anything, and repeated reads with nothing
//   changed hand back the same frozen snapshot instead of allocating a new one.
import { randomUUID } from "node:crypto";

import {
	PREVIEW_DEFAULT_LOG_LINES,
	PREVIEW_MAX_LOG_LINES,
	PREVIEW_MAX_PROGRESS_ENTRIES,
	type RuntimeBoardColumnId,
	type RuntimeBoardData,
	type RuntimePreviewActionResponse,
	type RuntimePreviewDependencyStatus,
	type RuntimePreviewEffectiveProfile,
	type RuntimePreviewEnvEntry,
	type RuntimePreviewFailure,
	type RuntimePreviewIssue,
	type RuntimePreviewLogsResponse,
	type RuntimePreviewProfile,
	type RuntimePreviewProgressEntry,
	type RuntimePreviewResetDataResponse,
	type RuntimePreviewServiceStatus,
	type RuntimePreviewStage,
	type RuntimePreviewState,
	type RuntimePreviewStatusResponse,
	type RuntimePreviewTaskOverride,
} from "../core/api-contract";
import { resolveAllowInstall } from "../workspace/dependencies/ensure-worktree-dependencies";
import { cancelActiveChecksForGeneration } from "./preview-check-cancellation";
import {
	type PreviewDependencyPreparation,
	type PreviewDependencySource,
	preparePreviewDependencies,
	previewDependencyEnvironmentSignature,
	prunePreviewDependencyTrees,
	publishPreviewDependencySnapshots,
	removePreviewDependencyTaskTree,
} from "./preview-dependencies";
import type { PreviewGatewayBridge } from "./preview-gateway-contract";
import type { PreviewMountPlan } from "./preview-mounts";
import { planPreviewMounts } from "./preview-mounts";
import type { PreviewOwnershipRecord } from "./preview-ownership";
import {
	buildPreviewOwnershipId,
	listPreviewOwnershipRecords,
	previewOwnershipTaskIdFromFileName,
	readPreviewOwnershipState,
	removePreviewOwnership,
	writePreviewOwnership,
} from "./preview-ownership";
import { previewProfileFingerprint, resolveEffectivePreviewProfile } from "./preview-profile";
import {
	buildPreviewLaunchEnv,
	buildPreviewRunnerOwnedEnv,
	PREVIEW_CONTAINER_PREFIX,
	PREVIEW_NETWORK_PREFIX,
	type PreviewLaunchRequest,
	type PreviewRunner,
	type PreviewServiceHandle,
	type PreviewServiceRequest,
	type PreviewSetupStepResult,
	type PreviewStartedHandle,
	type PreviewVolumeRef,
} from "./preview-runner";
import { derivePreviewServicePassword, removePreviewServiceSeed } from "./preview-service-secrets";
import {
	buildPreviewServiceCredentials,
	buildPreviewServiceNaming,
	buildPreviewServicePassword,
	buildPreviewSetupContainerName,
	type PreviewServiceCredentialBinding,
	planPreviewDependencies,
	planPreviewServices,
	planPreviewSetupSteps,
	previewGeneratedSecretValues,
	previewRetainedQuotaMb,
} from "./preview-services";

/** How long a status read may reuse the worktree/board context it already has. */
const STATUS_CONTEXT_TTL_MS = 2_000;
const DEFAULT_PROBE_INTERVAL_MS = 250;
const CONTAINER_NAME_MAX_LENGTH = 63;
/** A secret shorter than this is too common a substring to redact usefully. */
const MIN_REDACTED_SECRET_LENGTH = 4;

export interface PreviewSecretResolver {
	readonly id: string;
	resolve(reference: string): Promise<string | null>;
}

export interface PreviewWorktreeContext {
	path: string;
	exists: boolean;
	/** True when the runtime prepared the worktree and git has it registered. */
	prepared: boolean;
}

export interface TaskPreviewServiceDeps {
	workspaceId: string;
	workspacePath: string;
	/** Null when no runner is configured, which is what keeps the feature off. */
	getRunner: () => Promise<PreviewRunner | null>;
	getProjectProfile: () => Promise<RuntimePreviewProfile | null>;
	getTaskOverride: (taskId: string) => Promise<RuntimePreviewTaskOverride | null>;
	getSecretResolver: () => PreviewSecretResolver | null;
	readBoard: () => Promise<RuntimeBoardData | null>;
	inspectWorktree: (taskId: string) => Promise<PreviewWorktreeContext>;
	/**
	 * ER-02: the private preview gateway, resolved lazily. Null (or disabled)
	 * whenever the deployment has no preview DNS/TLS, which is what keeps the
	 * lifecycle identical with the gateway switched off. Reserved hostnames are
	 * retired from Stop/restart/cleanup; the bridge never launches anything.
	 */
	gateway?: () => PreviewGatewayBridge | null;
	now?: () => number;
	probeIntervalMs?: number;
	warn?: (message: string) => void;
}

interface PreviewRuntime {
	taskId: string;
	generationId: string;
	ownershipToken: string;
	state: RuntimePreviewState;
	stage: RuntimePreviewStage;
	startedAt: number;
	readyAt: number | null;
	applicationPort: number;
	entryPath: string;
	readinessPath: string;
	image: string;
	runnerId: string;
	profileFingerprint: string;
	handle: PreviewStartedHandle | null;
	/** ER-02: the gateway origin reserved for this generation, if any. */
	gatewayUrl: string | null;
	/** Why a gateway origin is unavailable for this ready generation, if any. */
	gatewayError: string | null;
	exitReason: string | null;
	failure: RuntimePreviewFailure | null;
	logs: string[];
	logsTruncated: boolean;
	abort: AbortController;
	released: boolean;
	/**
	 * ER-05: the bounded launch timeline. `stage` alone cannot answer "did the warm launch take the
	 * cache path?" or "which step failed?", and a launch that has to be explained by reading 500 log
	 * lines is not diagnosable from the pane.
	 */
	progress: RuntimePreviewProgressEntry[];
	/** ER-05: per-dependency-root outcome, newest launch order. */
	dependencies: RuntimePreviewDependencyStatus[];
	/** ER-05: per-service state, in the order the profile declares them. */
	services: RuntimePreviewServiceStatus[];
	/** ER-05: sidecars this generation brought up, in the order they were provisioned. */
	serviceHandles: PreviewServiceHandle[];
	/** ER-05: volumes this generation created; retained ones survive Stop by design. */
	volumes: PreviewVolumeRef[];
	/** ER-05: the declared quota bounding this task's retained service data, if any. */
	retainedQuotaMb: number | null;
}

interface PreviewStatusContext {
	fetchedAt: number;
	worktree: PreviewWorktreeContext;
	taskEligible: boolean;
	blockers: string[];
	profile: RuntimePreviewEffectiveProfile | null;
	profileIssues: RuntimePreviewIssue[];
	fingerprint: string;
	secretResolverConfigured: boolean;
}

/** What a per-workspace drain learned, and how much of it it can prove. */
export interface PreviewWorkspaceDrainResult {
	stopped: string[];
	blocked: PreviewCleanupOutcome[];
	/**
	 * True when the ownership state could not be read at all, so the absence of blockers is
	 * no evidence: callers must keep every worktree of the workspace rather than remove the
	 * ones no record named.
	 */
	ownershipUnknown: boolean;
	/**
	 * ER-05: what project cleanup did to retained service data. Absent for a drain that refused to
	 * touch it, because the ownership state proved nothing.
	 */
	retainedData?: { removed: number; blocked: boolean; reason: string | null } | null;
}

export interface PreviewCleanupOutcome {
	taskId: string;
	stopped: boolean;
	/** False when cleanup could not prove it had released what it owned. */
	released: boolean;
	reason: string | null;
}

/** Launch failures carry the status taxonomy kind so the UI can group them. */
class PreviewLaunchError extends Error {
	readonly kind: RuntimePreviewFailure["kind"];

	constructor(kind: RuntimePreviewFailure["kind"], message: string) {
		super(message);
		this.name = "PreviewLaunchError";
		this.kind = kind;
	}
}

function sanitizeNamePart(value: string): string {
	const cleaned = value
		.trim()
		.toLowerCase()
		.replace(/[^a-z0-9._-]+/g, "-")
		.replace(/^-+|-+$/g, "");
	return cleaned.length > 0 ? cleaned : "x";
}

function buildGenerationId(): string {
	return randomUUID();
}

/** The ownership proof: random per generation, written into the engine labels. */
function buildOwnershipToken(): string {
	return `${randomUUID().replaceAll("-", "")}${randomUUID().replaceAll("-", "").slice(0, 8)}`;
}

function buildScopedName(prefix: string, workspaceId: string, taskId: string, generationId: string): string {
	const name = `${prefix}${sanitizeNamePart(workspaceId).slice(0, 24)}-${sanitizeNamePart(taskId).slice(0, 24)}-${generationId.slice(0, 8)}`;
	return name.length > CONTAINER_NAME_MAX_LENGTH ? name.slice(0, CONTAINER_NAME_MAX_LENGTH) : name;
}

export function buildPreviewContainerName(workspaceId: string, taskId: string, generationId: string): string {
	return buildScopedName(PREVIEW_CONTAINER_PREFIX, workspaceId, taskId, generationId);
}

export function buildPreviewNetworkName(workspaceId: string, taskId: string, generationId: string): string {
	return buildScopedName(PREVIEW_NETWORK_PREFIX, workspaceId, taskId, generationId);
}

function buildFailure(
	kind: RuntimePreviewFailure["kind"],
	stage: RuntimePreviewStage,
	message: string,
	at: number,
): RuntimePreviewFailure {
	return { kind, stage, message, at };
}

/**
 * The dependency layer and the status contract use the same words for the same outcomes; this is the
 * one place that maps between them, so a new source in either vocabulary fails to compile rather than
 * reporting "skipped" for something that never happened.
 */
function previewDependencyStatusSource(source: PreviewDependencySource): RuntimePreviewDependencyStatus["source"] {
	switch (source) {
		case "cache":
			return "cache";
		case "install":
			return "install";
		case "already-present":
			return "already-present";
		case "skipped":
			return "skipped";
		case "failed":
			return "failed";
		case "off":
			return "off";
		case "unprepared":
			return "unprepared";
	}
}

/** Only a task with a prepared worktree can be previewed (Backlog/Trash cannot). */
const ELIGIBLE_COLUMN_IDS: ReadonlySet<RuntimeBoardColumnId> = new Set<RuntimeBoardColumnId>([
	"in_progress",
	"review",
	"done",
]);

/** Pure so eligibility can be tested without a board service. */
export function findCardEligibility(board: RuntimeBoardData, taskId: string): { eligible: boolean } | null {
	for (const column of board.columns) {
		for (const card of column.cards) {
			if (card.id === taskId) {
				return { eligible: ELIGIBLE_COLUMN_IDS.has(column.id) };
			}
		}
	}
	return null;
}

export class TaskPreviewService {
	private readonly now: () => number;
	private readonly probeIntervalMs: number;
	private readonly warn: (message: string) => void;
	private readonly runtimes = new Map<string, PreviewRuntime>();
	private readonly contexts = new Map<string, PreviewStatusContext>();
	private readonly snapshots = new Map<string, { key: string; value: RuntimePreviewStatusResponse }>();
	private readonly chains = new Map<string, Promise<unknown>>();
	/** Values to redact from this task's logs, including resolved secret references. */
	private readonly secretValues = new Map<string, string[]>();
	/**
	 * ER-05: snapshots a launch installed, held back until that launch reaches readiness.
	 *
	 * Publishing is deliberately *not* part of the preparation call: a generation that died in a
	 * migration or a seed leaves a half-built tree behind, and publishing that would make it the entry
	 * every later task restores. Keyed by task because release and failure lanes must be able to drop it.
	 */
	private readonly pendingPublishes = new Map<string, PreviewDependencyPreparation["pendingPublishes"]>();

	constructor(private readonly deps: TaskPreviewServiceDeps) {
		this.now = deps.now ?? (() => Date.now());
		this.probeIntervalMs = deps.probeIntervalMs ?? DEFAULT_PROBE_INTERVAL_MS;
		this.warn = deps.warn ?? (() => undefined);
	}

	get workspaceId(): string {
		return this.deps.workspaceId;
	}

	// --- reads ---------------------------------------------------------------

	/**
	 * Effective profile for a task: the project profile merged with the operator's
	 * override, defaults applied, problems reported instead of guessed.
	 */
	async getEffectiveProfile(taskId: string): Promise<{
		profile: RuntimePreviewEffectiveProfile | null;
		issues: RuntimePreviewIssue[];
		secretResolverConfigured: boolean;
	}> {
		const context = await this.readStatusContext(taskId, { force: true });
		return {
			profile: context.profile,
			issues: context.profileIssues,
			secretResolverConfigured: context.secretResolverConfigured,
		};
	}

	/**
	 * Status for one task. A repeated read with nothing changed returns the same
	 * frozen object, so a polling caller allocates nothing.
	 */
	async getStatus(taskId: string, options: { refresh?: boolean } = {}): Promise<RuntimePreviewStatusResponse> {
		const context = await this.readStatusContext(taskId, { force: options.refresh === true });
		const runtime = this.runtimes.get(taskId) ?? null;
		const featureEnabled = (await this.deps.getRunner()) !== null;
		const key = [
			context.fetchedAt,
			featureEnabled ? "on" : "off",
			runtime?.generationId ?? "-",
			runtime?.state ?? "absent",
			runtime?.stage ?? "idle",
			runtime?.readyAt ?? "-",
			runtime?.exitReason ?? "-",
			runtime?.failure?.at ?? "-",
			runtime?.logs.length ?? 0,
			runtime?.logsTruncated ? "t" : "-",
			runtime ? runtime.profileFingerprint : "-",
			runtime?.gatewayUrl ?? "-",
			runtime?.gatewayError ?? "-",
			context.fingerprint,
			// ER-05: the timeline and the two per-item tables are part of what a cached snapshot may not
			// freeze — a launch that moves from cache hit to seeding must not keep answering with the
			// status object it had while it was still preparing dependencies.
			runtime?.progress.length ?? 0,
			runtime?.progress.at(-1)?.at ?? "-",
			runtime?.services.map((service) => `${service.id}:${service.state}`).join(",") || "-",
			runtime?.dependencies.map((unit) => `${unit.root}:${unit.source}`).join(",") || "-",
		].join("|");
		const cached = this.snapshots.get(taskId);
		if (cached && cached.key === key) {
			return cached.value;
		}
		const value: RuntimePreviewStatusResponse = Object.freeze({
			ok: true,
			taskId,
			featureEnabled,
			runnerId: runtime?.runnerId ?? null,
			state: runtime?.state ?? "absent",
			stage: runtime?.stage ?? "idle",
			generationId: runtime?.generationId ?? null,
			image: runtime?.image ?? null,
			applicationPort: runtime?.applicationPort ?? null,
			entryPath: runtime?.entryPath ?? null,
			readinessPath: runtime?.readinessPath ?? null,
			startedAt: runtime?.startedAt ?? null,
			readyAt: runtime?.readyAt ?? null,
			exitReason: runtime?.exitReason ?? null,
			failure: runtime?.failure ?? null,
			// ER-05: the launch timeline and the two per-item tables the pane needs to answer
			// "was this warm or cold, and which step failed". Reads never prepare anything: this is the
			// state the explicit launch already wrote.
			progress: [...(runtime?.progress ?? [])],
			dependencies: [...(runtime?.dependencies ?? [])],
			services: [...(runtime?.services ?? [])],
			// ER-05: a runtime exists only after a `start` in *this* process, but a retained volume
			// outlives both a Stop and a Kanban restart. Without a profile-derived fallback, a
			// stopped task whose retained data is still on the engine would report a null quota
			// after a restart, and the Reset data control — which the reset lane exists for exactly
			// that case — would be unreachable. Same derivation the launch path uses.
			retainedQuotaMb:
				runtime?.retainedQuotaMb ??
				(context.profile !== null ? previewRetainedQuotaMb(planPreviewServices(context.profile)) : null),
			// ER-02: the clean per-generation gateway origin once reserved, plus the
			// reason a ready generation has none. Reads never reserve anything.
			gatewayUrl: runtime?.gatewayUrl ?? null,
			gatewayError: runtime?.gatewayError ?? null,
			worktreePath: context.worktree.path,
			worktreeExists: context.worktree.exists,
			worktreePrepared: context.worktree.prepared,
			taskEligible: context.taskEligible,
			blockers: [...context.blockers],
			profileIssues: [...context.profileIssues],
			staleProfile: runtime ? runtime.profileFingerprint !== context.fingerprint : false,
			logLines: runtime?.logs.length ?? 0,
			logsTruncated: runtime?.logsTruncated ?? false,
		});
		this.snapshots.set(taskId, { key, value });
		return value;
	}

	/**
	 * ER-08: the lightweight runtime snapshot the follow coordinator needs —
	 * the current generation id and state, nothing else. Deliberately typed
	 * structurally (no import of the coordinator's module) so the dependency
	 * direction stays registry → service → coordinator-free.
	 */
	getFollowSnapshot(taskId: string): { generationId: string | null; state: RuntimePreviewState } | null {
		const runtime = this.runtimes.get(taskId) ?? null;
		if (runtime === null) {
			return null;
		}
		return { generationId: runtime.generationId, state: runtime.state };
	}

	/** Recent redacted log lines for the current generation. */
	getRecentLogs(taskId: string, limit = PREVIEW_DEFAULT_LOG_LINES): RuntimePreviewLogsResponse {
		const runtime = this.runtimes.get(taskId) ?? null;
		const capped = Math.min(Math.max(1, limit), PREVIEW_MAX_LOG_LINES);
		const lines = runtime ? runtime.logs.slice(Math.max(0, runtime.logs.length - capped)) : [];
		return {
			ok: true,
			taskId,
			state: runtime?.state ?? "absent",
			generationId: runtime?.generationId ?? null,
			lines,
			truncated: runtime ? runtime.logs.length > capped || runtime.logsTruncated : false,
		};
	}

	// --- explicit mutations --------------------------------------------------

	async start(taskId: string): Promise<RuntimePreviewActionResponse> {
		return await this.runExclusive(taskId, async () => {
			const current = this.runtimes.get(taskId) ?? null;
			if (current && current.state !== "stopped" && current.state !== "failed") {
				// A second Start is a no-op: never a second live generation per task.
				return await this.actionResponse(taskId, false, current.failure ?? null);
			}
			return await this.startInner(taskId);
		});
	}

	async stop(taskId: string): Promise<RuntimePreviewActionResponse> {
		this.cancelInFlightLaunch(taskId);
		return await this.runExclusive(taskId, async () => {
			const runtime = this.runtimes.get(taskId) ?? null;
			if (runtime?.released && (runtime.state === "stopped" || runtime.state === "failed")) {
				// An idempotent Stop of something that ended *and* released. A failed
				// generation whose release was never proven falls through, so Stop
				// re-attempts the release instead of agreeing to a leak.
				return await this.actionResponse(taskId, false, runtime.failure ?? null);
			}
			return await this.stopInner(taskId);
		});
	}

	/**
	 * Signal an in-flight launch without waiting for the mutation queue.
	 *
	 * `start()` holds the per-task chain for the whole launch, readiness waiting of up
	 * to `readinessTimeoutMs` included, so a Stop that merely queued behind it would
	 * not be felt until the timeout expired. Aborting the generation's own signal
	 * ends the readiness loop and the runner's attached streams promptly; the state
	 * transition still happens inside the chain, serialized against the launch it
	 * cancels, which is what keeps a Stop and a failing Start from both writing state.
	 */
	private cancelInFlightLaunch(taskId: string): void {
		const runtime = this.runtimes.get(taskId) ?? null;
		if (runtime && !runtime.released && runtime.state === "starting" && !runtime.abort.signal.aborted) {
			runtime.abort.abort();
		}
	}

	/** The only way a saved override is applied to a live environment. */
	async restart(taskId: string): Promise<RuntimePreviewActionResponse> {
		this.cancelInFlightLaunch(taskId);
		return await this.runExclusive(taskId, async () => {
			const runtime = this.runtimes.get(taskId) ?? null;
			if (runtime && (!runtime.released || (runtime.state !== "stopped" && runtime.state !== "failed"))) {
				// Anything still owned — including a failed generation whose release was
				// never proven — goes away before a new generation may claim the record.
				await this.stopInner(taskId);
			}
			return await this.startInner(taskId);
		});
	}

	/**
	 * ER-05: the explicit data reset, and the only lane that may remove retained service data.
	 *
	 * Two rules make this safe to expose as a button. It refuses while a generation is live: data a
	 * running dev server has open is not resettable, and removing it under the app would leave a
	 * connected database that no longer exists. And it removes only what this feature named and
	 * labelled, scoped to *this* task — so resetting one copy of a service-backed profile cannot touch
	 * another task's database, which is the isolation two copies of one profile depend on.
	 */
	async resetTaskData(taskId: string): Promise<RuntimePreviewResetDataResponse> {
		return await this.runExclusive(taskId, async () => {
			const runtime = this.runtimes.get(taskId) ?? null;
			const retainedQuotaMb = runtime?.retainedQuotaMb ?? null;
			if (runtime && !runtime.released && runtime.state !== "stopped" && runtime.state !== "failed") {
				return {
					ok: false,
					taskId,
					removed: 0,
					blocked: true,
					reason:
						"The preview environment is still running: stop it before resetting its data, or the app keeps a database that no longer exists.",
					retainedQuotaMb,
				};
			}
			const stored = await readPreviewOwnershipState(buildPreviewOwnershipId(this.deps.workspaceId, taskId));
			// A record that could not be read is not a record that is absent: without it no
			// generation can be *shown* to own nothing (for example after a Kanban restart with a
			// corrupt or unreadable file), so the reset refuses like every other lane here — the
			// repo's "absence must be proven" rule applied to the destructive one.
			if (stored.unreadable) {
				return {
					ok: false,
					taskId,
					removed: 0,
					blocked: true,
					reason:
						"The task's preview ownership record could not be read, so no generation can be shown to own nothing; the retained data was not removed.",
					retainedQuotaMb,
				};
			}
			if (stored.record) {
				return {
					ok: false,
					taskId,
					removed: 0,
					blocked: true,
					reason: `Generation ${stored.record.generationId} still owns this task's preview resources; stop it first.`,
					retainedQuotaMb,
				};
			}
			const runner = await this.deps.getRunner();
			if (!runner) {
				return {
					ok: false,
					taskId,
					removed: 0,
					blocked: true,
					reason: "No preview runner is configured, so retained service data cannot be reached.",
					retainedQuotaMb,
				};
			}
			if (!runner.removeRetainedServiceData) {
				return {
					ok: false,
					taskId,
					removed: 0,
					blocked: true,
					reason: `The ${runner.displayName} runner has no retained service data to reset.`,
					retainedQuotaMb,
				};
			}
			const result = await runner.removeRetainedServiceData({ workspaceId: this.deps.workspaceId, taskId });
			// A reset also drops the trees this task prepared for itself: they are its own copy of a
			// dependency snapshot, and the shared cache keeps its entries for every other task. A
			// prune would only trim to the cap and keep the two newest, so the whole task tree goes.
			await removePreviewDependencyTaskTree(this.deps.workspaceId, taskId);
			return {
				ok: !result.blocked,
				taskId,
				removed: result.removed,
				blocked: result.blocked,
				reason: result.reason,
				retainedQuotaMb,
			};
		});
	}

	/**
	 * ER-05: project cleanup. Retained service data belongs to the project that declared it, so removing
	 * a project has to reach data whose generation ended long ago — otherwise every deleted project
	 * leaves a named volume holding a database forever, with no lane able to attribute it to anything.
	 */
	async removeWorkspaceRetainedData(): Promise<RuntimePreviewResetDataResponse | null> {
		const runner = await this.deps.getRunner();
		if (!runner?.removeRetainedServiceData) {
			// A null runner means the preview feature is off (it is opt-in via
			// KANBAN_PREVIEW_ENABLED) or this host has no usable engine — so nothing Kanban started
			// is holding retained data *here*, and this returns before the seed removal below, so the
			// seed is untouched. Returning null and letting project removal proceed is deliberate:
			// blocking on a null runner would refuse removal on every host that never opted into
			// previews, which is far worse than the rare host that disabled the feature *after*
			// creating a retained volume. Where absence is actually proven is
			// `removeRetainedServiceData`'s engine scan, which only runs when a runner exists.
			return null;
		}
		const result = await runner.removeRetainedServiceData({ workspaceId: this.deps.workspaceId });
		// The workspace seed only exists to derive retained-volume passwords. Once every retained
		// volume is proven gone there is nothing left to derive a password for, so the seed goes too;
		// a blocked removal keeps it, because deleting it while a retained volume lives would change
		// that volume's password on the next launch.
		if (!result.blocked) {
			await removePreviewServiceSeed(this.deps.workspaceId);
		}
		return {
			ok: !result.blocked,
			taskId: "*",
			removed: result.removed,
			blocked: result.blocked,
			reason: result.reason,
			retainedQuotaMb: null,
		};
	}

	// --- cleanup lanes ------------------------------------------------------

	/**
	 * Cleanup lane run before a task's worktree may be removed. The difference
	 * from the existing skip-session-cleanup semantics is that a preview is
	 * infrastructure: it has to be drained, and when its release cannot be proven
	 * the caller keeps the worktree contents rather than deleting them.
	 */
	async stopForTaskCleanup(taskId: string): Promise<PreviewCleanupOutcome> {
		// The overwhelmingly common case on a worktree delete is a task that never had
		// a preview, and finding that out must not cost a board read, a profile read, or
		// an override read. One ownership-record read answers it. A record this build
		// cannot read, or a generation held in memory, still takes the full path below.
		//
		// A queued operation counts as a generation in progress even though it has neither
		// runtime nor record yet: `startInner` sits behind `getRunner`, the stored-generation
		// drain and the profile read before it registers anything, so a Start in that window
		// would otherwise be answered with "released" here, the caller would delete the
		// worktree, and the Start would go on to create a network and a container inside a
		// directory that no longer exists.
		if (!this.runtimes.has(taskId) && !this.chains.has(taskId)) {
			const candidate = await readPreviewOwnershipState(buildPreviewOwnershipId(this.deps.workspaceId, taskId));
			if (!candidate.unreadable && candidate.record === null) {
				return { taskId, stopped: true, released: true, reason: null };
			}
		}
		// A generation still launching is exactly what a worktree delete must not wait
		// on: cancel it now, then let the serialized stop release what it created.
		this.cancelInFlightLaunch(taskId);
		const response = await this.runExclusive(taskId, async () => {
			const runtime = this.runtimes.get(taskId) ?? null;
			if (!runtime) {
				return await this.stopStored(taskId);
			}
			return await this.stopInner(taskId);
		});
		const stored = await readPreviewOwnershipState(buildPreviewOwnershipId(this.deps.workspaceId, taskId));
		if (stored.unreadable) {
			return {
				taskId,
				stopped: false,
				released: false,
				reason: "The preview ownership record could not be read, so cleanup cannot prove what it owns.",
			};
		}
		if (stored.record) {
			return {
				taskId,
				stopped: response.state === "stopped",
				released: false,
				reason: `The preview environment is still owned by generation ${stored.record.generationId}.`,
			};
		}
		// The record is gone and readable, which is the only proof that matters here: the
		// engine objects this build could name are no longer owned. A failure carried over
		// from the launch that preceded the Stop says nothing about what still exists, so
		// it must not turn a completed cleanup into a blocked one.
		const runtime = this.runtimes.get(taskId) ?? null;
		if (runtime && !runtime.released) {
			return {
				taskId,
				stopped: false,
				released: false,
				reason:
					response.failure?.message ??
					"The preview generation has not been proven released, so its resources may still exist.",
			};
		}
		return { taskId, stopped: response.state !== "failed", released: true, reason: null };
	}

	/** Normal shutdown / project removal: end every live preview, report blockers. */
	async stopAll(): Promise<PreviewWorkspaceDrainResult> {
		const owned = await this.listOwnedTaskIdsWithBlockers();
		const taskIds = new Set<string>(this.runtimes.keys());
		for (const taskId of owned.taskIds) {
			taskIds.add(taskId);
		}
		const stopped: string[] = [];
		// Blockers that never reached a per-task lane come first: they are what a shutdown
		// caller must preserve worktrees for even though no task id was visitable.
		const blocked: PreviewCleanupOutcome[] = [...owned.blockers];
		for (const taskId of taskIds) {
			const outcome = await this.stopForTaskCleanup(taskId);
			if (outcome.released) {
				stopped.push(taskId);
			} else {
				blocked.push(outcome);
			}
		}
		// See `listOwnedTaskIdsWithBlockers`: an ownership directory this build cannot list
		// proves nothing, so the caller must not treat "no blockers named" as "nothing owned".
		return { stopped, blocked, ownershipUnknown: owned.ownershipUnknown };
	}

	async listOwnedTaskIds(): Promise<string[]> {
		return (await this.listOwnedTaskIdsWithBlockers()).taskIds;
	}

	/**
	 * The tasks a bulk lane (shutdown, project removal) must visit, plus the blockers it must
	 * report without visiting anything.
	 *
	 * A record this build cannot parse - corrupt, or written by an incompatible version - is
	 * not a task id, so it cannot be handed to `stopForTaskCleanup`, and skipping it would
	 * report "no blocker" for the one case where cleanup can prove least. That is also why the
	 * blocker is synthesized here instead of re-derived: the decoded task id is only ever used
	 * to *name* the blocker, never to rebuild an ownership id and declare it released. A
	 * directory it cannot even list fails closed for this workspace, because an unlistable
	 * directory proves nothing about what is owned.
	 */
	async listOwnedTaskIdsWithBlockers(): Promise<{
		taskIds: string[];
		blockers: PreviewCleanupOutcome[];
		ownershipUnknown: boolean;
	}> {
		const { records, unreadableFiles, listingError } = await listPreviewOwnershipRecords();
		const taskIds = records
			.filter((record) => record.workspaceId === this.deps.workspaceId)
			.map((record) => record.taskId)
			.sort();
		const blockers: PreviewCleanupOutcome[] = [];
		if (listingError !== null) {
			blockers.push({
				taskId: "*",
				stopped: false,
				released: false,
				reason: `The preview ownership directory could not be read (${listingError}), so this runtime cannot prove that no preview of this workspace is live.`,
			});
		}
		for (const file of unreadableFiles) {
			const taskId = previewOwnershipTaskIdFromFileName(file, this.deps.workspaceId);
			if (taskId === null) {
				// Another workspace's record: its own drain reports it, and startup recovery
				// reports every entry regardless of attribution.
				continue;
			}
			blockers.push({
				taskId,
				stopped: false,
				released: false,
				reason: "The preview ownership record could not be read, so cleanup cannot prove what it owns.",
			});
		}
		return { taskIds: Array.from(new Set(taskIds)), blockers, ownershipUnknown: listingError !== null };
	}

	// --- internals ----------------------------------------------------------

	private async startInner(taskId: string): Promise<RuntimePreviewActionResponse> {
		const runner = await this.deps.getRunner();
		if (!runner) {
			const message = "Preview launch is disabled on this runtime: no supported preview runner is configured.";
			return await this.actionResponse(taskId, false, buildFailure("disabled", "idle", message, this.now()), [
				message,
			]);
		}
		const previous = this.runtimes.get(taskId) ?? null;
		if (previous && !previous.released) {
			// There is one ownership record per task, so starting over a generation that
			// never proved its release would overwrite the only handle to engine objects
			// that still exist. Drain it first, and refuse rather than orphan them.
			this.cancelInFlightLaunch(taskId);
			const drained = await this.releaseRuntime(taskId, previous);
			if (!drained) {
				const message =
					"The previous preview generation has not been released, so starting a new one would orphan the containers and network it still owns.";
				return await this.actionResponse(taskId, false, buildFailure("ownership", "idle", message, this.now()), [
					message,
				]);
			}
		}

		// `start()` short-circuits while a generation is live here, so a stored record at
		// this point belongs to an *earlier* generation - typically one from before a crash
		// or restart, whose engine objects may still exist. It is the only handle to them:
		// the launch below replaces it with the new generation's record, and the old token,
		// container and network could then never be released. Drain it first (the same
		// drain-or-refuse rule as the in-memory case above, and as `stopStored`), so a Start
		// that cannot prove the release says so instead of silently orphaning them. Startup
		// reconciliation may still be running, or may have ended `blocked` with the engine
		// down, so the record is not proof that anyone else has already cleaned up. Draining
		// happens before the profile is read, so a Start that goes on to refuse for another
		// reason has still released the leftover generation of *this* task - which is what
		// Stop and task cleanup do anyway, and never touches another task's resources.
		const storedGuard = await this.drainStoredGeneration(taskId, runner);
		if (!storedGuard.ok) {
			return await this.actionResponse(
				taskId,
				false,
				buildFailure("ownership", "idle", storedGuard.message, this.now()),
				[storedGuard.message],
			);
		}

		const context = await this.readStatusContext(taskId, { force: true });
		if (context.profileIssues.length > 0) {
			const message = context.profileIssues.map((issue) => `${issue.field}: ${issue.message}`).join("; ");
			return await this.actionResponse(taskId, false, buildFailure("configuration", "idle", message, this.now()), [
				message,
			]);
		}
		if (!context.profile) {
			const message = "No preview profile is configured for this project.";
			return await this.actionResponse(
				taskId,
				false,
				buildFailure("disabled", "idle", message, this.now()),
				context.blockers.length > 0 ? context.blockers : [message],
			);
		}
		if (!context.profile.enabled) {
			const message = "This preview profile is switched off; enable it to start the environment.";
			return await this.actionResponse(taskId, false, buildFailure("disabled", "idle", message, this.now()), [
				message,
			]);
		}
		if (context.blockers.length > 0) {
			return await this.actionResponse(
				taskId,
				false,
				buildFailure("worktree", "idle", context.blockers.join("; "), this.now()),
				context.blockers,
			);
		}

		const runtime: PreviewRuntime = {
			taskId,
			generationId: buildGenerationId(),
			ownershipToken: buildOwnershipToken(),
			state: "starting",
			stage: "validated",
			startedAt: this.now(),
			readyAt: null,
			applicationPort: context.profile.applicationPort,
			entryPath: context.profile.entryPath,
			readinessPath: context.profile.readinessPath,
			image: context.profile.image,
			runnerId: runner.id,
			profileFingerprint: context.fingerprint,
			handle: null,
			gatewayUrl: null,
			gatewayError: null,
			exitReason: null,
			failure: null,
			logs: [],
			logsTruncated: false,
			abort: new AbortController(),
			released: false,
			progress: [],
			dependencies: [],
			services: planPreviewServices(context.profile).map((service) => ({
				id: service.id,
				image: service.image,
				state: "pending" as const,
				detail: null,
				retained: service.data?.mode === "retained",
			})),
			serviceHandles: [],
			volumes: [],
			retainedQuotaMb: previewRetainedQuotaMb(planPreviewServices(context.profile)),
		};
		this.runtimes.set(taskId, runtime);
		this.snapshots.delete(taskId);

		try {
			await this.runLaunch(runtime, context, runner);
		} catch (error) {
			await this.handleLaunchFailure(taskId, runtime, error);
		}
		return await this.actionResponse(taskId, true, runtime.failure ?? null);
	}

	private async handleLaunchFailure(taskId: string, runtime: PreviewRuntime, error: unknown): Promise<void> {
		const kind = error instanceof PreviewLaunchError ? error.kind : "launch";
		const message = error instanceof Error ? error.message : String(error);
		if (kind === "cancelled") {
			// A Stop that raced the launch already wrote the stopping state.
			runtime.state = "stopped";
			runtime.stage = "stopped";
			runtime.failure = null;
		} else {
			runtime.state = "failed";
			runtime.stage = "failed";
			runtime.failure = buildFailure(kind, runtime.stage, message, this.now());
			this.appendLogLine(runtime, `kanban preview: launch failed: ${message}`);
		}
		this.snapshots.delete(taskId);
		await this.releaseRuntime(taskId, runtime);
	}

	private async stopInner(taskId: string): Promise<RuntimePreviewActionResponse> {
		const runtime = this.runtimes.get(taskId) ?? null;
		if (!runtime) {
			return await this.stopStored(taskId);
		}
		const wasLive = runtime.state === "starting" || runtime.state === "ready" || runtime.state === "stopping";
		runtime.state = "stopping";
		runtime.stage = "stopping";
		this.snapshots.delete(taskId);
		// Cancels the readiness loop and the runner's attached streams.
		runtime.abort.abort();
		const released = await this.releaseRuntime(taskId, runtime);
		runtime.state = released ? "stopped" : "failed";
		runtime.stage = released ? "stopped" : "failed";
		if (!released) {
			runtime.failure = buildFailure(
				"ownership",
				runtime.stage,
				"Preview cleanup could not prove ownership of its resources, so they were left in place.",
				this.now(),
			);
		} else {
			// The failure that led here described an attempt that is now over. Leaving it
			// on a released runtime turned a finished preview into a permanent-looking
			// error: cleanup lanes read `response.failure` as "still not released", so a
			// task whose launch once timed out could never have its worktree deleted.
			runtime.failure = null;
			runtime.exitReason = null;
		}
		this.snapshots.delete(taskId);
		return await this.actionResponse(taskId, wasLive, runtime.failure ?? null);
	}

	/**
	 * Stop with nothing in memory: a crash can leave engine objects behind, and
	 * the durable ownership record is the only way to find them. They are released
	 * (never relaunched), and a record this build cannot read is reported as a
	 * blocker instead of being deleted.
	 */
	/**
	 * Prove that no earlier generation still owns engine objects for this task, releasing
	 * what it owns if the engine confirms it is gone. Used by a Start before it writes the
	 * task's only ownership record.
	 */
	private async drainStoredGeneration(
		taskId: string,
		runner: PreviewRunner,
	): Promise<{ ok: true } | { ok: false; message: string }> {
		const ownershipId = buildPreviewOwnershipId(this.deps.workspaceId, taskId);
		const stored = await readPreviewOwnershipState(ownershipId);
		if (stored.unreadable) {
			return {
				ok: false,
				message:
					"A preview ownership record exists but this build cannot read it, so starting a new generation would orphan the containers and network it may still own.",
			};
		}
		if (!stored.record) {
			return { ok: true };
		}
		const outcome = await runner.release(this.handleFromRecord(stored.record));
		if (outcome.released) {
			await removePreviewOwnership(ownershipId);
			this.retireGatewayHost(stored.record.generationId);
			this.deps.warn?.(
				`released preview generation ${stored.record.generationId} left by an earlier run before starting a new one (task ${taskId})`,
			);
			return { ok: true };
		}
		return {
			ok: false,
			message:
				outcome.reason ??
				"The previous preview generation has not been released, so starting a new one would orphan the containers and network it still owns.",
		};
	}

	private async stopStored(taskId: string): Promise<RuntimePreviewActionResponse> {
		const ownershipId = buildPreviewOwnershipId(this.deps.workspaceId, taskId);
		const stored = await readPreviewOwnershipState(ownershipId);
		if (stored.unreadable) {
			const message = "A preview ownership record exists but this build cannot read it, so cleanup is blocked.";
			return await this.actionResponse(taskId, false, buildFailure("ownership", "idle", message, this.now()), [
				message,
			]);
		}
		if (!stored.record) {
			// Nothing was ever started for this task: an idempotent no-op.
			return await this.actionResponse(taskId, false, null);
		}
		// ER-07: the stored generation is being stopped, so any check bound to it
		// (for example one still running across a Stop that raced this process's
		// in-memory state) settles as cancelled instead of outliving its preview.
		cancelActiveChecksForGeneration(taskId, stored.record.generationId);
		const runner = await this.deps.getRunner();
		if (!runner) {
			const message = "Leftover preview resources exist but no runner is configured to release them.";
			return await this.actionResponse(
				taskId,
				false,
				buildFailure("runner_unavailable", "stopping", message, this.now()),
				[message],
			);
		}
		const outcome = await runner.release(this.handleFromRecord(stored.record));
		if (outcome.released) {
			await removePreviewOwnership(ownershipId);
			this.retireGatewayHost(stored.record.generationId);
			return await this.actionResponse(taskId, true, null);
		}
		const message = outcome.reason ?? "Preview cleanup could not prove ownership of its resources.";
		return await this.actionResponse(taskId, false, buildFailure("ownership", "stopping", message, this.now()), [
			message,
		]);
	}

	/** Serialize every mutation of one task behind the one before it. */
	private async runExclusive<T>(taskId: string, operation: () => Promise<T>): Promise<T> {
		const previous = this.chains.get(taskId) ?? Promise.resolve();
		let settle: () => void = () => undefined;
		const gate = new Promise<void>((resolve) => {
			settle = resolve;
		});
		const mine = previous.then(() => gate);
		this.chains.set(taskId, mine);
		await previous.catch(() => undefined);
		try {
			return await operation();
		} finally {
			settle();
			if (this.chains.get(taskId) === mine) {
				this.chains.delete(taskId);
			}
		}
	}

	private handleFromRecord(record: PreviewOwnershipRecord): PreviewStartedHandle {
		return {
			generationId: record.generationId,
			ownershipToken: record.ownershipToken,
			backendId: record.backendId ?? record.containerName,
			// The engine that created these objects, not the one this process would choose. Asking
			// the wrong engine returns an empty listing, and an empty listing is a proof of absence.
			engine: record.engine ?? null,
			containerName: record.containerName,
			networkName: record.networkName,
			image: record.image,
			internalPort: record.internalPort,
			startedAt: record.startedAt,
			// ER-05: the volumes have to travel with a handle rebuilt from a record, or a crash between
			// provisioning and readiness leaves an ephemeral database volume that no later lane deletes.
			// A retained volume is carried as retained, so the release lane walks past it by design.
			volumes: (record.volumes ?? []).map((volume) => ({ name: volume.name, retained: volume.retained })),
		};
	}

	private async runLaunch(
		runtime: PreviewRuntime,
		context: PreviewStatusContext,
		runner: PreviewRunner,
	): Promise<void> {
		const profile = context.profile;
		if (!profile) {
			throw new PreviewLaunchError("configuration", "No preview profile is configured for this task.");
		}
		const taskId = runtime.taskId;

		runtime.stage = "worktree_ready";
		const plan = await planPreviewMounts({ worktreePath: context.worktree.path, profile });
		const refused = plan.issues.filter((issue) => issue.field === "writablePaths");
		if (plan.mounts.length === 0 || refused.length > 0) {
			const message =
				refused.map((issue) => `${issue.field}: ${issue.message}`).join("; ") ||
				"The task worktree could not be mounted for a preview.";
			throw new PreviewLaunchError("worktree", message);
		}
		runtime.stage = "mounts_planned";
		for (const issue of plan.issues) {
			this.appendLogLine(runtime, `${issue.field}: ${issue.message}`);
		}

		const operatorEnv = await this.applyLaunchEnv(runtime, profile);
		runtime.stage = "secrets_resolved";

		const containerName = buildPreviewContainerName(this.deps.workspaceId, taskId, runtime.generationId);
		const networkName = buildPreviewNetworkName(this.deps.workspaceId, taskId, runtime.generationId);
		const ownershipId = buildPreviewOwnershipId(this.deps.workspaceId, taskId);

		// ER-05: what the generation will own is written down *before* it is created, and that ordering
		// is the whole point. A database provisioned without a record is an engine object no later lane
		// can prove, so the planned volumes and services are in the record before the first service
		// container exists — release, restart, task cleanup, project removal and startup reconciliation
		// all read them from there.
		const services = planPreviewServices(profile);
		const servicePlan = await this.planServiceGeneration(runtime, services);
		await this.writeOwnershipRecord(ownershipId, runtime, runner, profile, {
			backendId: null,
			phase: "launching",
			containerName,
			networkName,
			worktreePath: plan.worktreePath,
			volumes: servicePlan.volumes,
			retainedQuotaMb: runtime.retainedQuotaMb,
		});

		if (runtime.abort.signal.aborted) {
			throw new PreviewLaunchError("cancelled", "The preview launch was cancelled before it started.");
		}

		// --- ER-05: dependency preparation (host-side, before any engine object) ---
		const dependencyMounts = await this.prepareDependencies(runtime, context, profile, runner, plan.containerRoot);

		// --- ER-05: sidecars, then the approved setup steps, then the app ---
		let appServiceEnv: Record<string, string> = {};
		if (servicePlan.requests.length > 0) {
			appServiceEnv = await this.provisionServices(runtime, runner, servicePlan, networkName, context);
		}
		// ER-05: the setup container is `--read-only --user uid:gid` with only its home tmpfs and
		// /tmp writable, and `buildSetupRunCommand` adds no env of its own. Without HOME, an image
		// that has no passwd entry for that uid resolves it to the read-only root, and a migration
		// writing ~/.npm or ~/.cache (prisma migrate deploy, npm run db:migrate) fails with EROFS.
		// The setup steps get the same runner-owned env the app launch gets, merged the same way.
		const setupEnv = buildPreviewLaunchEnv(
			{ ...operatorEnv, ...appServiceEnv },
			buildPreviewRunnerOwnedEnv({
				workspaceId: this.deps.workspaceId,
				taskId,
				generationId: runtime.generationId,
				containerWorktreeRoot: plan.containerRoot,
				directory: profile.directory,
				internalPort: profile.applicationPort,
				homeDir: "/home/preview",
			}),
		);
		for (const planned of planPreviewSetupSteps(profile)) {
			await this.runSetupStep(runtime, runner, profile, planned, {
				plan,
				networkName,
				appEnv: setupEnv,
				dependencyMounts,
			});
		}

		runtime.stage = "container_starting";
		const request = this.buildLaunchRequest({
			taskId,
			runtime,
			profile,
			plan,
			containerName,
			networkName,
			// The generated service env is applied *after* the operator's entries and before the
			// runner-owned values: a profile cannot shadow where a service points (the validator refuses
			// those names outright), and the runner's own PATH/HOME/PORT still outrank everything.
			operatorEnv: { ...operatorEnv, ...appServiceEnv },
			extraMounts: dependencyMounts,
		});
		// `launch` is where the long engine work happens (the image pull is part of `create`), and
		// cancellation reaches it by killing the child, so a cancelled launch must read as a
		// cancellation rather than as whatever error the killed command reports.
		let handle: PreviewStartedHandle;
		try {
			handle = await runner.launch(request, {
				signal: runtime.abort.signal,
				onLog: (line) => {
					this.appendLogLine(runtime, line);
				},
				onExit: (event) => {
					if (this.runtimes.get(taskId)?.generationId !== event.generationId) {
						// A late event from an older generation must not end this one.
						return;
					}
					runtime.exitReason = event.reason;
					this.appendLogLine(runtime, `the dev server ${event.reason}`);
					if (runtime.state === "starting" || runtime.state === "ready") {
						runtime.state = "failed";
						runtime.stage = "failed";
						runtime.failure = buildFailure(
							"exit",
							runtime.stage,
							`The preview process ${event.reason}.`,
							this.now(),
						);
						this.snapshots.delete(taskId);
					}
				},
			});
		} catch (error) {
			if (runtime.abort.signal.aborted) {
				throw new PreviewLaunchError("cancelled", "The preview launch was cancelled while it started.");
			}
			throw error;
		}
		// The handle the release lane reads: it carries the volumes this generation created, or a
		// Stop would leave every ephemeral service volume behind (the runner releases volumes from
		// the handle, and the launch request knows nothing about the sidecars).
		runtime.handle = { ...handle, volumes: servicePlan.volumes };
		if (runtime.abort.signal.aborted) {
			// Stopped while the engine was creating the container.
			throw new PreviewLaunchError("cancelled", "The preview launch was cancelled while it started.");
		}
		await this.writeOwnershipRecord(ownershipId, runtime, runner, profile, {
			backendId: handle.backendId,
			engine: handle.engine ?? runner.engineName ?? null,
			phase: "live",
			containerName,
			networkName,
			worktreePath: plan.worktreePath,
			volumes: servicePlan.volumes,
			retainedQuotaMb: runtime.retainedQuotaMb,
		});
		this.snapshots.delete(taskId);

		await this.waitForReadiness(runtime, runner, handle, profile);
		// ER-05: a snapshot is published only now. A launch that died in a migration or a seed left a
		// half-built tree in the worktree, and publishing that would make every later task restore a
		// tree this launch proved nothing about.
		await this.publishDependencies(runtime);
		// ER-02: the hostname exists only for a *ready* generation — a generation
		// that never reached readiness never had a browser-reachable door to open.
		await this.reserveGatewayHost(runtime);
	}

	// --- ER-05: dependency, service, and setup phases -------------------------

	/**
	 * The per-generation plan for every declared service: names, generated credentials, and the env
	 * each side reads.
	 *
	 * Credentials are generated *here*, once, per generation, and never persisted: the ownership record
	 * says which volume and container names exist, not what password unlocks them. Two tasks on one
	 * profile therefore get different names, different volumes, and different passwords from the same
	 * profile text, which is what makes "seed both, mutate one, verify the other is unaffected" true
	 * rather than merely likely.
	 */
	private async planServiceGeneration(
		runtime: PreviewRuntime,
		services: ReturnType<typeof planPreviewServices>,
	): Promise<{
		requests: PreviewServiceRequest[];
		volumes: PreviewVolumeRef[];
		bindings: PreviewServiceCredentialBinding[];
	}> {
		const requests: PreviewServiceRequest[] = [];
		const volumes: PreviewVolumeRef[] = [];
		const bindings: PreviewServiceCredentialBinding[] = [];
		// Service env secret references are resolved here (the app env resolves its own in
		// applyLaunchEnv), and the resolved values join this launch's redaction set so a sidecar
		// that prints its env cannot leak them into a status read or a log line.
		const serviceSecretValues: string[] = [];
		let primary = true;
		for (const service of services) {
			const retained = service.data?.mode === "retained";
			const naming = buildPreviewServiceNaming({
				workspaceId: this.deps.workspaceId,
				taskId: runtime.taskId,
				generationId: runtime.generationId,
				serviceId: service.id,
				retained,
			});
			// ER-05: a retained volume is reused by name across generations, and the database image
			// skips initialization when the data directory already exists — so a fresh random password
			// would leave the app connecting with a credential the stored database never learned.
			// Retained+credentialed services therefore derive a stable per-volume password from the
			// workspace seed; ephemeral volumes (destroyed with the generation) stay random.
			const password = service.credentials
				? retained
					? await derivePreviewServicePassword(this.deps.workspaceId, naming.volumeName)
					: buildPreviewServicePassword()
				: "";
			const binding = service.credentials ? buildPreviewServiceCredentials(service, password, primary) : null;
			if (binding !== null) {
				bindings.push(binding);
				if (binding.databaseUrl !== null) {
					primary = false;
				}
			}
			if (service.data && naming.volumeName.length > 0) {
				volumes.push({ name: naming.volumeName, retained });
			}
			const resolvedServiceEnv = await this.resolveServiceEnv(service.env ?? [], service.id);
			serviceSecretValues.push(...resolvedServiceEnv.secretValues);
			requests.push({
				id: service.id,
				image: service.image,
				command: service.command,
				args: service.args,
				port: service.port,
				containerName: naming.containerName,
				host: naming.containerName,
				volumeName: service.data ? naming.volumeName : null,
				volumeMountPath: service.data ? service.data.mountPath : null,
				retainedVolume: retained,
				env: {
					...resolvedServiceEnv.env,
					...(binding?.serviceEnv ?? {}),
				},
				readinessCommand: service.readiness.command,
				readinessArgs: service.readiness.args,
				readinessTimeoutMs: service.readiness.timeoutMs,
			});
		}
		this.addSecretValues(runtime.taskId, serviceSecretValues);
		return { requests, volumes, bindings };
	}

	/**
	 * Resolve one service's declared env entries the same way the app's profile env is resolved:
	 * plain values pass through, secret references go through the resolver, and a reference that
	 * cannot be resolved fails the launch ("secret") rather than starting a sidecar that is silently
	 * missing a variable. The returned `secretValues` are the resolved secret references only — those
	 * join the redaction set; plain values are not secrets and are not redacted.
	 */
	private async resolveServiceEnv(
		entries: readonly RuntimePreviewEnvEntry[],
		serviceId: string,
	): Promise<{ env: Record<string, string>; secretValues: string[] }> {
		const resolver = this.deps.getSecretResolver();
		const env: Record<string, string> = {};
		const secretValues: string[] = [];
		const problems: string[] = [];
		for (const entry of entries) {
			if (entry.kind === "plain") {
				env[entry.name] = entry.value ?? "";
				continue;
			}
			const reference = entry.secretRef ?? "";
			if (!resolver) {
				problems.push(
					`service "${serviceId}" env "${entry.name}" needs the secret reference ${reference} but no resolver is configured.`,
				);
				continue;
			}
			const value = await resolver.resolve(reference);
			if (value === null) {
				problems.push(
					`service "${serviceId}" env "${entry.name}" could not resolve the secret reference ${reference}.`,
				);
				continue;
			}
			env[entry.name] = value;
			secretValues.push(value);
		}
		if (problems.length > 0) {
			throw new PreviewLaunchError("secret", problems.join(" "));
		}
		return { env, secretValues };
	}

	/**
	 * Bring the services up in declaration order and return the env the app is launched with.
	 *
	 * Every failure path here (or a cancellation) leaves the *provisioned so far* set owned by this
	 * generation, which the caller's failure handling releases through the ownership record written
	 * before the first container existed — the acceptance case "a failed partial launch releases
	 * provisional resources".
	 */
	private async provisionServices(
		runtime: PreviewRuntime,
		runner: PreviewRunner,
		plan: {
			requests: PreviewServiceRequest[];
			volumes: PreviewVolumeRef[];
			bindings: PreviewServiceCredentialBinding[];
		},
		networkName: string,
		context: PreviewStatusContext,
	): Promise<Record<string, string>> {
		if (!runner.provisionServices) {
			throw new PreviewLaunchError(
				"configuration",
				`The ${runner.displayName} runner cannot start the services this profile declares; the profile names ${plan.requests
					.map((service) => service.id)
					.join(", ")}, which needs a container runner.`,
			);
		}
		// Generated passwords join the redaction set the operator's secret references already use, so
		// a dev server that prints its own DATABASE_URL on boot cannot leak them into a status read.
		this.addSecretValues(runtime.taskId, previewGeneratedSecretValues(plan.bindings));
		for (const service of plan.requests) {
			this.setServiceState(runtime, service.id, "starting", null);
		}
		runtime.stage = "services_starting";
		runtime.volumes = plan.volumes;
		this.snapshots.delete(runtime.taskId);
		this.appendProgress(
			runtime,
			"services_starting",
			`starting ${plan.requests.length} service(s) on the generation network: ${plan.requests
				.map((service) => `${service.id} (${service.image})`)
				.join(", ")}`,
		);
		let handles: PreviewServiceHandle[];
		try {
			handles = await runner.provisionServices(
				{
					scope: {
						workspaceId: this.deps.workspaceId,
						workspacePath: this.deps.workspacePath,
						taskId: runtime.taskId,
					},
					generationId: runtime.generationId,
					ownershipToken: runtime.ownershipToken,
					networkName,
					services: plan.requests,
					limits: context.profile?.limits ?? { cpus: 1, memoryMb: 1024, pids: 256 },
				},
				{
					signal: runtime.abort.signal,
					onLog: (line) => this.appendLogLine(runtime, line),
				},
			);
		} catch (error) {
			for (const service of plan.requests) {
				this.setServiceState(runtime, service.id, "failed", error instanceof Error ? error.message : String(error));
			}
			this.snapshots.delete(runtime.taskId);
			if (runtime.abort.signal.aborted) {
				throw new PreviewLaunchError("cancelled", "The preview launch was cancelled while a service was starting.");
			}
			throw new PreviewLaunchError(
				"service",
				`A preview service failed to come up: ${error instanceof Error ? error.message : String(error)}`,
			);
		}
		runtime.serviceHandles = handles;
		runtime.stage = "services_ready";
		for (const handle of handles) {
			this.setServiceState(
				runtime,
				handle.id,
				"ready",
				handle.port === null
					? null
					: `${handle.host}:${handle.port}${handle.retainedVolume ? " (retained data)" : ""}`,
			);
		}
		this.appendProgress(
			runtime,
			"services_ready",
			`${handles.length} service(s) ready${handles.length > 0 ? `: ${handles.map((handle) => handle.id).join(", ")}` : ""}.`,
		);
		this.snapshots.delete(runtime.taskId);
		const appEnv: Record<string, string> = {};
		for (const binding of plan.bindings) {
			Object.assign(appEnv, binding.appEnv);
		}
		return appEnv;
	}

	/**
	 * Run one approved setup step (a migration, a seed) and report it on the timeline.
	 *
	 * A non-zero exit is a launch failure, not a warning: an app started against an unmigrated or
	 * unseeded database looks "ready" to the readiness probe and shows an operator a broken page, which
	 * is worse than a failed launch that says which command failed.
	 */
	private async runSetupStep(
		runtime: PreviewRuntime,
		runner: PreviewRunner,
		profile: RuntimePreviewEffectiveProfile,
		planned: {
			id: "migrate" | "seed";
			step: {
				command: string;
				args: string[];
				timeoutMs: number;
				runsOn: "app" | "service";
				serviceId: string | null;
			};
		},
		input: {
			plan: PreviewMountPlan;
			networkName: string;
			appEnv: Record<string, string>;
			dependencyMounts: ReadonlyArray<{ source: string; target: string; access: "write" }>;
		},
	): Promise<void> {
		if (!runner.runSetupStep) {
			throw new PreviewLaunchError(
				"configuration",
				`The ${runner.displayName} runner cannot run this profile's ${planned.id} step; setup commands need a container runner.`,
			);
		}
		if (runtime.abort.signal.aborted) {
			throw new PreviewLaunchError("cancelled", "The preview launch was cancelled before it ran the setup steps.");
		}
		const runsOnService = planned.step.runsOn === "service";
		const container = runsOnService
			? (runtime.serviceHandles.find((handle) => handle.id === planned.step.serviceId)?.containerName ?? null)
			: null;
		if (runsOnService && container === null) {
			throw new PreviewLaunchError(
				"setup",
				`The ${planned.id} step asked to run inside service "${planned.step.serviceId ?? ""}", which is not running.`,
			);
		}
		runtime.stage = planned.id === "migrate" ? "migrating" : "seeding";
		this.snapshots.delete(runtime.taskId);
		this.appendProgress(
			runtime,
			runtime.stage,
			`${planned.id}: ${planned.step.command} ${planned.step.args.join(" ")}`,
		);
		// A Stop that lands while this step is starting throws the runner's plain cancellation
		// Error (its abort guard, or ensureNetwork when the signal fires during `network ls` /
		// `network create`), which handleLaunchFailure would otherwise classify as a `launch`
		// failure and record as `failed`. Catch it here and re-raise it as a cancellation, the same
		// way provisionServices and the app launch are wrapped.
		let result: PreviewSetupStepResult;
		try {
			result = await runner.runSetupStep(
				{
					name: planned.id,
					containerName: buildPreviewSetupContainerName({
						workspaceId: this.deps.workspaceId,
						taskId: runtime.taskId,
						generationId: runtime.generationId,
						step: planned.id,
					}),
					generationId: runtime.generationId,
					image: profile.image,
					command: planned.step.command,
					args: planned.step.args,
					workdir:
						profile.directory === "."
							? input.plan.containerRoot
							: `${input.plan.containerRoot}/${profile.directory}`,
					mounts: [...input.plan.mounts, ...input.dependencyMounts],
					networkName: input.networkName,
					ownershipToken: runtime.ownershipToken,
					scope: {
						workspaceId: this.deps.workspaceId,
						workspacePath: this.deps.workspacePath,
						taskId: runtime.taskId,
					},
					env: input.appEnv,
					limits: profile.limits,
					timeoutMs: planned.step.timeoutMs,
					execInContainer: container,
				},
				{ signal: runtime.abort.signal, onLog: (line) => this.appendLogLine(runtime, line) },
			);
		} catch (error) {
			if (runtime.abort.signal.aborted) {
				throw new PreviewLaunchError(
					"cancelled",
					`The preview launch was cancelled while it was running ${planned.id}.`,
				);
			}
			throw error;
		}
		for (const line of result.output.split("\n").slice(-PREVIEW_MAX_LOG_LINES)) {
			if (line.trim().length > 0) {
				this.appendLogLine(runtime, `[${planned.id}] ${line}`);
			}
		}
		if (runtime.abort.signal.aborted) {
			throw new PreviewLaunchError(
				"cancelled",
				`The preview launch was cancelled while it was running ${planned.id}.`,
			);
		}
		if (!result.ok) {
			// The tail of a failed step lands in the failure message, which the status response and the
			// UI surface *without* the log lane's redaction pass — so a step that echoes its own env on
			// error would otherwise publish the generated password. Redact here, not only in the logs.
			const secrets = this.secretValues.get(runtime.taskId);
			const tail = result.output
				.trim()
				.split("\n")
				.slice(-3)
				.map((line) => redactPreviewLogLine(line, secrets))
				.join(" ");
			throw new PreviewLaunchError(
				"setup",
				`The ${planned.id} step failed${
					result.timedOut ? " (it timed out)" : ` with exit code ${result.exitCode ?? "null"}`
				}${tail.length > 0 ? `: ${tail}` : "."}`,
			);
		}
		this.appendProgress(runtime, runtime.stage, `${planned.id} completed.`);
		this.snapshots.delete(runtime.taskId);
	}

	/**
	 * ER-05: prepare the profile's dependency roots and report the cache outcome.
	 *
	 * The two facts the acceptance criteria ask about are reported here rather than inferred from how
	 * long the launch took: whether any root read a cache entry, and whether anything was installed.
	 * A skipped root (installs turned off) is a *reported* miss, not a silent one, and only a failed
	 * root fails the launch.
	 */
	private async prepareDependencies(
		runtime: PreviewRuntime,
		context: PreviewStatusContext,
		profile: RuntimePreviewEffectiveProfile,
		runner: PreviewRunner,
		containerRoot: string,
	): Promise<Array<{ source: string; target: string; access: "write" }>> {
		const dependencies = planPreviewDependencies(profile);
		if (dependencies.prepare === "off") {
			runtime.dependencies = dependencies.roots.map((root) => ({
				root,
				source: "off" as const,
				detail: "The profile switched dependency preparation off.",
				cacheKey: null,
			}));
			this.appendProgress(runtime, "dependencies_ready", "dependency preparation is off for this profile.");
			return [];
		}
		runtime.stage = "dependencies_preparing";
		this.snapshots.delete(runtime.taskId);
		const preparation = await preparePreviewDependencies({
			workspaceId: this.deps.workspaceId,
			taskId: runtime.taskId,
			worktreePath: context.worktree.path,
			repoPath: this.deps.workspacePath,
			dependencies,
			containerRoot,
			runnerEnvironment: previewDependencyEnvironmentSignature({
				runnerId: runner.id,
				engine: runner.engineName ?? null,
				toolchains: dependencies.toolchains,
			}),
			// `KANBAN_WORKTREE_DEPS_INSTALL=off` is honoured here too: a preview must not run a
			// project's lifecycle scripts on a host whose operator turned installs off.
			allowInstall: resolveAllowInstall() && dependencies.prepare !== "cache_only",
			signal: runtime.abort.signal,
		});
		runtime.dependencies = preparation.units.map((unit) => ({
			root: unit.root,
			source: previewDependencyStatusSource(unit.source),
			detail: unit.reason,
			cacheKey: unit.cacheKey,
		}));
		for (const unit of preparation.units) {
			this.appendProgress(
				runtime,
				"dependencies_preparing",
				`${unit.root}: ${unit.source}${unit.reason ? ` — ${unit.reason}` : ""} (${unit.durationMs}ms)`,
			);
		}
		this.appendProgress(
			runtime,
			"dependencies_ready",
			preparation.cacheHit && !preparation.installed
				? "warm launch: dependencies came from the cache, with no install or download."
				: preparation.installed
					? `cold launch: installed ${preparation.units.filter((unit) => unit.source === "install").length} root(s); the snapshot is published once the environment is ready.`
					: "nothing to prepare for this profile.",
		);
		this.pendingPublishes.set(runtime.taskId, preparation.pendingPublishes);
		this.snapshots.delete(runtime.taskId);
		if (!preparation.ok) {
			throw new PreviewLaunchError("dependencies", preparation.error ?? "Dependency preparation failed.");
		}
		return preparation.mounts;
	}

	/**
	 * Publish what this launch installed, after it reached readiness.
	 *
	 * Kept separate from the preparation call so a failed or cancelled launch cannot publish, and
	 * best-effort by design: a publish that loses the per-key race only means another launch got there
	 * first, which is a win, not a reason to fail a ready environment.
	 */
	private async publishDependencies(runtime: PreviewRuntime): Promise<void> {
		const pending = this.pendingPublishes.get(runtime.taskId) ?? [];
		this.pendingPublishes.delete(runtime.taskId);
		// Every launch that prepared dependencies touched a task-owned tree — an install materialized
		// one, and a cache restore materialized one from the shared entry — so the per-task cap is
		// applied after every launch, not only after a publish (a cache-only launch otherwise
		// materialized a tree that was never pruned). The keys this launch resolved are exempt: the
		// cap bounds stale accumulation, not what the current launch — or a running container — needs.
		const launchTreeKeys = new Set(
			runtime.dependencies.map((unit) => unit.cacheKey).filter((cacheKey): cacheKey is string => cacheKey !== null),
		);
		await prunePreviewDependencyTrees(this.deps.workspaceId, runtime.taskId, launchTreeKeys).catch(() => undefined);
		if (pending.length === 0) {
			return;
		}
		const published = await publishPreviewDependencySnapshots(pending).catch(() => 0);
		if (published > 0) {
			this.appendProgress(
				runtime,
				"ready",
				`published ${published} dependency snapshot(s); later launches of these lockfiles start warm.`,
			);
			for (const unit of runtime.dependencies) {
				if (unit.source === "install") {
					unit.detail = `${unit.detail ?? ""} Published.`.trim();
				}
			}
			this.snapshots.delete(runtime.taskId);
		}
	}

	private appendProgress(runtime: PreviewRuntime, stage: RuntimePreviewStage, message: string): void {
		const redacted = redactPreviewLogLine(message, this.secretValues.get(runtime.taskId));
		if (runtime.progress.length >= PREVIEW_MAX_PROGRESS_ENTRIES) {
			runtime.progress.splice(0, runtime.progress.length - PREVIEW_MAX_PROGRESS_ENTRIES + 1);
		}
		runtime.progress.push({ stage, message: redacted, at: this.now() });
		this.appendLogLine(runtime, `kanban preview: ${redacted}`);
	}

	private setServiceState(
		runtime: PreviewRuntime,
		id: string,
		state: RuntimePreviewServiceStatus["state"],
		detail: string | null,
	): void {
		const existing = runtime.services.find((service) => service.id === id);
		if (existing) {
			existing.state = state;
			existing.detail = detail;
			return;
		}
		runtime.services.push({ id, image: "", state, detail, retained: false });
	}

	/** Add values this generation's plan produced that must never reach a log line. */
	private addSecretValues(taskId: string, values: readonly string[]): void {
		const existing = this.secretValues.get(taskId) ?? [];
		this.secretValues.set(taskId, [
			...existing,
			...values.filter((value) => value.length >= MIN_REDACTED_SECRET_LENGTH && !existing.includes(value)),
		]);
	}

	/**
	 * Reserve the generation's gateway hostname after readiness. A gateway that is
	 * not configured answers null and nothing happens; a runner whose dev server
	 * stays inside a private network (no recorded endpoint) is reported as a
	 * gateway error rather than probed or forwarded to a guessed address.
	 */
	private async reserveGatewayHost(runtime: PreviewRuntime): Promise<void> {
		const bridge = this.deps.gateway?.() ?? null;
		if (!bridge || !bridge.enabled) {
			return;
		}
		const endpoint = runtime.handle?.gatewayEndpoint ?? null;
		if (!endpoint) {
			runtime.gatewayError =
				"the preview runner keeps the dev server inside a private network, so this generation has no gateway-reachable endpoint; see docs/runtime/preview-environments.md.";
			this.appendLogLine(runtime, `kanban preview: gateway unavailable: ${runtime.gatewayError}`);
			this.snapshots.delete(runtime.taskId);
			return;
		}
		const reserved = await bridge.onGenerationReady({
			workspaceId: this.deps.workspaceId,
			workspacePath: this.deps.workspacePath,
			taskId: runtime.taskId,
			generationId: runtime.generationId,
			upstream: endpoint,
			entryPath: runtime.entryPath,
		});
		if ("error" in reserved) {
			runtime.gatewayError = reserved.error;
			this.appendLogLine(runtime, `kanban preview: gateway reservation refused: ${reserved.error}`);
		} else {
			runtime.gatewayUrl = reserved.url;
			this.appendLogLine(runtime, `kanban preview: gateway origin ${reserved.url}`);
		}
		this.snapshots.delete(runtime.taskId);
	}

	/** Retire the generation's hostname, grants, sessions, and live upgrades. */
	private retireGatewayHost(generationId: string): void {
		const bridge = this.deps.gateway?.() ?? null;
		if (!bridge) {
			return;
		}
		bridge.onGenerationRetired(generationId);
	}

	/**
	 * ER-02: the gateway's per-request "is this still the live generation?"
	 * answer. Only a *ready* generation serves traffic; starting, stopping, or a
	 * superseded generation never does, and a session cookie cannot make one.
	 */
	isGenerationLive(taskId: string, generationId: string): boolean {
		const runtime = this.runtimes.get(taskId) ?? null;
		return runtime !== null && runtime.generationId === generationId && runtime.state === "ready";
	}

	private async waitForReadiness(
		runtime: PreviewRuntime,
		runner: PreviewRunner,
		handle: PreviewStartedHandle,
		profile: RuntimePreviewEffectiveProfile,
	): Promise<void> {
		runtime.stage = "readiness_waiting";
		const deadline = this.now() + profile.readinessTimeoutMs;
		let lastError: string | null = null;
		while (this.now() < deadline) {
			if (runtime.abort.signal.aborted) {
				throw new PreviewLaunchError(
					"cancelled",
					"The preview launch was cancelled while it waited for readiness.",
				);
			}
			if (runtime.state === "failed") {
				throw new PreviewLaunchError(
					"exit",
					runtime.exitReason
						? `The preview process ${runtime.exitReason}.`
						: "The preview process exited before it was ready.",
				);
			}
			const probe = await runner.probe(handle, profile.readinessPath);
			if (probe.ok) {
				runtime.state = "ready";
				runtime.stage = "ready";
				runtime.readyAt = this.now();
				this.snapshots.delete(runtime.taskId);
				return;
			}
			lastError = probe.error;
			await this.waitForNextProbe();
		}
		throw new PreviewLaunchError(
			"readiness",
			`The preview did not answer readiness at ${profile.readinessPath} within ${profile.readinessTimeoutMs} ms${
				lastError ? ` (last probe: ${lastError})` : ""
			}.`,
		);
	}

	/**
	 * Release only what this generation owns. Returns false when the runner could
	 * not prove it, which the caller reports as a cleanup blocker.
	 */
	private async releaseRuntime(taskId: string, runtime: PreviewRuntime): Promise<boolean> {
		// ER-07: every lane that ends a generation (Stop, Restart, task cleanup,
		// project removal, shutdown) passes through here, so this is the one place
		// agent preview checks are cancelled. It fires before the release attempt:
		// a generation that is stopping does not keep its checks alive even when
		// the release itself is blocked.
		cancelActiveChecksForGeneration(taskId, runtime.generationId);
		if (runtime.released) {
			return true;
		}
		const ownershipId = buildPreviewOwnershipId(this.deps.workspaceId, taskId);
		const stored = await readPreviewOwnershipState(ownershipId);
		if (stored.record && stored.record.generationId !== runtime.generationId) {
			// Another generation owns the record; this one must not release it.
			this.warn(
				`preview release skipped for task ${taskId}: the stored generation is ${stored.record.generationId}, not ${runtime.generationId}`,
			);
			return false;
		}
		const handle = runtime.handle ?? (stored.record ? this.handleFromRecord(stored.record) : null);
		if (handle) {
			const runner = await this.deps.getRunner();
			if (!runner) {
				this.appendLogLine(runtime, "cleanup is blocked: no runner is configured to release the preview.");
				return false;
			}
			const outcome = await runner.release(handle);
			if (!outcome.released) {
				this.appendLogLine(runtime, `cleanup is blocked: ${outcome.reason ?? "unknown reason"}`);
				return false;
			}
		}
		await removePreviewOwnership(ownershipId);
		this.secretValues.delete(taskId);
		// ER-05: a generation that never reached readiness keeps nothing. Its held-back snapshot is
		// dropped with it, because publishing a tree whose launch failed would make it the entry every
		// later task restores.
		this.pendingPublishes.delete(taskId);
		// ER-02: the hostname, grants, sessions, and live upgrades leave with the
		// proven release — Stop, Restart, task cleanup, project removal, and shutdown
		// all reach this line, and none of them may leave a door open behind the
		// generation it just destroyed.
		this.retireGatewayHost(runtime.generationId);
		// Only now: a release that failed, a runner that disappeared, or a generation
		// that no longer owns the record must stay retryable, or every later cleanup
		// would answer "already released" without asking the engine.
		runtime.released = true;
		runtime.gatewayUrl = null;
		return true;
	}

	private async writeOwnershipRecord(
		ownershipId: string,
		runtime: PreviewRuntime,
		runner: PreviewRunner,
		profile: RuntimePreviewEffectiveProfile,
		state: {
			backendId: string | null;
			/** Which engine owns the objects; see `PreviewOwnershipRecord["engine"]`. */
			engine?: string | null;
			phase: PreviewOwnershipRecord["phase"];
			containerName: string;
			networkName: string;
			worktreePath: string;
			/** ER-05: written before the first container exists, so a crash still owns them. */
			volumes?: PreviewVolumeRef[];
			retainedQuotaMb?: number | null;
		},
	): Promise<void> {
		await writePreviewOwnership({
			ownershipId,
			workspaceId: this.deps.workspaceId,
			workspacePath: this.deps.workspacePath,
			taskId: runtime.taskId,
			generationId: runtime.generationId,
			ownershipToken: runtime.ownershipToken,
			runnerId: runner.id,
			engine: state.engine ?? runner.engineName ?? null,
			backendId: state.backendId,
			containerName: state.containerName,
			networkName: state.networkName,
			image: profile.image,
			internalPort: profile.applicationPort,
			worktreePath: state.worktreePath,
			phase: state.phase,
			volumes: (state.volumes ?? []).map((volume) => ({ name: volume.name, retained: volume.retained })),
			services: planPreviewServices(profile).map((service) => ({
				id: service.id,
				image: service.image,
				containerName: buildPreviewServiceNaming({
					workspaceId: this.deps.workspaceId,
					taskId: runtime.taskId,
					generationId: runtime.generationId,
					serviceId: service.id,
					retained: service.data?.mode === "retained",
				}).containerName,
				retained: service.data?.mode === "retained",
			})),
			retainedQuotaMb: state.retainedQuotaMb ?? null,
			startedAt: runtime.startedAt,
			updatedAt: this.now(),
		});
	}

	/**
	 * Build the launch environment. Nothing of Kanban's own environment is
	 * inherited: the operator's declared entries go in first and the runner-owned
	 * values are set last (the profile validator already refuses those names).
	 */
	private async applyLaunchEnv(
		runtime: PreviewRuntime,
		profile: RuntimePreviewEffectiveProfile,
	): Promise<Record<string, string>> {
		const operatorEnv: Record<string, string> = {};
		const problems: string[] = [];
		const redactedValues: string[] = [];
		const resolver = this.deps.getSecretResolver();
		for (const entry of profile.env) {
			if (entry.kind === "plain") {
				const value = entry.value ?? "";
				operatorEnv[entry.name] = value;
				redactedValues.push(value);
				continue;
			}
			const reference = entry.secretRef ?? "";
			if (!resolver) {
				problems.push(`"${entry.name}" needs the secret reference ${reference} but no resolver is configured.`);
				continue;
			}
			const value = await resolver.resolve(reference);
			if (value === null) {
				problems.push(`"${entry.name}" could not resolve the secret reference ${reference}.`);
				continue;
			}
			operatorEnv[entry.name] = value;
			redactedValues.push(value);
		}
		if (problems.length > 0) {
			throw new PreviewLaunchError("secret", problems.join(" "));
		}
		this.secretValues.set(
			runtime.taskId,
			redactedValues.filter((value) => value.length >= MIN_REDACTED_SECRET_LENGTH),
		);
		return operatorEnv;
	}

	private buildLaunchRequest(input: {
		taskId: string;
		runtime: PreviewRuntime;
		profile: RuntimePreviewEffectiveProfile;
		plan: PreviewMountPlan;
		containerName: string;
		networkName: string;
		operatorEnv: Record<string, string>;
		/** ER-05: task-owned dependency trees, mounted over the roots they belong to. */
		extraMounts?: ReadonlyArray<{ source: string; target: string; access: "read" | "write" }>;
	}): PreviewLaunchRequest {
		const { taskId, runtime, profile, plan, containerName, networkName, operatorEnv, extraMounts } = input;
		const runnerOwned = buildPreviewRunnerOwnedEnv({
			workspaceId: this.deps.workspaceId,
			taskId,
			generationId: runtime.generationId,
			containerWorktreeRoot: plan.containerRoot,
			directory: profile.directory,
			internalPort: profile.applicationPort,
			homeDir: "/home/preview",
		});
		return {
			scope: {
				workspaceId: this.deps.workspaceId,
				workspacePath: this.deps.workspacePath,
				taskId,
			},
			generationId: runtime.generationId,
			ownershipToken: runtime.ownershipToken,
			containerName,
			networkName,
			image: profile.image,
			profile,
			worktreePath: plan.worktreePath,
			containerWorktreeRoot: plan.containerRoot,
			mounts: [...plan.mounts, ...(extraMounts ?? [])],
			env: buildPreviewLaunchEnv(operatorEnv, runnerOwned),
			limits: profile.limits,
			internalPort: profile.applicationPort,
			readinessPath: profile.readinessPath,
			readinessTimeoutMs: profile.readinessTimeoutMs,
		};
	}

	/**
	 * Stored log lines are redacted with this launch's own values first: a dev
	 * server that prints its database URL on boot must not put the credential into
	 * a response body.
	 */
	private appendLogLine(runtime: PreviewRuntime, line: string): void {
		const redacted = redactPreviewLogLine(line, this.secretValues.get(runtime.taskId));
		if (runtime.logs.length >= PREVIEW_MAX_LOG_LINES) {
			runtime.logs.splice(0, runtime.logs.length - PREVIEW_MAX_LOG_LINES + 1);
			runtime.logsTruncated = true;
		}
		runtime.logs.push(redacted);
	}

	private async readStatusContext(taskId: string, options: { force: boolean }): Promise<PreviewStatusContext> {
		const cached = this.contexts.get(taskId);
		if (!options.force && cached && this.now() - cached.fetchedAt < STATUS_CONTEXT_TTL_MS) {
			return cached;
		}
		const resolver = this.deps.getSecretResolver();
		const projectProfile = await this.deps.getProjectProfile();
		const override = await this.deps.getTaskOverride(taskId);
		// A project that never configured a preview is **absent**, not misconfigured.
		// `resolveEffectivePreviewProfile` merges a null project profile with the defaults, whose
		// `command` is empty, so inspecting that merge answers `command: is required` for every
		// task in the project: Start refused with a `configuration` failure the operator never
		// earned, and every status read repeated the issue. Checked before inspecting, so an empty
		// project falls through to the `disabled` branch below ("No preview profile is configured
		// for this project.") and the reads report nothing to fix.
		const configured = projectProfile !== null || override !== null;
		const { profile, issues } = configured
			? resolveEffectivePreviewProfile(projectProfile, override, {
					allowImage: true,
					secretResolverAvailable: resolver !== null,
				})
			: { profile: null, issues: [] as RuntimePreviewIssue[] };
		const worktree = await this.deps.inspectWorktree(taskId);
		const eligibility = await this.findEligibility(taskId, worktree, profile);
		const next: PreviewStatusContext = {
			fetchedAt: this.now(),
			worktree,
			taskEligible: eligibility.eligible,
			blockers: eligibility.blockers,
			profile,
			profileIssues: issues,
			fingerprint: previewProfileFingerprint(profile),
			secretResolverConfigured: resolver !== null,
		};
		this.contexts.set(taskId, next);
		return next;
	}

	private async findEligibility(
		taskId: string,
		worktree: PreviewWorktreeContext,
		profile: RuntimePreviewEffectiveProfile | null,
	): Promise<{ eligible: boolean; blockers: string[] }> {
		const blockers: string[] = [];
		const board = await this.deps.readBoard();
		const found = board ? findCardEligibility(board, taskId) : null;
		if (!found) {
			blockers.push("This task is not on the board, so it has no preview environment.");
			return { eligible: false, blockers };
		}
		if (!found.eligible) {
			blockers.push("Only a task in In Progress, In Review, or Done has a prepared worktree to preview.");
		}
		if (!worktree.exists) {
			blockers.push("The task worktree does not exist yet; opening Preview never prepares or creates one.");
		} else if (!worktree.prepared) {
			blockers.push("The task worktree is not registered as a prepared task worktree.");
		}
		if (profile && profile.image.trim().length === 0) {
			blockers.push("The preview profile has no runner image; set the image (or toolchain) in the project profile.");
		}
		return { eligible: found.eligible, blockers };
	}

	private async waitForNextProbe(): Promise<void> {
		await new Promise((resolve) => {
			const timer = setTimeout(resolve, this.probeIntervalMs);
			timer.unref?.();
		});
	}

	private async actionResponse(
		taskId: string,
		changed: boolean,
		fail: RuntimePreviewFailure | null,
		blockers: string[] = [],
	): Promise<RuntimePreviewActionResponse> {
		const status = await this.getStatus(taskId, { refresh: true });
		return {
			ok: fail === null,
			taskId,
			state: status.state,
			generationId: status.generationId,
			changed,
			failure: fail,
			blockers: blockers.length > 0 ? blockers : status.blockers,
		};
	}
}

function redactPreviewLogLine(line: string, secrets: readonly string[] | undefined): string {
	let redacted = line;
	for (const secret of secrets ?? []) {
		if (secret.length >= MIN_REDACTED_SECRET_LENGTH && redacted.includes(secret)) {
			redacted = redacted.split(secret).join("[redacted]");
		}
	}
	return redacted
		.replace(/(authorization['"]?\s*[:=]\s*)\S+/gi, "$1[redacted]")
		.replace(/(bearer\s+)[A-Za-z0-9._~-]+/gi, "$1[redacted]");
}
