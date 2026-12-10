// ER-08: the follow coordinator — the last completed turn's preview target.
//
// One completed agent turn (a captured turn checkpoint) can resolve to one
// preview follow target, and this module owns that resolution end to end:
//
// - **Signal.** The stable completed-turn signal is the turn checkpoint pair
//   behind **Last Turn**: `previousTurnCheckpoint` → `latestTurnCheckpoint`.
//   The checkpoint commits carry the working tree at capture time, so the diff
//   between them covers committed *and* uncommitted work. Session owners call
//   `schedulePreviewTurnCheckpoint` after they apply a checkpoint; adapters
//   without a completion signal (exit-only agents) simply never call it, and
//   Follow reports nothing rather than guessing.
// - **Dedupe & coalescing.** A publication is deduped by workspace, task,
//   active generation, and turn checkpoint commit. A burst of checkpoints
//   supersedes the in-flight resolution: only the newest checkpoint resolves
//   and publishes, and a superseded resolution's late result is dropped.
// - **Resolution order** (the plan's order, each stage a refusal or a proof):
//   1. a route a **passing Playwright run** verified for this turn
//      (ER-07's `verifiedRoute` seam);
//   2. an **agent-declared hint** re-validated against the project's declared
//      route mappings (ER-07's `followHint` seam);
//   3. deterministic **changed-file mappings** from
//      `.cline/kanban/preview-routes.json`.
//   A turn that yields none of these publishes `target: null` with a `note`
//   explaining why — never a guessed navigation.
// - **Generation binding.** A publication is bound to the preview generation
//   it was resolved against. Stopping the preview retains only the latest
//   publication metadata; when the operator explicitly brings a new generation
//   up, the publication re-binds (it is never re-guessed) and Follow can apply
//   it again.

import { stat } from "node:fs/promises";

import type {
	RuntimePreviewCheckResult,
	RuntimePreviewFollowPublication,
	RuntimeTaskTurnCheckpoint,
} from "../core/api-contract";
import { getGitStdout } from "../workspace/git-utils";
import { getTaskWorktreePath } from "../workspace/task-worktree";
import { normalizeTaskIdForWorktreePath } from "../workspace/task-worktree-path";
import { listPreviewCheckRecords } from "./preview-check-store";
import { getTaskPreviewService, type PreviewServiceScope } from "./preview-registry";
import {
	findPreviewMappingForHint,
	type PreviewRouteMappings,
	type PreviewRouteMappingsIssue,
	readPreviewRouteMappings,
	resolvePreviewRouteTargets,
	validatePreviewFollowRoute,
} from "./preview-route-mappings";

/** The bounded changed-path list a turn may contribute to a mapping resolution. */
export const PREVIEW_FOLLOW_MAX_CHANGED_PATHS = 64;
/** How many stored check records a resolution scans (the runner keeps a bounded retention anyway). */
export const PREVIEW_FOLLOW_CHECK_RECORD_SCAN_LIMIT = 8;

/** The lightweight runtime snapshot the coordinator needs (never the full status). */
export interface PreviewFollowRuntimeSnapshot {
	generationId: string | null;
	state: "absent" | "stopped" | "starting" | "ready" | "stopping" | "failed";
}

export interface PreviewFollowDeps {
	/** Resolve the repo root whose mappings, check records, and diff describe the turn. */
	resolveRepoRoot?: (input: { workspacePath: string; taskId: string }) => Promise<string>;
	/** The task's current preview runtime snapshot, or null when this runtime owns nothing. */
	getPreviewSnapshot?: (scope: PreviewServiceScope, taskId: string) => PreviewFollowRuntimeSnapshot | null;
	/** The task's stored check records, newest first. */
	listCheckRecords?: (taskId: string, limit: number) => Promise<RuntimePreviewCheckResult[]>;
	/** Read and validate the project's declared route mappings. */
	loadMappings?: (repoRoot: string) => Promise<{
		mappings: PreviewRouteMappings | null;
		issues: PreviewRouteMappingsIssue[];
		present: boolean;
	}>;
	/** The turn's bounded changed-path list (checkpoint commits carry committed + uncommitted work). */
	diffTurn?: (input: {
		repoRoot: string;
		fromRef: string;
		toRef: string;
	}) => Promise<{ paths: string[]; truncated: boolean }>;
	now?: () => number;
	warn?: (message: string) => void;
}

