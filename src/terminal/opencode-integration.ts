import { spawn } from "node:child_process";
import { mkdtemp, open, readFile, rm, stat } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { dirname, isAbsolute, join, resolve } from "node:path";

import { TRANSCRIPT_EXPORT_BYTE_LIMIT, TRANSCRIPT_EXPORT_TIMEOUT_MS } from "../core/api-contract";

/**
 * AA-O1: the single boundary where Kanban encodes OpenCode-specific facts.
 *
 * Everything here is pinned against a released OpenCode build (see
 * `OPENCODE_PINNED_VERSION`) and was verified against that build's own
 * `--help` output and runtime behaviour rather than reproduced from memory:
 *
 * - `opencode run --help` publishes `--session <id>` ("session id to
 *   continue"), so exact external-session resume is available and
 *   `--continue` ("continue the last session") is never acceptable for a
 *   Kanban card. Passing an unknown id fails with `Session not found`
 *   (exit 1) instead of silently starting another session.
 * - `opencode export <sessionID>` exits 1 with `Session not found` for an
 *   unknown id, and `opencode session list` prints the project's sessions,
 *   which gives Kanban a cheap project-scoped existence probe.
 * - `OPENCODE_CONFIG=<file>` is merged as an extra configuration source: the
 *   user's global and project configuration (providers, credentials, agents,
 *   MCP servers, instructions) keeps loading unchanged, so Kanban only adds
 *   an overlay instead of replacing it.
 * - In the pinned release the configuration key is `plugin` and an entry may
 *   be a local directory. The newer `plugins` key is reported as an
 *   unsupported setting, so the overlay writes `plugin` only.
 * - Model identity is `provider/model`; an unresolvable selector fails loudly
 *   with `ProviderModelNotFoundError`, which is why Kanban never guesses one.
 *
 * Keep new version-specific translation in this file so the OpenCode adapter
 * stays a thin policy layer.
 */

/** Release the plugin contract and launch flags below were verified against. */
export const OPENCODE_PINNED_VERSION = "1.19.6";

/** Oldest release whose `run`/TUI flags and plugin contract Kanban supports. */
export const OPENCODE_MINIMUM_VERSION: OpenCodeVersion = { major: 1, minor: 19, patch: 0 };

/** Kanban-owned overrides the user can set for an OpenCode launch. */
export const KANBAN_OPENCODE_MODEL_ENV = "KANBAN_OPENCODE_MODEL";
export const KANBAN_OPENCODE_SESSION_ID_ENV = "KANBAN_OPENCODE_SESSION_ID";

/**
 * Documented model selector shape: `provider/model`, where the model id itself
 * may contain slashes (OpenRouter publishes `openrouter/anthropic/claude-...`)
 * and colons (Ollama tags a model as `qwen2.5-coder:32b`), and a segment may
 * carry a `#variant` suffix. A bare word without a provider is rejected so an
 * unqualified value never reaches the CLI.
 */
