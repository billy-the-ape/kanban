// Mistral Vibe 3.2.9 session ownership and storage helpers.
//
// The Rust CLI accepts a full UUID with `--session-id` for a new session and
// `--resume UUID` for an exact resume. Its Python app server stores unified
// sessions below `<session_logging.save_dir>/unified/<uuid>`. Kanban supplies
// those settings per launch, leaving Vibe's own home, providers and credentials
// untouched. The legacy `session_*` layout is probed too so an older saved
// conversation cannot be mistaken for a missing one.
import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import type { Dirent } from "node:fs";
import { mkdir, readdir, readFile, stat } from "node:fs/promises";
import { join } from "node:path";

import { getRuntimeHomePath } from "../state/workspace-state";
import { toResourceScopeSegment } from "./agent-launch-helpers";

export const VIBE_SESSION_LOGGING_ENABLED_ENV = "VIBE_SESSION_LOGGING__ENABLED";
export const VIBE_SESSION_LOGGING_SAVE_DIR_ENV = "VIBE_SESSION_LOGGING__SAVE_DIR";
export const VIBE_SESSION_LOGGING_PREFIX_ENV = "VIBE_SESSION_LOGGING__SESSION_PREFIX";
export const VIBE_CWD_ENV = "VIBE_CWD";

/** Release whose CLI flags and session layout this adapter describes. */
export const VIBE_PINNED_VERSION = "3.2.9";
export interface VibeVersion {
	major: number;
	minor: number;
	patch: number;
}
export const VIBE_MINIMUM_VERSION: VibeVersion = { major: 3, minor: 2, patch: 9 };

export function parseVibeVersion(raw: string | null | undefined): VibeVersion | null {
	const match = raw?.match(/\b(\d+)\.(\d+)\.(\d+)\b/);
	if (!match) {
		return null;
	}
	return { major: Number(match[1]), minor: Number(match[2]), patch: Number(match[3]) };
}

export function isVibeVersionSupported(version: VibeVersion | null): boolean {
	if (!version) {
		// An unreadable version stays launchable, just like the other CLI
		// adapters; the eventual CLI error is more useful than a false block.
		return true;
	}
	const minimum = VIBE_MINIMUM_VERSION;
	if (version.major !== minimum.major) {
		return version.major > minimum.major;
	}
	if (version.minor !== minimum.minor) {
		return version.minor > minimum.minor;
	}
	return version.patch >= minimum.patch;
}

export function describeVibeCompatibility(version: VibeVersion | null): { remediation: string | null } {
	if (isVibeVersionSupported(version)) {
		return { remediation: null };
	}
	const found = version ? `${version.major}.${version.minor}.${version.patch}` : "unknown";
	return {
		remediation: `Mistral Vibe ${found} is too old for Kanban: upgrade to ${VIBE_PINNED_VERSION} or newer (https://github.com/mistralai/mistral-vibe). Kanban needs the ${VIBE_PINNED_VERSION} launch flags and session layout.`,
	};
}

function toProcessEnv(env: Record<string, string | undefined> | undefined): NodeJS.ProcessEnv {
	const merged: NodeJS.ProcessEnv = { ...process.env };
	for (const [key, value] of Object.entries(env ?? {})) {
		if (typeof value === "string") {
			merged[key] = value;
		}
	}
	return merged;
}

/** Ask the CLI for its version without a shell or a credential/config read. */
export async function probeVibeVersion(
	binary: string,
	options: { cwd: string; env?: Record<string, string | undefined>; timeoutMs?: number },
): Promise<VibeVersion | null> {
	const trimmed = binary.trim();
	if (!trimmed) {
		return null;
	}
	return await new Promise((resolve) => {
		try {
			execFile(
				trimmed,
				["--version"],
				{
					cwd: options.cwd,
					env: toProcessEnv(options.env),
					encoding: "utf8",
					timeout: options.timeoutMs ?? 5000,
					maxBuffer: 8192,
					windowsHide: true,
				},
				(error, stdout, stderr) => {
					resolve(error ? null : parseVibeVersion(`${stdout} ${stderr}`));
				},
			);
		} catch {
			resolve(null);
		}
	});
}

export interface VibeSessionScope {
	workspaceId: string;
	taskId: string;
}

