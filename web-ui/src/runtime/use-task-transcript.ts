import { useCallback, useEffect, useRef, useState } from "react";

import { getRuntimeTrpcClient } from "@/runtime/trpc-client";
import type {
	RuntimeAgentId,
	RuntimeTaskTranscriptResponse,
	RuntimeTranscriptEntry,
	RuntimeTranscriptUnsupportedReason,
} from "@/runtime/types";
import { useInterval } from "@/utils/react-use";

/**
 * AA-ACTIVITY: cursor-paged transcript state for one task.
 *
 * Four rules keep a long run readable and cheap:
 *
 * 1. Every page is merged by entry id. The server's ids come from the agent's
 *    own records, so a page can only ever show an id twice by sending the same
 *    entry again - a tool call the browser saw in flight, answered by the time
 *    the next page arrives. An id already on screen is therefore *replaced* in
 *    place, never appended twice and never dropped as a duplicate.
 * 2. Live catch-up asks for what is newer than the newest id it holds, except
 *    that the page starts before the oldest tool row still waiting for its
 *    result, so an open row is never left showing "running". Either way it takes
 *    one bounded page per round: a run that produced more than a page while the
 *    tab was hidden works through it over several polls instead of one unbounded
 *    fetch.
 * 3. Paging walks from the displayed edges (`entries[0]`, `entries.at(-1)`) so
 *    the browser never asks for a page it has already thrown away.
 * 4. The store is keyed by workspace and task and cleared when either changes,
 *    which is what makes another card's output impossible to display rather
 *    than a matter of trust.
 */

/** Entries held in the DOM at once. Older reading stays one click away. */
export const TRANSCRIPT_CLIENT_ENTRY_LIMIT = 1_000;
/** One live round is one bounded page, whatever the server has to offer. */
const TRANSCRIPT_LIVE_PAGE_ENTRIES = 100;

export interface UseTaskTranscriptInput {
	taskId: string | null;
	workspaceId: string | null;
	/** Gates every read: the panel must be mounted, visible, and history-capable. */
	enabled: boolean;
	/** Poll cadence for live output, or null to never poll. */
	pollIntervalMs: number | null;
	/**
	 * Bumped when the card's own session record changes state, so the entries a
	 * finished turn wrote last are pulled as soon as the turn is known to be over.
	 */
	turnKey: string | null;
}

export interface UseTaskTranscriptResult {
	entries: RuntimeTranscriptEntry[];
	agentId: RuntimeAgentId | null;
	sessionId: string | null;
	isLoading: boolean;
	isLoadingOlder: boolean;
	isRefreshing: boolean;
	/** Older activity exists that the browser has not shown yet. */
	hasOlder: boolean;
	/** Newer activity exists past the newest entry shown, so do not follow live. */
	hasNewer: boolean;
	unsupported: RuntimeTranscriptUnsupportedReason | null;
	message: string | null;
	error: string | null;
	turn: RuntimeTaskTranscriptResponse["turn"];
	/** Walks one page of older activity. Resolves true when it landed. */
	loadOlder: () => Promise<boolean>;
	jumpToLatest: () => Promise<void>;
	refresh: () => Promise<void>;
}

type TranscriptPageMeta = Omit<RuntimeTaskTranscriptResponse, "ok" | "taskId" | "entries">;

function toMeta(response: RuntimeTaskTranscriptResponse): TranscriptPageMeta {
	const { ok: _ok, taskId: _taskId, entries: _entries, ...meta } = response;
	return meta;
}

/**
 * Merges a page into what is displayed.
 *
 * A repeated id is an **update**, not a duplicate: both servers fold a tool's
 * result into the entry they first wrote, so an entry shown as `running` comes
 * back later with the same id and its real output and status. Dropping the id
 * would freeze that row until the reader jumped to the latest page, so the
 * incoming entry replaces the one on screen and keeps its position.
 */
