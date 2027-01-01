import type { ReactNode } from "react";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { BoardColumn } from "@/components/board-column";
import { TooltipProvider } from "@/components/ui/tooltip";
import type { BoardCard, BoardColumn as BoardColumnModel } from "@/types";

vi.mock("@hello-pangea/dnd", () => ({
	Droppable: ({
		children,
	}: {
		children: (provided: {
			innerRef: (element: HTMLElement | null) => void;
			droppableProps: object;
			placeholder: ReactNode;
		}) => ReactNode;
	}): React.ReactElement => <>{children({ innerRef: () => {}, droppableProps: {}, placeholder: null })}</>,
}));

vi.mock("@/components/board-card", () => ({
	BoardCard: ({ card, isDragDisabled }: { card: BoardCard; isDragDisabled?: boolean }): React.ReactElement => (
		<div data-task-id={card.id} data-drag-disabled={isDragDisabled ? "true" : "false"}>
			{card.title}
		</div>
	),
}));

function createCard(id: string, title: string, prompt: string): BoardCard {
	return {
		id,
		title,
		prompt,
		startInPlanMode: false,
		baseRef: "main",
		createdAt: 1,
		updatedAt: 1,
	};
}

function createColumn(cards: BoardCard[]): BoardColumnModel {
	return { id: "backlog", title: "Backlog", cards };
}

function createTestColumn(): BoardColumnModel {
	return createColumn([
		createCard("task-1", "Fix login bug", "Repair authentication flow"),
		createCard("task-2", "Update documentation", "Write the LOGIN setup guide"),
		createCard("task-3", "Update README", "Docs only"),
	]);
}

