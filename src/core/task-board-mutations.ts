import { resolveCardAutomationPrKey } from "../pr-tracking/pr-card-selection";
import { isTrackingSupportedPr, parseCanonicalPrKey } from "../pr-tracking/pr-key-parsing";
import type {
	RuntimeAgentId,
	RuntimeBoardCard,
	RuntimeBoardColumnId,
	RuntimeBoardData,
	RuntimeBoardDependency,
	RuntimeTaskAutoReviewMode,
	RuntimeTaskClineSettings,
	RuntimeTaskImage,
	RuntimeTaskPullRequest,
} from "./api-contract";
import { getPullRequestIdentityKey } from "./pull-request-links";
import { createRandomHexId, createUniqueTaskId } from "./task-id";
import { resolveTaskTitle } from "./task-title";

export interface RuntimeCreateTaskInput {
	taskId?: string;
	title?: string;
	prompt: string;
	startInPlanMode?: boolean;
	autoReviewEnabled?: boolean;
	autoReviewMode?: RuntimeTaskAutoReviewMode;
	images?: RuntimeTaskImage[];
	agentId?: RuntimeAgentId;
	clineSettings?: RuntimeTaskClineSettings;
	baseRef: string;
	/** UPD-0: missing values normalize to true; an explicit false is persisted as false. */
	updateBaseRefBeforeStart?: boolean;
	/** PRTRACK-1: "Auto address comments"; defaults to true when omitted. */
	autoAddressComments?: boolean;
	/** PRTRACK-1: "Auto complete task when PR is merged"; defaults to true when omitted. */
	autoFinishOnMerge?: boolean;
	/**
	 * AM: "Auto-merge when CI passes" preference. The server default is on
	 * (absent reads true), so only an explicit false is persisted here as the
	 * creation-time opt-out; true/omitted leaves the field absent. Arming
	 * still requires the dedicated settings mutation's server-side policy
	 * bind — this never arms anything by itself.
	 */
	autoMergeWhenApproved?: boolean;
}

export interface RuntimeUpdateTaskInput {
	title?: string;
	prompt: string;
	startInPlanMode?: boolean;
	autoReviewEnabled?: boolean;
	autoReviewMode?: RuntimeTaskAutoReviewMode;
	images?: RuntimeTaskImage[];
	agentId?: RuntimeAgentId | null;
	clineSettings?: RuntimeTaskClineSettings | null;
	baseRef: string;
	/** UPD-0: undefined keeps the card's existing policy; explicit values overwrite. */
	updateBaseRefBeforeStart?: boolean;
}

function normalizeTaskAutoReviewMode(value: RuntimeTaskAutoReviewMode | null | undefined): RuntimeTaskAutoReviewMode {
	if (value === "pr") {
		return value;
	}
	return "commit";
}

// Copy image metadata so board tasks do not retain caller-owned array or object references.
function cloneTaskImages(images?: RuntimeTaskImage[]): RuntimeTaskImage[] | undefined {
	return images && images.length > 0 ? images.map((image) => ({ ...image })) : undefined;
}

function cloneTaskClineSettings(settings?: RuntimeTaskClineSettings | null): RuntimeTaskClineSettings | undefined {
	if (settings === undefined || settings === null) {
		return undefined;
	}
	const providerId = settings.providerId?.trim();
	const modelId = settings.modelId?.trim();
	return {
		...(providerId ? { providerId } : {}),
		...(modelId ? { modelId } : {}),
		...(settings.reasoningEffort ? { reasoningEffort: settings.reasoningEffort } : {}),
	};
}

export interface RuntimeCreateTaskResult {
	board: RuntimeBoardData;
	task: RuntimeBoardCard;
}

export interface RuntimeMoveTaskResult {
	moved: boolean;
	board: RuntimeBoardData;
	task: RuntimeBoardCard | null;
	fromColumnId: RuntimeBoardColumnId | null;
}

export interface RuntimeUpdateTaskResult {
	board: RuntimeBoardData;
	task: RuntimeBoardCard | null;
	updated: boolean;
}

export interface RuntimeAddTaskDependencyResult {
	board: RuntimeBoardData;
	added: boolean;
	reason?: "missing_task" | "same_task" | "duplicate" | "trash_task" | "non_backlog";
	dependency?: RuntimeBoardDependency;
}

export interface RuntimeRemoveTaskDependencyResult {
	board: RuntimeBoardData;
	removed: boolean;
}

export interface RuntimeTrashTaskResult extends RuntimeMoveTaskResult {
	readyTaskIds: string[];
}

export interface RuntimeDeleteTasksResult {
	board: RuntimeBoardData;
	deleted: boolean;
	deletedTaskIds: string[];
}

function collectExistingTaskIds(board: RuntimeBoardData): Set<string> {
	const existingIds = new Set<string>();
	for (const column of board.columns) {
		for (const card of column.cards) {
			existingIds.add(card.id);
		}
	}
	return existingIds;
}

function collectTaskIds(board: RuntimeBoardData): Set<string> {
	const taskIds = new Set<string>();
	for (const column of board.columns) {
		for (const card of column.cards) {
			taskIds.add(card.id);
		}
	}
	return taskIds;
}

function createDependencyId(): string {
	return createRandomHexId(8);
}

function createDependencyPairKey(backlogTaskId: string, linkedTaskId: string): string {
	return `${backlogTaskId}::${linkedTaskId}`;
}

function hasDependencyPair(board: RuntimeBoardData, backlogTaskId: string, linkedTaskId: string): boolean {
	const pairKey = createDependencyPairKey(backlogTaskId, linkedTaskId);
	for (const dependency of board.dependencies) {
		const existing = resolveDependencyEndpoints(board, dependency.fromTaskId, dependency.toTaskId);
		if ("reason" in existing) {
			continue;
		}
		if (createDependencyPairKey(existing.backlogTaskId, existing.linkedTaskId) === pairKey) {
			return true;
		}
	}
	return false;
}

export function findTaskLocation(
	board: RuntimeBoardData,
	taskId: string,
): {
	columnIndex: number;
	taskIndex: number;
	columnId: RuntimeBoardColumnId;
	task: RuntimeBoardCard;
} | null {
	for (const [columnIndex, column] of board.columns.entries()) {
		const taskIndex = column.cards.findIndex((card) => card.id === taskId);
		if (taskIndex === -1) {
			continue;
		}
		const task = column.cards[taskIndex];
		if (!task) {
			continue;
		}
		return {
			columnIndex,
			taskIndex,
			columnId: column.id,
			task,
		};
	}
	return null;
}

