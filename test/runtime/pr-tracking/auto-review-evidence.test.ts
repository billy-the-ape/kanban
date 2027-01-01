import { describe, expect, it } from "vitest";
import {
	AUTO_REVIEW_MAX_MANIFEST_FILES,
	type AutoReviewEvidenceEnvelope,
	collectAutoReviewEvidence,
	evaluateAutoReviewMonitoredChecks,
	normalizeAutoReviewFileManifest,
	validateAutoReviewEvidenceCoverage,
} from "../../../src/pr-tracking/auto-review-evidence";
import type { AccessScope, GhRunnerCommandResult } from "../../../src/pr-tracking/github-gh-adapter";
import { createGitHubGhAdapter } from "../../../src/pr-tracking/github-gh-adapter";
import type { ParsedCanonicalPrKey } from "../../../src/pr-tracking/pr-identity";

const NOW = 1_700_000_000_000;
const SCOPE: AccessScope = { accessScopeId: "scope-1", login: "me", tokenSource: "GH_TOKEN" };
const PARSED: ParsedCanonicalPrKey = {
	provider: "github",
	host: "github.com",
	repository: "cline/kanban",
	number: 49,
};
const HEAD = "abc123";
const BASE = "base-1";
const MERGE_BASE = "merge-base-1";
const PR_ENDPOINT = "repos/cline/kanban/pulls/49";
const CHECK_RUNS_ENDPOINT = `repos/cline/kanban/commits/${HEAD}/check-runs`;
const STATUSES_ENDPOINT = `repos/cline/kanban/commits/${HEAD}/status`;
const FILES_ENDPOINT = "repos/cline/kanban/pulls/49/files";
const COMPARE_ENDPOINT = `repos/cline/kanban/compare/${BASE}...${HEAD}`;

type RestHandler = (page: number, callIndex: number) => { stdout: string } | { stderr: string };
type RestHandlers = Record<string, RestHandler>;

function makeAdapter(handlers: RestHandlers) {
	const perEndpoint = new Map<string, number>();
	const runner = async (args: string[], _cwd: string): Promise<GhRunnerCommandResult> => {
		const endpointRaw = args[3] ?? "";
		const [path, query] = endpointRaw.split("?");
		const callIndex = perEndpoint.get(path) ?? 0;
		perEndpoint.set(path, callIndex + 1);
		const page = Number(new URLSearchParams(query ?? "").get("page") ?? "1");
		const handler = handlers[path];
		if (!handler) {
			return { ok: false, stdout: "", stderr: "HTTP 404: Not Found", exitCode: 1, missingBinary: false };
		}
		const result = handler(page, callIndex);
		if ("stderr" in result) {
			return { ok: false, stdout: "", stderr: result.stderr, exitCode: 1, missingBinary: false };
		}
		return { ok: true, stdout: result.stdout, stderr: "", exitCode: 0, missingBinary: false };
	};
	return createGitHubGhAdapter({ ghRunner: runner, now: () => NOW, cwd: "/tmp/fake-repo" });
}

function prMetadataBody(headSha: string = HEAD, baseSha: string = BASE): string {
	return JSON.stringify({
		node_id: "PR_49",
		state: "open",
		draft: false,
		mergeable: true,
		mergeable_state: "clean",
		user: { login: "author-1", type: "User" },
		head: { sha: headSha, ref: "feature-branch", repo: { full_name: "cline/kanban" } },
		base: { sha: baseSha, ref: "main", repo: { full_name: "cline/kanban" } },
	});
}

function checkRunItem(id: number, name: string, headSha: string, status: string, conclusion: string | null) {
	return {
		id,
		head_sha: headSha,
		name,
		status,
		conclusion,
		started_at: "2026-01-01T00:00:00Z",
		completed_at: status === "completed" ? "2026-01-01T00:01:00Z" : null,
		app: { id: 1 },
	};
}

