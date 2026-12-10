// ER-01 typed runtime boundary coverage.
//
// The acceptance rule this file exists to protect: a page read, a keyboard
// shortcut, or an agent start must never begin or end a preview. Only the three
// mutation procedures can, and the settings save refuses anything the launch
// path would later refuse.
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { isAbsolute, join } from "node:path";

import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { clearProjectPreviewProfileCache, readProjectRuntimePreviewProfile } from "../../../src/config/runtime-config";
import type {
	RuntimeBoardData,
	RuntimePreviewProfile,
	RuntimePreviewTaskOverride,
} from "../../../src/core/api-contract";
import {
	PREVIEW_DEFAULT_LIMIT_CPUS,
	PREVIEW_DEFAULT_LIMIT_MEMORY_MB,
	PREVIEW_DEFAULT_LIMIT_PIDS,
	PREVIEW_MAX_LOG_LINES,
} from "../../../src/core/api-contract";
import {
	configurePreviewFollowDepsForTests,
	resetPreviewFollowStateForTests,
	setStoredPreviewFollowPublicationForTests,
} from "../../../src/preview/preview-follow";
import {
	buildPreviewOverrideKey,
	getPreviewOverrideDir,
	readPreviewTaskOverride,
} from "../../../src/preview/preview-override-store";
import { getDefaultPreviewProfile, inspectPreviewProfile } from "../../../src/preview/preview-profile";
import {
	getPreviewRunner,
	getTaskPreviewService,
	type PreviewServiceScope,
	registerPreviewRunnerForTests,
	registerPreviewServiceForTests,
	resetPreviewRunner,
} from "../../../src/preview/preview-registry";
import { TaskPreviewService } from "../../../src/preview/preview-service";
import { createPreviewApi, createPreviewApiDependencies } from "../../../src/trpc/preview-api";
import { LoopbackFixturePreviewRunner, writeFixtureWorktreeContent } from "../../utilities/preview-fake-runner";

const WORKSPACE_ID = "ws-api";

/** The scope's path is a real temp project so the profile save hits a real config. */
function scope(): PreviewServiceScope {
	return { workspaceId: WORKSPACE_ID, workspacePath: projectDir };
}

function boardWith(taskIds: readonly string[]): RuntimeBoardData {
	const columns = ["backlog", "in_progress", "review", "done", "trash"] as const;
	return {
		columns: columns.map((id) => ({
			id,
			title: id,
			cards:
				id === "in_progress"
					? taskIds.map((taskId) => ({
							id: taskId,
							title: taskId,
							prompt: "p",
							baseRef: "main",
							startInPlanMode: false,
							createdAt: 1,
							updatedAt: 1,
						}))
					: [],
		})),
		dependencies: [],
	};
}

const storedProfile: RuntimePreviewProfile = {
	...getDefaultPreviewProfile(),
	enabled: true,
	command: "node",
	args: ["server.mjs"],
	image: "node:22-slim",
	applicationPort: 4173,
};

let stateDir = "";
let projectDir = "";
let worktreeDir = "";
let home = "";
const previousHome = process.env.HOME;
const previousUserProfile = process.env.USERPROFILE;
let runner: LoopbackFixturePreviewRunner;
let service: TaskPreviewService;
function getPreviewOverridePath(taskId: string): string {
	return join(getPreviewOverrideDir(), `${buildPreviewOverrideKey(WORKSPACE_ID, taskId)}.json`);
}

const api = createPreviewApi({
	...createPreviewApiDependencies(() => undefined),
	// The registry owns the real wiring; the test installs the service it hands back.
	getService: getTaskPreviewService,
});

async function createWorktree(taskId: string): Promise<string> {
	const path = join(worktreeDir, taskId);
	await mkdir(path, { recursive: true });
	return path;
}

