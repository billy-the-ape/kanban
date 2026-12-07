// ER-01: preview mount policy — what a preview container may see.
//
// A dev server needs its sources, and almost nothing else. This module decides
// the mounts from the profile before the runner is ever asked to start anything:
//
// * the task worktree is mounted read-only for live reads, so the container can
//   never write through into the agent's tree (writes go to the overlay and die
//   with the generation);
// * only separately declared, worktree-relative paths are writable;
// * a linked worktree's git metadata lives in the *main* checkout, outside the
//   task worktree, so it is inspected and deliberately not granted;
// * mirrored ignored paths (the ones `prepareWorktreeEnvironment` symlinks out of
//   the base checkout) resolve outside the task worktree, which makes them the
//   one way a "worktree-relative" path can still reach another project's files.
//
// Anything that resolves outside the task worktree is refused with a reason.
import { lstat, readdir, readFile, readlink, realpath, stat } from "node:fs/promises";
import { dirname, join, relative, resolve, sep } from "node:path";

import type { RuntimePreviewEffectiveProfile, RuntimePreviewIssue } from "../core/api-contract";
import { isMountPathUnambiguous } from "./preview-container-argv";
import { isSafePreviewWritablePath, previewPathSegments } from "./preview-profile";

/** Where the task worktree appears inside the runner. */
export const PREVIEW_CONTAINER_WORKTREE_ROOT = "/srv/preview";

/** Directory entries never descended into while looking for escaping symlinks. */
const SYMLINK_SCAN_SKIP_NAMES = new Set([
	"node_modules",
	"dist",
	"build",
	"coverage",
	".cache",
	".venv",
	".next",
	".nuxt",
	".svelte-kit",
	"target",
	"__pycache__",
]);

const SYMLINK_SCAN_MAX_DEPTH = 3;
const SYMLINK_SCAN_MAX_ENTRIES = 2_000;

export interface PreviewMount {
	/** Host path, resolved. Always inside the task worktree. */
	source: string;
	/** Path inside the runner. */
	target: string;
	access: "read" | "write";
}

export interface PreviewExternalSymlink {
	relativePath: string;
	/** Resolved host target, which lives outside the task worktree. */
	target: string;
}

export interface PreviewGitMetadata {
	kind: "realdir" | "linked" | "absent";
	/** Host gitdir for a linked worktree; never mounted. */
	hostGitDir: string | null;
	mounted: boolean;
}

export interface PreviewMountPlan {
	/** Resolved task worktree root. */
	worktreePath: string;
	containerRoot: string;
	mounts: PreviewMount[];
	/** Symlinks inside the read-only tree that resolve outside it (inert, reported). */
	externalSymlinks: PreviewExternalSymlink[];
	gitMetadata: PreviewGitMetadata;
	/** Reasons the plan cannot be granted, including per-path refusals. */
	issues: RuntimePreviewIssue[];
}

function isWithinRoot(path: string, root: string): boolean {
	return path === root || path.startsWith(`${root}${sep}`);
}

function toContainerPath(worktreePath: string, hostPath: string): string {
	const rel = relative(worktreePath, hostPath);
	return rel.length === 0
		? PREVIEW_CONTAINER_WORKTREE_ROOT
		: `${PREVIEW_CONTAINER_WORKTREE_ROOT}/${rel.split(sep).join("/")}`;
}

async function pathExists(path: string): Promise<boolean> {
	try {
		await stat(path);
		return true;
	} catch {
		return false;
	}
}

/**
 * Read a linked worktree's gitdir from its `.git` gitfile. Returns null when the
 * `.git` entry is a real directory (a standalone checkout) or absent.
 */
async function readLinkedWorktreeGitDir(worktreePath: string): Promise<string | null> {
	const dotGit = join(worktreePath, ".git");
	let isFile = false;
	try {
		isFile = (await lstat(dotGit)).isFile();
	} catch {
		return null;
	}
	if (!isFile) {
		return null;
	}
	const raw = await readFile(dotGit, "utf8");
	const match = /^gitdir:\s*(.+)\s*$/m.exec(raw);
	if (!match?.[1]) {
		return join(worktreePath, ".git");
	}
	const declared = match[1].trim();
	const candidate = resolve(declared.startsWith("/") ? declared : join(worktreePath, declared));
	try {
		return await realpath(candidate);
	} catch {
		return candidate;
	}
}

/**
 * Collect symlinks whose resolved target escapes `root`. The walk is bounded:
 * dependency and build trees are not descended into (their own entry is still
 * checked, which is where a mirrored ignored symlink actually lives), and the
 * scan gives up after a fixed number of entries so a huge tree cannot turn a
 * launch into a filesystem crawl.
 */
