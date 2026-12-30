import { spawnSync } from "node:child_process";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { RuntimeBoardData, RuntimeTaskSessionSummary } from "../../../src/core/api-contract";
import { resolveTaskDisplayState, sessionCanAcceptPrompt } from "../../../src/core/task-display-state";
import { loadWorkspaceState, saveWorkspaceState } from "../../../src/state/workspace-state";
import { TerminalSessionManager } from "../../../src/terminal/session-manager";
import { createHooksApi } from "../../../src/trpc/hooks-api";
import { type RecordHookPullRequestsInput, recordHookPullRequests } from "../../../src/workspace/task-pull-requests";
import { createGitTestEnv } from "../../utilities/git-env";
import { createTempDir } from "../../utilities/temp-dir";

interface IsolatedHome {
	path: string;
	cleanup: () => void;
	previousHome?: string;
	previousUserProfile?: string;
}

/**
 * AGENTS.md: a suite that runs the real ingest path touches persisted workspace
 * state, which resolves through `os.homedir()` at call time, so HOME and
 * USERPROFILE move to a temp dir for its duration. Otherwise a `to_review`
 * event reads and writes the developer's real `~/.cline`.
 */
function isolateHome(): IsolatedHome {
	const previousHome = process.env.HOME;
	const previousUserProfile = process.env.USERPROFILE;
	const isolated: IsolatedHome = { ...createTempDir("kanban-hooks-home-"), previousHome, previousUserProfile };
	process.env.HOME = isolated.path;
	process.env.USERPROFILE = isolated.path;
	return isolated;
}

function releaseIsolatedHome(isolated: IsolatedHome | null): void {
	if (!isolated) {
		return;
	}
	if (isolated.previousHome === undefined) {
		delete process.env.HOME;
	} else {
		process.env.HOME = isolated.previousHome;
	}
	if (isolated.previousUserProfile === undefined) {
		delete process.env.USERPROFILE;
	} else {
		process.env.USERPROFILE = isolated.previousUserProfile;
	}
	isolated.cleanup();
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
		...overrides,
	};
}

