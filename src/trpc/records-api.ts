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
	RuntimeBoardCard,
	RuntimeBoardData,
	RuntimeProjectTaskListItem,
	RuntimeTaskPhaseSummary,
	RuntimeTaskSessionSummary,
	RuntimeTranscriptEntry,
} from "../core/api-contract";
import type {
	RecordActivityItem,
	RecordActivityRequest,
	RecordActivityResponse,
	RecordDependencyProgressRequest,
	RecordDependencyProgressResponse,
	RecordProjectSummary,
	RecordProjectSummaryRequest,
	RecordProjectSummaryResponse,
	RecordProjectsListResponse,
	RecordTaskDetail,
	RecordTaskDetailRequest,
	RecordTaskDetailResponse,
	RecordTaskSearchRequest,
	RecordTaskSearchResponse,
} from "../core/record-contracts";
import {
	buildProjectTaskListItems,
	compareProjectTaskListItems,
	countTasksByDisplayState,
	isLiveTaskSessionState,
	resolveTaskDisplayState,
} from "../core/task-display-state";
import {
	listWorkspaceIndexEntries,
	loadWorkspaceBoardById,
	type RuntimeWorkspaceIndexEntry,
} from "../state/workspace-state";
import type { RuntimeTrpcContext, RuntimeTrpcWorkspaceScope } from "./app-router";

export interface RecordsApi {
	listProjects: () => Promise<RecordProjectsListResponse>;
	getProjectSummary: (input: RecordProjectSummaryRequest) => Promise<RecordProjectSummaryResponse>;
	searchTasks: (input: RecordTaskSearchRequest) => Promise<RecordTaskSearchResponse>;
	getTaskDetail: (input: RecordTaskDetailRequest) => Promise<RecordTaskDetailResponse>;
	getDependencyProgress: (input: RecordDependencyProgressRequest) => Promise<RecordDependencyProgressResponse>;
	getRecentActivity: (input: RecordActivityRequest) => Promise<RecordActivityResponse>;
}

export interface CreateRecordsApiDependencies {
	runtimeApi: RuntimeTrpcContext["runtimeApi"];
	workspaceApi: RuntimeTrpcContext["workspaceApi"];
	resolveSessions: (scope: RuntimeTrpcWorkspaceScope) => Promise<Record<string, RuntimeTaskSessionSummary>>;
}

interface ProjectSnapshot {
	entry: RuntimeWorkspaceIndexEntry;
	board: RuntimeBoardData;
	sessions: Record<string, RuntimeTaskSessionSummary>;
	items: RuntimeProjectTaskListItem[];
	cards: Map<string, RuntimeBoardCard>;
}

function toErrorMessage(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
}

function deriveProjectName(repoPath: string): string {
	return repoPath.split("/").pop() ?? repoPath;
}

function scopeForEntry(entry: RuntimeWorkspaceIndexEntry): RuntimeTrpcWorkspaceScope {
	return { workspaceId: entry.workspaceId, workspacePath: entry.repoPath };
}

function parseOffsetCursor(cursor: string | undefined): number {
	if (cursor === undefined) {
		return 0;
	}
	if (!/^(0|[1-9]\d*)$/.test(cursor)) {
		throw new Error("Invalid cursor. Expected a non-negative integer offset.");
	}
	const offset = Number(cursor);
	if (!Number.isSafeInteger(offset)) {
		throw new Error("Invalid cursor. Expected a safe integer offset.");
	}
	return offset;
}

function paginate<T>(items: readonly T[], offset: number, limit: number): { items: T[]; nextCursor: string | null } {
	const pageItems = items.slice(offset, offset + limit);
	const nextOffset = offset + pageItems.length;
	return {
		items: pageItems,
		nextCursor: nextOffset < items.length ? String(nextOffset) : null,
	};
}

async function loadProjectSnapshot(
	entry: RuntimeWorkspaceIndexEntry,
	resolveSessions: (scope: RuntimeTrpcWorkspaceScope) => Promise<Record<string, RuntimeTaskSessionSummary>>,
): Promise<ProjectSnapshot> {
	const [board, sessions] = await Promise.all([
		loadWorkspaceBoardById(entry.workspaceId),
		resolveSessions(scopeForEntry(entry)),
	]);
	const items = buildProjectTaskListItems(
		{ id: entry.workspaceId, name: deriveProjectName(entry.repoPath) },
		board,
		sessions,
	);
	const cards = new Map<string, RuntimeBoardCard>();
	for (const column of board.columns) {
		for (const card of column.cards) {
			cards.set(card.id, card);
		}
	}
	return { entry, board, sessions, items, cards };
}

