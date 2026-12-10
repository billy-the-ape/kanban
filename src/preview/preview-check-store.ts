// ER-07: task-scoped durable storage for agent preview checks.
//
// Records and retained screenshots live under the task's own state root
// (`<task worktrees home>/<taskId>/preview-checks/`), a sibling of the task's
// verification artifacts, so deleting the task removes its check history with
// it and one task can never read or overwrite another's evidence.
//
// Every read is bounded (size, count) and every path is validated: a check id
// is a generated UUID that is never path-joined from user input, and artifact
// copies re-check containment after the source directory is walked.

import { randomUUID } from "node:crypto";
import type { Dirent } from "node:fs";
import { chmod, copyFile, mkdir, open, readdir, readFile, rm, stat } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import type { RuntimePreviewCheckResult } from "../core/api-contract";
import { runtimePreviewCheckResultSchema } from "../core/api-contract";
import { getTaskWorktreesHomePath } from "../state/workspace-state";
import { normalizeTaskIdForWorktreePath } from "../workspace/task-worktree-path";
import { PREVIEW_CHECK_MAX_RECORD_BYTES, PREVIEW_CHECK_RETENTION_PER_TASK } from "./preview-check-policy";

export const PREVIEW_CHECKS_DIR_NAME = "preview-checks";
/** Generated check ids are UUIDs; anything else is refused, never path-joined. */
const PREVIEW_CHECK_ID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/u;

export function isValidPreviewCheckId(checkId: string): boolean {
	return PREVIEW_CHECK_ID_PATTERN.test(checkId);
}

export function newPreviewCheckId(): string {
	return randomUUID();
}

export function getTaskPreviewChecksDir(taskId: string): string {
	return join(getTaskWorktreesHomePath(), normalizeTaskIdForWorktreePath(taskId), PREVIEW_CHECKS_DIR_NAME);
}

export function getPreviewCheckDir(taskId: string, checkId: string): string | null {
	if (!isValidPreviewCheckId(checkId)) {
		return null;
	}
	return join(getTaskPreviewChecksDir(taskId), checkId);
}

export const PREVIEW_CHECK_RECORD_FILENAME = "result.json";
export const PREVIEW_CHECK_ARTIFACTS_DIR_NAME = "artifacts";
export const PREVIEW_CHECK_WORK_DIR_NAME = "work";

export interface PreviewCheckWorkPaths {
	checkDir: string;
	/** Ephemeral: gateway session file, report, browser home, Playwright output. */
	workDir: string;
	artifactsDir: string;
	recordPath: string;
}

export async function createPreviewCheckDirs(taskId: string, checkId: string): Promise<PreviewCheckWorkPaths | null> {
	const checkDir = getPreviewCheckDir(taskId, checkId);
	if (checkDir === null) {
		return null;
	}
	const workDir = join(checkDir, PREVIEW_CHECK_WORK_DIR_NAME);
	const artifactsDir = join(checkDir, PREVIEW_CHECK_ARTIFACTS_DIR_NAME);
	await mkdir(workDir, { recursive: true, mode: 0o700 });
	await mkdir(artifactsDir, { recursive: true });
	return {
		checkDir,
		workDir,
		artifactsDir,
		recordPath: join(checkDir, PREVIEW_CHECK_RECORD_FILENAME),
	};
}

export async function writePreviewCheckRecord(
	paths: PreviewCheckWorkPaths,
	record: RuntimePreviewCheckResult,
): Promise<void> {
	await mkdir(dirname(paths.recordPath), { recursive: true });
	await writeFileOwnerOnly(paths.recordPath, JSON.stringify(record, null, 2));
}

export function getPreviewCheckRecordPath(taskId: string, checkId: string): string | null {
	const checkDir = getPreviewCheckDir(taskId, checkId);
	return checkDir === null ? null : join(checkDir, PREVIEW_CHECK_RECORD_FILENAME);
}

/**
 * Reads one stored record, bounded and schema-validated: a record this build
 * cannot parse is `null` (reported as absent), never a guess.
 */
export async function readPreviewCheckRecord(
	taskId: string,
	checkId: string,
): Promise<RuntimePreviewCheckResult | null> {
	const recordPath = getPreviewCheckRecordPath(taskId, checkId);
	if (recordPath === null) {
		return null;
	}
	let raw: string;
	try {
		const info = await stat(recordPath);
		if (!info.isFile() || info.size > PREVIEW_CHECK_MAX_RECORD_BYTES) {
			return null;
		}
		raw = await readFile(recordPath, "utf8");
	} catch {
		return null;
	}
	try {
		return runtimePreviewCheckResultSchema.parse(JSON.parse(raw)) as RuntimePreviewCheckResult;
	} catch {
		return null;
	}
}

async function writeFileOwnerOnly(path: string, content: string): Promise<void> {
	const handle = await open(path, "w", 0o600);
	try {
		await handle.writeFile(content, "utf8");
	} finally {
		await handle.close();
	}
	try {
		await chmod(path, 0o600);
	} catch {
		// Best effort: a record on a filesystem that ignores modes stays readable
		// by its owner only through the directory layout; never a hard failure.
	}
}

const ARTIFACT_EXTENSIONS = new Set([".png", ".jpg", ".jpeg", ".webp"]);

/** A directory listing, or null when the directory cannot be listed at all. */
async function readDirectoryEntries(dir: string): Promise<Dirent[] | null> {
	try {
		return await readdir(dir, { withFileTypes: true });
	} catch {
		return null;
	}
}

export interface BoundedArtifactCopyResult {
	artifacts: Array<{ name: string; bytes: number }>;
	removed: number;
}

