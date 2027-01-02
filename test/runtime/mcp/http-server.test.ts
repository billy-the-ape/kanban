// MCP-01: Streamable HTTP protocol and authorization tests.
//
// These tests run the real MCP HTTP service and drive it with the SDK's
// StreamableHTTPClientTransport over real HTTP: discovery and invocation,
// scoped credential enforcement (record token cannot invoke mutation
// tools), health/readiness, and the protected diagnostics artifact proxy.

import { createServer } from "node:http";

import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { afterEach, describe, expect, it } from "vitest";

import {
	createKanbanMcpHttpServer,
	type KanbanMcpHttpServer,
	MCP_DIAGNOSTICS_ARTIFACT_PATH,
	MCP_ENDPOINT_PATH,
	MCP_HEALTH_PATH,
} from "../../../src/mcp/http-server";
import { createFakeRuntimeClientFactory } from "./fake-runtime-client";

const CREDENTIALS = { recordToken: "record-test-token", controlToken: "control-test-token" };
const PROJECT = { workspaceId: "ws-1", repoPath: "/repos/demo", name: "demo" };

let activeServers: KanbanMcpHttpServer[] = [];

afterEach(async () => {
	for (const service of activeServers) {
		await service.close();
	}
	activeServers = [];
});

async function startMcpService(runtimeOrigin?: string): Promise<string> {
	const { factory } = createFakeRuntimeClientFactory([PROJECT]);
	const service = createKanbanMcpHttpServer(
		{ credentials: CREDENTIALS, clientFactory: factory, runtimeOrigin },
		{ host: "127.0.0.1", port: 0 },
	);
	activeServers.push(service);
	await service.listen();
	return service.origin;
}

async function createClient(origin: string, token: string): Promise<Client> {
	const client = new Client({ name: "kanban-mcp-http-test-client", version: "1.0.0" });
	const transport = new StreamableHTTPClientTransport(new URL(`${origin}${MCP_ENDPOINT_PATH}`), {
		requestInit: { headers: { Authorization: `Bearer ${token}` } },
	});
	await client.connect(transport);
	return client;
}

function parseToolJson(result: unknown): Record<string, unknown> {
	const content = (result as { content?: Array<{ type?: string; text?: unknown }> }).content ?? [];
	const first = content[0];
	if (!first || first.type !== "text" || typeof first.text !== "string") {
		throw new Error("Expected a text tool result.");
	}
	return JSON.parse(first.text) as Record<string, unknown>;
}

