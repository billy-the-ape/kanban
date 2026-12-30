// PRLINK-2: hook-CLI-side PR detection. Only canonical URLs are extracted
// from the agent's hook payload — raw tool output never crosses the wire.
import { describe, expect, it } from "vitest";

import {
	extractHookPullRequestUrls,
	extractTerminalPublicationTool,
	normalizeHookMetadata,
} from "../../src/commands/hooks";

describe("extractHookPullRequestUrls", () => {
	it("detects a PR created via gh in a Claude-style Bash payload", () => {
		const urls = extractHookPullRequestUrls({
			hook_event_name: "PostToolUse",
			tool_name: "Bash",
			tool_input: { command: "gh pr create --title 'Fix' --body-file PR.md" },
			tool_response: {
				stdout: "https://github.com/o/r/pull/7",
				stderr: "",
			},
		});
		expect(urls).toEqual(["https://github.com/o/r/pull/7"]);
	});

	it("detects a PR when tool_response is a plain string", () => {
		const urls = extractHookPullRequestUrls({
			tool_name: "Bash",
			tool_input: { command: "gh pr create" },
			tool_response: "https://github.com/o/r/pull/9#discussion_r1",
		});
		expect(urls).toEqual(["https://github.com/o/r/pull/9"]);
	});

	it("does not attach PRs to a gh pr view command even when the output has a PR URL", () => {
		const urls = extractHookPullRequestUrls({
			tool_name: "Bash",
			tool_input: { command: "gh pr view 205 --json url" },
			tool_response: { stdout: "https://github.com/o/r/pull/205", stderr: "" },
		});
		expect(urls).toBeUndefined();
	});

	it("returns undefined when the payload has no tool_response (never throws)", () => {
		expect(
			extractHookPullRequestUrls({
				tool_name: "Bash",
				tool_input: { command: "gh pr create" },
			}),
		).toBeUndefined();
	});

	it("detects PRs from an MCP create_pull_request tool with structured html_url output", () => {
		const urls = extractHookPullRequestUrls({
			hook_event_name: "PostToolUse",
			tool_name: "mcp__github__create_pull_request",
			tool_input: { title: "Fix" },
			tool_response: {
				html_url: "https://github.com/o/r/pull/12",
				number: 12,
			},
		});
		expect(urls).toEqual(["https://github.com/o/r/pull/12"]);
	});

	it("caps the result at 10 URLs", () => {
		const manyLinks = Array.from({ length: 12 }, (_, index) => `https://github.com/o/r/pull/${index + 1}`).join("\n");
		const chainedCreate = Array.from({ length: 12 }, () => "gh pr create").join(" && ");
		const urls = extractHookPullRequestUrls({
			tool_name: "Bash",
			tool_input: { command: chainedCreate },
			tool_response: { stdout: manyLinks, stderr: "" },
		});
		expect(urls).toHaveLength(10);
		expect(urls?.[0]).toBe("https://github.com/o/r/pull/1");
		expect(urls?.[9]).toBe("https://github.com/o/r/pull/10");
	});

	it("returns undefined for a null payload", () => {
		expect(extractHookPullRequestUrls(null)).toBeUndefined();
	});

	it("returns undefined when the tool output is empty and the command is not PR-creating", () => {
		expect(
			extractHookPullRequestUrls({
				tool_name: "Bash",
				tool_input: { command: "git status" },
				tool_response: { stdout: "", stderr: "" },
			}),
		).toBeUndefined();
	});

	it("detects PR creation from a Vibe post_tool payload", () => {
		const urls = extractHookPullRequestUrls({
			hook_event_name: "post_tool",
			tool_name: "file_system.bash",
			tool_input: { command: "gh pr create --title 'Fix' --body-file PR.md" },
			tool_output: { stdout: "https://github.com/o/r/pull/12", stderr: "", returncode: 0 },
		});
		expect(urls).toEqual(["https://github.com/o/r/pull/12"]);
	});
});

