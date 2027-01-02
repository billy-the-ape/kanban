// MCP-01: `kanban mcp serve` — launch the Kanban MCP Streamable HTTP service.
//
// The service exposes two scoped virtual servers for ContextForge:
// - kanban-record  (read-only tools)
// - kanban-control (authorized mutation tools)
// Each is authenticated with its own bearer token.
//
// The listen address comes from KANBAN_MCP_HOST / KANBAN_MCP_PORT (the root
// CLI's --host/--port flags belong to the board runtime server and are not
// reused here); tokens come from flags or KANBAN_MCP_RECORD_TOKEN /
// KANBAN_MCP_CONTROL_TOKEN.

import { randomBytes } from "node:crypto";

import type { Command } from "commander";

import {
	createKanbanMcpHttpServer,
	MCP_DIAGNOSTICS_ARTIFACT_PATH,
	MCP_ENDPOINT_PATH,
	MCP_HEALTH_PATH,
} from "../mcp/http-server";

const DEFAULT_MCP_HOST = "127.0.0.1";
const DEFAULT_MCP_PORT = 3485;

function generateToken(): string {
	return randomBytes(32).toString("base64url");
}

function resolveToken(flagValue: string | undefined, envName: string): { token: string; generated: boolean } {
	const fromEnv = process.env[envName]?.trim();
	if (flagValue?.trim()) {
		return { token: flagValue.trim(), generated: false };
	}
	if (fromEnv) {
		return { token: fromEnv, generated: false };
	}
	return { token: generateToken(), generated: true };
}

function resolveListenAddress(): { host: string; port: number } {
	const host = process.env.KANBAN_MCP_HOST?.trim() || DEFAULT_MCP_HOST;
	const rawPort = process.env.KANBAN_MCP_PORT?.trim();
	const port = rawPort ? Number.parseInt(rawPort, 10) : DEFAULT_MCP_PORT;
	if (!Number.isFinite(port) || port < 1 || port > 65535) {
		throw new Error(`Invalid KANBAN_MCP_PORT value "${rawPort}". Expected an integer from 1-65535.`);
	}
	return { host, port };
}

export function registerMcpCommand(program: Command): void {
	const mcp = program.command("mcp").description("Kanban MCP server for ContextForge integration.");

	mcp.command("serve")
		.description("Serve kanban-record and kanban-control over authenticated Streamable HTTP.")
		.option(
			"--record-token <token>",
			"Record-scope bearer token (env: KANBAN_MCP_RECORD_TOKEN). Generated when omitted.",
		)
		.option(
			"--control-token <token>",
			"Control-scope bearer token (env: KANBAN_MCP_CONTROL_TOKEN). Generated when omitted.",
		)
		.addHelpText(
			"after",
			`\nListen address: KANBAN_MCP_HOST (default ${DEFAULT_MCP_HOST}), KANBAN_MCP_PORT (default ${DEFAULT_MCP_PORT}).\n`,
		)
		.action(async (options: { recordToken?: string; controlToken?: string }) => {
			const { host, port } = resolveListenAddress();
			const record = resolveToken(options.recordToken, "KANBAN_MCP_RECORD_TOKEN");
			const control = resolveToken(options.controlToken, "KANBAN_MCP_CONTROL_TOKEN");

			const service = createKanbanMcpHttpServer(
				{ credentials: { recordToken: record.token, controlToken: control.token } },
				{ host, port },
			);
			await service.listen();

			process.stderr.write(`Kanban MCP service listening on ${service.origin}\n`);
			process.stderr.write(`  MCP endpoint (Streamable HTTP): ${service.origin}${MCP_ENDPOINT_PATH}\n`);
			process.stderr.write(`  Health:                         ${service.origin}${MCP_HEALTH_PATH}\n`);
			process.stderr.write(
				`  Diagnostics artifact:           ${service.origin}${MCP_DIAGNOSTICS_ARTIFACT_PATH}?projectId=<id>&taskId=<id>\n`,
			);
			process.stderr.write(`  Register two ContextForge virtual servers:\n`);
			process.stderr.write(
				`    kanban-record  -> ${service.origin}${MCP_ENDPOINT_PATH} with Authorization: Bearer <record token>\n`,
			);
			process.stderr.write(
				`    kanban-control -> ${service.origin}${MCP_ENDPOINT_PATH} with Authorization: Bearer <control token>\n`,
			);
			if (record.generated) {
				process.stderr.write(`  Record token (generated, capture now): ${record.token}\n`);
			}
			if (control.generated) {
				process.stderr.write(`  Control token (generated, capture now): ${control.token}\n`);
			}
			process.stderr.write("Press Ctrl+C to stop.\n");

			// This is a long-running subcommand: block until a shutdown signal
			// so the CLI's post-command exit path does not terminate the
			// service, then close it cleanly.
			await new Promise<void>((resolve) => {
				process.once("SIGINT", resolve);
				process.once("SIGTERM", resolve);
			});
			await service.close();
		});
}
