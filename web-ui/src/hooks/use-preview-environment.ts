// ER-03: the Preview pane's view of one task's preview environment.
//
// Five reads and five mutations, and the split is the whole point of the file:
// `preview.getTaskStatus`/`getTaskLogs`/`getTaskProfile`/`getTaskOverride`/
// `getProjectProfile` never start anything, and the pane reaches Start/Stop/
// Restart/gateway-open/override-save only through a click. That is why:
//
// * every read is gated on `visible` — a CSS-hidden pane (mobile tab, the other
//   detail view, a background document) must not keep polling, exactly like the
//   PRs view;
// * polling is fast only while the lifecycle is in a state it leaves on its own,
//   and an idle or ready generation is re-checked when the pane is *revisited* or
//   the document comes back to the foreground, which is what "read-only status
//   checks when revisiting the pane or reconnecting" means in practice;
// * a launch is fired once: the guard is a ref, not state, because a second click
//   lands before React re-renders the now-disabled button. The runtime is
//   idempotent too, but a UI that fires two Starts to prove it has to be fixed
//   anyway.

import { useCallback, useEffect, useRef, useState } from "react";

import {
	isTransientPreviewState,
	PREVIEW_ACTIVE_POLL_INTERVAL_MS,
	previewIssueLines,
} from "@/preview/preview-view-model";
import { getRuntimeTrpcClient } from "@/runtime/trpc-client";
import type {
	RuntimePreviewActionResponse,
	RuntimePreviewEffectiveProfileResponse,
	RuntimePreviewGatewayOpenResponse,
	RuntimePreviewLogsResponse,
	RuntimePreviewProfileGetResponse,
	RuntimePreviewResetDataResponse,
	RuntimePreviewStatusResponse,
	RuntimePreviewTaskOverride,
	RuntimePreviewTaskOverrideGetResponse,
	RuntimePreviewTaskOverrideSaveResponse,
} from "@/runtime/types";
import { useTrpcQuery } from "@/runtime/use-trpc-query";
import { useInterval } from "@/utils/react-use";

// ER-05 adds `reset`: the one preview mutation that can destroy anything, and the only lane allowed
// to remove retained service data. It is listed alongside the lifecycle actions because it shares
// their per-task chain on the server — and, unlike `override`, it must never run alongside anything
// else, because a reset that lands while a launch is still provisioning would race the very
// generation it is meant to outlive.
export type PreviewActionName = "start" | "stop" | "restart" | "override" | "reset";

export interface PreviewActionOutcome {
	ok: boolean;
	message: string | null;
	action: RuntimePreviewActionResponse | null;
}

export interface UsePreviewEnvironmentResult {
	status: RuntimePreviewStatusResponse | null;
	logs: RuntimePreviewLogsResponse | null;
	effective: RuntimePreviewEffectiveProfileResponse | null;
	override: RuntimePreviewTaskOverride | null;
	/** Non-null when the stored-override *read* failed, which is not the same as none. */
	overrideError: string | null;
	projectProfile: RuntimePreviewProfileGetResponse | null;
	isLoading: boolean;
	error: string | null;
	/**
	 * Every mutation this pane has outstanding, in the order it was asked for. A list rather than a
	 * single slot because a launch is not instant: `TaskPreviewService.start()` holds the per-task
	 * chain through the image pull and the readiness wait, so the start mutation stays pending for
	 * the whole launch, and the server's cancel (`cancelInFlightLaunch`, reached by Stop and Restart)
	 * has to stay clickable while that promise is still out there. See `mayRunAlongside`.
	 */
	pendingActions: PreviewActionName[];
	/** Read-only re-check: status, logs, and both profile views. */
	refresh: () => void;
	start: () => Promise<PreviewActionOutcome>;
	stop: () => Promise<PreviewActionOutcome>;
	restart: () => Promise<PreviewActionOutcome>;
	openGateway: () => Promise<RuntimePreviewGatewayOpenResponse>;
	saveOverride: (override: RuntimePreviewTaskOverride | null) => Promise<PreviewActionOutcome>;
	/** ER-05: delete this task's retained service data. Refused while the environment is live. */
	resetData: () => Promise<PreviewActionOutcome>;
}

