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
	anchor.target = input.frameName;
	anchor.rel = "noopener noreferrer";
	anchor.setAttribute("referrerpolicy", "no-referrer");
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
 * Open the generation in a real browser tab.
 *
 * The window is opened *before* anything is awaited: browsers grant popups to the
 * click, not to a promise that resolved a second later, and a tab Kanban failed
 * to open is at least a visible failure. The grant is then posted into that named
 * window, which is why no board credential (and no grant in a URL) is involved.
 */
export function openPreviewInNewTab(input: {
	url: string | null;
	bootstrapUrl: string | null;
	grant: string | null;
	generationId: string | null;
	openWindow?: typeof window.open;
	doc?: Document;
}): PreviewNewTabResult {
	if (!input.url) {
		return { ok: false, reason: "this preview has no gateway origin to open." };
	}
	const openWindow = input.openWindow ?? window.open.bind(window);
	if (!input.bootstrapUrl || !input.grant) {
		// No grant means the operator already holds a preview session for this host
		// (the pane bootstrapped it), so a plain pop-up navigation is all it needs.
		const opened = openWindow(input.url, "_blank", "noopener,noreferrer");
		return opened ? { ok: true } : { ok: false, blocked: true, reason: "the browser blocked the new tab." };
	}
	const name = buildPreviewFrameName(`${input.generationId ?? "tab"}-${Math.random().toString(36).slice(2, 8)}`);
	const opened = openWindow("", name);
	if (!opened) {
		return { ok: false, blocked: true, reason: "the browser blocked the new tab." };
	}
	const posted = submitPreviewBootstrap({
		bootstrapUrl: input.bootstrapUrl,
		grant: input.grant,
		target: name,
		doc: input.doc,
	});
	return posted.ok ? { ok: true } : { ok: false, reason: posted.reason };
}
