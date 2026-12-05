import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { exportOpenCodeSession } from "../../../src/terminal/opencode-integration";
import { parseOpenCodeExport } from "../../../src/transcript/opencode-transcript";

/**
 * AA-ACTIVITY: OpenCode's exported session is the transcript source for an
 * OpenCode card, so these fixtures mirror what the pinned release (1.19.6)
 * actually prints for a real task session: `{ info, messages }` with each
 * message holding `info` plus `parts`, and tool parts owning their own
 * `{ status, input, output, title, time }` state.
 */

function exportPayload(overrides: Record<string, unknown> = {}): Record<string, unknown> {
	return {
		info: { id: "ses_task1", directory: "/repo", title: "Fix the flaky test", time: { created: 1, updated: 2 } },
		messages: [
			{
				info: { id: "msg_u1", role: "user", sessionID: "ses_task1", time: { created: 1000 } },
				parts: [
					{ type: "text", text: "Fix the flaky test.", id: "prt_u1", sessionID: "ses_task1", messageID: "msg_u1" },
					// Injected context is what the model sees, not the transcript.
					{
						type: "text",
						text: "SYNTHETIC",
						synthetic: true,
						id: "prt_syn",
						sessionID: "ses_task1",
						messageID: "msg_u1",
					},
				],
			},
			{
				info: {
					id: "msg_a1",
					role: "assistant",
					sessionID: "ses_task1",
					time: { created: 2000, completed: 5000 },
					finish: "tool-calls",
				},
				parts: [
					{ type: "step-start", id: "prt_s1", sessionID: "ses_task1", messageID: "msg_a1", snapshot: "abc" },
					{
						type: "reasoning",
						text: "Read the test first.",
						time: { start: 2100, end: 2200 },
						id: "prt_r1",
						sessionID: "ses_task1",
						messageID: "msg_a1",
					},
					{
						type: "tool",
						tool: "read",
						callID: "call_1",
						id: "prt_t1",
						sessionID: "ses_task1",
						messageID: "msg_a1",
						state: {
							status: "completed",
							input: { filePath: "/repo/test/flaky.test.ts" },
							metadata: {},
							output: "1 + 1 === 2",
							title: "test/flaky.test.ts",
							time: { start: 2300, end: 2400 },
						},
					},
					{
						type: "patch",
						id: "prt_p1",
						sessionID: "ses_task1",
						messageID: "msg_a1",
						hash: "abc",
						files: ["test/flaky.test.ts"],
					},
					{
						type: "step-finish",
						reason: "tool-calls",
						tokens: { total: 100 },
						cost: 0,
						id: "prt_f1",
						sessionID: "ses_task1",
						messageID: "msg_a1",
					},
				],
			},
			{
				info: { id: "msg_a2", role: "assistant", sessionID: "ses_task1", time: { created: 6000 } },
				parts: [
					{
						type: "tool",
						tool: "bash",
						callID: "call_2",
						id: "prt_t2",
						sessionID: "ses_task1",
						messageID: "msg_a2",
						state: { status: "running", input: { command: "npm test" } },
					},
				],
			},
		],
		...overrides,
	};
}