const OPENCODE_MODEL_SELECTOR_PATTERN =
	/^[A-Za-z0-9._:+-]+(?:#[A-Za-z0-9._:+-]+)?(?:\/[A-Za-z0-9._:+-]+(?:#[A-Za-z0-9._:+-]+)?)+$/;
const OPENCODE_SESSION_ID_PATTERN = /^[A-Za-z0-9_-]{6,200}$/;

export interface OpenCodeVersion {
	major: number;
	minor: number;
	patch: number;
}

export type OpenCodeCompatibilityStatus = "supported" | "unknown" | "unsupported";

export interface OpenCodeCompatibility {
	status: OpenCodeCompatibilityStatus;
	version: OpenCodeVersion | null;
	/** Human-readable remediation for an unsupported release; null when fine. */
	remediation: string | null;
}

export type OpenCodeModelSource = "kanban-env" | "agent-config" | "none" | "invalid";

export interface OpenCodeModelSelection {
	/** `provider/model` to pass as `--model`, or null to defer to OpenCode. */
	model: string | null;
	source: OpenCodeModelSource;
	/** Config file the model came from, when it came from the user's config. */
	configPath: string | null;
	/** Set when the user asked for a model that Kanban could not honour. */
	warning: string | null;
}

export interface OpenCodeLaunchProbeOptions {
	cwd: string;
	env?: Record<string, string | undefined>;
	timeoutMs?: number;
}

function toSpawnEnv(env: Record<string, string | undefined> | undefined): NodeJS.ProcessEnv {
	if (!env) {
		return process.env;
	}
	const merged: NodeJS.ProcessEnv = { ...process.env };
	for (const [key, value] of Object.entries(env)) {
		if (typeof value === "string") {
			merged[key] = value;
		}
	}
	return merged;
}

interface FileCaptureResult {
	exitCode: number | null;
	/** Whole-file stdout, or `""` when the file was larger than `maxOutputBytes`
	 * (then `stdoutTruncated` is true): the file size is checked before it is read,
	 * so an oversized export is never partially returned as if it were a history. */
	stdout: string;
	stderr: string;
	timedOut: boolean;
	stdoutTruncated: boolean;
	failure: string | null;
}

/**
 * Runs one command with stdout redirected into a temporary file.
 *
 * A pipe is not usable for a session export: the pinned CLI writes the whole
 * session and exits, and the tail of that write is lost when the destination is
 * a pipe under backpressure (measured on 1.19.6: a 330 KB export arrives 190 KB
 * short on some reads, which parses as a corrupt history). A regular file has no
 * backpressure, so the bytes are all present once the process is gone. Output
 * stays bounded by `maxOutputBytes`, checked against the file size before it is
 * read, and the file is removed either way.
 */
async function captureToFile(
	binary: string,
	args: string[],
	options: { cwd: string; env?: Record<string, string | undefined>; timeoutMs: number; maxOutputBytes: number },
): Promise<FileCaptureResult> {
	let directory: string;
	try {
		directory = await mkdtemp(join(tmpdir(), "kanban-opencode-export-"));
	} catch (error) {
		return {
			exitCode: null,
			stdout: "",
			stderr: "",
			timedOut: false,
			stdoutTruncated: false,
			failure: error instanceof Error ? error.message : String(error),
		};
	}
	const outputPath = join(directory, "export.json");
	try {
		const handle = await open(outputPath, "w");
		const result = await new Promise<{
			exitCode: number | null;
			stderr: string;
			timedOut: boolean;
			failure: string | null;
		}>((resolve) => {
			let child: ReturnType<typeof spawn>;
			try {
				child = spawn(binary, args, {
					cwd: options.cwd,
					env: toSpawnEnv(options.env),
					stdio: ["ignore", handle.fd, "pipe"],
				});
			} catch (error) {
				void handle.close();
				resolve({
					exitCode: null,
					stderr: "",
					timedOut: false,
					failure: error instanceof Error ? error.message : String(error),
				});
				return;
			}
			let stderr = "";
			let timedOut = false;
			let settled = false;
			const timer = setTimeout(() => {
				timedOut = true;
				child.kill("SIGKILL");
			}, options.timeoutMs);
			const finish = (value: {
				exitCode: number | null;
				stderr: string;
				timedOut: boolean;
				failure: string | null;
			}): void => {
				if (settled) {
					return;
				}
				settled = true;
				clearTimeout(timer);
				void handle.close();
				resolve(value);
			};
			// Stderr stays a pipe because only a short failure line matters, and it
			// is drained so a chatty CLI cannot block on a full buffer.
			child.stderr?.on("data", (chunk: Buffer) => {
				if (stderr.length < 8192) {
					stderr += chunk.toString();
				}
			});
			child.on("error", (error: Error) => {
				finish({ exitCode: null, stderr, timedOut, failure: error.message });
			});
			child.on("close", (code) => {
				finish({ exitCode: timedOut ? null : code, stderr, timedOut, failure: null });
			});
		});
		if (result.failure !== null) {
			return { ...result, stdout: "", stdoutTruncated: false };
		}
		const size = (await stat(outputPath)).size;
		if (size > options.maxOutputBytes) {
			return { ...result, stdout: "", stdoutTruncated: true };
		}
		return { ...result, stdout: await readFile(outputPath, "utf8"), stdoutTruncated: false };
	} finally {
		await rm(directory, { recursive: true, force: true });
	}
}

interface SpawnCaptureResult {
	exitCode: number | null;
	stdout: string;
	stderr: string;
	timedOut: boolean;
	failure: string | null;
	/** True when stdout hit `maxOutputBytes` and stopped growing. */
	stdoutTruncated: boolean;
}

/**
 * Runs one short-lived OpenCode command and captures bounded output. Used for
 * version and session-existence probes, so a hung CLI must never pin the
 * launch path: the child is killed once `timeoutMs` elapses.
 */
interface CapturedStream {
	parts: Buffer[];
	bytes: number;
	truncated: boolean;
}

function appendChunk(target: CapturedStream, chunk: Buffer, maxOutputBytes: number): void {
	if (target.truncated) {
		return;
	}
	const remaining = maxOutputBytes - target.bytes;
	if (chunk.length >= remaining) {
		if (remaining > 0) {
			target.parts.push(chunk.subarray(0, remaining));
			target.bytes = maxOutputBytes;
		}
		target.truncated = true;
		return;
	}
	target.parts.push(chunk);
	target.bytes += chunk.length;
}

/**
 * Runs one short-lived OpenCode command and captures bounded output. Used for
 * version and session-existence probes, so a hung CLI must never pin the launch
 * path: the child is killed once `timeoutMs` elapses.
 *
 * The answer arrives with the output *streams*, not with the exit: an agent that
 * finished writing megabytes exits while the pipe is still draining, and Node
 * emits `close` first. Resolving there returns a document cut off mid-string,
 * which reads as a corrupt history, so both streams must reach end-of-file.
 */
function spawnCapture(
	binary: string,
	args: string[],
	options: { cwd: string; env?: Record<string, string | undefined>; timeoutMs: number; maxOutputBytes?: number },
): Promise<SpawnCaptureResult> {
	return new Promise((resolve) => {
		let child: ReturnType<typeof spawn>;
		try {
			child = spawn(binary, args, {
				cwd: options.cwd,
				env: toSpawnEnv(options.env),
				stdio: ["ignore", "pipe", "pipe"],
			});
		} catch (error) {
			resolve({
				exitCode: null,
				stdout: "",
				stderr: "",
				timedOut: false,
				stdoutTruncated: false,
				failure: error instanceof Error ? error.message : String(error),
			});
			return;
		}
		const stdout: CapturedStream = { parts: [], bytes: 0, truncated: false };
		const stderr: CapturedStream = { parts: [], bytes: 0, truncated: false };
		let timedOut = false;
		let settled = false;
		let closed = false;
		let exitCode: number | null = null;
		// A version probe needs kilobytes; a session export needs megabytes, and
		// stopping one mid-JSON would read as a corrupt history, so stopping is
		// reported instead of hidden.
		const maxOutputBytes = options.maxOutputBytes ?? 65536;
		const timer = setTimeout(() => {
			timedOut = true;
			child.kill("SIGKILL");
		}, options.timeoutMs);
		const decode = (stream: CapturedStream): string =>
			stream.parts.length === 0 ? "" : Buffer.concat(stream.parts).toString("utf8");
		const finish = (result: SpawnCaptureResult): void => {
			if (settled) {
				return;
			}
			settled = true;
			clearTimeout(timer);
			resolve(result);
		};
		// `close` only means the process is gone. A writer that outlives it - the
		// common case for a CLI that forks a server - keeps the pipe open, so the
		// captured text is only complete once both streams report end-of-file.
		let stdoutEnded = child.stdout === null;
		let stderrEnded = child.stderr === null;
		const settleWhenDrained = (): void => {
			if (!closed || !stdoutEnded || !stderrEnded) {
				return;
			}
			finish({
				exitCode: timedOut ? null : exitCode,
				stdout: decode(stdout),
				stderr: decode(stderr),
				timedOut,
				stdoutTruncated: stdout.truncated,
				failure: null,
			});
		};
		child.stdout?.on("data", (chunk: Buffer) => {
			appendChunk(stdout, chunk, maxOutputBytes);
		});
		child.stderr?.on("data", (chunk: Buffer) => {
			appendChunk(stderr, chunk, maxOutputBytes);
		});
		child.stdout?.on("end", () => {
			stdoutEnded = true;
			settleWhenDrained();
		});
		child.stderr?.on("end", () => {
			stderrEnded = true;
			settleWhenDrained();
		});
		child.on("error", (error: Error) => {
			finish({
				exitCode: null,
				stdout: decode(stdout),
				stderr: decode(stderr),
				timedOut,
				stdoutTruncated: stdout.truncated,
				failure: error.message,
			});
		});
		child.on("close", (code) => {
			closed = true;
			exitCode = code;
			settleWhenDrained();
		});
	});
}

/** Reads the first `1.2.3`-shaped token out of `opencode --version` output. */
export function parseOpenCodeVersion(raw: string | null | undefined): OpenCodeVersion | null {
	if (typeof raw !== "string") {
		return null;
	}
	const match = raw.match(/(\d+)\.(\d+)\.(\d+)/);
	if (!match) {
		return null;
	}
	return { major: Number(match[1]), minor: Number(match[2]), patch: Number(match[3]) };
}

export function formatOpenCodeVersion(version: OpenCodeVersion | null): string {
	if (!version) {
		return "unknown";
	}
	return `${version.major}.${version.minor}.${version.patch}`;
}

/**
 * An unreadable version is reported as `unknown` and allowed: Kanban must keep
 * the card visible with guidance instead of blocking a perfectly good CLI
 * because `--version` printed something unexpected. A detected release below
 * `OPENCODE_MINIMUM_VERSION` is blocked, because its flags and plugin
 * contract are the ones this module does not describe.
 */
export function isOpenCodeVersionSupported(version: OpenCodeVersion | null): boolean {
	if (!version) {
		return true;
	}
	const minimum = OPENCODE_MINIMUM_VERSION;
	if (version.major < minimum.major) {
		return false;
	}
	if (version.major > minimum.major) {
		return true;
	}
	if (version.minor < minimum.minor) {
		return false;
	}
	return true;
}

export function describeOpenCodeCompatibility(rawVersion: string | null | undefined): OpenCodeCompatibility {
	const version = parseOpenCodeVersion(rawVersion);
	if (!version) {
		return {
			status: "unknown",
			version: null,
			remediation: null,
		};
	}
	if (isOpenCodeVersionSupported(version)) {
		return { status: "supported", version, remediation: null };
	}
	return {
		status: "unsupported",
		version,
		remediation:
			`OpenCode ${formatOpenCodeVersion(version)} is too old for Kanban: upgrade to ` +
			`${OPENCODE_PINNED_VERSION} or newer (https://opencode.ai/docs/). Kanban needs the ` +
			`${formatOpenCodeVersion(OPENCODE_MINIMUM_VERSION)} launch flags and plugin contract.`,
	};
}

/** Asks the pinned CLI for its version; null means it could not be read. */
export async function probeOpenCodeVersion(
	binary: string,
	options: OpenCodeLaunchProbeOptions,
): Promise<OpenCodeVersion | null> {
	const trimmed = binary.trim();
	if (!trimmed) {
		return null;
	}
	const result = await spawnCapture(trimmed, ["--version"], {
		cwd: options.cwd,
		env: options.env,
		timeoutMs: options.timeoutMs ?? 5000,
	});
	return parseOpenCodeVersion(`${result.stdout} ${result.stderr}`);
}

/**
 * Exact external-session probe (AA-O1a). `opencode session list` is scoped to
 * the project the CLI is run from, which is exactly the scope Kanban wants: a
 * session id recorded by another workspace or task must not be resumed.
 * `null` means the probe itself failed, in which case the caller launches and
 * lets OpenCode reject an unknown id loudly.
 */
export async function verifyOpenCodeSession(
	sessionId: string,
	options: OpenCodeLaunchProbeOptions & { binary: string },
): Promise<boolean | null> {
	const trimmed = sessionId.trim();
	if (!isOpenCodeSessionSelector(trimmed)) {
		return false;
	}
	const binary = options.binary.trim();
	if (!binary) {
		return null;
	}
	const result = await spawnCapture(binary, ["session", "list"], {
		cwd: options.cwd,
		env: options.env,
		timeoutMs: options.timeoutMs ?? 10000,
	});
	if (result.failure !== null || result.timedOut || result.exitCode !== 0) {
		return null;
	}
	// The list output is human-readable columns, so the id is compared as a
	// whole field: a prefix of one session id must not match another session.
	return result.stdout.split(/\r?\n/).some((line) => line.split(/[\s,;|]+/).some((field) => field === trimmed));
}

// ── Persisted history export (AA-ACTIVITY) ─────────────────────────────────

export interface OpenCodeSessionExport {
	ok: boolean;
	/** `{ info, messages }` as the CLI printed it, or null when nothing readable came back. */
	payload: Record<string, unknown> | null;
	/** Why the export failed, in one line the transcript fallback can show. */
	error: string | null;
}

/**
 * Reads one session's persisted conversation through OpenCode's own documented
 * `export <sessionID>` command, so the transcript never parses terminal output.
 *
 * Verified against the pinned release (1.19.6):
 * - `opencode export --help` publishes the positional session id and prints
 *   `{ info, messages }` with each message carrying `info` plus its `parts`.
 * - `--pure` runs without external plugins, which matters here: the export must
 *   not load Kanban's own bridge and re-emit hook events for a read.
 * - The export is read from OpenCode's own store, so the same session exports
 *   byte-identically from two unrelated working directories (verified by
 *   exporting one worktree-owned session from `/tmp` and from that worktree).
 * - An unknown id exits 1 with `Session not found` rather than inventing one.
 */
/**
 * Escapes raw control characters that a JSON *string* carried verbatim.
 *
 * Real sessions hit this: an agent's tool result can hold terminal output, and
 * the pinned OpenCode export writes those bytes unescaped, so a strict parse
 * stops at that line and the whole history would be thrown away. Only bytes
 * inside a string are touched, so a pretty-printed export keeps its structure.
 */
export function escapeControlCharsInStrings(raw: string): string {
	let out = "";
	let inString = false;
	let isEscaped = false;
	for (const char of raw) {
		if (!inString) {
			if (char === '"') {
				inString = true;
			}
			out += char;
			continue;
		}
		if (isEscaped) {
			isEscaped = false;
			out += char;
			continue;
		}
		if (char === "\\") {
			isEscaped = true;
			out += char;
			continue;
		}
		if (char === '"') {
			inString = false;
			out += char;
			continue;
		}
		const code = char.charCodeAt(0);
		if (code < 0x20) {
			out +=
				code === 0x0a || code === 0x09 || code === 0x0d
					? `\\${code === 0x0a ? "n" : code === 0x09 ? "t" : "r"}`
					: `\\u${code.toString(16).padStart(4, "0")}`;
			continue;
		}
		out += char;
	}
	return out;
}

/**
 * Reads one `opencode export` document. The strict parse is tried first; a
 * second attempt with escaped control characters keeps a session readable that
 * would otherwise fall back to the terminal over one byte of terminal output.
 */
export function parseOpenCodeExportJson(raw: string): unknown {
	try {
		return JSON.parse(raw);
	} catch (strictError) {
		try {
			return JSON.parse(escapeControlCharsInStrings(raw));
		} catch {
			throw strictError instanceof Error ? strictError : new Error(String(strictError));
		}
	}
}

export async function exportOpenCodeSession(input: {
	sessionId: string;
	binary: string;
	cwd?: string | undefined;
	timeoutMs?: number | undefined;
	maxOutputBytes?: number | undefined;
	env?: Record<string, string | undefined> | undefined;
}): Promise<OpenCodeSessionExport> {
	const sessionId = input.sessionId.trim();
	const binary = input.binary.trim();
	if (!isOpenCodeSessionSelector(sessionId)) {
		return { ok: false, payload: null, error: `Not an OpenCode session id: ${sessionId}` };
	}
	if (!binary) {
		return { ok: false, payload: null, error: "OpenCode binary is not configured." };
	}
	const result = await captureToFile(binary, ["export", sessionId, "--pure"], {
		cwd: input.cwd ?? process.cwd(),
		env: input.env,
		timeoutMs: input.timeoutMs ?? TRANSCRIPT_EXPORT_TIMEOUT_MS,
		maxOutputBytes: input.maxOutputBytes ?? TRANSCRIPT_EXPORT_BYTE_LIMIT,
	});
	if (result.timedOut) {
		return { ok: false, payload: null, error: "opencode export timed out." };
	}
	if (result.stdoutTruncated) {
		return { ok: false, payload: null, error: "opencode export was larger than Kanban reads for one page." };
	}
	if (result.failure !== null) {
		return { ok: false, payload: null, error: result.failure };
	}
	if (result.exitCode !== 0) {
		const detail = `${result.stderr} ${result.stdout}`.trim().split("\n")[0] ?? "";
		return {
			ok: false,
			payload: null,
			error: detail.length > 0 ? detail : `opencode export exited ${result.exitCode}.`,
		};
	}
	try {
		const parsed: unknown = parseOpenCodeExportJson(result.stdout);
		if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
			return { ok: false, payload: null, error: "opencode export was not a JSON object." };
		}
		return { ok: true, payload: parsed as Record<string, unknown>, error: null };
	} catch (error) {
		return {
			ok: false,
			payload: null,
			error:
				error instanceof Error
					? `Could not read opencode export: ${error.message}`
					: "Could not read opencode export.",
		};
	}
}

