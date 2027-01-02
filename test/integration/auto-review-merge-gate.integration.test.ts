// AUTOREV-06: fake-GitHub integration coverage for the auto-review merge
// gate. A real coordinator drives a fake GitHub adapter and an in-memory
// record store; the auto-review durable runs and the server rollout mode
// are injected so the AM-3 eligibility consumer applies (or skips) the
// fail-closed auto-review merge gate before handing off to the AM-4
// executor. The merge-completion consumer remains the sole Done/successor
// pathway.

import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type {
	AutoMergePolicy,
	AutoReviewRunReceipt,
	GitHubPrTaskBinding,
	GitHubPrTrackingRecord,
	RuntimeAutoReviewRolloutMode,
	RuntimeBoardCard,
	RuntimeBoardData,
	RuntimeTaskPullRequest,
} from "../../src/core/api-contract";
import { prepareAutoMergeArming } from "../../src/pr-tracking/auto-merge-arming";
import { registerAutoMergeConsumer } from "../../src/pr-tracking/auto-merge-eligibility";
import { createAutoMergeExecutor } from "../../src/pr-tracking/auto-merge-executor";
import type {
	AccessScope,
	AccessScopeResult,
	FeedbackReadResult,
	GitHubGhAdapter,
	MergeWriteOutcome,
	MetadataReadResult,
} from "../../src/pr-tracking/github-gh-adapter";
import { InMemoryPrRecordStore } from "../../src/pr-tracking/in-memory-pr-record-store";
import { PrConsumerRegistry } from "../../src/pr-tracking/pr-consumer-registry";
import { type PrMergeCompletionDeps, registerMergeCompletionConsumer } from "../../src/pr-tracking/pr-merge-completion";
import type { PrBoardSnapshot } from "../../src/pr-tracking/pr-owner-selection";
import { normalizePrMetadata } from "../../src/pr-tracking/pr-snapshots";
import { reconcileTaskSubscriptions } from "../../src/pr-tracking/pr-task-subscriptions";
import { createPrTrackingCoordinator, type PrTrackingCoordinator } from "../../src/pr-tracking/pr-tracking-coordinator";

const BASE_TIME = 1_700_000_000_000;
const POLL_MS = 60_000;
const WORKSPACE_ID = "ws-1";
const TASK_ID = "task-1";
const SUCCESSOR_ID = "task-2";
const PR_KEY = "github|github.com|cline/kanban|49";
const HEAD_SHA = "1111111111111111111111111111111111111111";
const BASE_SHA = "2222222222222222222222222222222222222222";
const MERGE_COMMIT = "3333333333333333333333333333333333333333";
const SCOPE: AccessScope = { accessScopeId: "scope-1", login: "bot", tokenSource: "GH_TOKEN" };
const POLICY: AutoMergePolicy = {
	repository: "cline/kanban",
	requiredChecks: ["ci"],
	mergeMethod: "squash",
	revision: 1,
	updatedAt: BASE_TIME,
};

const PR_LINK: RuntimeTaskPullRequest = {
	provider: "github",
	host: "github.com",
	repository: "cline/kanban",
	number: 49,
	url: "https://github.com/cline/kanban/pull/49",
	source: "agent_tool",
	createdAt: BASE_TIME - 10_000,
};

function makeCard(overrides: Partial<RuntimeBoardCard> = {}): RuntimeBoardCard {
	return {
		id: TASK_ID,
		title: "Task 1",
		prompt: "do the thing",
		startInPlanMode: false,
		autoReviewEnabled: false,
		baseRef: "main",
		autoFinishOnMerge: true,
		createdAt: BASE_TIME - 2_000_000,
		updatedAt: BASE_TIME - 2_000_000,
		pullRequests: [PR_LINK],
		...overrides,
	};
}

function makeBoard(card: RuntimeBoardCard): RuntimeBoardData {
	const columns: Array<{ id: RuntimeBoardData["columns"][number]["id"]; title: string; cards: RuntimeBoardCard[] }> = [
		{ id: "backlog", title: "Backlog", cards: [] },
		{ id: "in_progress", title: "In Progress", cards: [] },
		{ id: "review", title: "In Review", cards: [] },
		{ id: "done", title: "Done", cards: [] },
		{ id: "trash", title: "Trash", cards: [] },
	];
	columns.find((column) => column.id === "review")?.cards.push(card);
	return { columns, dependencies: [] };
}

