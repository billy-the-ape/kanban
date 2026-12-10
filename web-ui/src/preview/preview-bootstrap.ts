// ER-03 → ER-02: how a browser actually gets *into* a preview origin.
//
// The gateway accepts a bootstrap grant only as a single-use form POST to its own
// exact host, and answers the redemption with a `303` to the profile's entry path.
// A navigation is the only lane whose `Set-Cookie` the browser honors (a `fetch`
// with `mode: "no-cors"` gets an opaque response, and a CORS `fetch` would be
// refused against a foreign origin), so the pane builds the form itself and posts
// it into a named browsing context — the inline frame, or a tab it just opened.
//
// The grant never becomes a URL, so it stays out of the address bar, the history
// entry, any link preview, and the gateway's access logs. Nothing here ever reads
// the framed document: the wrapper has no interest in its DOM or its history.

/** The frame's browsing-context name, which is what a bootstrap POST targets. */
export const PREVIEW_FRAME_NAME_PREFIX = "kanban-preview-";

/**
 * One name per generation, never per task: a restarted generation gets a new
 * opaque hostname, and a name derived from the generation means a POST issued for
 * the previous generation can never land in the current frame.
 */
export function buildPreviewFrameName(generationId: string): string {
	return `${PREVIEW_FRAME_NAME_PREFIX}${encodeURIComponent(generationId)}`;
}

/**
 * Grants are only ever posted to the gateway's TLS listener. A `__Host-` session
 * cookie cannot exist over plain HTTP, so an http: bootstrap URL is not a preview
 * this board reserved but a mistake (or a redirect) worth refusing outright.
 */
export function isSafePreviewBootstrapUrl(bootstrapUrl: string): boolean {
	try {
		const parsed = new URL(bootstrapUrl);
		// A bare `https:/example.com` parses with an empty host, and `javascript:`
		// never reaches this branch at all; both are refusals, not origins.
		return parsed.protocol === "https:" && parsed.hostname.length > 0;
	} catch {
		return false;
	}
}

export interface PreviewBootstrapResult {
	ok: boolean;
	reason?: string;
}

/**
 * POST the grant into `target` (a browsing-context name). The form exists only
 * for the duration of the call and carries nothing but the grant.
 */
export function submitPreviewBootstrap(input: {
	bootstrapUrl: string;
	grant: string;
	target: string;
	doc?: Document;
}): PreviewBootstrapResult {
	if (!isSafePreviewBootstrapUrl(input.bootstrapUrl)) {
		return { ok: false, reason: "the preview bootstrap URL is not an HTTPS origin." };
	}
	if (input.grant.trim().length === 0) {
		return { ok: false, reason: "Kanban did not return a bootstrap grant." };
	}
	const doc = input.doc ?? document;
	const form = doc.createElement("form");
	form.method = "post";
	form.action = input.bootstrapUrl;
	form.target = input.target;
	form.enctype = "application/x-www-form-urlencoded";
	// The board URL carries the workspace and task ids, and neither belongs in the
	// preview's logs or in anything the task's own code can read.
	form.setAttribute("referrerpolicy", "no-referrer");
	form.hidden = true;
	const field = doc.createElement("input");
	field.type = "hidden";
	field.name = "grant";
	field.value = input.grant;
	form.appendChild(field);
	doc.body.appendChild(form);
	try {
		form.submit();
	} finally {
		form.remove();
	}
	return { ok: true };
}

export interface PreviewNewTabResult {
	ok: boolean;
	/** Popup blocked, no gateway, or a refused grant — each worded by the caller. */
	reason?: string;
	blocked?: boolean;
}

/**
 * The attributes a by-name navigation anchor carries, beyond `href` and `target`.
 *
 * Only `referrerpolicy` is set: it suppresses the board's URL on every load of the preview
 * document — including the by-name navigations the wrapper cannot intercept — and that is all the
 * anchor needs. `rel` is **absent** because nothing in the by-name mechanism needs it.
 *
 * A note on why that is a choice and not a fix. Round 3 of review said `rel="noopener noreferrer"`
 * made the browser skip the named frame and open a stray tab, and the attributes were dropped in
 * agreement. That claim has since been measured in a real browser and is **false**: `noopener`
 * governs the opener relationship of a browsing context a click *creates*, and this click creates
 * none — the name already resolves to an existing frame (or, for the new-tab fallback, an existing
 * tab). `web-ui/tests/preview-frame-navigation.spec.ts` runs the shipped shape, a same-origin and a
 * cross-origin frame, and the old `rel` side by side; all of them move the frame with no stray tab.
 * So read this as the smaller correct attribute set, with the misconception pinned so it cannot
 * return unexamined — not as a bug that was ever fixed. Dropping `rel` did not change behavior: a
 * mutation adding `target: "_blank"` to the set below turns all three of those tests red, which is
 * what makes the set worth stating.
 */
export const PREVIEW_NAVIGATION_ANCHOR_ATTRIBUTES: Readonly<Record<string, string>> = {
	referrerpolicy: "no-referrer",
};

