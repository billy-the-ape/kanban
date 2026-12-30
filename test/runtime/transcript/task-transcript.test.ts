import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import {
	type RuntimeTranscriptEntry,
	TRANSCRIPT_PAGE_ENTRY_LIMIT,
	TRANSCRIPT_TEXT_ENTRY_LIMIT,
	TRANSCRIPT_TOOL_OUTPUT_LIMIT,
} from "../../../src/core/api-contract";
import { derivePiSessionId, getPiTaskSessionDir } from "../../../src/terminal/pi-session-options";
import { getVibeTaskSessionDir } from "../../../src/terminal/vibe-session-options";
import {
	readTaskTranscriptPage,
	resolveTranscriptPageLimit,
	selectTranscriptPage,
} from "../../../src/transcript/task-transcript";

/**
 * AA-ACTIVITY: these are the guarantees the browser panel is built on: page by
 * stable id without duplicates, one task's page never containing another task's
 * output, and every bound (page size, entry size, readable history) reported
 * rather than exceeded.
 */

function entry(id: string, text: string): RuntimeTranscriptEntry {
	return {
		id,
		kind: "assistant",
		ts: 1000,
		text,
		textTruncated: false,
		toolName: null,
		toolCallId: null,
		toolInput: null,
		toolInputTruncated: false,
		toolOutput: null,
		toolOutputTruncated: false,
		toolStatus: null,
	};
}

const entries = Array.from({ length: 25 }, (_, i) => entry(`e${i}`, `step ${i}`));

describe("selectTranscriptPage", () => {
	it("opens on the newest page and offers only what is older", () => {
		const page = selectTranscriptPage(entries, {});

		expect(page.entries.map((e) => e.id)).toEqual(Array.from({ length: 25 }, (_, i) => `e${i}`));
		expect(page.prevCursor).toBe("e0");
		expect(page.nextCursor).toBe("e24");
		expect(page.hasOlder).toBe(false);
		expect(page.hasNewer).toBe(false);
	});

	it("pages by cursor without repeating or skipping an entry", () => {
		const first = selectTranscriptPage(entries, { limit: 10 });
		expect(first.entries.map((e) => e.id)).toEqual([
			"e15",
			"e16",
			"e17",
			"e18",
			"e19",
			"e20",
			"e21",
			"e22",
			"e23",
			"e24",
		]);

		const second = selectTranscriptPage(entries, { before: first.prevCursor, limit: 10 });
		expect(second.entries.map((e) => e.id)).toEqual([
			"e5",
			"e6",
			"e7",
			"e8",
			"e9",
			"e10",
			"e11",
			"e12",
			"e13",
			"e14",
		]);
		expect(second.hasOlder).toBe(true);

		const third = selectTranscriptPage(entries, { before: second.prevCursor, limit: 10 });
		expect(third.entries.map((e) => e.id)).toEqual(["e0", "e1", "e2", "e3", "e4"]);
		expect(third.hasOlder).toBe(false);
	});

	it("catches up from a live cursor and reports what is still newer", () => {
		const live = selectTranscriptPage(entries, { after: "e20", limit: 2 });

		expect(live.entries.map((e) => e.id)).toEqual(["e21", "e22"]);
		expect(live.hasNewer).toBe(true);
		expect(live.hasOlder).toBe(true);
	});

	it("never repeats a page when a cursor is already gone from the window", () => {
		const stale = selectTranscriptPage(entries, { before: "e-gone", limit: 5 });
		expect(stale.cursorUnresolved).toBe(true);
		expect(stale.entries.map((e) => e.id)).toEqual(["e0", "e1", "e2", "e3", "e4"]);
		expect(stale.hasOlder).toBe(true);

		const behind = selectTranscriptPage(entries, { after: "gone", limit: 5 });
		expect(behind.cursorUnresolved).toBe(true);
		expect(behind.entries.map((e) => e.id)).toEqual(["e20", "e21", "e22", "e23", "e24"]);
	});

	it("clamps a page request to the contract bound", () => {
		expect(resolveTranscriptPageLimit(undefined)).toBe(40);
		expect(resolveTranscriptPageLimit(5_000)).toBe(TRANSCRIPT_PAGE_ENTRY_LIMIT);
		expect(resolveTranscriptPageLimit(0)).toBe(1);
	});
});

// The Pi session root resolves through os.homedir() at call time, so these
// tests own a temp HOME and never touch the developer's real ~/.cline.
let previousHome: string | undefined;
let previousUserProfile: string | undefined;
let tempHome = "";

beforeEach(async () => {
	tempHome = await mkdtemp(join(tmpdir(), "kanban-transcript-home-"));
	previousHome = process.env.HOME;
	previousUserProfile = process.env.USERPROFILE;
	process.env.HOME = tempHome;
	process.env.USERPROFILE = tempHome;
});

afterEach(async () => {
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
	await rm(tempHome, { recursive: true, force: true });
});

