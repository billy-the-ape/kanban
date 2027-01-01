// AUTOREV-04: common verdict contract for the local auto-review worker.
//
// Every harness adapter normalizes its native output into this strict schema.
// Kanban (AUTOREV-05) performs strict validation and publication; this module
// only defines the shape. The reviewer recommends a verdict — Kanban
// deterministically enforces submission policy.
import { z } from "zod";

/** Schema version for the common verdict contract. */
export const AUTO_REVIEW_VERDICT_SCHEMA_VERSION = 1 as const;

/**
 * One finding from the reviewer. `severity` drives the no-blocking-issues
 * decision: any `blocking` finding makes `noBlockingIssues` false.
 */
export const autoReviewFindingSchema = z
	.object({
		/** Stable identifier for this finding (e.g. hash or sequential id). */
		id: z.string().min(1),
		/** Severity: blocking findings prevent approval. */
		severity: z.enum(["blocking", "major", "minor", "info"]),
		/** Repository-relative file path this finding anchors to (optional). */
		filePath: z.string().nullable(),
		/** 1-based line number within the file (optional). */
		line: z.number().int().positive().nullable(),
		/** Human-readable description in Markdown. */
		message: z.string().min(1).max(4000),
	})
	.passthrough();
export type AutoReviewFinding = z.infer<typeof autoReviewFindingSchema>;

/** One changed file the reviewer inspected (from the server manifest). */
export const autoReviewChangedFileInspectionSchema = z
	.object({
		filename: z.string().min(1),
		/** Reviewer's note about this file in Markdown. */
		note: z.string().max(2000).nullable(),
	})
	.passthrough();
export type AutoReviewChangedFileInspection = z.infer<typeof autoReviewChangedFileInspectionSchema>;

/** One related file the reviewer requested and Kanban delivered. */
export const autoReviewRelatedFileInspectionSchema = z
	.object({
		filename: z.string().min(1),
		/** Reviewer's note about why this file matters. */
		note: z.string().max(2000).nullable(),
	})
	.passthrough();
export type AutoReviewRelatedFileInspection = z.infer<typeof autoReviewRelatedFileInspectionSchema>;

/** Optional inline anchor on an added line in the actual head diff. */
export const autoReviewInlineAnchorSchema = z
	.object({
		filename: z.string().min(1),
		/** 1-based line number; must be an added line in the head diff. */
		line: z.number().int().positive(),
		/** Inline comment body in Markdown. */
		body: z.string().min(1).max(4000),
	})
	.passthrough();
export type AutoReviewInlineAnchor = z.infer<typeof autoReviewInlineAnchorSchema>;

/**
 * The common verdict contract. Only a FINAL COMPLETED verdict is normalized
 * into this schema — never an intermediate tool-message fragment.
 */
export const autoReviewVerdictSchema = z
	.object({
		schemaVersion: z.literal(AUTO_REVIEW_VERDICT_SCHEMA_VERSION),
		/**
		 * Review state/body: the full Markdown review body. When
		 * `noBlockingIssues` is true and coverage is complete, this is a
		 * clean/advisory summary suitable for a COMMENT review.
		 */
		body: z.string().max(16000),
		/** Explicit decision: true only when the reviewer found no blocking issues. */
		noBlockingIssues: z.boolean(),
		/**
		 * Coverage completeness, as assessed by the REVIEWER. Kanban
		 * independently validates this against the server manifest
		 * (AUTOREV-05); a model-supplied `true` is never trusted alone.
		 */
		coverageComplete: z.boolean(),
		/** Structured findings. */
		findings: z.array(autoReviewFindingSchema).max(100),
		/** Changed files the reviewer inspected (must exist in the server manifest). */
		changedFilesInspected: z.array(autoReviewChangedFileInspectionSchema).max(3000),
		/** Related files the reviewer requested via the file broker. */
		relatedFilesInspected: z.array(autoReviewRelatedFileInspectionSchema).max(100),
		/** Optional inline anchors on added lines in the head diff. */
		inlineAnchors: z.array(autoReviewInlineAnchorSchema).max(100),
	})
	.passthrough();
export type AutoReviewVerdict = z.infer<typeof autoReviewVerdictSchema>;

/**
 * Normalize a raw reviewer output into the common verdict schema.
 * Returns null when the output is not a final completed verdict (e.g.
 * intermediate tool-message fragment, truncated JSON, missing required
 * fields). Callers must treat null as a visible blocker, never a silent
 * approval.
 */
export function normalizeAutoReviewVerdict(raw: unknown): AutoReviewVerdict | null {
	if (typeof raw !== "object" || raw === null) {
		return null;
	}
	const candidate = raw as Record<string, unknown>;
	// Must have the schema version and all required fields; reject anything
	// that looks like an intermediate fragment.
	if (candidate.schemaVersion !== AUTO_REVIEW_VERDICT_SCHEMA_VERSION) {
		return null;
	}
	const parsed = autoReviewVerdictSchema.safeParse(raw);
	if (!parsed.success) {
		return null;
	}
	return parsed.data;
}
