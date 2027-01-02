import type { ReactNode } from "react";
import { act, createContext, useContext } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { RuntimeSettingsDialog } from "@/components/runtime-settings-dialog";
import { agentDefinitionTestDefaults } from "@/runtime/agent-definition-test-defaults";
import type { RuntimeConfigResponse } from "@/runtime/types";

/*
 * Radix Select depends on pointer-capture APIs that jsdom lacks.
 * Replace it with a minimal native <select> so the theme-picker tests
 * can exercise onValueChange without fighting jsdom limitations.
 */
const RadixSelectCtx = createContext<{
	value: string;
	onValueChange: (v: string) => void;
}>({ value: "", onValueChange: () => {} });

vi.mock("@radix-ui/react-select", () => ({
	Root: ({
		value,
		onValueChange,
		children,
	}: {
		value: string;
		onValueChange: (v: string) => void;
		children: ReactNode;
	}) => {
		const open = false;
		return (
			<RadixSelectCtx.Provider value={{ value, onValueChange }}>
				<div data-radix-select-root="" data-state={open ? "open" : "closed"} data-open-setter={String(open)}>
					{typeof children === "function" ? null : children}
				</div>
			</RadixSelectCtx.Provider>
		);
	},
	Trigger: ({ children, ...props }: { children: ReactNode; "aria-label"?: string }) => {
		return (
			<button type="button" {...props} data-radix-select-trigger="">
				{children}
			</button>
		);
	},
	Value: ({ placeholder }: { placeholder?: string }) => {
		const ctx = useContext(RadixSelectCtx);
		return <span>{ctx.value || placeholder}</span>;
	},
	Icon: ({ children }: { children: ReactNode }) => <span>{children}</span>,
	Portal: ({ children }: { children: ReactNode }) => <>{children}</>,
	Content: ({ children }: { children: ReactNode }) => <div data-radix-select-content="">{children}</div>,
	ScrollUpButton: () => null,
	ScrollDownButton: () => null,
	Viewport: ({ children }: { children: ReactNode }) => <div>{children}</div>,
	Group: ({ children }: { children: ReactNode }) => <div>{children}</div>,
	Label: ({ children }: { children: ReactNode }) => <div>{children}</div>,
	Separator: () => <hr />,
	Item: ({ value, children, ...rest }: { value: string; children: ReactNode }) => {
		const ctx = useContext(RadixSelectCtx);
		return (
			<button
				type="button"
				role="option"
				aria-label={value}
				data-radix-select-item=""
				onClick={() => ctx.onValueChange(value)}
				{...rest}
			>
				{children}
			</button>
		);
	},
	ItemText: ({ children }: { children: ReactNode }) => <span>{children}</span>,
	ItemIndicator: ({ children }: { children: ReactNode }) => <span>{children}</span>,
}));

const resetLayoutCustomizationsMock = vi.hoisted(() => vi.fn());
const saveConfigMock = vi.hoisted(() => vi.fn(async (_nextConfig: Record<string, unknown>) => true));
const clineSetupSectionOnSavedRef = vi.hoisted(() => ({
	onSaved: null as null | (() => void),
}));

vi.mock("@runtime-agent-catalog", () => ({
	getRuntimeAgentCatalogEntry: vi.fn((agentId: string) => ({
		id: agentId,
		installUrl: null,
		autonomousArgs: [],
	})),
	getRuntimeLaunchSupportedAgentCatalog: vi.fn(() => [
		{ id: "cline", label: "Cline", binary: "cline" },
		{ id: "claude", label: "Claude Code", binary: "claude" },
	]),
}));

vi.mock("@runtime-shortcuts", () => ({
	areRuntimeProjectShortcutsEqual: vi.fn(() => true),
}));

vi.mock("@/components/shared/cline-setup-section", () => ({
	ClineSetupSection: ({ onSaved }: { onSaved?: () => void }) => {
		clineSetupSectionOnSavedRef.onSaved = onSaved ?? null;
		return null;
	},
}));

vi.mock("@/hooks/use-runtime-settings-cline-controller", () => ({
	useRuntimeSettingsClineController: () => ({
		currentProviderSettings: {
			providerId: "anthropic",
			modelId: "claude-3-7-sonnet",
			baseUrl: null,
			reasoningEffort: null,
			apiKeyConfigured: true,
			oauthProvider: null,
			oauthAccessTokenConfigured: false,
			oauthRefreshTokenConfigured: false,
			oauthAccountId: null,
			oauthExpiresAt: null,
		},
		hasUnsavedChanges: false,
		providerId: "anthropic",
		saveProviderSettings: vi.fn(async () => ({ ok: true })),
	}),
}));

