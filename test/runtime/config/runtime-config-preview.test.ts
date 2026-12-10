import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { dirname, join } from "node:path";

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
	getPreviewOverrideDir,
	inspectPreviewTaskOverride,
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

type PreviewOverrideRead = Awaited<ReturnType<typeof inspectPreviewTaskOverride>>;

/** The failure half of an override read, or a test failure. Keeps the union narrowed. */
function expectUnreadableOverride(read: PreviewOverrideRead): string {
	if (read.ok) {
		throw new Error(`expected an unreadable override, received ${JSON.stringify(read.override)}`);
	}
	return read.error;
}

async function readProjectFile(cwd: string): Promise<Record<string, unknown>> {
	const raw = await readFile(getRuntimeProjectConfigPath(cwd), "utf8");
	return JSON.parse(raw) as Record<string, unknown>;
}

describe("project preview profile configuration", () => {
	let cwd: string;
	let otherCwd: string;
	let home: string;
	let stateDir: string;
	const previousHome = process.env.HOME;
	const previousUserProfile = process.env.USERPROFILE;

	beforeEach(async () => {
		clearProjectPreviewProfileCache();
		// A "global" save in this config layer is `homedir()`, and saving rewrites the file:
		// without redirecting HOME this suite reads and overwrites the developer's real
		// ~/.cline/kanban/config.json. Repository rule: workspace/runtime state gets a temp
		// HOME (and USERPROFILE on Windows), restored afterwards.
		home = await makeProject("kanban-preview-config-home-");
		process.env.HOME = home;
		process.env.USERPROFILE = home;
		stateDir = await makeProject("kanban-preview-config-state-");
		process.env.KANBAN_PREVIEW_STATE_DIR = stateDir;
		cwd = await makeProject("kanban-preview-config-a-");
		otherCwd = await makeProject("kanban-preview-config-b-");
	});

	afterEach(async () => {
		delete process.env.KANBAN_PREVIEW_STATE_DIR;
		if (previousHome === undefined) {
			delete process.env.HOME;
		} else {
			process.env.HOME = previousHome;
		}
		if (previousUserProfile === undefined) {
			delete process.env.USERPROFILE;
		} else {
			process.env.USERPROFILE = previousUserProfile;
		}
		clearProjectPreviewProfileCache();
		await rm(cwd, { recursive: true, force: true });
		await rm(otherCwd, { recursive: true, force: true });
		await rm(home, { recursive: true, force: true });
		await rm(stateDir, { recursive: true, force: true });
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

	it("carries an out-of-range profile through an unrelated save so it can be refused", async () => {
		// `previewProfile: null` means "no profile", and the writer encodes that by omitting
		// the key. So a stored value that merely fails normalization must not collapse into
		// it: saving shortcuts, agents or anything else that rewrites the project config file
		// would silently delete a preview profile the operator stored by hand or on an older
		// build, and the launch would refuse with "no profile" instead of naming the value.
		const outOfRange = profile({ applicationPort: 80, readinessTimeoutMs: 500, limits: { cpus: 0.05 } });
		await updateRuntimeConfig(cwd, { shortcuts: [], previewProfile: outOfRange });
		expect((await readProjectFile(cwd)).preview).toBeDefined();
		await updateRuntimeConfig(cwd, { shortcuts: [{ label: "Web", command: "npm run web:dev" }] });
		const after = await readProjectFile(cwd);
		expect(Object.keys(after)).toContain("preview");
		const stored = after.preview as RuntimePreviewProfile;
		expect(stored.applicationPort).toBe(80);
		expect(stored.readinessTimeoutMs).toBe(500);
		expect((await readProjectRuntimePreviewProfile(cwd))?.applicationPort).toBe(80);
		// Refusing it is the profile module's job, and it does name the value.
		expect(stored.limits.cpus).toBe(0.05);
	});

	it("keeps a profile whose schemaVersion this build does not recognize", async () => {
		// A downgrade, or a profile written by a newer build. `normalizePreviewProfile`
		// deliberately returns the *defaults* stub carrying the foreign version so the
		// mismatch can be reported - so writing the normalized value back would silently drop
		// the stored command, args, image and env on any unrelated save.
		const configPath = getRuntimeProjectConfigPath(cwd);
		await mkdir(dirname(configPath), { recursive: true });
		const futureProfile = {
			schemaVersion: 2,
			enabled: true,
			directory: "packages/web",
			command: "pnpm",
			args: ["dev"],
			image: "node:24",
			env: [{ kind: "plain", name: "PORT", value: "5180" }],
		};
		await writeFile(configPath, JSON.stringify({ shortcuts: [], preview: futureProfile }), "utf8");
		await updateRuntimeConfig(cwd, { shortcuts: [{ label: "Web", command: "npm run web:dev" }] });
		const after = await readProjectFile(cwd);
		expect(after.preview).toEqual(futureProfile);
		// The same save with no shortcuts left must keep the file rather than delete it: the
		// writer's "nothing to store" branch is keyed on the stored value being genuinely
		// absent, not on this build being unable to interpret it.
		await updateRuntimeConfig(cwd, { shortcuts: [] });
		expect(await readProjectFile(cwd).then((file) => file.preview)).toEqual(futureProfile);
		// The mismatch is still reported rather than launched with: the read path yields the
		// disabled stub for the unknown version, and never this build's defaults as if they
		// had been chosen.
		const state = await loadRuntimeConfig(cwd);
		expect(state.previewProfile?.schemaVersion).toBe(2);
		expect(state.previewProfile?.enabled).toBe(false);
		expect(state.previewProfile?.command).not.toBe("pnpm");
	});

	it("keeps a profile this build cannot interpret byte-for-byte rather than erasing it", async () => {
		// A hand-edited or newer-schema profile can be structurally unreadable here. Reading
		// it as absent is survivable; *writing* that absence back is not, because the file is
		// rewritten from the value the reader produced.
		const configPath = getRuntimeProjectConfigPath(cwd);
		await mkdir(dirname(configPath), { recursive: true });
		const unreadable = { schemaVersion: 1, enabled: "yes", command: 7 };
		await writeFile(configPath, JSON.stringify({ shortcuts: [], preview: unreadable }), "utf8");
		await updateRuntimeConfig(cwd, { shortcuts: [{ label: "Web", command: "npm run web:dev" }] });
		const after = await readProjectFile(cwd);
		expect(after.preview).toEqual(unreadable);
		expect(after.shortcuts).toHaveLength(1);
		// Read paths still report nothing usable, so no launch can be assembled from it.
		expect(await readProjectRuntimePreviewProfile(cwd)).toBeNull();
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
		// and would overwrite a real checkout. `homedir()` here is the temp HOME this
		// suite installs, so the save stays inside it.
		const globalCwd = homedir();
		expect(globalCwd).toBe(process.env.HOME);
		await expect(updateRuntimeConfig(globalCwd, { previewProfile: profile() })).rejects.toThrow(
			"without a selected project",
		);
		const config = await updateRuntimeConfig(globalCwd, { previewProfile: null });
		expect(config.previewProfile ?? null).toBeNull();
		// The global file this save writes lives under the redirected HOME - the point of the
		// redirection, and the reason this suite cannot silently rewrite the developer's own
		// ~/.cline/kanban/config.json.
		expect(await stat(join(home, ".cline", "kanban", "config.json"))).toBeTruthy();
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

	it("tells an absent override apart from one that cannot be shown", async () => {
		// ER-03: the pane labels every field inherited-or-overridden from this read, so
		// "absent" has to be *proven* (ENOENT/ENOTDIR only) and anything else has to be
		// reported — otherwise Save and Reset to defaults sit on top of bytes nobody read.
		expect(await inspectPreviewTaskOverride("ws-a", "missing")).toEqual({ ok: true, override: null });
		await writePreviewTaskOverride("ws-a", "t1", { command: "pnpm" });
		expect(await inspectPreviewTaskOverride("ws-a", "t1")).toEqual({ ok: true, override: { command: "pnpm" } });
		// A file that stores no fields really is "inherits everything".
		const stored = join(getPreviewOverrideDir(), `${buildPreviewOverrideKey("ws-a", "t1")}.json`);
		await writeFile(stored, "{}", "utf8");
		expect(await inspectPreviewTaskOverride("ws-a", "t1")).toEqual({ ok: true, override: null });

		await writeFile(stored, "{ not json", "utf8");
		expect(expectUnreadableOverride(await inspectPreviewTaskOverride("ws-a", "t1"))).toContain("not valid JSON");
		await writeFile(stored, JSON.stringify({ applicationPort: "5173" }), "utf8");
		expect(expectUnreadableOverride(await inspectPreviewTaskOverride("ws-a", "t1"))).toContain(
			"not a shape this build recognizes",
		);
		// The launch read keeps ER-01's leniency on purpose: damaged bytes must not be able
		// to brick a start, and the effective profile stays readable.
		expect(await readPreviewTaskOverride("ws-a", "t1")).toBeNull();

		await rm(stored, { recursive: true, force: true });
		await mkdir(stored, { recursive: true });
		expect(expectUnreadableOverride(await inspectPreviewTaskOverride("ws-a", "t1"))).toContain("EISDIR");

		// ENOTDIR is the other proven absence: an unresolvable component, not a damaged file.
		const blocker = join(stateDir, "not-a-directory");
		await writeFile(blocker, "x", "utf8");
		process.env.KANBAN_PREVIEW_STATE_DIR = join(blocker, "state");
		expect(await inspectPreviewTaskOverride("ws-a", "t1")).toEqual({ ok: true, override: null });
	});
});