const defaultDeps = {
	resolveRepoRoot: async ({ workspacePath, taskId }: { workspacePath: string; taskId: string }) =>
		await resolvePreviewFollowRepoRoot({ workspacePath, taskId }),
	listCheckRecords: (taskId: string, limit: number) => listPreviewCheckRecords(taskId, limit),
	loadMappings: (repoRoot: string) => readPreviewRouteMappings(repoRoot),
	diffTurn: diffCheckpointChanges,
	now: () => Date.now(),
	warn: (_message: string): void => undefined,
	getPreviewSnapshot: (scope: PreviewServiceScope, taskId: string) =>
		getTaskPreviewService(scope).getFollowSnapshot(taskId),
};

type PreviewFollowDepsResolved = typeof defaultDeps;

let deps: PreviewFollowDepsResolved = { ...defaultDeps };

/** Test seam: replace the coordinator's dependencies for the rest of the run. */
export function configurePreviewFollowDepsForTests(overrides: PreviewFollowDeps): void {
	deps = { ...defaultDeps, ...overrides };
}

interface PreviewFollowTaskState {
	publication: RuntimePreviewFollowPublication | null;
	/** `${checkpointCommit}|${generationId ?? "none"}` of the last notification acted on. */
	lastNotifiedKey: string | null;
	/** Bumped on every notification; a resolution only publishes while its token is current. */
	resolutionToken: number;
}

const states = new Map<string, PreviewFollowTaskState>();

function stateKey(scope: PreviewServiceScope, taskId: string): string {
	return `${scope.workspaceId}\u0000${taskId}`;
}

function getState(scope: PreviewServiceScope, taskId: string): PreviewFollowTaskState {
	const key = stateKey(scope, taskId);
	let state = states.get(key);
	if (!state) {
		state = { publication: null, lastNotifiedKey: null, resolutionToken: 0 };
		states.set(key, state);
	}
	return state;
}

/** Test seam: drop every publication and resolution token, and restore the default deps. */
export function resetPreviewFollowStateForTests(): void {
	states.clear();
	deps = { ...defaultDeps };
}

/**
 * The repo root a follow resolution describes: the task's worktree when it
 * exists (the code the agent is editing, including a mapping file the agent
 * just added), otherwise the workspace checkout. Both share the Git object
 * store, so checkpoint refs resolve from either.
 */
export async function resolvePreviewFollowRepoRoot(input: { workspacePath: string; taskId: string }): Promise<string> {
	const worktreePath = getTaskWorktreePath(input.workspacePath, normalizeTaskIdForWorktreePath(input.taskId));
	try {
		const info = await stat(worktreePath);
		if (info.isDirectory()) {
			return worktreePath;
		}
	} catch {
		// No worktree (or it cannot be read): the checkout is the fallback.
	}
	return input.workspacePath;
}

async function tryGitStdout(cwd: string, args: readonly string[]): Promise<string | null> {
	try {
		return (await getGitStdout([...args], cwd)).trim();
	} catch {
		return null;
	}
}

/**
 * The default turn diff: the changed paths between the previous checkpoint
 * commit and the latest one. Checkpoint commits carry the working tree at
 * capture time, so this covers committed and uncommitted work alike. With no
 * previous checkpoint the latest commit's own parent (the HEAD its capture
 * started from) is the baseline, falling back to HEAD itself.
 *
 * This is deliberately a lightweight `git diff --name-only` rather than the
 * workspace changes reader: the mapping stage needs the *paths* and nothing
 * else, and pulling the full file-change reader (with its text blobs) into the
 * preview module would both waste work and drag an unrelated workspace module
 * into the web-ui typecheck boundary.
 */
