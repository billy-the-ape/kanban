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
	/**
	 * The engine that created the objects, so release and orphan reconciliation can ask *it*
	 * rather than whichever engine this process happened to resolve. Optional and nullable: a
	 * record written by an earlier build has no engine to name, and that is "unknown", never
	 * "both engines answered that nothing exists".
	 */
	engine: z.string().min(1).nullable().optional(),
	/** Engine object id; null until the runner has created it. */
	backendId: z.string().nullable(),
	containerName: z.string(),
	networkName: z.string(),
	image: z.string(),
	internalPort: z.number().int(),
	worktreePath: z.string(),
	/** `launching` never survived a crash without engine objects to find. */
	phase: z.enum(["launching", "live", "releasing"]),
	/**
	 * ER-05: the volumes this generation created, and whether each one outlives it.
	 *
	 * Optional because a record written before ER-05 owns no volumes — that is "none", not
	 * "unknown": an old record cannot describe a service that did not exist yet. The list has to be
	 * durable for the same reason the container name is: after a crash it is the only way to tell an
	 * ephemeral volume (remove it with the generation) from retained data (only a reset may).
	 */
	volumes: z
		.array(
			z.object({
				name: z.string().min(1),
				retained: z.boolean(),
			}),
		)
		.nullable()
		.optional(),
	/**
	 * ER-05: the sidecars this generation brought up, recorded for the same reason: cleanup reporting
	 * and the fact that a service container is released by its ownership label like any other. Null
	 * means "none", and a record from before ER-05 has none to name.
	 */
	services: z
		.array(
			z.object({
				id: z.string().min(1),
				image: z.string(),
				containerName: z.string(),
				retained: z.boolean(),
			}),
		)
		.nullable()
		.optional(),
	/**
	 * ER-05: the declared (advisory) MB budget for the task's retained service data, from the profile
	 * that started this generation. Reported so an operator can see the budget the retained fixture
	 * declares; it is not an enforced disk limit (the local volume drivers have no per-volume size
	 * cap). null when nothing here retains anything.
	 */
	retainedQuotaMb: z.number().int().nullable().optional(),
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
	if (raw.state !== "present") {
		return null;
	}
	try {
		return previewOwnershipRecordSchema.parse(JSON.parse(raw.text));
	} catch {
		// A record this build cannot read is not proof of nothing. Callers must treat
		// it as "unknown ownership", never as "no resources owned".
		return null;
	}
}

/**
 * The file's contents, or why there are none.
 *
 * Only a missing file may be read as "nothing owned". A permission or I/O error on a
 * record that exists is *unknown* ownership, and a caller that treats unknown as absent
 * reports a release it never proved and deletes the task worktree under a live preview.
 */
type OwnershipText = { state: "absent" } | { state: "unreadable"; reason: string } | { state: "present"; text: string };

async function readOwnershipText(ownershipId: string): Promise<OwnershipText> {
	try {
		return { state: "present", text: await readFile(getPreviewOwnershipPath(ownershipId), "utf8") };
	} catch (error) {
		if (isMissingFileError(error)) {
			return { state: "absent" };
		}
		const message = error instanceof Error ? error.message : String(error);
		return { state: "unreadable", reason: message };
	}
}

/** ENOENT (or a missing path component above the record) is the only "definitely not there". */
function isMissingFileError(error: unknown): boolean {
	const code = (error as { code?: string } | null)?.code;
	return code === "ENOENT" || code === "ENOTDIR";
}

export async function hasUnreadablePreviewOwnership(ownershipId: string): Promise<boolean> {
	const state = await readPreviewOwnershipState(ownershipId);
	return state.unreadable;
}

export async function writePreviewOwnership(record: PreviewOwnershipRecord): Promise<void> {
	const parsed = previewOwnershipRecordSchema.parse(record);
	await lockedFileSystem.writeJsonFileAtomic(getPreviewOwnershipPath(parsed.ownershipId), parsed, { lock: null });
}

export async function removePreviewOwnership(ownershipId: string): Promise<void> {
	await rm(getPreviewOwnershipPath(ownershipId), { force: true }).catch(() => undefined);
}

/**
 * Remove a record only while it still describes the generation the caller released.
 *
 * A record is one file per task, and reconciling a leftover generation can take seconds of
 * engine calls. If an operator starts a preview for the same task in that window, the Start
 * drains the old generation and the launch writes a *new* record under the same ownership id
 * - deleting it then would leave a live container and network with no owner, which every
 * later lane would read as "nothing owned". Compare-and-delete closes that window: the
 * caller proves the record is still the one it released, and reports otherwise.
 *
 * Returns true when the record is gone or was removed.
 *
 * Only the startup lane needs it today: every mutation of a task inside one runtime is
 * serialized by `TaskPreviewService.runExclusive`, so the service lanes cannot interleave
 * with themselves. That guarantee is per-process, though - the ownership state lives under
 * the user's home, so if Kanban ever runs more than one runtime against the same home, the
 * stop and cleanup lanes must become conditional too. Cheaper to record the boundary here
 * than to rediscover it as a leak.
 */