async function writePiSession(scope: { workspaceId: string; taskId: string }, records: string[]): Promise<void> {
	const dir = getPiTaskSessionDir(scope);
	await mkdir(dir, { recursive: true });
	const sessionId = derivePiSessionId(scope);
	const header = JSON.stringify({
		type: "session",
		version: 3,
		id: sessionId,
		timestamp: "2026-12-04T21:08:44.297Z",
		cwd: "/repo",
	});
	const body = records.map((record, index) => {
		const parsed = JSON.parse(record) as { message?: { role?: string } };
		const role = parsed.message?.role ?? "assistant";
		return JSON.stringify({
			type: "message",
			id: `${role[0]}${index}`,
			parentId: null,
			timestamp: `2026-12-04T21:${String(index).padStart(2, "0")}:00.000Z`,
			message: parsed.message,
		});
	});
	await writeFile(join(dir, `2026-12-04T21-08-44-297Z_${sessionId}.jsonl`), [header, ...body].join("\n"), "utf8");
}

const assistantRecord = (text: string) =>
	JSON.stringify({ message: { role: "assistant", content: [{ type: "text", text }] } });

const toolRecord = (_command: string, output: string) =>
	JSON.stringify({
		message: {
			role: "toolResult",
			toolCallId: "call_1",
			toolName: "bash",
			isError: false,
			content: [{ type: "text", text: output }],
		},
	});

async function writeVibeUnionSession(
	scope: { workspaceId: string; taskId: string },
	sessionId: string,
	journalLines: string[],
): Promise<void> {
	const sessionDir = getVibeTaskSessionDir(scope);
	const unifiedDir = join(sessionDir, "unified", sessionId);
	const generationDir = join(unifiedDir, "generations", "0000000000000000");
	const journalDir = join(unifiedDir, "journal");
	await mkdir(generationDir, { recursive: true });
	await mkdir(journalDir, { recursive: true });
	await writeFile(join(unifiedDir, "CURRENT"), JSON.stringify({ generation: "0000000000000000" }));
	await writeFile(join(journalDir, "0000000000000001.jsonl"), journalLines.join("\n"), "utf8");
}

const vibeUserRecord = (text: string) =>
	JSON.stringify({
		sequence: 1,
		type: "command_reserved",
		payload: { params: { message: [{ text }] } },
		createdAt: 1700000000000,
	});

