// ER-08: the project route-mapping reader and the changed-file target resolver.
//
// The rules these tests pin are the ones the follow lane cannot guess around:
// a malformed or unsafe declaration is a reported issue (never a partial
// mapping), a path only matches a pattern at a segment boundary, and a file
// that maps to two different targets is ambiguous — reported, never resolved
// by picking one.

import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import {
	findPreviewMappingForHint,
	type PreviewRouteMappings,
	previewMatchPatternCovers,
	readPreviewRouteMappings,
	resolvePreviewRouteTargets,
	validatePreviewFollowRoute,
	validatePreviewRouteMappings,
} from "../../../src/preview/preview-route-mappings";

const tempDirs: string[] = [];

async function makeRepoRoot(files: Record<string, string> = {}): Promise<string> {
	const dir = await mkdtemp(join(tmpdir(), "kanban-route-mappings-"));
	tempDirs.push(dir);
	for (const [path, content] of Object.entries(files)) {
		const full = join(dir, path);
		await mkdir(join(full, ".."), { recursive: true });
		await writeFile(full, content, "utf8");
	}
	return dir;
}

afterEach(async () => {
	await Promise.all(tempDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true }).catch(() => undefined)));
});

function writeMappings(repoRoot: string, value: unknown): Promise<void> {
	return mkdir(join(repoRoot, ".cline", "kanban"), { recursive: true }).then(() =>
		writeFile(join(repoRoot, ".cline", "kanban", "preview-routes.json"), JSON.stringify(value), "utf8"),
	);
}

describe("validatePreviewFollowRoute", () => {
	it("accepts root-relative routes, including query and anchor-free deep links", () => {
		expect(validatePreviewFollowRoute("/")).toBeNull();
		expect(validatePreviewFollowRoute("/demo-project?task=demo4")).toBeNull();
		expect(validatePreviewFollowRoute("/a/b/c")).toBeNull();
	});

	it("refuses schemes, protocol-relative routes, backslashes, .. segments, and control characters", () => {
		expect(validatePreviewFollowRoute("https://evil.example/x")).not.toBeNull();
		expect(validatePreviewFollowRoute("//evil.example/x")).not.toBeNull();
		expect(validatePreviewFollowRoute("demo-project")).not.toBeNull();
		expect(validatePreviewFollowRoute("/a\\b")).not.toBeNull();
		expect(validatePreviewFollowRoute("/a/../b")).not.toBeNull();
		expect(validatePreviewFollowRoute("/a\u0000b")).not.toBeNull();
		expect(validatePreviewFollowRoute("")).not.toBeNull();
	});
});

describe("readPreviewRouteMappings", () => {
	it("reports an absent file as an ordinary absence, not an issue", async () => {
		const repoRoot = await makeRepoRoot();
		const read = await readPreviewRouteMappings(repoRoot);
		expect(read.present).toBe(false);
		expect(read.mappings).toBeNull();
		expect(read.issues).toEqual([]);
	});

	it("reads a valid committed-style file", async () => {
		const repoRoot = await makeRepoRoot();
		await writeMappings(repoRoot, {
			schemaVersion: 1,
			routes: [
				{
					id: "kanban-board",
					match: ["web-ui/src/components/board-card.tsx"],
					route: "/demo-project",
					component: null,
				},
			],
		});
		const read = await readPreviewRouteMappings(repoRoot);
		expect(read.present).toBe(true);
		expect(read.issues).toEqual([]);
		expect(read.mappings?.routes).toEqual([
			{
				id: "kanban-board",
				match: ["web-ui/src/components/board-card.tsx"],
				route: "/demo-project",
				component: null,
			},
		]);
	});

	it("reports malformed files field by field instead of guessing", async () => {
		const repoRoot = await makeRepoRoot();
		await writeMappings(repoRoot, {
			schemaVersion: 2,
			routes: [
				{ id: "../escape", match: ["web-ui"], route: "/ok" },
				{ id: "bad-match", match: ["/absolute"], route: "/ok" },
				{ id: "bad-route", match: ["web-ui"], route: "not-relative" },
				{ id: "dup", match: ["web-ui"], route: "/dup" },
				{ id: "dup", match: ["web-ui"], route: "/dup2" },
				{ id: "bad-component", match: ["web-ui"], route: "/ok", component: "x\u0007y" },
			],
		});
		const read = await readPreviewRouteMappings(repoRoot);
		expect(read.present).toBe(true);
		expect(read.mappings).toBeNull();
		const messages = read.issues.map((issue) => issue.message).join(" | ");
		expect(messages).toContain("unsupported schemaVersion");
		expect(messages).toContain("entry id");
		expect(messages).toContain("repository-relative");
		expect(messages).toContain("root-relative");
		expect(messages).toContain("duplicate mapping id");
		expect(messages).toContain("control characters");
	});

	it("refuses an unreadable file (a directory at the record path is a deterministic error)", async () => {
		const repoRoot = await makeRepoRoot();
		await mkdir(join(repoRoot, ".cline", "kanban", "preview-routes.json"), { recursive: true });
		const read = await readPreviewRouteMappings(repoRoot);
		expect(read.present).toBe(true);
		expect(read.mappings).toBeNull();
		expect(read.issues.length).toBeGreaterThan(0);
	});
});