function actionOutcome(
	kind: PreviewActionName,
	response: RuntimePreviewActionResponse | RuntimePreviewTaskOverrideSaveResponse | RuntimePreviewResetDataResponse,
): PreviewActionOutcome {
	if (response.ok) {
		return { ok: true, message: null, action: "state" in response ? response : null };
	}
	const detail = refusalDetail(kind, response);
	return { ok: false, message: detail, action: "state" in response ? response : null };
}

/**
 * The refusal in the runtime's own words, from every field that carries one.
 *
 * A refused save answers `ok: false` with **`issues`** and no `error` (that is how
 * `saveTaskOverride` reports validation), while a refused lifecycle action answers with
 * `blockers`. Reading only `error` therefore turned "applicationPort: must be between 1024
 * and 65535." into "The override request was refused." — the operator could not tell what to
 * fix, which is the same information loss as a disabled button with no reason.
 */
function refusalDetail(
	kind: PreviewActionName,
	response: RuntimePreviewActionResponse | RuntimePreviewTaskOverrideSaveResponse | RuntimePreviewResetDataResponse,
): string {
	const parts: string[] = [];
	const error = "error" in response ? response.error : undefined;
	if (typeof error === "string" && error.length > 0) {
		parts.push(error);
	}
	if ("blockers" in response && response.blockers.length > 0) {
		parts.push(response.blockers.join("; "));
	}
	if ("issues" in response && response.issues.length > 0) {
		parts.push(previewIssueLines(response.issues).join("; "));
	}
	// A refused reset carries its own `reason`, and it is the sentence that tells the operator to
	// stop the environment before resetting — the only reason they cannot click the button.
	if ("reason" in response && typeof response.reason === "string" && response.reason.length > 0) {
		parts.push(response.reason);
	}
	return parts.length > 0 ? parts.join(" — ") : `The ${kind} request was refused.`;
}

function failureMessage(error: unknown, fallback: string): string {
	return error instanceof Error && error.message.length > 0 ? error.message : fallback;
}

/** Actions that allocate, and so hold the runtime's per-task chain for the whole launch. */
const PREVIEW_LAUNCH_ACTIONS: readonly PreviewActionName[] = ["start", "restart"];
/** Actions that the server turns into a cancel of an in-flight launch (`cancelInFlightLaunch`). */
const PREVIEW_CANCEL_ACTIONS: readonly PreviewActionName[] = ["stop", "restart"];

/**
 * Whether a mutation may start while others are already in flight.
 *
 * The original rule was "one action at a time, because the runtime serializes per task" — which is
 * right for a *duplicate* click, and wrong as a blanket rule: a launch is pending for minutes
 * (pull + readiness wait), so the blanket refusal made the pane's own **Cancel startup** button
 * unclickable from the very pane that started the launch, and no override could be saved meanwhile.
 * What the server actually needs is:
 *
 * - never two of the *same* action: the second would only queue behind the first;
 * - `override` always runs: `saveTaskOverride` writes the task's override file and re-reads
 *   (`getStatus`/`getEffectiveProfile` are outside the chain), so it cannot disturb a launch and
 *   the saved value applies to the next Start or Restart anyway;
 * - the documented **cancel** pair (`stop`, `restart`) runs while only launches are in flight,
 *   because that is precisely what aborts them; a second lifecycle action alongside a *stop* is
 *   still refused, since a stop is quick and racing it buys nothing.
 */