describe("readTaskTranscriptPage", () => {
	it("tells an agent with no structured history to use the terminal", async () => {
		const page = await readTaskTranscriptPage({
			workspaceId: "ws1",
			taskId: "task1",
			agentId: "claude",
			externalSessionId: null,
		});

		expect(page.unsupported).toBe("agent");
		expect(page.entries).toEqual([]);
		expect(page.message).toContain("Open terminal");
	});

	it("reads the Pi session Kanban minted for this card and no other", async () => {
		const scope = { workspaceId: "ws-one", taskId: "task-1" };
		const other = { workspaceId: "ws-one", taskId: "task-2" };
		await writePiSession(scope, [assistantRecord("mine")]);
		await writePiSession(other, [assistantRecord("someone else's run")]);

		const page = await readTaskTranscriptPage({
			workspaceId: "ws-one",
			taskId: "task-1",
			agentId: "pi",
			externalSessionId: null,
		});

		expect(page.unsupported).toBeNull();
		expect(page.sessionId).toBe(derivePiSessionId(scope));
		expect(page.entries.map((e) => e.text)).toEqual(["mine"]);
		expect(page.message).toBeNull();
	});

	it("asks for the terminal when the card has no Pi session file yet", async () => {
		const page = await readTaskTranscriptPage({
			workspaceId: "ws-none",
			taskId: "task-none",
			agentId: "pi",
			externalSessionId: null,
		});

		expect(page.unsupported).toBe("session");
		expect(page.message).toContain("no Pi session file");
	});

	it("caps one entry's output and labels the cut", async () => {
		await writePiSession({ workspaceId: "ws-big", taskId: "task-big" }, [
			toolRecord("npm test", "x".repeat(TRANSCRIPT_TOOL_OUTPUT_LIMIT + 500)),
			assistantRecord("y".repeat(TRANSCRIPT_TEXT_ENTRY_LIMIT + 10)),
		]);

		const page = await readTaskTranscriptPage({
			workspaceId: "ws-big",
			taskId: "task-big",
			agentId: "pi",
			externalSessionId: null,
		});

		const tool = page.entries.find((e) => e.kind === "tool");
		expect(tool?.toolOutput).toHaveLength(TRANSCRIPT_TOOL_OUTPUT_LIMIT);
		expect(tool?.toolOutputTruncated).toBe(true);
		const text = page.entries.find((e) => e.kind === "assistant");
		expect(text?.text).toHaveLength(TRANSCRIPT_TEXT_ENTRY_LIMIT);
		expect(text?.textTruncated).toBe(true);
	});

	it("bounds a requested page even when the caller asks for everything", async () => {
		await writePiSession(
			{ workspaceId: "ws-many", taskId: "task-many" },
			Array.from({ length: TRANSCRIPT_PAGE_ENTRY_LIMIT + 20 }, (_, i) => assistantRecord(`step ${i}`)),
		);

		const page = await readTaskTranscriptPage({
			workspaceId: "ws-many",
			taskId: "task-many",
			agentId: "pi",
			externalSessionId: null,
			limit: 10_000,
		});

		expect(page.entries).toHaveLength(TRANSCRIPT_PAGE_ENTRY_LIMIT);
		expect(page.entries.at(-1)?.text).toBe(`step ${TRANSCRIPT_PAGE_ENTRY_LIMIT + 19}`);
		expect(page.hasOlder).toBe(true);
	});

	it("reads an OpenCode card's own session through its bound session id", async () => {
		const payload = {
			info: { id: "ses_bound" },
			messages: [
				{
					info: { id: "msg_1", role: "assistant", time: { created: 1 } },
					parts: [{ type: "text", text: "Exported answer.", id: "prt_1" }],
				},
			],
		};
		let seen: { sessionId: string; binary: string } | null = null;

		const page = await readTaskTranscriptPage({
			workspaceId: "ws-oc",
			taskId: "task-oc",
			agentId: "opencode",
			externalSessionId: "ses_bound",
			workspacePath: null,
			deps: {
				exportOpenCodeSession: async (input) => {
					seen = { sessionId: input.sessionId, binary: input.binary };
					return { ok: true, payload, error: null };
				},
			},
		});

		expect(seen).toEqual({ sessionId: "ses_bound", binary: "opencode" });
		expect(page.sessionId).toBe("ses_bound");
		expect(page.entries.map((e) => e.text)).toEqual(["Exported answer."]);
	});

	it("refuses to bind an OpenCode card that has never reported a session", async () => {
		const page = await readTaskTranscriptPage({
			workspaceId: "ws-oc2",
			taskId: "task-oc2",
			agentId: "opencode",
			externalSessionId: null,
		});

		expect(page.unsupported).toBe("session");
		expect(page.message).toContain("session id");
	});

	it("rejects an export that names a different session than the card is bound to", async () => {
		const page = await readTaskTranscriptPage({
			workspaceId: "ws-oc3",
			taskId: "task-oc3",
			agentId: "opencode",
			externalSessionId: "ses_mine",
			deps: {
				exportOpenCodeSession: async () => ({
					ok: true,
					payload: {
						info: { id: "ses_someone_elses" },
						messages: [
							{
								info: { id: "msg_1", role: "assistant", time: { created: 1 } },
								parts: [{ type: "text", text: "another card", id: "prt_x" }],
							},
						],
					},
					error: null,
				}),
			},
		});

		expect(page.unsupported).toBe("session");
		expect(page.entries).toEqual([]);
		expect(page.message).toContain("instead of this task");
	});

	it("falls back to the terminal when the export itself fails", async () => {
		const page = await readTaskTranscriptPage({
			workspaceId: "ws-oc4",
			taskId: "task-oc4",
			agentId: "opencode",
			externalSessionId: "ses_broken",
			deps: {
				exportOpenCodeSession: async () => ({ ok: false, payload: null, error: "Session not found" }),
			},
		});

		expect(page.unsupported).toBe("history");
		expect(page.message).toContain("Session not found");
		expect(page.entries).toEqual([]);
	});

	it("does not report older Vibe activity for a partially written final journal line", async () => {
		const scope = { workspaceId: "ws-vibe", taskId: "task-vibe" };
		const sessionId = "5df4e408-b38c-4449-839a-eee13d3afe4b";
		await writeVibeUnionSession(scope, sessionId, [
			vibeUserRecord("Hello"),
			'{"sequence":2,"type":"projection_delta","payload":', // truncated
		]);

		const page = await readTaskTranscriptPage({
			workspaceId: "ws-vibe",
			taskId: "task-vibe",
			agentId: "vibe",
			externalSessionId: sessionId,
		});

		expect(page.unsupported).toBeNull();
		expect(page.entries).toHaveLength(1);
		// A live journal's partial final line is a warning, not older work.
		expect(page.hasOlder).toBe(false);
		expect(page.message).toContain("could not be read");
		expect(page.message).toContain("Unparseable");
	});

	it("surfaces unknown Vibe record warnings on the supported path", async () => {
		const scope = { workspaceId: "ws-vibe2", taskId: "task-vibe2" };
		const sessionId = "5df4e408-b38c-4449-839a-eee13d3afe4b";
		await writeVibeUnionSession(scope, sessionId, [
			vibeUserRecord("Hello"),
			JSON.stringify({ sequence: 2, type: "some_future_record_type", payload: {} }),
		]);

		const page = await readTaskTranscriptPage({
			workspaceId: "ws-vibe2",
			taskId: "task-vibe2",
			agentId: "vibe",
			externalSessionId: sessionId,
		});

		expect(page.unsupported).toBeNull();
		expect(page.entries).toHaveLength(1);
		expect(page.hasOlder).toBe(false);
		expect(page.message).toContain("some_future_record_type");
	});
});
