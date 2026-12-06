import * as RadixCheckbox from "@radix-ui/react-checkbox";
import { Check, MessageSquare, Play } from "lucide-react";
import type { ReactNode } from "react";
import { useId, useState } from "react";

import { showAppToast } from "@/components/app-toaster";
import { Button } from "@/components/ui/button";
import { cn } from "@/components/ui/cn";
import {
	AlertDialog,
	AlertDialogAction,
	AlertDialogCancel,
	AlertDialogDescription,
	AlertDialogTitle,
} from "@/components/ui/dialog";
import { Spinner } from "@/components/ui/spinner";
import { useTaskPrTrackingState } from "@/hooks/use-task-pr-tracking-state";
import { getRuntimeTrpcClient } from "@/runtime/trpc-client";
import type { RuntimeTaskPullRequest } from "@/runtime/types";

interface TaskPrCommentHandlingPanelProps {
	workspaceId: string;
	taskId: string;
	pullRequests: RuntimeTaskPullRequest[];
}

/**
 * COMMENT-0: comment-handling control for the task's linked GitHub PR.
 * The opt-in toggle plus a compact, no-comment-body status view (pending
 * count/debounce countdown, dispatch status, blockers, and resume for failed
 * turns). Server state is authoritative; polling refreshes it while mounted.
 */
