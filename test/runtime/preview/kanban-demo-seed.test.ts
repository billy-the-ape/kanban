import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, beforeEach, describe, expect, it } from "vitest";

import type { RuntimeBoardColumnId } from "../../../src/core/api-contract";
import {
	buildKanbanPreviewDemoCardFixtures,
	buildKanbanPreviewDemoGitEnv,
	getKanbanPreviewDemoProjectPath,
	getKanbanPreviewDemoRootPath,
	getKanbanPreviewDemoTaskIds,
	KANBAN_PREVIEW_DEMO_BASE_REF,
	KANBAN_PREVIEW_DEMO_WORKSPACE_ID,
	kanbanPreviewDemoDetailPath,
	seedKanbanPreviewDemo,
} from "../../../src/preview/kanban-demo-seed";
import { KANBAN_HOME_DIR_ENV } from "../../../src/state/runtime-home-paths";
import {
	getRuntimeHomePath,
	getWorkspaceDirectoryPath,
	listWorkspaceIndexEntries,
	loadWorkspaceState,
} from "../../../src/state/workspace-state";

const stateRootEnvName = KANBAN_HOME_DIR_ENV;
let originalStateRoot: string | undefined;
let stateRoot = "";

beforeEach(async () => {
	originalStateRoot = process.env[stateRootEnvName];
	// The demo's whole point is that an inner Kanban has somewhere to write. Redirecting the state
	// root is how the suite stays out of the developer's `~/.cline` *and* how the override that ER-04
	// adds gets exercised, instead of trusting the global test-home setup to absorb it.
	stateRoot = await mkdtemp(join(tmpdir(), "kanban-preview-demo-"));
	process.env[stateRootEnvName] = stateRoot;
});

