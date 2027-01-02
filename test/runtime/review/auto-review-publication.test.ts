// AUTOREV-05: acceptance tests for verdict validation and Kanban-only
// GitHub review publication.
//
// Uses deterministic fake GitHub runners and synthetic diffs.
// No live reviews in automated tests.
import { describe, expect, it } from "vitest";
import { type GhApiRunner, GitHubGhAdapter } from "../../../src/pr-tracking/github-gh-adapter";
import { parseCanonicalPrKey } from "../../../src/pr-tracking/pr-identity";
import { publishAutoReview } from "../../../src/review/review-publisher";
import { renderReviewBody } from "../../../src/review/review-renderer";
import { checkReviewerPermission, resolveReviewerCredential } from "../../../src/review/reviewer-credentials";
import { AUTO_REVIEW_VERDICT_SCHEMA_VERSION, type AutoReviewVerdict } from "../../../src/review/verdict-schema";
import {
	extractAddedLines,
	isEligibleForApproval,
	type ServerManifestFile,
	validateAutoReviewVerdict,
} from "../../../src/review/verdict-validation";

// ── Test fixtures ──────────────────────────────────────────────────────────

const validVerdict: AutoReviewVerdict = {
	schemaVersion: AUTO_REVIEW_VERDICT_SCHEMA_VERSION,
	body: "## Review Summary\n\nNo blocking issues found. The changes look good.",
	noBlockingIssues: true,
	coverageComplete: true,
	findings: [],
	changedFilesInspected: [
		{ filename: "src/auth.ts", note: "Authentication logic looks correct" },
		{ filename: "src/types.ts", note: null },
	],
	relatedFilesInspected: [{ filename: "src/config.ts", note: "Configuration is properly validated" }],
	inlineAnchors: [],
};

const manifestFiles: ServerManifestFile[] = [
	{
		filename: "src/auth.ts",
		previousFilename: null,
		status: "modified",
		additions: 10,
		deletions: 2,
		hasPatch: true,
		baseSideRequired: false,
	},
	{
		filename: "src/types.ts",
		previousFilename: null,
		status: "modified",
		additions: 5,
		deletions: 1,
		hasPatch: true,
		baseSideRequired: false,
	},
];

const diffText = `diff --git a/src/auth.ts b/src/auth.ts
index abc123..def456 100644
--- a/src/auth.ts
+++ b/src/auth.ts
@@ -10,3 +10,5 @@
 context line
+added line 1
+added line 2
 another context
diff --git a/src/types.ts b/src/types.ts
index ghi789..jkl012 100644
--- a/src/types.ts
+++ b/src/types.ts
@@ -5,2 +5,3 @@
 context
+new type definition
`;

// ── Verdict validation tests ───────────────────────────────────────────────

