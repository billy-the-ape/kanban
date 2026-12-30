import { describe, expect, it } from "vitest";

import { parseVibeJsonlLines } from "../../../src/transcript/vibe-transcript";

/**
 * AA-ACTIVITY: the Vibe transcript parser turns Vibe's unified journal records
 * and legacy messages.jsonl into normalized Activity entries. These tests are
 * written against record shapes captured from real Vibe 3.2.9 sessions.
 */

describe("parseVibeJsonlLines (unified)", () => {
	it("parses command_reserved as a user message", () => {
		const lines = [
			JSON.stringify({
				sequence: 1,
				type: "command_reserved",
				payload: {
					params: {
						message: [{ text: "Fix the flaky test." }],
					},
				},
				createdAt: 1700000000000,
			}),
		];

		const page = parseVibeJsonlLines(lines, { layout: "unified" });

		expect(page.entries).toHaveLength(1);
		expect(page.entries[0]).toMatchObject({
			kind: "user",
			text: "Fix the flaky test.",
			ts: 1700000000000,
		});
		expect(page.recordCount).toBe(1);
		expect(page.omittedRecords).toBe(0);
		expect(page.warnings).toHaveLength(0);
	});

	it("parses projection_delta effect entries as tool calls", () => {
		const lines = [
			JSON.stringify({
				sequence: 5,
				type: "projection_delta",
				payload: {
					delta: [
						{
							op: "append_entry",
							entry: {
								id: "effect-abc123",
								type: "effect",
								toolName: "read",
								toolCallId: "call_xyz",
								createdAt: 1700000001000,
								input: { path: "src/test.ts" },
								state: { status: "running", outputText: "" },
							},
						},
					],
				},
			}),
		];

		const page = parseVibeJsonlLines(lines, { layout: "unified" });

		expect(page.entries).toHaveLength(1);
		expect(page.entries[0]).toMatchObject({
			kind: "tool",
			toolName: "read",
			toolCallId: "call_xyz",
			toolInput: "path: src/test.ts",
			toolStatus: "running",
		});
	});

	it("parses every op of a multi-op projection_delta record", () => {
		const lines = [
			JSON.stringify({
				sequence: 6,
				type: "projection_delta",
				payload: {
					delta: [
						{
							op: "append_entry",
							entry: {
								id: "msg-1",
								type: "message",
								role: "assistant",
								content: "I will read the file.",
								createdAt: 1700000001500,
							},
						},
						{
							op: "append_entry",
							entry: {
								id: "effect-1",
								type: "effect",
								toolName: "read",
								toolCallId: "call-1",
								createdAt: 1700000001600,
								input: { path: "src/test.ts" },
								state: { status: "running", outputText: "" },
							},
						},
						{
							op: "append_entry",
							entry: {
								id: "effect-2",
								type: "effect",
								toolName: "read",
								toolCallId: "call-2",
								createdAt: 1700000001700,
								input: { path: "src/other.ts" },
								state: { status: "completed", outputText: "done" },
							},
						},
					],
				},
			}),
		];

		const page = parseVibeJsonlLines(lines, { layout: "unified" });

		expect(page.entries).toHaveLength(3);
		expect(page.entries[0]).toMatchObject({ kind: "assistant", text: "I will read the file." });
		expect(page.entries[1]).toMatchObject({ kind: "tool", toolCallId: "call-1", toolStatus: "running" });
		expect(page.entries[2]).toMatchObject({ kind: "tool", toolCallId: "call-2", toolStatus: "completed" });
		expect(page.omittedRecords).toBe(0);
	});

	it("closes a pending tool call when action_result arrives", () => {
		const lines = [
			JSON.stringify({
				sequence: 4,
				type: "action_intent",
				payload: {
					action_id: "act-123",
					kind: "tool",
					request: { tool: "read", input: { path: "src/test.ts" } },
				},
				createdAt: 1700000000500,
			}),
			JSON.stringify({
				sequence: 8,
				type: "action_result",
				payload: {
					action_id: "act-123",
					result: {
						result: {
							output: { type: "text", text: "file contents here" },
						},
					},
				},
				createdAt: 1700000002000,
			}),
		];

		const page = parseVibeJsonlLines(lines, { layout: "unified" });

		expect(page.entries).toHaveLength(1);
		expect(page.entries[0]).toMatchObject({
			kind: "tool",
			toolName: "read",
			toolCallId: "act-123",
			toolStatus: "completed",
			toolOutput: "file contents here",
		});
	});

	it("parses compaction records as notices", () => {
		const lines = [
			JSON.stringify({
				sequence: 10,
				type: "compaction",
				payload: {},
				createdAt: 1700000003000,
			}),
		];

		const page = parseVibeJsonlLines(lines, { layout: "unified" });

		expect(page.entries).toHaveLength(1);
		expect(page.entries[0]).toMatchObject({
			kind: "notice",
			text: expect.stringContaining("compacted"),
		});
	});

	it("reports unknown record types as warnings", () => {
		const lines = [
			JSON.stringify({
				sequence: 1,
				type: "some_future_record_type",
				payload: {},
				recovery_journal_record_version: 99,
			}),
		];

		const page = parseVibeJsonlLines(lines, { layout: "unified" });

		expect(page.entries).toHaveLength(0);
		expect(page.warnings).toHaveLength(1);
		expect(page.warnings[0]).toContain("some_future_record_type");
	});

	it("handles partially written final lines", () => {
		const lines = [
			JSON.stringify({
				sequence: 1,
				type: "command_reserved",
				payload: { params: { message: [{ text: "Hello" }] } },
			}),
			'{"sequence":2,"type":"projection_delta","payload":', // truncated
		];

		const page = parseVibeJsonlLines(lines, { layout: "unified" });

		expect(page.entries).toHaveLength(1);
		expect(page.omittedRecords).toBe(1);
		expect(page.warnings.some((w) => w.includes("Unparseable"))).toBe(true);
	});
});

