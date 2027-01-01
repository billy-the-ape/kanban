// AUTOREV-04: direct process execution for the local auto-review worker.
//
// Launch the selected executable directly with argument arrays and bounded
// output; NEVER through a shell string. Enforce timeout, cancellation,
// bounded output, and cleanup in finally paths. The worker environment is
// scrubbed using an ALLOWLIST: only PATH, LANG, TMPDIR, and explicit safe
// overrides survive. GH_TOKEN, GITHUB_TOKEN, and all other ambient secrets
// are removed. Kanban alone retains GitHub credentials.
import { spawn } from "node:child_process";

import { AUTO_REVIEW_MAX_OUTPUT_BUFFER_BYTES, AUTO_REVIEW_WORKER_TIMEOUT_MS } from "./path-validation";

/**
 * Environment keys that must NEVER be passed to a reviewer worker.
 * Kanban alone retains GitHub credentials for diff/file reads and later
 * publication. The reviewer gets no GitHub token, shell access, or ability
 * to execute repository code.
 */
export const SCRUBBED_ENV_KEYS: ReadonlySet<string> = new Set([
	"GH_TOKEN",
	"GITHUB_TOKEN",
	"GH_ENTERPRISE_TOKEN",
	"GITHUB_API_TOKEN",
	"GIT_ASKPASS",
	"GIT_SSH_COMMAND",
	"GIT_SSH_KEY",
	"SSH_KEY",
	"SSH_AGENT_PID",
	"SSH_AUTH_SOCK",
]);

/**
 * Environment keys allowed through to the worker. This is an ALLOWLIST,
 * not a denylist — anything not listed is dropped. This prevents ambient
 * secrets (AWS keys, database URLs, etc.) and injection vectors
 * (NODE_OPTIONS, LD_PRELOAD, GIT_CONFIG_*) from reaching the reviewer.
 */
const ALLOWED_ENV_KEYS: ReadonlySet<string> = new Set([
	"PATH",
	"LANG",
	"LC_ALL",
	"TMPDIR",
	"TEMP",
	"TMP",
	"HOME",
	"USER",
	"LOGNAME",
	"SHELL",
	"TERM",
	"PI_CODING_AGENT_DIR",
]);

/**
 * Scrub the worker environment using an allowlist. Only explicitly allowed
 * variables and safe overrides survive. Both the ambient environment AND
 * overrides are filtered.
 */
export function scrubWorkerEnv(overrides: NodeJS.ProcessEnv = {}): NodeJS.ProcessEnv {
	const scrubbed: NodeJS.ProcessEnv = {};
	for (const key of ALLOWED_ENV_KEYS) {
		const value = process.env[key];
		if (value !== undefined) {
			scrubbed[key] = value;
		}
	}
	// Also apply safe overrides (e.g. HOME, PI_CODING_AGENT_DIR set by the
	// adapter). Overrides must themselves be in the allowlist or explicitly
	// safe keys.
	for (const [key, value] of Object.entries(overrides)) {
		if (ALLOWED_ENV_KEYS.has(key) || key === "HOME" || key === "PI_CODING_AGENT_DIR") {
			scrubbed[key] = value;
		}
	}
	return scrubbed;
}

export interface WorkerProcessResult {
	/** True when the process exited with code 0. */
	ok: boolean;
	/** Captured stdout (bounded). */
	stdout: string;
	/** Captured stderr (bounded). */
	stderr: string;
	/** Exit code, or null when killed by signal/timeout. */
	exitCode: number | null;
	/** True when the process was terminated by timeout. */
	timedOut: boolean;
	/** True when the process was terminated by cancellation. */
	cancelled: boolean;
	/** True when output exceeded the buffer bound. */
	bufferBound: boolean;
	/** True when the binary was not found (ENOENT). */
	missingBinary: boolean;
}

/**
 * Launch an executable directly with an argument array. Never through a
 * shell. Enforces timeout, cancellation, bounded output, and cleanup in
 * finally paths. Supports optional stdin input (for passing large prompts
 * without argv E2BIG limits).
 *
 * @param binary - The executable path or name (resolved via PATH).
 * @param args - Argument array (no shell interpolation).
 * @param options - Execution options.
 */