vi.mock("@/hooks/use-runtime-settings-cline-mcp-controller", () => ({
	useRuntimeSettingsClineMcpController: () => ({
		hasUnsavedChanges: false,
		saveMcpSettings: vi.fn(async () => ({ ok: true })),
	}),
}));

vi.mock("@/resize/layout-customizations", () => ({
	useLayoutCustomizations: () => ({
		layoutResetNonce: 0,
		resetLayoutCustomizations: resetLayoutCustomizationsMock,
	}),
}));

vi.mock("@/runtime/use-runtime-config", () => ({
	useRuntimeConfig: (_open: boolean, _workspaceId: string | null, initialConfig?: RuntimeConfigResponse | null) => ({
		config: initialConfig ?? null,
		isLoading: false,
		isSaving: false,
		refresh: vi.fn(),
		save: saveConfigMock,
	}),
}));

vi.mock("@/runtime/runtime-config-query", () => ({
	openFileOnHost: vi.fn(async () => undefined),
}));

vi.mock("@/runtime/kanbani-mcp", () => ({
	fetchKanbaniMcpSettings: vi.fn(async () => ({ enabled: false, path: "/tmp/kanban/mcp-settings.json" })),
	saveKanbaniMcpSettings: vi.fn(async (_workspaceId: string | null, enabled: boolean) => ({
		enabled,
		path: "/tmp/kanban/mcp-settings.json",
	})),
}));

vi.mock("@/utils/notification-permission", () => ({
	getBrowserNotificationPermission: () => "unsupported",
	requestBrowserNotificationPermission: vi.fn(async () => "unsupported"),
}));

function findButtonByText(container: ParentNode, text: string): HTMLButtonElement | null {
	return (Array.from(container.querySelectorAll("button")).find((button) => button.textContent?.trim() === text) ??
		null) as HTMLButtonElement | null;
}

function findButtonByAriaLabel(container: ParentNode, ariaLabel: string): HTMLButtonElement | null {
	return (Array.from(container.querySelectorAll("button")).find(
		(button) => button.getAttribute("aria-label") === ariaLabel,
	) ?? null) as HTMLButtonElement | null;
}

const savedClineOauthConfig = {
	selectedAgentId: "cline",
	selectedShortcutLabel: null,
	agentAutonomousModeEnabled: true,
	readyForReviewNotificationsEnabled: false,
	effectiveCommand: "cline",
	detectedCommands: [],
	shortcuts: [],
	commitPromptTemplate: "",
	openPrPromptTemplate: "",
	commitPromptTemplateDefault: "",
	openPrPromptTemplateDefault: "",
	globalConfigPath: null,
	projectConfigPath: null,
	agents: [
		{
			id: "cline",
			label: "Cline",
			binary: "cline",
			command: "cline",
			installed: true,
			...agentDefinitionTestDefaults,
		},
		{
			id: "claude",
			label: "Claude Code",
			binary: "claude",
			command: "claude",
			installed: true,
			...agentDefinitionTestDefaults,
		},
	],
	clineProviderSettings: {
		providerId: null,
		modelId: "cline-sonnet",
		baseUrl: null,
		reasoningEffort: null,
		apiKeyConfigured: false,
		oauthProvider: "cline",
		oauthAccessTokenConfigured: true,
		oauthRefreshTokenConfigured: true,
		oauthAccountId: "acc-1",
		oauthExpiresAt: 1_800_000_000_000,
	},
	reliableCompletion: {
		enabled: false,
		reviewRequired: false,
		checksRequired: false,
		pushRequired: false,
		dispatchEnabled: false,
		workerLimit: 1,
	},
} as unknown as RuntimeConfigResponse;

