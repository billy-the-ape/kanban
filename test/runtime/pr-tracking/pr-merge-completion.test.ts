import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { GitHubPrMetadataSnapshot, RuntimeBoardCard, RuntimeBoardColumnId } from "../../../src/core/api-contract";
import { GITHUB_PR_TRACKING_RECORD_SCHEMA_VERSION } from "../../../src/core/api-contract";
import type {
	AccessScope,
	AccessScopeResult,
	FeedbackReadResult,
	GitHubGhAdapter,
	MetadataReadResult,
} from "../../../src/pr-tracking/github-gh-adapter";
import { InMemoryPrRecordStore } from "../../../src/pr-tracking/in-memory-pr-record-store";
import { type PrConsumerObservation, PrConsumerRegistry } from "../../../src/pr-tracking/pr-consumer-registry";
import {
	type PrMergeCompletionDeps,
	reconcileMergeCompletion,
	registerMergeCompletionConsumer,
} from "../../../src/pr-tracking/pr-merge-completion";
import type { PrRecordIdentity } from "../../../src/pr-tracking/pr-record-store";
import { releasePrOperation, reservePrOperation } from "../../../src/pr-tracking/pr-reservations";
import { normalizePrMetadata } from "../../../src/pr-tracking/pr-snapshots";
import {
	createPrTrackingCoordinator,
	type PrTrackingCoordinator,
	type PrTrackingSubscriptionDescriptor,
} from "../../../src/pr-tracking/pr-tracking-coordinator";

const PR_KEY = "github|github.com|cline/kanban|49";
const RECORD_IDENTITY: PrRecordIdentity = {
	canonicalPrKey: PR_KEY,
	provider: "github",
	host: "github.com",
	repository: "cline/kanban",
	number: 49,
};
const TASK = { workspaceId: "ws-1", taskId: "task-1" };
const NOW = 1_700_000_100_000;
const POLL_MS = 60_000;

function makeMergedMetadata(overrides: Partial<GitHubPrMetadataSnapshot> = {}): GitHubPrMetadataSnapshot {
	return {
		accessScopeId: "scope-1",
		checkedAt: NOW,
		state: "merged",
		headRepository: "fork/kanban",
		headRef: "feat/branch",
		baseRepository: "cline/kanban",
		baseRef: "main",
		headSha: "headsha1",
		mergedAt: NOW - 1000,
		mergeCommitSha: "mergesha1",
		...overrides,
	};
}

function makeCard(overrides: Partial<RuntimeBoardCard> = {}): RuntimeBoardCard {
	return {
		id: TASK.taskId,
		title: "Task 1",
		prompt: "do the thing",
		startInPlanMode: false,
		baseRef: "main",
		autoFinishOnMerge: true,
		createdAt: NOW - 100_000,
		updatedAt: NOW - 100_000,
		...overrides,
	};
}

/**
 * A fresh in-memory store with a record carrying a verified head mapping
 * (required for merge_completion reservations) and the task's binding.
 */
async function makeStore(): Promise<InMemoryPrRecordStore> {
	const store = new InMemoryPrRecordStore({ now: () => NOW });
	await store.createRecord(RECORD_IDENTITY);
	await store.setMetadataSnapshot(PR_KEY, makeMergedMetadata());
	await store.upsertTaskBinding(PR_KEY, TASK);
	return store;
}

function makeObservation(
	record: { taskBindings: unknown[]; canonicalPrKey: string },
	metadata: GitHubPrMetadataSnapshot = makeMergedMetadata(),
): PrConsumerObservation {
	return {
		task: TASK,
		record: record as unknown as PrConsumerObservation["record"],
		snapshot: {
			canonicalPrKey: PR_KEY,
			accessScopeId: metadata.accessScopeId,
			checkedAt: NOW,
			metadata,
			feedback: null,
			feedbackCompleteness: null,
		},
		installedConsumers: { comments: false, mergeCompletion: true, autoMerge: false, autoReview: false },
		consumers: { comments: false, mergeCompletion: false, autoMerge: false, autoReview: false },
		now: NOW,
	};
}

interface TestBoardState {
	columnId: RuntimeBoardColumnId;
	manualReopenAt?: number;
}

