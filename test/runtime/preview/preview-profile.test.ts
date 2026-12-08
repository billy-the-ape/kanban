import { describe, expect, it } from "vitest";

import {
	PREVIEW_DEFAULT_APPLICATION_PORT,
	PREVIEW_PROFILE_SCHEMA_VERSION,
	type RuntimePreviewEnvEntry,
	type RuntimePreviewProfile,
	type RuntimePreviewTaskOverride,
} from "../../../src/core/api-contract";
import {
	assertPreviewProfileValid,
	getDefaultPreviewProfile,
	getDefaultPreviewResourceLimits,
	inspectPreviewProfile,
	isBrowserExposedPreviewEnvName,
	isReservedPreviewEnvName,
	isSafePreviewExecutable,
	isSafePreviewRelativePath,
	isSafePreviewUrlPath,
	isSafePreviewWritablePath,
	mergePreviewProfileSave,
	mergePreviewTaskOverride,
	normalizePreviewProfile,
	normalizePreviewTaskOverride,
	PreviewProfileError,
	previewProfileFingerprint,
	resolveEffectivePreviewProfile,
} from "../../../src/preview/preview-profile";

const VALID_OPTIONS = { allowImage: true, secretResolverAvailable: true } as const;

function profileWith(overrides: Partial<RuntimePreviewProfile>): RuntimePreviewProfile {
	return { ...getDefaultPreviewProfile(), command: "npm", image: "node:22-slim", ...overrides };
}

function issueFields(issues: { field: string; message: string }[]): string[] {
	return issues.map((issue) => issue.field);
}

function issueText(issues: { field: string; message: string }[]): string {
	return issues.map((issue) => issue.message).join(" | ");
}

describe("preview profile path and command rules", () => {
	it("accepts worktree-relative paths and refuses anything that leaves the worktree", () => {
		expect(isSafePreviewRelativePath("web-ui")).toBe(true);
		expect(isSafePreviewRelativePath("packages/desktop/src")).toBe(true);
		expect(isSafePreviewRelativePath(".")).toBe(true);
		expect(isSafePreviewRelativePath("../outside")).toBe(false);
		expect(isSafePreviewRelativePath("build/../..")).toBe(false);
		expect(isSafePreviewRelativePath("/etc/passwd")).toBe(false);
		expect(isSafePreviewRelativePath("~/secrets")).toBe(false);
		expect(isSafePreviewRelativePath("C:\\work\\repo")).toBe(false);
		expect(isSafePreviewRelativePath("")).toBe(false);
		expect(isSafePreviewRelativePath(" web-ui")).toBe(false);
	});

	it("accepts relative URL paths only, so a profile cannot name a host or a scheme", () => {
		expect(isSafePreviewUrlPath("/")).toBe(true);
		expect(isSafePreviewUrlPath("/app/health")).toBe(true);
		expect(isSafePreviewUrlPath("//evil.example.com")).toBe(false);
		expect(isSafePreviewUrlPath("https://evil.example.com")).toBe(false);
		expect(isSafePreviewUrlPath("/../secrets")).toBe(false);
		expect(isSafePreviewUrlPath("/with space")).toBe(false);
		expect(isSafePreviewUrlPath("")).toBe(false);
	});

	it("allows an image-resolved or worktree-relative executable and rejects shell text", () => {
		expect(isSafePreviewExecutable("npm")).toBe(true);
		expect(isSafePreviewExecutable("./scripts/dev.sh")).toBe(true);
		expect(isSafePreviewExecutable("/usr/bin/node")).toBe(false);
		expect(isSafePreviewExecutable("npm run dev; curl evil")).toBe(false);
		expect(isSafePreviewExecutable('bash -c "rm -rf /"')).toBe(false);
		expect(isSafePreviewExecutable("$(whoami)")).toBe(false);
		expect(isSafePreviewExecutable("node`id`")).toBe(false);
		// A leading `-` is an option, not an executable. The engine argv is now
		// `--`-separated, but the profile is where this should be refused with a reason.
		expect(isSafePreviewExecutable("--privileged")).toBe(false);
		expect(isSafePreviewExecutable("-c")).toBe(false);
	});
});

