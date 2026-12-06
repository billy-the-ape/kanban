// ER-01: durable preview ownership records.
//
// One record per workspace/task says which runner objects this runtime created
// for that task. It is what makes cleanup provable: a Stop may only release what
// it can point at by id *and* by the per-generation ownership token, and a
// restart can find what a crash left behind without ever relaunching it.
//
// Deliberately not a PID or a port: a pid proves nothing after a restart (pids
// get reused) and every generation of every task shares its internal port, so
// neither identifies an owned resource. The engine object ids plus the random
// ownership token written into engine labels are the proof.
import { readdir, readFile, rm } from "node:fs/promises";
import { join } from "node:path";

import { z } from "zod";

import type { LockRequest } from "../fs/locked-file-system";
import { lockedFileSystem } from "../fs/locked-file-system";
import { getRuntimeHomePath } from "../state/workspace-state";

const PREVIEW_STATE_DIR_NAME = "preview";
const PREVIEW_OWNERSHIP_DIR_NAME = "ownership";

const previewOwnershipRecordSchema = z.object({
	ownershipId: z.string().min(1),
	workspaceId: z.string().min(1),
	workspacePath: z.string().min(1),
	taskId: z.string().min(1),
	generationId: z.string().min(1),
	ownershipToken: z.string().min(8),
	runnerId: z.string().min(1),
	/** Engine object id; null until the runner has created it. */
	backendId: z.string().nullable(),
	containerName: z.string(),
	networkName: z.string(),
	image: z.string(),
	internalPort: z.number().int(),
	worktreePath: z.string(),
	/** `launching` never survived a crash without engine objects to find. */
	phase: z.enum(["launching", "live", "releasing"]),
	startedAt: z.number().int().nonnegative(),
	updatedAt: z.number().int().nonnegative(),
});

export type PreviewOwnershipPhase = z.infer<typeof previewOwnershipRecordSchema>["phase"];

export interface PreviewOwnershipRecord extends z.infer<typeof previewOwnershipRecordSchema> {}

export function getPreviewStatePath(): string {
	return join(process.env.KANBAN_PREVIEW_STATE_DIR?.trim() || join(getRuntimeHomePath(), PREVIEW_STATE_DIR_NAME));
}

export function getPreviewOwnershipDir(): string {
	return join(getPreviewStatePath(), PREVIEW_OWNERSHIP_DIR_NAME);
}

/** Task ids are filesystem-safe, workspace ids are not always; both are kept. */
export function buildPreviewOwnershipId(workspaceId: string, taskId: string): string {
	return `${workspaceId}:${taskId}`;
}

function sanitizeForFileName(value: string): string {
	return encodeURIComponent(value).replace(/%/g, "_");
}

export function getPreviewOwnershipPath(ownershipId: string): string {
	return join(getPreviewOwnershipDir(), `${sanitizeForFileName(ownershipId)}.json`);
}

export function getPreviewOwnershipLock(ownershipId: string): LockRequest {
	return { path: getPreviewOwnershipPath(ownershipId), type: "file" };
}

export async function readPreviewOwnership(ownershipId: string): Promise<PreviewOwnershipRecord | null> {
	const raw = await readOwnershipText(ownershipId);
	if (raw === null) {
		return null;
	}
	try {
		return previewOwnershipRecordSchema.parse(JSON.parse(raw));
	} catch {
		// A record this build cannot read is not proof of nothing. Callers must treat
		// it as "unknown ownership", never as "no resources owned".
		return null;
	}
}

/** True when an ownership file exists but this build cannot interpret it. */
async function readOwnershipText(ownershipId: string): Promise<string | null> {
	try {
		return await readFile(getPreviewOwnershipPath(ownershipId), "utf8");
	} catch {
		return null;
	}
}

export async function hasUnreadablePreviewOwnership(ownershipId: string): Promise<boolean> {
	const raw = await readOwnershipText(ownershipId);
	if (raw === null) {
		return false;
	}
	try {
		previewOwnershipRecordSchema.parse(JSON.parse(raw));
		return false;
	} catch {
		return true;
	}
}

export async function writePreviewOwnership(record: PreviewOwnershipRecord): Promise<void> {
	const parsed = previewOwnershipRecordSchema.parse(record);
	await lockedFileSystem.writeJsonFileAtomic(getPreviewOwnershipPath(parsed.ownershipId), parsed, { lock: null });
}

export async function removePreviewOwnership(ownershipId: string): Promise<void> {
	await rm(getPreviewOwnershipPath(ownershipId), { force: true }).catch(() => undefined);
}

export interface PreviewOwnershipReadResult {
	record: PreviewOwnershipRecord | null;
	/** Set when a file exists but could not be parsed (ownership unknown). */
	unreadable: boolean;
}

export async function readPreviewOwnershipState(ownershipId: string): Promise<PreviewOwnershipReadResult> {
	return {
		record: await readPreviewOwnership(ownershipId),
		unreadable: await hasUnreadablePreviewOwnership(ownershipId),
	};
}

/** Every recorded preview this runtime owns, oldest first; corrupt files are reported. */
export async function listPreviewOwnershipRecords(): Promise<{
	records: PreviewOwnershipRecord[];
	unreadableFiles: string[];
}> {
	const dir = getPreviewOwnershipDir();
	const names = await readdir(dir, { withFileTypes: true })
		.then((entries) => entries.filter((entry) => entry.isFile()).map((entry) => entry.name))
		.catch(() => [] as string[]);
	const records: PreviewOwnershipRecord[] = [];
	const unreadableFiles: string[] = [];
	for (const name of names.filter((entry) => entry.endsWith(".json")).sort()) {
		const result = await readPreviewOwnershipState(name.slice(0, -".json".length));
		if (result.record) {
			records.push(result.record);
		} else if (result.unreadable) {
			unreadableFiles.push(name);
		}
	}
	records.sort((left, right) => left.startedAt - right.startedAt || left.ownershipId.localeCompare(right.ownershipId));
	return { records, unreadableFiles };
}
