// AUTOREV-04: Kanban-mediated file broker for the local auto-review worker.
//
// The reviewer may request repository-relative full files. Kanban validates
// each path, enforces request and size bounds, and returns contents at the
// exact reviewed head SHA through the read-only GitHub adapter. The reviewer
// cannot access a checkout, run tests, builds, lint, install scripts, or
// repository verification checks. No repository checkout is created or
// exposed to the reviewer.
import type { GitHubGhAdapter } from "../pr-tracking/github-gh-adapter";
import type { ParsedCanonicalPrKey } from "../pr-tracking/pr-identity";
import { isFileSizeAllowed, isTotalSizeAllowed, validateFileRequests } from "./path-validation";

/** One delivered file's content at the exact reviewed head SHA. */
export interface BrokerDeliveredFile {
	filename: string;
	/** File content (text only; binary files are refused). */
	content: string;
	/** Size in bytes. */
	sizeBytes: number;
	/** Side: "head" for head-side content, "base" for base-side (deleted/renamed). */
	side: "head" | "base";
}

/** Result of a file broker request. */
export interface FileBrokerResult {
	/** True when all requested files were delivered. */
	ok: boolean;
	/** Delivered files (when ok). */
	files: BrokerDeliveredFile[];
	/** Visible blocker/diagnostic when a request was rejected. */
	error: string | null;
	/** Coverage validation against the server manifest. */
	coverage: {
		complete: boolean;
		missing: string[];
		unknown: string[];
	} | null;
}

/**
 * Read a single file's content at a specific ref through the GitHub adapter.
 * Uses the GitHub contents API: GET /repos/{owner}/{repo}/contents/{path}?ref={sha}
 */
async function readFileAtRef(
	adapter: GitHubGhAdapter,
	parsed: ParsedCanonicalPrKey,
	path: string,
	ref: string,
): Promise<{ ok: true; content: string; sizeBytes: number } | { ok: false; error: string }> {
	const endpoint = `repos/${parsed.repository}/contents/${encodeURIComponent(path)}?ref=${encodeURIComponent(ref)}`;
	const outcome = await adapter.callRest(endpoint);
	if (outcome.kind !== "json") {
		return { ok: false, error: `failed to read ${path} at ${ref}: ${outcome.kind}` };
	}
	const data = outcome.data as Record<string, unknown>;
	// The contents API returns base64-encoded content.
	const contentB64 = data.content;
	const encoding = data.encoding;
	if (typeof contentB64 !== "string" || encoding !== "base64") {
		return { ok: false, error: `unexpected response format for ${path}` };
	}
	// Decode base64. Bound the decoded size.
	let content: string;
	try {
		content = Buffer.from(contentB64, "base64").toString("utf8");
	} catch {
		return { ok: false, error: `failed to decode ${path}` };
	}
	const sizeBytes = Buffer.byteLength(content, "utf8");
	if (!isFileSizeAllowed(sizeBytes)) {
		return { ok: false, error: `file ${path} exceeds size bound (${sizeBytes} bytes)` };
	}
	return { ok: true, content, sizeBytes };
}

/**
 * Broker a batch of file requests from the reviewer. Validates paths,
 * enforces request/size bounds, and returns contents at the exact head SHA.
 * Also handles base-side content for deleted/renamed files.
 *
 * @param adapter - The read-only GitHub adapter (Kanban's credential).
 * @param parsed - Parsed canonical PR key.
 * @param headSha - Exact head SHA under review.
 * @param baseSha - Base SHA (for deleted/renamed files).
 * @param requests - Requested repository-relative paths.
 * @param manifestFiles - Server manifest entries (for coverage validation).
 */
export async function brokerFileRequests(
	adapter: GitHubGhAdapter,
	parsed: ParsedCanonicalPrKey,
	headSha: string,
	baseSha: string | null,
	requests: readonly string[],
	manifestFiles: ReadonlyArray<{
		filename: string;
		previousFilename: string | null;
		status: string;
		baseSideRequired: boolean;
	}>,
): Promise<FileBrokerResult> {
	// Validate the batch.
	const batchError = validateFileRequests(requests);
	if (batchError) {
		return { ok: false, files: [], error: batchError, coverage: null };
	}

	const delivered: BrokerDeliveredFile[] = [];
	let totalSize = 0;

	for (const path of requests) {
		// Determine which manifest entry this path corresponds to and which
		// side to read. For renamed files: the NEW name (filename) is read at
		// head; the OLD name (previousFilename) is read at base. For removed
		// files, only the base side exists.
		const manifestEntry = manifestFiles.find((f) => f.filename === path || f.previousFilename === path);
		let side: "head" | "base" = "head";
		if (manifestEntry) {
			if (manifestEntry.status === "removed") {
				side = "base";
			} else if (manifestEntry.status === "renamed" && path === manifestEntry.previousFilename) {
				side = "base";
			}
			// renamed + path === filename → head (default)
		}
		const ref = side === "base" ? baseSha : headSha;
		if (ref === null) {
			return {
				ok: false,
				files: delivered,
				error: `base-side content requested for ${path} but base SHA is unknown`,
				coverage: null,
			};
		}
		const result = await readFileAtRef(adapter, parsed, path, ref);
		if (!result.ok) {
			return { ok: false, files: delivered, error: result.error, coverage: null };
		}
		totalSize += result.sizeBytes;
		if (!isTotalSizeAllowed(totalSize)) {
			return {
				ok: false,
				files: delivered,
				error: `total requested file size exceeds bound (${totalSize} bytes)`,
				coverage: null,
			};
		}
		delivered.push({
			filename: path,
			content: result.content,
			sizeBytes: result.sizeBytes,
			side,
		});
	}

	// Coverage validation against the server manifest.
	// Build the known-names set from BOTH the current filename and the
	// previous filename (for renames). A renamed file requested by its old
	// name (previousFilename) is read at base and must not be reported as
	// "unknown".
	const manifestNames = new Set(
		manifestFiles.flatMap((f) => (f.previousFilename ? [f.filename, f.previousFilename] : [f.filename])),
	);
	const deliveredHead = new Set(delivered.filter((f) => f.side === "head").map((f) => f.filename));
	const deliveredBase = new Set(delivered.filter((f) => f.side === "base").map((f) => f.filename));
	const missing: string[] = [];
	for (const file of manifestFiles) {
		const covered = file.baseSideRequired
			? deliveredBase.has(file.filename) ||
				(file.previousFilename !== null && deliveredBase.has(file.previousFilename))
			: deliveredHead.has(file.filename);
		if (!covered) {
			missing.push(file.filename);
		}
	}
	const unknown = delivered.filter((f) => !manifestNames.has(f.filename)).map((f) => f.filename);
	const complete = missing.length === 0 && unknown.length === 0;

	return {
		ok: true,
		files: delivered,
		error: null,
		coverage: { complete, missing, unknown },
	};
}
