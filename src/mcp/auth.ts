// MCP-01: scoped bearer authentication for the Kanban MCP HTTP service.
//
// Two independent scoped credentials:
// - record token: read-only tools (kanban-record)
// - control token: mutation tools (kanban-control)
//
// Comparison uses crypto.timingSafeEqual. Tokens are supplied by the
// operator (environment or CLI flags); the service never prints them after
// startup and never accepts a token from a request body.

import { timingSafeEqual } from "node:crypto";

import type { McpToolScope } from "./server";

export interface McpScopedCredentials {
	recordToken: string;
	controlToken: string;
}

function safeEqual(actual: string, expected: string): boolean {
	const actualBuffer = Buffer.from(actual, "utf8");
	const expectedBuffer = Buffer.from(expected, "utf8");
	if (actualBuffer.length !== expectedBuffer.length) {
		return false;
	}
	return timingSafeEqual(actualBuffer, expectedBuffer);
}

/**
 * Resolve the scope for an Authorization header value (`Bearer <token>`).
 * Returns null when the header is missing, malformed, or the token matches
 * neither scoped credential.
 */
export function authenticateMcpRequest(
	authorizationHeader: string | undefined,
	credentials: McpScopedCredentials,
): McpToolScope | null {
	if (!authorizationHeader) {
		return null;
	}
	const match = /^Bearer\s+(.+)$/.exec(authorizationHeader.trim());
	if (!match) {
		return null;
	}
	const token = match[1];
	if (safeEqual(token, credentials.recordToken)) {
		return "record";
	}
	if (safeEqual(token, credentials.controlToken)) {
		return "control";
	}
	return null;
}
