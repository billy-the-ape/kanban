// Defines the typed TRPC boundary between the browser and the local runtime.
// Keep request and response contracts plus workspace-scoped procedures here,
// and delegate domain behavior to runtime-api.ts and lower-level services.
import type { inferRouterInputs, inferRouterOutputs } from "@trpc/server";
import { initTRPC, TRPCError } from "@trpc/server";
import { z } from "zod";

import type {
	AutoMergeCheckCandidatesRequest,
	AutoMergeCheckCandidatesResponse,
	AutoMergePolicyGetRequest,
	AutoMergePolicyGetResponse,
	AutoMergePolicyUpdateRequest,
	AutoMergePolicyUpdateResponse,
	RuntimeAutoReviewResetEpisodeRequest,
	RuntimeAutoReviewResetEpisodeResponse,
	RuntimeBlockedTaskCleanupsResponse,
	RuntimeClineAccountBalanceResponse,
	RuntimeClineAccountOrganizationsResponse,
	RuntimeClineAccountProfileResponse,
	RuntimeClineAccountSwitchRequest,
	RuntimeClineAccountSwitchResponse,
	RuntimeClineAddProviderRequest,
	RuntimeClineAddProviderResponse,
	RuntimeClineDeviceAuthCompleteRequest,
	RuntimeClineDeviceAuthCompleteResponse,
	RuntimeClineDeviceAuthStartResponse,
	RuntimeClineKanbanAccessResponse,
	RuntimeClineMcpAuthStatusResponse,
	RuntimeClineMcpOAuthRequest,
	RuntimeClineMcpOAuthResponse,
	RuntimeClineMcpSettingsResponse,
	RuntimeClineMcpSettingsSaveRequest,
	RuntimeClineMcpSettingsSaveResponse,
	RuntimeClineOauthLoginRequest,
	RuntimeClineOauthLoginResponse,
	RuntimeClineProviderCatalogResponse,
	RuntimeClineProviderModelsRequest,
	RuntimeClineProviderModelsResponse,
	RuntimeClineProviderSettingsSaveRequest,
	RuntimeClineProviderSettingsSaveResponse,
	RuntimeClineUpdateProviderRequest,
	RuntimeClineUpdateProviderResponse,
	RuntimeCommandRunRequest,
	RuntimeCommandRunResponse,
	RuntimeConfigResponse,
	RuntimeConfigSaveRequest,
	RuntimeDebugResetAllStateResponse,
	RuntimeDirectoryListRequest,
	RuntimeDirectoryListResponse,
	RuntimeFeaturebaseTokenResponse,
	RuntimeGitCheckoutRequest,
	RuntimeGitCheckoutResponse,
	RuntimeGitCommitDiffRequest,
	RuntimeGitCommitDiffResponse,
	RuntimeGitDiscardResponse,
	RuntimeGitLogRequest,
	RuntimeGitLogResponse,
	RuntimeGitRefsResponse,
	RuntimeGitSummaryResponse,
	RuntimeGitSyncAction,
	RuntimeGitSyncResponse,
	RuntimeHookIngestRequest,
	RuntimeHookIngestResponse,
	RuntimeOpenFileRequest,
	RuntimeOpenFileResponse,
	RuntimePrAuthorizedSnapshotRequest,
	RuntimePrAuthorizedSnapshotResponse,
	RuntimePrCommentDispatchUpdateRequest,
	RuntimePrConflictRecheckRequest,
	RuntimePrConflictRecheckResponse,
	RuntimePrConflictRepairRequest,
	RuntimePrConflictRepairResponse,
	RuntimePrOperationReleaseRequest,
	RuntimePrOperationReservationRequest,
	RuntimePrOperationReservationResponse,
	RuntimePrOperationValidateRequest,
	RuntimeProjectAddRequest,
	RuntimeProjectAddResponse,
	RuntimeProjectDirectoryPickerResponse,
	RuntimeProjectRemoveRequest,
	RuntimeProjectRemoveResponse,
	RuntimeProjectsResponse,
	RuntimeProjectTasksResponse,
	RuntimePrRecordMutationResponse,
	RuntimePrRepairOwnerResponse,
	RuntimePrRepairOwnerSelectRequest,
	RuntimePrRepairOwnerTransferRequest,
	RuntimePrSnapshotRefreshRequest,
	RuntimePrSnapshotRefreshResponse,
	RuntimePrSubscriptionRequest,
	RuntimePrSubscriptionResponse,
	RuntimeRunUpdateResponse,
	RuntimeShellSessionStartRequest,
	RuntimeShellSessionStartResponse,
	RuntimeSlashCommandsResponse,
	RuntimeTaskAutomationPrSelectRequest,
	RuntimeTaskAutomationPrSelectResponse,
	RuntimeTaskChatAbortRequest,
	RuntimeTaskChatAbortResponse,
	RuntimeTaskChatCancelRequest,
	RuntimeTaskChatCancelResponse,
	RuntimeTaskChatClearRequest,
	RuntimeTaskChatClearResponse,
	RuntimeTaskChatMessagesRequest,
	RuntimeTaskChatMessagesResponse,
	RuntimeTaskChatReloadRequest,
	RuntimeTaskChatReloadResponse,
	RuntimeTaskChatSendRequest,
	RuntimeTaskChatSendResponse,
	RuntimeTaskCompleteRequest,
	RuntimeTaskCompleteResponse,
	RuntimeTaskCreateAndStartRequest,
	RuntimeTaskCreateAndStartResponse,
	RuntimeTaskCreateRequest,
	RuntimeTaskCreateResponse,
	RuntimeTaskDeleteRequest,
	RuntimeTaskDeleteResponse,
	RuntimeTaskDeliveryInfoRequest,
	RuntimeTaskDeliveryInfoResponse,
	RuntimeTaskDeliveryStartRequest,
	RuntimeTaskDeliveryStartResponse,
	RuntimeTaskDiagnosticsActionRequest,
	RuntimeTaskDiagnosticsActionResponse,
	RuntimeTaskDiagnosticsRequest,
	RuntimeTaskDiagnosticsResponse,
	RuntimeTaskDiscardRequest,
	RuntimeTaskDiscardResponse,
	RuntimeTaskDispatchReconcileResponse,
	RuntimeTaskDispatchRunResponse,
	RuntimeTaskDispatchStatusResponse,
	RuntimeTaskGitActionPromptReleaseRequest,
	RuntimeTaskGitActionPromptReleaseResponse,
	RuntimeTaskGitActionPromptRequest,
	RuntimeTaskGitActionPromptResponse,
	RuntimeTaskInitialStartStatusRequest,
	RuntimeTaskInitialStartStatusResponse,
	RuntimeTaskLaunchRecoveryRequest,
	RuntimeTaskLaunchRecoveryResponse,
	RuntimeTaskLinkDependencyRequest,
	RuntimeTaskLinkDependencyResponse,
	RuntimeTaskMergeBindingUpdateRequest,
	RuntimeTaskPauseRequest,
	RuntimeTaskPauseResponse,
	RuntimeTaskPhasesRequest,
	RuntimeTaskPhasesResponse,
	RuntimeTaskPrAutomationSettingsRequest,
	RuntimeTaskPrAutomationSettingsResponse,
	RuntimeTaskPrCommentResumeRequest,
	RuntimeTaskPrCommentResumeResponse,
	RuntimeTaskPreservationInfoResponse,
	RuntimeTaskPreservationRequest,
	RuntimeTaskPrSettingsRequest,
	RuntimeTaskPrSettingsResponse,
	RuntimeTaskPrTrackingResumeRequest,
	RuntimeTaskPrTrackingResumeResponse,
	RuntimeTaskPrTrackingStateRequest,
	RuntimeTaskPrTrackingStateResponse,
	RuntimeTaskPullRequestLinkedRefreshRequest,
	RuntimeTaskPullRequestLinkRequest,
	RuntimeTaskPullRequestLinkResponse,
	RuntimeTaskPullRequestPrimaryRequest,
	RuntimeTaskPullRequestRefreshResponse,
	RuntimeTaskPullRequestSingleRefreshRequest,
	RuntimeTaskPullRequestsRefreshRequest,
	RuntimeTaskPullRequestsRefreshResponse,
	RuntimeTaskQualitySummaryRequest,
	RuntimeTaskQualitySummaryResponse,
	RuntimeTaskResumeRequest,
	RuntimeTaskResumeResponse,
	RuntimeTaskReturnToBacklogRequest,
	RuntimeTaskReturnToBacklogResponse,
	RuntimeTaskReviewInfoRequest,
	RuntimeTaskReviewInfoResponse,
	RuntimeTaskReviewStartRequest,
	RuntimeTaskReviewStartResponse,
	RuntimeTaskSessionInputRequest,
	RuntimeTaskSessionInputResponse,
	RuntimeTaskSessionStartRequest,
	RuntimeTaskSessionStartResponse,
	RuntimeTaskSessionStopRequest,
	RuntimeTaskSessionStopResponse,
	RuntimeTaskStartRequest,
	RuntimeTaskStartResponse,
	RuntimeTaskTrackingStateRequest,
	RuntimeTaskTrackingStateResponse,
	RuntimeTaskTranscriptRequest,
	RuntimeTaskTranscriptResponse,
	RuntimeTaskUnlinkDependencyRequest,
	RuntimeTaskUnlinkDependencyResponse,
	RuntimeTaskUpdateRequest,
	RuntimeTaskUpdateResponse,
	RuntimeTaskWorkspaceInfoRequest,
	RuntimeTaskWorkspaceInfoResponse,
	RuntimeTaskWorkspaceMaintenanceReport,
	RuntimeTaskWorktreeRecoverResponse,
	RuntimeUpdateStatusResponse,
	RuntimeWorkspaceChangesRequest,
	RuntimeWorkspaceChangesResponse,
	RuntimeWorkspaceFileSearchRequest,
	RuntimeWorkspaceFileSearchResponse,
	RuntimeWorkspaceStateNotifyResponse,
	RuntimeWorkspaceStateResponse,
	RuntimeWorkspaceStateSaveRequest,
	RuntimeWorktreeDeleteRequest,
	RuntimeWorktreeDeleteResponse,
	RuntimeWorktreeEnsureRequest,
	RuntimeWorktreeEnsureResponse,
} from "../core/api-contract";
import {
	autoMergeCheckCandidatesRequestSchema,
	autoMergeCheckCandidatesResponseSchema,
	autoMergePolicyGetRequestSchema,
	autoMergePolicyGetResponseSchema,
	autoMergePolicyUpdateRequestSchema,
	autoMergePolicyUpdateResponseSchema,
	runtimeAutoReviewResetEpisodeRequestSchema,
	runtimeAutoReviewResetEpisodeResponseSchema,
	runtimeBlockedTaskCleanupsResponseSchema,
	runtimeClineAccountBalanceResponseSchema,
	runtimeClineAccountOrganizationsResponseSchema,
	runtimeClineAccountProfileResponseSchema,
	runtimeClineAccountSwitchRequestSchema,
	runtimeClineAccountSwitchResponseSchema,
	runtimeClineAddProviderRequestSchema,
	runtimeClineAddProviderResponseSchema,
	runtimeClineDeviceAuthCompleteRequestSchema,
	runtimeClineDeviceAuthCompleteResponseSchema,
	runtimeClineDeviceAuthStartResponseSchema,
	runtimeClineKanbanAccessResponseSchema,
	runtimeClineMcpAuthStatusResponseSchema,
	runtimeClineMcpOAuthRequestSchema,
	runtimeClineMcpOAuthResponseSchema,
	runtimeClineMcpSettingsResponseSchema,
	runtimeClineMcpSettingsSaveRequestSchema,
	runtimeClineMcpSettingsSaveResponseSchema,
	runtimeClineOauthLoginRequestSchema,
	runtimeClineOauthLoginResponseSchema,
	runtimeClineProviderCatalogResponseSchema,
	runtimeClineProviderModelsRequestSchema,
	runtimeClineProviderModelsResponseSchema,
	runtimeClineProviderSettingsSaveRequestSchema,
	runtimeClineProviderSettingsSaveResponseSchema,
	runtimeClineUpdateProviderRequestSchema,
	runtimeClineUpdateProviderResponseSchema,
	runtimeCommandRunRequestSchema,
	runtimeCommandRunResponseSchema,
	runtimeConfigResponseSchema,
	runtimeConfigSaveRequestSchema,
	runtimeDebugResetAllStateResponseSchema,
	runtimeDirectoryListRequestSchema,
	runtimeDirectoryListResponseSchema,
	runtimeFeaturebaseTokenResponseSchema,
	runtimeGitCheckoutRequestSchema,
	runtimeGitCheckoutResponseSchema,
	runtimeGitCommitDiffRequestSchema,
	runtimeGitCommitDiffResponseSchema,
	runtimeGitDiscardResponseSchema,
	runtimeGitLogRequestSchema,
	runtimeGitLogResponseSchema,
	runtimeGitRefsResponseSchema,
	runtimeGitSummaryResponseSchema,
	runtimeGitSyncActionSchema,
	runtimeGitSyncResponseSchema,
	runtimeHookIngestRequestSchema,
	runtimeHookIngestResponseSchema,
	runtimeOpenFileRequestSchema,
	runtimeOpenFileResponseSchema,
	runtimePrAuthorizedSnapshotRequestSchema,
	runtimePrAuthorizedSnapshotResponseSchema,
	runtimePrCommentDispatchUpdateRequestSchema,
	runtimePrConflictRecheckRequestSchema,
	runtimePrConflictRecheckResponseSchema,
	runtimePrConflictRepairRequestSchema,
	runtimePrConflictRepairResponseSchema,
	runtimePreviewActionResponseSchema,
	runtimePreviewCheckGetRequestSchema,
	runtimePreviewCheckGetResponseSchema,
	runtimePreviewCheckListResponseSchema,
	runtimePreviewCheckRequestSchema,
	runtimePreviewCheckResponseSchema,
	runtimePreviewEffectiveProfileRequestSchema,
	runtimePreviewEffectiveProfileResponseSchema,
	runtimePreviewFollowStatusResponseSchema,
	runtimePreviewGatewayOpenRequestSchema,
	runtimePreviewGatewayOpenResponseSchema,
	runtimePreviewLogsRequestSchema,
	runtimePreviewLogsResponseSchema,
	runtimePreviewProfileGetResponseSchema,
	runtimePreviewProfileSaveRequestSchema,
	runtimePreviewProfileSaveResponseSchema,
	runtimePreviewResetDataResponseSchema,
	runtimePreviewShareCreateRequestSchema,
	runtimePreviewShareCreateResponseSchema,
	runtimePreviewShareListResponseSchema,
	runtimePreviewSharePolicyResponseSchema,
	runtimePreviewShareRevokeRequestSchema,
	runtimePreviewShareRevokeResponseSchema,
	runtimePreviewStatusResponseSchema,
	runtimePreviewTaskOverrideGetResponseSchema,
	runtimePreviewTaskOverrideSaveRequestSchema,
	runtimePreviewTaskOverrideSaveResponseSchema,
	runtimePreviewTaskRequestSchema,
	runtimePrOperationReleaseRequestSchema,
	runtimePrOperationReservationRequestSchema,
	runtimePrOperationReservationResponseSchema,
	runtimePrOperationValidateRequestSchema,
	runtimeProjectAddRequestSchema,
	runtimeProjectAddResponseSchema,
	runtimeProjectDirectoryPickerResponseSchema,
	runtimeProjectRemoveRequestSchema,
	runtimeProjectRemoveResponseSchema,
	runtimeProjectsResponseSchema,
	runtimeProjectTasksResponseSchema,
	runtimePrRecordMutationResponseSchema,
	runtimePrRepairOwnerResponseSchema,
	runtimePrRepairOwnerSelectRequestSchema,
	runtimePrRepairOwnerTransferRequestSchema,
	runtimePrSnapshotRefreshRequestSchema,
	runtimePrSnapshotRefreshResponseSchema,
	runtimePrSubscriptionRequestSchema,
	runtimePrSubscriptionResponseSchema,
	runtimeRunUpdateResponseSchema,
	runtimeShellSessionStartRequestSchema,
	runtimeShellSessionStartResponseSchema,
	runtimeSlashCommandsResponseSchema,
	runtimeTaskAutomationPrSelectRequestSchema,
	runtimeTaskAutomationPrSelectResponseSchema,
	runtimeTaskChatAbortRequestSchema,
	runtimeTaskChatAbortResponseSchema,
	runtimeTaskChatCancelRequestSchema,
	runtimeTaskChatCancelResponseSchema,
	runtimeTaskChatClearRequestSchema,
	runtimeTaskChatClearResponseSchema,
	runtimeTaskChatMessagesRequestSchema,
	runtimeTaskChatMessagesResponseSchema,
	runtimeTaskChatReloadRequestSchema,
	runtimeTaskChatReloadResponseSchema,
	runtimeTaskChatSendRequestSchema,
	runtimeTaskChatSendResponseSchema,
	runtimeTaskCompleteRequestSchema,
	runtimeTaskCompleteResponseSchema,
	runtimeTaskCreateAndStartRequestSchema,
	runtimeTaskCreateAndStartResponseSchema,
	runtimeTaskCreateRequestSchema,
	runtimeTaskCreateResponseSchema,
	runtimeTaskDeleteRequestSchema,
	runtimeTaskDeleteResponseSchema,
	runtimeTaskDeliveryInfoRequestSchema,
	runtimeTaskDeliveryInfoResponseSchema,
	runtimeTaskDeliveryStartRequestSchema,
	runtimeTaskDeliveryStartResponseSchema,
	runtimeTaskDiagnosticsActionRequestSchema,
	runtimeTaskDiagnosticsActionResponseSchema,
	runtimeTaskDiagnosticsRequestSchema,
	runtimeTaskDiagnosticsResponseSchema,
	runtimeTaskDiscardRequestSchema,
	runtimeTaskDiscardResponseSchema,
	runtimeTaskDispatchReconcileResponseSchema,
	runtimeTaskDispatchRunResponseSchema,
	runtimeTaskDispatchStatusResponseSchema,
	runtimeTaskGitActionPromptReleaseRequestSchema,
	runtimeTaskGitActionPromptReleaseResponseSchema,
	runtimeTaskGitActionPromptRequestSchema,
	runtimeTaskGitActionPromptResponseSchema,
	runtimeTaskInitialStartStatusRequestSchema,
	runtimeTaskInitialStartStatusResponseSchema,
	runtimeTaskLaunchRecoveryRequestSchema,
	runtimeTaskLaunchRecoveryResponseSchema,
	runtimeTaskLinkDependencyRequestSchema,
	runtimeTaskLinkDependencyResponseSchema,
	runtimeTaskMergeBindingUpdateRequestSchema,
	runtimeTaskPauseRequestSchema,
	runtimeTaskPauseResponseSchema,
	runtimeTaskPhasesRequestSchema,
	runtimeTaskPhasesResponseSchema,
	runtimeTaskPrAutomationSettingsRequestSchema,
	runtimeTaskPrAutomationSettingsResponseSchema,
	runtimeTaskPrCommentResumeRequestSchema,
	runtimeTaskPrCommentResumeResponseSchema,
	runtimeTaskPreservationInfoResponseSchema,
	runtimeTaskPreservationRequestSchema,
	runtimeTaskPrSettingsRequestSchema,
	runtimeTaskPrSettingsResponseSchema,
	runtimeTaskPrTrackingResumeRequestSchema,
	runtimeTaskPrTrackingResumeResponseSchema,
	runtimeTaskPrTrackingStateRequestSchema,
	runtimeTaskPrTrackingStateResponseSchema,
	runtimeTaskPullRequestLinkedRefreshRequestSchema,
	runtimeTaskPullRequestLinkRequestSchema,
	runtimeTaskPullRequestLinkResponseSchema,
	runtimeTaskPullRequestPrimaryRequestSchema,
	runtimeTaskPullRequestRefreshResponseSchema,
	runtimeTaskPullRequestSingleRefreshRequestSchema,
	runtimeTaskPullRequestsRefreshRequestSchema,
	runtimeTaskPullRequestsRefreshResponseSchema,
	runtimeTaskQualitySummaryRequestSchema,
	runtimeTaskQualitySummaryResponseSchema,
	runtimeTaskResumeRequestSchema,
	runtimeTaskResumeResponseSchema,
	runtimeTaskReturnToBacklogRequestSchema,
	runtimeTaskReturnToBacklogResponseSchema,
	runtimeTaskReviewInfoRequestSchema,
	runtimeTaskReviewInfoResponseSchema,
	runtimeTaskReviewStartRequestSchema,
	runtimeTaskReviewStartResponseSchema,
	runtimeTaskSessionInputRequestSchema,
	runtimeTaskSessionInputResponseSchema,
	runtimeTaskSessionStartRequestSchema,
	runtimeTaskSessionStartResponseSchema,
	runtimeTaskSessionStopRequestSchema,
	runtimeTaskSessionStopResponseSchema,
	runtimeTaskStartRequestSchema,
	runtimeTaskStartResponseSchema,
	runtimeTaskTrackingStateRequestSchema,
	runtimeTaskTrackingStateResponseSchema,
	runtimeTaskTranscriptRequestSchema,
	runtimeTaskTranscriptResponseSchema,
	runtimeTaskUnlinkDependencyRequestSchema,
	runtimeTaskUnlinkDependencyResponseSchema,
	runtimeTaskUpdateRequestSchema,
	runtimeTaskUpdateResponseSchema,
	runtimeTaskWorkspaceInfoRequestSchema,
	runtimeTaskWorkspaceInfoResponseSchema,
	runtimeTaskWorkspaceMaintenanceReportSchema,
	runtimeTaskWorktreeRecoverResponseSchema,
	runtimeUpdateStatusResponseSchema,
	runtimeWorkspaceChangesRequestSchema,
	runtimeWorkspaceChangesResponseSchema,
	runtimeWorkspaceFileSearchRequestSchema,
	runtimeWorkspaceFileSearchResponseSchema,
	runtimeWorkspaceStateNotifyResponseSchema,
	runtimeWorkspaceStateResponseSchema,
	runtimeWorkspaceStateSaveRequestSchema,
	runtimeWorktreeDeleteRequestSchema,
	runtimeWorktreeDeleteResponseSchema,
	runtimeWorktreeEnsureRequestSchema,
	runtimeWorktreeEnsureResponseSchema,
} from "../core/api-contract";
import {
	recordActivityRequestSchema,
	recordActivityResponseSchema,
	recordDependencyProgressRequestSchema,
	recordDependencyProgressResponseSchema,
	recordProjectSummaryRequestSchema,
	recordProjectSummaryResponseSchema,
	recordProjectsListResponseSchema,
	recordTaskDetailRequestSchema,
	recordTaskDetailResponseSchema,
	recordTaskSearchRequestSchema,
	recordTaskSearchResponseSchema,
} from "../core/record-contracts";
import type { TaskDiagnosticsExportV3Plan } from "../core/task-diagnostics-export-v3";
import type { PreviewGatewayAccessPolicy } from "../preview/preview-gateway-contract";
import type { PreviewApi } from "./preview-api";
import type { PreviewChecksApi } from "./preview-checks-api";
import type { RecordsApi } from "./records-api";

