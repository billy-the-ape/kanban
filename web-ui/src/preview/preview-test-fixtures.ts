// Shared fixtures for the ER-03 preview suites.
//
// Every response here is a *complete* contract response on purpose: a fixture that
// cast its way past the types is how a new required field on a preview response
// silently survives tsc and crashes the pane at render time instead.

import type {
	RuntimePreviewEffectiveProfileResponse,
	RuntimePreviewFollowStatusResponse,
	RuntimePreviewGatewayOpenResponse,
	RuntimePreviewLogsResponse,
	RuntimePreviewProfile,
	RuntimePreviewProfileGetResponse,
	RuntimePreviewStatusResponse,
	RuntimePreviewTaskOverrideGetResponse,
	RuntimePreviewTaskOverrideSaveResponse,
} from "@/runtime/types";

export function makePreviewProfile(overrides: Partial<RuntimePreviewProfile> = {}): RuntimePreviewProfile {
	return {
		schemaVersion: 1,
		enabled: true,
		directory: ".",
		command: "npm",
		args: ["run", "dev"],
		applicationPort: 5173,
		entryPath: "/",
		readinessPath: "/",
		readinessTimeoutMs: 30000,
		image: "node:22-slim",
		writablePaths: [],
		env: [{ kind: "plain", name: "API_URL", value: "http://127.0.0.1:9000" }],
		limits: { cpus: 1, memoryMb: 1024, pids: 256 },
		// ER-05: the ER-04 fixture shape — no dependency roots, no sidecars, no setup steps. A pane
		// rendering this must show the ER-04 surface, not empty service rows.
		dependencies: { roots: [], toolchains: [], prepare: "auto" },
		services: [],
		setup: { migrate: null, seed: null },
		// ER-06: the fixture profile is private by default, like every stored profile.
		shareSafeForWan: false,
		...overrides,
	};
}

export function makePreviewStatus(overrides: Partial<RuntimePreviewStatusResponse> = {}): RuntimePreviewStatusResponse {
	return {
		ok: true,
		taskId: "task-1",
		featureEnabled: true,
		runnerId: null,
		state: "absent",
		stage: "idle",
		generationId: null,
		image: null,
		applicationPort: null,
		entryPath: null,
		readinessPath: null,
		startedAt: null,
		readyAt: null,
		exitReason: null,
		failure: null,
		worktreePath: "/tmp/worktree/task-1",
		worktreeExists: true,
		worktreePrepared: true,
		taskEligible: true,
		blockers: [],
		profileIssues: [],
		staleProfile: false,
		gatewayUrl: null,
		gatewayError: null,
		logLines: 0,
		logsTruncated: false,
		// ER-05: an absent generation has nothing on its timeline, nothing prepared, no sidecars, and
		// no retained data. The pane renders these rows only when they carry something, and a fixture
		// that omitted them instead of emptying them is how a new required field crashes the pane.
		progress: [],
		dependencies: [],
		services: [],
		retainedQuotaMb: null,
		...overrides,
	};
}

export function makePreviewEffective(
	overrides: Partial<RuntimePreviewEffectiveProfileResponse> = {},
): RuntimePreviewEffectiveProfileResponse {
	return {
		ok: true,
		taskId: "task-1",
		profile: {
			enabled: true,
			directory: ".",
			command: "npm",
			args: ["run", "dev"],
			applicationPort: 5173,
			entryPath: "/dashboard",
			readinessPath: "/",
			readinessTimeoutMs: 30000,
			image: "node:22-slim",
			writablePaths: [],
			limits: { cpus: 1, memoryMb: 1024, pids: 256 },
			env: [
				{ name: "API_URL", kind: "plain", value: "http://127.0.0.1:9000", secretRef: null, resolved: true },
				{ name: "DB_PASSWORD", kind: "secret_ref", value: null, secretRef: "dev/db-password", resolved: true },
			],
			dependencies: { roots: [], toolchains: [], prepare: "auto" },
			services: [],
			setup: { migrate: null, seed: null },
			shareSafeForWan: false,
		},
		issues: [],
		secretResolverConfigured: true,
		...overrides,
	};
}

export function makePreviewProjectGet(
	overrides: Partial<RuntimePreviewProfileGetResponse> = {},
): RuntimePreviewProfileGetResponse {
	return {
		ok: true,
		profile: makePreviewProfile(),
		defaults: makePreviewProfile({ enabled: false, command: "", args: [] }),
		issues: [],
		...overrides,
	};
}

export function makePreviewLogs(overrides: Partial<RuntimePreviewLogsResponse> = {}): RuntimePreviewLogsResponse {
	return {
		ok: true,
		taskId: "task-1",
		state: "ready",
		generationId: "gen-1",
		lines: ["dev server listening on 5173"],
		truncated: false,
		...overrides,
	};
}

export function makePreviewOverrideGet(
	overrides: Partial<RuntimePreviewTaskOverrideGetResponse> = {},
): RuntimePreviewTaskOverrideGetResponse {
	return { ok: true, taskId: "task-1", override: null, ...overrides };
}

export function makePreviewFollowStatus(
	overrides: Partial<RuntimePreviewFollowStatusResponse> = {},
): RuntimePreviewFollowStatusResponse {
	return {
		ok: true,
		taskId: "task-1",
		state: "absent",
		generationId: null,
		publication: null,
		...overrides,
	};
}

export function makePreviewGatewayOpen(
	overrides: Partial<RuntimePreviewGatewayOpenResponse> = {},
): RuntimePreviewGatewayOpenResponse {
	return {
		ok: true,
		url: "https://gen1.preview.example.ts.net",
		bootstrapUrl: "https://gen1.preview.example.ts.net/__kanban/bootstrap",
		grant: "grant-abc",
		expiresAt: Date.now() + 60_000,
		reason: null,
		...overrides,
	};
}

export function makePreviewOverrideSave(
	overrides: Partial<RuntimePreviewTaskOverrideSaveResponse> = {},
): RuntimePreviewTaskOverrideSaveResponse {
	return {
		ok: true,
		taskId: "task-1",
		override: null,
		effective: makePreviewEffective().profile,
		issues: [],
		staleProfile: false,
		...overrides,
	};
}