describe("preview environment variable rules", () => {
	it("reserves the runner's own names and loader hooks", () => {
		for (const name of ["PATH", "HOME", "PORT", "NODE_OPTIONS", "LD_PRELOAD", "GIT_SSH_COMMAND", "KANBAN_TOKEN"]) {
			expect(isReservedPreviewEnvName(name)).toBe(true);
		}
		expect(isReservedPreviewEnvName("DATABASE_URL")).toBe(false);
		expect(isBrowserExposedPreviewEnvName("VITE_API_URL")).toBe(true);
		expect(isBrowserExposedPreviewEnvName("NEXT_PUBLIC_NAME")).toBe(true);
	});

	it("refuses a reserved variable and reports the runner owns it", () => {
		const env: RuntimePreviewEnvEntry[] = [{ kind: "plain", name: "PORT", value: "1" }];
		const inspection = inspectPreviewProfile(profileWith({ env }), VALID_OPTIONS);
		expect(inspection.valid).toBe(false);
		expect(issueText(inspection.issues)).toContain("owned by the runner");
	});

	it("refuses a secret reference under a browser-exposed name but accepts a public plain value", () => {
		const secretEntry: RuntimePreviewEnvEntry[] = [
			{ kind: "secret_ref", name: "VITE_TOKEN", secretRef: "web-token" },
		];
		const secretInspection = inspectPreviewProfile(profileWith({ env: secretEntry }), VALID_OPTIONS);
		expect(secretInspection.valid).toBe(false);
		expect(issueText(secretInspection.issues)).toContain("browser bundles");

		const plainEntry: RuntimePreviewEnvEntry[] = [
			{ kind: "plain", name: "VITE_API_URL", value: "http://localhost:3000" },
		];
		expect(inspectPreviewProfile(profileWith({ env: plainEntry }), VALID_OPTIONS).valid).toBe(true);
	});

	it("refuses a secret reference when no resolver is configured, and accepts it with one", () => {
		const env: RuntimePreviewEnvEntry[] = [{ kind: "secret_ref", name: "DEV_DB_URL", secretRef: "dev/db" }];
		const withoutResolver = inspectPreviewProfile(profileWith({ env }), {
			allowImage: true,
			secretResolverAvailable: false,
		});
		expect(withoutResolver.valid).toBe(false);
		expect(issueText(withoutResolver.issues)).toContain("no configured secret resolver");
		expect(inspectPreviewProfile(profileWith({ env }), VALID_OPTIONS).valid).toBe(true);
	});

	it("refuses duplicate names and invalid name shapes", () => {
		const env: RuntimePreviewEnvEntry[] = [
			{ kind: "plain", name: "API_URL", value: "a" },
			{ kind: "plain", name: "api_url", value: "b" },
		];
		expect(issueText(inspectPreviewProfile(profileWith({ env }), VALID_OPTIONS).issues)).toContain("more than once");
		expect(
			issueFields(
				inspectPreviewProfile(profileWith({ env: [{ kind: "plain", name: "9BAD", value: "" }] }), VALID_OPTIONS)
					.issues,
			),
		).toContain("env[0]");
	});
});

