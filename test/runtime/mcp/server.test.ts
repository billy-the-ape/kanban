// MCP-01: protocol-level tests for the Kanban MCP adapter.
//
// These tests drive real MCP protocol discovery and invocation through
// linked in-memory transports against a fake runtime client boundary. They
// verify tool-scope separation (a record server cannot invoke mutation
// tools), bounded machine-readable results, pagination, structured errors,
// and a complete create -> start -> monitor -> inspect-outcome workflow.

import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { describe, expect, it } from "vitest";

import { createKanbanMcpServer } from "../../../src/mcp/server";
import { createFakeRuntimeClientFactory, type FakeProject } from "./fake-runtime-client";

const PROJECT: FakeProject = { workspaceId: "ws-1", repoPath: "/repos/demo", name: "demo" };

async function withConnectedClient<T>(
	scope: "record" | "control",
	fn: (client: Client, store: ReturnType<typeof createFakeRuntimeClientFactory>["store"]) => Promise<T>,
): Promise<T> {
	const { factory, store } = createFakeRuntimeClientFactory([PROJECT]);
	const server = createKanbanMcpServer({ scope, clientFactory: factory });
	const client = new Client({ name: "kanban-mcp-test-client", version: "1.0.0" });
	const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
	await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
	try {
		return await fn(client, store);
	} finally {
		await client.close();
		await server.close();
	}
}

function parseToolJson(result: unknown): Record<string, unknown> {
	const content = (result as { content?: Array<{ type?: string; text?: unknown }> }).content ?? [];
	const first = content[0];
	if (!first || first.type !== "text" || typeof first.text !== "string") {
		throw new Error("Expected a text tool result.");
	}
	return JSON.parse(first.text) as Record<string, unknown>;
}

describe("kanban-record scope", () => {
	it("exposes only read-only record tools", async () => {
		await withConnectedClient("record", async (client) => {
			const tools = await client.listTools();
			const names = tools.tools.map((tool) => tool.name).sort();
			expect(names).toEqual([
				"get_dependency_progress",
				"get_diagnostics_artifact",
				"get_project",
				"get_recent_activity",
				"get_recovery_status",
				"get_task",
				"list_projects",
				"search_tasks",
			]);
		});
	});

	it("denies mutation tools at the protocol level", async () => {
		await withConnectedClient("record", async (client) => {
			const deniedCreate = await client.callTool({
				name: "create_task",
				arguments: { projectId: "ws-1", prompt: "x" },
			});
			expect(deniedCreate.isError).toBe(true);
			const deniedText = (deniedCreate as { content?: Array<{ text?: string }> }).content?.[0]?.text ?? "";
			expect(deniedText).toMatch(/not found/i);
			const deniedDelete = await client.callTool({
				name: "delete_task",
				arguments: { projectId: "ws-1", taskId: "task-1" },
			});
			expect(deniedDelete.isError).toBe(true);
		});
	});

	it("returns bounded, paginated, machine-readable task search results", async () => {
		await withConnectedClient("record", async (client, store) => {
			// Seed three tasks directly in the fake store.
			for (let i = 1; i <= 3; i++) {
				store.tasks.set(`task-${i}`, {
					id: `task-${i}`,
					projectId: "ws-1",
					column: "backlog",
					title: `Task ${i}`,
					prompt: `prompt ${i}`,
					startInPlanMode: false,
					baseRef: "main",
					createdAt: store.now + i,
					updatedAt: store.now + i,
				});
			}
			const firstPage = parseToolJson(
				await client.callTool({ name: "search_tasks", arguments: { projectId: "ws-1", limit: 2 } }),
			);
			expect(firstPage.ok).toBe(true);
			expect((firstPage.tasks as unknown[]).length).toBe(2);
			expect(firstPage.nextCursor).toBe("2");
			expect(firstPage.total).toBe(3);
			const secondPage = parseToolJson(
				await client.callTool({
					name: "search_tasks",
					arguments: { projectId: "ws-1", limit: 2, cursor: "2" },
				}),
			);
			expect((secondPage.tasks as unknown[]).length).toBe(1);
			expect(secondPage.nextCursor).toBeNull();
		});
	});

	it("returns a protected artifact path instead of full diagnostics text", async () => {
		await withConnectedClient("record", async (client) => {
			const result = parseToolJson(
				await client.callTool({
					name: "get_diagnostics_artifact",
					arguments: { projectId: "ws-1", taskId: "task-1" },
				}),
			);
			expect(result.ok).toBe(true);
			expect(result.artifactPath).toBe("/artifacts/diagnostics?projectId=ws-1&taskId=task-1");
			// The tool text must not embed a diagnostics bundle.
			expect(JSON.stringify(result)).not.toContain("diagnostics bundle");
		});
	});

	it("reports task recovery status as read-only evidence", async () => {
		await withConnectedClient("record", async (client, store) => {
			store.tasks.set("task-1", {
				id: "task-1",
				projectId: "ws-1",
				column: "backlog",
				title: "Recover me",
				prompt: "original prompt",
				startInPlanMode: false,
				baseRef: "main",
				createdAt: store.now,
				updatedAt: store.now,
			});
			const result = parseToolJson(
				await client.callTool({
					name: "get_recovery_status",
					arguments: { projectId: "ws-1", taskId: "task-1" },
				}),
			);
			expect(result.ok).toBe(true);
			expect(result.recoverable).toBe(true);
			expect(result.neverLaunched).toBe(true);
			expect(result.prompt).toBe("original prompt");
		});
	});
});

