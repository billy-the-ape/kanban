import { writeFileSync } from "node:fs";

import { describe, expect, it } from "vitest";

import { getKanbaniMcpSettingsPath, loadKanbaniMcpSettings, saveKanbaniMcpSettings } from "../../../src/mcp/settings";
import { createTempDir } from "../../utilities/temp-dir";

describe.sequential("Kanbani MCP settings", () => {
	it("defaults to disabled and persists enable/disable changes", async () => {
		const temp = createTempDir("kanban-mcp-settings-");
		const previousHome = process.env.KANBAN_HOME_DIR;
		process.env.KANBAN_HOME_DIR = temp.path;
		try {
			const initial = await loadKanbaniMcpSettings();
			expect(initial.enabled).toBe(false);
			expect(initial.path).toBe(getKanbaniMcpSettingsPath());

			const enabled = await saveKanbaniMcpSettings({ enabled: true });
			expect(enabled.enabled).toBe(true);
			expect((await loadKanbaniMcpSettings()).enabled).toBe(true);

			const disabled = await saveKanbaniMcpSettings({ enabled: false });
			expect(disabled.enabled).toBe(false);
			expect((await loadKanbaniMcpSettings()).enabled).toBe(false);
		} finally {
			if (previousHome === undefined) {
				delete process.env.KANBAN_HOME_DIR;
			} else {
				process.env.KANBAN_HOME_DIR = previousHome;
			}
			temp.cleanup();
		}
	});

	it("fails closed when the settings file is malformed", async () => {
		const temp = createTempDir("kanban-mcp-settings-invalid-");
		const previousHome = process.env.KANBAN_HOME_DIR;
		process.env.KANBAN_HOME_DIR = temp.path;
		try {
			writeFileSync(getKanbaniMcpSettingsPath(), "not json", "utf8");
			await expect(loadKanbaniMcpSettings()).rejects.toThrow("Failed to parse Kanbani MCP settings");
		} finally {
			if (previousHome === undefined) {
				delete process.env.KANBAN_HOME_DIR;
			} else {
				process.env.KANBAN_HOME_DIR = previousHome;
			}
			temp.cleanup();
		}
	});
});
