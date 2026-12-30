import { describe, expect, it } from "vitest";

import {
	runtimeAgentIdSchema,
	runtimeTaskSessionSummarySchema,
	type RuntimeTaskSessionSummary,
} from "../../../src/core/api-contract";

function createSessionSummary(overrides: Partial<RuntimeTaskSessionSummary> = {}): RuntimeTaskSessionSummary {
	return {
		taskId: "task-1",
		state: "idle",
		agentId: null,
		workspacePath: null,
		pid: null,
		startedAt: null,
		updatedAt: Date.now(),
		lastOutputAt: null,
		reviewReason: null,
		exitCode: null,
		lastHookAt: null,
		latestHookActivity: null,
		...overrides,
	};
}

describe("runtimeAgentIdSchema", () => {
	it("accepts all built-in agent IDs", () => {
		const builtinAgents = ["claude", "codex", "gemini", "opencode", "droid", "kiro", "cline"] as const;
		for (const agent of builtinAgents) {
			expect(runtimeAgentIdSchema.safeParse(agent).success).toBe(true);
		}
	});

	it("accepts custom fork agent IDs pi and vibe", () => {
		expect(runtimeAgentIdSchema.safeParse("pi").success).toBe(true);
		expect(runtimeAgentIdSchema.safeParse("vibe").success).toBe(true);
	});

	it("rejects unknown agent IDs", () => {
		expect(runtimeAgentIdSchema.safeParse("unknown-agent").success).toBe(false);
		expect(runtimeAgentIdSchema.safeParse("custom-agent").success).toBe(false);
		expect(runtimeAgentIdSchema.safeParse("").success).toBe(false);
	});
});

describe("runtimeTaskSessionSummarySchema with custom agent IDs", () => {
	it("accepts a session summary with agentId pi", () => {
		const summary = createSessionSummary({ agentId: "pi" });
		const result = runtimeTaskSessionSummarySchema.safeParse(summary);
		expect(result.success).toBe(true);
		if (result.success) {
			expect(result.data.agentId).toBe("pi");
		}
	});

	it("accepts a session summary with agentId vibe", () => {
		const summary = createSessionSummary({ agentId: "vibe" });
		const result = runtimeTaskSessionSummarySchema.safeParse(summary);
		expect(result.success).toBe(true);
		if (result.success) {
			expect(result.data.agentId).toBe("vibe");
		}
	});

	it("accepts a session summary with agentId null (missing agent)", () => {
		const summary = createSessionSummary({ agentId: null });
		const result = runtimeTaskSessionSummarySchema.safeParse(summary);
		expect(result.success).toBe(true);
		if (result.success) {
			expect(result.data.agentId).toBeNull();
		}
	});

	it("rejects a session summary with an unknown agentId", () => {
		const summary = createSessionSummary({ agentId: "unknown-agent" as never });
		const result = runtimeTaskSessionSummarySchema.safeParse(summary);
		expect(result.success).toBe(false);
	});

	it("accepts a session summary with all built-in agent IDs", () => {
		const builtinAgents = ["claude", "codex", "gemini", "opencode", "droid", "kiro", "cline"] as const;
		for (const agent of builtinAgents) {
			const summary = createSessionSummary({ agentId: agent });
			const result = runtimeTaskSessionSummarySchema.safeParse(summary);
			expect(result.success).toBe(true);
		}
	});
});
