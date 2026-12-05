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
/**
 * How far one catch-up may walk forward. Live polling deliberately takes one page
 * per round; a turn that has ended is never polled again, so its unread tail is
 * walked in bounded rounds instead.
 */
const TRANSCRIPT_CATCH_UP_ROUNDS = 8;

/** Shown when the reader pages past what the window can hold. */
export const TRANSCRIPT_WINDOW_FULL_MESSAGE = `This view holds the newest ${TRANSCRIPT_CLIENT_ENTRY_LIMIT.toLocaleString(
	"en-US",
)} entries. Older activity than that is only in the terminal.`;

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
 *
 * The window holds the newest `TRANSCRIPT_CLIENT_ENTRY_LIMIT` entries. A live page
 * makes room by evicting the oldest entries shown; an older page never evicts
 * anything, because the newest entries are where the reader came from - if it
 * cannot fit, `blocked` says so and the caller stops paging instead of looping.
 */
export function mergeTranscriptEntries(
	existing: readonly RuntimeTranscriptEntry[],
	incoming: readonly RuntimeTranscriptEntry[],
	position: "above" | "below",
): { entries: RuntimeTranscriptEntry[]; added: number; updated: number; blocked: boolean } {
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
		return { entries: existing.slice(), added: 0, updated: 0, blocked: false };
	}
	const overflow = displayed.length + fresh.length - TRANSCRIPT_CLIENT_ENTRY_LIMIT;
	if (overflow <= 0) {
		const merged = position === "above" ? [...fresh, ...displayed] : [...displayed, ...fresh];
		return { entries: merged, added: fresh.length, updated: replacements.size, blocked: false };
	}
	if (position === "below") {
		// Live catch-up: the oldest shown entries are the cheapest thing to give up.
		// Dropping from the front keeps the reading position and the live end intact,
		// and older history is one page away, so nothing becomes unreachable.
		const merged = [...displayed, ...fresh].slice(overflow);
		return { entries: merged, added: countAdded(merged, existing), updated: replacements.size, blocked: false };
	}
	// Paging up is the opposite direction: trimming from the front here would slice
	// back off the page that was just prepended, so `entries[0]` never moves, every
	// click refetches the same page, and the panel never says why. Take only what
	// fits and report the window as full.
	if (displayed.length >= TRANSCRIPT_CLIENT_ENTRY_LIMIT) {
		return { entries: displayed, added: 0, updated: replacements.size, blocked: true };
	}
	const room = TRANSCRIPT_CLIENT_ENTRY_LIMIT - displayed.length;
	return {
		entries: [...fresh.slice(fresh.length - room), ...displayed],
		added: room,
		updated: replacements.size,
		blocked: true,
	};
}

