// Test fake for the MCP runtime client boundary. Implements the same
// structural interface as the real tRPC proxy client with an in-memory
// Kanban-like store so protocol tests can exercise complete workflows
// without a live runtime process.

import type {
	RuntimeBoardCard,
	RuntimeBoardDependency,
	RuntimeTaskSessionSummary,
	RuntimeWorkspaceStateResponse,
} from "../../../src/core/api-contract";
import type { RecordTaskState } from "../../../src/core/record-contracts";
import type { McpRuntimeClient, McpRuntimeClientFactory } from "../../../src/mcp/runtime-client";

export interface FakeProject {
	workspaceId: string;
	repoPath: string;
	name: string;
}

interface FakeTask extends RuntimeBoardCard {
	projectId: string;
	column: string;
}

export interface FakeStore {
	projects: Map<string, FakeProject>;
	tasks: Map<string, FakeTask>;
	sessions: Map<string, RuntimeTaskSessionSummary>;
	dependencies: RuntimeBoardDependency[];
	messages: Array<{ taskId: string; text: string; method: string }>;
	nextTaskNumber: number;
	now: number;
}

const COLUMN_IDS = ["backlog", "in_progress", "review", "done", "trash"] as const;

function makeSession(
	taskId: string,
	state: RuntimeTaskSessionSummary["state"],
	agentId: RuntimeTaskSessionSummary["agentId"],
): RuntimeTaskSessionSummary {
	return {
		taskId,
		state,
		agentId,
		workspacePath: null,
		pid: state === "running" ? 4242 : null,
		startedAt: state === "running" ? 1_700_000_000_100 : null,
		updatedAt: 1_700_000_000_100,
		lastOutputAt: null,
		reviewReason: null,
		exitCode: null,
		lastHookAt: null,
		latestHookActivity: null,
	};
}

