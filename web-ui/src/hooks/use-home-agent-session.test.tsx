import { act, useCallback, useEffect, useState } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { useHomeAgentSession } from "@/hooks/use-home-agent-session";
import type { RuntimeConfigResponse, RuntimeGitRepositoryInfo, RuntimeTaskSessionSummary } from "@/runtime/types";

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

interface HookSnapshot {
	panelMode: ReturnType<typeof useHomeAgentSession>["panelMode"];
	sessionKeys: string[];
	taskId: string | null;
	isResetting: boolean;
	resetSession: () => Promise<void>;
	/** Stands in for the runtime state stream delivering a newer summary. */
	upsertSummary: (summary: RuntimeTaskSessionSummary) => void;
}

function createSummary(
	taskId: string,
	agentId: RuntimeTaskSessionSummary["agentId"],
	overrides: Partial<RuntimeTaskSessionSummary> = {},
): RuntimeTaskSessionSummary {
	return {
		taskId,
		state: "running",
		agentId,
		workspacePath: "/tmp/repo",
		pid: 1234,
		startedAt: Date.now(),
		updatedAt: Date.now(),
		lastOutputAt: Date.now(),
		reviewReason: null,
		exitCode: null,
		lastHookAt: null,
		latestHookActivity: null,
		latestTurnCheckpoint: null,
		previousTurnCheckpoint: null,
		...overrides,
	};
}