function resolveDependencyEndpoints(
	board: RuntimeBoardData,
	firstTaskId: string,
	secondTaskId: string,
	options?: { retainSettledPrerequisites?: boolean },
):
	| {
			backlogTaskId: string;
			linkedTaskId: string;
	  }
	| { reason: RuntimeAddTaskDependencyResult["reason"] } {
	const firstColumnId = getTaskColumnId(board, firstTaskId);
	const secondColumnId = getTaskColumnId(board, secondTaskId);
	if (!firstColumnId || !secondColumnId) {
		return { reason: "missing_task" };
	}
	const isSettled = (columnId: RuntimeBoardColumnId) => columnId === "done" || columnId === "trash";
	if (isSettled(firstColumnId) || isSettled(secondColumnId)) {
		// B-9: an existing edge from a backlog dependent to a prerequisite that
		// reached done or trash is retained as stored. The dispatch queue reads
		// it to require a delivery receipt (done) or to keep the dependent
		// blocked (trash) — dropping it would make the dependent look free.
		if (options?.retainSettledPrerequisites && firstColumnId === "backlog" && isSettled(secondColumnId)) {
			return { backlogTaskId: firstTaskId, linkedTaskId: secondTaskId };
		}
		return { reason: "trash_task" };
	}
	const firstIsBacklog = firstColumnId === "backlog";
	const secondIsBacklog = secondColumnId === "backlog";
	if (firstIsBacklog && secondIsBacklog) {
		return {
			backlogTaskId: firstTaskId,
			linkedTaskId: secondTaskId,
		};
	}
	if (!firstIsBacklog && !secondIsBacklog) {
		return { reason: "non_backlog" };
	}
	return firstIsBacklog
		? { backlogTaskId: firstTaskId, linkedTaskId: secondTaskId }
		: { backlogTaskId: secondTaskId, linkedTaskId: firstTaskId };
}

function getLinkedBacklogTaskIdsReadyAfterTaskCompleted(
	board: RuntimeBoardData,
	taskId: string,
	toColumnId: RuntimeBoardColumnId | null,
): string[] {
	// Completing a task (move to the done column) unblocks its linked backlog
	// tasks. Discarding a task (move to trash) never does: failed or thrown
	// away work must not start dependent work.
	if (!taskId || board.dependencies.length === 0 || toColumnId !== "done") {
		return [];
	}
	const readyTaskIds = new Set<string>();
	for (const dependency of board.dependencies) {
		if (dependency.toTaskId !== taskId) {
			continue;
		}
		if (getTaskColumnId(board, dependency.fromTaskId) !== "backlog") {
			continue;
		}
		readyTaskIds.add(dependency.fromTaskId);
	}
	return [...readyTaskIds];
}

export function updateTaskDependencies(board: RuntimeBoardData): RuntimeBoardData {
	if (board.dependencies.length === 0) {
		return board;
	}
	const taskIds = collectTaskIds(board);
	const dependencies: RuntimeBoardDependency[] = [];
	const existingPairs = new Set<string>();
	for (const dependency of board.dependencies) {
		const firstTaskId = dependency.fromTaskId.trim();
		const secondTaskId = dependency.toTaskId.trim();
		if (!firstTaskId || !secondTaskId || firstTaskId === secondTaskId) {
			continue;
		}
		if (!taskIds.has(firstTaskId) || !taskIds.has(secondTaskId)) {
			continue;
		}
		const resolved = resolveDependencyEndpoints(board, firstTaskId, secondTaskId, {
			// B-9: edges to done/trash prerequisites survive normalization so the
			// backend dispatch service can still see them. New links to done or
			// trash tasks remain rejected via the default (no-option) path.
			retainSettledPrerequisites: true,
		});
		if ("reason" in resolved) {
			continue;
		}
		const pairKey = createDependencyPairKey(resolved.backlogTaskId, resolved.linkedTaskId);
		if (existingPairs.has(pairKey)) {
			continue;
		}
		existingPairs.add(pairKey);
		dependencies.push({
			id: dependency.id,
			fromTaskId: resolved.backlogTaskId,
			toTaskId: resolved.linkedTaskId,
			createdAt: dependency.createdAt,
		});
	}
	if (
		dependencies.length === board.dependencies.length &&
		dependencies.every((dependency, index) => {
			const current = board.dependencies[index];
			return (
				current &&
				current.id === dependency.id &&
				current.fromTaskId === dependency.fromTaskId &&
				current.toTaskId === dependency.toTaskId &&
				current.createdAt === dependency.createdAt
			);
		})
	) {
		return board;
	}
	return {
		...board,
		dependencies,
	};
}

export function addTaskToColumn(
	board: RuntimeBoardData,
	columnId: RuntimeBoardColumnId,
	input: RuntimeCreateTaskInput,
	randomUuid: () => string,
	now: number = Date.now(),
): RuntimeCreateTaskResult {
	const prompt = input.prompt.trim();
	if (!prompt) {
		throw new Error("Task prompt is required.");
	}
	const baseRef = input.baseRef.trim();
	if (!baseRef) {
		throw new Error("Task baseRef is required.");
	}
	const existingIds = collectExistingTaskIds(board);
	const explicitTaskId = input.taskId?.trim();
	if (explicitTaskId && existingIds.has(explicitTaskId)) {
		throw new Error(`Task "${explicitTaskId}" already exists.`);
	}
	const task: RuntimeBoardCard = {
		id: explicitTaskId || createUniqueTaskId(existingIds, randomUuid),
		title: resolveTaskTitle(input.title, prompt),
		prompt,
		startInPlanMode: Boolean(input.startInPlanMode),
		autoReviewEnabled: Boolean(input.autoReviewEnabled),
		autoReviewMode: normalizeTaskAutoReviewMode(input.autoReviewMode),
		images: cloneTaskImages(input.images),
		...(input.agentId ? { agentId: input.agentId } : {}),
		...(input.clineSettings !== undefined ? { clineSettings: cloneTaskClineSettings(input.clineSettings) } : {}),
		baseRef,
		// UPD-0: missing normalizes to true; explicit false survives.
		updateBaseRefBeforeStart: input.updateBaseRefBeforeStart !== false,
		// PRTRACK-1: both PR automation consumers are always installed, so
		// omitted preferences default to true; an explicit false is kept.
		autoAddressComments: input.autoAddressComments !== false,
		autoFinishOnMerge: input.autoFinishOnMerge !== false,
		// AM: the auto-merge opt-in defaults to on (absent reads true), so a
		// creation-time true/omitted leaves the field absent; only an explicit
		// false persists the opt-out. Arming still requires the dedicated
		// settings mutation's server-side policy bind.
		...(input.autoMergeWhenApproved === false ? { autoMergeWhenApproved: false } : {}),
		createdAt: now,
		updatedAt: now,
	};

	const targetColumnIndex = board.columns.findIndex((column) => column.id === columnId);
	if (targetColumnIndex === -1) {
		throw new Error(`Column ${columnId} not found.`);
	}

	const columns = board.columns.map((column, index) => {
		if (index !== targetColumnIndex) {
			return column;
		}
		return {
			...column,
			cards: [task, ...column.cards],
		};
	});

	return {
		board: {
			...board,
			columns,
		},
		task,
	};
}

export function getTaskColumnId(board: RuntimeBoardData, taskId: string): RuntimeBoardColumnId | null {
	const normalizedTaskId = taskId.trim();
	if (!normalizedTaskId) {
		return null;
	}
	const found = findTaskLocation(board, normalizedTaskId);
	return found ? found.columnId : null;
}

