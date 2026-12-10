// ER-08: the follow coordinator — resolution order, dedupe, coalescing,
// generation binding, and the "report instead of guess" no-target notes.
//
// Every dependency is stubbed here: the coordinator's real Git/diff/record
// reads are covered by their own suites, and what this suite pins is the
// *decision* the coordinator makes from them — which stage wins, what gets
// published, and what never publishes.

import { beforeEach, describe, expect, it, vi } from "vitest";

import type {
	RuntimePreviewCheckResult,
	RuntimePreviewFollowPublication,
	RuntimeTaskTurnCheckpoint,
} from "../../../src/core/api-contract";
import {
	configurePreviewFollowDepsForTests,
	getPreviewFollowStatus,
	type PreviewFollowRuntimeSnapshot,
	resetPreviewFollowStateForTests,
	schedulePreviewTurnCheckpoint,
} from "../../../src/preview/preview-follow";
import type { PreviewRouteMappings } from "../../../src/preview/preview-route-mappings";

const SCOPE = { workspaceId: "ws-1", workspacePath: "/repo" };

function checkpoint(turn: number, commit: string, createdAt: number): RuntimeTaskTurnCheckpoint {
	return { turn, ref: `refs/kanban/checkpoints/x/turn/${String(turn)}`, commit, createdAt };
}

function checkRecord(overrides: Partial<RuntimePreviewCheckResult> = {}): RuntimePreviewCheckResult {
	return {
		schemaVersion: 1,
		checkId: "11111111-1111-4111-8111-111111111111",
		taskId: "task-1",
		workspaceId: "ws-1",
		generationId: "gen-1",
		suite: null,
		interactionCount: 1,
		status: "passed",
		startedAt: 900,
		finishedAt: 1_000,
		durationMs: 100,
		totals: { total: 1, passed: 1, failed: 0, skipped: 0 },
		failedSteps: [],
		outputExcerpt: "",
		artifacts: [],
		verifiedRoute: null,
		testTarget: null,
		message: null,
		...overrides,
	};
}

const MAPPINGS: PreviewRouteMappings = {
	schemaVersion: 1,
	routes: [
		{
			id: "board",
			match: ["web-ui/src/components/board-card.tsx", "web-ui/src/components/board-column.tsx"],
			route: "/demo-project",
			component: null,
		},
		{
			id: "detail",
			match: ["web-ui/src/components/detail-panels"],
			route: "/demo-project?task=demo4",
			component: null,
		},
	],
};

interface StubState {
	snapshot: PreviewFollowRuntimeSnapshot | null;
	records: RuntimePreviewCheckResult[];
	mappings: { mappings: PreviewRouteMappings | null; issues: []; present: boolean };
	changedPaths: string[];
	diffCalls: Array<{ fromRef: string; toRef: string }>;
}

let stubs: StubState;

function installStubs(overrides: Partial<StubState> = {}): void {
	stubs = {
		snapshot: { generationId: "gen-1", state: "ready" },
		records: [],
		mappings: { mappings: MAPPINGS, issues: [], present: true },
		changedPaths: [],
		diffCalls: [],
		...overrides,
	};
	configurePreviewFollowDepsForTests({
		resolveRepoRoot: async () => "/repo",
		getPreviewSnapshot: () => stubs.snapshot,
		listCheckRecords: async () => stubs.records,
		loadMappings: async () => stubs.mappings,
		diffTurn: async (input) => {
			stubs.diffCalls.push({ fromRef: input.fromRef, toRef: input.toRef });
			return { paths: stubs.changedPaths, truncated: false };
		},
		now: () => 5_000,
		warn: () => undefined,
	});
}

beforeEach(() => {
	resetPreviewFollowStateForTests();
	installStubs();
});

function notify(input: {
	previous?: RuntimeTaskTurnCheckpoint | null;
	latest: RuntimeTaskTurnCheckpoint;
}): Promise<void> {
	return schedulePreviewTurnCheckpoint({
		scope: SCOPE,
		taskId: "task-1",
		previousCheckpoint: input.previous ?? null,
		latestCheckpoint: input.latest,
	});
}

