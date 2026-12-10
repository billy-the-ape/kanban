import { test as base } from "@playwright/test";

/**
 * ER-07: the shared fixture for every preview check spec.
 *
 * The worker browser gets exactly one outbound lane: the origins the runner
 * allow-listed for this run (the assigned preview origin, plus any operator
 * declared local fixtures). Everything else — including a stray navigation a
 * spec author might add by accident — is aborted at the context boundary, so a
 * check can never browse an unrelated host.
 *
 * The allow-list is set by the runner (`KANBAN_PREVIEW_CHECK_ALLOWED_ORIGINS`,
 * comma-separated absolute origins). It is never derived from the request: an
 * agent cannot widen the worker's network by asking for it.
 */
function parseAllowedOrigins(): Set<string> {
	const raw = process.env.KANBAN_PREVIEW_CHECK_ALLOWED_ORIGINS?.trim();
	if (!raw) {
		throw new Error(
			"KANBAN_PREVIEW_CHECK_ALLOWED_ORIGINS is required: preview checks run with a fixed origin allow-list set by the Kanban preview-check runner.",
		);
	}
	const origins = new Set<string>();
	for (const part of raw.split(",")) {
		const candidate = part.trim();
		if (candidate.length === 0) {
			continue;
		}
		let origin: string;
		try {
			origin = new URL(candidate).origin;
		} catch {
			throw new Error(`KANBAN_PREVIEW_CHECK_ALLOWED_ORIGINS contains an invalid origin: ${candidate}`);
		}
		origins.add(origin);
	}
	if (origins.size === 0) {
		throw new Error("KANBAN_PREVIEW_CHECK_ALLOWED_ORIGINS did not contain a usable origin.");
	}
	return origins;
}

const allowedOrigins = parseAllowedOrigins();

export const test = base.extend({
	page: async ({ page }, use) => {
		await page.context().route("**/*", (route) => {
			const requestUrl = route.request().url();
			let origin: string;
			try {
				origin = new URL(requestUrl).origin;
			} catch {
				// Unparseable target (data:, about: with a hostile shape, ...): refuse.
				return route.abort("blockedbyclient");
			}
			if (allowedOrigins.has(origin)) {
				return route.continue();
			}
			return route.abort("blockedbyclient");
		});
		await use(page);
	},
});

export { expect } from "@playwright/test";
