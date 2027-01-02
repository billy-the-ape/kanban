import { describe, expect, it, vi } from "vitest";
import type {
	AutoMergePolicy,
	GitHubPrMetadataSnapshot,
	RuntimeBoardCard,
	RuntimeReviewHarnessCatalog,
} from "../../../src/core/api-contract";
import type {
	AutoReviewEvidenceEnvelope,
	AutoReviewMonitoredCheckState,
} from "../../../src/pr-tracking/auto-review-evidence";
import {
	type AutoReviewCoordinatorPort,
	type AutoReviewGlobalSettings,
	type AutoReviewLaunchInput,
	AutoReviewOrchestrator,
	type AutoReviewWorkerLauncher,
	computeAutoReviewRunFingerprint,
	selectAutoReviewClaimant,
	stubAutoReviewWorkerLauncher,
} from "../../../src/pr-tracking/auto-review-orchestration";
import { type GhApiRunner, GitHubGhAdapter } from "../../../src/pr-tracking/github-gh-adapter";
import { InMemoryPrRecordStore } from "../../../src/pr-tracking/in-memory-pr-record-store";
import type { PrConsumerObservation } from "../../../src/pr-tracking/pr-consumer-registry";
import type { PrBoardSnapshot } from "../../../src/pr-tracking/pr-owner-selection";
import { reservePrOperation } from "../../../src/pr-tracking/pr-reservations";
import type { AutoReviewPublisherPort } from "../../../src/review/review-publisher";
import { GitHubAutoReviewPublisher, type PublicationJournalEntry } from "../../../src/review/review-publisher";
import { AUTO_REVIEW_VERDICT_SCHEMA_VERSION, type AutoReviewVerdict } from "../../../src/review/verdict-schema";

const NOW = 1_700_000_000_000;
const PR_KEY = "github|github.com|cline/kanban|49";
const LINK = "https://github.com/cline/kanban/pull/49";
const TASK = { workspaceId: "ws-1", taskId: "task-1" };
const OTHER_TASK = { workspaceId: "ws-1", taskId: "task-2" };
const HEAD = "head-a";
const BASE = "base-1";
const MERGE_BASE = "merge-base-1";

const CATALOG: RuntimeReviewHarnessCatalog = {
	harnesses: [
		{
			id: "pi",
			label: "Pi",
			binary: "pi",
			available: true,
			capabilities: ["read-only-diff", "exact-head-file-read", "bounded-output", "structured-verdict"],
			blocker: null,
		},
	],
};

function makeMetadata(headSha: string = HEAD, overrides: Record<string, unknown> = {}): GitHubPrMetadataSnapshot {
	return {
		accessScopeId: "scope-1",
		checkedAt: NOW,
		state: "open",
		headRepository: "cline/kanban",
		headRef: "feature-branch",
		baseRepository: "cline/kanban",
		baseRef: "main",
		headSha,
		baseSha: BASE,
		mergedAt: null,
		mergeCommitSha: null,
		...overrides,
	} as GitHubPrMetadataSnapshot;
}

function makeCard(overrides: Record<string, unknown> = {}): RuntimeBoardCard {
	return {
		id: TASK.taskId,
		title: "Task",
		pullRequests: [{ url: LINK }],
		...overrides,
	} as RuntimeBoardCard;
}

function makeBoards(cards: RuntimeBoardCard[]): PrBoardSnapshot[] {
	return [
		{
			workspaceId: "ws-1",
			board: { columns: [{ id: "in_progress", cards }] },
		} as PrBoardSnapshot,
	];
}

function makeEvidence(
	headSha: string = HEAD,
	ci?: { terminal: boolean; anyFailure: boolean; state: AutoReviewMonitoredCheckState },
): AutoReviewEvidenceEnvelope {
	return {
		schemaVersion: 1,
		accessScopeId: "scope-1",
		checkedAt: NOW,
		policyRevision: 1,
		headSha,
		baseSha: BASE,
		mergeBaseSha: MERGE_BASE,
		headRepository: "cline/kanban",
		headRef: "feature-branch",
		baseRepository: "cline/kanban",
		baseRef: "main",
		prState: "open",
		draft: false,
		files: [],
		filesComplete: true,
		ci: ci
			? {
					checks: [{ name: "build", state: ci.state, conclusion: ci.state === "success" ? "success" : null }],
					terminal: ci.terminal,
					anyFailure: ci.anyFailure,
				}
			: { checks: [{ name: "build", state: "success", conclusion: "success" }], terminal: true, anyFailure: false },
		complete: true,
		reasons: [],
	};
}

