// AUTOREV-04: Pi harness adapter for the local auto-review worker.
//
// Pi (`pi` CLI from @earendil-works/pi-coding-agent) is the initial audited
// read-only reviewer adapter. The adapter launches Pi DIRECTLY with argument
// arrays (never through a shell), supplies an isolated home/configuration,
// strict read-only approval behavior, no persistent trust, no shell or
// repository-command access, and a scrubbed environment.
//
// Pi is launched in a non-interactive mode with a fresh isolated home dir.
// The reviewer receives the exact-head diff and can request full files
// through Kanban's file broker. Pi cannot edit files, push, merge, approve,
// bypass permissions, run repository hooks or scripts, install dependencies,
// or inherit task-agent autonomous/write settings.
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import type { HarnessAdapter, HarnessLaunchInput, HarnessLaunchResult } from "./harness-contracts";
import { launchWorkerProcess } from "./process-execution";
import { normalizeAutoReviewVerdict } from "./verdict-schema";

/** Pinned Pi semantic version for the reviewer adapter. */
export const PI_REVIEWER_PINNED_VERSION = "0.1.0";

/** Isolated home directory prefix for reviewer workers. */
const REVIEW_HOME_PREFIX = "kanban-auto-review-";

/**
 * Build the Pi launch arguments for a non-interactive read-only review.
 * Pi flags:
 *   --no-approve / -na: disable approval prompts (read-only mode)
 *   --session-id: pin a fresh session (no persistent trust)
 *   --session-dir: isolated session storage
 *   --print: non-interactive output mode
 *   --output-format json: structured JSON output
 */
function buildPiReviewArgs(sessionDir: string, sessionId: string, promptFile: string): string[] {
	return [
		"--no-approve",
		"-na",
		"--session-id",
		sessionId,
		"--session-dir",
		sessionDir,
		"--print",
		"--output-format",
		"json",
		"--prompt-file",
		promptFile,
	];
}

/**
 * Create an isolated home/configuration for the reviewer worker.
 * Returns the paths and a cleanup function.
 */
async function createIsolatedHome(): Promise<{
	homeDir: string;
	sessionDir: string;
	promptFile: string;
	cleanup: () => Promise<void>;
}> {
	const homeDir = await mkdtemp(join(tmpdir(), REVIEW_HOME_PREFIX));
	const sessionDir = join(homeDir, "sessions");
	const promptFile = join(homeDir, "prompt.md");
	// Create the session directory.
	await mkdir(sessionDir, { recursive: true });
	await writeFile(join(sessionDir, ".keep"), "");
	return {
		homeDir,
		sessionDir,
		promptFile,
		cleanup: async () => {
			await rm(homeDir, { recursive: true, force: true }).catch(() => undefined);
		},
	};
}

/**
 * Pi harness adapter. Launches Pi non-interactively against the exact-head
 * evidence with a scrubbed environment and isolated home.
 */
export class PiReviewHarnessAdapter implements HarnessAdapter {
	readonly harnessId = "pi";
	readonly binary = "pi";
	readonly pinnedVersion = PI_REVIEWER_PINNED_VERSION;

	async launch(input: HarnessLaunchInput, signal: AbortSignal): Promise<HarnessLaunchResult> {
		let isolated: Awaited<ReturnType<typeof createIsolatedHome>> | null = null;
		try {
			isolated = await createIsolatedHome();
			// Write the rendered prompt to the isolated prompt file.
			await writeFile(isolated.promptFile, input.prompt, "utf8");

			const sessionId = `auto-review-${input.headSha.slice(0, 12)}`;
			const args = buildPiReviewArgs(isolated.sessionDir, sessionId, isolated.promptFile);

			// Scrubbed environment: no GH_TOKEN, GITHUB_TOKEN, or ambient
			// secrets. Only safe variables survive.
			const env: NodeJS.ProcessEnv = {
				PI_CODING_AGENT_DIR: isolated.homeDir,
				// Pi reads its config from the isolated home.
				HOME: isolated.homeDir,
			};

			const result = await launchWorkerProcess(this.binary, args, {
				env,
				signal,
				// Bounded output: 4 MiB max buffer.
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
					error: `Pi review worker timed out after ${120_000}ms.`,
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

			// Normalize Pi's JSON output into the common verdict schema.
			// Pi with --output-format json emits a JSON object on stdout.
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
