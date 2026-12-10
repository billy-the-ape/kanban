import { describe, expect, it } from "vitest";
import { parsePreviewCheckInteractionsOption, summarizePreviewCheckResponse } from "../../../src/commands/preview";
import type { RuntimePreviewCheckResponse } from "../../../src/core/api-contract";

describe("preview check CLI interaction parsing", () => {
	it("accepts a bounded valid list", () => {
		const parsed = parsePreviewCheckInteractionsOption(
			JSON.stringify([
				{ action: "goto", route: "/demo-project?task=demo1" },
				{ action: "expectText", text: "Backlog" },
			]),
		);
		expect(parsed.error).toBeUndefined();
		expect(parsed.interactions).toHaveLength(2);
	});

	it("refuses malformed JSON, wrong shapes, and oversized lists", () => {
		expect(parsePreviewCheckInteractionsOption("not json").error).toBeDefined();
		expect(parsePreviewCheckInteractionsOption(JSON.stringify({ action: "goto" })).error).toBeDefined();
		expect(parsePreviewCheckInteractionsOption(JSON.stringify([{ action: "launchMissiles" }])).error).toBeDefined();
		const many = Array.from({ length: 13 }, () => ({ action: "expectText", text: "x" }));
		expect(parsePreviewCheckInteractionsOption(JSON.stringify(many)).error).toContain("12");
	});

	it("refuses goto routes that leave the preview origin", () => {
		expect(
			parsePreviewCheckInteractionsOption(JSON.stringify([{ action: "goto", route: "https://evil/x" }])).error,
		).toBeDefined();
		expect(
			parsePreviewCheckInteractionsOption(JSON.stringify([{ action: "goto", route: "/../x" }])).error,
		).toBeDefined();
	});

	it("treats an absent option as 'no interactions requested'", () => {
		expect(parsePreviewCheckInteractionsOption(undefined)).toEqual({});
	});
});

describe("preview check CLI summary", () => {
	it("keeps a refusal short", () => {
		const response: RuntimePreviewCheckResponse = {
			ok: false,
			message: "Start environment in Preview",
			result: null,
		};
		expect(summarizePreviewCheckResponse(response)).toEqual({
			ok: false,
			status: "refused",
			message: "Start environment in Preview",
		});
	});

	it("bounds the settled summary to the fields an agent needs", () => {
		const failedSteps = Array.from({ length: 5 }, (_, index) => ({
			title: `step ${index}`,
			error: "e",
		}));
		const response: RuntimePreviewCheckResponse = {
			ok: false,
			message: "2 of 4 checks failed.",
			result: {
				schemaVersion: 1,
				checkId: "check-1",
				taskId: "task-1",
				workspaceId: "ws-1",
				generationId: "gen-1",
				suite: "kanban-board",
				interactionCount: null,
				status: "failed",
				startedAt: 1,
				finishedAt: 2,
				durationMs: 1,
				totals: { total: 4, passed: 2, failed: 2, skipped: 0 },
				failedSteps,
				outputExcerpt: "full worker log".repeat(1000),
				artifacts: [{ name: "00-failure.png", bytes: 64 }],
				verifiedRoute: null,
				testTarget: "kanban-board",
				message: "2 of 4 checks failed.",
			},
		};
		const summary = summarizePreviewCheckResponse(response);
		expect(summary.status).toBe("failed");
		expect(summary.totals).toEqual({ total: 4, passed: 2, failed: 2, skipped: 0 });
		expect((summary.failedSteps as unknown[]).length).toBe(3);
		expect(summary.artifacts).toEqual(["00-failure.png"]);
		expect(summary.verifiedRoute).toBeNull();
		// ER-08: a run without a follow hint reports the field as null.
		expect(summary.followHint).toBeNull();
		// The full worker log never reaches model context.
		expect(JSON.stringify(summary).length).toBeLessThan(2000);
	});

	it("surfaces a carried follow hint in the settled summary", () => {
		const response: RuntimePreviewCheckResponse = {
			ok: true,
			message: null,
			result: {
				schemaVersion: 1,
				checkId: "check-2",
				taskId: "task-1",
				workspaceId: "ws-1",
				generationId: "gen-1",
				suite: null,
				interactionCount: 1,
				status: "passed",
				startedAt: 1,
				finishedAt: 2,
				durationMs: 1,
				totals: { total: 1, passed: 1, failed: 0, skipped: 0 },
				failedSteps: [],
				outputExcerpt: "",
				artifacts: [],
				verifiedRoute: "/demo-project",
				testTarget: "interactions",
				followHint: { route: "board", component: "board-root" },
				message: null,
			},
		};
		const summary = summarizePreviewCheckResponse(response);
		expect(summary.followHint).toEqual({ route: "board", component: "board-root" });
	});
});