function makeObservation(
	record: PrConsumerObservation["record"],
	metadata: GitHubPrMetadataSnapshot,
	autoReviewDemand = true,
	task: { workspaceId: string; taskId: string } = TASK,
): PrConsumerObservation {
	return {
		task,
		record,
		snapshot: {
			canonicalPrKey: PR_KEY,
			accessScopeId: "scope-1",
			checkedAt: NOW,
			metadata,
			feedback: null,
			feedbackCompleteness: null,
		},
		installedConsumers: { comments: true, mergeCompletion: true, autoMerge: true, autoReview: true },
		consumers: { comments: false, mergeCompletion: false, autoMerge: false, autoReview: autoReviewDemand },
		now: NOW,
	};
}

function makeLauncher(launched: boolean) {
	const inputs: AutoReviewLaunchInput[] = [];
	const launcher: AutoReviewWorkerLauncher = {
		launch: async (input) => {
			inputs.push(input);
			return launched ? { launched: true } : { launched: false, error: "adapter unavailable" };
		},
	};
	return { inputs, launcher };
}

function conflictOnce(store: InMemoryPrRecordStore): () => void {
	const original = store.updateRecord.bind(store);
	let conflicts = 1;
	const spy = vi.spyOn(store, "updateRecord").mockImplementation(async (canonicalPrKey, expectedRevision, mutate) => {
		if (conflicts > 0) {
			conflicts -= 1;
			return { ok: false, reason: "conflict" as const };
		}
		return original(canonicalPrKey, expectedRevision, mutate);
	});
	return () => spy.mockRestore();
}

interface SetupOptions {
	rollout?: "off" | "dry-run" | "active";
	maxIterations?: number;
	policy?: AutoMergePolicy | null;
	launcher?: AutoReviewWorkerLauncher;
	publisher?: (store: InMemoryPrRecordStore) => AutoReviewPublisherPort;
	/** Evidence supplier; use a closure to simulate head changes between observations. */
	evidence?: () => AutoReviewEvidenceEnvelope;
	cards?: RuntimeBoardCard[];
	subscriptions?: ReturnType<AutoReviewCoordinatorPort["listSubscriptions"]>;
}

function setup(options: SetupOptions = {}) {
	const store = new InMemoryPrRecordStore({ now: () => NOW });
	const global: AutoReviewGlobalSettings = {
		autoReviewHarnessId: null,
		autoReviewMaxIterations: options.maxIterations ?? 8,
		autoReviewCanApprove: false,
		autoReviewPromptTemplate: "Review {{head_sha}}",
		autoReviewRolloutMode: options.rollout ?? "active",
	};
	const policy: AutoMergePolicy | null =
		options.policy === undefined
			? { repository: "cline/kanban", requiredChecks: ["build"], mergeMethod: "merge", revision: 1, updatedAt: NOW }
			: options.policy;
	const cards = options.cards ?? [makeCard()];
	const boards = makeBoards(cards);
	const evidence = options.evidence ?? (() => makeEvidence());
	const refreshes: Array<{ prKey: string; accessScopeId: string }> = [];
	const subscriptions = options.subscriptions ?? [
		{
			workspaceId: "ws-1",
			taskId: "task-1",
			canonicalPrKey: PR_KEY,
			accessScopeId: "scope-1",
			consumers: { comments: false, mergeCompletion: false, autoMerge: false, autoReview: true },
		},
	];
	const coordinator: AutoReviewCoordinatorPort = {
		readAutoReviewEvidence: async () => ({ envelope: evidence(), failures: [] }),
		refresh: async (prKey, accessScopeId) => {
			refreshes.push({ prKey, accessScopeId });
			return { coalesced: false };
		},
		listSubscriptions: () => subscriptions,
	};
	const notifications: Array<{ canonicalPrKey: string; launchesUsed: number; cap: number }> = [];
	const orchestrator = new AutoReviewOrchestrator({
		store,
		getCoordinator: () => coordinator,
		loadGlobalSettings: async () => global,
		loadPolicy: async () => policy,
		listBoards: async () => boards,
		getSelectedAgentId: async () => "pi",
		getTaskCard: async (_workspaceId, taskId) => {
			for (const snapshot of boards) {
				for (const column of snapshot.board.columns) {
					const card = column.cards.find((item) => item.id === taskId);
					if (card) {
						return { card, columnId: column.id };
					}
				}
			}
			return null;
		},
		launcher: options.launcher ?? stubAutoReviewWorkerLauncher,
		publisher: options.publisher?.(store),
		notifyIterationLimit: (input) => {
			notifications.push({ canonicalPrKey: input.canonicalPrKey, launchesUsed: input.launchesUsed, cap: input.cap });
		},
		now: () => NOW,
		reviewHarnessCatalog: () => CATALOG,
	});
	return { store, orchestrator, global, notifications, refreshes };
}

