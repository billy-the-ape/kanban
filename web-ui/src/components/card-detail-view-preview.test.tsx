import { act, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { CardDetailView } from "@/components/card-detail-view";
import type { BoardCard, BoardColumn, CardSelection } from "@/types";

/**
 * ER-03: the Preview tab's *place* in the detail view. What the pane itself does
 * (and never does) is covered by `preview-panel.test.tsx` and the hook's suite;
 * here the pane is a stub that reports the props it was handed, so these tests can
 * be about mounting, visibility, the mobile tab, and the expand toggle.
 */
const previewPanelCalls: Array<{
	taskId: string;
	workspaceId: string | null;
	visible: boolean;
	isExpanded: boolean;
}> = [];

vi.mock("@/components/detail-panels/preview-panel", () => ({
	PreviewPanel: ({
		taskId,
		workspaceId,
		visible,
		isExpanded,
		onToggleExpand,
	}: {
		taskId: string;
		workspaceId: string | null;
		visible: boolean;
		isExpanded: boolean;
		onToggleExpand: () => void;
	}) => {
		previewPanelCalls.push({ taskId, workspaceId, visible, isExpanded });
		return (
			<div data-testid="preview-panel" data-visible={String(visible)} data-expanded={String(isExpanded)}>
				<button
					type="button"
					aria-label={isExpanded ? "Collapse preview to the split view" : "Expand preview to full viewport"}
					onClick={onToggleExpand}
				>
					toggle
				</button>
			</div>
		);
	},
}));

const mockIsMobile = vi.hoisted(() => ({ value: false }));
vi.mock("@/hooks/use-is-mobile", () => ({ useIsMobile: () => mockIsMobile.value }));
vi.mock("react-hotkeys-hook", () => ({ useHotkeys: () => {} }));

const trpcClientMocks = vi.hoisted(() => ({
	startTaskSession: vi.fn(),
	getTaskStatus: vi.fn(),
	startTaskEnvironment: vi.fn(),
}));
vi.mock("@/runtime/trpc-client", () => ({
	getRuntimeTrpcClient: () => ({
		runtime: { startTaskSession: { mutate: trpcClientMocks.startTaskSession } },
		workspace: {
			addTaskPullRequest: { mutate: vi.fn() },
			removeTaskPullRequest: { mutate: vi.fn() },
			setPrimaryTaskPullRequest: { mutate: vi.fn() },
			refreshTaskPullRequests: { mutate: vi.fn() },
			refreshTaskPullRequestEntry: { mutate: vi.fn() },
			refreshLinkedTaskPullRequests: { mutate: vi.fn() },
			prTracking: {
				getTaskTrackingState: { query: vi.fn() },
				getAutoMergePolicy: { query: vi.fn() },
				selectTaskAutomationPr: { mutate: vi.fn() },
			},
		},
		// Present so a test that opens the real pane would fail loudly instead of
		// silently reading `undefined` as "no preview".
		preview: {
			getTaskStatus: { query: trpcClientMocks.getTaskStatus },
			startTaskEnvironment: { mutate: trpcClientMocks.startTaskEnvironment },
		},
	}),
}));

vi.mock("@/components/app-toaster", () => ({ showAppToast: vi.fn(), notifyError: vi.fn() }));
vi.mock("@/components/detail-panels/agent-terminal-panel", () => ({ AgentTerminalPanel: () => null }));
vi.mock("@/components/detail-panels/activity-transcript-panel", () => ({
	ActivityTranscriptPanel: () => <div data-testid="activity-transcript-panel" />,
}));
vi.mock("@/components/detail-panels/cline-agent-chat-panel", () => ({
	ClineAgentChatPanel: () => <div data-testid="cline-agent-chat-panel" />,
}));
vi.mock("@/components/detail-panels/column-context-panel", () => ({
	ColumnContextPanel: () => <div data-testid="column-context-panel" />,
}));
vi.mock("@/components/detail-panels/diff-viewer-panel", () => ({
	DiffViewerPanel: () => <div data-testid="diff-viewer-panel" />,
}));
vi.mock("@/components/detail-panels/file-tree-panel", () => ({
	FileTreePanel: () => <div data-testid="file-tree-panel" />,
}));
vi.mock("@/resize/resizable-bottom-pane", () => ({
	ResizableBottomPane: ({ children }: { children: ReactNode }) => <div>{children}</div>,
}));
vi.mock("@/runtime/use-runtime-workspace-changes", () => ({
	useRuntimeWorkspaceChanges: () => ({ changes: { files: [] }, isRuntimeAvailable: true }),
}));
vi.mock("@/stores/workspace-metadata-store", () => ({
	useTaskWorkspaceStateVersionValue: () => 0,
}));
vi.mock("@/resize/layout-customizations", () => ({ useLayoutResetEffect: () => {} }));

function createSelection(): CardSelection {
	const card: BoardCard = {
		id: "task-1",
		title: "Wire the preview tab",
		prompt: "Wire the preview tab",
		startInPlanMode: false,
		autoReviewEnabled: false,
		autoReviewMode: "commit",
		baseRef: "main",
		createdAt: 1,
		updatedAt: 1,
	};
	const backlog: BoardColumn = { id: "backlog", title: "Backlog", cards: [card] };
	const columns: BoardColumn[] = [
		backlog,
		{ id: "in_progress", title: "In Progress", cards: [] },
		{ id: "review", title: "Review", cards: [] },
		{ id: "trash", title: "Done", cards: [] },
	];
	return { card, column: backlog, allColumns: columns };
}

let container: HTMLDivElement;
let root: Root;
let previousActEnvironment: boolean | undefined;

async function renderView(): Promise<void> {
	await act(async () => {
		root.render(
			<CardDetailView
				selection={createSelection()}
				currentProjectId="workspace-1"
				sessionSummary={null}
				taskSessions={{}}
				onSessionSummary={() => {}}
				onCardSelect={() => {}}
				onTaskDragEnd={() => {}}
				onMoveToTrash={() => {}}
				onComplete={() => {}}
				bottomTerminalOpen={false}
				bottomTerminalTaskId={null}
				bottomTerminalSummary={null}
				onBottomTerminalClose={() => {}}
			/>,
		);
	});
}

/** Matches the visible label or the accessible name, since the toggles are icon-only. */
function buttonByText(text: string): HTMLButtonElement | null {
	return (
		Array.from(container.querySelectorAll("button")).find(
			(button) =>
				button.textContent?.trim().startsWith(text) || (button.getAttribute("aria-label") ?? "").startsWith(text),
		) ?? null
	);
}

async function pressText(text: string): Promise<void> {
	const target = buttonByText(text);
	expect(target, `expected a control labelled ${text}`).toBeInstanceOf(HTMLButtonElement);
	await act(async () => {
		(target as HTMLButtonElement).click();
	});
}

function previewPane(): Element | null {
	return container.querySelector('[data-testid="preview-panel"]');
}

/** The layout toggle this suite cares about is inline, so it can be read without a cast. */
function displayOf(element: Element | null): string {
	if (!(element instanceof HTMLElement)) {
		return "missing";
	}
	return element.style.display.length > 0 ? element.style.display : "default";
}

beforeEach(() => {
	window.localStorage.clear();
	mockIsMobile.value = false;
	previewPanelCalls.length = 0;
	trpcClientMocks.getTaskStatus.mockReset();
	trpcClientMocks.startTaskEnvironment.mockReset();
	previousActEnvironment = (globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean })
		.IS_REACT_ACT_ENVIRONMENT;
	(globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
	container = document.createElement("div");
	document.body.appendChild(container);
	root = createRoot(container);
});

afterEach(() => {
	act(() => {
		root.unmount();
	});
	container.remove();
	vi.restoreAllMocks();
	if (previousActEnvironment === undefined) {
		delete (globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT;
	} else {
		(globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT =
			previousActEnvironment;
	}
});

describe("CardDetailView: the Preview tab (ER-03)", () => {
	it("sits directly next to the PRs control on desktop", async () => {
		await renderView();

		const labels = Array.from(container.querySelectorAll("button"))
			.map((button) => button.textContent?.trim() ?? "")
			.filter(
				(label) => label === "PRs (0)" || label === "Preview" || label === "All Changes" || label === "Last Turn",
			);
		// "immediately next to PRs", in that order.
		expect(labels).toEqual(["All Changes", "Last Turn", "PRs (0)", "Preview"]);
	});

	it("mounts the pane once and only tells it to read when it is the view on screen", async () => {
		await renderView();
		// Mounted for the card but not visible: nothing about the task is read, let
		// alone started, until the tab is opened.
		expect(previewPane()).not.toBeNull();
		expect(previewPane()?.getAttribute("data-visible")).toBe("false");
		expect(trpcClientMocks.getTaskStatus).not.toHaveBeenCalled();
		expect(trpcClientMocks.startTaskEnvironment).not.toHaveBeenCalled();

		const pane = previewPane();
		await pressText("Preview");
		expect(previewPane()?.getAttribute("data-visible")).toBe("true");
		expect(previewPane()).toBe(pane);

		// Switching away keeps the pane (and its loaded frame) alive but inert: the very
		// same node is hidden, not unmounted and rebuilt.
		await pressText("All Changes");
		expect(previewPane()?.getAttribute("data-visible")).toBe("false");
		expect(previewPane()).toBe(pane);
	});

	it("reaches a phone through the short tab list", async () => {
		mockIsMobile.value = true;
		await renderView();
		expect(previewPane()?.getAttribute("data-visible")).toBe("false");

		await pressText("Preview");

		expect(previewPane()?.getAttribute("data-visible")).toBe("true");
		// The mobile tab bar drops out only while the preview holds the viewport.
		expect(container.textContent).toContain("Preview");
	});

	it("gives a phone's whole height to the preview tab", async () => {
		mockIsMobile.value = true;
		await renderView();

		// The chat/diff/files stack is a `flex-1` sibling of the preview lane. Hiding only its
		// three children left the box itself in the flex column, so the preview got about half
		// the screen with an empty panel above it.
		const stack = container.querySelector('[data-testid="preview-panel"]')?.parentElement?.previousElementSibling;
		expect(displayOf(stack ?? null)).toBe("flex");

		await pressText("Preview");

		expect(displayOf(previewPane()?.parentElement ?? null)).toBe("flex");
		expect(displayOf(stack ?? null)).toBe("none");

		await pressText("Chat");

		expect(displayOf(stack ?? null)).toBe("flex");
		expect(displayOf(previewPane()?.parentElement ?? null)).toBe("none");
	});

	it("expands to the full viewport and back without remounting the pane", async () => {
		await renderView();
		await pressText("Preview");
		const pane = previewPane();
		await pressText("Expand preview");

		expect(previewPane()?.getAttribute("data-expanded")).toBe("true");
		// One detail column is full-width at a time, so an expanded diff yields the
		// viewport to the preview rather than competing with it.
		await pressText("Collapse preview");
		expect(previewPane()?.getAttribute("data-expanded")).toBe("false");
		// The full-viewport toggle is a layout change: the same node, so the framed
		// app keeps its route, its scroll position, and anything typed into it.
		expect(previewPane()).toBe(pane);
		// Collapsing is not closing: the pane is still the view on screen.
		expect(previewPane()?.getAttribute("data-visible")).toBe("true");
	});

	it("yields the full width from an expanded diff to an expanded preview", async () => {
		await renderView();
		await pressText("Expand split diff view");
		expect(container.querySelector('button[aria-label="Collapse split diff view"]')).not.toBeNull();

		await pressText("Preview");
		await pressText("Expand preview");

		await pressText("All Changes");
		expect(container.querySelector('button[aria-label="Collapse split diff view"]')).toBeNull();
		expect(container.querySelector('button[aria-label="Expand split diff view"]')).not.toBeNull();
	});

	it("releases an expanded preview when the toolbar changes lane", async () => {
		await renderView();
		await pressText("Preview");
		await pressText("Expand preview");
		expect(previewPane()?.getAttribute("data-expanded")).toBe("true");

		// Only one lane may claim the full width. An expanded preview that survived the click
		// kept the column stretched with the agent panel hidden, while its own collapse
		// control was hidden with the pane — so nothing on screen could undo it.
		await pressText("All Changes");
		expect(previewPane()?.getAttribute("data-expanded")).toBe("false");
		expect(previewPane()?.getAttribute("data-visible")).toBe("false");

		await pressText("Preview");
		await pressText("Expand preview");
		expect(previewPane()?.getAttribute("data-expanded")).toBe("true");

		await pressText("PRs");
		expect(previewPane()?.getAttribute("data-expanded")).toBe("false");
	});

	it("does not carry an expanded diff into the preview lane", async () => {
		await renderView();
		await pressText("Expand split diff view");
		expect(container.querySelector('button[aria-label="Collapse split diff view"]')).not.toBeNull();

		await pressText("Preview");

		// The preview is on screen at its normal size: the full-width claim belonged to the
		// diff, and did not follow it into this lane (it used to, which left the preview
		// full-width while its own toggle still read "Expand").
		expect(previewPane()?.getAttribute("data-visible")).toBe("true");
		expect(previewPane()?.getAttribute("data-expanded")).toBe("false");

		// Back in the changes lane, the diff's toggle is honest too.
		await pressText("All Changes");
		expect(container.querySelector('button[aria-label="Collapse split diff view"]')).toBeNull();
		expect(container.querySelector('button[aria-label="Expand split diff view"]')).not.toBeNull();
	});

	it("keeps an expanded diff across the changes and PRs views, which share it", async () => {
		await renderView();
		await pressText("Expand split diff view");
		expect(container.querySelector('button[aria-label="Collapse split diff view"]')).not.toBeNull();

		// Changes and PRs are one lane: `DiffToolbar` owns the expand control in both, so this is
		// the same flag and the same full-width claim. Collapsing it on a Changes <-> PRs click
		// took an affordance the view has had for a long time.
		await pressText("PRs");
		expect(container.querySelector('button[aria-label="Collapse split diff view"]')).not.toBeNull();

		await pressText("All Changes");
		expect(container.querySelector('button[aria-label="Collapse split diff view"]')).not.toBeNull();

		// Only the preview lane takes the width away from the diff.
		await pressText("Preview");
		expect(container.querySelector('button[aria-label="Collapse split diff view"]')).toBeNull();
		expect(previewPane()?.getAttribute("data-expanded")).toBe("false");
	});

	it("collapses an expanded preview on Escape before the detail view closes", async () => {
		await renderView();
		await pressText("Preview");
		await pressText("Expand preview");

		await act(async () => {
			window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }));
		});

		expect(previewPane()?.getAttribute("data-expanded")).toBe("false");
		// Still the view on screen: Escape stopped at the layout.
		expect(previewPane()?.getAttribute("data-visible")).toBe("true");
	});
});