describe("verdict validation", () => {
	it("accepts a valid verdict with complete coverage", () => {
		const result = validateAutoReviewVerdict(validVerdict, manifestFiles, diffText, "abc123head");
		expect(result.valid).toBe(true);
		expect(result.errors).toHaveLength(0);
		expect(result.noBlockingIssues).toBe(true);
		expect(result.coverageComplete).toBe(true);
	});

	it("rejects verdict with blocking findings but noBlockingIssues=true", () => {
		const verdict: AutoReviewVerdict = {
			...validVerdict,
			noBlockingIssues: true,
			findings: [{ id: "f1", severity: "blocking", filePath: "src/auth.ts", line: 12, message: "Security issue" }],
		};
		const result = validateAutoReviewVerdict(verdict, manifestFiles, diffText, "abc123head");
		expect(result.valid).toBe(false);
		expect(result.errors.some((e) => e.includes("noBlockingIssues"))).toBe(true);
	});

	it("rejects verdict with invalid file paths", () => {
		const verdict: AutoReviewVerdict = {
			...validVerdict,
			changedFilesInspected: [{ filename: "/etc/passwd", note: "bad path" }],
		};
		const result = validateAutoReviewVerdict(verdict, manifestFiles, diffText, "abc123head");
		expect(result.valid).toBe(false);
		expect(result.errors.some((e) => e.includes("invalid path"))).toBe(true);
	});

	it("rejects verdict with path traversal", () => {
		const verdict: AutoReviewVerdict = {
			...validVerdict,
			changedFilesInspected: [{ filename: "../secret", note: "traversal" }],
		};
		const result = validateAutoReviewVerdict(verdict, manifestFiles, diffText, "abc123head");
		expect(result.valid).toBe(false);
		expect(result.errors.some((e) => e.includes("traversal"))).toBe(true);
	});

	it("rejects inline anchors on non-added lines", () => {
		const verdict: AutoReviewVerdict = {
			...validVerdict,
			inlineAnchors: [{ filename: "src/auth.ts", line: 10, body: "context line comment" }],
		};
		const result = validateAutoReviewVerdict(verdict, manifestFiles, diffText, "abc123head");
		expect(result.valid).toBe(false);
		expect(result.errors.some((e) => e.includes("added line"))).toBe(true);
	});

	it("accepts inline anchors on added lines", () => {
		const verdict: AutoReviewVerdict = {
			...validVerdict,
			inlineAnchors: [{ filename: "src/auth.ts", line: 11, body: "added line comment" }],
		};
		const result = validateAutoReviewVerdict(verdict, manifestFiles, diffText, "abc123head");
		expect(result.valid).toBe(true);
	});

	it("rejects verdict with body exceeding maximum length", () => {
		const verdict: AutoReviewVerdict = {
			...validVerdict,
			body: "x".repeat(17000),
		};
		const result = validateAutoReviewVerdict(verdict, manifestFiles, diffText, "abc123head");
		expect(result.valid).toBe(false);
		expect(result.errors.some((e) => e.includes("maximum length"))).toBe(true);
	});

	it("detects incomplete coverage when manifest files lack patches", () => {
		const manifestWithBinary: ServerManifestFile[] = [
			...manifestFiles,
			{
				filename: "image.png",
				previousFilename: null,
				status: "added",
				additions: 0,
				deletions: 0,
				hasPatch: false,
				baseSideRequired: false,
			},
		];
		const result = validateAutoReviewVerdict(validVerdict, manifestWithBinary, diffText, "abc123head");
		expect(result.coverageComplete).toBe(false);
	});
});

describe("added line extraction", () => {
	it("extracts added lines from a unified diff", () => {
		const added = extractAddedLines(diffText);
		expect(added.has("src/auth.ts:11")).toBe(true);
		expect(added.has("src/auth.ts:12")).toBe(true);
		expect(added.has("src/types.ts:6")).toBe(true);
		expect(added.has("src/auth.ts:10")).toBe(false); // context line
	});
});

// ── Markdown rendering tests ───────────────────────────────────────────────

describe("review body rendering", () => {
	it("preserves Markdown in the body", () => {
		const body = renderReviewBody(validVerdict, {
			headSha: "abc123head",
			repository: "owner/repo",
			prNumber: 123,
			publicationMarker: "kanban-autorev-test",
			candidateDigest: "digest123",
		});
		expect(body).toContain("## Review Summary");
		expect(body).toContain("No blocking issues found");
	});

	it("adds collapsible changed files inspected section", () => {
		const body = renderReviewBody(validVerdict, {
			headSha: "abc123head",
			repository: "owner/repo",
			prNumber: 123,
			publicationMarker: "kanban-autorev-test",
			candidateDigest: "digest123",
		});
		expect(body).toContain("<details>");
		expect(body).toContain("Changed files inspected");
		expect(body).toContain("src/auth.ts");
		expect(body).toContain("https://github.com/owner/repo/blob/abc123head/src/auth.ts");
	});

	it("adds collapsible related files inspected section", () => {
		const body = renderReviewBody(validVerdict, {
			headSha: "abc123head",
			repository: "owner/repo",
			prNumber: 123,
			publicationMarker: "kanban-autorev-test",
			candidateDigest: "digest123",
		});
		expect(body).toContain("Related files inspected");
		expect(body).toContain("src/config.ts");
	});

	it("includes publication marker in the body", () => {
		const body = renderReviewBody(validVerdict, {
			headSha: "abc123head",
			repository: "owner/repo",
			prNumber: 123,
			publicationMarker: "kanban-autorev-test123",
			candidateDigest: "digest123",
		});
		expect(body).toContain("kanban-autorev-test123");
		expect(body).toContain("candidate: `digest123`");
	});

	it("labels CI context as not reviewer verification", () => {
		const body = renderReviewBody(validVerdict, {
			headSha: "abc123head",
			repository: "owner/repo",
			prNumber: 123,
			publicationMarker: "kanban-autorev-test",
			candidateDigest: "digest123",
			ciSummary: "build:success, test:success",
		});
		expect(body).toContain("CI context");
		expect(body).toContain("not reviewer-executed verification");
	});
});