async function diffCheckpointChanges(input: {
	repoRoot: string;
	fromRef: string;
	toRef: string;
}): Promise<{ paths: string[]; truncated: boolean }> {
	// `-z` NUL-separates paths so an exotic filename (spaces, quotes) cannot be
	// split; `--name-only` reports the destination path of each change, which is
	// exactly what a path-prefix mapping matches against.
	const output = await getGitStdout(
		["diff", "--no-ext-diff", "--no-textconv", "--name-only", "-z", input.fromRef, input.toRef, "--"],
		input.repoRoot,
		{ trimStdout: false, timeoutMs: 8_000 },
	);
	const unique = [
		...new Set(
			output
				.split("\u0000")
				.map((path) => path.trim())
				.filter(Boolean),
		),
	].sort((left, right) => left.localeCompare(right));
	return {
		paths: unique.slice(0, PREVIEW_FOLLOW_MAX_CHANGED_PATHS),
		truncated: unique.length > PREVIEW_FOLLOW_MAX_CHANGED_PATHS,
	};
}

function resolveCheckpointBaseline(
	repoRoot: string,
	previous: RuntimeTaskTurnCheckpoint | null,
	latest: RuntimeTaskTurnCheckpoint,
): Promise<string> {
	if (previous) {
		return Promise.resolve(previous.commit);
	}
	return tryGitStdout(repoRoot, ["rev-parse", "--verify", "--end-of-options", `${latest.commit}^`]).then(
		(parent) => parent ?? "HEAD",
	);
}

interface ResolvedTarget {
	route: string;
	component: string | null;
	source: "playwright" | "hint" | "mapping";
	mappingId: string | null;
	changedPaths: string[];
}

/**
 * Stage 1: the most recent route a **passing** Playwright run verified within
 * this turn's window. The record's `verifiedRoute` is only set for a passing
 * run (ER-07), and the route is re-validated here so a record this build
 * cannot trust never drives navigation.
 */
function pickPlaywrightVerifiedTarget(
	records: readonly RuntimePreviewCheckResult[],
	turnStart: number,
): { route: string } | null {
	for (const record of records) {
		if (record.status !== "passed" || record.finishedAt === null || record.finishedAt < turnStart) {
			continue;
		}
		const route = record.verifiedRoute;
		if (route === null || validatePreviewFollowRoute(route) !== null) {
			continue;
		}
		return { route };
	}
	return null;
}

/**
 * Stage 2: the most recent agent-declared hint within this turn's window,
 * re-validated against the project's *current* mappings (a hint validated
 * against yesterday's file must not navigate to today's nowhere).
 */
function pickHintTarget(
	records: readonly RuntimePreviewCheckResult[],
	mappings: PreviewRouteMappings | null,
	turnStart: number,
): ResolvedTarget | null {
	if (mappings === null) {
		return null;
	}
	for (const record of records) {
		if (record.finishedAt !== null && record.finishedAt < turnStart) {
			continue;
		}
		const hint = record.followHint;
		if (hint === undefined || hint === null) {
			continue;
		}
		const entry = findPreviewMappingForHint(mappings, hint);
		if (entry === null) {
			continue;
		}
		return {
			route: entry.route,
			component: hint.component ?? entry.component,
			source: "hint",
			mappingId: entry.id,
			changedPaths: [],
		};
	}
	return null;
}

function noteForNoMappings(issues: PreviewRouteMappingsIssue[], present: boolean): string {
	if (!present) {
		return "This project declares no preview route mappings (.cline/kanban/preview-routes.json), and no Playwright-verified route exists for this turn.";
	}
	if (issues.length > 0) {
		const detail = issues
			.slice(0, 3)
			.map((issue) => (issue.field ? `${issue.field}: ${issue.message}` : issue.message))
			.join("; ");
		return `The project's preview route mappings could not be used: ${detail}`;
	}
	return "The project's preview route mappings declare no entries, so no changed file can map to a route.";
}

/**
 * Resolves one completed turn's follow target. Every stage is a proof or a
 * refusal: a passing verified route, a hint validated against the declared
 * mappings, or a deterministic mapping of the turn's changed paths. The result
 * is a publication (target or a `note` saying why there is none), bound to the
 * generation the snapshot reports.
 */
