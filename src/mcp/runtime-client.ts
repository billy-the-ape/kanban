// MCP-01: thin typed adapter over the authoritative Kanban runtime API.
//
// The MCP server never orchestrates workflows or mutates workspace state
// itself. Every tool handler forwards a typed request to the runtime tRPC
// API (records.* for read-only queries, tasks.* / runtime.* for authorized
// mutations) and returns the response as bounded JSON tool text. Service
// access to the runtime uses the same authenticated fetch as the CLI
// (internal bearer token when available); no administrative credential is
// exposed to MCP clients.

import { createTRPCProxyClient, httpBatchLink } from "@trpc/client";

import type {
	RuntimeAgentId,
	RuntimeTaskChatSendRequest,
	RuntimeTaskChatSendResponse,
	RuntimeTaskCompleteRequest,
	RuntimeTaskCompleteResponse,
	RuntimeTaskCreateAndStartRequest,
	RuntimeTaskCreateAndStartResponse,
	RuntimeTaskCreateRequest,
	RuntimeTaskCreateResponse,
	RuntimeTaskDeleteRequest,
	RuntimeTaskDeleteResponse,
	RuntimeTaskDiscardRequest,
	RuntimeTaskDiscardResponse,
	RuntimeTaskLaunchRecoveryRequest,
	RuntimeTaskLaunchRecoveryResponse,
	RuntimeTaskLinkDependencyRequest,
	RuntimeTaskLinkDependencyResponse,
	RuntimeTaskPauseRequest,
	RuntimeTaskPauseResponse,
	RuntimeTaskResumeRequest,
	RuntimeTaskResumeResponse,
	RuntimeTaskReturnToBacklogRequest,
	RuntimeTaskReturnToBacklogResponse,
	RuntimeTaskSessionInputRequest,
	RuntimeTaskSessionInputResponse,
	RuntimeTaskStartRequest,
	RuntimeTaskStartResponse,
	RuntimeTaskUnlinkDependencyRequest,
	RuntimeTaskUnlinkDependencyResponse,
	RuntimeTaskUpdateRequest,
	RuntimeTaskUpdateResponse,
	RuntimeWorkspaceStateResponse,
} from "../core/api-contract";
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
import { buildKanbanRuntimeUrl, getRuntimeFetch } from "../core/runtime-endpoint";
import type { RuntimeAppRouter } from "../trpc/app-router";

/**
 * Minimal structural view of the runtime tRPC client used by the MCP
 * adapter. The real tRPC proxy client satisfies this interface; tests can
 * substitute a fake implementation.
 */
export interface McpRuntimeClient {
	workspace: {
		getState: { query: () => Promise<RuntimeWorkspaceStateResponse> };
	};
	records: {
		listProjects: { query: () => Promise<RecordProjectsListResponse> };
		getProjectSummary: {
			query: (input: RecordProjectSummaryRequest) => Promise<RecordProjectSummaryResponse>;
		};
		searchTasks: {
			query: (input: RecordTaskSearchRequest) => Promise<RecordTaskSearchResponse>;
		};
		getTaskDetail: {
			query: (input: RecordTaskDetailRequest) => Promise<RecordTaskDetailResponse>;
		};
		getDependencyProgress: {
			query: (input: RecordDependencyProgressRequest) => Promise<RecordDependencyProgressResponse>;
		};
		getRecentActivity: {
			query: (input: RecordActivityRequest) => Promise<RecordActivityResponse>;
		};
	};
	tasks: {
		create: { mutate: (input: RuntimeTaskCreateRequest) => Promise<RuntimeTaskCreateResponse> };
		createAndStart: {
			mutate: (input: RuntimeTaskCreateAndStartRequest) => Promise<RuntimeTaskCreateAndStartResponse>;
		};
		update: { mutate: (input: RuntimeTaskUpdateRequest) => Promise<RuntimeTaskUpdateResponse> };
		linkDependency: {
			mutate: (input: RuntimeTaskLinkDependencyRequest) => Promise<RuntimeTaskLinkDependencyResponse>;
		};
		unlinkDependency: {
			mutate: (input: RuntimeTaskUnlinkDependencyRequest) => Promise<RuntimeTaskUnlinkDependencyResponse>;
		};
		start: { mutate: (input: RuntimeTaskStartRequest) => Promise<RuntimeTaskStartResponse> };
		pause: { mutate: (input: RuntimeTaskPauseRequest) => Promise<RuntimeTaskPauseResponse> };
		resume: { mutate: (input: RuntimeTaskResumeRequest) => Promise<RuntimeTaskResumeResponse> };
		returnToBacklog: {
			mutate: (input: RuntimeTaskReturnToBacklogRequest) => Promise<RuntimeTaskReturnToBacklogResponse>;
		};
		complete: { mutate: (input: RuntimeTaskCompleteRequest) => Promise<RuntimeTaskCompleteResponse> };
		discard: { mutate: (input: RuntimeTaskDiscardRequest) => Promise<RuntimeTaskDiscardResponse> };
		delete: { mutate: (input: RuntimeTaskDeleteRequest) => Promise<RuntimeTaskDeleteResponse> };
	};
	runtime: {
		getConfig: { query: () => Promise<{ selectedAgentId: RuntimeAgentId | null }> };
		taskLaunchRecoveryStatus: {
			query: (input: RuntimeTaskLaunchRecoveryRequest) => Promise<RuntimeTaskLaunchRecoveryResponse>;
		};
		sendTaskSessionInput: {
			mutate: (input: RuntimeTaskSessionInputRequest) => Promise<RuntimeTaskSessionInputResponse>;
		};
		sendTaskChatMessage: {
			mutate: (input: RuntimeTaskChatSendRequest) => Promise<RuntimeTaskChatSendResponse>;
		};
	};
}

/** Factory resolving a runtime client scoped to a workspace (or cross-project when null). */
export type McpRuntimeClientFactory = (workspaceId: string | null) => McpRuntimeClient;

/**
 * Production factory: tRPC proxy client over the Kanban runtime HTTP API.
 * Authentication to the runtime uses the shared authenticated fetch (internal
 * bearer token propagated from the runtime process), exactly like the CLI.
 */
export function createTrpcMcpRuntimeClientFactory(): McpRuntimeClientFactory {
	return (workspaceId) => {
		const client = createTRPCProxyClient<RuntimeAppRouter>({
			links: [
				httpBatchLink({
					url: buildKanbanRuntimeUrl("/api/trpc"),
					headers: () => (workspaceId ? { "x-kanban-workspace-id": workspaceId } : {}),
					fetch: async (url, options) => {
						const runtimeFetch = await getRuntimeFetch();
						return runtimeFetch(url, options);
					},
				}),
			],
		});
		return client as McpRuntimeClient;
	};
}
