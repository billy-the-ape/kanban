import { expect, test } from "./fixtures";

/**
 * ER-07: the generic runner for a bounded set of Playwright interactions.
 *
 * The interaction list arrives as validated JSON through
 * `KANBAN_PREVIEW_CHECK_INTERACTIONS` (the runtime bounds and validates it
 * before the worker starts, and this spec re-checks the shape as defense in
 * depth). It is data, never code: the spec only knows the fixed vocabulary of
 * `runtimePreviewCheckInteractionSchema` (mirrored below as a plain type —
 * Playwright does not resolve the web-ui `@runtime-contract` alias).
 *
 * When the env is absent (an approved-suite run), this file defines no tests.
 */

type PreviewCheckInteraction =
	| { action: "goto"; route: string }
	| { action: "expectText"; text: string }
	| { action: "clickText"; text: string };

function parseInteractions(raw: string | undefined): PreviewCheckInteraction[] | null {
	if (raw === undefined || raw.trim().length === 0) {
		return null;
	}
	const parsed: unknown = JSON.parse(raw);
	if (!Array.isArray(parsed) || parsed.length === 0 || parsed.length > 12) {
		throw new Error("KANBAN_PREVIEW_CHECK_INTERACTIONS must be a non-empty JSON array of at most 12 interactions.");
	}
	for (const entry of parsed) {
		if (entry === null || typeof entry !== "object" || Array.isArray(entry)) {
			throw new Error("Each interaction must be an object.");
		}
		const record = entry as Record<string, unknown>;
		const action = record.action;
		if (action === "goto") {
			if (typeof record.route !== "string" || record.route.length === 0 || record.route.length > 500) {
				throw new Error("A goto interaction needs a route between 1 and 500 characters.");
			}
		} else if (action === "expectText" || action === "clickText") {
			if (typeof record.text !== "string" || record.text.length === 0 || record.text.length > 200) {
				throw new Error(`An ${String(action)} interaction needs text between 1 and 200 characters.`);
			}
		} else {
			throw new Error(`Unknown interaction action: ${JSON.stringify(action)}`);
		}
	}
	return parsed as PreviewCheckInteraction[];
}

function describeInteraction(interaction: PreviewCheckInteraction, index: number): string {
	switch (interaction.action) {
		case "goto":
			return `interaction ${index + 1}: goto ${interaction.route}`;
		case "expectText":
			return `interaction ${index + 1}: expect text`;
		case "clickText":
			return `interaction ${index + 1}: click text`;
	}
}

const interactions = parseInteractions(process.env.KANBAN_PREVIEW_CHECK_INTERACTIONS);

if (interactions !== null) {
	test("run the requested bounded interactions", async ({ page }) => {
		for (const [index, interaction] of interactions.entries()) {
			// One named step per interaction: the failed-step evidence a check
			// returns points at the interaction that broke, not a bare test title.
			await test.step(describeInteraction(interaction, index), async () => {
				switch (interaction.action) {
					case "goto":
						await page.goto(interaction.route);
						break;
					case "expectText":
						await expect(page.getByText(interaction.text).first()).toBeVisible();
						break;
					case "clickText":
						await page.getByText(interaction.text).first().click();
						break;
				}
			});
		}
	});
}
