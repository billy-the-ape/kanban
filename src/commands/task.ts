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
	RuntimeWorkspaceStateResponse,
} from "../core/api-contract";
import { runtimeAgentIdSchema, runtimeClineReasoningEffortSchema } from "../core/api-contract";
import { buildKanbanRuntimeUrl, getKanbanRuntimeOrigin, getRuntimeFetch } from "../core/runtime-endpoint";
import { getTaskColumnId, type RuntimeAddTaskDependencyResult } from "../core/task-board-mutations";
import { resolveProjectInputPath } from "../projects/project-path";
import { loadWorkspaceContext } from "../state/workspace-state";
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
	// BE-03: start is a server-owned operation; the server handles worktree
	// preparation, session launch, and the Backlog -> In Progress transition.
	const started = await runtimeClient.tasks.start.mutate({ taskId: input.taskId });
	if (!started.ok) {
		throw new Error(started.error ?? `Task "${input.taskId}" could not be started.`);
	}
	return {
		ok: true,
		task: started.task
			? {
					id: started.task.id,
					prompt: started.task.prompt,
					column: "in_progress",
					workspacePath: workspaceRepoPath,
				}
			: null,
		summary: started.summary,
		workspacePath: workspaceRepoPath,
	};
}

async function createAndStartTask(input: {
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
	// BE-03: create-and-start is a server-owned operation.
	const created = await runtimeClient.tasks.createAndStart.mutate({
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
		throw new Error(created.error ?? "Could not create and start task.");
	}
	return {
		ok: true,
		task: {
			id: created.task.id,
			column: "in_progress",
			workspacePath: workspaceRepoPath,
			title: created.task.title,
			prompt: created.task.prompt,
			baseRef: created.task.baseRef,
			startInPlanMode: created.task.startInPlanMode,
			autoReviewEnabled: created.task.autoReviewEnabled === true,
			autoReviewMode: created.task.autoReviewMode ?? "commit",
			...(created.task.agentId ? { agentId: created.task.agentId } : {}),
			...formatTaskClineSettings(created.task.clineSettings),
		},
		summary: created.summary,
		workspacePath: workspaceRepoPath,
	};
}

async function pauseTaskCommand(input: { cwd: string; taskId: string; projectPath?: string }): Promise<JsonRecord> {
	const workspaceRepoPath = await resolveWorkspaceRepoPath(input.projectPath, input.cwd);
	const workspaceId = await ensureRuntimeWorkspace(workspaceRepoPath);
	const runtimeClient = createRuntimeTrpcClient(workspaceId);
	// BE-03: pause is a server-owned operation.
	const paused = await runtimeClient.tasks.pause.mutate({ taskId: input.taskId });
	if (!paused.ok) {
		throw new Error(paused.error ?? `Task "${input.taskId}" could not be paused.`);
	}
	return {
		ok: true,
		summary: paused.summary,
		workspacePath: workspaceRepoPath,
	};
}

async function resumeTaskCommand(input: { cwd: string; taskId: string; projectPath?: string }): Promise<JsonRecord> {
	const workspaceRepoPath = await resolveWorkspaceRepoPath(input.projectPath, input.cwd);
	const workspaceId = await ensureRuntimeWorkspace(workspaceRepoPath);
	const runtimeClient = createRuntimeTrpcClient(workspaceId);
	// BE-03: resume is a server-owned operation (same as start).
	const resumed = await runtimeClient.tasks.resume.mutate({ taskId: input.taskId });
	if (!resumed.ok) {
		throw new Error(resumed.error ?? `Task "${input.taskId}" could not be resumed.`);
	}
	return {
		ok: true,
		task: resumed.task
			? {
					id: resumed.task.id,
					prompt: resumed.task.prompt,
					column: "in_progress",
					workspacePath: workspaceRepoPath,
				}
			: null,
		summary: resumed.summary,
		workspacePath: workspaceRepoPath,
	};
}

async function returnToBacklogCommand(input: {
	cwd: string;
	taskId: string;
	projectPath?: string;
}): Promise<JsonRecord> {
	const workspaceRepoPath = await resolveWorkspaceRepoPath(input.projectPath, input.cwd);
	const workspaceId = await ensureRuntimeWorkspace(workspaceRepoPath);
	const runtimeClient = createRuntimeTrpcClient(workspaceId);
	// BE-03: return-to-backlog is a server-owned operation.
	const returned = await runtimeClient.tasks.returnToBacklog.mutate({ taskId: input.taskId });
	if (!returned.ok) {
		throw new Error(returned.error ?? `Task "${input.taskId}" could not be returned to backlog.`);
	}
	return {
		ok: true,
		workspacePath: workspaceRepoPath,
	};
}

async function sendTaskMessageCommand(input: {
	cwd: string;
	taskId: string;
	message: string;
	projectPath?: string;
}): Promise<JsonRecord> {
	const workspaceRepoPath = await resolveWorkspaceRepoPath(input.projectPath, input.cwd);
	const workspaceId = await ensureRuntimeWorkspace(workspaceRepoPath);
	const runtimeClient = createRuntimeTrpcClient(workspaceId);
	// Send a message to a running task session via the runtime API.
	const sent = await runtimeClient.runtime.sendTaskSessionInput.mutate({
		taskId: input.taskId,
		text: input.message,
	});
	if (!sent.ok) {
		throw new Error(sent.error ?? `Could not send message to task "${input.taskId}".`);
	}
	return {
		ok: true,
		workspacePath: workspaceRepoPath,
		response: sent,
	};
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

	// Resolve target task IDs.
	let taskIds: string[];
	if (target.kind === "task") {
		taskIds = [target.taskId];
	} else {
		const state = await runtimeClient.workspace.getState.query();
		taskIds = findTasksInColumn(state, target.column).map(({ task }) => task.id);
	}

	if (taskIds.length === 0) {
		return {
			ok: true,
			column: target.kind === "column" ? target.column : null,
			workspacePath: workspaceRepoPath,
			completedTasks: [],
			count: 0,
		};
	}

	// BE-03: complete is a server-owned operation. The server handles the
	// lifecycle transition, session stop, dispatch, and cleanup.
	const results = await Promise.all(
		taskIds.map(async (taskId) => {
			const completed = await runtimeClient.tasks.complete.mutate({ taskId });
			return {
				taskId,
				ok: completed.ok,
				moved: completed.moved,
				readyTaskIds: completed.readyTaskIds,
				error: completed.error,
			};
		}),
	);

	const failed = results.filter((r) => !r.ok);
	if (failed.length > 0) {
		throw new Error(`Failed to complete ${failed.length} task(s): ${failed[0].error}`);
	}

	return {
		ok: true,
		column: target.kind === "column" ? target.column : null,
		workspacePath: workspaceRepoPath,
		completedTasks: results.map((r) => ({ taskId: r.taskId, moved: r.moved })),
		readyTaskIds: [...new Set(results.flatMap((r) => r.readyTaskIds))],
		count: results.length,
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

	// Resolve target task IDs.
	let taskIds: string[];
	if (target.kind === "task") {
		taskIds = [target.taskId];
	} else {
		const state = await runtimeClient.workspace.getState.query();
		taskIds = findTasksInColumn(state, target.column).map(({ task }) => task.id);
	}

	if (taskIds.length === 0) {
		return {
			ok: true,
			column: target.kind === "column" ? target.column : null,
			workspacePath: workspaceRepoPath,
			trashedTasks: [],
			readyTaskIds: [],
			autoStartedTasks: [],
			count: 0,
			worktreeCleanup: [],
		};
	}

	// BE-03: discard is a server-owned operation. The server handles the
	// lifecycle transition, session stop, and worktree cleanup.
	const results = await Promise.all(
		taskIds.map(async (taskId) => {
			const discarded = await runtimeClient.tasks.discard.mutate({ taskId });
			return {
				taskId,
				ok: discarded.ok,
				moved: discarded.moved,
				cleanup: discarded.cleanup,
				error: discarded.error,
			};
		}),
	);

	const failed = results.filter((r) => !r.ok);
	if (failed.length > 0) {
		throw new Error(`Failed to trash ${failed.length} task(s): ${failed[0].error}`);
	}

	return {
		ok: true,
		column: target.kind === "column" ? target.column : null,
		workspacePath: workspaceRepoPath,
		trashedTasks: results.map((r) => ({ taskId: r.taskId, moved: r.moved })),
		readyTaskIds: [],
		autoStartedTasks: [],
		count: results.length,
		worktreeCleanup: results.map((r) => ({
			taskId: r.taskId,
			removed: r.cleanup?.removed ?? false,
			preserved: r.cleanup?.preserved ?? false,
			blockedReason: r.cleanup?.blockedReason ?? null,
			error: r.cleanup?.error,
		})),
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

	// Resolve target task IDs first.
	let taskIds: string[];
	if (target.kind === "task") {
		taskIds = [target.taskId];
	} else {
		const state = await runtimeClient.workspace.getState.query();
		taskIds = findTasksInColumn(state, target.column).map(({ task }) => task.id);
	}

	if (taskIds.length === 0) {
		return {
			ok: true,
			workspacePath: workspaceRepoPath,
			column: target.kind === "column" ? target.column : null,
			deletedTasks: [],
			count: 0,
			worktreeCleanup: [],
		};
	}

	// BE-03: delete is a server-owned operation. Delete each task via the
	// server API; the server handles session stop and worktree cleanup.
	const results = await Promise.all(
		taskIds.map(async (taskId) => {
			const deleted = await runtimeClient.tasks.delete.mutate({ taskId });
			return {
				taskId,
				ok: deleted.ok,
				deleted: deleted.deleted,
				error: deleted.error,
				cleanup: deleted.cleanup,
			};
		}),
	);

	const failed = results.filter((r) => !r.ok);
	if (failed.length > 0) {
		throw new Error(`Failed to delete ${failed.length} task(s): ${failed[0].error}`);
	}

	return {
		ok: true,
		workspacePath: workspaceRepoPath,
		column: target.kind === "column" ? target.column : null,
		deletedTasks: results.map((r) => ({ taskId: r.taskId })),
		count: results.length,
		worktreeCleanup: results.map((r) => ({
			taskId: r.taskId,
			removed: r.cleanup?.removed ?? false,
			preserved: r.cleanup?.preserved ?? false,
			blockedReason: r.cleanup?.blockedReason ?? null,
			error: r.cleanup?.error,
		})),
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

	task
		.command("create-and-start")
		.description("Create a task in backlog and immediately start its agent session.")
		.option("--title <text>", "Task title.")
		.requiredOption("--prompt <text>", "Task prompt text.")
		.option("--project-path <path>", "Workspace path. Defaults to current directory workspace.")
		.option("--base-ref <branch>", "Task base branch/ref.")
		.option("--start-in-plan-mode [value]", "Set plan mode (true|false). Flag-only implies true.")
		.option("--auto-review-enabled [value]", "Enable auto-review behavior (true|false). Flag-only implies true.")
		.option("--auto-review-mode <mode>", "Auto-review mode: commit | pr.", parseAutoReviewMode)
		.option("--agent-id <id>", `Agent override: ${VALID_AGENT_IDS.join(" | ")} | default.`)
		.option("--cline-provider <id>", 'Cline provider override. Use "default" for workspace default.')
		.option("--cline-model <id>", 'Cline model override. Use "default" for workspace default.')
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
						await createAndStartTask({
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
		.command("pause")
		.description("Pause a running task session (stop the process, keep the card in place).")
		.requiredOption("--task-id <id>", "Task ID.")
		.option("--project-path <path>", "Workspace path. Defaults to current directory workspace.")
		.action(async (options: { taskId: string; projectPath?: string }) => {
			await runTaskCommand(
				async () =>
					await pauseTaskCommand({
						cwd: process.cwd(),
						taskId: options.taskId,
						projectPath: options.projectPath,
					}),
			);
		});

	task
		.command("resume")
		.description("Resume a paused task session.")
		.requiredOption("--task-id <id>", "Task ID.")
		.option("--project-path <path>", "Workspace path. Defaults to current directory workspace.")
		.action(async (options: { taskId: string; projectPath?: string }) => {
			await runTaskCommand(
				async () =>
					await resumeTaskCommand({
						cwd: process.cwd(),
						taskId: options.taskId,
						projectPath: options.projectPath,
					}),
			);
		});

	task
		.command("return-to-backlog")
		.description("Return an In Progress task to Backlog (server-owned deferral).")
		.requiredOption("--task-id <id>", "Task ID.")
		.option("--project-path <path>", "Workspace path. Defaults to current directory workspace.")
		.action(async (options: { taskId: string; projectPath?: string }) => {
			await runTaskCommand(
				async () =>
					await returnToBacklogCommand({
						cwd: process.cwd(),
						taskId: options.taskId,
						projectPath: options.projectPath,
					}),
			);
		});

	task
		.command("send")
		.description("Send a message to a running task agent session.")
		.requiredOption("--task-id <id>", "Task ID.")
		.requiredOption("--message <text>", "Message text to send to the agent.")
		.option("--project-path <path>", "Workspace path. Defaults to current directory workspace.")
		.action(async (options: { taskId: string; message: string; projectPath?: string }) => {
			await runTaskCommand(
				async () =>
					await sendTaskMessageCommand({
						cwd: process.cwd(),
						taskId: options.taskId,
						message: options.message,
						projectPath: options.projectPath,
					}),
			);
		});
}