async function seedRecord(store: InMemoryPrRecordStore, headSha: string = HEAD): Promise<void> {
	await store.createRecord({
		canonicalPrKey: PR_KEY,
		provider: "github",
		host: "github.com",
		repository: "cline/kanban",
		number: 49,
	});
	await store.upsertTaskBinding(PR_KEY, TASK);
	await store.setMetadataSnapshot(PR_KEY, makeMetadata(headSha));
}

async function loadRecord(store: InMemoryPrRecordStore) {
	const loaded = await store.loadRecord(PR_KEY);
	expect(loaded.ok).toBe(true);
	if (!loaded.ok) {
		throw new Error("record missing");
	}
	return loaded.record;
}

async function seedQueuedRun(store: InMemoryPrRecordStore): Promise<void> {
	await store.updateRecord(PR_KEY, undefined, (record) => ({
		...record,
		autoReview: {
			schemaVersion: 1,
			episode: null,
			runs: [
				{
					schemaVersion: 1,
					fingerprint: "seed",
					canonicalPrKey: PR_KEY,
					workspaceId: TASK.workspaceId,
					taskId: TASK.taskId,
					headSha: HEAD,
					baseSha: BASE,
					mergeBaseSha: null,
					harnessId: "pi",
					harnessRevision: "h",
					promptRevision: "p",
					canApprove: false,
					accessScopeId: "scope-1",
					ciPolicy: { state: "inherit", policyRevision: 1, monitoredChecks: ["build"] },
					state: "queued",
					reason: null,
					attempt: 0,
					launchedAt: null,
					createdAt: NOW,
					updatedAt: NOW,
				},
			],
		},
	}));
}

describe("computeAutoReviewRunFingerprint", () => {
	const base = {
		repository: "cline/kanban",
		canonicalPrKey: PR_KEY,
		headSha: HEAD,
		baseSha: BASE,
		mergeBaseSha: MERGE_BASE,
		harnessId: "pi",
		harnessRevision: "h1",
		promptRevision: "p1",
		canApprove: false,
		accessScopeId: "scope-1",
		ciPolicyRevision: 1,
	};

	it("is stable for the same identity and independent of iteration counters", () => {
		expect(computeAutoReviewRunFingerprint(base)).toBe(computeAutoReviewRunFingerprint({ ...base }));
	});

	it("changes with head, approval policy, harness, prompt, and CI policy identity", () => {
		const fingerprint = computeAutoReviewRunFingerprint(base);
		expect(computeAutoReviewRunFingerprint({ ...base, headSha: "other" })).not.toBe(fingerprint);
		expect(computeAutoReviewRunFingerprint({ ...base, canApprove: true })).not.toBe(fingerprint);
		expect(computeAutoReviewRunFingerprint({ ...base, harnessId: "vibe" })).not.toBe(fingerprint);
		expect(computeAutoReviewRunFingerprint({ ...base, promptRevision: "p2" })).not.toBe(fingerprint);
		expect(computeAutoReviewRunFingerprint({ ...base, ciPolicyRevision: 2 })).not.toBe(fingerprint);
	});
});

describe("selectAutoReviewClaimant", () => {
	it("resolves conflicting overrides deterministically: most restrictive wins", () => {
		const settings = (canApprove: boolean, maxIterations: number) => ({
			enabled: true,
			harnessId: "pi",
			harnessAvailable: true,
			harnessBlocker: null,
			harnessRevision: "h",
			maxIterations,
			canApprove,
			promptTemplate: "t",
			promptRevision: "p",
			rolloutMode: "active" as const,
		});
		const claimant = selectAutoReviewClaimant([
			{ workspaceId: "ws-1", taskId: "a", settings: settings(true, 8) },
			{ workspaceId: "ws-1", taskId: "b", settings: settings(false, 2) },
		]);
		expect(claimant?.taskId).toBe("b");
		expect(selectAutoReviewClaimant([])).toBeNull();
	});
});

