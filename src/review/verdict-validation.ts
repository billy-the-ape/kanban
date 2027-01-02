// AUTOREV-05: strict validation of normalized auto-review verdicts.
//
// Validates the final verdict before ANY write to GitHub:
//   - repository-relative paths and safe normalization (reject absolute,
//     traversal, and paths outside the repository);
//   - inline comments only on added lines in the actual exact-head diff;
//   - bounded body/comment sizes and counts;
//   - valid final completed verdict (not an intermediate tool-message fragment);
//   - explicit no-blocking-issues decision and review-coverage completeness;
//   - changed-file and related-file inspection arrays with notes preserved;
//   - no unresolved truncation, missing context, schema/path/anchor failure,
//     worker failure, or head change when approval is being considered.
//
// Any validation or coverage failure produces a safe `blocked` /
// `needs_attention` diagnostic and NEVER a partial or misleading approval.

import { validateRepoRelativePath } from "./path-validation";
import type { AutoReviewVerdict } from "./verdict-schema";

/** Maximum body size (characters) for the rendered review. */
export const AUTO_REVIEW_MAX_BODY_LENGTH = 16000;

/** Maximum number of inline anchors. */
export const AUTO_REVIEW_MAX_INLINE_ANCHORS = 100;

/** Maximum number of findings. */
export const AUTO_REVIEW_MAX_FINDINGS = 100;

/** Maximum number of changed-file inspections. */
export const AUTO_REVIEW_MAX_CHANGED_FILES = 3000;

/** Maximum number of related-file inspections. */
export const AUTO_REVIEW_MAX_RELATED_FILES = 100;

/** Maximum length of a single finding or anchor message. */
export const AUTO_REVIEW_MAX_MESSAGE_LENGTH = 4000;

/** Maximum length of a single file inspection note. */
export const AUTO_REVIEW_MAX_NOTE_LENGTH = 2000;

/** Result of validating a verdict for publication. */
export interface VerdictValidationResult {
	/** True when the verdict is safe to render and publish. */
	valid: boolean;
	/** Validation errors (when invalid). */
	errors: string[];
	/** True when the verdict explicitly says there are no blocking issues. */
	noBlockingIssues: boolean;
	/** True when coverage is complete (server-validated). */
	coverageComplete: boolean;
	/** The validated verdict (when valid). */
	verdict: AutoReviewVerdict | null;
}

/** One changed-file manifest entry from the server (exact-head evidence). */
export interface ServerManifestFile {
	filename: string;
	previousFilename: string | null;
	status: string;
	additions: number;
	deletions: number;
	hasPatch: boolean;
	baseSideRequired: boolean;
}

/** One added line in the exact-head diff (for anchor validation). */
export interface AddedLine {
	filename: string;
	/** 1-based line number in the head-side file. */
	line: number;
}

/**
 * Parse the unified diff text and extract all added-line positions.
 * Returns a set of "filename:line" keys for O(n) lookup.
 */
export function extractAddedLines(diffText: string): Set<string> {
	const added = new Set<string>();
	let currentFile: string | null = null;
	let newLineNumber = 0;

	for (const line of diffText.split("\n")) {
		// diff --git a/file b/file
		const diffMatch = /^diff --git a\/(.+?) b\/(.+?)$/.exec(line);
		if (diffMatch) {
			currentFile = diffMatch[2] ?? null;
			newLineNumber = 0;
			continue;
		}
		// @@ -oldStart,oldCount +newStart,newCount @@
		const hunkMatch = /^@@ -\d+(?:,\d+)? \+(\d+)(?:,\d+)? @@/.exec(line);
		if (hunkMatch) {
			newLineNumber = Number(hunkMatch[1]);
			continue;
		}
		if (currentFile === null) {
			continue;
		}
		// Added line: starts with +
		if (line.startsWith("+") && !line.startsWith("+++")) {
			added.add(`${currentFile}:${newLineNumber}`);
			newLineNumber += 1;
			continue;
		}
		// Context line: starts with space
		if (line.startsWith(" ")) {
			newLineNumber += 1;
		}
		// Removed line: starts with - (does not advance new line number)
		// File header lines (---/+++) are skipped above
	}
	return added;
}

