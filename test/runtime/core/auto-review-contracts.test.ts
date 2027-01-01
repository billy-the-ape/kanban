import { describe, expect, it } from "vitest";
import {
	AUTO_REVIEW_DEFAULT_MAX_ITERATIONS,
	AUTO_REVIEW_MAX_ITERATIONS_LIMIT,
	type RuntimeBoardCard,
	type RuntimeBoardData,
	runtimeAutoReviewMaxIterationsSchema,
	runtimeAutoReviewRolloutModeSchema,
	runtimeBoardCardSchema,
	runtimeTaskPrSettingsRequestSchema,
} from "../../../src/core/api-contract";
import {
	getRuntimeReviewHarnessCatalog,
	resolveEffectiveReviewHarness,
} from "../../../src/core/review-harness-catalog";
import { updateTaskPrSettings } from "../../../src/core/task-board-mutations";

describe("AUTOREV-01: auto-review contracts", () => {
	describe("iteration limit schema", () => {
		it("accepts valid values 1-64", () => {
			expect(runtimeAutoReviewMaxIterationsSchema.safeParse(1).success).toBe(true);
			expect(runtimeAutoReviewMaxIterationsSchema.safeParse(8).success).toBe(true);
			expect(runtimeAutoReviewMaxIterationsSchema.safeParse(64).success).toBe(true);
		});

		it("rejects values outside 1-64", () => {
			expect(runtimeAutoReviewMaxIterationsSchema.safeParse(0).success).toBe(false);
			expect(runtimeAutoReviewMaxIterationsSchema.safeParse(65).success).toBe(false);
			expect(runtimeAutoReviewMaxIterationsSchema.safeParse(-1).success).toBe(false);
			expect(runtimeAutoReviewMaxIterationsSchema.safeParse(3.5).success).toBe(false);
		});

		it("has correct default and limit constants", () => {
			expect(AUTO_REVIEW_DEFAULT_MAX_ITERATIONS).toBe(8);
			expect(AUTO_REVIEW_MAX_ITERATIONS_LIMIT).toBe(64);
		});
	});

	describe("rollout mode schema", () => {
		it("accepts off, dry-run, active", () => {
			expect(runtimeAutoReviewRolloutModeSchema.safeParse("off").success).toBe(true);
			expect(runtimeAutoReviewRolloutModeSchema.safeParse("dry-run").success).toBe(true);
			expect(runtimeAutoReviewRolloutModeSchema.safeParse("active").success).toBe(true);
		});

		it("rejects invalid values", () => {
			expect(runtimeAutoReviewRolloutModeSchema.safeParse("enabled").success).toBe(false);
			expect(runtimeAutoReviewRolloutModeSchema.safeParse(true).success).toBe(false);
		});
	});

	describe("task card schema — old cards load with defaults", () => {
		it("old card without auto-review fields parses", () => {
			const card = {
				id: "task-1",
				prompt: "test",
				startInPlanMode: false,
				baseRef: "main",
				createdAt: 1000,
				updatedAt: 1000,
			};
			const result = runtimeBoardCardSchema.safeParse(card);
			expect(result.success).toBe(true);
			if (result.success) {
				expect(result.data.autoPrReviewEnabled).toBeUndefined();
				expect(result.data.autoReviewHarnessOverride).toBeUndefined();
				expect(result.data.autoReviewMaxIterationsOverride).toBeUndefined();
				expect(result.data.autoReviewCanApproveOverride).toBeUndefined();
			}
		});

		it("card with explicit auto-review fields parses", () => {
			const card = {
				id: "task-1",
				prompt: "test",
				startInPlanMode: false,
				baseRef: "main",
				createdAt: 1000,
				updatedAt: 1000,
				autoPrReviewEnabled: false,
				autoReviewHarnessOverride: "pi",
				autoReviewMaxIterationsOverride: 16,
				autoReviewCanApproveOverride: true,
			};
			const result = runtimeBoardCardSchema.safeParse(card);
			expect(result.success).toBe(true);
			if (result.success) {
				expect(result.data.autoPrReviewEnabled).toBe(false);
				expect(result.data.autoReviewHarnessOverride).toBe("pi");
				expect(result.data.autoReviewMaxIterationsOverride).toBe(16);
				expect(result.data.autoReviewCanApproveOverride).toBe(true);
			}
		});

		it("card with null overrides parses (inherit global)", () => {
			const card = {
				id: "task-1",
				prompt: "test",
				startInPlanMode: false,
				baseRef: "main",
				createdAt: 1000,
				updatedAt: 1000,
				autoReviewHarnessOverride: null,
				autoReviewMaxIterationsOverride: null,
				autoReviewCanApproveOverride: null,
			};
			const result = runtimeBoardCardSchema.safeParse(card);
			expect(result.success).toBe(true);
		});

		it("rejects invalid iteration override", () => {
			const card = {
				id: "task-1",
				prompt: "test",
				startInPlanMode: false,
				baseRef: "main",
				autoReviewMaxIterationsOverride: 100,
			};
			const result = runtimeBoardCardSchema.safeParse(card);
			expect(result.success).toBe(false);
		});
	});

	describe("PR settings request schema", () => {
		it("accepts auto-review fields", () => {
			const result = runtimeTaskPrSettingsRequestSchema.safeParse({
				taskId: "task-1",
				autoPrReviewEnabled: false,
				autoReviewHarnessOverride: "pi",
				autoReviewMaxIterationsOverride: 16,
				autoReviewCanApproveOverride: true,
			});
			expect(result.success).toBe(true);
		});

		it("accepts null resets", () => {
			const result = runtimeTaskPrSettingsRequestSchema.safeParse({
				taskId: "task-1",
				autoReviewHarnessOverride: null,
				autoReviewMaxIterationsOverride: null,
				autoReviewCanApproveOverride: null,
			});
			expect(result.success).toBe(true);
		});

		it("rejects invalid iteration override", () => {
			const result = runtimeTaskPrSettingsRequestSchema.safeParse({
				taskId: "task-1",
				autoReviewMaxIterationsOverride: 0,
			});
			expect(result.success).toBe(false);
		});
	});

	describe("updateTaskPrSettings mutation", () => {
		function createBoard(cardOverrides: Partial<RuntimeBoardCard> = {}): RuntimeBoardData {
			return {
				columns: [
					{
						id: "backlog",
						title: "Backlog",
						cards: [
							{
								id: "task-1",
								title: "Test task",
								prompt: "test",
								startInPlanMode: false,
								baseRef: "main",
								createdAt: 1000,
								updatedAt: 1000,
								...cardOverrides,
							},
						],
					},
				],
				dependencies: [],
			};
		}

		it("defaults autoPrReviewEnabled to true when absent", () => {
			const board = createBoard();
			const result = updateTaskPrSettings(board, "task-1", { autoAddressComments: true });
			expect(result.autoPrReviewEnabled).toBe(true);
		});

		it("respects explicit false", () => {
			const board = createBoard({ autoPrReviewEnabled: false });
			const result = updateTaskPrSettings(board, "task-1", { autoAddressComments: true });
			expect(result.autoPrReviewEnabled).toBe(false);
		});

		it("sets auto-review fields and increments revision", () => {
			const board = createBoard();
			const result = updateTaskPrSettings(board, "task-1", {
				autoPrReviewEnabled: false,
				autoReviewHarnessOverride: "pi",
				autoReviewMaxIterationsOverride: 16,
				autoReviewCanApproveOverride: true,
			});
			expect(result.updated).toBe(true);
			expect(result.settingsRevision).toBe(1);
			expect(result.autoPrReviewEnabled).toBe(false);
			expect(result.autoReviewHarnessOverride).toBe("pi");
			expect(result.autoReviewMaxIterationsOverride).toBe(16);
			expect(result.autoReviewCanApproveOverride).toBe(true);
		});

		it("null resets override to inherit", () => {
			const board = createBoard({
				autoReviewHarnessOverride: "pi",
				autoReviewMaxIterationsOverride: 16,
				autoReviewCanApproveOverride: true,
			});
			const result = updateTaskPrSettings(board, "task-1", {
				autoReviewHarnessOverride: null,
				autoReviewMaxIterationsOverride: null,
				autoReviewCanApproveOverride: null,
			});
			expect(result.updated).toBe(true);
			expect(result.autoReviewHarnessOverride).toBeNull();
			expect(result.autoReviewMaxIterationsOverride).toBeNull();
			expect(result.autoReviewCanApproveOverride).toBeNull();
		});

		it("undefined keeps current value", () => {
			const board = createBoard({
				autoPrReviewEnabled: false,
				autoReviewHarnessOverride: "pi",
			});
			const result = updateTaskPrSettings(board, "task-1", {
				autoAddressComments: true,
			});
			expect(result.autoPrReviewEnabled).toBe(false);
			expect(result.autoReviewHarnessOverride).toBe("pi");
		});

		it("CAS conflict on stale revision", () => {
			const board = createBoard({ settingsRevision: 5 });
			const result = updateTaskPrSettings(board, "task-1", {
				autoPrReviewEnabled: false,
				expectedSettingsRevision: 3,
			});
			expect(result.conflict).toBe(true);
			expect(result.updated).toBe(false);
		});

		it("no-op when no fields change", () => {
			const board = createBoard();
			const result = updateTaskPrSettings(board, "task-1", {});
			expect(result.updated).toBe(false);
			expect(result.settingsRevision).toBe(0);
		});
	});

	describe("reviewer harness catalog", () => {
		it("returns catalog with all task-agent harness identities", () => {
			const catalog = getRuntimeReviewHarnessCatalog();
			expect(catalog.harnesses.length).toBe(9);
			const ids = catalog.harnesses.map((h) => h.id);
			expect(ids).toContain("claude");
			expect(ids).toContain("pi");
			expect(ids).toContain("vibe");
		});

		it("no harness is available without audited capabilities", () => {
			const catalog = getRuntimeReviewHarnessCatalog();
			for (const harness of catalog.harnesses) {
				expect(harness.available).toBe(false);
				expect(harness.blocker).not.toBeNull();
			}
		});

		it("does not copy task-agent autonomous/write capabilities", () => {
			const catalog = getRuntimeReviewHarnessCatalog();
			for (const harness of catalog.harnesses) {
				// Reviewer capabilities are read-only; no write/approve flags.
				expect(harness.capabilities).not.toContain("write");
				expect(harness.capabilities).not.toContain("auto-approve");
			}
		});
	});

	describe("effective harness resolution", () => {
		it("task override wins over global", () => {
			const result = resolveEffectiveReviewHarness("pi", "claude", "codex");
			expect(result.harnessId).toBe("pi");
		});

		it("global override wins over task agent", () => {
			const result = resolveEffectiveReviewHarness(null, "claude", "codex");
			expect(result.harnessId).toBe("claude");
		});

		it("task agent is default when no overrides", () => {
			const result = resolveEffectiveReviewHarness(null, null, "codex");
			expect(result.harnessId).toBe("codex");
		});

		it("unknown harness produces blocker", () => {
			const result = resolveEffectiveReviewHarness("unknown-harness", null, null);
			expect(result.harnessId).toBe("unknown-harness");
			expect(result.blocker).toContain("Unknown auto-review harness");
		});

		it("unavailable harness produces blocker (no silent fallback)", () => {
			const result = resolveEffectiveReviewHarness("pi", null, null);
			expect(result.harnessId).toBe("pi");
			expect(result.blocker).not.toBeNull();
			// No fallback to Vibe or another harness.
			expect(result.harnessId).not.toBe("vibe");
		});

		it("no harness and no task agent produces blocker", () => {
			const result = resolveEffectiveReviewHarness(null, null, null);
			expect(result.harnessId).toBeNull();
			expect(result.blocker).not.toBeNull();
		});
	});
});
