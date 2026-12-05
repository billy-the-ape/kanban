import { act, useEffect } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { RuntimeTaskTranscriptResponse, RuntimeTranscriptEntry } from "@/runtime/types";
import {
	mergeTranscriptEntries,
	TRANSCRIPT_CLIENT_ENTRY_LIMIT,
	useTaskTranscript,
} from "@/runtime/use-task-transcript";

const transcriptQueryMock = vi.hoisted(() => vi.fn());

vi.mock("@/runtime/trpc-client", () => ({
	getRuntimeTrpcClient: () => ({
		runtime: {
			taskTranscript: { query: transcriptQueryMock },
		},
	}),
}));

/**
 * AA-ACTIVITY: the browser side of the transcript has three promises worth
 * pinning down: open on the newest page, never show a duplicate entry or another
 * card's entry, and page older history from what the reader is actually looking
 * at. These tests drive the hook through a real root and a mocked runtime
 * client, so the request shape the server receives is asserted too.
 */

function entry(id: string, text = `entry ${id}`): RuntimeTranscriptEntry {
	return {
		id,
		kind: "assistant",
		ts: 1000,
		text,
		textTruncated: false,
		toolName: null,
		toolCallId: null,
		toolInput: null,
		toolInputTruncated: false,
		toolOutput: null,
		toolOutputTruncated: false,
		toolStatus: null,
	};
}

function page(overrides: Partial<RuntimeTaskTranscriptResponse> = {}): RuntimeTaskTranscriptResponse {
	const entries = overrides.entries ?? [];
	return {
		ok: true,
		taskId: "task-a",
		agentId: "pi",
		sessionId: "kanban-session",
		entries,
		prevCursor: entries[0]?.id ?? null,
		nextCursor: entries.at(-1)?.id ?? null,
		hasOlder: false,
		hasNewer: false,
		cursorUnresolved: false,
		turn: { state: "running", activityText: "Pi is working" },
		unsupported: null,
		message: null,
		...overrides,
	};
}

interface Snapshot {
	ids: string[];
	texts: (string | null)[];
	error: string | null;
	hasOlder: boolean;
	hasNewer: boolean;
	isLoading: boolean;
	unsupported: string | null;
	message: string | null;
}

const EMPTY_SNAPSHOT: Snapshot = {
	ids: [],
	texts: [],
	error: null,
	hasOlder: false,
	hasNewer: false,
	isLoading: false,
	unsupported: null,
	message: null,
};

function Harness({
	taskId,
	enabled = true,
	pollIntervalMs = null,
	turnKey = null,
	onSnapshot,
	controls,
}: {
	taskId: string;
	enabled?: boolean;
	pollIntervalMs?: number | null;
	turnKey?: string | null;
	onSnapshot: (snapshot: Snapshot) => void;
	controls: { current: ReturnType<typeof useTaskTranscript> | null };
}): React.ReactElement {
	const transcript = useTaskTranscript({
		taskId,
		workspaceId: "project-1",
		enabled,
		pollIntervalMs,
		turnKey,
	});
	controls.current = transcript;
	useEffect(() => {
		onSnapshot({
			ids: transcript.entries.map((item) => item.id),
			texts: transcript.entries.map((item) => item.text),
			error: transcript.error,
			hasOlder: transcript.hasOlder,
			hasNewer: transcript.hasNewer,
			isLoading: transcript.isLoading,
			unsupported: transcript.unsupported,
			message: transcript.message,
		});
	}, [
		transcript.entries,
		transcript.error,
		transcript.hasNewer,
		transcript.hasOlder,
		transcript.isLoading,
		transcript.message,
		transcript.unsupported,
		onSnapshot,
	]);
	return <div data-testid="count">{transcript.entries.length}</div>;
}

