import type { RuntimeAgentId } from "./api-contract";

/**
 * AA-ACTIVITY: which agents expose a structured conversation Kanban can render
 * as an Activity transcript, in one rule both the runtime and the browser read.
 *
 * The browser needs it before any request goes out — it decides whether a task
 * detail opens on the transcript or on the terminal — and the runtime needs the
 * same answer when it resolves a page, so a card cannot be showing a transcript
 * lane whose agent has no history to read. This module deliberately imports
 * nothing but the contract: it is shared with the browser bundle.
 */

/** Agents whose persisted conversation Kanban reads (see `src/transcript/`). */
export const TRANSCRIPT_AGENT_IDS: readonly RuntimeAgentId[] = ["pi", "opencode", "vibe"];

export function isTaskTranscriptAgent(agentId: RuntimeAgentId | null | undefined): boolean {
	return agentId !== null && agentId !== undefined && TRANSCRIPT_AGENT_IDS.includes(agentId);
}

/** Labels are short because they sit in a panel header next to a status tag. */
const TRANSCRIPT_AGENT_LABELS: Partial<Record<RuntimeAgentId, string>> = {
	pi: "Pi",
	opencode: "OpenCode",
	vibe: "Vibe",
};

export function getTaskTranscriptAgentLabel(agentId: RuntimeAgentId | null | undefined): string {
	if (!agentId) {
		return "Activity";
	}
	return TRANSCRIPT_AGENT_LABELS[agentId] ?? agentId;
}
