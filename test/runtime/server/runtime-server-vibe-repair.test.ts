import { createServer } from "node:net";
import { describe, expect, it, vi } from "vitest";
import type { ClineTurnPreparation } from "../../../src/cline-sdk/cline-turn-preparation";
import type { RuntimeTaskSessionSummary } from "../../../src/core/api-contract";
import { getKanbanRuntimePort, setKanbanRuntimePort } from "../../../src/core/runtime-endpoint";
import type * as CommentAutomation from "../../../src/pr-tracking/comment-automation-service";
import type * as PreviewRegistry from "../../../src/preview/preview-registry";
import { type CreateRuntimeServerDependencies, createRuntimeServer } from "../../../src/server/runtime-server";
import type * as StartupMaintenance from "../../../src/server/startup-maintenance";
import type { TerminalSessionManager } from "../../../src/terminal/session-manager";
import { isolateTestEnvironment } from "../../utilities/test-environment";

const runtimeWiring = vi.hoisted(() => ({ commentDeps: null as unknown }));

vi.mock("../../../src/pr-tracking/comment-automation-service", async (importOriginal) => {
	const actual = await importOriginal<typeof CommentAutomation>();
	return {
		...actual,
		createPrCommentAutomationService: (deps: CommentAutomation.PrCommentAutomationServiceDependencies) => {
			runtimeWiring.commentDeps = deps;
			return {
				start: async () => {},
				dispose: async () => {},
				refreshWorkspace: async () => {},
				recordPrPublicationToolEvent: async () => {},
			} as unknown as CommentAutomation.PrCommentAutomationService;
		},
	};
});

vi.mock("../../../src/preview/preview-registry", async (importOriginal) => {
	const actual = await importOriginal<typeof PreviewRegistry>();
	return { ...actual, recoverPreviewOrphans: async () => {} };
});

vi.mock("../../../src/server/startup-maintenance", async (importOriginal) => {
	const actual = await importOriginal<typeof StartupMaintenance>();
	return { ...actual, runStartupTaskWorkspaceMaintenance: () => Promise.resolve() };
});

async function availablePort(): Promise<number> {
	const probe = createServer();
	await new Promise<void>((resolve, reject) => {
		probe.once("error", reject);
		probe.listen(0, "127.0.0.1", () => {
			probe.off("error", reject);
			resolve();
		});
	});
	const address = probe.address();
	if (address === null || typeof address === "string") {
		throw new Error("Could not allocate a test runtime port.");
	}
	const port = address.port;
	await new Promise<void>((resolve, reject) => {
		probe.close((error) => (error ? reject(error) : resolve()));
	});
	return port;
}

function createVibeManager(): TerminalSessionManager {
	const summary: RuntimeTaskSessionSummary = {
		taskId: "task-vibe",
		state: "awaiting_review",
		agentId: "vibe",
		workspacePath: "/tmp/vibe-task",
		pid: 123,
		startedAt: 1,
		updatedAt: 2,
		lastOutputAt: 2,
		reviewReason: "hook",
		exitCode: null,
		lastHookAt: null,
		latestHookActivity: null,
		launchAttemptId: "attempt-1",
		externalSessionId: "ses-vibe",
	};
	return {
		getSummary: () => summary,
		hasActiveProcess: () => true,
		getLaunchArgs: () => [],
		onSummary: () => () => {},
		writeInput: () => summary,
	} as unknown as TerminalSessionManager;
}

describe("runtime Vibe repair wiring", () => {
	it("provides the prepared Vibe sender to comment automation", async () => {
		const environment = isolateTestEnvironment();
		const originalPort = getKanbanRuntimePort();
		let server: Awaited<ReturnType<typeof createRuntimeServer>> | null = null;
		try {
			setKanbanRuntimePort(await availablePort());
			const manager = createVibeManager();
			const deps = {
				workspaceRegistry: {
					listManagedWorkspaces: () => [],
					getActiveWorkspaceId: () => null,
					getActiveWorkspacePath: () => null,
					getWorkspacePathById: () => null,
					getTerminalManagerForWorkspace: () => manager,
				},
				runtimeStateHub: {
					close: async () => {},
					listClineTaskSessionSummaries: () => [],
					broadcastRuntimeWorkspaceStateUpdated: async () => {},
				},
				warn: () => {},
				ensureTerminalManagerForWorkspace: async () => manager,
				resolveInteractiveShellCommand: () => ({ binary: "vibe", args: [] }),
				runCommand: async () => ({}),
				resolveProjectInputPath: (inputPath: string) => inputPath,
				assertPathIsDirectory: async () => {},
				hasGitRepository: () => false,
				disposeWorkspace: () => ({ terminalManager: null, workspacePath: null }),
				collectProjectWorktreeTaskIdsForRemoval: () => new Set<string>(),
				pickDirectoryPathFromSystemDialog: () => null,
				getUpdateStatus: () => ({}),
				runUpdateNow: async () => ({}),
			} as unknown as CreateRuntimeServerDependencies;

			server = await createRuntimeServer(deps);
			const captured = runtimeWiring.commentDeps as CommentAutomation.PrCommentAutomationServiceDependencies | null;
			const sender = captured?.sendPreparedVibeTaskMessage;
			if (!sender) {
				throw new Error("Runtime did not provide sendPreparedVibeTaskMessage.");
			}
			const prepare: ClineTurnPreparation = Object.assign(
				vi.fn(async () => null),
				{
					onQueued: vi.fn(),
					onSettled: vi.fn(async () => {}),
				},
			);
			const response = await sender(
				{ workspaceId: "ws-vibe", workspacePath: "/tmp/vibe-task" },
				"task-vibe",
				prepare,
			);
			expect(response.ok).toBe(true);
			expect(prepare).toHaveBeenCalledTimes(1);
		} finally {
			if (server) await server.close();
			setKanbanRuntimePort(originalPort);
			environment.cleanup();
		}
	});
});