describe("rollout gate", () => {
	it("off performs no auto-review work", async () => {
		const { launcher, inputs } = makeLauncher(true);
		const { store, orchestrator } = setup({ rollout: "off", launcher });
		await seedRecord(store);
		await orchestrator.handleObservation(makeObservation(await loadRecord(store), makeMetadata()));
		expect(inputs).toHaveLength(0);
		expect((await loadRecord(store)).autoReview).toBeUndefined();
	});

	it("dry-run is observation-only: no queue, launch, or budget accounting", async () => {
		const { launcher, inputs } = makeLauncher(true);
		const { store, orchestrator } = setup({ rollout: "dry-run", launcher });
		await seedRecord(store);
		await orchestrator.handleObservation(makeObservation(await loadRecord(store), makeMetadata()));
		expect(inputs).toHaveLength(0);
		const after = await loadRecord(store);
		expect(after.autoReview?.runs ?? []).toHaveLength(0);
		expect(after.autoReview?.episode ?? null).toBeNull();
	});

	it("active with the stub launcher blocks visibly and never activates the episode", async () => {
		const { store, orchestrator } = setup({ rollout: "active" }); // stub launcher
		await seedRecord(store);
		await orchestrator.handleObservation(makeObservation(await loadRecord(store), makeMetadata()));
		const after = await loadRecord(store);
		expect(after.autoReview?.runs).toHaveLength(1);
		expect(after.autoReview?.runs[0]?.state).toBe("blocked");
		expect(after.autoReview?.runs[0]?.reason).toContain("AUTOREV-04");
		expect(after.autoReview?.episode).toBeNull();
		expect(after.reservation.state).toBe("none");
		// Legacy comment repair is unchanged while the episode is unactivated.
		await expect(orchestrator.checkAndConsumeRepairIteration(PR_KEY, TASK)).resolves.toEqual({ allowed: true });
	});

	it("active with a real launch persists intent, activates the episode, and releases the slot", async () => {
		const { launcher, inputs } = makeLauncher(true);
		const { store, orchestrator } = setup({ rollout: "active", launcher });
		await seedRecord(store);
		await orchestrator.handleObservation(makeObservation(await loadRecord(store), makeMetadata()));
		expect(inputs).toHaveLength(1);
		expect(inputs[0]?.ciSummary).toBe("build:success");
		const after = await loadRecord(store);
		expect(after.autoReview?.runs[0]?.state).toBe("running");
		expect(after.autoReview?.runs[0]?.attempt).toBe(1);
		expect(after.autoReview?.runs[0]?.launchedAt).toBe(NOW);
		expect(after.autoReview?.episode).toMatchObject({ activated: true, launchesUsed: 1 });
		expect(after.reservation.state).toBe("none");
	});
});

describe("V1 eligibility", () => {
	it("disabled tasks produce no review work and cancel queued runs", async () => {
		const { launcher, inputs } = makeLauncher(true);
		const { store, orchestrator } = setup({ launcher, cards: [makeCard({ autoPrReviewEnabled: false })] });
		await seedRecord(store);
		await seedQueuedRun(store);
		await orchestrator.handleObservation(makeObservation(await loadRecord(store), makeMetadata(), false));
		expect(inputs).toHaveLength(0);
		expect((await loadRecord(store)).autoReview?.runs[0]).toMatchObject({
			state: "stale",
			reason: "auto_review_demand_removed",
		});
	});

	it("fork or unverifiable heads produce no review work", async () => {
		const { launcher, inputs } = makeLauncher(true);
		const { store, orchestrator } = setup({ launcher });
		await seedRecord(store);
		await orchestrator.handleObservation(
			makeObservation(await loadRecord(store), makeMetadata(HEAD, { headRepository: "fork/kanban" })),
		);
		expect(inputs).toHaveLength(0);
		expect((await loadRecord(store)).autoReview?.runs ?? []).toHaveLength(0);
	});

	it("draft and non-open PRs produce no review work", async () => {
		const { launcher, inputs } = makeLauncher(true);
		const { store, orchestrator } = setup({ launcher });
		await seedRecord(store);
		await orchestrator.handleObservation(
			makeObservation(await loadRecord(store), makeMetadata(HEAD, { state: "draft" })),
		);
		expect(inputs).toHaveLength(0);
	});

	it("tasks without a selectable PR produce no review work", async () => {
		const { launcher, inputs } = makeLauncher(true);
		const { store, orchestrator } = setup({ launcher, cards: [makeCard({ pullRequests: [] })] });
		await seedRecord(store);
		await orchestrator.handleObservation(makeObservation(await loadRecord(store), makeMetadata()));
		expect(inputs).toHaveLength(0);
	});
});

