import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import type {
	RuntimeBoardCard,
	RuntimeBoardColumnId,
	RuntimeBoardData,
	RuntimeTaskSessionSummary,
} from "../../src/core/api-contract";
import { resolveWorkspaceSessionSummaries } from "../../src/core/workspace-session-summaries";
import { getWorkspacesRootPath, loadWorkspaceSessionsById } from "../../src/state/workspace-state";
import type { RuntimeTrpcContext, RuntimeTrpcWorkspaceScope } from "../../src/trpc/app-router";
import { type CreateRecordsApiDependencies, createRecordsApi } from "../../src/trpc/records-api";

interface WorkspaceIndexFile {
	version: number;
	entries: Record<string, { workspaceId: string; repoPath: string }>;
	repoPathToId: Record<string, string>;
}

function restoreEnv(name: string, value: string | undefined): void {
	if (value === undefined) {
		delete process.env[name];
	} else {
		process.env[name] = value;
	}
}

function makeCard(
	id: string,
	title: string,
	prompt: string,
	createdAt: number,
	updatedAt: number,
	pullRequests: RuntimeBoardCard["pullRequests"] = [],
): RuntimeBoardCard {
	return {
		id,
		title,
		prompt,
		startInPlanMode: false,
		baseRef: "main",
		createdAt,
		updatedAt,
		pullRequests,
	};
}

function makeBoard(cards: Partial<Record<RuntimeBoardColumnId, RuntimeBoardCard[]>>): RuntimeBoardData {
	return {
		columns: (["backlog", "in_progress", "review", "done", "trash"] as const).map((id) => ({
			id,
			title: id,
			cards: cards[id] ?? [],
		})),
		dependencies: [],
	};
}

function makeSession(
	taskId: string,
	state: RuntimeTaskSessionSummary["state"],
	updatedAt: number,
): RuntimeTaskSessionSummary {
	return {
		taskId,
		state,
		agentId: "pi",
		workspacePath: null,
		pid: null,
		startedAt: updatedAt - 10,
		updatedAt,
		lastOutputAt: null,
		reviewReason: null,
		exitCode: null,
		lastHookAt: null,
		latestHookActivity: null,
	};
}

function seedWorkspace(
	workspaceId: string,
	repoPath: string,
	board: RuntimeBoardData,
	sessions: Record<string, RuntimeTaskSessionSummary>,
): void {
	const root = getWorkspacesRootPath();
	const indexPath = join(root, "index.json");
	const index: WorkspaceIndexFile = existsSync(indexPath)
		? (JSON.parse(readFileSync(indexPath, "utf8")) as WorkspaceIndexFile)
		: { version: 1, entries: {}, repoPathToId: {} };
	index.entries[workspaceId] = { workspaceId, repoPath };
	index.repoPathToId[repoPath] = workspaceId;
	mkdirSync(join(root, workspaceId), { recursive: true });
	writeFileSync(indexPath, JSON.stringify(index));
	writeFileSync(join(root, workspaceId, "board.json"), JSON.stringify(board));
	writeFileSync(join(root, workspaceId, "sessions.json"), JSON.stringify(sessions));
}

function createMockDeps(
	options: { clineSummaries?: RuntimeTaskSessionSummary[]; hasActiveProcess?: boolean } = {},
): CreateRecordsApiDependencies {
	const runtimeApi = {
		getTaskPhases: async (_scope: RuntimeTrpcWorkspaceScope, input: { taskIds: string[] }) => ({
			ok: true as const,
			phases: Object.fromEntries(
				input.taskIds.map((taskId) => [
					taskId,
					{ phase: "idle" as const, needsAttention: false, blockedReason: null },
				]),
			),
			error: null,
		}),
		getTaskDeliveryInfo: async () => ({
			ok: true as const,
			receipt: null,
			error: null,
			dependentsUnlock: { allowed: false as const, reason: "No delivery receipt" },
		}),
		getTaskReviewInfo: async () => ({
			ok: true as const,
			status: null,
			handoff: null,
			result: null,
			candidateTreeHash: null,
			resultMatchesTree: null,
			error: null,
			warnings: [],
			verification: null,
		}),
		getTaskDiagnostics: async () => ({
			ok: true as const,
			phase: "idle" as const,
			lastSuccessfulPhase: null,
			needsAttention: false,
			blockedReason: null,
			branch: null,
			commit: null,
			baseRef: null,
			workspace: { worktreePath: null, exists: false },
			preservedWork: { status: "none" as const },
			session: { active: false },
			error: null,
		}),
		getTaskTranscript: async () => ({
			ok: true as const,
			entries: [
				{
					id: "entry-1",
					kind: "user" as const,
					ts: 100,
					text: "hello",
				},
			],
		}),
	} as unknown as RuntimeTrpcContext["runtimeApi"];
	const workspaceApi = {
		loadTaskContext: async () => ({
			taskId: "task-a1",
			path: "/tmp/task-worktree",
			exists: true,
			baseRef: "main",
			branch: "task-a1",
			isDetached: false,
			headCommit: "abc123",
		}),
		loadGitSummary: async () => ({
			ok: true as const,
			summary: {
				currentBranch: "task-a1",
				upstreamBranch: null,
				changedFiles: 2,
				additions: 1,
				deletions: 0,
				aheadCount: 1,
				behindCount: 0,
			},
		}),
	} as unknown as RuntimeTrpcContext["workspaceApi"];
	return {
		runtimeApi,
		workspaceApi,
		resolveSessions: async (scope) => {
			const persisted = await loadWorkspaceSessionsById(scope.workspaceId);
			return resolveWorkspaceSessionSummaries(
				persisted,
				{
					listSummaries: () => [],
					hasActiveProcess: () => options.hasActiveProcess ?? true,
				},
				options.clineSummaries ?? [],
			);
		},
	};
}

