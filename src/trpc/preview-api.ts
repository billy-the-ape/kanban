// ER-01: the typed runtime boundary for task preview environments.
//
// Every procedure here is scoped by workspace, and the task ones by task id.
// Reads (`getProjectProfile`, `getTaskProfile`, `getTaskOverride`, `getStatus`,
// `getLogs`) never start, stop, or prepare anything; the mutations are the only
// way a preview can begin or end, and they are separate procedures so a page
// read, a keyboard shortcut, or an agent start can never reach them by accident.
//
// The same profile validation runs on the settings save and at launch: a save
// either stores a profile the launch would accept, or it fails with every problem
// named at once.

import { readProjectRuntimePreviewProfile, updateRuntimeConfig } from "../config/runtime-config";
import type {
	RuntimePreviewActionResponse,
	RuntimePreviewEffectiveProfileRequest,
	RuntimePreviewEffectiveProfileResponse,
	RuntimePreviewGatewayOpenRequest,
	RuntimePreviewGatewayOpenResponse,
	RuntimePreviewIssue,
	RuntimePreviewLogsRequest,
	RuntimePreviewLogsResponse,
	RuntimePreviewProfile,
	RuntimePreviewProfileGetResponse,
	RuntimePreviewProfileSave,
	RuntimePreviewProfileSaveRequest,
	RuntimePreviewProfileSaveResponse,
	RuntimePreviewResetDataResponse,
	RuntimePreviewStatusResponse,
	RuntimePreviewTaskOverride,
	RuntimePreviewTaskOverrideGetResponse,
	RuntimePreviewTaskOverrideSaveRequest,
	RuntimePreviewTaskOverrideSaveResponse,
	RuntimePreviewTaskRequest,
} from "../core/api-contract";
import {
	getPreviewGatewayBridge,
	type PreviewGatewayAccessPolicy,
	type PreviewGatewayBridge,
} from "../preview/preview-gateway-contract";
import {
	inspectPreviewTaskOverride,
	type PreviewTaskOverrideRead,
	removePreviewTaskOverride,
	writePreviewTaskOverride,
} from "../preview/preview-override-store";
import {
	assertPreviewProfileValid,
	getDefaultPreviewProfile,
	inspectPreviewProfile,
	mergePreviewProfileSave,
	normalizePreviewProfile,
	normalizePreviewTaskOverride,
	resolveEffectivePreviewProfile,
} from "../preview/preview-profile";
import {
	getPreviewRunnerStatus,
	getTaskPreviewService,
	type PreviewRunnerStatus,
	type PreviewServiceScope,
} from "../preview/preview-registry";
import type { TaskPreviewService } from "../preview/preview-service";
import { createPreviewSecretResolver, resolvePreviewSettings } from "../preview/preview-settings";

export interface PreviewApiDependencies {
	/** Overridable so a test can drive the lifecycle with an in-process runner. */
	getService: (scope: PreviewServiceScope) => TaskPreviewService;
	loadProjectProfile: (cwd: string) => Promise<RuntimePreviewProfile | null>;
	saveProjectProfile: (cwd: string, profile: RuntimePreviewProfileSave | null) => Promise<void>;
	/** Reports the stored bytes *as stored*: `ok: false` means "could not be shown". */
	readTaskOverride: (scope: PreviewServiceScope, taskId: string) => Promise<PreviewTaskOverrideRead>;
	writeTaskOverride: (
		scope: PreviewServiceScope,
		taskId: string,
		override: RuntimePreviewTaskOverride | null,
	) => Promise<void>;
	secretResolverConfigured: () => boolean;
	getRunnerStatus: () => Promise<PreviewRunnerStatus>;
	/** ER-02: the gateway bridge, resolved lazily (null when the deployment has none). */
	getGateway: () => PreviewGatewayBridge | null;
	warn: (message: string) => void;
}

