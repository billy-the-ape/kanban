import { spawn } from "node:child_process";
import { resolve as resolvePath } from "node:path";

import { terminateProcessForTimeout } from "../server/process-termination";

const DEFAULT_TIMEOUT_MS = 60_000;
const MAX_OUTPUT_BYTES = 1024 * 1024;

export interface CliTaskClient {
	run: (args: readonly string[], cwd: string) => Promise<unknown>;
}

interface CliTaskClientOptions {
	entrypoint?: string;
	execArgv?: readonly string[];
	timeoutMs?: number;
}

function defaultEntrypoint(): string {
	const entrypoint = process.argv[1];
	if (!entrypoint) {
		throw new Error("Could not resolve the Kanban CLI entrypoint.");
	}
	return resolvePath(entrypoint);
}

function toErrorMessage(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
}

function isErrorPayload(payload: unknown): boolean {
	return typeof payload === "object" && payload !== null && "ok" in payload && payload.ok === false;
}

/**
 * Invoke the same Kanban CLI used by a human, rather than duplicating board
 * mutations in the MCP server. Arguments are passed as an argv array, never
 * through a shell, so task text cannot become shell syntax.
 */
export function createCliTaskClient(options: CliTaskClientOptions = {}): CliTaskClient {
	const entrypoint = options.entrypoint ?? defaultEntrypoint();
	const execArgv = options.execArgv ?? process.execArgv;
	const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;

	return {
		run: async (args, cwd) =>
			await new Promise<unknown>((resolve, reject) => {
				const child = spawn(process.execPath, [...execArgv, entrypoint, "task", ...args], {
					cwd,
					env: process.env,
					stdio: ["ignore", "pipe", "pipe"],
				});
				if (!child.stdout || !child.stderr) {
					reject(new Error("Kanban CLI did not expose stdout and stderr pipes."));
					return;
				}

				let stdout = "";
				let stderr = "";
				let outputOverflow = false;
				let timedOut = false;
				let settled = false;
				const appendOutput = (current: string, chunk: Buffer | string): string => {
					const next = current + String(chunk);
					if (next.length > MAX_OUTPUT_BYTES) {
						outputOverflow = true;
						terminateProcessForTimeout(child);
						return current;
					}
					return next;
				};
				child.stdout.on("data", (chunk: Buffer | string) => {
					stdout = appendOutput(stdout, chunk);
				});
				child.stderr.on("data", (chunk: Buffer | string) => {
					stderr = appendOutput(stderr, chunk);
				});

				const timeout = setTimeout(() => {
					timedOut = true;
					terminateProcessForTimeout(child);
				}, timeoutMs);
				child.on("error", (error) => {
					clearTimeout(timeout);
					if (!settled) {
						settled = true;
						reject(error);
					}
				});
				child.on("close", (code) => {
					clearTimeout(timeout);
					if (settled) {
						return;
					}
					settled = true;
					if (timedOut) {
						reject(new Error(`Kanban CLI task command timed out after ${timeoutMs} ms.`));
						return;
					}
					if (outputOverflow) {
						reject(new Error("Kanban CLI task command produced too much output."));
						return;
					}
					const exitCode = typeof code === "number" ? code : 1;
					let payload: unknown;
					try {
						payload = JSON.parse(stdout.trim()) as unknown;
					} catch (error) {
						const details = stderr.trim() || stdout.trim() || toErrorMessage(error);
						reject(new Error(`Kanban CLI task command did not return JSON: ${details}`));
						return;
					}
					if (exitCode !== 0 && !isErrorPayload(payload)) {
						reject(new Error(stderr.trim() || stdout.trim() || `Kanban CLI exited with code ${exitCode}.`));
						return;
					}
					resolve(payload);
				});
			}),
	};
}