export function addTaskDependency(
	board: RuntimeBoardData,
	firstTaskId: string,
	secondTaskId: string,
): RuntimeAddTaskDependencyResult {
	const normalizedFirstTaskId = firstTaskId.trim();
	const normalizedSecondTaskId = secondTaskId.trim();
	if (!normalizedFirstTaskId || !normalizedSecondTaskId) {
		return { board, added: false, reason: "missing_task" };
	}
	if (normalizedFirstTaskId === normalizedSecondTaskId) {
		return { board, added: false, reason: "same_task" };
	}
	const resolved = resolveDependencyEndpoints(board, normalizedFirstTaskId, normalizedSecondTaskId);
	if ("reason" in resolved) {
		return { board, added: false, reason: resolved.reason };
	}
	if (hasDependencyPair(board, resolved.backlogTaskId, resolved.linkedTaskId)) {
		return { board, added: false, reason: "duplicate" };
	}
	const dependency: RuntimeBoardDependency = {
		id: createDependencyId(),
		fromTaskId: resolved.backlogTaskId,
		toTaskId: resolved.linkedTaskId,
		createdAt: Date.now(),
	};
	return {
		board: {
			...board,
			dependencies: [...board.dependencies, dependency],
		},
		added: true,
		dependency,
	};
}

export function canAddTaskDependency(board: RuntimeBoardData, firstTaskId: string, secondTaskId: string): boolean {
	const normalizedFirstTaskId = firstTaskId.trim();
	const normalizedSecondTaskId = secondTaskId.trim();
	if (!normalizedFirstTaskId || !normalizedSecondTaskId || normalizedFirstTaskId === normalizedSecondTaskId) {
		return false;
	}
	const resolved = resolveDependencyEndpoints(board, normalizedFirstTaskId, normalizedSecondTaskId);
	if ("reason" in resolved) {
		return false;
	}
	return !hasDependencyPair(board, resolved.backlogTaskId, resolved.linkedTaskId);
}

export function removeTaskDependency(board: RuntimeBoardData, dependencyId: string): RuntimeRemoveTaskDependencyResult {
	const dependencies = board.dependencies.filter((dependency) => dependency.id !== dependencyId);
	if (dependencies.length === board.dependencies.length) {
		return { board, removed: false };
	}
	return {
		board: {
			...board,
			dependencies,
		},
		removed: true,
	};
}

export function getReadyLinkedTaskIdsForTaskInDone(board: RuntimeBoardData, taskId: string): string[] {
	return getLinkedBacklogTaskIdsReadyAfterTaskCompleted(board, taskId, getTaskColumnId(board, taskId));
}

// Discarding a task (move to trash) does not unblock linked tasks, so the
// ready list is always empty. The move itself still happens so the card is
// persisted before any cleanup side effects run.
export function trashTaskAndGetReadyLinkedTaskIds(
	board: RuntimeBoardData,
	taskId: string,
	now: number = Date.now(),
): RuntimeTrashTaskResult {
	const movedToTrash = moveTaskToColumn(board, taskId, "trash", now);
	return {
		...movedToTrash,
		readyTaskIds: [],
	};
}

export function completeTaskAndGetReadyLinkedTaskIds(
	board: RuntimeBoardData,
	taskId: string,
	now: number = Date.now(),
): RuntimeTrashTaskResult {
	const readyTaskIds = getLinkedBacklogTaskIdsReadyAfterTaskCompleted(board, taskId, "done");
	const movedToDone = moveTaskToColumn(board, taskId, "done", now);
	// The released dependents are reported even when the card was already in
	// Done (no-op move): merge-completion re-runs this idempotent completion
	// and its successor dispatch pass must still see the released cards.
	return {
		...movedToDone,
		readyTaskIds,
	};
}

export function deleteTasksFromBoard(board: RuntimeBoardData, taskIds: Iterable<string>): RuntimeDeleteTasksResult {
	const normalizedTaskIds = new Set(
		Array.from(taskIds, (taskId) => taskId.trim()).filter((taskId) => taskId.length > 0),
	);
	if (normalizedTaskIds.size === 0) {
		return {
			board,
			deleted: false,
			deletedTaskIds: [],
		};
	}

	const deletedTaskIds: string[] = [];
	const columns = board.columns.map((column) => {
		const remainingCards = column.cards.filter((card) => {
			if (!normalizedTaskIds.has(card.id)) {
				return true;
			}
			deletedTaskIds.push(card.id);
			return false;
		});
		return remainingCards.length === column.cards.length ? column : { ...column, cards: remainingCards };
	});

	if (deletedTaskIds.length === 0) {
		return {
			board,
			deleted: false,
			deletedTaskIds: [],
		};
	}

	const deletedTaskIdSet = new Set(deletedTaskIds);
	const dependencies = board.dependencies.filter(
		(dependency) => !deletedTaskIdSet.has(dependency.fromTaskId) && !deletedTaskIdSet.has(dependency.toTaskId),
	);

	return {
		board: {
			...board,
			columns,
			dependencies,
		},
		deleted: true,
		deletedTaskIds,
	};
}

export function moveTaskToColumn(
	board: RuntimeBoardData,
	taskId: string,
	targetColumnId: RuntimeBoardColumnId,
	nowOrOptions: number | { now?: number; insertAtTop?: boolean } = Date.now(),
): RuntimeMoveTaskResult {
	const now = typeof nowOrOptions === "number" ? nowOrOptions : (nowOrOptions.now ?? Date.now());
	const insertAtTop = typeof nowOrOptions === "object" && nowOrOptions.insertAtTop === true;
	const normalizedTaskId = taskId.trim();
	if (!normalizedTaskId) {
		return {
			moved: false,
			board,
			task: null,
			fromColumnId: null,
		};
	}

	const found = findTaskLocation(board, normalizedTaskId);
	if (!found) {
		return {
			moved: false,
			board,
			task: null,
			fromColumnId: null,
		};
	}
	if (found.columnId === targetColumnId) {
		return {
			moved: false,
			board,
			task: found.task,
			fromColumnId: found.columnId,
		};
	}
	const targetColumnIndex = board.columns.findIndex((column) => column.id === targetColumnId);
	if (targetColumnIndex === -1) {
		return {
			moved: false,
			board,
			task: found.task,
			fromColumnId: found.columnId,
		};
	}

	const sourceColumn = board.columns[found.columnIndex];
	const targetColumn = board.columns[targetColumnIndex];
	if (!sourceColumn || !targetColumn) {
		return {
			moved: false,
			board,
			task: found.task,
			fromColumnId: found.columnId,
		};
	}

	const sourceCards = [...sourceColumn.cards];
	const [task] = sourceCards.splice(found.taskIndex, 1);
	if (!task) {
		return {
			moved: false,
			board,
			task: found.task,
			fromColumnId: found.columnId,
		};
	}
	const movedTask: RuntimeBoardCard = {
		...task,
		updatedAt: now,
	};
	// MERGE-1: persist the manual-reopen marker before the task is exposed
	// in In Review, so the same merged PR does not immediately send it back
	// to Done (a later merge still completes it). The marker clears when
	// the task settles in Done or Trash.
	if (found.columnId === "done" && targetColumnId === "review") {
		movedTask.manualReopenAt = now;
	} else if (targetColumnId === "done" || targetColumnId === "trash") {
		delete movedTask.manualReopenAt;
	}
	const targetCards =
		targetColumnId === "trash" || targetColumnId === "done" || insertAtTop
			? [movedTask, ...targetColumn.cards]
			: [...targetColumn.cards, movedTask];

	const columns = board.columns.map((column, index) => {
		if (index === found.columnIndex) {
			return {
				...column,
				cards: sourceCards,
			};
		}
		if (index === targetColumnIndex) {
			return {
				...column,
				cards: targetCards,
			};
		}
		return column;
	});

	return {
		moved: true,
		board: updateTaskDependencies({
			...board,
			columns,
		}),
		task: movedTask,
		fromColumnId: found.columnId,
	};
}

