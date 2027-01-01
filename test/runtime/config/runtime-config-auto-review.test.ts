import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
	DEFAULT_AUTO_REVIEW_PROMPT_TEMPLATE,
	loadRuntimeConfig,
	updateRuntimeConfig,
} from "../../../src/config/runtime-config";

describe("AUTOREV-01: runtime config auto-review persistence", () => {
	let tempHome: string;
	let originalHome: string | undefined;
	let originalUserProfile: string | undefined;

	beforeEach(async () => {
		tempHome = await mkdtemp(join(tmpdir(), "kanban-autorev-test-"));
		originalHome = process.env.HOME;
		originalUserProfile = process.env.USERPROFILE;
		process.env.HOME = tempHome;
		process.env.USERPROFILE = tempHome;
	});

	afterEach(async () => {
		process.env.HOME = originalHome;
		process.env.USERPROFILE = originalUserProfile;
		await rm(tempHome, { recursive: true, force: true });
	});

	it("old config loads with auto-review defaults", async () => {
		const config = await loadRuntimeConfig(tempHome);
		expect(config.autoReviewHarnessId).toBeNull();
		expect(config.autoReviewMaxIterations).toBe(8);
		expect(config.autoReviewCanApprove).toBe(false);
		expect(config.autoReviewPromptTemplate).toBe(DEFAULT_AUTO_REVIEW_PROMPT_TEMPLATE);
		expect(config.autoReviewPromptTemplateDefault).toBe(DEFAULT_AUTO_REVIEW_PROMPT_TEMPLATE);
		expect(config.autoReviewRolloutMode).toBe("off");
	});

	it("update persists auto-review settings", async () => {
		const config = await updateRuntimeConfig(tempHome, {
			autoReviewHarnessId: "pi",
			autoReviewMaxIterations: 16,
			autoReviewCanApprove: true,
			autoReviewRolloutMode: "dry-run",
		});
		expect(config.autoReviewHarnessId).toBe("pi");
		expect(config.autoReviewMaxIterations).toBe(16);
		expect(config.autoReviewCanApprove).toBe(true);
		expect(config.autoReviewRolloutMode).toBe("dry-run");

		// Verify persisted to disk
		const globalConfigPath = join(tempHome, ".cline", "kanban", "config.json");
		const raw = await readFile(globalConfigPath, "utf8");
		const parsed = JSON.parse(raw);
		expect(parsed.autoReviewHarnessId).toBe("pi");
		expect(parsed.autoReviewMaxIterations).toBe(16);
		expect(parsed.autoReviewCanApprove).toBe(true);
		expect(parsed.autoReviewRolloutMode).toBe("dry-run");
	});

	it("null harness id resets to task-agent default", async () => {
		await updateRuntimeConfig(tempHome, { autoReviewHarnessId: "pi" });
		const config = await updateRuntimeConfig(tempHome, { autoReviewHarnessId: null });
		expect(config.autoReviewHarnessId).toBeNull();
	});

	it("undefined leaves settings unchanged", async () => {
		await updateRuntimeConfig(tempHome, {
			autoReviewHarnessId: "pi",
			autoReviewMaxIterations: 16,
		});
		const config = await updateRuntimeConfig(tempHome, {
			agentAutonomousModeEnabled: false,
		});
		expect(config.autoReviewHarnessId).toBe("pi");
		expect(config.autoReviewMaxIterations).toBe(16);
	});

	it("rejects invalid iteration values", async () => {
		await expect(updateRuntimeConfig(tempHome, { autoReviewMaxIterations: 0 })).rejects.toThrow();
		await expect(updateRuntimeConfig(tempHome, { autoReviewMaxIterations: 65 })).rejects.toThrow();
		await expect(updateRuntimeConfig(tempHome, { autoReviewMaxIterations: 3.5 })).rejects.toThrow();
	});

	it("rollout mode transitions persist", async () => {
		let config = await updateRuntimeConfig(tempHome, { autoReviewRolloutMode: "off" });
		expect(config.autoReviewRolloutMode).toBe("off");

		config = await updateRuntimeConfig(tempHome, { autoReviewRolloutMode: "dry-run" });
		expect(config.autoReviewRolloutMode).toBe("dry-run");

		config = await updateRuntimeConfig(tempHome, { autoReviewRolloutMode: "active" });
		expect(config.autoReviewRolloutMode).toBe("active");

		config = await updateRuntimeConfig(tempHome, { autoReviewRolloutMode: "off" });
		expect(config.autoReviewRolloutMode).toBe("off");
	});

	it("unrelated saves preserve auto-review values", async () => {
		await updateRuntimeConfig(tempHome, {
			autoReviewHarnessId: "pi",
			autoReviewMaxIterations: 32,
			autoReviewCanApprove: true,
			autoReviewPromptTemplate: "Custom review prompt",
			autoReviewRolloutMode: "active",
		});

		// Save an unrelated setting
		const config = await updateRuntimeConfig(tempHome, {
			commitPromptTemplate: "new commit template",
		});

		expect(config.autoReviewHarnessId).toBe("pi");
		expect(config.autoReviewMaxIterations).toBe(32);
		expect(config.autoReviewCanApprove).toBe(true);
		expect(config.autoReviewPromptTemplate).toBe("Custom review prompt");
		expect(config.autoReviewRolloutMode).toBe("active");
	});

	it("prompt template normalization falls back to default on blank", async () => {
		const config = await updateRuntimeConfig(tempHome, {
			autoReviewPromptTemplate: "   ",
		});
		expect(config.autoReviewPromptTemplate).toBe(DEFAULT_AUTO_REVIEW_PROMPT_TEMPLATE);
	});
});
