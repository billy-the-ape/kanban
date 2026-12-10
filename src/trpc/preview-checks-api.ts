// ER-07: the typed runtime boundary for agent preview checks.
//
// This is the agent-facing surface (reached through the Kanban CLI with the
// internal token, never by a board page): one task-scoped mutation that starts
// a bounded check, plus two reads for the durable evidence. Everything here is
// a refusal before any side effect:
//
// - the action is off until an operator enables it and opts agent adapters in;
// - the request must belong to the task's *active writer session* (the AA-S1
//   launch attempt token rejects a superseded child or plugin);
// - a stopped preview answers exactly "Start environment in Preview" and
//   nothing is launched, granted, spawned, or recorded.

import type {
	RuntimeAgentId,
	RuntimePreviewCheckFollowHint,
	RuntimePreviewCheckGetRequest,
	RuntimePreviewCheckGetResponse,
	RuntimePreviewCheckListResponse,
	RuntimePreviewCheckRequest,
	RuntimePreviewCheckResponse,
} from "../core/api-contract";
import {
	getPreviewCheckSuite,
	PREVIEW_CHECK_STOPPED_MESSAGE,
	PREVIEW_CHECK_SUITES,
	resolvePreviewCheckPolicy,
	validatePreviewCheckInteractions,
} from "../preview/preview-check-policy";
import { type PreviewCheckRunInput, runPreviewCheck } from "../preview/preview-check-runner";
import { getPreviewCheckDir, listPreviewCheckRecords, readPreviewCheckRecord } from "../preview/preview-check-store";
import { resolvePreviewFollowRepoRoot } from "../preview/preview-follow";
import { getPreviewGatewayBridge } from "../preview/preview-gateway-contract";
import type { PreviewServiceScope } from "../preview/preview-registry";
import { findPreviewMappingForHint, readPreviewRouteMappings } from "../preview/preview-route-mappings";
import type { TaskPreviewService } from "../preview/preview-service";

/** Reads are bounded to the retention window the runner keeps (plus margin). */
const PREVIEW_CHECK_LIST_LIMIT = 10;

/**
 * What the runtime knows about the session that owns a task right now. The
 * writer identity is resolved by the composition root (terminal manager and
 * native Cline session service), never by this module.
 */
export interface PreviewCheckWriterIdentity {
	agentId: string | null;
	/** AA-S1 launch attempt token, when the session carries one. */
	launchAttemptId: string | null;
	active: boolean;
}

export interface PreviewChecksApiDependencies {
	getPreviewService: (scope: PreviewServiceScope) => TaskPreviewService;
	resolveTaskWriter: (scope: PreviewServiceScope, taskId: string) => Promise<PreviewCheckWriterIdentity | null>;
	/** Seam for tests; defaults to the real runner. */
	runCheck?: (input: PreviewCheckRunInput) => Promise<RuntimePreviewCheckResponse>;
	warn: (message: string) => void;
}

export interface PreviewChecksApi {
	requestCheck(scope: PreviewServiceScope, input: RuntimePreviewCheckRequest): Promise<RuntimePreviewCheckResponse>;
	getCheck(scope: PreviewServiceScope, input: RuntimePreviewCheckGetRequest): Promise<RuntimePreviewCheckGetResponse>;
	listChecks(scope: PreviewServiceScope, input: { taskId: string }): Promise<RuntimePreviewCheckListResponse>;
}

function refusal(message: string): RuntimePreviewCheckResponse {
	return { ok: false, message, result: null };
}