describe("inspectPreviewProfile", () => {
	it("requires a command and an in-range application port", () => {
		const missingCommand = inspectPreviewProfile(profileWith({ command: "" }), VALID_OPTIONS);
		expect(issueFields(missingCommand.issues)).toContain("command");

		const privilegedPort = inspectPreviewProfile(profileWith({ applicationPort: 80 }), VALID_OPTIONS);
		expect(issueFields(privilegedPort.issues)).toContain("applicationPort");

		expect(inspectPreviewProfile(profileWith({ applicationPort: null }), VALID_OPTIONS).valid).toBe(true);
	});

	it("keeps an out-of-range profile readable so the range can be reported by name", () => {
		// The contract schema used to encode the same ranges as `inspectPreviewProfile`, so
		// a stored profile with one out-of-range number failed the parse and read as
		// *absent*. The consequence was not a nicer error: the save path reported only that
		// the profile was unreadable, and the next unrelated project-config save wrote
		// `preview: null`, deleting what the operator had stored. The schema is structural
		// now, so the value survives to be refused with a reason.
		const stored = normalizePreviewProfile(
			profileWith({
				applicationPort: 80,
				readinessTimeoutMs: 500,
				limits: { cpus: 0.05, memoryMb: 999_999_999, pids: 0 },
			}),
		);
		expect(stored).not.toBeNull();
		expect(stored?.applicationPort).toBe(80);
		expect(stored?.readinessTimeoutMs).toBe(500);
		const inspection = inspectPreviewProfile(stored ?? profileWith({}), VALID_OPTIONS);
		expect(inspection.valid).toBe(false);
		const fields = issueFields(inspection.issues);
		expect(fields).toContain("applicationPort");
		expect(fields).toContain("readinessTimeoutMs");
		expect(fields).toContain("limits.cpus");
		expect(fields).toContain("limits.memoryMb");
		expect(fields).toContain("limits.pids");
	});

	it("reports an unrecognized stored schema version instead of guessing", () => {
		const stored = { schemaVersion: 99, enabled: true } as unknown as RuntimePreviewProfile;
		const normalized = normalizePreviewProfile(stored);
		expect(normalized?.schemaVersion).toBe(99);
		const inspection = inspectPreviewProfile(normalized ?? getDefaultPreviewProfile(), VALID_OPTIONS);
		expect(inspection.valid).toBe(false);
		expect(issueText(inspection.issues)).toContain("is not recognized");
	});

	it("keeps old projects working: an absent or corrupt profile normalizes to absent", () => {
		expect(normalizePreviewProfile(undefined)).toBeNull();
		expect(normalizePreviewProfile(null)).toBeNull();
		expect(normalizePreviewProfile("nope")).toBeNull();
		expect(normalizePreviewProfile({ shortcuts: [] })).toBeNull();
	});

	it("throws with every problem named at once so an operator edits the profile once", () => {
		let caught: unknown;
		try {
			assertPreviewProfileValid(
				profileWith({ command: "/bin/sh", readinessPath: "nope", applicationPort: 80 }),
				VALID_OPTIONS,
			);
		} catch (error) {
			caught = error;
		}
		expect(caught).toBeInstanceOf(PreviewProfileError);
		const issues = (caught as PreviewProfileError).issues;
		expect(issueFields(issues)).toEqual(expect.arrayContaining(["command", "readinessPath", "applicationPort"]));
		expect((caught as Error).message).toContain("Preview configuration is invalid");
	});
});

