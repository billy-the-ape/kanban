// AUTOREV-04: local auto-review worker launcher.
//
// Implements the `AutoReviewWorkerLauncher` port from AUTOREV-03. Resolves
// and validates the run identity, effective settings, and rollout mode
// immediately before launch. Fetches the exact-head diff and PR metadata
// through Kanban's read-only GitHub adapter. Loads pinned trusted assets and
// the rendered prompt. Launches the selected harness adapter with a scrubbed
// environment and enforceable isolation. Normalizes the final result into
// Kanban's common verdict contract.
//
// This PR performs NO GitHub review submission — publication is AUTOREV-05.

import { getRuntimeReviewHarnessCatalog } from "../core/review-harness-catalog";
import type { AutoReviewLaunchInput, AutoReviewWorkerLauncher } from "../pr-tracking/auto-review-orchestration";
import type { GitHubGhAdapter } from "../pr-tracking/github-gh-adapter";
import { parseCanonicalPrKey } from "../pr-tracking/pr-identity";
import type { HarnessAdapter, HarnessLaunchInput } from "./harness-contracts";
import { checkLlamaSwapCapacity, type LlamaSwapConfig } from "./llama-swap";
import { AUTO_REVIEW_MAX_DIFF_SIZE_BYTES } from "./path-validation";
import { PiReviewHarnessAdapter } from "./pi-adapter";

/** Registry of audited harness adapters. Each factory takes the inference config. */
const HARNESS_ADAPTERS: Record<string, (inference: LlamaSwapConfig) => HarnessAdapter> = {
	pi: (inference) => new PiReviewHarnessAdapter(inference),
	// Vibe adapter is optional and arrives separately; it is NOT a default.
	// vibe: (inference) => new VibeReviewHarnessAdapter(inference),
};

export interface AutoReviewWorkerConfig {
	/** GitHub adapter for diff/file reads (Kanban's credential). */
	adapter: GitHubGhAdapter;
	/** Local inference configuration (llama-swap direct). */
	inference: LlamaSwapConfig;
	/** Pinned trusted assets reference (full lowercase 40-char commit SHA). */
	assetsRef: string;
	/** Isolated state root for harness state (no repository workspaces). */
	stateRoot?: string;
	/** Worker timeout override (ms). */
	timeoutMs?: number;
}

/**
 * Render the auto-review prompt template with the provided variables.
 * Uses the existing `{{token}}` interpolation convention. Unknown tokens
 * remain untouched; missing required values block the run.
 */
export function renderAutoReviewPrompt(
	template: string,
	variables: Record<string, string>,
): { ok: true; prompt: string } | { ok: false; error: string } {
	const required = ["pr_url", "repository", "head_branch", "base_branch", "head_sha", "base_sha"];
	// ci_summary is intentionally NOT required: a PR with no CI checks has
	// an empty summary, which is valid context (not a missing value).
	for (const key of required) {
		if (!(key in variables) || variables[key] === "") {
			return { ok: false, error: `missing required prompt variable: ${key}` };
		}
	}
	// ci_summary must be present (even if empty) so the template token is
	// substituted; if absent, treat it as an empty string.
	if (!("ci_summary" in variables)) {
		variables.ci_summary = "";
	}
	let rendered = template;
	for (const [key, value] of Object.entries(variables)) {
		// Use a function replacer so `$&`, `$'`, `` $` ``, `$$` in values
		// are treated literally (git refs can legally contain these).
		rendered = rendered.replaceAll(`{{${key}}}`, () => value);
	}
	return { ok: true, prompt: rendered };
}

/**
 * Fetch the exact-head diff through the read-only GitHub adapter.
 * Uses the compare endpoint: GET /repos/{owner}/{repo}/compare/{base}...{head}
 * Reconstructs a unified diff from per-file patches.
 *
 * Validates coverage against the server manifest: every manifest file with
 * `hasPatch: true` must have a corresponding patch in the compare response.
 * Files without patches (binary, oversized) are flagged — the reviewer is
 * told the diff may be incomplete. Returns a blocker when coverage cannot
 * be established, never a silent partial diff.
 */
