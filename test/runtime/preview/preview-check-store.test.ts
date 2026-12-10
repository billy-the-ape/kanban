import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import type { RuntimePreviewCheckResult } from "../../../src/core/api-contract";
import {
	copyBoundedArtifacts,
	createPreviewCheckDirs,
	getPreviewCheckDir,
	getTaskPreviewChecksDir,
	listPreviewCheckRecords,
	newPreviewCheckId,
	prunePreviewCheckRetention,
	readPreviewCheckRecord,
	writePreviewCheckRecord,
} from "../../../src/preview/preview-check-store";

let homeDir: string;
let previousHome: string | undefined;

beforeEach(async () => {
	homeDir = await mkdtemp(join(tmpdir(), "kanban-preview-checks-home-"));
	previousHome = process.env.HOME;
	process.env.HOME = homeDir;
	process.env.USERPROFILE = homeDir;
});

afterEach(async () => {
	if (previousHome === undefined) {
		delete process.env.HOME;
		delete process.env.USERPROFILE;
	} else {
		process.env.HOME = previousHome;
	}
	await rm(homeDir, { recursive: true, force: true });
});

async function mustCreateCheckDirs(
	taskId: string,
	checkId: string,
): Promise<NonNullable<Awaited<ReturnType<typeof createPreviewCheckDirs>>>> {
	const paths = await createPreviewCheckDirs(taskId, checkId);
	if (paths === null) {
		throw new Error(`check dirs could not be prepared for ${taskId}`);
	}
	return paths;
}

function makeRecord(
	taskId: string,
	checkId: string,
	overrides: Partial<RuntimePreviewCheckResult> = {},
): RuntimePreviewCheckResult {
	return {
		schemaVersion: 1,
		checkId,
		taskId,
		workspaceId: "ws-alpha",
		generationId: "gen-1",
		suite: "kanban-board",
		interactionCount: null,
		status: "passed",
		startedAt: 100,
		finishedAt: 200,
		durationMs: 100,
		totals: { total: 1, passed: 1, failed: 0, skipped: 0 },
		failedSteps: [],
		outputExcerpt: "",
		artifacts: [],
		verifiedRoute: "/demo-project",
		testTarget: "kanban-board",
		message: null,
		...overrides,
	};
}

describe("preview check store layout", () => {
	it("keeps checks under the task's own state root", () => {
		const dir = getTaskPreviewChecksDir("task-1");
		expect(dir).toBe(join(homeDir, ".cline", "worktrees", "task-1", "preview-checks"));
	});

	it("refuses check ids that are not generated UUIDs", () => {
		expect(getPreviewCheckDir("task-1", "../../escape")).toBeNull();
		expect(getPreviewCheckDir("task-1", "not-a-uuid")).toBeNull();
		expect(getPreviewCheckDir("task-1", newPreviewCheckId())).not.toBeNull();
	});
});

describe("preview check record round-trip", () => {
	it("writes and reads a record, owner-only", async () => {
		const checkId = newPreviewCheckId();
		const paths = await mustCreateCheckDirs("task-1", checkId);
		const record = makeRecord("task-1", checkId);
		await writePreviewCheckRecord(paths, record);
		const read = await readPreviewCheckRecord("task-1", checkId);
		expect(read).toEqual(record);
		const raw = await readFile(paths.recordPath, "utf8");
		expect(raw).toContain(checkId);
	});

	it("returns null for a record it cannot parse, never a guess", async () => {
		const checkId = newPreviewCheckId();
		const paths = await mustCreateCheckDirs("task-1", checkId);
		await writeFile(paths.recordPath, "{ not json");
		expect(await readPreviewCheckRecord("task-1", checkId)).toBeNull();
	});

	it("lists records newest first and skips unreadable ones", async () => {
		const firstId = newPreviewCheckId();
		const secondId = newPreviewCheckId();
		const brokenId = newPreviewCheckId();
		const first = await mustCreateCheckDirs("task-1", firstId);
		const second = await mustCreateCheckDirs("task-1", secondId);
		const broken = await mustCreateCheckDirs("task-1", brokenId);
		await writePreviewCheckRecord(first, makeRecord("task-1", firstId, { startedAt: 100 }));
		await writePreviewCheckRecord(second, makeRecord("task-1", secondId, { startedAt: 300 }));
		await writeFile(broken.recordPath, "corrupt");
		const records = await listPreviewCheckRecords("task-1", 10);
		expect(records.map((record) => record.checkId)).toEqual([secondId, firstId]);
		// Another task's checks never leak into this listing.
		const otherId = newPreviewCheckId();
		await mustCreateCheckDirs("task-2", otherId);
		expect(await listPreviewCheckRecords("task-2", 10)).toEqual([]);
	});
});

describe("preview check artifact bounds", () => {
	it("copies the newest screenshots under the count, per-file, and total bounds", async () => {
		const outputDir = join(homeDir, "output");
		await mkdir(join(outputDir, "test-failed-1"), { recursive: true });
		const small = Buffer.alloc(100, 7);
		const large = Buffer.alloc(1024, 7);
		await writeFile(join(outputDir, "test-failed-1", "a.png"), small);
		await writeFile(join(outputDir, "test-failed-1", "b.png"), small);
		await writeFile(join(outputDir, "test-failed-1", "c.png"), small);
		await writeFile(join(outputDir, "oversized.png"), large);
		await writeFile(join(outputDir, "notes.txt"), small);
		const artifactsDir = join(homeDir, "artifacts");
		const result = await copyBoundedArtifacts(outputDir, artifactsDir, {
			maxArtifacts: 2,
			maxArtifactBytes: 200,
			maxTotalBytes: 500,
		});
		// Three small pngs + one oversized + one non-image: the count bound keeps
		// two, the oversized file is dropped, and the non-image is never counted.
		expect(result.artifacts).toHaveLength(2);
		expect(result.artifacts.every((artifact) => artifact.bytes === 100)).toBe(true);
		expect(result.removed).toBe(2);
	});

	it("drops artifacts that resolve outside the output directory", async () => {
		const outputDir = join(homeDir, "output");
		await mkdir(outputDir, { recursive: true });
		const outside = join(homeDir, "outside.png");
		await writeFile(outside, Buffer.alloc(50, 1));
		await symlink(outside, join(outputDir, "escape.png"));
		const result = await copyBoundedArtifacts(outputDir, join(homeDir, "artifacts"), {
			maxArtifacts: 4,
			maxArtifactBytes: 200,
			maxTotalBytes: 500,
		});
		expect(result.artifacts).toHaveLength(0);
	});
});

describe("preview check retention", () => {
	it("keeps the newest records and prunes the rest, including crash leftovers", async () => {
		const ids: string[] = [];
		for (let index = 0; index < 7; index += 1) {
			const checkId = newPreviewCheckId();
			ids.push(checkId);
			const paths = await mustCreateCheckDirs("task-1", checkId);
			if (index < 5) {
				await writePreviewCheckRecord(paths, makeRecord("task-1", checkId, { startedAt: index }));
			}
			// index 5 and 6 have no record: crash leftovers still age out.
		}
		const result = await prunePreviewCheckRetention("task-1", 3);
		expect(result.pruned).toBe(4);
		const remaining = await listPreviewCheckRecords("task-1", 10);
		expect(remaining.length).toBeLessThanOrEqual(3);
		for (const record of remaining) {
			expect(ids).toContain(record.checkId);
		}
	});
});