export interface RuntimeTrpcWorkspaceScope {
	workspaceId: string;
	workspacePath: string;
}

export interface RuntimeTrpcContext {
	requestedWorkspaceId: string | null;
	workspaceScope: RuntimeTrpcWorkspaceScope | null;
	runtimeApi: {
		loadConfig: (scope: RuntimeTrpcWorkspaceScope | null) => Promise<RuntimeConfigResponse>;
		saveConfig: (
			scope: RuntimeTrpcWorkspaceScope | null,
			input: RuntimeConfigSaveRequest,
		) => Promise<RuntimeConfigResponse>;
		saveClineProviderSettings: (
			scope: RuntimeTrpcWorkspaceScope | null,
			input: RuntimeClineProviderSettingsSaveRequest,
		) => Promise<RuntimeClineProviderSettingsSaveResponse>;
		addClineProvider: (
			scope: RuntimeTrpcWorkspaceScope | null,
			input: RuntimeClineAddProviderRequest,
		) => Promise<RuntimeClineAddProviderResponse>;
		updateClineProvider: (
			scope: RuntimeTrpcWorkspaceScope | null,
			input: RuntimeClineUpdateProviderRequest,
		) => Promise<RuntimeClineUpdateProviderResponse>;
		startTaskSession: (
			scope: RuntimeTrpcWorkspaceScope,
			input: RuntimeTaskSessionStartRequest,
		) => Promise<RuntimeTaskSessionStartResponse>;
		/** UPD-0: pollable initial-start preparation status (live stage or durable outcome). */
		getTaskInitialStartStatus: (
			scope: RuntimeTrpcWorkspaceScope,
			input: RuntimeTaskInitialStartStatusRequest,
		) => Promise<RuntimeTaskInitialStartStatusResponse>;
		/**
		 * AA-UNSUPPORTED: whether a task with a prepared worktree but no agent
		 * conversation can be relaunched with its stored prompt, plus the reason it
		 * cannot when that is the case.
		 */
		getTaskLaunchRecoveryStatus: (
			scope: RuntimeTrpcWorkspaceScope,
			input: RuntimeTaskLaunchRecoveryRequest,
		) => Promise<RuntimeTaskLaunchRecoveryResponse>;
		startTaskReview: (
			scope: RuntimeTrpcWorkspaceScope,
			input: RuntimeTaskReviewStartRequest,
		) => Promise<RuntimeTaskReviewStartResponse>;
		getTaskReviewInfo: (
			scope: RuntimeTrpcWorkspaceScope,
			input: RuntimeTaskReviewInfoRequest,
		) => Promise<RuntimeTaskReviewInfoResponse>;
		startTaskDelivery: (
			scope: RuntimeTrpcWorkspaceScope,
			input: RuntimeTaskDeliveryStartRequest,
		) => Promise<RuntimeTaskDeliveryStartResponse>;
		getTaskDeliveryInfo: (
			scope: RuntimeTrpcWorkspaceScope,
			input: RuntimeTaskDeliveryInfoRequest,
		) => Promise<RuntimeTaskDeliveryInfoResponse>;
		/** B-10.2: aggregated task diagnostics (phase, delivery, review, dispatch, preservation, context). */
		getTaskDiagnostics: (
			scope: RuntimeTrpcWorkspaceScope,
			input: RuntimeTaskDiagnosticsRequest,
		) => Promise<RuntimeTaskDiagnosticsResponse>;
		/** B-10.3: run an operator action (retry/resume/cancel/recover) with in-flight dedup. */
		runTaskDiagnosticsAction: (
			scope: RuntimeTrpcWorkspaceScope,
			input: RuntimeTaskDiagnosticsActionRequest,
		) => Promise<RuntimeTaskDiagnosticsActionResponse>;
		/** B-10.1: batched phase summaries for board chips. */
		getTaskPhases: (
			scope: RuntimeTrpcWorkspaceScope,
			input: RuntimeTaskPhasesRequest,
		) => Promise<RuntimeTaskPhasesResponse>;
		/**
		 * DIAG-3: assemble the full-fidelity (schemaVersion 3) diagnostics
		 * export plan for the GET download route. Read-only; the route streams
		 * it to the response (nothing is written to the host).
		 */
		buildTaskDiagnosticsExportPlan: (
			scope: RuntimeTrpcWorkspaceScope,
			taskId: string,
		) => Promise<TaskDiagnosticsExportV3Plan>;
		/**
		 * DIAG-PANEL: on-demand recorded quality summary (session spans,
		 * reported usage, tool evidence, retries). Read-only and
		 * target-scoped; on-demand only — never a board-wide scan.
		 */
		getTaskQualitySummary: (
			scope: RuntimeTrpcWorkspaceScope,
			input: RuntimeTaskQualitySummaryRequest,
		) => Promise<RuntimeTaskQualitySummaryResponse>;
		/** B-9: backend-owned sequential task dispatch — run one queue pass for this workspace. */
		dispatchReadyTasks: (scope: RuntimeTrpcWorkspaceScope) => Promise<RuntimeTaskDispatchRunResponse>;
		/**
		 * MERGE-1: successor handoff — dispatch the backlog dependents of a
		 * merge-completed task. Runs even when the task dispatch policy is
		 * disabled; candidateTaskIds restricts the pass to the completed
		 * parent's direct linked dependents (null → derived from readiness).
		 * Internal (not a tRPC procedure): the browser never launches these.
		 */
		dispatchMergedPrSuccessors: (
			scope: RuntimeTrpcWorkspaceScope,
			candidateTaskIds: readonly string[] | null,
		) => Promise<RuntimeTaskDispatchRunResponse>;
		/** B-9: read-only queue status (ready/blocked tasks, active worker, dispatch records). */
		getDispatchStatus: (scope: RuntimeTrpcWorkspaceScope) => Promise<RuntimeTaskDispatchStatusResponse>;
		/** B-9.6: restart reconciliation — relaunch dispatched tasks that lost their session. */
		reconcileTaskDispatch: (scope: RuntimeTrpcWorkspaceScope) => Promise<RuntimeTaskDispatchReconcileResponse>;
		returnQueuedTaskToBacklog: (
			scope: RuntimeTrpcWorkspaceScope,
			input: RuntimeTaskSessionStopRequest,
		) => Promise<RuntimeTaskSessionStopResponse>;
		stopTaskSession: (
			scope: RuntimeTrpcWorkspaceScope,
			input: RuntimeTaskSessionStopRequest,
		) => Promise<RuntimeTaskSessionStopResponse>;
		sendTaskSessionInput: (
			scope: RuntimeTrpcWorkspaceScope,
			input: RuntimeTaskSessionInputRequest,
		) => Promise<RuntimeTaskSessionInputResponse>;
		getTaskChatMessages: (
			scope: RuntimeTrpcWorkspaceScope,
			input: RuntimeTaskChatMessagesRequest,
		) => Promise<RuntimeTaskChatMessagesResponse>;
		// AA-ACTIVITY: one bounded page of a task's structured transcript (Pi and
		// OpenCode). Cursor-paged by the agent's own entry ids so a refresh, a
		// reconnect, or a switch to another card can neither duplicate a page nor
		// pull in another task's conversation.
		getTaskTranscript: (
			scope: RuntimeTrpcWorkspaceScope,
			input: RuntimeTaskTranscriptRequest,
		) => Promise<RuntimeTaskTranscriptResponse>;
		getClineSlashCommands: (scope: RuntimeTrpcWorkspaceScope | null) => Promise<RuntimeSlashCommandsResponse>;
		sendTaskChatMessage: (
			scope: RuntimeTrpcWorkspaceScope,
			input: RuntimeTaskChatSendRequest,
		) => Promise<RuntimeTaskChatSendResponse>;
		// COMMENT-0: PR comment automation settings and tracking state.
		setTaskPrAutomationSettings: (
			scope: RuntimeTrpcWorkspaceScope,
			input: RuntimeTaskPrAutomationSettingsRequest,
		) => Promise<RuntimeTaskPrAutomationSettingsResponse>;
		getTaskPrTrackingState: (
			scope: RuntimeTrpcWorkspaceScope,
			input: RuntimeTaskPrTrackingStateRequest,
		) => Promise<RuntimeTaskPrTrackingStateResponse>;
		resumeTaskPrCommentHandling: (
			scope: RuntimeTrpcWorkspaceScope,
			input: RuntimeTaskPrCommentResumeRequest,
		) => Promise<RuntimeTaskPrCommentResumeResponse>;
		reloadTaskChatSession: (
			scope: RuntimeTrpcWorkspaceScope,
			input: RuntimeTaskChatReloadRequest,
		) => Promise<RuntimeTaskChatReloadResponse>;
		abortTaskChatTurn: (
			scope: RuntimeTrpcWorkspaceScope,
			input: RuntimeTaskChatAbortRequest,
		) => Promise<RuntimeTaskChatAbortResponse>;
		/**
		 * NEW-SESSION: wipe one native chat conversation so the next message starts a
		 * fresh session. Used by the Kanbani sidebar's new-session action.
		 */
		clearTaskChatSession: (
			scope: RuntimeTrpcWorkspaceScope,
			input: RuntimeTaskChatClearRequest,
		) => Promise<RuntimeTaskChatClearResponse>;
		cancelTaskChatTurn: (
			scope: RuntimeTrpcWorkspaceScope,
			input: RuntimeTaskChatCancelRequest,
		) => Promise<RuntimeTaskChatCancelResponse>;
		getClineProviderCatalog: (
			scope: RuntimeTrpcWorkspaceScope | null,
		) => Promise<RuntimeClineProviderCatalogResponse>;
		getClineAccountProfile: (scope: RuntimeTrpcWorkspaceScope | null) => Promise<RuntimeClineAccountProfileResponse>;
		getClineKanbanAccess: (scope: RuntimeTrpcWorkspaceScope | null) => Promise<RuntimeClineKanbanAccessResponse>;
		getFeaturebaseToken: (scope: RuntimeTrpcWorkspaceScope | null) => Promise<RuntimeFeaturebaseTokenResponse>;
		getClineAccountBalance: (scope: RuntimeTrpcWorkspaceScope | null) => Promise<RuntimeClineAccountBalanceResponse>;
		getClineAccountOrganizations: (
			scope: RuntimeTrpcWorkspaceScope | null,
		) => Promise<RuntimeClineAccountOrganizationsResponse>;
		switchClineAccount: (
			scope: RuntimeTrpcWorkspaceScope | null,
			input: RuntimeClineAccountSwitchRequest,
		) => Promise<RuntimeClineAccountSwitchResponse>;
		getClineProviderModels: (
			scope: RuntimeTrpcWorkspaceScope | null,
			input: RuntimeClineProviderModelsRequest,
		) => Promise<RuntimeClineProviderModelsResponse>;
		runClineProviderOAuthLogin: (
			scope: RuntimeTrpcWorkspaceScope | null,
			input: RuntimeClineOauthLoginRequest,
		) => Promise<RuntimeClineOauthLoginResponse>;
		startClineDeviceAuth: (scope: RuntimeTrpcWorkspaceScope | null) => Promise<RuntimeClineDeviceAuthStartResponse>;
		completeClineDeviceAuth: (
			scope: RuntimeTrpcWorkspaceScope | null,
			input: RuntimeClineDeviceAuthCompleteRequest,
		) => Promise<RuntimeClineDeviceAuthCompleteResponse>;
		getClineMcpAuthStatuses: (scope: RuntimeTrpcWorkspaceScope | null) => Promise<RuntimeClineMcpAuthStatusResponse>;
		runClineMcpServerOAuth: (
			scope: RuntimeTrpcWorkspaceScope | null,
			input: RuntimeClineMcpOAuthRequest,
		) => Promise<RuntimeClineMcpOAuthResponse>;
		getClineMcpSettings: (scope: RuntimeTrpcWorkspaceScope | null) => Promise<RuntimeClineMcpSettingsResponse>;
		saveClineMcpSettings: (
			scope: RuntimeTrpcWorkspaceScope | null,
			input: RuntimeClineMcpSettingsSaveRequest,
		) => Promise<RuntimeClineMcpSettingsSaveResponse>;
		startShellSession: (
			scope: RuntimeTrpcWorkspaceScope,
			input: RuntimeShellSessionStartRequest,
		) => Promise<RuntimeShellSessionStartResponse>;
		runCommand: (
			scope: RuntimeTrpcWorkspaceScope,
			input: RuntimeCommandRunRequest,
		) => Promise<RuntimeCommandRunResponse>;
		resetAllState: (scope: RuntimeTrpcWorkspaceScope | null) => Promise<RuntimeDebugResetAllStateResponse>;
		openFile: (input: RuntimeOpenFileRequest) => Promise<RuntimeOpenFileResponse>;
		getUpdateStatus: (scope: RuntimeTrpcWorkspaceScope | null) => Promise<RuntimeUpdateStatusResponse>;
		runUpdateNow: (scope: RuntimeTrpcWorkspaceScope | null) => Promise<RuntimeRunUpdateResponse>;
	};
	workspaceApi: {
		loadGitSummary: (
			scope: RuntimeTrpcWorkspaceScope,
			input: RuntimeTaskWorkspaceInfoRequest | null,
		) => Promise<RuntimeGitSummaryResponse>;
		runGitSyncAction: (
			scope: RuntimeTrpcWorkspaceScope,
			input: { action: RuntimeGitSyncAction },
		) => Promise<RuntimeGitSyncResponse>;
		checkoutGitBranch: (
			scope: RuntimeTrpcWorkspaceScope,
			input: RuntimeGitCheckoutRequest,
		) => Promise<RuntimeGitCheckoutResponse>;
		discardGitChanges: (
			scope: RuntimeTrpcWorkspaceScope,
			input: RuntimeTaskWorkspaceInfoRequest | null,
		) => Promise<RuntimeGitDiscardResponse>;
		loadChanges: (
			scope: RuntimeTrpcWorkspaceScope,
			input: RuntimeWorkspaceChangesRequest,
		) => Promise<RuntimeWorkspaceChangesResponse>;
		ensureWorktree: (
			scope: RuntimeTrpcWorkspaceScope,
			input: RuntimeWorktreeEnsureRequest,
		) => Promise<RuntimeWorktreeEnsureResponse>;
		deleteWorktree: (
			scope: RuntimeTrpcWorkspaceScope,
			input: RuntimeWorktreeDeleteRequest,
		) => Promise<RuntimeWorktreeDeleteResponse>;
		getTaskPreservationInfo: (
			scope: RuntimeTrpcWorkspaceScope,
			input: RuntimeTaskPreservationRequest,
		) => Promise<RuntimeTaskPreservationInfoResponse>;
		recoverTaskWorktree: (
			scope: RuntimeTrpcWorkspaceScope,
			input: RuntimeTaskPreservationRequest,
		) => Promise<RuntimeTaskWorktreeRecoverResponse>;
		runTaskWorkspaceMaintenance: (scope: RuntimeTrpcWorkspaceScope) => Promise<RuntimeTaskWorkspaceMaintenanceReport>;
		listBlockedTaskCleanups: (scope: RuntimeTrpcWorkspaceScope) => Promise<RuntimeBlockedTaskCleanupsResponse>;
		loadTaskContext: (
			scope: RuntimeTrpcWorkspaceScope,
			input: RuntimeTaskWorkspaceInfoRequest,
		) => Promise<RuntimeTaskWorkspaceInfoResponse>;
		searchFiles: (
			scope: RuntimeTrpcWorkspaceScope,
			input: RuntimeWorkspaceFileSearchRequest,
		) => Promise<RuntimeWorkspaceFileSearchResponse>;
		loadState: (scope: RuntimeTrpcWorkspaceScope) => Promise<RuntimeWorkspaceStateResponse>;
		notifyStateUpdated: (scope: RuntimeTrpcWorkspaceScope) => Promise<RuntimeWorkspaceStateNotifyResponse>;
		saveState: (
			scope: RuntimeTrpcWorkspaceScope,
			input: RuntimeWorkspaceStateSaveRequest,
		) => Promise<RuntimeWorkspaceStateResponse>;
		// AUTOGIT: server-owned dedupe record for generated auto commit/PR
		// prompts (src/workspace/task-git-action-prompt.ts).
		acquireTaskGitActionPrompt: (
			scope: RuntimeTrpcWorkspaceScope,
			input: RuntimeTaskGitActionPromptRequest,
		) => Promise<RuntimeTaskGitActionPromptResponse>;
		releaseTaskGitActionPrompt: (
			scope: RuntimeTrpcWorkspaceScope,
			input: RuntimeTaskGitActionPromptReleaseRequest,
		) => Promise<RuntimeTaskGitActionPromptReleaseResponse>;
		loadWorkspaceChanges: (scope: RuntimeTrpcWorkspaceScope) => Promise<RuntimeWorkspaceChangesResponse>;
		loadGitLog: (scope: RuntimeTrpcWorkspaceScope, input: RuntimeGitLogRequest) => Promise<RuntimeGitLogResponse>;
		loadGitRefs: (
			scope: RuntimeTrpcWorkspaceScope,
			input: RuntimeTaskWorkspaceInfoRequest | null,
		) => Promise<RuntimeGitRefsResponse>;
		loadCommitDiff: (
			scope: RuntimeTrpcWorkspaceScope,
			input: RuntimeGitCommitDiffRequest,
		) => Promise<RuntimeGitCommitDiffResponse>;
		/** PRLINK-5: manually link a PR URL to a task (source: "manual"). */
		addTaskPullRequest: (
			scope: RuntimeTrpcWorkspaceScope,
			input: RuntimeTaskPullRequestLinkRequest,
		) => Promise<RuntimeTaskPullRequestLinkResponse>;
		/** PRLINK-5: manually remove a recorded PR link from a task. */
		removeTaskPullRequest: (
			scope: RuntimeTrpcWorkspaceScope,
			input: RuntimeTaskPullRequestLinkRequest,
		) => Promise<RuntimeTaskPullRequestLinkResponse>;
		/** PRLINK-6: set (url) or clear (null) the display-only explicit primary. */
		setPrimaryTaskPullRequest: (
			scope: RuntimeTrpcWorkspaceScope,
			input: RuntimeTaskPullRequestPrimaryRequest,
		) => Promise<RuntimeTaskPullRequestLinkResponse>;
		/** PRLINK-5: re-run the branch lookup for a task (opt-in refresh). */
		refreshTaskPullRequests: (
			scope: RuntimeTrpcWorkspaceScope,
			input: RuntimeTaskPullRequestsRefreshRequest,
		) => Promise<RuntimeTaskPullRequestsRefreshResponse>;
		/** PRLINK-9: one-shot provider metadata refresh for one linked PR (by URL). */
		refreshTaskPullRequestEntry: (
			scope: RuntimeTrpcWorkspaceScope,
			input: RuntimeTaskPullRequestSingleRefreshRequest,
		) => Promise<RuntimeTaskPullRequestRefreshResponse>;
		/** PRLINK-9: one-shot provider metadata refresh for every linked PR. */
		refreshLinkedTaskPullRequests: (
			scope: RuntimeTrpcWorkspaceScope,
			input: RuntimeTaskPullRequestLinkedRefreshRequest,
		) => Promise<RuntimeTaskPullRequestRefreshResponse>;
	};
	projectsApi: {
		listProjects: (preferredWorkspaceId: string | null) => Promise<RuntimeProjectsResponse>;
		listTasks: () => Promise<RuntimeProjectTasksResponse>;
		addProject: (
			preferredWorkspaceId: string | null,
			input: RuntimeProjectAddRequest,
		) => Promise<RuntimeProjectAddResponse>;
		removeProject: (
			preferredWorkspaceId: string | null,
			input: RuntimeProjectRemoveRequest,
		) => Promise<RuntimeProjectRemoveResponse>;
		pickProjectDirectory: (preferredWorkspaceId: string | null) => Promise<RuntimeProjectDirectoryPickerResponse>;
		listDirectoryContents: (
			preferredWorkspaceId: string | null,
			input: RuntimeDirectoryListRequest,
		) => Promise<RuntimeDirectoryListResponse>;
	};
	hooksApi: {
		ingest: (input: RuntimeHookIngestRequest) => Promise<RuntimeHookIngestResponse>;
	};
	// ER-01: task preview environments. Named type (not an inline block) because
	// every procedure is the same three-scoped-argument shape.
	previewApi: PreviewApi;
	previewChecksApi: PreviewChecksApi;
	/**
	 * ER-02: how this request authenticated (board session / local bypass /
	 * internal bearer). A bootstrap grant is bound to it, so a grant minted under
	 * one access lane cannot be redeemed after the runtime's lane changed.
	 */
	previewAccessPolicy: PreviewGatewayAccessPolicy;
	prTrackingApi: {
		setTaskPrSettings: (
			scope: RuntimeTrpcWorkspaceScope,
			input: RuntimeTaskPrSettingsRequest,
		) => Promise<RuntimeTaskPrSettingsResponse>;
		selectTaskAutomationPr: (
			scope: RuntimeTrpcWorkspaceScope,
			input: RuntimeTaskAutomationPrSelectRequest,
		) => Promise<RuntimeTaskAutomationPrSelectResponse>;
		resumeTaskPrTracking: (
			scope: RuntimeTrpcWorkspaceScope,
			input: RuntimeTaskPrTrackingResumeRequest,
		) => Promise<RuntimeTaskPrTrackingResumeResponse>;
		getTaskTrackingState: (
			scope: RuntimeTrpcWorkspaceScope,
			input: RuntimeTaskTrackingStateRequest,
		) => Promise<RuntimeTaskTrackingStateResponse>;
		// PCR-1: forced conflict-state re-check (one provider read, debounced).
		refreshTaskPrConflict: (
			scope: RuntimeTrpcWorkspaceScope,
			input: RuntimePrConflictRecheckRequest,
		) => Promise<RuntimePrConflictRecheckResponse>;
		// PCR-2: the explicit Resolve-conflicts dispatch.
		resolveTaskPrConflicts: (
			scope: RuntimeTrpcWorkspaceScope,
			input: RuntimePrConflictRepairRequest,
		) => Promise<RuntimePrConflictRepairResponse>;
		// AM-1: per-repository auto-merge policy (read + revision-checked write).
		getAutoMergePolicy: (
			scope: RuntimeTrpcWorkspaceScope,
			input: AutoMergePolicyGetRequest,
		) => Promise<AutoMergePolicyGetResponse>;
		updateAutoMergePolicy: (
			scope: RuntimeTrpcWorkspaceScope,
			input: AutoMergePolicyUpdateRequest,
		) => Promise<AutoMergePolicyUpdateResponse>;
		// AM-5: operator-facing check-name suggestions for policy configuration.
		listAutoMergeCheckCandidates: (
			scope: RuntimeTrpcWorkspaceScope,
			input: AutoMergeCheckCandidatesRequest,
		) => Promise<AutoMergeCheckCandidatesResponse>;
		getTaskPrSnapshot: (
			scope: RuntimeTrpcWorkspaceScope,
			input: RuntimePrAuthorizedSnapshotRequest,
		) => Promise<RuntimePrAuthorizedSnapshotResponse>;
		refreshTaskPrSnapshot: (
			scope: RuntimeTrpcWorkspaceScope,
			input: RuntimePrSnapshotRefreshRequest,
		) => Promise<RuntimePrSnapshotRefreshResponse>;
		updateTaskCommentDispatch: (
			scope: RuntimeTrpcWorkspaceScope,
			input: RuntimePrCommentDispatchUpdateRequest,
		) => Promise<RuntimePrRecordMutationResponse>;
		updateTaskMergeBinding: (
			scope: RuntimeTrpcWorkspaceScope,
			input: RuntimeTaskMergeBindingUpdateRequest,
		) => Promise<RuntimePrRecordMutationResponse>;
		selectRepairOwner: (
			scope: RuntimeTrpcWorkspaceScope,
			input: RuntimePrRepairOwnerSelectRequest,
		) => Promise<RuntimePrRepairOwnerResponse>;
		transferRepairOwner: (
			scope: RuntimeTrpcWorkspaceScope,
			input: RuntimePrRepairOwnerTransferRequest,
		) => Promise<RuntimePrRepairOwnerResponse>;
		reservePrOperation: (
			scope: RuntimeTrpcWorkspaceScope,
			input: RuntimePrOperationReservationRequest,
		) => Promise<RuntimePrOperationReservationResponse>;
		validatePrOperation: (
			scope: RuntimeTrpcWorkspaceScope,
			input: RuntimePrOperationValidateRequest,
		) => Promise<RuntimePrOperationReservationResponse>;
		releasePrOperation: (
			scope: RuntimeTrpcWorkspaceScope,
			input: RuntimePrOperationReleaseRequest,
		) => Promise<RuntimePrOperationReservationResponse>;
		resetAutoReviewEpisode: (
			scope: RuntimeTrpcWorkspaceScope,
			input: RuntimeAutoReviewResetEpisodeRequest,
		) => Promise<RuntimeAutoReviewResetEpisodeResponse>;
		readPrSnapshotEvents: (
			scope: RuntimeTrpcWorkspaceScope,
			input: RuntimePrSubscriptionRequest,
		) => Promise<RuntimePrSubscriptionResponse>;
	};
	// BE-03: authoritative server-owned task operations. Clients request an
	// action and display the outcome; the server owns the multi-step workflow,
	// lifecycle validation, and follow-up dispatch/cleanup.
	taskOperationsApi: {
		createTask: (
			scope: RuntimeTrpcWorkspaceScope,
			input: RuntimeTaskCreateRequest,
		) => Promise<RuntimeTaskCreateResponse>;
		createAndStartTask: (
			scope: RuntimeTrpcWorkspaceScope,
			input: RuntimeTaskCreateAndStartRequest,
		) => Promise<RuntimeTaskCreateAndStartResponse>;
		updateTask: (
			scope: RuntimeTrpcWorkspaceScope,
			input: RuntimeTaskUpdateRequest,
		) => Promise<RuntimeTaskUpdateResponse>;
		linkTaskDependency: (
			scope: RuntimeTrpcWorkspaceScope,
			input: RuntimeTaskLinkDependencyRequest,
		) => Promise<RuntimeTaskLinkDependencyResponse>;
		unlinkTaskDependency: (
			scope: RuntimeTrpcWorkspaceScope,
			input: RuntimeTaskUnlinkDependencyRequest,
		) => Promise<RuntimeTaskUnlinkDependencyResponse>;
		startTask: (
			scope: RuntimeTrpcWorkspaceScope,
			input: RuntimeTaskStartRequest,
		) => Promise<RuntimeTaskStartResponse>;
		pauseTask: (
			scope: RuntimeTrpcWorkspaceScope,
			input: RuntimeTaskPauseRequest,
		) => Promise<RuntimeTaskPauseResponse>;
		resumeTask: (
			scope: RuntimeTrpcWorkspaceScope,
			input: RuntimeTaskResumeRequest,
		) => Promise<RuntimeTaskResumeResponse>;
		returnTaskToBacklog: (
			scope: RuntimeTrpcWorkspaceScope,
			input: RuntimeTaskReturnToBacklogRequest,
		) => Promise<RuntimeTaskReturnToBacklogResponse>;
		completeTask: (
			scope: RuntimeTrpcWorkspaceScope,
			input: RuntimeTaskCompleteRequest,
		) => Promise<RuntimeTaskCompleteResponse>;
		discardTask: (
			scope: RuntimeTrpcWorkspaceScope,
			input: RuntimeTaskDiscardRequest,
		) => Promise<RuntimeTaskDiscardResponse>;
		deleteTask: (
			scope: RuntimeTrpcWorkspaceScope,
			input: RuntimeTaskDeleteRequest,
		) => Promise<RuntimeTaskDeleteResponse>;
	};
	// CLI-01: read-only project and task record interface.
	recordsApi: RecordsApi;
}