export function updateTask(
	board: RuntimeBoardData,
	taskId: string,
	input: RuntimeUpdateTaskInput,
	now: number = Date.now(),
): RuntimeUpdateTaskResult {
	const normalizedTaskId = taskId.trim();
	if (!normalizedTaskId) {
		return {
			board,
			task: null,
			updated: false,
		};
	}

	const prompt = input.prompt.trim();
	if (!prompt) {
		return {
			board,
			task: null,
			updated: false,
		};
	}

	const baseRef = input.baseRef.trim();
	if (!baseRef) {
		return {
			board,
			task: null,
			updated: false,
		};
	}

	let updatedTask: RuntimeBoardCard | null = null;
	const columns = board.columns.map((column) => {
		let columnUpdated = false;
		const cards = column.cards.map((card) => {
			if (card.id !== normalizedTaskId) {
				return card;
			}
			columnUpdated = true;
			updatedTask = {
				...card,
				title: resolveTaskTitle(input.title, prompt),
				prompt,
				startInPlanMode: Boolean(input.startInPlanMode),
				autoReviewEnabled: Boolean(input.autoReviewEnabled),
				autoReviewMode: normalizeTaskAutoReviewMode(input.autoReviewMode),
				images: input.images === undefined ? card.images : cloneTaskImages(input.images),
				agentId: input.agentId === undefined ? card.agentId : (input.agentId ?? undefined),
				clineSettings:
					input.clineSettings === undefined
						? cloneTaskClineSettings(card.clineSettings)
						: input.clineSettings === null
							? undefined
							: cloneTaskClineSettings(input.clineSettings),
				baseRef,
				// UPD-0: an explicit false must survive; a missing input keeps the
				// card's policy (normalized so legacy cards read as true).
				updateBaseRefBeforeStart:
					input.updateBaseRefBeforeStart === undefined
						? card.updateBaseRefBeforeStart !== false
						: input.updateBaseRefBeforeStart,
				updatedAt: now,
			};
			return updatedTask;
		});
		return columnUpdated ? { ...column, cards } : column;
	});

	if (!updatedTask) {
		return {
			board,
			task: null,
			updated: false,
		};
	}

	return {
		board: {
			...board,
			columns,
		},
		task: updatedTask,
		updated: true,
	};
}

// --- PRLINK-0: pull request links --------------------------------------------

/** Hard cap on stored pull requests per task card. */
const MAX_TASK_PULL_REQUESTS = 20;

/**
 * PRLINK-6: minimum spacing between `lastSeenAt` advances. Duplicate
 * observations (repeated captures, polling, refreshes) coalesce: the stamp
 * only moves when at least 10 minutes have passed, so polling can never
 * produce a timestamp-only write every minute.
 */
export const LAST_SEEN_OBSERVATION_THROTTLE_MS = 600_000;

export interface RuntimeTaskPullRequestSnapshotUpdate {
	title?: string;
	state?: RuntimeTaskPullRequest["state"];
	stateCheckedAt?: number;
	/** PRLINK-6: explicit observation time (caller already applied the throttle). */
	lastSeenAt?: number;
	/**
	 * PRLINK-9: provider detail projected from a metadata refresh (same read
	 * as title/state). Only provided fields are set.
	 */
	headSha?: string;
	additions?: number;
	deletions?: number;
	changedFiles?: number;
	commits?: number;
	comments?: number;
	reviewComments?: number;
	openedAt?: number;
	updatedAt?: number;
	labels?: string[];
	mergeableState?: string;
	requestedReviewers?: string[];
}

export interface RuntimeAddTaskPullRequestsResult {
	board: RuntimeBoardData;
	task: RuntimeBoardCard | null;
	added: boolean;
}

export interface RuntimeRemoveTaskPullRequestResult {
	board: RuntimeBoardData;
	task: RuntimeBoardCard | null;
	removed: boolean;
}

export interface RuntimeUpdateTaskPullRequestSnapshotResult {
	board: RuntimeBoardData;
	task: RuntimeBoardCard | null;
	updated: boolean;
}

function replaceTaskCard(board: RuntimeBoardData, taskId: string, nextTask: RuntimeBoardCard): RuntimeBoardData {
	const columns = board.columns.map((column) =>
		column.cards.some((card) => card.id === taskId)
			? { ...column, cards: column.cards.map((card) => (card.id === taskId ? nextTask : card)) }
			: column,
	);
	return { ...board, columns };
}

/**
 * Fills only the snapshot fields missing from `current` with values from
 * `incoming`. Returns null when nothing changes. The stored identity
 * (provider/host/repository/number/source/createdAt) is never overwritten.
 */
function backfillPullRequestSnapshot(
	current: RuntimeTaskPullRequest,
	incoming: RuntimeTaskPullRequest,
): RuntimeTaskPullRequest | null {
	let changed = false;
	const next: RuntimeTaskPullRequest = { ...current };
	if (next.title === undefined && incoming.title !== undefined) {
		next.title = incoming.title;
		changed = true;
	}
	if (next.state === undefined && incoming.state !== undefined) {
		next.state = incoming.state;
		changed = true;
	}
	if (next.stateCheckedAt === undefined && incoming.stateCheckedAt !== undefined) {
		next.stateCheckedAt = incoming.stateCheckedAt;
		changed = true;
	}
	return changed ? next : null;
}

/**
 * Records pull requests against a task. Deduped by identity key: an existing
 * entry keeps its position, `createdAt`, and `source` and only backfills
 * missing snapshot fields. New entries append (first-appearance order is
 * preserved across interleaved adds) with `lastSeenAt` seeded to their
 * `createdAt`; an `isPrimary` flag on incoming entries is never honored
 * (capture/manual-add inputs cannot set the display primary).
 *
 * PRLINK-6: a duplicate observation may advance the stored `lastSeenAt`, but
 * only when at least `LAST_SEEN_OBSERVATION_THROTTLE_MS` have passed since
 * the last observation, and it never moves backward on a clock regression.
 * When other fields already force a save, the newer observation time rides
 * along in the same write.
 *
 * When the cap is exceeded, eviction protects the explicit display primary
 * and the selected Automation PR: the oldest unprotected non-manual entry
 * is dropped first, otherwise the oldest unprotected manual entry.
 * `added` is true only when the stored array changed.
 */
