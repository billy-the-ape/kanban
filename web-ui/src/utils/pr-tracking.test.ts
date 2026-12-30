import { describe, expect, it } from "vitest";
import type { BoardCard } from "@/types";
import { isPrLifecycleGated } from "./pr-tracking";

function makeCard(overrides: Partial<BoardCard> = {}): BoardCard {
	return {
		id: "task-vibe",
		autoAddressComments: true,
		autoFinishOnMerge: false,
		pullRequests: [
			{
				provider: "github",
				host: "github.com",
				repository: "octo/repo",
				number: 42,
				url: "https://github.com/octo/repo/pull/42",
				source: "agent_tool",
				createdAt: 1,
			},
		],
		...overrides,
	} as unknown as BoardCard;
}

describe("isPrLifecycleGated", () => {
	it("gates legacy completion for a Vibe comment-automation task", () => {
		expect(isPrLifecycleGated(makeCard({ agentId: "vibe" }), null)).toBe(true);
	});

	it("uses the workspace agent for an unset card agent", () => {
		expect(isPrLifecycleGated(makeCard(), "vibe")).toBe(true);
	});

	it("does not gate an unsupported agent", () => {
		expect(isPrLifecycleGated(makeCard({ agentId: "codex" }), null)).toBe(false);
	});
});
