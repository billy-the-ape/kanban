// MCP-01: Kanban MCP server factory.
//
// Two strictly separated tool surfaces:
// - scope "record": read-only record tools only (kanban-record)
// - scope "control": authorized mutation tools only (kanban-control)
//
// A server instance is created per scope so a record-only credential can
// never invoke a mutation tool — the tools are not registered on that
// server at all (protocol-level enforcement, not UI visibility).

import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";

import { registerControlTools } from "./control-tools";
import { registerRecordTools } from "./record-tools";
import { createTrpcMcpRuntimeClientFactory, type McpRuntimeClientFactory } from "./runtime-client";

export type McpToolScope = "record" | "control";

export interface KanbanMcpServerOptions {
	scope: McpToolScope;
	/** Overridable for tests; production uses the tRPC runtime client factory. */
	clientFactory?: McpRuntimeClientFactory;
	name?: string;
	version?: string;
}

export function createKanbanMcpServer(options: KanbanMcpServerOptions): McpServer {
	const clientFactory = options.clientFactory ?? createTrpcMcpRuntimeClientFactory();
	const server = new McpServer({
		name: options.name ?? `kanban-${options.scope}`,
		version: options.version ?? "1.0.0",
	});
	if (options.scope === "record") {
		registerRecordTools(server, { clientFactory });
	} else {
		registerControlTools(server, { clientFactory });
	}
	return server;
}
