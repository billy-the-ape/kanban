import { writeFileSync } from "node:fs";
import { join } from "node:path";

import { describe, expect, it } from "vitest";

import { createCliTaskClient } from "../../../src/mcp/cli-client";
import { createTempDir } from "../../utilities/temp-dir";

describe("Kanbani CLI task client", () => {
	it("invokes the CLI with task argv and parses JSON", async () => {
		const temp = createTempDir("kanban-mcp-cli-client-");
		try {
			const entrypoint = join(temp.path, "fixture.mjs");
			writeFileSync(entrypoint, "console.log(JSON.stringify({ ok: true, args: process.argv.slice(2) }));\n", "utf8");
			const client = createCliTaskClient({ entrypoint, execArgv: [], timeoutMs: 2_000 });
			const result = (await client.run(["list", "--project-path", "/repo"], temp.path)) as {
				args: string[];
			};
			expect(result.args).toEqual(["task", "list", "--project-path", "/repo"]);
		} finally {
			temp.cleanup();
		}
	});

	it("returns structured CLI errors instead of hiding them", async () => {
		const temp = createTempDir("kanban-mcp-cli-error-");
		try {
			const entrypoint = join(temp.path, "fixture.mjs");
			writeFileSync(
				entrypoint,
				"console.log(JSON.stringify({ ok: false, error: 'missing task' })); process.exit(1);\n",
				"utf8",
			);
			const client = createCliTaskClient({ entrypoint, execArgv: [], timeoutMs: 2_000 });
			await expect(client.run(["start", "--task-id", "missing"], temp.path)).resolves.toEqual({
				ok: false,
				error: "missing task",
			});
		} finally {
			temp.cleanup();
		}
	});
});
