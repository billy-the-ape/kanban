import { createTRPCProxyClient, httpBatchLink } from "@trpc/client";
import type { Command } from "commander";

import type {
	RecordActivityRequest,
	RecordDependencyProgressRequest,
	RecordTaskDetailRequest,
	RecordTaskSearchRequest,
} from "../core/record-contracts";
import { buildKanbanRuntimeUrl, getKanbanRuntimeOrigin, getRuntimeFetch } from "../core/runtime-endpoint";
import { resolveProjectInputPath } from "../projects/project-path";
import { loadWorkspaceContext } from "../state/workspace-state";
import type { RuntimeAppRouter } from "../trpc/app-router";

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

/**
 * Read-only workspace resolution: never registers the project.
 */
async function resolveWorkspaceReadOnly(
	projectPath: string | undefined,
	cwd: string,
): Promise<{ repoPath: string; workspaceId: string }> {
	const normalizedProjectPath = (projectPath ?? "").trim();
	const resolvedPath = normalizedProjectPath ? resolveProjectInputPath(normalizedProjectPath, cwd) : cwd;
	return await loadWorkspaceContext(resolvedPath, {
		autoCreateIfMissing: false,
	});
}

async function runRecordsCommand(handler: () => Promise<JsonRecord>): Promise<void> {
	try {
		printJson(await handler());
	} catch (error) {
		printJson({
			ok: false,
			error: `Records command failed at ${getKanbanRuntimeOrigin()}: ${toErrorMessage(error)}`,
		});
		process.exitCode = 1;
	}
}

export function registerRecordsCommand(program: Command): void {
	const records = program.command("records").description("Read-only project and task record queries.");

	// List all managed projects
	records
		.command("projects")
		.description("List all managed projects with compact summaries.")
		.action(async () => {
			await runRecordsCommand(async () => {
				const client = createRuntimeTrpcClient(null);
				return await client.records.listProjects.query();
			});
		});

	// Get project summary
	records
		.command("project")
		.description("Get a compact project summary.")
		.option("--project-id <id>", "Project/workspace ID.")
		.option("--project-path <path>", "Workspace path (alternative to --project-id).")
		.action(async (options: { projectId?: string; projectPath?: string }) => {
			await runRecordsCommand(async () => {
				let projectId = options.projectId;
				if (!projectId && options.projectPath) {
					const workspace = await resolveWorkspaceReadOnly(options.projectPath, process.cwd());
					projectId = workspace.workspaceId;
				}
				if (!projectId) {
					throw new Error("Either --project-id or --project-path is required.");
				}
				const client = createRuntimeTrpcClient(projectId);
				return await client.records.getProjectSummary.query({ projectId });
			});
		});

	// Search tasks
	records
		.command("tasks")
		.description("Search tasks across all projects.")
		.option("--query <text>", "Free-text search across title, prompt, and identifier.")
		.option("--project-id <id>", "Filter by project ID.")
		.option("--project-path <path>", "Workspace path (alternative to --project-id).")
		.option("--state <state>", "Filter by state: backlog | in_progress | paused | review | done | trash")
		.option("--limit <n>", "Maximum results (default: 20).", (val) => {
			const parsed = parseInt(val, 10);
			if (Number.isNaN(parsed)) {
				throw new Error("Invalid limit: must be a number.");
			}
			return parsed;
		})
		.option("--cursor <cursor>", "Pagination cursor from a previous response.")
		.action(
			async (options: {
				query?: string;
				projectId?: string;
				projectPath?: string;
				state?: string;
				limit?: number;
				cursor?: string;
			}) => {
				await runRecordsCommand(async () => {
					let projectId = options.projectId;
					if (!projectId && options.projectPath) {
						const workspace = await resolveWorkspaceReadOnly(options.projectPath, process.cwd());
						projectId = workspace.workspaceId;
					}
					const client = createRuntimeTrpcClient(projectId ?? null);
					const input: RecordTaskSearchRequest = {
						query: options.query,
						projectId,
						state: options.state as RecordTaskSearchRequest["state"],
						cursor: options.cursor,
						...(options.limit !== undefined ? { limit: options.limit } : {}),
					};
					return await client.records.searchTasks.query(input);
				});
			},
		);

	// Get task detail
	records
		.command("task")
		.description("Get detailed task record.")
		.requiredOption("--task-id <id>", "Task ID.")
		.option("--project-id <id>", "Project/workspace ID (optional, will search all projects).")
		.option("--project-path <path>", "Workspace path (alternative to --project-id).")
		.option("--detail", "Include detailed evidence (diagnostics, transcript preview).")
		.action(async (options: { taskId: string; projectId?: string; projectPath?: string; detail?: boolean }) => {
			await runRecordsCommand(async () => {
				let projectId = options.projectId;
				if (!projectId && options.projectPath) {
					const workspace = await resolveWorkspaceReadOnly(options.projectPath, process.cwd());
					projectId = workspace.workspaceId;
				}
				const client = createRuntimeTrpcClient(projectId ?? null);
				const input: RecordTaskDetailRequest = {
					taskId: options.taskId,
					projectId,
					includeDetail: options.detail ?? false,
				};
				return await client.records.getTaskDetail.query(input);
			});
		});

	// Get dependency progress
	records
		.command("dependencies")
		.description("Get dependency chain progress.")
		.option("--project-id <id>", "Project/workspace ID.")
		.option("--project-path <path>", "Workspace path (alternative to --project-id).")
		.option("--task-ids <ids>", "Comma-separated task IDs for milestone group progress.")
		.action(async (options: { projectId?: string; projectPath?: string; taskIds?: string }) => {
			await runRecordsCommand(async () => {
				let projectId = options.projectId;
				if (!projectId && options.projectPath) {
					const workspace = await resolveWorkspaceReadOnly(options.projectPath, process.cwd());
					projectId = workspace.workspaceId;
				}
				if (!projectId) {
					throw new Error("Either --project-id or --project-path is required.");
				}
				const client = createRuntimeTrpcClient(projectId);
				const input: RecordDependencyProgressRequest = {
					projectId,
					taskIds: options.taskIds ? options.taskIds.split(",").map((s) => s.trim()) : undefined,
				};
				return await client.records.getDependencyProgress.query(input);
			});
		});

	// Get recent activity
	records
		.command("activity")
		.description("Get paginated recent activity.")
		.option("--project-id <id>", "Filter by project ID.")
		.option("--project-path <path>", "Workspace path (alternative to --project-id).")
		.option("--task-id <id>", "Filter by task ID.")
		.option("--limit <n>", "Maximum results (default: 20).", (val) => {
			const parsed = parseInt(val, 10);
			if (Number.isNaN(parsed)) {
				throw new Error("Invalid limit: must be a number.");
			}
			return parsed;
		})
		.option("--cursor <cursor>", "Pagination cursor from a previous response.")
		.action(
			async (options: {
				projectId?: string;
				projectPath?: string;
				taskId?: string;
				limit?: number;
				cursor?: string;
			}) => {
				await runRecordsCommand(async () => {
					let projectId = options.projectId;
					if (!projectId && options.projectPath) {
						const workspace = await resolveWorkspaceReadOnly(options.projectPath, process.cwd());
						projectId = workspace.workspaceId;
					}
					const client = createRuntimeTrpcClient(projectId ?? null);
					const input: RecordActivityRequest = {
						projectId,
						taskId: options.taskId,
						cursor: options.cursor,
						...(options.limit !== undefined ? { limit: options.limit } : {}),
					};
					return await client.records.getRecentActivity.query(input);
				});
			},
		);
}