describe("BoardColumn search", () => {
	let container: HTMLDivElement;
	let root: Root;
	let previousActEnvironment: boolean | undefined;

	beforeEach(() => {
		vi.useFakeTimers();
		window.localStorage.clear();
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
		vi.restoreAllMocks();
		vi.useRealTimers();
		container.remove();
		if (previousActEnvironment === undefined) {
			delete (globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT;
		} else {
			(globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT =
				previousActEnvironment;
		}
	});

	async function renderColumn(column: BoardColumnModel): Promise<void> {
		await act(async () => {
			root.render(
				<TooltipProvider>
					<BoardColumn column={column} taskSessions={{}} />
				</TooltipProvider>,
			);
		});
	}

	function visibleTaskIds(): string[] {
		return Array.from(container.querySelectorAll<HTMLElement>("[data-task-id]")).map(
			(element) => element.dataset.taskId ?? "",
		);
	}

	function searchToggle(): HTMLButtonElement | null {
		return container.querySelector<HTMLButtonElement>('button[aria-label="Search Backlog"]');
	}

	function clearSearchToggle(): HTMLButtonElement | null {
		return container.querySelector<HTMLButtonElement>('button[aria-label="Clear search"]');
	}

	function searchInput(): HTMLInputElement | null {
		return container.querySelector<HTMLInputElement>('input[aria-label="Filter Backlog"]');
	}

	function collapseToggle(): HTMLButtonElement | null {
		const buttons = Array.from(container.querySelectorAll<HTMLButtonElement>("button"));
		return buttons.find((button) => button.querySelector("svg.lucide-fold-horizontal")) ?? null;
	}

	async function typeSearchQuery(value: string): Promise<void> {
		const input = searchInput();
		expect(input).not.toBeNull();
		if (!input) {
			return;
		}
		const valueSetter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, "value")?.set;
		await act(async () => {
			valueSetter?.call(input, value);
			input.dispatchEvent(new Event("input", { bubbles: true }));
		});
	}

	async function expandSearch(): Promise<void> {
		const toggle = searchToggle();
		expect(toggle).not.toBeNull();
		await act(async () => {
			toggle?.click();
		});
	}

	it("hides the search icon when the column is collapsed", async () => {
		window.localStorage.setItem("kanban.unknown-backlog-collapsed", "true");
		await renderColumn(createTestColumn());

		expect(searchToggle()).toBeNull();
		expect(searchInput()).toBeNull();
		expect(visibleTaskIds()).toEqual([]);
	});

	it("expands a full-width input and replaces the magnifying glass with a clear button", async () => {
		await renderColumn(createTestColumn());

		// Search is collapsed by default: icon only, no input, every card visible.
		expect(searchToggle()).not.toBeNull();
		expect(clearSearchToggle()).toBeNull();
		expect(searchInput()).toBeNull();
		expect(visibleTaskIds()).toEqual(["task-1", "task-2", "task-3"]);

		await expandSearch();

		expect(searchInput()).not.toBeNull();
		expect(document.activeElement).toBe(searchInput());
		expect(searchToggle()).toBeNull();
		expect(clearSearchToggle()).not.toBeNull();
		expect(visibleTaskIds()).toEqual(["task-1", "task-2", "task-3"]);
	});

	it("filters by title and initial prompt case-insensitively after a 500ms debounce", async () => {
		await renderColumn(createTestColumn());
		await expandSearch();

		await typeSearchQuery("LOGIN");

		// The typed input alone does not filter until the debounce elapses.
		expect(visibleTaskIds()).toEqual(["task-1", "task-2", "task-3"]);

		await act(async () => {
			await vi.advanceTimersByTimeAsync(499);
		});
		expect(visibleTaskIds()).toEqual(["task-1", "task-2", "task-3"]);

		await act(async () => {
			await vi.advanceTimersByTimeAsync(1);
		});
		// task-1 matches its title, task-2 matches only its initial prompt; task-3 matches neither.
		expect(visibleTaskIds()).toEqual(["task-1", "task-2"]);

		// Filtering disables dragging so drop indexes never address hidden cards.
		const dragDisabled = Array.from(container.querySelectorAll<HTMLElement>("[data-task-id]")).map(
			(element) => element.dataset.dragDisabled,
		);
		expect(dragDisabled).toEqual(["true", "true"]);
	});

	it("clears and collapses the search when the clear button is clicked", async () => {
		await renderColumn(createTestColumn());
		await expandSearch();
		await typeSearchQuery("login");
		await act(async () => {
			await vi.advanceTimersByTimeAsync(500);
		});
		expect(visibleTaskIds()).toEqual(["task-1", "task-2"]);

		const clearToggle = clearSearchToggle();
		expect(clearToggle).not.toBeNull();
		await act(async () => {
			clearToggle?.click();
		});

		expect(searchInput()).toBeNull();
		expect(searchToggle()).not.toBeNull();
		expect(clearSearchToggle()).toBeNull();
		expect(visibleTaskIds()).toEqual(["task-1", "task-2", "task-3"]);
	});

	it("clears and collapses the search when the column itself is collapsed", async () => {
		await renderColumn(createTestColumn());
		await expandSearch();
		await typeSearchQuery("login");
		await act(async () => {
			await vi.advanceTimersByTimeAsync(500);
		});
		expect(visibleTaskIds()).toEqual(["task-1", "task-2"]);

		const collapse = collapseToggle();
		expect(collapse).not.toBeNull();
		await act(async () => {
			collapse?.click();
		});

		expect(searchInput()).toBeNull();
		expect(searchToggle()).toBeNull();
		expect(visibleTaskIds()).toEqual([]);

		// Expanding the column again shows the original, unfiltered list with search collapsed.
		const expandColumn = Array.from(container.querySelectorAll<HTMLButtonElement>("button")).find((button) =>
			button.querySelector("svg.lucide-unfold-horizontal"),
		);
		expect(expandColumn).not.toBeNull();
		await act(async () => {
			expandColumn?.click();
		});

		expect(searchInput()).toBeNull();
		expect(searchToggle()).not.toBeNull();
		expect(visibleTaskIds()).toEqual(["task-1", "task-2", "task-3"]);
	});
});
