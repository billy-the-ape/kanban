import type { RuntimeConfigState } from "../config/runtime-config";
import {
	formatMissingAgentInstallError,
	getRuntimeAgentCapabilities,
	getRuntimeAgentModelConfiguration,
} from "../core/agent-capabilities";
import { getRuntimeLaunchSupportedAgentCatalog, RUNTIME_AGENT_CATALOG } from "../core/agent-catalog";
import type {
	RuntimeAgentDefinition,
	RuntimeAgentId,
	RuntimeClineProviderSettings,
	RuntimeConfigResponse,
	RuntimeEffectiveContextWindow,
	RuntimeReliableCompletionStatus,
} from "../core/api-contract";
import { getRuntimeReviewHarnessCatalog } from "../core/review-harness-catalog";
import { isBinaryAvailableOnPath } from "./command-discovery";

export interface ResolvedAgentCommand {
	agentId: RuntimeAgentId;
	label: string;
	command: string;
	binary: string;
	args: string[];
}

function getDefaultArgs(agentId: RuntimeAgentId): string[] {
	const entry = RUNTIME_AGENT_CATALOG.find((candidate) => candidate.id === agentId);
	if (!entry) {
		return [];
	}
	return [...entry.baseArgs];
}

function quoteForDisplay(part: string): string {
	if (/^[A-Za-z0-9_./:@%+=,-]+$/.test(part)) {
		return part;
	}
	return JSON.stringify(part);
}

function joinCommand(binary: string, args: string[]): string {
	if (args.length === 0) {
		return binary;
	}
	return [binary, ...args.map(quoteForDisplay)].join(" ");
}

function parseBooleanEnvValue(value: string | undefined): boolean {
	const normalized = value?.trim().toLowerCase();
	return normalized === "1" || normalized === "true" || normalized === "yes" || normalized === "on";
}

function isRuntimeDebugModeEnabled(): boolean {
	const debugModeValue = process.env.KANBAN_DEBUG_MODE ?? process.env.DEBUG_MODE ?? process.env.debug_mode;
	return parseBooleanEnvValue(debugModeValue);
}

export function detectInstalledCommands(): string[] {
	const candidates = [...RUNTIME_AGENT_CATALOG.map((entry) => entry.binary), "npx"];
	const detected: string[] = [];

	for (const candidate of candidates) {
		if (isBinaryAvailableOnPath(candidate)) {
			detected.push(candidate);
		}
	}

	return detected;
}

function getCuratedDefinitions(runtimeConfig: RuntimeConfigState, detected: string[]): RuntimeAgentDefinition[] {
	const detectedSet = new Set(detected);
	return getRuntimeLaunchSupportedAgentCatalog().map((entry) => {
		const defaultArgs = getDefaultArgs(entry.id);
		const command = joinCommand(entry.binary, defaultArgs);
		const isInstalled = entry.id === "cline" ? true : detectedSet.has(entry.binary);
		return {
			id: entry.id,
			label: entry.label,
			binary: entry.binary,
			command,
			defaultArgs,
			installed: isInstalled,
			configured: runtimeConfig.selectedAgentId === entry.id,
			// AA-S1: the UI reads these instead of branching on agent ids, so an
			// unsupported operation is visibly unavailable instead of silently
			// falling through to Cline behaviour.
			capabilities: getRuntimeAgentCapabilities(entry.id),
			modelConfiguration: getRuntimeAgentModelConfiguration(entry.id),
			installUrl: entry.installUrl,
		};
	});
}

export function resolveAgentCommand(runtimeConfig: RuntimeConfigState): ResolvedAgentCommand | null {
	const selected = getRuntimeLaunchSupportedAgentCatalog().find((entry) => entry.id === runtimeConfig.selectedAgentId);
	if (!selected) {
		return null;
	}
	const defaultArgs = getDefaultArgs(selected.id);
	const command = joinCommand(selected.binary, defaultArgs);
	if (isBinaryAvailableOnPath(selected.binary)) {
		return {
			agentId: selected.id,
			label: selected.label,
			command,
			binary: selected.binary,
			args: defaultArgs,
		};
	}
	return null;
}

/**
 * Why the selected CLI agent cannot be launched, or null when it can be (or
 * nothing is selected). A binary that is simply not installed is answered with
 * that agent's own install guidance instead of the generic "nothing is
 * configured" hint, so a card that selected a CLI the machine never installed
 * fails early with the fix. Cline is exempt: it runs through the native SDK
 * session rather than a CLI on PATH, exactly like the curated catalog's
 * installed flag.
 */
export function describeUnrunnableAgent(runtimeConfig: RuntimeConfigState): string | null {
	const selected = getRuntimeLaunchSupportedAgentCatalog().find((entry) => entry.id === runtimeConfig.selectedAgentId);
	if (!selected || selected.id === "cline" || isBinaryAvailableOnPath(selected.binary)) {
		return null;
	}
	return formatMissingAgentInstallError(selected.id);
}

