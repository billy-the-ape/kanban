import { describe, expect, it, vi } from "vitest";
import type { RuntimeTrpcContext, RuntimeTrpcWorkspaceScope } from "../../../src/trpc/app-router";
import { runtimeAppRouter } from "../../../src/trpc/app-router";

const SCOPE: RuntimeTrpcWorkspaceScope = { workspaceId: "ws-1", workspacePath: "/tmp/ws-1" };

describe("workspace.prTracking.resetAutoReviewEpisode router", () => {
	it("exposes the operator reset mutation through the tRPC router", async () => {
		const resetAutoReviewEpisode = vi.fn(async () => ({ ok: true, error: null }));
		const context = {
			requestedWorkspaceId: SCOPE.workspaceId,
			workspaceScope: SCOPE,
			prTrackingApi: { resetAutoReviewEpisode },
		} as unknown as RuntimeTrpcContext;
		const caller = runtimeAppRouter.createCaller(context);

		await expect(caller.workspace.prTracking.resetAutoReviewEpisode({ taskId: "task-1" })).resolves.toEqual({
			ok: true,
			error: null,
		});
		expect(resetAutoReviewEpisode).toHaveBeenCalledWith(SCOPE, { taskId: "task-1" });
	});
});