/**
 * Navigate an already-authorized frame to a URL Kanban is allowed to know, without
 * ever touching the framed window: a link with the frame's name as its target is a
 * plain navigation, so the browser attaches the preview's own host-only session
 * cookie and no board credential travels.
 *
 * Home uses this. Reload asks for a fresh grant instead, which is also how an
 * expired preview session recovers.
 */
export function navigatePreviewFrame(input: { url: string; frameName: string }): boolean {
	if (!isSafePreviewBootstrapUrl(input.url)) {
		return false;
	}
	const anchor = document.createElement("a");
	anchor.href = input.url;
	// The frame's name is the whole mechanism; PREVIEW_NAVIGATION_ANCHOR_ATTRIBUTES above explains
	// why nothing else on this element is needed, and why the `rel` that used to sit here was inert
	// rather than harmful.
	anchor.target = input.frameName;
	for (const [name, value] of Object.entries(PREVIEW_NAVIGATION_ANCHOR_ATTRIBUTES)) {
		anchor.setAttribute(name, value);
	}
	anchor.hidden = true;
	document.body.appendChild(anchor);
	try {
		anchor.click();
	} finally {
		anchor.remove();
	}
	return true;
}

/**
 * What the caller can offer a new tab: a **fresh** single-use grant, or the gateway's
 * reason for refusing one.
 *
 * Fresh matters. ER-02 grants are single-use, so the grant that carried the inline frame
 * in has already answered `already used` by the time an operator presses **Open in new
 * tab** — reusing it lands the new tab on a gateway error page. A new tab is a new
 * browsing context that may not have the generation's session cookie yet, so it gets its
 * own redemption.
 */
export interface PreviewTabGrant {
	bootstrapUrl: string | null;
	grant: string | null;
	reason?: string | null;
}

/**
 * Disown a tab Kanban opened once it no longer needs the relation.
 *
 * The preview origin serves the task's own code, and a child that can reach
 * `window.opener` can run `opener.location = "https://anything"` (cross-origin location
 * assignment is allowed) and navigate the authenticated board tab away. Disowning clears
 * the child's `opener`, so nothing loaded there holds a handle on the board.
 *
 * It is called as the last synchronous act of the click that opened the tab: the bootstrap
 * POST still *needs* the two contexts related to find the window by name, and no preview
 * code can run before the gateway's response arrives on a later task.
 */
export function disownPreviewTab(tab: Window | null): void {
	if (tab === null) {
		return;
	}
	try {
		tab.opener = null;
	} catch {
		// Already closed (or a browser that refuses the write): there is no live handle
		// left to disown, and nothing else about opening the tab changed.
	}
}

/**
 * Open the generation in a real browser tab.
 *
 * The window is opened *before* anything is awaited: browsers grant popups to the click,
 * not to a promise that resolved a second later, and a tab Kanban failed to open is at
 * least a visible failure. A fresh grant is then fetched and posted into that named
 * window, which is why neither a board credential nor a grant in a URL is involved. If the
 * gateway will not issue a grant the tab is closed again rather than left blank, because a
 * blank tab looks like a slow load and a stated refusal looks like a refusal.
 */
export async function openPreviewInNewTab(input: {
	url: string | null;
	generationId: string | null;
	requestGrant: () => Promise<PreviewTabGrant>;
	openWindow?: typeof window.open;
	doc?: Document;
}): Promise<PreviewNewTabResult> {
	if (!input.url) {
		return { ok: false, reason: "this preview has no gateway origin to open." };
	}
	const openWindow = input.openWindow ?? window.open.bind(window);
	const name = buildPreviewFrameName(`${input.generationId ?? "tab"}-${Math.random().toString(36).slice(2, 8)}`);
	const opened = openWindow("", name);
	if (!opened) {
		// Nothing was asked for, so no single-use grant was spent either.
		return { ok: false, blocked: true, reason: "the browser blocked the new tab." };
	}
	let grant: PreviewTabGrant;
	try {
		grant = await input.requestGrant();
	} catch (error) {
		opened.close();
		disownPreviewTab(opened);
		return {
			ok: false,
			reason:
				error instanceof Error && error.message.length > 0
					? error.message
					: "Kanban could not issue the new tab a preview authorization.",
		};
	}
	if (opened.closed) {
		// The operator closed the tab while the grant was in flight.
		disownPreviewTab(opened);
		return { ok: false, reason: "the new tab was closed before it could load." };
	}
	try {
		if (grant.bootstrapUrl !== null && grant.grant !== null) {
			const posted = submitPreviewBootstrap({
				bootstrapUrl: grant.bootstrapUrl,
				grant: grant.grant,
				target: name,
				doc: input.doc,
			});
			if (!posted.ok) {
				opened.close();
				return { ok: false, reason: posted.reason };
			}
		} else if (grant.reason !== undefined && grant.reason !== null) {
			opened.close();
			return { ok: false, reason: grant.reason };
		} else {
			// No grant and no refusal: the browser already holds this generation's session
			// cookie (the inline frame bootstrapped it), so a plain navigation is all it needs.
			if (!navigatePreviewFrame({ url: input.url, frameName: name })) {
				opened.close();
				return { ok: false, reason: "this preview origin is not an HTTPS origin." };
			}
		}
	} finally {
		disownPreviewTab(opened);
	}
	return { ok: true };
}
