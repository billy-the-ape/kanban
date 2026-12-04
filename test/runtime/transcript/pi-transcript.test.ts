import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { parsePiSessionLines, readPiSessionId, readPiTranscript } from "../../../src/transcript/pi-transcript";

/**
 * AA-ACTIVITY: the Pi transcript parser is what turns Pi's own session records
 * into Activity rows, so these tests are written against record shapes taken
 * from Pi's published types (`SessionEntry`, `ToolResultMessage`) and from real
 * Kanban task sessions, not from invented field names.
 */

function header(id: string, cwd = "/repo"): string {
	return JSON.stringify({
		type: "session",
		version: 3,
		id,
		timestamp: "2026-12-04T21:08:44.297Z",
		cwd,
	});
}

function messageRecord(id: string, timestamp: string, message: Record<string, unknown>): string {
	return JSON.stringify({ type: "message", id, parentId: null, timestamp, message });
}

function toolCall(id: string, name: string, args: Record<string, unknown>) {
	return { type: "toolCall", id, name, arguments: args };
}

describe("parsePiSessionLines", () => {
	it("keeps the record order a reader expects: prompt, thought, text, tool call", () => {
		const lines = [
			header("kanban-abc"),
			messageRecord("u1", "2026-12-04T21:08:44.625Z", {
				role: "user",
				content: [{ type: "text", text: "Fix the flaky test." }],
			}),
			messageRecord("a1", "2026-12-04T21:08:50.000Z", {
				role: "assistant",
				content: [
					{ type: "thinking", thinking: "Let me read the file first." },
					{ type: "text", text: "Reading the spec." },
					toolCall("call_1", "read", { path: "test/flaky.test.ts" }),
				],
				stopReason: "toolUse",
			}),
			messageRecord("r1", "2026-12-04T21:08:51.000Z", {
				role: "toolResult",
				toolCallId: "call_1",
				toolName: "read",
				isError: false,
				content: [{ type: "text", text: "1 + 1 === 2" }],
			}),
		];

		const page = parsePiSessionLines(lines);

		expect(page.entries.map((entry) => entry.kind)).toEqual(["user", "thinking", "assistant", "tool"]);
		expect(page.entries[0]).toMatchObject({
			id: "u1:t0",
			text: "Fix the flaky test.",
			ts: Date.parse("2026-12-04T21:08:44.625Z"),
		});
		// One entry per block, addressed by block index, so a retry of the same
		// record cannot collide with the ids the browser already paged by.
		expect(page.entries[1].id).toBe("a1:h0");
		expect(page.entries[2].id).toBe("a1:t1");
		expect(page.entries[3]).toMatchObject({
			id: "a1:c2",
			toolName: "read",
			toolCallId: "call_1",
			toolInput: "path: test/flaky.test.ts",
			// The result record in the same window closed the call.
			toolStatus: "completed",
			toolOutput: "1 + 1 === 2",
		});
	});

	it("leaves a call whose result has not landed yet as running", () => {
		const page = parsePiSessionLines([
			messageRecord("a1", "2026-12-04T21:08:50.000Z", {
				role: "assistant",
				content: [toolCall("call_1", "bash", { command: "npm test" })],
			}),
		]);

		expect(page.entries[0]).toMatchObject({ toolStatus: "running", toolOutput: null, toolInput: "npm test" });
	});

	it("closes a tool call with its own result instead of adding a second row", () => {
		const lines = [
			messageRecord("a1", "2026-12-04T21:08:50.000Z", {
				role: "assistant",
				content: [toolCall("call_1", "bash", { command: "npm test" })],
			}),
			messageRecord("r1", "2026-12-04T21:09:10.000Z", {
				role: "toolResult",
				toolCallId: "call_1",
				toolName: "bash",
				isError: true,
				content: [{ type: "text", text: "1 test failed" }],
			}),
		];

		const page = parsePiSessionLines(lines);

		expect(page.entries).toHaveLength(1);
		expect(page.entries[0]).toMatchObject({
			id: "a1:c0",
			toolStatus: "failed",
			toolOutput: "1 test failed",
			// The entry is dated by the call, which is when the reader saw it start.
			ts: Date.parse("2026-12-04T21:08:50.000Z"),
		});
	});

	it("keeps a result whose call fell outside the read window as its own entry", () => {
		const page = parsePiSessionLines([
			messageRecord("r9", "2026-12-04T21:09:10.000Z", {
				role: "toolResult",
				toolCallId: "call_older",
				toolName: "bash",
				isError: false,
				content: [{ type: "text", text: "done" }],
			}),
		]);

		expect(page.entries).toHaveLength(1);
		expect(page.entries[0]).toMatchObject({
			id: "r9",
			toolName: "bash",
			toolStatus: "completed",
			toolOutput: "done",
		});
	});

	it("renders Pi's own lifecycle records as notices and skips the rendered prompt", () => {
		const page = parsePiSessionLines([
			messageRecord("s1", "2026-12-04T21:08:44.625Z", { role: "system", content: "", sections: { rules: "…" } }),
			JSON.stringify({
				type: "model_change",
				id: "m1",
				parentId: null,
				timestamp: "2026-12-04T21:08:44.532Z",
				provider: "strata-local",
				modelId: "qwen-next",
			}),
			JSON.stringify({
				type: "thinking_level_change",
				id: "tl1",
				parentId: "m1",
				timestamp: "2026-12-04T21:08:44.532Z",
				thinkingLevel: "off",
			}),
			JSON.stringify({
				type: "compaction",
				id: "cp1",
				parentId: "tl1",
				timestamp: "2026-12-04T21:10:00.000Z",
				summary: "…",
				firstKeptEntryId: "u1",
				tokensBefore: 12000,
			}),
			// The model-facing twin of the record above, which must not appear twice.
			messageRecord("cs1", "2026-12-04T21:10:00.100Z", {
				role: "compactionSummary",
				summary: "…",
				tokensBefore: 12000,
			}),
		]);

		expect(page.entries.map((entry) => entry.kind)).toEqual(["notice", "notice"]);
		expect(page.entries[0]?.text).toBe("Pi switched the model to strata-local/qwen-next.");
		expect(page.entries[1]?.text).toContain("compacted");
	});

	it("shows a `!bash` run and survives a partially written last line", () => {
		const page = parsePiSessionLines([
			JSON.stringify({
				type: "message",
				id: "b1",
				parentId: null,
				timestamp: "2026-12-04T21:11:00.000Z",
				message: {
					role: "bashExecution",
					command: "git status",
					output: "clean",
					exitCode: 0,
					cancelled: false,
					truncated: false,
					timestamp: 1,
				},
			}),
			'{"type":"message","id":"half"',
		]);

		expect(page.entries).toHaveLength(1);
		expect(page.entries[0]).toMatchObject({
			toolName: "bash",
			toolInput: "git status",
			toolOutput: "clean",
			toolStatus: "completed",
		});
	});
});

