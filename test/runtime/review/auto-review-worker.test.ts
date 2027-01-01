// AUTOREV-04: acceptance tests for the local auto-review worker.
//
// Uses deterministic fake executables/runners and synthetic repositories/diffs.
// No live inference or GitHub write is required by CI tests.

import { describe, expect, it } from "vitest";
import { getRuntimeReviewHarnessCatalog } from "../../../src/core/review-harness-catalog";
import { createGitHubGhAdapter } from "../../../src/pr-tracking/github-gh-adapter";
import { brokerFileRequests } from "../../../src/review/file-broker";
import { buildLlamaSwapConfig, readAutoReviewHostConfig } from "../../../src/review/host-config";
import {
	AUTO_REVIEW_MAX_FILE_REQUESTS,
	AUTO_REVIEW_MAX_FILE_SIZE_BYTES,
	isFileSizeAllowed,
	validateFileRequests,
	validateRepoRelativePath,
} from "../../../src/review/path-validation";
import { PiReviewHarnessAdapter } from "../../../src/review/pi-adapter";
import { launchWorkerProcess, scrubWorkerEnv } from "../../../src/review/process-execution";
import { AUTO_REVIEW_VERDICT_SCHEMA_VERSION, normalizeAutoReviewVerdict } from "../../../src/review/verdict-schema";
import { LocalAutoReviewWorkerLauncher, renderAutoReviewPrompt } from "../../../src/review/worker-launcher";

describe("verdict schema normalization", () => {
	it("accepts a valid final completed verdict", () => {
		const valid = {
			schemaVersion: AUTO_REVIEW_VERDICT_SCHEMA_VERSION,
			body: "## Review\n\nNo blocking issues found.",
			noBlockingIssues: true,
			coverageComplete: true,
			findings: [],
			changedFilesInspected: [{ filename: "src/auth.ts", note: "Looks good" }],
			relatedFilesInspected: [],
			inlineAnchors: [],
		};
		const result = normalizeAutoReviewVerdict(valid);
		expect(result).not.toBeNull();
		expect(result?.noBlockingIssues).toBe(true);
	});

	it("rejects an intermediate tool-message fragment", () => {
		const fragment = { tool: "read_file", result: "content" };
		expect(normalizeAutoReviewVerdict(fragment)).toBeNull();
	});

	it("rejects truncated JSON", () => {
		expect(normalizeAutoReviewVerdict({ schemaVersion: 1 })).toBeNull();
	});

	it("rejects missing required fields", () => {
		const incomplete = {
			schemaVersion: AUTO_REVIEW_VERDICT_SCHEMA_VERSION,
			body: "review",
			// missing noBlockingIssues, coverageComplete, etc.
		};
		expect(normalizeAutoReviewVerdict(incomplete)).toBeNull();
	});

	it("preserves Markdown and structured fields", () => {
		const valid = {
			schemaVersion: AUTO_REVIEW_VERDICT_SCHEMA_VERSION,
			body: "## Summary\n\n- Item 1\n- Item 2\n\n```ts\ncode\n```",
			noBlockingIssues: false,
			coverageComplete: true,
			findings: [{ id: "f1", severity: "blocking", filePath: "src/auth.ts", line: 42, message: "Security issue" }],
			changedFilesInspected: [],
			relatedFilesInspected: [],
			inlineAnchors: [],
		};
		const result = normalizeAutoReviewVerdict(valid);
		expect(result).not.toBeNull();
		expect(result?.body).toContain("```ts");
		expect(result?.findings[0]?.severity).toBe("blocking");
	});
});

