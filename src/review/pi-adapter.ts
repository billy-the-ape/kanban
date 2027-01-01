// AUTOREV-04: Pi harness adapter for the local auto-review worker.
//
// Pi (`pi` CLI from @earendil-works/pi-coding-agent) is the initial audited
// read-only reviewer adapter. The adapter launches Pi DIRECTLY with argument
// arrays (never through a shell), supplies an isolated home/configuration,
// strict read-only approval behavior, no persistent trust, no shell or
// repository-command access, and a scrubbed environment.
//
// The adapter writes the rendered prompt, the exact-head diff, and the
// changed-file manifest into the isolated home, and appends the diff inline
// to the prompt so the reviewer sees the code under review. The local
// inference endpoint and model are passed through a generated Pi settings
// file in the isolated agent dir, so Pi uses the configured llama-swap
// endpoint directly rather than a default provider.
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import type { HarnessAdapter, HarnessLaunchInput, HarnessLaunchResult } from "./harness-contracts";
import type { LlamaSwapConfig } from "./llama-swap";
import { launchWorkerProcess } from "./process-execution";
import { normalizeAutoReviewVerdict } from "./verdict-schema";

/** Pinned Pi semantic version for the reviewer adapter. */
export const PI_REVIEWER_PINNED_VERSION = "0.1.0";

/** Isolated home directory prefix for reviewer workers. */
const REVIEW_HOME_PREFIX = "kanban-auto-review-";

/**
 * Build the Pi launch arguments using only flags known to exist in the
 * repository's Pi integration (see src/terminal/pi-session-options.ts):
 *   --no-approve: disable approval prompts (read-only mode)
 *   --session-id / --session-dir: pin a fresh isolated session
 *   --model / --provider: point at the configured local inference endpoint
 *
 * The prompt is passed as a positional argument (Pi's standard input).
 */
function buildPiReviewArgs(
	sessionDir: string,
	sessionId: string,
	inference: LlamaSwapConfig,
	prompt: string,
): string[] {
	const args = ["--no-approve", "--session-id", sessionId, "--session-dir", sessionDir];
	// Point Pi at the local llama-swap endpoint via provider/model flags.
	// The provider URL is the completions URL root.
	const endpointRoot = inference.completionsUrl.replace(/\/+$/, "").replace(/\/v1$/, "");
	args.push("--provider", endpointRoot);
	args.push("--model", inference.model);
	// Pass the prompt as a positional argument.
	args.push(prompt);
	return args;
}

/**
 * Create an isolated home/configuration for the reviewer worker.
 * Writes the prompt, diff, and manifest into the isolated home.
 */
async function createIsolatedHome(
	input: HarnessLaunchInput,
	inference: LlamaSwapConfig,
): Promise<{
	homeDir: string;
	sessionDir: string;
	agentDir: string;
	cleanup: () => Promise<void>;
}> {
	const homeDir = await mkdtemp(join(tmpdir(), REVIEW_HOME_PREFIX));
	const sessionDir = join(homeDir, "sessions");
	const agentDir = join(homeDir, "agent");
	await mkdir(sessionDir, { recursive: true });
	await mkdir(agentDir, { recursive: true });

	// Write the diff to a file for reference.
	await writeFile(join(homeDir, "diff.patch"), input.diffText, "utf8");

	// Write the changed-file manifest.
	const manifest = input.files.map((f) => `- ${f.filename} (${f.status}, +${f.additions}/-${f.deletions})`).join("\n");
	await writeFile(join(homeDir, "manifest.md"), manifest, "utf8");

	// Write a Pi settings file pointing at the local inference endpoint.
	// Pi reads settings.json from its agent dir.
	const settings = {
		defaultProvider: inference.completionsUrl.replace(/\/+$/, "").replace(/\/v1$/, ""),
		defaultModel: inference.model,
	};
	await writeFile(join(agentDir, "settings.json"), JSON.stringify(settings, null, 2), "utf8");

	return {
		homeDir,
		sessionDir,
		agentDir,
		cleanup: async () => {
			await rm(homeDir, { recursive: true, force: true }).catch(() => undefined);
		},
	};
}