describe("playwright-verified routes", () => {
	it("publishes the most recent verified route from a passing run in the turn window", async () => {
		installStubs({
			records: [
				checkRecord({ finishedAt: 500, verifiedRoute: "/stale-route" }),
				checkRecord({ finishedAt: 1_200, verifiedRoute: "/demo-project?task=demo4" }),
			],
		});
		await notify({ previous: checkpoint(1, "commit-a", 1_000), latest: checkpoint(2, "commit-b", 2_000) });
		const status = await getPreviewFollowStatus(SCOPE, "task-1");
		expect(status.publication?.target).toEqual({
			route: "/demo-project?task=demo4",
			component: null,
			source: "playwright",
			mappingId: null,
			changedPaths: [],
		});
		// The verified route wins without reading a diff at all.
		expect(stubs.diffCalls).toEqual([]);
	});

	it("never navigates on a route shape it cannot validate", async () => {
		installStubs({
			records: [checkRecord({ finishedAt: 1_200, verifiedRoute: "https://evil.example/x" })],
			changedPaths: ["web-ui/src/components/board-card.tsx"],
		});
		await notify({ previous: checkpoint(1, "commit-a", 1_000), latest: checkpoint(2, "commit-b", 2_000) });
		const status = await getPreviewFollowStatus(SCOPE, "task-1");
		expect(status.publication?.target?.source).toBe("mapping");
	});

	it("ignores runs that settled before the turn started or never passed", async () => {
		installStubs({
			records: [
				checkRecord({ finishedAt: 500, verifiedRoute: "/too-early" }),
				checkRecord({ finishedAt: 1_200, status: "failed", verifiedRoute: "/failed-run" }),
			],
			changedPaths: ["src/core/something.ts"],
		});
		await notify({ previous: checkpoint(1, "commit-a", 1_000), latest: checkpoint(2, "commit-b", 2_000) });
		const status = await getPreviewFollowStatus(SCOPE, "task-1");
		// No mapped target for a backend-only path: reported, never guessed.
		expect(status.publication?.target).toBeNull();
		expect(status.publication?.note).toContain("None of the files this turn changed map");
	});
});

describe("agent hints", () => {
	it("uses a hint validated against the current mappings when no verified route exists", async () => {
		installStubs({
			records: [
				checkRecord({
					finishedAt: 1_200,
					followHint: { route: "detail", component: "task-detail" },
				}),
			],
		});
		await notify({ previous: checkpoint(1, "commit-a", 1_000), latest: checkpoint(2, "commit-b", 2_000) });
		const status = await getPreviewFollowStatus(SCOPE, "task-1");
		expect(status.publication?.target).toEqual({
			route: "/demo-project?task=demo4",
			component: "task-detail",
			source: "hint",
			mappingId: "detail",
			changedPaths: [],
		});
	});

	it("falls through to mappings when the hint names nothing declared", async () => {
		installStubs({
			records: [checkRecord({ finishedAt: 1_200, followHint: { route: "/unmapped-route" } })],
			changedPaths: ["web-ui/src/components/board-card.tsx"],
		});
		await notify({ previous: checkpoint(1, "commit-a", 1_000), latest: checkpoint(2, "commit-b", 2_000) });
		const status = await getPreviewFollowStatus(SCOPE, "task-1");
		expect(status.publication?.target?.source).toBe("mapping");
		expect(status.publication?.target?.route).toBe("/demo-project");
	});
});

describe("changed-file mappings", () => {
	it("publishes the mapped target with the bounded changed-path list", async () => {
		installStubs({
			changedPaths: ["web-ui/src/components/board-card.tsx", "web-ui/src/components/board-column.tsx"],
		});
		await notify({ previous: checkpoint(1, "commit-a", 1_000), latest: checkpoint(2, "commit-b", 2_000) });
		const status = await getPreviewFollowStatus(SCOPE, "task-1");
		expect(status.publication?.target).toEqual({
			route: "/demo-project",
			component: null,
			source: "mapping",
			mappingId: "board",
			changedPaths: ["web-ui/src/components/board-card.tsx", "web-ui/src/components/board-column.tsx"],
		});
		expect(status.publication?.note).toBeNull();
	});

	it("diffs from the previous checkpoint commit (committed + uncommitted work)", async () => {
		installStubs({ changedPaths: ["web-ui/src/components/board-card.tsx"] });
		await notify({ previous: checkpoint(1, "commit-a", 1_000), latest: checkpoint(2, "commit-b", 2_000) });
		expect(stubs.diffCalls).toEqual([{ fromRef: "commit-a", toRef: "commit-b" }]);
	});

	it("reports ambiguous turns instead of guessing", async () => {
		installStubs({
			changedPaths: [
				"web-ui/src/components/board-card.tsx",
				"web-ui/src/components/detail-panels/preview-panel.tsx",
			],
		});
		await notify({ previous: checkpoint(1, "commit-a", 1_000), latest: checkpoint(2, "commit-b", 2_000) });
		const status = await getPreviewFollowStatus(SCOPE, "task-1");
		expect(status.publication?.target).toBeNull();
		expect(status.publication?.note).toContain("more than one preview route");
	});

	it("excludes internal turns with no user-visible change target", async () => {
		installStubs({ changedPaths: [] });
		await notify({ previous: checkpoint(1, "commit-a", 1_000), latest: checkpoint(2, "commit-b", 2_000) });
		const status = await getPreviewFollowStatus(SCOPE, "task-1");
		expect(status.publication?.target).toBeNull();
		expect(status.publication?.note).toContain("changed no files");
	});

	it("reports a project without declared mappings", async () => {
		installStubs({
			mappings: { mappings: null, issues: [], present: false },
			changedPaths: ["web-ui/src/components/board-card.tsx"],
		});
		await notify({ previous: checkpoint(1, "commit-a", 1_000), latest: checkpoint(2, "commit-b", 2_000) });
		const status = await getPreviewFollowStatus(SCOPE, "task-1");
		expect(status.publication?.target).toBeNull();
		expect(status.publication?.note).toContain("declares no preview route mappings");
	});
});