interface TestDeps extends PrMergeCompletionDeps {
	completeCalls: Array<{ workspaceId: string; taskId: string }>;
	successorCalls: Array<{ workspaceId: string; taskId: string; readyTaskIds: string[] }>;
	warnings: string[];
	/** The ids the fake board move releases (returned by completeTask). */
	readyLinkedTaskIds?: string[];
	/** Simulate server-side board transitions (manual reopen, moves). */
	setBoard: (state: TestBoardState) => void;
}

function makeDeps(
	store: InMemoryPrRecordStore,
	overrides: Partial<PrMergeCompletionDeps> & { readyLinkedTaskIds?: string[] } = {},
): TestDeps {
	const completeCalls: Array<{ workspaceId: string; taskId: string }> = [];
	const successorCalls: Array<{ workspaceId: string; taskId: string; readyTaskIds: string[] }> = [];
	const warnings: string[] = [];
	// Server board mirror: completeTask moves the card to Done (idempotently)
	// and clears the manual-reopen marker, as moveTaskToColumn does.
	const board: TestBoardState = { columnId: "review" };
	const deps: TestDeps = {
		store,
		getTaskCard: async () => ({
			card: makeCard({ manualReopenAt: board.manualReopenAt }),
			columnId: board.columnId,
		}),
		isTaskWriterActive: async () => false,
		completeTask: async (workspaceId, taskId) => {
			completeCalls.push({ workspaceId, taskId });
			board.columnId = "done";
			delete board.manualReopenAt;
			return overrides.readyLinkedTaskIds ?? [];
		},
		dispatchSuccessors: async (workspaceId, taskId, readyTaskIds) => {
			successorCalls.push({ workspaceId, taskId, readyTaskIds });
		},
		warn: (message) => {
			warnings.push(message);
		},
		now: () => NOW,
		completeCalls,
		successorCalls,
		warnings,
		setBoard: (state) => {
			board.columnId = state.columnId;
			if (state.manualReopenAt !== undefined) {
				board.manualReopenAt = state.manualReopenAt;
			} else {
				delete board.manualReopenAt;
			}
		},
		...overrides,
	};
	return deps;
}

async function loadRecord(store: InMemoryPrRecordStore) {
	const result = await store.loadRecord(PR_KEY);
	if (!result.ok) {
		throw new Error("record missing");
	}
	return result.record;
}

