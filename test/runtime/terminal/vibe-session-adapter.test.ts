import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { prepareAgentLaunch } from "../../../src/terminal/agent-session-adapters";
import {
	KANBAN_HOOK_ATTEMPT_ID_ENV,
	KANBAN_HOOK_TASK_ID_ENV,
	KANBAN_HOOK_WORKSPACE_ID_ENV,
} from "../../../src/terminal/hook-runtime-context";
import { getVibeHookConfigPath } from "../../../src/terminal/vibe-hook-config";
import { prepareVibeLaunch } from "../../../src/terminal/vibe-session-adapter";
import {
	getVibeTaskSessionDir,
	isValidVibeSessionId,
	VIBE_CWD_ENV,
	VIBE_SESSION_LOGGING_ENABLED_ENV,
	VIBE_SESSION_LOGGING_PREFIX_ENV,
	VIBE_SESSION_LOGGING_SAVE_DIR_ENV,
	vibeSessionExists,
} from "../../../src/terminal/vibe-session-options";

const ENV_KEYS = [
	"HOME",
	"USERPROFILE",
	"KANBAN_HOME_DIR",
	"VIBE_HOME",
	"VIBE_CWD",
	VIBE_SESSION_LOGGING_ENABLED_ENV,
	VIBE_SESSION_LOGGING_SAVE_DIR_ENV,
	VIBE_SESSION_LOGGING_PREFIX_ENV,
	KANBAN_HOOK_TASK_ID_ENV,
	KANBAN_HOOK_WORKSPACE_ID_ENV,
	KANBAN_HOOK_ATTEMPT_ID_ENV,
] as const;
let originalEnv = new Map<string, string | undefined>();
let tempHome: string | null = null;

beforeEach(() => {
	originalEnv = new Map(ENV_KEYS.map((key) => [key, process.env[key]]));
	tempHome = mkdtempSync(join(tmpdir(), "kanban-vibe-adapter-"));
	for (const key of ENV_KEYS) {
		delete process.env[key];
	}
	process.env.HOME = tempHome;
	process.env.USERPROFILE = tempHome;
	process.env.KANBAN_HOME_DIR = tempHome;
	const binDir = join(tempHome, "bin");
	mkdirSync(binDir, { recursive: true });
	writeFileSync(join(binDir, "vibe"), "#!/bin/sh\necho 'vibe 3.2.9'\n", { mode: 0o755 });
});

afterEach(() => {
	for (const key of ENV_KEYS) {
		const value = originalEnv.get(key);
		if (value === undefined) {
			delete process.env[key];
		} else {
			process.env[key] = value;
		}
	}
	if (tempHome) {
		rmSync(tempHome, { recursive: true, force: true });
		tempHome = null;
	}
});

function input(overrides: Partial<Parameters<typeof prepareVibeLaunch>[0]> = {}) {
	return {
		taskId: "task-1",
		agentId: "vibe" as const,
		binary: tempHome ? join(tempHome, "bin", "vibe") : "vibe",
		args: [],
		cwd: tempHome ?? tmpdir(),
		prompt: "",
		workspaceId: "workspace-1",
		...overrides,
	};
}

function sessionDir(): string {
	return getVibeTaskSessionDir({ workspaceId: "workspace-1", taskId: "task-1" });
}

function saveUnifiedSession(sessionId: string): void {
	const target = join(sessionDir(), "unified", sessionId, "target");
	mkdirSync(target, { recursive: true });
	writeFileSync(join(target, "session.json"), "{}\n");
}