describe("dedupe, coalescing, and generation binding", () => {
	it("dedupes a repeated notification for the same generation and checkpoint", async () => {
		installStubs({ changedPaths: ["web-ui/src/components/board-card.tsx"] });
		const latest = checkpoint(2, "commit-b", 2_000);
		const previous = checkpoint(1, "commit-a", 1_000);
		await notify({ previous, latest });
		await notify({ previous, latest });
		expect(stubs.diffCalls).toHaveLength(1);
	});

	it("coalesces a burst: only the newest checkpoint publishes", async () => {
		installStubs({ changedPaths: ["web-ui/src/components/board-card.tsx"] });
		const first = notify({ previous: checkpoint(1, "commit-a", 1_000), latest: checkpoint(2, "commit-b", 2_000) });
		const second = notify({ previous: checkpoint(2, "commit-b", 2_000), latest: checkpoint(3, "commit-c", 3_000) });
		await Promise.all([first, second]);
		const status = await getPreviewFollowStatus(SCOPE, "task-1");
		expect(status.publication?.turn).toBe(3);
		expect(status.publication?.checkpointCommit).toBe("commit-c");
	});

	it("binds the publication to the generation resolved against", async () => {
		installStubs({ changedPaths: ["web-ui/src/components/board-card.tsx"] });
		await notify({ previous: checkpoint(1, "commit-a", 1_000), latest: checkpoint(2, "commit-b", 2_000) });
		const status = await getPreviewFollowStatus(SCOPE, "task-1");
		expect(status.publication?.generationId).toBe("gen-1");
	});

	it("retains the publication when the preview is stopped and re-binds only when a new generation comes up", async () => {
		installStubs({ changedPaths: ["web-ui/src/components/board-card.tsx"] });
		await notify({ previous: checkpoint(1, "commit-a", 1_000), latest: checkpoint(2, "commit-b", 2_000) });
		// Stop: the publication metadata is retained, unchanged.
		stubs.snapshot = { generationId: null, state: "stopped" };
		let status = await getPreviewFollowStatus(SCOPE, "task-1");
		expect(status.publication?.checkpointCommit).toBe("commit-b");
		expect(status.publication?.generationId).toBe("gen-1");
		// The operator explicitly brings a new generation up: it re-binds, never re-guesses.
		stubs.snapshot = { generationId: "gen-2", state: "ready" };
		status = await getPreviewFollowStatus(SCOPE, "task-1");
		expect(status.publication?.generationId).toBe("gen-2");
		expect(status.publication?.target?.route).toBe("/demo-project");
	});

	it("publishes with a null generation when no preview is running at turn completion", async () => {
		stubs.snapshot = null;
		installStubs({ changedPaths: ["web-ui/src/components/board-card.tsx"] });
		stubs.snapshot = null;
		await notify({ previous: checkpoint(1, "commit-a", 1_000), latest: checkpoint(2, "commit-b", 2_000) });
		let status = await getPreviewFollowStatus(SCOPE, "task-1");
		expect(status.publication?.generationId).toBeNull();
		// A later generation picks the retained target up on re-bind.
		stubs.snapshot = { generationId: "gen-9", state: "ready" };
		status = await getPreviewFollowStatus(SCOPE, "task-1");
		expect(status.publication?.generationId).toBe("gen-9");
	});
});

describe("publication shape", () => {
	it("is a schemaVersion-1 publication bound to workspace, task, turn, and checkpoint", async () => {
		installStubs({ changedPaths: ["web-ui/src/components/board-card.tsx"] });
		await notify({ previous: checkpoint(1, "commit-a", 1_000), latest: checkpoint(2, "commit-b", 2_000) });
		const status = await getPreviewFollowStatus(SCOPE, "task-1");
		const publication: RuntimePreviewFollowPublication | null = status.publication;
		expect(publication).toMatchObject({
			schemaVersion: 1,
			workspaceId: "ws-1",
			taskId: "task-1",
			turn: 2,
			checkpointCommit: "commit-b",
			publishedAt: 5_000,
			truncated: false,
		});
	});

	it("reports a failed diff read instead of reading it as 'no changes'", async () => {
		configurePreviewFollowDepsForTests({
			resolveRepoRoot: async () => "/repo",
			getPreviewSnapshot: () => stubs.snapshot,
			listCheckRecords: async () => stubs.records,
			loadMappings: async () => stubs.mappings,
			diffTurn: async () => {
				throw new Error("git failed");
			},
			now: () => 5_000,
			warn: vi.fn(),
		});
		await notify({ previous: checkpoint(1, "commit-a", 1_000), latest: checkpoint(2, "commit-b", 2_000) });
		const status = await getPreviewFollowStatus(SCOPE, "task-1");
		expect(status.publication?.target).toBeNull();
		expect(status.publication?.note).toContain("diff could not be read");
	});
});
