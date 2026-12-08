import type { ReactNode } from "react";
import { act, useState } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { BoardCard } from "@/components/board-card";
import { TooltipProvider } from "@/components/ui/tooltip";
import type { RuntimeTaskPullRequest, RuntimeTaskSessionSummary } from "@/runtime/types";
import type { ReviewTaskWorkspaceSnapshot } from "@/types";

let mockWorkspaceSnapshot: ReviewTaskWorkspaceSnapshot | undefined;
let mockMeasureWidths = [240, 240, 240];
let mockMeasureCallCount = 0;

vi.mock("@hello-pangea/dnd", () => ({
	Draggable: ({
		children,
	}: {
		children: (
			provided: {
				innerRef: (element: HTMLDivElement | null) => void;
				draggableProps: object;
				dragHandleProps: object;
			},
			snapshot: { isDragging: boolean },
		) => ReactNode;
	}): React.ReactElement => (
		<>{children({ innerRef: () => {}, draggableProps: {}, dragHandleProps: {} }, { isDragging: false })}</>
	),
}));

vi.mock("@/stores/workspace-metadata-store", () => ({
	useTaskWorkspaceSnapshotValue: () => mockWorkspaceSnapshot,
}));

vi.mock("@/utils/react-use", () => ({
	useMedia: () => false,
	useMeasure: () => {
		mockMeasureCallCount += 1;
		const width = mockMeasureWidths[(mockMeasureCallCount - 1) % mockMeasureWidths.length] ?? 240;
		return [
			() => {},
			{
				width,
				height: 0,
				top: 0,
				left: 0,
				bottom: 0,
				right: 0,
				x: 0,
				y: 0,
				toJSON: () => ({}),
			},
		];
	},
}));

vi.mock("@/utils/text-measure", () => ({
	DEFAULT_TEXT_MEASURE_FONT: "400 14px sans-serif",
	measureTextWidth: (value: string) => value.length * 8,
	readElementFontShorthand: () => "400 14px sans-serif",
}));

vi.mock("@/utils/task-prompt", async () => {
	const actual = await vi.importActual<typeof import("@/utils/task-prompt")>("@/utils/task-prompt");
	return {
		...actual,
		truncateTaskPromptLabel: (prompt: string) => prompt.split("||")[0]?.trim() ?? "",
		normalizePromptForDisplay: (value: string) => value.split("||")[0]?.trim() ?? value.trim(),
		getTaskPromptDescription: (prompt: string, title: string) => {
			const normalized = prompt.trim();
			if (!normalized.startsWith(title)) {
				return normalized;
			}
			return normalized.slice(title.length).replace(/^\|\|/, "").trim();
		},
	};
});

function createCard(overrides?: Partial<Parameters<typeof BoardCard>[0]["card"]>) {
	return {
		id: "task-1",
		title: "Review API changes",
		prompt: "Review API changes",
		startInPlanMode: false,
		autoReviewEnabled: false,
		autoReviewMode: "commit" as const,
		baseRef: "main",
		createdAt: 1,
		updatedAt: 1,
		...overrides,
	};
}

function createSummary(
	state: RuntimeTaskSessionSummary["state"],
	overrides?: Partial<RuntimeTaskSessionSummary>,
): RuntimeTaskSessionSummary {
	return {
		taskId: "task-1",
		state,
		agentId: "cline",
		workspacePath: "/tmp/worktree",
		pid: null,
		startedAt: 1,
		updatedAt: 1,
		lastOutputAt: 1,
		reviewReason: null,
		exitCode: null,
		lastHookAt: 1,
		latestHookActivity: null,
		latestTurnCheckpoint: null,
		previousTurnCheckpoint: null,
		...overrides,
	};
}

function Harness(): React.ReactElement {
	const [card, setCard] = useState(
		createCard({
			autoReviewEnabled: true,
			autoReviewMode: "pr",
		}),
	);

	return (
		<BoardCard
			card={card}
			index={0}
			columnId="backlog"
			onCancelAutomaticAction={() => {
				setCard((currentCard) => ({
					...currentCard,
					autoReviewEnabled: false,
				}));
			}}
		/>
	);
}