async function fetchExactHeadDiff(
	adapter: GitHubGhAdapter,
	repository: string,
	baseSha: string,
	headSha: string,
	manifestFiles: ReadonlyArray<{
		filename: string;
		previousFilename: string | null;
		hasPatch: boolean;
		status: string;
	}>,
): Promise<{ ok: true; diffText: string; incomplete: string[] } | { ok: false; error: string }> {
	const endpoint = `repos/${repository}/compare/${baseSha}...${headSha}`;
	const outcome = await adapter.callRest(endpoint);
	if (outcome.kind !== "json") {
		return { ok: false, error: `failed to fetch diff: ${outcome.kind}` };
	}
	const data = outcome.data as Record<string, unknown>;
	const files = data.files as Array<Record<string, unknown>> | undefined;
	if (!Array.isArray(files)) {
		return { ok: false, error: "compare response missing files array" };
	}

	// Build a set of filenames that have patches in the compare response.
	const patchedFiles = new Set<string>();
	let diffText = "";
	for (const file of files) {
		const filename = file.filename;
		const patch = file.patch;
		if (typeof filename === "string") {
			if (typeof patch === "string") {
				patchedFiles.add(filename);
				diffText += `diff --git a/${filename} b/${filename}\n${patch}\n`;
			}
		}
	}

	// Coverage validation: every manifest file that should have a patch
	// must appear in the compare response. Files with omitted patches
	// (binary/oversized) are reported as incomplete.
	const incomplete: string[] = [];
	for (const manifestFile of manifestFiles) {
		if (manifestFile.hasPatch && !patchedFiles.has(manifestFile.filename)) {
			incomplete.push(manifestFile.filename);
		}
	}
	// Also check for manifest files missing entirely from the compare
	// response (compare caps at 300 files).
	for (const manifestFile of manifestFiles) {
		if (!files.some((f) => f.filename === manifestFile.filename)) {
			if (!incomplete.includes(manifestFile.filename)) {
				incomplete.push(manifestFile.filename);
			}
		}
	}

	if (Buffer.byteLength(diffText, "utf8") > AUTO_REVIEW_MAX_DIFF_SIZE_BYTES) {
		return { ok: false, error: `diff exceeds size bound (${AUTO_REVIEW_MAX_DIFF_SIZE_BYTES} bytes)` };
	}
	return { ok: true, diffText, incomplete };
}

/**
 * Load pinned trusted assets. Assets must come from a finalized host-managed
 * source, never an unmerged PR or untrusted repository content. The assets
 * ref must be a full lowercase 40-character commit SHA.
 */
function validatePinnedAssets(assetsRef: string): { ok: true } | { ok: false; error: string } {
	if (!/^[0-9a-f]{40}$/.test(assetsRef)) {
		return {
			ok: false,
			error: `invalid assets ref: expected full lowercase 40-char commit SHA, got "${assetsRef}"`,
		};
	}
	return { ok: true };
}

/**
 * Local auto-review worker launcher. Implements the AUTOREV-03 port.
 */
export class LocalAutoReviewWorkerLauncher implements AutoReviewWorkerLauncher {
	private readonly config: AutoReviewWorkerConfig;

	constructor(config: AutoReviewWorkerConfig) {
		this.config = config;
	}

