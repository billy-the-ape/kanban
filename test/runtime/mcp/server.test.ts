import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { describe, expect, it } from "vitest";

import type { CliTaskClient } from "../../../src/mcp/cli-client";
import { createKanbaniMcpServer } from "../../../src/mcp/server";

async function withMcpClient(client: CliTaskClient, run: (mcpClient: Client) => Promise<void>): Promise<void> {
	const server = createKanbaniMcpServer({ cwd: "/workspace", client });
	const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
	const mcpClient = new Client({ name: "kanbani-test", version: "1.0.0" });
	await server.connect(serverTransport);
	await mcpClient.connect(clientTransport);
	try {
		await run(mcpClient);
	} finally {
		await mcpClient.close();
		await server.close();
	}
}

describe("Kanbani MCP server", () => {
	it("registers the task CLI tools", async () => {
		const client: CliTaskClient = {
			run: async () => ({ ok: true }),
		};
		await withMcpClient(client, async (mcpClient) => {
			const result = await mcpClient.listTools();
			expect(result.tools.map((tool) => tool.name)).toEqual([
				"list_tasks",
				"create_task",
				"update_task",
				"link_tasks",
				"unlink_tasks",
				"start_task",
			]);
		});
	});

	it("maps tool input to safe CLI argv and preserves the workspace", async () => {
		const calls: Array<{ args: readonly string[]; cwd: string }> = [];
		const client: CliTaskClient = {
			run: async (args, cwd) => {
				calls.push({ args, cwd });
				return { ok: true };
			},
		};
		await withMcpClient(client, async (mcpClient) => {
			await mcpClient.callTool({
				name: "create_task",
				arguments: {
					prompt: "Implement the feature",
					title: "Feature",
					projectPath: "/repo",
					startInPlanMode: false,
					autoReviewEnabled: true,
					autoReviewMode: "pr",
				},
			});
		});
		expect(calls).toEqual([
			{
				args: [
					"create",
					"--prompt",
					"Implement the feature",
					"--title",
					"Feature",
					"--start-in-plan-mode",
					"false",
					"--auto-review-enabled",
					"true",
					"--auto-review-mode",
					"pr",
					"--project-path",
					"/repo",
				],
				cwd: "/workspace",
			},
		]);
	});

	it("marks structured CLI failures as MCP tool errors", async () => {
		const client: CliTaskClient = {
			run: async () => ({ ok: false, error: "task not found" }),
		};
		await withMcpClient(client, async (mcpClient) => {
			const result = await mcpClient.callTool({
				name: "start_task",
				arguments: { taskId: "missing" },
			});
			expect(result.isError).toBe(true);
			expect(JSON.stringify(result.content)).toContain("task not found");
		});
	});
});
