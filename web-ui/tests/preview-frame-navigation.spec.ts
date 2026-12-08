import { expect, type Page, test } from "@playwright/test";

import { PREVIEW_NAVIGATION_ANCHOR_ATTRIBUTES } from "../src/preview/preview-bootstrap";

/**
 * ER-03 review round 3: the Preview pane's **Home** control navigates the live frame by
 * *browsing-context name* (an anchor click is the only lane whose `Set-Cookie` the browser
 * honours, and the wrapper must never touch the cross-origin document). That mechanism only
 * works while nothing on the anchor opts out of it: under the HTML navigation rules an
 * existing navigable is looked up by name only when the link is not `noopener`, and
 * `rel="noreferrer"` implies `noopener`. With either set, the browser skips the frame and
 * opens a new top-level context — the frame stays where it is and a stray tab appears.
 *
 * jsdom cannot see this (it performs no navigation), so this spec runs the rule in a real
 * browser, and the *control* case is what makes the passing case mean something: it is the
 * same page with the `rel` that used to ship, and it must demonstrate the stray tab.
 */
const FRAME_NAME = "kanban-preview-gen-1";

/**
 * The page `navigatePreviewFrame` builds, in the page: an iframe with the generation's
 * browsing-context name, and an anchor carrying the implementation's own attribute set
 * (`PREVIEW_NAVIGATION_ANCHOR_ATTRIBUTES`) plus an optional `rel` for the control case.
 */
async function openProbePage(page: Page, options: { rel: string | null }): Promise<void> {
	const targetUrl = new URL("/preview-frame-target", page.url()).toString();
	const attributes = PREVIEW_NAVIGATION_ANCHOR_ATTRIBUTES;
	await page.goto("/");
	await page.setContent(`<!doctype html>
		<html><head><meta charset="utf-8"><title>anchor target probe</title></head>
		<body>
			<iframe name="${FRAME_NAME}" src="about:blank" title="probe frame"></iframe>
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
}

test("the pane's by-name navigation reaches the frame instead of opening a tab", async ({ page }) => {
	const context = page.context();
	await openProbePage(page, { rel: null });
	const frame = page.frame({ name: FRAME_NAME });
	expect(frame, `expected a frame named ${FRAME_NAME} to exist`).not.toBeNull();
	const pagesBefore = context.pages().length;

	await page.click("#go");

	// The frame itself moved, and nothing else appeared.
	await expect
		.poll(() => (page.frame({ name: FRAME_NAME })?.url() ?? "").includes("/preview-frame-target"))
		.toBe(true);
	expect(context.pages().length).toBe(pagesBefore);
});

test('control: that same anchor with rel="noopener" opens a tab and leaves the frame alone', async ({ page }) => {
	const context = page.context();
	// Exactly what shipped before round 3. If this case ever stops opening a second page, the
	// passing case above proves nothing — the probe would simply not be able to tell the two
	// navigations apart.
	await openProbePage(page, { rel: "noopener noreferrer" });
	const pagesBefore = context.pages().length;

	await page.click("#go");

	await expect.poll(() => context.pages().length).toBeGreaterThan(pagesBefore);
	const frameUrl = page.frame({ name: FRAME_NAME })?.url() ?? "";
	expect(frameUrl.includes("/preview-frame-target")).toBe(false);
	for (const stray of context.pages().slice(pagesBefore)) {
		await stray.close();
	}
});