async function collectTaskPhases(
	runtimeApi: RuntimeTrpcContext["runtimeApi"],
	scope: RuntimeTrpcWorkspaceScope,
	taskIds: readonly string[],
): Promise<Record<string, RuntimeTaskPhaseSummary>> {
	const phases: Record<string, RuntimeTaskPhaseSummary> = {};
	for (let start = 0; start < taskIds.length; start += 500) {
		const response = await runtimeApi.getTaskPhases(scope, { taskIds: taskIds.slice(start, start + 500) });
		if (!response.ok) {
			throw new Error(response.error ?? "Task phase evidence could not be read.");
		}
		Object.assign(phases, response.phases);
	}
	return phases;
}

function unavailableProjectSummary(entry: RuntimeWorkspaceIndexEntry, error: string): RecordProjectSummary {
	return {
		projectId: entry.workspaceId,
		name: deriveProjectName(entry.repoPath),
		path: entry.repoPath,
		state: "unknown",
		taskCounts: { backlog: 0, in_progress: 0, paused: 0, review: 0, done: 0, trash: 0, total: 0 },
		progress: { activeCount: null, blockedCount: null, failedCount: null, needsAttentionCount: null, error },
		attentionItems: null,
		provenance: { source: "workspace-index", updatedAt: null, isLive: false },
		error,
	};
}

function transcriptPreviewText(entry: RuntimeTranscriptEntry): string {
	const raw = entry.text ?? entry.toolInput ?? entry.toolOutput ?? entry.toolName ?? entry.kind;
	const singleLine = raw.replace(/\s+/g, " ").trim();
	const maximumLength = 500;
	return singleLine.length > maximumLength ? `${singleLine.slice(0, maximumLength)}...` : singleLine;
}

