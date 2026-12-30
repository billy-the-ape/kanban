import { readdir, stat } from "node:fs/promises";
import { join } from "node:path";
import { isTaskTranscriptAgent } from "../core/agent-transcript-support";
import {
	type RuntimeAgentId,
	type RuntimeTaskTranscriptRequest,
	type RuntimeTaskTranscriptResponse,
	type RuntimeTranscriptEntry,
	type RuntimeTranscriptUnsupportedReason,
	TRANSCRIPT_PAGE_DEFAULT_ENTRIES,
	TRANSCRIPT_PAGE_ENTRY_LIMIT,
} from "../core/api-contract";
import { exportOpenCodeSession } from "../terminal/opencode-integration";
import { derivePiSessionId, getPiTaskSessionDir, readPiSessionRecord } from "../terminal/pi-session-options";
import { applyTranscriptBounds, isTranscriptEntryVisible } from "./entry-bounds";
import { parseOpenCodeExport } from "./opencode-transcript";
import { readPiTranscript } from "./pi-transcript";
import { resolveVibeTaskSession } from "./vibe-session-resolver";
import { readVibeTranscript } from "./vibe-transcript";

/**
 * AA-ACTIVITY: the one place that decides what a task's Activity page is.
 *
 * Two rules own most of the design:
 *
 * 1. The page always comes from the session this card is bound to. A Pi card's
 *    history is the JSONL in Kanban's own per-task session directory (named by
 *    the session id Kanban minted from the task scope), and an OpenCode card's
 *    history is the session id its plugin reported onto the summary. Nothing
 *    here ever asks an agent for "the latest session", which is what would let
 *    one card render another card's output.
 * 2. Every bound is explicit: entries per page, characters per entry, records
 *    and bytes read from one history, and one CLI timeout. Older work that fell
 *    outside those bounds is reported as older, with the terminal as the way to
 *    read it, rather than silently fetched in bigger and bigger reads.
 */

/** The OpenCode binary name from the catalog, kept here to avoid importing the adapter. */
const OPENCODE_BINARY = "opencode";

export interface TranscriptPageSelection {
	entries: RuntimeTranscriptEntry[];
	prevCursor: string | null;
	nextCursor: string | null;
	hasOlder: boolean;
	hasNewer: boolean;
	cursorUnresolved: boolean;
}

export function resolveTranscriptPageLimit(limit: number | undefined): number {
	if (typeof limit !== "number" || !Number.isFinite(limit)) {
		return TRANSCRIPT_PAGE_DEFAULT_ENTRIES;
	}
	return Math.max(1, Math.min(Math.trunc(limit), TRANSCRIPT_PAGE_ENTRY_LIMIT));
}

function indexOfEntry(entries: readonly RuntimeTranscriptEntry[], id: string): number {
	for (let i = 0; i < entries.length; i += 1) {
		if (entries[i].id === id) {
			return i;
		}
	}
	return -1;
}

/**
 * Cuts one page out of an ascending entry list by stable entry id.
 *
 * An id the caller sent that Kanban can no longer see means the entry fell out
 * of the readable window. Returning the page the caller would have gotten
 * anyway (oldest available for `before`, newest for `after`) plus
 * `cursorUnresolved` lets the browser keep walking back or snap to live without
 * ever re-showing what it already has.
 */
export function selectTranscriptPage(
	entries: readonly RuntimeTranscriptEntry[],
	input: { before?: string | null; after?: string | null; limit?: number },
): TranscriptPageSelection {
	const limit = resolveTranscriptPageLimit(input.limit);
	const before = input.before ?? null;
	const after = input.after ?? null;
	const tail = (start: number, end: number): TranscriptPageSelection => {
		const page = entries.slice(start, end);
		return {
			entries: page,
			prevCursor: page[0]?.id ?? null,
			nextCursor: page[page.length - 1]?.id ?? null,
			hasOlder: start > 0,
			hasNewer: end < entries.length,
			cursorUnresolved: false,
		};
	};
	if (before !== null) {
		const index = indexOfEntry(entries, before);
		if (index < 0) {
			return { ...tail(0, Math.min(limit, entries.length)), cursorUnresolved: true, hasOlder: true };
		}
		return tail(Math.max(0, index - limit), index);
	}
	if (after !== null) {
		const index = indexOfEntry(entries, after);
		if (index < 0) {
			return { ...tail(Math.max(0, entries.length - limit), entries.length), cursorUnresolved: true };
		}
		return tail(index + 1, Math.min(entries.length, index + 1 + limit));
	}
	return tail(Math.max(0, entries.length - limit), entries.length);
}

