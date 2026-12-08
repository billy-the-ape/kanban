// Manages the synthetic home agent session lifecycle for the sidebar.
// It keeps one in-memory session identity stable per workspace while the app
// stays open and rotates it only when the selected agent configuration
// meaningfully changes, or when the user asks for a brand-new session.

import { createHomeAgentSessionId, isHomeAgentSessionIdForWorkspace } from "@runtime-home-agent-session";
import type { Dispatch, SetStateAction } from "react";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";

import { notifyError } from "@/components/app-toaster";
import { getRuntimeClineProviderSettings, isNativeClineAgentSelected } from "@/runtime/native-agent";
import { estimateTaskSessionGeometry } from "@/runtime/task-session-geometry";
import { getRuntimeTrpcClient } from "@/runtime/trpc-client";
import type { RuntimeConfigResponse, RuntimeGitRepositoryInfo, RuntimeTaskSessionSummary } from "@/runtime/types";

type HomeAgentPanelMode = "chat" | "terminal";

interface HomeAgentDescriptor {
	panelMode: HomeAgentPanelMode;
	descriptorKey: string;
	taskId: string;
}

interface UseHomeAgentSessionInput {
	currentProjectId: string | null;
	runtimeProjectConfig: RuntimeConfigResponse | null;
	workspaceGit: RuntimeGitRepositoryInfo | null;
	clineSessionContextVersion: number;
	sessionSummaries: Record<string, RuntimeTaskSessionSummary>;
	setSessionSummaries: Dispatch<SetStateAction<Record<string, RuntimeTaskSessionSummary>>>;
	upsertSessionSummary: (summary: RuntimeTaskSessionSummary) => void;
}

interface UseHomeAgentSessionResult {
	panelMode: HomeAgentPanelMode | null;
	taskId: string | null;
	/** True while a new-session reset is in flight, so the action can show progress and ignore repeat clicks. */
	isResetting: boolean;
	/**
	 * Discard the current home session and start over from scratch. Past
	 * conversations are not kept: sessions are not tracked and cannot be
	 * returned to once a new one starts.
	 */
	resetSession: () => Promise<void>;
}

interface HomeAgentSessionIdentity {
	workspaceId: string;
	taskId: string;
}

interface HomeAgentWorkspaceDescriptor {
	descriptorKey: string;
	panelMode: HomeAgentPanelMode;
	taskId: string;
}

/**
 * One in-flight terminal launch. The request id keeps a late response from
 * being applied to a superseded launch, and `settled` lets a new-session reset
 * wait for a launch it would otherwise race with.
 */
interface PendingHomeAgentStart {
	requestId: number;
	settled: Promise<void>;
}

function buildClineDescriptor(config: RuntimeConfigResponse): string {
	const clineProviderSettings = getRuntimeClineProviderSettings(config);
	return JSON.stringify({
		agentId: config.selectedAgentId,
		providerId: clineProviderSettings.providerId ?? clineProviderSettings.oauthProvider ?? "",
		modelId: clineProviderSettings.modelId ?? "",
		baseUrl: clineProviderSettings.baseUrl ?? "",
		reasoningEffort: clineProviderSettings.reasoningEffort ?? null,
	});
}

function buildTerminalDescriptor(config: RuntimeConfigResponse): string {
	return JSON.stringify({
		agentId: config.selectedAgentId,
		command: config.effectiveCommand ?? "",
	});
}

function resolveHomeAgentBaseRef(workspaceGit: RuntimeGitRepositoryInfo | null): string {
	return workspaceGit?.currentBranch ?? workspaceGit?.defaultBranch ?? "HEAD";
}

function pruneWorkspaceHomeAgentSessions(
	setSessionSummaries: Dispatch<SetStateAction<Record<string, RuntimeTaskSessionSummary>>>,
	workspaceId: string,
	keepTaskId: string | null,
): void {
	setSessionSummaries((currentSessions) => {
		let didChange = false;
		const nextSessions: Record<string, RuntimeTaskSessionSummary> = {};

		for (const [taskId, summary] of Object.entries(currentSessions)) {
			if (isHomeAgentSessionIdForWorkspace(taskId, workspaceId) && taskId !== keepTaskId) {
				didChange = true;
				continue;
			}
			nextSessions[taskId] = summary;
		}

		return didChange ? nextSessions : currentSessions;
	});
}

