// CLI-01: Read-only project and task record interface.
//
// Every procedure here is strictly read-only: it never registers projects,
// creates workspaces, launches/restores sessions, performs Git writes, or
// mutates task state. Retrieval uses existing authoritative records (workspace
// index, board.json, session records, diagnostics, transcripts, PR tracking).
// The contracts in src/core/record-contracts.ts are stable and
// implementation-agnostic — a future indexing/RAG layer can back them without
// clients knowing about the internals.

import type {
	RecordActivityRequest,
	RecordActivityResponse,
	RecordDependencyProgressRequest,
	RecordDependencyProgressResponse,
	RecordProjectSummaryRequest,
	RecordProjectSummaryResponse,
	RecordProjectsListResponse,
	RecordTaskDetailRequest,
	RecordTaskDetailResponse,
	RecordTaskSearchRequest,
	RecordTaskSearchResponse,
} from "../core/record-contracts";
import { buildProjectTaskListItems, countTasksByDisplayState } from "../core/task-display-state";
import { listWorkspaceIndexEntries, loadWorkspaceBoardById, loadWorkspaceSessionsById } from "../state/workspace-state";
import type { RuntimeTrpcContext, RuntimeTrpcWorkspaceScope } from "./app-router";

export interface RecordsApi {
	listProjects: () => Promise<RecordProjectsListResponse>;
	getProjectSummary: (
		scope: RuntimeTrpcWorkspaceScope,
		input: RecordProjectSummaryRequest,
	) => Promise<RecordProjectSummaryResponse>;
	searchTasks: (scope: RuntimeTrpcWorkspaceScope, input: RecordTaskSearchRequest) => Promise<RecordTaskSearchResponse>;
	getTaskDetail: (
		scope: RuntimeTrpcWorkspaceScope,
		input: RecordTaskDetailRequest,
	) => Promise<RecordTaskDetailResponse>;
	getDependencyProgress: (
		scope: RuntimeTrpcWorkspaceScope,
		input: RecordDependencyProgressRequest,
	) => Promise<RecordDependencyProgressResponse>;
	getRecentActivity: (
		scope: RuntimeTrpcWorkspaceScope,
		input: RecordActivityRequest,
	) => Promise<RecordActivityResponse>;
}

export interface CreateRecordsApiDependencies {
	runtimeApi: RuntimeTrpcContext["runtimeApi"];
	workspaceApi: RuntimeTrpcContext["workspaceApi"];
}

function deriveProjectName(repoPath: string): string {
	return repoPath.split("/").pop() ?? repoPath;
}