// ── Approval eligibility tests ────────────────────────────────────────────

describe("approval eligibility", () => {
	const validValidation = validateAutoReviewVerdict(validVerdict, manifestFiles, diffText, "abc123head");

	it("allows approval when all conditions hold", () => {
		const result = isEligibleForApproval(validValidation, {
			canApprove: true,
			reviewerLogin: "reviewer-bot",
			prAuthorLogin: "human-author",
			headSha: "abc123head",
			currentHeadSha: "abc123head",
		});
		expect(result.eligible).toBe(true);
	});

	it("rejects approval when canApprove is false", () => {
		const result = isEligibleForApproval(validValidation, {
			canApprove: false,
			reviewerLogin: "reviewer-bot",
			prAuthorLogin: "human-author",
			headSha: "abc123head",
			currentHeadSha: "abc123head",
		});
		expect(result.eligible).toBe(false);
		expect(result.reason).toBe("approval_disabled");
	});

	it("rejects self-approval", () => {
		const result = isEligibleForApproval(validValidation, {
			canApprove: true,
			reviewerLogin: "human-author",
			prAuthorLogin: "human-author",
			headSha: "abc123head",
			currentHeadSha: "abc123head",
		});
		expect(result.eligible).toBe(false);
		expect(result.reason).toBe("self_approval_forbidden");
	});

	it("rejects approval with unknown identity", () => {
		const result = isEligibleForApproval(validValidation, {
			canApprove: true,
			reviewerLogin: "",
			prAuthorLogin: "human-author",
			headSha: "abc123head",
			currentHeadSha: "abc123head",
		});
		expect(result.eligible).toBe(false);
		expect(result.reason).toBe("reviewer_identity_unknown");
	});

	it("rejects approval when head changed", () => {
		const result = isEligibleForApproval(validValidation, {
			canApprove: true,
			reviewerLogin: "reviewer-bot",
			prAuthorLogin: "human-author",
			headSha: "abc123head",
			currentHeadSha: "def456head",
		});
		expect(result.eligible).toBe(false);
		expect(result.reason).toBe("head_changed");
	});

	it("rejects approval with blocking findings", () => {
		const verdictWithBlocking: AutoReviewVerdict = {
			...validVerdict,
			noBlockingIssues: false,
			findings: [{ id: "f1", severity: "blocking", filePath: "src/auth.ts", line: 12, message: "Security issue" }],
		};
		const validation = validateAutoReviewVerdict(verdictWithBlocking, manifestFiles, diffText, "abc123head");
		const result = isEligibleForApproval(validation, {
			canApprove: true,
			reviewerLogin: "reviewer-bot",
			prAuthorLogin: "human-author",
			headSha: "abc123head",
			currentHeadSha: "abc123head",
		});
		expect(result.eligible).toBe(false);
		expect(result.reason).toBe("blocking_findings_present");
	});
});

// ── Credential resolution tests ───────────────────────────────────────────

