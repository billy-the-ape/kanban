// MCP-01: kanban-control — authorized mutation tools.
//
// Every tool forwards a typed request to the runtime's server-owned task
// operations (tasks.*) or session APIs (runtime.*). The adapter performs no
// orchestration beyond adapting partial update inputs to the backend
// contract (omitted scalar fields preserve current values, exactly like the
// CLI). Lifecycle validation, launch safeguards, and authorization remain
// enforced by the backend.

import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { sendTaskMessageWithClient } from "../commands/task-message";
import {
	type RuntimeBoardCard,
	type RuntimeWorkspaceStateResponse,
	runtimeAgentIdSchema,
	runtimeClineReasoningEffortSchema,
} from "../core/api-contract";
import type { McpRuntimeClientFactory } from "./runtime-client";
import { backendJsonToolResult, errorToolResult, toErrorMessage } from "./tool-results";

export interface ControlToolsDependencies {
	clientFactory: McpRuntimeClientFactory;
}

const PROJECT_ID_DESCRIPTION = "Project/workspace ID. Required; mutations are workspace-scoped.";
const TASK_ID_DESCRIPTION = "Task ID.";

const autoReviewModeSchema = z.enum(["commit", "pr"]);
const clineSettingsSchema = z.object({
	providerId: z.string().optional().describe("Cline provider ID."),
	modelId: z.string().optional().describe("Cline model ID."),
	reasoningEffort: runtimeClineReasoningEffortSchema.optional().describe("Cline reasoning effort."),
});

function findTaskCard(state: RuntimeWorkspaceStateResponse, taskId: string): RuntimeBoardCard | null {
	for (const column of state.board.columns) {
		const card = column.cards.find((candidate) => candidate.id === taskId);
		if (card) {
			return card;
		}
	}
	return null;
}

async function mutateTool(toolName: string, mutate: () => Promise<unknown>) {
	try {
		return backendJsonToolResult(await mutate());
	} catch (error) {
		return errorToolResult(toolName, toErrorMessage(error));
	}
}

const taskLifecycleInputSchema = {
	projectId: z.string().min(1).describe(PROJECT_ID_DESCRIPTION),
	taskId: z.string().min(1).describe(TASK_ID_DESCRIPTION),
};

