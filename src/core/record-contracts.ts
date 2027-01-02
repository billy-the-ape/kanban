import { z } from "zod";

/**
 * CLI-01: Stable, read-only query contracts for Kanban project and task records.
 *
 * These contracts are intentionally implementation-agnostic. The retrieval
 * layer may later be backed by improved indexing or RAG, but callers never
 * need to know about those internals. All procedures are strictly read-only:
 * they never register projects, create workspaces, launch/restore sessions,
 * perform Git writes, or mutate task state.
 */

// ---------------------------------------------------------------------------
// Common types
// ---------------------------------------------------------------------------

export const recordProjectStateSchema = z.enum(["active", "completed", "discarded", "unknown"]);
export type RecordProjectState = z.infer<typeof recordProjectStateSchema>;

export const recordTaskStateSchema = z.enum(["backlog", "in_progress", "paused", "review", "done", "trash", "unknown"]);
export type RecordTaskState = z.infer<typeof recordTaskStateSchema>;

export const recordProvenanceSchema = z.object({
	/** Stable source identifier (e.g. workspace index, board.json, session record). */
	source: z.string(),
	/** When this record was last updated (Unix timestamp ms). */
	updatedAt: z.number().nullable(),
	/** Whether this is live authoritative state or a dated persisted record. */
	isLive: z.boolean(),
});
export type RecordProvenance = z.infer<typeof recordProvenanceSchema>;

// ---------------------------------------------------------------------------
// Project records
// ---------------------------------------------------------------------------

export const recordProjectSummaryRequestSchema = z.object({
	projectId: z.string().min(1),
});
export type RecordProjectSummaryRequest = z.infer<typeof recordProjectSummaryRequestSchema>;

export const recordProjectSummarySchema = z.object({
	projectId: z.string(),
	name: z.string(),
	path: z.string(),
	state: recordProjectStateSchema,
	taskCounts: z.object({
		backlog: z.number(),
		in_progress: z.number(),
		paused: z.number(),
		review: z.number(),
		done: z.number(),
		trash: z.number(),
		total: z.number(),
	}),
	/** Compact progress indicators. Null counts mean evidence was unavailable. */
	progress: z.object({
		activeCount: z.number().nullable(),
		blockedCount: z.number().nullable(),
		failedCount: z.number().nullable(),
		needsAttentionCount: z.number().nullable(),
		error: z.string().nullable(),
	}),
	/** Items needing attention (compact list, bounded). Null means evidence was unavailable. */
	attentionItems: z
		.array(
			z.object({
				taskId: z.string(),
				title: z.string().nullable(),
				state: recordTaskStateSchema,
				reason: z.string().nullable(),
			}),
		)
		.max(20)
		.nullable(),
	provenance: recordProvenanceSchema,
	error: z.string().nullable(),
});
export type RecordProjectSummary = z.infer<typeof recordProjectSummarySchema>;

export const recordProjectSummaryResponseSchema = z.object({
	ok: z.boolean(),
	project: recordProjectSummarySchema.nullable(),
	error: z.string().nullable(),
});
export type RecordProjectSummaryResponse = z.infer<typeof recordProjectSummaryResponseSchema>;

export const recordProjectsListResponseSchema = z.object({
	ok: z.boolean(),
	projects: z.array(recordProjectSummarySchema),
	error: z.string().nullable(),
});
export type RecordProjectsListResponse = z.infer<typeof recordProjectsListResponseSchema>;

// ---------------------------------------------------------------------------
// Task records
// ---------------------------------------------------------------------------

export const recordTaskSearchRequestSchema = z.object({
	/** Free-text search across title, prompt, and identifier. */
	query: z.string().optional(),
	/** Filter by project ID. */
	projectId: z.string().optional(),
	/** Filter by task state. */
	state: recordTaskStateSchema.optional(),
	/** Pagination. */
	limit: z.number().int().min(1).max(100).optional(),
	cursor: z.string().optional(),
});
export type RecordTaskSearchRequest = z.infer<typeof recordTaskSearchRequestSchema>;