function statusItem(id: number, context: string, state: string) {
	return {
		id,
		context,
		state,
		created_at: "2026-01-01T00:00:00Z",
		updated_at: "2026-01-01T00:01:00Z",
		creator: { login: "ci-bot" },
	};
}

function fileItem(filename: string, status: string, patch?: string, previousFilename?: string) {
	return {
		filename,
		status,
		...(previousFilename ? { previous_filename: previousFilename } : {}),
		additions: patch ? 2 : 0,
		deletions: patch ? 1 : 0,
		changes: patch ? 3 : 0,
		...(patch !== undefined ? { patch } : {}),
	};
}

function happyHandlers(overrides: {
	metadataBodies?: string[];
	checkRuns?: unknown[];
	statuses?: unknown[];
	files?: unknown[];
}): RestHandlers {
	const metadataBodies = overrides.metadataBodies ?? [prMetadataBody(), prMetadataBody()];
	return {
		[PR_ENDPOINT]: (_page, callIndex) => ({
			stdout: metadataBodies[Math.min(callIndex, metadataBodies.length - 1)] ?? prMetadataBody(),
		}),
		[CHECK_RUNS_ENDPOINT]: () => ({
			stdout: JSON.stringify({
				total_count: (overrides.checkRuns ?? []).length,
				check_runs: overrides.checkRuns ?? [],
			}),
		}),
		[STATUSES_ENDPOINT]: () => ({
			stdout: JSON.stringify({ total_count: (overrides.statuses ?? []).length, statuses: overrides.statuses ?? [] }),
		}),
		[FILES_ENDPOINT]: (_page, callIndex) => {
			const items = overrides.files ?? [
				fileItem("src/auth.ts", "modified", "@@ -1 +1 @@"),
				fileItem("src/old.ts", "removed"),
			];
			// One full page per call: a single-page short list is complete.
			return { stdout: JSON.stringify(callIndex === 0 ? items : []) };
		},
		[COMPARE_ENDPOINT]: () => ({ stdout: JSON.stringify({ merge_base_commit: { sha: MERGE_BASE } }) }),
	};
}

describe("normalizeAutoReviewFileManifest", () => {
	it("parses statuses, omitted patches, and deleted/renamed base-side requirements", () => {
		const { files, truncated } = normalizeAutoReviewFileManifest([
			fileItem("src/auth.ts", "modified", "@@ patch @@"),
			fileItem("assets/logo.png", "modified"), // binary: patch omitted
			fileItem("src/old.ts", "removed"),
			fileItem("src/new.ts", "renamed", "@@ patch @@", "src/old-name.ts"),
		]);
		expect(truncated).toBe(false);
		expect(files).toHaveLength(4);
		expect(files[0]).toMatchObject({ filename: "src/auth.ts", hasPatch: true, baseSideRequired: false });
		expect(files[1]).toMatchObject({ filename: "assets/logo.png", hasPatch: false });
		expect(files[2]).toMatchObject({ filename: "src/old.ts", status: "removed", baseSideRequired: true });
		expect(files[3]).toMatchObject({
			status: "renamed",
			baseSideRequired: true,
			previousFilename: "src/old-name.ts",
		});
	});

	it("reports the GitHub manifest cap as truncated, never complete", () => {
		const items = Array.from({ length: AUTO_REVIEW_MAX_MANIFEST_FILES }, (_, index) =>
			fileItem(`f${index}.ts`, "modified", "x"),
		);
		const { truncated } = normalizeAutoReviewFileManifest(items);
		expect(truncated).toBe(true);
	});
});

