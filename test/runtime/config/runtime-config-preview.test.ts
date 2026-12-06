import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
	clearProjectPreviewProfileCache,
	getRuntimeProjectConfigPath,
	loadRuntimeConfig,
	readProjectRuntimePreviewProfile,
	updateRuntimeConfig,
} from "../../../src/config/runtime-config";
import type { RuntimePreviewProfile, RuntimePreviewTaskOverride } from "../../../src/core/api-contract";
import {
	buildPreviewOverrideKey,
	readPreviewTaskOverride,
	removePreviewTaskOverride,
	writePreviewTaskOverride,
} from "../../../src/preview/preview-override-store";
import { getDefaultPreviewProfile } from "../../../src/preview/preview-profile";

async function makeProject(prefix: string): Promise<string> {
	return await mkdtemp(join(tmpdir(), prefix));
}

function profile(overrides: Partial<RuntimePreviewProfile> = {}): RuntimePreviewProfile {
	return {
		...getDefaultPreviewProfile(),
		enabled: true,
		directory: "web-ui",
		command: "npm",
		args: ["run", "dev"],
		applicationPort: 5174,
		image: "node:22-slim",
		...overrides,
	};
}

async function readProjectFile(cwd: string): Promise<Record<string, unknown>> {
	const raw = await readFile(getRuntimeProjectConfigPath(cwd), "utf8");
	return JSON.parse(raw) as Record<string, unknown>;
}

describe("project preview profile configuration", () => {
	let cwd: string;
	let otherCwd: string;

	beforeEach(async () => {
		clearProjectPreviewProfileCache();
		process.env.KANBAN_PREVIEW_STATE_DIR = await makeProject("kanban-preview-config-state-");
		cwd = await makeProject("kanban-preview-config-a-");
		otherCwd = await makeProject("kanban-preview-config-b-");
	});

	afterEach(async () => {
		delete process.env.KANBAN_PREVIEW_STATE_DIR;
		clearProjectPreviewProfileCache();
		await rm(cwd, { recursive: true, force: true });
		await rm(otherCwd, { recursive: true, force: true });
	});

	it("loads a project config with no preview section unchanged and reports it as absent", async () => {
		const config = await loadRuntimeConfig(cwd);
		expect(config.previewProfile ?? null).toBeNull();
		expect(await readProjectRuntimePreviewProfile(cwd)).toBeNull();
	});

	it("keeps old projects working when a sibling key occupies the project file", async () => {
		await mkdir(join(cwd, ".cline", "kanban"), { recursive: true });
		await writeFile(
			getRuntimeProjectConfigPath(cwd),
			JSON.stringify({
				shortcuts: [{ label: "Web", command: "npm run web:dev" }],
				someFutureKey: { enabled: true },
			}),
			"utf8",
		);
		const config = await loadRuntimeConfig(cwd);
		expect(config.shortcuts).toHaveLength(1);
		expect(config.previewProfile ?? null).toBeNull();
		expect(await readProjectRuntimePreviewProfile(cwd)).toBeNull();
	});

	it("stores the profile in the project config and reads it back normalized", async () => {
		await updateRuntimeConfig(cwd, { shortcuts: [], previewProfile: profile() });
		const stored = await readProjectFile(cwd);
		expect(Object.keys(stored)).toContain("preview");
		const storedProfile = stored.preview as RuntimePreviewProfile;
		expect(storedProfile.schemaVersion).toBe(1);
		expect(storedProfile.enabled).toBe(true);
		expect(storedProfile.readinessPath).toBe("/");
		const reloaded = await loadRuntimeConfig(cwd);
		expect(reloaded.previewProfile).toEqual(storedProfile);
	});

	it("a later save that only names shortcuts preserves the stored preview profile", async () => {
		await updateRuntimeConfig(cwd, { shortcuts: [], previewProfile: profile() });
		await updateRuntimeConfig(cwd, { shortcuts: [{ label: "Web", command: "npm run web:dev" }] });
		const stored = await readProjectFile(cwd);
		expect(Object.keys(stored)).toContain("preview");
		expect((stored.preview as RuntimePreviewProfile).directory).toBe("web-ui");
		expect(stored.shortcuts).toHaveLength(1);
		expect((await readProjectRuntimePreviewProfile(cwd))?.directory).toBe("web-ui");
	});

	it("removes only the preview profile, and the whole file once nothing is left", async () => {
		await updateRuntimeConfig(cwd, {
			shortcuts: [{ label: "Web", command: "npm run web:dev" }],
			previewProfile: profile(),
		});
		await updateRuntimeConfig(cwd, { previewProfile: null });
		const stored = await readProjectFile(cwd);
		expect(Object.keys(stored)).not.toContain("preview");
		expect(stored.shortcuts).toHaveLength(1);

		await updateRuntimeConfig(cwd, { shortcuts: [] });
		await expect(stat(getRuntimeProjectConfigPath(cwd))).rejects.toThrow();
	});

	it("reads the profile repeatedly without touching the filesystem again", async () => {
		await updateRuntimeConfig(cwd, { shortcuts: [], previewProfile: profile() });
		const first = await readProjectRuntimePreviewProfile(cwd);
		const second = await readProjectRuntimePreviewProfile(cwd);
		// The cached profile is the same object: repeated status polls allocate
		// nothing and re-read nothing while the config file is unchanged.
		expect(second).toBe(first);
		await updateRuntimeConfig(cwd, { shortcuts: [], previewProfile: profile({ directory: "packages/desktop" }) });
		const third = await readProjectRuntimePreviewProfile(cwd);
		expect(third).not.toBe(first);
		expect(third?.directory).toBe("packages/desktop");
	});

	it("a global save refuses a preview profile instead of storing it somewhere unexpected", async () => {
		// A "global" save is the home directory in this config layer. An empty string
		// is *not* global: it resolves a project config relative to the process cwd
		// and would overwrite a real checkout.
		const globalCwd = homedir();
		await expect(updateRuntimeConfig(globalCwd, { previewProfile: profile() })).rejects.toThrow(
			"without a selected project",
		);
		const config = await updateRuntimeConfig(globalCwd, { previewProfile: null });
		expect(config.previewProfile ?? null).toBeNull();
	});

	it("keeps the same task id separate across two projects", async () => {
		const override: RuntimePreviewTaskOverride = { directory: "packages/desktop", applicationPort: 4321 };
		await updateRuntimeConfig(cwd, { shortcuts: [], previewProfile: profile() });
		await updateRuntimeConfig(otherCwd, { shortcuts: [], previewProfile: profile({ applicationPort: 3000 }) });
		await writePreviewTaskOverride("ws-a", "t1", override);

		expect((await readPreviewTaskOverride("ws-a", "t1"))?.applicationPort).toBe(4321);
		expect(await readPreviewTaskOverride("ws-b", "t1")).toBeNull();
		expect(await readPreviewTaskOverride("ws-a", "t2")).toBeNull();
		expect(buildPreviewOverrideKey("ws-a", "t1")).not.toBe(buildPreviewOverrideKey("ws-b", "t1"));

		// Each project keeps its own profile for the same task id.
		expect((await readProjectRuntimePreviewProfile(cwd))?.applicationPort).toBe(5174);
		expect((await readProjectRuntimePreviewProfile(otherCwd))?.applicationPort).toBe(3000);

		await removePreviewTaskOverride("ws-a", "t1");
		expect(await readPreviewTaskOverride("ws-a", "t1")).toBeNull();
	});
});