// ── Configuration overlay ──────────────────────────────────────────────────

/**
 * A single external plugin is not a reason to touch the user's files: Kanban
 * writes its own overlay into the per-attempt directory and points
 * `OPENCODE_CONFIG` at it. The pinned release merges that file with the user's
 * global and project configuration instead of replacing them, and a local
 * plugin entry must be a directory containing an ES-module entry point.
 */
export interface OpenCodeConfigOverlay {
	/** Generated overlay file to publish as `OPENCODE_CONFIG`. */
	configPath: string;
	/** Absolute plugin directory handed to OpenCode's `plugin` setting. */
	pluginDirectory: string;
	/** Package manifest that makes the directory importable as a plugin. */
	manifestPath: string;
	/** Plugin entry point generated for this launch attempt. */
	entryPointPath: string;
}

/** Layout of the files Kanban generates for one launch attempt. */
export function getOpenCodeOverlayLayout(directory: string, overlayFileName = "opencode.json"): OpenCodeConfigOverlay {
	const pluginDirectory = join(directory, "plugin");
	return {
		configPath: join(directory, overlayFileName),
		pluginDirectory,
		manifestPath: join(pluginDirectory, "package.json"),
		entryPointPath: join(pluginDirectory, "index.js"),
	};
}

/**
 * Overlay content for the pinned release. `plugin` is the key that release
 * reads; the newer `plugins` key is dropped by it with an "unsupported
 * setting" diagnostic, so emitting only `plugin` keeps the bridge alive on the
 * supported range without fighting the newer schema.
 *
 * A user who exports `OPENCODE_CONFIG` themselves loses that file as a source
 * the moment Kanban repoints the variable, so the parsed content of their
 * configuration is carried into the overlay instead: every top-level key is
 * kept as written and their own plugin entries are kept ahead of the bridge.
 */
