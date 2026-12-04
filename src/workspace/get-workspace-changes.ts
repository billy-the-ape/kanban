import { constants } from "node:fs";
import { open, readFile, realpath, stat } from "node:fs/promises";
import { isAbsolute, join, relative, sep } from "node:path";

import type {
	RuntimeWorkspaceChangesResponse,
	RuntimeWorkspaceFileChange,
	RuntimeWorkspaceFileStatus,
} from "../core/api-contract";
import { getGitStdout } from "./git-utils";

const WORKSPACE_CHANGES_CACHE_MAX_ENTRIES = 128;

interface WorkspaceChangesCacheEntry {
	stateKey: string;
	response: RuntimeWorkspaceChangesResponse;
	lastAccessedAt: number;
}

const workspaceChangesCacheByRepoRoot = new Map<string, WorkspaceChangesCacheEntry>();

interface NameStatusEntry {
	path: string;
	status: RuntimeWorkspaceFileStatus;
	previousPath?: string;
}

interface ChangesBetweenRefsInput {
	cwd: string;
	fromRef: string;
	toRef: string;
}

interface ChangesFromRefInput {
	cwd: string;
	fromRef: string;
}

interface DiffStat {
	additions: number;
	deletions: number;
}

interface FileFingerprint {
	path: string;
	size: number | null;
	mtimeMs: number | null;
	ctimeMs: number | null;
}

function mapNameStatus(code: string): RuntimeWorkspaceFileStatus {
	const kind = code.charAt(0);
	if (kind === "M") return "modified";
	if (kind === "A") return "added";
	if (kind === "D") return "deleted";
	if (kind === "R") return "renamed";
	if (kind === "C") return "copied";
	return "unknown";
}

function toLineCount(text: string): number {
	if (!text) {
		return 0;
	}
	return text.split("\n").length;
}

function parseTrackedChanges(output: string): NameStatusEntry[] {
	const entries: NameStatusEntry[] = [];
	const lines = output
		.split("\n")
		.map((line) => line.trim())
		.filter(Boolean);

	for (const line of lines) {
		const parts = line.split("\t");
		const statusCode = parts[0];
		const status = mapNameStatus(statusCode);

		if ((status === "renamed" || status === "copied") && parts.length >= 3) {
			const previousPath = parts[1];
			const path = parts[2];
			if (path) {
				entries.push({
					path,
					previousPath: previousPath || undefined,
					status,
				});
			}
			continue;
		}

		const path = parts[1];
		if (path) {
			entries.push({
				path,
				status,
			});
		}
	}

	return entries;
}

async function buildFileFingerprints(repoRoot: string, paths: string[]): Promise<FileFingerprint[]> {
	if (paths.length === 0) {
		return [];
	}
	const uniqueSortedPaths = Array.from(new Set(paths)).sort((left, right) => left.localeCompare(right));
	const entries = await Promise.all(
		uniqueSortedPaths.map(async (path) => {
			const absolutePath = join(repoRoot, path);
			try {
				const fileStat = await stat(absolutePath);
				return {
					path,
					size: fileStat.size,
					mtimeMs: fileStat.mtimeMs,
					ctimeMs: fileStat.ctimeMs,
				} satisfies FileFingerprint;
			} catch {
				return {
					path,
					size: null,
					mtimeMs: null,
					ctimeMs: null,
				} satisfies FileFingerprint;
			}
		}),
	);
	return entries;
}

function buildWorkspaceChangesStateKey(input: {
	repoRoot: string;
	headCommit: string | null;
	trackedChangesOutput: string;
	untrackedOutput: string;
	fingerprints: FileFingerprint[];
}): string {
	const fingerprintsToken = input.fingerprints
		.map((entry) => `${entry.path}\t${entry.size ?? "null"}\t${entry.mtimeMs ?? "null"}\t${entry.ctimeMs ?? "null"}`)
		.join("\n");
	return [
		input.repoRoot,
		input.headCommit ?? "no-head",
		input.trackedChangesOutput,
		input.untrackedOutput,
		fingerprintsToken,
	].join("\n--\n");
}

