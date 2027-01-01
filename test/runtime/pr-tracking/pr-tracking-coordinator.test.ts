import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as lockfile from "proper-lockfile";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type {
	GitHubPrMetadataSnapshot,
	GitHubPrNormalizedFeedbackEvent,
	GitHubPrTrackingRecord,
	RuntimeBoardColumnId,
	RuntimeBoardData,
	RuntimeTaskPullRequest,
} from "../../../src/core/api-contract";
import type {
	AccessScope,
	AccessScopeResult,
	FeedbackReadResult,
	GhAdapterFailure,
	GitHubGhAdapter,
	MetadataReadResult,
} from "../../../src/pr-tracking/github-gh-adapter";
import { InMemoryPrRecordStore } from "../../../src/pr-tracking/in-memory-pr-record-store";
import type { PrRecordStorePort, PrRecordUpdateResult } from "../../../src/pr-tracking/pr-record-store";
import { normalizePrMetadata } from "../../../src/pr-tracking/pr-snapshots";
import {
	createPrTrackingCoordinator,
	type PrTrackingCoordinator,
	type PrTrackingSubscriptionDescriptor,
} from "../../../src/pr-tracking/pr-tracking-coordinator";

const BASE_TIME = 1_700_000_000_000;
const POLL_MS = 60_000;

function prLink(number: number): RuntimeTaskPullRequest {
	return {
		provider: "github",
		host: "github.com",
		repository: "cline/kanban",
		number,
		url: `https://github.com/cline/kanban/pull/${number}`,
		source: "manual",
		createdAt: 0,
	};
}

function boardWithCards(cards: Array<{ id: string; column: RuntimeBoardColumnId; pr?: number }>): RuntimeBoardData {
	const byColumn = new Map<RuntimeBoardColumnId, Array<RuntimeBoardData["columns"][number]["cards"][number]>>();
	for (const card of cards) {
		const list = byColumn.get(card.column) ?? [];
		list.push({
			id: card.id,
			title: `task ${card.id}`,
			prompt: `task ${card.id}`,
			startInPlanMode: false,
			baseRef: "main",
			createdAt: 0,
			updatedAt: 0,
			...(card.pr !== undefined ? { pullRequests: [prLink(card.pr)] } : {}),
		});
		byColumn.set(card.column, list);
	}
	return {
		columns: [...byColumn.entries()].map(([id, columnCards]) => ({ id, title: id, cards: columnCards })),
		dependencies: [],
	};
}

function makeMetadata(state: GitHubPrMetadataSnapshot["state"], scopeId: string, number: number): MetadataReadResult {
	return {
		kind: "ok",
		metadata: normalizePrMetadata(
			{
				state: state === "merged" ? "closed" : state,
				merged: state === "merged",
				node_id: `PR_${number}`,
				head: { sha: `head-${number}` },
				base: { ref: "main" },
			},
			scopeId,
			Date.now(),
		),
		nodeId: `PR_${number}`,
		bodyDigest: `digest-${state}-${number}`,
	};
}

interface FakeAdapterConfig {
	scopeResult: AccessScopeResult | ((callIndex: number) => AccessScopeResult);
	metadata?: (callIndex: number, prNumber: number) => MetadataReadResult;
	metadataGate?: () => Promise<void>;
	list?: (source: "reviews" | "conversationComments" | "inlineComments", callIndex: number) => FeedbackReadResult;
	threads?: (callIndex: number) => FeedbackReadResult;
}

interface FakeAdapter {
	adapter: GitHubGhAdapter;
	scopeCalls: () => number;
	metadataCalls: () => number;
	metadataCallsFor: (number: number) => number;
	metadataFreshFlags: () => boolean[];
	listCalls: () => string[];
	threadCalls: () => number;
}

function makeFakeAdapter(config: FakeAdapterConfig): FakeAdapter {
	const counts = {
		scope: 0,
		metadata: [] as number[],
		metadataFresh: [] as boolean[],
		lists: [] as string[],
		listIndexes: {} as Record<string, number>,
		threads: 0,
	};
	const fake = {
		resolveAccessScope: async () => {
			counts.scope += 1;
			return typeof config.scopeResult === "function" ? config.scopeResult(counts.scope - 1) : config.scopeResult;
		},
		readPrMetadata: async (
			parsed: { number: number },
			scope: AccessScope,
			options?: { fresh?: boolean },
		): Promise<MetadataReadResult> => {
			counts.metadata.push(parsed.number);
			counts.metadataFresh.push(options?.fresh ?? false);
			if (config.metadataGate) {
				await config.metadataGate();
			}
			return (
				config.metadata?.(counts.metadata.length - 1, parsed.number) ??
				makeMetadata("open", scope.accessScopeId, parsed.number)
			);
		},
		readRestListSource: async (
			_parsed: unknown,
			_scope: AccessScope,
			source: "reviews" | "conversationComments" | "inlineComments",
		): Promise<FeedbackReadResult> => {
			const callIndex = counts.listIndexes[source] ?? 0;
			counts.listIndexes[source] = callIndex + 1;
			counts.lists.push(source);
			return config.list?.(source, callIndex) ?? { kind: "ok", events: [], bodyDigest: "empty" };
		},
		readReviewThreads: async (): Promise<FeedbackReadResult> => {
			const callIndex = counts.threads;
			counts.threads += 1;
			return config.threads?.(callIndex) ?? { kind: "ok_threads", threads: new Map() };
		},
	};
	return {
		adapter: fake as unknown as GitHubGhAdapter,
		scopeCalls: () => counts.scope,
		metadataCalls: () => counts.metadata.length,
		metadataCallsFor: (number: number) => counts.metadata.filter((item) => item === number).length,
		metadataFreshFlags: () => [...counts.metadataFresh],
		listCalls: () => counts.lists,
		threadCalls: () => counts.threads,
	};
}

interface HarnessOptions {
	scope?: AccessScope;
	scopeResult?: AccessScopeResult | ((callIndex: number) => AccessScopeResult);
	metadata?: (callIndex: number, prNumber: number) => MetadataReadResult;
	metadataGate?: () => Promise<void>;
	list?: (source: "reviews" | "conversationComments" | "inlineComments", callIndex: number) => FeedbackReadResult;
	threads?: (callIndex: number) => FeedbackReadResult;
	boards?: Array<{ workspaceId: string; board: RuntimeBoardData }>;
	listBoards?: () => Promise<Array<{ workspaceId: string; board: RuntimeBoardData }>>;
	store?: PrRecordStorePort;
	schedulerLockPath?: string;
	logError?: (message: string) => void;
}

interface Harness {
	coordinator: PrTrackingCoordinator;
	store: PrRecordStorePort;
	fake: FakeAdapter;
}

function makeCoordinator(options: HarnessOptions = {}): Harness {
	const scope: AccessScope = options.scope ?? { accessScopeId: "scope-A", login: "alice", tokenSource: "GH_TOKEN" };
	const scopeResult = options.scopeResult ?? { ok: true, scope };
	const fake = makeFakeAdapter({
		scopeResult,
		metadata: options.metadata,
		metadataGate: options.metadataGate,
		list: options.list,
		threads: options.threads,
	});
	// In-memory store: the coordinator's record state lives in the runtime's
	// memory and is shared between runtimes via the same store object.
	const store = options.store ?? new InMemoryPrRecordStore({ now: () => Date.now() });
	const lockPath = options.schedulerLockPath ?? join(root, "lock-default");
	const coordinator = createPrTrackingCoordinator({
		adapter: fake.adapter,
		store,
		listManagedWorkspaceBoards: options.listBoards ?? (async () => options.boards ?? []),
		now: () => Date.now(),
		random: () => 0,
		schedulerLockRequest: {
			path: lockPath,
			type: "directory" as const,
			lockfilePath: join(lockPath, ".scheduler.lock"),
		},
		...(options.logError ? { logError: options.logError } : {}),
	});
	return { coordinator, store, fake };
}