/** What Kanban could read for one task before paging and bounding entries. */
interface TaskTranscriptSource {
	agentId: RuntimeAgentId | null;
	sessionId: string | null;
	entries: RuntimeTranscriptEntry[];
	/** True when the agent's history held records outside what was read. */
	droppedRecords: boolean;
	unsupported: RuntimeTranscriptUnsupportedReason | null;
	message: string | null;
}

const TERMINAL_HINT = "Use Open terminal to read it there.";

export interface TaskTranscriptDeps {
	/** Injectable for tests: everything below touches a real agent's files. */
	resolvePiSessionFile?: (input: {
		workspaceId: string;
		taskId: string;
	}) => Promise<{ sessionFile: string; sessionId: string | null } | null>;
	readPiTranscript?: typeof readPiTranscript;
	exportOpenCodeSession?: typeof exportOpenCodeSession;
	/** Defaults to the catalogued binary on PATH. */
	opencodeBinary?: string;
	/** Task worktree, used as the export cwd when it still exists. */
	cwd?: string | null;
}

async function readPiSource(input: {
	workspaceId: string;
	taskId: string;
	deps: TaskTranscriptDeps;
}): Promise<TaskTranscriptSource> {
	const resolve =
		input.deps.resolvePiSessionFile ??
		(async (scope: { workspaceId: string; taskId: string }) => {
			const sessionDir = getPiTaskSessionDir(scope);
			const sessionId = derivePiSessionId(scope);
			const record = await readPiSessionRecord({ sessionId, sessionDir });
			if (record.found && record.sessionFile) {
				return { sessionFile: record.sessionFile, sessionId };
			}
			const fallback = await newestSessionFile(sessionDir);
			return fallback === null ? null : { sessionFile: fallback, sessionId: null };
		});
	const resolved = await resolve({ workspaceId: input.workspaceId, taskId: input.taskId }).catch(() => null);
	if (!resolved) {
		return {
			agentId: "pi",
			sessionId: null,
			entries: [],
			droppedRecords: false,
			unsupported: "session",
			message: `This task has no Pi session file on disk yet. ${TERMINAL_HINT}`,
		};
	}
	const read = input.deps.readPiTranscript ?? readPiTranscript;
	const page = await read({ sessionFile: resolved.sessionFile }).catch(() => null);
	if (!page) {
		return {
			agentId: "pi",
			sessionId: resolved.sessionId,
			entries: [],
			droppedRecords: false,
			unsupported: "history",
			message: `Kanban could not read this task's Pi history. ${TERMINAL_HINT}`,
		};
	}
	return {
		agentId: "pi",
		// Prefer the id in the file itself: it is the proof of which conversation
		// the page came from, and a header mismatch is reported, not trusted.
		sessionId: page.sessionId ?? resolved.sessionId,
		entries: page.entries,
		droppedRecords: page.droppedRecords,
		unsupported: page.entries.length === 0 ? "session" : null,
		message:
			page.entries.length === 0 ? `This task's Pi session has no readable activity yet. ${TERMINAL_HINT}` : null,
	};
}

async function newestSessionFile(sessionDir: string): Promise<string | null> {
	// Only reached when the session Kanban named is gone but the task directory
	// still holds history, e.g. a Pi version that wrote its own file name. The
	// directory is task-scoped, so any file in it belongs to this card.
	let names: string[] = [];
	try {
		names = await readdir(sessionDir);
	} catch {
		return null;
	}
	const files = names.filter((name) => name.endsWith(".jsonl"));
	let newest: { path: string; mtime: number } | null = null;
	for (const name of files) {
		const path = join(sessionDir, name);
		try {
			const info = await stat(path);
			if (!newest || info.mtimeMs > newest.mtime) {
				newest = { path, mtime: info.mtimeMs };
			}
		} catch {
			// A file that disappeared mid-scan is simply not the newest one.
		}
	}
	return newest?.path ?? null;
}

