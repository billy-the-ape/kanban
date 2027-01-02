// BE-02: server-owned interrupted-session recovery service.
//
// Runs the recovery pass for every indexed workspace — immediately at startup
// and on a poll — so eligible interrupted task sessions are reconciled with
// zero connected browser clients. Per-workspace single-flight prevents
// overlapping passes from competing to restore the same conversation, and the
// durable per-task records bound retries across service restarts. The pass
// never sends a prompt: it reattaches an existing conversation (paused or
// awaiting review) instead of continuing an interrupted model turn.
import type { RuntimeBoardData, RuntimeTaskSessionSummary } from "../core/api-contract";
import { runSessionRecoveryPass } from "../terminal/session-recovery";

const SESSION_RECOVERY_POLL_INTERVAL_MS = 5_000;

export interface SessionRecoveryWorkspaceRef {
	workspaceId: string;
	workspacePath: string;
}

export interface SessionRecoveryTerminalManager {
	listSummaries: () => RuntimeTaskSessionSummary[];
	hasActiveProcess: (taskId: string) => boolean;
}

export interface ManagedSessionRecoveryWorkspace extends SessionRecoveryWorkspaceRef {
	terminalManager: SessionRecoveryTerminalManager;
}

export interface SessionRecoveryServiceDependencies {
	listManagedWorkspaces: () => Promise<ManagedSessionRecoveryWorkspace[]>;
	loadBoard: (workspace: SessionRecoveryWorkspaceRef) => Promise<RuntimeBoardData>;
	/** Exact-session restore through the guarded runtime API path (no prompt, no new conversation). */
	restoreSession: (
		workspace: SessionRecoveryWorkspaceRef,
		input: { taskId: string; baseRef: string },
	) => Promise<{ ok: boolean; error?: string }>;
	/** Test seam; production probes the original task worktree. */
	taskWorktreeExists?: (workspace: SessionRecoveryWorkspaceRef, taskId: string) => Promise<boolean>;
	/** Test seam; production reads the exact Pi conversation Kanban owns for the task. */
	readPiConversation?: (
		workspace: SessionRecoveryWorkspaceRef,
		scope: { workspaceId: string; taskId: string },
	) => Promise<{ found: boolean }>;
	onStateChanged: (workspace: SessionRecoveryWorkspaceRef) => void;
	warn?: (message: string) => void;
}

export interface SessionRecoveryService {
	start: () => void;
	stop: () => void;
	reconcileWorkspace: (workspaceId: string) => Promise<void>;
	reconcileAll: () => Promise<void>;
}

interface RecoveryWorkspace extends SessionRecoveryWorkspaceRef {
	terminalManager: SessionRecoveryTerminalManager;
	inFlight: Promise<void> | null;
}

export function createSessionRecoveryService(deps: SessionRecoveryServiceDependencies): SessionRecoveryService {
	const workspaces = new Map<string, RecoveryWorkspace>();
	let pollTimer: NodeJS.Timeout | null = null;
	let managedReconcileInFlight: Promise<void> | null = null;
	let stopped = false;

	const ensureWorkspace = (managed: ManagedSessionRecoveryWorkspace): RecoveryWorkspace => {
		let workspace = workspaces.get(managed.workspaceId);
		if (!workspace) {
			workspace = {
				workspaceId: managed.workspaceId,
				workspacePath: managed.workspacePath,
				terminalManager: managed.terminalManager,
				inFlight: null,
			};
			workspaces.set(managed.workspaceId, workspace);
		}
		workspace.workspacePath = managed.workspacePath;
		workspace.terminalManager = managed.terminalManager;
		return workspace;
	};

	const runWorkspaceReconcile = (workspace: RecoveryWorkspace): Promise<void> => {
		if (workspace.inFlight) {
			// Competing triggers (startup, poll, an explicit reconcile) join the
			// in-flight pass instead of restoring the same conversation twice.
			return workspace.inFlight;
		}
		const promise = (async () => {
			if (stopped) {
				return;
			}
			const probeWorktreeExists = deps.taskWorktreeExists;
			const readConversation = deps.readPiConversation;
			await runSessionRecoveryPass({
				workspaceId: workspace.workspaceId,
				workspacePath: workspace.workspacePath,
				loadBoard: () => deps.loadBoard(workspace),
				listTerminalSummaries: () => workspace.terminalManager.listSummaries(),
				hasActiveProcess: (taskId) => workspace.terminalManager.hasActiveProcess(taskId),
				restoreSession: (input) => deps.restoreSession(workspace, input),
				taskWorktreeExists: probeWorktreeExists ? (taskId) => probeWorktreeExists(workspace, taskId) : undefined,
				readPiConversation: readConversation ? (scope) => readConversation(workspace, scope) : undefined,
				onStateUpdated: () => deps.onStateChanged(workspace),
			});
		})()
			.catch((error) => {
				deps.warn?.(
					`Session recovery pass failed for ${workspace.workspaceId}: ${error instanceof Error ? error.message : String(error)}`,
				);
			})
			.finally(() => {
				workspace.inFlight = null;
			});
		workspace.inFlight = promise;
		return promise;
	};

	const reconcileAll = (): Promise<void> => {
		if (managedReconcileInFlight) {
			return managedReconcileInFlight;
		}
		const promise = (async () => {
			if (stopped) {
				return;
			}
			const managed = await deps.listManagedWorkspaces();
			const activeIds = new Set(managed.filter((entry) => entry.workspacePath).map((entry) => entry.workspaceId));
			for (const [workspaceId] of workspaces) {
				if (!activeIds.has(workspaceId)) {
					workspaces.delete(workspaceId);
				}
			}
			await Promise.all(
				managed.map(async (entry) => {
					if (!entry.workspacePath) {
						return;
					}
					await runWorkspaceReconcile(ensureWorkspace(entry));
				}),
			);
		})()
			.catch((error) => {
				deps.warn?.(
					`Session recovery reconciliation failed: ${error instanceof Error ? error.message : String(error)}`,
				);
			})
			.finally(() => {
				managedReconcileInFlight = null;
			});
		managedReconcileInFlight = promise;
		return promise;
	};

	return {
		start: () => {
			if (pollTimer) {
				return;
			}
			stopped = false;
			void reconcileAll();
			pollTimer = setInterval(() => {
				void reconcileAll();
			}, SESSION_RECOVERY_POLL_INTERVAL_MS);
			pollTimer.unref();
		},
		stop: () => {
			stopped = true;
			if (pollTimer) {
				clearInterval(pollTimer);
				pollTimer = null;
			}
			workspaces.clear();
		},
		reconcileWorkspace: async (workspaceId: string) => {
			if (stopped) {
				return;
			}
			const managed = (await deps.listManagedWorkspaces()).find((entry) => entry.workspaceId === workspaceId);
			if (!managed?.workspacePath) {
				workspaces.delete(workspaceId);
				return;
			}
			await runWorkspaceReconcile(ensureWorkspace(managed));
		},
		reconcileAll,
	};
}