describe("CI evidence policy", () => {
	it("a missing policy surfaces a clear configuration state (never an empty pass)", async () => {
		const { launcher, inputs } = makeLauncher(true);
		const { store, orchestrator } = setup({ launcher, policy: null });
		await seedRecord(store);
		await orchestrator.handleObservation(makeObservation(await loadRecord(store), makeMetadata()));
		expect(inputs).toHaveLength(0);
		const after = await loadRecord(store);
		expect(after.autoReview?.runs[0]?.state).toBe("blocked");
		expect(after.autoReview?.runs[0]?.reason).toContain("ci_policy_missing");
	});

	it("pending or missing CI evidence blocks the launch", async () => {
		const { launcher, inputs } = makeLauncher(true);
		const { store, orchestrator } = setup({
			launcher,
			evidence: () => makeEvidence(HEAD, { terminal: false, anyFailure: false, state: "pending" }),
		});
		await seedRecord(store);
		await orchestrator.handleObservation(makeObservation(await loadRecord(store), makeMetadata()));
		expect(inputs).toHaveLength(0);
		expect((await loadRecord(store)).autoReview?.runs[0]).toMatchObject({
			state: "blocked",
			reason: "ci_not_terminal:build:pending",
		});
	});

	it("failed CI does not block an advisory review and supplies sanitized context", async () => {
		const { launcher, inputs } = makeLauncher(true);
		const { store, orchestrator } = setup({
			launcher,
			evidence: () => makeEvidence(HEAD, { terminal: true, anyFailure: true, state: "failure" }),
		});
		await seedRecord(store);
		await orchestrator.handleObservation(makeObservation(await loadRecord(store), makeMetadata()));
		expect(inputs).toHaveLength(1);
		expect(inputs[0]?.ciSummary).toBe("build:failure");
	});
});

describe("coalescing, head changes, and restart recovery", () => {
	it("same-head polling after a launch does not duplicate the worker", async () => {
		const { launcher, inputs } = makeLauncher(true);
		const { store, orchestrator } = setup({ launcher });
		await seedRecord(store);
		await orchestrator.handleObservation(makeObservation(await loadRecord(store), makeMetadata()));
		await orchestrator.handleObservation(makeObservation(await loadRecord(store), makeMetadata()));
		expect(inputs).toHaveLength(1);
	});

	it("unreadable evidence does not invalidate an in-flight run or spend the budget twice", async () => {
		const { launcher, inputs } = makeLauncher(true);
		let evidence = makeEvidence();
		const { store, orchestrator } = setup({ launcher, evidence: () => evidence });
		await seedRecord(store);
		await orchestrator.handleObservation(makeObservation(await loadRecord(store), makeMetadata()));
		evidence = {
			...makeEvidence(),
			headSha: null,
			baseSha: null,
			mergeBaseSha: null,
			filesComplete: false,
			ci: null,
			complete: false,
			reasons: ["network"],
		};
		await orchestrator.handleObservation(makeObservation(await loadRecord(store), makeMetadata()));
		const afterFailure = await loadRecord(store);
		expect(afterFailure.autoReview?.runs.find((run) => run.headSha === HEAD)?.state).toBe("running");
		expect(afterFailure.autoReview?.episode?.launchesUsed).toBe(1);
		expect(inputs).toHaveLength(1);
		evidence = makeEvidence();
		await orchestrator.handleObservation(makeObservation(await loadRecord(store), makeMetadata()));
		expect(inputs).toHaveLength(1);
	});

	it("a head change marks the old run stale and launches the new head", async () => {
		const { launcher, inputs } = makeLauncher(true);
		let currentHead = HEAD;
		const { store, orchestrator } = setup({ launcher, evidence: () => makeEvidence(currentHead) });
		await seedRecord(store);
		await orchestrator.handleObservation(makeObservation(await loadRecord(store), makeMetadata(HEAD)));
		currentHead = "head-b";
		await orchestrator.handleObservation(makeObservation(await loadRecord(store), makeMetadata("head-b")));
		expect(inputs).toHaveLength(2);
		const after = await loadRecord(store);
		const runs = after.autoReview?.runs ?? [];
		expect(runs).toHaveLength(2);
		expect(runs.find((run) => run.headSha === HEAD)?.state).toBe("stale");
		expect(runs.find((run) => run.headSha === "head-b")?.state).toBe("running");
		expect(after.autoReview?.episode?.launchesUsed).toBe(2);
	});

	it("restart reconciliation never blindly duplicates an interrupted launch", async () => {
		const { launcher, inputs } = makeLauncher(true);
		const { store, orchestrator } = setup({ launcher });
		await seedRecord(store);
		await orchestrator.handleObservation(makeObservation(await loadRecord(store), makeMetadata()));
		const restoreConflict = conflictOnce(store);
		try {
			await orchestrator.reconcileOnStartup();
		} finally {
			restoreConflict();
		}
		const afterRestart = await loadRecord(store);
		expect(afterRestart.autoReview?.runs[0]).toMatchObject({
			state: "needs_attention",
			reason: "launch_interrupted_unknown_outcome",
		});
		await orchestrator.handleObservation(makeObservation(afterRestart, makeMetadata()));
		expect(inputs).toHaveLength(1);
	});

	it("a submitted run is never rerun simply on polling", async () => {
		const { launcher, inputs } = makeLauncher(true);
		const { store, orchestrator } = setup({ launcher });
		await seedRecord(store);
		await orchestrator.handleObservation(makeObservation(await loadRecord(store), makeMetadata()));
		await store.updateRecord(PR_KEY, undefined, (record) => ({
			...record,
			autoReview: record.autoReview
				? {
						...record.autoReview,
						runs: record.autoReview.runs.map((run) => ({ ...run, state: "submitted" as const })),
					}
				: record.autoReview,
		}));
		await orchestrator.handleObservation(makeObservation(await loadRecord(store), makeMetadata()));
		expect(inputs).toHaveLength(1);
	});
});