export function registerControlTools(server: McpServer, deps: ControlToolsDependencies): void {
	server.registerTool(
		"create_task",
		{
			title: "Create task",
			description: "Create a new task in Backlog with optional configuration. Requires control-scope authorization.",
			inputSchema: {
				projectId: z.string().min(1).describe(PROJECT_ID_DESCRIPTION),
				prompt: z.string().min(1).describe("Task prompt text."),
				title: z.string().optional().describe("Optional task title."),
				baseRef: z.string().optional().describe("Optional base branch ref (defaults to workspace resolution)."),
				startInPlanMode: z.boolean().optional().describe("Start the agent in plan mode (default false)."),
				autoReviewEnabled: z.boolean().optional().describe("Enable automatic review after entering Review."),
				autoReviewMode: autoReviewModeSchema.optional().describe("Auto-review action: commit or pr."),
				agentId: runtimeAgentIdSchema.optional().describe("Task agent harness."),
				clineSettings: clineSettingsSchema.optional().describe("Cline provider/model/reasoning override."),
			},
		},
		async ({
			projectId,
			prompt,
			title,
			baseRef,
			startInPlanMode,
			autoReviewEnabled,
			autoReviewMode,
			agentId,
			clineSettings,
		}) =>
			mutateTool("create_task", () =>
				deps.clientFactory(projectId).tasks.create.mutate({
					prompt,
					title,
					baseRef,
					startInPlanMode,
					autoReviewEnabled,
					autoReviewMode,
					agentId,
					clineSettings,
				}),
			),
	);

	server.registerTool(
		"create_and_start_task",
		{
			title: "Create and start task",
			description:
				"Create a task and start its agent session as one server-owned workflow. Requires control-scope authorization.",
			inputSchema: {
				projectId: z.string().min(1).describe(PROJECT_ID_DESCRIPTION),
				prompt: z.string().min(1).describe("Task prompt text."),
				title: z.string().optional().describe("Optional task title."),
				baseRef: z.string().optional().describe("Optional base branch ref."),
				startInPlanMode: z.boolean().optional().describe("Start the agent in plan mode (default false)."),
				autoReviewEnabled: z.boolean().optional().describe("Enable automatic review after entering Review."),
				autoReviewMode: autoReviewModeSchema.optional().describe("Auto-review action: commit or pr."),
				agentId: runtimeAgentIdSchema.optional().describe("Task agent harness."),
				clineSettings: clineSettingsSchema.optional().describe("Cline provider/model/reasoning override."),
			},
		},
		async ({
			projectId,
			prompt,
			title,
			baseRef,
			startInPlanMode,
			autoReviewEnabled,
			autoReviewMode,
			agentId,
			clineSettings,
		}) =>
			mutateTool("create_and_start_task", () =>
				deps.clientFactory(projectId).tasks.createAndStart.mutate({
					prompt,
					title,
					baseRef,
					startInPlanMode,
					autoReviewEnabled,
					autoReviewMode,
					agentId,
					clineSettings,
				}),
			),
	);

	server.registerTool(
		"update_task",
		{
			title: "Update task",
			description:
				"Edit a task's mutable fields. Omitted scalar fields preserve current values; agentId/clineSettings set to null clear them. Requires control-scope authorization.",
			inputSchema: {
				projectId: z.string().min(1).describe(PROJECT_ID_DESCRIPTION),
				taskId: z.string().min(1).describe(TASK_ID_DESCRIPTION),
				title: z.string().optional().describe("New title."),
				prompt: z.string().min(1).optional().describe("New prompt text."),
				baseRef: z.string().optional().describe("New base branch ref."),
				startInPlanMode: z.boolean().optional().describe("Plan mode flag."),
				autoReviewEnabled: z.boolean().optional().describe("Auto-review flag."),
				autoReviewMode: autoReviewModeSchema.optional().describe("Auto-review action: commit or pr."),
				agentId: runtimeAgentIdSchema.nullable().optional().describe("Agent harness; null clears the override."),
				clineSettings: clineSettingsSchema
					.nullable()
					.optional()
					.describe("Cline settings; null clears the override."),
			},
		},
		async ({
			projectId,
			taskId,
			title,
			prompt,
			baseRef,
			startInPlanMode,
			autoReviewEnabled,
			autoReviewMode,
			agentId,
			clineSettings,
		}) => {
			const client = deps.clientFactory(projectId);
			return mutateTool("update_task", async () => {
				const state = await client.workspace.getState.query();
				const card = findTaskCard(state, taskId);
				if (!card) {
					throw new Error(`Task "${taskId}" was not found in workspace ${projectId}.`);
				}
				return await client.tasks.update.mutate({
					taskId,
					title: title ?? card.title,
					prompt: prompt ?? card.prompt,
					baseRef: baseRef ?? card.baseRef,
					startInPlanMode: startInPlanMode ?? card.startInPlanMode,
					autoReviewEnabled: autoReviewEnabled ?? card.autoReviewEnabled === true,
					autoReviewMode: autoReviewMode ?? card.autoReviewMode ?? "commit",
					agentId,
					clineSettings,
				});
			});
		},
	);

	server.registerTool(
		"start_task",
		{
			title: "Start task",
			description:
				"Start a task's agent session through the server-owned launch safeguards. Requires control-scope authorization.",
			inputSchema: taskLifecycleInputSchema,
		},
		async ({ projectId, taskId }) =>
			mutateTool("start_task", () => deps.clientFactory(projectId).tasks.start.mutate({ taskId })),
	);

	server.registerTool(
		"pause_task",
		{
			title: "Pause task",
			description:
				"Pause a running task session (stop the process, keep the card in place). Requires control-scope authorization.",
			inputSchema: taskLifecycleInputSchema,
		},
		async ({ projectId, taskId }) =>
			mutateTool("pause_task", () => deps.clientFactory(projectId).tasks.pause.mutate({ taskId })),
	);

	server.registerTool(
		"resume_task",
		{
			title: "Resume task",
			description: "Resume a paused task session. Requires control-scope authorization.",
			inputSchema: taskLifecycleInputSchema,
		},
		async ({ projectId, taskId }) =>
			mutateTool("resume_task", () => deps.clientFactory(projectId).tasks.resume.mutate({ taskId })),
	);

	server.registerTool(
		"return_to_backlog",
		{
			title: "Return task to Backlog",
			description:
				"Return an In Progress task to Backlog (server-owned deferral). Requires control-scope authorization.",
			inputSchema: taskLifecycleInputSchema,
		},
		async ({ projectId, taskId }) =>
			mutateTool("return_to_backlog", () => deps.clientFactory(projectId).tasks.returnToBacklog.mutate({ taskId })),
	);

	server.registerTool(
		"complete_task",
		{
			title: "Complete task",
			description:
				"Complete a task: move to Done, stop sessions, and let the server queue dispatch any newly-ready dependents. Requires control-scope authorization.",
			inputSchema: taskLifecycleInputSchema,
		},
		async ({ projectId, taskId }) =>
			mutateTool("complete_task", () => deps.clientFactory(projectId).tasks.complete.mutate({ taskId })),
	);

	server.registerTool(
		"discard_task",
		{
			title: "Discard task",
			description:
				"Discard a task: move to Trash, stop sessions, and reconcile worktree cleanup. Requires control-scope authorization.",
			inputSchema: taskLifecycleInputSchema,
		},
		async ({ projectId, taskId }) =>
			mutateTool("discard_task", () => deps.clientFactory(projectId).tasks.discard.mutate({ taskId })),
	);

	server.registerTool(
		"delete_task",
		{
			title: "Delete task",
			description:
				"Delete a task from the board, stop sessions, and delete its worktree. Requires control-scope authorization and explicit intent.",
			inputSchema: taskLifecycleInputSchema,
		},
		async ({ projectId, taskId }) =>
			mutateTool("delete_task", () => deps.clientFactory(projectId).tasks.delete.mutate({ taskId })),
	);

	server.registerTool(
		"link_dependency",
		{
			title: "Link task dependency",
			description:
				"Link two tasks as a dependency edge (at least one endpoint in Backlog). Requires control-scope authorization.",
			inputSchema: {
				projectId: z.string().min(1).describe(PROJECT_ID_DESCRIPTION),
				taskId: z.string().min(1).describe("Backlog task ID (the dependent)."),
				linkedTaskId: z.string().min(1).describe("Linked task ID (the prerequisite)."),
			},
		},
		async ({ projectId, taskId, linkedTaskId }) =>
			mutateTool("link_dependency", () =>
				deps.clientFactory(projectId).tasks.linkDependency.mutate({ taskId, linkedTaskId }),
			),
	);

	server.registerTool(
		"unlink_dependency",
		{
			title: "Unlink task dependency",
			description: "Remove a dependency edge by its ID. Requires control-scope authorization.",
			inputSchema: {
				projectId: z.string().min(1).describe(PROJECT_ID_DESCRIPTION),
				dependencyId: z.string().min(1).describe("Dependency edge ID."),
			},
		},
		async ({ projectId, dependencyId }) =>
			mutateTool("unlink_dependency", () =>
				deps.clientFactory(projectId).tasks.unlinkDependency.mutate({ dependencyId }),
			),
	);

	server.registerTool(
		"send_task_message",
		{
			title: "Send task message",
			description:
				"Send a user message to a task's agent session using the same submission semantics as the web UI (native Cline chat, or terminal paste + enter). Requires control-scope authorization.",
			inputSchema: {
				projectId: z.string().min(1).describe(PROJECT_ID_DESCRIPTION),
				taskId: z.string().min(1).describe(TASK_ID_DESCRIPTION),
				message: z.string().min(1).describe("Message text to send to the agent."),
			},
		},
		async ({ projectId, taskId, message }) => {
			const client = deps.clientFactory(projectId);
			return mutateTool("send_task_message", () => sendTaskMessageWithClient(client, { taskId, message }));
		},
	);
}