function makeAutoReviewRun(overrides: Partial<AutoReviewRunReceipt> = {}): AutoReviewRunReceipt {
	return {
		schemaVersion: 1,
		fingerprint: "fp-1",
		canonicalPrKey: PR_KEY,
		workspaceId: WORKSPACE_ID,
		taskId: TASK_ID,
		headSha: HEAD_SHA,
		baseSha: BASE_SHA,
		mergeBaseSha: BASE_SHA,
		harnessId: "pi",
		harnessRevision: "rev-1",
		promptRevision: "prompt-1",
		canApprove: true,
		accessScopeId: "scope-1",
		ciPolicy: { state: "inherit", policyRevision: 1, monitoredChecks: ["ci"] },
		state: "submitted",
		reason: "approved",
		attempt: 1,
		launchedAt: BASE_TIME - 5_000,
		createdAt: BASE_TIME - 10_000,
		updatedAt: BASE_TIME - 1_000,
		publicationJournal: {
			schemaVersion: 1,
			canonicalPrKey: PR_KEY,
			fingerprint: "fp-1",
			publicationMarker: "marker-1",
			candidateDigest: "digest-1",
			repository: "cline/kanban",
			prNumber: 49,
			headSha: HEAD_SHA,
			baseSha: BASE_SHA,
			actorLogin: "reviewer-bot",
			accessScopeId: "scope-1",
			event: "APPROVE",
			journaledAt: BASE_TIME - 2_000,
			published: true,
			reviewId: 123,
			readBackState: "APPROVED",
			error: null,
		},
		...overrides,
	};
}

interface HarnessOptions {
	rolloutMode?: RuntimeAutoReviewRolloutMode;
	autoReviewEnabled?: boolean;
	autoReviewRuns?: AutoReviewRunReceipt[];
}

interface Harness {
	coordinator: PrTrackingCoordinator;
	store: InMemoryPrRecordStore;
	remote: { merged: boolean };
	mergeWrites: Array<{ expectedHeadSha: string; mergeMethod: string }>;
	completeTaskCalls: Array<{ workspaceId: string; taskId: string }>;
	dispatchCalls: Array<{ workspaceId: string; taskId: string; readyTaskIds: string[] }>;
	warnings: string[];
	subscribe: () => Promise<void>;
}

function makeMetadata(merged: boolean): MetadataReadResult {
	const raw = merged
		? {
				state: "closed",
				merged: true,
				node_id: "PR_49",
				head: { sha: HEAD_SHA, ref: "task-branch", repo: { full_name: "cline/kanban" } },
				base: { ref: "main", sha: BASE_SHA, repo: { full_name: "cline/kanban" } },
				user: { login: "author-1", type: "User" },
				mergeable: true,
				mergeable_state: "clean",
				merged_at: new Date(BASE_TIME + 1000).toISOString(),
				merge_commit_sha: MERGE_COMMIT,
			}
		: {
				state: "open",
				merged: false,
				node_id: "PR_49",
				head: { sha: HEAD_SHA, ref: "task-branch", repo: { full_name: "cline/kanban" } },
				base: { ref: "main", sha: BASE_SHA, repo: { full_name: "cline/kanban" } },
				user: { login: "author-1", type: "User" },
				mergeable: true,
				mergeable_state: "clean",
			};
	return {
		kind: "ok",
		metadata: normalizePrMetadata(raw, SCOPE.accessScopeId, Date.now()),
		nodeId: "PR_49",
		bodyDigest: `digest-${merged ? "merged" : "open"}`,
	};
}