describe("path validation", () => {
	it("rejects absolute paths", () => {
		expect(validateRepoRelativePath("/etc/passwd")).toContain("absolute");
		expect(validateRepoRelativePath("C:\\Windows\\System32")).toContain("absolute");
	});

	it("rejects path traversal", () => {
		expect(validateRepoRelativePath("../secret")).toContain("traversal");
		expect(validateRepoRelativePath("src/../../etc/passwd")).toContain("traversal");
		expect(validateRepoRelativePath("src/../secret")).toContain("traversal");
	});

	it("rejects unsupported file types", () => {
		expect(validateRepoRelativePath("malware.exe")).toContain("unsupported");
		expect(validateRepoRelativePath("image.png")).toContain("unsupported");
		expect(validateRepoRelativePath("archive.zip")).toContain("unsupported");
	});

	it("accepts valid repository-relative paths", () => {
		expect(validateRepoRelativePath("src/auth.ts")).toBeNull();
		expect(validateRepoRelativePath("tests/auth.test.ts")).toBeNull();
		expect(validateRepoRelativePath("package.json")).toBeNull();
	});

	it("enforces file request bounds", () => {
		const tooMany = Array.from({ length: AUTO_REVIEW_MAX_FILE_REQUESTS + 1 }, (_, i) => `file${i}.ts`);
		expect(validateFileRequests(tooMany)).toContain("too many");
	});

	it("rejects duplicate file requests", () => {
		expect(validateFileRequests(["a.ts", "a.ts"])).toContain("duplicate");
	});

	it("enforces file size bounds", () => {
		expect(isFileSizeAllowed(AUTO_REVIEW_MAX_FILE_SIZE_BYTES)).toBe(true);
		expect(isFileSizeAllowed(AUTO_REVIEW_MAX_FILE_SIZE_BYTES + 1)).toBe(false);
	});
});

describe("environment scrubbing", () => {
	it("removes GH_TOKEN and GITHUB_TOKEN", () => {
		const env = scrubWorkerEnv({ GH_TOKEN: "secret", GITHUB_TOKEN: "secret2", PATH: "/usr/bin" });
		expect(env.GH_TOKEN).toBeUndefined();
		expect(env.GITHUB_TOKEN).toBeUndefined();
		expect(env.PATH).toBe("/usr/bin");
	});

	it("removes ambient secrets by key pattern", () => {
		// Set an ambient secret that is NOT in the allowlist.
		const originalAwsKey = process.env.AWS_ACCESS_KEY_ID;
		const originalDbUrl = process.env.DATABASE_URL;
		process.env.AWS_ACCESS_KEY_ID = "ambient-secret";
		process.env.DATABASE_URL = "ambient-secret";
		try {
			const env = scrubWorkerEnv({
				API_KEY: "secret",
				PASSWORD: "secret",
				MY_SECRET: "secret",
			});
			expect(env.API_KEY).toBeUndefined();
			expect(env.PASSWORD).toBeUndefined();
			expect(env.MY_SECRET).toBeUndefined();
			// Ambient secrets not in allowlist are dropped.
			expect(env.AWS_ACCESS_KEY_ID).toBeUndefined();
			expect(env.DATABASE_URL).toBeUndefined();
			// Allowlisted keys survive.
			expect(env.PATH).toBeDefined();
		} finally {
			if (originalAwsKey === undefined) delete process.env.AWS_ACCESS_KEY_ID;
			else process.env.AWS_ACCESS_KEY_ID = originalAwsKey;
			if (originalDbUrl === undefined) delete process.env.DATABASE_URL;
			else process.env.DATABASE_URL = originalDbUrl;
		}
	});

	it("allows explicit safe overrides", () => {
		const env = scrubWorkerEnv({ HOME: "/tmp/isolated", PI_CODING_AGENT_DIR: "/tmp/agent" });
		expect(env.HOME).toBe("/tmp/isolated");
		expect(env.PI_CODING_AGENT_DIR).toBe("/tmp/agent");
	});
});

describe("process execution", () => {
	it("launches directly with argument arrays (no shell)", async () => {
		// Use a simple command that doesn't need a shell.
		const result = await launchWorkerProcess("echo", ["hello", "world"], {
			timeoutMs: 5000,
		});
		expect(result.ok).toBe(true);
		expect(result.stdout).toContain("hello world");
	});

	it("enforces timeout", async () => {
		const result = await launchWorkerProcess("sleep", ["10"], { timeoutMs: 100 });
		expect(result.timedOut).toBe(true);
		expect(result.ok).toBe(false);
	});

	it("handles missing binary", async () => {
		const result = await launchWorkerProcess("nonexistent-binary-xyz", [], { timeoutMs: 5000 });
		expect(result.missingBinary).toBe(true);
		expect(result.ok).toBe(false);
	});

	it("supports cancellation", async () => {
		const controller = new AbortController();
		const promise = launchWorkerProcess("sleep", ["10"], {
			timeoutMs: 10000,
			signal: controller.signal,
		});
		setTimeout(() => controller.abort(), 100);
		const result = await promise;
		expect(result.cancelled).toBe(true);
	});
});