export function buildOpenCodeOverlayConfigContent(
	overlay: OpenCodeConfigOverlay,
	userConfig?: OpenCodeUserConfig | null,
): string {
	const pluginEntries = userConfig
		? [...userConfig.pluginEntries, overlay.pluginDirectory]
		: [overlay.pluginDirectory];
	return `${JSON.stringify(
		{
			$schema: "https://opencode.ai/config.json",
			...(userConfig ? userConfig.settings : {}),
			plugin: pluginEntries,
		},
		null,
		2,
	)}\n`;
}

/**
 * The part of a user's own `OPENCODE_CONFIG` Kanban has to carry into the
 * overlay once it repoints that variable for the launch.
 */
export interface OpenCodeUserConfig {
	/** Every top-level key the user configured except `plugin`, kept verbatim. */
	settings: Record<string, unknown>;
	/** The user's own plugin entries, with local paths made absolute. */
	pluginEntries: string[];
}

/**
 * Rewrites one `plugin` entry so it still resolves from the generated overlay.
 * A relative path is resolved against the directory the user's own file lives
 * in, because that is the file OpenCode would have resolved it from; anything
 * that is not a local path (a package name, a `file://` URL, an absolute path)
 * is already independent of location and stays as written.
 */
function resolveOpenCodePluginEntry(entry: string, configDirectory: string): string | null {
	const trimmed = entry.trim();
	if (!trimmed) {
		return null;
	}
	if (isAbsolute(trimmed) || trimmed.includes("://")) {
		return trimmed;
	}
	if (!trimmed.startsWith(".") && !trimmed.startsWith("~")) {
		// A bare name is a package or a scoped package, not a path.
		return trimmed;
	}
	const expanded = trimmed.startsWith("~") ? trimmed.replace(/^~(?=$|\/|\\)/, homedir()) : trimmed;
	return isAbsolute(expanded) ? expanded : resolve(configDirectory, expanded);
}

