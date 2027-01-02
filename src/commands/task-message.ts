import type {
	RuntimeAgentId,
	RuntimeTaskChatSendResponse,
	RuntimeTaskSessionInputResponse,
	RuntimeWorkspaceStateResponse,
} from "../core/api-contract";

export interface TaskMessageClient {
	workspace: {
		getState: { query: () => Promise<RuntimeWorkspaceStateResponse> };
	};
	runtime: {
		getConfig: { query: () => Promise<{ selectedAgentId: RuntimeAgentId | null }> };
		sendTaskSessionInput: {
			mutate: (input: {
				taskId: string;
				text: string;
				appendNewline?: boolean;
				paste?: boolean;
			}) => Promise<RuntimeTaskSessionInputResponse>;
		};
		sendTaskChatMessage: {
			mutate: (input: {
				taskId: string;
				text: string;
				mode?: "act";
				source?: "user";
			}) => Promise<RuntimeTaskChatSendResponse>;
		};
	};
}

/**
 * Send a user message using the same submission semantics as the web UI:
 * native Cline uses its chat API, while terminal agents receive a bracketed
 * paste followed by a separate Enter keystroke.
 */
export async function sendTaskMessageWithClient(
	client: TaskMessageClient,
	input: { taskId: string; message: string },
): Promise<Record<string, unknown>> {
	const state = await client.workspace.getState.query();
	const card =
		state.board.columns.flatMap((column) => column.cards).find((candidate) => candidate.id === input.taskId) ?? null;
	const session = state.sessions[input.taskId] ?? null;
	if (!card && !session) {
		throw new Error(`Task "${input.taskId}" was not found.`);
	}

	let selectedAgentId: RuntimeAgentId | null = null;
	try {
		selectedAgentId = (await client.runtime.getConfig.query()).selectedAgentId;
	} catch {
		selectedAgentId = null;
	}
	const agentId = session?.agentId ?? card?.agentId ?? selectedAgentId;

	if (agentId === "cline") {
		const sent = await client.runtime.sendTaskChatMessage.mutate({
			taskId: input.taskId,
			text: input.message,
			mode: "act",
			source: "user",
		});
		if (!sent.ok) {
			throw new Error(sent.error ?? `Could not send message to task "${input.taskId}".`);
		}
		return {
			ok: true,
			submission: { method: "cline-chat", summary: sent.summary },
		};
	}

	const typed = await client.runtime.sendTaskSessionInput.mutate({
		taskId: input.taskId,
		text: input.message,
		appendNewline: false,
		paste: true,
	});
	if (!typed.ok) {
		throw new Error(typed.error ?? `Could not type message for task "${input.taskId}".`);
	}
	await new Promise<void>((resolve) => setTimeout(resolve, 200));
	const submitted = await client.runtime.sendTaskSessionInput.mutate({
		taskId: input.taskId,
		text: "\r",
		appendNewline: false,
	});
	if (!submitted.ok) {
		throw new Error(submitted.error ?? `Could not submit message for task "${input.taskId}".`);
	}
	return {
		ok: true,
		submission: {
			method: "terminal-paste",
			typed: typed.summary,
			submitted: submitted.summary,
		},
	};
}