describe("prompt rendering", () => {
	it("renders all required variables", () => {
		const template = "Review {{repository}} PR {{pr_url}} head {{head_sha}}";
		const result = renderAutoReviewPrompt(template, {
			pr_url: "https://github.com/owner/repo/pull/1",
			repository: "owner/repo",
			head_branch: "feature",
			base_branch: "main",
			head_sha: "abc123",
			base_sha: "def456",
			ci_summary: "build:success",
		});
		expect(result.ok).toBe(true);
		if (result.ok) {
			expect(result.prompt).toContain("owner/repo");
			expect(result.prompt).toContain("abc123");
		}
	});

	it("blocks on missing required variables", () => {
		const result = renderAutoReviewPrompt("Review {{repository}}", { repository: "owner/repo" });
		expect(result.ok).toBe(false);
		if (!result.ok) {
			expect(result.error).toContain("missing required");
		}
	});

	it("allows empty ci_summary (PR with no CI checks)", () => {
		const result = renderAutoReviewPrompt("CI: {{ci_summary}}", {
			pr_url: "url",
			repository: "repo",
			head_branch: "branch",
			base_branch: "base",
			head_sha: "sha",
			base_sha: "base",
			ci_summary: "", // empty: no CI checks
		});
		expect(result.ok).toBe(true);
		if (result.ok) {
			expect(result.prompt).toBe("CI: ");
		}
	});

	it("leaves unknown tokens untouched", () => {
		const result = renderAutoReviewPrompt("Hello {{unknown}}", {
			pr_url: "url",
			repository: "repo",
			head_branch: "branch",
			base_branch: "base",
			head_sha: "sha",
			base_sha: "base",
			ci_summary: "ci",
		});
		expect(result.ok).toBe(true);
		if (result.ok) {
			expect(result.prompt).toContain("{{unknown}}");
		}
	});
});

describe("host configuration", () => {
	it("reads environment variables", () => {
		const config = readAutoReviewHostConfig({
			KANBAN_AUTO_REVIEW_COMPLETIONS_URL: "http://localhost:8081",
			KANBAN_AUTO_REVIEW_MODEL: "my-model",
			KANBAN_AUTO_REVIEW_ASSETS_REF: "a".repeat(40),
			KANBAN_AUTO_REVIEW_STATE_ROOT: "/tmp/state",
		});
		expect(config.completionsUrl).toBe("http://localhost:8081");
		expect(config.model).toBe("my-model");
		expect(config.assetsRef).toBe("a".repeat(40));
		expect(config.stateRoot).toBe("/tmp/state");
	});

	it("returns null for unset variables", () => {
		const config = readAutoReviewHostConfig({});
		expect(config.completionsUrl).toBeNull();
		expect(config.model).toBeNull();
		expect(config.assetsRef).toBeNull();
	});

	it("builds LlamaSwapConfig only when required fields present", () => {
		const config = buildLlamaSwapConfig({
			completionsUrl: "http://localhost:8081",
			model: "my-model",
			assetsRef: null,
			stateRoot: null,
			vibeBin: null,
		});
		expect(config).not.toBeNull();
		expect(config?.completionsUrl).toBe("http://localhost:8081");

		const incomplete = buildLlamaSwapConfig({
			completionsUrl: null,
			model: "my-model",
			assetsRef: null,
			stateRoot: null,
			vibeBin: null,
		});
		expect(incomplete).toBeNull();
	});
});

describe("review harness catalog", () => {
	it("does not mark Pi as audited (read-only not enforced)", () => {
		const catalog = getRuntimeReviewHarnessCatalog();
		const pi = catalog.harnesses.find((h) => h.id === "pi");
		expect(pi).toBeDefined();
		// Pi is NOT audited: --no-approve is a trust flag, not a tool
		// restriction. The catalog fails closed with a visible blocker.
		expect(pi?.capabilities.length).toBe(0);
		expect(pi?.available).toBe(false);
		expect(pi?.blocker).toContain("no audited read-only reviewer adapter");
	});

	it("does not mark Vibe as audited by default", () => {
		const catalog = getRuntimeReviewHarnessCatalog();
		const vibe = catalog.harnesses.find((h) => h.id === "vibe");
		expect(vibe?.capabilities.length).toBe(0);
	});
});

