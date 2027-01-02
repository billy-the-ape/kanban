import { createWriteStream } from "node:fs";
import { rename, rm } from "node:fs/promises";
import { resolve } from "node:path";
import { Readable } from "node:stream";
import { createTRPCProxyClient, httpBatchLink } from "@trpc/client";
import type { Command } from "commander";

import type {
	RuntimeAgentId,
	RuntimeBoardCard,
	RuntimeBoardColumnId,
	RuntimeBoardDependency,
	RuntimeClineReasoningEffort,
	RuntimeTaskClineSettings,
	RuntimeTaskDispatchRunResponse,
	RuntimeWorkspaceStateResponse,
} from "../core/api-contract";
import { runtimeAgentIdSchema, runtimeClineReasoningEffortSchema } from "../core/api-contract";
import { buildKanbanRuntimeUrl, getKanbanRuntimeOrigin, getRuntimeFetch } from "../core/runtime-endpoint";
import {
	completeTaskAndGetReadyLinkedTaskIds,
	deleteTasksFromBoard,
	getTaskColumnId,
	moveTaskToColumn,
	type RuntimeAddTaskDependencyResult,
	trashTaskAndGetReadyLinkedTaskIds,
} from "../core/task-board-mutations";
import type { PrInstalledConsumers } from "../pr-tracking/pr-consumer-registry";
import { evaluatePrLifecycleGate, isCommentServableAgent } from "../pr-tracking/pr-lifecycle-gate";
import { resolveProjectInputPath } from "../projects/project-path";
import { loadWorkspaceContext, mutateWorkspaceState } from "../state/workspace-state";
import type { RuntimeAppRouter } from "../trpc/app-router";

const LIST_TASK_COLUMNS = ["backlog", "in_progress", "review", "done", "trash"] as const;
type ListTaskColumn = (typeof LIST_TASK_COLUMNS)[number];
type TaskCommandTarget = { taskId?: string; column?: ListTaskColumn };

type ResolvedTaskCommandTarget =
	| {
			kind: "task";
			taskId: string;
	  }
	| {
			kind: "column";
			column: ListTaskColumn;
	  };

interface RuntimeWorkspaceMutationResult<T> {
	board: RuntimeWorkspaceStateResponse["board"];
	value: T;
}

type JsonRecord = Record<string, unknown>;

function toErrorMessage(error: unknown): string {
	if (error instanceof Error && error.message.trim().length > 0) {
		return error.message;
	}
	return String(error);
}

function printJson(payload: unknown): void {
	process.stdout.write(`${JSON.stringify(payload, null, 2)}\n`);
}

function parseListColumn(value: string | undefined): ListTaskColumn | undefined {
	if (value === undefined) {
		return undefined;
	}
	if (value === "backlog" || value === "in_progress" || value === "review" || value === "done" || value === "trash") {
		return value;
	}
	throw new Error(`Invalid column "${value}". Expected one of: ${LIST_TASK_COLUMNS.join(", ")}.`);
}

function parseAutoReviewMode(value: string | undefined): "commit" | "pr" | undefined {
	if (value === undefined) {
		return undefined;
	}
	if (value === "commit" || value === "pr") {
		return value;
	}
	throw new Error(`Invalid auto review mode "${value}". Expected: commit, pr.`);
}

const VALID_AGENT_IDS = runtimeAgentIdSchema.options;

function parseAgentId(value: string | undefined): RuntimeAgentId | null | undefined {
	if (value === undefined) {
		return undefined;
	}
	if (value === "default") {
		return null;
	}
	const result = runtimeAgentIdSchema.safeParse(value);
	if (result.success) {
		return result.data;
	}
	throw new Error(`Invalid agent ID "${value}". Expected one of: ${VALID_AGENT_IDS.join(", ")}, default.`);
}

function parseOptionalStringOrDefault(value: string | undefined): string | null | undefined {
	if (value === undefined) {
		return undefined;
	}
	if (value === "default") {
		return null;
	}
	return value;
}

type ParsedTaskClineReasoningEffort = RuntimeClineReasoningEffort | "default" | null | undefined;

function parseTaskClineReasoningEffort(value: string | undefined): ParsedTaskClineReasoningEffort {
	if (value === undefined) {
		return undefined;
	}
	if (value === "inherit") {
		return null;
	}
	if (value === "default") {
		return "default";
	}
	const result = runtimeClineReasoningEffortSchema.safeParse(value);
	if (result.success) {
		return result.data;
	}
	throw new Error("Invalid Cline reasoning effort. Expected one of: default, low, medium, high, xhigh, inherit.");
}

