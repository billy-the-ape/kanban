import { readGlobalRuntimeTaskAgentSystemPrompt } from "../config/runtime-config";
import { isHomeAgentSessionId } from "../core/home-agent-session";

/**
 * The operator-configured global instructions appended to a task agent's system
 * prompt. The setting defaults to blank, which appends nothing. Home-agent
 * sidebar sessions are not task agents and keep their own append prompt instead,
 * so they never receive this text.
 */
export async function resolveTaskAgentSystemPromptAppend(taskId: string): Promise<string | null> {
	if (isHomeAgentSessionId(taskId)) {
		return null;
	}
	const prompt = await readGlobalRuntimeTaskAgentSystemPrompt();
	return prompt === "" ? null : prompt;
}

/** Appends `append` to an existing system prompt with a blank line between them. */
export function appendSystemPrompt(base: string, append: string | null): string {
	if (!append) {
		return base;
	}
	return base.trim().length > 0 ? `${base}\n\n${append}` : append;
}
