import { expect, type Page, test } from "@playwright/test";

import { PREVIEW_NAVIGATION_ANCHOR_ATTRIBUTES } from "../src/preview/preview-bootstrap";

/**
 * The Preview pane's **Home** control navigates the live frame by *browsing-context name*: an
 * anchor click is the only lane whose `Set-Cookie` the browser honours, and the wrapper must
 * never touch the cross-origin document. jsdom performs no navigation, so this spec runs the
 * mechanism in a real browser.
 *
 * Round 3 of review claimed `rel="noopener noreferrer"` on that anchor made the browser skip
 * the named frame and open a stray tab, and the attributes were dropped in response. That
 * claim has since been **measured and is false**: `noopener` governs the opener relationship
 * of a browsing context the click *creates*; it does not stop an existing navigable from being
 * found by name — neither a nested frame (same-origin or cross-origin) nor a top-level tab,
 * which is what the new-tab fallback targets. The tests below pin the measured behavior in
 * both shapes, so the mechanism stays true and the misconception cannot come back.
 */
const FRAME_NAME = "kanban-preview-gen-1";

/**
 * The page `navigatePreviewFrame` builds: an iframe carrying the generation's browsing-context
 * name, and an anchor carrying the implementation's own attribute set
 * (`PREVIEW_NAVIGATION_ANCHOR_ATTRIBUTES`) plus an optional `rel` for the comparison case.
 *
 * `crossOrigin` moves the *frame* to a second origin (the dev server answers on both
 * `localhost` and `127.0.0.1`, which are distinct origins), because that is the shape the
 * product has: the board page and the preview it frames never share an origin.
 */
async function openProbePage(
	page: Page,
	options: { rel: string | null; crossOrigin?: boolean } = { rel: null },
): Promise<void> {
	const attributes = PREVIEW_NAVIGATION_ANCHOR_ATTRIBUTES;
	await page.goto("/");
	// After the goto, not before: a fresh Playwright page is `about:blank`, and a non-special
	// scheme with an opaque path cannot serve as the base of a relative URL, so resolving
	// against it throws `TypeError: Invalid URL` and both tests die before their first
	// assertion — which `playwright test --list` cannot see, since listing never runs a body.
	// Here the page is the dev server's origin, so the target is a real URL the frame can load.
	const targetUrl = new URL("/preview-frame-target", page.url()).toString();
	const frameHost = page.url().includes("127.0.0.1") ? "localhost" : "127.0.0.1";
	// The cross-origin document must start somewhere OTHER than the target path, or the "did the
	// frame move" assertion below is satisfied by the initial load and the test can never fail —
	// which is exactly how the first draft of this test was vacuous.
	const frameUrl =
		options.crossOrigin === true
			? new URL("/?probe=frame-origin", page.url().replace(/127\.0\.0\.1|localhost/, frameHost)).toString()
			: "about:blank";
	await page.setContent(`<!doctype html>
		<html><head><meta charset="utf-8"><title>anchor target probe</title></head>
		<body>
			<iframe name="${FRAME_NAME}" src="${frameUrl}" title="probe frame"></iframe>
			<button id="go" type="button">navigate the named frame</button>
			<script>
				document.getElementById("go").addEventListener("click", () => {
					const anchor = document.createElement("a");
					anchor.href = ${JSON.stringify(targetUrl)};
					anchor.target = ${JSON.stringify(FRAME_NAME)};
					for (const [name, value] of Object.entries(${JSON.stringify(attributes)})) {
						anchor.setAttribute(name, value);
					}
					${options.rel === null ? "" : `anchor.rel = ${JSON.stringify(options.rel)};`}
					document.body.appendChild(anchor);
					anchor.click();
					anchor.remove();
				});
			</script>
		</body></html>`);
	if (options.crossOrigin === true) {
		// Give the cross-origin document a moment to load, so the "moved" assertion below cannot
		// be satisfied by the initial navigation still settling.
		await page.waitForTimeout(600);
	}
}

async function expectFrameMoved(page: Page, pagesBefore: number): Promise<void> {
	await expect
		.poll(() => (page.frame({ name: FRAME_NAME })?.url() ?? "").includes("/preview-frame-target"), {
			message: "the named frame never moved, so the by-name navigation did not happen",
		})
		.toBe(true);
	// And nothing else appeared: a stray tab here is the failure round 3 described.
	expect(page.context().pages().length).toBe(pagesBefore);
}

test("the pane's by-name navigation reaches the frame instead of opening a tab", async ({ page }) => {
	const context = page.context();
	await openProbePage(page, { rel: null });
	expect(page.frame({ name: FRAME_NAME }), `expected a frame named ${FRAME_NAME} to exist`).not.toBeNull();
	const pagesBefore = context.pages().length;

	await page.click("#go");

	await expectFrameMoved(page, pagesBefore);
});

test("it reaches the frame even when the board and the preview are different origins", async ({ page }) => {
	const context = page.context();
	await openProbePage(page, { rel: null, crossOrigin: true });
	const frame = page.frame({ name: FRAME_NAME });
	if (frame === null) {
		throw new Error(`expected a frame named ${FRAME_NAME} to exist`);
	}
	// Precondition: the probe really is cross-origin, or this test silently repeats the one above.
	expect(new URL(frame.url()).host).not.toBe(new URL(page.url()).host);
	const pagesBefore = context.pages().length;

	await page.click("#go");

	await expectFrameMoved(page, pagesBefore);
});

test('the `rel="noopener noreferrer"` round 3 removed does not defeat the navigation either', async ({ page }) => {
	const context = page.context();
	// The shape that shipped before round 3, measured rather than reasoned about: `noopener`
	// severs the opener of a context the click creates, and here it creates none — the name
	// already resolves to this document's frame. Kept as a test so that neither the attribute
	// nor the belief behind it returns unexamined.
	await openProbePage(page, { rel: "noopener noreferrer" });
	const pagesBefore = context.pages().length;

	await page.click("#go");

	await expectFrameMoved(page, pagesBefore);
});