export function addTaskPullRequests(
	board: RuntimeBoardData,
	taskId: string,
	pullRequests: RuntimeTaskPullRequest[],
	now: number = Date.now(),
): RuntimeAddTaskPullRequestsResult {
	const normalizedTaskId = taskId.trim();
	const found = normalizedTaskId ? findTaskLocation(board, normalizedTaskId) : null;
	if (!found) {
		return { board, task: null, added: false };
	}
	const task = found.task;
	if (pullRequests.length === 0) {
		return { board, task, added: false };
	}

	const nextPullRequests = [...(task.pullRequests ?? [])];
	const positionByKey = new Map<string, number>();
	nextPullRequests.forEach((pullRequest, index) => {
		positionByKey.set(getPullRequestIdentityKey(pullRequest), index);
	});

	let changed = false;
	for (const incoming of pullRequests) {
		const key = getPullRequestIdentityKey(incoming);
		const existingIndex = positionByKey.get(key);
		if (existingIndex === undefined) {
			positionByKey.set(key, nextPullRequests.length);
			const entry: RuntimeTaskPullRequest = {
				...incoming,
				// New record: last observed is the first recorded time.
				lastSeenAt: incoming.lastSeenAt ?? incoming.createdAt,
			};
			// Incoming capture/manual-add inputs may not set the display primary.
			delete entry.isPrimary;
			nextPullRequests.push(entry);
			changed = true;
			continue;
		}
		const existing = nextPullRequests[existingIndex];
		if (existing !== undefined) {
			const backfilled = backfillPullRequestSnapshot(existing, incoming);
			let entry: RuntimeTaskPullRequest = backfilled ?? existing;
			// Successful capture/delivery/manual re-add is an observation:
			// coalesce it, include it in an already-dirty write, never regress.
			const lastSeen = existing.lastSeenAt ?? existing.createdAt;
			const otherFieldsChanged = backfilled !== null;
			const observationOldEnough = now - lastSeen >= LAST_SEEN_OBSERVATION_THROTTLE_MS;
			if (now >= lastSeen && (otherFieldsChanged || observationOldEnough)) {
				entry = { ...entry, lastSeenAt: now };
			}
			if (entry !== existing) {
				nextPullRequests[existingIndex] = entry;
				changed = true;
			}
		}
	}

	const selectedAutomationPrKey = task.selectedAutomationPrKey;
	const isEvictionProtected = (pullRequest: RuntimeTaskPullRequest): boolean =>
		pullRequest.isPrimary === true ||
		(selectedAutomationPrKey !== undefined && getPullRequestIdentityKey(pullRequest) === selectedAutomationPrKey);

	while (nextPullRequests.length > MAX_TASK_PULL_REQUESTS) {
		let dropIndex = nextPullRequests.findIndex(
			(pullRequest) => !isEvictionProtected(pullRequest) && pullRequest.source !== "manual",
		);
		if (dropIndex === -1) {
			dropIndex = nextPullRequests.findIndex(
				(pullRequest) => !isEvictionProtected(pullRequest) && pullRequest.source === "manual",
			);
		}
		// Malformed data with several explicit primaries (plus a selected
		// Automation PR) can leave nothing unprotected; drop the oldest
		// entry anyway instead of looping forever.
		if (dropIndex === -1) {
			dropIndex = 0;
		}
		nextPullRequests.splice(dropIndex, 1);
		changed = true;
	}

	if (!changed) {
		return { board, task, added: false };
	}
	const nextTask: RuntimeBoardCard = { ...task, pullRequests: nextPullRequests, updatedAt: now };
	if (
		task.armedAutoMergePolicyRevision !== undefined &&
		resolveCardAutomationPrKey(task).key !== resolveCardAutomationPrKey(nextTask).key
	) {
		nextTask.autoMergeWhenApproved = false;
		delete nextTask.armedAutoMergePolicyRevision;
		nextTask.settingsRevision = (task.settingsRevision ?? 0) + 1;
	}
	return {
		board: replaceTaskCard(board, normalizedTaskId, nextTask),
		task: nextTask,
		added: true,
	};
}

/** Removes a stored pull request by identity key (case-insensitive). */
export function removeTaskPullRequest(
	board: RuntimeBoardData,
	taskId: string,
	identityKey: string,
	now: number = Date.now(),
): RuntimeRemoveTaskPullRequestResult {
	const normalizedTaskId = taskId.trim();
	const found = normalizedTaskId ? findTaskLocation(board, normalizedTaskId) : null;
	if (!found) {
		return { board, task: null, removed: false };
	}
	const task = found.task;
	const existing = task.pullRequests;
	if (!existing) {
		return { board, task, removed: false };
	}
	const nextPullRequests = existing.filter((pullRequest) => getPullRequestIdentityKey(pullRequest) !== identityKey);
	if (nextPullRequests.length === existing.length) {
		return { board, task, removed: false };
	}
	// PRTRACK-1: if the removed link was the card's selected automation PR,
	// the selection is dangling — clear it (and bump the settings revision)
	// so the card reads as unselected instead of keeping demand/gates alive
	// through a selection that no longer matches any link.
	const selection = task.selectedAutomationPrKey;
	const selectionRemoved = selection === identityKey;
	const nextTask: RuntimeBoardCard = {
		...task,
		pullRequests: nextPullRequests,
		...(selectionRemoved
			? { selectedAutomationPrKey: undefined, settingsRevision: (task.settingsRevision ?? 0) + 1 }
			: {}),
		updatedAt: now,
	};
	const implicitTargetChanged =
		task.armedAutoMergePolicyRevision !== undefined &&
		resolveCardAutomationPrKey(task).key !== resolveCardAutomationPrKey(nextTask).key;
	if (selectionRemoved || implicitTargetChanged) {
		if (selectionRemoved) delete nextTask.selectedAutomationPrKey;
		nextTask.settingsRevision = (task.settingsRevision ?? 0) + 1;
		// AM-1: unlinking the selected Automation PR disarms the auto-merge
		// opt-in — the armed revision bound to it is now meaningless.
		nextTask.autoMergeWhenApproved = false;
		delete nextTask.armedAutoMergePolicyRevision;
	}
	return {
		board: replaceTaskCard(board, normalizedTaskId, nextTask),
		task: nextTask,
		removed: true,
	};
}

/**
 * Updates the stored snapshot for one pull request. Only provided fields are
 * set; when `title` or `state` is provided without `stateCheckedAt`, the
 * stamp is set to `now`. PRLINK-6: a successful observation write also
 * advances `lastSeenAt` — an explicit `snapshot.lastSeenAt` is applied as
 * given, otherwise the write carries `now` along — and the observation
 * time never moves backward. PRLINK-9: provider detail fields (head SHA,
 * change counts, comment counts, labels, ...) are applied when provided.
 */
