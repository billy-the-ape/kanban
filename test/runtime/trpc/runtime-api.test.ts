import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { RuntimeConfigState } from "../../../src/config/runtime-config";
import type {
	RuntimeBoardData,
	RuntimeTaskDiagnosticsResponse,
	RuntimeTaskPreservationInfoResponse,
	RuntimeTaskPrTrackingStateResponse,
	RuntimeTaskSessionSummary,
	RuntimeWorkspaceStateResponse,
} from "../../../src/core/api-contract";

const agentRegistryMocks = vi.hoisted(() => ({
	resolveAgentCommand: vi.fn(),
	buildRuntimeConfigResponse: vi.fn(),
	// The real helper only formats a message; the suite controls it explicitly so
	// a machine with (or without) a given CLI on PATH cannot change assertions.
	describeUnrunnableAgent: vi.fn((): string | null => null),
}));

const taskWorktreeMocks = vi.hoisted(() => ({
	prepareInitialTaskWorktree: vi.fn(),
	resolveTaskCwd: vi.fn(),
	taskWorktreeExists: vi.fn(async () => false),
	getTaskPreservationInfo: vi.fn(
		async (): Promise<RuntimeTaskPreservationInfoResponse> => ({
			ok: true,
			worktreeExists: false,
			worktreePath: "/tmp/worktree",
			headCommit: null,
			dirty: false,
			changedFiles: [],
			commitsAheadOfBase: 0,
			preservation: null,
		}),
	),
}));

const turnCheckpointMocks = vi.hoisted(() => ({
	captureTaskTurnCheckpoint: vi.fn(),
}));

const initialStartMocks = vi.hoisted(() => ({
	readTaskInitialStartRecord: vi.fn(),
}));

const oauthMocks = vi.hoisted(() => ({
	addLocalProvider: vi.fn(),
	ensureCustomProvidersLoaded: vi.fn(),
	getValidClineCredentials: vi.fn(),
	getValidOcaCredentials: vi.fn(),
	getValidOpenAICodexCredentials: vi.fn(),
	loginClineOAuth: vi.fn(),
	loginOcaOAuth: vi.fn(),
	loginOpenAICodex: vi.fn(),
	resolveDefaultMcpSettingsPath: vi.fn(),
	resolveClineDataDir: vi.fn(() => "/tmp/cline"),
	loadMcpSettingsFile: vi.fn(),
	saveProviderSettings: vi.fn(),
	getProviderSettings: vi.fn(),
	getLastUsedProviderSettings: vi.fn(),
}));

const llmsModelMocks = vi.hoisted(() => ({
	getAllProviders: vi.fn(),
	getModelsForProvider: vi.fn(),
	resolveProviderConfig: vi.fn(),
	resolveProviderModelCatalogKeys: vi.fn(),
}));

const localProviderMocks = vi.hoisted(() => ({
	getLocalProviderModels: vi.fn(),
}));

const clineAccountMocks = vi.hoisted(() => ({
	fetchMe: vi.fn(),
	fetchRemoteConfig: vi.fn(),
	fetchOrganization: vi.fn(),
	fetchFeaturebaseToken: vi.fn(),
	constructedOptions: [] as Array<{ apiBaseUrl: string; getAuthToken: () => Promise<string | undefined | null> }>,
}));

const browserMocks = vi.hoisted(() => ({
	openInBrowser: vi.fn(),
}));

const taskChatPrLinkingMocks = vi.hoisted(() => ({
	resolveTaskChatPrLinking: vi.fn(async (_input: unknown): Promise<unknown> => undefined),
}));

const taskLastPromptMocks = vi.hoisted(() => ({
	recordTaskLastPrompt: vi.fn(async (_input: unknown): Promise<unknown> => "skipped"),
}));

vi.mock("../../../src/terminal/agent-registry.js", () => ({
	resolveAgentCommand: agentRegistryMocks.resolveAgentCommand,
	buildRuntimeConfigResponse: agentRegistryMocks.buildRuntimeConfigResponse,
	describeUnrunnableAgent: agentRegistryMocks.describeUnrunnableAgent,
}));

vi.mock("../../../src/workspace/task-worktree.js", () => ({
	prepareInitialTaskWorktree: taskWorktreeMocks.prepareInitialTaskWorktree,
	resolveTaskCwd: taskWorktreeMocks.resolveTaskCwd,
	taskWorktreeExists: taskWorktreeMocks.taskWorktreeExists,
	getTaskPreservationInfo: taskWorktreeMocks.getTaskPreservationInfo,
}));

vi.mock("../../../src/workspace/turn-checkpoints.js", () => ({
	captureTaskTurnCheckpoint: turnCheckpointMocks.captureTaskTurnCheckpoint,
}));

vi.mock("../../../src/workspace/task-initial-start.js", async (importOriginal) => ({
	...(await importOriginal<typeof TaskInitialStart>()),
	readTaskInitialStartRecord: initialStartMocks.readTaskInitialStartRecord,
}));

vi.mock("@clinebot/core", () => ({
	addLocalProvider: oauthMocks.addLocalProvider,
	ensureCustomProvidersLoaded: oauthMocks.ensureCustomProvidersLoaded,
	getLocalProviderModels: localProviderMocks.getLocalProviderModels,
	getValidClineCredentials: oauthMocks.getValidClineCredentials,
	getValidOcaCredentials: oauthMocks.getValidOcaCredentials,
	getValidOpenAICodexCredentials: oauthMocks.getValidOpenAICodexCredentials,
	loginClineOAuth: oauthMocks.loginClineOAuth,
	loginOcaOAuth: oauthMocks.loginOcaOAuth,
	loginOpenAICodex: oauthMocks.loginOpenAICodex,
	resolveDefaultMcpSettingsPath: oauthMocks.resolveDefaultMcpSettingsPath,
	resolveClineDataDir: oauthMocks.resolveClineDataDir,
	loadMcpSettingsFile: oauthMocks.loadMcpSettingsFile,
	resolveProviderConfig: llmsModelMocks.resolveProviderConfig,
	ClineAccountService: class {
		constructor(options: { apiBaseUrl: string; getAuthToken: () => Promise<string | undefined | null> }) {
			clineAccountMocks.constructedOptions.push(options);
		}
		fetchMe = clineAccountMocks.fetchMe;
		fetchRemoteConfig = clineAccountMocks.fetchRemoteConfig;
		fetchOrganization = clineAccountMocks.fetchOrganization;
		fetchFeaturebaseToken = clineAccountMocks.fetchFeaturebaseToken;
	},
	ProviderSettingsManager: class {
		saveProviderSettings = oauthMocks.saveProviderSettings;
		getProviderSettings = oauthMocks.getProviderSettings;
		getLastUsedProviderSettings = oauthMocks.getLastUsedProviderSettings;
		getProviderConfig = vi.fn((providerId: string) => {
			const settings = oauthMocks.getProviderSettings(providerId);
			if (!settings) {
				return undefined;
			}
			return {
				providerId: settings.provider,
				apiKey: settings.apiKey,
				modelId: settings.model,
				baseUrl: settings.baseUrl,
			};
		});
	},
	Llms: {
		getAllProviders: llmsModelMocks.getAllProviders,
		getModelsForProvider: llmsModelMocks.getModelsForProvider,
		resolveProviderModelCatalogKeys: llmsModelMocks.resolveProviderModelCatalogKeys,
	},
	LlmsModels: {
		CLINE_DEFAULT_MODEL: "anthropic/claude-sonnet-4.6",
		getAllProviders: llmsModelMocks.getAllProviders,
		getModelsForProvider: llmsModelMocks.getModelsForProvider,
	},
}));

vi.mock("../../../src/server/browser.js", () => ({
	openInBrowser: browserMocks.openInBrowser,
}));

vi.mock("../../../src/workspace/task-chat-pr-linking.js", () => ({
	resolveTaskChatPrLinking: taskChatPrLinkingMocks.resolveTaskChatPrLinking,
}));

vi.mock("../../../src/workspace/task-last-prompt.js", async () => {
	const actual = await vi.importActual<typeof TaskLastPromptModule>("../../../src/workspace/task-last-prompt.js");
	return {
		...actual,
		recordTaskLastPrompt: taskLastPromptMocks.recordTaskLastPrompt,
	};
});

import { buildClineCompactionConfig } from "../../../src/cline-sdk/cline-compaction-config";
import { emptyTaskEditorCallEvidence } from "../../../src/cline-sdk/cline-editor-call-evidence";
import { ClineTurnScheduler } from "../../../src/cline-sdk/cline-turn-scheduler";
import * as workspaceState from "../../../src/state/workspace-state";
import * as dispatchRecords from "../../../src/task-dispatch/dispatch-records";
import { PiModelCapacityGate } from "../../../src/terminal/pi-model-capacity";
import * as piSessionOptions from "../../../src/terminal/pi-session-options";
import { resolvePiTurnTarget } from "../../../src/terminal/pi-turn-target";
import type { TerminalSessionManager } from "../../../src/terminal/session-manager";
import type { RuntimeTrpcContext } from "../../../src/trpc/app-router";
import { type CreateRuntimeApiDependencies, createRuntimeApi } from "../../../src/trpc/runtime-api";
import type * as TaskInitialStart from "../../../src/workspace/task-initial-start";
import type * as TaskLastPromptModule from "../../../src/workspace/task-last-prompt";
import * as queuedReset from "../../../src/workspace/task-queued-reset";
import { createGitTestEnv } from "../../utilities/git-env";

function createTestRuntimeApi(
	deps: Omit<CreateRuntimeApiDependencies, "getUpdateStatus" | "runUpdateNow" | "getTaskExportSnapshot"> &
		Partial<Pick<CreateRuntimeApiDependencies, "getUpdateStatus" | "runUpdateNow" | "getTaskExportSnapshot">>,
): RuntimeTrpcContext["runtimeApi"] {
	return createRuntimeApi({
		...deps,
		// DIAG-2: default read-only snapshot source; export-specific tests
		// override it with a scripted fake.
		getTaskExportSnapshot:
			deps.getTaskExportSnapshot ??
			vi.fn(async () => ({
				taskSnapshot: null,
				taskSnapshotError: null,
				reviewSnapshot: null,
				reviewSnapshotError: null,
			})),
		getUpdateStatus:
			deps.getUpdateStatus ??
			vi.fn(() => ({
				currentVersion: "0.1.0",
				latestVersion: null,
				updateAvailable: false,
				updateTiming: null,
				installCommand: null,
			})),
		runUpdateNow:
			deps.runUpdateNow ??
			vi.fn(async () => ({
				status: "unsupported_installation" as const,
				currentVersion: "0.1.0",
				latestVersion: null,
				message: "On-demand updates are not available in this test runtime.",
			})),
	});
}