export async function launchWorkerProcess(
	binary: string,
	args: readonly string[],
	options: {
		cwd?: string;
		env?: NodeJS.ProcessEnv;
		timeoutMs?: number;
		maxBufferBytes?: number;
		signal?: AbortSignal;
		/** Optional stdin input (written to the child's stdin, then closed). */
		stdinInput?: string;
	} = {},
): Promise<WorkerProcessResult> {
	const timeoutMs = options.timeoutMs ?? AUTO_REVIEW_WORKER_TIMEOUT_MS;
	const maxBufferBytes = options.maxBufferBytes ?? AUTO_REVIEW_MAX_OUTPUT_BUFFER_BYTES;
	const env = options.env ? scrubWorkerEnv(options.env) : scrubWorkerEnv();

	let timedOut = false;
	let cancelled = false;
	let bufferBound = false;
	let missingBinary = false;

	return new Promise((resolve) => {
		let stdout = "";
		let stderr = "";
		let settled = false;

		const controller = new AbortController();
		const timeoutId = setTimeout(() => {
			timedOut = true;
			controller.abort();
		}, timeoutMs);

		const onCancel = () => {
			cancelled = true;
			controller.abort();
		};
		if (options.signal) {
			if (options.signal.aborted) {
				cancelled = true;
				controller.abort();
			} else {
				options.signal.addEventListener("abort", onCancel, { once: true });
			}
		}

		const child = spawn(binary, [...args], {
			cwd: options.cwd,
			env,
			stdio: ["pipe", "pipe", "pipe"],
			windowsHide: true,
		});

		const finish = (result: WorkerProcessResult) => {
			if (settled) return;
			settled = true;
			clearTimeout(timeoutId);
			if (options.signal) {
				options.signal.removeEventListener("abort", onCancel);
			}
			resolve(result);
		};

		child.stdout.on("data", (chunk: Buffer) => {
			if (Buffer.byteLength(stdout, "utf8") + chunk.length > maxBufferBytes) {
				bufferBound = true;
				child.kill("SIGKILL");
				return;
			}
			stdout += chunk.toString("utf8");
		});
		child.stderr.on("data", (chunk: Buffer) => {
			if (Buffer.byteLength(stderr, "utf8") + chunk.length > maxBufferBytes) {
				bufferBound = true;
				child.kill("SIGKILL");
				return;
			}
			stderr += chunk.toString("utf8");
		});

		child.on("error", (error: NodeJS.ErrnoException) => {
			if (error.code === "ENOENT") {
				missingBinary = true;
			}
			finish({
				ok: false,
				stdout: stdout.slice(0, maxBufferBytes),
				stderr: stderr.slice(0, maxBufferBytes) || error.message,
				exitCode: null,
				timedOut,
				cancelled,
				bufferBound,
				missingBinary,
			});
		});

		child.on("close", (code, _signal) => {
			finish({
				ok: code === 0 && !timedOut && !cancelled && !bufferBound,
				stdout: stdout.slice(0, maxBufferBytes),
				stderr: stderr.slice(0, maxBufferBytes),
				exitCode: code,
				timedOut,
				cancelled,
				bufferBound,
				missingBinary: false,
			});
		});

		// If the controller was already aborted before spawn (caller signal
		// pre-aborted, or timeout fired during setup), the abort event will
		// never refire and the listener below would never run. Check the
		// signal state after spawn and kill immediately.
		if (controller.signal.aborted) {
			child.kill("SIGKILL");
		}

		controller.signal.addEventListener("abort", () => {
			child.kill("SIGKILL");
		});

		// Attach an error handler on stdin BEFORE writing. If the child exits
		// early (bad flags, missing binary, timeout kill), the write hits a
		// closed pipe and Node emits EPIPE/ERR_STREAM_DESTROYED. Without a
		// listener this is an uncaught exception that can crash the server.
		child.stdin.on("error", () => undefined);

		// Write stdin input if provided, then close stdin.
		if (options.stdinInput !== undefined) {
			child.stdin.write(options.stdinInput);
		}
		child.stdin.end();
	});
}
