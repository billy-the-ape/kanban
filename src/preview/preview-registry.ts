// ER-01: preview service registry and the cleanup lanes every removal path uses.
//
// One `TaskPreviewService` per workspace, created lazily by the tRPC boundary and
// reused by every caller, so one task can never have two live generations. The
// removal lanes (task cleanup, trash cleanup, project removal, runtime shutdown)
// come through here rather than poking at the service directly, because each of
// them has to be told the same thing: the preview has to be drained first, and if
// its release cannot be proven the caller must keep the worktree contents.
import { readProjectRuntimePreviewProfile } from "../config/runtime-config";
import { loadWorkspaceBoardById } from "../state/workspace-state";
import { getTaskWorktreePath } from "../workspace/task-worktree";
import { cleanupStalePreviewEnvFiles, createPreviewContainerRunner } from "./preview-container-runner";
import { removePreviewDependencyTaskTree } from "./preview-dependencies";
import { getPreviewGatewayBridge } from "./preview-gateway-contract";
import { readPreviewTaskOverride, removePreviewTaskOverride } from "./preview-override-store";
import {
	buildPreviewOwnershipId,
	listPreviewOwnershipRecords,
	readPreviewOwnershipState,
	removePreviewOwnership,
	removePreviewOwnershipIfUnchanged,
} from "./preview-ownership";
import type { PreviewAvailability, PreviewRunner } from "./preview-runner";
import {
	type PreviewCleanupOutcome,
	type PreviewSecretResolver,
	type PreviewWorkspaceDrainResult,
	TaskPreviewService,
} from "./preview-service";
import { createPreviewSecretResolver, resolvePreviewSettings } from "./preview-settings";
import { inspectPreviewWorktree } from "./preview-worktree";

export interface PreviewServiceScope {
	workspaceId: string;
	workspacePath: string;
}

export interface PreviewRunnerStatus {
	enabled: boolean;
	runnerId: string | null;
	availability: PreviewAvailability | null;
	/** Why nothing can launch here, in one sentence an operator can act on. */
	disabledReason: string | null;
}

/**
 * The runtime owns the logging abstraction, so the registry is handed a warn
 * function at composition time instead of writing to the console itself.
 */
let warnSink: (message: string) => void = () => undefined;

export function setPreviewWarnSink(warn: (message: string) => void): void {
	warnSink = warn;
}

export function getPreviewWarnSink(): (message: string) => void {
	return warnSink;
}

let runnerPromise: Promise<PreviewRunner | null> | null = null;
let runnerStatus: PreviewRunnerStatus = {
	enabled: false,
	runnerId: null,
	availability: null,
	disabledReason: "Preview environments are disabled: set KANBAN_PREVIEW_ENABLED to allow an operator to start one.",
};
const services = new Map<string, { workspacePath: string; service: TaskPreviewService }>();

/**
 * Resolve the process-wide runner. Disabled-by-default means no engine probe
 * happens at all, which is what keeps an unconfigured host (CI, a laptop without
 * podman) from spending startup time on a feature it cannot run.
 */
export function getPreviewRunner(): Promise<PreviewRunner | null> {
	if (runnerPromise) {
		return runnerPromise;
	}
	runnerPromise = (async () => {
		const settings = resolvePreviewSettings();
		if (!settings.enabled || settings.runner === "none") {
			runnerStatus = {
				enabled: false,
				runnerId: null,
				availability: null,
				disabledReason: settings.enabled
					? "Preview environments are switched off by KANBAN_PREVIEW_RUNNER=none."
					: "Preview environments are disabled: set KANBAN_PREVIEW_ENABLED to allow an operator to start one.",
			};
			return null;
		}
		const runner = createPreviewContainerRunner({ engine: settings.engine });
		const availability = await runner.inspectAvailability();
		if (!availability.ok) {
			runnerStatus = {
				enabled: false,
				runnerId: runner.id,
				availability,
				disabledReason: availability.reason ?? "The preview runner is unavailable on this host.",
			};
			return null;
		}
		runnerStatus = { enabled: true, runnerId: runner.id, availability, disabledReason: null };
		return runner;
	})();
	return runnerPromise;
}

