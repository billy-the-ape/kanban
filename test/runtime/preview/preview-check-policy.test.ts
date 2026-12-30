import { describe, expect, it } from "vitest";

import {
	getPreviewCheckSuite,
	PREVIEW_CHECK_DEFAULT_TIMEOUT_MS,
	PREVIEW_CHECK_MAX_INTERACTIONS,
	PREVIEW_CHECK_MAX_TIMEOUT_MS,
	PREVIEW_CHECK_MIN_TIMEOUT_MS,
	PREVIEW_CHECK_POLICY_ENV,
	PREVIEW_CHECK_STOPPED_MESSAGE,
	resolvePreviewCheckAgents,
	resolvePreviewCheckPolicy,
	validatePreviewCheckInteractions,
} from "../../../src/preview/preview-check-policy";

describe("preview check policy", () => {
	it("is off by default and reports the stopped-preview message verbatim", () => {
		const policy = resolvePreviewCheckPolicy({});
		expect(policy.enabled).toBe(false);
		expect(PREVIEW_CHECK_STOPPED_MESSAGE).toBe("Start environment in Preview");
	});

	it("accepts the documented boolean shapes for the enable switch", () => {
		for (const value of ["1", "true", "TRUE", "yes", "on"]) {
			expect(resolvePreviewCheckPolicy({ [PREVIEW_CHECK_POLICY_ENV.enabled]: value }).enabled).toBe(true);
		}
		for (const value of ["0", "false", "no", "off", "", undefined]) {
			expect(resolvePreviewCheckPolicy({ [PREVIEW_CHECK_POLICY_ENV.enabled]: value }).enabled).toBe(false);
		}
	});

	it("defaults the timeout and concurrency, and clamps out-of-range values", () => {
		const policy = resolvePreviewCheckPolicy({});
		expect(policy.timeoutMs).toBe(PREVIEW_CHECK_DEFAULT_TIMEOUT_MS);
		expect(policy.maxConcurrent).toBe(2);
		expect(resolvePreviewCheckPolicy({ [PREVIEW_CHECK_POLICY_ENV.timeoutMs]: "1" }).timeoutMs).toBe(
			PREVIEW_CHECK_MIN_TIMEOUT_MS,
		);
		expect(resolvePreviewCheckPolicy({ [PREVIEW_CHECK_POLICY_ENV.timeoutMs]: "99999999" }).timeoutMs).toBe(
			PREVIEW_CHECK_MAX_TIMEOUT_MS,
		);
		expect(resolvePreviewCheckPolicy({ [PREVIEW_CHECK_POLICY_ENV.maxConcurrent]: "0" }).maxConcurrent).toBe(1);
		expect(resolvePreviewCheckPolicy({ [PREVIEW_CHECK_POLICY_ENV.maxConcurrent]: "999" }).maxConcurrent).toBe(8);
	});

	it("opts no agent adapter in unless the operator names one", () => {
		expect(resolvePreviewCheckAgents({})).toEqual([]);
		expect(resolvePreviewCheckAgents({ [PREVIEW_CHECK_POLICY_ENV.agents]: "  " })).toEqual([]);
		expect(resolvePreviewCheckAgents({ [PREVIEW_CHECK_POLICY_ENV.agents]: "pi, claude, pi, bogus" })).toEqual([
			"pi",
			"claude",
		]);
		expect(resolvePreviewCheckAgents({ [PREVIEW_CHECK_POLICY_ENV.agents]: "vibe, pi" })).toEqual(["vibe", "pi"]);
	});
});

describe("preview check suites", () => {
	it("ships the seeded Kanban board as the first approved suite", () => {
		const suite = getPreviewCheckSuite("kanban-board");
		expect(suite).not.toBeNull();
		expect(suite?.specFile).toBe("kanban-board.spec.ts");
		expect(suite?.verifiedRoute).toBe("/demo-project");
	});

	it("refuses unknown suites instead of guessing a spec", () => {
		expect(getPreviewCheckSuite("nope")).toBeNull();
		expect(getPreviewCheckSuite("constructor")).toBeNull();
		expect(getPreviewCheckSuite("toString")).toBeNull();
	});
});

describe("preview check interaction validation", () => {
	it("requires at least one interaction when a list is given", () => {
		const result = validatePreviewCheckInteractions([]);
		expect(result.ok).toBe(false);
	});

	it("caps the list length", () => {
		const interactions = Array.from({ length: PREVIEW_CHECK_MAX_INTERACTIONS + 1 }, () => ({
			action: "expectText" as const,
			text: "x",
		}));
		const result = validatePreviewCheckInteractions(interactions);
		expect(result.ok).toBe(false);
	});

	it("accepts a valid bounded list", () => {
		const result = validatePreviewCheckInteractions([
			{ action: "goto", route: "/demo-project?task=demo1" },
			{ action: "expectText", text: "Backlog" },
		]);
		expect(result.ok).toBe(true);
	});

	it("keeps goto routes on the preview origin", () => {
		for (const route of ["https://evil.example/x", "//evil.example/x", "/../etc", "demo", "a\\b", "/ok\n"]) {
			const result = validatePreviewCheckInteractions([{ action: "goto", route }]);
			expect(result.ok, `route ${JSON.stringify(route)} must be refused`).toBe(false);
		}
		expect(validatePreviewCheckInteractions([{ action: "goto", route: "/demo-project" }]).ok).toBe(true);
	});

	it("bounds interaction text", () => {
		const tooLong = "x".repeat(201);
		expect(validatePreviewCheckInteractions([{ action: "expectText", text: tooLong }]).ok).toBe(false);
		expect(validatePreviewCheckInteractions([{ action: "clickText", text: "Start" }]).ok).toBe(true);
	});
});
