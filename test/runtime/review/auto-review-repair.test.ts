import { describe, expect, it } from "vitest";
import {
	type GhApiRunner,
	type GhRunnerCommandResult,
	GitHubGhAdapter,
} from "../../../src/pr-tracking/github-gh-adapter";
import { parseCanonicalPrKey } from "../../../src/pr-tracking/pr-identity";
import { type PublicationJournalEntry, publishAutoReview } from "../../../src/review/review-publisher";
import { computeCandidateDigest, generatePublicationMarker } from "../../../src/review/review-renderer";
import { AUTO_REVIEW_VERDICT_SCHEMA_VERSION, type AutoReviewVerdict } from "../../../src/review/verdict-schema";

const parsedPr = parseCanonicalPrKey("github|github.com|owner/repo|123");
if (!parsedPr) {
	throw new Error("invalid test PR key");
}

const verdict: AutoReviewVerdict = {
	schemaVersion: AUTO_REVIEW_VERDICT_SCHEMA_VERSION,
	body: "No blocking issues found.",
	noBlockingIssues: true,
	coverageComplete: true,
	findings: [],
	changedFilesInspected: [],
	relatedFilesInspected: [],
	inlineAnchors: [],
};
const diffText =
	"diff --git a/src/auth.ts b/src/auth.ts\n--- a/src/auth.ts\n+++ b/src/auth.ts\n@@ -1 +1,2 @@\n context\n+added\n";

function jsonResult(value: unknown): GhRunnerCommandResult {
	return { ok: true, stdout: JSON.stringify(value), stderr: "", exitCode: 0, missingBinary: false };
}