export async function collectEscapingSymlinks(
	root: string,
	options: { maxDepth?: number; maxEntries?: number } = {},
): Promise<PreviewExternalSymlink[]> {
	const maxDepth = options.maxDepth ?? SYMLINK_SCAN_MAX_DEPTH;
	const maxEntries = options.maxEntries ?? SYMLINK_SCAN_MAX_ENTRIES;
	const found: PreviewExternalSymlink[] = [];
	let visited = 0;

	const walk = async (directory: string, depth: number): Promise<void> => {
		if (depth > maxDepth || visited >= maxEntries || found.length >= 64) {
			return;
		}
		let names: string[];
		try {
			names = await readdir(directory);
		} catch {
			return;
		}
		for (const name of names.sort()) {
			if (visited >= maxEntries || found.length >= 64) {
				return;
			}
			const hostPath = join(directory, name);
			visited += 1;
			let linkTarget: string | null = null;
			try {
				if ((await lstat(hostPath)).isSymbolicLink()) {
					linkTarget = await readlink(hostPath);
				}
			} catch {
				continue;
			}
			if (linkTarget !== null) {
				let resolvedTarget: string | null = null;
				try {
					resolvedTarget = await realpath(hostPath);
				} catch {
					// A dangling link grants nothing to anyone, but it still names a target
					// outside the worktree, which is what the operator needs to hear about.
					resolvedTarget = resolve(dirname(hostPath), linkTarget);
				}
				if (!isWithinRoot(resolvedTarget, root)) {
					const rel = relative(root, hostPath).split(sep).join("/");
					found.push({ relativePath: rel, target: resolvedTarget });
				}
				continue;
			}
			let isDirectory = false;
			try {
				isDirectory = (await lstat(hostPath)).isDirectory();
			} catch {
				continue;
			}
			if (!isDirectory || SYMLINK_SCAN_SKIP_NAMES.has(name)) {
				continue;
			}
			await walk(hostPath, depth + 1);
		}
	};

	await walk(root, 1);
	return found;
}

/**
 * Resolve one profile path for mounting. Absolute and traversing shapes are
 * already rejected by profile validation; this is the filesystem half of the
 * same rule, so a symlink (or a profile written by hand) cannot widen the grant.
 */
async function resolveMountSource(
	worktreePath: string,
	relativePath: string,
): Promise<{ ok: true; source: string } | { ok: false; reason: string }> {
	const candidate = resolve(worktreePath, relativePath);
	if (!isWithinRoot(candidate, worktreePath)) {
		return { ok: false, reason: "resolves outside the task worktree" };
	}
	if (!(await pathExists(candidate))) {
		return { ok: false, reason: "does not exist in the task worktree" };
	}
	const resolved = await realpath(candidate);
	if (!isWithinRoot(resolved, worktreePath)) {
		return { ok: false, reason: "is a symlink whose target lives outside the task worktree" };
	}
	return { ok: true, source: resolved };
}

export interface PlanPreviewMountsInput {
	/** Task worktree path as resolved by the runtime (not necessarily realpath'd). */
	worktreePath: string;
	profile: RuntimePreviewEffectiveProfile;
}

