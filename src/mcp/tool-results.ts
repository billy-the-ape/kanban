// MCP-01: bounded, machine-readable tool results.
//
// Every tool returns compact JSON text. Full-fidelity diagnostics and
// multi-megabyte transcripts are NEVER returned as ordinary tool text;
// they are available only through the protected artifact endpoint.

import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";

import { getKanbanRuntimeOrigin } from "../core/runtime-endpoint";

export function jsonToolResult(payload: unknown): CallToolResult {
	return {
		content: [{ type: "text", text: JSON.stringify(payload, null, 2) }],
	};
}

/**
 * Backend responses carry an `ok` flag. Surface `ok: false` responses as
 * MCP error results so clients see structured failures without parsing
 * happy-path assumptions.
 */
export function backendJsonToolResult(payload: unknown): CallToolResult {
	if (typeof payload === "object" && payload !== null && (payload as { ok?: unknown }).ok === false) {
		return {
			content: [{ type: "text", text: JSON.stringify(payload, null, 2) }],
			isError: true,
		};
	}
	return jsonToolResult(payload);
}

export function errorToolResult(toolName: string, message: string): CallToolResult {
	return {
		content: [
			{
				type: "text",
				text: JSON.stringify(
					{
						ok: false,
						error: `Tool "${toolName}" at ${getKanbanRuntimeOrigin()} failed: ${message}`,
					},
					null,
					2,
				),
			},
		],
		isError: true,
	};
}

export function toErrorMessage(error: unknown): string {
	if (error instanceof Error && error.message.trim().length > 0) {
		return error.message;
	}
	return String(error);
}