describe("mergeTranscriptEntries", () => {
	it("replaces a row it already shows instead of repeating or ignoring it", () => {
		const existing = [entry("a"), entry("b")];
		const updatedB = { ...entry("b", "answered"), toolStatus: "completed" as const };
		const merged = mergeTranscriptEntries(existing, [updatedB, entry("c")], "below");

		// Both servers fold a tool result into the entry they first wrote, so a
		// repeated id is the same row with its answer, not a duplicate.
		expect(merged.entries.map((item) => item.id)).toEqual(["a", "b", "c"]);
		expect(merged.entries[1]?.text).toBe("answered");
		expect(merged.entries[1]?.toolStatus).toBe("completed");
		expect(merged.added).toBe(1);
		expect(merged.updated).toBe(1);
	});

	it("prepends older pages and keeps the order", () => {
		const merged = mergeTranscriptEntries([entry("c")], [entry("a"), entry("b")], "above");
		expect(merged.entries.map((item) => item.id)).toEqual(["a", "b", "c"]);
	});

	it("takes only the part of an older page that fits in the window", () => {
		const existing = Array.from({ length: TRANSCRIPT_CLIENT_ENTRY_LIMIT - 10 }, (_, index) => entry(`e${index}`));
		const incoming = Array.from({ length: 40 }, (_, index) => entry(`older-${index}`));

		const merged = mergeTranscriptEntries(existing, incoming, "above");

		// Only the newest 10 of the older page fit, and the window says it is full
		// rather than pretending there is nothing older.
		expect(merged.entries.length).toBe(TRANSCRIPT_CLIENT_ENTRY_LIMIT);
		expect(merged.entries[0]?.id).toBe("older-30");
		expect(merged.added).toBe(10);
		expect(merged.blocked).toBe(true);
	});

	it("refuses to page once the window is full instead of dropping the page it added", () => {
		const existing = Array.from({ length: TRANSCRIPT_CLIENT_ENTRY_LIMIT }, (_, index) => entry(`e${index}`));
		const incoming = Array.from({ length: 40 }, (_, index) => entry(`older-${index}`));

		const merged = mergeTranscriptEntries(existing, incoming, "above");

		// Trimming the front here would slice back off the page just prepended, so
		// entries[0] never moves and every click refetches the same page.
		expect(merged.entries.map((item) => item.id)).toEqual(existing.map((item) => item.id));
		expect(merged.added).toBe(0);
		expect(merged.blocked).toBe(true);
	});
});

