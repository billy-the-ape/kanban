import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import {
	buildPreviewFrameName,
	isSafePreviewBootstrapUrl,
	navigatePreviewFrame,
	openPreviewInNewTab,
	submitPreviewBootstrap,
} from "@/preview/preview-bootstrap";

let formSubmits: Array<{
	action: string;
	method: string;
	target: string;
	grant: string | null;
	referrerPolicy: string | null;
}> = [];
let anchorClicks: Array<{ href: string; target: string; rel: string; referrerPolicy: string | null }> = [];

beforeEach(() => {
	formSubmits = [];
	anchorClicks = [];
	// jsdom has no navigation: capture what the wrapper *asked* the browser to do.
	vi.spyOn(HTMLFormElement.prototype, "submit").mockImplementation(function submit(this: HTMLFormElement) {
		const field = this.querySelector('input[name="grant"]');
		formSubmits.push({
			action: this.getAttribute("action") ?? "",
			method: this.getAttribute("method") ?? "",
			target: this.getAttribute("target") ?? "",
			grant: field instanceof HTMLInputElement ? field.value : null,
			referrerPolicy: this.getAttribute("referrerpolicy"),
		});
	});
	vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(function click(this: HTMLAnchorElement) {
		anchorClicks.push({
			href: this.getAttribute("href") ?? "",
			target: this.getAttribute("target") ?? "",
			rel: this.getAttribute("rel") ?? "",
			referrerPolicy: this.getAttribute("referrerpolicy"),
		});
	});
});

afterEach(() => {
	vi.restoreAllMocks();
});

describe("isSafePreviewBootstrapUrl", () => {
	it("refuses anything that is not an HTTPS origin", () => {
		expect(isSafePreviewBootstrapUrl("https://g.preview.example.ts.net/__kanban/bootstrap")).toBe(true);
		expect(isSafePreviewBootstrapUrl("http://g.preview.example.ts.net/__kanban/bootstrap")).toBe(false);
		expect(isSafePreviewBootstrapUrl("/__kanban/bootstrap")).toBe(false);
		// A board-relative action would post the grant to Kanban itself.
		expect(isSafePreviewBootstrapUrl("javascript:alert(1)")).toBe(false);
		expect(isSafePreviewBootstrapUrl("about:blank")).toBe(false);
		expect(isSafePreviewBootstrapUrl("https://")).toBe(false);
	});
});

describe("submitPreviewBootstrap", () => {
	it("posts the grant once into the named frame, and never into a URL", () => {
		const result = submitPreviewBootstrap({
			bootstrapUrl: "https://g1.preview.example.ts.net/__kanban/bootstrap",
			grant: "grant-abc",
			target: buildPreviewFrameName("gen-1"),
		});

		expect(result.ok).toBe(true);
		expect(formSubmits).toHaveLength(1);
		const submit = formSubmits[0];
		expect(submit?.action).toBe("https://g1.preview.example.ts.net/__kanban/bootstrap");
		expect(submit?.method).toBe("post");
		expect(submit?.target).toBe("kanban-preview-gen-1");
		expect(submit?.grant).toBe("grant-abc");
		// The board URL carries workspace and task ids; the preview's logs must not see them.
		expect(submit?.referrerPolicy).toBe("no-referrer");
		// Nothing is left in the document for the next click to find.
		expect(document.querySelectorAll("form")).toHaveLength(0);
	});

	it("refuses a non-HTTPS bootstrap URL instead of spending the grant", () => {
		const result = submitPreviewBootstrap({
			bootstrapUrl: "http://g1.preview.example.ts.net/__kanban/bootstrap",
			grant: "grant-abc",
			target: "kanban-preview-gen-1",
		});
		expect(result.ok).toBe(false);
		expect(formSubmits).toHaveLength(0);
	});
});

describe("navigatePreviewFrame", () => {
	it("navigates the named frame without ever reading its window", () => {
		const ok = navigatePreviewFrame({
			url: "https://g1.preview.example.ts.net/dashboard",
			frameName: "kanban-preview-gen-1",
		});
		expect(ok).toBe(true);
		expect(anchorClicks).toHaveLength(1);
		expect(anchorClicks[0]?.href).toBe("https://g1.preview.example.ts.net/dashboard");
		expect(anchorClicks[0]?.target).toBe("kanban-preview-gen-1");
		expect(anchorClicks[0]?.rel).toContain("noopener");
		expect(anchorClicks[0]?.referrerPolicy).toBe("no-referrer");
		expect(document.querySelectorAll("a")).toHaveLength(0);
	});

	it("will not navigate a frame to a non-HTTPS target", () => {
		expect(navigatePreviewFrame({ url: "http://g1.preview.example.ts.net", frameName: "f" })).toBe(false);
		expect(anchorClicks).toHaveLength(0);
	});
});

/** `window.open` shaped exactly like the real signature, so these mocks stay assignable. */
type OpenWindowMock = (url?: string | URL, target?: string, features?: string) => Window | null;

function windowOpening(result: Window | null): ReturnType<typeof vi.fn<OpenWindowMock>> {
	return vi.fn((_url?: string | URL, _target?: string, _features?: string) => result);
}

const openedWindow = { closed: false } as unknown as Window;

describe("openPreviewInNewTab", () => {
	it("opens the window before awaiting anything, then posts the grant into it", () => {
		const openWindow = windowOpening(openedWindow);
		const result = openPreviewInNewTab({
			url: "https://g1.preview.example.ts.net/dashboard",
			bootstrapUrl: "https://g1.preview.example.ts.net/__kanban/bootstrap",
			grant: "grant-abc",
			generationId: "gen-1",
			openWindow,
		});

		expect(result.ok).toBe(true);
		expect(openWindow).toHaveBeenCalledTimes(1);
		// A blank window opened from the click (not a URL): the session is established
		// by the POST, and popup blockers key off the click itself.
		expect(openWindow.mock.calls[0]?.[0]).toBe("");
		expect(openWindow.mock.calls[0]?.[1]).toMatch(/^kanban-preview-gen-1/);
		expect(formSubmits).toHaveLength(1);
		expect(formSubmits[0]?.target).toBe(openWindow.mock.calls[0]?.[1]);
	});

	it("reuses an existing preview session when there is no grant to spend", () => {
		const openWindow = windowOpening(openedWindow);
		const result = openPreviewInNewTab({
			url: "https://g1.preview.example.ts.net",
			bootstrapUrl: null,
			grant: null,
			generationId: "gen-1",
			openWindow,
		});
		expect(result.ok).toBe(true);
		expect(openWindow.mock.calls[0]?.[0]).toBe("https://g1.preview.example.ts.net");
		expect(openWindow.mock.calls[0]?.[2]).toContain("noopener");
		expect(formSubmits).toHaveLength(0);
	});

	it("reports a blocked popup rather than failing silently", () => {
		const openWindow = windowOpening(null);
		const result = openPreviewInNewTab({
			url: "https://g1.preview.example.ts.net",
			bootstrapUrl: "https://g1.preview.example.ts.net/__kanban/bootstrap",
			grant: "grant-abc",
			generationId: "gen-1",
			openWindow,
		});
		expect(result.ok).toBe(false);
		expect(result.blocked).toBe(true);
		expect(formSubmits).toHaveLength(0);
	});

	it("has nothing to open without a gateway origin", () => {
		expect(openPreviewInNewTab({ url: null, bootstrapUrl: null, grant: null, generationId: null }).ok).toBe(false);
	});
});
