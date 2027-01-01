import { spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { readFile, realpath, rm } from "node:fs/promises";
import { basename, join, resolve } from "node:path";
import { z } from "zod";

import {
	type RuntimeBoardCard,
	type RuntimeBoardColumnId,
	type RuntimeBoardData,
	type RuntimeGitRepositoryInfo,
	type RuntimeTaskPullRequest,
	type RuntimeTaskSessionSummary,
	type RuntimeWorkspaceStateResponse,
	type RuntimeWorkspaceStateSaveRequest,
	runtimeBoardDataSchema,
	runtimeTaskSessionSummarySchema,
	runtimeWorkspaceStateSaveRequestSchema,
} from "../core/api-contract";
import { createGitProcessEnv } from "../core/git-process-env";
import { updateTaskDependencies } from "../core/task-board-mutations";
import { mergeSessionSummaries } from "../core/task-display-state";
import { type LockRequest, lockedFileSystem } from "../fs/locked-file-system";
import { resolveRuntimeHomePath, resolveTaskWorktreesHomePath } from "./runtime-home-paths";

const WORKSPACES_DIR = "workspaces";
const INDEX_FILENAME = "index.json";
const BOARD_FILENAME = "board.json";
const SESSIONS_FILENAME = "sessions.json";
const META_FILENAME = "meta.json";
const INDEX_VERSION = 1;
const WORKSPACE_ID_COLLISION_SUFFIX_LENGTH = 4;

// Board columns are split into a distinct "done" column (completed work,
// workspace retained) and a "trash" column (discarded work, safety-gated
// cleanup). Legacy persisted boards that only have a "trash" column are
// migrated by migrateLegacyTrashBoard (trash cards -> done).
const BOARD_COLUMNS: Array<{ id: RuntimeBoardColumnId; title: string }> = [
	{ id: "backlog", title: "Backlog" },
	{ id: "in_progress", title: "In Progress" },
	{ id: "review", title: "Review" },
	{ id: "done", title: "Done" },
	{ id: "trash", title: "Trash" },
];

interface WorkspaceIndexEntry {
	workspaceId: string;
	repoPath: string;
}

export interface RuntimeWorkspaceIndexEntry {
	workspaceId: string;
	repoPath: string;
}

interface WorkspaceIndexFile {
	version: number;
	entries: Record<string, WorkspaceIndexEntry>;
	repoPathToId: Record<string, string>;
}

interface WorkspaceStateMeta {
	revision: number;
	updatedAt: number;
}

const workspaceStateMetaSchema = z.object({
	revision: z.number().int().nonnegative(),
	updatedAt: z.number(),
});

const workspaceIndexEntrySchema = z.object({
	workspaceId: z.string().min(1, "Workspace ID cannot be empty."),
	repoPath: z.string().min(1, "Workspace repository path cannot be empty."),
});

const workspaceIndexFileSchema = z
	.object({
		version: z.literal(INDEX_VERSION),
		entries: z.record(z.string(), workspaceIndexEntrySchema),
		repoPathToId: z.record(z.string(), z.string().min(1, "Workspace ID cannot be empty.")),
	})
	.superRefine((index, context) => {
		for (const [workspaceId, entry] of Object.entries(index.entries)) {
			if (entry.workspaceId !== workspaceId) {
				context.addIssue({
					code: z.ZodIssueCode.custom,
					path: ["entries", workspaceId, "workspaceId"],
					message: `Workspace ID must match entry key "${workspaceId}".`,
				});
			}
			const mappedWorkspaceId = index.repoPathToId[entry.repoPath];
			if (mappedWorkspaceId !== workspaceId) {
				context.addIssue({
					code: z.ZodIssueCode.custom,
					path: ["entries", workspaceId, "repoPath"],
					message: `Missing repoPathToId mapping for "${entry.repoPath}" to "${workspaceId}".`,
				});
			}
		}

		for (const [repoPath, workspaceId] of Object.entries(index.repoPathToId)) {
			const entry = index.entries[workspaceId];
			if (!entry) {
				context.addIssue({
					code: z.ZodIssueCode.custom,
					path: ["repoPathToId", repoPath],
					message: `Mapped workspace "${workspaceId}" does not exist in entries.`,
				});
				continue;
			}
			if (entry.repoPath !== repoPath) {
				context.addIssue({
					code: z.ZodIssueCode.custom,
					path: ["repoPathToId", repoPath],
					message: `Mapped repoPath does not match workspace entry path "${entry.repoPath}".`,
				});
			}
		}
	});

const workspaceSessionsSchema = z
	.record(z.string(), runtimeTaskSessionSummarySchema)
	.superRefine((sessions, context) => {
		for (const [taskId, session] of Object.entries(sessions)) {
			if (session.taskId !== taskId) {
				context.addIssue({
					code: z.ZodIssueCode.custom,
					path: [taskId, "taskId"],
					message: `Session taskId must match record key "${taskId}".`,
				});
			}
		}
	});

export interface RuntimeWorkspaceContext {
	repoPath: string;
	workspaceId: string;
	statePath: string;
	git: RuntimeGitRepositoryInfo;
}

export interface LoadWorkspaceContextOptions {
	autoCreateIfMissing?: boolean;
}

function createEmptyBoard(): RuntimeBoardData {
	return {
		columns: BOARD_COLUMNS.map((column) => ({
			id: column.id,
			title: column.title,
			cards: [],
		})),
		dependencies: [],
	};
}

// Legacy boards pre-date the done/trash split and only have a "trash" column
// (titled "Done") that mixed completed and discarded cards. Those cards were
// completed work, so they migrate into the new "done" column and the "trash"
// column is left empty for future disposals.
export function migrateLegacyTrashBoard(board: RuntimeBoardData): RuntimeBoardData {
	if (board.columns.some((column) => column.id === "done")) {
		return board;
	}
	const legacyTrashColumn = board.columns.find((column) => column.id === "trash");
	const columns: RuntimeBoardData["columns"] = [];
	for (const column of board.columns) {
		if (column.id === "trash") {
			columns.push({ id: "done", title: "Done", cards: column.cards });
			columns.push({ ...column, cards: [] });
		} else {
			columns.push(column);
		}
	}
	if (!legacyTrashColumn) {
		columns.push({ id: "done", title: "Done", cards: [] });
		columns.push({ id: "trash", title: "Trash", cards: [] });
	}
	return {
		...board,
		columns,
	};
}

function createEmptyWorkspaceIndex(): WorkspaceIndexFile {
	return {
		version: INDEX_VERSION,
		entries: {},
		repoPathToId: {},
	};
}

/**
 * Both state roots are relocatable (ER-04) so a preview can run an inner Kanban against its own
 * disposable state. The rules live in `runtime-home-paths.ts`, which only reads node built-ins —
 * see that file for why an override must be absolute and why the two roots are independent.
 */
export function getRuntimeHomePath(): string {
	return resolveRuntimeHomePath();
}

export function getTaskWorktreesHomePath(): string {
	return resolveTaskWorktreesHomePath();
}

export function getWorkspacesRootPath(): string {
	return join(getRuntimeHomePath(), WORKSPACES_DIR);
}

function getWorkspaceIndexPath(): string {
	return join(getWorkspacesRootPath(), INDEX_FILENAME);
}

export function getWorkspaceDirectoryPath(workspaceId: string): string {
	return join(getWorkspacesRootPath(), workspaceId);
}

function getWorkspaceBoardPath(workspaceId: string): string {
	return join(getWorkspaceDirectoryPath(workspaceId), BOARD_FILENAME);
}

function getWorkspaceSessionsPath(workspaceId: string): string {
	return join(getWorkspaceDirectoryPath(workspaceId), SESSIONS_FILENAME);
}

function getWorkspaceMetaPath(workspaceId: string): string {
	return join(getWorkspaceDirectoryPath(workspaceId), META_FILENAME);
}

/**
 * The shared workspace-index lock handle. Index writes (registering or removing a
 * project) need it — resolving an indexed project is a lock-free read — so
 * callers that need to observe index contention take the same handle the runtime
 * locks on instead of guessing a lockfile path.
 */
export function getWorkspaceIndexLockRequest(): LockRequest {
	return {
		path: getWorkspaceIndexPath(),
		type: "file",
	};
}

function getWorkspaceDirectoryLockRequest(workspaceId: string): LockRequest {
	return {
		path: getWorkspaceDirectoryPath(workspaceId),
		type: "directory",
		lockfilePath: join(getWorkspacesRootPath(), `${workspaceId}.lock`),
	};
}

function getWorkspacesRootLockRequest(): LockRequest {
	return {
		path: getWorkspacesRootPath(),
		type: "directory",
		lockfileName: ".workspaces.lock",
	};
}

function isNodeErrorWithCode(error: unknown, code: string): boolean {
	return typeof error === "object" && error !== null && "code" in error && (error as { code?: unknown }).code === code;
}

async function readJsonFile(path: string): Promise<unknown | null> {
	try {
		const raw = await readFile(path, "utf8");
		try {
			return JSON.parse(raw) as unknown;
		} catch (error) {
			const message = error instanceof Error ? error.message : String(error);
			throw new Error(`Malformed JSON in ${path}. ${message}`);
		}
	} catch (error) {
		if (isNodeErrorWithCode(error, "ENOENT")) {
			return null;
		}
		const message = error instanceof Error ? error.message : String(error);
		throw new Error(`Could not read JSON file at ${path}. ${message}`);
	}
}

function formatSchemaIssuePath(pathSegments: PropertyKey[]): string {
	if (pathSegments.length === 0) {
		return "root";
	}
	return pathSegments
		.map((segment) => {
			if (typeof segment === "number") {
				return `[${segment}]`;
			}
			return String(segment);
		})
		.join(".");
}

function formatSchemaIssues(error: z.ZodError): string {
	return error.issues.map((issue) => `${formatSchemaIssuePath(issue.path)}: ${issue.message}`).join("; ");
}

function parsePersistedStateFile<T>(
	filePath: string,
	fileLabel: string,
	raw: unknown | null,
	schema: z.ZodType<T>,
	defaultValue: T,
): T {
	if (raw === null) {
		return defaultValue;
	}
	const parsed = schema.safeParse(raw);
	if (!parsed.success) {
		throw new Error(
			`Invalid ${fileLabel} file at ${filePath}. ` +
				`Fix or remove the file. Validation errors: ${formatSchemaIssues(parsed.error)}`,
		);
	}
	return parsed.data;
}

function parseWorkspaceIndex(rawIndex: unknown | null): WorkspaceIndexFile {
	const indexPath = getWorkspaceIndexPath();
	return parsePersistedStateFile(
		indexPath,
		INDEX_FILENAME,
		rawIndex,
		workspaceIndexFileSchema,
		createEmptyWorkspaceIndex(),
	);
}

function parseWorkspaceStateSavePayload(payload: RuntimeWorkspaceStateSaveRequest): RuntimeWorkspaceStateSaveRequest {
	const parsed = runtimeWorkspaceStateSaveRequestSchema.safeParse(payload);
	if (!parsed.success) {
		throw new Error(`Invalid workspace state save payload. ${formatSchemaIssues(parsed.error)}`);
	}
	return parsed.data;
}

async function readWorkspaceBoard(workspaceId: string): Promise<RuntimeBoardData> {
	const boardPath = getWorkspaceBoardPath(workspaceId);
	const rawBoard = await readJsonFile(boardPath);
	const parsed = parsePersistedStateFile(
		boardPath,
		BOARD_FILENAME,
		rawBoard,
		runtimeBoardDataSchema,
		createEmptyBoard(),
	);
	return updateTaskDependencies(migrateLegacyTrashBoard(parsed));
}

export async function loadWorkspaceBoardById(workspaceId: string): Promise<RuntimeBoardData> {
	return await readWorkspaceBoard(workspaceId);
}

export async function loadWorkspaceSessionsById(
	workspaceId: string,
): Promise<Record<string, RuntimeTaskSessionSummary>> {
	return await readWorkspaceSessions(workspaceId);
}

async function readWorkspaceSessions(workspaceId: string): Promise<Record<string, RuntimeTaskSessionSummary>> {
	const sessionsPath = getWorkspaceSessionsPath(workspaceId);
	const rawSessions = await readJsonFile(sessionsPath);
	return parsePersistedStateFile(sessionsPath, SESSIONS_FILENAME, rawSessions, workspaceSessionsSchema, {});
}

async function readWorkspaceMeta(workspaceId: string): Promise<WorkspaceStateMeta> {
	const metaPath = getWorkspaceMetaPath(workspaceId);
	const rawMeta = await readJsonFile(metaPath);
	return parsePersistedStateFile(metaPath, META_FILENAME, rawMeta, workspaceStateMetaSchema, {
		revision: 0,
		updatedAt: 0,
	});
}

async function readWorkspaceIndex(): Promise<WorkspaceIndexFile> {
	const raw = await readJsonFile(getWorkspaceIndexPath());
	return parseWorkspaceIndex(raw);
}

async function writeWorkspaceIndex(index: WorkspaceIndexFile): Promise<void> {
	await lockedFileSystem.writeJsonFileAtomic(getWorkspaceIndexPath(), index, {
		lock: null,
	});
}

function toWorkspaceIdBase(repoPath: string): string {
	const trimmed = repoPath.trim().replace(/[\\/]+$/g, "");
	const folderName = basename(trimmed) || "project";
	const normalized = folderName
		.normalize("NFKD")
		.toLowerCase()
		.replace(/[^a-z0-9]+/g, "-")
		.replace(/^-+|-+$/g, "");
	return normalized || "project";
}

function createWorkspaceIdCollisionSuffix(length: number): string {
	const alphabet = "abcdefghijklmnopqrstuvwxyz0123456789";
	let suffix = "";
	while (suffix.length < length) {
		const bytes = randomBytes(length);
		for (const byte of bytes) {
			suffix += alphabet[byte % alphabet.length] ?? "";
			if (suffix.length === length) {
				break;
			}
		}
	}
	return suffix;
}

function createWorkspaceId(index: WorkspaceIndexFile, repoPath: string): string {
	const baseId = toWorkspaceIdBase(repoPath);
	if (!index.entries[baseId] || index.entries[baseId]?.repoPath === repoPath) {
		return baseId;
	}

	for (let attempt = 0; attempt < 256; attempt += 1) {
		const candidate = `${baseId}-${createWorkspaceIdCollisionSuffix(WORKSPACE_ID_COLLISION_SUFFIX_LENGTH)}`;
		if (!index.entries[candidate] || index.entries[candidate]?.repoPath === repoPath) {
			return candidate;
		}
	}

	throw new Error(`Could not generate a unique workspace ID for ${repoPath}.`);
}

function ensureWorkspaceEntry(
	index: WorkspaceIndexFile,
	repoPath: string,
): { index: WorkspaceIndexFile; entry: WorkspaceIndexEntry; changed: boolean } {
	const existingWorkspaceId = index.repoPathToId[repoPath];
	if (existingWorkspaceId) {
		const existingEntry = index.entries[existingWorkspaceId];
		if (existingEntry && existingEntry.repoPath === repoPath) {
			return {
				index,
				entry: existingEntry,
				changed: false,
			};
		}
	}

	const workspaceId = createWorkspaceId(index, repoPath);

	const entry: WorkspaceIndexEntry = {
		workspaceId,
		repoPath,
	};

	return {
		index: {
			version: INDEX_VERSION,
			entries: {
				...index.entries,
				[workspaceId]: entry,
			},
			repoPathToId: {
				...index.repoPathToId,
				[repoPath]: workspaceId,
			},
		},
		entry,
		changed: true,
	};
}

function findWorkspaceEntry(index: WorkspaceIndexFile, repoPath: string): WorkspaceIndexEntry | null {
	const workspaceId = index.repoPathToId[repoPath];
	if (!workspaceId) {
		return null;
	}
	const entry = index.entries[workspaceId];
	if (!entry || entry.repoPath !== repoPath) {
		return null;
	}
	return entry;
}

function runGitCapture(cwd: string, args: string[]): string | null {
	const result = spawnSync("git", args, {
		cwd,
		encoding: "utf8",
		stdio: ["ignore", "pipe", "ignore"],
		env: createGitProcessEnv(),
	});
	if (result.status !== 0 || typeof result.stdout !== "string") {
		return null;
	}
	const value = result.stdout.trim();
	return value.length > 0 ? value : null;
}

function detectGitRoot(cwd: string): string | null {
	return runGitCapture(cwd, ["rev-parse", "--show-toplevel"]);
}

function detectGitCurrentBranch(repoPath: string): string | null {
	return runGitCapture(repoPath, ["symbolic-ref", "--quiet", "--short", "HEAD"]);
}

function detectGitBranches(repoPath: string): string[] {
	// TODO: support showing remote branches again once worktree creation can safely fetch/pull
	// and resolve missing local tracking branches automatically.
	const output = runGitCapture(repoPath, ["for-each-ref", "--format=%(refname:short)", "refs/heads"]);
	if (!output) {
		return [];
	}

	const unique = new Set<string>();
	for (const line of output.split("\n")) {
		const trimmed = line.trim();
		if (!trimmed || trimmed === "HEAD") {
			continue;
		}
		unique.add(trimmed);
	}
	return Array.from(unique).sort((left, right) => left.localeCompare(right));
}

function detectGitDefaultBranch(repoPath: string, branches: string[]): string | null {
	const remoteHead = runGitCapture(repoPath, ["symbolic-ref", "--quiet", "--short", "refs/remotes/origin/HEAD"]);
	if (remoteHead) {
		const normalized = remoteHead.startsWith("origin/") ? remoteHead.slice("origin/".length) : remoteHead;
		if (normalized) {
			return normalized;
		}
	}
	if (branches.includes("main")) {
		return "main";
	}
	if (branches.includes("master")) {
		return "master";
	}
	return branches[0] ?? null;
}

function detectGitRepositoryInfo(repoPath: string): RuntimeGitRepositoryInfo {
	const gitRoot = detectGitRoot(repoPath);
	if (!gitRoot) {
		throw new Error(`No git repository detected at ${repoPath}`);
	}

	const currentBranch = detectGitCurrentBranch(repoPath);
	const branches = detectGitBranches(repoPath);
	const orderedBranches = currentBranch && !branches.includes(currentBranch) ? [currentBranch, ...branches] : branches;
	const defaultBranch = detectGitDefaultBranch(repoPath, orderedBranches);

	return {
		currentBranch,
		defaultBranch,
		branches: orderedBranches,
	};
}

async function resolveWorkspacePath(cwd: string): Promise<string> {
	const resolvedCwd = resolve(cwd);
	let canonicalCwd = resolvedCwd;
	try {
		canonicalCwd = await realpath(resolvedCwd);
	} catch {
		canonicalCwd = resolvedCwd;
	}

	const gitRoot = detectGitRoot(canonicalCwd);
	if (!gitRoot) {
		throw new Error(`No git repository detected at ${canonicalCwd}`);
	}

	const resolvedGitRoot = resolve(gitRoot);
	try {
		return await realpath(resolvedGitRoot);
	} catch {
		return resolvedGitRoot;
	}
}

function toWorkspaceStateResponse(
	context: RuntimeWorkspaceContext,
	board: RuntimeBoardData,
	sessions: Record<string, RuntimeTaskSessionSummary>,
	revision: number,
): RuntimeWorkspaceStateResponse {
	return {
		repoPath: context.repoPath,
		statePath: context.statePath,
		git: context.git,
		board,
		sessions,
		revision,
	};
}

export class WorkspaceStateConflictError extends Error {
	readonly currentRevision: number;

	constructor(expectedRevision: number, currentRevision: number) {
		super(`Workspace state revision mismatch: expected ${expectedRevision}, current ${currentRevision}.`);
		this.name = "WorkspaceStateConflictError";
		this.currentRevision = currentRevision;
	}
}

export async function loadWorkspaceContext(
	cwd: string,
	options: LoadWorkspaceContextOptions = {},
): Promise<RuntimeWorkspaceContext> {
	const repoPath = await resolveWorkspacePath(cwd);
	// Resolving an already-indexed project skips the shared index lock. The index
	// file is only ever replaced with an atomic rename, so an unlocked read always
	// sees a complete file, and `toWorkspaceContext` runs several synchronous git
	// subprocesses — reading under the one global lock that every runtime startup
	// and task operation waits behind is what made busy runners fail startup with
	// "Lock file is already being held".
	const indexedEntry = findWorkspaceEntry(await readWorkspaceIndex(), repoPath);
	if (indexedEntry) {
		return toWorkspaceContext(repoPath, indexedEntry);
	}
	if (!(options.autoCreateIfMissing ?? true)) {
		throw new Error(`Project ${repoPath} is not added to Kanban yet.`);
	}
	// Registering a project is a read-append-write on the shared index and stays
	// serialized; the index is re-read inside the lock, so a concurrent
	// registration is reused instead of duplicated.
	const entry = await lockedFileSystem.withLock(getWorkspaceIndexLockRequest(), async () => {
		const index = await readWorkspaceIndex();
		const ensured = ensureWorkspaceEntry(index, repoPath);
		if (ensured.changed) {
			await writeWorkspaceIndex(ensured.index);
		}
		return ensured.entry;
	});
	return toWorkspaceContext(repoPath, entry);
}

function toWorkspaceContext(repoPath: string, entry: WorkspaceIndexEntry): RuntimeWorkspaceContext {
	return {
		repoPath,
		workspaceId: entry.workspaceId,
		statePath: getWorkspaceDirectoryPath(entry.workspaceId),
		git: detectGitRepositoryInfo(repoPath),
	};
}

export async function loadWorkspaceContextById(workspaceId: string): Promise<RuntimeWorkspaceContext | null> {
	const index = await readWorkspaceIndex();
	const entry = index.entries[workspaceId];
	if (!entry) {
		return null;
	}
	try {
		return await loadWorkspaceContext(entry.repoPath);
	} catch {
		return null;
	}
}

export async function listWorkspaceIndexEntries(): Promise<RuntimeWorkspaceIndexEntry[]> {
	const index = await readWorkspaceIndex();
	return Object.values(index.entries)
		.map((entry) => ({
			workspaceId: entry.workspaceId,
			repoPath: entry.repoPath,
		}))
		.sort((left, right) => left.repoPath.localeCompare(right.repoPath));
}

export async function removeWorkspaceIndexEntry(workspaceId: string): Promise<boolean> {
	return await lockedFileSystem.withLock(getWorkspaceIndexLockRequest(), async () => {
		const index = await readWorkspaceIndex();
		const entry = index.entries[workspaceId];
		if (!entry) {
			return false;
		}
		delete index.entries[workspaceId];
		delete index.repoPathToId[entry.repoPath];
		await writeWorkspaceIndex(index);
		return true;
	});
}

export async function removeWorkspaceStateFiles(workspaceId: string): Promise<void> {
	await lockedFileSystem.withLocks(
		[getWorkspacesRootLockRequest(), getWorkspaceDirectoryLockRequest(workspaceId)],
		async () => {
			await rm(getWorkspaceDirectoryPath(workspaceId), {
				recursive: true,
				force: true,
			});
		},
	);
}

export async function loadWorkspaceState(cwd: string): Promise<RuntimeWorkspaceStateResponse> {
	const context = await loadWorkspaceContext(cwd);
	const board = await readWorkspaceBoard(context.workspaceId);
	const sessions = await readWorkspaceSessions(context.workspaceId);
	const meta = await readWorkspaceMeta(context.workspaceId);
	return toWorkspaceStateResponse(context, board, sessions, meta.revision);
}

/**
 * Server-owned card field — the one documented exception to "the client
 * owns the board": `pullRequests` are recorded by the runtime (tool-call
 * detection, deterministic delivery, branch lookup, manual add). A client
 * save built from a stale board must never erase or forge them, so the
 * persisted list replaces any client-supplied value for existing cards,
 * and new cards never accept `pullRequests` from create input. All PR
 * link writes go through `mutateWorkspaceState` + the PR board mutations.
 */
function mergeServerOwnedPullRequests(
	clientBoard: RuntimeBoardData,
	persistedBoard: RuntimeBoardData,
): RuntimeBoardData {
	const persistedByTaskId = new Map<string, RuntimeTaskPullRequest[] | undefined>();
	for (const column of persistedBoard.columns) {
		for (const card of column.cards) {
			persistedByTaskId.set(card.id, card.pullRequests);
		}
	}
	return {
		...clientBoard,
		columns: clientBoard.columns.map((column) => ({
			...column,
			cards: column.cards.map((card) => {
				const persisted = persistedByTaskId.get(card.id);
				if (persisted !== undefined) {
					return { ...card, pullRequests: persisted.map((pullRequest) => ({ ...pullRequest })) };
				}
				if (card.pullRequests === undefined) {
					return card;
				}
				const mergedCard = { ...card };
				delete mergedCard.pullRequests;
				return mergedCard;
			}),
		})),
	};
}

/**
 * PRTRACK-1: server-owned PR automation settings — the same documented
 * exception as `pullRequests`. `selectedAutomationPrKey` and
 * `settingsRevision` are written only through the dedicated PR mutations
 * under the workspace lock, so a stale whole board save restores the
 * persisted values. The preference booleans follow the same rule for cards
 * that ALREADY exist in the persisted board: the server-owned values always
 * survive a board save (a stale client board save can neither reset a
 * checkbox nor roll the settings revision back — the dialog's authoritative
 * write is the dedicated setTaskPrSettings mutation). Only completely new
 * cards take the client-supplied values (explicit booleans persist; omitted
 * reads as false). AM-1: `autoMergeWhenApproved` and
 * `armedAutoMergePolicyRevision` follow the same persisted-wins rule for
 * existing cards, and new cards NEVER accept client values (arming requires
 * the server-side policy bind in the settings mutation).
 */
function mergeServerOwnedPrSettings(clientBoard: RuntimeBoardData, persistedBoard: RuntimeBoardData): RuntimeBoardData {
	const persistedByTaskId = new Map<string, RuntimeBoardCard>();
	for (const column of persistedBoard.columns) {
		for (const card of column.cards) {
			persistedByTaskId.set(card.id, card);
		}
	}
	return {
		...clientBoard,
		columns: clientBoard.columns.map((column) => ({
			...column,
			cards: column.cards.map((card) => {
				const persisted = persistedByTaskId.get(card.id);
				const mergedCard: RuntimeBoardCard = {
					...card,
					...mergeServerOwnedPrCardFields(card, persisted),
				};
				if (mergedCard.autoAddressComments === undefined) {
					delete mergedCard.autoAddressComments;
				}
				if (mergedCard.autoFinishOnMerge === undefined) {
					delete mergedCard.autoFinishOnMerge;
				}
				if (mergedCard.selectedAutomationPrKey === undefined) {
					delete mergedCard.selectedAutomationPrKey;
				}
				if (mergedCard.settingsRevision === undefined) {
					delete mergedCard.settingsRevision;
				}
				if (mergedCard.autoMergeWhenApproved === undefined) {
					delete mergedCard.autoMergeWhenApproved;
				}
				if (mergedCard.armedAutoMergePolicyRevision === undefined) {
					delete mergedCard.armedAutoMergePolicyRevision;
				}
				// AUTOREV-01: server-owned auto-review settings.
				if (mergedCard.autoPrReviewEnabled === undefined) {
					delete mergedCard.autoPrReviewEnabled;
				}
				if (mergedCard.autoReviewHarnessOverride === undefined) {
					delete mergedCard.autoReviewHarnessOverride;
				}
				if (mergedCard.autoReviewMaxIterationsOverride === undefined) {
					delete mergedCard.autoReviewMaxIterationsOverride;
				}
				if (mergedCard.autoReviewCanApproveOverride === undefined) {
					delete mergedCard.autoReviewCanApproveOverride;
				}
				return mergedCard;
			}),
		})),
	};
}

/**
 * Per-card merge for server-owned PR settings. Existing cards keep the
 * persisted values unconditionally; new cards take the client's explicit
 * booleans (omitted reads as false, no revision). AM-1: the auto-merge
 * opt-in is stricter — it is armed only through the dedicated settings
 * mutation (with a server-side policy bind), so a new card never accepts a
 * client-supplied `armedAutoMergePolicyRevision`. Its
 * `autoMergeWhenApproved` preference boolean is accepted (the server
 * default is on, so an explicit false is the creation-time opt-out), but
 * a preference alone never arms anything.
 */
function mergeServerOwnedPrCardFields(
	clientCard: RuntimeBoardCard,
	persisted: RuntimeBoardCard | undefined,
): Pick<
	RuntimeBoardCard,
	| "autoAddressComments"
	| "autoFinishOnMerge"
	| "selectedAutomationPrKey"
	| "settingsRevision"
	| "autoMergeWhenApproved"
	| "armedAutoMergePolicyRevision"
	| "autoPrReviewEnabled"
	| "autoReviewHarnessOverride"
	| "autoReviewMaxIterationsOverride"
	| "autoReviewCanApproveOverride"
> {
	if (persisted) {
		return {
			autoAddressComments: persisted.autoAddressComments,
			autoFinishOnMerge: persisted.autoFinishOnMerge,
			selectedAutomationPrKey: persisted.selectedAutomationPrKey,
			settingsRevision: persisted.settingsRevision,
			autoMergeWhenApproved: persisted.autoMergeWhenApproved,
			armedAutoMergePolicyRevision: persisted.armedAutoMergePolicyRevision,
			autoPrReviewEnabled: persisted.autoPrReviewEnabled,
			autoReviewHarnessOverride: persisted.autoReviewHarnessOverride,
			autoReviewMaxIterationsOverride: persisted.autoReviewMaxIterationsOverride,
			autoReviewCanApproveOverride: persisted.autoReviewCanApproveOverride,
		};
	}
	return {
		autoAddressComments:
			typeof clientCard.autoAddressComments === "boolean" ? clientCard.autoAddressComments : undefined,
		autoFinishOnMerge: typeof clientCard.autoFinishOnMerge === "boolean" ? clientCard.autoFinishOnMerge : undefined,
		selectedAutomationPrKey: undefined,
		settingsRevision: undefined,
		autoMergeWhenApproved:
			typeof clientCard.autoMergeWhenApproved === "boolean" ? clientCard.autoMergeWhenApproved : undefined,
		armedAutoMergePolicyRevision: undefined,
		// AUTOREV-01: new cards never accept client-forged auto-review settings.
		// The dedicated settings mutation is the only write path.
		autoPrReviewEnabled: undefined,
		autoReviewHarnessOverride: undefined,
		autoReviewMaxIterationsOverride: undefined,
		autoReviewCanApproveOverride: undefined,
	};
}

/**
 * LASTPROMPT: server-owned latest user-authored chat prompt. Written only
 * through the dedicated chat-send recorder under the workspace lock, so a
 * stale whole-board save can neither erase a recorded prompt nor replace it
 * with a forged one; completely new cards never accept a client-supplied
 * `lastPrompt`/`lastPromptAt`.
 */
function mergeServerOwnedLastPrompt(clientBoard: RuntimeBoardData, persistedBoard: RuntimeBoardData): RuntimeBoardData {
	const persistedByTaskId = new Map<string, Pick<RuntimeBoardCard, "lastPrompt" | "lastPromptAt">>();
	for (const column of persistedBoard.columns) {
		for (const card of column.cards) {
			if (card.lastPrompt !== undefined || card.lastPromptAt !== undefined) {
				persistedByTaskId.set(card.id, {
					lastPrompt: card.lastPrompt,
					lastPromptAt: card.lastPromptAt,
				});
			}
		}
	}
	return {
		...clientBoard,
		columns: clientBoard.columns.map((column) => ({
			...column,
			cards: column.cards.map((card) => {
				const persisted = persistedByTaskId.get(card.id);
				const mergedCard: RuntimeBoardCard = { ...card };
				delete mergedCard.lastPrompt;
				delete mergedCard.lastPromptAt;
				if (persisted) {
					if (persisted.lastPrompt !== undefined) {
						mergedCard.lastPrompt = persisted.lastPrompt;
					}
					if (persisted.lastPromptAt !== undefined) {
						mergedCard.lastPromptAt = persisted.lastPromptAt;
					}
				}
				return mergedCard;
			}),
		})),
	};
}

/**
 * AUTOGIT: server-owned auto git-action prompt dedupe record. Written only
 * through the acquire/release mutations under the workspace lock, so a stale
 * whole-board save can neither forge nor drop it while the card stays in
 * Review; leaving Review ends the episode and clears it (a new episode may
 * prompt again).
 */
export function mergeServerOwnedSentGitActionPrompt(
	board: RuntimeBoardData,
	persistedBoard: RuntimeBoardData,
): RuntimeBoardData {
	// Only records from persisted cards that were still in Review continue the
	// episode. Server-side moves that bypass this merge (auto-completion via
	// mutateWorkspaceState, CLI done/trash paths) spread the card and keep the
	// field on the Done/Trash card; restoring from any column would resurrect
	// that stale record when the card next lands in Review and suppress the
	// new episode's prompt.
	const persistedByTaskId = new Map<string, RuntimeBoardCard["sentGitActionPrompt"]>();
	for (const column of persistedBoard.columns) {
		for (const card of column.cards) {
			if (column.id === "review" && card.sentGitActionPrompt !== undefined) {
				persistedByTaskId.set(card.id, card.sentGitActionPrompt);
			}
		}
	}
	return {
		...board,
		columns: board.columns.map((column) => ({
			...column,
			cards: column.cards.map((card) => {
				const next: RuntimeBoardCard = { ...card };
				delete next.sentGitActionPrompt;
				const persisted = persistedByTaskId.get(card.id);
				if (persisted !== undefined && column.id === "review") {
					next.sentGitActionPrompt = persisted;
				}
				return next;
			}),
		})),
	};
}

/**
 * PCR-2: server-owned conflict-repair dispatch record. Written only by the
 * repair dispatch through `mutateWorkspaceState` under the workspace lock, so
 * a stale whole-board save can neither erase a just-dispatched repair (which
 * would let a second click double-send the same turn) nor forge one. Unlike
 * the auto git-action record, it is NOT cleared when the card leaves Review:
 * it stays keyed to the head SHA it was dispatched against, and the next
 * successful push naturally makes it stale on the following read.
 */
export function mergeServerOwnedConflictRepair(
	board: RuntimeBoardData,
	persistedBoard: RuntimeBoardData,
): RuntimeBoardData {
	const persistedByTaskId = new Map<string, RuntimeBoardCard["conflictRepair"]>();
	for (const column of persistedBoard.columns) {
		for (const card of column.cards) {
			if (card.conflictRepair !== undefined) {
				persistedByTaskId.set(card.id, card.conflictRepair);
			}
		}
	}
	return {
		...board,
		columns: board.columns.map((column) => ({
			...column,
			cards: column.cards.map((card) => {
				const next: RuntimeBoardCard = { ...card };
				delete next.conflictRepair;
				const persisted = persistedByTaskId.get(card.id);
				if (persisted !== undefined) {
					next.conflictRepair = persisted;
				}
				return next;
			}),
		})),
	};
}

/**
 * MERGE-1: server-owned manual-reopen marker. The board is client-owned, but
 * the marker is derived server-side from the persisted -> incoming column
 * transition so a stale client board can neither forge nor drop it:
 *   - persisted in Done, incoming in In Review  -> marker set (manual reopen);
 *   - incoming in Done or Trash                 -> marker cleared;
 *   - otherwise                                 -> the persisted marker
 *     survives (it only guards "the same merged PR" against an immediate
 *     re-completion and is consumed by the merge completion consumer).
 */
export function applyManualReopenMarkers(
	board: RuntimeBoardData,
	persistedBoard: RuntimeBoardData,
	now: number,
): RuntimeBoardData {
	const persistedByTaskId = new Map<string, { columnId: RuntimeBoardColumnId; marker: number | undefined }>();
	for (const column of persistedBoard.columns) {
		for (const card of column.cards) {
			persistedByTaskId.set(card.id, { columnId: column.id, marker: card.manualReopenAt });
		}
	}
	return {
		...board,
		columns: board.columns.map((column) => ({
			...column,
			cards: column.cards.map((card) => {
				const persisted = persistedByTaskId.get(card.id);
				if (!persisted) {
					// New card: no history to derive a marker from.
					const next = { ...card };
					delete next.manualReopenAt;
					return next;
				}
				const next: RuntimeBoardCard = { ...card };
				delete next.manualReopenAt;
				if (persisted.columnId === "done" && column.id === "review") {
					next.manualReopenAt = now;
				} else if (persisted.marker !== undefined && column.id !== "done" && column.id !== "trash") {
					next.manualReopenAt = persisted.marker;
				}
				return next;
			}),
		})),
	};
}

/**
 * Merge the supplied sessions with the currently persisted sessions (read by
 * the caller inside the workspace directory lock) so a save can never restore
 * an older real summary. Tie order is disk -> supplied, so supplied sources
 * win ties. A disk-only summary (its task id absent from the supplied record)
 * is kept only when that task id is still a card on the board being saved;
 * ids present in the supplied record are always kept.
 */
async function mergeSessionsForSave(
	suppliedSessions: Record<string, RuntimeTaskSessionSummary>,
	board: RuntimeBoardData,
	workspaceId: string,
): Promise<Record<string, RuntimeTaskSessionSummary>> {
	const persistedSessions = await readWorkspaceSessions(workspaceId);
	const merged = mergeSessionSummaries(Object.values(persistedSessions), Object.values(suppliedSessions));
	const boardTaskIds = new Set<string>();
	for (const column of board.columns) {
		for (const card of column.cards) {
			boardTaskIds.add(card.id);
		}
	}
	for (const taskId of Object.keys(merged)) {
		if (!(taskId in suppliedSessions) && !boardTaskIds.has(taskId)) {
			delete merged[taskId];
		}
	}
	return merged;
}

export async function saveWorkspaceState(
	cwd: string,
	payload: RuntimeWorkspaceStateSaveRequest,
): Promise<RuntimeWorkspaceStateResponse> {
	const parsedPayload = parseWorkspaceStateSavePayload(payload);
	const context = await loadWorkspaceContext(cwd);
	return await lockedFileSystem.withLock(getWorkspaceDirectoryLockRequest(context.workspaceId), async () => {
		const metaPath = getWorkspaceMetaPath(context.workspaceId);
		const currentMeta = await readWorkspaceMeta(context.workspaceId);
		const expectedRevision = parsedPayload.expectedRevision;
		if (
			typeof expectedRevision === "number" &&
			Number.isInteger(expectedRevision) &&
			expectedRevision >= 0 &&
			expectedRevision !== currentMeta.revision
		) {
			throw new WorkspaceStateConflictError(expectedRevision, currentMeta.revision);
		}
		const persistedBoard = await readWorkspaceBoard(context.workspaceId);
		const board = applyManualReopenMarkers(
			mergeServerOwnedConflictRepair(
				mergeServerOwnedLastPrompt(
					mergeServerOwnedPrSettings(
						mergeServerOwnedSentGitActionPrompt(
							mergeServerOwnedPullRequests(parsedPayload.board, persistedBoard),
							persistedBoard,
						),
						persistedBoard,
					),
					persistedBoard,
				),
				persistedBoard,
			),
			persistedBoard,
			Date.now(),
		);
		const sessions = await mergeSessionsForSave(parsedPayload.sessions, board, context.workspaceId);
		const nextRevision = currentMeta.revision + 1;
		const nextMeta: WorkspaceStateMeta = {
			revision: nextRevision,
			updatedAt: Date.now(),
		};

		await lockedFileSystem.writeJsonFileAtomic(getWorkspaceBoardPath(context.workspaceId), board, {
			lock: null,
		});
		await lockedFileSystem.writeJsonFileAtomic(getWorkspaceSessionsPath(context.workspaceId), sessions, {
			lock: null,
		});
		await lockedFileSystem.writeJsonFileAtomic(metaPath, nextMeta, {
			lock: null,
		});

		return toWorkspaceStateResponse(context, board, sessions, nextRevision);
	});
}

export interface RuntimeWorkspaceAtomicMutationResult<T> {
	board: RuntimeBoardData;
	sessions?: Record<string, RuntimeTaskSessionSummary>;
	value: T;
	save?: boolean;
}

export interface RuntimeWorkspaceAtomicMutationResponse<T> {
	value: T;
	state: RuntimeWorkspaceStateResponse;
	saved: boolean;
}

export async function mutateWorkspaceState<T>(
	cwd: string,
	mutate: (state: RuntimeWorkspaceStateResponse) => RuntimeWorkspaceAtomicMutationResult<T>,
): Promise<RuntimeWorkspaceAtomicMutationResponse<T>> {
	const context = await loadWorkspaceContext(cwd);
	return await lockedFileSystem.withLock(getWorkspaceDirectoryLockRequest(context.workspaceId), async () => {
		const currentBoard = await readWorkspaceBoard(context.workspaceId);
		const currentSessions = await readWorkspaceSessions(context.workspaceId);
		const currentMeta = await readWorkspaceMeta(context.workspaceId);
		const currentState = toWorkspaceStateResponse(context, currentBoard, currentSessions, currentMeta.revision);

		const mutation = mutate(currentState);
		if (mutation.save === false) {
			return {
				value: mutation.value,
				state: currentState,
				saved: false,
			};
		}

		const nextBoard = mutation.board;
		const nextSessions = mutation.sessions ?? currentSessions;
		const nextRevision = currentMeta.revision + 1;
		const nextMeta: WorkspaceStateMeta = {
			revision: nextRevision,
			updatedAt: Date.now(),
		};

		await lockedFileSystem.writeJsonFileAtomic(getWorkspaceBoardPath(context.workspaceId), nextBoard, {
			lock: null,
		});
		await lockedFileSystem.writeJsonFileAtomic(getWorkspaceSessionsPath(context.workspaceId), nextSessions, {
			lock: null,
		});
		await lockedFileSystem.writeJsonFileAtomic(getWorkspaceMetaPath(context.workspaceId), nextMeta, {
			lock: null,
		});

		return {
			value: mutation.value,
			state: toWorkspaceStateResponse(context, nextBoard, nextSessions, nextRevision),
			saved: true,
		};
	});
}
