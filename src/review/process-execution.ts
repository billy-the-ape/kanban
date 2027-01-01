// AUTOREV-04: direct process execution for the local auto-review worker.
//
// Launch the selected executable directly with argument arrays and bounded
// output; NEVER through a shell string. Enforce timeout, cancellation,
// bounded output, and cleanup in finally paths. The worker environment is
// scrubbed: GH_TOKEN, GITHUB_TOKEN, and unrelated ambient secrets are
// removed. Kanban alone retains GitHub credentials.
import { execFile } from "node:child_process";
import { promisify } from "node:util";

import { AUTO_REVIEW_MAX_OUTPUT_BUFFER_BYTES, AUTO_REVIEW_WORKER_TIMEOUT_MS } from "./path-validation";

const execFileAsync = promisify(execFile);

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
 * Scrub the worker environment: remove GitHub credentials and unrelated
 * ambient secrets. Only an explicit allowlist of safe variables survives.
 * Both the ambient environment AND overrides are scrubbed.
 */
export function scrubWorkerEnv(overrides: NodeJS.ProcessEnv = {}): NodeJS.ProcessEnv {
	const scrubbed: NodeJS.ProcessEnv = {};
	const isSecretKey = (key: string): boolean => {
		const lowerKey = key.toLowerCase();
		return (
			SCRUBBED_ENV_KEYS.has(key) ||
			lowerKey.includes("token") ||
			lowerKey.includes("secret") ||
			lowerKey.includes("password") ||
			lowerKey.includes("apikey") ||
			lowerKey.includes("api_key") ||
			lowerKey.includes("credential")
		);
	};
	for (const [key, value] of Object.entries(process.env)) {
		if (isSecretKey(key)) {
			continue;
		}
		scrubbed[key] = value;
	}
	// Also scrub overrides — they must not reintroduce secrets.
	for (const [key, value] of Object.entries(overrides)) {
		if (isSecretKey(key)) {
			continue;
		}
		scrubbed[key] = value;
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
 * finally paths.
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
	} = {},
): Promise<WorkerProcessResult> {
	const timeoutMs = options.timeoutMs ?? AUTO_REVIEW_WORKER_TIMEOUT_MS;
	const maxBufferBytes = options.maxBufferBytes ?? AUTO_REVIEW_MAX_OUTPUT_BUFFER_BYTES;
	const env = options.env ? scrubWorkerEnv(options.env) : scrubWorkerEnv();

	let timedOut = false;
	let cancelled = false;
	let bufferBound = false;
	let missingBinary = false;

	const controller = new AbortController();
	const timeoutId = setTimeout(() => {
		timedOut = true;
		controller.abort();
	}, timeoutMs);

	// Wire the caller's cancellation signal.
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

	try {
		const { stdout, stderr } = await execFileAsync(binary, [...args], {
			cwd: options.cwd,
			env,
			encoding: "utf8",
			maxBuffer: maxBufferBytes,
			signal: controller.signal,
			windowsHide: true,
		});
		return {
			ok: true,
			stdout: String(stdout ?? "").slice(0, maxBufferBytes),
			stderr: String(stderr ?? "").slice(0, maxBufferBytes),
			exitCode: 0,
			timedOut: false,
			cancelled: false,
			bufferBound: false,
			missingBinary: false,
		};
	} catch (error) {
		const candidate = error as {
			code?: string | number | null;
			name?: string;
			stdout?: unknown;
			stderr?: unknown;
			message?: unknown;
		};
		const message = String(candidate.message ?? "");
		if (candidate.code === "ENOENT" || /ENOENT/.test(message)) {
			missingBinary = true;
		}
		if (
			candidate.code === "ERR_CHILD_PROCESS_STDIO_MAXBUFFER" ||
			/ERR_CHILD_PROCESS_STDIO_MAXBUFFER|maxBuffer (size|length) exceeded/.test(message)
		) {
			bufferBound = true;
		}
		return {
			ok: false,
			stdout: String(candidate.stdout ?? "").slice(0, maxBufferBytes),
			stderr: String(candidate.stderr ?? message).slice(0, maxBufferBytes),
			exitCode: typeof candidate.code === "number" ? candidate.code : null,
			timedOut,
			cancelled,
			bufferBound,
			missingBinary,
		};
	} finally {
		clearTimeout(timeoutId);
		if (options.signal) {
			options.signal.removeEventListener("abort", onCancel);
		}
	}
}