function buildHomeAgentSessionKey(session: HomeAgentSessionIdentity): string {
	return `${session.workspaceId}:${session.taskId}`;
}

async function stopHomeAgentSession(session: HomeAgentSessionIdentity | null): Promise<void> {
	if (!session) {
		return;
	}
	try {
		await getRuntimeTrpcClient(session.workspaceId).runtime.stopTaskSession.mutate({
			taskId: session.taskId,
		});
	} catch {
		// Ignore stop errors during cleanup.
	}
}

/**
 * Delete the native chat conversation for one home session. The runtime aborts
 * any live turn, drops the persisted session records the next message could
 * resume, and broadcasts the cleared transcript so every open surface resets.
 * Returns null when the session had no in-memory entry to reset.
 */
async function clearHomeAgentChatSession(session: HomeAgentSessionIdentity): Promise<RuntimeTaskSessionSummary | null> {
	const response = await getRuntimeTrpcClient(session.workspaceId).runtime.clearTaskChatSession.mutate({
		taskId: session.taskId,
	});
	if (!response.ok) {
		throw new Error(response.error ?? "Could not start a new agent session.");
	}
	return response.summary;
}

export function useHomeAgentSession({
	currentProjectId,
	runtimeProjectConfig,
	workspaceGit,
	clineSessionContextVersion,
	sessionSummaries,
	setSessionSummaries,
	upsertSessionSummary,
}: UseHomeAgentSessionInput): UseHomeAgentSessionResult {
	const latestBaseRefRef = useRef("HEAD");
	const homeDescriptorByWorkspaceRef = useRef(new Map<string, HomeAgentWorkspaceDescriptor>());
	const desiredTaskIdByWorkspaceRef = useRef(new Map<string, string>());
	const startedSessionKeysRef = useRef(new Set<string>());
	const pendingStartsRef = useRef(new Map<string, PendingHomeAgentStart>());
	const previousClineSessionContextVersionByWorkspaceRef = useRef(new Map<string, number>());
	const nextStartRequestIdRef = useRef(0);
	const disposedRef = useRef(false);
	const [isResetting, setIsResetting] = useState(false);
	// The guard has to cover the synchronous window between two clicks, which a
	// state update cannot: the second click would still read the old value.
	const isResettingRef = useRef(false);
	// A new terminal session keeps the same synthetic task id (and therefore the
	// same descriptor), so this nonce is what re-runs the launch effect below
	// once the previous process has been stopped.
	const [terminalLaunchNonce, setTerminalLaunchNonce] = useState(0);
	const clineProviderSettings = getRuntimeClineProviderSettings(runtimeProjectConfig);

	useEffect(() => {
		latestBaseRefRef.current = resolveHomeAgentBaseRef(workspaceGit);
	}, [workspaceGit?.currentBranch, workspaceGit?.defaultBranch]);

	const descriptor = useMemo<HomeAgentDescriptor | null>(() => {
		if (!currentProjectId || !runtimeProjectConfig) {
			return null;
		}

		let panelMode: HomeAgentPanelMode;
		let descriptorKey: string;
		if (isNativeClineAgentSelected(runtimeProjectConfig.selectedAgentId)) {
			panelMode = "chat";
			descriptorKey = buildClineDescriptor(runtimeProjectConfig);
		} else {
			if (!runtimeProjectConfig.effectiveCommand) {
				return null;
			}
			panelMode = "terminal";
			descriptorKey = buildTerminalDescriptor(runtimeProjectConfig);
		}

		const existingDescriptor = homeDescriptorByWorkspaceRef.current.get(currentProjectId);
		if (
			existingDescriptor &&
			existingDescriptor.descriptorKey === descriptorKey &&
			existingDescriptor.panelMode === panelMode
		) {
			return {
				panelMode,
				descriptorKey,
				taskId: existingDescriptor.taskId,
			};
		}

		const taskId = createHomeAgentSessionId(currentProjectId, runtimeProjectConfig.selectedAgentId);
		homeDescriptorByWorkspaceRef.current.set(currentProjectId, {
			descriptorKey,
			panelMode,
			taskId,
		});
		return {
			panelMode,
			descriptorKey,
			taskId,
		};
	}, [
		currentProjectId,
		clineProviderSettings.baseUrl,
		clineProviderSettings.modelId,
		clineProviderSettings.reasoningEffort,
		clineProviderSettings.oauthProvider,
		clineProviderSettings.providerId,
		runtimeProjectConfig?.effectiveCommand,
		runtimeProjectConfig?.selectedAgentId,
	]);

	const descriptorTaskId = descriptor?.taskId ?? null;
	const hasLoadedRuntimeProjectConfig = runtimeProjectConfig !== null;

	useEffect(() => {
		if (!currentProjectId || !hasLoadedRuntimeProjectConfig) {
			return;
		}

		const previousTaskId = desiredTaskIdByWorkspaceRef.current.get(currentProjectId) ?? null;

		if (!descriptorTaskId) {
			if (!previousTaskId) {
				return;
			}

			homeDescriptorByWorkspaceRef.current.delete(currentProjectId);
			desiredTaskIdByWorkspaceRef.current.delete(currentProjectId);
			startedSessionKeysRef.current.delete(
				buildHomeAgentSessionKey({
					workspaceId: currentProjectId,
					taskId: previousTaskId,
				}),
			);
			pruneWorkspaceHomeAgentSessions(setSessionSummaries, currentProjectId, null);
			void stopHomeAgentSession({
				workspaceId: currentProjectId,
				taskId: previousTaskId,
			});
			return;
		}

		if (previousTaskId === descriptorTaskId) {
			return;
		}

		desiredTaskIdByWorkspaceRef.current.set(currentProjectId, descriptorTaskId);
		pruneWorkspaceHomeAgentSessions(setSessionSummaries, currentProjectId, descriptorTaskId);

		if (!previousTaskId) {
			return;
		}

		startedSessionKeysRef.current.delete(
			buildHomeAgentSessionKey({
				workspaceId: currentProjectId,
				taskId: previousTaskId,
			}),
		);
		void stopHomeAgentSession({
			workspaceId: currentProjectId,
			taskId: previousTaskId,
		});
	}, [currentProjectId, descriptorTaskId, hasLoadedRuntimeProjectConfig, setSessionSummaries]);

	// When MCP settings or auth change, the runtime bumps the Cline session context version.
	// Reload the existing home chat in place so it keeps the same sidebar task id and messages,
	// but restarts the underlying Cline session with a fresh MCP tool bundle.
	useEffect(() => {
		if (!currentProjectId || !descriptor || descriptor.panelMode !== "chat") {
			return;
		}

		const previousVersion = previousClineSessionContextVersionByWorkspaceRef.current.get(currentProjectId);
		previousClineSessionContextVersionByWorkspaceRef.current.set(currentProjectId, clineSessionContextVersion);

		if (previousVersion === undefined || previousVersion === clineSessionContextVersion) {
			return;
		}

		if (!sessionSummaries[descriptor.taskId]) {
			return;
		}

		let cancelled = false;
		void getRuntimeTrpcClient(currentProjectId)
			.runtime.reloadTaskChatSession.mutate({
				taskId: descriptor.taskId,
			})
			.then((response) => {
				if (cancelled || disposedRef.current) {
					return;
				}
				if (!response.ok || !response.summary) {
					throw new Error(response.error ?? "Could not reload home agent session.");
				}
				upsertSessionSummary(response.summary);
			})
			.catch((error) => {
				if (cancelled || disposedRef.current) {
					return;
				}
				const message = error instanceof Error ? error.message : String(error);
				notifyError(message);
			});

		return () => {
			cancelled = true;
		};
	}, [clineSessionContextVersion, currentProjectId, descriptor, sessionSummaries, upsertSessionSummary]);

	useEffect(() => {
		if (!currentProjectId || !descriptor || descriptor.panelMode !== "terminal") {
			return;
		}

		const session = {
			workspaceId: currentProjectId,
			taskId: descriptor.taskId,
		} satisfies HomeAgentSessionIdentity;
		const sessionKey = buildHomeAgentSessionKey(session);

		if (desiredTaskIdByWorkspaceRef.current.get(session.workspaceId) !== session.taskId) {
			return;
		}

		if (startedSessionKeysRef.current.has(sessionKey)) {
			return;
		}

		if (pendingStartsRef.current.has(sessionKey)) {
			return;
		}

		const requestId = nextStartRequestIdRef.current + 1;
		nextStartRequestIdRef.current = requestId;
		// A new-session reset awaits this so it never races a launch already on the
		// wire: without it, the in-flight process could arrive after the reset's stop
		// and survive as the very session the user asked to throw away.
		let markStartSettled: () => void = () => {};
		const settled = new Promise<void>((resolve) => {
			markStartSettled = resolve;
		});
		pendingStartsRef.current.set(sessionKey, { requestId, settled });

		void (async () => {
			try {
				const geometry = estimateTaskSessionGeometry(window.innerWidth, window.innerHeight);
				const trpcClient = getRuntimeTrpcClient(session.workspaceId);
				const response = await trpcClient.runtime.startTaskSession.mutate({
					taskId: session.taskId,
					prompt: "",
					baseRef: latestBaseRefRef.current,
					cols: geometry.cols,
					rows: geometry.rows,
				});

				if (!response.ok || !response.summary) {
					throw new Error(response.error ?? "Could not start home agent session.");
				}

				if (pendingStartsRef.current.get(sessionKey)?.requestId !== requestId) {
					return;
				}

				if (desiredTaskIdByWorkspaceRef.current.get(session.workspaceId) !== session.taskId) {
					await stopHomeAgentSession(session);
					return;
				}

				if (disposedRef.current) {
					return;
				}

				startedSessionKeysRef.current.add(sessionKey);
				upsertSessionSummary(response.summary);
			} catch (error) {
				if (pendingStartsRef.current.get(sessionKey)?.requestId !== requestId) {
					return;
				}
				if (
					disposedRef.current ||
					desiredTaskIdByWorkspaceRef.current.get(session.workspaceId) !== session.taskId
				) {
					return;
				}
				const message = error instanceof Error ? error.message : String(error);
				notifyError(message);
			} finally {
				// The launch guard is released here rather than part-way through the
				// result handling, and the waiter is always woken, even for a response a
				// superseded launch already ignored.
				if (pendingStartsRef.current.get(sessionKey)?.requestId === requestId) {
					pendingStartsRef.current.delete(sessionKey);
				}
				markStartSettled();
			}
		})();
	}, [currentProjectId, descriptor, sessionSummaries, terminalLaunchNonce, upsertSessionSummary]);

	/**
	 * Start over. Both home surfaces keep the same synthetic task id, so the
	 * reset works in place instead of minting an id nothing can reconnect to
	 * after a page refresh, and nothing is left behind to track.
	 */
	const resetSession = useCallback(async (): Promise<void> => {
		if (isResettingRef.current || disposedRef.current || !currentProjectId || !descriptor) {
			return;
		}
		const session = {
			workspaceId: currentProjectId,
			taskId: descriptor.taskId,
		} satisfies HomeAgentSessionIdentity;
		const sessionKey = buildHomeAgentSessionKey(session);
		isResettingRef.current = true;
		setIsResetting(true);
		try {
			if (descriptor.panelMode === "chat") {
				const summary = await clearHomeAgentChatSession(session);
				if (summary) {
					upsertSessionSummary(summary);
					return;
				}
				// Nothing was live to reset, so drop the stale local record too: the
				// panel falls back to an idle session and the next message launches a
				// fresh Cline conversation.
				pruneWorkspaceHomeAgentSessions(setSessionSummaries, session.workspaceId, null);
				return;
			}
			const pendingStart = pendingStartsRef.current.get(sessionKey)?.settled;
			if (pendingStart) {
				await pendingStart;
			}
			await stopHomeAgentSession(session);
			// The relaunched terminal carries no resume flag, so the agent CLI opens
			// its own new conversation rather than continuing the discarded one.
			startedSessionKeysRef.current.delete(sessionKey);
			setTerminalLaunchNonce((current) => current + 1);
		} catch (error) {
			const message = error instanceof Error ? error.message : String(error);
			notifyError(message);
		} finally {
			isResettingRef.current = false;
			if (!disposedRef.current) {
				setIsResetting(false);
			}
		}
	}, [currentProjectId, descriptor, setSessionSummaries, upsertSessionSummary]);

	useEffect(() => {
		return () => {
			disposedRef.current = true;
			desiredTaskIdByWorkspaceRef.current.clear();
			homeDescriptorByWorkspaceRef.current.clear();
			startedSessionKeysRef.current.clear();
			pendingStartsRef.current.clear();
			previousClineSessionContextVersionByWorkspaceRef.current.clear();
		};
	}, []);

	return {
		panelMode: descriptor?.panelMode ?? null,
		taskId: descriptor?.taskId ?? null,
		isResetting,
		resetSession,
	};
}