describe("evaluateAutoReviewMonitoredChecks", () => {
	const runs = [checkRunItem(1, "build", HEAD, "completed", "success")];
	const statuses = [statusItem(1, "lint", "success")];

	it("treats terminal success and skipped as terminal", () => {
		const evaluation = evaluateAutoReviewMonitoredChecks(
			["build", "lint"],
			[...runs, checkRunItem(2, "docs", HEAD, "completed", "skipped")],
			statuses,
			HEAD,
		);
		expect(evaluation.terminal).toBe(true);
		expect(evaluation.anyFailure).toBe(false);
		expect(evaluation.checks.map((check) => check.state)).toEqual(["success", "success"]);
	});

	it("distinguishes terminal failure without blocking advisory review", () => {
		const evaluation = evaluateAutoReviewMonitoredChecks(
			["build"],
			[checkRunItem(1, "build", HEAD, "completed", "failure")],
			[],
			HEAD,
		);
		expect(evaluation.terminal).toBe(true);
		expect(evaluation.anyFailure).toBe(true);
		expect(evaluation.checks[0]?.state).toBe("failure");
	});

	it("distinguishes pending, missing, and stale attempts (all block)", () => {
		const pending = evaluateAutoReviewMonitoredChecks(
			["build"],
			[checkRunItem(1, "build", HEAD, "in_progress", null)],
			[],
			HEAD,
		);
		expect(pending.terminal).toBe(false);
		expect(pending.checks[0]?.state).toBe("pending");
		const missing = evaluateAutoReviewMonitoredChecks(["build"], [], [], HEAD);
		expect(missing.checks[0]?.state).toBe("missing");
		expect(missing.terminal).toBe(false);
		const stale = evaluateAutoReviewMonitoredChecks(
			["build"],
			[checkRunItem(1, "build", "older-sha", "completed", "success")],
			[],
			HEAD,
		);
		expect(stale.checks[0]?.state).toBe("stale");
		expect(stale.terminal).toBe(false);
	});

	it("never treats an empty monitored-check list as a pass", () => {
		const evaluation = evaluateAutoReviewMonitoredChecks([], runs, statuses, HEAD);
		expect(evaluation.terminal).toBe(false);
	});
});

describe("collectAutoReviewEvidence", () => {
	it("pins head/base/merge-base and collects a complete coherent snapshot", async () => {
		const adapter = makeAdapter(
			happyHandlers({
				checkRuns: [checkRunItem(1, "build", HEAD, "completed", "success")],
				statuses: [statusItem(1, "lint", "success")],
			}),
		);
		const { envelope, failures } = await collectAutoReviewEvidence(adapter, PARSED, SCOPE, {
			policyRevision: 3,
			monitoredChecks: ["build", "lint"],
		});
		expect(failures).toHaveLength(0);
		expect(envelope.complete).toBe(true);
		expect(envelope.headSha).toBe(HEAD);
		expect(envelope.baseSha).toBe(BASE);
		expect(envelope.mergeBaseSha).toBe(MERGE_BASE);
		expect(envelope.filesComplete).toBe(true);
		expect(envelope.files).toHaveLength(2);
		expect(envelope.ci?.terminal).toBe(true);
		expect(envelope.ci?.anyFailure).toBe(false);
	});

	it("discards evidence when the head changes during collection", async () => {
		const adapter = makeAdapter(
			happyHandlers({
				metadataBodies: [prMetadataBody(HEAD), prMetadataBody("new-head-sha")],
				checkRuns: [checkRunItem(1, "build", HEAD, "completed", "success")],
			}),
		);
		const { envelope } = await collectAutoReviewEvidence(adapter, PARSED, SCOPE, {
			policyRevision: 3,
			monitoredChecks: ["build"],
		});
		expect(envelope.complete).toBe(false);
		expect(envelope.reasons).toContain("head_changed");
	});

	it("discards immediately on a declared head mismatch without source reads", async () => {
		const adapter = makeAdapter(happyHandlers({}));
		const { envelope } = await collectAutoReviewEvidence(adapter, PARSED, SCOPE, {
			policyRevision: 3,
			monitoredChecks: ["build"],
			declaredHeadSha: "some-other-sha",
		});
		expect(envelope.complete).toBe(false);
		expect(envelope.reasons).toContain("declared_head_mismatch");
		expect(envelope.files).toHaveLength(0);
		expect(envelope.ci).toBeNull();
	});

	it("fails closed when CI sources are unreadable", async () => {
		const handlers = happyHandlers({ checkRuns: [checkRunItem(1, "build", HEAD, "completed", "success")] });
		handlers[CHECK_RUNS_ENDPOINT] = () => ({ stderr: "HTTP 500: server error" });
		const adapter = makeAdapter(handlers);
		const { envelope, failures } = await collectAutoReviewEvidence(adapter, PARSED, SCOPE, {
			policyRevision: 3,
			monitoredChecks: ["build"],
		});
		expect(envelope.complete).toBe(false);
		expect(envelope.ci).toBeNull();
		expect(envelope.reasons).toContain("check_runs_incomplete");
		expect(failures.length).toBeGreaterThan(0);
	});

	it("fails closed when the changed-file manifest is partial", async () => {
		const handlers = happyHandlers({});
		handlers[FILES_ENDPOINT] = (_page, callIndex) =>
			callIndex === 0 ? { stderr: "HTTP 500: server error" } : { stdout: "[]" };
		const adapter = makeAdapter(handlers);
		const { envelope } = await collectAutoReviewEvidence(adapter, PARSED, SCOPE, {
			policyRevision: 3,
			monitoredChecks: ["build"],
		});
		expect(envelope.complete).toBe(false);
		expect(envelope.filesComplete).toBe(false);
		expect(envelope.reasons).toContain("files_manifest_incomplete");
	});
});