describe("BoardCard", () => {
	let container: HTMLDivElement;
	let root: Root;
	let previousActEnvironment: boolean | undefined;

	beforeEach(() => {
		mockWorkspaceSnapshot = undefined;
		mockMeasureWidths = [240, 240, 240];
		mockMeasureCallCount = 0;
		previousActEnvironment = (globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean })
			.IS_REACT_ACT_ENVIRONMENT;
		(globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
		container = document.createElement("div");
		document.body.appendChild(container);
		root = createRoot(container);
		vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(() => ({
			x: 0,
			y: 0,
			left: 0,
			top: 0,
			width: 240,
			height: 32,
			right: 240,
			bottom: 32,
			toJSON: () => ({}),
		}));
	});

	afterEach(() => {
		act(() => {
			root.unmount();
		});
		vi.restoreAllMocks();
		container.remove();
		if (previousActEnvironment === undefined) {
			delete (globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT;
		} else {
			(globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT =
				previousActEnvironment;
		}
	});

	it("shows a mode-specific cancel button and hides it after canceling auto review", async () => {
		await act(async () => {
			root.render(<Harness />);
		});

		const cancelButton = Array.from(container.querySelectorAll("button")).find(
			(button) => button.textContent?.trim() === "Cancel Auto-PR",
		);
		expect(cancelButton).toBeDefined();

		await act(async () => {
			cancelButton?.dispatchEvent(new MouseEvent("mousedown", { bubbles: true }));
			cancelButton?.click();
		});

		const nextCancelButton = Array.from(container.querySelectorAll("button")).find((button) =>
			button.textContent?.includes("Cancel Auto-"),
		);
		expect(nextCancelButton).toBeUndefined();
	});

	it("shows and clears a queue position in place of the implementation badge", async () => {
		const phaseSummary = { phase: "implementing" as const, needsAttention: false, blockedReason: null };
		for (const position of [2, 1, null]) {
			await act(async () => {
				root.render(
					<TooltipProvider>
						<BoardCard
							card={createCard()}
							index={0}
							columnId="in_progress"
							phaseSummary={phaseSummary}
							sessionSummary={createSummary("running", {
								latestHookActivity: {
									activityText: "Waiting for model capacity",
									toolName: null,
									toolInputSummary: null,
									finalMessage: null,
									hookEventName: position ? "concurrency_waiting" : "turn_start",
									notificationType: null,
									source: "cline-sdk",
									queuePosition: position,
								},
							})}
						/>
					</TooltipProvider>,
				);
			});
			expect(container.textContent).toContain(position ? `q #${position}` : "impl");
			if (position) expect(container.textContent).not.toContain("impl");
			else expect(container.textContent).not.toContain("q #");
		}
	});

	it("shows loading states on the review complete and discard buttons", async () => {
		await act(async () => {
			root.render(
				<BoardCard card={createCard()} index={0} columnId="review" isMoveToTrashLoading isCompleteLoading />,
			);
		});

		const completeButton = container.querySelector('button[aria-label="Complete task"]');
		expect(completeButton).toBeInstanceOf(HTMLButtonElement);
		expect((completeButton as HTMLButtonElement | null)?.disabled).toBe(true);
		expect(completeButton?.querySelector("svg.animate-spin")).toBeTruthy();

		// The discard button no longer appears on review cards; it lives on done cards.
		expect(container.querySelector('button[aria-label="Discard task"]')).toBeNull();

		await act(async () => {
			root.render(
				<TooltipProvider>
					<BoardCard card={createCard()} index={0} columnId="done" isMoveToTrashLoading />
				</TooltipProvider>,
			);
		});

		const discardButton = container.querySelector('button[aria-label="Discard completed task"]');
		expect(discardButton).toBeInstanceOf(HTMLButtonElement);
		expect((discardButton as HTMLButtonElement | null)?.disabled).toBe(true);
		expect(discardButton?.querySelector("svg.animate-spin")).toBeTruthy();
	});

	it("only shows the implementing pill while the card is in progress", async () => {
		const phaseSummary = { phase: "implementing" as const, needsAttention: false, blockedReason: null };
		for (const columnId of ["in_progress", "review", "done"] as const) {
			await act(async () => {
				root.render(
					<TooltipProvider>
						<BoardCard card={createCard()} index={0} columnId={columnId} phaseSummary={phaseSummary} />
					</TooltipProvider>,
				);
			});
			expect(container.querySelector('[aria-label="implementing"]') !== null).toBe(columnId === "in_progress");
		}
	});

	it("shows inline see more and less controls for long descriptions", async () => {
		const description =
			"Alpha beta gamma delta epsilon zeta eta theta iota kappa lambda mu nu xi omicron pi rho sigma tau final hidden segment";

		await act(async () => {
			root.render(
				<BoardCard card={createCard({ prompt: `Task title||${description}` })} index={0} columnId="backlog" />,
			);
		});

		const findButton = (label: string) =>
			Array.from(container.querySelectorAll("button")).find((button) => button.textContent?.trim() === label);

		const seeMoreButton = findButton("See more");
		expect(seeMoreButton).toBeDefined();
		expect(container.textContent).not.toContain("final hidden segment");

		await act(async () => {
			seeMoreButton?.dispatchEvent(new MouseEvent("mousedown", { bubbles: true }));
			seeMoreButton?.click();
		});

		expect(findButton("See more")).toBeUndefined();
		expect(findButton("Less")).toBeDefined();
		expect(container.textContent).toContain(description);

		const lessButton = findButton("Less");
		await act(async () => {
			lessButton?.dispatchEvent(new MouseEvent("mousedown", { bubbles: true }));
			lessButton?.click();
		});

		expect(findButton("See more")).toBeDefined();
		expect(container.textContent).not.toContain("final hidden segment");
	});

	it("shows the first task message followed by the latest user prompt in the preview", async () => {
		await act(async () => {
			root.render(
				<BoardCard
					card={createCard({
						title: "Task title",
						prompt: "Task title||Original description",
						lastPrompt: "  Updated by the user ",
					})}
					index={0}
					columnId="backlog"
				/>,
			);
		});
		const text = container.textContent ?? "";
		const firstMessageIndex = text.indexOf("Original description");
		const lastMessageIndex = text.indexOf("Updated by the user");
		// The first message renders before the latest user prompt.
		expect(firstMessageIndex).toBeGreaterThanOrEqual(0);
		expect(lastMessageIndex).toBeGreaterThan(firstMessageIndex);
		// The title keeps its existing fallback behavior.
		expect(text).toContain("Task title");
	});

	it("truncates each message independently with its own see more control", async () => {
		const longFirst =
			"Alpha beta gamma delta epsilon zeta eta theta iota kappa lambda mu nu xi omicron first hidden tail";
		const longLast =
			"Alpha beta gamma delta epsilon zeta eta theta iota kappa lambda mu nu xi omicron last hidden tail";

		await act(async () => {
			root.render(
				<BoardCard
					card={createCard({
						prompt: `Task title||${longFirst}`,
						lastPrompt: longLast,
					})}
					index={0}
					columnId="backlog"
				/>,
			);
		});

		const findButtons = (label: string) =>
			Array.from(container.querySelectorAll("button")).filter((button) => button.textContent?.trim() === label);

		// Both messages are truncated, each with its own "See more" control.
		expect(findButtons("See more").length).toBe(2);
		expect(container.textContent).not.toContain("first hidden tail");
		expect(container.textContent).not.toContain("last hidden tail");

		// Expanding the first message does not expand the second one.
		await act(async () => {
			findButtons("See more")[0]?.dispatchEvent(new MouseEvent("mousedown", { bubbles: true }));
			findButtons("See more")[0]?.click();
		});

		expect(container.textContent).toContain("first hidden tail");
		expect(container.textContent).not.toContain("last hidden tail");
		expect(findButtons("See more").length).toBe(1);
		expect(findButtons("Less").length).toBe(1);

		// Expanding the second message keeps the first one expanded.
		await act(async () => {
			findButtons("See more")[0]?.dispatchEvent(new MouseEvent("mousedown", { bubbles: true }));
			findButtons("See more")[0]?.click();
		});

		expect(container.textContent).toContain("first hidden tail");
		expect(container.textContent).toContain("last hidden tail");
		expect(findButtons("See more").length).toBe(0);
		expect(findButtons("Less").length).toBe(2);

		// Collapsing only the first message leaves the second one expanded.
		await act(async () => {
			findButtons("Less")[0]?.dispatchEvent(new MouseEvent("mousedown", { bubbles: true }));
			findButtons("Less")[0]?.click();
		});

		expect(container.textContent).not.toContain("first hidden tail");
		expect(container.textContent).toContain("last hidden tail");
		expect(findButtons("See more").length).toBe(1);
		expect(findButtons("Less").length).toBe(1);
	});

	it("shows only the latest user prompt when the original prompt contributes no description", async () => {
		await act(async () => {
			root.render(
				<BoardCard
					card={createCard({
						title: "Task title",
						prompt: "Task title",
						lastPrompt: "Updated by the user",
					})}
					index={0}
					columnId="backlog"
				/>,
			);
		});
		expect(container.textContent).toContain("Updated by the user");
		// A single message must not render the "…" separator.
		expect(container.textContent?.match(/…/g) ?? []).toHaveLength(0);
	});

	it("shows the message once when the latest user prompt matches the first message", async () => {
		await act(async () => {
			root.render(
				<BoardCard
					card={createCard({
						title: "Task title",
						prompt: "Task title||Update the docs",
						lastPrompt: "Update the docs",
					})}
					index={0}
					columnId="backlog"
				/>,
			);
		});
		expect((container.textContent?.match(/Update the docs/g) ?? []).length).toBe(1);
		expect(container.textContent?.match(/…/g) ?? []).toHaveLength(0);
	});

	it("does not strip the card title from a latest user prompt preview", async () => {
		// A chat prompt that starts with the card title keeps its full text
		// instead of rendering only the remainder after the title.
		await act(async () => {
			root.render(
				<BoardCard
					card={createCard({
						title: "Fix the flaky test",
						prompt: "Fix the flaky test||Original description",
						lastPrompt: "Fix the flaky test and also update docs",
					})}
					index={0}
					columnId="backlog"
				/>,
			);
		});
		expect(container.textContent).toContain("Fix the flaky test and also update docs");
	});

	it("keeps the full latest user prompt when it equals the card title", async () => {
		await act(async () => {
			root.render(
				<BoardCard
					card={createCard({
						title: "Fix the flaky test",
						prompt: "Fix the flaky test||Original description",
						lastPrompt: "Fix the flaky test",
					})}
					index={0}
					columnId="backlog"
				/>,
			);
		});
		// The title renders once and the (identical) description renders
		// again, so the text must appear at least twice.
		expect((container.textContent?.match(/Fix the flaky test/g) ?? []).length).toBeGreaterThanOrEqual(2);
	});

	it("falls back to the original prompt for legacy cards without a last prompt", async () => {
		await act(async () => {
			root.render(
				<BoardCard
					card={createCard({ title: "Task title", prompt: "Task title||Original description" })}
					index={0}
					columnId="backlog"
				/>,
			);
		});
		expect(container.textContent).toContain("Original description");
		expect(container.textContent).not.toContain("Updated by the user");
	});

	it("reconstructs and shows trashed worktree path when workspace metadata is not tracked", async () => {
		await act(async () => {
			root.render(
				<TooltipProvider>
					<BoardCard
						card={createCard({ id: "trash-task-1" })}
						index={0}
						columnId="trash"
						workspacePath="/Users/alice/projects/kanban"
					/>
				</TooltipProvider>,
			);
		});

		expect(container.textContent).toContain("~/.cline/worktrees/trash-task-1/kanban");
	});

	it("shows formatted agent override details with model name and reasoning effort", async () => {
		mockWorkspaceSnapshot = {
			taskId: "task-1",
			path: "/tmp/worktrees/task-1",
			branch: "feature/override",
			isDetached: false,
			headCommit: "1234567890abcdef",
			changedFiles: 2,
			additions: 5,
			deletions: 1,
		};

		await act(async () => {
			root.render(
				<BoardCard
					card={createCard({
						agentId: "cline",
						clineSettings: {
							modelId: "openai/gpt-5.5",
							reasoningEffort: "low",
						},
					})}
					index={0}
					columnId="review"
				/>,
			);
		});

		expect(container.textContent).toContain("Cline");
		expect(container.textContent).toContain("GPT-5.5 (Low)");
		expect(container.textContent).not.toContain("openai/gpt-5.5");
	});

	it("shows the task-level indicator for reasoning-only overrides", async () => {
		await act(async () => {
			root.render(
				<BoardCard
					card={createCard({
						clineSettings: {
							reasoningEffort: "low",
						},
					})}
					index={0}
					columnId="backlog"
					defaultClineModelId="openai/gpt-5.5"
				/>,
			);
		});

		expect(container.textContent).toContain("GPT-5.5 (Low)");
	});

	it("shows a fallback indicator for reasoning-only overrides without a resolved default model", async () => {
		await act(async () => {
			root.render(
				<BoardCard
					card={createCard({
						clineSettings: {
							reasoningEffort: "low",
						},
					})}
					index={0}
					columnId="backlog"
				/>,
			);
		});

		expect(container.textContent).toContain("Default model (Low)");
	});

	it("shows explicit default reasoning metadata for reasoning-only task overrides", async () => {
		await act(async () => {
			root.render(
				<BoardCard
					card={createCard({
						agentId: "cline",
						clineSettings: {},
					})}
					index={0}
					columnId="backlog"
					defaultClineModelId="openai/gpt-5.5"
				/>,
			);
		});

		expect(container.textContent).toContain("GPT-5.5 (Default)");
		expect(container.textContent).not.toContain("GPT-5.5 (High)");
	});

	it("does not mislabel provider-only overrides as the global default model", async () => {
		await act(async () => {
			root.render(
				<BoardCard
					card={createCard({
						clineSettings: {
							providerId: "groq",
						},
					})}
					index={0}
					columnId="backlog"
					defaultClineModelId="openai/gpt-5.5"
				/>,
			);
		});

		expect(container.textContent).toContain("Provider: groq");
		expect(container.textContent).not.toContain("GPT-5.5");
	});

	it("does not show inherited global reasoning for explicit model overrides using default effort", async () => {
		await act(async () => {
			root.render(
				<BoardCard
					card={createCard({
						agentId: "cline",
						clineSettings: {
							modelId: "openai/gpt-5.5",
						},
					})}
					index={0}
					columnId="backlog"
				/>,
			);
		});

		expect(container.textContent).toContain("GPT-5.5");
		expect(container.textContent).not.toContain("GPT-5.5 (High)");
	});

	it("shows tool input details in the session preview text", async () => {
		await act(async () => {
			root.render(
				<BoardCard
					card={createCard()}
					index={0}
					columnId="in_progress"
					sessionSummary={{
						taskId: "task-1",
						state: "running",
						agentId: "cline",
						workspacePath: "/tmp/worktree",
						pid: null,
						startedAt: Date.now(),
						updatedAt: Date.now(),
						lastOutputAt: Date.now(),
						reviewReason: null,
						exitCode: null,
						lastHookAt: Date.now(),
						latestHookActivity: {
							activityText: "Using Read",
							toolName: "Read",
							toolInputSummary: "src/index.ts",
							finalMessage: null,
							hookEventName: "tool_call",
							notificationType: null,
							source: "cline-sdk",
						},
						latestTurnCheckpoint: null,
						previousTurnCheckpoint: null,
					}}
				/>,
			);
		});

		expect(container.textContent).toContain("Read(src/index.ts)");
		expect(container.textContent).not.toContain("Using Read");
	});

	it("shows non-cline tool activity in the compact tool label format", async () => {
		await act(async () => {
			root.render(
				<BoardCard
					card={createCard()}
					index={0}
					columnId="in_progress"
					sessionSummary={createSummary("running", {
						agentId: "claude",
						latestHookActivity: {
							activityText: "Completed Read: src/index.ts",
							toolName: "Read",
							toolInputSummary: null,
							finalMessage: null,
							hookEventName: "tool_result",
							notificationType: null,
							source: "claude",
						},
					})}
				/>,
			);
		});

		expect(container.textContent).toContain("Read(src/index.ts)");
		expect(container.textContent).not.toContain("Completed Read");
	});

	it("keeps canonical tool names in the session preview label", async () => {
		await act(async () => {
			root.render(
				<BoardCard
					card={createCard()}
					index={0}
					columnId="in_progress"
					sessionSummary={createSummary("running", {
						agentId: "kiro",
						latestHookActivity: {
							activityText: "Using fs_write: src/index.ts",
							toolName: "fs_write",
							toolInputSummary: null,
							finalMessage: null,
							hookEventName: "preToolUse",
							notificationType: null,
							source: "kiro",
						},
					})}
				/>,
			);
		});

		expect(container.textContent).toContain("fs_write(src/index.ts)");
	});

	it("parses codex tool activity into the compact tool label format", async () => {
		await act(async () => {
			root.render(
				<BoardCard
					card={createCard()}
					index={0}
					columnId="in_progress"
					sessionSummary={createSummary("running", {
						agentId: "codex",
						latestHookActivity: {
							activityText: "Calling Read: src/index.ts",
							toolName: null,
							toolInputSummary: null,
							finalMessage: null,
							hookEventName: "raw_response_item",
							notificationType: null,
							source: "codex",
						},
					})}
				/>,
			);
		});

		expect(container.textContent).toContain("Read(src/index.ts)");
		expect(container.textContent).not.toContain("Calling Read");
	});

	it("does not show a stale bare tool name for non-tool review updates", async () => {
		await act(async () => {
			root.render(
				<BoardCard
					card={createCard()}
					index={0}
					columnId="review"
					sessionSummary={createSummary("awaiting_review", {
						agentId: "kiro",
						latestHookActivity: {
							activityText: "Waiting for review",
							toolName: "fs_write",
							toolInputSummary: null,
							finalMessage: null,
							hookEventName: "stop",
							notificationType: null,
							source: "kiro",
						},
					})}
				/>,
			);
		});

		expect(container.textContent).toContain("Waiting for review");
		expect(container.textContent).not.toContain("fs_write");
	});

	it("keeps showing the last cline tool label during assistant streaming", async () => {
		await act(async () => {
			root.render(
				<BoardCard
					card={createCard()}
					index={0}
					columnId="in_progress"
					sessionSummary={{
						taskId: "task-1",
						state: "running",
						agentId: "cline",
						workspacePath: "/tmp/worktree",
						pid: null,
						startedAt: Date.now(),
						updatedAt: Date.now(),
						lastOutputAt: Date.now(),
						reviewReason: null,
						exitCode: null,
						lastHookAt: Date.now(),
						latestHookActivity: {
							activityText: "Agent active",
							toolName: "Read",
							toolInputSummary: "src/index.ts",
							finalMessage: "Looking at the file now",
							hookEventName: "assistant_delta",
							notificationType: null,
							source: "cline-sdk",
						},
						latestTurnCheckpoint: null,
						previousTurnCheckpoint: null,
					}}
				/>,
			);
		});

		expect(container.textContent).toContain("Read(src/index.ts)");
		expect(container.textContent).not.toContain("Thinking...");
	});

	it("renders a new card description before the async measure observer reports width", async () => {
		mockMeasureWidths = [0, 0, 0];

		await act(async () => {
			root.render(
				<BoardCard
					card={createCard({ prompt: "Task title||Freshly created task description" })}
					index={0}
					columnId="backlog"
				/>,
			);
		});

		expect(container.textContent).toContain("Freshly created task description");
	});

	it("renders session activity as single-line truncated text on trash cards", async () => {
		const preview =
			"Reviewing the archived implementation details and collecting the final notes for the handoff before cleanup hidden tail";

		await act(async () => {
			root.render(
				<TooltipProvider>
					<BoardCard
						card={createCard()}
						index={0}
						columnId="trash"
						sessionSummary={createSummary("awaiting_review", {
							latestHookActivity: {
								activityText: null,
								toolName: null,
								toolInputSummary: null,
								finalMessage: preview,
								hookEventName: "assistant_delta",
								notificationType: null,
								source: "cline-sdk",
							},
						})}
					/>
				</TooltipProvider>,
			);
		});

		const findButton = (label: string) =>
			Array.from(container.querySelectorAll("button")).find((button) => button.textContent?.trim() === label);

		// Session activity uses CSS truncation with no See more / Less buttons
		expect(findButton("See more")).toBeUndefined();
		expect(findButton("Less")).toBeUndefined();

		// The full text is in the DOM (CSS handles visual truncation)
		expect(container.textContent).toContain(preview);
	});

	it("renders session activity as single-line truncated text for running tasks", async () => {
		const preview =
			"Reviewing the archived implementation details and collecting the final notes for the handoff before cleanup hidden tail";

		await act(async () => {
			root.render(
				<BoardCard
					card={createCard()}
					index={0}
					columnId="in_progress"
					sessionSummary={createSummary("running", {
						latestHookActivity: {
							activityText: null,
							toolName: null,
							toolInputSummary: null,
							finalMessage: preview,
							hookEventName: "assistant_delta",
							notificationType: null,
							source: "cline-sdk",
						},
					})}
				/>,
			);
		});

		const findButton = (label: string) =>
			Array.from(container.querySelectorAll("button")).find((button) => button.textContent?.trim() === label);

		// Session activity uses CSS truncation with no See more / Less buttons
		expect(findButton("See more")).toBeUndefined();
		expect(findButton("Less")).toBeUndefined();

		// The full text is in the DOM (CSS handles visual truncation)
		expect(container.textContent).toContain(preview);
	});

	it("shows the latest assistant preview on active task cards", async () => {
		await act(async () => {
			root.render(
				<BoardCard
					card={createCard()}
					index={0}
					columnId="in_progress"
					sessionSummary={createSummary("running", {
						latestHookActivity: {
							activityText: "Reviewing the final diff",
							toolName: null,
							toolInputSummary: null,
							finalMessage: "Reviewing the final diff",
							hookEventName: "assistant_delta",
							notificationType: null,
							source: "cline-sdk",
						},
					})}
				/>,
			);
		});

		expect(container.textContent).toContain("Reviewing the final diff");
		expect(container.textContent).not.toContain("Thinking...");
	});

	it("shows normal agent messages without the agent prefix", async () => {
		await act(async () => {
			root.render(
				<BoardCard
					card={createCard()}
					index={0}
					columnId="in_progress"
					sessionSummary={createSummary("running", {
						agentId: "codex",
						latestHookActivity: {
							activityText: "Agent: checking the next file",
							toolName: null,
							toolInputSummary: null,
							finalMessage: null,
							hookEventName: "agent_message",
							notificationType: null,
							source: "codex",
						},
					})}
				/>,
			);
		});

		expect(container.textContent).toContain("checking the next file");
		expect(container.textContent).not.toContain("Agent:");
	});

	it("shows a resume play button on paused in-progress cards and calls the handler", async () => {
		const onResumeTask = vi.fn();
		for (const summary of [
			createSummary("idle"),
			createSummary("interrupted"),
			createSummary("failed"),
			createSummary("paused", { agentId: "pi", pid: 1234 }),
		]) {
			await act(async () => {
				root.render(
					<TooltipProvider>
						<BoardCard
							card={createCard()}
							index={0}
							columnId="in_progress"
							sessionSummary={summary}
							onResumeTask={onResumeTask}
						/>
					</TooltipProvider>,
				);
			});
			const resumeButton = container.querySelector<HTMLButtonElement>('button[aria-label="Resume task"]');
			await act(async () => {
				resumeButton?.dispatchEvent(new MouseEvent("mousedown", { bubbles: true }));
				resumeButton?.click();
			});
		}
		expect(onResumeTask).toHaveBeenCalledTimes(4);
		expect(onResumeTask).toHaveBeenCalledWith("task-1");
	});

	it("does not show a resume button for running, queued, review, non-Cline, or placeholder sessions", async () => {
		const onResumeTask = vi.fn();
		const queuedSummary = createSummary("running", {
			latestHookActivity: {
				activityText: "Waiting for model capacity",
				toolName: null,
				toolInputSummary: null,
				finalMessage: null,
				hookEventName: "concurrency_waiting",
				notificationType: null,
				source: "cline-sdk",
				queuePosition: 2,
			},
		});
		const placeholderSummary = createSummary("idle", { startedAt: null, agentId: null });
		const summaries: Array<RuntimeTaskSessionSummary | undefined> = [
			createSummary("running"),
			queuedSummary,
			createSummary("awaiting_review"),
			createSummary("idle", { agentId: "claude" }),
			createSummary("paused", { agentId: "pi", pid: null }),
			{ ...queuedSummary, state: "paused", agentId: "pi", pid: 1234 },
			placeholderSummary,
			undefined,
		];
		for (const summary of summaries) {
			await act(async () => {
				root.render(
					<TooltipProvider>
						<BoardCard
							card={createCard()}
							index={0}
							columnId="in_progress"
							sessionSummary={summary}
							onResumeTask={onResumeTask}
						/>
					</TooltipProvider>,
				);
			});
			expect(container.querySelector('button[aria-label="Resume task"]')).toBeNull();
		}
		expect(onResumeTask).not.toHaveBeenCalled();
	});

	it("does not show a resume button on backlog cards with a paused session", async () => {
		await act(async () => {
			root.render(
				<TooltipProvider>
					<BoardCard
						card={createCard()}
						index={0}
						columnId="backlog"
						sessionSummary={createSummary("idle")}
						onResumeTask={vi.fn()}
					/>
				</TooltipProvider>,
			);
		});
		expect(container.querySelector('button[aria-label="Resume task"]')).toBeNull();
	});
});

function createPullRequest(overrides?: Partial<RuntimeTaskPullRequest>): RuntimeTaskPullRequest {
	return {
		provider: "github",
		host: "github.com",
		repository: "cline/kanban",
		number: 123,
		url: "https://github.com/cline/kanban/pull/123",
		source: "manual",
		createdAt: 1,
		...overrides,
	};
}

function getCardHeaderRow(container: HTMLElement): HTMLDivElement | null {
	const shell = container.querySelector(".kb-board-card-shell");
	const cardBody = shell?.firstElementChild as HTMLDivElement | null;
	// The card body leads with an empty placeholder row; the header row is the first
	// row that contains the compact PR link.
	return (
		Array.from(cardBody?.children ?? []).find(
			(child): child is HTMLDivElement => child instanceof HTMLDivElement && child.querySelector("a") !== null,
		) ?? null
	);
}

describe("BoardCard pull request links", () => {
	let container: HTMLDivElement;
	let root: Root;
	let previousActEnvironment: boolean | undefined;

	beforeEach(() => {
		mockWorkspaceSnapshot = undefined;
		mockMeasureWidths = [240, 240, 240];
		mockMeasureCallCount = 0;
		previousActEnvironment = (globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean })
			.IS_REACT_ACT_ENVIRONMENT;
		(globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
		container = document.createElement("div");
		document.body.appendChild(container);
		root = createRoot(container);
		vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(() => ({
			x: 0,
			y: 0,
			left: 0,
			top: 0,
			width: 240,
			height: 32,
			right: 240,
			bottom: 32,
			toJSON: () => ({}),
		}));
	});

	afterEach(() => {
		act(() => {
			root.unmount();
		});
		vi.restoreAllMocks();
		container.remove();
		if (previousActEnvironment === undefined) {
			delete (globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT;
		} else {
			(globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT =
				previousActEnvironment;
		}
	});

	it("shows the latest compact PR link before the phase badge in the header", async () => {
		const phaseSummary = { phase: "implementing" as const, needsAttention: false, blockedReason: null };
		const first = createPullRequest({ number: 123, url: "https://github.com/cline/kanban/pull/123" });
		const latest = createPullRequest({ number: 456, url: "https://github.com/cline/kanban/pull/456" });

		await act(async () => {
			root.render(
				<TooltipProvider>
					<BoardCard
						card={createCard({ pullRequests: [first, latest] })}
						index={0}
						columnId="in_progress"
						phaseSummary={phaseSummary}
					/>
				</TooltipProvider>,
			);
		});

		const headerRow = getCardHeaderRow(container);
		expect(headerRow).toBeTruthy();
		const anchor = headerRow?.querySelector("a") as HTMLAnchorElement | null;
		expect(anchor).toBeInstanceOf(HTMLAnchorElement);
		expect(anchor?.textContent).toBe("#456");
		expect(anchor?.getAttribute("href")).toBe("https://github.com/cline/kanban/pull/456");
		expect(anchor?.getAttribute("target")).toBe("_blank");
		expect(anchor?.getAttribute("rel")).toBe("noopener noreferrer");

		const phaseBadge = container.querySelector('[aria-label="implementing"]');
		expect(phaseBadge).toBeTruthy();
		const followsAnchor =
			anchor && phaseBadge ? anchor.compareDocumentPosition(phaseBadge) & Node.DOCUMENT_POSITION_FOLLOWING : 0;
		expect(followsAnchor).toBeTruthy();
	});

	it("shows only the latest of multiple PRs on the card", async () => {
		await act(async () => {
			root.render(
				<TooltipProvider>
					<BoardCard
						card={createCard({
							pullRequests: [
								createPullRequest({ number: 1, url: "https://github.com/cline/kanban/pull/1" }),
								createPullRequest({ number: 2, url: "https://github.com/cline/kanban/pull/2" }),
								createPullRequest({ number: 3, url: "https://github.com/cline/kanban/pull/3" }),
							],
						})}
						index={0}
						columnId="review"
					/>
				</TooltipProvider>,
			);
		});

		const anchors = container.querySelectorAll(".kb-board-card-shell a");
		expect(anchors.length).toBe(1);
		expect(anchors[0]?.textContent).toBe("#3");
	});

	it("shows the link on trash cards without inheriting the title strike-through", async () => {
		await act(async () => {
			root.render(
				<TooltipProvider>
					<BoardCard card={createCard({ pullRequests: [createPullRequest()] })} index={0} columnId="trash" />
				</TooltipProvider>,
			);
		});

		const anchor = container.querySelector(".kb-board-card-shell a") as HTMLAnchorElement | null;
		expect(anchor).toBeInstanceOf(HTMLAnchorElement);
		expect(anchor?.textContent).toBe("#123");
		expect(anchor?.getAttribute("target")).toBe("_blank");
		expect(anchor?.getAttribute("rel")).toBe("noopener noreferrer");
		expect(anchor?.classList.contains("line-through")).toBe(false);

		const title = container.querySelector(".kb-board-card-shell p");
		expect(title?.classList.contains("line-through")).toBe(true);
	});

	it("does not trigger card selection or handlers when interacting with the PR link", async () => {
		const onClick = vi.fn();
		const onDependencyPointerDown = vi.fn();

		await act(async () => {
			root.render(
				<TooltipProvider>
					<BoardCard
						card={createCard({ pullRequests: [createPullRequest()] })}
						index={0}
						columnId="backlog"
						onClick={onClick}
						onDependencyPointerDown={onDependencyPointerDown}
					/>
				</TooltipProvider>,
			);
		});

		const anchor = container.querySelector(".kb-board-card-shell a") as HTMLAnchorElement | null;
		expect(anchor).toBeInstanceOf(HTMLAnchorElement);
		await act(async () => {
			anchor?.dispatchEvent(new MouseEvent("mousedown", { bubbles: true, metaKey: true }));
			anchor?.click();
		});
		expect(onClick).not.toHaveBeenCalled();
		expect(onDependencyPointerDown).not.toHaveBeenCalled();
	});

	it("renders no PR anchor when the card has no pull requests", async () => {
		await act(async () => {
			root.render(<BoardCard card={createCard()} index={0} columnId="backlog" />);
		});

		expect(container.querySelector(".kb-board-card-shell a")).toBeNull();
	});
});
