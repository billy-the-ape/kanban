// ER-06: the Share preview dialog.
//
// The pane's share surface is a read + two explicit mutations: it shows what the
// policy allows, creates one bounded grant, and revokes grants on request. This
// suite drives the dialog through the real `usePreviewSharing` hook with a
// mocked tRPC client, so the wiring (not just the markup) is what gets tested.
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { PreviewShareDialog } from "@/components/detail-panels/preview-share-dialog";
import { usePreviewSharing } from "@/hooks/use-preview-sharing";
import type {
	RuntimePreviewShareCreateResponse,
	RuntimePreviewShareListResponse,
	RuntimePreviewSharePolicyResponse,
	RuntimePreviewShareRevokeResponse,
} from "@/runtime/types";

const api = vi.hoisted(() => ({
	getSharePolicy: vi.fn(),
	listEnvironmentShares: vi.fn(),
	shareEnvironment: vi.fn(),
	revokeEnvironmentShare: vi.fn(),
}));
const showAppToast = vi.hoisted(() => vi.fn());
const notifyError = vi.hoisted(() => vi.fn());

vi.mock("@/runtime/trpc-client", () => ({
	getRuntimeTrpcClient: () => ({
		preview: {
			getSharePolicy: { query: api.getSharePolicy },
			listEnvironmentShares: { query: api.listEnvironmentShares },
			shareEnvironment: { mutate: api.shareEnvironment },
			revokeEnvironmentShare: { mutate: api.revokeEnvironmentShare },
		},
	}),
}));

vi.mock("@/components/app-toaster", () => ({
	showAppToast,
	notifyError,
}));

const policyResponse: RuntimePreviewSharePolicyResponse = {
	ok: true,
	enabled: true,
	reason: null,
	audiences: [
		{ id: "tailnet", label: "Tailnet members", network: "tailnet" },
		{ id: "wan-staging", label: "Staging WAN", network: "wan" },
	],
	maxGrantLifetimeMs: 86_400_000,
};

const grantsResponse: RuntimePreviewShareListResponse = {
	ok: true,
	taskId: "task-1",
	grants: [
		{
			id: "share-active",
			audienceId: "tailnet",
			audienceLabel: "Tailnet members",
			generationId: "gen-1",
			createdAt: 1,
			expiresAt: Date.now() + 3_600_000,
			state: "active",
		},
		{
			id: "share-revoked",
			audienceId: "wan-staging",
			audienceLabel: "Staging WAN",
			generationId: "gen-1",
			createdAt: 1,
			expiresAt: Date.now() - 1000,
			state: "revoked",
		},
	],
	reason: null,
};

let container: HTMLDivElement;
let root: ReturnType<typeof createRoot>;

function Harness({ open }: { open: boolean }): React.ReactElement {
	const sharing = usePreviewSharing({ workspaceId: "ws-1", taskId: "task-1", visible: true });
	return <PreviewShareDialog open={open} onOpenChange={vi.fn()} sharing={sharing} />;
}

async function render(open = true): Promise<void> {
	await act(async () => {
		root.render(<Harness open={open} />);
	});
	await act(async () => {
		for (let attempt = 0; attempt < 12; attempt += 1) {
			await Promise.resolve();
		}
	});
}

function byAttr(name: string): HTMLElement | null {
	return document.body.querySelector(`[${name}]`);
}

function bySelector(selector: string): HTMLElement | null {
	return document.body.querySelector(selector);
}

function click(element: Element | null): void {
	expect(element).not.toBeNull();
	act(() => {
		(element as HTMLElement).dispatchEvent(new MouseEvent("click", { bubbles: true }));
	});
}