describe("createHooksApi", () => {
	it("pauses an aborted Pi turn without triggering review and resumes the same PTY", async () => {
		const manager = new TerminalSessionManager();
		const summary = createSummary({ agentId: "pi", launchAttemptId: "pi-attempt" });
		manager.hydrateFromRecord({ [summary.taskId]: summary });
		const write = vi.fn();
		const { entries } = manager as unknown as {
			entries: Map<string, { active: { session: { write: typeof write } } | null }>;
		};
		const entry = entries.get(summary.taskId);
		if (!entry) throw new Error("Expected a hydrated Pi entry.");
		entry.active = { session: { write } };
		const captureTaskTurnCheckpoint = vi.fn();
		const broadcastTaskReadyForReview = vi.fn();
		const fireReviewPullRequestLookup = vi.fn();
		const api = createHooksApi({
			getWorkspacePathById: () => "/tmp/repo",
			ensureTerminalManagerForWorkspace: async () => manager,
			broadcastRuntimeWorkspaceStateUpdated: vi.fn(),
			broadcastTaskReadyForReview,
			fireReviewPullRequestLookup,
			captureTaskTurnCheckpoint,
		});
		const scope = { taskId: summary.taskId, workspaceId: "workspace-1", attemptId: "pi-attempt" };
		const settle = {
			...scope,
			event: "activity" as const,
			metadata: { source: "pi", hookEventName: "agent_settled", notificationType: "aborted" },
		};
		await expect(api.ingest({ ...settle, attemptId: "superseded" })).resolves.toEqual({ ok: true });
		expect(manager.getSummary(summary.taskId)?.state).toBe("running");

		await expect(api.ingest(settle)).resolves.toEqual({ ok: true });
		const paused = manager.getSummary(summary.taskId);
		expect(paused).toMatchObject({ state: "paused", pid: summary.pid, reviewReason: null });
		expect(resolveTaskDisplayState("in_progress", paused)).toBe("paused");
		expect(sessionCanAcceptPrompt(paused)).toBe(true);
		expect(captureTaskTurnCheckpoint).not.toHaveBeenCalled();
		expect(broadcastTaskReadyForReview).not.toHaveBeenCalled();
		expect(fireReviewPullRequestLookup).not.toHaveBeenCalled();

		manager.writeInput(summary.taskId, Buffer.from("Resume\r"));
		expect(write).toHaveBeenCalledWith(Buffer.from("Resume\r"));
		await api.ingest({ ...scope, event: "to_in_progress", metadata: { source: "pi", hookEventName: "agent_start" } });
		expect(manager.getSummary(summary.taskId)).toMatchObject({ state: "running", pid: summary.pid });

		await api.ingest({ ...scope, event: "to_review", metadata: { source: "pi", hookEventName: "agent_settled" } });
		expect(manager.getSummary(summary.taskId)).toMatchObject({ state: "awaiting_review", reviewReason: "hook" });
		expect(broadcastTaskReadyForReview).toHaveBeenCalledWith(scope.workspaceId, scope.taskId);
	});

	it("treats ineligible hook transitions as successful no-ops", async () => {
		const manager = {
			getSummary: vi.fn(() => createSummary({ state: "running" })),
			transitionToReview: vi.fn(),
			transitionToRunning: vi.fn(),
			applyHookActivity: vi.fn(),
		} as unknown as TerminalSessionManager;

		const api = createHooksApi({
			getWorkspacePathById: vi.fn(() => "/tmp/repo"),
			ensureTerminalManagerForWorkspace: vi.fn(async () => manager),
			broadcastRuntimeWorkspaceStateUpdated: vi.fn(),
			broadcastTaskReadyForReview: vi.fn(),
		});

		const response = await api.ingest({
			taskId: "task-1",
			workspaceId: "workspace-1",
			event: "to_in_progress",
		});

		expect(response).toEqual({ ok: true });
		expect(manager.transitionToRunning).not.toHaveBeenCalled();
		expect(manager.transitionToReview).not.toHaveBeenCalled();
	});

	it("stores activity metadata without changing session state", async () => {
		const manager = {
			getSummary: vi.fn(() => createSummary({ state: "running" })),
			transitionToReview: vi.fn(),
			transitionToRunning: vi.fn(),
			applyHookActivity: vi.fn(),
			applyTurnCheckpoint: vi.fn(),
		} as unknown as TerminalSessionManager;

		const api = createHooksApi({
			getWorkspacePathById: vi.fn(() => "/tmp/repo"),
			ensureTerminalManagerForWorkspace: vi.fn(async () => manager),
			broadcastRuntimeWorkspaceStateUpdated: vi.fn(),
			broadcastTaskReadyForReview: vi.fn(),
		});

		const response = await api.ingest({
			taskId: "task-1",
			workspaceId: "workspace-1",
			event: "activity",
			metadata: {
				source: "claude",
				activityText: "Using Read",
			},
		});

		expect(response).toEqual({ ok: true });
		expect(manager.transitionToRunning).not.toHaveBeenCalled();
		expect(manager.transitionToReview).not.toHaveBeenCalled();
		expect(manager.applyHookActivity).toHaveBeenCalledWith("task-1", {
			source: "claude",
			activityText: "Using Read",
		});
	});

	it("captures a turn checkpoint when transitioning to review", async () => {
		const transitionedSummary = createSummary({
			state: "awaiting_review",
			reviewReason: "hook",
			latestTurnCheckpoint: {
				turn: 2,
				ref: "refs/kanban/checkpoints/task-1/turn/2",
				commit: "2222222",
				createdAt: 1,
			},
			previousTurnCheckpoint: {
				turn: 1,
				ref: "refs/kanban/checkpoints/task-1/turn/1",
				commit: "1111111",
				createdAt: 1,
			},
		});

		const manager = {
			getSummary: vi.fn(() => createSummary({ state: "running" })),
			transitionToReview: vi.fn(() => transitionedSummary),
			transitionToRunning: vi.fn(),
			applyHookActivity: vi.fn(),
			applyTurnCheckpoint: vi.fn(),
		} as unknown as TerminalSessionManager;

		const captureTaskTurnCheckpoint = vi.fn(async () => ({
			turn: 3,
			ref: "refs/kanban/checkpoints/task-1/turn/3",
			commit: "3333333",
			createdAt: Date.now(),
		}));
		const deleteTaskTurnCheckpointRef = vi.fn(async () => undefined);
		// ER-08: the completed-turn signal for hook-driven adapters.
		const onTurnCheckpointCaptured = vi.fn();

		const api = createHooksApi({
			getWorkspacePathById: vi.fn(() => "/tmp/repo"),
			ensureTerminalManagerForWorkspace: vi.fn(async () => manager),
			broadcastRuntimeWorkspaceStateUpdated: vi.fn(),
			broadcastTaskReadyForReview: vi.fn(),
			captureTaskTurnCheckpoint,
			deleteTaskTurnCheckpointRef,
			onTurnCheckpointCaptured,
		});

		const response = await api.ingest({
			taskId: "task-1",
			workspaceId: "workspace-1",
			event: "to_review",
		});

		expect(response).toEqual({ ok: true });
		expect(captureTaskTurnCheckpoint).toHaveBeenCalledWith({
			cwd: "/tmp/worktree",
			taskId: "task-1",
			turn: 3,
		});
		expect(manager.applyTurnCheckpoint).toHaveBeenCalledTimes(1);
		expect(deleteTaskTurnCheckpointRef).toHaveBeenCalledWith({
			cwd: "/tmp/worktree",
			ref: "refs/kanban/checkpoints/task-1/turn/1",
		});
		// ER-08: the follow signal carries the checkpoint pair behind Last Turn:
		// the pre-turn latest (the diff baseline) and the just-captured checkpoint.
		expect(onTurnCheckpointCaptured).toHaveBeenCalledTimes(1);
		expect(onTurnCheckpointCaptured).toHaveBeenCalledWith({
			workspaceId: "workspace-1",
			workspacePath: "/tmp/repo",
			taskId: "task-1",
			previousCheckpoint: {
				turn: 2,
				ref: "refs/kanban/checkpoints/task-1/turn/2",
				commit: "2222222",
				createdAt: 1,
			},
			latestCheckpoint: expect.objectContaining({ turn: 3, commit: "3333333" }),
		});
	});
});