describe("validateAutoReviewEvidenceCoverage", () => {
	function envelopeWithFiles(): AutoReviewEvidenceEnvelope {
		return {
			schemaVersion: 1,
			accessScopeId: "scope-1",
			checkedAt: NOW,
			policyRevision: 1,
			headSha: HEAD,
			baseSha: BASE,
			mergeBaseSha: MERGE_BASE,
			headRepository: "cline/kanban",
			headRef: "feature-branch",
			baseRepository: "cline/kanban",
			baseRef: "main",
			prState: "open",
			draft: false,
			files: [
				{
					filename: "src/auth.ts",
					previousFilename: null,
					status: "modified",
					additions: 1,
					deletions: 1,
					hasPatch: true,
					baseSideRequired: false,
				},
				{
					filename: "src/old.ts",
					previousFilename: null,
					status: "removed",
					additions: 0,
					deletions: 5,
					hasPatch: false,
					baseSideRequired: true,
				},
			],
			filesComplete: true,
			ci: { checks: [], terminal: true, anyFailure: false },
			complete: true,
			reasons: [],
		};
	}

	it("validates coverage against the server manifest and delivered evidence", () => {
		const envelope = envelopeWithFiles();
		const covered = validateAutoReviewEvidenceCoverage(envelope, [
			{ filename: "src/auth.ts", side: "head" },
			{ filename: "src/old.ts", side: "base" },
		]);
		expect(covered.complete).toBe(true);
		const missing = validateAutoReviewEvidenceCoverage(envelope, [{ filename: "src/auth.ts", side: "head" }]);
		expect(missing.complete).toBe(false);
		expect(missing.missing).toEqual(["src/old.ts"]);
	});

	it("rejects delivered paths outside the manifest and incomplete envelopes", () => {
		const envelope = envelopeWithFiles();
		const unknown = validateAutoReviewEvidenceCoverage(envelope, [
			{ filename: "src/auth.ts", side: "head" },
			{ filename: "src/old.ts", side: "base" },
			{ filename: "src/not-in-pr.ts", side: "head" },
		]);
		expect(unknown.complete).toBe(false);
		expect(unknown.unknown).toEqual(["src/not-in-pr.ts"]);
		const incomplete = validateAutoReviewEvidenceCoverage({ ...envelope, complete: false }, [
			{ filename: "src/auth.ts", side: "head" },
			{ filename: "src/old.ts", side: "base" },
		]);
		expect(incomplete.complete).toBe(false);
	});
});
