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
		// Round 3: `rel="noopener noreferrer"` here was not hardening — it was the bug. The
		// browser only looks an existing navigable up *by name* when the link is not noopener,
		// and `noreferrer` implies noopener, so the shipped anchor skipped the frame entirely
		// and opened a new top-level context. The referrer is suppressed by the policy
		// attribute, which leaves the name lookup alone. `web-ui/tests/preview-frame-navigation.spec.ts`
		// proves the browser rule itself, with a control.
		expect(anchorClicks[0]?.rel).toBe("");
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

function _windowOpening(result: Window | null): ReturnType<typeof vi.fn<OpenWindowMock>> {
	return vi.fn((_url?: string | URL, _target?: string, _features?: string) => result);
}

/**
 * A stand-in for the tab Kanban opens: it records whether Kanban disowned it and whether
 * it was closed again, which is exactly the pair of facts the safety contract cares about.
 */
function makeTab() {
	const tab = {
		closed: false,
		// What the new tab starts with: a live handle on the authenticated board tab.
		opener: { board: true } as unknown,
		close(): void {
			tab.closed = true;
		},
	};
	return tab;
}

function openingTab(tab: ReturnType<typeof makeTab> | null) {
	const names: string[] = [];
	const openWindow = vi.fn((url?: string | URL, name?: string): Window | null => {
		names.push(name ?? "");
		// A blank window: the session is established by the POST, and popup blockers key
		// off the click itself, so nothing may be awaited before this point.
		expect(url).toBe("");
		return tab as unknown as Window | null;
	});
	return { openWindow, names };
}

describe("openPreviewInNewTab", () => {
	it("opens the window from the click, then posts a fresh grant into it and disowns it", async () => {
		const tab = makeTab();
		const { openWindow, names } = openingTab(tab);
		const grantRequests: number[] = [];

		const result = await openPreviewInNewTab({
			url: "https://g1.preview.example.ts.net/dashboard",
			generationId: "gen-1",
			openWindow,
			requestGrant: async () => {
				grantRequests.push(openWindow.mock.calls.length);
				return { bootstrapUrl: "https://g1.preview.example.ts.net/__kanban/bootstrap", grant: "grant-fresh" };
			},
		});

		expect(result.ok).toBe(true);
		expect(openWindow).toHaveBeenCalledTimes(1);
		expect(names[0]).toMatch(/^kanban-preview-gen-1/);
		// Review: the frame's grant was already spent, so the tab needs its own redemption.
		// The window opens first (popup permission), the grant is asked for second.
		expect(grantRequests).toEqual([1]);
		expect(formSubmits).toEqual([
			{
				action: "https://g1.preview.example.ts.net/__kanban/bootstrap",
				method: "post",
				target: names[0] ?? "",
				grant: "grant-fresh",
				referrerPolicy: "no-referrer",
			},
		]);
		// Review: the preview serves the task's own code, and `opener.location = ...` from a
		// child would navigate the authenticated board tab away.
		expect(tab.opener).toBeNull();
		expect(tab.closed).toBe(false);
	});

	it("asks for no grant at all when the popup was blocked", async () => {
		const { openWindow } = openingTab(null);
		let requested = false;
		const result = await openPreviewInNewTab({
			url: "https://g1.preview.example.ts.net",
			generationId: "gen-1",
			openWindow,
			requestGrant: async () => {
				requested = true;
				return { bootstrapUrl: "https://g1.preview.example.ts.net/__kanban/bootstrap", grant: "grant-abc" };
			},
		});
		expect(result.ok).toBe(false);
		expect(result.blocked).toBe(true);
		expect(requested).toBe(false);
		expect(formSubmits).toHaveLength(0);
	});

	it("closes the tab and states the refusal when the gateway issues no grant", async () => {
		const tab = makeTab();
		const { openWindow } = openingTab(tab);
		const result = await openPreviewInNewTab({
			url: "https://g1.preview.example.ts.net",
			generationId: "gen-1",
			openWindow,
			requestGrant: async () => ({
				bootstrapUrl: null,
				grant: null,
				reason: "the preview generation ended; start the environment again.",
			}),
		});
		expect(result.ok).toBe(false);
		expect(result.reason).toContain("start the environment again");
		// A blank tab reads as a slow load; a closed tab plus a stated reason reads as a refusal.
		expect(tab.closed).toBe(true);
		expect(formSubmits).toHaveLength(0);
		expect(anchorClicks).toHaveLength(0);
	});

	it("relies on the existing session cookie when the gateway has no grant to give", async () => {
		const tab = makeTab();
		const { openWindow, names } = openingTab(tab);
		const result = await openPreviewInNewTab({
			url: "https://g1.preview.example.ts.net/dashboard",
			generationId: "gen-1",
			openWindow,
			requestGrant: async () => ({ bootstrapUrl: null, grant: null }),
		});
		expect(result.ok).toBe(true);
		// No grant to spend, so a plain navigation into the named tab — and still disowned.
		expect(formSubmits).toHaveLength(0);
		expect(anchorClicks[0]?.target).toBe(names[0]);
		expect(anchorClicks[0]?.href).toBe("https://g1.preview.example.ts.net/dashboard");
		expect(tab.opener).toBeNull();
	});

	it("reports a failed grant request instead of leaving an unexplained blank tab", async () => {
		const tab = makeTab();
		const { openWindow } = openingTab(tab);
		const result = await openPreviewInNewTab({
			url: "https://g1.preview.example.ts.net",
			generationId: "gen-1",
			openWindow,
			requestGrant: async () => {
				throw new Error("the runtime is unreachable");
			},
		});
		expect(result.ok).toBe(false);
		expect(result.reason).toContain("the runtime is unreachable");
		expect(tab.closed).toBe(true);
		expect(tab.opener).toBeNull();
	});

	it("has nothing to open without a gateway origin", async () => {
		const { openWindow } = openingTab(makeTab());
		let requested = false;
		const result = await openPreviewInNewTab({
			url: null,
			generationId: null,
			openWindow,
			requestGrant: async () => {
				requested = true;
				return { bootstrapUrl: null, grant: null };
			},
		});
		expect(result.ok).toBe(false);
		expect(openWindow).not.toHaveBeenCalled();
		expect(requested).toBe(false);
	});
});