function cloneTaskClineSettings(settings?: RuntimeTaskClineSettings): RuntimeTaskClineSettings | undefined {
	if (settings === undefined) {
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

function formatTaskClineSettings(settings?: RuntimeTaskClineSettings): JsonRecord {
	if (settings === undefined) {
		return {};
	}
	return {
		clineSettings: cloneTaskClineSettings(settings) ?? {},
	};
}

function buildTaskClineSettingsForCreate(input: {
	providerId?: string;
	modelId?: string;
	reasoningEffort?: ParsedTaskClineReasoningEffort;
}): RuntimeTaskClineSettings | undefined {
	const providerId = input.providerId?.trim();
	const modelId = input.modelId?.trim();
	const reasoningEffort = input.reasoningEffort === null ? undefined : input.reasoningEffort;
	if (!providerId && !modelId && reasoningEffort === undefined) {
		return undefined;
	}
	return {
		...(providerId ? { providerId } : {}),
		...(modelId ? { modelId } : {}),
		...(reasoningEffort && reasoningEffort !== "default" ? { reasoningEffort } : {}),
	};
}

function buildTaskClineSettingsForUpdate(
	currentSettings: RuntimeTaskClineSettings | undefined,
	input: {
		providerId?: string | null;
		modelId?: string | null;
		reasoningEffort?: ParsedTaskClineReasoningEffort;
	},
): RuntimeTaskClineSettings | null | undefined {
	if (input.providerId === undefined && input.modelId === undefined && input.reasoningEffort === undefined) {
		return undefined;
	}
	const nextSettings = cloneTaskClineSettings(currentSettings) ?? {};
	let preserveEmptyOverride = currentSettings !== undefined && Object.keys(currentSettings).length === 0;

	if (input.providerId !== undefined) {
		const providerId = input.providerId?.trim();
		if (providerId) {
			nextSettings.providerId = providerId;
		} else {
			delete nextSettings.providerId;
		}
	}

	if (input.modelId !== undefined) {
		const modelId = input.modelId?.trim();
		if (modelId) {
			nextSettings.modelId = modelId;
		} else {
			delete nextSettings.modelId;
		}
	}

	if (input.reasoningEffort !== undefined) {
		if (input.reasoningEffort === "default") {
			delete nextSettings.reasoningEffort;
			preserveEmptyOverride = true;
		} else if (input.reasoningEffort === null) {
			delete nextSettings.reasoningEffort;
			preserveEmptyOverride = false;
		} else {
			nextSettings.reasoningEffort = input.reasoningEffort;
		}
	}

	if (
		nextSettings.providerId === undefined &&
		nextSettings.modelId === undefined &&
		nextSettings.reasoningEffort === undefined &&
		!preserveEmptyOverride
	) {
		return null;
	}

	return nextSettings;
}

function resolveTaskCommandTarget(input: TaskCommandTarget, commandName: string): ResolvedTaskCommandTarget {
	const taskId = input.taskId?.trim();
	const column = input.column;
	if (taskId && column) {
		throw new Error(`${commandName} accepts exactly one of --task-id or --column.`);
	}
	if (taskId) {
		return {
			kind: "task",
			taskId,
		};
	}
	if (column) {
		return {
			kind: "column",
			column,
		};
	}
	throw new Error(`${commandName} requires either --task-id or --column.`);
}

function createRuntimeTrpcClient(workspaceId: string | null) {
	return createTRPCProxyClient<RuntimeAppRouter>({
		links: [
			httpBatchLink({
				url: buildKanbanRuntimeUrl("/api/trpc"),
				headers: () => (workspaceId ? { "x-kanban-workspace-id": workspaceId } : {}),
				fetch: async (url, options) => {
					const runtimeFetch = await getRuntimeFetch();
					return runtimeFetch(url, options);
				},
			}),
		],
	});
}

async function resolveRuntimeWorkspace(
	projectPath: string | undefined,
	cwd: string,
	options: { autoCreateIfMissing?: boolean } = {},
) {
	const normalizedProjectPath = (projectPath ?? "").trim();
	const resolvedPath = normalizedProjectPath ? resolveProjectInputPath(normalizedProjectPath, cwd) : cwd;
	return await loadWorkspaceContext(resolvedPath, {
		autoCreateIfMissing: options.autoCreateIfMissing ?? true,
	});
}

/**
 * Read-only workspace resolution: never registers the project.
 * Throws if the project is not already indexed.
 */
async function resolveRuntimeWorkspaceReadOnly(
	projectPath: string | undefined,
	cwd: string,
): Promise<{ repoPath: string; workspaceId: string }> {
	const normalizedProjectPath = (projectPath ?? "").trim();
	const resolvedPath = normalizedProjectPath ? resolveProjectInputPath(normalizedProjectPath, cwd) : cwd;
	return await loadWorkspaceContext(resolvedPath, {
		autoCreateIfMissing: false,
	});
}

async function resolveWorkspaceRepoPath(
	projectPath: string | undefined,
	cwd: string,
	options: { autoCreateIfMissing?: boolean } = {},
): Promise<string> {
	const workspace = await resolveRuntimeWorkspace(projectPath, cwd, options);
	return workspace.repoPath;
}

async function ensureRuntimeWorkspace(workspaceRepoPath: string): Promise<string> {
	const runtimeClient = createRuntimeTrpcClient(null);
	const added = await runtimeClient.projects.add.mutate({
		path: workspaceRepoPath,
	});
	if (!added.ok || !added.project) {
		throw new Error(added.error ?? `Could not register project ${workspaceRepoPath} in Kanban runtime.`);
	}
	return added.project.id;
}

async function notifyRuntimeWorkspaceStateUpdated(
	runtimeClient: ReturnType<typeof createRuntimeTrpcClient>,
): Promise<void> {
	await runtimeClient.workspace.notifyStateUpdated.mutate().catch(() => null);
}

async function updateRuntimeWorkspaceState<T>(
	runtimeClient: ReturnType<typeof createRuntimeTrpcClient>,
	workspaceRepoPath: string,
	mutate: (state: RuntimeWorkspaceStateResponse) => RuntimeWorkspaceMutationResult<T>,
): Promise<T> {
	const mutationResponse = await mutateWorkspaceState(workspaceRepoPath, (state) => {
		const mutation = mutate(state);
		return {
			board: mutation.board,
			value: mutation.value,
		};
	});

	if (mutationResponse.saved) {
		await notifyRuntimeWorkspaceStateUpdated(runtimeClient);
	}

	return mutationResponse.value;
}

function findTaskRecord(
	state: RuntimeWorkspaceStateResponse,
	taskId: string,
): { task: RuntimeBoardCard; columnId: RuntimeBoardColumnId } | null {
	for (const column of state.board.columns) {
		const task = column.cards.find((candidate) => candidate.id === taskId);
		if (task) {
			return {
				task,
				columnId: column.id,
			};
		}
	}
	return null;
}

function formatTaskRecord(
	state: RuntimeWorkspaceStateResponse,
	task: RuntimeBoardCard,
	columnId: RuntimeBoardColumnId,
): JsonRecord {
	const session = state.sessions[task.id] ?? null;
	return {
		id: task.id,
		prompt: task.prompt,
		column: columnId,
		baseRef: task.baseRef,
		startInPlanMode: task.startInPlanMode,
		autoReviewEnabled: task.autoReviewEnabled === true,
		autoReviewMode: task.autoReviewMode ?? "commit",
		...(task.agentId ? { agentId: task.agentId } : {}),
		...formatTaskClineSettings(task.clineSettings),
		createdAt: task.createdAt,
		updatedAt: task.updatedAt,
		session: session
			? {
					state: session.state,
					agentId: session.agentId,
					pid: session.pid,
					startedAt: session.startedAt,
					updatedAt: session.updatedAt,
					lastOutputAt: session.lastOutputAt,
					reviewReason: session.reviewReason,
					exitCode: session.exitCode,
				}
			: null,
	};
}

function formatDependencyRecord(
	state: RuntimeWorkspaceStateResponse,
	dependency: RuntimeBoardDependency,
): Record<string, unknown> {
	return {
		id: dependency.id,
		backlogTaskId: dependency.fromTaskId,
		backlogTaskColumn: getTaskColumnId(state.board, dependency.fromTaskId),
		linkedTaskId: dependency.toTaskId,
		linkedTaskColumn: getTaskColumnId(state.board, dependency.toTaskId),
		createdAt: dependency.createdAt,
	};
}

function getLinkFailureMessage(reason: RuntimeAddTaskDependencyResult["reason"]): string {
	if (reason === "same_task") {
		return "A task cannot be linked to itself.";
	}
	if (reason === "duplicate") {
		return "These tasks are already linked.";
	}
	if (reason === "trash_task") {
		return "Links cannot include done tasks.";
	}
	if (reason === "non_backlog") {
		return "Links require at least one backlog task.";
	}
	return "One or both tasks could not be found.";
}

function findTasksInColumn(
	state: RuntimeWorkspaceStateResponse,
	columnId: ListTaskColumn,
): Array<{ task: RuntimeBoardCard; columnId: RuntimeBoardColumnId }> {
	const column = state.board.columns.find((candidate) => candidate.id === columnId);
	if (!column) {
		return [];
	}
	return column.cards.map((task) => ({
		task,
		columnId: column.id,
	}));
}

async function listTasks(input: { cwd: string; projectPath?: string; column?: ListTaskColumn }): Promise<JsonRecord> {
	const workspace = await resolveRuntimeWorkspace(input.projectPath, input.cwd, {
		autoCreateIfMissing: false,
	});
	const runtimeClient = createRuntimeTrpcClient(workspace.workspaceId);
	const state = await runtimeClient.workspace.getState.query();

	const tasks = state.board.columns.flatMap((boardColumn) => {
		if (!input.column && (boardColumn.id === "done" || boardColumn.id === "trash")) {
			return [];
		}
		if (input.column && boardColumn.id !== input.column) {
			return [];
		}
		return boardColumn.cards.map((task) => formatTaskRecord(state, task, boardColumn.id));
	});

	return {
		ok: true,
		workspacePath: workspace.repoPath,
		column: input.column ?? null,
		tasks,
		dependencies: state.board.dependencies.map((dependency) => formatDependencyRecord(state, dependency)),
		count: tasks.length,
	};
}

async function stopTaskRuntimeSession(
	runtimeClient: ReturnType<typeof createRuntimeTrpcClient>,
	taskId: string,
): Promise<void> {
	await runtimeClient.runtime.stopTaskSession
		.mutate({
			taskId,
		})
		.catch(() => null);
}

async function deleteTaskWorkspace(
	runtimeClient: ReturnType<typeof createRuntimeTrpcClient>,
	taskId: string,
): Promise<{ removed: boolean; preserved: boolean; blockedReason: string | null; error?: string }> {
	try {
		const deleted = await runtimeClient.workspace.deleteWorktree.mutate({
			taskId,
		});
		return {
			removed: deleted.removed,
			preserved: deleted.preserved,
			blockedReason: deleted.blockedReason,
			error: deleted.ok ? undefined : deleted.error,
		};
	} catch (error) {
		return {
			removed: false,
			preserved: false,
			blockedReason: null,
			error: toErrorMessage(error),
		};
	}
}

async function createTask(input: {
	cwd: string;
	title?: string;
	prompt: string;
	projectPath?: string;
	baseRef?: string;
	startInPlanMode?: boolean;
	autoReviewEnabled?: boolean;
	autoReviewMode?: "commit" | "pr";
	agentId?: RuntimeAgentId;
	clineSettings?: RuntimeTaskClineSettings;
}): Promise<JsonRecord> {
	const workspaceRepoPath = await resolveWorkspaceRepoPath(input.projectPath, input.cwd);
	const workspaceId = await ensureRuntimeWorkspace(workspaceRepoPath);
	const runtimeClient = createRuntimeTrpcClient(workspaceId);
	// BE-03: creation is a server-owned operation; the CLI no longer mutates
	// local workspace state directly.
	const created = await runtimeClient.tasks.create.mutate({
		title: input.title,
		prompt: input.prompt,
		baseRef: input.baseRef,
		startInPlanMode: input.startInPlanMode,
		autoReviewEnabled: input.autoReviewEnabled,
		autoReviewMode: input.autoReviewMode,
		agentId: input.agentId,
		clineSettings: input.clineSettings,
	});
	if (!created.ok || !created.task) {
		throw new Error(created.error ?? "Could not create task.");
	}
	const task = created.task;

	return {
		ok: true,
		task: {
			id: task.id,
			column: "backlog",
			workspacePath: workspaceRepoPath,
			title: task.title,
			prompt: task.prompt,
			baseRef: task.baseRef,
			startInPlanMode: task.startInPlanMode,
			autoReviewEnabled: task.autoReviewEnabled === true,
			autoReviewMode: task.autoReviewMode ?? "commit",
			...(task.agentId ? { agentId: task.agentId } : {}),
			...formatTaskClineSettings(task.clineSettings),
		},
	};
}

async function updateTaskCommand(input: {
	cwd: string;
	taskId: string;
	title?: string;
	projectPath?: string;
	prompt?: string;
	baseRef?: string;
	startInPlanMode?: boolean;
	autoReviewEnabled?: boolean;
	autoReviewMode?: "commit" | "pr";
	agentId?: RuntimeAgentId | null;
	clineProviderId?: string | null;
	clineModelId?: string | null;
	clineReasoningEffort?: ParsedTaskClineReasoningEffort;
}): Promise<JsonRecord> {
	if (
		input.title === undefined &&
		input.prompt === undefined &&
		input.baseRef === undefined &&
		input.startInPlanMode === undefined &&
		input.autoReviewEnabled === undefined &&
		input.autoReviewMode === undefined &&
		input.agentId === undefined &&
		input.clineProviderId === undefined &&
		input.clineModelId === undefined &&
		input.clineReasoningEffort === undefined
	) {
		throw new Error("task update requires at least one field to change.");
	}

	const workspaceRepoPath = await resolveWorkspaceRepoPath(input.projectPath, input.cwd);
	const workspaceId = await ensureRuntimeWorkspace(workspaceRepoPath);
	const runtimeClient = createRuntimeTrpcClient(workspaceId);
	const runtimeState = await runtimeClient.workspace.getState.query();
	const taskRecord = findTaskRecord(runtimeState, input.taskId);
	if (!taskRecord) {
		throw new Error(`Task "${input.taskId}" was not found in workspace ${workspaceRepoPath}.`);
	}
	const nextTaskClineSettings = buildTaskClineSettingsForUpdate(taskRecord.task.clineSettings, {
		providerId: input.clineProviderId,
		modelId: input.clineModelId,
		reasoningEffort: input.clineReasoningEffort,
	});

	// BE-03: the edit is applied by the server-owned update operation.
	const updated = await runtimeClient.tasks.update.mutate({
		taskId: input.taskId,
		title: input.title ?? taskRecord.task.title,
		prompt: input.prompt ?? taskRecord.task.prompt,
		baseRef: input.baseRef ?? taskRecord.task.baseRef,
		startInPlanMode: input.startInPlanMode ?? taskRecord.task.startInPlanMode,
		autoReviewEnabled: input.autoReviewEnabled ?? taskRecord.task.autoReviewEnabled === true,
		autoReviewMode: input.autoReviewMode ?? taskRecord.task.autoReviewMode ?? "commit",
		agentId: input.agentId,
		clineSettings: nextTaskClineSettings,
	});
	if (!updated.ok || !updated.updated || !updated.task) {
		throw new Error(updated.error ?? `Task "${input.taskId}" could not be updated.`);
	}

	return {
		ok: true,
		task: formatTaskRecord(runtimeState, updated.task, taskRecord.columnId),
		workspacePath: workspaceRepoPath,
	};
}

async function linkTasks(input: {
	cwd: string;
	taskId: string;
	linkedTaskId: string;
	projectPath?: string;
}): Promise<JsonRecord> {
	const workspaceRepoPath = await resolveWorkspaceRepoPath(input.projectPath, input.cwd);
	const workspaceId = await ensureRuntimeWorkspace(workspaceRepoPath);
	const runtimeClient = createRuntimeTrpcClient(workspaceId);
	// BE-03: linking is a server-owned operation.
	const linked = await runtimeClient.tasks.linkDependency.mutate({
		taskId: input.taskId,
		linkedTaskId: input.linkedTaskId,
	});
	if (!linked.ok || !linked.added || !linked.dependency) {
		throw new Error(linked.error ?? getLinkFailureMessage(linked.reason ?? undefined));
	}
	const runtimeState = await runtimeClient.workspace.getState.query();
	return {
		ok: true,
		workspacePath: workspaceRepoPath,
		dependency: formatDependencyRecord(runtimeState, linked.dependency),
	};
}

async function unlinkTasks(input: { cwd: string; dependencyId: string; projectPath?: string }): Promise<JsonRecord> {
	const workspaceRepoPath = await resolveWorkspaceRepoPath(input.projectPath, input.cwd);
	const workspaceId = await ensureRuntimeWorkspace(workspaceRepoPath);
	const runtimeClient = createRuntimeTrpcClient(workspaceId);
	const runtimeState = await runtimeClient.workspace.getState.query();
	const dependency = runtimeState.board.dependencies.find((candidate) => candidate.id === input.dependencyId) ?? null;
	if (!dependency) {
		throw new Error(`Dependency "${input.dependencyId}" was not found in workspace ${workspaceRepoPath}.`);
	}
	// BE-03: unlinking is a server-owned operation.
	const unlinked = await runtimeClient.tasks.unlinkDependency.mutate({ dependencyId: input.dependencyId });
	if (!unlinked.ok || !unlinked.removed) {
		throw new Error(unlinked.error ?? `Dependency "${input.dependencyId}" could not be removed.`);
	}
	return {
		ok: true,
		workspacePath: workspaceRepoPath,
		removedDependency: formatDependencyRecord(runtimeState, dependency),
	};
}

async function startTask(input: { cwd: string; taskId: string; projectPath?: string }): Promise<JsonRecord> {
	const workspaceRepoPath = await resolveWorkspaceRepoPath(input.projectPath, input.cwd);
	const workspaceId = await ensureRuntimeWorkspace(workspaceRepoPath);
	const runtimeClient = createRuntimeTrpcClient(workspaceId);
	const runtimeState = await runtimeClient.workspace.getState.query();
	const fromColumnId = getTaskColumnId(runtimeState.board, input.taskId);
	if (!fromColumnId) {
		throw new Error(`Task "${input.taskId}" was not found in workspace ${workspaceRepoPath}.`);
	}

	if (fromColumnId !== "backlog" && fromColumnId !== "in_progress") {
		throw new Error(
			`Task "${input.taskId}" is in "${fromColumnId}" and can only be started from backlog or in_progress.`,
		);
	}

	const currentRecord = findTaskRecord(runtimeState, input.taskId);
	const task = currentRecord?.task;
	if (!task) {
		throw new Error(`Task "${input.taskId}" could not be resolved.`);
	}

	const existingSession = runtimeState.sessions[task.id] ?? null;
	const shouldStartSession = existingSession?.state !== "running";

	if (shouldStartSession) {
		const ensured = await runtimeClient.workspace.ensureWorktree.mutate({
			taskId: task.id,
			baseRef: task.baseRef,
		});
		// UPD-0: a never-started task's worktree is created by startTaskSession
		// after the base refresh, so that refusal is expected here.
		if (!ensured.ok && ensured.category !== "initial_start_preparation_required") {
			throw new Error(ensured.error ?? "Could not ensure task worktree.");
		}

		const started = await runtimeClient.runtime.startTaskSession.mutate({
			taskId: task.id,
			prompt: task.prompt,
			taskTitle: task.title,
			startInPlanMode: task.startInPlanMode,
			baseRef: task.baseRef,
			agentId: task.agentId,
			clineSettings: task.clineSettings,
		});
		if (!started.ok || !started.summary) {
			throw new Error(started.error ?? "Could not start task session.");
		}
	}

	const moved = await updateRuntimeWorkspaceState(runtimeClient, workspaceRepoPath, (latestState) => {
		const movement = moveTaskToColumn(latestState.board, input.taskId, "in_progress");
		if (!movement.task) {
			throw new Error(`Task "${input.taskId}" could not be resolved.`);
		}
		if (!movement.moved) {
			return {
				board: latestState.board,
				value: movement,
			};
		}
		return {
			board: movement.board,
			value: movement,
		};
	});

	if (!moved.moved) {
		return {
			ok: true,
			message: `Task "${input.taskId}" is already in progress.`,
			task: {
				id: task.id,
				prompt: task.prompt,
				column: "in_progress",
				workspacePath: workspaceRepoPath,
			},
		};
	}

	return {
		ok: true,
		task: {
			id: task.id,
			prompt: task.prompt,
			column: "in_progress",
			workspacePath: workspaceRepoPath,
		},
	};
}

interface TrashTaskExecutionResult {
	task: JsonRecord;
	taskId: string;
	previousColumnId: RuntimeBoardColumnId;
	readyTaskIds: string[];
	autoStartedTasks: JsonRecord[];
	worktreeDeleted: boolean;
	worktreePreserved: boolean;
	worktreePreservationBlockedReason?: string;
	worktreeDeleteError?: string;
	alreadyInTrash: boolean;
}

interface TrashTaskMutationValue {
	task: JsonRecord;
	previousColumnId: RuntimeBoardColumnId;
	readyTaskIds: string[];
	alreadyInTrash: boolean;
}

function columnCanHaveLiveTaskSession(columnId: RuntimeBoardColumnId): boolean {
	return columnId === "in_progress" || columnId === "review" || columnId === "done";
}

interface CompleteTaskExecutionResult {
	task: JsonRecord;
	taskId: string;
	previousColumnId: RuntimeBoardColumnId;
	readyTaskIds: string[];
	autoStartedTasks: JsonRecord[];
	/** B-5.9: why ready linked tasks were not started (no delivery evidence yet). */
	dependentsBlockedReason: string | null;
	/** B-9: the backend queue pass run after completion (null when the queue is disabled). */
	taskDispatch: CliTaskDispatchResult | null;
	alreadyInDone: boolean;
}

interface CliTaskDispatchResult {
	dispatchedTaskId: string | null;
	skippedReason: RuntimeTaskDispatchRunResponse["skippedReason"];
	error: string | null;
}

interface CompleteTaskMutationValue {
	task: JsonRecord;
	previousColumnId: RuntimeBoardColumnId;
	readyTaskIds: string[];
	alreadyInDone: boolean;
}

async function completeTaskById(input: {
	cwd: string;
	taskId: string;
	projectPath?: string;
	workspaceRepoPath: string;
	runtimeClient: ReturnType<typeof createRuntimeTrpcClient>;
}): Promise<CompleteTaskExecutionResult> {
	// PRTRACK-1: shared lifecycle gate — legacy CLI completion must not
	// complete a task whose linked PR workflow is owned by an installed
	// enabled consumer. Both consumers are always installed, so the gate
	// keys off the task's own PR automation settings — except the comments
	// half, which only owns tasks the comment automation can serve (native
	// Cline or Pi). Resolve the effective agent the same way task start does:
	// an unset card agentId falls back to the workspace's selected agent.
	let selectedAgentId: RuntimeAgentId | null = null;
	try {
		selectedAgentId = (await input.runtimeClient.runtime.getConfig.query()).selectedAgentId;
	} catch {
		selectedAgentId = null;
	}
	const mutation = await mutateWorkspaceState<CompleteTaskMutationValue>(input.workspaceRepoPath, (latestState) => {
		const latestRecord = findTaskRecord(latestState, input.taskId);
		if (!latestRecord) {
			throw new Error(`Task "${input.taskId}" was not found in workspace ${input.workspaceRepoPath}.`);
		}
		if (latestRecord.columnId === "done") {
			return {
				board: latestState.board,
				value: {
					task: formatTaskRecord(latestState, latestRecord.task, latestRecord.columnId),
					previousColumnId: latestRecord.columnId,
					readyTaskIds: [] as string[],
					alreadyInDone: true,
				},
				save: false,
			};
		}

		const prGateInstalled: PrInstalledConsumers = {
			comments: isCommentServableAgent(latestRecord.task.agentId ?? selectedAgentId),
			mergeCompletion: true,
			autoMerge: true,
			autoReview: true,
		};
		const prLifecycleGate = evaluatePrLifecycleGate({ card: latestRecord.task, installed: prGateInstalled });
		if (prLifecycleGate.legacyCompletionGated) {
			throw new Error(
				`Task "${input.taskId}" has a linked PR workflow owned by an installed PR tracking consumer; legacy completion is gated. Disable the task's PR automation settings or let the consumer complete it.`,
			);
		}

		const completed = completeTaskAndGetReadyLinkedTaskIds(latestState.board, input.taskId);
		if (!completed.moved || !completed.task) {
			throw new Error(`Task "${input.taskId}" could not be completed.`);
		}

		const nextState: RuntimeWorkspaceStateResponse = {
			...latestState,
			board: completed.board,
		};
		return {
			board: completed.board,
			value: {
				task: formatTaskRecord(nextState, completed.task, "done"),
				previousColumnId: latestRecord.columnId,
				readyTaskIds: completed.readyTaskIds,
				alreadyInDone: false,
			},
		};
	});

	if (mutation.saved) {
		await notifyRuntimeWorkspaceStateUpdated(input.runtimeClient);
	}

	if (mutation.value.alreadyInDone) {
		return {
			task: mutation.value.task,
			taskId: input.taskId,
			previousColumnId: mutation.value.previousColumnId,
			readyTaskIds: [],
			autoStartedTasks: [],
			dependentsBlockedReason: null,
			taskDispatch: null,
			alreadyInDone: true,
		};
	}

	// B-5.5/B-5.8: completing a task never deletes its worktree. The session is
	// stopped best-effort; the preserved work stays recoverable.
	if (columnCanHaveLiveTaskSession(mutation.value.previousColumnId)) {
		await stopTaskRuntimeSession(input.runtimeClient, input.taskId);
	}

	// B-9: with the backend task queue enabled, the queue launches ready
	// dependents (fresh context, dispatch record, worker limit); the CLI must
	// not start them itself. A completion may also free a worker slot, so the
	// pass runs even when this task had no dependents.
	const taskDispatch = await runBackendTaskDispatch(input.runtimeClient);

	// B-5.9/B-8.8: dependents start only once delivery evidence exists (when
	// deterministic delivery is enabled; legacy mode keeps unlock-on-complete).
	const dependentsBlockedReason =
		taskDispatch === null && mutation.value.readyTaskIds.length > 0
			? await readDependentsBlockedReason(input.runtimeClient, input.taskId)
			: null;
	const autoStartedTasks: JsonRecord[] = [];
	const legacyStartTaskIds =
		taskDispatch === null && dependentsBlockedReason === null ? mutation.value.readyTaskIds : [];
	for (const readyTaskId of legacyStartTaskIds) {
		const started = await startTask({
			cwd: input.cwd,
			taskId: readyTaskId,
			projectPath: input.projectPath,
		});
		autoStartedTasks.push(started);
	}

	return {
		task: mutation.value.task,
		taskId: input.taskId,
		previousColumnId: mutation.value.previousColumnId,
		readyTaskIds: mutation.value.readyTaskIds,
		autoStartedTasks,
		dependentsBlockedReason,
		taskDispatch,
		alreadyInDone: false,
	};
}

/**
 * B-9: run one backend queue pass. Returns null when the queue is disabled, so
 * the caller keeps the legacy auto-start. A failed call is reported rather
 * than falling back to a direct start, which would bypass the queue.
 */
async function runBackendTaskDispatch(
	runtimeClient: ReturnType<typeof createRuntimeTrpcClient>,
): Promise<CliTaskDispatchResult | null> {
	try {
		const response = await runtimeClient.runtime.dispatchReadyTasks.mutate();
		if (response.skippedReason === "disabled") {
			return null;
		}
		return { dispatchedTaskId: response.dispatchedTaskId, skippedReason: response.skippedReason, error: null };
	} catch (error) {
		return {
			dispatchedTaskId: null,
			skippedReason: null,
			error: `Could not run the task queue: ${toErrorMessage(error)}`,
		};
	}
}

/**
 * B-5.7: after completing tasks, let the runtime dispose delivered worktrees
 * and apply retention. Best-effort — the runtime also runs it at startup.
 */
async function requestWorkspaceMaintenance(runtimeClient: ReturnType<typeof createRuntimeTrpcClient>): Promise<void> {
	await runtimeClient.workspace.runTaskWorkspaceMaintenance.mutate().catch(() => undefined);
}

async function readDependentsBlockedReason(
	runtimeClient: ReturnType<typeof createRuntimeTrpcClient>,
	taskId: string,
): Promise<string | null> {
	try {
		const info = await runtimeClient.runtime.getTaskDeliveryInfo.query({ taskId });
		return info.dependentsUnlock.allowed ? null : (info.dependentsUnlock.reason ?? "No delivery evidence yet.");
	} catch (error) {
		return `Could not read the delivery receipt: ${toErrorMessage(error)}`;
	}
}

async function completeTask(input: {
	cwd: string;
	taskId?: string;
	column?: ListTaskColumn;
	projectPath?: string;
}): Promise<JsonRecord> {
	const target = resolveTaskCommandTarget(input, "task complete");
	const workspaceRepoPath = await resolveWorkspaceRepoPath(input.projectPath, input.cwd);
	const workspaceId = await ensureRuntimeWorkspace(workspaceRepoPath);
	const runtimeClient = createRuntimeTrpcClient(workspaceId);

	if (target.kind === "task") {
		const completed = await completeTaskById({
			cwd: input.cwd,
			taskId: target.taskId,
			projectPath: input.projectPath,
			workspaceRepoPath,
			runtimeClient,
		});
		if (completed.alreadyInDone) {
			return {
				ok: true,
				message: `Task "${target.taskId}" is already in done.`,
				task: completed.task,
				workspacePath: workspaceRepoPath,
				readyTaskIds: [],
				autoStartedTasks: [],
			};
		}
		await requestWorkspaceMaintenance(runtimeClient);
		return {
			ok: true,
			task: completed.task,
			workspacePath: workspaceRepoPath,
			readyTaskIds: completed.readyTaskIds,
			autoStartedTasks: completed.autoStartedTasks,
			dependentsBlockedReason: completed.dependentsBlockedReason,
			taskDispatch: completed.taskDispatch,
		};
	}

	const initialState = await runtimeClient.workspace.getState.query();
	const targetTasks = findTasksInColumn(initialState, target.column);
	if (targetTasks.length === 0) {
		return {
			ok: true,
			column: target.column,
			workspacePath: workspaceRepoPath,
			completedTasks: [],
			alreadyDoneTasks: [],
			readyTaskIds: [],
			autoStartedTasks: [],
			count: 0,
		};
	}

	const results: CompleteTaskExecutionResult[] = [];
	for (const { task } of targetTasks) {
		results.push(
			await completeTaskById({
				cwd: input.cwd,
				taskId: task.id,
				projectPath: input.projectPath,
				workspaceRepoPath,
				runtimeClient,
			}),
		);
	}

	const completedTasks = results.filter((result) => !result.alreadyInDone);
	const alreadyDoneTasks = results.filter((result) => result.alreadyInDone);
	if (completedTasks.length > 0) {
		await requestWorkspaceMaintenance(runtimeClient);
	}

	return {
		ok: true,
		column: target.column,
		workspacePath: workspaceRepoPath,
		completedTasks: completedTasks.map((result) => result.task),
		alreadyDoneTasks: alreadyDoneTasks.map((result) => result.task),
		readyTaskIds: [...new Set(completedTasks.flatMap((result) => result.readyTaskIds))],
		autoStartedTasks: completedTasks.flatMap((result) => result.autoStartedTasks),
		dependentsBlocked: completedTasks
			.filter((result) => result.dependentsBlockedReason !== null)
			.map((result) => ({ taskId: result.taskId, reason: result.dependentsBlockedReason })),
		taskDispatch: completedTasks.flatMap((result) =>
			result.taskDispatch ? [{ taskId: result.taskId, ...result.taskDispatch }] : [],
		),
		count: completedTasks.length,
	};
}

async function trashTaskById(input: {
	cwd: string;
	taskId: string;
	projectPath?: string;
	workspaceRepoPath: string;
	runtimeClient: ReturnType<typeof createRuntimeTrpcClient>;
}): Promise<TrashTaskExecutionResult> {
	const mutation = await mutateWorkspaceState<TrashTaskMutationValue>(input.workspaceRepoPath, (latestState) => {
		const latestRecord = findTaskRecord(latestState, input.taskId);
		if (!latestRecord) {
			throw new Error(`Task "${input.taskId}" was not found in workspace ${input.workspaceRepoPath}.`);
		}
		if (latestRecord.columnId === "trash") {
			return {
				board: latestState.board,
				value: {
					task: formatTaskRecord(latestState, latestRecord.task, latestRecord.columnId),
					previousColumnId: latestRecord.columnId,
					readyTaskIds: [] as string[],
					alreadyInTrash: true,
				},
				save: false,
			};
		}

		const trashed = trashTaskAndGetReadyLinkedTaskIds(latestState.board, input.taskId);
		if (!trashed.moved || !trashed.task) {
			throw new Error(`Task "${input.taskId}" could not be moved to trash.`);
		}

		const nextState: RuntimeWorkspaceStateResponse = {
			...latestState,
			board: trashed.board,
		};
		return {
			board: trashed.board,
			value: {
				task: formatTaskRecord(nextState, trashed.task, "trash"),
				previousColumnId: latestRecord.columnId,
				readyTaskIds: trashed.readyTaskIds,
				alreadyInTrash: false,
			},
		};
	});

	if (mutation.saved) {
		await notifyRuntimeWorkspaceStateUpdated(input.runtimeClient);
	}

	if (mutation.value.alreadyInTrash) {
		return {
			task: mutation.value.task,
			taskId: input.taskId,
			previousColumnId: mutation.value.previousColumnId,
			readyTaskIds: [],
			autoStartedTasks: [],
			worktreeDeleted: false,
			worktreePreserved: false,
			alreadyInTrash: true,
		};
	}

	if (columnCanHaveLiveTaskSession(mutation.value.previousColumnId)) {
		await stopTaskRuntimeSession(input.runtimeClient, input.taskId);
	}

	const autoStartedTasks: JsonRecord[] = [];
	for (const readyTaskId of mutation.value.readyTaskIds) {
		const started = await startTask({
			cwd: input.cwd,
			taskId: readyTaskId,
			projectPath: input.projectPath,
		});
		autoStartedTasks.push(started);
	}

	const deletedWorkspace = await deleteTaskWorkspace(input.runtimeClient, input.taskId);

	return {
		task: mutation.value.task,
		taskId: input.taskId,
		previousColumnId: mutation.value.previousColumnId,
		readyTaskIds: mutation.value.readyTaskIds,
		autoStartedTasks,
		worktreeDeleted: deletedWorkspace.removed,
		worktreePreserved: deletedWorkspace.preserved,
		worktreePreservationBlockedReason: deletedWorkspace.blockedReason ?? undefined,
		worktreeDeleteError: deletedWorkspace.error,
		alreadyInTrash: false,
	};
}

async function trashTask(input: {
	cwd: string;
	taskId?: string;
	column?: ListTaskColumn;
	projectPath?: string;
}): Promise<JsonRecord> {
	const target = resolveTaskCommandTarget(input, "task trash");
	const workspaceRepoPath = await resolveWorkspaceRepoPath(input.projectPath, input.cwd);
	const workspaceId = await ensureRuntimeWorkspace(workspaceRepoPath);
	const runtimeClient = createRuntimeTrpcClient(workspaceId);

	if (target.kind === "task") {
		const trashed = await trashTaskById({
			cwd: input.cwd,
			taskId: target.taskId,
			projectPath: input.projectPath,
			workspaceRepoPath,
			runtimeClient,
		});
		if (trashed.alreadyInTrash) {
			return {
				ok: true,
				message: `Task "${target.taskId}" is already in trash.`,
				task: trashed.task,
				workspacePath: workspaceRepoPath,
				readyTaskIds: [],
				autoStartedTasks: [],
			};
		}
		return {
			ok: true,
			task: trashed.task,
			workspacePath: workspaceRepoPath,
			readyTaskIds: trashed.readyTaskIds,
			autoStartedTasks: trashed.autoStartedTasks,
			worktreeDeleted: trashed.worktreeDeleted,
			worktreePreserved: trashed.worktreePreserved,
			worktreePreservationBlockedReason: trashed.worktreePreservationBlockedReason,
			worktreeDeleteError: trashed.worktreeDeleteError,
		};
	}

	const initialState = await runtimeClient.workspace.getState.query();
	const targetTasks = findTasksInColumn(initialState, target.column);
	if (targetTasks.length === 0) {
		return {
			ok: true,
			column: target.column,
			workspacePath: workspaceRepoPath,
			trashedTasks: [],
			alreadyTrashedTasks: [],
			readyTaskIds: [],
			autoStartedTasks: [],
			worktreeCleanup: [],
			count: 0,
		};
	}

	const results: TrashTaskExecutionResult[] = [];
	for (const { task } of targetTasks) {
		results.push(
			await trashTaskById({
				cwd: input.cwd,
				taskId: task.id,
				projectPath: input.projectPath,
				workspaceRepoPath,
				runtimeClient,
			}),
		);
	}

	const trashedTasks = results.filter((result) => !result.alreadyInTrash);
	const alreadyTrashedTasks = results.filter((result) => result.alreadyInTrash);

	return {
		ok: true,
		column: target.column,
		workspacePath: workspaceRepoPath,
		trashedTasks: trashedTasks.map((result) => result.task),
		alreadyTrashedTasks: alreadyTrashedTasks.map((result) => result.task),
		readyTaskIds: [...new Set(trashedTasks.flatMap((result) => result.readyTaskIds))],
		autoStartedTasks: trashedTasks.flatMap((result) => result.autoStartedTasks),
		worktreeCleanup: trashedTasks.map((result) => ({
			taskId: result.taskId,
			removed: result.worktreeDeleted,
			preserved: result.worktreePreserved,
			blockedReason: result.worktreePreservationBlockedReason ?? null,
			error: result.worktreeDeleteError,
		})),
		count: trashedTasks.length,
	};
}

async function connectTaskWorkspace(input: { cwd: string; projectPath?: string }): Promise<{
	workspaceRepoPath: string;
	runtimeClient: ReturnType<typeof createRuntimeTrpcClient>;
}> {
	const workspaceRepoPath = await resolveWorkspaceRepoPath(input.projectPath, input.cwd);
	const workspaceId = await ensureRuntimeWorkspace(workspaceRepoPath);
	return { workspaceRepoPath, runtimeClient: createRuntimeTrpcClient(workspaceId) };
}

/**
 * Read-only workspace connection: never registers the project with the runtime.
 * Uses the existing workspace index entry; throws if not registered.
 */
async function connectTaskWorkspaceReadOnly(input: { cwd: string; projectPath?: string }): Promise<{
	workspaceRepoPath: string;
	runtimeClient: ReturnType<typeof createRuntimeTrpcClient>;
}> {
	const workspace = await resolveRuntimeWorkspaceReadOnly(input.projectPath, input.cwd);
	return {
		workspaceRepoPath: workspace.repoPath,
		runtimeClient: createRuntimeTrpcClient(workspace.workspaceId),
	};
}

async function locateTaskWorkspace(input: { cwd: string; taskId: string; projectPath?: string }): Promise<JsonRecord> {
	const { workspaceRepoPath, runtimeClient } = await connectTaskWorkspaceReadOnly(input);
	const info = await runtimeClient.workspace.getTaskPreservationInfo.query({ taskId: input.taskId });
	return {
		...info,
		ok: info.ok,
		workspacePath: workspaceRepoPath,
	};
}

async function recoverTaskCommand(input: { cwd: string; taskId: string; projectPath?: string }): Promise<JsonRecord> {
	const { workspaceRepoPath, runtimeClient } = await connectTaskWorkspace(input);
	const recovered = await runtimeClient.workspace.recoverTaskWorktree.mutate({ taskId: input.taskId });
	return {
		...recovered,
		ok: recovered.ok,
		workspacePath: workspaceRepoPath,
	};
}

/** B-6/B-7: run the bounded review (and verification gate, when configured) for a task. */
async function reviewTaskCommand(input: { cwd: string; taskId: string; projectPath?: string }): Promise<JsonRecord> {
	const { workspaceRepoPath, runtimeClient } = await connectTaskWorkspace(input);
	const state = await runtimeClient.workspace.getState.query();
	const record = findTaskRecord(state, input.taskId);
	if (!record) {
		throw new Error(`Task "${input.taskId}" was not found in workspace ${workspaceRepoPath}.`);
	}
	const reviewed = await runtimeClient.runtime.startTaskReview.mutate({
		taskId: input.taskId,
		description: record.task.prompt,
		taskTitle: record.task.title ?? undefined,
	});
	return { ...reviewed, workspacePath: workspaceRepoPath };
}

/** B-8: run deterministic delivery (commit, integrate, push, verify, receipt) for a task. */
async function deliverTaskCommand(input: {
	cwd: string;
	taskId: string;
	projectPath?: string;
	commitMessage?: string;
}): Promise<JsonRecord> {
	const { workspaceRepoPath, runtimeClient } = await connectTaskWorkspace(input);
	const delivered = await runtimeClient.runtime.startTaskDelivery.mutate({
		taskId: input.taskId,
		...(input.commitMessage ? { commitMessage: input.commitMessage } : {}),
	});
	return { ...delivered, workspacePath: workspaceRepoPath };
}

/**
 * B-5.7/B-5.9: retry blocked trash cleanups, dispose delivered Done worktrees,
 * and apply preservation retention; prints what was done and what is blocked.
 */
async function cleanupTaskWorkspacesCommand(input: { cwd: string; projectPath?: string }): Promise<JsonRecord> {
	const { workspaceRepoPath, runtimeClient } = await connectTaskWorkspace(input);
	const report = await runtimeClient.workspace.runTaskWorkspaceMaintenance.mutate();
	return { ok: true, ...report, workspacePath: workspaceRepoPath };
}

/** B-8.8: show a task's durable delivery receipt and whether its dependents may start. */
async function deliveryInfoTaskCommand(input: {
	cwd: string;
	taskId: string;
	projectPath?: string;
}): Promise<JsonRecord> {
	const { workspaceRepoPath, runtimeClient } = await connectTaskWorkspaceReadOnly(input);
	const info = await runtimeClient.runtime.getTaskDeliveryInfo.query({ taskId: input.taskId });
	return { ...info, workspacePath: workspaceRepoPath };
}

// B-10: operational controls & diagnostics.

async function taskStatusCommand(input: { cwd: string; taskId: string; projectPath?: string }): Promise<JsonRecord> {
	const { workspaceRepoPath, runtimeClient } = await connectTaskWorkspaceReadOnly(input);
	const diagnostics = await runtimeClient.runtime.getTaskDiagnostics.query({ taskId: input.taskId });
	return { ...diagnostics, workspacePath: workspaceRepoPath };
}

async function taskQueueCommand(input: { cwd: string; projectPath?: string }): Promise<JsonRecord> {
	const { workspaceRepoPath, runtimeClient } = await connectTaskWorkspaceReadOnly(input);
	const state = await runtimeClient.workspace.getState.query();
	const taskIds = state.board.columns.flatMap((column) => column.cards.map((card) => card.id));
	const phases = await runtimeClient.runtime.getTaskPhases.query({ taskIds });
	return { ...phases, workspacePath: workspaceRepoPath };
}

/**
 * DIAG-3: download the task's full-fidelity diagnostics bundle (schemaVersion
 * 3 JSON) from the runtime's GET download route into the caller-named file.
 * The bundle includes the complete unredacted conversation, so the download
 * streams to a temporary sibling file and is atomically renamed over the
 * destination only after a successful, complete download. A partial download
 * leaves the temp file for cleanup (which deletes only the temp file) and
 * never destroys or truncates a pre-existing destination file.
 */
async function taskExportDiagnosticsCommand(input: {
	cwd: string;
	taskId: string;
	output: string;
	projectPath?: string;
}): Promise<JsonRecord> {
	const workspace = await resolveRuntimeWorkspaceReadOnly(input.projectPath, input.cwd);
	const workspaceRepoPath = workspace.repoPath;
	const workspaceId = workspace.workspaceId;
	const outputFilePath = resolve(input.cwd, input.output);
	// The destination is only replaced after a fully successful download: the
	// stream lands in a temp sibling file that is renamed into place at the
	// end, so a pre-existing file is never truncated or deleted by a failure.
	const tempFilePath = `${outputFilePath}.${process.pid}.tmp`;
	const url = buildKanbanRuntimeUrl(
		`/api/task-diagnostics/download?workspaceId=${encodeURIComponent(workspaceId)}&taskId=${encodeURIComponent(
			input.taskId,
		)}`,
	);
	const runtimeFetch = await getRuntimeFetch();
	const response = await runtimeFetch(url);
	if (!response.ok) {
		const detail = await readRuntimeJsonErrorDetail(response);
		await response.body?.cancel().catch(() => undefined);
		process.exitCode = 1;
		return {
			ok: false,
			error: `Diagnostics download failed: ${detail}`,
			outputPath: outputFilePath,
			bytes: 0,
			completeness: null,
		};
	}
	const responseBody = response.body;
	if (!responseBody) {
		process.exitCode = 1;
		return {
			ok: false,
			error: "Diagnostics download failed: empty response body.",
			outputPath: outputFilePath,
			bytes: 0,
			completeness: null,
		};
	}
	const stream = Readable.fromWeb(responseBody);
	let bytes = 0;
	const writeStream = createWriteStream(tempFilePath);
	// A write error can arrive before end() is called; an "error" event with no
	// listener crashes the process, and without one this command would hang on
	// a stream that never closes.
	const writeStreamFailed = new Promise<never>((_, reject) => {
		writeStream.once("error", reject);
	});
	try {
		await Promise.race([
			(async () => {
				for await (const chunk of stream) {
					const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk as Uint8Array);
					bytes += buffer.length;
					if (!writeStream.write(buffer)) {
						await new Promise<void>((resolveWait) => writeStream.once("drain", resolveWait));
					}
				}
				// Close the target so the file is durable before we report success.
				// The end callback receives the flush error directly (the "error"
				// event only lands after the fd closes), so it is the source of
				// truth for a failed final flush.
				await new Promise<void>((resolveEnd, rejectEnd) => {
					writeStream.end((endError?: Error | null) => (endError ? rejectEnd(endError) : resolveEnd()));
				});
			})(),
			writeStreamFailed,
		]);
	} catch (error) {
		stream.destroy();
		writeStream.destroy();
		// Never leave a truncated bundle behind, and never touch the
		// pre-existing destination — only the temp file is cleaned up.
		await rm(tempFilePath, { force: true }).catch(() => undefined);
		process.exitCode = 1;
		return {
			ok: false,
			error: `Diagnostics download failed: ${error instanceof Error ? error.message : String(error)}`,
			outputPath: outputFilePath,
			bytes,
			completeness: null,
		};
	}
	// The full stream landed intact; atomically replace the destination.
	try {
		await rename(tempFilePath, outputFilePath);
	} catch (error) {
		await rm(tempFilePath, { force: true }).catch(() => undefined);
		process.exitCode = 1;
		return {
			ok: false,
			error: `Diagnostics download failed: could not move the downloaded bundle into place: ${
				error instanceof Error ? error.message : String(error)
			}`,
			outputPath: outputFilePath,
			bytes,
			completeness: null,
		};
	}
	const completeness = response.headers.get("x-kanban-diagnostics-completeness");
	return {
		ok: true,
		outputPath: outputFilePath,
		bytes,
		workspacePath: workspaceRepoPath,
		completeness:
			completeness === "complete" || completeness === "partial" || completeness === "unavailable"
				? completeness
				: null,
	};
}

async function readRuntimeJsonErrorDetail(response: Response): Promise<string> {
	try {
		const body = (await response.json()) as { error?: unknown };
		if (typeof body.error === "string" && body.error.trim().length > 0) {
			return body.error.trim();
		}
	} catch {
		// Non-JSON error body: fall back to the HTTP status.
	}
	return `HTTP ${response.status}`;
}

async function deleteTaskCommand(input: {
	cwd: string;
	taskId?: string;
	column?: ListTaskColumn;
	projectPath?: string;
}): Promise<JsonRecord> {
	const target = resolveTaskCommandTarget(input, "task delete");
	const workspaceRepoPath = await resolveWorkspaceRepoPath(input.projectPath, input.cwd);
	const workspaceId = await ensureRuntimeWorkspace(workspaceRepoPath);
	const runtimeClient = createRuntimeTrpcClient(workspaceId);
	const mutation = await mutateWorkspaceState(workspaceRepoPath, (latestState) => {
		const latestTargetRecords =
			target.kind === "task"
				? (() => {
						const record = findTaskRecord(latestState, target.taskId);
						if (!record) {
							throw new Error(`Task "${target.taskId}" was not found in workspace ${workspaceRepoPath}.`);
						}
						return [record];
					})()
				: findTasksInColumn(latestState, target.column);

		if (latestTargetRecords.length === 0) {
			return {
				board: latestState.board,
				value: {
					deletedTaskIds: [] as string[],
					taskIdsRequiringStop: [] as string[],
					deletedTasks: [] as JsonRecord[],
				},
				save: false,
			};
		}

		const deleted = deleteTasksFromBoard(
			latestState.board,
			latestTargetRecords.map(({ task }) => task.id),
		);
		if (!deleted.deleted) {
			return {
				board: latestState.board,
				value: {
					deletedTaskIds: [] as string[],
					taskIdsRequiringStop: [] as string[],
					deletedTasks: [] as JsonRecord[],
				},
				save: false,
			};
		}

		const deletedTasks = latestTargetRecords.map(({ task, columnId }) =>
			formatTaskRecord(latestState, task, columnId),
		);
		const taskIdsRequiringStop = latestTargetRecords
			.filter(({ columnId }) => columnCanHaveLiveTaskSession(columnId))
			.map(({ task }) => task.id);
		return {
			board: deleted.board,
			value: {
				deletedTaskIds: deleted.deletedTaskIds,
				taskIdsRequiringStop,
				deletedTasks,
			},
		};
	});

	if (mutation.saved) {
		await notifyRuntimeWorkspaceStateUpdated(runtimeClient);
	}

	if (mutation.value.deletedTaskIds.length === 0) {
		return {
			ok: true,
			workspacePath: workspaceRepoPath,
			column: target.kind === "column" ? target.column : null,
			deletedTasks: [],
			count: 0,
		};
	}

	await Promise.all(
		mutation.value.taskIdsRequiringStop.map(async (taskId) => await stopTaskRuntimeSession(runtimeClient, taskId)),
	);

	const workspaceCleanupResults = await Promise.all(
		mutation.value.deletedTaskIds.map(async (taskId) => ({
			taskId,
			...(await deleteTaskWorkspace(runtimeClient, taskId)),
		})),
	);

	return {
		ok: true,
		workspacePath: workspaceRepoPath,
		column: target.kind === "column" ? target.column : null,
		deletedTasks: mutation.value.deletedTasks,
		count: mutation.value.deletedTaskIds.length,
		worktreeCleanup: workspaceCleanupResults,
	};
}

function parseOptionalBooleanOption(value: unknown, flagName: string): boolean | undefined {
	if (value === undefined) {
		return undefined;
	}
	if (value === true || value === false) {
		return value;
	}
	if (typeof value !== "string") {
		throw new Error(`Invalid boolean value for ${flagName}. Use true or false.`);
	}
	const normalized = value.trim().toLowerCase();
	if (normalized === "true" || normalized === "1" || normalized === "yes") {
		return true;
	}
	if (normalized === "false" || normalized === "0" || normalized === "no") {
		return false;
	}
	throw new Error(`Invalid boolean value for ${flagName}: "${value}". Use true or false.`);
}

async function runTaskCommand(handler: () => Promise<JsonRecord>): Promise<void> {
	try {
		printJson(await handler());
	} catch (error) {
		printJson({
			ok: false,
			error: `Task command failed at ${getKanbanRuntimeOrigin()}: ${toErrorMessage(error)}`,
		});
		process.exitCode = 1;
	}
}

export function registerTaskCommand(program: Command): void {
	const task = program.command("task").alias("tasks").description("Manage Kanban board tasks from the CLI.");

	task
		.command("list")
		.description("List Kanban tasks for a workspace.")
		.option("--project-path <path>", "Workspace path. Defaults to current directory workspace.")
		.option(
			"--column <column>",
			"Filter column: backlog | in_progress | review | done | trash. Done and trash are hidden by default.",
			parseListColumn,
		)
		.action(async (options: { projectPath?: string; column?: ListTaskColumn }) => {
			await runTaskCommand(
				async () =>
					await listTasks({
						cwd: process.cwd(),
						projectPath: options.projectPath,
						column: options.column,
					}),
			);
		});

	task
		.command("create")
		.description("Create a task in backlog.")
		.option("--title <text>", "Task title.")
		.requiredOption("--prompt <text>", "Task prompt text.")
		.option("--project-path <path>", "Workspace path. Defaults to current directory workspace.")
		.option("--base-ref <branch>", "Task base branch/ref.")
		.option("--start-in-plan-mode [value]", "Set plan mode (true|false). Flag-only implies true.")
		.option("--auto-review-enabled [value]", "Enable auto-review behavior (true|false). Flag-only implies true.")
		.option("--auto-review-mode <mode>", "Auto-review mode: commit | pr.", parseAutoReviewMode)
		.option("--agent-id <id>", `Agent override: ${VALID_AGENT_IDS.join(" | ")} | default.`)
		.option(
			"--cline-provider <id>",
			'Cline provider override (e.g. anthropic, openai, cline). Use "default" for workspace default.',
		)
		.option(
			"--cline-model <id>",
			'Cline model override (e.g. claude-sonnet-4-20250514). Use "default" for workspace default.',
		)
		.option(
			"--cline-reasoning-effort <level>",
			"Cline reasoning effort override: default | low | medium | high | xhigh.",
		)
		.action(
			async (options: {
				title?: string;
				prompt: string;
				projectPath?: string;
				baseRef?: string;
				startInPlanMode?: unknown;
				autoReviewEnabled?: unknown;
				autoReviewMode?: "commit" | "pr";
				agentId?: string;
				clineProvider?: string;
				clineModel?: string;
				clineReasoningEffort?: string;
			}) => {
				await runTaskCommand(
					async () =>
						await createTask({
							cwd: process.cwd(),
							title: options.title,
							prompt: options.prompt,
							projectPath: options.projectPath,
							baseRef: options.baseRef,
							startInPlanMode: parseOptionalBooleanOption(options.startInPlanMode, "--start-in-plan-mode"),
							autoReviewEnabled: parseOptionalBooleanOption(options.autoReviewEnabled, "--auto-review-enabled"),
							autoReviewMode: options.autoReviewMode,
							agentId: parseAgentId(options.agentId) ?? undefined,
							clineSettings: buildTaskClineSettingsForCreate({
								providerId: parseOptionalStringOrDefault(options.clineProvider) ?? undefined,
								modelId: parseOptionalStringOrDefault(options.clineModel) ?? undefined,
								reasoningEffort: parseTaskClineReasoningEffort(options.clineReasoningEffort),
							}),
						}),
				);
			},
		);

	task
		.command("update")
		.description("Update an existing task.")
		.requiredOption("--task-id <id>", "Task ID.")
		.option("--title <text>", "Replacement task title.")
		.option("--prompt <text>", "Replacement task prompt.")
		.option("--project-path <path>", "Workspace path. Defaults to current directory workspace.")
		.option("--base-ref <branch>", "Replacement base branch/ref.")
		.option("--start-in-plan-mode [value]", "Set plan mode (true|false). Flag-only implies true.")
		.option("--auto-review-enabled [value]", "Enable auto-review behavior (true|false). Flag-only implies true.")
		.option("--auto-review-mode <mode>", "Auto-review mode: commit | pr.", parseAutoReviewMode)
		.option("--agent-id <id>", `Agent override: ${VALID_AGENT_IDS.join(" | ")}. Use "default" to clear.`)
		.option(
			"--cline-provider <id>",
			'Cline provider override (e.g. anthropic, openai, cline). Use "default" to clear.',
		)
		.option("--cline-model <id>", 'Cline model override (e.g. claude-sonnet-4-20250514). Use "default" to clear.')
		.option(
			"--cline-reasoning-effort <level>",
			'Cline reasoning effort override: default | low | medium | high | xhigh. Use "inherit" to clear.',
		)
		.action(
			async (options: {
				taskId: string;
				title?: string;
				prompt?: string;
				projectPath?: string;
				baseRef?: string;
				startInPlanMode?: unknown;
				autoReviewEnabled?: unknown;
				autoReviewMode?: "commit" | "pr";
				agentId?: string;
				clineProvider?: string;
				clineModel?: string;
				clineReasoningEffort?: string;
			}) => {
				await runTaskCommand(
					async () =>
						await updateTaskCommand({
							cwd: process.cwd(),
							taskId: options.taskId,
							title: options.title,
							projectPath: options.projectPath,
							prompt: options.prompt,
							baseRef: options.baseRef,
							startInPlanMode: parseOptionalBooleanOption(options.startInPlanMode, "--start-in-plan-mode"),
							autoReviewEnabled: parseOptionalBooleanOption(options.autoReviewEnabled, "--auto-review-enabled"),
							autoReviewMode: options.autoReviewMode,
							agentId: parseAgentId(options.agentId),
							clineProviderId: parseOptionalStringOrDefault(options.clineProvider),
							clineModelId: parseOptionalStringOrDefault(options.clineModel),
							clineReasoningEffort: parseTaskClineReasoningEffort(options.clineReasoningEffort),
						}),
				);
			},
		);

	task
		.command("trash")
		.description(
			"Discard a task or an entire column: move to trash, stop sessions, and clean up task workspaces (preservation-gated).",
		)
		.option("--task-id <id>", "Task ID.")
		.option("--column <column>", "Column to discard: backlog | in_progress | review | done | trash.", parseListColumn)
		.option("--project-path <path>", "Workspace path. Defaults to current directory workspace.")
		.action(async (options: { taskId?: string; column?: ListTaskColumn; projectPath?: string }) => {
			await runTaskCommand(
				async () =>
					await trashTask({
						cwd: process.cwd(),
						taskId: options.taskId,
						column: options.column,
						projectPath: options.projectPath,
					}),
			);
		});

	task
		.command("complete")
		.alias("done")
		.description(
			"Move a task or an entire column to done and stop its task session. Work is preserved and never deleted.",
		)
		.option("--task-id <id>", "Task ID.")
		.option(
			"--column <column>",
			"Column to complete: backlog | in_progress | review | done | trash.",
			parseListColumn,
		)
		.option("--project-path <path>", "Workspace path. Defaults to current directory workspace.")
		.action(async (options: { taskId?: string; column?: ListTaskColumn; projectPath?: string }) => {
			await runTaskCommand(
				async () =>
					await completeTask({
						cwd: process.cwd(),
						taskId: options.taskId,
						column: options.column,
						projectPath: options.projectPath,
					}),
			);
		});

	task
		.command("locate")
		.description("Show where a task's worktree and preserved work state live.")
		.requiredOption("--task-id <id>", "Task ID.")
		.option("--project-path <path>", "Workspace path. Defaults to current directory workspace.")
		.action(async (options: { taskId: string; projectPath?: string }) => {
			await runTaskCommand(
				async () =>
					await locateTaskWorkspace({
						cwd: process.cwd(),
						taskId: options.taskId,
						projectPath: options.projectPath,
					}),
			);
		});

	task
		.command("review")
		.description(
			"Review a task in a fresh bounded session (and run the verification gate when configured); records a tree-bound verdict.",
		)
		.requiredOption("--task-id <id>", "Task ID.")
		.option("--project-path <path>", "Workspace path. Defaults to current directory workspace.")
		.action(async (options: { taskId: string; projectPath?: string }) => {
			await runTaskCommand(
				async () =>
					await reviewTaskCommand({
						cwd: process.cwd(),
						taskId: options.taskId,
						projectPath: options.projectPath,
					}),
			);
		});

	task
		.command("deliver")
		.description(
			"Deterministically commit, integrate, push, and verify a task's work (requires gitDeliveryPolicy.enabled).",
		)
		.requiredOption("--task-id <id>", "Task ID.")
		.option("--commit-message <message>", "Commit message (defaults to the task title).")
		.option("--project-path <path>", "Workspace path. Defaults to current directory workspace.")
		.action(async (options: { taskId: string; commitMessage?: string; projectPath?: string }) => {
			await runTaskCommand(
				async () =>
					await deliverTaskCommand({
						cwd: process.cwd(),
						taskId: options.taskId,
						commitMessage: options.commitMessage,
						projectPath: options.projectPath,
					}),
			);
		});

	task
		.command("delivery")
		.description("Show a task's delivery receipt and whether its linked tasks may start.")
		.requiredOption("--task-id <id>", "Task ID.")
		.option("--project-path <path>", "Workspace path. Defaults to current directory workspace.")
		.action(async (options: { taskId: string; projectPath?: string }) => {
			await runTaskCommand(
				async () =>
					await deliveryInfoTaskCommand({
						cwd: process.cwd(),
						taskId: options.taskId,
						projectPath: options.projectPath,
					}),
			);
		});

	task
		.command("cleanup")
		.description(
			"Retry blocked worktree cleanups, remove delivered Done worktrees, and prune preserved work past retention.",
		)
		.option("--project-path <path>", "Workspace path. Defaults to current directory workspace.")
		.action(async (options: { projectPath?: string }) => {
			await runTaskCommand(
				async () => await cleanupTaskWorkspacesCommand({ cwd: process.cwd(), projectPath: options.projectPath }),
			);
		});

	task
		.command("recover")
		.description("Restore a removed task worktree from its preserved work state.")
		.requiredOption("--task-id <id>", "Task ID.")
		.option("--project-path <path>", "Workspace path. Defaults to current directory workspace.")
		.action(async (options: { taskId: string; projectPath?: string }) => {
			await runTaskCommand(
				async () =>
					await recoverTaskCommand({
						cwd: process.cwd(),
						taskId: options.taskId,
						projectPath: options.projectPath,
					}),
			);
		});

	task
		.command("status")
		.description(
			"Show aggregated task diagnostics: pipeline phase, delivery/review/dispatch state, preserved work, and context usage.",
		)
		.requiredOption("--task-id <id>", "Task ID.")
		.option("--project-path <path>", "Workspace path. Defaults to current directory workspace.")
		.action(async (options: { taskId: string; projectPath?: string }) => {
			await runTaskCommand(
				async () =>
					await taskStatusCommand({
						cwd: process.cwd(),
						taskId: options.taskId,
						projectPath: options.projectPath,
					}),
			);
		});

	task
		.command("queue")
		.description("Show every task's reliable-completion phase (board chip data).")
		.option("--project-path <path>", "Workspace path. Defaults to current directory workspace.")
		.action(async (options: { projectPath?: string }) => {
			await runTaskCommand(
				async () =>
					await taskQueueCommand({
						cwd: process.cwd(),
						projectPath: options.projectPath,
					}),
			);
		});

	task
		.command("export-diag")
		.description(
			"Download the task's full-fidelity diagnostics bundle (schemaVersion 3 JSON) to the file given by --output.",
		)
		.requiredOption("--task-id <id>", "Task ID.")
		.requiredOption("--output <file>", "Destination file for the downloaded bundle.")
		.option("--project-path <path>", "Workspace path. Defaults to current directory workspace.")
		.action(async (options: { taskId: string; output: string; projectPath?: string }) => {
			await runTaskCommand(
				async () =>
					await taskExportDiagnosticsCommand({
						cwd: process.cwd(),
						taskId: options.taskId,
						output: options.output,
						projectPath: options.projectPath,
					}),
			);
		});

	task
		.command("delete")
		.description("Permanently delete a task or every task in a column.")
		.option("--task-id <id>", "Task ID to permanently delete.")
		.option(
			"--column <column>",
			"Column to bulk-delete: backlog | in_progress | review | done | trash.",
			parseListColumn,
		)
		.option("--project-path <path>", "Workspace path. Defaults to current directory workspace.")
		.action(async (options: { taskId?: string; column?: ListTaskColumn; projectPath?: string }) => {
			await runTaskCommand(
				async () =>
					await deleteTaskCommand({
						cwd: process.cwd(),
						taskId: options.taskId,
						column: options.column,
						projectPath: options.projectPath,
					}),
			);
		});

	task
		.command("link")
		.description("Link two tasks so one task waits on another.")
		.requiredOption("--task-id <id>", "One of the two task IDs to link.")
		.requiredOption("--linked-task-id <id>", "The other task ID to link.")
		.option("--project-path <path>", "Workspace path. Defaults to current directory workspace.")
		.addHelpText(
			"after",
			[
				"",
				"Dependency direction:",
				"  If both linked tasks are in backlog, Kanban preserves the order you pass:",
				"  --task-id waits on --linked-task-id, and on the board the arrow points into",
				"  --linked-task-id.",
				"  Once only one linked task remains in backlog, Kanban reorients the saved link",
				"  so the backlog task is the waiting dependent task and the other task is the",
				"  prerequisite.",
				"  When the prerequisite finishes review and moves to done, the waiting backlog",
				"  task becomes ready to start.",
				"",
			].join("\n"),
		)
		.action(async (options: { taskId: string; linkedTaskId: string; projectPath?: string }) => {
			await runTaskCommand(
				async () =>
					await linkTasks({
						cwd: process.cwd(),
						taskId: options.taskId,
						linkedTaskId: options.linkedTaskId,
						projectPath: options.projectPath,
					}),
			);
		});

	task
		.command("unlink")
		.description("Remove an existing dependency link.")
		.requiredOption("--dependency-id <id>", "Dependency ID.")
		.option("--project-path <path>", "Workspace path. Defaults to current directory workspace.")
		.action(async (options: { dependencyId: string; projectPath?: string }) => {
			await runTaskCommand(
				async () =>
					await unlinkTasks({
						cwd: process.cwd(),
						dependencyId: options.dependencyId,
						projectPath: options.projectPath,
					}),
			);
		});

	task
		.command("start")
		.description("Start a task session and move task to in_progress.")
		.requiredOption("--task-id <id>", "Task ID.")
		.option("--project-path <path>", "Workspace path. Defaults to current directory workspace.")
		.action(async (options: { taskId: string; projectPath?: string }) => {
			await runTaskCommand(
				async () =>
					await startTask({
						cwd: process.cwd(),
						taskId: options.taskId,
						projectPath: options.projectPath,
					}),
			);
		});
}