// PRLINK-2: hook-detected PR URLs are recorded onto the card server-side.
// These tests touch real workspace state, so HOME/USERPROFILE are redirected
// to a temp dir (AGENTS.md).
describe("createHooksApi pull-request recording", () => {
	let tempHome: IsolatedHome | null = null;
	let sandboxRoot: ReturnType<typeof createTempDir> | null = null;
	let workspacePath: string;

	beforeEach(async () => {
		tempHome = isolateHome();
		sandboxRoot = createTempDir("kanban-hooks-pr-ws-");
		workspacePath = join(sandboxRoot.path, "project-a");
		mkdirSync(workspacePath, { recursive: true });
		const init = spawnSync("git", ["init"], {
			cwd: workspacePath,
			stdio: "ignore",
			env: createGitTestEnv(),
		});
		if (init.status !== 0) {
			throw new Error(`Failed to initialize git repository at ${workspacePath}`);
		}
		const board: RuntimeBoardData = {
			columns: [
				{
					id: "backlog",
					title: "Backlog",
					cards: [
						{
							id: "task-1",
							title: "Task",
							prompt: "Task prompt",
							startInPlanMode: false,
							baseRef: "main",
							createdAt: Date.now(),
							updatedAt: Date.now(),
						},
					],
				},
				{ id: "in_progress", title: "In Progress", cards: [] },
				{ id: "review", title: "Review", cards: [] },
				{ id: "trash", title: "Done", cards: [] },
			],
			dependencies: [],
		};
		const initial = await loadWorkspaceState(workspacePath);
		await saveWorkspaceState(workspacePath, { board, sessions: {}, expectedRevision: initial.revision });
	});

	afterEach(() => {
		releaseIsolatedHome(tempHome);
		tempHome = null;
		sandboxRoot?.cleanup();
		sandboxRoot = null;
	});

	function findCardPullRequests(board: RuntimeBoardData, taskId: string) {
		return board.columns.flatMap((column) => column.cards).find((card) => card.id === taskId)?.pullRequests;
	}

	function createApi(broadcast: (workspaceId: string, workspacePath: string) => void | Promise<void>) {
		const manager: TerminalSessionManager = {
			getSummary: vi.fn(() => createSummary({ state: "running" })),
			transitionToReview: vi.fn(),
			transitionToRunning: vi.fn(),
			applyHookActivity: vi.fn(),
		} as unknown as TerminalSessionManager;
		// The API fires recording off the hot path (never awaits it), so the
		// spy delegates to the real recorder and lets tests await completion
		// deterministically instead of racing the board file.
		let recordPromise: Promise<void> | null = null;
		return {
			manager,
			flushRecording: () => recordPromise ?? Promise.resolve(),
			api: createHooksApi({
				getWorkspacePathById: vi.fn(() => workspacePath),
				ensureTerminalManagerForWorkspace: vi.fn(async () => manager),
				broadcastRuntimeWorkspaceStateUpdated: broadcast,
				broadcastTaskReadyForReview: vi.fn(),
				recordHookPullRequests: vi.fn((input: RecordHookPullRequestsInput) => {
					recordPromise = recordHookPullRequests(input);
					return recordPromise;
				}),
			}),
		};
	}

	it("records PR URLs onto the card with source agent_tool and broadcasts on change", async () => {
		const broadcast = vi.fn();
		const { manager, api, flushRecording } = createApi(broadcast);

		// A running task receiving to_in_progress does not transition, so any
		// broadcast here must come from the PR recording itself.
		const response = await api.ingest({
			taskId: "task-1",
			workspaceId: "workspace-1",
			event: "to_in_progress",
			pullRequestUrls: ["https://github.com/owner/repo/pull/12/files"],
		});

		expect(response).toEqual({ ok: true });
		expect(manager.transitionToRunning).not.toHaveBeenCalled();
		await flushRecording();
		expect(broadcast).toHaveBeenCalledWith("workspace-1", workspacePath);

		const recorded = await loadWorkspaceState(workspacePath);
		const pullRequests = findCardPullRequests(recorded.board, "task-1");
		expect(pullRequests).toHaveLength(1);
		expect(pullRequests?.[0]).toMatchObject({
			provider: "github",
			host: "github.com",
			repository: "owner/repo",
			number: 12,
			url: "https://github.com/owner/repo/pull/12",
			source: "agent_tool",
		});
	});

	it("drops unparseable URLs without recording and still succeeds", async () => {
		const { api, flushRecording } = createApi(vi.fn());

		const response = await api.ingest({
			taskId: "task-1",
			workspaceId: "workspace-1",
			event: "activity",
			pullRequestUrls: [
				"not a url",
				"https://github.com/owner/repo/issues/3",
				"https://github.com/owner/repo/pull/new/branch",
			],
		});

		expect(response).toEqual({ ok: true });
		await flushRecording();
		const recorded = await loadWorkspaceState(workspacePath);
		expect(findCardPullRequests(recorded.board, "task-1")).toBeUndefined();
	});

	it("records PRs on non-transition events (asserts the board file, not the transition)", async () => {
		const broadcast = vi.fn();
		const { manager, api, flushRecording } = createApi(broadcast);

		const response = await api.ingest({
			taskId: "task-1",
			workspaceId: "workspace-1",
			event: "activity",
			pullRequestUrls: ["https://gitlab.com/group/repo/-/merge_requests/4"],
		});

		expect(response).toEqual({ ok: true });
		expect(manager.transitionToRunning).not.toHaveBeenCalled();
		expect(manager.transitionToReview).not.toHaveBeenCalled();
		await flushRecording();
		const recorded = await loadWorkspaceState(workspacePath);
		const pullRequests = findCardPullRequests(recorded.board, "task-1");
		expect(pullRequests?.map((pullRequest) => pullRequest.url)).toEqual([
			"https://gitlab.com/group/repo/-/merge_requests/4",
		]);
		expect(pullRequests?.[0]?.source).toBe("agent_tool");
	});

	it("does not bump the revision for duplicate URLs already recorded", async () => {
		const { api: firstApi, flushRecording: flushFirst } = createApi(vi.fn());

		const first = await firstApi.ingest({
			taskId: "task-1",
			workspaceId: "workspace-1",
			event: "activity",
			pullRequestUrls: ["https://github.com/owner/repo/pull/7"],
		});
		expect(first).toEqual({ ok: true });
		await flushFirst();
		const revisionAfterFirst = (await loadWorkspaceState(workspacePath)).revision;

		const broadcast = vi.fn();
		const { api: secondApi, flushRecording: flushSecond } = createApi(broadcast);
		const second = await secondApi.ingest({
			taskId: "task-1",
			workspaceId: "workspace-1",
			event: "activity",
			pullRequestUrls: ["https://github.com/owner/repo/pull/7#discussion_r1"],
		});

		expect(second).toEqual({ ok: true });
		await flushSecond();
		expect(broadcast).not.toHaveBeenCalled();
		const recorded = await loadWorkspaceState(workspacePath);
		expect(recorded.revision).toBe(revisionAfterFirst);
		expect(findCardPullRequests(recorded.board, "task-1")).toHaveLength(1);
	});
});

