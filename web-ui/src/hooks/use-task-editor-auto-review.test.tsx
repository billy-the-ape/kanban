import { act, useEffect, useState } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { useTaskEditor } from "@/hooks/use-task-editor";
import type { BoardCard, BoardData } from "@/types";

type EditorResult = ReturnType<typeof useTaskEditor>;
type EditorInput = Parameters<typeof useTaskEditor>[0];
type Snapshot = { board: BoardData; editor: EditorResult };

function createTask(taskId: string, prompt: string, overrides: Partial<BoardCard> = {}): BoardCard {
	return {
		id: taskId,
		title: prompt,
		prompt,
		startInPlanMode: false,
		autoReviewEnabled: false,
		autoReviewMode: "commit",
		baseRef: "main",
		createdAt: 1,
		updatedAt: 1,
		...overrides,
	};
}

function createBoard(tasks: BoardCard[] = []): BoardData {
	return {
		columns: [
			{ id: "backlog", title: "Backlog", cards: tasks },
			{ id: "in_progress", title: "In Progress", cards: [] },
			{ id: "review", title: "Review", cards: [] },
			{ id: "done", title: "Done", cards: [] },
			{ id: "trash", title: "Trash", cards: [] },
		],
		dependencies: [],
	};
}

function Harness({
	initialBoard,
	onSnapshot,
	setTaskPrSettingsForTask,
}: {
	initialBoard: BoardData;
	onSnapshot: (snapshot: Snapshot) => void;
	setTaskPrSettingsForTask?: EditorInput["setTaskPrSettingsForTask"];
}): null {
	const [board, setBoard] = useState<BoardData>(initialBoard);
	const [, setSelectedTaskId] = useState<string | null>(null);
	const editor = useTaskEditor({
		board,
		setBoard,
		currentProjectId: "project-1",
		createTaskBranchOptions: [{ value: "main", label: "main" }],
		defaultTaskBranchRef: "main",
		selectedAgentId: null,
		setSelectedTaskId,
		getTaskInitialStartStatus: async () => null,
		setTaskPrSettingsForTask,
	});
	useEffect(() => {
		onSnapshot({ board, editor });
	}, [board, editor, onSnapshot]);
	return null;
}

describe("useTaskEditor auto-review settings", () => {
	let container: HTMLDivElement;
	let root: Root;
	let previousActEnvironment: boolean | undefined;

	beforeEach(() => {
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
		if (previousActEnvironment === undefined) {
			delete (globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT;
		} else {
			(globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT =
				previousActEnvironment;
		}
	});

	function requireSnapshot(snapshot: Snapshot | null): Snapshot {
		if (!snapshot) {
			throw new Error("Expected an editor snapshot.");
		}
		return snapshot;
	}

	it("saves only changed auto-review fields with the opening revision", async () => {
		const setTaskPrSettingsForTask = vi.fn(async () => ({ ok: true, reason: null }));
		let snapshot: Snapshot | null = null;
		const initialBoard = createBoard([
			createTask("task-1", "Initial prompt", {
				autoPrReviewEnabled: true,
				settingsRevision: 4,
			}),
		]);
		await act(async () => {
			root.render(
				<Harness
					initialBoard={initialBoard}
					onSnapshot={(next) => {
						snapshot = next;
					}}
					setTaskPrSettingsForTask={setTaskPrSettingsForTask}
				/>,
			);
		});
		const task = requireSnapshot(snapshot).board.columns[0]?.cards[0];
		if (!task) {
			throw new Error("Expected a backlog task.");
		}
		await act(async () => {
			requireSnapshot(snapshot).editor.handleOpenEditTask(task);
		});
		await act(async () => {
			requireSnapshot(snapshot).editor.setEditTaskPrAutoReviewEnabled(false);
			requireSnapshot(snapshot).editor.setEditTaskPrAutoReviewMaxIterationsOverride(16);
		});
		await act(async () => {
			requireSnapshot(snapshot).editor.handleSaveEditedTask();
		});
		expect(setTaskPrSettingsForTask).toHaveBeenCalledWith("task-1", {
			autoPrReviewEnabled: false,
			autoReviewMaxIterationsOverride: 16,
			expectedSettingsRevision: 4,
		});
	});

	it("persists explicit create-time auto-review settings through the dedicated mutation", async () => {
		const setTaskPrSettingsForTask = vi.fn(async () => ({ ok: true, reason: null }));
		let snapshot: Snapshot | null = null;
		await act(async () => {
			root.render(
				<Harness
					initialBoard={createBoard()}
					onSnapshot={(next) => {
						snapshot = next;
					}}
					setTaskPrSettingsForTask={setTaskPrSettingsForTask}
				/>,
			);
		});
		await act(async () => {
			const editor = requireSnapshot(snapshot).editor;
			editor.handleOpenCreateTask();
			editor.setNewTaskPrompt("New task");
			editor.setNewTaskPrAutoReviewEnabled(false);
			editor.setNewTaskPrAutoReviewHarnessOverride("pi");
			editor.setNewTaskPrAutoReviewMaxIterationsOverride(16);
			editor.setNewTaskPrAutoReviewCanApproveOverride(true);
		});
		await act(async () => {
			requireSnapshot(snapshot).editor.handleCreateTask();
		});
		expect(setTaskPrSettingsForTask).toHaveBeenCalledWith(expect.any(String), {
			autoPrReviewEnabled: false,
			autoReviewHarnessOverride: "pi",
			autoReviewMaxIterationsOverride: 16,
			autoReviewCanApproveOverride: true,
			expectedSettingsRevision: 0,
		});
	});
});