describe("Pi harness adapter", () => {
	const testInference = { completionsUrl: "http://localhost:8081", model: "test-model" };

	it("has correct pinned version and binary", () => {
		const adapter = new PiReviewHarnessAdapter(testInference);
		expect(adapter.harnessId).toBe("pi");
		expect(adapter.binary).toBe("pi");
		expect(adapter.pinnedVersion).toBe("0.1.0");
	});

	it("returns visible blocker when Pi binary is missing", async () => {
		// Override PATH to exclude pi.
		const originalPath = process.env.PATH;
		process.env.PATH = "/nonexistent";
		try {
			const adapter = new PiReviewHarnessAdapter(testInference);
			const result = await adapter.launch(
				{
					canonicalPrKey: "github|github.com|owner/repo|1",
					headSha: "abc123",
					baseSha: "def456",
					mergeBaseSha: null,
					prompt: "Review this PR",
					ciSummary: "",
					files: [],
					diffText: "",
					metadata: {
						prUrl: "https://github.com/owner/repo/pull/1",
						repository: "owner/repo",
						headBranch: "feature",
						baseBranch: "main",
						headSha: "abc123",
						baseSha: "def456",
					},
				},
				new AbortController().signal,
			);
			expect(result.launched).toBe(false);
			expect(result.error).toContain("Pi binary not found");
		} finally {
			process.env.PATH = originalPath;
		}
	});
});

describe("worker launcher", () => {
	it("produces visible blocker when host config is incomplete", async () => {
		// Create a launcher with missing config.
		const launcher = new LocalAutoReviewWorkerLauncher({
			adapter: createGitHubGhAdapter({
				ghRunner: async () => ({ ok: false, stdout: "", stderr: "", exitCode: 1, missingBinary: false }),
			}),
			inference: { completionsUrl: "", model: "" },
			assetsRef: "invalid",
		});
		const result = await launcher.launch({
			canonicalPrKey: "github|github.com|owner/repo|1",
			workspaceId: "ws-1",
			taskId: "task-1",
			headSha: "abc123",
			baseSha: "def456",
			mergeBaseSha: null,
			harnessId: "pi",
			promptTemplate: "Review {{repository}}",
			ciSummary: "",
			accessScopeId: "scope-1",
			files: [],
			receiptFingerprint: "fp-1",
		});
		expect(result.launched).toBe(false);
		expect(result.error).toBeDefined();
	});

	it("rejects invalid assets ref format", async () => {
		const launcher = new LocalAutoReviewWorkerLauncher({
			adapter: createGitHubGhAdapter({
				ghRunner: async () => ({ ok: false, stdout: "", stderr: "", exitCode: 1, missingBinary: false }),
			}),
			inference: { completionsUrl: "http://localhost:8081", model: "test" },
			assetsRef: "not-a-sha",
		});
		const result = await launcher.launch({
			canonicalPrKey: "github|github.com|owner/repo|1",
			workspaceId: "ws-1",
			taskId: "task-1",
			headSha: "abc123",
			baseSha: "def456",
			mergeBaseSha: null,
			harnessId: "pi",
			promptTemplate: "Review {{repository}}",
			ciSummary: "",
			accessScopeId: "scope-1",
			files: [],
			receiptFingerprint: "fp-1",
		});
		expect(result.launched).toBe(false);
		expect(result.error).toContain("invalid assets ref");
	});
});