export function updateTaskPullRequestSnapshot(
	board: RuntimeBoardData,
	taskId: string,
	identityKey: string,
	snapshot: RuntimeTaskPullRequestSnapshotUpdate,
	now: number = Date.now(),
): RuntimeUpdateTaskPullRequestSnapshotResult {
	const normalizedTaskId = taskId.trim();
	const found = normalizedTaskId ? findTaskLocation(board, normalizedTaskId) : null;
	if (!found) {
		return { board, task: null, updated: false };
	}
	const task = found.task;
	const existing = task.pullRequests;
	const hasDetailWrite =
		snapshot.headSha !== undefined ||
		snapshot.additions !== undefined ||
		snapshot.deletions !== undefined ||
		snapshot.changedFiles !== undefined ||
		snapshot.commits !== undefined ||
		snapshot.comments !== undefined ||
		snapshot.reviewComments !== undefined ||
		snapshot.openedAt !== undefined ||
		snapshot.updatedAt !== undefined ||
		snapshot.labels !== undefined ||
		snapshot.mergeableState !== undefined ||
		snapshot.requestedReviewers !== undefined;
	if (
		!existing ||
		(snapshot.title === undefined &&
			snapshot.state === undefined &&
			snapshot.stateCheckedAt === undefined &&
			snapshot.lastSeenAt === undefined &&
			!hasDetailWrite)
	) {
		return { board, task, updated: false };
	}
	const observationWrite =
		snapshot.title !== undefined ||
		snapshot.state !== undefined ||
		snapshot.stateCheckedAt !== undefined ||
		hasDetailWrite;
	let foundMatch = false;
	const nextPullRequests = existing.map((pullRequest) => {
		if (getPullRequestIdentityKey(pullRequest) !== identityKey) {
			return pullRequest;
		}
		foundMatch = true;
		const next: RuntimeTaskPullRequest = { ...pullRequest };
		if (snapshot.title !== undefined) {
			next.title = snapshot.title;
		}
		if (snapshot.state !== undefined) {
			next.state = snapshot.state;
		}
		if (snapshot.stateCheckedAt !== undefined) {
			next.stateCheckedAt = snapshot.stateCheckedAt;
		} else if (snapshot.title !== undefined || snapshot.state !== undefined) {
			next.stateCheckedAt = now;
		}
		if (snapshot.headSha !== undefined) {
			next.headSha = snapshot.headSha;
		}
		if (snapshot.additions !== undefined) {
			next.additions = snapshot.additions;
		}
		if (snapshot.deletions !== undefined) {
			next.deletions = snapshot.deletions;
		}
		if (snapshot.changedFiles !== undefined) {
			next.changedFiles = snapshot.changedFiles;
		}
		if (snapshot.commits !== undefined) {
			next.commits = snapshot.commits;
		}
		if (snapshot.comments !== undefined) {
			next.comments = snapshot.comments;
		}
		if (snapshot.reviewComments !== undefined) {
			next.reviewComments = snapshot.reviewComments;
		}
		if (snapshot.openedAt !== undefined) {
			next.openedAt = snapshot.openedAt;
		}
		if (snapshot.updatedAt !== undefined) {
			next.updatedAt = snapshot.updatedAt;
		}
		if (snapshot.labels !== undefined) {
			next.labels = snapshot.labels;
		}
		if (snapshot.mergeableState !== undefined) {
			next.mergeableState = snapshot.mergeableState;
		}
		if (snapshot.requestedReviewers !== undefined) {
			next.requestedReviewers = snapshot.requestedReviewers;
		}
		const lastSeen = next.lastSeenAt ?? next.createdAt;
		if (snapshot.lastSeenAt !== undefined) {
			if (snapshot.lastSeenAt >= lastSeen) {
				next.lastSeenAt = snapshot.lastSeenAt;
			}
		} else if (observationWrite && now >= lastSeen) {
			next.lastSeenAt = now;
		}
		return next;
	});
	if (!foundMatch) {
		return { board, task, updated: false };
	}
	const nextTask: RuntimeBoardCard = { ...task, pullRequests: nextPullRequests, updatedAt: now };
	return {
		board: replaceTaskCard(board, normalizedTaskId, nextTask),
		task: nextTask,
		updated: true,
	};
}

// --- PRLINK-6: display-only primary ------------------------------------------

export interface RuntimeSetPrimaryTaskPullRequestResult {
	board: RuntimeBoardData;
	task: RuntimeBoardCard | null;
	updated: boolean;
}

/**
 * Sets (or clears, with null) the display-only explicit primary. This is a
 * display preference only: it never reads or writes `selectedAutomationPrKey`,
 * the checkbox settings, tracking generations, repair ownership, or
 * completion markers, and it never authorizes automation.
 *
 * - `null` clears every explicit flag; a task with no flags is a no-op.
 * - An identity key sets exactly one flag and clears the rest (a malformed
 *   list with several flags is normalized on the way).
 * - Selecting the already-sole primary is a no-op (no revision/broadcast).
 * - Unknown task or unknown identity key is a no-op.
 */
export function setPrimaryTaskPullRequest(
	board: RuntimeBoardData,
	taskId: string,
	identityKey: string | null,
	now: number = Date.now(),
): RuntimeSetPrimaryTaskPullRequestResult {
	const normalizedTaskId = taskId.trim();
	const found = normalizedTaskId ? findTaskLocation(board, normalizedTaskId) : null;
	if (!found) {
		return { board, task: null, updated: false };
	}
	const task = found.task;
	const existing = task.pullRequests;
	if (!existing || existing.length === 0) {
		return { board, task, updated: false };
	}

	const primaryCount = existing.filter((pullRequest) => pullRequest.isPrimary === true).length;

	if (identityKey === null) {
		if (primaryCount === 0) {
			return { board, task, updated: false };
		}
		const nextPullRequests = existing.map((pullRequest) => {
			if (pullRequest.isPrimary !== true) {
				return pullRequest;
			}
			const next: RuntimeTaskPullRequest = { ...pullRequest };
			delete next.isPrimary;
			return next;
		});
		const nextTask: RuntimeBoardCard = { ...task, pullRequests: nextPullRequests, updatedAt: now };
		return {
			board: replaceTaskCard(board, normalizedTaskId, nextTask),
			task: nextTask,
			updated: true,
		};
	}

	const target = existing.find((pullRequest) => getPullRequestIdentityKey(pullRequest) === identityKey);
	if (!target) {
		return { board, task, updated: false };
	}
	if (primaryCount === 1 && target.isPrimary === true) {
		// Already the sole explicit primary: succeed without a revision bump.
		return { board, task, updated: false };
	}
	const nextPullRequests = existing.map((pullRequest) => {
		if (pullRequest === target) {
			return { ...pullRequest, isPrimary: true };
		}
		if (pullRequest.isPrimary === true) {
			const next: RuntimeTaskPullRequest = { ...pullRequest };
			delete next.isPrimary;
			return next;
		}
		return pullRequest;
	});
	const nextTask: RuntimeBoardCard = { ...task, pullRequests: nextPullRequests, updatedAt: now };
	return {
		board: replaceTaskCard(board, normalizedTaskId, nextTask),
		task: nextTask,
		updated: true,
	};
}

// --- PRTRACK-1: server-owned PR automation settings -------------------------