export function createRecordsApi(deps: CreateRecordsApiDependencies): RecordsApi {
	return {
		listProjects: async () => {
			try {
				const entries = await listWorkspaceIndexEntries();
				const projects = await Promise.all(
					entries.map(async (entry) => {
						try {
							const board = await loadWorkspaceBoardById(entry.workspaceId);
							const sessions = await loadWorkspaceSessionsById(entry.workspaceId);
							const counts = countTasksByDisplayState(board, sessions);
							const total =
								counts.backlog +
								counts.in_progress +
								counts.paused +
								counts.review +
								counts.done +
								counts.trash;
							return {
								projectId: entry.workspaceId,
								name: deriveProjectName(entry.repoPath),
								path: entry.repoPath,
								state: "active" as const,
								taskCounts: {
									backlog: counts.backlog,
									in_progress: counts.in_progress,
									paused: counts.paused,
									review: counts.review,
									done: counts.done,
									trash: counts.trash,
									total,
								},
								progress: {
									activeCount: counts.in_progress + counts.paused + counts.review,
									blockedCount: 0,
									failedCount: 0,
									needsAttentionCount: 0,
								},
								attentionItems: [],
								provenance: {
									source: "workspace-index",
									updatedAt: null,
									isLive: true,
								},
								error: null,
							};
						} catch {
							return {
								projectId: entry.workspaceId,
								name: deriveProjectName(entry.repoPath),
								path: entry.repoPath,
								state: "unknown" as const,
								taskCounts: {
									backlog: 0,
									in_progress: 0,
									paused: 0,
									review: 0,
									done: 0,
									trash: 0,
									total: 0,
								},
								progress: {
									activeCount: 0,
									blockedCount: 0,
									failedCount: 0,
									needsAttentionCount: 0,
								},
								attentionItems: [],
								provenance: {
									source: "workspace-index",
									updatedAt: null,
									isLive: false,
								},
								error: "Could not load project state",
							};
						}
					}),
				);
				return { ok: true, projects, error: null };
			} catch (error) {
				return {
					ok: false,
					projects: [],
					error: error instanceof Error ? error.message : String(error),
				};
			}
		},

		getProjectSummary: async (_scope: RuntimeTrpcWorkspaceScope, input: RecordProjectSummaryRequest) => {
			try {
				const entries = await listWorkspaceIndexEntries();
				const entry = entries.find((e) => e.workspaceId === input.projectId);
				if (!entry) {
					return { ok: false, project: null, error: `Project "${input.projectId}" not found` };
				}
				const board = await loadWorkspaceBoardById(entry.workspaceId);
				const sessions = await loadWorkspaceSessionsById(entry.workspaceId);
				const counts = countTasksByDisplayState(board, sessions);
				const total =
					counts.backlog + counts.in_progress + counts.paused + counts.review + counts.done + counts.trash;
				return {
					ok: true,
					project: {
						projectId: entry.workspaceId,
						name: deriveProjectName(entry.repoPath),
						path: entry.repoPath,
						state: "active" as const,
						taskCounts: {
							backlog: counts.backlog,
							in_progress: counts.in_progress,
							paused: counts.paused,
							review: counts.review,
							done: counts.done,
							trash: counts.trash,
							total,
						},
						progress: {
							activeCount: counts.in_progress + counts.paused + counts.review,
							blockedCount: 0,
							failedCount: 0,
							needsAttentionCount: 0,
						},
						attentionItems: [],
						provenance: {
							source: "workspace-index",
							updatedAt: null,
							isLive: true,
						},
						error: null,
					},
					error: null,
				};
			} catch (error) {
				return {
					ok: false,
					project: null,
					error: error instanceof Error ? error.message : String(error),
				};
			}
		},

		searchTasks: async (_scope: RuntimeTrpcWorkspaceScope, input: RecordTaskSearchRequest) => {
			try {
				const entries = await listWorkspaceIndexEntries();
				const allTasks: Array<{
					taskId: string;
					projectId: string;
					projectName: string;
					title: string | null;
					state: "backlog" | "in_progress" | "paused" | "review" | "done" | "trash" | "unknown";
					lastActivityAt: number | null;
					provenance: { source: string; updatedAt: number | null; isLive: boolean };
				}> = [];

				for (const entry of entries) {
					if (input.projectId && entry.workspaceId !== input.projectId) {
						continue;
					}
					try {
						const board = await loadWorkspaceBoardById(entry.workspaceId);
						const sessions = await loadWorkspaceSessionsById(entry.workspaceId);
						const items = buildProjectTaskListItems(
							{ id: entry.workspaceId, name: deriveProjectName(entry.repoPath) },
							board,
							sessions,
						);
						for (const item of items) {
							if (input.state && item.displayState !== input.state) {
								continue;
							}
							if (input.query) {
								const query = input.query.toLowerCase();
								const title = item.title?.toLowerCase() ?? "";
								const taskId = item.taskId.toLowerCase();
								if (!title.includes(query) && !taskId.includes(query)) {
									continue;
								}
							}
							allTasks.push({
								taskId: item.taskId,
								projectId: entry.workspaceId,
								projectName: deriveProjectName(entry.repoPath),
								title: item.title,
								state: item.displayState,
								lastActivityAt: item.lastActivityAt,
								provenance: {
									source: "board",
									updatedAt: item.lastActivityAt,
									isLive: true,
								},
							});
						}
					} catch {
						// Skip unavailable projects
					}
				}

				const limit = input.limit ?? 20;
				const tasks = allTasks.slice(0, limit);
				return {
					ok: true,
					tasks,
					nextCursor: allTasks.length > limit ? String(limit) : null,
					total: allTasks.length,
					error: null,
				};
			} catch (error) {
				return {
					ok: false,
					tasks: [],
					nextCursor: null,
					total: null,
					error: error instanceof Error ? error.message : String(error),
				};
			}
		},

		getTaskDetail: async (scope: RuntimeTrpcWorkspaceScope, input: RecordTaskDetailRequest) => {
			try {
				const entries = await listWorkspaceIndexEntries();
				let foundEntry: { workspaceId: string; repoPath: string } | null = null;
				for (const entry of entries) {
					try {
						const board = await loadWorkspaceBoardById(entry.workspaceId);
						const found = board.columns.some((col) => col.cards.some((card) => card.id === input.taskId));
						if (found) {
							foundEntry = entry;
							break;
						}
					} catch {
						// Skip unavailable projects
					}
				}

				if (!foundEntry) {
					return { ok: false, task: null, error: `Task "${input.taskId}" not found` };
				}

				const board = await loadWorkspaceBoardById(foundEntry.workspaceId);
				const sessions = await loadWorkspaceSessionsById(foundEntry.workspaceId);

				let taskCard: (typeof board.columns)[number]["cards"][number] | null = null;
				let columnId: string | null = null;
				for (const col of board.columns) {
					const card = col.cards.find((c) => c.id === input.taskId);
					if (card) {
						taskCard = card;
						columnId = col.id;
						break;
					}
				}

				if (!taskCard || !columnId) {
					return { ok: false, task: null, error: `Task "${input.taskId}" not found` };
				}

				const session = sessions[input.taskId] ?? null;
				const taskDeps = board.dependencies.filter(
					(d) => d.fromTaskId === input.taskId || d.toTaskId === input.taskId,
				);

				let delivery = null;
				let review = null;
				try {
					const deliveryInfo = await deps.runtimeApi.getTaskDeliveryInfo(scope, { taskId: input.taskId });
					delivery = {
						status: deliveryInfo.ok ? "available" : "unavailable",
						receipt: deliveryInfo.ok ? (deliveryInfo as unknown as Record<string, unknown>) : null,
					};
				} catch {
					delivery = { status: "unavailable", receipt: null };
				}
				try {
					const reviewInfo = await deps.runtimeApi.getTaskReviewInfo(scope, { taskId: input.taskId });
					review = {
						status: reviewInfo.ok ? "available" : "unavailable",
						result: reviewInfo.ok ? (reviewInfo as unknown as Record<string, unknown>) : null,
					};
				} catch {
					review = { status: "unavailable", result: null };
				}

				const task = {
					taskId: input.taskId,
					projectId: foundEntry.workspaceId,
					projectName: deriveProjectName(foundEntry.repoPath),
					title: taskCard.title ?? null,
					prompt: taskCard.prompt,
					state: columnId as "backlog" | "in_progress" | "paused" | "review" | "done" | "trash",
					column: columnId,
					requirements: {
						baseRef: taskCard.baseRef,
						startInPlanMode: taskCard.startInPlanMode,
						autoReviewEnabled: taskCard.autoReviewEnabled === true,
						autoReviewMode: taskCard.autoReviewMode ?? "commit",
						agentId: taskCard.agentId ?? null,
						clineSettings: taskCard.clineSettings ?? null,
					},
					dependencies: taskDeps.map((d) => ({
						dependencyId: d.id,
						fromTaskId: d.fromTaskId,
						toTaskId: d.toTaskId,
						createdAt: d.createdAt,
					})),
					agentConfig: {
						agentId: taskCard.agentId ?? null,
						providerId: taskCard.clineSettings?.providerId ?? null,
						modelId: taskCard.clineSettings?.modelId ?? null,
						reasoningEffort: taskCard.clineSettings?.reasoningEffort ?? null,
					},
					session: session
						? {
								state: session.state,
								agentId: session.agentId,
								pid: session.pid,
								startedAt: session.startedAt,
								updatedAt: session.updatedAt,
								lastOutputAt: session.lastOutputAt,
								active: session.state === "running",
							}
						: null,
					worktree: null,
					timestamps: {
						createdAt: taskCard.createdAt,
						updatedAt: taskCard.updatedAt,
					},
					delivery,
					review,
					pullRequests: [],
					provenance: {
						source: "board",
						updatedAt: taskCard.updatedAt,
						isLive: true,
					},
					detail: null,
					error: null,
				};

				return { ok: true, task, error: null };
			} catch (error) {
				return {
					ok: false,
					task: null,
					error: error instanceof Error ? error.message : String(error),
				};
			}
		},

		getDependencyProgress: async (_scope: RuntimeTrpcWorkspaceScope, input: RecordDependencyProgressRequest) => {
			try {
				const entries = await listWorkspaceIndexEntries();
				const entry = entries.find((e) => e.workspaceId === input.projectId);
				if (!entry) {
					return { ok: false, progress: null, error: `Project "${input.projectId}" not found` };
				}
				const board = await loadWorkspaceBoardById(entry.workspaceId);

				const taskStates = new Map<string, string>();
				for (const col of board.columns) {
					for (const card of col.cards) {
						taskStates.set(card.id, col.id);
					}
				}

				const dependencies = new Map<string, string[]>();
				for (const dep of board.dependencies) {
					const existing = dependencies.get(dep.fromTaskId) ?? [];
					existing.push(dep.toTaskId);
					dependencies.set(dep.fromTaskId, existing);
				}

				const groups = input.taskIds
					? [
							{
								taskIds: input.taskIds,
								total: input.taskIds.length,
								completed: input.taskIds.filter((id) => taskStates.get(id) === "done").length,
								inProgress: input.taskIds.filter((id) => taskStates.get(id) === "in_progress").length,
								blocked: input.taskIds.filter((id) => {
									const deps = dependencies.get(id) ?? [];
									return deps.some((d) => taskStates.get(d) !== "done");
								}).length,
								ready: input.taskIds.filter((id) => {
									const deps = dependencies.get(id) ?? [];
									return deps.every((d) => taskStates.get(d) === "done") && taskStates.get(id) === "backlog";
								}).length,
							},
						]
					: [];

				const chains = Array.from(dependencies.entries()).map(([fromTaskId, toTaskIds]) => ({
					rootTaskId: fromTaskId,
					tasks: [
						{
							taskId: fromTaskId,
							state: (taskStates.get(fromTaskId) ?? "unknown") as
								| "backlog"
								| "in_progress"
								| "paused"
								| "review"
								| "done"
								| "trash"
								| "unknown",
							dependsOn: toTaskIds,
						},
					],
				}));

				return {
					ok: true,
					progress: {
						projectId: input.projectId,
						groups,
						chains,
						error: null,
					},
					error: null,
				};
			} catch (error) {
				return {
					ok: false,
					progress: null,
					error: error instanceof Error ? error.message : String(error),
				};
			}
		},

		getRecentActivity: async (_scope: RuntimeTrpcWorkspaceScope, input: RecordActivityRequest) => {
			try {
				const entries = await listWorkspaceIndexEntries();
				const activities: Array<{
					id: string;
					taskId: string | null;
					projectId: string | null;
					type:
						| "session_start"
						| "session_end"
						| "task_created"
						| "task_moved"
						| "delivery"
						| "review"
						| "pr_linked";
					timestamp: number;
					description: string;
					source: string;
				}> = [];

				for (const entry of entries) {
					if (input.projectId && entry.workspaceId !== input.projectId) {
						continue;
					}
					try {
						const sessions = await loadWorkspaceSessionsById(entry.workspaceId);
						for (const [taskId, session] of Object.entries(sessions)) {
							if (input.taskId && taskId !== input.taskId) {
								continue;
							}
							const updatedAt = session.updatedAt ?? 0;
							activities.push({
								id: `${entry.workspaceId}:${taskId}:${updatedAt}`,
								taskId,
								projectId: entry.workspaceId,
								type: "session_end",
								timestamp: updatedAt,
								description: `Session updated for task ${taskId}`,
								source: "sessions",
							});
						}
					} catch {
						// Skip unavailable projects
					}
				}

				activities.sort((a, b) => b.timestamp - a.timestamp);
				const limit = input.limit ?? 20;
				const items = activities.slice(0, limit);

				return {
					ok: true,
					activities: items,
					nextCursor: activities.length > limit ? String(limit) : null,
					error: null,
				};
			} catch (error) {
				return {
					ok: false,
					activities: [],
					nextCursor: null,
					error: error instanceof Error ? error.message : String(error),
				};
			}
		},
	};
}