/**
 * Validate a normalized verdict against the server manifest and diff.
 * Returns a detailed result with errors, coverage status, and the verdict.
 *
 * @param verdict - The normalized verdict from the reviewer.
 * @param manifestFiles - Server manifest of changed files at the exact head.
 * @param diffText - The exact-head unified diff text.
 * @param headSha - The exact head SHA under review.
 */
export function validateAutoReviewVerdict(
	verdict: AutoReviewVerdict,
	manifestFiles: readonly ServerManifestFile[],
	diffText: string,
	headSha: string,
): VerdictValidationResult {
	const errors: string[] = [];
	if (headSha.length === 0) {
		errors.push("head SHA is required for validation");
	}

	// 1. Bounded body size
	if (verdict.body.length > AUTO_REVIEW_MAX_BODY_LENGTH) {
		errors.push(`review body exceeds maximum length (${verdict.body.length} > ${AUTO_REVIEW_MAX_BODY_LENGTH})`);
	}

	// 2. Bounded findings
	if (verdict.findings.length > AUTO_REVIEW_MAX_FINDINGS) {
		errors.push(`too many findings: ${verdict.findings.length} (max ${AUTO_REVIEW_MAX_FINDINGS})`);
	}

	// 3. Validate each finding
	for (const finding of verdict.findings) {
		if (finding.message.length > AUTO_REVIEW_MAX_MESSAGE_LENGTH) {
			errors.push(`finding ${finding.id} message exceeds maximum length`);
		}
		if (finding.filePath !== null) {
			const pathError = validateRepoRelativePath(finding.filePath);
			if (pathError) {
				errors.push(`finding ${finding.id} has invalid file path: ${pathError}`);
			}
			// The file must be in the manifest
			const inManifest = manifestFiles.some(
				(f) => f.filename === finding.filePath || f.previousFilename === finding.filePath,
			);
			if (!inManifest) {
				errors.push(`finding ${finding.id} references file not in manifest: ${finding.filePath}`);
			}
		}
	}

	// 4. Bounded changed-file inspections
	if (verdict.changedFilesInspected.length > AUTO_REVIEW_MAX_CHANGED_FILES) {
		errors.push(
			`too many changed-file inspections: ${verdict.changedFilesInspected.length} (max ${AUTO_REVIEW_MAX_CHANGED_FILES})`,
		);
	}
	for (const inspection of verdict.changedFilesInspected) {
		const pathError = validateRepoRelativePath(inspection.filename);
		if (pathError) {
			errors.push(`changed-file inspection has invalid path: ${pathError}`);
		}
		if (inspection.note !== null && inspection.note.length > AUTO_REVIEW_MAX_NOTE_LENGTH) {
			errors.push(`changed-file inspection note for ${inspection.filename} exceeds maximum length`);
		}
		// Must be in the manifest
		const inManifest = manifestFiles.some(
			(f) => f.filename === inspection.filename || f.previousFilename === inspection.filename,
		);
		if (!inManifest) {
			errors.push(`changed-file inspection references file not in manifest: ${inspection.filename}`);
		}
	}

	// 5. Bounded related-file inspections
	if (verdict.relatedFilesInspected.length > AUTO_REVIEW_MAX_RELATED_FILES) {
		errors.push(
			`too many related-file inspections: ${verdict.relatedFilesInspected.length} (max ${AUTO_REVIEW_MAX_RELATED_FILES})`,
		);
	}
	for (const inspection of verdict.relatedFilesInspected) {
		const pathError = validateRepoRelativePath(inspection.filename);
		if (pathError) {
			errors.push(`related-file inspection has invalid path: ${pathError}`);
		}
		if (inspection.note !== null && inspection.note.length > AUTO_REVIEW_MAX_NOTE_LENGTH) {
			errors.push(`related-file inspection note for ${inspection.filename} exceeds maximum length`);
		}
	}

	// 6. Bounded inline anchors and validate against actual added lines
	if (verdict.inlineAnchors.length > AUTO_REVIEW_MAX_INLINE_ANCHORS) {
		errors.push(`too many inline anchors: ${verdict.inlineAnchors.length} (max ${AUTO_REVIEW_MAX_INLINE_ANCHORS})`);
	}
	const addedLines = extractAddedLines(diffText);
	for (const anchor of verdict.inlineAnchors) {
		const pathError = validateRepoRelativePath(anchor.filename);
		if (pathError) {
			errors.push(`inline anchor has invalid path: ${pathError}`);
			continue;
		}
		if (anchor.body.length > AUTO_REVIEW_MAX_MESSAGE_LENGTH) {
			errors.push(`inline anchor body for ${anchor.filename}:${anchor.line} exceeds maximum length`);
		}
		// The anchor must reference an added line in the actual diff
		const key = `${anchor.filename}:${anchor.line}`;
		if (!addedLines.has(key)) {
			errors.push(`inline anchor ${key} does not reference an added line in the head diff`);
		}
		// The file must be in the manifest
		const inManifest = manifestFiles.some((f) => f.filename === anchor.filename);
		if (!inManifest) {
			errors.push(`inline anchor references file not in manifest: ${anchor.filename}`);
		}
	}

	// 7. Coverage validation against the server manifest
	// Every manifest file must be covered by either changedFilesInspected
	// or the diff evidence. A file without a patch (binary/oversized) is
	// flagged as incomplete.
	const coveredFiles = new Set<string>();
	for (const inspection of verdict.changedFilesInspected) {
		coveredFiles.add(inspection.filename);
	}
	const missingCoverage: string[] = [];
	const incompleteFiles: string[] = [];
	for (const file of manifestFiles) {
		if (!coveredFiles.has(file.filename) && !coveredFiles.has(file.previousFilename ?? "")) {
			missingCoverage.push(file.filename);
		}
		if (file.hasPatch === false) {
			incompleteFiles.push(file.filename);
		}
	}

	// 8. Consistency: blocking findings vs noBlockingIssues
	const hasBlockingFindings = verdict.findings.some((f) => f.severity === "blocking");
	if (hasBlockingFindings && verdict.noBlockingIssues) {
		errors.push("verdict claims noBlockingIssues but has blocking findings");
	}
	if (!hasBlockingFindings && !verdict.noBlockingIssues && verdict.findings.length === 0) {
		// No findings but noBlockingIssues is false — this is a valid
		// advisory review with findings in the body. Not an error.
	}

	// 9. Coverage completeness: if any manifest file lacks a patch, coverage
	// cannot be considered complete for approval.
	const coverageComplete = missingCoverage.length === 0 && incompleteFiles.length === 0;
	if (!coverageComplete && verdict.coverageComplete) {
		errors.push(
			`verdict claims coverageComplete but server manifest shows missing/incomplete files: ${[...missingCoverage, ...incompleteFiles].join(", ")}`,
		);
	}

	const valid = errors.length === 0;
	return {
		valid,
		errors,
		noBlockingIssues: verdict.noBlockingIssues && !hasBlockingFindings,
		coverageComplete,
		verdict: valid ? verdict : null,
	};
}

/**
 * Quick check: is this verdict eligible for APPROVED submission?
 * Returns true only when ALL approval conditions hold.
 */
export function isEligibleForApproval(
	validation: VerdictValidationResult,
	options: {
		canApprove: boolean;
		reviewerLogin: string;
		prAuthorLogin: string;
		headSha: string;
		currentHeadSha: string;
	},
): { eligible: boolean; reason: string | null } {
	if (!options.canApprove) {
		return { eligible: false, reason: "approval_disabled" };
	}
	if (!validation.valid) {
		return { eligible: false, reason: `validation_failed: ${validation.errors.join("; ")}` };
	}
	if (!validation.noBlockingIssues) {
		return { eligible: false, reason: "blocking_findings_present" };
	}
	if (!validation.coverageComplete) {
		return { eligible: false, reason: "coverage_incomplete" };
	}
	if (options.reviewerLogin === options.prAuthorLogin) {
		return { eligible: false, reason: "self_approval_forbidden" };
	}
	if (options.reviewerLogin === "") {
		return { eligible: false, reason: "reviewer_identity_unknown" };
	}
	if (options.headSha !== options.currentHeadSha) {
		return { eligible: false, reason: "head_changed" };
	}
	return { eligible: true, reason: null };
}
