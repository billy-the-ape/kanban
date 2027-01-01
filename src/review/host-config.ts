// AUTOREV-04: host configuration for the local auto-review worker.
//
// Suggested host environment variables (documented, not silently required
// in unit tests):
//   KANBAN_AUTO_REVIEW_VIBE_BIN — Vibe executable/path (only when Vibe selected)
//   KANBAN_AUTO_REVIEW_ASSETS_REF — pinned reviewer-asset commit (40-char SHA)
//   KANBAN_AUTO_REVIEW_STATE_ROOT — optional isolated harness state root
//   KANBAN_AUTO_REVIEW_COMPLETIONS_URL — local inference endpoint
//   KANBAN_AUTO_REVIEW_MODEL — local inference model identifier
//
// Installing this code does not configure or deploy host credentials.
import type { LlamaSwapConfig } from "./llama-swap";

export interface AutoReviewHostConfig {
	/** Local inference endpoint (llama-swap direct, not ai-gateway). */
	completionsUrl: string | null;
	/** Local inference model identifier. */
	model: string | null;
	/** Pinned trusted assets reference (full lowercase 40-char commit SHA). */
	assetsRef: string | null;
	/** Optional isolated harness state root (no repository workspaces). */
	stateRoot: string | null;
	/** Vibe executable path (only used when Vibe is selected). */
	vibeBin: string | null;
}

/**
 * Read the auto-review host configuration from environment variables.
 * Returns null for any unset variable — the worker launcher produces a
 * visible blocker when required config is missing.
 */
export function readAutoReviewHostConfig(env: NodeJS.ProcessEnv = process.env): AutoReviewHostConfig {
	return {
		completionsUrl: env.KANBAN_AUTO_REVIEW_COMPLETIONS_URL?.trim() || null,
		model: env.KANBAN_AUTO_REVIEW_MODEL?.trim() || null,
		assetsRef: env.KANBAN_AUTO_REVIEW_ASSETS_REF?.trim() || null,
		stateRoot: env.KANBAN_AUTO_REVIEW_STATE_ROOT?.trim() || null,
		vibeBin: env.KANBAN_AUTO_REVIEW_VIBE_BIN?.trim() || null,
	};
}

/**
 * Build a LlamaSwapConfig from the host config. Returns null when required
 * fields are missing.
 */
export function buildLlamaSwapConfig(host: AutoReviewHostConfig): LlamaSwapConfig | null {
	if (!host.completionsUrl || !host.model) {
		return null;
	}
	return {
		completionsUrl: host.completionsUrl,
		model: host.model,
	};
}
