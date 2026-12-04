import { act, useEffect } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { RuntimeTaskTranscriptResponse, RuntimeTranscriptEntry } from "@/runtime/types";
import { mergeTranscriptEntries, useTaskTranscript } from "@/runtime/use-task-transcript";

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
	hasOlder: boolean;
	hasNewer: boolean;
	isLoading: boolean;
	unsupported: string | null;
	message: string | null;
}

const EMPTY_SNAPSHOT: Snapshot = {
	ids: [],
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
			hasOlder: transcript.hasOlder,
			hasNewer: transcript.hasNewer,
			isLoading: transcript.isLoading,
			unsupported: transcript.unsupported,
			message: transcript.message,
		});
	}, [
		transcript.entries,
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
	it("drops ids already on screen instead of repeating them", () => {
		const existing = [entry("a"), entry("b")];
		const merged = mergeTranscriptEntries(existing, [entry("b"), entry("c")], "below");

		expect(merged.entries.map((item) => item.id)).toEqual(["a", "b", "c"]);
		expect(merged.added).toBe(1);
	});

	it("prepends older pages and keeps the order", () => {
		const merged = mergeTranscriptEntries([entry("c")], [entry("a"), entry("b")], "above");
		expect(merged.entries.map((item) => item.id)).toEqual(["a", "b", "c"]);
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
