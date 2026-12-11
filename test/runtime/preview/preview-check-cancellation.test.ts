// ER-07: the preview lifecycle cancels agent checks when a generation stops.
//
// These tests drive the real TaskPreviewService stop/cleanup paths (Stop,
// task-cleanup drain, shutdown drain) and assert the cancellation registry
// fires for the bound generation — the one seam the service owns into the
// check feature.

import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { RuntimeBoardData } from "../../../src/core/api-contract";
import {
	addActivePreviewCheck,
	cancelActiveChecksForGeneration,
	countActivePreviewChecks,
	resetActivePreviewChecks,
} from "../../../src/preview/preview-check-cancellation";
import { getDefaultPreviewProfile } from "../../../src/preview/preview-profile";
import { TaskPreviewService } from "../../../src/preview/preview-service";
import { LoopbackFixturePreviewRunner } from "../../utilities/preview-fake-runner";

const WORKSPACE_ID = "ws-cancel";
const TASK_ID = "task-cancel";

let home: string;
let projectDir: string;
let worktreeDir: string;
let runner: LoopbackFixturePreviewRunner;
let service: TaskPreviewService;
let previousHome: string | undefined;
let previousUserProfile: string | undefined;

function board(): RuntimeBoardData {
	return {
		columns: [
			{
				id: "in_progress",
				title: "in_progress",
				cards: [
					{
						id: TASK_ID,
						title: TASK_ID,
						prompt: "p",
						baseRef: "main",
						startInPlanMode: false,
						createdAt: 1,
						updatedAt: 1,
					},
				],
			},
			{ id: "backlog", title: "backlog", cards: [] },
			{ id: "review", title: "review", cards: [] },
			{ id: "done", title: "done", cards: [] },
			{ id: "trash", title: "trash", cards: [] },
		],
		dependencies: [],
	};
}

async function createWorktree(taskId: string): Promise<string> {
	const path = join(worktreeDir, taskId);
	await mkdir(path, { recursive: true });
	return path;
}

async function startReadyPreview(): Promise<string> {
	const start = await service.start(TASK_ID);
	expect(start.ok).toBe(true);
	// Poll briefly for readiness: the fake runner answers quickly, but the
	// service probes on its own interval.
	for (let attempt = 0; attempt < 100; attempt += 1) {
		const status = await service.getStatus(TASK_ID);
		if (status.state === "ready" && status.generationId !== null) {
			return status.generationId;
		}
		await new Promise((resolve) => setTimeout(resolve, 10));
	}
	throw new Error("preview did not become ready");
}

beforeEach(async () => {
	home = await mkdtemp(join(tmpdir(), "kanban-preview-cancel-home-"));
	previousHome = process.env.HOME;
	previousUserProfile = process.env.USERPROFILE;
	process.env.HOME = home;
	process.env.USERPROFILE = home;
	projectDir = await mkdtemp(join(tmpdir(), "kanban-preview-cancel-project-"));
	worktreeDir = await mkdtemp(join(tmpdir(), "kanban-preview-cancel-worktrees-"));
	runner = new LoopbackFixturePreviewRunner();
	service = new TaskPreviewService({
		workspaceId: WORKSPACE_ID,
		workspacePath: projectDir,
		getRunner: async () => runner,
		getProjectProfile: async () => ({
			...getDefaultPreviewProfile(),
			enabled: true,
			command: "node",
			args: ["server.mjs"],
			image: "node:22-slim",
			applicationPort: 4173,
		}),
		getTaskOverride: async () => null,
		getSecretResolver: () => null,
		readBoard: async () => board(),
		inspectWorktree: async (taskId) => ({ path: await createWorktree(taskId), exists: true, prepared: true }),
		probeIntervalMs: 5,
		warn: () => undefined,
	});
});

afterEach(async () => {
	resetActivePreviewChecks();
	await runner.dispose();
	if (previousHome === undefined) {
		delete process.env.HOME;
	} else {
		process.env.HOME = previousHome;
	}
	if (previousUserProfile === undefined) {
		delete process.env.USERPROFILE;
	} else {
		process.env.USERPROFILE = previousUserProfile;
	}
	await rm(home, { recursive: true, force: true });
	await rm(projectDir, { recursive: true, force: true });
	await rm(worktreeDir, { recursive: true, force: true });
});

describe("preview generation stop cancels agent checks", () => {
	it("cancels the bound generation's check on an explicit Stop", async () => {
		const generationId = await startReadyPreview();
		const cancel = vi.fn();
		addActivePreviewCheck({ taskId: TASK_ID, generationId, cancel });
		const stop = await service.stop(TASK_ID);
		expect(stop.ok).toBe(true);
		expect(cancel).toHaveBeenCalledTimes(1);
		expect(cancel.mock.calls[0]?.[0]).toContain("generation stopped");
		expect(countActivePreviewChecks()).toBe(0);
	});

	it("cancels the check when a restart replaces the generation", async () => {
		const generationId = await startReadyPreview();
		const cancel = vi.fn();
		addActivePreviewCheck({ taskId: TASK_ID, generationId, cancel });
		const restart = await service.restart(TASK_ID);
		expect(restart.ok).toBe(true);
		expect(cancel).toHaveBeenCalledTimes(1);
	});

	it("cancels the check through the task-cleanup drain", async () => {
		const generationId = await startReadyPreview();
		const cancel = vi.fn();
		addActivePreviewCheck({ taskId: TASK_ID, generationId, cancel });
		const outcome = await service.stopForTaskCleanup(TASK_ID);
		expect(cancel).toHaveBeenCalledTimes(1);
		expect(outcome.released).toBe(true);
	});

	it("cancels every active check through the shutdown drain", async () => {
		const generationId = await startReadyPreview();
		const cancel = vi.fn();
		addActivePreviewCheck({ taskId: TASK_ID, generationId, cancel });
		const otherCancel = vi.fn();
		addActivePreviewCheck({ taskId: "other-task", generationId: "other-gen", cancel: otherCancel });
		const result = await service.stopAll();
		expect(result.stopped).toContain(TASK_ID);
		expect(cancel).toHaveBeenCalledTimes(1);
		// The other task's check belongs to a different generation and survives
		// this workspace's drain untouched.
		expect(otherCancel).not.toHaveBeenCalled();
		expect(countActivePreviewChecks()).toBe(1);
	});

	it("the cancellation registry is idempotent and scoped to the generation", () => {
		const cancel = vi.fn();
		addActivePreviewCheck({ taskId: TASK_ID, generationId: "gen-1", cancel });
		expect(cancelActiveChecksForGeneration(TASK_ID, "gen-2")).toBe(0);
		expect(cancel).not.toHaveBeenCalled();
		expect(cancelActiveChecksForGeneration(TASK_ID, "gen-1")).toBe(1);
		expect(cancelActiveChecksForGeneration(TASK_ID, "gen-1")).toBe(0);
		expect(cancel).toHaveBeenCalledTimes(1);
	});
});