describe("pr-merge-completion consumer", () => {
	it("completes the task when the merged PR's merge commit is verified on the base branch", async () => {
		const store = await makeStore();
		const deps = makeDeps(store);
		const observation = makeObservation(await loadRecord(store));
		await expect(reconcileMergeCompletion(observation, deps)).resolves.toEqual({ action: "completed" });
		expect(deps.completeCalls).toEqual([TASK]);

		const record = await loadRecord(store);
		const binding = record.taskBindings[0];
		expect(binding.mergeCompletion).toMatchObject({
			status: "completed",
			prKey: PR_KEY,
			mergeCommitSha: "mergesha1",
			completedAt: NOW,
			error: null,
		});
		expect(binding.terminalStop?.reason).toBe("merged_completed");
		// The merge reservation is released when the episode ends.
		expect(record.reservation.state).toBe("none");
	});

	it("fires the successor dispatch pass only after the completed binding is persisted", async () => {
		const store = await makeStore();
		const deps = makeDeps(store, { readyLinkedTaskIds: ["child-1", "child-2"] });
		// Prove, from the store's point of view, that the completed binding
		// is already visible when the pass fires (readiness reads it).
		let observedBinding: unknown = "missing";
		deps.dispatchSuccessors = async (workspaceId, taskId, readyTaskIds) => {
			deps.successorCalls.push({ workspaceId, taskId, readyTaskIds });
			const record = await loadRecord(store);
			observedBinding = record.taskBindings[0].mergeCompletion;
		};
		await expect(reconcileMergeCompletion(makeObservation(await loadRecord(store)), deps)).resolves.toEqual({
			action: "completed",
		});
		expect(deps.successorCalls).toEqual([
			{ workspaceId: TASK.workspaceId, taskId: TASK.taskId, readyTaskIds: ["child-1", "child-2"] },
		]);
		expect(observedBinding).toMatchObject({ status: "completed", mergeCommitSha: "mergesha1" });
	});

	it("does not fire the successor pass when the completion write fails", async () => {
		const store = await makeStore();
		store.updateTaskBinding = async () => ({ ok: false, reason: "conflict" });
		const deps = makeDeps(store);
		await expect(reconcileMergeCompletion(makeObservation(await loadRecord(store)), deps)).resolves.toEqual({
			action: "pending",
			reason: "completion_write_failed",
		});
		expect(deps.successorCalls.length).toBe(0);
		// The persist lands BEFORE the move, so a failed write never moves the
		// card: it stays in an active column (still subscribed) for the retry.
		expect(deps.completeCalls.length).toBe(0);
		const record = await loadRecord(store);
		expect(record.taskBindings[0].mergeCompletion).toBeNull();
	});

	it("never re-runs completion for a Done card (a manual drag to Done stays Done)", async () => {
		const store = await makeStore();
		const deps = makeDeps(store, { readyLinkedTaskIds: ["child-1"] });
		// A card a human dragged to Done (no completion persisted, no reopen
		// marker) must NOT be re-completed: demand only covers active columns,
		// so any recovery gate here would be unreachable anyway - completion
		// instead persists BEFORE the move, which keeps every failure window
		// on an active (still-subscribed) card.
		deps.setBoard({ columnId: "done" });
		await expect(reconcileMergeCompletion(makeObservation(await loadRecord(store)), deps)).resolves.toEqual({
			action: "skipped",
			reason: "inactive_column",
		});
		expect(deps.completeCalls.length).toBe(0);
		expect(deps.successorCalls.length).toBe(0);
		const record = await loadRecord(store);
		expect(record.taskBindings[0].mergeCompletion).toBeNull();
	});

	it("completes again only for a LATER merge (a different merge commit)", async () => {
		const store = await makeStore();
		const deps = makeDeps(store);
		await expect(reconcileMergeCompletion(makeObservation(await loadRecord(store)), deps)).resolves.toEqual({
			action: "completed",
		});
		expect(deps.completeCalls.length).toBe(1);

		// The same merge commit again (e.g. a redelivered read after restart):
		// the card is already Done (the completed persist precedes the move), so
		// there is nothing to do.
		const second = makeObservation(await loadRecord(store));
		await expect(reconcileMergeCompletion(second, deps)).resolves.toEqual({
			action: "skipped",
			reason: "inactive_column",
		});
		expect(deps.completeCalls.length).toBe(1);

		// A manual reopen from Done (server-derived manualReopenAt marker):
		// the SAME merge commit must not send it back to Done.
		deps.setBoard({ columnId: "review", manualReopenAt: NOW });
		await expect(reconcileMergeCompletion(makeObservation(await loadRecord(store)), deps)).resolves.toEqual({
			action: "skipped",
			reason: "merge_already_consumed",
		});
		expect(deps.completeCalls.length).toBe(1);

		// A later merge (a new merge commit) completes the task again.
		const later = makeObservation(await loadRecord(store), makeMergedMetadata({ mergeCommitSha: "mergesha2" }));
		await expect(reconcileMergeCompletion(later, deps)).resolves.toEqual({ action: "completed" });
		expect(deps.completeCalls.length).toBe(2);
	});

	it("a failed board move stays pending with the completion persisted and recovers on the next read", async () => {
		const store = await makeStore();
		const deps = makeDeps(store, {
			readyLinkedTaskIds: ["child-1"],
			completeTask: async () => {
				throw new Error("board save failed");
			},
		});
		await expect(reconcileMergeCompletion(makeObservation(await loadRecord(store)), deps)).resolves.toEqual({
			action: "pending",
			reason: "complete_move_failed",
		});
		const record = await loadRecord(store);
		// Persist-first: the completed binding is durable, the card is still in
		// an active column (still subscribed), no terminal stop was set, and no
		// successors were dispatched (the move did not land).
		expect(record.taskBindings[0].mergeCompletion).toMatchObject({
			status: "completed",
			mergeCommitSha: "mergesha1",
		});
		expect(record.taskBindings[0].terminalStop).toBeNull();
		expect(record.reservation.state).toBe("none");
		expect(deps.successorCalls.length).toBe(0);
		// The next observation (the card is active, so it keeps arriving) re-runs
		// the idempotent completion: the move lands, then the successor pass
		// fires and the terminal stop persists.
		const deps2 = makeDeps(store, { readyLinkedTaskIds: ["child-1"] });
		await expect(reconcileMergeCompletion(makeObservation(await loadRecord(store)), deps2)).resolves.toEqual({
			action: "completed",
		});
		expect(deps2.completeCalls).toEqual([TASK]);
		expect(deps2.successorCalls).toEqual([
			{ workspaceId: TASK.workspaceId, taskId: TASK.taskId, readyTaskIds: ["child-1"] },
		]);
		const after = await loadRecord(store);
		expect(after.taskBindings[0].terminalStop?.reason).toBe("merged_completed");
	});

	it("recovers a crash straggler: completion persisted but the board move never landed", async () => {
		const store = await makeStore();
		// Simulate a crash after the completion persisted but before the board
		// move landed (persist-first ordering: the terminal stop lands only
		// after the move, so it is absent here): the binding records the
		// consumed merge commit, the card is still In Review, and no
		// manual-reopen marker exists.
		await store.updateTaskBinding(PR_KEY, TASK, undefined, (item) => ({
			...item,
			mergeCompletion: {
				schemaVersion: GITHUB_PR_TRACKING_RECORD_SCHEMA_VERSION,
				workspaceId: TASK.workspaceId,
				taskId: TASK.taskId,
				linkGeneration: item.linkGeneration,
				prKey: PR_KEY,
				finalHeadSha: "headsha1",
				baseRepository: "cline/kanban",
				baseRef: "main",
				mergeCommitSha: "mergesha1",
				mergedAt: NOW - 1000,
				observedAt: NOW,
				status: "completed",
				completedAt: NOW,
				error: null,
			},
		}));
		const deps = makeDeps(store);
		await expect(reconcileMergeCompletion(makeObservation(await loadRecord(store)), deps)).resolves.toEqual({
			action: "completed",
		});
		expect(deps.completeCalls).toEqual([TASK]);
		const record = await loadRecord(store);
		expect(record.taskBindings[0].mergeCompletion?.mergeCommitSha).toBe("mergesha1");
		// The recovered episode completes the sequence: terminal stop now set.
		expect(record.taskBindings[0].terminalStop?.reason).toBe("merged_completed");
	});

	it("skips when the preference is off, the task is missing, or the task is in an inactive column", async () => {
		const store = await makeStore();
		const record = await loadRecord(store);
		await expect(
			reconcileMergeCompletion(
				makeObservation(record),
				makeDeps(store, {
					getTaskCard: async () => ({ card: makeCard({ autoFinishOnMerge: false }), columnId: "review" }),
				}),
			),
		).resolves.toEqual({ action: "skipped", reason: "preference_off" });
		await expect(
			reconcileMergeCompletion(makeObservation(record), makeDeps(store, { getTaskCard: async () => null })),
		).resolves.toEqual({ action: "skipped", reason: "task_missing" });
		await expect(
			reconcileMergeCompletion(
				makeObservation(record),
				makeDeps(store, {
					getTaskCard: async () => ({ card: makeCard(), columnId: "backlog" }),
				}),
			),
		).resolves.toEqual({ action: "skipped", reason: "inactive_column" });
	});

	it("skips a PR that is not merged", async () => {
		const store = await makeStore();
		const deps = makeDeps(store);
		const observation = makeObservation(
			await loadRecord(store),
			makeMergedMetadata({ state: "open", mergeCommitSha: null }),
		);
		await expect(reconcileMergeCompletion(observation, deps)).resolves.toEqual({
			action: "skipped",
			reason: "not_merged",
		});
		expect(deps.completeCalls.length).toBe(0);
	});

	it("stays pending while a writer session is active (retry on the next read)", async () => {
		const store = await makeStore();
		const deps = makeDeps(store, { isTaskWriterActive: async () => true });
		await expect(reconcileMergeCompletion(makeObservation(await loadRecord(store)), deps)).resolves.toEqual({
			action: "pending",
			reason: "writer_active",
		});
		const record = await loadRecord(store);
		expect(record.taskBindings[0].mergeCompletion).toBeNull();
		expect(record.taskBindings[0].terminalStop).toBeNull();
		expect(record.reservation.state).toBe("none");
		expect(deps.completeCalls.length).toBe(0);
	});

	it("stays pending while another task holds the merge_completion reservation, then completes after release", async () => {
		const store = await makeStore();
		const otherTask = { workspaceId: "ws-1", taskId: "task-2" };
		const held = await reservePrOperation(store, PR_KEY, "merge_completion", otherTask, {
			requireOwner: false,
			now: () => NOW,
		});
		expect(held.status).toBe("reserved");

		const deps = makeDeps(store);
		await expect(reconcileMergeCompletion(makeObservation(await loadRecord(store)), deps)).resolves.toEqual({
			action: "pending",
			reason: "reservation_busy",
		});
		expect(deps.completeCalls.length).toBe(0);

		const released = await releasePrOperation(store, PR_KEY, "merge_completion", otherTask, () => NOW);
		expect(released.status).toBe("reserved");

		await expect(reconcileMergeCompletion(makeObservation(await loadRecord(store)), deps)).resolves.toEqual({
			action: "completed",
		});
		expect(deps.completeCalls).toEqual([TASK]);
	});

	it("blocks (needs human) when the base branch does not contain the merge commit", async () => {
		const store = await makeStore();
		const deps = makeDeps(store, {
			inspectWorktree: async () => ({
				worktreePath: null,
				worktreeHead: "basehead",
				baseSha: "basehead",
				baseContainsMerge: false,
				dirty: false,
				aheadOfBase: 0,
			}),
		});
		await expect(reconcileMergeCompletion(makeObservation(await loadRecord(store)), deps)).resolves.toEqual({
			action: "blocked",
			reason: "The task's base branch does not contain the PR merge commit.",
		});
		const record = await loadRecord(store);
		expect(record.taskBindings[0].mergeCompletion).toMatchObject({
			status: "blocked",
			error: "The task's base branch does not contain the PR merge commit.",
			completedAt: null,
		});
		expect(record.taskBindings[0].terminalStop?.reason).toBe("merged_unresolved");
		expect(record.reservation.state).toBe("none");
		expect(deps.completeCalls.length).toBe(0);
	});

	it("blocks (needs human) when the worktree has local commits ahead of the base branch", async () => {
		const store = await makeStore();
		const deps = makeDeps(store, {
			inspectWorktree: async () => ({
				worktreePath: null,
				worktreeHead: "worktree-head",
				baseSha: "basehead",
				baseContainsMerge: true,
				dirty: false,
				aheadOfBase: 2,
			}),
		});
		await expect(reconcileMergeCompletion(makeObservation(await loadRecord(store)), deps)).resolves.toEqual({
			action: "blocked",
			reason: "The task worktree has 2 local commit(s) not in the base branch.",
		});
		const record = await loadRecord(store);
		expect(record.taskBindings[0].mergeCompletion?.status).toBe("blocked");
		expect(record.taskBindings[0].terminalStop?.reason).toBe("merged_unresolved");
		expect(deps.completeCalls.length).toBe(0);
	});

	it("treats a failing worktree inspection as a retryable pending state", async () => {
		const store = await makeStore();
		const deps = makeDeps(store, {
			inspectWorktree: async () => {
				throw new Error("worktree gone");
			},
		});
		await expect(reconcileMergeCompletion(makeObservation(await loadRecord(store)), deps)).resolves.toEqual({
			action: "pending",
			reason: "worktree_inspection_failed",
		});
		expect(deps.warnings.some((message) => message.includes("worktree inspection failed"))).toBe(true);
		expect(deps.completeCalls.length).toBe(0);
	});

	it("resets a dirty worktree to the base branch before completing", async () => {
		// The worktree HEAD equals the base but has uncommitted changes: the
		// consumer must discard them (git reset --hard <base>) and complete.
		// The fake path is a real temp directory that is NOT a git
		// repository, so verify the reset is attempted AND that a failed
		// reset stays pending (never completes on a broken worktree).
		const store = await makeStore();
		const scratch = mkdtempSync(join(tmpdir(), "kanban-merge-wt-"));
		const deps = makeDeps(store, {
			inspectWorktree: async () => ({
				worktreePath: scratch,
				worktreeHead: "basehead",
				baseSha: "basehead",
				baseContainsMerge: true,
				dirty: true,
				aheadOfBase: 0,
			}),
		});
		await expect(reconcileMergeCompletion(makeObservation(await loadRecord(store)), deps)).resolves.toEqual({
			action: "pending",
			reason: "worktree_reset_failed",
		});
		const record = await loadRecord(store);
		expect(record.taskBindings[0].mergeCompletion).toBeNull();
		expect(deps.completeCalls.length).toBe(0);
		expect(record.reservation.state).toBe("none");
		rmSync(scratch, { recursive: true, force: true });
	});
});

