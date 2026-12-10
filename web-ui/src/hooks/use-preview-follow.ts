// ER-08: the Preview pane's view of the last completed turn's follow state.
//
// Two reads and one preference, and the split follows the pane's existing rules:
//
// * the follow publication is a *cheap* read (`preview.getTaskFollowStatus` is
//   in-memory server-side and never starts, stops, or prepares anything), so it
//   may poll while the pane is visible even though the full status query stays
//   poll-only-while-transitional;
// * Follow is explicit and **off by default**: the operator opts in per task,
//   the preference is stored in this browser's localStorage, and nothing here
//   navigates, starts, or switches anything by itself;
// * a hidden pane never polls and never holds a preference write.

import { useCallback, useEffect, useState } from "react";

import { getRuntimeTrpcClient } from "@/runtime/trpc-client";
import type { RuntimePreviewFollowStatusResponse } from "@/runtime/types";
import { useTrpcQuery } from "@/runtime/use-trpc-query";
import { useInterval } from "@/utils/react-use";

/** The publication poll cadence while the pane is visible. Cheap: the read is in-memory. */
export const PREVIEW_FOLLOW_POLL_INTERVAL_MS = 2_500;

const FOLLOW_ENABLED_STORAGE_PREFIX = "kanban.preview.follow.";

function followEnabledStorageKey(workspaceId: string, taskId: string): string {
	return `${FOLLOW_ENABLED_STORAGE_PREFIX}${workspaceId}.${taskId}`;
}

function readFollowEnabled(workspaceId: string | null, taskId: string): boolean {
	if (workspaceId === null) {
		return false;
	}
	try {
		return window.localStorage.getItem(followEnabledStorageKey(workspaceId, taskId)) === "on";
	} catch {
		// A browser that refuses storage simply keeps Follow off for this session.
		return false;
	}
}

function writeFollowEnabled(workspaceId: string | null, taskId: string, enabled: boolean): void {
	if (workspaceId === null) {
		return;
	}
	try {
		const key = followEnabledStorageKey(workspaceId, taskId);
		if (enabled) {
			window.localStorage.setItem(key, "on");
		} else {
			window.localStorage.removeItem(key);
		}
	} catch {
		// Best effort: the in-memory state still applies for this session.
	}
}

export interface UsePreviewFollowResult {
	/** The latest read of the task's follow state (null until the first read lands). */
	followStatus: RuntimePreviewFollowStatusResponse | null;
	/** Follow is explicit and off by default; this is the operator's per-task choice. */
	followEnabled: boolean;
	setFollowEnabled: (enabled: boolean) => void;
	/** Read-only re-check, for the pane's Re-check control. */
	refresh: () => void;
	error: string | null;
}

export function usePreviewFollow(input: {
	workspaceId: string | null;
	taskId: string;
	/** True only while the pane is actually on screen; a hidden pane never polls. */
	visible: boolean;
}): UsePreviewFollowResult {
	const { workspaceId, taskId, visible } = input;
	const enabled = visible && workspaceId !== null;

	const followQueryFn = useCallback(async () => {
		if (workspaceId === null) {
			return null;
		}
		return (await getRuntimeTrpcClient(workspaceId).preview.getTaskFollowStatus.query({
			taskId,
		})) satisfies RuntimePreviewFollowStatusResponse;
	}, [workspaceId, taskId]);

	// Retained on error: one transient failure must not turn the pane's "latest
	// change" knowledge into "no latest change", and the error is surfaced beside
	// the retained answer. The pane is keyed by workspace+task, so retained data
	// can never belong to another task.
	const query = useTrpcQuery<RuntimePreviewFollowStatusResponse | null>({
		enabled,
		queryFn: followQueryFn,
		noLoading: true,
		retainDataOnError: true,
	});

	useInterval(
		() => {
			void query.refetch();
		},
		enabled ? PREVIEW_FOLLOW_POLL_INTERVAL_MS : null,
	);

	const [followEnabled, setFollowEnabledState] = useState(() => readFollowEnabled(workspaceId, taskId));
	// A task or workspace switch re-reads that task's own stored preference.
	useEffect(() => {
		setFollowEnabledState(readFollowEnabled(workspaceId, taskId));
	}, [workspaceId, taskId]);

	const setFollowEnabled = useCallback(
		(next: boolean) => {
			writeFollowEnabled(workspaceId, taskId, next);
			setFollowEnabledState(next);
		},
		[workspaceId, taskId],
	);

	const error = query.error?.message ?? (query.data && !query.data.ok ? (query.data.error ?? null) : null);

	return {
		followStatus: query.data,
		followEnabled,
		setFollowEnabled,
		refresh: () => {
			void query.refetch();
		},
		error,
	};
}