export interface PreviewApi {
	getProjectProfile(scope: PreviewServiceScope): Promise<RuntimePreviewProfileGetResponse>;
	saveProjectProfile(
		scope: PreviewServiceScope,
		input: RuntimePreviewProfileSaveRequest,
	): Promise<RuntimePreviewProfileSaveResponse>;
	getTaskProfile(
		scope: PreviewServiceScope,
		input: RuntimePreviewEffectiveProfileRequest,
	): Promise<RuntimePreviewEffectiveProfileResponse>;
	/**
	 * ER-03: the stored override for one task, read on its own. A read: it never
	 * writes, launches, or reconciles anything. A task without an override is an
	 * ordinary `override: null` answer; a file that could not be read or cannot be
	 * recognized is `ok: false` with the reason, which the pane must not render as
	 * "no overrides".
	 */
	getTaskOverride(
		scope: PreviewServiceScope,
		input: RuntimePreviewTaskRequest,
	): Promise<RuntimePreviewTaskOverrideGetResponse>;
	saveTaskOverride(
		scope: PreviewServiceScope,
		input: RuntimePreviewTaskOverrideSaveRequest,
	): Promise<RuntimePreviewTaskOverrideSaveResponse>;
	getStatus(scope: PreviewServiceScope, input: RuntimePreviewTaskRequest): Promise<RuntimePreviewStatusResponse>;
	getLogs(scope: PreviewServiceScope, input: RuntimePreviewLogsRequest): Promise<RuntimePreviewLogsResponse>;
	start(scope: PreviewServiceScope, input: RuntimePreviewTaskRequest): Promise<RuntimePreviewActionResponse>;
	stop(scope: PreviewServiceScope, input: RuntimePreviewTaskRequest): Promise<RuntimePreviewActionResponse>;
	restart(scope: PreviewServiceScope, input: RuntimePreviewTaskRequest): Promise<RuntimePreviewActionResponse>;
	/**
	 * ER-05: the explicit data reset — the only preview mutation that can destroy anything, and the
	 * only lane allowed to remove retained service data. It refuses while a generation is live, and it
	 * removes only what the feature's own volume namespace names for this task.
	 */
	resetData(scope: PreviewServiceScope, input: RuntimePreviewTaskRequest): Promise<RuntimePreviewResetDataResponse>;
	/**
	 * ER-02: issue the single-use bootstrap grant for a ready generation. This is
	 * the fourth mutation and stays a separate procedure: no read, shortcut, or
	 * agent start reaches it, and it never starts or stops anything itself — with
	 * no live generation it refuses with a reason.
	 */
	openGateway(
		scope: PreviewServiceScope,
		input: RuntimePreviewGatewayOpenRequest,
		policy: PreviewGatewayAccessPolicy,
	): Promise<RuntimePreviewGatewayOpenResponse>;
}

export function createPreviewApi(deps: PreviewApiDependencies): PreviewApi {
	const saveProfile = async (
		scope: PreviewServiceScope,
		input: RuntimePreviewProfileSaveRequest,
	): Promise<RuntimePreviewProfileSaveResponse> => {
		const stored = await deps.loadProjectProfile(scope.workspacePath);
		if (input.profile === null) {
			try {
				await deps.saveProjectProfile(scope.workspacePath, null);
			} catch (error) {
				return {
					ok: false,
					profile: stored,
					issues: [],
					error: error instanceof Error ? error.message : String(error),
				};
			}
			return { ok: true, profile: null, issues: [] };
		}
		const merged = mergePreviewProfileSave(stored, input.profile);
		if (!merged) {
			return {
				ok: false,
				profile: stored,
				issues: [{ field: "profile", message: "the submitted profile is not readable." }],
			};
		}
		try {
			// The same validation the launch path runs, so nothing storable here can
			// be refused later for a reason the save could have caught.
			assertPreviewProfileValid(merged, {
				allowImage: true,
				secretResolverAvailable: deps.secretResolverConfigured(),
			});
		} catch (error) {
			const issues =
				error && typeof error === "object" && "issues" in error
					? (error as { issues: RuntimePreviewIssue[] }).issues
					: [];
			return {
				ok: false,
				profile: stored,
				issues: issues.length > 0 ? issues : [{ field: "profile", message: String(error) }],
			};
		}
		try {
			await deps.saveProjectProfile(scope.workspacePath, merged);
		} catch (error) {
			return {
				ok: false,
				profile: stored,
				issues: [],
				error: error instanceof Error ? error.message : String(error),
			};
		}
		const check = inspectPreviewProfile(merged, {
			allowImage: true,
			secretResolverAvailable: deps.secretResolverConfigured(),
		});
		return { ok: true, profile: merged, issues: check.issues };
	};

	return {
		async getProjectProfile(scope) {
			const stored = await deps.loadProjectProfile(scope.workspacePath);
			const normalized = stored ? normalizePreviewProfile(stored) : null;
			const issues = normalized
				? inspectPreviewProfile(normalized, {
						allowImage: true,
						secretResolverAvailable: deps.secretResolverConfigured(),
					}).issues
				: [];
			return {
				ok: true,
				profile: normalized,
				defaults: getDefaultPreviewProfile(),
				issues: [...issues, ...(await disabledIssues(deps))],
			};
		},

		async saveProjectProfile(scope, input) {
			return await saveProfile(scope, input);
		},

		async getTaskProfile(scope, input) {
			// `ok` describes **the read**, not whether a profile exists. A project that never
			// configured a preview and a task with no override is *absent* — `profile: null`
			// with no issues — which is the ordinary state of every old project, so reporting it
			// as a failed read put a red "could not be read" notice on every task in them.
			// `ok: false` is reserved for a read that genuinely did not happen.
			try {
				// Resolving the service is part of the read: a scope whose service cannot be
				// built is a failed read, not a project with nothing configured.
				const service = deps.getService(scope);
				const effective = await service.getEffectiveProfile(input.taskId);
				return {
					ok: true,
					taskId: input.taskId,
					profile: effective.profile,
					issues: effective.issues,
					secretResolverConfigured: effective.secretResolverConfigured,
				};
			} catch (error) {
				return {
					ok: false,
					taskId: input.taskId,
					profile: null,
					issues: [],
					secretResolverConfigured: false,
					error: error instanceof Error ? error.message : String(error),
				};
			}
		},

		async getTaskOverride(scope, input) {
			const taskId = input.taskId.trim();
			const read = await deps.readTaskOverride(scope, taskId);
			// Reported, not guessed: the pane must not draw the stored override as empty
			// when the read is what failed, or a reset control would appear to have worked
			// when nothing was read at all.
			return read.ok
				? { ok: true, taskId, override: read.override }
				: { ok: false, taskId, override: null, error: read.error };
		},

		async saveTaskOverride(scope, input) {
			const taskId = input.taskId.trim();
			let override: RuntimePreviewTaskOverride | null = null;
			if (input.override !== null) {
				override = normalizePreviewTaskOverride(input.override);
				if (override === null) {
					return {
						ok: false,
						taskId,
						override: null,
						effective: null,
						issues: [{ field: "override", message: "the submitted override is not readable." }],
						staleProfile: false,
					};
				}
				const stored = await deps.loadProjectProfile(scope.workspacePath);
				const previewIssues = validateOverrideAgainstProject(stored, override, deps.secretResolverConfigured());
				if (previewIssues.length > 0) {
					// Nothing was written, so the stored value is reported as-is. If even
					// that read failed there is nothing honest to echo back; the pane
					// re-reads the override after every action and reports the failure
					// there, so this response stays `null` rather than guessing.
					const stored = await deps.readTaskOverride(scope, taskId);
					return {
						ok: false,
						taskId,
						override: stored.ok ? stored.override : null,
						effective: null,
						issues: previewIssues,
						staleProfile: false,
					};
				}
			}
			await deps.writeTaskOverride(scope, taskId, override);
			const service = deps.getService(scope);
			const effective = await service.getEffectiveProfile(taskId);
			const status = await service.getStatus(taskId, { refresh: true });
			// The write landed, so this is not a refusal even when the merged profile is not
			// usable (which needs the project side to have moved since the pre-write check):
			// answering `ok: false` here would tell the operator that nothing was stored when
			// something was, and the issues below already say what to fix.
			return {
				ok: true,
				taskId,
				override,
				effective: effective.profile,
				issues: effective.issues,
				staleProfile: status.staleProfile,
			};
		},

		async getStatus(scope, input) {
			return await deps.getService(scope).getStatus(input.taskId);
		},

		async getLogs(scope, input) {
			return deps.getService(scope).getRecentLogs(input.taskId, input.limit);
		},

		async start(scope, input) {
			return await deps.getService(scope).start(input.taskId);
		},

		async stop(scope, input) {
			return await deps.getService(scope).stop(input.taskId);
		},

		async restart(scope, input) {
			return await deps.getService(scope).restart(input.taskId);
		},

		async resetData(scope, input) {
			return await deps.getService(scope).resetTaskData(input.taskId);
		},

		async openGateway(scope, input, policy) {
			const gateway = deps.getGateway();
			if (!gateway || !gateway.enabled) {
				return {
					ok: false,
					url: null,
					bootstrapUrl: null,
					grant: null,
					expiresAt: null,
					reason: gateway?.disabledReason ?? "no preview gateway is configured on this runtime.",
				};
			}
			return await gateway.requestAccess({ workspaceId: scope.workspaceId, taskId: input.taskId, policy });
		},
	};
}

