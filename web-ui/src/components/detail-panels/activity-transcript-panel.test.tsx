import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { ActivityTranscriptPanel } from "@/components/detail-panels/activity-transcript-panel";
import type { RuntimeTaskSessionSummary, RuntimeTaskTranscriptResponse, RuntimeTranscriptEntry } from "@/runtime/types";

const transcriptQueryMock = vi.hoisted(() => vi.fn());
const openTerminalMock = vi.hoisted(() => vi.fn());
const stopSessionMock = vi.hoisted(() => vi.fn());

vi.mock("@/runtime/trpc-client", () => ({
	getRuntimeTrpcClient: () => ({
		runtime: {
			taskTranscript: { query: transcriptQueryMock },
		},
	}),
}));

// The markdown renderer pulls a syntax-highlighter bundle that buys nothing in
// a jsdom test; the transcript's own behavior is what is under test here.
vi.mock("@/components/detail-panels/cline-markdown-content", () => ({
	ClineMarkdownContent: ({ content }: { content: string }) => <p>{content}</p>,
}));

/**
 * AA-ACTIVITY: what a reader actually judges this panel on: the newest activity
 * is on screen, tool noise is collapsed but reachable, a cut is labelled, the
 * terminal is offered whenever there is no history to read, and switching cards
 * cannot leave the previous card's conversation on screen.
 */

function entry(overrides: Partial<RuntimeTranscriptEntry> & { id: string }): RuntimeTranscriptEntry {
	return {
		kind: "assistant",
		ts: 1_700_000_000_000,
		text: null,
		textTruncated: false,
		toolName: null,
		toolCallId: null,
		toolInput: null,
		toolInputTruncated: false,
		toolOutput: null,
		toolOutputTruncated: false,
		toolStatus: null,
		...overrides,
	};
}