describe("kanban-control scope", () => {
	it("exposes only mutation tools", async () => {
		await withConnectedClient("control", async (client) => {
			const tools = await client.listTools();
			const names = tools.tools.map((tool) => tool.name).sort();
			expect(names).toEqual([
				"complete_task",
				"create_and_start_task",
				"create_task",
				"delete_task",
				"discard_task",
				"link_dependency",
				"pause_task",
				"resume_task",
				"return_to_backlog",
				"send_task_message",
				"start_task",
				"unlink_dependency",
				"update_task",
			]);
		});
	});

	it("denies record tools at the protocol level", async () => {
		await withConnectedClient("control", async (client) => {
			const deniedList = await client.callTool({ name: "list_projects", arguments: {} });
			expect(deniedList.isError).toBe(true);
			const deniedSearch = await client.callTool({ name: "search_tasks", arguments: {} });
			expect(deniedSearch.isError).toBe(true);
		});
	});

	it("runs a complete create -> start -> monitor via record queries -> inspect outcome workflow", async () => {
		const { factory, store } = createFakeRuntimeClientFactory([PROJECT]);
		const controlServer = createKanbanMcpServer({ scope: "control", clientFactory: factory });
		const recordServer = createKanbanMcpServer({ scope: "record", clientFactory: factory });
		const controlClient = new Client({ name: "control-test-client", version: "1.0.0" });
		const recordClient = new Client({ name: "record-test-client", version: "1.0.0" });
		const [controlClientTransport, controlServerTransport] = InMemoryTransport.createLinkedPair();
		const [recordClientTransport, recordServerTransport] = InMemoryTransport.createLinkedPair();
		await Promise.all([
			controlServer.connect(controlServerTransport),
			controlClient.connect(controlClientTransport),
			recordServer.connect(recordServerTransport),
			recordClient.connect(recordClientTransport),
		]);
		try {
			// Create and start through the control surface.
			const created = parseToolJson(
				await controlClient.callTool({
					name: "create_and_start_task",
					arguments: { projectId: "ws-1", prompt: "Implement feature X", title: "Feature X" },
				}),
			);
			expect(created.ok).toBe(true);
			const task = created.task as { id: string; column: string };
			expect(task.column).toBe("in_progress");
			expect(store.sessions.get(task.id)?.state).toBe("running");

			// Monitor through the record surface: search and detail show live state.
			const found = parseToolJson(
				await recordClient.callTool({
					name: "search_tasks",
					arguments: { projectId: "ws-1", state: "in_progress" },
				}),
			);
			expect(found.ok).toBe(true);
			expect((found.tasks as Array<{ taskId: string }>).map((entry) => entry.taskId)).toContain(task.id);
			const detail = parseToolJson(
				await recordClient.callTool({
					name: "get_task",
					arguments: { projectId: "ws-1", taskId: task.id },
				}),
			);
			const record = detail.task as { state: string; session: { active: boolean } | null };
			expect(record.state).toBe("in_progress");
			expect(record.session?.active).toBe(true);

			// Pause and resume through control.
			const paused = parseToolJson(
				await controlClient.callTool({ name: "pause_task", arguments: { projectId: "ws-1", taskId: task.id } }),
			);
			expect(paused.ok).toBe(true);
			expect(store.sessions.get(task.id)?.state).toBe("paused");
			const resumed = parseToolJson(
				await controlClient.callTool({ name: "resume_task", arguments: { projectId: "ws-1", taskId: task.id } }),
			);
			expect(resumed.ok).toBe(true);
			expect(store.sessions.get(task.id)?.state).toBe("running");

			// Send a message (terminal agent -> paste semantics).
			const sent = parseToolJson(
				await controlClient.callTool({
					name: "send_task_message",
					arguments: { projectId: "ws-1", taskId: task.id, message: "please continue" },
				}),
			);
			expect(sent.ok).toBe(true);
			expect(store.messages).toContainEqual({ taskId: task.id, text: "please continue", method: "terminal-paste" });

			// Complete through control, then inspect the outcome through record.
			const completed = parseToolJson(
				await controlClient.callTool({ name: "complete_task", arguments: { projectId: "ws-1", taskId: task.id } }),
			);
			expect(completed.ok).toBe(true);
			expect(completed.moved).toBe(true);
			const outcome = parseToolJson(
				await recordClient.callTool({
					name: "get_task",
					arguments: { projectId: "ws-1", taskId: task.id, includeDetail: true },
				}),
			);
			const outcomeTask = outcome.task as { state: string; column: string; session: unknown };
			expect(outcomeTask.state).toBe("done");
			expect(outcomeTask.column).toBe("done");
			expect(outcomeTask.session).toBeNull();
		} finally {
			await controlClient.close();
			await recordClient.close();
			await controlServer.close();
			await recordServer.close();
		}
	});

	it("adapts partial updates while preserving omitted fields", async () => {
		await withConnectedClient("control", async (client, store) => {
			store.tasks.set("task-1", {
				id: "task-1",
				projectId: "ws-1",
				column: "backlog",
				title: "Original",
				prompt: "original prompt",
				startInPlanMode: false,
				baseRef: "main",
				createdAt: store.now,
				updatedAt: store.now,
			});
			const updated = parseToolJson(
				await client.callTool({
					name: "update_task",
					arguments: { projectId: "ws-1", taskId: "task-1", title: "Renamed" },
				}),
			);
			expect(updated.ok).toBe(true);
			const task = store.tasks.get("task-1");
			expect(task?.title).toBe("Renamed");
			expect(task?.prompt).toBe("original prompt");
			expect(task?.baseRef).toBe("main");
		});
	});

	it("links and unlinks dependencies", async () => {
		await withConnectedClient("control", async (client, store) => {
			for (const id of ["task-1", "task-2"]) {
				store.tasks.set(id, {
					id,
					projectId: "ws-1",
					column: "backlog",
					title: id,
					prompt: `prompt ${id}`,
					startInPlanMode: false,
					baseRef: "main",
					createdAt: store.now,
					updatedAt: store.now,
				});
			}
			const linked = parseToolJson(
				await client.callTool({
					name: "link_dependency",
					arguments: { projectId: "ws-1", taskId: "task-1", linkedTaskId: "task-2" },
				}),
			);
			expect(linked.added).toBe(true);
			const dependency = linked.dependency as { id: string };
			expect(store.dependencies.length).toBe(1);
			const unlinked = parseToolJson(
				await client.callTool({
					name: "unlink_dependency",
					arguments: { projectId: "ws-1", dependencyId: dependency.id },
				}),
			);
			expect(unlinked.removed).toBe(true);
			expect(store.dependencies.length).toBe(0);
		});
	});

	it("returns structured errors for unknown tasks", async () => {
		await withConnectedClient("control", async (client) => {
			const result = await client.callTool({
				name: "start_task",
				arguments: { projectId: "ws-1", taskId: "missing" },
			});
			expect(result.isError).toBe(true);
			const payload = parseToolJson(result);
			expect(payload.ok).toBe(false);
			expect(payload.error).toContain("missing");
		});
	});
});
