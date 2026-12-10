import { mkdir, mkdtemp, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";

import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { PREVIEW_DEFAULT_APPLICATION_PORT, type RuntimePreviewEffectiveProfile } from "../../../src/core/api-contract";
import {
	collectEscapingSymlinks,
	PREVIEW_CONTAINER_WORKTREE_ROOT,
	planPreviewMounts,
} from "../../../src/preview/preview-mounts";

const baseProfile: RuntimePreviewEffectiveProfile = {
	enabled: true,
	directory: ".",
	command: "npm",
	args: ["run", "dev"],
	applicationPort: PREVIEW_DEFAULT_APPLICATION_PORT,
	entryPath: "/",
	readinessPath: "/",
	readinessTimeoutMs: 30_000,
	image: "node:22-slim",
	writablePaths: [],
	limits: { cpus: 1, memoryMb: 1024, pids: 256 },
	env: [],
	// ER-05: an ER-04 profile in test clothing. The mount planner has to treat a profile with no
	// services, no setup steps, and nothing to prepare as exactly the single-app environment it was
	// before ER-05, so most mount tests keep these values instead of inventing services.
	dependencies: { roots: [], toolchains: [], prepare: "auto" },
	services: [],
	setup: { migrate: null, seed: null },
	shareSafeForWan: false,
};

function profileWith(overrides: Partial<RuntimePreviewEffectiveProfile>): RuntimePreviewEffectiveProfile {
	return { ...baseProfile, ...overrides };
}

async function issueText(issues: { field: string; message: string }[]): Promise<string> {
	return issues.map((issue) => `${issue.field}: ${issue.message}`).join(" | ");
}

describe("planPreviewMounts", () => {
	let root: string;
	let outside: string;

	beforeEach(async () => {
		root = await mkdtemp(join(tmpdir(), "kanban-preview-mounts-"));
		outside = await mkdtemp(join(tmpdir(), "kanban-preview-outside-"));
		await mkdir(join(root, "src"), { recursive: true });
		await writeFile(join(root, "package.json"), "{}", "utf8");
		await writeFile(join(root, "src", "index.ts"), "export const x = 1;", "utf8");
		await mkdir(join(root, "tmp"), { recursive: true });
		await writeFile(join(root, "tmp", "cache.txt"), "cache", "utf8");
	});

	afterEach(async () => {
		await rm(root, { recursive: true, force: true });
		await rm(outside, { recursive: true, force: true });
	});

	it("refuses a mount path the engine cannot parse as one field", async () => {
		// `--mount` is a comma-separated `key=value` list, so a comma in a path is option
		// injection into the mount rather than an unusual directory name: the engine lets a
		// later `src=` win, which would bind-mount an arbitrary host directory read-write.
		const commaRoot = await mkdtemp(join(tmpdir(), "kanban-preview-comma-"));
		const worktree = join(commaRoot, "my,proj");
		await mkdir(join(worktree, "src"), { recursive: true });
		const plan = await planPreviewMounts({ worktreePath: worktree, profile: profileWith({}) });
		expect(plan.mounts).toEqual([]);
		expect(await issueText(plan.issues)).toContain("cannot be passed to the container engine unambiguously");

		// In a safely named worktree, a writable path aimed at a directory literally named
		// `a,src=` is refused instead of becoming a second `src=` field.
		const nested = await mkdtemp(join(tmpdir(), "kanban-preview-nested-"));
		// The directory really exists inside the worktree, so the ordinary containment and
		// symlink checks pass and only the mount-field rule can stop this.
		await mkdir(join(nested, "a,src=/home/victim"), { recursive: true });
		const nestedPlan = await planPreviewMounts({
			worktreePath: nested,
			profile: profileWith({ writablePaths: ["a,src=/home/victim"] }),
		});
		expect(nestedPlan.mounts).toHaveLength(1);
		expect(nestedPlan.mounts[0]?.access).toBe("read");
		expect(await issueText(nestedPlan.issues)).toContain("cannot parse as a mount");
		await rm(commaRoot, { recursive: true, force: true });
		await rm(nested, { recursive: true, force: true });
	});

	it("mounts the worktree read-only at a fixed container path", async () => {
		const plan = await planPreviewMounts({ worktreePath: root, profile: profileWith({}) });
		expect(plan.containerRoot).toBe(PREVIEW_CONTAINER_WORKTREE_ROOT);
		expect(plan.mounts).toHaveLength(1);
		expect(plan.mounts[0]).toMatchObject({ access: "read" });
		expect(plan.mounts[0]?.source).toBe(await realpath(root));
		expect(plan.gitMetadata.kind).toBe("absent");
		expect(plan.issues).toEqual([]);
	});

	it("reports a missing worktree instead of granting nothing silently", async () => {
		const missing = join(root, "nope");
		const plan = await planPreviewMounts({ worktreePath: missing, profile: profileWith({}) });
		expect(plan.mounts).toEqual([]);
		expect(plan.issues[0]?.field).toBe("worktree");
	});

	it("grants declared writable paths as separate writable mounts", async () => {
		const plan = await planPreviewMounts({
			worktreePath: root,
			profile: profileWith({ writablePaths: ["tmp"] }),
		});
		const writable = plan.mounts.find((mount) => mount.access === "write");
		expect(writable?.target).toBe(`${PREVIEW_CONTAINER_WORKTREE_ROOT}/tmp`);
		expect(writable?.source).toBe(await realpath(join(root, "tmp")));
		expect(plan.issues).toEqual([]);
	});

	it("refuses a writable path that names the worktree root or git metadata", async () => {
		// The linked-worktree shape: `.git` is a gitfile pointing at the main checkout. Mounted
		// read-write, a dev server can repoint `gitdir:` at a directory it also declared
		// writable - one carrying `core.fsmonitor` - so the next host-side git command in that
		// worktree executes the container's code. `.` is separately refused: it would plan a
		// second bind on the container's worktree root next to the read-only mount.
		await writeFile(join(root, ".git"), "gitdir: /main/.git/worktrees/t1\n", "utf8");
		await symlink(join(root, ".git"), join(root, "git"));
		await mkdir(join(root, "evil"), { recursive: true });
		await writeFile(join(root, "evil", "config"), "[core]\n\tfsmonitor = ./hook.sh\n", "utf8");
		const plan = await planPreviewMounts({
			worktreePath: root,
			profile: profileWith({ writablePaths: [".git", ".", "evil/.git", "git", "tmp"] }),
		});
		// Only the legitimate subtree survives; nothing git-owned and no duplicate root mount.
		expect(
			plan.mounts
				.filter((mount) => mount.access === "write")
				.map((mount) => mount.target)
				.sort(),
		).toEqual([`${PREVIEW_CONTAINER_WORKTREE_ROOT}/tmp`]);
		expect(
			plan.mounts.filter((mount) => mount.access === "write" && mount.target === PREVIEW_CONTAINER_WORKTREE_ROOT),
		).toEqual([]);
		expect(plan.issues.filter((issue) => issue.field === "writablePaths")).toHaveLength(4);
		expect(await issueText(plan.issues)).toContain(".git");
	});

	it("refuses a declared writable path that is a symlink to the worktree root", async () => {
		// The symlink form of the `.` case: `a` -> `.` realpaths to the worktree root, so the
		// literal path rules pass while the mount would land at `/srv/preview` - a second,
		// *writable* bind on the destination of the read-only worktree mount, i.e. the whole
		// worktree with its `gitdir:` file handed over read-write (or an opaque engine `create`
		// failure on an engine that rejects the duplicate destination).
		await symlink(".", join(root, "a"), "dir");
		const plan = await planPreviewMounts({
			worktreePath: root,
			profile: profileWith({ writablePaths: ["a"] }),
		});
		expect(plan.mounts.filter((mount) => mount.access === "write")).toEqual([]);
		expect(await issueText(plan.issues)).toContain("worktree root itself");
	});

	it("refuses a declared writable path that does not exist in the worktree", async () => {
		const plan = await planPreviewMounts({
			worktreePath: root,
			profile: profileWith({ writablePaths: ["dist"] }),
		});
		expect(plan.mounts.filter((mount) => mount.access === "write")).toEqual([]);
		expect(await issueText(plan.issues)).toContain("does not exist");
	});

	it("refuses a declared writable path whose symlink leaves the worktree", async () => {
		// The `.cline` worktree mirror pattern: an ignored path is symlinked out of
		// the base checkout, so a "worktree-relative" path can still name files in
		// another project. A writable grant over it would let the dev server edit
		// them.
		await symlink(join(outside, "shared"), join(root, "cache-link"), "dir");
		await mkdir(join(outside, "shared"), { recursive: true });
		const plan = await planPreviewMounts({
			worktreePath: root,
			profile: profileWith({ writablePaths: ["cache-link"] }),
		});
		expect(plan.mounts.filter((mount) => mount.access === "write")).toEqual([]);
		expect(await issueText(plan.issues)).toContain("outside the task worktree");
	});

	it("refuses a writable directory that hides a link out of the worktree", async () => {
		await mkdir(join(root, "storage"), { recursive: true });
		await symlink(join(outside, "escape.txt"), join(root, "storage", "escape.txt"), "file");
		await writeFile(join(outside, "escape.txt"), "production state", "utf8");
		const plan = await planPreviewMounts({
			worktreePath: root,
			profile: profileWith({ writablePaths: ["storage"] }),
		});
		expect(plan.mounts.filter((mount) => mount.access === "write")).toEqual([]);
		expect(await issueText(plan.issues)).toContain("symlinks that leave the task worktree");
	});

	it("reports mirrored ignored symlinks in the read-only tree without granting their targets", async () => {
		await mkdir(join(outside, "node_modules"), { recursive: true });
		await writeFile(join(outside, "node_modules", "dep.js"), "dep", "utf8");
		await symlink(join(outside, "node_modules"), join(root, "node_modules"), "dir");
		const plan = await planPreviewMounts({ worktreePath: root, profile: profileWith({}) });
		expect(plan.externalSymlinks.map((entry) => entry.relativePath)).toContain("node_modules");
		expect(plan.externalSymlinks[0]?.target).toBe(await realpath(join(outside, "node_modules")));
		expect(await issueText(plan.issues)).toContain("stays dangling inside the preview");
		const escaping = await collectEscapingSymlinks(await realpath(root));
		expect(escaping.map((entry) => entry.relativePath)).toContain("node_modules");
	});

	it("inspects linked worktree git metadata and never mounts it", async () => {
		const _gitDir = join(root, ".git");
		await mkdir(join(root, ".git"), { recursive: true });
		await writeFile(join(root, ".git", "HEAD"), "ref: refs/heads/main\n", "utf8");
		const standalone = await planPreviewMounts({ worktreePath: root, profile: profileWith({}) });
		expect(standalone.gitMetadata).toEqual({ kind: "realdir", hostGitDir: null, mounted: false });
		expect(standalone.mounts.some((mount) => mount.target.includes(".git"))).toBe(false);

		// A task worktree keeps its metadata in the main checkout, outside itself.
		const linkedRoot = await mkdtemp(join(tmpdir(), "kanban-preview-linked-"));
		const mainGit = join(linkedRoot, "main", ".git");
		const taskWorktree = join(linkedRoot, "task", "repo");
		const taskGitDir = join(mainGit, "worktrees", "task");
		await mkdir(taskGitDir, { recursive: true });
		await mkdir(taskWorktree, { recursive: true });
		await writeFile(join(taskGitDir, "HEAD"), "ref: refs/heads/main\n", "utf8");
		await writeFile(join(taskWorktree, ".git"), `gitdir: ${taskGitDir}\n`, "utf8");
		const linked = await planPreviewMounts({ worktreePath: taskWorktree, profile: profileWith({}) });
		expect(linked.gitMetadata.kind).toBe("linked");
		expect(linked.gitMetadata.mounted).toBe(false);
		expect(linked.gitMetadata.hostGitDir).toBe(await realpath(taskGitDir));
		expect(linked.mounts).toHaveLength(1);
		expect((await issueText(linked.issues)).toLowerCase()).toContain("git metadata stays in the main checkout");
		expect(dirname(linked.gitMetadata.hostGitDir ?? "")).toBe(await realpath(join(mainGit, "worktrees")));
		await rm(linkedRoot, { recursive: true, force: true });
	});

	it("resolves the worktree root so a caller cannot smuggle a path in through ..", async () => {
		const plan = await planPreviewMounts({ worktreePath: resolve(root, "src", ".."), profile: profileWith({}) });
		expect(plan.worktreePath).toBe(await realpath(root));
	});
});
