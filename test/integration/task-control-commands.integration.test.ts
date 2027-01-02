import { spawnSync } from "node:child_process";
import { createRequire } from "node:module";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";

import { describe, expect, it } from "vitest";

const requireFromHere = createRequire(import.meta.url);

function resolveTsxLoaderImportSpecifier(): string {
	return pathToFileURL(requireFromHere.resolve("tsx")).href;
}

describe("task control CLI commands", () => {
	it("registers create-and-start, pause, resume, return-to-backlog, and send commands", () => {
		const result = spawnSync(
			process.execPath,
			["--import", resolveTsxLoaderImportSpecifier(), resolve(process.cwd(), "src/cli.ts"), "task", "--help"],
			{
				encoding: "utf8",
			},
		);

		expect(result.status).toBe(0);
		expect(result.stdout).toContain("create-and-start");
		expect(result.stdout).toContain("pause");
		expect(result.stdout).toContain("resume");
		expect(result.stdout).toContain("return-to-backlog");
		expect(result.stdout).toContain("send");
	});
});
