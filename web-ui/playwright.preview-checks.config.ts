import { defineConfig } from "@playwright/test";

/**
 * ER-07: the task-check Playwright config — an explicit **existing-server mode**.
 *
 * Unlike `playwright.config.ts`, this config never launches a dev server: the
 * task's preview is already running, and the resolver-provided gateway origin
 * arrives as `KANBAN_PREVIEW_CHECK_BASE_URL`. The default board suite keeps
 * booting its own Vite fixture; nothing here touches it.
 *
 * Isolation rules baked into the config (see docs/runtime/preview-environments.md,
 * "Agent Playwright checks"):
 * - a fresh browser context per run/test (Playwright's default), seeded only by
 *   the check's own short-lived gateway session file — never operator cookies,
 *   shared credentials, or a personal browser profile;
 * - no host CDP: the worker launches its own browser;
 * - trace collection is OFF by default (secret-sensitive), screenshots are
 *   failure-only and bounded by the runner's artifact caps;
 * - the network allow-list is enforced per test by `preview-checks/fixtures.ts`.
 */
const baseUrl = process.env.KANBAN_PREVIEW_CHECK_BASE_URL?.trim();
if (!baseUrl) {
	throw new Error(
		"KANBAN_PREVIEW_CHECK_BASE_URL is required: the preview-checks config runs in existing-server mode against a resolver-provided preview origin and never launches a dev server.",
	);
}

const reportFile = process.env.KANBAN_PREVIEW_CHECK_REPORT_FILE?.trim();
const outputDir = process.env.KANBAN_PREVIEW_CHECK_OUTPUT_DIR?.trim();
const testTimeoutMs = Number.parseInt(process.env.KANBAN_PREVIEW_CHECK_TEST_TIMEOUT_MS ?? "", 10);

export default defineConfig({
	testDir: "./preview-checks",
	timeout: Number.isFinite(testTimeoutMs) && testTimeoutMs > 0 ? testTimeoutMs : 30_000,
	workers: 1,
	fullyParallel: false,
	retries: 0,
	forbidOnly: true,
	outputDir: outputDir && outputDir.length > 0 ? outputDir : undefined,
	reporter: reportFile && reportFile.length > 0 ? [["json", { outputFile: reportFile }], ["list"]] : [["list"]],
	use: {
		baseURL: baseUrl,
		headless: true,
		screenshot: "only-on-failure",
		trace: "off",
		// The runner writes the gateway session cookie into a 0600 file and points
		// this at it; every context is otherwise empty, so a check can never ride
		// the operator's iframe session.
		storageState: process.env.KANBAN_PREVIEW_CHECK_STORAGE_STATE?.trim() || undefined,
	},
});
