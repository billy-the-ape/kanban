// Settings dialog composition for Kanban.
// Generic app settings live here, while Cline-specific provider state and
// side effects should stay in use-runtime-settings-cline-controller.ts.
import * as RadixCheckbox from "@radix-ui/react-checkbox";
import * as RadixPopover from "@radix-ui/react-popover";
import * as RadixSelect from "@radix-ui/react-select";
import * as RadixSwitch from "@radix-ui/react-switch";
import { getRuntimeAgentCatalogEntry, getRuntimeLaunchSupportedAgentCatalog } from "@runtime-agent-catalog";
import { areRuntimeProjectShortcutsEqual } from "@runtime-shortcuts";
import {
	Bell,
	Bot,
	Check,
	ChevronDown,
	Circle,
	CircleDot,
	ExternalLink,
	FolderOpen,
	GitCommit,
	Globe,
	Palette,
	Plus,
	Settings,
	SlidersHorizontal,
	X,
} from "lucide-react";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { AccountOrganizationSection } from "@/components/shared/account-organization-section";
import { ClineSetupSection } from "@/components/shared/cline-setup-section";
import { KanbaniMcpSettings } from "@/components/shared/kanbani-mcp-settings";
import { PreviewProfileSettings } from "@/components/shared/preview-profile-settings";
import {
	getRuntimeShortcutIconComponent,
	getRuntimeShortcutPickerOption,
	RUNTIME_SHORTCUT_ICON_OPTIONS,
	type RuntimeShortcutIconOption,
	type RuntimeShortcutPickerIconId,
} from "@/components/shared/runtime-shortcut-icons";
import { Button } from "@/components/ui/button";
import { cn } from "@/components/ui/cn";
import { Dialog, DialogFooter, DialogHeader } from "@/components/ui/dialog";
import { NativeSelect } from "@/components/ui/native-select";
import { TASK_GIT_BASE_REF_PROMPT_VARIABLE, type TaskGitAction } from "@/git-actions/build-task-git-action-prompt";
import { useRuntimeSettingsClineController } from "@/hooks/use-runtime-settings-cline-controller";
import { useRuntimeSettingsClineMcpController } from "@/hooks/use-runtime-settings-cline-mcp-controller";
import { previewThemeId, readStoredThemeId, saveThemeId, THEME_GROUPS, THEMES, type ThemeId } from "@/hooks/use-theme";
import { useLayoutCustomizations } from "@/resize/layout-customizations";
import { openFileOnHost } from "@/runtime/runtime-config-query";
import type {
	RuntimeAgentDefinition,
	RuntimeAgentId,
	RuntimeClineMcpServerAuthStatus,
	RuntimeConfigResponse,
	RuntimeProjectShortcut,
} from "@/runtime/types";
import { useRuntimeConfig } from "@/runtime/use-runtime-config";
import {
	type BrowserNotificationPermission,
	getBrowserNotificationPermission,
	requestBrowserNotificationPermission,
} from "@/utils/notification-permission";
import { formatPathForDisplay } from "@/utils/path-display";
import { useUnmount, useWindowEvent } from "@/utils/react-use";

interface RuntimeSettingsAgentRowModel {
	id: RuntimeAgentId;
	label: string;
	binary: string;
	command: string;
	installed: boolean | null;
	/**
	 * AA-P1: where this agent actually gets its provider and model from. Only
	 * agent-native agents have one; Cline's model comes from Kanban's own
	 * settings, which the Cline section already documents.
	 */
	modelNote: string | null;
}

function buildModelConfigurationNote(agent: RuntimeAgentDefinition): string | null {
	if (agent.modelConfiguration.source !== "agent-native") {
		return null;
	}
	const locations = agent.modelConfiguration.configLocations.filter((location) => location.trim().length > 0);
	if (locations.length === 0) {
		return agent.modelConfiguration.note;
	}
	return `${agent.modelConfiguration.note} Config: ${locations.join(", ")}.`;
}

function quoteCommandPartForDisplay(part: string): string {
	if (/^[A-Za-z0-9_./:@%+=,-]+$/.test(part)) {
		return part;
	}
	return JSON.stringify(part);
}

function buildDisplayedAgentCommand(agentId: RuntimeAgentId, binary: string, autonomousModeEnabled: boolean): string {
	if (agentId === "cline") {
		return "";
	}
	const args = autonomousModeEnabled ? (getRuntimeAgentCatalogEntry(agentId)?.autonomousArgs ?? []) : [];
	return [binary, ...args.map(quoteCommandPartForDisplay)].join(" ");
}

function normalizeTemplateForComparison(value: string): string {
	return value.replaceAll("\r\n", "\n").trim();
}

const GIT_PROMPT_VARIANT_OPTIONS: Array<{ value: PromptTemplateVariant; label: string }> = [
	{ value: "commit", label: "Commit" },
	{ value: "pr", label: "Make PR" },
	{ value: "conflict", label: "Resolve conflicts" },
	{ value: "autoReview", label: "Auto review" },
];

/** The template editor variant selector (PCR-2 adds conflict; AUTOREV-02 adds autoReview). */
export type PromptTemplateVariant = TaskGitAction | "conflict" | "autoReview";

interface PromptVariableDoc {
	token: string;
	description: string;
}

/**
 * Per-variant `{{token}}` help. The conflict list documents every server-
 * rendered variable: required ones refuse the dispatch when unavailable,
 * optional ones drop their whole line - never a rendered `null`.
 */
const PROMPT_VARIABLES_BY_VARIANT: Record<PromptTemplateVariant, PromptVariableDoc[]> = {
	commit: [
		{ token: TASK_GIT_BASE_REF_PROMPT_VARIABLE.token, description: TASK_GIT_BASE_REF_PROMPT_VARIABLE.description },
	],
	pr: [{ token: TASK_GIT_BASE_REF_PROMPT_VARIABLE.token, description: TASK_GIT_BASE_REF_PROMPT_VARIABLE.description }],
	conflict: [
		{ token: "{{pr_url}}", description: "the tracked pull request's URL (required)" },
		{ token: "{{repository}}", description: "the PR repository as owner/repo (required)" },
		{ token: "{{head_branch}}", description: "the PR head branch reported by the provider (required)" },
		{ token: "{{base_branch}}", description: "the PR base branch reported by the provider (required)" },
		{ token: "{{task_worktree_path}}", description: "the only checkout the repair turn may touch (required)" },
		{ token: "{{head_sha}}", description: "known remote head commit SHA (optional; omitted cleanly)" },
		{ token: "{{base_sha}}", description: "known remote base commit SHA (optional; omitted cleanly)" },
		{
			token: "{{base_ref}}",
			description: "this task card's base ref, which may differ from the PR base (optional; the PR base wins)",
		},
	],
	autoReview: [
		{ token: "{{pr_url}}", description: "the tracked pull request's URL (required)" },
		{ token: "{{repository}}", description: "the PR repository as owner/repo (required)" },
		{ token: "{{head_branch}}", description: "the PR head branch reported by the provider (required)" },
		{ token: "{{base_branch}}", description: "the PR base branch reported by the provider (required)" },
		{ token: "{{head_sha}}", description: "the exact PR head commit SHA under review (required)" },
		{ token: "{{base_sha}}", description: "the PR base commit SHA (required)" },
		{
			token: "{{ci_summary}}",
			description: "sanitized CI check summary for context only (optional; omitted cleanly)",
		},
	],
};

export type RuntimeSettingsSection = "shortcuts";

// Mirrors `RUNTIME_AGENT_CATALOG` order so the settings tabs match the task-start
// picker; an agent missing here still appears, just after these.
const SETTINGS_AGENT_ORDER: readonly RuntimeAgentId[] = [
	"cline",
	"claude",
	"codex",
	"opencode",
	"vibe",
	"droid",
	"kiro",
	"pi",
];

type SettingsNavId = "general" | "cline" | "git-prompts" | "notifications" | "appearance" | "project" | "preview";

const SETTINGS_NAV_ITEMS: ReadonlyArray<{
	id: SettingsNavId;
	label: string;
	icon: React.ReactNode;
	clineOnly?: boolean;
}> = [
	{ id: "general", label: "General", icon: <SlidersHorizontal size={16} /> },
	{ id: "cline", label: "Cline", icon: <Bot size={16} />, clineOnly: true },
	{ id: "git-prompts", label: "Git Prompts", icon: <GitCommit size={16} /> },
	{ id: "notifications", label: "Notifications", icon: <Bell size={16} /> },
	{ id: "appearance", label: "Appearance", icon: <Palette size={16} /> },
	{ id: "project", label: "Project", icon: <FolderOpen size={16} /> },
	// ER-03: preview profile defaults live with the project settings surface, while
	// per-task overrides and the running generation live in the Preview pane.
	{ id: "preview", label: "Preview", icon: <Globe size={16} /> },
];