/**
 * The export cwd is only a nicety (OpenCode reads its own store, and an export
 * of one session is byte-identical from two different directories), so a
 * worktree that has already been cleaned up must not turn into a failed export.
 */
async function existingDirectory(path: string | null | undefined): Promise<string | undefined> {
	if (!path) {
		return undefined;
	}
	try {
		const info = await stat(path);
		return info.isDirectory() ? path : undefined;
	} catch {
		return undefined;
	}
}

async function readOpenCodeSource(input: {
	taskId: string;
	externalSessionId: string | null;
	deps: TaskTranscriptDeps;
}): Promise<TaskTranscriptSource> {
	const sessionId = input.externalSessionId?.trim() ?? "";
	if (sessionId.length === 0) {
		return {
			agentId: "opencode",
			sessionId: null,
			entries: [],
			droppedRecords: false,
			unsupported: "session",
			message: `This task has not reported its OpenCode session id to Kanban, so its history is only in the terminal. ${TERMINAL_HINT}`,
		};
	}
	const run = input.deps.exportOpenCodeSession ?? exportOpenCodeSession;
	const exported = await run({
		sessionId,
		binary: input.deps.opencodeBinary ?? OPENCODE_BINARY,
		cwd: await existingDirectory(input.deps.cwd),
	}).catch((error: unknown) => ({
		ok: false,
		payload: null,
		error: error instanceof Error ? error.message : "opencode export failed.",
	}));
	if (!exported.ok || !exported.payload) {
		return {
			agentId: "opencode",
			sessionId: sessionId || null,
			entries: [],
			droppedRecords: false,
			unsupported: "history",
			message: `Kanban could not export this task's OpenCode history (${exported.error ?? "unknown error"}). ${TERMINAL_HINT}`,
		};
	}
	const page = parseOpenCodeExport({ ok: true, payload: exported.payload, error: null });
	// An export that names a different session is a bug somewhere else, and
	// showing it here would be another task's output.
	if (page.sessionId !== null && page.sessionId !== sessionId) {
		return {
			agentId: "opencode",
			sessionId: page.sessionId,
			entries: [],
			droppedRecords: false,
			unsupported: "session",
			message: `OpenCode returned session ${page.sessionId} instead of this task’s session. ${TERMINAL_HINT}`,
		};
	}
	return {
		agentId: "opencode",
		sessionId: page.sessionId ?? sessionId,
		entries: page.entries,
		droppedRecords: page.droppedRecords,
		unsupported: page.entries.length === 0 ? "session" : null,
		message:
			page.entries.length === 0
				? `This task's OpenCode session has no readable activity yet. ${TERMINAL_HINT}`
				: null,
	};
}

async function readVibeSource(input: {
	workspaceId: string;
	taskId: string;
	externalSessionId: string | null;
	deps: TaskTranscriptDeps;
}): Promise<TaskTranscriptSource> {
	const sessionId = input.externalSessionId?.trim() ?? "";
	if (sessionId.length === 0) {
		return {
			agentId: "vibe",
			sessionId: null,
			entries: [],
			droppedRecords: false,
			unsupported: "session",
			message: `This task has not reported its Vibe session id to Kanban, so its history is only in the terminal. ${TERMINAL_HINT}`,
		};
	}

	const scope = { workspaceId: input.workspaceId, taskId: input.taskId };
	const resolved = await resolveVibeTaskSession(scope, sessionId).catch(() => null);
	if (!resolved || !resolved.ok || !resolved.session) {
		return {
			agentId: "vibe",
			sessionId: sessionId || null,
			entries: [],
			droppedRecords: false,
			unsupported: "session",
			message: `Kanban could not resolve this task's Vibe session (${resolved?.reason ?? "unknown error"}). ${TERMINAL_HINT}`,
		};
	}

	const page = await readVibeTranscript(resolved.session).catch(() => null);
	if (!page) {
		return {
			agentId: "vibe",
			sessionId: resolved.session.sessionId,
			entries: [],
			droppedRecords: false,
			unsupported: "history",
			message: `Kanban could not read this task's Vibe history. ${TERMINAL_HINT}`,
		};
	}

	return {
		agentId: "vibe",
		sessionId: page.sessionId ?? resolved.session.sessionId,
		entries: page.entries,
		// Only records outside the readable window count as dropped. An
		// unparseable line (e.g. a live journal's partially written final
		// line) is a warning, not evidence of older activity.
		droppedRecords: page.droppedRecords,
		unsupported: page.entries.length === 0 ? "session" : null,
		message:
			page.entries.length === 0
				? `This task's Vibe session has no readable activity yet. ${TERMINAL_HINT}`
				: page.warnings.length > 0
					? `Some Vibe records could not be read: ${page.warnings.join("; ")}`
					: null,
	};
}

