// AA-ACTIVITY: resolves the exact Mistral Vibe session a task card is bound to.
//
// Kanban launches Vibe with a durable, task-scoped save directory
// (`getVibeTaskSessionDir`) and pins the session UUID through `--session-id` /
// `--resume`. The transcript reader must resolve that exact UUID — never the
// newest session in Vibe's home, never another task's directory, and never an
// unrelated Vibe home. Two on-disk layouts are recognized:
//
// - **Unified** (Vibe 3.2.9+ Python app server): `unified/<uuid>/` holds
//   `CURRENT` (pointer to the active generation), `meta.json` (session
//   metadata), `generations/<n>/` (checkpoint + manifest + journal segments).
// - **Legacy** (`session_*` prefix): `session_<something>/` holds `meta.json`
//   (with `session_id`) and `messages.jsonl` (append-only JSONL history).
//
// The resolver only reads; it never resumes, spawns, or mutates Vibe files.
import type { Dirent } from "node:fs";
import { readdir, readFile, realpath, stat } from "node:fs/promises";
import { isAbsolute, join, relative, sep } from "node:path";

import {
	getVibeTaskSessionDir,
	isValidVibeSessionId,
	normalizeVibeSessionId,
	type VibeSessionScope,
} from "../terminal/vibe-session-options";

export type VibeSessionLayout = "unified" | "legacy";

export interface VibeResolvedSession {
	/** The exact session UUID this task is bound to. */
	sessionId: string;
	/** Which on-disk layout the session uses. */
	layout: VibeSessionLayout;
	/** Absolute path to the session root directory. */
	rootDir: string;
	/** Unified: path to the active generation directory. */
	generationDir?: string;
	/** Unified: path to the recovery journal JSONL (may be multiple segments). */
	journalFiles?: string[];
	/** Legacy: path to messages.jsonl. */
	messagesFile?: string;
	/** Legacy: parsed meta.json content. */
	meta?: Record<string, unknown>;
	/** Unified: parsed meta.json content. */
	unifiedMeta?: Record<string, unknown>;
}