function pruneWorkspaceChangesCache(): void {
	if (workspaceChangesCacheByRepoRoot.size <= WORKSPACE_CHANGES_CACHE_MAX_ENTRIES) {
		return;
	}
	const entries = Array.from(workspaceChangesCacheByRepoRoot.entries()).sort(
		(left, right) => left[1].lastAccessedAt - right[1].lastAccessedAt,
	);
	const removeCount = entries.length - WORKSPACE_CHANGES_CACHE_MAX_ENTRIES;
	for (let index = 0; index < removeCount; index += 1) {
		const candidate = entries[index];
		if (!candidate) {
			break;
		}
		workspaceChangesCacheByRepoRoot.delete(candidate[0]);
	}
}

async function readHeadFile(repoRoot: string, path: string): Promise<string | null> {
	try {
		return await getGitStdout(["show", `HEAD:${path}`], repoRoot);
	} catch {
		return null;
	}
}

async function readFileAtRef(repoRoot: string, ref: string, path: string): Promise<string | null> {
	try {
		return await getGitStdout(["show", `${ref}:${path}`], repoRoot);
	} catch {
		return null;
	}
}

async function readWorkingTreeFile(repoRoot: string, path: string): Promise<string | null> {
	try {
		return await readFile(join(repoRoot, path), "utf8");
	} catch {
		return null;
	}
}

function fallbackStats(oldText: string | null, newText: string | null): DiffStat {
	if (oldText == null && newText == null) {
		return { additions: 0, deletions: 0 };
	}
	if (oldText == null) {
		return { additions: toLineCount(newText ?? ""), deletions: 0 };
	}
	if (newText == null) {
		return { additions: 0, deletions: toLineCount(oldText) };
	}

	const oldLines = toLineCount(oldText);
	const newLines = toLineCount(newText);
	return {
		additions: Math.max(newLines - oldLines, 0),
		deletions: Math.max(oldLines - newLines, 0),
	};
}

async function readDiffStat(repoRoot: string, path: string): Promise<DiffStat | null> {
	try {
		const output = await getGitStdout(["diff", "--numstat", "HEAD", "--", path], repoRoot);
		const firstLine = output
			.split("\n")
			.map((line) => line.trim())
			.find(Boolean);
		if (!firstLine) {
			return null;
		}
		const [addedRaw, deletedRaw] = firstLine.split("\t");
		const additions = Number.parseInt(addedRaw ?? "", 10);
		const deletions = Number.parseInt(deletedRaw ?? "", 10);
		return {
			additions: Number.isFinite(additions) ? additions : 0,
			deletions: Number.isFinite(deletions) ? deletions : 0,
		};
	} catch {
		return null;
	}
}

async function readDiffStatBetweenRefs(
	repoRoot: string,
	fromRef: string,
	toRef: string,
	path: string,
): Promise<DiffStat | null> {
	try {
		const output = await getGitStdout(["diff", "--numstat", fromRef, toRef, "--", path], repoRoot);
		const firstLine = output
			.split("\n")
			.map((line) => line.trim())
			.find(Boolean);
		if (!firstLine) {
			return null;
		}
		const [addedRaw, deletedRaw] = firstLine.split("\t");
		const additions = Number.parseInt(addedRaw ?? "", 10);
		const deletions = Number.parseInt(deletedRaw ?? "", 10);
		return {
			additions: Number.isFinite(additions) ? additions : 0,
			deletions: Number.isFinite(deletions) ? deletions : 0,
		};
	} catch {
		return null;
	}
}

async function readDiffStatFromRef(repoRoot: string, fromRef: string, path: string): Promise<DiffStat | null> {
	try {
		const output = await getGitStdout(["diff", "--numstat", fromRef, "--", path], repoRoot);
		const firstLine = output
			.split("\n")
			.map((line) => line.trim())
			.find(Boolean);
		if (!firstLine) {
			return null;
		}
		const [addedRaw, deletedRaw] = firstLine.split("\t");
		const additions = Number.parseInt(addedRaw ?? "", 10);
		const deletions = Number.parseInt(deletedRaw ?? "", 10);
		return {
			additions: Number.isFinite(additions) ? additions : 0,
			deletions: Number.isFinite(deletions) ? deletions : 0,
		};
	} catch {
		return null;
	}
}