function page(overrides: Partial<RuntimeTaskTranscriptResponse> = {}): RuntimeTaskTranscriptResponse {
	const entries = overrides.entries ?? [];
	return {
		ok: true,
		taskId: "task-1",
		agentId: "pi",
		sessionId: "kanban-abc123456789",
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

function createSummary(state: RuntimeTaskSessionSummary["state"]): RuntimeTaskSessionSummary {
	return {
		taskId: "task-1",
		state,
		agentId: "pi",
		pid: 4321,
		workspacePath: "/tmp/task",
		startedAt: 1,
		updatedAt: 2,
		lastOutputAt: 2,
		reviewReason: null,
		exitCode: null,
		lastHookAt: null,
		latestHookActivity: null,
	};
}

function requireByText(container: HTMLElement, text: string): HTMLElement {
	const found = Array.from(container.querySelectorAll("*")).find((element) => element.textContent?.includes(text));
	if (!found) {
		throw new Error(`Expected text ${text} to be rendered.`);
	}
	return found as HTMLElement;
}

function requireButton(container: HTMLElement, label: string): HTMLButtonElement {
	const button = Array.from(container.querySelectorAll("button")).find(
		(candidate) => candidate.textContent?.trim() === label || candidate.getAttribute("aria-label") === label,
	);
	if (!button) {
		throw new Error(`Expected a button labelled ${label}.`);
	}
	return button as HTMLButtonElement;
}

function requireToolButton(container: HTMLElement, id: string): HTMLButtonElement {
	const button = container.querySelector<HTMLButtonElement>(`button[data-testid="activity-tool-${id}"]`);
	if (!button) {
		throw new Error(`Expected a tool row for ${id}.`);
	}
	return button;
}

function click(element: HTMLElement) {
	act(() => {
		element.dispatchEvent(new MouseEvent("click", { bubbles: true }));
	});
}

describe("ActivityTranscriptPanel", () => {
	let container: HTMLDivElement;
	let root: Root;

	beforeEach(() => {
		container = document.createElement("div");
		document.body.appendChild(container);
		root = createRoot(container);
		transcriptQueryMock.mockReset();
		openTerminalMock.mockReset();
		stopSessionMock.mockReset();
	});

	afterEach(() => {
		act(() => {
			root.unmount();
		});
		container.remove();
	});

	async function render(props: Partial<Parameters<typeof ActivityTranscriptPanel>[0]> = {}, taskId = "task-1") {
		await act(async () => {
			root.render(
				<ActivityTranscriptPanel
					taskId={taskId}
					workspaceId="project-1"
					summary={createSummary("running")}
					onOpenTerminal={openTerminalMock}
					onStopSession={stopSessionMock}
					{...props}
				/>,
			);
		});
	}

	it("renders the newest page as selectable text with tool output collapsed", async () => {
		transcriptQueryMock.mockResolvedValue(
			page({
				entries: [
					entry({ id: "u1", kind: "user", text: "Fix the flaky test." }),
					entry({ id: "a1", kind: "assistant", text: "Reading the spec." }),
					entry({
						id: "t1",
						kind: "tool",
						toolName: "read",
						toolInput: "path: test/flaky.test.ts",
						toolOutput: "the whole file body",
						toolStatus: "completed",
					}),
				],
				hasOlder: true,
			}),
		);

		await render();

		requireByText(container, "Fix the flaky test.");
		requireByText(container, "Reading the spec.");
		requireByText(container, "test/flaky.test.ts");
		// Tool output stays collapsed, so the run reads as a run and not as 40
		// screens of one file body.
		expect(container.textContent).not.toContain("the whole file body");

		click(requireToolButton(container, "t1"));

		requireByText(container, "the whole file body");
	});

	it("labels output that Kanban cut before sending it", async () => {
		transcriptQueryMock.mockResolvedValue(
			page({
				entries: [
					entry({
						id: "t1",
						kind: "tool",
						toolName: "bash",
						toolInput: "npm test",
						toolOutput: "most of the log",
						toolOutputTruncated: true,
						toolStatus: "failed",
					}),
				],
			}),
		);

		await render();
		click(requireToolButton(container, "t1"));

		requireByText(container, "Output truncated");
		expect(container.textContent).toContain("Read it in the terminal");
	});

	it("offers the terminal instead of an empty panel when there is no readable history", async () => {
		transcriptQueryMock.mockResolvedValue(
			page({
				agentId: "opencode",
				entries: [],
				unsupported: "session",
				message: "This task has not reported its OpenCode session id to Kanban.",
			}),
		);

		await render();

		requireByText(container, "This task has not reported its OpenCode session id to Kanban.");
		click(requireButton(container, "Open terminal"));
		expect(openTerminalMock).toHaveBeenCalledTimes(1);
	});

	it("loads older activity above what is shown, without repeating it", async () => {
		transcriptQueryMock
			.mockResolvedValueOnce(page({ entries: [entry({ id: "a5", text: "step 5" })], hasOlder: true }))
			.mockResolvedValueOnce(
				page({
					entries: [entry({ id: "a3", text: "step 3" }), entry({ id: "a4", text: "step 4" })],
					hasOlder: true,
				}),
			);

		await render();
		requireByText(container, "step 5");

		click(requireButton(container, "Load older"));

		await act(async () => {
			await Promise.resolve();
		});

		expect(transcriptQueryMock).toHaveBeenLastCalledWith({ taskId: "task-1", before: "a5" });
		const text = container.textContent ?? "";
		expect(text.indexOf("step 3")).toBeLessThan(text.indexOf("step 5"));
		expect(text.match(/step 5/g)?.length).toBe(1);
	});

	it("reads the newly selected card and drops the previous one", async () => {
		transcriptQueryMock
			.mockResolvedValueOnce(page({ entries: [entry({ id: "a1", text: "first card says hello" })] }))
			.mockResolvedValueOnce(
				page({ taskId: "task-2", entries: [entry({ id: "b1", text: "second card says goodbye" })] }),
			);

		await render();
		requireByText(container, "first card says hello");

		await render({}, "task-2");

		await act(async () => {
			await Promise.resolve();
		});

		const text = container.textContent ?? "";
		expect(text).not.toContain("first card says hello");
		requireByText(container, "second card says goodbye");
	});

	it("keeps Stop reachable from the transcript", async () => {
		transcriptQueryMock.mockResolvedValue(page({ entries: [entry({ id: "a1", text: "working" })] }));

		await render({ summary: createSummary("running") });

		const stop = requireButton(container, "Stop session");
		expect(stop.disabled).toBe(false);
		click(stop);
		expect(stopSessionMock).toHaveBeenCalledTimes(1);
	});

	it("stops polling once the session is no longer running", async () => {
		transcriptQueryMock.mockResolvedValue(
			page({ entries: [entry({ id: "a1", text: "done" })], turn: { state: "awaiting_review", activityText: null } }),
		);

		await render({ summary: createSummary("awaiting_review") });
		const callsAfterMount = transcriptQueryMock.mock.calls.length;

		await act(async () => {
			await new Promise((resolve) => window.setTimeout(resolve, 30));
		});

		expect(transcriptQueryMock.mock.calls.length).toBe(callsAfterMount);
	}, 10_000);
});