// PRLINK-5: hook-triggered review entry fires the best-effort branch lookup
// (fire-and-forget, injectable).
describe("createHooksApi review lookup trigger (PRLINK-5)", () => {
	function createApi(fireReviewPullRequestLookup: (input: { workspacePath: string; taskId: string }) => void) {
		const transitionedSummary = createSummary({ state: "awaiting_review", reviewReason: "hook" });
		const manager = {
			getSummary: vi.fn(() => createSummary({ state: "running" })),
			transitionToReview: vi.fn(() => transitionedSummary),
			transitionToRunning: vi.fn(),
			applyHookActivity: vi.fn(),
			applyTurnCheckpoint: vi.fn(),
		} as unknown as TerminalSessionManager;
		return {
			manager,
			api: createHooksApi({
				getWorkspacePathById: vi.fn(() => "/tmp/repo"),
				ensureTerminalManagerForWorkspace: vi.fn(async () => manager),
				broadcastRuntimeWorkspaceStateUpdated: vi.fn(),
				broadcastTaskReadyForReview: vi.fn(),
				captureTaskTurnCheckpoint: vi.fn(async () => ({
					turn: 1,
					ref: "refs/kanban/checkpoints/task-1/turn/1",
					commit: "1111111",
					createdAt: 1,
				})),
				deleteTaskTurnCheckpointRef: vi.fn(async () => undefined),
				fireReviewPullRequestLookup,
			}),
		};
	}

	it("fires the branch lookup exactly on to_review, not on other events", async () => {
		const fireReviewPullRequestLookup = vi.fn();
		const { api } = createApi(fireReviewPullRequestLookup);

		await api.ingest({
			taskId: "task-1",
			workspaceId: "workspace-1",
			event: "to_in_progress",
		});
		expect(fireReviewPullRequestLookup).not.toHaveBeenCalled();

		const response = await api.ingest({
			taskId: "task-1",
			workspaceId: "workspace-1",
			event: "to_review",
		});

		expect(response).toEqual({ ok: true });
		expect(fireReviewPullRequestLookup).toHaveBeenCalledTimes(1);
		expect(fireReviewPullRequestLookup).toHaveBeenCalledWith({
			workspacePath: "/tmp/repo",
			taskId: "task-1",
		});
	});
	describe("launch attempt ownership (AA-S1)", () => {
		function createAttemptManager(launchAttemptId: string | null) {
			const reviewedSummary: RuntimeTaskSessionSummary = {
				...createSummary({ state: "awaiting_review", reviewReason: "hook" }),
				launchAttemptId,
			};
			const manager = {
				getSummary: vi.fn(() => createSummary({ state: "running", launchAttemptId })),
				transitionToReview: vi.fn(() => reviewedSummary),
				transitionToRunning: vi.fn(),
				applyHookActivity: vi.fn(),
				applyTurnCheckpoint: vi.fn(),
			};
			const deps = {
				getWorkspacePathById: vi.fn(() => "/tmp/repo"),
				ensureTerminalManagerForWorkspace: vi.fn(async () => manager as unknown as TerminalSessionManager),
				broadcastRuntimeWorkspaceStateUpdated: vi.fn(),
				broadcastTaskReadyForReview: vi.fn(),
				captureTaskTurnCheckpoint: vi.fn(async () => ({
					turn: 1,
					ref: "refs/kanban/checkpoints/task-1/turn/1",
					commit: "1111111",
					createdAt: 1,
				})),
				deleteTaskTurnCheckpointRef: vi.fn(async () => undefined),
				// The branch lookup is fire-and-forget against the real workspace and is
				// asserted by the test above, so this suite never runs it.
				fireReviewPullRequestLookup: vi.fn(),
			};
			return { manager, deps, api: createHooksApi(deps) };
		}

		it("drops an event owned by a superseded attempt without touching the card", async () => {
			const { manager, deps, api } = createAttemptManager("attempt-2");

			// The hook is still acknowledged so the agent's own hook run does
			// not fail; only the card mutation is refused.
			const response = await api.ingest({
				taskId: "task-1",
				workspaceId: "workspace-1",
				event: "to_review",
				attemptId: "attempt-1",
				metadata: { source: "claude", activityText: "Waiting for review" },
			});

			expect(response).toEqual({ ok: true });
			expect(manager.transitionToReview).not.toHaveBeenCalled();
			expect(manager.applyHookActivity).not.toHaveBeenCalled();
			expect(deps.broadcastRuntimeWorkspaceStateUpdated).not.toHaveBeenCalled();
			expect(deps.broadcastTaskReadyForReview).not.toHaveBeenCalled();
		});

		it("applies an event from the attempt that is currently running", async () => {
			const { manager, api } = createAttemptManager("attempt-2");

			const response = await api.ingest({
				taskId: "task-1",
				workspaceId: "workspace-1",
				event: "to_review",
				attemptId: "attempt-2",
			});

			expect(response).toEqual({ ok: true });
			expect(manager.transitionToReview).toHaveBeenCalledWith("task-1", "hook");
		});

		it("still accepts events from an integration that sends no token", async () => {
			const { manager, api } = createAttemptManager("attempt-2");

			const response = await api.ingest({
				taskId: "task-1",
				workspaceId: "workspace-1",
				event: "to_review",
			});

			expect(response).toEqual({ ok: true });
			expect(manager.transitionToReview).toHaveBeenCalledWith("task-1", "hook");
		});
	});
});
describe("createHooksApi agent session identity (AA-O1a)", () => {
	let tempHome: IsolatedHome | null = null;

	// Only the session manager is stubbed here: the ingest path itself is real,
	// so it touches persisted workspace state and needs a temp HOME (AGENTS.md).
	beforeEach(() => {
		tempHome = isolateHome();
	});

	afterEach(() => {
		releaseIsolatedHome(tempHome);
		tempHome = null;
	});

	function createIdentityManager(options: { launchAttemptId?: string | null } = {}) {
		const launchAttemptId = options.launchAttemptId ?? "attempt-2";
		const reviewedSummary: RuntimeTaskSessionSummary = {
			...createSummary({ state: "awaiting_review", reviewReason: "hook" }),
			launchAttemptId,
		};
		const manager = {
			getSummary: vi.fn(() => createSummary({ state: "running", agentId: "opencode", launchAttemptId })),
			transitionToReview: vi.fn(() => reviewedSummary),
			transitionToRunning: vi.fn(),
			applyHookActivity: vi.fn(),
			applyTurnCheckpoint: vi.fn(),
			applyExternalSessionId: vi.fn(),
		};
		const deps = {
			getWorkspacePathById: vi.fn(() => "/tmp/repo"),
			ensureTerminalManagerForWorkspace: vi.fn(async () => manager as unknown as TerminalSessionManager),
			broadcastRuntimeWorkspaceStateUpdated: vi.fn(),
			broadcastTaskReadyForReview: vi.fn(),
			captureTaskTurnCheckpoint: vi.fn(async () => ({
				turn: 1,
				ref: "refs/kanban/checkpoints/task-1/turn/1",
				commit: "1111111",
				createdAt: 1,
			})),
			deleteTaskTurnCheckpointRef: vi.fn(async () => undefined),
			// The branch lookup is fire-and-forget against the real workspace; the
			// PRLINK-5 suite covers it, so this one never runs it.
			fireReviewPullRequestLookup: vi.fn(),
		};
		return { manager, api: createHooksApi(deps) };
	}

	it("remembers the session id for exact resume", async () => {
		const { manager, api } = createIdentityManager();

		await api.ingest({
			taskId: "task-1",
			workspaceId: "workspace-1",
			event: "to_review",
			attemptId: "attempt-2",
			sessionId: "ses_08f7c2a9b1eF4d",
			metadata: { source: "opencode", hookEventName: "session.idle" },
		});
		// Plain activity carries the id too, so a card that never reached a review
		// still knows which conversation to resume.
		await api.ingest({
			taskId: "task-1",
			workspaceId: "workspace-1",
			event: "activity",
			attemptId: "attempt-2",
			sessionId: "ses_08f7c2a9b1eF4d",
			metadata: { source: "opencode", hookEventName: "BeforeTool", toolName: "bash" },
		});

		expect(manager.applyExternalSessionId).toHaveBeenCalledTimes(2);
		expect(manager.applyExternalSessionId).toHaveBeenLastCalledWith("task-1", "ses_08f7c2a9b1eF4d");
	});

	it("refuses a superseded attempt's session id", async () => {
		const { manager, api } = createIdentityManager();

		const response = await api.ingest({
			taskId: "task-1",
			workspaceId: "workspace-1",
			event: "to_review",
			attemptId: "attempt-1",
			sessionId: "ses_aabbccddeeff",
			metadata: { source: "opencode" },
		});

		// A stale event would otherwise rebind the card to another task's chat.
		expect(response).toEqual({ ok: true });
		expect(manager.applyExternalSessionId).not.toHaveBeenCalled();
	});

	it("parks a failed turn with the error reason instead of finishing it", async () => {
		const { manager, api } = createIdentityManager();

		await api.ingest({
			taskId: "task-1",
			workspaceId: "workspace-1",
			event: "to_review",
			attemptId: "attempt-2",
			metadata: { source: "opencode", hookEventName: "session.error", notificationType: "error" },
		});

		expect(manager.transitionToReview).toHaveBeenCalledWith("task-1", "error");
	});

	it("marks a waiting approval as attention rather than completion", async () => {
		const { manager, api } = createIdentityManager();

		await api.ingest({
			taskId: "task-1",
			workspaceId: "workspace-1",
			event: "to_review",
			attemptId: "attempt-2",
			metadata: { source: "opencode", hookEventName: "PermissionRequest", notificationType: "permission.asked" },
		});

		expect(manager.transitionToReview).toHaveBeenCalledWith("task-1", "attention");
	});
});
describe("createHooksApi review reasons through the real session manager (AA-O1)", () => {
	let tempHome: IsolatedHome | null = null;

	// These run the real state machine on the real ingest path, so neither the
	// workspace state nor the fire-and-forget branch lookup may reach the
	// developer's machine (AGENTS.md).
	beforeEach(() => {
		tempHome = isolateHome();
	});

	afterEach(() => {
		releaseIsolatedHome(tempHome);
		tempHome = null;
	});

	// Every other suite here stubs the manager, which is exactly how a reason that
	// dies inside `transitionToReview` stayed invisible: the call was recorded with
	// the right argument while the card never moved. These run the real state
	// machine, so the summary has to end up holding the reason the bridge claimed.
	function createLiveManager(summary: RuntimeTaskSessionSummary) {
		const manager = new TerminalSessionManager();
		manager.hydrateFromRecord({ [summary.taskId]: summary });
		const api = createHooksApi({
			getWorkspacePathById: vi.fn(() => "/tmp/repo"),
			ensureTerminalManagerForWorkspace: vi.fn(async () => manager),
			broadcastRuntimeWorkspaceStateUpdated: vi.fn(),
			broadcastTaskReadyForReview: vi.fn(),
			captureTaskTurnCheckpoint: vi.fn(async () => ({
				turn: 1,
				ref: "refs/kanban/checkpoints/task-1/turn/1",
				commit: "1111111",
				createdAt: 1,
			})),
			deleteTaskTurnCheckpointRef: vi.fn(async () => undefined),
			fireReviewPullRequestLookup: vi.fn(),
		});
		return { manager, api };
	}

	it("parks the card as an error rather than a finished turn", async () => {
		const { manager, api } = createLiveManager(createSummary({ state: "running", agentId: "opencode" }));

		const response = await api.ingest({
			taskId: "task-1",
			workspaceId: "workspace-1",
			event: "to_review",
			metadata: { source: "opencode", hookEventName: "session.error", notificationType: "error" },
		});

		expect(response).toEqual({ ok: true });
		expect(manager.getSummary("task-1")?.state).toBe("awaiting_review");
		expect(manager.getSummary("task-1")?.reviewReason).toBe("error");
	});

	it("treats a Pi extension dialog as attention, not a completed repair turn", async () => {
		const { manager, api } = createLiveManager(createSummary({ state: "running", agentId: "pi" }));
		await api.ingest({
			taskId: "task-1",
			workspaceId: "workspace-1",
			event: "to_review",
			metadata: {
				source: "pi",
				hookEventName: "ui_prompt_start",
				notificationType: "permission_prompt",
			},
		});
		expect(manager.getSummary("task-1")?.state).toBe("awaiting_review");
		expect(manager.getSummary("task-1")?.reviewReason).toBe("attention");
		await api.ingest({
			taskId: "task-1",
			workspaceId: "workspace-1",
			event: "to_in_progress",
			metadata: { source: "pi", hookEventName: "ui_prompt_end" },
		});
		expect(manager.getSummary("task-1")?.state).toBe("running");
	});

	it("parks a waiting approval as attention and lets the answer move the card again", async () => {
		const { manager, api } = createLiveManager(createSummary({ state: "running", agentId: "opencode" }));

		await api.ingest({
			taskId: "task-1",
			workspaceId: "workspace-1",
			event: "to_review",
			metadata: { source: "opencode", hookEventName: "PermissionRequest", notificationType: "permission.asked" },
		});
		expect(manager.getSummary("task-1")?.reviewReason).toBe("attention");

		// Answering the approval is enough on its own: the card only leaves the
		// parked state because the recorded reason is one a paused turn can return
		// from, which is what an approval pause is.
		await api.ingest({
			taskId: "task-1",
			workspaceId: "workspace-1",
			event: "to_in_progress",
			metadata: { source: "opencode", hookEventName: "BeforeTool" },
		});
		expect(manager.getSummary("task-1")?.state).toBe("running");
		expect(manager.getSummary("task-1")?.reviewReason).toBeNull();
	});

	it("keeps an ordinary completion on the hook reason", async () => {
		const { manager, api } = createLiveManager(createSummary({ state: "running", agentId: "opencode" }));

		await api.ingest({
			taskId: "task-1",
			workspaceId: "workspace-1",
			event: "to_review",
			metadata: { source: "opencode", hookEventName: "session.idle", finalMessage: "12 tests pass." },
		});

		expect(manager.getSummary("task-1")?.state).toBe("awaiting_review");
		expect(manager.getSummary("task-1")?.reviewReason).toBe("hook");
	});
});