describe("readPiTranscript", () => {
	let dir = "";

	beforeEach(async () => {
		dir = await mkdtemp(join(tmpdir(), "kanban-pi-transcript-"));
	});

	afterEach(async () => {
		await rm(dir, { recursive: true, force: true });
	});

	it("reads the header session id and the tail of a long history", async () => {
		const sessionFile = join(dir, "session.jsonl");
		const lines = [header("kanban-abc")];
		for (let i = 0; i < 40; i += 1) {
			lines.push(
				messageRecord(`a${i}`, `2026-12-04T21:${String(i).padStart(2, "0")}:00.000Z`, {
					role: "assistant",
					content: [{ type: "text", text: `step ${i}` }],
				}),
			);
		}
		await writeFile(sessionFile, `${lines.join("\n")}\n`, "utf8");

		const page = await readPiTranscript({ sessionFile, maxBytes: 4096, maxRecords: 10 });

		expect(page.sessionId).toBe("kanban-abc");
		// Only the newest records are read, and the reader is told older ones exist.
		expect(page.entries).toHaveLength(10);
		expect(page.entries.at(-1)?.text).toBe("step 39");
		expect(page.entries[0]?.text).toBe("step 30");
		expect(page.droppedRecords).toBe(true);
		expect(await readPiSessionId(sessionFile)).toBe("kanban-abc");
	});

	it("reports no dropped records for a short history and no id for a missing file", async () => {
		const short = join(dir, "short.jsonl");
		await writeFile(
			short,
			`${header("kanban-x")}\n${messageRecord("a1", "2026-12-04T21:00:00.000Z", { role: "assistant", content: "hi" })}\n`,
			"utf8",
		);

		const page = await readPiTranscript({ sessionFile: short });
		expect(page.droppedRecords).toBe(false);
		expect(page.entries.map((entry) => entry.text)).toEqual(["hi"]);

		expect((await readPiTranscript({ sessionFile: join(dir, "nope.jsonl") })).entries).toEqual([]);
		expect(await readPiSessionId(join(dir, "nope.jsonl"))).toBeNull();
	});

	it("does not read past the byte bound on a session with huge tool output", async () => {
		const sessionFile = join(dir, "huge.jsonl");
		const lines = [header("kanban-big")];
		for (let i = 0; i < 200; i += 1) {
			lines.push(
				messageRecord(`r${i}`, "2026-12-04T22:00:00.000Z", {
					role: "toolResult",
					toolCallId: `call_${i}`,
					toolName: "read",
					isError: false,
					// 4 KB of output per record, so 200 records are under a megabyte.
					content: [{ type: "text", text: "x".repeat(4096) }],
				}),
			);
		}
		await writeFile(sessionFile, `${lines.join("\n")}\n`, "utf8");
		const size = Number((await readFile(sessionFile, "utf8")).length);

		const page = await readPiTranscript({ sessionFile, maxBytes: 64 * 1024, maxRecords: 5_000 });

		expect(size).toBeGreaterThan(64 * 1024);
		expect(page.entries.length).toBeGreaterThan(0);
		expect(page.entries.length).toBeLessThan(200);
		expect(page.droppedRecords).toBe(true);
	});
});