describe("project profile and task override merge", () => {
	it("a save that names two fields keeps the rest of the stored profile", () => {
		const stored = profileWith({ directory: "web-ui", readinessTimeoutMs: 45_000 });
		const merged = mergePreviewProfileSave(stored, { enabled: true, args: ["run", "dev"] });
		expect(merged?.directory).toBe("web-ui");
		expect(merged?.enabled).toBe(true);
		expect(merged?.args).toEqual(["run", "dev"]);
		expect(merged?.readinessTimeoutMs).toBe(45_000);
		expect(merged?.schemaVersion).toBe(PREVIEW_PROFILE_SCHEMA_VERSION);
	});

	it("clearing a numeric field removes it, which is what sends it back to the documented default", () => {
		// `undefined` means "the operator did not touch this field" and the merge keeps the stored
		// number, so emptying "Memory (MB)" used to answer `ok: true` and put 4096 straight back into
		// the input on the next read. `null` is the contract's **clear** signal — the same one
		// `applicationPort` has always meant — and it has to delete the key *after* the merge, or the
		// stored value simply returns.
		const stored = profileWith({ readinessTimeoutMs: 45_000, limits: { cpus: 4, memoryMb: 4096, pids: 512 } });
		const merged = mergePreviewProfileSave(stored, { readinessTimeoutMs: null, limits: { memoryMb: null } });
		expect(merged?.readinessTimeoutMs).toBe(getDefaultPreviewProfile().readinessTimeoutMs);
		expect(merged?.limits.memoryMb).toBe(getDefaultPreviewResourceLimits().memoryMb);
		// The fields that were not cleared keep what the project stored.
		expect(merged?.limits.cpus).toBe(4);
		expect(merged?.limits.pids).toBe(512);
		expect(merged?.directory).toBe(stored.directory);
		expect(merged?.command).toBe(stored.command);
	});

	it("an untouched numeric field keeps the stored value, because absent is not a clear", () => {
		const stored = profileWith({ readinessTimeoutMs: 45_000, limits: { cpus: 4, memoryMb: 4096, pids: 512 } });
		const merged = mergePreviewProfileSave(stored, { enabled: false, limits: { memoryMb: undefined } });
		expect(merged?.enabled).toBe(false);
		expect(merged?.readinessTimeoutMs).toBe(45_000);
		expect(merged?.limits.memoryMb).toBe(4096);
	});

	it("a writable path cannot contain a comma, which the engine reads as a new mount field", () => {
		// `--mount=type=bind,src=…,dst=…` is parsed by the engine as a comma-separated
		// `key=value` list. A checked-in directory named `a,src=` plus a writable path of
		// `a,src=/home/victim` would otherwise grant a host directory read-write.
		for (const path of ["a,src=/home/victim", 'a,"dst=/etc"', "a\nb", "a'b"]) {
			const inspection = inspectPreviewProfile(profileWith({ writablePaths: [path] }), VALID_OPTIONS);
			expect(issueFields(inspection.issues).join(","), path).toContain("writablePaths");
		}
		for (const path of ["node_modules", "src/.cache", "dist"]) {
			const inspection = inspectPreviewProfile(profileWith({ writablePaths: [path] }), VALID_OPTIONS);
			expect(issueFields(inspection.issues).join(","), path).not.toContain("writablePaths");
		}
	});

	it("a writable path cannot name the worktree root or anything under .git", () => {
		// `writablePaths` is profile content, i.e. it comes from the cloned repository, and a
		// granted path is bind-mounted read-write. `.` would plan a second bind on the
		// container's worktree root; `.git` would let a dev server rewrite a linked worktree's
		// gitdir (or a plain worktree's refs, config and hooks) so the host's next git command
		// runs the container's code.
		const inspection = inspectPreviewProfile(
			profileWith({ writablePaths: [".git", ".", "evil/.git", "node_modules/.cache"] }),
			VALID_OPTIONS,
		);
		const fields = issueFields(inspection.issues);
		expect(fields).toContain("writablePaths[0]");
		expect(fields).toContain("writablePaths[1]");
		expect(fields).toContain("writablePaths[2]");
		expect(fields).not.toContain("writablePaths[3]");
		expect(issueText(inspection.issues)).toContain("gitdir");
		expect(isSafePreviewWritablePath(".git")).toBe(false);
		expect(isSafePreviewWritablePath(".")).toBe(false);
		expect(isSafePreviewWritablePath("./")).toBe(false);
		expect(isSafePreviewWritablePath("evil/.git/config")).toBe(false);
		// Ordinary subtrees, including dot-directories and redundant separators, stay valid.
		expect(isSafePreviewWritablePath("node_modules/.vite")).toBe(true);
		expect(isSafePreviewWritablePath("./packages/web")).toBe(true);
		expect(isSafePreviewWritablePath("packages//web")).toBe(true);
	});

	it("an image reference cannot start with a dash, which the engine would read as a flag", () => {
		// The image lands in argv before the dev-server command, and the project
		// profile is read from a `.cline/kanban/config.json` inside the cloned
		// repository. `--privileged`, or `--network` paired with a `command` of
		// `host`, overrode the private network and the capability drops.
		for (const image of ["--privileged", "--network", "-p", "--rm"]) {
			const inspection = inspectPreviewProfile(profileWith({ image }), VALID_OPTIONS);
			expect(issueFields(inspection.issues)).toContain("image");
		}
		// Real references still validate, including a registry with a port and a digest.
		for (const image of ["node:22-slim", "registry.example.com:5000/kanban/preview:1", "alpine@sha256:abcd"]) {
			const inspection = inspectPreviewProfile(profileWith({ image }), VALID_OPTIONS);
			expect(issueFields(inspection.issues)).not.toContain("image");
		}
	});

	it("an override field wins over the project profile and cannot replace the image", () => {
		const stored = profileWith({ directory: "web-ui", image: "node:22-slim", applicationPort: 4000 });
		const override: RuntimePreviewTaskOverride = {
			directory: "packages/desktop",
			applicationPort: null,
			enabled: true,
		};
		const merged = mergePreviewTaskOverride(stored, override);
		expect(merged.directory).toBe("packages/desktop");
		expect(merged.applicationPort).toBeNull();
		expect(merged.enabled).toBe(true);
		expect(merged.image).toBe("node:22-slim");
	});

	it("a task override cannot name the runner image or raise the runner's limits", () => {
		// Narrower schema: the fields do not exist on the override, so an editor
		// that sends them gets them dropped rather than obeyed.
		const normalized = normalizePreviewTaskOverride({
			image: "alpine:latest",
			limits: { cpus: 64 },
			directory: "web-ui",
		});
		expect(normalized).toEqual({ directory: "web-ui" });
		// And the validator refuses an image where only the project may set one.
		const inspection = inspectPreviewProfile(profileWith({ image: "alpine:latest" }), {
			allowImage: false,
			secretResolverAvailable: true,
		});
		expect(issueFields(inspection.issues)).toContain("image");
	});

	it("normalizes a stored override and drops an empty one", () => {
		expect(normalizePreviewTaskOverride({ directory: "web-ui" })).toEqual({ directory: "web-ui" });
		expect(normalizePreviewTaskOverride({})).toBeNull();
		expect(normalizePreviewTaskOverride({ command: 42 })).toBeNull();
	});

	it("resolves defaults so a launch never sees a null port or an unset limit", () => {
		const effective = resolveEffectivePreviewProfile(profileWith({ applicationPort: null }), null, VALID_OPTIONS);
		expect(effective.issues).toEqual([]);
		expect(effective.profile?.applicationPort).toBe(PREVIEW_DEFAULT_APPLICATION_PORT);
		expect(effective.profile?.limits).toEqual(getDefaultPreviewResourceLimits());
	});

	it("reports a secret reference as unresolved when no resolver is configured", () => {
		const stored = profileWith({ env: [{ kind: "secret_ref", name: "DEV_DB_URL", secretRef: "dev/db" }] });
		const withoutResolver = resolveEffectivePreviewProfile(stored, null, {
			allowImage: true,
			secretResolverAvailable: false,
		});
		expect(withoutResolver.profile).toBeNull();
		const withResolver = resolveEffectivePreviewProfile(stored, null, VALID_OPTIONS);
		// The reference is metadata an operator needs; the resolved value never is.
		expect(withResolver.profile?.env[0]).toMatchObject({
			kind: "secret_ref",
			resolved: true,
			value: null,
			secretRef: "dev/db",
		});
	});

	it("the fingerprint changes when anything a launch depends on changes", () => {
		const base = resolveEffectivePreviewProfile(profileWith({ directory: "web-ui" }), null, VALID_OPTIONS).profile;
		const same = resolveEffectivePreviewProfile(profileWith({ directory: "web-ui" }), null, VALID_OPTIONS).profile;
		const moved = resolveEffectivePreviewProfile(profileWith({ directory: "packages" }), null, VALID_OPTIONS).profile;
		expect(previewProfileFingerprint(base ?? null)).toBe(previewProfileFingerprint(same ?? null));
		expect(previewProfileFingerprint(base ?? null)).not.toBe(previewProfileFingerprint(moved ?? null));
		expect(previewProfileFingerprint(null)).toBe("");
	});
});