export async function planPreviewMounts(input: PlanPreviewMountsInput): Promise<PreviewMountPlan> {
	const issues: RuntimePreviewIssue[] = [];
	const declaredWorktree = resolve(input.worktreePath);
	if (!(await pathExists(declaredWorktree))) {
		return {
			worktreePath: declaredWorktree,
			containerRoot: PREVIEW_CONTAINER_WORKTREE_ROOT,
			mounts: [],
			externalSymlinks: [],
			gitMetadata: { kind: "absent", hostGitDir: null, mounted: false },
			issues: [{ field: "worktree", message: "the task worktree does not exist, so nothing can be mounted." }],
		};
	}
	const worktreePath = await realpath(declaredWorktree);
	// The worktree root is the source of the read-only bind, and the engine parses a
	// `--mount` value as a comma-separated `key=value` list. A project directory named
	// `my,proj` therefore cannot be mounted without the engine reading part of the path as
	// another field, so the plan is refused with a reason instead of mounting something
	// the operator did not approve.
	if (!isMountPathUnambiguous(worktreePath) || !isMountPathUnambiguous(PREVIEW_CONTAINER_WORKTREE_ROOT)) {
		return {
			worktreePath,
			containerRoot: PREVIEW_CONTAINER_WORKTREE_ROOT,
			mounts: [],
			externalSymlinks: [],
			gitMetadata: { kind: "absent", hostGitDir: null, mounted: false },
			issues: [
				{
					field: "worktree",
					message:
						"its path cannot be passed to the container engine unambiguously (commas and quotes in the path would be read as mount options), so no mount was planned.",
				},
			],
		};
	}
	const mounts: PreviewMount[] = [
		{
			source: worktreePath,
			target: PREVIEW_CONTAINER_WORKTREE_ROOT,
			access: "read",
		},
	];

	const gitDir = await readLinkedWorktreeGitDir(worktreePath);
	const gitMetadata: PreviewGitMetadata = gitDir
		? { kind: "linked", hostGitDir: gitDir, mounted: false }
		: (await pathExists(join(worktreePath, ".git")))
			? { kind: "realdir", hostGitDir: null, mounted: false }
			: { kind: "absent", hostGitDir: null, mounted: false };

	const externalSymlinks = await collectEscapingSymlinks(worktreePath);
	const escapingByRelative = new Map(externalSymlinks.map((entry) => [entry.relativePath, entry]));

	for (const relativePath of input.profile.writablePaths) {
		// Second gate, independent of the profile validator, and ordered so the more specific
		// reason wins: this module owns what may be mounted. A path the engine cannot parse as
		// one mount field first, then the containment rules - neither the worktree root (a
		// second bind on `/srv/preview`) nor anything under `.git` (a linked worktree's
		// `gitdir:` file, or refs/config/hooks) may be writable inside the container.
		if (!isMountPathUnambiguous(relativePath)) {
			issues.push({
				field: "writablePaths",
				message: `"${relativePath}" is a path the container engine cannot parse as a mount field, so the path was not granted.`,
			});
			continue;
		}
		if (!isSafePreviewWritablePath(relativePath)) {
			issues.push({
				field: "writablePaths",
				message: `"${relativePath}" may not be granted writable: it must be a path inside the task worktree that names a subtree (not \`.\`) and is never inside \`.git\`; the path was not granted.`,
			});
			continue;
		}
		const resolved = await resolveMountSource(worktreePath, relativePath);
		if (!resolved.ok) {
			issues.push({
				field: "writablePaths",
				message: `"${relativePath}" was declared writable but ${resolved.reason}; the path was not granted.`,
			});
			continue;
		}
		// A writable tree must not contain a link out of it: a dev server writing
		// through such a link would modify files the operator never granted.
		const relativeKey = relative(worktreePath, resolved.source).split(sep).join("/");
		if (relativeKey.length === 0) {
			// The symlink form of the `.` case that `isSafePreviewWritablePath` refuses by name:
			// `a` -> `.` inside the worktree resolves to the worktree root itself, so the literal
			// path rules pass while the mount would land at `/srv/preview` - a second, writable bind
			// on the same destination as the read-only worktree mount, i.e. the whole worktree with
			// its `gitdir:` file handed over read-write (or, on an engine that rejects the
			// duplicate destination, an opaque `create` failure).
			issues.push({
				field: "writablePaths",
				message: `"${relativePath}" resolves to the task worktree root itself, which is never grantable as a writable path; the path was not granted.`,
			});
			continue;
		}
		if (previewPathSegments(relativeKey).some((segment) => segment === ".git")) {
			// A granted subtree can reach `.git` through a link that stays inside the worktree
			// (for example `git` -> `.git`), which the containment check alone would allow.
			issues.push({
				field: "writablePaths",
				message: `"${relativePath}" resolves into \`.git\`, which is never writable inside a preview; the path was not granted.`,
			});
			continue;
		}
		const escaping = Array.from(escapingByRelative.values()).filter(
			(entry) => entry.relativePath === relativeKey || entry.relativePath.startsWith(`${relativeKey}/`),
		);
		if (escaping.length > 0) {
			issues.push({
				field: "writablePaths",
				message: `"${relativePath}" was declared writable but contains symlinks that leave the task worktree (${escaping
					.map((entry) => entry.relativePath)
					.slice(0, 3)
					.join(", ")}); the path was not granted.`,
			});
			continue;
		}
		const target = toContainerPath(worktreePath, resolved.source);
		if (!isMountPathUnambiguous(resolved.source) || !isMountPathUnambiguous(target)) {
			issues.push({
				field: "writablePaths",
				message: `"${relativePath}" resolves to a path the container engine cannot parse as a mount (commas or quotes), so the path was not granted.`,
			});
			continue;
		}
		mounts.push({ source: resolved.source, target, access: "write" });
	}

	if (gitMetadata.kind === "linked") {
		issues.push({
			field: "worktree",
			message:
				"this is a linked git worktree, so its git metadata stays in the main checkout and is not mounted: a dev server that shells out to git will fail inside the preview.",
		});
	}
	for (const entry of externalSymlinks.slice(0, 5)) {
		issues.push({
			field: "worktree",
			message: `"${entry.relativePath}" is a symlink into ${entry.target}, outside the task worktree; it stays dangling inside the preview.`,
		});
	}

	return {
		worktreePath,
		containerRoot: PREVIEW_CONTAINER_WORKTREE_ROOT,
		mounts,
		externalSymlinks,
		gitMetadata,
		issues,
	};
}

/** True when `path` is inside the plan's worktree, i.e. something we may mount. */
export function isMountablePath(plan: PreviewMountPlan, path: string): boolean {
	return isWithinRoot(resolve(path), plan.worktreePath);
}