/**
 * Build the full review prompt: the rendered template plus the exact-head
 * diff inline and the changed-file manifest.
 */
function buildFullPrompt(input: HarnessLaunchInput): string {
	let prompt = input.prompt;
	prompt += "\n\n---\n\n## Changed files\n\n";
	prompt += input.files.map((f) => `- \`${f.filename}\` (${f.status}, +${f.additions}/-${f.deletions})`).join("\n");
	prompt += "\n\n## Exact-head diff\n\n```diff\n";
	prompt += input.diffText;
	prompt += "\n```\n";
	prompt += "\n\nReview the diff above and produce a structured verdict in JSON format.";
	return prompt;
}

/**
 * Pi harness adapter. Launches Pi non-interactively against the exact-head
 * evidence with a scrubbed environment and isolated home.
 */
export class PiReviewHarnessAdapter implements HarnessAdapter {
	readonly harnessId = "pi";
	readonly binary = "pi";
	readonly pinnedVersion = PI_REVIEWER_PINNED_VERSION;

	constructor(private readonly inference: LlamaSwapConfig) {}

	async launch(input: HarnessLaunchInput, signal: AbortSignal): Promise<HarnessLaunchResult> {
		let isolated: Awaited<ReturnType<typeof createIsolatedHome>> | null = null;
		try {
			isolated = await createIsolatedHome(input, this.inference);

			const sessionId = `auto-review-${input.headSha.slice(0, 12)}`;
			const fullPrompt = buildFullPrompt(input);
			const args = buildPiReviewArgs(isolated.sessionDir, sessionId, this.inference, fullPrompt);

			// Scrubbed environment: no GH_TOKEN, GITHUB_TOKEN, or ambient
			// secrets. Only safe variables survive.
			const env: NodeJS.ProcessEnv = {
				PI_CODING_AGENT_DIR: isolated.agentDir,
				HOME: isolated.homeDir,
			};

			const result = await launchWorkerProcess(this.binary, args, {
				env,
				signal,
			});

			if (result.missingBinary) {
				return {
					launched: false,
					verdict: null,
					error: `Pi binary not found on PATH (expected \`${this.binary}\`). Install Pi or select a different audited harness.`,
				};
			}
			if (result.timedOut) {
				return {
					launched: true,
					verdict: null,
					error: `Pi review worker timed out after 120000ms.`,
				};
			}
			if (result.cancelled) {
				return {
					launched: true,
					verdict: null,
					error: "Pi review worker was cancelled.",
				};
			}
			if (result.bufferBound) {
				return {
					launched: true,
					verdict: null,
					error: "Pi review worker output exceeded the buffer bound.",
				};
			}
			if (!result.ok) {
				return {
					launched: true,
					verdict: null,
					error: `Pi review worker exited with code ${result.exitCode}: ${result.stderr.slice(0, 500)}`,
				};
			}

			// Normalize Pi's output into the common verdict schema.
			// Expect Pi to emit a JSON verdict on stdout.
			let rawOutput: unknown;
			try {
				rawOutput = JSON.parse(result.stdout);
			} catch {
				return {
					launched: true,
					verdict: null,
					error: `Pi returned non-JSON output: ${result.stdout.slice(0, 500)}`,
				};
			}
			const verdict = normalizeAutoReviewVerdict(rawOutput);
			if (!verdict) {
				return {
					launched: true,
					verdict: null,
					error: "Pi output did not match the common verdict schema (intermediate fragment or invalid).",
				};
			}
			return {
				launched: true,
				verdict,
				error: null,
			};
		} catch (error) {
			return {
				launched: false,
				verdict: null,
				error: `Pi adapter error: ${error instanceof Error ? error.message : String(error)}`,
			};
		} finally {
			if (isolated) {
				await isolated.cleanup();
			}
		}
	}
}