/**
 * Reads a user's `OPENCODE_CONFIG` far enough to merge it. Returns null when the
 * file is missing or Kanban cannot parse it, which the adapter treats as "do
 * not repoint the variable": the user's own configuration stays in force and
 * the launch says the bridge is inactive instead of silently discarding it.
 */
export function parseOpenCodeUserConfig(raw: string, configDirectory: string): OpenCodeUserConfig | null {
	let parsed: unknown;
	try {
		parsed = JSON.parse(stripJsonComments(raw));
	} catch {
		return null;
	}
	if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
		return null;
	}
	const settings: Record<string, unknown> = {};
	const pluginEntries: string[] = [];
	const rawPlugin = (parsed as { plugin?: unknown }).plugin;
	const userPlugins = Array.isArray(rawPlugin) ? rawPlugin : rawPlugin === undefined ? [] : [rawPlugin];
	for (const [key, value] of Object.entries(parsed as Record<string, unknown>)) {
		// `plugin` is rebuilt from the user's own entries plus Kanban's bridge, and
		// `$schema` describes the file Kanban generates, not the user's.
		if (key === "plugin" || key === "$schema") {
			continue;
		}
		settings[key] = value;
	}
	for (const entry of userPlugins) {
		// A non-string entry (an object form this release does not read) is
		// dropped: Kanban cannot merge a shape it cannot describe.
		if (typeof entry !== "string") {
			continue;
		}
		const resolved = resolveOpenCodePluginEntry(entry, configDirectory);
		if (resolved) {
			pluginEntries.push(resolved);
		}
	}
	return { settings, pluginEntries };
}

