import { join } from "node:path";

import { buildKanbanCommandParts } from "../core/kanban-command";
import { quoteShellArg } from "../core/shell";

export interface VibeHookConfigInput {
	/** The exact Vibe session this launch owns. */
	sessionId: string;
	/** Test seam for recording the command without invoking Kanban. */
	notifyCommand?: readonly string[] | undefined;
}

export function getVibeHookConfigPath(directory: string): string {
	return join(directory, ".vibe", "hooks.toml");
}

function buildHookCommand(
	input: VibeHookConfigInput,
	event: "to_in_progress" | "to_review",
	activityText: string,
	hookEventName: "pre_agent" | "turn_completed",
): string {
	const parts = [
		...(input.notifyCommand ?? buildKanbanCommandParts(["hooks", "notify"])),
		"--event",
		event,
		"--source",
		"vibe",
		"--activity-text",
		activityText,
		"--hook-event-name",
		hookEventName,
		"--session-id",
		input.sessionId,
	];
	return parts.map(quoteShellArg).join(" ");
}

function buildPublicationHookCommand(input: VibeHookConfigInput, hookEventName: "pre_tool" | "post_tool"): string {
	const parts = [
		...(input.notifyCommand ?? buildKanbanCommandParts(["hooks", "notify"])),
		"--event",
		"activity",
		"--source",
		"vibe",
		"--hook-event-name",
		hookEventName,
		"--session-id",
		input.sessionId,
	];
	return parts.map(quoteShellArg).join(" ");
}

function renderHook(
	name: string,
	type: "pre_agent" | "notification" | "pre_tool" | "post_tool",
	match: string,
	command: string,
): string {
	return [
		"[[hooks]]",
		`name = ${JSON.stringify(name)}`,
		`type = ${JSON.stringify(type)}`,
		`match = ${JSON.stringify(match)}`,
		`command = ${JSON.stringify(command)}`,
		"timeout = 10.0",
	].join("\n");
}

/**
 * Vibe loads project hooks only from trusted project roots. Kanban passes the
 * generated attempt directory with `--add-dir`, which is implicitly trusted and
 * leaves both the task checkout and the user's Vibe configuration untouched.
 */
export function buildVibeHookConfigContent(input: VibeHookConfigInput): string {
	const startCommand = buildHookCommand(input, "to_in_progress", "Turn started", "pre_agent");
	const endCommand = buildHookCommand(input, "to_review", "Waiting for review", "turn_completed");
	const beforeToolCommand = buildPublicationHookCommand(input, "pre_tool");
	const afterToolCommand = buildPublicationHookCommand(input, "post_tool");
	const shellToolMatch = "re:bash|process_start";
	return `${[
		renderHook(`kanban-vibe-turn-start-${input.sessionId}`, "pre_agent", "main", startCommand),
		renderHook(`kanban-vibe-turn-end-${input.sessionId}`, "notification", "turn_completed", endCommand),
		renderHook(`kanban-vibe-before-tool-${input.sessionId}`, "pre_tool", shellToolMatch, beforeToolCommand),
		renderHook(`kanban-vibe-after-tool-${input.sessionId}`, "post_tool", shellToolMatch, afterToolCommand),
	].join("\n\n")}\n`;
}
