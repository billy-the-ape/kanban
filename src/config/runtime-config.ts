// Persists Kanban-owned runtime preferences on disk.
// This module should store Kanban settings such as selected agents,
// shortcuts, and prompt templates, not SDK-owned Cline secrets or OAuth data.
import { readFile, rm, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { getRuntimeAgentCatalogEntry, isRuntimeAgentLaunchSupported } from "../core/agent-catalog";
import type {
	RuntimeAgentId,
	RuntimeContextBudget,
	RuntimeContextBudgetSave,
	RuntimeGitDeliveryPolicy,
	RuntimeGitDeliveryPolicySave,
	RuntimePreviewProfile,
	RuntimePreviewProfileSave,
	RuntimeProjectShortcut,
	RuntimeReviewPolicy,
	RuntimeReviewPolicySave,
	RuntimeTaskDispatchPolicy,
	RuntimeTaskDispatchPolicySave,
	RuntimeVerificationConfig,
	RuntimeVerificationConfigSave,
} from "../core/api-contract";
import { PREVIEW_PROFILE_SCHEMA_VERSION, runtimeAgentIdSchema } from "../core/api-contract";
import { type LockRequest, lockedFileSystem } from "../fs/locked-file-system";
import { mergePreviewProfileSave, normalizePreviewProfile } from "../preview/preview-profile";
import { PR_CI_HANDOFF_GUIDANCE } from "../prompts/pr-ci-handoff";
import { resolveRuntimeHomePath } from "../state/runtime-home-paths";
import { detectInstalledCommands } from "../terminal/agent-registry";
import { areRuntimeProjectShortcutsEqual } from "./shortcut-utils";

interface RuntimeGlobalConfigFileShape {
	selectedAgentId?: RuntimeAgentId;
	selectedShortcutLabel?: string;
	agentAutonomousModeEnabled?: boolean;
	readyForReviewNotificationsEnabled?: boolean;
	commitPromptTemplate?: string;
	openPrPromptTemplate?: string;
	/** PCR-2: server-rendered conflict-repair template (global, like the other two). */
	conflictPromptTemplate?: string;
	/** Operator-authored instructions appended to every task agent's system prompt; blank means none. */
	taskAgentSystemPrompt?: string;
	clineConcurrencyLimit?: number | null;
	contextBudget?: RuntimeContextBudget;
	reviewPolicy?: RuntimeReviewPolicySave;
	verification?: RuntimeVerificationConfigSave;
	/** B-8: stored in save-shape (partial); normalized to the full policy on read. */
	gitDeliveryPolicy?: RuntimeGitDeliveryPolicySave;
	/** B-9: stored in save-shape (partial); normalized to the full policy on read. */
	taskDispatchPolicy?: RuntimeTaskDispatchPolicySave;
	/** AUTOREV-01: global default auto-review harness; null/absent = task-agent default. */
	autoReviewHarnessId?: string | null;
	/** AUTOREV-01: global max review/repair iterations (default 8, max 64). */
	autoReviewMaxIterations?: number;
	/** AUTOREV-01: global "Reviewer can approve PR" (default false). */
	autoReviewCanApprove?: boolean;
	/** AUTOREV-01: auto-review prompt template. */
	autoReviewPromptTemplate?: string;
	/** AUTOREV-01: server-level rollout switch; default "off". */
	autoReviewRolloutMode?: "off" | "dry-run" | "active";
}

interface RuntimeProjectConfigFileShape {
	shortcuts?: RuntimeProjectShortcut[];
	/**
	 * ER-01: opt-in task preview profile. Absent means the feature is off, which
	 * is every project that predates it; the stored shape is versioned so an
	 * unrecognized schema version is reported rather than rewritten.
	 */
	preview?: RuntimePreviewProfile;
}

export interface RuntimeConfigState {
	globalConfigPath: string;
	projectConfigPath: string | null;
	selectedAgentId: RuntimeAgentId;
	selectedShortcutLabel: string | null;
	agentAutonomousModeEnabled: boolean;
	readyForReviewNotificationsEnabled: boolean;
	shortcuts: RuntimeProjectShortcut[];
	commitPromptTemplate: string;
	openPrPromptTemplate: string;
	commitPromptTemplateDefault: string;
	openPrPromptTemplateDefault: string;
	/** PCR-2: the conflict-repair template and its shipped default. */
	conflictPromptTemplate: string;
	conflictPromptTemplateDefault: string;
	/** Global task-agent instructions appended to each agent system prompt; "" means nothing is appended. */
	taskAgentSystemPrompt: string;
	/** Maximum Cline turns per endpoint/model; null or absent discovers server slots (fallback 1). */
	clineConcurrencyLimit?: number | null;
	/** B-2.9: global context budget settings; absent means all defaults. */
	contextBudget?: RuntimeContextBudget;
	/** B-6: global review lifecycle policy; absent means all defaults (off, 2 repair rounds). */
	reviewPolicy?: RuntimeReviewPolicy;
	/** B-7: global verification gate; absent means the gate is inactive (off, no checks). */
	verification?: RuntimeVerificationConfig;
	/** B-8: global git delivery policy; absent means model-driven git behavior (delivery off). */
	gitDeliveryPolicy?: RuntimeGitDeliveryPolicy;
	/** B-9: global sequential task dispatch policy; absent means the queue is off (legacy browser auto-start). */
	taskDispatchPolicy?: RuntimeTaskDispatchPolicy;
	/**
	 * ER-01: project-scoped preview profile. Absent or null means absent, i.e. the
	 * feature stays disabled for this project (every project that predates ER-01).
	 */
	previewProfile?: RuntimePreviewProfile | null;
	/** AUTOREV-01: global default auto-review harness; null = task-agent default. */
	autoReviewHarnessId: string | null;
	/** AUTOREV-01: global max review/repair iterations (default 8). */
	autoReviewMaxIterations: number;
	/** AUTOREV-01: global "Reviewer can approve PR" (default false). */
	autoReviewCanApprove: boolean;
	/** AUTOREV-01: auto-review prompt template and its shipped default. */
	autoReviewPromptTemplate: string;
	autoReviewPromptTemplateDefault: string;
	/** AUTOREV-01: server-level rollout switch; default "off". */
	autoReviewRolloutMode: "off" | "dry-run" | "active";
}

export interface RuntimeConfigUpdateInput {
	selectedAgentId?: RuntimeAgentId;
	selectedShortcutLabel?: string | null;
	agentAutonomousModeEnabled?: boolean;
	readyForReviewNotificationsEnabled?: boolean;
	shortcuts?: RuntimeProjectShortcut[];
	commitPromptTemplate?: string;
	openPrPromptTemplate?: string;
	/** PCR-2: conflict-repair template; mirrors the commit/PR templates. */
	conflictPromptTemplate?: string;
	/** Blank clears the appended task-agent instructions; undefined preserves the setting. */
	taskAgentSystemPrompt?: string;
	/** Null restores automatic capacity discovery; undefined preserves the setting. */
	clineConcurrencyLimit?: number | null;
	/** B-2.9: `null` clears all context budget settings; `undefined` leaves them untouched. */
	contextBudget?: RuntimeContextBudgetSave | null;
	/** B-6: `null` clears all review policy settings; `undefined` leaves them untouched. */
	reviewPolicy?: RuntimeReviewPolicySave | null;
	/** B-7: `null` clears all verification gate settings; `undefined` leaves them untouched. */
	verification?: RuntimeVerificationConfigSave | null;
	/** B-8: `null` clears all git delivery settings; `undefined` leaves them untouched. */
	gitDeliveryPolicy?: RuntimeGitDeliveryPolicySave | null;
	/** B-9: `null` clears all task dispatch settings; `undefined` leaves them untouched. */
	taskDispatchPolicy?: RuntimeTaskDispatchPolicySave | null;
	/** ER-01: `null` removes the project preview profile entirely. */
	previewProfile?: RuntimePreviewProfileSave | null;
	/** AUTOREV-01: global default auto-review harness; null = task-agent default, undefined = unchanged. */
	autoReviewHarnessId?: string | null;
	/** AUTOREV-01: global max iterations (1–64); undefined = unchanged. */
	autoReviewMaxIterations?: number;
	/** AUTOREV-01: global "Reviewer can approve PR"; undefined = unchanged. */
	autoReviewCanApprove?: boolean;
	/** AUTOREV-01: auto-review prompt template; undefined = unchanged. */
	autoReviewPromptTemplate?: string;
	/** AUTOREV-01: server-level rollout mode transition; undefined = unchanged. */
	autoReviewRolloutMode?: "off" | "dry-run" | "active";
}

const CONFIG_FILENAME = "config.json";
const PROJECT_CONFIG_PARENT_DIR = ".cline";
const PROJECT_CONFIG_DIR = "kanban";
const PROJECT_CONFIG_FILENAME = "config.json";
const DEFAULT_AGENT_ID: RuntimeAgentId = "cline";
const AUTO_SELECT_AGENT_PRIORITY: readonly RuntimeAgentId[] = ["claude", "codex", "droid", "kiro"];
const DEFAULT_AGENT_AUTONOMOUS_MODE_ENABLED = true;
const DEFAULT_READY_FOR_REVIEW_NOTIFICATIONS_ENABLED = true;
const DEFAULT_REVIEW_POLICY_ENABLED: "required" | "off" = "off";
const DEFAULT_REVIEW_POLICY_MAX_REPAIR_ROUNDS = 2;
const DEFAULT_COMMIT_PROMPT_TEMPLATE = `You are in a worktree on a detached HEAD. When you are finished with the task, commit the working changes onto {{base_ref}}.

- Do not run destructive commands: git reset --hard, git clean -fdx, git worktree remove, rm/mv on repository paths.
- Do not edit files outside git workflows unless required for conflict resolution.
- Preserve any pre-existing user uncommitted changes in the base worktree.

Steps:
1. In the current task worktree, stage and create a commit for the pending task changes.
2. Find where {{base_ref}} is checked out:
   - Run: git worktree list --porcelain
   - If branch {{base_ref}} is checked out in path P, use that P.
   - If not checked out anywhere, use current worktree as P by checking out {{base_ref}} there.
3. In P, verify current branch is {{base_ref}}.
4. If P has uncommitted changes, stash them: git -C P stash push -u -m "kanban-pre-cherry-pick"
5. Cherry-pick the task commit into P. If this fails because .git/index.lock exists, wait briefly for any active git process to finish. If the lock remains and no git process is active, treat the lock as stale, remove it, and retry.
6. If cherry-pick conflicts, resolve carefully, preserving both the intended task changes and existing user edits.
7. If step 4 created a new stash entry, restore that stash with: git -C P stash pop <stash-ref>
8. If stash pop conflicts, resolve them while preserving pre-existing user edits.
9. Report:
   - Final commit hash
   - Final commit message
   - Whether stash was used
   - Whether conflicts were resolved
   - Any remaining manual follow-up needed`;
const DEFAULT_OPEN_PR_PROMPT_TEMPLATE = `You are in a worktree on a detached HEAD. When you are finished with the task, open a pull request against {{base_ref}}.

- Do not run destructive commands: git reset --hard, git clean -fdx, git worktree remove, rm/mv on repository paths.
- Do not modify the base worktree.
- Keep all PR preparation in the current task worktree.

Steps:
1. Ensure all intended changes are committed in the current task worktree.
2. If currently on detached HEAD, create a branch at the current commit in this worktree.
3. Push the branch to origin and set upstream.
4. Draft a readable Markdown PR description with these sections:
   - Summary: what changed and why.
   - Changes: the main features or fixes.
   - Testing: commands run and how a reviewer can test each feature.
   - Deployment and follow-up: required environment variables, settings, manual actions, or "None".
5. Preserve actual line breaks, headings, and list markers. If using gh CLI, write the description to a UTF-8 file in the task worktree and pass it with gh pr create --body-file <path>. Do not encode line breaks as literal backslash-n text or squeeze the description into one paragraph.
6. If a pull request already exists for the same head and base, return that existing PR URL instead of creating a duplicate.
6. If PR creation is blocked, explain exactly why and provide the exact commands to complete it manually.
8. Report:
   - PR title: PR URL
   - Base branch
   - Head branch
   - Any follow-up needed

${PR_CI_HANDOFF_GUIDANCE}`;

// PCR-2: the default conflict-repair template. The fenced block below is the
// single source of truth for what the turn is told: anything this block is
// meant to instruct must live inside it (documentation written after the
// fence is silence for the model), the shared CI-handoff constant is appended
// exactly like `DEFAULT_OPEN_PR_PROMPT_TEMPLATE` does, and the hard refusals
// (no force-push, no merges, no bypass) also live in Kanban's dispatch guards
// because an operator may edit this template. Exported for the renderer tests.
export const DEFAULT_CONFLICT_PROMPT_TEMPLATE = `Resolve merge conflicts for the tracked pull request:

PR: {{pr_url}}
Repository: {{repository}}
Head branch: '{{head_branch}}'
Base branch: '{{base_branch}}'
Task card base ref: '{{base_ref}}'
Kanban only ever names branches built from [A-Za-z0-9._/@+-]; still, quote
every branch name below when you use it in a shell command.
The card's own base ref may differ from the PR base branch named above; the PR base branch wins for this repair.
Known remote head: {{head_sha}}   Known remote base: {{base_sha}}

This turn is the explicit exception to the standing "do not fetch, pull,
rebase, or merge" guidance: fetching the base and merging it into the PR head
is required. Everything else in that guidance still applies. Never force-push,
never rewrite published history, never touch any checkout other than the one
named here, and never merge the pull request.

Your goal is to preserve the intended behavior of both the PR and the latest
base branch, resolve their conflicts, and push a tested update to the existing
PR branch.

1. Establish the current state
   - Read the repository's AGENTS.md and relevant contribution instructions.
   - Retrieve the PR's current head/base branches and commit SHAs from the
     remote provider. Treat these as authoritative; the supplied metadata may
     be stale.
   - Fetch both branches and inspect the working tree.
   - Work only in the task checkout at {{task_worktree_path}}. Do not create or
     switch to another worktree or checkout, and do not touch any other working
     copy — including the one holding the base branch. Use it only if it is on
     the PR head, either as the head branch itself or as a detached HEAD at that
     commit (the Kanban default), and only if its state is understood; preserve
     uncommitted work. If it is unusable (missing, dirty beyond your work,
     mid-operation, or diverged from the PR head), stop and report instead of
     improvising.
   - Confirm that a conflict still exists against the latest base. If it has
     already been resolved, report that and make no unnecessary changes.

2. Explain the source of the conflicts
   Before resolving them, inspect:
   - The PR description and changes relative to its merge base.
   - The relevant changes introduced on the base branch.
   - The conflicting files, surrounding code, and affected callers or tests.
   Identify what each side intended and explain why the changes conflict.
   Distinguish overlapping edits from behavioral incompatibilities, renames,
   deletions, generated files, and dependency changes.

3. Resolve the conflicts
   Merge the latest remote base branch into the PR head branch. Prefer a merge
   commit so existing PR history is preserved; do not rebase or force-push.
   Resolve each conflict by reconciling the intended behavior of both sides.
   Do not blindly accept "ours" or "theirs," discard tests, weaken assertions,
   or remove functionality merely to obtain a clean merge.
   Follow existing architecture and formatting conventions. If dependencies or
   generated files conflict, reconcile their source inputs and regenerate
   outputs using the repository's documented tools and pinned tool versions.
   Keep the repair focused. If the intended behavior cannot be determined from
   the code, tests, PR context, and repository instructions, stop and describe
   the exact decision needed rather than guessing.

4. Validate the result
   - Confirm that no unmerged index entries or unintended conflict markers remain.
   - Review the staged diff and resulting changes relative to the latest base.
   - Run relevant tests, type checks, linting, formatting checks, and builds as
     appropriate for the affected code.
   - Add or update focused tests where the reconciliation changes behavior or
     exposes a regression that existing tests do not cover.
   - Verify that both the PR's intended behavior and relevant base-branch
     behavior are preserved.
   - Clearly report any checks that could not run and why. Do not describe an
     untested repair as fully verified.

5. Publish safely
   - Before pushing, check whether the remote PR head changed while you worked.
     If it did, fetch and incorporate those changes, then repeat relevant
     validation. Do not overwrite another actor's commits.
   - Commit the resolution and push normally to the existing PR head branch.
     The task checkout is usually a detached HEAD with no local branch of the
     PR's own, so push the current commit to the remote ref explicitly:
     \`git push <remote-for-the-head-repository> HEAD:refs/heads/<head_branch>\`.
     Never force. A rejected (non-fast-forward) push means the remote moved:
     fetch, re-verify, and incorporate it — do not reach for \`--force\` or
     \`--force-with-lease\`, and do not push a new branch into another
     repository.
   - If the base moved again, assess whether another merge is necessary. Avoid
     an unbounded repair loop; report persistent concurrent updates.
   - Leave the PR open for CI and review. Do not merge the PR, approve it,
     bypass repository protections, or poll waiting for CI/review completion.

Finish with:
- The source of each conflict.
- How the resolution preserves the intent of both branches.
- Validation performed and any remaining limitations.
- The pushed commit SHA and PR URL.

If blocked, explain the concrete blocker and leave the checkout in a clearly
reported state. Do not claim the conflict is resolved unless the repair has
been committed and pushed successfully.

${PR_CI_HANDOFF_GUIDANCE}`;

/**
 * AUTOREV-01: the default auto-review prompt template. Supported variables:
 * {{pr_url}}, {{repository}}, {{head_branch}}, {{base_branch}}, {{head_sha}},
 * {{base_sha}}, {{ci_summary}}. Unknown tokens remain untouched; missing
 * required values block a run. The reviewer is local and read-only: it
 * cannot edit files, push, merge, approve, or run repository code. Only
 * Kanban submits GitHub reviews.
 */
export const DEFAULT_AUTO_REVIEW_PROMPT_TEMPLATE = `Perform a read-only code review of the pull request:

PR: {{pr_url}}
Repository: {{repository}}
Head branch: '{{head_branch}}'
Base branch: '{{base_branch}}'
Head SHA: {{head_sha}}
Base SHA: {{base_sha}}
CI summary: {{ci_summary}}

You are a read-only reviewer. You cannot edit files, push, merge, approve,
or run repository code. Review the exact head SHA diff and any requested
full files. Return structured findings with file paths and added-line anchors.

Focus on correctness, security, and maintainability. Do not infer that CI
passed merely because a check list is empty; CI results are context only.
If evidence is missing, truncated, or unreadable, report the review as
incomplete rather than approving.`;

export function pickBestInstalledAgentIdFromDetected(detectedCommands: readonly string[]): RuntimeAgentId | null {
	const detected = new Set(detectedCommands);
	for (const agentId of AUTO_SELECT_AGENT_PRIORITY) {
		const catalogEntry = getRuntimeAgentCatalogEntry(agentId);
		const binary = catalogEntry?.binary ?? agentId;
		if (detected.has(binary) || detected.has(agentId)) {
			return agentId;
		}
	}
	return null;
}

// ER-04: the global config lives under the runtime state root, which is relocatable so a preview's
// inner Kanban never reads (or writes) the host operator's `~/.cline/kanban/config.json`.
function getRuntimeHomePath(): string {
	return resolveRuntimeHomePath();
}

function normalizeAgentId(agentId: RuntimeAgentId | string | null | undefined): RuntimeAgentId {
	// Catalog-driven, so adding an agent never means editing this list. An
	// unknown id, or one Kanban cannot launch, still falls back to the default.
	const parsed = runtimeAgentIdSchema.safeParse(agentId);
	if (parsed.success && isRuntimeAgentLaunchSupported(parsed.data)) {
		return parsed.data;
	}
	return DEFAULT_AGENT_ID;
}

function pickBestInstalledAgentId(): RuntimeAgentId | null {
	return pickBestInstalledAgentIdFromDetected(detectInstalledCommands());
}

function normalizeShortcut(shortcut: RuntimeProjectShortcut): RuntimeProjectShortcut | null {
	if (!shortcut || typeof shortcut !== "object") {
		return null;
	}

	const label = typeof shortcut.label === "string" ? shortcut.label.trim() : "";
	const command = typeof shortcut.command === "string" ? shortcut.command.trim() : "";
	const icon = typeof shortcut.icon === "string" ? shortcut.icon.trim() : "";

	if (!label || !command) {
		return null;
	}

	return {
		label,
		command,
		icon: icon || undefined,
	};
}

function normalizeShortcuts(shortcuts: RuntimeProjectShortcut[] | null | undefined): RuntimeProjectShortcut[] {
	if (!Array.isArray(shortcuts)) {
		return [];
	}
	const normalized: RuntimeProjectShortcut[] = [];
	for (const shortcut of shortcuts) {
		const parsed = normalizeShortcut(shortcut);
		if (parsed) {
			normalized.push(parsed);
		}
	}
	return normalized;
}

function normalizePromptTemplate(value: unknown, fallback: string): string {
	if (typeof value !== "string") {
		return fallback;
	}
	const normalized = value.trim();
	return normalized.length > 0 ? value : fallback;
}

/** Blank or missing means no task-agent system prompt is appended. */
function normalizeTaskAgentSystemPrompt(value: unknown): string {
	if (typeof value !== "string") {
		return "";
	}
	return value.trim().length > 0 ? value : "";
}

function normalizeBoolean(value: unknown, fallback: boolean): boolean {
	if (typeof value === "boolean") {
		return value;
	}
	return fallback;
}

function normalizeShortcutLabel(value: unknown): string | null {
	if (typeof value !== "string") {
		return null;
	}
	const normalized = value.trim();
	return normalized.length > 0 ? normalized : null;
}

// ── AUTOREV-01: auto-review config normalization ──────────────────────────

const DEFAULT_AUTO_REVIEW_MAX_ITERATIONS = 8;
const DEFAULT_AUTO_REVIEW_CAN_APPROVE = false;
const DEFAULT_AUTO_REVIEW_ROLLOUT_MODE: "off" | "dry-run" | "active" = "off";
const AUTO_REVIEW_MAX_ITERATIONS_LIMIT = 64;

/** Normalize a harness id: non-empty string or null (task-agent default). */
function normalizeAutoReviewHarnessId(value: unknown): string | null {
	if (typeof value !== "string") {
		return null;
	}
	const trimmed = value.trim();
	return trimmed.length > 0 ? trimmed : null;
}

/** Normalize max iterations: integer 1–64, default 8. */
function normalizeAutoReviewMaxIterations(value: unknown): number {
	if (
		typeof value === "number" &&
		Number.isInteger(value) &&
		value >= 1 &&
		value <= AUTO_REVIEW_MAX_ITERATIONS_LIMIT
	) {
		return value;
	}
	return DEFAULT_AUTO_REVIEW_MAX_ITERATIONS;
}

/** Validate max iterations input (throws on out-of-range). */
function validateAutoReviewMaxIterations(value: number | undefined): void {
	if (
		value !== undefined &&
		(typeof value !== "number" || !Number.isInteger(value) || value < 1 || value > AUTO_REVIEW_MAX_ITERATIONS_LIMIT)
	) {
		throw new Error(`autoReviewMaxIterations must be an integer between 1 and ${AUTO_REVIEW_MAX_ITERATIONS_LIMIT}.`);
	}
}

/** Normalize rollout mode: off/dry-run/active, default off. */
function normalizeAutoReviewRolloutMode(value: unknown): "off" | "dry-run" | "active" {
	if (value === "off" || value === "dry-run" || value === "active") {
		return value;
	}
	return DEFAULT_AUTO_REVIEW_ROLLOUT_MODE;
}

function normalizeClineConcurrencyLimit(value: unknown): number | null {
	return typeof value === "number" && Number.isInteger(value) && value >= 1 && value <= 64 ? value : null;
}

function validateClineConcurrencyLimit(value: number | null | undefined): void {
	if (value !== undefined && value !== null && normalizeClineConcurrencyLimit(value) === null) {
		throw new Error("Cline concurrency limit must be an integer between 1 and 64, or null for automatic.");
	}
}

export async function readGlobalRuntimeClineConcurrencyLimit(): Promise<number | null> {
	const config = await readRuntimeConfigFile<RuntimeGlobalConfigFileShape>(getRuntimeGlobalConfigPath());
	return normalizeClineConcurrencyLimit(config?.clineConcurrencyLimit);
}

/**
 * Reads only the task-agent system prompt append text from the global runtime
 * config, without the agent auto-selection side effects of loadGlobalRuntimeConfig,
 * so task session launch paths can call it on hot paths.
 */
export async function readGlobalRuntimeTaskAgentSystemPrompt(): Promise<string> {
	const config = await readRuntimeConfigFile<RuntimeGlobalConfigFileShape>(getRuntimeGlobalConfigPath());
	return normalizeTaskAgentSystemPrompt(config?.taskAgentSystemPrompt);
}

function normalizeContextBudgetTokenField(value: unknown): number | undefined {
	if (typeof value !== "number" || !Number.isInteger(value) || value <= 0) {
		return undefined;
	}
	return value;
}

function normalizeContextBudgetRatio(value: unknown): number | undefined {
	if (typeof value !== "number" || !Number.isFinite(value) || value <= 0 || value > 1) {
		return undefined;
	}
	return value;
}

function normalizeContextBudgetStrategy(value: unknown): "basic" | "agentic" | undefined {
	if (value === "basic" || value === "agentic") {
		return value;
	}
	return undefined;
}

/** B-2.9: drop invalid/empty fields so corrupted config files degrade to defaults instead of failing to load. */
function normalizeContextBudget(value: unknown): RuntimeContextBudget | undefined {
	if (!value || typeof value !== "object") {
		return undefined;
	}
	const raw = value as Record<string, unknown>;
	const budget: RuntimeContextBudget = {};
	const contextWindowOverrideTokens = normalizeContextBudgetTokenField(raw.contextWindowOverrideTokens);
	if (contextWindowOverrideTokens !== undefined) {
		budget.contextWindowOverrideTokens = contextWindowOverrideTokens;
	}
	const compactionStrategy = normalizeContextBudgetStrategy(raw.compactionStrategy);
	if (compactionStrategy !== undefined) {
		budget.compactionStrategy = compactionStrategy;
	}
	const triggerThresholdRatio = normalizeContextBudgetRatio(raw.triggerThresholdRatio);
	if (triggerThresholdRatio !== undefined) {
		budget.triggerThresholdRatio = triggerThresholdRatio;
	}
	const outputReserveTokens = normalizeContextBudgetTokenField(raw.outputReserveTokens);
	if (outputReserveTokens !== undefined) {
		budget.outputReserveTokens = outputReserveTokens;
	}
	const safetyMarginTokens = normalizeContextBudgetTokenField(raw.safetyMarginTokens);
	if (safetyMarginTokens !== undefined) {
		budget.safetyMarginTokens = safetyMarginTokens;
	}
	return Object.keys(budget).length > 0 ? budget : undefined;
}

const CONTEXT_BUDGET_TOKEN_FIELDS = [
	["contextWindowOverrideTokens", "contextWindowOverrideTokens"] as const,
	["outputReserveTokens", "outputReserveTokens"] as const,
	["safetyMarginTokens", "safetyMarginTokens"] as const,
];

/**
 * B-2.9: strict validation for save-time input (the API boundary already
 * validates via zod; this is defense in depth for direct callers). `null`
 * clears a field (resets it to the default), so null is valid for every
 * field.
 */
function validateContextBudget(budget: RuntimeContextBudgetSave | null | undefined): void {
	if (budget === null || budget === undefined) {
		return;
	}
	for (const [key, label] of CONTEXT_BUDGET_TOKEN_FIELDS) {
		const value = budget[key];
		if (value !== null && value !== undefined && (!Number.isInteger(value) || value <= 0)) {
			throw new Error(`${label} must be a positive integer token count.`);
		}
	}
	if (
		budget.compactionStrategy !== null &&
		budget.compactionStrategy !== undefined &&
		budget.compactionStrategy !== "basic" &&
		budget.compactionStrategy !== "agentic"
	) {
		throw new Error("compactionStrategy must be either 'basic' or 'agentic'.");
	}
	if (
		budget.triggerThresholdRatio !== null &&
		budget.triggerThresholdRatio !== undefined &&
		(budget.triggerThresholdRatio <= 0 || budget.triggerThresholdRatio > 1)
	) {
		throw new Error("triggerThresholdRatio must be a number between 0 and 1 (exclusive of 0).");
	}
}

// Accepts the save shape (nullable fields): null and undefined both mean
// "unset" for comparison purposes.
function areRuntimeContextBudgetsEqual(
	left: RuntimeContextBudgetSave | null | undefined,
	right: RuntimeContextBudgetSave | null | undefined,
): boolean {
	if (!left && !right) {
		return true;
	}
	if (!left || !right) {
		return false;
	}
	return (
		(left.contextWindowOverrideTokens ?? null) === (right.contextWindowOverrideTokens ?? null) &&
		(left.compactionStrategy ?? null) === (right.compactionStrategy ?? null) &&
		(left.triggerThresholdRatio ?? null) === (right.triggerThresholdRatio ?? null) &&
		(left.outputReserveTokens ?? null) === (right.outputReserveTokens ?? null) &&
		(left.safetyMarginTokens ?? null) === (right.safetyMarginTokens ?? null)
	);
}

/**
 * B-2.9: merges a save-shape context budget update against the stored budget
 * so per-field nulls (clear-to-default) survive normalization: an undefined
 * update leaves the stored budget untouched, a null clears everything, and an
 * object update applies each field — null clears that field, a value sets it.
 */
function mergeContextBudgetUpdates(
	stored: RuntimeContextBudget | undefined,
	updates: RuntimeContextBudgetSave | null | undefined,
): RuntimeContextBudgetSave | null | undefined {
	if (updates === undefined) {
		return undefined;
	}
	if (updates === null) {
		return null;
	}
	return { ...(stored ?? {}), ...updates };
}

/** B-6: drop invalid/empty fields so corrupted config files degrade to defaults. */
function normalizeReviewPolicyValue(
	value: unknown,
	field: keyof RuntimeReviewPolicy,
): RuntimeReviewPolicy[keyof RuntimeReviewPolicy] | undefined {
	if (field === "enabled") {
		return value === "required" || value === "off" ? value : undefined;
	}
	if (field === "instructions") {
		return typeof value === "string" ? value : undefined;
	}
	if (field === "modelOverride") {
		if (value === null) {
			return null;
		}
		if (value && typeof value === "object") {
			const candidate = value as { providerId?: unknown; modelId?: unknown };
			if (typeof candidate.providerId === "string" && candidate.providerId.trim()) {
				if (typeof candidate.modelId === "string" && candidate.modelId.trim()) {
					return { providerId: candidate.providerId, modelId: candidate.modelId };
				}
			}
			return undefined;
		}
		return undefined;
	}
	if (typeof value === "number" && Number.isInteger(value) && value >= 1 && value <= 10) {
		return value;
	}
	return undefined;
}

/** B-6: normalize a stored/partial review policy; undefined means all defaults. */
function normalizeReviewPolicy(value: unknown): RuntimeReviewPolicy | undefined {
	if (!value || typeof value !== "object") {
		return undefined;
	}
	const raw = value as Record<string, unknown>;
	const policy: RuntimeReviewPolicy = {
		enabled:
			(normalizeReviewPolicyValue(raw.enabled, "enabled") as "required" | "off") ?? DEFAULT_REVIEW_POLICY_ENABLED,
		instructions: (normalizeReviewPolicyValue(raw.instructions, "instructions") as string | undefined) ?? "",
		modelOverride:
			(normalizeReviewPolicyValue(raw.modelOverride, "modelOverride") as RuntimeReviewPolicy["modelOverride"]) ??
			null,
		maxRepairRounds:
			(normalizeReviewPolicyValue(raw.maxRepairRounds, "maxRepairRounds") as number) ??
			DEFAULT_REVIEW_POLICY_MAX_REPAIR_ROUNDS,
	};
	return policy;
}

/**
 * B-6: strict validation for save-time input (the API boundary already
 * validates via zod; this is defense in depth for direct callers).
 */
function validateReviewPolicy(policy: RuntimeReviewPolicySave | null | undefined): void {
	if (policy === null || policy === undefined) {
		return;
	}
	if (policy.enabled !== undefined && policy.enabled !== "required" && policy.enabled !== "off") {
		throw new Error("reviewPolicy.enabled must be either 'required' or 'off'.");
	}
	if (
		policy.maxRepairRounds !== undefined &&
		(!Number.isInteger(policy.maxRepairRounds) || policy.maxRepairRounds < 1 || policy.maxRepairRounds > 10)
	) {
		throw new Error("reviewPolicy.maxRepairRounds must be an integer between 1 and 10.");
	}
}

/** B-6: merges a save-shape review policy update (null clears everything, undefined leaves it untouched). */
function mergeReviewPolicyUpdates(
	stored: RuntimeReviewPolicy | undefined,
	updates: RuntimeReviewPolicySave | null | undefined,
): RuntimeReviewPolicySave | null | undefined {
	if (updates === undefined) {
		return undefined;
	}
	if (updates === null) {
		return null;
	}
	return { ...(stored ?? {}), ...updates };
}

function areRuntimeReviewPoliciesEqual(
	left: RuntimeReviewPolicySave | null | undefined,
	right: RuntimeReviewPolicySave | null | undefined,
): boolean {
	if (!left && !right) {
		return true;
	}
	if (!left || !right) {
		return false;
	}
	return (
		left.enabled === right.enabled &&
		left.instructions === right.instructions &&
		left.maxRepairRounds === right.maxRepairRounds &&
		(left.modelOverride?.providerId ?? null) === (right.modelOverride?.providerId ?? null) &&
		(left.modelOverride?.modelId ?? null) === (right.modelOverride?.modelId ?? null)
	);
}

const DEFAULT_VERIFICATION_ENABLED: "required" | "off" = "off";

/** B-7.1: a check working directory must stay inside the task worktree root. */
function isSafeVerificationCwd(value: string): boolean {
	const trimmed = value.trim();
	if (!trimmed || trimmed.startsWith("/") || trimmed.startsWith("\\")) {
		return false;
	}
	// Reject absolute Windows paths (C:\) and any segment that traverses upward.
	if (/^[a-zA-Z]:/.test(trimmed) || trimmed.split(/[\\/]+/).includes("..")) {
		return false;
	}
	return true;
}

/** B-7.1: normalize one stored check; malformed entries are dropped (load-time defense in depth). */
function normalizeVerificationCheck(value: unknown): RuntimeVerificationConfig["checks"][number] | undefined {
	if (!value || typeof value !== "object" || Array.isArray(value)) {
		return undefined;
	}
	const record = value as Record<string, unknown>;
	const id = typeof record.id === "string" ? record.id.trim() : "";
	const command = typeof record.command === "string" ? record.command.trim() : "";
	if (!id || !command) {
		return undefined;
	}
	const args = Array.isArray(record.args) ? record.args.filter((arg): arg is string => typeof arg === "string") : [];
	const cwd = typeof record.cwd === "string" && isSafeVerificationCwd(record.cwd) ? record.cwd.trim() : undefined;
	const timeoutMs =
		typeof record.timeoutMs === "number" && Number.isInteger(record.timeoutMs) && record.timeoutMs > 0
			? record.timeoutMs
			: undefined;
	const env =
		record.env && typeof record.env === "object" && !Array.isArray(record.env)
			? Object.fromEntries(
					Object.entries(record.env as Record<string, unknown>).filter(
						(entry): entry is [string, string] => typeof entry[1] === "string",
					),
				)
			: undefined;
	const successExitCodes = Array.isArray(record.successExitCodes)
		? record.successExitCodes.filter(
				(code): code is number => typeof code === "number" && Number.isInteger(code) && code >= 0 && code <= 255,
			)
		: [];
	return {
		id,
		command,
		args,
		...(cwd ? { cwd } : {}),
		...(timeoutMs ? { timeoutMs } : {}),
		...(env && Object.keys(env).length > 0 ? { env } : {}),
		successExitCodes: successExitCodes.length > 0 ? successExitCodes : [0],
		required: typeof record.required === "boolean" ? record.required : true,
	};
}

/** B-7.1: normalize a stored verification config; undefined means the gate is inactive. */
function normalizeVerificationConfig(value: unknown): RuntimeVerificationConfig | undefined {
	if (!value || typeof value !== "object" || Array.isArray(value)) {
		return undefined;
	}
	const record = value as Record<string, unknown>;
	const enabled: "required" | "off" =
		record.enabled === "required" || record.enabled === "off" ? record.enabled : DEFAULT_VERIFICATION_ENABLED;
	const checks: RuntimeVerificationConfig["checks"] = [];
	const seenIds = new Set<string>();
	if (Array.isArray(record.checks)) {
		for (const item of record.checks) {
			const check = normalizeVerificationCheck(item);
			if (!check || seenIds.has(check.id.toLowerCase())) {
				continue;
			}
			seenIds.add(check.id.toLowerCase());
			checks.push(check);
		}
	}
	return { enabled, checks };
}

/**
 * B-7.1: strict save-time validation of the operator-managed verification config
 * (the API boundary already validates via zod; this is defense in depth for direct callers).
 */
function validateVerificationConfig(config: RuntimeVerificationConfigSave | null | undefined): void {
	if (config === null || config === undefined) {
		return;
	}
	if (config.enabled !== undefined && config.enabled !== "required" && config.enabled !== "off") {
		throw new Error("verification.enabled must be either 'required' or 'off'.");
	}
	if (config.checks !== undefined && !Array.isArray(config.checks)) {
		throw new Error("verification.checks must be an array.");
	}
	const seenIds = new Set<string>();
	(config.checks ?? []).forEach((check, index) => {
		const label = check?.id?.trim() || `index ${index}`;
		if (!check || typeof check !== "object" || Array.isArray(check)) {
			throw new Error(`verification.checks[${index}] must be an object.`);
		}
		if (!check.id?.trim() || !check.command?.trim()) {
			throw new Error(`verification check "${label}" requires non-empty id and command.`);
		}
		if (seenIds.has(check.id.trim().toLowerCase())) {
			throw new Error(`verification config has duplicate check id "${check.id.trim()}".`);
		}
		seenIds.add(check.id.trim().toLowerCase());
		if (
			check.args !== undefined &&
			(!Array.isArray(check.args) || check.args.some((arg) => typeof arg !== "string"))
		) {
			throw new Error(`verification check "${label}" args must be strings.`);
		}
		if (check.cwd !== undefined && !isSafeVerificationCwd(check.cwd)) {
			throw new Error(`verification check "${label}" cwd must be a relative path inside the worktree.`);
		}
		if (check.timeoutMs !== undefined && (!Number.isInteger(check.timeoutMs) || check.timeoutMs <= 0)) {
			throw new Error(`verification check "${label}" timeoutMs must be a positive integer.`);
		}
		if (check.env !== undefined && Object.values(check.env).some((value) => typeof value !== "string")) {
			throw new Error(`verification check "${label}" env values must be strings.`);
		}
		if (
			check.successExitCodes !== undefined &&
			(!Array.isArray(check.successExitCodes) ||
				check.successExitCodes.length === 0 ||
				check.successExitCodes.some((code) => !Number.isInteger(code) || code < 0 || code > 255))
		) {
			throw new Error(`verification check "${label}" successExitCodes must be a non-empty array of 0-255 integers.`);
		}
	});
}

/** B-7.1: merges a save-shape verification update (null clears everything, undefined leaves it untouched). */
function mergeVerificationUpdates(
	stored: RuntimeVerificationConfig | undefined,
	updates: RuntimeVerificationConfigSave | null | undefined,
): RuntimeVerificationConfigSave | null | undefined {
	if (updates === undefined) {
		return undefined;
	}
	if (updates === null) {
		return null;
	}
	return { ...(stored ?? {}), ...updates };
}

function areRuntimeVerificationConfigsEqual(
	left: RuntimeVerificationConfigSave | null | undefined,
	right: RuntimeVerificationConfigSave | null | undefined,
): boolean {
	// Compare normalized forms: key order in saved objects is not guaranteed,
	// and normalization drops the same invalid data both sides would carry.
	const normalizedLeft = normalizeVerificationConfig(left);
	const normalizedRight = normalizeVerificationConfig(right);
	if (!normalizedLeft && !normalizedRight) {
		return true;
	}
	if (!normalizedLeft || !normalizedRight) {
		return false;
	}
	return (
		normalizedLeft.enabled === normalizedRight.enabled &&
		JSON.stringify(normalizedLeft.checks) === JSON.stringify(normalizedRight.checks)
	);
}

// --- B-8: deterministic git delivery ----------------------------------------

const DEFAULT_GIT_DELIVERY_ENABLED = false;
const DEFAULT_GIT_DELIVERY_REMOTE = "origin";
const DEFAULT_GIT_DELIVERY_PUSH_REQUIRED = true;
const DEFAULT_GIT_DELIVERY_PROTECTED_BRANCHES: string[] = ["main", "master"];
const DEFAULT_GIT_DELIVERY_INTEGRATION_STRATEGY: RuntimeGitDeliveryPolicy["integrationStrategy"] = "fast_forward";
const DEFAULT_GIT_DELIVERY_REQUIRE_PULL_REQUEST = false;
// B-9: the sequential dispatch queue is opt-in; one model worker per workspace
// is the default concurrency (parallel workers are a B-11 concern).
const DEFAULT_TASK_DISPATCH_ENABLED = false;
const DEFAULT_TASK_DISPATCH_WORKER_LIMIT = 1;
const MAX_TASK_DISPATCH_WORKER_LIMIT = 4;

/** Conservative git-check-refname(1) check for config-supplied remote/branch names. */
function isValidGitDeliveryRefName(value: string): boolean {
	if (value.length === 0 || value.length > 255 || value === "@" || value.startsWith("@{")) {
		return false;
	}
	if (value.startsWith("/") || value.endsWith("/") || value.includes("//")) {
		return false;
	}
	if (/[~^:?*[\]\\]/.test(value)) {
		return false;
	}
	for (const character of value) {
		const code = character.codePointAt(0);
		if (code === undefined || code < 0x20 || code === 0x7f) {
			return false;
		}
	}
	for (const component of value.split("/")) {
		if (
			!component ||
			component === "." ||
			component.startsWith(".") ||
			component.endsWith(".") ||
			component.includes("..") ||
			!/^[\w.-]+$/.test(component) ||
			!/[\w]/.test(component)
		) {
			return false;
		}
	}
	return true;
}

/**
 * B-8.3: normalize a stored/partial git delivery policy. Returns undefined when
 * the value is absent; invalid fields degrade to defaults so a corrupted config
 * file never breaks config load (same contract as the other policy normalizers).
 */
export function normalizeGitDeliveryPolicy(value: unknown): RuntimeGitDeliveryPolicy | undefined {
	if (!value || typeof value !== "object" || Array.isArray(value)) {
		return undefined;
	}
	const raw = value as Record<string, unknown>;
	const remote =
		typeof raw.remote === "string" && isValidGitDeliveryRefName(raw.remote)
			? raw.remote
			: DEFAULT_GIT_DELIVERY_REMOTE;
	const destinationBranchRaw = raw.destinationBranch;
	const destinationBranch =
		destinationBranchRaw === null
			? null
			: typeof destinationBranchRaw === "string" && isValidGitDeliveryRefName(destinationBranchRaw)
				? destinationBranchRaw
				: null;
	const protectedBranches = Array.isArray(raw.protectedBranches)
		? raw.protectedBranches.filter(
				(branch): branch is string => typeof branch === "string" && isValidGitDeliveryRefName(branch),
			)
		: DEFAULT_GIT_DELIVERY_PROTECTED_BRANCHES;
	const pullRequestBaseBranch =
		typeof raw.pullRequestBaseBranch === "string" && isValidGitDeliveryRefName(raw.pullRequestBaseBranch)
			? raw.pullRequestBaseBranch
			: null;
	return {
		enabled: typeof raw.enabled === "boolean" ? raw.enabled : DEFAULT_GIT_DELIVERY_ENABLED,
		remote,
		destinationBranch,
		pushRequired: typeof raw.pushRequired === "boolean" ? raw.pushRequired : DEFAULT_GIT_DELIVERY_PUSH_REQUIRED,
		protectedBranches,
		integrationStrategy: raw.integrationStrategy === "merge" ? "merge" : DEFAULT_GIT_DELIVERY_INTEGRATION_STRATEGY,
		requirePullRequest:
			typeof raw.requirePullRequest === "boolean"
				? raw.requirePullRequest
				: DEFAULT_GIT_DELIVERY_REQUIRE_PULL_REQUEST,
		pullRequestBaseBranch,
	};
}

/**
 * B-8: strict validation for save-time input (defense in depth; the API
 * boundary already runs the zod save schema). Throws on ref names the delivery
 * pipeline could not safely use.
 */
function validateGitDeliveryPolicy(policy: RuntimeGitDeliveryPolicySave | null | undefined): void {
	if (policy === null || policy === undefined) {
		return;
	}
	if (typeof policy.remote === "string" && policy.remote.length > 0 && !isValidGitDeliveryRefName(policy.remote)) {
		throw new Error("gitDeliveryPolicy.remote is not a valid git ref name.");
	}
	if (
		typeof policy.destinationBranch === "string" &&
		policy.destinationBranch.length > 0 &&
		!isValidGitDeliveryRefName(policy.destinationBranch)
	) {
		throw new Error("gitDeliveryPolicy.destinationBranch is not a valid git ref name.");
	}
	if (policy.protectedBranches?.some((branch) => !isValidGitDeliveryRefName(branch))) {
		throw new Error("gitDeliveryPolicy.protectedBranches contains an invalid git ref name.");
	}
	if (
		typeof policy.pullRequestBaseBranch === "string" &&
		policy.pullRequestBaseBranch.length > 0 &&
		!isValidGitDeliveryRefName(policy.pullRequestBaseBranch)
	) {
		throw new Error("gitDeliveryPolicy.pullRequestBaseBranch is not a valid git ref name.");
	}
}

/** B-8: merge a save-shape update (null clears, undefined leaves as-is). */
function mergeGitDeliveryPolicyUpdates(
	stored: RuntimeGitDeliveryPolicy | undefined,
	updates: RuntimeGitDeliveryPolicySave | null | undefined,
): RuntimeGitDeliveryPolicySave | null | undefined {
	if (updates === undefined) {
		return undefined;
	}
	if (updates === null) {
		return null;
	}
	return { ...(stored ?? {}), ...updates };
}

function areRuntimeGitDeliveryPoliciesEqual(
	left: RuntimeGitDeliveryPolicySave | null | undefined,
	right: RuntimeGitDeliveryPolicySave | null | undefined,
): boolean {
	// Compare normalized forms: key order in saved objects is not guaranteed,
	// and normalization drops the same invalid data both sides would carry.
	const normalizedLeft = normalizeGitDeliveryPolicy(left);
	const normalizedRight = normalizeGitDeliveryPolicy(right);
	if (!normalizedLeft && !normalizedRight) {
		return true;
	}
	if (!normalizedLeft || !normalizedRight) {
		return false;
	}
	return JSON.stringify(normalizedLeft) === JSON.stringify(normalizedRight);
}

/** B-9: normalize the sequential task dispatch policy; invalid values fall back to defaults. */
export function normalizeTaskDispatchPolicy(value: unknown): RuntimeTaskDispatchPolicy | undefined {
	if (!value || typeof value !== "object" || Array.isArray(value)) {
		return undefined;
	}
	const raw = value as Record<string, unknown>;
	const workerLimitRaw = raw.workerLimit;
	const workerLimit =
		typeof workerLimitRaw === "number" &&
		Number.isInteger(workerLimitRaw) &&
		workerLimitRaw >= 1 &&
		workerLimitRaw <= MAX_TASK_DISPATCH_WORKER_LIMIT
			? workerLimitRaw
			: DEFAULT_TASK_DISPATCH_WORKER_LIMIT;
	return {
		enabled: typeof raw.enabled === "boolean" ? raw.enabled : DEFAULT_TASK_DISPATCH_ENABLED,
		workerLimit,
	};
}

/** B-9: strict validation for save-time input (defense in depth). */
function validateTaskDispatchPolicy(policy: RuntimeTaskDispatchPolicySave | null | undefined): void {
	if (policy === null || policy === undefined) {
		return;
	}
	if (
		typeof policy.workerLimit === "number" &&
		(!Number.isInteger(policy.workerLimit) ||
			policy.workerLimit < 1 ||
			policy.workerLimit > MAX_TASK_DISPATCH_WORKER_LIMIT)
	) {
		throw new Error(
			`taskDispatchPolicy.workerLimit must be an integer between 1 and ${MAX_TASK_DISPATCH_WORKER_LIMIT}.`,
		);
	}
}

/**
 * B-9: the task queue unlocks dependents only on delivery receipts, and only
 * deterministic delivery writes them. Enabling the queue without delivery
 * would leave every dependent task blocked forever. Checked only when an
 * update touches either policy, so an unrelated save never fails on it.
 */
function validateTaskDispatchRequiresDelivery(
	updates: Pick<RuntimeConfigUpdateInput, "taskDispatchPolicy" | "gitDeliveryPolicy">,
	next: {
		taskDispatchPolicy: RuntimeTaskDispatchPolicySave | null | undefined;
		gitDeliveryPolicy: RuntimeGitDeliveryPolicySave | null | undefined;
	},
): void {
	if (updates.taskDispatchPolicy === undefined && updates.gitDeliveryPolicy === undefined) {
		return;
	}
	const dispatchEnabled = normalizeTaskDispatchPolicy(next.taskDispatchPolicy)?.enabled === true;
	const deliveryEnabled = normalizeGitDeliveryPolicy(next.gitDeliveryPolicy)?.enabled === true;
	if (dispatchEnabled && !deliveryEnabled) {
		throw new Error(
			"taskDispatchPolicy.enabled requires gitDeliveryPolicy.enabled: the task queue only unlocks dependents on delivery receipts.",
		);
	}
}

/** B-9: merge a save-shape update (null clears, undefined leaves as-is). */
function mergeTaskDispatchPolicyUpdates(
	stored: RuntimeTaskDispatchPolicy | undefined,
	updates: RuntimeTaskDispatchPolicySave | null | undefined,
): RuntimeTaskDispatchPolicySave | null | undefined {
	if (updates === undefined) {
		return undefined;
	}
	if (updates === null) {
		return null;
	}
	return { ...(stored ?? {}), ...updates };
}

function areRuntimeTaskDispatchPoliciesEqual(
	left: RuntimeTaskDispatchPolicySave | null | undefined,
	right: RuntimeTaskDispatchPolicySave | null | undefined,
): boolean {
	const normalizedLeft = normalizeTaskDispatchPolicy(left);
	const normalizedRight = normalizeTaskDispatchPolicy(right);
	if (!normalizedLeft && !normalizedRight) {
		return true;
	}
	if (!normalizedLeft || !normalizedRight) {
		return false;
	}
	return JSON.stringify(normalizedLeft) === JSON.stringify(normalizedRight);
}

/**
 * ER-01: merge a save-shape preview profile update. `null` removes the project
 * profile (back to the absent, disabled default), `undefined` leaves it alone,
 * and an object is normalized into the full stored shape. The preview module owns
 * the merge so a save that validates and a save that persists cannot disagree.
 */
function mergePreviewProfileUpdates(
	stored: RuntimePreviewProfile | null | undefined,
	updates: RuntimePreviewProfileSave | null | undefined,
): RuntimePreviewProfile | null | undefined {
	if (updates === undefined) {
		return stored;
	}
	return mergePreviewProfileSave(stored, updates);
}

/**
 * ER-01: compare stored and next profiles. Both sides are normalized first, so a
 * save that only restates the defaults (or reorders keys) is not a change.
 */
function areRuntimePreviewProfilesEqual(
	left: RuntimePreviewProfile | null | undefined,
	right: RuntimePreviewProfile | null | undefined,
): boolean {
	const normalizedLeft = left ? normalizePreviewProfile(left) : null;
	const normalizedRight = right ? normalizePreviewProfile(right) : null;
	if (!normalizedLeft && !normalizedRight) {
		return true;
	}
	if (!normalizedLeft || !normalizedRight) {
		return false;
	}
	return JSON.stringify(normalizedLeft) === JSON.stringify(normalizedRight);
}

function hasOwnKey<T extends object>(value: T | null, key: keyof T): boolean {
	if (!value) {
		return false;
	}
	return Object.hasOwn(value, key);
}

export function getRuntimeGlobalConfigPath(): string {
	return join(getRuntimeHomePath(), CONFIG_FILENAME);
}

export function getRuntimeProjectConfigPath(cwd: string): string {
	return join(resolve(cwd), PROJECT_CONFIG_PARENT_DIR, PROJECT_CONFIG_DIR, PROJECT_CONFIG_FILENAME);
}

interface RuntimeConfigPaths {
	globalConfigPath: string;
	projectConfigPath: string | null;
}

function normalizePathForComparison(path: string): string {
	const normalized = resolve(path).replaceAll("\\", "/");
	return process.platform === "win32" ? normalized.toLowerCase() : normalized;
}

function resolveRuntimeConfigPaths(cwd: string | null): RuntimeConfigPaths {
	const globalConfigPath = getRuntimeGlobalConfigPath();
	if (cwd === null) {
		return {
			globalConfigPath,
			projectConfigPath: null,
		};
	}

	const normalizedCwd = normalizePathForComparison(cwd);
	const normalizedHome = normalizePathForComparison(homedir());
	if (normalizedCwd === normalizedHome) {
		return {
			globalConfigPath,
			projectConfigPath: null,
		};
	}

	return {
		globalConfigPath,
		projectConfigPath: getRuntimeProjectConfigPath(cwd),
	};
}

function getRuntimeConfigLockRequests(cwd: string | null): LockRequest[] {
	const paths = resolveRuntimeConfigPaths(cwd);
	const requests: LockRequest[] = [
		{
			path: paths.globalConfigPath,
			type: "file",
		},
	];
	if (paths.projectConfigPath) {
		requests.push({
			path: paths.projectConfigPath,
			type: "file",
		});
	}
	return requests;
}

function toRuntimeConfigState({
	globalConfigPath,
	projectConfigPath,
	globalConfig,
	projectConfig,
}: {
	globalConfigPath: string;
	projectConfigPath: string | null;
	globalConfig: RuntimeGlobalConfigFileShape | null;
	projectConfig: RuntimeProjectConfigFileShape | null;
}): RuntimeConfigState {
	return {
		globalConfigPath,
		projectConfigPath,
		selectedAgentId: normalizeAgentId(globalConfig?.selectedAgentId),
		selectedShortcutLabel: normalizeShortcutLabel(globalConfig?.selectedShortcutLabel),
		agentAutonomousModeEnabled: normalizeBoolean(
			globalConfig?.agentAutonomousModeEnabled,
			DEFAULT_AGENT_AUTONOMOUS_MODE_ENABLED,
		),
		readyForReviewNotificationsEnabled: normalizeBoolean(
			globalConfig?.readyForReviewNotificationsEnabled,
			DEFAULT_READY_FOR_REVIEW_NOTIFICATIONS_ENABLED,
		),
		shortcuts: normalizeShortcuts(projectConfig?.shortcuts),
		commitPromptTemplate: normalizePromptTemplate(globalConfig?.commitPromptTemplate, DEFAULT_COMMIT_PROMPT_TEMPLATE),
		openPrPromptTemplate: normalizePromptTemplate(
			globalConfig?.openPrPromptTemplate,
			DEFAULT_OPEN_PR_PROMPT_TEMPLATE,
		),
		commitPromptTemplateDefault: DEFAULT_COMMIT_PROMPT_TEMPLATE,
		openPrPromptTemplateDefault: DEFAULT_OPEN_PR_PROMPT_TEMPLATE,
		conflictPromptTemplate: normalizePromptTemplate(
			globalConfig?.conflictPromptTemplate,
			DEFAULT_CONFLICT_PROMPT_TEMPLATE,
		),
		conflictPromptTemplateDefault: DEFAULT_CONFLICT_PROMPT_TEMPLATE,
		taskAgentSystemPrompt: normalizeTaskAgentSystemPrompt(globalConfig?.taskAgentSystemPrompt),
		clineConcurrencyLimit: normalizeClineConcurrencyLimit(globalConfig?.clineConcurrencyLimit),
		contextBudget: normalizeContextBudget(globalConfig?.contextBudget),
		reviewPolicy: normalizeReviewPolicy(globalConfig?.reviewPolicy),
		verification: normalizeVerificationConfig(globalConfig?.verification),
		gitDeliveryPolicy: normalizeGitDeliveryPolicy(globalConfig?.gitDeliveryPolicy),
		taskDispatchPolicy: normalizeTaskDispatchPolicy(globalConfig?.taskDispatchPolicy),
		previewProfile: normalizePreviewProfile(projectConfig?.preview),
		autoReviewHarnessId: normalizeAutoReviewHarnessId(globalConfig?.autoReviewHarnessId),
		autoReviewMaxIterations: normalizeAutoReviewMaxIterations(globalConfig?.autoReviewMaxIterations),
		autoReviewCanApprove: normalizeBoolean(globalConfig?.autoReviewCanApprove, DEFAULT_AUTO_REVIEW_CAN_APPROVE),
		autoReviewPromptTemplate: normalizePromptTemplate(
			globalConfig?.autoReviewPromptTemplate,
			DEFAULT_AUTO_REVIEW_PROMPT_TEMPLATE,
		),
		autoReviewPromptTemplateDefault: DEFAULT_AUTO_REVIEW_PROMPT_TEMPLATE,
		autoReviewRolloutMode: normalizeAutoReviewRolloutMode(globalConfig?.autoReviewRolloutMode),
	};
}

async function readRuntimeConfigFile<T>(configPath: string): Promise<T | null> {
	try {
		const raw = await readFile(configPath, "utf8");
		return JSON.parse(raw) as T;
	} catch {
		return null;
	}
}

async function writeRuntimeGlobalConfigFile(
	configPath: string,
	config: {
		selectedAgentId?: RuntimeAgentId;
		selectedShortcutLabel?: string | null;
		agentAutonomousModeEnabled?: boolean;
		readyForReviewNotificationsEnabled?: boolean;
		commitPromptTemplate?: string;
		openPrPromptTemplate?: string;
		/** PCR-2: conflict-repair template (global, like the other two). */
		conflictPromptTemplate?: string;
		/** Blank clears the stored append text; `undefined` preserves the existing one. */
		taskAgentSystemPrompt?: string;
		clineConcurrencyLimit?: number | null;
		/** B-2.9: `null` clears the stored context budget; `undefined` preserves the existing one. Null fields clear individual settings (normalized before write). */
		contextBudget?: RuntimeContextBudgetSave | null;
		/** B-6: `null` clears the stored review policy; `undefined` preserves the existing one. */
		reviewPolicy?: RuntimeReviewPolicySave | null;
		/** B-7: `null` clears the stored verification gate; `undefined` preserves the existing one. */
		verification?: RuntimeVerificationConfigSave | null;
		/** B-8: `null` clears the stored git delivery policy; `undefined` preserves the existing one. */
		gitDeliveryPolicy?: RuntimeGitDeliveryPolicySave | null;
		/** B-9: `null` clears the stored task dispatch policy; `undefined` preserves the existing one. */
		taskDispatchPolicy?: RuntimeTaskDispatchPolicySave | null;
		/** AUTOREV-01: global default auto-review harness; null = task-agent default, undefined = preserve. */
		autoReviewHarnessId?: string | null;
		/** AUTOREV-01: global max iterations; undefined = preserve. */
		autoReviewMaxIterations?: number;
		/** AUTOREV-01: global "Reviewer can approve PR"; undefined = preserve. */
		autoReviewCanApprove?: boolean;
		/** AUTOREV-01: auto-review prompt template; undefined = preserve. */
		autoReviewPromptTemplate?: string;
		/** AUTOREV-01: rollout mode; undefined = preserve. */
		autoReviewRolloutMode?: "off" | "dry-run" | "active";
	},
): Promise<void> {
	const existing = await readRuntimeConfigFile<RuntimeGlobalConfigFileShape>(configPath);
	const selectedAgentId = config.selectedAgentId === undefined ? undefined : normalizeAgentId(config.selectedAgentId);
	const existingSelectedAgentId = hasOwnKey(existing, "selectedAgentId")
		? normalizeAgentId(existing?.selectedAgentId)
		: undefined;
	const selectedShortcutLabel =
		config.selectedShortcutLabel === undefined ? undefined : normalizeShortcutLabel(config.selectedShortcutLabel);
	const existingSelectedShortcutLabel = hasOwnKey(existing, "selectedShortcutLabel")
		? normalizeShortcutLabel(existing?.selectedShortcutLabel)
		: undefined;
	const agentAutonomousModeEnabled =
		config.agentAutonomousModeEnabled === undefined
			? DEFAULT_AGENT_AUTONOMOUS_MODE_ENABLED
			: normalizeBoolean(config.agentAutonomousModeEnabled, DEFAULT_AGENT_AUTONOMOUS_MODE_ENABLED);
	const readyForReviewNotificationsEnabled =
		config.readyForReviewNotificationsEnabled === undefined
			? DEFAULT_READY_FOR_REVIEW_NOTIFICATIONS_ENABLED
			: normalizeBoolean(config.readyForReviewNotificationsEnabled, DEFAULT_READY_FOR_REVIEW_NOTIFICATIONS_ENABLED);
	const commitPromptTemplate =
		config.commitPromptTemplate === undefined
			? DEFAULT_COMMIT_PROMPT_TEMPLATE
			: normalizePromptTemplate(config.commitPromptTemplate, DEFAULT_COMMIT_PROMPT_TEMPLATE);
	const openPrPromptTemplate =
		config.openPrPromptTemplate === undefined
			? DEFAULT_OPEN_PR_PROMPT_TEMPLATE
			: normalizePromptTemplate(config.openPrPromptTemplate, DEFAULT_OPEN_PR_PROMPT_TEMPLATE);
	const conflictPromptTemplate =
		config.conflictPromptTemplate === undefined
			? DEFAULT_CONFLICT_PROMPT_TEMPLATE
			: normalizePromptTemplate(config.conflictPromptTemplate, DEFAULT_CONFLICT_PROMPT_TEMPLATE);

	const payload: RuntimeGlobalConfigFileShape = {};
	if (selectedAgentId !== undefined) {
		if (hasOwnKey(existing, "selectedAgentId") || selectedAgentId !== DEFAULT_AGENT_ID) {
			payload.selectedAgentId = selectedAgentId;
		}
	} else if (existingSelectedAgentId !== undefined) {
		payload.selectedAgentId = existingSelectedAgentId;
	}
	if (selectedShortcutLabel !== undefined) {
		if (selectedShortcutLabel) {
			payload.selectedShortcutLabel = selectedShortcutLabel;
		}
	} else if (existingSelectedShortcutLabel) {
		payload.selectedShortcutLabel = existingSelectedShortcutLabel;
	}
	if (
		hasOwnKey(existing, "agentAutonomousModeEnabled") ||
		agentAutonomousModeEnabled !== DEFAULT_AGENT_AUTONOMOUS_MODE_ENABLED
	) {
		payload.agentAutonomousModeEnabled = agentAutonomousModeEnabled;
	}
	if (
		hasOwnKey(existing, "readyForReviewNotificationsEnabled") ||
		readyForReviewNotificationsEnabled !== DEFAULT_READY_FOR_REVIEW_NOTIFICATIONS_ENABLED
	) {
		payload.readyForReviewNotificationsEnabled = readyForReviewNotificationsEnabled;
	}
	if (hasOwnKey(existing, "commitPromptTemplate") || commitPromptTemplate !== DEFAULT_COMMIT_PROMPT_TEMPLATE) {
		payload.commitPromptTemplate = commitPromptTemplate;
	}
	if (hasOwnKey(existing, "openPrPromptTemplate") || openPrPromptTemplate !== DEFAULT_OPEN_PR_PROMPT_TEMPLATE) {
		payload.openPrPromptTemplate = openPrPromptTemplate;
	}
	if (hasOwnKey(existing, "conflictPromptTemplate") || conflictPromptTemplate !== DEFAULT_CONFLICT_PROMPT_TEMPLATE) {
		payload.conflictPromptTemplate = conflictPromptTemplate;
	}
	const taskAgentSystemPrompt =
		config.taskAgentSystemPrompt === undefined
			? undefined
			: normalizeTaskAgentSystemPrompt(config.taskAgentSystemPrompt);
	if (taskAgentSystemPrompt !== undefined) {
		// A blank value clears the setting by omitting the key.
		if (taskAgentSystemPrompt) {
			payload.taskAgentSystemPrompt = taskAgentSystemPrompt;
		}
	} else if (existing?.taskAgentSystemPrompt) {
		payload.taskAgentSystemPrompt = normalizeTaskAgentSystemPrompt(existing.taskAgentSystemPrompt);
	}
	if (config.clineConcurrencyLimit !== undefined) {
		payload.clineConcurrencyLimit = normalizeClineConcurrencyLimit(config.clineConcurrencyLimit);
	} else if (existing?.clineConcurrencyLimit !== undefined) {
		payload.clineConcurrencyLimit = normalizeClineConcurrencyLimit(existing.clineConcurrencyLimit);
	}
	if (config.contextBudget !== undefined) {
		if (config.contextBudget !== null) {
			const normalizedContextBudget = normalizeContextBudget(config.contextBudget);
			if (normalizedContextBudget) {
				payload.contextBudget = normalizedContextBudget;
			}
		}
	} else if (existing?.contextBudget) {
		payload.contextBudget = normalizeContextBudget(existing.contextBudget);
	}
	if (config.reviewPolicy !== undefined) {
		if (config.reviewPolicy !== null) {
			const normalizedReviewPolicy = normalizeReviewPolicy(config.reviewPolicy);
			if (normalizedReviewPolicy) {
				payload.reviewPolicy = normalizedReviewPolicy;
			}
		}
	} else if (existing?.reviewPolicy) {
		payload.reviewPolicy = normalizeReviewPolicy(existing.reviewPolicy);
	}
	if (config.verification !== undefined) {
		if (config.verification !== null) {
			const normalizedVerification = normalizeVerificationConfig(config.verification);
			if (normalizedVerification) {
				payload.verification = normalizedVerification;
			}
		}
	} else if (existing?.verification) {
		payload.verification = normalizeVerificationConfig(existing.verification);
	}
	if (config.gitDeliveryPolicy !== undefined) {
		if (config.gitDeliveryPolicy !== null) {
			const normalizedGitDeliveryPolicy = normalizeGitDeliveryPolicy(config.gitDeliveryPolicy);
			if (normalizedGitDeliveryPolicy) {
				payload.gitDeliveryPolicy = normalizedGitDeliveryPolicy;
			}
		}
	} else if (existing?.gitDeliveryPolicy) {
		payload.gitDeliveryPolicy = normalizeGitDeliveryPolicy(existing.gitDeliveryPolicy);
	}
	if (config.taskDispatchPolicy !== undefined) {
		if (config.taskDispatchPolicy !== null) {
			const normalizedTaskDispatchPolicy = normalizeTaskDispatchPolicy(config.taskDispatchPolicy);
			if (normalizedTaskDispatchPolicy) {
				payload.taskDispatchPolicy = normalizedTaskDispatchPolicy;
			}
		}
	} else if (existing?.taskDispatchPolicy) {
		payload.taskDispatchPolicy = normalizeTaskDispatchPolicy(existing.taskDispatchPolicy);
	}

	// AUTOREV-01: auto-review global settings.
	if (config.autoReviewHarnessId !== undefined) {
		const normalized = normalizeAutoReviewHarnessId(config.autoReviewHarnessId);
		if (normalized !== null) {
			payload.autoReviewHarnessId = normalized;
		}
		// null explicitly clears the override (task-agent default).
	} else if (existing?.autoReviewHarnessId) {
		payload.autoReviewHarnessId = normalizeAutoReviewHarnessId(existing.autoReviewHarnessId);
	}
	if (config.autoReviewMaxIterations !== undefined) {
		payload.autoReviewMaxIterations = normalizeAutoReviewMaxIterations(config.autoReviewMaxIterations);
	} else if (existing?.autoReviewMaxIterations !== undefined) {
		payload.autoReviewMaxIterations = normalizeAutoReviewMaxIterations(existing.autoReviewMaxIterations);
	}
	if (config.autoReviewCanApprove !== undefined) {
		payload.autoReviewCanApprove = config.autoReviewCanApprove;
	} else if (existing?.autoReviewCanApprove !== undefined) {
		payload.autoReviewCanApprove = existing.autoReviewCanApprove;
	}
	if (config.autoReviewPromptTemplate !== undefined) {
		payload.autoReviewPromptTemplate = normalizePromptTemplate(
			config.autoReviewPromptTemplate,
			DEFAULT_AUTO_REVIEW_PROMPT_TEMPLATE,
		);
	} else if (existing?.autoReviewPromptTemplate) {
		payload.autoReviewPromptTemplate = normalizePromptTemplate(
			existing.autoReviewPromptTemplate,
			DEFAULT_AUTO_REVIEW_PROMPT_TEMPLATE,
		);
	}
	if (config.autoReviewRolloutMode !== undefined) {
		payload.autoReviewRolloutMode = normalizeAutoReviewRolloutMode(config.autoReviewRolloutMode);
	} else if (existing?.autoReviewRolloutMode) {
		payload.autoReviewRolloutMode = normalizeAutoReviewRolloutMode(existing.autoReviewRolloutMode);
	}

	await lockedFileSystem.writeJsonFileAtomic(configPath, payload, {
		lock: null,
	});
}

/**
 * What belongs in the project config file's `preview` key.
 *
 * `verbatim` exists because normalization is not always faithful: an unrecognized
 * `schemaVersion` normalizes to the *defaults* stub carrying that version, and a value
 * this build cannot parse normalizes to `null`, which the writer would encode by omitting
 * the key. Either one written back erases a profile the operator stored, from a save that
 * never mentioned previews, so the stored bytes are carried through untouched instead.
 */
type ProjectPreviewFileValue =
	| { kind: "absent" }
	| { kind: "normalized"; profile: RuntimePreviewProfile }
	| { kind: "verbatim"; value: unknown };

async function writeRuntimeProjectConfigFile(
	configPath: string | null,
	config: { shortcuts: RuntimeProjectShortcut[]; preview?: ProjectPreviewFileValue },
): Promise<void> {
	const normalizedShortcuts = normalizeShortcuts(config.shortcuts);
	const preview = config.preview ?? { kind: "absent" as const };
	if (!configPath) {
		if (normalizedShortcuts.length > 0) {
			throw new Error("Cannot save project shortcuts without a selected project.");
		}
		return;
	}
	if (normalizedShortcuts.length === 0 && preview.kind === "absent") {
		await rm(configPath, { force: true });
		try {
			await rm(dirname(configPath));
		} catch {
			// Ignore missing or non-empty project config directories.
		}
		return;
	}
	const payload: RuntimeProjectConfigFileShape = { shortcuts: normalizedShortcuts };
	if (preview.kind === "normalized") {
		payload.preview = preview.profile;
	} else if (preview.kind === "verbatim") {
		payload.preview = preview.value as RuntimePreviewProfile;
	}
	await lockedFileSystem.writeJsonFileAtomic(configPath, payload, {
		lock: null,
	});
}

/** True for a stored profile whose `schemaVersion` this build does not know. */
function hasUnrecognizedPreviewSchemaVersion(stored: unknown): boolean {
	const version = (stored as { schemaVersion?: unknown } | null)?.schemaVersion;
	return typeof version === "number" && Number.isInteger(version) && version !== PREVIEW_PROFILE_SCHEMA_VERSION;
}

/**
 * The project preview profile to carry through a save that did not mention it, as both the
 * state this build reports and the bytes it writes.
 *
 * Those differ on purpose. `null` means "no profile", which the writer encodes by omitting
 * the key, so a value that merely fails normalization must not collapse into it - an
 * unrelated save (shortcuts, agents, anything else that rewrites the project config file)
 * would silently delete a profile the operator stored. The same is true of an unrecognized
 * `schemaVersion`: `normalizePreviewProfile` returns the *defaults* stub with that version
 * so callers can report the mismatch, and writing that stub back would drop the stored
 * command, args, image and env (a downgrade, or a profile written by a newer build). The
 * stored object is therefore carried byte-for-byte whenever normalization would not be
 * faithful. Refusing to *launch* with such a profile stays correct because
 * `inspectPreviewProfile` reports it, and preserving beats erasing.
 */
async function readStoredPreviewProfileForPreservation(
	projectConfigPath: string | null,
): Promise<{ state: RuntimePreviewProfile | null; fileValue: ProjectPreviewFileValue }> {
	if (projectConfigPath === null) {
		return { state: null, fileValue: { kind: "absent" } };
	}
	const stored = (await readRuntimeConfigFile<RuntimeProjectConfigFileShape>(projectConfigPath))?.preview;
	if (stored === undefined || stored === null) {
		return { state: null, fileValue: { kind: "absent" } };
	}
	if (hasUnrecognizedPreviewSchemaVersion(stored)) {
		return { state: normalizePreviewProfile(stored), fileValue: { kind: "verbatim", value: stored } };
	}
	const normalized = normalizePreviewProfile(stored);
	if (normalized !== null) {
		return { state: normalized, fileValue: { kind: "normalized", profile: normalized } };
	}
	if (typeof stored === "object" && !Array.isArray(stored)) {
		return { state: null, fileValue: { kind: "verbatim", value: stored } };
	}
	return { state: null, fileValue: { kind: "absent" } };
}

interface RuntimeConfigFiles {
	globalConfigPath: string;
	projectConfigPath: string | null;
	globalConfig: RuntimeGlobalConfigFileShape | null;
	projectConfig: RuntimeProjectConfigFileShape | null;
}

async function readRuntimeConfigFiles(cwd: string | null): Promise<RuntimeConfigFiles> {
	const { globalConfigPath, projectConfigPath } = resolveRuntimeConfigPaths(cwd);
	return {
		globalConfigPath,
		projectConfigPath,
		globalConfig: await readRuntimeConfigFile<RuntimeGlobalConfigFileShape>(globalConfigPath),
		projectConfig: projectConfigPath
			? await readRuntimeConfigFile<RuntimeProjectConfigFileShape>(projectConfigPath)
			: null,
	};
}

async function loadRuntimeConfigLocked(cwd: string | null): Promise<RuntimeConfigState> {
	const configFiles = await readRuntimeConfigFiles(cwd);
	if (configFiles.globalConfig === null) {
		const autoSelectedAgentId = pickBestInstalledAgentId();
		if (autoSelectedAgentId) {
			await writeRuntimeGlobalConfigFile(configFiles.globalConfigPath, {
				selectedAgentId: autoSelectedAgentId,
			});
			configFiles.globalConfig = {
				selectedAgentId: autoSelectedAgentId,
			};
		}
	}
	return toRuntimeConfigState(configFiles);
}

function createRuntimeConfigStateFromValues(input: {
	globalConfigPath: string;
	projectConfigPath: string | null;
	selectedAgentId: RuntimeAgentId;
	selectedShortcutLabel: string | null;
	agentAutonomousModeEnabled: boolean;
	readyForReviewNotificationsEnabled: boolean;
	shortcuts: RuntimeProjectShortcut[];
	commitPromptTemplate: string;
	openPrPromptTemplate: string;
	/** PCR-2: conflict-repair template. */
	conflictPromptTemplate?: string;
	taskAgentSystemPrompt?: string;
	clineConcurrencyLimit?: number | null;
	contextBudget?: RuntimeContextBudgetSave | null;
	reviewPolicy?: RuntimeReviewPolicySave | null;
	verification?: RuntimeVerificationConfigSave | null;
	gitDeliveryPolicy?: RuntimeGitDeliveryPolicySave | null;
	taskDispatchPolicy?: RuntimeTaskDispatchPolicySave | null;
	previewProfile?: RuntimePreviewProfile | null;
	autoReviewHarnessId?: string | null;
	autoReviewMaxIterations?: number;
	autoReviewCanApprove?: boolean;
	autoReviewPromptTemplate?: string;
	autoReviewRolloutMode?: "off" | "dry-run" | "active";
}): RuntimeConfigState {
	return {
		globalConfigPath: input.globalConfigPath,
		projectConfigPath: input.projectConfigPath,
		selectedAgentId: normalizeAgentId(input.selectedAgentId),
		selectedShortcutLabel: normalizeShortcutLabel(input.selectedShortcutLabel),
		agentAutonomousModeEnabled: normalizeBoolean(
			input.agentAutonomousModeEnabled,
			DEFAULT_AGENT_AUTONOMOUS_MODE_ENABLED,
		),
		readyForReviewNotificationsEnabled: normalizeBoolean(
			input.readyForReviewNotificationsEnabled,
			DEFAULT_READY_FOR_REVIEW_NOTIFICATIONS_ENABLED,
		),
		shortcuts: normalizeShortcuts(input.shortcuts),
		commitPromptTemplate: normalizePromptTemplate(input.commitPromptTemplate, DEFAULT_COMMIT_PROMPT_TEMPLATE),
		openPrPromptTemplate: normalizePromptTemplate(input.openPrPromptTemplate, DEFAULT_OPEN_PR_PROMPT_TEMPLATE),
		conflictPromptTemplate: normalizePromptTemplate(input.conflictPromptTemplate, DEFAULT_CONFLICT_PROMPT_TEMPLATE),
		commitPromptTemplateDefault: DEFAULT_COMMIT_PROMPT_TEMPLATE,
		openPrPromptTemplateDefault: DEFAULT_OPEN_PR_PROMPT_TEMPLATE,
		conflictPromptTemplateDefault: DEFAULT_CONFLICT_PROMPT_TEMPLATE,
		taskAgentSystemPrompt: normalizeTaskAgentSystemPrompt(input.taskAgentSystemPrompt),
		clineConcurrencyLimit: normalizeClineConcurrencyLimit(input.clineConcurrencyLimit),
		contextBudget: normalizeContextBudget(input.contextBudget),
		reviewPolicy: normalizeReviewPolicy(input.reviewPolicy),
		verification: normalizeVerificationConfig(input.verification),
		gitDeliveryPolicy: normalizeGitDeliveryPolicy(input.gitDeliveryPolicy),
		taskDispatchPolicy: normalizeTaskDispatchPolicy(input.taskDispatchPolicy),
		previewProfile: input.previewProfile ?? null,
		autoReviewHarnessId: normalizeAutoReviewHarnessId(input.autoReviewHarnessId),
		autoReviewMaxIterations: normalizeAutoReviewMaxIterations(input.autoReviewMaxIterations),
		autoReviewCanApprove: normalizeBoolean(input.autoReviewCanApprove, DEFAULT_AUTO_REVIEW_CAN_APPROVE),
		autoReviewPromptTemplate: normalizePromptTemplate(
			input.autoReviewPromptTemplate,
			DEFAULT_AUTO_REVIEW_PROMPT_TEMPLATE,
		),
		autoReviewPromptTemplateDefault: DEFAULT_AUTO_REVIEW_PROMPT_TEMPLATE,
		autoReviewRolloutMode: normalizeAutoReviewRolloutMode(input.autoReviewRolloutMode),
	};
}

/**
 * B-2.9: reads only the context budget from the global runtime config without
 * the agent auto-selection side effects of loadGlobalRuntimeConfig, so it is
 * safe to call on hot paths (per-session launch config resolution).
 */
export async function readGlobalRuntimeContextBudget(): Promise<RuntimeContextBudget | undefined> {
	const globalConfig = await readRuntimeConfigFile<RuntimeGlobalConfigFileShape>(getRuntimeGlobalConfigPath());
	return normalizeContextBudget(globalConfig?.contextBudget);
}

/**
 * B-6: reads only the review policy from the global runtime config without the
 * agent auto-selection side effects of loadGlobalRuntimeConfig, so it is safe
 * to call on hot paths (per-task review session startup).
 */
export async function readGlobalRuntimeReviewPolicy(): Promise<RuntimeReviewPolicy | undefined> {
	const globalConfig = await readRuntimeConfigFile<RuntimeGlobalConfigFileShape>(getRuntimeGlobalConfigPath());
	return normalizeReviewPolicy(globalConfig?.reviewPolicy);
}

interface ProjectPreviewProfileCacheEntry {
	configPath: string;
	mtimeMs: number;
	size: number;
	profile: RuntimePreviewProfile | null;
}

let projectPreviewProfileCache: ProjectPreviewProfileCacheEntry | null = null;

/**
 * ER-01: read only this project's preview profile, without the agent
 * auto-selection side effects of loadRuntimeConfig, so a preview status poll is
 * safe on a hot path.
 *
 * The parsed profile is cached by the config file's path, mtime, and size: while
 * the file is unchanged the read performs no filesystem work and returns the
 * same object, which is what keeps repeated status reads allocation-free.
 */
export async function readProjectRuntimePreviewProfile(cwd: string): Promise<RuntimePreviewProfile | null> {
	const configPath = getRuntimeProjectConfigPath(cwd);
	const info = await stat(configPath).catch(() => null);
	if (projectPreviewProfileCache?.configPath === configPath) {
		if (
			info === null
				? projectPreviewProfileCache.mtimeMs === -1
				: info.mtimeMs === projectPreviewProfileCache.mtimeMs && info.size === projectPreviewProfileCache.size
		) {
			return projectPreviewProfileCache.profile;
		}
	}
	let profile: RuntimePreviewProfile | null = null;
	if (info) {
		const parsed = await readRuntimeConfigFile<RuntimeProjectConfigFileShape>(configPath);
		profile = normalizePreviewProfile(parsed?.preview);
	}
	projectPreviewProfileCache = { configPath, mtimeMs: info?.mtimeMs ?? -1, size: info?.size ?? -1, profile };
	return profile;
}

/** Test seam: drop the cached profile so the next read re-reads the file. */
export function clearProjectPreviewProfileCache(): void {
	projectPreviewProfileCache = null;
}

/**
 * B-7.1: reads only the verification gate from the global runtime config without the
 * agent auto-selection side effects of loadGlobalRuntimeConfig, so it is safe
 * to call on hot paths (per-task review session startup).
 */
export async function readGlobalRuntimeVerificationConfig(): Promise<RuntimeVerificationConfig | undefined> {
	const globalConfig = await readRuntimeConfigFile<RuntimeGlobalConfigFileShape>(getRuntimeGlobalConfigPath());
	return normalizeVerificationConfig(globalConfig?.verification);
}

export interface RuntimeGlobalAutoReviewSettings {
	autoReviewHarnessId: string | null;
	autoReviewMaxIterations: number;
	autoReviewCanApprove: boolean;
	autoReviewPromptTemplate: string;
	autoReviewRolloutMode: "off" | "dry-run" | "active";
}

/**
 * AUTOREV-03: reads only the global auto-review settings from the global
 * runtime config without the agent auto-selection side effects of
 * loadGlobalRuntimeConfig, so it is safe on PR-tracking hot paths.
 */
export async function readGlobalRuntimeAutoReviewSettings(): Promise<RuntimeGlobalAutoReviewSettings> {
	const globalConfig = await readRuntimeConfigFile<RuntimeGlobalConfigFileShape>(getRuntimeGlobalConfigPath());
	return {
		autoReviewHarnessId: normalizeAutoReviewHarnessId(globalConfig?.autoReviewHarnessId),
		autoReviewMaxIterations: normalizeAutoReviewMaxIterations(globalConfig?.autoReviewMaxIterations),
		autoReviewCanApprove: normalizeBoolean(globalConfig?.autoReviewCanApprove, DEFAULT_AUTO_REVIEW_CAN_APPROVE),
		autoReviewPromptTemplate: normalizePromptTemplate(
			globalConfig?.autoReviewPromptTemplate,
			DEFAULT_AUTO_REVIEW_PROMPT_TEMPLATE,
		),
		autoReviewRolloutMode: normalizeAutoReviewRolloutMode(globalConfig?.autoReviewRolloutMode),
	};
}

export function toGlobalRuntimeConfigState(current: RuntimeConfigState): RuntimeConfigState {
	return createRuntimeConfigStateFromValues({
		globalConfigPath: current.globalConfigPath,
		projectConfigPath: null,
		selectedAgentId: current.selectedAgentId,
		selectedShortcutLabel: current.selectedShortcutLabel,
		agentAutonomousModeEnabled: current.agentAutonomousModeEnabled,
		readyForReviewNotificationsEnabled: current.readyForReviewNotificationsEnabled,
		shortcuts: [],
		commitPromptTemplate: current.commitPromptTemplate,
		openPrPromptTemplate: current.openPrPromptTemplate,
		conflictPromptTemplate: current.conflictPromptTemplate,
		taskAgentSystemPrompt: current.taskAgentSystemPrompt,
		clineConcurrencyLimit: current.clineConcurrencyLimit,
		contextBudget: current.contextBudget,
		reviewPolicy: current.reviewPolicy,
		verification: current.verification,
		gitDeliveryPolicy: current.gitDeliveryPolicy,
		taskDispatchPolicy: current.taskDispatchPolicy,
		autoReviewHarnessId: current.autoReviewHarnessId,
		autoReviewMaxIterations: current.autoReviewMaxIterations,
		autoReviewCanApprove: current.autoReviewCanApprove,
		autoReviewPromptTemplate: current.autoReviewPromptTemplate,
		autoReviewRolloutMode: current.autoReviewRolloutMode,
	});
}

export async function loadRuntimeConfig(cwd: string): Promise<RuntimeConfigState> {
	const configFiles = await readRuntimeConfigFiles(cwd);
	if (configFiles.globalConfig !== null) {
		return toRuntimeConfigState(configFiles);
	}
	return await lockedFileSystem.withLocks(
		getRuntimeConfigLockRequests(cwd),
		async () => await loadRuntimeConfigLocked(cwd),
	);
}

export async function loadGlobalRuntimeConfig(): Promise<RuntimeConfigState> {
	const configFiles = await readRuntimeConfigFiles(null);
	if (configFiles.globalConfig !== null) {
		return toRuntimeConfigState(configFiles);
	}
	return await lockedFileSystem.withLocks(
		getRuntimeConfigLockRequests(null),
		async () => await loadRuntimeConfigLocked(null),
	);
}

export async function saveRuntimeConfig(
	cwd: string,
	config: {
		selectedAgentId: RuntimeAgentId;
		selectedShortcutLabel: string | null;
		agentAutonomousModeEnabled: boolean;
		readyForReviewNotificationsEnabled: boolean;
		shortcuts: RuntimeProjectShortcut[];
		commitPromptTemplate: string;
		openPrPromptTemplate: string;
		/** PCR-2: conflict-repair template (optional; omission follows the commit-template omission behavior). */
		conflictPromptTemplate?: string;
		/** Omission preserves the stored task-agent append text. */
		taskAgentSystemPrompt?: string;
		clineConcurrencyLimit?: number | null;
		contextBudget?: RuntimeContextBudgetSave | null;
		reviewPolicy?: RuntimeReviewPolicySave | null;
		verification?: RuntimeVerificationConfigSave | null;
		gitDeliveryPolicy?: RuntimeGitDeliveryPolicySave | null;
		/** ER-01: omission preserves the stored project preview profile as-is. */
		previewProfile?: RuntimePreviewProfile | null;
		autoReviewHarnessId?: string | null;
		autoReviewMaxIterations?: number;
		autoReviewCanApprove?: boolean;
		autoReviewPromptTemplate?: string;
		autoReviewRolloutMode?: "off" | "dry-run" | "active";
	},
): Promise<RuntimeConfigState> {
	validateClineConcurrencyLimit(config.clineConcurrencyLimit);
	validateContextBudget(config.contextBudget);
	validateReviewPolicy(config.reviewPolicy);
	validateVerificationConfig(config.verification);
	validateGitDeliveryPolicy(config.gitDeliveryPolicy);
	validateAutoReviewMaxIterations(config.autoReviewMaxIterations);
	const { globalConfigPath, projectConfigPath } = resolveRuntimeConfigPaths(cwd);
	return await lockedFileSystem.withLocks(getRuntimeConfigLockRequests(cwd), async () => {
		const taskAgentSystemPrompt =
			config.taskAgentSystemPrompt === undefined
				? normalizeTaskAgentSystemPrompt(
						(await readRuntimeConfigFile<RuntimeGlobalConfigFileShape>(globalConfigPath))?.taskAgentSystemPrompt,
					)
				: normalizeTaskAgentSystemPrompt(config.taskAgentSystemPrompt);
		await writeRuntimeGlobalConfigFile(globalConfigPath, {
			selectedAgentId: config.selectedAgentId,
			selectedShortcutLabel: config.selectedShortcutLabel,
			agentAutonomousModeEnabled: config.agentAutonomousModeEnabled,
			readyForReviewNotificationsEnabled: config.readyForReviewNotificationsEnabled,
			commitPromptTemplate: config.commitPromptTemplate,
			openPrPromptTemplate: config.openPrPromptTemplate,
			conflictPromptTemplate: config.conflictPromptTemplate,
			taskAgentSystemPrompt,
			clineConcurrencyLimit: config.clineConcurrencyLimit,
			contextBudget: config.contextBudget,
			reviewPolicy: config.reviewPolicy,
			verification: config.verification,
			gitDeliveryPolicy: config.gitDeliveryPolicy,
			autoReviewHarnessId: config.autoReviewHarnessId,
			autoReviewMaxIterations: config.autoReviewMaxIterations,
			autoReviewCanApprove: config.autoReviewCanApprove,
			autoReviewPromptTemplate: config.autoReviewPromptTemplate,
			autoReviewRolloutMode: config.autoReviewRolloutMode,
		});
		const preservedStored =
			config.previewProfile === undefined ? await readStoredPreviewProfileForPreservation(projectConfigPath) : null;
		const preservedPreviewProfile = preservedStored ? preservedStored.state : config.previewProfile;
		const previewFileValue: ProjectPreviewFileValue = preservedStored
			? preservedStored.fileValue
			: config.previewProfile
				? { kind: "normalized", profile: config.previewProfile }
				: { kind: "absent" };
		await writeRuntimeProjectConfigFile(projectConfigPath, {
			shortcuts: config.shortcuts,
			preview: previewFileValue,
		});
		return createRuntimeConfigStateFromValues({
			globalConfigPath,
			projectConfigPath,
			previewProfile: preservedPreviewProfile ?? null,
			selectedAgentId: config.selectedAgentId,
			selectedShortcutLabel: config.selectedShortcutLabel,
			agentAutonomousModeEnabled: config.agentAutonomousModeEnabled,
			readyForReviewNotificationsEnabled: config.readyForReviewNotificationsEnabled,
			shortcuts: config.shortcuts,
			commitPromptTemplate: config.commitPromptTemplate,
			openPrPromptTemplate: config.openPrPromptTemplate,
			clineConcurrencyLimit: config.clineConcurrencyLimit,
			contextBudget: config.contextBudget,
			reviewPolicy: config.reviewPolicy,
			verification: config.verification,
			gitDeliveryPolicy: config.gitDeliveryPolicy,
			conflictPromptTemplate: config.conflictPromptTemplate,
			taskAgentSystemPrompt,
			autoReviewHarnessId: config.autoReviewHarnessId,
			autoReviewMaxIterations: config.autoReviewMaxIterations,
			autoReviewCanApprove: config.autoReviewCanApprove,
			autoReviewPromptTemplate: config.autoReviewPromptTemplate,
			autoReviewRolloutMode: config.autoReviewRolloutMode,
		});
	});
}

export async function updateRuntimeConfig(cwd: string, updates: RuntimeConfigUpdateInput): Promise<RuntimeConfigState> {
	validateClineConcurrencyLimit(updates.clineConcurrencyLimit);
	validateContextBudget(updates.contextBudget);
	validateReviewPolicy(updates.reviewPolicy);
	validateVerificationConfig(updates.verification);
	validateGitDeliveryPolicy(updates.gitDeliveryPolicy);
	validateTaskDispatchPolicy(updates.taskDispatchPolicy);
	validateAutoReviewMaxIterations(updates.autoReviewMaxIterations);
	const { globalConfigPath, projectConfigPath } = resolveRuntimeConfigPaths(cwd);
	return await lockedFileSystem.withLocks(getRuntimeConfigLockRequests(cwd), async () => {
		const current = await loadRuntimeConfigLocked(cwd);
		if (projectConfigPath === null && normalizeShortcuts(updates.shortcuts).length > 0) {
			throw new Error("Cannot save project shortcuts without a selected project.");
		}
		const mergedContextBudget = mergeContextBudgetUpdates(current.contextBudget, updates.contextBudget);
		const mergedReviewPolicy = mergeReviewPolicyUpdates(current.reviewPolicy, updates.reviewPolicy);
		const mergedVerification = mergeVerificationUpdates(current.verification, updates.verification);
		const mergedGitDeliveryPolicy = mergeGitDeliveryPolicyUpdates(
			current.gitDeliveryPolicy,
			updates.gitDeliveryPolicy,
		);
		const mergedTaskDispatchPolicy = mergeTaskDispatchPolicyUpdates(
			current.taskDispatchPolicy,
			updates.taskDispatchPolicy,
		);
		// An update that does not mention the preview profile must carry the *stored* value
		// through, including one this build cannot normalize. `current.previewProfile` is
		// null for such a value, and null tells the writer to omit the key - so saving
		// shortcuts, or any unrelated field, silently deleted a preview profile the operator
		// stored by hand or on an older build.
		const preservedStored =
			updates.previewProfile === undefined ? await readStoredPreviewProfileForPreservation(projectConfigPath) : null;
		const preservedPreviewProfile = preservedStored ? preservedStored.state : current.previewProfile;
		const mergedPreviewProfile = mergePreviewProfileUpdates(preservedPreviewProfile, updates.previewProfile);
		if (projectConfigPath === null && updates.previewProfile !== undefined && updates.previewProfile !== null) {
			throw new Error("Cannot save a project preview profile without a selected project.");
		}
		const nextConfig = {
			selectedAgentId: updates.selectedAgentId ?? current.selectedAgentId,
			selectedShortcutLabel:
				updates.selectedShortcutLabel === undefined ? current.selectedShortcutLabel : updates.selectedShortcutLabel,
			agentAutonomousModeEnabled: updates.agentAutonomousModeEnabled ?? current.agentAutonomousModeEnabled,
			readyForReviewNotificationsEnabled:
				updates.readyForReviewNotificationsEnabled ?? current.readyForReviewNotificationsEnabled,
			shortcuts: projectConfigPath ? (updates.shortcuts ?? current.shortcuts) : current.shortcuts,
			commitPromptTemplate: updates.commitPromptTemplate ?? current.commitPromptTemplate,
			openPrPromptTemplate: updates.openPrPromptTemplate ?? current.openPrPromptTemplate,
			conflictPromptTemplate: updates.conflictPromptTemplate ?? current.conflictPromptTemplate,
			taskAgentSystemPrompt:
				updates.taskAgentSystemPrompt === undefined
					? current.taskAgentSystemPrompt
					: normalizeTaskAgentSystemPrompt(updates.taskAgentSystemPrompt),
			clineConcurrencyLimit:
				updates.clineConcurrencyLimit === undefined ? current.clineConcurrencyLimit : updates.clineConcurrencyLimit,
			contextBudget: mergedContextBudget === undefined ? current.contextBudget : mergedContextBudget,
			reviewPolicy: mergedReviewPolicy === undefined ? current.reviewPolicy : mergedReviewPolicy,
			verification: mergedVerification === undefined ? current.verification : mergedVerification,
			gitDeliveryPolicy: mergedGitDeliveryPolicy === undefined ? current.gitDeliveryPolicy : mergedGitDeliveryPolicy,
			taskDispatchPolicy:
				mergedTaskDispatchPolicy === undefined ? current.taskDispatchPolicy : mergedTaskDispatchPolicy,
			previewProfile: mergedPreviewProfile ?? null,
			autoReviewHarnessId:
				updates.autoReviewHarnessId === undefined ? current.autoReviewHarnessId : updates.autoReviewHarnessId,
			autoReviewMaxIterations:
				updates.autoReviewMaxIterations === undefined
					? current.autoReviewMaxIterations
					: normalizeAutoReviewMaxIterations(updates.autoReviewMaxIterations),
			autoReviewCanApprove:
				updates.autoReviewCanApprove === undefined ? current.autoReviewCanApprove : updates.autoReviewCanApprove,
			autoReviewPromptTemplate:
				updates.autoReviewPromptTemplate === undefined
					? current.autoReviewPromptTemplate
					: normalizePromptTemplate(updates.autoReviewPromptTemplate, DEFAULT_AUTO_REVIEW_PROMPT_TEMPLATE),
			autoReviewRolloutMode:
				updates.autoReviewRolloutMode === undefined
					? current.autoReviewRolloutMode
					: normalizeAutoReviewRolloutMode(updates.autoReviewRolloutMode),
		};
		validateTaskDispatchRequiresDelivery(updates, nextConfig);

		const hasChanges =
			nextConfig.selectedAgentId !== current.selectedAgentId ||
			nextConfig.selectedShortcutLabel !== current.selectedShortcutLabel ||
			nextConfig.agentAutonomousModeEnabled !== current.agentAutonomousModeEnabled ||
			nextConfig.readyForReviewNotificationsEnabled !== current.readyForReviewNotificationsEnabled ||
			nextConfig.commitPromptTemplate !== current.commitPromptTemplate ||
			nextConfig.openPrPromptTemplate !== current.openPrPromptTemplate ||
			nextConfig.conflictPromptTemplate !== current.conflictPromptTemplate ||
			nextConfig.taskAgentSystemPrompt !== current.taskAgentSystemPrompt ||
			!areRuntimeProjectShortcutsEqual(nextConfig.shortcuts, current.shortcuts) ||
			(nextConfig.clineConcurrencyLimit ?? null) !== (current.clineConcurrencyLimit ?? null) ||
			!areRuntimeContextBudgetsEqual(nextConfig.contextBudget, current.contextBudget) ||
			!areRuntimeReviewPoliciesEqual(nextConfig.reviewPolicy, current.reviewPolicy) ||
			!areRuntimeVerificationConfigsEqual(nextConfig.verification, current.verification) ||
			!areRuntimeGitDeliveryPoliciesEqual(nextConfig.gitDeliveryPolicy, current.gitDeliveryPolicy) ||
			!areRuntimeTaskDispatchPoliciesEqual(nextConfig.taskDispatchPolicy, current.taskDispatchPolicy) ||
			!areRuntimePreviewProfilesEqual(nextConfig.previewProfile, current.previewProfile) ||
			nextConfig.autoReviewHarnessId !== current.autoReviewHarnessId ||
			nextConfig.autoReviewMaxIterations !== current.autoReviewMaxIterations ||
			nextConfig.autoReviewCanApprove !== current.autoReviewCanApprove ||
			nextConfig.autoReviewPromptTemplate !== current.autoReviewPromptTemplate ||
			nextConfig.autoReviewRolloutMode !== current.autoReviewRolloutMode;

		if (!hasChanges) {
			return current;
		}

		await writeRuntimeGlobalConfigFile(globalConfigPath, {
			selectedAgentId: nextConfig.selectedAgentId,
			selectedShortcutLabel: nextConfig.selectedShortcutLabel,
			agentAutonomousModeEnabled: nextConfig.agentAutonomousModeEnabled,
			readyForReviewNotificationsEnabled: nextConfig.readyForReviewNotificationsEnabled,
			commitPromptTemplate: nextConfig.commitPromptTemplate,
			openPrPromptTemplate: nextConfig.openPrPromptTemplate,
			conflictPromptTemplate: nextConfig.conflictPromptTemplate,
			taskAgentSystemPrompt: nextConfig.taskAgentSystemPrompt,
			clineConcurrencyLimit: updates.clineConcurrencyLimit,
			contextBudget: updates.contextBudget === undefined ? undefined : mergedContextBudget,
			reviewPolicy: updates.reviewPolicy === undefined ? undefined : mergedReviewPolicy,
			verification: updates.verification === undefined ? undefined : mergedVerification,
			gitDeliveryPolicy: updates.gitDeliveryPolicy === undefined ? undefined : mergedGitDeliveryPolicy,
			taskDispatchPolicy: updates.taskDispatchPolicy === undefined ? undefined : mergedTaskDispatchPolicy,
			autoReviewHarnessId: updates.autoReviewHarnessId,
			autoReviewMaxIterations: updates.autoReviewMaxIterations,
			autoReviewCanApprove: updates.autoReviewCanApprove,
			autoReviewPromptTemplate: updates.autoReviewPromptTemplate,
			autoReviewRolloutMode: updates.autoReviewRolloutMode,
		});
		// An omitted update keeps the stored bytes when this build could not normalize them
		// faithfully; see `readStoredPreviewProfileForPreservation`.
		const previewFileValue: ProjectPreviewFileValue =
			updates.previewProfile === undefined && preservedStored?.fileValue.kind === "verbatim"
				? { kind: "verbatim", value: preservedStored.fileValue.value }
				: mergedPreviewProfile
					? { kind: "normalized", profile: mergedPreviewProfile }
					: { kind: "absent" };
		await writeRuntimeProjectConfigFile(projectConfigPath, {
			shortcuts: nextConfig.shortcuts,
			preview: previewFileValue,
		});
		return createRuntimeConfigStateFromValues({
			globalConfigPath,
			projectConfigPath,
			selectedAgentId: nextConfig.selectedAgentId,
			selectedShortcutLabel: nextConfig.selectedShortcutLabel,
			agentAutonomousModeEnabled: nextConfig.agentAutonomousModeEnabled,
			readyForReviewNotificationsEnabled: nextConfig.readyForReviewNotificationsEnabled,
			shortcuts: nextConfig.shortcuts,
			commitPromptTemplate: nextConfig.commitPromptTemplate,
			openPrPromptTemplate: nextConfig.openPrPromptTemplate,
			conflictPromptTemplate: nextConfig.conflictPromptTemplate,
			taskAgentSystemPrompt: nextConfig.taskAgentSystemPrompt,
			clineConcurrencyLimit: nextConfig.clineConcurrencyLimit,
			contextBudget: nextConfig.contextBudget,
			reviewPolicy: nextConfig.reviewPolicy,
			verification: nextConfig.verification,
			gitDeliveryPolicy: nextConfig.gitDeliveryPolicy,
			taskDispatchPolicy: nextConfig.taskDispatchPolicy,
			previewProfile: nextConfig.previewProfile ?? null,
			autoReviewHarnessId: nextConfig.autoReviewHarnessId,
			autoReviewMaxIterations: nextConfig.autoReviewMaxIterations,
			autoReviewCanApprove: nextConfig.autoReviewCanApprove,
			autoReviewPromptTemplate: nextConfig.autoReviewPromptTemplate,
			autoReviewRolloutMode: nextConfig.autoReviewRolloutMode,
		});
	});
}

export async function updateGlobalRuntimeConfig(
	current: RuntimeConfigState,
	updates: RuntimeConfigUpdateInput,
): Promise<RuntimeConfigState> {
	validateClineConcurrencyLimit(updates.clineConcurrencyLimit);
	validateContextBudget(updates.contextBudget);
	validateReviewPolicy(updates.reviewPolicy);
	validateVerificationConfig(updates.verification);
	validateGitDeliveryPolicy(updates.gitDeliveryPolicy);
	validateTaskDispatchPolicy(updates.taskDispatchPolicy);
	validateAutoReviewMaxIterations(updates.autoReviewMaxIterations);
	const globalConfigPath = getRuntimeGlobalConfigPath();
	return await lockedFileSystem.withLocks(
		[
			{
				path: globalConfigPath,
				type: "file",
			},
		],
		async () => {
			const mergedContextBudget = mergeContextBudgetUpdates(current.contextBudget, updates.contextBudget);
			const mergedReviewPolicy = mergeReviewPolicyUpdates(current.reviewPolicy, updates.reviewPolicy);
			const mergedVerification = mergeVerificationUpdates(current.verification, updates.verification);
			const mergedGitDeliveryPolicy = mergeGitDeliveryPolicyUpdates(
				current.gitDeliveryPolicy,
				updates.gitDeliveryPolicy,
			);
			const mergedTaskDispatchPolicy = mergeTaskDispatchPolicyUpdates(
				current.taskDispatchPolicy,
				updates.taskDispatchPolicy,
			);
			const nextConfig = {
				selectedAgentId: updates.selectedAgentId ?? current.selectedAgentId,
				selectedShortcutLabel:
					updates.selectedShortcutLabel === undefined
						? current.selectedShortcutLabel
						: updates.selectedShortcutLabel,
				agentAutonomousModeEnabled: updates.agentAutonomousModeEnabled ?? current.agentAutonomousModeEnabled,
				readyForReviewNotificationsEnabled:
					updates.readyForReviewNotificationsEnabled ?? current.readyForReviewNotificationsEnabled,
				shortcuts: current.shortcuts,
				commitPromptTemplate: updates.commitPromptTemplate ?? current.commitPromptTemplate,
				openPrPromptTemplate: updates.openPrPromptTemplate ?? current.openPrPromptTemplate,
				conflictPromptTemplate: updates.conflictPromptTemplate ?? current.conflictPromptTemplate,
				taskAgentSystemPrompt:
					updates.taskAgentSystemPrompt === undefined
						? current.taskAgentSystemPrompt
						: normalizeTaskAgentSystemPrompt(updates.taskAgentSystemPrompt),
				clineConcurrencyLimit:
					updates.clineConcurrencyLimit === undefined
						? current.clineConcurrencyLimit
						: updates.clineConcurrencyLimit,
				contextBudget: mergedContextBudget === undefined ? current.contextBudget : mergedContextBudget,
				reviewPolicy: mergedReviewPolicy === undefined ? current.reviewPolicy : mergedReviewPolicy,
				verification: mergedVerification === undefined ? current.verification : mergedVerification,
				gitDeliveryPolicy:
					mergedGitDeliveryPolicy === undefined ? current.gitDeliveryPolicy : mergedGitDeliveryPolicy,
				taskDispatchPolicy:
					mergedTaskDispatchPolicy === undefined ? current.taskDispatchPolicy : mergedTaskDispatchPolicy,
				autoReviewHarnessId:
					updates.autoReviewHarnessId === undefined ? current.autoReviewHarnessId : updates.autoReviewHarnessId,
				autoReviewMaxIterations:
					updates.autoReviewMaxIterations === undefined
						? current.autoReviewMaxIterations
						: normalizeAutoReviewMaxIterations(updates.autoReviewMaxIterations),
				autoReviewCanApprove:
					updates.autoReviewCanApprove === undefined ? current.autoReviewCanApprove : updates.autoReviewCanApprove,
				autoReviewPromptTemplate:
					updates.autoReviewPromptTemplate === undefined
						? current.autoReviewPromptTemplate
						: normalizePromptTemplate(updates.autoReviewPromptTemplate, DEFAULT_AUTO_REVIEW_PROMPT_TEMPLATE),
				autoReviewRolloutMode:
					updates.autoReviewRolloutMode === undefined
						? current.autoReviewRolloutMode
						: normalizeAutoReviewRolloutMode(updates.autoReviewRolloutMode),
			};
			validateTaskDispatchRequiresDelivery(updates, nextConfig);

			const hasChanges =
				nextConfig.selectedAgentId !== current.selectedAgentId ||
				nextConfig.selectedShortcutLabel !== current.selectedShortcutLabel ||
				nextConfig.agentAutonomousModeEnabled !== current.agentAutonomousModeEnabled ||
				nextConfig.readyForReviewNotificationsEnabled !== current.readyForReviewNotificationsEnabled ||
				nextConfig.commitPromptTemplate !== current.commitPromptTemplate ||
				nextConfig.openPrPromptTemplate !== current.openPrPromptTemplate ||
				nextConfig.conflictPromptTemplate !== current.conflictPromptTemplate ||
				nextConfig.taskAgentSystemPrompt !== current.taskAgentSystemPrompt ||
				(nextConfig.clineConcurrencyLimit ?? null) !== (current.clineConcurrencyLimit ?? null) ||
				!areRuntimeContextBudgetsEqual(nextConfig.contextBudget, current.contextBudget) ||
				!areRuntimeReviewPoliciesEqual(nextConfig.reviewPolicy, current.reviewPolicy) ||
				!areRuntimeVerificationConfigsEqual(nextConfig.verification, current.verification) ||
				!areRuntimeGitDeliveryPoliciesEqual(nextConfig.gitDeliveryPolicy, current.gitDeliveryPolicy) ||
				!areRuntimeTaskDispatchPoliciesEqual(nextConfig.taskDispatchPolicy, current.taskDispatchPolicy) ||
				nextConfig.autoReviewHarnessId !== current.autoReviewHarnessId ||
				nextConfig.autoReviewMaxIterations !== current.autoReviewMaxIterations ||
				nextConfig.autoReviewCanApprove !== current.autoReviewCanApprove ||
				nextConfig.autoReviewPromptTemplate !== current.autoReviewPromptTemplate ||
				nextConfig.autoReviewRolloutMode !== current.autoReviewRolloutMode;

			if (!hasChanges) {
				return current;
			}

			await writeRuntimeGlobalConfigFile(globalConfigPath, {
				selectedAgentId: nextConfig.selectedAgentId,
				selectedShortcutLabel: nextConfig.selectedShortcutLabel,
				agentAutonomousModeEnabled: nextConfig.agentAutonomousModeEnabled,
				readyForReviewNotificationsEnabled: nextConfig.readyForReviewNotificationsEnabled,
				commitPromptTemplate: nextConfig.commitPromptTemplate,
				openPrPromptTemplate: nextConfig.openPrPromptTemplate,
				conflictPromptTemplate: nextConfig.conflictPromptTemplate,
				taskAgentSystemPrompt: nextConfig.taskAgentSystemPrompt,
				clineConcurrencyLimit: updates.clineConcurrencyLimit,
				contextBudget: updates.contextBudget === undefined ? undefined : mergedContextBudget,
				reviewPolicy: updates.reviewPolicy === undefined ? undefined : mergedReviewPolicy,
				verification: updates.verification === undefined ? undefined : mergedVerification,
				gitDeliveryPolicy: updates.gitDeliveryPolicy === undefined ? undefined : mergedGitDeliveryPolicy,
				taskDispatchPolicy: updates.taskDispatchPolicy === undefined ? undefined : mergedTaskDispatchPolicy,
				autoReviewHarnessId: updates.autoReviewHarnessId,
				autoReviewMaxIterations: updates.autoReviewMaxIterations,
				autoReviewCanApprove: updates.autoReviewCanApprove,
				autoReviewPromptTemplate: updates.autoReviewPromptTemplate,
				autoReviewRolloutMode: updates.autoReviewRolloutMode,
			});

			return createRuntimeConfigStateFromValues({
				globalConfigPath,
				projectConfigPath: current.projectConfigPath,
				// ER-01: the preview profile is project-scoped, so a global update
				// carries it through unchanged and never writes the project file.
				previewProfile: current.previewProfile ?? null,
				selectedAgentId: nextConfig.selectedAgentId,
				selectedShortcutLabel: nextConfig.selectedShortcutLabel,
				agentAutonomousModeEnabled: nextConfig.agentAutonomousModeEnabled,
				readyForReviewNotificationsEnabled: nextConfig.readyForReviewNotificationsEnabled,
				shortcuts: nextConfig.shortcuts,
				commitPromptTemplate: nextConfig.commitPromptTemplate,
				openPrPromptTemplate: nextConfig.openPrPromptTemplate,
				conflictPromptTemplate: nextConfig.conflictPromptTemplate,
				taskAgentSystemPrompt: nextConfig.taskAgentSystemPrompt,
				clineConcurrencyLimit: nextConfig.clineConcurrencyLimit,
				contextBudget: nextConfig.contextBudget,
				reviewPolicy: nextConfig.reviewPolicy,
				verification: nextConfig.verification,
				gitDeliveryPolicy: nextConfig.gitDeliveryPolicy,
				taskDispatchPolicy: nextConfig.taskDispatchPolicy,
				autoReviewHarnessId: nextConfig.autoReviewHarnessId,
				autoReviewMaxIterations: nextConfig.autoReviewMaxIterations,
				autoReviewCanApprove: nextConfig.autoReviewCanApprove,
				autoReviewPromptTemplate: nextConfig.autoReviewPromptTemplate,
				autoReviewRolloutMode: nextConfig.autoReviewRolloutMode,
			});
		},
	);
}