async function buildFileChange(repoRoot: string, entry: NameStatusEntry): Promise<RuntimeWorkspaceFileChange> {
	const basePath = entry.previousPath ?? entry.path;
	const oldText =
		entry.status === "added" || entry.status === "untracked" ? null : await readHeadFile(repoRoot, basePath);
	const newText = entry.status === "deleted" ? null : await readWorkingTreeFile(repoRoot, entry.path);
	const stats =
		entry.status === "untracked"
			? { additions: toLineCount(newText ?? ""), deletions: 0 }
			: ((await readDiffStat(repoRoot, entry.path)) ?? fallbackStats(oldText, newText));

	return {
		path: entry.path,
		previousPath: entry.previousPath,
		status: entry.status,
		additions: stats.additions,
		deletions: stats.deletions,
		oldText,
		newText,
	};
}

async function buildFileChangeBetweenRefs(
	repoRoot: string,
	entry: NameStatusEntry,
	fromRef: string,
	toRef: string,
): Promise<RuntimeWorkspaceFileChange> {
	const basePath = entry.previousPath ?? entry.path;
	const oldText = entry.status === "added" ? null : await readFileAtRef(repoRoot, fromRef, basePath);
	const newText = entry.status === "deleted" ? null : await readFileAtRef(repoRoot, toRef, entry.path);
	const stats =
		(await readDiffStatBetweenRefs(repoRoot, fromRef, toRef, entry.path)) ?? fallbackStats(oldText, newText);

	return {
		path: entry.path,
		previousPath: entry.previousPath,
		status: entry.status,
		additions: stats.additions,
		deletions: stats.deletions,
		oldText,
		newText,
	};
}

async function buildFileChangeFromRef(
	repoRoot: string,
	entry: NameStatusEntry,
	fromRef: string,
): Promise<RuntimeWorkspaceFileChange> {
	const basePath = entry.previousPath ?? entry.path;
	const oldText =
		entry.status === "added" || entry.status === "untracked"
			? null
			: await readFileAtRef(repoRoot, fromRef, basePath);
	const newText = entry.status === "deleted" ? null : await readWorkingTreeFile(repoRoot, entry.path);
	const stats =
		entry.status === "untracked"
			? { additions: toLineCount(newText ?? ""), deletions: 0 }
			: ((await readDiffStatFromRef(repoRoot, fromRef, entry.path)) ?? fallbackStats(oldText, newText));

	return {
		path: entry.path,
		previousPath: entry.previousPath,
		status: entry.status,
		additions: stats.additions,
		deletions: stats.deletions,
		oldText,
		newText,
	};
}

export async function createEmptyWorkspaceChangesResponse(cwd: string): Promise<RuntimeWorkspaceChangesResponse> {
	const repoRoot = (await getGitStdout(["rev-parse", "--show-toplevel"], cwd)).trim();
	if (!repoRoot) {
		throw new Error("Could not resolve git repository root.");
	}
	return {
		repoRoot,
		generatedAt: Date.now(),
		files: [],
	};
}