function mayRunAlongside(kind: PreviewActionName, inFlight: readonly PreviewActionName[]): boolean {
	if (inFlight.includes(kind)) {
		return false;
	}
	if (inFlight.length === 0) {
		return true;
	}
	if (kind === "override") {
		return true;
	}
	const onlyLaunchesInFlight = inFlight.every((name) => PREVIEW_LAUNCH_ACTIONS.includes(name));
	return onlyLaunchesInFlight && PREVIEW_CANCEL_ACTIONS.includes(kind);
}

export function usePreviewEnvironment(input: {
	workspaceId: string | null;
	taskId: string;
	/**
	 * True only while the pane is actually on screen: the selected detail view,
	 * the active mobile tab, and a visible document. Hidden panes never poll.
	 */
	visible: boolean;
}): UsePreviewEnvironmentResult {
	const { workspaceId, taskId, visible } = input;
	const enabled = visible && workspaceId !== null;
	const client = workspaceId !== null ? getRuntimeTrpcClient(workspaceId) : null;

	const statusQueryFn = useCallback(
		async () =>
			(await getRuntimeTrpcClient(workspaceId).preview.getTaskStatus.query({
				taskId,
			})) satisfies RuntimePreviewStatusResponse,
		[workspaceId, taskId],
	);
	// `retainDataOnError` on every read, and the reason is the timer below: `useTrpcQuery`
	// clears `data` on a failed read unless told to keep it, and `pollMs` is derived from the
	// status state — so one transient error during a `starting`/`stopping` window would turn the
	// interval off **for good**: the pane sat on the error and never learned the launch had
	// finished until the operator pressed refresh. Retaining also keeps the last good status,
	// profile and log buffer on screen (the error is still surfaced beside them) instead of
	// dropping the pane back to "no preview profile applies" / "no output yet" / an override that
	// silently looks inherited. Safe to retain: both PreviewPanel instances are keyed by
	// workspace+task, so retained data can never belong to another task.
	const statusQuery = useTrpcQuery<RuntimePreviewStatusResponse>({
		enabled,
		queryFn: statusQueryFn,
		retainDataOnError: true,
	});

	const logsQueryFn = useCallback(
		async () =>
			(await getRuntimeTrpcClient(workspaceId).preview.getTaskLogs.query({
				taskId,
			})) satisfies RuntimePreviewLogsResponse,
		[workspaceId, taskId],
	);
	const logsQuery = useTrpcQuery<RuntimePreviewLogsResponse>({
		enabled,
		queryFn: logsQueryFn,
		noLoading: true,
		retainDataOnError: true,
	});

	const effectiveQueryFn = useCallback(
		async () =>
			(await getRuntimeTrpcClient(workspaceId).preview.getTaskProfile.query({
				taskId,
			})) satisfies RuntimePreviewEffectiveProfileResponse,
		[workspaceId, taskId],
	);
	const effectiveQuery = useTrpcQuery<RuntimePreviewEffectiveProfileResponse>({
		enabled,
		queryFn: effectiveQueryFn,
		noLoading: true,
		retainDataOnError: true,
	});

	const overrideQueryFn = useCallback(
		async () =>
			(await getRuntimeTrpcClient(workspaceId).preview.getTaskOverride.query({
				taskId,
			})) satisfies RuntimePreviewTaskOverrideGetResponse,
		[workspaceId, taskId],
	);
	const overrideQuery = useTrpcQuery<RuntimePreviewTaskOverrideGetResponse>({
		enabled,
		queryFn: overrideQueryFn,
		noLoading: true,
		retainDataOnError: true,
	});

	const projectProfileQueryFn = useCallback(
		async () => await getRuntimeTrpcClient(workspaceId).preview.getProjectProfile.query(),
		[workspaceId],
	);
	const projectProfileQuery = useTrpcQuery<RuntimePreviewProfileGetResponse>({
		enabled,
		queryFn: projectProfileQueryFn,
		noLoading: true,
		retainDataOnError: true,
	});

	const refetchAll = useCallback(async () => {
		await Promise.all([
			statusQuery.refetch(),
			logsQuery.refetch(),
			effectiveQuery.refetch(),
			overrideQuery.refetch(),
			projectProfileQuery.refetch(),
		]);
	}, [effectiveQuery, logsQuery, overrideQuery, projectProfileQuery, statusQuery]);

	// Declared above the interval rather than beside `runAction`, because the interval has to know
	// whether a launch is outstanding (see `launchPending` below). `inFlightRef` stays with
	// `runAction`, which is its only reader.
	const [pendingActions, setPendingActions] = useState<PreviewActionName[]>([]);

	// Only a state the lifecycle leaves on its own deserves a timer; a stopped or ready
	// environment is polled by revisiting the pane, not forever — *except while this pane is the
	// reason a launch is running*. `preview.startTaskEnvironment` is held open by
	// `TaskPreviewService.start()` through the image pull and the readiness wait, so the mutation
	// answer (and with it the first fresh status) can be minutes away, and the status still cached
	// under a Start-from-stopped click is `stopped`/`absent` — a state the rule above calls
	// unpollable. Without the launch clause the pane showed "Stopped" for the whole launch: no stage
	// line, no log updates, and `previewMayBeStopped` false, so the Stop button stayed disabled and
	// never read **Cancel startup** — the cancel path this file exists to keep reachable was
	// unreachable from the pane that started the launch. Restart from `ready` had the mirror
	// problem (the pane kept claiming "Running"). Only launches widen the rule: a stop is quick and
	// its own mutation lands the new state.
	const launchPending = pendingActions.some((name) => PREVIEW_LAUNCH_ACTIONS.includes(name));
	const pollMs =
		isTransientPreviewState(statusQuery.data?.state) || launchPending ? PREVIEW_ACTIVE_POLL_INTERVAL_MS : null;
	useInterval(
		() => {
			void statusQuery.refetch();
			void logsQuery.refetch();
		},
		enabled ? pollMs : null,
	);

	// "Read-only status checks when revisiting the pane or reconnecting": the rising
	// edge of `visible` is exactly that moment, and it must not look like the pane is
	// showing a status from before the operator left. The first open is excluded: the
	// queries above already load, so re-fetching there would double every read for no
	// information.
	const wasVisibleRef = useRef(false);
	const hasOpenedRef = useRef(false);
	useEffect(() => {
		if (!enabled) {
			wasVisibleRef.current = false;
			return;
		}
		if (wasVisibleRef.current) {
			return;
		}
		wasVisibleRef.current = true;
		if (!hasOpenedRef.current) {
			hasOpenedRef.current = true;
			return;
		}
		void refetchAll();
	}, [enabled, refetchAll]);

	const inFlightRef = useRef<PreviewActionName[]>([]);
	const runAction = useCallback(
		async (
			kind: PreviewActionName,
			mutate: () => Promise<
				RuntimePreviewActionResponse | RuntimePreviewTaskOverrideSaveResponse | RuntimePreviewResetDataResponse
			>,
		): Promise<PreviewActionOutcome> => {
			const inFlight = inFlightRef.current;
			if (!mayRunAlongside(kind, inFlight)) {
				// Naming what is already running is the point: the operator needs to know whether to
				// wait for their own click or for a launch they can still cancel.
				const blocked = inFlight.includes(kind) ? kind : (inFlight[0] ?? kind);
				return {
					ok: false,
					message: `The ${blocked} request is still running.`,
					action: null,
				};
			}
			inFlightRef.current = [...inFlight, kind];
			setPendingActions(inFlightRef.current);
			try {
				const response = await mutate();
				const outcome = actionOutcome(kind, response);
				await refetchAll();
				return outcome;
			} catch (error) {
				return { ok: false, message: failureMessage(error, `The ${kind} request failed.`), action: null };
			} finally {
				// Only this action's slot: a cancel that lands first must not switch the launch's
				// spinner off, and the launch finishing must not switch the cancel's off.
				inFlightRef.current = inFlightRef.current.filter((name) => name !== kind);
				setPendingActions(inFlightRef.current);
			}
		},
		[refetchAll],
	);

	const start = useCallback(async () => {
		if (client === null) {
			return { ok: false, message: "Open the task in a workspace to start its preview environment.", action: null };
		}
		return await runAction("start", () => client.preview.startTaskEnvironment.mutate({ taskId }));
	}, [client, runAction, taskId]);

	const stop = useCallback(async () => {
		if (client === null) {
			return { ok: false, message: "Open the task in a workspace to stop its preview environment.", action: null };
		}
		return await runAction("stop", () => client.preview.stopTaskEnvironment.mutate({ taskId }));
	}, [client, runAction, taskId]);

	const restart = useCallback(async () => {
		if (client === null) {
			return {
				ok: false,
				message: "Open the task in a workspace to restart its preview environment.",
				action: null,
			};
		}
		return await runAction("restart", () => client.preview.restartTaskEnvironment.mutate({ taskId }));
	}, [client, runAction, taskId]);

	// ER-05: destructive, and deliberately its own action rather than a variant of Stop. Stopping an
	// environment has always thrown away everything the generation owned; a reset additionally deletes
	// the data the operator *asked* to keep, so it is a separate click with its own confirmation in the
	// runtime's refusal message.
	const resetData = useCallback(async (): Promise<PreviewActionOutcome> => {
		if (client === null) {
			return { ok: false, message: "Open the task in a workspace to reset its preview data.", action: null };
		}
		return await runAction("reset", () => client.preview.resetTaskEnvironmentData.mutate({ taskId }));
	}, [client, runAction, taskId]);

	const saveOverride = useCallback(
		async (override: RuntimePreviewTaskOverride | null): Promise<PreviewActionOutcome> => {
			if (client === null) {
				return {
					ok: false,
					message: "Open the task in a workspace to edit its preview environment.",
					action: null,
				};
			}
			return await runAction("override", () => client.preview.saveTaskOverride.mutate({ taskId, override }));
		},
		[client, runAction, taskId],
	);

	// The gateway open is deliberately outside `runAction`: it starts nothing, it
	// owns its own single-use grant, and blocking it behind an unrelated pending
	// action would make "Open preview" wait for a launch that has nothing to do
	// with it.
	const openGateway = useCallback(async (): Promise<RuntimePreviewGatewayOpenResponse> => {
		if (client === null) {
			return {
				ok: false,
				url: null,
				bootstrapUrl: null,
				grant: null,
				expiresAt: null,
				reason: "Open the task in a workspace to view its preview.",
			};
		}
		return await client.preview.openGatewayEnvironment.mutate({ taskId });
	}, [client, taskId]);

	// Two lanes can report a failed read: the request threw, or the response answered
	// `ok: false` with its reason in the body. The second is not an exception, so it has
	// to be read out of the data — otherwise the pane would render "absent"/"no overrides"
	// as though the runtime had said so.
	const error =
		statusQuery.error?.message ??
		(statusQuery.data && !statusQuery.data.ok ? (statusQuery.data.error ?? null) : null);
	const overrideError =
		overrideQuery.error?.message ??
		(overrideQuery.data && !overrideQuery.data.ok
			? (overrideQuery.data.error ?? "The stored override could not be read.")
			: null);

	return {
		status: statusQuery.data,
		logs: logsQuery.data,
		effective: effectiveQuery.data,
		override: overrideQuery.data?.override ?? null,
		overrideError,
		projectProfile: projectProfileQuery.data,
		isLoading: statusQuery.isLoading,
		error,
		pendingActions,
		refresh: () => {
			void refetchAll();
		},
		start,
		stop,
		restart,
		openGateway,
		saveOverride,
		resetData,
	};
}
