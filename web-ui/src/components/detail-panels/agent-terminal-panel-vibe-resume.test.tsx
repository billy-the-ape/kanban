import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { AgentTerminalPanel } from "@/components/detail-panels/agent-terminal-panel";
import { TooltipProvider } from "@/components/ui/tooltip";
import type { RuntimeTaskSessionSummary } from "@/runtime/types";

const ensurePersistentTerminalMock = vi.hoisted(() => vi.fn());
const disposePersistentTerminalMock = vi.hoisted(() => vi.fn());
const registerTerminalControllerMock = vi.hoisted(() => vi.fn());
const startTaskSessionMock = vi.hoisted(() => vi.fn());
const getStateMock = vi.hoisted(() => vi.fn());

vi.mock("@/terminal/persistent-terminal-manager", () => ({
	ensurePersistentTerminal: ensurePersistentTerminalMock,
	disposePersistentTerminal: disposePersistentTerminalMock,
}));

vi.mock("@/terminal/terminal-controller-registry", () => ({
	registerTerminalController: registerTerminalControllerMock,
}));

vi.mock("@/runtime/trpc-client", () => ({
	getRuntimeTrpcClient: () => ({
		workspace: {
			getState: { query: getStateMock },
		},
		runtime: {
			startTaskSession: { mutate: startTaskSessionMock },
		},
	}),
}));

function createPersistentTerminalMock() {
	return {
		subscribe: vi.fn(() => vi.fn()),
		mount: vi.fn(),
		unmount: vi.fn(),
		reset: vi.fn(),
		input: vi.fn(() => true),
		paste: vi.fn(() => true),
		waitForLikelyPrompt: vi.fn(async () => true),
		clear: vi.fn(),
		focus: vi.fn(),
		stop: vi.fn(async () => {}),
	};
}

function createVibeSummary(overrides: Partial<RuntimeTaskSessionSummary> = {}): RuntimeTaskSessionSummary {
	return {
		taskId: "task-1",
		state: "idle",
		agentId: "vibe",
		pid: null,
		workspacePath: "/tmp/task",
		startedAt: 1,
		updatedAt: 2,
		lastOutputAt: 2,
		reviewReason: null,
		exitCode: null,
		lastHookAt: null,
		latestHookActivity: null,
		externalSessionId: "123e4567-e89b-42d3-a456-426614174000",
		...overrides,
	};
}

function requireButton(container: HTMLElement, testId: string): HTMLButtonElement {
	const button = container.querySelector<HTMLButtonElement>(`[data-testid="${testId}"]`);
	if (!button) {
		throw new Error(`Expected a button with data-testid=${testId}.`);
	}
	return button;
}

describe("AgentTerminalPanel Vibe recovery", () => {
	let container: HTMLDivElement;
	let root: Root;
	let previousActEnvironment: boolean | undefined;

	beforeEach(() => {
		previousActEnvironment = (globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean })
			.IS_REACT_ACT_ENVIRONMENT;
		(globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
		ensurePersistentTerminalMock.mockReturnValue(createPersistentTerminalMock());
		ensurePersistentTerminalMock.mockClear();
		disposePersistentTerminalMock.mockClear();
		registerTerminalControllerMock.mockClear();
		startTaskSessionMock.mockReset();
		getStateMock.mockReset();
		getStateMock.mockResolvedValue({
			board: {
				columns: [
					{
						id: "review",
						cards: [{ id: "task-1", baseRef: "main" }],
					},
				],
			},
		});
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

	async function renderPanel(props: Parameters<typeof AgentTerminalPanel>[0]): Promise<void> {
		await act(async () => {
			root.render(
				<TooltipProvider>
					<AgentTerminalPanel {...props} />
				</TooltipProvider>,
			);
		});
	}

	it("offers an exact-session resume for an idle Vibe record", async () => {
		const summary = createVibeSummary();
		const onSummary = vi.fn();
		await renderPanel({
			taskId: "task-1",
			workspaceId: "workspace-1",
			summary,
			onSummary,
		});

		expect(requireButton(container, "resume-vibe-session-button")).toBeTruthy();
		expect(container.textContent).toContain("without replaying the original prompt");
	});

	it("resolves the stored base ref and resumes with an empty prompt", async () => {
		const summary = createVibeSummary();
		const onSummary = vi.fn();
		const resumedSummary = { ...summary, state: "awaiting_review" as const, pid: 4321 };
		startTaskSessionMock.mockResolvedValue({ ok: true, summary: resumedSummary });
		await renderPanel({
			taskId: "task-1",
			workspaceId: "workspace-1",
			summary,
			onSummary,
		});

		act(() => {
			requireButton(container, "resume-vibe-session-button").click();
		});
		await act(async () => {
			await Promise.resolve();
			await Promise.resolve();
		});

		expect(getStateMock).toHaveBeenCalledOnce();
		expect(startTaskSessionMock).toHaveBeenCalledWith({
			taskId: "task-1",
			prompt: "",
			baseRef: "main",
			resumeFromTrash: true,
			agentId: "vibe",
			updateBaseRefBeforeStart: false,
		});
		expect(onSummary).toHaveBeenCalledWith(resumedSummary);
	});

	it("does not offer recovery for a live or unidentified Vibe session", async () => {
		await renderPanel({
			taskId: "task-1",
			workspaceId: "workspace-1",
			summary: createVibeSummary({ pid: 4321 }),
		});
		expect(container.querySelector('[data-testid="resume-vibe-session-button"]')).toBeNull();

		await renderPanel({
			taskId: "task-1",
			workspaceId: "workspace-1",
			summary: createVibeSummary({ externalSessionId: null }),
		});
		expect(container.querySelector('[data-testid="resume-vibe-session-button"]')).toBeNull();
	});

	it("shows a server refusal instead of silently starting another session", async () => {
		startTaskSessionMock.mockResolvedValue({ ok: false, summary: null, error: "Saved Vibe session is unavailable." });
		await renderPanel({
			taskId: "task-1",
			workspaceId: "workspace-1",
			summary: createVibeSummary(),
		});

		act(() => {
			requireButton(container, "resume-vibe-session-button").click();
		});
		await act(async () => {
			await Promise.resolve();
			await Promise.resolve();
		});

		expect(container.textContent).toContain("Saved Vibe session is unavailable.");
		expect(startTaskSessionMock).toHaveBeenCalledTimes(1);
	});
});