describe("useTaskTranscript", () => {
	let container: HTMLDivElement;
	let root: Root;
	let controls: { current: ReturnType<typeof useTaskTranscript> | null };
	let snapshot: Snapshot;

	beforeEach(() => {
		container = document.createElement("div");
		document.body.appendChild(container);
		root = createRoot(container);
		controls = { current: null };
		snapshot = EMPTY_SNAPSHOT;
		transcriptQueryMock.mockReset();
	});

	afterEach(() => {
		act(() => {
			root.unmount();
		});
		container.remove();
	});

	function write(next: Snapshot) {
		snapshot = next;
	}

	async function mount(props: {
		taskId: string;
		enabled?: boolean;
		pollIntervalMs?: number | null;
		turnKey?: string | null;
	}) {
		await act(async () => {
			root.render(<Harness {...props} onSnapshot={write} controls={controls} />);
		});
		return () => snapshot;
	}

	it("opens on the newest page without a cursor", async () => {
		transcriptQueryMock.mockResolvedValue(page({ entries: [entry("e3"), entry("e4")], hasOlder: true }));

		const read = await mount({ taskId: "task-a" });

		expect(transcriptQueryMock).toHaveBeenCalledWith({ taskId: "task-a" });
		await vi.waitFor(() => expect(read().ids).toEqual(["e3", "e4"]));
		expect(read().hasOlder).toBe(true);
	});

	it("appends live entries without duplicating what is on screen", async () => {
		transcriptQueryMock
			.mockResolvedValueOnce(page({ entries: [entry("e1"), entry("e2")] }))
			.mockResolvedValueOnce(page({ entries: [entry("e2"), entry("e3")] }))
			.mockResolvedValueOnce(page({ entries: [entry("e3"), entry("e4")] }));

		const read = await mount({ taskId: "task-a" });
		await vi.waitFor(() => expect(read().ids).toEqual(["e1", "e2"]));

		await act(async () => {
			await controls.current?.refresh();
		});
		expect(read().ids).toEqual(["e1", "e2", "e3"]);
		// Live catch-up asks for what is newer than the newest entry shown.
		expect(transcriptQueryMock).toHaveBeenLastCalledWith({ taskId: "task-a", after: "e2", limit: 100 });

		await act(async () => {
			await controls.current?.refresh();
		});
		expect(read().ids).toEqual(["e1", "e2", "e3", "e4"]);
	});

	it("re-fetches a tool row that is still waiting for its result", async () => {
		const runningTool = {
			...entry("t1"),
			kind: "tool" as const,
			toolName: "bash",
			toolStatus: "running" as const,
			toolOutput: null,
		};
		transcriptQueryMock.mockResolvedValueOnce(page({ entries: [entry("a1"), runningTool] })).mockResolvedValueOnce(
			page({
				entries: [
					{ ...runningTool, toolStatus: "completed" as const, toolOutput: "40 tests passed" },
					entry("a2", "next step"),
				],
			}),
		);

		const read = await mount({ taskId: "task-a" });
		await vi.waitFor(() => expect(read().ids).toEqual(["a1", "t1"]));

		await act(async () => {
			await controls.current?.refresh();
		});

		// The page has to start before the open row, or its result is unreachable.
		expect(transcriptQueryMock).toHaveBeenLastCalledWith({ taskId: "task-a", after: "a1", limit: 100 });
		expect(read().ids).toEqual(["a1", "t1", "a2"]);
		const row = controls.current?.entries.find((item) => item.id === "t1");
		expect(row?.toolStatus).toBe("completed");
		expect(row?.toolOutput).toBe("40 tests passed");
	});

	it("re-reads the newest page when the oldest row shown is still open", async () => {
		const runningTool = {
			...entry("t1"),
			kind: "tool" as const,
			toolName: "bash",
			toolStatus: "running" as const,
			toolOutput: null,
		};
		transcriptQueryMock
			.mockResolvedValueOnce(page({ entries: [runningTool] }))
			.mockResolvedValueOnce(
				page({ entries: [{ ...runningTool, toolStatus: "failed" as const, toolOutput: "exit 1" }] }),
			);

		const read = await mount({ taskId: "task-a" });
		await vi.waitFor(() => expect(read().ids).toEqual(["t1"]));

		await act(async () => {
			await controls.current?.refresh();
		});

		// Nothing is older than an id this browser can ask past, so the newest page
		// is merged in place instead of a cursor that would skip the open row.
		expect(transcriptQueryMock).toHaveBeenLastCalledWith({ taskId: "task-a", limit: 100 });
		expect(controls.current?.entries.find((item) => item.id === "t1")?.toolStatus).toBe("failed");
	});

	it("walks older pages from the entry the reader is looking at", async () => {
		transcriptQueryMock
			.mockResolvedValueOnce(page({ entries: [entry("e5"), entry("e6")], hasOlder: true }))
			.mockResolvedValueOnce(page({ entries: [entry("e3"), entry("e4")], hasOlder: true }));

		const read = await mount({ taskId: "task-a" });
		await vi.waitFor(() => expect(read().ids).toEqual(["e5", "e6"]));

		await act(async () => {
			await controls.current?.loadOlder();
		});

		expect(transcriptQueryMock).toHaveBeenLastCalledWith({ taskId: "task-a", before: "e5" });
		expect(read().ids).toEqual(["e3", "e4", "e5", "e6"]);
		expect(read().hasOlder).toBe(true);
	});

	it("stops paging when the server cannot see the cursor any more", async () => {
		transcriptQueryMock
			.mockResolvedValueOnce(page({ entries: [entry("e5"), entry("e6")], hasOlder: true }))
			.mockResolvedValueOnce(
				page({
					entries: [entry("e5")],
					cursorUnresolved: true,
					message: "Older activity is not read into a page.",
				}),
			);

		const read = await mount({ taskId: "task-a" });
		await vi.waitFor(() => expect(read().ids).toEqual(["e5", "e6"]));

		await act(async () => {
			await controls.current?.loadOlder();
		});

		expect(read().hasOlder).toBe(false);
		expect(read().ids).toEqual(["e5", "e6"]);
	});

	it("re-opens on the newest page when a live cursor is gone", async () => {
		transcriptQueryMock
			.mockResolvedValueOnce(page({ entries: [entry("e1"), entry("e2")] }))
			.mockResolvedValueOnce(page({ entries: [entry("z1")], cursorUnresolved: true }))
			.mockResolvedValueOnce(page({ entries: [entry("z1"), entry("z2")] }));

		const read = await mount({ taskId: "task-a" });
		await vi.waitFor(() => expect(read().ids).toEqual(["e1", "e2"]));

		await act(async () => {
			await controls.current?.refresh();
		});

		// The unresolved cursor means the stitched page is meaningless, so the
		// newest page replaces it instead of appending to it.
		expect(read().ids).toEqual(["z1", "z2"]);
	});

	it("clears the previous card's entries when the card changes", async () => {
		transcriptQueryMock
			.mockResolvedValueOnce(page({ taskId: "task-a", entries: [entry("a1")] }))
			.mockResolvedValueOnce(page({ taskId: "task-b", entries: [entry("b1")] }));

		const read = await mount({ taskId: "task-a" });
		await vi.waitFor(() => expect(read().ids).toEqual(["a1"]));

		await mount({ taskId: "task-b" });

		await vi.waitFor(() => expect(read().ids).toEqual(["b1"]));
		expect(read().ids).not.toContain("a1");
		expect(transcriptQueryMock).toHaveBeenLastCalledWith({ taskId: "task-b" });
	});

	it("lands the older page a reader asked for while a poll fires", async () => {
		let releaseOlder: (value: RuntimeTaskTranscriptResponse) => void = () => undefined;
		const olderPromise = new Promise<RuntimeTaskTranscriptResponse>((resolve) => {
			releaseOlder = resolve;
		});
		transcriptQueryMock
			.mockResolvedValueOnce(page({ entries: [entry("e5"), entry("e6")], hasOlder: true }))
			.mockImplementation((input: { before?: string }) =>
				input.before ? olderPromise : Promise.resolve(page({ entries: [entry("e7", "polled newer")] })),
			);

		const read = await mount({ taskId: "task-a" });
		await vi.waitFor(() => expect(read().ids).toEqual(["e5", "e6"]));

		let olderApplied: boolean | null = null;
		let pending: Promise<void> = Promise.resolve();
		await act(async () => {
			pending = Promise.resolve(controls.current?.loadOlder()).then((applied) => {
				olderApplied = applied ?? false;
			});
			await Promise.resolve();
		});

		// A poll that fires mid-read is skipped rather than racing it, because its
		// response would otherwise be the one the shared counter kept.
		await act(async () => {
			await controls.current?.refresh();
		});
		expect(transcriptQueryMock.mock.calls.some((call) => (call[0] as { after?: string }).after !== undefined)).toBe(
			false,
		);

		releaseOlder(page({ entries: [entry("e3"), entry("e4")], hasOlder: true }));
		await act(async () => {
			await pending;
		});

		expect(olderApplied).toBe(true);
		expect(read().ids).toEqual(["e3", "e4", "e5", "e6"]);
	});

	it("does not discard an older page because a poll started first", async () => {
		let releaseOlder: (value: RuntimeTaskTranscriptResponse) => void = () => undefined;
		let releaseLive: (value: RuntimeTaskTranscriptResponse) => void = () => undefined;
		const olderPromise = new Promise<RuntimeTaskTranscriptResponse>((resolve) => {
			releaseOlder = resolve;
		});
		const livePromise = new Promise<RuntimeTaskTranscriptResponse>((resolve) => {
			releaseLive = resolve;
		});
		transcriptQueryMock
			.mockResolvedValueOnce(page({ entries: [entry("e5"), entry("e6")], hasOlder: true }))
			.mockImplementation((input: { before?: string; after?: string }) => {
				if (input.after) {
					return livePromise;
				}
				return olderPromise;
			});

		const read = await mount({ taskId: "task-a" });
		await vi.waitFor(() => expect(read().ids).toEqual(["e5", "e6"]));

		let olderApplied: boolean | null = null;
		let olderCall: Promise<void> = Promise.resolve();
		await act(async () => {
			// The poll goes out first, then the reader presses Load older.
			void controls.current?.refresh();
			await Promise.resolve();
			olderCall = Promise.resolve(controls.current?.loadOlder()).then((applied) => {
				olderApplied = applied ?? false;
			});
			await Promise.resolve();
		});

		releaseOlder(page({ entries: [entry("e3"), entry("e4")], hasOlder: false }));
		await act(async () => {
			await olderCall;
		});

		// Two kinds of read, two lanes: the later one cannot invalidate the earlier.
		expect(olderApplied).toBe(true);
		expect(read().ids).toEqual(["e3", "e4", "e5", "e6"]);

		releaseLive(page({ entries: [entry("e7", "polled newer")] }));
		await act(async () => {
			await Promise.resolve();
		});
		expect(read().ids).toContain("e7");
	});

	it("tells the panel when an older page landed nothing", async () => {
		transcriptQueryMock
			.mockResolvedValueOnce(page({ entries: [entry("e1")], hasOlder: true }))
			// A resume started a new session, so the cursor this browser would page
			// from is gone and the page comes back empty.
			.mockResolvedValueOnce(page({ entries: [], hasOlder: true, cursorUnresolved: true }))
			// A page of rows that are all already on screen lands nothing either.
			.mockResolvedValue(page({ entries: [entry("e1")], hasOlder: true }));

		const read = await mount({ taskId: "task-a" });
		await vi.waitFor(() => expect(read().ids).toEqual(["e1"]));

		// `false` is what releases the reading position the panel staked. Reporting a
		// page that landed nothing keeps the anchor armed, which parks the layout
		// effect in its pending branch and stops live-follow from following.
		let applied: boolean | null = null;
		await act(async () => {
			applied = (await controls.current?.loadOlder()) ?? null;
		});
		expect(applied).toBe(false);
		expect(read().ids).toEqual(["e1"]);

		let second: boolean | null = null;
		await act(async () => {
			second = (await controls.current?.loadOlder()) ?? null;
		});
		expect(second).toBe(false);
		expect(read().ids).toEqual(["e1"]);
	});

	it("keeps walking back after an older page has landed", async () => {
		transcriptQueryMock
			.mockResolvedValueOnce(page({ entries: [entry("e1"), entry("e2")], hasOlder: true }))
			.mockResolvedValueOnce(page({ entries: [entry("o1"), entry("o2")], hasOlder: true }))
			.mockResolvedValue(page({ entries: [entry("o0")], hasOlder: false }));

		const read = await mount({ taskId: "task-a" });
		await vi.waitFor(() => expect(read().ids).toEqual(["e1", "e2"]));

		await act(async () => {
			await controls.current?.loadOlder();
		});
		expect(read().ids).toEqual(["o1", "o2", "e1", "e2"]);

		await act(async () => {
			await controls.current?.loadOlder();
		});

		// The second page has to be asked for from the edge the reader is looking at
		// now. A cursor left behind by the first page refetches that page forever.
		expect(transcriptQueryMock).toHaveBeenLastCalledWith({ taskId: "task-a", before: "o1" });
		expect(read().ids).toEqual(["o0", "o1", "o2", "e1", "e2"]);
	});

	it("keeps an older page when a live poll lands after it", async () => {
		transcriptQueryMock
			.mockResolvedValueOnce(page({ entries: [entry("e1")], hasOlder: true }))
			.mockResolvedValueOnce(page({ entries: [entry("o1")], hasOlder: false }))
			.mockResolvedValue(page({ entries: [entry("e2", "live")] }));

		const read = await mount({ taskId: "task-a" });
		await vi.waitFor(() => expect(read().ids).toEqual(["e1"]));

		await act(async () => {
			await controls.current?.loadOlder();
		});
		expect(read().ids).toEqual(["o1", "e1"]);

		// A live round merges into what is on screen, and an idle card has no further
		// request coming to put a discarded page back.
		await act(async () => {
			await controls.current?.refresh();
		});
		expect(read().ids).toEqual(["o1", "e1", "e2"]);
	});

	it("keeps the live-edge flag when older history is loaded", async () => {
		transcriptQueryMock
			.mockResolvedValueOnce(page({ entries: [entry("e5"), entry("e6")], hasOlder: true, hasNewer: false }))
			.mockResolvedValueOnce(page({ entries: [entry("e3"), entry("e4")], hasOlder: true, hasNewer: true }));

		const read = await mount({ taskId: "task-a" });
		await vi.waitFor(() => expect(read().ids).toEqual(["e5", "e6"]));
		expect(read().hasNewer).toBe(false);

		await act(async () => {
			await controls.current?.loadOlder();
		});

		// An older page reports newer activity past it, which says nothing about a
		// reader who is already at the live end, and on an idle card no poll is
		// coming to correct it.
		expect(read().ids).toEqual(["e3", "e4", "e5", "e6"]);
		expect(read().hasNewer).toBe(false);
	});

	it("stops paging once the window is full and says why", async () => {
		const window = Array.from({ length: TRANSCRIPT_CLIENT_ENTRY_LIMIT }, (_, index) => entry(`e${index}`));
		transcriptQueryMock
			.mockResolvedValueOnce(page({ entries: window, hasOlder: true }))
			.mockResolvedValue(
				page({ entries: Array.from({ length: 40 }, (_, index) => entry(`older-${index}`)), hasOlder: true }),
			);

		const read = await mount({ taskId: "task-a" });
		await vi.waitFor(() => expect(read().ids.length).toBe(TRANSCRIPT_CLIENT_ENTRY_LIMIT));
		const oldest = read().ids[0];

		let applied: boolean | null = null;
		await act(async () => {
			applied = (await controls.current?.loadOlder()) ?? null;
		});

		expect(applied).toBe(false);
		expect(read().ids[0]).toBe(oldest);
		expect(read().hasOlder).toBe(false);
		expect(read().message).toContain("terminal");
		const calls = transcriptQueryMock.mock.calls.length;

		// A second click must not fetch the same unreachable page again.
		await act(async () => {
			await controls.current?.loadOlder();
		});
		expect(transcriptQueryMock.mock.calls.length).toBe(calls);
	});

	it("lands the part of an older page that fits, then stops paging there", async () => {
		const shown = Array.from({ length: TRANSCRIPT_CLIENT_ENTRY_LIMIT - 10 }, (_, index) => entry(`e${index}`));
		const olderPage = Array.from({ length: 40 }, (_, index) => entry(`older-${index}`));
		transcriptQueryMock
			.mockResolvedValueOnce(page({ entries: shown, hasOlder: true }))
			.mockResolvedValue(page({ entries: olderPage, hasOlder: true }));

		const read = await mount({ taskId: "task-a" });
		await vi.waitFor(() => expect(read().ids.length).toBe(TRANSCRIPT_CLIENT_ENTRY_LIMIT - 10));

		let applied: boolean | null = null;
		await act(async () => {
			applied = (await controls.current?.loadOlder()) ?? null;
		});

		// `true` is the panel's signal that rows really landed, so it keeps the
		// scroll position it staked before the fetch; the newest 10 of the page fit.
		expect(applied).toBe(true);
		expect(read().ids.length).toBe(TRANSCRIPT_CLIENT_ENTRY_LIMIT);
		expect(read().ids[0]).toBe("older-30");
		expect(read().ids[1]).toBe("older-31");
		expect(read().hasOlder).toBe(false);
		expect(read().message).toContain("terminal");
	});

	it("keeps the in-place updates of a page the full window could not take", async () => {
		// The last row shown is a tool call still waiting for its result.
		const openTool = entry("t1", "running");
		const shown = [
			...Array.from({ length: TRANSCRIPT_CLIENT_ENTRY_LIMIT - 1 }, (_, index) => entry(`e${index}`)),
			openTool,
		];
		const fresh = Array.from({ length: 40 }, (_, index) => entry(`older-${index}`));
		transcriptQueryMock.mockResolvedValueOnce(page({ entries: shown, hasOlder: true })).mockResolvedValue(
			page({
				// Nothing here fits, but one row is a tool result for something
				// already on screen.
				entries: [{ ...openTool, text: "answered", toolStatus: "completed" }, ...fresh],
				hasOlder: true,
			}),
		);

		const read = await mount({ taskId: "task-a" });
		await vi.waitFor(() => expect(read().ids.length).toBe(TRANSCRIPT_CLIENT_ENTRY_LIMIT));

		let applied: boolean | null = null;
		await act(async () => {
			applied = (await controls.current?.loadOlder()) ?? null;
		});

		// Nothing was prepended, so the panel must release the scroll position it
		// staked...
		expect(applied).toBe(false);
		expect(read().ids).toEqual(shown.map((item) => item.id));
		// ...but the row updated in place cannot be thrown away with the page.
		expect(read().texts[TRANSCRIPT_CLIENT_ENTRY_LIMIT - 1]).toBe("answered");
	});

	it("loads the new card while the previous card's read is still running", async () => {
		let releaseCardA: (value: RuntimeTaskTranscriptResponse) => void = () => undefined;
		transcriptQueryMock
			.mockImplementationOnce(
				() =>
					// Card A's tail read hangs: an OpenCode export can take seconds.
					new Promise<RuntimeTaskTranscriptResponse>((resolve) => {
						releaseCardA = resolve;
					}),
			)
			.mockImplementation((input: { taskId: string }) =>
				Promise.resolve(page({ taskId: input.taskId, entries: [entry("b1", "second card")] })),
			);

		await mount({ taskId: "task-a" });
		await vi.waitFor(() => expect(transcriptQueryMock.mock.calls.length).toBe(1));

		const readCardB = await mount({ taskId: "task-b" });

		// The stale read is dropped, but it must not hold the new card's own read
		// off, or an idle card sits on an empty panel until it is reselected.
		await vi.waitFor(() => expect(readCardB().ids).toEqual(["b1"]));
		releaseCardA(page({ taskId: "task-a", entries: [entry("a1", "first card")] }));
		await act(async () => {
			await Promise.resolve();
		});
		expect(readCardB().ids).toEqual(["b1"]);
	});

	it("clears a failed poll once the transcript moves on", async () => {
		transcriptQueryMock
			.mockResolvedValueOnce(page({ entries: [entry("e1")] }))
			.mockRejectedValueOnce(new Error("runtime unavailable"))
			.mockResolvedValue(page({ entries: [entry("e2", "back to normal")] }));

		const read = await mount({ taskId: "task-a" });
		await vi.waitFor(() => expect(read().ids).toEqual(["e1"]));

		await act(async () => {
			await controls.current?.refresh();
		});
		expect(read().error).toBe("runtime unavailable");

		// The banner's own dismiss button runs this same path, so a live round that
		// answered has to be what retires it.
		await act(async () => {
			await controls.current?.refresh();
		});
		expect(read().ids).toEqual(["e1", "e2"]);
		expect(read().error).toBeNull();
	});

	it("walks every page a finished turn left unread", async () => {
		transcriptQueryMock
			.mockResolvedValueOnce(page({ entries: [entry("a1")] }))
			.mockResolvedValueOnce(page({ entries: [entry("a2")], hasNewer: true }))
			.mockResolvedValue(page({ entries: [entry("a3")], hasNewer: false }));

		const read = await mount({ taskId: "task-a", turnKey: "running:1" });
		await vi.waitFor(() => expect(read().ids).toEqual(["a1"]));

		await mount({ taskId: "task-a", turnKey: "awaiting_review:1" });

		// Each round must ask past what the previous round actually applied, so a
		// second page is fetched from the new edge rather than the old one.
		await vi.waitFor(() => expect(read().ids).toEqual(["a1", "a2", "a3"]));
		expect(transcriptQueryMock.mock.calls.slice(1).map((call) => call[0]?.after)).toEqual(["a1", "a2"]);
	});

	it("catches a finished turn up when the panel becomes visible again", async () => {
		transcriptQueryMock
			.mockResolvedValueOnce(page({ entries: [entry("a1")] }))
			.mockResolvedValue(page({ entries: [entry("a2", "the last message")] }));

		const read = await mount({ taskId: "task-a", turnKey: "running:1" });
		await vi.waitFor(() => expect(read().ids).toEqual(["a1"]));

		// The turn ends while the reader is on another tab, so nothing may consume
		// the key: this panel cannot read, and this is the only signal coming.
		await mount({ taskId: "task-a", enabled: false, turnKey: "awaiting_review:1" });
		expect(transcriptQueryMock.mock.calls.length).toBe(1);

		// Coming back is the only chance to read what that turn wrote last - polling
		// is off for a session that already stopped working.
		await mount({ taskId: "task-a", turnKey: "awaiting_review:1" });
		await vi.waitFor(() => expect(read().ids).toEqual(["a1", "a2"]));
		expect(transcriptQueryMock).toHaveBeenLastCalledWith({ taskId: "task-a", after: "a1", limit: 100 });
	});

	it("catches up a turn that ends while a poll is still running", async () => {
		let releaseLive: ((value: RuntimeTaskTranscriptResponse) => void) | null = null;
		transcriptQueryMock
			.mockResolvedValueOnce(page({ entries: [entry("e1")] }))
			.mockImplementationOnce((input: { after?: string }) => {
				// A round that takes seconds, because an OpenCode export is being written.
				expect(input.after).toBe("e1");
				return new Promise<RuntimeTaskTranscriptResponse>((resolve) => {
					releaseLive = resolve;
				});
			})
			.mockResolvedValue(page({ entries: [entry("e1"), entry("t1", "the turn's last message")] }));

		const read = await mount({ taskId: "task-a", turnKey: "running:1" });
		await vi.waitFor(() => expect(read().ids).toEqual(["e1"]));

		let pollDone: Promise<void> = Promise.resolve();
		await act(async () => {
			pollDone = controls.current?.refresh() ?? Promise.resolve();
			await Promise.resolve();
		});
		expect(releaseLive).not.toBeNull();

		// The turn ends while that round is still outstanding. The response on its way
		// describes a live edge from before the turn ended, so the catch-up has to wait
		// for it rather than refuse it: this is the last read this turn will ever get,
		// because polling is off for a session that already stopped working.
		await mount({ taskId: "task-a", turnKey: "awaiting_review:1" });

		await act(async () => {
			releaseLive?.(page({ entries: [entry("e1")], hasNewer: false }));
			await pollDone;
		});
		await vi.waitFor(() => expect(read().ids).toEqual(["e1", "t1"]));
		expect(transcriptQueryMock).toHaveBeenLastCalledWith({ taskId: "task-a", after: "e1", limit: 100 });
	});

	it("stops anchoring live catch-up to a tool row the run left behind", async () => {
		const orphan = { ...entry("t1"), kind: "tool" as const, toolName: "bash", toolStatus: "running" as const };
		const shown = [orphan, ...Array.from({ length: 150 }, (_, index) => entry(`a${index}`))];
		transcriptQueryMock
			.mockResolvedValueOnce(page({ entries: shown, hasOlder: true }))
			.mockResolvedValue(page({ entries: [entry("a150", "still going")], hasOlder: true }));

		const read = await mount({ taskId: "task-a" });
		await vi.waitFor(() => expect(read().ids.length).toBe(151));

		await act(async () => {
			await controls.current?.refresh();
		});

		// A session interrupted mid-call leaves a row that never gets its result, and
		// 150 entries have piled up behind it. Anchoring to it would refetch the same
		// hundred entries on every round and never reach the live end again.
		expect(transcriptQueryMock).toHaveBeenLastCalledWith({ taskId: "task-a", after: "a149", limit: 100 });
		expect(read().ids.at(-1)).toBe("a150");
	});

	it("merges an older page into what is on screen, not into what was", async () => {
		let releaseLive: ((value: RuntimeTaskTranscriptResponse) => void) | null = null;
		let releaseOlder: ((value: RuntimeTaskTranscriptResponse) => void) | null = null;
		transcriptQueryMock
			.mockResolvedValueOnce(page({ entries: [entry("e1"), entry("e2")], hasOlder: true }))
			.mockImplementation((input: { after?: string; before?: string }) => {
				if (input.after === "e2") {
					return new Promise<RuntimeTaskTranscriptResponse>((resolve) => {
						releaseLive = resolve;
					});
				}
				return new Promise<RuntimeTaskTranscriptResponse>((resolve) => {
					releaseOlder = resolve;
				});
			});

		const read = await mount({ taskId: "task-a" });
		await vi.waitFor(() => expect(read().ids).toEqual(["e1", "e2"]));

		let liveDone: Promise<void> = Promise.resolve();
		let olderDone: Promise<boolean> = Promise.resolve(false);
		await act(async () => {
			// A live round already in flight when the reader clicks, and the older page
			// it does not know about.
			const manager = controls.current;
			if (manager) {
				liveDone = manager.refresh();
				olderDone = manager.loadOlder();
			}
			await Promise.resolve();
		});
		expect(releaseLive).not.toBeNull();
		expect(releaseOlder).not.toBeNull();

		// The live page commits first, then the reader's page arrives.
		await act(async () => {
			releaseLive?.(page({ entries: [entry("e3", "live")] }));
			await liveDone;
		});
		expect(read().ids).toEqual(["e1", "e2", "e3"]);

		await act(async () => {
			releaseOlder?.(page({ entries: [entry("e0", "older")], hasOlder: false }));
			await olderDone;
		});

		// Merging into the snapshot the click started from would publish ["e0","e1",
		// "e2"] here and drop the live row for good on an idle card.
		expect(read().ids).toEqual(["e0", "e1", "e2", "e3"]);
	});

	it("surfaces the fallback reason so the panel can offer the terminal", async () => {
		transcriptQueryMock.mockResolvedValue(
			page({ entries: [], unsupported: "agent", message: "claude does not expose a structured history to Kanban." }),
		);

		const read = await mount({ taskId: "task-a" });

		await vi.waitFor(() => expect(read().unsupported).toBe("agent"));
		expect(read().message).toContain("structured history");
	});

	it("pulls the newest entries again when the turn state changes", async () => {
		transcriptQueryMock
			.mockResolvedValueOnce(page({ entries: [entry("e1")] }))
			.mockResolvedValueOnce(
				page({ entries: [entry("e2")], turn: { state: "awaiting_review", activityText: "Final: done" } }),
			);

		await mount({ taskId: "task-a", turnKey: "running" });
		await vi.waitFor(() => expect(transcriptQueryMock).toHaveBeenCalledTimes(1));

		await act(async () => {
			root.render(<Harness taskId="task-a" turnKey="awaiting_review" onSnapshot={write} controls={controls} />);
		});

		await vi.waitFor(() => expect(transcriptQueryMock).toHaveBeenCalledTimes(2));
		expect(transcriptQueryMock).toHaveBeenLastCalledWith({ taskId: "task-a", after: "e1", limit: 100 });
	});
});