describe("shared activated-episode iteration budget", () => {
	it("the cap blocks further launches across head changes and notifies exactly once", async () => {
		const { launcher, inputs } = makeLauncher(true);
		let currentHead = HEAD;
		const { store, orchestrator, notifications } = setup({
			launcher,
			maxIterations: 2,
			evidence: () => makeEvidence(currentHead),
		});
		await seedRecord(store);
		await orchestrator.handleObservation(makeObservation(await loadRecord(store), makeMetadata(HEAD)));
		currentHead = "head-b";
		await orchestrator.handleObservation(makeObservation(await loadRecord(store), makeMetadata("head-b")));
		expect(inputs).toHaveLength(2);
		// A third required launch is blocked at the cap.
		currentHead = "head-c";
		await orchestrator.handleObservation(makeObservation(await loadRecord(store), makeMetadata("head-c")));
		expect(inputs).toHaveLength(2);
		const after = await loadRecord(store);
		expect(after.autoReview?.runs.some((run) => run.state === "iteration_limit_reached")).toBe(true);
		expect(after.autoReview?.episode).toMatchObject({ launchesUsed: 2, capNotifiedAt: NOW });
		expect(notifications).toHaveLength(1);
		// Restart and further polling never duplicate the notification or launch.
		await orchestrator.reconcileOnStartup();
		currentHead = "head-d";
		await orchestrator.handleObservation(makeObservation(await loadRecord(store), makeMetadata("head-d")));
		expect(inputs).toHaveLength(2);
		expect(notifications).toHaveLength(1);
	});

	it("legacy comment-only episodes do not consume the budget", async () => {
		const { store, orchestrator } = setup({ maxIterations: 2 });
		await seedRecord(store);
		await expect(orchestrator.checkAndConsumeRepairIteration(PR_KEY, TASK)).resolves.toEqual({ allowed: true });
		expect((await loadRecord(store)).autoReview?.episode ?? null).toBeNull();
	});

	it("automatic comment repair shares the budget once the episode is activated", async () => {
		const { launcher } = makeLauncher(true);
		const { store, orchestrator, notifications } = setup({ launcher, maxIterations: 2 });
		await seedRecord(store);
		await orchestrator.handleObservation(makeObservation(await loadRecord(store), makeMetadata()));
		// One review launch used; the repair may consume the second iteration.
		await expect(orchestrator.checkAndConsumeRepairIteration(PR_KEY, TASK)).resolves.toEqual({ allowed: true });
		expect((await loadRecord(store)).autoReview?.episode?.launchesUsed).toBe(2);
		// The next repair launch is blocked, with one persistent notification.
		await expect(orchestrator.checkAndConsumeRepairIteration(PR_KEY, TASK)).resolves.toEqual({ allowed: false });
		await expect(orchestrator.checkAndConsumeRepairIteration(PR_KEY, TASK)).resolves.toEqual({ allowed: false });
		expect(notifications).toHaveLength(1);
	});

	it("off and dry-run leave automatic repair unchanged after episode activation", async () => {
		const { launcher } = makeLauncher(true);
		const { store, orchestrator, global, notifications } = setup({ launcher, maxIterations: 1 });
		await seedRecord(store);
		await orchestrator.handleObservation(makeObservation(await loadRecord(store), makeMetadata()));
		expect((await loadRecord(store)).autoReview?.episode?.launchesUsed).toBe(1);
		global.autoReviewRolloutMode = "off";
		await expect(orchestrator.checkAndConsumeRepairIteration(PR_KEY, TASK)).resolves.toEqual({ allowed: true });
		global.autoReviewRolloutMode = "dry-run";
		await expect(orchestrator.checkAndConsumeRepairIteration(PR_KEY, TASK)).resolves.toEqual({ allowed: true });
		expect((await loadRecord(store)).autoReview?.episode?.launchesUsed).toBe(1);
		expect(notifications).toHaveLength(0);
	});

	it("explicit reset zeroes usage, clears the marker, and requeues capped runs", async () => {
		const { launcher, inputs } = makeLauncher(true);
		let currentHead = HEAD;
		const { store, orchestrator, notifications } = setup({
			launcher,
			maxIterations: 1,
			evidence: () => makeEvidence(currentHead),
		});
		await seedRecord(store);
		await orchestrator.handleObservation(makeObservation(await loadRecord(store), makeMetadata(HEAD)));
		currentHead = "head-b";
		await orchestrator.handleObservation(makeObservation(await loadRecord(store), makeMetadata("head-b")));
		expect(inputs).toHaveLength(1);
		expect(notifications).toHaveLength(1);
		const restoreConflict = conflictOnce(store);
		try {
			await expect(orchestrator.resetEpisode(PR_KEY)).resolves.toEqual({ ok: true });
		} finally {
			restoreConflict();
		}
		const afterReset = await loadRecord(store);
		expect(afterReset.autoReview?.episode).toMatchObject({ launchesUsed: 0, capNotifiedAt: null });
		expect(afterReset.autoReview?.runs.some((run) => run.state === "queued")).toBe(true);
		// The reset episode can launch again.
		await orchestrator.handleObservation(makeObservation(afterReset, makeMetadata("head-b")));
		expect(inputs).toHaveLength(2);
	});

	it("raising the cap extends the remaining budget without zeroing usage", async () => {
		const { launcher, inputs } = makeLauncher(true);
		let currentHead = HEAD;
		const { store, orchestrator, global } = setup({
			launcher,
			maxIterations: 1,
			evidence: () => makeEvidence(currentHead),
		});
		await seedRecord(store);
		await orchestrator.handleObservation(makeObservation(await loadRecord(store), makeMetadata(HEAD)));
		expect((await loadRecord(store)).autoReview?.episode?.launchesUsed).toBe(1);
		global.autoReviewMaxIterations = 2;
		currentHead = "head-b";
		await orchestrator.handleObservation(makeObservation(await loadRecord(store), makeMetadata("head-b")));
		expect(inputs).toHaveLength(2);
		expect((await loadRecord(store)).autoReview?.episode?.launchesUsed).toBe(2);
	});
});

