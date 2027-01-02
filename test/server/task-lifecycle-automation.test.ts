import { describe, expect, it } from "vitest";

import type {
	RuntimeAgentId,
	RuntimeBoardCard,
	RuntimeBoardColumnId,
	RuntimeBoardData,
	RuntimeGitDeliveryPolicy,
	RuntimeGitDeliveryReceipt,
	RuntimeTaskPullRequest,
	RuntimeTaskSessionSummary,
} from "../../src/core/api-contract";
import { completeTaskAndGetReadyLinkedTaskIds, moveTaskToColumn } from "../../src/core/task-board-mutations";
import { PrConsumerRegistry } from "../../src/pr-tracking/pr-consumer-registry";
import {
	type AutomationTerminalManager,
	createTaskLifecycleAutomationService,
	type ManagedAutomationWorkspace,
	type TaskGitMetadata,
	type TaskLifecycleAutomationDependencies,
} from "../../src/server/task-lifecycle-automation";
import {
	acquireTaskGitActionPromptOnBoard,
	buildServerTaskGitActionPrompt,
	releaseTaskGitActionPromptOnBoard,
} from "../../src/workspace/task-git-action-prompt";

function makeCard(id: string, overrides: Partial<RuntimeBoardCard> = {}): RuntimeBoardCard {
	const { title, ...rest } = overrides;
	return {
		id,
		title: title ?? `Task ${id}`,
		prompt: `Prompt for ${id}`,
		startInPlanMode: false,
		baseRef: "main",
		createdAt: 1,
		updatedAt: 1,
		...rest,
	};
}

function makeBoard(
	cards: { backlog?: RuntimeBoardCard[]; inProgress?: RuntimeBoardCard[]; review?: RuntimeBoardCard[] } = {},
): RuntimeBoardData {
	return {
		columns: [
			{ id: "backlog", title: "Backlog", cards: cards.backlog ?? [] },
			{ id: "in_progress", title: "In Progress", cards: cards.inProgress ?? [] },
			{ id: "review", title: "Review", cards: cards.review ?? [] },
			{ id: "done", title: "Done", cards: [] },
			{ id: "trash", title: "Trash", cards: [] },
		],
		dependencies: [],
	};
}

function makeSession(taskId: string, overrides: Partial<RuntimeTaskSessionSummary> = {}): RuntimeTaskSessionSummary {
	return {
		taskId,
		state: "awaiting_review",
		agentId: "pi",
		workspacePath: "/tmp/task",
		pid: 123,
		startedAt: 1,
		updatedAt: 200,
		lastOutputAt: 200,
		reviewReason: "hook",
		exitCode: 0,
		lastHookAt: 200,
		latestHookActivity: null,
		...overrides,
	};
}

function getTaskColumn(board: RuntimeBoardData, taskId: string): RuntimeBoardColumnId | null {
	for (const column of board.columns) {
		if (column.cards.some((card) => card.id === taskId)) {
			return column.id;
		}
	}
	return null;
}

function createPullRequest(): RuntimeTaskPullRequest {
	return {
		provider: "github",
		host: "github.com",
		repository: "owner/repo",
		number: 12,
		url: "https://github.com/owner/repo/pull/12",
		source: "agent_tool",
		createdAt: 1000,
	};
}

function makeGitDeliveryPolicy(enabled: boolean): RuntimeGitDeliveryPolicy {
	return {
		enabled,
		remote: "origin",
		destinationBranch: null,
		pushRequired: enabled,
		protectedBranches: [],
		integrationStrategy: "fast_forward",
		requirePullRequest: false,
		pullRequestBaseBranch: null,
	};
}