export interface RuntimeTaskPrSettingsInput {
	/** undefined = keep current; explicit boolean overwrites. */
	autoAddressComments?: boolean;
	/** undefined = keep current; explicit boolean overwrites. */
	autoFinishOnMerge?: boolean;
	/**
	 * Undefined keeps the preference; explicit booleans persist. Enabling
	 * can precede setup. Execution requires a selected/sole GitHub PR and
	 * a server-resolved repository CI policy revision.
	 */
	autoMergeWhenApproved?: boolean;
	/** AUTOREV-01: undefined = keep current; explicit boolean overwrites. Default on. */
	autoPrReviewEnabled?: boolean;
	/** AUTOREV-01: undefined = keep current; null = reset to inherit global; string = set concrete harness. */
	autoReviewHarnessOverride?: string | null;
	/** AUTOREV-01: undefined = keep current; null = reset to inherit global; 1–64 = set override. */
	autoReviewMaxIterationsOverride?: number | null;
	/** AUTOREV-01: undefined = keep current; null = reset to inherit global; boolean = set override. */
	autoReviewCanApproveOverride?: boolean | null;
	/** Must equal the card's current settingsRevision (absent reads as 0). */
	expectedSettingsRevision?: number;
}

/**
 * AM-1: server-resolved context for the auto-merge half of the settings
 * mutation. The caller (the trpc API) reads the policy BEFORE the locked
 * board write; this mutation only re-validates it against the freshly-read
 * card's selected Automation PR.
 */
export interface RuntimeUpdateTaskPrSettingsOptions {
	/**
	 * The current auto-merge policy of the card's selected Automation PR's
	 * repository (`null` = no policy available). The preference can be
	 * enabled without it, but remains unarmed until setup is complete.
	 */
	autoMergePolicy?: { repository: string; revision: number } | null;
}

export interface RuntimeUpdateTaskPrSettingsResult {
	board: RuntimeBoardData;
	task: RuntimeBoardCard | null;
	updated: boolean;
	/** True when expectedSettingsRevision did not match the stored revision. */
	conflict: boolean;
	/**
	 * Present when the write was rejected for an auto-merge precondition:
	 * "no_selected_pr" (no resolvable selected Automation PR to arm against)
	 * or "no_policy" (no current policy for the selected PR's repository).
	 */
	reason?: "no_selected_pr" | "no_policy";
	settingsRevision: number;
	autoAddressComments: boolean;
	autoFinishOnMerge: boolean;
	autoMergeWhenApproved: boolean;
	/** AUTOREV-01: effective auto-review enabled (default true when absent). */
	autoPrReviewEnabled: boolean;
	/** AUTOREV-01: task harness override (null = inherit global). */
	autoReviewHarnessOverride: string | null;
	/** AUTOREV-01: task iteration override (null = inherit global). */
	autoReviewMaxIterationsOverride: number | null;
	/** AUTOREV-01: task approve override (null = inherit global). */
	autoReviewCanApproveOverride: boolean | null;
	/** The repository policy revision the opt-in is armed against (null = not armed). */
	armedAutoMergePolicyRevision: number | null;
	selectedAutomationPrKey: string | null;
}

/**
 * The dedicated revision-checked settings mutation. Never called from the
 * whole-board save path: `saveWorkspaceState` carries the stored values over,
 * and reconciliation uses this same mutation when arming default-on tasks.
 *
 * Arming requires the selected/sole Automation PR to resolve to a github.com
 * link and the server to supply the current repository policy before this
 * write. The enabled preference can be saved before setup. The bind is validated against the
 * freshly-read card inside this mutation, so a concurrent selection change
 * cannot arm the card against the wrong repository. Disabling always wins.
 */