function createRuntimeConfig(overrides: Partial<RuntimeConfigResponse> = {}): RuntimeConfigResponse {
	return {
		selectedAgentId: "codex",
		selectedShortcutLabel: null,
		agentAutonomousModeEnabled: true,
		effectiveCommand: "codex --dangerously-bypass-approvals-and-sandbox",
		globalConfigPath: "/tmp/global-config.json",
		projectConfigPath: "/tmp/project-config.json",
		readyForReviewNotificationsEnabled: true,
		detectedCommands: ["codex", "claude", "cline"],
		agents: [
			{
				id: "codex",
				label: "OpenAI Codex",
				binary: "codex",
				command: "codex --dangerously-bypass-approvals-and-sandbox",
				defaultArgs: [],
				installed: true,
				configured: true,
			},
			{
				id: "claude",
				label: "Claude Code",
				binary: "claude",
				command: "claude --dangerously-skip-permissions",
				defaultArgs: [],
				installed: true,
				configured: false,
			},
			{
				id: "cline",
				label: "Cline",
				binary: "cline",
				command: "cline",
				defaultArgs: [],
				installed: true,
				configured: false,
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
		...overrides,
	} as RuntimeConfigResponse;
}

function createLegacyRuntimeConfig(overrides: Partial<RuntimeConfigResponse> = {}): RuntimeConfigResponse {
	const { clineProviderSettings: _clineProviderSettings, ...legacyConfig } = createRuntimeConfig(overrides);
	return legacyConfig as RuntimeConfigResponse;
}

function createClineRuntimeConfig(): RuntimeConfigResponse {
	return createRuntimeConfig({ selectedAgentId: "cline", effectiveCommand: "cline" });
}

const DEFAULT_WORKSPACE_GIT: RuntimeGitRepositoryInfo = {
	currentBranch: "main",
	defaultBranch: "main",
	branches: ["main"],
};

function createFlushPromises(): Promise<void> {
	return Promise.resolve().then(() => Promise.resolve());
}

function createDeferred<T>(): { promise: Promise<T>; resolve: (value: T) => void } {
	let resolvePromise: ((value: T) => void) | null = null;
	const promise = new Promise<T>((resolve) => {
		resolvePromise = resolve;
	});
	if (!resolvePromise) {
		throw new Error("Could not create deferred promise.");
	}
	return {
		promise,
		resolve: resolvePromise,
	};
}

function requireSnapshot(snapshot: HookSnapshot | null): HookSnapshot {
	if (snapshot === null) {
		throw new Error("Expected a hook snapshot.");
	}
	return snapshot;
}

function requireTaskId(taskId: string | null): string {
	if (taskId === null) {
		throw new Error("Expected a task id.");
	}
	return taskId;
}

function HookHarness({
	config,
	clineSessionContextVersion = 0,
	currentProjectId,
	onSnapshot,
	workspaceGit = DEFAULT_WORKSPACE_GIT,
	seedSessionSummary = false,
}: {
	config: RuntimeConfigResponse | null;
	clineSessionContextVersion?: number;
	currentProjectId: string | null;
	onSnapshot: (snapshot: HookSnapshot) => void;
	workspaceGit?: RuntimeGitRepositoryInfo | null;
	seedSessionSummary?: boolean;
}): null {
	const [sessionSummaries, setSessionSummaries] = useState<Record<string, RuntimeTaskSessionSummary>>({});
	const upsertSessionSummary = useCallback((summary: RuntimeTaskSessionSummary) => {
		setSessionSummaries((currentSessions) => ({
			...currentSessions,
			[summary.taskId]: summary,
		}));
	}, []);
	const result = useHomeAgentSession({
		currentProjectId,
		runtimeProjectConfig: config,
		workspaceGit,
		clineSessionContextVersion,
		sessionSummaries,
		setSessionSummaries,
		upsertSessionSummary,
	});

	useEffect(() => {
		if (!seedSessionSummary || !result.taskId) {
			return;
		}
		upsertSessionSummary(createSummary(result.taskId, config?.selectedAgentId ?? "cline"));
	}, [config?.selectedAgentId, result.taskId, seedSessionSummary, upsertSessionSummary]);

	useEffect(() => {
		onSnapshot({
			panelMode: result.panelMode,
			sessionKeys: Object.keys(sessionSummaries),
			taskId: result.taskId,
			isResetting: result.isResetting,
			resetSession: result.resetSession,
			upsertSummary: upsertSessionSummary,
		});
	}, [
		onSnapshot,
		result.isResetting,
		result.panelMode,
		result.resetSession,
		result.taskId,
		sessionSummaries,
		upsertSessionSummary,
	]);

	return null;
}

describe("useHomeAgentSession", () => {
	let container: HTMLDivElement;
	let root: Root;
	let previousActEnvironment: boolean | undefined;

	beforeEach(() => {
		startTaskSessionMutateMock.mockReset();
		stopTaskSessionMutateMock.mockReset();
		reloadTaskChatSessionMutateMock.mockReset();
		clearTaskChatSessionMutateMock.mockReset();
		clearTaskChatSessionMutateMock.mockImplementation(async ({ taskId }: { taskId: string }) => ({
			ok: true,
			summary: createSummary(taskId, "cline"),
		}));
		// The runtime's stop only signals the process, so it answers with the still
		// live summary; exit is recorded later by the PTY handler.
		stopTaskSessionMutateMock.mockImplementation(async ({ taskId }: { taskId: string }) => ({
			ok: true,
			summary: createSummary(taskId, "codex"),
		}));
		startTaskSessionMutateMock.mockImplementation(async ({ taskId }: { taskId: string }) => ({
			ok: true,
			summary: createSummary(taskId, "codex"),
		}));
		reloadTaskChatSessionMutateMock.mockImplementation(async ({ taskId }: { taskId: string }) => ({
			ok: true,
			summary: createSummary(taskId, "cline"),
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

	it("starts a home terminal session and rotates it when the selected agent changes", async () => {
		let latestSnapshot: HookSnapshot | null = null;

		await act(async () => {
			root.render(
				<HookHarness
					config={createRuntimeConfig()}
					currentProjectId="workspace-1"
					onSnapshot={(snapshot) => {
						latestSnapshot = snapshot;
					}}
				/>,
			);
			await createFlushPromises();
		});

		const initialSnapshot = requireSnapshot(latestSnapshot);
		const initialTaskId = initialSnapshot.taskId;
		expect(initialSnapshot.panelMode).toBe("terminal");
		expect(initialTaskId).toMatch(/^__home_agent__:workspace-1:codex$/);
		expect(startTaskSessionMutateMock).toHaveBeenCalledTimes(1);
		expect(startTaskSessionMutateMock).toHaveBeenLastCalledWith(
			expect.objectContaining({
				taskId: initialTaskId,
				prompt: "",
				baseRef: "main",
			}),
		);
		expect(initialSnapshot.sessionKeys).toEqual([initialTaskId]);

		await act(async () => {
			root.render(
				<HookHarness
					config={createRuntimeConfig({
						selectedAgentId: "claude",
						effectiveCommand: "claude --dangerously-skip-permissions",
					})}
					currentProjectId="workspace-1"
					onSnapshot={(snapshot) => {
						latestSnapshot = snapshot;
					}}
				/>,
			);
			await createFlushPromises();
		});

		const rotatedSnapshot = requireSnapshot(latestSnapshot);
		expect(rotatedSnapshot.panelMode).toBe("terminal");
		expect(rotatedSnapshot.taskId).toMatch(/^__home_agent__:workspace-1:claude$/);
		expect(rotatedSnapshot.taskId).not.toBe(initialTaskId);
		expect(startTaskSessionMutateMock).toHaveBeenCalledTimes(2);
		expect(stopTaskSessionMutateMock).toHaveBeenCalledWith({
			workspaceId: "workspace-1",
			taskId: initialTaskId,
		});
		expect(rotatedSnapshot.sessionKeys).toEqual([rotatedSnapshot.taskId]);
	});

	it("does not restart the home terminal session on a no-op rerender", async () => {
		let latestSnapshot: HookSnapshot | null = null;

		await act(async () => {
			root.render(
				<HookHarness
					config={createRuntimeConfig()}
					currentProjectId="workspace-1"
					onSnapshot={(snapshot) => {
						latestSnapshot = snapshot;
					}}
				/>,
			);
			await createFlushPromises();
		});

		const initialTaskId = requireTaskId(requireSnapshot(latestSnapshot).taskId);

		await act(async () => {
			root.render(
				<HookHarness
					config={createRuntimeConfig()}
					currentProjectId="workspace-1"
					onSnapshot={(snapshot) => {
						latestSnapshot = snapshot;
					}}
				/>,
			);
			await createFlushPromises();
		});

		const rerenderedSnapshot = requireSnapshot(latestSnapshot);
		expect(rerenderedSnapshot.taskId).toBe(initialTaskId);
		expect(startTaskSessionMutateMock).toHaveBeenCalledTimes(1);
		expect(stopTaskSessionMutateMock).not.toHaveBeenCalled();
	});

	it("starts the home terminal session even when a stale summary was restored", async () => {
		let latestSnapshot: HookSnapshot | null = null;

		await act(async () => {
			root.render(
				<HookHarness
					config={createRuntimeConfig()}
					currentProjectId="workspace-1"
					seedSessionSummary
					onSnapshot={(snapshot) => {
						latestSnapshot = snapshot;
					}}
				/>,
			);
			await createFlushPromises();
		});

		const snapshot = requireSnapshot(latestSnapshot);
		expect(snapshot.panelMode).toBe("terminal");
		expect(snapshot.taskId).toMatch(/^__home_agent__:workspace-1:codex$/);
		expect(startTaskSessionMutateMock).toHaveBeenCalledTimes(1);
		expect(startTaskSessionMutateMock).toHaveBeenLastCalledWith(
			expect.objectContaining({
				taskId: snapshot.taskId,
				prompt: "",
				baseRef: "main",
			}),
		);
	});

	it("keeps the same cline home chat session id when the provider changes", async () => {
		let latestSnapshot: HookSnapshot | null = null;

		await act(async () => {
			root.render(
				<HookHarness
					config={createRuntimeConfig({
						selectedAgentId: "cline",
						effectiveCommand: "cline",
					})}
					currentProjectId="workspace-1"
					onSnapshot={(snapshot) => {
						latestSnapshot = snapshot;
					}}
				/>,
			);
			await createFlushPromises();
		});

		const anthropicSnapshot = requireSnapshot(latestSnapshot);
		const anthropicTaskId = anthropicSnapshot.taskId;
		expect(anthropicSnapshot.panelMode).toBe("chat");
		expect(anthropicTaskId).toMatch(/^__home_agent__:workspace-1:cline$/);
		expect(startTaskSessionMutateMock).not.toHaveBeenCalled();

		await act(async () => {
			root.render(
				<HookHarness
					config={createRuntimeConfig({
						selectedAgentId: "cline",
						effectiveCommand: "cline",
						clineProviderSettings: {
							providerId: "oca",
							modelId: "gpt-5",
							baseUrl: null,
							apiKeyConfigured: false,
							oauthProvider: null,
							oauthAccessTokenConfigured: false,
							oauthRefreshTokenConfigured: false,
							oauthAccountId: null,
							oauthExpiresAt: null,
						},
					})}
					currentProjectId="workspace-1"
					onSnapshot={(snapshot) => {
						latestSnapshot = snapshot;
					}}
				/>,
			);
			await createFlushPromises();
		});

		const updatedSnapshot = requireSnapshot(latestSnapshot);
		expect(updatedSnapshot.panelMode).toBe("chat");
		expect(updatedSnapshot.taskId).toMatch(/^__home_agent__:workspace-1:cline$/);
		expect(updatedSnapshot.taskId).toBe(anthropicTaskId);
		expect(stopTaskSessionMutateMock).not.toHaveBeenCalled();
		expect(startTaskSessionMutateMock).not.toHaveBeenCalled();
	});

	it("reloads the home cline chat session when the Cline session context version changes", async () => {
		let latestSnapshot: HookSnapshot | null = null;

		await act(async () => {
			root.render(
				<HookHarness
					config={createRuntimeConfig({
						selectedAgentId: "cline",
						effectiveCommand: "cline",
					})}
					clineSessionContextVersion={0}
					currentProjectId="workspace-1"
					seedSessionSummary
					onSnapshot={(snapshot) => {
						latestSnapshot = snapshot;
					}}
				/>,
			);
			await createFlushPromises();
		});

		const firstTaskId = requireTaskId(requireSnapshot(latestSnapshot).taskId);
		expect(firstTaskId).toMatch(/^__home_agent__:workspace-1:cline$/);
		expect(startTaskSessionMutateMock).not.toHaveBeenCalled();

		await act(async () => {
			root.render(
				<HookHarness
					config={createRuntimeConfig({
						selectedAgentId: "cline",
						effectiveCommand: "cline",
					})}
					clineSessionContextVersion={1}
					currentProjectId="workspace-1"
					seedSessionSummary
					onSnapshot={(snapshot) => {
						latestSnapshot = snapshot;
					}}
				/>,
			);
			await createFlushPromises();
		});

		const secondTaskId = requireTaskId(requireSnapshot(latestSnapshot).taskId);
		expect(secondTaskId).toMatch(/^__home_agent__:workspace-1:cline$/);
		expect(secondTaskId).toBe(firstTaskId);
		expect(reloadTaskChatSessionMutateMock).toHaveBeenCalledWith({
			workspaceId: "workspace-1",
			taskId: firstTaskId,
		});
		expect(stopTaskSessionMutateMock).not.toHaveBeenCalled();
		expect(startTaskSessionMutateMock).not.toHaveBeenCalled();
	});

	it("falls back to empty cline settings when older config shapes omit them", async () => {
		let latestSnapshot: HookSnapshot | null = null;

		await act(async () => {
			root.render(
				<HookHarness
					config={createLegacyRuntimeConfig({
						selectedAgentId: "cline",
						effectiveCommand: "cline",
					})}
					currentProjectId="workspace-1"
					onSnapshot={(snapshot) => {
						latestSnapshot = snapshot;
					}}
				/>,
			);
			await createFlushPromises();
		});

		const snapshot = requireSnapshot(latestSnapshot);
		expect(snapshot.panelMode).toBe("chat");
		expect(snapshot.taskId).toMatch(/^__home_agent__:workspace-1:cline$/);
		expect(startTaskSessionMutateMock).not.toHaveBeenCalled();
	});

	it("reuses the same home chat session id after remounting the app", async () => {
		let latestSnapshot: HookSnapshot | null = null;

		await act(async () => {
			root.render(
				<HookHarness
					config={createRuntimeConfig({
						selectedAgentId: "cline",
						effectiveCommand: "cline",
					})}
					currentProjectId="workspace-1"
					onSnapshot={(snapshot) => {
						latestSnapshot = snapshot;
					}}
				/>,
			);
			await createFlushPromises();
		});

		const firstTaskId = requireTaskId(requireSnapshot(latestSnapshot).taskId);

		await act(async () => {
			root.unmount();
		});
		root = createRoot(container);
		latestSnapshot = null;

		await act(async () => {
			root.render(
				<HookHarness
					config={createRuntimeConfig({
						selectedAgentId: "cline",
						effectiveCommand: "cline",
					})}
					currentProjectId="workspace-1"
					onSnapshot={(snapshot) => {
						latestSnapshot = snapshot;
					}}
				/>,
			);
			await createFlushPromises();
		});

		const secondTaskId = requireTaskId(requireSnapshot(latestSnapshot).taskId);
		expect(secondTaskId).toMatch(/^__home_agent__:workspace-1:cline$/);
		expect(secondTaskId).toBe(firstTaskId);
		expect(stopTaskSessionMutateMock).not.toHaveBeenCalled();
	});

	it("stops stale terminal starts when the selected agent changes mid-launch", async () => {
		let latestSnapshot: HookSnapshot | null = null;
		const firstStart = createDeferred<{
			ok: boolean;
			summary: RuntimeTaskSessionSummary;
		}>();
		const secondStart = createDeferred<{
			ok: boolean;
			summary: RuntimeTaskSessionSummary;
		}>();

		startTaskSessionMutateMock.mockReset();
		startTaskSessionMutateMock
			.mockImplementationOnce(async () => await firstStart.promise)
			.mockImplementationOnce(async () => await secondStart.promise);

		await act(async () => {
			root.render(
				<HookHarness
					config={createRuntimeConfig()}
					currentProjectId="workspace-1"
					onSnapshot={(snapshot) => {
						latestSnapshot = snapshot;
					}}
				/>,
			);
			await createFlushPromises();
		});

		const firstTaskId = requireTaskId(requireSnapshot(latestSnapshot).taskId);
		expect(firstTaskId).toMatch(/^__home_agent__:workspace-1:codex$/);

		await act(async () => {
			root.render(
				<HookHarness
					config={createRuntimeConfig({
						selectedAgentId: "claude",
						effectiveCommand: "claude --dangerously-skip-permissions",
					})}
					currentProjectId="workspace-1"
					onSnapshot={(snapshot) => {
						latestSnapshot = snapshot;
					}}
				/>,
			);
			await createFlushPromises();
		});

		const secondTaskId = requireTaskId(requireSnapshot(latestSnapshot).taskId);
		expect(secondTaskId).toMatch(/^__home_agent__:workspace-1:claude$/);
		expect(secondTaskId).not.toBe(firstTaskId);
		expect(stopTaskSessionMutateMock).toHaveBeenCalledWith({
			workspaceId: "workspace-1",
			taskId: firstTaskId,
		});

		await act(async () => {
			firstStart.resolve({
				ok: true,
				summary: createSummary(firstTaskId, "codex"),
			});
			await createFlushPromises();
			secondStart.resolve({
				ok: true,
				summary: createSummary(secondTaskId, "claude"),
			});
			await createFlushPromises();
		});

		expect(requireSnapshot(latestSnapshot).sessionKeys).toEqual([secondTaskId]);
		expect(stopTaskSessionMutateMock).toHaveBeenCalledWith(
			expect.objectContaining({
				workspaceId: "workspace-1",
				taskId: firstTaskId,
			}),
		);
		expect(startTaskSessionMutateMock).toHaveBeenCalledTimes(2);
	});

	it("keeps one home terminal session per project when switching workspaces", async () => {
		let latestSnapshot: HookSnapshot | null = null;

		await act(async () => {
			root.render(
				<HookHarness
					config={createRuntimeConfig()}
					currentProjectId="workspace-1"
					onSnapshot={(snapshot) => {
						latestSnapshot = snapshot;
					}}
				/>,
			);
			await createFlushPromises();
		});

		const firstTaskId = requireTaskId(requireSnapshot(latestSnapshot).taskId);
		expect(firstTaskId).toMatch(/^__home_agent__:workspace-1:codex$/);

		await act(async () => {
			root.render(
				<HookHarness
					config={createRuntimeConfig()}
					currentProjectId="workspace-2"
					onSnapshot={(snapshot) => {
						latestSnapshot = snapshot;
					}}
				/>,
			);
			await createFlushPromises();
		});

		const secondSnapshot = requireSnapshot(latestSnapshot);
		expect(secondSnapshot.taskId).toMatch(/^__home_agent__:workspace-2:codex$/);
		expect(secondSnapshot.taskId).not.toBe(firstTaskId);
		expect([...secondSnapshot.sessionKeys].sort()).toEqual([firstTaskId, secondSnapshot.taskId].sort());
		expect(startTaskSessionMutateMock).toHaveBeenLastCalledWith(
			expect.objectContaining({
				workspaceId: "workspace-2",
				taskId: secondSnapshot.taskId,
			}),
		);
		expect(stopTaskSessionMutateMock).not.toHaveBeenCalled();

		await act(async () => {
			root.render(
				<HookHarness
					config={createRuntimeConfig()}
					currentProjectId="workspace-1"
					onSnapshot={(snapshot) => {
						latestSnapshot = snapshot;
					}}
				/>,
			);
			await createFlushPromises();
		});

		const returnedSnapshot = requireSnapshot(latestSnapshot);
		expect(returnedSnapshot.taskId).toBe(firstTaskId);
		expect([...returnedSnapshot.sessionKeys].sort()).toEqual([firstTaskId, secondSnapshot.taskId].sort());
		expect(startTaskSessionMutateMock).toHaveBeenCalledTimes(2);
	});

	it("reuses an in-flight project terminal start when switching away and back", async () => {
		let latestSnapshot: HookSnapshot | null = null;
		const firstWorkspaceStart = createDeferred<{
			ok: boolean;
			summary: RuntimeTaskSessionSummary;
		}>();
		const secondWorkspaceStart = createDeferred<{
			ok: boolean;
			summary: RuntimeTaskSessionSummary;
		}>();

		startTaskSessionMutateMock.mockReset();
		startTaskSessionMutateMock
			.mockImplementationOnce(async () => await firstWorkspaceStart.promise)
			.mockImplementationOnce(async () => await secondWorkspaceStart.promise);

		await act(async () => {
			root.render(
				<HookHarness
					config={createRuntimeConfig()}
					currentProjectId="workspace-1"
					onSnapshot={(snapshot) => {
						latestSnapshot = snapshot;
					}}
				/>,
			);
			await createFlushPromises();
		});

		const workspaceOneTaskId = requireTaskId(requireSnapshot(latestSnapshot).taskId);

		await act(async () => {
			root.render(
				<HookHarness
					config={createRuntimeConfig()}
					currentProjectId="workspace-2"
					onSnapshot={(snapshot) => {
						latestSnapshot = snapshot;
					}}
				/>,
			);
			await createFlushPromises();
		});

		const workspaceTwoTaskId = requireTaskId(requireSnapshot(latestSnapshot).taskId);

		await act(async () => {
			root.render(
				<HookHarness
					config={createRuntimeConfig()}
					currentProjectId="workspace-1"
					onSnapshot={(snapshot) => {
						latestSnapshot = snapshot;
					}}
				/>,
			);
			await createFlushPromises();
		});

		expect(requireTaskId(requireSnapshot(latestSnapshot).taskId)).toBe(workspaceOneTaskId);
		expect(startTaskSessionMutateMock).toHaveBeenCalledTimes(2);

		await act(async () => {
			root.render(
				<HookHarness
					config={null}
					currentProjectId="workspace-2"
					onSnapshot={(snapshot) => {
						latestSnapshot = snapshot;
					}}
				/>,
			);
			await createFlushPromises();
		});

		await act(async () => {
			firstWorkspaceStart.resolve({
				ok: true,
				summary: createSummary(workspaceOneTaskId, "codex"),
			});
			await createFlushPromises();
			secondWorkspaceStart.resolve({
				ok: true,
				summary: createSummary(workspaceTwoTaskId, "codex"),
			});
			await createFlushPromises();
		});

		await act(async () => {
			root.render(
				<HookHarness
					config={createRuntimeConfig()}
					currentProjectId="workspace-2"
					onSnapshot={(snapshot) => {
						latestSnapshot = snapshot;
					}}
				/>,
			);
			await createFlushPromises();
		});

		expect(requireTaskId(requireSnapshot(latestSnapshot).taskId)).toBe(workspaceTwoTaskId);
		expect([...requireSnapshot(latestSnapshot).sessionKeys].sort()).toEqual(
			[workspaceOneTaskId, workspaceTwoTaskId].sort(),
		);
		expect(startTaskSessionMutateMock).toHaveBeenCalledTimes(2);
		expect(stopTaskSessionMutateMock).not.toHaveBeenCalled();
	});

	it("clears the home chat conversation when a new session is requested", async () => {
		let latestSnapshot: HookSnapshot | null = null;

		await act(async () => {
			root.render(
				<HookHarness
					config={createClineRuntimeConfig()}
					currentProjectId="workspace-1"
					seedSessionSummary
					onSnapshot={(snapshot) => {
						latestSnapshot = snapshot;
					}}
				/>,
			);
			await createFlushPromises();
		});

		const snapshot = requireSnapshot(latestSnapshot);
		const homeTaskId = requireTaskId(snapshot.taskId);
		expect(snapshot.panelMode).toBe("chat");
		expect(snapshot.sessionKeys).toEqual([homeTaskId]);

		await act(async () => {
			await snapshot.resetSession();
			await createFlushPromises();
		});

		expect(clearTaskChatSessionMutateMock).toHaveBeenCalledWith({
			workspaceId: "workspace-1",
			taskId: homeTaskId,
		});
		// The next message starts the session, so a cleared chat needs no launch of
		// its own, and the Cline clear already aborts any live turn.
		expect(startTaskSessionMutateMock).not.toHaveBeenCalled();
		expect(stopTaskSessionMutateMock).not.toHaveBeenCalled();
		expect(requireSnapshot(latestSnapshot).isResetting).toBe(false);
		expect(notifyErrorMock).not.toHaveBeenCalled();
	});

	it("drops the local home session record when the runtime had nothing to clear", async () => {
		clearTaskChatSessionMutateMock.mockResolvedValue({ ok: true, summary: null });
		let latestSnapshot: HookSnapshot | null = null;

		await act(async () => {
			root.render(
				<HookHarness
					config={createClineRuntimeConfig()}
					currentProjectId="workspace-1"
					seedSessionSummary
					onSnapshot={(snapshot) => {
						latestSnapshot = snapshot;
					}}
				/>,
			);
			await createFlushPromises();
		});

		const homeTaskId = requireTaskId(requireSnapshot(latestSnapshot).taskId);
		expect(requireSnapshot(latestSnapshot).sessionKeys).toEqual([homeTaskId]);

		await act(async () => {
			await requireSnapshot(latestSnapshot).resetSession();
			await createFlushPromises();
		});

		// With no record left, the panel falls back to an idle session instead of
		// keeping a summary for a conversation that no longer exists.
		expect(requireSnapshot(latestSnapshot).sessionKeys).toEqual([]);
	});

	it("reports a new-session request the runtime refused", async () => {
		clearTaskChatSessionMutateMock.mockRejectedValueOnce(new Error("Could not clear the home agent session."));
		let latestSnapshot: HookSnapshot | null = null;

		await act(async () => {
			root.render(
				<HookHarness
					config={createClineRuntimeConfig()}
					currentProjectId="workspace-1"
					seedSessionSummary
					onSnapshot={(snapshot) => {
						latestSnapshot = snapshot;
					}}
				/>,
			);
			await createFlushPromises();
		});

		await act(async () => {
			await requireSnapshot(latestSnapshot).resetSession();
			await createFlushPromises();
		});

		expect(notifyErrorMock).toHaveBeenCalledWith("Could not clear the home agent session.");
		expect(requireSnapshot(latestSnapshot).isResetting).toBe(false);
	});

	it("ignores a second new-session request while one is in flight", async () => {
		const pendingClear = createDeferred<{ ok: boolean; summary: RuntimeTaskSessionSummary | null }>();
		clearTaskChatSessionMutateMock.mockReturnValueOnce(pendingClear.promise);
		let latestSnapshot: HookSnapshot | null = null;

		await act(async () => {
			root.render(
				<HookHarness
					config={createClineRuntimeConfig()}
					currentProjectId="workspace-1"
					onSnapshot={(snapshot) => {
						latestSnapshot = snapshot;
					}}
				/>,
			);
			await createFlushPromises();
		});

		const snapshot = requireSnapshot(latestSnapshot);
		await act(async () => {
			void snapshot.resetSession();
			void snapshot.resetSession();
			await createFlushPromises();
		});

		expect(clearTaskChatSessionMutateMock).toHaveBeenCalledTimes(1);

		await act(async () => {
			pendingClear.resolve({ ok: true, summary: null });
			await createFlushPromises();
		});
	});

	it("waits for the stopped terminal process to exit before relaunching the same home session", async () => {
		let latestSnapshot: HookSnapshot | null = null;

		await act(async () => {
			root.render(
				<HookHarness
					config={createRuntimeConfig()}
					currentProjectId="workspace-1"
					onSnapshot={(snapshot) => {
						latestSnapshot = snapshot;
					}}
				/>,
			);
			await createFlushPromises();
		});

		const snapshot = requireSnapshot(latestSnapshot);
		const homeTaskId = requireTaskId(snapshot.taskId);
		expect(snapshot.panelMode).toBe("terminal");
		expect(startTaskSessionMutateMock).toHaveBeenCalledTimes(1);

		await act(async () => {
			await snapshot.resetSession();
			await createFlushPromises();
		});

		expect(stopTaskSessionMutateMock).toHaveBeenCalledWith({
			workspaceId: "workspace-1",
			taskId: homeTaskId,
		});
		expect(clearTaskChatSessionMutateMock).not.toHaveBeenCalled();
		// `stopTaskSession` only signals the process, so the recorded state is still
		// live and the runtime would answer a start with the old summary instead of
		// spawning. Relaunching now would leave the panel dead until a reload.
		expect(startTaskSessionMutateMock).toHaveBeenCalledTimes(1);
		expect(requireSnapshot(latestSnapshot).isResetting).toBe(false);

		// The PTY exit summary releases the armed relaunch, on the same task id.
		await act(async () => {
			requireSnapshot(latestSnapshot).upsertSummary(
				createSummary(homeTaskId, "codex", { state: "idle", pid: null }),
			);
			await createFlushPromises();
			await createFlushPromises();
		});

		expect(startTaskSessionMutateMock).toHaveBeenCalledTimes(2);
		expect(startTaskSessionMutateMock).toHaveBeenLastCalledWith(
			expect.objectContaining({
				taskId: homeTaskId,
				prompt: "",
				baseRef: "main",
			}),
		);
		const restartedSnapshot = requireSnapshot(latestSnapshot);
		expect(restartedSnapshot.taskId).toBe(homeTaskId);
	});

	it("relaunches a terminal home session at once when the runtime stopped no process", async () => {
		stopTaskSessionMutateMock.mockResolvedValue({ ok: true, summary: null });
		let latestSnapshot: HookSnapshot | null = null;

		await act(async () => {
			root.render(
				<HookHarness
					config={createRuntimeConfig()}
					currentProjectId="workspace-1"
					onSnapshot={(snapshot) => {
						latestSnapshot = snapshot;
					}}
				/>,
			);
			await createFlushPromises();
		});

		const homeTaskId = requireTaskId(requireSnapshot(latestSnapshot).taskId);

		await act(async () => {
			await requireSnapshot(latestSnapshot).resetSession();
			await createFlushPromises();
			await createFlushPromises();
		});

		// Nothing was live (a hydrated record or an already-exited CLI has no process
		// to wait for), so the reset must not stall waiting for an exit summary.
		expect(stopTaskSessionMutateMock).toHaveBeenCalledWith({
			workspaceId: "workspace-1",
			taskId: homeTaskId,
		});
		expect(startTaskSessionMutateMock).toHaveBeenCalledTimes(2);
	});

	it("reports a terminal reset the runtime refused to stop", async () => {
		stopTaskSessionMutateMock.mockResolvedValue({ ok: false, summary: null, error: "Could not stop the session." });
		let latestSnapshot: HookSnapshot | null = null;

		await act(async () => {
			root.render(
				<HookHarness
					config={createRuntimeConfig()}
					currentProjectId="workspace-1"
					onSnapshot={(snapshot) => {
						latestSnapshot = snapshot;
					}}
				/>,
			);
			await createFlushPromises();
		});

		await act(async () => {
			await requireSnapshot(latestSnapshot).resetSession();
			await createFlushPromises();
		});

		// A process the runtime could not stop is still live, so relaunching would be
		// refused. Say so instead of leaving the panel silently unchanged.
		expect(notifyErrorMock).toHaveBeenCalledWith("Could not stop the session.");
		expect(startTaskSessionMutateMock).toHaveBeenCalledTimes(1);
		expect(requireSnapshot(latestSnapshot).isResetting).toBe(false);
	});

	it("waits for an in-flight terminal launch before replacing it", async () => {
		const firstLaunch = createDeferred<{ ok: boolean; summary: RuntimeTaskSessionSummary }>();
		// Nothing is live to wait out here; this test is about the launch on the wire.
		stopTaskSessionMutateMock.mockResolvedValue({ ok: true, summary: null });
		let launchCount = 0;
		startTaskSessionMutateMock.mockImplementation(
			async ({ taskId }: { taskId: string }): Promise<{ ok: boolean; summary: RuntimeTaskSessionSummary }> => {
				launchCount += 1;
				if (launchCount === 1) {
					return await firstLaunch.promise;
				}
				return { ok: true, summary: createSummary(taskId, "codex") };
			},
		);
		let latestSnapshot: HookSnapshot | null = null;

		await act(async () => {
			root.render(
				<HookHarness
					config={createRuntimeConfig()}
					currentProjectId="workspace-1"
					onSnapshot={(snapshot) => {
						latestSnapshot = snapshot;
					}}
				/>,
			);
			await createFlushPromises();
		});

		const homeTaskId = requireTaskId(requireSnapshot(latestSnapshot).taskId);
		const reset = requireSnapshot(latestSnapshot).resetSession;

		await act(async () => {
			void reset();
			await createFlushPromises();
		});

		// Stopping first would let the launch still on the wire resurrect the
		// session the user just discarded.
		expect(stopTaskSessionMutateMock).not.toHaveBeenCalled();

		await act(async () => {
			firstLaunch.resolve({ ok: true, summary: createSummary(homeTaskId, "codex") });
			await createFlushPromises();
		});

		expect(stopTaskSessionMutateMock).toHaveBeenCalledWith({
			workspaceId: "workspace-1",
			taskId: homeTaskId,
		});
		expect(startTaskSessionMutateMock).toHaveBeenCalledTimes(2);
	});
});