describe("parseVibeJsonlLines (legacy)", () => {
	it("parses legacy user and assistant messages", () => {
		const lines = [
			JSON.stringify({
				id: "msg-1",
				role: "user",
				content: "Fix the bug.",
				timestamp: 1700000000000,
			}),
			JSON.stringify({
				id: "msg-2",
				role: "assistant",
				content: [{ type: "text", text: "I'll fix it." }],
				timestamp: 1700000001000,
			}),
		];

		const page = parseVibeJsonlLines(lines, { layout: "legacy" });

		expect(page.entries).toHaveLength(2);
		expect(page.entries[0]).toMatchObject({ kind: "user", text: "Fix the bug." });
		expect(page.entries[1]).toMatchObject({ kind: "assistant", text: "I'll fix it." });
	});

	it("parses legacy tool calls and results", () => {
		const lines = [
			JSON.stringify({
				id: "msg-1",
				role: "assistant",
				content: [{ type: "tool_call", id: "call-1", name: "read", arguments: { path: "src/test.ts" } }],
				timestamp: 1700000000000,
			}),
			JSON.stringify({
				id: "msg-2",
				role: "toolResult",
				toolCallId: "call-1",
				toolName: "read",
				isError: false,
				content: [{ type: "text", text: "file contents" }],
				timestamp: 1700000001000,
			}),
		];

		const page = parseVibeJsonlLines(lines, { layout: "legacy" });

		expect(page.entries).toHaveLength(1);
		expect(page.entries[0]).toMatchObject({
			kind: "tool",
			toolName: "read",
			toolCallId: "call-1",
			toolStatus: "completed",
			toolOutput: "file contents",
		});
	});

	it("skips system records", () => {
		const lines = [
			JSON.stringify({
				id: "sys-1",
				role: "system",
				content: "You are a helpful assistant.",
			}),
			JSON.stringify({
				id: "msg-1",
				role: "user",
				content: "Hello",
			}),
		];

		const page = parseVibeJsonlLines(lines, { layout: "legacy" });

		expect(page.entries).toHaveLength(1);
		expect(page.entries[0].kind).toBe("user");
	});
});