/**
 * Copies failure screenshots out of the worker's Playwright output directory
 * into the durable artifacts directory under three bounds (count, per-file,
 * total). Oversized or excess files are dropped, never truncated into a broken
 * image. Source paths are re-checked to stay inside the output directory after
 * resolution, so a crafted output tree cannot escape into the record.
 */
export async function copyBoundedArtifacts(
	outputDir: string,
	artifactsDir: string,
	limits: { maxArtifacts: number; maxArtifactBytes: number; maxTotalBytes: number },
): Promise<BoundedArtifactCopyResult> {
	const artifacts: Array<{ name: string; bytes: number }> = [];
	let totalBytes = 0;
	let removed = 0;
	const candidates: Array<{ path: string; mtimeMs: number }> = [];
	const resolvedOutputDir = resolve(outputDir);
	const walk = async (dir: string): Promise<void> => {
		const entries = await readDirectoryEntries(dir);
		if (entries === null) {
			return;
		}
		for (const entry of entries) {
			const fullPath = resolve(dir, entry.name);
			if (fullPath !== resolvedOutputDir && !fullPath.startsWith(`${resolvedOutputDir}/`)) {
				// A symlink or crafted entry pointing outside the output tree.
				removed += 1;
				continue;
			}
			if (entry.isDirectory()) {
				await walk(fullPath);
				continue;
			}
			if (!entry.isFile()) {
				continue;
			}
			const extension = fullPath.slice(fullPath.lastIndexOf(".")).toLowerCase();
			if (!ARTIFACT_EXTENSIONS.has(extension)) {
				continue;
			}
			const info = await stat(fullPath).catch(() => null);
			if (info === null || !info.isFile()) {
				continue;
			}
			candidates.push({ path: fullPath, mtimeMs: info.mtimeMs });
		}
	};
	await walk(resolvedOutputDir);
	// Newest first: a failing run's most recent failure is the useful evidence.
	candidates.sort((a, b) => b.mtimeMs - a.mtimeMs);
	await mkdir(artifactsDir, { recursive: true });
	let index = 0;
	for (const candidate of candidates) {
		if (artifacts.length >= limits.maxArtifacts) {
			removed += 1;
			continue;
		}
		const info = await stat(candidate.path).catch(() => null);
		if (info === null || info.size > limits.maxArtifactBytes) {
			removed += 1;
			continue;
		}
		if (totalBytes + info.size > limits.maxTotalBytes) {
			removed += 1;
			continue;
		}
		const name = `${String(index).padStart(2, "0")}-${candidate.path.slice(candidate.path.lastIndexOf("/") + 1)}`;
		const destination = join(artifactsDir, name);
		try {
			await copyFile(candidate.path, destination);
		} catch {
			removed += 1;
			continue;
		}
		artifacts.push({ name, bytes: info.size });
		totalBytes += info.size;
		index += 1;
	}
	return { artifacts, removed };
}

/** Best-effort removal of the ephemeral work directory (session file, report, browser home). */
export async function removePreviewCheckWorkDir(workDir: string): Promise<void> {
	await rm(workDir, { recursive: true, force: true }).catch(() => undefined);
}

/**
 * Keeps the newest `keep` check directories for one task and removes the rest
 * (whole directories, including their artifacts). Directories without a
 * readable record count by their mtime, so a crash mid-run still ages out.
 * Best effort: a prune failure is reported, never thrown into the caller.
 */
export async function prunePreviewCheckRetention(
	taskId: string,
	keep: number = PREVIEW_CHECK_RETENTION_PER_TASK,
): Promise<{ kept: number; pruned: number }> {
	const checksDir = getTaskPreviewChecksDir(taskId);
	const entries = await readDirectoryEntries(checksDir);
	if (entries === null) {
		return { kept: 0, pruned: 0 };
	}
	const directories: Array<{ name: string; mtimeMs: number }> = [];
	for (const entry of entries) {
		if (!entry.isDirectory()) {
			continue;
		}
		const fullPath = join(checksDir, entry.name);
		const info = await stat(fullPath).catch(() => null);
		directories.push({ name: entry.name, mtimeMs: info?.mtimeMs ?? 0 });
	}
	directories.sort((a, b) => b.mtimeMs - a.mtimeMs);
	let pruned = 0;
	for (const [index, directory] of directories.entries()) {
		if (index < keep) {
			continue;
		}
		const removed = await rm(join(checksDir, directory.name), { recursive: true, force: true })
			.then(() => true)
			.catch(() => false);
		if (removed) {
			pruned += 1;
		}
	}
	return { kept: Math.min(directories.length, keep), pruned };
}

/**
 * Lists stored records newest first, bounded. A directory whose record cannot
 * be read is skipped (never guessed), matching the "absence must be proven"
 * rule the preview ownership lane uses.
 */
export async function listPreviewCheckRecords(taskId: string, limit: number): Promise<RuntimePreviewCheckResult[]> {
	const checksDir = getTaskPreviewChecksDir(taskId);
	const entries = await readDirectoryEntries(checksDir);
	if (entries === null) {
		return [];
	}
	const records: Array<{ record: RuntimePreviewCheckResult; startedAt: number }> = [];
	for (const entry of entries) {
		if (!entry.isDirectory() || !isValidPreviewCheckId(entry.name)) {
			continue;
		}
		const record = await readPreviewCheckRecord(taskId, entry.name);
		if (record !== null) {
			records.push({ record, startedAt: record.startedAt });
		}
	}
	records.sort((a, b) => b.startedAt - a.startedAt);
	return records.slice(0, Math.max(0, limit)).map((entry) => entry.record);
}
