// BE-02: durable per-task session-recovery records. Mirrors the dispatch
// record persistence pattern: one JSON file per task under the task-state
// home, written atomically. The record is written when an automatic recovery
// pass reaches an outcome (recovered, blocked, failed, or exhausted), so a
// runtime restart can bound retries and report why a conversation could not
// be reattached instead of silently doing nothing.
import { readFile, rm } from "node:fs/promises";
import { join } from "node:path";

import type { RuntimeTaskSessionRecoveryRecord } from "../core/api-contract";
import { runtimeTaskSessionRecoveryRecordSchema } from "../core/api-contract";
import { lockedFileSystem } from "../fs/locked-file-system";
import { getTaskWorktreesHomePath } from "../state/workspace-state";
import { normalizeTaskIdForWorktreePath } from "../workspace/task-worktree-path";

const SESSION_RECOVERY_RECORD_DIR_NAME = "task-session-recovery";
const SESSION_RECOVERY_RECORD_FILENAME = "recovery.json";

/** Per-task session-recovery record directory (mirrors the dispatch artifact dir). */
export function getTaskSessionRecoveryDir(taskId: string): string {
	return join(getTaskWorktreesHomePath(), normalizeTaskIdForWorktreePath(taskId), SESSION_RECOVERY_RECORD_DIR_NAME);
}

function getTaskSessionRecoveryRecordPath(taskId: string): string {
	return join(getTaskSessionRecoveryDir(taskId), SESSION_RECOVERY_RECORD_FILENAME);
}

/** Read the durable session-recovery record (null when absent or malformed). */
export async function readTaskSessionRecoveryRecord(taskId: string): Promise<RuntimeTaskSessionRecoveryRecord | null> {
	const rawText = await readFile(getTaskSessionRecoveryRecordPath(taskId), "utf8").catch(() => null);
	if (!rawText) {
		return null;
	}
	try {
		return runtimeTaskSessionRecoveryRecordSchema.parse(JSON.parse(rawText));
	} catch {
		return null;
	}
}

export async function writeTaskSessionRecoveryRecord(record: RuntimeTaskSessionRecoveryRecord): Promise<void> {
	await lockedFileSystem.writeJsonFileAtomic(getTaskSessionRecoveryRecordPath(record.taskId), record);
}

/** Forget a task's recovery history (an operator takeover starts a fresh cycle). */
export async function clearTaskSessionRecoveryRecord(taskId: string): Promise<void> {
	await rm(getTaskSessionRecoveryRecordPath(taskId), { force: true });
}
