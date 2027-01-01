// AUTOREV-04: harness adapter contracts for the local auto-review worker.
//
// Each adapter launches a supported harness executable DIRECTLY with argument
// arrays (never through a shell string) and normalizes its output into
// Kanban's common verdict contract. Adapters supply an isolated
// home/configuration, strict read-only approval behavior, no persistent
// trust, no shell or repository-command access, and a scrubbed environment.
import type { AutoReviewVerdict } from "./verdict-schema";

/**
 * Input to a harness adapter launch. The adapter receives the exact-head
 * evidence (diff + file manifest) and the rendered prompt. Requested full
 * files are delivered through Kanban's file broker (see
 * `file-broker.ts`), never through a checkout.
 */
export interface HarnessLaunchInput {
	/** Canonical PR key (e.g. "github|github.com|owner/repo|123"). */
	canonicalPrKey: string;
	/** Exact head SHA under review. */
	headSha: string;
	/** Base SHA (nullable). */
	baseSha: string | null;
	/** Merge-base SHA (nullable). */
	mergeBaseSha: string | null;
	/** Rendered prompt text (template interpolation already applied). */
	prompt: string;
	/** Sanitized CI context only; CI results never substitute for review. */
	ciSummary: string;
	/** Changed-file manifest entries at the pinned head SHA. */
	files: Array<{
		filename: string;
		previousFilename: string | null;
		status: string;
		additions: number;
		deletions: number;
		hasPatch: boolean;
		baseSideRequired: boolean;
	}>;
	/** The exact-head diff text (unified diff format). */
	diffText: string;
	/** PR metadata for prompt context. */
	metadata: {
		prUrl: string;
		repository: string;
		headBranch: string;
		baseBranch: string;
		headSha: string;
		baseSha: string | null;
	};
}

/**
 * Result of a harness adapter launch. `verdict` is present only when the
 * harness produced a final completed verdict that normalized successfully.
 * `error` describes a visible blocker (missing binary, timeout, invalid
 * output, isolation violation, etc.).
 */
export interface HarnessLaunchResult {
	/** True when the worker process was actually launched. */
	launched: boolean;
	/** Normalized verdict when launch completed with a valid final output. */
	verdict: AutoReviewVerdict | null;
	/** Visible blocker/diagnostic when launch failed or output was invalid. */
	error: string | null;
}

/**
 * A harness adapter. Each adapter knows how to:
 *   1. Build an isolated launch configuration (home dir, env scrubbing,
 *      read-only flags, no auto-approve).
 *   2. Launch the pinned executable directly with argument arrays.
 *   3. Bound output and enforce timeout/cancellation.
 *   4. Normalize native output into the common verdict schema.
 */
export interface HarnessAdapter {
	/** Harness identifier (e.g. "pi", "vibe"). */
	readonly harnessId: string;
	/** Pinned executable binary name or path. */
	readonly binary: string;
	/** Pinned semantic version of the harness. */
	readonly pinnedVersion: string;
	/**
	 * Launch the harness non-interactively against the exact-head evidence.
	 * Implementations must:
	 *   - use argument arrays, never a shell string;
	 *   - supply an isolated home/config with a scrubbed environment;
	 *   - enforce strict read-only behavior (no auto-approve, no write);
	 *   - bound output and enforce timeout/cancellation;
	 *   - clean up the process tree in finally paths.
	 */
	launch(input: HarnessLaunchInput, signal: AbortSignal): Promise<HarnessLaunchResult>;
}
