// ER-03: the Preview detail view.
//
// Three things this file has to keep straight, because everything else about the
// feature is already decided by ER-01/ER-02:
//
// * **Opening the pane is not starting anything.** Mounting it issues reads and no
//   mutation: **Start environment** is the first click that can allocate a
//   container, reserve a gateway hostname, or download a dependency, and it is the
//   primary action exactly when the environment is stopped. When a launch would be
//   refused, the reason is shown in the runtime's own words rather than invented
//   here, so a disabled button is explainable instead of magical.
// * **The frame is authorized, not assumed.** The gateway answers a bare navigation
//   with `401 session required`, so the pane asks for one single-use grant per
//   generation and only then lets the frame in. An explicit Start (or Restart)
//   authorizes on the operator's behalf — they just asked for the environment —
//   while revisiting an already-running generation asks first, so a pane nobody is
//   looking at neither spends a grant nor loads task code unattended.
// * **Expand is a layout change, not a reload.** The frame keeps its place in the
//   tree and its own key, so route and form state survive the toggle.

import {
	AlertTriangle,
	Crosshair,
	Database,
	ExternalLink,
	Globe,
	Home,
	Maximize2,
	Minimize2,
	Pause,
	RefreshCw,
	RotateCw,
	Share2,
} from "lucide-react";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";

import { notifyError } from "@/components/app-toaster";
import { PreviewEnvironmentEditor } from "@/components/detail-panels/preview-environment-editor";
import { PreviewFrame, type PreviewFrameAuthorization } from "@/components/detail-panels/preview-frame";
import { PreviewLogs } from "@/components/detail-panels/preview-logs";
import { PreviewShareDialog } from "@/components/detail-panels/preview-share-dialog";
import { PreviewNotice, PreviewSection } from "@/components/shared/preview-environment-primitives";
import { Button } from "@/components/ui/button";
import { cn } from "@/components/ui/cn";
import { Spinner } from "@/components/ui/spinner";
import { Tooltip, TooltipProvider } from "@/components/ui/tooltip";
import { type PreviewActionName, usePreviewEnvironment } from "@/hooks/use-preview-environment";
import { usePreviewFollow } from "@/hooks/use-preview-follow";
import { usePreviewSharing } from "@/hooks/use-preview-sharing";
import { buildPreviewFrameName, navigatePreviewFrame, openPreviewInNewTab } from "@/preview/preview-bootstrap";
import {
	buildPreviewFollowNavigationUrl,
	describePreviewFollowNoTarget,
	PREVIEW_FOLLOW_SETTLE_MS,
	previewFollowTargetKey,
} from "@/preview/preview-follow-view-model";
import {
	describePreviewHost,
	describePreviewStage,
	describePreviewState,
	isPreviewGenerationLive,
	isTransientPreviewState,
	previewDependencyLines,
	previewFrameUrl,
	previewMayBeStopped,
	previewResetDisabledReason,
	previewServiceLines,
	previewStartDisabledReason,
	previewStopLabel,
	summarizePreviewLaunch,
	summarizePreviewOverride,
} from "@/preview/preview-view-model";
import type { RuntimePreviewGatewayOpenResponse } from "@/runtime/types";

/**
 * A gateway open that **threw** — a dropped connection, a 500, a runtime that died mid-request — is
 * a refusal like any other and has to be rendered as one. Every caller reaches `handleOpen` through
 * `void handleOpen()` (the auto-open effect, Reload, the frame's own open), so before this the throw
 * escaped as an unhandled rejection: the spinner cleared, the result stayed null, and the operator
 * could not distinguish "nothing happened" from "the gateway refused".
 */
function gatewayOpenFailureReason(error: unknown): string {
	const detail = error instanceof Error && error.message.length > 0 ? error.message : null;
	return detail
		? `Kanban could not authorize this preview: ${detail}`
		: "Kanban could not authorize this preview. The gateway did not answer.";
}

