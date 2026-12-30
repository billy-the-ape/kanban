import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { getVibeTaskSessionDir } from "../../../src/terminal/vibe-session-options";
import { resolveVibeTaskSession } from "../../../src/transcript/vibe-session-resolver";

/**
 * AA-ACTIVITY: the resolver must find the exact task-scoped Vibe session —
 * never the newest session, never another task's directory. These tests use
 * temporary directories to simulate Kanban's task-scoped save layout.
 */

let tempHome: string;
let originalHome: string;

beforeEach(async () => {
	originalHome = process.env.HOME ?? "";
	tempHome = await mkdtemp(join(tmpdir(), "vibe-resolver-test-"));
	process.env.HOME = tempHome;
});

afterEach(async () => {
	process.env.HOME = originalHome;
	await rm(tempHome, { recursive: true, force: true });
});

describe("resolveVibeTaskSession", () => {
	it("resolves a unified session by exact UUID", async () => {
		const sessionId = "5df4e408-b38c-4449-839a-eee13d3afe4b";
		const scope = { workspaceId: "workspace-1", taskId: "task-1" };
		const sessionDir = getVibeTaskSessionDir(scope);
		const unifiedDir = join(sessionDir, "unified", sessionId);
		const generationDir = join(unifiedDir, "generations", "0000000000000000");
		const journalDir = join(unifiedDir, "journal");

		await mkdir(generationDir, { recursive: true });
		await mkdir(journalDir, { recursive: true });
		await writeFile(
			join(unifiedDir, "CURRENT"),
			JSON.stringify({ generation: "0000000000000000", session_id: sessionId }),
		);
		await writeFile(
			join(unifiedDir, "meta.json"),
			JSON.stringify({ session_id: sessionId, token_usage: { total_tokens: 100 } }),
		);
		await writeFile(
			join(generationDir, "manifest.json"),
			JSON.stringify({
				recovery_journal_segment: { path: "journal/0000000000000001.jsonl", first_sequence: 1 },
			}),
		);
		await writeFile(join(journalDir, "0000000000000001.jsonl"), "");

		const result = await resolveVibeTaskSession(scope, sessionId);

		expect(result.ok).toBe(true);
		expect(result.session?.sessionId).toBe(sessionId);
		expect(result.session?.layout).toBe("unified");
		expect(result.session?.journalFiles).toHaveLength(1);
	});

	it("resolves a legacy session by exact UUID", async () => {
		const sessionId = "5df4e408-b38c-4449-839a-eee13d3afe4b";
		const scope = { workspaceId: "workspace-1", taskId: "task-1" };
		const sessionDir = getVibeTaskSessionDir(scope);
		const legacyDir = join(sessionDir, "session_abc123");

		await mkdir(legacyDir, { recursive: true });
		await writeFile(join(legacyDir, "meta.json"), JSON.stringify({ session_id: sessionId }));
		await writeFile(join(legacyDir, "messages.jsonl"), "");

		const result = await resolveVibeTaskSession(scope, sessionId);

		expect(result.ok).toBe(true);
		expect(result.session?.sessionId).toBe(sessionId);
		expect(result.session?.layout).toBe("legacy");
		expect(result.session?.messagesFile).toBe(join(legacyDir, "messages.jsonl"));
	});

	it("returns unavailable when the exact session does not exist", async () => {
		const scope = { workspaceId: "workspace-1", taskId: "task-1" };
		const sessionDir = getVibeTaskSessionDir(scope);
		await mkdir(sessionDir, { recursive: true });

		const result = await resolveVibeTaskSession(scope, "00000000-0000-0000-0000-000000000000");

		expect(result.ok).toBe(false);
		expect(result.reason).toContain("was not found");
	});

	it("rejects invalid session UUIDs", async () => {
		const scope = { workspaceId: "workspace-1", taskId: "task-1" };

		const result = await resolveVibeTaskSession(scope, "not-a-uuid");

		expect(result.ok).toBe(false);
		expect(result.reason).toContain("Invalid Vibe session UUID");
	});

	it("does not fall back to another session in the same directory", async () => {
		const scope = { workspaceId: "workspace-1", taskId: "task-1" };
		const sessionDir = getVibeTaskSessionDir(scope);
		const otherSessionId = "11111111-1111-1111-1111-111111111111";
		const requestedSessionId = "22222222-2222-2222-2222-222222222222";

		// Create a different session.
		const otherDir = join(sessionDir, "unified", otherSessionId);
		await mkdir(otherDir, { recursive: true });
		await writeFile(join(otherDir, "CURRENT"), JSON.stringify({ generation: "0000000000000000" }));

		const result = await resolveVibeTaskSession(scope, requestedSessionId);

		expect(result.ok).toBe(false);
		expect(result.reason).toContain("was not found");
	});

	it("drops a manifest journal path that escapes the session journal directory", async () => {
		const sessionId = "5df4e408-b38c-4449-839a-eee13d3afe4b";
		const scope = { workspaceId: "workspace-1", taskId: "task-1" };
		const sessionDir = getVibeTaskSessionDir(scope);
		const unifiedDir = join(sessionDir, "unified", sessionId);
		const generationDir = join(unifiedDir, "generations", "0000000000000000");
		const journalDir = join(unifiedDir, "journal");

		await mkdir(generationDir, { recursive: true });
		await mkdir(journalDir, { recursive: true });
		await writeFile(join(unifiedDir, "CURRENT"), JSON.stringify({ generation: "0000000000000000" }));
		// join(unifiedDir, "../../outside.jsonl") resolves to this file: the
		// manifest is agent-writable, so the path must not be honored.
		const outsideFile = join(sessionDir, "outside.jsonl");
		await writeFile(outsideFile, "");
		await writeFile(
			join(generationDir, "manifest.json"),
			JSON.stringify({
				recovery_journal_segment: { path: "../../outside.jsonl", first_sequence: 1 },
			}),
		);

		const result = await resolveVibeTaskSession(scope, sessionId);

		expect(result.ok).toBe(true);
		expect(result.session?.journalFiles).toEqual([]);
	});

	it("drops a manifest journal path that escapes through a symlink", async () => {
		const sessionId = "5df4e408-b38c-4449-839a-eee13d3afe4b";
		const scope = { workspaceId: "workspace-1", taskId: "task-1" };
		const sessionDir = getVibeTaskSessionDir(scope);
		const unifiedDir = join(sessionDir, "unified", sessionId);
		const generationDir = join(unifiedDir, "generations", "0000000000000000");
		const journalDir = join(unifiedDir, "journal");

		await mkdir(generationDir, { recursive: true });
		await mkdir(journalDir, { recursive: true });
		await writeFile(join(unifiedDir, "CURRENT"), JSON.stringify({ generation: "0000000000000000" }));
		const outsideFile = join(sessionDir, "outside.jsonl");
		await writeFile(outsideFile, "");
		await symlink(outsideFile, join(journalDir, "linked.jsonl"));
		await writeFile(
			join(generationDir, "manifest.json"),
			JSON.stringify({
				recovery_journal_segment: { path: "journal/linked.jsonl", first_sequence: 1 },
			}),
		);

		const result = await resolveVibeTaskSession(scope, sessionId);

		expect(result.ok).toBe(true);
		expect(result.session?.journalFiles).toEqual([]);
	});

	it("ignores a non-numeric CURRENT generation and falls back to scanning", async () => {
		const sessionId = "5df4e408-b38c-4449-839a-eee13d3afe4b";
		const scope = { workspaceId: "workspace-1", taskId: "task-1" };
		const sessionDir = getVibeTaskSessionDir(scope);
		const unifiedDir = join(sessionDir, "unified", sessionId);
		const generationDir = join(unifiedDir, "generations", "0000000000000000");
		const journalDir = join(unifiedDir, "journal");

		await mkdir(generationDir, { recursive: true });
		await mkdir(journalDir, { recursive: true });
		// generations/../../evil-gen resolves to unified/evil-gen: a crafted
		// CURRENT value must not select it as the generation directory.
		await mkdir(join(unifiedDir, "..", "evil-gen"), { recursive: true });
		await writeFile(join(unifiedDir, "CURRENT"), JSON.stringify({ generation: "../../evil-gen" }));
		await writeFile(
			join(generationDir, "manifest.json"),
			JSON.stringify({
				recovery_journal_segment: { path: "journal/0000000000000001.jsonl", first_sequence: 1 },
			}),
		);
		await writeFile(join(journalDir, "0000000000000001.jsonl"), "");

		const result = await resolveVibeTaskSession(scope, sessionId);

		expect(result.ok).toBe(true);
		expect(result.session?.generationDir).toBe(generationDir);
		expect(result.session?.journalFiles).toEqual([join(journalDir, "0000000000000001.jsonl")]);
	});

	it("lists journal segments in numeric order regardless of the manifest", async () => {
		const sessionId = "5df4e408-b38c-4449-839a-eee13d3afe4b";
		const scope = { workspaceId: "workspace-1", taskId: "task-1" };
		const sessionDir = getVibeTaskSessionDir(scope);
		const unifiedDir = join(sessionDir, "unified", sessionId);
		const generationDir = join(unifiedDir, "generations", "0000000000000000");
		const journalDir = join(unifiedDir, "journal");

		await mkdir(generationDir, { recursive: true });
		await mkdir(journalDir, { recursive: true });
		await writeFile(join(unifiedDir, "CURRENT"), JSON.stringify({ generation: "0000000000000000" }));
		for (const name of ["10.jsonl", "9.jsonl", "2.jsonl"]) {
			await writeFile(join(journalDir, name), "");
		}
		// The manifest names a later segment; it must not skew the order.
		await writeFile(
			join(generationDir, "manifest.json"),
			JSON.stringify({ recovery_journal_segment: { path: "journal/10.jsonl", first_sequence: 10 } }),
		);

		const result = await resolveVibeTaskSession(scope, sessionId);

		expect(result.ok).toBe(true);
		expect(result.session?.journalFiles).toEqual([
			join(journalDir, "2.jsonl"),
			join(journalDir, "9.jsonl"),
			join(journalDir, "10.jsonl"),
		]);
	});

	it("picks the highest-numbered generation numerically when CURRENT is absent", async () => {
		const sessionId = "5df4e408-b38c-4449-839a-eee13d3afe4b";
		const scope = { workspaceId: "workspace-1", taskId: "task-1" };
		const sessionDir = getVibeTaskSessionDir(scope);
		const unifiedDir = join(sessionDir, "unified", sessionId);

		await mkdir(join(unifiedDir, "generations", "9"), { recursive: true });
		await mkdir(join(unifiedDir, "generations", "10"), { recursive: true });

		const result = await resolveVibeTaskSession(scope, sessionId);

		expect(result.ok).toBe(true);
		expect(result.session?.generationDir).toBe(join(unifiedDir, "generations", "10"));
	});

	it("rejects a legacy messages.jsonl that symlinks outside the session folder", async () => {
		const sessionId = "5df4e408-b38c-4449-839a-eee13d3afe4b";
		const scope = { workspaceId: "workspace-1", taskId: "task-1" };
		const sessionDir = getVibeTaskSessionDir(scope);
		const legacyDir = join(sessionDir, "session_abc123");

		await mkdir(legacyDir, { recursive: true });
		await writeFile(join(legacyDir, "meta.json"), JSON.stringify({ session_id: sessionId }));
		const outsideFile = join(tempHome, "outside.jsonl");
		await writeFile(outsideFile, "");
		await symlink(outsideFile, join(legacyDir, "messages.jsonl"));

		const result = await resolveVibeTaskSession(scope, sessionId);

		expect(result.ok).toBe(false);
		expect(result.reason).toContain("was not found");
	});

	it("does not scan a journal directory that symlinks outside the session", async () => {
		const sessionId = "5df4e408-b38c-4449-839a-eee13d3afe4b";
		const scope = { workspaceId: "workspace-1", taskId: "task-1" };
		const sessionDir = getVibeTaskSessionDir(scope);
		const unifiedDir = join(sessionDir, "unified", sessionId);
		const generationDir = join(unifiedDir, "generations", "0000000000000000");

		await mkdir(generationDir, { recursive: true });
		await writeFile(join(unifiedDir, "CURRENT"), JSON.stringify({ generation: "0000000000000000" }));
		const outsideDir = join(tempHome, "outside-journal");
		await mkdir(outsideDir, { recursive: true });
		await writeFile(join(outsideDir, "1.jsonl"), "");
		await symlink(outsideDir, join(unifiedDir, "journal"));

		const result = await resolveVibeTaskSession(scope, sessionId);

		expect(result.ok).toBe(true);
		expect(result.session?.journalFiles).toEqual([]);
	});
});