export function mergeTranscriptEntries(
	existing: readonly RuntimeTranscriptEntry[],
	incoming: readonly RuntimeTranscriptEntry[],
	position: "above" | "below",
): { entries: RuntimeTranscriptEntry[]; added: number; updated: number } {
	const replacements = new Map<string, RuntimeTranscriptEntry>();
	const seen = new Set(existing.map((entry) => entry.id));
	const fresh: RuntimeTranscriptEntry[] = [];
	for (const entry of incoming) {
		if (seen.has(entry.id)) {
			replacements.set(entry.id, entry);
			continue;
		}
		seen.add(entry.id);
		fresh.push(entry);
	}
	const displayed = existing.map((entry) => replacements.get(entry.id) ?? entry);
	if (fresh.length === 0 && replacements.size === 0) {
		return { entries: existing.slice(), added: 0, updated: 0 };
	}
	const merged = position === "above" ? [...fresh, ...displayed] : [...displayed, ...fresh];
	// The oldest shown entries are the cheapest thing to give up: dropping from
	// the front keeps the reading position and the live end intact, and paging
	// starts from the displayed edge, so nothing becomes unreachable.
	const overflow = Math.max(0, merged.length - TRANSCRIPT_CLIENT_ENTRY_LIMIT);
	return {
		entries: overflow > 0 ? merged.slice(overflow) : merged,
		added: fresh.length,
		updated: replacements.size,
	};
}

/** A tool row the agent has not answered yet, whose result is still to come. */
function isOpenToolEntry(entry: RuntimeTranscriptEntry): boolean {
	return entry.kind === "tool" && entry.toolStatus === "running";
}

/**
 * Which read a response belongs to. Invalidation is per kind on purpose: one
 * shared request counter let a 2.5-second live poll invalidate the older page the
 * reader had just asked for, so their click silently did nothing - and on a
 * slower read (an OpenCode export spawn) every page was invalidated by the next
 * poll before it landed.
 */
type TranscriptReadKind = "tail" | "older" | "live";