export async function getWorkspaceChanges(cwd: string): Promise<RuntimeWorkspaceChangesResponse> {
	const repoRoot = (await getGitStdout(["rev-parse", "--show-toplevel"], cwd)).trim();
	if (!repoRoot) {
		throw new Error("Could not resolve git repository root.");
	}

	const [trackedChangesOutput, untrackedOutput, headCommitOutput] = await Promise.all([
		getGitStdout(["diff", "--name-status", "HEAD", "--"], repoRoot),
		getGitStdout(["ls-files", "--others", "--exclude-standard"], repoRoot),
		getGitStdout(["rev-parse", "--verify", "HEAD"], repoRoot).catch(() => ""),
	]);
	const trackedChanges = parseTrackedChanges(trackedChangesOutput);
	const untrackedPaths = untrackedOutput
		.split("\n")
		.map((line) => line.trim())
		.filter(Boolean);

	const trackedPaths = new Set(trackedChanges.map((entry) => entry.path));
	const allChanges: NameStatusEntry[] = [
		...trackedChanges,
		...untrackedPaths
			.filter((path) => !trackedPaths.has(path))
			.map((path) => ({
				path,
				status: "untracked" as const,
			})),
	];
	const fingerprintPaths = allChanges.flatMap((entry) => [entry.path, entry.previousPath].filter(Boolean) as string[]);
	const fingerprints = await buildFileFingerprints(repoRoot, fingerprintPaths);
	const stateKey = buildWorkspaceChangesStateKey({
		repoRoot,
		headCommit: headCommitOutput.trim() || null,
		trackedChangesOutput,
		untrackedOutput,
		fingerprints,
	});
	const existing = workspaceChangesCacheByRepoRoot.get(repoRoot);
	if (existing && existing.stateKey === stateKey) {
		existing.lastAccessedAt = Date.now();
		return existing.response;
	}

	const files = await Promise.all(allChanges.map((entry) => buildFileChange(repoRoot, entry)));
	files.sort((left, right) => left.path.localeCompare(right.path));
	const response: RuntimeWorkspaceChangesResponse = {
		repoRoot,
		generatedAt: Date.now(),
		files,
	};
	workspaceChangesCacheByRepoRoot.set(repoRoot, {
		stateKey,
		response,
		lastAccessedAt: Date.now(),
	});
	pruneWorkspaceChangesCache();
	return response;
}

export async function getWorkspaceChangesBetweenRefs(
	input: ChangesBetweenRefsInput,
): Promise<RuntimeWorkspaceChangesResponse> {
	const repoRoot = (await getGitStdout(["rev-parse", "--show-toplevel"], input.cwd)).trim();
	if (!repoRoot) {
		throw new Error("Could not resolve git repository root.");
	}

	const trackedChangesOutput = await getGitStdout(
		["diff", "--name-status", "--find-renames", input.fromRef, input.toRef, "--"],
		repoRoot,
	);
	const trackedChanges = parseTrackedChanges(trackedChangesOutput);
	if (trackedChanges.length === 0) {
		return {
			repoRoot,
			generatedAt: Date.now(),
			files: [],
		};
	}

	const files = await Promise.all(
		trackedChanges.map((entry) => buildFileChangeBetweenRefs(repoRoot, entry, input.fromRef, input.toRef)),
	);
	files.sort((left, right) => left.path.localeCompare(right.path));

	return {
		repoRoot,
		generatedAt: Date.now(),
		files,
	};
}

export async function getWorkspaceChangesFromRef(input: ChangesFromRefInput): Promise<RuntimeWorkspaceChangesResponse> {
	const repoRoot = (await getGitStdout(["rev-parse", "--show-toplevel"], input.cwd)).trim();
	if (!repoRoot) {
		throw new Error("Could not resolve git repository root.");
	}

	const [trackedChangesOutput, untrackedOutput] = await Promise.all([
		getGitStdout(["diff", "--name-status", "--find-renames", input.fromRef, "--"], repoRoot),
		getGitStdout(["ls-files", "--others", "--exclude-standard"], repoRoot),
	]);
	const trackedChanges = parseTrackedChanges(trackedChangesOutput);
	const untrackedPaths = untrackedOutput
		.split("\n")
		.map((line) => line.trim())
		.filter(Boolean);
	const trackedPaths = new Set(trackedChanges.map((entry) => entry.path));
	const allChanges: NameStatusEntry[] = [
		...trackedChanges,
		...untrackedPaths
			.filter((path) => !trackedPaths.has(path))
			.map((path) => ({
				path,
				status: "untracked" as const,
			})),
	];

	if (allChanges.length === 0) {
		return {
			repoRoot,
			generatedAt: Date.now(),
			files: [],
		};
	}

	const files = await Promise.all(allChanges.map((entry) => buildFileChangeFromRef(repoRoot, entry, input.fromRef)));
	files.sort((left, right) => left.path.localeCompare(right.path));
	return {
		repoRoot,
		generatedAt: Date.now(),
		files,
	};
}

