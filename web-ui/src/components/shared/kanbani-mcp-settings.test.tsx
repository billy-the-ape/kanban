import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { KanbaniMcpSettings } from "@/components/shared/kanbani-mcp-settings";

const api = vi.hoisted(() => ({
	fetchSettings: vi.fn(),
	saveSettings: vi.fn(),
}));

vi.mock("@/runtime/kanbani-mcp", () => ({
	fetchKanbaniMcpSettings: api.fetchSettings,
	saveKanbaniMcpSettings: api.saveSettings,
}));

let container: HTMLDivElement;
let root: ReturnType<typeof createRoot>;

async function renderSettings(): Promise<void> {
	await act(async () => {
		root.render(<KanbaniMcpSettings open workspaceId="ws-1" controlsDisabled={false} />);
	});
	for (let attempt = 0; attempt < 8; attempt += 1) {
		await act(async () => {
			await Promise.resolve();
		});
	}
}

beforeEach(() => {
	(globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
	container = document.createElement("div");
	document.body.appendChild(container);
	root = createRoot(container);
	api.fetchSettings.mockResolvedValue({ enabled: false, path: "/tmp/kanban/mcp-settings.json" });
	api.saveSettings.mockImplementation(async (_workspaceId: string | null, enabled: boolean) => ({
		enabled,
		path: "/tmp/kanban/mcp-settings.json",
	}));
});

afterEach(() => {
	act(() => root.unmount());
	container.remove();
	vi.clearAllMocks();
});

describe("KanbaniMcpSettings", () => {
	it("loads the persisted setting and saves a toggle", async () => {
		await renderSettings();
		const toggle = container.querySelector('[aria-label="Enable Kanbani MCP server"]');
		expect(toggle).toBeInstanceOf(HTMLButtonElement);
		expect(toggle?.getAttribute("data-state")).toBe("unchecked");

		await act(async () => {
			(toggle as HTMLButtonElement).click();
		});
		expect(api.saveSettings).toHaveBeenCalledWith("ws-1", true);
		expect(toggle?.getAttribute("data-state")).toBe("checked");
	});
});