describe("kanban MCP Streamable HTTP service", () => {
	it("serves a health/readiness probe without credential material", async () => {
		const origin = await startMcpService();
		const response = await fetch(`${origin}${MCP_HEALTH_PATH}`);
		expect(response.status).toBe(200);
		const body = (await response.json()) as Record<string, unknown>;
		expect(body.ok).toBe(true);
		expect(body.scopes).toEqual(["record", "control"]);
		expect(JSON.stringify(body)).not.toContain(CREDENTIALS.recordToken);
		expect(JSON.stringify(body)).not.toContain(CREDENTIALS.controlToken);
	});

	it("rejects missing and invalid bearer tokens", async () => {
		const origin = await startMcpService();
		const response = await fetch(`${origin}${MCP_ENDPOINT_PATH}`, {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: {} }),
		});
		expect(response.status).toBe(401);
		const badToken = await fetch(`${origin}${MCP_ENDPOINT_PATH}`, {
			method: "POST",
			headers: { "Content-Type": "application/json", Authorization: "Bearer wrong-token" },
			body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: {} }),
		});
		expect(badToken.status).toBe(401);
	});

	it("record credential can discover and invoke record tools but not mutation tools", async () => {
		const origin = await startMcpService();
		const client = await createClient(origin, CREDENTIALS.recordToken);
		try {
			const tools = await client.listTools();
			const names = tools.tools.map((tool) => tool.name);
			expect(names).toContain("search_tasks");
			expect(names).toContain("list_projects");
			expect(names).not.toContain("create_task");
			expect(names).not.toContain("delete_task");

			const listed = parseToolJson(await client.callTool({ name: "list_projects", arguments: {} }));
			expect(listed.ok).toBe(true);
			expect((listed.projects as unknown[]).length).toBe(1);

			const deniedCreate = await client.callTool({
				name: "create_task",
				arguments: { projectId: "ws-1", prompt: "x" },
			});
			expect(deniedCreate.isError).toBe(true);
			const deniedText = (deniedCreate as { content?: Array<{ text?: string }> }).content?.[0]?.text ?? "";
			expect(deniedText).toMatch(/not found/i);
			const deniedComplete = await client.callTool({
				name: "complete_task",
				arguments: { projectId: "ws-1", taskId: "task-1" },
			});
			expect(deniedComplete.isError).toBe(true);
		} finally {
			await client.close();
		}
	});

	it("control credential can discover and invoke mutation tools but not record tools", async () => {
		const origin = await startMcpService();
		const client = await createClient(origin, CREDENTIALS.controlToken);
		try {
			const tools = await client.listTools();
			const names = tools.tools.map((tool) => tool.name);
			expect(names).toContain("create_task");
			expect(names).toContain("start_task");
			expect(names).not.toContain("search_tasks");
			expect(names).not.toContain("list_projects");

			const deniedList = await client.callTool({ name: "list_projects", arguments: {} });
			expect(deniedList.isError).toBe(true);
			const deniedGet = await client.callTool({ name: "get_task", arguments: { taskId: "task-1" } });
			expect(deniedGet.isError).toBe(true);

			const created = parseToolJson(
				await client.callTool({
					name: "create_task",
					arguments: { projectId: "ws-1", prompt: "Write tests", title: "Tests" },
				}),
			);
			expect(created.ok).toBe(true);
		} finally {
			await client.close();
		}
	});

	it("protects the diagnostics artifact endpoint with scoped credentials", async () => {
		// Fake Kanban runtime serving the diagnostics download endpoint.
		const runtime = createServer((request, response) => {
			const url = new URL(request.url ?? "/", "http://localhost");
			if (url.pathname === "/api/task-diagnostics/download") {
				response.writeHead(200, {
					"Content-Type": "application/json",
					"X-Kanban-Diagnostics-Completeness": "complete",
				});
				response.end(
					JSON.stringify({ bundle: "full-diagnostics", workspaceId: url.searchParams.get("workspaceId") }),
				);
				return;
			}
			response.writeHead(404).end();
		});
		await new Promise<void>((resolve) => runtime.listen(0, "127.0.0.1", () => resolve()));
		const address = runtime.address();
		const runtimePort = typeof address === "object" && address ? address.port : 0;
		const runtimeOrigin = `http://127.0.0.1:${runtimePort}`;
		try {
			const origin = await startMcpService(runtimeOrigin);

			const unauthenticated = await fetch(`${origin}${MCP_DIAGNOSTICS_ARTIFACT_PATH}?projectId=ws-1&taskId=task-1`);
			expect(unauthenticated.status).toBe(401);

			const missingParams = await fetch(`${origin}${MCP_DIAGNOSTICS_ARTIFACT_PATH}`, {
				headers: { Authorization: `Bearer ${CREDENTIALS.recordToken}` },
			});
			expect(missingParams.status).toBe(400);

			const artifact = await fetch(`${origin}${MCP_DIAGNOSTICS_ARTIFACT_PATH}?projectId=ws-1&taskId=task-1`, {
				headers: { Authorization: `Bearer ${CREDENTIALS.recordToken}` },
			});
			expect(artifact.status).toBe(200);
			expect(artifact.headers.get("x-kanban-diagnostics-completeness")).toBe("complete");
			const body = (await artifact.json()) as Record<string, unknown>;
			expect(body.bundle).toBe("full-diagnostics");
			expect(body.workspaceId).toBe("ws-1");
		} finally {
			await new Promise<void>((resolve, reject) => runtime.close((error) => (error ? reject(error) : resolve())));
		}
	});
});