describe("reviewer credential resolution", () => {
	it("prefers separate reviewer token when available", () => {
		const result = resolveReviewerCredential({
			canApprove: true,
			env: { KANBAN_AUTO_REVIEW_GH_TOKEN: "reviewer-pat-token" },
		});
		expect(result.ok).toBe(true);
		if (result.ok) {
			expect(result.credential.source).toBe("auto_review_token");
			expect(result.credential.isReviewerDedicated).toBe(true);
		}
	});

	it("falls back to service token for comment-only", () => {
		const result = resolveReviewerCredential({
			canApprove: false,
			env: { GH_TOKEN: "service-token" },
		});
		expect(result.ok).toBe(true);
		if (result.ok) {
			expect(result.credential.source).toBe("service_fallback");
			expect(result.credential.isReviewerDedicated).toBe(false);
		}
	});

	it("rejects approval without separate reviewer token", () => {
		const result = resolveReviewerCredential({
			canApprove: true,
			env: { GH_TOKEN: "service-token" },
		});
		expect(result.ok).toBe(false);
		if (!result.ok) {
			expect(result.category).toBe("missing");
			expect(result.error).toContain("KANBAN_AUTO_REVIEW_GH_TOKEN");
		}
	});

	it("rejects when no credential available", () => {
		const result = resolveReviewerCredential({
			canApprove: false,
			env: {},
		});
		expect(result.ok).toBe(false);
		if (!result.ok) {
			expect(result.category).toBe("missing");
		}
	});
});

describe("reviewer permission check", () => {
	it("allows comment-only with any known identity", () => {
		const result = checkReviewerPermission({
			reviewerLogin: "any-user",
			prAuthorLogin: "author",
			canApprove: false,
		});
		expect(result.allowed).toBe(true);
	});

	it("rejects self-approval", () => {
		const result = checkReviewerPermission({
			reviewerLogin: "author",
			prAuthorLogin: "author",
			canApprove: true,
		});
		expect(result.allowed).toBe(false);
		expect(result.reason).toBe("self_approval_forbidden");
	});

	it("rejects unknown identity for approval", () => {
		const result = checkReviewerPermission({
			reviewerLogin: "",
			prAuthorLogin: "author",
			canApprove: true,
		});
		expect(result.allowed).toBe(false);
		expect(result.reason).toBe("reviewer_identity_unknown");
	});
});

// ── Publication policy tests ──────────────────────────────────────────────