export function useTaskTranscript(input: UseTaskTranscriptInput): UseTaskTranscriptResult {
	const { taskId, workspaceId, enabled, pollIntervalMs, turnKey } = input;
	const [entries, setEntries] = useState<RuntimeTranscriptEntry[]>([]);
	const [meta, setMeta] = useState<TranscriptPageMeta | null>(null);
	const [isLoading, setIsLoading] = useState(false);
	const [isLoadingOlder, setIsLoadingOlder] = useState(false);
	const [isRefreshing, setIsRefreshing] = useState(false);
	const [error, setError] = useState<string | null>(null);
	const scopeKey = `${workspaceId ?? "__none__"}:${taskId ?? "__none__"}`;
	const scopeKeyRef = useRef<string | null>(null);
	const loadedScopeRef = useRef<string | null>(null);
	// A response that belongs to a superseded request must not be applied. Only a
	// task or workspace switch invalidates across kinds.
	const requestTokenRef = useRef({ tail: 0, older: 0, live: 0 });
	// What a render-time flag cannot answer: whether a read the reader started is
	// still in flight when the next poll fires.
	const busyRef = useRef({ tail: false, older: false, live: false });
	const isMountedRef = useRef(true);

	useEffect(() => {
		isMountedRef.current = true;
		return () => {
			isMountedRef.current = false;
		};
	}, []);

	const isStale = useCallback((kind: TranscriptReadKind, token: number, requestedScope: string) => {
		return !isMountedRef.current || requestTokenRef.current[kind] !== token || scopeKeyRef.current !== requestedScope;
	}, []);

	const read = useCallback(
		async (
			cursor: {
				before?: string | null;
				after?: string | null;
				limit?: number;
			},
			kind: TranscriptReadKind,
		): Promise<RuntimeTaskTranscriptResponse | null> => {
			if (!taskId || !workspaceId || !enabled) {
				return null;
			}
			const requestedScope = scopeKey;
			const requestId = requestTokenRef.current[kind] + 1;
			requestTokenRef.current[kind] = requestId;
			const client = getRuntimeTrpcClient(workspaceId);
			const response = await client.runtime.taskTranscript.query({ taskId, ...cursor });
			return isStale(kind, requestId, requestedScope) ? null : response;
		},
		[enabled, isStale, scopeKey, taskId, workspaceId],
	);

	const loadNewest = useCallback(async (): Promise<boolean> => {
		if (busyRef.current.tail) {
			return false;
		}
		busyRef.current.tail = true;
		try {
			const response = await read({}, "tail");
			if (!response) {
				return false;
			}
			setEntries(response.entries);
			setMeta(toMeta(response));
			setError(response.error ?? null);
			return true;
		} finally {
			busyRef.current.tail = false;
		}
	}, [read]);

	const loadOlder = useCallback(async (): Promise<boolean> => {
		if (isLoadingOlder || busyRef.current.older || !enabled) {
			return false;
		}
		// The displayed edge, so a page trimmed by the client limit is simply
		// where reading continues from rather than a cursor nobody can resolve.
		const before = entries[0]?.id ?? meta?.prevCursor ?? null;
		if (!before) {
			return false;
		}
		setIsLoadingOlder(true);
		busyRef.current.older = true;
		try {
			const response = await read({ before }, "older");
			if (!response) {
				// Superseded by a task switch or a jump, so nothing was prepended -
				// the caller has to know, because it already staked the scroll
				// position on a page that is never coming.
				return false;
			}
			setEntries((current) => mergeTranscriptEntries(current, response.entries, "above").entries);
			setMeta((current) =>
				current
					? {
							...toMeta(response),
							// A cursor the server cannot see means the older history is
							// outside what Kanban reads: stop here and say so.
							hasOlder: response.cursorUnresolved ? false : response.hasOlder,
							nextCursor: current.nextCursor,
							// An older page always reports newer activity past it, which is
							// true of the server and irrelevant to a reader who is already at
							// the live end: only the live edge may clear this flag.
							hasNewer: current.hasNewer,
							turn: response.turn ?? current.turn,
						}
					: toMeta(response),
			);
			setError(response.error ?? null);
			return true;
		} catch (loadError) {
			if (isMountedRef.current) {
				setError(loadError instanceof Error ? loadError.message : String(loadError));
			}
			return false;
		} finally {
			busyRef.current.older = false;
			if (isMountedRef.current) {
				setIsLoadingOlder(false);
			}
		}
	}, [enabled, entries, isLoadingOlder, meta?.prevCursor, read]);

	/**
	 * Pulls what is newer than the newest entry shown, plus anything still open,
	 * in one bounded page.
	 *
	 * The cursor cannot be the newest entry alone. A tool call the browser caught
	 * in flight is the same entry the agent will later answer, and `after` that
	 * entry's id excludes it - so the row would sit showing "running" with no
	 * output until the reader jumped. The page therefore starts before the oldest
	 * entry that is still open, which is also the newest entry when nothing is
	 * open.
	 */
	const followLive = useCallback(async (): Promise<void> => {
		const newestId = entries.at(-1)?.id ?? null;
		if (newestId === null) {
			await loadNewest();
			return;
		}
		const openIndex = entries.findIndex(isOpenToolEntry);
		// An open row at the very front is older than any page this browser can ask
		// for by cursor, so re-read the newest page and merge it instead: that
		// updates the row without dropping anything already on screen.
		const cursorRequested =
			openIndex === 0 ? null : (entries[openIndex > 0 ? openIndex - 1 : entries.length - 1]?.id ?? newestId);
		const response = await read(
			cursorRequested === null
				? { limit: TRANSCRIPT_LIVE_PAGE_ENTRIES }
				: { after: cursorRequested, limit: TRANSCRIPT_LIVE_PAGE_ENTRIES },
			"live",
		);
		if (!response) {
			return;
		}
		if (cursorRequested !== null && response.cursorUnresolved) {
			// The entry this browser holds is gone from the readable window (a resume
			// started a new session), so there is nothing to stitch: re-open on the
			// newest page.
			await loadNewest();
			return;
		}
		if (response.entries.length > 0) {
			setEntries((current) => mergeTranscriptEntries(current, response.entries, "below").entries);
		}
		setMeta((current) =>
			current
				? { ...toMeta(response), prevCursor: current.prevCursor, hasOlder: current.hasOlder }
				: toMeta(response),
		);
	}, [entries, loadNewest, read]);

	const refresh = useCallback(async (): Promise<void> => {
		// Live catch-up never displaces a read the reader started.
		if (isLoading || busyRef.current.older || busyRef.current.tail || busyRef.current.live) {
			return;
		}
		setIsRefreshing(true);
		busyRef.current.live = true;
		try {
			await followLive();
		} catch (refreshError) {
			if (isMountedRef.current) {
				setError(refreshError instanceof Error ? refreshError.message : String(refreshError));
			}
		} finally {
			busyRef.current.live = false;
			if (isMountedRef.current) {
				setIsRefreshing(false);
			}
		}
	}, [followLive, isLoading]);

	const jumpToLatest = useCallback(async (): Promise<void> => {
		if (isLoading || busyRef.current.tail) {
			return;
		}
		// A jump belongs to the live end: an older page still on its way and a live
		// catch-up from before the press both describe where the reader was.
		requestTokenRef.current.older += 1;
		requestTokenRef.current.live += 1;
		setIsRefreshing(true);
		try {
			await loadNewest();
		} finally {
			if (isMountedRef.current) {
				setIsRefreshing(false);
			}
		}
	}, [isLoading, loadNewest]);

	// Task, workspace, or eligibility changed: clear first, then open on the
	// newest page. Nothing from another card survives into view. A panel that was
	// merely hidden keeps what it already read and just resumes polling.
	useEffect(() => {
		if (!enabled) {
			return;
		}
		if (scopeKeyRef.current !== scopeKey) {
			scopeKeyRef.current = scopeKey;
			loadedScopeRef.current = null;
			requestTokenRef.current.tail += 1;
			requestTokenRef.current.older += 1;
			requestTokenRef.current.live += 1;
			setEntries([]);
			setMeta(null);
			setError(null);
		}
		if (loadedScopeRef.current === scopeKey) {
			return;
		}
		loadedScopeRef.current = scopeKey;
		setIsLoading(true);
		void (async () => {
			try {
				await loadNewest();
			} catch (loadError) {
				if (isMountedRef.current) {
					setError(loadError instanceof Error ? loadError.message : String(loadError));
				}
			} finally {
				if (isMountedRef.current) {
					setIsLoading(false);
				}
			}
		})();
	}, [enabled, loadNewest, scopeKey]);

	// A turn that just ended wrote its last entries after the previous poll, so
	// the session record changing state pulls whatever is new.
	const turnKeyRef = useRef<string | null>(null);
	useEffect(() => {
		if (turnKeyRef.current === turnKey) {
			return;
		}
		const first = turnKeyRef.current === null;
		turnKeyRef.current = turnKey;
		if (!first && enabled) {
			void refresh();
		}
	}, [enabled, refresh, turnKey]);

	useInterval(
		() => {
			// The reader's own reads win the lane: a poll that fired while an older
			// page or a jump was in flight is dropped rather than racing it.
			if (!enabled || isLoading || busyRef.current.older || busyRef.current.tail || busyRef.current.live) {
				return;
			}
			void refresh();
		},
		enabled && pollIntervalMs !== null ? pollIntervalMs : null,
	);

	return {
		entries,
		agentId: meta?.agentId ?? null,
		sessionId: meta?.sessionId ?? null,
		isLoading,
		isLoadingOlder,
		isRefreshing,
		hasOlder: meta?.hasOlder ?? false,
		hasNewer: meta?.hasNewer ?? false,
		unsupported: meta?.unsupported ?? null,
		message: meta?.message ?? null,
		error,
		turn: meta?.turn ?? null,
		loadOlder,
		jumpToLatest,
		refresh,
	};
}