describe("previewMatchPatternCovers", () => {
	it("matches at segment boundaries only", () => {
		expect(previewMatchPatternCovers("web-ui/src", "web-ui/src/components/x.tsx")).toBe(true);
		expect(previewMatchPatternCovers("web-ui/src", "web-ui/src")).toBe(true);
		expect(previewMatchPatternCovers("web-ui/src", "web-ui/src-other/x.tsx")).toBe(false);
		expect(previewMatchPatternCovers("web-ui/src/a.ts", "web-ui/src/a.ts")).toBe(true);
		expect(previewMatchPatternCovers("web-ui/src", "web-ui/other/a.ts")).toBe(false);
	});
});

function mappings(
	entries: Array<{ id: string; match: string[]; route: string; component?: string | null }>,
): PreviewRouteMappings {
	return {
		schemaVersion: 1,
		routes: entries.map((entry) => ({ ...entry, component: entry.component ?? null })),
	};
}

describe("resolvePreviewRouteTargets", () => {
	it("maps changed paths to the single deterministic target", () => {
		const result = resolvePreviewRouteTargets(
			mappings([
				{ id: "board", match: ["web-ui/src/components/board-card.tsx"], route: "/demo-project" },
				{ id: "detail", match: ["web-ui/src/components/detail-panels"], route: "/demo-project?task=demo4" },
			]),
			["web-ui/src/components/board-card.tsx"],
		);
		expect(result.target).toEqual({
			route: "/demo-project",
			component: null,
			mappingIds: ["board"],
		});
	});

	it("reports ambiguity instead of picking a route", () => {
		const result = resolvePreviewRouteTargets(
			mappings([
				{ id: "board", match: ["web-ui/src/components/board-card.tsx"], route: "/demo-project" },
				{ id: "detail", match: ["web-ui/src/components/detail-panels"], route: "/demo-project?task=demo4" },
			]),
			["web-ui/src/components/board-card.tsx", "web-ui/src/components/detail-panels/preview-panel.tsx"],
		);
		expect(result.target).toBeNull();
		expect(result.candidates.map((candidate) => candidate.route).sort()).toEqual([
			"/demo-project",
			"/demo-project?task=demo4",
		]);
	});

	it("yields nothing for backend-only changes (no pattern matches)", () => {
		const result = resolvePreviewRouteTargets(
			mappings([{ id: "board", match: ["web-ui/src/components/board"], route: "/demo-project" }]),
			["src/core/task-board-mutations.ts"],
		);
		expect(result.target).toBeNull();
		expect(result.candidates).toEqual([]);
	});

	it("carries a declared component anchor onto the target", () => {
		const result = resolvePreviewRouteTargets(
			mappings([
				{
					id: "detail",
					match: ["web-ui/src/components/detail-panels"],
					route: "/demo-project?task=demo4",
					component: "task-detail",
				},
			]),
			["web-ui/src/components/detail-panels/activity-transcript-panel.tsx"],
		);
		expect(result.target?.component).toBe("task-detail");
	});
});

describe("findPreviewMappingForHint", () => {
	it("resolves a hint by route or by id, and refuses anything else", () => {
		const declared = mappings([
			{ id: "board", match: ["web-ui/src/components/board"], route: "/demo-project" },
			{ id: "detail", match: ["web-ui/src/components/detail-panels"], route: "/demo-project?task=demo4" },
		]);
		expect(findPreviewMappingForHint(declared, { route: "/demo-project" })?.id).toBe("board");
		expect(findPreviewMappingForHint(declared, { route: "detail" })?.id).toBe("detail");
		expect(findPreviewMappingForHint(declared, { route: "https://evil.example" })).toBeNull();
		expect(findPreviewMappingForHint(declared, { route: "/unmapped" })).toBeNull();
	});
});

describe("validatePreviewRouteMappings", () => {
	it("bounds the entry count and reports it", () => {
		const routes = Array.from({ length: 40 }, (_unused, index) => ({
			id: `entry-${String(index)}`,
			match: ["web-ui"],
			route: `/r${String(index)}`,
		}));
		const { issues } = validatePreviewRouteMappings({ schemaVersion: 1, routes });
		expect(issues.some((issue) => issue.message.includes("at most 32"))).toBe(true);
	});
});

describe("the committed Kanban mapping", () => {
	it("is valid project content that covers the board and the seeded task detail", async () => {
		// The shipped mapping is the pilot's target source, so the file the repo
		// commits must parse cleanly under the same validator a launch uses.
		const raw = await readFile(join(process.cwd(), ".cline", "kanban", "preview-routes.json"), "utf8");
		const { mappings, issues } = validatePreviewRouteMappings(JSON.parse(raw));
		expect(issues).toEqual([]);
		const ids = mappings.routes.map((entry) => entry.id);
		expect(ids).toContain("kanban-board");
		expect(ids).toContain("kanban-task-detail");
		const board = mappings.routes.find((entry) => entry.id === "kanban-board");
		const detail = mappings.routes.find((entry) => entry.id === "kanban-task-detail");
		expect(board?.route).toBe("/demo-project");
		// The task detail deep link carries the seeded demo card's parameters.
		expect(detail?.route).toContain("/demo-project?");
		expect(detail?.route).toContain("task=");
		// A board file resolves to the board target, and a detail file to the detail target.
		expect(resolvePreviewRouteTargets(mappings, ["web-ui/src/components/board-card.tsx"]).target?.route).toBe(
			"/demo-project",
		);
		expect(
			resolvePreviewRouteTargets(mappings, ["web-ui/src/components/detail-panels/preview-panel.tsx"]).target?.route,
		).toBe(detail?.route);
	});
});