let root: string;
const coordinators: PrTrackingCoordinator[] = [];

beforeEach(() => {
	root = mkdtempSync(join(tmpdir(), "kanban-pr-coord-"));
	vi.useFakeTimers();
	vi.setSystemTime(BASE_TIME);
});

afterEach(async () => {
	for (const coordinator of coordinators.splice(0)) {
		await coordinator.stop();
	}
	vi.useRealTimers();
	rmSync(root, { recursive: true, force: true });
});

function descriptor(overrides: Partial<PrTrackingSubscriptionDescriptor> = {}): PrTrackingSubscriptionDescriptor {
	return {
		workspaceId: "ws-1",
		taskId: "task-1",
		canonicalPrKey: "github|github.com|cline/kanban|49",
		column: "in_progress",
		consumers: { comments: true, mergeCompletion: false, autoMerge: false, autoReview: false },
		...overrides,
	};
}

/**
 * Flush pending async work (real fs I/O) without crossing a poll boundary.
 * Advances the fake clock in small 25ms steps so proper-lockfile's retry
 * backoff (25ms, faked) can progress when two store operations overlap.
 */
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
 * Advance the fake clock (flushing real fs/lockfile I/O) until `probe`
 * passes or the budget of settle windows runs out. Background startup
 * passes do real lockfile work whose completion takes an indeterminate
 * number of fake-clock steps under parallel test load.
 */
async function waitFor(probe: () => Promise<boolean>, budget = 40): Promise<void> {
	for (let i = 0; i < budget; i += 1) {
		if (await probe()) {
			return;
		}
		await settle();
	}
}

function failure(category: GhAdapterFailure["category"], extra: Partial<GhAdapterFailure> = {}): GhAdapterFailure {
	return { category, message: `fake ${category} failure`, at: Date.now(), ...extra };
}

/** Register a coordinator for cleanup in afterEach. */
function track(coordinator: PrTrackingCoordinator): PrTrackingCoordinator {
	coordinators.push(coordinator);
	return coordinator;
}

const PR49 = "github|github.com|cline/kanban|49";