/**
 * Loads a user's `OPENCODE_CONFIG` for merging. A directory (some users export
 * the config *directory*) is not mergeable and reports as unreadable, because
 * Kanban cannot know which file in it OpenCode would have read.
 */
export async function readOpenCodeUserConfig(configPath: string): Promise<OpenCodeUserConfig | null> {
	try {
		const raw = await readFile(configPath, "utf8");
		return parseOpenCodeUserConfig(raw, dirname(configPath));
	} catch {
		return null;
	}
}

/**
 * The file a user's exported `OPENCODE_CONFIG` points at, or null when they did not
 * export one.
 *
 * A task launch arrives with no env of its own: `runtime-api.ts` starts terminal
 * sessions without an `env`, and the process environment is only merged later, when
 * the PTY is built. So this uses the same ambient fallback every other OpenCode
 * lookup uses, or an exported config would be invisible here and Kanban would
 * repoint the variable at its own overlay - silently dropping the user's providers,
 * agents and MCP servers, which is exactly what the merge exists to prevent.
 */
export function readOpenCodeUserConfigPath(env?: Record<string, string | undefined>): string | null {
	return readEnvValue(env, "OPENCODE_CONFIG");
}

/**
 * Manifest that turns the generated directory into an importable ES module.
 * `type: module` matters: the generated entry point uses `export default`.
 */
