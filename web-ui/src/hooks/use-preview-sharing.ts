// ER-06: the Preview pane's view of network sharing for one task.
//
// Same read/mutation split as `use-preview-environment`: the policy and the
// grants list are reads that never start or stop anything, and creating or
// revoking a share is an explicit click. The policy query is the gate for the
// whole feature — when it reports sharing off (or this project ineligible), the
// pane never renders the share action, so a deployment without sharing pays for
// nothing beyond one small read.

import { useCallback } from "react";

import { getRuntimeTrpcClient } from "@/runtime/trpc-client";
import type {
	RuntimePreviewShareCreateResponse,
	RuntimePreviewShareListResponse,
	RuntimePreviewSharePolicyResponse,
	RuntimePreviewShareRevokeResponse,
} from "@/runtime/types";
import { useTrpcQuery } from "@/runtime/use-trpc-query";

export interface UsePreviewSharingResult {
	/** What this workspace may share right now; null until the first read lands. */
	policy: RuntimePreviewSharePolicyResponse | null;
	/** The task's share grants (newest state included), when sharing is enabled. */
	grants: RuntimePreviewShareListResponse | null;
	isLoading: boolean;
	error: string | null;
	refresh: () => void;
	share: (input: { audienceId: string; lifetimeMs: number }) => Promise<RuntimePreviewShareCreateResponse>;
	revoke: (shareId: string) => Promise<RuntimePreviewShareRevokeResponse>;
}

export function usePreviewSharing(input: {
	workspaceId: string | null;
	taskId: string;
	/** True only while the pane is on screen; hidden panes never poll. */
	visible: boolean;
}): UsePreviewSharingResult {
	const { workspaceId, taskId, visible } = input;
	const enabled = visible && workspaceId !== null;

	const policyQueryFn = useCallback(
		async () =>
			(await getRuntimeTrpcClient(
				workspaceId,
			).preview.getSharePolicy.query()) satisfies RuntimePreviewSharePolicyResponse,
		[workspaceId],
	);
	const policyQuery = useTrpcQuery<RuntimePreviewSharePolicyResponse>({
		enabled,
		queryFn: policyQueryFn,
		retainDataOnError: true,
	});

	const grantsQueryFn = useCallback(
		async () =>
			(await getRuntimeTrpcClient(workspaceId).preview.listEnvironmentShares.query({
				taskId,
			})) satisfies RuntimePreviewShareListResponse,
		[workspaceId, taskId],
	);
	// Only worth reading when sharing is actually configured for this workspace.
	const grantsQuery = useTrpcQuery<RuntimePreviewShareListResponse>({
		enabled: enabled && policyQuery.data?.enabled === true,
		queryFn: grantsQueryFn,
		noLoading: true,
		retainDataOnError: true,
	});

	const refresh = useCallback(() => {
		void policyQuery.refetch();
		void grantsQuery.refetch();
	}, [grantsQuery, policyQuery]);

	const share = useCallback(
		async (request: { audienceId: string; lifetimeMs: number }): Promise<RuntimePreviewShareCreateResponse> => {
			if (workspaceId === null) {
				return {
					ok: false,
					taskId,
					shareId: null,
					url: null,
					expiresAt: null,
					reason: "Open the task in a workspace to share its preview.",
				};
			}
			const response = await getRuntimeTrpcClient(workspaceId).preview.shareEnvironment.mutate({
				taskId,
				...request,
			});
			void grantsQuery.refetch();
			return response;
		},
		[grantsQuery, taskId, workspaceId],
	);

	const revoke = useCallback(
		async (shareId: string): Promise<RuntimePreviewShareRevokeResponse> => {
			if (workspaceId === null) {
				return {
					ok: false,
					taskId,
					shareId,
					revoked: false,
					reason: "Open the task in a workspace to manage its preview shares.",
				};
			}
			const response = await getRuntimeTrpcClient(workspaceId).preview.revokeEnvironmentShare.mutate({
				taskId,
				shareId,
			});
			void grantsQuery.refetch();
			return response;
		},
		[grantsQuery, taskId, workspaceId],
	);

	return {
		policy: policyQuery.data ?? null,
		grants: grantsQuery.data ?? null,
		isLoading: policyQuery.isLoading,
		error:
			policyQuery.error?.message ??
			(policyQuery.data && !policyQuery.data.ok ? (policyQuery.data.error ?? null) : null),
		refresh,
		share,
		revoke,
	};
}