describe("RuntimeSettingsDialog", () => {
	let container: HTMLDivElement;
	let root: Root;
	let previousActEnvironment: boolean | undefined;

	beforeEach(() => {
		resetLayoutCustomizationsMock.mockReset();
		clineSetupSectionOnSavedRef.onSaved = null;
		window.localStorage.clear();
		document.documentElement.removeAttribute("data-theme");
		previousActEnvironment = (globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean })
			.IS_REACT_ACT_ENVIRONMENT;
		(globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
		container = document.createElement("div");
		document.body.appendChild(container);
		root = createRoot(container);
	});

	afterEach(() => {
		act(() => {
			root.unmount();
		});
		container.remove();
		document.body.innerHTML = "";
		window.localStorage.clear();
		document.documentElement.removeAttribute("data-theme");
		if (previousActEnvironment === undefined) {
			delete (globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT;
		} else {
			(globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT =
				previousActEnvironment;
		}
	});

	it("does not render support actions inside settings", async () => {
		await act(async () => {
			root.render(
				<RuntimeSettingsDialog
					open={true}
					workspaceId={"workspace-1"}
					initialConfig={savedClineOauthConfig}
					onOpenChange={() => {}}
				/>,
			);
		});

		expect(findButtonByText(document.body, "Send feedback")).toBeNull();
		expect(findButtonByText(document.body, "Report issue")).toBeNull();
	});

	it("calls the layout reset callback when reset layout is clicked", async () => {
		await act(async () => {
			root.render(
				<RuntimeSettingsDialog
					open={true}
					workspaceId={"workspace-1"}
					initialConfig={savedClineOauthConfig}
					onOpenChange={() => {}}
				/>,
			);
		});

		const resetButton = findButtonByText(document.body, "Reset layout");
		expect(resetButton).toBeInstanceOf(HTMLButtonElement);

		await act(async () => {
			resetButton?.click();
		});

		expect(resetLayoutCustomizationsMock).toHaveBeenCalledTimes(1);
	});

	it("enables save on theme change and reverts preview on cancel", async () => {
		const handleOpenChange = vi.fn();
		await act(async () => {
			root.render(
				<RuntimeSettingsDialog
					open={true}
					workspaceId={"workspace-1"}
					initialConfig={savedClineOauthConfig}
					onOpenChange={handleOpenChange}
				/>,
			);
		});

		const saveButton = findButtonByText(document.body, "Save");
		const cancelButton = findButtonByText(document.body, "Cancel");
		const themeSelectTrigger = findButtonByAriaLabel(document.body, "Theme");

		expect(saveButton).toBeInstanceOf(HTMLButtonElement);
		expect(cancelButton).toBeInstanceOf(HTMLButtonElement);
		expect(themeSelectTrigger).toBeInstanceOf(HTMLButtonElement);
		expect(saveButton?.disabled).toBe(true);
		expect(themeSelectTrigger?.className).toContain("cursor-pointer");
		expect(themeSelectTrigger?.parentElement?.parentElement?.className).toContain("w-1/2");

		// The mock Radix Select renders items as buttons with role="option".
		// Click the Graphite option to trigger onValueChange.
		const graphiteOption = Array.from(document.querySelectorAll('[role="option"]')).find((el) =>
			el.textContent?.includes("Graphite"),
		) as HTMLElement | undefined;
		expect(graphiteOption).toBeTruthy();
		await act(async () => {
			graphiteOption?.click();
		});

		expect(document.documentElement.getAttribute("data-theme")).toBe("graphite");
		expect(saveButton?.disabled).toBe(false);
		expect(window.localStorage.getItem("kanban.theme")).toBeNull();

		await act(async () => {
			cancelButton?.click();
		});

		expect(handleOpenChange).toHaveBeenCalledWith(false);
		expect(window.localStorage.getItem("kanban.theme")).toBeNull();
		expect(document.documentElement.getAttribute("data-theme")).toBeNull();
	});

	it("persists theme selection only after clicking save", async () => {
		const handleOpenChange = vi.fn();
		await act(async () => {
			root.render(
				<RuntimeSettingsDialog
					open={true}
					workspaceId={"workspace-1"}
					initialConfig={savedClineOauthConfig}
					onOpenChange={handleOpenChange}
				/>,
			);
		});

		const saveButton = findButtonByText(document.body, "Save");

		expect(saveButton).toBeInstanceOf(HTMLButtonElement);

		// Click the Graphite option to trigger onValueChange.
		const graphiteOption = Array.from(document.querySelectorAll('[role="option"]')).find((el) =>
			el.textContent?.includes("Graphite"),
		) as HTMLElement | undefined;
		expect(graphiteOption).toBeTruthy();
		await act(async () => {
			graphiteOption?.click();
		});

		expect(window.localStorage.getItem("kanban.theme")).toBeNull();

		await act(async () => {
			saveButton?.click();
		});

		expect(handleOpenChange).toHaveBeenCalledWith(false);
		expect(window.localStorage.getItem("kanban.theme")).toBe("graphite");
		expect(document.documentElement.getAttribute("data-theme")).toBe("graphite");
	});

	it("forwards cline setup saves to the dialog onSaved callback", async () => {
		const handleSaved = vi.fn();
		await act(async () => {
			root.render(
				<RuntimeSettingsDialog
					open={true}
					workspaceId={"workspace-1"}
					initialConfig={savedClineOauthConfig}
					onOpenChange={() => {}}
					onSaved={handleSaved}
				/>,
			);
		});

		expect(clineSetupSectionOnSavedRef.onSaved).toBeTypeOf("function");

		await act(async () => {
			clineSetupSectionOnSavedRef.onSaved?.();
		});

		expect(handleSaved).toHaveBeenCalledTimes(1);
	});
	it.each([
		{ stored: null, draft: "2", expected: 2 },
		{ stored: 2, draft: "", expected: null },
	])("saves concurrency override $draft from $stored", async ({ stored, draft, expected }) => {
		saveConfigMock.mockClear();
		await act(async () => {
			root.render(
				<RuntimeSettingsDialog
					open={true}
					workspaceId="workspace-1"
					initialConfig={{ ...savedClineOauthConfig, clineConcurrencyLimit: stored }}
					onOpenChange={() => {}}
				/>,
			);
		});
		const input = document.querySelector<HTMLInputElement>("#cline-concurrency-limit");
		expect(input).toBeInstanceOf(HTMLInputElement);
		await act(async () => {
			if (!input) throw new Error("Missing concurrency field");
			Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set?.call(input, draft);
			input.dispatchEvent(new Event("input", { bubbles: true }));
		});
		const save = findButtonByText(document.body, "Save");
		expect(save?.disabled).toBe(false);
		await act(async () => {
			save?.click();
		});
		expect(saveConfigMock).toHaveBeenCalledWith(expect.objectContaining({ clineConcurrencyLimit: expected }));
	});

	it("persists the same concurrency override when a terminal agent is selected", async () => {
		saveConfigMock.mockClear();
		await act(async () => {
			root.render(
				<RuntimeSettingsDialog
					open={true}
					workspaceId="workspace-1"
					initialConfig={{ ...savedClineOauthConfig, selectedAgentId: "claude", clineConcurrencyLimit: null }}
					onOpenChange={() => {}}
				/>,
			);
		});
		const input = document.querySelector<HTMLInputElement>("#cline-concurrency-limit");
		expect(input).toBeInstanceOf(HTMLInputElement);
		expect(document.body.textContent).toContain("Concurrent agent turns per model");
		await act(async () => {
			if (!input) throw new Error("Missing model concurrency field");
			Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set?.call(input, "4");
			input.dispatchEvent(new Event("input", { bubbles: true }));
		});
		await act(async () => {
			findButtonByText(document.body, "Save")?.click();
		});
		expect(saveConfigMock).toHaveBeenCalledWith(expect.objectContaining({ clineConcurrencyLimit: 4 }));
	});

	it("blocks an invalid concurrency override before saving any configuration", async () => {
		saveConfigMock.mockClear();
		await act(async () => {
			root.render(
				<RuntimeSettingsDialog
					open={true}
					workspaceId="workspace-1"
					initialConfig={savedClineOauthConfig}
					onOpenChange={() => {}}
				/>,
			);
		});
		const input = document.querySelector<HTMLInputElement>("#cline-concurrency-limit");
		await act(async () => {
			if (!input) throw new Error("Missing concurrency field");
			Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set?.call(input, "0");
			input.dispatchEvent(new Event("input", { bubbles: true }));
		});
		await act(async () => {
			findButtonByText(document.body, "Save")?.click();
		});
		expect(saveConfigMock).not.toHaveBeenCalled();
		expect(document.body.textContent).toContain("Model concurrency limit must be an integer between 1 and 64");
	});

	it("saves the task agent system prompt from the Prompts section System variant", async () => {
		saveConfigMock.mockClear();
		await act(async () => {
			root.render(
				<RuntimeSettingsDialog
					open={true}
					workspaceId="workspace-1"
					initialConfig={{ ...savedClineOauthConfig, taskAgentSystemPrompt: "" }}
					onOpenChange={() => {}}
				/>,
			);
		});
		// The Prompts section has a variant selector; switch to "System".
		const variantSelect = Array.from(document.querySelectorAll("select")).find((sel) =>
			Array.from(sel.querySelectorAll("option")).some((opt) => opt.value === "system"),
		) as HTMLSelectElement | undefined;
		expect(variantSelect).toBeTruthy();
		await act(async () => {
			if (!variantSelect) throw new Error("Missing variant select");
			Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, "value")?.set?.call(variantSelect, "system");
			variantSelect.dispatchEvent(new Event("change", { bubbles: true }));
		});
		const textarea = document.querySelector<HTMLTextAreaElement>("textarea");
		expect(textarea).toBeInstanceOf(HTMLTextAreaElement);
		expect(document.body.textContent).toContain("Prompts");
		await act(async () => {
			if (!textarea) throw new Error("Missing prompt textarea");
			Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")?.set?.call(
				textarea,
				"Always run tests.",
			);
			textarea.dispatchEvent(new Event("input", { bubbles: true }));
		});
		const save = findButtonByText(document.body, "Save");
		expect(save?.disabled).toBe(false);
		await act(async () => {
			save?.click();
		});
		expect(saveConfigMock).toHaveBeenCalledWith(
			expect.objectContaining({ taskAgentSystemPrompt: "Always run tests." }),
		);
	});

	// ── AUTOREV-02: global auto-review settings and Prompts UI ──────────────

	const autoReviewConfig = {
		...savedClineOauthConfig,
		autoReviewHarnessId: null,
		autoReviewMaxIterations: 8,
		autoReviewCanApprove: false,
		autoReviewPromptTemplate: "Review the PR: {{pr_url}}",
		autoReviewPromptTemplateDefault: "Default auto-review template",
		autoReviewRolloutMode: "off" as const,
		reviewHarnessCatalog: {
			harnesses: [
				{
					id: "pi",
					label: "Pi",
					binary: "pi",
					available: true,
					capabilities: ["read-only-diff", "exact-head-file-read", "bounded-output", "structured-verdict"],
					blocker: null,
				},
				{
					id: "vibe",
					label: "Mistral Vibe",
					binary: "vibe",
					available: false,
					capabilities: [],
					blocker: "Mistral Vibe has no audited read-only reviewer adapter yet.",
				},
			],
		},
	} as unknown as RuntimeConfigResponse;

	it("shows Task agent harness (default) when no global harness is selected", async () => {
		await act(async () => {
			root.render(
				<RuntimeSettingsDialog
					open={true}
					workspaceId="workspace-1"
					initialConfig={autoReviewConfig}
					onOpenChange={() => {}}
				/>,
			);
		});
		const select = document.querySelector<HTMLSelectElement>("#auto-review-harness");
		expect(select).toBeInstanceOf(HTMLSelectElement);
		expect(select?.value).toBe("");
		const defaultOption = Array.from(select?.querySelectorAll("option") ?? []).find(
			(opt) => opt.textContent === "Task agent harness (default)",
		);
		expect(defaultOption).toBeTruthy();
		expect(document.body.textContent).toContain("Default auto-review harness");
	});

	it("marks unavailable harnesses as disabled with their blocker", async () => {
		await act(async () => {
			root.render(
				<RuntimeSettingsDialog
					open={true}
					workspaceId="workspace-1"
					initialConfig={autoReviewConfig}
					onOpenChange={() => {}}
				/>,
			);
		});
		const select = document.querySelector<HTMLSelectElement>("#auto-review-harness");
		const vibeOption = Array.from(select?.querySelectorAll("option") ?? []).find((opt) =>
			opt.textContent?.includes("Mistral Vibe"),
		) as HTMLOptionElement | undefined;
		expect(vibeOption).toBeTruthy();
		expect(vibeOption?.disabled).toBe(true);
		expect(vibeOption?.textContent).toContain("unavailable");
	});

	it("validates max review/repair iterations 1-64 before saving", async () => {
		saveConfigMock.mockClear();
		await act(async () => {
			root.render(
				<RuntimeSettingsDialog
					open={true}
					workspaceId="workspace-1"
					initialConfig={autoReviewConfig}
					onOpenChange={() => {}}
				/>,
			);
		});
		const input = document.querySelector<HTMLInputElement>("#auto-review-max-iterations");
		expect(input).toBeInstanceOf(HTMLInputElement);
		await act(async () => {
			if (!input) throw new Error("Missing max iterations field");
			Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set?.call(input, "0");
			input.dispatchEvent(new Event("input", { bubbles: true }));
		});
		await act(async () => {
			findButtonByText(document.body, "Save")?.click();
		});
		expect(saveConfigMock).not.toHaveBeenCalled();
		expect(document.body.textContent).toContain("Max review/repair iterations must be an integer between 1 and 64");
	});

	it("saves only changed auto-review fields", async () => {
		saveConfigMock.mockClear();
		await act(async () => {
			root.render(
				<RuntimeSettingsDialog
					open={true}
					workspaceId="workspace-1"
					initialConfig={autoReviewConfig}
					onOpenChange={() => {}}
				/>,
			);
		});
		// Change only the max iterations field.
		const input = document.querySelector<HTMLInputElement>("#auto-review-max-iterations");
		await act(async () => {
			if (!input) throw new Error("Missing max iterations field");
			Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set?.call(input, "12");
			input.dispatchEvent(new Event("input", { bubbles: true }));
		});
		const save = findButtonByText(document.body, "Save");
		expect(save?.disabled).toBe(false);
		await act(async () => {
			save?.click();
		});
		expect(saveConfigMock).toHaveBeenCalledWith(expect.objectContaining({ autoReviewMaxIterations: 12 }));
		const callArg = saveConfigMock.mock.calls[0]?.[0];
		expect(callArg?.autoReviewHarnessId).toBeUndefined();
		expect(callArg?.autoReviewCanApprove).toBeUndefined();
		expect(callArg?.autoReviewPromptTemplate).toBeUndefined();
	});

	it("approval checkbox defaults off and helper text does not imply merge or completion", async () => {
		await act(async () => {
			root.render(
				<RuntimeSettingsDialog
					open={true}
					workspaceId="workspace-1"
					initialConfig={autoReviewConfig}
					onOpenChange={() => {}}
				/>,
			);
		});
		const checkbox = document.querySelector<HTMLButtonElement>("#auto-review-can-approve");
		expect(checkbox).toBeInstanceOf(HTMLButtonElement);
		expect(checkbox?.getAttribute("data-state")).toBe("unchecked");
		const helperText = document.body.textContent;
		expect(helperText).toContain("Reviewer can approve PR");
		expect(helperText).toContain("does not enable REQUEST_CHANGES, merging, or task completion");
	});

	it("shows Auto review variant in Prompts with all documented variables", async () => {
		await act(async () => {
			root.render(
				<RuntimeSettingsDialog
					open={true}
					workspaceId="workspace-1"
					initialConfig={autoReviewConfig}
					onOpenChange={() => {}}
				/>,
			);
		});
		const autoReviewOption = Array.from(document.querySelectorAll("option")).find(
			(opt) => opt.value === "autoReview",
		) as HTMLOptionElement | undefined;
		expect(autoReviewOption).toBeTruthy();
		expect(autoReviewOption?.textContent).toBe("Auto review");
	});

	it("documents all auto-review prompt variables with copyable tokens", async () => {
		await act(async () => {
			root.render(
				<RuntimeSettingsDialog
					open={true}
					workspaceId="workspace-1"
					initialConfig={autoReviewConfig}
					onOpenChange={() => {}}
				/>,
			);
		});
		// Switch to the autoReview variant.
		const variantSelect = Array.from(document.querySelectorAll("select")).find((sel) =>
			Array.from(sel.querySelectorAll("option")).some((opt) => opt.value === "autoReview"),
		) as HTMLSelectElement | undefined;
		expect(variantSelect).toBeTruthy();
		await act(async () => {
			if (!variantSelect) throw new Error("Missing variant select");
			Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, "value")?.set?.call(variantSelect, "autoReview");
			variantSelect.dispatchEvent(new Event("change", { bubbles: true }));
		});
		const bodyText = document.body.textContent;
		for (const token of [
			"{{pr_url}}",
			"{{repository}}",
			"{{head_branch}}",
			"{{base_branch}}",
			"{{head_sha}}",
			"{{base_sha}}",
			"{{ci_summary}}",
		]) {
			expect(bodyText).toContain(token);
		}
	});

	it("no hard-coded Vibe default appears in the auto-review harness helper text", async () => {
		await act(async () => {
			root.render(
				<RuntimeSettingsDialog
					open={true}
					workspaceId="workspace-1"
					initialConfig={autoReviewConfig}
					onOpenChange={() => {}}
				/>,
			);
		});
		const bodyText = document.body.textContent;
		expect(bodyText).toContain("There is no hard-coded Vibe default");
		expect(bodyText).toContain("Kanban never silently substitutes another harness");
	});
});