export interface VibeResolveResult {
	ok: boolean;
	session?: VibeResolvedSession;
	/** Precise reason when the exact session is missing, unreadable, or unsupported. */
	reason?: string;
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

async function readJsonFile(path: string): Promise<Record<string, unknown> | null> {
	try {
		const text = await readFile(path, "utf8");
		const parsed: unknown = JSON.parse(text);
		if (parsed !== null && typeof parsed === "object" && !Array.isArray(parsed)) {
			return parsed as Record<string, unknown>;
		}
		return null;
	} catch {
		return null;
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

/** True when `path` realpaths to a location inside `rootDir`'s realpath. */
async function realpathInside(rootDir: string, path: string): Promise<boolean> {
	const [realRoot, realPath] = await Promise.all([realpath(rootDir), realpath(path)]);
	const rel = relative(realRoot, realPath);
	return rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel);
}

/**
 * True when `path` is an existing `.jsonl` file whose realpath stays inside
 * `rootDir`. Session files are agent-writable, so they are never trusted
 * without this containment check; realpath also blocks escapes through
 * symlinks.
 */
async function pathIsJsonlFileInside(rootDir: string, path: string): Promise<boolean> {
	if (!path.endsWith(".jsonl")) {
		return false;
	}
	try {
		if (!(await realpathInside(rootDir, path))) {
			return false;
		}
		return (await stat(path)).isFile();
	} catch (error) {
		if (isMissingError(error)) {
			return false;
		}
		throw new Error(`Could not inspect Vibe session file ${path}: ${errorMessage(error)}`);
	}
}

/**
 * Numeric-aware ordering for segment names: digit strings of any length
 * compare by value (via BigInt, so padded and unpadded ids both order
 * correctly); anything else compares lexicographically.
 */
function compareSegmentNames(a: string, b: string): number {
	if (/^\d+$/.test(a) && /^\d+$/.test(b)) {
		const bigA = BigInt(a);
		const bigB = BigInt(b);
		return bigA < bigB ? -1 : bigA > bigB ? 1 : 0;
	}
	return a < b ? -1 : a > b ? 1 : 0;
}

/**
 * Resolves the unified layout: `unified/<uuid>/` with CURRENT + generations.
 */
async function resolveUnifiedSession(rootDir: string, sessionId: string): Promise<VibeResolvedSession | null> {
	const unifiedRoot = join(rootDir, "unified", sessionId);
	if (!(await pathExists(unifiedRoot))) {
		return null;
	}

	// CURRENT points to the active generation.
	const currentPath = join(unifiedRoot, "CURRENT");
	let current: Record<string, unknown> | null = null;
	if (await pathIsFile(currentPath)) {
		current = await readJsonFile(currentPath);
	}

	// meta.json holds session-level metadata (model, tokens, etc).
	const metaPath = join(unifiedRoot, "meta.json");
	const unifiedMeta = (await pathIsFile(metaPath)) ? await readJsonFile(metaPath) : null;

	// Determine the generation directory from CURRENT, falling back to scanning.
	let generationDir: string | null = null;
	let journalFiles: string[] = [];

	// CURRENT is agent-writable: only a plain numeric generation id is honored,
	// so a crafted value cannot escape generations/ through path segments.
	if (current && typeof current.generation === "string" && /^\d+$/.test(current.generation)) {
		const candidate = join(unifiedRoot, "generations", current.generation);
		if (await pathExists(candidate)) {
			generationDir = candidate;
		}
	}

	// Fallback: scan generations/ for the highest-numbered one.
	if (!generationDir) {
		const generationsRoot = join(unifiedRoot, "generations");
		if (await pathExists(generationsRoot)) {
			try {
				const entries = await readdir(generationsRoot, { withFileTypes: true });
				const dirs = entries
					.filter((e) => e.isDirectory() && /^\d+$/.test(e.name))
					.map((e) => e.name)
					.sort(compareSegmentNames);
				if (dirs.length > 0) {
					generationDir = join(generationsRoot, dirs[dirs.length - 1]);
				}
			} catch {
				// Unreadable generations dir — report as unsupported below.
			}
		}
	}

	if (!generationDir) {
		return null;
	}

	// Journal segments are append-only files named by sequence. List them in
	// numeric order so the transcript stays chronological, and only when
	// journal/ itself realpaths inside the session root: a symlinked journal/
	// would otherwise list another directory's files. The agent-writable
	// manifest is not consulted, so its segment order cannot skew the list.
	const journalRoot = join(unifiedRoot, "journal");
	if (await pathExists(journalRoot)) {
		try {
			if (await realpathInside(unifiedRoot, journalRoot)) {
				const entries = await readdir(journalRoot, { withFileTypes: true });
				const journals = entries
					.filter((e) => e.isFile() && e.name.endsWith(".jsonl"))
					.map((e) => e.name)
					.sort((a, b) => compareSegmentNames(a.slice(0, -".jsonl".length), b.slice(0, -".jsonl".length)));
				journalFiles = journals.map((name) => join(journalRoot, name));
			}
		} catch {
			// Unreadable journal dir — no segments are readable.
		}
	}

	return {
		sessionId,
		layout: "unified",
		rootDir: unifiedRoot,
		generationDir,
		journalFiles,
		unifiedMeta: unifiedMeta ?? undefined,
	};
}

/**
 * Resolves the legacy layout: `session_*` folder with meta.json + messages.jsonl.
 */
async function resolveLegacySession(rootDir: string, sessionId: string): Promise<VibeResolvedSession | null> {
	let entries: Dirent[];
	try {
		entries = await readdir(rootDir, { withFileTypes: true });
	} catch (error) {
		if (isMissingError(error)) {
			return null;
		}
		throw new Error(`Could not list Vibe session directory ${rootDir}: ${errorMessage(error)}`);
	}

	for (const entry of entries) {
		if (!entry.isDirectory() || !entry.name.startsWith("session_")) {
			continue;
		}
		const folder = join(rootDir, entry.name);
		const metaPath = join(folder, "meta.json");
		if (!(await pathIsFile(metaPath))) {
			continue;
		}
		const meta = await readJsonFile(metaPath);
		if (!meta) {
			continue;
		}
		const storedId = meta.session_id;
		if (typeof storedId === "string" && normalizeVibeSessionId(storedId) === sessionId) {
			const messagesPath = join(folder, "messages.jsonl");
			// messages.jsonl is agent-writable: honor it only when it
			// realpaths to a file inside the session folder, so a symlink to
			// a host file is neither parsed nor exported.
			if (await pathIsJsonlFileInside(folder, messagesPath)) {
				return {
					sessionId,
					layout: "legacy",
					rootDir: folder,
					messagesFile: messagesPath,
					meta,
				};
			}
		}
	}
	return null;
}

/**
 * Resolves the exact Vibe session for a task. Returns `ok: false` with a precise
 * reason when the session is missing, unreadable, or uses an unsupported layout.
 * Never falls back to another session.
 */
export async function resolveVibeTaskSession(
	scope: VibeSessionScope,
	externalSessionId: string,
): Promise<VibeResolveResult> {
	const normalized = normalizeVibeSessionId(externalSessionId);
	if (!isValidVibeSessionId(normalized)) {
		return {
			ok: false,
			reason: `Invalid Vibe session UUID: "${externalSessionId}". Expected a UUID like 5df4e408-b38c-4449-839a-eee13d3afe4b.`,
		};
	}

	const rootDir = getVibeTaskSessionDir(scope);

	// Try unified layout first (Vibe 3.2.9+).
	const unified = await resolveUnifiedSession(rootDir, normalized).catch((error) => {
		return { error: errorMessage(error) } as unknown as VibeResolvedSession;
	});
	if (unified && !("error" in unified)) {
		return { ok: true, session: unified };
	}
	if (unified && "error" in unified) {
		return {
			ok: false,
			reason: `Unified session directory is unreadable: ${(unified as { error: string }).error}`,
		};
	}

	// Try legacy layout.
	const legacy = await resolveLegacySession(rootDir, normalized).catch((error) => {
		return { error: errorMessage(error) } as unknown as VibeResolvedSession;
	});
	if (legacy && !("error" in legacy)) {
		return { ok: true, session: legacy };
	}
	if (legacy && "error" in legacy) {
		return {
			ok: false,
			reason: `Legacy session directory is unreadable: ${(legacy as { error: string }).error}`,
		};
	}

	return {
		ok: false,
		reason: `Vibe session ${normalized} was not found in the task-scoped save directory ${rootDir}. The session may not have been persisted yet, or Kanban launched Vibe without durable session logging.`,
	};
}