const VIBE_SESSION_ID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export function normalizeVibeSessionId(value: string): string {
	return value.trim().toLowerCase();
}

export function isValidVibeSessionId(value: string): boolean {
	return VIBE_SESSION_ID_PATTERN.test(normalizeVibeSessionId(value));
}

export function createVibeSessionId(): string {
	return randomUUID();
}

/** A durable, task-scoped save directory, outside the tracked worktree. */
export function getVibeTaskSessionDir(scope: VibeSessionScope): string {
	return join(
		getRuntimeHomePath(),
		"vibe",
		"sessions",
		toResourceScopeSegment(scope.workspaceId),
		toResourceScopeSegment(scope.taskId),
	);
}

export async function ensureVibeSessionDir(directory: string): Promise<void> {
	await mkdir(directory, { recursive: true, mode: 0o700 });
}

function errorCode(error: unknown): string | null {
	if (typeof error !== "object" || error === null || !("code" in error)) {
		return null;
	}
	const code = (error as { code?: unknown }).code;
	return typeof code === "string" ? code : null;
}

function isMissingError(error: unknown): boolean {
	const code = errorCode(error);
	return code === "ENOENT" || code === "ENOTDIR";
}

function errorMessage(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
}

/** Only ENOENT/ENOTDIR prove absence; permission and I/O errors stay visible. */
async function pathExists(path: string): Promise<boolean> {
	try {
		await stat(path);
		return true;
	} catch (error) {
		if (isMissingError(error)) {
			return false;
		}
		throw new Error(`Could not inspect Vibe session path ${path}: ${errorMessage(error)}`);
	}
}

async function pathIsFile(path: string): Promise<boolean> {
	try {
		return (await stat(path)).isFile();
	} catch (error) {
		if (isMissingError(error)) {
			return false;
		}
		throw new Error(`Could not inspect Vibe session file ${path}: ${errorMessage(error)}`);
	}
}

async function unifiedSessionExists(root: string, sessionId: string): Promise<boolean> {
	const folder = join(root, "unified", sessionId);
	if (!(await pathExists(folder))) {
		return false;
	}
	// These are the two saved markers used by Vibe 3.2.9's runtime host. An
	// empty/unsaved folder is not safe to resume; Vibe may otherwise fall back
	// to a fresh conversation after a failed resume.
	return (await pathIsFile(join(folder, "CURRENT"))) || (await pathIsFile(join(folder, "target", "session.json")));
}

async function legacySessionExists(root: string, sessionId: string): Promise<boolean> {
	let entries: Dirent[];
	try {
		entries = await readdir(root, { withFileTypes: true });
	} catch (error) {
		if (isMissingError(error)) {
			return false;
		}
		throw new Error(`Could not list Vibe session directory ${root}: ${errorMessage(error)}`);
	}

	for (const entry of entries) {
		if (!entry.isDirectory() || !entry.name.startsWith("session_")) {
			continue;
		}
		const folder = join(root, entry.name);
		let text: string;
		try {
			text = await readFile(join(folder, "meta.json"), "utf8");
		} catch (error) {
			if (isMissingError(error)) {
				continue;
			}
			throw new Error(`Could not read Vibe session metadata in ${folder}: ${errorMessage(error)}`);
		}
		let metadata: unknown;
		try {
			metadata = JSON.parse(text);
		} catch {
			// A corrupt unrelated legacy session is not evidence about this id.
			continue;
		}
		if (typeof metadata !== "object" || metadata === null || Array.isArray(metadata)) {
			continue;
		}
		const storedId = (metadata as { session_id?: unknown }).session_id;
		if (typeof storedId === "string" && normalizeVibeSessionId(storedId) === sessionId) {
			return await pathIsFile(join(folder, "messages.jsonl"));
		}
	}
	return false;
}

/**
 * Prove that the exact UUID has a resumable saved record in Kanban's save
 * directory. False is only a proven absence; unreadable records fail closed.
 */
export async function vibeSessionExists(root: string, sessionId: string): Promise<boolean> {
	const normalized = normalizeVibeSessionId(sessionId);
	if (!isValidVibeSessionId(normalized)) {
		return false;
	}
	return (await unifiedSessionExists(root, normalized)) || (await legacySessionExists(root, normalized));
}