function getShortcutIconOption(icon: string | undefined): RuntimeShortcutIconOption {
	return getRuntimeShortcutPickerOption(icon);
}

function ShortcutIconComponent({ icon, size = 14 }: { icon: string | undefined; size?: number }): React.ReactElement {
	const Component = getRuntimeShortcutIconComponent(icon);
	return <Component size={size} />;
}

function formatNotificationPermissionStatus(permission: BrowserNotificationPermission): string {
	if (permission === "default") {
		return "not requested yet";
	}
	return permission;
}

function getNextShortcutLabel(shortcuts: RuntimeProjectShortcut[], baseLabel: string): string {
	const normalizedTakenLabels = new Set(
		shortcuts.map((shortcut) => shortcut.label.trim().toLowerCase()).filter((label) => label.length > 0),
	);
	const normalizedBaseLabel = baseLabel.trim().toLowerCase();
	if (!normalizedTakenLabels.has(normalizedBaseLabel)) {
		return baseLabel;
	}

	let suffix = 2;
	while (normalizedTakenLabels.has(`${normalizedBaseLabel} ${suffix}`)) {
		suffix += 1;
	}
	return `${baseLabel} ${suffix}`;
}

function AgentRow({
	agent,
	isSelected,
	onSelect,
	disabled,
}: {
	agent: RuntimeSettingsAgentRowModel;
	isSelected: boolean;
	onSelect: () => void;
	disabled: boolean;
}): React.ReactElement {
	const installUrl = getRuntimeAgentCatalogEntry(agent.id)?.installUrl;
	const isNativeCline = agent.id === "cline";
	const isInstalled = agent.installed === true;
	const isInstallStatusPending = !isNativeCline && agent.installed === null;

	return (
		<div
			role="button"
			tabIndex={0}
			onClick={() => {
				if (isInstalled && !disabled) {
					onSelect();
				}
			}}
			onKeyDown={(event) => {
				if (event.key === "Enter" && isInstalled && !disabled) {
					onSelect();
				}
			}}
			className="flex items-center justify-between gap-3 py-1.5"
			style={{ cursor: isInstalled ? "pointer" : "default" }}
		>
			<div className="flex items-start gap-2 min-w-0">
				{isSelected ? (
					<CircleDot size={16} className="text-accent mt-0.5 shrink-0" />
				) : (
					<Circle
						size={16}
						className={cn("mt-0.5 shrink-0", !isInstalled ? "text-text-tertiary" : "text-text-secondary")}
					/>
				)}
				<div className="min-w-0">
					<div className="flex items-center gap-2">
						<span className="text-[13px] text-text-primary">{agent.label}</span>
						{!isNativeCline && isInstalled ? (
							<span className="inline-flex items-center rounded px-1.5 py-0.5 text-xs font-medium bg-status-green/10 text-status-green">
								Installed
							</span>
						) : isInstallStatusPending ? (
							<span className="inline-flex items-center rounded px-1.5 py-0.5 text-xs font-medium bg-surface-3 text-text-secondary">
								Checking...
							</span>
						) : null}
					</div>
					{agent.command ? (
						<p className="text-text-secondary font-mono text-xs mt-0.5 m-0">{agent.command}</p>
					) : null}
					{agent.modelNote ? <p className="text-text-tertiary text-xs mt-0.5 m-0">{agent.modelNote}</p> : null}
				</div>
			</div>
			{!isNativeCline && agent.installed === false && installUrl ? (
				<a
					href={installUrl}
					target="_blank"
					rel="noreferrer"
					onClick={(event: React.MouseEvent) => event.stopPropagation()}
					className="inline-flex items-center justify-center rounded-md font-medium duration-150 cursor-default select-none h-7 px-2 text-xs bg-surface-2 border border-border text-text-primary hover:bg-surface-3 hover:border-border-bright"
				>
					Install
				</a>
			) : !isNativeCline && agent.installed === false ? (
				<Button size="sm" disabled>
					Install
				</Button>
			) : null}
		</div>
	);
}

function InlineUtilityButton({
	text,
	onClick,
	disabled,
	monospace,
	widthCh,
}: {
	text: string;
	onClick: () => void;
	disabled?: boolean;
	monospace?: boolean;
	widthCh?: number;
}): React.ReactElement {
	return (
		<Button
			size="sm"
			disabled={disabled}
			onClick={onClick}
			className={cn(monospace && "font-mono")}
			style={{
				fontSize: 10,
				verticalAlign: "middle",
				...(typeof widthCh === "number"
					? {
							width: `${widthCh}ch`,
							justifyContent: "center",
						}
					: {}),
			}}
		>
			{text}
		</Button>
	);
}

function ShortcutIconPicker({
	value,
	onSelect,
}: {
	value: string | undefined;
	onSelect: (icon: RuntimeShortcutPickerIconId) => void;
}): React.ReactElement {
	const [open, setOpen] = useState(false);
	const selectedOption = getShortcutIconOption(value);

	return (
		<RadixPopover.Root open={open} onOpenChange={setOpen}>
			<RadixPopover.Trigger asChild>
				<button
					type="button"
					aria-label={`Shortcut icon: ${selectedOption.label}`}
					className="inline-flex items-center gap-1 h-7 px-1.5 rounded-md border border-border bg-surface-2 text-text-primary hover:bg-surface-3"
				>
					<ShortcutIconComponent icon={value} size={14} />
					<ChevronDown size={12} />
				</button>
			</RadixPopover.Trigger>
			<RadixPopover.Portal>
				<RadixPopover.Content
					side="bottom"
					align="start"
					sideOffset={4}
					className="z-50 rounded-md border border-border bg-surface-2 p-1 shadow-lg"
					style={{ animation: "kb-tooltip-show 100ms ease" }}
				>
					<div className="flex gap-0.5">
						{RUNTIME_SHORTCUT_ICON_OPTIONS.map((option) => {
							const IconComponent = getRuntimeShortcutIconComponent(option.value);
							return (
								<button
									key={option.value}
									type="button"
									aria-label={option.label}
									className={cn(
										"p-1.5 rounded hover:bg-surface-3",
										selectedOption.value === option.value && "bg-surface-3",
									)}
									onClick={() => {
										onSelect(option.value);
										setOpen(false);
									}}
								>
									<IconComponent size={14} />
								</button>
							);
						})}
					</div>
				</RadixPopover.Content>
			</RadixPopover.Portal>
		</RadixPopover.Root>
	);
}

function SettingsNav({
	items,
	activeId,
	onSelect,
}: {
	items: ReadonlyArray<{ id: SettingsNavId; label: string; icon: React.ReactNode }>;
	activeId: SettingsNavId;
	onSelect: (id: SettingsNavId) => void;
}): React.ReactElement {
	return (
		<nav className="hidden md:flex w-[180px] shrink-0 flex-col gap-0.5 border-r border-border bg-surface-1 p-3 overflow-y-auto">
			{items.map((item) => (
				<button
					key={item.id}
					type="button"
					onClick={() => onSelect(item.id)}
					className={cn(
						"flex items-center gap-2.5 text-left px-3 py-2 rounded-md text-[13px] font-medium cursor-pointer",
						activeId === item.id
							? "bg-surface-3 text-text-primary"
							: "text-text-secondary hover:text-text-primary hover:bg-surface-2",
					)}
				>
					<span className="shrink-0 opacity-80">{item.icon}</span>
					<span>{item.label}</span>
				</button>
			))}
		</nav>
	);
}