export function updateTaskPrSettings(
	board: RuntimeBoardData,
	taskId: string,
	input: RuntimeTaskPrSettingsInput,
	now: number = Date.now(),
	options: RuntimeUpdateTaskPrSettingsOptions = {},
): RuntimeUpdateTaskPrSettingsResult {
	const normalizedTaskId = taskId.trim();
	const found = normalizedTaskId ? findTaskLocation(board, normalizedTaskId) : null;
	const base = (task: RuntimeBoardCard): RuntimeUpdateTaskPrSettingsResult => ({
		board,
		task,
		updated: false,
		conflict: false,
		settingsRevision: task.settingsRevision ?? 0,
		autoAddressComments: task.autoAddressComments === true,
		autoFinishOnMerge: task.autoFinishOnMerge === true,
		autoMergeWhenApproved: task.autoMergeWhenApproved !== false,
		autoPrReviewEnabled: task.autoPrReviewEnabled !== false,
		autoReviewHarnessOverride: task.autoReviewHarnessOverride ?? null,
		autoReviewMaxIterationsOverride: task.autoReviewMaxIterationsOverride ?? null,
		autoReviewCanApproveOverride: task.autoReviewCanApproveOverride ?? null,
		armedAutoMergePolicyRevision: task.armedAutoMergePolicyRevision ?? null,
		selectedAutomationPrKey: task.selectedAutomationPrKey ?? null,
	});
	if (!found) {
		return {
			board,
			task: null,
			updated: false,
			conflict: false,
			settingsRevision: 0,
			autoAddressComments: false,
			autoFinishOnMerge: false,
			autoMergeWhenApproved: false,
			autoPrReviewEnabled: true,
			autoReviewHarnessOverride: null,
			autoReviewMaxIterationsOverride: null,
			autoReviewCanApproveOverride: null,
			armedAutoMergePolicyRevision: null,
			selectedAutomationPrKey: null,
		};
	}
	const task = found.task;
	const currentRevision = task.settingsRevision ?? 0;
	if (typeof input.expectedSettingsRevision === "number" && input.expectedSettingsRevision !== currentRevision) {
		return { ...base(task), conflict: true };
	}
	if (
		input.autoAddressComments === undefined &&
		input.autoFinishOnMerge === undefined &&
		input.autoMergeWhenApproved === undefined &&
		input.autoPrReviewEnabled === undefined &&
		input.autoReviewHarnessOverride === undefined &&
		input.autoReviewMaxIterationsOverride === undefined &&
		input.autoReviewCanApproveOverride === undefined
	) {
		return base(task);
	}

	// AM-1: resolve the auto-merge half of the write against the fresh card.
	let autoMerge: boolean | undefined;
	let armRevision: number | null = null;
	if (input.autoMergeWhenApproved === true) {
		const selectedKey = resolveCardAutomationPrKey(task).key;
		const parsed = selectedKey ? parseCanonicalPrKey(selectedKey) : null;
		const policy = options.autoMergePolicy;
		if (policy && parsed && policy.repository !== parsed.repository) {
			return { ...base(task), reason: "no_policy" };
		}
		const revision = parsed && selectedKey && isTrackingSupportedPr(selectedKey) && policy ? policy.revision : null;
		// Save the preference even before a PR or CI policy exists. Execution
		// still requires a server-bound revision; reconciliation arms it later.
		if (
			task.autoMergeWhenApproved !== true ||
			(revision !== null && task.armedAutoMergePolicyRevision !== revision)
		) {
			autoMerge = true;
			armRevision = revision;
		}
	} else if (input.autoMergeWhenApproved === false) {
		if (task.autoMergeWhenApproved !== false || task.armedAutoMergePolicyRevision !== undefined) {
			autoMerge = false;
		}
	}

	// AM-1: re-enabling while already armed at the current policy revision —
	// or disabling an already-unarmed card — with no other settings changes
	// is a no-op: the stored values and the settings revision are untouched.
	if (
		autoMerge === undefined &&
		input.autoAddressComments === undefined &&
		input.autoFinishOnMerge === undefined &&
		input.autoPrReviewEnabled === undefined &&
		input.autoReviewHarnessOverride === undefined &&
		input.autoReviewMaxIterationsOverride === undefined &&
		input.autoReviewCanApproveOverride === undefined
	) {
		return base(task);
	}

	const nextTask: RuntimeBoardCard = {
		...task,
		autoAddressComments:
			input.autoAddressComments === undefined ? task.autoAddressComments === true : input.autoAddressComments,
		autoFinishOnMerge:
			input.autoFinishOnMerge === undefined ? task.autoFinishOnMerge === true : input.autoFinishOnMerge,
		// AM-1: the auto-merge fields are written only when resolved above;
		// a no-op enable (already armed at the current revision) keeps the
		// stored values untouched.
		...(autoMerge === undefined ? {} : { autoMergeWhenApproved: autoMerge }),
		...(autoMerge === true && armRevision !== null ? { armedAutoMergePolicyRevision: armRevision } : {}),
		// AUTOREV-01: auto-review settings. undefined = keep current;
		// null = reset to inherit global; explicit value = set override.
		...(input.autoPrReviewEnabled === undefined ? {} : { autoPrReviewEnabled: input.autoPrReviewEnabled }),
		...(input.autoReviewHarnessOverride === undefined
			? {}
			: input.autoReviewHarnessOverride === null
				? { autoReviewHarnessOverride: undefined }
				: { autoReviewHarnessOverride: input.autoReviewHarnessOverride }),
		...(input.autoReviewMaxIterationsOverride === undefined
			? {}
			: input.autoReviewMaxIterationsOverride === null
				? { autoReviewMaxIterationsOverride: undefined }
				: { autoReviewMaxIterationsOverride: input.autoReviewMaxIterationsOverride }),
		...(input.autoReviewCanApproveOverride === undefined
			? {}
			: input.autoReviewCanApproveOverride === null
				? { autoReviewCanApproveOverride: undefined }
				: { autoReviewCanApproveOverride: input.autoReviewCanApproveOverride }),
		settingsRevision: currentRevision + 1,
		updatedAt: now,
	};
	if (autoMerge === false) {
		delete nextTask.armedAutoMergePolicyRevision;
	}
	return {
		board: replaceTaskCard(board, normalizedTaskId, nextTask),
		task: nextTask,
		updated: true,
		conflict: false,
		settingsRevision: nextTask.settingsRevision ?? currentRevision + 1,
		autoAddressComments: nextTask.autoAddressComments === true,
		autoFinishOnMerge: nextTask.autoFinishOnMerge === true,
		autoMergeWhenApproved: nextTask.autoMergeWhenApproved !== false,
		autoPrReviewEnabled: nextTask.autoPrReviewEnabled !== false,
		autoReviewHarnessOverride: nextTask.autoReviewHarnessOverride ?? null,
		autoReviewMaxIterationsOverride: nextTask.autoReviewMaxIterationsOverride ?? null,
		autoReviewCanApproveOverride: nextTask.autoReviewCanApproveOverride ?? null,
		armedAutoMergePolicyRevision: nextTask.armedAutoMergePolicyRevision ?? null,
		selectedAutomationPrKey: nextTask.selectedAutomationPrKey ?? null,
	};
}

export interface RuntimeSetTaskSelectedAutomationPrResult {
	board: RuntimeBoardData;
	task: RuntimeBoardCard | null;
	changed: boolean;
	conflict: boolean;
	settingsRevision: number;
	selectedAutomationPrKey: string | null;
}

/**
 * Sets (or clears, with null) the one selected Automation PR. The selection
 * is part of the settings block, so it shares its revision.
 */
export function setTaskSelectedAutomationPr(
	board: RuntimeBoardData,
	taskId: string,
	prKey: string | null,
	expectedSettingsRevision?: number,
	now: number = Date.now(),
): RuntimeSetTaskSelectedAutomationPrResult {
	const normalizedTaskId = taskId.trim();
	const found = normalizedTaskId ? findTaskLocation(board, normalizedTaskId) : null;
	if (!found) {
		return { board, task: null, changed: false, conflict: false, settingsRevision: 0, selectedAutomationPrKey: null };
	}
	const task = found.task;
	const currentRevision = task.settingsRevision ?? 0;
	if (typeof expectedSettingsRevision === "number" && expectedSettingsRevision !== currentRevision) {
		return {
			board,
			task,
			changed: false,
			conflict: true,
			settingsRevision: currentRevision,
			selectedAutomationPrKey: task.selectedAutomationPrKey ?? null,
		};
	}
	const currentKey = task.selectedAutomationPrKey ?? null;
	if (currentKey === prKey) {
		return {
			board,
			task,
			changed: false,
			conflict: false,
			settingsRevision: currentRevision,
			selectedAutomationPrKey: currentKey,
		};
	}
	const nextTask: RuntimeBoardCard = { ...task };
	if (prKey === null) {
		delete nextTask.selectedAutomationPrKey;
	} else {
		nextTask.selectedAutomationPrKey = prKey;
	}
	// AM-1: changing (or clearing) the selected Automation PR disarms the
	// auto-merge opt-in: the armed revision was bound to the previous PR's
	// repository, so it must not survive a selection change. Other PR
	// settings edits never disarm.
	if (nextTask.autoMergeWhenApproved === true || nextTask.armedAutoMergePolicyRevision !== undefined) {
		nextTask.autoMergeWhenApproved = false;
		delete nextTask.armedAutoMergePolicyRevision;
	}
	nextTask.settingsRevision = currentRevision + 1;
	nextTask.updatedAt = now;
	return {
		board: replaceTaskCard(board, normalizedTaskId, nextTask),
		task: nextTask,
		changed: true,
		conflict: false,
		settingsRevision: nextTask.settingsRevision ?? currentRevision + 1,
		selectedAutomationPrKey: nextTask.selectedAutomationPrKey ?? null,
	};
}

/** COMMENT-0 compatibility endpoint uses the shared PR settings revision. */
export function setTaskAutoAddressComments(
	board: RuntimeBoardData,
	taskId: string,
	enabled: boolean,
	now: number = Date.now(),
): { board: RuntimeBoardData; task: RuntimeBoardCard | null; changed: boolean } {
	const task = findTaskLocation(board, taskId.trim())?.task;
	if (!task || (task.autoAddressComments === true) === enabled) {
		return { board, task: task ?? null, changed: false };
	}
	const result = updateTaskPrSettings(board, taskId, { autoAddressComments: enabled }, now);
	return { board: result.board, task: result.task, changed: result.updated };
}