const CHANGES_PAGE_SIZE = 100;
const CHANGES_GIT_OPTIONS = { trimStdout: false, timeoutMs: 8_000 };
const PREVIEW_MAX_BYTES = 128 * 1024;
const PREVIEW_MAX_LINES = 2_500;

interface TaskChangesPageInput {
	cwd: string;
	fromRef: string;
	toRef?: string;
	pageOffset?: number;
	filePath?: string;
}

function parseNameStatusRecords(output: string): NameStatusEntry[] {
	const records = output.split("\0");
	const entries: NameStatusEntry[] = [];
	for (let index = 0; index < records.length - 1; ) {
		const status = mapNameStatus(records[index++]);
		const previousPath = status === "renamed" || status === "copied" ? records[index++] : undefined;
		entries.push({ status, previousPath, path: records[index++] });
	}
	return entries;
}

function parseNumstatRecords(output: string): Map<string, DiffStat> {
	const records = output.split("\0");
	const stats = new Map<string, DiffStat>();
	for (let index = 0; index < records.length - 1; ) {
		const record = records[index++];
		const firstTab = record.indexOf("\t");
		const secondTab = record.indexOf("\t", firstTab + 1);
		let path = record.slice(secondTab + 1);
		if (!path) {
			// Rename/copy records carry the old and new paths in separate NUL fields.
			index++;
			path = records[index++];
		}
		stats.set(path, {
			additions: Number(record.slice(0, firstTab)) || 0,
			deletions: Number(record.slice(firstTab + 1, secondTab)) || 0,
		});
	}
	return stats;
}

type PreviewPart = { text: string | null; reason?: RuntimeWorkspaceFileChange["previewUnavailable"] };

function validatePreview(text: string): PreviewPart {
	if (text.includes("\0")) {
		return { text: null, reason: "binary" };
	}
	if (
		Buffer.byteLength(text) > PREVIEW_MAX_BYTES ||
		text.split("\n", PREVIEW_MAX_LINES + 1).length > PREVIEW_MAX_LINES
	) {
		return { text: null, reason: "too_large" };
	}
	return { text };
}

async function readBlobPreview(cwd: string, ref: string, path: string): Promise<PreviewPart> {
	const object = `${ref}:${path}`;
	try {
		const size = Number(await getGitStdout(["cat-file", "-s", object], cwd, CHANGES_GIT_OPTIONS));
		if (size > PREVIEW_MAX_BYTES) {
			return { text: null, reason: "too_large" };
		}
		return validatePreview(await getGitStdout(["cat-file", "blob", object], cwd, CHANGES_GIT_OPTIONS));
	} catch {
		return { text: null, reason: "unavailable" };
	}
}

