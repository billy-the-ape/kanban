import { getRuntimeTrpcClient } from "@/runtime/trpc-client";
import type { RuntimeKanbaniMcpSettingsResponse } from "@/runtime/types";

export async function fetchKanbaniMcpSettings(workspaceId: string | null): Promise<RuntimeKanbaniMcpSettingsResponse> {
	return await getRuntimeTrpcClient(workspaceId).kanbaniMcp.getSettings.query();
}

export async function saveKanbaniMcpSettings(
	workspaceId: string | null,
	enabled: boolean,
): Promise<RuntimeKanbaniMcpSettingsResponse> {
	return await getRuntimeTrpcClient(workspaceId).kanbaniMcp.setEnabled.mutate({ enabled });
}
