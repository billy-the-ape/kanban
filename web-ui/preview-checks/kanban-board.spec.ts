import { expect, test } from "./fixtures";

/**
 * ER-07: the first approved check suite — the Kanban seeded board (ER-04).
 *
 * This spec is Kanban-authored trusted code: it only navigates and asserts, it
 * never mutates the board, and it runs against whatever preview origin the
 * runner resolved (never a fixed port). The demo project it checks is the
 * deterministic seed `src/preview/kanban-demo-seed.ts` creates for every Kanban
 * preview: cards demo1..demo6 on a fixed board.
 */

test("seeded board renders columns and cards", async ({ page }) => {
	await page.goto("/demo-project");
	await expect(page).toHaveTitle(/Kanban/);
	await expect(page.getByText("Backlog", { exact: true }).first()).toBeVisible();
	await expect(page.getByText("In Progress", { exact: true }).first()).toBeVisible();
	await expect(page.getByText("Review", { exact: true }).first()).toBeVisible();
	// The seeded backlog card demo1, by stable id and by its seeded title.
	await expect(page.locator('[data-task-id="demo1"]')).toBeVisible();
	await expect(page.getByText("Add a Preview section to README.md").first()).toBeVisible();
	// A seeded in-progress card is present too: the seed is deterministic.
	await expect(page.locator('[data-task-id="demo4"]')).toBeVisible();
});

test("seeded task detail opens from a deep link", async ({ page }) => {
	await page.goto("/demo-project?task=demo4");
	// The detail view for demo4 renders the card's stored prompt; the seed text
	// is fixed, so this is a stable navigation assertion rather than a guess
	// about which panel the detail view happens to focus.
	await expect(page.getByText("why this project exists inside a preview").first()).toBeVisible();
});

test("clicking a seeded card opens its detail", async ({ page }) => {
	await page.goto("/demo-project");
	const card = page.locator('[data-task-id="demo1"]').first();
	await expect(card).toBeVisible();
	await card.click();
	await expect(page.getByText("Add a Preview section to README.md").first()).toBeVisible();
	await expect(page.getByText("what this project is for").first()).toBeVisible();
});