function makeHarness(root: string, options: HarnessOptions = {}): Harness {
	const rolloutMode = options.rolloutMode ?? "off";
	const autoReviewEnabled = options.autoReviewEnabled ?? true;
	const autoReviewRuns = options.autoReviewRuns ?? [];
	const remote: { merged: boolean } = { merged: false };
	const mergeWrites: Array<{ expectedHeadSha: string; mergeMethod: string }> = [];
	const completeTaskCalls: Array<{ workspaceId: string; taskId: string }> = [];
	const dispatchCalls: Array<{ workspaceId: string; taskId: string; readyTaskIds: string[] }> = [];
	const warnings: string[] = [];
	const store = new InMemoryPrRecordStore({ now: () => Date.now() });
	let card = makeCard({ autoPrReviewEnabled: autoReviewEnabled });
	const boards: PrBoardSnapshot[] = [{ workspaceId: WORKSPACE_ID, board: makeBoard(card) }];

	const fakeAdapter = {
		resolveAccessScope: async (): Promise<AccessScopeResult> => ({ ok: true, scope: SCOPE }),
		readPrMetadata: async (): Promise<MetadataReadResult> => makeMetadata(remote.merged),
		readRestListSource: async (): Promise<FeedbackReadResult> => ({ kind: "ok", events: [], bodyDigest: "empty" }),
		readReviewThreads: async (): Promise<FeedbackReadResult> => ({
			kind: "ok_threads",
			threads: new Map(),
		}),
		readRawRestList: async (
			endpointBase: string,
		): Promise<{ kind: "ok"; items: unknown[] } | { kind: "failed"; failure: unknown }> => {
			if (endpointBase.includes("/pulls/49/reviews")) {
				return {
					kind: "ok",
					items: [
						{
							id: "rev-1",
							state: "APPROVED",
							user: { login: "reviewer-1", type: "User" },
							commit_id: HEAD_SHA,
							submitted_at: new Date(BASE_TIME - 5_000).toISOString(),
						},
					],
				};
			}
			if (endpointBase.includes("/check-runs")) {
				return {
					kind: "ok",
					items: [
						{
							id: 100,
							name: "ci",
							status: "completed",
							conclusion: "success",
							head_sha: HEAD_SHA,
							completed_at: new Date(BASE_TIME - 5_000).toISOString(),
							app: { id: 123 },
						},
					],
				};
			}
			return { kind: "ok", items: [] };
		},
		readCommitStatuses: async (): Promise<{
			kind: "ok";
			aggregateState: string | null;
			totalCount: number | null;
			statuses: unknown[];
		}> => ({
			kind: "ok",
			aggregateState: "success",
			totalCount: 0,
			statuses: [],
		}),
		mergePullRequest: async (
			_parsed: unknown,
			mergeOptions: { expectedHeadSha: string; mergeMethod: string },
		): Promise<MergeWriteOutcome> => {
			mergeWrites.push({ expectedHeadSha: mergeOptions.expectedHeadSha, mergeMethod: mergeOptions.mergeMethod });
			remote.merged = true;
			return { kind: "merged", mergeCommitSha: MERGE_COMMIT };
		},
	};

	const registry = new PrConsumerRegistry({ now: () => Date.now() });
	const mergeCompletionDeps: PrMergeCompletionDeps = {
		store,
		getTaskCard: async () => ({ card, columnId: "review" }),
		isTaskWriterActive: async () => false,
		completeTask: async (workspaceId: string, taskId: string) => {
			completeTaskCalls.push({ workspaceId, taskId });
			return [SUCCESSOR_ID];
		},
		dispatchSuccessors: async (workspaceId: string, taskId: string, readyTaskIds: string[]) => {
			dispatchCalls.push({ workspaceId, taskId, readyTaskIds });
		},
		inspectWorktree: async () => ({
			worktreePath: null,
			worktreeHead: null,
			baseSha: BASE_SHA,
			baseContainsMerge: true,
			dirty: false,
			aheadOfBase: 0,
		}),
		warn: (message: string) => {
			warnings.push(message);
		},
	};
	registerMergeCompletionConsumer(registry, mergeCompletionDeps);

	const coordinator = createPrTrackingCoordinator({
		adapter: fakeAdapter as unknown as GitHubGhAdapter,
		store,
		consumerRegistry: registry,
		listManagedWorkspaceBoards: async () => boards,
		now: () => Date.now(),
		random: () => 0,
		schedulerLockRequest: {
			path: join(root, "scheduler"),
			type: "directory",
			lockfilePath: join(root, "scheduler", ".scheduler.lock"),
		},
		logError: (message: string) => {
			warnings.push(message);
		},
	});

	const executor = createAutoMergeExecutor({
		store,
		getCoordinator: () => coordinator,
		getTaskCard: async () => ({ card, columnId: "review" }),
		listBoards: async () => boards,
		loadPolicy: async () => POLICY,
		getRolloutMode: () => rolloutMode,
		isTaskWriterActive: () => false,
		adapter: fakeAdapter as unknown as GitHubGhAdapter,
		warn: (message: string) => {
			warnings.push(message);
		},
		now: () => Date.now(),
	});

	registerAutoMergeConsumer(registry, {
		store,
		getCoordinator: () => coordinator,
		getTaskCard: async () => ({ card, columnId: "review" }),
		listBoards: async () => boards,
		loadPolicy: async () => POLICY,
		getRolloutMode: () => rolloutMode,
		isTaskWriterActive: () => false,
		onEligible: (handoff) => {
			void executor.execute(handoff).catch(() => undefined);
		},
		warn: (message: string) => {
			warnings.push(message);
		},
		now: () => Date.now(),
	});

	return {
		coordinator,
		store,
		remote,
		mergeWrites,
		completeTaskCalls,
		dispatchCalls,
		warnings,
		subscribe: async () => {
			await reconcileTaskSubscriptions(coordinator, {
				listBoards: async () => boards,
				installedConsumers: () => ({ comments: true, mergeCompletion: true, autoMerge: true, autoReview: false }),
				prepareBoard: async (snapshot) => {
					const arm = await prepareAutoMergeArming(snapshot.board, async () => POLICY);
					const board = arm?.(snapshot.board) ?? snapshot.board;
					const ready = board.columns.flatMap((column) => column.cards).find((item) => item.id === TASK_ID);
					if (ready) card = ready;
					return { ...snapshot, board };
				},
			});
			// Persist the auto-review runs on the record so the gate can read
			// them during eligibility evaluation.
			if (autoReviewRuns.length > 0) {
				await store.updateRecord(PR_KEY, undefined, (record) => ({
					...record,
					autoReview: { schemaVersion: 1, episode: null, runs: autoReviewRuns },
				}));
			}
		},
	};
}