export function createFakeRuntimeClientFactory(initialProjects: FakeProject[] = []) {
	const store: FakeStore = {
		projects: new Map(initialProjects.map((project) => [project.workspaceId, project])),
		tasks: new Map(),
		sessions: new Map(),
		dependencies: [],
		messages: [],
		nextTaskNumber: 1,
		now: 1_700_000_000_000,
	};

	function defaultProjectId(workspaceId: string | null): string {
		const id = workspaceId ?? initialProjects[0]?.workspaceId ?? "ws-1";
		if (!store.projects.has(id)) {
			store.projects.set(id, { workspaceId: id, repoPath: `/repos/${id}`, name: id });
		}
		return id;
	}

	function projectTasks(projectId: string): FakeTask[] {
		return [...store.tasks.values()].filter((task) => task.projectId === projectId);
	}

	function taskState(task: FakeTask): RecordTaskState {
		if (task.column === "done" || task.column === "trash" || task.column === "review") return task.column;
		const session = store.sessions.get(task.id);
		if (session?.state === "paused") return "paused";
		if (task.column === "in_progress") return "in_progress";
		return "backlog";
	}

	function boardState(projectId: string): RuntimeWorkspaceStateResponse {
		const project = store.projects.get(projectId);
		const tasks = projectTasks(projectId);
		const sessions: Record<string, RuntimeTaskSessionSummary> = {};
		for (const task of tasks) {
			const session = store.sessions.get(task.id);
			if (session) sessions[task.id] = session;
		}
		return {
			repoPath: project?.repoPath ?? `/repos/${projectId}`,
			statePath: `/state/${projectId}`,
			git: { currentBranch: "main", defaultBranch: "main", branches: ["main"] },
			board: {
				columns: COLUMN_IDS.map((id) => ({
					id,
					title: id,
					cards: tasks.filter((task) => task.column === id).map((task) => ({ ...task })),
				})),
				dependencies: store.dependencies.filter((dep) => store.tasks.get(dep.fromTaskId)?.projectId === projectId),
			},
			sessions,
			revision: 1,
		};
	}

	function createClient(workspaceId: string | null): McpRuntimeClient {
		const projectId = defaultProjectId(workspaceId);

		function findTask(taskId: string): FakeTask | null {
			const task = store.tasks.get(taskId);
			if (!task || task.projectId !== projectId) return null;
			return task;
		}

		const api: McpRuntimeClient = {
			workspace: {
				getState: { query: async () => boardState(projectId) },
			},
			records: {
				listProjects: {
					query: async () => ({
						ok: true as const,
						projects: [...store.projects.values()].map((project) => {
							const tasks = projectTasks(project.workspaceId);
							const count = (column: string) => tasks.filter((task) => task.column === column).length;
							return {
								projectId: project.workspaceId,
								name: project.name,
								path: project.repoPath,
								state: "active" as const,
								taskCounts: {
									backlog: count("backlog"),
									in_progress: count("in_progress"),
									paused: tasks.filter((task) => taskState(task) === "paused").length,
									review: count("review"),
									done: count("done"),
									trash: count("trash"),
									total: tasks.length,
								},
								progress: {
									activeCount: count("in_progress"),
									blockedCount: 0,
									failedCount: 0,
									needsAttentionCount: 0,
									error: null,
								},
								attentionItems: [],
								provenance: { source: "fake-store", updatedAt: store.now, isLive: true },
								error: null,
							};
						}),
						error: null,
					}),
				},
				getProjectSummary: {
					query: async (input) => {
						if (!store.projects.has(input.projectId)) {
							return { ok: false as const, project: null, error: `Unknown project "${input.projectId}".` };
						}
						const listed = await api.records.listProjects.query();
						return {
							ok: true as const,
							project: listed.projects.find((entry) => entry.projectId === input.projectId) ?? null,
							error: null,
						};
					},
				},
				searchTasks: {
					query: async (input) => {
						const query = input.query?.toLowerCase();
						const tasks = [...store.tasks.values()]
							.filter((task) => !input.projectId || task.projectId === input.projectId)
							.filter((task) => !input.state || taskState(task) === input.state)
							.filter((task) => {
								if (!query) return true;
								return (
									task.id.toLowerCase().includes(query) ||
									(task.title ?? "").toLowerCase().includes(query) ||
									task.prompt.toLowerCase().includes(query)
								);
							})
							.sort((a, b) => b.updatedAt - a.updatedAt);
						const offset = input.cursor ? Number(input.cursor) : 0;
						const limit = input.limit ?? 20;
						const page = tasks.slice(offset, offset + limit);
						return {
							ok: true as const,
							tasks: page.map((task) => ({
								taskId: task.id,
								projectId: task.projectId,
								projectName: store.projects.get(task.projectId)?.name ?? task.projectId,
								title: task.title ?? null,
								state: taskState(task),
								lastActivityAt: task.updatedAt,
								provenance: { source: "fake-store", updatedAt: task.updatedAt, isLive: true },
							})),
							nextCursor: offset + limit < tasks.length ? String(offset + limit) : null,
							total: tasks.length,
							error: null,
						};
					},
				},
				getTaskDetail: {
					query: async (input) => {
						const task = [...store.tasks.values()].find(
							(candidate) =>
								candidate.id === input.taskId && (!input.projectId || candidate.projectId === input.projectId),
						);
						if (!task) return { ok: true as const, task: null, error: null };
						const session = store.sessions.get(task.id) ?? null;
						return {
							ok: true as const,
							task: {
								taskId: task.id,
								projectId: task.projectId,
								projectName: store.projects.get(task.projectId)?.name ?? task.projectId,
								title: task.title ?? null,
								prompt: task.prompt,
								state: taskState(task),
								column: task.column,
								requirements: {
									baseRef: task.baseRef,
									startInPlanMode: task.startInPlanMode,
									autoReviewEnabled: task.autoReviewEnabled === true,
									autoReviewMode: task.autoReviewMode ?? "commit",
									agentId: task.agentId ?? null,
									clineSettings: task.clineSettings ?? null,
								},
								dependencies: store.dependencies
									.filter((dep) => dep.fromTaskId === task.id || dep.toTaskId === task.id)
									.map((dep) => ({
										dependencyId: dep.id,
										fromTaskId: dep.fromTaskId,
										toTaskId: dep.toTaskId,
										createdAt: dep.createdAt,
									})),
								agentConfig: {
									agentId: task.agentId ?? null,
									providerId: task.clineSettings?.providerId ?? null,
									modelId: task.clineSettings?.modelId ?? null,
									reasoningEffort: task.clineSettings?.reasoningEffort ?? null,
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
								worktreeError: null,
								timestamps: { createdAt: task.createdAt, updatedAt: task.updatedAt },
								delivery: null,
								review: null,
								pullRequests: (task.pullRequests ?? []).map((pr) => ({
									url: pr.url,
									provider: pr.provider,
									source: pr.source,
									state: null,
								})),
								provenance: { source: "fake-store", updatedAt: task.updatedAt, isLive: true },
								detail: input.includeDetail
									? {
											diagnostics: null,
											diagnosticsError: null,
											transcriptPreview: null,
											transcriptError: null,
										}
									: null,
								error: null,
							},
							error: null,
						};
					},
				},
				getDependencyProgress: {
					query: async (input) => {
						if (!store.projects.has(input.projectId)) {
							return { ok: false as const, progress: null, error: `Unknown project "${input.projectId}".` };
						}
						const tasks = (input.taskIds ?? [])
							.map((id) => store.tasks.get(id))
							.filter((task): task is FakeTask => task !== undefined && task.projectId === input.projectId);
						const groups =
							tasks.length > 0
								? [
										{
											taskIds: tasks.map((task) => task.id),
											total: tasks.length,
											completed: tasks.filter((task) => task.column === "done").length,
											inProgress: tasks.filter((task) => task.column === "in_progress").length,
											blocked: 0,
											ready: tasks.filter((task) => task.column === "backlog").length,
										},
									]
								: [];
						return {
							ok: true as const,
							progress: { projectId: input.projectId, groups, chains: [], error: null },
							error: null,
						};
					},
				},
				getRecentActivity: {
					query: async (input) => {
						const tasks = [...store.tasks.values()]
							.filter((task) => !input.projectId || task.projectId === input.projectId)
							.filter((task) => !input.taskId || task.id === input.taskId)
							.sort((a, b) => b.updatedAt - a.updatedAt);
						const offset = input.cursor ? Number(input.cursor) : 0;
						const limit = input.limit ?? 20;
						const page = tasks.slice(offset, offset + limit);
						return {
							ok: true as const,
							activities: page.map((task) => ({
								id: `${task.projectId}:${task.id}:task_created:${task.createdAt}`,
								taskId: task.id,
								projectId: task.projectId,
								type: "task_created" as const,
								timestamp: task.createdAt,
								description: `Task created: ${task.id}`,
								source: "fake-store",
							})),
							nextCursor: offset + limit < tasks.length ? String(offset + limit) : null,
							error: null,
						};
					},
				},
			},
			tasks: {
				create: {
					mutate: async (input) => {
						const id = `task-${store.nextTaskNumber++}`;
						const task: FakeTask = {
							id,
							projectId,
							column: "backlog",
							title: input.title ?? input.prompt,
							prompt: input.prompt,
							startInPlanMode: input.startInPlanMode ?? false,
							autoReviewEnabled: input.autoReviewEnabled,
							autoReviewMode: input.autoReviewMode,
							agentId: input.agentId,
							clineSettings: input.clineSettings,
							baseRef: input.baseRef ?? "main",
							createdAt: store.now,
							updatedAt: store.now,
						};
						store.tasks.set(id, task);
						return { ok: true as const, task: { ...task }, error: undefined };
					},
				},
				createAndStart: {
					mutate: async (input) => {
						const created = await api.tasks.create.mutate(input);
						if (!created.ok || !created.task) {
							return { ok: false as const, task: null, summary: null, error: created.error };
						}
						const started = await api.tasks.start.mutate({ taskId: created.task.id });
						const current = store.tasks.get(created.task.id) ?? created.task;
						return {
							ok: started.ok,
							task: { ...current },
							summary: started.summary ?? null,
							error: started.error,
						};
					},
				},
				update: {
					mutate: async (input) => {
						const task = findTask(input.taskId);
						if (!task) {
							return {
								ok: true as const,
								updated: false,
								task: null,
								error: `Task "${input.taskId}" not found.`,
							};
						}
						task.title = input.title ?? task.title;
						task.prompt = input.prompt;
						task.baseRef = input.baseRef ?? task.baseRef;
						task.startInPlanMode = input.startInPlanMode ?? task.startInPlanMode;
						task.autoReviewEnabled = input.autoReviewEnabled ?? task.autoReviewEnabled;
						task.autoReviewMode = input.autoReviewMode ?? task.autoReviewMode;
						if (input.agentId !== undefined) task.agentId = input.agentId ?? undefined;
						if (input.clineSettings !== undefined) task.clineSettings = input.clineSettings ?? undefined;
						task.updatedAt = store.now;
						return { ok: true as const, updated: true, task: { ...task }, error: undefined };
					},
				},
				linkDependency: {
					mutate: async (input) => {
						const from = findTask(input.taskId);
						const to = findTask(input.linkedTaskId);
						if (!from || !to) {
							return {
								ok: true as const,
								added: false,
								dependency: null,
								reason: "missing_task" as const,
								error: undefined,
							};
						}
						const dependency: RuntimeBoardDependency = {
							id: `dep-${store.dependencies.length + 1}`,
							fromTaskId: from.id,
							toTaskId: to.id,
							createdAt: store.now,
						};
						store.dependencies.push(dependency);
						return { ok: true as const, added: true, dependency, reason: null, error: undefined };
					},
				},
				unlinkDependency: {
					mutate: async (input) => {
						const index = store.dependencies.findIndex((dep) => dep.id === input.dependencyId);
						if (index < 0) return { ok: true as const, removed: false, error: undefined };
						store.dependencies.splice(index, 1);
						return { ok: true as const, removed: true, error: undefined };
					},
				},
				start: {
					mutate: async (input) => {
						const task = findTask(input.taskId);
						if (!task) {
							return {
								ok: false as const,
								task: null,
								summary: null,
								error: `Task "${input.taskId}" not found.`,
							};
						}
						task.column = "in_progress";
						task.updatedAt = store.now;
						const session = makeSession(task.id, "running", task.agentId ?? "pi");
						store.sessions.set(task.id, session);
						return { ok: true as const, task: { ...task }, summary: session, error: undefined };
					},
				},
				pause: {
					mutate: async (input) => {
						const session = store.sessions.get(input.taskId);
						if (!session)
							return { ok: false as const, summary: null, error: `No session for task "${input.taskId}".` };
						const paused = { ...session, state: "paused" as const, pid: null, updatedAt: store.now };
						store.sessions.set(input.taskId, paused);
						return { ok: true as const, summary: paused, error: undefined };
					},
				},
				resume: {
					mutate: async (input) => api.tasks.start.mutate(input),
				},
				returnToBacklog: {
					mutate: async (input) => {
						const task = findTask(input.taskId);
						if (!task) return { ok: false as const, error: `Task "${input.taskId}" not found.` };
						task.column = "backlog";
						store.sessions.delete(task.id);
						return { ok: true as const, error: undefined };
					},
				},
				complete: {
					mutate: async (input) => {
						const task = findTask(input.taskId);
						if (!task) {
							return {
								ok: false as const,
								moved: false,
								readyTaskIds: [],
								error: `Task "${input.taskId}" not found.`,
							};
						}
						task.column = "done";
						task.updatedAt = store.now;
						store.sessions.delete(task.id);
						return { ok: true as const, moved: true, readyTaskIds: [], error: undefined };
					},
				},
				discard: {
					mutate: async (input) => {
						const task = findTask(input.taskId);
						if (!task) {
							return {
								ok: false as const,
								moved: false,
								cleanup: null,
								error: `Task "${input.taskId}" not found.`,
							};
						}
						task.column = "trash";
						store.sessions.delete(task.id);
						return { ok: true as const, moved: true, cleanup: null, error: undefined };
					},
				},
				delete: {
					mutate: async (input) => {
						const task = findTask(input.taskId);
						if (!task) {
							return {
								ok: false as const,
								deleted: false,
								cleanup: null,
								error: `Task "${input.taskId}" not found.`,
							};
						}
						store.tasks.delete(task.id);
						store.sessions.delete(task.id);
						return { ok: true as const, deleted: true, cleanup: null, error: undefined };
					},
				},
			},
			runtime: {
				getConfig: { query: async () => ({ selectedAgentId: "pi" as const }) },
				taskLaunchRecoveryStatus: {
					query: async (input) => {
						const task = [...store.tasks.values()].find((candidate) => candidate.id === input.taskId);
						if (!task) {
							return {
								ok: false as const,
								taskId: input.taskId,
								recoverable: false,
								neverLaunched: false,
								agentId: null,
								prompt: "",
								reason: `Task "${input.taskId}" not found.`,
								settingsError: null,
								launchFailure: null,
								error: undefined,
							};
						}
						const session = store.sessions.get(task.id);
						const recoverable =
							task.column === "backlog" || session?.state === "paused" || session?.state === "interrupted";
						return {
							ok: true as const,
							taskId: task.id,
							recoverable,
							neverLaunched: session === undefined,
							agentId: task.agentId ?? "pi",
							prompt: task.prompt,
							reason: recoverable ? null : `Task is in ${task.column}; recovery is not applicable.`,
							settingsError: null,
							launchFailure: null,
							error: undefined,
						};
					},
				},
				sendTaskSessionInput: {
					mutate: async (input) => {
						store.messages.push({ taskId: input.taskId, text: input.text, method: "terminal-paste" });
						return { ok: true as const, summary: store.sessions.get(input.taskId) ?? null, error: undefined };
					},
				},
				sendTaskChatMessage: {
					mutate: async (input) => {
						store.messages.push({ taskId: input.taskId, text: input.text, method: "cline-chat" });
						return { ok: true as const, summary: store.sessions.get(input.taskId) ?? null, error: undefined };
					},
				},
			},
		};
		return api;
	}

	return {
		store,
		factory: ((workspaceId: string | null) => createClient(workspaceId)) as McpRuntimeClientFactory,
	};
}