export async function getPreviewRunnerStatus(): Promise<PreviewRunnerStatus> {
	await getPreviewRunner();
	return runnerStatus;
}

/** Test seam: forget the memoized runner so a changed environment takes effect. */
export function resetPreviewRunner(): void {
	runnerPromise = null;
	runnerStatus = {
		enabled: false,
		runnerId: null,
		availability: null,
		disabledReason:
			"Preview environments are disabled: set KANBAN_PREVIEW_ENABLED to allow an operator to start one.",
	};
	services.clear();
}

/**
 * Test seam: install a runner (or none) without the environment switches. Real
 * launches need a container engine, which CI and this repo's test host do not
 * have, so the lifecycle, cleanup lanes, and isolation-agnostic rules are
 * covered against an in-process runner instead of being skipped.
 */
export function registerPreviewRunnerForTests(runner: PreviewRunner | null, disabledReason?: string | null): void {
	runnerStatus = runner
		? { enabled: true, runnerId: runner.id, availability: { ok: true, reason: null }, disabledReason: null }
		: {
				enabled: false,
				runnerId: null,
				availability: null,
				disabledReason: disabledReason ?? "Preview environments are disabled in this test.",
			};
	runnerPromise = Promise.resolve(runner);
	services.clear();
}

function getSecretResolver(): PreviewSecretResolver | null {
	return createPreviewSecretResolver(resolvePreviewSettings());
}

export function getTaskPreviewService(scope: PreviewServiceScope): TaskPreviewService {
	const existing = services.get(scope.workspaceId);
	if (existing && existing.workspacePath === scope.workspacePath) {
		return existing.service;
	}
	const service = new TaskPreviewService({
		workspaceId: scope.workspaceId,
		workspacePath: scope.workspacePath,
		getRunner: getPreviewRunner,
		// An empty image on a profile falls back to the documented runner default.
		getProjectProfile: async () => {
			const profile = await readProjectRuntimePreviewProfile(scope.workspacePath);
			if (!profile) {
				return null;
			}
			const defaultImage = resolvePreviewSettings().defaultImage;
			if (profile.image.trim().length === 0 && defaultImage.length > 0) {
				return { ...profile, image: defaultImage };
			}
			return profile;
		},
		getTaskOverride: (taskId) => readPreviewTaskOverride(scope.workspaceId, taskId),
		getSecretResolver,
		// ER-02: the gateway bridge (null while the deployment has none). The
		// lifecycle reserves a hostname only after readiness and retires it on every
		// proven release, including the cleanup lanes below.
		gateway: getPreviewGatewayBridge,
		readBoard: async () => await loadWorkspaceBoardById(scope.workspaceId).catch(() => null),
		inspectWorktree: (taskId) => inspectPreviewWorktree({ repoPath: scope.workspacePath, taskId }),
		warn: (message) => {
			warnSink(`[preview] ${scope.workspaceId}: ${message}`);
		},
	});
	services.set(scope.workspaceId, { workspacePath: scope.workspacePath, service });
	return service;
}

/**
 * Test seam: install a service for a scope, mirroring `registerPreviewRunnerForTests`.
 * The service's own dependencies (board, worktree, profile) resolve through real
 * workspace state, which a unit test cannot provide; the cleanup lanes below are
 * registry behaviour and are covered through the installed service.
 */
export function registerPreviewServiceForTests(scope: PreviewServiceScope, service: TaskPreviewService): void {
	services.set(scope.workspaceId, { workspacePath: scope.workspacePath, service });
}

/** Drop the workspace's service after its previews are drained. */
export function forgetPreviewWorkspace(workspaceId: string): void {
	services.delete(workspaceId);
}