async function readWorktreePreview(cwd: string, path: string): Promise<PreviewPart> {
	try {
		const root = await realpath(cwd);
		const target = join(root, path);
		const resolved = await realpath(target);
		const within = relative(root, resolved);
		// A task can create symlinks. A review read must stay within its worktree.
		if (resolved !== target || !within || within === ".." || within.startsWith(`..${sep}`) || isAbsolute(within)) {
			return { text: null, reason: "unavailable" };
		}
		const file = await open(target, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
		try {
			const info = await file.stat();
			if (!info.isFile()) {
				return { text: null, reason: "unavailable" };
			}
			if (info.size > PREVIEW_MAX_BYTES) {
				return { text: null, reason: "too_large" };
			}
			const buffer = Buffer.alloc(PREVIEW_MAX_BYTES + 1);
			let length = 0;
			while (length < buffer.length) {
				const { bytesRead } = await file.read(buffer, length, buffer.length - length, length);
				if (bytesRead === 0) break;
				length += bytesRead;
			}
			if (length > PREVIEW_MAX_BYTES) {
				return { text: null, reason: "too_large" };
			}
			return validatePreview(buffer.toString("utf8", 0, length));
		} finally {
			await file.close();
		}
	} catch {
		return { text: null, reason: "unavailable" };
	}
}

async function buildPreview(
	input: TaskChangesPageInput,
	entry: RuntimeWorkspaceFileChange,
): Promise<RuntimeWorkspaceFileChange> {
	const [old, next]: [PreviewPart, PreviewPart] = await Promise.all([
		entry.status === "added" || entry.status === "untracked"
			? { text: null }
			: readBlobPreview(input.cwd, input.fromRef, entry.previousPath ?? entry.path),
		entry.status === "deleted"
			? { text: null }
			: input.toRef
				? readBlobPreview(input.cwd, input.toRef, entry.path)
				: readWorktreePreview(input.cwd, entry.path),
	]);
	const reason = old.reason ?? next.reason;
	return {
		...entry,
		oldText: reason ? null : old.text,
		newText: reason ? null : next.text,
		additions:
			entry.status === "untracked" && next.text ? next.text.replace(/\n$/, "").split("\n").length : entry.additions,
		previewUnavailable: reason,
	};
}

export async function getTaskChangesPage(input: TaskChangesPageInput): Promise<RuntimeWorkspaceChangesResponse> {
	const { cwd, fromRef, toRef, filePath } = input;
	const refs = toRef ? [fromRef, toRef] : [fromRef];
	const diff = ["diff", "--no-ext-diff", "--no-textconv", "--find-renames", "-z"];
	const [names, numstat, untracked] = await Promise.all([
		getGitStdout([...diff, "--name-status", ...refs, "--"], cwd, CHANGES_GIT_OPTIONS),
		filePath === undefined ? getGitStdout([...diff, "--numstat", ...refs, "--"], cwd, CHANGES_GIT_OPTIONS) : "",
		toRef ? "" : getGitStdout(["ls-files", "-z", "--others", "--exclude-standard"], cwd, CHANGES_GIT_OPTIONS),
	]);
	const entries = new Map(parseNameStatusRecords(names).map((entry) => [entry.path, entry]));
	for (const path of untracked.split("\0")) {
		if (path && !entries.has(path)) {
			entries.set(path, { path, status: "untracked" });
		}
	}
	const stats = parseNumstatRecords(numstat);
	const selected = filePath === undefined ? undefined : entries.get(filePath);
	if (selected && selected.status !== "untracked") {
		const pathspecs = selected.previousPath ? [selected.previousPath, selected.path] : [selected.path];
		const output = await getGitStdout(
			["--literal-pathspecs", ...diff, "--numstat", ...refs, "--", ...pathspecs],
			cwd,
			CHANGES_GIT_OPTIONS,
		);
		const selectedStats = parseNumstatRecords(output).get(selected.path);
		if (selectedStats) {
			stats.set(selected.path, selectedStats);
		}
	}
	const metadata = (entry: NameStatusEntry): RuntimeWorkspaceFileChange => ({
		...entry,
		additions: stats.get(entry.path)?.additions ?? 0,
		deletions: stats.get(entry.path)?.deletions ?? 0,
		oldText: null,
		newText: null,
	});
	const result = { repoRoot: cwd, generatedAt: Date.now() };
	if (filePath !== undefined) {
		return { ...result, files: selected ? [await buildPreview(input, metadata(selected))] : [] };
	}

	const total = entries.size;
	const lastOffset = Math.max(0, Math.ceil(total / CHANGES_PAGE_SIZE) - 1) * CHANGES_PAGE_SIZE;
	const offset = Math.min(input.pageOffset ?? 0, lastOffset);
	const paths = [...entries.values()].sort((a, b) => a.path.localeCompare(b.path) || (a.path < b.path ? -1 : 1));
	return {
		...result,
		files: paths.slice(offset, offset + CHANGES_PAGE_SIZE).map(metadata),
		page: { offset, size: CHANGES_PAGE_SIZE, total },
	};
}