describe("parseOpenCodeExport", () => {
	it("keeps the parts a reader wants and drops OpenCode's bookkeeping", () => {
		const page = parseOpenCodeExport({ ok: true, payload: exportPayload(), error: null });

		expect(page.sessionId).toBe("ses_task1");
		expect(page.entries.map((entry) => entry.id)).toEqual(["prt_u1", "prt_r1", "prt_t1", "prt_t2"]);
		expect(page.entries[0]).toMatchObject({ kind: "user", text: "Fix the flaky test.", ts: 1000 });
		expect(page.entries[1]).toMatchObject({ kind: "thinking", text: "Read the test first." });
		expect(page.entries[2]).toMatchObject({
			kind: "tool",
			toolName: "read",
			toolCallId: "call_1",
			toolStatus: "completed",
			toolInput: "filePath: /repo/test/flaky.test.ts",
			toolOutput: "1 + 1 === 2",
		});
		// A call whose state has not landed yet is shown as running, which is
		// exactly how the agent has it.
		expect(page.entries[3]).toMatchObject({
			toolName: "bash",
			toolStatus: "running",
			toolInput: "npm test",
			toolOutput: null,
		});
		expect(page.droppedRecords).toBe(false);
	});

	it("shows a failed tool state as failed output and an assistant text part as assistant", () => {
		const payload = exportPayload({
			messages: [
				{
					info: { id: "msg_a1", role: "assistant", sessionID: "ses_task1", time: { created: 1 } },
					parts: [
						{
							type: "tool",
							tool: "bash",
							callID: "call_x",
							id: "prt_x",
							state: { status: "error", input: { command: "npm run check" }, error: "typecheck failed" },
						},
						{ type: "text", text: "I could not run the check.", id: "prt_a1", messageID: "msg_a1" },
					],
				},
			],
		});

		const page = parseOpenCodeExport({ ok: true, payload, error: null });

		expect(page.entries[0]).toMatchObject({ toolStatus: "failed", toolOutput: "typecheck failed" });
		expect(page.entries[1]).toMatchObject({ kind: "assistant", text: "I could not run the check." });
	});

	it("bounds the entry count and reports older entries exist", () => {
		const page = parseOpenCodeExport({ ok: true, payload: exportPayload(), error: null }, { maxRecords: 2 });

		expect(page.entries.map((entry) => entry.id)).toEqual(["prt_t1", "prt_t2"]);
		expect(page.droppedRecords).toBe(true);
	});

	it("reads an empty page when the export itself failed", () => {
		expect(parseOpenCodeExport({ ok: false, payload: null, error: "Session not found" })).toEqual({
			entries: [],
			droppedRecords: false,
			sessionId: null,
		});
	});
});

describe("exportOpenCodeSession", () => {
	let dir = "";

	beforeEach(async () => {
		dir = await mkdtemp(join(tmpdir(), "kanban-opencode-export-"));
	});

	afterEach(async () => {
		await rm(dir, { recursive: true, force: true });
	});

	/** A fake `opencode` that behaves like the pinned CLI for the export command. */
	async function fakeCli(body: string): Promise<string> {
		const path = join(dir, "opencode");
		await writeFile(path, `#!/bin/sh\n${body}\n`, { mode: 0o755 });
		return path;
	}

	it("runs the documented `export <id> --pure` form and parses the JSON", async () => {
		const record = join(dir, "argv.txt");
		const cli = await fakeCli(
			`for a in "$@"; do printf '%s\n' "$a"; done > ${record}\ncat ${join(dir, "payload.json")}`,
		);
		await writeFile(join(dir, "payload.json"), JSON.stringify(exportPayload()), "utf8");

		const result = await exportOpenCodeSession({ sessionId: "ses_task1", binary: cli, cwd: dir });

		expect(result.ok).toBe(true);
		expect(Object.keys(result.payload ?? {})).toEqual(["info", "messages"]);
		// `--pure` matters: an export must not load Kanban's own plugin and
		// re-emit hook events for what is only a read.
		expect((await readFile(record, "utf8")).split("\n")).toEqual(["export", "ses_task1", "--pure", ""]);
	});

	it("refuses an unknown session id with the CLI's own line", async () => {
		const cli = await fakeCli("printf 'Session not found' >&2; exit 1");

		const result = await exportOpenCodeSession({ sessionId: "ses_missing", binary: cli, cwd: dir });

		expect(result.ok).toBe(false);
		expect(result.error).toContain("Session not found");
	});

	it("reports a history too large to read instead of a corrupt one", async () => {
		const cli = await fakeCli("printf '%s' \"$(head -c 4000 /dev/zero | tr '\\0' 'x')\"");

		const result = await exportOpenCodeSession({ sessionId: "ses_task1", binary: cli, cwd: dir, maxOutputBytes: 64 });

		expect(result.ok).toBe(false);
		expect(result.error).toContain("larger than Kanban reads");
	});

	it("kills a hung export instead of holding the request open", async () => {
		const cli = await fakeCli("sleep 5");

		const result = await exportOpenCodeSession({ sessionId: "ses_task1", binary: cli, cwd: dir, timeoutMs: 150 });

		expect(result.ok).toBe(false);
		expect(result.error).toContain("timed out");
	}, 10_000);

	it("rejects a selector that is not shaped like a session id without spawning", async () => {
		const result = await exportOpenCodeSession({ sessionId: "rm -rf /", binary: join(dir, "missing"), cwd: dir });

		expect(result.ok).toBe(false);
		expect(result.error).toContain("Not an OpenCode session id");
	});
});