export function TaskPrCommentHandlingPanel({ workspaceId, taskId, pullRequests }: TaskPrCommentHandlingPanelProps) {
	const { state, refresh } = useTaskPrTrackingState(workspaceId, taskId, true);
	// The panel is mounted in both the PRs popover and the PR tracking settings,
	// so the label/checkbox association needs a per-instance id.
	const toggleId = useId();
	const [toggling, setToggling] = useState(false);
	// Holds the requested value until the post-mutation refresh lands, so the
	// checkbox does not snap back while the server state catches up.
	const [optimisticEnabled, setOptimisticEnabled] = useState<boolean | null>(null);
	const [resuming, setResuming] = useState(false);
	const [showAckDialog, setShowAckDialog] = useState(false);

	const githubPrs = pullRequests.filter((pullRequest) => pullRequest.host === "github.com");
	const hasEligiblePr = githubPrs.length === 1;
	const enabled = optimisticEnabled ?? state?.enabled ?? false;
	const supported = state?.supported ?? true;
	const dispatch = state?.dispatch ?? null;
	const pendingCount = state?.pendingCount ?? 0;
	const pendingDeadline = state?.pendingDeadline ?? null;
	const blocker = state?.blocker ?? null;
	// Only enabling is gated: an enabled task can always be turned off, even
	// after its PR set stops being eligible.
	const toggleDisabled = (!enabled && (!hasEligiblePr || !supported)) || toggling;

	const handleToggle = async (checked: boolean): Promise<void> => {
		if (toggling) {
			return;
		}
		setToggling(true);
		setOptimisticEnabled(checked);
		try {
			const response = await getRuntimeTrpcClient(workspaceId).runtime.setTaskPrAutomationSettings.mutate({
				taskId,
				autoAddressComments: checked,
			});
			if (!response.ok) {
				showAppToast({ intent: "danger", message: response.error || "Could not update comment handling." });
			}
		} catch (error) {
			showAppToast({
				intent: "danger",
				message: error instanceof Error ? error.message : "Could not update comment handling.",
			});
		} finally {
			await refresh();
			setOptimisticEnabled(null);
			setToggling(false);
		}
	};

	const handleResume = async (acknowledge: boolean): Promise<void> => {
		if (resuming) {
			return;
		}
		setResuming(true);
		try {
			const response = await getRuntimeTrpcClient(workspaceId).runtime.resumeTaskPrCommentHandling.mutate({
				taskId,
				...(acknowledge ? { acknowledgeCaptureUncertainty: true } : {}),
			});
			if (!response.ok) {
				showAppToast({ intent: "warning", message: response.error || "Could not resume comment handling." });
			}
		} catch (error) {
			showAppToast({
				intent: "warning",
				message: error instanceof Error ? error.message : "Could not resume comment handling.",
			});
		} finally {
			await refresh();
			setResuming(false);
		}
	};

	const requiresAcknowledgment = state?.resumeRequiresAcknowledgment ?? false;
	const requestResume = (): void => {
		if (requiresAcknowledgment) {
			setShowAckDialog(true);
		} else {
			void handleResume(false);
		}
	};
	const resumeButton = state?.resumable ? (
		<Button
			variant="ghost"
			size="sm"
			icon={resuming ? <Spinner size={10} /> : <Play size={10} />}
			disabled={resuming}
			onClick={requestResume}
			className="h-5 shrink-0 px-1.5 text-[11px]"
			data-testid="task-pr-comment-resume-button"
		>
			Resume
		</Button>
	) : null;

	let statusLine: ReactNode = null;
	if (dispatch?.status === "waiting") {
		statusLine = (
			<span className="text-[11px] text-text-secondary" data-testid="task-pr-comment-status-waiting">
				Queued for execution; feedback refreshes when a model slot is available.
			</span>
		);
	} else if (dispatch?.status === "running") {
		statusLine = (
			<span
				className="flex items-center gap-1.5 text-[11px] text-status-blue"
				data-testid="task-pr-comment-status-running"
			>
				<Spinner size={10} />
				Addressing comments…
			</span>
		);
	} else if (dispatch?.status === "failed") {
		statusLine = (
			<span
				className="flex items-center gap-1.5 text-[11px] text-status-red"
				data-testid="task-pr-comment-status-failed"
			>
				{dispatch.error ?? "Comment handling failed."}
				{dispatch.errorCode === "git_refresh_blocked" ? <span>Reconcile the task branch, then Resume.</span> : null}
				{resumeButton}
			</span>
		);
	} else if (blocker || state?.resumable) {
		// A blocker (rate-limit pause, capture uncertainty, ...) wins over
		// the pending status line: the pause must stay visible and its
		// Resume must stay reachable while feedback is still pending.
		statusLine = (
			<span
				className="flex items-center gap-1.5 text-[11px] text-status-orange"
				data-testid="task-pr-comment-status-blocked"
			>
				{blocker ? <span className="min-w-0">{blocker}</span> : null}
				{resumeButton}
			</span>
		);
	} else if (state?.dispatchHold) {
		const hold = state.dispatchHold;
		const minutes = Math.max(0, Math.floor((Date.now() - hold.since) / 60_000));
		statusLine = (
			<span
				className="text-[11px] text-status-orange"
				data-testid="task-pr-comment-status-held"
				title={`Waiting since ${new Date(hold.since).toLocaleString()}. Last checked ${new Date(hold.lastCheckedAt).toLocaleString()}.${hold.retryAt === null ? "" : ` Next retry ${new Date(hold.retryAt).toLocaleString()}.`}`}
			>
				{hold.message} {minutes > 0 ? `Waiting ${minutes}m. ` : ""}
				{hold.retryAt === null ? "Check task diagnostics." : "Retries automatically."}
			</span>
		);
	} else if (pendingCount > 0 && pendingDeadline !== null) {
		const remainingSeconds = Math.max(0, Math.ceil((pendingDeadline - Date.now()) / 1000));
		statusLine = (
			<span className="text-[11px] text-text-secondary" data-testid="task-pr-comment-status-pending">
				{remainingSeconds > 0
					? `Waiting to address ${pendingCount} new ${pendingCount === 1 ? "comment" : "comments"} in ${remainingSeconds}s`
					: `${pendingCount} new ${pendingCount === 1 ? "comment" : "comments"} pending; dispatch overdue by ${Math.floor((Date.now() - pendingDeadline) / 60_000)}m. Waiting for the dispatch check.`}
			</span>
		);
	} else if (enabled) {
		statusLine = <span className="text-[11px] text-text-tertiary">Watching for review comments.</span>;
	}

	return (
		<div className="flex flex-col gap-1" data-testid="task-pr-comment-handling">
			<div className="flex items-start gap-2">
				<RadixCheckbox.Root
					id={toggleId}
					checked={enabled}
					onCheckedChange={(checked) => {
						if (typeof checked === "boolean") {
							void handleToggle(checked);
						}
					}}
					disabled={toggleDisabled}
					aria-label="Handle pull request comments"
					data-testid="task-pr-comment-toggle"
					className="mt-0.5 h-3.5 w-3.5 shrink-0 cursor-pointer rounded-sm border border-border bg-surface-0 data-[state=checked]:border-accent data-[state=checked]:bg-accent focus-visible:outline-2 focus-visible:outline-accent disabled:cursor-default disabled:opacity-50"
				>
					<RadixCheckbox.Indicator>
						<Check size={10} className="text-surface-0" />
					</RadixCheckbox.Indicator>
				</RadixCheckbox.Root>
				<label
					htmlFor={toggleId}
					className={cn(
						"flex min-w-0 items-center gap-1.5 text-xs text-text-secondary",
						!toggleDisabled && "cursor-pointer hover:text-text-primary",
					)}
				>
					<MessageSquare size={12} className="shrink-0 text-text-tertiary" />
					<span className="min-w-0 truncate">Handle PR comments</span>
				</label>
			</div>
			{statusLine ?? null}
			{!enabled && hasEligiblePr && !supported ? (
				<span className="text-[11px] text-text-tertiary" data-testid="task-pr-comment-unsupported">
					Comment handling is available for Cline tasks only.
				</span>
			) : null}
			{!hasEligiblePr ? (
				<span className="text-[11px] text-text-tertiary" data-testid="task-pr-comment-no-pr">
					{githubPrs.length > 1
						? "Exactly one linked GitHub PR is required."
						: "Link a GitHub pull request to enable comment handling."}
				</span>
			) : null}
			<AlertDialog open={showAckDialog} onOpenChange={setShowAckDialog}>
				<AlertDialogTitle>Resume with unverified publication capture?</AlertDialogTitle>
				<AlertDialogDescription>
					A comment published by this task could not be identified from its tool output. If you resume, that
					comment could retrigger comment handling later.
				</AlertDialogDescription>
				<AlertDialogCancel disabled={resuming}>Cancel</AlertDialogCancel>
				<AlertDialogAction
					disabled={resuming}
					onClick={() => {
						void handleResume(true);
					}}
				>
					Resume anyway
				</AlertDialogAction>
			</AlertDialog>
		</div>
	);
}
