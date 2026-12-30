// ER-07: the operator policy and the approved-suite registry for agent-initiated
// Playwright checks.
//
// Everything here is deployment-owned: the action is off until an operator turns
// it on, the supported agent adapters are an explicit allow-list, and the worker
// limits (duration, concurrency, output, artifacts) are fixed bounds the runner
// enforces even when the test-code process crashes or hangs. Nothing in this
// module is project- or task-supplied, and a check request can never widen a
// limit.

import type { RuntimeAgentId, RuntimePreviewCheckInteraction } from "../core/api-contract";

export const PREVIEW_CHECK_POLICY_ENV = {
	enabled: "KANBAN_PREVIEW_CHECKS_ENABLED",
	agents: "KANBAN_PREVIEW_CHECK_AGENTS",
	timeoutMs: "KANBAN_PREVIEW_CHECK_TIMEOUT_MS",
	maxConcurrent: "KANBAN_PREVIEW_CHECK_MAX_CONCURRENT",
} as const;

/** Wall-clock deadline for one check run (2 minutes) unless the operator lowers it. */
export const PREVIEW_CHECK_DEFAULT_TIMEOUT_MS = 120_000;
/** Absolute ceiling so a mistyped env var cannot park a browser for an hour. */
export const PREVIEW_CHECK_MAX_TIMEOUT_MS = 240_000;
export const PREVIEW_CHECK_MIN_TIMEOUT_MS = 10_000;
/** Two tasks can be checked simultaneously; the runner refuses more. */
export const PREVIEW_CHECK_DEFAULT_MAX_CONCURRENT = 2;
export const PREVIEW_CHECK_MAX_CONCURRENT_CAP = 8;
/** Hard cap on one interaction list; the worker never runs more than this. */
export const PREVIEW_CHECK_MAX_INTERACTIONS = 12;
/** Per-test Playwright timeout the check config applies (matches the board suite). */
export const PREVIEW_CHECK_TEST_TIMEOUT_MS = 30_000;
/** Bounded capture of the worker's stdout/stderr. */
export const PREVIEW_CHECK_MAX_OUTPUT_BYTES = 64 * 1024;
/** Bounded excerpt of that capture carried in the durable record. */
export const PREVIEW_CHECK_OUTPUT_EXCERPT_BYTES = 4096;
/** Bounded artifact retention: at most this many screenshots, each and total. */
export const PREVIEW_CHECK_MAX_ARTIFACTS = 8;
export const PREVIEW_CHECK_MAX_ARTIFACT_BYTES = 2 * 1024 * 1024;
export const PREVIEW_CHECK_MAX_TOTAL_ARTIFACT_BYTES = 8 * 1024 * 1024;
/** Durable check records kept per task before the oldest is pruned. */
export const PREVIEW_CHECK_RETENTION_PER_TASK = 5;
/** Bounded reads of a stored record. */
export const PREVIEW_CHECK_MAX_RECORD_BYTES = 256 * 1024;

/** The exact operator-facing message a stopped preview answers with. */
export const PREVIEW_CHECK_STOPPED_MESSAGE = "Start environment in Preview";

function readBoolean(value: string | undefined): boolean {
	const trimmed = value?.trim().toLowerCase();
	return trimmed === "1" || trimmed === "true" || trimmed === "yes" || trimmed === "on";
}

function readBoundedInt(value: string | undefined, fallback: number, min: number, max: number): number {
	const trimmed = value?.trim();
	if (!trimmed) {
		return fallback;
	}
	const parsed = Number.parseInt(trimmed, 10);
	if (!Number.isFinite(parsed)) {
		return fallback;
	}
	return Math.min(Math.max(parsed, min), max);
}

/**
 * The agent adapters this check action accepts, parsed from the operator
 * allow-list. An empty (or absent) allow-list means *no* adapter: the action
 * stays off until an operator explicitly opts adapters in, mirroring the
 * default-off posture of the preview feature itself.
 */
export function resolvePreviewCheckAgents(env: NodeJS.ProcessEnv = process.env): RuntimeAgentId[] {
	const raw = env[PREVIEW_CHECK_POLICY_ENV.agents];
	if (!raw || !raw.trim()) {
		return [];
	}
	const valid: RuntimeAgentId[] = ["claude", "codex", "cline", "opencode", "droid", "kiro", "gemini", "pi", "vibe"];
	const agents: RuntimeAgentId[] = [];
	for (const part of raw.split(",")) {
		const candidate = part.trim();
		if ((valid as string[]).includes(candidate) && !agents.includes(candidate as RuntimeAgentId)) {
			agents.push(candidate as RuntimeAgentId);
		}
	}
	return agents;
}

export interface PreviewCheckPolicy {
	enabled: boolean;
	agents: RuntimeAgentId[];
	timeoutMs: number;
	maxConcurrent: number;
}