export const recordTaskListItemSchema = z.object({
	taskId: z.string(),
	projectId: z.string(),
	projectName: z.string(),
	title: z.string().nullable(),
	state: recordTaskStateSchema,
	lastActivityAt: z.number().nullable(),
	provenance: recordProvenanceSchema,
});
export type RecordTaskListItem = z.infer<typeof recordTaskListItemSchema>;

export const recordTaskSearchResponseSchema = z.object({
	ok: z.boolean(),
	tasks: z.array(recordTaskListItemSchema),
	nextCursor: z.string().nullable(),
	total: z.number().nullable(),
	error: z.string().nullable(),
});
export type RecordTaskSearchResponse = z.infer<typeof recordTaskSearchResponseSchema>;

export const recordTaskDetailRequestSchema = z.object({
	taskId: z.string().min(1),
	/** Optional project restriction; without it, all managed projects are searched. */
	projectId: z.string().min(1).optional(),
	/** Include detailed evidence (transcripts, diagnostics sections). Default: compact. */
	includeDetail: z.boolean().optional().default(false),
});
export type RecordTaskDetailRequest = z.infer<typeof recordTaskDetailRequestSchema>;

export const recordTaskDetailSchema = z.object({
	taskId: z.string(),
	projectId: z.string(),
	projectName: z.string(),
	title: z.string().nullable(),
	prompt: z.string(),
	state: recordTaskStateSchema,
	column: z.string(),
	/** Original requirements. */
	requirements: z.object({
		baseRef: z.string(),
		startInPlanMode: z.boolean(),
		autoReviewEnabled: z.boolean(),
		autoReviewMode: z.string(),
		agentId: z.string().nullable(),
		clineSettings: z.record(z.string(), z.string()).nullable(),
	}),
	/** Dependencies. */
	dependencies: z.array(
		z.object({
			dependencyId: z.string(),
			fromTaskId: z.string(),
			toTaskId: z.string(),
			createdAt: z.number(),
		}),
	),
	/** Agent/model configuration. */
	agentConfig: z.object({
		agentId: z.string().nullable(),
		providerId: z.string().nullable(),
		modelId: z.string().nullable(),
		reasoningEffort: z.string().nullable(),
	}),
	/** Session activity (compact). */
	session: z
		.object({
			state: z.string().nullable(),
			agentId: z.string().nullable(),
			pid: z.number().nullable(),
			startedAt: z.number().nullable(),
			updatedAt: z.number().nullable(),
			lastOutputAt: z.number().nullable(),
			active: z.boolean(),
		})
		.nullable(),
	/** Worktree state. Null means the workspace evidence could not be read. */
	worktree: z
		.object({
			path: z.string().nullable(),
			exists: z.boolean(),
			branch: z.string().nullable(),
			headCommit: z.string().nullable(),
			changedFiles: z.number().nullable(),
		})
		.nullable(),
	worktreeError: z.string().nullable(),
	/** Timestamps. */
	timestamps: z.object({
		createdAt: z.number(),
		updatedAt: z.number(),
	}),
	/** Delivery receipts. */
	delivery: z
		.object({
			status: z.string().nullable(),
			receipt: z.record(z.string(), z.unknown()).nullable(),
			error: z.string().nullable(),
		})
		.nullable(),
	/** Review results and verification evidence. */
	review: z
		.object({
			status: z.string().nullable(),
			result: z.record(z.string(), z.unknown()).nullable(),
			verification: z.record(z.string(), z.unknown()).nullable(),
			resultMatchesTree: z.boolean().nullable(),
			warnings: z.array(z.string()),
			error: z.string().nullable(),
		})
		.nullable(),
	/** Linked PRs. */
	pullRequests: z.array(
		z.object({
			url: z.string(),
			provider: z.string(),
			source: z.string(),
			state: z.string().nullable(),
		}),
	),
	provenance: recordProvenanceSchema,
	/** Detailed evidence (only when includeDetail=true). Null means detail was not requested. */
	detail: z
		.object({
			diagnostics: z.record(z.string(), z.unknown()).nullable(),
			diagnosticsError: z.string().nullable(),
			transcriptPreview: z
				.array(
					z.object({
						id: z.string(),
						type: z.string(),
						timestamp: z.number().nullable(),
						preview: z.string(),
					}),
				)
				.nullable(),
			transcriptError: z.string().nullable(),
		})
		.nullable(),
	error: z.string().nullable(),
});
export type RecordTaskDetail = z.infer<typeof recordTaskDetailSchema>;