/**
 * Drain one task's preview before its worktree may be removed. `released: false`
 * is the blocker every caller must honour by keeping the worktree.
 */
export async function stopPreviewsForTask(scope: PreviewServiceScope, taskId: string): Promise<PreviewCleanupOutcome> {
	const service = getTaskPreviewService(scope);
	return await service.stopForTaskCleanup(taskId);
}

/**
 * Report what a task removal left behind. Also the place the per-task override
 * goes away with, since a deleted task has no operator intent to preserve.
 */
export async function forgetPreviewTask(scope: PreviewServiceScope, taskId: string): Promise<void> {
	await removePreviewTaskOverride(scope.workspaceId, taskId);
	// The task's prepared dependency trees are its own copies of dependency snapshots; once the
	// task is gone they have no owner, so they go with it (the shared cache keeps its entries).
	await removePreviewDependencyTaskTree(scope.workspaceId, taskId);
}

/** Project removal / workspace disposal: drain every preview this workspace owns.
 *
 * `removeRetainedData` defaults to false: retained service data survives Stop *by design*, and a
 * Kanban restart (the shutdown drain) is not a decision to discard a task's database. Only the
 * project-removal lane — the one place the operator has said the project is going away — passes
 * true.
 */
export async function stopPreviewsForWorkspace(
	scope: PreviewServiceScope,
	options: { removeRetainedData?: boolean } = {},
): Promise<PreviewWorkspaceDrainResult> {
	const service = getTaskPreviewService(scope);
	const result = await service.stopAll();
	// ER-05: retained service data belongs to the project that declared it, and removing the project
	// has to reach data whose generation ended long ago, or every deleted project leaves a named
	// volume with a database in it forever — attributable to nothing, and invisible to every later
	// cleanup lane. A drain that proved nothing keeps the data too: same rule as the worktrees.
	if (options.removeRetainedData === true && !result.ownershipUnknown) {
		try {
			const retained = await service.removeWorkspaceRetainedData();
			result.retainedData = retained
				? { removed: retained.removed, blocked: retained.blocked, reason: retained.reason }
				: null;
		} catch (error) {
			result.retainedData = {
				removed: 0,
				blocked: true,
				reason: error instanceof Error ? error.message : String(error),
			};
		}
	}
	// ER-02: belt and braces — every proven release retires its own hostname, and
	// workspace disposal additionally sweeps anything this workspace still holds
	// on the gateway (a hostname whose release could not be proven stays, with
	// its worktree, exactly like the drain's other blockers).
	getPreviewGatewayBridge()?.onWorkspaceRetired(scope.workspaceId);
	forgetPreviewWorkspace(scope.workspaceId);
	return result;
}

export interface PreviewOrphanReport {
	checked: number;
	released: string[];
	blocked: Array<{ ownershipId: string; detail: string }>;
	envFilesRemoved: number;
	notes: string[];
}

/**
 * Startup reconciliation: adopt nothing, clean up what a crash left behind, and
 * never relaunch a preview. A record whose engine objects cannot be proven is
 * reported (and kept) instead of being deleted, and an ownership record this
 * build cannot read is a blocker rather than a no-op.
 */