function countAdded(entries: readonly RuntimeTranscriptEntry[], existing: readonly RuntimeTranscriptEntry[]): number {
	const shown = new Set(existing.map((entry) => entry.id));
	return entries.filter((entry) => !shown.has(entry.id)).length;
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
const TRANSCRIPT_READ_KINDS = ["tail", "older", "live"] as const;

type TranscriptReadKind = (typeof TRANSCRIPT_READ_KINDS)[number];

export function useTaskTranscript(input: UseTaskTranscriptInput): UseTaskTranscriptResult {
	const { taskId, workspaceId, enabled, pollIntervalMs, turnKey } = input;
	const [entries, setEntries] = useState<RuntimeTranscriptEntry[]>([]);
	const [meta, setMeta] = useState<TranscriptPageMeta | null>(null);
	const [isLoading, setIsLoading] = useState(false);
	const [isLoadingOlder, setIsLoadingOlder] = useState(false);
	const [isRefreshing, setIsRefreshing] = useState(false);
	const [error, setError] = useState<string | null>(null);
	// Set when the reader has paged to the edge of what this window can hold, which
	// the server has no way to know.
	const [windowNote, setWindowNote] = useState<string | null>(null);
	const scopeKey = `${workspaceId ?? "__none__"}:${taskId ?? "__none__"}`;
	const scopeKeyRef = useRef<string | null>(null);
	const loadedScopeRef = useRef<string | null>(null);
	// A response that belongs to a superseded request must not be applied. Only a
	// task or workspace switch invalidates across kinds.
	const requestTokenRef = useRef({ tail: 0, older: 0, live: 0 });
	// What a render-time flag cannot answer: whether a read is still in flight when
	// the next poll fires. Each flag is stamped with the request token that set it,
	// because a read superseded by a card switch must stop blocking: one reused
	// hook instance serves every card, and a previous card's in-flight read used to
	// hold the new card's own first read off, leaving an idle card blank with
	// nothing left to retry it.
	const busyRef = useRef({ tail: false, older: false, live: false });
	const busyTokenRef = useRef({ tail: 0, older: 0, live: 0 });
	// The read itself, per kind, while it runs. A caller that must not displace one
	// can wait for it instead of giving up on it; `busyRef` alone cannot express that,
	// because it answers "is something running", not "when does it land".
	const inFlightRef = useRef<{
		[K in TranscriptReadKind]: Promise<RuntimeTaskTranscriptResponse | null> | null;
	}>({
		tail: null,
		older: null,
		live: null,
	});
	const isMountedRef = useRef(true);
	// The state as of the last *write*, not the last render. React renders
	// asynchronously, and a caller that continues in a microtask - a catch-up loop
	// reading the flag the previous round just applied - runs before the component
	// re-renders or flushes its effects, so a ref synced from state in `useEffect`
	// would hand it the value from before that round. Every write goes through
	// `applyEntries`/`applyMeta`, which set the ref and the state together.
	const entriesRef = useRef<RuntimeTranscriptEntry[]>(entries);
	const metaRef = useRef<TranscriptPageMeta | null>(meta);

	useEffect(() => {
		isMountedRef.current = true;
		return () => {
			isMountedRef.current = false;
		};
	}, []);

	const applyEntries = useCallback((next: RuntimeTranscriptEntry[]) => {
		entriesRef.current = next;
		setEntries(next);
	}, []);

	const applyMeta = useCallback((next: TranscriptPageMeta | null) => {
		metaRef.current = next;
		setMeta(next);
	}, []);

	const isStale = useCallback((kind: TranscriptReadKind, token: number, requestedScope: string) => {
		return !isMountedRef.current || requestTokenRef.current[kind] !== token || scopeKeyRef.current !== requestedScope;
	}, []);

	/** True only while the in-flight read is still the current one for its kind. */
	const isBusy = useCallback(
		(kind: TranscriptReadKind) =>
			busyRef.current[kind] && busyTokenRef.current[kind] === requestTokenRef.current[kind],
		[],
	);

	const read = useCallback(
		(
			cursor: {
				before?: string | null;
				after?: string | null;
				limit?: number;
			},
			kind: TranscriptReadKind,
		): Promise<RuntimeTaskTranscriptResponse | null> => {
			if (!taskId || !workspaceId || !enabled) {
				return Promise.resolve(null);
			}
			const requestedScope = scopeKey;
			const requestId = requestTokenRef.current[kind] + 1;
			requestTokenRef.current[kind] = requestId;
			busyRef.current[kind] = true;
			busyTokenRef.current[kind] = requestId;
			const attempt = (async () => {
				try {
					const client = getRuntimeTrpcClient(workspaceId);
					const response = await client.runtime.taskTranscript.query({ taskId, ...cursor });
					return isStale(kind, requestId, requestedScope) ? null : response;
				} finally {
					// Only the request that raised this flag may clear it: a superseded
					// read returning late must not free a read that is genuinely running.
					if (busyTokenRef.current[kind] === requestId) {
						busyRef.current[kind] = false;
					}
				}
			})();
			// Published before the first await, so a caller that starts afterwards
			// still sees this read as outstanding.
			inFlightRef.current[kind] = attempt;
			return attempt;
		},
		[enabled, isStale, scopeKey, taskId, workspaceId],
	);

	/**
	 * Waits out the reads that are already running, without displacing them. Their
	 * responses describe the live edge as it looked when they were sent, so a caller
	 * that wants to catch up to *now* has to let them land first - and a caller that
	 * cannot afford to skip the catch-up at all (a turn that just ended) has to wait
	 * rather than refuse, because nothing else is coming.
	 */
	const awaitOutstandingReads = useCallback(async (): Promise<void> => {
		for (const kind of TRANSCRIPT_READ_KINDS) {
			const outstanding = inFlightRef.current[kind];
			if (!outstanding) {
				continue;
			}
			try {
				await outstanding;
			} catch {
				// The read surfaced its own failure; waiting for it is still over.
			}
		}
	}, []);

	const loadNewest = useCallback(async (): Promise<boolean> => {
		const response = await read({}, "tail");
		if (!response) {
			return false;
		}
		applyEntries(response.entries);
		applyMeta(toMeta(response));
		setError(response.error ?? null);
		return true;
	}, [applyEntries, applyMeta, read]);

	const loadOlder = useCallback(async (): Promise<boolean> => {
		if (isLoadingOlder || isBusy("older") || !enabled) {
			return false;
		}
		// The window already reported itself full, so another page would be refused
		// again - asking twice only refetches a page that cannot be shown.
		if (windowNote !== null) {
			return false;
		}
		// The displayed edge, so a page trimmed by the client limit is simply
		// where reading continues from rather than a cursor nobody can resolve. Read
		// from the freshest state: a live round that was already in flight when this
		// click landed may have committed by now, and paging from an edge that left the
		// screen would walk the same page twice.
		const before = entriesRef.current[0]?.id ?? meta?.prevCursor ?? null;
		if (!before) {
			return false;
		}
		setIsLoadingOlder(true);
		try {
			const response = await read({ before }, "older");
			if (!response) {
				// Superseded by a task switch or a jump, so nothing was prepended -
				// the caller has to know, because it already staked the scroll
				// position on a page that is never coming.
				return false;
			}
			// Merged into what is on screen now, not into this render's entries. The
			// poll stands down while an older read runs, but a live or tail read that
			// started *before* this one can still land first, and merging into the
			// snapshot this click started from would drop those rows while `meta` had
			// already moved on with them - and an idle card has no next poll to fetch
			// them back.
			const merge = mergeTranscriptEntries(entriesRef.current, response.entries, "above");
			// Applied before deciding how to report it, blocked or not: on a partial
			// fit the newest rows of the older page belong at the front of the window,
			// and a repeated id may carry the tool result the reader is waiting on.
			// Dropping the result here would show a page that never arrived while
			// returning true, so the panel would hold a scroll stake for nothing.
			applyEntries(merge.entries);
			if (merge.blocked) {
				// The rest of this page, and everything older than it, cannot be shown.
				// `added > 0` still means rows landed, which is exactly what the panel
				// needs to keep or release the scroll position it staked.
				setWindowNote(TRANSCRIPT_WINDOW_FULL_MESSAGE);
				if (metaRef.current) {
					applyMeta({ ...metaRef.current, hasOlder: false });
				}
				return merge.added > 0;
			}
			setWindowNote(null);
			const shownMeta = metaRef.current;
			applyMeta(
				shownMeta
					? {
							...toMeta(response),
							// A cursor the server cannot see means the older history is
							// outside what Kanban reads: stop here and say so.
							hasOlder: response.cursorUnresolved ? false : response.hasOlder,
							nextCursor: shownMeta.nextCursor,
							// An older page always reports newer activity past it, which is
							// true of the server and irrelevant to a reader who is already at
							// the live end: only the live edge may clear this flag.
							hasNewer: shownMeta.hasNewer,
							turn: response.turn ?? shownMeta.turn,
						}
					: toMeta(response),
			);
			setError(response.error ?? null);
			// Whether the page prepended anything, not merely whether it was refused: a
			// page can legitimately come back empty (a cursor the server can no longer
			// see after a resume starts a new session) or be entirely rows already on
			// screen. The panel releases the staked reading position on `false`, and the
			// anchor is only retired by a page that changed the first row, so reporting a
			// page that landed nothing keeps the anchor armed - which parks the layout
			// effect in its pending branch and silently stops live-follow from scrolling
			// new entries into view when the reader returns to the bottom.
			return merge.added > 0;
		} catch (loadError) {
			if (isMountedRef.current) {
				setError(loadError instanceof Error ? loadError.message : String(loadError));
			}
			return false;
		} finally {
			if (isMountedRef.current) {
				setIsLoadingOlder(false);
			}
		}
	}, [applyEntries, applyMeta, enabled, isBusy, isLoadingOlder, meta?.prevCursor, read, windowNote]);

	/**
	 * Pulls what is newer than the newest entry shown, plus anything still open,
	 * in one bounded page.
	 *
	 * The cursor is the newest entry alone unless an open tool row sits close enough
	 * to the live edge for one page to reach both. A tool call the browser caught in
	 * flight is the same entry the agent will later answer, and `after` that entry's
	 * id excludes it, so the page has to start before it or the row sits showing
	 * "running" with no output. That anchor is only worth having while it can still
	 * reach the live edge, though: a session interrupted mid-call leaves a row that
	 * never gets a result, and once more than a page of activity has piled up behind
	 * it the anchor refetches the same hundred entries every round with `hasNewer`
	 * stuck true - the live end is never followed again. Such a row is provably
	 * unanswered, because a result would have been folded into it before anything
	 * else was written, so it stops anchoring and the live end takes over.
	 */
	const followLive = useCallback(async (): Promise<boolean> => {
		const shown = entriesRef.current;
		const newestId = shown.at(-1)?.id ?? null;
		if (newestId === null) {
			await loadNewest();
			return metaRef.current?.hasNewer ?? false;
		}
		// The oldest open row a bounded page can still reach from the live edge.
		const reachable = Math.max(0, shown.length - TRANSCRIPT_LIVE_PAGE_ENTRIES);
		let openIndex = -1;
		for (let index = reachable; index < shown.length; index += 1) {
			const entry = shown[index];
			if (entry && isOpenToolEntry(entry)) {
				openIndex = index;
				break;
			}
		}
		// An open row at the very front is older than any page this browser can ask
		// for by cursor, so re-read the newest page and merge it instead: that
		// updates the row without dropping anything already on screen, and only while
		// one page still holds everything this window shows.
		const reReadNewestPage = openIndex === 0 && shown.length <= TRANSCRIPT_LIVE_PAGE_ENTRIES;
		const cursorRequested = reReadNewestPage
			? null
			: ((openIndex > 0 ? shown[openIndex - 1]?.id : undefined) ?? newestId);
		const response = await read(
			cursorRequested === null
				? { limit: TRANSCRIPT_LIVE_PAGE_ENTRIES }
				: { after: cursorRequested, limit: TRANSCRIPT_LIVE_PAGE_ENTRIES },
			"live",
		);
		if (!response) {
			// Superseded, so this round applied nothing and reports nothing about the
			// live edge; the caller stops rather than looping on a stale flag.
			return false;
		}
		if (cursorRequested !== null && response.cursorUnresolved) {
			// The entry this browser holds is gone from the readable window (a resume
			// started a new session), so there is nothing to stitch: re-open on the
			// newest page.
			await loadNewest();
			return metaRef.current?.hasNewer ?? false;
		}
		if (response.entries.length > 0) {
			applyEntries(mergeTranscriptEntries(entriesRef.current, response.entries, "below").entries);
		}
		const shownMeta = metaRef.current;
		applyMeta(
			shownMeta
				? { ...toMeta(response), prevCursor: shownMeta.prevCursor, hasOlder: shownMeta.hasOlder }
				: toMeta(response),
		);
		// A read that answered has nothing to warn about. `loadNewest` and `loadOlder`
		// already rewrite `error` from their own responses; a live round that left the
		// previous failure in place kept the banner - and a banner whose dismiss button
		// runs this same code could never clear itself.
		setError(response.error ?? null);
		// Returned rather than re-read from `metaRef` by the caller, so a catch-up loop
		// cannot be one render behind the round that decided it.
		return response.hasNewer;
	}, [applyEntries, applyMeta, loadNewest, read]);

	const refresh = useCallback(async (): Promise<void> => {
		// Live catch-up never displaces a read the reader started.
		if (isLoading || isBusy("older") || isBusy("tail") || isBusy("live")) {
			return;
		}
		setIsRefreshing(true);
		try {
			await followLive();
		} catch (refreshError) {
			if (isMountedRef.current) {
				setError(refreshError instanceof Error ? refreshError.message : String(refreshError));
			}
		} finally {
			if (isMountedRef.current) {
				setIsRefreshing(false);
			}
		}
	}, [followLive, isBusy, isLoading]);

	/**
	 * Walks forward to the live edge in bounded rounds. One page per round is what a
	 * poll promises and can afford, because another poll follows; a turn that has
	 * ended, or a panel that was hidden while one ended, has nothing else coming, and
	 * the entries it left unread are exactly the ones the reader is waiting for.
	 */
	const catchUpLive = useCallback(async (): Promise<void> => {
		// Unlike a poll, which is one round of a conversation that will be asked again
		// in 2.5 seconds and can afford to stand down when the reader is busy paging,
		// this is the last read a finished turn will ever get. Refusing it because a
		// read was already running dropped the turn's tail for good: the key had been
		// spent, and polling is off once the session stopped working. So wait instead.
		await awaitOutstandingReads();
		if (!isMountedRef.current) {
			return;
		}
		setIsRefreshing(true);
		try {
			for (let round = 0; round < TRANSCRIPT_CATCH_UP_ROUNDS; round += 1) {
				if (!(await followLive())) {
					return;
				}
			}
		} catch (catchUpError) {
			// A round that failed outright (the transport, not an empty page) still has
			// to say so, or the header would read as a turn that ended quietly.
			if (isMountedRef.current) {
				setError(catchUpError instanceof Error ? catchUpError.message : String(catchUpError));
			}
		} finally {
			if (isMountedRef.current) {
				setIsRefreshing(false);
			}
		}
	}, [awaitOutstandingReads, followLive]);

	const jumpToLatest = useCallback(async (): Promise<void> => {
		if (isLoading || isBusy("tail")) {
			return;
		}
		// A jump belongs to the live end: an older page still on its way and a live
		// catch-up from before the press both describe where the reader was.
		requestTokenRef.current.older += 1;
		requestTokenRef.current.live += 1;
		setWindowNote(null);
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
			applyEntries([]);
			applyMeta(null);
			setError(null);
			setWindowNote(null);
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
	}, [applyEntries, applyMeta, enabled, loadNewest, scopeKey]);

	// A turn that just ended wrote its last entries after the previous poll, so
	// the session record changing state pulls whatever is new.
	//
	// The key is consumed only while the panel can act on it. A turn that ended while
	// the tab was hidden would otherwise be marked seen without anything being read,
	// and nothing pulls afterwards: the scope effect short-circuits because this card
	// is already loaded, and polling is off for a session that stopped working. The
	// reader gets a header saying the turn finished above a transcript missing its
	// last entries - with no newer-activity banner either, because no response ever
	// described the live edge.
	const turnKeyRef = useRef<string | null>(null);
	useEffect(() => {
		if (turnKeyRef.current === turnKey) {
			return;
		}
		if (!enabled) {
			return;
		}
		const first = turnKeyRef.current === null;
		// Consumed here rather than after the catch-up resolves, because the catch-up
		// always runs now: it waits out whatever read is in flight instead of refusing,
		// so the key buys a read instead of being spent on a refusal.
		turnKeyRef.current = turnKey;
		if (!first) {
			void catchUpLive();
		}
	}, [enabled, catchUpLive, turnKey]);

	useInterval(
		() => {
			// The reader's own reads win the lane: a poll that fired while an older
			// page or a jump was in flight is dropped rather than racing it.
			if (!enabled || isLoading || isBusy("older") || isBusy("tail") || isBusy("live")) {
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
		// A window note outranks the server's note: it is about what this browser can
		// hold, which the server cannot see.
		message: windowNote ?? meta?.message ?? null,
		error,
		turn: meta?.turn ?? null,
		loadOlder,
		jumpToLatest,
		refresh,
	};
}