export function PreviewPanel({
	workspaceId,
	taskId,
	taskTitle,
	visible,
	mobile,
	isExpanded,
	onToggleExpand,
}: {
	workspaceId: string | null;
	taskId: string;
	taskTitle: string | null;
	/** Selected detail view, active mobile tab, and a visible document. */
	visible: boolean;
	mobile: boolean;
	isExpanded: boolean;
	onToggleExpand: () => void;
}): React.ReactElement {
	const {
		status,
		logs,
		effective,
		override,
		overrideError,
		error,
		pendingActions,
		refresh,
		start,
		stop,
		restart,
		openGateway,
		saveOverride,
		resetData,
	} = usePreviewEnvironment({ workspaceId, taskId, visible });
	// ER-06: the share policy/grants read and the share/revoke mutations. The
	// dialog only renders the share action when the policy says this workspace
	// may share, so a deployment without sharing pays for one small read.
	const sharing = usePreviewSharing({ workspaceId, taskId, visible });
	// ER-08: the last completed turn's follow publication. An explicit, off-by-
	// default preference; the read is cheap and the pane never starts, stops, or
	// switches anything because of it.
	const follow = usePreviewFollow({ workspaceId, taskId, visible });
	const [shareDialogOpen, setShareDialogOpen] = useState(false);

	const [authorization, setAuthorization] = useState<PreviewFrameAuthorization | null>(null);
	const [openResult, setOpenResult] = useState<RuntimePreviewGatewayOpenResponse | null>(null);
	const [isOpenPending, setIsOpenPending] = useState(false);
	const state = status?.state;
	const generationId = status?.generationId ?? null;
	const frameUrl = previewFrameUrl(status);
	const live = isPreviewGenerationLive(status);
	const transitional = isTransientPreviewState(state);

	// A new generation (or a Stop, which leaves none) invalidates the authorization
	// *and* the frame: the previous generation's hostname is retired, so keeping it
	// on screen would be showing a dead origin as if it were the app.
	const generationRef = useRef<string | null>(generationId);
	const openIntentRef = useRef(false);
	const autoOpenedGenerationRef = useRef<string | null>(null);
	// Declared here rather than beside `handleOpen` because retiring a generation has to invalidate
	// an Open that is still in flight, which means owning the counter that says which answer is
	// current — see the bump below.
	const openRequestRef = useRef(0);
	// ER-08: the follow target key this pane has already navigated to. A new
	// generation retires the frame (and its place in the page), so the key is
	// forgotten with it: a retained target that re-binds to the new generation
	// may navigate once again.
	const lastFollowedKeyRef = useRef<string | null>(null);
	useEffect(() => {
		if (generationRef.current === generationId) {
			return;
		}
		generationRef.current = generationId;
		autoOpenedGenerationRef.current = null;
		openIntentRef.current = false;
		setAuthorization(null);
		setOpenResult(null);
		// An Open that is still in flight belongs to the generation that just went away, so its
		// spinner goes with it: leaving it set would have the pane report "authorizing this
		// generation" for a generation that no longer exists, with no control able to retry.
		setIsOpenPending(false);
		lastFollowedKeyRef.current = null;
		// ...and so does its *answer*. Only a newer Open bumped this counter before, so a refusal or a
		// throw for the retired generation still matched `requestId` in `handleOpen` and wrote itself
		// back — rendering "Kanban could not authorize this preview … Nothing was started" on a pane
		// with no live generation, where nothing clears it until the next Open. Bumping the counter
		// here makes that request id the single rule in both directions: a stale answer, good or bad,
		// is dropped.
		openRequestRef.current += 1;
	}, [generationId]);

	// The gateway answers on the network's schedule, not the operator's. A Stop (or a
	// Restart that replaces the generation) can retire what this request was about while it
	// is still in flight, and writing that answer back would put a retired origin — with a
	// grant already spent on it — on screen again, or overwrite the authorization of the
	// generation that replaced it. So every state update below is qualified twice: this is
	// still the newest request, *and* the generation it was made for is still the one on
	// screen. (`taskId` needs no fourth check: the pane is keyed by task, so a task switch
	// remounts this component and its state.) `openRequestRef` lives above, beside the effect that
	// invalidates an in-flight request when a generation is retired.
	const handleOpen = useCallback(async (): Promise<void> => {
		const requestId = openRequestRef.current + 1;
		openRequestRef.current = requestId;
		const requestedGeneration = generationId;
		setIsOpenPending(true);
		setOpenResult(null);
		try {
			const response = await openGateway();
			if (openRequestRef.current !== requestId) {
				// Superseded by a newer Open. It owns the pending flag and the result now.
				return;
			}
			setOpenResult(response);
			if (
				response.ok &&
				response.url &&
				response.bootstrapUrl &&
				response.grant &&
				requestedGeneration !== null &&
				// The ref, not the closure: a Stop or Restart has already moved it.
				generationRef.current === requestedGeneration
			) {
				setAuthorization({
					url: response.url,
					bootstrapUrl: response.bootstrapUrl,
					grant: response.grant,
					generationId: requestedGeneration,
				});
				return;
			}
			setAuthorization(null);
		} catch (openError) {
			// Same double guard as the success path: a superseded request's failure is not this
			// request's answer, and its late arrival must not overwrite the newest attempt.
			if (openRequestRef.current === requestId) {
				setOpenResult({
					ok: false,
					url: null,
					bootstrapUrl: null,
					grant: null,
					expiresAt: null,
					reason: gatewayOpenFailureReason(openError),
				});
				setAuthorization(null);
			}
		} finally {
			// A superseded request does not own the pending flag either, or its late
			// resolution would switch the newer attempt's spinner off.
			if (openRequestRef.current === requestId) {
				setIsOpenPending(false);
			}
		}
	}, [generationId, openGateway]);

	// An explicit Start is also the operator asking to see the app, so the pane
	// authorizes once for the generation it produced. The attempt is bounded by the
	// generation it was made for and a refusal is shown with an explicit retry, so a
	// gateway that is merely unconfigured cannot turn this into a request loop.
	const startIntentReadyRef = useRef(false);
	useEffect(() => {
		if (!visible || state !== "ready" || generationId === null || !startIntentReadyRef.current) {
			return;
		}
		if (autoOpenedGenerationRef.current === generationId || frameUrl === null) {
			return;
		}
		autoOpenedGenerationRef.current = generationId;
		startIntentReadyRef.current = false;
		void handleOpen();
	}, [visible, state, generationId, frameUrl, handleOpen]);

	const handleStart = useCallback(async () => {
		startIntentReadyRef.current = true;
		const result = await start();
		if (!result.ok && result.message) {
			notifyError(result.message);
		}
	}, [start]);

	const handleRestart = useCallback(async () => {
		startIntentReadyRef.current = true;
		const result = await restart();
		if (!result.ok && result.message) {
			notifyError(result.message);
		}
	}, [restart]);

	const handleStop = useCallback(async () => {
		startIntentReadyRef.current = false;
		const result = await stop();
		if (!result.ok && result.message) {
			notifyError(result.message);
		}
	}, [stop]);

	const handleOpenInNewTab = useCallback(async () => {
		const result = await openPreviewInNewTab({
			url: frameUrl,
			generationId,
			// A new tab is a new browsing context and needs its **own** redemption: the
			// grant that carried the inline frame in was consumed by that POST, and ER-02
			// answers a second redemption with `already used` — reusing it would land the
			// tab on a gateway error page. The window still opens before this resolves, so
			// the popup keeps the click's permission and a refusal spends nothing.
			requestGrant: async () => {
				const opened = await openGateway();
				return opened.ok
					? { bootstrapUrl: opened.bootstrapUrl, grant: opened.grant }
					: { bootstrapUrl: null, grant: null, reason: opened.reason };
			},
		});
		if (!result.ok) {
			notifyError(
				result.blocked
					? "The browser refused to open a new tab. Allow popups for Kanban, or open the preview origin by hand."
					: (result.reason ?? "The preview could not be opened in a new tab."),
			);
		}
	}, [frameUrl, generationId, openGateway]);

	const handleHome = useCallback(() => {
		if (generationId === null || frameUrl === null) {
			return;
		}
		// The frame keeps its own session cookie, so going home needs no new grant.
		navigatePreviewFrame({ url: frameUrl, frameName: buildPreviewFrameName(generationId) });
	}, [frameUrl, generationId]);

	// Collapse returns focus to the control that expanded, which is what a keyboard
	// operator needs to keep going. The frame never receives focus from here.
	const toggleRef = useRef<HTMLButtonElement | null>(null);
	const wasExpandedRef = useRef(isExpanded);
	useEffect(() => {
		if (wasExpandedRef.current === isExpanded) {
			return;
		}
		wasExpandedRef.current = isExpanded;
		if (!isExpanded) {
			toggleRef.current?.focus();
		}
	}, [isExpanded]);

	// The single place an authorization becomes visible, so a response that arrived late for
	// a generation that has since been retired cannot reach the frame even if a future caller
	// forgot the guard in `handleOpen`: the frame, its origin line, and its controls all follow
	// the generation currently on screen.
	const liveAuthorization =
		authorization !== null && live && authorization.generationId === generationId ? authorization : null;

	// --- ER-08: follow the last completed turn -------------------------------

	const followPublication = follow.followStatus?.ok === true ? follow.followStatus.publication : null;
	const followTarget = followPublication?.target ?? null;
	const followTargetKey = previewFollowTargetKey(followPublication);
	const followNoTargetNote = describePreviewFollowNoTarget(followPublication);

	/**
	 * Navigate the visible, authorized frame to a follow target — the first cut
	 * navigates using the iframe URL (a by-name anchor click, exactly like Home):
	 * the URL is built from the live generation's own gateway origin plus the
	 * validated route, never from anything read out of the frame. A target that
	 * cannot be trusted yields no URL and never navigates.
	 */
	const navigateToFollowTarget = useCallback(
		(target: { route: string; component: string | null }, key: string): boolean => {
			if (liveAuthorization === null) {
				return false;
			}
			const url = buildPreviewFollowNavigationUrl({
				gatewayUrl: liveAuthorization.url,
				route: target.route,
				component: target.component,
			});
			if (url === null) {
				return false;
			}
			if (!navigatePreviewFrame({ url, frameName: buildPreviewFrameName(liveAuthorization.generationId) })) {
				return false;
			}
			lastFollowedKeyRef.current = key;
			return true;
		},
		[liveAuthorization],
	);

	const handleGoToLatestChange = useCallback(() => {
		if (followTarget === null || followTargetKey === null) {
			return;
		}
		navigateToFollowTarget(followTarget, followTargetKey);
	}, [followTarget, followTargetKey, navigateToFollowTarget]);

	// Auto-follow navigates the *visible ready* preview only, at most once per
	// target key, after a bounded settle window so HMR/build settling can finish
	// first. Follow is explicit and off by default; enabling it navigates the
	// current target once (the operator asked to be brought there), and Pause is
	// the toggle turning it back off — the pane keeps its layout state either way.
	useEffect(() => {
		if (
			!follow.followEnabled ||
			!visible ||
			liveAuthorization === null ||
			state !== "ready" ||
			followTarget === null ||
			followTargetKey === null ||
			lastFollowedKeyRef.current === followTargetKey
		) {
			return;
		}
		const timer = window.setTimeout(() => {
			navigateToFollowTarget(followTarget, followTargetKey);
		}, PREVIEW_FOLLOW_SETTLE_MS);
		return () => window.clearTimeout(timer);
	}, [follow.followEnabled, visible, liveAuthorization, state, followTarget, followTargetKey, navigateToFollowTarget]);

	// Each control carries *its own* action. A launch stays pending for the whole pull-and-readiness
	// wait while its cancel runs alongside it, so one shared "something is running" flag would disable
	// the very button needed to abort the launch that is visibly spinning.
	const isPendingAction = (kind: PreviewActionName) => pendingActions.includes(kind);

	const stateTone = describePreviewState(state ?? "absent");
	const stageLine = describePreviewStage(status);
	// A failed override read is not "no overrides", so the subtitle refuses to phrase it
	// that way; the editor names the failure and keeps writes off.
	const overrideSummary = overrideError ? null : summarizePreviewOverride(override);
	// A disabled Start always names its reason, and the reason is the runtime's own
	// sentence (`blockers` / `profileIssues` / the runner being off).
	//
	// `status === null` now means exactly one thing: this pane has never received a status, because a
	// failed read keeps the last good answer. That is *not* "could not be read" while the first read is
	// still in flight, so the unknown case reaches the view model as `undefined`, which answers
	// "Checking the preview environment…" — the branch this caller used to skip, showing an alarming
	// unreadable-status sentence on every single pane open until the first response landed. Only a real
	// failure (an `error`, or an `ok: false` body) earns the could-not-be-read sentence.
	const startDisabledReason =
		workspaceId === null
			? "Open the task in a workspace to preview it."
			: (previewStartDisabledReason(status === null && error === null ? undefined : status) ??
				(state === "starting" || state === "ready"
					? "This generation is already running. Use Restart to reconfigure it."
					: null));
	// ER-05: the pane shows only what the runtime reported. An empty list means there is nothing to
	// say (a profile with no dependencies and no services), which is the ordinary ER-04 case and must
	// not render a section full of dashes.
	const launchSummary = useMemo(() => summarizePreviewLaunch(status), [status]);
	const dependencyLines = useMemo(() => previewDependencyLines(status), [status]);
	const serviceLines = useMemo(() => previewServiceLines(status), [status]);
	// The timeline is most useful while a launch is going on or has just failed; a ready generation
	// would otherwise carry the whole launch history under the frame forever.
	const progressLines = useMemo(() => {
		if (!status) {
			return [];
		}
		if (status.state === "ready" || status.state === "stopped") {
			return [];
		}
		return status.progress.slice(-6);
	}, [status]);
	const resetReason = previewResetDisabledReason(status);

	const handleResetData = useCallback(() => {
		void resetData().then((outcome) => {
			if (!outcome.ok && outcome.message) {
				notifyError(outcome.message);
			}
		});
	}, [resetData]);

	const frameReason = useMemo(() => {
		if (!status) {
			return null;
		}
		if (status.gatewayError) {
			return `${status.gatewayError} The environment is ${stateTone.label.toLowerCase()}, and the controls above stay available.`;
		}
		if (!live) {
			return "Nothing to browse yet: this task has no running generation. Start environment is the first thing that allocates one.";
		}
		return null;
	}, [live, stateTone.label, status]);

	return (
		// Radix's Tooltip throws without a Provider, and the detail view is rendered
		// without the app-level one in tests, so the pane owns its provider.
		<TooltipProvider>
			<div
				className="flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden bg-surface-0"
				data-testid="preview-panel"
				data-preview-expanded={isExpanded}
			>
				<div className="flex min-w-0 items-center gap-1.5 border-b border-divider px-2 py-1">
					<span
						className={cn("flex items-center gap-1.5 text-xs font-medium", stateTone.className)}
						data-preview-state
					>
						{transitional ? <Spinner size={11} /> : <Globe size={12} />}
						{stateTone.label}
					</span>
					{stageLine ? (
						<span className="min-w-0 truncate text-[11px] text-text-tertiary" data-preview-stage>
							{stageLine}
						</span>
					) : null}
					{status?.staleProfile ? (
						<span
							className="rounded-sm border border-status-gold/40 px-1.5 py-0.5 text-[10px] text-status-gold"
							data-preview-stale
						>
							profile changed
						</span>
					) : null}
					<div className="ml-auto flex shrink-0 items-center gap-1">
						{liveAuthorization ? (
							<>
								<Tooltip content="Home (the profile's entry path)" side="bottom">
									<Button
										variant="ghost"
										size="sm"
										icon={<Home size={14} />}
										className={cn("h-5", mobile && "min-h-11")}
										aria-label="Open the configured entry path in the frame"
										onClick={handleHome}
										data-preview-home
									/>
								</Tooltip>
								<Tooltip
									content="Re-authorize and reload from the entry path — Kanban never reloads a cross-origin page it cannot see"
									side="bottom"
								>
									<Button
										variant="ghost"
										size="sm"
										icon={<RefreshCw size={14} />}
										className={cn("h-5", mobile && "min-h-11")}
										aria-label="Re-authorize and reload the preview from its entry path"
										onClick={() => void handleOpen()}
										data-preview-reload
									/>
								</Tooltip>
							</>
						) : null}
						{/* ER-06: only an eligible ready generation gets a share action,
						    and only when the deployment configured sharing for this project. */}
						{sharing.policy?.enabled && live ? (
							<Tooltip content="Share this preview with a configured audience" side="bottom">
								<Button
									variant="ghost"
									size="sm"
									icon={<Share2 size={14} />}
									className={cn("h-5", mobile && "min-h-11")}
									aria-label="Share this preview"
									onClick={() => setShareDialogOpen(true)}
									data-preview-share
								/>
							</Tooltip>
						) : null}
						<Tooltip content="Open in new tab" side="bottom">
							<Button
								variant="ghost"
								size="sm"
								icon={<ExternalLink size={14} />}
								disabled={!live}
								className={cn("h-5", mobile && "min-h-11")}
								aria-label="Open the preview in a new tab"
								onClick={handleOpenInNewTab}
								data-preview-open-tab
							/>
						</Tooltip>
						<Tooltip content={isExpanded ? "Collapse preview" : "Expand preview"} side="bottom">
							<Button
								ref={toggleRef}
								variant="ghost"
								size="sm"
								icon={isExpanded ? <Minimize2 size={14} /> : <Maximize2 size={14} />}
								className={cn("h-5", mobile && "min-h-11")}
								aria-expanded={isExpanded}
								aria-label={
									isExpanded
										? "Collapse the preview to its panel"
										: "Expand the preview to the full detail view"
								}
								onClick={onToggleExpand}
								data-preview-toggle-expand
							/>
						</Tooltip>
					</div>
				</div>

				<div className="flex min-w-0 flex-wrap items-center gap-2 border-b border-divider px-2 py-1.5">
					<Button
						size={mobile ? "md" : "sm"}
						variant="primary"
						disabled={startDisabledReason !== null || isPendingAction("start")}
						icon={isPendingAction("start") ? <Spinner size={12} /> : undefined}
						onClick={() => void handleStart()}
						data-preview-start
						className={mobile ? "min-h-11" : undefined}
					>
						{isPendingAction("start") ? "Starting…" : "Start environment"}
					</Button>
					<Button
						size={mobile ? "md" : "sm"}
						variant="danger"
						disabled={!previewMayBeStopped(status) || isPendingAction("stop")}
						icon={isPendingAction("stop") ? <Spinner size={12} /> : undefined}
						onClick={() => void handleStop()}
						data-preview-stop
						className={mobile ? "min-h-11" : undefined}
					>
						{isPendingAction("stop") ? "Stopping…" : previewStopLabel(status)}
					</Button>
					<Button
						size={mobile ? "md" : "sm"}
						disabled={status === null || isPendingAction("restart")}
						icon={isPendingAction("restart") ? <Spinner size={12} /> : <RotateCw size={12} />}
						onClick={() => void handleRestart()}
						data-preview-restart
						className={mobile ? "min-h-11" : undefined}
					>
						{isPendingAction("restart") ? "Restarting…" : "Restart environment"}
					</Button>
					<Button
						size={mobile ? "md" : "sm"}
						variant="ghost"
						icon={<RefreshCw size={12} />}
						onClick={() => {
							refresh();
							follow.refresh();
						}}
						aria-label="Re-check the preview environment"
						className={mobile ? "min-h-11" : undefined}
					>
						Re-check
					</Button>
					{/* ER-08: Follow is explicit and off by default. Enabling it brings the
					    last completed turn's target into view (once per target); Pause turns
					    following off so the operator can keep browsing manually. */}
					<Tooltip
						content={
							follow.followEnabled
								? "Pause following: the preview stays where you put it and new turns stop navigating it"
								: "Follow the last completed agent turn: bring the page it changed into view (off by default)"
						}
						side="bottom"
					>
						<Button
							size={mobile ? "md" : "sm"}
							variant={follow.followEnabled ? "primary" : "ghost"}
							icon={follow.followEnabled ? <Pause size={12} /> : <Crosshair size={12} />}
							aria-pressed={follow.followEnabled}
							onClick={() => follow.setFollowEnabled(!follow.followEnabled)}
							className={mobile ? "min-h-11" : undefined}
							data-preview-follow-toggle
						>
							{follow.followEnabled ? "Pause following" : "Follow"}
						</Button>
					</Tooltip>
					{!follow.followEnabled && followTarget !== null && liveAuthorization !== null && state === "ready" ? (
						<Tooltip content="Navigate the preview to the page the last completed turn changed" side="bottom">
							<Button
								size={mobile ? "md" : "sm"}
								variant="ghost"
								icon={<Crosshair size={12} />}
								onClick={handleGoToLatestChange}
								className={mobile ? "min-h-11" : undefined}
								data-preview-follow-goto
							>
								Go to latest change
							</Button>
						</Tooltip>
					) : null}
				</div>

				<div className="flex min-w-0 flex-col gap-1.5 px-2 pt-1.5">
					{error ? <PreviewNotice tone="danger" text={`The preview status could not be read: ${error}`} /> : null}
					{startDisabledReason ? <PreviewNotice text={startDisabledReason} testId="preview-start-reason" /> : null}
					{status?.failure ? (
						<div
							className="flex min-w-0 flex-col gap-1.5 rounded-md border border-status-red/30 bg-status-red/5 p-2"
							data-preview-failure
						>
							<div className="flex items-center gap-1.5 text-[11px] font-medium text-status-red">
								<AlertTriangle size={12} />
								{`The environment did not come up (${status.failure.kind} at ${status.failure.stage}).`}
							</div>
							<p className="m-0 text-[11px] leading-relaxed text-text-secondary">{status.failure.message}</p>
							<div className="flex flex-wrap items-center gap-2">
								<Button
									size="sm"
									icon={<RotateCw size={12} />}
									disabled={isPendingAction("start")}
									onClick={() => void handleStart()}
									data-preview-retry
								>
									Retry start
								</Button>
								<span className="text-[11px] text-text-tertiary">
									The launch logs name the stage it reached, and nothing is kept from the failed generation.
								</span>
							</div>
						</div>
					) : null}
					{status?.exitReason ? (
						<p className="m-0 text-[11px] text-text-tertiary" data-preview-exit-reason>
							Last generation ended: {status.exitReason}
						</p>
					) : null}
					{status?.gatewayError ? (
						<PreviewNotice tone="warning" text={status.gatewayError} testId="preview-gateway-error" />
					) : null}
					{openResult && !openResult.ok ? (
						<PreviewNotice
							tone="danger"
							text={`${openResult.reason ?? "Kanban could not authorize this preview."} Nothing was started.`}
							testId="preview-open-error"
						/>
					) : null}
					{isOpenPending ? (
						<p className="m-0 flex items-center gap-1.5 text-[11px] text-text-secondary" role="status">
							<Spinner size={11} />
							Asking Kanban to authorize this generation…
						</p>
					) : null}
					{/* ER-08: a turn with no reliable target reports *why* instead of being
					    silently ignored, and a failed follow read is an error, not "no target". */}
					{follow.error !== null ? (
						<PreviewNotice
							tone="warning"
							text={`The follow state could not be read: ${follow.error}`}
							testId="preview-follow-error"
						/>
					) : null}
					{followNoTargetNote !== null ? (
						<p className="m-0 text-[11px] text-text-tertiary" data-preview-follow-note>
							{followNoTargetNote}
						</p>
					) : null}
					{frameUrl && liveAuthorization ? (
						<p className="m-0 text-[11px] text-text-tertiary" data-preview-origin>
							{describePreviewHost(liveAuthorization.url)}
						</p>
					) : null}
				</div>

				<PreviewFrame
					authorization={liveAuthorization}
					previewLabel={taskTitle && taskTitle.trim().length > 0 ? taskTitle : "this task"}
					reason={frameReason}
					mobile={mobile}
					onOpen={() => void handleOpen()}
					onOpenInNewTab={handleOpenInNewTab}
				/>

				<div className="flex max-h-[45%] min-h-0 shrink-0 flex-col overflow-y-auto px-2 pb-2">
					<PreviewSection id="logs" title="Environment logs" defaultOpen>
						<PreviewLogs logs={logs} follow={transitional} onRefresh={refresh} mobile={mobile} />
					</PreviewSection>
					{/* ER-05: what this launch actually did.

						Whether the app started from a warm cache or paid for an install, which sidecars came
						up, and how much data is being kept are facts only the runtime knows, and they are the
						facts the operator needs before deciding to restart, reset, or wait. Nothing here is
						guessed from elapsed time, and none of it is fetched by any lane but this pane's reads. */}
					<PreviewSection id="launch-report" title="Launch report" subtitle={launchSummary?.line ?? null}>
						{launchSummary ? (
							<p
								className="m-0 text-[11px] text-text-secondary"
								data-preview-launch-summary
								data-preview-launch-state={launchSummary.state}
							>
								{launchSummary.state === "warm"
									? "Warm launch: the dependencies came from the cache, with no install and no download."
									: launchSummary.state === "cold"
										? "Cold launch: something was installed or had to be prepared from scratch."
										: "Dependency preparation: see the per-root lines below for what each root did."}
							</p>
						) : null}
						{dependencyLines.length > 0 ? (
							<ul
								className="m-0 flex flex-col gap-0.5 pl-0 text-[11px] text-text-tertiary"
								data-preview-dependencies
							>
								{dependencyLines.map((line) => (
									<li key={line}>{line}</li>
								))}
							</ul>
						) : null}
						{serviceLines.length > 0 ? (
							<ul
								className="m-0 flex flex-col gap-0.5 pl-0 text-[11px] text-text-tertiary"
								data-preview-services
							>
								{serviceLines.map((line) => (
									<li key={line}>{line}</li>
								))}
							</ul>
						) : null}
						{progressLines.length > 0 ? (
							<ol
								className="m-0 flex flex-col gap-0.5 pl-4 text-[11px] text-text-tertiary"
								data-preview-progress
							>
								{progressLines.map((entry) => (
									// `at`+`stage` alone collide: dependency preparation appends one
									// `dependencies_preparing` entry per root in a synchronous loop, so a
									// multi-root profile shares a timestamp and stage across rows. The
									// message is stable across polls (the list is a sliding window), so it
									// keeps keys unique without the remount churn an index key would cause.
									<li key={`${entry.at}-${entry.stage}-${entry.message}`}>{entry.message}</li>
								))}
							</ol>
						) : null}
						{status?.retainedQuotaMb ? (
							<div className="flex items-center gap-1.5" data-preview-retained>
								<Database size={11} />
								<span className="text-[11px] text-text-tertiary">
									Retained service data: {status.retainedQuotaMb} MB declared budget
								</span>
								<Tooltip
									content={
										resetReason ??
										"Delete this task's retained service data. The next Start seeds a fresh copy; other tasks using this profile keep theirs."
									}
									side="bottom"
								>
									<Button
										variant="ghost"
										size="sm"
										className="h-5 px-1.5 text-[11px]"
										icon={<RotateCw size={11} />}
										disabled={resetReason !== null || isPendingAction("reset")}
										onClick={handleResetData}
										data-preview-reset-data
									>
										Reset data
									</Button>
								</Tooltip>
							</div>
						) : null}
					</PreviewSection>
					<PreviewSection
						id="environment"
						title="Environment"
						subtitle={
							overrideError
								? "the stored override could not be read"
								: overrideSummary
									? `overrides: ${overrideSummary}`
									: "inheriting the project profile"
						}
					>
						<PreviewNotice text="Project defaults live in Settings → Preview. A saved change applies to the next Start or Restart; a live environment is never reconfigured underneath itself." />
						{status?.worktreePath ? (
							<p className="m-0 text-[11px] text-text-tertiary" data-preview-worktree>
								Worktree: {status.worktreeExists ? "present" : "missing"}
								{status.worktreePrepared ? " (prepared)" : " (not registered as a task worktree)"}
							</p>
						) : null}
						<PreviewEnvironmentEditor
							taskId={taskId}
							effective={effective?.profile ?? null}
							effectiveIssues={effective?.issues ?? []}
							override={override}
							overrideError={overrideError}
							secretResolverConfigured={effective?.secretResolverConfigured ?? false}
							staleProfile={status?.staleProfile ?? false}
							canEdit={workspaceId !== null}
							pending={isPendingAction("override")}
							onSave={saveOverride}
						/>
						{/* A failed read and an absent profile are different answers, and the
								pane has to keep them apart: a project that never configured a
								preview has *no* effective profile, which is the ordinary state of
								every existing project, and marking that red on every task trains
								the operator to ignore a real failure. Absence is reported as
								absence. */}
						{effective && (!effective.ok || (effective.error ?? "").length > 0) ? (
							<PreviewNotice
								tone="danger"
								testId="preview-profile-error"
								text={effective.error ?? "The effective profile could not be read."}
							/>
						) : null}
						{effective?.ok && effective.profile === null && effective.issues.length === 0 ? (
							<PreviewNotice
								testId="preview-profile-absent"
								text="No preview profile applies to this task: the project has no defaults configured and this task sets no override. Start environment says what it would need."
							/>
						) : null}
					</PreviewSection>
				</div>
				<PreviewShareDialog open={shareDialogOpen} onOpenChange={setShareDialogOpen} sharing={sharing} />
			</div>
		</TooltipProvider>
	);
}
