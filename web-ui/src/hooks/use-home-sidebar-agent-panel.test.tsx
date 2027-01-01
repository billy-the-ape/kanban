import { act, type ReactElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { selectNewestTaskSessionSummary } from "@/hooks/home-sidebar-agent-panel-session-summary";
import { useHomeSidebarAgentPanel } from "@/hooks/use-home-sidebar-agent-panel";
import { agentDefinitionTestDefaults } from "@/runtime/agent-definition-test-defaults";
import { autoReviewTestDefaults } from "@/runtime/runtime-config-test-defaults";
import type { RuntimeConfigResponse, RuntimeTaskSessionSummary } from "@/runtime/types";

const startTaskSessionMutateMock = vi.hoisted(() => vi.fn());
const stopTaskSessionMutateMock = vi.hoisted(() => vi.fn());
const reloadTaskChatSessionMutateMock = vi.hoisted(() => vi.fn());
const clearTaskChatSessionMutateMock = vi.hoisted(() => vi.fn());
const notifyErrorMock = vi.hoisted(() => vi.fn());

vi.mock("@/runtime/trpc-client", () => ({
	getRuntimeTrpcClient: (workspaceId: string | null) => ({
		runtime: {
			startTaskSession: {
				mutate: (input: object) => startTaskSessionMutateMock({ workspaceId, ...input }),
			},
			stopTaskSession: {
				mutate: (input: object) => stopTaskSessionMutateMock({ workspaceId, ...input }),
			},
			reloadTaskChatSession: {
				mutate: (input: object) => reloadTaskChatSessionMutateMock({ workspaceId, ...input }),
			},
			clearTaskChatSession: {
				mutate: (input: object) => clearTaskChatSessionMutateMock({ workspaceId, ...input }),
			},
		},
	}),
}));

vi.mock("@/runtime/task-session-geometry", () => ({
	estimateTaskSessionGeometry: () => ({ cols: 120, rows: 24 }),
}));

vi.mock("@/components/app-toaster", () => ({
	notifyError: notifyErrorMock,
}));

vi.mock("@/terminal/theme-colors", () => ({
	useTerminalThemeColors: () => ({ surfaceRaised: "#24292E", textPrimary: "#E6EDF3" }),
}));

// The two session surfaces bring xterm and a chat composer with them. Only the
// home session header is under test, so the surfaces stay as text markers that
// keep their position in the rendered tree.
vi.mock("@/components/detail-panels/cline-agent-chat-panel", () => ({
	ClineAgentChatPanel: () => "chat-panel",
}));

vi.mock("@/components/detail-panels/agent-terminal-panel", () => ({
	AgentTerminalPanel: () => "terminal-panel",
}));

function createSummary(state: RuntimeTaskSessionSummary["state"], updatedAt: number): RuntimeTaskSessionSummary {
	return {
		taskId: "__home_agent__:workspace:cline",
		state,
		agentId: "cline",
		workspacePath: "/tmp/repo",
		pid: null,
		startedAt: 1,
		updatedAt,
		lastOutputAt: updatedAt,
		reviewReason: null,
		exitCode: null,
		lastHookAt: null,
		latestHookActivity: null,
		latestTurnCheckpoint: null,
		previousTurnCheckpoint: null,
	};
}

function createRuntimeConfig(overrides: Partial<RuntimeConfigResponse> = {}): RuntimeConfigResponse {
	return {
		selectedAgentId: "cline",
		selectedShortcutLabel: null,
		agentAutonomousModeEnabled: true,
		effectiveCommand: "cline",
		globalConfigPath: "/tmp/global-config.json",
		projectConfigPath: "/tmp/project-config.json",
		readyForReviewNotificationsEnabled: true,
		detectedCommands: ["cline", "codex"],
		agents: [
			{
				id: "cline",
				label: "Cline",
				binary: "cline",
				command: "cline",
				defaultArgs: [],
				installed: true,
				configured: true,
				...agentDefinitionTestDefaults,
			},
			{
				id: "codex",
				label: "OpenAI Codex",
				binary: "codex",
				command: "codex",
				defaultArgs: [],
				installed: true,
				configured: true,
				...agentDefinitionTestDefaults,
			},
		],
		shortcuts: [],
		clineProviderSettings: {
			providerId: "anthropic",
			modelId: "claude-sonnet-4-6",
			baseUrl: null,
			apiKeyConfigured: false,
			oauthProvider: null,
			oauthAccessTokenConfigured: false,
			oauthRefreshTokenConfigured: false,
			oauthAccountId: null,
			oauthExpiresAt: null,
		},
		commitPromptTemplate: "commit",
		openPrPromptTemplate: "pr",
		commitPromptTemplateDefault: "commit",
		openPrPromptTemplateDefault: "pr",
		contextBudget: null,
		effectiveContextWindow: null,
		reviewPolicy: null,
		verification: null,
		gitDeliveryPolicy: null,
		taskDispatchPolicy: null,
		reliableCompletion: {
			enabled: false,
			reviewRequired: false,
			checksRequired: false,
			pushRequired: false,
			dispatchEnabled: false,
			workerLimit: 1,
		},
		...autoReviewTestDefaults,
		...overrides,
	};
}

function HomeSidebarAgentPanelHarness({ config }: { config: RuntimeConfigResponse | null }): ReactElement {
	const panel = useHomeSidebarAgentPanel({
		currentProjectId: "workspace-1",
		hasNoProjects: false,
		runtimeProjectConfig: config,
		clineSessionContextVersion: 0,
		taskSessions: {},
		workspaceGit: {
			currentBranch: "main",
			defaultBranch: "main",
			branches: ["main"],
		},
		latestTaskChatMessage: null,
		taskChatMessagesByTaskId: {},
	});

	return <div data-testid="agent-section">{panel}</div>;
}

function getNewSessionButton(container: HTMLElement): HTMLButtonElement | null {
	const button = container.querySelector('button[aria-label="Start a new session"]');
	if (button === null) {
		return null;
	}
	if (!(button instanceof HTMLButtonElement)) {
		throw new Error("Expected the new-session action to be a button.");
	}
	return button;
}

async function renderPanel(root: Root, config: RuntimeConfigResponse | null): Promise<void> {
	await act(async () => {
		root.render(<HomeSidebarAgentPanelHarness config={config} />);
		await Promise.resolve();
	});
}

async function clickNewSession(container: HTMLElement): Promise<void> {
	const button = getNewSessionButton(container);
	if (button === null) {
		throw new Error("Expected a new-session action.");
	}
	await act(async () => {
		button.click();
		await Promise.resolve();
		await Promise.resolve();
	});
}

describe("selectNewestTaskSessionSummary", () => {
	it("prefers the newer summary when the home sidebar session finishes after starting", () => {
		const localRunningSummary = createSummary("running", 10);
		const streamedIdleSummary = createSummary("idle", 20);

		expect(selectNewestTaskSessionSummary(localRunningSummary, streamedIdleSummary)).toEqual(streamedIdleSummary);
	});

	it("ignores a stale replayed summary when the live home sidebar session is newer", () => {
		const liveRunningSummary = createSummary("running", 20);
		const staleInterruptedSummary = createSummary("interrupted", 10);

		expect(selectNewestTaskSessionSummary(liveRunningSummary, staleInterruptedSummary)).toEqual(liveRunningSummary);
	});

	it("keeps the available summary when only one source has session state", () => {
		const localRunningSummary = createSummary("running", 10);

		expect(selectNewestTaskSessionSummary(localRunningSummary, null)).toEqual(localRunningSummary);
		expect(selectNewestTaskSessionSummary(null, localRunningSummary)).toEqual(localRunningSummary);
	});
});

describe("useHomeSidebarAgentPanel new session action", () => {
	let container: HTMLDivElement;
	let root: Root;
	let previousActEnvironment: boolean | undefined;

	beforeEach(() => {
		startTaskSessionMutateMock.mockReset();
		stopTaskSessionMutateMock.mockReset();
		reloadTaskChatSessionMutateMock.mockReset();
		clearTaskChatSessionMutateMock.mockReset();
		clearTaskChatSessionMutateMock.mockResolvedValue({ ok: true, summary: null });
		stopTaskSessionMutateMock.mockResolvedValue({ ok: true, summary: null });
		startTaskSessionMutateMock.mockImplementation(async ({ taskId }: { taskId: string }) => ({
			ok: true,
			summary: { ...createSummary("running", Date.now()), taskId, agentId: "codex" as const },
		}));
		notifyErrorMock.mockReset();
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

	it("sits above the home chat session and clears that conversation when clicked", async () => {
		await renderPanel(root, createRuntimeConfig());

		const button = getNewSessionButton(container);
		expect(button).toBeInstanceOf(HTMLButtonElement);
		// The action belongs to the session surface it resets, so it renders in the
		// panel's own header row rather than in the sidebar chrome above it.
		const section = container.querySelector('[data-testid="agent-section"]');
		const panelWrapper = section?.firstElementChild;
		if (!(panelWrapper instanceof HTMLElement)) {
			throw new Error("Expected the agent panel to render a container.");
		}
		const header = panelWrapper.firstElementChild;
		if (!(header instanceof HTMLElement)) {
			throw new Error("Expected the agent panel to render a header row.");
		}
		expect(header.contains(button)).toBe(true);
		const childNodes = Array.from(panelWrapper.childNodes);
		const panelIndex = childNodes.findIndex((node) => node.textContent === "chat-panel");
		const headerIndex = childNodes.indexOf(header);
		expect(panelIndex).toBeGreaterThan(-1);
		expect(headerIndex).toBeGreaterThanOrEqual(0);
		expect(headerIndex).toBeLessThan(panelIndex);
		expect(clearTaskChatSessionMutateMock).not.toHaveBeenCalled();

		await clickNewSession(container);

		expect(clearTaskChatSessionMutateMock).toHaveBeenCalledWith({
			workspaceId: "workspace-1",
			taskId: "__home_agent__:workspace-1:cline",
		});
		// The sidebar chat starts lazily on the next message, so a reset must not
		// launch a session behind the user's back.
		expect(startTaskSessionMutateMock).not.toHaveBeenCalled();
		expect(notifyErrorMock).not.toHaveBeenCalled();
	});

	it("keeps the new-session action busy while the reset runs", async () => {
		let resolveClear: ((value: { ok: boolean; summary: null }) => void) | null = null;
		clearTaskChatSessionMutateMock.mockImplementationOnce(
			() =>
				new Promise<{ ok: boolean; summary: null }>((resolve) => {
					resolveClear = resolve;
				}),
		);
		await renderPanel(root, createRuntimeConfig());

		await clickNewSession(container);

		const button = getNewSessionButton(container);
		expect(button?.disabled).toBe(true);

		await act(async () => {
			if (resolveClear === null) {
				throw new Error("Expected the clear request to be outstanding.");
			}
			resolveClear({ ok: true, summary: null });
			await Promise.resolve();
			await Promise.resolve();
		});

		expect(getNewSessionButton(container)?.disabled).toBe(false);
	});

	it("offers a new session for a terminal agent too", async () => {
		await renderPanel(root, createRuntimeConfig({ selectedAgentId: "codex", effectiveCommand: "codex" }));

		expect(getNewSessionButton(container)).toBeInstanceOf(HTMLButtonElement);
		expect(container.textContent).toContain("terminal-panel");

		await clickNewSession(container);

		// A terminal session holds a live process, so the reset stops it instead of
		// clearing a chat transcript that never existed.
		expect(stopTaskSessionMutateMock).toHaveBeenCalledWith({
			workspaceId: "workspace-1",
			taskId: "__home_agent__:workspace-1:codex",
		});
		expect(clearTaskChatSessionMutateMock).not.toHaveBeenCalled();
	});

	it("stays out of the home fallback states where no session exists", async () => {
		await renderPanel(root, createRuntimeConfig({ selectedAgentId: "codex", effectiveCommand: null }));

		expect(getNewSessionButton(container)).toBeNull();
	});
});