let root: string;
let home: string;
let homeBackup: string | undefined;
let userBackup: string | undefined;

beforeEach(() => {
	root = mkdtempSync(join(tmpdir(), "ar6-gate-"));
	mkdirSync(join(root, "scheduler"));
	home = mkdtempSync(join(tmpdir(), "ar6-gate-home-"));
	homeBackup = process.env.HOME;
	userBackup = process.env.USERPROFILE;
	process.env.HOME = home;
	if (process.platform === "win32") {
		process.env.USERPROFILE = home;
	}
	vi.useFakeTimers();
	vi.setSystemTime(BASE_TIME);
});

afterEach(async () => {
	vi.useRealTimers();
	rmSync(root, { recursive: true, force: true });
	rmSync(home, { recursive: true, force: true });
	if (homeBackup === undefined) {
		delete process.env.HOME;
	} else {
		process.env.HOME = homeBackup;
	}
	if (userBackup === undefined) {
		delete process.env.USERPROFILE;
	} else {
		process.env.USERPROFILE = userBackup;
	}
});

/** Flush pending async work (real fs I/O) without crossing a poll boundary. */
async function settle(iterations = 120): Promise<void> {
	for (let i = 0; i < iterations; i += 1) {
		await vi.advanceTimersByTimeAsync(25);
	}
}

/** Advance one poll interval and let the resulting cycle complete. */
async function pollOnce(): Promise<void> {
	await vi.advanceTimersByTimeAsync(POLL_MS);
	await settle();
}

/**
 * Poll a probe (advancing the fake clock in settle windows) until it passes
 * or the budget of settle windows is exhausted.
 */
async function waitUntil(probe: () => Promise<boolean>, maxSettles = 40): Promise<boolean> {
	for (let i = 0; i < maxSettles; i += 1) {
		await settle();
		if (await probe()) {
			return true;
		}
	}
	return probe();
}

function findBinding(record: GitHubPrTrackingRecord): GitHubPrTaskBinding | undefined {
	return record.taskBindings.find((item) => item.workspaceId === WORKSPACE_ID && item.taskId === TASK_ID);
}

