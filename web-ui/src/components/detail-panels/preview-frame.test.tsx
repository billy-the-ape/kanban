import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { PreviewFrame, type PreviewFrameAuthorization } from "@/components/detail-panels/preview-frame";

/**
 * ER-03 review: the frame's only honest signal is "a load event arrived after the grant
 * went out". The first version counted "the first load" as the blank document's, which is
 * only true of a freshly created iframe — Reload and "Authorize again" reuse this very
 * element, so the real document's load got swallowed and the pane accused a healthy frame
 * of never having loaded.
 */
let submits: Array<{ action: string; target: string; grant: string | null }> = [];

beforeEach(() => {
	(globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
	submits = [];
	vi.spyOn(HTMLFormElement.prototype, "submit").mockImplementation(function submit(this: HTMLFormElement) {
		const field = this.querySelector('input[name="grant"]');
		submits.push({
			action: this.getAttribute("action") ?? "",
			target: this.getAttribute("target") ?? "",
			grant: field instanceof HTMLInputElement ? field.value : null,
		});
	});
	vi.useFakeTimers();
});

afterEach(() => {
	vi.useRealTimers();
	vi.restoreAllMocks();
});

function authorization(grant: string): PreviewFrameAuthorization {
	return {
		url: "https://gen1.preview.example.ts.net/dashboard",
		bootstrapUrl: "https://gen1.preview.example.ts.net/__kanban/bootstrap",
		grant,
		generationId: "gen-1",
	};
}

let container: HTMLDivElement;
let root: ReturnType<typeof createRoot>;

async function renderFrame(auth: PreviewFrameAuthorization | null): Promise<void> {
	await act(async () => {
		root.render(
			<PreviewFrame
				authorization={auth}
				previewLabel="Wire the preview tab"
				reason={null}
				mobile={false}
				onOpen={() => {}}
				onOpenInNewTab={() => {}}
			/>,
		);
	});
}

function frame(): Element | null {
	return container.querySelector('[data-testid="preview-frame"]');
}

/** The browser's load event for the framed document. */
function fireLoad(): void {
	const element = frame();
	expect(element).not.toBeNull();
	act(() => {
		element?.dispatchEvent(new Event("load", { bubbles: false }));
	});
}

function statusLine(): Element | null {
	return container.querySelector("[data-preview-frame-status]");
}

function unobservedNotice(): Element | null {
	return container.querySelector("[data-preview-frame-unobserved]");
}

beforeEach(() => {
	container = document.createElement("div");
	document.body.appendChild(container);
	root = createRoot(container);
});

afterEach(() => {
	act(() => root.unmount());
	container.remove();
});

describe("PreviewFrame load observation", () => {
	it("posts the grant into the frame's own name, with the frame capabilities from ER-02", async () => {
		await renderFrame(authorization("grant-abc"));

		const element = frame();
		expect(element?.getAttribute("name")).toBe("kanban-preview-gen-1");
		expect(element?.getAttribute("title")).toBe("Preview of Wire the preview tab");
		expect(element?.getAttribute("sandbox")).toBe("allow-scripts allow-same-origin allow-forms allow-modals");
		expect(element?.getAttribute("allow") ?? "").toContain("camera=()");
		// jsdom loads the empty document as soon as the frame exists, so the pane's own
		// "still opening" line may already be gone by the first assertion. What is certain
		// is the POST: the frame's name, the gateway's exact host, and nothing but the grant.
		expect(submits).toHaveLength(1);
		expect(submits[0]).toEqual({
			action: "https://gen1.preview.example.ts.net/__kanban/bootstrap",
			target: "kanban-preview-gen-1",
			grant: "grant-abc",
		});
	});

	it("counts a load that arrives after the grant as the frame having loaded", async () => {
		await renderFrame(authorization("grant-abc"));
		fireLoad();
		expect(statusLine()).toBeNull();
	});

	// Not asserted here: the "Kanban has not seen this frame load" notice. It exists for a
	// browser that refuses to embed the origin, and jsdom cannot reproduce that — it always
	// loads the empty document, which is also why the observation counts loads per grant
	// instead of trusting "the first load belongs to the blank document".

	it("reaches the loaded state again after re-authorizing the same frame", async () => {
		await renderFrame(authorization("grant-1"));
		fireLoad();
		expect(statusLine()).toBeNull();

		// Reload / "Authorize again": a new grant, the same generation and URL, so the very
		// same iframe element — no blank document is created, and no load may be skipped.
		await renderFrame(authorization("grant-2"));
		expect(statusLine()).not.toBeNull();
		fireLoad();

		await act(async () => {
			await vi.advanceTimersByTimeAsync(11_000);
		});
		expect(statusLine()).toBeNull();
		expect(unobservedNotice()).toBeNull();
	});

	it("drops the frame entirely when there is nothing to authorize", async () => {
		await renderFrame(authorization("grant-abc"));
		fireLoad();
		await renderFrame(null);
		expect(frame()).toBeNull();
		expect(container.querySelector("[data-preview-frame-unobserved]")).toBeNull();
	});
});