export interface ReadTaskTranscriptPageInput extends RuntimeTaskTranscriptRequest {
	workspaceId: string;
	taskId: string;
	agentId: RuntimeAgentId | null;
	externalSessionId: string | null;
	workspacePath?: string | null;
	deps?: TaskTranscriptDeps;
}

/**
 * Reads one bounded, normalized page of a task's Activity.
 *
 * The result never rejects on a missing history: an agent Kanban does not
 * understand, a task with no session bound yet, and an unreadable history each
 * answer with `unsupported` plus the line the panel shows next to its
 * `Open terminal` action, which is the same door the human needs in all three
 * cases.
 */
export async function readTaskTranscriptPage(
	input: ReadTaskTranscriptPageInput,
): Promise<Omit<RuntimeTaskTranscriptResponse, "ok" | "taskId" | "turn">> {
	const deps: TaskTranscriptDeps = { ...input.deps, cwd: input.deps?.cwd ?? input.workspacePath ?? null };
	if (!isTaskTranscriptAgent(input.agentId)) {
		return {
			agentId: input.agentId,
			sessionId: null,
			entries: [],
			prevCursor: null,
			nextCursor: null,
			hasOlder: false,
			hasNewer: false,
			cursorUnresolved: false,
			unsupported: "agent",
			message: input.agentId
				? `${input.agentId} does not expose a structured history to Kanban. ${TERMINAL_HINT}`
				: `This task has no agent session yet. ${TERMINAL_HINT}`,
		};
	}
	const source =
		input.agentId === "pi"
			? await readPiSource({ workspaceId: input.workspaceId, taskId: input.taskId, deps })
			: input.agentId === "vibe"
				? await readVibeSource({
						workspaceId: input.workspaceId,
						taskId: input.taskId,
						externalSessionId: input.externalSessionId,
						deps,
					})
				: await readOpenCodeSource({ taskId: input.taskId, externalSessionId: input.externalSessionId, deps });
	if (source.unsupported !== null) {
		return {
			agentId: source.agentId,
			sessionId: source.sessionId,
			entries: [],
			prevCursor: null,
			nextCursor: null,
			hasOlder: false,
			hasNewer: false,
			cursorUnresolved: false,
			unsupported: source.unsupported,
			message: source.message,
		};
	}
	const visible = source.entries.filter(isTranscriptEntryVisible);
	const page = selectTranscriptPage(visible, {
		before: input.before ?? null,
		after: input.after ?? null,
		limit: input.limit,
	});
	return {
		agentId: source.agentId,
		sessionId: source.sessionId,
		entries: page.entries.map(applyTranscriptBounds),
		prevCursor: page.prevCursor,
		nextCursor: page.nextCursor,
		// Older work exists both when the page is not the start of what was read
		// and when the history itself was only partly read.
		hasOlder: page.hasOlder || source.droppedRecords,
		hasNewer: page.hasNewer,
		cursorUnresolved: page.cursorUnresolved,
		unsupported: null,
		// On the supported path the source's message carries read warnings
		// (e.g. unparseable Vibe records); the panel shows it below the entries.
		message: source.droppedRecords
			? `Older activity than this is not read into a page. ${TERMINAL_HINT}`
			: source.message,
	};
}