export function RuntimeSettingsDialog({
	open,
	workspaceId,
	initialConfig = null,
	liveMcpAuthStatuses = null,
	onOpenChange,
	onSaved,
	onAccountSwitched,
	initialSection,
}: {
	open: boolean;
	workspaceId: string | null;
	initialConfig?: RuntimeConfigResponse | null;
	liveMcpAuthStatuses?: RuntimeClineMcpServerAuthStatus[] | null;
	onOpenChange: (open: boolean) => void;
	onSaved?: () => void;
	onAccountSwitched?: () => void;
	initialSection?: RuntimeSettingsSection | null;
}): React.ReactElement {
	const { config, isLoading, isSaving, save, refresh } = useRuntimeConfig(open, workspaceId, initialConfig);
	const { resetLayoutCustomizations } = useLayoutCustomizations();
	const [selectedAgentId, setSelectedAgentId] = useState<RuntimeAgentId>("claude");
	const [clineConcurrencyLimit, setClineConcurrencyLimit] = useState("");
	const [agentAutonomousModeEnabled, setAgentAutonomousModeEnabled] = useState(true);
	const [readyForReviewNotificationsEnabled, setReadyForReviewNotificationsEnabled] = useState(true);
	// B-10.6: reliable completion master switch. `null` means "unchanged" so the
	// save payload only sends the switch when the operator actually toggled it.
	// The individual gates (review/checks/push/dispatch) are derived state read
	// from `config.reliableCompletion` and are not edited here.
	const [reliableCompletionEnabledDraft, setReliableCompletionEnabledDraft] = useState<boolean | null>(null);
	const [initialThemeId, setInitialThemeId] = useState<ThemeId>(readStoredThemeId);
	const [draftThemeId, setDraftThemeId] = useState<ThemeId>(readStoredThemeId);
	const [notificationPermission, setNotificationPermission] = useState<BrowserNotificationPermission>("unsupported");
	const [shortcuts, setShortcuts] = useState<RuntimeProjectShortcut[]>([]);
	const [commitPromptTemplate, setCommitPromptTemplate] = useState("");
	const [openPrPromptTemplate, setOpenPrPromptTemplate] = useState("");
	const [conflictPromptTemplate, setConflictPromptTemplate] = useState("");
	const [autoReviewPromptTemplate, setAutoReviewPromptTemplate] = useState("");
	const [taskAgentSystemPrompt, setTaskAgentSystemPrompt] = useState("");
	// AUTOREV-02: global auto-review settings. `autoReviewHarnessId` null means
	// "Task agent harness (default)" — never a hard-coded Vibe fallback.
	const [autoReviewHarnessId, setAutoReviewHarnessId] = useState<string | null>(null);
	const [autoReviewMaxIterations, setAutoReviewMaxIterations] = useState("8");
	const [autoReviewCanApprove, setAutoReviewCanApprove] = useState(false);
	const [selectedPromptVariant, setSelectedPromptVariant] = useState<PromptTemplateVariant>("commit");
	const [copiedVariableToken, setCopiedVariableToken] = useState<string | null>(null);
	const [saveError, setSaveError] = useState<string | null>(null);
	const [pendingShortcutScrollIndex, setPendingShortcutScrollIndex] = useState<number | null>(null);
	const copiedVariableResetTimerRef = useRef<number | null>(null);
	const shortcutsSectionRef = useRef<HTMLHeadingElement | null>(null);
	const shortcutRowRefs = useRef<Array<HTMLDivElement | null>>([]);
	const bodyRef = useRef<HTMLDivElement>(null);
	const isScrollingProgrammatically = useRef(false);
	const [activeSection, setActiveSection] = useState<SettingsNavId>("general");
	const controlsDisabled = isLoading || isSaving || config === null;
	const commitPromptTemplateDefault = config?.commitPromptTemplateDefault ?? "";
	const openPrPromptTemplateDefault = config?.openPrPromptTemplateDefault ?? "";
	const conflictPromptTemplateDefault = config?.conflictPromptTemplateDefault ?? "";
	const autoReviewPromptTemplateDefault = config?.autoReviewPromptTemplateDefault ?? "";
	const isCommitPromptAtDefault =
		normalizeTemplateForComparison(commitPromptTemplate) ===
		normalizeTemplateForComparison(commitPromptTemplateDefault);
	const isOpenPrPromptAtDefault =
		normalizeTemplateForComparison(openPrPromptTemplate) ===
		normalizeTemplateForComparison(openPrPromptTemplateDefault);
	const isConflictPromptAtDefault =
		normalizeTemplateForComparison(conflictPromptTemplate) ===
		normalizeTemplateForComparison(conflictPromptTemplateDefault);
	const isAutoReviewPromptAtDefault =
		normalizeTemplateForComparison(autoReviewPromptTemplate) ===
		normalizeTemplateForComparison(autoReviewPromptTemplateDefault);
	const selectedPromptValue =
		selectedPromptVariant === "commit"
			? commitPromptTemplate
			: selectedPromptVariant === "pr"
				? openPrPromptTemplate
				: selectedPromptVariant === "conflict"
					? conflictPromptTemplate
					: autoReviewPromptTemplate;
	const selectedPromptDefaultValue =
		selectedPromptVariant === "commit"
			? commitPromptTemplateDefault
			: selectedPromptVariant === "pr"
				? openPrPromptTemplateDefault
				: selectedPromptVariant === "conflict"
					? conflictPromptTemplateDefault
					: autoReviewPromptTemplateDefault;
	const isSelectedPromptAtDefault =
		selectedPromptVariant === "commit"
			? isCommitPromptAtDefault
			: selectedPromptVariant === "pr"
				? isOpenPrPromptAtDefault
				: selectedPromptVariant === "conflict"
					? isConflictPromptAtDefault
					: isAutoReviewPromptAtDefault;
	const selectedPromptPlaceholder =
		selectedPromptVariant === "commit"
			? "Commit prompt template"
			: selectedPromptVariant === "pr"
				? "PR prompt template"
				: selectedPromptVariant === "conflict"
					? "Conflict repair prompt template"
					: "Auto review prompt template";
	const bypassPermissionsCheckboxId = "runtime-settings-bypass-permissions";
	const refreshNotificationPermission = useCallback(() => {
		setNotificationPermission(getBrowserNotificationPermission());
	}, []);

	const supportedAgents = useMemo<RuntimeSettingsAgentRowModel[]>(() => {
		const agents =
			config?.agents.map((agent) => ({
				id: agent.id,
				label: agent.label,
				binary: agent.binary,
				installed: agent.id === "cline" ? true : agent.installed,
				modelNote: agent.id === "cline" ? null : buildModelConfigurationNote(agent),
			})) ??
			getRuntimeLaunchSupportedAgentCatalog().map((agent) => ({
				id: agent.id,
				label: agent.label,
				binary: agent.binary,
				installed: agent.id === "cline" ? true : null,
				// The local catalog has no model configuration, so nothing is
				// claimed about it until the runtime config arrives.
				modelNote: null,
			}));
		const orderIndexByAgentId = new Map(SETTINGS_AGENT_ORDER.map((agentId, index) => [agentId, index] as const));
		const orderedAgents = [...agents].sort((left, right) => {
			const leftOrderIndex = orderIndexByAgentId.get(left.id) ?? Number.MAX_SAFE_INTEGER;
			const rightOrderIndex = orderIndexByAgentId.get(right.id) ?? Number.MAX_SAFE_INTEGER;
			return leftOrderIndex - rightOrderIndex;
		});
		return orderedAgents.map((agent) => ({
			...agent,
			command: buildDisplayedAgentCommand(agent.id, agent.binary, agentAutonomousModeEnabled),
		}));
	}, [agentAutonomousModeEnabled, config?.agents]);
	const displayedAgents = useMemo(() => supportedAgents, [supportedAgents]);
	const navItems = useMemo(
		() => SETTINGS_NAV_ITEMS.filter((item) => !item.clineOnly || selectedAgentId === "cline"),
		[selectedAgentId],
	);
	const configuredAgentId = config?.selectedAgentId ?? null;
	const firstInstalledAgentId = displayedAgents.find((agent) => agent.installed)?.id;
	const fallbackAgentId = firstInstalledAgentId ?? displayedAgents[0]?.id ?? "claude";
	const initialSelectedAgentId = configuredAgentId ?? fallbackAgentId;
	const initialAgentAutonomousModeEnabled = config?.agentAutonomousModeEnabled ?? true;
	const initialReadyForReviewNotificationsEnabled = config?.readyForReviewNotificationsEnabled ?? true;
	const initialShortcuts = config?.shortcuts ?? [];
	const initialCommitPromptTemplate = config?.commitPromptTemplate ?? "";
	const initialOpenPrPromptTemplate = config?.openPrPromptTemplate ?? "";
	const initialConflictPromptTemplate = config?.conflictPromptTemplate ?? "";
	const initialAutoReviewPromptTemplate = config?.autoReviewPromptTemplate ?? "";
	const initialTaskAgentSystemPrompt = config?.taskAgentSystemPrompt ?? "";
	const initialAutoReviewHarnessId = config?.autoReviewHarnessId ?? null;
	const initialAutoReviewMaxIterations = config?.autoReviewMaxIterations?.toString() ?? "8";
	const initialAutoReviewCanApprove = config?.autoReviewCanApprove ?? false;
	const clineSettings = useRuntimeSettingsClineController({
		open,
		workspaceId,
		selectedAgentId,
		config,
	});
	const clineMcpSettings = useRuntimeSettingsClineMcpController({
		open,
		workspaceId,
		selectedAgentId,
		liveAuthStatuses: liveMcpAuthStatuses,
	});
	const hasUnsavedChanges = useMemo(() => {
		if (!config) {
			return false;
		}
		if (selectedAgentId !== initialSelectedAgentId) {
			return true;
		}
		if (agentAutonomousModeEnabled !== initialAgentAutonomousModeEnabled) {
			return true;
		}
		if (readyForReviewNotificationsEnabled !== initialReadyForReviewNotificationsEnabled) {
			return true;
		}
		if (clineConcurrencyLimit.trim() !== (config.clineConcurrencyLimit?.toString() ?? "")) {
			return true;
		}
		if (clineSettings.hasUnsavedChanges) {
			return true;
		}
		// B-2.9: context budget is global scope, only editable for the Cline agent.
		if (selectedAgentId === "cline" && clineSettings.hasUnsavedContextBudgetChanges) {
			return true;
		}
		if (clineMcpSettings.hasUnsavedChanges) {
			return true;
		}
		if (draftThemeId !== initialThemeId) {
			return true;
		}
		if (!areRuntimeProjectShortcutsEqual(shortcuts, initialShortcuts)) {
			return true;
		}
		if (
			normalizeTemplateForComparison(commitPromptTemplate) !==
			normalizeTemplateForComparison(initialCommitPromptTemplate)
		) {
			return true;
		}
		if (
			normalizeTemplateForComparison(openPrPromptTemplate) !==
			normalizeTemplateForComparison(initialOpenPrPromptTemplate)
		) {
			return true;
		}
		if (
			normalizeTemplateForComparison(conflictPromptTemplate) !==
			normalizeTemplateForComparison(initialConflictPromptTemplate)
		) {
			return true;
		}
		if (
			normalizeTemplateForComparison(autoReviewPromptTemplate) !==
			normalizeTemplateForComparison(initialAutoReviewPromptTemplate)
		) {
			return true;
		}
		if (
			normalizeTemplateForComparison(taskAgentSystemPrompt) !==
			normalizeTemplateForComparison(initialTaskAgentSystemPrompt)
		) {
			return true;
		}
		// AUTOREV-02: global auto-review settings unsaved-change tracking.
		if (autoReviewHarnessId !== initialAutoReviewHarnessId) {
			return true;
		}
		if (autoReviewMaxIterations.trim() !== initialAutoReviewMaxIterations) {
			return true;
		}
		if (autoReviewCanApprove !== initialAutoReviewCanApprove) {
			return true;
		}
		return false;
	}, [
		agentAutonomousModeEnabled,
		clineMcpSettings.hasUnsavedChanges,
		clineConcurrencyLimit,
		clineSettings.hasUnsavedChanges,
		clineSettings.hasUnsavedContextBudgetChanges,
		commitPromptTemplate,
		config,
		draftThemeId,
		initialAgentAutonomousModeEnabled,
		initialAutoReviewCanApprove,
		initialAutoReviewHarnessId,
		initialAutoReviewMaxIterations,
		initialAutoReviewPromptTemplate,
		initialCommitPromptTemplate,
		initialConflictPromptTemplate,
		initialOpenPrPromptTemplate,
		initialReadyForReviewNotificationsEnabled,
		initialSelectedAgentId,
		initialShortcuts,
		initialTaskAgentSystemPrompt,
		initialThemeId,
		conflictPromptTemplate,
		autoReviewCanApprove,
		autoReviewHarnessId,
		autoReviewMaxIterations,
		autoReviewPromptTemplate,
		openPrPromptTemplate,
		readyForReviewNotificationsEnabled,
		selectedAgentId,
		shortcuts,
		taskAgentSystemPrompt,
	]);

	useEffect(() => {
		if (!open) {
			return;
		}
		setSelectedAgentId(configuredAgentId ?? fallbackAgentId);
		setClineConcurrencyLimit(config?.clineConcurrencyLimit?.toString() ?? "");
		setAgentAutonomousModeEnabled(config?.agentAutonomousModeEnabled ?? true);
		setReadyForReviewNotificationsEnabled(config?.readyForReviewNotificationsEnabled ?? true);
		// B-10.6: reset the reliable completion master switch from saved config.
		setReliableCompletionEnabledDraft(config?.reliableCompletion ? config.reliableCompletion.enabled : null);
		setShortcuts(config?.shortcuts ?? []);
		setCommitPromptTemplate(config?.commitPromptTemplate ?? "");
		setOpenPrPromptTemplate(config?.openPrPromptTemplate ?? "");
		setConflictPromptTemplate(config?.conflictPromptTemplate ?? "");
		setAutoReviewPromptTemplate(config?.autoReviewPromptTemplate ?? "");
		setTaskAgentSystemPrompt(config?.taskAgentSystemPrompt ?? "");
		setAutoReviewHarnessId(config?.autoReviewHarnessId ?? null);
		setAutoReviewMaxIterations(config?.autoReviewMaxIterations?.toString() ?? "8");
		setAutoReviewCanApprove(config?.autoReviewCanApprove ?? false);
		setSaveError(null);
	}, [
		config?.clineConcurrencyLimit,
		config?.agentAutonomousModeEnabled,
		config?.commitPromptTemplate,
		config?.openPrPromptTemplate,
		config?.conflictPromptTemplate,
		config?.autoReviewPromptTemplate,
		config?.autoReviewHarnessId,
		config?.autoReviewMaxIterations,
		config?.autoReviewCanApprove,
		config?.taskAgentSystemPrompt,
		config?.readyForReviewNotificationsEnabled,
		config?.reliableCompletion?.enabled,
		config?.selectedAgentId,
		config?.shortcuts,
		fallbackAgentId,
		open,
	]);

	useEffect(() => {
		if (!open) {
			return;
		}
		const persistedThemeId = readStoredThemeId();
		setInitialThemeId(persistedThemeId);
		setDraftThemeId(persistedThemeId);
	}, [open]);

	useEffect(() => {
		if (!open) {
			return;
		}
		refreshNotificationPermission();
	}, [open, refreshNotificationPermission]);
	useWindowEvent("focus", open ? refreshNotificationPermission : null);

	useEffect(() => {
		if (!open || initialSection !== "shortcuts") {
			return;
		}
		const timeout = window.setTimeout(() => {
			shortcutsSectionRef.current?.scrollIntoView({ block: "start", behavior: "smooth" });
		}, 500);
		return () => {
			window.clearTimeout(timeout);
		};
	}, [initialSection, open]);

	useEffect(() => {
		if (pendingShortcutScrollIndex === null) {
			return;
		}
		const frame = window.requestAnimationFrame(() => {
			const target = shortcutRowRefs.current[pendingShortcutScrollIndex] ?? null;
			if (target) {
				target.scrollIntoView({ block: "nearest", behavior: "smooth" });
				const firstInput = target.querySelector("input");
				firstInput?.focus();
				setPendingShortcutScrollIndex(null);
			}
		});
		return () => {
			window.cancelAnimationFrame(frame);
		};
	}, [pendingShortcutScrollIndex, shortcuts]);

	useUnmount(() => {
		if (copiedVariableResetTimerRef.current !== null) {
			window.clearTimeout(copiedVariableResetTimerRef.current);
			copiedVariableResetTimerRef.current = null;
		}
	});

	useEffect(() => {
		if (activeSection === "cline" && selectedAgentId !== "cline") {
			setActiveSection("general");
		}
	}, [activeSection, selectedAgentId]);

	const handleBodyScroll = useCallback(() => {
		if (isScrollingProgrammatically.current) return;
		const body = bodyRef.current;
		if (!body) return;
		const headings = body.querySelectorAll<HTMLElement>("[data-settings-section]");
		const bodyRect = body.getBoundingClientRect();
		let current: SettingsNavId = "general";

		for (const heading of headings) {
			const rect = heading.getBoundingClientRect();
			if (rect.top - bodyRect.top <= 40) {
				const id = heading.getAttribute("data-settings-section");
				if (id) current = id as SettingsNavId;
			}
		}

		setActiveSection(current);
	}, []);

	const handleNavSelect = useCallback((id: SettingsNavId) => {
		setActiveSection(id);
		isScrollingProgrammatically.current = true;
		const body = bodyRef.current;
		if (!body) return;
		const target = body.querySelector(`[data-settings-section="${id}"]`);
		if (target) {
			const bodyRect = body.getBoundingClientRect();
			const targetRect = target.getBoundingClientRect();
			body.scrollTo({
				top: targetRect.top - bodyRect.top + body.scrollTop,
				behavior: "smooth",
			});
		}
		window.setTimeout(() => {
			isScrollingProgrammatically.current = false;
		}, 600);
	}, []);

	const handleCopyVariableToken = (token: string) => {
		void (async () => {
			try {
				await navigator.clipboard.writeText(token);
				setCopiedVariableToken(token);
				if (copiedVariableResetTimerRef.current !== null) {
					window.clearTimeout(copiedVariableResetTimerRef.current);
				}
				copiedVariableResetTimerRef.current = window.setTimeout(() => {
					setCopiedVariableToken((current) => (current === token ? null : current));
					copiedVariableResetTimerRef.current = null;
				}, 2000);
			} catch {
				// Ignore clipboard failures.
			}
		})();
	};

	const handleSelectedPromptChange = (value: string) => {
		if (selectedPromptVariant === "commit") {
			setCommitPromptTemplate(value);
			return;
		}
		if (selectedPromptVariant === "pr") {
			setOpenPrPromptTemplate(value);
			return;
		}
		if (selectedPromptVariant === "conflict") {
			setConflictPromptTemplate(value);
			return;
		}
		setAutoReviewPromptTemplate(value);
	};

	const handleResetSelectedPrompt = () => {
		handleSelectedPromptChange(selectedPromptDefaultValue);
	};

	const handleSave = async () => {
		setSaveError(null);
		if (!config) {
			setSaveError("Runtime settings are still loading. Try again in a moment.");
			return;
		}
		const selectedAgent = displayedAgents.find((agent) => agent.id === selectedAgentId);
		if (selectedAgent?.installed !== true) {
			setSaveError("Selected agent is not installed. Install it first or choose an installed agent.");
			return;
		}
		const shouldRequestNotificationPermission =
			!initialReadyForReviewNotificationsEnabled &&
			readyForReviewNotificationsEnabled &&
			notificationPermission === "default";
		if (shouldRequestNotificationPermission) {
			const nextPermission = await requestBrowserNotificationPermission();
			setNotificationPermission(nextPermission);
		}
		if (selectedAgentId === "cline" && clineSettings.providerId.trim().length === 0) {
			setSaveError("Choose a Cline provider before saving.");
			return;
		}
		const concurrencyOverride = clineConcurrencyLimit.trim() === "" ? null : Number(clineConcurrencyLimit);
		if (
			concurrencyOverride !== null &&
			(!Number.isInteger(concurrencyOverride) || concurrencyOverride < 1 || concurrencyOverride > 64)
		) {
			setSaveError("Model concurrency limit must be an integer between 1 and 64, or empty for automatic.");
			return;
		}
		// AUTOREV-02: validate max review/repair iterations (1–64, default 8).
		const autoReviewMaxIterationsValue = Number(autoReviewMaxIterations.trim());
		if (
			!Number.isInteger(autoReviewMaxIterationsValue) ||
			autoReviewMaxIterationsValue < 1 ||
			autoReviewMaxIterationsValue > 64
		) {
			setSaveError("Max review/repair iterations must be an integer between 1 and 64.");
			return;
		}
		// B-2.9: an invalid context budget draft blocks the whole save.
		if (selectedAgentId === "cline" && clineSettings.contextBudgetError) {
			setSaveError(clineSettings.contextBudgetError);
			return;
		}
		if (selectedAgentId === "cline") {
			const clineProviderSaveResult = await clineSettings.saveProviderSettings();
			if (!clineProviderSaveResult.ok) {
				setSaveError(clineProviderSaveResult.message ?? "Could not save Cline provider settings.");
				return;
			}
			const clineMcpSaveResult = await clineMcpSettings.saveMcpSettings();
			if (!clineMcpSaveResult.ok) {
				setSaveError(clineMcpSaveResult.message ?? "Could not save Cline MCP settings.");
				return;
			}
		}
		const saved = await save({
			...(clineConcurrencyLimit.trim() !== (config?.clineConcurrencyLimit?.toString() ?? "")
				? { clineConcurrencyLimit: concurrencyOverride }
				: {}),
			selectedAgentId,
			agentAutonomousModeEnabled,
			readyForReviewNotificationsEnabled,
			shortcuts,
			commitPromptTemplate,
			openPrPromptTemplate,
			conflictPromptTemplate,
			// AUTOREV-02: only send auto-review fields the operator actually changed.
			...(normalizeTemplateForComparison(autoReviewPromptTemplate) !==
			normalizeTemplateForComparison(initialAutoReviewPromptTemplate)
				? { autoReviewPromptTemplate }
				: {}),
			...(autoReviewHarnessId !== initialAutoReviewHarnessId ? { autoReviewHarnessId } : {}),
			...(autoReviewMaxIterations.trim() !== initialAutoReviewMaxIterations
				? { autoReviewMaxIterations: autoReviewMaxIterationsValue }
				: {}),
			...(autoReviewCanApprove !== initialAutoReviewCanApprove ? { autoReviewCanApprove } : {}),
			taskAgentSystemPrompt,
			// B-10.6: send the reliable completion master switch only when the
			// operator toggled it; the runtime expands it into the underlying
			// review/verification/delivery/dispatch policies in the same save.
			...(reliableCompletionEnabledDraft !== null && {
				reliableCompletion: reliableCompletionEnabledDraft,
			}),
			// B-2.9: only send the context budget when the Cline agent is
			// selected and the draft actually changed (empty fields send null,
			// which clears them to the default).
			...(selectedAgentId === "cline" && clineSettings.hasUnsavedContextBudgetChanges && clineSettings.contextBudget
				? { contextBudget: clineSettings.contextBudget }
				: {}),
		});
		if (!saved) {
			setSaveError("Could not save runtime settings. Check runtime logs and try again.");
			return;
		}
		if (draftThemeId !== initialThemeId) {
			saveThemeId(draftThemeId);
			setInitialThemeId(draftThemeId);
		}
		onSaved?.();
		handleDialogOpenChange(false);
	};

	const handleRequestPermission = () => {
		void (async () => {
			const nextPermission = await requestBrowserNotificationPermission();
			setNotificationPermission(nextPermission);
		})();
	};

	const handleOpenFilePath = useCallback(
		(filePath: string) => {
			setSaveError(null);
			void openFileOnHost(workspaceId, filePath).catch((error) => {
				const message = error instanceof Error ? error.message : String(error);
				setSaveError(`Could not open file on host: ${message}`);
			});
		},
		[workspaceId],
	);

	const handleClineSetupSaved = useCallback(() => {
		refresh();
		onSaved?.();
	}, [onSaved, refresh]);

	const handleDialogOpenChange = useCallback(
		(nextOpen: boolean) => {
			if (!nextOpen) {
				const persistedThemeId = readStoredThemeId();
				if (draftThemeId !== persistedThemeId) {
					previewThemeId(persistedThemeId);
				}
				setDraftThemeId(persistedThemeId);
				setInitialThemeId(persistedThemeId);
			}
			onOpenChange(nextOpen);
		},
		[draftThemeId, onOpenChange],
	);

	const currentThemeDef = THEMES.find((t) => t.id === draftThemeId);

	return (
		<Dialog open={open} onOpenChange={handleDialogOpenChange} contentClassName="!max-w-[780px]">
			<DialogHeader title="Settings" icon={<Settings size={16} />} />
			<div className="flex h-[min(480px,60vh)]">
				<SettingsNav items={navItems} activeId={activeSection} onSelect={handleNavSelect} />
				<div
					ref={bodyRef}
					onScroll={handleBodyScroll}
					className="px-5 pb-5 overflow-y-auto overscroll-contain flex-1 min-h-0 bg-surface-1"
				>
					{/* ---- General ---- */}
					<div data-settings-section="general" />
					<div className="sticky top-0 -mx-5 px-5 pt-4 pb-2 bg-surface-1 z-10">
						<h2 className="flex items-center gap-2 text-base font-semibold text-text-primary m-0">
							<SlidersHorizontal size={16} className="text-text-secondary" />
							General
						</h2>
					</div>
					<div className="rounded-lg border border-border bg-surface-0 px-4 py-3 mb-4">
						<h6 className="text-[12px] font-semibold uppercase tracking-wider text-text-secondary m-0 mb-1">
							Agent
						</h6>
						{displayedAgents.map((agent) => (
							<AgentRow
								key={agent.id}
								agent={agent}
								isSelected={agent.id === selectedAgentId}
								onSelect={() => setSelectedAgentId(agent.id)}
								disabled={controlsDisabled}
							/>
						))}
						{config === null ? (
							<p className="text-text-secondary py-2">Checking which CLIs are installed for this project...</p>
						) : null}
						<label
							htmlFor={bypassPermissionsCheckboxId}
							className="flex items-center gap-2 text-[13px] text-text-primary mt-2 cursor-pointer"
						>
							<RadixCheckbox.Root
								id={bypassPermissionsCheckboxId}
								aria-label="Enable bypass permissions flag"
								checked={agentAutonomousModeEnabled}
								disabled={controlsDisabled}
								onCheckedChange={(checked) => setAgentAutonomousModeEnabled(checked === true)}
								className="flex h-4 w-4 cursor-pointer items-center justify-center rounded border border-border bg-surface-2 data-[state=checked]:bg-accent data-[state=checked]:border-accent disabled:cursor-default disabled:opacity-40"
							>
								<RadixCheckbox.Indicator>
									<Check size={12} className="text-white" />
								</RadixCheckbox.Indicator>
							</RadixCheckbox.Root>
							<span>Enable bypass permissions flag</span>
						</label>
						<p className="text-text-secondary text-[13px] ml-6 mt-0 mb-0">
							Allows agents to use tools without stopping for permission. Use at your own risk.
						</p>
					</div>

					<KanbaniMcpSettings open={open} workspaceId={workspaceId} controlsDisabled={controlsDisabled} />

					<div className="rounded-lg border border-border bg-surface-0 px-4 py-3 mb-4">
						<label
							htmlFor="cline-concurrency-limit"
							className="block text-text-primary font-semibold text-[12px] mb-2"
						>
							Concurrent agent turns per model
						</label>
						<input
							id="cline-concurrency-limit"
							value={clineConcurrencyLimit}
							onChange={(event) => setClineConcurrencyLimit(event.target.value)}
							placeholder="Auto (llama-swap model slots; fallback 1)"
							inputMode="numeric"
							disabled={controlsDisabled}
							className="h-8 w-full rounded-md border border-border bg-surface-2 px-2 text-[13px] text-text-primary placeholder:text-text-tertiary focus:border-border-focus focus:outline-none"
						/>
						<p className="text-text-secondary text-[12px] mt-2 mb-0">
							Leave empty to detect the model's advertised parallel slots; enter 1–64 to allow additional turns
							while Pi runs shell commands or sleeps. Applies to every Cline turn and every Pi coding turn Kanban
							starts, including follow-ups from task chat and PR feedback. Typing directly into a card's own
							terminal is not throttled here.
						</p>
					</div>

					<div className="rounded-lg border border-border bg-surface-0 px-4 py-3 mb-4">
						<label
							htmlFor="task-agent-system-prompt"
							className="block text-text-primary font-semibold text-[12px] mb-2"
						>
							Task Agent System Prompt
						</label>
						<textarea
							id="task-agent-system-prompt"
							value={taskAgentSystemPrompt}
							onChange={(event) => setTaskAgentSystemPrompt(event.target.value)}
							placeholder="Optional instructions appended to every task agent's system prompt"
							disabled={controlsDisabled}
							rows={4}
							className="w-full rounded-md border border-border bg-surface-2 px-2 py-1.5 text-[13px] text-text-primary placeholder:text-text-tertiary focus:border-border-focus focus:outline-none"
						/>
						<p className="text-text-secondary text-[12px] mt-2 mb-0">
							Appended to the system prompt of every task agent session (Cline, Claude, Codex, Droid, Kiro, and
							Pi) when the session starts. Leave blank to append nothing.
						</p>
					</div>

					<div className="rounded-lg border border-border bg-surface-0 px-4 py-3 mb-4">
						<h6 className="text-[12px] font-semibold uppercase tracking-wider text-text-secondary m-0 mb-1">
							Reliable completion
						</h6>
						<div className="flex items-center gap-2">
							<RadixSwitch.Root
								checked={reliableCompletionEnabledDraft ?? config?.reliableCompletion?.enabled ?? false}
								disabled={controlsDisabled || config === null}
								onCheckedChange={setReliableCompletionEnabledDraft}
								className="relative h-5 w-9 rounded-full bg-surface-4 data-[state=checked]:bg-accent cursor-pointer disabled:opacity-40"
							>
								<RadixSwitch.Thumb className="block h-4 w-4 rounded-full bg-white shadow-sm transition-transform translate-x-0.5 data-[state=checked]:translate-x-[18px]" />
							</RadixSwitch.Root>
							<span className="text-[13px] text-text-primary">Require reliable completion</span>
						</div>
						<p className="text-text-secondary text-[13px] mt-1 mb-0">
							Turns on required review, verification checks, git delivery, and sequential dispatch. Per-task
							custom prompts keep applying as before.
						</p>
						{config?.reliableCompletion ? (
							<div className="mt-2 grid grid-cols-2 gap-x-4 gap-y-1">
								{(
									[
										{ label: "Review required", on: config.reliableCompletion.reviewRequired },
										{ label: "Checks required", on: config.reliableCompletion.checksRequired },
										{ label: "Push required", on: config.reliableCompletion.pushRequired },
										{ label: "Sequential dispatch", on: config.reliableCompletion.dispatchEnabled },
									] as const
								).map((gate) => (
									<div key={gate.label} className="flex items-center gap-2 text-[13px]">
										{gate.on ? (
											<CircleDot size={12} className="text-status-green" />
										) : (
											<Circle size={12} className="text-text-tertiary" />
										)}
										<span className={gate.on ? "text-text-primary" : "text-text-secondary"}>
											{gate.label}
										</span>
									</div>
								))}
								<div className="flex items-center gap-2 text-[13px] col-span-2">
									<span className="text-text-secondary">Worker capacity:</span>
									<span className="text-text-primary">{config.reliableCompletion.workerLimit}</span>
								</div>
							</div>
						) : null}
					</div>

					{/* ---- Auto review (AUTOREV-02) ---- */}
					<div className="rounded-lg border border-border bg-surface-0 px-4 py-3 mb-4">
						<h6 className="text-[12px] font-semibold uppercase tracking-wider text-text-secondary m-0 mb-2">
							Auto review
						</h6>
						<label
							htmlFor="auto-review-harness"
							className="block text-text-primary font-semibold text-[12px] mb-2"
						>
							Default auto-review harness
						</label>
						<NativeSelect
							id="auto-review-harness"
							value={autoReviewHarnessId ?? ""}
							onChange={(event) => setAutoReviewHarnessId(event.target.value === "" ? null : event.target.value)}
							disabled={controlsDisabled}
							fill
						>
							<option value="">Task agent harness (default)</option>
							{(config?.reviewHarnessCatalog?.harnesses ?? []).map((harness) => (
								<option key={harness.id} value={harness.id} disabled={!harness.available}>
									{harness.label}
									{harness.available ? "" : ` — unavailable: ${harness.blocker ?? "not available"}`}
								</option>
							))}
						</NativeSelect>
						<p className="text-text-secondary text-[12px] mt-2 mb-0">
							When no harness is explicitly selected, the task's selected agent harness is used. Kanban never
							silently substitutes another harness; an unavailable or unaudited harness produces a visible
							blocker. There is no hard-coded Vibe default.
						</p>

						<label
							htmlFor="auto-review-max-iterations"
							className="block text-text-primary font-semibold text-[12px] mt-4 mb-2"
						>
							Max review/repair iterations
						</label>
						<input
							id="auto-review-max-iterations"
							value={autoReviewMaxIterations}
							onChange={(event) => setAutoReviewMaxIterations(event.target.value)}
							placeholder="8"
							inputMode="numeric"
							disabled={controlsDisabled}
							className="h-8 w-full rounded-md border border-border bg-surface-2 px-2 text-[13px] text-text-primary placeholder:text-text-tertiary focus:border-border-focus focus:outline-none"
						/>
						<p className="text-text-secondary text-[12px] mt-2 mb-0">
							Shared budget (1–64, default 8) for an activated auto-review episode only — one iteration is one
							actual review or repair worker launch. This is separate from the B-6 reviewPolicy.maxRepairRounds
							lifecycle policy; legacy comment-only episodes are unchanged.
						</p>

						<label
							htmlFor="auto-review-can-approve"
							className="flex items-center gap-2 text-[13px] text-text-primary mt-4 cursor-pointer"
						>
							<RadixCheckbox.Root
								id="auto-review-can-approve"
								aria-label="Reviewer can approve PR"
								checked={autoReviewCanApprove}
								disabled={controlsDisabled}
								onCheckedChange={(checked) => setAutoReviewCanApprove(checked === true)}
								className="flex h-4 w-4 cursor-pointer items-center justify-center rounded border border-border bg-surface-2 data-[state=checked]:bg-accent data-[state=checked]:border-accent disabled:cursor-default disabled:opacity-40"
							>
								<RadixCheckbox.Indicator>
									<Check size={12} className="text-white" />
								</RadixCheckbox.Indicator>
							</RadixCheckbox.Root>
							<span>Reviewer can approve PR</span>
						</label>
						<p className="text-text-secondary text-[12px] ml-6 mt-1 mb-0">
							Default off. Approval also requires a complete current-head verdict and a known, distinct,
							authorized non-author identity. This checkbox does not enable REQUEST_CHANGES, merging, or task
							completion.
						</p>
					</div>

					{/* ---- Cline ---- */}
					{selectedAgentId === "cline" ? (
						<>
							<div data-settings-section="cline" />
							<div className="sticky top-0 -mx-5 px-5 pt-4 pb-2 bg-surface-1 z-10">
								<h2 className="flex items-center gap-2 text-base font-semibold text-text-primary m-0">
									<Bot size={16} className="text-text-secondary" />
									Cline
								</h2>
							</div>
							<div className="rounded-lg border border-border bg-surface-0 px-4 py-3 mb-4">
								<ClineSetupSection
									controller={clineSettings}
									mcpController={clineMcpSettings}
									controlsDisabled={controlsDisabled}
									workspaceId={workspaceId}
									accountSection={
										clineSettings.providerId.trim() === "cline" ? (
											<AccountOrganizationSection
												workspaceId={workspaceId}
												open={open}
												onAccountSwitched={onAccountSwitched}
											/>
										) : null
									}
									onError={setSaveError}
									onSaved={handleClineSetupSaved}
								/>
							</div>
						</>
					) : null}

					{/* ---- Git Prompts ---- */}
					<div data-settings-section="git-prompts" />
					<div className="sticky top-0 -mx-5 px-5 pt-4 pb-2 bg-surface-1 z-10">
						<h2 className="flex items-center gap-2 text-base font-semibold text-text-primary m-0">
							<GitCommit size={16} className="text-text-secondary" />
							Git Prompts
						</h2>
					</div>
					<div className="rounded-lg border border-border bg-surface-0 px-4 py-3 mb-4">
						<p className="text-text-secondary text-[13px] mt-0 mb-2">
							Modify the prompts sent to the agent when using Commit or Make PR on tasks in Review, Resolve
							conflicts on a pull request that no longer merges cleanly, or Auto review on an activated
							auto-review episode.
						</p>
						<div className="flex items-center justify-between gap-2 mb-2">
							<NativeSelect
								value={selectedPromptVariant}
								onChange={(event) => setSelectedPromptVariant(event.target.value as PromptTemplateVariant)}
								disabled={controlsDisabled}
								style={{ minWidth: 220 }}
							>
								{GIT_PROMPT_VARIANT_OPTIONS.map((option) => (
									<option key={option.value} value={option.value}>
										{option.label}
									</option>
								))}
							</NativeSelect>
							<Button
								variant="ghost"
								size="sm"
								onClick={handleResetSelectedPrompt}
								disabled={controlsDisabled || isSelectedPromptAtDefault}
							>
								Reset
							</Button>
						</div>
						<textarea
							rows={5}
							value={selectedPromptValue}
							onChange={(event) => handleSelectedPromptChange(event.target.value)}
							placeholder={selectedPromptPlaceholder}
							disabled={controlsDisabled}
							className="w-full rounded-md border border-border bg-surface-2 p-3 text-[13px] text-text-primary font-mono placeholder:text-text-tertiary focus:border-border-focus focus:outline-none resize-none disabled:opacity-40"
						/>
						<div className="flex flex-col gap-1">
							<p className="text-text-secondary text-[13px] mt-2 mb-0">
								Use these variables (unknown {"{{tokens}}"} are left untouched):
							</p>
							{PROMPT_VARIABLES_BY_VARIANT[selectedPromptVariant].map((variable) => (
								<p
									key={variable.token}
									className="flex flex-wrap items-center gap-1 text-text-secondary text-[13px] m-0"
								>
									<InlineUtilityButton
										text={copiedVariableToken === variable.token ? "Copied!" : variable.token}
										monospace
										widthCh={Math.max(variable.token.length, "Copied!".length) + 2}
										onClick={() => {
											handleCopyVariableToken(variable.token);
										}}
										disabled={controlsDisabled}
									/>
									<span>— {variable.description}</span>
								</p>
							))}
						</div>
					</div>

					{/* ---- Notifications ---- */}
					<div data-settings-section="notifications" />
					<div className="sticky top-0 -mx-5 px-5 pt-4 pb-2 bg-surface-1 z-10">
						<h2 className="flex items-center gap-2 text-base font-semibold text-text-primary m-0">
							<Bell size={16} className="text-text-secondary" />
							Notifications
						</h2>
					</div>
					<div className="rounded-lg border border-border bg-surface-0 px-4 py-3 mb-4">
						<div className="flex items-center gap-2">
							<RadixSwitch.Root
								checked={readyForReviewNotificationsEnabled}
								disabled={controlsDisabled}
								onCheckedChange={setReadyForReviewNotificationsEnabled}
								className="relative h-5 w-9 rounded-full bg-surface-4 data-[state=checked]:bg-accent cursor-pointer disabled:opacity-40"
							>
								<RadixSwitch.Thumb className="block h-4 w-4 rounded-full bg-white shadow-sm transition-transform translate-x-0.5 data-[state=checked]:translate-x-[18px]" />
							</RadixSwitch.Root>
							<span className="text-[13px] text-text-primary">Notify when a task is ready for review</span>
						</div>
						<div className="flex items-center gap-2 mt-2">
							<p className="text-text-secondary text-[13px] m-0">
								Browser permission: {formatNotificationPermissionStatus(notificationPermission)}
							</p>
							{notificationPermission !== "granted" && notificationPermission !== "unsupported" ? (
								<InlineUtilityButton
									text="Request permission"
									onClick={handleRequestPermission}
									disabled={controlsDisabled}
								/>
							) : null}
						</div>
					</div>

					{/* ---- Appearance ---- */}
					<div data-settings-section="appearance" />
					<div className="sticky top-0 -mx-5 px-5 pt-4 pb-2 bg-surface-1 z-10">
						<h2 className="flex items-center gap-2 text-base font-semibold text-text-primary m-0">
							<Palette size={16} className="text-text-secondary" />
							Appearance
						</h2>
					</div>
					<div className="rounded-lg border border-border bg-surface-0 px-4 py-3 mb-4">
						<h6 className="text-[12px] font-semibold uppercase tracking-wider text-text-secondary m-0 mb-2">
							Theme
						</h6>
						<div className="min-w-0 w-1/2 max-w-full">
							<RadixSelect.Root
								value={draftThemeId}
								onValueChange={(value) => {
									setDraftThemeId(value as ThemeId);
									previewThemeId(value as ThemeId);
								}}
								onOpenChange={(selectOpen) => {
									if (!selectOpen) {
										previewThemeId(draftThemeId);
									}
								}}
							>
								<RadixSelect.Trigger
									className="flex h-9 w-full cursor-pointer items-center justify-between rounded-md border border-border-bright bg-surface-2 px-3 text-[13px] text-text-primary outline-none hover:bg-surface-3 hover:border-border-bright focus:border-border-focus focus:outline-none"
									aria-label="Theme"
								>
									<span className="flex items-center gap-2.5">
										<span className="flex shrink-0 h-5 w-10 rounded overflow-hidden border border-border">
											<span
												className="flex-1"
												style={{ background: currentThemeDef?.surface ?? "#1F2428" }}
											/>
											<span
												className="flex-1"
												style={{ background: currentThemeDef?.accent ?? "#0084FF" }}
											/>
											<span
												className="flex-1"
												style={{ background: currentThemeDef?.accent2 ?? "#7C5CFF" }}
											/>
										</span>
										<RadixSelect.Value />
									</span>
									<RadixSelect.Icon>
										<ChevronDown size={14} className="text-text-tertiary" />
									</RadixSelect.Icon>
								</RadixSelect.Trigger>
								<RadixSelect.Portal>
									<RadixSelect.Content
										className="z-50 max-h-72 w-(--radix-select-trigger-width) overflow-auto rounded-lg border border-border bg-surface-1 p-1 shadow-xl"
										position="popper"
										sideOffset={4}
										align="start"
									>
										<RadixSelect.Viewport>
											{THEME_GROUPS.map((group) => {
												const groupThemes = THEMES.filter((t) => t.group === group.key);
												if (groupThemes.length === 0) return null;
												return (
													<RadixSelect.Group key={group.key}>
														<RadixSelect.Label className="px-2 pt-2 pb-1 text-[11px] font-medium uppercase tracking-wider text-text-tertiary">
															{group.label}
														</RadixSelect.Label>
														{groupThemes.map((theme) => (
															<RadixSelect.Item
																key={theme.id}
																value={theme.id}
																className="flex cursor-pointer items-center gap-2.5 rounded-md px-2 py-1.5 text-[13px] text-text-secondary outline-none data-highlighted:bg-surface-3 data-highlighted:text-text-primary data-[state=checked]:text-text-primary"
																onMouseEnter={() => previewThemeId(theme.id)}
																onFocus={() => previewThemeId(theme.id)}
															>
																<span className="flex shrink-0 h-5 w-10 rounded overflow-hidden border border-border">
																	<span className="flex-1" style={{ background: theme.surface }} />
																	<span className="flex-1" style={{ background: theme.accent }} />
																	<span className="flex-1" style={{ background: theme.accent2 }} />
																</span>
																<RadixSelect.ItemText>{theme.label}</RadixSelect.ItemText>
																<RadixSelect.ItemIndicator className="ml-auto">
																	<Check size={14} className="text-accent-2" />
																</RadixSelect.ItemIndicator>
															</RadixSelect.Item>
														))}
													</RadixSelect.Group>
												);
											})}
										</RadixSelect.Viewport>
									</RadixSelect.Content>
								</RadixSelect.Portal>
							</RadixSelect.Root>
						</div>

						<h6 className="text-[12px] font-semibold uppercase tracking-wider text-text-secondary mt-5 mb-2">
							Layout
						</h6>
						<Button size="sm" onClick={resetLayoutCustomizations}>
							Reset layout
						</Button>
						<p className="text-text-secondary text-[13px] mt-2 mb-0">
							Reset sidebar, split pane, and terminal resize customizations back to their defaults.
						</p>
					</div>
					<div data-settings-section="project" />
					<div className="sticky top-0 -mx-5 px-5 pt-4 pb-2 bg-surface-1 z-10">
						<h2 className="flex items-center gap-2 text-base font-semibold text-text-primary m-0">
							<FolderOpen size={16} className="text-text-secondary" />
							Project
						</h2>
					</div>
					<p
						className="text-text-secondary font-mono text-xs m-0 mb-3 break-all"
						style={{ cursor: config?.projectConfigPath ? "pointer" : undefined }}
						onClick={() => {
							if (config?.projectConfigPath) {
								handleOpenFilePath(config.projectConfigPath);
							}
						}}
					>
						{config?.projectConfigPath
							? formatPathForDisplay(config.projectConfigPath)
							: "<project>/.cline/kanban/config.json"}
						{config?.projectConfigPath ? <ExternalLink size={12} className="inline ml-1.5 align-middle" /> : null}
					</p>
					<div className="rounded-lg border border-border bg-surface-0 px-4 py-3 mb-4">
						<div className="flex items-center justify-between mb-2">
							<h6
								ref={shortcutsSectionRef}
								className="text-[12px] font-semibold uppercase tracking-wider text-text-secondary m-0"
							>
								Script shortcuts
							</h6>
							<Button
								variant="ghost"
								size="sm"
								icon={<Plus size={14} />}
								onClick={() => {
									setShortcuts((current) => {
										const nextLabel = getNextShortcutLabel(current, "Run");
										setPendingShortcutScrollIndex(current.length);
										return [
											...current,
											{
												label: nextLabel,
												command: "",
												icon: "play",
											},
										];
									});
								}}
								disabled={controlsDisabled}
							>
								Add
							</Button>
						</div>

						{shortcuts.map((shortcut, shortcutIndex) => (
							<div
								key={shortcutIndex}
								ref={(node) => {
									shortcutRowRefs.current[shortcutIndex] = node;
								}}
								className="grid gap-2 mb-1"
								style={{
									gridTemplateColumns: "max-content 1fr 2fr auto",
								}}
							>
								<ShortcutIconPicker
									value={shortcut.icon}
									onSelect={(icon) =>
										setShortcuts((current) =>
											current.map((item, itemIndex) =>
												itemIndex === shortcutIndex ? { ...item, icon } : item,
											),
										)
									}
								/>
								<input
									value={shortcut.label}
									onChange={(event) =>
										setShortcuts((current) =>
											current.map((item, itemIndex) =>
												itemIndex === shortcutIndex ? { ...item, label: event.target.value } : item,
											),
										)
									}
									placeholder="Label"
									className="h-7 w-full rounded-md border border-border bg-surface-2 px-2 text-xs text-text-primary placeholder:text-text-tertiary focus:border-border-focus focus:outline-none"
								/>
								<input
									value={shortcut.command}
									onChange={(event) =>
										setShortcuts((current) =>
											current.map((item, itemIndex) =>
												itemIndex === shortcutIndex ? { ...item, command: event.target.value } : item,
											),
										)
									}
									placeholder="Command"
									className="h-7 w-full rounded-md border border-border bg-surface-2 px-2 text-xs text-text-primary placeholder:text-text-tertiary focus:border-border-focus focus:outline-none"
								/>
								<Button
									variant="ghost"
									size="sm"
									icon={<X size={14} />}
									aria-label={`Remove shortcut ${shortcut.label}`}
									onClick={() =>
										setShortcuts((current) => current.filter((_, itemIndex) => itemIndex !== shortcutIndex))
									}
								/>
							</div>
						))}
						{shortcuts.length === 0 ? (
							<p className="text-text-secondary text-[13px]">No shortcuts configured.</p>
						) : null}
					</div>

					<div data-settings-section="preview" />
					<div className="sticky top-0 -mx-5 px-5 pt-4 pb-2 bg-surface-1 z-10">
						<h2 className="flex items-center gap-2 text-base font-semibold text-text-primary m-0">
							<Globe size={16} className="text-text-secondary" />
							Preview
						</h2>
					</div>
					<p className="text-text-secondary text-[13px] mt-0 mb-3">
						Project defaults for task preview environments. Nothing on this page starts anything: an environment
						is allocated only when an operator presses Start environment in that task's Preview pane, and a task
						may override every field here except the runner image and the resource limits.
					</p>
					<div className="rounded-lg border border-border bg-surface-0 px-4 py-3 mb-4">
						<PreviewProfileSettings workspaceId={workspaceId} open={open} />
					</div>

					{saveError ? (
						<div className="flex gap-2 rounded-md border border-status-red/30 bg-status-red/5 p-3 text-[13px]">
							<span className="text-text-primary">{saveError}</span>
						</div>
					) : null}
				</div>
			</div>
			<DialogFooter>
				<Button
					size="sm"
					variant="ghost"
					className="mr-auto mt-[3px]"
					icon={<ExternalLink size={14} />}
					onClick={() => window.open("https://docs.cline.bot/kanban/overview", "_blank")}
				>
					Read the docs
				</Button>
				<Button onClick={() => handleDialogOpenChange(false)} disabled={controlsDisabled}>
					Cancel
				</Button>
				<Button
					variant="primary"
					onClick={() => void handleSave()}
					disabled={controlsDisabled || !hasUnsavedChanges}
				>
					Save
				</Button>
			</DialogFooter>
		</Dialog>
	);
}