function makeDeliveryReceipt(taskId: string, status: RuntimeGitDeliveryReceipt["status"]): RuntimeGitDeliveryReceipt {
	return {
		taskId,
		workspaceId: "ws",
		repoPath: "/repo",
		worktreePath: "/tmp/task",
		baseRef: "main",
		baseSha: null,
		destinationBranch: "main",
		remote: "origin",
		remoteBranchSha: null,
		taskCommitSha: status === "delivered" ? "task-sha" : null,
		integratedSha: status === "delivered" ? "integrated-sha" : null,
		status,
		stage: status === "delivered" ? "pushed" : status === "no_op" ? "staged" : "validated",
		policy: makeGitDeliveryPolicy(true),
		commitMessageSource: null,
		stagedPaths: [],
		excludedPaths: [],
		reviewOutcome: null,
		verificationPassed: null,
		candidateTreeHash: null,
		combinedVerificationPassed: null,
		pr: { status: "not_required", number: null, url: null, error: null },
		evidence: [],
		attempt: 1,
		startedAt: 1,
		updatedAt: 2,
	};
}

function addPullRequest(board: RuntimeBoardData, taskId: string): RuntimeBoardData {
	return {
		...board,
		columns: board.columns.map((column) => ({
			...column,
			cards: column.cards.map((card) =>
				card.id === taskId ? { ...card, pullRequests: [createPullRequest()] } : card,
			),
		})),
	};
}

function createHarness(
	board: RuntimeBoardData,
	sessions: Record<string, RuntimeTaskSessionSummary>,
	metadata: TaskGitMetadata | null,
	options: {
		gitDeliveryPolicy?: RuntimeGitDeliveryPolicy | null;
		deliveryReceipt?: RuntimeGitDeliveryReceipt | null;
		selectedAgentId?: RuntimeAgentId | null;
	} = {},
) {
	const state = { board, sessions, metadata };
	let deliveryReceipt: RuntimeGitDeliveryReceipt | null = null;
	const sendPromptCalls: Array<{ taskId: string; agentId: string | null; prompt: string }> = [];
	const startTaskDeliveryCalls: string[] = [];
	const terminalManager: AutomationTerminalManager = {
		listSummaries: () => Object.values(state.sessions),
		getSummary: (taskId) => state.sessions[taskId] ?? null,
	};
	const deps: TaskLifecycleAutomationDependencies = {
		listManagedWorkspaces: async () => [{ workspaceId: "ws", workspacePath: "/repo", terminalManager }],
		getClineService: async () => null,
		getPrConsumerRegistry: () => {
			const registry = new PrConsumerRegistry();
			registry.registerConsumer("comments");
			return registry;
		},
		loadBoard: async () => state.board,
		moveCard: async (_workspace, taskId, targetColumnId) => {
			const result = moveTaskToColumn(state.board, taskId, targetColumnId, { insertAtTop: true });
			if (!result.moved) {
				return null;
			}
			state.board = result.board;
			return state.board;
		},
		getGitMetadata: async () => state.metadata,
		acquireGitActionPrompt: async ({ taskId, action }) => {
			const result = acquireTaskGitActionPromptOnBoard(state.board, taskId, action, "auto", 100);
			if (result.status === "acquired") {
				state.board = result.board;
			}
			return result.status;
		},
		releaseGitActionPrompt: async ({ taskId, action }) => {
			const result = releaseTaskGitActionPromptOnBoard(state.board, taskId, action);
			if (result.changed) {
				state.board = result.board;
			}
			return result.changed;
		},
		readDeliveryReceipt: async () => deliveryReceipt,
		getGitDeliveryPolicy: async () => options.gitDeliveryPolicy ?? null,
		getSelectedAgentId: async () => (options.selectedAgentId === undefined ? "pi" : options.selectedAgentId),
		startTaskDelivery: async (_workspace, taskId) => {
			startTaskDeliveryCalls.push(taskId);
			deliveryReceipt = options.deliveryReceipt ?? null;
			return { ok: true, receipt: deliveryReceipt, error: null };
		},
		buildPrompt: async () => "configured prompt",
		sendPrompt: async (_workspace, taskId, agentId, prompt) => {
			sendPromptCalls.push({ taskId, agentId, prompt });
			return { status: "sent" };
		},
		completeTask: async (_workspace, taskId) => {
			const result = completeTaskAndGetReadyLinkedTaskIds(state.board, taskId);
			state.board = result.board;
			return state.board;
		},
		onStateChanged: () => {},
	};
	return { state, deps, sendPromptCalls, startTaskDeliveryCalls };
}