describe("rollout transitions and competing claims", () => {
	it("activation backfills eligible heads and leaving active cancels queued work", async () => {
		const { store, orchestrator, refreshes } = setup({ rollout: "off" });
		await seedRecord(store);
		await orchestrator.onRolloutModeChanged("off", "active");
		expect(refreshes).toHaveLength(1);
		await seedQueuedRun(store);
		const restoreConflict = conflictOnce(store);
		try {
			await orchestrator.onRolloutModeChanged("active", "off");
		} finally {
			restoreConflict();
		}
		expect((await loadRecord(store)).autoReview?.runs[0]).toMatchObject({
			state: "stale",
			reason: "rollout_deactivated",
		});
	});

	it("a held auto_review reservation fences concurrent launches and leaves queued work", async () => {
		const { launcher, inputs } = makeLauncher(true);
		const { store, orchestrator } = setup({ launcher });
		await seedRecord(store);
		// Another claimant holds the PR gate.
		const reservation = await reservePrOperation(store, PR_KEY, "auto_review", OTHER_TASK, { requireOwner: false });
		expect(reservation.status).toBe("reserved");
		await orchestrator.handleObservation(makeObservation(await loadRecord(store), makeMetadata()));
		expect(inputs).toHaveLength(0);
		const after = await loadRecord(store);
		expect(after.autoReview?.runs[0]?.state).toBe("queued");
		expect(after.reservation.reservedBy).toEqual(OTHER_TASK);
	});

	it("same-PR cards with conflicting overrides resolve to one deterministic claimant", async () => {
		const { launcher, inputs } = makeLauncher(true);
		const restrictive = makeCard({
			id: "task-2",
			autoReviewCanApproveOverride: false,
			autoReviewMaxIterationsOverride: 2,
		});
		const permissive = makeCard({
			id: "task-1",
			autoReviewCanApproveOverride: true,
			autoReviewMaxIterationsOverride: 8,
		});
		const { store, orchestrator } = setup({ launcher, cards: [permissive, restrictive] });
		await seedRecord(store);
		// The permissive card is NOT the claimant: no launch from its observation.
		await orchestrator.handleObservation(makeObservation(await loadRecord(store), makeMetadata(), true, TASK));
		expect(inputs).toHaveLength(0);
		// The most restrictive card (canApprove=false, smaller cap) is the claimant.
		await orchestrator.handleObservation(makeObservation(await loadRecord(store), makeMetadata(), true, OTHER_TASK));
		expect(inputs).toHaveLength(1);
		expect(inputs[0]?.taskId).toBe("task-2");
		expect((await loadRecord(store)).autoReview?.runs[0]?.taskId).toBe("task-2");
	});

	it("publishes through the real publisher with live context and a durable journal", async () => {
		const verdict: AutoReviewVerdict = {
			schemaVersion: AUTO_REVIEW_VERDICT_SCHEMA_VERSION,
			body: "No blocking issues found.",
			noBlockingIssues: true,
			coverageComplete: true,
			findings: [],
			changedFilesInspected: [],
			relatedFilesInspected: [],
			inlineAnchors: [],
		};
		const diffText =
			"diff --git a/src/auth.ts b/src/auth.ts\n--- a/src/auth.ts\n+++ b/src/auth.ts\n@@ -1 +1,2 @@\n context\n+added\n";
		let postCount = 0;
		let reviewBody = "";
		const tokens: Array<string | undefined> = [];
		const runner: GhApiRunner = async (args, _cwd, env) => {
			tokens.push(env?.GH_TOKEN);
			if (args.includes("POST")) {
				postCount += 1;
				const bodyArg = args.find((arg) => arg.startsWith("body="));
				reviewBody = bodyArg?.slice("body=".length) ?? "";
				return {
					ok: true,
					stdout: JSON.stringify({ id: 456, state: "COMMENTED", user: { login: "reviewer-bot" } }),
					stderr: "",
					exitCode: 0,
					missingBinary: false,
				};
			}
			if (args.includes("user")) {
				return {
					ok: true,
					stdout: JSON.stringify({ login: "reviewer-bot" }),
					stderr: "",
					exitCode: 0,
					missingBinary: false,
				};
			}
			if (args.some((arg) => arg.includes("/reviews?"))) {
				return {
					ok: true,
					stdout: JSON.stringify(
						postCount === 0
							? []
							: [
									{
										id: 456,
										state: "COMMENTED",
										commit_id: HEAD,
										user: { login: "reviewer-bot" },
										body: reviewBody,
									},
								],
					),
					stderr: "",
					exitCode: 0,
					missingBinary: false,
				};
			}
			return {
				ok: true,
				stdout: JSON.stringify({
					state: "open",
					user: { login: "human-author" },
					head: { sha: HEAD, ref: "feature-branch", repo: { full_name: "cline/kanban" } },
					base: { sha: BASE, ref: "main", repo: { full_name: "cline/kanban" } },
				}),
				stderr: "",
				exitCode: 0,
				missingBinary: false,
			};
		};
		const journalWrites: PublicationJournalEntry[] = [];
		const launcher: AutoReviewWorkerLauncher = {
			launch: async () => ({ launched: true, verdict, diffText }),
		};
		const { store, orchestrator } = setup({
			launcher,
			publisher: (store) =>
				new GitHubAutoReviewPublisher(
					new GitHubGhAdapter({ ghRunner: runner }),
					async (journal) => {
						journalWrites.push({ ...journal });
						const updated = await store.updateRecord(PR_KEY, undefined, (record) => {
							const autoReview = record.autoReview;
							if (!autoReview) {
								return null;
							}
							return {
								...record,
								autoReview: {
									...autoReview,
									runs: autoReview.runs.map((run) =>
										run.fingerprint === journal.fingerprint
											? { ...run, publicationJournal: { schemaVersion: 1 as const, ...journal } }
											: run,
									),
								},
							};
						});
						if (!updated.ok) {
							throw new Error(updated.reason);
						}
					},
					{ KANBAN_AUTO_REVIEW_GH_TOKEN: "reviewer-token" },
				),
		});
		await seedRecord(store);
		await orchestrator.handleObservation(makeObservation(await loadRecord(store), makeMetadata()));
		expect(postCount).toBe(1);
		expect(journalWrites).toHaveLength(2);
		expect(journalWrites[0]?.published).toBe(false);
		expect(journalWrites[1]?.published).toBe(true);
		expect(tokens.every((token) => token === "reviewer-token")).toBe(true);
		const run = (await loadRecord(store)).autoReview?.runs[0];
		expect(run?.state).toBe("submitted");
		expect(run?.publicationJournal?.published).toBe(true);
	});
});
