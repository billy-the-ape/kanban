// AUTOREV-04: repository-relative path and size validation for the
// Kanban-mediated file broker.
//
// The reviewer may request repository-relative full files. Kanban validates
// each path, enforces request and size bounds, and returns contents at the
// exact reviewed head SHA. The reviewer cannot access a checkout, run tests,
// builds, lint, install scripts, or repository verification checks.
import { isAbsolute, posix } from "node:path";

/** Maximum number of full-file requests per review run. */
export const AUTO_REVIEW_MAX_FILE_REQUESTS = 50;

/** Maximum size of a single requested file (bytes). */
export const AUTO_REVIEW_MAX_FILE_SIZE_BYTES = 1024 * 1024; // 1 MiB

/** Maximum total size of all requested files per run (bytes). */
export const AUTO_REVIEW_MAX_TOTAL_FILE_SIZE_BYTES = 10 * 1024 * 1024; // 10 MiB

/** Maximum diff text size (bytes). */
export const AUTO_REVIEW_MAX_DIFF_SIZE_BYTES = 8 * 1024 * 1024; // 8 MiB

/** Maximum output buffer for worker processes (bytes). */
export const AUTO_REVIEW_MAX_OUTPUT_BUFFER_BYTES = 4 * 1024 * 1024; // 4 MiB

/** Worker timeout (ms). */
export const AUTO_REVIEW_WORKER_TIMEOUT_MS = 120_000; // 2 minutes

/**
 * Validate a repository-relative path requested by the reviewer.
 * Rejects absolute paths, traversal (".."), and unsupported file types.
 * Returns null when valid, or an error message when invalid.
 */
export function validateRepoRelativePath(path: string): string | null {
	if (typeof path !== "string" || path.length === 0) {
		return "path must be a non-empty string";
	}
	if (path.length > 4096) {
		return "path exceeds maximum length";
	}
	// Reject absolute paths (POSIX and Windows).
	if (isAbsolute(path) || path.startsWith("/") || /^[A-Za-z]:[\\/]/.test(path)) {
		return "absolute paths are not allowed";
	}
	// Normalize and reject traversal.
	const normalized = posix.normalize(path);
	if (normalized !== path && !path.startsWith("./")) {
		// posix.normalize collapses ".." — if the result differs, traversal
		// was attempted.
		if (normalized.includes("..") || path.includes("..")) {
			return "path traversal is not allowed";
		}
	}
	if (normalized.startsWith("..") || normalized.includes("/../") || normalized.endsWith("/..")) {
		return "path traversal is not allowed";
	}
	// Reject paths with ".." segments anywhere.
	const segments = path.split("/");
	if (segments.some((seg) => seg === "..")) {
		return "path traversal is not allowed";
	}
	// Reject null bytes and control characters.
	for (let i = 0; i < path.length; i++) {
		const code = path.charCodeAt(i);
		if (code === 0 || code < 0x20) {
			return "path contains control characters";
		}
	}
	// Reject unsupported file types (binary, executables, etc.).
	const lower = path.toLowerCase();
	const unsupportedExtensions = [
		".exe",
		".dll",
		".so",
		".dylib",
		".bin",
		".png",
		".jpg",
		".jpeg",
		".gif",
		".bmp",
		".ico",
		".pdf",
		".zip",
		".tar",
		".gz",
		".7z",
		".mp3",
		".mp4",
		".avi",
		".mov",
	];
	for (const ext of unsupportedExtensions) {
		if (lower.endsWith(ext)) {
			return `unsupported file type: ${ext}`;
		}
	}
	return null;
}

/**
 * Validate a batch of file requests against bounds.
 * Returns null when all valid, or an error message.
 */
export function validateFileRequests(paths: readonly string[]): string | null {
	if (paths.length === 0) {
		return "at least one file must be requested";
	}
	if (paths.length > AUTO_REVIEW_MAX_FILE_REQUESTS) {
		return `too many file requests: ${paths.length} (max ${AUTO_REVIEW_MAX_FILE_REQUESTS})`;
	}
	const seen = new Set<string>();
	for (const path of paths) {
		const error = validateRepoRelativePath(path);
		if (error) {
			return error;
		}
		if (seen.has(path)) {
			return `duplicate file request: ${path}`;
		}
		seen.add(path);
	}
	return null;
}

/**
 * Check whether a file size is within bounds.
 */
export function isFileSizeAllowed(sizeBytes: number): boolean {
	return sizeBytes >= 0 && sizeBytes <= AUTO_REVIEW_MAX_FILE_SIZE_BYTES;
}

/**
 * Check whether a total size is within bounds.
 */
export function isTotalSizeAllowed(totalBytes: number): boolean {
	return totalBytes >= 0 && totalBytes <= AUTO_REVIEW_MAX_TOTAL_FILE_SIZE_BYTES;
}