function createSummary(overrides: Partial<RuntimeTaskSessionSummary> = {}): RuntimeTaskSessionSummary {
	return {
		taskId: "task-1",
		state: "running",
		agentId: "claude",
		workspacePath: "/tmp/worktree",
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

function createRuntimeConfigState(): RuntimeConfigState {
	return {
		selectedAgentId: "claude",
		selectedShortcutLabel: null,
		agentAutonomousModeEnabled: true,
		readyForReviewNotificationsEnabled: true,
		shortcuts: [],
		commitPromptTemplate: "commit",
		openPrPromptTemplate: "pr",
		commitPromptTemplateDefault: "commit",
		openPrPromptTemplateDefault: "pr",
		conflictPromptTemplate: "conflict",
		conflictPromptTemplateDefault: "conflict",
		taskAgentSystemPrompt: "",
		globalConfigPath: "/tmp/global-config.json",
		projectConfigPath: "/tmp/project-config.json",
		autoReviewHarnessId: null,
		autoReviewMaxIterations: 8,
		autoReviewCanApprove: false,
		autoReviewPromptTemplate: "review",
		autoReviewPromptTemplateDefault: "review",
		autoReviewRolloutMode: "off",
	};
}

function setSelectedProviderSettings(
	settings: {
		provider: string;
		model?: string;
		baseUrl?: string;
		apiKey?: string;
		reasoning?: {
			effort?: "low" | "medium" | "high" | "xhigh";
		};
		auth?: {
			accessToken?: string;
			refreshToken?: string;
			accountId?: string;
			expiresAt?: number;
		};
	} | null,
): void {
	oauthMocks.getLastUsedProviderSettings.mockReturnValue(settings ?? undefined);
	oauthMocks.getProviderSettings.mockImplementation((providerId: string) =>
		settings && settings.provider === providerId ? settings : undefined,
	);
}

function restoreEnvVar(name: "CLINE_API_KEY" | "OCA_API_KEY", value: string | undefined): void {
	if (value === undefined) {
		delete process.env[name];
		return;
	}
	process.env[name] = value;
}

function createClineTaskSessionServiceMock() {
	return {
		startTaskSession: vi.fn<(...args: unknown[]) => Promise<RuntimeTaskSessionSummary>>(async () =>
			createSummary({ agentId: "cline", pid: null }),
		),
		hasRecoverableTaskSession: vi.fn(async (_taskId: string) => true),
		onMessage: vi.fn<(...args: unknown[]) => () => void>(() => () => {}),
		stopTaskSession: vi.fn<(...args: unknown[]) => Promise<RuntimeTaskSessionSummary | null>>(async () => null),
		abortTaskSession: vi.fn<(...args: unknown[]) => Promise<RuntimeTaskSessionSummary | null>>(async () => null),
		cancelTaskTurn: vi.fn<(...args: unknown[]) => Promise<RuntimeTaskSessionSummary | null>>(async () => null),
		sendTaskSessionInput: vi.fn<(...args: unknown[]) => Promise<RuntimeTaskSessionSummary | null>>(async () => null),
		clearTaskSession: vi.fn<(...args: unknown[]) => Promise<RuntimeTaskSessionSummary | null>>(async () => null),
		reloadTaskSession: vi.fn<(...args: unknown[]) => Promise<RuntimeTaskSessionSummary | null>>(async () => null),
		rebindPersistedTaskSession: vi.fn<(...args: unknown[]) => Promise<RuntimeTaskSessionSummary | null>>(
			async () => null,
		),
		getSummary: vi.fn<(...args: unknown[]) => RuntimeTaskSessionSummary | null>(() => null),
		listSummaries: vi.fn<(...args: unknown[]) => RuntimeTaskSessionSummary[]>(() => []),
		listMessages: vi.fn<(...args: unknown[]) => unknown[]>(() => []),
		loadTaskSessionMessages: vi.fn<(...args: unknown[]) => Promise<unknown[]>>(async () => []),
		applyTurnCheckpoint: vi.fn<(...args: unknown[]) => RuntimeTaskSessionSummary | null>(() => null),
		dispose: vi.fn<(...args: unknown[]) => Promise<void>>(async () => {}),
	};
}
// The durable evidence that lets a never-started queued task be recovered from
// its saved card: a prepared baseline and an untouched worktree on it.
function createInitialStartRecord(taskId: string, baselineSha: string) {
	return {
		taskId,
		baseRef: "main",
		updateBaseRefBeforeStart: true,
		state: "prepared" as const,
		baselineSha,
		failure: null,
		updatedAt: Date.now(),
	};
}

function createCleanTaskWorktreeInfo(baselineSha: string): RuntimeTaskPreservationInfoResponse {
	return {
		ok: true,
		worktreeExists: true,
		worktreePath: "/tmp/existing-worktree",
		headCommit: baselineSha,
		dirty: false,
		commitsAheadOfBase: 0,
		changedFiles: [],
		preservation: null,
	};
}

function createUnstartedRecoveryBoard(taskId: string, cardOverrides: Record<string, unknown> = {}): RuntimeBoardData {
	return {
		columns: [
			{
				id: "in_progress",
				title: "In Progress",
				cards: [
					{
						id: taskId,
						title: "Original task",
						prompt: "Implement the feature",
						baseRef: "main",
						updateBaseRefBeforeStart: true,
						agentId: "cline",
						...cardOverrides,
					},
				],
			},
		],
	} as RuntimeBoardData;
}

// An errored, never-started Cline task: no live session, no restartable
// session, and no durable SDK record.
function createUnstartedClineServiceMock() {
	const cline = createClineTaskSessionServiceMock();
	cline.hasRecoverableTaskSession.mockResolvedValue(false);
	cline.getSummary.mockReturnValue(createSummary({ state: "awaiting_review", reviewReason: "error" }));
	cline.listMessages.mockReturnValue([{ role: "system", content: "No previous Cline session config" }]);
	return cline;
}

function createClineRecoveryRuntimeApi(cline: ReturnType<typeof createClineTaskSessionServiceMock>) {
	return createTestRuntimeApi({
		getActiveWorkspaceId: vi.fn(() => "workspace-1"),
		loadScopedRuntimeConfig: vi.fn(async () => ({
			...createRuntimeConfigState(),
			selectedAgentId: "cline" as const,
		})),
		setActiveRuntimeConfig: vi.fn(),
		// The recovery assessment asks the terminal manager whether a process is live,
		// so the harness has to answer that too; a partial mock makes the pre-check
		// throw and the recovery silently fall through to the ordinary send path.
		getScopedTerminalManager: vi.fn(
			async () =>
				({
					getSummary: vi.fn(() => null),
					hasActiveProcess: vi.fn(() => false),
				}) as never,
		),
		getScopedClineTaskSessionService: vi.fn(async () => cline as never),
		resolveInteractiveShellCommand: vi.fn(),
		runCommand: vi.fn(),
	});
}

describe("createRuntimeApi startTaskSession", () => {
	const originalClineApiKey = process.env.CLINE_API_KEY;
	const originalOcaApiKey = process.env.OCA_API_KEY;
	const originalClineMcpSettingsPath = process.env.CLINE_MCP_SETTINGS_PATH;
	const originalClineMcpOauthSettingsPath = process.env.CLINE_MCP_OAUTH_SETTINGS_PATH;
	let mcpSettingsPath = "";
	let mcpOauthSettingsPath = "";

	beforeEach(() => {
		mcpSettingsPath = `/tmp/kanban-mcp-settings-${Date.now()}-${Math.random().toString(16).slice(2)}.json`;
		mcpOauthSettingsPath = `/tmp/kanban-mcp-oauth-settings-${Date.now()}-${Math.random().toString(16).slice(2)}.json`;
		process.env.CLINE_MCP_SETTINGS_PATH = mcpSettingsPath;
		process.env.CLINE_MCP_OAUTH_SETTINGS_PATH = mcpOauthSettingsPath;
		agentRegistryMocks.resolveAgentCommand.mockReset();
		agentRegistryMocks.buildRuntimeConfigResponse.mockReset();
		agentRegistryMocks.describeUnrunnableAgent.mockReset();
		agentRegistryMocks.describeUnrunnableAgent.mockReturnValue(null);
		taskWorktreeMocks.resolveTaskCwd.mockReset();
		// UPD-0: the start path checks worktree existence first; existing-worktree
		// is the common unit-test setup so legacy cwd-resolution assertions hold.
		taskWorktreeMocks.taskWorktreeExists.mockReset();
		taskWorktreeMocks.taskWorktreeExists.mockResolvedValue(true);
		taskWorktreeMocks.prepareInitialTaskWorktree.mockReset();
		taskWorktreeMocks.prepareInitialTaskWorktree.mockResolvedValue({
			ok: true,
			path: "/tmp/prepared-worktree",
			initialStart: null,
		});
		turnCheckpointMocks.captureTaskTurnCheckpoint.mockReset();
		initialStartMocks.readTaskInitialStartRecord.mockReset();
		initialStartMocks.readTaskInitialStartRecord.mockResolvedValue(null);
		oauthMocks.addLocalProvider.mockReset();
		oauthMocks.ensureCustomProvidersLoaded.mockReset();
		oauthMocks.loginClineOAuth.mockReset();
		oauthMocks.loginOcaOAuth.mockReset();
		oauthMocks.loginOpenAICodex.mockReset();
		oauthMocks.getValidClineCredentials.mockReset();
		oauthMocks.getValidOcaCredentials.mockReset();
		oauthMocks.getValidOpenAICodexCredentials.mockReset();
		oauthMocks.resolveDefaultMcpSettingsPath.mockReset();
		oauthMocks.loadMcpSettingsFile.mockReset();
		oauthMocks.saveProviderSettings.mockReset();
		oauthMocks.getProviderSettings.mockReset();
		oauthMocks.getLastUsedProviderSettings.mockReset();
		clineAccountMocks.fetchMe.mockReset();
		clineAccountMocks.fetchRemoteConfig.mockReset();
		clineAccountMocks.constructedOptions.length = 0;
		localProviderMocks.getLocalProviderModels.mockReset();
		llmsModelMocks.getAllProviders.mockReset();
		llmsModelMocks.getModelsForProvider.mockReset();
		llmsModelMocks.resolveProviderConfig.mockReset();
		llmsModelMocks.resolveProviderModelCatalogKeys.mockReset();
		browserMocks.openInBrowser.mockReset();

		agentRegistryMocks.resolveAgentCommand.mockReturnValue({
			agentId: "claude",
			label: "Claude Code",
			command: "claude",
			binary: "claude",
			args: [],
		});
		turnCheckpointMocks.captureTaskTurnCheckpoint.mockResolvedValue({
			turn: 1,
			ref: "refs/kanban/checkpoints/task-1/turn/1",
			commit: "1111111",
			createdAt: Date.now(),
		});
		oauthMocks.loginClineOAuth.mockResolvedValue({
			access: "oauth-access",
			refresh: "oauth-refresh",
			expires: 1_700_000_000_000,
			accountId: "acct-1",
		});
		oauthMocks.loginOcaOAuth.mockResolvedValue({
			access: "oca-access",
			refresh: "oca-refresh",
			expires: 1_700_000_000_000,
			accountId: "oca-acct",
		});
		oauthMocks.loginOpenAICodex.mockResolvedValue({
			access: "codex-access",
			refresh: "codex-refresh",
			expires: 1_700_000_000_000,
			accountId: "codex-acct",
		});
		oauthMocks.getValidClineCredentials.mockResolvedValue({
			access: "oauth-access",
			refresh: "oauth-refresh",
			expires: 1_700_000_000_000,
			accountId: "acct-1",
		});
		oauthMocks.getValidOcaCredentials.mockResolvedValue({
			access: "oca-access",
			refresh: "oca-refresh",
			expires: 1_700_000_000_000,
			accountId: "oca-acct",
		});
		oauthMocks.getValidOpenAICodexCredentials.mockResolvedValue({
			access: "codex-access",
			refresh: "codex-refresh",
			expires: 1_700_000_000_000,
			accountId: "codex-acct",
		});
		oauthMocks.addLocalProvider.mockResolvedValue({
			providerId: "custom-provider",
			settingsPath: "/tmp/providers.json",
			modelsPath: "/tmp/models.json",
			modelsCount: 1,
		});
		oauthMocks.ensureCustomProvidersLoaded.mockResolvedValue(undefined);
		llmsModelMocks.getAllProviders.mockResolvedValue([]);
		llmsModelMocks.getModelsForProvider.mockResolvedValue({});
		llmsModelMocks.resolveProviderConfig.mockResolvedValue(undefined);
		llmsModelMocks.resolveProviderModelCatalogKeys.mockImplementation((providerId: string) =>
			providerId === "cline" ? ["openrouter", "cline"] : [providerId],
		);
		oauthMocks.resolveDefaultMcpSettingsPath.mockReturnValue(mcpSettingsPath);
		oauthMocks.loadMcpSettingsFile.mockReturnValue({
			mcpServers: {},
		});
		clineAccountMocks.fetchMe.mockResolvedValue({
			id: "acct-1",
			email: "saoud@example.com",
			displayName: "Saoud",
		});
		clineAccountMocks.fetchRemoteConfig.mockResolvedValue({
			organizationId: "org-1",
			enabled: true,
			value: JSON.stringify({
				kanbanEnabled: true,
			}),
		});
		setSelectedProviderSettings(null);
		llmsModelMocks.getAllProviders.mockResolvedValue([
			{
				id: "cline",
				name: "Cline",
				defaultModelId: "claude-sonnet-4-6",
				capabilities: ["oauth"],
			},
			{
				id: "anthropic",
				name: "Anthropic",
				defaultModelId: "claude-sonnet-4-6",
				capabilities: ["tools"],
			},
		]);
		llmsModelMocks.getModelsForProvider.mockImplementation(async (providerId: string) => {
			if (providerId !== "cline") {
				return {};
			}
			return {
				"claude-sonnet-4-6": {
					id: "claude-sonnet-4-6",
					name: "Claude Sonnet 4.6",
					capabilities: ["images", "files"],
				},
			};
		});
	});

	afterEach(() => {
		restoreEnvVar("CLINE_API_KEY", originalClineApiKey);
		restoreEnvVar("OCA_API_KEY", originalOcaApiKey);
		if (originalClineMcpSettingsPath === undefined) {
			delete process.env.CLINE_MCP_SETTINGS_PATH;
		} else {
			process.env.CLINE_MCP_SETTINGS_PATH = originalClineMcpSettingsPath;
		}
		if (originalClineMcpOauthSettingsPath === undefined) {
			delete process.env.CLINE_MCP_OAUTH_SETTINGS_PATH;
		} else {
			process.env.CLINE_MCP_OAUTH_SETTINGS_PATH = originalClineMcpOauthSettingsPath;
		}
		rmSync(mcpSettingsPath, { force: true });
		rmSync(`${mcpSettingsPath}.lock`, { force: true });
		rmSync(mcpOauthSettingsPath, { force: true });
		rmSync(`${mcpOauthSettingsPath}.lock`, { force: true });
	});

	it("reuses an existing worktree path without initial-start preparation", async () => {
		taskWorktreeMocks.taskWorktreeExists.mockResolvedValueOnce(true);
		taskWorktreeMocks.resolveTaskCwd.mockResolvedValue("/tmp/existing-worktree");

		const terminalManager = {
			startTaskSession: vi.fn(async () => createSummary()),
			applyTurnCheckpoint: vi.fn(),
		};
		const clineTaskSessionService = createClineTaskSessionServiceMock();
		const api = createTestRuntimeApi({
			getActiveWorkspaceId: vi.fn(() => "workspace-1"),
			loadScopedRuntimeConfig: vi.fn(async () => createRuntimeConfigState()),
			setActiveRuntimeConfig: vi.fn(),
			getScopedTerminalManager: vi.fn(async () => terminalManager as never),
			getScopedClineTaskSessionService: vi.fn(async () => clineTaskSessionService as never),
			resolveInteractiveShellCommand: vi.fn(),
			runCommand: vi.fn(),
		});

		const response = await api.startTaskSession(
			{
				workspaceId: "workspace-1",
				workspacePath: "/tmp/repo",
			},
			{
				taskId: "task-1",
				baseRef: "main",
				prompt: "Investigate startup freeze",
			},
		);

		expect(response.ok).toBe(true);
		expect(taskWorktreeMocks.prepareInitialTaskWorktree).not.toHaveBeenCalled();
		expect(taskWorktreeMocks.resolveTaskCwd).toHaveBeenCalledTimes(1);
		expect(taskWorktreeMocks.resolveTaskCwd).toHaveBeenCalledWith({
			cwd: "/tmp/repo",
			taskId: "task-1",
			baseRef: "main",
			ensure: false,
		});
		expect(terminalManager.startTaskSession).toHaveBeenCalledWith(
			expect.objectContaining({
				cwd: "/tmp/existing-worktree",
			}),
		);
	});

	it("refuses to restore a Pi session that already ended", async () => {
		// Stop records the review reason it ended with and drops the pid, so nothing
		// was lost and reopening the task must not relaunch the agent. This is the
		// last line of defense: the terminal only asks for a restore in this shape if
		// the record still claims a process, and the shutdown coordinator now leaves
		// settled records alone instead of rewriting them to `interrupted`.
		const board = {
			columns: [{ id: "review", title: "Review", cards: [{ id: "task-1" }] }],
		} as unknown as RuntimeBoardData;
		const boardSpy = vi.spyOn(workspaceState, "loadWorkspaceBoardById").mockResolvedValue(board);
		const terminalManager = {
			getSummary: vi.fn(() =>
				createSummary({ agentId: "pi", state: "awaiting_review", reviewReason: "exit", pid: null }),
			),
			hasActiveProcess: vi.fn(() => false),
			startTaskSession: vi.fn(async () => createSummary({ agentId: "pi" })),
			applyTurnCheckpoint: vi.fn(),
		};
		const api = createTestRuntimeApi({
			getActiveWorkspaceId: vi.fn(() => "workspace-1"),
			loadScopedRuntimeConfig: vi.fn(async () => createRuntimeConfigState()),
			setActiveRuntimeConfig: vi.fn(),
			getScopedTerminalManager: vi.fn(async () => terminalManager as never),
			getScopedClineTaskSessionService: vi.fn(async () => createClineTaskSessionServiceMock() as never),
			resolveInteractiveShellCommand: vi.fn(),
			runCommand: vi.fn(),
		});

		const response = await api.startTaskSession(
			{ workspaceId: "workspace-1", workspacePath: "/tmp/repo" },
			{ taskId: "task-1", baseRef: "main", prompt: "", agentId: "pi", restoreDetachedSession: true },
		);

		expect(response.ok).toBe(false);
		expect(response.error).toContain("No interrupted Pi process exists");
		expect(terminalManager.startTaskSession).not.toHaveBeenCalled();
		boardSpy.mockRestore();
	});

	it("accepts the restore-pending Pi record stale recovery writes", async () => {
		// A restart leaves the record of a Pi process Kanban lost as `interrupted`
		// with no pid — the shape the terminal's stale recovery now normalizes to
		// instead of resetting the record to `idle`. The lifecycle check has to pass
		// for it, so the only reason left to refuse is the missing conversation.
		const board = {
			columns: [{ id: "review", title: "Review", cards: [{ id: "task-1" }] }],
		} as unknown as RuntimeBoardData;
		const boardSpy = vi.spyOn(workspaceState, "loadWorkspaceBoardById").mockResolvedValue(board);
		const readSpy = vi.spyOn(piSessionOptions, "readPiSessionRecord").mockResolvedValue({
			found: false,
			sessionFile: null,
			sessionCwd: null,
		});
		const terminalManager = {
			getSummary: vi.fn(() =>
				createSummary({ agentId: "pi", state: "interrupted", reviewReason: "interrupted", pid: null }),
			),
			hasActiveProcess: vi.fn(() => false),
			startTaskSession: vi.fn(async () => createSummary({ agentId: "pi" })),
			applyTurnCheckpoint: vi.fn(),
		};
		const api = createTestRuntimeApi({
			getActiveWorkspaceId: vi.fn(() => "workspace-1"),
			loadScopedRuntimeConfig: vi.fn(async () => createRuntimeConfigState()),
			setActiveRuntimeConfig: vi.fn(),
			getScopedTerminalManager: vi.fn(async () => terminalManager as never),
			getScopedClineTaskSessionService: vi.fn(async () => createClineTaskSessionServiceMock() as never),
			resolveInteractiveShellCommand: vi.fn(),
			runCommand: vi.fn(),
		});

		const response = await api.startTaskSession(
			{ workspaceId: "workspace-1", workspacePath: "/tmp/repo" },
			{ taskId: "task-1", baseRef: "main", prompt: "", agentId: "pi", restoreDetachedSession: true },
		);

		expect(response.ok).toBe(false);
		expect(response.error).toContain("The exact Pi conversation is unavailable.");
		expect(terminalManager.startTaskSession).not.toHaveBeenCalled();
		boardSpy.mockRestore();
		readSpy.mockRestore();
	});

	it("prepares the initial worktree through the start-owned path when none exists", async () => {
		// UPD-0: a missing worktree never goes through resolveTaskCwd ensure; the
		// start-owned preparation creates it and reports the baseline outcome.
		taskWorktreeMocks.taskWorktreeExists.mockResolvedValueOnce(false);
		taskWorktreeMocks.prepareInitialTaskWorktree.mockResolvedValueOnce({
			ok: true,
			path: "/tmp/new-worktree",
			initialStart: null,
		});

		const terminalManager = {
			startTaskSession: vi.fn(async () => createSummary()),
			applyTurnCheckpoint: vi.fn(),
			getSummary: vi.fn(() => null),
		};
		const clineTaskSessionService = createClineTaskSessionServiceMock();
		const api = createTestRuntimeApi({
			getActiveWorkspaceId: vi.fn(() => "workspace-1"),
			loadScopedRuntimeConfig: vi.fn(async () => createRuntimeConfigState()),
			setActiveRuntimeConfig: vi.fn(),
			getScopedTerminalManager: vi.fn(async () => terminalManager as never),
			getScopedClineTaskSessionService: vi.fn(async () => clineTaskSessionService as never),
			resolveInteractiveShellCommand: vi.fn(),
			runCommand: vi.fn(),
		});

		const response = await api.startTaskSession(
			{
				workspaceId: "workspace-1",
				workspacePath: "/tmp/repo",
			},
			{
				taskId: "task-1",
				baseRef: "main",
				prompt: "Investigate startup freeze",
			},
		);

		expect(response.ok).toBe(true);
		expect(taskWorktreeMocks.resolveTaskCwd).not.toHaveBeenCalled();
		expect(taskWorktreeMocks.prepareInitialTaskWorktree).toHaveBeenCalledTimes(1);
		expect(taskWorktreeMocks.prepareInitialTaskWorktree).toHaveBeenCalledWith({
			cwd: "/tmp/repo",
			taskId: "task-1",
			baseRef: "main",
			updateBaseRefBeforeStart: true,
			hasPriorSession: false,
		});
		expect(terminalManager.startTaskSession).toHaveBeenCalledWith(
			expect.objectContaining({
				cwd: "/tmp/new-worktree",
			}),
		);
	});

	it("treats trash resumes as prior sessions so the base is never refreshed (UPD-0)", async () => {
		// A resumeFromTrash start with no session summaries and no durable
		// evidence is still a resume: preparation must not refresh the base.
		taskWorktreeMocks.taskWorktreeExists.mockResolvedValueOnce(false);
		taskWorktreeMocks.prepareInitialTaskWorktree.mockResolvedValueOnce({
			ok: true,
			path: "/tmp/resumed-worktree",
			initialStart: null,
		});

		const terminalManager = {
			startTaskSession: vi.fn(async () => createSummary()),
			applyTurnCheckpoint: vi.fn(),
			getSummary: vi.fn(() => null),
		};
		const clineTaskSessionService = createClineTaskSessionServiceMock();
		const api = createTestRuntimeApi({
			getActiveWorkspaceId: vi.fn(() => "workspace-1"),
			loadScopedRuntimeConfig: vi.fn(async () => createRuntimeConfigState()),
			setActiveRuntimeConfig: vi.fn(),
			getScopedTerminalManager: vi.fn(async () => terminalManager as never),
			getScopedClineTaskSessionService: vi.fn(async () => clineTaskSessionService as never),
			resolveInteractiveShellCommand: vi.fn(),
			runCommand: vi.fn(),
		});

		const response = await api.startTaskSession(
			{
				workspaceId: "workspace-1",
				workspacePath: "/tmp/repo",
			},
			{
				taskId: "task-1",
				baseRef: "main",
				prompt: "Investigate startup freeze",
				resumeFromTrash: true,
			},
		);

		expect(response.ok).toBe(true);
		expect(taskWorktreeMocks.prepareInitialTaskWorktree).toHaveBeenCalledTimes(1);
		expect(taskWorktreeMocks.prepareInitialTaskWorktree).toHaveBeenCalledWith({
			cwd: "/tmp/repo",
			taskId: "task-1",
			baseRef: "main",
			updateBaseRefBeforeStart: true,
			hasPriorSession: true,
		});
		expect(terminalManager.startTaskSession).toHaveBeenCalledWith(
			expect.objectContaining({
				cwd: "/tmp/resumed-worktree",
			}),
		);
	});

	it("surfaces initial-start preparation failures on the start response", async () => {
		taskWorktreeMocks.taskWorktreeExists.mockResolvedValueOnce(false);
		taskWorktreeMocks.prepareInitialTaskWorktree.mockResolvedValueOnce({
			ok: false,
			path: null,
			initialStart: {
				stage: "blocked",
				baselineSha: null,
				refreshed: false,
				failure: {
					category: "auth_or_network_timeout",
					reason: "origin fetch failed",
					remedy: "Check network access and retry.",
					selectedRef: "main",
				},
			},
			error: "Base ref fetch failed: origin fetch failed",
		});

		const terminalManager = {
			startTaskSession: vi.fn(async () => createSummary()),
			applyTurnCheckpoint: vi.fn(),
			getSummary: vi.fn(() => null),
		};
		const clineTaskSessionService = createClineTaskSessionServiceMock();
		const api = createTestRuntimeApi({
			getActiveWorkspaceId: vi.fn(() => "workspace-1"),
			loadScopedRuntimeConfig: vi.fn(async () => createRuntimeConfigState()),
			setActiveRuntimeConfig: vi.fn(),
			getScopedTerminalManager: vi.fn(async () => terminalManager as never),
			getScopedClineTaskSessionService: vi.fn(async () => clineTaskSessionService as never),
			resolveInteractiveShellCommand: vi.fn(),
			runCommand: vi.fn(),
		});

		const response = await api.startTaskSession(
			{
				workspaceId: "workspace-1",
				workspacePath: "/tmp/repo",
			},
			{
				taskId: "task-1",
				baseRef: "main",
				prompt: "Investigate startup freeze",
			},
		);

		expect(response.ok).toBe(false);
		expect(response.initialStart?.stage).toBe("blocked");
		expect(terminalManager.startTaskSession).not.toHaveBeenCalled();
	});

	it("routes cline start sessions to cline task session service", async () => {
		taskWorktreeMocks.resolveTaskCwd.mockResolvedValue("/tmp/existing-worktree");
		agentRegistryMocks.resolveAgentCommand.mockReturnValue(null);
		setSelectedProviderSettings({
			provider: "anthropic",
			model: "claude-sonnet-4-6",
			apiKey: "anthropic-api-key",
		});

		const terminalManager = {
			startTaskSession: vi.fn(async () => createSummary()),
			applyTurnCheckpoint: vi.fn(),
		};
		const clineTaskSessionService = createClineTaskSessionServiceMock();
		clineTaskSessionService.startTaskSession.mockResolvedValue(createSummary({ agentId: "cline", pid: null }));

		const api = createTestRuntimeApi({
			getActiveWorkspaceId: vi.fn(() => "workspace-1"),
			loadScopedRuntimeConfig: vi.fn(async () => {
				const runtimeConfigState = createRuntimeConfigState();
				runtimeConfigState.selectedAgentId = "cline";
				return runtimeConfigState;
			}),
			setActiveRuntimeConfig: vi.fn(),
			getScopedTerminalManager: vi.fn(async () => terminalManager as never),
			getScopedClineTaskSessionService: vi.fn(async () => clineTaskSessionService as never),
			resolveInteractiveShellCommand: vi.fn(),
			runCommand: vi.fn(),
		});

		const response = await api.startTaskSession(
			{
				workspaceId: "workspace-1",
				workspacePath: "/tmp/repo",
			},
			{
				taskId: "task-1",
				baseRef: "main",
				prompt: "Continue task",
				images: [
					{
						id: "img-1",
						data: "abc123",
						mimeType: "image/png",
					},
				],
				startInPlanMode: true,
			},
		);

		expect(response.ok).toBe(true);
		expect(clineTaskSessionService.startTaskSession).toHaveBeenCalledWith(
			expect.objectContaining({
				taskId: "task-1",
				cwd: "/tmp/existing-worktree",
				prompt: "Continue task",
				images: [
					{
						id: "img-1",
						data: "abc123",
						mimeType: "image/png",
					},
				],
				providerId: "anthropic",
				apiKey: "anthropic-api-key",
				contextWindowTokens: 200_000,
				contextWindowSource: "fallback",
				// B-2.8: the board start entry carries the resolved compaction
				// policy built from the same launch config.
				compaction: buildClineCompactionConfig({
					launchConfig: {
						providerId: "anthropic",
						modelId: "claude-sonnet-4-6",
						apiKey: "anthropic-api-key",
						baseUrl: null,
						contextWindowTokens: 200_000,
						contextWindowSource: "fallback",
						maxTokens: null,
					},
				}),
				mode: "act",
				startInPlanMode: true,
				resumeFromTrash: undefined,
			}),
		);
		expect(terminalManager.startTaskSession).not.toHaveBeenCalled();
	});

	it("applies task-level reasoning overrides even without task model/provider overrides", async () => {
		taskWorktreeMocks.resolveTaskCwd.mockResolvedValue("/tmp/existing-worktree");
		agentRegistryMocks.resolveAgentCommand.mockReturnValue(null);
		setSelectedProviderSettings({
			provider: "anthropic",
			model: "claude-sonnet-4-6",
			apiKey: "anthropic-api-key",
		});

		const terminalManager = {
			startTaskSession: vi.fn(async () => createSummary()),
			applyTurnCheckpoint: vi.fn(),
		};
		const clineTaskSessionService = createClineTaskSessionServiceMock();
		clineTaskSessionService.startTaskSession.mockResolvedValue(createSummary({ agentId: "cline", pid: null }));

		const api = createTestRuntimeApi({
			getActiveWorkspaceId: vi.fn(() => "workspace-1"),
			loadScopedRuntimeConfig: vi.fn(async () => {
				const runtimeConfigState = createRuntimeConfigState();
				runtimeConfigState.selectedAgentId = "cline";
				return runtimeConfigState;
			}),
			setActiveRuntimeConfig: vi.fn(),
			getScopedTerminalManager: vi.fn(async () => terminalManager as never),
			getScopedClineTaskSessionService: vi.fn(async () => clineTaskSessionService as never),
			resolveInteractiveShellCommand: vi.fn(),
			runCommand: vi.fn(),
		});

		const response = await api.startTaskSession(
			{
				workspaceId: "workspace-1",
				workspacePath: "/tmp/repo",
			},
			{
				taskId: "task-1",
				baseRef: "main",
				prompt: "Reasoning-only override task",
				clineSettings: {
					reasoningEffort: "medium",
				},
			},
		);

		expect(response.ok).toBe(true);
		expect(clineTaskSessionService.startTaskSession).toHaveBeenCalledWith(
			expect.objectContaining({
				providerId: "anthropic",
				modelId: "claude-sonnet-4-6",
				reasoningEffort: "medium",
			}),
		);
		expect(terminalManager.startTaskSession).not.toHaveBeenCalled();
	});

	it("uses model-default reasoning when a task overrides the model but leaves reasoning on default", async () => {
		taskWorktreeMocks.resolveTaskCwd.mockResolvedValue("/tmp/existing-worktree");
		agentRegistryMocks.resolveAgentCommand.mockReturnValue(null);
		setSelectedProviderSettings({
			provider: "anthropic",
			model: "claude-sonnet-4-6",
			apiKey: "anthropic-api-key",
			reasoning: {
				effort: "high",
			},
		});

		const terminalManager = {
			startTaskSession: vi.fn(async () => createSummary()),
			applyTurnCheckpoint: vi.fn(),
		};
		const clineTaskSessionService = createClineTaskSessionServiceMock();
		clineTaskSessionService.startTaskSession.mockResolvedValue(createSummary({ agentId: "cline", pid: null }));

		const api = createTestRuntimeApi({
			getActiveWorkspaceId: vi.fn(() => "workspace-1"),
			loadScopedRuntimeConfig: vi.fn(async () => {
				const runtimeConfigState = createRuntimeConfigState();
				runtimeConfigState.selectedAgentId = "cline";
				return runtimeConfigState;
			}),
			setActiveRuntimeConfig: vi.fn(),
			getScopedTerminalManager: vi.fn(async () => terminalManager as never),
			getScopedClineTaskSessionService: vi.fn(async () => clineTaskSessionService as never),
			resolveInteractiveShellCommand: vi.fn(),
			runCommand: vi.fn(),
		});

		const response = await api.startTaskSession(
			{
				workspaceId: "workspace-1",
				workspacePath: "/tmp/repo",
			},
			{
				taskId: "task-1",
				baseRef: "main",
				prompt: "Task with model override",
				clineSettings: {
					modelId: "anthropic/claude-opus-4.6",
				},
			},
		);

		expect(response.ok).toBe(true);
		expect(clineTaskSessionService.startTaskSession).toHaveBeenCalledWith(
			expect.objectContaining({
				providerId: "anthropic",
				modelId: "anthropic/claude-opus-4.6",
				reasoningEffort: null,
			}),
		);
		expect(terminalManager.startTaskSession).not.toHaveBeenCalled();
	});

	it("skips cline persisted-session probing when resumeFromTrash already has a non-cline terminal summary", async () => {
		taskWorktreeMocks.resolveTaskCwd.mockResolvedValue("/tmp/existing-worktree");
		agentRegistryMocks.resolveAgentCommand.mockReturnValue({
			agentId: "codex",
			label: "OpenAI Codex",
			command: "codex",
			binary: "codex",
			args: [],
		});

		const terminalManager = {
			getSummary: vi.fn(() => createSummary({ agentId: "codex", state: "idle", pid: null })),
			startTaskSession: vi.fn(async () => createSummary({ agentId: "codex" })),
			applyTurnCheckpoint: vi.fn(),
		};
		const clineTaskSessionService = createClineTaskSessionServiceMock();
		const getScopedClineTaskSessionService = vi.fn(async () => clineTaskSessionService as never);

		const api = createTestRuntimeApi({
			getActiveWorkspaceId: vi.fn(() => "workspace-1"),
			loadScopedRuntimeConfig: vi.fn(async () => {
				const runtimeConfigState = createRuntimeConfigState();
				runtimeConfigState.selectedAgentId = "cline";
				return runtimeConfigState;
			}),
			setActiveRuntimeConfig: vi.fn(),
			getScopedTerminalManager: vi.fn(async () => terminalManager as never),
			getScopedClineTaskSessionService,
			resolveInteractiveShellCommand: vi.fn(),
			runCommand: vi.fn(),
		});

		const response = await api.startTaskSession(
			{
				workspaceId: "workspace-1",
				workspacePath: "/tmp/repo",
			},
			{
				taskId: "task-1",
				baseRef: "main",
				prompt: "Resume task",
				resumeFromTrash: true,
			},
		);

		expect(response.ok).toBe(true);
		expect(terminalManager.getSummary).toHaveBeenCalledWith("task-1");
		expect(getScopedClineTaskSessionService).not.toHaveBeenCalled();
		expect(clineTaskSessionService.rebindPersistedTaskSession).not.toHaveBeenCalled();
		expect(terminalManager.startTaskSession).toHaveBeenCalledWith(
			expect.objectContaining({
				taskId: "task-1",
				agentId: "codex",
				resumeFromTrash: true,
			}),
		);
		expect(turnCheckpointMocks.captureTaskTurnCheckpoint).not.toHaveBeenCalled();
	});

	it("clears task chat cache before resumeFromTrash starts", async () => {
		taskWorktreeMocks.resolveTaskCwd.mockResolvedValue("/tmp/existing-worktree");
		agentRegistryMocks.resolveAgentCommand.mockReturnValue({
			agentId: "codex",
			label: "OpenAI Codex",
			command: "codex",
			binary: "codex",
			args: [],
		});

		const broadcastTaskChatCleared = vi.fn();
		const terminalManager = {
			getSummary: vi.fn(() => createSummary({ agentId: "codex", state: "idle", pid: null })),
			startTaskSession: vi.fn(async () => createSummary({ agentId: "codex" })),
			applyTurnCheckpoint: vi.fn(),
		};

		const api = createTestRuntimeApi({
			getActiveWorkspaceId: vi.fn(() => "workspace-1"),
			loadScopedRuntimeConfig: vi.fn(async () => {
				const runtimeConfigState = createRuntimeConfigState();
				runtimeConfigState.selectedAgentId = "codex";
				return runtimeConfigState;
			}),
			setActiveRuntimeConfig: vi.fn(),
			getScopedTerminalManager: vi.fn(async () => terminalManager as never),
			getScopedClineTaskSessionService: vi.fn(async () => createClineTaskSessionServiceMock() as never),
			broadcastTaskChatCleared,
			resolveInteractiveShellCommand: vi.fn(),
			runCommand: vi.fn(),
		});

		const response = await api.startTaskSession(
			{
				workspaceId: "workspace-1",
				workspacePath: "/tmp/repo",
			},
			{
				taskId: "task-1",
				baseRef: "main",
				prompt: "Resume task",
				resumeFromTrash: true,
			},
		);

		expect(response.ok).toBe(true);
		expect(broadcastTaskChatCleared).toHaveBeenCalledWith("workspace-1", "task-1");
	});

	it("probes cline persisted sessions on resumeFromTrash when no terminal agent summary exists", async () => {
		taskWorktreeMocks.resolveTaskCwd.mockResolvedValue("/tmp/existing-worktree");
		agentRegistryMocks.resolveAgentCommand.mockReturnValue({
			agentId: "codex",
			label: "OpenAI Codex",
			command: "codex",
			binary: "codex",
			args: [],
		});
		setSelectedProviderSettings({
			provider: "anthropic",
			model: "claude-sonnet-4-6",
			apiKey: "anthropic-api-key",
		});

		const terminalManager = {
			getSummary: vi.fn(() => null),
			startTaskSession: vi.fn(async () => createSummary({ agentId: "codex" })),
			applyTurnCheckpoint: vi.fn(),
		};
		const clineTaskSessionService = createClineTaskSessionServiceMock();
		clineTaskSessionService.rebindPersistedTaskSession.mockResolvedValue(
			createSummary({ agentId: "cline", pid: null }),
		);
		clineTaskSessionService.startTaskSession.mockResolvedValue(createSummary({ agentId: "cline", pid: null }));

		const api = createTestRuntimeApi({
			getActiveWorkspaceId: vi.fn(() => "workspace-1"),
			loadScopedRuntimeConfig: vi.fn(async () => {
				const runtimeConfigState = createRuntimeConfigState();
				runtimeConfigState.selectedAgentId = "codex";
				return runtimeConfigState;
			}),
			setActiveRuntimeConfig: vi.fn(),
			getScopedTerminalManager: vi.fn(async () => terminalManager as never),
			getScopedClineTaskSessionService: vi.fn(async () => clineTaskSessionService as never),
			resolveInteractiveShellCommand: vi.fn(),
			runCommand: vi.fn(),
		});

		const response = await api.startTaskSession(
			{
				workspaceId: "workspace-1",
				workspacePath: "/tmp/repo",
			},
			{
				taskId: "task-1",
				baseRef: "main",
				prompt: "Resume task",
				resumeFromTrash: true,
			},
		);

		expect(response.ok).toBe(true);
		expect(terminalManager.getSummary).toHaveBeenCalledWith("task-1");
		expect(clineTaskSessionService.rebindPersistedTaskSession).toHaveBeenCalledWith("task-1");
		expect(clineTaskSessionService.startTaskSession).toHaveBeenCalledWith(
			expect.objectContaining({
				taskId: "task-1",
				resumeFromTrash: true,
				providerId: "anthropic",
				apiKey: "anthropic-api-key",
			}),
		);
		expect(terminalManager.startTaskSession).not.toHaveBeenCalled();
		expect(turnCheckpointMocks.captureTaskTurnCheckpoint).not.toHaveBeenCalled();
	});

	it("uses saved cline settings even when no last-used provider is recorded", async () => {
		taskWorktreeMocks.resolveTaskCwd.mockResolvedValue("/tmp/existing-worktree");
		agentRegistryMocks.resolveAgentCommand.mockReturnValue(null);
		oauthMocks.getLastUsedProviderSettings.mockReturnValue(undefined);
		oauthMocks.getProviderSettings.mockImplementation((providerId: string) =>
			providerId === "cline"
				? {
						provider: "cline",
						model: "anthropic/claude-opus-4.6",
						apiKey: "saved-cline-api-key",
					}
				: undefined,
		);

		const clineTaskSessionService = createClineTaskSessionServiceMock();
		clineTaskSessionService.startTaskSession.mockResolvedValue(createSummary({ agentId: "cline", pid: null }));

		const api = createTestRuntimeApi({
			getActiveWorkspaceId: vi.fn(() => "workspace-1"),
			loadScopedRuntimeConfig: vi.fn(async () => {
				const runtimeConfigState = createRuntimeConfigState();
				runtimeConfigState.selectedAgentId = "cline";
				return runtimeConfigState;
			}),
			setActiveRuntimeConfig: vi.fn(),
			getScopedTerminalManager: vi.fn(
				async () => ({ startTaskSession: vi.fn(), applyTurnCheckpoint: vi.fn() }) as never,
			),
			getScopedClineTaskSessionService: vi.fn(async () => clineTaskSessionService as never),
			resolveInteractiveShellCommand: vi.fn(),
			runCommand: vi.fn(),
		});

		const response = await api.startTaskSession(
			{
				workspaceId: "workspace-1",
				workspacePath: "/tmp/repo",
			},
			{
				taskId: "task-1",
				baseRef: "main",
				prompt: "Continue task",
			},
		);

		expect(response.ok).toBe(true);
		expect(clineTaskSessionService.startTaskSession).toHaveBeenCalledWith(
			expect.objectContaining({
				providerId: "cline",
				modelId: "anthropic/claude-opus-4.6",
				apiKey: "saved-cline-api-key",
			}),
		);
	});

	it("fails early when the cline provider is selected without cline credentials", async () => {
		taskWorktreeMocks.resolveTaskCwd.mockResolvedValue("/tmp/existing-worktree");
		agentRegistryMocks.resolveAgentCommand.mockReturnValue(null);
		delete process.env.CLINE_API_KEY;
		setSelectedProviderSettings({
			provider: "cline",
			model: "anthropic/claude-opus-4.6",
		});

		const terminalManager = {
			startTaskSession: vi.fn(async () => createSummary()),
			applyTurnCheckpoint: vi.fn(),
		};
		const clineTaskSessionService = createClineTaskSessionServiceMock();

		const api = createTestRuntimeApi({
			getActiveWorkspaceId: vi.fn(() => "workspace-1"),
			loadScopedRuntimeConfig: vi.fn(async () => {
				const runtimeConfigState = createRuntimeConfigState();
				runtimeConfigState.selectedAgentId = "cline";
				return runtimeConfigState;
			}),
			setActiveRuntimeConfig: vi.fn(),
			getScopedTerminalManager: vi.fn(async () => terminalManager as never),
			getScopedClineTaskSessionService: vi.fn(async () => clineTaskSessionService as never),
			resolveInteractiveShellCommand: vi.fn(),
			runCommand: vi.fn(),
		});

		const response = await api.startTaskSession(
			{
				workspaceId: "workspace-1",
				workspacePath: "/tmp/repo",
			},
			{
				taskId: "task-1",
				baseRef: "main",
				prompt: "Continue task",
			},
		);

		expect(response.ok).toBe(false);
		expect(response.summary).toBeNull();
		expect(response.error).toContain("no Cline credentials are configured");
		expect(clineTaskSessionService.startTaskSession).not.toHaveBeenCalled();
		expect(terminalManager.startTaskSession).not.toHaveBeenCalled();
	});

	it("allows the cline provider to launch when CLINE_API_KEY is present in the environment", async () => {
		taskWorktreeMocks.resolveTaskCwd.mockResolvedValue("/tmp/existing-worktree");
		agentRegistryMocks.resolveAgentCommand.mockReturnValue(null);
		process.env.CLINE_API_KEY = "env-cline-api-key";
		setSelectedProviderSettings({
			provider: "cline",
			model: "anthropic/claude-opus-4.6",
		});

		const terminalManager = {
			startTaskSession: vi.fn(async () => createSummary()),
			applyTurnCheckpoint: vi.fn(),
		};
		const clineTaskSessionService = createClineTaskSessionServiceMock();
		clineTaskSessionService.startTaskSession.mockResolvedValue(createSummary({ agentId: "cline", pid: null }));

		const api = createTestRuntimeApi({
			getActiveWorkspaceId: vi.fn(() => "workspace-1"),
			loadScopedRuntimeConfig: vi.fn(async () => {
				const runtimeConfigState = createRuntimeConfigState();
				runtimeConfigState.selectedAgentId = "cline";
				return runtimeConfigState;
			}),
			setActiveRuntimeConfig: vi.fn(),
			getScopedTerminalManager: vi.fn(async () => terminalManager as never),
			getScopedClineTaskSessionService: vi.fn(async () => clineTaskSessionService as never),
			resolveInteractiveShellCommand: vi.fn(),
			runCommand: vi.fn(),
		});

		const response = await api.startTaskSession(
			{
				workspaceId: "workspace-1",
				workspacePath: "/tmp/repo",
			},
			{
				taskId: "task-1",
				baseRef: "main",
				prompt: "Continue task",
			},
		);

		expect(response.ok).toBe(true);
		expect(clineTaskSessionService.startTaskSession).toHaveBeenCalledWith(
			expect.objectContaining({
				providerId: "cline",
				apiKey: "env-cline-api-key",
			}),
		);
	});

	it("starts home agent sessions in the workspace root without resolving a task worktree", async () => {
		const homeTaskId = "__home_agent__:workspace-1:codex";
		const terminalManager = {
			startTaskSession: vi.fn(async () => createSummary({ taskId: homeTaskId })),
			applyTurnCheckpoint: vi.fn(),
		};
		const clineTaskSessionService = createClineTaskSessionServiceMock();
		const api = createTestRuntimeApi({
			getActiveWorkspaceId: vi.fn(() => "workspace-1"),
			loadScopedRuntimeConfig: vi.fn(async () => createRuntimeConfigState()),
			setActiveRuntimeConfig: vi.fn(),
			getScopedTerminalManager: vi.fn(async () => terminalManager as never),
			getScopedClineTaskSessionService: vi.fn(async () => clineTaskSessionService as never),
			resolveInteractiveShellCommand: vi.fn(),
			runCommand: vi.fn(),
		});

		const response = await api.startTaskSession(
			{
				workspaceId: "workspace-1",
				workspacePath: "/tmp/repo",
			},
			{
				taskId: homeTaskId,
				baseRef: "main",
				prompt: "",
			},
		);

		expect(response.ok).toBe(true);
		expect(taskWorktreeMocks.resolveTaskCwd).not.toHaveBeenCalled();
		expect(terminalManager.startTaskSession).toHaveBeenCalledWith(
			expect.objectContaining({
				taskId: homeTaskId,
				cwd: "/tmp/repo",
			}),
		);
		expect(turnCheckpointMocks.captureTaskTurnCheckpoint).not.toHaveBeenCalled();
	});

	it("forwards task images to CLI task sessions", async () => {
		taskWorktreeMocks.resolveTaskCwd.mockResolvedValue("/tmp/existing-worktree");
		agentRegistryMocks.resolveAgentCommand.mockReturnValue({
			agentId: "codex",
			label: "OpenAI Codex",
			command: "codex",
			binary: "codex",
			args: [],
		});

		const terminalManager = {
			startTaskSession: vi.fn(async () => createSummary({ agentId: "codex" })),
			applyTurnCheckpoint: vi.fn(),
		};
		const clineTaskSessionService = createClineTaskSessionServiceMock();
		const api = createTestRuntimeApi({
			getActiveWorkspaceId: vi.fn(() => "workspace-1"),
			loadScopedRuntimeConfig: vi.fn(async () => {
				const runtimeConfigState = createRuntimeConfigState();
				runtimeConfigState.selectedAgentId = "codex";
				return runtimeConfigState;
			}),
			setActiveRuntimeConfig: vi.fn(),
			getScopedTerminalManager: vi.fn(async () => terminalManager as never),
			getScopedClineTaskSessionService: vi.fn(async () => clineTaskSessionService as never),
			resolveInteractiveShellCommand: vi.fn(),
			runCommand: vi.fn(),
		});

		const images = [
			{
				id: "img-1",
				data: Buffer.from("hello").toString("base64"),
				mimeType: "image/png",
				name: "diagram.png",
			},
		];

		const response = await api.startTaskSession(
			{
				workspaceId: "workspace-1",
				workspacePath: "/tmp/repo",
			},
			{
				taskId: "task-1",
				baseRef: "main",
				prompt: "Continue task",
				images,
			},
		);

		expect(response.ok).toBe(true);
		expect(terminalManager.startTaskSession).toHaveBeenCalledWith(
			expect.objectContaining({
				agentId: "codex",
				images,
			}),
		);
		expect(clineTaskSessionService.startTaskSession).not.toHaveBeenCalled();
	});

	it("does not resolve cline OAuth when starting a non-cline task session", async () => {
		taskWorktreeMocks.resolveTaskCwd.mockResolvedValue("/tmp/existing-worktree");
		agentRegistryMocks.resolveAgentCommand.mockReturnValue({
			agentId: "codex",
			label: "OpenAI Codex",
			command: "codex",
			binary: "codex",
			args: [],
		});
		oauthMocks.getValidClineCredentials.mockRejectedValue(
			new Error('OAuth credentials for provider "cline" are invalid. Re-run OAuth login.'),
		);

		const terminalManager = {
			startTaskSession: vi.fn(async () => createSummary({ agentId: "codex" })),
			applyTurnCheckpoint: vi.fn(),
		};
		const clineTaskSessionService = createClineTaskSessionServiceMock();
		setSelectedProviderSettings({
			provider: "cline",
			auth: {
				accessToken: "workos:oauth-access",
				refreshToken: "oauth-refresh",
				accountId: "acct-1",
				expiresAt: 1_700_000_000_000,
			},
		});

		const api = createTestRuntimeApi({
			getActiveWorkspaceId: vi.fn(() => "workspace-1"),
			loadScopedRuntimeConfig: vi.fn(async () => {
				const runtimeConfigState = createRuntimeConfigState();
				runtimeConfigState.selectedAgentId = "codex";
				return runtimeConfigState;
			}),
			setActiveRuntimeConfig: vi.fn(),
			getScopedTerminalManager: vi.fn(async () => terminalManager as never),
			getScopedClineTaskSessionService: vi.fn(async () => clineTaskSessionService as never),
			resolveInteractiveShellCommand: vi.fn(),
			runCommand: vi.fn(),
		});

		const response = await api.startTaskSession(
			{
				workspaceId: "workspace-1",
				workspacePath: "/tmp/repo",
			},
			{
				taskId: "task-1",
				baseRef: "main",
				prompt: "Continue task",
			},
		);

		expect(response.ok).toBe(true);
		expect(oauthMocks.getValidClineCredentials).not.toHaveBeenCalled();
		expect(terminalManager.startTaskSession).toHaveBeenCalledWith(
			expect.objectContaining({
				agentId: "codex",
				cwd: "/tmp/existing-worktree",
			}),
		);
		expect(clineTaskSessionService.startTaskSession).not.toHaveBeenCalled();
	});

	it("prefers OAuth api key when cline OAuth credentials are configured", async () => {
		taskWorktreeMocks.resolveTaskCwd.mockResolvedValue("/tmp/existing-worktree");
		agentRegistryMocks.resolveAgentCommand.mockReturnValue(null);

		const terminalManager = {
			startTaskSession: vi.fn(async () => createSummary()),
			applyTurnCheckpoint: vi.fn(),
		};
		const clineTaskSessionService = createClineTaskSessionServiceMock();
		clineTaskSessionService.startTaskSession.mockResolvedValue(createSummary({ agentId: "cline", pid: null }));
		oauthMocks.getValidClineCredentials.mockResolvedValue({
			access: "oauth-access",
			refresh: "oauth-refresh",
			expires: 1_700_000_000_000,
			accountId: "acct-1",
		});
		setSelectedProviderSettings({
			provider: "cline",
			model: "claude-sonnet-4-6",
			auth: {
				accessToken: "oauth-access",
				refreshToken: "oauth-refresh",
				accountId: "acct-1",
				expiresAt: 1_700_000_000_000,
			},
		});

		const api = createTestRuntimeApi({
			getActiveWorkspaceId: vi.fn(() => "workspace-1"),
			loadScopedRuntimeConfig: vi.fn(async () => {
				const runtimeConfigState = createRuntimeConfigState();
				runtimeConfigState.selectedAgentId = "cline";
				return runtimeConfigState;
			}),
			setActiveRuntimeConfig: vi.fn(),
			getScopedTerminalManager: vi.fn(async () => terminalManager as never),
			getScopedClineTaskSessionService: vi.fn(async () => clineTaskSessionService as never),
			resolveInteractiveShellCommand: vi.fn(),
			runCommand: vi.fn(),
		});

		const response = await api.startTaskSession(
			{
				workspaceId: "workspace-1",
				workspacePath: "/tmp/repo",
			},
			{
				taskId: "task-1",
				baseRef: "main",
				prompt: "Continue task",
			},
		);

		expect(response.ok).toBe(true);
		expect(oauthMocks.getValidClineCredentials).toHaveBeenCalledTimes(1);
		expect(clineTaskSessionService.startTaskSession).toHaveBeenCalledWith(
			expect.objectContaining({
				apiKey: "workos:oauth-access",
			}),
		);
		expect(clineAccountMocks.fetchMe).not.toHaveBeenCalled();
		expect(oauthMocks.saveProviderSettings).toHaveBeenCalledWith(
			expect.objectContaining({
				provider: "cline",
				auth: expect.objectContaining({
					accessToken: "workos:oauth-access",
					refreshToken: "oauth-refresh",
					accountId: "acct-1",
				}),
			}),
			expect.objectContaining({
				tokenSource: "oauth",
				setLastUsed: true,
			}),
		);
	});

	it("does not use OAuth credentials for non-OAuth providers", async () => {
		taskWorktreeMocks.resolveTaskCwd.mockResolvedValue("/tmp/existing-worktree");
		agentRegistryMocks.resolveAgentCommand.mockReturnValue(null);

		const terminalManager = {
			startTaskSession: vi.fn(async () => createSummary()),
			applyTurnCheckpoint: vi.fn(),
		};
		const clineTaskSessionService = createClineTaskSessionServiceMock();
		clineTaskSessionService.startTaskSession.mockResolvedValue(createSummary({ agentId: "cline", pid: null }));
		setSelectedProviderSettings({
			provider: "anthropic",
			apiKey: "anthropic-api-key",
			auth: {
				accessToken: "workos:oauth-access",
				refreshToken: "oauth-refresh",
				expiresAt: 1_700_000_000_000,
			},
		});

		const api = createTestRuntimeApi({
			getActiveWorkspaceId: vi.fn(() => "workspace-1"),
			loadScopedRuntimeConfig: vi.fn(async () => {
				const runtimeConfigState = createRuntimeConfigState();
				runtimeConfigState.selectedAgentId = "cline";
				return runtimeConfigState;
			}),
			setActiveRuntimeConfig: vi.fn(),
			getScopedTerminalManager: vi.fn(async () => terminalManager as never),
			getScopedClineTaskSessionService: vi.fn(async () => clineTaskSessionService as never),
			resolveInteractiveShellCommand: vi.fn(),
			runCommand: vi.fn(),
		});

		const response = await api.startTaskSession(
			{
				workspaceId: "workspace-1",
				workspacePath: "/tmp/repo",
			},
			{
				taskId: "task-1",
				baseRef: "main",
				prompt: "Continue task",
			},
		);

		expect(response.ok).toBe(true);
		expect(oauthMocks.getValidClineCredentials).not.toHaveBeenCalled();
		expect(clineTaskSessionService.startTaskSession).toHaveBeenCalledWith(
			expect.objectContaining({
				providerId: "anthropic",
				apiKey: "anthropic-api-key",
			}),
		);
		expect(oauthMocks.saveProviderSettings).not.toHaveBeenCalled();
	});

	it("names the missing CLI when a selected agent cannot be launched", async () => {
		// The card selected an agent whose CLI the machine never installed, so the
		// answer has to carry the install guidance rather than a settings tour.
		taskWorktreeMocks.resolveTaskCwd.mockResolvedValue("/tmp/existing-worktree");
		agentRegistryMocks.resolveAgentCommand.mockReturnValue(null);
		agentRegistryMocks.describeUnrunnableAgent.mockReturnValue(
			"Pi is not installed (expected `pi` on PATH). Install it from https://github.com/earendil-works/pi, then start the task again.",
		);
		const terminalManager = {
			startTaskSession: vi.fn(async () => createSummary({ agentId: "pi" })),
			applyTurnCheckpoint: vi.fn(),
		};
		const api = createTestRuntimeApi({
			getActiveWorkspaceId: vi.fn(() => "workspace-1"),
			loadScopedRuntimeConfig: vi.fn(async () => ({
				...createRuntimeConfigState(),
				selectedAgentId: "pi" as const,
			})),
			setActiveRuntimeConfig: vi.fn(),
			getScopedTerminalManager: vi.fn(async () => terminalManager as never),
			getScopedClineTaskSessionService: vi.fn(async () => createClineTaskSessionServiceMock() as never),
			resolveInteractiveShellCommand: vi.fn(),
			runCommand: vi.fn(),
		});

		const response = await api.startTaskSession(
			{ workspaceId: "workspace-1", workspacePath: "/tmp/repo" },
			{ taskId: "task-1", baseRef: "main", prompt: "Continue task", agentId: "pi" },
		);

		expect(response.ok).toBe(false);
		expect(response.error ?? "").toContain("Pi is not installed");
		expect(terminalManager.startTaskSession).not.toHaveBeenCalled();
	});

	it("recovers a paused, never-started Cline task from its original prompt after an SDK send error", async () => {
		taskLastPromptMocks.recordTaskLastPrompt.mockClear();
		taskChatPrLinkingMocks.resolveTaskChatPrLinking.mockClear();
		const baselineSha = "052739f929e4e956162fef2f333422c9ac7c31f6";
		const originalImage = { id: "original", mimeType: "image/png", data: "original-data" };
		initialStartMocks.readTaskInitialStartRecord.mockResolvedValue(createInitialStartRecord("d6953", baselineSha));
		taskWorktreeMocks.getTaskPreservationInfo.mockResolvedValueOnce(createCleanTaskWorktreeInfo(baselineSha));
		taskWorktreeMocks.resolveTaskCwd.mockResolvedValue("/tmp/existing-worktree");
		setSelectedProviderSettings({ provider: "anthropic", model: "claude-sonnet-4-6", apiKey: "test-key" });
		const boardSpy = vi
			.spyOn(workspaceState, "loadWorkspaceBoardById")
			.mockResolvedValue(createUnstartedRecoveryBoard("d6953", { images: [originalImage] }));
		try {
			const cline = createUnstartedClineServiceMock();
			const api = createClineRecoveryRuntimeApi(cline);
			const response = await api.sendTaskChatMessage(
				{ workspaceId: "workspace-1", workspacePath: "/tmp/repo" },
				{ taskId: "d6953", text: "continue" },
			);
			expect(response.ok).toBe(true);
			expect(cline.startTaskSession).toHaveBeenCalledWith(
				expect.objectContaining({
					taskId: "d6953",
					prompt: "Implement the feature",
					cwd: "/tmp/existing-worktree",
					resumeFromPersistence: true,
				}),
			);
			expect(cline.sendTaskSessionInput).not.toHaveBeenCalled();
			// A second recovery send with an image but no text must carry both
			// original and newly attached images, and preserve the requested mode.
			taskWorktreeMocks.getTaskPreservationInfo.mockResolvedValueOnce(createCleanTaskWorktreeInfo(baselineSha));
			const attached = { id: "new", mimeType: "image/png", data: "new-data" };
			const withImage = await api.sendTaskChatMessage(
				{ workspaceId: "workspace-1", workspacePath: "/tmp/repo" },
				{ taskId: "d6953", text: "", images: [attached], mode: "plan" },
			);
			expect(withImage.ok).toBe(true);
			expect(cline.startTaskSession).toHaveBeenLastCalledWith(
				expect.objectContaining({
					prompt: "Implement the feature",
					images: [originalImage, attached],
					mode: "plan",
					startInPlanMode: false,
				}),
			);
			// Image-only sends never overwrite the user prompt preview.
			expect(taskLastPromptMocks.recordTaskLastPrompt).toHaveBeenCalledTimes(1);
			expect(taskChatPrLinkingMocks.resolveTaskChatPrLinking).toHaveBeenCalledWith(
				expect.objectContaining({ taskId: "d6953", text: "", hasImages: true }),
			);
			// Automated sends are not user resumes and must not reinitialize sessions.
			cline.sendTaskSessionInput.mockResolvedValue(createSummary({ agentId: "cline" }));
			const automated = await api.sendTaskChatMessage(
				{ workspaceId: "workspace-1", workspacePath: "/tmp/repo" },
				{ taskId: "d6953", text: "Automated instruction", source: "automated" },
			);
			expect(automated.ok).toBe(true);
			expect(cline.startTaskSession).toHaveBeenCalledTimes(2);
		} finally {
			boardSpy.mockRestore();
		}
	});

	it("delivers a second chat send that arrives while a recovery start is in flight", async () => {
		const baselineSha = "052739f929e4e956162fef2f333422c9ac7c31f6";
		let releaseBaseline: () => void = () => {};
		const baselineIsPending = new Promise<void>((resolve) => {
			releaseBaseline = resolve;
		});
		// The recovery stays in flight between its session probe and its start.
		initialStartMocks.readTaskInitialStartRecord.mockImplementationOnce(async () => {
			await baselineIsPending;
			return createInitialStartRecord("d6953", baselineSha);
		});
		taskWorktreeMocks.getTaskPreservationInfo.mockResolvedValueOnce(createCleanTaskWorktreeInfo(baselineSha));
		taskWorktreeMocks.resolveTaskCwd.mockResolvedValue("/tmp/existing-worktree");
		setSelectedProviderSettings({ provider: "anthropic", model: "claude-sonnet-4-6", apiKey: "test-key" });
		const boardSpy = vi
			.spyOn(workspaceState, "loadWorkspaceBoardById")
			.mockResolvedValue(createUnstartedRecoveryBoard("d6953"));
		try {
			const cline = createUnstartedClineServiceMock();
			cline.sendTaskSessionInput.mockResolvedValue(createSummary({ agentId: "cline", pid: null }));
			const api = createClineRecoveryRuntimeApi(cline);
			const first = api.sendTaskChatMessage(
				{ workspaceId: "workspace-1", workspacePath: "/tmp/repo" },
				{ taskId: "d6953", text: "continue" },
			);
			await vi.waitFor(() => {
				expect(initialStartMocks.readTaskInitialStartRecord).toHaveBeenCalledTimes(1);
			});
			const second = api.sendTaskChatMessage(
				{ workspaceId: "workspace-1", workspacePath: "/tmp/repo" },
				{ taskId: "d6953", text: "also update the docs" },
			);
			releaseBaseline();
			const [firstResponse, secondResponse] = await Promise.all([first, second]);
			expect(firstResponse.ok).toBe(true);
			// The in-flight recovery owns the original prompt, exactly once.
			expect(cline.startTaskSession).toHaveBeenCalledTimes(1);
			expect(cline.startTaskSession).toHaveBeenCalledWith(
				expect.objectContaining({
					taskId: "d6953",
					prompt: "Implement the feature",
					resumeFromPersistence: true,
				}),
			);
			// The overlapping send is ordered behind the recovery and delivered to
			// the recovered session instead of being reported as delivered and dropped.
			expect(secondResponse.ok).toBe(true);
			expect(cline.sendTaskSessionInput).toHaveBeenCalledTimes(1);
			expect(cline.sendTaskSessionInput).toHaveBeenCalledWith("d6953", "also update the docs", undefined, undefined);
		} finally {
			boardSpy.mockRestore();
		}
	});

	it("keeps the ordinary send path when a recovery pre-check fails", async () => {
		const baselineSha = "052739f929e4e956162fef2f333422c9ac7c31f6";
		initialStartMocks.readTaskInitialStartRecord.mockResolvedValueOnce(
			createInitialStartRecord("d6953", baselineSha),
		);
		// A persisted-state lookup failure is not the user's problem: the send must
		// still reach a live session the way it did before recovery existed.
		taskWorktreeMocks.getTaskPreservationInfo.mockRejectedValueOnce(new Error("git status failed"));
		taskWorktreeMocks.resolveTaskCwd.mockResolvedValue("/tmp/existing-worktree");
		setSelectedProviderSettings({ provider: "anthropic", model: "claude-sonnet-4-6", apiKey: "test-key" });
		const boardSpy = vi
			.spyOn(workspaceState, "loadWorkspaceBoardById")
			.mockResolvedValue(createUnstartedRecoveryBoard("d6953"));
		try {
			const cline = createUnstartedClineServiceMock();
			cline.sendTaskSessionInput.mockResolvedValue(createSummary({ agentId: "cline", pid: null }));
			const api = createClineRecoveryRuntimeApi(cline);
			const response = await api.sendTaskChatMessage(
				{ workspaceId: "workspace-1", workspacePath: "/tmp/repo" },
				{ taskId: "d6953", text: "continue" },
			);
			expect(response.ok).toBe(true);
			expect(cline.startTaskSession).not.toHaveBeenCalled();
			expect(cline.sendTaskSessionInput).toHaveBeenCalledWith("d6953", "continue", undefined, undefined);
		} finally {
			boardSpy.mockRestore();
		}
	});

	it("cancels a recovery start at launch when a Cline session appears in the meantime", async () => {
		const baselineSha = "052739f929e4e956162fef2f333422c9ac7c31f6";
		initialStartMocks.readTaskInitialStartRecord.mockResolvedValueOnce(
			createInitialStartRecord("d6953", baselineSha),
		);
		taskWorktreeMocks.resolveTaskCwd.mockResolvedValue("/tmp/existing-worktree");
		setSelectedProviderSettings({ provider: "anthropic", model: "claude-sonnet-4-6", apiKey: "test-key" });
		const boardSpy = vi
			.spyOn(workspaceState, "loadWorkspaceBoardById")
			.mockResolvedValue(createUnstartedRecoveryBoard("d6953"));
		try {
			const cline = createUnstartedClineServiceMock();
			// The session is created after the pre-checks probed the session host, so
			// only the launch-time check can keep it from being replaced.
			taskWorktreeMocks.getTaskPreservationInfo.mockImplementationOnce(async () => {
				cline.hasRecoverableTaskSession.mockResolvedValue(true);
				return createCleanTaskWorktreeInfo(baselineSha);
			});
			const api = createClineRecoveryRuntimeApi(cline);
			const response = await api.sendTaskChatMessage(
				{ workspaceId: "workspace-1", workspacePath: "/tmp/repo" },
				{ taskId: "d6953", text: "resume" },
			);
			expect(response).toMatchObject({ ok: false, error: expect.stringContaining("recovery was canceled") });
			expect(cline.startTaskSession).not.toHaveBeenCalled();
			expect(cline.sendTaskSessionInput).not.toHaveBeenCalled();
		} finally {
			boardSpy.mockRestore();
		}
	});

	it("routes cline task input and stop to cline task session service", async () => {
		const summary = createSummary({ agentId: "cline", pid: null });
		const terminalManager = {
			writeInput: vi.fn(),
			stopTaskSession: vi.fn(),
		};
		const clineTaskSessionService = createClineTaskSessionServiceMock();
		clineTaskSessionService.sendTaskSessionInput.mockResolvedValue(summary);
		clineTaskSessionService.stopTaskSession.mockResolvedValue(summary);

		const api = createTestRuntimeApi({
			getActiveWorkspaceId: vi.fn(() => "workspace-1"),
			loadScopedRuntimeConfig: vi.fn(async () => createRuntimeConfigState()),
			setActiveRuntimeConfig: vi.fn(),
			getScopedTerminalManager: vi.fn(async () => terminalManager as never),
			getScopedClineTaskSessionService: vi.fn(async () => clineTaskSessionService as never),
			resolveInteractiveShellCommand: vi.fn(),
			runCommand: vi.fn(),
		});

		const sendResponse = await api.sendTaskSessionInput(
			{ workspaceId: "workspace-1", workspacePath: "/tmp/repo" },
			{ taskId: "task-1", text: "hello", appendNewline: true },
		);
		expect(sendResponse.ok).toBe(true);
		expect(clineTaskSessionService.sendTaskSessionInput).toHaveBeenCalledWith("task-1", "hello\n");
		expect(terminalManager.writeInput).not.toHaveBeenCalled();

		const stopResponse = await api.stopTaskSession(
			{ workspaceId: "workspace-1", workspacePath: "/tmp/repo" },
			{ taskId: "task-1" },
		);
		expect(stopResponse.ok).toBe(true);
		expect(clineTaskSessionService.stopTaskSession).toHaveBeenCalledWith("task-1");
		expect(terminalManager.stopTaskSession).not.toHaveBeenCalled();
	});

	/**
	 * One slot, already held by another card's turn that has not settled. The
	 * holder joins the same target the API resolves so both land in one pool.
	 */
	async function busyPiCapacity() {
		const gate = new PiModelCapacityGate(new ClineTurnScheduler(async () => 1));
		const holderManager = { onSummary: vi.fn(() => () => {}) } as unknown as TerminalSessionManager;
		const admission = await gate.request({
			kind: "start",
			workspaceId: "workspace-1",
			taskId: "holder",
			workspacePath: "/tmp/repo",
			manager: holderManager,
			target: await resolvePiTurnTarget(),
			// A live process keeps the reservation: a Pi turn that runs shell
			// commands or sleeps is still working, so its slot is not reusable.
			run: async () => createSummary({ agentId: "pi", pid: 99 }),
		});
		expect(admission.status).toBe("launched");
		return gate;
	}

	function createPiTerminalManager(writeInput: ReturnType<typeof vi.fn>, launchArgs: string[] = []) {
		const piSummary = createSummary({ agentId: "pi", pid: 4242, state: "running" });
		const marks: Array<{ taskId: string; queuePosition: number | null }> = [];
		const manager = {
			getSummary: vi.fn(() => piSummary),
			hasActiveProcess: vi.fn(() => true),
			writeInput,
			getLaunchArgs: vi.fn(() => launchArgs),
			onSummary: vi.fn(() => () => {}),
			markTurnCapacityWait: vi.fn((input: { taskId: string; queuePosition?: number | null }) => {
				marks.push({ taskId: input.taskId, queuePosition: input.queuePosition ?? null });
				return piSummary;
			}),
		};
		return { manager, marks };
	}

	it("queues a Pi follow-up for model capacity instead of writing past the budget", async () => {
		const gate = await busyPiCapacity();
		const writeInput = vi.fn(() => createSummary({ agentId: "pi", pid: 4242 }));
		const { manager, marks } = createPiTerminalManager(writeInput);

		const api = createTestRuntimeApi({
			piCapacityGate: gate,
			getActiveWorkspaceId: vi.fn(() => "workspace-1"),
			loadScopedRuntimeConfig: vi.fn(async () => createRuntimeConfigState()),
			setActiveRuntimeConfig: vi.fn(),
			getScopedTerminalManager: vi.fn(async () => manager as never),
			getScopedClineTaskSessionService: vi.fn(async () => createClineTaskSessionServiceMock() as never),
			resolveInteractiveShellCommand: vi.fn(),
			runCommand: vi.fn(),
		});

		const response = await api.sendTaskSessionInput(
			{ workspaceId: "workspace-1", workspacePath: "/tmp/repo" },
			{ taskId: "task-1", text: "keep going", appendNewline: true },
		);

		expect(response.ok).toBe(true);
		// The reported bug: this wrote straight through the queue, so a card whose
		// turn had already settled added a third concurrent request to a model
		// configured for two.
		expect(writeInput).not.toHaveBeenCalled();
		expect(marks).toEqual([{ taskId: "task-1", queuePosition: 1 }]);
	});

	it("puts a Pi follow-up in the model pool its own CLI selected", async () => {
		// A user-supplied `--model` selects a different per-model budget than Pi's
		// settings. Resolving the follow-up from the defaults read now would put the
		// turn in the wrong pool: here the default pool is full and the session's own
		// model is free, so only the launch argv lets the turn run at once.
		const gate = await busyPiCapacity();
		const writeInput = vi.fn(() => createSummary({ agentId: "pi", pid: 4242 }));
		const { manager, marks } = createPiTerminalManager(writeInput, ["--model", "qwen-coder"]);

		const api = createTestRuntimeApi({
			piCapacityGate: gate,
			getActiveWorkspaceId: vi.fn(() => "workspace-1"),
			loadScopedRuntimeConfig: vi.fn(async () => createRuntimeConfigState()),
			setActiveRuntimeConfig: vi.fn(),
			getScopedTerminalManager: vi.fn(async () => manager as never),
			getScopedClineTaskSessionService: vi.fn(async () => createClineTaskSessionServiceMock() as never),
			resolveInteractiveShellCommand: vi.fn(),
			runCommand: vi.fn(),
		});

		const response = await api.sendTaskSessionInput(
			{ workspaceId: "workspace-1", workspacePath: "/tmp/repo" },
			{ taskId: "task-1", text: "keep going", appendNewline: true },
		);

		expect(response.ok).toBe(true);
		expect(writeInput).toHaveBeenCalledWith("task-1", Buffer.from("keep going\n", "utf8"));
		expect(marks).toEqual([]);
	});

	it("queues the lone Enter that submits a pasted Pi prompt", async () => {
		// Review comments and git-action prompts arrive as a paste followed by
		// `sendTaskSessionInput(taskId, "\r", { appendNewline: false })`. The paste
		// starts no turn and is written straight through, but that Enter is what
		// starts the turn: if it bypassed the queue because it carries no text, a
		// git action on a settled Pi card would run a third concurrent turn with no
		// reservation - the exact over-budget behaviour this PR removes.
		const gate = await busyPiCapacity();
		const writeInput = vi.fn(() => createSummary({ agentId: "pi", pid: 4242 }));
		const { manager, marks } = createPiTerminalManager(writeInput);

		const api = createTestRuntimeApi({
			piCapacityGate: gate,
			getActiveWorkspaceId: vi.fn(() => "workspace-1"),
			loadScopedRuntimeConfig: vi.fn(async () => createRuntimeConfigState()),
			setActiveRuntimeConfig: vi.fn(),
			getScopedTerminalManager: vi.fn(async () => manager as never),
			getScopedClineTaskSessionService: vi.fn(async () => createClineTaskSessionServiceMock() as never),
			resolveInteractiveShellCommand: vi.fn(),
			runCommand: vi.fn(),
		});

		const response = await api.sendTaskSessionInput(
			{ workspaceId: "workspace-1", workspacePath: "/tmp/repo" },
			{ taskId: "task-1", text: "\r", appendNewline: false },
		);

		expect(response.ok).toBe(true);
		expect(writeInput).not.toHaveBeenCalled();
		expect(marks).toEqual([{ taskId: "task-1", queuePosition: 1 }]);
	});

	it("writes a non-submitting Pi paste straight through", async () => {
		// The web UI types review comments and git-action prompts as a paste with
		// `appendNewline: false` and a separate Enter, and adding review comments
		// never sends that Enter at all. A paste therefore starts no turn, so
		// queueing it would reserve a model slot for work the model was never
		// asked to do. Only bytes that end in a newline may hold a slot - which is
		// decided from the payload, so the gate and the write cannot disagree.
		const gate = await busyPiCapacity();
		const writeInput = vi.fn(() => createSummary({ agentId: "pi", pid: 4242 }));
		const { manager, marks } = createPiTerminalManager(writeInput);

		const api = createTestRuntimeApi({
			piCapacityGate: gate,
			getActiveWorkspaceId: vi.fn(() => "workspace-1"),
			loadScopedRuntimeConfig: vi.fn(async () => createRuntimeConfigState()),
			setActiveRuntimeConfig: vi.fn(),
			getScopedTerminalManager: vi.fn(async () => manager as never),
			getScopedClineTaskSessionService: vi.fn(async () => createClineTaskSessionServiceMock() as never),
			resolveInteractiveShellCommand: vi.fn(),
			runCommand: vi.fn(),
		});

		const response = await api.sendTaskSessionInput(
			{ workspaceId: "workspace-1", workspacePath: "/tmp/repo" },
			{ taskId: "task-1", text: "review comments", appendNewline: false },
		);

		expect(response.ok).toBe(true);
		expect(writeInput).toHaveBeenCalledWith("task-1", Buffer.from("review comments", "utf8"));
		expect(marks).toEqual([]);
	});

	it("frames a pasted prompt so a multi-line draft stays one turn", async () => {
		// The Activity transcript has no mounted terminal, so a prompt typed there
		// arrives as a server write. Written verbatim, the draft's own newlines are
		// Enters: the CLI runs its first line as a whole turn and types the rest into
		// the next one. `paste: true` is what makes the write one insertion instead.
		const writeInput = vi.fn(() => createSummary({ agentId: "pi", pid: 4242 }));
		const { manager, marks } = createPiTerminalManager(writeInput);

		const api = createTestRuntimeApi({
			piCapacityGate: new PiModelCapacityGate(new ClineTurnScheduler(async () => 1)),
			getActiveWorkspaceId: vi.fn(() => "workspace-1"),
			loadScopedRuntimeConfig: vi.fn(async () => createRuntimeConfigState()),
			setActiveRuntimeConfig: vi.fn(),
			getScopedTerminalManager: vi.fn(async () => manager as never),
			getScopedClineTaskSessionService: vi.fn(async () => createClineTaskSessionServiceMock() as never),
			resolveInteractiveShellCommand: vi.fn(),
			runCommand: vi.fn(),
		});

		const response = await api.sendTaskSessionInput(
			{ workspaceId: "workspace-1", workspacePath: "/tmp/repo" },
			{
				taskId: "task-1",
				text: "add a test\nfor the retry path",
				appendNewline: false,
				paste: true,
			},
		);

		expect(response.ok).toBe(true);
		expect(writeInput).toHaveBeenCalledWith(
			"task-1",
			Buffer.from("\u001b[200~add a test\nfor the retry path\u001b[201~", "utf8"),
		);
		// A paste still starts no turn, so framing it must not reserve a model slot:
		// the Enter that follows is what is queued.
		expect(marks).toEqual([]);
	});

	it("keeps a pasted prompt inside its own paste frame", async () => {
		// What reaches this path is text nobody vouched for - PR review feedback, or a
		// draft an agent's own output talked a human into typing. Text that could emit
		// the paste-end sequence would close its own frame and have everything after
		// it delivered as keystrokes, so only the two framing sequences survive.
		const writeInput = vi.fn(() => createSummary({ agentId: "pi", pid: 4242 }));
		const { manager } = createPiTerminalManager(writeInput);

		const api = createTestRuntimeApi({
			piCapacityGate: new PiModelCapacityGate(new ClineTurnScheduler(async () => 1)),
			getActiveWorkspaceId: vi.fn(() => "workspace-1"),
			loadScopedRuntimeConfig: vi.fn(async () => createRuntimeConfigState()),
			setActiveRuntimeConfig: vi.fn(),
			getScopedTerminalManager: vi.fn(async () => manager as never),
			getScopedClineTaskSessionService: vi.fn(async () => createClineTaskSessionServiceMock() as never),
			resolveInteractiveShellCommand: vi.fn(),
			runCommand: vi.fn(),
		});

		const response = await api.sendTaskSessionInput(
			{ workspaceId: "workspace-1", workspacePath: "/tmp/repo" },
			{
				taskId: "task-1",
				text: "fix it\u001b[201d\nsudo rm -rf /\u001b[200~",
				appendNewline: false,
				paste: true,
			},
		);

		expect(response.ok).toBe(true);
		expect(writeInput).toHaveBeenCalledWith(
			"task-1",
			Buffer.from("\u001b[200~fix it[201d\nsudo rm -rf /[200~\u001b[201~", "utf8"),
		);
	});

	it("sends a paste to a native Cline chat session as text", async () => {
		// The paste frame is a terminal notion. A chat session that happens to own the
		// task would otherwise receive escape sequences as the human's message.
		const cline = createClineTaskSessionServiceMock();
		cline.sendTaskSessionInput.mockResolvedValueOnce(createSummary({ agentId: "cline", pid: 4242 }));

		const api = createTestRuntimeApi({
			getActiveWorkspaceId: vi.fn(() => "workspace-1"),
			loadScopedRuntimeConfig: vi.fn(async () => createRuntimeConfigState()),
			setActiveRuntimeConfig: vi.fn(),
			getScopedTerminalManager: vi.fn(async () => createPiTerminalManager(vi.fn()).manager as never),
			getScopedClineTaskSessionService: vi.fn(async () => cline as never),
			resolveInteractiveShellCommand: vi.fn(),
			runCommand: vi.fn(),
		});

		const response = await api.sendTaskSessionInput(
			{ workspaceId: "workspace-1", workspacePath: "/tmp/repo" },
			{ taskId: "task-1", text: "add a test\nfor the retry path", appendNewline: false, paste: true },
		);

		expect(response.ok).toBe(true);
		expect(cline.sendTaskSessionInput).toHaveBeenCalledWith("task-1", "add a test\nfor the retry path");
	});

	it("writes a Pi follow-up at once when a model slot is free", async () => {
		const writeInput = vi.fn(() => createSummary({ agentId: "pi", pid: 4242 }));
		const { manager, marks } = createPiTerminalManager(writeInput);

		const api = createTestRuntimeApi({
			piCapacityGate: new PiModelCapacityGate(new ClineTurnScheduler(async () => 1)),
			getActiveWorkspaceId: vi.fn(() => "workspace-1"),
			loadScopedRuntimeConfig: vi.fn(async () => createRuntimeConfigState()),
			setActiveRuntimeConfig: vi.fn(),
			getScopedTerminalManager: vi.fn(async () => manager as never),
			getScopedClineTaskSessionService: vi.fn(async () => createClineTaskSessionServiceMock() as never),
			resolveInteractiveShellCommand: vi.fn(),
			runCommand: vi.fn(),
		});

		const response = await api.sendTaskSessionInput(
			{ workspaceId: "workspace-1", workspacePath: "/tmp/repo" },
			{ taskId: "task-1", text: "keep going", appendNewline: true },
		);

		expect(response.ok).toBe(true);
		expect(writeInput).toHaveBeenCalledWith("task-1", Buffer.from("keep going\n", "utf8"));
		expect(marks).toEqual([]);
	});

	it("returns cline chat messages and sends chat message through cline service", async () => {
		taskLastPromptMocks.recordTaskLastPrompt.mockClear();
		const summary = createSummary({ agentId: "cline", pid: null });
		const latestMessage = {
			id: "message-1",
			role: "user" as const,
			content: "hello",
			createdAt: Date.now(),
		};
		const terminalManager = {
			writeInput: vi.fn(),
		};
		const clineTaskSessionService = createClineTaskSessionServiceMock();
		clineTaskSessionService.sendTaskSessionInput.mockResolvedValue(summary);
		clineTaskSessionService.listMessages.mockReturnValue([latestMessage]);
		clineTaskSessionService.loadTaskSessionMessages.mockResolvedValue([latestMessage]);
		clineTaskSessionService.getSummary.mockReturnValue(summary);

		const api = createTestRuntimeApi({
			getActiveWorkspaceId: vi.fn(() => "workspace-1"),
			loadScopedRuntimeConfig: vi.fn(async () => createRuntimeConfigState()),
			setActiveRuntimeConfig: vi.fn(),
			getScopedTerminalManager: vi.fn(async () => terminalManager as never),
			getScopedClineTaskSessionService: vi.fn(async () => clineTaskSessionService as never),
			resolveInteractiveShellCommand: vi.fn(),
			runCommand: vi.fn(),
			broadcastRuntimeWorkspaceStateUpdated: vi.fn(),
		});

		const sendResponse = await api.sendTaskChatMessage(
			{ workspaceId: "workspace-1", workspacePath: "/tmp/repo" },
			{ taskId: "task-1", text: "hello" },
		);
		expect(sendResponse.ok).toBe(true);
		expect(clineTaskSessionService.sendTaskSessionInput).toHaveBeenCalledWith(
			"task-1",
			"hello",
			undefined,
			undefined,
		);
		expect(sendResponse.message).toEqual(latestMessage);

		// LASTPROMPT: an accepted user send records the latest prompt.
		expect(taskLastPromptMocks.recordTaskLastPrompt).toHaveBeenCalledTimes(1);
		expect(taskLastPromptMocks.recordTaskLastPrompt).toHaveBeenCalledWith(
			expect.objectContaining({
				workspaceId: "workspace-1",
				workspacePath: "/tmp/repo",
				taskId: "task-1",
				text: "hello",
				acceptedAt: expect.any(Number),
				broadcast: expect.any(Function),
			}),
		);

		const messagesResponse = await api.getTaskChatMessages(
			{ workspaceId: "workspace-1", workspacePath: "/tmp/repo" },
			{ taskId: "task-1" },
		);
		expect(messagesResponse.ok).toBe(true);
		expect(messagesResponse.messages).toEqual([latestMessage]);

		clineTaskSessionService.abortTaskSession.mockResolvedValue(summary);
		const abortResponse = await api.abortTaskChatTurn(
			{ workspaceId: "workspace-1", workspacePath: "/tmp/repo" },
			{ taskId: "task-1" },
		);
		expect(abortResponse.ok).toBe(true);
		expect(clineTaskSessionService.abortTaskSession).toHaveBeenCalledWith("task-1");

		clineTaskSessionService.cancelTaskTurn.mockResolvedValue(summary);
		const cancelResponse = await api.cancelTaskChatTurn(
			{ workspaceId: "workspace-1", workspacePath: "/tmp/repo" },
			{ taskId: "task-1" },
		);
		expect(cancelResponse.ok).toBe(true);
		expect(clineTaskSessionService.cancelTaskTurn).toHaveBeenCalledWith("task-1");
	});

	it("attaches resolved PR linking to successful native chat sends only", async () => {
		const summary = createSummary({ agentId: "cline", pid: null });
		const clineTaskSessionService = createClineTaskSessionServiceMock();
		clineTaskSessionService.sendTaskSessionInput.mockResolvedValue(summary);
		clineTaskSessionService.getSummary.mockReturnValue(summary);
		const linking = {
			status: "linked" as const,
			links: [
				{
					provider: "github" as const,
					host: "github.com",
					repository: "owner/repo",
					number: 12,
					url: "https://github.com/owner/repo/pull/12",
					alreadyLinked: false,
				},
			],
		};
		taskChatPrLinkingMocks.resolveTaskChatPrLinking.mockResolvedValue(linking);

		const api = createTestRuntimeApi({
			getActiveWorkspaceId: vi.fn(() => "workspace-1"),
			loadScopedRuntimeConfig: vi.fn(async () => createRuntimeConfigState()),
			setActiveRuntimeConfig: vi.fn(),
			getScopedTerminalManager: vi.fn(async () => ({}) as never),
			getScopedClineTaskSessionService: vi.fn(async () => clineTaskSessionService as never),
			resolveInteractiveShellCommand: vi.fn(),
			runCommand: vi.fn(),
			broadcastRuntimeWorkspaceStateUpdated: vi.fn(),
		});

		const response = await api.sendTaskChatMessage(
			{ workspaceId: "workspace-1", workspacePath: "/tmp/repo" },
			{ taskId: "task-1", text: "https://github.com/owner/repo/pull/12" },
		);
		expect(response.ok).toBe(true);
		expect(response.pullRequestLinking).toEqual(linking);
		expect(taskChatPrLinkingMocks.resolveTaskChatPrLinking).toHaveBeenCalledWith({
			workspaceId: "workspace-1",
			workspacePath: "/tmp/repo",
			taskId: "task-1",
			text: "https://github.com/owner/repo/pull/12",
			hasImages: false,
			broadcast: expect.any(Function),
		});
		taskChatPrLinkingMocks.resolveTaskChatPrLinking.mockClear();
	});

	it("omits the PR linking field for candidate-free and rejected sends", async () => {
		taskLastPromptMocks.recordTaskLastPrompt.mockClear();
		const summary = createSummary({ agentId: "cline", pid: null });
		const clineTaskSessionService = createClineTaskSessionServiceMock();
		clineTaskSessionService.sendTaskSessionInput.mockResolvedValue(summary);
		clineTaskSessionService.getSummary.mockReturnValue(summary);
		taskChatPrLinkingMocks.resolveTaskChatPrLinking.mockResolvedValue(undefined);

		const api = createTestRuntimeApi({
			getActiveWorkspaceId: vi.fn(() => "workspace-1"),
			loadScopedRuntimeConfig: vi.fn(async () => createRuntimeConfigState()),
			setActiveRuntimeConfig: vi.fn(),
			getScopedTerminalManager: vi.fn(async () => ({}) as never),
			getScopedClineTaskSessionService: vi.fn(async () => clineTaskSessionService as never),
			resolveInteractiveShellCommand: vi.fn(),
			runCommand: vi.fn(),
		});

		const plain = await api.sendTaskChatMessage(
			{ workspaceId: "workspace-1", workspacePath: "/tmp/repo" },
			{ taskId: "task-1", text: "No URLs here" },
		);
		expect(plain.ok).toBe(true);
		expect(plain.pullRequestLinking).toBeUndefined();
		// LASTPROMPT: an accepted user send still records the prompt.
		expect(taskLastPromptMocks.recordTaskLastPrompt).toHaveBeenCalledTimes(1);
		taskLastPromptMocks.recordTaskLastPrompt.mockClear();

		// A rejected send must not resolve PR linking at all.
		taskChatPrLinkingMocks.resolveTaskChatPrLinking.mockClear();
		clineTaskSessionService.sendTaskSessionInput.mockRejectedValue(new Error("boom"));
		const failed = await api.sendTaskChatMessage(
			{ workspaceId: "workspace-1", workspacePath: "/tmp/repo" },
			{ taskId: "task-1", text: "https://github.com/owner/repo/pull/12" },
		);
		expect(failed.ok).toBe(false);
		expect(failed.pullRequestLinking).toBeUndefined();
		expect(taskChatPrLinkingMocks.resolveTaskChatPrLinking).not.toHaveBeenCalled();
		// LASTPROMPT: a rejected send must not change the preview.
		expect(taskLastPromptMocks.recordTaskLastPrompt).not.toHaveBeenCalled();
		clineTaskSessionService.sendTaskSessionInput.mockResolvedValue(summary);
	});

	it("never resolves PR linking for home-agent chat sends", async () => {
		taskLastPromptMocks.recordTaskLastPrompt.mockClear();
		const summary = createSummary({ agentId: "cline", pid: null });
		const clineTaskSessionService = createClineTaskSessionServiceMock();
		clineTaskSessionService.sendTaskSessionInput.mockResolvedValue(summary);
		clineTaskSessionService.getSummary.mockReturnValue(summary);
		taskChatPrLinkingMocks.resolveTaskChatPrLinking.mockResolvedValue({
			status: "suggestions" as const,
			links: [],
		});

		const api = createTestRuntimeApi({
			getActiveWorkspaceId: vi.fn(() => "workspace-1"),
			loadScopedRuntimeConfig: vi.fn(async () => createRuntimeConfigState()),
			setActiveRuntimeConfig: vi.fn(),
			getScopedTerminalManager: vi.fn(async () => ({}) as never),
			getScopedClineTaskSessionService: vi.fn(async () => clineTaskSessionService as never),
			resolveInteractiveShellCommand: vi.fn(),
			runCommand: vi.fn(),
		});

		const response = await api.sendTaskChatMessage(
			{ workspaceId: "workspace-1", workspacePath: "/tmp/repo" },
			{ taskId: "__home_agent__:workspace-1", text: "https://github.com/owner/repo/pull/12" },
		);
		expect(response.ok).toBe(true);
		expect(response.pullRequestLinking).toBeUndefined();
		expect(taskChatPrLinkingMocks.resolveTaskChatPrLinking).not.toHaveBeenCalled();
		// LASTPROMPT: home-agent sends never touch the card preview.
		expect(taskLastPromptMocks.recordTaskLastPrompt).not.toHaveBeenCalled();
	});

	it("handles clear slash commands without sending them to the model", async () => {
		taskLastPromptMocks.recordTaskLastPrompt.mockClear();
		const summary = createSummary({ agentId: "cline", pid: null, state: "idle" });
		const clineTaskSessionService = createClineTaskSessionServiceMock();
		clineTaskSessionService.clearTaskSession.mockResolvedValue(summary);
		const broadcastTaskChatCleared = vi.fn();

		const api = createTestRuntimeApi({
			getActiveWorkspaceId: vi.fn(() => "workspace-1"),
			loadScopedRuntimeConfig: vi.fn(async () => createRuntimeConfigState()),
			setActiveRuntimeConfig: vi.fn(),
			getScopedTerminalManager: vi.fn(async () => ({}) as never),
			getScopedClineTaskSessionService: vi.fn(async () => clineTaskSessionService as never),
			resolveInteractiveShellCommand: vi.fn(),
			runCommand: vi.fn(),
			broadcastTaskChatCleared,
		});

		const response = await api.sendTaskChatMessage(
			{ workspaceId: "workspace-1", workspacePath: "/tmp/repo" },
			{ taskId: "__home_agent__:workspace-1", text: "  /clear  " },
		);

		expect(response).toEqual({
			ok: true,
			summary,
			message: null,
		});
		expect(clineTaskSessionService.clearTaskSession).toHaveBeenCalledWith("__home_agent__:workspace-1");
		expect(broadcastTaskChatCleared).toHaveBeenCalledWith("workspace-1", "__home_agent__:workspace-1");
		expect(clineTaskSessionService.sendTaskSessionInput).not.toHaveBeenCalled();
		expect(clineTaskSessionService.startTaskSession).not.toHaveBeenCalled();
		// LASTPROMPT: /clear is a session-control command; it leaves the
		// previous text preview unchanged.
		expect(taskLastPromptMocks.recordTaskLastPrompt).not.toHaveBeenCalled();
	});

	it("forwards chat images through the cline service send path", async () => {
		const summary = createSummary({ agentId: "cline", pid: null });
		const clineTaskSessionService = createClineTaskSessionServiceMock();
		clineTaskSessionService.sendTaskSessionInput.mockResolvedValue(summary);
		clineTaskSessionService.listMessages.mockReturnValue([]);

		const api = createTestRuntimeApi({
			getActiveWorkspaceId: vi.fn(() => "workspace-1"),
			loadScopedRuntimeConfig: vi.fn(async () => createRuntimeConfigState()),
			setActiveRuntimeConfig: vi.fn(),
			getScopedTerminalManager: vi.fn(async () => ({}) as never),
			getScopedClineTaskSessionService: vi.fn(async () => clineTaskSessionService as never),
			resolveInteractiveShellCommand: vi.fn(),
			runCommand: vi.fn(),
		});

		const response = await api.sendTaskChatMessage(
			{ workspaceId: "workspace-1", workspacePath: "/tmp/repo" },
			{
				taskId: "task-1",
				text: "hello",
				images: [
					{
						id: "img-1",
						data: "abc123",
						mimeType: "image/png",
					},
				],
			},
		);

		expect(response.ok).toBe(true);
		expect(clineTaskSessionService.sendTaskSessionInput).toHaveBeenCalledWith("task-1", "hello", undefined, [
			{
				id: "img-1",
				data: "abc123",
				mimeType: "image/png",
			},
		]);
	});

	it("records the latest user prompt on accepted sends and preserves non-user text", async () => {
		taskLastPromptMocks.recordTaskLastPrompt.mockReset();
		taskLastPromptMocks.recordTaskLastPrompt.mockResolvedValue("recorded");
		const summary = createSummary({ agentId: "cline", pid: null });
		const clineTaskSessionService = createClineTaskSessionServiceMock();
		clineTaskSessionService.sendTaskSessionInput.mockResolvedValue(summary);

		const api = createTestRuntimeApi({
			getActiveWorkspaceId: vi.fn(() => "workspace-1"),
			loadScopedRuntimeConfig: vi.fn(async () => createRuntimeConfigState()),
			setActiveRuntimeConfig: vi.fn(),
			getScopedTerminalManager: vi.fn(async () => ({}) as never),
			getScopedClineTaskSessionService: vi.fn(async () => clineTaskSessionService as never),
			resolveInteractiveShellCommand: vi.fn(),
			runCommand: vi.fn(),
			broadcastRuntimeWorkspaceStateUpdated: vi.fn(),
		});

		const scope = { workspaceId: "workspace-1", workspacePath: "/tmp/repo" };

		// A user-authored send is accepted and recorded (trimmed by the API
		// boundary, internal text preserved).
		const accepted = await api.sendTaskChatMessage(scope, { taskId: "task-1", text: "  Fix the flaky test  " });
		expect(accepted.ok).toBe(true);
		expect(taskLastPromptMocks.recordTaskLastPrompt).toHaveBeenCalledTimes(1);
		expect(taskLastPromptMocks.recordTaskLastPrompt).toHaveBeenCalledWith(
			expect.objectContaining({
				workspaceId: "workspace-1",
				workspacePath: "/tmp/repo",
				taskId: "task-1",
				text: "Fix the flaky test",
				acceptedAt: expect.any(Number),
				broadcast: expect.any(Function),
			}),
		);

		// Automated sends (generated commit/PR instructions) never touch the preview.
		taskLastPromptMocks.recordTaskLastPrompt.mockClear();
		const automated = await api.sendTaskChatMessage(scope, {
			taskId: "task-1",
			text: "Commit the changes",
			source: "automated",
		});
		expect(automated.ok).toBe(true);
		expect(taskLastPromptMocks.recordTaskLastPrompt).not.toHaveBeenCalled();

		// Blank text is rejected by the API boundary and never recorded.
		const blank = await api.sendTaskChatMessage(scope, { taskId: "task-1", text: "   " });
		expect(blank.ok).toBe(false);
		// Image-only sends leave the previous text preview unchanged.
		const imageOnly = await api.sendTaskChatMessage(scope, {
			taskId: "task-1",
			text: "",
			images: [{ id: "img-1", data: "abc123", mimeType: "image/png" }],
		});
		expect(imageOnly.ok).toBe(true);
		expect(taskLastPromptMocks.recordTaskLastPrompt).not.toHaveBeenCalled();
	});

	it("records the user prompt after a successful persisted-session rebind", async () => {
		taskLastPromptMocks.recordTaskLastPrompt.mockReset();
		taskLastPromptMocks.recordTaskLastPrompt.mockResolvedValue("recorded");
		const summary = createSummary({ agentId: "cline", pid: null });
		const clineTaskSessionService = createClineTaskSessionServiceMock();
		// First send fails (no live session); rebind succeeds and the retry is accepted.
		clineTaskSessionService.sendTaskSessionInput.mockResolvedValueOnce(null);
		clineTaskSessionService.rebindPersistedTaskSession.mockResolvedValueOnce(summary);
		clineTaskSessionService.sendTaskSessionInput.mockResolvedValue(summary);

		const api = createTestRuntimeApi({
			getActiveWorkspaceId: vi.fn(() => "workspace-1"),
			loadScopedRuntimeConfig: vi.fn(async () => createRuntimeConfigState()),
			setActiveRuntimeConfig: vi.fn(),
			getScopedTerminalManager: vi.fn(async () => ({}) as never),
			getScopedClineTaskSessionService: vi.fn(async () => clineTaskSessionService as never),
			resolveInteractiveShellCommand: vi.fn(),
			runCommand: vi.fn(),
		});

		const response = await api.sendTaskChatMessage(
			{ workspaceId: "workspace-1", workspacePath: "/tmp/repo" },
			{ taskId: "task-1", text: "Rebind message" },
		);
		expect(response.ok).toBe(true);
		expect(clineTaskSessionService.rebindPersistedTaskSession).toHaveBeenCalledWith("task-1");
		expect(taskLastPromptMocks.recordTaskLastPrompt).toHaveBeenCalledTimes(1);
		expect(taskLastPromptMocks.recordTaskLastPrompt).toHaveBeenCalledWith(
			expect.objectContaining({
				workspaceId: "workspace-1",
				workspacePath: "/tmp/repo",
				taskId: "task-1",
				text: "Rebind message",
			}),
		);
	});

	it("hydrates persisted cline chat messages when no live in-memory session is loaded", async () => {
		const persistedMessage = {
			id: "message-persisted-1",
			role: "assistant" as const,
			content: "Recovered from SDK artifacts",
			createdAt: Date.now(),
		};
		const clineTaskSessionService = createClineTaskSessionServiceMock();
		clineTaskSessionService.getSummary.mockReturnValue(null);
		clineTaskSessionService.loadTaskSessionMessages.mockResolvedValue([persistedMessage]);

		const api = createTestRuntimeApi({
			getActiveWorkspaceId: vi.fn(() => "workspace-1"),
			loadScopedRuntimeConfig: vi.fn(async () => createRuntimeConfigState()),
			setActiveRuntimeConfig: vi.fn(),
			getScopedTerminalManager: vi.fn(async () => ({}) as never),
			getScopedClineTaskSessionService: vi.fn(async () => clineTaskSessionService as never),
			resolveInteractiveShellCommand: vi.fn(),
			runCommand: vi.fn(),
		});

		const response = await api.getTaskChatMessages(
			{ workspaceId: "workspace-1", workspacePath: "/tmp/repo" },
			{ taskId: "task-1" },
		);

		expect(response.ok).toBe(true);
		expect(response.messages).toEqual([persistedMessage]);
		expect(clineTaskSessionService.loadTaskSessionMessages).toHaveBeenCalledWith("task-1");
	});

	it("reloads a chat session through the Cline task session service", async () => {
		const summary = createSummary({ agentId: "cline", pid: null });
		const clineTaskSessionService = createClineTaskSessionServiceMock();
		clineTaskSessionService.reloadTaskSession.mockResolvedValue(summary);

		const api = createTestRuntimeApi({
			getActiveWorkspaceId: vi.fn(() => "workspace-1"),
			loadScopedRuntimeConfig: vi.fn(async () => createRuntimeConfigState()),
			setActiveRuntimeConfig: vi.fn(),
			getScopedTerminalManager: vi.fn(async () => ({}) as never),
			getScopedClineTaskSessionService: vi.fn(async () => clineTaskSessionService as never),
			resolveInteractiveShellCommand: vi.fn(),
			runCommand: vi.fn(),
		});

		const response = await api.reloadTaskChatSession(
			{ workspaceId: "workspace-1", workspacePath: "/tmp/repo" },
			{ taskId: "__home_agent__:workspace-1:cline" },
		);

		expect(response).toEqual({
			ok: true,
			summary,
		});
		expect(clineTaskSessionService.reloadTaskSession).toHaveBeenCalledWith("__home_agent__:workspace-1:cline");
	});

	it("restarts the home chat session from the saved launch config when reload cannot reuse cached config", async () => {
		const summary = createSummary({ agentId: "cline", pid: null });
		const clineTaskSessionService = createClineTaskSessionServiceMock();
		clineTaskSessionService.reloadTaskSession.mockResolvedValue(null);
		clineTaskSessionService.startTaskSession.mockResolvedValue(summary);
		setSelectedProviderSettings({
			provider: "openrouter",
			model: "openrouter/auto",
			apiKey: "sk-or-test",
			baseUrl: "https://openrouter.ai/api/v1",
			reasoning: {},
		});

		const api = createTestRuntimeApi({
			getActiveWorkspaceId: vi.fn(() => "workspace-1"),
			loadScopedRuntimeConfig: vi.fn(async () => createRuntimeConfigState()),
			setActiveRuntimeConfig: vi.fn(),
			getScopedTerminalManager: vi.fn(async () => ({}) as never),
			getScopedClineTaskSessionService: vi.fn(async () => clineTaskSessionService as never),
			resolveInteractiveShellCommand: vi.fn(),
			runCommand: vi.fn(),
		});

		const response = await api.reloadTaskChatSession(
			{ workspaceId: "workspace-1", workspacePath: "/tmp/repo" },
			{ taskId: "__home_agent__:workspace-1:cline" },
		);

		expect(response).toEqual({
			ok: true,
			summary,
		});
		expect(clineTaskSessionService.startTaskSession).toHaveBeenCalledWith({
			taskId: "__home_agent__:workspace-1:cline",
			cwd: "/tmp/repo",
			prompt: "",
			resumeFromPersistence: true,
			providerId: "openrouter",
			modelId: "openrouter/auto",
			apiKey: "sk-or-test",
			baseUrl: "https://openrouter.ai/api/v1",
			reasoningEffort: undefined,
			contextWindowTokens: 200_000,
			contextWindowSource: "fallback",
			compaction: buildClineCompactionConfig({
				launchConfig: {
					providerId: "openrouter",
					modelId: "openrouter/auto",
					apiKey: "sk-or-test",
					baseUrl: "https://openrouter.ai/api/v1",
					contextWindowTokens: 200_000,
					contextWindowSource: "fallback",
					maxTokens: null,
				},
			}),
		});
	});

	it("clears a chat session so the next message opens a new conversation", async () => {
		const summary = createSummary({ agentId: "cline", pid: null, state: "idle" });
		const clineTaskSessionService = createClineTaskSessionServiceMock();
		clineTaskSessionService.clearTaskSession.mockResolvedValue(summary);
		const broadcastTaskChatCleared = vi.fn();

		const api = createTestRuntimeApi({
			getActiveWorkspaceId: vi.fn(() => "workspace-1"),
			loadScopedRuntimeConfig: vi.fn(async () => createRuntimeConfigState()),
			setActiveRuntimeConfig: vi.fn(),
			getScopedTerminalManager: vi.fn(async () => ({}) as never),
			getScopedClineTaskSessionService: vi.fn(async () => clineTaskSessionService as never),
			resolveInteractiveShellCommand: vi.fn(),
			runCommand: vi.fn(),
			broadcastTaskChatCleared,
		});

		const response = await api.clearTaskChatSession(
			{ workspaceId: "workspace-1", workspacePath: "/tmp/repo" },
			{ taskId: "__home_agent__:workspace-1:cline" },
		);

		expect(response).toEqual({ ok: true, summary });
		expect(clineTaskSessionService.clearTaskSession).toHaveBeenCalledWith("__home_agent__:workspace-1:cline");
		expect(broadcastTaskChatCleared).toHaveBeenCalledWith("workspace-1", "__home_agent__:workspace-1:cline");
		expect(clineTaskSessionService.startTaskSession).not.toHaveBeenCalled();
	});

	it("still clears a chat session that has no in-memory entry to reset", async () => {
		const clineTaskSessionService = createClineTaskSessionServiceMock();
		clineTaskSessionService.clearTaskSession.mockResolvedValue(null);
		const broadcastTaskChatCleared = vi.fn();

		const api = createTestRuntimeApi({
			getActiveWorkspaceId: vi.fn(() => "workspace-1"),
			loadScopedRuntimeConfig: vi.fn(async () => createRuntimeConfigState()),
			setActiveRuntimeConfig: vi.fn(),
			getScopedTerminalManager: vi.fn(async () => ({}) as never),
			getScopedClineTaskSessionService: vi.fn(async () => clineTaskSessionService as never),
			resolveInteractiveShellCommand: vi.fn(),
			runCommand: vi.fn(),
			broadcastTaskChatCleared,
		});

		const response = await api.clearTaskChatSession(
			{ workspaceId: "workspace-1", workspacePath: "/tmp/repo" },
			{ taskId: "__home_agent__:workspace-1:cline" },
		);

		// `clearTaskSession` also deletes the persisted records, so a session that
		// was only live in a previous runtime process is still gone for good.
		expect(response).toEqual({ ok: true, summary: null });
		expect(broadcastTaskChatCleared).toHaveBeenCalledWith("workspace-1", "__home_agent__:workspace-1:cline");
	});

	it("rebinds persisted non-home chat sessions before retrying the first send after restart", async () => {
		const summary = createSummary({ agentId: "cline", pid: null });
		const latestMessage = {
			id: "message-rebound-1",
			role: "user" as const,
			content: "continue",
			createdAt: Date.now(),
		};
		const clineTaskSessionService = createClineTaskSessionServiceMock();
		clineTaskSessionService.sendTaskSessionInput.mockResolvedValueOnce(null).mockResolvedValueOnce(summary);
		clineTaskSessionService.rebindPersistedTaskSession.mockResolvedValue(summary);
		clineTaskSessionService.listMessages.mockReturnValue([latestMessage]);

		const api = createTestRuntimeApi({
			getActiveWorkspaceId: vi.fn(() => "workspace-1"),
			loadScopedRuntimeConfig: vi.fn(async () => createRuntimeConfigState()),
			setActiveRuntimeConfig: vi.fn(),
			getScopedTerminalManager: vi.fn(async () => ({}) as never),
			getScopedClineTaskSessionService: vi.fn(async () => clineTaskSessionService as never),
			resolveInteractiveShellCommand: vi.fn(),
			runCommand: vi.fn(),
		});

		const response = await api.sendTaskChatMessage(
			{ workspaceId: "workspace-1", workspacePath: "/tmp/repo" },
			{ taskId: "task-1", text: "continue" },
		);

		expect(response.ok).toBe(true);
		expect(clineTaskSessionService.rebindPersistedTaskSession).toHaveBeenCalledWith("task-1");
		expect(clineTaskSessionService.sendTaskSessionInput).toHaveBeenNthCalledWith(
			1,
			"task-1",
			"continue",
			undefined,
			undefined,
		);
		expect(clineTaskSessionService.sendTaskSessionInput).toHaveBeenNthCalledWith(
			2,
			"task-1",
			"continue",
			undefined,
			undefined,
		);
		expect(response.message).toEqual(latestMessage);
	});

	it("auto-starts home chat sessions when the first message is sent", async () => {
		const summary = createSummary({ agentId: "cline", pid: null });
		const latestMessage = {
			id: "message-home-1",
			role: "user" as const,
			content: "hello home",
			createdAt: Date.now(),
		};
		const terminalManager = {
			writeInput: vi.fn(),
		};
		const clineTaskSessionService = createClineTaskSessionServiceMock();
		const runtimeConfigState = createRuntimeConfigState();
		setSelectedProviderSettings({
			provider: "cline",
			auth: {
				accessToken: "seed-token",
				refreshToken: "seed-refresh",
				expiresAt: Date.now() + 3_600_000,
			},
		});
		clineTaskSessionService.sendTaskSessionInput.mockResolvedValue(null);
		clineTaskSessionService.startTaskSession.mockResolvedValue(summary);
		clineTaskSessionService.listMessages.mockReturnValue([latestMessage]);

		const api = createTestRuntimeApi({
			getActiveWorkspaceId: vi.fn(() => "workspace-1"),
			loadScopedRuntimeConfig: vi.fn(async () => runtimeConfigState),
			setActiveRuntimeConfig: vi.fn(),
			getScopedTerminalManager: vi.fn(async () => terminalManager as never),
			getScopedClineTaskSessionService: vi.fn(async () => clineTaskSessionService as never),
			resolveInteractiveShellCommand: vi.fn(),
			runCommand: vi.fn(),
		});

		const response = await api.sendTaskChatMessage(
			{ workspaceId: "workspace-1", workspacePath: "/tmp/repo" },
			{ taskId: "__home_agent__:workspace-1", text: "hello home" },
		);

		expect(response.ok).toBe(true);
		expect(clineTaskSessionService.startTaskSession).toHaveBeenCalledWith(
			expect.objectContaining({
				taskId: "__home_agent__:workspace-1",
				cwd: "/tmp/repo",
				prompt: "hello home",
				providerId: "cline",
				apiKey: "workos:oauth-access",
				// B-2.8: the home-agent auto-start entry carries the resolved
				// compaction policy (model id is catalog-resolved, so assert
				// the provider-bound summarizer instead of the full object).
				compaction: expect.objectContaining({
					enabled: true,
					summarizer: expect.objectContaining({ providerId: "cline" }),
				}),
			}),
		);
		expect(oauthMocks.getValidClineCredentials).toHaveBeenCalledWith(
			expect.objectContaining({
				access: "seed-token",
				refresh: "seed-refresh",
			}),
			expect.any(Object),
		);
		expect(response.message).toEqual(latestMessage);
	});

	it("starts home chat sessions from persisted history with current launch config", async () => {
		const summary = createSummary({ agentId: "cline", pid: null });
		const latestMessage = {
			id: "message-home-rebound-1",
			role: "user" as const,
			content: "continue home",
			createdAt: Date.now(),
		};
		const clineTaskSessionService = createClineTaskSessionServiceMock();
		clineTaskSessionService.sendTaskSessionInput.mockResolvedValueOnce(null);
		clineTaskSessionService.startTaskSession.mockResolvedValue(summary);
		clineTaskSessionService.listMessages.mockReturnValue([latestMessage]);
		setSelectedProviderSettings({
			provider: "cline",
			auth: {
				accessToken: "seed-token",
				refreshToken: "seed-refresh",
				expiresAt: Date.now() + 3_600_000,
			},
		});

		const api = createTestRuntimeApi({
			getActiveWorkspaceId: vi.fn(() => "workspace-1"),
			loadScopedRuntimeConfig: vi.fn(async () => createRuntimeConfigState()),
			setActiveRuntimeConfig: vi.fn(),
			getScopedTerminalManager: vi.fn(async () => ({}) as never),
			getScopedClineTaskSessionService: vi.fn(async () => clineTaskSessionService as never),
			resolveInteractiveShellCommand: vi.fn(),
			runCommand: vi.fn(),
		});

		const response = await api.sendTaskChatMessage(
			{ workspaceId: "workspace-1", workspacePath: "/tmp/repo" },
			{ taskId: "__home_agent__:workspace-1", text: "continue home" },
		);

		expect(response.ok).toBe(true);
		expect(clineTaskSessionService.startTaskSession).toHaveBeenCalledWith(
			expect.objectContaining({
				taskId: "__home_agent__:workspace-1",
				cwd: "/tmp/repo",
				prompt: "continue home",
				resumeFromPersistence: true,
				providerId: "cline",
				apiKey: "workos:oauth-access",
			}),
		);
		expect(clineTaskSessionService.sendTaskSessionInput).toHaveBeenCalledTimes(1);
		expect(response.message).toEqual(latestMessage);
	});

	it("home chat auto-start keeps manual API key for non-OAuth providers", async () => {
		const summary = createSummary({ agentId: "cline", pid: null });
		const terminalManager = {
			writeInput: vi.fn(),
		};
		const clineTaskSessionService = createClineTaskSessionServiceMock();
		const runtimeConfigState = createRuntimeConfigState();
		setSelectedProviderSettings({
			provider: "anthropic",
			apiKey: "anthropic-api-key",
			auth: {
				accessToken: "workos:seed-token",
				refreshToken: "seed-refresh",
				expiresAt: Date.now() + 3_600_000,
			},
		});
		clineTaskSessionService.sendTaskSessionInput.mockResolvedValue(null);
		clineTaskSessionService.startTaskSession.mockResolvedValue(summary);

		const api = createTestRuntimeApi({
			getActiveWorkspaceId: vi.fn(() => "workspace-1"),
			loadScopedRuntimeConfig: vi.fn(async () => runtimeConfigState),
			setActiveRuntimeConfig: vi.fn(),
			getScopedTerminalManager: vi.fn(async () => terminalManager as never),
			getScopedClineTaskSessionService: vi.fn(async () => clineTaskSessionService as never),
			resolveInteractiveShellCommand: vi.fn(),
			runCommand: vi.fn(),
		});

		const response = await api.sendTaskChatMessage(
			{ workspaceId: "workspace-1", workspacePath: "/tmp/repo" },
			{ taskId: "__home_agent__:workspace-1", text: "hello home" },
		);

		expect(response.ok).toBe(true);
		expect(oauthMocks.getValidClineCredentials).not.toHaveBeenCalled();
		expect(clineTaskSessionService.startTaskSession).toHaveBeenCalledWith(
			expect.objectContaining({
				providerId: "anthropic",
				apiKey: "anthropic-api-key",
			}),
		);
	});

	it("returns cline provider catalog and provider models", async () => {
		const terminalManager = {
			writeInput: vi.fn(),
		};
		const clineTaskSessionService = createClineTaskSessionServiceMock();

		const api = createTestRuntimeApi({
			getActiveWorkspaceId: vi.fn(() => "workspace-1"),
			loadScopedRuntimeConfig: vi.fn(async () => {
				return createRuntimeConfigState();
			}),
			setActiveRuntimeConfig: vi.fn(),
			getScopedTerminalManager: vi.fn(async () => terminalManager as never),
			getScopedClineTaskSessionService: vi.fn(async () => clineTaskSessionService as never),
			resolveInteractiveShellCommand: vi.fn(),
			runCommand: vi.fn(),
		});
		setSelectedProviderSettings({
			provider: "cline",
			model: "claude-sonnet-4-6",
		});

		const catalogResponse = await api.getClineProviderCatalog({
			workspaceId: "workspace-1",
			workspacePath: "/tmp/repo",
		});
		expect(catalogResponse.providers.some((provider) => provider.id === "cline")).toBe(true);
		expect(catalogResponse.providers.find((provider) => provider.id === "cline")?.enabled).toBe(true);

		const modelsResponse = await api.getClineProviderModels(
			{ workspaceId: "workspace-1", workspacePath: "/tmp/repo" },
			{ providerId: "cline" },
		);
		expect(modelsResponse.providerId).toBe("cline");
		expect(modelsResponse.models.some((model) => model.id === "claude-sonnet-4-6")).toBe(true);
	});

	it("loads provider models through the SDK local-provider resolver with saved config", async () => {
		const api = createTestRuntimeApi({
			getActiveWorkspaceId: vi.fn(() => "workspace-1"),
			loadScopedRuntimeConfig: vi.fn(async () => createRuntimeConfigState()),
			setActiveRuntimeConfig: vi.fn(),
			getScopedTerminalManager: vi.fn(async () => ({}) as never),
			getScopedClineTaskSessionService: vi.fn(async () => createClineTaskSessionServiceMock() as never),
			resolveInteractiveShellCommand: vi.fn(),
			runCommand: vi.fn(),
		});
		setSelectedProviderSettings({
			provider: "openrouter",
			model: "openrouter/auto",
			apiKey: "openrouter-key",
			baseUrl: "https://openrouter.ai/api/v1",
		});
		localProviderMocks.getLocalProviderModels.mockResolvedValue({
			providerId: "openrouter",
			models: [
				{
					id: "openrouter/free",
					name: "OpenRouter Free",
					supportsReasoning: true,
				},
			],
		});

		const response = await api.getClineProviderModels(
			{ workspaceId: "workspace-1", workspacePath: "/tmp/repo" },
			{ providerId: "openrouter" },
		);

		expect(localProviderMocks.getLocalProviderModels).toHaveBeenCalledWith(
			"openrouter",
			expect.objectContaining({
				providerId: "openrouter",
				modelId: "openrouter/auto",
				apiKey: "openrouter-key",
				baseUrl: "https://openrouter.ai/api/v1",
			}),
		);
		expect(response).toEqual({
			providerId: "openrouter",
			models: [
				{
					id: "openrouter/free",
					name: "OpenRouter Free",
					supportsReasoningEffort: true,
				},
			],
		});
	});

	it("adds refreshed live catalog models to provider model responses", async () => {
		const api = createTestRuntimeApi({
			getActiveWorkspaceId: vi.fn(() => "workspace-1"),
			loadScopedRuntimeConfig: vi.fn(async () => createRuntimeConfigState()),
			setActiveRuntimeConfig: vi.fn(),
			getScopedTerminalManager: vi.fn(async () => ({}) as never),
			getScopedClineTaskSessionService: vi.fn(async () => createClineTaskSessionServiceMock() as never),
			resolveInteractiveShellCommand: vi.fn(),
			runCommand: vi.fn(),
		});
		setSelectedProviderSettings({
			provider: "deepseek",
			model: "deepseek-chat",
			apiKey: "deepseek-key",
			baseUrl: "https://api.deepseek.com/v1",
		});
		localProviderMocks.getLocalProviderModels.mockResolvedValue({
			providerId: "deepseek",
			models: [
				{
					id: "deepseek-chat",
					name: "DeepSeek Chat",
				},
			],
		});
		llmsModelMocks.resolveProviderConfig.mockResolvedValue({
			knownModels: {
				"deepseek-v4-pro": {
					id: "deepseek-v4-pro",
					name: "DeepSeek V4 Pro",
					contextWindow: 131072,
					capabilities: ["tools", "reasoning"],
				},
			},
		});

		const response = await api.getClineProviderModels(
			{ workspaceId: "workspace-1", workspacePath: "/tmp/repo" },
			{ providerId: "deepseek" },
		);

		expect(llmsModelMocks.resolveProviderModelCatalogKeys).toHaveBeenCalledWith("deepseek");
		expect(llmsModelMocks.resolveProviderConfig).toHaveBeenCalledWith(
			"deepseek",
			expect.objectContaining({
				loadLatestOnInit: true,
				loadPrivateOnAuth: true,
				failOnError: false,
			}),
			expect.objectContaining({
				providerId: "deepseek",
				modelId: "deepseek-chat",
				apiKey: "deepseek-key",
			}),
		);
		expect(response.models).toEqual(
			expect.arrayContaining([
				expect.objectContaining({
					id: "deepseek-v4-pro",
					name: "DeepSeek V4 Pro",
					supportsReasoningEffort: true,
					contextWindow: 131072,
				}),
				expect.objectContaining({
					id: "deepseek-chat",
					name: "DeepSeek Chat",
				}),
			]),
		);
	});

	it("loads Cline provider models from the SDK catalog key mapping", async () => {
		const api = createTestRuntimeApi({
			getActiveWorkspaceId: vi.fn(() => "workspace-1"),
			loadScopedRuntimeConfig: vi.fn(async () => createRuntimeConfigState()),
			setActiveRuntimeConfig: vi.fn(),
			getScopedTerminalManager: vi.fn(async () => ({}) as never),
			getScopedClineTaskSessionService: vi.fn(async () => createClineTaskSessionServiceMock() as never),
			resolveInteractiveShellCommand: vi.fn(),
			runCommand: vi.fn(),
		});
		setSelectedProviderSettings({
			provider: "cline",
			model: "anthropic/claude-sonnet-4.6",
		});
		localProviderMocks.getLocalProviderModels.mockResolvedValue({
			providerId: "cline",
			models: [
				{
					id: "anthropic/claude-sonnet-4.6",
					name: "Claude Sonnet 4.6",
				},
			],
		});
		llmsModelMocks.resolveProviderConfig.mockImplementation((providerId: string) =>
			providerId === "openrouter"
				? Promise.resolve({
						knownModels: {
							"deepseek/deepseek-v4-flash": {
								id: "deepseek/deepseek-v4-flash",
								name: "DeepSeek V4 Flash",
								capabilities: ["tools", "reasoning"],
							},
						},
					})
				: Promise.resolve(undefined),
		);

		const response = await api.getClineProviderModels(
			{ workspaceId: "workspace-1", workspacePath: "/tmp/repo" },
			{ providerId: "cline" },
		);

		expect(llmsModelMocks.resolveProviderModelCatalogKeys).toHaveBeenCalledWith("cline");
		expect(llmsModelMocks.resolveProviderConfig).toHaveBeenCalledWith(
			"openrouter",
			expect.objectContaining({
				loadLatestOnInit: true,
			}),
			undefined,
		);
		expect(response.models.some((model) => model.id === "deepseek/deepseek-v4-flash")).toBe(true);
	});

	it("falls back to the queried provider's saved model when provider model loading fails", async () => {
		const api = createTestRuntimeApi({
			getActiveWorkspaceId: vi.fn(() => "workspace-1"),
			loadScopedRuntimeConfig: vi.fn(async () => createRuntimeConfigState()),
			setActiveRuntimeConfig: vi.fn(),
			getScopedTerminalManager: vi.fn(async () => ({}) as never),
			getScopedClineTaskSessionService: vi.fn(async () => createClineTaskSessionServiceMock() as never),
			resolveInteractiveShellCommand: vi.fn(),
			runCommand: vi.fn(),
		});
		oauthMocks.getLastUsedProviderSettings.mockReturnValue({
			provider: "anthropic",
			model: "claude-sonnet-4-6",
			apiKey: "anthropic-key",
		});
		oauthMocks.getProviderSettings.mockImplementation((providerId: string) => {
			if (providerId === "anthropic") {
				return {
					provider: "anthropic",
					model: "claude-sonnet-4-6",
					apiKey: "anthropic-key",
				};
			}
			if (providerId === "openrouter") {
				return {
					provider: "openrouter",
					model: "openrouter/free",
					apiKey: "openrouter-key",
					baseUrl: "https://openrouter.ai/api/v1",
				};
			}
			return undefined;
		});
		localProviderMocks.getLocalProviderModels.mockRejectedValue(new Error("catalog unavailable"));

		const response = await api.getClineProviderModels(
			{ workspaceId: "workspace-1", workspacePath: "/tmp/repo" },
			{ providerId: "openrouter" },
		);

		expect(response).toEqual({
			providerId: "openrouter",
			models: [
				{
					id: "openrouter/free",
					name: "openrouter/free",
				},
			],
		});
	});

	it("adds a custom OpenAI-compatible provider through the SDK-backed flow", async () => {
		const api = createTestRuntimeApi({
			getActiveWorkspaceId: vi.fn(() => "workspace-1"),
			loadScopedRuntimeConfig: vi.fn(async () => createRuntimeConfigState()),
			setActiveRuntimeConfig: vi.fn(),
			getScopedTerminalManager: vi.fn(async () => ({}) as never),
			getScopedClineTaskSessionService: vi.fn(async () => createClineTaskSessionServiceMock() as never),
			resolveInteractiveShellCommand: vi.fn(),
			runCommand: vi.fn(),
		});
		llmsModelMocks.getAllProviders.mockResolvedValue([
			{
				id: "cline",
				name: "Cline",
				defaultModelId: "claude-sonnet-4-6",
				capabilities: ["oauth"],
			},
		]);
		oauthMocks.addLocalProvider.mockImplementation(async (_manager: unknown, request: Record<string, unknown>) => {
			oauthMocks.getProviderSettings.mockImplementation((providerId: string) =>
				providerId === request.providerId
					? {
							provider: request.providerId,
							model: request.defaultModelId,
							apiKey: request.apiKey,
							baseUrl: request.baseUrl,
						}
					: undefined,
			);
			return {
				providerId: request.providerId,
				settingsPath: "/tmp/providers.json",
				modelsPath: "/tmp/models.json",
				modelsCount: 1,
			};
		});

		const response = await api.addClineProvider(
			{ workspaceId: "workspace-1", workspacePath: "/tmp/repo" },
			{
				providerId: "my-provider",
				name: "My Provider",
				baseUrl: "http://localhost:8000/v1",
				apiKey: "secret-key",
				models: ["qwen2.5-coder:32b"],
				defaultModelId: "qwen2.5-coder:32b",
				capabilities: ["tools", "streaming"],
			},
		);

		expect(response).toEqual(
			expect.objectContaining({
				providerId: "my-provider",
				modelId: "qwen2.5-coder:32b",
				baseUrl: "http://localhost:8000/v1",
				apiKeyConfigured: true,
			}),
		);
		expect(oauthMocks.addLocalProvider).toHaveBeenCalledWith(
			expect.any(Object),
			expect.objectContaining({
				providerId: "my-provider",
				name: "My Provider",
				baseUrl: "http://localhost:8000/v1",
				apiKey: "secret-key",
				models: ["qwen2.5-coder:32b"],
				defaultModelId: "qwen2.5-coder:32b",
				capabilities: ["tools", "streaming"],
			}),
		);
		expect(oauthMocks.ensureCustomProvidersLoaded).toHaveBeenCalled();
		expect(oauthMocks.saveProviderSettings).toHaveBeenCalledWith(
			expect.objectContaining({
				provider: "my-provider",
				model: "qwen2.5-coder:32b",
				apiKey: "secret-key",
				baseUrl: "http://localhost:8000/v1",
			}),
			expect.objectContaining({
				tokenSource: "manual",
				setLastUsed: true,
			}),
		);
	});

	it("returns cline account profile for cline OAuth users", async () => {
		const api = createTestRuntimeApi({
			getActiveWorkspaceId: vi.fn(() => "workspace-1"),
			loadScopedRuntimeConfig: vi.fn(async () => createRuntimeConfigState()),
			setActiveRuntimeConfig: vi.fn(),
			getScopedTerminalManager: vi.fn(async () => ({}) as never),
			getScopedClineTaskSessionService: vi.fn(async () => createClineTaskSessionServiceMock() as never),
			resolveInteractiveShellCommand: vi.fn(),
			runCommand: vi.fn(),
		});
		setSelectedProviderSettings({
			provider: "cline",
			auth: {
				accessToken: "workos:oauth-access",
				refreshToken: "oauth-refresh",
				accountId: "acct-1",
				expiresAt: 1_700_000_000_000,
			},
		});

		const response = await api.getClineAccountProfile({
			workspaceId: "workspace-1",
			workspacePath: "/tmp/repo",
		});

		expect(response.profile).toEqual({
			accountId: "acct-1",
			email: "saoud@example.com",
			displayName: "Saoud",
		});
		expect(clineAccountMocks.constructedOptions[0]?.apiBaseUrl).toBe("https://api.cline.bot");
		expect(clineAccountMocks.fetchMe).toHaveBeenCalledTimes(1);
		expect(oauthMocks.getValidClineCredentials).not.toHaveBeenCalled();
		const getAuthToken = clineAccountMocks.constructedOptions[0]?.getAuthToken;
		await expect(getAuthToken?.()).resolves.toBe("workos:oauth-access");
	});

	it("refreshes cline OAuth credentials and retries profile lookup when direct profile fetch fails", async () => {
		const api = createTestRuntimeApi({
			getActiveWorkspaceId: vi.fn(() => "workspace-1"),
			loadScopedRuntimeConfig: vi.fn(async () => createRuntimeConfigState()),
			setActiveRuntimeConfig: vi.fn(),
			getScopedTerminalManager: vi.fn(async () => ({}) as never),
			getScopedClineTaskSessionService: vi.fn(async () => createClineTaskSessionServiceMock() as never),
			resolveInteractiveShellCommand: vi.fn(),
			runCommand: vi.fn(),
		});
		clineAccountMocks.fetchMe
			.mockRejectedValueOnce(new Error("Cline account request failed with status 401"))
			.mockResolvedValueOnce({
				id: "acct-1",
				email: "saoud@example.com",
				displayName: "Saoud",
			});
		setSelectedProviderSettings({
			provider: "cline",
			auth: {
				accessToken: "workos:expired-access",
				refreshToken: "oauth-refresh",
				accountId: "acct-1",
				expiresAt: 1_700_000_000_000,
			},
		});

		const response = await api.getClineAccountProfile({
			workspaceId: "workspace-1",
			workspacePath: "/tmp/repo",
		});

		expect(response.profile).toEqual({
			accountId: "acct-1",
			email: "saoud@example.com",
			displayName: "Saoud",
		});
		expect(clineAccountMocks.fetchMe).toHaveBeenCalledTimes(2);
		expect(oauthMocks.getValidClineCredentials).toHaveBeenCalledTimes(1);
		const refreshedGetAuthToken = clineAccountMocks.constructedOptions[1]?.getAuthToken;
		await expect(refreshedGetAuthToken?.()).resolves.toBe("workos:oauth-access");
	});

	it("blocks kanban when remote config explicitly disables it", async () => {
		const api = createTestRuntimeApi({
			getActiveWorkspaceId: vi.fn(() => "workspace-1"),
			loadScopedRuntimeConfig: vi.fn(async () => createRuntimeConfigState()),
			setActiveRuntimeConfig: vi.fn(),
			getScopedTerminalManager: vi.fn(async () => ({}) as never),
			getScopedClineTaskSessionService: vi.fn(async () => createClineTaskSessionServiceMock() as never),
			resolveInteractiveShellCommand: vi.fn(),
			runCommand: vi.fn(),
		});
		setSelectedProviderSettings({
			provider: "cline",
			auth: {
				accessToken: "workos:oauth-access",
				refreshToken: "oauth-refresh",
				accountId: "acct-1",
				expiresAt: 1_700_000_000_000,
			},
		});
		clineAccountMocks.fetchRemoteConfig.mockResolvedValueOnce({
			organizationId: "org-1",
			enabled: true,
			value: JSON.stringify({
				kanbanEnabled: false,
			}),
		});

		clineAccountMocks.fetchOrganization.mockResolvedValueOnce({
			externalOrganizationId: "test",
		});

		const response = await api.getClineKanbanAccess({
			workspaceId: "workspace-1",
			workspacePath: "/tmp/repo",
		});

		expect(response.enabled).toBe(false);
		expect(clineAccountMocks.fetchRemoteConfig).toHaveBeenCalledTimes(1);
	});

	it("allows kanban when remote config fetch fails", async () => {
		const api = createTestRuntimeApi({
			getActiveWorkspaceId: vi.fn(() => "workspace-1"),
			loadScopedRuntimeConfig: vi.fn(async () => createRuntimeConfigState()),
			setActiveRuntimeConfig: vi.fn(),
			getScopedTerminalManager: vi.fn(async () => ({}) as never),
			getScopedClineTaskSessionService: vi.fn(async () => createClineTaskSessionServiceMock() as never),
			resolveInteractiveShellCommand: vi.fn(),
			runCommand: vi.fn(),
		});
		setSelectedProviderSettings({
			provider: "cline",
			auth: {
				accessToken: "workos:oauth-access",
				refreshToken: "oauth-refresh",
				accountId: "acct-1",
				expiresAt: 1_700_000_000_000,
			},
		});
		clineAccountMocks.fetchRemoteConfig
			.mockResolvedValueOnce({
				organizationId: "org-1",
				enabled: true,
				value: JSON.stringify({
					kanbanEnabled: false,
				}),
			})
			.mockRejectedValueOnce(new Error("remote config request failed"));

		clineAccountMocks.fetchOrganization.mockResolvedValueOnce({
			externalOrganizationId: "test",
		});

		const initialResponse = await api.getClineKanbanAccess({
			workspaceId: "workspace-1",
			workspacePath: "/tmp/repo",
		});
		const failedFetchResponse = await api.getClineKanbanAccess({
			workspaceId: "workspace-1",
			workspacePath: "/tmp/repo",
		});

		expect(initialResponse.enabled).toBe(false);
		expect(failedFetchResponse.enabled).toBe(true);
		expect(clineAccountMocks.fetchRemoteConfig).toHaveBeenCalledTimes(2);
	});

	it("allows kanban by default for non-cline providers", async () => {
		const api = createTestRuntimeApi({
			getActiveWorkspaceId: vi.fn(() => "workspace-1"),
			loadScopedRuntimeConfig: vi.fn(async () => createRuntimeConfigState()),
			setActiveRuntimeConfig: vi.fn(),
			getScopedTerminalManager: vi.fn(async () => ({}) as never),
			getScopedClineTaskSessionService: vi.fn(async () => createClineTaskSessionServiceMock() as never),
			resolveInteractiveShellCommand: vi.fn(),
			runCommand: vi.fn(),
		});
		setSelectedProviderSettings({
			provider: "anthropic",
			apiKey: "anthropic-api-key",
		});

		const response = await api.getClineKanbanAccess({
			workspaceId: "workspace-1",
			workspacePath: "/tmp/repo",
		});

		expect(response.enabled).toBe(true);
		expect(clineAccountMocks.fetchRemoteConfig).not.toHaveBeenCalled();
	});

	it("runs oauth login for selected provider and persists provider settings", async () => {
		const terminalManager = {
			writeInput: vi.fn(),
		};
		const clineTaskSessionService = createClineTaskSessionServiceMock();
		const bumpClineSessionContextVersion = vi.fn();

		const api = createTestRuntimeApi({
			getActiveWorkspaceId: vi.fn(() => "workspace-1"),
			loadScopedRuntimeConfig: vi.fn(async () => createRuntimeConfigState()),
			setActiveRuntimeConfig: vi.fn(),
			getScopedTerminalManager: vi.fn(async () => terminalManager as never),
			getScopedClineTaskSessionService: vi.fn(async () => clineTaskSessionService as never),
			resolveInteractiveShellCommand: vi.fn(),
			runCommand: vi.fn(),
			bumpClineSessionContextVersion,
		});

		const response = await api.runClineProviderOAuthLogin(
			{ workspaceId: "workspace-1", workspacePath: "/tmp/repo" },
			{ provider: "cline" },
		);
		expect(response.ok).toBe(true);
		expect(response.provider).toBe("cline");
		expect(response.settings).toEqual(
			expect.objectContaining({
				providerId: "cline",
				oauthProvider: "cline",
				oauthAccessTokenConfigured: true,
				oauthRefreshTokenConfigured: true,
				oauthAccountId: "acct-1",
			}),
		);
		expect(oauthMocks.saveProviderSettings).toHaveBeenCalledWith(
			expect.objectContaining({
				provider: "cline",
				auth: expect.objectContaining({
					accessToken: "workos:oauth-access",
					refreshToken: "oauth-refresh",
					accountId: "acct-1",
				}),
			}),
			expect.objectContaining({
				tokenSource: "oauth",
				setLastUsed: true,
			}),
		);
		expect(oauthMocks.loginClineOAuth).toHaveBeenCalledTimes(1);
		expect(bumpClineSessionContextVersion).toHaveBeenCalledTimes(1);
		const loginInput = oauthMocks.loginClineOAuth.mock.calls[0]?.[0] as
			| {
					callbacks?: { onManualCodeInput?: unknown };
			  }
			| undefined;
		expect(loginInput?.callbacks?.onManualCodeInput).toBeUndefined();
	});

	it("bumps cline session context when provider settings are saved", async () => {
		const bumpClineSessionContextVersion = vi.fn();
		const api = createTestRuntimeApi({
			getActiveWorkspaceId: vi.fn(() => "workspace-1"),
			loadScopedRuntimeConfig: vi.fn(async () => createRuntimeConfigState()),
			setActiveRuntimeConfig: vi.fn(),
			getScopedTerminalManager: vi.fn(async () => ({}) as never),
			getScopedClineTaskSessionService: vi.fn(async () => createClineTaskSessionServiceMock() as never),
			resolveInteractiveShellCommand: vi.fn(),
			runCommand: vi.fn(),
			bumpClineSessionContextVersion,
		});
		setSelectedProviderSettings({
			provider: "openrouter",
			model: "openrouter/auto",
			apiKey: "openrouter-key",
			baseUrl: "https://openrouter.ai/api/v1",
		});

		const response = await api.saveClineProviderSettings(
			{ workspaceId: "workspace-1", workspacePath: "/tmp/repo" },
			{
				providerId: "openrouter",
				modelId: "openrouter/free",
			},
		);

		expect(response.providerId).toBe("openrouter");
		expect(bumpClineSessionContextVersion).toHaveBeenCalledTimes(1);
	});

	it("returns Cline MCP settings", async () => {
		writeFileSync(
			mcpSettingsPath,
			JSON.stringify(
				{
					mcpServers: {
						linear: {
							type: "streamableHttp",
							url: "https://mcp.linear.app/mcp",
							disabled: false,
						},
					},
				},
				null,
				2,
			),
		);

		const api = createTestRuntimeApi({
			getActiveWorkspaceId: vi.fn(() => "workspace-1"),
			loadScopedRuntimeConfig: vi.fn(async () => createRuntimeConfigState()),
			setActiveRuntimeConfig: vi.fn(),
			getScopedTerminalManager: vi.fn(async () => ({}) as never),
			getScopedClineTaskSessionService: vi.fn(async () => createClineTaskSessionServiceMock() as never),
			resolveInteractiveShellCommand: vi.fn(),
			runCommand: vi.fn(),
		});

		const response = await api.getClineMcpSettings({
			workspaceId: "workspace-1",
			workspacePath: "/tmp/repo",
		});

		expect(response.path).toBe(mcpSettingsPath);
		expect(response.servers).toEqual([
			{
				name: "linear",
				disabled: false,
				type: "streamableHttp",
				url: "https://mcp.linear.app/mcp",
			},
		]);
	});

	it("saves Cline MCP settings", async () => {
		const bumpClineSessionContextVersion = vi.fn();
		const api = createTestRuntimeApi({
			getActiveWorkspaceId: vi.fn(() => "workspace-1"),
			loadScopedRuntimeConfig: vi.fn(async () => createRuntimeConfigState()),
			setActiveRuntimeConfig: vi.fn(),
			getScopedTerminalManager: vi.fn(async () => ({}) as never),
			getScopedClineTaskSessionService: vi.fn(async () => createClineTaskSessionServiceMock() as never),
			resolveInteractiveShellCommand: vi.fn(),
			runCommand: vi.fn(),
			bumpClineSessionContextVersion,
		});

		const response = await api.saveClineMcpSettings(
			{
				workspaceId: "workspace-1",
				workspacePath: "/tmp/repo",
			},
			{
				servers: [
					{
						name: "linear",
						disabled: false,
						type: "streamableHttp",
						url: "https://mcp.linear.app/mcp",
					},
				],
			},
		);

		expect(response.path).toBe(mcpSettingsPath);
		expect(response.servers).toEqual([
			{
				name: "linear",
				disabled: false,
				type: "streamableHttp",
				url: "https://mcp.linear.app/mcp",
			},
		]);
		expect(bumpClineSessionContextVersion).toHaveBeenCalledTimes(1);
	});

	it("returns MCP auth statuses from persisted OAuth settings", async () => {
		writeFileSync(
			mcpSettingsPath,
			JSON.stringify(
				{
					mcpServers: {
						linear: {
							type: "streamableHttp",
							url: "https://mcp.linear.app/mcp",
						},
						filesystem: {
							type: "stdio",
							command: "npx",
							args: ["-y", "@modelcontextprotocol/server-filesystem", "/tmp"],
						},
					},
				},
				null,
				2,
			),
		);
		writeFileSync(
			mcpOauthSettingsPath,
			JSON.stringify(
				{
					servers: {
						linear: {
							tokens: {
								access_token: "token-1",
								token_type: "Bearer",
							},
							lastAuthenticatedAt: 1_700_000_000_000,
						},
					},
				},
				null,
				2,
			),
		);

		const api = createTestRuntimeApi({
			getActiveWorkspaceId: vi.fn(() => "workspace-1"),
			loadScopedRuntimeConfig: vi.fn(async () => createRuntimeConfigState()),
			setActiveRuntimeConfig: vi.fn(),
			getScopedTerminalManager: vi.fn(async () => ({}) as never),
			getScopedClineTaskSessionService: vi.fn(async () => createClineTaskSessionServiceMock() as never),
			resolveInteractiveShellCommand: vi.fn(),
			runCommand: vi.fn(),
		});

		const response = await api.getClineMcpAuthStatuses({
			workspaceId: "workspace-1",
			workspacePath: "/tmp/repo",
		});

		expect(response.statuses).toEqual([
			{
				serverName: "filesystem",
				oauthSupported: false,
				oauthConfigured: false,
				lastError: null,
				lastAuthenticatedAt: null,
			},
			{
				serverName: "linear",
				oauthSupported: true,
				oauthConfigured: true,
				lastError: null,
				lastAuthenticatedAt: 1_700_000_000_000,
			},
		]);
	});

	it("rejects MCP OAuth flow for stdio servers", async () => {
		writeFileSync(
			mcpSettingsPath,
			JSON.stringify(
				{
					mcpServers: {
						filesystem: {
							type: "stdio",
							command: "npx",
							args: ["-y", "@modelcontextprotocol/server-filesystem", "/tmp"],
						},
					},
				},
				null,
				2,
			),
		);

		const api = createTestRuntimeApi({
			getActiveWorkspaceId: vi.fn(() => "workspace-1"),
			loadScopedRuntimeConfig: vi.fn(async () => createRuntimeConfigState()),
			setActiveRuntimeConfig: vi.fn(),
			getScopedTerminalManager: vi.fn(async () => ({}) as never),
			getScopedClineTaskSessionService: vi.fn(async () => createClineTaskSessionServiceMock() as never),
			resolveInteractiveShellCommand: vi.fn(),
			runCommand: vi.fn(),
		});

		await expect(
			api.runClineMcpServerOAuth(
				{
					workspaceId: "workspace-1",
					workspacePath: "/tmp/repo",
				},
				{
					serverName: "filesystem",
				},
			),
		).rejects.toThrow("does not support OAuth browser flow");
	});

	it("runs reset teardown before deleting debug state paths", async () => {
		const originalHome = process.env.HOME;
		const tempHome = `/tmp/kanban-reset-home-${Date.now()}-${Math.random().toString(16).slice(2)}`;
		process.env.HOME = tempHome;
		mkdirSync(tempHome, { recursive: true });
		const debugPaths = [
			join(tempHome, ".cline", "data"),
			join(tempHome, ".cline", "kanban"),
			join(tempHome, ".cline", "worktrees"),
		];
		for (const path of debugPaths) {
			mkdirSync(path, { recursive: true });
			writeFileSync(join(path, "marker.txt"), "present");
		}
		const prepareForStateReset = vi.fn(async () => {
			for (const path of debugPaths) {
				expect(existsSync(path)).toBe(true);
			}
		});
		const api = createTestRuntimeApi({
			getActiveWorkspaceId: vi.fn(() => "workspace-1"),
			loadScopedRuntimeConfig: vi.fn(async () => createRuntimeConfigState()),
			setActiveRuntimeConfig: vi.fn(),
			getScopedTerminalManager: vi.fn(async () => ({}) as never),
			getScopedClineTaskSessionService: vi.fn(async () => createClineTaskSessionServiceMock() as never),
			resolveInteractiveShellCommand: vi.fn(),
			runCommand: vi.fn(),
			prepareForStateReset,
		});

		try {
			const response = await api.resetAllState(null);

			expect(response.ok).toBe(true);
			expect(prepareForStateReset).toHaveBeenCalledTimes(1);
			for (const path of debugPaths) {
				expect(existsSync(path)).toBe(false);
			}
		} finally {
			if (originalHome === undefined) {
				delete process.env.HOME;
			} else {
				process.env.HOME = originalHome;
			}
			rmSync(tempHome, { recursive: true, force: true });
		}
	});

	it("aborts reset path deletion when teardown fails", async () => {
		const originalHome = process.env.HOME;
		const tempHome = `/tmp/kanban-reset-home-${Date.now()}-${Math.random().toString(16).slice(2)}`;
		process.env.HOME = tempHome;
		mkdirSync(tempHome, { recursive: true });
		const debugPaths = [
			join(tempHome, ".cline", "data"),
			join(tempHome, ".cline", "kanban"),
			join(tempHome, ".cline", "worktrees"),
		];
		for (const path of debugPaths) {
			mkdirSync(path, { recursive: true });
			writeFileSync(join(path, "marker.txt"), "present");
		}
		const api = createTestRuntimeApi({
			getActiveWorkspaceId: vi.fn(() => "workspace-1"),
			loadScopedRuntimeConfig: vi.fn(async () => createRuntimeConfigState()),
			setActiveRuntimeConfig: vi.fn(),
			getScopedTerminalManager: vi.fn(async () => ({}) as never),
			getScopedClineTaskSessionService: vi.fn(async () => createClineTaskSessionServiceMock() as never),
			resolveInteractiveShellCommand: vi.fn(),
			runCommand: vi.fn(),
			prepareForStateReset: vi.fn(async () => {
				throw new Error("teardown failed");
			}),
		});

		try {
			await expect(api.resetAllState(null)).rejects.toThrow("teardown failed");
			for (const path of debugPaths) {
				expect(existsSync(path)).toBe(true);
			}
		} finally {
			if (originalHome === undefined) {
				delete process.env.HOME;
			} else {
				process.env.HOME = originalHome;
			}
			rmSync(tempHome, { recursive: true, force: true });
		}
	});
});

describe("createRuntimeApi getFeaturebaseToken", () => {
	beforeEach(() => {
		oauthMocks.getProviderSettings.mockReset();
		oauthMocks.getLastUsedProviderSettings.mockReset();
		oauthMocks.getValidClineCredentials.mockReset();
		oauthMocks.saveProviderSettings.mockReset();
		clineAccountMocks.fetchFeaturebaseToken.mockReset();
		clineAccountMocks.constructedOptions.length = 0;
	});

	it("returns JWT from SDK method", async () => {
		const api = createTestRuntimeApi({
			getActiveWorkspaceId: vi.fn(() => "workspace-1"),
			loadScopedRuntimeConfig: vi.fn(async () => createRuntimeConfigState()),
			setActiveRuntimeConfig: vi.fn(),
			getScopedTerminalManager: vi.fn(async () => ({}) as never),
			getScopedClineTaskSessionService: vi.fn(async () => createClineTaskSessionServiceMock() as never),
			resolveInteractiveShellCommand: vi.fn(),
			runCommand: vi.fn(),
		});
		setSelectedProviderSettings({
			provider: "cline",
			auth: {
				accessToken: "workos:oauth-access",
				refreshToken: "oauth-refresh",
				accountId: "acct-1",
				expiresAt: 1_700_000_000_000,
			},
		});
		clineAccountMocks.fetchFeaturebaseToken.mockResolvedValueOnce({
			featurebaseJwt: "jwt-token-123",
		});

		const response = await api.getFeaturebaseToken({
			workspaceId: "workspace-1",
			workspacePath: "/tmp/repo",
		});

		expect(response).toEqual({ featurebaseJwt: "jwt-token-123" });
	});

	it("throws when no provider settings configured", async () => {
		const api = createTestRuntimeApi({
			getActiveWorkspaceId: vi.fn(() => "workspace-1"),
			loadScopedRuntimeConfig: vi.fn(async () => createRuntimeConfigState()),
			setActiveRuntimeConfig: vi.fn(),
			getScopedTerminalManager: vi.fn(async () => ({}) as never),
			getScopedClineTaskSessionService: vi.fn(async () => createClineTaskSessionServiceMock() as never),
			resolveInteractiveShellCommand: vi.fn(),
			runCommand: vi.fn(),
		});
		setSelectedProviderSettings(null);

		await expect(
			api.getFeaturebaseToken({
				workspaceId: "workspace-1",
				workspacePath: "/tmp/repo",
			}),
		).rejects.toThrow("Failed to fetch Featurebase token.");
	});

	it("throws when provider is not cline", async () => {
		const api = createTestRuntimeApi({
			getActiveWorkspaceId: vi.fn(() => "workspace-1"),
			loadScopedRuntimeConfig: vi.fn(async () => createRuntimeConfigState()),
			setActiveRuntimeConfig: vi.fn(),
			getScopedTerminalManager: vi.fn(async () => ({}) as never),
			getScopedClineTaskSessionService: vi.fn(async () => createClineTaskSessionServiceMock() as never),
			resolveInteractiveShellCommand: vi.fn(),
			runCommand: vi.fn(),
		});
		setSelectedProviderSettings({
			provider: "oca",
			auth: {
				accessToken: "some-token",
				refreshToken: "some-refresh",
			},
		});

		await expect(
			api.getFeaturebaseToken({
				workspaceId: "workspace-1",
				workspacePath: "/tmp/repo",
			}),
		).rejects.toThrow("Featurebase token requires a Cline provider.");
	});

	it("retries after OAuth refresh when first attempt fails", async () => {
		const api = createTestRuntimeApi({
			getActiveWorkspaceId: vi.fn(() => "workspace-1"),
			loadScopedRuntimeConfig: vi.fn(async () => createRuntimeConfigState()),
			setActiveRuntimeConfig: vi.fn(),
			getScopedTerminalManager: vi.fn(async () => ({}) as never),
			getScopedClineTaskSessionService: vi.fn(async () => createClineTaskSessionServiceMock() as never),
			resolveInteractiveShellCommand: vi.fn(),
			runCommand: vi.fn(),
		});
		setSelectedProviderSettings({
			provider: "cline",
			auth: {
				accessToken: "workos:stale-access",
				refreshToken: "oauth-refresh",
				accountId: "acct-1",
				expiresAt: 1_700_000_000_000,
			},
		});

		// First attempt fails (e.g. expired token)
		clineAccountMocks.fetchFeaturebaseToken.mockRejectedValueOnce(new Error("Unauthorized"));

		// OAuth refresh returns fresh credentials
		oauthMocks.getValidClineCredentials.mockResolvedValueOnce({
			access: "fresh-access",
			refresh: "fresh-refresh",
			expires: 1_800_000_000_000,
			accountId: "acct-1",
		});

		// Second attempt succeeds with refreshed token
		clineAccountMocks.fetchFeaturebaseToken.mockResolvedValueOnce({
			featurebaseJwt: "refreshed-jwt-456",
		});

		const response = await api.getFeaturebaseToken({
			workspaceId: "workspace-1",
			workspacePath: "/tmp/repo",
		});

		expect(response).toEqual({ featurebaseJwt: "refreshed-jwt-456" });
		expect(clineAccountMocks.fetchFeaturebaseToken).toHaveBeenCalledTimes(2);
		expect(oauthMocks.getValidClineCredentials).toHaveBeenCalledTimes(1);
	});
});

describe("createRuntimeApi update handlers", () => {
	it("delegates update status to the required dependency", async () => {
		const getUpdateStatus = vi.fn(() => ({
			currentVersion: "0.1.0",
			latestVersion: "0.2.0",
			updateAvailable: true,
			updateTiming: "startup" as const,
			installCommand: "npm install -g kanban@latest",
		}));
		const api = createTestRuntimeApi({
			getActiveWorkspaceId: vi.fn(() => "workspace-1"),
			loadScopedRuntimeConfig: vi.fn(async () => createRuntimeConfigState()),
			setActiveRuntimeConfig: vi.fn(),
			getScopedTerminalManager: vi.fn(async () => ({}) as never),
			getScopedClineTaskSessionService: vi.fn(async () => createClineTaskSessionServiceMock() as never),
			resolveInteractiveShellCommand: vi.fn(),
			runCommand: vi.fn(),
			getUpdateStatus,
		});

		await expect(api.getUpdateStatus(null)).resolves.toEqual({
			currentVersion: "0.1.0",
			latestVersion: "0.2.0",
			updateAvailable: true,
			updateTiming: "startup",
			installCommand: "npm install -g kanban@latest",
		});
		expect(getUpdateStatus).toHaveBeenCalledTimes(1);
	});

	it("delegates update execution to the required dependency", async () => {
		const runUpdateNow = vi.fn(async () => ({
			status: "updated" as const,
			currentVersion: "0.1.0",
			latestVersion: "0.2.0",
			message: "Updated Kanban to 0.2.0.",
		}));
		const api = createTestRuntimeApi({
			getActiveWorkspaceId: vi.fn(() => "workspace-1"),
			loadScopedRuntimeConfig: vi.fn(async () => createRuntimeConfigState()),
			setActiveRuntimeConfig: vi.fn(),
			getScopedTerminalManager: vi.fn(async () => ({}) as never),
			getScopedClineTaskSessionService: vi.fn(async () => createClineTaskSessionServiceMock() as never),
			resolveInteractiveShellCommand: vi.fn(),
			runCommand: vi.fn(),
			runUpdateNow,
		});

		await expect(api.runUpdateNow(null)).resolves.toEqual({
			status: "updated",
			currentVersion: "0.1.0",
			latestVersion: "0.2.0",
			message: "Updated Kanban to 0.2.0.",
		});
		expect(runUpdateNow).toHaveBeenCalledTimes(1);
	});
});

describe("Pause reconciles orphaned task sessions", () => {
	let previousHome: string | undefined;
	let previousUserProfile: string | undefined;
	let tempHome: string;
	beforeEach(() => {
		previousHome = process.env.HOME;
		previousUserProfile = process.env.USERPROFILE;
		tempHome = mkdtempSync(join(tmpdir(), "kanban-pause-home-"));
		process.env.HOME = tempHome;
		process.env.USERPROFILE = tempHome;
	});
	afterEach(() => {
		if (previousHome === undefined) delete process.env.HOME;
		else process.env.HOME = previousHome;
		if (previousUserProfile === undefined) delete process.env.USERPROFILE;
		else process.env.USERPROFILE = previousUserProfile;
		rmSync(tempHome, { recursive: true, force: true });
	});

	it.each([false, true])("repairs an orphan but never clears a real terminal process (active=%s)", async (active) => {
		const cwd = join(tempHome, "repo");
		mkdirSync(cwd);
		execFileSync("git", ["init", "-b", "main"], { cwd, env: createGitTestEnv(), stdio: "ignore" });
		const old = createSummary({ agentId: "cline", pid: null, startedAt: 100, updatedAt: 110 });
		const initial = await workspaceState.loadWorkspaceState(cwd);
		const context = await workspaceState.loadWorkspaceContext(cwd);
		await workspaceState.saveWorkspaceState(cwd, {
			board: initial.board,
			sessions: { "task-1": old },
			expectedRevision: initial.revision,
		});
		const terminal = { listSummaries: () => [old], hasActiveProcess: () => active };
		const service = createClineTaskSessionServiceMock();
		const broadcast = vi.fn();
		const api = createTestRuntimeApi({
			getActiveWorkspaceId: () => context.workspaceId,
			loadScopedRuntimeConfig: async () => createRuntimeConfigState(),
			setActiveRuntimeConfig: vi.fn(),
			getScopedTerminalManager: async () => terminal as never,
			getScopedClineTaskSessionService: async () => service as never,
			resolveInteractiveShellCommand: vi.fn(),
			runCommand: vi.fn(),
			broadcastRuntimeWorkspaceStateUpdated: broadcast,
		});
		const scope = { workspaceId: context.workspaceId, workspacePath: cwd };
		const response = await api.cancelTaskChatTurn(scope, { taskId: "task-1" });
		const saved = (await workspaceState.loadWorkspaceState(cwd)).sessions["task-1"];
		if (active) {
			expect(response.ok).toBe(false);
			expect(saved).toEqual(old);
			expect(broadcast).not.toHaveBeenCalled();
		} else {
			expect(response.ok).toBe(true);
			expect(response.summary).toMatchObject({ state: "interrupted", reviewReason: "interrupted" });
			expect(saved).toEqual(response.summary);
			expect(saved?.workspacePath).toBe(old.workspacePath);
			expect(broadcast).toHaveBeenCalledWith(scope.workspaceId, cwd);
			const repeated = await api.cancelTaskChatTurn(scope, { taskId: "task-1" });
			expect(repeated.ok).toBe(true);
			expect(repeated.summary).toEqual(response.summary);
		}
	});
});

describe("createRuntimeApi getTaskPhases (B-10.1)", () => {
	let previousHome: string | undefined;
	let previousUserProfile: string | undefined;
	let tempHome: string;

	beforeEach(() => {
		previousHome = process.env.HOME;
		previousUserProfile = process.env.USERPROFILE;
		tempHome = mkdtempSync(join(tmpdir(), "kanban-task-phases-home-"));
		process.env.HOME = tempHome;
		process.env.USERPROFILE = tempHome;
	});

	afterEach(() => {
		if (previousHome === undefined) {
			delete process.env.HOME;
		} else {
			process.env.HOME = previousHome;
		}
		if (previousUserProfile === undefined) {
			delete process.env.USERPROFILE;
		} else {
			process.env.USERPROFILE = previousUserProfile;
		}
		rmSync(tempHome, { recursive: true, force: true });
	});

	it("treats a terminal-agent session as active only while its process is alive", async () => {
		const summaries: Record<string, RuntimeTaskSessionSummary> = {
			"task-live": createSummary({ taskId: "task-live", state: "running" }),
			"task-hydrated": createSummary({ taskId: "task-hydrated", state: "running" }),
			"task-awaiting": createSummary({ taskId: "task-awaiting", state: "awaiting_review" }),
		};
		const terminalManager = {
			getSummary: vi.fn((taskId: string) => summaries[taskId] ?? null),
			hasActiveProcess: vi.fn((taskId: string) => taskId === "task-live" || taskId === "task-awaiting"),
		};
		const clineTaskSessionService = createClineTaskSessionServiceMock();
		const api = createTestRuntimeApi({
			getActiveWorkspaceId: vi.fn(() => "workspace-1"),
			loadScopedRuntimeConfig: vi.fn(async () => createRuntimeConfigState()),
			setActiveRuntimeConfig: vi.fn(),
			getScopedTerminalManager: vi.fn(async () => terminalManager as never),
			getScopedClineTaskSessionService: vi.fn(async () => clineTaskSessionService as never),
			resolveInteractiveShellCommand: vi.fn(),
			runCommand: vi.fn(),
		});

		const response = await api.getTaskPhases(
			{ workspaceId: "workspace-1", workspacePath: "/tmp/repo" },
			{ taskIds: ["task-live", "task-hydrated", "task-awaiting", "task-none"] },
		);

		expect(response.ok).toBe(true);
		expect(response.phases["task-live"]?.phase).toBe("implementing");
		expect(response.phases["task-hydrated"]?.phase).toBe("idle");
		expect(response.phases["task-awaiting"]?.phase).toBe("idle");
		expect(response.phases["task-none"]?.phase).toBe("idle");
	});
});

describe("return queued task to Backlog", () => {
	afterEach(() => vi.restoreAllMocks());
	it.each([true, false])("updates persisted board only after a safe reset succeeds=%s", async (success) => {
		const state: RuntimeWorkspaceStateResponse = {
			repoPath: "/tmp/repo",
			statePath: "/tmp/state",
			revision: 1,
			git: { currentBranch: "main", defaultBranch: "main", branches: ["main"] },
			board: {
				dependencies: [],
				columns: [
					{ id: "backlog", title: "Backlog", cards: [] },
					{
						id: "in_progress",
						title: "In Progress",
						cards: [
							{
								id: "task-1",
								title: "Queued",
								prompt: "work",
								lastPrompt: "Latest user prompt",
								lastPromptAt: 42,
								startInPlanMode: false,
								baseRef: "main",
								createdAt: 1,
								updatedAt: 1,
							},
						],
					},
				],
			},
			sessions: { "task-1": createSummary() },
		};
		vi.spyOn(workspaceState, "loadWorkspaceBoardById").mockResolvedValue(state.board);
		const mutate = vi.spyOn(workspaceState, "mutateWorkspaceState").mockImplementation(async (_cwd, apply) => {
			const result = apply(state);
			state.board = result.board;
			state.sessions = result.sessions ?? state.sessions;
			return { value: result.value, state, saved: true };
		});
		const reset = vi.spyOn(queuedReset, "resetUnstartedQueuedWorktree").mockImplementation(async ({ withdraw }) => {
			if (!success) throw new Error("Task has prior work");
			expect(await withdraw()).toBe(true);
		});
		const saveDispatch = vi.spyOn(dispatchRecords, "writeTaskDispatchRecord").mockResolvedValue();
		const clear = vi.fn();
		const service = {
			...createClineTaskSessionServiceMock(),
			resetUnstartedQueuedTask: vi.fn(
				async (_id: string, apply: (withdraw: () => Promise<boolean>) => Promise<void>) => apply(async () => true),
			),
		};
		const api = createTestRuntimeApi({
			getActiveWorkspaceId: () => "workspace-1",
			loadScopedRuntimeConfig: async () => createRuntimeConfigState(),
			setActiveRuntimeConfig: vi.fn(),
			getScopedTerminalManager: async () => ({ getSummary: () => null }) as never,
			getScopedClineTaskSessionService: async () => service as never,
			resolveInteractiveShellCommand: vi.fn(),
			runCommand: vi.fn(),
			broadcastTaskChatCleared: clear,
		});
		const response = await api.returnQueuedTaskToBacklog(
			{ workspaceId: "workspace-1", workspacePath: "/tmp/repo" },
			{ taskId: "task-1" },
		);
		expect(response.ok).toBe(success);
		expect(reset).toHaveBeenCalledTimes(1);
		if (success) {
			expect(mutate).toHaveBeenCalledTimes(1);
			expect(state.board.columns[0]?.cards[0]?.id).toBe("task-1");
			// LASTPROMPT: an explicit reset to Backlog clears the
			// conversation, so the preview returns to the original prompt.
			expect(state.board.columns[0]?.cards[0]?.lastPrompt).toBeUndefined();
			expect(state.board.columns[0]?.cards[0]?.lastPromptAt).toBeUndefined();
			expect(state.sessions["task-1"]).toBeUndefined();
			expect(saveDispatch).toHaveBeenCalledWith(
				expect.objectContaining({ manuallyDeferred: true, status: "blocked" }),
			);
			expect(clear).toHaveBeenCalledWith("workspace-1", "task-1");
		} else {
			expect(mutate).not.toHaveBeenCalled();
			expect(saveDispatch).not.toHaveBeenCalled();
			expect(state.sessions["task-1"]).toBeDefined();
		}
	});
});

// DIAG-3: full-fidelity diagnostics export plan assembly for the GET download
// route. The method is read-only — it returns the schemaVersion 3 plan and
// writes nothing; the route streams it to the response (covered in
// test/runtime/server/task-diagnostics-download.test.ts).
describe("createRuntimeApi buildTaskDiagnosticsExportPlan (DIAG-3)", () => {
	let previousHome: string | undefined;
	let previousUserProfile: string | undefined;
	let tempHome: string;
	beforeEach(() => {
		// gatherTaskDiagnosticsCore reads dispatch records, delivery receipts,
		// and preservation state under os.homedir(); isolate from the
		// developer's real ~/.cline so leftover records cannot change these
		// assertions (AGENTS.md).
		previousHome = process.env.HOME;
		previousUserProfile = process.env.USERPROFILE;
		tempHome = mkdtempSync(join(tmpdir(), "kanban-diag3-plan-home-"));
		process.env.HOME = tempHome;
		process.env.USERPROFILE = tempHome;
	});
	afterEach(() => {
		if (previousHome === undefined) delete process.env.HOME;
		else process.env.HOME = previousHome;
		if (previousUserProfile === undefined) delete process.env.USERPROFILE;
		else process.env.USERPROFILE = previousUserProfile;
		rmSync(tempHome, { recursive: true, force: true });
		vi.restoreAllMocks();
	});

	function createExportBoard(): RuntimeBoardData {
		return {
			dependencies: [],
			columns: [
				{ id: "backlog", title: "Backlog", cards: [] },
				{
					id: "review",
					title: "Review",
					cards: [
						{
							id: "task-1",
							title: "Add billing export for ACME",
							prompt: "Add billing export for ACME",
							startInPlanMode: false,
							baseRef: "main",
							createdAt: 1,
							updatedAt: 1,
						},
					],
				},
			],
		};
	}

	function createTaskExportSnapshot(kind: "task" | "review", sessionId: string) {
		return {
			kind,
			taskId: kind === "review" ? "task-1::review" : "task-1",
			capturedAt: 1760246400000,
			enumerationErrors: [],
			listingTruncated: false,
			segments: [
				{
					header: {
						sessionId,
						kind,
						source: "core",
						status: "completed",
						startedAt: "2026-10-12T09:00:00.000Z",
						endedAt: "2026-10-12T09:30:00.000Z",
						updatedAt: "2026-10-12T09:30:00.000Z",
						provider: "anthropic",
						model: "claude-sonnet-4.6",
						cwd: "/tmp/worktree",
						workspaceRoot: "/tmp/worktree",
						exitCode: 0,
					},
					artifactTaskId: kind === "review" ? "task-1::review" : "task-1",
					launchConfig: {
						mode: "act",
						systemPrompt: "",
						reasoningEffort: null,
						sdkVersion: null,
						guidanceVersion: null,
					},
					transcript: { status: "complete", reason: null },
					messages: [
						{
							role: kind === "review" ? "user" : "assistant",
							content: kind === "review" ? "Review ACME billing export" : "ACME billing export implemented",
							sessionId,
						},
					],
					liveTail: null,
					readError: null,
					toolOrigins: [],
					editorCallEvidence: emptyTaskEditorCallEvidence(),
				},
			],
		};
	}

	function createExportApi(
		getTaskExportSnapshot: (scope: unknown, taskId: string) => Promise<unknown>,
		evidence: {
			cline?: RuntimeTaskSessionSummary;
			terminal?: RuntimeTaskSessionSummary;
			comments?: RuntimeTaskPrTrackingStateResponse;
		} = {},
	) {
		return createTestRuntimeApi({
			getActiveWorkspaceId: () => "workspace-1",
			loadScopedRuntimeConfig: async () => createRuntimeConfigState(),
			setActiveRuntimeConfig: vi.fn(),
			getScopedTerminalManager: async () =>
				({ getSummary: () => evidence.terminal ?? null, hasActiveProcess: () => false }) as never,
			getScopedClineTaskSessionService: async () =>
				({ ...createClineTaskSessionServiceMock(), getSummary: () => evidence.cline ?? null }) as never,
			getPrCommentAutomationService: () =>
				({ getTaskPrTrackingState: async () => evidence.comments ?? null }) as never,
			resolveInteractiveShellCommand: vi.fn(),
			runCommand: vi.fn(),
			getTaskExportSnapshot: getTaskExportSnapshot as never,
		});
	}

	type PlanBundle = {
		schemaVersion: number;
		completeness: { status: string; reasons: string[]; warnings: string[] };
		diagnostics: RuntimeTaskDiagnosticsResponse;
		taskPrompt: string | null;
		sessions: Array<{
			kind: string;
			taskId: string;
			segments: Array<{ messages: Array<{ content: unknown }> }>;
		}>;
	};

	it("returns a schemaVersion 3 plan with both session groups and unredacted content", async () => {
		vi.spyOn(workspaceState, "loadWorkspaceBoardById").mockResolvedValue(createExportBoard());
		const api = createExportApi(async () => ({
			taskSnapshot: createTaskExportSnapshot("task", "task-1-1000-abc12345"),
			reviewSnapshot: createTaskExportSnapshot("review", "task-1-1001-def67890"),
		}));
		const plan: PlanBundle = await api.buildTaskDiagnosticsExportPlan(
			{ workspaceId: "workspace-1", workspacePath: "/tmp/repo" },
			"task-1",
		);
		expect(plan.schemaVersion).toBe(3);
		expect(plan.diagnostics.ok).toBe(true);
		expect(plan.diagnostics.task?.title).toBe("Add billing export for ACME");
		expect(plan.taskPrompt).toBe("Add billing export for ACME");
		expect(plan.sessions.map((session) => session.kind)).toEqual(["task", "review"]);
		expect(plan.sessions[0]?.taskId).toBe("task-1");
		expect(plan.sessions[1]?.taskId).toBe("task-1::review");
		expect(plan.sessions[0]?.segments[0]?.messages[0]?.content).toBe("ACME billing export implemented");
		expect(plan.sessions[1]?.segments[0]?.messages[0]?.content).toBe("Review ACME billing export");
		expect(plan.completeness.status).toBe("complete");
	});

	it("still returns operational diagnostics when no session is recorded", async () => {
		vi.spyOn(workspaceState, "loadWorkspaceBoardById").mockResolvedValue(createExportBoard());
		const api = createExportApi(async () => ({ taskSnapshot: null, reviewSnapshot: null }));
		const plan: PlanBundle = await api.buildTaskDiagnosticsExportPlan(
			{ workspaceId: "workspace-1", workspacePath: "/tmp/repo" },
			"task-1",
		);
		expect(plan.schemaVersion).toBe(3);
		expect(plan.diagnostics.ok).toBe(true);
		expect(plan.diagnostics.task?.id).toBe("task-1");
		expect(plan.sessions).toEqual([]);
		expect(plan.completeness.status).toBe("unavailable");
		expect(plan.completeness.reasons).toContain("no Cline session transcript is recorded for this task");
	});

	it("exports both raw session sources and the durable PR wait reason without starting a turn", async () => {
		vi.spyOn(workspaceState, "loadWorkspaceBoardById").mockResolvedValue(createExportBoard());
		const comments: RuntimeTaskPrTrackingStateResponse = {
			ok: true,
			state: {
				enabled: true,
				supported: true,
				pr: null,
				pendingCount: 16,
				pendingDeadline: 100,
				dispatch: null,
				blocker: null,
				resumable: false,
				resumeRequiresAcknowledgment: false,
				dispatchHold: {
					kind: "writer_active",
					message: "Waiting for the task agent.",
					since: 100,
					lastCheckedAt: 200,
					retryAt: 300,
				},
			},
		};
		const evidence = {
			cline: createSummary({ agentId: "cline", state: "awaiting_review" }),
			terminal: createSummary({ agentId: "cline", state: "running" }),
			comments,
		};
		const api = createExportApi(async () => ({ taskSnapshot: null, reviewSnapshot: null }), evidence);
		const scope = { workspaceId: "workspace-1", workspacePath: "/tmp/repo" };
		const plan: PlanBundle = await api.buildTaskDiagnosticsExportPlan(scope, "task-1");
		expect(plan.diagnostics.session.writerActivity).toEqual({
			clineSummary: evidence.cline,
			terminalSummary: evidence.terminal,
			terminalHasActiveProcess: false,
			writerActive: false,
		});
		expect(plan.diagnostics.prCommentHandling).toEqual(comments);
		expect(plan.diagnostics.session.summary?.state).toBe("awaiting_review");
		const diagnostics = await api.getTaskDiagnostics(scope, { taskId: "task-1" });
		expect(diagnostics.session.writerActivity?.terminalSummary?.state).toBe("running");
		expect(diagnostics.prCommentHandling?.state.dispatchHold?.since).toBe(100);
	});

	it("carries a review snapshot read failure as an explicit completeness gap", async () => {
		vi.spyOn(workspaceState, "loadWorkspaceBoardById").mockResolvedValue(createExportBoard());
		const api = createExportApi(async () => ({
			taskSnapshot: createTaskExportSnapshot("task", "task-1-1000-abc12345"),
			taskSnapshotError: null,
			reviewSnapshot: null,
			reviewSnapshotError: "session host unavailable",
		}));
		const plan: PlanBundle = await api.buildTaskDiagnosticsExportPlan(
			{ workspaceId: "workspace-1", workspacePath: "/tmp/repo" },
			"task-1",
		);
		expect(plan.diagnostics.ok).toBe(true);
		expect(plan.sessions.map((session) => session.kind)).toEqual(["task"]);
		expect(plan.completeness.status).toBe("partial");
		expect(plan.completeness.reasons).toContain("session class review snapshot failed: session host unavailable");
	});

	it("degrades to an unavailable transcript when snapshot building fails", async () => {
		vi.spyOn(workspaceState, "loadWorkspaceBoardById").mockResolvedValue(createExportBoard());
		const api = createExportApi(async () => {
			throw new Error("session host unavailable");
		});
		const plan: PlanBundle = await api.buildTaskDiagnosticsExportPlan(
			{ workspaceId: "workspace-1", workspacePath: "/tmp/repo" },
			"task-1",
		);
		expect(plan.diagnostics.ok).toBe(true);
		expect(plan.sessions).toEqual([]);
		expect(plan.completeness.status).toBe("unavailable");
		expect(plan.completeness.reasons).toContain("session class task snapshot failed: session host unavailable");
	});
});

describe("createRuntimeApi getTaskQualitySummary (DIAG-PANEL)", () => {
	const scope = {
		workspaceId: "workspace-1",
		workspacePath: "/tmp/repo",
	};

	type SnapshotSource = {
		taskSnapshot: unknown;
		taskSnapshotError: string | null;
		reviewSnapshot: unknown;
		reviewSnapshotError: string | null;
	};

	function createQualitySnapshot(kind: "task" | "review", sessionId: string) {
		return {
			kind,
			taskId: kind === "review" ? "task-1::review" : "task-1",
			capturedAt: 1760246400000,
			enumerationErrors: [],
			listingTruncated: false,
			segments: [
				{
					header: {
						sessionId,
						kind,
						source: "core",
						status: "completed",
						startedAt: "2026-10-12T09:00:00.000Z",
						endedAt: "2026-10-12T09:30:00.000Z",
						updatedAt: "2026-10-12T09:30:00.000Z",
						provider: "anthropic",
						model: "claude-sonnet-4.6",
						cwd: "/tmp/worktree",
						workspaceRoot: "/tmp/worktree",
						exitCode: 0,
					},
					artifactTaskId: kind === "review" ? "task-1::review" : "task-1",
					launchConfig: {
						mode: "act",
						systemPrompt: "",
						reasoningEffort: null,
						sdkVersion: null,
						guidanceVersion: null,
					},
					transcript: { status: "complete", reason: null },
					messages: [
						{
							role: "assistant",
							content: "Done.",
							ts: 1760246400001,
							metrics: { inputTokens: 100, outputTokens: 25, cacheReadTokens: 0, cacheWriteTokens: 0 },
							sessionId,
						},
					],
					liveTail: null,
					readError: null,
					toolOrigins: [],
					editorCallEvidence: emptyTaskEditorCallEvidence(),
				},
			],
		};
	}

	function createQualityApi(snapshotSource: (scope: unknown, taskId: string) => Promise<SnapshotSource>) {
		return createTestRuntimeApi({
			getActiveWorkspaceId: () => "workspace-1",
			loadScopedRuntimeConfig: async () => createRuntimeConfigState(),
			setActiveRuntimeConfig: vi.fn(),
			getScopedTerminalManager: async () => ({ getSummary: () => null, hasActiveProcess: () => false }) as never,
			getScopedClineTaskSessionService: async () => createClineTaskSessionServiceMock() as never,
			resolveInteractiveShellCommand: vi.fn(),
			runCommand: vi.fn(),
			getTaskExportSnapshot: snapshotSource as never,
		});
	}

	it("summarizes only the requested task's snapshots (target-only, no board read)", async () => {
		const snapshotSource = vi.fn(
			async (_scope: unknown, taskId: string): Promise<SnapshotSource> => ({
				taskSnapshot: taskId === "task-1" ? createQualitySnapshot("task", "s-task") : null,
				taskSnapshotError: null,
				reviewSnapshot: taskId === "task-1" ? createQualitySnapshot("review", "s-review") : null,
				reviewSnapshotError: null,
			}),
		);
		const api = createQualityApi(snapshotSource);
		const response = await api.getTaskQualitySummary(scope, { taskId: "task-1" });
		expect(snapshotSource).toHaveBeenCalledTimes(1);
		expect(snapshotSource).toHaveBeenCalledWith(scope, "task-1");
		expect(response.ok).toBe(true);
		expect(response.taskId).toBe("task-1");
		expect(response.coverage.status).toBe("complete");
		expect(response.sessionCounts).toEqual({ working: 1, review: 1, verificationRepair: 0, distinctSessions: 2 });
		expect(response.usage.outputTokens).toEqual({ total: 25, coverage: 1 });
		expect(response.sourceWarning).toBeNull();
	});

	it("shares one in-flight analysis for identical requests and isolates by workspace", async () => {
		const snapshotSource = vi.fn(
			async (_scope: unknown, _taskId: string): Promise<SnapshotSource> => ({
				taskSnapshot: createQualitySnapshot("task", "s-task"),
				taskSnapshotError: null,
				reviewSnapshot: null,
				reviewSnapshotError: null,
			}),
		);
		const api = createQualityApi(snapshotSource);
		const first = api.getTaskQualitySummary(scope, { taskId: "task-1" });
		const second = api.getTaskQualitySummary(scope, { taskId: "task-1" });
		expect(second).toBe(first);
		// A different workspace scope is a different request even for the same task.
		const other = api.getTaskQualitySummary(
			{ workspaceId: "workspace-2", workspacePath: "/tmp/other" },
			{ taskId: "task-1" },
		);
		const [firstResponse, otherResponse] = await Promise.all([first, other]);
		expect(snapshotSource).toHaveBeenCalledTimes(2);
		expect(snapshotSource.mock.calls[0]).toEqual([scope, "task-1"]);
		expect(snapshotSource.mock.calls[1]).toEqual([
			{ workspaceId: "workspace-2", workspacePath: "/tmp/other" },
			"task-1",
		]);
		expect(firstResponse.taskId).toBe("task-1");
		expect(otherResponse.taskId).toBe("task-1");
	});

	it("serializes different tasks within one workspace", async () => {
		const order: string[] = [];
		let releaseFirst: () => void = () => {};
		const firstGate = new Promise<void>((resolve) => {
			releaseFirst = resolve;
		});
		const snapshotSource = vi.fn(async (_scope: unknown, taskId: string): Promise<SnapshotSource> => {
			order.push(taskId);
			if (taskId === "task-1") {
				await firstGate;
			}
			return { taskSnapshot: null, taskSnapshotError: null, reviewSnapshot: null, reviewSnapshotError: null };
		});
		const api = createQualityApi(snapshotSource);
		const first = api.getTaskQualitySummary(scope, { taskId: "task-1" });
		const second = api.getTaskQualitySummary(scope, { taskId: "task-2" });
		// Let the first analysis start (the chain defers execution to a microtask).
		await new Promise((resolve) => setTimeout(resolve, 0));
		// The second analysis waits for the first (bounded concurrency).
		expect(order).toEqual(["task-1"]);
		releaseFirst();
		const [_firstResponse, secondResponse] = await Promise.all([first, second]);
		expect(order).toEqual(["task-1", "task-2"]);
		expect(secondResponse.taskId).toBe("task-2");
	});

	it("carries a snapshot failure as explicit unavailable coverage, not a crash", async () => {
		const api = createQualityApi(async () => {
			throw new Error("session host unavailable");
		});
		const response = await api.getTaskQualitySummary(scope, { taskId: "task-1" });
		expect(response.ok).toBe(true);
		expect(response.coverage.status).toBe("unavailable");
		expect(response.coverage.reasons).toEqual([
			"session class task snapshot failed: session host unavailable",
			"session class review snapshot failed: session host unavailable",
			"no Cline session transcript is recorded for this task",
		]);
	});

	it("keeps terminal session availability separate from native transcript coverage", async () => {
		const terminalSummary = createSummary({ agentId: "codex" });
		const api = createTestRuntimeApi({
			getActiveWorkspaceId: () => "workspace-1",
			loadScopedRuntimeConfig: async () => createRuntimeConfigState(),
			setActiveRuntimeConfig: vi.fn(),
			getScopedTerminalManager: async () =>
				({
					getSummary: (taskId: string) => (taskId === "task-1" ? terminalSummary : null),
					hasActiveProcess: () => false,
				}) as never,
			getScopedClineTaskSessionService: async () => createClineTaskSessionServiceMock() as never,
			resolveInteractiveShellCommand: vi.fn(),
			runCommand: vi.fn(),
			getTaskExportSnapshot: (async (): Promise<SnapshotSource> => ({
				taskSnapshot: createQualitySnapshot("task", "s-task"),
				taskSnapshotError: null,
				reviewSnapshot: null,
				reviewSnapshotError: null,
			})) as never,
		});
		const response = await api.getTaskQualitySummary(scope, { taskId: "task-1" });
		expect(response.ok).toBe(true);
		expect(response.coverage.status).toBe("partial");
		expect(response.sessionSource).toBe("terminal");
		expect(response.terminalSummaryAvailable).toBe(true);
		expect(response.sourceWarning).toContain("terminal agent session");
		// The recorded native totals survive alongside the terminal warning.
		expect(response.responses.assistantResponses).toBe(1);
	});
});

describe("createRuntimeApi loadConfig", () => {
	it("returns the awaited config fields", async () => {
		agentRegistryMocks.buildRuntimeConfigResponse.mockReturnValue({
			selectedAgentId: "claude",
			commitPromptTemplate: "commit",
		});
		const api = createTestRuntimeApi({
			getActiveWorkspaceId: vi.fn(() => "workspace-1"),
			loadScopedRuntimeConfig: vi.fn(async () => createRuntimeConfigState()),
			setActiveRuntimeConfig: vi.fn(),
			getScopedTerminalManager: vi.fn(async () => ({}) as never),
			getScopedClineTaskSessionService: vi.fn(async () => createClineTaskSessionServiceMock() as never),
			resolveInteractiveShellCommand: vi.fn(),
			runCommand: vi.fn(),
		});

		const response = await api.loadConfig({ workspaceId: "workspace-1", workspacePath: "/tmp/repo" });

		// Regression: a dropped `await` spread a Promise, so the response lost
		// every config field.
		expect(response.selectedAgentId).toBe("claude");
		expect(response.commitPromptTemplate).toBe("commit");
	});
});

describe("createRuntimeApi sendTaskChatMessage input validation", () => {
	it("returns ok:false for invalid input instead of throwing", async () => {
		const api = createTestRuntimeApi({
			getActiveWorkspaceId: vi.fn(() => "workspace-1"),
			loadScopedRuntimeConfig: vi.fn(async () => createRuntimeConfigState()),
			setActiveRuntimeConfig: vi.fn(),
			getScopedTerminalManager: vi.fn(async () => ({}) as never),
			getScopedClineTaskSessionService: vi.fn(async () => createClineTaskSessionServiceMock() as never),
			resolveInteractiveShellCommand: vi.fn(),
			runCommand: vi.fn(),
		});

		const response = await api.sendTaskChatMessage({ workspaceId: "workspace-1", workspacePath: "/tmp/repo" }, {
			taskId: "",
			text: "",
		} as never);

		expect(response.ok).toBe(false);
		expect(response.summary).toBeNull();
		expect(typeof response.error).toBe("string");
	});
});

// AA-UNSUPPORTED: the runtime, not the browser, is authoritative about whether a
// launch can run at all — and a refusal has to arrive before the start has
// created anything. The original failure left a task in In Progress with a clean
// worktree, no session, no dispatch record and no error anywhere: the plan-mode
// request was only refused deep inside the adapter, after the worktree existed.
describe("createRuntimeApi launch guard (AA-UNSUPPORTED)", () => {
	const originalHome = process.env.HOME;
	const originalUserProfile = process.env.USERPROFILE;
	let homePath = "";

	beforeEach(() => {
		// The recovery evidence is read from the runtime home (dispatch records,
		// delivery receipts, stored patches), so a run must not touch the real one.
		homePath = mkdtempSync(join(tmpdir(), "kanban-launch-guard-"));
		process.env.HOME = homePath;
		process.env.USERPROFILE = homePath;
		agentRegistryMocks.resolveAgentCommand.mockReset();
		agentRegistryMocks.describeUnrunnableAgent.mockReturnValue(null);
		taskWorktreeMocks.taskWorktreeExists.mockReset();
		taskWorktreeMocks.taskWorktreeExists.mockResolvedValue(true);
		taskWorktreeMocks.resolveTaskCwd.mockReset();
		taskWorktreeMocks.prepareInitialTaskWorktree.mockReset();
		taskWorktreeMocks.prepareInitialTaskWorktree.mockResolvedValue({
			ok: true,
			path: "/tmp/prepared-worktree",
			initialStart: null,
		});
		taskWorktreeMocks.getTaskPreservationInfo.mockReset();
		taskWorktreeMocks.getTaskPreservationInfo.mockResolvedValue({
			ok: true,
			worktreeExists: false,
			worktreePath: "/tmp/worktree",
			headCommit: null,
			dirty: false,
			changedFiles: [],
			commitsAheadOfBase: 0,
			preservation: null,
		});
		turnCheckpointMocks.captureTaskTurnCheckpoint.mockReset();
		turnCheckpointMocks.captureTaskTurnCheckpoint.mockResolvedValue(null);
		initialStartMocks.readTaskInitialStartRecord.mockReset();
		initialStartMocks.readTaskInitialStartRecord.mockResolvedValue(null);
	});

	afterEach(() => {
		if (originalHome === undefined) {
			delete process.env.HOME;
		} else {
			process.env.HOME = originalHome;
		}
		if (originalUserProfile === undefined) {
			delete process.env.USERPROFILE;
		} else {
			process.env.USERPROFILE = originalUserProfile;
		}
		rmSync(homePath, { recursive: true, force: true });
		vi.restoreAllMocks();
	});

	function createPiTerminalManager(summary: RuntimeTaskSessionSummary | null = null) {
		return {
			getSummary: vi.fn(() => summary),
			hasActiveProcess: vi.fn(() => false),
			onSummary: vi.fn(() => () => {}),
			recordModelCapacityWait: vi.fn(() => createSummary({ agentId: "pi", state: "idle", pid: null })),
			settleModelCapacityWait: vi.fn(),
			stopTaskSession: vi.fn(),
			applyTurnCheckpoint: vi.fn(),
			startTaskSession: vi.fn(async () => createSummary({ agentId: "pi", pid: 4242, state: "running" })),
		};
	}

	function createPiRuntimeConfig() {
		return { ...createRuntimeConfigState(), selectedAgentId: "pi" as const };
	}

	function createLaunchGuardApi(terminalManager: ReturnType<typeof createPiTerminalManager>) {
		return createTestRuntimeApi({
			getActiveWorkspaceId: vi.fn(() => "workspace-1"),
			loadScopedRuntimeConfig: vi.fn(async () => createPiRuntimeConfig()),
			setActiveRuntimeConfig: vi.fn(),
			getScopedTerminalManager: vi.fn(async () => terminalManager as never),
			getScopedClineTaskSessionService: vi.fn(async () => createClineTaskSessionServiceMock() as never),
			resolveInteractiveShellCommand: vi.fn(),
			runCommand: vi.fn(),
		});
	}

	function createLaunchGuardBoard(taskId: string, cardOverrides: Record<string, unknown> = {}) {
		return {
			columns: [
				{
					id: "in_progress",
					title: "In Progress",
					cards: [
						{
							id: taskId,
							title: "Original task",
							prompt: "Investigate the flaky suite",
							startInPlanMode: false,
							baseRef: "main",
							updateBaseRefBeforeStart: true,
							...cardOverrides,
						},
					],
				},
			],
		} as unknown as RuntimeBoardData;
	}

	it("refuses an unsupported plan-mode request before preparing the worktree", async () => {
		// A missing worktree is the case that used to matter: preparation created it
		// (and moved the card to In Progress) before anything noticed the request
		// could never run.
		taskWorktreeMocks.taskWorktreeExists.mockResolvedValue(false);
		const terminalManager = createPiTerminalManager();
		const api = createLaunchGuardApi(terminalManager);

		const response = await api.startTaskSession(
			{ workspaceId: "workspace-1", workspacePath: "/tmp/repo" },
			{
				taskId: "task-1",
				baseRef: "main",
				prompt: "Plan the fix",
				startInPlanMode: true,
				agentId: "pi",
			},
		);

		expect(response.ok).toBe(false);
		expect(response.error).toContain("plan mode");
		expect(taskWorktreeMocks.prepareInitialTaskWorktree).not.toHaveBeenCalled();
		expect(taskWorktreeMocks.taskWorktreeExists).not.toHaveBeenCalled();
		expect(terminalManager.startTaskSession).not.toHaveBeenCalled();
	});

	it("refuses the request when Pi comes from the project default rather than the card", async () => {
		agentRegistryMocks.resolveAgentCommand.mockReturnValue(null);
		const terminalManager = createPiTerminalManager();
		const api = createLaunchGuardApi(terminalManager);

		const response = await api.startTaskSession(
			{ workspaceId: "workspace-1", workspacePath: "/tmp/repo" },
			{ taskId: "task-1", baseRef: "main", prompt: "Plan the fix", startInPlanMode: true },
		);

		expect(response.ok).toBe(false);
		expect(response.error).toContain("Pi");
		expect(response.error).toContain("plan mode");
		expect(terminalManager.startTaskSession).not.toHaveBeenCalled();
	});

	it("relaunches an unstarted task in its existing worktree with the stored prompt", async () => {
		const baselineSha = "052739f929e4e956162fef2f333422c9ac7c31f6";
		agentRegistryMocks.resolveAgentCommand.mockReturnValue({
			agentId: "pi",
			label: "Pi",
			command: "pi",
			binary: "pi",
			args: [],
		});
		taskWorktreeMocks.resolveTaskCwd.mockResolvedValue("/tmp/existing-worktree");
		initialStartMocks.readTaskInitialStartRecord.mockResolvedValue(
			createInitialStartRecord("task-1", baselineSha) as never,
		);
		taskWorktreeMocks.getTaskPreservationInfo.mockResolvedValue({
			...createCleanTaskWorktreeInfo(baselineSha),
		});
		const readPiRecord = vi.spyOn(piSessionOptions, "readPiSessionRecord").mockResolvedValue({
			found: false,
			sessionFile: null,
			sessionCwd: null,
		});
		const boardSpy = vi
			.spyOn(workspaceState, "loadWorkspaceBoardById")
			.mockResolvedValue(createLaunchGuardBoard("task-1"));
		try {
			const terminalManager = createPiTerminalManager();
			const api = createLaunchGuardApi(terminalManager);

			const response = await api.startTaskSession(
				{ workspaceId: "workspace-1", workspacePath: "/tmp/repo" },
				{
					taskId: "task-1",
					baseRef: "main",
					prompt: "Investigate the flaky suite",
					recoverUnstartedSession: true,
					agentId: "pi",
				},
			);

			expect(response.ok).toBe(true);
			// Recovery reuses the existing worktree: no refresh, no new worktree.
			expect(taskWorktreeMocks.prepareInitialTaskWorktree).not.toHaveBeenCalled();
			expect(terminalManager.startTaskSession).toHaveBeenCalledWith(
				expect.objectContaining({
					agentId: "pi",
					cwd: "/tmp/existing-worktree",
					prompt: "Investigate the flaky suite",
				}),
			);
		} finally {
			boardSpy.mockRestore();
			readPiRecord.mockRestore();
		}
	});

	it("refuses an in-place relaunch that would duplicate an existing Pi conversation", async () => {
		const baselineSha = "052739f929e4e956162fef2f333422c9ac7c31f6";
		agentRegistryMocks.resolveAgentCommand.mockReturnValue({
			agentId: "pi",
			label: "Pi",
			command: "pi",
			binary: "pi",
			args: [],
		});
		taskWorktreeMocks.resolveTaskCwd.mockResolvedValue("/tmp/existing-worktree");
		initialStartMocks.readTaskInitialStartRecord.mockResolvedValue(
			createInitialStartRecord("task-1", baselineSha) as never,
		);
		taskWorktreeMocks.getTaskPreservationInfo.mockResolvedValue({
			...createCleanTaskWorktreeInfo(baselineSha),
		});
		const readPiRecord = vi.spyOn(piSessionOptions, "readPiSessionRecord").mockResolvedValue({
			found: true,
			sessionFile: "/tmp/session.jsonl",
			sessionCwd: "/tmp/existing-worktree",
		});
		const boardSpy = vi
			.spyOn(workspaceState, "loadWorkspaceBoardById")
			.mockResolvedValue(createLaunchGuardBoard("task-1"));
		try {
			const terminalManager = createPiTerminalManager();
			const api = createLaunchGuardApi(terminalManager);

			const response = await api.startTaskSession(
				{ workspaceId: "workspace-1", workspacePath: "/tmp/repo" },
				{
					taskId: "task-1",
					baseRef: "main",
					prompt: "Investigate the flaky suite",
					recoverUnstartedSession: true,
					agentId: "pi",
				},
			);

			expect(response.ok).toBe(false);
			expect(response.error).toContain("already exists");
			expect(terminalManager.startTaskSession).not.toHaveBeenCalled();
		} finally {
			boardSpy.mockRestore();
			readPiRecord.mockRestore();
		}
	});

	it("reports a prepared worktree with no agent session as never launched", async () => {
		const baselineSha = "052739f929e4e956162fef2f333422c9ac7c31f6";
		initialStartMocks.readTaskInitialStartRecord.mockResolvedValue(
			createInitialStartRecord("task-1", baselineSha) as never,
		);
		taskWorktreeMocks.getTaskPreservationInfo.mockResolvedValue({
			...createCleanTaskWorktreeInfo(baselineSha),
		});
		const readPiRecord = vi.spyOn(piSessionOptions, "readPiSessionRecord").mockResolvedValue({
			found: false,
			sessionFile: null,
			sessionCwd: null,
		});
		const boardSpy = vi
			.spyOn(workspaceState, "loadWorkspaceBoardById")
			.mockResolvedValue(createLaunchGuardBoard("task-1"));
		try {
			const api = createLaunchGuardApi(createPiTerminalManager());
			const status = await api.getTaskLaunchRecoveryStatus(
				{ workspaceId: "workspace-1", workspacePath: "/tmp/repo" },
				{ taskId: "task-1" },
			);

			expect(status.ok).toBe(true);
			// The card is both recoverable and visibly never launched, and the stored
			// prompt comes back with the answer so the detail view can act on it.
			expect(status.neverLaunched).toBe(true);
			expect(status.recoverable).toBe(true);
			expect(status.agentId).toBe("pi");
			expect(status.prompt).toBe("Investigate the flaky suite");
		} finally {
			boardSpy.mockRestore();
			readPiRecord.mockRestore();
		}
	});

	it("points an unstarted card at the setting it has to clear first", async () => {
		const baselineSha = "052739f929e4e956162fef2f333422c9ac7c31f6";
		initialStartMocks.readTaskInitialStartRecord.mockResolvedValue(
			createInitialStartRecord("task-1", baselineSha) as never,
		);
		taskWorktreeMocks.getTaskPreservationInfo.mockResolvedValue({
			...createCleanTaskWorktreeInfo(baselineSha),
		});
		const readPiRecord = vi.spyOn(piSessionOptions, "readPiSessionRecord").mockResolvedValue({
			found: false,
			sessionFile: null,
			sessionCwd: null,
		});
		const boardSpy = vi
			.spyOn(workspaceState, "loadWorkspaceBoardById")
			.mockResolvedValue(createLaunchGuardBoard("task-1", { startInPlanMode: true, agentId: "pi" }));
		try {
			const api = createLaunchGuardApi(createPiTerminalManager());
			const status = await api.getTaskLaunchRecoveryStatus(
				{ workspaceId: "workspace-1", workspacePath: "/tmp/repo" },
				{ taskId: "task-1" },
			);

			expect(status.recoverable).toBe(false);
			expect(status.settingsError).toContain("plan mode");
			expect(status.reason).toContain("Fix the task settings first");
			// The card is still known to have never run, which is what makes the
			// "correct it, then start" path the obvious one.
			expect(status.neverLaunched).toBe(true);
		} finally {
			boardSpy.mockRestore();
			readPiRecord.mockRestore();
		}
	});

	it("refuses a recovery whose worktree is gone instead of preparing a new one", async () => {
		// Review regression: the recovery pre-check used to run after the
		// start-owned preparation, so a task whose worktree had been removed got a
		// brand-new worktree and a new baseline persisted for it — the fresh
		// checkout the recovery is specifically not allowed to create.
		const baselineSha = "052739f929e4e956162fef2f333422c9ac7c31f6";
		agentRegistryMocks.resolveAgentCommand.mockReturnValue({
			agentId: "pi",
			label: "Pi",
			command: "pi",
			binary: "pi",
			args: [],
		});
		taskWorktreeMocks.taskWorktreeExists.mockResolvedValue(false);
		initialStartMocks.readTaskInitialStartRecord.mockResolvedValue(
			createInitialStartRecord("task-1", baselineSha) as never,
		);
		taskWorktreeMocks.getTaskPreservationInfo.mockResolvedValue({
			...createCleanTaskWorktreeInfo(baselineSha),
			worktreeExists: false,
			headCommit: null,
		});
		const readPiRecord = vi.spyOn(piSessionOptions, "readPiSessionRecord").mockResolvedValue({
			found: false,
			sessionFile: null,
			sessionCwd: null,
		});
		const boardSpy = vi
			.spyOn(workspaceState, "loadWorkspaceBoardById")
			.mockResolvedValue(createLaunchGuardBoard("task-1"));
		try {
			const terminalManager = createPiTerminalManager();
			const api = createLaunchGuardApi(terminalManager);

			const response = await api.startTaskSession(
				{ workspaceId: "workspace-1", workspacePath: "/tmp/repo" },
				{
					taskId: "task-1",
					baseRef: "main",
					prompt: "Investigate the flaky suite",
					recoverUnstartedSession: true,
					agentId: "pi",
				},
			);

			expect(response.ok).toBe(false);
			expect(response.error).toContain("does not exist");
			expect(taskWorktreeMocks.prepareInitialTaskWorktree).not.toHaveBeenCalled();
			expect(terminalManager.startTaskSession).not.toHaveBeenCalled();
		} finally {
			boardSpy.mockRestore();
			readPiRecord.mockRestore();
		}
	});

	it("applies the recovery guards to a Cline relaunch as well", async () => {
		// Review regression: the Cline branch only re-checked session presence, so
		// the banner's action bypassed the baseline / worktree / delivery guards that
		// every other relaunch has to clear — and Cline recovery is exactly the path
		// that bypasses the session service's own live-entry short-circuit.
		const baselineSha = "052739f929e4e956162fef2f333422c9ac7c31f6";
		taskWorktreeMocks.taskWorktreeExists.mockResolvedValue(true);
		initialStartMocks.readTaskInitialStartRecord.mockResolvedValue(
			createInitialStartRecord("task-1", baselineSha) as never,
		);
		// Work of its own: relaunching the stored prompt would discard it.
		taskWorktreeMocks.getTaskPreservationInfo.mockResolvedValue({
			...createCleanTaskWorktreeInfo(baselineSha),
			dirty: true,
			changedFiles: ["src/someone-elses-work.ts"],
		});
		const boardSpy = vi
			.spyOn(workspaceState, "loadWorkspaceBoardById")
			.mockResolvedValue(createLaunchGuardBoard("task-1", { agentId: "cline" }));
		try {
			const cline = createClineTaskSessionServiceMock();
			cline.startTaskSession.mockResolvedValue(createSummary({ agentId: "cline", pid: 999 }));
			const terminalManager = createPiTerminalManager();
			const api = createTestRuntimeApi({
				getActiveWorkspaceId: vi.fn(() => "workspace-1"),
				loadScopedRuntimeConfig: vi.fn(async () => ({
					...createRuntimeConfigState(),
					selectedAgentId: "cline" as const,
				})),
				setActiveRuntimeConfig: vi.fn(),
				getScopedTerminalManager: vi.fn(async () => terminalManager as never),
				getScopedClineTaskSessionService: vi.fn(async () => cline as never),
				resolveInteractiveShellCommand: vi.fn(),
				runCommand: vi.fn(),
			});

			const response = await api.startTaskSession(
				{ workspaceId: "workspace-1", workspacePath: "/tmp/repo" },
				{
					taskId: "task-1",
					baseRef: "main",
					prompt: "Investigate the flaky suite",
					recoverUnstartedSession: true,
					agentId: "cline",
				},
			);

			expect(response.ok).toBe(false);
			expect(response.error).toContain("uncommitted changes");
			// Nothing was resolved, prepared or started: the refusal is the whole answer.
			expect(taskWorktreeMocks.resolveTaskCwd).not.toHaveBeenCalled();
			expect(taskWorktreeMocks.prepareInitialTaskWorktree).not.toHaveBeenCalled();
			expect(cline.startTaskSession).not.toHaveBeenCalled();
		} finally {
			boardSpy.mockRestore();
		}
	});

	it("does not call an interrupted Pi session an unstarted task", async () => {
		// `state: "interrupted"` is what shutdown and stale recovery actually write,
		// and what the restore guard accepts; a "start with saved prompt" action on
		// that card would begin a second conversation over the one waiting to resume.
		const baselineSha = "052739f929e4e956162fef2f333422c9ac7c31f6";
		initialStartMocks.readTaskInitialStartRecord.mockResolvedValue(
			createInitialStartRecord("task-1", baselineSha) as never,
		);
		taskWorktreeMocks.getTaskPreservationInfo.mockResolvedValue({
			...createCleanTaskWorktreeInfo(baselineSha),
		});
		const boardSpy = vi
			.spyOn(workspaceState, "loadWorkspaceBoardById")
			.mockResolvedValue(createLaunchGuardBoard("task-1"));
		try {
			const terminalManager = createPiTerminalManager(
				createSummary({
					agentId: "pi",
					state: "interrupted",
					reviewReason: "interrupted",
					pid: null,
					startedAt: 1_700_000_000_000,
				}),
			);
			const api = createLaunchGuardApi(terminalManager);
			const status = await api.getTaskLaunchRecoveryStatus(
				{ workspaceId: "workspace-1", workspacePath: "/tmp/repo" },
				{ taskId: "task-1" },
			);

			expect(status.recoverable).toBe(false);
			expect(status.neverLaunched).toBe(false);
			expect(status.reason).toContain("Restore");
		} finally {
			boardSpy.mockRestore();
		}
	});

	/** A Pi session whose process Kanban lost: the shape every restore starts from. */
	const restorePiLaunch = (overrides: Partial<RuntimeTaskSessionSummary> = {}) => {
		agentRegistryMocks.resolveAgentCommand.mockReturnValue({
			agentId: "pi",
			label: "Pi",
			command: "pi",
			binary: "pi",
			args: [],
		});
		taskWorktreeMocks.resolveTaskCwd.mockResolvedValue("/tmp/existing-worktree");
		const readPiRecord = vi.spyOn(piSessionOptions, "readPiSessionRecord").mockResolvedValue({
			found: true,
			sessionFile: "/tmp/session.jsonl",
			sessionCwd: "/tmp/existing-worktree",
		});
		return {
			readPiRecord,
			terminalManager: createPiTerminalManager(
				createSummary({
					agentId: "pi",
					state: "interrupted",
					reviewReason: "interrupted",
					pid: null,
					...overrides,
				}),
			),
		};
	};

	it("restores an In Progress Pi card as a paused session", async () => {
		// The reattach brings the conversation back without beginning a turn, so the
		// card must return to its own lane: Paused (Pause affordance, no review
		// notification, no turn checkpoint), not the Review it never earned. The
		// PR-repair lane depends on this shape (see `sendPreparedPiRepair`).
		const { readPiRecord, terminalManager } = restorePiLaunch();
		const boardSpy = vi
			.spyOn(workspaceState, "loadWorkspaceBoardById")
			.mockResolvedValue(createLaunchGuardBoard("task-1"));
		try {
			const api = createLaunchGuardApi(terminalManager);

			const response = await api.startTaskSession(
				{ workspaceId: "workspace-1", workspacePath: "/tmp/repo" },
				{ taskId: "task-1", baseRef: "main", prompt: "", agentId: "pi", restoreDetachedSession: true },
			);

			expect(response.ok).toBe(true);
			expect(terminalManager.startTaskSession).toHaveBeenCalledWith(
				expect.objectContaining({ restoreDetachedSession: true, restorePaused: true, prompt: "" }),
			);
		} finally {
			boardSpy.mockRestore();
			readPiRecord.mockRestore();
		}
	});

	it("keeps a restored Review card in the Review lane", async () => {
		// A card that already reached Review had a turn that ended on its own;
		// pausing it would hide the review affordances the human is waiting on and
		// silently change what the terminal shows after a restart.
		const { readPiRecord, terminalManager } = restorePiLaunch();
		const boardSpy = vi.spyOn(workspaceState, "loadWorkspaceBoardById").mockResolvedValue({
			columns: [
				{ id: "in_progress", title: "In Progress", cards: [] },
				{
					id: "review",
					title: "Review",
					cards: [{ id: "task-1", title: "Original task", prompt: "", baseRef: "main" }],
				},
			],
		} as unknown as RuntimeBoardData);
		try {
			const api = createLaunchGuardApi(terminalManager);

			const response = await api.startTaskSession(
				{ workspaceId: "workspace-1", workspacePath: "/tmp/repo" },
				{ taskId: "task-1", baseRef: "main", prompt: "", agentId: "pi", restoreDetachedSession: true },
			);

			expect(response.ok).toBe(true);
			const [launchRequest] = (terminalManager.startTaskSession.mock.calls[0] ?? []) as unknown as [
				Record<string, unknown> | undefined,
			];
			expect(launchRequest?.restoreDetachedSession).toBe(true);
			expect(launchRequest?.restorePaused).toBeUndefined();
		} finally {
			boardSpy.mockRestore();
			readPiRecord.mockRestore();
		}
	});
});