describe("pr-tracking-coordinator", () => {
	it("deduplicates one PR across workspaces into one poll and one durable record", async () => {
		const harness = makeCoordinator();
		const coordinator = track(harness.coordinator);

		expect((await coordinator.addSubscription(descriptor())).status).toBe("active");
		expect((await coordinator.addSubscription(descriptor({ workspaceId: "ws-2", taskId: "task-2" }))).status).toBe(
			"active",
		);

		await pollOnce();
		expect(harness.fake.metadataCalls()).toBe(1);
		expect(harness.fake.scopeCalls()).toBe(1);

		const record = await harness.store.loadRecord(PR49);
		expect(record.ok).toBe(true);
		if (!record.ok) {
			return;
		}
		expect(record.record.taskBindings).toHaveLength(2);
		expect(record.record.snapshots["scope-A"]?.state).toBe("open");
		expect(record.record.snapshots["scope-A"]?.headSha).toBe("head-49");

		const state1 = coordinator.getSnapshotsForTask("ws-1", "task-1");
		const state2 = coordinator.getSnapshotsForTask("ws-2", "task-2");
		expect(state1?.metadata?.headSha).toBe("head-49");
		expect(state2?.metadata?.headSha).toBe("head-49");
		expect(state1?.isStale).toBe(false);
	});

	it("keeps disjoint access scopes isolated in the shared record and in reads", async () => {
		// A second runtime (different access scope) shares the same in-memory
		// store object, exactly as two processes would share one runtime's
		// record state.
		const sharedStore = new InMemoryPrRecordStore({ now: () => Date.now() });
		const scopeB: AccessScope = { accessScopeId: "scope-B", login: "bob", tokenSource: "GH_TOKEN" };
		const coordinatorA = track(
			makeCoordinator({ store: sharedStore, schedulerLockPath: join(root, "lock-a") }).coordinator,
		);
		const coordinatorB = track(
			makeCoordinator({
				store: sharedStore,
				schedulerLockPath: join(root, "lock-b"),
				scope: scopeB,
				metadata: (_n) => makeMetadata("open", "scope-B", 49),
			}).coordinator,
		);

		expect((await coordinatorA.addSubscription(descriptor())).status).toBe("active");
		await pollOnce();
		// Fully stop the first runtime before the second starts (sequential runtimes).
		await coordinatorA.stop();
		await settle();

		expect((await coordinatorB.addSubscription(descriptor({ workspaceId: "ws-2", taskId: "task-2" }))).status).toBe(
			"active",
		);
		await pollOnce();

		const record = await sharedStore.loadRecord(PR49);
		expect(record.ok).toBe(true);
		if (!record.ok) {
			return;
		}
		expect(record.record.snapshots["scope-A"]?.headSha).toBe("head-49");
		expect(record.record.snapshots["scope-B"]?.headSha).toBe("head-49");

		expect(coordinatorA.getSnapshotsForTask("ws-1", "task-1")?.metadata?.accessScopeId).toBe("scope-A");
		expect(coordinatorB.getSnapshotsForTask("ws-2", "task-2")?.metadata?.accessScopeId).toBe("scope-B");
	});

	it("retains last state and stays fresh on unchanged conditional reads", async () => {
		const harness = makeCoordinator({
			metadata: (n) => (n === 0 ? makeMetadata("open", "scope-A", 49) : { kind: "not_modified" }),
		});
		const coordinator = track(harness.coordinator);
		expect((await coordinator.addSubscription(descriptor())).status).toBe("active");

		await pollOnce();
		expect(harness.fake.metadataCalls()).toBe(1);
		expect(coordinator.getState().polls[0]?.metadataState).toBe("open");

		await pollOnce();
		expect(harness.fake.metadataCalls()).toBe(2);
		expect(coordinator.getState().polls[0]?.metadataState).toBe("open");
		// Normal cadence resumes: the next poll is ~60s after the second read
		// (bounded tolerance for the fake-clock drift while the cycle settles).
		const nextPollAt = coordinator.getState().polls[0]?.nextPollAt ?? 0;
		expect(nextPollAt).toBeGreaterThanOrEqual(BASE_TIME + 3 * POLL_MS - 10_000);
		expect(nextPollAt).toBeLessThan(BASE_TIME + 3 * POLL_MS + 10_000);
		// The last successful metadata is retained, and the not_modified
		// confirmation advances freshness: a healthy PR is not stale in its
		// steady state.
		expect(coordinator.getSnapshotsForTask("ws-1", "task-1")?.metadata?.headSha).toBe("head-49");
		expect(coordinator.getSnapshotsForTask("ws-1", "task-1")?.isStale).toBe(false);
	});

	it("resumes polling when a task returns to an active column and picks up a newly selected PR", async () => {
		const harness = makeCoordinator();
		const coordinator = track(harness.coordinator);
		// Inactive tasks never poll.
		expect((await coordinator.addSubscription(descriptor({ column: "backlog" }))).status).toBe("active");
		expect(coordinator.getState().polls.every((poll) => poll.nextPollAt === null)).toBe(true);

		await coordinator.removeSubscription("ws-1", "task-1");
		// Re-register from an active column: polling arms and reads.
		expect((await coordinator.addSubscription(descriptor({ column: "in_progress" }))).status).toBe("active");
		await pollOnce();
		expect(harness.fake.metadataCalls()).toBe(1);

		// Selecting a different PR opens a new demand union.
		expect(
			(
				await coordinator.addSubscription(
					descriptor({
						workspaceId: "ws-1",
						taskId: "task-2",
						canonicalPrKey: "github|github.com|cline/kanban|50",
					}),
				)
			).status,
		).toBe("active");
		await pollOnce();
		expect(harness.fake.metadataCallsFor(50)).toBe(1);
		expect(
			coordinator
				.getState()
				.polls.map((poll) => poll.prKey)
				.sort(),
		).toEqual(["github|github.com|cline/kanban|49", "github|github.com|cline/kanban|50"]);
	});

	it("stops permanently for comments-only tasks when the PR merges", async () => {
		const harness = makeCoordinator({
			metadata: () => makeMetadata("merged", "scope-A", 49),
		});
		const coordinator = track(harness.coordinator);
		expect((await coordinator.addSubscription(descriptor())).status).toBe("active");

		await pollOnce();
		const record = await harness.store.loadRecord(PR49);
		expect(record.ok).toBe(true);
		if (!record.ok) {
			return;
		}
		expect(record.record.taskBindings[0]?.terminalStop?.reason).toBe("no_enabled_consumers");
		expect(coordinator.getState().polls[0]?.nextPollAt).toBeNull();

		// No further remote reads on later ticks.
		await pollOnce();
		await pollOnce();
		expect(harness.fake.metadataCalls()).toBe(1);
	});

	it("coalesces an explicit refresh onto the in-flight poll", async () => {
		const gateState: { release: (() => void) | null } = { release: null };
		const gate = new Promise<void>((resolve) => {
			gateState.release = resolve;
		});
		const harness = makeCoordinator({ metadataGate: () => gate });
		const coordinator = track(harness.coordinator);
		expect((await coordinator.addSubscription(descriptor())).status).toBe("active");

		const poll = coordinator.refresh(PR49, "scope-A");
		const refresh = coordinator.refresh(PR49, "scope-A");
		await Promise.resolve(); // let the first cycle start its in-flight read
		expect(harness.fake.metadataCalls()).toBeLessThanOrEqual(1);
		gateState.release?.();
		await Promise.all([poll, refresh]);
		expect(harness.fake.metadataCalls()).toBe(1);
	});

	it("discards transient state when the last subscriber leaves during an in-flight read", async () => {
		const gateState: { release: (() => void) | null } = { release: null };
		const gate = new Promise<void>((resolve) => {
			gateState.release = resolve;
		});
		const harness = makeCoordinator({ metadataGate: () => gate });
		const coordinator = track(harness.coordinator);
		expect((await coordinator.addSubscription(descriptor())).status).toBe("active");

		const poll = coordinator.refresh(PR49, "scope-A");
		// Let the in-flight read progress past its store lock (fake clock
		// advances only in settle steps) so the orphan-marking write below
		// doesn't race it on the registry lock.
		await settle();
		await coordinator.removeSubscription("ws-1", "task-1");
		expect(coordinator.getSnapshotsForTask("ws-1", "task-1")).toBeNull();
		gateState.release?.();
		await poll;
		// The cycle re-validated in-flight consumers: nothing scheduled, no timer.
		expect(coordinator.getState().polls.every((pollState) => pollState.nextPollAt === null)).toBe(true);
		await pollOnce();
		expect(harness.fake.metadataCalls()).toBe(1);

		// The unlinked record is marked orphaned (no managed board links it).
		const record = await harness.store.loadRecord(PR49);
		expect(record.ok).toBe(true);
		if (!record.ok) {
			return;
		}
		expect(record.record.orphanedAt).not.toBeNull();
	});

	it("applies the eligibility table for blockers, unsupported hosts, and disabled consumers", async () => {
		const harness = makeCoordinator();
		const coordinator = track(harness.coordinator);

		// Unsupported host: visible but never reads.
		const unsupported = await coordinator.addSubscription(
			descriptor({ taskId: "task-unsupported", canonicalPrKey: "github|ghe.corp|cline/kanban|49" }),
		);
		expect(unsupported).toEqual({ status: "blocked", blocker: "unsupported_host" });

		// Malformed key: blocked without a record.
		expect(await coordinator.addSubscription(descriptor({ canonicalPrKey: "not-a-key" }))).toEqual({
			status: "blocked",
			blocker: "malformed_key",
		});

		// Both consumers disabled: tracked but stopped, no reads.
		expect(
			(
				await coordinator.addSubscription(
					descriptor({
						taskId: "task-off",
						consumers: { comments: false, mergeCompletion: false, autoMerge: false, autoReview: false },
					}),
				)
			).status,
		).toBe("active");
		expect(coordinator.getState().subscriptions.find((sub) => sub.taskId === "task-off")?.blocker).toBeNull();
		await pollOnce();
		expect(harness.fake.metadataCalls()).toBe(0);
	});

	it("caps a merged terminal episode at three reads and never re-arms on restart", async () => {
		const harness = makeCoordinator({
			metadata: () => makeMetadata("merged", "scope-A", 49),
		});
		const coordinator = track(harness.coordinator);
		expect(
			(
				await coordinator.addSubscription(
					descriptor({
						consumers: { comments: false, mergeCompletion: true, autoMerge: false, autoReview: false },
					}),
				)
			).status,
		).toBe("active");

		await pollOnce(); // reconciliation read 1
		await pollOnce(); // reconciliation read 2
		await pollOnce(); // reconciliation read 3
		await pollOnce(); // budget exhausted: no fourth read, merged_unresolved persisted
		expect(harness.fake.metadataCalls()).toBe(3);

		const record = await harness.store.loadRecord(PR49);
		expect(record.ok).toBe(true);
		if (!record.ok) {
			return;
		}
		expect(record.record.taskBindings[0]?.terminalStop?.reason).toBe("merged_unresolved");
		expect(record.record.taskBindings[0]?.terminalStop?.reconciliationReads).toBe(3);
		expect(coordinator.getState().polls[0]?.nextPollAt).toBeNull();

		// Restart: a fresh coordinator sharing the same in-memory store on
		// the same record never re-arms.
		const restarted = track(
			makeCoordinator({ store: harness.store, schedulerLockPath: join(root, "lock-restart") }).coordinator,
		);
		expect(
			(
				await restarted.addSubscription(
					descriptor({
						consumers: { comments: false, mergeCompletion: true, autoMerge: false, autoReview: false },
					}),
				)
			).status,
		).toBe("active");
		await pollOnce();
		expect(harness.fake.metadataCalls()).toBe(3);
		expect(restarted.getState().polls.every((poll) => poll.nextPollAt === null)).toBe(true);
	});
	it("resumes replay above the persisted cursor after a restart", async () => {
		const harness = makeCoordinator();
		const coordinator = track(harness.coordinator);
		expect((await coordinator.addSubscription(descriptor())).status).toBe("active");

		// First session: the poll emits a snapshot hint (seq 1) and reading it
		// persists the per-consumer replay cursor on the binding.
		await pollOnce();
		const first = await coordinator.readTaskSnapshotEvents("ws-1", "task-1", "comments");
		expect(first.events.map((event) => event.seq)).toEqual([1]);
		expect(first.nextCursor).toBe(1);

		// Restart: a fresh coordinator sharing the same store reseeds its
		// in-memory event sequence from the persisted cursor, so already
		// consumed hints are never replayed again.
		const restarted = track(
			makeCoordinator({ store: harness.store, schedulerLockPath: join(root, "lock-restart") }).coordinator,
		);
		expect((await restarted.addSubscription(descriptor())).status).toBe("active");
		await pollOnce();
		const resumed = await restarted.readTaskSnapshotEvents("ws-1", "task-1", "comments");
		expect(resumed.events.map((event) => event.seq)).toEqual([2]);
		expect(resumed.nextCursor).toBe(2);
	});

	it("seeds the in-memory event sequence from the highest persisted cursor across consumers (AM-3)", async () => {
		const harness = makeCoordinator();
		const coordinator = track(harness.coordinator);
		// A fresh binding with a persisted autoMerge replay cursor must
		// resume above it even if the comments cursor is lower/absent.
		await harness.store.createRecord({
			canonicalPrKey: "github|github.com|cline/kanban|49",
			provider: "github" as const,
			host: "github.com",
			repository: "cline/kanban",
			number: 49,
		});
		await harness.store.upsertTaskBinding("github|github.com|cline/kanban|49", {
			workspaceId: "ws-1",
			taskId: "task-1",
		});
		const seeded = await harness.store.updateTaskBinding(
			"github|github.com|cline/kanban|49",
			{ workspaceId: "ws-1", taskId: "task-1" },
			undefined,
			(item) => ({
				...item,
				replayCursors: {
					...item.replayCursors,
					comments: 1,
					autoMerge: 7,
				},
			}),
		);
		expect(seeded.ok).toBe(true);

		expect((await coordinator.addSubscription(descriptor())).status).toBe("active");
		await pollOnce();
		// The first hint after resume is seq 8 (above the max persisted cursor 7).
		const events = await coordinator.readTaskSnapshotEvents("ws-1", "task-1", "autoMerge");
		expect(events.events.map((event) => event.seq)).toEqual([8]);
		expect(events.nextCursor).toBe(8);
	});

	it("backs off through the 60/120/240/480/900s ladder on repeated failures", async () => {
		const callTimes: number[] = [];
		const harness = makeCoordinator({
			metadata: () => {
				callTimes.push(Date.now());
				return { kind: "failed", failure: failure("network") };
			},
		});
		const coordinator = track(harness.coordinator);
		expect((await coordinator.addSubscription(descriptor())).status).toBe("active");

		// First poll uses the normal 60s interval; each failed poll then
		// schedules the 60/120/240/480/900 backoff ladder.
		const advances = [60_000, 60_000, 120_000, 240_000, 480_000, 900_000];
		for (let index = 0; index < advances.length; index += 1) {
			await vi.advanceTimersByTimeAsync(advances[index]);
			await settle();
			expect(harness.fake.metadataCalls()).toBe(index + 1);
			const poll = coordinator.getState().polls[0];
			if (poll) {
				expect(poll.consecutiveFailures).toBe(index + 1);
			}
		}
		// The observed gap between successive reads is the scheduled backoff
		// plus/minus one settle window of fake-clock drift.
		for (let index = 1; index < callTimes.length; index += 1) {
			const gap = callTimes[index] - callTimes[index - 1];
			const expected = advances[index];
			expect(gap).toBeGreaterThanOrEqual(expected);
			expect(gap).toBeLessThanOrEqual(expected + 6_000);
		}
	});

	it("honors the rate-limit reset deadline before backing off", async () => {
		const resetAt = BASE_TIME + 5 * 60 * 60 * 1000;
		const harness = makeCoordinator({
			metadata: () => ({ kind: "failed", failure: failure("rate_limit", { rateLimitResetAt: resetAt }) }),
		});
		const coordinator = track(harness.coordinator);
		expect((await coordinator.addSubscription(descriptor())).status).toBe("active");

		await vi.advanceTimersByTimeAsync(60_000);
		await settle();
		const poll = coordinator.getState().polls[0];
		expect(harness.fake.metadataCalls()).toBe(1);
		if (poll) {
			expect(poll.rateLimitDeadline).toBe(resetAt);
			expect(poll.nextPollAt).toBe(resetAt);
		}
		// Ticks before the reset schedule no further reads.
		await vi.advanceTimersByTimeAsync(10 * 60 * 1000);
		expect(harness.fake.metadataCalls()).toBe(1);
	});

	it("blocks on missing credentials without repeated login attempts", async () => {
		const harness = makeCoordinator({
			scopeResult: { ok: false, failure: failure("auth", { message: "no authenticated GitHub account" }) },
		});
		const coordinator = track(harness.coordinator);

		const first = await coordinator.addSubscription(descriptor());
		expect(first).toEqual({ status: "blocked", blocker: "auth" });
		const second = await coordinator.addSubscription(descriptor({ workspaceId: "ws-2", taskId: "task-2" }));
		expect(second).toEqual({ status: "blocked", blocker: "auth" });
		expect(harness.fake.scopeCalls()).toBe(1);
		expect(coordinator.getState().authBlocker).toBe("no authenticated GitHub account");
		expect(coordinator.getState().subscriptions.every((sub) => sub.blocker === "auth")).toBe(true);
	});

	it("recovers initial auth-blocked subscriptions on refresh before any poll exists", async () => {
		const scope: AccessScope = { accessScopeId: "scope-A", login: "alice", tokenSource: "GH_TOKEN" };
		const harness = makeCoordinator({
			scopeResult: (index) =>
				index === 0
					? { ok: false, failure: failure("auth", { message: "credentials unavailable" }) }
					: { ok: true, scope },
		});
		const coordinator = track(harness.coordinator);
		expect((await coordinator.addSubscription(descriptor())).status).toBe("blocked");
		expect((await coordinator.addSubscription(descriptor({ taskId: "task-2" }))).status).toBe("blocked");
		expect(coordinator.getState().polls).toHaveLength(0);
		await coordinator.refresh(PR49, "unresolved");
		expect(harness.fake.scopeCalls()).toBe(2);
		expect(coordinator.getState().authBlocker).toBeNull();
		expect(coordinator.getState().subscriptions.every((sub) => sub.active)).toBe(true);
		expect(coordinator.getState().polls[0]?.nextPollAt).not.toBeNull();
		const record = await harness.store.loadRecord(PR49);
		expect(record.ok && record.record.taskBindings).toHaveLength(2);
	});

	it("throttles failed initial credential probes during reconciliation", async () => {
		const scope: AccessScope = { accessScopeId: "scope-A", login: "alice", tokenSource: "GH_TOKEN" };
		const harness = makeCoordinator({
			scopeResult: (index) =>
				index === 0
					? { ok: false, failure: failure("auth", { message: "credentials unavailable" }) }
					: { ok: true, scope },
		});
		const coordinator = track(harness.coordinator);
		await coordinator.addSubscription(descriptor());
		await coordinator.recoverBlockedSubscriptions();
		expect(harness.fake.scopeCalls()).toBe(1);
		await vi.advanceTimersByTimeAsync(POLL_MS);
		await coordinator.recoverBlockedSubscriptions();
		expect(harness.fake.scopeCalls()).toBe(2);
		expect(coordinator.getState().subscriptions[0]?.active).toBe(true);
	});

	it("keeps the runtime serving when another process holds the scheduler lock", async () => {
		const lockDir = join(root, "scheduler-lock");
		const first = track(makeCoordinator({ schedulerLockPath: lockDir }).coordinator);
		await first.start();
		await settle();
		expect((await first.addSubscription(descriptor())).status).toBe("active");
		expect(first.getState().schedulerBlocked).toBe(false);
		expect(first.getState().started).toBe(true);

		const errors: string[] = [];
		const second = track(
			makeCoordinator({ schedulerLockPath: lockDir, logError: (message) => errors.push(message) }).coordinator,
		);
		await second.start();
		await settle();
		expect((await second.addSubscription(descriptor({ workspaceId: "ws-2", taskId: "task-2" }))).status).toBe(
			"blocked",
		);
		expect(second.getState().schedulerBlocked).toBe(true);
		expect(second.getState().started).toBe(true);
		expect(errors.some((line) => line.includes("scheduler lock"))).toBe(true);
	});

	it("classifies orphan records after the first eligible subscription: linked records stay, unlinked records age out", async () => {
		const store = new InMemoryPrRecordStore({ now: () => Date.now() });
		const linkedKey = "github|github.com|cline/kanban|71";
		const unlinkedKey = "github|github.com|cline/kanban|72";
		const freshKey = "github|github.com|cline/kanban|73";
		await store.createRecord({
			canonicalPrKey: linkedKey,
			provider: "github",
			host: "github.com",
			repository: "cline/kanban",
			number: 71,
		});
		await store.createRecord({
			canonicalPrKey: unlinkedKey,
			provider: "github",
			host: "github.com",
			repository: "cline/kanban",
			number: 72,
		});
		await store.createRecord({
			canonicalPrKey: freshKey,
			provider: "github",
			host: "github.com",
			repository: "cline/kanban",
			number: 73,
		});
		// Pre-age the two unlinked candidates.
		await store.updateRecord(unlinkedKey, undefined, (record) => ({ ...record, orphanedAt: 1 }));
		await store.updateRecord(freshKey, undefined, (record) => ({ ...record, orphanedAt: BASE_TIME - 1000 }));

		const boards: Array<{ workspaceId: string; board: RuntimeBoardData }> = [
			{ workspaceId: "ws-1", board: boardWithCards([{ id: "task-71", column: "in_progress", pr: 71 }]) },
		];
		// Hold the orphan pass at the board-listing step so the test never
		// reads the store concurrently with the pass's writes (same lock
		// request).
		const passState: { release: (() => void) | null } = { release: null };
		const passGate = new Promise<void>((resolve) => {
			passState.release = resolve;
		});
		const coordinator = track(
			makeCoordinator({
				store,
				listBoards: async () => {
					await passGate;
					return boards;
				},
			}).coordinator,
		);
		// start() acquires nothing: the orphan pass starts lazily right after
		// the FIRST eligible subscription takes the scheduler lock.
		await coordinator.start();
		expect((await coordinator.addSubscription(descriptor())).status).toBe("active");
		passState.release?.();
		// Wait for the background pass to finish (its lock acquisition does
		// real I/O whose fake-clock duration varies under load).
		await waitFor(async () => (await store.loadRecord(unlinkedKey)).ok === false);

		expect((await store.loadRecord(linkedKey)).ok).toBe(true);
		expect(await store.loadRecord(unlinkedKey)).toEqual({ ok: false, reason: "not_found" });
		const fresh = await store.loadRecord(freshKey);
		expect(fresh.ok).toBe(true);
		if (fresh.ok) {
			expect(fresh.record.orphanedAt).toBe(BASE_TIME - 1000);
		}
	});

	it("retains feedback per source: an unchanged page never freezes a changed one", async () => {
		const i1: GitHubPrNormalizedFeedbackEvent = {
			kind: "inline_comment",
			providerId: "i1",
			authorLogin: "human",
			authorKind: "human",
			isOwnAccount: false,
			reviewState: null,
			threadResolved: null,
			threadDeleted: null,
			threadOutdated: null,
			updatedAt: 1,
			bodyDigest: "digest-i1",
		};
		const c1: GitHubPrNormalizedFeedbackEvent = { ...i1, kind: "conversation_comment", providerId: "c1" };
		const r1: GitHubPrNormalizedFeedbackEvent = { ...i1, kind: "review", providerId: "r1" };
		const r2: GitHubPrNormalizedFeedbackEvent = { ...i1, kind: "review", providerId: "r2" };
		const threadState = (resolved: boolean) => new Map([["i1", { resolved, outdated: false }]]);
		const harness = makeCoordinator({
			list: (source, callIndex) => {
				if (source === "reviews") {
					return callIndex === 0
						? { kind: "ok", events: [r1], bodyDigest: "reviews-1" }
						: { kind: "ok", events: [r1, r2], bodyDigest: "reviews-2" };
				}
				if (source === "conversationComments") {
					return callIndex === 0
						? { kind: "ok", events: [c1], bodyDigest: "conversation-1" }
						: { kind: "not_modified" };
				}
				return callIndex === 0 ? { kind: "ok", events: [i1], bodyDigest: "inline-1" } : { kind: "not_modified" };
			},
			threads: (callIndex) => ({ kind: "ok_threads", threads: threadState(callIndex > 0) }),
		});
		const coordinator = track(harness.coordinator);
		expect((await coordinator.addSubscription(descriptor())).status).toBe("active");

		await pollOnce();
		let snapshot = coordinator.getSnapshotsForTask("ws-1", "task-1");
		expect(snapshot?.feedback?.map((event) => event.providerId)).toEqual(["r1", "c1", "i1"]);
		expect(snapshot?.feedback?.find((event) => event.providerId === "i1")?.threadResolved).toBe(false);

		// Reviews changed; conversation and inline are unchanged and must
		// still contribute their retained events.
		await pollOnce();
		snapshot = coordinator.getSnapshotsForTask("ws-1", "task-1");
		expect(snapshot?.feedback?.map((event) => event.providerId)).toEqual(["r1", "r2", "c1", "i1"]);
		// Fresh thread state re-applies to the retained inline event.
		expect(snapshot?.feedback?.find((event) => event.providerId === "i1")?.threadResolved).toBe(true);
	});

	it("keeps last feedback state when one source fails", async () => {
		const r1: GitHubPrNormalizedFeedbackEvent = {
			kind: "review",
			providerId: "r1",
			authorLogin: "human",
			authorKind: "human",
			isOwnAccount: false,
			reviewState: "submitted",
			threadResolved: null,
			threadDeleted: null,
			threadOutdated: null,
			updatedAt: 1,
			bodyDigest: "digest-r1",
		};
		const c1: GitHubPrNormalizedFeedbackEvent = { ...r1, kind: "conversation_comment", providerId: "c1" };
		const i1: GitHubPrNormalizedFeedbackEvent = { ...r1, kind: "inline_comment", providerId: "i1" };
		const harness = makeCoordinator({
			list: (source, callIndex) => {
				if (source === "reviews" && callIndex === 1) {
					return { kind: "failed", failure: failure("network") };
				}
				if (source === "reviews") {
					return { kind: "ok", events: [r1], bodyDigest: "reviews" };
				}
				return source === "conversationComments"
					? { kind: "ok", events: [c1], bodyDigest: "conversation" }
					: { kind: "ok", events: [i1], bodyDigest: "inline" };
			},
		});
		const coordinator = track(harness.coordinator);
		expect((await coordinator.addSubscription(descriptor())).status).toBe("active");

		await pollOnce();
		const first = coordinator.getSnapshotsForTask("ws-1", "task-1");
		expect(first?.feedback?.map((event) => event.providerId)).toEqual(["r1", "c1", "i1"]);

		// Cycle 2: reviews fails → last state retained, failure counted,
		// next poll backs off.
		await pollOnce();
		const second = coordinator.getSnapshotsForTask("ws-1", "task-1");
		expect(second?.feedback?.map((event) => event.providerId)).toEqual(["r1", "c1", "i1"]);
		const poll = coordinator.getState().polls[0];
		expect(poll?.consecutiveFailures).toBe(1);
		expect(poll?.nextPollAt).not.toBeNull();
	});

	it("blocks only the failing PR on an access failure; the other PR keeps polling", async () => {
		const reads: Record<number, number> = { 49: 0, 50: 0 };
		const harness = makeCoordinator({
			metadata: (_n, prNumber) => {
				reads[prNumber] = (reads[prNumber] ?? 0) + 1;
				// PR 49's second read is 403; everything else succeeds.
				if (prNumber === 49 && reads[49] === 2) {
					return { kind: "failed", failure: failure("access", { message: "HTTP 403: permission denied" }) };
				}
				return makeMetadata("open", "scope-A", prNumber);
			},
		});
		const coordinator = track(harness.coordinator);
		expect((await coordinator.addSubscription(descriptor())).status).toBe("active");
		expect(
			(
				await coordinator.addSubscription(
					descriptor({ taskId: "task-2", canonicalPrKey: "github|github.com|cline/kanban|50" }),
				)
			).status,
		).toBe("active");

		await pollOnce(); // both PRs read fine
		expect(coordinator.getState().polls.every((poll) => poll.accessBlocker === null)).toBe(true);
		await pollOnce(); // PR 49 hits 403, PR 50 succeeds

		// Access is per-(PR, scope): only PR 49's poll stops.
		const blocked = coordinator.getState().polls.find((poll) => poll.prKey === PR49);
		const other = coordinator.getState().polls.find((poll) => poll.prKey === "github|github.com|cline/kanban|50");
		expect(blocked?.accessBlocker).toBe("HTTP 403: permission denied");
		expect(blocked?.nextPollAt).toBeNull();
		expect(other?.accessBlocker).toBeNull();
		expect(other?.nextPollAt).not.toBeNull();

		// Ticks read only the healthy PR.
		const readsOf50 = harness.fake.metadataCallsFor(50);
		await vi.advanceTimersByTimeAsync(10 * 60 * 1000);
		await settle();
		expect(harness.fake.metadataCallsFor(49)).toBe(2);
		expect(harness.fake.metadataCallsFor(50)).toBeGreaterThan(readsOf50);

		// An explicit refresh re-probes and re-arms the blocked PR.
		await coordinator.refresh(PR49, "scope-A");
		expect(coordinator.getState().polls.find((poll) => poll.prKey === PR49)?.accessBlocker).toBeNull();
		expect(coordinator.getState().polls.find((poll) => poll.prKey === PR49)?.nextPollAt).not.toBeNull();
	});

	it("re-probes the identity on refresh and clears a sticky auth blocker without restart", async () => {
		const harness = makeCoordinator({
			metadata: (n) =>
				n === 0
					? { kind: "failed", failure: failure("auth", { message: "HTTP 401: token expired" }) }
					: makeMetadata("open", "scope-A", 49),
		});
		const coordinator = track(harness.coordinator);
		expect((await coordinator.addSubscription(descriptor())).status).toBe("active");

		// An auth-category read failure stops ALL polling and is sticky.
		await pollOnce();
		expect(coordinator.getState().authBlocker).toBe("HTTP 401: token expired");
		expect(coordinator.getState().polls.every((poll) => poll.nextPollAt === null)).toBe(true);

		// An explicit refresh re-probes the identity (scope call #2) and a
		// successful read clears the blocker, re-arming polling.
		await coordinator.refresh(PR49, "scope-A");
		expect(harness.fake.scopeCalls()).toBe(2);
		expect(coordinator.getState().authBlocker).toBeNull();
		expect(harness.fake.metadataCalls()).toBe(2);
		expect(coordinator.getState().polls[0]?.nextPollAt).not.toBeNull();
	});

	it("invalidates old-scope snapshots when an account switch is detected on refresh", async () => {
		const scopeA = { accessScopeId: "scope-A", login: "alice", tokenSource: "GH_TOKEN" };
		const scopeB = { accessScopeId: "scope-B", login: "bob", tokenSource: "GH_TOKEN" };
		const harness = makeCoordinator({
			scope: scopeA,
			scopeResult: (callIndex) => (callIndex === 0 ? { ok: true, scope: scopeA } : { ok: true, scope: scopeB }),
		});
		const coordinator = track(harness.coordinator);
		expect((await coordinator.addSubscription(descriptor())).status).toBe("active");
		await pollOnce();
		expect(harness.coordinator.getSnapshotsForTask("ws-1", "task-1")?.metadata?.accessScopeId).toBe("scope-A");
		const readsSoFar = harness.fake.metadataCalls();

		// The user switches accounts; an explicit refresh re-probes the
		// identity and resolves the NEW scope. The requested old scope no
		// longer matches, so no further reads happen for it.
		await coordinator.refresh(PR49, "scope-A");
		expect(harness.fake.scopeCalls()).toBe(2);
		expect(harness.fake.metadataCalls()).toBe(readsSoFar);
		// Old-scope in-memory snapshots are invalidated (never shown for the
		// wrong account).
		expect(harness.coordinator.getSnapshotsForTask("ws-1", "task-1")?.metadata).toBeNull();
		expect(coordinator.getState().authBlocker).toBeNull();
	});

	it("forces a fresh re-read after a failed metadata snapshot write", async () => {
		class FailingSnapshotStore extends InMemoryPrRecordStore {
			private failuresRemaining = 1;
			override async setMetadataSnapshot(
				canonicalPrKey: string,
				snapshot: GitHubPrTrackingRecord["snapshots"][string],
			): Promise<PrRecordUpdateResult> {
				if (this.failuresRemaining > 0) {
					this.failuresRemaining -= 1;
					return { ok: false, reason: "conflict" };
				}
				return await super.setMetadataSnapshot(canonicalPrKey, snapshot);
			}
		}
		const harness = makeCoordinator({ store: new FailingSnapshotStore({ now: () => Date.now() }) });
		const coordinator = track(harness.coordinator);
		expect((await coordinator.addSubscription(descriptor())).status).toBe("active");

		await pollOnce(); // metadata read 0 (fresh: a new poll state has no metadata); snapshot write fails
		expect(harness.fake.metadataFreshFlags()).toEqual([true]);
		await pollOnce(); // metadata read 1 (fresh=true) so applied state catches the digest
		expect(harness.fake.metadataFreshFlags()).toEqual([true, true]);
	});

	it("any current card, in any column, keeps a record linked for orphan classification", async () => {
		const store = new InMemoryPrRecordStore({ now: () => Date.now() });
		const reviewLinkedKey = "github|github.com|cline/kanban|81";
		const backlogLinkedKey = "github|github.com|cline/kanban|82";
		const unlinkedKey = "github|github.com|cline/kanban|83";
		await store.createRecord({
			canonicalPrKey: reviewLinkedKey,
			provider: "github",
			host: "github.com",
			repository: "cline/kanban",
			number: 81,
		});
		await store.createRecord({
			canonicalPrKey: backlogLinkedKey,
			provider: "github",
			host: "github.com",
			repository: "cline/kanban",
			number: 82,
		});
		await store.createRecord({
			canonicalPrKey: unlinkedKey,
			provider: "github",
			host: "github.com",
			repository: "cline/kanban",
			number: 83,
		});
		const boards: Array<{ workspaceId: string; board: RuntimeBoardData }> = [
			{
				workspaceId: "ws-1",
				board: boardWithCards([
					{ id: "review-card", column: "review", pr: 81 },
					{ id: "backlog-card", column: "backlog", pr: 82 },
				]),
			},
		];
		const coordinator = track(makeCoordinator({ store, listBoards: async () => boards }).coordinator);
		// The orphan pass starts after the first eligible subscription.
		expect((await coordinator.addSubscription(descriptor())).status).toBe("active");
		// Wait for the background pass to finish (real lock I/O under load).
		await waitFor(async () => {
			const probe = await store.loadRecord(unlinkedKey);
			return probe.ok && probe.record.orphanedAt !== null;
		});

		// Both linked records stay un-orphaned regardless of column: a card in
		// history (backlog) is still "current".
		const reviewLinked = await store.loadRecord(reviewLinkedKey);
		expect(reviewLinked.ok).toBe(true);
		if (reviewLinked.ok) {
			expect(reviewLinked.record.orphanedAt).toBeNull();
		}
		const backlogLinked = await store.loadRecord(backlogLinkedKey);
		expect(backlogLinked.ok).toBe(true);
		if (backlogLinked.ok) {
			expect(backlogLinked.record.orphanedAt).toBeNull();
		}
		// The unlinked record gets the retention clock started (not deleted
		// yet because the clock is fresh).
		const unlinked = await store.loadRecord(unlinkedKey);
		expect(unlinked.ok).toBe(true);
		if (unlinked.ok) {
			expect(unlinked.record.orphanedAt).not.toBeNull();
		}
	});

	it("does not mutate shared records while the scheduler is locked by another process", async () => {
		const store = new InMemoryPrRecordStore({ now: () => Date.now() });
		await store.createRecord({
			canonicalPrKey: PR49,
			provider: "github",
			host: "github.com",
			repository: "cline/kanban",
			number: 49,
		});
		const lockPath = join(root, "lock-blocked-mutation");
		mkdirSync(lockPath, { recursive: true });
		const release = await lockfile.lock(lockPath, {
			stale: 10 * 60 * 1000,
			retries: 0,
			realpath: false,
			lockfilePath: join(lockPath, ".scheduler.lock"),
		});
		try {
			const harness = makeCoordinator({ store, schedulerLockPath: lockPath });
			const coordinator = track(harness.coordinator);
			const added = await coordinator.addSubscription(descriptor());
			expect(added.status).toBe("blocked");
			if (added.status === "blocked") {
				expect(added.blocker).toBe("scheduler");
			}
			// No orphan pass can run while this runtime cannot be the sole
			// scheduler: no eligible subscription ever acquired the lock, so
			// the unlinked record must stay untouched.
			await coordinator.start();
			await settle();
			const record = await store.loadRecord(PR49);
			expect(record.ok).toBe(true);
			if (record.ok) {
				expect(record.record.orphanedAt).toBeNull();
			}
		} finally {
			await release();
		}
	});

	it("retains a changed source's events when another source fails in the same cycle", async () => {
		const r1: GitHubPrNormalizedFeedbackEvent = {
			kind: "review",
			providerId: "r1",
			authorLogin: "human",
			authorKind: "human",
			isOwnAccount: false,
			reviewState: "submitted",
			threadResolved: null,
			threadDeleted: null,
			threadOutdated: null,
			updatedAt: 1,
			bodyDigest: "digest-r1",
		};
		const r2: GitHubPrNormalizedFeedbackEvent = { ...r1, providerId: "r2" };
		const c1: GitHubPrNormalizedFeedbackEvent = { ...r1, kind: "conversation_comment", providerId: "c1" };
		const i1: GitHubPrNormalizedFeedbackEvent = { ...r1, kind: "inline_comment", providerId: "i1" };
		const harness = makeCoordinator({
			list: (source, callIndex) => {
				if (source === "reviews") {
					if (callIndex === 0) {
						return { kind: "ok", events: [r1], bodyDigest: "reviews-1" };
					}
					if (callIndex === 1) {
						return { kind: "ok", events: [r1, r2], bodyDigest: "reviews-2" };
					}
					// The adapter recorded the reviews-2 digest in cycle 2, so
					// cycle 3's non-fresh read reports not_modified.
					return { kind: "not_modified" };
				}
				if (source === "conversationComments") {
					if (callIndex === 1) {
						return { kind: "failed", failure: failure("network") };
					}
					return { kind: "ok", events: [c1], bodyDigest: "conversation" };
				}
				return callIndex === 0 ? { kind: "ok", events: [i1], bodyDigest: "inline" } : { kind: "not_modified" };
			},
		});
		const coordinator = track(harness.coordinator);
		expect((await coordinator.addSubscription(descriptor())).status).toBe("active");

		await pollOnce();
		let snapshot = coordinator.getSnapshotsForTask("ws-1", "task-1");
		expect(snapshot?.feedback?.map((event) => event.providerId)).toEqual(["r1", "c1", "i1"]);

		// Cycle 2: reviews CHANGED (r2 added) but conversation FAILS. The
		// publish is withheld, yet the changed events must be retained.
		await pollOnce();
		snapshot = coordinator.getSnapshotsForTask("ws-1", "task-1");
		expect(snapshot?.feedback?.map((event) => event.providerId)).toEqual(["r1", "c1", "i1"]);
		const poll = coordinator.getState().polls[0];
		expect(poll?.consecutiveFailures).toBe(1);
		expect(poll?.nextPollAt).not.toBeNull();

		// Cycle 3: everything recovers; r2 must still appear (the retained
		// changed events survived the failed cycle, so cycle 3's
		// not_modified reviews read contributes r1+r2).
		await vi.advanceTimersByTimeAsync(POLL_MS); // backoff > 60s
		await settle();
		await pollOnce();
		snapshot = coordinator.getSnapshotsForTask("ws-1", "task-1");
		expect(snapshot?.feedback?.map((event) => event.providerId)).toEqual(["r1", "r2", "c1", "i1"]);
	});

	it("re-subscribing after unsubscribe forces fresh reads and repopulates feedback", async () => {
		const r1: GitHubPrNormalizedFeedbackEvent = {
			kind: "review",
			providerId: "r1",
			authorLogin: "human",
			authorKind: "human",
			isOwnAccount: false,
			reviewState: "submitted",
			threadResolved: null,
			threadDeleted: null,
			threadOutdated: null,
			updatedAt: 1,
			bodyDigest: "digest-r1",
		};
		const c1: GitHubPrNormalizedFeedbackEvent = { ...r1, kind: "conversation_comment", providerId: "c1" };
		const i1: GitHubPrNormalizedFeedbackEvent = { ...r1, kind: "inline_comment", providerId: "i1" };
		const harness = makeCoordinator({
			list: (source) =>
				source === "reviews"
					? { kind: "ok", events: [r1], bodyDigest: "reviews" }
					: source === "conversationComments"
						? { kind: "ok", events: [c1], bodyDigest: "conversation" }
						: { kind: "ok", events: [i1], bodyDigest: "inline" },
		});
		const coordinator = track(harness.coordinator);
		expect((await coordinator.addSubscription(descriptor())).status).toBe("active");

		await pollOnce();
		let snapshot = coordinator.getSnapshotsForTask("ws-1", "task-1");
		expect(snapshot?.feedback?.map((event) => event.providerId)).toEqual(["r1", "c1", "i1"]);

		// Last subscriber leaves: transient feedback drops immediately.
		await coordinator.removeSubscription("ws-1", "task-1");
		expect(coordinator.getSnapshotsForTask("ws-1", "task-1")).toBeNull();

		// Re-subscribing must force FRESH reads for every source: the adapter
		// digest cache outlives the dropped retained events, so without the
		// fresh flag every source would report not_modified and feedback
		// could never repopulate.
		expect((await coordinator.addSubscription(descriptor())).status).toBe("active");
		await pollOnce();
		snapshot = coordinator.getSnapshotsForTask("ws-1", "task-1");
		expect(snapshot?.feedback?.map((event) => event.providerId)).toEqual(["r1", "c1", "i1"]);
	});

	it("advances snapshot freshness on not_modified metadata reads", async () => {
		const harness = makeCoordinator({
			metadata: (n) => (n === 0 ? makeMetadata("open", "scope-A", 49) : { kind: "not_modified" }),
		});
		const coordinator = track(harness.coordinator);
		expect((await coordinator.addSubscription(descriptor())).status).toBe("active");

		await pollOnce(); // fresh authoritative read (a new poll state has no metadata)
		const snapshot = coordinator.getSnapshotsForTask("ws-1", "task-1");
		expect(snapshot?.isStale).toBe(false);
		const firstCheckedAt = snapshot?.checkedAt ?? null;

		// A poll that only confirms "unchanged" must still advance freshness:
		// a healthy PR must not read as stale in its steady state.
		await pollOnce();
		expect(harness.fake.metadataCalls()).toBe(2);
		expect(harness.fake.metadataFreshFlags()).toEqual([true, false]);
		const secondSnapshot = coordinator.getSnapshotsForTask("ws-1", "task-1");
		expect(secondSnapshot?.isStale).toBe(false);
		expect(secondSnapshot?.checkedAt).not.toBe(firstCheckedAt);
		const secondCheckedAt = secondSnapshot?.checkedAt ?? null;
		if (secondCheckedAt !== null && firstCheckedAt !== null) {
			expect(secondCheckedAt).toBeGreaterThan(firstCheckedAt);
		}
		// The persisted snapshot carries the advanced checkedAt too.
		const record = await harness.store.loadRecord(PR49);
		expect(record.ok).toBe(true);
		if (record.ok && secondCheckedAt !== null) {
			expect(record.record.snapshots["scope-A"]?.checkedAt).toBe(secondCheckedAt);
		}
	});

	it("re-keys stranded subscriptions to the resolved scope when the account switches", async () => {
		const scopeA = { accessScopeId: "scope-A", login: "alice", tokenSource: "GH_TOKEN" };
		const scopeB = { accessScopeId: "scope-B", login: "bob", tokenSource: "GH_TOKEN" };
		const harness = makeCoordinator({
			scope: scopeA,
			scopeResult: (callIndex) => (callIndex === 0 ? { ok: true, scope: scopeA } : { ok: true, scope: scopeB }),
		});
		const coordinator = track(harness.coordinator);
		expect((await coordinator.addSubscription(descriptor())).status).toBe("active");
		await pollOnce();
		expect(harness.coordinator.getSnapshotsForTask("ws-1", "task-1")?.metadata?.accessScopeId).toBe("scope-A");

		// The user switches accounts mid-session; an explicit refresh
		// re-probes and resolves scope-B. The old-scope poll state is
		// invalidated, but the subscription itself is re-keyed to scope-B so
		// it is not stranded forever.
		await coordinator.refresh(PR49, "scope-A");
		const sub = coordinator.getState().subscriptions.find((item) => item.workspaceId === "ws-1");
		expect(sub?.accessScopeId).toBe("scope-B");
	});

	it("PRLINK-9: one-shot metadata refresh works with no subscription and creates none", async () => {
		const harness = makeCoordinator();
		const coordinator = track(harness.coordinator);

		// No subscription is registered at all: a display-only refresh of a
		// done task must not create or resume anything.
		expect(coordinator.getState().subscriptions).toHaveLength(0);

		const result = await coordinator.refreshPrMetadataOnce(PR49);
		expect(result.outcome).toBe("refreshed");
		expect(result.error).toBeNull();
		expect(result.metadata?.state).toBe("open");
		expect(result.checkedAt).not.toBeNull();

		// Exactly ONE metadata read: no feedback reads, no consumer dispatch.
		expect(harness.fake.metadataCalls()).toBe(1);
		expect(harness.fake.metadataFreshFlags()).toEqual([false]);
		expect(harness.fake.listCalls()).toEqual([]);
		expect(harness.fake.threadCalls()).toBe(0);

		// Still no subscription was created and no poll was armed.
		expect(coordinator.getState().subscriptions).toHaveLength(0);
		expect(coordinator.getState().polls).toHaveLength(0);

		// The access-scoped snapshot was persisted, creating the record for a
		// PR that was never tracked.
		const record = await harness.store.loadRecord(PR49);
		expect(record.ok).toBe(true);
		if (record.ok && result.checkedAt !== null) {
			expect(record.record.snapshots["scope-A"]?.checkedAt).toBe(result.checkedAt);
		}
	});

	it("PRLINK-9: one-shot not_modified without any cached snapshot never fabricates one", async () => {
		const harness = makeCoordinator({ metadata: () => ({ kind: "not_modified" }) });
		const coordinator = track(harness.coordinator);

		const result = await coordinator.refreshPrMetadataOnce(PR49);
		expect(result.outcome).toBe("failed");
		expect(result.error).toBe("no_cached_snapshot");
		expect(result.metadata).toBeNull();
	});

	it("PRLINK-9: one-shot unsupported host fails without any provider query", async () => {
		const harness = makeCoordinator();
		const coordinator = track(harness.coordinator);

		const result = await coordinator.refreshPrMetadataOnce("gitlab|gitlab.com|group/project|7");
		expect(result.outcome).toBe("failed");
		expect(result.error).toBe("unsupported_host");
		expect(harness.fake.scopeCalls()).toBe(0);
		expect(harness.fake.metadataCalls()).toBe(0);
	});

	it("PRLINK-9: a subscription added after a one-shot refresh loads prState on its first poll", async () => {
		// Simulate the adapter digest cache: the first read of an unchanged
		// body (the one-shot) returns a body and warms the cache; later
		// non-fresh reads of the unchanged body report not_modified.
		let harnessRef: Harness | undefined;
		const harness = makeCoordinator({
			metadata: (callIndex) => {
				const fresh = harnessRef?.fake.metadataFreshFlags()[callIndex] ?? false;
				return fresh || callIndex === 0 ? makeMetadata("open", "scope-A", 49) : { kind: "not_modified" };
			},
		});
		harnessRef = harness;
		const coordinator = track(harness.coordinator);

		// Display-only refresh of an untracked PR: one metadata read, no poll
		// state left behind (the digest cache is now warm).
		const oneShot = await coordinator.refreshPrMetadataOnce(PR49);
		expect(oneShot.outcome).toBe("refreshed");
		expect(coordinator.getState().polls).toHaveLength(0);

		// A subscription added later must load its prState on the FIRST poll,
		// even though the digest cache is warm: the fresh poll state has no
		// metadata and must force a fresh read, so a not_modified first poll
		// can never strand prState (a merged PR is static, so that would
		// persist indefinitely).
		expect((await coordinator.addSubscription(descriptor())).status).toBe("active");
		await pollOnce();

		expect(harness.fake.metadataCalls()).toBe(2);
		expect(harness.fake.metadataFreshFlags()).toEqual([false, true]);
		const record = await harness.store.loadRecord(PR49);
		expect(record.ok).toBe(true);
		if (record.ok) {
			expect(record.record.snapshots["scope-A"]?.state).toBe("open");
		}
	});
});