export function createPreviewChecksApi(deps: PreviewChecksApiDependencies): PreviewChecksApi {
	const runCheck =
		deps.runCheck ??
		((input: PreviewCheckRunInput) =>
			runPreviewCheck(
				{
					getGateway: getPreviewGatewayBridge,
					warn: deps.warn,
				},
				input,
			));

	return {
		async requestCheck(scope, input) {
			const policy = resolvePreviewCheckPolicy();
			if (!policy.enabled) {
				return refusal("Agent preview checks are disabled: set KANBAN_PREVIEW_CHECKS_ENABLED to allow them.");
			}

			// Suite and interactions are mutually exclusive, and both are bounded.
			if (input.suite !== undefined && input.interactions !== undefined) {
				return refusal("A check request carries either a suite or interactions, not both.");
			}
			if (input.suite === undefined && input.interactions === undefined) {
				return refusal("A check request needs either an approved suite or at least one interaction.");
			}
			let suiteId: string | undefined;
			let interactions: RuntimePreviewCheckRequest["interactions"];
			if (input.suite !== undefined) {
				if (getPreviewCheckSuite(input.suite) === null) {
					return refusal(
						`Unknown check suite "${input.suite}". Approved suites: ${Object.keys(PREVIEW_CHECK_SUITES).join(", ")}.`,
					);
				}
				suiteId = input.suite;
			} else {
				const validated = validatePreviewCheckInteractions(input.interactions);
				if (!validated.ok) {
					return refusal(validated.message);
				}
				interactions = validated.interactions;
			}

			// Writer identity first: an unbound request never learns preview state.
			const writer = await deps.resolveTaskWriter(scope, input.taskId);
			if (writer === null) {
				return refusal(
					"No writer session is recorded for this task; preview checks run from a Kanban task agent session.",
				);
			}
			if (!writer.active) {
				return refusal(
					"The task has no active writer session; preview checks run from a running Kanban task agent.",
				);
			}
			if (
				input.attemptId !== undefined &&
				writer.launchAttemptId !== null &&
				input.attemptId !== writer.launchAttemptId
			) {
				return refusal("The check request carries a stale launch attempt token for this task.");
			}
			if (input.attemptId === undefined && writer.launchAttemptId !== null) {
				return refusal("The check request is missing the launch attempt token from its agent environment.");
			}
			if (policy.agents.length === 0) {
				return refusal(
					"Preview checks are not enabled for any agent adapter: set KANBAN_PREVIEW_CHECK_AGENTS to opt one in.",
				);
			}
			if (writer.agentId === null || !policy.agents.includes(writer.agentId as RuntimeAgentId)) {
				return refusal(
					"Preview checks are not enabled for this task's agent adapter; add it to KANBAN_PREVIEW_CHECK_AGENTS.",
				);
			}

			// ER-08: an agent-declared follow hint is validated against the project's
			// declared route mappings before it can ride along with a check. The hint
			// names a declared mapping by route **or** id, and it must resolve to exactly
			// one entry; anything else is a refusal, never a navigation later. (The entry's
			// own route was already shape-validated when the mappings were read.)
			let followHint: RuntimePreviewCheckFollowHint | undefined;
			if (input.followHint !== undefined) {
				const repoRoot = await resolvePreviewFollowRepoRoot({
					workspacePath: scope.workspacePath,
					taskId: input.taskId,
				});
				const mappingsRead = await readPreviewRouteMappings(repoRoot);
				if (mappingsRead.mappings === null) {
					return refusal(
						mappingsRead.issues.length > 0
							? `The check's follow hint cannot be validated: the project's preview route mappings could not be used (${mappingsRead.issues.map((issue) => issue.message).join("; ")}).`
							: "The check's follow hint cannot be validated: this project declares no preview route mappings (.cline/kanban/preview-routes.json).",
					);
				}
				const entry = findPreviewMappingForHint(mappingsRead.mappings, input.followHint);
				if (entry === null) {
					return refusal(
						`The check's follow hint ("${input.followHint.route}") does not name a declared preview route mapping (by route or id).`,
					);
				}
				followHint = { ...input.followHint };
			}

			const service = deps.getPreviewService(scope);
			const status = await service.getStatus(input.taskId, { refresh: true });
			if (status.state !== "ready") {
				if (status.state === "starting" || status.state === "stopping") {
					return refusal("The preview environment is still starting; request a check once it is ready.");
				}
				// The exact operator-facing message for a stopped (or never started)
				// preview — and, unlike every other branch, nothing was launched.
				return refusal(PREVIEW_CHECK_STOPPED_MESSAGE);
			}
			if (status.gatewayUrl === null || status.generationId === null) {
				return refusal(
					status.gatewayError ?? "The ready preview has no gateway origin, so it cannot be checked in a browser.",
				);
			}

			return await runCheck({
				scope,
				taskId: input.taskId,
				generationId: status.generationId,
				...(suiteId !== undefined ? { suite: suiteId } : {}),
				...(interactions !== undefined ? { interactions } : {}),
				...(followHint !== undefined ? { followHint } : {}),
				...(input.attemptId !== undefined ? { attemptId: input.attemptId } : {}),
			});
		},

		async getCheck(scope, input) {
			void scope;
			if (input.checkId !== undefined) {
				if (getPreviewCheckDir(input.taskId, input.checkId) === null) {
					return { ok: false, message: "Unknown check id.", result: null };
				}
				const result = await readPreviewCheckRecord(input.taskId, input.checkId);
				if (result === null) {
					return { ok: false, message: "No check record was stored for that id.", result: null };
				}
				return { ok: true, message: null, result };
			}
			const records = await listPreviewCheckRecords(input.taskId, 1);
			return { ok: true, message: null, result: records[0] ?? null };
		},

		async listChecks(scope, input) {
			void scope;
			try {
				const results = await listPreviewCheckRecords(input.taskId, PREVIEW_CHECK_LIST_LIMIT);
				return { ok: true, message: null, results };
			} catch (error) {
				deps.warn(`preview check list failed for task ${input.taskId}: ${String(error)}`);
				return { ok: false, message: "The stored check records could not be read.", results: [] };
			}
		},
	};
}