describe("createHooksApi Vibe publication capture", () => {
	it("records Vibe post-tool evidence before acknowledging the hook", async () => {
		const manager = {
			getSummary: vi.fn(() => createSummary({ state: "running", agentId: "vibe" })),
			applyHookActivity: vi.fn(),
		} as unknown as TerminalSessionManager;
		const recordTerminalPublicationToolEvent = vi.fn(async () => undefined);
		const api = createHooksApi({
			getWorkspacePathById: vi.fn(() => "/tmp/repo"),
			ensureTerminalManagerForWorkspace: vi.fn(async () => manager),
			broadcastRuntimeWorkspaceStateUpdated: vi.fn(),
			broadcastTaskReadyForReview: vi.fn(),
			recordTerminalPublicationToolEvent,
		});

		const response = await api.ingest({
			taskId: "task-1",
			workspaceId: "workspace-1",
			event: "activity",
			metadata: { source: "vibe", hookEventName: "post_tool" },
			publicationTool: {
				phase: "finished",
				toolCallId: "call-1",
				toolName: "bash",
				commands: ["gh pr create --title 'Vibe task' --body 'Done'"],
				output: "https://github.com/owner/repo/pull/188",
				error: null,
			},
		});

		expect(response).toEqual({ ok: true });
		expect(recordTerminalPublicationToolEvent).toHaveBeenCalledWith({
			workspaceId: "workspace-1",
			workspacePath: "/tmp/repo",
			taskId: "task-1",
			phase: "finished",
			toolCallId: "call-1",
			toolName: "bash",
			commands: ["gh pr create --title 'Vibe task' --body 'Done'"],
			output: "https://github.com/owner/repo/pull/188",
			error: null,
		});
	});
});