describe("extractTerminalPublicationTool", () => {
	it("records recognized writes before execution with the matching call id", () => {
		const payload = {
			hook_event_name: "tool_execution_start",
			tool_name: "bash",
			tool_call_id: "call-42",
			tool_input: { command: "gh api -X POST repos/octo/repo/pulls/42/comments -F in_reply_to=12 -f body=done" },
		};
		expect(extractTerminalPublicationTool(payload, "pi")).toMatchObject({
			phase: "started",
			toolCallId: "call-42",
			output: null,
			error: null,
		});
		expect(extractTerminalPublicationTool({ ...payload, tool_call_id: null }, "pi")).toBeUndefined();
	});
	it.each([
		["pi", "tool_execution_end"],
		["opencode", "AfterTool"],
	])("captures %s comment publication with its tool call id", (source, hook) => {
		const event = extractTerminalPublicationTool(
			{
				hook_event_name: hook,
				tool_name: "bash",
				tool_call_id: "call-42",
				tool_input: { command: "gh pr comment 42 --repo octo/repo --body 'Addressed'" },
				tool_response: { output: "https://github.com/octo/repo/pull/42#issuecomment-51" },
				tool_is_error: false,
			},
			source,
		);
		expect(event).toMatchObject({
			phase: "finished",
			toolCallId: "call-42",
			toolName: "bash",
			commands: ["gh pr comment 42 --repo octo/repo --body 'Addressed'"],
			output: "https://github.com/octo/repo/pull/42#issuecomment-51",
			error: null,
		});
	});

	it("ignores ordinary Pi commands and read-only GitHub operations", () => {
		for (const command of ["git status --short", "npm test", "gh pr view 42 --json comments"]) {
			expect(
				extractTerminalPublicationTool(
					{
						hook_event_name: "tool_execution_end",
						tool_name: "bash",
						tool_input: { command },
						tool_response: { output: "https://github.com/octo/repo/pull/42" },
					},
					"pi",
				),
			).toBeUndefined();
		}
	});

	it("ignores non-Pi tool events and preserves failure evidence", () => {
		const payload = {
			hook_event_name: "tool_execution_end",
			tool_name: "bash",
			tool_input: { command: "gh pr comment 42 --body 'retry'" },
			tool_response: { output: "HTTP 403" },
			tool_is_error: true,
		};
		expect(extractTerminalPublicationTool(payload, "cline")).toBeUndefined();
		expect(extractTerminalPublicationTool(payload, "pi")?.error).toBe("HTTP 403");
	});

	it("captures Vibe pre_tool and post_tool publication payloads", () => {
		const command = "gh pr comment 42 --repo octo/repo --body 'Addressed'";
		const startedPayload = {
			hook_event_name: "pre_tool",
			tool_name: "file_system.bash",
			tool_call_id: "call-vibe",
			tool_input: { command },
		};
		expect(extractTerminalPublicationTool(startedPayload, "vibe")).toMatchObject({
			phase: "started",
			toolCallId: "call-vibe",
			output: null,
			error: null,
		});

		const finishedPayload = {
			hook_event_name: "post_tool",
			tool_name: "file_system.bash",
			tool_call_id: "call-vibe",
			tool_input: { command },
			tool_status: "success",
			tool_output: {
				stdout: "https://github.com/octo/repo/pull/42#issuecomment-51",
				stderr: "",
				returncode: 0,
			},
		};
		const metadata = normalizeHookMetadata("activity", finishedPayload, {
			source: "vibe",
			hookEventName: "post_tool",
		});
		expect(metadata?.source).toBe("vibe");
		expect(extractTerminalPublicationTool(finishedPayload, metadata?.source)).toMatchObject({
			phase: "finished",
			toolCallId: "call-vibe",
			commands: [command],
			output: "https://github.com/octo/repo/pull/42#issuecomment-51",
			error: null,
		});
	});

	it("preserves Vibe tool failure evidence", () => {
		const event = extractTerminalPublicationTool(
			{
				hook_event_name: "post_tool",
				tool_name: "file_system.bash",
				tool_call_id: "call-vibe",
				tool_input: { command: "gh pr comment 42 --body 'retry'" },
				tool_status: "failure",
				tool_output: null,
				tool_error: "HTTP 403",
			},
			"vibe",
		);
		expect(event?.error).toBe("HTTP 403");
	});
});