export interface PreviewFollowResolutionInput {
	scope: PreviewServiceScope;
	taskId: string;
	previousCheckpoint: RuntimeTaskTurnCheckpoint | null;
	latestCheckpoint: RuntimeTaskTurnCheckpoint;
}

async function resolveTurnTarget(
	input: PreviewFollowResolutionInput,
	snapshot: PreviewFollowRuntimeSnapshot | null,
): Promise<RuntimePreviewFollowPublication> {
	const { scope, taskId, previousCheckpoint, latestCheckpoint } = input;
	const turnStart = previousCheckpoint?.createdAt ?? 0;
	const nowMs = deps.now();

	const records = await deps.listCheckRecords(taskId, PREVIEW_FOLLOW_CHECK_RECORD_SCAN_LIMIT).catch(() => []);
	const playwright = pickPlaywrightVerifiedTarget(records, turnStart);

	const repoRoot = await deps.resolveRepoRoot({ workspacePath: scope.workspacePath, taskId });
	const mappingsRead = await deps.loadMappings(repoRoot).catch(() => ({ mappings: null, issues: [], present: false }));

	if (playwright !== null) {
		return {
			schemaVersion: 1,
			workspaceId: scope.workspaceId,
			taskId,
			generationId: snapshot?.generationId ?? null,
			turn: latestCheckpoint.turn,
			checkpointCommit: latestCheckpoint.commit,
			publishedAt: nowMs,
			target: {
				route: playwright.route,
				component: null,
				source: "playwright",
				mappingId: null,
				changedPaths: [],
			},
			note: null,
			truncated: false,
		};
	}

	const hint = pickHintTarget(records, mappingsRead.mappings, turnStart);
	if (hint !== null) {
		return {
			schemaVersion: 1,
			workspaceId: scope.workspaceId,
			taskId,
			generationId: snapshot?.generationId ?? null,
			turn: latestCheckpoint.turn,
			checkpointCommit: latestCheckpoint.commit,
			publishedAt: nowMs,
			target: {
				route: hint.route,
				component: hint.component,
				source: "hint",
				mappingId: hint.mappingId,
				changedPaths: [],
			},
			note: null,
			truncated: false,
		};
	}

	// Stage 3: deterministic changed-file mappings. A missing or unreadable diff
	// is reported, never read as "no changes".
	const fromRef = await resolveCheckpointBaseline(repoRoot, previousCheckpoint, latestCheckpoint);
	let diff: { paths: string[]; truncated: boolean };
	try {
		diff = await deps.diffTurn({ repoRoot, fromRef, toRef: latestCheckpoint.commit });
	} catch {
		return noTargetPublication(
			input,
			snapshot,
			"The turn's diff could not be read, so there is nothing reliable to follow.",
			nowMs,
			false,
		);
	}

	if (diff.paths.length === 0) {
		return noTargetPublication(
			input,
			snapshot,
			"The last completed turn changed no files, so there is nothing to follow.",
			nowMs,
			false,
		);
	}

	if (mappingsRead.mappings === null) {
		return noTargetPublication(
			input,
			snapshot,
			noteForNoMappings(mappingsRead.issues, mappingsRead.present),
			nowMs,
			diff.truncated,
		);
	}

	const resolution = resolvePreviewRouteTargets(mappingsRead.mappings, diff.paths);
	if (resolution.target === null) {
		if (resolution.candidates.length === 0) {
			return noTargetPublication(
				input,
				snapshot,
				"None of the files this turn changed map to a preview route (the change may be backend-only or shared).",
				nowMs,
				diff.truncated,
			);
		}
		const routes = resolution.candidates.map((candidate) => candidate.route).join(", ");
		return noTargetPublication(
			input,
			snapshot,
			`The files this turn changed map to more than one preview route (${routes}), so Kanban will not guess.`,
			nowMs,
			diff.truncated,
		);
	}

	return {
		schemaVersion: 1,
		workspaceId: scope.workspaceId,
		taskId,
		generationId: snapshot?.generationId ?? null,
		turn: latestCheckpoint.turn,
		checkpointCommit: latestCheckpoint.commit,
		publishedAt: nowMs,
		target: {
			route: resolution.target.route,
			component: resolution.target.component,
			source: "mapping",
			mappingId: resolution.target.mappingIds[0] ?? null,
			changedPaths: diff.paths,
		},
		note: null,
		truncated: diff.truncated,
	};
}

