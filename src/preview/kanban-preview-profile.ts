// ER-04: the profile that lets a Kanban task preview Kanban.
//
// A preview profile is *project* content — it is what the operator approved for this repository —
// and for the pilot the project is Kanban itself. This module is the readable source of truth for
// it; the committed `.cline/kanban/config.json` carries the same object (a test compares the two,
// because a profile that silently drifts from its documentation is how an operator ends up
// approving something else at **Start environment**).
//
// The launch is Kanban's own `dev:full`, given the explicit inputs a managed launch needs:
//
// * `--preview` — the launcher stops pretending it is a human's dev server: it scrubs deploy and
//   provider credentials from the child environment and turns nested preview launches off, so the
//   inner instance cannot ask for the engine the outer one is holding;
// * both application ports and `--web-host 0.0.0.0` — Vite is the only process the gateway can
//   reach, while the inner runtime stays on the container's private loopback;
// * `--headless` — nothing inside the generation may open a browser;
// * `--deps prepared` — the worktree is mounted read-only, so a launcher that quietly ran `npm ci`
//   would be installing against the wrong tree;
// * `--seed-demo` — the inner instance runs against a disposable synthetic project, never the task
//   checkout it is previewing.

import {
	PREVIEW_PROFILE_SCHEMA_VERSION,
	type RuntimePreviewIssue,
	type RuntimePreviewProfile,
} from "../core/api-contract";
import { inspectPreviewProfile, PREVIEW_DEFAULT_ENTRY_PATH, PREVIEW_DEFAULT_READINESS_PATH } from "./preview-profile";

/**
 * Node 22 on a `buildpack-deps`-derived base. The `-slim` tags are not enough for this profile:
 * the readiness probe needs `curl` or `wget`, and the inner Kanban shells out to `git` for every
 * project it resolves, so a git-less image starts a runtime that cannot list a board.
 */
export const KANBAN_PREVIEW_IMAGE = "node:22-bookworm";
/** Private interface the *inner* runtime binds — never the gateway's port. */
export const KANBAN_PREVIEW_RUNTIME_PORT = 3484;
/**
 * The gateway-visible application port: Vite, not the inner runtime. Two tasks previewing at once
 * use the same number because each generation has its own `--internal` network.
 */
export const KANBAN_PREVIEW_APPLICATION_PORT = 5173;
/** `dev:full`'s own entry point, resolved inside the mounted worktree. */
export const KANBAN_PREVIEW_LAUNCH_SCRIPT = "scripts/dev-full.mjs";
/**
 * Both processes write nothing into the mounted tree: Vite's dep cache goes to `/tmp` and Kanban's
 * own state goes to the per-generation home, so the profile grants no writable paths at all.
 */
export const KANBAN_PREVIEW_WRITABLE_PATHS: readonly string[] = [];

/**
 * ER-05: the install scopes Kanban's dev command needs. The root install and `web-ui` are separate
 * units (each owns a lockfile), and `dev:full` starts one process from each, so a preview that got
 * only the root tree would fail on the first `vite` import. `node22` is the repository's
 * `engines.node` and the tag family of the image above: it is part of the cache identity, so a tree
 * installed under another major is never handed to this container.
 */
export const KANBAN_PREVIEW_DEPENDENCY_ROOTS: readonly string[] = [".", "web-ui"];
export const KANBAN_PREVIEW_TOOLCHAINS: readonly string[] = ["node22"];

/** ER-05 sidecars: Kanban's workspace state is file-backed, so it needs none. */
export function buildKanbanPreviewDependencyPolicy(): RuntimePreviewProfile["dependencies"] {
	return {
		roots: [...KANBAN_PREVIEW_DEPENDENCY_ROOTS],
		toolchains: [...KANBAN_PREVIEW_TOOLCHAINS],
		// A task worktree normally arrives with its dependencies already prepared by the worktree
		// dependency layer, in which case the launch adds no mounts at all. `auto` (rather than
		// `cache_only`) is what lets a worktree that predates that layer still come up.
		prepare: "auto",
	};
}

/** The arguments the profile hands to `node`. Order matters only for readability. */
export function buildKanbanPreviewLaunchArgs(): string[] {
	return [
		KANBAN_PREVIEW_LAUNCH_SCRIPT,
		"--preview",
		"--runtime-port",
		String(KANBAN_PREVIEW_RUNTIME_PORT),
		"--web-ui-port",
		String(KANBAN_PREVIEW_APPLICATION_PORT),
		"--web-host",
		"0.0.0.0",
		"--strict-ports",
		"--headless",
		"--deps",
		"prepared",
		"--seed-demo",
		// A disposable instance must never archive or delete task worktrees when it is stopped, and
		// the inner root is throwaway anyway — naming both keeps the isolation visible in the argv.
		"--skip-shutdown-cleanup",
	];
}

/**
 * The committed profile. Resource limits are the runner's defaults plus headroom: Kanban runs two
 * Node processes (a watched runtime and Vite), and 1 cpu / 1 GiB is enough to make the first load
 * look like a hang. Only a project profile may say either of these — a task override cannot.
 */
export function getKanbanPreviewProfile(): RuntimePreviewProfile {
	return {
		schemaVersion: PREVIEW_PROFILE_SCHEMA_VERSION,
		enabled: true,
		directory: ".",
		command: "node",
		args: buildKanbanPreviewLaunchArgs(),
		applicationPort: KANBAN_PREVIEW_APPLICATION_PORT,
		entryPath: PREVIEW_DEFAULT_ENTRY_PATH,
		readinessPath: PREVIEW_DEFAULT_READINESS_PATH,
		// `dev:full` waits for the runtime before starting Vite, so readiness is the second process
		// coming up behind the first — on a cold dep cache, well past the 30s default.
		readinessTimeoutMs: 180_000,
		image: KANBAN_PREVIEW_IMAGE,
		writablePaths: [...KANBAN_PREVIEW_WRITABLE_PATHS],
		env: [],
		limits: {
			cpus: 2,
			memoryMb: 3072,
			pids: 512,
		},
		// ER-05: the prep contract above, and no services or setup steps — Kanban has no database,
		// and inventing one for a file-backed app is exactly what the plan tells operators not to do.
		dependencies: buildKanbanPreviewDependencyPolicy(),
		services: [],
		setup: { migrate: null, seed: null },
		// ER-06: Kanban previews Kanban, and a dev-server profile is never approved for an
		// internet-facing audience on its own: sharing stays to the private gateway and the
		// configured LAN/tailnet audiences unless an operator explicitly approves a profile.
		shareSafeForWan: false,
	};
}

/**
 * Validate the shipped profile with the same validator a launch uses. A profile that this build
 * would refuse is a documentation bug, and this is the assertion that keeps the two honest.
 */
export function inspectKanbanPreviewProfile(): RuntimePreviewIssue[] {
	return inspectPreviewProfile(getKanbanPreviewProfile(), {
		allowImage: true,
		secretResolverAvailable: false,
	}).issues;
}

/** The JSON an operator pastes into **Settings → Preview** for another Kanban checkout. */
export function renderKanbanPreviewProfileJson(): string {
	return `${JSON.stringify(getKanbanPreviewProfile(), null, 2)}\n`;
}