describe("records API read-only behavior", () => {
	let tempHome: string;
	let originalHome: string | undefined;
	let originalUserProfile: string | undefined;
	let originalKanbanHome: string | undefined;
	let originalWorktreesHome: string | undefined;

	beforeEach(() => {
		tempHome = mkdtempSync(join(tmpdir(), "kanban-records-test-"));
		originalHome = process.env.HOME;
		originalUserProfile = process.env.USERPROFILE;
		originalKanbanHome = process.env.KANBAN_HOME_DIR;
		originalWorktreesHome = process.env.KANBAN_WORKTREES_HOME_DIR;
		process.env.HOME = tempHome;
		process.env.USERPROFILE = tempHome;
		process.env.KANBAN_HOME_DIR = join(tempHome, "runtime-home");
		process.env.KANBAN_WORKTREES_HOME_DIR = join(tempHome, "task-worktrees");
	});

	afterEach(() => {
		restoreEnv("HOME", originalHome);
		restoreEnv("USERPROFILE", originalUserProfile);
		restoreEnv("KANBAN_HOME_DIR", originalKanbanHome);
		restoreEnv("KANBAN_WORKTREES_HOME_DIR", originalWorktreesHome);
		rmSync(tempHome, { recursive: true, force: true });
	});

	it("listProjects reads seeded state without changing the workspace index", async () => {
		const repoPath = join(tempHome, "project-a");
		seedWorkspace(
			"project-a",
			repoPath,
			makeBoard({ in_progress: [makeCard("task-a1", "Alpha", "needle in prompt", 100, 100)] }),
			{ "task-a1": makeSession("task-a1", "paused", 100) },
		);
		const indexPath = join(getWorkspacesRootPath(), "index.json");
		const before = readFileSync(indexPath, "utf8");
		const api = createRecordsApi(createMockDeps());

		const result = await api.listProjects();

		expect(result.ok).toBe(true);
		expect(result.projects).toHaveLength(1);
		expect(result.projects[0]?.taskCounts.paused).toBe(1);
		expect(result.projects[0]?.progress.failedCount).toBe(0);
		expect(readFileSync(indexPath, "utf8")).toBe(before);
	});

	it("searchTasks supports prompt search, stable ordering, and advancing cursors", async () => {
		seedWorkspace(
			"project-a",
			join(tempHome, "project-a"),
			makeBoard({
				backlog: [makeCard("task-a2", "Beta", "no match", 200, 200)],
				in_progress: [makeCard("task-a1", "Alpha", "needle in alpha prompt", 100, 100)],
			}),
			{ "task-a1": makeSession("task-a1", "paused", 100) },
		);
		seedWorkspace(
			"project-b",
			join(tempHome, "project-b"),
			makeBoard({ backlog: [makeCard("task-b1", "Gamma", "needle in gamma prompt", 300, 300)] }),
			{},
		);
		const api = createRecordsApi(createMockDeps());

		const first = await api.searchTasks({ query: "needle", limit: 1 });
		expect(first.ok).toBe(true);
		expect(first.total).toBe(2);
		expect(first.tasks[0]?.taskId).toBe("task-b1");
		expect(first.nextCursor).toBe("1");

		const second = await api.searchTasks({ query: "needle", limit: 1, cursor: first.nextCursor ?? undefined });
		expect(second.ok).toBe(true);
		expect(second.tasks[0]?.taskId).toBe("task-a1");
		expect(second.nextCursor).toBeNull();

		const paused = await api.searchTasks({ state: "paused" });
		expect(paused.tasks.map((task) => task.taskId)).toEqual(["task-a1"]);
	});

	it("getTaskDetail uses the task project scope and shared display state", async () => {
		const pullRequests: RuntimeBoardCard["pullRequests"] = [
			{
				provider: "github",
				host: "github.com",
				repository: "owner/repo",
				number: 1,
				url: "https://github.com/owner/repo/pull/1",
				source: "manual",
				createdAt: 100,
				state: "open",
			},
		];
		seedWorkspace(
			"project-a",
			join(tempHome, "project-a"),
			makeBoard({ in_progress: [makeCard("task-a1", "Alpha", "needle in prompt", 100, 100, pullRequests)] }),
			{ "task-a1": makeSession("task-a1", "paused", 100) },
		);
		const deps = createMockDeps();
		const deliveryScopes: string[] = [];
		const reviewScopes: string[] = [];
		deps.runtimeApi.getTaskDeliveryInfo = async (scope) => {
			deliveryScopes.push(scope.workspaceId);
			return {
				ok: true,
				receipt: null,
				error: null,
				dependentsUnlock: { allowed: false, reason: "No delivery receipt" },
			};
		};
		deps.runtimeApi.getTaskReviewInfo = async (scope) => {
			reviewScopes.push(scope.workspaceId);
			return {
				ok: true,
				status: null,
				handoff: null,
				result: null,
				candidateTreeHash: null,
				resultMatchesTree: null,
				error: null,
				warnings: [],
				verification: null,
			};
		};
		const api = createRecordsApi(deps);

		const result = await api.getTaskDetail({ taskId: "task-a1", includeDetail: true });

		expect(result.ok).toBe(true);
		expect(result.task?.state).toBe("paused");
		expect(result.task?.column).toBe("in_progress");
		expect(deliveryScopes).toEqual(["project-a"]);
		expect(reviewScopes).toEqual(["project-a"]);
		expect(result.task?.worktree?.changedFiles).toBe(2);
		expect(result.task?.pullRequests).toHaveLength(1);
		expect(result.task?.detail?.diagnostics).not.toBeNull();
		expect(result.task?.detail?.transcriptPreview).toHaveLength(1);
	});

	it("getRecentActivity advances through stable pages", async () => {
		seedWorkspace(
			"project-a",
			join(tempHome, "project-a"),
			makeBoard({ backlog: [makeCard("task-a1", "Alpha", "prompt", 100, 100)] }),
			{ "task-a1": makeSession("task-a1", "paused", 100) },
		);
		const api = createRecordsApi(createMockDeps());

		const first = await api.getRecentActivity({ limit: 1 });
		expect(first.ok).toBe(true);
		expect(first.nextCursor).toBe("1");
		const firstId = first.activities[0]?.id;

		const second = await api.getRecentActivity({ limit: 1, cursor: first.nextCursor ?? undefined });
		expect(second.ok).toBe(true);
		expect(second.activities[0]?.id).not.toBe(firstId);
	});

	it("reconciles stale running sessions before computing records", async () => {
		seedWorkspace(
			"project-a",
			join(tempHome, "project-a"),
			makeBoard({ in_progress: [makeCard("task-a1", "Alpha", "prompt", 100, 100)] }),
			{ "task-a1": makeSession("task-a1", "running", 100) },
		);
		const api = createRecordsApi(createMockDeps({ hasActiveProcess: false }));

		const projects = await api.listProjects();
		expect(projects.projects[0]?.taskCounts.paused).toBe(1);
		expect(projects.projects[0]?.taskCounts.in_progress).toBe(0);

		const detail = await api.getTaskDetail({ taskId: "task-a1", includeDetail: false });
		expect(detail.task?.session?.state).toBe("interrupted");
		expect(detail.task?.state).toBe("paused");
		expect(detail.task?.session?.active).toBe(false);
	});

	it("prefers current Cline summaries during session reconciliation", async () => {
		seedWorkspace(
			"project-a",
			join(tempHome, "project-a"),
			makeBoard({ in_progress: [makeCard("task-a1", "Alpha", "prompt", 100, 100)] }),
			{ "task-a1": makeSession("task-a1", "running", 100) },
		);
		const currentClineSummary = makeSession("task-a1", "awaiting_review", 200);
		const api = createRecordsApi(createMockDeps({ hasActiveProcess: false, clineSummaries: [currentClineSummary] }));

		const detail = await api.getTaskDetail({ taskId: "task-a1", includeDetail: false });
		expect(detail.task?.session?.state).toBe("awaiting_review");
		expect(detail.task?.state).toBe("review");
		expect(detail.task?.session?.active).toBe(true);
	});
});