describe("preview runtime api", () => {
	beforeEach(async () => {
		// A profile save here goes through the real `updateRuntimeConfig`, and that writes the
		// *global* config file whenever anything changed - even for a project-only change - so
		// without a redirected HOME this suite rewrites the developer's ~/.cline/kanban/config.json
		// on every run. Repository rule: tests that touch runtime state get a temp HOME (and
		// USERPROFILE), restored afterwards; see test/runtime/config/runtime-config-preview.test.ts.
		home = await mkdtemp(join(tmpdir(), "kanban-preview-api-home-"));
		process.env.HOME = home;
		process.env.USERPROFILE = home;
		stateDir = await mkdtemp(join(tmpdir(), "kanban-preview-api-state-"));
		projectDir = await mkdtemp(join(tmpdir(), "kanban-preview-api-project-"));
		worktreeDir = await mkdtemp(join(tmpdir(), "kanban-preview-api-worktrees-"));
		process.env.KANBAN_PREVIEW_STATE_DIR = stateDir;
		clearProjectPreviewProfileCache();
		runner = new LoopbackFixturePreviewRunner();
		registerPreviewRunnerForTests(runner);
		service = new TaskPreviewService({
			workspaceId: WORKSPACE_ID,
			workspacePath: projectDir,
			getRunner: getPreviewRunner,
			getProjectProfile: async () => await readProjectRuntimePreviewProfile(projectDir),
			getTaskOverride: async (taskId) => await readPreviewTaskOverride(WORKSPACE_ID, taskId),
			getSecretResolver: () => null,
			readBoard: async () => boardWith(["t1", "t2"]),
			inspectWorktree: async (taskId) => ({ path: await createWorktree(taskId), exists: true, prepared: true }),
			probeIntervalMs: 5,
			warn: () => undefined,
		});
		registerPreviewServiceForTests(scope(), service);
	});

	afterEach(async () => {
		await runner.dispose();
		resetPreviewRunner();
		clearProjectPreviewProfileCache();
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
		await rm(stateDir, { recursive: true, force: true });
		await rm(projectDir, { recursive: true, force: true });
		await rm(worktreeDir, { recursive: true, force: true });
		await rm(home, { recursive: true, force: true });
	});

	it("reports the stored profile, the defaults, and why nothing can launch here", async () => {
		const empty = await api.getProjectProfile(scope());
		expect(empty.ok).toBe(true);
		expect(empty.profile).toBeNull();
		// The read hands the settings form its starting point, and that starting
		// point is a profile that cannot launch anything.
		expect(empty.defaults).toEqual(getDefaultPreviewProfile());
		expect(empty.defaults.enabled).toBe(false);
		// No runner registered as available in this assertion path: the disabled
		// reason belongs on the profile read so the UI can explain an inert button.
		registerPreviewRunnerForTests(null, "no engine on this host");
		const disabled = await api.getProjectProfile(scope());
		expect(disabled.issues.map((issue) => issue.field)).toContain("runner");
		expect(disabled.issues.map((issue) => issue.message).join(" ")).toContain("no engine on this host");
	});

	it("refuses to store a profile the launch would refuse, and stores nothing", async () => {
		const rejected = await api.saveProjectProfile(scope(), {
			profile: { ...storedProfile, command: "/bin/sh", readinessPath: "../etc/passwd" },
		});
		expect(rejected.ok).toBe(false);
		const fields = rejected.issues.map((issue) => issue.field);
		expect(fields).toContain("command");
		expect(fields).toContain("readinessPath");
		expect(await readProjectRuntimePreviewProfile(projectDir)).toBeNull();
	});

	it("names an out-of-range value on a save instead of calling the profile unreadable", async () => {
		// The contract schema used to encode the same bounds as the validation module, so a
		// profile with one out-of-range number failed the parse before validation ran and the
		// save answered only that the submitted profile was not readable - which is also how
		// a stored profile with such a value read back as absent.
		const rejected = await api.saveProjectProfile(scope(), {
			profile: { ...storedProfile, applicationPort: 80, readinessTimeoutMs: 500 },
		});
		expect(rejected.ok).toBe(false);
		const fields = rejected.issues.map((issue) => issue.field);
		expect(fields).toContain("applicationPort");
		expect(fields).toContain("readinessTimeoutMs");
		// Refused with a reason, and nothing stored.
		expect(await readProjectRuntimePreviewProfile(projectDir)).toBeNull();
	});

	it("stores a valid profile once and returns it on the next read", async () => {
		const saved = await api.saveProjectProfile(scope(), { profile: storedProfile });
		expect(saved.ok).toBe(true);
		expect(saved.issues).toEqual([]);
		const stored = await readProjectRuntimePreviewProfile(projectDir);
		expect(stored?.applicationPort).toBe(4173);
		// Pinning where the write lands: `updateRuntimeConfig` also rewrites the global config
		// file on any change, and that file must be the temp HOME's, never the developer's. The
		// absolute-path guard is part of the assertion: a relative `home` would resolve against
		// the checkout, which has its own `.cline/kanban/config.json` committed as a project file.
		expect(isAbsolute(home)).toBe(true);
		expect(existsSync(join(home, ".cline", "kanban", "config.json"))).toBe(true);
		// A stored profile is by definition one the launch accepts.
		expect(
			inspectPreviewProfile(stored ?? getDefaultPreviewProfile(), {
				allowImage: true,
				secretResolverAvailable: false,
			}).issues,
		).toEqual([]);
		const read = await api.getProjectProfile(scope());
		expect(read.profile?.command).toBe("node");
	});

	it("removes a project profile explicitly", async () => {
		await api.saveProjectProfile(scope(), { profile: storedProfile });
		const removed = await api.saveProjectProfile(scope(), { profile: null });
		expect(removed.ok).toBe(true);
		expect(removed.profile).toBeNull();
		expect(await readProjectRuntimePreviewProfile(projectDir)).toBeNull();
	});

	it("reports a task with nothing configured as absent, not as a failed read", async () => {
		// The ordinary state of every project that never enabled previews: no project profile,
		// no task override. The handler used to mirror `profile !== null` into `ok`, so this
		// arrived as `ok: false` with no issues and no error, and the pane drew a red "The
		// effective profile could not be read." notice on every task in the project. Absence
		// must be reported as absence (AGENTS.md), and `ok` describes the read.
		const effective = await api.getTaskProfile(scope(), { taskId: "t1" });
		expect(effective.ok).toBe(true);
		expect(effective.profile).toBeNull();
		expect(effective.issues).toEqual([]);
		expect(effective.error).toBeUndefined();
	});

	it("reports a profile read that genuinely failed instead of inventing an answer", async () => {
		const broken = createPreviewApi({
			...createPreviewApiDependencies(() => undefined),
			getService: () => {
				throw new Error("the workspace index is unavailable");
			},
		});
		const effective = await broken.getTaskProfile(scope(), { taskId: "t1" });
		expect(effective.ok).toBe(false);
		expect(effective.profile).toBeNull();
		expect(effective.issues).toEqual([]);
		expect(effective.error).toContain("the workspace index is unavailable");
	});

	it("says a removal landed even when the project has no profile to fall back to", async () => {
		// Removing the only override of a task in an unconfigured project leaves no effective
		// profile, which used to make this response claim the write had been refused.
		const saved = await api.saveTaskOverride(scope(), { taskId: "t1", override: null });
		expect(saved.ok).toBe(true);
		expect(saved.override).toBeNull();
		expect(saved.issues).toEqual([]);
	});

	it("reads never start, stop, or prepare anything", async () => {
		await api.saveProjectProfile(scope(), { profile: storedProfile });
		for (let index = 0; index < 5; index += 1) {
			await api.getProjectProfile(scope());
			const status = await api.getStatus(scope(), { taskId: "t1" });
			expect(status.state).toBe("absent");
			expect(status.ok).toBe(true);
			const profile = await api.getTaskProfile(scope(), { taskId: "t1" });
			expect(profile.profile?.applicationPort).toBe(4173);
			const logs = await api.getLogs(scope(), { taskId: "t1" });
			expect(logs.lines).toEqual([]);
			// ER-03: the pane's fifth read, and the same rule applies to it.
			const stored = await api.getTaskOverride(scope(), { taskId: "t1" });
			expect(stored).toEqual({ ok: true, taskId: "t1", override: null });
		}
		expect(runner.launchCount).toBe(0);
		expect(runner.releaseCount).toBe(0);
		expect((await service.getStatus("t1")).state).toBe("absent");
	});

	it("starts, restarts, and stops only when a mutation asks for it", async () => {
		await api.saveProjectProfile(scope(), { profile: storedProfile });
		const worktree = await createWorktree("t1");
		await writeFixtureWorktreeContent(worktree, "api body");

		const started = await api.start(scope(), { taskId: "t1" });
		expect(started).toMatchObject({ ok: true, changed: true, state: "ready" });
		expect(runner.launchCount).toBe(1);
		const firstGeneration = started.generationId ?? "";
		expect(await runner.readBody(firstGeneration)).toBe("api body");

		const status = await api.getStatus(scope(), { taskId: "t1" });
		expect(status).toMatchObject({ ok: true, state: "ready", stage: "ready", applicationPort: 4173 });
		expect(status.generationId).toBe(firstGeneration);

		const restarted = await api.restart(scope(), { taskId: "t1" });
		expect(restarted.state).toBe("ready");
		expect(restarted.generationId).not.toBe(firstGeneration);
		expect(runner.launchCount).toBe(2);
		expect(runner.releaseCount).toBe(1);

		const stopped = await api.stop(scope(), { taskId: "t1" });
		expect(stopped).toMatchObject({ ok: true, state: "stopped" });
		// A read after a stop must not resurrect the preview.
		expect((await api.getStatus(scope(), { taskId: "t1" })).state).toBe("stopped");
		expect(runner.launchCount).toBe(2);
	});

	it("refuses a start the profile cannot honor and reports it as a failure, not a silent downgrade", async () => {
		await api.saveProjectProfile(scope(), { profile: { ...storedProfile, enabled: false } });
		const started = await api.start(scope(), { taskId: "t1" });
		expect(started.ok).toBe(false);
		expect(started.failure?.kind).toBe("disabled");
		expect(runner.launchCount).toBe(0);
	});

	it("keeps image and resource limits operator-only: a task override cannot raise them", async () => {
		await api.saveProjectProfile(scope(), { profile: storedProfile });
		const smuggled = {
			directory: "packages/desktop",
			applicationPort: 4321,
			image: "attacker-controlled:latest",
			limits: { memoryLimitMb: 999_999, cpuQuotaPercent: 800, pidsLimit: 100_000, diskQuotaMb: 100_000 },
		};
		const saved = await api.saveTaskOverride(scope(), {
			taskId: "t1",
			// The request shape has no image/limits fields at all; anything a caller
			// adds must not survive normalization.
			override: smuggled as unknown as RuntimePreviewTaskOverride,
		});
		expect(saved.ok).toBe(true);
		expect(saved.override?.applicationPort).toBe(4321);
		expect(saved.effective?.applicationPort).toBe(4321);
		expect(saved.effective?.directory).toBe("packages/desktop");
		expect(saved.effective?.image).toBe("node:22-slim");
		// Limits come from the project profile only: the smuggled 999 GB / 800 % /
		// 100k pids request is gone, not clamped-but-honoured.
		expect(saved.effective?.limits).toEqual({
			cpus: PREVIEW_DEFAULT_LIMIT_CPUS,
			memoryMb: PREVIEW_DEFAULT_LIMIT_MEMORY_MB,
			pids: PREVIEW_DEFAULT_LIMIT_PIDS,
		});
		expect(JSON.stringify(saved.effective)).not.toContain("attacker");
		const effective = await api.getTaskProfile(scope(), { taskId: "t1" });
		expect(effective.profile?.applicationPort).toBe(4321);
		expect(effective.profile?.image).toBe("node:22-slim");
		// The sibling task keeps the project's own profile.
		expect((await api.getTaskProfile(scope(), { taskId: "t2" })).profile?.applicationPort).toBe(4173);
	});

	it("clears a task override and returns to the project profile", async () => {
		await api.saveProjectProfile(scope(), { profile: storedProfile });
		await api.saveTaskOverride(scope(), { taskId: "t1", override: { applicationPort: 4321 } });
		expect((await api.getTaskProfile(scope(), { taskId: "t1" })).profile?.applicationPort).toBe(4321);
		const cleared = await api.saveTaskOverride(scope(), { taskId: "t1", override: null });
		expect(cleared.ok).toBe(true);
		expect(cleared.override).toBeNull();
		expect(cleared.effective?.applicationPort).toBe(4173);
	});

	it("reads the stored override on its own, without filling in defaults", async () => {
		await api.saveProjectProfile(scope(), { profile: storedProfile });
		await api.saveTaskOverride(scope(), { taskId: "t1", override: { command: "pnpm", entryPath: "/x" } });

		// The pane labels each field inherited-or-overridden from exactly this answer,
		// so it must be what the task stored and never the merged profile: a read that
		// quietly filled in `applicationPort: 5173` would make an inherited value look
		// overridden, and the reset control would appear to do nothing.
		expect(await api.getTaskOverride(scope(), { taskId: "t1" })).toEqual({
			ok: true,
			taskId: "t1",
			override: { command: "pnpm", entryPath: "/x" },
		});
		// Override isolation between tasks, seen from the read side.
		expect((await api.getTaskOverride(scope(), { taskId: "t2" })).override).toBeNull();

		await api.saveTaskOverride(scope(), { taskId: "t1", override: null });
		expect((await api.getTaskOverride(scope(), { taskId: "t1" })).override).toBeNull();
		// None of the four reads above reached the runner.
		expect(runner.launchCount).toBe(0);
		expect((await service.getStatus("t1")).state).toBe("absent");
	});

	it("reports an unreadable or unrecognizable override instead of drawing it as empty", async () => {
		// The pane labels every field inherited-or-overridden from this read, and arms
		// Save/**Reset to defaults** with the answer. A file this build could not read is
		// therefore not "no override": only ENOENT/ENOTDIR prove absence, which is this
		// repository's rule for anything an operator is shown.
		await mkdir(getPreviewOverrideDir(), { recursive: true });
		// A directory standing at the override path: EISDIR, deterministic for root and
		// non-root alike (where `chmod 000` is not).
		await mkdir(getPreviewOverridePath("t1"), { recursive: true });
		const blocked = await api.getTaskOverride(scope(), { taskId: "t1" });
		expect(blocked.ok).toBe(false);
		expect(blocked.override).toBeNull();
		expect(blocked.error).toContain("EISDIR");

		const t2 = getPreviewOverridePath("t2");
		await writeFile(t2, "{ not json", "utf8");
		expect((await api.getTaskOverride(scope(), { taskId: "t2" })).error).toContain("not valid JSON");

		// Well-formed JSON from a newer build is a refusal too, not an empty override.
		await writeFile(t2, JSON.stringify({ applicationPort: "5173" }), "utf8");
		expect((await api.getTaskOverride(scope(), { taskId: "t2" })).error).toContain(
			"not a shape this build recognizes",
		);

		// A task with no file is still the quiet answer, and none of this reached the runner.
		expect(await api.getTaskOverride(scope(), { taskId: "t3" })).toEqual({ ok: true, taskId: "t3", override: null });
		expect(runner.launchCount).toBe(0);
	});
	it("returns a bounded log window", async () => {
		await api.saveProjectProfile(scope(), { profile: storedProfile });
		const started = await api.start(scope(), { taskId: "t1" });
		const generationId = started.generationId ?? "";
		for (let index = 0; index < 900; index += 1) {
			runner.emitLog(generationId, `line ${index}`);
		}
		const logs = await api.getLogs(scope(), { taskId: "t1", limit: PREVIEW_MAX_LOG_LINES });
		expect(logs.lines.length).toBeLessThanOrEqual(PREVIEW_MAX_LOG_LINES);
		expect(logs.truncated).toBe(true);
		expect(logs.lines.at(-1)).toBe("line 899");
		await api.stop(scope(), { taskId: "t1" });
	});

	it("refuses to store a secret reference when no resolver is configured", async () => {
		const saved = await api.saveProjectProfile(scope(), {
			profile: { ...storedProfile, env: [{ kind: "secret_ref", name: "DEV_TOKEN", secretRef: "dev/token" }] },
		});
		expect(saved.ok).toBe(false);
		expect(saved.issues.some((issue) => issue.field.startsWith("env"))).toBe(true);
		// The value is not stored either: only the reference could ever be.
		expect(await readProjectRuntimePreviewProfile(projectDir)).toBeNull();
	});

	it("asks for a secret resolver instead of launching without one", async () => {
		const secretDir = await mkdtemp(join(tmpdir(), "kanban-preview-api-secrets-"));
		process.env.KANBAN_PREVIEW_SECRET_DIR = secretDir;
		try {
			const saved = await api.saveProjectProfile(scope(), {
				profile: { ...storedProfile, env: [{ kind: "secret_ref", name: "DEV_TOKEN", secretRef: "dev/token" }] },
			});
			expect(saved.ok).toBe(true);
		} finally {
			// The operator pointed the profile at a secret store that has gone away.
			delete process.env.KANBAN_PREVIEW_SECRET_DIR;
		}
		const profile = await api.getTaskProfile(scope(), { taskId: "t1" });
		expect(profile.secretResolverConfigured).toBe(false);
		expect(profile.issues.some((issue) => issue.field.startsWith("env"))).toBe(true);
		const started = await api.start(scope(), { taskId: "t1" });
		expect(started.ok).toBe(false);
		// A profile that needs a resolver this host does not have is a configuration
		// refusal (nothing was launched); a resolver that cannot answer a specific
		// reference is the separate `secret` failure the service reports.
		expect(started.failure?.kind).toBe("configuration");
		expect(JSON.stringify(started.failure)).toContain("secret");
		expect(runner.launchCount).toBe(0);
		await rm(secretDir, { recursive: true, force: true });
	});

	// ── ER-08: the last completed turn's follow publication read ─────────────

	it("reads the last completed turn's follow publication", async () => {
		resetPreviewFollowStateForTests();
		setStoredPreviewFollowPublicationForTests(scope(), "t1", {
			schemaVersion: 1,
			workspaceId: WORKSPACE_ID,
			taskId: "t1",
			generationId: null,
			turn: 2,
			checkpointCommit: "commit-2",
			publishedAt: 1234,
			target: {
				route: "/demo-project?task=demo4",
				component: null,
				source: "mapping",
				mappingId: "detail",
				changedPaths: ["web-ui/src/components/detail-panels/preview-panel.tsx"],
			},
			note: null,
			truncated: false,
		});
		try {
			const response = await api.getTaskFollowStatus(scope(), { taskId: "t1" });
			expect(response.ok).toBe(true);
			expect(response.taskId).toBe("t1");
			// No generation has been brought up, so the publication is retained unbound.
			expect(response.generationId).toBeNull();
			expect(response.publication?.target?.route).toBe("/demo-project?task=demo4");
			expect(response.publication?.turn).toBe(2);
		} finally {
			resetPreviewFollowStateForTests();
		}
	});

	it("reports absence, not an error, when no turn has been followed", async () => {
		resetPreviewFollowStateForTests();
		const response = await api.getTaskFollowStatus(scope(), { taskId: "t1" });
		expect(response.ok).toBe(true);
		expect(response.publication).toBeNull();
		// The read is cheap and never starts anything.
		expect(runner.launchCount).toBe(0);
	});

	it("reports a failed follow read instead of rendering it as no target", async () => {
		resetPreviewFollowStateForTests();
		// A snapshot read that throws surfaces as ok:false with an error, never a
		// silent "no target" (absence and a failed read are different answers).
		configurePreviewFollowDepsForTests({
			getPreviewSnapshot: () => {
				throw new Error("coordinator unavailable");
			},
		});
		try {
			const response = await api.getTaskFollowStatus(scope(), { taskId: "t1" });
			expect(response.ok).toBe(false);
			expect(response.publication).toBeNull();
			expect(response.error).toContain("follow state could not be read");
		} finally {
			resetPreviewFollowStateForTests();
		}
	});
});
