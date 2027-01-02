import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { z } from "zod";

import type { RuntimeKanbaniMcpSettingsResponse } from "../core/api-contract";
import { lockedFileSystem } from "../fs/locked-file-system";
import { resolveRuntimeHomePath } from "../state/runtime-home-paths";

const settingsFileSchema = z.object({
	enabled: z.boolean().optional(),
});

export function getKanbaniMcpSettingsPath(): string {
	return join(resolveRuntimeHomePath(), "mcp-settings.json");
}

function isMissingFile(error: unknown): boolean {
	return typeof error === "object" && error !== null && "code" in error && error.code === "ENOENT";
}

/**
 * Kanbani MCP is opt-in. The setting is deliberately separate from Cline's
 * MCP server list: it controls this Kanban CLI server, not Cline's agents.
 */
export async function loadKanbaniMcpSettings(): Promise<RuntimeKanbaniMcpSettingsResponse> {
	const path = getKanbaniMcpSettingsPath();
	let raw: string;
	try {
		raw = await readFile(path, "utf8");
	} catch (error) {
		if (isMissingFile(error)) {
			return { enabled: false, path };
		}
		throw error;
	}

	let parsedJson: unknown;
	try {
		parsedJson = JSON.parse(raw) as unknown;
	} catch (error) {
		const details = error instanceof Error ? error.message : String(error);
		throw new Error(`Failed to parse Kanbani MCP settings at "${path}": ${details}`);
	}
	const parsed = settingsFileSchema.safeParse(parsedJson);
	if (!parsed.success) {
		throw new Error(`Invalid Kanbani MCP settings at "${path}". Enable or disable the server from Kanban Settings.`);
	}
	return { enabled: parsed.data.enabled ?? false, path };
}

export async function saveKanbaniMcpSettings(input: { enabled: boolean }): Promise<RuntimeKanbaniMcpSettingsResponse> {
	const path = getKanbaniMcpSettingsPath();
	await lockedFileSystem.writeJsonFileAtomic(path, { enabled: input.enabled });
	return { enabled: input.enabled, path };
}
