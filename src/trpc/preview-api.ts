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
	RuntimePreviewFollowStatusResponse,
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
	RuntimePreviewShareCreateRequest,
	RuntimePreviewShareCreateResponse,
	RuntimePreviewShareListResponse,
	RuntimePreviewSharePolicyResponse,
	RuntimePreviewShareRevokeRequest,
	RuntimePreviewShareRevokeResponse,
	RuntimePreviewStatusResponse,
	RuntimePreviewTaskOverride,
	RuntimePreviewTaskOverrideGetResponse,
	RuntimePreviewTaskOverrideSaveRequest,
	RuntimePreviewTaskOverrideSaveResponse,
	RuntimePreviewTaskRequest,
} from "../core/api-contract";
import { getPreviewFollowStatus } from "../preview/preview-follow";
import {
	getPreviewGatewayBridge,
	getPreviewShareBridge,
	type PreviewGatewayAccessPolicy,
	type PreviewGatewayBridge,
	type PreviewShareBridge,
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
	/** ER-06: the share bridge, resolved lazily (null when the gateway has none). */
	getShareBridge: () => PreviewShareBridge | null;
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
	/**
	 * ER-08: the pane's read of one task's follow state — the latest completed
	 * turn's publication (a resolved target, or a `note` saying why there is
	 * none). A cheap read: it never starts, stops, or prepares anything, and it
	 * only re-binds a retained publication to a generation the operator
	 * explicitly brought up.
	 */
	getTaskFollowStatus(
		scope: PreviewServiceScope,
		input: RuntimePreviewTaskRequest,
	): Promise<RuntimePreviewFollowStatusResponse>;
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
	/**
	 * ER-06: what this workspace may share right now — a read, like every other
	 * procedure here. Null audiences when sharing is off; the reason says which.
	 */
	getSharePolicy(scope: PreviewServiceScope): Promise<RuntimePreviewSharePolicyResponse>;
	/**
	 * ER-06: publish one ready generation to a configured audience. The WAN gate
	 * reads the *project* profile here (overrides never carry the approval), and
	 * the gateway re-checks eligibility, audience, lifetime, and generation.
	 */
	shareEnvironment(
		scope: PreviewServiceScope,
		input: RuntimePreviewShareCreateRequest,
	): Promise<RuntimePreviewShareCreateResponse>;
	/** ER-06: the task's share grants, so the pane can show and revoke them. */
	listEnvironmentShares(
		scope: PreviewServiceScope,
		input: RuntimePreviewTaskRequest,
	): Promise<RuntimePreviewShareListResponse>;
	/** ER-06: revoke one grant; ends its sessions and closes its live tunnels. */
	revokeEnvironmentShare(
		scope: PreviewServiceScope,
		input: RuntimePreviewShareRevokeRequest,
	): Promise<RuntimePreviewShareRevokeResponse>;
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

		async getTaskFollowStatus(scope, input): Promise<RuntimePreviewFollowStatusResponse> {
			try {
				const status = await getPreviewFollowStatus(scope, input.taskId);
				return {
					ok: true,
					taskId: status.taskId,
					state: status.state,
					generationId: status.generationId,
					publication: status.publication,
				};
			} catch (error) {
				// A follow read failure is reported, never rendered as "no target":
				// absence of a publication and a failed read are different answers.
				deps.warn(`[preview-follow] status read failed for ${input.taskId}: ${String(error)}`);
				return {
					ok: false,
					taskId: input.taskId,
					state: "absent",
					generationId: null,
					publication: null,
					error: "The preview follow state could not be read.",
				};
			}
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

		async getSharePolicy(scope) {
			const share = deps.getShareBridge();
			if (!share || !share.shareEnabled) {
				return {
					ok: true,
					enabled: false,
					reason: share?.shareDisabledReason() ?? "no preview gateway is configured on this runtime.",
					audiences: [],
					maxGrantLifetimeMs: null,
				};
			}
			const eligible = share.isProjectShareEligible(scope.workspaceId, scope.workspacePath);
			const summary = share.sharePolicySummary();
			return {
				ok: true,
				enabled: eligible,
				reason: eligible
					? null
					: "this project is not on the network-sharing allowlist configured by the deployment administrator.",
				audiences: summary.audiences.map((audience) => ({
					id: audience.id,
					label: audience.label,
					network: audience.network as RuntimePreviewSharePolicyResponse["audiences"][number]["network"],
				})),
				maxGrantLifetimeMs: summary.maxGrantLifetimeMs,
			};
		},

		async shareEnvironment(scope, input) {
			const share = deps.getShareBridge();
			if (!share || !share.shareEnabled) {
				return {
					ok: false,
					taskId: input.taskId,
					shareId: null,
					url: null,
					expiresAt: null,
					reason: share?.shareDisabledReason() ?? "no preview gateway is configured on this runtime.",
				};
			}
			// The WAN gate: an internet-facing audience is only opened for a profile
			// the operator explicitly approved as share-safe. The approval lives on
			// the project profile (a task override can never widen it), so this is
			// the one place the share path reads project configuration.
			const audienceNetwork = share.sharePolicySummary().audiences.find((a) => a.id === input.audienceId)?.network;
			let wanProfileApproved = false;
			if (audienceNetwork === "wan") {
				try {
					const stored = await deps.loadProjectProfile(scope.workspacePath);
					wanProfileApproved = normalizePreviewProfile(stored)?.shareSafeForWan === true;
				} catch (error) {
					return {
						ok: false,
						taskId: input.taskId,
						shareId: null,
						url: null,
						expiresAt: null,
						reason: `the project preview profile could not be read, so WAN sharing cannot be approved (${
							error instanceof Error ? error.message : String(error)
						}).`,
					};
				}
			}
			const created = await share.createShareGrant({
				workspaceId: scope.workspaceId,
				workspacePath: scope.workspacePath,
				taskId: input.taskId,
				audienceId: input.audienceId,
				lifetimeMs: input.lifetimeMs,
				wanProfileApproved,
			});
			if (!created.ok) {
				return {
					ok: false,
					taskId: input.taskId,
					shareId: null,
					url: null,
					expiresAt: null,
					reason: created.reason,
				};
			}
			return {
				ok: true,
				taskId: input.taskId,
				shareId: created.shareId,
				url: created.url,
				expiresAt: created.expiresAt,
				reason: null,
			};
		},

		async listEnvironmentShares(scope, input) {
			const share = deps.getShareBridge();
			if (!share || !share.shareEnabled) {
				return {
					ok: true,
					taskId: input.taskId,
					grants: [],
					reason: share?.shareDisabledReason() ?? null,
				};
			}
			return {
				ok: true,
				taskId: input.taskId,
				grants: share.listShareGrants(scope.workspaceId, input.taskId),
				reason: null,
			};
		},

		async revokeEnvironmentShare(scope, input) {
			const share = deps.getShareBridge();
			if (!share || !share.shareEnabled) {
				return {
					ok: false,
					taskId: input.taskId,
					shareId: input.shareId,
					revoked: false,
					reason: share?.shareDisabledReason() ?? "no preview gateway is configured on this runtime.",
				};
			}
			const outcome = share.revokeShareGrant(scope.workspaceId, input.taskId, input.shareId);
			return {
				ok: outcome.revoked || outcome.reason === "that share was already revoked.",
				taskId: input.taskId,
				shareId: input.shareId,
				revoked: outcome.revoked,
				reason: outcome.reason,
			};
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
		getShareBridge: getPreviewShareBridge,
		warn,
	};
}
