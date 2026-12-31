import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { describe, expect, it } from "vitest";

import { createHomeAgentSessionId } from "../../src/core/home-agent-session";
import { appendSystemPrompt, resolveTaskAgentSystemPromptAppend } from "../../src/prompts/task-agent-system-prompt";
import { createTempDir } from "../utilities/temp-dir";

describe("appendSystemPrompt", () => {
	it("leaves the base untouched when there is nothing to append", () => {
		expect(appendSystemPrompt("base prompt", null)).toBe("base prompt");
	});

	it("joins the base and the appended text with a blank line", () => {
		expect(appendSystemPrompt("base prompt", "extra instructions")).toBe("base prompt\n\nextra instructions");
	});

	it("uses the appended text alone when the base is blank", () => {
		expect(appendSystemPrompt("  ", "extra instructions")).toBe("extra instructions");
	});
});

describe("resolveTaskAgentSystemPromptAppend", () => {
	it("returns the configured text for task sessions and none for home agent sessions", async () => {
		const home = createTempDir("kanban-task-agent-system-prompt-resolve-");
		const previousHome = process.env.HOME;
		const previousUserProfile = process.env.USERPROFILE;
		process.env.HOME = home.path;
		process.env.USERPROFILE = home.path;
		try {
			expect(await resolveTaskAgentSystemPromptAppend("task-1")).toBeNull();

			const configDir = join(home.path, ".cline", "kanban");
			mkdirSync(configDir, { recursive: true });
			writeFileSync(join(configDir, "config.json"), JSON.stringify({ taskAgentSystemPrompt: "Be concise." }));

			expect(await resolveTaskAgentSystemPromptAppend("task-1")).toBe("Be concise.");
			expect(await resolveTaskAgentSystemPromptAppend(createHomeAgentSessionId("workspace-1", "cline"))).toBeNull();
		} finally {
			if (previousHome === undefined) {
				delete process.env.HOME;
			} else {
				process.env.HOME = previousHome;
			}
			if (previousUserProfile === undefined) {
				delete process.env.USERPROFILE;
			} else {
				process.env.USERPROFILE = previousUserProfile;
			}
			home.cleanup();
		}
	});
});
