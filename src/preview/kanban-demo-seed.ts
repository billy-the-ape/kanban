// ER-04: the disposable demo a Kanban preview of Kanban runs against.
//
// A preview mounts the *task worktree* read-only at `/srv/preview`, and that mount is the source
// code — the very thing the operator edits to watch HMR. It is not the project Kanban manages.
// Running the inner instance against the task checkout would give the demo a board whose cards
// point at the outer Kanban's own worktrees, and one `Start` inside the frame would create a
// nested task worktree from a tree the agent is actively editing. So the demo is a synthetic Git
// project of its own, created under the *state root* (a per-generation tmpfs in the container),
// registered through the ordinary workspace interfaces, and seeded with deterministic cards.
//
// Nothing here is written into the source worktree, and nothing needs a database: Kanban's board
// state is file-backed, so the fixture is an ordinary `mutateWorkspaceState` through the same code
// path the runtime API uses. Disposal is the state root disappearing.
import { execFile } from "node:child_process";
import { mkdir, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { promisify } from "node:util";

import type { RuntimeBoardCard, RuntimeBoardColumnId } from "../core/api-contract";
import { createGitProcessEnv } from "../core/git-process-env";
import { getRuntimeHomePath, loadWorkspaceContext, mutateWorkspaceState } from "../state/workspace-state";

const execFileAsync = promisify(execFile);

/** Directory under the runtime state root that holds preview demos. */
export const KANBAN_PREVIEW_DEMO_ROOT_DIR_NAME = "preview-demo";
/**
 * The demo project's folder name doubles as its workspace id (`toWorkspaceIdBase` slugifies the
 * folder name), so this constant is also the first path segment of every demo URL.
 */
export const KANBAN_PREVIEW_DEMO_PROJECT_NAME = "demo-project";
/** Workspace id the seeded demo is reachable under, when nothing collided with it. */
export const KANBAN_PREVIEW_DEMO_WORKSPACE_ID = "demo-project";
/** The base ref every seeded card is started from — the demo repo's only branch. */
export const KANBAN_PREVIEW_DEMO_BASE_REF = "main";

const DEMO_COMMIT_DATE = "2024-01-01T00:00:00+00:00";
/**
 * Fixed timestamps for the seeded cards. They exist because a deterministic board has to be
 * byte-stable: two previews of two different tasks should show the same demo, and a re-seed should
 * not reshuffle the order a screenshot was taken in.
 */
const DEMO_EPOCH_MS = Date.parse(DEMO_COMMIT_DATE);

export interface KanbanPreviewDemoCardFixture {
	columnId: RuntimeBoardColumnId;
	card: RuntimeBoardCard;
}

/**
 * The seeded board: enough of a real project that the four surfaces a preview is judged on are
 * reachable — a backlog with work to start, a running task, a review card whose **PRs** tab shows
 * the empty state (the demo repo has no remote, so there is nothing to link), and a finished card.
 *
 * Ids are fixed and human-readable because the acceptance path is a URL a human types
 * (`/demo-project?task=demo4`), and because a re-seed must be a no-op rather than a second copy.
 */
export function buildKanbanPreviewDemoCardFixtures(): KanbanPreviewDemoCardFixture[] {
	const fixtures: KanbanPreviewDemoCardFixture[] = [];
	const card = (
		id: string,
		title: string,
		prompt: string,
		columnId: RuntimeBoardColumnId,
		options: { startInPlanMode?: boolean } = {},
	): void => {
		const timestamp = DEMO_EPOCH_MS + fixtures.length * 60_000;
		fixtures.push({
			columnId,
			card: {
				id,
				title,
				prompt,
				startInPlanMode: options.startInPlanMode === true,
				autoReviewEnabled: false,
				baseRef: KANBAN_PREVIEW_DEMO_BASE_REF,
				createdAt: timestamp,
				updatedAt: timestamp,
			},
		});
	};

	card(
		"demo1",
		"Add a Preview section to README.md",
		"Add a short `## Preview` section to README.md that says what this project is for.",
		"backlog",
	);
	card(
		"demo2",
		"Record the seeded tasks in notes/seeded.md",
		"Create `notes/seeded.md` listing the tasks this project already contains.",
		"backlog",
		{ startInPlanMode: true },
	);
	card(
		"demo3",
		"Give the demo project a one-line tagline",
		"Add a one-line tagline under the heading in README.md.",
		"backlog",
	);
	card(
		"demo4",
		"Explain what the demo project is for",
		"Explain, in README.md, why this project exists inside a preview.",
		"in_progress",
	);
	card(
		"demo5",
		"Add a CHANGELOG entry",
		"Create CHANGELOG.md with one entry describing the seeded demo project.",
		"review",
	);
	card("demo6", "Seed the demo project", "Create the demo project with its first commit.", "done");

	return fixtures;
}

/** All seeded task ids, in board order. */
export function getKanbanPreviewDemoTaskIds(): string[] {
	return buildKanbanPreviewDemoCardFixtures().map((fixture) => fixture.card.id);
}

/** The detail route a seeded card opens at — the deep link the operator smoke test uses. */
export function kanbanPreviewDemoDetailPath(taskId: string): string {
	return `/${encodeURIComponent(KANBAN_PREVIEW_DEMO_WORKSPACE_ID)}?task=${encodeURIComponent(taskId)}`;
}

/** The demo root inside a state root (`<stateRoot>/preview-demo`). */
export function getKanbanPreviewDemoRootPath(stateRoot: string = getRuntimeHomePath()): string {
	return join(stateRoot, KANBAN_PREVIEW_DEMO_ROOT_DIR_NAME);
}

/** The demo project inside a state root (`<stateRoot>/preview-demo/demo-project`). */
export function getKanbanPreviewDemoProjectPath(stateRoot: string = getRuntimeHomePath()): string {
	return join(getKanbanPreviewDemoRootPath(stateRoot), KANBAN_PREVIEW_DEMO_PROJECT_NAME);
}

/** Git environment that cannot read, or be read by, the host's Git configuration. */
export function buildKanbanPreviewDemoGitEnv(demoPath: string): NodeJS.ProcessEnv {
	return createGitProcessEnv({
		// An isolated commit must not pick up the developer's identity, aliases, hooks, fsmonitor,
		// or `includeIf` rules — nor write anything back into their global config.
		GIT_CONFIG_GLOBAL: "/dev/null",
		GIT_CONFIG_SYSTEM: "/dev/null",
		GIT_CONFIG_NOSYSTEM: "1",
		GIT_TERMINAL_PROMPT: "0",
		HOME: demoPath,
		GIT_AUTHOR_NAME: "Kanban Preview",
		GIT_AUTHOR_EMAIL: "preview@kanban.local",
		GIT_AUTHOR_DATE: DEMO_COMMIT_DATE,
		GIT_COMMITTER_NAME: "Kanban Preview",
		GIT_COMMITTER_EMAIL: "preview@kanban.local",
		GIT_COMMITTER_DATE: DEMO_COMMIT_DATE,
	});
}

export type KanbanPreviewDemoGitRunner = (args: readonly string[], cwd: string) => Promise<void>;

export interface SeedKanbanPreviewDemoOptions {
	/** Where the demo project lives. Inside the state root, never in the source worktree. */
	demoPath: string;
	/** Override for tests that must not shell out to git. */
	runGit?: KanbanPreviewDemoGitRunner;
}

export interface SeedKanbanPreviewDemoResult {
	demoPath: string;
	workspaceId: string;
	taskIds: string[];
	/** Whether the project directory and its first commit were created by this call. */
	createdProject: boolean;
	/** Whether the seeded cards were written by this call (false = already present). */
	seededBoard: boolean;
}

async function exists(path: string): Promise<boolean> {
	try {
		await stat(path);
		return true;
	} catch {
		return false;
	}
}

async function defaultGitRunner(args: readonly string[], cwd: string): Promise<void> {
	await execFileAsync("git", [...args], { cwd, env: buildKanbanPreviewDemoGitEnv(cwd) });
}

/** Files the demo project starts with. Small, text-only, and obviously a fixture. */
function demoProjectFiles(): Array<{ path: string; content: string }> {
	return [
		{
			path: "README.md",
			content: `# Kanban preview demo

This repository is a throwaway project created by a Kanban preview so the inner Kanban has
somewhere to put its own board. It is not the source code being previewed, and it is not the
task's worktree.

Delete it by stopping the environment: the demo lives under the preview's disposable state root.
`,
		},
		{
			path: "notes/about.md",
			content: `# About

The seeded board in the preview belongs to this project. Nothing here is read from, or written to,
the Kanban instance that started the preview.
`,
		},
	];
}

/**
 * Create the demo project and seed its board. Safe to call on every launch: an existing project is
 * left alone (its commits are real history by then) and a board that already has cards is never
 * re-seeded, so Restart does not wipe what the operator did inside the frame.
 */
export async function seedKanbanPreviewDemo(
	options: SeedKanbanPreviewDemoOptions,
): Promise<SeedKanbanPreviewDemoResult> {
	const demoPath = options.demoPath;
	const runGit = options.runGit ?? defaultGitRunner;

	let createdProject = false;
	if (!(await exists(demoPath))) {
		await mkdir(demoPath, { recursive: true });
	}
	// A `.git` entry of any kind (directory, or the `gitdir:` file of a linked worktree) means the
	// project already has history. Only a directory with no Git metadata at all is initialised.
	if (!(await exists(join(demoPath, ".git")))) {
		await runGit(["init", "--initial-branch", KANBAN_PREVIEW_DEMO_BASE_REF, "--quiet"], demoPath);
		for (const file of demoProjectFiles()) {
			const filePath = join(demoPath, file.path);
			await mkdir(join(filePath, ".."), { recursive: true });
			await writeFile(filePath, file.content, "utf8");
		}
		await runGit(["add", "--all"], demoPath);
		await runGit(["commit", "--quiet", "-m", "Seed the Kanban preview demo project"], demoPath);
		createdProject = true;
	}

	const context = await loadWorkspaceContext(demoPath);
	const fixtures = buildKanbanPreviewDemoCardFixtures();
	let seededBoard = false;

	await mutateWorkspaceState<void>(demoPath, (state) => {
		const columns = state.board.columns.map((column) => ({ ...column, cards: [...column.cards] }));
		const existing = columns.reduce((total, column) => total + column.cards.length, 0);
		// Seed an empty board only. A board with cards on it belongs to whoever is looking at the
		// frame: restarting a preview must not re-add a card the operator deleted, nor resurrect a
		// demo task they finished and moved. `Restart environment` is not "reset the demo".
		if (existing > 0) {
			return { value: undefined, board: { ...state.board, columns }, save: false };
		}
		for (const fixture of fixtures) {
			const column = columns.find((entry) => entry.id === fixture.columnId);
			if (!column) {
				continue;
			}
			column.cards.push(fixture.card);
			seededBoard = true;
		}
		return { value: undefined, board: { ...state.board, columns } };
	});

	return {
		demoPath,
		workspaceId: context.workspaceId,
		taskIds: [...getKanbanPreviewDemoTaskIds()],
		createdProject,
		seededBoard,
	};
}
