import { describe, expect, it } from "vitest";

import type { RuntimeTaskSessionSummary } from "../../../src/core/api-contract";
import { reduceSessionTransition } from "../../../src/terminal/session-state-machine";

function summary(agentId: RuntimeTaskSessionSummary["agentId"]): RuntimeTaskSessionSummary {
	return {
		taskId: "task-1",
		state: "running",
		agentId,
		workspacePath: "/tmp/worktree",
		pid: 123,
		startedAt: 1,
		updatedAt: 2,
		lastOutputAt: 2,
		reviewReason: null,
		exitCode: null,
		lastHookAt: null,
		latestHookActivity: null,
	};
}

describe("session exit transitions", () => {
	it("does not turn a clean Vibe TUI exit into a review-ready completion", () => {
		const result = reduceSessionTransition(summary("vibe"), {
			type: "process.exit",
			exitCode: 0,
			interrupted: false,
		});

		expect(result.patch.state).toBe("idle");
		expect(result.patch.reviewReason).toBe("exit");
		expect(result.patch.pid).toBeNull();
	});

	it("preserves a hook-driven Vibe review when the TUI exits afterward", () => {
		const current = { ...summary("vibe"), state: "awaiting_review" as const, reviewReason: "hook" as const };
		const result = reduceSessionTransition(current, {
			type: "process.exit",
			exitCode: 0,
			interrupted: false,
		});

		expect(result.patch.state).toBeUndefined();
		expect(result.patch.reviewReason).toBeUndefined();
		expect(result.patch.exitCode).toBe(0);
		expect(result.patch.pid).toBeNull();
	});

	it("does not hide a failed or interrupted exit after a hook-driven review", () => {
		const current = { ...summary("vibe"), state: "awaiting_review" as const, reviewReason: "hook" as const };
		const failed = reduceSessionTransition(current, {
			type: "process.exit",
			exitCode: 1,
			interrupted: false,
		});
		expect(failed.patch.state).toBe("failed");
		expect(failed.patch.reviewReason).toBe("error");

		const interrupted = reduceSessionTransition(current, {
			type: "process.exit",
			exitCode: null,
			interrupted: true,
		});
		expect(interrupted.patch.state).toBe("interrupted");
		expect(interrupted.patch.reviewReason).toBe("interrupted");
	});

	it("does not preserve an attention pause after a clean Vibe exit", () => {
		const current = { ...summary("vibe"), state: "awaiting_review" as const, reviewReason: "attention" as const };
		const result = reduceSessionTransition(current, {
			type: "process.exit",
			exitCode: 0,
			interrupted: false,
		});

		expect(result.patch.state).toBe("idle");
		expect(result.patch.reviewReason).toBe("exit");
	});

	it("keeps Vibe failures and interruptions distinct from successful completion", () => {
		const failed = reduceSessionTransition(summary("vibe"), {
			type: "process.exit",
			exitCode: 1,
			interrupted: false,
		});
		expect(failed.patch.state).toBe("failed");
		expect(failed.patch.reviewReason).toBe("error");

		const interrupted = reduceSessionTransition(summary("vibe"), {
			type: "process.exit",
			exitCode: null,
			interrupted: true,
		});
		expect(interrupted.patch.state).toBe("interrupted");
		expect(interrupted.patch.reviewReason).toBe("interrupted");
	});

	it("preserves the existing exit behavior for hook-driven agents", () => {
		const result = reduceSessionTransition(summary("opencode"), {
			type: "process.exit",
			exitCode: 0,
			interrupted: false,
		});
		expect(result.patch.state).toBe("awaiting_review");
		expect(result.patch.reviewReason).toBe("exit");
	});
});