interface RuntimeTrpcContextWithWorkspaceScope extends RuntimeTrpcContext {
	workspaceScope: RuntimeTrpcWorkspaceScope;
}

function readConflictRevision(cause: unknown): number | null {
	if (!cause || typeof cause !== "object" || !("currentRevision" in cause)) {
		return null;
	}
	const revision = (cause as { currentRevision?: unknown }).currentRevision;
	if (typeof revision !== "number") {
		return null;
	}
	return Number.isFinite(revision) ? revision : null;
}

const t = initTRPC.context<RuntimeTrpcContext>().create({
	errorFormatter({ shape, error }) {
		const conflictRevision = error.code === "CONFLICT" ? readConflictRevision(error.cause) : null;
		return {
			...shape,
			data: {
				...shape.data,
				conflictRevision,
			},
		};
	},
});

const workspaceProcedure = t.procedure.use(({ ctx, next }) => {
	if (!ctx.requestedWorkspaceId) {
		throw new TRPCError({
			code: "BAD_REQUEST",
			message: "Missing workspace scope. Include x-kanban-workspace-id header or workspaceId query parameter.",
		});
	}
	if (!ctx.workspaceScope) {
		throw new TRPCError({
			code: "NOT_FOUND",
			message: `Unknown workspace ID: ${ctx.requestedWorkspaceId}`,
		});
	}
	return next({
		ctx: {
			...ctx,
			workspaceScope: ctx.workspaceScope,
		} satisfies RuntimeTrpcContextWithWorkspaceScope,
	});
});

