// MCP-01: kanban-record — strictly read-only tools.
//
// These tools expose compact project/task records, dependency progress, and
// paginated activity from the runtime's read-only records API. They never
// register projects, launch sessions, or mutate state. Full-fidelity
// diagnostics are exposed only as a protected artifact URL, never as tool
// text.

import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";

import { recordTaskStateSchema } from "../core/record-contracts";
import type { McpRuntimeClientFactory } from "./runtime-client";
import { backendJsonToolResult, errorToolResult, jsonToolResult, toErrorMessage } from "./tool-results";

export interface RecordToolsDependencies {
	clientFactory: McpRuntimeClientFactory;
}

const PAGINATION_DESCRIPTION =
	"Pagination cursor from a previous response. Limit is bounded (1-100); results are compact summaries.";

export function registerRecordTools(server: McpServer, deps: RecordToolsDependencies): void {
	server.registerTool(
		"list_projects",
		{
			title: "List managed projects",
			description:
				"List all Kanban-managed projects with compact summaries: task counts by state, progress indicators, and items needing attention. Read-only.",
			inputSchema: {},
		},
		async () => {
			try {
				const client = deps.clientFactory(null);
				return backendJsonToolResult(await client.records.listProjects.query());
			} catch (error) {
				return errorToolResult("list_projects", toErrorMessage(error));
			}
		},
	);

	server.registerTool(
		"get_project",
		{
			title: "Get project summary",
			description:
				"Get a compact summary of one managed project, including task counts and attention items. Read-only.",
			inputSchema: {
				projectId: z.string().min(1).describe("Project/workspace ID."),
			},
		},
		async ({ projectId }) => {
			try {
				const client = deps.clientFactory(projectId);
				return backendJsonToolResult(await client.records.getProjectSummary.query({ projectId }));
			} catch (error) {
				return errorToolResult("get_project", toErrorMessage(error));
			}
		},
	);

	server.registerTool(
		"search_tasks",
		{
			title: "Search tasks",
			description:
				"Search tasks across managed projects (or one project) by free text, state, or both. Returns compact task records with pagination. Read-only.",
			inputSchema: {
				query: z.string().optional().describe("Free-text search across title, prompt, and identifier."),
				projectId: z.string().optional().describe("Filter by project/workspace ID."),
				state: recordTaskStateSchema.optional().describe("Filter by task state."),
				limit: z.number().int().min(1).max(100).optional().describe("Maximum results (default 20, max 100)."),
				cursor: z.string().optional().describe(PAGINATION_DESCRIPTION),
			},
		},
		async ({ query, projectId, state, limit, cursor }) => {
			try {
				const client = deps.clientFactory(projectId ?? null);
				return backendJsonToolResult(
					await client.records.searchTasks.query({
						query,
						projectId,
						state,
						limit,
						cursor,
					}),
				);
			} catch (error) {
				return errorToolResult("search_tasks", toErrorMessage(error));
			}
		},
	);

	server.registerTool(
		"get_task",
		{
			title: "Get task record",
			description:
				"Get a task's record: requirements, dependencies, agent config, session state, worktree state, delivery/review evidence, and linked PRs. Compact by default; includeDetail adds bounded diagnostics and transcript previews. Never returns multi-megabyte bundles as tool text. Read-only.",
			inputSchema: {
				taskId: z.string().min(1).describe("Task ID."),
				projectId: z.string().optional().describe("Optional project restriction; omit to search all projects."),
				includeDetail: z
					.boolean()
					.optional()
					.describe("Include bounded diagnostic and transcript preview detail (default false)."),
			},
		},
		async ({ taskId, projectId, includeDetail }) => {
			try {
				const client = deps.clientFactory(projectId ?? null);
				return backendJsonToolResult(
					await client.records.getTaskDetail.query({ taskId, projectId, includeDetail: includeDetail ?? false }),
				);
			} catch (error) {
				return errorToolResult("get_task", toErrorMessage(error));
			}
		},
	);

	server.registerTool(
		"get_dependency_progress",
		{
			title: "Get dependency progress",
			description:
				"Get dependency-chain and explicit milestone-group progress for a project: per-group completed/in-progress/blocked/ready counts and chain structure. Read-only.",
			inputSchema: {
				projectId: z.string().min(1).describe("Project/workspace ID."),
				taskIds: z
					.array(z.string().min(1))
					.optional()
					.describe("Explicit task IDs representing a milestone group. Do not infer groups from titles."),
			},
		},
		async ({ projectId, taskIds }) => {
			try {
				const client = deps.clientFactory(projectId);
				return backendJsonToolResult(await client.records.getDependencyProgress.query({ projectId, taskIds }));
			} catch (error) {
				return errorToolResult("get_dependency_progress", toErrorMessage(error));
			}
		},
	);

	server.registerTool(
		"get_recent_activity",
		{
			title: "Get recent activity",
			description:
				"Get paginated recent activity (task created, session start/update, delivery, review, PR linked) with stable source identifiers and timestamps. Read-only.",
			inputSchema: {
				projectId: z.string().optional().describe("Filter by project/workspace ID."),
				taskId: z.string().optional().describe("Filter by task ID."),
				limit: z.number().int().min(1).max(100).optional().describe("Maximum results (default 20, max 100)."),
				cursor: z.string().optional().describe(PAGINATION_DESCRIPTION),
			},
		},
		async ({ projectId, taskId, limit, cursor }) => {
			try {
				const client = deps.clientFactory(projectId ?? null);
				return backendJsonToolResult(
					await client.records.getRecentActivity.query({ projectId, taskId, limit, cursor }),
				);
			} catch (error) {
				return errorToolResult("get_recent_activity", toErrorMessage(error));
			}
		},
	);

	server.registerTool(
		"get_recovery_status",
		{
			title: "Get task recovery status",
			description:
				"Inspect whether a task can be safely relaunched/recovered right now: recoverable flag, never-launched distinction, agent, and the reason or settings error when recovery is blocked. Read-only; recovery itself is performed through the control surface (start/resume).",
			inputSchema: {
				projectId: z.string().min(1).describe("Project/workspace ID."),
				taskId: z.string().min(1).describe("Task ID."),
			},
		},
		async ({ projectId, taskId }) => {
			try {
				const client = deps.clientFactory(projectId);
				return backendJsonToolResult(await client.runtime.taskLaunchRecoveryStatus.query({ taskId }));
			} catch (error) {
				return errorToolResult("get_recovery_status", toErrorMessage(error));
			}
		},
	);

	server.registerTool(
		"get_diagnostics_artifact",
		{
			title: "Get diagnostics artifact URL",
			description:
				"Get the protected artifact URL for a task's complete diagnostics bundle. The bundle is fetched from the MCP server's /artifacts/diagnostics endpoint with the same scoped credential — it is never returned as MCP tool text. Requires record-scope authorization.",
			inputSchema: {
				projectId: z.string().min(1).describe("Project/workspace ID."),
				taskId: z.string().min(1).describe("Task ID."),
			},
		},
		async ({ projectId, taskId }) => {
			const params = new URLSearchParams({ projectId, taskId });
			return jsonToolResult({
				ok: true,
				artifactPath: `/artifacts/diagnostics?${params.toString()}`,
				note: "Fetch this path from the kanban MCP server origin with the record-scope bearer token. The response streams the full-fidelity bundle and carries X-Kanban-Diagnostics-Completeness.",
			});
		},
	);
}