describe("publication policy", () => {
	const testCredential = {
		token: "test-token",
		source: "service_fallback" as const,
		accessScopeId: "test-scope",
		login: "kanban-bot",
		isReviewerDedicated: false,
	};

	it("submits COMMENT when approval is off", async () => {
		const parsedPr = parseCanonicalPrKey("github|github.com|owner/repo|123");
		if (!parsedPr) throw new Error("invalid PR key");

		let reviewBody = "";
		const runner: GhApiRunner = async (args) => {
			if (args.includes("POST")) {
				const bodyArg = args.find((arg) => arg.startsWith("body="));
				reviewBody = bodyArg?.slice("body=".length) ?? "";
				return {
					ok: true,
					stdout: JSON.stringify({ id: 456, state: "COMMENTED", user: { login: "kanban-bot" } }),
					stderr: "",
					exitCode: 0,
					missingBinary: false,
				};
			}
			return {
				ok: true,
				stdout: JSON.stringify([
					{
						id: 456,
						state: "COMMENTED",
						commit_id: "abc123head",
						user: { login: "kanban-bot" },
						body: reviewBody,
					},
				]),
				stderr: "",
				exitCode: 0,
				missingBinary: false,
			};
		};
		const adapter = new GitHubGhAdapter({ ghRunner: runner });

		const result = await publishAutoReview(validVerdict, {
			adapter,
			parsedPr,
			prAuthorLogin: "human-author",
			currentHeadSha: "abc123head",
			canApprove: false,
			rolloutMode: "active",
			manifestFiles,
			diffText,
			fingerprint: "fingerprint123",
			headSha: "abc123head",
			baseSha: "base456",
			credential: testCredential,
		});

		expect(result.ok).toBe(true);
		expect(result.event).toBe("COMMENT");
		expect(result.journal.published).toBe(true);
	});

	it("blocks publication when rollout mode is off", async () => {
		const parsedPr = parseCanonicalPrKey("github|github.com|owner/repo|123");
		if (!parsedPr) throw new Error("invalid PR key");

		const runner: GhApiRunner = async () => ({
			ok: true,
			stdout: "{}",
			stderr: "",
			exitCode: 0,
			missingBinary: false,
		});
		const adapter = new GitHubGhAdapter({ ghRunner: runner });

		const result = await publishAutoReview(validVerdict, {
			adapter,
			parsedPr,
			prAuthorLogin: "human-author",
			currentHeadSha: "abc123head",
			canApprove: false,
			rolloutMode: "off",
			manifestFiles,
			diffText,
			fingerprint: "fingerprint123",
			headSha: "abc123head",
			baseSha: "base456",
			credential: testCredential,
		});

		expect(result.ok).toBe(false);
		expect(result.blocker).toContain("rollout mode");
	});

	it("blocks publication when rollout mode is dry-run", async () => {
		const parsedPr = parseCanonicalPrKey("github|github.com|owner/repo|123");
		if (!parsedPr) throw new Error("invalid PR key");

		const runner: GhApiRunner = async () => ({
			ok: true,
			stdout: "{}",
			stderr: "",
			exitCode: 0,
			missingBinary: false,
		});
		const adapter = new GitHubGhAdapter({ ghRunner: runner });

		const result = await publishAutoReview(validVerdict, {
			adapter,
			parsedPr,
			prAuthorLogin: "human-author",
			currentHeadSha: "abc123head",
			canApprove: false,
			rolloutMode: "dry-run",
			manifestFiles,
			diffText,
			fingerprint: "fingerprint123",
			headSha: "abc123head",
			baseSha: "base456",
			credential: testCredential,
		});

		expect(result.ok).toBe(false);
		expect(result.blocker).toContain("rollout mode");
	});

	it("never submits APPROVE when canApprove is false", async () => {
		const parsedPr = parseCanonicalPrKey("github|github.com|owner/repo|123");
		if (!parsedPr) throw new Error("invalid PR key");

		let postArgs: string[] = [];
		let reviewBody = "";
		const runner: GhApiRunner = async (args) => {
			if (args.includes("POST")) {
				postArgs = args;
				const bodyArg = args.find((arg) => arg.startsWith("body="));
				reviewBody = bodyArg?.slice("body=".length) ?? "";
				return {
					ok: true,
					stdout: JSON.stringify({ id: 456, state: "COMMENTED", user: { login: "kanban-bot" } }),
					stderr: "",
					exitCode: 0,
					missingBinary: false,
				};
			}
			return {
				ok: true,
				stdout: JSON.stringify([
					{
						id: 456,
						state: "COMMENTED",
						commit_id: "abc123head",
						user: { login: "kanban-bot" },
						body: reviewBody,
					},
				]),
				stderr: "",
				exitCode: 0,
				missingBinary: false,
			};
		};
		const adapter = new GitHubGhAdapter({ ghRunner: runner });

		const result = await publishAutoReview(validVerdict, {
			adapter,
			parsedPr,
			prAuthorLogin: "human-author",
			currentHeadSha: "abc123head",
			canApprove: false,
			rolloutMode: "active",
			manifestFiles,
			diffText,
			fingerprint: "fingerprint123",
			headSha: "abc123head",
			baseSha: "base456",
			credential: testCredential,
		});

		expect(result.ok).toBe(true);
		expect(result.event).toBe("COMMENT");
		expect(postArgs).toContain("event=COMMENT");
		expect(postArgs).not.toContain("event=APPROVE");
	});
});