const optionalTaskWorkspaceInfoRequestSchema = runtimeTaskWorkspaceInfoRequestSchema.nullable().optional();
const gitSyncActionInputSchema = z.object({
	action: runtimeGitSyncActionSchema,
});

export const runtimeAppRouter = t.router({
	runtime: t.router({
		getConfig: t.procedure.output(runtimeConfigResponseSchema).query(async ({ ctx }) => {
			return await ctx.runtimeApi.loadConfig(ctx.workspaceScope);
		}),
		saveConfig: t.procedure
			.input(runtimeConfigSaveRequestSchema)
			.output(runtimeConfigResponseSchema)
			.mutation(async ({ ctx, input }) => {
				return await ctx.runtimeApi.saveConfig(ctx.workspaceScope, input);
			}),
		saveClineProviderSettings: t.procedure
			.input(runtimeClineProviderSettingsSaveRequestSchema)
			.output(runtimeClineProviderSettingsSaveResponseSchema)
			.mutation(async ({ ctx, input }) => {
				return await ctx.runtimeApi.saveClineProviderSettings(ctx.workspaceScope, input);
			}),
		addClineProvider: t.procedure
			.input(runtimeClineAddProviderRequestSchema)
			.output(runtimeClineAddProviderResponseSchema)
			.mutation(async ({ ctx, input }) => {
				return await ctx.runtimeApi.addClineProvider(ctx.workspaceScope, input);
			}),
		updateClineProvider: t.procedure
			.input(runtimeClineUpdateProviderRequestSchema)
			.output(runtimeClineUpdateProviderResponseSchema)
			.mutation(async ({ ctx, input }) => {
				return await ctx.runtimeApi.updateClineProvider(ctx.workspaceScope, input);
			}),
		startTaskSession: workspaceProcedure
			.input(runtimeTaskSessionStartRequestSchema)
			.output(runtimeTaskSessionStartResponseSchema)
			.mutation(async ({ ctx, input }) => {
				return await ctx.runtimeApi.startTaskSession(ctx.workspaceScope, input);
			}),
		// UPD-0: pollable initial-start preparation status.
		taskInitialStartStatus: workspaceProcedure
			.input(runtimeTaskInitialStartStatusRequestSchema)
			.output(runtimeTaskInitialStartStatusResponseSchema)
			.query(async ({ ctx, input }) => {
				return await ctx.runtimeApi.getTaskInitialStartStatus(ctx.workspaceScope, input);
			}),
		// AA-UNSUPPORTED: "this card has a worktree but no agent" is a server-side
		// question (baseline record, worktree HEAD, receipts, agent session file).
		taskLaunchRecoveryStatus: workspaceProcedure
			.input(runtimeTaskLaunchRecoveryRequestSchema)
			.output(runtimeTaskLaunchRecoveryResponseSchema)
			.query(async ({ ctx, input }) => {
				return await ctx.runtimeApi.getTaskLaunchRecoveryStatus(ctx.workspaceScope, input);
			}),
		startTaskReview: workspaceProcedure
			.input(runtimeTaskReviewStartRequestSchema)
			.output(runtimeTaskReviewStartResponseSchema)
			.mutation(async ({ ctx, input }) => {
				return await ctx.runtimeApi.startTaskReview(ctx.workspaceScope, input);
			}),
		getTaskReviewInfo: workspaceProcedure
			.input(runtimeTaskReviewInfoRequestSchema)
			.output(runtimeTaskReviewInfoResponseSchema)
			.query(async ({ ctx, input }) => {
				return await ctx.runtimeApi.getTaskReviewInfo(ctx.workspaceScope, input);
			}),
		// B-8: deterministic git delivery (commit → integrate → push → verify →
		// receipt), application-controlled and independent of model availability.
		startTaskDelivery: workspaceProcedure
			.input(runtimeTaskDeliveryStartRequestSchema)
			.output(runtimeTaskDeliveryStartResponseSchema)
			.mutation(async ({ ctx, input }) => {
				return await ctx.runtimeApi.startTaskDelivery(ctx.workspaceScope, input);
			}),
		getTaskDeliveryInfo: workspaceProcedure
			.input(runtimeTaskDeliveryInfoRequestSchema)
			.output(runtimeTaskDeliveryInfoResponseSchema)
			.query(async ({ ctx, input }) => {
				return await ctx.runtimeApi.getTaskDeliveryInfo(ctx.workspaceScope, input);
			}),
		// B-10: operational controls & diagnostics.
		getTaskDiagnostics: workspaceProcedure
			.input(runtimeTaskDiagnosticsRequestSchema)
			.output(runtimeTaskDiagnosticsResponseSchema)
			.query(async ({ ctx, input }) => {
				return await ctx.runtimeApi.getTaskDiagnostics(ctx.workspaceScope, input);
			}),
		runTaskDiagnosticsAction: workspaceProcedure
			.input(runtimeTaskDiagnosticsActionRequestSchema)
			.output(runtimeTaskDiagnosticsActionResponseSchema)
			.mutation(async ({ ctx, input }) => {
				return await ctx.runtimeApi.runTaskDiagnosticsAction(ctx.workspaceScope, input);
			}),
		getTaskPhases: workspaceProcedure
			.input(runtimeTaskPhasesRequestSchema)
			.output(runtimeTaskPhasesResponseSchema)
			.query(async ({ ctx, input }) => {
				return await ctx.runtimeApi.getTaskPhases(ctx.workspaceScope, input);
			}),
		// DIAG-PANEL: on-demand recorded quality summary for the diagnostics panel.
		getTaskQualitySummary: workspaceProcedure
			.input(runtimeTaskQualitySummaryRequestSchema)
			.output(runtimeTaskQualitySummaryResponseSchema)
			.query(async ({ ctx, input }) => {
				return await ctx.runtimeApi.getTaskQualitySummary(ctx.workspaceScope, input);
			}),
		// B-9: backend-owned sequential task dispatch ("reliable queue").
		dispatchReadyTasks: workspaceProcedure.output(runtimeTaskDispatchRunResponseSchema).mutation(async ({ ctx }) => {
			return await ctx.runtimeApi.dispatchReadyTasks(ctx.workspaceScope);
		}),
		getDispatchStatus: workspaceProcedure.output(runtimeTaskDispatchStatusResponseSchema).query(async ({ ctx }) => {
			return await ctx.runtimeApi.getDispatchStatus(ctx.workspaceScope);
		}),
		reconcileTaskDispatch: workspaceProcedure
			.output(runtimeTaskDispatchReconcileResponseSchema)
			.mutation(async ({ ctx }) => {
				return await ctx.runtimeApi.reconcileTaskDispatch(ctx.workspaceScope);
			}),
		returnQueuedTaskToBacklog: workspaceProcedure
			.input(runtimeTaskSessionStopRequestSchema)
			.output(runtimeTaskSessionStopResponseSchema)
			.mutation(async ({ ctx, input }) => ctx.runtimeApi.returnQueuedTaskToBacklog(ctx.workspaceScope, input)),
		stopTaskSession: workspaceProcedure
			.input(runtimeTaskSessionStopRequestSchema)
			.output(runtimeTaskSessionStopResponseSchema)
			.mutation(async ({ ctx, input }) => {
				return await ctx.runtimeApi.stopTaskSession(ctx.workspaceScope, input);
			}),
		sendTaskSessionInput: workspaceProcedure
			.input(runtimeTaskSessionInputRequestSchema)
			.output(runtimeTaskSessionInputResponseSchema)
			.mutation(async ({ ctx, input }) => {
				return await ctx.runtimeApi.sendTaskSessionInput(ctx.workspaceScope, input);
			}),
		getTaskChatMessages: workspaceProcedure
			.input(runtimeTaskChatMessagesRequestSchema)
			.output(runtimeTaskChatMessagesResponseSchema)
			.query(async ({ ctx, input }) => {
				return await ctx.runtimeApi.getTaskChatMessages(ctx.workspaceScope, input);
			}),
		// AA-ACTIVITY: browser-native Activity transcript for Pi and OpenCode cards.
		taskTranscript: workspaceProcedure
			.input(runtimeTaskTranscriptRequestSchema)
			.output(runtimeTaskTranscriptResponseSchema)
			.query(async ({ ctx, input }) => {
				return await ctx.runtimeApi.getTaskTranscript(ctx.workspaceScope, input);
			}),
		getClineSlashCommands: t.procedure.output(runtimeSlashCommandsResponseSchema).query(async ({ ctx }) => {
			return await ctx.runtimeApi.getClineSlashCommands(ctx.workspaceScope);
		}),
		reloadTaskChatSession: workspaceProcedure
			.input(runtimeTaskChatReloadRequestSchema)
			.output(runtimeTaskChatReloadResponseSchema)
			.mutation(async ({ ctx, input }) => {
				return await ctx.runtimeApi.reloadTaskChatSession(ctx.workspaceScope, input);
			}),
		sendTaskChatMessage: workspaceProcedure
			.input(runtimeTaskChatSendRequestSchema)
			.output(runtimeTaskChatSendResponseSchema)
			.mutation(async ({ ctx, input }) => {
				return await ctx.runtimeApi.sendTaskChatMessage(ctx.workspaceScope, input);
			}),
		// COMMENT-0: PR comment automation settings and tracking state.
		setTaskPrAutomationSettings: workspaceProcedure
			.input(runtimeTaskPrAutomationSettingsRequestSchema)
			.output(runtimeTaskPrAutomationSettingsResponseSchema)
			.mutation(async ({ ctx, input }) => {
				return await ctx.runtimeApi.setTaskPrAutomationSettings(ctx.workspaceScope, input);
			}),
		getTaskPrTrackingState: workspaceProcedure
			.input(runtimeTaskPrTrackingStateRequestSchema)
			.output(runtimeTaskPrTrackingStateResponseSchema)
			.query(async ({ ctx, input }) => {
				return await ctx.runtimeApi.getTaskPrTrackingState(ctx.workspaceScope, input);
			}),
		resumeTaskPrCommentHandling: workspaceProcedure
			.input(runtimeTaskPrCommentResumeRequestSchema)
			.output(runtimeTaskPrCommentResumeResponseSchema)
			.mutation(async ({ ctx, input }) => {
				return await ctx.runtimeApi.resumeTaskPrCommentHandling(ctx.workspaceScope, input);
			}),
		clearTaskChatSession: workspaceProcedure
			.input(runtimeTaskChatClearRequestSchema)
			.output(runtimeTaskChatClearResponseSchema)
			.mutation(async ({ ctx, input }) => {
				return await ctx.runtimeApi.clearTaskChatSession(ctx.workspaceScope, input);
			}),
		abortTaskChatTurn: workspaceProcedure
			.input(runtimeTaskChatAbortRequestSchema)
			.output(runtimeTaskChatAbortResponseSchema)
			.mutation(async ({ ctx, input }) => {
				return await ctx.runtimeApi.abortTaskChatTurn(ctx.workspaceScope, input);
			}),
		cancelTaskChatTurn: workspaceProcedure
			.input(runtimeTaskChatCancelRequestSchema)
			.output(runtimeTaskChatCancelResponseSchema)
			.mutation(async ({ ctx, input }) => {
				return await ctx.runtimeApi.cancelTaskChatTurn(ctx.workspaceScope, input);
			}),
		getClineProviderCatalog: t.procedure.output(runtimeClineProviderCatalogResponseSchema).query(async ({ ctx }) => {
			return await ctx.runtimeApi.getClineProviderCatalog(ctx.workspaceScope);
		}),
		getClineAccountProfile: t.procedure.output(runtimeClineAccountProfileResponseSchema).query(async ({ ctx }) => {
			return await ctx.runtimeApi.getClineAccountProfile(ctx.workspaceScope);
		}),
		getClineKanbanAccess: t.procedure.output(runtimeClineKanbanAccessResponseSchema).query(async ({ ctx }) => {
			return await ctx.runtimeApi.getClineKanbanAccess(ctx.workspaceScope);
		}),
		getFeaturebaseToken: t.procedure.output(runtimeFeaturebaseTokenResponseSchema).query(async ({ ctx }) => {
			return await ctx.runtimeApi.getFeaturebaseToken(ctx.workspaceScope);
		}),
		getClineAccountBalance: t.procedure.output(runtimeClineAccountBalanceResponseSchema).query(async ({ ctx }) => {
			return await ctx.runtimeApi.getClineAccountBalance(ctx.workspaceScope);
		}),
		getClineAccountOrganizations: t.procedure
			.output(runtimeClineAccountOrganizationsResponseSchema)
			.query(async ({ ctx }) => {
				return await ctx.runtimeApi.getClineAccountOrganizations(ctx.workspaceScope);
			}),
		switchClineAccount: t.procedure
			.input(runtimeClineAccountSwitchRequestSchema)
			.output(runtimeClineAccountSwitchResponseSchema)
			.mutation(async ({ ctx, input }) => {
				return await ctx.runtimeApi.switchClineAccount(ctx.workspaceScope, input);
			}),
		getClineProviderModels: t.procedure
			.input(runtimeClineProviderModelsRequestSchema)
			.output(runtimeClineProviderModelsResponseSchema)
			.query(async ({ ctx, input }) => {
				return await ctx.runtimeApi.getClineProviderModels(ctx.workspaceScope, input);
			}),
		getClineMcpAuthStatuses: t.procedure.output(runtimeClineMcpAuthStatusResponseSchema).query(async ({ ctx }) => {
			return await ctx.runtimeApi.getClineMcpAuthStatuses(ctx.workspaceScope);
		}),
		runClineMcpServerOAuth: t.procedure
			.input(runtimeClineMcpOAuthRequestSchema)
			.output(runtimeClineMcpOAuthResponseSchema)
			.mutation(async ({ ctx, input }) => {
				return await ctx.runtimeApi.runClineMcpServerOAuth(ctx.workspaceScope, input);
			}),
		getClineMcpSettings: t.procedure.output(runtimeClineMcpSettingsResponseSchema).query(async ({ ctx }) => {
			return await ctx.runtimeApi.getClineMcpSettings(ctx.workspaceScope);
		}),
		saveClineMcpSettings: t.procedure
			.input(runtimeClineMcpSettingsSaveRequestSchema)
			.output(runtimeClineMcpSettingsSaveResponseSchema)
			.mutation(async ({ ctx, input }) => {
				return await ctx.runtimeApi.saveClineMcpSettings(ctx.workspaceScope, input);
			}),
		runClineProviderOAuthLogin: t.procedure
			.input(runtimeClineOauthLoginRequestSchema)
			.output(runtimeClineOauthLoginResponseSchema)
			.mutation(async ({ ctx, input }) => {
				return await ctx.runtimeApi.runClineProviderOAuthLogin(ctx.workspaceScope, input);
			}),
		startClineDeviceAuth: t.procedure.output(runtimeClineDeviceAuthStartResponseSchema).mutation(async ({ ctx }) => {
			return await ctx.runtimeApi.startClineDeviceAuth(ctx.workspaceScope);
		}),
		completeClineDeviceAuth: t.procedure
			.input(runtimeClineDeviceAuthCompleteRequestSchema)
			.output(runtimeClineDeviceAuthCompleteResponseSchema)
			.mutation(async ({ ctx, input }) => {
				return await ctx.runtimeApi.completeClineDeviceAuth(ctx.workspaceScope, input);
			}),
		startShellSession: workspaceProcedure
			.input(runtimeShellSessionStartRequestSchema)
			.output(runtimeShellSessionStartResponseSchema)
			.mutation(async ({ ctx, input }) => {
				return await ctx.runtimeApi.startShellSession(ctx.workspaceScope, input);
			}),
		runCommand: workspaceProcedure
			.input(runtimeCommandRunRequestSchema)
			.output(runtimeCommandRunResponseSchema)
			.mutation(async ({ ctx, input }) => {
				return await ctx.runtimeApi.runCommand(ctx.workspaceScope, input);
			}),
		resetAllState: t.procedure.output(runtimeDebugResetAllStateResponseSchema).mutation(async ({ ctx }) => {
			return await ctx.runtimeApi.resetAllState(ctx.workspaceScope);
		}),
		openFile: t.procedure
			.input(runtimeOpenFileRequestSchema)
			.output(runtimeOpenFileResponseSchema)
			.mutation(async ({ ctx, input }) => {
				return await ctx.runtimeApi.openFile(input);
			}),
		getUpdateStatus: t.procedure.output(runtimeUpdateStatusResponseSchema).query(async ({ ctx }) => {
			return await ctx.runtimeApi.getUpdateStatus(ctx.workspaceScope);
		}),
		runUpdateNow: t.procedure.output(runtimeRunUpdateResponseSchema).mutation(async ({ ctx }) => {
			return await ctx.runtimeApi.runUpdateNow(ctx.workspaceScope);
		}),
	}),
	workspace: t.router({
		getGitSummary: workspaceProcedure
			.input(optionalTaskWorkspaceInfoRequestSchema)
			.output(runtimeGitSummaryResponseSchema)
			.query(async ({ ctx, input }) => {
				return await ctx.workspaceApi.loadGitSummary(ctx.workspaceScope, input ?? null);
			}),
		runGitSyncAction: workspaceProcedure
			.input(gitSyncActionInputSchema)
			.output(runtimeGitSyncResponseSchema)
			.mutation(async ({ ctx, input }) => {
				return await ctx.workspaceApi.runGitSyncAction(ctx.workspaceScope, input);
			}),
		checkoutGitBranch: workspaceProcedure
			.input(runtimeGitCheckoutRequestSchema)
			.output(runtimeGitCheckoutResponseSchema)
			.mutation(async ({ ctx, input }) => {
				return await ctx.workspaceApi.checkoutGitBranch(ctx.workspaceScope, input);
			}),
		discardGitChanges: workspaceProcedure
			.input(optionalTaskWorkspaceInfoRequestSchema)
			.output(runtimeGitDiscardResponseSchema)
			.mutation(async ({ ctx, input }) => {
				return await ctx.workspaceApi.discardGitChanges(ctx.workspaceScope, input ?? null);
			}),
		getChanges: workspaceProcedure
			.input(runtimeWorkspaceChangesRequestSchema)
			.output(runtimeWorkspaceChangesResponseSchema)
			.query(async ({ ctx, input }) => {
				return await ctx.workspaceApi.loadChanges(ctx.workspaceScope, input);
			}),
		ensureWorktree: workspaceProcedure
			.input(runtimeWorktreeEnsureRequestSchema)
			.output(runtimeWorktreeEnsureResponseSchema)
			.mutation(async ({ ctx, input }) => {
				return await ctx.workspaceApi.ensureWorktree(ctx.workspaceScope, input);
			}),
		deleteWorktree: workspaceProcedure
			.input(runtimeWorktreeDeleteRequestSchema)
			.output(runtimeWorktreeDeleteResponseSchema)
			.mutation(async ({ ctx, input }) => {
				return await ctx.workspaceApi.deleteWorktree(ctx.workspaceScope, input);
			}),
		getTaskPreservationInfo: workspaceProcedure
			.input(runtimeTaskPreservationRequestSchema)
			.output(runtimeTaskPreservationInfoResponseSchema)
			.query(async ({ ctx, input }) => {
				return await ctx.workspaceApi.getTaskPreservationInfo(ctx.workspaceScope, input);
			}),
		recoverTaskWorktree: workspaceProcedure
			.input(runtimeTaskPreservationRequestSchema)
			.output(runtimeTaskWorktreeRecoverResponseSchema)
			.mutation(async ({ ctx, input }) => {
				return await ctx.workspaceApi.recoverTaskWorktree(ctx.workspaceScope, input);
			}),
		// B-5.7/B-5.9: retry blocked trash cleanups, dispose delivered Done
		// worktrees, and apply preservation retention.
		runTaskWorkspaceMaintenance: workspaceProcedure
			.output(runtimeTaskWorkspaceMaintenanceReportSchema)
			.mutation(async ({ ctx }) => {
				return await ctx.workspaceApi.runTaskWorkspaceMaintenance(ctx.workspaceScope);
			}),
		listBlockedTaskCleanups: workspaceProcedure
			.output(runtimeBlockedTaskCleanupsResponseSchema)
			.query(async ({ ctx }) => {
				return await ctx.workspaceApi.listBlockedTaskCleanups(ctx.workspaceScope);
			}),
		getTaskContext: workspaceProcedure
			.input(runtimeTaskWorkspaceInfoRequestSchema)
			.output(runtimeTaskWorkspaceInfoResponseSchema)
			.query(async ({ ctx, input }) => {
				return await ctx.workspaceApi.loadTaskContext(ctx.workspaceScope, input);
			}),
		searchFiles: workspaceProcedure
			.input(runtimeWorkspaceFileSearchRequestSchema)
			.output(runtimeWorkspaceFileSearchResponseSchema)
			.query(async ({ ctx, input }) => {
				return await ctx.workspaceApi.searchFiles(ctx.workspaceScope, input);
			}),
		getState: workspaceProcedure.output(runtimeWorkspaceStateResponseSchema).query(async ({ ctx }) => {
			return await ctx.workspaceApi.loadState(ctx.workspaceScope);
		}),
		notifyStateUpdated: workspaceProcedure
			.output(runtimeWorkspaceStateNotifyResponseSchema)
			.mutation(async ({ ctx }) => {
				return await ctx.workspaceApi.notifyStateUpdated(ctx.workspaceScope);
			}),
		saveState: workspaceProcedure
			.input(runtimeWorkspaceStateSaveRequestSchema)
			.output(runtimeWorkspaceStateResponseSchema)
			.mutation(async ({ ctx, input }) => {
				return await ctx.workspaceApi.saveState(ctx.workspaceScope, input);
			}),
		// AUTOGIT: server-owned dedupe record for generated auto commit/PR
		// prompts (see src/workspace/task-git-action-prompt.ts).
		acquireTaskGitActionPrompt: workspaceProcedure
			.input(runtimeTaskGitActionPromptRequestSchema)
			.output(runtimeTaskGitActionPromptResponseSchema)
			.mutation(async ({ ctx, input }) => {
				return await ctx.workspaceApi.acquireTaskGitActionPrompt(ctx.workspaceScope, input);
			}),
		releaseTaskGitActionPrompt: workspaceProcedure
			.input(runtimeTaskGitActionPromptReleaseRequestSchema)
			.output(runtimeTaskGitActionPromptReleaseResponseSchema)
			.mutation(async ({ ctx, input }) => {
				return await ctx.workspaceApi.releaseTaskGitActionPrompt(ctx.workspaceScope, input);
			}),
		// PRLINK-5: manual PR link management (add/remove/refresh).
		addTaskPullRequest: workspaceProcedure
			.input(runtimeTaskPullRequestLinkRequestSchema)
			.output(runtimeTaskPullRequestLinkResponseSchema)
			.mutation(async ({ ctx, input }) => {
				return await ctx.workspaceApi.addTaskPullRequest(ctx.workspaceScope, input);
			}),
		removeTaskPullRequest: workspaceProcedure
			.input(runtimeTaskPullRequestLinkRequestSchema)
			.output(runtimeTaskPullRequestLinkResponseSchema)
			.mutation(async ({ ctx, input }) => {
				return await ctx.workspaceApi.removeTaskPullRequest(ctx.workspaceScope, input);
			}),
		// PRLINK-6: explicit display-only primary (url: null clears it).
		setPrimaryTaskPullRequest: workspaceProcedure
			.input(runtimeTaskPullRequestPrimaryRequestSchema)
			.output(runtimeTaskPullRequestLinkResponseSchema)
			.mutation(async ({ ctx, input }) => {
				return await ctx.workspaceApi.setPrimaryTaskPullRequest(ctx.workspaceScope, input);
			}),
		refreshTaskPullRequests: workspaceProcedure
			.input(runtimeTaskPullRequestsRefreshRequestSchema)
			.output(runtimeTaskPullRequestsRefreshResponseSchema)
			.mutation(async ({ ctx, input }) => {
				return await ctx.workspaceApi.refreshTaskPullRequests(ctx.workspaceScope, input);
			}),
		// PRLINK-9: provider-aware metadata refresh of already-linked PRs.
		refreshTaskPullRequestEntry: workspaceProcedure
			.input(runtimeTaskPullRequestSingleRefreshRequestSchema)
			.output(runtimeTaskPullRequestRefreshResponseSchema)
			.mutation(async ({ ctx, input }) => {
				return await ctx.workspaceApi.refreshTaskPullRequestEntry(ctx.workspaceScope, input);
			}),
		refreshLinkedTaskPullRequests: workspaceProcedure
			.input(runtimeTaskPullRequestLinkedRefreshRequestSchema)
			.output(runtimeTaskPullRequestRefreshResponseSchema)
			.mutation(async ({ ctx, input }) => {
				return await ctx.workspaceApi.refreshLinkedTaskPullRequests(ctx.workspaceScope, input);
			}),
		getWorkspaceChanges: workspaceProcedure.output(runtimeWorkspaceChangesResponseSchema).query(async ({ ctx }) => {
			return await ctx.workspaceApi.loadWorkspaceChanges(ctx.workspaceScope);
		}),
		getGitLog: workspaceProcedure
			.input(runtimeGitLogRequestSchema)
			.output(runtimeGitLogResponseSchema)
			.query(async ({ ctx, input }) => {
				return await ctx.workspaceApi.loadGitLog(ctx.workspaceScope, input);
			}),
		getGitRefs: workspaceProcedure
			.input(optionalTaskWorkspaceInfoRequestSchema)
			.output(runtimeGitRefsResponseSchema)
			.query(async ({ ctx, input }) => {
				return await ctx.workspaceApi.loadGitRefs(ctx.workspaceScope, input ?? null);
			}),
		getCommitDiff: workspaceProcedure
			.input(runtimeGitCommitDiffRequestSchema)
			.output(runtimeGitCommitDiffResponseSchema)
			.query(async ({ ctx, input }) => {
				return await ctx.workspaceApi.loadCommitDiff(ctx.workspaceScope, input);
			}),
		// PRTRACK-1: the frozen consumer API for PR-driven task workflows.
		prTracking: t.router({
			setTaskPrSettings: workspaceProcedure
				.input(runtimeTaskPrSettingsRequestSchema)
				.output(runtimeTaskPrSettingsResponseSchema)
				.mutation(async ({ ctx, input }) => {
					return await ctx.prTrackingApi.setTaskPrSettings(ctx.workspaceScope, input);
				}),
			selectTaskAutomationPr: workspaceProcedure
				.input(runtimeTaskAutomationPrSelectRequestSchema)
				.output(runtimeTaskAutomationPrSelectResponseSchema)
				.mutation(async ({ ctx, input }) => {
					return await ctx.prTrackingApi.selectTaskAutomationPr(ctx.workspaceScope, input);
				}),
			resumeTaskPrTracking: workspaceProcedure
				.input(runtimeTaskPrTrackingResumeRequestSchema)
				.output(runtimeTaskPrTrackingResumeResponseSchema)
				.mutation(async ({ ctx, input }) => {
					return await ctx.prTrackingApi.resumeTaskPrTracking(ctx.workspaceScope, input);
				}),
			getTaskTrackingState: workspaceProcedure
				.input(runtimeTaskTrackingStateRequestSchema)
				.output(runtimeTaskTrackingStateResponseSchema)
				.query(async ({ ctx, input }) => {
					return await ctx.prTrackingApi.getTaskTrackingState(ctx.workspaceScope, input);
				}),
			// PCR-1: Re-check affordance — one forced provider read for the
			// conflict block (coalesced/rate-limit-aware in the coordinator).
			refreshTaskPrConflict: workspaceProcedure
				.input(runtimePrConflictRecheckRequestSchema)
				.output(runtimePrConflictRecheckResponseSchema)
				.mutation(async ({ ctx, input }) => {
					return await ctx.prTrackingApi.refreshTaskPrConflict(ctx.workspaceScope, input);
				}),
			// PCR-2: the explicit Resolve-conflicts action, scoped to one PR.
			resolveTaskPrConflicts: workspaceProcedure
				.input(runtimePrConflictRepairRequestSchema)
				.output(runtimePrConflictRepairResponseSchema)
				.mutation(async ({ ctx, input }) => {
					return await ctx.prTrackingApi.resolveTaskPrConflicts(ctx.workspaceScope, input);
				}),
			// AM-1: per-repository auto-merge policy.
			getAutoMergePolicy: workspaceProcedure
				.input(autoMergePolicyGetRequestSchema)
				.output(autoMergePolicyGetResponseSchema)
				.query(async ({ ctx, input }) => {
					return await ctx.prTrackingApi.getAutoMergePolicy(ctx.workspaceScope, input);
				}),
			updateAutoMergePolicy: workspaceProcedure
				.input(autoMergePolicyUpdateRequestSchema)
				.output(autoMergePolicyUpdateResponseSchema)
				.mutation(async ({ ctx, input }) => {
					return await ctx.prTrackingApi.updateAutoMergePolicy(ctx.workspaceScope, input);
				}),
			// AM-5: operator-facing check-name suggestions for policy configuration.
			listAutoMergeCheckCandidates: workspaceProcedure
				.input(autoMergeCheckCandidatesRequestSchema)
				.output(autoMergeCheckCandidatesResponseSchema)
				.query(async ({ ctx, input }) => {
					return await ctx.prTrackingApi.listAutoMergeCheckCandidates(ctx.workspaceScope, input);
				}),
			getTaskPrSnapshot: workspaceProcedure
				.input(runtimePrAuthorizedSnapshotRequestSchema)
				.output(runtimePrAuthorizedSnapshotResponseSchema)
				.query(async ({ ctx, input }) => {
					return await ctx.prTrackingApi.getTaskPrSnapshot(ctx.workspaceScope, input);
				}),
			refreshTaskPrSnapshot: workspaceProcedure
				.input(runtimePrSnapshotRefreshRequestSchema)
				.output(runtimePrSnapshotRefreshResponseSchema)
				.mutation(async ({ ctx, input }) => {
					return await ctx.prTrackingApi.refreshTaskPrSnapshot(ctx.workspaceScope, input);
				}),
			updateTaskCommentDispatch: workspaceProcedure
				.input(runtimePrCommentDispatchUpdateRequestSchema)
				.output(runtimePrRecordMutationResponseSchema)
				.mutation(async ({ ctx, input }) => {
					return await ctx.prTrackingApi.updateTaskCommentDispatch(ctx.workspaceScope, input);
				}),
			updateTaskMergeBinding: workspaceProcedure
				.input(runtimeTaskMergeBindingUpdateRequestSchema)
				.output(runtimePrRecordMutationResponseSchema)
				.mutation(async ({ ctx, input }) => {
					return await ctx.prTrackingApi.updateTaskMergeBinding(ctx.workspaceScope, input);
				}),
			selectRepairOwner: workspaceProcedure
				.input(runtimePrRepairOwnerSelectRequestSchema)
				.output(runtimePrRepairOwnerResponseSchema)
				.mutation(async ({ ctx, input }) => {
					return await ctx.prTrackingApi.selectRepairOwner(ctx.workspaceScope, input);
				}),
			transferRepairOwner: workspaceProcedure
				.input(runtimePrRepairOwnerTransferRequestSchema)
				.output(runtimePrRepairOwnerResponseSchema)
				.mutation(async ({ ctx, input }) => {
					return await ctx.prTrackingApi.transferRepairOwner(ctx.workspaceScope, input);
				}),
			reservePrOperation: workspaceProcedure
				.input(runtimePrOperationReservationRequestSchema)
				.output(runtimePrOperationReservationResponseSchema)
				.mutation(async ({ ctx, input }) => {
					return await ctx.prTrackingApi.reservePrOperation(ctx.workspaceScope, input);
				}),
			validatePrOperation: workspaceProcedure
				.input(runtimePrOperationValidateRequestSchema)
				.output(runtimePrOperationReservationResponseSchema)
				.mutation(async ({ ctx, input }) => {
					return await ctx.prTrackingApi.validatePrOperation(ctx.workspaceScope, input);
				}),
			releasePrOperation: workspaceProcedure
				.input(runtimePrOperationReleaseRequestSchema)
				.output(runtimePrOperationReservationResponseSchema)
				.mutation(async ({ ctx, input }) => {
					return await ctx.prTrackingApi.releasePrOperation(ctx.workspaceScope, input);
				}),
			resetAutoReviewEpisode: workspaceProcedure
				.input(runtimeAutoReviewResetEpisodeRequestSchema)
				.output(runtimeAutoReviewResetEpisodeResponseSchema)
				.mutation(async ({ ctx, input }) => {
					return await ctx.prTrackingApi.resetAutoReviewEpisode(ctx.workspaceScope, input);
				}),
			readPrSnapshotEvents: workspaceProcedure
				.input(runtimePrSubscriptionRequestSchema)
				.output(runtimePrSubscriptionResponseSchema)
				.query(async ({ ctx, input }) => {
					return await ctx.prTrackingApi.readPrSnapshotEvents(ctx.workspaceScope, input);
				}),
		}),
	}),
	// ER-01: task preview environments. The three reads never start anything, and
	// the three mutations are separate procedures so no page read, shortcut, or
	// agent start can reach a launch by accident.
	preview: t.router({
		getProjectProfile: workspaceProcedure.output(runtimePreviewProfileGetResponseSchema).query(async ({ ctx }) => {
			return await ctx.previewApi.getProjectProfile(ctx.workspaceScope);
		}),
		saveProjectProfile: workspaceProcedure
			.input(runtimePreviewProfileSaveRequestSchema)
			.output(runtimePreviewProfileSaveResponseSchema)
			.mutation(async ({ ctx, input }) => {
				return await ctx.previewApi.saveProjectProfile(ctx.workspaceScope, input);
			}),
		getTaskProfile: workspaceProcedure
			.input(runtimePreviewEffectiveProfileRequestSchema)
			.output(runtimePreviewEffectiveProfileResponseSchema)
			.query(async ({ ctx, input }) => {
				return await ctx.previewApi.getTaskProfile(ctx.workspaceScope, input);
			}),
		// ER-03: the stored override is its own read so the pane can label each
		// field inherited or overridden instead of guessing from the merged value.
		getTaskOverride: workspaceProcedure
			.input(runtimePreviewTaskRequestSchema)
			.output(runtimePreviewTaskOverrideGetResponseSchema)
			.query(async ({ ctx, input }) => {
				return await ctx.previewApi.getTaskOverride(ctx.workspaceScope, input);
			}),
		saveTaskOverride: workspaceProcedure
			.input(runtimePreviewTaskOverrideSaveRequestSchema)
			.output(runtimePreviewTaskOverrideSaveResponseSchema)
			.mutation(async ({ ctx, input }) => {
				return await ctx.previewApi.saveTaskOverride(ctx.workspaceScope, input);
			}),
		getTaskStatus: workspaceProcedure
			.input(runtimePreviewTaskRequestSchema)
			.output(runtimePreviewStatusResponseSchema)
			.query(async ({ ctx, input }) => {
				return await ctx.previewApi.getStatus(ctx.workspaceScope, input);
			}),
		getTaskLogs: workspaceProcedure
			.input(runtimePreviewLogsRequestSchema)
			.output(runtimePreviewLogsResponseSchema)
			.query(async ({ ctx, input }) => {
				return await ctx.previewApi.getLogs(ctx.workspaceScope, input);
			}),
		// ER-08: the pane's cheap read of the last completed turn's follow
		// publication. A read only: it never starts, stops, or prepares anything.
		getTaskFollowStatus: workspaceProcedure
			.input(runtimePreviewTaskRequestSchema)
			.output(runtimePreviewFollowStatusResponseSchema)
			.query(async ({ ctx, input }) => {
				return await ctx.previewApi.getTaskFollowStatus(ctx.workspaceScope, input);
			}),
		startTaskEnvironment: workspaceProcedure
			.input(runtimePreviewTaskRequestSchema)
			.output(runtimePreviewActionResponseSchema)
			.mutation(async ({ ctx, input }) => {
				return await ctx.previewApi.start(ctx.workspaceScope, input);
			}),
		stopTaskEnvironment: workspaceProcedure
			.input(runtimePreviewTaskRequestSchema)
			.output(runtimePreviewActionResponseSchema)
			.mutation(async ({ ctx, input }) => {
				return await ctx.previewApi.stop(ctx.workspaceScope, input);
			}),
		restartTaskEnvironment: workspaceProcedure
			.input(runtimePreviewTaskRequestSchema)
			.output(runtimePreviewActionResponseSchema)
			.mutation(async ({ ctx, input }) => {
				return await ctx.previewApi.restart(ctx.workspaceScope, input);
			}),
		// ER-05: the only preview mutation that can destroy anything. Retained service data has no
		// automatic expiry, so this is the explicit lane that removes it — and the service refuses it
		// while a generation is live, because an app connected to a database that vanishes underneath
		// it reads as a broken app, not as a reset.
		resetTaskEnvironmentData: workspaceProcedure
			.input(runtimePreviewTaskRequestSchema)
			.output(runtimePreviewResetDataResponseSchema)
			.mutation(async ({ ctx, input }) => {
				return await ctx.previewApi.resetData(ctx.workspaceScope, input);
			}),
		// ER-02: the only way a browser gets a preview session: a mutation from an
		// already-authenticated board request, bound to that access lane. It never
		// starts or stops a generation — with none live it refuses with a reason.
		openGatewayEnvironment: workspaceProcedure
			.input(runtimePreviewGatewayOpenRequestSchema)
			.output(runtimePreviewGatewayOpenResponseSchema)
			.mutation(async ({ ctx, input }) => {
				return await ctx.previewApi.openGateway(ctx.workspaceScope, input, ctx.previewAccessPolicy);
			}),
		// ER-06: network sharing. The policy read never starts anything; the share
		// mutation publishes one ready generation to a configured audience, and the
		// revoke mutation ends a grant (its sessions and live tunnels) at any time.
		getSharePolicy: workspaceProcedure.output(runtimePreviewSharePolicyResponseSchema).query(async ({ ctx }) => {
			return await ctx.previewApi.getSharePolicy(ctx.workspaceScope);
		}),
		shareEnvironment: workspaceProcedure
			.input(runtimePreviewShareCreateRequestSchema)
			.output(runtimePreviewShareCreateResponseSchema)
			.mutation(async ({ ctx, input }) => {
				return await ctx.previewApi.shareEnvironment(ctx.workspaceScope, input);
			}),
		listEnvironmentShares: workspaceProcedure
			.input(runtimePreviewTaskRequestSchema)
			.output(runtimePreviewShareListResponseSchema)
			.query(async ({ ctx, input }) => {
				return await ctx.previewApi.listEnvironmentShares(ctx.workspaceScope, input);
			}),
		revokeEnvironmentShare: workspaceProcedure
			.input(runtimePreviewShareRevokeRequestSchema)
			.output(runtimePreviewShareRevokeResponseSchema)
			.mutation(async ({ ctx, input }) => {
				return await ctx.previewApi.revokeEnvironmentShare(ctx.workspaceScope, input);
			}),
		// ER-07: agent-initiated Playwright checks. These are the agent surface
		// (Kanban CLI, internal token) — never a board browser endpoint, and the
		// request itself refuses with no side effects when the preview is stopped.
		requestCheck: workspaceProcedure
			.input(runtimePreviewCheckRequestSchema)
			.output(runtimePreviewCheckResponseSchema)
			.mutation(async ({ ctx, input }) => {
				return await ctx.previewChecksApi.requestCheck(ctx.workspaceScope, input);
			}),
		getCheck: workspaceProcedure
			.input(runtimePreviewCheckGetRequestSchema)
			.output(runtimePreviewCheckGetResponseSchema)
			.query(async ({ ctx, input }) => {
				return await ctx.previewChecksApi.getCheck(ctx.workspaceScope, input);
			}),
		listChecks: workspaceProcedure
			.input(runtimePreviewTaskRequestSchema)
			.output(runtimePreviewCheckListResponseSchema)
			.query(async ({ ctx, input }) => {
				return await ctx.previewChecksApi.listChecks(ctx.workspaceScope, input);
			}),
	}),
	projects: t.router({
		list: t.procedure.output(runtimeProjectsResponseSchema).query(async ({ ctx }) => {
			return await ctx.projectsApi.listProjects(ctx.requestedWorkspaceId);
		}),
		listTasks: t.procedure.output(runtimeProjectTasksResponseSchema).query(async ({ ctx }) => {
			return await ctx.projectsApi.listTasks();
		}),
		add: t.procedure
			.input(runtimeProjectAddRequestSchema)
			.output(runtimeProjectAddResponseSchema)
			.mutation(async ({ ctx, input }) => {
				return await ctx.projectsApi.addProject(ctx.requestedWorkspaceId, input);
			}),
		remove: t.procedure
			.input(runtimeProjectRemoveRequestSchema)
			.output(runtimeProjectRemoveResponseSchema)
			.mutation(async ({ ctx, input }) => {
				return await ctx.projectsApi.removeProject(ctx.requestedWorkspaceId, input);
			}),
		pickDirectory: t.procedure.output(runtimeProjectDirectoryPickerResponseSchema).mutation(async ({ ctx }) => {
			return await ctx.projectsApi.pickProjectDirectory(ctx.requestedWorkspaceId);
		}),
		listDirectoryContents: t.procedure
			.input(runtimeDirectoryListRequestSchema)
			.output(runtimeDirectoryListResponseSchema)
			.query(async ({ ctx, input }) => {
				return await ctx.projectsApi.listDirectoryContents(ctx.requestedWorkspaceId, input);
			}),
	}),
	hooks: t.router({
		ingest: t.procedure
			.input(runtimeHookIngestRequestSchema)
			.output(runtimeHookIngestResponseSchema)
			.mutation(async ({ ctx, input }) => {
				return await ctx.hooksApi.ingest(input);
			}),
	}),
	// BE-03: server-owned task operations. Each procedure is a single
	// authoritative action; follow-up dispatch, cleanup, and broadcasts are
	// handled by the server, not orchestrated by the caller.
	tasks: t.router({
		create: workspaceProcedure
			.input(runtimeTaskCreateRequestSchema)
			.output(runtimeTaskCreateResponseSchema)
			.mutation(async ({ ctx, input }) => {
				return await ctx.taskOperationsApi.createTask(ctx.workspaceScope, input);
			}),
		createAndStart: workspaceProcedure
			.input(runtimeTaskCreateAndStartRequestSchema)
			.output(runtimeTaskCreateAndStartResponseSchema)
			.mutation(async ({ ctx, input }) => {
				return await ctx.taskOperationsApi.createAndStartTask(ctx.workspaceScope, input);
			}),
		update: workspaceProcedure
			.input(runtimeTaskUpdateRequestSchema)
			.output(runtimeTaskUpdateResponseSchema)
			.mutation(async ({ ctx, input }) => {
				return await ctx.taskOperationsApi.updateTask(ctx.workspaceScope, input);
			}),
		linkDependency: workspaceProcedure
			.input(runtimeTaskLinkDependencyRequestSchema)
			.output(runtimeTaskLinkDependencyResponseSchema)
			.mutation(async ({ ctx, input }) => {
				return await ctx.taskOperationsApi.linkTaskDependency(ctx.workspaceScope, input);
			}),
		unlinkDependency: workspaceProcedure
			.input(runtimeTaskUnlinkDependencyRequestSchema)
			.output(runtimeTaskUnlinkDependencyResponseSchema)
			.mutation(async ({ ctx, input }) => {
				return await ctx.taskOperationsApi.unlinkTaskDependency(ctx.workspaceScope, input);
			}),
		start: workspaceProcedure
			.input(runtimeTaskStartRequestSchema)
			.output(runtimeTaskStartResponseSchema)
			.mutation(async ({ ctx, input }) => {
				return await ctx.taskOperationsApi.startTask(ctx.workspaceScope, input);
			}),
		pause: workspaceProcedure
			.input(runtimeTaskPauseRequestSchema)
			.output(runtimeTaskPauseResponseSchema)
			.mutation(async ({ ctx, input }) => {
				return await ctx.taskOperationsApi.pauseTask(ctx.workspaceScope, input);
			}),
		resume: workspaceProcedure
			.input(runtimeTaskResumeRequestSchema)
			.output(runtimeTaskResumeResponseSchema)
			.mutation(async ({ ctx, input }) => {
				return await ctx.taskOperationsApi.resumeTask(ctx.workspaceScope, input);
			}),
		returnToBacklog: workspaceProcedure
			.input(runtimeTaskReturnToBacklogRequestSchema)
			.output(runtimeTaskReturnToBacklogResponseSchema)
			.mutation(async ({ ctx, input }) => {
				return await ctx.taskOperationsApi.returnTaskToBacklog(ctx.workspaceScope, input);
			}),
		complete: workspaceProcedure
			.input(runtimeTaskCompleteRequestSchema)
			.output(runtimeTaskCompleteResponseSchema)
			.mutation(async ({ ctx, input }) => {
				return await ctx.taskOperationsApi.completeTask(ctx.workspaceScope, input);
			}),
		discard: workspaceProcedure
			.input(runtimeTaskDiscardRequestSchema)
			.output(runtimeTaskDiscardResponseSchema)
			.mutation(async ({ ctx, input }) => {
				return await ctx.taskOperationsApi.discardTask(ctx.workspaceScope, input);
			}),
		delete: workspaceProcedure
			.input(runtimeTaskDeleteRequestSchema)
			.output(runtimeTaskDeleteResponseSchema)
			.mutation(async ({ ctx, input }) => {
				return await ctx.taskOperationsApi.deleteTask(ctx.workspaceScope, input);
			}),
	}),
	// CLI-01: read-only project and task record interface. These procedures are
	// intentionally unscoped so cross-project CLI queries work without a
	// workspace header; task detail derives its own project scope internally.
	records: t.router({
		listProjects: t.procedure.output(recordProjectsListResponseSchema).query(async ({ ctx }) => {
			return await ctx.recordsApi.listProjects();
		}),
		getProjectSummary: t.procedure
			.input(recordProjectSummaryRequestSchema)
			.output(recordProjectSummaryResponseSchema)
			.query(async ({ ctx, input }) => {
				return await ctx.recordsApi.getProjectSummary(input);
			}),
		searchTasks: t.procedure
			.input(recordTaskSearchRequestSchema)
			.output(recordTaskSearchResponseSchema)
			.query(async ({ ctx, input }) => {
				return await ctx.recordsApi.searchTasks(input);
			}),
		getTaskDetail: t.procedure
			.input(recordTaskDetailRequestSchema)
			.output(recordTaskDetailResponseSchema)
			.query(async ({ ctx, input }) => {
				return await ctx.recordsApi.getTaskDetail(input);
			}),
		getDependencyProgress: t.procedure
			.input(recordDependencyProgressRequestSchema)
			.output(recordDependencyProgressResponseSchema)
			.query(async ({ ctx, input }) => {
				return await ctx.recordsApi.getDependencyProgress(input);
			}),
		getRecentActivity: t.procedure
			.input(recordActivityRequestSchema)
			.output(recordActivityResponseSchema)
			.query(async ({ ctx, input }) => {
				return await ctx.recordsApi.getRecentActivity(input);
			}),
	}),
});

export type RuntimeAppRouter = typeof runtimeAppRouter;
export type RuntimeAppRouterInputs = inferRouterInputs<RuntimeAppRouter>;
export type RuntimeAppRouterOutputs = inferRouterOutputs<RuntimeAppRouter>;