export function resolvePreviewCheckPolicy(env: NodeJS.ProcessEnv = process.env): PreviewCheckPolicy {
	return {
		enabled: readBoolean(env[PREVIEW_CHECK_POLICY_ENV.enabled]),
		agents: resolvePreviewCheckAgents(env),
		timeoutMs: readBoundedInt(
			env[PREVIEW_CHECK_POLICY_ENV.timeoutMs],
			PREVIEW_CHECK_DEFAULT_TIMEOUT_MS,
			PREVIEW_CHECK_MIN_TIMEOUT_MS,
			PREVIEW_CHECK_MAX_TIMEOUT_MS,
		),
		maxConcurrent: readBoundedInt(
			env[PREVIEW_CHECK_POLICY_ENV.maxConcurrent],
			PREVIEW_CHECK_DEFAULT_MAX_CONCURRENT,
			1,
			PREVIEW_CHECK_MAX_CONCURRENT_CAP,
		),
	};
}

// --- approved suites ---------------------------------------------------------

export interface PreviewCheckSuite {
	/** Spec file under `web-ui/preview-checks/` the worker runs for this suite. */
	specFile: string;
	label: string;
	description: string;
	/** The same-preview route the suite verifies when it passes (ER-08 seam). */
	verifiedRoute: string;
}

/**
 * The approved test suites. A suite is Kanban-authored, trusted code — an agent
 * can only pick one by id, never supply or edit a spec. `kanban-board` targets
 * the ER-04 seeded demo board, the first check target.
 */
export const PREVIEW_CHECK_SUITES: Readonly<Record<string, PreviewCheckSuite>> = Object.freeze({
	"kanban-board": Object.freeze({
		specFile: "kanban-board.spec.ts",
		label: "Kanban seeded board",
		description:
			"Verifies the seeded Kanban board renders its columns and cards and that a seeded task detail opens by deep link.",
		verifiedRoute: "/demo-project",
	}),
});

export function getPreviewCheckSuite(suiteId: string): PreviewCheckSuite | null {
	return Object.hasOwn(PREVIEW_CHECK_SUITES, suiteId) ? (PREVIEW_CHECK_SUITES[suiteId] ?? null) : null;
}

// --- interaction validation ---------------------------------------------------

/**
 * Validates a bounded interaction list before it reaches the worker: caps the
 * count, refuses control characters in text, and keeps every `goto` on the
 * preview's own origin (root-relative, no protocol-relative `//`, no traversal,
 * no scheme). Invalid input is refused, never sanitized into a guess.
 */
export function validatePreviewCheckInteractions(
	interactions: readonly RuntimePreviewCheckInteraction[] | undefined,
): { ok: true; interactions: RuntimePreviewCheckInteraction[] } | { ok: false; message: string } {
	if (interactions === undefined) {
		return { ok: true, interactions: [] };
	}
	if (interactions.length === 0) {
		return { ok: false, message: "A check request needs either an approved suite or at least one interaction." };
	}
	if (interactions.length > PREVIEW_CHECK_MAX_INTERACTIONS) {
		return {
			ok: false,
			message: `A check request carries at most ${PREVIEW_CHECK_MAX_INTERACTIONS} interactions.`,
		};
	}
	for (const [index, interaction] of interactions.entries()) {
		const issue = validatePreviewCheckInteraction(interaction);
		if (issue !== null) {
			return { ok: false, message: `Interaction ${index + 1}: ${issue}` };
		}
	}
	return { ok: true, interactions: [...interactions] };
}

// Checked by code point, not by a regex, so no control character ever appears
// in this module's source either (same convention as preview-share-policy).
function hasControlCharacters(value: string): boolean {
	return Array.from(value).some((character) => {
		const code = character.codePointAt(0) ?? 0;
		return code <= 0x1f || code === 0x7f;
	});
}

function validatePreviewCheckInteraction(interaction: RuntimePreviewCheckInteraction): string | null {
	if (interaction.action === "goto") {
		const route = interaction.route;
		if (hasControlCharacters(route)) {
			return "the route contains control characters.";
		}
		if (!route.startsWith("/") || route.startsWith("//") || route.includes("\\")) {
			return "the route must be root-relative on the preview origin (no scheme, no //, no backslash).";
		}
		if (route.split("/").includes("..")) {
			return "the route must not contain .. segments.";
		}
		if (/:\/\//.test(route)) {
			return "the route must not contain a URL scheme.";
		}
		return null;
	}
	if (hasControlCharacters(interaction.text)) {
		return "the text contains control characters.";
	}
	if (interaction.text.length > 200) {
		return "the text exceeds the 200-character bound.";
	}
	return null;
}

/** A short human-readable label for one interaction, used as a Playwright step name. */
export function describePreviewCheckInteraction(interaction: RuntimePreviewCheckInteraction): string {
	switch (interaction.action) {
		case "goto":
			return `goto ${interaction.route}`;
		case "expectText":
			return `expect text ${JSON.stringify(interaction.text)}`;
		case "clickText":
			return `click text ${JSON.stringify(interaction.text)}`;
	}
}