export async function recoverPreviewOrphans(
	warn: (message: string) => void = () => undefined,
): Promise<PreviewOrphanReport> {
	const report: PreviewOrphanReport = { checked: 0, released: [], blocked: [], envFilesRemoved: 0, notes: [] };
	// A resolved-secret env file only exists between `create` and the engine
	// reading it, so anything older than a launch is crash residue holding secrets.
	report.envFilesRemoved = await cleanupStalePreviewEnvFiles();
	const { records, unreadableFiles } = await listPreviewOwnershipRecords();
	for (const file of unreadableFiles) {
		const detail = "the ownership record could not be read by this build.";
		report.blocked.push({ ownershipId: file, detail });
		report.notes.push(`${unreadableFiles.length} preview ownership record(s) could not be read and need attention.`);
		// Warn now: a record this build cannot parse may still describe live engine
		// objects, and the early return below would otherwise swallow the only signal.
		warn(`preview recovery could not finish for ${file}: ${detail}`);
	}
	if (records.length === 0) {
		if (report.envFilesRemoved > 0) {
			report.notes.push(
				`removed ${report.envFilesRemoved} stale preview env file(s) left by an interrupted launch.`,
			);
		}
		return report;
	}
	const runner = await getPreviewRunner();
	if (!runner) {
		for (const record of records) {
			report.blocked.push({
				ownershipId: record.ownershipId,
				detail: "preview resources exist but no runner is configured to release them.",
			});
		}
		report.checked = records.length;
		warn(`preview recovery: ${records.length} leftover preview(s) need a configured runner.`);
		return report;
	}
	const outcomes = await runner.reconcileOrphans(records);
	const reconciledById = new Map(records.map((record) => [record.ownershipId, record]));
	for (const outcome of outcomes) {
		report.checked += 1;
		if (outcome.action === "blocked") {
			report.blocked.push({ ownershipId: outcome.ownershipId, detail: outcome.detail });
			continue;
		}
		// Compare-and-delete. `reconcileOrphans` issues several engine commands per record and
		// can take seconds; if an operator starts a preview for the same task in that window,
		// the Start drains this very generation and the launch writes a *new* record under the
		// same ownership id. Removing unconditionally would leave the new container and network
		// ownerless, and every later lane would read the task as "nothing owned" - the same
		// leak, one step later, that the release proofs exist to prevent.
		const reconciled = reconciledById.get(outcome.ownershipId) ?? null;
		if (reconciled !== null) {
			const removed = await removePreviewOwnershipIfUnchanged(reconciled);
			if (!removed) {
				report.blocked.push({
					ownershipId: outcome.ownershipId,
					detail:
						"its leftover resources were released, but a newer generation claimed the record during reconciliation, so that record was left in place.",
				});
				continue;
			}
		} else {
			const [workspaceId, taskId] = splitOwnershipId(outcome.ownershipId);
			if (workspaceId && taskId) {
				await removePreviewOwnership(buildPreviewOwnershipId(workspaceId, taskId));
			}
		}
		report.released.push(outcome.ownershipId);
	}
	for (const blocked of report.blocked) {
		warn(`preview recovery could not finish for ${blocked.ownershipId}: ${blocked.detail}`);
	}
	return report;
}

function splitOwnershipId(ownershipId: string): [string | null, string | null] {
	const index = ownershipId.indexOf(":");
	if (index < 0) {
		return [null, null];
	}
	return [ownershipId.slice(0, index), ownershipId.slice(index + 1)];
}

/** Normal runtime shutdown: end every live preview and report what is left. */
export async function shutdownAllPreviews(
	warn: (message: string) => void = () => undefined,
): Promise<PreviewCleanupOutcome[]> {
	const blocked: PreviewCleanupOutcome[] = [];
	const entries = Array.from(services.entries());
	for (const [workspaceId, entry] of entries) {
		const result = await entry.service.stopAll();
		blocked.push(...result.blocked);
		forgetPreviewWorkspace(workspaceId);
	}
	for (const outcome of blocked) {
		warn(`preview cleanup is blocked for task ${outcome.taskId}: ${outcome.reason ?? "unknown reason"}`);
	}
	return blocked;
}

/**
 * Whether a task's preview state is known to be clean enough to remove its
 * worktree. A record we cannot read blocks the removal (worktree preserved).
 */
export async function hasUnreadablePreviewOwnership(workspaceId: string, taskId: string): Promise<boolean> {
	const state = await readPreviewOwnershipState(buildPreviewOwnershipId(workspaceId, taskId));
	return state.unreadable;
}

/** Exposed for the deployment doc's manual acceptance path. */
export function getPreviewWorktreePath(scope: PreviewServiceScope, taskId: string): string {
	return getTaskWorktreePath(scope.workspacePath, taskId);
}