/**
 * B-10.6: derive the reliable-completion pipeline status from the underlying
 * policies so file edits and the settings toggle can never disagree.
 * `enabled` is true only when every gate is on: required review, required
 * checks (an "off" gate or an empty check list both count as not required),
 * required push, and enabled dispatch.
 */
export function deriveReliableCompletionStatus(runtimeConfig: RuntimeConfigState): RuntimeReliableCompletionStatus {
	const reviewRequired = runtimeConfig.reviewPolicy?.enabled === "required";
	const checksRequired =
		runtimeConfig.verification?.enabled === "required" && (runtimeConfig.verification?.checks.length ?? 0) > 0;
	const pushRequired =
		runtimeConfig.gitDeliveryPolicy?.enabled === true && runtimeConfig.gitDeliveryPolicy?.pushRequired === true;
	const dispatchEnabled = runtimeConfig.taskDispatchPolicy?.enabled === true;
	return {
		enabled: reviewRequired && checksRequired && pushRequired && dispatchEnabled,
		reviewRequired,
		checksRequired,
		pushRequired,
		dispatchEnabled,
		workerLimit: runtimeConfig.taskDispatchPolicy?.workerLimit ?? 1,
	};
}

export function buildRuntimeConfigResponse(
	runtimeConfig: RuntimeConfigState,
	clineProviderSettings: RuntimeClineProviderSettings,
	// B-2.9: the effective context window is computed by the caller (it needs
	// the provider service for the metadata tier); null when no provider is
	// selected and no context budget override is set.
	extra: { effectiveContextWindow?: RuntimeEffectiveContextWindow | null } = {},
): RuntimeConfigResponse {
	const detectedCommands = detectInstalledCommands();
	const agents = getCuratedDefinitions(runtimeConfig, detectedCommands);
	const resolved = resolveAgentCommand(runtimeConfig);
	const effectiveCommand = resolved ? joinCommand(resolved.binary, resolved.args) : null;

	return {
		selectedAgentId: runtimeConfig.selectedAgentId,
		selectedShortcutLabel: runtimeConfig.selectedShortcutLabel,
		agentAutonomousModeEnabled: runtimeConfig.agentAutonomousModeEnabled,
		debugModeEnabled: isRuntimeDebugModeEnabled(),
		effectiveCommand,
		globalConfigPath: runtimeConfig.globalConfigPath,
		projectConfigPath: runtimeConfig.projectConfigPath,
		readyForReviewNotificationsEnabled: runtimeConfig.readyForReviewNotificationsEnabled,
		detectedCommands,
		agents,
		shortcuts: runtimeConfig.shortcuts,
		clineProviderSettings,
		commitPromptTemplate: runtimeConfig.commitPromptTemplate,
		openPrPromptTemplate: runtimeConfig.openPrPromptTemplate,
		commitPromptTemplateDefault: runtimeConfig.commitPromptTemplateDefault,
		openPrPromptTemplateDefault: runtimeConfig.openPrPromptTemplateDefault,
		// PCR-2: the conflict-repair template is server-rendered, but the
		// settings dialog edits it like the other two.
		conflictPromptTemplate: runtimeConfig.conflictPromptTemplate,
		conflictPromptTemplateDefault: runtimeConfig.conflictPromptTemplateDefault,
		taskAgentSystemPrompt: runtimeConfig.taskAgentSystemPrompt,
		clineConcurrencyLimit: runtimeConfig.clineConcurrencyLimit ?? null,
		contextBudget: runtimeConfig.contextBudget ?? null,
		reviewPolicy: runtimeConfig.reviewPolicy ?? null,
		verification: runtimeConfig.verification ?? null,
		gitDeliveryPolicy: runtimeConfig.gitDeliveryPolicy ?? null,
		taskDispatchPolicy: runtimeConfig.taskDispatchPolicy ?? null,
		reliableCompletion: deriveReliableCompletionStatus(runtimeConfig),
		effectiveContextWindow: extra.effectiveContextWindow ?? null,
		// AUTOREV-01: auto-review global settings and reviewer catalog.
		autoReviewHarnessId: runtimeConfig.autoReviewHarnessId,
		autoReviewMaxIterations: runtimeConfig.autoReviewMaxIterations,
		autoReviewCanApprove: runtimeConfig.autoReviewCanApprove,
		autoReviewPromptTemplate: runtimeConfig.autoReviewPromptTemplate,
		autoReviewPromptTemplateDefault: runtimeConfig.autoReviewPromptTemplateDefault,
		autoReviewRolloutMode: runtimeConfig.autoReviewRolloutMode,
		reviewHarnessCatalog: getRuntimeReviewHarnessCatalog(),
	};
}