export function buildOpenCodePluginManifestContent(): string {
	return `${JSON.stringify(
		{
			name: "kanban-opencode-hooks",
			version: "0.0.0",
			private: true,
			type: "module",
			main: "./index.js",
			description: "Kanban launch-attempt bridge for OpenCode session events.",
		},
		null,
		2,
	)}\n`;
}

// ── Model identity ─────────────────────────────────────────────────────────

export function isOpenCodeModelSelector(value: string): boolean {
	const trimmed = value.trim();
	// A value that starts like a flag is rejected even though it is passed as a
	// separate argv element, so a bad config cannot smuggle an option in.
	if (trimmed.startsWith("-")) {
		return false;
	}
	return OPENCODE_MODEL_SELECTOR_PATTERN.test(trimmed);
}

export function isOpenCodeSessionSelector(value: string): boolean {
	return OPENCODE_SESSION_ID_PATTERN.test(value.trim());
}

function readEnvValue(env: Record<string, string | undefined> | undefined, key: string): string | null {
	const value = env ? env[key] : process.env[key];
	if (typeof value !== "string") {
		return null;
	}
	const trimmed = value.trim();
	return trimmed.length > 0 ? trimmed : null;
}

function getXdgConfigHome(env: Record<string, string | undefined> | undefined): string {
	const configured = readEnvValue(env, "XDG_CONFIG_HOME");
	if (configured) {
		return configured;
	}
	return join(homedir(), ".config");
}

/**
 * Directories OpenCode has used for its global file: the `opencode`
 * subdirectory the current docs publish, the XDG (or AppData) config directory
 * itself, and the legacy `~/.opencode` home directory. Listing all three keeps
 * a model the user selected in any supported location working, and says nothing
 * about credentials (which live in the auth store) or model catalogs (state).
 */
function getGlobalConfigDirectories(env: Record<string, string | undefined> | undefined): string[] {
	const roots: (string | null)[] =
		process.platform === "win32"
			? [readEnvValue(env, "APPDATA"), readEnvValue(env, "LOCALAPPDATA")]
			: [getXdgConfigHome(env)];
	const directories: string[] = [];
	for (const root of roots) {
		if (!root) {
			continue;
		}
		directories.push(join(root, "opencode"), root);
	}
	directories.push(join(homedir(), ".opencode"));
	return directories;
}

/**
 * OpenCode configuration files Kanban may read, ordered from lowest to highest
 * precedence. Only configuration is read: credentials live in OpenCode's auth
 * store and model catalogs live in its state directory, and neither is a
 * source of truth for which model a card should run (AA-O1a).
 */
export function getOpenCodeConfigPathCandidates(options: {
	cwd: string;
	env?: Record<string, string | undefined>;
}): string[] {
	const env = options.env;
	const configured = readEnvValue(env, "OPENCODE_CONFIG");
	// Callers walk this list from the end, so the last readable file wins. The
	// pinned release loads `OPENCODE_CONFIG` after its global files (confirmed with
	// `--print-logs`, which lists the global paths and then the overlay), so the
	// exported variable outranks them. It stays below the project files, which
	// already outrank everything else here.
	const candidates: string[] = [];
	for (const directory of getGlobalConfigDirectories(env)) {
		candidates.push(join(directory, "opencode.json"), join(directory, "opencode.jsonc"));
	}
	if (configured) {
		candidates.push(configured);
	}
	const project = options.cwd;
	candidates.push(
		join(project, "opencode.json"),
		join(project, "opencode.jsonc"),
		join(project, ".opencode", "opencode.json"),
		join(project, ".opencode", "opencode.jsonc"),
	);
	return candidates;
}

