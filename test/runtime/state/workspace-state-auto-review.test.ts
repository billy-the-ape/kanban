import { execSync } from "node:child_process";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { RuntimeBoardData } from "../../../src/core/api-contract";
import { updateTaskPrSettings } from "../../../src/core/task-board-mutations";
import { mutateWorkspaceState, saveWorkspaceState } from "../../../src/state/workspace-state";

describe("AUTOREV-01: workspace-state server-owned field preservation", () => {
	let tempHome: string;
	let tempRepo: string;
	let originalHome: string | undefined;
	let originalUserProfile: string | undefined;

	beforeEach(async () => {
		tempHome = await mkdtemp(join(tmpdir(), "kanban-autorev-ws-test-"));
		tempRepo = join(tempHome, "repo");
		await mkdir(tempRepo, { recursive: true });
		execSync("git init", { cwd: tempRepo, env: { ...process.env, HOME: tempHome } });
		originalHome = process.env.HOME;
		originalUserProfile = process.env.USERPROFILE;
		process.env.HOME = tempHome;
		process.env.USERPROFILE = tempHome;
	});

	afterEach(async () => {
		process.env.HOME = originalHome;
		process.env.USERPROFILE = originalUserProfile;
		await rm(tempHome, { recursive: true, force: true });
	});

	function createBoard(cardOverrides: Record<string, unknown> = {}): RuntimeBoardData {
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

	it("stale whole-board save cannot overwrite server-owned auto-review settings", async () => {
		// Step 1: Save a board with a plain card.
		await saveWorkspaceState(tempRepo, {
			board: createBoard(),
			sessions: {},
		});

		// Step 2: Use the dedicated mutation to set server-owned auto-review settings.
		await mutateWorkspaceState(tempRepo, (state) => {
			const result = updateTaskPrSettings(state.board, "task-1", {
				autoPrReviewEnabled: false,
				autoReviewHarnessOverride: "pi",
				autoReviewMaxIterationsOverride: 16,
				autoReviewCanApproveOverride: true,
			});
			return { board: result.board, value: null, save: true };
		});

		// Step 3: Simulate a stale client board save that tries to overwrite those fields.
		const staleBoard = createBoard({
			autoPrReviewEnabled: true,
			autoReviewHarnessOverride: "claude",
			autoReviewMaxIterationsOverride: 8,
			autoReviewCanApproveOverride: false,
			settingsRevision: 1,
		});
		const result = await saveWorkspaceState(tempRepo, {
			board: staleBoard,
			sessions: {},
		});

		// The persisted (server-owned) values must win.
		const card = result.board.columns[0]?.cards[0];
		expect(card?.autoPrReviewEnabled).toBe(false);
		expect(card?.autoReviewHarnessOverride).toBe("pi");
		expect(card?.autoReviewMaxIterationsOverride).toBe(16);
		expect(card?.autoReviewCanApproveOverride).toBe(true);
		expect(card?.settingsRevision).toBe(1);
	});

	it("new cards never accept client-forged auto-review settings", async () => {
		// Save an empty board first.
		await saveWorkspaceState(tempRepo, {
			board: { columns: [], dependencies: [] },
			sessions: {},
		});

		// Now save a board with a NEW card that has forged auto-review settings.
		const forgedBoard = createBoard({
			autoPrReviewEnabled: false,
			autoReviewHarnessOverride: "pi",
			autoReviewMaxIterationsOverride: 16,
			autoReviewCanApproveOverride: true,
			settingsRevision: 10,
		});
		const result = await saveWorkspaceState(tempRepo, {
			board: forgedBoard,
			sessions: {},
		});

		// New cards must NOT accept client-forged values.
		const card = result.board.columns[0]?.cards[0];
		expect(card?.autoPrReviewEnabled).toBeUndefined();
		expect(card?.autoReviewHarnessOverride).toBeUndefined();
		expect(card?.autoReviewMaxIterationsOverride).toBeUndefined();
		expect(card?.autoReviewCanApproveOverride).toBeUndefined();
		expect(card?.settingsRevision).toBeUndefined();
	});
});
