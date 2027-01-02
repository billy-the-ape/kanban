import { describe, expect, it, vi } from "vitest";
import { sendTaskMessageWithClient, type TaskMessageClient } from "../../../src/commands/task-message";
import type {
	RuntimeAgentId,
	RuntimeBoardCard,
	RuntimeTaskSessionInputResponse,
	RuntimeWorkspaceStateResponse,
} from "../../../src/core/api-contract";

function workspaceState(agentId: RuntimeAgentId): RuntimeWorkspaceStateResponse {
	const card: RuntimeBoardCard = {
		id: "t1",
		title: "Task",
		prompt: "prompt",
		startInPlanMode: false,
		baseRef: "main",
		agentId,
		createdAt: 1,
		updatedAt: 1,
	};
	return {
		repoPath: "/repo",
		statePath: "/state",
		git: { currentBranch: "main", defaultBranch: "main", branches: ["main"] },
		board: {
			columns: [
				{ id: "backlog", title: "Backlog", cards: [card] },
				{ id: "in_progress", title: "In Progress", cards: [] },
				{ id: "review", title: "Review", cards: [] },
				{ id: "done", title: "Done", cards: [] },
				{ id: "trash", title: "Trash", cards: [] },
			],
			dependencies: [],
		},
		sessions: {},
		revision: 1,
	};
}

function createClient(agentId: RuntimeAgentId) {
	const sendInput = vi.fn(async (): Promise<RuntimeTaskSessionInputResponse> => ({ ok: true, summary: null }));
	const sendChat = vi.fn(async () => ({ ok: true as const, summary: null, message: null }));
	const client: TaskMessageClient = {
		workspace: { getState: { query: async () => workspaceState(agentId) } },
		runtime: {
			getConfig: { query: async () => ({ selectedAgentId: null }) },
			sendTaskSessionInput: { mutate: sendInput },
			sendTaskChatMessage: { mutate: sendChat },
		},
	};
	return { client, sendInput, sendChat };
}

describe("task message submission", () => {
	it("pastes terminal input and submits it with a separate Enter", async () => {
		const { client, sendInput, sendChat } = createClient("pi");
		const result = await sendTaskMessageWithClient(client, {
			taskId: "t1",
			message: "first line\nsecond line",
		});
		expect(result.ok).toBe(true);
		expect(result.submission).toMatchObject({ method: "terminal-paste" });
		expect(sendInput).toHaveBeenCalledTimes(2);
		expect(sendInput).toHaveBeenNthCalledWith(1, {
			taskId: "t1",
			text: "first line\nsecond line",
			appendNewline: false,
			paste: true,
		});
		expect(sendInput).toHaveBeenNthCalledWith(2, { taskId: "t1", text: "\r", appendNewline: false });
		expect(sendChat).not.toHaveBeenCalled();
	});

	it("uses the native Cline chat API for Cline tasks", async () => {
		const { client, sendInput, sendChat } = createClient("cline");
		const result = await sendTaskMessageWithClient(client, { taskId: "t1", message: "continue" });
		expect(result.ok).toBe(true);
		expect(result.submission).toMatchObject({ method: "cline-chat" });
		expect(sendChat).toHaveBeenCalledWith({
			taskId: "t1",
			text: "continue",
			mode: "act",
			source: "user",
		});
		expect(sendInput).not.toHaveBeenCalled();
	});

	it("reports a failed terminal write instead of returning a successful no-op", async () => {
		const { client, sendInput } = createClient("pi");
		sendInput.mockResolvedValueOnce({ ok: false as const, summary: null, error: "Task session is not running." });
		await expect(sendTaskMessageWithClient(client, { taskId: "t1", message: "continue" })).rejects.toThrow(
			"Task session is not running.",
		);
		expect(sendInput).toHaveBeenCalledTimes(1);
	});
});