describe("pr-merge-completion coordinator delivery", () => {
	let root: string;
	let coordinators: PrTrackingCoordinator[];

	beforeEach(() => {
		root = mkdtempSync(join(tmpdir(), "kanban-pr-merge-"));
		coordinators = [];
		vi.useFakeTimers();
		vi.setSystemTime(NOW);
		mkdirSync(join(root, "locks"));
	});

	afterEach(async () => {
		for (const coordinator of coordinators.splice(0)) {
			await coordinator.stop();
		}
		vi.useRealTimers();
		rmSync(root, { recursive: true, force: true });
	});

	async function settle(iterations = 120): Promise<void> {
		for (let i = 0; i < iterations; i += 1) {
			await vi.advanceTimersByTimeAsync(25);
		}
	}

	function makeCoordinator(
		store: InMemoryPrRecordStore,
		registry: PrConsumerRegistry,
		metadata: (callIndex: number, prNumber: number) => MetadataReadResult,
	): PrTrackingCoordinator {
		const scope: AccessScope = { accessScopeId: "scope-1", login: "alice", tokenSource: "GH_TOKEN" };
		const fake = {
			resolveAccessScope: async (): Promise<AccessScopeResult> => ({ ok: true, scope }),
			readPrMetadata: async (parsed: { number: number }): Promise<MetadataReadResult> => metadata(0, parsed.number),
			// Feedback sources are never read for a merge-only consumer
			// (required read sources are metadata only).
			readRestListSource: async (): Promise<FeedbackReadResult> => ({ kind: "not_modified" }),
			readReviewThreads: async (): Promise<FeedbackReadResult> => ({ kind: "not_modified" }),
		} as unknown as GitHubGhAdapter;
		const coordinator = createPrTrackingCoordinator({
			adapter: fake,
			store,
			consumerRegistry: registry,
			listManagedWorkspaceBoards: async () => [],
			now: () => Date.now(),
			random: () => 0,
			schedulerLockRequest: {
				path: join(root, "locks"),
				type: "directory",
				lockfilePath: join(root, "locks", ".scheduler.lock"),
			},
		});
		coordinators.push(coordinator);
		return coordinator;
	}

	const mergedMetadataResult: MetadataReadResult = {
		kind: "ok",
		metadata: normalizePrMetadata(
			{
				state: "closed",
				merged: true,
				node_id: "PR_49",
				head: { sha: "headsha1", ref: "feat/branch", repo: { full_name: "fork/kanban" } },
				base: { ref: "main" },
				merged_at: "2023-11-14T22:16:40Z",
				merge_commit_sha: "mergesha1",
			},
			"scope-1",
			NOW,
		),
		nodeId: "PR_49",
		bodyDigest: "digest-merged-49",
	};

	it("delivers the merged-PR observation to the installed consumer during a poll cycle", async () => {
		const store = await makeStore();
		const registry = new PrConsumerRegistry();
		const completeCalls: Array<{ workspaceId: string; taskId: string }> = [];
		registerMergeCompletionConsumer(registry, {
			store,
			getTaskCard: async () => ({ card: makeCard(), columnId: "review" }),
			isTaskWriterActive: async () => false,
			completeTask: async (workspaceId, taskId) => {
				completeCalls.push({ workspaceId, taskId });
				return [];
			},
			now: () => NOW,
		});
		const coordinator = makeCoordinator(store, registry, () => mergedMetadataResult);
		const descriptor: PrTrackingSubscriptionDescriptor = {
			workspaceId: TASK.workspaceId,
			taskId: TASK.taskId,
			canonicalPrKey: PR_KEY,
			column: "review",
			consumers: { comments: false, mergeCompletion: true, autoMerge: false, autoReview: false },
		};
		expect((await coordinator.addSubscription(descriptor)).status).toBe("active");

		await vi.advanceTimersByTimeAsync(POLL_MS);
		await settle();

		expect(completeCalls).toEqual([TASK]);
		const record = await loadRecord(store);
		expect(record.taskBindings[0].mergeCompletion?.status).toBe("completed");
	});

	it("re-delivers after a failed board move until the move lands", async () => {
		const store = await makeStore();
		const registry = new PrConsumerRegistry();
		const completeCalls: Array<{ workspaceId: string; taskId: string }> = [];
		let moveFails = true;
		registerMergeCompletionConsumer(registry, {
			store,
			getTaskCard: async () => ({ card: makeCard(), columnId: "review" }),
			isTaskWriterActive: async () => false,
			completeTask: async (workspaceId, taskId) => {
				completeCalls.push({ workspaceId, taskId });
				if (moveFails) {
					throw new Error("board save failed");
				}
				return [];
			},
			now: () => NOW,
		});
		const coordinator = makeCoordinator(store, registry, () => mergedMetadataResult);
		const descriptor: PrTrackingSubscriptionDescriptor = {
			workspaceId: TASK.workspaceId,
			taskId: TASK.taskId,
			canonicalPrKey: PR_KEY,
			column: "review",
			consumers: { comments: false, mergeCompletion: true, autoMerge: false, autoReview: false },
		};
		expect((await coordinator.addSubscription(descriptor)).status).toBe("active");

		// Cycles 1-2: the completed binding persists, the board move throws.
		// The subscription must stay in reconcile mode through the whole
		// window: the coordinator must never stamp the merged_completed
		// terminal stop before the move lands (only the consumer writes it,
		// as the episode's final step), otherwise polling stops and the
		// active-column card is stranded with a completed merge forever.
		await vi.advanceTimersByTimeAsync(POLL_MS);
		await settle();
		expect(completeCalls.length).toBe(1);
		let record = await loadRecord(store);
		expect(record.taskBindings[0].mergeCompletion?.status).toBe("completed");
		expect(record.taskBindings[0].terminalStop?.reason).not.toBe("merged_completed");
		await vi.advanceTimersByTimeAsync(POLL_MS);
		await settle();
		expect(completeCalls.length).toBe(2);
		record = await loadRecord(store);
		expect(record.taskBindings[0].terminalStop?.reason).not.toBe("merged_completed");

		// Cycle 3: the move succeeds, the episode completes, and only NOW the
		// consumer-persisted merged_completed terminal stop holds (which then
		// stops the subscription through the terminal-stop check).
		moveFails = false;
		await vi.advanceTimersByTimeAsync(POLL_MS);
		await settle();
		expect(completeCalls.length).toBe(3);
		record = await loadRecord(store);
		expect(record.taskBindings[0].mergeCompletion?.status).toBe("completed");
		expect(record.taskBindings[0].terminalStop?.reason).toBe("merged_completed");
	});

	it("does not complete when no consumer is installed", async () => {
		const store = await makeStore();
		const registry = new PrConsumerRegistry();
		const completeCalls: Array<{ workspaceId: string; taskId: string }> = [];
		const coordinator = makeCoordinator(store, registry, () => mergedMetadataResult);
		const descriptor: PrTrackingSubscriptionDescriptor = {
			workspaceId: TASK.workspaceId,
			taskId: TASK.taskId,
			canonicalPrKey: PR_KEY,
			column: "review",
			consumers: { comments: false, mergeCompletion: true, autoMerge: false, autoReview: false },
		};
		expect((await coordinator.addSubscription(descriptor)).status).toBe("active");

		await vi.advanceTimersByTimeAsync(POLL_MS);
		await settle();

		expect(completeCalls.length).toBe(0);
		const record = await loadRecord(store);
		expect(record.taskBindings[0].mergeCompletion).toBeNull();
	});
});