describe("Mistral Vibe launch adapter", () => {
	it("starts a fresh TUI with a recorded UUID and durable session storage", async () => {
		const prompt = "--fix the parser\n\nKeep this as one positional prompt";
		const launch = await prepareAgentLaunch(input({ prompt }));

		expect(isValidVibeSessionId(launch.externalSessionId ?? "")).toBe(true);
		const sessionId = launch.externalSessionId ?? "";
		expect(launch.args).toContain("--trust");
		expect(launch.args).toContain("--session-id");
		expect(launch.args[launch.args.indexOf("--session-id") + 1]).toBe(sessionId);
		expect(launch.args).not.toContain("--resume");
		const addDirIndex = launch.args.indexOf("--add-dir");
		expect(addDirIndex).toBeGreaterThanOrEqual(0);
		const hookConfig = readFileSync(getVibeHookConfigPath(launch.args[addDirIndex + 1] ?? ""), "utf8");
		expect(hookConfig).toContain('type = "pre_agent"');
		expect(hookConfig).toContain('type = "notification"');
		expect(hookConfig).toContain('type = "pre_tool"');
		expect(hookConfig).toContain('type = "post_tool"');
		expect(hookConfig).toContain('match = "re:bash|process_start"');
		expect(hookConfig).toContain('match = "turn_completed"');
		expect(hookConfig).toContain("to_in_progress");
		expect(hookConfig).toContain("to_review");
		expect(hookConfig).toContain(sessionId);
		expect(launch.env[KANBAN_HOOK_TASK_ID_ENV]).toBe("task-1");
		expect(launch.env[KANBAN_HOOK_WORKSPACE_ID_ENV]).toBe("workspace-1");
		expect(launch.env[KANBAN_HOOK_ATTEMPT_ID_ENV]).toBeUndefined();
		expect(launch.args.at(-2)).toBe("--");
		expect(launch.args.at(-1)).toBe(prompt);
		expect(launch.env[VIBE_SESSION_LOGGING_ENABLED_ENV]).toBe("true");
		expect(launch.env[VIBE_SESSION_LOGGING_SAVE_DIR_ENV]).toBe(sessionDir());
		expect(launch.env[VIBE_SESSION_LOGGING_PREFIX_ENV]).toBe("session");
		expect(launch.env[VIBE_CWD_ENV]).toBe(tempHome);
	});

	it("resumes only the exact saved UUID", async () => {
		const sessionId = "123e4567-e89b-42d3-a456-426614174000";
		saveUnifiedSession(sessionId);
		const launch = await prepareVibeLaunch(
			input({ resumeFromTrash: true, externalSessionId: sessionId.toUpperCase() }),
		);

		expect(launch.externalSessionId).toBe(sessionId);
		expect(launch.args).toContain("--resume");
		expect(launch.args[launch.args.indexOf("--resume") + 1]).toBe(sessionId);
		expect(launch.args).not.toContain("--session-id");
	});

	it("refuses a missing or unverifiable resume instead of choosing the latest session", async () => {
		await expect(prepareVibeLaunch(input({ resumeFromTrash: true }))).rejects.toThrow("no exact Vibe session UUID");
		await expect(
			prepareVibeLaunch(
				input({
					resumeFromTrash: true,
					externalSessionId: "123e4567-e89b-42d3-a456-426614174000",
				}),
			),
		).rejects.toThrow("is not available");
	});

	it("maps autonomous mode to Vibe's approval policy and preserves explicit policy choices", async () => {
		const autonomous = await prepareVibeLaunch(input({ autonomousModeEnabled: true }));
		expect(autonomous.args).toContain("--approval-policy");
		expect(autonomous.args[autonomous.args.indexOf("--approval-policy") + 1]).toBe("auto-approve");

		const explicit = await prepareVibeLaunch(
			input({ autonomousModeEnabled: true, args: ["--approval-policy", "ask"] }),
		);
		expect(explicit.args).toContain("--trust");
		expect(explicit.args).toContain("--approval-policy");
		expect(explicit.args[explicit.args.indexOf("--approval-policy") + 1]).toBe("ask");
		expect(explicit.args).not.toContain("auto-approve");
		expect(explicit.args).toContain("--session-id");
	});

	it("refuses plan mode, attachments and caller-selected latest-session flags", async () => {
		await expect(prepareVibeLaunch(input({ startInPlanMode: true }))).rejects.toThrow("plan mode");
		await expect(
			prepareVibeLaunch(
				input({
					images: [{ id: "image-1", data: "aGVsbG8=", mimeType: "image/png" }],
				}),
			),
		).rejects.toThrow("image attachments");
		await expect(prepareVibeLaunch(input({ args: ["--continue"] }))).rejects.toThrow("session selection");
	});

	it("rejects a known release older than the supported Vibe contract", async () => {
		const oldBin = join(tempHome ?? tmpdir(), "old-bin");
		mkdirSync(oldBin, { recursive: true });
		const oldBinary = join(oldBin, "vibe");
		writeFileSync(oldBinary, "#!/bin/sh\necho 'vibe 3.2.8'\n", { mode: 0o755 });

		await expect(prepareVibeLaunch(input({ binary: oldBinary }))).rejects.toThrow("too old");
	});

	it("recognizes the legacy saved-session layout without treating it as a new session", async () => {
		const sessionId = "123e4567-e89b-42d3-a456-426614174000";
		const legacy = join(sessionDir(), "session_legacy");
		mkdirSync(legacy, { recursive: true });
		writeFileSync(join(legacy, "meta.json"), JSON.stringify({ session_id: sessionId }));
		writeFileSync(join(legacy, "messages.jsonl"), '{"role":"user","content":"hello"}\n');

		expect(await vibeSessionExists(sessionDir(), sessionId)).toBe(true);
	});
});