describe("file broker", () => {
	it("reads renamed file new name at head, old name at base", async () => {
		const manifestFiles = [
			{
				filename: "src/new-name.ts",
				previousFilename: "src/old-name.ts",
				status: "renamed",
				baseSideRequired: true,
			},
		];
		const calls: Array<{ endpoint: string }> = [];
		const adapter = createGitHubGhAdapter({
			ghRunner: async (args) => {
				const endpoint = args[3];
				calls.push({ endpoint });
				// Return base64 content for the file.
				const content = Buffer.from("test content").toString("base64");
				return {
					ok: true,
					stdout: JSON.stringify({ content, encoding: "base64" }),
					stderr: "",
					exitCode: 0,
					missingBinary: false,
				};
			},
		});
		const parsed = { repository: "owner/repo", number: 1, host: "github.com" };

		// Request the new name → should use head ref.
		const resultNew = await brokerFileRequests(
			adapter,
			parsed as never,
			"head-sha-123",
			"base-sha-456",
			["src/new-name.ts"],
			manifestFiles,
		);
		expect(resultNew.ok).toBe(true);
		expect(calls[0]?.endpoint).toContain("ref=head-sha-123");

		// Request the old name → should use base ref.
		calls.length = 0;
		const resultOld = await brokerFileRequests(
			adapter,
			parsed as never,
			"head-sha-123",
			"base-sha-456",
			["src/old-name.ts"],
			manifestFiles,
		);
		expect(resultOld.ok).toBe(true);
		expect(calls[0]?.endpoint).toContain("ref=base-sha-456");
	});

	it("reads removed file at base ref", async () => {
		const manifestFiles = [
			{
				filename: "src/deleted.ts",
				previousFilename: null,
				status: "removed",
				baseSideRequired: true,
			},
		];
		const calls: Array<{ endpoint: string }> = [];
		const adapter = createGitHubGhAdapter({
			ghRunner: async (args) => {
				const endpoint = args[3];
				calls.push({ endpoint });
				const content = Buffer.from("deleted content").toString("base64");
				return {
					ok: true,
					stdout: JSON.stringify({ content, encoding: "base64" }),
					stderr: "",
					exitCode: 0,
					missingBinary: false,
				};
			},
		});
		const parsed = { repository: "owner/repo", number: 1, host: "github.com" };

		const result = await brokerFileRequests(
			adapter,
			parsed as never,
			"head-sha-123",
			"base-sha-456",
			["src/deleted.ts"],
			manifestFiles,
		);
		expect(result.ok).toBe(true);
		expect(calls[0]?.endpoint).toContain("ref=base-sha-456");
	});
});

describe("stdin error handling", () => {
	it("does not crash when child exits early with large stdin", async () => {
		// Spawn a process that exits immediately, then write a large stdin.
		// The stdin write should not cause an uncaught EPIPE exception.
		const largeInput = "x".repeat(1024 * 1024); // 1 MiB
		const result = await launchWorkerProcess("true", [], {
			timeoutMs: 5000,
			stdinInput: largeInput,
		});
		// The process exits with code 0; stdin write to closed pipe is
		// handled silently by the error listener.
		expect(result.ok).toBe(true);
	});
});

describe("prompt rendering with special characters", () => {
	it("treats $ patterns in values literally", () => {
		// Git refs can contain $, ', ` etc. The function replacer must
		// treat these literally, not as replacement patterns.
		const template = "Branch: {{head_branch}}";
		const result = renderAutoReviewPrompt(template, {
			pr_url: "url",
			repository: "repo",
			head_branch: "a$'b`c$$d", // contains $&, $', $`, $$
			base_branch: "main",
			head_sha: "abc123",
			base_sha: "def456",
			ci_summary: "ci",
		});
		expect(result.ok).toBe(true);
		if (result.ok) {
			expect(result.prompt).toBe("Branch: a$'b`c$$d");
		}
	});
});

describe("pre-aborted signal handling", () => {
	it("kills child immediately when caller signal is already aborted", async () => {
		const controller = new AbortController();
		controller.abort(); // pre-abort before launch
		const result = await launchWorkerProcess("sleep", ["10"], {
			timeoutMs: 10000,
			signal: controller.signal,
		});
		expect(result.cancelled).toBe(true);
		expect(result.ok).toBe(false);
	});
});

describe("file broker rename coverage", () => {
	it("does not report previousFilename as unknown for renamed files", async () => {
		const manifestFiles = [
			{
				filename: "src/new-name.ts",
				previousFilename: "src/old-name.ts",
				status: "renamed",
				baseSideRequired: true,
			},
		];
		const adapter = createGitHubGhAdapter({
			ghRunner: async () => {
				const content = Buffer.from("content").toString("base64");
				return {
					ok: true,
					stdout: JSON.stringify({ content, encoding: "base64" }),
					stderr: "",
					exitCode: 0,
					missingBinary: false,
				};
			},
		});
		const parsed = { repository: "owner/repo", number: 1, host: "github.com" };

		// Request the old name (previousFilename) at base — should be
		// recognized as known, not unknown.
		const result = await brokerFileRequests(
			adapter,
			parsed as never,
			"head-sha-123",
			"base-sha-456",
			["src/old-name.ts"],
			manifestFiles,
		);
		expect(result.ok).toBe(true);
		expect(result.coverage).not.toBeNull();
		expect(result.coverage?.unknown).toEqual([]);
	});
});