describe("task lifecycle automation", () => {
	it("does not complete Auto PR before a linked PR exists and completes after a successful prompted turn", async () => {
		const card = makeCard("task-pr", { autoReviewEnabled: true, autoReviewMode: "pr" });
		const harness = createHarness(
			makeBoard({ review: [card] }),
			{ "task-pr": makeSession("task-pr", { updatedAt: 100, lastHookAt: 100, lastOutputAt: 100 }) },
			{ changedFiles: 0, hasCommittedChanges: true },
		);
		const service = createTaskLifecycleAutomationService(harness.deps);

		await service.reconcileWorkspace("ws");
		expect(getTaskColumn(harness.state.board, "task-pr")).toBe("review");
		expect(harness.sendPromptCalls).toHaveLength(1);

		harness.state.board = addPullRequest(harness.state.board, "task-pr");
		harness.state.sessions = { "task-pr": makeSession("task-pr") };
		await service.reconcileWorkspace("ws");
		expect(getTaskColumn(harness.state.board, "task-pr")).toBe("done");
	});

	it("completes a linked-PR task when its agent cannot serve comments", async () => {
		const taskId = "task-non-servable";
		const card = makeCard(taskId, {
			agentId: "claude",
			autoReviewEnabled: true,
			autoReviewMode: "commit",
			autoAddressComments: true,
			pullRequests: [createPullRequest()],
			sentGitActionPrompt: { action: "commit", sentAt: 100 },
		});
		const harness = createHarness(
			makeBoard({ review: [card] }),
			{ [taskId]: makeSession(taskId) },
			{ changedFiles: 0, hasCommittedChanges: null },
		);
		const service = createTaskLifecycleAutomationService(harness.deps);

		await service.reconcileWorkspace("ws");
		expect(getTaskColumn(harness.state.board, taskId)).toBe("done");
	});

	it("completes Auto Commit only after a clean prompted turn", async () => {
		const card = makeCard("task-commit", {
			autoReviewEnabled: true,
			autoReviewMode: "commit",
			sentGitActionPrompt: { action: "commit", sentAt: 100 },
		});
		const harness = createHarness(
			makeBoard({ review: [card] }),
			{ "task-commit": makeSession("task-commit") },
			{ changedFiles: 0, hasCommittedChanges: null },
		);
		const service = createTaskLifecycleAutomationService(harness.deps);

		await service.reconcileWorkspace("ws");
		expect(getTaskColumn(harness.state.board, "task-commit")).toBe("done");
	});

	it("uses the workspace agent for the deterministic-delivery lifecycle gate", async () => {
		const taskId = "task-workspace-agent-delivery";
		const card = makeCard(taskId, {
			autoReviewEnabled: true,
			autoReviewMode: "commit",
			autoAddressComments: true,
			pullRequests: [createPullRequest()],
		});
		const harness = createHarness(
			makeBoard({ review: [card] }),
			{ [taskId]: makeSession(taskId, { state: "failed", reviewReason: "error" }) },
			{ changedFiles: 1, hasCommittedChanges: null },
			{
				gitDeliveryPolicy: makeGitDeliveryPolicy(true),
				deliveryReceipt: makeDeliveryReceipt(taskId, "delivered"),
				selectedAgentId: "claude",
			},
		);
		const service = createTaskLifecycleAutomationService(harness.deps);

		await service.reconcileWorkspace("ws");
		expect(harness.startTaskDeliveryCalls).toEqual([taskId]);
		expect(getTaskColumn(harness.state.board, taskId)).toBe("done");
	});

	for (const mode of ["commit", "pr"] as const) {
		for (const status of ["delivered", "no_op"] as const) {
			it(`runs deterministic Auto ${mode} delivery and completes on a ${status} receipt`, async () => {
				const taskId = `task-${mode}-${status}`;
				const card = makeCard(taskId, { autoReviewEnabled: true, autoReviewMode: mode });
				const harness = createHarness(
					makeBoard({ review: [card] }),
					{ [taskId]: makeSession(taskId, { state: "failed", reviewReason: "error" }) },
					{
						changedFiles: mode === "commit" ? 1 : 0,
						hasCommittedChanges: mode === "pr" ? true : null,
					},
					{
						gitDeliveryPolicy: makeGitDeliveryPolicy(true),
						deliveryReceipt: makeDeliveryReceipt(taskId, status),
					},
				);
				const service = createTaskLifecycleAutomationService(harness.deps);

				await service.reconcileWorkspace("ws");
				expect(harness.startTaskDeliveryCalls).toEqual([taskId]);
				expect(harness.sendPromptCalls).toHaveLength(0);
				expect(getTaskColumn(harness.state.board, taskId)).toBe("done");
			});
		}
	}

	it("does not complete from a clean tree when deterministic delivery is enabled", async () => {
		const card = makeCard("task-commit", {
			autoReviewEnabled: true,
			autoReviewMode: "commit",
			sentGitActionPrompt: { action: "commit", sentAt: 100 },
		});
		const harness = createHarness(
			makeBoard({ review: [card] }),
			{ "task-commit": makeSession("task-commit") },
			{ changedFiles: 0, hasCommittedChanges: null },
			{ gitDeliveryPolicy: makeGitDeliveryPolicy(true) },
		);
		const service = createTaskLifecycleAutomationService(harness.deps);

		await service.reconcileWorkspace("ws");
		expect(getTaskColumn(harness.state.board, "task-commit")).toBe("review");
		expect(harness.sendPromptCalls).toHaveLength(0);
		expect(harness.startTaskDeliveryCalls).toHaveLength(0);
	});

	it("backs off repeated deterministic delivery failures across reconciliation passes", async () => {
		const card = makeCard("task-delivery-failure", { autoReviewEnabled: true, autoReviewMode: "commit" });
		const harness = createHarness(
			makeBoard({ review: [card] }),
			{
				"task-delivery-failure": makeSession("task-delivery-failure", {
					state: "failed",
					reviewReason: "error",
				}),
			},
			{ changedFiles: 1, hasCommittedChanges: null },
			{ gitDeliveryPolicy: makeGitDeliveryPolicy(true) },
		);
		harness.deps.startTaskDelivery = async (_workspace, taskId) => {
			harness.startTaskDeliveryCalls.push(taskId);
			return { ok: false, receipt: null, error: "persistent delivery failure" };
		};
		const service = createTaskLifecycleAutomationService(harness.deps);

		await service.reconcileWorkspace("ws");
		await service.reconcileWorkspace("ws");
		await service.reconcileWorkspace("ws");
		expect(harness.startTaskDeliveryCalls).toEqual(["task-delivery-failure"]);
		expect(harness.sendPromptCalls).toHaveLength(0);
	});

	it("honors durable failed-receipt backoff after a service restart", async () => {
		const taskId = "task-delivery-restart";
		const card = makeCard(taskId, { autoReviewEnabled: true, autoReviewMode: "commit" });
		const receipt: RuntimeGitDeliveryReceipt = {
			...makeDeliveryReceipt(taskId, "failed"),
			updatedAt: Date.now(),
		};
		const harness = createHarness(
			makeBoard({ review: [card] }),
			{ [taskId]: makeSession(taskId, { state: "failed", reviewReason: "error" }) },
			{ changedFiles: 1, hasCommittedChanges: null },
			{ gitDeliveryPolicy: makeGitDeliveryPolicy(true) },
		);
		harness.deps.readDeliveryReceipt = async () => receipt;
		const service = createTaskLifecycleAutomationService(harness.deps);

		await service.reconcileWorkspace("ws");
		expect(harness.startTaskDeliveryCalls).toHaveLength(0);
	});

	it("never completes from failed, attention, or interrupted sessions", async () => {
		const summaries = [
			makeSession("task", { reviewReason: "error" }),
			makeSession("task", { reviewReason: "attention" }),
			makeSession("task", { state: "interrupted", reviewReason: "interrupted" }),
		];
		for (const summary of summaries) {
			const card = makeCard("task", {
				autoReviewEnabled: true,
				autoReviewMode: "commit",
				sentGitActionPrompt: { action: "commit", sentAt: 100 },
			});
			const harness = createHarness(
				makeBoard({ review: [card] }),
				{ task: summary },
				{ changedFiles: 0, hasCommittedChanges: null },
			);
			const service = createTaskLifecycleAutomationService(harness.deps);
			await service.reconcileWorkspace("ws");
			expect(getTaskColumn(harness.state.board, "task")).toBe("review");
		}
	});

	it("joins overlapping reconciliation passes instead of sending duplicate prompts", async () => {
		const card = makeCard("task", { autoReviewEnabled: true, autoReviewMode: "commit" });
		const harness = createHarness(
			makeBoard({ review: [card] }),
			{ task: makeSession("task", { updatedAt: 100, lastHookAt: 100, lastOutputAt: 100 }) },
			{ changedFiles: 1, hasCommittedChanges: null },
		);
		harness.deps.loadBoard = async () => {
			await new Promise<void>((resolve) => setTimeout(resolve, 10));
			return harness.state.board;
		};
		const service = createTaskLifecycleAutomationService(harness.deps);
		const first = service.reconcileWorkspace("ws");
		const second = service.reconcileWorkspace("ws");
		await Promise.all([first, second]);
		expect(harness.sendPromptCalls).toHaveLength(1);
	});

	it("discovers workspaces added after startup on later reconciliation passes", async () => {
		const terminalManager: AutomationTerminalManager = {
			listSummaries: () => [],
			getSummary: () => null,
		};
		const managed: ManagedAutomationWorkspace[] = [];
		const changed: string[] = [];
		const deps: TaskLifecycleAutomationDependencies = {
			listManagedWorkspaces: async () => managed,
			getClineService: async () => null,
			getPrConsumerRegistry: () => new PrConsumerRegistry(),
			loadBoard: async () => makeBoard(),
			moveCard: async () => null,
			getGitDeliveryPolicy: async () => null,
			getSelectedAgentId: async () => null,
			startTaskDelivery: async () => ({ ok: false, receipt: null, error: "Delivery is disabled." }),
			buildPrompt: async () => "prompt",
			sendPrompt: async () => ({ status: "sent" }),
			completeTask: async () => makeBoard(),
			onStateChanged: (workspace) => {
				changed.push(workspace.workspaceId);
			},
		};
		const service = createTaskLifecycleAutomationService(deps);
		managed.push({ workspaceId: "ws1", workspacePath: "/repo1", terminalManager });
		await service.reconcileAll();
		managed.push({ workspaceId: "ws2", workspacePath: "/repo2", terminalManager });
		await service.reconcileAll();
		expect(changed).toEqual(["ws1", "ws1", "ws2"]);
	});

	it("uses configured prompt templates with base_ref interpolation", () => {
		const prompt = buildServerTaskGitActionPrompt("pr", "main", {
			commitPromptTemplate: "commit {{base_ref}}",
			openPrPromptTemplate: "open {{base_ref}}",
			commitPromptTemplateDefault: "default commit",
			openPrPromptTemplateDefault: "default pr",
		});
		expect(prompt).toBe("open main");
	});

	it("inserts automatically moved cards at the top when requested", () => {
		const board = makeBoard({ inProgress: [makeCard("existing")], review: [makeCard("moving")] });
		const result = moveTaskToColumn(board, "moving", "in_progress", { insertAtTop: true });
		expect(result.moved).toBe(true);
		expect(result.board.columns.find((column) => column.id === "in_progress")?.cards[0]?.id).toBe("moving");
	});
});