describe("AUTOREV-06: auto-review merge gate (fake GitHub)", () => {
	it("blocks merge when rollout is active and a review run is still running", async () => {
		const harness = makeHarness(root, {
			rolloutMode: "active",
			autoReviewEnabled: true,
			autoReviewRuns: [makeAutoReviewRun({ state: "running", publicationJournal: null, reason: null })],
		});
		const coordinator = harness.coordinator;
		try {
			await harness.subscribe();
			await pollOnce();

			// The gate blocks: no merge write, no completion.
			expect(harness.remote.merged).toBe(false);
			expect(harness.mergeWrites).toEqual([]);
			expect(harness.completeTaskCalls).toEqual([]);

			const loaded = await harness.store.loadRecord(PR_KEY);
			expect(loaded.ok).toBe(true);
			if (!loaded.ok) {
				return;
			}
			const binding = findBinding(loaded.record);
			expect(binding?.autoMerge?.kind).toBe("blocked");
			expect(binding?.autoMerge?.codes).toContain("auto_review_pending");
		} finally {
			await coordinator.stop();
			await settle();
		}
	});

	it("allows merge when rollout is active and the latest run has a valid APPROVED receipt", async () => {
		const harness = makeHarness(root, {
			rolloutMode: "active",
			autoReviewEnabled: true,
			autoReviewRuns: [makeAutoReviewRun()],
		});
		const coordinator = harness.coordinator;
		try {
			await harness.subscribe();
			await pollOnce();

			// The gate passes: the fenced merge write lands and is confirmed.
			expect(harness.remote.merged).toBe(true);
			expect(harness.mergeWrites).toEqual([{ expectedHeadSha: HEAD_SHA, mergeMethod: "squash" }]);

			const confirmed = await waitUntil(async () => {
				const loaded = await harness.store.loadRecord(PR_KEY);
				return loaded.ok && findBinding(loaded.record)?.autoMergeAttempt?.state === "merged_confirmed";
			});
			expect(confirmed).toBe(true);

			// The merge-completion consumer (sole Done pathway) completes on
			// the next poll after the remote merge is observed.
			await pollOnce();
			expect(harness.completeTaskCalls).toEqual([{ workspaceId: WORKSPACE_ID, taskId: TASK_ID }]);
			expect(harness.dispatchCalls).toEqual([
				{ workspaceId: WORKSPACE_ID, taskId: TASK_ID, readyTaskIds: [SUCCESSOR_ID] },
			]);
		} finally {
			await coordinator.stop();
			await settle();
		}
	});

	it("is a no-op when rollout is off even with a pending run", async () => {
		const harness = makeHarness(root, {
			rolloutMode: "off",
			autoReviewEnabled: true,
			autoReviewRuns: [makeAutoReviewRun({ state: "running", publicationJournal: null, reason: null })],
		});
		const coordinator = harness.coordinator;
		try {
			await harness.subscribe();
			await pollOnce();

			// Existing AM-3/AM-4 behavior is unchanged: the merge proceeds.
			expect(harness.remote.merged).toBe(true);
			expect(harness.mergeWrites).toEqual([{ expectedHeadSha: HEAD_SHA, mergeMethod: "squash" }]);
		} finally {
			await coordinator.stop();
			await settle();
		}
	});

	it("is a no-op when the per-card auto-review setting is disabled", async () => {
		const harness = makeHarness(root, {
			rolloutMode: "active",
			autoReviewEnabled: false,
			autoReviewRuns: [makeAutoReviewRun({ state: "running", publicationJournal: null, reason: null })],
		});
		const coordinator = harness.coordinator;
		try {
			await harness.subscribe();
			await pollOnce();

			// The gate is skipped: existing AM-3/AM-4 behavior is unchanged.
			expect(harness.remote.merged).toBe(true);
			expect(harness.mergeWrites).toEqual([{ expectedHeadSha: HEAD_SHA, mergeMethod: "squash" }]);
		} finally {
			await coordinator.stop();
			await settle();
		}
	});

	it("blocks merge when the latest submitted run is a COMMENT (not approved)", async () => {
		const harness = makeHarness(root, {
			rolloutMode: "active",
			autoReviewEnabled: true,
			autoReviewRuns: [
				makeAutoReviewRun({
					reason: "commented",
					publicationJournal: {
						schemaVersion: 1,
						canonicalPrKey: PR_KEY,
						fingerprint: "fp-1",
						publicationMarker: "marker-1",
						candidateDigest: "digest-1",
						repository: "cline/kanban",
						prNumber: 49,
						headSha: HEAD_SHA,
						baseSha: BASE_SHA,
						actorLogin: "reviewer-bot",
						accessScopeId: "scope-1",
						event: "COMMENT",
						journaledAt: BASE_TIME - 2_000,
						published: true,
						reviewId: 124,
						readBackState: "COMMENTED",
						error: null,
					},
				}),
			],
		});
		const coordinator = harness.coordinator;
		try {
			await harness.subscribe();
			await pollOnce();

			expect(harness.remote.merged).toBe(false);
			expect(harness.mergeWrites).toEqual([]);

			const loaded = await harness.store.loadRecord(PR_KEY);
			expect(loaded.ok).toBe(true);
			if (!loaded.ok) {
				return;
			}
			const binding = findBinding(loaded.record);
			expect(binding?.autoMerge?.kind).toBe("blocked");
			expect(binding?.autoMerge?.codes).toContain("auto_review_not_approved");
		} finally {
			await coordinator.stop();
			await settle();
		}
	});
});