export async function removePreviewOwnershipIfUnchanged(
	record: Pick<PreviewOwnershipRecord, "ownershipId" | "generationId" | "ownershipToken">,
): Promise<boolean> {
	const state = await readPreviewOwnershipState(record.ownershipId);
	if (state.unreadable) {
		// Cannot prove it is still ours, so cannot prove deleting it is safe.
		return false;
	}
	if (state.record === null) {
		return true;
	}
	if (state.record.generationId !== record.generationId || state.record.ownershipToken !== record.ownershipToken) {
		return false;
	}
	await removePreviewOwnership(record.ownershipId);
	return true;
}

/**
 * The task a record file belongs to, or null when the name is not one of this workspace's.
 *
 * Used to report a record this build cannot parse: the file name is the only surviving
 * evidence of which task it owns, and an unattributable entry must not be silently dropped.
 * The name is `encodeURIComponent(workspaceId:taskId)` with `%` replaced by `_`, so the
 * decode is exact for the identifiers Kanban generates (uuids and slugs); a task id that
 * itself contained `_` decodes lossily, which is acceptable because the value is used to
 * *name* a blocker, never to re-derive an ownership id and declare it released.
 */
export function previewOwnershipTaskIdFromFileName(fileName: string, workspaceId: string): string | null {
	const prefix = sanitizeForFileName(`${workspaceId}:`);
	const suffix = ".json";
	if (!fileName.startsWith(prefix) || fileName.length <= prefix.length + suffix.length) {
		return null;
	}
	const encodedTask = fileName.slice(prefix.length, -suffix.length);
	try {
		return decodeURIComponent(encodedTask.replace(/_/g, "%"));
	} catch {
		return encodedTask;
	}
}

export interface PreviewOwnershipReadResult {
	record: PreviewOwnershipRecord | null;
	/** Set when a file exists but could not be parsed (ownership unknown). */
	unreadable: boolean;
}

export async function readPreviewOwnershipState(ownershipId: string): Promise<PreviewOwnershipReadResult> {
	// One read, not two: reading twice would let an EACCES on the first attempt look
	// like an absent record and an EACCES on the second look like an unreadable one.
	const raw = await readOwnershipText(ownershipId);
	if (raw.state === "absent") {
		return { record: null, unreadable: false };
	}
	if (raw.state === "unreadable") {
		return { record: null, unreadable: true };
	}
	try {
		return { record: previewOwnershipRecordSchema.parse(JSON.parse(raw.text)), unreadable: false };
	} catch {
		return { record: null, unreadable: true };
	}
}

export interface PreviewOwnershipListing {
	records: PreviewOwnershipRecord[];
	/** File names that exist but this build cannot interpret. */
	unreadableFiles: string[];
	/**
	 * Set when the ownership directory itself could not be listed. Callers must then fail
	 * closed for *their* workspace: an unreadable directory proves nothing about what is
	 * owned, and per-workspace callers cannot attribute a directory-level failure to any
	 * single record. The failure is repeated in `unreadableFiles` so lanes that only count
	 * entries still block.
	 */
	listingError: string | null;
}

/** Every recorded preview this runtime owns, oldest first; corrupt files are reported. */
export async function listPreviewOwnershipRecords(): Promise<PreviewOwnershipListing> {
	const dir = getPreviewOwnershipDir();
	// A missing directory means no records. Any other readdir error means the opposite
	// of that, so it is reported through `unreadableFiles` (which blocks reconciliation
	// and cleanup) instead of being swallowed into "nothing was ever owned".
	const entries = await readdir(dir, { withFileTypes: true }).then(
		(value) => ({ ok: true as const, value }),
		(cause: unknown) => ({ ok: false as const, cause }),
	);
	if (!entries.ok) {
		if (isMissingFileError(entries.cause)) {
			return { records: [], unreadableFiles: [], listingError: null };
		}
		const message = entries.cause instanceof Error ? entries.cause.message : String(entries.cause);
		return { records: [], unreadableFiles: [`${dir}: ${message}`], listingError: `${dir}: ${message}` };
	}
	const names = entries.value.filter((entry) => entry.isFile()).map((entry) => entry.name);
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
	return { records, unreadableFiles, listingError: null };
}
