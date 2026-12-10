// ER-08: the rules behind the Preview pane's Follow mode, kept free of React and
// of the DOM.
//
// A follow target is a *validated same-preview relative route* the runtime
// resolved from the last completed turn's own evidence (a route a passing
// Playwright run verified, an agent-declared hint checked against the project's
// route mappings, or deterministic changed-file mappings). The pane builds the
// navigation URL from the live generation's own gateway origin plus that route —
// never from anything inside the framed document — and a target it cannot trust
// is dropped, not guessed at.

import type { RuntimePreviewFollowPublication } from "@/runtime/types";

/**
 * How long the pane waits after a new target arrives before auto-following it.
 * A dev server is still rebuilding when a turn's checkpoint lands; the bounded
 * settle window lets HMR/build settling happen before the navigation, so the
 * frame does not reload into a half-compiled tree. It is a wait, not a
 * readiness claim: nothing here observes the frame's internals.
 */
export const PREVIEW_FOLLOW_SETTLE_MS = 800;

/** The route rule the runtime validates every target against, restated client-side. */
export function isSafePreviewFollowRoute(route: string): boolean {
	if (route.length === 0 || route.length > 500) {
		return false;
	}
	const hasControl = Array.from(route).some((character) => {
		const code = character.codePointAt(0) ?? 0;
		return code <= 0x1f || code === 0x7f;
	});
	if (hasControl) {
		return false;
	}
	if (!route.startsWith("/") || route.startsWith("//") || route.includes("\\")) {
		return false;
	}
	if (route.split("/").includes("..")) {
		return false;
	}
	if (/:\/\//.test(route)) {
		return false;
	}
	return true;
}

/**
 * The navigation URL for a follow target: the live generation's gateway origin
 * plus the validated root-relative route. An optional component anchor rides as
 * the opt-in `focus` query parameter — the app decides whether to honor it.
 *
 * Returns `null` for anything the pane cannot trust (an unparsable origin, an
 * unsafe route, a result that left the origin), because a stale or invalid
 * target must never drive navigation.
 */
export function buildPreviewFollowNavigationUrl(input: {
	gatewayUrl: string;
	route: string;
	component?: string | null;
}): string | null {
	if (!isSafePreviewFollowRoute(input.route)) {
		return null;
	}
	let base: URL;
	try {
		base = new URL(input.gatewayUrl);
	} catch {
		return null;
	}
	if (base.protocol !== "https:" && base.protocol !== "http:") {
		return null;
	}
	let url: URL;
	try {
		url = new URL(input.route, base.origin);
	} catch {
		return null;
	}
	if (url.origin !== base.origin) {
		return null;
	}
	if (input.component !== undefined && input.component !== null && input.component.length > 0) {
		url.searchParams.set("focus", input.component);
	}
	return url.toString();
}

/**
 * The identity of a follow target: turn, checkpoint commit, route, and anchor.
 * Each completed turn navigates at most once — a publication whose key was
 * already followed (or manually visited) is not re-navigated, which is also
 * what keeps "do not force a full reload when the target is unchanged" true.
 */
export function previewFollowTargetKey(publication: RuntimePreviewFollowPublication | null): string | null {
	if (publication === null || publication.target === null) {
		return null;
	}
	const target = publication.target;
	return `${String(publication.turn)}:${publication.checkpointCommit}:${target.route}:${target.component ?? ""}`;
}

/**
 * The one-line description of a publication with no target, for the pane's
 * "why is there nothing to follow" line. A publication always carries either a
 * target or a note; a missing note is reported as absence, never invented.
 */
export function describePreviewFollowNoTarget(publication: RuntimePreviewFollowPublication | null): string | null {
	if (publication === null || publication.target !== null) {
		return null;
	}
	return publication.note;
}
