// AUTOREV-01: server-owned reviewer harness catalog.
//
// This catalog is SEPARATE from the task-agent catalog
// (`src/core/agent-catalog.ts`). A task agent's `agentId`, Cline provider,
// autonomous mode, and write/auto-approve capabilities are NEVER inherited
// as reviewer privileges. The selected task agent's `agentId` may choose the
// default harness identity only; reviewer capabilities remain read-only and
// audited.
//
// A harness is "available" only when:
//   1. its binary is installed on PATH,
//   2. its adapter is launch-supported, and
//   3. its read-only/exact-head diff/file-read/bounded-output capabilities
//      have been audited.
//
// There is NO hard-coded Vibe default. Vibe is an optional adapter that
// arrives in AUTOREV-04; it is not usable unless selected and audited.

import { detectInstalledCommands } from "../terminal/agent-registry";
import type {
	RuntimeReviewHarnessCapability,
	RuntimeReviewHarnessCatalog,
	RuntimeReviewHarnessCatalogEntry,
} from "./api-contract";

/**
 * Audited reviewer capabilities per harness. Empty array means the harness
 * has NOT been audited for read-only review and is therefore unavailable.
 *
 * The initial rollout targets at least one audited Pi adapter (AUTOREV-04).
 * Other harnesses appear only after their adapter and safety capabilities
 * are implemented and audited — they are not automatically included merely
 * because they appear in the task agent catalog.
 */
const REVIEW_HARNESS_AUDITED_CAPABILITIES: Record<string, RuntimeReviewHarnessCapability[]> = {
	// AUTOREV-04: Pi adapter exists but read-only tool restriction is NOT
	// enforced (--no-approve is a project-trust flag, not a tool restriction).
	// Until a real read-only mode is implemented and audited against the
	// actual binary, Pi is NOT marked audited — the catalog fails closed
	// with a visible blocker rather than overclaiming safety capabilities.
	// pi: ["read-only-diff", "exact-head-file-read", "bounded-output", "structured-verdict"],
	// Vibe adapter is optional and arrives separately; it is NOT a default.
	// vibe: ["read-only-diff", "exact-head-file-read", "bounded-output", "structured-verdict"],
};

/**
 * Build the reviewer harness catalog from the task-agent catalog, marking
 * each entry's availability based on binary installation and audit status.
 *
 * The catalog does NOT copy task-agent launch privileges. It only lists
 * harness identities and their audited read-only reviewer capabilities.
 */
export function getRuntimeReviewHarnessCatalog(): RuntimeReviewHarnessCatalog {
	const detectedCommands = detectInstalledCommands();
	const installedSet = new Set(detectedCommands);

	// Start from the task-agent catalog identities; availability requires
	// both an installed binary AND audited reviewer capabilities.
	const harnessIds = ["claude", "codex", "cline", "opencode", "droid", "kiro", "pi", "vibe", "gemini"] as const;
	const labels: Record<(typeof harnessIds)[number], string> = {
		claude: "Claude Code",
		codex: "OpenAI Codex",
		cline: "Cline",
		opencode: "OpenCode",
		droid: "Factory Droid",
		kiro: "Kiro",
		pi: "Pi",
		vibe: "Mistral Vibe",
		gemini: "Gemini CLI",
	};
	const binaries: Record<(typeof harnessIds)[number], string> = {
		claude: "claude",
		codex: "codex",
		cline: "cline",
		opencode: "opencode",
		droid: "droid",
		kiro: "kiro-cli",
		pi: "pi",
		vibe: "vibe",
		gemini: "gemini",
	};

	const harnesses: RuntimeReviewHarnessCatalogEntry[] = harnessIds.map((id) => {
		const capabilities = REVIEW_HARNESS_AUDITED_CAPABILITIES[id] ?? [];
		const binary = binaries[id];
		const label = labels[id];
		const installed = installedSet.has(binary);
		const audited = capabilities.length > 0;
		const available = installed && audited;

		let blocker: string | null = null;
		if (!available) {
			// Check !audited BEFORE !installed so the audit reason wins on
			// every host, making tests host-independent. A harness that is
			// both not installed and not audited reports the audit gap
			// (the safety-relevant blocker), not the installation gap.
			if (!audited) {
				blocker = `${label} has no audited read-only reviewer adapter yet.`;
			} else if (!installed) {
				blocker = `${label} is not installed (expected \`${binary}\` on PATH).`;
			}
		}

		return {
			id,
			label,
			binary,
			available,
			capabilities,
			blocker,
		};
	});

	return { harnesses };
}

/**
 * Look up a single harness entry by id. Returns null when the id is unknown.
 */
export function getRuntimeReviewHarnessEntry(harnessId: string): RuntimeReviewHarnessCatalogEntry | null {
	const catalog = getRuntimeReviewHarnessCatalog();
	return catalog.harnesses.find((h) => h.id === harnessId) ?? null;
}

/**
 * Resolve the effective auto-review harness for a task.
 *
 * Resolution order:
 *   1. explicit task override (`autoReviewHarnessOverride`)
 *   2. explicit global override (`autoReviewHarnessId`)
 *   3. selected task agent harness (`agentId`)
 *
 * Null/absent global `autoReviewHarnessId` means the task-agent default,
 * NOT Vibe. An unavailable or unsafe harness produces a visible blocker;
 * never silently fall back to Vibe or another harness.
 */
export function resolveEffectiveReviewHarness(
	taskHarnessOverride: string | null | undefined,
	globalHarnessId: string | null | undefined,
	taskAgentId: string | null | undefined,
	catalog: RuntimeReviewHarnessCatalog = getRuntimeReviewHarnessCatalog(),
): { harnessId: string | null; entry: RuntimeReviewHarnessCatalogEntry | null; blocker: string | null } {
	// 1. explicit task override
	if (taskHarnessOverride) {
		const entry = catalog.harnesses.find((h) => h.id === taskHarnessOverride) ?? null;
		if (!entry) {
			return {
				harnessId: taskHarnessOverride,
				entry: null,
				blocker: `Unknown auto-review harness: ${taskHarnessOverride}`,
			};
		}
		if (!entry.available) {
			return { harnessId: entry.id, entry, blocker: entry.blocker };
		}
		return { harnessId: entry.id, entry, blocker: null };
	}

	// 2. explicit global override
	if (globalHarnessId) {
		const entry = catalog.harnesses.find((h) => h.id === globalHarnessId) ?? null;
		if (!entry) {
			return { harnessId: globalHarnessId, entry: null, blocker: `Unknown auto-review harness: ${globalHarnessId}` };
		}
		if (!entry.available) {
			return { harnessId: entry.id, entry, blocker: entry.blocker };
		}
		return { harnessId: entry.id, entry, blocker: null };
	}

	// 3. selected task agent harness (default when neither override is set)
	if (taskAgentId) {
		const entry = catalog.harnesses.find((h) => h.id === taskAgentId) ?? null;
		if (!entry) {
			return { harnessId: taskAgentId, entry: null, blocker: `Unknown task agent harness: ${taskAgentId}` };
		}
		if (!entry.available) {
			return { harnessId: entry.id, entry, blocker: entry.blocker };
		}
		return { harnessId: entry.id, entry, blocker: null };
	}

	// No task agent selected either — no harness can be resolved.
	return { harnessId: null, entry: null, blocker: "No auto-review harness selected and no task agent available." };
}