describe("AUTOREV-05 repair coverage", () => {
	it("passes the reviewer token to gh and classifies secondary rate limits", async () => {
		const calls: Array<{ args: string[]; env?: NodeJS.ProcessEnv }> = [];
		const runner: GhApiRunner = async (args, _cwd, env) => {
			calls.push({ args, env });
			if (args.includes("POST")) {
				return {
					ok: false,
					stdout: "",
					stderr: "HTTP 403 secondary rate limit",
					exitCode: 1,
					missingBinary: false,
				};
			}
			if (args.includes("rate_limit")) {
				return jsonResult({ resources: { core: { reset: 123 } } });
			}
			throw new Error(`unexpected gh args: ${args.join(" ")}`);
		};
		const adapter = new GitHubGhAdapter({ ghRunner: runner });
		const outcome = await adapter.submitReview(parsedPr, {
			event: "COMMENT",
			body: "review",
			commitId: "head",
			token: "reviewer-token",
		});
		expect(outcome.kind).toBe("failed");
		if (outcome.kind === "failed") {
			expect(outcome.failure.category).toBe("rate_limit");
			expect(outcome.failure.rateLimitResetAt).toBe(123_000);
		}
		expect(calls).toHaveLength(2);
		expect(calls[0]?.env?.GH_TOKEN).toBe("reviewer-token");
		expect(calls[1]?.env?.GH_TOKEN).toBe("reviewer-token");
	});

	it("verifies the reviewer identity before an approval", async () => {
		let postCount = 0;
		let reviewBody = "";
		const runner: GhApiRunner = async (args) => {
			if (args.includes("user")) {
				return jsonResult({ login: "reviewer-bot" });
			}
			if (args.includes("POST")) {
				postCount += 1;
				const bodyArg = args.find((arg) => arg.startsWith("body="));
				reviewBody = bodyArg?.slice("body=".length) ?? "";
				return jsonResult({ id: 456, state: "APPROVED", user: { login: "reviewer-bot" } });
			}
			if (args.some((arg) => arg.includes("/reviews?"))) {
				return jsonResult(
					postCount === 0
						? []
						: [
								{
									id: 456,
									state: "APPROVED",
									commit_id: "head",
									user: { login: "reviewer-bot" },
									body: reviewBody,
								},
							],
				);
			}
			throw new Error(`unexpected gh args: ${args.join(" ")}`);
		};
		const result = await publishAutoReview(verdict, {
			adapter: new GitHubGhAdapter({ ghRunner: runner }),
			parsedPr,
			prAuthorLogin: "human-author",
			currentHeadSha: "head",
			canApprove: true,
			rolloutMode: "active",
			manifestFiles: [],
			diffText,
			fingerprint: "fingerprint123",
			headSha: "head",
			baseSha: "base",
			credential: {
				token: "reviewer-token",
				source: "auto_review_token",
				accessScopeId: "scope",
				login: "",
				isReviewerDedicated: true,
			},
		});
		expect(result.ok).toBe(true);
		expect(result.event).toBe("APPROVE");
		expect(result.journal.actorLogin).toBe("reviewer-bot");
		expect(postCount).toBe(1);
	});

	it("blocks self-approval instead of using an unknown placeholder", async () => {
		let postCount = 0;
		const runner: GhApiRunner = async (args) => {
			if (args.includes("user")) {
				return jsonResult({ login: "human-author" });
			}
			if (args.includes("POST")) {
				postCount += 1;
			}
			return jsonResult([]);
		};
		const result = await publishAutoReview(verdict, {
			adapter: new GitHubGhAdapter({ ghRunner: runner }),
			parsedPr,
			prAuthorLogin: "human-author",
			currentHeadSha: "head",
			canApprove: true,
			rolloutMode: "active",
			manifestFiles: [],
			diffText,
			fingerprint: "fingerprint123",
			headSha: "head",
			baseSha: "base",
			credential: {
				token: "reviewer-token",
				source: "auto_review_token",
				accessScopeId: "scope",
				login: "",
				isReviewerDedicated: true,
			},
		});
		expect(result.ok).toBe(false);
		expect(result.blocker).toContain("self_approval_forbidden");
		expect(postCount).toBe(0);
	});

	it("reconciles before writing and persists the journal without a duplicate POST", async () => {
		const marker = generatePublicationMarker({
			canonicalPrKey: "github|github.com|owner/repo|123",
			headSha: "head",
			fingerprint: "fingerprint123",
		});
		let postCount = 0;
		const journalWrites: PublicationJournalEntry[] = [];
		const runner: GhApiRunner = async (args) => {
			if (args.includes("POST")) {
				postCount += 1;
				return jsonResult({ id: 456, state: "COMMENTED", user: { login: "reviewer-bot" } });
			}
			if (args.some((arg) => arg.includes("/reviews?"))) {
				return jsonResult([
					{
						id: 456,
						state: "COMMENTED",
						commit_id: "head",
						user: { login: "reviewer-bot" },
						body: `marker: \`${marker}\``,
					},
				]);
			}
			throw new Error(`unexpected gh args: ${args.join(" ")}`);
		};
		const result = await publishAutoReview(verdict, {
			adapter: new GitHubGhAdapter({ ghRunner: runner }),
			parsedPr,
			prAuthorLogin: "human-author",
			currentHeadSha: "head",
			canApprove: false,
			rolloutMode: "active",
			manifestFiles: [],
			diffText,
			fingerprint: "fingerprint123",
			headSha: "head",
			baseSha: "base",
			credential: {
				token: "reviewer-token",
				source: "auto_review_token",
				accessScopeId: "scope",
				login: "reviewer-bot",
				isReviewerDedicated: true,
			},
			writeJournal: async (journal) => {
				journalWrites.push({ ...journal });
			},
		});
		expect(result.ok).toBe(true);
		expect(postCount).toBe(0);
		expect(journalWrites).toHaveLength(2);
		expect(journalWrites[0]?.published).toBe(false);
		expect(journalWrites[1]?.published).toBe(true);
	});

	it("uses SHA-256 for publication markers and candidate digests", () => {
		expect(
			generatePublicationMarker({
				canonicalPrKey: "github|github.com|owner/repo|123",
				headSha: "head",
				fingerprint: "fingerprint123",
			}),
		).toMatch(/^kanban-autorev-[0-9a-f]{64}$/);
		expect(computeCandidateDigest(verdict)).toMatch(/^[0-9a-f]{64}$/);
	});
});