beforeEach(() => {
	(globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
	container = document.createElement("div");
	document.body.appendChild(container);
	root = createRoot(container);
	api.getSharePolicy.mockResolvedValue(policyResponse);
	api.listEnvironmentShares.mockResolvedValue(grantsResponse);
	api.shareEnvironment.mockResolvedValue({
		ok: true,
		taskId: "task-1",
		shareId: "share-new",
		url: "https://abc.preview.test/__kanban/share#token-fragment",
		expiresAt: Date.now() + 3_600_000,
		reason: null,
	} satisfies RuntimePreviewShareCreateResponse);
	api.revokeEnvironmentShare.mockResolvedValue({
		ok: true,
		taskId: "task-1",
		shareId: "share-active",
		revoked: true,
		reason: null,
	} satisfies RuntimePreviewShareRevokeResponse);
	Object.defineProperty(navigator, "clipboard", {
		value: { writeText: vi.fn().mockResolvedValue(undefined) },
		configurable: true,
	});
});

afterEach(() => {
	act(() => root.unmount());
	container.remove();
	document.body.innerHTML = "";
	vi.restoreAllMocks();
	vi.clearAllMocks();
});

describe("PreviewShareDialog", () => {
	it("shows the policy's own reason when sharing is off", async () => {
		api.getSharePolicy.mockResolvedValue({
			ok: true,
			enabled: false,
			reason: "this project is not on the network-sharing allowlist.",
			audiences: [],
			maxGrantLifetimeMs: null,
		});
		await render();
		expect(byAttr("data-preview-share-disabled")?.textContent).toContain("allowlist");
		expect(byAttr("data-preview-share-create")).toBeNull();
	});

	it("creates a share link with the chosen audience and lifetime, then shows it", async () => {
		await render();
		// The audiences and the lifetime options come from the policy read.
		const audienceSelect = byAttr("data-preview-share-audience");
		expect(audienceSelect).not.toBeNull();
		expect(audienceSelect?.querySelectorAll("option")).toHaveLength(2);
		const lifetimeSelect = byAttr("data-preview-share-lifetime");
		expect(lifetimeSelect?.querySelectorAll("option").length).toBeGreaterThan(0);

		click(byAttr("data-preview-share-create"));
		await act(async () => {
			for (let attempt = 0; attempt < 12; attempt += 1) {
				await Promise.resolve();
			}
		});
		expect(api.shareEnvironment).toHaveBeenCalledWith(
			expect.objectContaining({ taskId: "task-1", audienceId: "tailnet", lifetimeMs: 3_600_000 }),
		);
		const link = byAttr("data-preview-share-url");
		expect(link?.textContent).toContain("/__kanban/share#token-fragment");
		expect(showAppToast).toHaveBeenCalledWith(expect.objectContaining({ intent: "success" }));
	});

	it("copies the created link to the clipboard", async () => {
		await render();
		click(byAttr("data-preview-share-create"));
		await act(async () => {
			for (let attempt = 0; attempt < 12; attempt += 1) {
				await Promise.resolve();
			}
		});
		click(byAttr("data-preview-share-copy"));
		await act(async () => {
			for (let attempt = 0; attempt < 12; attempt += 1) {
				await Promise.resolve();
			}
		});
		expect(navigator.clipboard.writeText).toHaveBeenCalledWith(
			"https://abc.preview.test/__kanban/share#token-fragment",
		);
	});

	it("surfaces a refused create with the runtime's reason", async () => {
		api.shareEnvironment.mockResolvedValue({
			ok: false,
			taskId: "task-1",
			shareId: null,
			url: null,
			expiresAt: null,
			reason:
				"WAN sharing requires a preview profile with explicitly approved share-safe exposure (shareSafeForWan).",
		});
		await render();
		// Choose the WAN audience, then create.
		const audienceSelect = byAttr("data-preview-share-audience");
		act(() => {
			(audienceSelect as HTMLSelectElement).value = "wan-staging";
			(audienceSelect as HTMLSelectElement).dispatchEvent(new Event("change", { bubbles: true }));
		});
		click(byAttr("data-preview-share-create"));
		await act(async () => {
			for (let attempt = 0; attempt < 12; attempt += 1) {
				await Promise.resolve();
			}
		});
		expect(notifyError).toHaveBeenCalledWith(expect.stringContaining("share-safe"));
		expect(byAttr("data-preview-share-link")).toBeNull();
	});

	it("lists grants with their state and revokes the active one", async () => {
		await render();
		const active = bySelector('[data-preview-share-grant="share-active"]');
		const revoked = bySelector('[data-preview-share-grant="share-revoked"]');
		expect(active).not.toBeNull();
		expect(revoked).not.toBeNull();
		expect(active?.getAttribute("data-preview-share-state")).toBe("active");
		expect(revoked?.getAttribute("data-preview-share-state")).toBe("revoked");
		// Only the active grant offers a revoke control.
		expect(bySelector('[data-preview-share-revoke="share-active"]')).not.toBeNull();
		expect(bySelector('[data-preview-share-revoke="share-revoked"]')).toBeNull();

		click(bySelector('[data-preview-share-revoke="share-active"]'));
		await act(async () => {
			for (let attempt = 0; attempt < 12; attempt += 1) {
				await Promise.resolve();
			}
		});
		expect(api.revokeEnvironmentShare).toHaveBeenCalledWith({ taskId: "task-1", shareId: "share-active" });
		expect(showAppToast).toHaveBeenCalledWith(expect.objectContaining({ message: "Share access revoked." }));
	});
});