export function createRecordsApi(deps: CreateRecordsApiDependencies): RecordsApi {
	async function buildProjectSummary(entry: RuntimeWorkspaceIndexEntry): Promise<RecordProjectSummary> {
		const snapshot = await loadProjectSnapshot(entry, deps.resolveSessions);
		const counts = countTasksByDisplayState(snapshot.board, snapshot.sessions);
		const total = counts.backlog + counts.in_progress + counts.paused + counts.review + counts.done + counts.trash;
		const scope = scopeForEntry(entry);
		const failedTaskIds = new Set(
			Object.values(snapshot.sessions)
				.filter((session) => session.state === "failed")
				.map((session) => session.taskId),
		);

		let phases: Record<string, RuntimeTaskPhaseSummary> = {};
		let phaseError: string | null = null;
		try {
			phases = await collectTaskPhases(
				deps.runtimeApi,
				scope,
				snapshot.items.map((item) => item.taskId),
			);
		} catch (error) {
			phaseError = toErrorMessage(error);
		}

		const attentionTaskIds = new Set(failedTaskIds);
		if (phaseError === null) {
			for (const item of snapshot.items) {
				if (phases[item.taskId]?.needsAttention) {
					attentionTaskIds.add(item.taskId);
				}
			}
		}
		const attentionItems =
			phaseError === null
				? snapshot.items
						.filter((item) => attentionTaskIds.has(item.taskId))
						.slice(0, 20)
						.map((item) => ({
							taskId: item.taskId,
							title: item.title,
							state: item.displayState,
							reason:
								phases[item.taskId]?.blockedReason ??
								(failedTaskIds.has(item.taskId) ? "Session state is failed" : null),
						}))
				: null;
		const blockedCount =
			phaseError === null
				? snapshot.items.filter((item) => phases[item.taskId]?.blockedReason != null).length
				: null;
		const needsAttentionCount = phaseError === null ? attentionTaskIds.size : null;
		const progressError = phaseError === null ? null : `Phase evidence unavailable: ${phaseError}`;

		return {
			projectId: entry.workspaceId,
			name: deriveProjectName(entry.repoPath),
			path: entry.repoPath,
			state: "active",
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
				blockedCount,
				failedCount: failedTaskIds.size,
				needsAttentionCount,
				error: progressError,
			},
			attentionItems,
			provenance: { source: "workspace-index", updatedAt: null, isLive: true },
			error: progressError,
		};
	}

	return {
		listProjects: async () => {
			try {
				const entries = await listWorkspaceIndexEntries();
				const projects = await Promise.all(
					entries.map(async (entry) => {
						try {
							return await buildProjectSummary(entry);
						} catch (error) {
							return unavailableProjectSummary(entry, toErrorMessage(error));
						}
					}),
				);
				return { ok: true, projects, error: null };
			} catch (error) {
				return { ok: false, projects: [], error: toErrorMessage(error) };
			}
		},

		getProjectSummary: async (input) => {
			try {
				const entries = await listWorkspaceIndexEntries();
				const entry = entries.find((candidate) => candidate.workspaceId === input.projectId);
				if (!entry) {
					return { ok: false, project: null, error: `Project "${input.projectId}" not found` };
				}
				return { ok: true, project: await buildProjectSummary(entry), error: null };
			} catch (error) {
				return { ok: false, project: null, error: toErrorMessage(error) };
			}
		},

		searchTasks: async (input) => {
			try {
				const offset = parseOffsetCursor(input.cursor);
				const limit = input.limit ?? 20;
				const query = input.query?.trim().toLowerCase();
				const entries = await listWorkspaceIndexEntries();
				const searchable: Array<{ item: RuntimeProjectTaskListItem; prompt: string; projectName: string }> = [];

				for (const entry of entries) {
					if (input.projectId && entry.workspaceId !== input.projectId) {
						continue;
					}
					try {
						const snapshot = await loadProjectSnapshot(entry, deps.resolveSessions);
						const projectName = deriveProjectName(entry.repoPath);
						for (const item of snapshot.items) {
							if (input.state && item.displayState !== input.state) {
								continue;
							}
							if (query) {
								const prompt = snapshot.cards.get(item.taskId)?.prompt ?? "";
								const candidates = [item.title, item.taskId, prompt, projectName];
								if (!candidates.some((candidate) => candidate.toLowerCase().includes(query))) {
									continue;
								}
							}
							searchable.push({ item, prompt: snapshot.cards.get(item.taskId)?.prompt ?? "", projectName });
						}
					} catch {
						// An unavailable project is omitted; other projects remain searchable.
					}
				}

				searchable.sort((left, right) => compareProjectTaskListItems(left.item, right.item));
				const page = paginate(searchable, offset, limit);
				const tasks = page.items.map(({ item }) => ({
					taskId: item.taskId,
					projectId: item.projectId,
					projectName: item.projectName,
					title: item.title,
					state: item.displayState,
					lastActivityAt: item.lastActivityAt,
					provenance: { source: "board", updatedAt: item.lastActivityAt, isLive: true },
				}));
				return { ok: true, tasks, nextCursor: page.nextCursor, total: searchable.length, error: null };
			} catch (error) {
				return { ok: false, tasks: [], nextCursor: null, total: null, error: toErrorMessage(error) };
			}
		},

		getTaskDetail: async (input) => {
			try {
				const entries = await listWorkspaceIndexEntries();
				let found: ProjectSnapshot | null = null;
				const unavailableProjectIds: string[] = [];
				for (const entry of entries) {
					if (input.projectId && entry.workspaceId !== input.projectId) {
						continue;
					}
					try {
						const snapshot = await loadProjectSnapshot(entry, deps.resolveSessions);
						if (snapshot.cards.has(input.taskId)) {
							found = snapshot;
							break;
						}
					} catch {
						unavailableProjectIds.push(entry.workspaceId);
					}
				}
				if (!found) {
					const unavailable =
						unavailableProjectIds.length > 0 ? ` Unavailable projects: ${unavailableProjectIds.join(", ")}.` : "";
					return { ok: false, task: null, error: `Task "${input.taskId}" not found.${unavailable}` };
				}

				const taskCard = found.cards.get(input.taskId);
				if (!taskCard) {
					return { ok: false, task: null, error: `Task "${input.taskId}" not found.` };
				}
				let columnId: RuntimeBoardData["columns"][number]["id"] | null = null;
				for (const column of found.board.columns) {
					if (column.cards.some((card) => card.id === input.taskId)) {
						columnId = column.id;
						break;
					}
				}
				if (!columnId) {
					return { ok: false, task: null, error: `Task "${input.taskId}" has no board column.` };
				}

				const scope = scopeForEntry(found.entry);
				const session = found.sessions[input.taskId] ?? null;
				const taskDependencies = found.board.dependencies.filter(
					(dependency) => dependency.fromTaskId === input.taskId || dependency.toTaskId === input.taskId,
				);

				let delivery: RecordTaskDetail["delivery"] = null;
				try {
					const info = await deps.runtimeApi.getTaskDeliveryInfo(scope, { taskId: input.taskId });
					delivery = {
						status: info.ok ? (info.receipt ? "recorded" : "none") : "unavailable",
						receipt: info.receipt,
						error: info.error,
					};
				} catch (error) {
					delivery = { status: "unavailable", receipt: null, error: toErrorMessage(error) };
				}

				let review: RecordTaskDetail["review"] = null;
				try {
					const info = await deps.runtimeApi.getTaskReviewInfo(scope, { taskId: input.taskId });
					review = {
						status: info.ok ? (info.status ?? "none") : "unavailable",
						result: info.result,
						verification: info.verification,
						resultMatchesTree: info.resultMatchesTree,
						warnings: info.warnings,
						error: info.error,
					};
				} catch (error) {
					review = {
						status: "unavailable",
						result: null,
						verification: null,
						resultMatchesTree: null,
						warnings: [],
						error: toErrorMessage(error),
					};
				}

				let worktree: RecordTaskDetail["worktree"] = null;
				let worktreeError: string | null = null;
				try {
					const [context, gitSummary] = await Promise.all([
						deps.workspaceApi.loadTaskContext(scope, { taskId: input.taskId, baseRef: taskCard.baseRef }),
						deps.workspaceApi.loadGitSummary(scope, { taskId: input.taskId, baseRef: taskCard.baseRef }),
					]);
					worktree = {
						path: context.path,
						exists: context.exists,
						branch: context.branch,
						headCommit: context.headCommit,
						changedFiles: gitSummary.ok ? gitSummary.summary.changedFiles : null,
					};
					if (!gitSummary.ok) {
						worktreeError = gitSummary.error ?? "Changed-file evidence is unavailable.";
					}
				} catch (error) {
					worktreeError = toErrorMessage(error);
				}

				let detail: RecordTaskDetail["detail"] = null;
				if (input.includeDetail) {
					let diagnostics: Record<string, unknown> | null = null;
					let diagnosticsError: string | null = null;
					try {
						const info = await deps.runtimeApi.getTaskDiagnostics(scope, { taskId: input.taskId });
						if (info.ok) {
							diagnostics = {
								phase: info.phase,
								lastSuccessfulPhase: info.lastSuccessfulPhase,
								needsAttention: info.needsAttention,
								blockedReason: info.blockedReason,
								branch: info.branch,
								commit: info.commit,
								baseRef: info.baseRef,
								workspace: info.workspace,
								preservedWork: { status: info.preservedWork.status },
								session: { active: info.session.active },
								error: info.error,
							};
						} else {
							diagnosticsError = info.error;
						}
					} catch (error) {
						diagnosticsError = toErrorMessage(error);
					}

					let transcriptPreview: Array<{
						id: string;
						type: string;
						timestamp: number | null;
						preview: string;
					}> | null = null;
					let transcriptError: string | null = null;
					try {
						const info = await deps.runtimeApi.getTaskTranscript(scope, { taskId: input.taskId, limit: 20 });
						if (info.ok) {
							transcriptPreview = info.entries.map((entry) => ({
								id: entry.id,
								type: entry.kind,
								timestamp: entry.ts,
								preview: transcriptPreviewText(entry),
							}));
						} else {
							transcriptError = info.error ?? info.message ?? "Transcript evidence is unavailable.";
						}
					} catch (error) {
						transcriptError = toErrorMessage(error);
					}
					detail = { diagnostics, diagnosticsError, transcriptPreview, transcriptError };
				}

				const task: RecordTaskDetail = {
					taskId: input.taskId,
					projectId: found.entry.workspaceId,
					projectName: deriveProjectName(found.entry.repoPath),
					title: taskCard.title ?? null,
					prompt: taskCard.prompt,
					state: resolveTaskDisplayState(columnId, session),
					column: columnId,
					requirements: {
						baseRef: taskCard.baseRef,
						startInPlanMode: taskCard.startInPlanMode,
						autoReviewEnabled: taskCard.autoReviewEnabled === true,
						autoReviewMode: taskCard.autoReviewMode ?? "commit",
						agentId: taskCard.agentId ?? null,
						clineSettings: taskCard.clineSettings ?? null,
					},
					dependencies: taskDependencies.map((dependency) => ({
						dependencyId: dependency.id,
						fromTaskId: dependency.fromTaskId,
						toTaskId: dependency.toTaskId,
						createdAt: dependency.createdAt,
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
								active: isLiveTaskSessionState(session.state),
							}
						: null,
					worktree,
					worktreeError,
					timestamps: { createdAt: taskCard.createdAt, updatedAt: taskCard.updatedAt },
					delivery,
					review,
					pullRequests: (taskCard.pullRequests ?? []).map((pullRequest) => ({
						url: pullRequest.url,
						provider: pullRequest.provider,
						source: pullRequest.source,
						state: pullRequest.state ?? null,
					})),
					provenance: { source: "board", updatedAt: taskCard.updatedAt, isLive: true },
					detail,
					error: null,
				};
				return { ok: true, task, error: null };
			} catch (error) {
				return { ok: false, task: null, error: toErrorMessage(error) };
			}
		},

		getDependencyProgress: async (input) => {
			try {
				const entries = await listWorkspaceIndexEntries();
				const entry = entries.find((candidate) => candidate.workspaceId === input.projectId);
				if (!entry) {
					return { ok: false, progress: null, error: `Project "${input.projectId}" not found` };
				}
				const snapshot = await loadProjectSnapshot(entry, deps.resolveSessions);
				const taskStates = new Map<string, RecordTaskDetail["state"]>();
				for (const column of snapshot.board.columns) {
					for (const card of column.cards) {
						taskStates.set(card.id, resolveTaskDisplayState(column.id, snapshot.sessions[card.id] ?? null));
					}
				}

				const dependencies = new Map<string, string[]>();
				for (const dependency of snapshot.board.dependencies) {
					const existing = dependencies.get(dependency.fromTaskId) ?? [];
					existing.push(dependency.toTaskId);
					dependencies.set(dependency.fromTaskId, existing);
				}

				const groups = input.taskIds
					? [
							{
								taskIds: input.taskIds,
								total: input.taskIds.length,
								completed: input.taskIds.filter((taskId) => taskStates.get(taskId) === "done").length,
								inProgress: input.taskIds.filter((taskId) => taskStates.get(taskId) === "in_progress").length,
								blocked: input.taskIds.filter((taskId) => {
									const prerequisites = dependencies.get(taskId) ?? [];
									return prerequisites.some((prerequisite) => taskStates.get(prerequisite) !== "done");
								}).length,
								ready: input.taskIds.filter((taskId) => {
									const prerequisites = dependencies.get(taskId) ?? [];
									return (
										prerequisites.every((prerequisite) => taskStates.get(prerequisite) === "done") &&
										taskStates.get(taskId) === "backlog"
									);
								}).length,
							},
						]
					: [];

				const chains = Array.from(dependencies.entries()).map(([rootTaskId, prerequisiteTaskIds]) => ({
					rootTaskId,
					tasks: [
						{
							taskId: rootTaskId,
							state: taskStates.get(rootTaskId) ?? "unknown",
							dependsOn: prerequisiteTaskIds,
						},
					],
				}));

				return {
					ok: true,
					progress: { projectId: input.projectId, groups, chains, error: null },
					error: null,
				};
			} catch (error) {
				return { ok: false, progress: null, error: toErrorMessage(error) };
			}
		},

		getRecentActivity: async (input) => {
			try {
				const offset = parseOffsetCursor(input.cursor);
				const limit = input.limit ?? 20;
				const entries = await listWorkspaceIndexEntries();
				const activities: RecordActivityItem[] = [];

				for (const entry of entries) {
					if (input.projectId && entry.workspaceId !== input.projectId) {
						continue;
					}
					try {
						const snapshot = await loadProjectSnapshot(entry, deps.resolveSessions);
						for (const column of snapshot.board.columns) {
							for (const card of column.cards) {
								if (input.taskId && card.id !== input.taskId) {
									continue;
								}
								activities.push({
									id: `${entry.workspaceId}:${card.id}:task_created:${card.createdAt}`,
									taskId: card.id,
									projectId: entry.workspaceId,
									type: "task_created",
									timestamp: card.createdAt,
									description: `Task created: ${card.title ?? card.id}`,
									source: "board",
								});
							}
						}
						for (const [taskId, session] of Object.entries(snapshot.sessions)) {
							if (input.taskId && taskId !== input.taskId) {
								continue;
							}
							if (session.startedAt !== null) {
								activities.push({
									id: `${entry.workspaceId}:${taskId}:session_start:${session.startedAt}`,
									taskId,
									projectId: entry.workspaceId,
									type: "session_start",
									timestamp: session.startedAt,
									description: `Session started for task ${taskId}`,
									source: "sessions",
								});
							}
							activities.push({
								id: `${entry.workspaceId}:${taskId}:session_updated:${session.updatedAt}`,
								taskId,
								projectId: entry.workspaceId,
								type: "session_updated",
								timestamp: session.updatedAt,
								description: `Session record updated for task ${taskId} (${session.state})`,
								source: "sessions",
							});
						}
					} catch {
						// An unavailable project is omitted; activity from other projects is still returned.
					}
				}

				activities.sort((left, right) => right.timestamp - left.timestamp || left.id.localeCompare(right.id));
				const page = paginate(activities, offset, limit);
				return { ok: true, activities: page.items, nextCursor: page.nextCursor, error: null };
			} catch (error) {
				return { ok: false, activities: [], nextCursor: null, error: toErrorMessage(error) };
			}
		},
	};
}