/** An override is validated as the profile it produces, so image/limit edits are refused. */
function validateOverrideAgainstProject(
	stored: RuntimePreviewProfile | null,
	override: RuntimePreviewTaskOverride,
	secretResolverAvailable: boolean,
): RuntimePreviewIssue[] {
	const { issues } = resolveEffectivePreviewProfile(stored, override, {
		allowImage: true,
		secretResolverAvailable,
	});
	return issues;
}

async function disabledIssues(deps: PreviewApiDependencies): Promise<RuntimePreviewIssue[]> {
	const status = await deps.getRunnerStatus();
	if (status.enabled) {
		return [];
	}
	return [{ field: "runner", message: status.disabledReason ?? "no preview runner is configured on this host." }];
}

/** Real dependencies, wired once in the composition root. */
export function createPreviewApiDependencies(warn: (message: string) => void): PreviewApiDependencies {
	return {
		getService: getTaskPreviewService,
		loadProjectProfile: async (cwd) => await readProjectRuntimePreviewProfile(cwd),
		saveProjectProfile: async (cwd, profile) => {
			await updateRuntimeConfig(cwd, { previewProfile: profile });
		},
		readTaskOverride: async (scope, taskId) => await inspectPreviewTaskOverride(scope.workspaceId, taskId),
		writeTaskOverride: async (scope, taskId, override) => {
			if (override === null) {
				await removePreviewTaskOverride(scope.workspaceId, taskId);
				return;
			}
			await writePreviewTaskOverride(scope.workspaceId, taskId, override);
		},
		secretResolverConfigured: () => createPreviewSecretResolver(resolvePreviewSettings()) !== null,
		getRunnerStatus: getPreviewRunnerStatus,
		getGateway: getPreviewGatewayBridge,
		warn,
	};
}
