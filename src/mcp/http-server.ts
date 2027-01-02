// MCP-01: Kanban MCP Streamable HTTP service.
//
// Endpoints:
// - POST/GET/DELETE /mcp — MCP Streamable HTTP (stateless). Bearer token
//   selects the tool scope: the record token exposes only read-only tools,
//   the control token only mutation tools. A record-only credential can
//   never invoke a mutation tool because those tools are not registered on
//   the record-scoped server.
// - GET /artifacts/diagnostics?projectId=...&taskId=... — protected
//   artifact proxy for full-fidelity diagnostics. Requires a valid scoped
//   credential; the bundle streams from the Kanban runtime using the
//   service's own runtime credential and is never returned as MCP tool text.
// - GET /healthz — liveness/readiness probe (no credential material).
//
// The service holds no Kanban storage root, Docker socket, or host secret
// access beyond the narrow runtime API calls the tools make.

import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";

import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";

import { buildKanbanRuntimeUrl, getRuntimeFetch } from "../core/runtime-endpoint";
import { authenticateMcpRequest, type McpScopedCredentials } from "./auth";
import { createTrpcMcpRuntimeClientFactory, type McpRuntimeClientFactory } from "./runtime-client";
import { createKanbanMcpServer } from "./server";

export const MCP_ENDPOINT_PATH = "/mcp";
export const MCP_DIAGNOSTICS_ARTIFACT_PATH = "/artifacts/diagnostics";
export const MCP_HEALTH_PATH = "/healthz";

export interface KanbanMcpHttpServerOptions {
	credentials: McpScopedCredentials;
	/** Overridable for tests; production uses the tRPC runtime client factory. */
	clientFactory?: McpRuntimeClientFactory;
	/** Runtime origin override for the artifact proxy (defaults to the Kanban runtime endpoint). */
	runtimeOrigin?: string;
}

export interface KanbanMcpHttpServer {
	server: Server;
	readonly origin: string;
	listen: () => Promise<void>;
	close: () => Promise<void>;
}

function writeJson(response: ServerResponse, statusCode: number, payload: unknown): void {
	response.writeHead(statusCode, {
		"Content-Type": "application/json; charset=utf-8",
		"Cache-Control": "no-store",
	});
	response.end(JSON.stringify(payload));
}

function unauthorized(response: ServerResponse): void {
	response.writeHead(401, {
		"Content-Type": "application/json; charset=utf-8",
		"Cache-Control": "no-store",
		"WWW-Authenticate": "Bearer",
	});
	response.end(JSON.stringify({ error: "A valid scoped bearer token is required." }));
}

async function handleMcpRequest(
	request: IncomingMessage,
	response: ServerResponse,
	credentials: McpScopedCredentials,
	clientFactory: McpRuntimeClientFactory,
): Promise<void> {
	const scope = authenticateMcpRequest(request.headers.authorization, credentials);
	if (scope === null) {
		unauthorized(response);
		return;
	}
	// Stateless Streamable HTTP: a fresh server + transport per request.
	const mcpServer = createKanbanMcpServer({ scope, clientFactory });
	const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined });
	response.on("close", () => {
		void transport.close();
		void mcpServer.close();
	});
	await mcpServer.connect(transport);
	await transport.handleRequest(request, response);
}

async function handleDiagnosticsArtifact(
	request: IncomingMessage,
	response: ServerResponse,
	requestUrl: URL,
	credentials: McpScopedCredentials,
	runtimeOrigin: string,
): Promise<void> {
	const scope = authenticateMcpRequest(request.headers.authorization, credentials);
	if (scope === null) {
		unauthorized(response);
		return;
	}
	if (request.method !== "GET") {
		writeJson(response, 405, { error: "Only GET is supported for diagnostics artifacts." });
		return;
	}
	const projectId = requestUrl.searchParams.get("projectId")?.trim() ?? "";
	const taskId = requestUrl.searchParams.get("taskId")?.trim() ?? "";
	if (!projectId || !taskId) {
		writeJson(response, 400, { error: "projectId and taskId query parameters are required." });
		return;
	}
	const runtimeUrl = new URL(`${runtimeOrigin}/api/task-diagnostics/download`);
	runtimeUrl.searchParams.set("workspaceId", projectId);
	runtimeUrl.searchParams.set("taskId", taskId);
	try {
		const runtimeFetch = await getRuntimeFetch();
		const upstream = await runtimeFetch(runtimeUrl, { method: "GET" });
		const completeness = upstream.headers.get("x-kanban-diagnostics-completeness");
		response.writeHead(upstream.status, {
			"Content-Type": upstream.headers.get("content-type") ?? "application/octet-stream",
			"Cache-Control": "no-store",
			"Content-Disposition":
				upstream.headers.get("content-disposition") ?? `attachment; filename="task-${taskId}-diagnostics.json"`,
			...(completeness ? { "X-Kanban-Diagnostics-Completeness": completeness } : {}),
		});
		if (!upstream.body) {
			response.end();
			return;
		}
		const reader = upstream.body.getReader();
		while (true) {
			const { done, value } = await reader.read();
			if (done) {
				break;
			}
			response.write(value);
		}
		response.end();
	} catch (error) {
		if (!response.headersSent) {
			writeJson(response, 502, {
				error: `Kanban runtime diagnostics fetch failed: ${error instanceof Error ? error.message : String(error)}`,
			});
		} else {
			response.destroy();
		}
	}
}

export function createKanbanMcpHttpServer(
	options: KanbanMcpHttpServerOptions,
	bind: { host: string; port: number },
): KanbanMcpHttpServer {
	const clientFactory = options.clientFactory ?? createTrpcMcpRuntimeClientFactory();
	const runtimeOrigin = options.runtimeOrigin ?? buildKanbanRuntimeUrl("").replace(/\/$/, "");
	const server = createServer((request, response) => {
		void (async () => {
			const requestUrl = new URL(request.url ?? "/", "http://localhost");
			const pathname = requestUrl.pathname;
			if (pathname === MCP_HEALTH_PATH && request.method === "GET") {
				writeJson(response, 200, { ok: true, service: "kanban-mcp", scopes: ["record", "control"] });
				return;
			}
			if (pathname === MCP_ENDPOINT_PATH) {
				await handleMcpRequest(request, response, options.credentials, clientFactory);
				return;
			}
			if (pathname === MCP_DIAGNOSTICS_ARTIFACT_PATH) {
				await handleDiagnosticsArtifact(request, response, requestUrl, options.credentials, runtimeOrigin);
				return;
			}
			writeJson(response, 404, { error: "Not found" });
		})().catch((error) => {
			if (!response.headersSent) {
				writeJson(response, 500, { error: error instanceof Error ? error.message : String(error) });
			} else {
				response.destroy();
			}
		});
	});
	let origin = "";
	return {
		server,
		get origin() {
			return origin;
		},
		listen: async () => {
			await new Promise<void>((resolveListen, rejectListen) => {
				server.once("error", rejectListen);
				server.listen(bind.port, bind.host, () => resolveListen());
			});
			const address = server.address();
			const port = typeof address === "object" && address ? address.port : bind.port;
			origin = `http://${bind.host}:${port}`;
		},
		close: async () => {
			await new Promise<void>((resolveClose, rejectClose) => {
				server.close((error) => (error ? rejectClose(error) : resolveClose()));
			});
		},
	};
}