function noTargetPublication(
	input: PreviewFollowResolutionInput,
	snapshot: PreviewFollowRuntimeSnapshot | null,
	note: string,
	publishedAt: number,
	truncated: boolean,
): RuntimePreviewFollowPublication {
	return {
		schemaVersion: 1,
		workspaceId: input.scope.workspaceId,
		taskId: input.taskId,
		generationId: snapshot?.generationId ?? null,
		turn: input.latestCheckpoint.turn,
		checkpointCommit: input.latestCheckpoint.commit,
		publishedAt,
		target: null,
		note,
		truncated,
	};
}

/**
 * The completed-turn entry point. Fire-and-forget by contract: a session owner
 * that just applied a checkpoint must never block (or fail) on a follow
 * resolution. Dedupe drops a repeated notification for the same generation and
 * checkpoint commit; a newer checkpoint supersedes an in-flight resolution of
 * the same task, and the superseded resolution's late result is dropped.
 *
 * The returned promise settles when the resolution settles (it never rejects),
 * so tests can await it; production callers ignore it.
 */
export async function schedulePreviewTurnCheckpoint(input: PreviewFollowResolutionInput): Promise<void> {
	try {
		const state = getState(input.scope, input.taskId);
		const snapshot = deps.getPreviewSnapshot(input.scope, input.taskId);
		const dedupeKey = `${input.latestCheckpoint.commit}|${snapshot?.generationId ?? "none"}`;
		if (state.lastNotifiedKey === dedupeKey) {
			return;
		}
		state.lastNotifiedKey = dedupeKey;
		const token = ++state.resolutionToken;
		const publication = await resolveTurnTarget(input, snapshot);
		if (token !== state.resolutionToken) {
			// Superseded by a newer checkpoint: only the newest resolves and publishes.
			return;
		}
		state.publication = publication;
	} catch (error) {
		deps.warn(`[preview-follow] resolution failed for ${input.taskId}: ${String(error)}`);
	}
}

export interface PreviewFollowStatus {
	ok: true;
	taskId: string;
	state: PreviewFollowRuntimeSnapshot["state"];
	generationId: string | null;
	publication: RuntimePreviewFollowPublication | null;
}

/**
 * The pane's read of one task's follow state. When the operator explicitly
 * brought a new generation up (ready, different generation id), a retained
 * publication re-binds to it — metadata is retained, the target is never
 * re-guessed. Stopping the preview retains only this publication metadata.
 */
export async function getPreviewFollowStatus(scope: PreviewServiceScope, taskId: string): Promise<PreviewFollowStatus> {
	const snapshot = deps.getPreviewSnapshot(scope, taskId);
	const state = getState(scope, taskId);
	let publication = state.publication;
	if (
		publication !== null &&
		snapshot !== null &&
		snapshot.state === "ready" &&
		snapshot.generationId !== null &&
		publication.generationId !== snapshot.generationId
	) {
		publication = { ...publication, generationId: snapshot.generationId };
		state.publication = publication;
	}
	return {
		ok: true,
		taskId,
		state: snapshot?.state ?? "absent",
		generationId: snapshot?.generationId ?? null,
		publication,
	};
}

/** Test seam: the stored publication for one task (never mutates or re-binds). */
export function getStoredPreviewFollowPublication(
	scope: PreviewServiceScope,
	taskId: string,
): RuntimePreviewFollowPublication | null {
	return states.get(stateKey(scope, taskId))?.publication ?? null;
}

/**
 * Test seam: seed the stored publication for one task so a caller (the API
 * read, the pane) can be exercised without driving a real turn resolution.
 */
export function setStoredPreviewFollowPublicationForTests(
	scope: PreviewServiceScope,
	taskId: string,
	publication: RuntimePreviewFollowPublication | null,
): void {
	const state = getState(scope, taskId);
	state.publication = publication;
}