afterEach(async () => {
	if (originalStateRoot === undefined) {
		delete process.env[stateRootEnvName];
	} else {
		process.env[stateRootEnvName] = originalStateRoot;
	}
	await rm(stateRoot, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
});

function columnCards(state: Awaited<ReturnType<typeof loadWorkspaceState>>, columnId: RuntimeBoardColumnId) {
	return state.board.columns.find((column) => column.id === columnId)?.cards ?? [];
}

describe("buildKanbanPreviewDemoCardFixtures", () => {
	it("spreads the seeded work across the columns a preview has to demonstrate", () => {
		const fixtures = buildKanbanPreviewDemoCardFixtures();
		const byColumn = new Map<RuntimeBoardColumnId, number>();
		for (const fixture of fixtures) {
			byColumn.set(fixture.columnId, (byColumn.get(fixture.columnId) ?? 0) + 1);
		}
		expect(byColumn.get("backlog")).toBeGreaterThanOrEqual(3);
		expect(byColumn.get("in_progress")).toBeGreaterThanOrEqual(1);
		// The PR pane's empty state is only reachable from a card that exists and has no links, so a
		// review card is a required part of the fixture, not a nice-to-have.
		expect(byColumn.get("review")).toBeGreaterThanOrEqual(1);
		expect(byColumn.get("done")).toBeGreaterThanOrEqual(1);
		for (const fixture of fixtures) {
			expect(fixture.card.baseRef).toBe(KANBAN_PREVIEW_DEMO_BASE_REF);
			expect(fixture.card.pullRequests ?? []).toHaveLength(0);
			expect(fixture.card.createdAt).toBeLessThanOrEqual(fixture.card.updatedAt);
		}
	});

	it("uses the same task ids on every call, because the acceptance path is a typed URL", () => {
		expect(getKanbanPreviewDemoTaskIds()).toEqual(getKanbanPreviewDemoTaskIds());
		expect(getKanbanPreviewDemoTaskIds()).toContain("demo4");
		expect(kanbanPreviewDemoDetailPath("demo4")).toBe(`/${KANBAN_PREVIEW_DEMO_WORKSPACE_ID}?task=demo4`);
	});
});

describe("getKanbanPreviewDemoProjectPath", () => {
	it("lives under the runtime state root, never under the source worktree", () => {
		expect(getKanbanPreviewDemoProjectPath("/state")).toBe(join("/state", "preview-demo", "demo-project"));
		expect(getKanbanPreviewDemoRootPath()).toBe(join(getRuntimeHomePath(), "preview-demo"));
	});
});

describe("seedKanbanPreviewDemo", () => {
	it("creates a disposable git project, registers it, and seeds its board under the state root", async () => {
		const demoPath = getKanbanPreviewDemoProjectPath(stateRoot);
		const result = await seedKanbanPreviewDemo({ demoPath });

		expect(result).toMatchObject({
			demoPath,
			workspaceId: KANBAN_PREVIEW_DEMO_WORKSPACE_ID,
			createdProject: true,
			seededBoard: true,
		});
		expect(demoPath.startsWith(stateRoot)).toBe(true);

		// A real commit: Kanban resolves a project through git, so a directory without history would
		// read as an unprepared project the moment the inner runtime listed it.
		const readme = await readFile(join(demoPath, "README.md"), "utf8");
		expect(readme).toContain("preview");
		const head = await readFile(join(demoPath, ".git", "refs", "heads", KANBAN_PREVIEW_DEMO_BASE_REF), "utf8");
		expect(head.trim()).toMatch(/^[0-9a-f]{40}$/);

		const registered = await listWorkspaceIndexEntries();
		expect(registered.some((entry) => entry.workspaceId === KANBAN_PREVIEW_DEMO_WORKSPACE_ID)).toBe(true);

		const state = await loadWorkspaceState(demoPath);
		expect(columnCards(state, "backlog").map((card) => card.id)).toContain("demo1");
		expect(columnCards(state, "review").map((card) => card.id)).toContain("demo5");
		// The board file belongs to the redirected state root, which is the difference between a
		// disposable demo and a second writer in the operator's own Kanban state.
		expect(state.board.columns.length).toBeGreaterThan(0);
		expect(getWorkspaceDirectoryPath(KANBAN_PREVIEW_DEMO_WORKSPACE_ID).startsWith(stateRoot)).toBe(true);
	});

	it("is a no-op the second time, so Restart does not overwrite what the frame did", async () => {
		const demoPath = getKanbanPreviewDemoProjectPath(stateRoot);
		await seedKanbanPreviewDemo({ demoPath });

		const state = await loadWorkspaceState(demoPath);
		const seededIds = state.board.columns.flatMap((column) => column.cards.map((card) => card.id));
		const seededTitle = state.board.columns.find((column) => column.id === "backlog")?.cards[0]?.title ?? "";
		expect(seededIds.length).toBeGreaterThan(1);

		const again = await seedKanbanPreviewDemo({ demoPath });
		expect(again.createdProject).toBe(false);
		expect(again.seededBoard).toBe(false);

		const reloaded = await loadWorkspaceState(demoPath);
		const reloadedIds = reloaded.board.columns.flatMap((column) => column.cards.map((card) => card.id));
		expect(reloadedIds).toEqual(seededIds);
		expect(reloaded.board.columns.find((column) => column.id === "backlog")?.cards[0]?.title).toBe(seededTitle);
	});

	it("leaves a board that already has cards alone rather than re-adding the demo tasks", async () => {
		const demoPath = getKanbanPreviewDemoProjectPath(stateRoot);
		await seedKanbanPreviewDemo({ demoPath });
		const firstIds = (await loadWorkspaceState(demoPath)).board.columns
			.flatMap((column) => column.cards)
			.map((card) => card.id);
		expect(firstIds).toContain("demo6");

		// Simulate the operator trashing every seeded card: the next launch must not resurrect them.
		const { mutateWorkspaceState } = await import("../../../src/state/workspace-state");
		await mutateWorkspaceState<void>(demoPath, (state) => ({
			value: undefined,
			board: {
				...state.board,
				columns: state.board.columns.map((column) => ({ ...column, cards: [] })),
			},
		}));
		// A board with *some* card on it is "someone is using this project", which is the same rule.
		await mutateWorkspaceState<void>(demoPath, (state) => ({
			value: undefined,
			board: {
				...state.board,
				columns: state.board.columns.map((column, index) =>
					index === 0
						? {
								...column,
								cards: [
									{
										id: "mine1",
										title: "My own task",
										prompt: "Written inside the frame.",
										startInPlanMode: false,
										baseRef: KANBAN_PREVIEW_DEMO_BASE_REF,
										createdAt: 1,
										updatedAt: 1,
									},
								],
							}
						: { ...column, cards: [] },
				),
			},
		}));

		const again = await seedKanbanPreviewDemo({ demoPath });
		expect(again.seededBoard).toBe(false);
		const after = await loadWorkspaceState(demoPath);
		const ids = after.board.columns.flatMap((column) => column.cards.map((card) => card.id));
		expect(ids).toEqual(["mine1"]);
	});

	it("keeps the demo commit out of the developer's git configuration and routing", async () => {
		// A preview is created by whatever process started the dev server, which on a pilot host is a
		// shell that may hold a hook's `GIT_DIR`/`GIT_INDEX_FILE` and always holds a real global
		// config. Either one leaking would make the demo's first commit land somewhere that is not
		// the demo — or, with `core.fsmonitor`, run the demo's code against the developer's own repos.
		process.env.GIT_DIR = "/somewhere/not-the-demo";
		process.env.GIT_INDEX_FILE = "/somewhere/not-the-demo/index";
		try {
			const env = buildKanbanPreviewDemoGitEnv("/demo");
			expect(env.GIT_DIR).toBeUndefined();
			expect(env.GIT_INDEX_FILE).toBeUndefined();
			expect(env.GIT_CONFIG_GLOBAL).toBe("/dev/null");
			expect(env.GIT_CONFIG_NOSYSTEM).toBe("1");
			expect(env.HOME).toBe("/demo");
			expect(env.GIT_AUTHOR_EMAIL).toContain("kanban.local");
			expect(env.GIT_COMMITTER_DATE).toBeDefined();
		} finally {
			delete process.env.GIT_DIR;
			delete process.env.GIT_INDEX_FILE;
		}
	});
});
