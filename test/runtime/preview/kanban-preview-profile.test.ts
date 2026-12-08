import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";

import { describe, expect, it } from "vitest";
import { parsePreviewDevArgs } from "../../../scripts/preview-launch.mjs";
import {
	PREVIEW_DEFAULT_APPLICATION_PORT,
	PREVIEW_DEFAULT_LIMIT_CPUS,
	PREVIEW_DEFAULT_LIMIT_MEMORY_MB,
	PREVIEW_DEFAULT_READINESS_TIMEOUT_MS,
	runtimePreviewProfileSchema,
} from "../../../src/core/api-contract";
import {
	buildKanbanPreviewLaunchArgs,
	getKanbanPreviewProfile,
	inspectKanbanPreviewProfile,
	KANBAN_PREVIEW_APPLICATION_PORT,
	KANBAN_PREVIEW_IMAGE,
	KANBAN_PREVIEW_RUNTIME_PORT,
	renderKanbanPreviewProfileJson,
} from "../../../src/preview/kanban-preview-profile";
import { normalizePreviewProfile } from "../../../src/preview/preview-profile";

const committedConfigPath = fileURLToPath(new URL("../../../.cline/kanban/config.json", import.meta.url));

describe("the Kanban preview profile", () => {
	it("validates with the same validator a launch uses", () => {
		// A profile this build would refuse is a documentation bug that only shows up as a failed
		// Start on somebody else's machine, so it fails here instead.
		expect(inspectKanbanPreviewProfile()).toEqual([]);
	});

	it("survives normalization byte-for-byte, so an unrelated project save cannot rewrite it", () => {
		const profile = getKanbanPreviewProfile();
		const normalized = normalizePreviewProfile(profile);
		expect(normalized).not.toBeNull();
		expect(normalized).toEqual(profile);
		expect(renderKanbanPreviewProfileJson()).toBe(`${JSON.stringify(profile, null, 2)}\n`);
	});

	it("is committed to this repository's own project config, unchanged", async () => {
		// The profile is what an operator approves at Start environment, so the shipped JSON and the
		// documented object have to be the same thing. A silent drift would mean launching something
		// nobody reviewed.
		const raw = JSON.parse(await readFile(committedConfigPath, "utf8")) as { preview?: unknown };
		const stored = runtimePreviewProfileSchema.parse(raw.preview);
		expect(stored).toEqual(getKanbanPreviewProfile());
	});

	it("names a toolchain that can answer readiness and resolve a project", () => {
		// `-slim` tags have neither git nor curl/wget: the probe would never pass, and a runtime
		// without git cannot list a board even once it is up.
		expect(KANBAN_PREVIEW_IMAGE).toBe("node:22-bookworm");
		expect(getKanbanPreviewProfile().image).toBe(KANBAN_PREVIEW_IMAGE);
	});

	it("keeps the runtime port private and exposes only the dev server", () => {
		const profile = getKanbanPreviewProfile();
		expect(profile.applicationPort).toBe(KANBAN_PREVIEW_APPLICATION_PORT);
		// Every task uses the same numbers because each generation owns its own internal network;
		// what must never collide is the *runtime* port with the gateway-visible one.
		expect(KANBAN_PREVIEW_APPLICATION_PORT).toBe(PREVIEW_DEFAULT_APPLICATION_PORT);
		expect(KANBAN_PREVIEW_RUNTIME_PORT).not.toBe(KANBAN_PREVIEW_APPLICATION_PORT);
		const args = profile.args;
		expect(args[args.indexOf("--web-host") + 1]).toBe("0.0.0.0");
		expect(args[args.indexOf("--runtime-port") + 1]).toBe(String(KANBAN_PREVIEW_RUNTIME_PORT));
		expect(args).toContain("--headless");
		expect(args).toContain("--strict-ports");
	});

	it("asks for nothing writable inside the mounted worktree", () => {
		const profile = getKanbanPreviewProfile();
		// Vite's dep cache goes to the generation's /tmp and Kanban's own state to its disposable
		// home, so the read-only mount stays read-only — the strongest isolation claim the preview
		// can make about a tree the agent is editing.
		expect(profile.writablePaths).toEqual([]);
		expect(profile.env).toEqual([]);
	});

	it("raises the readiness window above the default because two processes start in sequence", () => {
		const profile = getKanbanPreviewProfile();
		expect(profile.readinessTimeoutMs).toBeGreaterThan(PREVIEW_DEFAULT_READINESS_TIMEOUT_MS);
		expect(profile.limits.cpus).toBeGreaterThan(PREVIEW_DEFAULT_LIMIT_CPUS);
		expect(profile.limits.memoryMb).toBeGreaterThan(PREVIEW_DEFAULT_LIMIT_MEMORY_MB);
	});

	it("hands the launcher arguments it actually parses, and asks for a preview launch", () => {
		const parsed = parsePreviewDevArgs(buildKanbanPreviewLaunchArgs());
		expect(parsed.preview).toBe(true);
		expect(parsed.headless).toBe(true);
		expect(parsed.depsMode).toBe("prepared");
		expect(parsed.demoDir).toBe("auto");
		expect(parsed.strictPorts).toBe(true);
		// `--skip-shutdown-cleanup` is forwarded to the CLI, which is where it has to land: an inner
		// instance must never archive or delete the outer instance's task worktrees.
		expect(parsed.runtimeArgs).toContain("--skip-shutdown-cleanup");
		expect(parsed.runtimeArgs).not.toContain("--with-shutdown-cleanup");
	});
});