/** Locations shown in Settings so a user knows where to configure the model. */
export function getOpenCodeConfigLocationHints(options: {
	cwd: string;
	env?: Record<string, string | undefined>;
}): string[] {
	const directories = [...getGlobalConfigDirectories(options.env), join(options.cwd, ".opencode")];
	const hints = new Set<string>();
	for (const directory of directories) {
		hints.add(join(directory, "opencode.json"));
		hints.add(join(directory, "opencode.jsonc"));
	}
	return [...hints];
}

/** Removes `//` and block comments and trailing commas so JSONC parses. */
export function stripJsonComments(input: string): string {
	let result = "";
	let inString = false;
	let inLineComment = false;
	let inBlockComment = false;
	let quoteChar = "";
	for (let index = 0; index < input.length; index += 1) {
		const char = input[index];
		const next = index + 1 < input.length ? input[index + 1] : "";
		if (inLineComment) {
			if (char === "\n") {
				inLineComment = false;
				result += char;
			}
			continue;
		}
		if (inBlockComment) {
			if (char === "*" && next === "/") {
				inBlockComment = false;
				index += 1;
			}
			continue;
		}
		if (inString) {
			result += char;
			if (char === "\\") {
				const following = index + 1 < input.length ? input[index + 1] : "";
				result += following;
				index += 1;
				continue;
			}
			if (char === quoteChar) {
				inString = false;
			}
			continue;
		}
		if (char === '"' || char === "'") {
			inString = true;
			quoteChar = char;
			result += char;
			continue;
		}
		if (char === "/" && next === "/") {
			inLineComment = true;
			index += 1;
			continue;
		}
		if (char === "/" && next === "*") {
			inBlockComment = true;
			index += 1;
			continue;
		}
		result += char;
	}
	return result.replaceAll(/,(\s*[}\]])/g, "$1");
}

/**
 * Reads the `model` a user selected for themselves. That selection is the
 * user's explicit choice, so honouring it satisfies the explicit-model
 * requirement without Kanban guessing a hosted provider.
 */
export function extractOpenCodeModelFromConfig(raw: string): string | null {
	try {
		const parsed: unknown = JSON.parse(stripJsonComments(raw));
		if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
			return null;
		}
		const model = (parsed as { model?: unknown }).model;
		if (typeof model !== "string") {
			return null;
		}
		const trimmed = model.trim();
		return isOpenCodeModelSelector(trimmed) ? trimmed : null;
	} catch {
		return null;
	}
}

async function readModelFromConfigFile(filePath: string): Promise<string | null> {
	try {
		const raw = await readFile(filePath, "utf8");
		return extractOpenCodeModelFromConfig(raw);
	} catch {
		return null;
	}
}

/**
 * Explicit model resolution for OpenCode cards (AA-O1a).
 *
 * Order: an operator-set `KANBAN_OPENCODE_MODEL`, then the model the user
 * selected in their own OpenCode configuration, then nothing at all so
 * OpenCode applies its own default. Kanban never searches credential stores or
 * prefers a hosted provider: an unrequested cloud model would quietly bill a
 * different provider than the one the local-Qwen design assumes.
 */
export async function resolveOpenCodeModelSelection(options: {
	cwd: string;
	env?: Record<string, string | undefined>;
}): Promise<OpenCodeModelSelection> {
	const requested = readEnvValue(options.env, KANBAN_OPENCODE_MODEL_ENV);
	if (requested) {
		if (isOpenCodeModelSelector(requested)) {
			return { model: requested, source: "kanban-env", configPath: null, warning: null };
		}
		return {
			model: null,
			source: "invalid",
			configPath: null,
			warning:
				`${KANBAN_OPENCODE_MODEL_ENV}="${requested}" is not provider/model, so Kanban left the ` +
				"model to OpenCode instead of guessing one.",
		};
	}
	const candidates = getOpenCodeConfigPathCandidates(options);
	for (let index = candidates.length - 1; index >= 0; index -= 1) {
		const model = await readModelFromConfigFile(candidates[index]);
		if (model) {
			return { model, source: "agent-config", configPath: candidates[index], warning: null };
		}
	}
	return { model: null, source: "none", configPath: null, warning: null };
}
