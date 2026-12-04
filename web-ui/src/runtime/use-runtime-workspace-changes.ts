import { useCallback, useEffect, useRef } from "react";

import { getRuntimeTrpcClient } from "@/runtime/trpc-client";
import type {
	RuntimeWorkspaceChangesMode,
	RuntimeWorkspaceChangesResponse,
	RuntimeWorkspaceFileChange,
} from "@/runtime/types";
import { useTrpcQuery } from "@/runtime/use-trpc-query";

export interface UseRuntimeWorkspaceChangesResult {
	changes: RuntimeWorkspaceChangesResponse | null;
	isLoading: boolean;
	isRuntimeAvailable: boolean;
	refresh: () => Promise<void>;
	preview: RuntimeWorkspaceFileChange | null;
	previewError: boolean;
	refreshPreview: () => Promise<unknown>;
}

export function useRuntimeWorkspaceChanges(
	taskId: string | null,
	workspaceId: string | null,
	baseRef: string | null,
	mode: RuntimeWorkspaceChangesMode = "working_copy",
	stateVersion = 0,
	pollIntervalMs: number | null = null,
	viewKey: string | null = null,
	clearOnViewTransition = true,
	// PRLINK-10: gate ALL detail-diff reads behind a visible changes view —
	// the initial query, state-version refetches, explicit refresh, and the
	// poll interval. Setting pollIntervalMs to null alone is not sufficient.
	// In-flight reads are invalidated by useTrpcQuery when the gate turns off.
	enabled = true,
	page?: { offset: number; selectedPath: string | null; previewVisible: boolean },
): UseRuntimeWorkspaceChangesResult {
	const hasWorkspaceScope = taskId !== null && workspaceId !== null && baseRef !== null;
	// PRLINK-10: the changes view is only active when scoped AND visible;
	// every read below is gated on this, not just the poll interval.
	const isChangesViewActive = hasWorkspaceScope && enabled;
	const normalizedViewKey = viewKey ?? "__default__";
	const pageOffset = page?.offset;
	const requestKey = `${workspaceId ?? "__none__"}:${taskId ?? "__none__"}:${baseRef ?? "__none__"}:${mode}:${normalizedViewKey}:${pageOffset ?? "all"}`;
	const previousRequestKeyRef = useRef(requestKey);
	const isRequestTransitioning = hasWorkspaceScope && previousRequestKeyRef.current !== requestKey;
	const load = useCallback(
		async (selection?: { pageOffset: number } | { filePath: string }) => {
			if (!taskId || !workspaceId || !baseRef) {
				throw new Error("Missing workspace scope.");
			}
			const trpcClient = getRuntimeTrpcClient(workspaceId);
			return await trpcClient.workspace.getChanges.query({
				taskId,
				baseRef,
				mode,
				...selection,
			});
		},
		[baseRef, mode, taskId, workspaceId],
	);
	const inFlight = useRef<{ key: string; promise: Promise<RuntimeWorkspaceChangesResponse> } | null>(null);
	const queryFn = useCallback(async () => {
		if (inFlight.current?.key === requestKey) {
			return await inFlight.current.promise;
		}
		const promise = load(pageOffset === undefined ? undefined : { pageOffset });
		inFlight.current = { key: requestKey, promise };
		try {
			return await promise;
		} finally {
			if (inFlight.current?.promise === promise) {
				inFlight.current = null;
			}
		}
	}, [load, pageOffset, requestKey]);
	const { refetch, setData, data, isError } = useTrpcQuery<RuntimeWorkspaceChangesResponse>({
		enabled: isChangesViewActive,
		queryFn,
		noLoading: true,
	});

	const path = page?.selectedPath;
	const previewEnabled = isChangesViewActive && Boolean(page?.previewVisible && path && data?.page);
	// A preview is identified by what it shows (scope + selected file), never by the workspace state
	// version it was read at. `stateVersion` bumps whenever the task's metadata changes, so gating the
	// returned file on it would blank the diff and unmount the viewer — resetting its scroll and
	// expanded state — on every bump while an agent works. It stays a dependency of the query below
	// instead, so a bump just refetches the body behind the file already on screen.
	const previewKey = JSON.stringify([requestKey, path]);
	const queryPreview = useCallback(async () => {
		if (!path) {
			throw new Error("Missing selected file.");
		}
		const result = await load({ filePath: path });
		return { key: previewKey, file: result.files[0] ?? null };
	}, [load, path, previewKey, stateVersion]);
	const previewQuery = useTrpcQuery({ enabled: previewEnabled, queryFn: queryPreview });
	const previewState = {
		preview: previewEnabled && previewQuery.data?.key === previewKey ? previewQuery.data.file : null,
		previewError:
			previewEnabled &&
			(previewQuery.isError || (previewQuery.data?.key === previewKey && previewQuery.data.file === null)),
		refreshPreview: previewQuery.refetch,
	};

	const refresh = useCallback(async () => {
		if (!isChangesViewActive) {
			return;
		}
		await refetch();
	}, [refetch, isChangesViewActive]);
	const previousStateVersionRef = useRef(stateVersion);

	useEffect(() => {
		if (!isRequestTransitioning) {
			return;
		}
		previousRequestKeyRef.current = requestKey;
		if (clearOnViewTransition) {
			setData(null);
		}
	}, [setData, clearOnViewTransition, isRequestTransitioning, requestKey]);

	useEffect(() => {
		if (!hasWorkspaceScope) {
			previousRequestKeyRef.current = requestKey;
			previousStateVersionRef.current = stateVersion;
			return;
		}
		if (previousStateVersionRef.current === stateVersion) {
			return;
		}
		previousStateVersionRef.current = stateVersion;
		// PRLINK-10: a hidden changes view must not schedule refetches; the
		// next visible mount re-runs the initial query with fresh data.
		if (!enabled) {
			return;
		}
		void refetch();
	}, [refetch, hasWorkspaceScope, requestKey, stateVersion, enabled]);

	useEffect(() => {
		if (!isChangesViewActive || pollIntervalMs == null) {
			return;
		}
		const interval = window.setInterval(() => {
			void refetch();
		}, pollIntervalMs);
		return () => {
			window.clearInterval(interval);
		};
	}, [refetch, isChangesViewActive, pollIntervalMs]);

	useEffect(() => {
		if (!previewEnabled || pollIntervalMs == null) {
			return;
		}
		const interval = window.setInterval(() => {
			if (!previewQuery.isLoading) {
				void previewQuery.refetch();
			}
		}, pollIntervalMs);
		return () => window.clearInterval(interval);
	}, [pollIntervalMs, previewEnabled, previewQuery.isLoading, previewQuery.refetch]);

	if (!taskId) {
		return {
			changes: null,
			isLoading: false,
			isRuntimeAvailable: true,
			refresh,
			...previewState,
		};
	}

	if (!workspaceId) {
		return {
			changes: null,
			isLoading: false,
			isRuntimeAvailable: false,
			refresh,
			...previewState,
		};
	}

	const shouldHideDuringTransition = clearOnViewTransition && isRequestTransitioning;
	const visibleChanges = shouldHideDuringTransition ? null : data;
	const visibleIsLoading = shouldHideDuringTransition;
	const visibleIsRuntimeAvailable = shouldHideDuringTransition ? true : !isError;

	return {
		changes: visibleChanges,
		isLoading: visibleIsLoading,
		isRuntimeAvailable: visibleIsRuntimeAvailable,
		refresh,
		...previewState,
	};
}