export const recordTaskDetailResponseSchema = z.object({
	ok: z.boolean(),
	task: recordTaskDetailSchema.nullable(),
	error: z.string().nullable(),
});
export type RecordTaskDetailResponse = z.infer<typeof recordTaskDetailResponseSchema>;

// ---------------------------------------------------------------------------
// Dependency chain progress
// ---------------------------------------------------------------------------

export const recordDependencyProgressRequestSchema = z.object({
	projectId: z.string().min(1),
	/** Explicit task IDs representing a milestone group. Do not infer from titles. */
	taskIds: z.array(z.string().min(1)).optional(),
});
export type RecordDependencyProgressRequest = z.infer<typeof recordDependencyProgressRequestSchema>;

export const recordDependencyProgressSchema = z.object({
	projectId: z.string(),
	/** Progress for explicit task groups. */
	groups: z.array(
		z.object({
			taskIds: z.array(z.string()),
			total: z.number(),
			completed: z.number(),
			inProgress: z.number(),
			blocked: z.number(),
			ready: z.number(),
		}),
	),
	/** Dependency chains with progress. */
	chains: z.array(
		z.object({
			rootTaskId: z.string(),
			tasks: z.array(
				z.object({
					taskId: z.string(),
					state: recordTaskStateSchema,
					dependsOn: z.array(z.string()),
				}),
			),
		}),
	),
	error: z.string().nullable(),
});
export type RecordDependencyProgress = z.infer<typeof recordDependencyProgressSchema>;

export const recordDependencyProgressResponseSchema = z.object({
	ok: z.boolean(),
	progress: recordDependencyProgressSchema.nullable(),
	error: z.string().nullable(),
});
export type RecordDependencyProgressResponse = z.infer<typeof recordDependencyProgressResponseSchema>;

// ---------------------------------------------------------------------------
// Recent activity
// ---------------------------------------------------------------------------

export const recordActivityRequestSchema = z.object({
	projectId: z.string().min(1).optional(),
	taskId: z.string().min(1).optional(),
	limit: z.number().int().min(1).max(100).optional(),
	cursor: z.string().optional(),
});
export type RecordActivityRequest = z.infer<typeof recordActivityRequestSchema>;

export const recordActivityItemSchema = z.object({
	id: z.string(),
	taskId: z.string().nullable(),
	projectId: z.string().nullable(),
	type: z.enum([
		"session_start",
		"session_updated",
		"session_end",
		"task_created",
		"task_moved",
		"delivery",
		"review",
		"pr_linked",
	]),
	timestamp: z.number(),
	description: z.string(),
	source: z.string(),
});
export type RecordActivityItem = z.infer<typeof recordActivityItemSchema>;

export const recordActivityResponseSchema = z.object({
	ok: z.boolean(),
	activities: z.array(recordActivityItemSchema),
	nextCursor: z.string().nullable(),
	error: z.string().nullable(),
});
export type RecordActivityResponse = z.infer<typeof recordActivityResponseSchema>;

// ---------------------------------------------------------------------------
// Diagnostic export (separately authorized)
// ---------------------------------------------------------------------------

export const recordDiagnosticExportRequestSchema = z.object({
	taskId: z.string().min(1),
	/** Explicit authorization flag required for full-fidelity export. */
	authorizeFull: z.literal(true),
});
export type RecordDiagnosticExportRequest = z.infer<typeof recordDiagnosticExportRequestSchema>;

export const recordDiagnosticExportResponseSchema = z.object({
	ok: z.boolean(),
	/** URL to download the full diagnostic bundle. */
	downloadUrl: z.string().nullable(),
	/** Completeness indicator. */
	completeness: z.enum(["complete", "partial", "unavailable"]).nullable(),
	error: z.string().nullable(),
});
export type RecordDiagnosticExportResponse = z.infer<typeof recordDiagnosticExportResponseSchema>;
