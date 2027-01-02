import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";

import { type CliTaskClient, createCliTaskClient } from "./cli-client";
import { loadKanbaniMcpSettings } from "./settings";

const projectPathSchema = z
	.string()
	.min(1)
	.optional()
	.describe("Optional Kanban workspace path. Defaults to the MCP server's working directory.");
const optionalBooleanSchema = z.boolean().optional();
const optionalStringSchema = z.string().min(1).optional();

interface KanbaniMcpServerOptions {
	cwd?: string;
	client?: CliTaskClient;
}

function toErrorMessage(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
}

function isErrorPayload(payload: unknown): boolean {
	return typeof payload === "object" && payload !== null && "ok" in payload && payload.ok === false;
}

interface McpToolResult {
	[key: string]: unknown;
	content: Array<{ type: "text"; text: string }>;
	isError?: boolean;
}

function toolResult(payload: unknown, isError = false): McpToolResult {
	return {
		content: [{ type: "text", text: JSON.stringify(payload, null, 2) }],
		...(isError ? { isError: true } : {}),
	};
}

function withProjectPath(args: string[], projectPath: string | undefined): string[] {
	return projectPath ? [...args, "--project-path", projectPath] : args;
}

/**
 * Expose the existing task CLI as MCP tools. The client is injectable so the
 * tool-to-argv mapping can be tested without starting a real Kanban runtime.
 */
export function createKanbaniMcpServer(options: KanbaniMcpServerOptions = {}): McpServer {
	const cwd = options.cwd ?? process.cwd();
	const client = options.client ?? createCliTaskClient();
	const server = new McpServer(
		{ name: "kanbani", version: "0.1.0" },
		{
			instructions:
				"Kanbani exposes Kanban task operations through the kanban task CLI. Use projectPath to select a workspace; omit it to use the server working directory.",
		},
	);

	const run = async (args: string[]): Promise<McpToolResult> => {
		try {
			const payload = await client.run(args, cwd);
			return toolResult(payload, isErrorPayload(payload));
		} catch (error) {
			return toolResult({ ok: false, error: toErrorMessage(error) }, true);
		}
	};

	server.registerTool(
		"list_tasks",
		{
			title: "List Kanban tasks",
			description: "List tasks and dependencies in a Kanban workspace.",
			inputSchema: {
				projectPath: projectPathSchema,
				column: z.enum(["backlog", "in_progress", "review", "done", "trash"]).optional(),
			},
		},
		async ({ projectPath, column }) => {
			const args = ["list", ...(column ? ["--column", column] : [])];
			return await run(withProjectPath(args, projectPath));
		},
	);

	server.registerTool(
		"create_task",
		{
			title: "Create Kanban task",
			description: "Create a task in the backlog using the Kanban task CLI.",
			inputSchema: {
				prompt: z.string().min(1).describe("Task prompt text."),
				title: optionalStringSchema,
				projectPath: projectPathSchema,
				baseRef: optionalStringSchema,
				startInPlanMode: optionalBooleanSchema,
				autoReviewEnabled: optionalBooleanSchema,
				autoReviewMode: z.enum(["commit", "pr"]).optional(),
			},
		},
		async ({ prompt, title, projectPath, baseRef, startInPlanMode, autoReviewEnabled, autoReviewMode }) => {
			const args = ["create", "--prompt", prompt];
			if (title) args.push("--title", title);
			if (baseRef) args.push("--base-ref", baseRef);
			if (startInPlanMode !== undefined) args.push("--start-in-plan-mode", String(startInPlanMode));
			if (autoReviewEnabled !== undefined) args.push("--auto-review-enabled", String(autoReviewEnabled));
			if (autoReviewMode) args.push("--auto-review-mode", autoReviewMode);
			return await run(withProjectPath(args, projectPath));
		},
	);

	server.registerTool(
		"update_task",
		{
			title: "Update Kanban task",
			description: "Update an existing Kanban task using the Kanban task CLI.",
			inputSchema: {
				taskId: z.string().min(1),
				title: optionalStringSchema,
				prompt: optionalStringSchema,
				projectPath: projectPathSchema,
				baseRef: optionalStringSchema,
				startInPlanMode: optionalBooleanSchema,
				autoReviewEnabled: optionalBooleanSchema,
				autoReviewMode: z.enum(["commit", "pr"]).optional(),
			},
		},
		async ({ taskId, title, prompt, projectPath, baseRef, startInPlanMode, autoReviewEnabled, autoReviewMode }) => {
			const args = ["update", "--task-id", taskId];
			if (title) args.push("--title", title);
			if (prompt) args.push("--prompt", prompt);
			if (baseRef) args.push("--base-ref", baseRef);
			if (startInPlanMode !== undefined) args.push("--start-in-plan-mode", String(startInPlanMode));
			if (autoReviewEnabled !== undefined) args.push("--auto-review-enabled", String(autoReviewEnabled));
			if (autoReviewMode) args.push("--auto-review-mode", autoReviewMode);
			return await run(withProjectPath(args, projectPath));
		},
	);

	server.registerTool(
		"link_tasks",
		{
			title: "Link Kanban tasks",
			description: "Link two tasks so one waits on the other.",
			inputSchema: {
				taskId: z.string().min(1),
				linkedTaskId: z.string().min(1),
				projectPath: projectPathSchema,
			},
		},
		async ({ taskId, linkedTaskId, projectPath }) => {
			return await run(
				withProjectPath(["link", "--task-id", taskId, "--linked-task-id", linkedTaskId], projectPath),
			);
		},
	);

	server.registerTool(
		"unlink_tasks",
		{
			title: "Unlink Kanban tasks",
			description: "Remove a task dependency by dependency ID.",
			inputSchema: {
				dependencyId: z.string().min(1),
				projectPath: projectPathSchema,
			},
		},
		async ({ dependencyId, projectPath }) => {
			return await run(withProjectPath(["unlink", "--dependency-id", dependencyId], projectPath));
		},
	);

	server.registerTool(
		"start_task",
		{
			title: "Start Kanban task",
			description: "Start a task session and move it to In Progress.",
			inputSchema: {
				taskId: z.string().min(1),
				projectPath: projectPathSchema,
			},
		},
		async ({ taskId, projectPath }) => {
			return await run(withProjectPath(["start", "--task-id", taskId], projectPath));
		},
	);

	return server;
}

export async function runKanbaniMcpServer(cwd = process.cwd()): Promise<void> {
	const settings = await loadKanbaniMcpSettings();
	if (!settings.enabled) {
		throw new Error("Kanbani MCP is disabled. Enable it in Kanban Settings → General, then restart MCP clients.");
	}
	const server = createKanbaniMcpServer({ cwd });
	await server.connect(new StdioServerTransport());
	process.stderr.write(`Kanbani MCP server running on stdio at ${cwd}\n`);
}