	async launch(
		input: AutoReviewLaunchInput,
	): Promise<{ launched: boolean; error?: string; verdict?: unknown; diffText?: string }> {
		const controller = new AbortController();
		const timeoutId = setTimeout(() => controller.abort(), this.config.timeoutMs ?? 120_000);

		try {
			// 1. Validate pinned trusted assets FIRST (no host state needed).
			const assetsResult = validatePinnedAssets(this.config.assetsRef);
			if (!assetsResult.ok) {
				return { launched: false, error: assetsResult.error };
			}

			// 2. Resolve and validate the run identity and effective settings.
			const catalog = getRuntimeReviewHarnessCatalog();
			const entry = catalog.harnesses.find((h) => h.id === input.harnessId);
			if (!entry) {
				return { launched: false, error: `unknown harness: ${input.harnessId}` };
			}
			if (!entry.available) {
				return { launched: false, error: entry.blocker ?? `harness ${input.harnessId} is unavailable` };
			}

			// 3. Parse the canonical PR key.
			const parsed = parseCanonicalPrKey(input.canonicalPrKey);
			if (!parsed) {
				return { launched: false, error: `malformed PR key: ${input.canonicalPrKey}` };
			}

			// 4. Fetch PR metadata to get branch names for the prompt.
			const metadataResult = await this.config.adapter.readPrMetadata(
				parsed,
				{
					accessScopeId: input.accessScopeId,
					login: "",
					tokenSource: "",
				},
				{ fresh: true, recordDigest: false },
			);
			if (metadataResult.kind !== "ok") {
				return { launched: false, error: `failed to fetch PR metadata: ${metadataResult.kind}` };
			}
			const metadata = metadataResult.metadata;

			// 5. Fetch the exact-head diff through the read-only adapter.
			if (!input.baseSha) {
				return { launched: false, error: "base SHA is required for exact-head diff" };
			}
			const diffResult = await fetchExactHeadDiff(
				this.config.adapter,
				parsed.repository,
				input.baseSha,
				input.headSha,
				input.files,
			);
			if (!diffResult.ok) {
				return { launched: false, error: diffResult.error };
			}
			// If any manifest file's patch is missing from the compare
			// response, the diff is incomplete — block rather than let the
			// reviewer approve over partial evidence.
			if (diffResult.incomplete.length > 0) {
				return {
					launched: false,
					error: `diff incomplete: missing patches for ${diffResult.incomplete.join(", ")}`,
				};
			}

			// 6. Render the prompt template.
			const renderResult = renderAutoReviewPrompt(input.promptTemplate, {
				pr_url: `https://github.com/${parsed.repository}/pull/${parsed.number}`,
				repository: parsed.repository,
				head_branch: metadata.headRef ?? "unknown",
				base_branch: metadata.baseRef ?? "unknown",
				head_sha: input.headSha,
				base_sha: input.baseSha ?? "",
				ci_summary: input.ciSummary,
			});
			if (!renderResult.ok) {
				return { launched: false, error: renderResult.error };
			}

			// 7. Check inference capacity before launching.
			const capacity = await checkLlamaSwapCapacity(this.config.inference);
			if (!capacity.accessible) {
				return { launched: false, error: `llama-swap endpoint not accessible: ${capacity.error}` };
			}
			if (!capacity.modelLoaded) {
				return { launched: false, error: `model ${this.config.inference.model} not loaded on llama-swap` };
			}

			// 8. Get the harness adapter.
			const adapterFactory = HARNESS_ADAPTERS[input.harnessId];
			if (!adapterFactory) {
				return {
					launched: false,
					error: `harness ${input.harnessId} has no audited adapter (visible blocker, no fallback)`,
				};
			}
			const adapter = adapterFactory(this.config.inference);

			// 9. Build the launch input.
			const launchInput: HarnessLaunchInput = {
				canonicalPrKey: input.canonicalPrKey,
				headSha: input.headSha,
				baseSha: input.baseSha,
				mergeBaseSha: input.mergeBaseSha,
				prompt: renderResult.prompt,
				ciSummary: input.ciSummary,
				files: input.files,
				diffText: diffResult.diffText,
				metadata: {
					prUrl: `https://github.com/${parsed.repository}/pull/${parsed.number}`,
					repository: parsed.repository,
					headBranch: metadata.headRef ?? "unknown",
					baseBranch: metadata.baseRef ?? "unknown",
					headSha: input.headSha,
					baseSha: input.baseSha,
				},
			};

			// 10. Launch the harness adapter.
			const result = await adapter.launch(launchInput, controller.signal);
			if (!result.launched) {
				return { launched: false, error: result.error ?? "adapter failed to launch" };
			}
			if (!result.verdict) {
				// The adapter produced no valid verdict — visible blocker.
				// Return launched:false so the orchestrator writes a blocked
				// receipt with the reason instead of consuming budget.
				return { launched: false, error: result.error ?? "no valid verdict produced" };
			}

			// 11. Return the normalized verdict. AUTOREV-05 owns validation
			// and publication.
			return { launched: true, verdict: result.verdict, diffText: diffResult.diffText };
		} catch (error) {
			return {
				launched: false,
				error: `worker error: ${error instanceof Error ? error.message : String(error)}`,
			};
		} finally {
			clearTimeout(timeoutId);
		}
	}
}
